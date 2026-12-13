import assert from "node:assert";
import { InterpretController, InterpretState } from "../lib/interpret-controller.js";
import { createInterpretHost } from "../lib/interpret-host.js";
import { INTERPRET_EVENT, INTERPRET_VIDEO, toMessage } from "../lib/interpret-messages.js";
import { until } from "./interpret-test-harness.mjs";

console.log("Starting InterpretController test suite...");

// 1. Initial State
{
  const ctrl = new InterpretController();
  assert.strictEqual(ctrl.fsmState, InterpretState.IDLE);
  assert.strictEqual(ctrl.isRunning(), false);
  const st = ctrl.getState();
  assert.strictEqual(st.status, "idle");
  assert.strictEqual(st.originalAudioOn, true);
  console.log("  PASS: Initial state is IDLE");
}

// 2. State subscriber and stop
{
  const ctrl = new InterpretController();
  const events = [];
  const unsub = ctrl.subscribe((ev, st) => {
    events.push({ type: ev.type, status: st.status });
  });

  await ctrl.stop();
  assert.strictEqual(events.length, 1);
  assert.strictEqual(events[0].type, "stopped");
  assert.strictEqual(ctrl.isRunning(), false);

  unsub();
  await ctrl.stop();
  assert.strictEqual(events.length, 1, "unsubscribed listener should not receive events");
  console.log("  PASS: Subscription and stop lifecycle");
}

// 3. Audio toggle error handling when no tab
{
  const ctrl = new InterpretController();
  const res = await ctrl.toggleOriginalAudio(null);
  assert.strictEqual(res, true, "no tab leaves audio on");
  console.log("  PASS: Safe toggle when tabId is missing");
}

const tab = { id: 7, url: "https://video.test/watch?v=fixture", title: "Fixture video" };
const playerState = { ok: true, paused: false, currentTime: 1 };

function captureEvents(ctrl) {
  const events = [];
  ctrl.subscribe((event, state) => events.push({ event, state }));
  return events;
}

function assertTaskCleared(ctrl, task) {
  assert.strictEqual(task.abortController, null);
  assert.strictEqual(ctrl.tasks.has(tab.id), false);
  assert.strictEqual(ctrl.isRunning(tab.id), false);
  assert.deepStrictEqual(ctrl.listStates(), []);
}

for (const failingCommand of ["pick", "state", "control"]) {
  const error = `${failingCommand} failed`;
  const ctrl = new InterpretController({
    video: async (_tabId, cmd, arg) => {
      if (cmd === "control") assert.strictEqual(arg.action, "pause");
      if (cmd === failingCommand) throw new Error(error);
      return playerState;
    },
    run: () => assert.fail("interpretation must not run after preparation fails"),
  });
  const events = captureEvents(ctrl);
  const starting = ctrl.start({ tab });
  const task = ctrl.getTask(tab.id);
  await starting;

  assert.deepStrictEqual(events.map(({ event }) => event.type), ["preparing", "error", "idle"]);
  assert(events.every(({ event }) => event.tabId === tab.id));
  assert.strictEqual(events[0].state.fsmState, InterpretState.PREPARING);
  assert.strictEqual(events[1].event.error, error);
  assert.strictEqual(events[1].state.status, "error");
  assert.strictEqual(events[1].state.fsmState, InterpretState.ERROR);
  assert.strictEqual(events[1].state.error, error);
  assertTaskCleared(ctrl, task);
  console.log(`  PASS: Failed ${failingCommand} emits error and idle, then clears the task`);
}

{
  const readingState = Promise.withResolvers();
  const stateReply = Promise.withResolvers();
  const commands = [];
  const ctrl = new InterpretController({
    video: async (_tabId, cmd) => {
      commands.push(cmd);
      if (cmd === "state") {
        readingState.resolve();
        return stateReply.promise;
      }
      return playerState;
    },
  });
  const events = captureEvents(ctrl);
  const starting = ctrl.start({ tab });
  const task = ctrl.getTask(tab.id);
  await readingState.promise;
  const stopping = ctrl.stop(tab.id);
  stateReply.resolve(playerState);
  await Promise.all([starting, stopping]);

  assert.deepStrictEqual(commands, ["pick", "state"]);
  assert.deepStrictEqual(events.map(({ event }) => event.type), ["preparing", "stopped", "idle"]);
  assertTaskCleared(ctrl, task);
  console.log("  PASS: Stopping during preparation emits idle and clears the task");
}

{
  const firstPick = Promise.withResolvers();
  const secondPick = Promise.withResolvers();
  const pendingPicks = [firstPick.promise, secondPick.promise];
  const ctrl = new InterpretController({ video: () => pendingPicks.shift() });
  const events = captureEvents(ctrl);
  const starting = ctrl.start({ tab });
  const original = ctrl.getTask(tab.id);
  const stopping = ctrl.stop(tab.id);
  const restarting = ctrl.start({ tab });
  const replacement = ctrl.getTask(tab.id);
  firstPick.resolve(playerState);
  await starting;

  assert.notStrictEqual(original, replacement);
  assert.strictEqual(original.abortController, null);
  assert.strictEqual(ctrl.getTask(tab.id), replacement);
  assert.strictEqual(ctrl.isRunning(tab.id), true);
  await stopping;
  assert.deepStrictEqual(events.map(({ event }) => event.type), ["preparing", "stopped", "preparing"]);

  const finalStop = ctrl.stop(tab.id);
  secondPick.resolve(playerState);
  await Promise.all([restarting, finalStop]);
  assertTaskCleared(ctrl, replacement);
  console.log("  PASS: Cancelling an older start preserves a replacement task on the same tab");
}

function createHostFixture(replyToVideo, options = {}) {
  const events = [];
  const host = createInterpretHost({
    ...options,
    runtime: {
      onMessage: { addListener() {} },
      sendMessage(message) {
        if (message.type === INTERPRET_VIDEO) return replyToVideo(message);
        if (message.type === INTERPRET_EVENT) events.push(message);
        return Promise.resolve();
      },
    },
  });
  return { host, events };
}

{
  const timeoutError = "页面响应超时，请刷新视频页后重试";
  const neverReplies = new Promise(() => {});
  const { host, events } = createHostFixture(() => neverReplies, { rpcTimeoutMs: 10 });
  await assert.rejects(host.controller.video(tab.id, "pick"), { message: timeoutError });
  assert.deepStrictEqual(await host.handle({ op: "start", tab }), { ok: true });
  assert.deepStrictEqual(await host.handle({ op: "busy" }), { ok: true, busy: true });
  await until(() => events.some(({ event }) => event.type === "idle"));

  assert.deepStrictEqual(events.map(({ event }) => event.type), ["preparing", "error", "idle"]);
  assert.deepStrictEqual(events[1].event, { type: "error", tabId: tab.id, error: timeoutError });
  assert.strictEqual(events[1].state.status, "error");
  assert.strictEqual(events[1].state.error, timeoutError);
  assert.deepStrictEqual(events[2].tasks, []);
  assert.deepStrictEqual(await host.handle({ op: "busy" }), { ok: true, busy: false });
  console.log("  PASS: Host RPC timeout broadcasts a readable error and releases busy state");
}

{
  const error = new Error("unexpected start failure");
  const { host, events } = createHostFixture(() => assert.fail("unexpected video call"));
  host.controller.start = async () => { throw error; };
  const originalLog = console.error;
  const logs = [];
  try {
    console.error = (...args) => logs.push(args);
    assert.deepStrictEqual(await host.handle({ op: "start", tab }), { ok: true });
    await until(() => events.length > 0);
  } finally {
    console.error = originalLog;
  }

  assert(logs.some(args => args.includes(error)));
  assert.deepStrictEqual(events[0], {
    type: INTERPRET_EVENT,
    event: { type: "error", tabId: tab.id, error: error.message },
    state: { tabId: tab.id, status: "error", fsmState: "error", error: error.message },
    tasks: [],
  });
  console.log("  PASS: Unexpected host start rejection is logged and broadcast");
}

{
  const a = { id: "a" };
  const node = { name: "root", shared: a, again: a, list: [a, a], fn() {} };
  node.self = node;
  node.list.push(node);
  const deep = {};
  let cursor = deep;
  for (let i = 0; i < 40; i++) cursor = cursor.next = { i };
  assert.deepStrictEqual(toMessage(node), { name: "root", shared: { id: "a" }, again: { id: "a" }, list: [{ id: "a" }, { id: "a" }, null] });
  assert.doesNotThrow(() => JSON.stringify(toMessage({ node, deep })));
  console.log("  PASS: toMessage drops cycles but keeps shared siblings");
}

{
  const previous = globalThis.chrome;
  const listeners = new Set();
  globalThis.chrome = { tabs: { onRemoved: { addListener: fn => listeners.add(fn), removeListener: fn => listeners.delete(fn) } } };
  try {
    const ctrl = new InterpretController();
    assert.strictEqual(listeners.size, 1);
    ctrl.dispose();
    assert.strictEqual(listeners.size, 0, "dispose removes the tab-close listener");
    ctrl.dispose();
  } finally {
    globalThis.chrome = previous;
  }
  console.log("  PASS: dispose detaches chrome.tabs.onRemoved");
}

{
  const releases = [];
  const ctrl = new InterpretController({
    video: async () => ({ ok: true, paused: true, currentTime: 0 }),
    run: ({ signal }) => new Promise((_, reject) => {
      signal.addEventListener("abort", () => releases.push(() => reject(Object.assign(new Error("aborted"), { name: "AbortError" }))), { once: true });
    }),
  });
  const first = ctrl.start({ tab });
  const second = ctrl.start({ tab: { ...tab, id: 8 } });
  await until(() => ctrl.getTask(7)?.fsmState === InterpretState.RUNNING && ctrl.getTask(8)?.fsmState === InterpretState.RUNNING);
  ctrl.currentTabId = null;
  let stopped = false;
  const stopping = ctrl.stop().then(() => { stopped = true; });
  await until(() => releases.length === 2);
  await new Promise(resolve => setTimeout(resolve, 10));
  assert.strictEqual(stopped, false, "stop() waits for every task to settle");
  releases.forEach(release => release());
  await Promise.all([stopping, first, second]);
  assert.strictEqual(ctrl.tasks.size, 0);
  console.log("  PASS: stop() without a tab waits for all tasks to settle");
}

console.log("All InterpretController tests passed successfully!");
