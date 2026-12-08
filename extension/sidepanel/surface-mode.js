/**
 * Surface mode detection (sidepanel vs standalone tab), multi-instance
 * conflict arbitration, and full-tab session handoff.
 */

export const SURFACE_MODES = Object.freeze({
  SIDEPANEL: "sidepanel",
  TAB: "tab",
});

export const SURFACE_REGISTRY_KEY = "pl.surface.instances";
export const FULLTAB_HANDOFF_KEY = "pl.fullTab.handoff";
export const FOCUS_RAIL_PREF_KEY = "pagelens.focusRailOpen";

const INSTANCE_TTL_MS = 7_200_000;
const HEARTBEAT_INTERVAL_MS = 1_800_000;
const HANDOFF_TTL_MS = 60_000;
const FOCUS_TITLE = "PageLens · 专注工作区";

let pendingStorageWrite = Promise.resolve();

function withStorageLock(key, action) {
  const locks = globalThis.navigator?.locks;
  if (locks?.request) return locks.request(key, action);
  const result = pendingStorageWrite.then(action);
  pendingStorageWrite = result.catch(() => {});
  return result;
}

function parseId(raw) {
  const value = raw?.trim();
  const id = Number(value);
  return value && Number.isInteger(id) && id >= 0 ? id : null;
}

export function parseSurfaceParams(search = globalThis.location?.search || "") {
  const params = new URLSearchParams(search);
  return {
    requestedMode: params.get("mode") === "tab" ? SURFACE_MODES.TAB : "",
    sessionId: (params.get("session") || "").trim(),
    sourceWindowId: parseId(params.get("sourceWindowId")),
    sourceTabId: parseId(params.get("sourceTabId")),
  };
}

export async function detectSurfaceMode({ location = globalThis.location, chromeApi = globalThis.chrome } = {}) {
  const params = parseSurfaceParams(location?.search || "");
  let currentTab = null;
  try {
    currentTab = (await chromeApi?.tabs?.getCurrent?.()) || null;
  } catch {}
  const tabId = Number.isInteger(currentTab?.id) ? currentTab.id : null;
  const mode = params.requestedMode === SURFACE_MODES.TAB || tabId !== null
    ? SURFACE_MODES.TAB
    : SURFACE_MODES.SIDEPANEL;
  return { mode, tabId, params };
}

export function applySurfaceAttributes({ mode = SURFACE_MODES.SIDEPANEL, railOpen = true } = {}, doc = globalThis.document) {
  if (!doc?.documentElement) return;
  const { dataset } = doc.documentElement;
  dataset.surface = mode;
  if (mode === SURFACE_MODES.TAB) {
    dataset.focusRail = railOpen ? "open" : "closed";
    if (!doc.title || doc.title === "PageLens") doc.title = FOCUS_TITLE;
  } else {
    delete dataset.focusRail;
    if (doc.title === FOCUS_TITLE) doc.title = "PageLens";
  }
}

export function readFocusRailPref(storage) {
  try {
    if (storage === undefined) storage = globalThis.localStorage;
    const value = storage?.getItem(FOCUS_RAIL_PREF_KEY);
    return value !== "0" && value !== "false";
  } catch {
    return true;
  }
}

export function writeFocusRailPref(open, storage) {
  const value = Boolean(open);
  try {
    if (storage === undefined) storage = globalThis.localStorage;
    storage?.setItem(FOCUS_RAIL_PREF_KEY, value ? "1" : "0");
  } catch {}
  return value;
}

export function createSurfaceCoordinator({
  mode = SURFACE_MODES.SIDEPANEL,
  windowId = null,
  tabId = null,
  instanceId = "",
  storage = globalThis.chrome?.storage,
  now = () => Date.now(),
  onConflictChange = null,
} = {}) {
  instanceId ||= globalThis.crypto?.randomUUID?.() || `${Date.now()}-${Math.random()}`;
  const area = storage?.session ?? storage;
  const events = storage?.onChanged ?? area?.onChanged;
  const canWrite = typeof area?.get === "function" && typeof area?.set === "function";
  let currentWindowId = windowId;
  let activeSessionId = "";
  let lastConflict = null;
  let cachedPeers = [];
  let registered = false;
  let disposed = false;
  let heartbeat = null;

  function liveRecords(value, time = now()) {
    return Object.values(value || {}).filter((record) =>
      record?.instanceId && Number.isFinite(record.updatedAt) && time - record.updatedAt <= INSTANCE_TTL_MS,
    );
  }

  async function readRegistry() {
    const data = await area?.get?.(SURFACE_REGISTRY_KEY);
    return data?.[SURFACE_REGISTRY_KEY];
  }

  function findConflict(peers, sessionId) {
    return sessionId ? peers.find((peer) => peer.activeSessionId === sessionId) ?? null : null;
  }

  function syncRegistry(value) {
    if (disposed) return;
    cachedPeers = liveRecords(value).filter((record) => record.instanceId !== instanceId);
    const conflict = findConflict(cachedPeers, activeSessionId);
    if (conflict?.instanceId === lastConflict?.instanceId &&
        conflict?.activeSessionId === lastConflict?.activeSessionId) return;
    lastConflict = conflict;
    onConflictChange?.(conflict);
  }

  function onStorageChange(changes, areaName) {
    if (areaName !== "session" && areaName !== undefined) return;
    const change = changes?.[SURFACE_REGISTRY_KEY];
    if (change) syncRegistry(change.newValue);
  }

  function writeHeartbeat(sessionId) {
    if (disposed || !canWrite) return Promise.resolve(null);
    return withStorageLock(SURFACE_REGISTRY_KEY, async () => {
      if (disposed) return null;
      const value = await readRegistry();
      if (disposed) return null;
      activeSessionId = sessionId ?? activeSessionId;
      const updatedAt = now();
      const record = { instanceId, mode, windowId: currentWindowId, tabId, activeSessionId, updatedAt };
      const records = liveRecords(value, updatedAt).filter((peer) => peer.instanceId !== instanceId);
      records.push(record);
      await area.set({ [SURFACE_REGISTRY_KEY]: records });
      syncRegistry(records);
      return record;
    });
  }

  async function getPeers() {
    return liveRecords(await readRegistry()).filter((record) => record.instanceId !== instanceId);
  }

  function isSidepanelInWindow(peer, targetWindowId) {
    return peer.mode === SURFACE_MODES.SIDEPANEL && peer.windowId === targetWindowId;
  }

  async function hasActiveSidepanelInWindow(targetWindowId = currentWindowId) {
    return (await getPeers()).some((peer) => isSidepanelInWindow(peer, targetWindowId));
  }

  async function shouldUsePromptRoute(targetWindowId = currentWindowId) {
    return mode === SURFACE_MODES.SIDEPANEL || !(await hasActiveSidepanelInWindow(targetWindowId));
  }

  return {
    instanceId,
    mode,
    async register(sessionId = "") {
      if (disposed || !canWrite) return null;
      if (!registered) {
        events?.addListener?.(onStorageChange);
        registered = true;
      }
      const record = await writeHeartbeat(sessionId);
      if (record && !disposed && heartbeat === null) {
        heartbeat = setInterval(() => writeHeartbeat().catch(() => {}), HEARTBEAT_INTERVAL_MS);
        heartbeat?.unref?.();
      }
      return record;
    },
    async updateActiveSession(sessionId = "") {
      return writeHeartbeat(sessionId);
    },
    async updateWindowId(nextWindowId) {
      if (!Number.isInteger(nextWindowId) || nextWindowId < 0 || nextWindowId === currentWindowId) return null;
      currentWindowId = nextWindowId;
      return registered ? writeHeartbeat(activeSessionId) : null;
    },
    getPeers,
    hasActiveSidepanelInWindow,
    hasPeerSidepanelSync(targetWindowId = currentWindowId) {
      // The runtime prompt listener must decide synchronously whether to reply.
      return liveRecords(cachedPeers).some((peer) => isSidepanelInWindow(peer, targetWindowId));
    },
    shouldConsumeContextMenu: shouldUsePromptRoute,
    shouldHandleExternalPrompt: shouldUsePromptRoute,
    async findSessionConflict(sessionId = "") {
      return sessionId ? findConflict(await getPeers(), sessionId) : null;
    },
    async consumeFullTabHandoff() {
      if (mode !== SURFACE_MODES.TAB || !canWrite) return null;
      return withStorageLock(FULLTAB_HANDOFF_KEY, async () => {
        const data = await area.get(FULLTAB_HANDOFF_KEY);
        const handoff = data?.[FULLTAB_HANDOFF_KEY];
        if (!handoff || (handoff.targetTabId != null && handoff.targetTabId !== tabId)) return null;
        if (!Number.isFinite(handoff.createdAt) || now() - handoff.createdAt > HANDOFF_TTL_MS) return null;
        if (typeof area.remove === "function") await area.remove(FULLTAB_HANDOFF_KEY);
        else await area.set({ [FULLTAB_HANDOFF_KEY]: null });
        return handoff;
      });
    },
    dispose() {
      if (disposed) return;
      disposed = true;
      events?.removeListener?.(onStorageChange);
      clearInterval(heartbeat);
      if (!canWrite) return;
      return withStorageLock(SURFACE_REGISTRY_KEY, async () => {
        const value = await readRegistry();
        if (!Object.values(value || {}).some((record) => record?.instanceId === instanceId)) return;
        const peers = liveRecords(value).filter((record) => record.instanceId !== instanceId);
        await area.set({ [SURFACE_REGISTRY_KEY]: peers });
      }).catch(() => {});
    },
  };
}
