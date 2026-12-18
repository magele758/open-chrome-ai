// Shared JSDOM harness for sidepanel interpretation & dub-queue UI regression tests.
// Loads the production sidepanel (index.html + app.js) against an in-memory chrome host.
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { setTimeout as delay } from "node:timers/promises";
import { build } from "esbuild";
import { JSDOM, VirtualConsole } from "jsdom";
import { INTERPRET_CMD, INTERPRET_EVENT } from "../lib/interpret-messages.js";

const sidepanel = new URL("../sidepanel/", import.meta.url);
export const VIDEO_A = { id: 17, windowId: 1, title: "Fixture video A", url: "https://www.youtube.com/watch?v=AAAAAAAAAAA" };
export const VIDEO_B = { id: 19, windowId: 1, title: "Fixture video B", url: "https://www.youtube.com/watch?v=BBBBBBBBBBB" };
export const ARTICLE = { id: 18, windowId: 1, title: "Fixture article", url: "https://fixture.invalid/article" };
export const VIDEO_REMOTE = { id: 31, windowId: 2, title: "Remote window video", url: "https://www.bilibili.com/video/BV1fixture" };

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

export function createHost({ tabs, activeTabId, surfaceTabId = null, windowId = 1, queueListFails = false, queueJobs = [] }) {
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

export async function until(check, label) {
  for (let n = 0; n < 200; n++) {
    if (await check()) return;
    await delay(10);
  }
  assert.fail("timeout: " + label);
}

export function visible(el) {
  for (let node = el; node?.nodeType === 1; node = node.parentElement) {
    if (node.classList.contains("hidden") || node.hidden) return false;
    if (node.tagName === "DETAILS" && !node.open) return false;
  }
  return true;
}

const panelHtmlPromise = buildPanelHtml();

export async function mount({ mode = "sidepanel", tabs = [VIDEO_A, VIDEO_B, ARTICLE, VIDEO_REMOTE], activeTabId = VIDEO_A.id, queueListFails = false, queueJobs = [] } = {}) {
  const panelHtml = await panelHtmlPromise;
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

export async function waitForTab(ctx, id) {
  await until(() => ctx.state.tab?.id === id && ctx.state.pack && !ctx.state.pack.loading, "tab " + id + " loaded");
}

export const taskFor = (tab, extra = {}) => ({
  tabId: tab.id, url: tab.url, title: tab.title, fsmState: "running", status: "running", originalAudioOn: true, zh: "", src: "", ...extra,
});
