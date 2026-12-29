import assert from "node:assert/strict";
import { READ_ONLY_TOOLS } from "../lib/agent/trust/tool-classes.js";
import {
  CLIPBOARD_LOCK_KEY,
  DEFAULT_HOLD_TIMEOUT_MS,
  DEFAULT_TAB_WAIT_MS,
  TAB_INDEPENDENT_TOOLS,
  createTabGate,
  focusLockKey,
  getTabGate,
  lockModeForTool,
  tabLockKey,
} from "../lib/agent/tab-gate.js";

const SHARED = { tabMode: "shared", needsFocus: false, needsClipboard: false };
const EXCLUSIVE = { tabMode: "exclusive", needsFocus: false, needsClipboard: false };
const NONE = { tabMode: "none", needsFocus: false, needsClipboard: false };

const EXCLUSIVE_TOOLS = [
  "click",
  "fill",
  "select_option",
  "press_key",
  "act_element",
  "jev_next_action",
  "jev_run_task",
  "run_js",
  "scroll_page",
  "trusted_click",
  "set_checks",
  "hover",
  "trusted_type",
  "press_keys",
  "drag_drop",
  "input_batch",
  "upload_file",
  "handle_dialog",
  "navigate_tab",
  "reload_tab",
  "close_tab",
];

const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function defer() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function withTimeout(promise, ms, label) {
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(`${label} timed out after ${ms}ms`)), ms);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

let nextId = 1000;
function ids() {
  const base = nextId;
  nextId += 4;
  return { tabId: base, windowId: base + 1, tabB: base + 2, windowB: base + 3 };
}

function recordingLocks() {
  const events = [];
  return {
    events,
    request(name, options, callback) {
      const mode = options?.mode === "shared" ? "shared" : "exclusive";
      events.push(`acquire ${name} ${mode}`);
      return Promise.resolve(callback({ name, mode })).finally(() => {
        events.push(`release ${name}`);
      });
    },
  };
}

function gate() {
  return createTabGate({ waitTimeoutMs: 800 });
}

async function testKeysAndModes(label) {
  assert.equal(DEFAULT_TAB_WAIT_MS, 15_000, `${label} default wait`);
  assert.equal(DEFAULT_HOLD_TIMEOUT_MS, 60_000, `${label} default hold`);
  assert.equal(CLIPBOARD_LOCK_KEY, "pagelens-clipboard", `${label} clipboard key`);
  assert.equal(focusLockKey(0), "pagelens-focus-0", `${label} focus key`);
  assert.equal(focusLockKey(12), "pagelens-focus-12", `${label} focus key 12`);
  assert.equal(tabLockKey(0), "pagelens-tab-0", `${label} tab key`);
  assert.equal(tabLockKey(9), "pagelens-tab-9", `${label} tab key 9`);

  assert.deepEqual(lockModeForTool("switch_tab"), {
    tabMode: "exclusive",
    needsFocus: true,
    needsClipboard: false,
  }, `${label} switch_tab`);
  assert.deepEqual(lockModeForTool("open_tab", { active: true }), {
    tabMode: "none",
    needsFocus: true,
    needsClipboard: false,
  }, `${label} open_tab active`);
  assert.deepEqual(lockModeForTool("open_tab", { active: false }), NONE, `${label} open_tab inactive`);
  assert.deepEqual(lockModeForTool("open_tab", { active: "yes" }), NONE, `${label} open_tab strict`);
  assert.deepEqual(lockModeForTool("open_tab", {}), NONE, `${label} open_tab default`);
  assert.deepEqual(lockModeForTool("open_tab", null), NONE, `${label} open_tab null args`);

  assert.deepEqual(lockModeForTool("screenshot", {}), {
    tabMode: "exclusive",
    needsFocus: true,
    needsClipboard: false,
  }, `${label} screenshot visible`);
  assert.deepEqual(lockModeForTool("screenshot", { selector: "" }), {
    tabMode: "exclusive",
    needsFocus: true,
    needsClipboard: false,
  }, `${label} screenshot empty selector`);
  for (const args of [
    { fullPage: true },
    { selector: "#main" },
    { selector: " " },
    { cdp: true },
    { cdpEnabled: true },
    { background: true },
    { backgroundCdp: true },
  ]) {
    assert.deepEqual(lockModeForTool("screenshot", args), {
      tabMode: "exclusive",
      needsFocus: false,
      needsClipboard: false,
    }, `${label} screenshot ${JSON.stringify(args)}`);
  }
  assert.equal(lockModeForTool("screenshot", { cdp: false }).needsFocus, true, `${label} screenshot cdp false`);

  for (const name of ["paste_into_page", "clipboard_write", "copy_selection"]) {
    assert.deepEqual(lockModeForTool(name), {
      tabMode: "exclusive",
      needsFocus: false,
      needsClipboard: true,
    }, `${label} ${name}`);
  }

  for (const name of EXCLUSIVE_TOOLS) {
    const mode = lockModeForTool(name);
    assert.deepEqual(mode, EXCLUSIVE, `${label} ${name}`);
    assert.notEqual(mode, lockModeForTool(name), `${label} ${name} fresh object`);
  }
  assert.equal(READ_ONLY_TOOLS.has("scroll_page"), true, `${label} scroll_page stays read-only for trust`);
  assert.deepEqual(lockModeForTool("scroll_page"), EXCLUSIVE, `${label} scroll_page exclusive`);

  assert.equal(READ_ONLY_TOOLS.has("get_cookies"), false, `${label} get_cookies is privileged`);
  assert.deepEqual(lockModeForTool("get_cookies"), SHARED, `${label} get_cookies shared`);
  assert.deepEqual(lockModeForTool("get_cookies", null), SHARED, `${label} null args shared`);

  for (const name of READ_ONLY_TOOLS) {
    if (name === "screenshot" || name === "scroll_page") continue;
    if (TAB_INDEPENDENT_TOOLS.has(name)) {
      assert.deepEqual(lockModeForTool(name), NONE, `${label} tab-independent ${name} needs no tab lock`);
      continue;
    }
    assert.deepEqual(lockModeForTool(name), SHARED, `${label} shared ${name}`);
  }

  for (const name of ["web_search", "download_file", "create_window", "group_tabs", "unknown_tool"]) {
    assert.deepEqual(lockModeForTool(name), NONE, `${label} none ${name}`);
  }
}

async function testSharedOverlap(label) {
  const tabGate = gate();
  const { tabId } = ids();
  let entered = 0;
  const both = defer();
  const runOne = (toolName, sessionId) => tabGate.run(
    { tabId, sessionId, sessionTitle: sessionId, toolName },
    async () => {
      entered += 1;
      if (entered === 2) both.resolve();
      await both.promise;
      return toolName;
    },
  );
  const results = await withTimeout(Promise.all([
    runOne("extract_page", "read-a"),
    runOne("get_page_info", "read-b"),
  ]), 1200, `${label} shared overlap`);
  assert.deepEqual(results.sort(), ["extract_page", "get_page_info"], `${label} shared results`);
  assert.equal(entered, 2, `${label} shared both entered`);
}

async function testExclusiveSerial(label) {
  const tabGate = gate();
  const { tabId } = ids();
  const log = [];
  const held = defer();
  let release = () => {};
  const first = tabGate.run(
    { tabId, sessionId: "mut-a", sessionTitle: "甲", toolName: "click" },
    async () => {
      log.push("A1");
      held.resolve();
      await new Promise((resolve) => { release = resolve; });
      log.push("A2");
    },
  );
  try {
    await held.promise;
    let secondStarted = false;
    const second = tabGate.run(
      { tabId, sessionId: "mut-b", sessionTitle: "乙", toolName: "fill" },
      async () => {
        secondStarted = true;
        log.push("B1");
        log.push("B2");
      },
    );
    await delay(25);
    assert.equal(secondStarted, false, `${label} exclusive waiter stayed out`);
    assert.deepEqual(log, ["A1"], `${label} exclusive no cross write`);
    release();
    await withTimeout(Promise.all([first, second]), 1200, `${label} exclusive join`);
    assert.deepEqual(log, ["A1", "A2", "B1", "B2"], `${label} exclusive order`);
  } finally {
    release();
    await first.catch(() => {});
  }
}

async function testReadWriteOrdering(label) {
  const tabGate = gate();
  const { tabId } = ids();
  const log = [];
  const readHeld = defer();
  let releaseRead = () => {};
  const read = tabGate.run(
    { tabId, sessionId: "reader", toolName: "query_dom" },
    async () => {
      log.push("read-in");
      readHeld.resolve();
      await new Promise((resolve) => { releaseRead = resolve; });
      log.push("read-out");
    },
  );
  try {
    await readHeld.promise;
    let writeIn = false;
    const write = tabGate.run(
      { tabId, sessionId: "writer", toolName: "click" },
      async () => {
        writeIn = true;
        log.push("write");
      },
    );
    await delay(25);
    assert.equal(writeIn, false, `${label} write waits for read`);
    releaseRead();
    await withTimeout(Promise.all([read, write]), 1200, `${label} read then write`);
    assert.deepEqual(log, ["read-in", "read-out", "write"], `${label} read before write`);
  } finally {
    releaseRead();
    await read.catch(() => {});
  }

  const again = gate();
  const tab = ids().tabId;
  const order = [];
  const writeHeld = defer();
  let releaseWrite = () => {};
  const writing = again.run(
    { tabId: tab, sessionId: "writer-2", toolName: "press_key" },
    async () => {
      order.push("write-in");
      writeHeld.resolve();
      await new Promise((resolve) => { releaseWrite = resolve; });
      order.push("write-out");
    },
  );
  try {
    await writeHeld.promise;
    let readIn = false;
    const reading = again.run(
      { tabId: tab, sessionId: "reader-2", toolName: "extract_page" },
      async () => {
        readIn = true;
        order.push("read");
      },
    );
    await delay(25);
    assert.equal(readIn, false, `${label} read waits for write`);
    releaseWrite();
    await withTimeout(Promise.all([writing, reading]), 1200, `${label} write then read`);
    assert.deepEqual(order, ["write-in", "write-out", "read"], `${label} write before read`);
  } finally {
    releaseWrite();
    await writing.catch(() => {});
  }
}

async function testDifferentTabsParallel(label) {
  const tabGate = gate();
  const { tabId, tabB } = ids();
  let entered = 0;
  const both = defer();
  const runOne = (id, sessionId) => tabGate.run(
    { tabId: id, sessionId, toolName: "click" },
    async () => {
      entered += 1;
      if (entered === 2) both.resolve();
      await both.promise;
      return id;
    },
  );
  const results = await withTimeout(Promise.all([
    runOne(tabId, "tab-a"),
    runOne(tabB, "tab-b"),
  ]), 1200, `${label} different tabs`);
  assert.deepEqual(results.sort(), [tabId, tabB].sort(), `${label} different tabs results`);
}

async function testReentry(label) {
  const tabGate = gate();
  const { tabId } = ids();
  let inner = false;
  let shared = false;
  let other = false;
  const parked = defer();
  let release = () => {};
  let otherRun;
  const outer = tabGate.run(
    { tabId, sessionId: "same", sessionTitle: "同会话", toolName: "act_element" },
    async () => {
      await tabGate.run(
        { tabId, sessionId: "same", toolName: "click" },
        async () => { inner = true; },
      );
      await tabGate.run(
        { tabId, sessionId: "same", toolName: "extract_page" },
        async () => { shared = true; },
      );
      otherRun = tabGate.run(
        { tabId, sessionId: "other", sessionTitle: "别人", toolName: "fill" },
        async () => { other = true; },
      );
      parked.resolve();
      await new Promise((resolve) => { release = resolve; });
    },
  );
  try {
    await withTimeout(parked.promise, 1200, `${label} reentry park`);
    assert.equal(inner, true, `${label} nested exclusive reentered`);
    assert.equal(shared, true, `${label} exclusive reentered shared`);
    await delay(25);
    assert.equal(other, false, `${label} other session waits for outer`);
    release();
    await withTimeout(Promise.all([outer, otherRun]), 1200, `${label} reentry join`);
    assert.equal(other, true, `${label} other session entered after release`);
  } finally {
    release();
    await outer.catch(() => {});
  }

  const locks = recordingLocks();
  const scripted = createTabGate({ locks, waitTimeoutMs: 400 });
  const tab = ids().tabId;
  await withTimeout(scripted.run(
    { tabId: tab, sessionId: "same", toolName: "act_element" },
    async () => {
      await scripted.run({ tabId: tab, sessionId: "same", toolName: "click" }, async () => "inner");
      await scripted.run({ tabId: tab, sessionId: "same", toolName: "query_dom" }, async () => "shared");
    },
  ), 1200, `${label} scripted reentry`);
  const acquires = locks.events.filter((line) => line.startsWith("acquire "));
  assert.deepEqual(acquires, [`acquire ${tabLockKey(tab)} exclusive`], `${label} reentry skips request`);
}

async function testBusyTimeout(label) {
  const tabGate = createTabGate({ waitTimeoutMs: 70 });
  const { tabId, windowId, tabB } = ids();
  const held = defer();
  let release = () => {};
  let ran = false;
  const holder = tabGate.run(
    { tabId, sessionId: "holder", sessionTitle: "甲", toolName: "click" },
    async () => {
      held.resolve();
      await new Promise((resolve) => { release = resolve; });
    },
  );
  try {
    await held.promise;
    const started = Date.now();
    await assert.rejects(
      tabGate.run(
        { tabId, sessionId: "waiter", toolName: "fill", waitTimeoutMs: 60 },
        async () => { ran = true; },
      ),
      (err) => {
        assert.equal(err.code, "TAB_BUSY", `${label} busy code`);
        assert.equal(err.tabId, tabId, `${label} busy tab`);
        assert.equal(err.holderTitle, "甲", `${label} busy title`);
        assert.equal(err.holderSessionId, "holder", `${label} busy session`);
        assert.equal(typeof err.waitedMs, "number", `${label} busy waited type`);
        assert.ok(err.waitedMs >= 40, `${label} busy waited ${err.waitedMs}`);
        assert.ok(err.waitedMs < 1500, `${label} busy waited bounded`);
        assert.match(err.message, new RegExp(`标签 ${tabId} 正被「甲」使用，已等待 \\d+ms。`), `${label} busy message`);
        return true;
      },
    );
    assert.equal(ran, false, `${label} busy fn skipped`);
    assert.ok(Date.now() - started < 1500, `${label} busy returned promptly`);
    const later = tabGate.run(
      { tabId, sessionId: "later", toolName: "click" },
      async () => "later",
    );
    release();
    assert.equal(await withTimeout(later, 1200, `${label} after busy`), "later");
    await holder;
  } finally {
    release();
    await holder.catch(() => {});
  }

  const focusGate = createTabGate({ waitTimeoutMs: 50 });
  const focusHeld = defer();
  let releaseFocus = () => {};
  const focusHolder = focusGate.runFocus(windowId, { sessionId: "focus-holder", sessionTitle: "前台" }, async () => {
    focusHeld.resolve();
    await new Promise((resolve) => { releaseFocus = resolve; });
  });
  try {
    await focusHeld.promise;
    await assert.rejects(
      focusGate.runFocus(windowId, { sessionId: "focus-waiter", waitTimeoutMs: 40 }, async () => "nope"),
      (err) => {
        assert.equal(err.code, "TAB_BUSY", `${label} focus busy code`);
        assert.equal(err.holderTitle, "前台", `${label} focus busy title`);
        assert.match(err.message, new RegExp(`窗口 ${windowId} 前台正被「前台」占用，已等待 \\d+ms。`), `${label} focus message`);
        return true;
      },
    );
  } finally {
    releaseFocus();
    await focusHolder.catch(() => {});
  }

  const clipGate = createTabGate({ waitTimeoutMs: 50 });
  const clipHeld = defer();
  let releaseClip = () => {};
  const clipHolder = clipGate.run(
    { tabId, sessionId: "clip-holder", sessionTitle: "剪贴", toolName: "paste_into_page" },
    async () => {
      clipHeld.resolve();
      await new Promise((resolve) => { releaseClip = resolve; });
    },
  );
  try {
    await clipHeld.promise;
    await assert.rejects(
      clipGate.run(
        { tabId: tabB, sessionId: "clip-waiter", toolName: "clipboard_write", waitTimeoutMs: 40 },
        async () => "nope",
      ),
      (err) => {
        assert.equal(err.code, "TAB_BUSY", `${label} clipboard busy code`);
        assert.equal(err.tabId, tabB, `${label} clipboard busy tab`);
        assert.equal(err.holderTitle, "剪贴", `${label} clipboard busy title`);
        assert.match(err.message, /剪贴板正被「剪贴」占用，已等待 \d+ms。/, `${label} clipboard message`);
        return true;
      },
    );
  } finally {
    releaseClip();
    await clipHolder.catch(() => {});
  }

  const named = createTabGate({ waitTimeoutMs: 40 });
  const namedHeld = defer();
  let releaseNamed = () => {};
  const namedHolder = named.run(
    { tabId: tabB, sessionId: "sess-9", sessionTitle: "", toolName: "click" },
    async () => {
      namedHeld.resolve();
      await new Promise((resolve) => { releaseNamed = resolve; });
    },
  );
  try {
    await namedHeld.promise;
    await assert.rejects(
      named.run({ tabId: tabB, sessionId: "other", toolName: "fill", waitTimeoutMs: 35 }, async () => {}),
      (err) => {
        assert.equal(err.holderSessionId, "sess-9", `${label} session fallback id`);
        assert.equal(err.holderTitle, "", `${label} empty title`);
        assert.match(err.message, /正被「sess-9」使用/, `${label} session fallback message`);
        return true;
      },
    );
  } finally {
    releaseNamed();
    await namedHolder.catch(() => {});
  }
}

async function testAbort(label) {
  const tabGate = gate();
  const { tabId } = ids();
  const held = defer();
  let release = () => {};
  const holder = tabGate.run(
    { tabId, sessionId: "holder", toolName: "click" },
    async () => {
      held.resolve();
      await new Promise((resolve) => { release = resolve; });
    },
  );
  const ac = new AbortController();
  let ran = false;
  try {
    await held.promise;
    const waiter = tabGate.run(
      { tabId, sessionId: "waiter", signal: ac.signal, toolName: "fill" },
      async () => { ran = true; },
    );
    await delay(20);
    ac.abort();
    await assert.rejects(waiter, (err) => {
      assert.equal(err.name, "AbortError", `${label} abort name`);
      return true;
    });
    assert.equal(ran, false, `${label} aborted fn skipped`);
    const later = tabGate.run({ tabId, sessionId: "later", toolName: "click" }, async () => "after-abort");
    release();
    assert.equal(await withTimeout(later, 1200, `${label} after abort`), "after-abort");
    await holder;
  } finally {
    release();
    ac.abort();
    await holder.catch(() => {});
  }

  let requests = 0;
  const locks = {
    request() {
      requests += 1;
      return Promise.reject(new Error("should not request"));
    },
  };
  const blocked = createTabGate({ locks });
  const pre = new AbortController();
  pre.abort();
  let preRan = false;
  await assert.rejects(
    blocked.run({ tabId, signal: pre.signal, toolName: "click" }, async () => { preRan = true; }),
    (err) => {
      assert.equal(err.name, "AbortError", `${label} preabort name`);
      return true;
    },
  );
  await assert.rejects(
    blocked.runFocus(ids().windowId, { signal: pre.signal }, async () => { preRan = true; }),
    (err) => err.name === "AbortError",
  );
  assert.equal(requests, 0, `${label} preabort skips request`);
  assert.equal(preRan, false, `${label} preabort skips fn`);
}

async function testFocus(label) {
  const tabGate = gate();
  const { tabId, windowId, tabB, windowB } = ids();
  const log = [];
  const held = defer();
  let release = () => {};
  const switching = tabGate.run(
    { windowId, tabId, sessionId: "switcher", toolName: "switch_tab" },
    async () => {
      log.push("switch-in");
      held.resolve();
      await new Promise((resolve) => { release = resolve; });
      log.push("switch-out");
    },
  );
  try {
    await held.promise;
    let focusIn = false;
    let shotIn = false;
    const focus = tabGate.runFocus(windowId, { sessionId: "shot", sessionTitle: "截图" }, async () => {
      focusIn = true;
      log.push("focus");
    });
    const shot = tabGate.run(
      { windowId, tabId: tabB, sessionId: "visible", toolName: "screenshot", args: {} },
      async () => {
        shotIn = true;
        log.push("shot");
      },
    );
    await delay(25);
    assert.equal(focusIn, false, `${label} runFocus waits`);
    assert.equal(shotIn, false, `${label} screenshot waits for focus`);
    release();
    await withTimeout(Promise.all([switching, focus, shot]), 1200, `${label} focus join`);
    assert.deepEqual(log, ["switch-in", "switch-out", "focus", "shot"], `${label} focus order`);
  } finally {
    release();
    await switching.catch(() => {});
  }

  const parallel = gate();
  const left = ids();
  let entered = 0;
  const both = defer();
  const runWindow = (windowId) => parallel.runFocus(windowId, { sessionId: `w-${windowId}` }, async () => {
    entered += 1;
    if (entered === 2) both.resolve();
    await both.promise;
  });
  await withTimeout(Promise.all([
    runWindow(left.windowId),
    runWindow(left.windowB),
  ]), 1200, `${label} different windows`);
  assert.equal(entered, 2, `${label} different windows overlapped`);

  const active = gate();
  const window = ids().windowId;
  const activeHeld = defer();
  let releaseActive = () => {};
  const foreground = active.run(
    { windowId: window, sessionId: "open-a", toolName: "open_tab", args: { active: true } },
    async () => {
      activeHeld.resolve();
      await new Promise((resolve) => { releaseActive = resolve; });
    },
  );
  try {
    await activeHeld.promise;
    let inactiveRan = false;
    let activeRan = false;
    const inactive = active.run(
      { windowId: window, sessionId: "open-b", toolName: "open_tab", args: { active: false } },
      async () => { inactiveRan = true; },
    );
    const queued = active.run(
      { windowId: window, sessionId: "open-c", toolName: "open_tab", args: { active: true } },
      async () => { activeRan = true; },
    );
    await withTimeout(inactive, 1200, `${label} inactive open_tab`);
    assert.equal(inactiveRan, true, `${label} inactive open_tab skips focus`);
    await delay(20);
    assert.equal(activeRan, false, `${label} active open_tab waits for focus`);
    releaseActive();
    await withTimeout(Promise.all([foreground, queued]), 1200, `${label} active open_tab join`);
  } finally {
    releaseActive();
    await foreground.catch(() => {});
  }
  void windowB;
}

async function testClipboardSerial(label) {
  const tabGate = gate();
  const { tabId, tabB } = ids();
  const log = [];
  const held = defer();
  let release = () => {};
  const paste = tabGate.run(
    { tabId, sessionId: "paste", toolName: "paste_into_page" },
    async () => {
      log.push("paste-in");
      held.resolve();
      await new Promise((resolve) => { release = resolve; });
      log.push("paste-out");
    },
  );
  try {
    await held.promise;
    let wrote = false;
    const write = tabGate.run(
      { tabId: tabB, sessionId: "write", toolName: "clipboard_write" },
      async () => {
        wrote = true;
        log.push("write");
      },
    );
    await delay(25);
    assert.equal(wrote, false, `${label} clipboard waits across tabs`);
    release();
    await withTimeout(Promise.all([paste, write]), 1200, `${label} clipboard join`);
    assert.deepEqual(log, ["paste-in", "paste-out", "write"], `${label} clipboard order`);
  } finally {
    release();
    await paste.catch(() => {});
  }
}

async function testOwnership(label) {
  const tabGate = createTabGate({ holdTimeoutMs: 80, waitTimeoutMs: 200 });
  const { tabId, tabB } = ids();
  assert.equal(tabGate.claimTab(tabId, { sessionId: "" }), false, `${label} empty session rejected`);
  assert.equal(tabGate.claimTab(tabId, {}), false, `${label} missing session rejected`);
  assert.equal(tabGate.getTabOwner(tabId), null, `${label} unclaimed`);
  assert.deepEqual(tabGate.checkTabOwnership(tabId, "a"), { owned: true, owner: null }, `${label} free is owned`);

  assert.equal(tabGate.claimTab(tabId, { sessionId: "a", title: "原标题" }), true, `${label} claim`);
  const owner = tabGate.getTabOwner(tabId);
  assert.equal(owner.sessionId, "a", `${label} owner session`);
  assert.equal(owner.title, "原标题", `${label} owner title`);
  assert.equal(typeof owner.claimedAt, "number", `${label} owner time`);
  owner.title = "mutated";
  owner.sessionId = "zzz";
  assert.equal(tabGate.getTabOwner(tabId).title, "原标题", `${label} owner copy`);
  assert.equal(tabGate.getTabOwner(tabId).sessionId, "a", `${label} owner copy session`);

  assert.equal(tabGate.claimTab(tabId, { sessionId: "b", title: "窃取" }), false, `${label} no steal`);
  assert.equal(tabGate.getTabOwner(tabId).sessionId, "a", `${label} owner unchanged`);

  const before = tabGate.getTabOwner(tabId).claimedAt;
  await delay(20);
  assert.equal(tabGate.claimTab(tabId, { sessionId: "a", title: "" }), true, `${label} renew`);
  const renewed = tabGate.getTabOwner(tabId);
  assert.equal(renewed.title, "原标题", `${label} empty title keeps previous`);
  assert.ok(renewed.claimedAt > before, `${label} renew updates claimedAt`);
  assert.equal(tabGate.claimTab(tabId, { sessionId: "a", title: "新标题" }), true, `${label} replace title`);
  assert.equal(tabGate.getTabOwner(tabId).title, "新标题", `${label} title replaced`);

  const checked = tabGate.checkTabOwnership(tabId, "a");
  assert.equal(checked.owned, true, `${label} same session owned`);
  assert.equal(checked.owner.sessionId, "a", `${label} check owner`);
  const other = tabGate.checkTabOwnership(tabId, "b");
  assert.equal(other.owned, false, `${label} other session not owned`);
  assert.equal(other.owner.title, "新标题", `${label} other sees owner`);

  tabGate.releaseTab(tabId, "b");
  assert.equal(tabGate.getTabOwner(tabId).sessionId, "a", `${label} wrong release is a no-op`);
  tabGate.releaseTab(tabId, "a");
  assert.equal(tabGate.getTabOwner(tabId), null, `${label} releaseTab`);

  assert.equal(tabGate.claimTab(tabId, { sessionId: "a", title: "A" }), true);
  assert.equal(tabGate.claimTab(tabB, { sessionId: "a", title: "A2" }), true);
  const extra = ids().tabId;
  assert.equal(tabGate.claimTab(extra, { sessionId: "b", title: "B" }), true);
  tabGate.releaseSessionTabs("a");
  assert.equal(tabGate.getTabOwner(tabId), null, `${label} session tabs released`);
  assert.equal(tabGate.getTabOwner(tabB), null, `${label} second session tab released`);
  assert.equal(tabGate.getTabOwner(extra).sessionId, "b", `${label} other session lease remains`);
  tabGate.releaseSessionTabs("b");

  assert.equal(tabGate.claimTab(tabId, { sessionId: "a", title: "将过期" }), true);
  await delay(50);
  assert.equal(tabGate.claimTab(tabId, { sessionId: "a" }), true, `${label} renew before ttl`);
  await delay(50);
  assert.equal(tabGate.getTabOwner(tabId)?.sessionId, "a", `${label} lease alive after renew`);
  await delay(90);
  assert.equal(tabGate.getTabOwner(tabId), null, `${label} lease expired`);
  assert.deepEqual(tabGate.checkTabOwnership(tabId, "b"), { owned: true, owner: null }, `${label} expired is free`);
  assert.equal(tabGate.claimTab(tabId, { sessionId: "b", title: "接手" }), true, `${label} claim after expiry`);
  tabGate.releaseSessionTabs("b");
}

async function testWrapTools(label) {
  const quiet = gate();
  const { tabId } = ids();
  const events = [];
  const raw = {
    name: "click",
    description: "点击",
    parameters: { type: "object" },
    risk: "low",
    async execute(args) {
      return `${this.name}:${args.k}`;
    },
  };
  const note = { name: "note", description: "无执行" };
  const wrapped = quiet.wrapTools([raw, note], {
    getWindowId: 7,
    resolveTabId: async (args) => args.tabId,
    getSessionId: "wrap",
    getSessionTitle: async () => "包装",
    onWaitState(state) { events.push(state); },
  });
  assert.equal(wrapped[0].description, "点击", `${label} wrap keeps description`);
  assert.deepEqual(wrapped[0].parameters, { type: "object" }, `${label} wrap keeps parameters`);
  assert.equal(wrapped[0].risk, "low", `${label} wrap keeps fields`);
  assert.notEqual(wrapped[0].execute, raw.execute, `${label} wrap replaces execute`);
  assert.equal(wrapped[1], note, `${label} non-execute unchanged`);
  assert.deepEqual(quiet.wrapTools(null), [], `${label} wrap non-array`);
  const value = await wrapped[0].execute({ k: "ok", tabId });
  assert.equal(value, "click:ok", `${label} wrap calls through`);
  await delay(15);
  assert.deepEqual(events, [], `${label} uncontended skips wait state`);

  const busy = createTabGate({ waitTimeoutMs: 50 });
  const held = defer();
  let release = () => {};
  const holder = busy.run(
    { tabId, sessionId: "holder", sessionTitle: "占用", toolName: "fill" },
    async () => {
      held.resolve();
      await new Promise((resolve) => { release = resolve; });
    },
  );
  const waitEvents = [];
  const tools = busy.wrapTools([
    {
      name: "click",
      description: "点击",
      parameters: { type: "object" },
      async execute() { return "ran"; },
    },
    {
      name: "web_search",
      async execute() { return "searched"; },
    },
  ], {
    getWindowId: () => 3,
    resolveTabId: (args) => args.tabId,
    getSessionId: () => "waiter",
    getSessionTitle: "等待",
    onWaitState(state) { waitEvents.push(state); },
  });
  try {
    await held.promise;
    const searched = tools[1].execute({ tabId, q: "x" });
    assert.equal(await withTimeout(searched, 500, `${label} web_search`), "searched");
    await assert.rejects(tools[0].execute({ tabId }), (err) => {
      assert.equal(err.code, "TAB_BUSY", `${label} wrap busy code`);
      assert.equal(err.tabId, tabId, `${label} wrap busy tab`);
      assert.equal(err.holderTitle, "占用", `${label} wrap busy title`);
      assert.match(err.message, new RegExp(`标签 ${tabId} 正被「占用」使用`), `${label} wrap busy message`);
      return true;
    });
    assert.deepEqual(waitEvents, [
      { waiting: true, tabId, toolName: "click" },
      { waiting: false },
    ], `${label} wrap wait states`);
  } finally {
    release();
    await holder.catch(() => {});
  }
}

async function testWrapSkipsUnboundTab(label) {
  assert.equal(lockModeForTool("copy_selection").needsClipboard, true, `${label} copy_selection clipboard`);
  assert.deepEqual(lockModeForTool("copy_selection"), {
    tabMode: "exclusive",
    needsFocus: false,
    needsClipboard: true,
  }, `${label} copy_selection mode`);

  const locks = recordingLocks();
  const tabGate = createTabGate({ locks, waitTimeoutMs: 300 });
  let resolves = 0;
  let windows = 0;
  const tools = tabGate.wrapTools([
    { name: "list_tabs", async execute() { return "tabs"; } },
    {
      name: "open_tab",
      async execute(args) {
        return args?.active === true ? "opened-active" : "opened";
      },
    },
    { name: "click", async execute() { return "clicked"; } },
  ], {
    getWindowId() {
      windows += 1;
      return 42;
    },
    resolveTabId() {
      resolves += 1;
      throw new Error("没有可操作的标签。");
    },
    getSessionId: "wrap-unbound",
    getSessionTitle: "未绑定",
  });
  const byName = Object.fromEntries(tools.map((tool) => [tool.name, tool]));

  resolves = 0;
  windows = 0;
  locks.events.length = 0;
  assert.equal(await byName.list_tabs.execute({}), "tabs", `${label} list_tabs runs`);
  assert.equal(resolves, 0, `${label} list_tabs skips resolve`);
  assert.equal(windows, 0, `${label} list_tabs skips window`);
  assert.deepEqual(locks.events, [], `${label} list_tabs takes no lock`);

  resolves = 0;
  windows = 0;
  locks.events.length = 0;
  assert.equal(
    await byName.open_tab.execute({ url: "https://example.com", active: false }),
    "opened",
    `${label} inactive open_tab runs`,
  );
  assert.equal(resolves, 0, `${label} inactive open_tab skips resolve`);
  assert.equal(windows, 0, `${label} inactive open_tab skips window`);
  assert.deepEqual(locks.events, [], `${label} inactive open_tab takes no lock`);

  resolves = 0;
  windows = 0;
  locks.events.length = 0;
  assert.equal(
    await byName.open_tab.execute({ url: "https://example.com", active: true }),
    "opened-active",
    `${label} active open_tab runs`,
  );
  assert.equal(resolves, 0, `${label} active open_tab skips resolve`);
  assert.equal(windows, 1, `${label} active open_tab reads window`);
  await delay(0);
  assert.deepEqual(locks.events, [
    "acquire pagelens-focus-42 exclusive",
    "release pagelens-focus-42",
  ], `${label} active open_tab focus only`);

  resolves = 0;
  windows = 0;
  locks.events.length = 0;
  await assert.rejects(
    () => byName.click.execute({}),
    /没有可操作的标签/,
    `${label} click fails closed when tab resolution fails`,
  );
  assert.equal(resolves, 1, `${label} click tried resolve`);
  assert.equal(windows, 0, `${label} click stops before window`);
  assert.deepEqual(locks.events, [], `${label} click resolve failure takes no lock`);
}

async function testWrapForwardsRuntimeAndSignal(label) {
  const tabGate = gate();
  const { tabId } = ids();
  const seen = [];
  const tools = tabGate.wrapTools([
    {
      name: "input_batch",
      async execute(args, runtime) {
        seen.push({ name: "input_batch", runtime });
        return runtime?.signal?.aborted ? "aborted" : `ok:${args.step}`;
      },
    },
    {
      name: "list_tabs",
      async execute(_args, runtime) {
        seen.push({ name: "list_tabs", runtime });
        return "tabs";
      },
    },
    {
      name: "web_search",
      async execute(_args, runtime) {
        seen.push({ name: "web_search", runtime });
        return "searched";
      },
    },
  ], {
    getWindowId: 1,
    resolveTabId: () => tabId,
    getSessionId: "rt-caller",
  });
  const byName = Object.fromEntries(tools.map((t) => [t.name, t]));
  const ac = new AbortController();
  const runtime = { signal: ac.signal, tag: "rt" };
  assert.equal(await byName.input_batch.execute({ step: 1 }, runtime), "ok:1", `${label} forwards runtime`);
  assert.equal(await byName.list_tabs.execute({}, runtime), "tabs", `${label} list_tabs forwards runtime`);
  assert.equal(await byName.web_search.execute({}, runtime), "searched", `${label} unlocked forwards runtime`);
  assert.deepEqual(seen.map((s) => s.runtime), [runtime, runtime, runtime], `${label} exact runtime forwarded`);

  const held = defer();
  let release = () => {};
  const holder = tabGate.run({ tabId, sessionId: "rt-holder", toolName: "click" }, async () => {
    held.resolve();
    await new Promise((resolve) => { release = resolve; });
  });
  try {
    await held.promise;
    const queuedAbort = new AbortController();
    const waiter = byName.input_batch.execute({ step: 2 }, { signal: queuedAbort.signal });
    await delay(20);
    queuedAbort.abort();
    await assert.rejects(waiter, (err) => err?.name === "AbortError", `${label} queued runtime abort`);
  } finally {
    release();
    await holder.catch(() => {});
  }
}

async function testOrderReleaseAndThrow(label) {
  const locks = recordingLocks();
  const tabGate = createTabGate({ locks, waitTimeoutMs: 300 });
  await tabGate.run(
    { windowId: 0, tabId: 0, sessionId: "order", toolName: "switch_tab" },
    async () => { locks.events.push("fn"); },
  );
  await delay(0);
  assert.deepEqual(locks.events, [
    "acquire pagelens-focus-0 exclusive",
    "acquire pagelens-tab-0 exclusive",
    "fn",
    "release pagelens-tab-0",
    "release pagelens-focus-0",
  ], `${label} switch order`);

  const clipLocks = recordingLocks();
  const clipGate = createTabGate({ locks: clipLocks, waitTimeoutMs: 300 });
  await clipGate.run(
    { tabId: 4, sessionId: "paste", toolName: "paste_into_page" },
    async () => { clipLocks.events.push("fn"); },
  );
  await delay(0);
  assert.deepEqual(clipLocks.events, [
    `acquire ${tabLockKey(4)} exclusive`,
    `acquire ${CLIPBOARD_LOCK_KEY} exclusive`,
    "fn",
    `release ${CLIPBOARD_LOCK_KEY}`,
    `release ${tabLockKey(4)}`,
  ], `${label} clipboard order`);

  const tab = ids().tabId;
  const real = gate();
  await assert.rejects(
    real.run({ tabId: tab, sessionId: "boom", toolName: "click" }, async () => {
      throw new Error("boom");
    }),
    (err) => {
      assert.equal(err.message, "boom", `${label} throw message`);
      assert.equal(err.code, undefined, `${label} throw is not busy`);
      return true;
    },
  );
  assert.equal(
    await real.run({ tabId: tab, sessionId: "next", toolName: "fill" }, async () => "ok"),
    "ok",
    `${label} throw released the lock`,
  );

  await assert.rejects(real.run({ tabId: tab }, null), TypeError);
  await assert.rejects(real.runFocus(1, {}, "nope"), TypeError);

  const { windowId, tabId } = ids();
  const held = defer();
  let release = () => {};
  const holder = real.run(
    { tabId, sessionId: "tab-holder", sessionTitle: "标签主", toolName: "click" },
    async () => {
      held.resolve();
      await new Promise((resolve) => { release = resolve; });
    },
  );
  try {
    await held.promise;
    await assert.rejects(
      real.run(
        { windowId, tabId, sessionId: "switcher", toolName: "switch_tab", waitTimeoutMs: 50 },
        async () => "should-not",
      ),
      (err) => {
        assert.equal(err.code, "TAB_BUSY", `${label} second stage busy`);
        assert.match(err.message, /正被「标签主」使用/, `${label} second stage is the tab`);
        return true;
      },
    );
    let focusRan = false;
    await withTimeout(real.runFocus(windowId, { sessionId: "focus-next" }, async () => {
      focusRan = true;
    }), 500, `${label} focus released after tab timeout`);
    assert.equal(focusRan, true, `${label} focus free after partial acquire`);
  } finally {
    release();
    await holder.catch(() => {});
  }
}

async function testBatchNoSameSessionReentry(label) {
  const tabGate = gate();
  const { tabId } = ids();
  const order = [];
  const entered = defer();
  let releaseBatch = () => {};
  const batch = tabGate.run(
    { tabId, sessionId: "same", sessionTitle: "同会话", toolName: "input_batch" },
    async () => {
      order.push("batch-start");
      entered.resolve();
      await new Promise((resolve) => { releaseBatch = resolve; });
      order.push("batch-end");
    },
  );
  try {
    await withTimeout(entered.promise, 1200, `${label} batch entered`);
    const click = tabGate.run(
      { tabId, sessionId: "same", toolName: "click" },
      async () => { order.push("click"); },
    );
    const read = tabGate.run(
      { tabId, sessionId: "same", toolName: "extract_page" },
      async () => { order.push("read"); },
    );
    const secondBatch = tabGate.run(
      { tabId, sessionId: "same", toolName: "input_batch" },
      async () => { order.push("batch2"); },
    );
    await delay(25);
    assert.deepEqual(order, ["batch-start"], `${label} same-session tools wait for input_batch`);
    releaseBatch();
    await withTimeout(Promise.all([batch, click, read, secondBatch]), 1200, `${label} batch join`);
    assert.equal(order[0], "batch-start");
    assert.equal(order[1], "batch-end");
  } finally {
    releaseBatch();
    await batch.catch(() => {});
  }

  const order2 = [];
  const clickHeld = defer();
  let releaseClick = () => {};
  const firstClick = tabGate.run(
    { tabId, sessionId: "same", toolName: "click" },
    async () => {
      order2.push("click-start");
      clickHeld.resolve();
      await new Promise((resolve) => { releaseClick = resolve; });
      order2.push("click-end");
    },
  );
  try {
    await withTimeout(clickHeld.promise, 1200, `${label} click entered`);
    const waitingBatch = tabGate.run(
      { tabId, sessionId: "same", toolName: "input_batch" },
      async () => { order2.push("batch"); },
    );
    await delay(25);
    assert.deepEqual(order2, ["click-start"], `${label} input_batch waits for active same-session lock`);
    releaseClick();
    await withTimeout(Promise.all([firstClick, waitingBatch]), 1200, `${label} click then batch`);
    assert.deepEqual(order2, ["click-start", "click-end", "batch"]);
  } finally {
    releaseClick();
    await firstClick.catch(() => {});
  }
}

async function testUnlockedToolOverlaps(label) {
  const tabGate = gate();
  const { tabId } = ids();
  const held = defer();
  let release = () => {};
  const holder = tabGate.run(
    { tabId, sessionId: "holder", toolName: "click" },
    async () => {
      held.resolve();
      await new Promise((resolve) => { release = resolve; });
    },
  );
  try {
    await held.promise;
    const searched = await withTimeout(
      tabGate.run({ tabId, sessionId: "search", toolName: "web_search" }, async () => "found"),
      500,
      `${label} web_search during click`,
    );
    assert.equal(searched, "found", `${label} web_search ignores tab lock`);
  } finally {
    release();
    await holder.catch(() => {});
  }
}

async function suite(label) {
  await testKeysAndModes(label);
  await testSharedOverlap(label);
  await testExclusiveSerial(label);
  await testReadWriteOrdering(label);
  await testDifferentTabsParallel(label);
  await testReentry(label);
  await testBatchNoSameSessionReentry(label);
  await testBusyTimeout(label);
  await testAbort(label);
  await testFocus(label);
  await testClipboardSerial(label);
  await testOwnership(label);
  await testWrapTools(label);
  await testWrapSkipsUnboundTab(label);
  await testWrapForwardsRuntimeAndSignal(label);
  await testOrderReleaseAndThrow(label);
  await testUnlockedToolOverlaps(label);
  if (label === "memory") {
    const first = getTabGate();
    assert.equal(getTabGate(), first, "memory getTabGate singleton");
    assert.equal(typeof first.run, "function", "memory singleton run");
    assert.equal(typeof first.wrapTools, "function", "memory singleton wrap");
  }
}

await suite("memory");
await import("./fixtures/web-locks.mjs");
await suite("web-locks");
console.log("tab-gate tests passed");
