import test from "node:test";
import assert from "node:assert/strict";
import "./fixtures/web-locks.mjs";

import { RESEARCH_MODES, classifyResearchIntent } from "../lib/agent/research-intent.js";
import { createResearchRunClient, createResearchWindowManager } from "../lib/agent/research-window.js";
import { installResearchWindowService } from "../lib/agent/research-window-sw.js";
import { checkHitlRequirement, createAgentTools } from "../lib/agent/tools.js";
import { systemPrompt } from "../lib/prompts.js";
import { defaultSettings, normalizeSettings } from "../lib/storage.js";
import { installWindowMail } from "../lib/window-mail.js";
import { DELEGATE_STORAGE_KEY } from "../lib/agent/delegate.js";
import { windowMailTools } from "../sidepanel/window-mail.js";
import { liveLines } from "../sidepanel/live-status.js";

function installIntegrationChrome() {
  const EXT_ID = "ext-integration-test";
  const PANEL_URL = `chrome-extension://${EXT_ID}/sidepanel/index.html`;
  let nextWin = 300;
  let nextTab = 3000;
  const windows = new Map([
    [1, { id: 1, type: "normal", state: "normal", incognito: false }],
  ]);
  const tabs = new Map([
    [10, { id: 10, windowId: 1, url: "https://user-current.example/article", title: "Current Article", active: true, groupId: -1, pinned: false }],
  ]);
  const sessionStore = {};
  const msgListeners = [];
  const winRemovedListeners = [];
  const storageChangedListeners = new Set();
  const groupCalls = [];
  const rawTabsRemoved = [];

  const chrome = {
    runtime: {
      id: EXT_ID,
      getURL: (p) => `chrome-extension://${EXT_ID}/${p}`,
      async getContexts({ documentIds } = {}) {
        return (documentIds || ["doc-1"]).map((id) => ({
          documentId: id,
          windowId: 1,
          documentUrl: PANEL_URL,
          contextType: "SIDE_PANEL",
        }));
      },
      onMessage: {
        addListener(fn) { msgListeners.push(fn); },
      },
      sendMessage(msg) {
        return new Promise((resolve) => {
          const sender = { id: EXT_ID, url: PANEL_URL, documentId: "doc-1" };
          for (const fn of [...msgListeners].reverse()) {
            let done = false;
            const ret = fn(msg, sender, (res) => { done = true; resolve(res); });
            if (ret === true || done) return;
          }
          resolve(undefined);
        });
      },
    },
    permissions: {
      async contains() { return true; },
      async request() { return true; },
    },
    storage: {
      session: {
        async get(keys) {
          if (typeof keys === "string") return { [keys]: sessionStore[keys] };
          const list = Array.isArray(keys) ? keys : Object.keys(sessionStore);
          const out = {};
          for (const k of list) out[k] = sessionStore[k];
          return out;
        },
        async set(obj) {
          const changes = {};
          for (const [k, v] of Object.entries(obj)) {
            changes[k] = { oldValue: sessionStore[k], newValue: v };
            sessionStore[k] = v;
          }
          for (const fn of storageChangedListeners) fn(changes, "session");
        },
        async remove(keys) {
          for (const k of Array.isArray(keys) ? keys : [keys]) delete sessionStore[k];
        },
      },
      onChanged: {
        addListener(fn) { storageChangedListeners.add(fn); },
        removeListener(fn) { storageChangedListeners.delete(fn); },
      },
    },
    windows: {
      async get(id, opts = {}) {
        const w = windows.get(Number(id));
        if (!w) throw new Error(`No window ${id}`);
        const list = [...tabs.values()].filter((t) => t.windowId === w.id).map((t) => ({ ...t }));
        return opts.populate ? { ...w, tabs: list } : { ...w };
      },
      async getCurrent() { return { ...windows.get(1) }; },
      async getAll() { return [...windows.values()].map((w) => ({ ...w })); },
      async create(props) {
        const id = nextWin++;
        const tabId = nextTab++;
        const tab = { id: tabId, windowId: id, url: props.url || "about:blank", title: props.url || "blank", active: true, groupId: -1, pinned: false };
        windows.set(id, { id, type: props.type || "normal", state: props.state || "normal", incognito: Boolean(props.incognito) });
        tabs.set(tabId, tab);
        return { id, type: props.type || "normal", incognito: Boolean(props.incognito), tabs: [{ ...tab }] };
      },
      async remove(id) {
        windows.delete(Number(id));
        for (const [tid, t] of [...tabs.entries()]) if (t.windowId === Number(id)) tabs.delete(tid);
        for (const fn of winRemovedListeners) await fn(Number(id));
      },
      onRemoved: { addListener(fn) { winRemovedListeners.push(fn); } },
    },
    tabs: {
      async get(id) {
        const t = tabs.get(Number(id));
        if (!t) throw new Error(`No tab ${id}`);
        return { ...t };
      },
      async query({ windowId, active } = {}) {
        return [...tabs.values()]
          .filter((t) => (windowId == null || t.windowId === Number(windowId)) && (active == null || t.active === active))
          .map((t) => ({ ...t }));
      },
      async create(props) {
        const id = nextTab++;
        const tab = { id, windowId: Number(props.windowId ?? 1), url: props.url || "about:blank", title: props.url || "tab", active: Boolean(props.active), groupId: -1, pinned: false };
        tabs.set(id, tab);
        return { ...tab };
      },
      async update(id, patch) {
        const tab = tabs.get(Number(id));
        if (!tab) throw new Error(`No tab ${id}`);
        Object.assign(tab, patch);
        return { ...tab };
      },
      async remove(ids) {
        const list = Array.isArray(ids) ? ids.map(Number) : [Number(ids)];
        rawTabsRemoved.push(list);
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
            for (const fn of winRemovedListeners) await fn(wid);
          }
        }
      },
      async group(opts) { groupCalls.push(opts); return 55; },
      async ungroup() {},
      onDetached: { addListener() {} },
      onRemoved: { addListener() {} },
    },
    search: {
      async query({ text, tabId }) {
        const t = tabs.get(Number(tabId));
        if (t) {
          t.url = `https://search.example/?q=${encodeURIComponent(text)}`;
          t.title = `Search: ${text}`;
        }
      },
    },
    scripting: {
      async executeScript({ target }) {
        const t = tabs.get(Number(target.tabId));
        return [{ result: { title: t?.title || "", url: t?.url || "", text: `Body of ${t?.url}` } }];
      },
    },
  };

  globalThis.chrome = chrome;
  return { chrome, windows, tabs, groupCalls, rawTabsRemoved, msgListeners, winRemovedListeners };
}

test("end-to-end research flow: lazy window creation, isolated browsing, owned close_tab HITL exemption, detach safety, and auto-cleanup", async () => {
  const env = installIntegrationChrome();
  const settings = defaultSettings();

  // 1. Intent classification & system prompt injection
  const intent = classifyResearchIntent("帮我调研一下 2026 年主流 Agent 框架对比", { settings });
  assert.equal(intent.mode, RESEARCH_MODES.EPHEMERAL);
  const researchPrompt = systemPrompt(settings, { researchWindow: { active: true, mode: intent.mode } });
  const normalPrompt = systemPrompt(settings, {});
  assert.match(researchPrompt, /独立后台研究窗口/);
  assert.doesNotMatch(normalPrompt, /独立后台研究窗口/);

  // 2. Lazy creation: creating client + tools creates ZERO Chrome windows before any browsing tool runs.
  const manager = createResearchWindowManager({ chromeApi: env.chrome, cdp: { async detach() {} } });
  const client = createResearchRunClient({
    leaseId: "rw-e2e-1",
    ownerWindowId: 1,
    sessionId: "sess-1",
    runId: "run-1",
    mode: intent.mode,
    manager,
    locks: navigator.locks,
  });
  await client.acquireLock();
  const tools = createAgentTools({
    researchWindow: client,
    getWindowId: () => 1,
    getTabId: () => 10,
    refreshPack: async () => ({ title: "Current Article", url: "https://user-current.example/article", text: "Current body" }),
    capture: async () => "",
    setImage: () => {},
    onTabsMutated: async () => {},
    settings,
  });
  const byName = new Map(tools.map((t) => [t.name, t]));
  assert.equal(env.windows.size, 1, "no window created before first search/open");

  // 3. web_search + open_tab create ONE isolated research window, leaving user window untouched.
  const searchOut = JSON.parse(await byName.get("web_search").execute({ text: "agent frameworks 2026" }));
  const openOut = JSON.parse(await byName.get("open_tab").execute({ url: "https://framework-a.example/docs", taskGroup: true }));
  assert.equal(env.windows.size, 2);
  assert.equal(searchOut.researchWindowId, openOut.researchWindowId);
  assert.notEqual(searchOut.researchWindowId, 1);
  assert.equal(env.groupCalls.length, 0, "research tabs must never enter Chrome tabGroups");
  assert.equal([...env.tabs.values()].filter((t) => t.windowId === 1).length, 1, "user window stays clean");

  // 4. list_tabs marks research tabs and keeps user tab visible; switch_tab works inside research window.
  const listed = JSON.parse(await byName.get("list_tabs").execute({}));
  assert.ok(listed.tabs.some((t) => t.id === openOut.opened.id && t.research === true));
  await byName.get("switch_tab").execute({ tabId: searchOut.tabId });
  assert.equal(client.getActiveTabId(), searchOut.tabId);

  // 5. HITL trust check: closing owned research tab is allowed in balanced & strict; user tab still requires confirm.
  const ownedArgs = { tabId: openOut.opened.id };
  const ownedDecisionBalanced = checkHitlRequirement({
    toolName: "close_tab",
    args: ownedArgs,
    hitlMode: "balanced",
    userUrl: "https://user-current.example/article",
    ownedResearchTab: client.isOwnedTab(ownedArgs.tabId),
  });
  assert.equal(ownedDecisionBalanced.decision, "allow");
  assert.equal(ownedDecisionBalanced.why, "owned_research_tab");

  const ownedDecisionStrict = checkHitlRequirement({
    toolName: "close_tab",
    args: ownedArgs,
    hitlMode: "strict",
    userUrl: "https://user-current.example/article",
    ownedResearchTab: client.isOwnedTab(ownedArgs.tabId),
  });
  assert.equal(ownedDecisionStrict.decision, "allow");

  // Spoofed args.ownedResearchTab on user tab #10 is completely ignored.
  const userTabDecision = checkHitlRequirement({
    toolName: "close_tab",
    args: { tabId: 10, ownedResearchTab: true },
    hitlMode: "balanced",
    userUrl: "https://user-current.example/article",
    ownedResearchTab: client.isOwnedTab(10),
  });
  assert.equal(userTabDecision.decision, "confirm");

  // Actually close the owned research tab mid-run.
  const closeMsg = await byName.get("close_tab").execute(ownedArgs);
  assert.match(closeMsg, /已关闭研究标签/);
  assert.ok(!env.tabs.has(openOut.opened.id));

  // 6. Detach race safety: if approved research tab is detached before execute, close_tab MUST throw and NOT fall back to tabs.remove.
  const open2 = JSON.parse(await byName.get("open_tab").execute({ url: "https://framework-b.example/" }));
  const raceArgs = { tabId: open2.opened.id };
  const raceDec = checkHitlRequirement({
    toolName: "close_tab",
    args: raceArgs,
    hitlMode: "balanced",
    ownedResearchTab: client.isOwnedTab(raceArgs.tabId),
  });
  assert.equal(raceDec.decision, "allow");
  await manager.handleTabDetached(open2.opened.id);
  env.tabs.get(open2.opened.id).windowId = 1;
  await assert.rejects(() => byName.get("close_tab").execute(raceArgs), /已不属于当前任务/);
  assert.ok(env.tabs.has(open2.opened.id), "detached tab must stay open");

  // 7. Dispose on task completion closes remaining owned research tab & window, leaving user window intact.
  const clean = await client.dispose({ reason: "stop" });
  assert.equal(clean.cleaned, true);
  assert.equal(clean.windowClosed, true);
  assert.ok(!env.windows.has(searchOut.researchWindowId));
  assert.ok(env.windows.has(1));
  assert.ok(env.tabs.has(10));
});

test("keep wording routes to isolated research window and preserves window after dispose", async () => {
  const env = installIntegrationChrome();
  const intent = classifyResearchIntent("帮我调研一下向量数据库，网页留着别关", { settings: defaultSettings() });
  assert.equal(intent.mode, RESEARCH_MODES.KEEP);

  const manager = createResearchWindowManager({ chromeApi: env.chrome, cdp: { async detach() {} } });
  const client = createResearchRunClient({ leaseId: "rw-keep-e2e", ownerWindowId: 1, mode: intent.mode, manager, locks: navigator.locks });
  const o = await client.openTab({ url: "https://qdrant.example/" });
  const res = await client.dispose({ reason: "stop" });

  assert.equal(res.kept, true);
  assert.equal(res.cleaned, false);
  assert.ok(env.windows.has(o.windowId));
  assert.ok(env.tabs.has(o.tab.id));
});

test("run_parallel_tasks registers ephemeral windows and cleans them on finish without triggering false cancel", async () => {
  const env = installIntegrationChrome();
  const researchSvc = installResearchWindowService({ chromeApi: env.chrome, locks: navigator.locks, cdp: { async detach() {} } });
  await researchSvc.reconciled;

  const jobs = [];
  const cancelled = [];
  const fakeDelegateManager = {
    async list() { return jobs; },
    runningCount: () => jobs.filter((j) => j.status === "running").length,
    async start(args) {
      const job = { ...args, id: `job-${jobs.length + 1}`, createdAt: Date.now(), status: "running" };
      jobs.push(job);
      await env.chrome.storage.session.set({ [DELEGATE_STORAGE_KEY]: jobs.map((j) => ({ ...j })) });
      return job;
    },
    async cancel(id) {
      cancelled.push(id);
      const job = jobs.find((j) => j.id === id);
      if (job) job.status = "cancelled";
    },
  };
  installWindowMail(fakeDelegateManager, researchSvc, { minWindowGapMs: 0 });

  const mailTools = windowMailTools(1, () => ({ actions: ["parallel", "navigate"], urls: [], origins: [] }), "msg-1", {
    getParallelPolicy: () => ({ ephemeral: true, parentLeaseId: "rw-parent" }),
  });
  const parallelTool = mailTools.find((t) => t.name === "run_parallel_tasks");

  // Run parallel batch in background, then simulate tasks finishing & cleaning up their windows.
  const pendingBatch = parallelTool.execute({ tasks: ["调研方案 A", "调研方案 B"] }, { callId: "c1" });
  // Wait microtasks for both auto_task deliveries to register.
  for (let i = 0; i < 20 && jobs.length < 2; i += 1) {
    await new Promise((r) => setTimeout(r, 5));
  }
  assert.equal(jobs.length, 2);
  assert.equal(jobs.every((j) => j.ephemeral === true), true);

  const lease1 = await researchSvc.getLeaseByTaskId(jobs[0].id);
  const lease2 = await researchSvc.getLeaseByTaskId(jobs[1].id);
  assert.ok(lease1 && lease2, "both parallel auto_task windows must be registered");
  assert.ok(env.windows.has(lease1.windowId) && env.windows.has(lease2.windowId));

  // Complete both tasks and run host cleanup before settling receipts.
  for (const job of jobs) {
    await researchSvc.cleanupTaskWindow(job.id, { reason: "delegate_finish" });
    job.status = "done";
    job.answer = `完成 ${job.prompt}`;
  }
  await env.chrome.storage.session.set({ [DELEGATE_STORAGE_KEY]: jobs.map((j) => ({ ...j })) });

  const results = JSON.parse(await pendingBatch);
  assert.equal(results.length, 2);
  assert.equal(results.every((r) => r.status === "done"), true);
  assert.deepEqual(cancelled, [], "host cleanup must NOT trigger windows.onRemoved false cancellation");
  assert.ok(!env.windows.has(lease1.windowId) && !env.windows.has(lease2.windowId), "both parallel windows auto-closed");
  assert.ok(env.windows.has(1), "user window remains open");
});

test("settings defaults/normalization and liveLines researchBadge work together", () => {
  const defaults = defaultSettings();
  assert.equal(defaults.researchWindowEnabled, true);
  assert.equal(defaults.researchWindowCleanup, "auto");

  assert.equal(normalizeSettings({ researchWindowEnabled: false }).researchWindowEnabled, false);
  assert.equal(normalizeSettings({ researchWindowCleanup: "keep" }).researchWindowCleanup, "keep");
  assert.equal(normalizeSettings({ researchWindowCleanup: "invalid" }).researchWindowCleanup, "auto");

  const activeBadge = liveLines({
    phase: "tool",
    toolName: "extract_page",
    elapsedMs: 1200,
    tokens: 50,
    research: { active: true, mode: "ephemeral", openTabs: 3 },
  });
  assert.match(activeBadge.researchBadge, /独立研究窗口/);
  assert.match(activeBadge.researchBadge, /3 页/);
  assert.match(activeBadge.researchBadge, /自动清理/);

  const keepBadge = liveLines({
    phase: "writing",
    elapsedMs: 1200,
    tokens: 50,
    research: { active: true, mode: "keep", openTabs: 2 },
  });
  assert.match(keepBadge.researchBadge, /保留/);

  const normalBadge = liveLines({ phase: "waiting", elapsedMs: 100, tokens: 0, research: null });
  assert.equal(normalBadge.researchBadge, "");
});

test("extract_pages without tabIds includes owned research tabs and skips foreign ones", async () => {
  const env = installIntegrationChrome();
  const manager = createResearchWindowManager({ chromeApi: env.chrome, cdp: { async detach() {} } });
  const client = createResearchRunClient({
    leaseId: "rw-extract",
    ownerWindowId: 1,
    mode: "ephemeral",
    manager,
    locks: navigator.locks,
  });
  const opened = await client.openTab({ url: "https://owned.example/doc" });
  const foreign = await env.chrome.tabs.create({ windowId: opened.windowId, url: "https://foreign.example/x", active: false });
  const tools = createAgentTools({
    researchWindow: client,
    getWindowId: () => 1,
    getTabId: () => 10,
    refreshPack: async () => ({ title: "Current", url: "https://user-current.example/article", text: "owner body" }),
    settings: defaultSettings(),
  });
  const byName = new Map(tools.map((t) => [t.name, t]));
  const listed = JSON.parse(await byName.get("list_tabs").execute({}));
  const listedIds = listed.tabs.map((t) => t.id);
  assert.ok(listedIds.includes(opened.tab.id));
  assert.ok(!listedIds.includes(foreign.id));
  assert.equal(listed.tabs.find((t) => t.id === opened.tab.id).research, true);

  const pages = JSON.parse(await byName.get("extract_pages").execute({}));
  const pageIds = pages.pages.map((p) => p.tabId);
  assert.ok(pageIds.includes(10), JSON.stringify(pageIds));
  assert.ok(pageIds.includes(opened.tab.id), JSON.stringify(pageIds));
  assert.ok(!pageIds.includes(foreign.id), JSON.stringify(pageIds));
  assert.match(pages.pages.find((p) => p.tabId === opened.tab.id).text, /owned\.example/);
});

test("open_tab falls back only when the side panel window is unbound", async () => {
  const env = installIntegrationChrome();
  const settings = defaultSettings();
  function clientFor(code) {
    return createResearchRunClient({
      leaseId: `rw-${code}`,
      ownerWindowId: 1,
      mode: "ephemeral",
      locks: navigator.locks,
      sendMessage: async () => ({
        ok: false,
        error: code === "PANEL_WINDOW_UNBOUND"
          ? "侧栏窗口绑定不可用，无法确认研究会话所属窗口。"
          : "无权访问其他窗口的研究会话。",
        errorCode: code,
      }),
    });
  }
  const unboundTools = createAgentTools({
    researchWindow: clientFor("PANEL_WINDOW_UNBOUND"),
    getWindowId: () => 1,
    getTabId: () => 10,
    settings,
  });
  const before = new Set(env.tabs.keys());
  const opened = JSON.parse(await unboundTools.find((t) => t.name === "open_tab").execute({
    url: "https://fallback.example/a",
    active: false,
  }));
  const created = [...env.tabs.values()].filter((t) => !before.has(t.id));
  assert.equal(env.windows.size, 1);
  assert.equal(created.length, 1);
  assert.equal(created[0].windowId, 1);
  assert.equal(created[0].active, false);
  assert.equal(opened.opened.id, created[0].id);
  assert.equal(opened.researchWindowId, undefined);

  const scopeTools = createAgentTools({
    researchWindow: clientFor("WINDOW_SCOPE"),
    getWindowId: () => 1,
    getTabId: () => 10,
    settings,
  });
  const tabCount = env.tabs.size;
  let thrown = null;
  try {
    await scopeTools.find((t) => t.name === "open_tab").execute({ url: "https://denied.example/a" });
  } catch (err) {
    thrown = err;
  }
  assert.equal(thrown?.code, "WINDOW_SCOPE");
  assert.match(thrown?.message || "", /无权访问/);
  assert.equal(env.tabs.size, tabCount);
  assert.equal(env.windows.size, 1);
});

test("navigate_tab does not mark an existing tab as task-owned", async () => {
  const env = installIntegrationChrome();
  const tracked = [];
  const manager = createResearchWindowManager({ chromeApi: env.chrome, cdp: { async detach() {} } });
  const client = createResearchRunClient({
    leaseId: "rw-nav",
    ownerWindowId: 1,
    mode: "ephemeral",
    manager,
    locks: navigator.locks,
  });
  const opened = await client.openTab({ url: "https://owned.example/a" });
  const tools = createAgentTools({
    researchWindow: client,
    getWindowId: () => 1,
    getTabId: () => 10,
    refreshPack: async () => ({ title: "Current", url: "https://user-current.example/article", text: "body" }),
    onOwnedTabCreated: (id) => { tracked.push(id); },
    settings: defaultSettings(),
  });
  const nav = tools.find((t) => t.name === "navigate_tab");
  await nav.execute({ tabId: 10, url: "https://owner.example/next" });
  assert.deepEqual(tracked, [], "a user-dragged tab in the task window is not auto-closed");
  await nav.execute({ tabId: opened.tab.id, url: "https://owned.example/b" });
  assert.deepEqual(tracked, [], "navigating an existing research tab does not call onOwnedTabCreated");
});
