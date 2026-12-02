import assert from "node:assert/strict";
import { createCdp, DEFAULT_IDLE_MS, DEFAULT_SHORT_IDLE_MS } from "../lib/cdp.js";
import { createCdpTools, withDialogGuard } from "../lib/agent/cdp-tools.js";

assert.equal(DEFAULT_SHORT_IDLE_MS, 2500);
assert.equal(DEFAULT_IDLE_MS, 20000);

const flush = () => new Promise((resolve) => setImmediate(resolve));

function createClock() {
  let now = 0;
  let seq = 0;
  const timers = new Set();
  return {
    setTimer(fn, ms) {
      const timer = { fn, at: now + Number(ms), cleared: false, seq: seq++ };
      timers.add(timer);
      return timer;
    },
    clearTimer(timer) {
      if (timer) timer.cleared = true;
    },
    async advance(ms) {
      const target = now + ms;
      for (;;) {
        let next = null;
        for (const timer of timers) {
          if (timer.cleared || timer.at > target) continue;
          if (!next || timer.at < next.at || (timer.at === next.at && timer.seq < next.seq)) next = timer;
        }
        if (!next) break;
        now = next.at;
        next.cleared = true;
        next.fn();
        await flush();
        await flush();
      }
      now = target;
      await flush();
    },
  };
}

function makeApi() {
  const counts = { attach: 0, detach: 0 };
  const calls = [];
  const listeners = { event: [], detach: [] };
  const api = {
    failFocus: false,
    attach: async (target) => {
      counts.attach += 1;
      calls.push({ method: "attach", target });
    },
    detach: async (target) => {
      counts.detach += 1;
      calls.push({ method: "detach", target });
    },
    sendCommand: async (target, method, params) => {
      calls.push({ method, params, tabId: target.tabId });
      if (api.failFocus && method === "Emulation.setFocusEmulationEnabled" && params?.enabled === true) {
        const err = new Error("Another debugger is already attached");
        err.code = "DEBUGGER_BUSY";
        throw err;
      }
      return {};
    },
    onEvent: { addListener: (fn) => listeners.event.push(fn) },
    onDetach: { addListener: (fn) => listeners.detach.push(fn) },
  };
  return {
    api,
    counts,
    calls,
    emitDetach(tabId) {
      for (const fn of listeners.detach) fn({ tabId });
    },
  };
}

function makeCdp(api, clock = createClock(), { idleMs = DEFAULT_IDLE_MS, shortIdleMs = DEFAULT_SHORT_IDLE_MS } = {}) {
  return createCdp({
    api,
    idleMs,
    shortIdleMs,
    setTimer: (fn, ms) => clock.setTimer(fn, ms),
    clearTimer: (timer) => clock.clearTimer(timer),
  });
}

const toolsOf = (cdp) => Object.fromEntries(createCdpTools({}, {
  cdp,
  resolveTabId: async () => 7,
  getRefItem: () => ({ error: "没有控件快照" }),
}).map((tool) => [tool.name, tool]));

// 1. 普通 DOM 工具在未挂载标签上不 attach。
{
  const harness = makeApi();
  const cdp = makeCdp(harness.api);
  const ran = [];
  const guarded = Object.fromEntries(withDialogGuard([
    { name: "click", async execute(args) { ran.push(["click", args.selector]); return "clicked"; } },
    { name: "fill", async execute(args) { ran.push(["fill", args.selector]); return "filled"; } },
    { name: "select_option", async execute(args) { ran.push(["select_option", args.selector]); return "selected"; } },
  ], { cdp, resolveTabId: async () => 4, enabled: true }).map((tool) => [tool.name, tool]));
  assert.equal(await guarded.click.execute({ selector: "#go" }), "clicked");
  assert.equal(await guarded.fill.execute({ selector: "#mail", value: "a" }), "filled");
  assert.equal(await guarded.select_option.execute({ selector: "#sel", value: "a" }), "selected");
  assert.deepEqual(ran.map((entry) => entry[0]), ["click", "fill", "select_option"]);
  assert.equal(harness.counts.attach, 0, "DOM tools do not attach");
  assert.equal(cdp.isAttached(4), false);
}

let scriptHandler = async () => [{ result: null }];
globalThis.chrome = {
  tabs: { get: async (id) => ({ id, url: "https://shop.example/item", title: "item", status: "complete", windowId: 1 }) },
  webNavigation: {
    getFrame: async () => ({ frameId: 7, parentFrameId: 0, url: "https://pay.example/frame" }),
  },
  scripting: { executeScript: (opts) => scriptHandler(opts) },
};

// 2. 只读、参数非法、找不到目标都不 attach。
{
  const harness = makeApi();
  const cdp = makeCdp(harness.api);
  const tools = toolsOf(cdp);
  scriptHandler = async (opts) => {
    if (opts.func?.name === "checkStates") {
      const spec = opts.args?.[0] || {};
      if (!Array.isArray(spec.labels) || spec.labels.length === 0) {
        return [{ result: { items: [{ label: "A", checked: true, disabled: false }] } }];
      }
      return [{
        result: {
          results: spec.labels.map((label) => ({
            want: label, found: true, label, checked: true, disabled: false, ambiguous: false, x: 4, y: 6,
          })),
        },
      }];
    }
    if (opts.func?.name === "locateElement") {
      return [{ result: { ok: false, notFound: true, error: "没有可见元素" } }];
    }
    return [{ result: null }];
  };
  const listed = JSON.parse(await tools.set_checks.execute({}));
  assert.equal(listed.ok, true);
  assert.equal(listed.items[0].label, "A");
  assert.equal(harness.counts.attach, 0, "listing checks does not attach");
  const checked = JSON.parse(await tools.set_checks.execute({ labels: ["A"], checked: true }));
  assert.equal(checked.ok, true);
  assert.equal(checked.results[0].checked, true);
  assert.equal(harness.counts.attach, 0, "an already-checked box does not attach");
  const badKeys = JSON.parse(await tools.press_keys.execute({ keys: ["NotAKey"] }));
  assert.equal(badKeys.ok, false);
  assert.match(badKeys.error, /按键/);
  assert.equal(harness.counts.attach, 0, "invalid keys do not attach");
  const missing = JSON.parse(await tools.trusted_click.execute({ selector: "#missing" }));
  assert.equal(missing.ok, false);
  assert.match(missing.error, /没有可见元素|定位失败/);
  assert.equal(harness.counts.attach, 0, "a missing target does not attach");
  assert.equal(harness.calls.filter((call) => call.method === "Input.dispatchMouseEvent").length, 0);
}

// 3. 同一标签的并发挂载合并成一次，外部占用仍是 DEBUGGER_BUSY。
{
  let attached = false;
  const pending = [];
  let attachCalls = 0;
  const listeners = { event: [], detach: [] };
  const api = {
    attach: () => {
      attachCalls += 1;
      return new Promise((resolve, reject) => {
        pending.push(() => {
          if (attached) reject(new Error("Another debugger is already attached"));
          else {
            attached = true;
            resolve();
          }
        });
      });
    },
    detach: async () => {},
    sendCommand: async () => ({}),
    onEvent: { addListener: (fn) => listeners.event.push(fn) },
    onDetach: { addListener: (fn) => listeners.detach.push(fn) },
  };
  const cdp = makeCdp(api);
  const flights = Promise.all([cdp.ensure(7), cdp.acquire(7), cdp.ensure(7)]);
  await flush();
  assert.equal(attachCalls, 1, "concurrent ensure/acquire share one attach");
  assert.equal(pending.length, 1);
  pending[0]();
  const [session, lease] = await flights;
  assert.equal(session.attached, true);
  assert.equal(typeof lease.release, "function");
  lease.release();
  assert.equal(attachCalls, 1);

  const busy = makeCdp({
    ...api,
    attach: async () => {
      throw new Error("Another debugger is already attached");
    },
  });
  await assert.rejects(busy.send(9, "Runtime.evaluate", {}), (err) => err?.code === "DEBUGGER_BUSY");
}

// 4. 在飞 attaching 期间 detach，attach 完成后立刻分离。
{
  const harness = makeApi();
  let finish = () => {};
  harness.api.attach = () => new Promise((resolve) => {
    harness.counts.attach += 1;
    finish = resolve;
  });
  const cdp = makeCdp(harness.api);
  const pending = cdp.ensure(7);
  await flush();
  assert.equal(cdp.isAttached(7), false);
  await cdp.detach(7);
  assert.equal(harness.counts.detach, 0, "detach waits for the in-flight attach");
  finish();
  await assert.rejects(pending, /调试会话已断开/);
  assert.equal(harness.counts.detach, 1, "the completed attach detaches immediately");
  assert.equal(cdp.isAttached(7), false);
}

// 5. 引用计数挡住长短空闲；最后一个释放后按短空闲分离。
{
  const clock = createClock();
  const harness = makeApi();
  const cdp = makeCdp(harness.api, clock);
  const first = await cdp.acquire(7);
  const second = await cdp.acquire(7);
  assert.equal(harness.counts.attach, 1);
  await clock.advance(DEFAULT_SHORT_IDLE_MS + DEFAULT_IDLE_MS);
  assert.equal(harness.counts.detach, 0, "holders suppress both idle windows");
  assert.equal(cdp.isAttached(7), true);
  first.release();
  await clock.advance(DEFAULT_SHORT_IDLE_MS + DEFAULT_IDLE_MS);
  assert.equal(harness.counts.detach, 0, "one remaining holder still suppresses detach");
  assert.equal(cdp.isAttached(7), true);
  second.release();
  await clock.advance(DEFAULT_SHORT_IDLE_MS - 1);
  assert.equal(harness.counts.detach, 0);
  assert.equal(cdp.isAttached(7), true);
  await clock.advance(1);
  assert.equal(harness.counts.detach, 1, "the last release detaches at the short idle");
  assert.equal(cdp.isAttached(7), false);
}

// 6. sendIfAttached 在外部断开后绝不重新 attach。
{
  const harness = makeApi();
  const cdp = makeCdp(harness.api);
  await cdp.ensure(7);
  const before = harness.counts.attach;
  harness.emitDetach(7);
  assert.equal(cdp.isAttached(7), false);
  const result = await cdp.sendIfAttached(7, "Input.setInterceptDrags", { enabled: false });
  assert.equal(result, undefined);
  assert.equal(harness.counts.attach, before, "sendIfAttached does not reattach");
  assert.equal(harness.calls.filter((call) => call.method === "Input.setInterceptDrags").length, 0);
}

// 7. 焦点模拟成对恢复；打开失败时不发送关闭。
{
  const harness = makeApi();
  const cdp = makeCdp(harness.api);
  const tools = toolsOf(cdp);
  const clicked = JSON.parse(await tools.trusted_click.execute({ x: 4, y: 6 }));
  assert.equal(clicked.ok, true);
  assert.deepEqual(
    harness.calls.filter((call) => call.method === "Emulation.setFocusEmulationEnabled").map((call) => call.params.enabled),
    [true, false],
  );

  const failed = makeApi();
  failed.api.failFocus = true;
  const failing = toolsOf(makeCdp(failed.api));
  await assert.rejects(
    failing.trusted_click.execute({ x: 1, y: 2 }),
    (err) => err?.code === "DEBUGGER_BUSY",
  );
  assert.equal(
    failed.calls.filter((call) => call.method === "Emulation.setFocusEmulationEnabled" && call.params?.enabled === false).length,
    0,
    "a failed focus emulation is not paired with a disable",
  );
}

// 8. 外部 onDetach 立刻拒绝文件选择等待，不等超时。
{
  const harness = makeApi();
  const cdp = makeCdp(harness.api);
  await cdp.ensure(7);
  const chooser = cdp.waitFileChooser(7, 5000);
  harness.emitDetach(7);
  const timeout = new Promise((resolve) => {
    const timer = setTimeout(() => resolve("timeout"), 300);
    timer.unref?.();
  });
  const result = await Promise.race([
    chooser.then(() => "resolved", (err) => err),
    timeout,
  ]);
  assert.ok(result instanceof Error, "file chooser rejects when the debugger detaches");
  assert.match(result.message, /调试会话已断开/);
}

// 9. 重名 iframe 拒绝派发坐标。
{
  const harness = makeApi();
  const cdp = makeCdp(harness.api);
  const tools = toolsOf(cdp);
  scriptHandler = async (opts) => {
    const name = opts.func?.name;
    if (name === "locateElement") {
      const missing = { ok: false, notFound: true, error: "没有可见元素" };
      if (opts.target?.allFrames) {
        return [
          { frameId: 0, result: missing },
          { frameId: 7, result: { ok: true, x: 8, y: 9, tag: "button", text: "支付", count: 1 } },
        ];
      }
      return [{ result: missing }];
    }
    if (name === "iframeRect") return [{ result: { ambiguous: true, count: 2 } }];
    return [{ result: null }];
  };
  const ambiguous = JSON.parse(await tools.trusted_click.execute({ selector: "#pay" }));
  assert.equal(ambiguous.ok, false);
  assert.match(ambiguous.error, /2 个相同地址的 iframe/);
  const mouse = harness.calls.filter((call) => call.method === "Input.dispatchMouseEvent");
  assert.equal(mouse.length, 0, "an ambiguous iframe does not dispatch a point");
  assert.equal(mouse.some((call) => !Number.isFinite(call.params?.x) || !Number.isFinite(call.params?.y)), false);
}

// 10. 拖拽复核 from 时 noScroll，且不第二次解析 to。
{
  const harness = makeApi();
  const cdp = makeCdp(harness.api);
  const tools = toolsOf(cdp);
  const specs = [];
  scriptHandler = async (opts) => {
    if (opts.func?.name !== "locateElement") return [{ result: null }];
    const spec = opts.args?.[0] || {};
    specs.push(spec);
    const at = spec.selector === "#to" ? { x: 40, y: 50 } : { x: 10, y: 20 };
    return [{ result: { ok: true, ...at, tag: "div", text: spec.selector, count: 1 } }];
  };
  const dropped = JSON.parse(await tools.drag_drop.execute({ from: { selector: "#from" }, to: { selector: "#to" } }));
  assert.equal(dropped.ok, true);
  assert.deepEqual(specs.map((spec) => `${spec.selector}:${spec.noScroll === true}`), ["#from:false", "#to:false", "#from:true"]);
}

console.log("test_cdp_lifecycle ok");
