import { renderAttach } from "./composer.js";
import { $ } from "./dom.js";
import { capsuleFromMessages, updateHitlBadge } from "./hitl-ui.js";
import { renderContext } from "./media-chrome.js";
import { revokeAllArticleObjectUrls } from "./video-article-cards.js";
import { hostOf, renderMessages } from "./messages.js";
import { fitInput, setSendButton } from "./model-line.js";
import { messageScroll } from "./panel-refs.js";
import { refreshReviewView } from "./review-view.js";
import {
  activateSessionSlot,
  createSessionSlot,
  getActiveSession,
  getActiveSlotId,
  getSessionById,
  getSessionBySlot,
  isSessionActive,
  isSessionBlank,
  listOpenSessions,
  notifySessionStore,
  removeSessionSlot,
} from "./session-store.js";
import { hideSlashMenu } from "./slash-menu.js";
import { state } from "./state.js";
import { trustPanel } from "./trust-runtime.js";
import { createTaintState } from "../lib/agent/trust/taint.js";
import { restrictedUrl } from "../lib/chrome.js";
import { sendPanelBridgeRpc } from "../lib/panel-port.js";
import { WHOAMI_WINDOW_MSG } from "../lib/panel-sender.js";
import { clearActiveId, mergePage, saveSession, setActiveId } from "../lib/sessions.js";

function setView(view) {
  state.view = view;
  $("view-chat")?.classList.toggle("hidden", view !== "chat");
  $("view-settings")?.classList.toggle("hidden", view !== "settings");
  $("view-history")?.classList.toggle("hidden", view !== "history");
  $("view-review")?.classList.toggle("hidden", view !== "review");
  const current = { history: "btn-history", settings: "btn-settings", review: "btn-review" }[view];
  for (const id of ["btn-history", "btn-settings", "btn-review"]) {
    $(id)?.setAttribute?.("aria-current", id === current ? "page" : "false");
  }
  if (view !== "chat") hideSlashMenu();
  if (view === "chat") messageScroll?.updateButton();
  if (view === "review") refreshReviewView();
}

function currentPageMeta() {
  if (!state.share) return null;
  const url = state.pack?.url || state.tab?.url;
  if (!url || restrictedUrl(url)) return null;
  return {
    url,
    title: state.pack?.title || state.tab?.title || "",
    hostname: hostOf(url),
    kind: state.pack?.videoIsPrimary ? "video" : state.pack?.kind || "page",
  };
}

let persistChain = Promise.resolve();

const VALID_TAINT_LEVELS = new Set(["clean", "data", "high"]);
const MAX_TAINT_SOURCES = 20;

function normalizeInjection(raw) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  return {
    tool: String(raw.tool || ""),
    match: String(raw.match || ""),
    excerpt: String(raw.excerpt || ""),
  };
}

function restoreTaintState(rawTaint, rawInjection) {
  const base = createTaintState();
  const rawLevel = typeof rawTaint === "string" ? rawTaint : rawTaint?.level;
  let level = VALID_TAINT_LEVELS.has(rawLevel) ? rawLevel : base.level;
  const sources = [];
  const seen = new Set();
  if (Array.isArray(rawTaint?.sources)) {
    for (const entry of rawTaint.sources) {
      if (!entry || typeof entry !== "object" || Array.isArray(entry)) continue;
      const item = {
        source: String(entry.source || "tool_result"),
        tool: String(entry.tool || ""),
        origin: String(entry.origin || ""),
      };
      const key = `${item.source}|${item.tool}|${item.origin}`;
      if (seen.has(key)) continue;
      seen.add(key);
      sources.push(item);
    }
  }
  const cappedSources = sources.slice(-MAX_TAINT_SOURCES);
  const injection = normalizeInjection(rawTaint?.injection) || normalizeInjection(rawInjection);
  if (cappedSources.length && level === "clean") level = "data";
  if (injection) level = "high";
  return { level, sources: cappedSources, injection };
}

function restoreInjectionSuspected(rawInjection, taint) {
  return normalizeInjection(rawInjection) || (taint?.injection ? { ...taint.injection } : null);
}

function restoreHitlApprovedOrigins(rawOrigins) {
  const origins = new Set();
  if (!rawOrigins || typeof rawOrigins === "string") return origins;
  if (rawOrigins instanceof Set || Array.isArray(rawOrigins) || typeof rawOrigins[Symbol.iterator] === "function") {
    for (const value of rawOrigins) {
      if (typeof value !== "string") continue;
      const trimmed = value.trim();
      if (trimmed) origins.add(trimmed);
    }
  }
  return origins;
}

function restoreSessionHitlOverride(rawOverride, taint, injectionSuspected) {
  if (taint?.level === "high" || injectionSuspected) {
    return rawOverride === false ? false : null;
  }
  return typeof rawOverride === "boolean" ? rawOverride : null;
}

function sessionStateFingerprint(session = getActiveSession()) {
  const taint = restoreTaintState(session?.taint, session?.injectionSuspected);
  const injectionSuspected = restoreInjectionSuspected(session?.injectionSuspected, taint);
  const hitlApprovedOrigins = [...restoreHitlApprovedOrigins(session?.hitlApprovedOrigins)].sort();
  const sessionHitlOverride = typeof session?.sessionHitlOverride === "boolean"
    ? session.sessionHitlOverride
    : null;
  return JSON.stringify({
    id: session?.id || "",
    pages: session?.pages || [],
    messages: (session?.messages || []).map((m) => ({
      id: m.id || "",
      role: m.role,
      text: m.text || "",
      error: Boolean(m.error),
      hasImage: Boolean(m.image || m.hasImage),
      trace: m.trace || null,
      metrics: m.metrics || null,
      traceLog: m.traceLog || null,
    })),
    sideChats: session?.sideChats || [],
    run: session?.run || null,
    taskGroupId: session?.taskGroupId ?? null,
    taint,
    injectionSuspected,
    hitlApprovedOrigins,
    sessionHitlOverride,
  });
}

function ensureSessionId(session = getActiveSession()) {
  if (!session) return null;
  if (!session.id) {
    session.id = crypto.randomUUID();
    session.createdAt = session.createdAt || Date.now();
    notifySessionStore();
  }
  return session.id;
}

async function resolveWindowId({ fresh = false } = {}) {
  // Full-tab pages can be dragged between browser windows at any time, so
  // always read the live tab window instead of returning a boot-time cache.
  if (typeof chrome !== "undefined" && typeof chrome.tabs?.getCurrent === "function") {
    try {
      const tab = await chrome.tabs.getCurrent();
      if (Number.isInteger(tab?.windowId) && tab.windowId >= 0) {
        state.windowId = tab.windowId;
        return state.windowId;
      }
    } catch { /* fall through to sidepanel resolution */ }
  }
  if (!fresh && Number.isInteger(state.windowId) && state.windowId >= 0) return state.windowId;
  const runtime = globalThis.chrome?.runtime;
  if (typeof runtime?.connect === "function" || typeof runtime?.sendMessage === "function") {
    try {
      const res = await sendPanelBridgeRpc({ type: WHOAMI_WINDOW_MSG }, { retryOnDisconnect: true });
      if (res?.ok && Number.isInteger(res.windowId) && res.windowId >= 0) {
        state.windowId = res.windowId;
        return state.windowId;
      }
    } catch { /* fallback to windows.getCurrent in unit tests or early boot */ }
  }
  const win = await chrome.windows.getCurrent();
  if (!Number.isInteger(win?.id) || win.id < 0) throw new Error("无法确定 PageLens 所属窗口，请重新打开侧栏。");
  state.windowId = win.id;
  return state.windowId;
}

async function settleBusy(session = getActiveSession()) {
  if (!session?.busy) return;
  session.stopIntent = "user";
  session.abort?.abort();
  const t0 = Date.now();
  while (session.busy && Date.now() - t0 < 4000) {
    await new Promise((r) => setTimeout(r, 30));
  }
}

async function writeSessionRecord(session, options = {}) {
  if (!session) return;
  const messages = session.messages || [];
  if (!messages.some((m) => m.role === "user" && String(m.text || "").trim())) return;
  if (options.ifDirty && session.id && sessionStateFingerprint(session) === session.lastPersistedFingerprint) return;
  ensureSessionId(session);
  const windowId = await resolveWindowId();
  const foreground = isSessionActive(session);
  const page = Object.hasOwn(options, "page") ? options.page : (foreground ? currentPageMeta() : null);
  if (page) session.pages = mergePage(session.pages, page);
  const saved = await saveSession({
    id: session.id,
    createdAt: session.createdAt || Date.now(),
    pages: session.pages,
    messages: session.messages,
    sideChats: session.sideChats,
    run: session.run,
    taskGroupId: session.taskGroupId,
    taint: session.taint || createTaintState(),
    injectionSuspected: session.injectionSuspected ?? null,
    hitlApprovedOrigins: session.hitlApprovedOrigins instanceof Set
      ? [...session.hitlApprovedOrigins]
      : (Array.isArray(session.hitlApprovedOrigins) ? [...session.hitlApprovedOrigins] : []),
    sessionHitlOverride: session.sessionHitlOverride ?? null,
  }, {
    windowId,
    keepActive: options.keepActive ?? !isSessionActive(session),
  });
  session.pages = saved.pages;
  const savedMessages = saved.messages || [];
  for (let i = 0; i < session.messages.length; i += 1) {
    if (!session.messages[i].id && savedMessages[i]?.id) session.messages[i].id = savedMessages[i].id;
  }
  session.lastPersistedFingerprint = sessionStateFingerprint(session);
  notifySessionStore();
}

function persistSessionRecord(session, options = {}) {
  if (!session) return Promise.resolve();
  const run = () => writeSessionRecord(session, options);
  const next = Promise.resolve(session.persistChain || Promise.resolve()).then(run, run);
  session.persistChain = next;
  return next;
}

function persistSession(options = {}) {
  const pending = persistSessionRecord(getActiveSession(), options);
  persistChain = pending;
  return pending;
}

function persistMessageSession(msg, options = {}) {
  const owner = listOpenSessions().find((session) => (session.messages || []).includes(msg));
  return persistSessionRecord(owner || getActiveSession(), options);
}

function persistSessionNow(options = {}) {
  return writeSessionRecord(getActiveSession(), options);
}

function persistAllSessions(options = {}) {
  return Promise.all(listOpenSessions().map((session) => persistSessionRecord(session, {
    ...options,
    keepActive: !isSessionActive(session),
  })));
}

function abortAllSideChats(session = getActiveSession()) {
  if (!session) return;
  const aborts = session.sideChatAborts;
  if (aborts && typeof aborts.forEach === "function") {
    aborts.forEach((ctrl) => {
      try { ctrl.abort(); } catch { /* ignore */ }
    });
    aborts.clear?.();
  }
  session.sideChatRunningIds?.clear?.();
}

function abortAllSessionsSideChats() {
  for (const session of listOpenSessions()) abortAllSideChats(session);
}

function notifySideChatSync() {
  if (typeof document !== "undefined") {
    document.dispatchEvent(new CustomEvent("pagelens:sidechat-sync"));
  }
}

function saveActiveComposerDraft() {
  const active = getActiveSession();
  if (!active) return;
  const input = $("input");
  if (input && typeof input.value === "string") active.draft = input.value;
  const ui = state.sideChatUi;
  if (!ui) return;
  active.sideChatUiState = {
    activeId: ui.activeId || "",
    view: ui.view || "list",
    open: Boolean(ui.open),
  };
}

function syncActiveSessionUi({ focusInput = false } = {}) {
  const active = getActiveSession();
  const ui = active?.sideChatUiState || { activeId: "", view: "list", open: false };
  if (state.sideChatUi) {
    state.sideChatUi.activeId = ui.activeId || "";
    state.sideChatUi.view = ui.view || "list";
    state.sideChatUi.open = Boolean(ui.open);
    state.sideChatUi.pendingSelection = null;
  }
  const input = $("input");
  if (input) input.value = active?.draft || "";
  fitInput();
  hideSlashMenu();
  setSendButton(Boolean(active?.busy));
  updateHitlBadge();
  renderAttach();
  renderContext();
  messageScroll?.reset();
  renderMessages();
  trustPanel.render();
  notifySideChatSync();
  if (focusInput) $("input")?.focus?.();
}

async function syncWindowActivePointer(session) {
  try {
    const windowId = await resolveWindowId();
    if (session?.id) await setActiveId(session.id, windowId);
    else await clearActiveId(windowId);
  } catch {
    /* 窗口 id 解析失败时不中断切页签 */
  }
}

async function switchToSlot(slotId, { focusInput = false } = {}) {
  if (slotId === getActiveSlotId()) {
    setView("chat");
    if (focusInput) $("input")?.focus?.();
    return getActiveSession();
  }
  const target = getSessionBySlot(slotId);
  if (!target) return getActiveSession();
  saveActiveComposerDraft();
  revokeAllArticleObjectUrls();
  const prev = getActiveSession();
  if (prev && prev !== target && !prev.busy) {
    void persistSessionRecord(prev, { ifDirty: true, keepActive: true }).catch(() => {});
  }
  activateSessionSlot(slotId);
  syncActiveSessionUi({ focusInput });
  setView("chat");
  await syncWindowActivePointer(target);
  return target;
}

function hydrateRecord(target, sessionData) {
  const messages = (sessionData?.messages || []).map((m, idx) => ({
    id: m.id || `m-${idx}`,
    role: m.role,
    text: m.text || "",
    thinking: m.thinking || "",
    error: m.error,
    trace: m.trace,
    metrics: m.metrics,
    traceLog: m.traceLog,
    sourceTitle: m.sourceTitle,
    image: null,
    ...(m.articleMeta && typeof m.articleMeta === "object" ? { articleMeta: { ...m.articleMeta } } : {}),
  }));
  target.id = sessionData?.id ?? null;
  target.createdAt = sessionData?.createdAt ?? null;
  target.updatedAt = Number(sessionData?.updatedAt) || target.updatedAt || Date.now();
  target.pages = Array.isArray(sessionData?.pages) ? sessionData.pages.map((p) => ({ ...p })) : [];
  target.messages = messages;
  target.sideChats = Array.isArray(sessionData?.sideChats)
    ? sessionData.sideChats.map((sc) => ({
      ...sc,
      anchor: sc.anchor ? { ...sc.anchor } : { quoteText: "", status: "attached" },
      messages: Array.isArray(sc.messages) ? sc.messages.map((m) => ({ ...m })) : [],
    }))
    : [];
  target.run = sessionData?.run || null;
  target.taskGroupId = Number.isInteger(sessionData?.taskGroupId) ? sessionData.taskGroupId : null;
  target.capsule = capsuleFromMessages(messages);
  const taint = restoreTaintState(sessionData?.taint, sessionData?.injectionSuspected);
  const injectionSuspected = restoreInjectionSuspected(sessionData?.injectionSuspected, taint);
  target.taint = taint;
  target.injectionSuspected = injectionSuspected;
  target.hitlApprovedOrigins = restoreHitlApprovedOrigins(sessionData?.hitlApprovedOrigins);
  target.sessionHitlOverride = restoreSessionHitlOverride(sessionData?.sessionHitlOverride, taint, injectionSuspected);
  target.image = null;
  target.videoArticle = null;
  target.chatRef = null;
  target.draft = "";
  target.activeToolDomains = new Set();
  target.sideChatUiState = {
    activeId: target.sideChats[0]?.id || "",
    view: target.sideChats.length ? "thread" : "list",
    open: Boolean(state.sideChatUi?.wide && target.sideChats.length),
  };
  target.lastPersistedFingerprint = sessionStateFingerprint(target);
}

async function openSessionRecord(sessionData) {
  if (!sessionData) return;
  if (sessionData.id) {
    const existing = getSessionById(sessionData.id);
    if (existing) return switchToSlot(existing.slotId);
  }
  saveActiveComposerDraft();
  const active = getActiveSession();
  let target = active;
  if (isSessionBlank(active)) {
    hydrateRecord(active, sessionData);
  } else {
    target = createSessionSlot({}, { activate: true });
    hydrateRecord(target, sessionData);
  }
  revokeAllArticleObjectUrls();
  notifySessionStore();
  syncActiveSessionUi();
  return target;
}

function applySession(sessionData) {
  if (!sessionData) return;
  revokeAllArticleObjectUrls();
  const existing = sessionData.id ? getSessionById(sessionData.id) : null;
  if (existing) {
    activateSessionSlot(existing.slotId);
    if (!existing.busy) {
      abortAllSideChats(existing);
      hydrateRecord(existing, sessionData);
    }
    syncActiveSessionUi();
    notifySessionStore();
    return;
  }
  const active = getActiveSession();
  if (isSessionBlank(active)) {
    abortAllSideChats(active);
    hydrateRecord(active, sessionData);
  } else {
    const blank = listOpenSessions().find((s) => s !== active && isSessionBlank(s));
    if (blank) {
      activateSessionSlot(blank.slotId);
      abortAllSideChats(blank);
      hydrateRecord(blank, sessionData);
    } else {
      const created = createSessionSlot({}, { activate: true });
      hydrateRecord(created, sessionData);
    }
  }
  syncActiveSessionUi();
  notifySessionStore();
}

async function startNewSession({ forceNew = false } = {}) {
  revokeAllArticleObjectUrls();
  saveActiveComposerDraft();
  const active = getActiveSession();
  if (active && !active.busy) await persistSessionRecord(active, { ifDirty: true, keepActive: true });
  else if (active?.busy) void persistSessionRecord(active, { ifDirty: true, keepActive: true }).catch(() => {});
  if (!forceNew && isSessionBlank(active)) {
    if ($("input")) $("input").value = "";
    active.draft = "";
    active.image = null;
    active.chatRef = null;
    renderAttach();
    renderContext();
    setView("chat");
    $("input")?.focus?.();
    return active;
  }
  if (!forceNew) {
    const blank = listOpenSessions().find((s) => isSessionBlank(s));
    if (blank) return switchToSlot(blank.slotId, { focusInput: true });
  }
  const created = createSessionSlot({}, { activate: true });
  syncActiveSessionUi({ focusInput: true });
  setView("chat");
  try {
    await clearActiveId(await resolveWindowId());
  } catch { /* ignore */ }
  return created;
}

async function closeSlot(slotId) {
  const slot = getSessionBySlot(slotId);
  if (!slot) return;
  if (slot.busy) await settleBusy(slot);
  abortAllSideChats(slot);
  await persistSessionRecord(slot, { ifDirty: true, keepActive: true }).catch(() => {});
  const wasActive = isSessionActive(slot);
  if (wasActive) revokeAllArticleObjectUrls();
  const next = removeSessionSlot(slotId);
  if (wasActive) {
    syncActiveSessionUi();
    await syncWindowActivePointer(next);
  }
  return next;
}

function downloadText(filename, text, mime) {
  const blob = new Blob([text], { type: `${mime};charset=utf-8` });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  a.rel = "noopener";
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 800);
}

export {
  setView,
  currentPageMeta,
  persistChain,
  persistSession,
  persistMessageSession,
  ensureSessionId,
  resolveWindowId,
  settleBusy,
  persistSessionNow,
  abortAllSideChats,
  notifySideChatSync,
  applySession,
  startNewSession,
  downloadText,
  persistSessionRecord,
  persistAllSessions,
  abortAllSessionsSideChats,
  saveActiveComposerDraft,
  syncActiveSessionUi,
  switchToSlot,
  closeSlot,
  hydrateRecord,
  openSessionRecord,
};
