/**
 * PageLens 内容页紧急急停监听（content-side panic stop）。
 *
 * 零依赖 ESM 模块，提供：
 * - 急停消息与命令常量（PANIC_STOP_MSG / PANIC_STOP_BROADCAST_MSG / PANIC_STOP_COMMAND / SYNTHETIC_ESC_SETTLE_MS）
 * - 合成 Escape 派发追踪器（防止 CDP 注入的 trusted Escape 自中断）
 * - 完全自包含、可经 chrome.scripting.executeScript({ world: "ISOLATED" }) 注入的监听安装/卸载函数
 * - 宿主侧注入封装（attachContentPanicStop / detachContentPanicStop）与 Service Worker 过滤助手（shouldAcceptContentPanicStop）
 */

export const PANIC_STOP_MSG = "pl.panicStop";
export const PANIC_STOP_BROADCAST_MSG = "pl.panicStop.broadcast";
export const PANIC_STOP_COMMAND = "panic-stop-all";
export const SYNTHETIC_ESC_MSG = "pl.panicStop.syntheticEsc";
export const SYNTHETIC_ESC_SETTLE_MS = 120;
const SYNTHETIC_ESC_IPC_TIMEOUT_MS = 200;

/**
 * 判断 CDP 键盘事件是否为 Escape 键。
 *
 * @param {unknown} event
 * @returns {boolean}
 */
export function isEscapeKeyEvent(event) {
  if (!event || typeof event !== "object") return false;
  return (
    event.key === "Escape"
    || event.code === "Escape"
    || Number(event.windowsVirtualKeyCode) === 27
    || Number(event.nativeVirtualKeyCode) === 27
  );
}

const syntheticEscByTab = new Map();
let nextToken = 1;

function isValidTabId(tabId) {
  return typeof tabId === "number" && Number.isInteger(tabId) && tabId >= 0;
}

/**
 * 标记指定标签页开始一次合成 Escape 派发，返回唯一令牌。
 *
 * @param {number} tabId
 * @returns {number | null} 有效 tabId 返回递增令牌，否则返回 null
 */
export function beginSyntheticEsc(tabId) {
  if (!isValidTabId(tabId)) return null;
  let entry = syntheticEscByTab.get(tabId);
  if (!entry) {
    entry = { activeTokens: new Set(), settleUntil: 0 };
    syntheticEscByTab.set(tabId, entry);
  }
  const token = nextToken++;
  entry.activeTokens.add(token);
  if (syntheticEscByTab.size > 32) {
    const now = Date.now();
    for (const [id, item] of syntheticEscByTab) {
      if (item.activeTokens.size === 0 && now >= item.settleUntil) {
        syntheticEscByTab.delete(id);
      }
    }
  }
  return token;
}

/**
 * 结束指定标签页对应的合成 Escape 派发并延长 settle 抑制窗口。
 * 重复、过期或无效令牌不会递减计数，也不会延长窗口。
 *
 * @param {number} tabId
 * @param {number | null | undefined} token
 * @param {number} [now]
 * @returns {boolean} 是否成功匹配并结束该令牌
 */
export function endSyntheticEsc(tabId, token, now = Date.now()) {
  if (!isValidTabId(tabId) || token == null) return false;
  const entry = syntheticEscByTab.get(tabId);
  if (!entry || !entry.activeTokens.delete(token)) return false;
  const ts = Number.isFinite(now) ? now : Date.now();
  entry.settleUntil = Math.max(entry.settleUntil, ts + SYNTHETIC_ESC_SETTLE_MS);
  return true;
}

/**
 * 判断指定标签页当前是否处于合成 Escape 派发中或其 settle 抑制窗口内。
 * 窗口过期且无在途派发时顺便清理该 tabId 状态。
 *
 * @param {number} tabId
 * @param {number} [now]
 * @returns {boolean}
 */
export function isSyntheticEscActive(tabId, now = Date.now()) {
  if (!isValidTabId(tabId)) return false;
  const entry = syntheticEscByTab.get(tabId);
  if (!entry) return false;
  if (entry.activeTokens.size > 0) return true;
  const ts = Number.isFinite(now) ? now : Date.now();
  if (ts < entry.settleUntil) return true;
  syntheticEscByTab.delete(tabId);
  return false;
}

/**
 * 跨 MV3 上下文包裹一次由 Agent 经 CDP 派发的合成 Escape 键，
 * 在本地和 Service Worker 中同步登记 begin/end 抑制窗口，避免内容页 Esc 急停误触发自中断。
 *
 * @template T
 * @param {number} tabId
 * @param {() => Promise<T> | T} fn
 * @param {{ runtimeSendMessage?: ((msg: object) => Promise<any>) | null, timeoutMs?: number }} [options]
 * @returns {Promise<T>}
 */
export async function withSyntheticEsc(tabId, fn, { runtimeSendMessage, timeoutMs = SYNTHETIC_ESC_IPC_TIMEOUT_MS } = {}) {
  const localToken = beginSyntheticEsc(tabId);
  const sendMessage =
    typeof runtimeSendMessage === "function"
      ? runtimeSendMessage
      : (typeof globalThis.chrome?.runtime?.sendMessage === "function"
        ? (msg) => globalThis.chrome.runtime.sendMessage(msg)
        : null);
  let swToken = null;
  if (sendMessage && isValidTabId(tabId)) {
    let timer = null;
    try {
      const reply = await Promise.race([
        Promise.resolve(sendMessage({ type: SYNTHETIC_ESC_MSG, phase: "begin", tabId })).catch(() => null),
        new Promise((resolve) => {
          timer = setTimeout(() => resolve(null), Math.max(20, Number(timeoutMs) || SYNTHETIC_ESC_IPC_TIMEOUT_MS));
        }),
      ]);
      if (reply && reply.ok === true && reply.token != null) {
        swToken = reply.token;
      }
    } catch {
      /* ignore IPC errors when SW is absent */
    } finally {
      if (timer != null) clearTimeout(timer);
    }
  }
  try {
    return await fn();
  } finally {
    endSyntheticEsc(tabId, localToken);
    if (sendMessage && swToken != null) {
      try {
        Promise.resolve(sendMessage({ type: SYNTHETIC_ESC_MSG, phase: "end", tabId, token: swToken })).catch(() => {});
      } catch {
        /* ignore cleanup IPC failure */
      }
    }
  }
}

/**
 * 在页面 ISOLATED 世界安装被动、捕获阶段的 Escape 急停监听。
 * 必须保持 100% 自包含（不得引用任何模块级常量、函数或闭包）。
 *
 * @param {{ tabId?: number | null, doubleEscWindowMs?: number }} [options]
 * @returns {{ ok: true, installed: true, tabId: number | null, doubleEscWindowMs: number } | { ok: false, error: string }}
 */
export function installContentPanicStopInPage(options) {
  const opts = options && typeof options === "object" ? options : {};
  const resolvedTabId = opts.tabId ?? null;
  const windowMs =
    typeof opts.doubleEscWindowMs === "number" &&
    Number.isFinite(opts.doubleEscWindowMs) &&
    opts.doubleEscWindowMs > 0
      ? opts.doubleEscWindowMs
      : 650;
  const STATE_KEY = Symbol.for("pagelens.contentPanicStop.state");

  if (typeof document === "undefined" || typeof document.addEventListener !== "function") {
    return { ok: false, error: "no_document" };
  }

  const prev = document[STATE_KEY];
  if (
    prev &&
    typeof prev === "object" &&
    typeof prev.listener === "function" &&
    typeof document.removeEventListener === "function"
  ) {
    document.removeEventListener("keydown", prev.listener, prev.capture);
  }

  const state = {
    listener: null,
    capture: true,
    lastEscAt: null,
    tabId: resolvedTabId,
    doubleEscWindowMs: windowMs,
  };

  const listener = (e) => {
    if (!e || !e.isTrusted || e.isComposing || e.repeat || e.key !== "Escape") return;
    const ts = Date.now();
    const isDouble =
      state.lastEscAt !== null && ts - state.lastEscAt >= 0 && ts - state.lastEscAt <= windowMs;
    state.lastEscAt = isDouble ? null : ts;
    try {
      const runtime = globalThis.chrome?.runtime;
      if (runtime && typeof runtime.sendMessage === "function") {
        const res = runtime.sendMessage({
          type: "pl.panicStop",
          tabId: resolvedTabId,
          isDouble,
          ts,
        });
        if (res && typeof res.then === "function") {
          res.then(
            (reply) => {
              if (reply && reply.ignored === true && reply.reason === "synthetic_esc" && state.lastEscAt === ts) {
                state.lastEscAt = null;
              }
            },
            () => {},
          );
        } else if (res && typeof res.catch === "function") {
          res.catch(() => {});
        }
      }
    } catch {}
  };

  state.listener = listener;
  document.addEventListener("keydown", listener, { capture: true, passive: true });
  document[STATE_KEY] = state;

  return { ok: true, installed: true, tabId: resolvedTabId, doubleEscWindowMs: windowMs };
}

/**
 * 卸载页面 ISOLATED 世界中的 Escape 急停监听。
 * 必须保持 100% 自包含（不得引用任何模块级常量、函数或闭包）。
 *
 * @returns {{ ok: true, removed: boolean } | { ok: false, error: string }}
 */
export function removeContentPanicStopInPage() {
  const STATE_KEY = Symbol.for("pagelens.contentPanicStop.state");
  if (typeof document === "undefined") {
    return { ok: false, error: "no_document" };
  }
  const prev = document[STATE_KEY];
  if (prev && typeof prev === "object") {
    if (typeof prev.listener === "function" && typeof document.removeEventListener === "function") {
      document.removeEventListener("keydown", prev.listener, prev.capture);
    }
    delete document[STATE_KEY];
    return { ok: true, removed: true };
  }
  return { ok: true, removed: false };
}

async function runPageScript(tabId, func, args, injectImpl) {
  const exec =
    typeof injectImpl === "function"
      ? injectImpl
      : globalThis.chrome?.scripting?.executeScript
        ? (details) => chrome.scripting.executeScript(details)
        : null;
  if (!exec) {
    throw new Error("chrome.scripting.executeScript 不可用。");
  }
  const res = await exec({
    target: { tabId },
    world: "ISOLATED",
    func,
    args,
  });
  return Array.isArray(res) ? res[0]?.result : res;
}

/**
 * 向指定标签页注入内容页 Escape 急停监听。
 *
 * @param {number} tabId
 * @param {{ injectImpl?: Function | null, doubleEscWindowMs?: number }} [options]
 * @returns {Promise<object>}
 */
export async function attachContentPanicStop(tabId, { injectImpl, doubleEscWindowMs = 650 } = {}) {
  if (!isValidTabId(tabId)) {
    return { ok: false, error: "invalid_tab_id" };
  }
  return runPageScript(tabId, installContentPanicStopInPage, [{ tabId, doubleEscWindowMs }], injectImpl);
}

/**
 * 从指定标签页移除内容页 Escape 急停监听。
 *
 * @param {number} tabId
 * @param {{ injectImpl?: Function | null }} [options]
 * @returns {Promise<object>}
 */
export async function detachContentPanicStop(tabId, { injectImpl } = {}) {
  if (!isValidTabId(tabId)) {
    return { ok: false, error: "invalid_tab_id" };
  }
  return runPageScript(tabId, removeContentPanicStopInPage, [], injectImpl);
}

/**
 * 判断 Service Worker 是否应接受来自内容页的急停消息。
 * 绝不信任消息体中的 payload.ts 来绕过合成 Escape 抑制。
 *
 * @param {unknown} payload
 * @param {{ isSyntheticActive?: ((tabId: number) => boolean) | boolean }} [options]
 * @returns {boolean}
 */
export function shouldAcceptContentPanicStop(payload, options) {
  if (!payload || typeof payload !== "object") return false;
  const { tabId } = payload;
  const opts = options && typeof options === "object" ? options : {};
  if (typeof opts.isSyntheticActive === "function") {
    return !opts.isSyntheticActive(tabId);
  }
  if (typeof opts.isSyntheticActive === "boolean") {
    return !opts.isSyntheticActive;
  }
  return !isSyntheticEscActive(tabId);
}
