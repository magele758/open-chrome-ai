/**
 * Video interpretation host. Runs inside the offscreen audio document so the
 * scheduler and dub playback outlive the side panel. The panel talks to it via
 * the service worker (`interpret-host-sw.js`) and mirrors state from broadcast
 * events (`sidepanel/interpret-client.js`).
 *
 * Offscreen documents only expose chrome.runtime, so page control and native
 * messaging are proxied through the service worker.
 */
import { loadTimelineArchive, playTimelineArchive } from "./timeline-archive.js";
import { dubArchiveVersion } from "./interpret-policy.js";
import { runPlannedInterpret } from "./planned-interpret.js";
import { videoIdentity } from "./library.js";
import { DubQueue } from "./dub-queue.js";
import { preprocessAudio } from "./preprocess-audio.js";
import { InterpretController } from "./interpret-controller.js";
import { isTtsReady } from "./storage.js";
import { INTERPRET_EVENT, INTERPRET_HOST, INTERPRET_NATIVE, INTERPRET_VIDEO, isActiveState, toMessage } from "./interpret-messages.js";

const errorText = err => err?.message || String(err || "未知错误");

async function rpc(runtime, message, timeoutMs = 20000) {
  let timer;
  try {
    const res = await Promise.race([
      runtime.sendMessage(message),
      new Promise((_, reject) => {
        const error = message.type === INTERPRET_VIDEO
          ? "页面响应超时，请刷新视频页后重试"
          : "后台服务响应超时，请重试";
        timer = setTimeout(() => reject(new Error(error)), timeoutMs);
      }),
    ]);
    if (!res?.ok) throw new Error(res?.error || "后台服务未响应");
    return res.result;
  } finally {
    clearTimeout(timer);
  }
}

function installNativeProxy(runtime, request) {
  if (typeof runtime.sendNativeMessage === "function") return;
  try {
    runtime.sendNativeMessage = (_host, message) => request({ type: INTERPRET_NATIVE, message });
  } catch {
    /* frozen runtime object: native helper start stays unavailable */
  }
}

export function createInterpretHost({
  runtime = globalThis.chrome?.runtime,
  isBusy = () => false,
  engineOptions,
  preprocess = preprocessAudio,
  rpcTimeoutMs,
} = {}) {
  const request = message => rpc(runtime, message, rpcTimeoutMs);
  installNativeProxy(runtime, request);
  const ctrl = new InterpretController({
    video: (tabId, cmd, arg) => request({ type: INTERPRET_VIDEO, tabId, cmd, arg }),
    engineOptions,
  });
  const broadcast = message => {
    try {
      Promise.resolve(runtime.sendMessage(message)).catch(() => {});
    } catch {
      /* no listener: the panel is closed */
    }
  };
  const snapshot = () => toMessage(ctrl.listStates());
  const queue = new DubQueue({ process: async (row, progress, signal) =>
    preprocess(row, await request({ type: "pl.queue.settings" }), progress, signal) });

  const deleting = new Set();
  const compact = new Map();
  const pendingStarts = new Map();
  async function stopListeners(id) {
    const listening = compact.get(id);
    if (listening) {
      broadcast({ type: "pl.compact.cancel", lease: listening.lease });
      await listening.released;
    }
    const matching = ctrl.listStates().filter(task => videoIdentity(task.url) === id);
    await Promise.all(matching.map(task => ctrl.stop(task.tabId)));
  }

  function liveJobs() {
    return ctrl.getRunningTasks().sort((a, b) => Number(b.tabId === ctrl.currentTabId) - Number(a.tabId === ctrl.currentTabId))
      .map(task => ({ id: videoIdentity(task.url), url: task.url, title: task.title, status: "live", detail: task.message }))
      .concat([...compact.values()].map(({ job }) => ({ id: job.id, url: job.url, title: job.title, status: "live" })));
  }
  // The controller drops a finished task right after its final notify; reading
  // the task list a microtask later keeps mirrors from holding stale tasks.
  ctrl.subscribe((event, state) => {
    const remote = remoteEvent(event);
    if (!remote) return;
    const payload = { event: toMessage(remote), state: toMessage(state) };
    queueMicrotask(() => broadcast({ type: INTERPRET_EVENT, ...payload, tasks: snapshot() }));
  });

  /**
   * Panels mirror state and reload archives from IndexedDB, so bulky payloads
   * (dub segments, full line/cue arrays, results) never cross the runtime bus.
   */
  function remoteEvent(event) {
    switch (event?.type) {
      case "dub_segment":
        return null;
      case "archive_saved": {
        const archive = event.archive;
        if (archive?.complete === true && archive.videoId) {
          void queue.markReady(archive.videoId, archive.expireAt).catch(err => console.error("[dub-queue]", err));
        }
        return {
          type: "archive_saved",
          tabId: event.tabId,
          archive: archive ? { videoId: archive.videoId, complete: archive.complete, expireAt: archive.expireAt } : null,
        };
      }
      case "stopped":
        return { type: "stopped", tabId: event.tabId, complete: event.result?.complete };
      default:
        return event;
    }
  }

  function resumeQueue() {
    void queue.drain().then(() => broadcast({ type: "pl.queue.idle" }))
      .catch(err => console.error("[dub-queue]", err));
  }

  async function handle(msg) {
    switch (msg?.op) {
      case "compactClaim": {
        if (!/^pagelens-compact:[a-f0-9-]{36}$/.test(msg.lease)) throw Error("无效的音频任务");
        const id = msg.job.id;
        await queue.claimLive(id);
        const released = navigator.locks.request(msg.lease, () => {
          compact.delete(id);
          queue.live.delete(id);
          resumeQueue();
        });
        compact.set(id, { lease: msg.lease, released, job: msg.job });
        await queue.enqueue(msg.job);
        await queue.setPaused(id, false);
        resumeQueue();
        return { ok: true };
      }
      case "queueAdd":
        await queue.enqueue(msg.job);
        resumeQueue();
        return { ok: true };
      case "queueResume":
        resumeQueue();
        return { ok: true };
      case "queuePause":
      case "queueContinue":
        await queue.setPaused(msg.id, msg.op === "queuePause");
        if (msg.op === "queuePause") await stopListeners(msg.id);
        resumeQueue();
        return { ok: true };
      case "queueMove":
        await queue.move(msg.id, msg.direction);
        resumeQueue();
        return { ok: true };
      case "queueList":
        return { ok: true, jobs: await queue.list(), live: liveJobs() };
      case "queueDelete": {
        deleting.add(msg.id);
        try {
          await queue.setPaused(msg.id, true);
          await stopListeners(msg.id);
          await queue.remove(msg.id);
        } finally {
          deleting.delete(msg.id);
        }
        resumeQueue();
        return { ok: true };
      }
      case "start": {
        const { tab, job } = msg;
        if (!tab?.id) throw new Error("没有可操作的标签页");
        if (ctrl.isRunning(tab.id) || pendingStarts.has(tab.id)) {
          pendingStarts.get(tab.id)?.abort();
          await ctrl.stop(tab.id);
          return { ok: true, stopped: true };
        }
        const ttsOn = isTtsReady(msg.settings?.tts);
        const subtitleOnly = Boolean(msg.subtitleOnly);
        const requireAudio = !subtitleOnly && ttsOn;
        const archiveOptions = {
          requireAudio,
          ...(requireAudio ? { processingVersion: dubArchiveVersion(msg.settings?.asr), allowFallbackVoice: false } : {}),
        };
        const archiveMatches = (archive, duration) => Boolean(archive &&
          !(archive.duration > 0 && duration > 0 && Math.abs(archive.duration - duration) > 3));
        let claimedLive = false;
        let enqueued = false;
        const releaseLive = () => {
          if (!claimedLive || !job) return;
          queue.live.delete(job.id);
          if (!deleting.has(job.id)) resumeQueue();
        };
        const enqueueLive = async () => {
          if (deleting.has(job.id)) return false;
          await queue.enqueue(job);
          enqueued = true;
          if (deleting.has(job.id)) return false;
          await queue.setPaused(job.id, false);
          return !deleting.has(job.id);
        };
        const startup = new AbortController();
        pendingStarts.set(tab.id, startup);
        try {
          const preArchive = await loadTimelineArchive(tab.url, archiveOptions);
          if (subtitleOnly && !preArchive && !startup.signal.aborted) {
            throw new Error("缓存已清除或过期，请重新加入队列");
          }
          const preArchiveMatches = archiveMatches(preArchive, job?.media?.duration);
          if (job && !subtitleOnly) {
            if (deleting.has(job.id)) return { ok: true, stopped: true };
            await queue.claimLive(job.id);
            claimedLive = true;
            // Persist new work before probing the player so an early stop can hand it to the queue.
            if (deleting.has(job.id) || (!preArchiveMatches && !(await enqueueLive()))) {
              releaseLive();
              return { ok: true, stopped: true };
            }
          }
          if (startup.signal.aborted) {
            releaseLive();
            return { ok: true, stopped: true };
          }
          if (claimedLive) resumeQueue();
        } catch (err) {
          releaseLive();
          throw err;
        } finally {
          pendingStarts.delete(tab.id);
        }
        ctrl.start({
          tab,
          settings: msg.settings,
          subtitleOnly,
          generateFull: !subtitleOnly && Boolean(job || msg.generateFull),
          run: async opts => {
            opts.signal.throwIfAborted();
            if (job && deleting.has(job.id)) return;
            const archive = await loadTimelineArchive(tab.url, archiveOptions);
            opts.signal.throwIfAborted();
            if (archive) {
              const player = await opts.video("state");
              opts.signal.throwIfAborted();
              if (job && deleting.has(job.id)) return;
              if (archiveMatches(archive, player?.duration)) {
                if (subtitleOnly || (!ttsOn && !archive.subtitleOnly)) {
                  return playTimelineArchive({ ...archive, audioBlob: null, subtitleOnly: true }, opts);
                }
                return playTimelineArchive(archive, opts);
              }
            }
            if (subtitleOnly) throw new Error("缓存已清除或过期，请重新加入队列");
            if (job && (deleting.has(job.id) || (!enqueued && !(await enqueueLive())))) return;
            opts.signal.throwIfAborted();
            return runPlannedInterpret(opts);
          },
          onCaptionsReady: captions => broadcast({
            type: INTERPRET_EVENT,
            event: { type: "captions_ready", captions: toMessage(captions), tabId: tab.id },
            tasks: snapshot(),
          }),
        }).catch(err => {
          console.error("[interpret-host] start", err);
          const error = errorText(err);
          broadcast({
            type: INTERPRET_EVENT,
            event: { type: "error", error, tabId: tab.id },
            state: { tabId: tab.id, status: "error", fsmState: "error", error },
            tasks: snapshot(),
          });
        }).finally(releaseLive);
        return { ok: true };
      }
      case "stop":
        pendingStarts.get(msg.tabId || ctrl.currentTabId)?.abort();
        await ctrl.stop(msg.tabId);
        return { ok: true };
      case "list":
        return { ok: true, tasks: snapshot(), currentTabId: ctrl.currentTabId };
      case "busy":
        return { ok: true, busy: pendingStarts.size > 0 || queue.isBusy() || ctrl.listStates().some(isActiveState) || Boolean(isBusy()) };
      case "toggleOriginalAudio":
        return { ok: true, originalAudioOn: await ctrl.toggleOriginalAudio(msg.tabId) };
      case "editLine":
        await ctrl.editCurrentLine(msg.tabId, msg.text);
        return { ok: true };
      case "tabRemoved":
        pendingStarts.get(msg.tabId)?.abort();
        await ctrl.handleTabRemoved(msg.tabId);
        return { ok: true };
      default:
        return { ok: false, error: `未知同传指令 ${msg?.op || ""}` };
    }
  }

  runtime.onMessage.addListener((msg, _sender, sendResponse) => {
    if (msg?.type !== INTERPRET_HOST) return false;
    handle(msg).then(sendResponse, err => sendResponse({ ok: false, error: errorText(err) }));
    return true;
  });

  return { controller: ctrl, handle };
}
