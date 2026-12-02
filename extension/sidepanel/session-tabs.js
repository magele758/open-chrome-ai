/**
 * Parallel session tab strip (#session-bar).
 */

import { $ } from "./dom.js";
import { flashStatus } from "./history.js";
import { setModelLineMeta } from "./model-line.js";
import { closeSlot, startNewSession, switchToSlot } from "./session.js";
import {
  getActiveSlotId,
  getSessionDisplayTitle,
  hasAnyBusySession,
  isSessionActive,
  listOpenSessions,
  subscribeSessionStore,
} from "./session-store.js";

const PHASE_LABEL = {
  waiting: "等待模型",
  thinking: "正在思考",
  writing: "正在写",
  calling: "正在生成工具调用",
  tool: "正在调用",
};

const ARM_MS = 3500;

let wired = false;
let armedCloseSlotId = "";
let armTimer = 0;
let lastScrolledSlotId = "";
let pendingFocusSlotId = "";

function statusOf(session) {
  if (session?.needsAttention) return "hitl";
  if (session?.busy) return "running";
  if (session?.hasUnread && session?.lastError) return "error";
  if (session?.hasUnread) return "done";
  return "idle";
}

function statusHint(session, status) {
  if (status === "hitl") return "等待授权确认";
  if (status === "running") {
    const phase = PHASE_LABEL[session?.livePhase] || "";
    const detail = session?.liveDetail ? String(session.liveDetail) : "";
    const extra = [phase, detail].filter(Boolean).join(" · ");
    return extra ? `运行中（${extra}）` : "运行中";
  }
  if (status === "error") return "后台出错";
  if (status === "done") return "后台已完成";
  return "空闲";
}

function cssEscape(value) {
  const text = String(value ?? "");
  if (typeof CSS !== "undefined" && typeof CSS.escape === "function") return CSS.escape(text);
  return text.replace(/\\/g, "\\\\").replace(/"/g, '\\"');
}

function disarmClose() {
  armedCloseSlotId = "";
  if (armTimer) {
    clearTimeout(armTimer);
    armTimer = 0;
  }
}

function armClose(slotId) {
  armedCloseSlotId = slotId;
  if (armTimer) clearTimeout(armTimer);
  armTimer = setTimeout(() => {
    armTimer = 0;
    if (armedCloseSlotId !== slotId) return;
    armedCloseSlotId = "";
    renderSessionTabs();
  }, ARM_MS);
}

function reportError(err) {
  const message = err?.message || String(err || "");
  if (!message) return;
  try {
    flashStatus(message, false);
  } catch {
    try { setModelLineMeta(message); } catch { /* status line can be absent during early boot */ }
  }
}

function focusTabControl(slotId, { close = false } = {}) {
  const root = $("session-tabs");
  if (!root || !slotId) return;
  const selector = close
    ? `.session-tab[data-slot-id="${cssEscape(slotId)}"] .session-tab-close`
    : `.session-tab[data-slot-id="${cssEscape(slotId)}"] .session-tab-main`;
  root.querySelector(selector)?.focus?.();
}

export function renderSessionTabs() {
  const bar = $("session-bar");
  const root = $("session-tabs");
  if (!bar || !root) return;

  const sessions = listOpenSessions();
  const show = sessions.length > 1 || hasAnyBusySession();
  bar.classList.toggle("hidden", !show);

  if (armedCloseSlotId) {
    const armed = sessions.find((session) => session.slotId === armedCloseSlotId);
    if (!armed?.busy) disarmClose();
  }

  const activeId = getActiveSlotId() || "";
  const previous = document.activeElement;
  const previousTab = previous?.closest?.(".session-tab");
  const keepSlotId = !pendingFocusSlotId && previousTab && root.contains(previousTab)
    ? previousTab.dataset.slotId || ""
    : "";
  const keepClose = Boolean(keepSlotId && previous?.classList?.contains("session-tab-close"));

  root.replaceChildren();
  for (const session of sessions) {
    const status = statusOf(session);
    const active = isSessionActive(session);
    const title = getSessionDisplayTitle(session);
    const hint = statusHint(session, status);
    const tab = document.createElement("div");
    tab.className = "session-tab" + (active ? " is-active" : "");
    tab.dataset.slotId = session.slotId || "";
    tab.dataset.sessionId = session.id || "";
    tab.dataset.status = status;

    const main = document.createElement("button");
    main.type = "button";
    main.className = "session-tab-main";
    main.setAttribute("role", "tab");
    main.setAttribute("aria-selected", active ? "true" : "false");
    main.tabIndex = active ? 0 : -1;
    main.title = `${title} · ${hint}`;

    const dot = document.createElement("span");
    dot.className = "session-tab-dot";
    dot.setAttribute("aria-hidden", "true");
    if (status === "hitl") dot.textContent = "!";

    const label = document.createElement("span");
    label.className = "session-tab-title";
    label.textContent = title;
    main.append(dot, label);
    tab.append(main);

    if (sessions.length > 1 || session.busy) {
      const close = document.createElement("button");
      close.type = "button";
      close.className = "session-tab-close";
      const armed = Boolean(session.busy && armedCloseSlotId && armedCloseSlotId === session.slotId);
      if (armed) {
        close.classList.add("is-armed");
        close.textContent = "停";
        close.setAttribute("aria-label", "再次点击停止并关闭");
        close.title = "再次点击停止并关闭该会话";
      } else {
        close.textContent = "×";
        close.setAttribute("aria-label", session.busy ? "停止并关闭" : "关闭会话");
        close.title = session.busy ? "停止并关闭该会话" : "关闭会话";
      }
      tab.append(close);
    }
    root.append(tab);
  }

  if (pendingFocusSlotId) focusTabControl(pendingFocusSlotId);
  else if (keepSlotId) focusTabControl(keepSlotId, { close: keepClose });

  if (!show) {
    lastScrolledSlotId = "";
  } else if (activeId && activeId !== lastScrolledSlotId) {
    lastScrolledSlotId = activeId;
    const activeEl = root.querySelector(".session-tab.is-active");
    try {
      activeEl?.scrollIntoView?.({ block: "nearest", inline: "nearest" });
    } catch {
      try { activeEl?.scrollIntoView?.(); } catch { /* JSDOM may reject options or omit the method */ }
    }
  }
}

function onTabsClick(event) {
  const tab = event.target.closest?.(".session-tab");
  if (!tab || !$("session-tabs")?.contains(tab)) return;
  const slotId = tab.dataset.slotId;
  if (!slotId) return;

  const close = event.target.closest?.(".session-tab-close");
  if (close) {
    event.preventDefault();
    const session = listOpenSessions().find((item) => item.slotId === slotId);
    const busy = Boolean(session?.busy) || tab.dataset.status === "running";
    if (busy) {
      if (armedCloseSlotId === slotId) {
        disarmClose();
        Promise.resolve(closeSlot(slotId)).catch(reportError);
      } else {
        armClose(slotId);
        renderSessionTabs();
      }
      return;
    }
    disarmClose();
    Promise.resolve(closeSlot(slotId)).catch(reportError);
    return;
  }

  if (!event.target.closest?.(".session-tab-main")) return;
  Promise.resolve(switchToSlot(slotId)).catch(reportError);
}

function onTabsKeydown(event) {
  if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") return;
  const root = $("session-tabs");
  if (!root) return;
  const tabs = [...root.querySelectorAll(".session-tab")];
  if (!tabs.length) return;
  const current = event.target.closest?.(".session-tab");
  let index = current ? tabs.indexOf(current) : -1;
  if (index < 0) index = tabs.findIndex((el) => el.classList.contains("is-active"));
  if (index < 0) index = 0;
  const delta = event.key === "ArrowRight" ? 1 : -1;
  const next = tabs[(index + delta + tabs.length) % tabs.length];
  const slotId = next?.dataset.slotId;
  if (!slotId) return;
  event.preventDefault();
  pendingFocusSlotId = slotId;
  Promise.resolve(switchToSlot(slotId))
    .catch(reportError)
    .finally(() => {
      pendingFocusSlotId = "";
      focusTabControl(slotId);
    });
}

function onAddClick() {
  Promise.resolve(startNewSession({ forceNew: true })).catch((err) => {
    if (err?.code === "MAX_SESSIONS_BUSY") {
      reportError(err);
      return;
    }
    reportError(err);
  });
}

export function initSessionTabs() {
  if (wired) {
    renderSessionTabs();
    return;
  }
  wired = true;
  $("session-tabs")?.addEventListener("click", onTabsClick);
  $("session-tabs")?.addEventListener("keydown", onTabsKeydown);
  $("btn-session-add")?.addEventListener("click", onAddClick);
  subscribeSessionStore(renderSessionTabs);
  renderSessionTabs();
}
