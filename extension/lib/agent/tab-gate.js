/**
 * Per-tab operation serialization, window focus mutex, and session tab leases.
 *
 * Acquisition order is fixed: focus:<windowId> → tab:<tabId> → pagelens-clipboard.
 * Release is the reverse. The same session may re-enter a lock it already holds
 * at the same or a lower mode so nested tool calls do not self-deadlock.
 */

import { READ_ONLY_TOOLS } from "./trust/tool-classes.js";

export const DEFAULT_TAB_WAIT_MS = 15_000;
export const DEFAULT_HOLD_TIMEOUT_MS = 60_000;
export const CLIPBOARD_LOCK_KEY = "pagelens-clipboard";

const NONE = Object.freeze({ tabMode: "none", needsFocus: false, needsClipboard: false });
const SHARED = Object.freeze({ tabMode: "shared", needsFocus: false, needsClipboard: false });
const EXCLUSIVE = Object.freeze({ tabMode: "exclusive", needsFocus: false, needsClipboard: false });

const CLIPBOARD_TOOLS = new Set(["paste_into_page", "clipboard_write", "copy_selection"]);

/** These tools use browser-wide, window, or session state without targeting a tab. */
export const TAB_INDEPENDENT_TOOLS = new Set([
  "list_tabs",
  "list_tab_groups",
  "list_saved_tab_groups",
  "list_task_windows",
  "read_window_inbox",
  "search_tool_artifact",
  "read_tool_page",
  "request_toolsets",
  "get_settings",
  "list_downloads",
  "search_bookmarks",
  "search_history",
  "recently_closed_tabs",
  "recall",
  "recall_visual_history",
  "library_info",
  "hub_list_agents",
  "hub_get_status",
  "hub_find_reference",
]);

/** Named mutating tools. scroll_page is classified read-only for trust, but it changes scroll position. */
const EXCLUSIVE_TAB_TOOLS = new Set([
  "click",
  "fill",
  "select_option",
  "press_key",
  "act_element",
  "jev_next_action",
  "jev_run_task",
  "run_js",
  "scroll_page",
  "trusted_click",
  "set_checks",
  "hover",
  "trusted_type",
  "press_keys",
  "drag_drop",
  "input_batch",
  "upload_file",
  "handle_dialog",
  "navigate_tab",
  "reload_tab",
  "close_tab",
]);

/** 原子批次工具不能与同会话的其他标签操作交错重入。 */
const NON_REENTRANT_TAB_TOOLS = new Set(["input_batch", "handle_dialog"]);

/** Listed with the shared tools even though trust marks cookie reads as privileged. */
const SHARED_TAB_TOOLS = new Set(["get_cookies"]);

export function focusLockKey(windowId) {
  return `pagelens-focus-${windowId}`;
}

export function tabLockKey(tabId) {
  return `pagelens-tab-${tabId}`;
}

function argObject(args) {
  return args && typeof args === "object" ? args : {};
}

function screenshotNeedsFocus(args) {
  if (args.fullPage || args.selector) return false;
  if (args.cdp === true || args.cdpEnabled === true || args.background === true || args.backgroundCdp === true) {
    return false;
  }
  return true;
}

export function lockModeForTool(toolName, args = {}) {
  const safe = argObject(args);
  if (TAB_INDEPENDENT_TOOLS.has(toolName)) return { ...NONE };
  if (toolName === "switch_tab") {
    return { tabMode: "exclusive", needsFocus: true, needsClipboard: false };
  }
  if (toolName === "open_tab") {
    return { tabMode: "none", needsFocus: safe.active === true, needsClipboard: false };
  }
  if (toolName === "screenshot") {
    return { tabMode: "exclusive", needsFocus: screenshotNeedsFocus(safe), needsClipboard: false };
  }
  if (CLIPBOARD_TOOLS.has(toolName)) {
    return { tabMode: "exclusive", needsFocus: false, needsClipboard: true };
  }
  if (EXCLUSIVE_TAB_TOOLS.has(toolName)) return { ...EXCLUSIVE };
  if (SHARED_TAB_TOOLS.has(toolName) || READ_ONLY_TOOLS.has(toolName)) return { ...SHARED };
  return { ...NONE };
}

function abortError(signal) {
  const reason = signal?.reason;
  if (reason && typeof reason === "object" && reason.name === "AbortError") return reason;
  try {
    return new DOMException("The operation was aborted.", "AbortError");
  } catch {
    const err = new Error("The operation was aborted.");
    err.name = "AbortError";
    return err;
  }
}

function isAbortError(err) {
  return err?.name === "AbortError";
}

function presentId(id) {
  return id != null && id !== "";
}

function sessionKey(sessionId) {
  if (sessionId == null || sessionId === "") return null;
  return String(sessionId);
}

function finiteNumber(value, fallback) {
  return typeof value === "number" && Number.isFinite(value) ? value : fallback;
}

/**
 * In-memory shared/exclusive queue used when Web Locks are absent.
 * FIFO: a compatible shared request does not skip a queued exclusive request.
 * Abort removes the waiter and wakes whoever is now at the front.
 */
function createMemoryLocks() {
  const records = new Map();

  function recordFor(name) {
    let record = records.get(name);
    if (!record) {
      record = { exclusive: false, shared: 0, queue: [] };
      records.set(name, record);
    }
    return record;
  }

  function grantable(record, mode) {
    if (record.queue.length || record.exclusive) return false;
    if (mode === "exclusive" && record.shared > 0) return false;
    return true;
  }

  function pump(record) {
    while (record.queue.length) {
      const next = record.queue[0];
      if (next.settled) {
        record.queue.shift();
        continue;
      }
      if (next.mode === "exclusive") {
        if (record.shared > 0 || record.exclusive) return;
      } else if (record.exclusive) {
        return;
      }
      record.queue.shift();
      next.grant();
      if (next.mode === "exclusive") return;
    }
  }

  function request(name, options, callback) {
    if (typeof options === "function") {
      callback = options;
      options = {};
    }
    options = options || {};
    const mode = options.mode === "shared" ? "shared" : "exclusive";
    const signal = options.signal || null;
    if (signal?.aborted) return Promise.reject(abortError(signal));

    const record = recordFor(name);
    let released = false;
    const release = () => {
      if (released) return;
      released = true;
      if (mode === "exclusive") record.exclusive = false;
      else record.shared = Math.max(0, record.shared - 1);
      pump(record);
    };
    const start = (lock) => {
      let finished;
      try {
        finished = callback(lock);
      } catch (err) {
        release();
        return Promise.reject(err);
      }
      return Promise.resolve(finished).then(
        (value) => {
          release();
          return value;
        },
        (err) => {
          release();
          throw err;
        },
      );
    };

    if (grantable(record, mode)) {
      if (mode === "exclusive") record.exclusive = true;
      else record.shared += 1;
      return start({ name, mode });
    }

    return new Promise((resolve, reject) => {
      const waiter = {
        mode,
        settled: false,
        grant() {
          if (waiter.settled) return;
          waiter.settled = true;
          signal?.removeEventListener("abort", onAbort);
          if (signal?.aborted) {
            reject(abortError(signal));
            pump(record);
            return;
          }
          if (mode === "exclusive") record.exclusive = true;
          else record.shared += 1;
          start({ name, mode }).then(resolve, reject);
        },
      };
      const onAbort = () => {
        if (waiter.settled) return;
        waiter.settled = true;
        const index = record.queue.indexOf(waiter);
        if (index >= 0) record.queue.splice(index, 1);
        signal?.removeEventListener("abort", onAbort);
        reject(abortError(signal));
        pump(record);
      };
      record.queue.push(waiter);
      if (signal) signal.addEventListener("abort", onAbort, { once: true });
    });
  }

  return { request };
}

function resolveLocksApi(locks) {
  if (locks && typeof locks.request === "function") return locks;
  const nativeLocks = globalThis.navigator?.locks;
  if (nativeLocks && typeof nativeLocks.request === "function") return nativeLocks;
  return createMemoryLocks();
}

export function createTabGate({
  locks,
  waitTimeoutMs = DEFAULT_TAB_WAIT_MS,
  holdTimeoutMs = DEFAULT_HOLD_TIMEOUT_MS,
  setTimer = setTimeout,
  clearTimer = clearTimeout,
} = {}) {
  const defaultWaitMs = finiteNumber(waitTimeoutMs, DEFAULT_TAB_WAIT_MS);
  const leaseMs = finiteNumber(holdTimeoutMs, DEFAULT_HOLD_TIMEOUT_MS);
  const locksApi = resolveLocksApi(locks);
  /** @type {Map<string, Map<string, { sessionId: unknown, title: string, mode: string, reentrant: boolean, count: number, at: number, releasePrimitive: () => void }>>} */
  const activeHolders = new Map();
  /** @type {Map<string, { sessionId: unknown, title: string, claimedAt: number }>} */
  const leases = new Map();

  function holdersFor(name) {
    let map = activeHolders.get(name);
    if (!map) {
      map = new Map();
      activeHolders.set(name, map);
    }
    return map;
  }

  function describeHolder(name) {
    const map = activeHolders.get(name);
    if (!map || map.size === 0) return { holderSessionId: "", holderTitle: "" };
    let best = null;
    for (const record of map.values()) {
      if (!best || record.at < best.at) best = record;
    }
    const id = best.sessionId;
    return {
      holderSessionId: id == null || typeof id === "symbol" ? "" : id,
      holderTitle: best.title || "",
    };
  }

  function busyError({ tabId, name, kind, waitedMs, windowId }) {
    const holder = describeHolder(name);
    const who = holder.holderTitle || (holder.holderSessionId !== "" ? String(holder.holderSessionId) : "其他会话");
    let message;
    if (kind === "focus") message = `窗口 ${windowId} 前台正被「${who}」占用，已等待 ${waitedMs}ms。`;
    else if (kind === "clipboard") message = `剪贴板正被「${who}」占用，已等待 ${waitedMs}ms。`;
    else message = `标签 ${tabId} 正被「${who}」使用，已等待 ${waitedMs}ms。`;
    return Object.assign(new Error(message), {
      code: "TAB_BUSY",
      tabId: tabId ?? null,
      holderSessionId: holder.holderSessionId,
      holderTitle: holder.holderTitle,
      waitedMs,
    });
  }

  function covers(heldMode, requestedMode) {
    return heldMode === "exclusive" || requestedMode === "shared";
  }

  function releaseRecord(name, key) {
    const map = activeHolders.get(name);
    const record = map?.get(key);
    if (!record) return;
    record.count -= 1;
    if (record.count > 0) return;
    map.delete(key);
    if (map.size === 0) activeHolders.delete(name);
    record.releasePrimitive();
  }

  /**
   * Ask the underlying lock. The returned promise resolves only once the lock is held.
   * The callback keeps the primitive until release() — including Web Locks stand-ins that
   * ignore AbortSignal. An abort while queued rejects immediately and, on a late grant,
   * returns without running work so the next waiter is not stuck.
   */
  function requestLock(name, mode, signal, onQueued) {
    if (signal?.aborted) return Promise.reject(abortError(signal));

    let releaseHold = () => {};
    const hold = new Promise((resolve) => {
      releaseHold = resolve;
    });
    let phase = "wait";
    let settled = false;
    let grantSettle = () => {};
    let grantFail = () => {};
    const granted = new Promise((resolve, reject) => {
      grantSettle = resolve;
      grantFail = reject;
    });
    const timers = { notify: null };

    const fail = (err) => {
      if (settled) return;
      settled = true;
      if (phase === "wait") phase = "skip";
      if (timers.notify != null) clearTimer(timers.notify);
      grantFail(err);
    };
    const onAbort = () => {
      if (phase !== "wait") return;
      fail(abortError(signal));
    };
    if (signal) signal.addEventListener("abort", onAbort, { once: true });

    let sawCallback = false;
    const callback = async () => {
      sawCallback = true;
      if (timers.notify != null) clearTimer(timers.notify);
      signal?.removeEventListener("abort", onAbort);
      if (phase === "skip" || signal?.aborted) {
        phase = "done";
        return;
      }
      phase = "held";
      if (!settled) {
        settled = true;
        grantSettle({
          release() {
            if (phase !== "held") return;
            phase = "done";
            releaseHold();
          },
        });
      }
      await hold;
    };

    let done;
    try {
      done = locksApi.request(name, { mode, signal }, callback);
    } catch (err) {
      signal?.removeEventListener("abort", onAbort);
      fail(err);
      return granted;
    }

    if (!sawCallback && phase === "wait") {
      timers.notify = setTimer(() => {
        timers.notify = null;
        if (!sawCallback && phase === "wait") onQueued?.();
      }, 0);
    }

    Promise.resolve(done).then(
      () => {
        if (phase === "wait") fail(new Error(`锁 ${name} 在授予前结束。`));
      },
      (err) => {
        if (phase === "held") return;
        fail(isAbortError(err) ? abortError(signal) : err);
      },
    );
    return granted;
  }

  async function acquireNamed(stage, ctx) {
    const key = sessionKey(ctx.sessionId);
    if (key != null) {
      const existing = activeHolders.get(stage.name)?.get(key);
      if (existing && existing.reentrant !== false && stage.reentrant !== false && covers(existing.mode, stage.mode)) {
        existing.count += 1;
        let released = false;
        return () => {
          if (released) return;
          released = true;
          releaseRecord(stage.name, key);
        };
      }
    }

    const budget = Math.max(0, ctx.deadline - Date.now());
    const startedAt = Date.now();
    const controller = new AbortController();
    let timedOut = false;
    let userAborted = Boolean(ctx.signal?.aborted);
    const onUserAbort = () => {
      userAborted = true;
      if (!controller.signal.aborted) controller.abort(ctx.signal?.reason);
    };
    if (userAborted) throw abortError(ctx.signal);
    if (ctx.signal) ctx.signal.addEventListener("abort", onUserAbort, { once: true });

    const timeoutId = setTimer(() => {
      timedOut = true;
      if (!controller.signal.aborted) controller.abort();
    }, budget);

    try {
      const handle = await requestLock(stage.name, stage.mode, controller.signal, () => ctx.onQueued?.());
      const holderKey = key ?? Symbol("anon");
      const map = holdersFor(stage.name);
      map.set(holderKey, {
        sessionId: ctx.sessionId ?? "",
        title: ctx.sessionTitle || "",
        mode: stage.mode,
        reentrant: stage.reentrant !== false,
        count: 1,
        at: Date.now(),
        releasePrimitive: () => handle.release(),
      });
      let released = false;
      return () => {
        if (released) return;
        released = true;
        releaseRecord(stage.name, holderKey);
      };
    } catch (err) {
      if (userAborted || ctx.signal?.aborted) throw abortError(ctx.signal);
      if (timedOut || isAbortError(err)) {
        throw busyError({
          tabId: ctx.tabId,
          windowId: ctx.windowId,
          name: stage.name,
          kind: stage.kind,
          waitedMs: Math.max(0, Date.now() - startedAt),
        });
      }
      throw err;
    } finally {
      clearTimer(timeoutId);
      ctx.signal?.removeEventListener("abort", onUserAbort);
    }
  }

  function stagesFor(request) {
    const mode = lockModeForTool(request.toolName, request.args);
    const stages = [];
    if (mode.needsFocus && presentId(request.windowId)) {
      stages.push({ name: focusLockKey(request.windowId), mode: "exclusive", kind: "focus" });
    }
    if (mode.tabMode !== "none" && presentId(request.tabId)) {
      stages.push({
        // A pending dialog can block a CDP command while input_batch holds the tab.
        name: request.toolName === "handle_dialog" ? `${tabLockKey(request.tabId)}-dialog` : tabLockKey(request.tabId),
        mode: mode.tabMode,
        kind: "tab",
        reentrant: !NON_REENTRANT_TAB_TOOLS.has(request.toolName),
      });
    }
    if (mode.needsClipboard) {
      stages.push({ name: CLIPBOARD_LOCK_KEY, mode: "exclusive", kind: "clipboard" });
    }
    return stages;
  }

  async function runLocked(request, stages, fn) {
    const waitMs = finiteNumber(request.waitTimeoutMs, defaultWaitMs);
    const ctx = {
      windowId: request.windowId,
      tabId: request.tabId,
      sessionId: request.sessionId,
      sessionTitle: request.sessionTitle || "",
      signal: request.signal || null,
      deadline: Date.now() + Math.max(0, waitMs),
      onQueued: request.onQueued || null,
    };
    const releases = [];
    try {
      for (const stage of stages) {
        releases.push(await acquireNamed(stage, ctx));
      }
      return await fn();
    } finally {
      for (let i = releases.length - 1; i >= 0; i -= 1) {
        try {
          releases[i]();
        } catch {
          // A release failure must not skip the remaining locks.
        }
      }
    }
  }

  async function run(request = {}, fn) {
    if (typeof fn !== "function") throw new TypeError("tab gate run expects a function");
    const normalized = request || {};
    if (normalized.signal?.aborted) throw abortError(normalized.signal);
    return runLocked(normalized, stagesFor(normalized), fn);
  }

  async function runFocus(windowId, options = {}, fn) {
    if (typeof fn !== "function") throw new TypeError("tab gate runFocus expects a function");
    const opts = options || {};
    if (opts.signal?.aborted) throw abortError(opts.signal);
    if (!presentId(windowId)) return fn();
    return runLocked(
      {
        windowId,
        tabId: null,
        sessionId: opts.sessionId,
        sessionTitle: opts.sessionTitle || "",
        signal: opts.signal || null,
        waitTimeoutMs: opts.waitTimeoutMs,
        onQueued: opts.onQueued || null,
      },
      [{ name: focusLockKey(windowId), mode: "exclusive", kind: "focus" }],
      fn,
    );
  }

  function leaseKey(tabId) {
    return String(tabId);
  }

  function liveLease(tabId, now = Date.now()) {
    const key = leaseKey(tabId);
    const record = leases.get(key);
    if (!record) return null;
    if (leaseMs >= 0 && now - record.claimedAt >= leaseMs) {
      leases.delete(key);
      return null;
    }
    return record;
  }

  function copyOwner(record) {
    if (!record) return null;
    return { sessionId: record.sessionId, title: record.title, claimedAt: record.claimedAt };
  }

  function claimTab(tabId, owner = {}) {
    const sessionId = owner?.sessionId;
    if (sessionId == null || sessionId === "") return false;
    const current = liveLease(tabId);
    if (current && current.sessionId !== sessionId) return false;
    const title = owner.title ? String(owner.title) : current?.title || "";
    leases.set(leaseKey(tabId), { sessionId, title, claimedAt: Date.now() });
    return true;
  }

  function getTabOwner(tabId) {
    return copyOwner(liveLease(tabId));
  }

  function releaseTab(tabId, sessionId) {
    const key = leaseKey(tabId);
    const record = leases.get(key);
    if (record && record.sessionId === sessionId) leases.delete(key);
  }

  function releaseSessionTabs(sessionId) {
    for (const [key, record] of leases) {
      if (record.sessionId === sessionId) leases.delete(key);
    }
  }

  function checkTabOwnership(tabId, sessionId) {
    const owner = getTabOwner(tabId);
    return { owned: owner == null || owner.sessionId === sessionId, owner };
  }

  async function readContextValue(value, args, tool) {
    if (typeof value === "function") return value(args, tool);
    return value;
  }

  function combineSignals(first, second) {
    if (!first || !second || first === second) {
      return { signal: first || second || null, cleanup() {} };
    }
    const controller = new AbortController();
    const onFirst = () => controller.abort(first.reason);
    const onSecond = () => controller.abort(second.reason);
    if (first.aborted) onFirst();
    else if (second.aborted) onSecond();
    else {
      first.addEventListener("abort", onFirst, { once: true });
      second.addEventListener("abort", onSecond, { once: true });
    }
    return {
      signal: controller.signal,
      cleanup() {
        first.removeEventListener("abort", onFirst);
        second.removeEventListener("abort", onSecond);
      },
    };
  }

  function wrapTools(tools, context = {}) {
    const list = Array.isArray(tools) ? tools : [];
    const ctx = context || {};
    return list.map((tool) => {
      if (!tool || typeof tool.execute !== "function") return tool;
      const original = tool.execute;
      return {
        ...tool,
        async execute(args, runtime) {
          const mode = lockModeForTool(tool.name, args);
          // 不占任何锁的工具直接执行，也适用于没有活动标签的会话。
          if (mode.tabMode === "none" && !mode.needsFocus && !mode.needsClipboard) {
            return original.call(tool, args, runtime);
          }
          const tabId = mode.tabMode === "none"
            ? null
            : await readContextValue(ctx.resolveTabId, args, tool);
          const windowId = await readContextValue(ctx.getWindowId, args, tool);
          const sessionId = await readContextValue(ctx.getSessionId, args, tool);
          const sessionTitle = await readContextValue(ctx.getSessionTitle, args, tool);
          const ctxSignal = await readContextValue(ctx.getAbortSignal, args, tool);
          const combined = combineSignals(ctxSignal, runtime?.signal);
          let announced = false;
          let cleared = false;
          const clearWait = () => {
            if (!announced || cleared) return;
            cleared = true;
            ctx.onWaitState?.({ waiting: false });
          };
          try {
            return await run(
              {
                windowId,
                tabId,
                sessionId,
                sessionTitle: sessionTitle || "",
                toolName: tool.name,
                args,
                signal: combined.signal,
                onQueued: () => {
                  if (announced) return;
                  announced = true;
                  ctx.onWaitState?.({ waiting: true, tabId, toolName: tool.name });
                },
              },
              () => {
                clearWait();
                return original.call(tool, args, runtime);
              },
            );
          } finally {
            combined.cleanup();
            clearWait();
          }
        },
      };
    });
  }

  return {
    run,
    runFocus,
    claimTab,
    getTabOwner,
    releaseTab,
    releaseSessionTabs,
    checkTabOwnership,
    wrapTools,
  };
}

let sharedGate = null;
export function getTabGate() {
  sharedGate ||= createTabGate();
  return sharedGate;
}
