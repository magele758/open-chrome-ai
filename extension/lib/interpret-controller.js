/**
 * PageLens Live Interpretation Multi-Task Manager & Controller.
 * Manages video probe, capture setup, stream lifecycle, audio-gain toggle, and multi-tab tasks.
 * Interpretation continues in background when switching tabs until the specific tab is closed or stopped.
 * Video tasks run in the offscreen document (`interpret-host.js`), where `video`
 * is an RPC to the service worker because offscreen pages have no chrome.scripting.
 */

import { debugLog } from "./debug-log.js";
import { injectVideo } from "./chrome.js";
import { runPlannedInterpret as runInterpret } from "./planned-interpret.js";
import { isTtsReady } from "./storage.js";
import { abortRecording, discardCapture } from "./tab-audio.js";

const OWNED_VIDEO_COMMANDS = new Set(["restore", "unwatch", "silence", "watch", "control", "seek"]);

export const InterpretState = {
  IDLE: "idle",
  PREPARING: "preparing",
  RUNNING: "running",
  STOPPING: "stopping",
  ERROR: "error",
};

export class InterpretTask {
  constructor({ tabId, sourceUrl, title = "" }) {
    this.tabId = tabId;
    this.sourceUrl = sourceUrl || "";
    this.title = title || "";
    this.fsmState = InterpretState.IDLE;
    this.abortController = null;
    this.currentCapture = null;
    this.originalAudioOn = false;
    this.streamPlayer = null;
    this.streamStats = null;
    this.details = {
      mode: "audio",
      message: "",
      hint: "",
      src: "",
      zh: "",
      error: "",
    };
  }

  getState() {
    return {
      tabId: this.tabId,
      title: this.title,
      url: this.sourceUrl,
      fsmState: this.fsmState,
      status:
        this.fsmState === InterpretState.RUNNING
          ? "running"
          : this.fsmState === InterpretState.ERROR
          ? "error"
          : "idle",
      originalAudioOn: this.originalAudioOn,
      streamStats: this.streamStats || (this.streamPlayer ? this.streamPlayer.getStats() : null),
      ...this.details,
    };
  }

  isRunning() {
    return this.fsmState === InterpretState.RUNNING || this.fsmState === InterpretState.PREPARING;
  }
}

export class InterpretController {
  constructor({ audioOnly = false, video = injectVideo, engineOptions = {}, run = runInterpret } = {}) {
    this.audioOnly = audioOnly;
    this.video = video;
    this.engineOptions = engineOptions;
    this.run = run;
    this.tasks = new Map();
    this.currentTabId = null;
    this.listeners = new Set();

    // Default fallback state for when no tasks exist
    this.defaultDetails = {
      mode: "audio",
      message: "",
      hint: "",
      src: "",
      zh: "",
      error: "",
    };

    this.audioPlayheadProvider = null;
    this.audioScheduledTimeProvider = null;
    this.isAudioActiveProvider = null;

    if (typeof chrome !== "undefined" && chrome.tabs?.onRemoved) {
      this.onTabRemoved = (removedTabId) => {
        this.handleTabRemoved(removedTabId).catch(() => {});
      };
      chrome.tabs.onRemoved.addListener(this.onTabRemoved);
    }
  }

  /** Detaches the tab-close listener; call when this controller is discarded. */
  dispose() {
    if (this.onTabRemoved && typeof chrome !== "undefined") {
      chrome.tabs?.onRemoved?.removeListener?.(this.onTabRemoved);
    }
    this.onTabRemoved = null;
  }

  setAudioProviders({ getPlayhead, getScheduledTime, isActive } = {}) {
    this.audioPlayheadProvider = getPlayhead || null;
    this.audioScheduledTimeProvider = getScheduledTime || null;
    this.isAudioActiveProvider = isActive || null;
  }

  async handleTabRemoved(tabId) {
    if (this.tasks.has(tabId)) {
      await this.stop(tabId);
    }
  }

  getTask(tabId) {
    const id = tabId || this.currentTabId;
    if (id && this.tasks.has(id)) return this.tasks.get(id);
    return null;
  }

  getState(tabId) {
    const task = this.getTask(tabId);
    if (task) return task.getState();

    // Fallback: only when tabId was not explicitly passed and currentTabId is empty
    if (!tabId && !this.currentTabId) {
      for (const t of this.tasks.values()) {
        if (t.isRunning()) return t.getState();
      }
    }

    return {
      fsmState: InterpretState.IDLE,
      status: "idle",
      originalAudioOn: true,
      ...this.defaultDetails,
    };
  }

  get fsmState() {
    const active = this.getTask();
    return active ? active.fsmState : InterpretState.IDLE;
  }

  get originalAudioOn() {
    const active = this.getTask();
    return active ? active.originalAudioOn : true;
  }

  isRunning(tabId) {
    if (tabId) {
      const task = this.tasks.get(tabId);
      return Boolean(task?.isRunning());
    }
    for (const task of this.tasks.values()) {
      if (task.isRunning()) return true;
    }
    return false;
  }

  listStates() {
    return [...this.tasks.values()].map(task => task.getState());
  }

  getRunningTasks() {
    const out = [];
    for (const task of this.tasks.values()) {
      if (task.isRunning()) out.push(task.getState());
    }
    return out;
  }

  subscribe(listener) {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  notify(event, tabId) {
    const state = this.getState(tabId);
    for (const listener of this.listeners) {
      try {
        listener(event, state);
      } catch (err) {
        console.error("[InterpretController] listener error", err);
      }
    }
  }

  async toggleOriginalAudio(tabId) {
    const targetId = tabId || this.currentTabId;
    if (!targetId) return true;

    const task = this.tasks.get(targetId);
    const prev = task ? task.originalAudioOn : false;
    const next = !prev;

    if (task) task.originalAudioOn = next;
    this.notify({ type: "audio_toggled", originalAudioOn: next, tabId: targetId }, targetId);

    try {
      await this.video(targetId, next ? "restore" : "silence");
      task?.currentCapture?.playback?.setGain?.(next ? 1 : 0);
    } catch (err) {
      if (task) task.originalAudioOn = prev;
      this.notify({ type: "audio_toggled", originalAudioOn: prev, tabId: targetId }, targetId);
      throw new Error("无法切换原声：" + (err?.message || err));
    }
    return next;
  }

  async start({ tab, settings, onCaptionsReady, generateFull = false, subtitleOnly = false, run = this.run }) {
    if (!tab?.id) throw new Error("没有可操作的标签页");
    if (this.isRunning(tab.id)) {
      await this.stop(tab.id);
      return;
    }

    this.currentTabId = tab.id;
    // A stopped task may still be settling while this tab starts again.
    let prev = this.tasks.get(tab.id);
    const hadPrev = Boolean(prev);
    const title = tab.title || prev?.title;
    const task = new InterpretTask({ tabId: tab.id, sourceUrl: tab.url, title });
    this.tasks.set(tab.id, task);

    const abort = new AbortController();
    task.abortController = abort;
    const ownsRun = () => task.abortController === abort && this.tasks.get(tab.id) === task;
    this._watchSeq = (this._watchSeq || 0) + 1;
    const watchId = `${tab.id}:${Date.now()}:${this._watchSeq}`;
    const initialOriginalAudioOn = Boolean(subtitleOnly) || !isTtsReady(settings?.tts);
    let needsInheritedRestore = false;
    let pendingUnwatchId = null;
    task.settled = new Promise(resolve => { task.resolveSettled = resolve; });
    task.fsmState = InterpretState.PREPARING;
    task.details = {
      mode: "audio",
      message: "正在探测播放器并暂停画面…",
      hint: "",
      src: "",
      zh: "",
      error: "",
    };
    this.notify({ type: "preparing", tabId: tab.id }, tab.id);

    try {
      let startAt;
      let openingHold;
      try {
        if (prev?.settled) {
          await prev.settled.catch(() => {});
        }
        needsInheritedRestore = Boolean(prev?._staleRestore);
        pendingUnwatchId = prev?._staleUnwatchId || null;
        prev = null;
        abort.signal.throwIfAborted();
        await this.video(tab.id, "pick", { fresh: true });
        abort.signal.throwIfAborted();
        const st = await this.video(tab.id, "state");
        abort.signal.throwIfAborted();
        startAt = Number(st?.currentTime) || 0;
        openingHold = Boolean(st?.ok && !st.ended && !st.paused);
        const held = await this.video(tab.id, "control", { action: "pause", system: true });
        abort.signal.throwIfAborted();
        const verified = await this.video(tab.id, "state");
        abort.signal.throwIfAborted();
        if (!held?.ok || !verified?.paused) {
          throw new Error("播放器未能暂停，未开始同传。请重试。");
        }
        if (hadPrev && initialOriginalAudioOn && (verified?.silenced || st?.silenced || needsInheritedRestore)) {
          needsInheritedRestore = false;
          await this.video(tab.id, "restore").catch(() => {});
          abort.signal.throwIfAborted();
        }
      } catch (err) {
        if (!abort.signal.aborted && ownsRun()) {
          task.fsmState = InterpretState.ERROR;
          task.details.error = err?.message || String(err);
          this.notify({ type: "error", error: task.details.error, tabId: tab.id }, tab.id);
        }
        return;
      }

      task.currentCapture = null;
      task.originalAudioOn = initialOriginalAudioOn;
      task.streamPlayer = null;
      task.fsmState = InterpretState.RUNNING;
      task.details.message = "同传已开始…";
      this.notify({ type: "started", tabId: tab.id }, tab.id);

      const result = await run({
        ...this.engineOptions,
        tabId: tab.id,
        sourceUrl: tab.url,
        title: tab.title,
        settings,
        bufferSegments: Number(settings?.tts?.bufferSegments) || 5,
        startAt: this.audioOnly ? 0 : startAt,
        openingHold,
        capture: task.currentCapture,
        streamPlayback: false,
        audioOnly: this.audioOnly,
        generateFull,
        subtitleOnly: Boolean(subtitleOnly),
        getAudioPlayhead: () => (this.audioPlayheadProvider ? this.audioPlayheadProvider(tab.id) : 0),
        getAudioScheduledTime: () => (this.audioScheduledTimeProvider ? this.audioScheduledTimeProvider(tab.id) : 0),
        isAudioActive: () => (this.isAudioActiveProvider ? this.isAudioActiveProvider(tab.id) : false),
        signal: abort.signal,
        video: (cmd, arg) => {
          if (this.tasks.get(tab.id) !== task && OWNED_VIDEO_COMMANDS.has(cmd)) {
            if (cmd === "restore") task._staleRestore = true;
            else if (cmd === "unwatch") task._staleUnwatchId = watchId;
            return Promise.resolve({ ok: true, stale: true });
          }
          if (cmd === "restore") {
            needsInheritedRestore = false;
          }
          if (cmd === "watch" || cmd === "unwatch") {
            pendingUnwatchId = null;
            return this.video(tab.id, cmd, {
              ...(arg && typeof arg === "object" ? arg : {}),
              watchId,
            });
          }
          return this.video(tab.id, cmd, arg);
        },
        wantOriginalAudio: () => ownsRun() && task.originalAudioOn,
        onEditable: edit => { task.editLine = edit; },
        onEvent: (ev) => {
          if (!ownsRun()) return;
          if (ev.type === "line") {
            task.details.lineId = ev.editable === false ? null : ev.id;
            task.details.speaker = ev.speaker || '';
            task.details.src = ev.src || "";
            task.details.zh = ev.zh || "";
            task.details.mode = ev.mode || task.details.mode;
            task.details.hint = "";
            this.notify({ type: "line", line: ev, tabId: tab.id }, tab.id);
          } else if (ev.type === "status") {
            task.details.message = ev.message || task.details.message;
            task.details.hint = ev.hint || "";
            task.details.mode = ev.mode || task.details.mode;
            if (ev.clearLine) {
              task.details.src = "";
              task.details.zh = "";
            }
            this.notify({ type: "status", status: ev, tabId: tab.id }, tab.id);
          } else if (ev.type === "stream_stats") {
            task.streamStats = ev.stats;
            this.notify({ type: "stream_stats", stats: ev.stats, tabId: tab.id }, tab.id);
          } else if (ev.type === "warn") {
            task.details.hint = ev.message || "";
            this.notify({ type: "warn", message: ev.message, tabId: tab.id }, tab.id);
          } else if (ev.type === "generation_progress") {
            this.notify({ ...ev, tabId: tab.id }, tab.id);
          } else if (ev.type === "dub_segment") {
            this.notify({ type: "dub_segment", segment: ev.segment, tabId: tab.id }, tab.id);
          } else if (ev.type === "metric") {
            debugLog('interpret.metric', { ...ev, tabId: tab.id });
          } else if (ev.type === "dub_gap" || ev.type === "dub_partial") {
            this.notify({ ...ev, tabId: tab.id }, tab.id);
          } else if (ev.type === "dub_complete") {
            this.notify({ type: "dub_complete", totalLines: ev.totalLines, duration: ev.duration, tabId: tab.id }, tab.id);
          } else if (ev.type === "archive_saved") {
            this.notify({ type: "archive_saved", archive: ev.archive, tabId: tab.id }, tab.id);
          }
        },
      });

      if (!ownsRun()) return;
      if (result?.captions?.status === "ready") {
        onCaptionsReady?.(result.captions);
      }

      task.fsmState = InterpretState.IDLE;
      task.originalAudioOn = true;
      task.details.message = result?.lines?.length ? "同传已结束" : "同传已停止";
      this.notify({ type: "stopped", result, tabId: tab.id }, tab.id);
    } catch (err) {
      if (!ownsRun()) return;
      if (err?.name === "AbortError" || /abort/i.test(err?.message || "")) {
        task.fsmState = InterpretState.IDLE;
        task.details.message = "同传已中止";
        this.notify({ type: "stopped", tabId: tab.id }, tab.id);
      } else {
        task.fsmState = InterpretState.ERROR;
        task.details.error = err.message || String(err);
        debugLog("interpret.error", {
          level: "error",
          component: "interpret",
          errorCode: err?.code ? String(err.code) : "INTERPRET_FAILED",
          message: String(err?.message || err || "").slice(0, 300),
          audioOnly: Boolean(this.audioOnly),
        });
        this.notify({ type: "error", error: task.details.error, tabId: tab.id }, tab.id);
      }
    } finally {
      prev = null;
      task.editLine = null;
      if (task.streamPlayer) {
        try { task.streamPlayer.stop(); } catch {}
        task.streamPlayer = null;
      }
      if (task.abortController === abort) {
        task.originalAudioOn = true;
        task.abortController = null;
      }
      const cap = task.currentCapture;
      task.currentCapture = null;
      if (cap) {
        discardCapture(cap).catch(() => {});
      }
      if (task.fsmState === InterpretState.RUNNING || task.fsmState === InterpretState.PREPARING) {
        task.fsmState = InterpretState.IDLE;
      }
      if (needsInheritedRestore) {
        if (this.tasks.get(tab.id) === task) {
          needsInheritedRestore = false;
          await this.video(tab.id, "restore").catch(() => {});
        } else {
          task._staleRestore = true;
        }
      }
      if (pendingUnwatchId) {
        if (this.tasks.get(tab.id) === task) {
          const staleId = pendingUnwatchId;
          pendingUnwatchId = null;
          await this.video(tab.id, "unwatch", { watchId: staleId }).catch(() => {});
        } else if (!task._staleUnwatchId) {
          task._staleUnwatchId = pendingUnwatchId;
        }
      }
      if (this.tasks.get(tab.id) === task) this.notify({ type: "idle", tabId: tab.id }, tab.id);
      if (this.tasks.get(tab.id) === task) this.tasks.delete(tab.id);
      task.resolveSettled?.();
    }
  }

  getStreamPlayer(tabId) {
    const task = this.getTask(tabId);
    if (task?.streamPlayer) return task.streamPlayer;
    for (const t of this.tasks.values()) {
      if (t.streamPlayer) return t.streamPlayer;
    }
    return null;
  }

  async toggleStreamPlayback(tabId) {
    const player = this.getStreamPlayer(tabId);
    if (!player) return false;
    if (player.state === 'playing' && !player.userPaused) {
      await player.pause();
    } else {
      await player.play();
    }
    this.notify({ type: "stream_toggled", state: player.state, tabId: tabId || this.currentTabId }, tabId);
    return player.state;
  }

  setStreamRate(rate, tabId) {
    const player = this.getStreamPlayer(tabId);
    if (player) {
      player.setPlaybackRate(rate);
      this.notify({ type: "stream_rate", rate: player.playbackRate, tabId: tabId || this.currentTabId }, tabId);
    }
  }

  async editCurrentLine(tabId, text) {
    const task = this.tasks.get(tabId || this.currentTabId);
    if (!task?.editLine || !task.details.lineId) throw new Error('当前没有可修改的配音句段');
    await task.editLine(task.details.lineId, text);
  }

  async stop(tabId) {
    const targetId = tabId || this.currentTabId;
    const task = targetId ? this.tasks.get(targetId) : null;

    if (task) {
      task.fsmState = InterpretState.STOPPING;
      task.abortController?.abort();
      const cap = task.currentCapture;
      task.currentCapture = null;
      task.originalAudioOn = true;
      task.fsmState = InterpretState.IDLE;
      task.details.message = "同传已停止";
      this.notify({ type: "stopped", tabId: targetId }, targetId);
      if (cap) {
        await discardCapture(cap).catch(() => {});
      }
      await task.settled;
      if (this.tasks.get(targetId) === task) this.tasks.delete(targetId);
      return;
    }

    if (targetId) return;

    let stoppedCount = 0;
    const stopping = [...this.tasks.entries()];
    // Stop all tasks if no specific tab given
    for (const [id, t] of stopping) {
      t.fsmState = InterpretState.STOPPING;
      t.abortController?.abort();
      const cap = t.currentCapture;
      t.currentCapture = null;
      t.originalAudioOn = true;
      t.fsmState = InterpretState.IDLE;
      this.notify({ type: "stopped", tabId: id }, id);
      stoppedCount++;
      if (cap) {
        await discardCapture(cap).catch(() => {});
      }
    }
    if (stoppedCount === 0) {
      this.notify({ type: "stopped" });
    }
    abortRecording();
    await Promise.allSettled(stopping.map(([, t]) => t.settled));
    for (const [id, t] of stopping) {
      if (this.tasks.get(id) === t) this.tasks.delete(id);
    }
  }
}
