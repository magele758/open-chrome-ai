import { createTaintState } from "../lib/agent/trust/taint.js";
import { sessionTitle } from "../lib/sessions.js";

export const MAX_OPEN_SESSIONS = 8;

const listeners = new Set();

export function createSessionRecord(seed = {}) {
  return {
    slotId: seed.slotId || crypto.randomUUID(),
    id: seed.id ?? null,
    createdAt: seed.createdAt ?? null,
    updatedAt: Number(seed.updatedAt) || Date.now(),
    pages: Array.isArray(seed.pages) ? seed.pages : [],
    messages: Array.isArray(seed.messages) ? seed.messages : [],
    sideChats: Array.isArray(seed.sideChats) ? seed.sideChats : [],
    sideChatUiState: {
      activeId: seed.sideChatUiState?.activeId || "",
      view: seed.sideChatUiState?.view || "list",
      open: Boolean(seed.sideChatUiState?.open),
    },
    sideChatRunningIds: seed.sideChatRunningIds instanceof Set ? seed.sideChatRunningIds : new Set(),
    sideChatAborts: seed.sideChatAborts instanceof Map ? seed.sideChatAborts : new Map(),
    image: seed.image ?? null,
    chatRef: seed.chatRef ?? null,
    draft: typeof seed.draft === "string" ? seed.draft : "",
    busy: Boolean(seed.busy),
    abort: seed.abort ?? null,
    stopIntent: seed.stopIntent ?? null,
    run: seed.run ?? null,
    taskGroupId: Number.isInteger(seed.taskGroupId) ? seed.taskGroupId : null,
    activeToolDomains: seed.activeToolDomains instanceof Set ? seed.activeToolDomains : new Set(),
    sessionHitlOverride: seed.sessionHitlOverride ?? null,
    hitlApprovedOrigins: seed.hitlApprovedOrigins instanceof Set ? seed.hitlApprovedOrigins : new Set(),
    injectionSuspected: seed.injectionSuspected ?? null,
    capsule: seed.capsule ?? null,
    taint: seed.taint || createTaintState(),
    refLabel: seed.refLabel ?? null,
    livePhase: typeof seed.livePhase === "string" ? seed.livePhase : "",
    liveDetail: typeof seed.liveDetail === "string" ? seed.liveDetail : "",
    hasUnread: Boolean(seed.hasUnread),
    lastError: Boolean(seed.lastError),
    needsAttention: Boolean(seed.needsAttention),
    lastPersistedFingerprint: typeof seed.lastPersistedFingerprint === "string" ? seed.lastPersistedFingerprint : "",
    persistChain: Promise.resolve(),
    scrollTop: Number.isFinite(seed.scrollTop) ? seed.scrollTop : null,
  };
}

let slots = [createSessionRecord()];
let activeSlotId = slots[0].slotId;

export function notifySessionStore() {
  for (const fn of [...listeners]) {
    try {
      fn();
    } catch (err) {
      console.warn("[pagelens] session-store listener", err);
    }
  }
}

export function subscribeSessionStore(listener) {
  if (typeof listener !== "function") return () => {};
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function isSessionBlank(record) {
  if (!record) return true;
  return (
    !record.busy &&
    !record.id &&
    !(record.messages || []).length &&
    !(record.sideChats || []).length &&
    !String(record.draft || "").trim() &&
    !record.image &&
    !record.chatRef
  );
}

export function getSessionDisplayTitle(record) {
  if (!record) return "新对话";
  const hasContent =
    (record.messages || []).some((m) => m.role === "user" && String(m.text || "").trim()) ||
    Boolean(record.pages?.[0]?.title);
  if (!hasContent) return "新对话";
  return sessionTitle(record);
}

export function getActiveSlotId() {
  if (!slots.length) {
    const fresh = createSessionRecord();
    slots = [fresh];
    activeSlotId = fresh.slotId;
  } else if (!slots.some((s) => s.slotId === activeSlotId)) {
    activeSlotId = slots[0].slotId;
  }
  return activeSlotId;
}

export function getActiveSession() {
  const id = getActiveSlotId();
  return slots.find((s) => s.slotId === id) || slots[0];
}

export function getSessionBySlot(slotId) {
  return slots.find((s) => s.slotId === slotId) || null;
}

export function getSessionById(sessionId) {
  if (!sessionId) return null;
  return slots.find((s) => s.id === sessionId) || null;
}

export function listOpenSessions() {
  getActiveSlotId();
  return [...slots];
}

export function isSessionActive(recordOrSlotId) {
  if (!recordOrSlotId) return false;
  const slotId = typeof recordOrSlotId === "string" ? recordOrSlotId : recordOrSlotId.slotId;
  return slotId === getActiveSlotId();
}

export function hasAnyBusySession() {
  return slots.some((s) => Boolean(s.busy));
}

export function countBusySessions() {
  return slots.filter((s) => Boolean(s.busy)).length;
}

export function isSessionRunning(sessionId) {
  if (!sessionId) return false;
  return slots.some((s) => s.id === sessionId && Boolean(s.busy));
}

export function createSessionSlot(seed = {}, { activate = true } = {}) {
  getActiveSlotId();
  const record = createSessionRecord(seed);
  if (slots.some((s) => s.slotId === record.slotId)) record.slotId = crypto.randomUUID();
  if (slots.length >= MAX_OPEN_SESSIONS) {
    let evictIdx = -1;
    for (let i = 0; i < slots.length; i += 1) {
      const candidate = slots[i];
      if (candidate.busy || candidate.slotId === activeSlotId) continue;
      if (evictIdx === -1 || (candidate.updatedAt || 0) < (slots[evictIdx].updatedAt || 0)) evictIdx = i;
    }
    if (evictIdx === -1) {
      throw Object.assign(
        new Error(`最多同时开启 ${MAX_OPEN_SESSIONS} 个运行中的会话，请先停止或等待其中一个完成。`),
        { code: "MAX_SESSIONS_BUSY" },
      );
    }
    slots.splice(evictIdx, 1);
  }
  slots.push(record);
  if (activate) {
    activeSlotId = record.slotId;
    record.hasUnread = false;
    record.lastError = false;
  }
  notifySessionStore();
  return record;
}

export function activateSessionSlot(slotId) {
  const target = getSessionBySlot(slotId);
  if (!target) return getActiveSession();
  activeSlotId = target.slotId;
  target.hasUnread = false;
  target.lastError = false;
  notifySessionStore();
  return target;
}

export function removeSessionSlot(slotId) {
  const idx = slots.findIndex((s) => s.slotId === slotId);
  if (idx === -1) return getActiveSession();
  const wasActive = slots[idx].slotId === activeSlotId;
  slots.splice(idx, 1);
  if (!slots.length) {
    const fresh = createSessionRecord();
    slots.push(fresh);
    activeSlotId = fresh.slotId;
  } else if (wasActive) {
    const next = slots[Math.min(idx, slots.length - 1)];
    activeSlotId = next.slotId;
    next.hasUnread = false;
    next.lastError = false;
  }
  notifySessionStore();
  return getActiveSession();
}

export function setSessionLivePhase(record, phase, detail = "") {
  if (!record) return;
  const nextPhase = String(phase || "");
  const nextDetail = String(detail || "");
  if (record.livePhase === nextPhase && record.liveDetail === nextDetail) return;
  record.livePhase = nextPhase;
  record.liveDetail = nextDetail;
  notifySessionStore();
}

export function setSessionAttention(record, attention) {
  if (!record) return;
  const next = Boolean(attention);
  if (record.needsAttention === next) return;
  record.needsAttention = next;
  notifySessionStore();
}

export function markSessionUnread(record, { error = false } = {}) {
  if (!record || isSessionActive(record)) return;
  record.hasUnread = true;
  record.lastError = Boolean(error);
  notifySessionStore();
}

export function resetSessionStoreForTest() {
  const fresh = createSessionRecord();
  slots = [fresh];
  activeSlotId = fresh.slotId;
  notifySessionStore();
  return fresh;
}
