import assert from "node:assert/strict";
import { JSDOM } from "jsdom";
import {
  PACER_STATES,
  PACER_STORAGE_KEY,
  createOriginPacer,
  originGroupOf,
} from "../lib/agent/origin-pacer.js";

const dom = new JSDOM("<!doctype html><html><body></body></html>", {
  url: "https://extension.invalid/sidepanel/index.html",
  pretendToBeVisual: true,
});
globalThis.window = dom.window;
globalThis.document = dom.window.document;
globalThis.HTMLElement = dom.window.HTMLElement;
globalThis.Node = dom.window.Node;
globalThis.Event = dom.window.Event;
globalThis.MouseEvent = dom.window.MouseEvent;

const { PACER_BAR_ID, createOriginPacerBar, initOriginPacerBar } = await import("../sidepanel/origin-pacer-bar.js");

const HALTED_URL = "https://halted.example/challenge";
const PAUSED_URL = "https://paused.example/list";
const SLOWED_URL = "https://slowed.example/item";
const NORMAL_URL = "https://ok.example/home";
const XSS_URL = "https://xss.example/challenge";
const XSS_REASON = "<img src=x onerror=alert(1)>";
const LATER_URL = "https://later.example/a";

const LIMITS = Object.freeze({
  maxInFlight: 3,
  minGapMs: 0,
  jitterRatio: 0,
  baseCooldownMs: 1_000,
  maxCooldownMs: 600_000,
  consecutiveFailuresToSlow: 2,
});

function pump() {
  return new Promise(resolve => setImmediate(resolve));
}

async function drain() {
  for (let i = 0; i < 6; i += 1) await pump();
}

function memoryStorage() {
  const bag = new Map();
  const listeners = new Set();
  return {
    listeners,
    snapshot() {
      return bag.has(PACER_STORAGE_KEY) ? structuredClone(bag.get(PACER_STORAGE_KEY)) : {};
    },
    async get(key) {
      const keys = [].concat(key ?? []);
      const out = {};
      for (const item of keys) {
        if (bag.has(item)) out[item] = structuredClone(bag.get(item));
      }
      return out;
    },
    async set(items) {
      const changes = {};
      for (const [key, value] of Object.entries(items || {})) {
        bag.set(key, structuredClone(value));
        changes[key] = { newValue: structuredClone(bag.get(key)) };
      }
      for (const listener of [...listeners]) listener(changes, "session");
      // Listener refreshes are started with `void refresh()`. Yield a turn so
      // that microtask chain settles before the next cross-context write.
      await drain();
    },
    onChanged: {
      addListener(fn) { listeners.add(fn); },
      removeListener(fn) { listeners.delete(fn); },
    },
  };
}

function createTimers() {
  let seq = 1;
  const active = new Map();
  const created = [];
  const cleared = [];
  return {
    active,
    created,
    cleared,
    setIntervalFn(fn, ms) {
      const id = seq++;
      active.set(id, { fn, ms });
      created.push({ id, ms });
      return id;
    },
    clearIntervalFn(id) {
      cleared.push(id);
      active.delete(id);
    },
    async fire() {
      const fns = [...active.values()].map(entry => entry.fn);
      assert.ok(fns.length > 0, "expected an armed countdown interval");
      for (const fn of fns) await fn();
      await drain();
    },
  };
}

function createEnv() {
  let t = 0;
  const now = () => t;
  const storage = memoryStorage();
  const timers = createTimers();
  const shared = {
    now,
    random: () => 0.5,
    sleep: async () => {},
    storage,
    defaults: { ...LIMITS },
    sellerDefaults: { ...LIMITS },
  };
  const remote = createOriginPacer(shared);
  const local = createOriginPacer(shared);
  const container = document.createElement("section");
  container.id = PACER_BAR_ID;
  container.className = "origin-pacer-bar hidden";
  container.hidden = true;
  container.setAttribute("aria-label", "站点限流与停机状态");
  document.body.append(container);
  const bar = createOriginPacerBar({
    container,
    pacer: local,
    storage,
    now,
    setIntervalFn: timers.setIntervalFn,
    clearIntervalFn: timers.clearIntervalFn,
  });
  return {
    now,
    advance(ms) { t += ms; },
    storage,
    timers,
    remote,
    local,
    container,
    bar,
  };
}

async function cleanup(env) {
  try { env?.bar?.dispose(); } catch { /* dispose is asserted on its own */ }
  env?.container?.remove();
}

function itemsOf(container) {
  return [...container.querySelectorAll(".pacer-item")];
}

function itemState(el) {
  return el.dataset.state || "";
}

function badgeText(item) {
  return item.querySelector(".pacer-badge")?.textContent ?? "";
}

function buttonText(item) {
  return item.querySelector(".pacer-resume-btn")?.textContent?.trim() ?? "";
}

async function markSlowed(pacer, url) {
  await pacer.recordSignal(url, "throttle");
  await pacer.recordSignal(url, "timeout");
}

async function markPaused(pacer, url) {
  await markSlowed(pacer, url);
  await pacer.recordSignal(url, "throttle", { retryAfterMs: 12_000 });
}

async function markHalted(pacer, url, reason) {
  const signal = { kind: "captcha" };
  if (reason != null) signal.reason = reason;
  await pacer.recordSignal(url, signal, reason != null ? { reason } : {});
}

function withTimeout(promise, ms, label) {
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(`timeout: ${label}`)), ms);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

const tests = [];
function test(name, fn) {
  tests.push({ name, fn });
}

test("exports the sidepanel pacer bar contract", () => {
  assert.equal(PACER_BAR_ID, "origin-pacer-bar");
  assert.equal(typeof createOriginPacerBar, "function");
  assert.equal(typeof initOriginPacerBar, "function");
});

test("stays hidden with an empty subtree and no interval while every origin is normal", async () => {
  const env = createEnv();
  try {
    await env.remote.getStatus(NORMAL_URL);
    assert.equal((await env.remote.getStatus(NORMAL_URL)).state, PACER_STATES.NORMAL);

    env.container.hidden = false;
    env.container.classList.remove("hidden");
    const stale = document.createElement("p");
    stale.textContent = "stale";
    env.container.append(stale);

    await env.bar.refresh();
    await drain();

    assert.equal(env.container.hidden, true, env.container.outerHTML);
    assert.equal(env.container.classList.contains("hidden"), true, env.container.outerHTML);
    assert.equal(env.container.childNodes.length, 0, env.container.outerHTML);
    assert.equal(env.container.querySelector(".pacer-item"), null);
    assert.equal(env.timers.created.length, 0, "normal origins must not arm a countdown interval");
  } finally {
    await cleanup(env);
  }
});

test("storage.onChanged reveals halted, paused, and slowed origins in severity order", async () => {
  const env = createEnv();
  try {
    assert.equal(env.storage.listeners.size, 1);
    await env.remote.getStatus(NORMAL_URL);
    await markSlowed(env.remote, SLOWED_URL);
    await markPaused(env.remote, PAUSED_URL);
    await markHalted(env.remote, HALTED_URL);

    const stored = env.storage.snapshot();
    assert.equal(stored[originGroupOf(SLOWED_URL)].state, PACER_STATES.SLOWED);
    assert.equal(stored[originGroupOf(PAUSED_URL)].state, PACER_STATES.PAUSED);
    assert.equal(stored[originGroupOf(PAUSED_URL)].cooldownUntil, 12_000);
    assert.equal(stored[originGroupOf(HALTED_URL)].state, PACER_STATES.HALTED);

    assert.equal(env.container.hidden, false, env.container.outerHTML);
    assert.equal(env.container.classList.contains("hidden"), false, env.container.outerHTML);

    const items = itemsOf(env.container);
    assert.equal(items.length, 3, env.container.innerHTML);
    assert.deepEqual(items.map(itemState), ["halted", "paused", "slowed"], env.container.innerHTML);
    assert.deepEqual(items.map(item => item.dataset.origin), [
      originGroupOf(HALTED_URL),
      originGroupOf(PAUSED_URL),
      originGroupOf(SLOWED_URL),
    ]);
    assert.ok(items[0].classList.contains("is-halted"));
    assert.ok(items[1].classList.contains("is-paused"));
    assert.ok(items[2].classList.contains("is-slowed"));
    assert.equal(buttonText(items[0]), "已处理，恢复");
    assert.equal(buttonText(items[1]), "立即恢复");
    assert.equal(buttonText(items[2]), "立即恢复");
    assert.equal(badgeText(items[1]), "冷却中 · 12s", badgeText(items[1]));
    assert.equal(env.container.textContent.includes(originGroupOf(NORMAL_URL)), false);
  } finally {
    await cleanup(env);
  }
});

test("paused countdown follows the virtual clock and the interval stops once no pause remains", async () => {
  const env = createEnv();
  try {
    await markPaused(env.remote, PAUSED_URL);
    await markSlowed(env.remote, SLOWED_URL);

    const before = itemsOf(env.container);
    assert.deepEqual(before.map(itemState), ["paused", "slowed"], env.container.innerHTML);
    assert.equal(badgeText(before[0]), "冷却中 · 12s");
    assert.ok(env.timers.created.length >= 1, "a future cooldown should arm one interval");
    assert.ok(env.timers.created.every(entry => entry.ms === 1000));

    const armed = [...env.timers.active.keys()];
    env.advance(5_000);
    await env.timers.fire();

    const ticked = itemsOf(env.container).find(item => itemState(item) === "paused");
    assert.ok(ticked, env.container.innerHTML);
    assert.equal(badgeText(ticked), "冷却中 · 7s", badgeText(ticked));

    await env.remote.resume(PAUSED_URL);
    assert.equal((await env.local.getStatus(PAUSED_URL)).state, PACER_STATES.NORMAL);

    const after = itemsOf(env.container);
    assert.deepEqual(after.map(itemState), ["slowed"], env.container.innerHTML);
    assert.equal(env.timers.active.size, 0, "no paused origin should leave the countdown armed");
    for (const id of armed) assert.ok(env.timers.cleared.includes(id), `interval ${id} was not cleared`);
    assert.equal(env.container.hidden, false);
  } finally {
    await cleanup(env);
  }
});

test("resume button clears that origin on the shared pacer and hides the bar when nothing is degraded", async () => {
  const env = createEnv();
  try {
    const resumed = [];
    const resume = env.local.resume.bind(env.local);
    env.local.resume = async (origin) => {
      resumed.push(origin);
      return resume(origin);
    };

    await markSlowed(env.remote, SLOWED_URL);
    await markPaused(env.remote, PAUSED_URL);
    await markHalted(env.remote, HALTED_URL);

    const halted = itemsOf(env.container).find(item => itemState(item) === "halted");
    assert.ok(halted, env.container.innerHTML);
    const haltedButton = halted.querySelector(".pacer-resume-btn");
    assert.equal(haltedButton.textContent.trim(), "已处理，恢复");
    haltedButton.click();
    await drain();

    assert.deepEqual(resumed, [originGroupOf(HALTED_URL)]);
    assert.equal((await env.local.getStatus(HALTED_URL)).state, PACER_STATES.NORMAL);
    assert.equal((await env.remote.getStatus(HALTED_URL)).state, PACER_STATES.NORMAL);
    assert.equal((await env.local.canStart(HALTED_URL)).ok, true);
    assert.equal((await env.remote.canStart(HALTED_URL)).ok, true);
    assert.equal(itemsOf(env.container).some(item => itemState(item) === "halted"), false);

    for (const url of [PAUSED_URL, SLOWED_URL]) {
      const origin = originGroupOf(url);
      const button = env.container.querySelector(`.pacer-item[data-origin="${origin}"] .pacer-resume-btn`);
      assert.ok(button, env.container.innerHTML);
      assert.equal(button.textContent.trim(), "立即恢复");
      button.click();
      await drain();
      assert.equal((await env.local.getStatus(url)).state, PACER_STATES.NORMAL);
      assert.equal((await env.remote.canStart(url)).ok, true);
    }

    assert.deepEqual(resumed, [
      originGroupOf(HALTED_URL),
      originGroupOf(PAUSED_URL),
      originGroupOf(SLOWED_URL),
    ]);
    assert.equal(env.container.hidden, true, env.container.outerHTML);
    assert.equal(env.container.classList.contains("hidden"), true, env.container.outerHTML);
    assert.equal(env.container.childNodes.length, 0, env.container.innerHTML);
    assert.equal(env.timers.active.size, 0);
  } finally {
    await cleanup(env);
  }
});

test("halted reasons are inserted as text and cannot plant an element", async () => {
  const env = createEnv();
  try {
    await markHalted(env.remote, XSS_URL, XSS_REASON);

    assert.equal(document.querySelector("img"), null, document.body.innerHTML);
    assert.equal(document.querySelector("script"), null, document.body.innerHTML);
    assert.equal(env.container.querySelectorAll("img").length, 0);
    const planted = [...document.querySelectorAll("*")].filter(el =>
      [...el.attributes].some(attr => attr.name.toLowerCase().startsWith("on")));
    assert.deepEqual(planted, [], document.body.innerHTML);

    const halted = itemsOf(env.container).find(item => itemState(item) === "halted");
    assert.ok(halted, env.container.innerHTML);
    const reason = halted.querySelector(".pacer-reason");
    assert.ok(reason, halted.innerHTML);
    assert.equal(reason.textContent, XSS_REASON);
    assert.equal(reason.querySelector("*"), null);
    assert.equal(/<img/i.test(reason.innerHTML), false, reason.innerHTML);
    assert.equal(buttonText(halted), "已处理，恢复");
    assert.equal(env.container.textContent.includes(XSS_REASON), true);
  } finally {
    await cleanup(env);
  }
});

test("dispose detaches the storage listener and ignores later cross-context writes", async () => {
  const env = createEnv();
  try {
    await markPaused(env.remote, PAUSED_URL);
    assert.equal(env.storage.listeners.size, 1);
    assert.ok(env.timers.active.size >= 1, "paused bar should own a live interval before dispose");
    assert.equal(itemsOf(env.container).length, 1, env.container.innerHTML);

    const armed = [...env.timers.active.keys()];
    env.bar.dispose();

    assert.equal(env.storage.listeners.size, 0);
    assert.equal(env.timers.active.size, 0);
    for (const id of armed) assert.ok(env.timers.cleared.includes(id));

    const stamp = env.container.innerHTML;
    const hidden = env.container.hidden;
    const className = env.container.className;
    await env.remote.recordSignal(LATER_URL, "captcha");
    await env.storage.set({
      [PACER_STORAGE_KEY]: {
        ...env.storage.snapshot(),
        [originGroupOf(LATER_URL)]: {
          ...(env.storage.snapshot()[originGroupOf(LATER_URL)] || {}),
          state: PACER_STATES.HALTED,
          reason: "should-not-render",
        },
      },
    });

    assert.equal(env.container.innerHTML, stamp);
    assert.equal(env.container.hidden, hidden);
    assert.equal(env.container.className, className);
    assert.equal(env.container.textContent.includes("should-not-render"), false);
    assert.equal(env.container.textContent.includes(originGroupOf(LATER_URL)), false);
  } finally {
    await cleanup(env);
  }
});

let failed = 0;
for (const { name, fn } of tests) {
  try {
    await withTimeout(Promise.resolve(fn()), 4000, name);
    console.log(`ok  ${name}`);
  } catch (err) {
    failed += 1;
    console.error(`FAIL ${name}`);
    console.error(err);
  }
}
if (failed) {
  console.error(`\n${failed} failed, ${tests.length - failed} passed`);
  process.exit(1);
}
console.log(`\n${tests.length} passed`);
