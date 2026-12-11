export const PANEL_PATH = "sidepanel/index.html";
export const FULL_TAB_MODE = "tab";
export const OPEN_FULL_TAB_MSG = "pl.surface.openFullTab";
export const FOCUS_SESSION_MSG = "pl.surface.focusSession";
export const WHOAMI_WINDOW_MSG = "pl.surface.whoami";
export const OPEN_FULL_TAB_MENU_ID = "pagelens-open-full-tab";
export const FULLTAB_HANDOFF_KEY = "pl.fullTab.handoff";

export function isExtensionPanelUrl(url, api = globalThis.chrome) {
  try {
    const actual = new URL(url);
    const expected = new URL(api.runtime.getURL(PANEL_PATH));
    // Some URL implementations expose extension origins as "null".
    return actual.protocol === expected.protocol
      && actual.origin === expected.origin
      && actual.host === expected.host
      && actual.pathname === expected.pathname;
  } catch {
    return false;
  }
}

export function isExtensionPanelSender(sender, api = globalThis.chrome) {
  if (!sender || sender.id !== api?.runtime?.id || !isExtensionPanelUrl(sender.url, api)) return false;
  return !sender.tab || isExtensionPanelUrl(sender.tab.url, api);
}

export async function resolvePanelSenderWindowId(sender, api = globalThis.chrome) {
  if (!sender?.documentId || !isExtensionPanelSender(sender, api)) return null;
  const expectedType = sender.tab ? "TAB" : "SIDE_PANEL";
  const rows = await api.runtime.getContexts({
    contextTypes: [expectedType],
    documentIds: [sender.documentId],
  });
  const mine = (rows || []).find(row => row.documentId === sender.documentId);
  if (!mine || !Number.isInteger(mine.windowId) || mine.windowId < 0) return null;
  if (mine.contextType != null && mine.contextType !== expectedType) return null;
  if (mine.documentUrl != null && !isExtensionPanelUrl(mine.documentUrl, api)) return null;
  if (Number.isInteger(sender.tab?.windowId) && mine.windowId !== sender.tab.windowId) return null;
  return mine.windowId;
}

export function getExtensionPanelOrigin(api = globalThis.chrome) {
  try {
    const url = new URL(api.runtime.getURL(PANEL_PATH));
    // Chrome serializes the sender's extension origin even if URL.origin is opaque.
    if (url.protocol === "chrome-extension:" && url.origin === "null") {
      return `${url.protocol}//${url.host}`;
    }
    return url.origin === "null" ? null : url.origin;
  } catch {
    return null;
  }
}

function hasValidPanelContextShape(row) {
  return row && typeof row === "object" && !Array.isArray(row)
    && typeof row.contextType === "string"
    && typeof row.documentUrl === "string"
    && Number.isInteger(row.windowId) && row.windowId >= -1
    && (row.documentId == null || (typeof row.documentId === "string" && row.documentId.length > 0))
    && (row.documentOrigin == null || typeof row.documentOrigin === "string")
    && (row.documentLifecycle == null || typeof row.documentLifecycle === "string")
    && (row.frameId == null || Number.isInteger(row.frameId))
    && (row.incognito == null || typeof row.incognito === "boolean");
}

export async function inspectPanelSenderWindow(sender, api = globalThis.chrome, onContextIncognito) {
  const hasTab = Boolean(sender?.tab);
  const hasDocumentId = typeof sender?.documentId === "string" && sender.documentId.length > 0;
  const hasFrameId = sender?.frameId != null;
  const expectedType = hasTab ? "TAB" : "SIDE_PANEL";
  const diagnostics = {
    windowId: null,
    reason: "invalid_sender",
    expectedType,
    hasTab,
    hasDocumentId,
    hasFrameId,
    rowCount: 0,
    contextWindowId: null,
    compatibleForPort: false,
    matchingContexts: [],
  };
  if (!isExtensionPanelSender(sender, api)) return diagnostics;
  const origin = getExtensionPanelOrigin(api);
  if ((sender.origin != null && sender.origin !== origin)
    || (hasFrameId && sender.frameId !== 0)
    || (sender.documentId != null && !hasDocumentId)
    || (sender.documentLifecycle != null && sender.documentLifecycle !== "active")) return diagnostics;

  if (hasTab && !hasDocumentId) {
    diagnostics.reason = "sender_document_id_missing";
    return diagnostics;
  }

  const query = { contextTypes: [expectedType] };
  if (hasTab) query.documentIds = [sender.documentId];
  let rows;
  try {
    rows = await api.runtime.getContexts(query);
  } catch {
    diagnostics.reason = "lookup_error";
    return diagnostics;
  }
  if (!Array.isArray(rows)) {
    diagnostics.reason = "invalid_context_shape";
    return diagnostics;
  }
  diagnostics.rowCount = rows.length;
  if (!rows.length) {
    diagnostics.reason = "lookup_empty";
    return diagnostics;
  }
  for (const row of rows) {
    if (!hasValidPanelContextShape(row)) {
      diagnostics.reason = "invalid_context_shape";
      return diagnostics;
    }
  }

  diagnostics.reason = "context_mismatch";
  if (rows.some(row => row.contextType !== expectedType)) return diagnostics;
  const candidates = hasDocumentId ? rows.filter(row => row.documentId === sender.documentId) : rows;
  if (hasDocumentId && candidates.length !== 1) return diagnostics;
  const matching = candidates.filter(row => isExtensionPanelUrl(row.documentUrl, api)
    && (row.frameId == null || row.frameId === 0)
    && (row.documentLifecycle == null || row.documentLifecycle === "active"));
  if (!matching.length || matching.some(row => row.documentOrigin != null && row.documentOrigin !== origin)) {
    return diagnostics;
  }
  diagnostics.matchingContexts = matching.map((row) => ({
    windowId: row.windowId,
    incognito: typeof row.incognito === "boolean" ? row.incognito : null,
    documentId: row.documentId || null,
  }));
  const [first] = matching;
  if (Number.isInteger(sender.tab?.windowId) && sender.tab.windowId !== first.windowId) return diagnostics;
  // Without a sender document ID, sibling panels only provide shared context evidence.
  if (matching.every(row => row.windowId === first.windowId)) diagnostics.contextWindowId = first.windowId;
  if (typeof first.incognito === "boolean" && matching.every(row => row.incognito === first.incognito)) {
    onContextIncognito?.(first.incognito);
  }
  diagnostics.compatibleForPort = !hasTab && (!hasDocumentId || first.windowId !== 0);
  if (!hasDocumentId) {
    diagnostics.reason = "sender_document_id_missing";
  } else if (first.windowId === -1) {
    diagnostics.reason = "window_id_none";
  } else {
    diagnostics.windowId = first.windowId;
    diagnostics.reason = "ok";
  }
  return diagnostics;
}

export function buildFullTabUrl({ sessionId = "", sourceWindowId = null, sourceTabId = null } = {}, api = globalThis.chrome) {
  const url = new URL(api.runtime.getURL(PANEL_PATH));
  url.searchParams.set("mode", FULL_TAB_MODE);
  if (sessionId) url.searchParams.set("session", sessionId);
  if (Number.isInteger(sourceWindowId) && sourceWindowId >= 0) url.searchParams.set("sourceWindowId", sourceWindowId);
  if (Number.isInteger(sourceTabId) && sourceTabId >= 0) url.searchParams.set("sourceTabId", sourceTabId);
  return url.toString();
}

let pendingFullTabLaunch = Promise.resolve();

export async function openOrFocusFullTab({ sessionId = "", sourceWindowId = null, sourceTabId = null, newTab = false } = {}, api = globalThis.chrome) {
  // The menu and runtime messages share a queue so their tab lookups and creates run in order.
  const launched = pendingFullTabLaunch.then(launch);
  pendingFullTabLaunch = launched.catch(() => {});
  return launched;

  async function launch() {
    if (!newTab) {
      let matches = [];
      try {
        const tabs = await api.tabs.query({});
        matches = tabs.filter(tab => isExtensionPanelUrl(tab.url, api));
      } catch {
        // The launcher can still create a tab when the lookup fails.
      }
      const existing = matches.find(tab => tab.windowId === sourceWindowId)
        ?? matches.find(tab => !tab.incognito);
      if (existing) {
        await focusWindow(existing.windowId);
        await api.tabs.update(existing.id, { active: true });
        if (sessionId || (Number.isInteger(sourceTabId) && sourceTabId >= 0)) {
          try {
            await api.storage?.session?.set?.({
              [FULLTAB_HANDOFF_KEY]: {
                sessionId: sessionId || "", sourceWindowId, sourceTabId,
                targetTabId: existing.id, createdAt: Date.now(),
              },
            });
          } catch {
            // The live message can still deliver the handoff.
          }
          try {
            await api.runtime?.sendMessage?.({
              type: FOCUS_SESSION_MSG,
              sessionId: sessionId || "", tabId: existing.id, sourceWindowId, sourceTabId,
            });
          } catch {
            // The tab can also read the handoff from session storage.
          }
        }
        return { tab: existing, reused: true };
      }
    }

    const url = buildFullTabUrl({ sessionId, sourceWindowId, sourceTabId }, api);
    const tab = await api.tabs.create({ url, active: true });
    if (tab?.windowId != null) await focusWindow(tab.windowId);
    return { tab, reused: false };
  }

  async function focusWindow(windowId) {
    try {
      await api.windows?.update?.(windowId, { focused: true });
    } catch {
      // Tab activation is still possible if the window cannot be focused.
    }
  }
}
