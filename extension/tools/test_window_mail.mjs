import assert from "node:assert/strict";
import "./fixtures/web-locks.mjs";
import { DELEGATE_STORAGE_KEY } from "../lib/agent/delegate.js";
import { chromeMessageToParts, toolResultOk } from "../lib/agent/chrome-loop-codec.js";
import { windowMailTools } from "../sidepanel/window-mail.js";
import { resolveActiveTools } from "../lib/agent/tools.js";
import { extractCapsule, capsuleCovers } from "../lib/agent/trust/capsule.js";
import { installPanelBridgeServer, resetPanelBridgeClient, sendPanelBridgeRpc } from "../lib/panel-port.js";
import { getExtensionPanelOrigin } from "../lib/panel-sender.js";
import { installWindowMail, listPeerWindows, readWindowMail, sendWindowMail, waitForWindowResult } from "../lib/window-mail.js";

function event() {
  const listeners = new Set();
  return { listeners, addListener: fn => listeners.add(fn), removeListener: fn => listeners.delete(fn) };
}

const db = {};
const panelUrl = "chrome-extension://fixture/sidepanel/index.html";
const senderFor = windowId => ({ id: "fixture", url: panelUrl, documentId: `doc-${windowId}` });
let sender = senderFor(1);
let contextRows = [{ windowId: -1 }];
const cancelled = [];
const windows = [1, 2, 3].map(id => ({ id, incognito: false })).concat({ id: 4, incognito: true });
globalThis.chrome = {
  runtime: {
    id: "fixture", onMessage: event(), getURL: () => panelUrl,
    getContexts: async () => contextRows,
    sendMessage: async msg => new Promise(resolve => {
      for (const receive of chrome.runtime.onMessage.listeners) receive(msg, sender, resolve);
    }),
  },
  windows: { getAll: async () => windows, onRemoved: event() },
  tabs: { query: async q => [{ id: q.windowId * 10, url: "https://example.org/" }] },
  storage: {
    onChanged: event(),
    session: {
      get: async keys => Object.fromEntries([].concat(keys).map(k => [k, structuredClone(db[k])])),
      set: async data => {
        Object.assign(db, structuredClone(data));
        const changes = Object.fromEntries(Object.entries(data).map(([k,v]) => [k, { newValue: v }]));
        for (const notify of chrome.storage.onChanged.listeners) notify(changes, "session");
      },
      remove: async key => { delete db[key]; },
    },
  },
};
let task;
installWindowMail({
  async start(args) {
    task = { ...args, id: "task-123", createdAt: 123, status: "running" };
    await chrome.storage.session.set({ [DELEGATE_STORAGE_KEY]: [task] });
    return task;
  },
  list: async () => [task],
  cancel: async id => cancelled.push(id),
});

assert.deepEqual(await listPeerWindows(1), [2, 3]);
await assert.rejects(sendWindowMail(1, 2, "message", "unbound"), /不匹配/);
contextRows = [{ documentId: "doc-1", windowId: -1 }, { documentId: "doc-2", windowId: 1 }];
await assert.rejects(sendWindowMail(1, 2, "message", "negative"), /不匹配/);
contextRows = [
  { documentId: "doc-1", windowId: 1 },
  { documentId: "doc-2", windowId: 2 },
  { documentId: "doc-4", windowId: 4 },
];
await assert.rejects(sendWindowMail(2, 1, "message", "spoof"), /不匹配/);
sender = { id: "fixture", url: panelUrl };
await assert.rejects(sendWindowMail(1, 2, "message", "no-doc"), /不匹配/);
sender = senderFor(1);
await assert.rejects(sendWindowMail(1, 1, "message", "self"), /另一个/);
await assert.rejects(sendWindowMail(1, 4, "message", "private"), /另一个/);
await assert.rejects(sendWindowMail(1, 2, "message", "  "), /长度/);
sender = { ...senderFor(1), tab: { id: 7 } };
await assert.rejects(sendWindowMail(1, 2, "message", "web tab"), /仅侧栏/);
sender = senderFor(1);
await sendWindowMail(1, 2, "message", "left");
sender = senderFor(2);
await sendWindowMail(2, 1, "message", "right");
sender = senderFor(1);
for (const id of [1, 2]) assert.deepEqual((await readWindowMail(id)).map(e => e.text).sort(), ["left", "right"]);
assert.deepEqual(await readWindowMail(3), []);
const repeated = await Promise.all([1, 2].map(() => sendWindowMail(1, 2, "message", "once", undefined, "turn/call")));
assert.equal(repeated[0].id, repeated[1].id);
assert.equal((await readWindowMail(2)).filter(e => e.text === "once").length, 1);
const entry = await sendWindowMail(1, 2, "task", "总结本页", { actions: [] });
assert.equal(entry.from, 1);
assert.equal(task.tabId, 20);
assert.equal(task.windowId, 2);
assert.equal(task.session.modelPlanned, true);
assert.deepEqual(task.capsule, { actions: [] });
const receipt = waitForWindowResult(1, entry.id);
const ctrl = new AbortController();
const aborted = waitForWindowResult(1, entry.id, ctrl.signal);
ctrl.abort();
await assert.rejects(aborted, (err) => {
  assert.match(err.message, /已停止等待/);
  assert.equal(err.message, "已停止等待，该委派已取消，不会再有结果进收件箱。");
  return true;
});
assert.deepEqual(cancelled, [entry.id]);
await assert.rejects(waitForWindowResult(3, entry.id), /过期/);
cancelled.length = 0;
for (const onClose of chrome.windows.onRemoved.listeners) await onClose(1);
assert.deepEqual(cancelled, [entry.id]);
cancelled.length = 0;
for (const onClose of chrome.windows.onRemoved.listeners) await onClose(2);
assert.deepEqual(cancelled, [entry.id]);
await chrome.storage.session.set({ [DELEGATE_STORAGE_KEY]: [{ ...task, status: "failed", error: { message: "窗口正忙" } }] });
assert.equal((await receipt).result, "窗口正忙");
assert.equal((await waitForWindowResult(1, entry.id)).status, "failed");
assert.deepEqual(await readWindowMail(3), []);
assert.equal(chrome.storage.onChanged.listeners.size, 0);
console.log("PASS cross-window messages, task delivery, failure receipts, cancellation and isolation");

// Auto allocation belongs to the sender's browsing mode, never to an existing peer.
chrome.runtime.onMessage.listeners.clear();
const jobs = [];
const opened = [];
const removed = [];
const capsule = extractCapsule("比较 https://a.example/report 和 https://b.example/report");
assert.equal(capsuleCovers(capsule, { toolName: "run_parallel_tasks" }).covered, true);
let capacityUsed = 0;
let rejectStart = false;
chrome.windows.get = async id => ({ id, type: "normal", incognito: id === 4 });
chrome.windows.create = async props => {
  const id = 20 + opened.length;
  opened.push({ id, ...props });
  return { id, tabs: [{ id: id * 10 }] };
};
chrome.tabs.query = async ({ windowId }) => [{ id: windowId * 10, url: "about:blank" }];
chrome.windows.remove = async id => { removed.push(id); };
installWindowMail({
  list: async () => jobs,
  runningCount: () => capacityUsed,
  async start(args) {
    if (rejectStart) throw new Error("start failed");
    const job = { ...args, id: `job-${jobs.length}`, createdAt: Date.now(), status: "done", answer: args.prompt };
    jobs.push(job);
    await chrome.storage.session.set({ [DELEGATE_STORAGE_KEY]: jobs });
    return job;
  },
});
sender = senderFor(4);
const available = resolveActiveTools({ userText: "对照两份报告", tools: windowMailTools(4, () => capsule, "turn-1") });
const batch = available.find(t => t.name === "run_parallel_tasks");
assert.ok(batch, "planning is discoverable without window-related keywords");
await assert.rejects(batch.execute({ tasks: ["one"] }), /2 至/);
assert.equal(opened.length, 0);
const runBatch = () => batch.execute({ tasks: ["报告一", "报告二"] }, { callId: "call-1" }).then(JSON.parse);
const [first, replay] = await Promise.all([runBatch(), runBatch()]);
assert.deepEqual(first, replay);
assert.deepEqual(first.map(t => t.to), [20, 21]);
assert.equal(opened.length, 2);
assert.ok(opened.every(w => w.incognito && !w.focused && w.url === "about:blank"));
assert.ok(jobs.every(j => j.capsule.urls.length === 2 && j.session.modelPlanned));
capacityUsed = 7;
await assert.rejects(batch.execute({ tasks: ["三", "四"] }, { callId: "call-2" }), /并行任务全部失败/);
assert.equal(opened.length, 2);
capacityUsed = 0;
rejectStart = true;
await assert.rejects(sendWindowMail(4, null, "auto_task", "失败", capsule, "new"), /start failed/);
assert.deepEqual(removed, [22]);
console.log("PASS automatic window allocation, joining, checkpoint replay and rollback");

// Background delegate_window_task must follow the same stop signal after it returns.
chrome.runtime.onMessage.listeners.clear();
sender = senderFor(1);
const bgTasks = [];
const bgCancelled = [];
let abortDuringStart = null;
installWindowMail({
  list: async () => bgTasks,
  async start(args) {
    const job = { ...args, id: `bg-${bgTasks.length + 1}`, createdAt: Date.now(), status: "running" };
    bgTasks.push(job);
    await chrome.storage.session.set({ [DELEGATE_STORAGE_KEY]: bgTasks });
    abortDuringStart?.abort();
    return job;
  },
  async cancel(id) {
    const job = bgTasks.find(item => item.id === id && item.status === "running");
    if (!job || bgCancelled.includes(id)) return;
    bgCancelled.push(id);
  },
});
const cancelMessages = [];
const deliverMessage = chrome.runtime.sendMessage;
chrome.runtime.sendMessage = async msg => {
  if (msg?.type === "pl.windowMail.cancel") cancelMessages.push(msg.id);
  return deliverMessage(msg);
};
async function until(fn) {
  for (let i = 0; i < 30; i++) {
    if (fn()) return;
    await new Promise(resolve => setTimeout(resolve, 0));
  }
  throw new Error("condition not met");
}
const delegate = windowMailTools(1, () => ({ actions: [] }), "turn-bg").find(tool => tool.name === "delegate_window_task");
await assert.rejects(
  delegate.execute({ windowId: 2, text: "停在发出前", background: true }, { signal: AbortSignal.abort(), callId: "pre" }),
  err => err?.name === "AbortError",
);
assert.equal(bgTasks.length, 0);
assert.deepEqual(bgCancelled, []);

const mid = new AbortController();
abortDuringStart = mid;
await assert.rejects(
  delegate.execute({ windowId: 2, text: "发出时已停止", background: true }, { signal: mid.signal, callId: "mid" }),
  err => err?.name === "AbortError",
);
abortDuringStart = null;
assert.deepEqual(bgCancelled, ["bg-1"]);
assert.deepEqual(cancelMessages, ["bg-1"]);

const live = new AbortController();
const dispatched = JSON.parse(await delegate.execute(
  { windowId: 2, text: "后台继续", background: true },
  { signal: live.signal, callId: "bg-live" },
));
assert.equal(dispatched.taskId, "bg-2");
assert.equal(dispatched.status, "running");
assert.deepEqual(bgCancelled, ["bg-1"]);
live.abort();
await until(() => bgCancelled.includes("bg-2"));
assert.deepEqual(bgCancelled, ["bg-1", "bg-2"]);

const stop = new AbortController();
const finished = JSON.parse(await delegate.execute(
  { windowId: 2, text: "已经做完", background: true },
  { signal: stop.signal, callId: "done-one" },
));
const running = JSON.parse(await delegate.execute(
  { windowId: 2, text: "仍在执行", background: true },
  { signal: stop.signal, callId: "run-one" },
));
const doneTask = bgTasks.find(item => item.id === finished.taskId);
doneTask.status = "done";
doneTask.answer = "ok";
await chrome.storage.session.set({ [DELEGATE_STORAGE_KEY]: bgTasks });
const sentBeforeStop = cancelMessages.length;
stop.abort();
await until(() => bgCancelled.includes(running.taskId));
assert.deepEqual(cancelMessages.slice(sentBeforeStop), [running.taskId]);
assert.equal(bgCancelled.includes(finished.taskId), false);
assert.equal(bgTasks.find(item => item.id === finished.taskId).status, "done");

const foreground = new AbortController();
const waiting = delegate.execute(
  { windowId: 2, text: "前台等待", background: false },
  { signal: foreground.signal, callId: "fg" },
);
await until(() => bgTasks.some(item => item.prompt === "前台等待"));
await new Promise(resolve => setTimeout(resolve, 0));
foreground.abort();
await assert.rejects(waiting, /已停止等待，该委派已取消，不会再有结果进收件箱/);
assert.equal(bgCancelled.includes(bgTasks.find(item => item.prompt === "前台等待").id), true);
chrome.runtime.sendMessage = deliverMessage;
console.log("PASS background delegation follows stop without cancelling finished tasks");

chrome.runtime.onMessage.listeners.clear();
const regCalls = [];
const tabRegs = [];
const regCancelled = [];
let failRegister = false;
installWindowMail({
  list: async () => regJobs,
  runningCount: () => 0,
  async start(args) {
    if (args.prompt === "回滚") throw new Error("start failed");
    const job = { ...args, id: `reg-${regJobs.length + 1}`, createdAt: Date.now(), status: "running", answer: "" };
    regJobs.push(job);
    await chrome.storage.session.set({ [DELEGATE_STORAGE_KEY]: regJobs });
    return job;
  },
  async cancel(id) {
    regCancelled.push(id);
  },
}, {
  async registerParallelWindow(params) {
    if (failRegister) throw new Error("register failed");
    regCalls.push(params);
  },
  async registerParallelTab(taskId, tabId) {
    tabRegs.push([taskId, tabId]);
    return true;
  },
}, { minWindowGapMs: 0 });
const regJobs = [];
sender = senderFor(4);
const owned = await sendWindowMail(4, null, "auto_task", "打开 https://github.com/coollabsio/coolify", capsule, "own-seed", { ephemeral: true });
assert.equal(regCalls.length, 1);
assert.equal(regCalls[0].anchorTabId, regJobs[0].blankTabId);
assert.ok(Number.isInteger(regCalls[0].anchorTabId));
assert.deepEqual(tabRegs, [[owned.id, regCalls[0].anchorTabId]]);
const removedBeforeNewtab = removed.length;
chrome.windows.create = async () => ({ id: 80, tabs: [] });
chrome.tabs.query = async () => [{ id: 801, url: "chrome://newtab/" }];
await assert.rejects(sendWindowMail(4, null, "auto_task", "回滚", capsule, "newtab-rollback"), /start failed/);
assert.ok(removed.includes(80), `removed ${removed.slice(removedBeforeNewtab)}`);
failRegister = true;
chrome.windows.create = async () => ({ id: 81, tabs: [{ id: 810 }] });
chrome.tabs.query = async () => [{ id: 810, url: "about:blank" }];
await assert.rejects(sendWindowMail(4, null, "auto_task", "登记失败", capsule, "reg-fail", { ephemeral: true }), /register failed/);
assert.ok(removed.includes(81));
assert.ok(regCancelled.includes(regJobs.at(-1).id));
console.log("PASS ephemeral seed tab is owned and blank rollback covers chrome://newtab plus register failure");

chrome.runtime.onMessage.listeners.clear();
const orphanCancelled = [];
const orphanJobs = [];
installWindowMail({
  list: async () => orphanJobs,
  runningCount: () => orphanJobs.filter((job) => job.status === "running").length,
  async start(args) {
    const id = args.prompt === "成功项" ? "mix-ok" : `orphan-${args.prompt}`;
    const job = {
      ...args, id, createdAt: Date.now(),
      status: id === "mix-ok" ? "done" : "running",
      answer: id === "mix-ok" ? "ok" : "",
    };
    orphanJobs.push(job);
    if (id === "mix-ok") await chrome.storage.session.set({ [DELEGATE_STORAGE_KEY]: [job] });
    return job;
  },
  async cancel(id) {
    orphanCancelled.push(id);
    const job = orphanJobs.find((item) => item.id === id);
    if (job) job.status = "cancelled";
  },
}, null, { minWindowGapMs: 0 });
chrome.windows.create = async () => ({ id: 90 + orphanCancelled.length, tabs: [{ id: 900 }] });
chrome.tabs.query = async () => [{ id: 900, url: "about:blank" }];
sender = senderFor(4);
const parallel = windowMailTools(4, () => ({ actions: ["parallel"] }), "turn-orphan").find((tool) => tool.name === "run_parallel_tasks");
async function runTool(args, ctx) {
  try {
    return { ok: true, content: await parallel.execute(args, ctx) };
  } catch (err) {
    return { ok: false, content: err.message };
  }
}
const allFailed = await runTool({ tasks: ["任务甲", "任务乙"] }, { callId: "all-fail" });
assert.equal(allFailed.ok, false);
assert.match(allFailed.content, /并行任务全部失败/);
assert.match(allFailed.content, /委派记录已过期/);
assert.ok(orphanCancelled.includes("orphan-任务甲"));
assert.ok(orphanCancelled.includes("orphan-任务乙"));
orphanCancelled.length = 0;
const mixed = await runTool({ tasks: ["成功项", "过期项"] }, { callId: "mixed" });
assert.equal(mixed.ok, true);
const mixedRows = JSON.parse(mixed.content);
assert.equal(mixedRows.find((row) => row.text === "成功项").status, "done");
assert.equal(mixedRows.find((row) => row.text === "过期项").status, "failed");
assert.deepEqual(orphanCancelled, ["orphan-过期项"]);
const quoted = chromeMessageToParts({
  role: "tool",
  name: "run_parallel_tasks",
  content: JSON.stringify([
    { text: "甲", status: "done", result: "上次失败已修复" },
    { text: "乙", status: "done", result: "ok" },
  ]),
});
assert.equal(quoted[0].ok, true);
const replayFailed = chromeMessageToParts({
  role: "tool",
  name: "run_parallel_tasks",
  content: allFailed.content,
});
assert.equal(replayFailed[0].ok, false);
const silentFailed = chromeMessageToParts({
  role: "tool",
  content: JSON.stringify([
    { text: "甲", status: "failed", result: "发送侧栏与窗口不匹配。" },
    { text: "乙", status: "failed", result: "发送侧栏与窗口不匹配。" },
  ]),
});
assert.equal(silentFailed[0].ok, false);
const quotedAllFailed = JSON.stringify([
  { status: "done", text: "子任务原文引用了并行任务全部失败，但这一行本身成功" },
]);
assert.equal(toolResultOk(quotedAllFailed), true);
assert.equal(toolResultOk("并行任务全部失败：委派记录已过期"), false);
assert.equal(toolResultOk(JSON.stringify([
  { status: "failed", text: "甲" },
  { status: "failed", text: "乙" },
])), false);
console.log("PASS all-failed parallel tasks fail the runner and orphan waits are cancelled");

const FROM = 591205027;
const previousChrome = globalThis.chrome;
const portDb = {};
function portEvent() {
  const listeners = new Set();
  return {
    listeners,
    addListener(fn) { listeners.add(fn); },
    removeListener(fn) { listeners.delete(fn); },
    emit(...args) { for (const fn of [...listeners]) fn(...args); },
  };
}
const portChrome = {
  runtime: {
    id: "fixture",
    onMessage: portEvent(),
    onConnect: portEvent(),
    getURL: () => panelUrl,
    getContexts: async () => [portContext],
    sendMessage: (msg) => new Promise((resolve) => {
      for (const receive of portChrome.runtime.onMessage.listeners) receive(msg, panelSender, resolve);
    }),
    connect({ name }) {
      let disconnected = false;
      const messages = [portEvent(), portEvent()];
      const disconnects = [portEvent(), portEvent()];
      const ports = messages.map((onMessage, index) => ({
        name,
        onMessage,
        onDisconnect: disconnects[index],
        postMessage(message) {
          if (disconnected) throw new Error("Attempting to use a disconnected port object");
          const delivered = structuredClone(message);
          queueMicrotask(() => {
            if (!disconnected) messages[1 - index].emit(delivered);
          });
        },
        disconnect() {
          if (disconnected) return;
          disconnected = true;
          queueMicrotask(() => disconnects[1 - index].emit(ports[1 - index]));
        },
      }));
      const [clientPort, serverPort] = ports;
      serverPort.sender = structuredClone(panelSender);
      queueMicrotask(() => {
        if (!disconnected) portChrome.runtime.onConnect.emit(serverPort);
      });
      return clientPort;
    },
  },
  windows: {
    onRemoved: portEvent(),
    getAll: async () => [{ id: FROM, incognito: false, type: "normal" }, { id: 2, incognito: false, type: "normal" }],
    get: async (id) => ({ id, type: "normal", incognito: false }),
    getCurrent: async () => ({ id: FROM, incognito: false }),
    create: async () => {
      portCreated += 1;
      return { id: 70 + portCreated, tabs: [{ id: 700 + portCreated }] };
    },
    remove: async () => {},
  },
  tabs: {
    query: async () => [{ id: 701, url: "about:blank" }],
  },
  storage: {
    onChanged: portEvent(),
    session: {
      get: async (keys) => Object.fromEntries([].concat(keys).map((key) => [key, structuredClone(portDb[key])])),
      set: async (data) => { Object.assign(portDb, structuredClone(data)); },
      remove: async (key) => { delete portDb[key]; },
    },
  },
};
const panelSender = { id: "fixture", url: panelUrl, origin: getExtensionPanelOrigin(portChrome) };
const portContext = {
  contextId: "side-158",
  documentId: "doc-side",
  contextType: "SIDE_PANEL",
  documentUrl: panelUrl,
  documentOrigin: panelSender.origin,
  frameId: 0,
  tabId: -1,
  windowId: -1,
  incognito: false,
  documentLifecycle: "active",
};
let portCreated = 0;
const portStarted = [];
globalThis.chrome = portChrome;
const bridge = installPanelBridgeServer({ chromeApi: portChrome });
try {
  installWindowMail({
    list: async () => portStarted,
    runningCount: () => portStarted.length,
    async start(args) {
      const job = { ...args, id: `port-${portStarted.length + 1}`, createdAt: Date.now(), status: "done", answer: "ok" };
      portStarted.push(job);
      await portChrome.storage.session.set({ [DELEGATE_STORAGE_KEY]: portStarted });
      return job;
    },
    async cancel() {},
  }, null, { minWindowGapMs: 0, panelBridge: bridge });
  const direct = await portChrome.runtime.sendMessage({
    type: "pl.windowMail.send", from: FROM, to: null, kind: "auto_task", text: "direct", requestKey: "direct", capsule: {},
  });
  assert.equal(direct.ok, false);
  assert.equal(direct.errorCode, "PANEL_WINDOW_UNBOUND");
  assert.match(direct.error, /不匹配/);
  assert.equal(portCreated, 0);
  assert.equal(portStarted.length, 0);
  const cancelDirect = await portChrome.runtime.sendMessage({ type: "pl.windowMail.cancel", from: FROM, id: "missing" });
  assert.equal(cancelDirect.ok, false);
  assert.equal(cancelDirect.errorCode, "PANEL_WINDOW_UNBOUND");
  const entry = await sendWindowMail(FROM, null, "auto_task", "port ok", { actions: ["parallel"] }, "port-1");
  assert.equal(entry.from, FROM);
  assert.equal(portCreated, 1);
  assert.equal(portStarted[0].requesterWindowId, FROM);
  await assert.rejects(sendWindowMail(7, null, "auto_task", "spoof", { actions: ["parallel"] }, "spoof"), (err) => {
    assert.equal(err.errorCode, "WINDOW_SCOPE");
    assert.match(err.message, /不匹配/);
    return true;
  });
  const alias = await sendPanelBridgeRpc({
    type: "pl.windowMail.send",
    from: FROM,
    fromWindowId: 7,
    to: null,
    kind: "auto_task",
    text: "alias",
    capsule: {},
    requestKey: "alias",
  }, { retryOnDisconnect: false, chromeApi: portChrome });
  assert.equal(alias.ok, false);
  assert.equal(alias.errorCode, "WINDOW_SCOPE");
  assert.equal(portCreated, 1);
  assert.equal(portStarted.length, 1);
} finally {
  resetPanelBridgeClient();
  bridge.dispose();
  globalThis.chrome = previousChrome;
}
console.log("PASS Chrome 158 side panel uses the Port binding and still rejects single-shot spoof");
