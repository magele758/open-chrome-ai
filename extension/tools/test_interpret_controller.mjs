import assert from "node:assert";
import { InterpretController, InterpretState } from "../lib/interpret-controller.js";
import { createInterpretHost } from "../lib/interpret-host.js";
import { INTERPRET_EVENT, INTERPRET_VIDEO, toMessage } from "../lib/interpret-messages.js";
import { playTimelineArchive } from "../lib/timeline-archive.js";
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

function createFakeVideo(initial = {}) {
  const state = {
    paused: false,
    silenced: false,
    ended: false,
    currentTime: 0,
    ...initial,
  };
  const commands = [];
  const call = async (cmd, arg) => {
    commands.push(cmd);
    if (cmd === "control") {
      if (arg?.action === "pause") state.paused = true;
      else if (arg?.action === "play") state.paused = false;
    } else if (cmd === "silence") {
      state.silenced = true;
    } else if (cmd === "restore") {
      state.silenced = false;
    }
    return {
      ok: true,
      paused: state.paused,
      currentTime: state.currentTime,
      ended: state.ended,
      silenced: state.silenced,
    };
  };
  return {
    state,
    commands,
    video: (cmd, arg) => call(cmd, arg),
    controllerVideo: (_tabId, cmd, arg) => call(cmd, arg),
  };
}

function createSubtitleReadyGate(ctrl) {
  const ready = Promise.withResolvers();
  const timer = setTimeout(() => ready.reject(new Error("Subtitle playback did not start in time")), 3000);
  timer.unref?.();
  const unsub = ctrl.subscribe((event, state) => {
    if (event.type === "line") ready.resolve();
    else if (event.type === "error") ready.reject(new Error(event.error || state.error || "unexpected interpret error"));
  });
  return {
    wait(starting) {
      starting.then(
        () => ready.reject(new Error("Subtitle playback exited before emitting a line")),
        err => ready.reject(err),
      );
      return ready.promise.finally(() => {
        clearTimeout(timer);
        unsub();
      });
    },
  };
}

// Initial originalAudioOn when TTS is enabled
{
  const fake = createFakeVideo();
  const enteredRun = Promise.withResolvers();
  let wantOriginalAudio = null;
  const ctrl = new InterpretController({
    video: fake.controllerVideo,
    run: (opts) => {
      wantOriginalAudio = opts.wantOriginalAudio;
      enteredRun.resolve();
      return new Promise((_, reject) => {
        opts.signal.addEventListener(
          "abort",
          () => reject(Object.assign(new Error("aborted"), { name: "AbortError" })),
          { once: true },
        );
      });
    },
  });
  const events = captureEvents(ctrl);
  const starting = ctrl.start({
    tab,
    settings: { tts: { preset: "custom", baseUrl: "http://127.0.0.1:7860" } },
  });
  starting.then(
    () => enteredRun.reject(new Error("start() settled before invoking run()")),
    err => enteredRun.reject(err),
  );
  const task = ctrl.getTask(tab.id);
  await enteredRun.promise;

  const startedEvent = events.find(({ event }) => event.type === "started");
  assert(startedEvent, "expected started event when TTS is enabled");
  assert.strictEqual(startedEvent.state.fsmState, InterpretState.RUNNING);
  assert.strictEqual(startedEvent.state.originalAudioOn, false);
  assert.strictEqual(ctrl.getState(tab.id).originalAudioOn, false);
  assert.strictEqual(ctrl.originalAudioOn, false);
  assert.strictEqual(wantOriginalAudio(), false);

  await ctrl.stop(tab.id);
  await starting;

  assert.strictEqual(task.originalAudioOn, true);
  assert.strictEqual(ctrl.getState(tab.id).originalAudioOn, true);
  assert.strictEqual(ctrl.originalAudioOn, true);
  assertTaskCleared(ctrl, task);
  console.log("  PASS: Initial originalAudioOn is false when TTS is enabled and resets on stop");
}

// Initial originalAudioOn when TTS is disabled (off, whitespace baseUrl, omitted settings)
{
  const disabledCases = [
    { label: "preset off with empty baseUrl", startArgs: { tab, settings: { tts: { preset: "off", baseUrl: "" } } }, finishMode: "stop" },
    { label: "whitespace-only baseUrl", startArgs: { tab, settings: { tts: { preset: "custom", baseUrl: "   " } } }, finishMode: "resolve" },
    { label: "omitted settings", startArgs: { tab }, finishMode: "stop" },
  ];
  for (const { label, startArgs, finishMode } of disabledCases) {
    const fake = createFakeVideo();
    const enteredRun = Promise.withResolvers();
    const finishRun = Promise.withResolvers();
    let wantOriginalAudio = null;
    const ctrl = new InterpretController({
      video: fake.controllerVideo,
      run: (opts) => {
        wantOriginalAudio = opts.wantOriginalAudio;
        enteredRun.resolve();
        return new Promise((resolve, reject) => {
          opts.signal.addEventListener(
            "abort",
            () => reject(Object.assign(new Error("aborted"), { name: "AbortError" })),
            { once: true },
          );
          finishRun.promise.then(resolve, reject);
        });
      },
    });
    const events = captureEvents(ctrl);
    const starting = ctrl.start(startArgs);
    starting.then(
      () => enteredRun.reject(new Error(`start() settled before invoking run() (${label})`)),
      err => enteredRun.reject(err),
    );
    const task = ctrl.getTask(tab.id);
    await enteredRun.promise;

    const startedEvent = events.find(({ event }) => event.type === "started");
    assert(startedEvent, `expected started event for ${label}`);
    assert.strictEqual(startedEvent.state.fsmState, InterpretState.RUNNING);
    assert.strictEqual(startedEvent.state.originalAudioOn, true);
    assert.strictEqual(ctrl.getState(tab.id).originalAudioOn, true);
    assert.strictEqual(ctrl.originalAudioOn, true);
    assert.strictEqual(wantOriginalAudio(), true);
    assert.strictEqual(fake.commands.includes("silence"), false);

    const toggled = await ctrl.toggleOriginalAudio(tab.id);
    assert.strictEqual(toggled, false);
    assert.strictEqual(ctrl.getState(tab.id).originalAudioOn, false);
    assert.strictEqual(ctrl.originalAudioOn, false);
    assert.strictEqual(wantOriginalAudio(), false);
    assert.strictEqual(fake.state.silenced, true);
    assert.deepStrictEqual(fake.commands.filter(cmd => cmd === "silence"), ["silence"]);

    if (finishMode === "stop") {
      await ctrl.stop(tab.id);
      await starting;
    } else {
      finishRun.resolve({ lines: [] });
      await starting;
    }

    assert.strictEqual(task.originalAudioOn, true);
    assert.strictEqual(ctrl.getState(tab.id).originalAudioOn, true);
    assert.strictEqual(ctrl.originalAudioOn, true);
    assertTaskCleared(ctrl, task);
    console.log(`  PASS: Initial originalAudioOn is true when TTS is disabled (${label}) and toggles/resets cleanly`);
  }
}

const subtitleArchive = {
  subtitleOnly: true,
  audioBlob: null,
  duration: 10,
  lines: [{ id: "l1", start: 0, end: 5, src: "Hello", zh: "你好" }],
};

// Subtitle-only playback: manual mute then immediate stop()
{
  const fake = createFakeVideo();
  const ctrl = new InterpretController({
    video: fake.controllerVideo,
    run: opts => playTimelineArchive(subtitleArchive, opts),
  });
  const events = captureEvents(ctrl);
  const ready = createSubtitleReadyGate(ctrl);
  const starting = ctrl.start({ tab, settings: { tts: { preset: "off", baseUrl: "" } } });
  const task = ctrl.getTask(tab.id);
  await ready.wait(starting);

  assert(
    events.some(({ event, state }) => event.type === "status" && state.message === "正在显示已缓存的中文字幕"),
    "expected cached subtitle status event",
  );
  assert.strictEqual(ctrl.getState(tab.id).originalAudioOn, true);
  assert.strictEqual(fake.commands.includes("silence"), false);
  assert.strictEqual(fake.commands.includes("restore"), false);

  const next = await ctrl.toggleOriginalAudio(tab.id);
  assert.strictEqual(next, false);
  assert.strictEqual(fake.state.silenced, true);
  assert(fake.commands.includes("silence"), "toggleOriginalAudio should send silence");

  await ctrl.stop(tab.id);
  await starting;

  const silenceIdx = fake.commands.indexOf("silence");
  const restoreIdx = fake.commands.indexOf("restore");
  const unwatchIdx = fake.commands.indexOf("unwatch");
  assert(silenceIdx !== -1, "expected silence command");
  assert(restoreIdx > silenceIdx, "expected restore after silence");
  assert(unwatchIdx > fake.commands.lastIndexOf("restore"), "expected restore before unwatch");
  assert.strictEqual(fake.state.silenced, false);
  assert.strictEqual(ctrl.getState(tab.id).originalAudioOn, true);
  assertTaskCleared(ctrl, task);
  console.log("  PASS: Subtitle-only playback restores manually muted audio on immediate stop");
}

// Subtitle-only playback: manual mute then natural video end
{
  const fake = createFakeVideo();
  const ctrl = new InterpretController({
    video: fake.controllerVideo,
    run: opts => playTimelineArchive(subtitleArchive, opts),
  });
  const events = captureEvents(ctrl);
  const ready = createSubtitleReadyGate(ctrl);
  const starting = ctrl.start({ tab, settings: { tts: { preset: "off", baseUrl: "" } } });
  const task = ctrl.getTask(tab.id);
  await ready.wait(starting);

  assert(
    events.some(({ event, state }) => event.type === "status" && state.message === "正在显示已缓存的中文字幕"),
    "expected cached subtitle status event",
  );
  assert.strictEqual(ctrl.getState(tab.id).originalAudioOn, true);
  assert.strictEqual(fake.commands.includes("silence"), false);
  assert.strictEqual(fake.commands.includes("restore"), false);

  const next = await ctrl.toggleOriginalAudio(tab.id);
  assert.strictEqual(next, false);
  assert.strictEqual(fake.state.silenced, true);
  assert(fake.commands.includes("silence"), "toggleOriginalAudio should send silence");

  fake.state.ended = true;
  await starting;

  const silenceIdx = fake.commands.indexOf("silence");
  const restoreIdx = fake.commands.indexOf("restore");
  const unwatchIdx = fake.commands.indexOf("unwatch");
  assert(silenceIdx !== -1, "expected silence command");
  assert(restoreIdx > silenceIdx, "expected restore after silence");
  assert(unwatchIdx > fake.commands.lastIndexOf("restore"), "expected restore before unwatch");
  assert.strictEqual(fake.state.silenced, false);
  assert.strictEqual(ctrl.getState(tab.id).originalAudioOn, true);
  assertTaskCleared(ctrl, task);
  console.log("  PASS: Subtitle-only playback restores manually muted audio on natural video end");
}

// Subtitle-only playback: unmuted stop and unmuted natural end emit zero silence/restore calls
{
  for (const mode of ["stop", "ended"]) {
    const fake = createFakeVideo();
    const ctrl = new InterpretController({
      video: fake.controllerVideo,
      run: opts => playTimelineArchive(subtitleArchive, opts),
    });
    const events = captureEvents(ctrl);
    const ready = createSubtitleReadyGate(ctrl);
    const starting = ctrl.start({ tab, settings: { tts: { preset: "off", baseUrl: "" } } });
    const task = ctrl.getTask(tab.id);
    await ready.wait(starting);

    assert(
      events.some(({ event, state }) => event.type === "status" && state.message === "正在显示已缓存的中文字幕"),
      `expected cached subtitle status event (${mode})`,
    );
    assert.strictEqual(ctrl.getState(tab.id).originalAudioOn, true);
    assert.strictEqual(fake.state.silenced, false);

    if (mode === "stop") {
      await ctrl.stop(tab.id);
      await starting;
    } else {
      fake.state.ended = true;
      await starting;
    }

    assert.strictEqual(fake.commands.includes("silence"), false, `unmuted subtitle ${mode} must not call silence`);
    assert.strictEqual(fake.commands.includes("restore"), false, `unmuted subtitle ${mode} must not call restore`);
    assert(fake.commands.includes("unwatch"), `unmuted subtitle ${mode} must call unwatch`);
    assert.strictEqual(fake.state.silenced, false);
    assert.strictEqual(ctrl.getState(tab.id).originalAudioOn, true);
    assertTaskCleared(ctrl, task);
  }
  console.log("  PASS: Unmuted subtitle-only playback sends zero silence/restore calls on stop and natural end");
}

// Direct playTimelineArchive without wantOriginalAudio when video("state") reports silenced: true
{
  const fake = createFakeVideo({ silenced: true });
  const abort = new AbortController();
  const events = [];
  const lineReady = Promise.withResolvers();
  const timer = setTimeout(() => lineReady.reject(new Error("Direct subtitle playback did not emit a line")), 3000);
  timer.unref?.();
  const playing = playTimelineArchive(subtitleArchive, {
    video: fake.video,
    signal: abort.signal,
    onEvent: (ev) => {
      events.push(ev);
      if (ev.type === "line") lineReady.resolve();
    },
  });
  playing.then(
    () => lineReady.reject(new Error("Direct subtitle playback exited before emitting a line")),
    err => lineReady.reject(err),
  );
  try {
    await lineReady.promise;
  } catch (err) {
    abort.abort();
    throw err;
  } finally {
    clearTimeout(timer);
  }

  assert(
    events.some(ev => ev.type === "status" && ev.message === "正在显示已缓存的中文字幕"),
    "expected cached subtitle status event",
  );
  assert.strictEqual(fake.commands.includes("silence"), false);

  fake.state.ended = true;
  const result = await playing;

  const restoreIdx = fake.commands.indexOf("restore");
  const unwatchIdx = fake.commands.indexOf("unwatch");
  assert.strictEqual(result.complete, true);
  assert.strictEqual(fake.commands.includes("silence"), false, "direct subtitle playback must never call silence");
  assert(restoreIdx !== -1, "expected restore when video state reports silenced");
  assert(unwatchIdx > fake.commands.lastIndexOf("restore"), "expected restore before unwatch");
  assert.strictEqual(fake.state.silenced, false);
  console.log("  PASS: Direct playTimelineArchive restores silenced player state before unwatch without wantOriginalAudio");
}

// Stopping an unmuted subtitle-only replay and immediately starting a replacement task must not emit a false restore
{
  const pendingState = Promise.withResolvers();
  const stateStarted = Promise.withResolvers();
  const replacementRunEntered = Promise.withResolvers();
  const commands = [];
  let stateCallCount = 0;
  let paused = false;
  let runCallCount = 0;
  const ctrl = new InterpretController({
    video: async (_tabId, cmd, arg) => {
      commands.push(cmd);
      if (cmd === "control") {
        paused = arg?.action === "pause";
        return { ok: true, paused };
      }
      if (cmd === "state") {
        stateCallCount++;
        // Calls 1 & 2 belong to Task 1 prep; call 3 is Task 1's first playSubtitleTimeline poll.
        if (stateCallCount === 3) {
          stateStarted.resolve();
          return pendingState.promise;
        }
        return { ok: true, paused, currentTime: 0, ended: false, silenced: false };
      }
      return { ok: true };
    },
    run: (opts) => {
      runCallCount++;
      if (runCallCount === 1) return playTimelineArchive(subtitleArchive, opts);
      replacementRunEntered.resolve();
      return new Promise((_, reject) => {
        opts.signal.addEventListener(
          "abort",
          () => reject(Object.assign(new Error("aborted"), { name: "AbortError" })),
          { once: true },
        );
      });
    },
  });

  const ttsOff = { tts: { preset: "off", baseUrl: "" } };
  const firstStart = ctrl.start({ tab, settings: ttsOff });
  await stateStarted.promise;

  const firstStop = ctrl.stop(tab.id);
  const replacementStart = ctrl.start({ tab, settings: ttsOff });
  await replacementRunEntered.promise;

  // Task 1's stale state poll resolves after replacement owns the tab; must not trigger a false restore.
  pendingState.resolve({ ok: true, paused: false, currentTime: 0, ended: false, silenced: true });
  await Promise.all([firstStart, firstStop]);

  assert.strictEqual(commands.includes("restore"), false, "superseded unmuted subtitle task must not emit false restore");

  await ctrl.stop(tab.id);
  await replacementStart;
  assert.strictEqual(commands.includes("restore"), false);
  console.log("  PASS: Superseded unmuted subtitle-only task does not emit a false restore");
}

console.log("All InterpretController tests passed successfully!");
