/**
 * 基于 chrome.debugger（CDP）的可信输入工具：真实点击/悬停/拖拽/组合键/文件上传/对话框/整页截图。
 * 页面里合成的 DOM 事件是 untrusted，很多网站会忽略；这里发的是浏览器级输入事件。
 */

import { dragMoveDelays, dragMoveEvents, keyEvents, mouseClickEvents } from "../cdp-input.js";
import { inject, injectFrames, toToolText } from "../chrome.js";
import { requireOptionalFeature } from "../optional-permissions.js";
import { checkStates } from "./page-fns.js";
import { iframeRect, inspectActiveTarget, inspectPointTarget, locateElement } from "./page-snapshot.js";

const MAX_SHOT_HEIGHT = 16000;
const MAX_BATCH_STEPS = 60;
const MAX_DRAG_SAMPLES = 60;
const BATCH_OPS = ["click", "hover", "drag", "keys", "type", "wait"];
const MOUSE_BUTTONS = ["left", "right", "middle"];
const inputTurns = new WeakMap();
const DIALOG_GUARDED = new Set([
  "click",
  "fill",
  "select_option",
  "press_key",
  "run_js",
  "act_element",
  "jev_next_action",
  "jev_run_task",
  "paste_into_page",
  "trusted_click",
  "set_checks",
  "hover",
  "trusted_type",
  "press_keys",
  "drag_drop",
  "input_batch",
  "upload_file",
]);

const CDP_INPUT_TOOLS = new Set([
  "trusted_click",
  "set_checks",
  "hover",
  "trusted_type",
  "press_keys",
  "drag_drop",
  "input_batch",
  "upload_file",
]);

function isDebuggerBusy(err) {
  return err?.code === "DEBUGGER_BUSY" || /already attached|已被 DevTools 或其他调试器占用|Another debugger is already attached/i.test(err?.message || "");
}

function asToolError(err) {
  if (isDebuggerBusy(err)) throw err;
  return toToolText({ ok: false, error: err?.message || String(err) });
}

function isPurePoint(spec) {
  return spec?.x != null && spec?.y != null && spec?.index == null && !spec?.selector && !spec?.text;
}

/** 注入页面，校验当前焦点控件是否就是目标控件且值/文本匹配预期。必须自包含。 */
export function readFocusedField(spec) {
  const o = spec || {};
  const clean = (s) => String(s || "").replace(/\s+/g, " ").trim();
  const visible = (node) => {
    const st = getComputedStyle(node);
    if (st.display === "none" || st.visibility === "hidden" || Number(st.opacity) === 0) return false;
    const r = node.getBoundingClientRect();
    return r.width > 0 && r.height > 0;
  };
  const collect = (selector, alwaysWalkShadow = false) => {
    const out = [...document.querySelectorAll(selector)];
    if (!alwaysWalkShadow && out.some(visible)) return out;
    const walk = (root) => {
      for (const host of root.querySelectorAll("*")) {
        if (!host.shadowRoot) continue;
        out.push(...host.shadowRoot.querySelectorAll(selector));
        walk(host.shadowRoot);
      }
    };
    walk(document);
    return out;
  };

  let el = document.activeElement;
  while (el?.shadowRoot?.activeElement) {
    el = el.shadowRoot.activeElement;
  }
  if (!el || el === document.body || el === document.documentElement) {
    return { focused: false, valueLength: 0, textLength: 0, matchesTarget: false, valueMatches: false };
  }
  const hasValue = "value" in el && (el.tagName === "INPUT" || el.tagName === "TEXTAREA" || el.tagName === "SELECT");
  const editableAttr = el.getAttribute?.("contenteditable");
  const isRichText = !hasValue && Boolean(el.isContentEditable || (editableAttr != null && String(editableAttr).toLowerCase() !== "false"));
  const value = hasValue ? String(el.value ?? "") : "";
  const text = isRichText ? String(el.innerText ?? el.textContent ?? "") : "";
  const result = { focused: true, valueLength: value.length, textLength: text.length };

  let target = null;
  let hasTargetSpec = false;
  if (o.node != null) {
    hasTargetSpec = true;
    const cache = window.__pagelensSnap;
    if (o.expectedGeneration == null || Number(o.expectedGeneration) === Number(cache?.generation)) {
      const candidate = cache?.nodes?.get(Number(o.node));
      if (candidate && candidate.isConnected) target = candidate;
    }
  } else if (o.selector) {
    hasTargetSpec = true;
    try {
      const nodes = collect(String(o.selector)).filter(visible);
      const nth = o.nth != null && o.nth !== "" ? Number(o.nth) : 0;
      if (Number.isInteger(nth) && nth >= 0 && nth < nodes.length) target = nodes[nth];
    } catch {
      target = null;
    }
  } else if (o.text) {
    hasTargetSpec = true;
    const needle = clean(o.text).toLowerCase();
    const nodes = collect("a, button, [role='button'], input, textarea, select, label, summary, [role='link'], [role='tab'], [role='menuitem'], [onclick]", true)
      .filter(visible)
      .filter((n) => {
        const t = clean(`${n.innerText || ""} ${n.value || ""} ${n.getAttribute("aria-label") || ""} ${n.getAttribute("placeholder") || ""}`).toLowerCase();
        return t === needle || t.includes(needle);
      });
    const nth = o.nth != null && o.nth !== "" ? Number(o.nth) : 0;
    if (Number.isInteger(nth) && nth >= 0 && nth < nodes.length) target = nodes[nth];
  }

  if (hasTargetSpec) {
    const matchesTarget = Boolean(target && el === target);
    result.matchesTarget = matchesTarget;
    if ("expectedValue" in o) {
      const actual = hasValue ? value : text;
      const expected = String(o.expectedValue ?? "");
      const norm = (s) => (isRichText ? s.replace(/\r\n/g, "\n").trim() : s);
      const a = norm(actual);
      const e = norm(expected);
      result.valueMatches = matchesTarget && (hasValue || isRichText) && (o.clear ? a === e : a.includes(e));
    } else {
      result.valueMatches = false;
    }
  }
  return result;
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function combineSignals(first, second) {
  if (!first || !second || first === second) {
    return { signal: first || second, cleanup() {} };
  }
  const controller = new AbortController();
  const onFirst = () => controller.abort(first.reason);
  const onSecond = () => controller.abort(second.reason);
  if (first.aborted) onFirst();
  else if (second.aborted) onSecond();
  else {
    first.addEventListener("abort", onFirst, { once: true });
    second.addEventListener("abort", onSecond, { once: true });
  }
  return {
    signal: controller.signal,
    cleanup() {
      first.removeEventListener("abort", onFirst);
      second.removeEventListener("abort", onSecond);
    },
  };
}

function sleepUntilAborted(ms, signal) {
  signal?.throwIfAborted();
  if (ms <= 0) return;
  if (!signal) return sleep(ms);
  return new Promise((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal.reason);
    };
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

function obj(properties, required = []) {
  return { type: "object", properties, additionalProperties: false, required };
}

const TARGET_PROPS = {
  index: { type: "integer", minimum: 1, description: "snapshot_controls 的编号" },
  selector: { type: "string", description: "CSS 选择器" },
  text: { type: "string", description: "控件可见文字" },
  nth: { type: "integer", description: "多个匹配时取第几个，从 0 开始" },
  x: { type: "number", description: "直接给视口坐标（CSS 像素）" },
  y: { type: "number" },
};

function validateBatchTarget(spec, required = true) {
  const hasCoordinates = spec?.x != null || spec?.y != null;
  const hasDomTarget = spec?.index != null || spec?.selector != null || spec?.text != null;
  if (hasCoordinates) {
    if (hasDomTarget || !Number.isFinite(spec.x) || !Number.isFinite(spec.y)) {
      throw new Error("请提供有效的 x,y 坐标，或使用 index、selector、text 定位。");
    }
    return true;
  }
  if (hasDomTarget) {
    const { index, selector, text, nth } = spec;
    if (
      (index != null && (!Number.isInteger(index) || index < 1)) ||
      (selector != null && (typeof selector !== "string" || !selector.trim())) ||
      (text != null && (typeof text !== "string" || !text.trim())) ||
      (nth != null && (!Number.isInteger(nth) || nth < 0))
    ) throw new Error("DOM 目标的 index、selector、text 或 nth 无效。");
    return true;
  }
  if (required) throw new Error("需要 index、selector、text 或 x,y 指定目标。");
  return false;
}

function planBatchStep(step) {
  if (!BATCH_OPS.includes(step?.op)) throw new Error("未知的 op，支持 click、hover、drag、keys、type、wait。");
  switch (step.op) {
    case "click":
      if (step.button !== undefined && !MOUSE_BUTTONS.includes(step.button)) throw new Error("不认识的鼠标按键。");
      if (step.double !== undefined && typeof step.double !== "boolean") throw new Error("double 必须是布尔值。");
      validateBatchTarget(step);
      return { step };
    case "hover":
      validateBatchTarget(step);
      return { step };
    case "drag":
      validateBatchTarget(step.from);
      validateBatchTarget(step.to);
      if (step.dragSteps !== undefined && (!Number.isInteger(step.dragSteps) || step.dragSteps < 1 || step.dragSteps > MAX_DRAG_SAMPLES)) {
        throw new Error(`dragSteps 必须是 1 到 ${MAX_DRAG_SAMPLES} 的整数。`);
      }
      if (step.ease !== undefined && typeof step.ease !== "boolean") throw new Error("ease 必须是布尔值。");
      return { step };
    case "keys": {
      const hasTarget = validateBatchTarget(step, false);
      if (!Array.isArray(step.keys) || !step.keys.length) throw new Error("keys 必须是非空按键组合数组。");
      const keyInput = Array.from(step.keys).flatMap((combo) => {
        if (typeof combo !== "string") throw new Error("keys 中的按键组合必须是字符串。");
        return keyEvents(combo);
      });
      return { step, hasTarget, keyInput };
    }
    case "type":
      if (typeof step.value !== "string") throw new Error("type 需要字符串 value。");
      if (step.clear !== undefined && typeof step.clear !== "boolean") throw new Error("clear 必须是布尔值。");
      if (step.submit !== undefined && typeof step.submit !== "boolean") throw new Error("submit 必须是布尔值。");
      return { step, hasTarget: validateBatchTarget(step, false) };
    case "wait":
      if (!Number.isFinite(step.ms)) throw new Error("wait 需要有限数字 ms。");
      return { step, ms: Math.min(3000, Math.max(0, step.ms)) };
  }
}

export function dialogNote(dialog) {
  return `页面弹出了 ${dialog.type} 对话框：「${String(dialog.message).slice(0, 200)}」。操作可能还没完成，用 handle_dialog（accept=true 确认 / false 取消）处理后再继续。`;
}

/** 给会触发页面行为的工具加上对话框保护：alert/confirm 会卡住注入的脚本，这里抢先返回。 */
export function withDialogGuard(tools, { cdp, resolveTabId, enabled, eagerAttach = false }) {
  if (!enabled) return tools;
  return tools.map((tool) => {
    if (!DIALOG_GUARDED.has(tool.name)) return tool;
    const cdpTool = CDP_INPUT_TOOLS.has(tool.name);
    return {
      ...tool,
      async execute(args, runtime) {
        let tabId;
        try {
          tabId = await resolveTabId(args);
        } catch {
          return tool.execute(args, runtime);
        }
        const attached = typeof cdp.isAttached === "function" && Boolean(cdp.isAttached(tabId));
        const multiStep = tool.name === "jev_run_task";
        const explicit = tool.name !== "input_batch" && (eagerAttach || args?.expectDialog === true || multiStep);
        // 普通 DOM 工具不再预先 ensure。只有可信输入、多步快循环、会话已经挂着，或调用方点名要听弹窗时才监听。
        if (!cdpTool && !attached && !explicit) return tool.execute(args, runtime);
        const existing = cdp.pendingDialog?.(tabId);
        if (existing) return dialogNote(existing);
        let dialogLease = null;
        if (explicit || (attached && !cdpTool)) {
          try {
            if (multiStep && !attached && typeof cdp.acquire === "function") {
              dialogLease = await cdp.acquire(tabId, { pageEvents: true, idleMs: cdp.shortIdleMs });
            } else if (typeof cdp.ensurePageEvents === "function") {
              await cdp.ensurePageEvents(tabId);
            } else if (explicit) {
              await cdp.ensure?.(tabId);
            }
          } catch (err) {
            if (isDebuggerBusy(err) && !multiStep) throw err;
            if (!attached) return tool.execute(args, runtime);
          }
        }
        if (typeof cdp.watchDialog !== "function") {
          try {
            return await tool.execute(args, runtime);
          } finally {
            dialogLease?.release?.();
          }
        }
        const watch = cdp.watchDialog(tabId);
        const dialogAbort = typeof AbortController === "function" ? new AbortController() : null;
        const combined = combineSignals(runtime?.signal, dialogAbort?.signal);
        try {
          const run = Promise.resolve().then(() => tool.execute(args, { ...runtime, signal: combined.signal }));
          run.catch(() => {});
          const first = await Promise.race([
            run.then((value) => ({ value })),
            watch.promise.then((dialog) => ({ dialog })),
          ]);
          if (first.dialog) {
            dialogAbort?.abort(new DOMException("Dialog opened", "AbortError"));
            return dialogNote(first.dialog);
          }
          const value = "value" in first ? first.value : await run;
          const pending = cdp.pendingDialog?.(tabId);
          return pending ? `${value}\n\n${dialogNote(pending)}` : value;
        } finally {
          combined.cleanup();
          watch.cancel();
          dialogLease?.release?.();
        }
      },
    };
  });
}

export async function cdpScreenshot(cdp, tabId, { fullPage = false, selector = "", quality = 80 } = {}) {
  let clip;
  if (selector) {
    const hit = await inject(tabId, locateElement, [{ selector, allowDisabled: true }]);
    if (!hit?.ok && !hit?.covered) throw new Error(hit?.error || "找不到要截图的元素");
    const { x, y, w, h } = hit.page;
    clip = { x, y, width: w, height: Math.min(h, MAX_SHOT_HEIGHT), scale: 1 };
  }
  const capture = async () => {
    if (!clip && fullPage) {
      const metrics = await cdp.send(tabId, "Page.getLayoutMetrics");
      const size = metrics.cssContentSize || metrics.contentSize;
      clip = { x: 0, y: 0, width: Math.ceil(size.width), height: Math.min(Math.ceil(size.height), MAX_SHOT_HEIGHT), scale: 1 };
    }
    const shot = await cdp.send(tabId, "Page.captureScreenshot", {
      format: "jpeg",
      quality,
      captureBeyondViewport: Boolean(clip),
      ...(clip ? { clip } : {}),
    });
    return { dataUrl: `data:image/jpeg;base64,${shot.data}`, clip };
  };
  if (typeof cdp.acquire !== "function") return capture();
  const lease = await cdp.acquire(tabId, { pageEvents: false, idleMs: cdp.shortIdleMs });
  try {
    return await capture();
  } finally {
    lease?.release?.();
  }
}

export function createCdpTools(ctx, { cdp, resolveTabId, getRefItem, captureGridShot, checkStepSafety, checkPageSafety }) {
  const webNavigation = () => globalThis.chrome?.webNavigation;

  async function resolveSubframeTarget(tabId, hit) {
    if (hit?.nested) {
      return { frameId: -1, inFrame: true, unknownFrame: true, frameUrl: String(hit.frameSrc || "") };
    }
    const frameSrc = String(hit?.frameSrc || "");
    try {
      const denied = await requireOptionalFeature("webNavigation");
      if (denied) return { frameId: -1, inFrame: true, unknownFrame: true, frameUrl: frameSrc };
      const allFrames = await webNavigation()?.getAllFrames?.({ tabId });
      if (!Array.isArray(allFrames) || !frameSrc) {
        return { frameId: -1, inFrame: true, unknownFrame: true, frameUrl: frameSrc };
      }
      const matches = allFrames.filter(
        (info) => info && info.parentFrameId === 0 && info.frameId > 0 && String(info.url || "") === frameSrc,
      );
      if (matches.length !== 1) {
        return { frameId: -1, inFrame: true, unknownFrame: true, frameUrl: frameSrc };
      }
      const info = matches[0];
      return {
        frameId: info.frameId,
        inFrame: true,
        unknownFrame: false,
        frameUrl: String(info.url || ""),
        localX: hit.localX,
        localY: hit.localY,
      };
    } catch {
      return { frameId: -1, inFrame: true, unknownFrame: true, frameUrl: frameSrc };
    }
  }

  async function inspectTargetSafety(tabId, probeFn, argsFor, { op, step, defaultMatch, skipWhenUnfocused = false }) {
    let frameId = 0;
    let frameUrl = "";
    let inFrame = false;
    let curArgs = argsFor(null);
    for (let depth = 0; depth < 3; depth += 1) {
      let hit;
      try {
        hit = await inject(tabId, probeFn, curArgs, { frameId });
      } catch (err) {
        return checkStepSafety({
          op,
          step,
          match: defaultMatch,
          tabId,
          frameId,
          ...(inFrame ? { inFrame: true, frameUrl, unknownFrame: true } : { unverifiedTarget: true }),
          probeError: err?.message || String(err),
        });
      }
      const validProbe =
        hit && typeof hit === "object" && (typeof hit.found === "boolean" || typeof hit.focused === "boolean");
      if (!validProbe) {
        if (inFrame) {
          return checkStepSafety({
            op,
            step,
            match: defaultMatch,
            tabId,
            frameId,
            inFrame: true,
            frameUrl,
            unknownFrame: true,
            probeError: "无法读取子帧内的目标控件",
          });
        }
        return { allow: true };
      }
      if (hit.isFrame) {
        const sub = inFrame
          ? { frameId: -1, inFrame: true, unknownFrame: true, frameUrl: String(hit.frameSrc || "") }
          : await resolveSubframeTarget(tabId, hit);
        const frameSafety = await checkStepSafety({
          op,
          step,
          match: hit.match || defaultMatch,
          tabId,
          frameId: sub.frameId,
          frameUrl: sub.frameUrl,
          inFrame: true,
          unknownFrame: sub.unknownFrame,
        });
        if (frameSafety?.allow === false) return frameSafety;
        if (sub.unknownFrame) {
          return {
            allow: false,
            needsConfirmation: true,
            reason: "无法确认操作目标所在子帧的页面地址或控件，需要人工确认。",
          };
        }
        frameId = sub.frameId;
        frameUrl = sub.frameUrl;
        inFrame = true;
        curArgs = argsFor(sub);
        continue;
      }
      if (skipWhenUnfocused && hit.focused === false && !hit.inFrame && !inFrame) {
        return { allow: true };
      }
      const effectiveInFrame = Boolean(inFrame || hit.inFrame);
      const effectiveFrameUrl = String(hit.frameUrl || frameUrl || "");
      return checkStepSafety({
        op,
        step,
        match: hit.match || defaultMatch,
        tabId,
        frameId,
        ...(effectiveInFrame ? { inFrame: true, frameUrl: effectiveFrameUrl } : {}),
        ...(typeof hit.editable === "boolean" ? { editable: hit.editable } : {}),
      });
    }
    return checkStepSafety({
      op,
      step,
      match: defaultMatch,
      tabId,
      frameId,
      inFrame: true,
      frameUrl,
      unknownFrame: true,
      probeError: "嵌套子帧过深",
    });
  }

  async function frameOffset(tabId, frameId) {
    if (!frameId) return { x: 0, y: 0, frameUrl: "" };
    const denied = await requireOptionalFeature("webNavigation");
    if (denied) throw new Error(denied);
    const info = await webNavigation()?.getFrame?.({ tabId, frameId });
    if (!info || info.parentFrameId !== 0) {
      throw new Error("嵌套 iframe 暂不支持可信输入，请改用 click / act_element。");
    }
    const rect = await inject(tabId, iframeRect, [info.url]);
    if (rect?.ambiguous) throw new Error(`存在 ${rect.count || "多个"} 个相同地址的 iframe，无法唯一确定坐标。`);
    if (!rect || !Number.isFinite(rect.x) || !Number.isFinite(rect.y)) throw new Error("找不到承载该 iframe 的元素，无法换算坐标。");
    return { ...rect, frameUrl: String(info.url || "") };
  }

  async function resolvePoint(tabId, spec, { noScroll = false } = {}) {
    if (Number.isFinite(Number(spec?.x)) && Number.isFinite(Number(spec?.y)) && spec.x != null && spec.y != null) {
      return { x: Math.round(Number(spec.x)), y: Math.round(Number(spec.y)), match: "坐标" };
    }
    let frameId = 0;
    let target;
    if (spec?.index != null) {
      const found = getRefItem(tabId, spec.index);
      if (found.error) throw new Error(found.error);
      const { item } = found;
      frameId = item.frameId || 0;
      // generation 是引用表序号，不能拿去对页面 __pagelensSnap.generation。页面代次用 item.generation / pageGeneration。
      const expectedGeneration = item?.generation != null ? item.generation : found.pageGeneration;
      target = { node: item.node, ...(expectedGeneration != null ? { expectedGeneration } : {}) };
    } else {
      target = { selector: spec?.selector, text: spec?.text, nth: spec?.nth };
    }
    if (noScroll) target.noScroll = true;
    let hit = await inject(tabId, locateElement, [target], { frameId });
    if (!hit?.ok && hit?.notFound && spec?.index == null) {
      const all = await injectFrames(tabId, locateElement, [target]);
      const found = all.find((f) => f.frameId > 0 && f.result?.ok);
      if (found) {
        hit = found.result;
        frameId = found.frameId;
      }
    }
    if (!hit?.ok) {
      const extra = hit?.blocker ? `（遮挡物：${hit.blocker.tag} ${hit.blocker.text}）` : "";
      throw new Error(`${hit?.error || "定位失败"}${extra}`);
    }
    const offset = await frameOffset(tabId, frameId);
    const verifyTarget =
      spec?.index != null
        ? {
            node: target.node,
            ...(target.expectedGeneration != null ? { expectedGeneration: target.expectedGeneration } : {}),
          }
        : spec?.selector
          ? { selector: spec.selector, nth: spec.nth }
          : { text: spec?.text, nth: spec?.nth };
    const frameUrl = frameId > 0 ? String(offset.frameUrl || hit.url || "") : "";
    return {
      x: hit.x + offset.x,
      y: hit.y + offset.y,
      match: `${hit.tag} ${hit.text}`.trim(),
      frameId,
      ...(frameId > 0 ? { frameUrl } : {}),
      ...(typeof hit.editable === "boolean" ? { editable: hit.editable } : {}),
      verifyTarget,
    };
  }

  const mouse = (tabId, events) =>
    events.reduce((p, e) => p.then(() => cdp.send(tabId, "Input.dispatchMouseEvent", e)), Promise.resolve());
  const keys = async (tabId, combos) => {
    for (const combo of combos) {
      for (const event of keyEvents(combo)) await cdp.send(tabId, "Input.dispatchKeyEvent", event);
    }
  };
  const hasTarget = (a) =>
    a?.index != null || a?.selector || a?.text || (a?.x != null && a?.y != null);

  const dragTabs = new Set();
  const chooserTabs = new Set();

  function lockDrag(tabId) {
    if (typeof cdp.tryBeginDragIntercept === "function") return cdp.tryBeginDragIntercept(tabId);
    if (dragTabs.has(tabId)) return false;
    dragTabs.add(tabId);
    return true;
  }
  function unlockDrag(tabId) {
    dragTabs.delete(tabId);
    cdp.endDragIntercept?.(tabId);
  }
  function lockChooser(tabId) {
    if (typeof cdp.tryBeginChooserIntercept === "function") return cdp.tryBeginChooserIntercept(tabId);
    if (chooserTabs.has(tabId)) return false;
    chooserTabs.add(tabId);
    return true;
  }
  function unlockChooser(tabId) {
    chooserTabs.delete(tabId);
    cdp.endChooserIntercept?.(tabId);
  }

  async function cleanupSend(tabId, method, params) {
    try {
      if (typeof cdp.sendIfAttached === "function") {
        await cdp.sendIfAttached(tabId, method, params);
        return;
      }
      if (typeof cdp.isAttached !== "function" || cdp.isAttached(tabId)) {
        await cdp.send(tabId, method, params);
      }
    } catch {
      /* 清理命令失败也不重新 attach */
    }
  }

  function withInputScope(tabId, options, fn) {
    const { signal } = options;
    signal?.throwIfAborted();
    let turns = inputTurns.get(cdp);
    if (!turns) {
      turns = new Map();
      inputTurns.set(cdp, turns);
    }
    // The debugger lease keeps the session attached. Serialize input scopes too, including same-session callers.
    const previous = turns.get(tabId);
    let onAbort;
    const run = Promise.resolve(previous).then(() => {
      if (onAbort) signal.removeEventListener("abort", onAbort);
      return runInputScope(tabId, options, fn);
    });
    const settled = run.catch(() => {});
    turns.set(tabId, settled);
    settled.then(() => {
      if (turns.get(tabId) === settled) turns.delete(tabId);
    });
    if (!previous || !signal) return run;
    return new Promise((resolve, reject) => {
      onAbort = () => reject(signal.reason);
      signal.addEventListener("abort", onAbort, { once: true });
      run.then(resolve, reject);
    });
  }

  async function runInputScope(tabId, { pageEvents = false, emulateFocus = true, signal } = {}, fn) {
    let lease = null;
    let focusApplied = false;
    try {
      signal?.throwIfAborted();
      if (typeof cdp.acquire === "function") {
        lease = await cdp.acquire(tabId, { pageEvents, idleMs: cdp.shortIdleMs });
      } else {
        await cdp.ensure?.(tabId, pageEvents ? { pageEvents: true } : undefined);
        if (pageEvents && typeof cdp.ensurePageEvents === "function") await cdp.ensurePageEvents(tabId);
      }
      signal?.throwIfAborted();
      if (emulateFocus) {
        try {
          await cdp.send(tabId, "Emulation.setFocusEmulationEnabled", { enabled: true });
          focusApplied = true;
          cdp.setFocusEmulated?.(tabId, true);
        } catch (err) {
          if (isDebuggerBusy(err)) throw err;
        }
      }
      return await fn();
    } finally {
      if (focusApplied) {
        const send = typeof cdp.sendIfAttached === "function" ? cdp.sendIfAttached.bind(cdp) : cdp.send.bind(cdp);
        try {
          await send(tabId, "Emulation.setFocusEmulationEnabled", { enabled: false });
          cdp.setFocusEmulated?.(tabId, false);
        } catch {
          /* 关掉焦点模拟失败时吞掉，绝不再次 attach */
        }
      }
      try {
        await lease?.release?.();
      } catch {
        /* release 失败不影响工具结果 */
      }
    }
  }

  async function readPreFocus(tabId, point) {
    try {
      const read = await inject(tabId, readFocusedField, [{ ...(point.verifyTarget || {}) }], { frameId: point.frameId || 0 });
      if (read && typeof read.focused === "boolean") return read;
    } catch {
      /* 极简环境无回读时不阻断 */
    }
  }

  async function runInputBatch(args, runtime) {
    const { steps, defaultDelayMs = 25, captureGrid, region, gridStep } = args ?? {};
    let plan;
    try {
      if (!Array.isArray(steps) || !steps.length || steps.length > MAX_BATCH_STEPS) {
        throw new Error(`steps 必须包含 1 到 ${MAX_BATCH_STEPS} 步。`);
      }
      if (!Number.isInteger(defaultDelayMs) || defaultDelayMs < 0 || defaultDelayMs > 500) {
        throw new Error("defaultDelayMs 必须是 0 到 500 的整数。");
      }
      if (captureGrid !== undefined && typeof captureGrid !== "boolean") throw new Error("captureGrid 必须是布尔值。");
      if (gridStep !== undefined && (!Number.isInteger(gridStep) || gridStep < 25 || gridStep > 200)) {
        throw new Error("gridStep 必须是 25 到 200 的整数。");
      }
      if (region !== undefined && (
        ![region?.x, region?.y, region?.width, region?.height].every(Number.isFinite) || region.width <= 0 || region.height <= 0
      )) throw new Error("region 需要有效的 x、y、width、height，宽高必须大于 0。");
      plan = Array.from(steps, (step, i) => {
        try {
          return planBatchStep(step);
        } catch (err) {
          throw new Error(`第 ${i + 1} 步：${err.message}`);
        }
      });
    } catch (err) {
      return asToolError(err);
    }

    const combined = combineSignals(runtime?.signal, ctx.getAbortSignal?.());
    const { signal } = combined;
    const startedAt = Date.now();
    const results = [];
    const progress = () => ({ completedSteps: results.length, totalSteps: plan.length, results });
    let failedStep;

    try {
      signal?.throwIfAborted();
      const tabId = await resolveTabId(args);
      const assertActive = () => {
        signal?.throwIfAborted();
        const dialog = cdp.pendingDialog?.(tabId);
        if (dialog) throw new Error(dialogNote(dialog));
        if (cdp.isAttached?.(tabId) === false) throw new Error("调试会话已断开。");
      };
      const send = async (method, params) => {
        if (typeof cdp.sendIfAttached === "function") await cdp.sendIfAttached(tabId, method, params);
        else await cdp.send(tabId, method, params);
      };
      const dispatch = async (method, events, delays) => {
        let release;
        try {
          for (const [i, event] of events.entries()) {
            if (delays?.[i]) await sleepUntilAborted(delays[i], signal);
            assertActive();
            if (event.type === "mousePressed") release = { ...event, type: "mouseReleased", buttons: 0 };
            if (event.type === "keyDown" || event.type === "rawKeyDown") release = events[i + 1];
            await send(method, event);
            if (event.type === "mouseMoved" && release) release = { ...release, x: event.x, y: event.y };
            if (event.type === "mouseReleased" || event.type === "keyUp") release = null;
            assertActive();
          }
        } finally {
          if (release) await cleanupSend(tabId, method, release);
        }
      };
      const batchMouse = (events, delays) => dispatch("Input.dispatchMouseEvent", events, delays);
      const batchKeys = (events) => dispatch("Input.dispatchKeyEvent", events);
      const batchClick = (point, opts) => batchMouse(mouseClickEvents(point.x, point.y, opts));
      const justCoordinates = ({ x, y }) => ({ x, y });

      return toToolText(await withInputScope(tabId, { pageEvents: true, emulateFocus: true, signal }, async () => {
        for (const [i, { step, hasTarget, keyInput, ms }] of plan.entries()) {
          assertActive();
          failedStep = i + 1;
          const { op } = step;
          ctx.onToolProgress?.({ toolName: "input_batch", progressLabel: `第 ${i + 1}/${plan.length} 步`, preview: op });
          assertActive();

          if (op !== "wait" && checkPageSafety) {
            assertActive();
            const pageSafety = await checkPageSafety({ op, step, tabId });
            assertActive();
            if (pageSafety?.allow === false) {
              return { ok: false, stopReason: "safety_brake", needsConfirmation: pageSafety.needsConfirmation ?? true, safetyReason: pageSafety.reason, ...progress() };
            }
          }

          const needsPoint = hasTarget || op === "click" || op === "hover";
          const targets = op === "drag" ? [step.from, step.to] : needsPoint ? [step] : [];
          const points = [];
          for (const target of targets) {
            assertActive();
            points.push(await resolvePoint(tabId, target));
          }
          if (op === "drag" && !isPurePoint(step.from)) {
            assertActive();
            points[0] = await resolvePoint(tabId, step.from, { noScroll: true });
          }
          if (checkStepSafety) {
            if (targets.length === 0 && (op === "keys" || op === "type")) {
              assertActive();
              const activeSafety = await inspectTargetSafety(tabId, inspectActiveTarget, () => [], {
                op,
                step,
                defaultMatch: "焦点",
                skipWhenUnfocused: true,
              });
              assertActive();
              if (activeSafety?.allow === false) {
                return { ok: false, stopReason: "safety_brake", needsConfirmation: activeSafety.needsConfirmation ?? true, safetyReason: activeSafety.reason, ...progress() };
              }
            }
            for (const [targetIndex, target] of targets.entries()) {
              assertActive();
              const pt = points[targetIndex];
              let safety;
              if (isPurePoint(target)) {
                safety = await inspectTargetSafety(
                  tabId,
                  inspectPointTarget,
                  (sub) => [{ x: sub ? sub.localX : pt.x, y: sub ? sub.localY : pt.y }],
                  { op, step, defaultMatch: pt.match },
                );
              } else {
                const safetyPayload = {
                  op,
                  step,
                  match: pt.match,
                  tabId,
                  ...(pt.frameId > 0 ? { frameId: pt.frameId, frameUrl: pt.frameUrl || "", inFrame: true } : {}),
                  ...(typeof pt.editable === "boolean" ? { editable: pt.editable } : {}),
                };
                safety = await checkStepSafety(safetyPayload);
              }
              assertActive();
              if (safety?.allow === false) {
                return { ok: false, stopReason: "safety_brake", needsConfirmation: safety.needsConfirmation ?? true, safetyReason: safety.reason, ...progress() };
              }
            }
          }

          const [point, to] = points;
          const result = { op };
          switch (op) {
            case "click":
              await batchClick(point, { button: step.button, clickCount: step.double ? 2 : 1 });
              result.at = justCoordinates(point);
              break;
            case "hover":
              await batchMouse([{ type: "mouseMoved", x: point.x, y: point.y, button: "none", buttons: 0 }]);
              result.at = justCoordinates(point);
              break;
            case "drag": {
              const options = { steps: step.dragSteps, ease: step.ease };
              await batchMouse(dragMoveEvents(point, to, options), dragMoveDelays(point, to, options));
              result.from = justCoordinates(point);
              result.to = justCoordinates(to);
              break;
            }
            case "keys":
            case "type": {
              if (point) {
                if (op === "type" && !isPurePoint(step) && point.editable === false) {
                  throw new Error("目标不是可输入控件，未点击或写入文字。");
                }
                await batchClick(point);
                if (checkPageSafety) {
                  assertActive();
                  const postClickSafety = await checkPageSafety({ op, step, tabId });
                  assertActive();
                  if (postClickSafety?.allow === false) {
                    return { ok: false, stopReason: "safety_brake", needsConfirmation: postClickSafety.needsConfirmation ?? true, safetyReason: postClickSafety.reason, ...progress() };
                  }
                }
                if (isPurePoint(step) && checkStepSafety) {
                  assertActive();
                  const postClickActive = await inspectTargetSafety(tabId, inspectActiveTarget, () => [], {
                    op,
                    step,
                    defaultMatch: "焦点",
                    skipWhenUnfocused: true,
                  });
                  assertActive();
                  if (postClickActive?.allow === false) {
                    return { ok: false, stopReason: "safety_brake", needsConfirmation: postClickActive.needsConfirmation ?? true, safetyReason: postClickActive.reason, ...progress() };
                  }
                }
                if (!isPurePoint(step)) {
                  assertActive();
                  const preFocus = await readPreFocus(tabId, point);
                  if (preFocus?.focused === false || preFocus?.matchesTarget === false) {
                    throw new Error("当前焦点不在目标控件上，未发送按键或写入文字。");
                  }
                }
              }
              if (op === "keys") {
                await batchKeys(keyInput);
                result.keyCount = keyInput.length / 2;
              } else {
                if (step.clear) await batchKeys(["Mod+A", "Delete"].flatMap((combo) => keyEvents(combo)));
                assertActive();
                await send("Input.insertText", { text: step.value });
                if (step.submit) await batchKeys(keyEvents("Enter"));
                result.length = step.value.length;
              }
              break;
            }
            case "wait":
              await sleepUntilAborted(ms, signal);
              result.ms = ms;
              break;
          }
          results.push(result);
          failedStep = undefined;
          if (i + 1 < plan.length) await sleepUntilAborted(defaultDelayMs, signal);
        }

        assertActive();
        let grid;
        if (captureGrid === true && typeof captureGridShot === "function") {
          await sleepUntilAborted(220, signal);
          assertActive();
          if (checkPageSafety) {
            const shotSafety = await checkPageSafety({ op: "screenshot", step: null, tabId });
            assertActive();
            if (shotSafety?.allow === false) {
              return { ok: false, stopReason: "safety_brake", needsConfirmation: shotSafety.needsConfirmation ?? true, safetyReason: shotSafety.reason, ...progress() };
            }
          }
          grid = await captureGridShot(
            tabId,
            { region, gridStep },
            { signal, assertActive, checkPageSafety },
          );
          assertActive();
          if (grid?.stopReason === "safety_brake") {
            return { ok: false, stopReason: "safety_brake", needsConfirmation: grid.needsConfirmation ?? true, safetyReason: grid.safetyReason, ...progress() };
          }
        }
        return { ok: true, ...progress(), durationMs: Date.now() - startedAt, ...(grid ? { grid } : {}) };
      }));
    } catch (err) {
      if (signal?.aborted) return toToolText({ ok: false, aborted: true, ...progress() });
      if (isDebuggerBusy(err)) throw err;
      return toToolText({ ok: false, error: err?.message || String(err), ...progress(), ...(failedStep ? { failedStep } : {}) });
    } finally {
      combined.cleanup();
    }
  }

  return [
    {
      name: "trusted_click",
      description:
        "用浏览器级真实鼠标事件点击（untrusted 的 click 被网站忽略时用）：支持右键 button=right、双击 double=true。目标用 index / selector / text 或 x,y。会触发 Chrome「正在调试」横幅。",
      parameters: obj({
        tabId: { type: "integer", minimum: 1 },
        ...TARGET_PROPS,
        button: { type: "string", enum: ["left", "right", "middle"] },
        double: { type: "boolean" },
      }),
      async execute(args) {
        if (!hasTarget(args)) return "需要 index、selector、text 或 x,y 之一。";
        const tabId = await resolveTabId(args);
        let point;
        try {
          point = await resolvePoint(tabId, args);
        } catch (err) {
          return asToolError(err);
        }
        try {
          return await withInputScope(tabId, { pageEvents: true, emulateFocus: true }, async () => {
            await mouse(tabId, mouseClickEvents(point.x, point.y, { button: args.button || "left", clickCount: args.double ? 2 : 1 }));
            await sleep(60);
            return toToolText({ ok: true, action: args.double ? "double_click" : `${args.button || "left"}_click`, at: { x: point.x, y: point.y }, match: point.match });
          });
        } catch (err) {
          return asToolError(err);
        }
      },
    },
    {
      name: "set_checks",
      description:
        "按标签文字批量勾选/取消复选框、开关、单选（含 Radix/shadcn 的 button[role=checkbox]），一次调用处理多项，用真实鼠标点击并回读确认。labels 写选项名或其前缀即可（如 [\"知乎\",\"B站专栏\"]）。不传 labels 则只列出页面上所有复选项及状态。多选平台/权限/筛选项时优先用它，不要逐个 click 再逐个验证。",
      parameters: obj({
        tabId: { type: "integer", minimum: 1 },
        labels: { type: "array", items: { type: "string" }, description: "要设置的选项文字" },
        checked: { type: "boolean", description: "目标状态，默认 true（勾选）；false 为取消" },
        exact: { type: "boolean", description: "true 则标签必须完全相等" },
      }),
      async execute(args) {
        const labels = (Array.isArray(args.labels) ? args.labels : []).map(String).filter(Boolean);
        const tabId = await resolveTabId(args);
        const want = args.checked !== false;
        const read = async (label) =>
          (await inject(tabId, checkStates, [{ labels: [label], exact: args.exact === true, scroll: true }]))?.results?.[0];
        const describe = (label, st) => {
          if (!st?.found) return { label, ok: false, error: "页面上没有匹配的复选项" };
          if (st.ambiguous) return { label, ok: false, matched: st.label, error: "匹配到多个选项，请写得更完整或设 exact" };
          if (st.disabled && st.checked !== want) return { label, ok: false, matched: st.label, checked: st.checked, error: "该选项被禁用" };
          return { label, ok: st.checked === want, matched: st.label, checked: st.checked };
        };
        try {
          if (!labels.length) {
            const listed = await inject(tabId, checkStates, [{}]);
            return toToolText({ ok: true, items: listed?.items || [] });
          }
          const prelim = [];
          for (const label of labels) prelim.push({ label, st: await read(label) });
          const needsClick = prelim.some(({ st }) => st?.found && !st.ambiguous && !st.disabled && st.checked !== want);
          if (!needsClick) {
            const results = prelim.map(({ label, st }) => describe(label, st));
            return toToolText({ ok: results.every((r) => r.ok), results });
          }
          return await withInputScope(tabId, { pageEvents: true, emulateFocus: true }, async () => {
            const results = [];
            for (const label of labels) {
              let st = await read(label);
              if (!st?.found || st.ambiguous || (st.disabled && st.checked !== want)) {
                results.push(describe(label, st));
                continue;
              }
              for (let attempt = 0; attempt < 2 && st.checked !== want; attempt += 1) {
                await mouse(tabId, mouseClickEvents(st.x, st.y));
                await sleep(150);
                st = (await read(label)) || st;
              }
              results.push(describe(label, st));
            }
            return toToolText({ ok: results.every((r) => r.ok), results });
          });
        } catch (err) {
          return asToolError(err);
        }
      },
    },
    {
      name: "hover",
      description: "把真实鼠标移到目标上（触发悬停菜单、tooltip）。目标用 index / selector / text 或 x,y。",
      parameters: obj({ tabId: { type: "integer", minimum: 1 }, ...TARGET_PROPS }),
      async execute(args) {
        if (!hasTarget(args)) return "需要 index、selector、text 或 x,y 之一。";
        const tabId = await resolveTabId(args);
        let point;
        try {
          point = await resolvePoint(tabId, args);
        } catch (err) {
          return asToolError(err);
        }
        try {
          return await withInputScope(tabId, { pageEvents: true, emulateFocus: true }, async () => {
            await mouse(tabId, [{ type: "mouseMoved", x: point.x, y: point.y, button: "none", buttons: 0 }]);
            await sleep(200);
            return toToolText({ ok: true, action: "hover", at: { x: point.x, y: point.y }, match: point.match });
          });
        } catch (err) {
          return asToolError(err);
        }
      },
    },
    {
      name: "trusted_type",
      description:
        "用真实输入输入文字（富文本编辑器、画布类输入框、fill 填不进去时用）。给目标会先真实点击聚焦；clear=true 先全选删除；submit=true 末尾回车。",
      parameters: obj(
        {
          tabId: { type: "integer", minimum: 1 },
          ...TARGET_PROPS,
          value: { type: "string", description: "要输入的文字" },
          clear: { type: "boolean" },
          submit: { type: "boolean" },
        },
        ["value"],
      ),
      async execute(args) {
        const tabId = await resolveTabId(args);
        let point = null;
        if (hasTarget(args)) {
          try {
            point = await resolvePoint(tabId, args);
          } catch (err) {
            return asToolError(err);
          }
        }
        try {
          return await withInputScope(tabId, { pageEvents: true, emulateFocus: true }, async () => {
            if (point) await mouse(tabId, mouseClickEvents(point.x, point.y));
            if (point && hasTarget(args) && !isPurePoint(args)) {
              const preFocus = await readPreFocus(tabId, point);
              if (preFocus && (preFocus.focused === false || preFocus.matchesTarget === false)) {
                return toToolText({
                  ok: false,
                  action: "type",
                  length: String(args.value ?? "").length,
                  dispatched: false,
                  verified: preFocus,
                  error: preFocus.focused === false
                    ? "目标输入框未获得焦点，未执行删除或输入"
                    : "当前焦点不在目标输入框上，未执行删除或输入",
                });
              }
            }
            if (args.clear) {
              await keys(tabId, ["Mod+A", "Delete"]);
            }
            await cdp.send(tabId, "Input.insertText", { text: String(args.value ?? "") });
            if (args.submit) await keys(tabId, ["Enter"]);
            let verified;
            if (hasTarget(args) && !isPurePoint(args)) {
              try {
                const verifySpec = {
                  ...(point?.verifyTarget || {}),
                  expectedValue: String(args.value ?? ""),
                  clear: Boolean(args.clear),
                };
                const read = await inject(tabId, readFocusedField, [verifySpec], { frameId: point?.frameId || 0 });
                if (read && typeof read.focused === "boolean") verified = read;
              } catch {
                /* 回读失败不影响已发出的输入 */
              }
            }
            const ok =
              Boolean(args.submit) ||
              (verified?.focused !== false && verified?.matchesTarget !== false && verified?.valueMatches !== false);
            const error =
              verified?.focused === false
                ? "目标输入框未获得焦点，输入可能未生效"
                : verified?.matchesTarget === false
                  ? "当前焦点不在目标输入框上，输入可能未生效"
                  : "目标输入框内容与预期值不一致，输入可能未生效";
            return toToolText({
              ok,
              action: "type",
              length: String(args.value ?? "").length,
              dispatched: true,
              ...(verified ? { verified } : {}),
              ...(!ok ? { error } : {}),
            });
          });
        } catch (err) {
          return asToolError(err);
        }
      },
    },
    {
      name: "press_keys",
      description:
        "发送真实键盘组合键，按顺序执行。写法：Enter、Tab、Escape、ArrowDown、F5、Mod+A、Shift+Tab、Control+K、Meta+K。Mod+A/C/V/X/Z 跨平台触发全选/复制/粘贴/剪切/撤销。给目标会先点击聚焦。",
      parameters: obj(
        {
          tabId: { type: "integer", minimum: 1 },
          ...TARGET_PROPS,
          keys: { type: "array", items: { type: "string" }, description: "如 [\"Control+A\", \"Control+C\"]" },
        },
        ["keys"],
      ),
      async execute(args) {
        const combos = Array.isArray(args.keys) ? args.keys.map(String) : [String(args.keys || "")];
        if (!combos.length || combos.some((c) => !c.trim())) return "keys 不能为空。";
        try {
          for (const combo of combos) keyEvents(combo);
        } catch (err) {
          return toToolText({ ok: false, error: err?.message || String(err) });
        }
        const tabId = await resolveTabId(args);
        let point = null;
        if (hasTarget(args)) {
          try {
            point = await resolvePoint(tabId, args);
          } catch (err) {
            return asToolError(err);
          }
        }
        try {
          return await withInputScope(tabId, { pageEvents: true, emulateFocus: true }, async () => {
            if (point) await mouse(tabId, mouseClickEvents(point.x, point.y));
            await keys(tabId, combos);
            return toToolText({ ok: true, action: "press_keys", keys: combos });
          });
        } catch (err) {
          return asToolError(err);
        }
      },
    },
    {
      name: "input_batch",
      description: "在同一 CDP 会话中顺序执行 1–60 步真实鼠标和键盘操作（click、hover、drag、keys、type、wait），适用于画布绘图、白板多元素编辑和复杂手势。用 Mod+A/C/V/Z 发送跨平台快捷键，captureGrid=true 在全部执行后获取坐标网格截图。",
      parameters: obj({
        tabId: { type: "integer", minimum: 1 },
        steps: {
          type: "array", minItems: 1, maxItems: MAX_BATCH_STEPS,
          items: obj({
            op: { type: "string", enum: BATCH_OPS },
            ...TARGET_PROPS,
            button: { type: "string", enum: MOUSE_BUTTONS },
            double: { type: "boolean" },
            from: obj(TARGET_PROPS),
            to: obj(TARGET_PROPS),
            dragSteps: { type: "integer", minimum: 1, maximum: MAX_DRAG_SAMPLES, description: "drag 的移动采样数，默认 8" },
            ease: { type: "boolean", description: "drag 是否缓动" },
            keys: { type: "array", minItems: 1, items: { type: "string" }, description: "keys 的按键组合，例如 [\"Mod+A\", \"Escape\"]" },
            value: { type: "string", description: "type 的输入文字" },
            clear: { type: "boolean" },
            submit: { type: "boolean" },
            ms: { type: "number", description: "wait 的毫秒数，限制在 0 到 3000" },
          }, ["op"]),
        },
        defaultDelayMs: { type: "integer", minimum: 0, maximum: 500, default: 25, description: "步骤之间的等待毫秒数" },
        captureGrid: { type: "boolean" },
        region: obj({
          x: { type: "number" }, y: { type: "number" },
          width: { type: "number", exclusiveMinimum: 0 }, height: { type: "number", exclusiveMinimum: 0 },
        }, ["x", "y", "width", "height"]),
        gridStep: { type: "integer", minimum: 25, maximum: 200 },
      }, ["steps"]),
      execute: runInputBatch,
    },
    {
      name: "drag_drop",
      description:
        "真实鼠标拖拽：从 from 拖到 to，支持原生 HTML5 拖放和滑块/排序类库。from / to 各自用 index、selector、text 或 x,y 指定。",
      parameters: obj(
        {
          tabId: { type: "integer", minimum: 1 },
          from: obj(TARGET_PROPS),
          to: obj(TARGET_PROPS),
        },
        ["from", "to"],
      ),
      async execute(args) {
        if (!hasTarget(args.from) || !hasTarget(args.to)) return "from 和 to 都需要 index、selector、text 或 x,y 之一。";
        const tabId = await resolveTabId(args);
        let from;
        let to;
        try {
          from = await resolvePoint(tabId, args.from);
          to = await resolvePoint(tabId, args.to);
          if (!isPurePoint(args.from)) from = await resolvePoint(tabId, args.from, { noScroll: true });
        } catch (err) {
          return asToolError(err);
        }
        let locked = false;
        try {
          if (!lockDrag(tabId)) return toToolText({ ok: false, error: "该标签已有拖拽进行中。" });
          locked = true;
          return await withInputScope(tabId, { pageEvents: false, emulateFocus: true }, async () => {
            await cdp.send(tabId, "Input.setInterceptDrags", { enabled: true });
            try {
              await mouse(tabId, dragMoveEvents(from, to));
              const data = cdp.takeDragData?.(tabId);
              if (data) {
                for (const type of ["dragEnter", "dragOver", "drop"]) {
                  await cdp.send(tabId, "Input.dispatchDragEvent", { type, x: to.x, y: to.y, data });
                }
              }
              return toToolText({ ok: true, action: "drag_drop", nativeDrag: Boolean(data), from: { x: from.x, y: from.y }, to: { x: to.x, y: to.y } });
            } finally {
              await cleanupSend(tabId, "Input.setInterceptDrags", { enabled: false });
            }
          });
        } catch (err) {
          return asToolError(err);
        } finally {
          if (locked) unlockDrag(tabId);
        }
      },
    },
    {
      name: "upload_file",
      description:
        "给网页上传本机文件。paths 是本机绝对路径（可用 download_file 先下载拿到路径）。目标可以是 <input type=file> 的 selector，也可以是自定义的「上传」按钮（index/selector/text），会自动接管文件选择框。会把本机文件交给网站，只在用户明确要求时用。",
      parameters: obj(
        {
          tabId: { type: "integer", minimum: 1 },
          ...TARGET_PROPS,
          paths: { type: "array", items: { type: "string" }, description: "本机文件的绝对路径" },
        },
        ["paths"],
      ),
      async execute(args) {
        const files = (Array.isArray(args.paths) ? args.paths : []).map(String);
        if (!files.length) return "paths 不能为空。";
        if (files.some((p) => !/^(\/|[A-Za-z]:[\\/]|~\/)/.test(p))) return "paths 必须是绝对路径。";
        if (!hasTarget(args)) return "需要 index、selector 或 text 指出上传控件。";
        const tabId = await resolveTabId(args);
        try {
          if (args.selector && args.index == null) {
            const directResult = await withInputScope(tabId, { pageEvents: false, emulateFocus: false }, async () => {
              const direct = await cdp.send(tabId, "Runtime.evaluate", {
                expression: `(() => { const el = document.querySelector(${JSON.stringify(String(args.selector))}); return el; })()`,
              });
              const objectId = direct?.result?.objectId;
              if (!objectId) return null;
              try {
                const kind = await cdp.send(tabId, "Runtime.callFunctionOn", {
                  objectId,
                  functionDeclaration: "function(){return this.tagName==='INPUT'&&this.type==='file'}",
                  returnByValue: true,
                });
                if (!kind?.result?.value) return null;
                await cdp.send(tabId, "DOM.setFileInputFiles", { files, objectId });
                return toToolText({ ok: true, action: "upload", via: "input", files: files.length });
              } finally {
                await cleanupSend(tabId, "Runtime.releaseObject", { objectId });
              }
            });
            if (directResult) return directResult;
          }
          let point;
          try {
            point = await resolvePoint(tabId, args);
          } catch (err) {
            return asToolError(err);
          }
          let locked = false;
          try {
            if (!lockChooser(tabId)) return toToolText({ ok: false, error: "该标签正在选择文件。" });
            locked = true;
            return await withInputScope(tabId, { pageEvents: true, emulateFocus: true }, async () => {
              await cdp.send(tabId, "Page.setInterceptFileChooserDialog", { enabled: true });
              try {
                const chooser = cdp.waitFileChooser(tabId);
                chooser.catch(() => {});
                await mouse(tabId, mouseClickEvents(point.x, point.y));
                const event = await chooser;
                await cdp.send(tabId, "DOM.setFileInputFiles", { files, backendNodeId: event.backendNodeId });
                return toToolText({ ok: true, action: "upload", via: "file_chooser", files: files.length });
              } finally {
                await cleanupSend(tabId, "Page.setInterceptFileChooserDialog", { enabled: false });
              }
            });
          } finally {
            if (locked) unlockChooser(tabId);
          }
        } catch (err) {
          return asToolError(err);
        }
      },
    },
    {
      name: "handle_dialog",
      description:
        "处理页面弹出的 alert / confirm / prompt / beforeunload 对话框。accept=true 确认，false 取消；prompt 可带 promptText。工具返回「页面弹出了对话框」时调用。",
      parameters: obj({
        tabId: { type: "integer", minimum: 1 },
        accept: { type: "boolean", description: "默认 true" },
        promptText: { type: "string" },
      }),
      async execute(args) {
        const tabId = await resolveTabId(args);
        const dialog = cdp.pendingDialog(tabId);
        if (!dialog) return "当前没有待处理的对话框。";
        await cdp.send(tabId, "Page.handleJavaScriptDialog", {
          accept: args.accept !== false,
          ...(args.promptText != null ? { promptText: String(args.promptText) } : {}),
        });
        return toToolText({ ok: true, handled: dialog.type, message: dialog.message, accepted: args.accept !== false });
      },
    },
  ];
}
