/**
 * Service Worker host for isolated research window RPCs, browser event tracking,
 * parallel auto-task window registration, and SW-restart orphan reconciliation.
 *
 * A fresh instance is created unless `options.singleton === true` (the extension
 * service worker). Tests keep the default so listeners and reconcile stay isolated.
 */

import { createResearchWindowManager } from "./research-window.js";
import { inspectPanelSenderWindow, isExtensionPanelSender, resolvePanelSenderWindowId } from "../panel-sender.js";
import { debugLog } from "../debug-log.js";

export const RESEARCH_WINDOW_MSG_PREFIX = "pl.researchWindow.";

const SIDE_PANEL_ERROR = "仅侧栏或独立标签页可操作研究窗口。";
const CROSS_WINDOW_ERROR = "无权访问其他窗口的研究会话。";
const UNBOUND_ERROR = "侧栏窗口绑定不可用，无法确认研究会话所属窗口。";

let singletonService = null;

function watch(work) {
  try {
    Promise.resolve(work()).catch(() => {});
  } catch {
    // Listener must not take down the service worker.
  }
}

function envelope(result) {
  if (result && typeof result === "object" && !Array.isArray(result)) {
    if (Object.prototype.hasOwnProperty.call(result, "ok")) return result;
    return { ok: true, ...result };
  }
  if (result == null) return { ok: true };
  return { ok: true, result };
}

/**
 * Install the Service Worker research window service.
 * @param {object} [options]
 * @param {object} [options.manager]
 * @param {object} [options.delegateManager]
 * @param {object} [options.chromeApi]
 * @param {object} [options.storage]
 * @param {object} [options.locks]
 * @param {object} [options.cdp]
 * @param {boolean} [options.singleton]
 * @param {{ registerHandler?: Function }} [options.panelBridge]
 */
export function installResearchWindowService(options = {}) {
  if (options.singleton === true && singletonService) return singletonService;

  const chromeApi = options.chromeApi || globalThis.chrome;
  const manager = options.manager || createResearchWindowManager({
    chromeApi,
    storage: options.storage,
    locks: options.locks,
    cdp: options.cdp,
  });
  let delegateManager = options.delegateManager || null;

  function isSidePanelSender(sender) {
    return isExtensionPanelSender(sender, chromeApi);
  }

  function boundWindowId(sender) {
    return resolvePanelSenderWindowId(sender, chromeApi);
  }

  async function runReconcile() {
    const listed = delegateManager;
    let isTaskRunning;
    if (typeof listed?.list === "function") {
      try {
        const tasks = await listed.list();
        if (!Array.isArray(tasks)) {
          isTaskRunning = async () => true;
        } else {
          const running = new Set(
            tasks.filter((task) => task && task.status === "running" && task.id != null).map((task) => task.id),
          );
          isTaskRunning = async (taskId) => running.has(taskId);
        }
      } catch {
        // List is what marks leftover RUNNING tasks INTERRUPTED. If it fails, keep windows.
        isTaskRunning = async () => true;
      }
    }
    return manager.reconcile(isTaskRunning ? { isTaskRunning } : {});
  }

  const reconciled = new Promise((resolve) => {
    queueMicrotask(() => {
      runReconcile().then(resolve, () => resolve(null));
    });
  });

  const service = {
    manager,
    reconciled,
    setDelegateManager(dm) {
      delegateManager = dm || null;
    },
    reconcile() {
      return runReconcile();
    },
    async registerParallelWindow(params) {
      return manager.registerWindow({ ...params, purpose: "parallel_research" });
    },
    async registerParallelTab(taskId, tabId) {
      const lease = await manager.getLeaseByTaskId(taskId);
      if (!lease) return false;
      return manager.registerTab(lease.leaseId, tabId);
    },
    async cleanupTaskWindow(taskId, opts = {}) {
      const lease = await manager.getLeaseByTaskId(taskId);
      if (!lease) return { cleaned: false, skipped: true };
      return manager.cleanupLease(lease.leaseId, opts);
    },
    isDisposingWindow(windowId) {
      return manager.isDisposingWindow(windowId);
    },
    getLeaseByTaskId(taskId) {
      return manager.getLeaseByTaskId(taskId);
    },
  };

  chromeApi.tabs?.onDetached?.addListener((tabId, info) => {
    watch(() => manager.handleTabDetached(tabId, info));
  });
  chromeApi.tabs?.onRemoved?.addListener((tabId) => {
    watch(() => manager.handleTabRemoved(tabId));
  });
  chromeApi.windows?.onRemoved?.addListener((windowId) => {
    watch(() => manager.handleWindowRemoved(windowId));
  });

  chromeApi.runtime?.onMessage?.addListener((msg, sender, sendResponse) => {
    if (typeof msg?.type !== "string" || !msg.type.startsWith(RESEARCH_WINDOW_MSG_PREFIX)) return;
    // Single-shot messages stay on strict getContexts binding. Port proof is a separate channel.
    handleMessage(msg, sender).then(sendResponse, (err) => {
      sendResponse({ ok: false, error: err?.message || String(err) });
    });
    return true;
  });

  if (typeof options.panelBridge?.registerHandler === "function") {
    options.panelBridge.registerHandler(RESEARCH_WINDOW_MSG_PREFIX, (payload, ctx) => handleMessage(payload, ctx?.sender, {
      viaPort: ctx?.isPortBound === true,
      boundWindowId: ctx?.boundWindowId,
    }));
  }

  if (options.singleton === true) singletonService = service;
  return service;

  async function handleMessage(msg, sender, auth = null) {
    const action = typeof msg?.type === "string" && msg.type.startsWith(RESEARCH_WINDOW_MSG_PREFIX)
      ? msg.type.slice(RESEARCH_WINDOW_MSG_PREFIX.length)
      : null;
    const viaPort = auth?.viaPort === true;
    const deny = async (errorCode, error, bound, lease) => {
      let inspection = null;
      try {
        inspection = await inspectPanelSenderWindow(sender, chromeApi);
      } catch {
        inspection = null;
      }
      debugLog("research_window.denied", {
        level: "warn",
        component: "research-window",
        errorCode,
        action,
        boundWindowId: bound ?? null,
        msgWindowId: msg?.ownerWindowId ?? null,
        leaseOwnerWindowId: lease?.ownerWindowId ?? null,
        sameDocument: Boolean(lease?.ownerDocumentId && sender?.documentId && lease.ownerDocumentId === sender.documentId),
        hasTab: Boolean(sender?.tab),
        reason: inspection?.reason ?? null,
        hasDocumentId: inspection?.hasDocumentId ?? (typeof sender?.documentId === "string" && sender.documentId.length > 0),
        contextWindowId: inspection?.contextWindowId ?? null,
        rowCount: inspection?.rowCount ?? 0,
        viaPort,
      });
      return { ok: false, error, errorCode };
    };
    if (!isSidePanelSender(sender)) return deny("NOT_SIDE_PANEL", SIDE_PANEL_ERROR, null, null);
    const portBound = Number.isInteger(auth?.boundWindowId) && auth.boundWindowId >= 0 ? auth.boundWindowId : null;
    const bound = viaPort ? portBound : await boundWindowId(sender);
    if (bound == null) {
      const lease = msg.leaseId != null ? await manager.getLease(msg.leaseId).catch(() => null) : null;
      return deny("PANEL_WINDOW_UNBOUND", UNBOUND_ERROR, null, lease);
    }
    if (msg.ownerWindowId !== bound) {
      const lease = msg.leaseId != null ? await manager.getLease(msg.leaseId).catch(() => null) : null;
      return deny("WINDOW_SCOPE", CROSS_WINDOW_ERROR, bound, lease);
    }
    if (msg.leaseId != null) {
      const lease = await manager.getLease(msg.leaseId);
      if (lease && lease.ownerWindowId !== bound) {
        const sameDocument = Boolean(lease.ownerDocumentId && sender?.documentId && lease.ownerDocumentId === sender.documentId);
        if (!sameDocument) return deny("WINDOW_SCOPE", CROSS_WINDOW_ERROR, bound, lease);
        const rebound = await manager.rebindOwnerWindow?.(msg.leaseId, bound);
        if (rebound === false) return deny("WINDOW_SCOPE", CROSS_WINDOW_ERROR, bound, lease);
      }
    }
    switch (action) {
      case "openTab":
        return envelope(await manager.openTab({
          leaseId: msg.leaseId,
          ownerWindowId: bound,
          ownerDocumentId: sender.documentId ?? null,
          sessionId: msg.sessionId,
          runId: msg.runId,
          mode: msg.mode,
          url: msg.url,
          active: msg.active ?? false,
          muted: msg.muted ?? true,
        }));
      case "searchTab":
        return envelope(await manager.searchTab({
          leaseId: msg.leaseId,
          ownerWindowId: bound,
          ownerDocumentId: sender.documentId ?? null,
          sessionId: msg.sessionId,
          runId: msg.runId,
          mode: msg.mode,
          text: msg.text,
          newTab: msg.newTab ?? true,
          currentTabId: msg.currentTabId ?? null,
        }));
      case "closeTab":
      case "closeOwnedTab":
        return envelope(await manager.closeOwnedTab(msg.leaseId, msg.tabId));
      case "touchTab":
        return envelope(await manager.touchTab(msg.leaseId, msg.tabId));
      case "markKeep":
        return envelope(await manager.markKeep(msg.leaseId, { tabIds: msg.tabIds }));
      case "dispose":
        return envelope(await manager.cleanupLease(msg.leaseId, {
          reason: msg.reason || "done",
          force: Boolean(msg.force),
        }));
      case "status":
        return { ok: true, lease: (await manager.getLease(msg.leaseId)) ?? null };
      default:
        return { ok: false, error: "未知研究窗口操作。" };
    }
  }
}
