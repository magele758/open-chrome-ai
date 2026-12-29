import { askJev } from "../jev.js";
import {
  buildJevRequest,
  evaluateJevConfidence,
  formatSnapshot,
  interpretJevAnswers,
  matchInputValue,
  snapshotFingerprint,
} from "../jev-actions.js";
import { detectInjection } from "../untrusted.js";
import { matchIrreversible } from "./trust/irreversible.js";
import { urlOrigin } from "./trust/tool-classes.js";

const ACTIONS = {
  CLICK: "click",
  TYPE_TEXT: "fill",
  SELECT: "select",
  SCROLL_DOWN: "scroll_down",
  SCROLL_UP: "scroll_up",
  WAIT: "wait",
};

function clampInt(value, min, max, fallback) {
  const number = Number(value ?? fallback);
  return Number.isNaN(number) ? fallback : Math.min(max, Math.max(min, Math.floor(number)));
}

function isAborted(error, signal) {
  return signal?.aborted || error?.name === "AbortError";
}

async function untilAborted(promise, signal) {
  if (!signal) return promise;
  let onAbort;
  const canceled = new Promise((_, reject) => {
    onAbort = () => reject(new DOMException("Aborted", "AbortError"));
    if (signal.aborted) onAbort();
    else signal.addEventListener("abort", onAbort, { once: true });
  });
  try {
    return await Promise.race([promise, canceled]);
  } finally {
    signal.removeEventListener("abort", onAbort);
  }
}

async function sleep(ms, signal) {
  let timer;
  const elapsed = new Promise((resolve) => { timer = setTimeout(resolve, ms); });
  try {
    await untilAborted(elapsed, signal);
  } finally {
    clearTimeout(timer);
  }
}

function shouldTryCdp(action, result) {
  if (result?.stale || result?.disabled || result?.covered) return false;
  if (action === "fill" && result?.ok !== false && result?.verified === false) return true;
  return (action === "click" || action === "fill") && result?.ok === false;
}

function isFillVerified(result, expectedValue = null) {
  const verified = result?.verified;
  if (verified === true) return true;
  if (verified && typeof verified === "object") {
    if (verified.focused !== true) return false;
    const expectedLen = expectedValue == null ? 0 : String(expectedValue).length;
    if (expectedLen === 0) return true;
    return Number(verified.valueLength) > 0 || Number(verified.textLength) > 0;
  }
  return false;
}

/** Run JEV decisions against fresh snapshots. Browser access is supplied by the caller. */
export async function runJevFastLoop({
  goal,
  inputs = {},
  maxSteps = 12,
  minConfidence = 0.6,
  maxControls = 80,
  maxTextChars = 1000,
  jevConfig,
  settings = {},
  allowedOrigins = null,
  takeSnapshot,
  askJevFn = askJev,
  performAction,
  fallbackCdpAction = null,
  resolveTextValue = null,
  checkStepSafety = null,
  waitForSettle = null,
  noteAction = null,
  onProgress = null,
  signal = null,
}) {
  maxSteps = clampInt(maxSteps, 1, 25, 12);
  maxControls = clampInt(maxControls, 20, 150, 80);
  maxTextChars = clampInt(maxTextChars, 200, 4000, 1000);
  const started = Date.now();
  const history = [];
  const usedInputKeys = new Set();
  const steps = [];
  const snapshotOptions = { limit: maxControls, textLimit: maxTextChars };
  let initialOrigin = null;
  let staleStreak = 0;
  let unchangedStreak = 0;
  let prevFingerprint = null;
  let lastSnap = null;
  let needsFinalSnapshot = false;
  let totalJevMs = 0;

  async function readSnapshot() {
    try {
      return await takeSnapshot(snapshotOptions);
    } catch (error) {
      if (isAborted(error, signal)) throw error;
      return null;
    }
  }

  function isStuck(fingerprint) {
    if (prevFingerprint === null) return false;
    unchangedStreak = fingerprint === prevFingerprint ? unchangedStreak + 1 : 0;
    prevFingerprint = null;
    return unchangedStreak >= 2;
  }

  async function isOriginAuthorized(url) {
    const origin = urlOrigin(url);
    if (!origin) return false;
    if (allowedOrigins instanceof Set) return allowedOrigins.has(origin);
    if (typeof allowedOrigins === "function") {
      try {
        return (await allowedOrigins(url)) === true;
      } catch (error) {
        if (isAborted(error, signal)) throw error;
        // A failing origin check cannot grant permission.
        return false;
      }
    }
    return false;
  }

  async function inspectSnapshotSafety(snap, { allowInitial = false } = {}) {
    const origin = urlOrigin(snap.url);
    if (initialOrigin === null && allowInitial) {
      if (allowedOrigins != null) {
        const allowed = await isOriginAuthorized(snap.url);
        if (signal?.aborted) return { aborted: true };
        if (!allowed) {
          return {
            needsConfirmation: true,
            safetyReason: "起始页面未获授权，需要人工确认。",
          };
        }
      }
      initialOrigin = origin;
    } else if (origin !== initialOrigin) {
      const allowed = await isOriginAuthorized(snap.url);
      if (signal?.aborted) return { aborted: true };
      if (!allowed) {
        return {
          needsConfirmation: true,
          safetyReason: "页面已跳转到未获授权的来源，需要人工确认。",
        };
      }
    }
    if (detectInjection(snap.text)) {
      return {
        needsConfirmation: true,
        safetyReason: "页面正文包含疑似提示词注入，需要人工确认。",
      };
    }
    return null;
  }

  async function finish(stopReason, details = {}) {
    let finalOverride = null;
    if (needsFinalSnapshot && stopReason !== "aborted" && !signal?.aborted) {
      try {
        const finalSnap = await readSnapshot();
        if (signal?.aborted) {
          stopReason = "aborted";
        } else if (finalSnap) {
          const safetyIssue = await inspectSnapshotSafety(finalSnap);
          if (safetyIssue?.aborted || signal?.aborted) {
            stopReason = "aborted";
          } else if (safetyIssue) {
            stopReason = "safety_brake";
            lastSnap = null;
            finalOverride = {
              finalUrl: finalSnap.url ?? null,
              finalTitle: null,
              finalPage: "",
              needsConfirmation: true,
              safetyReason: safetyIssue.safetyReason,
            };
          } else {
            lastSnap = finalSnap;
            if (stopReason === "max_steps" && isStuck(snapshotFingerprint(finalSnap))) stopReason = "stuck";
          }
        }
      } catch (error) {
        if (!isAborted(error, signal)) throw error;
        stopReason = "aborted";
      }
    }
    if (signal?.aborted) stopReason = "aborted";
    return {
      ok: stopReason === "done",
      stopReason,
      needsConfirmation: false,
      safetyReason: null,
      pendingDecision: null,
      steps,
      stepCount: steps.length,
      totalMs: Date.now() - started,
      totalJevMs,
      finalUrl: lastSnap?.url ?? null,
      finalTitle: lastSnap?.title ?? null,
      finalPage: formatSnapshot(lastSnap),
      note: null,
      ...(stopReason === "aborted" ? {} : { ...details, ...finalOverride }),
    };
  }

  try {
    for (let step = 1; step <= maxSteps; step += 1) {
      if (signal?.aborted) return finish("aborted");
      const snap = await readSnapshot();
      if (signal?.aborted) return finish("aborted");
      if (!snap) return finish("no_snapshot");
      needsFinalSnapshot = false;

      const safetyIssue = await inspectSnapshotSafety(snap, { allowInitial: true });
      if (safetyIssue?.aborted || signal?.aborted) return finish("aborted");
      if (safetyIssue) {
        return finish("safety_brake", {
          finalUrl: snap.url ?? null,
          finalTitle: null,
          finalPage: "",
          needsConfirmation: true,
          safetyReason: safetyIssue.safetyReason,
        });
      }
      lastSnap = snap;

      const fingerprint = snapshotFingerprint(snap);
      if (isStuck(fingerprint)) return finish("stuck");

      const { state, questions, space } = buildJevRequest(snap, goal, history, { compact: true, maxTextChars });
      const jevStarted = Date.now();
      let decision;
      let jevMs;
      try {
        // The default transport has its own timeout. Cancel the local wait as well.
        const answers = await untilAborted(askJevFn(jevConfig, { state, questions }, { signal }), signal);
        if (!signal?.aborted) decision = interpretJevAnswers(answers, space);
      } catch (error) {
        if (isAborted(error, signal)) throw error;
      } finally {
        jevMs = Date.now() - jevStarted;
        totalJevMs += jevMs;
      }
      if (signal?.aborted) return finish("aborted");
      if (!decision) {
        return finish("jev_error", { note: "JEV 未返回可执行的决策，请检查服务或改用其他页面工具。" });
      }

      const { operation, item, option } = decision;
      const label = option ? `${item.label} → ${option.label}` : (item?.label ?? "");
      function record({ ok, status, value = null, actionMs = 0, via = null, result }) {
        const progress = {
          step,
          maxSteps,
          operation,
          index: item?.index ?? null,
          label,
          value: item?.secret === true && value != null ? "••••" : value,
          confidence: decision.confidence,
          targetConfidence: decision.targetConfidence ?? null,
          jevMs,
          actionMs,
          ok,
          via,
          summaryLine: [`[${step}/${maxSteps}] ${operation}`, label, status].filter(Boolean).join(" · "),
        };
        steps.push({ ...progress, ...(result !== undefined ? { result } : {}) });
        onProgress?.(progress);
      }

      function pauseDecision(stopReason, details = {}) {
        record({ ok: false, status: details.safetyReason ?? stopReason });
        return finish(stopReason, { pendingDecision: decision, ...details });
      }

      if (operation === "DONE") {
        record({ ok: true });
        return finish("done", { note: "请核对最终页面的可见状态，确认目标是否完成。" });
      }
      if (operation === "BLOCKED") {
        record({ ok: false });
        return finish("blocked");
      }
      if (!evaluateJevConfidence(decision, { minConfidence }).confident) {
        return pauseDecision("low_confidence");
      }
      if (item?.secret === true) {
        return pauseDecision("safety_brake", { needsConfirmation: true, safetyReason: "密码输入框需要人工确认" });
      }

      const action = ACTIONS[operation];
      const hit = matchIrreversible("act_element", { action }, settings, { elementText: label, targetUrl: snap.url });
      if (hit) {
        return pauseDecision("safety_brake", { needsConfirmation: true, safetyReason: hit.reason, irreversibleId: hit.id });
      }
      if (checkStepSafety) {
        let verdict;
        try {
          verdict = await checkStepSafety({ goal, decision, snap, action, label, signal });
        } catch (error) {
          if (isAborted(error, signal)) throw error;
          verdict = { allow: false, reason: "步骤安全检查未完成，需要人工确认。" };
        }
        if (signal?.aborted) return pauseDecision("aborted");
        if (verdict?.allow === false) {
          return pauseDecision("safety_brake", {
            needsConfirmation: verdict.needsConfirmation ?? true,
            safetyReason: verdict.reason ?? null,
          });
        }
      }

      let value = option?.value ?? null;
      let matchedInput;
      let newlyUsedInput = false;
      if (action === "fill") {
        matchedInput = matchInputValue(item, inputs, usedInputKeys);
        if (matchedInput.matched) {
          value = matchedInput.value;
          newlyUsedInput = !usedInputKeys.has(matchedInput.key);
          usedInputKeys.add(matchedInput.key);
        } else if (resolveTextValue) {
          try {
            value = await resolveTextValue({ goal, item, snap, steps, signal });
          } catch (error) {
            if (isAborted(error, signal)) throw error;
            return pauseDecision("needs_input", { note: "文本补全失败，请提供要填写的值。" });
          }
        }
        if (signal?.aborted) return pauseDecision("aborted");
        if (value == null || value === "") return pauseDecision("needs_input");
      }

      if (signal?.aborted) return pauseDecision("aborted");
      const actionStarted = Date.now();
      let result;
      let via = action === "wait" ? null : "synthetic";
      try {
        if (action === "wait") {
          await sleep(350, signal);
          result = { ok: true, action: "wait" };
        } else {
          needsFinalSnapshot = true;
          result = await performAction({ item: item ?? null, option: option ?? null, action, value, submit: false });
          if (!signal?.aborted && fallbackCdpAction && shouldTryCdp(action, result)) {
            try {
              const fallback = await fallbackCdpAction({ item, action, value });
              const verifiedOk = action !== "fill" || isFillVerified(fallback, value);
              if (fallback?.ok === true && !fallback.stale && !fallback.disabled && !fallback.covered && verifiedOk) {
                result = fallback;
                via = "cdp";
              }
            } catch (error) {
              if (isAborted(error, signal)) throw error;
              // Keep the synthetic result when CDP cannot recover.
            }
          }
        }
      } catch (error) {
        if (isAborted(error, signal)) {
          record({ ok: false, status: "aborted", value, actionMs: Date.now() - actionStarted, via, result });
          return finish("aborted");
        }
        result = { ok: false, error: "页面动作执行失败。" };
      }
      const actionMs = Date.now() - actionStarted;
      const stale = result?.stale === true;
      const unverifiedFill = action === "fill" && result?.verified === false;
      const ok = !stale && result?.ok !== false && !unverifiedFill;
      const entry = { action, text: label, ok };
      history.push(entry);
      if (history.length > 10) history.shift();
      noteAction?.(entry);

      if (stale) {
        needsFinalSnapshot = false;
        if (newlyUsedInput) usedInputKeys.delete(matchedInput.key);
        staleStreak += 1;
        record({ ok, status: "stale", value, actionMs, via, result });
        if (staleStreak <= 2) continue;
        return finish("action_failed");
      }
      staleStreak = 0;
      if (!ok) {
        record({ ok, status: "action_failed", value, actionMs, via, result });
        return finish("action_failed");
      }
      if (action !== "wait") prevFingerprint = fingerprint;

      if (!signal?.aborted) {
        try {
          if (waitForSettle) await waitForSettle({ prevSnap: snap, action, result, signal });
          else await sleep(120, signal);
        } catch (error) {
          record({ ok, value, actionMs, via, result });
          if (isAborted(error, signal)) return finish("aborted");
          return finish("action_failed", { note: "动作已执行，页面状态等待失败，请查看最终快照。" });
        }
      }
      record({ ok, value, actionMs, via, result });
    }
    return finish("max_steps");
  } catch (error) {
    if (isAborted(error, signal)) return finish("aborted");
    throw error;
  }
}
