// Interpretation UI feedback regression: loads the production sidepanel (index.html + app.js)
// in JSDOM against an in-memory chrome host. No network access.
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { setTimeout as delay } from "node:timers/promises";
import { build } from "esbuild";
import { JSDOM, VirtualConsole } from "jsdom";
import { INTERPRET_CMD, INTERPRET_EVENT } from "../lib/interpret-messages.js";
import { installMemoryIndexedDB } from "./idb_mem.mjs";

const sidepanel = new URL("../sidepanel/", import.meta.url);
const VIDEO_A = { id: 17, windowId: 1, title: "Fixture video A", url: "https://www.youtube.com/watch?v=AAAAAAAAAAA" };
const VIDEO_B = { id: 19, windowId: 1, title: "Fixture video B", url: "https://www.youtube.com/watch?v=BBBBBBBBBBB" };
const ARTICLE = { id: 18, windowId: 1, title: "Fixture article", url: "https://fixture.invalid/article" };
const VIDEO_REMOTE = { id: 31, windowId: 2, title: "Remote window video", url: "https://www.bilibili.com/video/BV1fixture" };

async function buildPanelHtml() {
  const dom = new JSDOM(await readFile(new URL("index.html", sidepanel), "utf8"));
  const { document } = dom.window;
  // applyUiTheme reads computed colors, so keep the production stylesheets inline.
  for (const link of document.querySelectorAll('link[rel="stylesheet"]')) {
    const style = document.createElement("style");
    style.textContent = await readFile(new URL(link.getAttribute("href"), sidepanel), "utf8");
    link.replaceWith(style);
  }
  for (const node of document.querySelectorAll("script, link")) node.remove();
  const bundle = await build({
    stdin: {
      resolveDir: fileURLToPath(sidepanel),
      contents: [
        "import { state } from './state.js';",
        "import './app.js';",
        "import { ARCHIVE_PREFIX } from '../lib/audio-composer.js';",
        "import { idbSet } from '../lib/idb-kv.js';",
        "import * as compactPlayer from './compact-player.js';",
        "const interpretStarts = [];",
        "const nativeStart = compactPlayer.interpretController.start.bind(compactPlayer.interpretController);",
        "compactPlayer.interpretController.start = (options) => { interpretStarts.push(options); return nativeStart(options); };",
        "globalThis.__pl = {",
        "  state,",
        "  ARCHIVE_PREFIX,",
        "  idbSet,",
        "  interpretStarts,",
        "  get compactPlayerAudio() { return compactPlayer.compactPlayerAudio; },",
        "  get compactPlaying() { return compactPlayer.compactPlaying; },",
        "  startCompactArchivePlayback: (blob, archive) => compactPlayer.startCompactArchivePlayback(blob, archive),",
        "};",
      ].join("\n"),
    },
    define: { "import.meta.url": "location.href" },
    external: ["../vendor/pdfjs/pdf.min.mjs"],
    bundle: true, write: false, format: "iife", target: "es2022",
  });
  const script = document.createElement("script");
  script.textContent = bundle.outputFiles[0].text.replace(/<\/script/gi, "<\\/script");
  document.body.append(script);
  const html = dom.serialize();
  dom.window.close();
  return html;
}

function createHost({ tabs, activeTabId, surfaceTabId = null, windowId = 1, queueListFails = false, queueJobs = [] }) {
  const cmds = [];
  const calls = { windowsUpdate: [], tabsUpdate: [], executeScript: [] };
  const onMessage = new Set();
  const onActivated = new Set();
  const onUpdated = new Set();
  const storageListeners = new Set();
  const host = {
    cmds, calls, tasks: [], activeTabId, startGate: null, startError: "", failTabsUpdate: false, queueListFails, queueJobs,
    ops: (name) => cmds.filter((c) => c.op === name),
    async emit(event, state, tasks) {
      host.tasks = tasks ?? host.tasks;
      for (const listener of [...onMessage]) listener({ type: INTERPRET_EVENT, event, state, tasks: host.tasks }, {}, () => {});
      await delay(0);
    },
    activate(tabId) {
      host.activeTabId = tabId;
      const tab = tabs.find((t) => t.id === tabId);
      for (const listener of [...onActivated]) listener({ tabId, windowId: tab.windowId });
    },
    updateTab(tabId, changeInfo) {
      const tab = tabs.find((t) => t.id === tabId);
      if (changeInfo?.title && tab) tab.title = changeInfo.title;
      for (const listener of [...onUpdated]) listener(tabId, changeInfo, { ...tab, active: tabId === host.activeTabId });
    },
  };
  const events = (set) => ({ addListener: (fn) => set.add(fn), removeListener: (fn) => set.delete(fn), hasListener: (fn) => set.has(fn) });
  const lazyEvents = (target) => new Proxy(target, {
    get(obj, prop) {
      if (prop in obj) return obj[prop];
      if (typeof prop === "string" && prop.startsWith("on")) return (obj[prop] = events(new Set()));
      return undefined;
    },
  });
  function storageArea(data) {
    return {
      async get(keys) {
        const names = keys == null ? Object.keys(data) : [].concat(keys);
        return JSON.parse(JSON.stringify(Object.fromEntries(names.filter((k) => k in data).map((k) => [k, data[k]]))));
      },
      async set(values) {
        const changes = {};
        for (const [key, value] of Object.entries(values)) {
          changes[key] = { oldValue: data[key], newValue: value };
          data[key] = JSON.parse(JSON.stringify(value));
        }
        for (const listener of storageListeners) listener(changes, "local");
      },
      async remove(keys) { for (const key of [].concat(keys)) delete data[key]; },
    };
  }
  const local = {
    settings: {
      text: { baseUrl: "https://model.invalid", model: "fixture", apiKey: "fixture" },
      asr: { baseUrl: "https://asr.invalid", model: "whisper-fixture" },
    },
  };
  const byId = (id) => tabs.find((t) => t.id === id);
  const packFor = (tab) => (tab === ARTICLE
    ? { ...tab, text: "Fixture article body", kind: "article", video: null }
    : { ...tab, text: "", video: { duration: 120, currentTime: 0 }, videoIsPrimary: true });
  host.chrome = {
    storage: {
      local: storageArea(local), session: storageArea({}), sync: storageArea({}),
      onChanged: { addListener: (fn) => storageListeners.add(fn), removeListener: (fn) => storageListeners.delete(fn) },
    },
    windows: lazyEvents({
      getCurrent: async () => ({ id: windowId }),
      getAll: async () => [{ id: 1 }, { id: 2 }],
      update: async (id, props) => { calls.windowsUpdate.push([id, props]); return { id }; },
    }),
    tabs: lazyEvents({
      get: async (id) => { const tab = byId(id); if (!tab) throw new Error("No tab with id " + id); return { ...tab }; },
      getCurrent: async () => (surfaceTabId == null ? undefined : { id: surfaceTabId, windowId }),
      query: async (q = {}) => tabs
        .filter((t) => (q.windowId == null || t.windowId === q.windowId) && (!q.active || t.id === host.activeTabId))
        .map((t) => ({ ...t, active: t.id === host.activeTabId })),
      update: async (id, props) => {
        calls.tabsUpdate.push([id, props]);
        if (host.failTabsUpdate) throw new Error("tab closed");
        return { id };
      },
      onActivated: events(onActivated),
      onUpdated: events(onUpdated),
    }),
    permissions: { contains: async () => true },
    scripting: {
      executeScript: async ({ target, args }) => {
        calls.executeScript.push({ tabId: target.tabId, args });
        return [{ result: packFor(byId(target.tabId)) }];
      },
    },
    runtime: {
      id: "fixture",
      onMessage: events(onMessage),
      getURL: (path) => "https://extension.invalid/" + path,
      async sendMessage(msg) {
        if (msg?.type !== INTERPRET_CMD) return { ok: false, error: "Service unavailable in fixture" };
        const cmd = { op: msg.op, tabId: msg.tabId ?? msg.tab?.id, msg };
        cmds.push(cmd);
        if (msg.op === "list") return { ok: true, tasks: host.tasks };
        if (msg.op === "queueList") return host.queueListFails ? { ok: false, error: "queue offline" } : { ok: true, jobs: host.queueJobs };
        if (msg.op === "start") {
          if (host.startGate) await host.startGate;
          if (host.startError) return { ok: false, error: host.startError };
        }
        return { ok: true };
      },
    },
  };
  return host;
}

async function until(check, label) {
  for (let n = 0; n < 200; n++) {
    if (await check()) return;
    await delay(10);
  }
  assert.fail("timeout: " + label);
}

function visible(el) {
  for (let node = el; node?.nodeType === 1; node = node.parentElement) {
    if (node.classList.contains("hidden") || node.hidden) return false;
    if (node.tagName === "DETAILS" && !node.open) return false;
  }
  return true;
}

const panelHtml = await buildPanelHtml();

async function mount({ mode = "sidepanel", tabs = [VIDEO_A, VIDEO_B, ARTICLE, VIDEO_REMOTE], activeTabId = VIDEO_A.id, queueListFails = false, queueJobs = [] } = {}) {
  const host = createHost({ tabs, activeTabId, surfaceTabId: mode === "tab" ? 99 : null, queueListFails, queueJobs });
  const errors = [];
  const virtualConsole = new VirtualConsole().on("jsdomError", (e) => errors.push(e));
  if (process.env.DEBUG_PANEL) virtualConsole.on("error", (...a) => console.log("[panel error]", ...a.map((x) => x?.stack || x))).on("warn", (...a) => console.log("[panel warn]", ...a));
  const dom = new JSDOM(panelHtml, {
    url: "https://fixture.invalid/sidepanel/index.html" + (mode === "tab" ? "?mode=tab" : ""),
    runScripts: "dangerously", pretendToBeVisual: true, virtualConsole,
    beforeParse(w) {
      Object.assign(w, { chrome: host.chrome, innerWidth: 900, TextEncoder, TextDecoder, structuredClone });
      w.HTMLElement.prototype.scrollIntoView = () => {};
      w.fetch = async () => { throw new Error("Offline UI fixture"); };
      w.window.alert = () => {};
    },
  });
  const { document } = dom.window;
  const $ = (id) => document.getElementById(id);
  const ctx = {
    host, dom, document, $, errors,
    get state() { return dom.window.__pl?.state; },
    click: (id) => $(id).click(),
    close: () => dom.window.close(),
  };
  await until(() => ctx.state && document.documentElement.dataset.pagelensWired === "1", "panel wired");
  return ctx;
}

async function waitForTab(ctx, id) {
  await until(() => ctx.state.tab?.id === id && ctx.state.pack && !ctx.state.pack.loading, "tab " + id + " loaded");
}

const taskFor = (tab, extra = {}) => ({
  tabId: tab.id, url: tab.url, title: tab.title, fsmState: "running", status: "running", originalAudioOn: true, zh: "", src: "", ...extra,
});

const tests = [];
const test = (name, run) => tests.push({ name, run });

test("async error followed by idle stays visible until the next start", async () => {
  const ctx = await mount();
  try {
    const { host, $, click, document } = ctx;
    await waitForTab(ctx, 17);
    click("btn-dock-dub-queue");
    click("btn-interpret");
    await until(() => host.ops("start").length === 1, "start sent");
    assert.equal(host.ops("start")[0].tabId, 17);
    const running = taskFor(VIDEO_A);
    await host.emit({ type: "started", tabId: 17 }, running, [running]);
    await host.emit({ type: "line", tabId: 17, line: { zh: "x" } }, running, [running]);
    assert.equal($("media-status-label").textContent, "同传中");
    // Host publishes the failure, then the idle notification with the task already gone.
    await host.emit({ type: "error", error: "fixture ASR offline", tabId: 17 }, { tabId: 17, fsmState: "idle", status: "error", error: "fixture ASR offline" }, []);
    await host.emit({ type: "idle", tabId: 17 }, undefined, []);

    const note = $("media-note");
    assert.match(note.textContent, /同传失败：fixture ASR offline/);
    assert.ok(note.classList.contains("is-error"));
    assert.equal(note.getAttribute("role"), "alert");
    assert.equal($("media-status-label").textContent, "同传失败");
    assert.equal($("media-zone").dataset.mediaState, "error");
    assert.equal($("media-zone").dataset.mediaStatusText, "同传失败");
    const pill = $("btn-dock-dub-queue");
    await until(() => pill.classList.contains("has-error"), "capsule error state");
    assert.equal(pill.querySelector(".dock-badge").textContent, "失败");
    assert.equal($("dock-media-meta").textContent, "同传失败");
    assert.match($("media-progress").textContent, /fixture ASR offline/);
    assert.ok(visible(note), "error note is visible in the open dock");
    assert.equal(ctx.state.interpretPending[17], undefined);

    // An unrelated re-render must not wipe it.
    await host.emit({ type: "sync" }, undefined, []);
    assert.match(note.textContent, /同传失败/);

    click("btn-interpret");
    await until(() => host.ops("start").length === 2, "retry start sent");
    await host.emit({ type: "started", tabId: 17 }, running, [running]);
    assert.equal(note.textContent, "");
    assert.ok(!note.classList.contains("is-error"));
    assert.equal(note.getAttribute("role"), "status");
    assert.equal(ctx.state.interpretErrors[17], undefined);
    assert.equal($("media-status-label").textContent, "同传中");
    assert.equal($("media-zone").dataset.mediaState, "interpreting");
    await until(() => !pill.classList.contains("has-error"), "capsule error cleared");
    assert.notEqual(pill.querySelector(".dock-badge").textContent, "失败");
    assert.ok(document.contains(note));
  } finally { ctx.close(); }
});

test("error of a background tab is recorded without leaking onto the shown video", async () => {
  const ctx = await mount();
  try {
    const { host, $ } = ctx;
    await waitForTab(ctx, 17);
    const running = taskFor(VIDEO_A);
    await host.emit({ type: "started", tabId: 17 }, running, [running]);
    await host.emit({ type: "error", error: "other video failed", tabId: 19 }, { tabId: 19, fsmState: "idle", status: "error", error: "other video failed" }, [running]);
    assert.equal(ctx.state.interpretErrors[19].message, "other video failed");
    assert.equal($("media-note").textContent.includes("other video failed"), false);
    assert.notEqual($("media-zone").dataset.mediaState, "error");
  } finally { ctx.close(); }
});

test("live translation is visible outside the collapsed tools section", async () => {
  const ctx = await mount();
  try {
    const { host, $, click } = ctx;
    await waitForTab(ctx, 17);
    assert.equal(ctx.state.toolsExpanded, false);
    const live = $("si-live");
    assert.equal(live.parentElement.id, "media-body");
    assert.ok(!$("media-tools").contains(live));
    click("btn-dock-dub-queue");
    const task = taskFor(VIDEO_A, { zh: "实时中文测试", src: "live source text" });
    await host.emit({ type: "started", tabId: 17 }, task, [task]);
    await host.emit({ type: "line", tabId: 17, line: { zh: task.zh } }, task, [task]);
    assert.ok(visible(live), "#si-live visible");
    assert.equal($("si-zh").textContent, "实时中文测试");
    assert.equal($("si-src").textContent, "live source text");
    assert.ok($("media-tools").classList.contains("hidden"), "tools stay collapsed");
    assert.ok(visible($("btn-media-tools")));
    // The tools preference still works.
    click("btn-media-tools");
    assert.ok(!$("media-tools").classList.contains("hidden"));
    assert.ok(visible(live));
  } finally { ctx.close(); }
});

test("stop targets the displayed running video, not the newly activated tab", async () => {
  const ctx = await mount();
  try {
    const { host, $, click } = ctx;
    await waitForTab(ctx, 17);
    click("btn-interpret");
    await until(() => host.ops("start").length === 1, "start A");
    const running = taskFor(VIDEO_A);
    await host.emit({ type: "started", tabId: 17 }, running, [running]);
    host.activate(19);
    await waitForTab(ctx, 19);
    assert.equal(ctx.state.mediaTab?.id, 17, "running video stays the displayed media source");
    assert.match($("media-active-title").textContent, /video A/);
    assert.match($("btn-interpret").textContent, /停止同传/);
    host.cmds.length = 0;
    click("btn-interpret");
    await until(() => host.ops("stop").length === 1, "stop sent");
    await delay(30);
    assert.equal(host.ops("stop")[0].tabId, 17);
    assert.deepEqual(host.ops("start"), [], "no start for the newly activated tab");
  } finally { ctx.close(); }
});

test("rapid double click sends one start and shows a starting state", async () => {
  const ctx = await mount();
  try {
    const { host, $ } = ctx;
    await waitForTab(ctx, 17);
    let release;
    host.startGate = new Promise((resolve) => { release = resolve; });
    const button = $("btn-interpret");
    button.click();
    button.click();
    await until(() => host.ops("start").length >= 1, "start sent");
    await delay(60);
    assert.equal(host.ops("start").length, 1);
    assert.ok(ctx.state.interpretPending[17]);
    assert.equal(button.disabled, true);
    assert.match(button.textContent, /启动中/);
    assert.ok(button.classList.contains("busy"));
    assert.equal($("media-status-label").textContent, "启动中…");
    release();
    const running = taskFor(VIDEO_A);
    await host.emit({ type: "started", tabId: 17 }, running, [running]);
    assert.equal(ctx.state.interpretPending[17], undefined);
    assert.equal(button.disabled, false);
    assert.match(button.textContent, /停止同传/);
    assert.equal(host.ops("start").length, 1);
  } finally { ctx.close(); }
});

test("synchronous start rejection releases the lock and is reported", async () => {
  const ctx = await mount();
  try {
    const { host, $ } = ctx;
    await waitForTab(ctx, 17);
    host.startError = "后台忙";
    $("btn-interpret").click();
    await until(() => ctx.state.interpretErrors[17], "rejection recorded");
    assert.equal(ctx.state.interpretPending[17], undefined);
    assert.equal($("btn-interpret").disabled, false);
    assert.match($("media-note").textContent, /同传失败：后台忙/);
    assert.match($("msgs").textContent, /同传启动失败：后台忙/);
    host.startError = "";
    $("btn-interpret").click();
    await until(() => host.ops("start").length === 2, "can retry");
  } finally { ctx.close(); }
});

test("focus mode without a bound page explains how to pick one", async () => {
  const ctx = await mount({ mode: "tab" });
  try {
    const { host, $ } = ctx;
    assert.equal(ctx.state.surfaceMode, "tab");
    assert.equal(ctx.state.tab, null);
    // #btn-interpret is disabled without a target; the dock pause control is the reachable entry.
    $("btn-dock-media-pause").click();
    await until(() => $("msgs").textContent.includes("关联网页"), "visible hint");
    assert.match($("media-note").textContent, /请先点击「关联网页」选择要同传的视频标签页/);
    assert.match($("msgs").textContent, /请先点击「关联网页」选择要同传的视频标签页/);
    assert.ok(visible($("msgs")));
    assert.deepEqual(host.ops("start"), []);
  } finally { ctx.close(); }
});

test("empty-state pick from settings returns to chat and opens a visible picker", async () => {
  const ctx = await mount({ mode: "tab" });
  try {
    const { $, click } = ctx;
    click("btn-settings");
    assert.equal(ctx.state.view, "settings");
    assert.ok($("view-chat").classList.contains("hidden"));
    click("btn-media-empty-pick");
    assert.equal(ctx.state.view, "chat");
    assert.ok(visible($("page-picker-menu")), "picker menu is visible");
    await until(() => $("page-picker-menu").querySelector('[data-tab-id="17"]'), "picker options");
  } finally { ctx.close(); }
});

test("back-to-video focuses the other window for an explicitly bound video", async () => {
  const ctx = await mount({ mode: "tab" });
  try {
    const { host, $, click, document } = ctx;
    click("btn-media-empty-pick");
    await until(() => $("page-picker-menu").querySelector('[data-tab-id="31"]'), "remote option");
    document.querySelector('#page-picker-menu [data-tab-id="31"]').click();
    await until(() => ctx.state.pinnedTabId === 31 && ctx.state.tab?.id === 31 && !ctx.state.pack?.loading, "bound");
    host.activeTabId = 17;
    click("btn-back-video");
    await until(() => host.calls.tabsUpdate.length === 1, "tab activated");
    assert.equal(JSON.stringify(host.calls.windowsUpdate), '[[2,{"focused":true}]]');
    assert.equal(JSON.stringify(host.calls.tabsUpdate), '[[31,{"active":true}]]');

    host.failTabsUpdate = true;
    click("btn-back-video");
    await until(() => $("media-note").textContent.includes("无法切换到该视频标签"), "failure surfaced");
  } finally { ctx.close(); }
});

test("same-window videos keep window-scoped activation", async () => {
  const ctx = await mount();
  try {
    const { host, click } = ctx;
    await waitForTab(ctx, 17);
    click("btn-back-video");
    await until(() => host.calls.tabsUpdate.length === 1, "tab activated");
    assert.equal(host.calls.windowsUpdate.length, 0);
    assert.equal(JSON.stringify(host.calls.tabsUpdate), '[[17,{"active":true}]]');
  } finally { ctx.close(); }
});

test("queue add stays disabled on ordinary pages even when queueList fails", async () => {
  const ctx = await mount({ activeTabId: ARTICLE.id, queueListFails: true });
  try {
    const { host, $, click } = ctx;
    await waitForTab(ctx, 18);
    const add = $("queue-add");
    assert.equal(add.disabled, true, "disabled at init");
    click("btn-dock-dub-queue");
    click("btn-dub-tab-queue");
    await until(() => host.ops("queueList").length >= 1, "queueList attempted");
    await until(() => $("queue-status").textContent.includes("queue offline"), "list error shown");
    assert.equal(add.disabled, true, "still disabled after queueList failure");
    add.onclick();
    await delay(30);
    assert.deepEqual(host.ops("queueAdd"), []);
    assert.match($("queue-status").textContent, /不是视频页/);
  } finally { ctx.close(); }
});

test("hidden queue pane does not poll while the live dub tab is showing", async () => {
  const ctx = await mount();
  try {
    const { host, $, click } = ctx;
    await waitForTab(ctx, 17);
    const before = host.ops("queueList").length;
    click("btn-dock-dub-queue");
    await delay(2200);
    assert.equal($("dub-pane-queue").hidden, true);
    assert.equal(host.ops("queueList").length, before, "viewing #dub-pane-live must not poll queueList");
    click("btn-dub-tab-queue");
    await until(() => host.ops("queueList").length > before, "switching to the queue pane refreshes once");
    const visible = host.ops("queueList").length;
    await delay(2200);
    assert.ok(host.ops("queueList").length > visible, "a visible queue pane keeps the 2s refresh");
  } finally { ctx.close(); }
});

test("identical status broadcasts do not rebuild unchanged buttons or background rows", async () => {
  const ctx = await mount();
  try {
    const { host, $, document } = ctx;
    await waitForTab(ctx, 17);
    const running = taskFor(VIDEO_A, { zh: "同一句" });
    const other = taskFor(VIDEO_B, { zh: "后台" });
    await host.emit({ type: "started", tabId: 17 }, running, [running, other]);
    const button = $("btn-interpret");
    const tasks = $("ctx-bg-tasks");
    const buttonNode = button.firstChild;
    const row = tasks.firstChild;
    const html = button.innerHTML;
    assert.ok(buttonNode);
    assert.ok(row);
    await host.emit({ type: "status", status: { message: "缓冲" } }, running, [running, other]);
    await host.emit({ type: "status", status: { message: "缓冲" } }, running, [running, other]);
    await new Promise((resolve) => {
      const frame = document.defaultView.requestAnimationFrame;
      if (typeof frame === "function") frame.call(document.defaultView, () => frame.call(document.defaultView, resolve));
      else resolve();
    });
    await host.emit({ type: "sync" }, running, [running, other]);
    assert.equal(button.innerHTML, html);
    assert.equal(button.firstChild, buttonNode, "button markup is not rebuilt");
    assert.equal(tasks.firstChild, row, "background task row is not rebuilt");
    assert.equal(tasks.childNodes.length, 1);
  } finally { ctx.close(); }
});

test("queue add on a video page still works", async () => {
  const ctx = await mount();
  try {
    const { host, $, click } = ctx;
    await waitForTab(ctx, 17);
    click("btn-dock-dub-queue");
    click("btn-dub-tab-queue");
    await until(() => !$("queue-add").disabled, "enabled on video");
    $("queue-add").click();
    await until(() => host.ops("queueAdd").length === 1, "queueAdd sent");
    assert.equal(host.ops("queueAdd")[0].msg.tab.id, 17);
  } finally { ctx.close(); }
});

test("pagehide restores page audio only when local sidepanel dub playback is active", async () => {
  const ctx = await mount();
  try {
    const { host, dom } = ctx;
    await waitForTab(ctx, 17);
    const running = taskFor(VIDEO_A, { zh: "离屏同传进行中" });
    await host.emit({ type: "started", tabId: 17 }, running, [running]);
    const restoreCalls = () => host.calls.executeScript.filter((c) => c.args?.[0] === "restore");
    assert.equal(restoreCalls().length, 0);
    dom.window.dispatchEvent(new dom.window.Event("pagehide"));
    await delay(20);
    assert.equal(restoreCalls().length, 0, "closing sidepanel during offscreen live interpret must not unmute original video");
    dom.window.__pl.state.dubPlaying = true;
    dom.window.dispatchEvent(new dom.window.Event("pagehide"));
    await delay(20);
    assert.equal(restoreCalls().length, 1, "closing sidepanel while local aligned dub is active restores page audio");
    assert.equal(restoreCalls()[0].tabId, 17);
  } finally { ctx.close(); }
});

test("queue delete works for in-progress and finished rows, and subtitle-only ready can align captions", async () => {
  const expireAt = Date.now() + 7 * 24 * 3600 * 1000;
  const jobs = [
    { id: "yt:LIVEVID00001", url: "https://www.youtube.com/watch?v=LIVEVID00001", title: "实时同传", status: "live", live: true, detail: "正在听" },
    { id: "yt:RUNNINGVID01", url: "https://www.youtube.com/watch?v=RUNNINGVID01", title: "后台处理", status: "running", detail: "正在准备音轨" },
    { id: "yt:QUEUEDVID001", url: "https://www.youtube.com/watch?v=QUEUEDVID001", title: "等待处理", status: "queued" },
    { id: "yt:AUDIOREADY01", url: "https://www.youtube.com/watch?v=AUDIOREADY01", title: "音频成品", status: "ready", hasAudio: true, timelineMode: "compact-mapped", expireAt },
    { id: "yt:AAAAAAAAAAA", url: VIDEO_A.url, title: "仅字幕成品", status: "ready", hasAudio: false, timelineMode: "subtitle-only", detail: "字幕已对齐", expireAt },
  ];
  const ctx = await mount({ queueJobs: jobs });
  try {
    const { host, $, click, document, dom } = ctx;
    await waitForTab(ctx, 17);
    click("btn-dock-dub-queue");
    click("btn-dub-tab-queue");
    await until(() => document.querySelectorAll("#queue-items [data-action='remove']").length === jobs.length, "queue rows rendered");

    const itemFor = (id) => document.querySelector(`[data-action-key="${id}:remove"]`)?.closest("li");
    for (const job of jobs) {
      const remove = itemFor(job.id)?.querySelector("[data-action='remove']");
      assert.ok(remove, job.id + " has remove");
      assert.equal(remove.getAttribute("aria-label"), job.status === "ready" ? "删除成品" : "删除任务");
    }

    const audio = itemFor("yt:AUDIOREADY01");
    assert.match(audio.querySelector(".queue-meta").textContent, /^已完成$/);
    assert.equal(audio.querySelector("[data-action='play']").getAttribute("aria-label"), "试听");
    assert.equal(audio.querySelector("[data-action='sync']"), null);

    const subtitles = itemFor("yt:AAAAAAAAAAA");
    assert.equal(subtitles.querySelector(".queue-meta").textContent, "已完成 · 仅字幕 · 字幕已对齐");
    assert.equal(subtitles.querySelector("[data-action='play']"), null);
    assert.equal(subtitles.querySelector("[data-action='sync']").getAttribute("aria-label"), "对齐字幕");
    assert.equal(subtitles.querySelector("[data-action='remove']").getAttribute("aria-label"), "删除成品");

    dom.window.__pl.state.dubPlaying = true;
    dom.window.__pl.state.pack.archive = { videoId: "yt:AAAAAAAAAAA", timelineMode: "subtitle-only", lines: [{ zh: "字幕" }] };
    for (const job of jobs) {
      const listsBefore = host.ops("queueList").length;
      const deletesBefore = host.ops("queueDelete").length;
      itemFor(job.id).querySelector("[data-action='remove']").click();
      await until(() => host.ops("queueDelete").length > deletesBefore && host.ops("queueList").length > listsBefore, "queueDelete " + job.id);
      assert.equal(host.ops("queueDelete").at(-1).msg.id, job.id);
    }
    assert.equal(dom.window.__pl.state.dubPlaying, false, "deleting the playing archive clears dub playback");
    assert.equal(dom.window.__pl.state.pack.archive, null);
    assert.ok($("queue-items"));
  } finally { ctx.close(); }
});

function installFixtureAudio(win) {
  if (typeof win.URL.createObjectURL !== "function") {
    win.URL.createObjectURL = () => "blob:compact-fixture";
  }
  if (typeof win.URL.revokeObjectURL !== "function") win.URL.revokeObjectURL = () => {};
  win.Audio = function FixtureAudio(src) {
    const el = win.document.createElement("audio");
    let paused = true;
    Object.defineProperty(el, "paused", { configurable: true, get: () => paused });
    el.play = () => {
      paused = false;
      return Promise.resolve();
    };
    el.pause = () => { paused = true; };
    try { if (src) el.src = src; } catch { /* jsdom may reject blob URLs */ }
    return el;
  };
}

test("deleting the playing compact product stops only that player", async () => {
  const expireAt = Date.now() + 7 * 24 * 3600 * 1000;
  const jobs = [
    { id: "yt:AAAAAAAAAAA", url: VIDEO_A.url, title: "当前纯享", status: "ready", hasAudio: true, timelineMode: "compact-mapped", expireAt },
    { id: "yt:BBBBBBBBBBB", url: VIDEO_B.url, title: "其他成品", status: "ready", hasAudio: true, timelineMode: "compact-mapped", expireAt },
  ];
  const ctx = await mount({ queueJobs: jobs });
  try {
    const { host, document, dom, click } = ctx;
    await waitForTab(ctx, 17);
    const win = dom.window;
    installFixtureAudio(win);
    click("btn-dock-dub-queue");
    click("btn-dub-tab-queue");
    await until(() => document.querySelectorAll("#queue-items [data-action='remove']").length === jobs.length, "compact queue rows");

    const blob = new win.Blob([new Uint8Array(64)], { type: "audio/wav" });
    await win.__pl.startCompactArchivePlayback(blob, { videoId: "yt:AAAAAAAAAAA", url: VIDEO_A.url, compactCues: [] });
    const audio = win.__pl.compactPlayerAudio;
    assert.ok(audio, "compact player element exists");
    assert.equal(audio.paused, false, "compact audio is playing");
    assert.equal(win.__pl.compactPlaying, true);

    const listsBefore = host.ops("queueList").length;
    const deletesBefore = host.ops("queueDelete").length;
    document.querySelector("[data-action-key='yt:BBBBBBBBBBB:remove']").click();
    await until(() => host.ops("queueDelete").length > deletesBefore && host.ops("queueList").length > listsBefore, "unrelated delete finished");
    assert.equal(host.ops("queueDelete").at(-1).msg.id, "yt:BBBBBBBBBBB");
    assert.equal(win.__pl.compactPlaying, true, "deleting another video keeps compact playback");
    assert.equal(win.__pl.compactPlayerAudio, audio, "unrelated delete does not drop the player");
    assert.equal(audio.paused, false);

    const listsAfter = host.ops("queueList").length;
    document.querySelector("[data-action-key='yt:AAAAAAAAAAA:remove']").click();
    await until(() => host.ops("queueDelete").length > deletesBefore + 1 && host.ops("queueList").length > listsAfter, "playing product deleted");
    assert.equal(host.ops("queueDelete").at(-1).msg.id, "yt:AAAAAAAAAAA");
    assert.equal(win.__pl.compactPlaying, false, "deleting the playing product stops compact playback");
    assert.equal(win.__pl.compactPlayerAudio, null, "compact audio element is cleared");
    assert.equal(audio.paused, true, "compact audio element was paused");
    assert.equal(audio.getAttribute("src") ?? "", "", "compact audio src was cleared");
  } finally { ctx.close(); }
});

test("subtitle stop and idle restore the original-audio button to on", async () => {
  const ctx = await mount();
  try {
    const { host, $, dom } = ctx;
    await waitForTab(ctx, 17);
    const muted = taskFor(VIDEO_A, { originalAudioOn: false, zh: "纯字幕" });
    await host.emit({ type: "started", tabId: 17 }, muted, [muted]);
    await host.emit({ type: "line", tabId: 17, line: { zh: "纯字幕" } }, muted, [muted]);
    assert.equal(dom.window.__pl.state.originalAudioOn, false, "manual mute is mirrored while subtitle playback runs");
    assert.match($("btn-original-audio").textContent, /原音：关/);

    const restored = { tabId: 17, url: VIDEO_A.url, title: VIDEO_A.title, fsmState: "idle", status: "idle", originalAudioOn: true, zh: "", src: "" };
    await host.emit({ type: "stopped", tabId: 17, result: { complete: true } }, restored, []);
    assert.equal(dom.window.__pl.state.originalAudioOn, true);
    assert.match($("btn-original-audio").textContent, /原音：开/);

    await host.emit({ type: "started", tabId: 17 }, muted, [muted]);
    assert.equal(dom.window.__pl.state.originalAudioOn, false);
    await host.emit({ type: "idle", tabId: 17 }, restored, []);
    assert.equal(dom.window.__pl.state.originalAudioOn, true);
    assert.match($("btn-original-audio").textContent, /原音：开/);
  } finally { ctx.close(); }
});

test("align subtitles starts subtitle-only playback without ASR or text model", async () => {
  const expireAt = Date.now() + 7 * 24 * 3600 * 1000;
  const jobs = [
    { id: "yt:AAAAAAAAAAA", url: VIDEO_A.url, title: "仅字幕成品", status: "ready", hasAudio: false, timelineMode: "subtitle-only", detail: "字幕已对齐", expireAt },
  ];
  const ctx = await mount({ queueJobs: jobs });
  try {
    const { host, $, document, dom, click } = ctx;
    await waitForTab(ctx, 17);
    const win = dom.window;
    installMemoryIndexedDB(win);
    const saved = await win.__pl.idbSet(win.__pl.ARCHIVE_PREFIX + "yt:AAAAAAAAAAA", {
      videoId: "yt:AAAAAAAAAAA",
      complete: true,
      timelineMode: "subtitle-only",
      url: VIDEO_A.url,
      title: "仅字幕成品",
      duration: 2,
      lines: [{ start: 0, end: 2, zh: "已缓存字幕" }],
      cues: [],
      compactCues: [],
      hasAudio: false,
      hasCompactAudio: false,
      expireAt,
    });
    assert.equal(saved, true, "subtitle archive stored");
    const settings = win.__pl.state.settings;
    settings.tts = { baseUrl: "https://tts.invalid" };
    settings.asr = { baseUrl: "", model: "" };
    settings.text = { baseUrl: "", model: "" };

    click("btn-dock-dub-queue");
    click("btn-dub-tab-queue");
    await until(() => document.querySelector("[data-action-key='yt:AAAAAAAAAAA:sync']"), "align-subtitles button");
    const startsBefore = win.__pl.interpretStarts.length;
    document.querySelector("[data-action-key='yt:AAAAAAAAAAA:sync']").click();
    await until(() => win.__pl.interpretStarts.length > startsBefore, "subtitleOnly start");
    const call = win.__pl.interpretStarts.at(-1);
    assert.equal(call.subtitleOnly, true);
    assert.equal(call.tab.id, 17);
    assert.equal(host.ops("start").length, 1);
    const noise = [$("queue-status"), $("save-status"), $("msgs")].map((el) => el?.textContent || "").join("\n");
    assert.equal(/语音转写|ASR|未配置文本模型/.test(noise), false, noise);
    assert.equal(/缓存已清除或过期/.test(noise), false, noise);
  } finally { ctx.close(); }
});

test("post-idle archive_saved from another tab does not overwrite foreground pack archive", async () => {
  const ctx = await mount();
  try {
    const { host, dom } = ctx;
    await waitForTab(ctx, 17);
    const ownArchive = { videoId: "yt:AAAAAAAAAAA", complete: true, lines: [{ zh: "前景译文" }] };
    dom.window.__pl.state.pack.archive = ownArchive;
    dom.window.__pl.state.mediaTab = { ...VIDEO_A };
    dom.window.__pl.state.mediaPack = dom.window.__pl.state.pack;
    await host.emit({ type: "archive_saved", tabId: 19, archive: { videoId: "yt:BBBBBBBBBBB", complete: true } }, null, []);
    await delay(30);
    assert.equal(dom.window.__pl.state.pack.archive.videoId, "yt:AAAAAAAAAAA", "other tab post-idle archive_saved must not overwrite foreground tab");
  } finally { ctx.close(); }
});

test("same-tab refresh with keptArchive preserves dub-archive captions", async () => {
  const ctx = await mount();
  try {
    const { host, dom } = ctx;
    await waitForTab(ctx, 17);
    const archive = {
      videoId: "yt:AAAAAAAAAAA",
      complete: true,
      hasCompactAudio: true,
      lines: [{ start: 0, end: 2, zh: "已归档中文字幕" }],
      cues: [{ start: 0, end: 2, text: "已归档中文字幕" }],
    };
    dom.window.__pl.state.pack.archive = archive;
    dom.window.__pl.state.pack.captionsText = "";
    const beforeCalls = host.calls.executeScript.length;
    host.updateTab(17, { title: "Fixture video A (updated)" });
    await until(() => host.calls.executeScript.length > beforeCalls && dom.window.__pl.state.pack.captionsSource === "dub-archive", "keptArchive restores dub-archive captions");
    assert.equal(dom.window.__pl.state.pack.archive, archive, "archive instance reused without IDB reload");
    assert.equal(dom.window.__pl.state.pack.captionsText, "已归档中文字幕");
    assert.equal(dom.window.__pl.state.pack.captionsComplete, true);
  } finally { ctx.close(); }
});

let failed = 0;
for (const { name, run } of tests) {
  try {
    await Promise.race([run(), delay(15000).then(() => { throw new Error("timeout: " + name); })]);
    console.log(`ok  ${name}`);
  } catch (error) {
    failed += 1;
    console.error(`FAIL ${name}\n`, error);
  }
}
console.log(`\n${tests.length - failed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
