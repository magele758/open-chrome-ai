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

function createAbortError() {
  const error = new Error("Aborted");
  error.name = "AbortError";
  error.code = "ABORT_ERR";
  return error;
}

function isAborted(error, signal) {
  return Boolean(signal?.aborted || error?.name === "AbortError" || error?.code === "ABORT_ERR");
}

function extractActionDiagnostics(...sources) {
  let cleanupReceipt;
  let inputStateUnknown = false;
  for (const source of sources) {
    if (!source || typeof source !== "object") continue;
    if (cleanupReceipt === undefined && source.cleanupReceipt) {
      cleanupReceipt = source.cleanupReceipt;
    }
    if (source.inputStateUnknown === true) {
      inputStateUnknown = true;
    }
  }
  return {
    ...(cleanupReceipt ? { cleanupReceipt } : {}),
    ...(inputStateUnknown ? { inputStateUnknown: true } : {}),
  };
}

async function untilAborted(promise, signal) {
  const tracked = Promise.resolve(promise);
  if (!signal) return tracked;
  tracked.catch(() => {});
  if (signal.aborted) throw createAbortError();
  let onAbort;
  const canceled = new Promise((_, reject) => {
    onAbort = () => reject(createAbortError());
    signal.addEventListener("abort", onAbort, { once: true });
  });
  try {
    return await Promise.race([tracked, canceled]);
  } finally {
    signal.removeEventListener("abort", onAbort);
  }
}

async function sleep(ms, signal) {
  if (signal?.aborted) throw createAbortError();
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

function isFillVerified(result) {
  const verified = result?.verified;
  if (verified === true) return true;
  if (verified && typeof verified === "object") {
    return verified.focused === true && verified.matchesTarget === true && verified.valueMatches === true;
  }
  return false;
}

function detectSnapshotInjection(snap) {
  if (!snap) return null;
  for (const [source, value] of [
    ["页面标题", snap.title],
    ["页面地址", snap.url],
    ["页面正文", snap.text],
  ]) {
    if (value && detectInjection(value)) return source;
  }
  for (const url of Object.values(snap.frameUrls || {})) {
    if (url && detectInjection(url)) return "子帧地址";
  }
  for (const item of snap.items || []) {
    if (item?.label && detectInjection(item.label)) return "控件标签";
    if (item?.value && detectInjection(item.value)) return "控件值";
    if (item?.role && detectInjection(item.role)) return "控件角色";
    for (const option of item?.options || []) {
      if (option?.label && detectInjection(option.label)) return "控件选项";
      if (option?.value && detectInjection(option.value)) return "控件选项";
    }
  }
  return null;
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
  let lastUnobservedClick = null;
  let lastSnap = null;
  let needsFinalSnapshot = false;
  let totalJevMs = 0;
  const retriedBlockedFingerprints = new Set();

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

  async function isSubframeAuthorized(frameUrl) {
    const origin = urlOrigin(frameUrl);
    if (!origin) return false;
    if (allowedOrigins != null) return isOriginAuthorized(frameUrl);
    return origin === initialOrigin;
  }

  async function sanitizeSnapshotFrames(snap) {
    const topFrameId = snap.topFrameId ?? 0;
    const frameUrls = snap.frameUrls && typeof snap.frameUrls === "object" ? snap.frameUrls : null;
    const frameTexts = Array.isArray(snap.frameTexts) ? snap.frameTexts : null;
    const candidateIds = new Set();
    for (const item of snap.items || []) {
      if ((item?.frameId ?? topFrameId) !== topFrameId) candidateIds.add(item.frameId);
    }
    if (frameUrls) {
      for (const rawId of Object.keys(frameUrls)) {
        const id = Number(rawId);
        if (id !== topFrameId) candidateIds.add(id);
      }
    }
    if (frameTexts) {
      for (const entry of frameTexts) {
        if ((entry?.frameId ?? topFrameId) !== topFrameId) candidateIds.add(entry.frameId);
      }
    }
    if (!candidateIds.size) return { snap };

    const authByFrame = new Map();
    for (const id of candidateIds) {
      const textEntryUrl = frameTexts?.find((entry) => entry?.frameId === id)?.url;
      const itemUrl = (snap.items || []).find((item) => item?.frameId === id && item?.frameUrl)?.frameUrl;
      const url = frameUrls?.[id] || itemUrl || textEntryUrl || "";
      const allowed = await isSubframeAuthorized(url);
      if (signal?.aborted) return { aborted: true };
      authByFrame.set(id, allowed);
    }
    const hasBlocked = [...authByFrame.values()].some((ok) => !ok);
    if (!hasBlocked) return { snap };
    if (!frameTexts && Number(snap.subframes) > 0) {
      return {
        needsConfirmation: true,
        safetyReason: "页面包含未获授权或来源不明的子帧，需要人工确认。",
      };
    }
    const keptItems = (snap.items || []).filter((item) => {
      const id = item?.frameId ?? topFrameId;
      return id === topFrameId || authByFrame.get(id) === true;
    });
    const keptFrameUrls = frameUrls
      ? Object.fromEntries(
          Object.entries(frameUrls).filter(([rawId]) => {
            const id = Number(rawId);
            return id === topFrameId || authByFrame.get(id) === true;
          }),
        )
      : undefined;
    let keptText = snap.text || "";
    let keptFrameTexts;
    if (frameTexts) {
      keptFrameTexts = frameTexts.filter((entry) => {
        const id = entry?.frameId ?? topFrameId;
        return id === topFrameId || authByFrame.get(id) === true;
      });
      keptText = keptFrameTexts
        .map((entry) => (entry.frameId === topFrameId ? entry.text : `[iframe ${entry.frameId}] ${entry.text}`))
        .join("\n");
    }
    const keptSubframeCount = [...authByFrame.values()].filter(Boolean).length;
    return {
      snap: {
        ...snap,
        items: keptItems,
        text: keptText,
        subframes: keptSubframeCount,
        ...(keptFrameUrls ? { frameUrls: keptFrameUrls } : {}),
        ...(keptFrameTexts ? { frameTexts: keptFrameTexts } : {}),
      },
    };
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
    const frameCheck = await sanitizeSnapshotFrames(snap);
    if (frameCheck.aborted || frameCheck.needsConfirmation) return frameCheck;
    const sanitized = frameCheck.snap;
    const injectionSource = detectSnapshotInjection(sanitized);
    if (injectionSource) {
      return {
        needsConfirmation: true,
        safetyReason: `${injectionSource}包含疑似提示词注入，需要人工确认。`,
      };
    }
    return { snap: sanitized };
  }

  async function finish(stopReason, details = {}) {
    let finalOverride = null;
    if (needsFinalSnapshot && stopReason !== "aborted" && !signal?.aborted) {
      try {
        const finalSnap = await readSnapshot();
        if (signal?.aborted) {
          stopReason = "aborted";
        } else if (finalSnap) {
          const safetyCheck = await inspectSnapshotSafety(finalSnap);
          if (safetyCheck?.aborted || signal?.aborted) {
            stopReason = "aborted";
          } else if (safetyCheck?.needsConfirmation) {
            stopReason = "safety_brake";
            lastSnap = null;
            finalOverride = {
              finalUrl: finalSnap.url ?? null,
              finalTitle: null,
              finalPage: "",
              needsConfirmation: true,
              safetyReason: safetyCheck.safetyReason,
            };
          } else {
            lastSnap = safetyCheck.snap;
            if (stopReason === "max_steps" && isStuck(snapshotFingerprint(lastSnap))) stopReason = "stuck";
          }
        }
      } catch (error) {
        if (!isAborted(error, signal)) throw error;
        stopReason = "aborted";
      }
    }
    if (signal?.aborted) stopReason = "aborted";
    const extra = stopReason === "aborted"
      ? extractActionDiagnostics(details)
      : { ...details, ...finalOverride };
    const { needsConfirmation, ...restExtra } = extra;
    return {
      ok: stopReason === "done",
      stopReason,
      needsConfirmation: Boolean(needsConfirmation),
      safetyReason: null,
      pendingDecision: null,
      steps,
      stepCount: steps.length,
      completedSteps: steps.filter((s) => s.ok === true).length,
      totalMs: Date.now() - started,
      totalJevMs,
      finalUrl: lastSnap?.url ?? null,
      finalTitle: lastSnap?.title ?? null,
      finalPage: formatSnapshot(lastSnap),
      note: null,
      ...restExtra,
    };
  }

  try {
    for (let step = 1; step <= maxSteps; step += 1) {
      if (signal?.aborted) return finish("aborted");
      const rawSnap = await readSnapshot();
      if (signal?.aborted) return finish("aborted");
      if (!rawSnap) return finish("no_snapshot");
      needsFinalSnapshot = false;

      const safetyCheck = await inspectSnapshotSafety(rawSnap, { allowInitial: true });
      if (safetyCheck?.aborted || signal?.aborted) return finish("aborted");
      if (safetyCheck?.needsConfirmation) {
        return finish("safety_brake", {
          finalUrl: rawSnap.url ?? null,
          finalTitle: null,
          finalPage: "",
          needsConfirmation: true,
          safetyReason: safetyCheck.safetyReason,
        });
      }
      const snap = safetyCheck.snap;
      lastSnap = snap;

      const fingerprint = snapshotFingerprint(snap);
      if (isStuck(fingerprint)) return finish("stuck");

      const { state, questions, space } = buildJevRequest(snap, goal, history, { compact: true, maxTextChars });
      const jevStarted = Date.now();
      let decision;
      let jevError = null;
      let jevMs;
      try {
        // The default transport has its own timeout. Cancel the local wait as well.
        const answers = await untilAborted(askJevFn(jevConfig, { state, questions }, { signal }), signal);
        if (!signal?.aborted) decision = interpretJevAnswers(answers, space);
      } catch (error) {
        if (isAborted(error, signal)) throw error;
        jevError = error;
      } finally {
        jevMs = Date.now() - jevStarted;
        totalJevMs += jevMs;
      }
      if (signal?.aborted) return finish("aborted");
      if (!decision) {
        return finish("error", {
          note: "JEV 未返回可执行的决策，请检查服务或改用其他页面工具。",
          ...(jevError ? { error: jevError?.message || String(jevError) } : {}),
        });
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
        const safetyNote =
          stopReason === "safety_brake" && details.needsConfirmation !== false && !details.note
            ? { note: "已触发安全刹车，请直接向用户说明待确认的高风险操作并等待明确授权，不要在同一轮改用其他工具继续点击或提交。" }
            : {};
        return finish(stopReason, { pendingDecision: decision, ...safetyNote, ...details });
      }

      if (operation === "DONE") {
        record({ ok: true });
        return finish("done", { note: "请核对最终页面的可见状态，确认目标是否完成。" });
      }
      if (operation === "BLOCKED") {
        // 刚点开懒加载弹窗（如 React.lazy 富文本编辑器）时外壳先出现、编辑区稍后挂载，
        // 若 JEV 返回低置信度 BLOCKED，原地短暂等待一次再重读快照，避免误判卡死。
        if (steps.length > 0 && decision.confidence < minConfidence && !retriedBlockedFingerprints.has(fingerprint)) {
          retriedBlockedFingerprints.add(fingerprint);
          await sleep(1200, signal);
          if (signal?.aborted) return finish("aborted");
          continue;
        }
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
        const soleEditable = Object.keys(space.targets?.TYPE_TEXT || {}).length === 1;
        matchedInput = matchInputValue(item, inputs, usedInputKeys, { soleEditable });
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

      if (item && (item.frameId ?? (snap.topFrameId ?? 0)) !== (snap.topFrameId ?? 0)) {
        const targetFrameUrl = item.frameUrl || snap.frameUrls?.[item.frameId] || "";
        const frameAllowed = await isSubframeAuthorized(targetFrameUrl);
        if (signal?.aborted) return pauseDecision("aborted");
        if (!frameAllowed) {
          return pauseDecision("safety_brake", {
            needsConfirmation: true,
            safetyReason: "目标控件所在子帧未获授权，需要人工确认。",
          });
        }
      }

      if (signal?.aborted) return pauseDecision("aborted");
      const actionStarted = Date.now();
      const clickKey = action === "click" && item ? `${item.frameId ?? 0}:${item.node ?? ""}:${label}` : "";
      const retryUnobservedClickViaCdp = Boolean(
        action === "click"
        && fallbackCdpAction
        && lastUnobservedClick
        && lastUnobservedClick.fingerprint === fingerprint
        && lastUnobservedClick.key === clickKey,
      );
      let result;
      let fallbackResult = null;
      let via = action === "wait" ? null : (retryUnobservedClickViaCdp ? "cdp" : "synthetic");
      const signalOpt = signal ? { signal } : {};
      try {
        if (action === "wait") {
          await sleep(1800, signal);
          result = { ok: true, action: "wait" };
        } else if (retryUnobservedClickViaCdp) {
          needsFinalSnapshot = true;
          lastUnobservedClick = null;
          result = await fallbackCdpAction({ item, action: "click", value: null, ...signalOpt });
          if (signal?.aborted) {
            record({ ok: false, status: "aborted", value, actionMs: Date.now() - actionStarted, via, result });
            return finish("aborted", extractActionDiagnostics(result));
          }
        } else {
          needsFinalSnapshot = true;
          result = await performAction({ item: item ?? null, option: option ?? null, action, value, submit: false, ...signalOpt });
          if (signal?.aborted) {
            record({ ok: false, status: "aborted", value, actionMs: Date.now() - actionStarted, via, result });
            return finish("aborted", extractActionDiagnostics(result));
          }
          if (fallbackCdpAction && shouldTryCdp(action, result)) {
            try {
              const fallback = await fallbackCdpAction({ item, action, value, ...signalOpt });
              fallbackResult = fallback;
              if (signal?.aborted) {
                record({ ok: false, status: "aborted", value, actionMs: Date.now() - actionStarted, via, result: fallback });
                return finish("aborted", extractActionDiagnostics(fallback, result));
              }
              const verifiedOk = action !== "fill" || isFillVerified(fallback);
              if (fallback?.ok === true && !fallback.stale && !fallback.disabled && !fallback.covered && verifiedOk) {
                result = fallback;
                via = "cdp";
              }
            } catch (error) {
              if (isAborted(error, signal)) throw error;
              fallbackResult = error;
              // Keep the synthetic result when CDP cannot recover.
            }
          }
        }
      } catch (error) {
        if (isAborted(error, signal)) {
          record({ ok: false, status: "aborted", value, actionMs: Date.now() - actionStarted, via, result });
          return finish("aborted", extractActionDiagnostics(error, fallbackResult, result));
        }
        result = { ok: false, error: "页面动作执行失败。", ...extractActionDiagnostics(error) };
      }
      if (action === "click" && via === "synthetic" && result?.ok !== false) {
        lastUnobservedClick = { fingerprint, key: clickKey };
      } else {
        lastUnobservedClick = null;
      }
      if (signal?.aborted) {
        record({ ok: false, status: "aborted", value, actionMs: Date.now() - actionStarted, via, result });
        return finish("aborted", extractActionDiagnostics(fallbackResult, result));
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
        return finish("action_failed", extractActionDiagnostics(fallbackResult, result));
      }
      staleStreak = 0;
      if (!ok) {
        record({ ok, status: "action_failed", value, actionMs, via, result });
        return finish("action_failed", extractActionDiagnostics(fallbackResult, result));
      }
      if (action !== "wait") prevFingerprint = fingerprint;

      if (!signal?.aborted) {
        try {
          if (waitForSettle) await waitForSettle({ prevSnap: snap, action, result, signal });
          else await sleep(120, signal);
        } catch (error) {
          record({ ok, value, actionMs, via, result });
          if (isAborted(error, signal)) return finish("aborted", extractActionDiagnostics(error, fallbackResult, result));
          return finish("action_failed", {
            note: "动作已执行，页面状态等待失败，请查看最终快照。",
            ...extractActionDiagnostics(error, fallbackResult, result),
          });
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
