import assert from "node:assert/strict";
import { setTimeout as delay } from "node:timers/promises";
import { JSDOM } from "jsdom";
import "./fixtures/web-locks.mjs";
import { FULLTAB_HANDOFF_KEY, OPEN_FULL_TAB_MSG } from "../lib/panel-sender.js";
import { INDEX_KEY } from "../lib/sessions.js";
import {
  applySurfaceAttributes,
  createSurfaceCoordinator,
  detectSurfaceMode,
  FOCUS_RAIL_PREF_KEY,
  parseSurfaceParams,
  readFocusRailPref,
  writeFocusRailPref,
} from "../sidepanel/surface-mode.js";
import {
  createFocusSidebar,
  createPagePicker,
  openInFullTab,
  renderSurfaceConflictBar,
} from "../sidepanel/focus-sidebar.js";
import { createSessionSlot, resetSessionStoreForTest } from "../sidepanel/session-store.js";

const TAB_URL = "chrome-extension://ext-1/sidepanel/index.html?mode=tab";
const XSS_TITLE = "<img src=x onerror=alert(1)>";
const NOW = 1_800_000_000_000;

function storageFixture() {
  const listeners = new Set();
  const onChanged = {
    addListener(listener) { listeners.add(listener); },
    removeListener(listener) { listeners.delete(listener); },
  };
  function area(name) {
    const data = new Map();
    function notify(changes) {
      for (const listener of listeners) listener(structuredClone(changes), name);
    }
    return {
      async get(keys) {
        const requested = keys == null ? [...data.keys()] : [].concat(keys);
        return Object.fromEntries(requested.filter(key => data.has(key)).map(key => [key, structuredClone(data.get(key))]));
      },
      async set(entries) {
        const changes = {};
        for (const [key, value] of Object.entries(entries)) {
          changes[key] = { oldValue: data.get(key), newValue: value };
          data.set(key, structuredClone(value));
        }
        notify(changes);
      },
      async remove(keys) {
        const changes = {};
        for (const key of [].concat(keys)) {
          if (!data.has(key)) continue;
          changes[key] = { oldValue: data.get(key) };
          data.delete(key);
        }
        notify(changes);
      },
    };
  }
  return { local: area("local"), session: area("session"), onChanged, listeners };
}

function withDom(markup, run, chromeApi) {
  const dom = new JSDOM(`<!doctype html><html><head><title>PageLens</title></head><body>${markup}</body></html>`, {
    url: "https://fixture.invalid/sidepanel/index.html",
  });
  const globals = {
    window: dom.window,
    document: dom.window.document,
    localStorage: dom.window.localStorage,
    innerWidth: dom.window.innerWidth,
    chrome: chromeApi,
  };
  const previous = Object.fromEntries(Object.keys(globals).map(key => [key, Object.getOwnPropertyDescriptor(globalThis, key)]));
  Object.assign(globalThis, globals);
  return Promise.resolve().then(() => run(dom.window)).finally(() => {
    dom.window.close();
    for (const [key, descriptor] of Object.entries(previous)) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor);
      else delete globalThis[key];
    }
  });
}

async function eventually(compare) {
  const deadline = Date.now() + 1200;
  while (true) {
    try {
      await compare();
      return;
    } catch (error) {
      if (Date.now() >= deadline) throw error;
      await delay(10);
    }
  }
}

function byId(doc, id) {
  const node = doc.getElementById(id);
  assert.ok(node, `missing #${id}`);
  return node;
}

const tests = [];
function test(name, run) {
  tests.push({ name, run });
}

test("explicit full-tab URL parses the session and source IDs", async () => {
  const location = new URL(`${TAB_URL}&session=s-42&sourceWindowId=3&sourceTabId=99`);
  const params = {
    requestedMode: "tab",
    sessionId: "s-42",
    sourceWindowId: 3,
    sourceTabId: 99,
  };
  assert.deepEqual(parseSurfaceParams(location.search), params);
  const chromeApi = { tabs: { getCurrent: async () => undefined } };
  assert.deepEqual(await detectSurfaceMode({ location, chromeApi }), { mode: "tab", tabId: null, params });
  assert.deepEqual(parseSurfaceParams("?mode=other&session=%20s%20&sourceWindowId=-1&sourceTabId=1.5"), {
    requestedMode: "",
    sessionId: "s",
    sourceWindowId: null,
    sourceTabId: null,
  });
});

test("bookmark and sidepanel without query are distinguished by tabs.getCurrent", async () => {
  const params = { requestedMode: "", sessionId: "", sourceWindowId: null, sourceTabId: null };
  for (const [current, mode, tabId] of [[{ id: 15 }, "tab", 15], [undefined, "sidepanel", null]]) {
    const chromeApi = { tabs: { getCurrent: async () => current } };
    assert.deepEqual(await detectSurfaceMode({ location: { search: "" }, chromeApi }), { mode, tabId, params });
  }
});

test("surface attributes, title and persisted focus rail preference round-trip", () => withDom("", window => {
  const doc = window.document;
  const { dataset } = doc.documentElement;
  const storage = window.localStorage;
  assert.equal(readFocusRailPref(storage), true);

  applySurfaceAttributes({ mode: "tab", railOpen: readFocusRailPref(storage) }, doc);
  assert.equal(dataset.surface, "tab");
  assert.equal(dataset.focusRail, "open");
  assert.equal(doc.title, "PageLens · 专注工作区");

  writeFocusRailPref(false, storage);
  assert.equal(readFocusRailPref(storage), false);
  applySurfaceAttributes({ mode: "tab", railOpen: readFocusRailPref(storage) }, doc);
  assert.equal(dataset.focusRail, "closed");
  for (const savedValue of ["0", "false"]) {
    storage.setItem(FOCUS_RAIL_PREF_KEY, savedValue);
    assert.equal(readFocusRailPref(storage), false);
  }
  writeFocusRailPref(true, storage);
  assert.equal(readFocusRailPref(storage), true);

  applySurfaceAttributes({ mode: "sidepanel" }, doc);
  assert.equal(dataset.surface, "sidepanel");
  assert.equal(dataset.focusRail, undefined);
  assert.equal(doc.title, "PageLens");
}));

test("sidepanel gets both prompt routes in its own window and a tab takes over after disposal", async () => {
  const storage = storageFixture();
  const sidepanel = createSurfaceCoordinator({ mode: "sidepanel", windowId: 3, instanceId: "side", storage });
  const tab = createSurfaceCoordinator({ mode: "tab", windowId: 3, tabId: 9, instanceId: "tab", storage });
  try {
    await sidepanel.register("s-side");
    await tab.register("s-tab");
    assert.equal(await sidepanel.shouldConsumeContextMenu(), true);
    assert.equal(await sidepanel.shouldHandleExternalPrompt(), true);
    assert.equal(await tab.shouldConsumeContextMenu(), false);
    assert.equal(await tab.shouldHandleExternalPrompt(), false);
    assert.equal(await tab.shouldConsumeContextMenu(4), true);
    assert.equal(await tab.shouldHandleExternalPrompt(4), true);

    await sidepanel.dispose();
    await eventually(async () => {
      assert.equal(await tab.shouldConsumeContextMenu(), true);
      assert.equal(await tab.shouldHandleExternalPrompt(), true);
    });
  } finally {
    await tab.dispose();
    await sidepanel.dispose();
  }
});

test("session collision reports the peer and clears automatically after the peer switches", async () => {
  const storage = storageFixture();
  const sideChanges = [];
  const tabChanges = [];
  const sidepanel = createSurfaceCoordinator({
    mode: "sidepanel", windowId: 3, instanceId: "side", storage,
    onConflictChange: conflict => sideChanges.push(conflict),
  });
  const tab = createSurfaceCoordinator({
    mode: "tab", windowId: 3, tabId: 9, instanceId: "tab", storage,
    onConflictChange: conflict => tabChanges.push(conflict),
  });
  try {
    await sidepanel.register("s-shared");
    assert.equal(await sidepanel.findSessionConflict("s-shared"), null);
    await tab.register("s-shared");

    await eventually(() => {
      assert.equal(sideChanges.at(-1)?.instanceId, "tab");
      assert.equal(tabChanges.at(-1)?.instanceId, "side");
    });
    const sidePeer = await sidepanel.findSessionConflict("s-shared");
    const tabPeer = await tab.findSessionConflict("s-shared");
    assert.equal(sidePeer?.instanceId, "tab");
    assert.equal(tabPeer?.instanceId, "side");
    assert.equal(sidePeer.activeSessionId, "s-shared");

    await sidepanel.updateActiveSession("s-other");
    await eventually(() => {
      assert.equal(sideChanges.at(-1), null);
      assert.equal(tabChanges.at(-1), null);
    });
    assert.equal(await sidepanel.findSessionConflict("s-other"), null);
    assert.equal(await tab.findSessionConflict("s-shared"), null);
  } finally {
    await tab.dispose();
    await sidepanel.dispose();
  }
});

test("only the matching standalone tab consumes a handoff and it consumes it once", async () => {
  const storage = storageFixture();
  const options = { windowId: 3, storage, now: () => NOW };
  const sidepanel = createSurfaceCoordinator({ ...options, mode: "sidepanel", instanceId: "side" });
  const otherTab = createSurfaceCoordinator({ ...options, mode: "tab", tabId: 8, instanceId: "other" });
  const targetTab = createSurfaceCoordinator({ ...options, mode: "tab", tabId: 9, instanceId: "target" });
  const handoff = { sessionId: "s-42", sourceWindowId: 3, sourceTabId: 99, targetTabId: 9, createdAt: NOW - 20 };
  try {
    await storage.session.set({ [FULLTAB_HANDOFF_KEY]: handoff });
    assert.equal(await sidepanel.consumeFullTabHandoff(), null);
    assert.equal(await otherTab.consumeFullTabHandoff(), null);
    assert.deepEqual((await storage.session.get(FULLTAB_HANDOFF_KEY))[FULLTAB_HANDOFF_KEY], handoff);
    assert.deepEqual(await targetTab.consumeFullTabHandoff(), handoff);
    assert.deepEqual(await storage.session.get(FULLTAB_HANDOFF_KEY), {});
    assert.equal(await targetTab.consumeFullTabHandoff(), null);
  } finally {
    await targetTab.dispose();
    await otherTab.dispose();
    await sidepanel.dispose();
  }
});

const SIDEBAR_MARKUP = `
  <button id="btn-focus-rail-toggle" type="button" aria-expanded="true" aria-controls="focus-sidebar">对话列表</button>
  <div id="focus-rail-backdrop" hidden></div>
  <aside id="focus-sidebar">
    <button id="btn-focus-new" type="button">新建对话</button>
    <input id="focus-rail-search" type="search" />
    <section id="focus-rail-open-section" hidden><div id="focus-rail-open-list"></div></section>
    <div id="focus-rail-history-list"></div>
    <span id="focus-rail-count"></span>
    <button id="btn-focus-history" type="button">全部历史与图谱</button>
  </aside>
`;

test("focus sidebar renders real session-store and persisted sessions and handles input and clicks safely", async () => {
  const storage = storageFixture();
  const history = [
    { id: "hist-notes", title: "Distinct field notes", updatedAt: NOW },
    { id: "hist-text", title: XSS_TITLE, updatedAt: NOW - 10 },
  ];
  await storage.local.set({ [INDEX_KEY]: history });
  await withDom(SIDEBAR_MARKUP, async window => {
    const doc = window.document;
    resetSessionStoreForTest();
    createSessionSlot({
      id: "active",
      slotId: "slot-active",
      messages: [{ role: "user", text: "Open dialog" }],
    });
    createSessionSlot({
      id: "background",
      slotId: "slot-bg",
      busy: true,
      livePhase: "Working",
      messages: [{ role: "user", text: `Running dialog ${XSS_TITLE}` }],
    }, { activate: false });

    const calls = [];
    const sidebar = byId(doc, "focus-sidebar");
    const toggleBtn = byId(doc, "btn-focus-rail-toggle");
    const newBtn = byId(doc, "btn-focus-new");
    const searchInput = byId(doc, "focus-rail-search");
    const openSection = byId(doc, "focus-rail-open-section");
    const openList = byId(doc, "focus-rail-open-list");
    const historyList = byId(doc, "focus-rail-history-list");
    const controller = createFocusSidebar({
      sidebar, toggleBtn, newBtn, searchInput, openSection, openList, historyList, storage,
      backdrop: byId(doc, "focus-rail-backdrop"),
      countEl: byId(doc, "focus-rail-count"),
      historyBtn: byId(doc, "btn-focus-history"),
      onOpenSlot: id => calls.push(["slot", id]),
      onOpenHistorySession: summary => calls.push(["history", summary]),
      onNewSession: () => calls.push(["new"]),
    });
    function search(query) {
      searchInput.value = query;
      searchInput.dispatchEvent(new window.Event("input", { bubbles: true }));
    }
    const historyIds = () => [...historyList.querySelectorAll("[data-session-id]")].map(row => row.dataset.sessionId);
    try {
      controller.setOpen(true);
      await controller.refresh();
      assert.equal(openSection.hidden, false);
      const running = openList.querySelector('[data-slot-id="slot-bg"]');
      assert.ok(running?.classList.contains("is-running"));
      assert.ok(running.textContent.includes(`Running dialog ${XSS_TITLE}`));
      assert.equal(running.querySelector("img, [onerror]"), null);
      const active = openList.querySelector('[data-slot-id="slot-active"]');
      assert.ok(active?.classList.contains("is-active"));
      assert.match(active.textContent, /Open dialog/);
      running.click();
      assert.deepEqual(historyIds(), ["hist-notes", "hist-text"]);
      assert.ok(historyList.textContent.includes(XSS_TITLE));
      assert.equal(historyList.querySelector("img, [onerror]"), null);

      search("FIELD NOTES");
      await eventually(() => assert.deepEqual(historyIds(), ["hist-notes"]));
      historyList.querySelector('[data-session-id="hist-notes"]').click();
      newBtn.click();
      assert.deepEqual(calls, [["slot", "slot-bg"], ["history", history[0]], ["new"]]);

      search("");
      await eventually(() => assert.deepEqual(historyIds(), ["hist-notes", "hist-text"]));
      await storage.local.set({
        [INDEX_KEY]: [...history, { id: "hist-new", title: "Saved in another instance", updatedAt: NOW + 1 }],
      });
      await eventually(() => assert.deepEqual(historyIds(), ["hist-new", "hist-notes", "hist-text"]));
      createSessionSlot({ id: "parallel", slotId: "slot-parallel", messages: [{ role: "user", text: "Parallel dialog" }] });
      await eventually(() => assert.match(openList.textContent, /Parallel dialog/));

      const oldHistoryButton = historyList.querySelector('[data-session-id="hist-notes"]');
      controller.dispose();
      assert.equal(storage.listeners.size, 0);
      const snapshot = [openList.textContent, historyList.textContent, sidebar.hidden];
      newBtn.click();
      toggleBtn.click();
      oldHistoryButton.click();
      search("no matches");
      await storage.local.set({ [INDEX_KEY]: [] });
      createSessionSlot({ id: "late", slotId: "slot-late", messages: [{ role: "user", text: "Late dialog" }] });
      await delay(120);
      assert.deepEqual(calls, [["slot", "slot-bg"], ["history", history[0]], ["new"]]);
      assert.deepEqual([openList.textContent, historyList.textContent, sidebar.hidden], snapshot);
    } finally {
      controller.dispose();
      resetSessionStoreForTest();
    }
  }, { storage });
});

test("focus sidebar toggle keeps visibility, aria-expanded and data-focus-rail in sync", () => withDom(
  SIDEBAR_MARKUP,
  window => {
    const doc = window.document;
    const sidebar = byId(doc, "focus-sidebar");
    const toggleBtn = byId(doc, "btn-focus-rail-toggle");
    const controller = createFocusSidebar({ sidebar, toggleBtn, loadSessions: async () => [] });
    try {
      controller.setOpen(true);
      for (const open of [false, true]) {
        toggleBtn.click();
        assert.equal(controller.isOpen(), open);
        assert.equal(sidebar.hidden, !open);
        assert.equal(toggleBtn.getAttribute("aria-expanded"), String(open));
        assert.equal(doc.documentElement.dataset.focusRail, open ? "open" : "closed");
      }
    } finally {
      controller.dispose();
    }
  },
));

test("page picker groups eligible webpages and reports explicit bind and clear choices", () => withDom(`
  <div class="page-picker-wrap">
    <button id="btn-pick-page" type="button" aria-expanded="false" aria-controls="page-picker-menu">关联网页 ▾</button>
    <div id="page-picker-menu" role="listbox" hidden></div>
  </div>
`, async window => {
  const doc = window.document;
  const button = byId(doc, "btn-pick-page");
  const menu = byId(doc, "page-picker-menu");
  const calls = [];
  const chromeApi = {
    tabs: {
      async query(query) {
        assert.deepEqual(query, {});
        return [
          { id: 20, windowId: 8, title: "Other window page", url: "https://remote.example/" },
          { id: 11, windowId: 3, title: "Current window page", url: "https://local.example/" },
          { id: 19, windowId: 3, title: "Chrome settings", url: "chrome://settings/" },
          { id: 9, windowId: 3, title: "Standalone tab itself", url: TAB_URL },
        ];
      },
    },
  };
  const picker = createPagePicker({
    button, menu, chromeApi,
    getSelectedTabId: () => null,
    getSelfTabId: () => 9,
    getCurrentWindowId: () => 3,
    onSelectTab: id => calls.push(["select", id]),
    onClearTab: () => calls.push(["clear"]),
  });
  try {
    button.click();
    await eventually(() => assert.deepEqual(
      [...menu.querySelectorAll(".page-picker-item")].map(option => option.dataset.tabId),
      ["", "11", "20"],
    ));
    assert.equal(menu.hidden, false);
    assert.equal(button.getAttribute("aria-expanded"), "true");
    assert.match(menu.textContent, /纯专注对话[\s\S]*当前窗口[\s\S]*Current window page[\s\S]*其他窗口[\s\S]*Other window page/);
    assert.doesNotMatch(menu.textContent, /Chrome settings|Standalone tab itself/);

    menu.querySelector('[data-tab-id="20"]').click();
    await eventually(() => assert.equal(picker.isOpen(), false));
    assert.equal(menu.hidden, true);
    assert.equal(button.getAttribute("aria-expanded"), "false");

    doc.dispatchEvent(new window.CustomEvent("pagelens:open-page-picker"));
    await eventually(() => {
      assert.equal(picker.isOpen(), true);
      assert.ok(menu.querySelector('.is-pure[data-tab-id=""]'));
    });
    menu.querySelector('.is-pure[data-tab-id=""]').click();
    await eventually(() => assert.equal(picker.isOpen(), false));
    assert.deepEqual(calls, [["select", 20], ["clear"]]);
  } finally {
    picker.dispose();
  }
}));

test("conflict bar renders safe text, offers a new session and hides when cleared", () => withDom(
  '<div id="surface-conflict-bar" hidden role="status"></div>',
  window => {
    const container = byId(window.document, "surface-conflict-bar");
    const calls = [];
    const options = { onStartNewSession: () => calls.push("new session") };
    const peer = { instanceId: XSS_TITLE, activeSessionId: XSS_TITLE, mode: "sidepanel" };
    renderSurfaceConflictBar(container, peer, options);
    assert.equal(container.hidden, false);
    assert.match(container.textContent, /当前会话正在侧栏中打开/);
    assert.equal(container.querySelector("img, [onerror]"), null);
    const button = container.querySelector("button");
    assert.equal(button?.textContent.trim(), "新开独立会话");
    button.click();
    assert.deepEqual(calls, ["new session"]);

    renderSurfaceConflictBar(container, { ...peer, mode: "tab" }, options);
    assert.match(container.textContent, /当前会话正在独立标签页中打开/);
    renderSurfaceConflictBar(container, null, options);
    assert.equal(container.hidden, true);
    assert.equal(container.childNodes.length, 0);
  },
));

for (const busy of [false, true]) {
  test(`openInFullTab ${busy ? "keeps the sidepanel with busy sessions" : "closes the idle sidepanel"}`, async () => {
    const calls = [];
    const sent = [];
    let sessionId = "";
    const result = await openInFullTab({
      async persistCurrent() {
        await Promise.resolve();
        sessionId = "s-persisted";
        calls.push("persisted");
      },
      getActiveSessionId: () => sessionId,
      getWindowId: () => 3,
      getSourceTabId: () => 99,
      hasBusySessions: () => busy,
      closeSelf: () => calls.push("closed"),
      chromeApi: {
        runtime: {
          async sendMessage(message) {
            calls.push("opened");
            sent.push(message);
            return { ok: true, tabId: 9, reused: busy };
          },
        },
      },
    });
    assert.equal(sent.length, 1);
    assert.equal(sent[0].type, OPEN_FULL_TAB_MSG);
    assert.equal(sent[0].sessionId, "s-persisted");
    assert.equal(sent[0].sourceWindowId, 3);
    assert.equal(sent[0].sourceTabId, 99);
    assert.equal(result.ok, true);
    assert.equal(result.tabId, 9);
    assert.equal(result.reused, busy);
    assert.equal(result.closedSidepanel, !busy);
    assert.deepEqual(calls, busy ? ["persisted", "opened"] : ["persisted", "opened", "closed"]);
  });
}

let failed = 0;
for (const { name, run } of tests) {
  let timer;
  try {
    const timeout = new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error(`timeout: ${name}`)), 4000);
    });
    await Promise.race([Promise.resolve().then(run), timeout]);
    console.log(`ok  ${name}`);
  } catch (error) {
    failed += 1;
    console.error(`FAIL ${name}`, error);
  } finally {
    clearTimeout(timer);
  }
}
console.log(`\n${tests.length - failed} passed, ${failed} failed`);
if (failed) process.exit(1);
