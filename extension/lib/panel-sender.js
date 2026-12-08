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
