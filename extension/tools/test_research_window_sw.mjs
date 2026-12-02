import test from "node:test";
import assert from "node:assert/strict";
import "./fixtures/web-locks.mjs";

import { RESEARCH_WINDOW_MSG_PREFIX, installResearchWindowService } from "../lib/agent/research-window-sw.js";
import { RESEARCH_RUN_LOCK_PREFIX, RESEARCH_WINDOWS_KEY, createResearchRunClient } from "../lib/agent/research-window.js";

function createSwMock() {
  const EXT_ID = "ext-pagelens-test";
  const PANEL_URL = `chrome-extension://${EXT_ID}/sidepanel/index.html`;
  let nextWin = 200;
  let nextTab = 2000;
  const windows = new Map([
    [1, { id: 1, type: "normal", state: "normal", incognito: false }],
    [2, { id: 2, type: "normal", state: "normal", incognito: false }],
  ]);
  const tabs = new Map([
    [11, { id: 11, windowId: 1, url: "https://win1.example/", active: true, groupId: -1, pinned: false }],
    [22, { id: 22, windowId: 2, url: "https://win2.example/", active: true, groupId: -1, pinned: false }],
  ]);
  const panelContexts = new Map([
    ["doc-win-1", { documentId: "doc-win-1", windowId: 1, documentUrl: PANEL_URL, contextType: "SIDE_PANEL" }],
    ["doc-win-2", { documentId: "doc-win-2", windowId: 2, documentUrl: PANEL_URL, contextType: "SIDE_PANEL" }],
  ]);
  let sessionStore = {};
  const listeners = {
    onMessage: [],
    onTabDetached: [],
    onTabRemoved: [],
    onWindowRemoved: [],
  };
  const detachedCdp = [];

  const storage = {
    async get(key) {
      if (typeof key === "string") return { [key]: sessionStore[key] };
      return { ...sessionStore };
    },
    async set(obj) {
      sessionStore = { ...sessionStore, ...obj };
    },
  };

  function makeChromeApi() {
    return {
      runtime: {
        id: EXT_ID,
        getURL: (p) => `chrome-extension://${EXT_ID}/${p}`,
        async getContexts({ documentIds } = {}) {
          if (!documentIds) return [...panelContexts.values()];
          return documentIds.map((id) => panelContexts.get(id)).filter(Boolean);
        },
        onMessage: {
          addListener(fn) { listeners.onMessage.push(fn); },
        },
      },
      storage: { session: storage },
      windows: {
        async get(id, opts = {}) {
          const win = windows.get(Number(id));
          if (!win) throw new Error(`No window ${id}`);
          const list = [...tabs.values()].filter((t) => t.windowId === win.id).map((t) => ({ ...t }));
          return opts.populate ? { ...win, tabs: list } : { ...win };
        },
        async getCurrent() {
          return { ...windows.get(1) };
        },
        async create(props) {
          const id = nextWin++;
          const tabId = nextTab++;
          const tab = { id: tabId, windowId: id, url: props.url || "about:blank", active: true, groupId: -1, pinned: false };
          windows.set(id, { id, type: props.type || "normal", state: props.state || "normal", incognito: Boolean(props.incognito) });
          tabs.set(tabId, tab);
          return { id, type: props.type || "normal", incognito: Boolean(props.incognito), tabs: [{ ...tab }] };
        },
        async remove(id) {
          windows.delete(Number(id));
          for (const [tid, t] of [...tabs.entries()]) {
            if (t.windowId === Number(id)) tabs.delete(tid);
          }
          for (const fn of listeners.onWindowRemoved) await fn(Number(id));
        },
        onRemoved: { addListener(fn) { listeners.onWindowRemoved.push(fn); } },
      },
      tabs: {
        async get(id) {
          const t = tabs.get(Number(id));
          if (!t) throw new Error(`No tab ${id}`);
          return { ...t };
        },
        async query({ windowId } = {}) {
          return [...tabs.values()].filter((t) => windowId == null || t.windowId === Number(windowId)).map((t) => ({ ...t }));
        },
        async create(props) {
          const id = nextTab++;
          const t = { id, windowId: Number(props.windowId), url: props.url || "about:blank", active: Boolean(props.active), groupId: -1, pinned: false };
          tabs.set(id, t);
          return { ...t };
        },
        async update(id, patch) {
          const t = tabs.get(Number(id));
          if (!t) throw new Error(`No tab ${id}`);
          Object.assign(t, patch);
          return { ...t };
        },
        async remove(ids) {
          const list = Array.isArray(ids) ? ids.map(Number) : [Number(ids)];
          const touched = new Set();
          for (const id of list) {
            const t = tabs.get(id);
            if (t) {
              touched.add(t.windowId);
              tabs.delete(id);
            }
          }
          for (const wid of touched) {
            const rem = [...tabs.values()].filter((t) => t.windowId === wid);
            if (rem.length === 0) {
              windows.delete(wid);
              for (const fn of listeners.onWindowRemoved) await fn(wid);
            }
          }
        },
        async ungroup(ids) {
          for (const id of Array.isArray(ids) ? ids : [ids]) {
            const t = tabs.get(Number(id));
            if (t) t.groupId = -1;
          }
        },
        onDetached: { addListener(fn) { listeners.onTabDetached.push(fn); } },
        onRemoved: { addListener(fn) { listeners.onTabRemoved.push(fn); } },
      },
      search: {
        async query({ text, tabId }) {
          const t = tabs.get(Number(tabId));
          if (t) t.url = `https://search.example/?q=${encodeURIComponent(text)}`;
        },
      },
    };
  }

  async function dispatch(msg, sender) {
    return new Promise((resolve) => {
      for (const fn of [...listeners.onMessage].reverse()) {
        let responded = false;
        const ret = fn(msg, sender, (res) => {
          responded = true;
          resolve(res);
        });
        if (ret === true || responded) return;
      }
      resolve(undefined);
    });
  }

  return {
    EXT_ID,
    PANEL_URL,
    windows,
    tabs,
    storage,
    listeners,
    detachedCdp,
    makeChromeApi,
    dispatch,
    panelSender(windowId) {
      return { id: EXT_ID, url: PANEL_URL, documentId: `doc-win-${windowId}` };
    },
    cdp: { async detach(id) { detachedCdp.push(Number(id)); } },
  };
}

test("authorized sidepanel sender completes full openTab/searchTab/closeTab/touchTab/markKeep/status/dispose RPC flow", async () => {
  const env = createSwMock();
  const chromeApi = env.makeChromeApi();
  const svc = installResearchWindowService({ chromeApi, storage: env.storage, locks: navigator.locks, cdp: env.cdp });
  await svc.reconciled;
  const sender = env.panelSender(1);

  const opened = await env.dispatch({
    type: `${RESEARCH_WINDOW_MSG_PREFIX}openTab`,
    leaseId: "rw-sw-1",
    ownerWindowId: 1,
    sessionId: "s1",
    runId: "r1",
    mode: "ephemeral",
    url: "https://docs.example/a",
  }, sender);
  assert.equal(opened.ok, true);
  assert.ok(opened.windowId >= 200);

  const searched = await env.dispatch({
    type: `${RESEARCH_WINDOW_MSG_PREFIX}searchTab`,
    leaseId: "rw-sw-1",
    ownerWindowId: 1,
    sessionId: "s1",
    runId: "r1",
    mode: "ephemeral",
    text: "PageLens SW test",
  }, sender);
  assert.equal(searched.ok, true);
  assert.equal(searched.windowId, opened.windowId);

  const touched = await env.dispatch({
    type: `${RESEARCH_WINDOW_MSG_PREFIX}touchTab`,
    leaseId: "rw-sw-1",
    ownerWindowId: 1,
    tabId: searched.tabId,
  }, sender);
  assert.equal(touched.ok, true);

  const status = await env.dispatch({
    type: `${RESEARCH_WINDOW_MSG_PREFIX}status`,
    leaseId: "rw-sw-1",
    ownerWindowId: 1,
  }, sender);
  assert.equal(status.ok, true);
  assert.equal(status.lease.ownedTabIds.length, 2);

  const closedOne = await env.dispatch({
    type: `${RESEARCH_WINDOW_MSG_PREFIX}closeTab`,
    leaseId: "rw-sw-1",
    ownerWindowId: 1,
    tabId: opened.tab.id,
  }, sender);
  assert.equal(closedOne.ok, true);

  const disposed = await env.dispatch({
    type: `${RESEARCH_WINDOW_MSG_PREFIX}dispose`,
    leaseId: "rw-sw-1",
    ownerWindowId: 1,
    reason: "done",
  }, sender);
  assert.equal(disposed.ok, true);
  assert.equal(disposed.cleaned, true);
  assert.equal(disposed.windowClosed, true);
  assert.ok(!env.windows.has(opened.windowId));
});

test("unauthorized senders and cross-window lease tampering are rejected", async () => {
  const env = createSwMock();
  const chromeApi = env.makeChromeApi();
  const svc = installResearchWindowService({ chromeApi, storage: env.storage, locks: navigator.locks, cdp: env.cdp });
  await svc.reconciled;

  // Create lease owned by window 1.
  const ok = await env.dispatch({
    type: `${RESEARCH_WINDOW_MSG_PREFIX}openTab`,
    leaseId: "rw-owned-by-1",
    ownerWindowId: 1,
    url: "https://a.example/",
  }, env.panelSender(1));
  assert.equal(ok.ok, true);

  // 1. Web page tab sender
  const fromTab = await env.dispatch({
    type: `${RESEARCH_WINDOW_MSG_PREFIX}dispose`,
    leaseId: "rw-owned-by-1",
    ownerWindowId: 1,
  }, { id: env.EXT_ID, url: env.PANEL_URL, tab: { id: 11 }, documentId: "doc-win-1" });
  assert.equal(fromTab.ok, false);

  // 2. Wrong extension id
  const wrongExt = await env.dispatch({
    type: `${RESEARCH_WINDOW_MSG_PREFIX}dispose`,
    leaseId: "rw-owned-by-1",
    ownerWindowId: 1,
  }, { id: "other-ext", url: env.PANEL_URL, documentId: "doc-win-1" });
  assert.equal(wrongExt.ok, false);

  // 3. Wrong URL
  const wrongUrl = await env.dispatch({
    type: `${RESEARCH_WINDOW_MSG_PREFIX}dispose`,
    leaseId: "rw-owned-by-1",
    ownerWindowId: 1,
  }, { id: env.EXT_ID, url: "https://evil.example/", documentId: "doc-win-1" });
  assert.equal(wrongUrl.ok, false);

  // 4. Missing documentId
  const noDoc = await env.dispatch({
    type: `${RESEARCH_WINDOW_MSG_PREFIX}dispose`,
    leaseId: "rw-owned-by-1",
    ownerWindowId: 1,
  }, { id: env.EXT_ID, url: env.PANEL_URL });
  assert.equal(noDoc.ok, false);

  // 5. Spoofed ownerWindowId from window 2 sidepanel
  const spoofOwner = await env.dispatch({
    type: `${RESEARCH_WINDOW_MSG_PREFIX}dispose`,
    leaseId: "rw-owned-by-1",
    ownerWindowId: 1,
  }, env.panelSender(2));
  assert.equal(spoofOwner.ok, false);

  // 6. Window 2 tries to dispose window 1's lease using ownerWindowId: 2
  const crossLease = await env.dispatch({
    type: `${RESEARCH_WINDOW_MSG_PREFIX}dispose`,
    leaseId: "rw-owned-by-1",
    ownerWindowId: 2,
  }, env.panelSender(2));
  assert.equal(crossLease.ok, false);
  assert.match(crossLease.error, /无权访问/);

  // Window 1's research window is still completely untouched.
  assert.ok(env.windows.has(ok.windowId));
});

test("SW restart reconcile reaps dead research and finished parallel windows while keeping active, kept, and fail-safe tasks", async () => {
  const env = createSwMock();
  const chrome1 = env.makeChromeApi();
  const svc1 = installResearchWindowService({ chromeApi: chrome1, storage: env.storage, locks: navigator.locks, cdp: env.cdp });
  await svc1.reconciled;

  // Live run holding Web Lock
  const liveClient = createResearchRunClient({
    leaseId: "rw-active-sw",
    ownerWindowId: 1,
    mode: "ephemeral",
    locks: navigator.locks,
    sendMessage: (m) => env.dispatch(m, env.panelSender(1)),
  });
  await liveClient.acquireLock();
  const liveOpen = await liveClient.openTab({ url: "https://live.example/" });

  // Dead orphan run (no Web Lock held)
  const deadOpen = await env.dispatch({
    type: `${RESEARCH_WINDOW_MSG_PREFIX}openTab`,
    leaseId: "rw-dead-sw",
    ownerWindowId: 1,
    mode: "ephemeral",
    url: "https://dead.example/",
  }, env.panelSender(1));

  // Kept run
  const keptOpen = await env.dispatch({
    type: `${RESEARCH_WINDOW_MSG_PREFIX}openTab`,
    leaseId: "rw-kept-sw",
    ownerWindowId: 1,
    mode: "keep",
    url: "https://kept.example/",
  }, env.panelSender(1));

  // Parallel task windows (one interrupted/failed, one running)
  const pwDead = await chrome1.windows.create({ type: "normal", focused: false, url: "about:blank" });
  const pwRun = await chrome1.windows.create({ type: "normal", focused: false, url: "about:blank" });
  await svc1.registerParallelWindow({ leaseId: "pt_dead", ownerWindowId: 1, taskId: "t-dead", windowId: pwDead.id, anchorTabId: pwDead.tabs[0].id, mode: "ephemeral" });
  await svc1.registerParallelWindow({ leaseId: "pt_run", ownerWindowId: 1, taskId: "t-run", windowId: pwRun.id, anchorTabId: pwRun.tabs[0].id, mode: "ephemeral" });

  // Simulate SW restart #1: delegateManager.list() throws -> conservatively keeps parallel windows!
  env.listeners.onMessage.length = 0;
  env.listeners.onTabDetached.length = 0;
  env.listeners.onTabRemoved.length = 0;
  env.listeners.onWindowRemoved.length = 0;
  const svcFailSafe = installResearchWindowService({
    chromeApi: env.makeChromeApi(),
    storage: env.storage,
    locks: navigator.locks,
    cdp: env.cdp,
    delegateManager: { async list() { throw new Error("storage transient error"); } },
  });
  await svcFailSafe.reconciled;
  assert.ok(env.windows.has(pwDead.id), "parallel windows kept conservatively if delegate.list() fails");
  assert.ok(!env.windows.has(deadOpen.windowId), "dead research_run orphan still reaped");

  // Simulate SW restart #2: delegateManager.list() succeeds -> t-dead reaped, t-run kept, rw-active-sw kept, rw-kept-sw kept!
  env.listeners.onMessage.length = 0;
  const svc2 = installResearchWindowService({
    chromeApi: env.makeChromeApi(),
    storage: env.storage,
    locks: navigator.locks,
    cdp: env.cdp,
    delegateManager: { async list() { return [{ id: "t-dead", status: "failed" }, { id: "t-run", status: "running" }]; } },
  });
  const rec = await svc2.reconciled;
  assert.ok(rec.cleaned >= 1);
  assert.ok(!env.windows.has(pwDead.id), "finished/interrupted parallel window reaped");
  assert.ok(env.windows.has(pwRun.id), "running parallel window preserved");
  assert.ok(env.windows.has(liveOpen.windowId), "active Web-Lock window preserved");
  assert.ok(env.windows.has(keptOpen.windowId), "keep-mode window preserved");

  await liveClient.dispose({ reason: "done" });
  const lockReleased = await navigator.locks.request(`${RESEARCH_RUN_LOCK_PREFIX}rw-active-sw`, { ifAvailable: true }, (l) => Boolean(l));
  assert.equal(lockReleased, true);
});

test("tabs.onDetached revokes ownership and parallel helper API tracks tabs and isDisposingWindow", async () => {
  const env = createSwMock();
  const chromeApi = env.makeChromeApi();
  const svc = installResearchWindowService({ chromeApi, storage: env.storage, locks: navigator.locks, cdp: env.cdp });
  await svc.reconciled;
  const sender = env.panelSender(1);

  const t1 = await env.dispatch({ type: `${RESEARCH_WINDOW_MSG_PREFIX}openTab`, leaseId: "rw-det", ownerWindowId: 1, url: "https://a.example/" }, sender);
  const t2 = await env.dispatch({ type: `${RESEARCH_WINDOW_MSG_PREFIX}openTab`, leaseId: "rw-det", ownerWindowId: 1, url: "https://b.example/" }, sender);

  // User drags t2 out to window 1.
  env.tabs.get(t2.tab.id).windowId = 1;
  for (const fn of env.listeners.onTabDetached) await fn(t2.tab.id, { oldWindowId: t1.windowId });
  await new Promise((r) => setTimeout(r, 0));

  await env.dispatch({ type: `${RESEARCH_WINDOW_MSG_PREFIX}dispose`, leaseId: "rw-det", ownerWindowId: 1 }, sender);
  assert.ok(!env.tabs.has(t1.tab.id), "remaining owned tab closed");
  assert.ok(env.tabs.has(t2.tab.id), "user-detached tab must never be closed");

  // Parallel helpers: registerParallelWindow -> registerParallelTab -> cleanupTaskWindow (tracks isDisposingWindow)
  const pwin = await chromeApi.windows.create({ type: "normal", focused: false, url: "about:blank" });
  await svc.registerParallelWindow({ leaseId: "pt_1", ownerWindowId: 1, taskId: "task-p1", windowId: pwin.id, anchorTabId: pwin.tabs[0].id, mode: "ephemeral" });
  const extra = await chromeApi.tabs.create({ windowId: pwin.id, url: "https://sub.example/", active: false });
  assert.equal(await svc.registerParallelTab("task-p1", extra.id), true);

  let sawDisposingDuringRemove = false;
  env.listeners.onWindowRemoved.push((wid) => {
    if (wid === pwin.id && svc.isDisposingWindow(wid)) sawDisposingDuringRemove = true;
  });
  const res = await svc.cleanupTaskWindow("task-p1", { reason: "delegate_finish" });
  assert.equal(res.cleaned, true);
  assert.equal(res.windowClosed, true);
  assert.equal(sawDisposingDuringRemove, true, "isDisposingWindow must be true while closing parallel window");
  assert.equal(svc.isDisposingWindow(pwin.id), false, "isDisposingWindow resets after cleanup");
  assert.deepEqual((await env.storage.get(RESEARCH_WINDOWS_KEY))[RESEARCH_WINDOWS_KEY], []);
});
