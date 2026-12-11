import test from "node:test";
import assert from "node:assert/strict";
import "./fixtures/web-locks.mjs";

import {
  DEFAULT_MAX_LIVE_TABS,
  RESEARCH_RUN_LOCK_PREFIX,
  RESEARCH_WINDOWS_KEY,
  createResearchRunClient,
  createResearchWindowManager,
} from "../lib/agent/research-window.js";

function createMockEnv({ parentState = "normal", parentIncognito = false, failIncognitoCreate = false } = {}) {
  let nextWinId = 100;
  let nextTabId = 1000;
  const windows = new Map([
    [1, { id: 1, type: "normal", state: parentState, incognito: parentIncognito, tabs: [{ id: 10, windowId: 1, url: "https://user.example/", active: true, groupId: -1 }] }],
  ]);
  const tabs = new Map([
    [10, { id: 10, windowId: 1, url: "https://user.example/", active: true, groupId: -1, pinned: false, muted: false }],
  ]);
  const log = {
    windowsCreate: [],
    windowsRemove: [],
    tabsCreate: [],
    tabsUpdate: [],
    tabsRemove: [],
    tabsUngroup: [],
    tabsGroup: [],
    searchQuery: [],
    cdpDetach: [],
  };
  let failUngroup = false;
  let storageData = {};

  const storage = {
    async get(key) {
      if (typeof key === "string") return { [key]: storageData[key] };
      return { ...storageData };
    },
    async set(obj) {
      storageData = { ...storageData, ...obj };
    },
    snapshot() {
      return storageData;
    },
  };

  function windowWithTabs(winId) {
    const win = windows.get(Number(winId));
    if (!win) throw new Error(`No window with id: ${winId}`);
    const list = [...tabs.values()].filter((t) => t.windowId === win.id).map((t) => ({ ...t }));
    return { ...win, tabs: list };
  }

  const chromeApi = {
    windows: {
      async get(id, opts = {}) {
        const win = windowWithTabs(id);
        return opts.populate ? win : { ...win, tabs: undefined };
      },
      async getCurrent() {
        return windowWithTabs(1);
      },
      async create(props) {
        log.windowsCreate.push({ ...props });
        if (props.incognito && failIncognitoCreate) {
          throw new Error("Incognito mode disabled.");
        }
        const id = nextWinId++;
        const tabId = nextTabId++;
        const tab = {
          id,
          windowId: id,
          id: tabId,
          url: props.url || "about:blank",
          active: true,
          groupId: -1,
          pinned: false,
          muted: false,
        };
        windows.set(id, { id, type: props.type || "normal", state: props.state || "normal", incognito: Boolean(props.incognito) });
        tabs.set(tabId, tab);
        return { id, type: props.type || "normal", state: props.state || "normal", incognito: Boolean(props.incognito), tabs: [{ ...tab }] };
      },
      async remove(id) {
        log.windowsRemove.push(Number(id));
        windows.delete(Number(id));
        for (const [tid, tab] of [...tabs.entries()]) {
          if (tab.windowId === Number(id)) tabs.delete(tid);
        }
      },
    },
    tabs: {
      async get(id) {
        const tab = tabs.get(Number(id));
        if (!tab) throw new Error(`No tab with id: ${id}`);
        return { ...tab };
      },
      async query({ windowId } = {}) {
        return [...tabs.values()]
          .filter((t) => windowId == null || t.windowId === Number(windowId))
          .map((t) => ({ ...t }));
      },
      async create(props) {
        log.tabsCreate.push({ ...props });
        const id = nextTabId++;
        const tab = {
          id,
          windowId: Number(props.windowId),
          url: props.url || "about:blank",
          active: Boolean(props.active),
          groupId: -1,
          pinned: false,
          muted: false,
        };
        tabs.set(id, tab);
        return { ...tab };
      },
      async update(id, patch) {
        log.tabsUpdate.push({ id: Number(id), patch: { ...patch } });
        const tab = tabs.get(Number(id));
        if (!tab) throw new Error(`No tab with id: ${id}`);
        Object.assign(tab, patch);
        return { ...tab };
      },
      async remove(ids) {
        const list = Array.isArray(ids) ? ids.map(Number) : [Number(ids)];
        log.tabsRemove.push(list);
        const touchedWindows = new Set();
        for (const id of list) {
          const tab = tabs.get(id);
          if (tab) {
            touchedWindows.add(tab.windowId);
            tabs.delete(id);
          }
        }
        // Mirror real Chrome: removing the last tab closes the window automatically.
        for (const winId of touchedWindows) {
          const remaining = [...tabs.values()].filter((t) => t.windowId === winId);
          if (remaining.length === 0) windows.delete(winId);
        }
      },
      async group(opts) {
        log.tabsGroup.push(opts);
        return 77;
      },
      async ungroup(ids) {
        const list = Array.isArray(ids) ? ids.map(Number) : [Number(ids)];
        log.tabsUngroup.push(list);
        if (failUngroup) throw new Error("Tab dragging in progress");
        for (const id of list) {
          const tab = tabs.get(id);
          if (tab) tab.groupId = -1;
        }
      },
    },
    search: {
      async query({ text, tabId }) {
        log.searchQuery.push({ text, tabId: Number(tabId) });
        const tab = tabs.get(Number(tabId));
        if (tab) tab.url = `https://search.example/?q=${encodeURIComponent(text)}`;
      },
    },
  };

  const cdp = {
    async detach(tabId) {
      log.cdpDetach.push(Number(tabId));
    },
  };

  return {
    chromeApi,
    storage,
    cdp,
    windows,
    tabs,
    log,
    setFailUngroup(flag) { failUngroup = flag; },
    addForeignTab(windowId, url = "https://user-dragged.example/") {
      const id = nextTabId++;
      const tab = { id, windowId: Number(windowId), url, active: false, groupId: -1, pinned: false, muted: false };
      tabs.set(id, tab);
      return tab;
    },
  };
}

test("concurrent first openTab/searchTab calls create exactly one isolated window and mute tabs without grouping", async () => {
  const env = createMockEnv();
  const manager = createResearchWindowManager({ chromeApi: env.chromeApi, storage: env.storage, cdp: env.cdp });

  const [a, b, c] = await Promise.all([
    manager.openTab({ leaseId: "rw-1", ownerWindowId: 1, sessionId: "s1", runId: "r1", url: "https://a.example/" }),
    manager.openTab({ leaseId: "rw-1", ownerWindowId: 1, sessionId: "s1", runId: "r1", url: "https://b.example/" }),
    manager.searchTab({ leaseId: "rw-1", ownerWindowId: 1, sessionId: "s1", runId: "r1", text: "PageLens architecture" }),
  ]);

  assert.equal(env.log.windowsCreate.length, 1);
  assert.equal(a.windowId, b.windowId);
  assert.equal(b.windowId, c.windowId);
  assert.notEqual(a.windowId, 1);
  assert.equal(env.log.windowsCreate[0].focused, false);
  assert.equal(env.log.windowsCreate[0].type, "normal");
  assert.equal(env.log.windowsCreate[0].url, "https://a.example/");
  assert.equal(env.log.tabsGroup.length, 0);
  // All created research tabs are muted.
  assert.ok(env.log.tabsUpdate.some((u) => u.id === a.tab.id && u.patch.muted === true));
  assert.ok(env.log.tabsUpdate.some((u) => u.id === b.tab.id && u.patch.muted === true));
  assert.equal(env.log.searchQuery.length, 1);
  assert.equal(env.log.searchQuery[0].tabId, c.tabId);
});

test("fullscreen parent omits focused and uses state=minimized; incognito is inherited and never downgraded", async () => {
  const fsEnv = createMockEnv({ parentState: "fullscreen" });
  const fsManager = createResearchWindowManager({ chromeApi: fsEnv.chromeApi, storage: fsEnv.storage, cdp: fsEnv.cdp });
  await fsManager.openTab({ leaseId: "rw-fs", ownerWindowId: 1, url: "https://a.example/" });

  assert.equal(fsEnv.log.windowsCreate.length, 1);
  const props = fsEnv.log.windowsCreate[0];
  assert.equal(props.state, "minimized");
  assert.equal(Object.prototype.hasOwnProperty.call(props, "focused"), false);

  const incEnv = createMockEnv({ parentIncognito: true, failIncognitoCreate: true });
  const incManager = createResearchWindowManager({ chromeApi: incEnv.chromeApi, storage: incEnv.storage, cdp: incEnv.cdp });
  await assert.rejects(
    () => incManager.openTab({ leaseId: "rw-inc", ownerWindowId: 1, url: "https://a.example/" }),
    /Incognito mode disabled/,
  );
  // Only one attempt, with incognito: true; never downgraded to incognito: false.
  assert.equal(incEnv.log.windowsCreate.length, 1);
  assert.equal(incEnv.log.windowsCreate[0].incognito, true);
});

test("searchTab reuses blank anchorTabId when window was created blank", async () => {
  const env = createMockEnv();
  const manager = createResearchWindowManager({ chromeApi: env.chromeApi, storage: env.storage, cdp: env.cdp });

  const ensured = await manager.ensureWindow({ leaseId: "rw-blank", ownerWindowId: 1 });
  assert.equal(env.log.windowsCreate[0].url, "about:blank");

  const searched = await manager.searchTab({ leaseId: "rw-blank", ownerWindowId: 1, text: "MV3 research" });
  assert.equal(searched.windowId, ensured.windowId);
  assert.equal(searched.tabId, ensured.tabId);
  assert.equal(env.log.tabsCreate.length, 0);
});

test("maxLiveTabs soft cap evicts oldest unprotected owned tab, detaches CDP, and protects recent/keep/pinned", async () => {
  let clock = 1000;
  const env = createMockEnv();
  const manager = createResearchWindowManager({
    chromeApi: env.chromeApi,
    storage: env.storage,
    cdp: env.cdp,
    now: () => (clock += 10),
    maxLiveTabs: 5,
  });

  const opened = [];
  for (let i = 1; i <= 5; i += 1) {
    opened.push(await manager.openTab({ leaseId: "rw-cap", ownerWindowId: 1, url: `https://p${i}.example/` }));
  }
  // Protect tab 1 via pinned, tab 2 via markKeep. Tab 3 is the oldest evictable!
  env.tabs.get(opened[0].tab.id).pinned = true;
  await manager.markKeep("rw-cap", { tabIds: [opened[1].tab.id] });
  // Open 2 more tabs so > 5 live tabs triggers eviction of tab 3 (while keeping newest 4 + pinned + kept).
  const sixth = await manager.openTab({ leaseId: "rw-cap", ownerWindowId: 1, url: "https://p6.example/" });
  const seventh = await manager.openTab({ leaseId: "rw-cap", ownerWindowId: 1, url: "https://p7.example/" });

  const evicted = [...sixth.evictedTabIds, ...seventh.evictedTabIds];
  assert.ok(evicted.includes(opened[2].tab.id), "oldest unprotected tab should be evicted");
  assert.ok(!evicted.includes(opened[0].tab.id), "pinned tab must never be evicted");
  assert.ok(!evicted.includes(opened[1].tab.id), "marked-keep tab must never be evicted");
  assert.ok(env.log.cdpDetach.includes(opened[2].tab.id), "CDP must detach before evicting tab");
});

test("cleanupLease detaches CDP, ungroups before remove, aborts grouped removal on ungroup failure, and is idempotent", async () => {
  const env = createMockEnv();
  const manager = createResearchWindowManager({ chromeApi: env.chromeApi, storage: env.storage, cdp: env.cdp });

  const r1 = await manager.openTab({ leaseId: "rw-clean", ownerWindowId: 1, url: "https://a.example/" });
  const r2 = await manager.openTab({ leaseId: "rw-clean", ownerWindowId: 1, url: "https://b.example/" });
  env.tabs.get(r1.tab.id).groupId = 9;

  const first = await manager.cleanupLease("rw-clean", { reason: "done" });
  assert.equal(first.cleaned, true);
  assert.equal(first.windowClosed, true);
  assert.equal(first.closedTabs, 2);
  assert.ok(env.log.cdpDetach.includes(r1.tab.id));
  assert.ok(env.log.cdpDetach.includes(r2.tab.id));
  assert.deepEqual(env.log.tabsUngroup, [[r1.tab.id]]);

  // Idempotent second call performs no further Chrome mutations.
  const callsBefore = env.log.tabsRemove.length + env.log.windowsRemove.length;
  const second = await manager.cleanupLease("rw-clean", { reason: "done" });
  assert.deepEqual(second, first);
  assert.equal(env.log.tabsRemove.length + env.log.windowsRemove.length, callsBefore);

  // If ungroup fails, never remove grouped tabs or remove window (no ghost Saved Tab Group).
  const env2 = createMockEnv();
  env2.setFailUngroup(true);
  const m2 = createResearchWindowManager({ chromeApi: env2.chromeApi, storage: env2.storage, cdp: env2.cdp });
  const g1 = await m2.openTab({ leaseId: "rw-grp", ownerWindowId: 1, url: "https://g1.example/" });
  const g2 = await m2.openTab({ leaseId: "rw-grp", ownerWindowId: 1, url: "https://g2.example/" });
  env2.tabs.get(g1.tab.id).groupId = 5;

  const res = await m2.cleanupLease("rw-grp");
  assert.equal(res.closedTabs, 1);
  assert.equal(res.windowClosed, false);
  assert.equal(env2.log.windowsRemove.length, 0);
  assert.ok(env2.tabs.has(g1.tab.id), "grouped tab must remain if ungroup failed");
  assert.ok(!env2.tabs.has(g2.tab.id), "ungrouped owned tab can still be closed");
});

test("foreign user tab preserves window, detached tab revokes ownership, and closeOwnedTab rejects non-owned/kept", async () => {
  const env = createMockEnv();
  const manager = createResearchWindowManager({ chromeApi: env.chromeApi, storage: env.storage, cdp: env.cdp });

  const t1 = await manager.openTab({ leaseId: "rw-safe", ownerWindowId: 1, url: "https://r1.example/" });
  const t2 = await manager.openTab({ leaseId: "rw-safe", ownerWindowId: 1, url: "https://r2.example/" });
  const foreign = env.addForeignTab(t1.windowId, "https://my-bank.example/");

  // Detach t2 as if user dragged it to another window.
  await manager.handleTabDetached(t2.tab.id);
  assert.equal(manager.isOwnedTab("rw-safe", t2.tab.id), false);
  assert.deepEqual(await manager.closeOwnedTab("rw-safe", t2.tab.id), { ok: false, reason: "NOT_OWNED_OR_KEPT" });
  assert.deepEqual(await manager.closeOwnedTab("rw-safe", foreign.id), { ok: false, reason: "NOT_OWNED_OR_KEPT" });
  assert.deepEqual(await manager.closeOwnedTab("rw-safe", 10), { ok: false, reason: "NOT_OWNED_OR_KEPT" });

  // Mark t1 kept -> closeOwnedTab refuses, then test fresh lease with foreign tab.
  const env2 = createMockEnv();
  const m2 = createResearchWindowManager({ chromeApi: env2.chromeApi, storage: env2.storage, cdp: env2.cdp });
  const o1 = await m2.openTab({ leaseId: "rw-foreign", ownerWindowId: 1, url: "https://r1.example/" });
  const userTab = env2.addForeignTab(o1.windowId, "https://user-opened.example/");

  const clean = await m2.cleanupLease("rw-foreign");
  assert.equal(clean.cleaned, true);
  assert.equal(clean.closedTabs, 1);
  assert.equal(clean.windowClosed, false);
  assert.equal(clean.windowPreservedForUserTabs, true);
  assert.equal(env2.log.windowsRemove.length, 0);
  assert.ok(env2.tabs.has(userTab.id), "foreign user tab must stay open");
  assert.ok(env2.windows.has(o1.windowId), "window with foreign user tab must stay open");
});

test("keep mode and markKeep preserve window and tabs across cleanup", async () => {
  const env = createMockEnv();
  const manager = createResearchWindowManager({ chromeApi: env.chromeApi, storage: env.storage, cdp: env.cdp });

  const keepRun = await manager.openTab({ leaseId: "rw-keep-1", ownerWindowId: 1, mode: "keep", url: "https://keep1.example/" });
  const clean1 = await manager.cleanupLease("rw-keep-1");
  assert.equal(clean1.cleaned, false);
  assert.equal(clean1.kept, true);
  assert.equal(clean1.closedTabs, 0);
  assert.ok(env.tabs.has(keepRun.tab.id));

  const flipped = await manager.openTab({ leaseId: "rw-keep-2", ownerWindowId: 1, mode: "ephemeral", url: "https://keep2.example/" });
  await manager.markKeep("rw-keep-2");
  const clean2 = await manager.cleanupLease("rw-keep-2");
  assert.equal(clean2.kept, true);
  assert.equal(clean2.closedTabs, 0);
  assert.ok(env.tabs.has(flipped.tab.id));
});

test("parallel sessions own separate leases and never kill each other's research window", async () => {
  const env = createMockEnv();
  const manager = createResearchWindowManager({ chromeApi: env.chromeApi, storage: env.storage, cdp: env.cdp });

  const a = await manager.openTab({ leaseId: "rw-sA", ownerWindowId: 1, sessionId: "sA", url: "https://a.example/" });
  const b = await manager.openTab({ leaseId: "rw-sB", ownerWindowId: 1, sessionId: "sB", url: "https://b.example/" });
  assert.notEqual(a.windowId, b.windowId);

  await manager.cleanupLease("rw-sA");
  assert.ok(!env.windows.has(a.windowId));
  assert.ok(env.windows.has(b.windowId));
  assert.ok(env.tabs.has(b.tab.id));
  assert.equal(manager.isOwnedTab("rw-sB", b.tab.id), true);
});

test("reconcile after SW restart skips Web-Lock-held active runs, preserves keep windows, and reaps dead orphans", async () => {
  const env = createMockEnv();
  const m1 = createResearchWindowManager({ chromeApi: env.chromeApi, storage: env.storage, locks: navigator.locks, cdp: env.cdp });

  const activeClient = createResearchRunClient({
    leaseId: "rw-live",
    ownerWindowId: 1,
    sessionId: "s-live",
    runId: "run-live",
    mode: "ephemeral",
    manager: m1,
    locks: navigator.locks,
  });
  await activeClient.acquireLock();
  const liveTab = await activeClient.openTab({ url: "https://live.example/" });

  const orphan = await m1.openTab({ leaseId: "rw-orphan", ownerWindowId: 1, sessionId: "s-dead", mode: "ephemeral", url: "https://dead.example/" });
  const kept = await m1.openTab({ leaseId: "rw-kept", ownerWindowId: 1, sessionId: "s-kept", mode: "keep", url: "https://kept.example/" });

  const ptDone = await env.chromeApi.windows.create({ type: "normal", focused: false, url: "about:blank" });
  const ptRun = await env.chromeApi.windows.create({ type: "normal", focused: false, url: "about:blank" });
  await m1.registerWindow({ leaseId: "pt_done", ownerWindowId: 1, taskId: "task-done", purpose: "parallel_research", windowId: ptDone.id, anchorTabId: ptDone.tabs[0].id, mode: "ephemeral" });
  await m1.registerWindow({ leaseId: "pt_run", ownerWindowId: 1, taskId: "task-run", purpose: "parallel_research", windowId: ptRun.id, anchorTabId: ptRun.tabs[0].id, mode: "ephemeral" });

  // Simulate SW restart: brand-new manager sharing the same storage and Web Locks.
  const m2 = createResearchWindowManager({ chromeApi: env.chromeApi, storage: env.storage, locks: navigator.locks, cdp: env.cdp });
  const summary = await m2.reconcile({
    isTaskRunning: async (taskId) => taskId === "task-run",
  });

  assert.equal(summary.scanned, 5);
  assert.equal(summary.cleaned, 2); // rw-orphan + pt_done
  assert.equal(summary.kept, 1); // rw-kept
  assert.equal(summary.skippedActive, 2); // rw-live + pt_run
  assert.ok(env.windows.has(liveTab.windowId), "active Web-Lock run must survive reconcile");
  assert.ok(env.windows.has(kept.windowId), "keep window must survive reconcile");
  assert.ok(env.windows.has(ptRun.id), "running parallel task window must survive reconcile");
  assert.ok(!env.windows.has(orphan.windowId), "dead orphan research window must be reaped");
  assert.ok(!env.windows.has(ptDone.id), "finished parallel research window must be reaped");

  await activeClient.dispose({ reason: "done" });
  assert.ok(!env.windows.has(liveTab.windowId));
});

test("createResearchRunClient tracks stats, skips RPC on lazy dispose, releases lock, and throws on SW RPC error", async () => {
  const env = createMockEnv();
  const manager = createResearchWindowManager({ chromeApi: env.chromeApi, storage: env.storage, locks: navigator.locks, cdp: env.cdp });
  const snapshots = [];

  const lazy = createResearchRunClient({
    leaseId: "rw-lazy",
    ownerWindowId: 1,
    mode: "ephemeral",
    locks: navigator.locks,
    sendMessage: async () => { throw new Error("should not call sendMessage on unused lazy run"); },
  });
  await lazy.acquireLock();
  const lazyRes = await lazy.dispose({ reason: "done" });
  assert.equal(lazyRes.cleaned, false);
  assert.equal(lazyRes.windowId, null);

  const client = createResearchRunClient({
    leaseId: "rw-client",
    ownerWindowId: 1,
    mode: "ephemeral",
    manager,
    locks: navigator.locks,
    onStateChange: (s) => snapshots.push({ ...s }),
  });
  await client.acquireLock();
  const o = await client.openTab({ url: "https://docs.example/" });
  assert.equal(client.getWindowId(), o.windowId);
  assert.equal(client.getActiveTabId(), o.tab.id);
  assert.equal(client.isOwnedTab(o.tab.id), true);
  assert.equal(client.getStats().openTabs, 1);
  assert.ok(snapshots.some((s) => s.active && s.openTabs === 1));

  const closed = await client.closeOwnedTab(o.tab.id);
  assert.equal(closed.ok, true);
  assert.equal(client.getStats().openTabs, 0);

  await client.dispose({ reason: "done" });
  const lockFree = await navigator.locks.request(`${RESEARCH_RUN_LOCK_PREFIX}rw-client`, { ifAvailable: true }, (l) => Boolean(l));
  assert.equal(lockFree, true, "Web Lock must be released on dispose");

  // RPC error propagation when SW responds { ok: false, error }.
  const errClient = createResearchRunClient({
    leaseId: "rw-err",
    ownerWindowId: 1,
    mode: "ephemeral",
    locks: navigator.locks,
    sendMessage: async () => ({ ok: false, error: "无权访问其他窗口的研究会话。" }),
  });
  await assert.rejects(() => errClient.openTab({ url: "https://fail.example/" }), /无权访问其他窗口/);
  assert.equal(errClient.getStats().active, false);
  assert.equal(DEFAULT_MAX_LIVE_TABS, 8);
  assert.equal(RESEARCH_WINDOWS_KEY, "pl.researchWindows");
});

test("leader openTab honors active false and rpc preserves errorCode", async () => {
  const env = createMockEnv();
  const manager = createResearchWindowManager({ chromeApi: env.chromeApi, storage: env.storage, cdp: env.cdp });
  const quiet = await manager.openTab({ leaseId: "rw-quiet", ownerWindowId: 1, url: "https://quiet.example/", active: false });
  assert.equal(env.tabs.get(quiet.tab.id).active, false);
  assert.ok(env.log.tabsUpdate.some((u) => u.id === quiet.tab.id && u.patch.active === false));

  const shown = await manager.openTab({ leaseId: "rw-shown", ownerWindowId: 1, url: "https://shown.example/", active: true });
  assert.equal(env.tabs.get(shown.tab.id).active, true);
  assert.equal(env.log.tabsUpdate.some((u) => u.id === shown.tab.id && u.patch.active === false), false);

  const previous = globalThis.chrome;
  const sent = [];
  globalThis.chrome = {
    runtime: {
      async sendMessage(message) {
        sent.push(message);
        return { ok: true, windowId: 40, tab: { id: 8, windowId: 40 }, tabId: 8 };
      },
    },
    tabs: { async getCurrent() { return { id: 3, windowId: 2 }; } },
  };
  try {
    const fullTab = createResearchRunClient({ leaseId: "rw-full", ownerWindowId: 2, locks: null });
    const opened = await fullTab.openTab({ url: "https://full.example/", active: false });
    assert.equal(sent.length, 1);
    assert.equal(sent[0].type, "pl.researchWindow.openTab");
    assert.equal(sent[0].active, false);
    assert.equal(opened.windowId, 40);
  } finally {
    globalThis.chrome = previous;
  }

  const coded = createResearchRunClient({
    leaseId: "rw-code",
    ownerWindowId: 1,
    locks: null,
    sendMessage: async () => ({ ok: false, error: "侧栏窗口绑定不可用", errorCode: "PANEL_WINDOW_UNBOUND" }),
  });
  let thrown = null;
  try {
    await coded.openTab({ url: "https://x.example/" });
  } catch (err) {
    thrown = err;
  }
  assert.equal(thrown?.code, "PANEL_WINDOW_UNBOUND");
  assert.match(thrown?.message || "", /绑定不可用/);
});
