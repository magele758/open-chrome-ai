import assert from "node:assert/strict";
import "./fixtures/web-locks.mjs";
import {
  buildFullTabUrl,
  FOCUS_SESSION_MSG,
  FULLTAB_HANDOFF_KEY,
  isExtensionPanelSender,
  isExtensionPanelUrl,
  openOrFocusFullTab,
  resolvePanelSenderWindowId,
} from "../lib/panel-sender.js";
import { installWindowMail, readWindowMail, sendWindowMail } from "../lib/window-mail.js";
import {
  installResearchWindowService,
  RESEARCH_WINDOW_MSG_PREFIX,
} from "../lib/agent/research-window-sw.js";
import { createResearchRunClient } from "../lib/agent/research-window.js";
import { windowMailTools } from "../sidepanel/window-mail.js";
import { createSurfaceCoordinator, SURFACE_REGISTRY_KEY } from "../sidepanel/surface-mode.js";

const EXT_ID = "ext-1";
const PANEL_URL = `chrome-extension://${EXT_ID}/sidepanel/index.html`;
const FULL_TAB_URL = `${PANEL_URL}?mode=tab`;
const SIDE_SENDER = { id: EXT_ID, url: PANEL_URL, documentId: "doc-side" };
const TAB_SENDER = {
  id: EXT_ID,
  url: FULL_TAB_URL,
  documentId: "doc-tab",
  tab: { id: 9, windowId: 2, url: FULL_TAB_URL },
};
const TAB_CONTEXT = {
  documentId: TAB_SENDER.documentId,
  contextType: "TAB",
  documentUrl: FULL_TAB_URL,
  windowId: 2,
};

function chromeFixture(contexts = []) {
  const lookups = [];
  const listeners = [];
  const api = {
    runtime: {
      id: EXT_ID,
      getURL: path => `chrome-extension://${EXT_ID}/${path}`,
      async getContexts(query) {
        lookups.push(query);
        return contexts;
      },
      onMessage: { addListener: listener => listeners.push(listener) },
    },
  };
  function dispatch(message, sender) {
    return new Promise(resolve => {
      assert.equal(listeners.length, 1, "expected one installed runtime listener");
      const handled = listeners[0](message, sender, resolve);
      assert.equal(handled, true, "runtime listener must keep the response channel open");
    });
  }
  return { api, lookups, dispatch };
}

function launchFixture(initialTabs = []) {
  const { api } = chromeFixture();
  const tabs = [...initialTabs];
  const calls = [];
  const handoffs = [];
  const messages = [];
  api.tabs = {
    async query(query) {
      calls.push(["query", query]);
      return [...tabs];
    },
    async create(options) {
      calls.push(["create", options]);
      await new Promise(resolve => setImmediate(resolve));
      const tab = { id: 50 + tabs.length, windowId: 2, ...options };
      tabs.push(tab);
      return tab;
    },
    async update(id, options) {
      calls.push(["activate", id, options]);
    },
  };
  api.windows = {
    async update(id, options) {
      calls.push(["focus", id, options]);
    },
  };
  api.storage = {
    session: {
      async set(values) {
        calls.push(["handoff"]);
        handoffs.push(structuredClone(values));
      },
    },
  };
  api.runtime.sendMessage = async message => {
    calls.push(["message"]);
    messages.push(message);
  };
  return { api, calls, handoffs, messages };
}

const tests = [];
function test(name, run) {
  tests.push({ name, run });
}

test("panel URL accepts query and fragment and requires the extension and exact path", () => {
  const { api } = chromeFixture();
  for (const url of [PANEL_URL, `${FULL_TAB_URL}&session=s1`, `${PANEL_URL}#anchor`]) {
    assert.equal(isExtensionPanelUrl(url, api), true, url);
  }
  for (const url of [
    "chrome-extension://ext-2/sidepanel/index.html",
    "chrome-extension://ext-1/sidepanel/other.html",
    "chrome-extension://ext-1/audiobook-connect.html",
    "https://ext-1/sidepanel/index.html",
    "not a URL",
  ]) {
    assert.equal(isExtensionPanelUrl(url, api), false, url);
  }
});

test("sender accepts both panel surfaces and rejects missing or foreign tab URLs", () => {
  const { api } = chromeFixture();
  assert.equal(isExtensionPanelSender(SIDE_SENDER, api), true);
  assert.equal(isExtensionPanelSender(TAB_SENDER, api), true);
  for (const sender of [
    { ...TAB_SENDER, tab: { id: 7 } },
    { ...TAB_SENDER, tab: { id: 7, url: "https://evil.example/" } },
    { ...TAB_SENDER, id: "ext-2" },
    { ...TAB_SENDER, url: "https://evil.example/" },
  ]) {
    assert.equal(isExtensionPanelSender(sender, api), false, JSON.stringify(sender));
  }
});

test("window resolution queries SIDE_PANEL or TAB for the sender's own document", async () => {
  const { api, lookups } = chromeFixture([
    { ...TAB_CONTEXT },
    {
      documentId: SIDE_SENDER.documentId,
      contextType: "SIDE_PANEL",
      documentUrl: PANEL_URL,
      windowId: 3,
    },
  ]);
  assert.equal(await resolvePanelSenderWindowId(SIDE_SENDER, api), 3);
  assert.equal(await resolvePanelSenderWindowId(TAB_SENDER, api), 2);
  assert.deepEqual(lookups, [
    { contextTypes: ["SIDE_PANEL"], documentIds: ["doc-side"] },
    { contextTypes: ["TAB"], documentIds: ["doc-tab"] },
  ]);
});

test("window resolution fails closed for contradictory or unbound contexts", async () => {
  for (const [reason, row] of [
    ["wrong browser window", { windowId: 3 }],
    ["wrong context type", { contextType: "SIDE_PANEL" }],
    ["wrong document URL", { documentUrl: "chrome-extension://ext-1/sidepanel/other.html" }],
    ["wrong document ID", { documentId: "doc-other" }],
    ["no associated window", { windowId: -1 }],
  ]) {
    const { api } = chromeFixture([{ ...TAB_CONTEXT, ...row }]);
    assert.equal(await resolvePanelSenderWindowId(TAB_SENDER, api), null, reason);
  }
  const { api, lookups } = chromeFixture([TAB_CONTEXT]);
  assert.equal(await resolvePanelSenderWindowId({ ...TAB_SENDER, documentId: undefined }, api), null);
  assert.equal(await resolvePanelSenderWindowId({ ...TAB_SENDER, tab: { id: 7 } }, api), null);
  assert.deepEqual(lookups, [], "unauthenticated senders must be rejected before lookup");
});

test("fresh launch creates an active tab with encoded session and source IDs", async () => {
  const { api, calls } = launchFixture([
    { id: 7, windowId: 2, url: "https://example.org/" },
    { id: 8, windowId: 2, url: "chrome-extension://ext-2/sidepanel/index.html?mode=tab" },
  ]);
  const args = { sessionId: "s &/一", sourceWindowId: 2, sourceTabId: 99 };
  const url = buildFullTabUrl(args, api);
  assert.equal(new URL(url).pathname, "/sidepanel/index.html");
  assert.equal(new URL(url).host, EXT_ID);
  assert.deepEqual(Object.fromEntries(new URL(url).searchParams), {
    mode: "tab",
    session: args.sessionId,
    sourceWindowId: "2",
    sourceTabId: "99",
  });
  assert.equal(buildFullTabUrl({}, api), FULL_TAB_URL);

  const result = await openOrFocusFullTab(args, api);
  assert.equal(result.reused, false);
  assert.equal(result.tab.url, url);
  assert.deepEqual(calls, [
    ["query", {}],
    ["create", { url, active: true }],
    ["focus", result.tab.windowId, { focused: true }],
  ]);
});

test("reuse focuses the source window tab and writes the handoff before notifying it", async () => {
  const existing = { id: 9, windowId: 2, url: FULL_TAB_URL };
  const { api, calls, handoffs, messages } = launchFixture([
    { id: 4, windowId: 1, url: FULL_TAB_URL, incognito: false },
    existing,
  ]);
  const args = { sessionId: "s1", sourceWindowId: 2, sourceTabId: 99 };
  const before = Date.now();
  assert.deepEqual(await openOrFocusFullTab(args, api), { tab: existing, reused: true });
  const after = Date.now();
  assert.deepEqual(calls, [
    ["query", {}],
    ["focus", 2, { focused: true }],
    ["activate", 9, { active: true }],
    ["handoff"],
    ["message"],
  ]);
  assert.equal(handoffs.length, 1);
  const { createdAt, ...handoff } = handoffs[0][FULLTAB_HANDOFF_KEY];
  assert.ok(Number.isInteger(createdAt) && createdAt >= before && createdAt <= after);
  assert.deepEqual(handoff, { ...args, targetTabId: 9 });
  assert.deepEqual(messages, [{ type: FOCUS_SESSION_MSG, ...args, tabId: 9 }]);
});

test("concurrent opens launch once, while newTab creates an independent tab", async () => {
  const { api, calls } = launchFixture();
  const [first, second] = await Promise.all([
    openOrFocusFullTab({ sessionId: "s1", sourceWindowId: 2 }, api),
    openOrFocusFullTab({ sessionId: "s2", sourceWindowId: 2 }, api),
  ]);
  assert.equal(first.reused, false);
  assert.equal(second.reused, true);
  assert.equal(second.tab.id, first.tab.id);
  assert.equal(calls.filter(([action]) => action === "create").length, 1);

  const forced = await openOrFocusFullTab({ newTab: true, sourceWindowId: 2 }, api);
  assert.equal(forced.reused, false);
  assert.notEqual(forced.tab.id, first.tab.id);
  assert.equal(calls.filter(([action]) => action === "create").length, 2);
});

test("window mail delivers and stores messages from a bound standalone tab only", async () => {
  const { api, dispatch } = chromeFixture([TAB_CONTEXT]);
  const stored = {};
  let sender = TAB_SENDER;
  api.runtime.sendMessage = message => dispatch(message, sender);
  api.windows = {
    async getAll() {
      return [{ id: 2, incognito: false }, { id: 3, incognito: false }];
    },
    onRemoved: { addListener() {} },
  };
  api.storage = {
    session: {
      async get(keys) {
        return Object.fromEntries(keys.map(key => [key, structuredClone(stored[key])]));
      },
      async set(values) {
        Object.assign(stored, structuredClone(values));
      },
    },
  };
  const previousChrome = globalThis.chrome;
  globalThis.chrome = api;
  try {
    installWindowMail({});
    const entry = await sendWindowMail(2, 3, "message", "hello from standalone tab");
    assert.equal(entry.from, 2);
    assert.equal(entry.to, 3);
    assert.equal(entry.text, "hello from standalone tab");
    await assert.rejects(sendWindowMail(3, 2, "message", "wrong source window"), /窗口不匹配/);

    sender = { ...TAB_SENDER, tab: { id: 7 } };
    await assert.rejects(sendWindowMail(2, 3, "message", "unauthorized sender"), /仅侧栏或独立标签页/);
    assert.deepEqual(await readWindowMail(2), [entry]);
    assert.deepEqual(await readWindowMail(3), [entry]);
  } finally {
    globalThis.chrome = previousChrome;
  }
});

test("research-window RPC authorizes the standalone tab against its bound window", async () => {
  const { api, dispatch } = chromeFixture([TAB_CONTEXT]);
  const ownedLease = { leaseId: "rw-1", ownerWindowId: 2 };
  const foreignLease = { leaseId: "rw-2", ownerWindowId: 3 };
  const service = installResearchWindowService({
    chromeApi: api,
    manager: {
      async reconcile() {},
      async getLease(id) {
        return [ownedLease, foreignLease].find(lease => lease.leaseId === id);
      },
    },
  });
  await service.reconciled;
  const message = { type: `${RESEARCH_WINDOW_MSG_PREFIX}status`, ownerWindowId: 2, leaseId: "rw-1" };
  assert.deepEqual(await dispatch(message, TAB_SENDER), { ok: true, lease: ownedLease });

  const wrongOwner = await dispatch({ ...message, ownerWindowId: 3 }, TAB_SENDER);
  const foreign = await dispatch({ ...message, leaseId: "rw-2" }, TAB_SENDER);
  for (const denied of [wrongOwner, foreign]) {
    assert.equal(denied.ok, false);
    assert.match(denied.error, /无权访问/);
    assert.equal(denied.lease, undefined);
  }
  const forged = await dispatch(message, { ...TAB_SENDER, tab: { id: 7 } });
  assert.equal(forged.ok, false);
  assert.match(forged.error, /仅侧栏或独立标签页/);
});

test("full-tab moved to another window rebinds its own lease by documentId while rejecting foreign documents", async () => {
  const movedTabSender = {
    ...TAB_SENDER,
    tab: { ...TAB_SENDER.tab, windowId: 5 },
  };
  const movedTabContext = { ...TAB_CONTEXT, windowId: 5 };
  const foreignDocSender = {
    ...TAB_SENDER,
    documentId: "doc-foreign",
    tab: { ...TAB_SENDER.tab, windowId: 5 },
  };
  const foreignDocContext = { ...TAB_CONTEXT, documentId: "doc-foreign", windowId: 5 };
  const { api, dispatch } = chromeFixture([movedTabContext, foreignDocContext]);
  const lease = { leaseId: "rw-moved", ownerWindowId: 2, ownerDocumentId: TAB_SENDER.documentId };
  let reboundTo = null;
  const service = installResearchWindowService({
    chromeApi: api,
    manager: {
      async reconcile() {},
      async getLease(id) { return id === lease.leaseId ? lease : null; },
      async rebindOwnerWindow(id, winId) {
        if (id !== lease.leaseId) return false;
        lease.ownerWindowId = winId;
        reboundTo = winId;
        return true;
      },
      async openTab(params) { return { windowId: 99, tabId: 101, params }; },
    },
  });
  await service.reconciled;

  // Foreign document in window 5 must still be denied.
  const denied = await dispatch({
    type: `${RESEARCH_WINDOW_MSG_PREFIX}openTab`,
    ownerWindowId: 5,
    leaseId: lease.leaseId,
    url: "https://example.com/",
  }, foreignDocSender);
  assert.equal(denied.ok, false);
  assert.match(denied.error, /无权访问/);
  assert.equal(reboundTo, null);

  // Same full-tab document moved to window 5 rebinds cleanly and succeeds.
  const allowed = await dispatch({
    type: `${RESEARCH_WINDOW_MSG_PREFIX}openTab`,
    ownerWindowId: 5,
    leaseId: lease.leaseId,
    url: "https://example.com/",
  }, movedTabSender);
  assert.equal(allowed.ok, true);
  assert.equal(reboundTo, 5);
  assert.equal(lease.ownerWindowId, 5);
  assert.equal(allowed.params.ownerDocumentId, TAB_SENDER.documentId);
});

test("research client, windowMailTools, and surface coordinator follow live windowId changes", async () => {
  let liveWindowId = 2;
  const sent = [];
  const client = createResearchRunClient({
    leaseId: "rw-live",
    ownerWindowId: 2,
    getOwnerWindowId: async () => liveWindowId,
    sendMessage: async (msg) => {
      sent.push(msg);
      return { ok: true, windowId: 99, tabId: 100 + sent.length };
    },
    locks: null,
  });
  await client.openTab({ url: "https://a.example/" });
  liveWindowId = 7;
  await client.openTab({ url: "https://b.example/" });
  assert.deepEqual(sent.map(m => m.ownerWindowId), [2, 7]);

  // windowMailTools accepts a live getter for `from`.
  const mailSent = [];
  const prevChrome = globalThis.chrome;
  globalThis.chrome = {
    runtime: {
      async sendMessage(msg) {
        mailSent.push(msg);
        return { ok: true, entry: { id: "m1", from: msg.from, to: msg.to, text: msg.text } };
      },
    },
  };
  try {
    const tools = windowMailTools(() => liveWindowId, () => ({}), "msg-1");
    const sendTool = tools.find(t => t.name === "send_window_message");
    await sendTool.execute({ windowId: 3, text: "hi" }, { callId: "c1" });
    liveWindowId = 9;
    await sendTool.execute({ windowId: 3, text: "hi2" }, { callId: "c2" });
    assert.deepEqual(mailSent.map(m => m.from), [7, 9]);
  } finally {
    globalThis.chrome = prevChrome;
  }

  // Surface coordinator updates registry windowId when full-tab moves.
  const store = {};
  const coord = createSurfaceCoordinator({
    mode: "tab",
    windowId: 2,
    tabId: 9,
    instanceId: "inst-1",
    storage: {
      session: {
        async get(k) { return { [k]: store[k] }; },
        async set(v) { Object.assign(store, v); },
      },
    },
  });
  await coord.register("sess-1");
  assert.equal(store[SURFACE_REGISTRY_KEY][0].windowId, 2);
  await coord.updateWindowId(7);
  assert.equal(store[SURFACE_REGISTRY_KEY][0].windowId, 7);
  await coord.dispose();
});

let failed = 0;
for (const { name, run } of tests) {
  let timer;
  try {
    const timeout = new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error(`timeout: ${name}`)), 4000);
    });
    await Promise.race([Promise.resolve().then(run), timeout]);
    console.log(`ok  ${name}`);
  } catch (error) {
    failed += 1;
    console.error(`FAIL ${name}`, error);
  } finally {
    clearTimeout(timer);
  }
}
console.log(`\n${tests.length - failed} passed, ${failed} failed`);
if (failed) process.exit(1);
