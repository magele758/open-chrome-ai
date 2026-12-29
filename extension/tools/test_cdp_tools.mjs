import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { createCdpTools, readFocusedField, withDialogGuard } from "../lib/agent/cdp-tools.js";
import { createAgentTools, checkHitlRequirement, resolveHitlTargetUrl } from "../lib/agent/tools.js";
import { createCdp } from "../lib/cdp.js";
import { dragMoveEvents, keyEvents, mouseClickEvents, parseCombo } from "../lib/cdp-input.js";
import { safeRelativeFilename, waitForDownload } from "../lib/agent/browser-api-tools.js";

// ---- 纯函数 ----
const [selAll, selAllUp] = keyEvents("Control+A");
assert.equal(selAll.type, "rawKeyDown");
assert.equal(selAll.modifiers, 2);
assert.deepEqual(selAll.commands, ["selectAll"], "accelerator shortcuts carry the editing command");
assert.equal(selAll.text, undefined);
assert.equal(selAllUp.type, "keyUp");
assert.deepEqual(keyEvents("Meta+V")[0].commands, ["paste"]);
assert.deepEqual(keyEvents("Control+Shift+Z")[0].commands, ["redo"]);
const mac = { platform: "MacIntel" };
const linux = { platform: "Linux x86_64" };
assert.equal(parseCombo("mod+A", mac).modifiers, 4);
assert.equal(parseCombo("Mod+A", linux).modifiers, 2);
assert.equal(parseCombo("Control+A", mac).modifiers, 2, "explicit Control stays Control on Mac");
assert.equal(parseCombo("Meta+A", linux).modifiers, 4, "explicit Meta stays Meta on Linux");
assert.deepEqual(keyEvents("Mod+A", mac), keyEvents("Meta+A"));
assert.equal(keyEvents("Mod+A", mac)[0].key, "a");
assert.equal(keyEvents("Mod+C", linux)[0].key, "c");
assert.equal(keyEvents("Mod+V", linux)[0].key, "v");
assert.equal(keyEvents("Mod+Z", mac)[0].key, "z");
assert.equal(keyEvents("Mod+Shift+Z", linux)[0].key, "Z");
assert.deepEqual(keyEvents("Mod+Shift+Z", linux), keyEvents("Control+Shift+Z"));
assert.equal(keyEvents("A")[0].key, "A");
const [typed] = keyEvents("a");
assert.equal(typed.type, "keyDown");
assert.equal(typed.text, "a");
assert.equal(typed.windowsVirtualKeyCode, 65);
assert.equal(keyEvents("Shift+a")[0].text, "A");
assert.equal(keyEvents("Enter")[0].text, "\r");
assert.equal(keyEvents("F5")[0].windowsVirtualKeyCode, 116);
assert.equal(keyEvents("ArrowDown")[0].windowsVirtualKeyCode, 40);
assert.throws(() => parseCombo("Hyper+A"), /修饰键/);
assert.throws(() => parseCombo("Foo"), /按键/);
assert.throws(() => parseCombo(""), /不能为空/);

const dbl = mouseClickEvents(10, 20, { clickCount: 2 });
assert.deepEqual(dbl.map((e) => e.type), ["mouseMoved", "mousePressed", "mouseReleased", "mousePressed", "mouseReleased"]);
assert.equal(dbl[3].clickCount, 2);
assert.equal(mouseClickEvents(1, 1, { button: "right" })[1].buttons, 2);
assert.throws(() => mouseClickEvents(1, 1, { button: "x" }), /鼠标/);
const drag = dragMoveEvents({ x: 0, y: 0 }, { x: 80, y: 40 }, 4);
assert.equal(drag.at(-1).type, "mouseReleased");
assert.deepEqual([drag.at(-2).x, drag.at(-2).y], [80, 40]);

assert.equal(safeRelativeFilename("../../etc/passwd"), "etc/passwd");
assert.equal(safeRelativeFilename("/abs/a:b?.pdf"), "abs/a_b_.pdf");
assert.equal(safeRelativeFilename(""), "");

// ---- CDP 会话 ----
const calls = [];
const listeners = { event: [], detach: [] };
let handler = () => ({});
const api = {
  attach: async (target) => calls.push({ method: "attach", target }),
  detach: async (target) => calls.push({ method: "detach", target }),
  sendCommand: async (target, method, params) => {
    calls.push({ method, params, tabId: target.tabId });
    return handler(method, params);
  },
  onEvent: { addListener: (f) => listeners.event.push(f) },
  onDetach: { addListener: (f) => listeners.detach.push(f) },
};
const emit = (tabId, method, params) => listeners.event.forEach((f) => f({ tabId }, method, params));
const names = () => calls.map((c) => c.method);

let timers = [];
const cdp = createCdp({
  api,
  idleMs: 1000,
  setTimer: (fn) => {
    const t = { fn };
    timers.push(t);
    return t;
  },
  clearTimer: (t) => (timers = timers.filter((x) => x !== t)),
});
await cdp.send(5, "Runtime.evaluate", {});
await cdp.send(5, "Runtime.evaluate", {});
assert.equal(names().filter((n) => n === "attach").length, 1, "attach once per tab");
assert.equal(names().filter((n) => n === "Page.enable").length, 0, "Runtime.evaluate does not enable page events");
await cdp.ensurePageEvents(5);
assert.equal(names().filter((n) => n === "Page.enable").length, 1, "page events turn on when requested");
await cdp.ensurePageEvents(5);
assert.equal(names().filter((n) => n === "Page.enable").length, 1, "Page.enable is idempotent");
assert.equal(timers.length, 1, "idle timer is re-armed, not stacked");
timers[0].fn();
await Promise.resolve();
assert.ok(names().includes("detach"), "idle detach removes the debugging banner");
await cdp.send(5, "Runtime.evaluate", {});
assert.equal(names().filter((n) => n === "attach").length, 2, "re-attaches on demand");

emit(5, "Page.javascriptDialogOpening", { type: "confirm", message: "确定删除？" });
assert.equal(cdp.pendingDialog(5).message, "确定删除？");
const waited = cdp.watchDialog(5);
assert.equal((await waited.promise).type, "confirm", "already-open dialog resolves immediately");
emit(5, "Page.javascriptDialogClosed", {});
assert.equal(cdp.pendingDialog(5), null);
listeners.detach.forEach((f) => f({ tabId: 5 }));
assert.equal(cdp.isAttached(5), false, "external detach (user closed banner) is tracked");

const busy = createCdp({
  api: { ...api, attach: async () => { throw new Error("Another debugger is already attached to the tab"); } },
  idleMs: 0,
});
await assert.rejects(busy.send(9, "X"), /DevTools/);

// ---- 工具 ----
const tabsInfo = { 5: { id: 5, url: "https://a.example/", title: "A 页面" } };
let scriptHandler = () => [{ result: null }];
const scriptCalls = [];
globalThis.chrome = {
  tabs: { get: async (id) => tabsInfo[id] },
  scripting: {
    executeScript: async (opts) => {
      scriptCalls.push({ name: opts.func.name, target: opts.target, args: opts.args });
      return scriptHandler(opts);
    },
  },
  webNavigation: { getFrame: async ({ frameId }) => ({ frameId, parentFrameId: frameId === 8 ? 7 : 0, url: "https://pay.example/frame" }) },
};
const images = [];
const ctx = { getTabId: () => 5, settings: { cdpInput: true }, cdp, setImage: (u) => images.push(u) };
const tools = createAgentTools(ctx);
const by = Object.fromEntries(tools.map((t) => [t.name, t]));
for (const n of ["trusted_click", "hover", "trusted_type", "press_keys", "drag_drop", "input_batch", "upload_file", "handle_dialog", "download_file", "list_downloads", "save_page_mhtml", "recently_closed_tabs", "restore_closed_tab", "web_search"]) {
  assert.ok(by[n], `tool ${n}`);
}
const off = createAgentTools({ ...ctx, settings: { cdpInput: false } });
assert.ok(!off.some((t) => t.name === "trusted_click"), "CDP tools hidden when the setting is off");
assert.ok(!off.some((t) => t.name === "input_batch"), "input_batch requires CDP input");
assert.ok(off.some((t) => t.name === "download_file"), "downloads do not need the debugger");

function createBatchHarness({ context = {}, ...options } = {}) {
  const sent = [];
  const lifecycle = [];
  let commandHandler = () => ({});
  let onEvent;
  let onDetach;
  const batchCdp = createCdp({
    idleMs: 0,
    shortIdleMs: 0,
    api: {
      attach: async ({ tabId }) => lifecycle.push({ tabId, action: "attach" }),
      sendCommand: async ({ tabId }, method, params) => {
        sent.push({ tabId, method, params });
        return commandHandler(method, params, tabId);
      },
      onEvent: { addListener: (listener) => { onEvent = listener; } },
      onDetach: { addListener: (listener) => { onDetach = listener; } },
    },
  });
  const acquire = batchCdp.acquire;
  batchCdp.acquire = async (tabId, options) => {
    lifecycle.push({ tabId, action: "acquire" });
    const lease = await acquire(tabId, options);
    return {
      ...lease,
      release() {
        lifecycle.push({ tabId, action: "release" });
        lease.release();
      },
    };
  };
  const resolveTabId = async ({ tabId = 5 }) => tabId;
  const batchTools = createCdpTools({ ...ctx, ...context }, { ...options, cdp: batchCdp, resolveTabId });
  const inputBatch = batchTools.find((tool) => tool.name === "input_batch");
  assert.ok(inputBatch, "the CDP tool factory exposes input_batch");
  return {
    batchTools,
    inputBatch,
    guardOptions: { cdp: batchCdp, resolveTabId, enabled: true, eagerAttach: true },
    lifecycle,
    sent,
    handleCommand(handler) { commandHandler = handler; },
    emit(tabId, method, params) { onEvent({ tabId }, method, params); },
    detach(tabId) { onDetach({ tabId }); },
  };
}

const located = (over = {}) => ({ ok: true, x: 120, y: 80, page: { x: 100, y: 500, w: 40, h: 20 }, tag: "button", text: "提交", count: 1, ...over });
scriptHandler = (opts) => [{ frameId: 0, result: opts.func.name === "locateElement" ? located() : null }];

const mouseTypes = () => calls.filter((c) => c.method === "Input.dispatchMouseEvent").map((c) => c.params);
calls.length = 0;
const clicked = JSON.parse(await by.trusted_click.execute({ selector: "#go" }));
assert.equal(clicked.ok, true);
assert.deepEqual(mouseTypes().map((e) => e.type), ["mouseMoved", "mousePressed", "mouseReleased"]);
assert.deepEqual([mouseTypes()[1].x, mouseTypes()[1].y], [120, 80]);
assert.deepEqual(calls.find((c) => c.method === "Emulation.setFocusEmulationEnabled")?.params, { enabled: true }, "input works without OS focus");
assert.deepEqual(
  calls.filter((c) => c.method === "Emulation.setFocusEmulationEnabled").map((c) => c.params.enabled),
  [true, false],
  "focus emulation is enabled and restored as a pair",
);

calls.length = 0;
await by.trusted_click.execute({ selector: "#go", button: "right" });
assert.equal(mouseTypes()[1].button, "right");
calls.length = 0;
await by.trusted_click.execute({ selector: "#go", double: true });
assert.equal(mouseTypes().length, 5);
calls.length = 0;
await by.trusted_click.execute({ x: 7, y: 9 });
assert.deepEqual([mouseTypes()[1].x, mouseTypes()[1].y], [7, 9], "explicit coordinates skip locating");

scriptHandler = (opts) => [{ result: opts.func.name === "locateElement" ? { ok: false, covered: true, error: "目标被其他元素遮挡", blocker: { tag: "div", text: "Cookie 横幅" } } : null }];
calls.length = 0;
const covered = JSON.parse(await by.trusted_click.execute({ selector: "#go" }));
assert.equal(covered.ok, false);
assert.match(covered.error, /Cookie 横幅/);
assert.equal(mouseTypes().length, 0, "a covered target must not be clicked");
assert.match(await by.trusted_click.execute({}), /需要/);

// 跨域 iframe：顶层找不到 -> 所有 frame -> 加上 iframe 在顶层的偏移
scriptHandler = (opts) => {
  if (opts.func.name === "iframeRect") return [{ result: { x: 100, y: 50 } }];
  if (opts.func.name === "locateElement" && opts.target.allFrames) {
    return [{ frameId: 0, result: { ok: false, notFound: true } }, { frameId: 7, result: located({ x: 30, y: 40 }) }];
  }
  if (opts.func.name === "locateElement") return [{ result: { ok: false, notFound: true, error: "没有可见元素" } }];
  return [{ result: null }];
};
calls.length = 0;
const inFrame = JSON.parse(await by.trusted_click.execute({ selector: "#pay" }));
assert.equal(inFrame.ok, true);
assert.deepEqual([mouseTypes()[1].x, mouseTypes()[1].y], [130, 90], "iframe offset is added to frame-local coordinates");

// 键盘
scriptHandler = () => [{ result: located() }];
calls.length = 0;
const pressed = JSON.parse(await by.press_keys.execute({ keys: ["Control+A", "Control+C"] }));
assert.equal(pressed.ok, true);
const keyCalls = calls.filter((c) => c.method === "Input.dispatchKeyEvent").map((c) => c.params);
assert.deepEqual(keyCalls.filter((e) => e.type === "rawKeyDown").map((e) => e.commands[0]), ["selectAll", "copy"]);
assert.equal(JSON.parse(await by.press_keys.execute({ keys: ["Hyper+A"] })).ok, false, "bad combos fail before any input");

calls.length = 0;
await by.trusted_type.execute({ selector: "#ed", value: "你好", clear: true, submit: true });
assert.deepEqual(
  calls.filter((c) => /^Input\.(insertText|dispatchKeyEvent)$/.test(c.method)).map((c) => `${c.method.slice(6)}:${c.params.type || ""}:${c.params.key || c.params.text}`),
  [
    "dispatchKeyEvent:rawKeyDown:a",
    "dispatchKeyEvent:keyUp:a",
    "dispatchKeyEvent:rawKeyDown:Delete",
    "dispatchKeyEvent:keyUp:Delete",
    "insertText::你好",
    "dispatchKeyEvent:keyDown:Enter",
    "dispatchKeyEvent:keyUp:Enter",
  ],
  "clear -> insert -> submit order",
);
const typedCalls = calls.filter((c) => c.method === "Input.insertText");
assert.equal(typedCalls[0].params.text, "你好");
assert.ok(calls.filter((c) => c.method === "Input.dispatchKeyEvent").some((c) => c.params.commands?.[0] === "selectAll"), "clear selects all first");
assert.ok(calls.some((c) => c.method === "Input.dispatchKeyEvent" && c.params.key === "Enter"), "submit presses Enter");

// trusted_type 点击后若未聚焦或焦点落到错误字段，必须在发全选/删除/写入前中止；submit=true 提交后失焦仍返回 ok: true
calls.length = 0;
scriptHandler = (opts) => {
  if (opts.func.name === "locateElement") return [{ result: located() }];
  if (opts.func.name === "readFocusedField") return [{ result: { focused: false, matchesTarget: false, valueMatches: false, valueLength: 0, textLength: 0 } }];
  return [{ result: null }];
};
const unfocusedType = JSON.parse(await by.trusted_type.execute({ selector: "#ed", value: "你好", clear: true }));
assert.equal(unfocusedType.ok, false, "unfocused trusted_type must fail before dispatching edits");
assert.equal(unfocusedType.dispatched, false, "must not dispatch clear/insertText when target lacks focus");
assert.equal(calls.filter((c) => /^Input\.(insertText|dispatchKeyEvent)$/.test(c.method)).length, 0, "no delete or insertText sent on unfocused target");
assert.equal(unfocusedType.verified.focused, false);
assert.ok(unfocusedType.error);

calls.length = 0;
let submitReadCount = 0;
scriptHandler = (opts) => {
  if (opts.func.name === "locateElement") return [{ result: located() }];
  if (opts.func.name === "readFocusedField") {
    submitReadCount += 1;
    // First call is pre-focus verification (target focused), second call is post-submit (blurred by submit).
    return [{
      result: submitReadCount === 1
        ? { focused: true, matchesTarget: true, valueMatches: false, valueLength: 0, textLength: 0 }
        : { focused: false, matchesTarget: false, valueMatches: false, valueLength: 0, textLength: 0 },
    }];
  }
  return [{ result: null }];
};
const submittedType = JSON.parse(await by.trusted_type.execute({ selector: "#ed", value: "你好", submit: true }));
assert.equal(submittedType.ok, true, "submit may legitimately blur the field after focused typing");

calls.length = 0;
scriptHandler = (opts) => {
  if (opts.func.name === "locateElement") return [{ result: located() }];
  if (opts.func.name === "readFocusedField") return [{ result: { focused: true, matchesTarget: false, valueMatches: false, valueLength: 5, textLength: 0 } }];
  return [{ result: null }];
};
const wrongTargetType = JSON.parse(await by.trusted_type.execute({ selector: "#ed", value: "你好", clear: true }));
assert.equal(wrongTargetType.ok, false, "wrong focused field must not report ok: true");
assert.equal(wrongTargetType.dispatched, false, "wrong focused field must abort before deleting/inserting");
assert.equal(calls.filter((c) => /^Input\.(insertText|dispatchKeyEvent)$/.test(c.method)).length, 0, "wrong focused field must remain untouched");

scriptHandler = (opts) => {
  if (opts.func.name === "locateElement") return [{ result: located() }];
  if (opts.func.name === "readFocusedField") return [{ result: { focused: true, matchesTarget: true, valueMatches: false, valueLength: 5, textLength: 0 } }];
  return [{ result: null }];
};
const staleValueType = JSON.parse(await by.trusted_type.execute({ selector: "#ed", value: "你好", clear: true }));
assert.equal(staleValueType.ok, false, "mismatched/stale value must not report ok: true");
assert.equal(staleValueType.dispatched, true);
scriptCalls.length = 0;
scriptHandler = (opts) => {
  if (opts.func.name === "iframeRect") return [{ result: { x: 100, y: 50 } }];
  if (opts.func.name === "locateElement" && opts.target.allFrames) {
    return [{ frameId: 0, result: { ok: false, notFound: true } }, { frameId: 7, result: located({ x: 30, y: 40 }) }];
  }
  if (opts.func.name === "locateElement") return [{ result: { ok: false, notFound: true } }];
  if (opts.func.name === "readFocusedField") {
    return [{ result: { focused: true, matchesTarget: true, valueMatches: true, valueLength: 2, textLength: 0 } }];
  }
  return [{ result: null }];
};
const frameType = JSON.parse(await by.trusted_type.execute({ selector: "#pay-input", value: "你好", clear: true }));
assert.equal(frameType.ok, true);
assert.equal(frameType.verified.matchesTarget, true);
assert.equal(frameType.verified.valueMatches, true);
const readCalls = scriptCalls.filter((c) => c.name === "readFocusedField");
assert.equal(readCalls.length, 2, "must run pre-focus check and post-type readback in the owning iframe");
assert.deepEqual(readCalls[0].target.frameIds, [7], "pre-focus readFocusedField must run in the owning iframe");
const readCall = readCalls[1];
assert.deepEqual(readCall.target.frameIds, [7], "post-type readFocusedField must run in the owning iframe");
assert.equal(readCall.args[0].expectedValue, "你好");
assert.equal(readCall.args[0].clear, true);
{
  const require = createRequire(import.meta.url);
  const { JSDOM } = require("jsdom");
  const dom = new JSDOM('<body><input id="a" value="old"><input id="b" value="new"><div id="rich" contenteditable="true" tabindex="0">line1\nline2\n</div><div id="host">host text</div></body>');
  const prevDoc = globalThis.document;
  const prevStyle = globalThis.getComputedStyle;
  const prevRect = dom.window.Element.prototype.getBoundingClientRect;
  dom.window.Element.prototype.getBoundingClientRect = () => ({ x: 0, y: 0, width: 100, height: 24 });
  const host = dom.window.document.getElementById("host");
  const sr = host.attachShadow({ mode: "open" });
  sr.innerHTML = '<input id="inner" value="shadow-val">';
  globalThis.document = dom.window.document;
  globalThis.getComputedStyle = dom.window.getComputedStyle.bind(dom.window);
  try {
    const a = dom.window.document.getElementById("a");
    const b = dom.window.document.getElementById("b");
    const rich = dom.window.document.getElementById("rich");
    rich.focus();
    assert.deepEqual(readFocusedField({ selector: "#rich", expectedValue: "line1\nline2", clear: true }), {
      focused: true,
      valueLength: 0,
      textLength: 12,
      matchesTarget: true,
      valueMatches: true,
    });
    b.focus();
    assert.deepEqual(readFocusedField({ selector: "#a", expectedValue: "new", clear: true }), {
      focused: true,
      valueLength: 3,
      textLength: 0,
      matchesTarget: false,
      valueMatches: false,
    });
    a.focus();
    assert.deepEqual(readFocusedField({ selector: "#a", expectedValue: "new", clear: true }), {
      focused: true,
      valueLength: 3,
      textLength: 0,
      matchesTarget: true,
      valueMatches: false,
    });
    a.value = "new";
    assert.deepEqual(readFocusedField({ selector: "#a", expectedValue: "new", clear: true }), {
      focused: true,
      valueLength: 3,
      textLength: 0,
      matchesTarget: true,
      valueMatches: true,
    });
    const inner = sr.getElementById("inner");
    inner.focus();
    assert.deepEqual(readFocusedField({ selector: "#host", expectedValue: "host text", clear: true }), {
      focused: true,
      valueLength: 10,
      textLength: 0,
      matchesTarget: false,
      valueMatches: false,
    });
    assert.deepEqual(readFocusedField({ selector: "#inner", expectedValue: "shadow-val", clear: true }), {
      focused: true,
      valueLength: 10,
      textLength: 0,
      matchesTarget: true,
      valueMatches: true,
    });
  } finally {
    dom.window.Element.prototype.getBoundingClientRect = prevRect;
    globalThis.document = prevDoc;
    globalThis.getComputedStyle = prevStyle;
  }
}
scriptHandler = () => [{ result: located() }];

// 拖拽：原生拖放被拦截后补发 drag 事件
handler = (method, params) => {
  if (method === "Input.dispatchMouseEvent" && params.type === "mouseMoved" && params.buttons === 1) {
    emit(5, "Input.dragIntercepted", { data: { items: [{ mimeType: "text/plain", data: "x" }], dragOperationsMask: 1 } });
  }
  return {};
};
calls.length = 0;
const dragged = JSON.parse(await by.drag_drop.execute({ from: { selector: "#a" }, to: { x: 300, y: 200 } }));
assert.equal(dragged.ok, true);
assert.equal(dragged.nativeDrag, true);
assert.deepEqual(calls.filter((c) => c.method === "Input.dispatchDragEvent").map((c) => c.params.type), ["dragEnter", "dragOver", "drop"]);
assert.equal(calls.at(-1).params.enabled, false, "drag interception is switched back off");
handler = () => ({});

// 上传：直接 input[type=file]
handler = (method) => {
  if (method === "Runtime.evaluate") return { result: { objectId: "obj-1" } };
  if (method === "Runtime.callFunctionOn") return { result: { value: true } };
  return {};
};
calls.length = 0;
const direct = JSON.parse(await by.upload_file.execute({ selector: "input[type=file]", paths: ["/tmp/a.pdf"] }));
assert.equal(direct.via, "input");
assert.deepEqual(calls.find((c) => c.method === "DOM.setFileInputFiles").params, { files: ["/tmp/a.pdf"], objectId: "obj-1" });
assert.ok(calls.some((c) => c.method === "Runtime.releaseObject" && c.params?.objectId === "obj-1"), "direct file input releases the remote object");
assert.equal(calls.filter((c) => c.method === "Emulation.setFocusEmulationEnabled").length, 0, "direct file input does not emulate focus");
assert.match(await by.upload_file.execute({ selector: "x", paths: ["a.pdf"] }), /绝对路径/);

// 上传：自定义按钮 -> 接管文件选择框
handler = (method, params) => {
  if (method === "Runtime.evaluate") return { result: {} };
  if (method === "Input.dispatchMouseEvent" && params.type === "mouseReleased") {
    emit(5, "Page.fileChooserOpened", { backendNodeId: 77, mode: "selectSingle" });
  }
  return {};
};
calls.length = 0;
const viaChooser = JSON.parse(await by.upload_file.execute({ text: "上传简历", paths: ["/home/u/cv.pdf"] }));
assert.equal(viaChooser.via, "file_chooser");
assert.deepEqual(calls.find((c) => c.method === "DOM.setFileInputFiles").params, { files: ["/home/u/cv.pdf"], backendNodeId: 77 });
assert.equal(calls.filter((c) => c.method === "Page.setInterceptFileChooserDialog").at(-1).params.enabled, false);
handler = () => ({});

// 对话框：脚本被 alert 卡住时，守卫抢先返回；handle_dialog 处理
assert.match(await by.handle_dialog.execute({}), /没有待处理/);
scriptHandler = () => new Promise(() => {});
setTimeout(() => emit(5, "Page.javascriptDialogOpening", { type: "alert", message: "操作成功" }), 20);
const blocked = await by.click.execute({ selector: "#alert-btn" });
assert.match(blocked, /alert 对话框：「操作成功」/, "a blocking alert no longer hangs the tool");
assert.match(blocked, /handle_dialog/);
calls.length = 0;
const handled = JSON.parse(await by.handle_dialog.execute({ accept: true }));
assert.equal(handled.handled, "alert");
assert.deepEqual(calls.find((c) => c.method === "Page.handleJavaScriptDialog").params, { accept: true });
emit(5, "Page.javascriptDialogClosed", {});

// 工具正常结束但留下了对话框
scriptHandler = () => [{ result: { ok: true, action: "click" } }];
emit(5, "Page.javascriptDialogOpening", { type: "confirm", message: "离开？" });
const after = await by.click.execute({ selector: "#x" });
assert.match(after, /confirm 对话框/);
emit(5, "Page.javascriptDialogClosed", {});

// 截图
handler = (method) => {
  if (method === "Page.getLayoutMetrics") return { cssContentSize: { width: 1200, height: 30000 } };
  if (method === "Page.captureScreenshot") return { data: "QUJD" };
  return {};
};
calls.length = 0;
const full = await by.screenshot.execute({ fullPage: true });
assert.match(full, /整页/);
const shot = calls.find((c) => c.method === "Page.captureScreenshot").params;
assert.equal(shot.captureBeyondViewport, true);
assert.equal(shot.clip.height, 16000, "tall pages are capped");
assert.equal(images.at(-1), "data:image/jpeg;base64,QUJD");
scriptHandler = (opts) => [{ result: opts.func.name === "locateElement" ? located({ page: { x: 10, y: 900, w: 300, h: 120 } }) : null }];
calls.length = 0;
await by.screenshot.execute({ selector: "#chart" });
assert.deepEqual(calls.find((c) => c.method === "Page.captureScreenshot").params.clip, { x: 10, y: 900, width: 300, height: 120, scale: 1 });

// 非当前标签：走调试器后台截图，不切标签
const activated = [];
chrome.tabs.update = async (id, props) => activated.push({ id, props });
chrome.tabs.captureVisibleTab = async () => "data:image/jpeg;base64,VISIBLE";
tabsInfo[5].active = false;
calls.length = 0;
assert.match(await by.screenshot.execute({}), /已截取当前画面/);
assert.equal(calls.find((c) => c.method === "Page.captureScreenshot").params.captureBeyondViewport, false);
assert.equal(images.at(-1), "data:image/jpeg;base64,QUJD");
assert.deepEqual(activated, [], "background tab is not switched to the foreground");
// 当前标签仍用 captureVisibleTab
tabsInfo[5].active = true;
tabsInfo[5].windowId = 10;
calls.length = 0;
await by.screenshot.execute({});
assert.equal(images.at(-1), "data:image/jpeg;base64,VISIBLE");
assert.ok(!calls.some((c) => c.method === "Page.captureScreenshot"), "active tab does not attach the debugger");
// 调试器截图失败时退回切标签
tabsInfo[5].active = false;
handler = (method) => {
  if (method === "Page.captureScreenshot") throw new Error("boom");
  return {};
};
await by.screenshot.execute({});
assert.equal(images.at(-1), "data:image/jpeg;base64,VISIBLE");
assert.deepEqual(activated, [{ id: 5, props: { active: true } }], "falls back to activating the tab");
delete tabsInfo[5].active;
handler = () => ({});

// ---- 下载 / 会话 / 搜索 ----
const downloadsApi = (() => {
  let polls = 0;
  return {
    download: async (opts) => {
      downloadsApi.last = opts;
      return 11;
    },
    search: async (q) => {
      if (q.id === 11) {
        polls += 1;
        return [{ id: 11, state: polls < 2 ? "in_progress" : "complete", filename: "/home/u/Downloads/a.pdf", fileSize: 1234, mime: "application/pdf", url: "https://a.example/a.pdf" }];
      }
      return [{ id: 3, state: "complete", filename: "/x/b.zip", fileSize: 5, url: "https://a.example/b.zip", startTime: "t" }];
    },
  };
})();
Object.assign(globalThis.chrome, {
  downloads: downloadsApi,
  sessions: {
    getRecentlyClosed: async () => [
      { lastModified: 1, tab: { sessionId: "s1", title: "T", url: "https://t.example/" } },
      { lastModified: 2, window: { sessionId: "s2", tabs: [{}, {}] } },
    ],
    restore: async (id) => ({ tab: { id: 42, title: "T", url: "https://t.example/" }, id }),
  },
  search: { query: async (o) => (globalThis.chrome.search.last = o) },
});
const tools2 = Object.fromEntries(createAgentTools({ ...ctx, settings: {} }).map((t) => [t.name, t]));
const dl = JSON.parse(await tools2.download_file.execute({ url: "https://a.example/a.pdf", filename: "../r/a.pdf" }));
assert.equal(dl.state, "complete");
assert.equal(dl.filename, "/home/u/Downloads/a.pdf", "returns the local path");
assert.equal(downloadsApi.last.filename, "r/a.pdf", "filename cannot escape the download folder");
assert.match(await tools2.download_file.execute({ url: "javascript:alert(1)" }), /http/);
assert.match(await tools2.download_file.execute({ url: "file:///etc/passwd" }), /http/);
assert.equal(JSON.parse(await tools2.list_downloads.execute({})).at(0).filename, "/x/b.zip");
const closed = JSON.parse(await tools2.recently_closed_tabs.execute({}));
assert.deepEqual(closed.map((c) => c.kind), ["tab", "window"]);
const restoreArgs = { sessionId: "s1" };
assert.equal(await resolveHitlTargetUrl("restore_closed_tab", restoreArgs, {}), "https://t.example/");
assert.equal(JSON.parse(await tools2.restore_closed_tab.execute(restoreArgs)).tab.id, 42);
await tools2.web_search.execute({ text: "chrome debugger" });
assert.deepEqual(globalThis.chrome.search.last, { text: "chrome debugger", disposition: "NEW_TAB" });
assert.match(await tools2.web_search.execute({ text: " " }), /不能为空/);
const timedOut = await waitForDownload({ search: async () => [{ id: 1, state: "in_progress" }] }, 1, { timeoutMs: 10, pollMs: 2 });
assert.equal(timedOut.state, "in_progress", "slow downloads return instead of hanging");

for (const name of ["download_file", "upload_file"]) {
  assert.equal(checkHitlRequirement({ toolName: name, hitlMode: "strict" }).needsConfirmation, true, `${name} needs confirmation`);
}
assert.equal(checkHitlRequirement({ toolName: "download_file", hitlMode: "autonomous" }).needsConfirmation, false);
// 上传本机文件在默认不可逆清单里：全自动也要确认；用户取消勾选后恢复自动
assert.equal(checkHitlRequirement({ toolName: "upload_file", hitlMode: "autonomous" }).needsConfirmation, true);
assert.equal(
  checkHitlRequirement({ toolName: "upload_file", hitlMode: "autonomous", settings: { irreversibleActions: { file_upload: false } } }).needsConfirmation,
  false,
);

// ---- 原子输入批次 ----
const canvasClick = { op: "click", x: 20, y: 30 };
const canvasKey = { op: "keys", keys: ["Mod+A"] };
const canvasType = { op: "type", value: "白板内容" };

{
  const batch = createBatchHarness();
  const scriptCount = scriptCalls.length;
  for (const steps of [
    [],
    Array(61).fill(canvasClick),
    [canvasClick, { op: "upload" }],
    [canvasClick, { op: "keys", keys: ["Hyper+A"] }],
    [canvasClick, { op: "click", x: 10 }],
    [canvasClick, { op: "click", x: 10, y: 20, selector: "#publish" }],
    [canvasClick, { op: "hover" }],
    [canvasClick, { op: "drag", from: { x: 1, y: 2 } }],
    [canvasClick, { op: "wait", ms: Infinity }],
  ]) {
    const result = JSON.parse(await batch.inputBatch.execute({ steps }));
    assert.deepEqual(Object.keys(result).sort(), ["error", "ok"], "invalid batch returns the validation error shape");
    assert.equal(result.ok, false);
    assert.ok(result.error);
  }
  assert.deepEqual(batch.lifecycle, [], "every step must pass validation before a debugger lease is acquired");
  assert.deepEqual(batch.sent, [], "an invalid later step must leave earlier steps undispatched");
  assert.equal(scriptCalls.length, scriptCount);
}

{
  const progress = [];
  const screenshots = [];
  const region = { x: 10, y: 20, width: 300, height: 400 };
  const grid = { viewport: { width: 900, height: 700 }, region, gridStep: 50, annotated: true };
  const checked = [];
  tabsInfo[8] = { id: 8, url: "https://canvas.example/", title: "Canvas" };
  scriptHandler = (opts) => {
    if (opts.func.name === "inspectPointTarget") {
      return [{ result: { found: true, isFrame: false, inFrame: false, tag: "canvas", text: "", match: "canvas", editable: false } }];
    }
    if (opts.func.name === "inspectActiveTarget") {
      return [{ result: { focused: false, isFrame: false, inFrame: false, tag: "", text: "", match: "", editable: false } }];
    }
    return [{ result: null }];
  };
  const batch = createBatchHarness({
    context: { onToolProgress: (event) => progress.push(event) },
    captureGridShot: async (tabId, options) => {
      screenshots.push({ tabId, options, lastInput: batch.sent.filter((call) => call.method.startsWith("Input.")).at(-1) });
      return grid;
    },
    checkStepSafety: async (target) => {
      checked.push(target);
      return { allow: true };
    },
  });
  const steps = [
    { ...canvasClick, button: "right", double: true },
    { op: "hover", x: 25, y: 35 },
    { op: "drag", from: { x: 30, y: 40 }, to: { x: 80, y: 90 }, dragSteps: 2, ease: true },
    canvasKey,
    { ...canvasType, submit: true },
    { op: "wait", ms: -1 },
  ];
  const result = JSON.parse(await batch.inputBatch.execute({ tabId: 8, steps, defaultDelayMs: 0, captureGrid: true, region, gridStep: 50 }));
  assert.equal(result.ok, true);
  assert.equal(result.completedSteps, steps.length);
  assert.equal(result.totalSteps, steps.length);
  assert.equal(result.results.length, steps.length);
  assert.ok(Number.isFinite(result.durationMs) && result.durationMs >= 0);
  assert.deepEqual(batch.lifecycle, [
    { tabId: 8, action: "acquire" },
    { tabId: 8, action: "attach" },
    { tabId: 8, action: "release" },
  ]);
  const commandTrace = batch.sent.map(({ method, params }) => {
    if (method === "Input.dispatchMouseEvent") return [params.type, params.x, params.y, params.buttons];
    if (method === "Input.dispatchKeyEvent") return [params.type, params.key];
    if (method === "Input.insertText") return [method, params.text];
    if (method === "Emulation.setFocusEmulationEnabled") return [method, params.enabled];
    return [method];
  });
  assert.deepEqual(commandTrace, [
    ["Page.enable"],
    ["Emulation.setFocusEmulationEnabled", true],
    ["mouseMoved", 20, 30, 0],
    ["mousePressed", 20, 30, 2],
    ["mouseReleased", 20, 30, 0],
    ["mousePressed", 20, 30, 2],
    ["mouseReleased", 20, 30, 0],
    ["mouseMoved", 25, 35, 0],
    ["mouseMoved", 30, 40, 0],
    ["mousePressed", 30, 40, 1],
    ["mouseMoved", 55, 65, 1],
    ["mouseMoved", 80, 90, 1],
    ["mouseReleased", 80, 90, 0],
    ["rawKeyDown", "a"],
    ["keyUp", "a"],
    ["Input.insertText", canvasType.value],
    ["keyDown", "Enter"],
    ["keyUp", "Enter"],
    ["Emulation.setFocusEmulationEnabled", false],
  ]);
  assert.ok(batch.sent.every(({ tabId }) => tabId === 8));
  assert.deepEqual(progress.map(({ toolName, progressLabel }) => [toolName, progressLabel]),
    steps.map((_, index) => ["input_batch", `第 ${index + 1}/${steps.length} 步`]));
  assert.ok(progress.every((event) => Object.hasOwn(event, "preview")));
  assert.equal(screenshots.length, 1);
  assert.equal(screenshots[0].tabId, 8);
  assert.deepEqual(screenshots[0].options, { region, gridStep: 50 });
  assert.equal(screenshots[0].lastInput.params.type, "keyUp", "capture sees the completed final input");
  assert.deepEqual(result.grid, grid);
  assert.ok(checked.filter((c) => c.match === "canvas").length === 4, "coordinate targets are still probed for safety checks");
}

for (const source of ["context", "runtime"]) {
  const contextAbort = new AbortController();
  const runtimeAbort = new AbortController();
  const waits = source === "context";
  const steps = waits ? [canvasClick, { op: "wait", ms: 3000 }, canvasType] : [canvasClick, canvasType];
  const batch = createBatchHarness({
    context: {
      getAbortSignal: () => contextAbort.signal,
      onToolProgress({ progressLabel }) {
        if (waits && progressLabel === "第 2/3 步") setImmediate(() => contextAbort.abort());
        if (!waits && progressLabel === "第 1/2 步") setImmediate(() => runtimeAbort.abort());
      },
    },
    captureGridShot: () => assert.fail("an aborted batch must not capture a screenshot"),
  });
  const result = JSON.parse(await batch.inputBatch.execute(
    { steps, defaultDelayMs: waits ? 0 : 500, captureGrid: true },
    { signal: runtimeAbort.signal },
  ));
  assert.deepEqual(Object.keys(result).sort(), ["aborted", "completedSteps", "ok", "results", "totalSteps"]);
  assert.equal(result.ok, false);
  assert.equal(result.aborted, true);
  assert.equal(result.completedSteps, 1);
  assert.equal(result.totalSteps, steps.length);
  assert.equal(result.results.length, 1);
  assert.deepEqual(batch.sent.filter((call) => call.method.startsWith("Input.")).map((call) => call.params.type),
    ["mouseMoved", "mousePressed", "mouseReleased"], `${source} abort stops before the following action`);
  assert.deepEqual(batch.sent.at(-1), { tabId: 5, method: "Emulation.setFocusEmulationEnabled", params: { enabled: false } });
  assert.equal(batch.lifecycle.at(-1).action, "release");
}

{
  const checked = [];
  const blockedStep = { op: "click", selector: "#publish" };
  scriptHandler = (opts) => [{
    result: opts.func.name === "locateElement" ? located() : { found: true, match: "canvas" },
  }];
  const batch = createBatchHarness({
    checkStepSafety: async (target) => {
      if (target.match === "canvas") return { allow: true };
      checked.push(target);
      return { allow: false, reason: "需要检查发布操作" };
    },
    captureGridShot: () => assert.fail("a stopped batch must not capture a screenshot"),
  });
  const result = JSON.parse(await batch.inputBatch.execute({
    steps: [canvasClick, blockedStep, canvasType], defaultDelayMs: 0, captureGrid: true,
  }));
  assert.deepEqual(checked, [{ op: "click", step: blockedStep, match: "button 提交", tabId: 5 }]);
  assert.deepEqual({ ...result, results: result.results.length }, {
    ok: false,
    stopReason: "safety_brake",
    needsConfirmation: true,
    safetyReason: "需要检查发布操作",
    completedSteps: 1,
    totalSteps: 3,
    results: 1,
  });
  const dispatched = batch.sent.filter((call) => call.method.startsWith("Input."));
  assert.equal(dispatched.length, 3, "blocked DOM target and later actions receive no input");
  assert.ok(dispatched.every(({ params }) => params.x === 20 && params.y === 30));
}

for (const matchesTarget of [false, true]) {
  scriptHandler = (opts) => [{
    result: opts.func.name === "readFocusedField"
      ? { focused: true, matchesTarget, valueMatches: false }
      : opts.func.name === "inspectActiveTarget" ? { focused: true, match: "input" } : located(),
  }];
  const batch = createBatchHarness({ checkStepSafety: async () => ({ allow: true }) });
  const result = JSON.parse(await batch.inputBatch.execute({
    steps: [{ ...canvasType, selector: "#canvas-editor", clear: true, submit: true }],
    defaultDelayMs: 0,
  }));
  assert.equal(result.ok, matchesTarget);
  const edits = batch.sent.filter(({ method }) => /^Input\.(insertText|dispatchKeyEvent)$/.test(method));
  if (!matchesTarget) {
    assert.deepEqual(edits, [], "typing must not clear, edit, or submit the wrong focused field");
  } else {
    assert.deepEqual(edits.map(({ params }) => params.key ?? params.text), ["a", "a", "Delete", "Delete", canvasType.value, "Enter", "Enter"]);
    assert.deepEqual(edits[0].params, keyEvents("Mod+A")[0]);
  }
}

{
  const batch = createBatchHarness();
  batch.handleCommand((method) => {
    if (method === "Input.insertText") throw new Error("insert failed");
    return {};
  });
  const result = JSON.parse(await batch.inputBatch.execute({ steps: [canvasClick, canvasType, canvasKey], defaultDelayMs: 0 }));
  assert.equal(result.ok, false);
  assert.match(result.error, /insert failed/);
  assert.equal(result.failedStep, 2);
  assert.equal(result.completedSteps, 1);
  assert.equal(result.totalSteps, 3);
  assert.equal(result.results.length, 1);
  assert.ok(!batch.sent.some(({ method }) => method === "Input.dispatchKeyEvent"), "commands after the failed step never dispatch");
  assert.deepEqual(batch.sent.at(-1), { tabId: 5, method: "Emulation.setFocusEmulationEnabled", params: { enabled: false } });
  assert.equal(batch.lifecycle.at(-1).action, "release");
}

{
  const batch = createBatchHarness();
  let dispatchStarted;
  let releaseDispatch;
  const firstDispatch = new Promise((resolve) => { dispatchStarted = resolve; });
  const holdDispatch = new Promise((resolve) => { releaseDispatch = resolve; });
  batch.handleCommand((method, params) => {
    if (method === "Input.dispatchMouseEvent" && params.type === "mouseMoved") {
      dispatchStarted();
      return holdDispatch;
    }
    return {};
  });
  const active = batch.inputBatch.execute({ steps: [canvasClick, canvasType], defaultDelayMs: 0 });
  await firstDispatch;
  const abortQueued = new AbortController();
  const queued = batch.inputBatch.execute({ steps: [canvasKey] }, { signal: abortQueued.signal });
  const pressKeys = batch.batchTools.find(({ name }) => name === "press_keys");
  const competing = pressKeys.execute({ keys: ["Escape"] });
  try {
    await new Promise(setImmediate);
    abortQueued.abort();
    const cancelled = JSON.parse(await queued);
    assert.equal(cancelled.aborted, true, "a queued batch can abort while the active scope is held");
    assert.equal(cancelled.completedSteps, 0);
    assert.equal(batch.lifecycle.filter(({ action }) => action === "acquire").length, 1, "a second input scope must wait for the batch");
  } finally {
    releaseDispatch();
  }
  assert.equal(JSON.parse(await active).ok, true);
  assert.equal(JSON.parse(await competing).ok, true);
  assert.deepEqual(batch.sent.filter(({ method }) => /^Input\.(insertText|dispatchKeyEvent)$/.test(method)).map(({ params }) => params.key ?? params.text),
    [canvasType.value, "Escape", "Escape"], "same-tab input must not interleave with the batch");
}

{
  const batch = createBatchHarness();
  batch.handleCommand((method, params, tabId) => {
    if (method === "Input.dispatchMouseEvent" && params.type === "mousePressed") batch.detach(tabId);
    return {};
  });
  const result = JSON.parse(await batch.inputBatch.execute({ steps: [canvasClick, canvasType], defaultDelayMs: 0 }));
  assert.equal(result.ok, false);
  assert.match(result.error, /调试会话已断开/);
  assert.equal(result.completedSteps, 0);
  assert.equal(batch.lifecycle.filter(({ action }) => action === "attach").length, 1, "external detach must not reattach the batch");
  assert.ok(!batch.sent.some(({ method }) => method === "Input.insertText"));
  assert.equal(batch.lifecycle.at(-1).action, "release");
}

{
  const batch = createBatchHarness();
  const [guardedBatch] = withDialogGuard([batch.inputBatch], batch.guardOptions);
  let releaseClick;
  let openedDialog = false;
  const waitForDialog = new Promise((resolve) => { releaseClick = resolve; });
  batch.handleCommand((method, params, tabId) => {
    if (method === "Input.dispatchMouseEvent" && params.type === "mouseReleased" && !openedDialog) {
      openedDialog = true;
      batch.emit(tabId, "Page.javascriptDialogOpening", { type: "confirm", message: "继续？" });
      return waitForDialog;
    }
    return {};
  });
  const invalid = JSON.parse(await guardedBatch.execute({ steps: [canvasClick, { op: "missing" }] }));
  assert.equal(invalid.ok, false);
  assert.deepEqual(batch.lifecycle, [], "eager dialog guard still validates the whole batch before attaching");
  const result = await guardedBatch.execute({ steps: [canvasClick, canvasType], defaultDelayMs: 0 });
  assert.match(result, /confirm 对话框：「继续？」/);
  batch.emit(5, "Page.javascriptDialogClosed", {});
  releaseClick({});
  await new Promise(setImmediate);
  assert.ok(!batch.sent.some(({ method }) => method === "Input.insertText"), "a dialog aborts the remaining steps even after it closes");
  assert.equal(batch.lifecycle.at(-1).action, "release");
}

// Regression: type(submit=true) blurring on Enter keyDown, keys(Tab) moving focus on keyDown, and keys on non-focusable <canvas>
{
  let focusedAfterKeyDown = true;
  const batch = createBatchHarness({
    scriptHandler: (opts) => {
      if (opts.func.name === "locateElement") {
        const isCanvas = opts.args?.[0]?.selector === "canvas";
        return [{ result: located({ editable: !isCanvas, tag: isCanvas ? "canvas" : "input" }) }];
      }
      if (opts.func.name === "readFocusedField") {
        return [{ result: { focused: focusedAfterKeyDown, matchesTarget: focusedAfterKeyDown, valueMatches: true, valueLength: 2, textLength: 0 } }];
      }
      return [{ result: null }];
    },
  });
  batch.handleCommand((method, params) => {
    if (method === "Input.dispatchKeyEvent" && (params.key === "Enter" || params.key === "Tab") && params.type !== "keyUp") {
      focusedAfterKeyDown = false;
    }
    return {};
  });
  const submitBlur = JSON.parse(await batch.inputBatch.execute({
    steps: [
      { op: "type", selector: "#search", value: "go", submit: true },
      { op: "keys", selector: "canvas", keys: ["r"] },
    ],
    defaultDelayMs: 0,
  }));
  assert.equal(submitBlur.ok, true, "submit blur on Enter keyDown and canvas keys must complete without aborting keyUp");
  assert.equal(submitBlur.completedSteps, 2);
  const keyTypes = batch.sent.filter((c) => c.method === "Input.dispatchKeyEvent").map((c) => `${c.params.key}:${c.params.type}`);
  assert.ok(keyTypes.includes("Enter:keyUp"), "Enter keyUp must still be dispatched after submit blur");
  assert.ok(keyTypes.includes("r:keyDown") && keyTypes.includes("r:keyUp"), "canvas shortcut keys must complete");
}

console.log("test_cdp_tools ok");
