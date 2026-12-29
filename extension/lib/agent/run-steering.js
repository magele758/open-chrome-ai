/**
 * Mid-run steering: detect narrowing/stop phrases and coordinate turn epochs.
 *
 * A steer accepted before trySealCompletion() must beat completion. Epoch abort
 * is a child of the outer hard-stop signal and never aborts that outer signal.
 */

const ACTION_ORDER = Object.freeze([
  "navigate",
  "input",
  "publish",
  "send",
  "download",
  "upload",
  "shell",
  "write",
  "clipboard",
  "close",
  "delete",
  "settings",
  "automation",
  "parallel",
  "purchase",
  "delegate_external",
]);

const STOP_REVOKE = Object.freeze(["publish", "send", "upload", "shell", "delete", "purchase"]);

const NO_NARROW = Object.freeze({
  narrow: false,
  clearApprovedOrigins: false,
  revokeActions: Object.freeze([]),
});

const EN_NEG = String.raw`(?:do\s+not|don['’]?t)`;
const EN_PUBLISH_RE = new RegExp(String.raw`\b${EN_NEG}\s+publish\b`, "i");
const EN_SEND_RE = new RegExp(String.raw`\b${EN_NEG}\s+send\b`, "i");
const EN_DELETE_RE = new RegExp(String.raw`\b${EN_NEG}\s+delete\b`, "i");
const EN_STOP_RE = /\b(?:stop|cancel)\b/i;
const EN_SWITCH_SITE_RE = /\b(?:switch|change)(?:\s+the)?\s+site\b/i;

const ZH_SEND_NEG_RE = /(?:别|不要|别再|不要再)\s*发送/;
const ZH_PUBLISH_NEG_RE = /(?:别|不要|别再|不要再)\s*(?:发布|发表)/;
const ZH_FA_NEG_RE = /(?:别|不要|别再|不要再)\s*发(?!布|表|送)/;
const ZH_DELETE_NEG_RE = /(?:别|不要|别再|不要再)\s*删(?:除)?/;
const ZH_SWITCH_SITE_RE = /换(?:一)?个?站点|换站点/;
const ZH_CANCEL_RE = /取消/;
const ZH_STOP_WORD_RE = /停止|停下|停一下|停一停/;
const ZH_STOP_TOKEN_RE = /(?:^|[^\u4e00-\u9fff])停(?:$|[^\u4e00-\u9fff])/;

const TERMINAL_PHASES = new Set(["stopping", "stopped"]);

function asText(value) {
  if (value == null) return "";
  return String(value);
}

function orderedRevoke(names) {
  const wanted = new Set(names);
  return ACTION_ORDER.filter((name) => wanted.has(name));
}

function hasChineseStop(text) {
  return ZH_STOP_WORD_RE.test(text) || ZH_STOP_TOKEN_RE.test(text);
}

function copySteer(steer) {
  return {
    id: steer.id,
    text: steer.text,
    source: steer.source,
    utteranceSeq: steer.utteranceSeq,
    captureId: steer.captureId,
  };
}

function missingId(id) {
  return id == null || id === "";
}

/**
 * Detect explicit negation / stop / narrowing phrases.
 * @param {unknown} text
 * @returns {{ narrow: boolean, clearApprovedOrigins: boolean, revokeActions: string[] }}
 */
export function shouldNarrowCapsuleOnSteer(text) {
  const raw = asText(text);
  if (!raw.trim()) return { ...NO_NARROW, revokeActions: [] };

  const revoke = [];
  let matched = false;

  const sendNeg = ZH_SEND_NEG_RE.test(raw) || EN_SEND_RE.test(raw);
  const publishNeg = ZH_PUBLISH_NEG_RE.test(raw) || EN_PUBLISH_RE.test(raw);
  const faNeg = ZH_FA_NEG_RE.test(raw);
  const deleteNeg = ZH_DELETE_NEG_RE.test(raw) || EN_DELETE_RE.test(raw);
  const switchSite = ZH_SWITCH_SITE_RE.test(raw) || EN_SWITCH_SITE_RE.test(raw);
  const stop = ZH_CANCEL_RE.test(raw) || hasChineseStop(raw) || EN_STOP_RE.test(raw);

  if (publishNeg || faNeg) {
    matched = true;
    revoke.push("publish");
  }
  if (sendNeg || faNeg) {
    matched = true;
    revoke.push("send");
  }
  if (deleteNeg) {
    matched = true;
    revoke.push("delete");
  }
  if (switchSite) {
    matched = true;
    revoke.push("navigate");
  }
  if (stop) {
    matched = true;
    revoke.push(...STOP_REVOKE);
  }

  if (!matched) return { ...NO_NARROW, revokeActions: [] };
  return {
    narrow: true,
    clearApprovedOrigins: true,
    revokeActions: orderedRevoke(revoke),
  };
}

/**
 * @param {{
 *   sessionId?: unknown,
 *   runNonce?: unknown,
 *   outerSignal?: AbortSignal | null,
 *   maxQueueSize?: number,
 *   onEpochChange?: (epoch: number, steer: object) => void,
 *   onPhaseChange?: (phase: string) => void,
 * }} [options]
 */
export function createRunSteeringController({
  sessionId,
  runNonce,
  outerSignal,
  maxQueueSize = 8,
  onEpochChange,
  onPhaseChange,
} = {}) {
  const queueLimit = Number.isFinite(maxQueueSize) && maxQueueSize > 0 ? Math.floor(maxQueueSize) : 8;

  let turnEpoch = 1;
  let phase = "idle";
  let sealed = false;
  let hardStopped = false;
  /** @type {Array<{ id: unknown, text: string, source: unknown, utteranceSeq: unknown, captureId: unknown }>} */
  const pendingSteers = [];
  const acceptedIds = new Set();
  /** @type {AbortController | null} */
  let epochChild = null;
  /** @type {null | (() => void)} */
  let unlinkOuter = null;

  function emitPhase(next) {
    if (phase === next) return;
    phase = next;
    try {
      onPhaseChange?.(phase);
    } catch {
      /* callback errors must not break steering */
    }
  }

  function emitEpoch(epoch, steer) {
    try {
      onEpochChange?.(epoch, steer);
    } catch {
      /* callback errors must not break steering */
    }
  }

  function isTerminal() {
    return hardStopped || TERMINAL_PHASES.has(phase) || Boolean(outerSignal?.aborted);
  }

  function abortEpochChild() {
    if (unlinkOuter) {
      try {
        unlinkOuter();
      } catch {
        /* ignore */
      }
      unlinkOuter = null;
    }
    if (epochChild && !epochChild.signal.aborted) {
      try {
        epochChild.abort();
      } catch {
        /* ignore */
      }
    }
  }

  function abortedSignal() {
    const ctrl = new AbortController();
    ctrl.abort();
    return ctrl.signal;
  }

  function linkChildToOuter(child) {
    if (!outerSignal) return () => {};
    if (outerSignal.aborted) {
      child.abort();
      return () => {};
    }
    const onOuterAbort = () => {
      try {
        child.abort();
      } catch {
        /* ignore */
      }
    };
    outerSignal.addEventListener("abort", onOuterAbort, { once: true });
    return () => {
      try {
        outerSignal.removeEventListener("abort", onOuterAbort);
      } catch {
        /* ignore */
      }
    };
  }

  function liveChild() {
    return Boolean(epochChild && !epochChild.signal.aborted);
  }

  function submitSteer({ id, text, source = "text", utteranceSeq = null, captureId = null } = {}) {
    const raw = asText(text);
    if (!raw.trim()) return { accepted: false, reason: "empty_text" };
    if (missingId(id)) return { accepted: false, reason: "missing_id" };
    if (isTerminal()) return { accepted: false, reason: "stopped" };
    if (sealed) return { accepted: false, reason: "sealed" };
    if (acceptedIds.has(id) || pendingSteers.some((item) => item.id === id)) {
      return { accepted: false, reason: "duplicate" };
    }
    if (pendingSteers.length >= queueLimit) return { accepted: false, reason: "full" };

    const steer = {
      id,
      text: raw,
      source,
      utteranceSeq,
      captureId,
    };
    pendingSteers.push(steer);
    acceptedIds.add(id);
    turnEpoch += 1;
    emitPhase("quiescing");
    abortEpochChild();
    emitEpoch(turnEpoch, copySteer(steer));
    return {
      accepted: true,
      id,
      epoch: turnEpoch,
      shouldNarrowCapsule: shouldNarrowCapsuleOnSteer(raw),
    };
  }

  function beginEpoch() {
    if (hardStopped || TERMINAL_PHASES.has(phase)) {
      abortEpochChild();
      return { epoch: turnEpoch, signal: abortedSignal() };
    }

    abortEpochChild();
    const child = new AbortController();
    epochChild = child;
    unlinkOuter = linkChildToOuter(child);
    emitPhase("active");
    return { epoch: turnEpoch, signal: child.signal };
  }

  function drainPendingSteers() {
    emitPhase("injecting");
    const drained = pendingSteers.splice(0, pendingSteers.length).map(copySteer);
    return drained;
  }

  function trySealCompletion() {
    if (pendingSteers.length === 0) {
      sealed = true;
      return { sealed: true };
    }
    return { sealed: false, pendingCount: pendingSteers.length };
  }

  function requestHardStop(_reason) {
    if (phase !== "stopped") emitPhase("stopping");
    abortEpochChild();
    hardStopped = true;
    const remaining = pendingSteers.splice(0, pendingSteers.length).map(copySteer);
    return remaining;
  }

  function markStopped() {
    emitPhase("stopped");
    abortEpochChild();
  }

  function setWaitingDialog(waiting) {
    if (hardStopped || TERMINAL_PHASES.has(phase)) return;
    if (waiting) {
      emitPhase("waiting_dialog");
      return;
    }
    if (pendingSteers.length > 0) {
      emitPhase("quiescing");
      return;
    }
    if (liveChild()) {
      emitPhase("active");
      return;
    }
    emitPhase("idle");
  }

  function getState() {
    return {
      sessionId,
      runNonce,
      turnEpoch,
      phase,
      pendingSteers: pendingSteers.map(copySteer),
      sealed,
      hardStopped,
      pendingCount: pendingSteers.length,
    };
  }

  return {
    submitSteer,
    beginEpoch,
    drainPendingSteers,
    trySealCompletion,
    requestHardStop,
    markStopped,
    setWaitingDialog,
    getState,
  };
}
