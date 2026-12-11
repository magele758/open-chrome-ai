/**
 * Isolated research window lifecycle manager & sidepanel run client.
 * Manages host-verified ownership, lazy creation, resource capping, safe teardown,
 * and SW-restart orphan reconciliation without ever closing user tabs/windows.
 */

import { sendPanelBridgeRpc } from "../panel-port.js";

const CLIENT_MSG_PREFIX = "pl.researchWindow.";

export const RESEARCH_WINDOWS_KEY = "pl.researchWindows";
export const RESEARCH_RUN_LOCK_PREFIX = "pl.researchRun.";
export const DEFAULT_MAX_LIVE_TABS = 8;

const DISPOSING_ERROR = "研究窗口正在清理，拒绝新开页面。";
const RECENT_PROTECT = 4;

function cloneLease(lease) {
  if (!lease) return null;
  return {
    leaseId: lease.leaseId,
    ownerWindowId: lease.ownerWindowId ?? null,
    ownerDocumentId: lease.ownerDocumentId ?? null,
    sessionId: lease.sessionId ?? null,
    runId: lease.runId ?? null,
    taskId: lease.taskId || null,
    purpose: lease.purpose || "research_run",
    windowId: lease.windowId ?? null,
    anchorTabId: lease.anchorTabId ?? null,
    incognito: Boolean(lease.incognito),
    mode: lease.mode || "ephemeral",
    ownedTabIds: [...(lease.ownedTabIds || [])].map(Number),
    tabLastUsed: { ...(lease.tabLastUsed || {}) },
    tabRead: { ...(lease.tabRead || {}) },
    keepTabIds: [...(lease.keepTabIds || [])].map(Number),
    totalOpened: lease.totalOpened || 0,
    status: lease.status || "active",
    createdAt: lease.createdAt || 0,
    updatedAt: lease.updatedAt || 0,
  };
}

function emptyCleanup(windowId = null) {
  return {
    cleaned: false,
    kept: false,
    closedTabs: 0,
    remainingTabs: 0,
    windowClosed: false,
    windowPreservedForUserTabs: false,
    windowId,
  };
}

function isBlankTab(tab) {
  if (!tab || tab.pendingUrl) return false;
  return !tab.url || tab.url === "about:blank" || tab.url === "chrome://newtab/" || tab.url === "chrome://newtab";
}

function numId(value) {
  if (value == null || value === "") return null;
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
}

function lastUsedAt(lease, tabId) {
  const map = lease.tabLastUsed || {};
  if (map[tabId] != null) return map[tabId];
  if (map[String(tabId)] != null) return map[String(tabId)];
  return 0;
}

function extractStored(got) {
  if (Array.isArray(got)) return got;
  if (Array.isArray(got?.[RESEARCH_WINDOWS_KEY])) return got[RESEARCH_WINDOWS_KEY];
  return [];
}

function resolveStorage(storage, chromeApi) {
  if (storage && (typeof storage.get === "function" || typeof storage.set === "function")) return storage;
  const area = chromeApi?.storage?.session;
  if (area) {
    return {
      get: (key) => area.get(key),
      set: (obj) => area.set(obj),
    };
  }
  const box = { list: [] };
  return {
    async get() { return { [RESEARCH_WINDOWS_KEY]: box.list }; },
    async set(obj) { box.list = obj[RESEARCH_WINDOWS_KEY] || []; },
  };
}

function buildCreateProps(parent, initialUrl) {
  const incognito = Boolean(parent?.incognito);
  const url = initialUrl || "about:blank";
  // macOS fullscreen: omit `focused`. Chromium ignores `minimized` when `focused` is set and steals the screen.
  if (parent?.state === "fullscreen") {
    return { type: "normal", state: "minimized", incognito, url };
  }
  return { type: "normal", focused: false, incognito, url };
}

/**
 * Create the SW/core research window lifecycle manager.
 * @param {object} [deps]
 */
export function createResearchWindowManager(deps = {}) {
  const chromeApi = deps.chromeApi ?? globalThis.chrome;
  const locks = deps.locks === undefined ? globalThis.navigator?.locks : deps.locks;
  const now = deps.now || (() => Date.now());
  const maxLiveTabs = Number.isInteger(deps.maxLiveTabs) ? deps.maxLiveTabs : DEFAULT_MAX_LIVE_TABS;
  const storage = resolveStorage(deps.storage, chromeApi);

  const leases = new Map();
  const disposingWindows = new Set();
  const creating = new Map();
  const chains = new Map();
  const cleanups = new Map();
  const finishedCleanup = new Map();

  let epoch = 0;
  let loaded = false;
  let loading = null;
  let writeChain = Promise.resolve();
  let cdpPromise = null;

  function noteMutation() {
    epoch += 1;
  }

  function persist() {
    const job = writeChain.then(async () => {
      const snap = [...leases.values()].map(cloneLease);
      await storage.set({ [RESEARCH_WINDOWS_KEY]: snap });
    });
    writeChain = job.then(() => {}, () => {});
    return job;
  }

  async function reloadFromStorage() {
    const seen = epoch;
    const got = await storage.get(RESEARCH_WINDOWS_KEY);
    if (epoch !== seen) return;
    for (const raw of extractStored(got)) {
      if (!raw?.leaseId || leases.has(raw.leaseId)) continue;
      leases.set(raw.leaseId, cloneLease(raw));
    }
    loaded = true;
  }

  function ensureLoaded() {
    if (loaded) return Promise.resolve();
    if (!loading) {
      loading = reloadFromStorage().finally(() => {
        loaded = true;
        loading = null;
      });
    }
    return loading;
  }

  async function getCdpApi() {
    if (Object.prototype.hasOwnProperty.call(deps, "cdp")) return deps.cdp || null;
    if (!cdpPromise) {
      cdpPromise = import("../cdp.js").then((mod) => mod.getCdp()).catch(() => null);
    }
    return cdpPromise;
  }

  async function detach(tabId) {
    const api = await getCdpApi();
    if (typeof api?.detach !== "function" || tabId == null) return;
    try {
      await api.detach(tabId);
    } catch {
      /* debugger session may already be gone */
    }
  }

  async function mute(tabId) {
    if (tabId == null || !chromeApi?.tabs?.update) return;
    try {
      await chromeApi.tabs.update(tabId, { muted: true });
    } catch {
      /* background pages may reject mute; never surface it */
    }
  }

  function forgetLease(leaseId) {
    finishedCleanup.delete(leaseId);
  }

  function assertNotDisposing(leaseId) {
    const lease = leases.get(leaseId);
    if (lease?.status === "disposing") throw new Error(DISPOSING_ERROR);
  }

  function withLease(leaseId, fn) {
    const prev = chains.get(leaseId) || Promise.resolve();
    const run = prev.then(fn, fn);
    chains.set(leaseId, run.then(() => {}, () => {}));
    return run;
  }

  function identityFrom(params, extras = {}) {
    return {
      leaseId: params.leaseId,
      ownerWindowId: params.ownerWindowId ?? null,
      ownerDocumentId: params.ownerDocumentId ?? null,
      sessionId: params.sessionId ?? null,
      runId: params.runId ?? null,
      taskId: params.taskId || null,
      purpose: params.purpose || "research_run",
      mode: params.mode || "ephemeral",
      ...extras,
    };
  }

  function beginCreate(leaseId, params, initialUrl) {
    const existing = creating.get(leaseId);
    if (existing) return { leader: false, promise: existing };
    let resolve;
    let reject;
    const promise = new Promise((res, rej) => {
      resolve = res;
      reject = rej;
    });
    creating.set(leaseId, promise);
    const intent = { params: identityFrom(params), initialUrl: initialUrl || null };
    Promise.resolve().then(async () => {
      try {
        resolve(await createWindow(intent.params, intent.initialUrl));
      } catch (err) {
        reject(err);
      } finally {
        if (creating.get(leaseId) === promise) creating.delete(leaseId);
      }
    });
    return { leader: true, promise };
  }

  async function parentWindow(params) {
    if (!chromeApi?.windows?.get || !chromeApi?.windows?.getCurrent) {
      throw new Error("chrome.windows 不可用。");
    }
    if (params.ownerWindowId != null) return chromeApi.windows.get(params.ownerWindowId);
    return chromeApi.windows.getCurrent();
  }

  async function createWindow(params, initialUrl) {
    await ensureLoaded();
    const leaseId = params.leaseId;
    let prev = leases.get(leaseId);
    if (prev?.status === "disposing") throw new Error(DISPOSING_ERROR);
    if (prev?.windowId != null) {
      const alive = await chromeApi.windows.get(prev.windowId).catch(() => null);
      if (alive) {
        return {
          leaseId,
          windowId: prev.windowId,
          tabId: prev.anchorTabId ?? null,
          tab: null,
          created: false,
        };
      }
      if (leases.get(leaseId)?.status === "disposing") throw new Error(DISPOSING_ERROR);
    }

    const parent = await parentWindow(params);
    const createProps = buildCreateProps(parent, initialUrl);
    // Incognito failures propagate. Never retry as a normal window.
    const win = await chromeApi.windows.create(createProps);
    if (!win?.id) throw new Error("研究窗口创建失败。");

    let firstTab = win.tabs?.[0] || null;
    if (!firstTab && chromeApi.tabs?.query) {
      const found = await chromeApi.tabs.query({ windowId: win.id });
      firstTab = found?.[0] || null;
    }
    if (firstTab?.id != null) await mute(firstTab.id);

    prev = leases.get(leaseId);
    const ts = now();
    const hadInitial = Boolean(initialUrl);
    const firstId = firstTab?.id != null ? Number(firstTab.id) : null;
    const status = prev?.status === "disposing" ? "disposing" : "active";
    const record = {
      leaseId,
      ownerWindowId: params.ownerWindowId ?? prev?.ownerWindowId ?? null,
      ownerDocumentId: params.ownerDocumentId ?? prev?.ownerDocumentId ?? null,
      sessionId: params.sessionId ?? prev?.sessionId ?? null,
      runId: params.runId ?? prev?.runId ?? null,
      taskId: params.taskId || prev?.taskId || null,
      purpose: params.purpose || prev?.purpose || "research_run",
      windowId: win.id,
      anchorTabId: hadInitial ? null : firstId,
      incognito: Boolean(parent?.incognito),
      mode: params.mode || prev?.mode || "ephemeral",
      ownedTabIds: firstId != null ? [firstId] : [],
      tabLastUsed: firstId != null ? { [firstId]: ts } : {},
      tabRead: {},
      keepTabIds: [...(prev?.keepTabIds || [])],
      totalOpened: hadInitial ? 1 : (prev?.totalOpened || 0),
      status,
      createdAt: prev?.createdAt || ts,
      updatedAt: ts,
    };
    if (status === "disposing") disposingWindows.add(Number(win.id));
    forgetLease(leaseId);
    leases.set(leaseId, record);
    noteMutation();
    await persist();
    return {
      leaseId,
      windowId: win.id,
      tabId: firstId,
      tab: firstTab || null,
      created: true,
    };
  }

  function recentIds(lease, limit) {
    return [...lease.ownedTabIds].sort((a, b) => {
      const delta = lastUsedAt(lease, b) - lastUsedAt(lease, a);
      if (delta) return delta;
      return lease.ownedTabIds.lastIndexOf(b) - lease.ownedTabIds.lastIndexOf(a);
    }).slice(0, limit);
  }

  function dropOwned(lease, tabId) {
    const id = Number(tabId);
    lease.ownedTabIds = lease.ownedTabIds.filter((item) => Number(item) !== id);
    if (Number(lease.anchorTabId) === id) lease.anchorTabId = null;
    delete lease.tabLastUsed[id];
    delete lease.tabLastUsed[String(id)];
  }

  async function evictOverflow(lease, currentTabId) {
    const evictedTabIds = [];
    if (!lease) return evictedTabIds;
    const protectedIds = new Set();
    const current = numId(currentTabId);
    while (lease.ownedTabIds.length > maxLiveTabs) {
      const recent = new Set(recentIds(lease, RECENT_PROTECT));
      let candidate = null;
      let oldest = Infinity;
      for (const raw of lease.ownedTabIds) {
        const id = Number(raw);
        if (id === current || recent.has(id) || protectedIds.has(id)) continue;
        if ((lease.keepTabIds || []).map(Number).includes(id)) continue;
        const ts = lastUsedAt(lease, id);
        if (candidate == null || ts < oldest || (ts === oldest && id < candidate)) {
          candidate = id;
          oldest = ts;
        }
      }
      if (candidate == null) break;
      const tab = await chromeApi.tabs.get(candidate).catch(() => null);
      if (!tab) {
        dropOwned(lease, candidate);
        continue;
      }
      if (tab.pinned) {
        protectedIds.add(candidate);
        continue;
      }
      await detach(candidate);
      if (tab.groupId != null && tab.groupId >= 0) {
        try {
          await chromeApi.tabs.ungroup([candidate]);
        } catch {
          // Leave the grouped tab in place. Closing it would ghost a Saved Tab Group.
          protectedIds.add(candidate);
          break;
        }
      }
      await chromeApi.tabs.remove(candidate);
      dropOwned(lease, candidate);
      evictedTabIds.push(candidate);
      lease.updatedAt = now();
    }
    return evictedTabIds;
  }

  function packageOpen(lease, tab, evictedTabIds) {
    return {
      windowId: lease.windowId,
      tab,
      evictedTabIds,
      openTabs: lease.ownedTabIds.length,
      totalOpened: lease.totalOpened,
    };
  }

  async function allocateTab(lease, { url = null, active = false, muted = true, reuseBlank = true } = {}) {
    if (reuseBlank && lease.anchorTabId != null) {
      const anchorId = Number(lease.anchorTabId);
      const anchor = await chromeApi.tabs.get(anchorId).catch(() => null);
      if (anchor && isBlankTab(anchor)) {
        const patch = { active: Boolean(active) };
        if (url) patch.url = url;
        if (muted) patch.muted = true;
        const updated = await chromeApi.tabs.update(anchorId, patch).catch(async (err) => {
          if (!url && muted) {
            try { return await chromeApi.tabs.update(anchorId, { muted: true }); } catch { /* ignore */ }
          }
          throw err;
        });
        lease.anchorTabId = null;
        lease.totalOpened += 1;
        lease.tabLastUsed[anchorId] = now();
        lease.updatedAt = now();
        if (!lease.ownedTabIds.map(Number).includes(anchorId)) lease.ownedTabIds.push(anchorId);
        if (updated && updated.id != null) return updated;
        return { ...anchor, id: anchorId, windowId: lease.windowId, url: url || anchor.url, active: Boolean(active) };
      }
      lease.anchorTabId = null;
    }

    const created = await chromeApi.tabs.create({
      windowId: lease.windowId,
      ...(url ? { url } : {}),
      active: Boolean(active),
    });
    const id = Number(created.id);
    if (muted) await mute(id);
    if (!lease.ownedTabIds.map(Number).includes(id)) lease.ownedTabIds.push(id);
    lease.tabLastUsed[id] = now();
    lease.totalOpened += 1;
    lease.updatedAt = now();
    return created;
  }

  async function openInExisting(params) {
    assertNotDisposing(params.leaseId);
    let lease = leases.get(params.leaseId);
    if (!lease?.windowId) throw new Error("研究窗口不存在。");
    const alive = await chromeApi.windows.get(lease.windowId).catch(() => null);
    if (!alive) {
      assertNotDisposing(params.leaseId);
      const created = await createWindow(identityFrom(params), params.url || null);
      lease = leases.get(params.leaseId);
      const evictedTabIds = await evictOverflow(lease, created.tab?.id ?? created.tabId);
      noteMutation();
      await persist();
      return packageOpen(lease, created.tab, evictedTabIds);
    }
    const tab = await allocateTab(lease, {
      url: params.url,
      active: params.active,
      muted: params.muted !== false,
    });
    const evictedTabIds = await evictOverflow(lease, tab?.id ?? null);
    noteMutation();
    await persist();
    return packageOpen(lease, tab, evictedTabIds);
  }

  async function finishLeaderOpen(params, created) {
    assertNotDisposing(params.leaseId);
    const lease = leases.get(params.leaseId);
    let tab = created?.tab || null;
    const tabId = tab?.id ?? created?.tabId ?? null;
    // windows.create always activates the first tab. Honor an explicit background open.
    if (params?.active === false && tabId != null && chromeApi?.tabs?.update) {
      try {
        const updated = await chromeApi.tabs.update(tabId, { active: false });
        if (updated) tab = updated;
      } catch {
        // A new window's only tab can stay active if Chrome rejects the update.
      }
    }
    const evictedTabIds = await evictOverflow(lease, tab?.id ?? tabId);
    if (evictedTabIds.length) {
      noteMutation();
      await persist();
    }
    return packageOpen(lease, tab, evictedTabIds);
  }

  async function searchInTab(params, tabId) {
    const lease = leases.get(params.leaseId);
    await chromeApi.search.query({ text: String(params.text).trim(), tabId });
    if (lease) {
      lease.tabLastUsed[tabId] = now();
      lease.tabRead[tabId] = true;
      lease.updatedAt = now();
      noteMutation();
      await persist();
    }
    return {
      windowId: lease?.windowId ?? null,
      tabId,
      openTabs: lease?.ownedTabIds.length || 0,
      totalOpened: lease?.totalOpened || 0,
    };
  }

  async function searchInNewTab(params) {
    assertNotDisposing(params.leaseId);
    const lease = leases.get(params.leaseId);
    if (!lease?.windowId) throw new Error("研究窗口不存在。");
    const alive = await chromeApi.windows.get(lease.windowId).catch(() => null);
    if (!alive) throw new Error("研究窗口不存在。");
    const tab = await allocateTab(lease, { url: null, active: false, muted: true, reuseBlank: true });
    const tabId = Number(tab.id);
    await chromeApi.search.query({ text: String(params.text).trim(), tabId });
    lease.tabLastUsed[tabId] = now();
    lease.tabRead[tabId] = true;
    await evictOverflow(lease, tabId);
    noteMutation();
    await persist();
    return {
      windowId: lease.windowId,
      tabId,
      openTabs: lease.ownedTabIds.length,
      totalOpened: lease.totalOpened,
    };
  }

  function scheduleOpen(params) {
    const lease = leases.get(params.leaseId);
    const inflight = creating.get(params.leaseId);
    if (lease?.windowId != null && !inflight) {
      return withLease(params.leaseId, () => openInExisting(params));
    }
    const claim = beginCreate(params.leaseId, params, params.url || null);
    return claim.promise.then((created) => withLease(params.leaseId, () => (
      claim.leader && created?.created && params.url
        ? finishLeaderOpen(params, created)
        : openInExisting(params)
    )));
  }

  function scheduleSearch(params) {
    const lease = leases.get(params.leaseId);
    const inflight = creating.get(params.leaseId);
    if (lease?.windowId != null && !inflight) {
      return withLease(params.leaseId, () => searchInNewTab(params));
    }
    const claim = beginCreate(params.leaseId, { ...params, purpose: params.purpose || "research_run" }, null);
    return claim.promise.then(() => withLease(params.leaseId, () => searchInNewTab(params)));
  }

  async function registerWindow(params = {}) {
    await ensureLoaded();
    const ts = now();
    const anchor = numId(params.anchorTabId);
    const lease = {
      leaseId: params.leaseId,
      ownerWindowId: params.ownerWindowId ?? null,
      sessionId: params.sessionId ?? null,
      runId: params.runId ?? null,
      taskId: params.taskId || null,
      purpose: params.purpose || "research_run",
      windowId: params.windowId ?? null,
      anchorTabId: anchor,
      incognito: Boolean(params.incognito),
      mode: params.mode || "ephemeral",
      ownedTabIds: anchor != null ? [anchor] : [],
      tabLastUsed: anchor != null ? { [anchor]: ts } : {},
      tabRead: {},
      keepTabIds: [],
      totalOpened: 0,
      status: "active",
      createdAt: ts,
      updatedAt: ts,
    };
    forgetLease(params.leaseId);
    leases.set(params.leaseId, lease);
    noteMutation();
    await persist();
    return cloneLease(lease);
  }

  function ensureWindow(params = {}) {
    try { assertNotDisposing(params.leaseId); } catch (err) { return Promise.reject(err); }
    const lease = leases.get(params.leaseId);
    if (lease?.windowId != null && !creating.has(params.leaseId)) {
      return withLease(params.leaseId, async () => {
        assertNotDisposing(params.leaseId);
        const current = leases.get(params.leaseId);
        const alive = await chromeApi.windows.get(current.windowId).catch(() => null);
        if (alive) {
          return {
            leaseId: current.leaseId,
            windowId: current.windowId,
            tabId: current.anchorTabId ?? null,
            created: false,
          };
        }
        assertNotDisposing(params.leaseId);
        return createWindow(identityFrom(params), params.initialUrl || null);
      });
    }
    const claim = beginCreate(params.leaseId, params, params.initialUrl || null);
    return claim.promise;
  }

  function openTab(params = {}) {
    if (!params.url) return Promise.reject(new Error("打开页面需要 url。"));
    try { assertNotDisposing(params.leaseId); } catch (err) { return Promise.reject(err); }
    return scheduleOpen({
      ...identityFrom(params),
      url: params.url,
      active: Boolean(params.active),
      muted: params.muted !== false,
    });
  }

  function searchTab(params = {}) {
    const text = String(params.text || "").trim();
    if (!text) return Promise.reject(new Error("搜索内容不能为空。"));
    const current = numId(params.currentTabId);
    if (params.newTab === false && current != null && isOwnedTab(params.leaseId, current)) {
      return withLease(params.leaseId, () => searchInTab({ ...params, text }, current));
    }
    try { assertNotDisposing(params.leaseId); } catch (err) { return Promise.reject(err); }
    return scheduleSearch({ ...identityFrom(params), text, newTab: params.newTab !== false });
  }

  async function closeOwnedTab(leaseId, tabId) {
    await ensureLoaded();
    const id = numId(tabId);
    if (!isOwnedTab(leaseId, id)) return { ok: false, reason: "NOT_OWNED_OR_KEPT" };
    const lease = leases.get(leaseId);
    await detach(id);
    const tab = await chromeApi.tabs.get(id).catch(() => null);
    if (tab && tab.groupId != null && tab.groupId >= 0) {
      try {
        await chromeApi.tabs.ungroup([id]);
      } catch {
        return { ok: false, reason: "UNGROUP_FAILED" };
      }
    }
    await chromeApi.tabs.remove(id);
    dropOwned(lease, id);
    lease.keepTabIds = (lease.keepTabIds || []).filter((item) => Number(item) !== id);
    lease.updatedAt = now();
    noteMutation();
    await persist();
    return { ok: true, tabId: id, openTabs: lease.ownedTabIds.length };
  }

  async function registerTab(leaseId, tabId) {
    await ensureLoaded();
    const lease = leases.get(leaseId);
    if (!lease) return false;
    const id = numId(tabId);
    if (id == null) return false;
    if (!lease.ownedTabIds.map(Number).includes(id)) lease.ownedTabIds.push(id);
    lease.tabLastUsed[id] = now();
    lease.updatedAt = now();
    noteMutation();
    await persist();
    return true;
  }

  async function touchTab(leaseId, tabId) {
    await ensureLoaded();
    const lease = leases.get(leaseId);
    if (!lease) return false;
    const id = numId(tabId);
    if (id == null) return false;
    lease.tabLastUsed[id] = now();
    lease.tabRead[id] = true;
    lease.updatedAt = now();
    noteMutation();
    await persist();
    return true;
  }

  async function markKeep(leaseId, opts = {}) {
    await ensureLoaded();
    const lease = leases.get(leaseId);
    if (!lease) return { kept: false };
    const tabIds = Array.isArray(opts?.tabIds) ? opts.tabIds.map(Number).filter((id) => Number.isFinite(id)) : [];
    if (tabIds.length === 0) {
      lease.mode = "keep";
      lease.status = "kept";
    } else {
      const have = new Set(lease.keepTabIds.map(Number));
      for (const id of tabIds) {
        if (!have.has(id)) {
          lease.keepTabIds.push(id);
          have.add(id);
        }
      }
    }
    lease.updatedAt = now();
    noteMutation();
    await persist();
    return { kept: true };
  }

  function isOwnedTab(leaseId, tabId) {
    const lease = leases.get(leaseId);
    const id = numId(tabId);
    if (!lease || id == null || lease.status !== "active") return false;
    if (!lease.ownedTabIds.map(Number).includes(id)) return false;
    if ((lease.keepTabIds || []).map(Number).includes(id)) return false;
    return true;
  }

  async function getLease(leaseId) {
    await ensureLoaded();
    return cloneLease(leases.get(leaseId));
  }

  async function getLeaseByTaskId(taskId) {
    await ensureLoaded();
    if (taskId == null) return null;
    let fallback = null;
    for (const lease of leases.values()) {
      if (lease.taskId !== taskId) continue;
      if (lease.status === "active") return cloneLease(lease);
      fallback = lease;
    }
    return cloneLease(fallback);
  }

  async function listLeases() {
    await ensureLoaded();
    return [...leases.values()].map(cloneLease);
  }

  function isDisposingWindow(windowId) {
    const id = numId(windowId);
    if (id == null) return false;
    return disposingWindows.has(id);
  }

  async function releaseKept(lease) {
    const windowId = lease.windowId ?? null;
    const remainingTabs = lease.ownedTabIds.length;
    leases.delete(lease.leaseId);
    if (windowId != null) disposingWindows.delete(Number(windowId));
    noteMutation();
    await persist();
    return {
      cleaned: false,
      kept: true,
      closedTabs: 0,
      remainingTabs,
      windowClosed: false,
      windowPreservedForUserTabs: false,
      windowId,
    };
  }

  async function performCleanup(leaseId, opts) {
    const force = Boolean(opts.force);
    let lease = leases.get(leaseId);
    if (!lease) {
      await ensureLoaded();
      lease = leases.get(leaseId);
    }
    const pendingAtStart = creating.get(leaseId);

    if (lease && lease.mode === "keep" && !force && !pendingAtStart) {
      return releaseKept(lease);
    }

    if (lease) {
      lease.status = "disposing";
      if (lease.windowId != null) disposingWindows.add(Number(lease.windowId));
      noteMutation();
    } else if (pendingAtStart) {
      const ts = now();
      lease = {
        leaseId,
        ownerWindowId: null,
        sessionId: null,
        runId: null,
        taskId: null,
        purpose: "research_run",
        windowId: null,
        anchorTabId: null,
        incognito: false,
        mode: "ephemeral",
        ownedTabIds: [],
        tabLastUsed: {},
        tabRead: {},
        keepTabIds: [],
        totalOpened: 0,
        status: "disposing",
        createdAt: ts,
        updatedAt: ts,
      };
      leases.set(leaseId, lease);
      noteMutation();
    } else {
      return emptyCleanup(null);
    }

    const pending = creating.get(leaseId);
    if (pending) await pending.catch(() => {});
    lease = leases.get(leaseId) || lease;

    if (lease.mode === "keep" && !force) {
      if (lease.windowId != null) disposingWindows.delete(Number(lease.windowId));
      lease.status = "kept";
      return releaseKept(lease);
    }

    const windowId = lease.windowId ?? null;
    if (windowId != null) disposingWindows.add(Number(windowId));

    try {
      if (windowId == null) {
        leases.delete(leaseId);
        noteMutation();
        await persist();
        return {
          cleaned: true,
          kept: false,
          closedTabs: 0,
          remainingTabs: 0,
          windowClosed: false,
          windowPreservedForUserTabs: false,
          windowId: null,
        };
      }

      const win = await chromeApi.windows.get(windowId, { populate: true }).catch(() => null);
      if (!win) {
        leases.delete(leaseId);
        noteMutation();
        await persist();
        return {
          cleaned: true,
          kept: false,
          closedTabs: 0,
          remainingTabs: 0,
          windowClosed: true,
          windowPreservedForUserTabs: false,
          windowId,
        };
      }

      const ownedSet = new Set((lease.ownedTabIds || []).map(Number));
      const keepSet = new Set((lease.keepTabIds || []).map(Number));
      const removable = [];
      let hasForeignUserTabs = false;
      let hasPinnedOrKeep = false;
      for (const tab of win.tabs || []) {
        if (tab.pinned || keepSet.has(tab.id)) {
          hasPinnedOrKeep = true;
          continue;
        }
        if (ownedSet.has(tab.id)) {
          removable.push(tab);
          continue;
        }
        if (tab.id === lease.anchorTabId && isBlankTab(tab)) {
          removable.push(tab);
          continue;
        }
        if (!ownedSet.has(tab.id) && !isBlankTab(tab)) hasForeignUserTabs = true;
      }

      for (const tab of removable) await detach(tab.id);

      let blockedGrouped = false;
      const groupedIds = removable
        .filter((tab) => tab.groupId != null && tab.groupId >= 0)
        .map((tab) => tab.id);
      let closing = removable;
      if (groupedIds.length) {
        try {
          await chromeApi.tabs.ungroup(groupedIds);
        } catch {
          // Drop still-grouped tabs. tabs.remove on them ghosts a Saved Tab Group.
          blockedGrouped = true;
          const blocked = new Set(groupedIds);
          closing = removable.filter((tab) => !blocked.has(tab.id));
        }
      }

      const removableIds = closing.map((tab) => tab.id);
      let closedTabs = 0;
      if (removableIds.length) {
        await chromeApi.tabs.remove(removableIds);
        closedTabs = removableIds.length;
      }

      const windowPreservedForUserTabs = hasForeignUserTabs || hasPinnedOrKeep;
      const forbidWindowRemove = windowPreservedForUserTabs || blockedGrouped;
      let windowClosed = false;
      if (!forbidWindowRemove) {
        const again = await chromeApi.windows.get(windowId, { populate: true }).catch(() => null);
        if (!again) {
          windowClosed = true;
        } else {
          const nonBlank = (again.tabs || []).filter((tab) => !isBlankTab(tab));
          if (nonBlank.length === 0) {
            await chromeApi.windows.remove(windowId).catch(() => {});
            windowClosed = true;
          }
        }
      }

      const remainingTabs = windowClosed ? 0 : Math.max(0, (win.tabs || []).length - closedTabs);
      leases.delete(leaseId);
      noteMutation();
      await persist();
      return {
        cleaned: true,
        kept: false,
        closedTabs,
        remainingTabs,
        windowClosed,
        windowPreservedForUserTabs,
        windowId,
      };
    } finally {
      if (!leases.has(leaseId) && windowId != null) disposingWindows.delete(Number(windowId));
    }
  }

  function cleanupLease(leaseId, opts = {}) {
    if (!leaseId) return Promise.resolve(emptyCleanup(null));
    if (cleanups.has(leaseId)) return cleanups.get(leaseId);
    if (!leases.has(leaseId) && !creating.has(leaseId) && finishedCleanup.has(leaseId)) {
      return Promise.resolve(finishedCleanup.get(leaseId));
    }
    const run = performCleanup(leaseId, opts).then((result) => {
      if (result.cleaned || result.kept || result.windowId != null) finishedCleanup.set(leaseId, result);
      return result;
    });
    cleanups.set(leaseId, run);
    run.finally(() => {
      if (cleanups.get(leaseId) === run) cleanups.delete(leaseId);
    });
    return run;
  }

  function scrubTab(tabId, { keepToo }) {
    const id = numId(tabId);
    if (id == null) return false;
    let any = false;
    for (const lease of leases.values()) {
      let changed = false;
      const owned = lease.ownedTabIds.map(Number);
      if (owned.includes(id)) {
        lease.ownedTabIds = owned.filter((item) => item !== id);
        changed = true;
      }
      if (Number(lease.anchorTabId) === id) {
        lease.anchorTabId = null;
        changed = true;
      }
      if (lease.tabLastUsed[id] != null || lease.tabLastUsed[String(id)] != null) {
        delete lease.tabLastUsed[id];
        delete lease.tabLastUsed[String(id)];
        changed = true;
      }
      if (lease.tabRead?.[id] != null || lease.tabRead?.[String(id)] != null) {
        delete lease.tabRead[id];
        delete lease.tabRead[String(id)];
        changed = true;
      }
      if (keepToo) {
        const keep = (lease.keepTabIds || []).map(Number);
        if (keep.includes(id)) {
          lease.keepTabIds = keep.filter((item) => item !== id);
          changed = true;
        }
      }
      if (changed) {
        lease.updatedAt = now();
        any = true;
      }
    }
    return any;
  }

  async function handleTabDetached(tabId) {
    if (!scrubTab(tabId, { keepToo: false })) return;
    noteMutation();
    await persist();
  }

  async function handleTabRemoved(tabId) {
    if (!scrubTab(tabId, { keepToo: true })) return;
    noteMutation();
    await persist();
  }

  async function handleWindowRemoved(windowId) {
    const id = numId(windowId);
    if (id == null || disposingWindows.has(id)) return;
    let changed = false;
    for (const lease of [...leases.values()]) {
      if (Number(lease.windowId) !== id) continue;
      leases.delete(lease.leaseId);
      changed = true;
    }
    if (!changed) return;
    noteMutation();
    await persist();
  }

  async function runLockHeld(leaseId) {
    const name = `${RESEARCH_RUN_LOCK_PREFIX}${leaseId}`;
    if (!locks) return false;
    if (typeof locks.query === "function") {
      const snap = await locks.query();
      const held = snap?.held || [];
      return held.some((lock) => lock?.name === name);
    }
    if (typeof locks.request !== "function") return false;
    const free = await locks.request(name, { ifAvailable: true }, (lock) => Boolean(lock));
    return !free;
  }

  async function reconcile(hooks = {}) {
    await reloadFromStorage();
    loaded = true;
    const snapshot = [...leases.values()].map(cloneLease);
    let cleaned = 0;
    let kept = 0;
    let skippedActive = 0;
    for (const lease of snapshot) {
      const live = leases.get(lease.leaseId) || lease;
      if (live.mode === "keep" || live.status === "kept") {
        if (leases.has(live.leaseId)) {
          leases.delete(live.leaseId);
          noteMutation();
        }
        kept += 1;
        continue;
      }
      if (live.purpose === "parallel_research") {
        const running = hooks.isTaskRunning ? await hooks.isTaskRunning(live.taskId) : false;
        if (running) {
          skippedActive += 1;
          continue;
        }
      } else if (hooks.isRunAlive && await hooks.isRunAlive(live)) {
        skippedActive += 1;
        continue;
      } else if (await runLockHeld(live.leaseId)) {
        skippedActive += 1;
        continue;
      }
      const result = await cleanupLease(live.leaseId, { reason: "orphan_reconcile" });
      if (result?.cleaned) cleaned += 1;
      else if (result?.kept) kept += 1;
    }
    await persist();
    return { scanned: snapshot.length, cleaned, kept, skippedActive };
  }

  async function rebindOwnerWindow(leaseId, ownerWindowId) {
    await ensureLoaded();
    const lease = leases.get(leaseId);
    if (!lease || !Number.isInteger(ownerWindowId) || ownerWindowId < 0) return false;
    if (lease.ownerWindowId === ownerWindowId) return true;
    lease.ownerWindowId = ownerWindowId;
    lease.updatedAt = now();
    noteMutation();
    await persist();
    return true;
  }

  return {
    registerWindow,
    ensureWindow,
    openTab,
    searchTab,
    closeOwnedTab,
    registerTab,
    touchTab,
    markKeep,
    isOwnedTab,
    getLease,
    getLeaseByTaskId,
    listLeases,
    isDisposingWindow,
    rebindOwnerWindow,
    cleanupLease,
    handleTabDetached,
    handleTabRemoved,
    handleWindowRemoved,
    reconcile,
  };
}

/**
 * Create a per-run research window client for the sidepanel agent loop.
 * Holds a Web Lock for liveness so SW reconcile never kills active runs and
 * immediately cleans up orphans if the sidepanel closes or crashes.
 * @param {object} options
 */
export function createResearchRunClient(options = {}) {
  const leaseId = options.leaseId || `rw_${Date.now()}`;
  let mode = options.mode || "ephemeral";
  const manager = options.manager || null;
  const locks = options.locks === undefined ? globalThis.navigator?.locks : options.locks;
  const send = options.sendMessage || ((message) => {
    const action = typeof message?.type === "string" && message.type.startsWith(CLIENT_MSG_PREFIX)
      ? message.type.slice(CLIENT_MSG_PREFIX.length)
      : "";
    // Reconnect only read-only status. Replaying openTab/dispose can double-apply.
    return sendPanelBridgeRpc(message, { retryOnDisconnect: action === "status" });
  });
  const onStateChange = options.onStateChange;

  let windowId = null;
  let activeTabId = null;
  const ownedTabIds = new Set();
  let totalOpened = 0;
  let active = false;
  let disposed = false;
  let disposePromise = null;
  let lockHold = null;
  let acquirePromise = null;

  function stats() {
    return { active, mode, windowId, openTabs: ownedTabIds.size, totalOpened };
  }

  function emit() {
    onStateChange?.(stats());
  }

  function rememberTab(tabId) {
    const id = numId(tabId);
    if (id == null) return;
    ownedTabIds.add(id);
    activeTabId = id;
  }

  function applyMutation(result) {
    if (!result || typeof result !== "object") {
      emit();
      return result;
    }
    if (result.windowId != null) windowId = result.windowId;
    rememberTab(result.tab?.id ?? result.tabId);
    if (Array.isArray(result.evictedTabIds)) {
      for (const id of result.evictedTabIds) ownedTabIds.delete(Number(id));
    }
    if (typeof result.totalOpened === "number") totalOpened = result.totalOpened;
    active = true;
    emit();
    return result;
  }

  async function currentOwnerWindowId() {
    if (typeof options.getOwnerWindowId === "function") {
      try {
        const live = await options.getOwnerWindowId();
        if (Number.isInteger(live) && live >= 0) return live;
      } catch { /* fall back to initial ownerWindowId */ }
    }
    return options.ownerWindowId ?? null;
  }

  function envelope(action, payload, ownerWindowId) {
    return {
      type: `${CLIENT_MSG_PREFIX}${action}`,
      leaseId,
      ownerWindowId,
      sessionId: options.sessionId ?? null,
      runId: options.runId ?? null,
      mode,
      ...payload,
    };
  }

  async function rpc(action, payload) {
    const ownerWindowId = await currentOwnerWindowId();
    if (manager) {
      if (action === "openTab") {
        return manager.openTab({
          leaseId,
          ownerWindowId,
          sessionId: options.sessionId,
          runId: options.runId,
          mode,
          url: payload.url,
          active: payload.active,
        });
      }
      if (action === "searchTab") {
        return manager.searchTab({
          leaseId,
          ownerWindowId,
          sessionId: options.sessionId,
          runId: options.runId,
          mode,
          text: payload.text,
          newTab: payload.newTab,
          currentTabId: payload.currentTabId,
        });
      }
      if (action === "closeOwnedTab") return manager.closeOwnedTab(leaseId, payload.tabId);
      if (action === "touchTab") return manager.touchTab(leaseId, payload.tabId);
      if (action === "markKeep") return manager.markKeep(leaseId, payload.tabIds ? { tabIds: payload.tabIds } : {});
      if (action === "dispose") return manager.cleanupLease(leaseId, { reason: payload.reason || "done", force: payload.force });
    }
    const res = await send(envelope(action, payload, ownerWindowId));
    if (res && typeof res === "object" && res.ok === false && res.error) {
      const err = new Error(res.error);
      if (res.errorCode) err.code = res.errorCode;
      throw err;
    }
    return res;
  }

  async function acquireLock() {
    if (acquirePromise) return acquirePromise;
    if (typeof locks?.request !== "function") {
      acquirePromise = Promise.resolve();
      return acquirePromise;
    }
    let grant;
    const granted = new Promise((resolve) => { grant = resolve; });
    let release;
    const released = new Promise((resolve) => { release = resolve; });
    const requestPromise = locks.request(`${RESEARCH_RUN_LOCK_PREFIX}${leaseId}`, async (lock) => {
      if (!lock) {
        grant();
        return;
      }
      grant();
      await released;
    });
    lockHold = { requestPromise, release };
    acquirePromise = granted;
    await granted;
  }

  function assertOpen() {
    if (disposed) throw new Error("研究窗口客户端已关闭。");
  }

  async function openTab(params = {}) {
    assertOpen();
    await acquireLock();
    const result = await rpc("openTab", { url: params.url, active: Boolean(params.active) });
    return applyMutation(result);
  }

  async function searchTab(params = {}) {
    assertOpen();
    await acquireLock();
    const payload = { text: params.text, newTab: params.newTab !== false };
    if (params.newTab === false) payload.currentTabId = params.currentTabId ?? activeTabId;
    const result = await rpc("searchTab", payload);
    return applyMutation(result);
  }

  async function closeOwnedTab(tabId) {
    assertOpen();
    const result = await rpc("closeOwnedTab", { tabId });
    if (result?.ok) {
      ownedTabIds.delete(Number(tabId));
    } else if (result?.reason === "NOT_OWNED_OR_KEPT") {
      ownedTabIds.delete(Number(tabId));
    }
    if (Number(activeTabId) === Number(tabId)) activeTabId = [...ownedTabIds][0] ?? null;
    emit();
    return result;
  }

  async function touchTab(tabId) {
    assertOpen();
    const result = await rpc("touchTab", { tabId });
    emit();
    return result;
  }

  async function markKeep(payload = {}) {
    assertOpen();
    const tabIds = payload.tabIds;
    const result = await rpc("markKeep", Array.isArray(tabIds) && tabIds.length ? { tabIds } : {});
    if (!Array.isArray(tabIds) || tabIds.length === 0) mode = "keep";
    emit();
    return result || { kept: true };
  }

  function dispose(opts = {}) {
    if (disposePromise) return disposePromise;
    disposed = true;
    const reason = opts.reason || "done";
    disposePromise = (async () => {
      try {
        if (!active && windowId == null && ownedTabIds.size === 0) {
          return emptyCleanup(null);
        }
        return (await rpc("dispose", { reason })) || emptyCleanup(null);
      } finally {
        const hold = lockHold;
        lockHold = null;
        acquirePromise = null;
        if (hold) {
          hold.release();
          await hold.requestPromise.catch(() => {});
        }
        active = false;
        ownedTabIds.clear();
        emit();
      }
    })();
    return disposePromise;
  }

  return {
    leaseId,
    get mode() { return mode; },
    getWindowId() { return windowId; },
    getActiveTabId() { return activeTabId; },
    setActiveTabId(tabId) { activeTabId = numId(tabId); },
    getStats: stats,
    isOwnedTab(tabId) {
      if (manager) return manager.isOwnedTab(leaseId, tabId);
      return ownedTabIds.has(Number(tabId));
    },
    acquireLock,
    openTab,
    searchTab,
    closeOwnedTab,
    touchTab,
    markKeep,
    dispose,
  };
}
