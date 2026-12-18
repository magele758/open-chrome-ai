/**
 * Service-worker routing for offscreen video interpretation:
 *   panel  --pl.interpret.cmd-->   SW --pl.interpret.host--> offscreen host
 *   host   --pl.interpret.video--> SW (chrome.scripting on the page)
 *   host   --pl.interpret.native-> SW (native messaging, e.g. media helper start)
 *   host   --pl.interpret.event--> panel (and SW, which closes an idle document)
 */
import { loadSettings } from "./storage.js";
import { listDubArchives } from "./audio-composer.js";
import { loadDubJobs, unfinished, unifiedDubList } from "./dub-queue.js";
import { videoIdentity } from "./library.js";
import { injectVideo } from "./chrome.js";
import { NATIVE_HOST_NAME, nativeSend } from "./native-host.js";
import { AUDIO_PAGE, offscreenDoc } from "./offscreen-doc.js";
import { INTERPRET_CMD, INTERPRET_EVENT, INTERPRET_HOST, INTERPRET_NATIVE, INTERPRET_VIDEO, isActiveState } from "./interpret-messages.js";

const errorText = err => err?.message || String(err || "未知错误");

export const LEGACY_DUB_RETRY_ALARM = "pl.dub.save-retry";
export const LEGACY_DUB_FILE_PREFIX = "dub-file:";

/** Clears leftover background dub auto-download alarms and tracking keys from older builds. */
export async function clearLegacyDubDownloads(chromeApi = globalThis.chrome) {
  try {
    await chromeApi?.alarms?.clear?.(LEGACY_DUB_RETRY_ALARM);
  } catch { /* ignore */ }
  try {
    if (typeof chromeApi?.storage?.local?.getKeys !== "function") return;
    const keys = await chromeApi.storage.local.getKeys();
    const stale = (keys || []).filter(k => String(k).startsWith(LEGACY_DUB_FILE_PREFIX));
    if (stale.length) await chromeApi.storage.local.remove(stale);
  } catch { /* ignore */ }
}

/**
 * One lazily opened `connectNative` port reused for event-log batches, so each
 * flush no longer cold-starts a native host process. The host replies in order
 * without request ids, so requests run one at a time; the port closes after
 * `idleMs` without traffic. Any port failure falls back to `sendNativeMessage`.
 */
export function createNativeEventPort(chromeApi, { idleMs = 30000, timeoutMs = 15000 } = {}) {
  let port = null;
  let pending = null;
  let idleTimer = null;
  let chain = Promise.resolve();

  const clearIdle = () => { if (idleTimer) { clearTimeout(idleTimer); idleTimer = null; } };
  function close() {
    clearIdle();
    const current = port;
    port = null;
    if (current) { try { current.disconnect(); } catch { /* already closed */ } }
  }
  function fail(err) {
    const waiting = pending;
    pending = null;
    waiting?.reject(err);
  }
  function open() {
    if (port) return port;
    const next = chromeApi.runtime.connectNative(NATIVE_HOST_NAME);
    next.onMessage.addListener(reply => {
      if (port !== next) return;
      const waiting = pending;
      pending = null;
      waiting?.resolve(reply);
    });
    next.onDisconnect.addListener(() => {
      if (port !== next) return;
      port = null;
      clearIdle();
      fail(new Error(chromeApi.runtime.lastError?.message || "Native port disconnected"));
    });
    port = next;
    return next;
  }
  function once(message) {
    return new Promise((resolve, reject) => {
      clearIdle();
      let timer;
      const settle = fn => value => {
        clearTimeout(timer);
        if (port) idleTimer = setTimeout(close, idleMs);
        fn(value);
      };
      pending = { resolve: settle(resolve), reject: settle(reject) };
      timer = setTimeout(() => {
        // A late reply would be matched to the next request; drop the port.
        close();
        fail(new Error("Native port timed out"));
      }, timeoutMs);
      try {
        open().postMessage(message);
      } catch (err) {
        close();
        fail(err);
      }
    });
  }
  function send(message) {
    const run = chain.then(() => once(message));
    chain = run.catch(() => {});
    return run;
  }
  return { send, close, get connected() { return Boolean(port); } };
}

export function createInterpretRouter({
  chromeApi = globalThis.chrome,
  doc = offscreenDoc,
  video = injectVideo,
  nativePortOptions,
} = {}) {
  // tabId -> videoIdentity(url) of live interpretation started through this worker.
  const activeTabs = new Map();
  let eventPort = null;
  const fromOffscreen = sender => {
    const url = String(sender?.url || sender?.documentUrl || "");
    return Boolean(url) && url.split("#")[0] === chromeApi.runtime.getURL(AUDIO_PAGE);
  };
  const forward = msg => doc.send({ ...msg, type: INTERPRET_HOST });

  const trackStart = (tab, res) => {
    const tabId = tab?.id;
    if (res?.ok && tabId && tab?.url) {
      if (res.stopped) activeTabs.delete(tabId);
      else activeTabs.set(tabId, videoIdentity(tab.url));
    }
    if (!res?.ok || res.stopped) void doc.release().catch(() => {});
    return res;
  };

  async function command(msg) {
    const queueLive = msg.op === "start" && !msg.subtitleOnly && /^https?:\/\//i.test(msg.tab?.url);
    if (msg.op === "queueAdd" || msg.op === "compactClaim" || queueLive) {
      const { url, title, id: tabId } = msg.tab;
      if (!/^https?:\/\//i.test(url)) throw Error("请选择视频网页");
      let media, poster;
      if (tabId && (await chromeApi.tabs.get(tabId).catch(() => null))?.url === url) {
        const found = await video(tabId, "media", { capturePoster: true }).catch(() => null);
        if (found && (await chromeApi.tabs.get(tabId).catch(() => null))?.url === url) {
          poster = found.poster;
          media = { src: found.src, audioSrc: found.audioSrc, duration: found.duration };
        }
      }
      await chromeApi.alarms.create("pl.queue.watch", { delayInMinutes: 1 });
      const res = await doc.withDocument(() => forward({ ...msg, job: { url, title, id: videoIdentity(url), media, poster } }));
      return queueLive ? trackStart(msg.tab, res) : res;
    }
    if (msg.op === "queueList") {
      const archives = await listDubArchives();
      if (await doc.exists()) {
        const res = await forward(msg);
        if (res?.ok) return { ok: true, jobs: unifiedDubList(res.jobs, archives, res.live || []) };
      }
      const jobs = await loadDubJobs();
      const selfId = chromeApi?.runtime?.id || "";
      if (jobs.some(row => unfinished(row) && (!row.ownerId || !selfId || row.ownerId === selfId))) await resumePending();
      return { ok: true, jobs: unifiedDubList(jobs.map(({ media, ...row }) => row), archives, []) };
    }
    if (["queueDelete", "queuePause", "queueContinue", "queueMove"].includes(msg.op)) return doc.withDocument(() => forward(msg));
    if (msg.op === "start") {
      return trackStart(msg.tab, await doc.withDocument(() => forward(msg)));
    }
    if (msg.op === "stop" && msg.tabId) activeTabs.delete(msg.tabId);
    if (!(await doc.exists())) {
      if (msg.op === "list") return { ok: true, tasks: [] };
      if (msg.op === "stop") return { ok: true };
      return { ok: false, error: "同传未在运行" };
    }
    return forward(msg);
  }

  function interpretNativeTimeout(message) {
    const requested = Number(message?.timeoutMs);
    const budget = Number.isFinite(requested) && requested > 0 ? Math.min(Math.floor(requested), 300_000) : 0;
    // Isolated exec keeps the caller's budget. Other forwards match the offscreen
    // proxy, which waits up to 20s for the media helper to start.
    if (message?.op === "exec") return (budget || 60_000) + 5_000;
    return Math.max(20_000, budget);
  }

  async function nativeCall(message) {
    if (message?.op === "events.append" && typeof chromeApi?.permissions?.contains === "function") {
      let granted = false;
      try {
        granted = await chromeApi.permissions.contains({ permissions: ["nativeMessaging"] });
      } catch {
        granted = false;
      }
      if (granted !== true) return { ok: true, result: { ok: false, error: "nativeMessaging_not_granted" } };
    }
    if (chromeApi === globalThis.chrome && !nativePortOptions && typeof chromeApi?.runtime?.connectNative === "function") {
      return { ok: true, result: await nativeSend(message, { interactive: false, timeoutMs: interpretNativeTimeout(message) }) };
    }
    if (message?.op === "events.append" && typeof chromeApi?.runtime?.connectNative === "function") {
      eventPort ||= createNativeEventPort(chromeApi, nativePortOptions);
      try {
        return { ok: true, result: await eventPort.send(message) };
      } catch (err) {
        if (/Specified native messaging host not found|host not found|forbidden/i.test(errorText(err))) {
          return { ok: true, result: { ok: false, error: errorText(err) } };
        }
        /* Other port failures can use a one-shot native message. */
      }
    }
    const response = await chromeApi.runtime.sendNativeMessage(NATIVE_HOST_NAME, message);
    return { ok: true, result: response };
  }

  /** Returns a promise for handled requests, or null when the message is not ours. */
  function handle(msg, sender) {
    switch (msg?.type) {
      case "pl.queue.settings":
        if (!fromOffscreen(sender)) return Promise.resolve({ ok: false });
        return loadSettings().then(result => ({ ok: true, result }));
      case INTERPRET_CMD:
        return command(msg);
      case INTERPRET_VIDEO:
        if (!fromOffscreen(sender)) return Promise.resolve({ ok: false, error: "拒绝：非同传宿主请求" });
        return video(Number(msg.tabId), String(msg.cmd || ""), msg.arg).then(result => ({ ok: true, result }));
      case INTERPRET_NATIVE:
        if (!fromOffscreen(sender)) return Promise.resolve({ ok: false, error: "拒绝：非同传宿主请求" });
        return nativeCall(msg.message);
      default:
        return null;
    }
  }

  function observe(msg) {
    if (msg?.type === "pl.queue.idle") { void doc.release().catch(() => {}); return; }
    if (msg?.type !== INTERPRET_EVENT || msg.event?.type !== "idle") return;
    if (msg.event.tabId) activeTabs.delete(msg.event.tabId);
    if ((msg.tasks || []).some(isActiveState)) return;
    void doc.release().catch(() => {});
  }

  async function tabRemoved(tabId) {
    activeTabs.delete(tabId);
    if (await doc.exists()) await forward({ op: "tabRemoved", tabId }).catch(() => {});
  }

  /** Stops live interpretation when its tab reloads or navigates to another video (SPA or full load). */
  async function tabUpdated(tabId, changeInfo) {
    if (!activeTabs.has(tabId)) return;
    const navigated = changeInfo?.url && videoIdentity(changeInfo.url) !== activeTabs.get(tabId);
    if (changeInfo?.status !== "loading" && !navigated) return;
    activeTabs.delete(tabId);
    if (await doc.exists()) await forward({ op: "stop", tabId }).catch(() => {});
  }

  async function resumePending() {
    const selfId = chromeApi?.runtime?.id || "";
    if (!(await loadDubJobs()).some(row => unfinished(row) && (!row.ownerId || !selfId || row.ownerId === selfId))) return;
    await chromeApi.alarms.create("pl.queue.watch", { delayInMinutes: 1 });
    await doc.withDocument(() => forward({ op: "queueResume" }));
  }

  function startup() {
    void clearLegacyDubDownloads(chromeApi);
    void resumePending();
  }

  function install() {
    void clearLegacyDubDownloads(chromeApi);
    chromeApi.runtime.onStartup?.addListener(startup);
    chromeApi.runtime.onInstalled?.addListener(startup);
    chromeApi.alarms?.onAlarm.addListener(alarm => {
      if (alarm.name === "pl.queue.watch") void resumePending();
    });
    chromeApi.runtime.onMessage.addListener((msg, sender, sendResponse) => {
      observe(msg);
      const pending = handle(msg, sender);
      if (!pending) return false;
      pending.then(sendResponse, err => sendResponse({ ok: false, error: errorText(err) }));
      return true;
    });
    chromeApi.tabs?.onRemoved?.addListener(tabId => { void tabRemoved(tabId); });
    chromeApi.tabs?.onUpdated?.addListener((tabId, changeInfo) => {
      if (!activeTabs.has(tabId)) return;
      void tabUpdated(tabId, changeInfo);
    });
  }

  return { handle, observe, tabRemoved, tabUpdated, install, activeTabs };
}
