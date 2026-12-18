import assert from "node:assert";
import { InterpretController, InterpretState } from "../lib/interpret-controller.js";
import { createInterpretHost } from "../lib/interpret-host.js";
import { INTERPRET_EVENT, INTERPRET_VIDEO, toMessage } from "../lib/interpret-messages.js";
import { playTimelineArchive } from "../lib/timeline-archive.js";
import { plVideo } from "../lib/video-pick.js";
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
  const firstTask = ctrl.getTask(tab.id);
  await stateStarted.promise;

  const firstStop = ctrl.stop(tab.id);
  const replacementStart = ctrl.start({ tab, settings: ttsOff });
  assert.notStrictEqual(ctrl.getTask(tab.id), firstTask);
  assert.strictEqual(runCallCount, 1);
  await Promise.resolve();
  assert.strictEqual(runCallCount, 1, "replacement must wait for prev.settled before running");

  // Task 1's stale state poll resolves after replacement owns the tab; must not trigger a false restore.
  pendingState.resolve({ ok: true, paused: false, currentTime: 0, ended: false, silenced: true });
  await Promise.all([firstStart, firstStop]);
  await replacementRunEntered.promise;

  assert.strictEqual(commands.includes("restore"), false, "superseded unmuted subtitle task must not emit false restore");

  await ctrl.stop(tab.id);
  await replacementStart;
  assert.strictEqual(commands.includes("restore"), false);
  console.log("  PASS: Superseded unmuted subtitle-only task does not emit a false restore");
}

// 4a-1. Same-tab SPA replacement: in-flight delayed restore/unwatch on manual-muted subtitle-only replay replaced by TTS-on task
{
  const ttsOff = { tts: { preset: "off", baseUrl: "" } };
  const ttsOn = { tts: { preset: "custom", baseUrl: "http://127.0.0.1:7860" } };
  const restoreEntered = Promise.withResolvers();
  const pendingRestore = Promise.withResolvers();
  const task2Ready = Promise.withResolvers();
  const calls = [];
  const timeline = [];
  let paused = false;
  let silenced = false;
  let activeWatchOwner = null;
  let delayNextRestore = false;
  let task1WatchId = null;
  let task2WatchId = null;
  let staleVideo = null;
  let runCallCount = 0;
  let task2EnteredRun = false;

  const ctrl = new InterpretController({
    video: async (_tabId, cmd, arg) => {
      calls.push({ cmd, arg });
      if (cmd === "control") {
        paused = arg?.action === "pause";
        return { ok: true, paused, currentTime: 0, ended: false, silenced };
      }
      if (cmd === "watch") {
        activeWatchOwner = arg?.watchId || null;
        if (!task1WatchId) task1WatchId = activeWatchOwner;
        else task2WatchId = activeWatchOwner;
        timeline.push(`watch:${activeWatchOwner}`);
        return { ok: true };
      }
      if (cmd === "unwatch") {
        timeline.push(`unwatch:${arg?.watchId || ""}`);
        if (!arg?.watchId || activeWatchOwner === arg.watchId) activeWatchOwner = null;
        return { ok: true };
      }
      if (cmd === "silence") {
        silenced = true;
        timeline.push("silence");
        return { ok: true, silenced };
      }
      if (cmd === "restore") {
        if (delayNextRestore) {
          delayNextRestore = false;
          timeline.push("restore:start");
          restoreEntered.resolve();
          const res = await pendingRestore.promise;
          silenced = false;
          timeline.push("restore:end");
          return res;
        }
        silenced = false;
        timeline.push("restore");
        return { ok: true, silenced };
      }
      return { ok: true, paused, currentTime: 0, ended: false, silenced };
    },
    run: (opts) => {
      runCallCount++;
      if (runCallCount === 1) {
        staleVideo = opts.video;
        return playTimelineArchive(subtitleArchive, opts);
      }
      task2EnteredRun = true;
      return (async () => {
        await opts.video("watch", { initiallyPlaying: true });
        await opts.video("silence");
        task2Ready.resolve();
        try {
          await new Promise((_, reject) => {
            if (opts.signal.aborted) {
              reject(Object.assign(new Error("aborted"), { name: "AbortError" }));
            } else {
              opts.signal.addEventListener(
                "abort",
                () => reject(Object.assign(new Error("aborted"), { name: "AbortError" })),
                { once: true },
              );
            }
          });
        } finally {
          await opts.video("restore").catch(() => {});
          await opts.video("unwatch").catch(() => {});
        }
      })();
    },
  });

  const ready = createSubtitleReadyGate(ctrl);
  const firstStart = ctrl.start({ tab, settings: ttsOff });
  const firstTask = ctrl.getTask(tab.id);
  await ready.wait(firstStart);

  assert.strictEqual(await ctrl.toggleOriginalAudio(tab.id), false);
  assert.strictEqual(silenced, true);
  assert(typeof task1WatchId === "string" && task1WatchId.length > 0, "expected Task 1 watchId");
  assert.strictEqual(activeWatchOwner, task1WatchId);

  delayNextRestore = true;
  const firstStop = ctrl.stop(tab.id);
  await restoreEntered.promise;

  const callsBeforeReplace = calls.length;
  const replacementStart = ctrl.start({ tab, settings: ttsOn });
  replacementStart.then(
    () => task2Ready.reject(new Error("Task 2 exited before completing watch + silence")),
    err => task2Ready.reject(err),
  );
  const task2 = ctrl.getTask(tab.id);
  assert.notStrictEqual(task2, firstTask, "Task 2 must take ownership immediately");
  assert.strictEqual(task2EnteredRun, false);
  await new Promise(resolve => setTimeout(resolve, 15));
  assert.strictEqual(task2EnteredRun, false, "Task 2 must not enter run while prev.settled is pending");
  assert.strictEqual(calls.length, callsBeforeReplace, "Task 2 must not call pick/watch/silence before prev.settled");

  pendingRestore.resolve({ ok: true });
  await Promise.all([firstStart, firstStop]);
  await task2Ready.promise;

  const restoreEndIdx = timeline.indexOf("restore:end");
  const task2WatchIdx = timeline.indexOf(`watch:${task2WatchId}`);
  const task2SilenceIdx = timeline.lastIndexOf("silence");
  assert(restoreEndIdx !== -1, "expected Task 1 restore to finish");
  assert(task2WatchIdx > restoreEndIdx, "Task 1 restore must complete strictly before Task 2 watch");
  assert(task2SilenceIdx > task2WatchIdx, "Task 2 silence must run after Task 2 watch");
  assert.strictEqual(
    timeline.slice(task2SilenceIdx + 1).some(ev => ev.startsWith("restore")),
    false,
    "zero restore calls may occur after Task 2 silenced",
  );
  assert.strictEqual(
    calls.some(c => c.cmd === "unwatch"),
    false,
    "Task 1 delayed unwatch must be blocked by ownership guard and never reach this.video",
  );
  assert(typeof task2WatchId === "string" && task2WatchId.length > 0, "expected Task 2 watchId");
  assert.notStrictEqual(task2WatchId, task1WatchId, "Task 2 must receive a distinct watchId");
  assert.strictEqual(activeWatchOwner, task2WatchId, "Task 2 must remain the active watch owner");
  assert.strictEqual(silenced, true, "Task 2 must remain silenced");
  assert.strictEqual(ctrl.getState(tab.id).originalAudioOn, false);

  assert.strictEqual(typeof staleVideo, "function");
  const callsBeforeStale = calls.length;
  assert.deepStrictEqual(await staleVideo("restore"), { ok: true, stale: true });
  assert.deepStrictEqual(await staleVideo("unwatch"), { ok: true, stale: true });
  assert.deepStrictEqual(await staleVideo("silence"), { ok: true, stale: true });
  assert.deepStrictEqual(await staleVideo("watch"), { ok: true, stale: true });
  assert.deepStrictEqual(await staleVideo("control", { action: "pause" }), { ok: true, stale: true });
  assert.deepStrictEqual(await staleVideo("seek", { seconds: 0 }), { ok: true, stale: true });
  assert.strictEqual(calls.length, callsBeforeStale, "stale video calls must never reach this.video");
  assert.strictEqual(silenced, true);
  assert.strictEqual(activeWatchOwner, task2WatchId);

  await ctrl.stop(tab.id);
  await replacementStart;

  const unwatchCalls = calls.filter(c => c.cmd === "unwatch");
  assert.strictEqual(unwatchCalls.length, 1, "only Task 2 unwatch should reach this.video");
  assert.strictEqual(unwatchCalls[0].arg?.watchId, task2WatchId);
  assert.strictEqual(activeWatchOwner, null);
  assert.strictEqual(silenced, false);
  assertTaskCleared(ctrl, task2);
  console.log("  PASS: Same-tab SPA replacement guards delayed restore/unwatch and stale video calls");
}

// 4a-2. Superseded muted task skips its own restore, then new TTS-off / subtitleOnly replacement restores original audio before RUNNING
{
  const ttsOff = { tts: { preset: "off", baseUrl: "" } };
  const ttsOn = { tts: { preset: "custom", baseUrl: "http://127.0.0.1:7860" } };
  const replacementCases = [
    { label: "TTS off", startArgs: { tab, settings: ttsOff } },
    { label: "subtitleOnly with TTS enabled", startArgs: { tab, settings: ttsOn, subtitleOnly: true } },
  ];

  for (const { label, startArgs } of replacementCases) {
    const suspendedStateEntered = Promise.withResolvers();
    const pendingState = Promise.withResolvers();
    const task2RunEntered = Promise.withResolvers();
    const calls = [];
    const trace = [];
    let paused = false;
    let silenced = false;
    let suspendNextState = false;
    let runCallCount = 0;
    let task2 = null;
    let task2WantOriginalAudio = null;
    let silencedAtTask2Run = null;
    let originalAudioAtTask2Run = null;

    const ctrl = new InterpretController({
      video: async (_tabId, cmd, arg) => {
        calls.push({ cmd, arg });
        if (cmd === "control") {
          paused = arg?.action === "pause";
          return { ok: true, paused, currentTime: 0, ended: false, silenced };
        }
        if (cmd === "silence") {
          silenced = true;
          trace.push("video:silence");
          return { ok: true, silenced };
        }
        if (cmd === "restore") {
          silenced = false;
          trace.push(`video:restore:${ctrl.getTask(tab.id)?.fsmState || "none"}`);
          return { ok: true, silenced };
        }
        if (cmd === "unwatch") {
          trace.push(`video:unwatch:${arg?.watchId || ""}`);
          return { ok: true };
        }
        if (cmd === "state") {
          if (suspendNextState) {
            suspendNextState = false;
            suspendedStateEntered.resolve();
            return pendingState.promise;
          }
          return { ok: true, paused, currentTime: 0, ended: false, silenced };
        }
        if (cmd === "pick") {
          trace.push(`video:pick:${ctrl.getTask(tab.id) === task2 ? "task2" : "task1"}`);
        }
        return { ok: true, paused, currentTime: 0, ended: false, silenced };
      },
      run: (opts) => {
        runCallCount++;
        if (runCallCount === 1) return playTimelineArchive(subtitleArchive, opts);
        task2WantOriginalAudio = opts.wantOriginalAudio;
        silencedAtTask2Run = silenced;
        originalAudioAtTask2Run = ctrl.getState(tab.id).originalAudioOn;
        trace.push("run:task2");
        task2RunEntered.resolve();
        return new Promise((_, reject) => {
          opts.signal.addEventListener(
            "abort",
            () => reject(Object.assign(new Error("aborted"), { name: "AbortError" })),
            { once: true },
          );
        });
      },
    });

    ctrl.subscribe((event) => {
      if (event.type === "started") {
        trace.push(`event:started:${ctrl.getTask(tab.id) === task2 ? "task2" : "task1"}`);
      }
    });

    const ready = createSubtitleReadyGate(ctrl);
    const firstStart = ctrl.start({ tab, settings: ttsOff });
    const firstTask = ctrl.getTask(tab.id);
    await ready.wait(firstStart);

    assert.strictEqual(await ctrl.toggleOriginalAudio(tab.id), false);
    assert.strictEqual(silenced, true);

    suspendNextState = true;
    await suspendedStateEntered.promise;

    const firstStop = ctrl.stop(tab.id);
    const replacementStart = ctrl.start(startArgs);
    replacementStart.then(
      () => task2RunEntered.reject(new Error(`Task 2 exited before entering run (${label})`)),
      err => task2RunEntered.reject(err),
    );
    task2 = ctrl.getTask(tab.id);
    assert.notStrictEqual(task2, firstTask);
    assert.strictEqual(runCallCount, 1);

    // Task 1 wakes after Task 2 already owns the tab; its restore & unwatch are skipped as stale.
    pendingState.resolve({ ok: true, paused, currentTime: 0, ended: false, silenced });
    await Promise.all([firstStart, firstStop]);
    await task2RunEntered.promise;

    const task2PickIdx = trace.indexOf("video:pick:task2");
    const restoreIdx = trace.indexOf(`video:restore:${InterpretState.PREPARING}`);
    const task2StartedIdx = trace.indexOf("event:started:task2");
    const task2RunIdx = trace.indexOf("run:task2");
    assert.strictEqual(calls.filter(c => c.cmd === "restore").length, 1, `expected exactly one pre-RUNNING restore (${label})`);
    assert.strictEqual(calls.some(c => c.cmd === "unwatch"), false, `superseded Task 1 unwatch must be skipped (${label})`);
    assert(task2PickIdx !== -1 && restoreIdx > task2PickIdx, `restore must occur during Task 2 preparation (${label})`);
    assert(task2StartedIdx > restoreIdx, `restore must complete before Task 2 enters RUNNING (${label})`);
    assert(task2RunIdx > task2StartedIdx, `Task 2 run must follow started event (${label})`);
    assert.strictEqual(silencedAtTask2Run, false);
    assert.strictEqual(originalAudioAtTask2Run, true);
    assert.strictEqual(silenced, false);
    assert.strictEqual(ctrl.getState(tab.id).originalAudioOn, true);
    assert.strictEqual(task2WantOriginalAudio(), true);

    await ctrl.stop(tab.id);
    await replacementStart;
    assertTaskCleared(ctrl, task2);
  }
  console.log("  PASS: Replacement TTS-off / subtitleOnly task restores muted audio before RUNNING when superseded task skipped cleanup");
}

// 4a-3. Direct video-pick.js plVideo watchId ownership protection
{
  const globalKeys = [
    "document",
    "window",
    "__plLiveWatch",
    "__plSelectedPlayer",
    "__plVideoIndex",
    "__plVideoCount",
    "__plAudioTap",
    "__plSiMute",
  ];
  const savedGlobals = new Map(
    globalKeys.map(key => [key, { existed: Object.hasOwn(globalThis, key), value: globalThis[key] }]),
  );

  try {
    for (const key of globalKeys) delete globalThis[key];

    const listeners = new Map();
    const listenerCount = () => {
      let total = 0;
      for (const set of listeners.values()) total += set.size;
      return total;
    };
    const videoEl = {
      tagName: "VIDEO",
      offsetWidth: 640,
      offsetHeight: 360,
      videoWidth: 640,
      videoHeight: 360,
      className: "html5-main-video",
      duration: 120,
      currentTime: 1,
      paused: false,
      ended: false,
      readyState: 4,
      isConnected: true,
      closest: () => null,
      addEventListener(type, fn) {
        if (!listeners.has(type)) listeners.set(type, new Set());
        listeners.get(type).add(fn);
      },
      removeEventListener(type, fn) {
        listeners.get(type)?.delete(fn);
      },
    };
    globalThis.document = { querySelectorAll: () => [videoEl] };
    globalThis.window = {
      getComputedStyle: () => ({ display: "block", visibility: "visible", opacity: "1" }),
    };

    assert.deepStrictEqual(plVideo("watch", { initiallyPlaying: true, watchId: "7:1" }), { ok: true });
    assert.strictEqual(globalThis.__plLiveWatch?.owner, "7:1");
    assert.strictEqual(listenerCount(), 3);

    assert.deepStrictEqual(plVideo("watch", { initiallyPlaying: true, watchId: "7:2" }), { ok: true });
    assert.strictEqual(globalThis.__plLiveWatch?.owner, "7:2");
    assert.strictEqual(listenerCount(), 3);

    assert.deepStrictEqual(plVideo("unwatch", { watchId: "7:1" }), { ok: true, skipped: true });
    assert.strictEqual(globalThis.__plLiveWatch?.owner, "7:2");
    assert.strictEqual(listenerCount(), 3);

    assert.deepStrictEqual(plVideo("unwatch", { watchId: "7:2" }), { ok: true });
    assert.strictEqual(globalThis.__plLiveWatch, undefined);
    assert.strictEqual(listenerCount(), 0);

    // Legacy compatibility: unwatch without watchId still tears down the active watch
    assert.deepStrictEqual(plVideo("watch", { initiallyPlaying: true, watchId: "7:3" }), { ok: true });
    assert.strictEqual(globalThis.__plLiveWatch?.owner, "7:3");
    assert.strictEqual(listenerCount(), 3);
    assert.deepStrictEqual(plVideo("unwatch"), { ok: true });
    assert.strictEqual(globalThis.__plLiveWatch, undefined);
    assert.strictEqual(listenerCount(), 0);
  } finally {
    for (const [key, { existed, value }] of savedGlobals) {
      if (existed) globalThis[key] = value;
      else delete globalThis[key];
    }
  }
  console.log("  PASS: plVideo watchId ownership protects active watch from stale unwatch while preserving legacy unwatch");
}

// 4b. subtitleOnly: true keeps originalAudioOn true even when TTS is enabled
{
  const fake = createFakeVideo();
  const enteredRun = Promise.withResolvers();
  let wantOriginalAudio = null;
  let receivedSubtitleOnly = null;
  const ctrl = new InterpretController({
    video: fake.controllerVideo,
    run: (opts) => {
      wantOriginalAudio = opts.wantOriginalAudio;
      receivedSubtitleOnly = opts.subtitleOnly;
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
    subtitleOnly: true,
  });
  starting.then(
    () => enteredRun.reject(new Error("start() settled before invoking run()")),
    err => enteredRun.reject(err),
  );
  const task = ctrl.getTask(tab.id);
  await enteredRun.promise;

  const startedEvent = events.find(({ event }) => event.type === "started");
  assert(startedEvent, "expected started event when subtitleOnly is true with TTS enabled");
  assert.strictEqual(startedEvent.state.fsmState, InterpretState.RUNNING);
  assert.strictEqual(startedEvent.state.originalAudioOn, true);
  assert.strictEqual(receivedSubtitleOnly, true);
  assert.strictEqual(ctrl.getState(tab.id).originalAudioOn, true);
  assert.strictEqual(ctrl.originalAudioOn, true);
  assert.strictEqual(wantOriginalAudio(), true);
  assert.strictEqual(fake.commands.includes("silence"), false);

  const toggled = await ctrl.toggleOriginalAudio(tab.id);
  assert.strictEqual(toggled, false);
  assert.strictEqual(fake.state.silenced, true);
  assert.deepStrictEqual(fake.commands.filter(cmd => cmd === "silence"), ["silence"]);
  assert.strictEqual(ctrl.getState(tab.id).originalAudioOn, false);
  assert.strictEqual(ctrl.originalAudioOn, false);
  assert.strictEqual(wantOriginalAudio(), false);

  await ctrl.stop(tab.id);
  await starting;

  assert.strictEqual(task.originalAudioOn, true);
  assert.strictEqual(ctrl.getState(tab.id).originalAudioOn, true);
  assert.strictEqual(ctrl.originalAudioOn, true);
  assertTaskCleared(ctrl, task);
  console.log("  PASS: subtitleOnly: true keeps originalAudioOn true with TTS enabled and toggles/resets cleanly");
}

// 4c. Replacement failing during PREPARING still cleans up superseded muted task's restore and unwatch
{
  const stateStarted = Promise.withResolvers();
  const pendingState = Promise.withResolvers();
  const log = [];
  let paused = false;
  let silenced = false;
  let activeWatchOwner = null;
  let task1WatchId = null;
  let pickCount = 0;
  let stateCount = 0;
  let suspendNextState = false;

  const ctrl = new InterpretController({
    video: async (_tabId, cmd, arg) => {
      log.push({ cmd, arg: arg ? { ...arg } : undefined });
      if (cmd === "pick") {
        pickCount++;
        if (pickCount === 2) throw new Error("no video on new SPA page");
        return { ok: true };
      }
      if (cmd === "watch") {
        activeWatchOwner = arg?.watchId || null;
        if (!task1WatchId) task1WatchId = activeWatchOwner;
        return { ok: true };
      }
      if (cmd === "unwatch") {
        if (!arg?.watchId || !activeWatchOwner || activeWatchOwner === arg.watchId) {
          activeWatchOwner = null;
        }
        return { ok: true };
      }
      if (cmd === "silence") {
        silenced = true;
        return { ok: true };
      }
      if (cmd === "restore") {
        silenced = false;
        return { ok: true };
      }
      if (cmd === "control") {
        paused = arg?.action === "pause";
        return { ok: true, paused };
      }
      if (cmd === "state") {
        stateCount++;
        if (suspendNextState) {
          suspendNextState = false;
          stateStarted.resolve();
          return pendingState.promise;
        }
        return { ok: true, paused, currentTime: 0, ended: false, silenced };
      }
      return { ok: true };
    },
    run: (opts) => playTimelineArchive(subtitleArchive, opts),
  });

  const ttsOff = { tts: { preset: "off", baseUrl: "" } };
  const readyGate = createSubtitleReadyGate(ctrl);
  const firstStart = ctrl.start({ tab, settings: ttsOff });
  await readyGate.wait(firstStart);

  assert.strictEqual(await ctrl.toggleOriginalAudio(tab.id), false);
  assert.strictEqual(silenced, true);
  assert(task1WatchId, "expected task 1 watchId");

  suspendNextState = true;
  await stateStarted.promise;

  const firstStop = ctrl.stop(tab.id);
  const failedReplacementStart = ctrl.start({ tab, settings: ttsOff });
  const failedTask = ctrl.getTask(tab.id);

  pendingState.resolve({ ok: true, paused: false, currentTime: 0, ended: false, silenced: true });
  await Promise.all([firstStart, firstStop, failedReplacementStart]);

  assert.strictEqual(silenced, false, "failed replacement must restore superseded task's muted audio");
  assert.strictEqual(activeWatchOwner, null, "failed replacement must dispose superseded task's watch");
  assert(log.some(entry => entry.cmd === "restore"), "expected fallback restore call");
  assert(
    log.some(entry => entry.cmd === "unwatch" && entry.arg?.watchId === task1WatchId),
    "expected fallback unwatch with superseded task's watchId",
  );
  assertTaskCleared(ctrl, failedTask);
  console.log("  PASS: Failed replacement during PREPARING cleans up superseded task's suppressed restore and watch");
}

console.log("All InterpretController tests passed successfully!");
