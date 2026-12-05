/**
 * Standalone-tab focus sidebar, explicit webpage picker, conflict bar,
 * and one-click open-in-full-tab.
 * Dynamic text is assigned with textContent only.
 */

import { restrictedUrl } from "../lib/chrome.js";
import { OPEN_FULL_TAB_MSG, openOrFocusFullTab } from "../lib/panel-sender.js";
import {
  filterSessions,
  formatWhen,
  listSessions,
  pageHost,
  primaryHost,
  sessionTitle,
  sortSessionsByRecent,
} from "../lib/sessions.js";
import {
  getActiveSession,
  isSessionActive,
  isSessionBlank,
  listOpenSessions,
  subscribeSessionStore,
} from "./session-store.js";
import { applySurfaceAttributes } from "./surface-mode.js";

export const FOCUS_SIDEBAR_ID = "focus-sidebar";
export const PAGE_PICKER_BTN_ID = "btn-pick-page";
export const PAGE_PICKER_MENU_ID = "page-picker-menu";
export const OPEN_TAB_BTN_ID = "btn-open-tab";
export const CONFLICT_BAR_ID = "surface-conflict-bar";

const HISTORY_LIMIT = 60;
const NARROW_WIDTH = 960;
const REFRESH_WAIT_MS = 80;

const PHASE_LABEL = {
  waiting: "等待模型",
  thinking: "正在思考",
  writing: "正在写",
  calling: "正在生成工具调用",
  tool: "正在调用",
};

function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text != null) node.textContent = text;
  return node;
}

function setHidden(node, hidden) {
  if (!node) return;
  node.hidden = Boolean(hidden);
  node.classList.toggle("hidden", Boolean(hidden));
}

function isNarrow() {
  return (globalThis.innerWidth || 0) < NARROW_WIDTH;
}

function openSubtitle(record) {
  if (record?.busy || record?.livePhase) {
    const phase = PHASE_LABEL[record.livePhase] || (record.busy ? "运行中" : "");
    const detail = record.liveDetail ? String(record.liveDetail) : "";
    return [phase, detail].filter(Boolean).join(" · ") || "运行中";
  }
  const count = Array.isArray(record?.messages) ? record.messages.length : 0;
  return `${count} 条消息`;
}

function shouldShowOpen(slots) {
  if (slots.length > 1) return true;
  return slots.some((slot) => slot.busy || !isSessionBlank(slot));
}

function historyMeta(item) {
  const host = primaryHost(item);
  const when = formatWhen(item?.updatedAt);
  return [host, when].filter(Boolean).join(" · ");
}

function normalizeWindowId(value) {
  const id = Number(value);
  return Number.isInteger(id) && id >= 0 ? id : null;
}

export function createFocusSidebar({
  sidebar,
  backdrop,
  toggleBtn,
  newBtn,
  searchInput,
  openSection,
  openList,
  historyList,
  countEl,
  historyBtn,
  storage = globalThis.chrome?.storage,
  loadSessions = listSessions,
  onOpenSlot,
  onOpenHistorySession,
  onNewSession,
  onOpenAllHistory,
  onToggle,
} = {}) {
  let renderGen = 0;
  let refreshTimer = 0;
  let disposed = false;
  let historyById = new Map();
  let unsubscribe = () => {};

  function isOpen() {
    return Boolean(sidebar) && !sidebar.hidden;
  }

  function syncBackdrop() {
    setHidden(backdrop, !(isOpen() && isNarrow()));
  }

  function setOpen(open) {
    const next = Boolean(open);
    const unchanged = next === isOpen()
      && toggleBtn?.getAttribute("aria-expanded") === String(next);
    setHidden(sidebar, !next);
    if (toggleBtn) {
      const label = next ? "收起对话列表" : "展开对话列表";
      toggleBtn.setAttribute("aria-expanded", String(next));
      toggleBtn.setAttribute("aria-label", label);
      toggleBtn.dataset.tooltip = label;
    }
    syncBackdrop();
    try {
      applySurfaceAttributes({ mode: "tab", railOpen: next });
    } catch {
      /* surface attributes are optional while the other module is still booting */
    }
    if (!unchanged) onToggle?.(next);
  }

  function renderOpenList() {
    const slots = listOpenSessions();
    const show = shouldShowOpen(slots);
    setHidden(openSection, !show);
    if (!openList) return;
    openList.replaceChildren();
    if (!show) return;
    for (const record of slots) {
      const classes = ["focus-rail-item"];
      if (isSessionActive(record)) classes.push("is-active");
      if (record.busy) classes.push("is-running");
      if (record.hasUnread) classes.push("is-unread");
      if (record.lastError) classes.push("is-error");
      const button = el("button", classes.join(" "));
      button.type = "button";
      button.setAttribute("role", "listitem");
      button.dataset.slotId = record.slotId || "";
      if (record.id) button.dataset.sessionId = record.id;
      const title = sessionTitle(record);
      button.title = title;
      if (record.busy || record.hasUnread || record.lastError) {
        const dot = el("span", "focus-rail-dot");
        dot.setAttribute("aria-hidden", "true");
        button.append(dot);
      }
      button.append(
        el("span", "focus-rail-item-title", title),
        el("span", "focus-rail-item-meta", openSubtitle(record)),
      );
      openList.append(button);
    }
  }

  function renderHistory(list) {
    const query = searchInput?.value || "";
    const sorted = sortSessionsByRecent(Array.isArray(list) ? list : []);
    const filtered = filterSessions(sorted, query).slice(0, HISTORY_LIMIT);
    historyById = new Map(filtered.map((item) => [item.id, item]));
    const activeId = getActiveSession()?.id || "";
    if (countEl) countEl.textContent = `共 ${sorted.length} 场对话`;
    if (!historyList) return;
    historyList.replaceChildren();
    if (!filtered.length) {
      historyList.append(el("div", "focus-rail-empty", query.trim() ? "没有匹配的对话" : "还没有历史对话"));
      return;
    }
    for (const item of filtered) {
      const button = el("button", "focus-rail-item");
      button.type = "button";
      button.setAttribute("role", "listitem");
      if (item.id) button.dataset.sessionId = item.id;
      if (item.id && item.id === activeId) button.classList.add("is-active");
      const title = item.title || sessionTitle(item);
      button.title = title;
      button.append(
        el("span", "focus-rail-item-title", title),
        el("span", "focus-rail-item-meta", historyMeta(item)),
      );
      historyList.append(button);
    }
  }

  async function refresh() {
    if (disposed) return;
    const gen = ++renderGen;
    renderOpenList();
    let list = [];
    try {
      list = await loadSessions();
    } catch {
      list = [];
    }
    if (disposed || gen !== renderGen) return;
    renderHistory(Array.isArray(list) ? list : []);
  }

  function scheduleRefresh() {
    if (disposed || refreshTimer) return;
    refreshTimer = setTimeout(() => {
      refreshTimer = 0;
      refresh().catch(() => {});
    }, REFRESH_WAIT_MS);
  }

  function onStorage(changes, area) {
    if (!changes || disposed) return;
    const sessionsChanged = area === "local" && (
      Object.prototype.hasOwnProperty.call(changes, "sessions")
      || Object.prototype.hasOwnProperty.call(changes, "pl.sessions.index")
    );
    if (sessionsChanged || area == null) scheduleRefresh();
  }

  function closeIfNarrow() {
    if (isNarrow()) setOpen(false);
  }

  function onListClick(event) {
    const item = event.target?.closest?.(".focus-rail-item");
    if (!item) return;
    if (openList?.contains(item)) {
      const slotId = item.dataset.slotId || "";
      if (slotId) onOpenSlot?.(slotId);
      closeIfNarrow();
      return;
    }
    if (historyList?.contains(item)) {
      const sessionId = item.dataset.sessionId || "";
      if (!sessionId) return;
      onOpenHistorySession?.(historyById.get(sessionId) || { id: sessionId });
      closeIfNarrow();
    }
  }

  function onSearch() {
    refresh().catch(() => {});
  }

  function onKeyDown(event) {
    if (event.key !== "Escape" || !isOpen()) return;
    const menu = document.getElementById(PAGE_PICKER_MENU_ID);
    if (menu && !menu.hidden) return;
    setOpen(false);
  }

  function onBackdropClick() {
    setOpen(false);
  }

  function onNewClick() {
    onNewSession?.();
    closeIfNarrow();
  }

  function onHistoryClick() {
    onOpenAllHistory?.();
  }

  function onToggleClick() {
    setOpen(!isOpen());
  }

  unsubscribe = subscribeSessionStore(() => {
    if (!disposed) scheduleRefresh();
  });
  storage?.onChanged?.addListener?.(onStorage);
  openList?.addEventListener("click", onListClick);
  historyList?.addEventListener("click", onListClick);
  searchInput?.addEventListener("input", onSearch);
  newBtn?.addEventListener("click", onNewClick);
  historyBtn?.addEventListener("click", onHistoryClick);
  toggleBtn?.addEventListener("click", onToggleClick);
  backdrop?.addEventListener("click", onBackdropClick);
  document.addEventListener("keydown", onKeyDown);
  window.addEventListener("resize", syncBackdrop);

  return {
    setOpen,
    isOpen,
    refresh,
    dispose() {
      disposed = true;
      renderGen += 1;
      if (refreshTimer) {
        clearTimeout(refreshTimer);
        refreshTimer = 0;
      }
      unsubscribe();
      unsubscribe = () => {};
      storage?.onChanged?.removeListener?.(onStorage);
      openList?.removeEventListener("click", onListClick);
      historyList?.removeEventListener("click", onListClick);
      searchInput?.removeEventListener("input", onSearch);
      newBtn?.removeEventListener("click", onNewClick);
      historyBtn?.removeEventListener("click", onHistoryClick);
      toggleBtn?.removeEventListener("click", onToggleClick);
      backdrop?.removeEventListener("click", onBackdropClick);
      document.removeEventListener("keydown", onKeyDown);
      window.removeEventListener("resize", syncBackdrop);
    },
  };
}

function pickerHost(url) {
  return pageHost(url) || "";
}

export function createPagePicker({
  button,
  menu,
  chromeApi = globalThis.chrome,
  getSelectedTabId,
  getSelfTabId,
  getCurrentWindowId,
  onSelectTab,
  onClearTab,
} = {}) {
  let pickerGen = 0;
  let disposed = false;

  function isOpen() {
    return Boolean(menu) && !menu.hidden;
  }

  function close() {
    pickerGen += 1;
    setHidden(menu, true);
    button?.setAttribute("aria-expanded", "false");
  }

  function tabButton(tab, selectedId) {
    const buttonEl = el("button", "page-picker-item");
    buttonEl.type = "button";
    buttonEl.setAttribute("role", "option");
    buttonEl.dataset.tabId = String(tab.id);
    const selected = selectedId != null && selectedId !== "" && Number(selectedId) === tab.id;
    buttonEl.setAttribute("aria-selected", selected ? "true" : "false");
    if (selected) buttonEl.classList.add("is-selected");
    const title = String(tab.title || "").trim() || tab.url || "未命名标签";
    buttonEl.title = title;
    buttonEl.append(
      el("span", "page-picker-title", title),
      el("span", "page-picker-host", pickerHost(tab.url)),
    );
    return buttonEl;
  }

  function pureButton(selectedId) {
    const pure = el("button", "page-picker-item is-pure", "纯专注对话（不关联网页）");
    pure.type = "button";
    pure.setAttribute("role", "option");
    pure.dataset.tabId = "";
    const selected = selectedId == null || selectedId === "";
    pure.setAttribute("aria-selected", selected ? "true" : "false");
    if (selected) pure.classList.add("is-selected");
    return pure;
  }

  function appendGroup(label, tabs, selectedId) {
    if (!tabs.length || !menu) return;
    const group = el("div", "page-picker-group");
    group.append(el("div", "page-picker-heading", label));
    const list = el("div", "page-picker-list");
    list.setAttribute("role", "presentation");
    for (const tab of tabs) list.append(tabButton(tab, selectedId));
    group.append(list);
    menu.append(group);
  }

  async function refresh() {
    if (disposed || !isOpen() || !menu) return;
    const gen = ++pickerGen;
    let tabs = [];
    try {
      tabs = await chromeApi?.tabs?.query?.({}) || [];
    } catch {
      tabs = [];
    }
    if (disposed || gen !== pickerGen || !isOpen()) return;
    const selfId = getSelfTabId?.() ?? null;
    const windowId = getCurrentWindowId?.() ?? null;
    const selectedId = getSelectedTabId?.() ?? null;
    const usable = (Array.isArray(tabs) ? tabs : []).filter((tab) => {
      if (!tab || tab.id == null) return false;
      if (selfId != null && tab.id === selfId) return false;
      return !restrictedUrl(tab.url);
    });
    const byPos = (a, b) => (a.windowId - b.windowId) || ((a.index ?? 0) - (b.index ?? 0));
    const current = [];
    const other = [];
    for (const tab of usable.sort(byPos)) {
      if (windowId != null && tab.windowId === windowId) current.push(tab);
      else other.push(tab);
    }
    menu.replaceChildren(pureButton(selectedId));
    if (windowId == null) appendGroup("已打开的网页", usable.sort(byPos), selectedId);
    else {
      appendGroup("当前窗口", current, selectedId);
      appendGroup("其他窗口", other, selectedId);
    }
    if (!usable.length) menu.append(el("div", "page-picker-empty", "没有可关联的网页"));
  }

  function open() {
    if (disposed || !menu || !button) return;
    setHidden(menu, false);
    button.setAttribute("aria-expanded", "true");
    refresh().catch(() => {});
  }

  function onButtonClick(event) {
    event.preventDefault();
    event.stopPropagation();
    if (isOpen()) close();
    else open();
  }

  function onMenuClick(event) {
    const item = event.target?.closest?.(".page-picker-item");
    if (!item || !menu?.contains(item)) return;
    const raw = item.dataset.tabId || "";
    if (!raw) onClearTab?.();
    else {
      const tabId = Number(raw);
      if (Number.isInteger(tabId)) onSelectTab?.(tabId);
    }
    close();
  }

  function onPointerDown(event) {
    if (!isOpen()) return;
    const target = event.target;
    if (button?.contains(target) || menu?.contains(target)) return;
    close();
  }

  function onKeyDown(event) {
    if (event.key === "Escape" && isOpen()) {
      event.preventDefault();
      close();
    }
  }

  function onOpenEvent() {
    open();
  }

  button?.addEventListener("click", onButtonClick);
  menu?.addEventListener("click", onMenuClick);
  document.addEventListener("pointerdown", onPointerDown, true);
  document.addEventListener("keydown", onKeyDown);
  document.addEventListener("pagelens:open-page-picker", onOpenEvent);

  return {
    open,
    close,
    isOpen,
    refresh,
    dispose() {
      disposed = true;
      pickerGen += 1;
      close();
      button?.removeEventListener("click", onButtonClick);
      menu?.removeEventListener("click", onMenuClick);
      document.removeEventListener("pointerdown", onPointerDown, true);
      document.removeEventListener("keydown", onKeyDown);
      document.removeEventListener("pagelens:open-page-picker", onOpenEvent);
    },
  };
}

export function renderSurfaceConflictBar(container, conflict, { onStartNewSession } = {}) {
  if (!container) return;
  if (!conflict) {
    setHidden(container, true);
    container.replaceChildren();
    return;
  }
  const text = el(
    "span",
    "surface-conflict-text",
    conflict.mode === "sidepanel"
      ? "当前会话正在侧栏中打开，同时编辑可能互相覆盖"
      : "当前会话正在独立标签页中打开，同时编辑可能互相覆盖",
  );
  const button = el("button", "surface-conflict-btn", "新开独立会话");
  button.type = "button";
  button.addEventListener("click", () => onStartNewSession?.());
  const dot = el("span", "surface-conflict-dot");
  dot.setAttribute("aria-hidden", "true");
  container.replaceChildren(dot, text, button);
  setHidden(container, false);
}

export async function openInFullTab({
  persistCurrent,
  getActiveSessionId,
  getWindowId,
  getSourceTabId,
  hasBusySessions,
  chromeApi = globalThis.chrome,
  closeSelf = () => globalThis.window?.close?.(),
} = {}) {
  await persistCurrent?.();
  const sessionId = String((await Promise.resolve(getActiveSessionId?.())) || "");
  const sourceWindowId = normalizeWindowId(await Promise.resolve(getWindowId?.()));
  const sourceTabId = normalizeWindowId(await Promise.resolve(getSourceTabId?.()));
  const payload = { sessionId, sourceWindowId, sourceTabId };
  let ok = false;
  let reused = false;
  let tabId = null;
  let opened = false;
  try {
    const response = await chromeApi?.runtime?.sendMessage?.({ type: OPEN_FULL_TAB_MSG, ...payload });
    if (response?.ok) {
      opened = true;
      ok = true;
      reused = Boolean(response.reused);
      tabId = response.tabId ?? null;
    }
  } catch {
    opened = false;
  }
  if (!opened) {
    try {
      const fallback = await openOrFocusFullTab(payload, chromeApi);
      ok = true;
      reused = Boolean(fallback?.reused);
      tabId = fallback?.tab?.id ?? null;
    } catch {
      ok = false;
    }
  }
  let busy = false;
  try {
    busy = Boolean(hasBusySessions?.());
  } catch {
    busy = false;
  }
  const closedSidepanel = !busy;
  if (closedSidepanel) {
    try { closeSelf?.(); } catch { /* the side panel may already be closing */ }
  }
  return { ok, reused, tabId, closedSidepanel };
}
