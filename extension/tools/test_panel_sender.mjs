import assert from "node:assert/strict";
import "./fixtures/web-locks.mjs";
import {
  buildFullTabUrl,
  FOCUS_SESSION_MSG,
  FULLTAB_HANDOFF_KEY,
  inspectPanelSenderWindow,
  isExtensionPanelSender,
  isExtensionPanelUrl,
  openOrFocusFullTab,
  resolvePanelSenderWindowId,
  WHOAMI_WINDOW_MSG,
} from "../lib/panel-sender.js";
import {
  createPanelBridgeServer,
  installPanelBridgeServer,
  PANEL_BRIDGE_PORT,
  resetPanelBridgeClient,
  sendPanelBridgeRpc,
} from "../lib/panel-port.js";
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

const PANEL_ORIGIN = `chrome-extension://${EXT_ID}`;
const CHROME158_SENDER = { id: EXT_ID, url: PANEL_URL, origin: PANEL_ORIGIN };
const CHROME158_CONTEXT = {
  contextId: "side-context",
  documentId: SIDE_SENDER.documentId,
  contextType: "SIDE_PANEL",
  documentUrl: PANEL_URL,
  documentOrigin: PANEL_ORIGIN,
  frameId: 0,
  tabId: -1,
  windowId: -1,
  incognito: false,
};

test("inspect distinguishes Chrome 158 fallback from an exact direct binding", async () => {
  const { api, lookups } = chromeFixture([CHROME158_CONTEXT]);
  const sender = { ...CHROME158_SENDER, url: `${PANEL_URL}#active` };
  assert.equal(await resolvePanelSenderWindowId(sender, api), null);
  assert.deepEqual(lookups, []);
  const missing = await inspectPanelSenderWindow(sender, api);
  assert.deepEqual(missing, {
    windowId: null,
    reason: "sender_document_id_missing",
    expectedType: "SIDE_PANEL",
    hasTab: false,
    hasDocumentId: false,
    hasFrameId: false,
    rowCount: 1,
    contextWindowId: -1,
    compatibleForPort: true,
    matchingContexts: [{ windowId: -1, incognito: false, documentId: "doc-side" }],
  });
  assert.deepEqual(lookups, [{ contextTypes: ["SIDE_PANEL"] }]);

  const exactSender = { ...sender, documentId: SIDE_SENDER.documentId, frameId: 0 };
  assert.equal(await resolvePanelSenderWindowId(exactSender, api), null);
  assert.deepEqual(await inspectPanelSenderWindow(exactSender, api), {
    ...missing,
    reason: "window_id_none",
    hasDocumentId: true,
    hasFrameId: true,
    contextWindowId: -1,
  });

  const direct = chromeFixture([{ ...CHROME158_CONTEXT, documentUrl: `${PANEL_URL}?ready=1`, windowId: 7 }]);
  const directContexts = [{ windowId: 7, incognito: false, documentId: "doc-side" }];
  assert.deepEqual(await inspectPanelSenderWindow(sender, direct.api), {
    ...missing,
    contextWindowId: 7,
    matchingContexts: directContexts,
  });
  assert.deepEqual(await inspectPanelSenderWindow(exactSender, direct.api), {
    ...missing,
    windowId: 7,
    reason: "ok",
    hasDocumentId: true,
    hasFrameId: true,
    contextWindowId: 7,
    matchingContexts: directContexts,
  });
});

test("inspect fails closed for contradictory senders, inconsistent contexts, and lookup failures", async () => {
  for (const sender of [
    { ...CHROME158_SENDER, origin: "chrome-extension://foreign-extension" },
    { ...CHROME158_SENDER, origin: "null" },
    { ...CHROME158_SENDER, url: `${PANEL_ORIGIN}/sidepanel/other.html` },
    { ...CHROME158_SENDER, frameId: 1 },
  ]) {
    const { api, lookups } = chromeFixture([CHROME158_CONTEXT]);
    const result = await inspectPanelSenderWindow(sender, api);
    assert.equal(result.reason, "invalid_sender");
    assert.equal(result.windowId, null);
    assert.equal(result.compatibleForPort, false);
    assert.deepEqual(lookups, []);
  }

  const sender = { ...CHROME158_SENDER, documentId: SIDE_SENDER.documentId };
  for (const [rows, reason] of [
    [[], "lookup_empty"],
    [null, "invalid_context_shape"],
    [{ 0: CHROME158_CONTEXT, length: 1 }, "invalid_context_shape"],
    [[null, CHROME158_CONTEXT], "invalid_context_shape"],
    [[{ ...CHROME158_CONTEXT, documentUrl: undefined }], "invalid_context_shape"],
    [[{ ...CHROME158_CONTEXT, windowId: "7" }], "invalid_context_shape"],
    [[{ ...CHROME158_CONTEXT, documentId: "other-document" }], "context_mismatch"],
    [[{ ...CHROME158_CONTEXT, contextType: "TAB" }], "context_mismatch"],
    [[{ ...CHROME158_CONTEXT, documentUrl: `${PANEL_ORIGIN}/sidepanel/other.html` }], "context_mismatch"],
    [[{ ...CHROME158_CONTEXT, documentOrigin: "https://foreign.example/" }], "context_mismatch"],
  ]) {
    const result = await inspectPanelSenderWindow(sender, chromeFixture(rows).api);
    assert.equal(result.reason, reason, JSON.stringify(rows));
    assert.equal(result.windowId, null);
    assert.equal(result.compatibleForPort, false);
  }

  const { api } = chromeFixture();
  api.runtime.getContexts = async () => { throw new Error("Context service unavailable"); };
  const result = await inspectPanelSenderWindow(sender, api);
  assert.equal(result.reason, "lookup_error");
  assert.equal(result.windowId, null);
  assert.equal(result.compatibleForPort, false);
});

function bridgeEvent() {
  const listeners = new Set();
  return {
    addListener(listener) { listeners.add(listener); },
    removeListener(listener) { listeners.delete(listener); },
    emit(...args) { for (const listener of [...listeners]) listener(...args); },
  };
}

function nextBridgeEvent(event, matches = () => true) {
  return new Promise(resolve => {
    function receive(value) {
      if (!matches(value)) return;
      event.removeListener(receive);
      resolve(value);
    }
    event.addListener(receive);
  });
}

function bridgeFixture(contexts = [CHROME158_CONTEXT]) {
  const { api, lookups } = chromeFixture(contexts);
  const windows = new Map([
    [3, { id: 3, incognito: false }],
    [7, { id: 7, incognito: false }],
    [9, { id: 9, incognito: true }],
  ]);
  const windowChecks = [];
  const currentReads = [];
  const connections = [];
  api.runtime.onConnect = bridgeEvent();
  api.windows = {
    onRemoved: bridgeEvent(),
    async get(id) {
      windowChecks.push(id);
      if (!windows.has(id)) throw new Error("Unknown window");
      return windows.get(id);
    },
  };

  function connect(sender = CHROME158_SENDER, name = PANEL_BRIDGE_PORT) {
    let disconnected = false;
    const messages = [];
    const listenerPair = [bridgeEvent(), bridgeEvent()];
    const disconnectPair = [bridgeEvent(), bridgeEvent()];
    const ports = listenerPair.map((onMessage, index) => ({
      name,
      onMessage,
      onDisconnect: disconnectPair[index],
      postMessage(message) {
        if (disconnected) throw new Error("Attempting to use a disconnected port object");
        const delivered = structuredClone(message);
        messages.push([index, delivered]);
        queueMicrotask(() => {
          if (!disconnected) listenerPair[1 - index].emit(delivered);
        });
      },
      disconnect() {
        if (disconnected) return;
        disconnected = true;
        queueMicrotask(() => disconnectPair[1 - index].emit(ports[1 - index]));
      },
    }));
    const [clientPort, serverPort] = ports;
    serverPort.sender = structuredClone(sender);
    connections.push({ clientPort, serverPort, messages, get disconnected() { return disconnected; } });
    queueMicrotask(() => {
      if (!disconnected) api.runtime.onConnect.emit(serverPort);
    });
    return clientPort;
  }

  function client(windowId, sender = CHROME158_SENDER) {
    return {
      runtime: {
        connect: ({ name }) => connect(sender, name),
        sendMessage() { throw new Error("Side panel must use the bridge"); },
      },
      tabs: { async getCurrent() { return undefined; } },
      windows: {
        async getCurrent() {
          currentReads.push(windowId);
          return windows.get(windowId);
        },
      },
    };
  }

  function removeWindow(id) {
    windows.delete(id);
    api.windows.onRemoved.emit(id);
  }

  return { api, connect, client, connections, currentReads, lookups, removeWindow, windowChecks };
}

const WHOAMI = { type: WHOAMI_WINDOW_MSG };
const PROTECTED_RPC = { type: "pl.test.write", ownerWindowId: 99 };

function requestOnPort(port, id, payload = PROTECTED_RPC) {
  port.postMessage({ type: "pl.bridge.rpc", id, payload });
}

function proveWindow(port, challenge, windowId) {
  port.postMessage({ type: "pl.bridge.proof", challenge, windowId });
}

function nextMessage(port, type) {
  return nextBridgeEvent(port.onMessage, message => message.type === type);
}

test("Chrome 158 panels obtain Port-scoped whoami and shield registered handlers from forged window fields", async () => {
  const fixture = bridgeFixture([
    CHROME158_CONTEXT,
    { ...CHROME158_CONTEXT, contextId: "side-context-b", documentId: "doc-side-b" },
  ]);
  const server = installPanelBridgeServer({ chromeApi: fixture.api });
  const clientA = fixture.client(3);
  const clientB = fixture.client(7);
  const calls = [];
  server.registerHandler("pl.test.", (payload, authorization) => {
    calls.push({ payload, authorization });
    return { ownerWindowId: authorization.boundWindowId };
  });
  server.registerHandler(payload => payload?.type === "pl.other.read", () => ({ ok: true }));

  try {
    const [a, b] = await Promise.all([
      sendPanelBridgeRpc({ ...WHOAMI, windowId: 7 }, { chromeApi: clientA }),
      sendPanelBridgeRpc(WHOAMI, { chromeApi: clientB }),
    ]);
    assert.deepEqual(a, { ok: true, windowId: 3, via: "port_proof" });
    assert.deepEqual(b, { ok: true, windowId: 7, via: "port_proof" });
    assert.equal(server.getBindingCount(), 2);
    assert.deepEqual(fixture.lookups, [
      { contextTypes: ["SIDE_PANEL"] }, { contextTypes: ["SIDE_PANEL"] },
      { contextTypes: ["SIDE_PANEL"] }, { contextTypes: ["SIDE_PANEL"] },
    ]);
    assert.deepEqual([...fixture.currentReads].sort(), [3, 7]);
    assert.deepEqual([...fixture.windowChecks].sort(), [3, 7]);
    for (const [chromeApi, boundWindowId] of [[clientA, 3], [clientB, 7]]) {
      assert.deepEqual(await sendPanelBridgeRpc(PROTECTED_RPC, { chromeApi }), { ownerWindowId: boundWindowId });
      assert.deepEqual(calls.at(-1), {
        payload: PROTECTED_RPC,
        authorization: {
          sender: CHROME158_SENDER,
          boundWindowId,
          via: "port_proof",
          documentId: null,
          isPortBound: true,
        },
      });
    }
    assert.deepEqual(await sendPanelBridgeRpc({ type: "pl.other.read" }, { chromeApi: clientB }), { ok: true });
    assert.equal(fixture.connections.length, 2, "existing Ports serve later RPCs without reauthorization");
    fixture.removeWindow(3);
    assert.equal(server.getBindingCount(), 1);
    assert.equal(fixture.connections[0].disconnected, true);
    assert.deepEqual(await sendPanelBridgeRpc(WHOAMI, { chromeApi: clientB }), b);
  } finally {
    resetPanelBridgeClient();
    server.dispose();
  }
});

test("exact side-panel context can bind directly while the full tab and no-connect APIs use sendMessage", async () => {
  const fixture = bridgeFixture([{ ...CHROME158_CONTEXT, windowId: 7 }]);
  const server = createPanelBridgeServer({ chromeApi: fixture.api });
  try {
    const exactSender = { ...CHROME158_SENDER, documentId: SIDE_SENDER.documentId };
    const chromeApi = fixture.client(3, exactSender);
    server.registerHandler("pl.test.", (_payload, authorization) => authorization);
    assert.deepEqual(await sendPanelBridgeRpc(WHOAMI, { chromeApi }), {
      ok: true, windowId: 7, via: "direct",
    });
    assert.deepEqual(await sendPanelBridgeRpc(PROTECTED_RPC, { chromeApi }), {
      sender: exactSender,
      boundWindowId: 7,
      via: "direct",
      documentId: SIDE_SENDER.documentId,
      isPortBound: true,
    });
    assert.deepEqual(fixture.currentReads, []);
    assert.equal(fixture.connections.length, 1);

    const sent = [];
    const runtime = {
      sendMessage(payload) { sent.push(payload); return { fromLegacyChannel: true }; },
    };
    for (const directApi of [
      { runtime },
      {
        runtime: { ...runtime, connect() { assert.fail("Standalone tabs must not open a bridge Port"); } },
        tabs: { async getCurrent() { return TAB_SENDER.tab; } },
      },
    ]) {
      assert.deepEqual(await sendPanelBridgeRpc(WHOAMI, { chromeApi: directApi }), { fromLegacyChannel: true });
    }
    assert.deepEqual(sent, [WHOAMI, WHOAMI]);
  } finally {
    resetPanelBridgeClient();
    server.dispose();
  }
});

test("bridge rejects other surfaces and unauthenticated senders before issuing a challenge", async () => {
  const fixture = bridgeFixture([{ ...CHROME158_CONTEXT, windowId: 7 }]);
  const server = createPanelBridgeServer({ chromeApi: fixture.api });
  try {
    for (const sender of [
      null,
      TAB_SENDER,
      { ...CHROME158_SENDER, id: "foreign-extension" },
      { ...CHROME158_SENDER, url: "https://ordinary.example/sidepanel/index.html" },
      { ...CHROME158_SENDER, url: `${PANEL_ORIGIN}/sidepanel/other.html` },
      { ...CHROME158_SENDER, frameId: 1 },
      { ...CHROME158_SENDER, documentId: SIDE_SENDER.documentId, origin: "https://foreign.example" },
    ]) {
      const port = fixture.connect(sender);
      await nextBridgeEvent(port.onDisconnect);
      assert.deepEqual(fixture.connections.at(-1).messages, [], JSON.stringify(sender));
    }
    const unrelated = fixture.connect(CHROME158_SENDER, "other.feature.port");
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(fixture.connections.at(-1).disconnected, false);
    assert.deepEqual(fixture.connections.at(-1).messages, []);
    unrelated.disconnect();
    assert.equal(server.getBindingCount(), 0);
    assert.deepEqual(fixture.lookups, []);
    assert.deepEqual(fixture.windowChecks, []);
  } finally {
    server.dispose();
  }
});

test("a challenge can only authorize its issuing Port once, and pre-binding RPCs do not run", async () => {
  const fixture = bridgeFixture();
  const server = createPanelBridgeServer({ chromeApi: fixture.api });
  let writes = 0;
  server.registerHandler("pl.test.", () => { writes += 1; });
  try {
    const a = fixture.connect();
    const b = fixture.connect();
    const [proofA, proofB] = await Promise.all([
      nextMessage(a, "pl.bridge.challenge"),
      nextMessage(b, "pl.bridge.challenge"),
    ]);
    const challenge = proofA.challenge;
    assert.match(challenge, /^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/);
    assert.notEqual(challenge, proofB.challenge);

    const denied = nextMessage(a, "pl.bridge.reply");
    requestOnPort(a, "early");
    assert.deepEqual(await denied, {
      type: "pl.bridge.reply", id: "early",
      response: { ok: false, error: "PANEL_BRIDGE_UNBOUND" },
    });
    assert.equal(writes, 0);

    const wrongPort = nextBridgeEvent(b.onDisconnect);
    proveWindow(b, challenge, 7);
    await wrongPort;
    assert.deepEqual(fixture.windowChecks, [], "a wrong challenge cannot reach window validation");

    const ready = nextMessage(a, "pl.bridge.ready");
    proveWindow(a, challenge, 3);
    await ready;
    assert.equal(server.getBindingCount(), 1);

    const c = fixture.connect();
    await nextMessage(c, "pl.bridge.challenge");
    const replayOnNewPort = nextBridgeEvent(c.onDisconnect);
    proveWindow(c, challenge, 7);
    await replayOnNewPort;
    assert.equal(server.getBindingCount(), 1);

    const replayOnBoundPort = nextBridgeEvent(a.onDisconnect);
    proveWindow(a, challenge, 7);
    requestOnPort(a, "after-replay");
    await replayOnBoundPort;
    assert.equal(server.getBindingCount(), 0);
    assert.equal(writes, 0);
    assert.deepEqual(fixture.windowChecks, [3]);
  } finally {
    server.dispose();
  }
});

test("bridge rejects bad proof windows, incognito mismatches, and expired challenges", async () => {
  const fixture = bridgeFixture();
  const server = createPanelBridgeServer({ chromeApi: fixture.api, challengeTimeoutMs: 80 });
  let writes = 0;
  server.registerHandler("pl.test.", () => { writes += 1; });
  try {
    const sender = { ...CHROME158_SENDER, documentId: SIDE_SENDER.documentId };
    for (const windowId of ["3", -1, 2.5, 99, 9]) {
      const port = fixture.connect(sender);
      const { challenge } = await nextMessage(port, "pl.bridge.challenge");
      const disconnected = nextBridgeEvent(port.onDisconnect);
      proveWindow(port, challenge, windowId);
      requestOnPort(port, "after-invalid-proof");
      await disconnected;
      assert.equal(server.getBindingCount(), 0, String(windowId));
    }

    const timedOut = fixture.connect();
    const { challenge } = await nextMessage(timedOut, "pl.bridge.challenge");
    await nextBridgeEvent(timedOut.onDisconnect);
    assert.throws(() => proveWindow(timedOut, challenge, 3), /disconnected/i);
    assert.equal(writes, 0);
    assert.deepEqual(fixture.windowChecks, [99, 9]);
  } finally {
    server.dispose();
  }
});

test("proof expires while Chrome is still validating its window", async () => {
  const fixture = bridgeFixture();
  const lookups = bridgeEvent();
  const getWindow = fixture.api.windows.get;
  let finishWindowCheck;
  fixture.api.windows.get = async id => {
    const window = await getWindow(id);
    return new Promise(resolve => {
      finishWindowCheck = () => resolve(window);
      lookups.emit();
    });
  };
  const challengeTimeoutMs = 80;
  const server = createPanelBridgeServer({ chromeApi: fixture.api, challengeTimeoutMs });
  let writes = 0;
  server.registerHandler("pl.test.", () => { writes += 1; });
  try {
    const port = fixture.connect();
    const { challenge } = await nextMessage(port, "pl.bridge.challenge");
    const checking = nextBridgeEvent(lookups);
    proveWindow(port, challenge, 3);
    await checking;
    assert.deepEqual(fixture.windowChecks, [3]);

    await new Promise(resolve => setTimeout(resolve, challengeTimeoutMs + 20));
    assert.equal(fixture.connections[0].disconnected, true);
    finishWindowCheck();
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(server.getBindingCount(), 0);
    assert.equal(fixture.connections[0].messages.some(([, msg]) => msg.type === "pl.bridge.ready"), false);
    assert.throws(() => requestOnPort(port, "after-validation-timeout"), /disconnected/i);
    assert.equal(writes, 0);
  } finally {
    server.dispose();
  }
});

test("window removal revokes a proof while Chrome is still validating the window", async () => {
  const fixture = bridgeFixture();
  const lookups = bridgeEvent();
  const getWindow = fixture.api.windows.get;
  let finishWindowCheck;
  fixture.api.windows.get = async id => {
    const window = await getWindow(id);
    return new Promise(resolve => {
      finishWindowCheck = () => resolve(window);
      lookups.emit();
    });
  };
  const server = createPanelBridgeServer({ chromeApi: fixture.api });
  try {
    const port = fixture.connect();
    const { challenge } = await nextMessage(port, "pl.bridge.challenge");
    const checking = nextBridgeEvent(lookups);
    proveWindow(port, challenge, 3);
    await checking;
    fixture.removeWindow(3);
    finishWindowCheck();
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(server.getBindingCount(), 0);
    assert.equal(fixture.connections[0].disconnected, true);
  } finally {
    server.dispose();
  }
});

test("read-only RPC reconnects once after worker restart while an interrupted write never replays", async () => {
  const fixture = bridgeFixture();
  const chromeApi = fixture.client(3);
  const getWindow = fixture.api.windows.get;
  const checkingWindow = bridgeEvent();
  let finishWindowCheck;
  fixture.api.windows.get = async id => {
    const window = await getWindow(id);
    return new Promise(resolve => {
      finishWindowCheck = () => resolve(window);
      checkingWindow.emit();
    });
  };
  let server = createPanelBridgeServer({ chromeApi: fixture.api });
  let writes = 0;
  try {
    const checking = nextBridgeEvent(checkingWindow);
    const whoami = sendPanelBridgeRpc(WHOAMI, { chromeApi, retryOnDisconnect: true, timeoutMs: 1000 });
    await checking;
    server.dispose();
    finishWindowCheck();
    fixture.api.windows.get = getWindow;
    server = createPanelBridgeServer({ chromeApi: fixture.api });
    const bound = { ok: true, windowId: 3, via: "port_proof" };
    assert.deepEqual(await whoami, bound);
    assert.equal(fixture.connections.length, 2);
    assert.equal(server.getBindingCount(), 1);

    const handlingWrite = bridgeEvent();
    let finishWrite;
    server.registerHandler("pl.test.", async () => {
      writes += 1;
      await new Promise(resolve => {
        finishWrite = resolve;
        handlingWrite.emit();
      });
      return { ok: true };
    });
    const writing = nextBridgeEvent(handlingWrite);
    const write = sendPanelBridgeRpc(PROTECTED_RPC, { chromeApi, timeoutMs: 1000 });
    const failedWrite = assert.rejects(write, { code: "PANEL_BRIDGE_DISCONNECTED" });
    await writing;
    server.dispose();
    finishWrite();
    server = createPanelBridgeServer({ chromeApi: fixture.api });
    server.registerHandler("pl.test.", () => { writes += 1; });
    await failedWrite;
    assert.equal(fixture.connections.length, 2, "a side-effecting RPC does not reconnect automatically");
    assert.deepEqual(await sendPanelBridgeRpc(WHOAMI, { chromeApi }), bound);
    assert.equal(fixture.connections.length, 3);
    assert.equal(writes, 1);
    assert.deepEqual(fixture.currentReads, [3, 3, 3], "each Port reads its own current window");
  } finally {
    resetPanelBridgeClient();
    server.dispose();
  }
});

test("whoami retries when Chrome reports a disconnected proof Port before the event arrives", async () => {
  const fixture = bridgeFixture();
  const chromeApi = fixture.client(3);
  const connect = chromeApi.runtime.connect;
  let server = createPanelBridgeServer({ chromeApi: fixture.api });
  let firstProofAttempted = false;
  chromeApi.runtime.connect = options => {
    const port = connect(options);
    if (fixture.connections.length !== 1) return port;
    const post = port.postMessage;
    port.postMessage = message => {
      if (message.type === "pl.bridge.proof") {
        firstProofAttempted = true;
        server.dispose();
        server = createPanelBridgeServer({ chromeApi: fixture.api });
      }
      post(message);
    };
    return port;
  };
  try {
    assert.deepEqual(await sendPanelBridgeRpc(WHOAMI, {
      chromeApi, retryOnDisconnect: true, timeoutMs: 1000,
    }), { ok: true, windowId: 3, via: "port_proof" });
    assert.equal(firstProofAttempted, true);
    assert.equal(fixture.connections.length, 2);
    assert.deepEqual(fixture.windowChecks, [3], "the stale proof never reaches the replacement worker");
  } finally {
    resetPanelBridgeClient();
    server.dispose();
  }
});

test("a pending RPC timeout drops the request before the proof can finish", async () => {
  const fixture = bridgeFixture();
  const chromeApi = fixture.client(3);
  const server = createPanelBridgeServer({ chromeApi: fixture.api });
  const readingWindow = bridgeEvent();
  let completeProof;
  const getCurrentWindow = () => new Promise(resolve => {
    completeProof = () => resolve({ id: 3 });
    readingWindow.emit();
  });
  let writes = 0;
  server.registerHandler("pl.test.", () => { writes += 1; });
  try {
    const reading = nextBridgeEvent(readingWindow);
    const timedOut = assert.rejects(sendPanelBridgeRpc(PROTECTED_RPC, {
      chromeApi, getCurrentWindow, timeoutMs: 35,
    }), { code: "PANEL_BRIDGE_TIMEOUT" });
    await reading;
    await timedOut;
    completeProof();
    assert.deepEqual(await sendPanelBridgeRpc(WHOAMI, { chromeApi, timeoutMs: 1000 }), {
      ok: true, windowId: 3, via: "port_proof",
    });
    assert.equal(writes, 0);
    assert.equal(fixture.connections.length, 1);
  } finally {
    resetPanelBridgeClient();
    server.dispose();
  }
});

test("reset rejects a retryable request and clears the pending Port without reconnecting", async () => {
  const fixture = bridgeFixture();
  const chromeApi = fixture.client(3);
  const server = createPanelBridgeServer({ chromeApi: fixture.api });
  const readingWindow = bridgeEvent();
  let completeProof;
  const getCurrentWindow = () => new Promise(resolve => {
    completeProof = () => resolve({ id: 3 });
    readingWindow.emit();
  });
  try {
    const reading = nextBridgeEvent(readingWindow);
    const rejected = assert.rejects(sendPanelBridgeRpc(WHOAMI, {
      chromeApi, getCurrentWindow, retryOnDisconnect: true, timeoutMs: 1000,
    }), { code: "PANEL_BRIDGE_RESET" });
    await reading;
    resetPanelBridgeClient();
    completeProof();
    await rejected;
    assert.equal(fixture.connections.length, 1);
    assert.deepEqual(fixture.windowChecks, []);
    assert.equal(server.getBindingCount(), 0);
    assert.deepEqual(await sendPanelBridgeRpc(WHOAMI, { chromeApi }), { ok: true, windowId: 3, via: "port_proof" });
    assert.equal(fixture.connections.length, 2);
  } finally {
    resetPanelBridgeClient();
    server.dispose();
  }
});

test("proof rejects mixed incognito mismatches, non-normal windows, and same-mode cardinality", async () => {
  const mixed = bridgeFixture([
    { ...CHROME158_CONTEXT, contextId: "normal", documentId: "doc-normal", windowId: 3, incognito: false },
    { ...CHROME158_CONTEXT, contextId: "incog", documentId: "doc-incog", windowId: 9, incognito: true },
  ]);
  const mixedServer = createPanelBridgeServer({ chromeApi: mixed.api });
  try {
    const mismatched = mixed.connect();
    const mismatchedChallenge = await nextMessage(mismatched, "pl.bridge.challenge");
    const mismatchedGone = nextBridgeEvent(mismatched.onDisconnect);
    proveWindow(mismatched, mismatchedChallenge.challenge, 7);
    await mismatchedGone;
    assert.equal(mixedServer.getBindingCount(), 0, "a normal window cannot borrow the other panel's concrete id");

    const normal = mixed.connect();
    const normalChallenge = await nextMessage(normal, "pl.bridge.challenge");
    const normalReady = nextMessage(normal, "pl.bridge.ready");
    proveWindow(normal, normalChallenge.challenge, 3);
    await normalReady;

    const incognito = mixed.connect();
    const incognitoChallenge = await nextMessage(incognito, "pl.bridge.challenge");
    const incognitoReady = nextMessage(incognito, "pl.bridge.ready");
    proveWindow(incognito, incognitoChallenge.challenge, 9);
    await incognitoReady;
    assert.equal(mixedServer.getBindingCount(), 2);

    const overflow = mixed.connect();
    const overflowChallenge = await nextMessage(overflow, "pl.bridge.challenge");
    const overflowGone = nextBridgeEvent(overflow.onDisconnect);
    proveWindow(overflow, overflowChallenge.challenge, 3);
    await overflowGone;
    assert.equal(mixedServer.getBindingCount(), 2, "a second normal proof exceeds the one normal context");
  } finally {
    mixedServer.dispose();
  }

  const globalPanels = bridgeFixture([
    { ...CHROME158_CONTEXT, windowId: -1, incognito: false },
    { ...CHROME158_CONTEXT, contextId: "incog-global", documentId: "doc-incog", windowId: -1, incognito: true },
  ]);
  const globalServer = createPanelBridgeServer({ chromeApi: globalPanels.api });
  try {
    const normal = globalPanels.connect();
    const normalChallenge = await nextMessage(normal, "pl.bridge.challenge");
    const normalReady = nextMessage(normal, "pl.bridge.ready");
    proveWindow(normal, normalChallenge.challenge, 3);
    await normalReady;

    const incognitoOnly = bridgeFixture([
      { ...CHROME158_CONTEXT, windowId: -1, incognito: true },
    ]);
    const incognitoServer = createPanelBridgeServer({ chromeApi: incognitoOnly.api });
    try {
      const wrongMode = incognitoOnly.connect();
      const wrongChallenge = await nextMessage(wrongMode, "pl.bridge.challenge");
      const wrongGone = nextBridgeEvent(wrongMode.onDisconnect);
      proveWindow(wrongMode, wrongChallenge.challenge, 3);
      await wrongGone;
      assert.equal(incognitoServer.getBindingCount(), 0, "normal window is not covered by an incognito panel");
    } finally {
      incognitoServer.dispose();
    }

    const extraNormal = globalPanels.connect();
    const extraChallenge = await nextMessage(extraNormal, "pl.bridge.challenge");
    const extraGone = nextBridgeEvent(extraNormal.onDisconnect);
    proveWindow(extraNormal, extraChallenge.challenge, 7);
    await extraGone;
    assert.equal(globalServer.getBindingCount(), 1, "mixed panels still cap each incognito mode");
  } finally {
    globalServer.dispose();
  }

  const typed = bridgeFixture([CHROME158_CONTEXT]);
  const readWindow = typed.api.windows.get;
  typed.api.windows.get = async (id) => ({ ...(await readWindow(id)), type: id === 3 ? "popup" : "devtools" });
  const typedServer = createPanelBridgeServer({ chromeApi: typed.api });
  try {
    for (const windowId of [3, 7]) {
      const port = typed.connect();
      const { challenge } = await nextMessage(port, "pl.bridge.challenge");
      const disconnected = nextBridgeEvent(port.onDisconnect);
      proveWindow(port, challenge, windowId);
      await disconnected;
      assert.equal(typedServer.getBindingCount(), 0, String(windowId));
    }
  } finally {
    typedServer.dispose();
  }

  const owned = bridgeFixture([
    { ...CHROME158_CONTEXT, documentId: "doc-a", windowId: 7, incognito: false },
    { ...CHROME158_CONTEXT, contextId: "other", documentId: "doc-b", windowId: -1, incognito: false },
  ]);
  const ownedServer = createPanelBridgeServer({ chromeApi: owned.api });
  try {
    const owner = owned.client(7, { ...CHROME158_SENDER, documentId: "doc-a" });
    assert.deepEqual(await sendPanelBridgeRpc(WHOAMI, { chromeApi: owner }), {
      ok: true, windowId: 7, via: "direct",
    });
    const intruder = owned.connect({ ...CHROME158_SENDER, documentId: "doc-b" });
    const intruderChallenge = await nextMessage(intruder, "pl.bridge.challenge");
    const intruderGone = nextBridgeEvent(intruder.onDisconnect);
    proveWindow(intruder, intruderChallenge.challenge, 7);
    await intruderGone;
    assert.equal(ownedServer.getBindingCount(), 1, "a different document cannot take a bound window");
  } finally {
    resetPanelBridgeClient();
    ownedServer.dispose();
  }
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
