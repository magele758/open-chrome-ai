import { DELEGATE_STORAGE_KEY, MAX_CONCURRENT_TASKS } from "./agent/delegate.js";
import { debugLog } from "./debug-log.js";
import { sendPanelBridgeRpc } from "./panel-port.js";
import { inspectPanelSenderWindow, isExtensionPanelSender, resolvePanelSenderWindowId } from "./panel-sender.js";

export const mailKey = (id) => `pl.windowMail.${id}`;
export const WORK_STATUS = { running: "执行中", done: "已完成", failed: "失败", cancelled: "已取消", needs_approval: "待批准" };

export async function listPeerWindows(from) {
  const windows = await chrome.windows.getAll({ windowTypes: ["normal"] });
  const source = windows.find(w => w.id === from);
  if (!source) throw new Error("发起窗口已关闭。");
  return windows.filter(w => w.id !== from && w.incognito === source.incognito).map(w => w.id);
}

function taskEntry(t) {
  return {
    id: t.id, kind: "task", from: t.requesterWindowId, to: t.windowId, text: t.prompt,
    at: t.finishedAt || t.createdAt, status: t.status,
    result: t.status === "running" ? "" : t.error?.message || t.answer || "",
  };
}

function mailError(errorCode, message) {
  const err = new Error(message);
  err.errorCode = errorCode;
  return err;
}

function failureResponse(err, fallback = "窗口消息发送失败。") {
  const error = err?.message || fallback;
  return { ok: false, error, ...(err?.errorCode ? { errorCode: err.errorCode } : {}) };
}

function throwMailResponse(response, fallback) {
  if (response?.ok) return response;
  throw mailError(response?.errorCode, response?.error || fallback);
}

export async function sendWindowMail(from, to, kind, text, capsule, requestKey, extra = {}) {
  const response = await sendPanelBridgeRpc({
    type: "pl.windowMail.send", from, to, kind, text, capsule, requestKey,
    ephemeral: Boolean(extra?.ephemeral),
    parentLeaseId: extra?.parentLeaseId || null,
  }, { retryOnDisconnect: false });
  return throwMailResponse(response, "窗口消息发送失败。").entry;
}

export async function cancelWindowMail(from, id) {
  const response = await sendPanelBridgeRpc(
    { type: "pl.windowMail.cancel", from, id },
    { retryOnDisconnect: false },
  );
  throwMailResponse(response, "取消窗口任务失败。");
  return response;
}

export async function readWindowMail(windowId) {
  const key = mailKey(windowId);
  const data = await chrome.storage.session.get([key, DELEGATE_STORAGE_KEY]);
  const tasks = (data[DELEGATE_STORAGE_KEY] || []).filter(t =>
    Number.isInteger(t.requesterWindowId) && (t.windowId === windowId || t.requesterWindowId === windowId));
  return [...(data[key] || []), ...tasks.map(taskEntry)].sort((a, b) => b.at - a.at);
}

// Subscribe before the first read so a fast return cannot race the subscription.
export function waitForWindowResult(from, id, signal) {
  return new Promise((resolve, reject) => {
    function finish(fn, value) {
      chrome.storage.onChanged.removeListener(changed);
      signal?.removeEventListener("abort", abort);
      fn(value);
    }
    async function abort() {
      try {
        await cancelWindowMail(from, id);
      } catch { /* 本地等待仍要结束 */ }
      finish(reject, new Error("已停止等待，该委派已取消，不会再有结果进收件箱。"));
    }
    function inspect(tasks) {
      const task = tasks?.find(t => t.id === id && t.requesterWindowId === from);
      if (!task) finish(reject, new Error("委派记录已过期。"));
      else if (task.status !== "running") finish(resolve, taskEntry(task));
    }
    function changed(changes, area) {
      if (area === "session" && changes[DELEGATE_STORAGE_KEY]) inspect(changes[DELEGATE_STORAGE_KEY].newValue);
    }
    chrome.storage.onChanged.addListener(changed);
    if (signal?.aborted) return abort();
    signal?.addEventListener("abort", abort, { once: true });
    chrome.storage.session.get(DELEGATE_STORAGE_KEY).then(data => inspect(data[DELEGATE_STORAGE_KEY]), err => finish(reject, err));
  });
}

function isBlankPageUrl(url) {
  const value = String(url || "");
  return value === "" || value === "about:blank" || value.startsWith("chrome://newtab");
}

function isBlankMailTab(tab) {
  if (!tab || typeof tab !== "object") return false;
  if (tab.pendingUrl && !isBlankPageUrl(tab.pendingUrl)) return false;
  return isBlankPageUrl(tab.url);
}

function claimedFrom(msg) {
  if (Number.isInteger(msg?.from)) return msg.from;
  if (Number.isInteger(msg?.fromWindowId)) return msg.fromWindowId;
  return msg?.from ?? null;
}

export function installWindowMail(manager, researchWindows = null, options = {}) {
  const { panelBridge } = options;
  const minGapMs = options.minWindowGapMs ?? 250;
  const maxGapMs = options.maxWindowGapMs ?? 550;
  let lastWindowCreateAt = 0;
  const docWindowById = new Map();
  function rememberDocWindow(docId, windowId) {
    if (!docId || windowId == null) return;
    if (docWindowById.size >= 200 && !docWindowById.has(docId)) {
      const oldest = docWindowById.keys().next().value;
      if (oldest !== undefined) docWindowById.delete(oldest);
    }
    docWindowById.set(docId, windowId);
  }
  async function logDenied({ errorCode, sender, from, kind, bound, viaPort }) {
    let inspection = {};
    try {
      inspection = await inspectPanelSenderWindow(sender);
    } catch {
      inspection = {};
    }
    debugLog("window_mail.denied", {
      level: "warn",
      component: "window-mail",
      errorCode,
      boundWindowId: bound ?? null,
      fromWindowId: from ?? null,
      kind: kind || null,
      sameDocument: Boolean(sender?.documentId && from != null && docWindowById.get(sender.documentId) === from),
      hasTab: Boolean(sender?.tab),
      reason: inspection.reason ?? null,
      hasDocumentId: Boolean(inspection.hasDocumentId),
      contextWindowId: inspection.contextWindowId ?? null,
      rowCount: inspection.rowCount ?? 0,
      viaPort: Boolean(viaPort),
    });
  }
  async function authorize(msg, sender, portCtx) {
    const kind = msg?.kind || null;
    const claimed = claimedFrom(msg);
    const viaPort = Boolean(portCtx?.isPortBound);
    if (!isExtensionPanelSender(sender)) {
      await logDenied({ errorCode: "NOT_SIDE_PANEL", sender, from: claimed, kind, bound: null, viaPort });
      throw mailError("NOT_SIDE_PANEL", "仅侧栏或独立标签页可发送窗口消息。");
    }
    const bound = viaPort
      ? (Number.isInteger(portCtx.boundWindowId) && portCtx.boundWindowId >= 0 ? portCtx.boundWindowId : null)
      : await resolvePanelSenderWindowId(sender);
    const aliasMismatch = Number.isInteger(msg?.from) && Number.isInteger(msg?.fromWindowId) && msg.from !== msg.fromWindowId;
    if (bound == null) {
      await logDenied({ errorCode: "PANEL_WINDOW_UNBOUND", sender, from: claimed, kind, bound: null, viaPort });
      throw mailError("PANEL_WINDOW_UNBOUND", "发送侧栏与窗口不匹配。");
    }
    // The Port binding is the service worker's window. A forged from / fromWindowId never replaces it.
    if (aliasMismatch || bound !== claimed) {
      await logDenied({ errorCode: "WINDOW_SCOPE", sender, from: claimed, kind, bound, viaPort });
      throw mailError("WINDOW_SCOPE", "发送侧栏与窗口不匹配。");
    }
    rememberDocWindow(sender?.documentId || portCtx?.documentId, bound);
    return bound;
  }
  async function seedTabId(win) {
    const created = win?.tabs?.[0]?.id;
    if (Number.isInteger(created)) return created;
    const [active] = await chrome.tabs.query({ windowId: win.id, active: true }).catch(() => []);
    return Number.isInteger(active?.id) ? active.id : null;
  }
  async function rollbackBlankWindow(win) {
    const tabs = await chrome.tabs.query({ windowId: win.id }).catch(() => []);
    if (tabs.length !== 1 || !isBlankMailTab(tabs[0])) return;
    const seedId = win.tabs?.[0]?.id;
    if (seedId != null && tabs[0].id !== seedId) return;
    await chrome.windows.remove(win.id).catch(() => {});
  }
  async function deliver(msg, sender, portCtx) {
    const kind = msg?.kind;
    const from = await authorize(msg, sender, portCtx);
    const to = msg?.to;
    const text = String(msg.text ?? "").trim();
    if (!text || text.length > 8000) throw new Error("消息长度须为 1 至 8000 个字符。");
    const requestKey = typeof msg.requestKey === "string" ? msg.requestKey.slice(0, 500) : "";
    async function startInWindow(windowId, { ephemeral = false, blankTabId = null } = {}) {
      const [tab] = await chrome.tabs.query({ windowId, active: true });
      const task = await manager.start({
        peerRequestKey: requestKey, requesterWindowId: from, windowId, tabId: tab?.id, sourceUrl: tab?.url || "",
        prompt: text, capsule: msg.capsule,
        session: { agentName: `窗口 ${from}`, tokenId: `panel-window:${from}`, modelPlanned: kind === "auto_task" || kind === "task" },
        ephemeral: Boolean(ephemeral),
        blankTabId,
        autoTask: kind === "auto_task",
        mergePromptNavigate: kind === "auto_task",
      });
      return taskEntry(task);
    }
    if (kind === "auto_task") {
      if (!requestKey) throw new Error("缺少自动分工的任务标识。");
      // Serialize allocation only. Each model run holds its own window lock.
      return navigator.locks.request("pl.windowMail.allocate", async () => {
        const previous = (await manager.list()).find(t => t.requesterWindowId === from &&
          t.peerRequestKey === requestKey && t.prompt === text);
        if (previous) return taskEntry(previous);
        if (manager.runningCount() >= MAX_CONCURRENT_TASKS) throw new Error("后台委托任务已满，请等待已有任务完成。");
        const parent = await chrome.windows.get(from);
        if (parent.type !== "normal") throw new Error("请从普通浏览器窗口发起自动分工。");
        if (options.minWindowGapMs !== 0 && lastWindowCreateAt) {
          const gap = minGapMs + Math.random() * (maxGapMs - minGapMs);
          const remain = lastWindowCreateAt + gap - Date.now();
          if (remain > 0) await new Promise((r) => setTimeout(r, remain));
        }
        lastWindowCreateAt = Date.now();
        // A fullscreen parent steals focus if the child is created focused or even unfocused-normal.
        const win = await chrome.windows.create(msg.ephemeral === true && parent.state === "fullscreen"
          ? { type: "normal", state: "minimized", incognito: parent.incognito, url: "about:blank" }
          : { type: "normal", incognito: parent.incognito, focused: false, url: "about:blank" });
        const blankTabId = await seedTabId(win);
        let started = null;
        try {
          const entry = await startInWindow(win.id, { ephemeral: Boolean(msg.ephemeral), blankTabId });
          started = entry;
          if (msg.ephemeral === true && researchWindows?.registerParallelWindow) {
            await researchWindows.registerParallelWindow({
              leaseId: `pt_${entry.id}`,
              ownerWindowId: from,
              sessionId: entry.id,
              runId: msg.parentLeaseId || entry.id,
              taskId: entry.id,
              windowId: win.id,
              anchorTabId: blankTabId,
              incognito: Boolean(parent.incognito),
              mode: "ephemeral",
            });
            if (blankTabId != null && typeof researchWindows.registerParallelTab === "function") {
              await researchWindows.registerParallelTab(entry.id, blankTabId);
            }
          }
          return entry;
        } catch (err) {
          if (started?.id && typeof manager.cancel === "function") await manager.cancel(started.id).catch(() => {});
          await rollbackBlankWindow(win);
          throw err;
        }
      });
    }
    if (!(await listPeerWindows(from)).includes(to)) throw new Error("请选择同一浏览模式下另一个已打开的窗口。");
    if (kind === "task") return startInWindow(to);
    if (kind !== "message") throw new Error("未知消息类型。");
    return navigator.locks.request("pl.windowMail.write", async () => {
      const keys = [mailKey(from), mailKey(to)];
      const data = await chrome.storage.session.get(keys);
      if (requestKey) {
        const prior = (data[keys[0]] || []).find(e => e.requestKey === requestKey && e.from === from && e.to === to && e.text === text);
        if (prior) return prior;
      }
      const entry = { id: crypto.randomUUID(), kind, from, to, text, at: Date.now(), requestKey };
      const update = {};
      for (const key of keys) update[key] = [...(data[key] || []).slice(-49), entry];
      await chrome.storage.session.set(update);
      return entry;
    });
  }
  async function cancelWaiting(msg, sender, portCtx) {
    try {
      const bound = await authorize(msg, sender, portCtx);
      const task = (await manager.list()).find(t => t.id === msg.id && t.requesterWindowId === bound && t.status === "running");
      if (task) await manager.cancel(task.id);
      return { ok: true };
    } catch (err) {
      return failureResponse(err, "取消窗口任务失败。");
    }
  }
  panelBridge?.registerHandler?.("pl.windowMail.", async (msg, ctx) => {
    if (msg?.type === "pl.windowMail.cancel") return cancelWaiting(msg, ctx?.sender, ctx);
    if (msg?.type === "pl.windowMail.send") {
      try {
        return { ok: true, entry: await deliver(msg, ctx?.sender, ctx) };
      } catch (err) {
        return failureResponse(err);
      }
    }
    return { ok: false, error: "未知消息类型。" };
  });
  chrome.runtime.onMessage.addListener((msg, sender, respond) => {
    if (sender.id !== chrome.runtime.id) return false;
    if (msg?.type === "pl.windowMail.cancel") {
      cancelWaiting(msg, sender).then(respond);
      return true;
    }
    if (msg?.type !== "pl.windowMail.send") return false;
    deliver(msg, sender).then(entry => respond({ ok: true, entry }), err => respond(failureResponse(err)));
    return true;
  });
  chrome.windows.onRemoved.addListener(async id => {
    try {
      await chrome.storage.session.remove(mailKey(id));
      // Host teardown closes this window itself. Cancelling here would race a normal finish.
      if (researchWindows?.isDisposingWindow?.(id)) return;
      const tasks = await manager.list();
      await Promise.all(tasks.filter(t => t.requesterWindowId != null && t.status === "running" &&
        (t.windowId === id || t.requesterWindowId === id)).map(t => manager.cancel(t.id)));
    } catch (err) {
      console.warn("[pagelens] 关闭窗口时清理任务失败", err);
    }
  });
}
