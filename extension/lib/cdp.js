/**
 * chrome.debugger（CDP）会话管理：按需附加、引用计数、空闲自动分离，并记录 JS 对话框与文件选择器事件。
 * 附加期间 Chrome 会在页面顶部显示「正在调试此浏览器」横幅，所以空闲后尽快分离。
 * Page 事件域（Page.enable）与挂载解耦，只在需要弹窗 / 文件选择器事件时开启。
 */

const PROTOCOL = "1.3";
export const DEFAULT_IDLE_MS = 20000;
export const DEFAULT_SHORT_IDLE_MS = 2500;

const PAGE_EVENT_METHODS = new Set(["Page.setInterceptFileChooserDialog", "Page.handleJavaScriptDialog"]);

export function cdpAvailable(api = globalThis.chrome?.debugger) {
  return typeof api?.attach === "function" && typeof api?.sendCommand === "function";
}

export function createCdp({
  api = globalThis.chrome?.debugger,
  idleMs = DEFAULT_IDLE_MS,
  shortIdleMs = DEFAULT_SHORT_IDLE_MS,
  setTimer = setTimeout,
  clearTimer = clearTimeout,
} = {}) {
  const sessions = new Map();

  const session = (tabId) => {
    let s = sessions.get(tabId);
    if (!s) {
      s = {
        attached: false,
        attaching: null,
        pageEventsEnabled: false,
        pageEventsEnabling: null,
        holders: 0,
        generation: 0,
        dialog: null,
        drag: null,
        dialogWaiters: new Set(),
        chooserWaiters: new Set(),
        timer: null,
        idleOverrideMs: null,
        focusEmulated: false,
        dragInterceptActive: false,
        chooserInterceptActive: false,
      };
      sessions.set(tabId, s);
    }
    return s;
  };

  const rawSend = (tabId, method, params) => api.sendCommand({ tabId }, method, params);

  const unavailable = () => new Error("当前环境没有 chrome.debugger，无法使用可信输入。");

  const busyError = () => {
    const busy = new Error("该标签已被 DevTools 或其他调试器占用，请先关闭它的开发者工具。");
    busy.code = "DEBUGGER_BUSY";
    return busy;
  };

  function armIdle(tabId, delay) {
    const s = session(tabId);
    if (s.timer) clearTimer(s.timer);
    s.timer = null;
    if (!s.attached || s.holders > 0 || s.dialog) return;
    const ms = delay ?? s.idleOverrideMs ?? idleMs;
    if (!(ms > 0)) return;
    s.timer = setTimer(() => {
      const cur = sessions.get(tabId);
      if (!cur?.attached || cur.holders > 0 || cur.dialog) return;
      detach(tabId).catch(() => {});
    }, ms);
    s.timer?.unref?.();
  }

  function closeSession(s) {
    s.generation += 1;
    if (s.timer) clearTimer(s.timer);
    s.timer = null;
    s.attached = false;
    s.attaching = null;
    s.pageEventsEnabled = false;
    s.pageEventsEnabling = null;
    s.dialog = null;
    s.drag = null;
    s.focusEmulated = false;
    s.dragInterceptActive = false;
    s.chooserInterceptActive = false;
    s.holders = 0;
    s.idleOverrideMs = null;
    for (const waiter of [...s.dialogWaiters]) {
      try {
        waiter(null);
      } catch {
        /* waiter 已失效 */
      }
    }
    s.dialogWaiters.clear();
    const closed = new Error("调试会话已断开");
    for (const entry of [...s.chooserWaiters]) {
      if (entry?.timer) clearTimer(entry.timer);
      try {
        entry.fn({ __closed: true, error: closed });
      } catch {
        /* waiter 已失效 */
      }
    }
    s.chooserWaiters.clear();
  }

  function trackFocus(s, method, params) {
    if (method === "Emulation.setFocusEmulationEnabled") s.focusEmulated = Boolean(params?.enabled);
  }

  async function attachOnly(tabId) {
    if (!cdpAvailable(api)) throw unavailable();
    const s = session(tabId);
    if (s.attached) return s;
    if (!s.attaching) {
      const startGen = s.generation;
      const flight = (async () => {
        try {
          await api.attach({ tabId }, PROTOCOL);
        } catch (err) {
          const message = err?.message || String(err);
          // 同上下文并发已由 attaching 合并。already attached 仍表示被 DevTools / 其他调试器占用，
          // 不能因为 sendCommand 碰巧成功就收养（测试 mock 的 sendCommand 默认总是成功）。
          if (/already attached/i.test(message)) throw busyError();
          throw new Error(`无法附加调试器：${message}`);
        }
        if (s.generation !== startGen) {
          try {
            await api.detach({ tabId });
          } catch {
            /* 代次已变，这次附加作废 */
          }
          return;
        }
        s.generation += 1;
        s.attached = true;
      })();
      s.attaching = flight;
      flight.finally(() => {
        if (s.attaching === flight) s.attaching = null;
      }).catch(() => {});
    }
    await s.attaching;
    if (!s.attached) throw new Error("调试会话已断开");
    return s;
  }

  async function enablePageEvents(tabId) {
    const s = session(tabId);
    if (!s.attached || s.pageEventsEnabled) return;
    if (!s.pageEventsEnabling) {
      const gen = s.generation;
      const flight = (async () => {
        try {
          await rawSend(tabId, "Page.enable");
        } catch {
          /* 与旧实现一致：Page.enable 失败不阻断后续输入 */
        }
        if (s.generation === gen && s.attached) s.pageEventsEnabled = true;
      })();
      s.pageEventsEnabling = flight;
      flight.finally(() => {
        if (s.pageEventsEnabling === flight) s.pageEventsEnabling = null;
      }).catch(() => {});
    }
    await s.pageEventsEnabling;
  }

  async function ensure(tabId, { pageEvents = false } = {}) {
    const attached = await attachOnly(tabId);
    const attachedGen = attached.generation;
    if (pageEvents) await enablePageEvents(tabId);
    const s = session(tabId);
    if (!s.attached || s.generation !== attachedGen) throw new Error("调试会话已断开");
    if (s.holders === 0 && !s.dialog) armIdle(tabId, s.idleOverrideMs ?? idleMs);
    return s;
  }

  async function ensurePageEvents(tabId) {
    const attached = await attachOnly(tabId);
    const attachedGen = attached.generation;
    await enablePageEvents(tabId);
    const s = session(tabId);
    if (!s.attached || s.generation !== attachedGen) throw new Error("调试会话已断开");
    return s;
  }

  function hold(tabId) {
    const s = session(tabId);
    const gen = s.generation;
    s.holders += 1;
    if (s.timer) {
      clearTimer(s.timer);
      s.timer = null;
    }
    return () => {
      if (s.generation !== gen) return;
      if (s.holders > 0) s.holders -= 1;
      if (s.holders === 0 && !s.dialog && s.attached) armIdle(tabId, s.idleOverrideMs ?? idleMs);
    };
  }

  async function send(tabId, method, params = {}) {
    if (PAGE_EVENT_METHODS.has(method)) await ensurePageEvents(tabId);
    else await ensure(tabId);
    const s = session(tabId);
    const gen = s.generation;
    const release = hold(tabId);
    try {
      if (!s.attached || s.generation !== gen) throw new Error("调试会话已断开");
      const result = await rawSend(tabId, method, params);
      if (s.attached && s.generation === gen) trackFocus(s, method, params);
      return result;
    } finally {
      release();
    }
  }

  async function sendIfAttached(tabId, method, params = {}) {
    const s = sessions.get(tabId);
    if (!s?.attached) return undefined;
    const gen = s.generation;
    if (!s.attached || s.generation !== gen) return undefined;
    const result = await rawSend(tabId, method, params);
    const cur = sessions.get(tabId);
    if (cur?.attached && cur.generation === gen) trackFocus(cur, method, params);
    return result;
  }

  function getGeneration(tabId) {
    return sessions.get(tabId)?.generation ?? 0;
  }

  async function sendIfGeneration(tabId, expectedGeneration, method, params = {}) {
    const s = sessions.get(tabId);
    const currentGen = s?.generation ?? 0;
    if (!s?.attached || !Number.isInteger(expectedGeneration) || expectedGeneration <= 0 || currentGen !== expectedGeneration) {
      return {
        sent: false,
        ok: false,
        generation: currentGen,
        error: !s?.attached ? "调试会话已断开" : "调试会话代次已变更",
      };
    }
    try {
      const result = await rawSend(tabId, method, params);
      const cur = sessions.get(tabId);
      const afterGen = cur?.generation ?? 0;
      if (cur?.attached && afterGen === expectedGeneration) {
        trackFocus(cur, method, params);
        return { sent: true, ok: true, result, generation: afterGen };
      }
      return { sent: true, ok: false, result, error: "调试会话已断开", generation: afterGen };
    } catch (err) {
      const afterGen = sessions.get(tabId)?.generation ?? 0;
      return {
        sent: true,
        ok: false,
        error: err?.message || String(err),
        ...(err?.code ? { code: err.code } : {}),
        generation: afterGen,
      };
    }
  }

  async function acquire(tabId, { pageEvents = false, idleMs: override } = {}) {
    await ensure(tabId, { pageEvents });
    const s = session(tabId);
    if (!s.attached) throw new Error("调试会话已断开");
    if (override != null) s.idleOverrideMs = override;
    const gen = s.generation;
    s.holders += 1;
    if (s.timer) {
      clearTimer(s.timer);
      s.timer = null;
    }
    let released = false;
    return {
      tabId,
      generation: gen,
      release() {
        if (released) return;
        released = true;
        if (s.generation !== gen) return;
        if (s.holders > 0) s.holders -= 1;
        if (s.holders === 0 && !s.dialog && s.attached) armIdle(tabId, s.idleOverrideMs ?? shortIdleMs);
      },
    };
  }

  async function detach(tabId) {
    const s = sessions.get(tabId);
    if (!s) return;
    const wasAttached = s.attached;
    const pending = Boolean(s.attaching || s.pageEventsEnabling || s.dialogWaiters.size > 0 || s.chooserWaiters.size > 0 || s.timer || s.dialog || s.drag);
    if (!wasAttached && !pending) return;
    closeSession(s);
    if (!wasAttached) return;
    try {
      await api.detach({ tabId });
    } catch {
      /* 标签已关闭或已被分离 */
    }
  }

  function pendingDialog(tabId) {
    return sessions.get(tabId)?.dialog || null;
  }

  /** 返回 { promise, cancel }：对话框弹出时 resolve；已有未处理的对话框则立即 resolve。 */
  function watchDialog(tabId) {
    const s = session(tabId);
    let waiter;
    const promise = new Promise((resolve) => {
      waiter = resolve;
      if (s.dialog) resolve(s.dialog);
      else s.dialogWaiters.add(waiter);
    });
    return { promise, cancel: () => s.dialogWaiters.delete(waiter) };
  }

  function takeDragData(tabId) {
    const s = sessions.get(tabId);
    const data = s?.drag || null;
    if (s) s.drag = null;
    return data;
  }

  function waitFileChooser(tabId, timeoutMs = 5000) {
    const s = session(tabId);
    const gen = s.generation;
    return new Promise((resolve, reject) => {
      const entry = { timer: null, fn: null };
      entry.timer = setTimer(() => {
        s.chooserWaiters.delete(entry);
        reject(new Error("点击后没有弹出文件选择框，目标可能不是上传控件。"));
      }, timeoutMs);
      entry.fn = (event) => {
        if (entry.timer) clearTimer(entry.timer);
        entry.timer = null;
        if (event?.__closed || s.generation !== gen) {
          reject(event?.error instanceof Error ? event.error : new Error("调试会话已断开"));
          return;
        }
        resolve(event);
      };
      s.chooserWaiters.add(entry);
    });
  }

  function onEvent(source, method, params) {
    const tabId = source?.tabId;
    const s = sessions.get(tabId);
    if (!s?.attached) return;
    if (method === "Page.javascriptDialogOpening") {
      s.dialog = {
        type: params?.type || "alert",
        message: params?.message || "",
        defaultPrompt: params?.defaultPrompt || "",
        url: params?.url || "",
      };
      for (const waiter of [...s.dialogWaiters]) waiter(s.dialog);
      s.dialogWaiters.clear();
    } else if (method === "Page.javascriptDialogClosed") {
      s.dialog = null;
      if (s.holders === 0 && s.attached) armIdle(tabId, s.idleOverrideMs ?? idleMs);
    } else if (method === "Input.dragIntercepted") {
      s.drag = params?.data || null;
    } else if (method === "Page.fileChooserOpened") {
      for (const entry of [...s.chooserWaiters]) entry.fn(params || {});
      s.chooserWaiters.clear();
    }
  }

  function onDetach(source) {
    const s = sessions.get(source?.tabId);
    // 自己调用的 detach 已经结算过；这里只处理外部断开（用户关掉调试横幅）。
    if (!s?.attached) return;
    closeSession(s);
  }

  function setFocusEmulated(tabId, enabled, expectedGeneration) {
    if (expectedGeneration != null) {
      const s = sessions.get(tabId);
      if (!s?.attached || s.generation !== expectedGeneration) return Boolean(s?.focusEmulated);
      s.focusEmulated = Boolean(enabled);
      return s.focusEmulated;
    }
    const s = session(tabId);
    s.focusEmulated = Boolean(enabled);
    return s.focusEmulated;
  }

  function tryBeginDragIntercept(tabId) {
    const s = session(tabId);
    if (s.dragInterceptActive) return false;
    s.dragInterceptActive = true;
    return true;
  }

  function endDragIntercept(tabId) {
    const s = sessions.get(tabId);
    if (s) s.dragInterceptActive = false;
  }

  function tryBeginChooserIntercept(tabId) {
    const s = session(tabId);
    if (s.chooserInterceptActive) return false;
    s.chooserInterceptActive = true;
    return true;
  }

  function endChooserIntercept(tabId) {
    const s = sessions.get(tabId);
    if (s) s.chooserInterceptActive = false;
  }

  api?.onEvent?.addListener?.(onEvent);
  api?.onDetach?.addListener?.(onDetach);

  return {
    ensure,
    send,
    detach,
    pendingDialog,
    watchDialog,
    waitFileChooser,
    takeDragData,
    isAttached: (id) => Boolean(sessions.get(id)?.attached),
    getGeneration,
    acquire,
    ensurePageEvents,
    sendIfAttached,
    sendIfGeneration,
    setFocusEmulated,
    tryBeginDragIntercept,
    endDragIntercept,
    tryBeginChooserIntercept,
    endChooserIntercept,
    shortIdleMs,
    idleMs,
  };
}

let shared = null;
export function getCdp() {
  shared ||= createCdp();
  return shared;
}
