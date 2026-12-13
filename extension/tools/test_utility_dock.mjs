import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { JSDOM } from "jsdom";
import { renderMediaChrome } from "../sidepanel/media-chrome.js";
import { activateSessionSlot, createSessionSlot, resetSessionStoreForTest } from "../sidepanel/session-store.js";
import { state } from "../sidepanel/state.js";
import { initUtilityDock } from "../sidepanel/utility-dock.js";

const indexHtml = readFileSync(new URL("../sidepanel/index.html", import.meta.url), "utf8");
const controls = {
  "window-mail": "window-mail",
  "dub-queue": "dub-queue",
  "saved-groups-panel": "saved-groups",
};

function createFixture(t) {
  const { window } = new JSDOM(indexHtml, { url: "https://extension.invalid/sidepanel/index.html" });
  const { document } = window;
  let dock;
  t.after(() => {
    dock?.dispose();
    window.close();
  });

  function find(selector, parent = document) {
    const element = parent.querySelector(selector);
    assert.ok(element, `index.html is missing ${selector} inside ${parent.id || "the document"}`);
    return element;
  }

  const root = find("#utility-dock");
  const pill = (panelId) => find(`#btn-dock-${controls[panelId]}`, root);
  const badge = (panelId) => find(`#dock-badge-${controls[panelId]}`, pill(panelId));
  const panel = (panelId) => find(`#${panelId}`, root);
  const pin = (panelId) => find(`button.dock-panel-pin[data-dock-pin="${panelId}"]`, panel(panelId));

  function assertState(active) {
    if (dock) assert.equal(dock.activePanel(), active, "activePanel()");
    assert.equal(root.getAttribute("data-dock-open"), active, "dock state attribute");
    for (const panelId of Object.keys(controls)) {
      const expanded = panelId === active;
      assert.equal(panel(panelId).open, expanded, `#${panelId}.open`);
      assert.equal(pill(panelId).getAttribute("aria-expanded"), String(expanded), `${panelId} aria-expanded`);
      assert.equal(pill(panelId).classList.contains("is-active"), expanded, `${panelId} active styling`);
    }
  }

  function assertPinState(panelId, pinned) {
    if (dock) assert.equal(dock.isPinned(panelId), pinned, `${panelId} isPinned()`);
    assert.equal(root.dataset.dockPinned, pinned ? "true" : undefined);
    assert.equal(pin(panelId).getAttribute("aria-pressed"), String(pinned));
    assert.equal(pin(panelId).classList.contains("is-pinned"), pinned);
  }

  function assertDubTab(active) {
    if (dock) assert.equal(dock.getDubTab(), active, "getDubTab()");
    const dub = panel("dub-queue");
    for (const name of ["live", "queue"]) {
      const selected = name === active;
      const tab = find(`#btn-dub-tab-${name}`, dub);
      const pane = find(`#dub-pane-${name}`, dub);
      assert.equal(tab.getAttribute("aria-selected"), String(selected), `${tab.id} aria-selected`);
      assert.equal(tab.classList.contains("is-active"), selected, `${tab.id} active styling`);
      assert.equal(pane.hidden, !selected, `${pane.id}.hidden`);
    }
  }

  function pressEscape(target) {
    target.dispatchEvent(new window.KeyboardEvent("keydown", {
      key: "Escape", bubbles: true, cancelable: true,
    }));
  }

  function pointerClick(target) {
    target.dispatchEvent(new window.PointerEvent("pointerdown", { bubbles: true }));
    target.click();
  }

  return {
    window, document, root, find, pill, badge, panel, pin, assertState, assertPinState, assertDubTab,
    pressEscape, pointerClick,
    init() { dock = initUtilityDock({ root, doc: document }); return dock; },
    dispose() { dock.dispose(); dock = null; },
  };
}

// JSDOM delivers MutationObserver callbacks as microtasks and native details
// toggle events as later tasks. Give both a chance to run before asserting.
const domTurn = () => new Promise((resolve) => setTimeout(resolve, 0));

test("real markup and initialized dock start with three accessible, collapsed panels", (t) => {
  const { document, root, find, pill, badge, panel, assertState, assertPinState, assertDubTab, init } = createFixture(t);
  const bar = find("#utility-dock-bar", root);
  const panels = find("#utility-dock-panels", root);
  assert.equal(bar.querySelectorAll(".dock-pill").length, 3);
  assert.equal(panels.querySelectorAll(":scope > details").length, 3);
  assert.equal(panels.querySelectorAll(".dock-panel").length, 3);
  for (const panelId of Object.keys(controls)) {
    const trigger = pill(panelId);
    const details = panel(panelId);
    assert.ok(bar.contains(trigger), `toolbar contains ${trigger.id}`);
    assert.ok(trigger.classList.contains("dock-pill"), `${trigger.id} is a dock pill`);
    assert.equal(trigger.localName, "button");
    assert.equal(trigger.dataset.dockTarget, panelId);
    assert.equal(trigger.getAttribute("aria-controls"), panelId);
    assert.ok(trigger.textContent.trim(), `${trigger.id} has a visible label`);
    assert.ok(badge(panelId).classList.contains("dock-badge"));
    assert.equal(details.parentElement, panels);
    assert.equal(details.localName, "details");
    assert.ok(details.classList.contains("dock-panel"), `${details.id} is a dock panel`);
    find(":scope > summary", details);
    const close = find("button.dock-panel-close", details);
    assert.ok(close.getAttribute("aria-label")?.trim(), `#${panelId} close button has an accessible label`);
    assertPinState(panelId, false);
  }
  const dub = panel("dub-queue");
  const livePane = find("#dub-pane-live", dub);
  assert.equal(find(".dock-label", pill("dub-queue")).textContent.trim(), "同传");
  assert.equal(find("button#btn-dock-media-pause", bar).hidden, true);
  assert.equal(find("#media-empty-state", livePane).hidden, false);
  find("#media-zone", livePane);
  assert.equal(document.querySelectorAll("#media-zone").length, 1);
  assertDubTab("live");
  assertState(null);
  init();
  assertDubTab("live");
  assertState(null);
});

test("pill clicks open, switch, and close mutually exclusive panels", async (t) => {
  const { init, pill, assertState } = createFixture(t);
  init();
  pill("saved-groups-panel").click();
  assertState("saved-groups-panel");
  pill("window-mail").click();
  await domTurn();
  assertState("window-mail");
  pill("window-mail").click();
  await domTurn();
  assertState(null);
});

test("external details changes reconcile the open panel and pill state", async (t) => {
  const { window, init, panel, pill, assertState } = createFixture(t);
  init();
  pill("window-mail").click();
  assertState("window-mail");

  const queue = panel("dub-queue");
  queue.open = true;
  queue.dispatchEvent(new window.Event("toggle"));
  await domTurn();
  assertState("dub-queue");

  // The tab-group E2E also sets .open directly without dispatching an event.
  const savedGroups = panel("saved-groups-panel");
  savedGroups.open = true;
  await domTurn();
  assertState("saved-groups-panel");
  savedGroups.open = false;
  await domTurn();
  assertState(null);
});

test("the panel close button and Escape close the panel and restore pill focus", (t) => {
  const { document, init, find, panel, pill, pressEscape, assertState } = createFixture(t);
  init();
  const windowMail = pill("window-mail");
  windowMail.click();
  const close = find(".dock-panel-close", panel("window-mail"));
  close.focus();
  assert.equal(document.activeElement, close);
  close.click();
  assertState(null);
  assert.equal(document.activeElement, windowMail, "close button restores focus to its pill");

  const savedGroups = pill("saved-groups-panel");
  savedGroups.click();
  const search = find("#sg-search", panel("saved-groups-panel"));
  search.focus();
  assert.equal(document.activeElement, search);
  pressEscape(search);
  assertState(null);
  assert.equal(document.activeElement, savedGroups, "Escape restores focus to the active pill");
});

test("Escape and clicks inside the open saved-groups dialog leave its panel open", (t) => {
  const { init, find, panel, pill, pressEscape, pointerClick, assertState } = createFixture(t);
  init();
  pill("saved-groups-panel").click();
  const dialog = find("dialog#sg-dialog", panel("saved-groups-panel"));
  dialog.open = true;
  const dialogButton = find("#sg-dialog-cancel", dialog);
  dialogButton.focus();
  pressEscape(dialogButton);
  assertState("saved-groups-panel");
  pointerClick(dialog);
  assertState("saved-groups-panel");
});

test("a click outside the dock closes the open panel", (t) => {
  const { root, init, find, pill, pointerClick, assertState } = createFixture(t);
  init();
  pill("dub-queue").click();
  assertState("dub-queue");
  const outside = find("#btn-new");
  assert.equal(root.contains(outside), false);
  pointerClick(outside);
  assertState(null);
});

test("the dub tabs switch by click and API while the queue tab counts all items", async (t) => {
  const { document, init, find, panel, pill, badge, assertDubTab } = createFixture(t);
  const dock = init();
  pill("dub-queue").click();
  const dub = panel("dub-queue");
  const queueTab = find("#btn-dub-tab-queue", dub);
  const count = find("#dub-tab-queue-count", queueTab);
  const queueItems = find("#queue-items", find("#dub-pane-queue", dub));
  queueTab.click();
  assertDubTab("queue");
  assert.equal(count.textContent, "");

  const running = document.createElement("li");
  running.dataset.status = "running";
  const done = document.createElement("li");
  done.dataset.status = "done";
  queueItems.append(running, done);
  await domTurn();
  assert.equal(count.textContent, "2");
  assert.equal(badge("dub-queue").textContent, "1", "pill counts active items while the tab counts all items");

  dock.setDubTab("live");
  assertDubTab("live");
  assert.equal(count.textContent, "2");
  done.remove();
  await domTurn();
  assert.equal(count.textContent, "1");
  queueItems.replaceChildren();
  await domTurn();
  assert.equal(count.textContent, "");
});

test("pinning keeps the dub panel open on outside clicks and Escape until unpinned", async (t) => {
  const { init, find, pill, pin, assertState, assertPinState, pressEscape, pointerClick } = createFixture(t);
  init();
  pill("dub-queue").click();
  const pinButton = pin("dub-queue");
  pinButton.click();
  assertPinState("dub-queue", true);

  const outside = find("#btn-new");
  pointerClick(outside);
  await domTurn();
  assertState("dub-queue");
  assertPinState("dub-queue", true);
  pressEscape(pinButton);
  await domTurn();
  assertState("dub-queue");
  assertPinState("dub-queue", true);

  pinButton.click();
  assertPinState("dub-queue", false);
  assertState("dub-queue");
  pointerClick(outside);
  assertState(null);
});

test("the dub close button and pill each close a pinned panel and clear its pin", (t) => {
  const { init, find, panel, pill, pin, assertState, assertPinState } = createFixture(t);
  init();
  const trigger = pill("dub-queue");
  const close = find(".dock-panel-close", panel("dub-queue"));
  for (const control of [close, trigger]) {
    trigger.click();
    assertState("dub-queue");
    assertPinState("dub-queue", false);
    pin("dub-queue").click();
    assertPinState("dub-queue", true);

    control.click();
    assertState(null);
    assertPinState("dub-queue", false);
  }
});

test("switching from a pinned dub panel clears its pin and leaves the new panel dismissible", (t) => {
  const { init, find, pill, pin, assertState, assertPinState, pointerClick } = createFixture(t);
  init();
  pill("dub-queue").click();
  pin("dub-queue").click();
  assertPinState("dub-queue", true);

  pill("saved-groups-panel").click();
  assertState("saved-groups-panel");
  assertPinState("dub-queue", false);
  assertPinState("saved-groups-panel", false);
  pointerClick(find("#btn-new"));
  assertState(null);
});

test("the saved-groups count is automatically mirrored and cleared", async (t) => {
  const { init, find, panel, badge } = createFixture(t);
  init();
  const source = find("#saved-groups-badge", panel("saved-groups-panel"));
  const mirrored = badge("saved-groups-panel");
  source.textContent = "5";
  await domTurn();
  assert.equal(mirrored.textContent, "5");
  source.firstChild.data = "6";
  await domTurn();
  assert.equal(mirrored.textContent, "6");
  source.textContent = "";
  await domTurn();
  assert.equal(mirrored.textContent, "");
});

test("the queue count and busy state track running status and clear with the queue", async (t) => {
  const { document, init, find, panel, pill, badge } = createFixture(t);
  init();
  const queueItems = find("#queue-items", panel("dub-queue"));
  const trigger = pill("dub-queue");
  const count = badge("dub-queue");
  const item = document.createElement("li");
  item.dataset.status = "running";
  queueItems.append(item);
  await domTurn();
  assert.equal(count.textContent, "1");
  assert.ok(trigger.classList.contains("is-busy"));

  item.dataset.status = "done";
  await domTurn();
  assert.equal(count.textContent, "1");
  assert.equal(trigger.classList.contains("is-busy"), false);

  item.dataset.status = "running";
  await domTurn();
  assert.ok(trigger.classList.contains("is-busy"));
  queueItems.replaceChildren();
  await domTurn();
  assert.equal(count.textContent, "");
  assert.equal(trigger.classList.contains("is-busy"), false);
});

test("media availability and playback update the dub pill, empty state, and top-bar pause control", async (t) => {
  const { document, root, init, find, panel, pill, badge, assertState } = createFixture(t);
  init();
  const dub = panel("dub-queue");
  const trigger = pill("dub-queue");
  const status = badge("dub-queue");
  const zone = find("#media-zone", dub);
  const empty = find("#media-empty-state", dub);
  const meta = find("#dock-media-meta", dub);
  const pause = find("#btn-dock-media-pause", root);
  const queueItems = find("#queue-items", dub);
  const queueCount = find("#dub-tab-queue-count", dub);

  function assertEmptyMedia() {
    assert.equal(zone.classList.contains("hidden"), true);
    assert.equal(empty.hidden, false);
    assert.equal(empty.classList.contains("hidden"), false);
    assert.equal(trigger.classList.contains("has-media"), false);
    assert.equal(trigger.classList.contains("is-busy"), false);
    assert.equal(status.textContent, "");
    assert.equal(meta.textContent, "");
    assert.equal(pause.hidden, true);
    assert.equal(queueCount.textContent, "");
  }

  assertEmptyMedia();
  zone.classList.remove("hidden");
  Object.assign(zone.dataset, { mediaAvailable: "true", mediaState: "ready", mediaStatusText: "就绪" });
  await domTurn();
  assert.equal(empty.classList.contains("hidden"), true);
  assert.equal(trigger.classList.contains("has-media"), true);
  assert.equal(trigger.classList.contains("is-busy"), false);
  assert.equal(status.textContent, "");
  assert.equal(meta.textContent, "就绪");
  assert.equal(pause.hidden, true);

  Object.assign(zone.dataset, {
    mediaState: "interpreting",
    mediaActive: "true",
    mediaPlayback: "true",
    mediaPaused: "false",
    mediaStatusText: "同传中",
  });
  await domTurn();
  assert.equal(status.textContent, "同传中");
  assert.equal(meta.textContent, "同传中");
  assert.equal(trigger.classList.contains("is-busy"), true);
  assertState(null);
  assert.equal(pause.hidden, false);
  assert.equal(pause.classList.contains("hidden"), false);
  assert.equal(find("use", pause).getAttribute("href"), "#i-pause");
  assert.equal(pause.getAttribute("aria-label"), "暂停同传播放");

  trigger.click();
  await domTurn();
  assertState("dub-queue");
  assert.equal(pause.hidden, true);
  trigger.click();
  await domTurn();
  assertState(null);
  assert.equal(pause.hidden, false);

  zone.dataset.mediaPaused = "true";
  await domTurn();
  assert.equal(pause.hidden, false);
  assert.equal(find("use", pause).getAttribute("href"), "#i-play");
  assert.equal(pause.getAttribute("aria-label"), "继续同传播放");

  const queued = document.createElement("li");
  queued.dataset.status = "queued";
  queueItems.append(queued);
  await domTurn();
  assert.equal(queueCount.textContent, "1");
  assert.equal(status.textContent, "同传中");

  zone.classList.add("hidden");
  await domTurn();
  assert.equal(empty.classList.contains("hidden"), false);
  assert.equal(status.textContent, "1", "the pill falls back to the queue when media disappears");
  assert.equal(pause.hidden, true);
  queueItems.replaceChildren();
  await domTurn();
  assertEmptyMedia();
});

test("the closed dock's pill shows article activity across session switches", async (t) => {
  const { document, init, badge, pill, assertState } = createFixture(t);
  const previousDocument = globalThis.document;
  globalThis.document = document;
  t.after(() => {
    if (previousDocument === undefined) delete globalThis.document;
    else globalThis.document = previousDocument;
    resetSessionStoreForTest();
  });
  const owner = resetSessionStoreForTest();
  owner.id = "article-owner";
  const other = createSessionSlot({ id: "other-session" }, { activate: false });
  init();
  const status = badge("dub-queue");
  const trigger = pill("dub-queue");

  state.videoArticle = { sessionId: owner.id, status: "running", stage: "write", label: "撰写文档" };
  renderMediaChrome();
  await domTurn();
  assertState(null);
  assert.equal(status.textContent, "图文生成中");
  assert.ok(trigger.classList.contains("is-busy"));

  activateSessionSlot(other.slotId);
  renderMediaChrome();
  await domTurn();
  assert.equal(status.textContent, "图文生成中", "background generation stays visible in the toolbar");
  assert.ok(trigger.classList.contains("is-busy"));

  activateSessionSlot(owner.slotId);
  state.videoArticle = { ...state.videoArticle, status: "error", detail: "生成失败" };
  renderMediaChrome();
  await domTurn();
  assertState(null);
  assert.equal(status.textContent, "图文失败");
  assert.ok(trigger.classList.contains("has-error"));
  assert.equal(trigger.classList.contains("is-busy"), false);

  activateSessionSlot(other.slotId);
  renderMediaChrome();
  await domTurn();
  assert.equal(status.textContent, "");
  assert.equal(trigger.classList.contains("has-error"), false);
});

test("window mail keeps the ID in the panel, treats the summary as text, and mirrors the log count", async (t) => {
  const { document, init, find, panel, pill, badge } = createFixture(t);
  init();
  const mail = panel("window-mail");
  const summary = find("summary", mail);
  const meta = find("#dock-window-mail-meta", mail);
  const count = badge("window-mail");
  const payload = "<img src=x onerror=alert(1)>";
  summary.textContent = `窗口协作 · 本窗口 591197770 ${payload}`;
  await domTurn();
  assert.equal(meta.textContent, "本窗口 #591197770");
  assert.doesNotMatch(pill("window-mail").textContent, /591197770/);
  assert.equal(document.querySelector('img[src="x"][onerror]'), null);
  assert.equal(count.textContent, "");

  const log = find("#window-mail-log", mail);
  log.append(document.createElement("li"), document.createElement("li"));
  await domTurn();
  assert.equal(count.textContent, "2");
  log.replaceChildren();
  await domTurn();
  assert.equal(count.textContent, "");
});

test("dispose removes pill, close, Escape, outside, and native toggle handlers and badge observers", async (t) => {
  const { window, document, init, dispose, find, panel, pill, badge, assertState, pressEscape, pointerClick } = createFixture(t);
  init();
  pill("saved-groups-panel").click();
  const groups = panel("saved-groups-panel");
  const source = find("#saved-groups-badge", groups);
  source.textContent = "5";
  await domTurn();
  assertState("saved-groups-panel");
  assert.equal(badge("saved-groups-panel").textContent, "5");

  dispose();
  pill("window-mail").click();
  assertState("saved-groups-panel");
  find(".dock-panel-close", groups).click();
  assertState("saved-groups-panel");
  pressEscape(find("#sg-search", groups));
  assertState("saved-groups-panel");
  pointerClick(find("#btn-new"));
  assertState("saved-groups-panel");

  source.textContent = "9";
  const running = document.createElement("li");
  running.dataset.status = "running";
  find("#queue-items").append(running);
  find("#window-mail-log").append(document.createElement("li"));
  await domTurn();
  assert.equal(badge("saved-groups-panel").textContent, "5");
  assert.equal(badge("dub-queue").textContent, "");
  assert.equal(badge("window-mail").textContent, "");

  const queue = panel("dub-queue");
  queue.open = true;
  queue.dispatchEvent(new window.Event("toggle"));
  await domTurn();
  assert.equal(queue.open, true, "the external details write takes effect");
  assert.equal(groups.open, true, "the disposed dock leaves the other panel open");
  assert.equal(pill("dub-queue").getAttribute("aria-expanded"), "false");
});

test("dispose stops pin and dub tab clicks and leaves media state unchanged on DOM mutations", async (t) => {
  const { init, dispose, find, panel, pill, pin, badge, assertPinState, assertDubTab } = createFixture(t);
  init();
  const dub = panel("dub-queue");
  const trigger = pill("dub-queue");
  const zone = find("#media-zone", dub);
  const empty = find("#media-empty-state", dub);
  const meta = find("#dock-media-meta", dub);
  const status = badge("dub-queue");
  trigger.click();
  zone.classList.remove("hidden");
  Object.assign(zone.dataset, { mediaAvailable: "true", mediaState: "ready", mediaStatusText: "就绪" });
  await domTurn();
  assert.equal(meta.textContent, "就绪");
  assertPinState("dub-queue", false);
  assertDubTab("live");

  dispose();
  pin("dub-queue").click();
  find("#btn-dub-tab-queue", dub).click();
  Object.assign(zone.dataset, { mediaState: "interpreting", mediaActive: "true", mediaStatusText: "同传中" });
  await domTurn();
  assertPinState("dub-queue", false);
  assertDubTab("live");
  assert.equal(meta.textContent, "就绪");
  assert.equal(status.textContent, "");
  assert.equal(trigger.classList.contains("is-busy"), false);

  zone.classList.add("hidden");
  await domTurn();
  assert.equal(empty.classList.contains("hidden"), true);
  assert.equal(trigger.classList.contains("has-media"), true);
  assert.equal(meta.textContent, "就绪");
});

test("unchanged pause controls and repeated status text are not rewritten", async (t) => {
  const { document, root, init, find, panel } = createFixture(t);
  init();
  const dub = panel("dub-queue");
  const zone = find("#media-zone", dub);
  const pause = find("#btn-dock-media-pause", root);
  const icon = find("use", pause);
  let ariaWrites = 0;
  let hrefWrites = 0;
  const pauseSet = pause.setAttribute.bind(pause);
  const iconSet = icon.setAttribute.bind(icon);
  pause.setAttribute = (name, value) => {
    if (name === "aria-label" || name === "title") ariaWrites += 1;
    return pauseSet(name, value);
  };
  icon.setAttribute = (name, value) => {
    if (name === "href") hrefWrites += 1;
    return iconSet(name, value);
  };
  zone.classList.remove("hidden");
  Object.assign(zone.dataset, {
    mediaAvailable: "true", mediaState: "playing", mediaActive: "true",
    mediaPlayback: "true", mediaPaused: "false", mediaStatusText: "播放中",
  });
  await domTurn();
  const ariaAfterFirst = ariaWrites;
  const hrefAfterFirst = hrefWrites;
  zone.dataset.mediaStatusText = "仍在播放";
  await domTurn();
  assert.equal(ariaWrites, ariaAfterFirst, "identical pause label is not rewritten");
  assert.equal(hrefWrites, hrefAfterFirst, "identical pause icon is not rewritten");
  assert.equal(pause.getAttribute("aria-label"), "暂停同传播放");
  assert.equal(icon.getAttribute("href"), "#i-pause");
});

test("hidden queue pane does not poll while the live dub tab is showing", async (t) => {
  const { window, document, init, panel } = createFixture(t);
  const previousDocument = globalThis.document;
  const previousChrome = globalThis.chrome;
  const calls = [];
  globalThis.document = document;
  Object.defineProperty(document, "visibilityState", { configurable: true, get: () => "visible" });
  globalThis.chrome = {
    runtime: {
      sendMessage: async (msg) => {
        calls.push(msg);
        return { ok: true, jobs: [] };
      },
    },
  };
  try {
    const { bindDubQueue } = await import("../sidepanel/dub-queue-ui.js");
    init();
    bindDubQueue(async () => {});
    const dub = panel("dub-queue");
    assert.equal(document.getElementById("dub-pane-queue").hidden, true);
    dub.open = true;
    dub.dispatchEvent(new window.Event("toggle"));
    await new Promise((resolve) => setTimeout(resolve, 2200));
    assert.equal(calls.filter((msg) => msg.op === "queueList").length, 0, "live tab does not poll");
    document.getElementById("btn-dub-tab-queue").click();
    await new Promise((resolve) => setTimeout(resolve, 50));
    assert.ok(calls.some((msg) => msg.op === "queueList"), "showing the queue pane refreshes");
    dub.open = false;
    dub.dispatchEvent(new window.Event("toggle"));
  } finally {
    globalThis.document = previousDocument;
    globalThis.chrome = previousChrome;
  }
});
