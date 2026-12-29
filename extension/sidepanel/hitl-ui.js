import { $ } from "./dom.js";
import { pushTraceItem } from "./messages.js";
import { getActiveSession, isSessionActive, listOpenSessions, setSessionAttention } from "./session-store.js";
import { state } from "./state.js";
import { trustPanel } from "./trust-runtime.js";
import { extractCapsule, mergeCapsules } from "../lib/agent/trust/capsule.js";
import { ingestData, markHighTaint } from "../lib/agent/trust/taint.js";
import { debugLog } from "../lib/debug-log.js";

const hitlQueue = [];
let activeHitl = null;

function updateHitlBadge() {
  const badge = $("hitl-badge");
  if (!badge) return;
  const isAuto = state.settings.hitlMode === "autonomous" || state.sessionHitlOverride === true;
  badge.classList.toggle("hidden", !isAuto);
  if (state.sessionHitlOverride === true) {
    badge.textContent = "⚡️本场免确认";
    badge.title = "本场会话已信任，点击切回智能模式";
  } else if (state.settings.hitlMode === "autonomous") {
    badge.textContent = "⚡️全自动";
    badge.title = "当前处于全自动模式，点击切回智能模式";
  }
}

/** 注入特征命中：会话标为高污染（告警 + 审计）。胶囊内动作照常放行，胶囊外有副作用的动作逐项确认。 */
function flagInjection(hit, botMsg, session = getActiveSession()) {
  if (!hit || !session || session.injectionSuspected) return;
  session.injectionSuspected = hit;
  session.taint = markHighTaint(session.taint, hit);
  session.sessionHitlOverride = null;
  debugLog("hitl.injection", { tool: hit.tool, match: hit.match, excerpt: String(hit.excerpt || "").slice(0, 120) });
  if (botMsg) pushTraceItem(botMsg, { kind: "meta", name: "疑似提示词注入：会话已标为高污染，授权范围外的操作需确认", ok: false });
  if (isSessionActive(session)) {
    updateHitlBadge();
    trustPanel.render();
  }
}

function ingestTaint(info, session = getActiveSession()) {
  if (!session) return;
  const before = session.taint?.level;
  session.taint = ingestData(session.taint, info);
  if (session.taint?.level !== before && isSessionActive(session)) trustPanel.render();
}

function capsuleFromMessages(messages) {
  return (messages || [])
    .filter((m) => m.role === "user" && m.text)
    .reduce((acc, m) => mergeCapsules(acc, extractCapsule(m.text)), null);
}

function hitlSessionPending(session, except) {
  if (!session) return false;
  if (activeHitl && activeHitl !== except && activeHitl.session === session && !activeHitl.settled) return true;
  return hitlQueue.some((entry) => entry !== except && entry.session === session && !entry.settled);
}

function releaseHitlAttention(session, except) {
  if (!session || hitlSessionPending(session, except)) return;
  setSessionAttention(session, false);
}

function hideHitlBadge() {
  const badge = $("hitl-session-badge");
  if (!badge) return;
  badge.textContent = "";
  badge.classList.add("hidden");
}

function paintHitlSessionBadge(session, sessionTitle) {
  const badge = $("hitl-session-badge");
  if (!badge) return;
  const show = Boolean(sessionTitle) && (listOpenSessions().length > 1 || (session && !isSessionActive(session)));
  badge.textContent = show ? `会话：${sessionTitle}` : "";
  badge.classList.toggle("hidden", !show);
}

function settleHitl(entry, decision) {
  if (!entry || entry.settled) return;
  entry.settled = true;
  entry.clearQueuedAbort?.();
  entry.clearQueuedAbort = null;
  entry.teardown?.();
  if (activeHitl === entry) {
    activeHitl = null;
    $("hitl-modal")?.classList.add("hidden");
    hideHitlBadge();
  }
  releaseHitlAttention(entry.session, entry);
  try {
    entry.onDecision?.(decision);
  } catch (err) {
    console.error("[pagelens] hitl decision", err);
  }
  pumpHitlQueue();
}

function pumpHitlQueue() {
  if (activeHitl) return;
  while (hitlQueue.length) {
    const entry = hitlQueue.shift();
    entry.clearQueuedAbort?.();
    entry.clearQueuedAbort = null;
    if (entry.settled) continue;
    if (entry.signal?.aborted) {
      settleHitl(entry, { allow: false, reason: "操作已被用户中止。" });
      return;
    }
    const modal = $("hitl-modal");
    if (!modal) {
      settleHitl(entry, { allow: false, reason: "无法弹出授权确认窗口" });
      return;
    }
    presentHitl(entry, modal);
    return;
  }
}

function presentHitl(entry, modal) {
  activeHitl = entry;
  const {
    toolName,
    args,
    reason,
    signal,
    timeoutSeconds,
    title,
    detail,
    approveLabel,
    session,
    sessionTitle,
    onRememberSession,
  } = entry;
  const allowRemember = entry.allowRemember !== false;
  const armMs = entry.armMs || 0;
  const descEl = $("hitl-desc");
  const cmdEl = $("hitl-cmd");
  const timerEl = $("hitl-timer");
  const rememberEl = $("hitl-session-remember");
  const btnApprove = $("btn-hitl-approve");
  const btnReject = $("btn-hitl-reject");
  const titleEl = $("hitl-title");

  if (descEl) descEl.textContent = reason || `模型申请执行特权操作: ${toolName}`;
  if (titleEl) titleEl.textContent = title || "特权操作需要授权";
  paintHitlSessionBadge(session, sessionTitle);
  $("hitl-session-label")?.classList.toggle("hidden", !allowRemember);
  let armTimer = null;
  if (btnApprove) {
    btnApprove.textContent = approveLabel || "允许执行";
    btnApprove.disabled = armMs > 0;
    if (armMs > 0) armTimer = setTimeout(() => { btnApprove.disabled = false; }, armMs);
  }
  const cmd = detail || args?.command || (toolName === "run_shell" ? "" : JSON.stringify(args, null, 2));
  if (cmd && cmdEl) {
    cmdEl.textContent = cmd;
    cmdEl.classList.remove("hidden");
  } else if (cmdEl) {
    cmdEl.classList.add("hidden");
  }

  if (rememberEl) rememberEl.checked = false;
  modal.classList.remove("hidden");

  let timeLeft = timeoutSeconds || 30;
  if (timerEl) timerEl.textContent = `${timeLeft}s`;

  let timerId = null;
  let tornDown = false;
  const onAbort = () => settleHitl(entry, { allow: false, reason: "操作已被用户中止。" });

  const onKeyDown = (e) => {
    if (e.isComposing || e.repeat) return;
    if (e.key === "Escape") {
      e.preventDefault();
      e.stopPropagation();
      settleHitl(entry, { allow: false, reason: "用户按 Esc 拒绝执行该特权操作。" });
    }
  };

  const teardown = () => {
    if (tornDown) return;
    tornDown = true;
    if (armTimer) clearTimeout(armTimer);
    if (timerId) clearInterval(timerId);
    btnApprove?.removeEventListener("click", handleApprove);
    btnReject?.removeEventListener("click", handleReject);
    signal?.removeEventListener("abort", onAbort);
    document.removeEventListener("keydown", onKeyDown);
  };
  entry.teardown = teardown;

  const handleApprove = () => {
    if (btnApprove?.disabled) return;
    if (allowRemember && rememberEl?.checked) {
      if (typeof onRememberSession === "function") onRememberSession();
      else {
        state.sessionHitlOverride = true;
        updateHitlBadge();
      }
    }
    settleHitl(entry, { allow: true });
  };

  const handleReject = () => {
    settleHitl(entry, { allow: false, reason: "用户在侧栏主动拒绝执行该特权操作。" });
  };

  btnApprove?.addEventListener("click", handleApprove);
  btnReject?.addEventListener("click", handleReject);
  document.addEventListener("keydown", onKeyDown);

  timerId = setInterval(() => {
    timeLeft -= 1;
    if (timeLeft <= 0) {
      settleHitl(entry, { allow: false, timedOut: true, reason: "授权超时未确认，操作已取消。" });
    } else if (timerEl) {
      timerEl.textContent = `${timeLeft}s`;
    }
  }, 1000);

  signal?.addEventListener("abort", onAbort, { once: true });
}

function showHitlModal(opts = {}) {
  const modal = $("hitl-modal");
  if (!modal && !hitlQueue.length && !activeHitl) {
    opts.onDecision?.({ allow: false, reason: "无法弹出授权确认窗口" });
    return;
  }
  if (opts.signal?.aborted) {
    opts.onDecision?.({ allow: false, reason: "操作已被用户中止。" });
    return;
  }
  const entry = { ...opts, settled: false };
  hitlQueue.push(entry);
  if (entry.session) setSessionAttention(entry.session, true);
  if (entry.signal) {
    const onQueuedAbort = () => {
      const idx = hitlQueue.indexOf(entry);
      if (idx === -1) return;
      hitlQueue.splice(idx, 1);
      if (entry.settled) return;
      entry.settled = true;
      try {
        entry.onDecision?.({ allow: false, reason: "操作已被用户中止。" });
      } catch (err) {
        console.error("[pagelens] hitl queue abort", err);
      }
      releaseHitlAttention(entry.session, entry);
    };
    entry.signal.addEventListener("abort", onQueuedAbort);
    entry.clearQueuedAbort = () => entry.signal.removeEventListener("abort", onQueuedAbort);
  }
  pumpHitlQueue();
}

function hitlMatchesSession(entry, sessionId) {
  if (!entry) return false;
  return entry.session?.id === sessionId
    || entry.sessionId === sessionId
    || entry.session === sessionId;
}

function hitlStaleForEpoch(entry, sessionId, newEpoch) {
  return hitlMatchesSession(entry, sessionId)
    && entry.turnEpoch != null
    && entry.turnEpoch < newEpoch;
}

function invalidateHitlForEpoch(sessionId, newEpoch) {
  const decision = { allow: false, superseded: true, reason: "指令已变更，已取消旧授权确认。" };
  const activeStale = Boolean(activeHitl && !activeHitl.settled && hitlStaleForEpoch(activeHitl, sessionId, newEpoch));
  if (activeStale) {
    const btnApprove = $("btn-hitl-approve");
    if (btnApprove) btnApprove.disabled = true;
    activeHitl.teardown?.();
  }

  const staleQueued = hitlQueue.filter((entry) => hitlStaleForEpoch(entry, sessionId, newEpoch));
  for (const entry of staleQueued) {
    const idx = hitlQueue.indexOf(entry);
    if (idx !== -1) hitlQueue.splice(idx, 1);
    if (entry.settled) continue;
    entry.settled = true;
    entry.clearQueuedAbort?.();
    entry.clearQueuedAbort = null;
    releaseHitlAttention(entry.session, entry);
    try {
      entry.onDecision?.(decision);
    } catch (err) {
      console.error("[pagelens] hitl decision", err);
    }
  }

  if (activeStale) settleHitl(activeHitl, decision);
}

export {
  updateHitlBadge,
  flagInjection,
  ingestTaint,
  capsuleFromMessages,
  showHitlModal,
  invalidateHitlForEpoch,
};
