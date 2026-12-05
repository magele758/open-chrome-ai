import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { setImmediate as nextTurn, setTimeout as delay } from "node:timers/promises";
import { JSDOM } from "jsdom";

const html = readFileSync(new URL("../sidepanel/index.html", import.meta.url), "utf8");
const profile = "Default";
const panelWindowId = 1;
const firstClosed = "native:g-closed-1";
const secondClosed = "native:g-closed-2";
const initiallyOpen = "native:g-open";
const closedSearch = "PageLens · MX";

async function until(predicate, reason, status) {
  const deadline = Date.now() + 2500;
  while (!predicate()) {
    if (Date.now() >= deadline) {
      assert.fail(status ? `${reason}. Panel status: ${status.textContent}` : reason);
    }
    await delay(10);
  }
}

async function createFixture(t, { dropDialogClose = false } = {}) {
  const { window } = new JSDOM(html, { url: "https://extension.invalid/sidepanel/index.html" });
  const { document, Event } = window;
  Object.assign(globalThis, { window, document, HTMLElement: window.HTMLElement, Event, CustomEvent: window.CustomEvent });
  t.after(() => window.close());

  function find(selector, root = document) {
    const element = root.querySelector(selector);
    assert.ok(element, `Missing ${selector}`);
    return element;
  }
  const $ = (id) => find(`#${id}`);
  const dialog = $("sg-dialog");
  let closeEvents = 0;
  dialog.addEventListener("close", () => { closeEvents += 1; });
  dialog.showModal = () => { dialog.open = true; };
  dialog.close = (value = "") => {
    dialog.returnValue = value;
    dialog.open = false;
    dialog.dispatchEvent(new Event("close"));
  };
  // jsdom lacks method=dialog submission. Model the Chrome default action,
  // including the case where it closes the dialog without a close event.
  $("sg-dialog-form").addEventListener("submit", (event) => {
    event.preventDefault();
    const value = event.submitter?.value || "";
    if (dropDialogClose) {
      dialog.returnValue = value;
      dialog.open = false;
    } else {
      dialog.close(value);
    }
  });

  const memory = {};
  const storage = {
    get: async (key) => ({ [key]: structuredClone(memory[key]) }),
    set: async (values) => Object.assign(memory, structuredClone(values)),
  };
  const nativeStore = new Map();
  function saveNative(guid, title, color, urls) {
    const tabs = urls.map((url, index) => ({ guid: `${guid}-tab-${index}`, url, title: url }));
    const record = { guid, title, color, tabCount: tabs.length, tabs };
    nativeStore.set(guid, record);
    return record;
  }
  saveNative("g-open", "Open Group", "blue", ["https://open.example/1"]);
  saveNative("g-closed-1", "PageLens · MX 111", "green", ["https://mx.example/1", "https://mx.example/1b"]);
  saveNative("g-closed-2", "PageLens · MX 222", "green", ["https://mx.example/2"]);

  const events = [];
  const groups = new Map();
  const tabs = new Map();
  const guidByGroupId = new Map();
  let nextTabId = 20;
  let nextGroupId = 30;
  let axTrusted = true;
  let listError = "";
  let openSnapshotError = false;

  function createTab({ url, windowId = panelWindowId, active = false }) {
    if (active) {
      for (const tab of tabs.values()) {
        if (tab.windowId === windowId) tab.active = false;
      }
    }
    const dataTitle = url.startsWith("data:") && decodeURIComponent(url).match(/<title>(.*?)<\/title>/i)?.[1];
    const tab = { id: nextTabId++, url, title: dataTitle || url, windowId, groupId: -1, active };
    tabs.set(tab.id, tab);
    return tab;
  }

  // Open the original saved group in Chrome. This is also the user's manual
  // action in the Helper-disabled case, so it does not log a native request.
  function openInChrome(guid, windowId = panelWindowId) {
    const saved = nativeStore.get(guid);
    assert.ok(saved, `Missing saved GUID ${guid}`);
    const group = { id: nextGroupId++, windowId, title: saved.title, color: saved.color, collapsed: true };
    groups.set(group.id, group);
    guidByGroupId.set(group.id, guid);
    const tabIds = saved.tabs.map(({ url }) => {
      const tab = createTab({ url, windowId });
      tab.groupId = group.id;
      return tab.id;
    });
    Object.assign(saved, { sessionWindowId: windowId, sessionTabIds: tabIds, sessionUpdatedAt: Date.now() });
    return { group, tabIds };
  }
  openInChrome("g-open");

  const api = {
    permissions: { contains: async () => true, request: async () => true },
    storage: { local: storage },
    windows: { update: async () => ({}) },
    tabs: {
      get: async (id) => ({ ...tabs.get(id) }),
      query: async ({ windowId, groupId } = {}) => [...tabs.values()]
        .filter((tab) => (windowId == null || tab.windowId === windowId) && (groupId == null || tab.groupId === groupId))
        .map((tab) => ({ ...tab })),
      create: async (options) => ({ ...createTab(options) }),
      update: async (id, patch) => {
        const tab = tabs.get(id);
        if (patch.active) {
          for (const other of tabs.values()) {
            if (other.windowId === tab.windowId) other.active = false;
          }
        }
        return { ...Object.assign(tab, patch) };
      },
      ungroup: async (tabIds) => {
        const ids = [].concat(tabIds);
        events.push({ action: "ungroup", ids });
        for (const id of ids) {
          const tab = tabs.get(id);
          const groupId = tab.groupId;
          tab.groupId = -1;
          if (groupId >= 0 && ![...tabs.values()].some((other) => other.groupId === groupId)) {
            groups.delete(groupId);
            nativeStore.delete(guidByGroupId.get(groupId));
            guidByGroupId.delete(groupId);
          }
        }
      },
      remove: async (tabIds) => {
        const ids = [].concat(tabIds);
        events.push({ action: "remove", ids });
        for (const id of ids) {
          const groupId = tabs.get(id)?.groupId;
          tabs.delete(id);
          // Closing a group leaves its saved record intact in Chrome.
          if (groupId >= 0 && ![...tabs.values()].some((tab) => tab.groupId === groupId)) groups.delete(groupId);
        }
      },
    },
    tabGroups: {
      get: async (id) => ({ ...groups.get(id) }),
      query: async ({ windowId } = {}) => {
        if (openSnapshotError) throw new Error("无法读取已打开的标签组");
        return [...groups.values()].filter((group) => windowId == null || group.windowId === windowId)
          .map((group) => ({ ...group }));
      },
      update: async (id, patch) => {
        const group = Object.assign(groups.get(id), patch);
        const saved = nativeStore.get(guidByGroupId.get(id));
        if (saved && patch.title !== undefined) saved.title = patch.title;
        return { ...group };
      },
    },
  };
  globalThis.chrome = api;

  const nativeCall = async (request) => {
    const event = { ...request };
    events.push(event);
    switch (request.action) {
      case "list":
        if (listError) throw new Error(listError);
        event.guids = [...nativeStore.keys()];
        return { ok: true, supportsBoundOpen: true, profile, groups: structuredClone([...nativeStore.values()]) };
      case "open": {
        const markerTab = [...tabs.values()].find((tab) => tab.title === request.windowMarker && tab.url.startsWith("data:"));
        event.markerWindowId = markerTab?.windowId;
        if (!axTrusted) {
          event.code = "ACCESSIBILITY_REQUIRED";
          return { ok: false, code: event.code, error: "未授权辅助功能" };
        }
        if (!markerTab || request.profile !== profile) return { ok: false, code: "TARGET_REQUIRED" };
        const { group, tabIds } = openInChrome(request.guid, markerTab.windowId);
        Object.assign(event, { groupId: group.id, tabIds });
        return { ok: true, guid: request.guid, profile: request.profile, windowMarker: request.windowMarker };
      }
      case "ax_status":
        return { ok: true, trusted: axTrusted };
      case "request_accessibility":
        return { ok: true, trusted: axTrusted, openedSettings: true };
      case "reveal_helper":
        return { ok: true, helperAppPath: "/Users/test/.pagelens/PageLens Helper.app" };
      case "diagnose":
        return { ok: true, trusted: axTrusted, standardWindowTitle: "Chrome", tabGroupsButtons: [{ texts: ["标签页分组"] }] };
      default:
        throw new Error(`Unexpected native action ${request.action}`);
    }
  };

  const { saveTabGroupRecord, listSavedTabGroups } = await import("../lib/saved-tab-groups.js");
  const { record } = await saveTabGroupRecord(
    { title: "插件库收藏", color: "purple", tabs: [{ url: "https://pl.example/a", title: "A" }] },
    { storage, now: () => 1000 },
  );
  const libraryKey = `pl:${record.id}`;
  const { bindSavedGroupsPanel } = await import("../sidepanel/saved-groups-ui.js");
  const ctrl = bindSavedGroupsPanel({ api, storage, nativeCall, getWindowId: () => panelWindowId });
  await ctrl.refresh();

  const rowSelector = (key) => `#sg-list .sg-item[data-sg-key="${key}"]`;
  const row = (key) => find(rowSelector(key));
  const buttons = (key) => [...row(key).querySelectorAll(".sg-ops button")];
  function clickAction(key, label) {
    const button = buttons(key).find((candidate) => candidate.textContent.trim() === label);
    assert.ok(button, `${key} has a ${label} button`);
    assert.equal(button.disabled, false, `${key} ${label} is enabled`);
    button.click();
  }
  const check = (key) => find(".sg-check", row(key));
  const visibleKeys = () => [...document.querySelectorAll("#sg-list .sg-item")].map((item) => item.dataset.sgKey).sort();
  function filter(mode) {
    const button = find(`button[data-sg-filter="${mode}"]`);
    button.click();
    assert.equal(button.getAttribute("aria-pressed"), "true");
    assert.equal(document.querySelectorAll('button[data-sg-filter][aria-pressed="true"]').length, 1);
  }
  function search(query) {
    const input = $("sg-search");
    input.value = query;
    input.dispatchEvent(new Event("input", { bubbles: true }));
  }
  function confirmDelete() {
    assert.equal(dialog.open, true, "deletion requires confirmation");
    assert.equal($("sg-dialog-accept").textContent, "永久删除");
    $("sg-dialog-accept").click();
  }

  return {
    $, dialog, status: $("sg-status"), batchDelete: $("btn-sg-batch-delete"), selectAll: $("sg-select-all"),
    row, buttons, clickAction, check, visibleKeys, filter, search, confirmDelete,
    refresh: ctrl.refresh, events, nativeStore, groups, tabs, libraryKey, saveNative, openInChrome,
    listLibrary: () => listSavedTabGroups({ storage }),
    closeEvents: () => closeEvents,
    setAxTrusted(value) { axTrusted = value; },
    setListError(value) { listError = value; },
    failOpenSnapshot() { openSnapshotError = true; },
  };
}

function assertBoundOpen(event, guid) {
  assert.equal(event?.action, "open", `expected a Helper open for ${guid}`);
  assert.equal(event.guid, guid);
  assert.equal(event.profile, profile);
  assert.match(event.windowMarker, /^PageLens-[0-9a-f-]+$/);
  assert.equal(event.markerWindowId, panelWindowId, "the marker was a live tab in the panel's Chrome window");
}

function assertGroupDeletion(events, tabIds, guid) {
  // Ignore Chrome API calls for unrelated tabs, including marker cleanup.
  const tabOps = events.filter(({ ids }) => ids?.some((id) => tabIds.includes(id)));
  assert.deepEqual(tabOps, [{ action: "ungroup", ids: tabIds }, { action: "remove", ids: tabIds }]);
  const readBack = events.slice(events.indexOf(tabOps[1]) + 1).find((event) =>
    event.action === "list" && event.profile === profile && event.guids && !event.guids.includes(guid));
  assert.ok(readBack, `re-read the selected profile after closing the tabs and confirmed ${guid} is absent`);
}

test("closed native groups are actionable, and all four filters show the right rows", async (t) => {
  const ui = await createFixture(t);
  assert.equal(ui.$("sg-use-helper").checked, true);
  assert.equal(ui.$("sg-ax-banner").classList.contains("hidden"), true);
  assert.equal(ui.$("saved-groups-badge").textContent, "4");
  for (const [key, firstAction] of [
    [firstClosed, "打开"],
    [secondClosed, "打开"],
    [initiallyOpen, "定位"],
    [ui.libraryKey, "打开"],
  ]) {
    assert.equal(ui.check(key).disabled, false, key);
    assert.deepEqual(ui.buttons(key).map((button) => [button.textContent.trim(), button.disabled]), [
      [firstAction, false], ["改名", false], ["删", false],
    ], key);
  }
  for (const [mode, keys] of [
    ["closed", [firstClosed, secondClosed]],
    ["open", [initiallyOpen]],
    ["pagelens", [ui.libraryKey]],
    ["all", [firstClosed, secondClosed, initiallyOpen, ui.libraryKey]],
  ]) {
    ui.filter(mode);
    assert.deepEqual(ui.visibleKeys(), keys.sort(), mode);
  }
});

test("search selection and the batch delete button always share the same count", async (t) => {
  const ui = await createFixture(t);
  const { $, selectAll, batchDelete } = ui;
  ui.search(closedSearch);
  assert.deepEqual(ui.visibleKeys(), [firstClosed, secondClosed]);
  assert.equal(selectAll.disabled, false);

  function assertSelected(count) {
    assert.equal($("sg-selected-count").textContent, `显示 2 / 共 4 · 已选 ${count}`);
    assert.equal(batchDelete.classList.contains("hidden"), false);
    assert.equal(batchDelete.disabled, false);
    assert.equal(batchDelete.textContent, `删除已选 (${count})`);
  }

  ui.check(firstClosed).click();
  assert.equal(ui.check(firstClosed).checked, true);
  assert.equal(ui.check(secondClosed).checked, false);
  assert.equal(selectAll.indeterminate, true);
  assertSelected(1);
  await ui.refresh();
  assert.equal(ui.check(firstClosed).checked, true, "the visible selection survives refresh");
  assertSelected(1);

  selectAll.click();
  assert.equal(selectAll.checked, true);
  assert.equal(selectAll.indeterminate, false);
  assert.equal(ui.check(firstClosed).checked, true);
  assert.equal(ui.check(secondClosed).checked, true);
  assertSelected(2);

  selectAll.click();
  assert.equal(selectAll.checked, false);
  assert.equal(ui.check(firstClosed).checked, false);
  assert.equal(ui.check(secondClosed).checked, false);
  assert.equal($("sg-selected-count").textContent, "显示 2 / 共 4");
  assert.equal(batchDelete.classList.contains("hidden"), true);
  assert.equal(batchDelete.disabled, true);
});

test("batch delete opens, ungroups, closes and verifies each selected native GUID in order", async (t) => {
  const ui = await createFixture(t);
  ui.search(closedSearch);
  ui.selectAll.click();
  assert.equal(ui.batchDelete.textContent, "删除已选 (2)");
  const start = ui.events.length;
  ui.batchDelete.click();
  assert.equal(ui.dialog.open, true);
  assert.match(ui.$("sg-dialog-message").textContent, /选中的 2 个标签组/);
  assert.deepEqual(ui.events.slice(start), [], "no Chrome operation before confirmation");
  ui.confirmDelete();
  await until(() => ui.status.textContent === "已永久删除 2 个标签组", "batch deletion did not finish", ui.status);

  const events = ui.events.slice(start);
  const opens = events.filter((event) => event.action === "open");
  assert.deepEqual(opens.map(({ guid }) => guid).sort(), ["g-closed-1", "g-closed-2"]);
  for (const [index, event] of opens.entries()) {
    assertBoundOpen(event, event.guid);
    assert.equal(event.tabIds.length, event.guid === "g-closed-1" ? 2 : 1);
    const nextOpen = opens[index + 1];
    const groupEvents = events.slice(events.indexOf(event) + 1, nextOpen ? events.indexOf(nextOpen) : events.length);
    assertGroupDeletion(groupEvents, event.tabIds, event.guid);
    assert.ok(event.tabIds.every((id) => !ui.tabs.has(id)));
    assert.equal(ui.groups.has(event.groupId), false);
  }
  assert.deepEqual([...ui.nativeStore.keys()], ["g-open"]);
  assert.deepEqual(ui.visibleKeys(), []);
  assert.equal(ui.$("saved-groups-badge").textContent, "2");
  assert.equal(ui.$("sg-selected-count").textContent, "共 2 个");
  assert.equal(ui.selectAll.checked, false);
  assert.equal(ui.batchDelete.classList.contains("hidden"), true);
  ui.search("");
  assert.deepEqual(ui.visibleKeys(), [initiallyOpen, ui.libraryKey]);
  assert.equal(ui.check(initiallyOpen).checked, false);
  assert.equal(ui.check(ui.libraryKey).checked, false);
});

test("the open action restores a closed native group and activates its tab", async (t) => {
  const ui = await createFixture(t);
  ui.clickAction(firstClosed, "打开");
  await until(() => ui.buttons(firstClosed)[0]?.textContent === "定位", "the restored group never became locatable", ui.status);
  const opens = ui.events.filter((event) => event.action === "open");
  assert.equal(opens.length, 1);
  assertBoundOpen(opens[0], "g-closed-1");
  const activeTab = opens[0].tabIds.map((id) => ui.tabs.get(id)).find((tab) => tab.active);
  assert.equal(activeTab?.groupId, opens[0].groupId);
  assert.equal(ui.nativeStore.has("g-closed-1"), true);
});

test("the rename action opens a closed native group and saves its new title", async (t) => {
  const ui = await createFixture(t);
  const title = "已重新命名的 MX 收藏";
  ui.clickAction(secondClosed, "改名");
  assert.equal(ui.dialog.open, true);
  assert.equal(ui.$("sg-dialog-name").value, "PageLens · MX 222");
  ui.$("sg-dialog-name").value = title;
  ui.$("sg-dialog-accept").click();
  await until(() => ui.row(secondClosed).querySelector(".sg-title").textContent === title, "the renamed row was not refreshed", ui.status);

  const opens = ui.events.filter((event) => event.action === "open");
  assert.equal(opens.length, 1);
  assertBoundOpen(opens[0], "g-closed-2");
  assert.equal(ui.groups.get(opens[0].groupId)?.title, title);
  assert.equal(ui.nativeStore.get("g-closed-2")?.title, title);
});

test("an accessibility denial exposes recovery controls and a recheck confirms authorization", async (t) => {
  const ui = await createFixture(t);
  const banner = ui.$("sg-ax-banner");
  assert.equal(banner.classList.contains("hidden"), true);
  ui.setAxTrusted(false);
  ui.clickAction(firstClosed, "删");
  ui.confirmDelete();
  const manual = ui.$("btn-sg-manual-refresh");
  await until(() => !banner.classList.contains("hidden") && manual.textContent === "我已打开，核对并继续",
    "denied Helper open did not display manual recovery", ui.status);
  const denied = ui.events.find((event) => event.action === "open");
  assertBoundOpen(denied, "g-closed-1");
  assert.equal(denied.code, "ACCESSIBILITY_REQUIRED");
  assert.equal(banner.classList.contains("sg-helper-error"), true);
  assert.match(ui.$("sg-manual-target").textContent, /Chrome.*PageLens · MX 111/);
  assert.equal(ui.nativeStore.has("g-closed-1"), true);
  assert.equal(ui.events.some((event) => event.action === "ungroup"), false);
  for (const [id, label] of [
    ["btn-sg-ax-open", "打开辅助功能设置"],
    ["btn-sg-ax-reveal", "定位 Helper"],
    ["btn-sg-ax-recheck", "重新检测"],
  ]) {
    const button = ui.$(id);
    assert.equal(button.textContent.trim(), label);
    assert.equal(button.classList.contains("hidden"), false, label);
    assert.equal(button.disabled, false, label);
  }

  ui.$("btn-sg-ax-reveal").click();
  await nextTurn();
  assert.equal(ui.events.filter((event) => event.action === "reveal_helper").length, 1);

  ui.$("btn-sg-ax-open").click();
  await nextTurn();
  assert.equal(ui.events.filter((event) => event.action === "request_accessibility").length, 1);
  // The user grants permission in System Settings after the Helper opens it.
  ui.setAxTrusted(true);
  const start = ui.events.length;
  ui.$("btn-sg-ax-recheck").click();
  await until(() => /已获得.*辅助功能权限|辅助功能.*已授权/.test(ui.status.textContent),
    "recheck did not report that the Helper is authorized", ui.status);
  assert.ok(ui.events.slice(start).some((event) => event.action === "ax_status"));
  assert.equal(banner.classList.contains("sg-helper-error"), false);
});

test("the 助手 button opens the normally hidden banner and runs diagnostics", async (t) => {
  const ui = await createFixture(t);
  const banner = ui.$("sg-ax-banner");
  const button = ui.$("btn-sg-ax-diagnose");
  assert.equal(banner.classList.contains("hidden"), true);
  assert.equal(button.textContent.trim(), "助手");
  button.click();
  await nextTurn();
  assert.equal(banner.classList.contains("hidden"), false);
  assert.equal(ui.events.filter((event) => event.action === "diagnose").length, 1);
  assert.equal(banner.classList.contains("sg-helper-error"), false);
});

test("disabling the Helper allows deletion after opening the original group manually", async (t) => {
  const ui = await createFixture(t);
  // Open the banner through the real toolbar control before changing the switch.
  ui.$("btn-sg-ax-diagnose").click();
  await nextTurn();
  const helperSwitch = ui.$("sg-use-helper");
  helperSwitch.click();
  assert.equal(helperSwitch.checked, false);

  const start = ui.events.length;
  ui.clickAction(firstClosed, "删");
  const continueButton = ui.$("btn-sg-manual-refresh");
  assert.equal(ui.$("sg-ax-banner").classList.contains("hidden"), false);
  assert.equal(continueButton.textContent, "我已打开，核对并继续");
  assert.equal(continueButton.disabled, false);
  assert.match(ui.$("sg-manual-target").textContent, /PageLens · MX 111/);
  assert.equal(ui.nativeStore.has("g-closed-1"), true);

  const { tabIds } = ui.openInChrome("g-closed-1");
  continueButton.click();
  await until(() => ui.dialog.open || ui.status.textContent === "已永久删除 1 个标签组",
    "manual continuation did not resume deletion", ui.status);
  if (ui.dialog.open) ui.confirmDelete();
  await until(() => ui.status.textContent === "已永久删除 1 个标签组", "manual deletion did not finish");
  const events = ui.events.slice(start);
  assert.equal(events.some((event) => event.action === "open"), false, "manual mode never asks the Helper to open");
  assertGroupDeletion(events, tabIds, "g-closed-1");
  assert.equal(ui.nativeStore.has("g-closed-1"), false);
  assert.ok(tabIds.every((id) => !ui.tabs.has(id)));
  assert.equal(ui.visibleKeys().includes(firstClosed), false);
  assert.equal(ui.$("saved-groups-badge").textContent, "3");
});

test("cross-window deletion names the other Chrome window and cancellation leaves it intact", async (t) => {
  const ui = await createFixture(t);
  ui.saveNative("g-remote", "远处的组", "cyan", ["https://remote.example/"]);
  const { tabIds } = ui.openInChrome("g-remote", 2);
  await ui.refresh();
  const start = ui.events.length;
  ui.clickAction("native:g-remote", "删");
  assert.equal(ui.dialog.open, true);
  assert.match(ui.$("sg-dialog-message").textContent, /其他 Chrome 窗口（2）/);
  ui.$("sg-dialog-cancel").click();
  await nextTurn();
  assert.equal(ui.dialog.open, false);
  assert.equal(ui.nativeStore.has("g-remote"), true);
  assert.equal(ui.tabs.get(tabIds[0])?.windowId, 2);
  assert.deepEqual(ui.events.slice(start), []);
});

test("changing a native snapshot while confirmation is open blocks deletion", async (t) => {
  const ui = await createFixture(t);
  const start = ui.events.length;
  ui.clickAction(initiallyOpen, "删");
  assert.equal(ui.dialog.open, true);
  const record = ui.nativeStore.get("g-open");
  record.tabs[0].url = "https://changed.example/";
  ui.confirmDelete();
  await until(() => ui.status.textContent.includes("发生变化"), "the changed snapshot was not rejected");
  assert.equal(ui.nativeStore.get("g-open"), record);
  assert.ok(record.sessionTabIds.every((id) => ui.tabs.has(id)));
  assert.equal(ui.events.slice(start).some((event) => ["open", "ungroup", "remove"].includes(event.action)), false);
});

test("an open-state snapshot failure reports an unknown state", async (t) => {
  const ui = await createFixture(t);
  ui.failOpenSnapshot();
  await ui.refresh();
  assert.match(ui.$("sg-load-error").textContent, /打开状态读取失败.*无法读取已打开的标签组/);
  assert.match(ui.row(firstClosed).querySelector(".sg-meta").textContent, /状态未知/);
});

test("PageLens library deletion still succeeds while native listing fails", async (t) => {
  const ui = await createFixture(t);
  ui.setListError("测试助手未安装");
  await ui.refresh();
  assert.match(ui.$("sg-load-error").textContent, /Chrome 原生组读取失败.*测试助手未安装/);
  assert.deepEqual(ui.visibleKeys(), [ui.libraryKey]);
  ui.clickAction(ui.libraryKey, "删");
  ui.confirmDelete();
  await until(() => ui.status.textContent === "已永久删除 1 个标签组", "library deletion did not finish");
  assert.deepEqual(await ui.listLibrary(), []);
  assert.deepEqual(ui.visibleKeys(), []);
  assert.match(ui.$("sg-load-error").textContent, /测试助手未安装/);
  assert.deepEqual([...ui.nativeStore.keys()], ["g-open", "g-closed-1", "g-closed-2"]);
});

test("dialog submit confirms deletion even when Chrome drops the close event", async (t) => {
  const ui = await createFixture(t, { dropDialogClose: true });
  ui.clickAction(ui.libraryKey, "删");
  ui.confirmDelete();
  await until(() => ui.status.textContent === "已永久删除 1 个标签组", "submit fallback did not complete deletion");
  assert.equal(ui.dialog.open, false);
  assert.equal(ui.dialog.returnValue, "accept");
  assert.equal(ui.closeEvents(), 0);
  assert.deepEqual(await ui.listLibrary(), []);
  assert.equal(ui.visibleKeys().includes(ui.libraryKey), false);
});
