import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";
import { fileURLToPath } from "node:url";
import { JSDOM } from "jsdom";
import {
  PANIC_STOP_BROADCAST_MSG,
  PANIC_STOP_COMMAND,
  PANIC_STOP_MSG,
  SYNTHETIC_ESC_MSG,
  SYNTHETIC_ESC_SETTLE_MS,
  attachContentPanicStop,
  beginSyntheticEsc,
  detachContentPanicStop,
  endSyntheticEsc,
  installContentPanicStopInPage,
  isEscapeKeyEvent,
  isSyntheticEscActive,
  removeContentPanicStopInPage,
  shouldAcceptContentPanicStop,
  withSyntheticEsc,
} from "../lib/agent/content-panic-stop.js";
import { createCdpTools } from "../lib/agent/cdp-tools.js";
import { createTabGate } from "../lib/agent/tab-gate.js";
import { bindPanicStop, createPanicStopHandler } from "../sidepanel/panic-stop.js";
import {
  createSessionRecord,
  resetSessionStoreForTest,
} from "../sidepanel/session-store.js";
import { installMemoryIndexedDB } from "./idb_mem.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const extDir = path.resolve(here, "..");

function escapeEvent(overrides = {}) {
  let prevented = false;
  let stopped = false;
  const ev = {
    key: "Escape",
    isTrusted: true,
    isComposing: false,
    repeat: false,
    defaultPrevented: false,
    preventDefault() {
      prevented = true;
      ev.defaultPrevented = true;
    },
    stopPropagation() {
      stopped = true;
    },
    get prevented() {
      return prevented;
    },
    get stopped() {
      return stopped;
    },
    ...overrides,
  };
  return ev;
}

function createFakeDate(getNow) {
  return new Proxy(Date, {
    get(target, prop, receiver) {
      if (prop === "now") return getNow;
      return Reflect.get(target, prop, receiver);
    },
    construct(target, args, newTarget) {
      if (args.length === 0) return new target(getNow());
      return Reflect.construct(target, args, newTarget);
    },
  });
}

function createListenerRegistry() {
  const entries = [];
  const captureFlag = (opts) => Boolean(typeof opts === "boolean" ? opts : opts?.capture);
  return {
    entries,
    add(type, fn, opts) {
      const cap = captureFlag(opts);
      const exists = entries.some((item) => item.type === type && item.fn === fn && item.capture === cap);
      if (!exists) entries.push({ type, fn, capture: cap, options: opts });
    },
    remove(type, fn, opts) {
      const cap = captureFlag(opts);
      const idx = entries.findIndex((item) => item.type === type && item.fn === fn && item.capture === cap);
      if (idx >= 0) entries.splice(idx, 1);
    },
    dispatch(type, event) {
      for (const item of [...entries]) {
        if (item.type === type) item.fn(event);
      }
    },
    ofType(type) {
      return entries.filter((item) => item.type === type);
    },
  };
}

function createChromeEvent() {
  const listeners = [];
  return {
    listeners,
    addListener(fn) {
      listeners.push(fn);
    },
    removeListener(fn) {
      const idx = listeners.indexOf(fn);
      if (idx >= 0) listeners.splice(idx, 1);
    },
  };
}

function createSwChromeHarness({
  id = "anpjolmpgjncncpocenkchhpkefopjne",
  sendMessageImpl,
} = {}) {
  const store = {};
  const sessionStore = {};
  const alarms = new Map();
  const storageListeners = [];
  const sentMessages = [];
  const onInstalled = createChromeEvent();
  const onStartup = createChromeEvent();
  const onMessage = createChromeEvent();
  const onMessageExternal = createChromeEvent();
  const onAlarm = createChromeEvent();
  const onCommand = createChromeEvent();

  const chromeApi = {
    commands: { onCommand },
    downloads: {
      download: async () => 1,
      search: async () => [],
      onCreated: createChromeEvent(),
      onChanged: createChromeEvent(),
    },
    alarms: {
      create: async (name, info) => {
        alarms.set(name, { name, ...(info || {}) });
      },
      get: async (name) => alarms.get(name) || null,
      getAll: async () => [...alarms.values()],
      clear: async (name) => alarms.delete(name),
      onAlarm,
    },
    storage: {
      local: {
        getKeys: async () => Object.keys(store),
        get: async (keys) => {
          if (keys == null) return structuredClone(store);
          const list = Array.isArray(keys) ? keys : typeof keys === "string" ? [keys] : Object.keys(keys);
          const out = {};
          for (const k of list) {
            if (k in store) out[k] = structuredClone(store[k]);
          }
          return out;
        },
        set: async (obj) => {
          const changes = {};
          for (const [k, v] of Object.entries(obj || {})) {
            changes[k] = { oldValue: structuredClone(store[k]), newValue: structuredClone(v) };
            store[k] = structuredClone(v);
          }
          for (const fn of storageListeners) fn(changes, "local");
        },
        remove: async (keys) => {
          const list = Array.isArray(keys) ? keys : [keys];
          for (const k of list) delete store[k];
        },
      },
      session: {
        get: async (keys) => {
          if (keys == null) return structuredClone(sessionStore);
          const list = Array.isArray(keys) ? keys : typeof keys === "string" ? [keys] : Object.keys(keys);
          const out = {};
          for (const k of list) {
            if (k in sessionStore) out[k] = structuredClone(sessionStore[k]);
          }
          return out;
        },
        set: async (obj) => {
          Object.assign(sessionStore, structuredClone(obj || {}));
        },
        remove: async (keys) => {
          const list = Array.isArray(keys) ? keys : [keys];
          for (const k of list) delete sessionStore[k];
        },
      },
      onChanged: {
        addListener(fn) {
          storageListeners.push(fn);
        },
        removeListener(fn) {
          const idx = storageListeners.indexOf(fn);
          if (idx >= 0) storageListeners.splice(idx, 1);
        },
      },
    },
    runtime: {
      id,
      getURL: (p) => `chrome-extension://${id}/${p}`,
      getManifest: () => ({ version: "0.12.1" }),
      getContexts: async () => [],
      sendMessage(msg) {
        sentMessages.push(msg);
        if (typeof sendMessageImpl === "function") return sendMessageImpl(msg);
        return Promise.resolve({ ok: true });
      },
      onConnect: createChromeEvent(),
      onInstalled,
      onStartup,
      onMessage,
      onMessageExternal,
    },
    offscreen: {
      createDocument: async () => {},
      closeDocument: async () => {},
    },
    sidePanel: {
      setPanelBehavior: async () => {},
      open: async () => {},
    },
    contextMenus: {
      removeAll: (cb) => cb?.(),
      create: () => {},
      onClicked: createChromeEvent(),
    },
    windows: {
      getAll: async () => [],
      create: async () => ({ id: 1 }),
      remove: async () => {},
      onRemoved: createChromeEvent(),
    },
    tabs: {
      get: async () => null,
      query: async () => [],
      onCreated: createChromeEvent(),
      onUpdated: createChromeEvent(),
      onRemoved: createChromeEvent(),
      onActivated: createChromeEvent(),
    },
    webNavigation: { onCompleted: createChromeEvent() },
    debugger: { onEvent: createChromeEvent() },
  };

  return {
    id,
    chromeApi,
    sentMessages,
    onCommand,
    onMessage,
    dispatchMessage(msg, sender) {
      const responses = [];
      const returnValues = onMessage.listeners.map((fn) =>
        fn(msg, sender, (res) => {
          responses.push(res);
        }),
      );
      return { responses, returnValues };
    },
    setSendMessageImpl(fn) {
      sendMessageImpl = fn;
    },
  };
}

// --- 1. Sidepanel Esc parity (createPanicStopHandler & bindPanicStop) ---
{
  let clock = 1_000;
  let busy = true;
  let overlayOpen = false;
  const calls = [];
  const onKeyDown = createPanicStopHandler({
    isOverlayOpen: () => overlayOpen,
    isActiveBusy: () => busy,
    onStopActive: () => calls.push("stop_active"),
    onGlobalPanicStop: () => calls.push("global_panic_stop"),
    doubleEscWindowMs: 650,
    now: () => clock,
  });

  // Non-Escape key ignored
  const nonEsc = escapeEvent({ key: "Enter" });
  assert.deepEqual(onKeyDown(nonEsc), { handled: false, reason: "not_escape" });
  assert.equal(nonEsc.prevented, false);
  assert.equal(nonEsc.stopped, false);

  // IME composition ignored and does NOT arm lastEscAt
  const composing = escapeEvent({ isComposing: true });
  assert.deepEqual(onKeyDown(composing), { handled: false, reason: "composing" });
  assert.equal(composing.prevented, false);
  assert.equal(composing.stopped, false);

  clock += 100;
  const afterComposing = escapeEvent();
  assert.deepEqual(onKeyDown(afterComposing), { handled: true, action: "stop_active" });
  assert.equal(afterComposing.prevented, true);
  assert.equal(afterComposing.stopped, true);
  assert.deepEqual(calls, ["stop_active"]);

  // Reset window with > 650ms gap, then check defaultPrevented yields
  clock += 700;
  const alreadyPrevented = escapeEvent({ defaultPrevented: true });
  assert.deepEqual(onKeyDown(alreadyPrevented), { handled: false, reason: "default_prevented" });
  assert.equal(alreadyPrevented.stopped, false);

  // Overlay open yields and does NOT arm lastEscAt
  overlayOpen = true;
  const overlaid = escapeEvent();
  assert.deepEqual(onKeyDown(overlaid), { handled: false, reason: "overlay_open" });
  assert.equal(overlaid.prevented, false);
  assert.equal(overlaid.stopped, false);
  overlayOpen = false;

  clock += 80;
  const afterOverlay = escapeEvent();
  assert.deepEqual(onKeyDown(afterOverlay), { handled: true, action: "stop_active" });
  assert.equal(afterOverlay.prevented, true);
  assert.equal(afterOverlay.stopped, true);
  assert.deepEqual(calls, ["stop_active", "stop_active"]);

  // Held-key repeat does NOT trigger double-Esc or single-Esc stop
  clock += 50;
  for (let i = 0; i < 4; i += 1) {
    const held = escapeEvent({ repeat: true });
    assert.deepEqual(onKeyDown(held), { handled: false, reason: "repeat" });
    assert.equal(held.prevented, false);
    assert.equal(held.stopped, false);
    clock += 30;
  }
  assert.deepEqual(calls, ["stop_active", "stop_active"]);

  // Real double-Esc within 650ms triggers global_panic_stop and resets window
  const second = escapeEvent();
  assert.deepEqual(onKeyDown(second), { handled: true, action: "global_panic_stop" });
  assert.equal(second.prevented, true);
  assert.equal(second.stopped, true);
  assert.deepEqual(calls, ["stop_active", "stop_active", "global_panic_stop"]);

  // 3rd Esc immediately after double-Esc does NOT re-trigger global_panic_stop
  clock += 100;
  const third = escapeEvent();
  assert.deepEqual(onKeyDown(third), { handled: true, action: "stop_active" });
  assert.deepEqual(calls, ["stop_active", "stop_active", "global_panic_stop", "stop_active"]);

  // Second Esc after > 650ms does NOT trigger global_panic_stop
  clock += 651;
  const late = escapeEvent();
  assert.deepEqual(onKeyDown(late), { handled: true, action: "stop_active" });
  assert.deepEqual(calls, [
    "stop_active",
    "stop_active",
    "global_panic_stop",
    "stop_active",
    "stop_active",
  ]);

  // Idle single Esc returns { handled: false, reason: "idle" }
  busy = false;
  clock += 700;
  const idleEsc = escapeEvent();
  assert.deepEqual(onKeyDown(idleEsc), { handled: false, reason: "idle" });
  assert.equal(idleEsc.prevented, false);
  assert.equal(idleEsc.stopped, false);
  assert.deepEqual(calls, [
    "stop_active",
    "stop_active",
    "global_panic_stop",
    "stop_active",
    "stop_active",
  ]);
}

{
  // bindPanicStop registers and disposes cleanly
  const registry = createListenerRegistry();
  const target = {
    addEventListener: registry.add,
    removeEventListener: registry.remove,
    dispatch(ev) {
      registry.dispatch("keydown", ev);
    },
  };
  const calls = [];
  const dispose = bindPanicStop(target, {
    isOverlayOpen: () => false,
    isActiveBusy: () => true,
    onStopActive: () => calls.push("stop_active"),
    onGlobalPanicStop: () => calls.push("global_panic_stop"),
    now: () => 5_000,
  });

  assert.equal(registry.ofType("keydown").length, 1);
  target.dispatch(escapeEvent());
  assert.deepEqual(calls, ["stop_active"]);

  dispose();
  assert.equal(registry.ofType("keydown").length, 0);
  target.dispatch(escapeEvent());
  assert.deepEqual(calls, ["stop_active"]);
}

// --- 2. #hitl-modal Esc reject parity ---
resetSessionStoreForTest();
const hitlDom = new JSDOM(`<!doctype html><body>
  <div id="hitl-modal" class="hitl-modal hidden">
    <div class="hitl-card">
      <div class="hitl-header">
        <span class="hitl-icon">⚠️</span>
        <span class="hitl-title" id="hitl-title">特权操作需要授权</span>
        <span class="hitl-session-badge hidden" id="hitl-session-badge"></span>
        <span class="hitl-timer" id="hitl-timer">30s</span>
      </div>
      <div class="hitl-body">
        <div class="hitl-desc" id="hitl-desc"></div>
        <pre class="hitl-cmd hidden" id="hitl-cmd"></pre>
        <label class="check hitl-session-check" id="hitl-session-label">
          <input type="checkbox" id="hitl-session-remember" />
          信任本场对话（本会话免确认）
        </label>
      </div>
      <div class="hitl-actions">
        <button type="button" class="secondary" id="btn-hitl-reject">拒绝</button>
        <button type="button" class="primary" id="btn-hitl-approve">允许执行</button>
      </div>
    </div>
  </div>
  <span id="hitl-badge" class="hidden"></span>
</body>`, { url: "https://fixture.invalid/", pretendToBeVisual: true });

const previousDomGlobals = {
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
  return event;
}

function hitlModal() {
  return hitlDom.window.document.getElementById("hitl-modal");
}

function hitlReject() {
  return hitlDom.window.document.getElementById("btn-hitl-reject");
}

let disposeHitlPanicStop = () => {};
try {
  const { showHitlModal } = await import("../sidepanel/hitl-ui.js");
  const sess = createSessionRecord({ id: "sess-hitl-esc" });
  let clock = 10_000;
  const panicCalls = [];

  // Register bindPanicStop before showHitlModal to match sidepanel/app.js wiring order.
  disposeHitlPanicStop = bindPanicStop(hitlDom.window.document, {
    isOverlayOpen: () => {
      const modal = hitlModal();
      return Boolean(modal && !modal.classList.contains("hidden"));
    },
    isActiveBusy: () => true,
    onStopActive: () => panicCalls.push("stop_active"),
    onGlobalPanicStop: () => panicCalls.push("global_panic_stop"),
    doubleEscWindowMs: 650,
    now: () => clock,
  });

  // Single HITL modal: Esc rejects modal, panic-stop yields, follow-up Esc triggers stop_active (not global_panic_stop).
  {
    let decision = null;
    showHitlModal({
      toolName: "run_shell",
      args: { command: "echo single" },
      reason: "单条确认",
      session: sess,
      turnEpoch: 1,
      timeoutSeconds: 30,
      onDecision: (value) => {
        decision = value;
      },
    });
    assert.equal(hitlModal().classList.contains("hidden"), false);

    const composingEv = dispatchHitlEscape({ isComposing: true });
    const repeatEv = dispatchHitlEscape({ repeat: true });
    assert.equal(composingEv.defaultPrevented, false);
    assert.equal(repeatEv.defaultPrevented, false);
    assert.equal(decision, null);
    assert.equal(hitlModal().classList.contains("hidden"), false);
    assert.deepEqual(panicCalls, []);

    const escEv = dispatchHitlEscape();
    assert.equal(escEv.defaultPrevented, true);
    assert.deepEqual(decision, { allow: false, reason: "用户按 Esc 拒绝执行该特权操作。" });
    assert.equal(hitlModal().classList.contains("hidden"), true);
    assert.deepEqual(panicCalls, []);

    // Follow-up Esc within 650ms after closing #hitl-modal must only stop_active (lastEscAt was not armed).
    clock += 100;
    dispatchHitlEscape();
    assert.deepEqual(panicCalls, ["stop_active"]);
  }

  // Queued pair of HITL modals: Esc rejects only the active modal at a time.
  {
    clock += 700;
    panicCalls.length = 0;
    let firstDecision = null;
    let secondDecision = null;
    showHitlModal({
      toolName: "run_shell",
      args: { command: "echo first" },
      reason: "第一条确认",
      session: sess,
      turnEpoch: 1,
      timeoutSeconds: 30,
      onDecision: (value) => {
        firstDecision = value;
      },
    });
    showHitlModal({
      toolName: "run_shell",
      args: { command: "echo second" },
      reason: "第二条确认",
      session: sess,
      turnEpoch: 1,
      timeoutSeconds: 30,
      onDecision: (value) => {
        secondDecision = value;
      },
    });
    assert.equal(hitlModal().classList.contains("hidden"), false);

    const firstEsc = dispatchHitlEscape();
    assert.equal(firstEsc.defaultPrevented, true);
    assert.deepEqual(firstDecision, { allow: false, reason: "用户按 Esc 拒绝执行该特权操作。" });
    assert.equal(secondDecision, null);
    assert.equal(hitlModal().classList.contains("hidden"), false);
    assert.deepEqual(panicCalls, []);

    clock += 120;
    const secondEsc = dispatchHitlEscape();
    assert.equal(secondEsc.defaultPrevented, true);
    assert.deepEqual(secondDecision, { allow: false, reason: "用户按 Esc 拒绝执行该特权操作。" });
    assert.equal(hitlModal().classList.contains("hidden"), true);
    assert.deepEqual(panicCalls, []);

    clock += 100;
    dispatchHitlEscape();
    assert.deepEqual(panicCalls, ["stop_active"]);
  }
} finally {
  disposeHitlPanicStop();
  for (let i = 0; i < 4; i += 1) {
    try {
      if (hitlModal()?.classList.contains("hidden")) break;
      hitlReject()?.click();
    } catch {
      break;
    }
  }
  resetSessionStoreForTest();
  hitlDom.window.close();
  globalThis.document = previousDomGlobals.document;
  globalThis.window = previousDomGlobals.window;
}

// --- 3. Content Esc page listener + self-containment + synthetic suppression ---
assert.equal(PANIC_STOP_MSG, "pl.panicStop");
assert.equal(PANIC_STOP_BROADCAST_MSG, "pl.panicStop.broadcast");
assert.equal(PANIC_STOP_COMMAND, "panic-stop-all");
assert.equal(SYNTHETIC_ESC_SETTLE_MS, 120);

{
  // Execute serialized functions in a fresh VM context with zero module closures.
  let vmClock = 20_000;
  const registry = createListenerRegistry();
  const sent = [];
  const docSpy = {
    addEventListener(type, fn, opts) {
      registry.add(type, fn, opts);
    },
    removeEventListener(type, fn, opts) {
      registry.remove(type, fn, opts);
    },
  };
  const sandbox = {
    document: docSpy,
    chrome: {
      runtime: {
        sendMessage(msg) {
          sent.push(msg);
          return Promise.resolve({ ok: true });
        },
      },
    },
    Date: createFakeDate(() => vmClock),
    console,
  };
  sandbox.window = sandbox;
  sandbox.__arg = { tabId: 42, doubleEscWindowMs: 650 };

  const installSource = `(${installContentPanicStopInPage.toString()})(__arg)`;
  const removeSource = `(${removeContentPanicStopInPage.toString()})()`;

  // Removing before install is safe.
  vm.runInNewContext(removeSource, sandbox);

  vm.runInNewContext(installSource, sandbox);
  const installed = registry.ofType("keydown");
  assert.equal(installed.length, 1);
  assert.equal(installed[0].options?.capture, true);
  assert.equal(installed[0].options?.passive, true);

  // Re-install is idempotent.
  vm.runInNewContext(installSource, sandbox);
  assert.equal(registry.ofType("keydown").length, 1);

  // Ignored events: untrusted, composing, repeat, non-Escape.
  const untrusted = escapeEvent({ isTrusted: false });
  const composing = escapeEvent({ isComposing: true });
  const repeated = escapeEvent({ repeat: true });
  const enter = escapeEvent({ key: "Enter" });
  for (const ev of [untrusted, composing, repeated, enter]) {
    registry.dispatch("keydown", ev);
    assert.equal(ev.prevented, false);
    assert.equal(ev.stopped, false);
  }
  assert.equal(sent.length, 0);

  // First trusted Escape sends isDouble: false without consuming event.
  const esc1 = escapeEvent();
  registry.dispatch("keydown", esc1);
  assert.equal(esc1.prevented, false);
  assert.equal(esc1.stopped, false);
  assert.equal(sent.length, 1);
  assert.equal(sent[0].type, PANIC_STOP_MSG);
  assert.equal(sent[0].tabId, 42);
  assert.equal(sent[0].isDouble, false);
  assert.equal(sent[0].ts, 20_000);

  // repeat: true between first and second Esc does NOT trigger double-Esc.
  vmClock += 30;
  for (let i = 0; i < 3; i += 1) {
    const held = escapeEvent({ repeat: true });
    registry.dispatch("keydown", held);
    assert.equal(held.prevented, false);
    assert.equal(held.stopped, false);
    vmClock += 30;
  }
  assert.equal(sent.length, 1);

  // Second trusted Escape within 650ms sends isDouble: true.
  const esc2 = escapeEvent();
  registry.dispatch("keydown", esc2);
  assert.equal(esc2.prevented, false);
  assert.equal(esc2.stopped, false);
  assert.equal(sent.length, 2);
  assert.equal(sent[1].type, PANIC_STOP_MSG);
  assert.equal(sent[1].tabId, 42);
  assert.equal(sent[1].isDouble, true);
  assert.equal(sent[1].ts, vmClock);

  // Third trusted Escape immediately after double-Esc resets window -> isDouble: false.
  vmClock += 100;
  const esc3 = escapeEvent();
  registry.dispatch("keydown", esc3);
  assert.equal(sent.length, 3);
  assert.equal(sent[2].isDouble, false);

  // Trusted Escape after > 650ms -> isDouble: false.
  vmClock += 651;
  const esc4 = escapeEvent();
  registry.dispatch("keydown", esc4);
  assert.equal(sent.length, 4);
  assert.equal(sent[3].isDouble, false);

  // Remove cleanly stops further sends.
  vm.runInNewContext(removeSource, sandbox);
  assert.equal(registry.ofType("keydown").length, 0);
  vmClock += 100;
  registry.dispatch("keydown", escapeEvent());
  assert.equal(sent.length, 4);

  // Removing again is a safe no-op.
  vm.runInNewContext(removeSource, sandbox);
  assert.equal(registry.ofType("keydown").length, 0);

  // Synthetic Escape suppression reply must clear armed lastEscAt so the next single real Esc stays isDouble: false.
  {
    const replySent = [];
    const replySandbox = {
      document: docSpy,
      chrome: {
        runtime: {
          sendMessage(msg) {
            replySent.push(msg);
            if (replySent.length === 1) {
              return Promise.resolve({ ok: true, ignored: true, reason: "synthetic_esc" });
            }
            return Promise.resolve({ ok: true });
          },
        },
      },
      Date: sandbox.Date,
      console,
      __arg: { tabId: 42, doubleEscWindowMs: 650 },
    };
    const installedReply = vm.runInNewContext(`(${installContentPanicStopInPage.toString()})(__arg)`, replySandbox);
    assert.equal(installedReply.ok, true);
    vmClock += 1000;
    registry.dispatch("keydown", escapeEvent());
    await Promise.resolve();
    await Promise.resolve();
    vmClock += 200;
    registry.dispatch("keydown", escapeEvent());
    assert.equal(replySent.length, 2);
    assert.equal(replySent[0].isDouble, false);
    assert.equal(replySent[1].isDouble, false);
    vm.runInNewContext(`(${removeContentPanicStopInPage.toString()})()`, replySandbox);
    assert.equal(registry.ofType("keydown").length, 0);
  }
}

{
  // Real JSDOM document check: real KeyboardEvent has isTrusted === false and must be ignored.
  const contentDom = new JSDOM(`<!doctype html><body><input id="probe" /></body>`, {
    url: "https://example.invalid/",
  });
  try {
    const sent = [];
    const registered = [];
    const origAdd = contentDom.window.document.addEventListener.bind(contentDom.window.document);
    const origRemove = contentDom.window.document.removeEventListener.bind(contentDom.window.document);
    contentDom.window.document.addEventListener = (type, fn, opts) => {
      registered.push({ type, fn, opts });
      return origAdd(type, fn, opts);
    };
    contentDom.window.document.removeEventListener = (type, fn, opts) => {
      const idx = registered.findIndex((item) => item.type === type && item.fn === fn);
      if (idx >= 0) registered.splice(idx, 1);
      return origRemove(type, fn, opts);
    };

    const sandbox = {
      document: contentDom.window.document,
      window: contentDom.window,
      chrome: {
        runtime: {
          sendMessage(msg) {
            sent.push(msg);
            return Promise.resolve({ ok: true });
          },
        },
      },
      Date,
      console,
      __arg: { tabId: 88, doubleEscWindowMs: 650 },
    };

    vm.runInNewContext(`(${installContentPanicStopInPage.toString()})(__arg)`, sandbox);
    assert.equal(registered.length, 1);
    assert.equal(registered[0].type, "keydown");
    assert.equal(registered[0].opts?.capture, true);
    assert.equal(registered[0].opts?.passive, true);

    const domEvent = new contentDom.window.KeyboardEvent("keydown", {
      key: "Escape",
      bubbles: true,
      cancelable: true,
    });
    assert.equal(domEvent.isTrusted, false);
    contentDom.window.document.getElementById("probe").dispatchEvent(domEvent);
    assert.equal(domEvent.defaultPrevented, false);
    assert.equal(sent.length, 0);

    vm.runInNewContext(`(${removeContentPanicStopInPage.toString()})()`, sandbox);
    assert.equal(registered.length, 0);
  } finally {
    contentDom.window.close();
  }
}

{
  // attachContentPanicStop & detachContentPanicStop contract
  const calls = [];
  const injectImpl = async (injection) => {
    calls.push(injection);
    return [{ result: true }];
  };

  for (const invalid of [null, undefined, -1, "1", Number.NaN, Number.POSITIVE_INFINITY]) {
    assert.deepEqual(await attachContentPanicStop(invalid, { injectImpl }), {
      ok: false,
      error: "invalid_tab_id",
    });
    assert.deepEqual(await detachContentPanicStop(invalid, { injectImpl }), {
      ok: false,
      error: "invalid_tab_id",
    });
  }
  assert.equal(calls.length, 0);

  await attachContentPanicStop(77, { injectImpl, doubleEscWindowMs: 500 });
  await detachContentPanicStop(77, { injectImpl });
  assert.equal(calls.length, 2);
  assert.deepEqual(calls[0].target, { tabId: 77 });
  assert.equal(calls[0].world, "ISOLATED");
  assert.equal(calls[0].func, installContentPanicStopInPage);
  assert.deepEqual(calls[0].args, [{ tabId: 77, doubleEscWindowMs: 500 }]);

  assert.deepEqual(calls[1].target, { tabId: 77 });
  assert.equal(calls[1].world, "ISOLATED");
  assert.equal(calls[1].func, removeContentPanicStopInPage);
  assert.deepEqual(calls[1].args, []);
}

{
  // Synthetic Escape tracker & shouldAcceptContentPanicStop
  const realNow = Date.now;
  let fakeNow = realNow() + 100_000;
  Date.now = () => fakeNow;
  try {
    for (const invalid of [null, undefined, -1, "10", Number.NaN, Number.POSITIVE_INFINITY, 1.5]) {
      assert.equal(beginSyntheticEsc(invalid), null);
      assert.equal(endSyntheticEsc(invalid, 1), false);
      assert.equal(isSyntheticEscActive(invalid), false);
    }

    const tok1 = beginSyntheticEsc(10);
    const tok2 = beginSyntheticEsc(10);
    assert.equal(Number.isInteger(tok1), true);
    assert.equal(Number.isInteger(tok2), true);
    assert.notEqual(tok1, tok2);

    assert.equal(isSyntheticEscActive(10), true);
    assert.equal(isSyntheticEscActive(20), false);

    // Wrong token ignored.
    assert.equal(endSyntheticEsc(10, tok1 + 9999), false);
    assert.equal(isSyntheticEscActive(10), true);

    // Ending first overlapping token keeps tab 10 active until tok2 ends.
    assert.equal(endSyntheticEsc(10, tok1), true);
    assert.equal(endSyntheticEsc(10, tok1), false);
    fakeNow += 500;
    assert.equal(isSyntheticEscActive(10), true);
    assert.equal(isSyntheticEscActive(20), false);

    // End second token and verify duplicate end does not extend the 120ms settle window.
    const tEnd = fakeNow;
    assert.equal(endSyntheticEsc(10, tok2), true);
    assert.equal(isSyntheticEscActive(10, tEnd), true);
    fakeNow = tEnd + 100;
    assert.equal(endSyntheticEsc(10, tok2), false);
    assert.equal(isSyntheticEscActive(10, tEnd + 119), true);
    // Exact expiry at +120ms also prunes the entry.
    assert.equal(isSyntheticEscActive(10, tEnd + 120), false);
    assert.equal(isSyntheticEscActive(10, tEnd + 219), false);

    // tabId === 0 is valid and isolated from missing/null tabIds.
    const tok0 = beginSyntheticEsc(0);
    assert.equal(Number.isInteger(tok0), true);
    assert.equal(isSyntheticEscActive(0), true);
    assert.equal(endSyntheticEsc(0, tok0), true);
    assert.equal(isSyntheticEscActive(0, fakeNow + 120), false);

    // shouldAcceptContentPanicStop modes + spoofed ts check
    assert.equal(
      shouldAcceptContentPanicStop({ tabId: 10, isDouble: false, ts: 0 }, { isSyntheticActive: true }),
      false,
    );
    assert.equal(
      shouldAcceptContentPanicStop({ tabId: 10, isDouble: false, ts: 0 }, { isSyntheticActive: false }),
      true,
    );
    assert.equal(
      shouldAcceptContentPanicStop({ tabId: 10, isDouble: true, ts: 0 }, { isSyntheticActive: (id) => id === 10 }),
      false,
    );
    assert.equal(
      shouldAcceptContentPanicStop({ tabId: 20, isDouble: true, ts: 0 }, { isSyntheticActive: (id) => id === 10 }),
      true,
    );

    const tok3 = beginSyntheticEsc(10);
    assert.equal(shouldAcceptContentPanicStop({ tabId: 10, isDouble: true, ts: 0 }), false);
    assert.equal(shouldAcceptContentPanicStop({ tabId: 10, isDouble: true, ts: fakeNow - 999_999 }), false);
    assert.equal(shouldAcceptContentPanicStop({ tabId: 10, isDouble: true, ts: fakeNow + 999_999 }), false);
    assert.equal(shouldAcceptContentPanicStop({ tabId: 20, isDouble: false, ts: fakeNow }), true);
    assert.equal(endSyntheticEsc(10, tok3), true);
    fakeNow += 120;
    assert.equal(shouldAcceptContentPanicStop({ tabId: 10, isDouble: false, ts: fakeNow }), true);
  } finally {
    Date.now = realNow;
  }
}

// --- 4. Manifest & SW panic-stop-all command + pl.panicStop broadcast ---
{
  const manifest = JSON.parse(fs.readFileSync(path.join(extDir, "manifest.json"), "utf8"));
  assert.deepEqual(manifest.commands?.[PANIC_STOP_COMMAND], {
    suggested_key: {
      default: "Alt+Shift+X",
      mac: "Alt+Shift+X",
    },
    description: "紧急停止 PageLens 全部运行中的任务",
  });
  assert.deepEqual(manifest.commands?._execute_action?.suggested_key, {
    default: "Alt+L",
    mac: "Alt+L",
  });
  for (const perm of [
    "activeTab",
    "sidePanel",
    "storage",
    "scripting",
    "userScripts",
    "debugger",
    "search",
    "pageCapture",
    "tabs",
    "tabGroups",
    "contextMenus",
    "notifications",
    "clipboardWrite",
    "clipboardRead",
    "unlimitedStorage",
    "tabCapture",
    "offscreen",
    "nativeMessaging",
    "tts",
    "alarms",
    "webNavigation",
    "favicon",
  ]) {
    assert.ok(manifest.permissions?.includes(perm), `missing manifest permission: ${perm}`);
  }
}

{
  const prevChrome = globalThis.chrome;
  const prevFetch = globalThis.fetch;
  const prevSetTimeout = globalThis.setTimeout;
  const prevIndexedDB = globalThis.indexedDB;
  const prevIDBKeyRange = globalThis.IDBKeyRange;
  const realNow = Date.now;
  const bootTimers = [];
  const unhandledRejections = [];
  const onUnhandled = (reason) => {
    unhandledRejections.push(reason);
  };
  const harness = createSwChromeHarness();

  installMemoryIndexedDB();
  globalThis.chrome = harness.chromeApi;
  globalThis.fetch = async () => new Response("", { status: 404 });
  globalThis.setTimeout = (fn, ms, ...args) => {
    const handle = prevSetTimeout(fn, ms, ...args);
    handle?.unref?.();
    bootTimers.push(handle);
    return handle;
  };
  process.on("unhandledRejection", onUnhandled);

  let fakeNow = realNow() + 200_000;
  Date.now = () => fakeNow;

  try {
    await import("../sw.js");
    await new Promise((r) => prevSetTimeout(r, 20));

    assert.ok(harness.onCommand.listeners.length >= 1, "sw.js must register chrome.commands.onCommand listener");

    // Command panic-stop-all broadcasts; other commands ignored.
    harness.sentMessages.length = 0;
    for (const fn of harness.onCommand.listeners) {
      fn("_execute_action");
      fn("unknown-command");
    }
    assert.equal(harness.sentMessages.length, 0);

    for (const fn of harness.onCommand.listeners) {
      fn(PANIC_STOP_COMMAND);
    }
    assert.equal(harness.sentMessages.length, 1);
    assert.deepEqual(harness.sentMessages[0], {
      type: PANIC_STOP_BROADCAST_MSG,
      source: "command",
      isDouble: true,
      ts: fakeNow,
    });

    // Rejected sendMessage on command does not cause unhandledRejection.
    harness.setSendMessageImpl(() => Promise.reject(new Error("no receiver")));
    for (const fn of harness.onCommand.listeners) {
      fn(PANIC_STOP_COMMAND);
    }
    await new Promise((r) => prevSetTimeout(r, 10));
    assert.equal(unhandledRejections.length, 0);

    harness.setSendMessageImpl(() => Promise.resolve({ ok: true }));
    harness.sentMessages.length = 0;

    // Foreign sender rejected (no response, no broadcast, return !== true).
    const foreign = harness.dispatchMessage(
      { type: PANIC_STOP_MSG, tabId: 10, isDouble: true, ts: fakeNow },
      { id: "foreign-extension-id", tab: { id: 10 } },
    );
    assert.equal(foreign.responses.length, 0);
    assert.equal(foreign.returnValues.every((v) => v !== true), true);
    assert.equal(harness.sentMessages.length, 0);

    // Active synthetic Esc suppresses trusted sender on tab 10.
    const tok10 = beginSyntheticEsc(10);
    const suppressed = harness.dispatchMessage(
      { type: PANIC_STOP_MSG, tabId: 10, isDouble: false, ts: fakeNow },
      { id: harness.id, tab: { id: 10 } },
    );
    assert.deepEqual(suppressed.responses, [{ ok: true, ignored: true, reason: "synthetic_esc" }]);
    assert.equal(suppressed.returnValues.every((v) => v !== true), true);
    assert.equal(harness.sentMessages.length, 0);

    // Cross-tab spoofing: sender.tab.id (10) overrides msg.tabId (20) and stays suppressed.
    const spoofed = harness.dispatchMessage(
      { type: PANIC_STOP_MSG, tabId: 20, isDouble: true, ts: 0 },
      { id: harness.id, tab: { id: 10 } },
    );
    assert.deepEqual(spoofed.responses, [{ ok: true, ignored: true, reason: "synthetic_esc" }]);
    assert.equal(harness.sentMessages.length, 0);

    // Accepted-path spoofing: sender.tab.id (20) and SW Date.now() override msg.tabId (99) / msg.ts (12345),
    // and non-boolean isDouble ("false") is not coerced to true.
    const acceptedSpoof = harness.dispatchMessage(
      { type: PANIC_STOP_MSG, tabId: 99, isDouble: "false", ts: 12345 },
      { id: harness.id, tab: { id: 20 } },
    );
    assert.deepEqual(acceptedSpoof.responses, [{ ok: true }]);
    assert.equal(acceptedSpoof.returnValues.every((v) => v !== true), true);
    assert.equal(harness.sentMessages.length, 1);
    assert.deepEqual(harness.sentMessages[0], {
      type: PANIC_STOP_BROADCAST_MSG,
      source: "content_esc",
      tabId: 20,
      isDouble: false,
      ts: fakeNow,
    });

    // tabId === 0 preserved on accepted broadcast (?? not ||).
    harness.sentMessages.length = 0;
    const tabZero = harness.dispatchMessage(
      { type: PANIC_STOP_MSG, tabId: 5, isDouble: false, ts: 1 },
      { id: harness.id, tab: { id: 0 } },
    );
    assert.deepEqual(tabZero.responses, [{ ok: true }]);
    assert.deepEqual(harness.sentMessages[0], {
      type: PANIC_STOP_BROADCAST_MSG,
      source: "content_esc",
      tabId: 0,
      isDouble: false,
      ts: fakeNow,
    });

    // Different tab (20) is NOT suppressed while tab 10 is active.
    harness.sentMessages.length = 0;
    const otherTab = harness.dispatchMessage(
      { type: PANIC_STOP_MSG, tabId: 20, isDouble: false, ts: fakeNow },
      { id: harness.id, tab: { id: 20 } },
    );
    assert.deepEqual(otherTab.responses, [{ ok: true }]);
    assert.equal(otherTab.returnValues.every((v) => v !== true), true);
    assert.equal(harness.sentMessages.length, 1);
    assert.deepEqual(harness.sentMessages[0], {
      type: PANIC_STOP_BROADCAST_MSG,
      source: "content_esc",
      tabId: 20,
      isDouble: false,
      ts: fakeNow,
    });

    // End synthetic Esc on tab 10: still suppressed at +119ms, accepted at +120ms.
    const tEnd = fakeNow;
    assert.equal(endSyntheticEsc(10, tok10), true);
    harness.sentMessages.length = 0;

    fakeNow = tEnd + 119;
    const settling = harness.dispatchMessage(
      { type: PANIC_STOP_MSG, tabId: 10, isDouble: false, ts: fakeNow },
      { id: harness.id, tab: { id: 10 } },
    );
    assert.deepEqual(settling.responses, [{ ok: true, ignored: true, reason: "synthetic_esc" }]);
    assert.equal(harness.sentMessages.length, 0);

    fakeNow = tEnd + 120;
    const accepted = harness.dispatchMessage(
      { type: PANIC_STOP_MSG, tabId: 10, isDouble: true, ts: fakeNow },
      { id: harness.id, tab: { id: 10 } },
    );
    assert.deepEqual(accepted.responses, [{ ok: true }]);
    assert.equal(accepted.returnValues.every((v) => v !== true), true);
    assert.equal(harness.sentMessages.length, 1);
    assert.deepEqual(harness.sentMessages[0], {
      type: PANIC_STOP_BROADCAST_MSG,
      source: "content_esc",
      tabId: 10,
      isDouble: true,
      ts: fakeNow,
    });

    // Rejected sendMessage on pl.panicStop does not cause unhandledRejection.
    harness.setSendMessageImpl(() => Promise.reject(new Error("panel closed")));
    const rejectedSend = harness.dispatchMessage(
      { type: PANIC_STOP_MSG, tabId: 10, isDouble: false, ts: fakeNow },
      { id: harness.id, tab: { id: 10 } },
    );
    assert.deepEqual(rejectedSend.responses, [{ ok: true }]);
    await new Promise((r) => prevSetTimeout(r, 10));
    assert.equal(unhandledRejections.length, 0);

    // Cross-context SYNTHETIC_ESC_MSG IPC from sidepanel/full-tab suppresses pl.panicStop in SW,
    // while spoofed SYNTHETIC_ESC_MSG from an untrusted web tab is strictly rejected.
    harness.setSendMessageImpl(() => Promise.resolve({ ok: true }));
    harness.sentMessages.length = 0;

    const webSpoof = harness.dispatchMessage(
      { type: SYNTHETIC_ESC_MSG, phase: "begin", tabId: 44 },
      { id: harness.id, url: "https://evil.example/page", tab: { id: 44, url: "https://evil.example/page" } },
    );
    assert.deepEqual(webSpoof.responses, []);
    assert.equal(isSyntheticEscActive(44, fakeNow), false);

    const panelUrl = `chrome-extension://${harness.id}/sidepanel/index.html`;
    const ipcBegin = harness.dispatchMessage(
      { type: SYNTHETIC_ESC_MSG, phase: "begin", tabId: 44 },
      { id: harness.id, url: panelUrl },
    );
    assert.equal(ipcBegin.responses.length, 1);
    assert.equal(ipcBegin.responses[0].ok, true);
    const swToken = ipcBegin.responses[0].token;
    assert.ok(Number.isInteger(swToken));

    const blockedByIpc = harness.dispatchMessage(
      { type: PANIC_STOP_MSG, tabId: 44, isDouble: false, ts: fakeNow },
      { id: harness.id, tab: { id: 44, url: "https://excalidraw.com/" } },
    );
    assert.deepEqual(blockedByIpc.responses, [{ ok: true, ignored: true, reason: "synthetic_esc" }]);
    assert.equal(harness.sentMessages.length, 0);

    const ipcEnd = harness.dispatchMessage(
      { type: SYNTHETIC_ESC_MSG, phase: "end", tabId: 44, token: swToken },
      { id: harness.id, url: panelUrl, tab: { id: 99, url: panelUrl } },
    );
    assert.deepEqual(ipcEnd.responses, [{ ok: true }]);

    fakeNow += SYNTHETIC_ESC_SETTLE_MS - 1;
    const stillSettling = harness.dispatchMessage(
      { type: PANIC_STOP_MSG, tabId: 44, isDouble: false, ts: fakeNow },
      { id: harness.id, tab: { id: 44, url: "https://excalidraw.com/" } },
    );
    assert.deepEqual(stillSettling.responses, [{ ok: true, ignored: true, reason: "synthetic_esc" }]);
    assert.equal(harness.sentMessages.length, 0);

    fakeNow += 1;
    const acceptedAfterIpcSettle = harness.dispatchMessage(
      { type: PANIC_STOP_MSG, tabId: 44, isDouble: false, ts: fakeNow },
      { id: harness.id, tab: { id: 44, url: "https://excalidraw.com/" } },
    );
    assert.deepEqual(acceptedAfterIpcSettle.responses, [{ ok: true }]);
    assert.equal(harness.sentMessages.length, 1);
    assert.equal(harness.sentMessages[0].type, PANIC_STOP_BROADCAST_MSG);
    assert.equal(harness.sentMessages[0].tabId, 44);
  } finally {
    process.off("unhandledRejection", onUnhandled);
    Date.now = realNow;
    for (const handle of bootTimers) clearTimeout(handle);
    globalThis.setTimeout = prevSetTimeout;
    globalThis.fetch = prevFetch;
    globalThis.chrome = prevChrome;
    globalThis.indexedDB = prevIndexedDB;
    globalThis.IDBKeyRange = prevIDBKeyRange;
  }
}

// --- 5. tab-gate fail-closed on resolveTabId throw ---
{
  const lockCalls = [];
  const locks = {
    async request(name, opts, cb) {
      lockCalls.push({ name, mode: opts?.mode });
      return cb({ name, mode: opts?.mode });
    },
  };
  const gate = createTabGate({ locks });

  for (const toolName of ["click", "press_keys"]) {
    lockCalls.length = 0;
    let shouldThrow = true;
    let getWindowCalls = 0;
    let executeCalls = 0;

    const [wrapped] = gate.wrapTools(
      [
        {
          name: toolName,
          async execute(args) {
            executeCalls += 1;
            return { ok: true, toolName, args };
          },
        },
      ],
      {
        resolveTabId() {
          if (shouldThrow) throw new Error("没有可操作的标签。");
          return 42;
        },
        getWindowId() {
          getWindowCalls += 1;
          return 7;
        },
        getSessionId: () => "sess-gate",
      },
    );

    await assert.rejects(() => wrapped.execute({ x: 1 }), /没有可操作的标签。/);
    assert.equal(getWindowCalls, 0);
    assert.equal(lockCalls.length, 0);
    assert.equal(executeCalls, 0);

    shouldThrow = false;
    const res = await wrapped.execute({ x: 2 });
    assert.deepEqual(res, { ok: true, toolName, args: { x: 2 } });
    assert.equal(getWindowCalls, 1);
    assert.deepEqual(lockCalls, [{ name: "pagelens-tab-42", mode: "exclusive" }]);
    assert.equal(executeCalls, 1);
  }
}

// --- 6. CDP press_keys / input_batch Escape notifies SW via withSyntheticEsc ---
{
  assert.equal(isEscapeKeyEvent({ key: "Escape" }), true);
  assert.equal(isEscapeKeyEvent({ code: "Escape" }), true);
  assert.equal(isEscapeKeyEvent({ windowsVirtualKeyCode: 27 }), true);
  assert.equal(isEscapeKeyEvent({ key: "Enter", code: "Enter", windowsVirtualKeyCode: 13 }), false);

  const prevChrome = globalThis.chrome;
  const order = [];
  let activeInSw = false;
  let panicBroadcasts = 0;
  let nextSwTok = 100;
  const swActive = new Set();

  globalThis.chrome = {
    permissions: { contains: async () => true },
    runtime: {
      id: "ext-cdp-esc-test",
      sendMessage: async (msg) => {
        if (msg?.type === SYNTHETIC_ESC_MSG) {
          order.push(`${msg.phase}:${msg.tabId}`);
          if (msg.phase === "begin") {
            const token = nextSwTok++;
            swActive.add(token);
            activeInSw = swActive.size > 0;
            return { ok: true, token };
          }
          if (msg.phase === "end") {
            swActive.delete(msg.token);
            activeInSw = swActive.size > 0;
            return { ok: true };
          }
        }
        if (msg?.type === PANIC_STOP_MSG) {
          if (activeInSw) return { ok: true, ignored: true, reason: "synthetic_esc" };
          panicBroadcasts += 1;
          return { ok: true };
        }
        return { ok: true };
      },
    },
    tabs: {
      get: async (id) => ({ id, url: "https://excalidraw.com/", title: "Excalidraw" }),
    },
  };

  try {
    const cdp = {
      shortIdleMs: 1000,
      isAttached: () => true,
      getGeneration: () => 1,
      acquire: async () => ({ generation: 1, release() {} }),
      setFocusEmulated() {},
      async send(tabId, method, params) {
        if (method === "Input.dispatchKeyEvent") {
          order.push(`cdp:${params.type}:${params.key}`);
          if (params.key === "Escape" && (params.type === "keyDown" || params.type === "rawKeyDown")) {
            // Simulate content-page passive Escape listener firing synchronously on trusted CDP Escape.
            await globalThis.chrome.runtime.sendMessage({ type: PANIC_STOP_MSG, tabId, isDouble: false, ts: Date.now() });
          }
        }
        return {};
      },
      async sendIfGeneration(tabId, gen, method, params) {
        const result = await this.send(tabId, method, params);
        return { sent: true, ok: true, result, generation: gen };
      },
    };
    const tools = createCdpTools({}, {
      cdp,
      resolveTabId: async () => 77,
    });
    const byName = Object.fromEntries(tools.map((t) => [t.name, t]));

    // 1) Non-Escape key does NOT trigger syntheticEsc IPC
    const enterRes = JSON.parse(await byName.press_keys.execute({ keys: ["Enter"] }));
    assert.equal(enterRes.ok, true);
    assert.equal(order.some((x) => x.startsWith("begin:")), false);

    // 2) input_batch dispatching Escape wraps keyDown+keyUp in begin/end and blocks self-abort
    order.length = 0;
    const batchRes = JSON.parse(await byName.input_batch.execute({
      steps: [{ op: "keys", keys: ["Escape"] }],
      watchdog: "off",
    }));
    assert.equal(batchRes.ok, true);
    assert.equal(panicBroadcasts, 0, "CDP Escape inside input_batch must never trigger panic stop");
    assert.equal(order[0], "begin:77");
    assert.equal(order[order.length - 1], "end:77");
    assert.ok(order.some((x) => x.startsWith("cdp:") && x.endsWith(":Escape")));

    // 3) Real user Escape outside syntheticEsc still triggers panic stop
    await globalThis.chrome.runtime.sendMessage({ type: PANIC_STOP_MSG, tabId: 77, isDouble: false, ts: Date.now() });
    assert.equal(panicBroadcasts, 1);

    // 4) withSyntheticEsc stays safe when sendMessage throws or is absent
    let ran = false;
    await withSyntheticEsc(77, () => { ran = true; }, { runtimeSendMessage: async () => { throw new Error("sw down"); } });
    assert.equal(ran, true);
  } finally {
    globalThis.chrome = prevChrome;
  }
}

// --- 7. UI polish contracts: scoped button.stop CSS & auto-clearing footer status ---
{
  const stylesCss = fs.readFileSync(path.join(extDir, "sidepanel", "styles.css"), "utf8");
  assert.doesNotMatch(stylesCss, /^\.stop\s*\{/m, "stop button rules must be scoped so .stat-reason.stop ('正常结束') is unaffected");
  assert.match(stylesCss, /^button\.stop\s*\{/m);

  const agentLoopJs = fs.readFileSync(path.join(extDir, "sidepanel", "agent-loop.js"), "utf8");
  assert.match(agentLoopJs, /flashModelLineMeta\(narrowCheck\?\.narrow \? "已发送引导并收窄授权" : "已发送实时引导"\)/);
  assert.match(agentLoopJs, /flashModelLineMeta\("已请求停止当前会话"\)/);
  assert.match(agentLoopJs, /flashModelLineMeta\(`已请求停止全部 \$\{stopped\} 个运行中会话`\)/);
}

console.log("PASS test_panic_stop_esc_parity.mjs");
