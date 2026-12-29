import assert from "node:assert/strict";
import { JSDOM } from "jsdom";
import {
  createRunSteeringController,
  shouldNarrowCapsuleOnSteer,
} from "../lib/agent/run-steering.js";
import { bindPanicStop, createPanicStopHandler } from "../sidepanel/panic-stop.js";
import {
  createSessionRecord,
  resetSessionStoreForTest,
} from "../sidepanel/session-store.js";

function escapeEvent(overrides = {}) {
  return {
    key: "Escape",
    isComposing: false,
    repeat: false,
    defaultPrevented: false,
    ...overrides,
  };
}

function makeController(overrides = {}) {
  const outer = overrides.outer || new AbortController();
  const epochChanges = [];
  const phaseChanges = [];
  const controller = createRunSteeringController({
    sessionId: "sess-steer",
    runNonce: "run-1",
    outerSignal: outer.signal,
    maxQueueSize: overrides.maxQueueSize,
    onEpochChange: (epoch, steer) => {
      epochChanges.push({ epoch, steer });
      overrides.onEpochChange?.(epoch, steer);
    },
    onPhaseChange: (phase) => {
      phaseChanges.push(phase);
      overrides.onPhaseChange?.(phase);
    },
  });
  return { controller, outer, epochChanges, phaseChanges };
}

function steerIds(list) {
  return (list || []).map((item) => item.id);
}

// --- Steering queue & epoch bump without killing outer controller ---
{
  const { controller, outer, epochChanges } = makeController();
  const first = controller.beginEpoch();
  assert.equal(first.epoch, 1);
  assert.equal(first.signal.aborted, false);
  assert.equal(outer.signal.aborted, false);

  const accepted = controller.submitSteer({ id: "s1", text: "改一下标题" });
  assert.equal(accepted.accepted, true);
  assert.equal(accepted.epoch, 2);
  assert.equal(outer.signal.aborted, false);
  assert.equal(first.signal.aborted, true);
  assert.equal(epochChanges.length, 1);
  assert.equal(epochChanges[0].epoch, 2);
  assert.equal(epochChanges[0].steer?.id, "s1");
  assert.equal(epochChanges[0].steer?.text, "改一下标题");

  const duplicate = controller.submitSteer({ id: "s1", text: "再改一次" });
  assert.equal(duplicate.accepted, false);

  const empty = controller.submitSteer({ id: "s-empty", text: "" });
  assert.equal(empty.accepted, false);

  const next = controller.beginEpoch();
  assert.equal(next.epoch, 2);
  assert.equal(next.signal.aborted, false);
  assert.equal(outer.signal.aborted, false);

  outer.abort();
  assert.equal(next.signal.aborted, true);
}

{
  const { controller } = makeController({ maxQueueSize: 2 });
  controller.beginEpoch();
  assert.equal(controller.submitSteer({ id: "q1", text: "第一条" }).accepted, true);
  assert.equal(controller.submitSteer({ id: "q2", text: "第二条" }).accepted, true);
  const full = controller.submitSteer({ id: "q3", text: "第三条" });
  assert.equal(full.accepted, false);

  const drained = controller.drainPendingSteers();
  assert.deepEqual(steerIds(drained), ["q1", "q2"]);
  assert.deepEqual(steerIds(controller.drainPendingSteers()), []);
}

{
  const { controller, outer } = makeController();
  controller.beginEpoch();
  controller.submitSteer({ id: "s-wait", text: "先等一下" });
  controller.setWaitingDialog(true);
  assert.equal(controller.getState().phase, "waiting_dialog");
  controller.setWaitingDialog(false);
  const afterWait = controller.getState();
  assert.ok(afterWait.phase === "quiescing" || afterWait.pendingCount === 1);
  assert.equal(outer.signal.aborted, false);
}

// --- Seal-vs-steer race ---
{
  const { controller } = makeController();
  controller.beginEpoch();
  const sealed = controller.trySealCompletion();
  assert.deepEqual(sealed, { sealed: true });
  const late = controller.submitSteer({ id: "late", text: "完成后才来" });
  assert.equal(late.accepted, false);
  assert.equal(controller.getState().sealed, true);
}

{
  const { controller } = makeController();
  controller.beginEpoch();
  assert.equal(controller.submitSteer({ id: "race", text: "先改再完成" }).accepted, true);
  const raced = controller.trySealCompletion();
  assert.equal(raced.sealed, false);
  assert.equal(raced.pendingCount, 1);
  assert.equal(controller.getState().sealed, false);
  const drained = controller.drainPendingSteers();
  assert.deepEqual(steerIds(drained), ["race"]);
  const sealedAfterDrain = controller.trySealCompletion();
  assert.deepEqual(sealedAfterDrain, { sealed: true });
}

// --- Capsule narrowing detection ---
for (const phrase of [
  "别发",
  "不要发",
  "停",
  "取消",
  "不要删",
  "换个站点",
  "do not publish",
  "do not send",
  "cancel",
  "stop",
  "switch site",
]) {
  assert.equal(shouldNarrowCapsuleOnSteer(phrase).narrow, true, phrase);
}
assert.equal(shouldNarrowCapsuleOnSteer("把标题改成你好").narrow, false);

{
  const { controller } = makeController();
  controller.beginEpoch();
  const narrowed = controller.submitSteer({ id: "narrow-1", text: "别发" });
  assert.equal(narrowed.accepted, true);
  assert.equal(narrowed.shouldNarrowCapsule.narrow, true);
}

// --- Hard stop preserves drafts ---
{
  const { controller, outer } = makeController();
  const epoch = controller.beginEpoch();
  assert.equal(controller.submitSteer({ id: "draft-1", text: "保留这条草稿" }).accepted, true);
  const remaining = controller.requestHardStop("user");
  assert.ok(Array.isArray(remaining));
  assert.deepEqual(steerIds(remaining), ["draft-1"]);
  const stopping = controller.getState();
  assert.ok(stopping.phase === "stopping" || stopping.phase === "stopped");
  assert.equal(stopping.hardStopped, true);
  assert.equal(epoch.signal.aborted, true);
  assert.equal(outer.signal.aborted, false);
  outer.abort();
  assert.equal(outer.signal.aborted, true);

  controller.markStopped();
  const stopped = controller.getState();
  assert.equal(stopped.phase, "stopped");
  assert.equal(stopped.sessionId, "sess-steer");
  assert.equal(stopped.runNonce, "run-1");
}

// --- Panic stop: double-Esc vs held-Esc repeat filtering ---
{
  let clock = 1_000;
  const calls = [];
  const onKeyDown = createPanicStopHandler({
    isOverlayOpen: () => false,
    isActiveBusy: () => true,
    onStopActive: () => calls.push("stop_active"),
    onGlobalPanicStop: () => calls.push("global_panic_stop"),
    doubleEscWindowMs: 650,
    now: () => clock,
  });

  const first = onKeyDown(escapeEvent());
  assert.equal(first.handled, true);
  assert.equal(first.action, "stop_active");
  assert.deepEqual(calls, ["stop_active"]);

  clock += 200;
  const second = onKeyDown(escapeEvent());
  assert.equal(second.handled, true);
  assert.equal(second.action, "global_panic_stop");
  assert.deepEqual(calls, ["stop_active", "global_panic_stop"]);
}

{
  let clock = 2_000;
  const calls = [];
  const onKeyDown = createPanicStopHandler({
    isOverlayOpen: () => false,
    isActiveBusy: () => true,
    onStopActive: () => calls.push("stop_active"),
    onGlobalPanicStop: () => calls.push("global_panic_stop"),
    now: () => clock,
  });

  assert.equal(onKeyDown(escapeEvent()).action, "stop_active");
  clock += 30;
  for (let i = 0; i < 4; i += 1) {
    const held = onKeyDown(escapeEvent({ repeat: true }));
    assert.equal(held.handled, false);
    clock += 30;
  }
  assert.deepEqual(calls, ["stop_active"]);
}

{
  const calls = [];
  const onKeyDown = createPanicStopHandler({
    isOverlayOpen: () => false,
    isActiveBusy: () => true,
    onStopActive: () => calls.push("stop_active"),
    onGlobalPanicStop: () => calls.push("global_panic_stop"),
    now: () => 3_000,
  });

  assert.equal(onKeyDown(escapeEvent({ isComposing: true })).handled, false);
  assert.equal(onKeyDown(escapeEvent({ key: "Enter" })).handled, false);
  assert.equal(onKeyDown(escapeEvent({ defaultPrevented: true })).handled, false);
  assert.deepEqual(calls, []);
}

{
  let clock = 4_000;
  const calls = [];
  const onKeyDown = createPanicStopHandler({
    isOverlayOpen: () => false,
    isActiveBusy: () => true,
    onStopActive: () => calls.push("stop_active"),
    onGlobalPanicStop: () => calls.push("global_panic_stop"),
    doubleEscWindowMs: 650,
    now: () => clock,
  });

  assert.equal(onKeyDown(escapeEvent()).action, "stop_active");
  clock += 651;
  const later = onKeyDown(escapeEvent());
  assert.equal(later.handled, true);
  assert.equal(later.action, "stop_active");
  assert.deepEqual(calls, ["stop_active", "stop_active"]);
}

// --- Overlay-first Esc yielding ---
{
  const calls = [];
  const onKeyDown = createPanicStopHandler({
    isOverlayOpen: () => true,
    isActiveBusy: () => true,
    onStopActive: () => calls.push("stop_active"),
    onGlobalPanicStop: () => calls.push("global_panic_stop"),
    now: () => 5_000,
  });
  const yielded = onKeyDown(escapeEvent());
  assert.equal(yielded.handled, false);
  assert.equal(yielded.reason, "overlay_open");
  assert.deepEqual(calls, []);
}

{
  let overlayOpen = true;
  let clock = 5_200;
  const calls = [];
  const onKeyDown = createPanicStopHandler({
    isOverlayOpen: () => overlayOpen,
    isActiveBusy: () => true,
    onStopActive: () => calls.push("stop_active"),
    onGlobalPanicStop: () => calls.push("global_panic_stop"),
    doubleEscWindowMs: 650,
    now: () => clock,
  });
  assert.equal(onKeyDown(escapeEvent()).reason, "overlay_open");
  overlayOpen = false;
  clock += 80;
  const afterOverlay = onKeyDown(escapeEvent());
  assert.equal(afterOverlay.action, "stop_active");
  assert.deepEqual(calls, ["stop_active"]);
}

// --- bindPanicStop ---
{
  const listeners = new Set();
  const target = {
    addEventListener(type, fn) {
      if (type === "keydown") listeners.add(fn);
    },
    removeEventListener(type, fn) {
      if (type === "keydown") listeners.delete(fn);
    },
    dispatch(event) {
      for (const fn of [...listeners]) fn(event);
    },
  };
  const calls = [];
  const dispose = bindPanicStop(target, {
    isOverlayOpen: () => false,
    isActiveBusy: () => true,
    onStopActive: () => calls.push("stop_active"),
    onGlobalPanicStop: () => calls.push("global_panic_stop"),
    now: () => 6_000,
  });

  target.dispatch(escapeEvent());
  assert.deepEqual(calls, ["stop_active"]);
  dispose();
  target.dispatch(escapeEvent());
  assert.deepEqual(calls, ["stop_active"]);
}

// --- HITL modal Esc reject + epoch invalidation ---
resetSessionStoreForTest();
const hitlDom = new JSDOM(`<!doctype html><body>
  <div id="hitl-modal" class="hitl-modal hidden">
    <span id="hitl-title"></span>
    <span id="hitl-session-badge" class="hitl-session-badge hidden"></span>
    <span id="hitl-timer"></span>
    <div id="hitl-desc"></div>
    <pre id="hitl-cmd" class="hidden"></pre>
    <label id="hitl-session-label"><input type="checkbox" id="hitl-session-remember" /></label>
    <button type="button" id="btn-hitl-reject">拒绝</button>
    <button type="button" id="btn-hitl-approve">允许执行</button>
  </div>
  <span id="hitl-badge" class="hidden"></span>
</body>`, { url: "https://fixture.invalid/", pretendToBeVisual: true });

const previousGlobals = {
  document: globalThis.document,
  window: globalThis.window,
};
globalThis.window = hitlDom.window;
globalThis.document = hitlDom.window.document;

function dispatchHitlEscape({ repeat = false, isComposing = false } = {}) {
  const event = new hitlDom.window.KeyboardEvent("keydown", {
    key: "Escape",
    bubbles: true,
    cancelable: true,
    repeat,
  });
  if (isComposing) {
    Object.defineProperty(event, "isComposing", { configurable: true, value: true });
  }
  hitlDom.window.document.dispatchEvent(event);
}

function hitlModal() {
  return hitlDom.window.document.getElementById("hitl-modal");
}

function hitlApprove() {
  return hitlDom.window.document.getElementById("btn-hitl-approve");
}

function hitlReject() {
  return hitlDom.window.document.getElementById("btn-hitl-reject");
}

try {
  const { showHitlModal, invalidateHitlForEpoch } = await import("../sidepanel/hitl-ui.js");
  const sess1 = createSessionRecord({ id: "sess1" });
  const sess2 = createSessionRecord({ id: "sess2" });

  {
    let decision = null;
    showHitlModal({
      toolName: "run_shell",
      args: { command: "echo hi" },
      reason: "需要确认",
      session: sess1,
      turnEpoch: 1,
      timeoutSeconds: 30,
      onDecision: (value) => { decision = value; },
    });
    assert.equal(hitlModal().classList.contains("hidden"), false);

    dispatchHitlEscape({ repeat: true });
    dispatchHitlEscape({ isComposing: true });
    assert.equal(decision, null);
    assert.equal(hitlModal().classList.contains("hidden"), false);

    dispatchHitlEscape();
    assert.equal(decision?.allow, false);
    assert.equal(decision?.reason, "用户按 Esc 拒绝执行该特权操作。");
    assert.equal(hitlModal().classList.contains("hidden"), true);
  }

  {
    let decision = null;
    showHitlModal({
      toolName: "run_shell",
      args: { command: "echo epoch" },
      reason: "旧授权",
      session: sess1,
      turnEpoch: 1,
      timeoutSeconds: 30,
      onDecision: (value) => { decision = value; },
    });
    assert.equal(hitlModal().classList.contains("hidden"), false);
    const approve = hitlApprove();
    assert.equal(approve.disabled, false);
    invalidateHitlForEpoch("sess1", 2);
    assert.equal(approve.disabled, true);
    assert.deepEqual(decision, {
      allow: false,
      superseded: true,
      reason: "指令已变更，已取消旧授权确认。",
    });
    approve.click();
    assert.equal(decision.allow, false);
    assert.equal(decision.superseded, true);
  }

  {
    let first = null;
    let second = null;
    showHitlModal({
      toolName: "run_shell",
      args: { command: "echo first" },
      reason: "第一条旧授权",
      session: sess1,
      turnEpoch: 1,
      timeoutSeconds: 30,
      onDecision: (value) => { first = value; },
    });
    showHitlModal({
      toolName: "run_shell",
      args: { command: "echo second" },
      reason: "第二条旧授权",
      session: sess1,
      turnEpoch: 1,
      timeoutSeconds: 30,
      onDecision: (value) => { second = value; },
    });
    invalidateHitlForEpoch("sess1", 2);
    const superseded = {
      allow: false,
      superseded: true,
      reason: "指令已变更，已取消旧授权确认。",
    };
    assert.deepEqual(first, superseded);
    assert.deepEqual(second, superseded);
    assert.equal(hitlModal().classList.contains("hidden"), true);
  }

  {
    let decision = null;
    showHitlModal({
      toolName: "run_shell",
      args: { command: "echo legacy" },
      reason: "无 epoch 的旧确认",
      session: sess1,
      timeoutSeconds: 30,
      onDecision: (value) => { decision = value; },
    });
    invalidateHitlForEpoch("sess1", 2);
    assert.equal(decision, null);
    assert.equal(hitlModal().classList.contains("hidden"), false);
    hitlReject().click();
    assert.equal(decision?.allow, false);
  }

  {
    let decision = null;
    showHitlModal({
      toolName: "run_shell",
      args: { command: "echo other" },
      reason: "另一会话授权",
      session: sess2,
      turnEpoch: 1,
      timeoutSeconds: 30,
      onDecision: (value) => { decision = value; },
    });
    invalidateHitlForEpoch("sess1", 2);
    assert.equal(decision, null);
    assert.equal(hitlModal().classList.contains("hidden"), false);
    hitlReject().click();
    assert.equal(decision?.allow, false);
  }
} finally {
  try {
    hitlReject()?.click();
  } catch {
    // Modal may already be settled.
  }
  hitlDom.window.close();
  globalThis.document = previousGlobals.document;
  globalThis.window = previousGlobals.window;
}

console.log("PASS test_run_steering.mjs");
