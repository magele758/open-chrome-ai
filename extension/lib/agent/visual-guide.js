/**
 * PageLens 视觉引导叠层（visual guide overlay）。
 *
 * 零依赖 ESM 模块，提供：
 * - 标记数据校验与净化（validateGuideMarks）
 * - 完全自包含、可经 chrome.scripting.executeScript({ world: "ISOLATED" }) 注入的渲染/清理函数
 * - 宿主侧活动标签页追踪、0ms 跳过快路径与并发代次保护（showVisualGuide / clearVisualGuide）
 */

export const GUIDE_HOST_ID = "pagelens-visual-guide-host";
export const GUIDE_KINDS = Object.freeze(["box", "ellipse", "arrow", "label", "ghost"]);
export const DEFAULT_GUIDE_TTL_MS = 8000;
export const MAX_GUIDE_TTL_MS = 20000;
export const MAX_GUIDE_MARKS = 24;

const MIN_GUIDE_TTL_MS = 500;
const MAX_COORD_ABS = 100000;
const MAX_TEXT_CODE_POINTS = 80;
const MAX_BADGE_CODE_POINTS = 6;
const DEFAULT_GHOST_TTL_MS = 600;
const MIN_GHOST_TTL_MS = 100;
const MAX_GHOST_TTL_MS = 600;
const FRAME_WAIT_MS = 32;
const HOST_TTL_SLACK_MS = 25;

const KIND_DEFAULT_COLORS = Object.freeze({
  box: "#f97316",
  ellipse: "#ef4444",
  arrow: "#f97316",
  label: "#0f172a",
  ghost: "#0ea5e9",
});

const ALLOWED_COLOR_NAMES = new Set([
  "red",
  "orange",
  "gold",
  "yellow",
  "green",
  "teal",
  "cyan",
  "blue",
  "indigo",
  "purple",
  "pink",
  "white",
  "black",
  "gray",
  "grey",
  "coral",
  "lime",
  "skyblue",
  "violet",
  "crimson",
  "tomato",
]);

const GHOST_OPS = new Set(["click", "drag", "hover"]);

const HEX_COLOR_RE = /^#(?:[0-9a-f]{3}|[0-9a-f]{4}|[0-9a-f]{6}|[0-9a-f]{8})$/i;
const RGB_COLOR_RE = /^rgb\(\s*(\d+(?:\.\d+)?)\s*,\s*(\d+(?:\.\d+)?)\s*,\s*(\d+(?:\.\d+)?)\s*\)$/i;
const RGBA_COLOR_RE =
  /^rgba\(\s*(\d+(?:\.\d+)?)\s*,\s*(\d+(?:\.\d+)?)\s*,\s*(\d+(?:\.\d+)?)\s*,\s*(0?\.\d+|\d+(?:\.\d+)?)\s*\)$/i;

const activeGuideTabs = new Set();
const activeGuideTimers = new Map();
const tabState = new Map();
const MAX_SANITIZE_INPUT_LEN = 4096;
const MAX_COLOR_INPUT_LEN = 64;

function getOrCreateTabState(tabId) {
  let st = tabState.get(tabId);
  if (!st) {
    st = { seq: 0, appliedSeq: 0, clearedSeq: 0, timerSeq: 0, inFlight: 0 };
    tabState.set(tabId, st);
  }
  return st;
}

function pruneTabState(tabId) {
  const st = tabState.get(tabId);
  if (st && st.inFlight === 0 && !activeGuideTabs.has(tabId) && !activeGuideTimers.has(tabId)) {
    tabState.delete(tabId);
  }
}

function isPlainObject(value) {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function isViewportNumber(value) {
  return typeof value === "number" && Number.isFinite(value) && Math.abs(value) <= MAX_COORD_ABS;
}

function sanitizeColor(value, fallback) {
  if (typeof value !== "string") return fallback;
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > MAX_COLOR_INPUT_LEN) return fallback;
  if (HEX_COLOR_RE.test(trimmed)) return trimmed.toLowerCase();
  const lower = trimmed.toLowerCase();
  if (ALLOWED_COLOR_NAMES.has(lower)) return lower;
  const rgbMatch = RGB_COLOR_RE.exec(trimmed);
  if (rgbMatch) {
    const r = Number(rgbMatch[1]);
    const g = Number(rgbMatch[2]);
    const b = Number(rgbMatch[3]);
    if (Number.isFinite(r) && Number.isFinite(g) && Number.isFinite(b) && r <= 255 && g <= 255 && b <= 255) {
      return `rgb(${Math.round(r)}, ${Math.round(g)}, ${Math.round(b)})`;
    }
    return fallback;
  }
  const rgbaMatch = RGBA_COLOR_RE.exec(trimmed);
  if (rgbaMatch) {
    const r = Number(rgbaMatch[1]);
    const g = Number(rgbaMatch[2]);
    const b = Number(rgbaMatch[3]);
    const a = Number(rgbaMatch[4]);
    if (
      Number.isFinite(r) &&
      Number.isFinite(g) &&
      Number.isFinite(b) &&
      Number.isFinite(a) &&
      r <= 255 &&
      g <= 255 &&
      b <= 255 &&
      a >= 0 &&
      a <= 1
    ) {
      return `rgba(${Math.round(r)}, ${Math.round(g)}, ${Math.round(b)}, ${a})`;
    }
    return fallback;
  }
  return fallback;
}

function stripNamedBlock(input, tagName) {
  const openToken = `<${tagName}`;
  const closeToken = `</${tagName}`;
  const lower = input.toLowerCase();
  let out = "";
  let pos = 0;
  while (pos < input.length) {
    const start = lower.indexOf(openToken, pos);
    if (start === -1) {
      out += input.slice(pos);
      break;
    }
    const nextCode = lower.charCodeAt(start + openToken.length);
    const isBoundary =
      Number.isNaN(nextCode) ||
      nextCode === 62 ||
      nextCode === 47 ||
      nextCode <= 32;
    if (!isBoundary) {
      out += input.slice(pos, start + openToken.length);
      pos = start + openToken.length;
      continue;
    }
    out += input.slice(pos, start);
    const close = lower.indexOf(closeToken, start + openToken.length);
    if (close === -1) break;
    const closeEnd = lower.indexOf(">", close + closeToken.length);
    if (closeEnd === -1) break;
    pos = closeEnd + 1;
  }
  return out;
}

function stripHtmlTagsLinear(input) {
  let out = "";
  let pos = 0;
  while (pos < input.length) {
    const lt = input.indexOf("<", pos);
    if (lt === -1) {
      out += input.slice(pos);
      break;
    }
    out += input.slice(pos, lt);
    const next = input[lt + 1] || "";
    if (/[a-zA-Z!/]/.test(next)) {
      const gt = input.indexOf(">", lt + 1);
      if (gt === -1) break;
      pos = gt + 1;
    } else {
      pos = lt + 1;
    }
  }
  return out;
}

function sanitizeText(raw, maxCodePoints = MAX_TEXT_CODE_POINTS) {
  if (typeof raw !== "string") return "";
  const capped = raw.length > MAX_SANITIZE_INPUT_LEN ? raw.slice(0, MAX_SANITIZE_INPUT_LEN) : raw;
  const noBlocks = stripNamedBlock(stripNamedBlock(capped, "script"), "style");
  const cleaned = stripHtmlTagsLinear(noBlocks)
    .replace(/[<>]/g, "")
    .replace(/[\t\n\r]+/g, " ")
    .replace(/[\u0000-\u001f\u007f-\u009f\u061c\u200b\u200c\u200e\u200f\u202a-\u202e\u2060\u2066-\u2069]/g, "")
    .replace(/\s+/g, " ")
    .trim();
  return Array.from(cleaned).slice(0, maxCodePoints).join("").trim();
}

function validateBadge(raw, index) {
  if (typeof raw === "number") {
    if (!Number.isInteger(raw) || raw < 0 || raw > 999) {
      return { ok: false, error: `marks[${index}].n 必须为 0..999 的整数或不超过 ${MAX_BADGE_CODE_POINTS} 个字符的字符串。` };
    }
    return { ok: true, value: raw };
  }
  if (typeof raw === "string") {
    const text = sanitizeText(raw, MAX_BADGE_CODE_POINTS);
    if (!text) {
      return { ok: false, error: `marks[${index}].n 净化后不能为空。` };
    }
    return { ok: true, value: text };
  }
  return { ok: false, error: `marks[${index}].n 必须为 0..999 的整数或字符串。` };
}

function validatePoint(raw, fieldName) {
  if (!isPlainObject(raw) || !isViewportNumber(raw.x) || !isViewportNumber(raw.y)) {
    return { ok: false, error: `${fieldName} 必须为包含有限 x/y 数值的对象。` };
  }
  return { ok: true, value: { x: raw.x, y: raw.y } };
}

function clampTtlMs(ttlMs) {
  if (typeof ttlMs !== "number" || !Number.isFinite(ttlMs)) return DEFAULT_GUIDE_TTL_MS;
  return Math.min(MAX_GUIDE_TTL_MS, Math.max(MIN_GUIDE_TTL_MS, Math.round(ttlMs)));
}

function clearHostTimer(tabId) {
  const timer = activeGuideTimers.get(tabId);
  if (timer != null) {
    clearTimeout(timer);
    activeGuideTimers.delete(tabId);
  }
}

async function runPageScript(tabId, func, args, injectImpl) {
  const exec =
    typeof injectImpl === "function"
      ? injectImpl
      : globalThis.chrome?.scripting?.executeScript
        ? (details) => chrome.scripting.executeScript(details)
        : null;
  if (!exec) {
    throw new Error("chrome.scripting.executeScript 不可用。");
  }
  const res = await exec({
    target: { tabId },
    world: "ISOLATED",
    func,
    args,
  });
  return Array.isArray(res) ? res[0]?.result : res;
}

/**
 * 校验并归一化视觉引导标记数组。
 *
 * @param {unknown} marks 原始标记数组
 * @param {{ ttlMs?: number }} [options]
 * @returns {{ ok: true, marks: Array<object>, ttlMs: number } | { ok: false, error: string }}
 */
export function validateGuideMarks(marks, { ttlMs = DEFAULT_GUIDE_TTL_MS } = {}) {
  const clampedTtlMs = clampTtlMs(ttlMs);
  if (!Array.isArray(marks)) {
    return { ok: false, error: "marks 必须为数组。" };
  }
  if (marks.length === 0) {
    return { ok: false, error: "marks 不能为空。" };
  }
  if (marks.length > MAX_GUIDE_MARKS) {
    return { ok: false, error: `marks 数量不能超过 ${MAX_GUIDE_MARKS}。` };
  }

  const normalized = [];
  for (let i = 0; i < marks.length; i += 1) {
    const mark = marks[i];
    if (!isPlainObject(mark)) {
      return { ok: false, error: `marks[${i}] 必须为普通对象。` };
    }
    const kind = mark.kind;
    if (typeof kind !== "string" || !GUIDE_KINDS.includes(kind)) {
      const kindLabel = typeof kind === "string" ? kind : typeof kind;
      return { ok: false, error: `marks[${i}].kind 不受支持：${kindLabel}。` };
    }

    let strokeWidth;
    if (mark.strokeWidth !== undefined) {
      if (typeof mark.strokeWidth !== "number" || !Number.isFinite(mark.strokeWidth) || mark.strokeWidth <= 0) {
        return { ok: false, error: `marks[${i}].strokeWidth 必须为大于 0 的有限数字。` };
      }
      strokeWidth = Math.min(8, Math.max(1, mark.strokeWidth));
    }

    const color = sanitizeColor(mark.color, KIND_DEFAULT_COLORS[kind]);

    if (kind === "box") {
      if (!isViewportNumber(mark.x) || !isViewportNumber(mark.y) || !isViewportNumber(mark.w) || !isViewportNumber(mark.h)) {
        return { ok: false, error: `marks[${i}] box 需要有限的 x, y, w, h 数值。` };
      }
      if (mark.w <= 0 || mark.h <= 0) {
        return { ok: false, error: `marks[${i}] box 的 w 和 h 必须大于 0。` };
      }
      const out = { kind: "box", x: mark.x, y: mark.y, w: mark.w, h: mark.h, color };
      if (strokeWidth !== undefined) out.strokeWidth = strokeWidth;
      if (typeof mark.label === "string") {
        const label = sanitizeText(mark.label, MAX_TEXT_CODE_POINTS);
        if (label) out.label = label;
      }
      if (mark.n !== undefined) {
        const badge = validateBadge(mark.n, i);
        if (!badge.ok) return badge;
        out.n = badge.value;
      }
      normalized.push(out);
      continue;
    }

    if (kind === "ellipse") {
      if (!isViewportNumber(mark.cx) || !isViewportNumber(mark.cy) || !isViewportNumber(mark.rx) || !isViewportNumber(mark.ry)) {
        return { ok: false, error: `marks[${i}] ellipse 需要有限的 cx, cy, rx, ry 数值。` };
      }
      if (mark.rx <= 0 || mark.ry <= 0) {
        return { ok: false, error: `marks[${i}] ellipse 的 rx 和 ry 必须大于 0。` };
      }
      const out = { kind: "ellipse", cx: mark.cx, cy: mark.cy, rx: mark.rx, ry: mark.ry, color };
      if (strokeWidth !== undefined) out.strokeWidth = strokeWidth;
      if (typeof mark.label === "string") {
        const label = sanitizeText(mark.label, MAX_TEXT_CODE_POINTS);
        if (label) out.label = label;
      }
      if (mark.n !== undefined) {
        const badge = validateBadge(mark.n, i);
        if (!badge.ok) return badge;
        out.n = badge.value;
      }
      normalized.push(out);
      continue;
    }

    if (kind === "arrow") {
      if (!isViewportNumber(mark.x1) || !isViewportNumber(mark.y1) || !isViewportNumber(mark.x2) || !isViewportNumber(mark.y2)) {
        return { ok: false, error: `marks[${i}] arrow 需要有限的 x1, y1, x2, y2 数值。` };
      }
      const out = { kind: "arrow", x1: mark.x1, y1: mark.y1, x2: mark.x2, y2: mark.y2, color };
      if (strokeWidth !== undefined) out.strokeWidth = strokeWidth;
      if (typeof mark.label === "string") {
        const label = sanitizeText(mark.label, MAX_TEXT_CODE_POINTS);
        if (label) out.label = label;
      }
      normalized.push(out);
      continue;
    }

    if (kind === "label") {
      if (!isViewportNumber(mark.x) || !isViewportNumber(mark.y)) {
        return { ok: false, error: `marks[${i}] label 需要有限的 x, y 数值。` };
      }
      if (typeof mark.text !== "string") {
        return { ok: false, error: `marks[${i}] label 的 text 必须为字符串。` };
      }
      const text = sanitizeText(mark.text, MAX_TEXT_CODE_POINTS);
      let badgeValue;
      if (mark.n !== undefined) {
        const badge = validateBadge(mark.n, i);
        if (!badge.ok) return badge;
        badgeValue = badge.value;
      }
      if (text.length === 0 && badgeValue === undefined) {
        return { ok: false, error: `marks[${i}] label 至少需要非空 text 或有效的 n 编号。` };
      }
      const out = { kind: "label", x: mark.x, y: mark.y, text, color };
      if (strokeWidth !== undefined) out.strokeWidth = strokeWidth;
      if (badgeValue !== undefined) out.n = badgeValue;
      let anchorValue;
      if (mark.anchor !== undefined) {
        const anchor = validatePoint(mark.anchor, `marks[${i}].anchor`);
        if (!anchor.ok) return anchor;
        anchorValue = anchor.value;
      }
      if (mark.to !== undefined) {
        const to = validatePoint(mark.to, `marks[${i}].to`);
        if (!to.ok) return to;
        if (anchorValue === undefined) anchorValue = to.value;
      }
      if (anchorValue !== undefined) out.anchor = anchorValue;
      normalized.push(out);
      continue;
    }

    if (kind === "ghost") {
      if (typeof mark.op !== "string" || !GHOST_OPS.has(mark.op)) {
        return { ok: false, error: `marks[${i}] ghost 的 op 必须为 click、drag 或 hover。` };
      }
      const from = validatePoint(mark.from, `marks[${i}].from`);
      if (!from.ok) return from;
      let toValue;
      if (mark.op === "drag" || mark.to !== undefined) {
        const to = validatePoint(mark.to, `marks[${i}].to`);
        if (!to.ok) return to;
        toValue = to.value;
      }
      let ghostTtlMs = DEFAULT_GHOST_TTL_MS;
      if (mark.ttlMs !== undefined) {
        if (typeof mark.ttlMs !== "number" || !Number.isFinite(mark.ttlMs) || mark.ttlMs <= 0) {
          return { ok: false, error: `marks[${i}].ttlMs 必须为大于 0 的有限数字。` };
        }
        ghostTtlMs = Math.min(MAX_GHOST_TTL_MS, Math.max(MIN_GHOST_TTL_MS, Math.round(mark.ttlMs)));
      }
      const out = { kind: "ghost", op: mark.op, from: from.value, color, ttlMs: ghostTtlMs };
      if (toValue !== undefined) out.to = toValue;
      if (strokeWidth !== undefined) out.strokeWidth = strokeWidth;
      normalized.push(out);
    }
  }

  return { ok: true, marks: normalized, ttlMs: clampedTtlMs };
}

/**
 * 在页面 ISOLATED 世界渲染视觉引导 SVG 叠层。
 * 必须保持 100% 自包含（不得引用任何模块级常量、函数或闭包）。
 *
 * @param {{ marks?: Array<object>, ttlMs?: number }} payload
 * @returns {{ ok: true, rendered: number, hostId: string, ttlMs: number } | { ok: false, error: string }}
 */
export function renderGuideInPage(payload) {
  const HOST_ID = "pagelens-visual-guide-host";
  const GUIDE_ATTR = "data-pagelens-guide";
  const STATE_KEY = Symbol.for("pagelens.visualGuide.state");
  const SVG_NS = "http://www.w3.org/2000/svg";
  const HOST_STYLE =
    "position:fixed;inset:0;width:100vw;height:100vh;pointer-events:none;z-index:2147483646;contain:strict;margin:0;padding:0;border:0;background:transparent;";
  const DEFAULT_TTL = 8000;
  const MIN_TTL = 500;
  const MAX_TTL = 20000;
  const MAX_MARKS = 24;
  const MAX_COORD = 100000;
  const DEFAULT_COLORS = {
    box: "#f97316",
    ellipse: "#ef4444",
    arrow: "#f97316",
    label: "#0f172a",
    ghost: "#0ea5e9",
  };
  const COLOR_NAMES = new Set([
    "red",
    "orange",
    "gold",
    "yellow",
    "green",
    "teal",
    "cyan",
    "blue",
    "indigo",
    "purple",
    "pink",
    "white",
    "black",
    "gray",
    "grey",
    "coral",
    "lime",
    "skyblue",
    "violet",
    "crimson",
    "tomato",
  ]);
  const HEX_RE = /^#(?:[0-9a-f]{3}|[0-9a-f]{4}|[0-9a-f]{6}|[0-9a-f]{8})$/i;
  const RGB_RE = /^rgb\(\s*(\d+(?:\.\d+)?)\s*,\s*(\d+(?:\.\d+)?)\s*,\s*(\d+(?:\.\d+)?)\s*\)$/i;
  const RGBA_RE =
    /^rgba\(\s*(\d+(?:\.\d+)?)\s*,\s*(\d+(?:\.\d+)?)\s*,\s*(\d+(?:\.\d+)?)\s*,\s*(0?\.\d+|\d+(?:\.\d+)?)\s*\)$/i;
  const FONT_FAMILY = "-apple-system, BlinkMacSystemFont, 'Segoe UI', system-ui, sans-serif";

  const docRoot = typeof document !== "undefined" ? document.documentElement : null;
  if (!docRoot) {
    return { ok: false, error: "no_document_root" };
  }

  const getAttr = (el, name) => {
    try {
      if (typeof Element !== "undefined" && typeof Element.prototype?.getAttribute === "function") {
        return Element.prototype.getAttribute.call(el, name);
      }
    } catch {
      return null;
    }
    return typeof el.getAttribute === "function" ? el.getAttribute(name) : null;
  };
  const removeNode = (el) => {
    try {
      if (typeof Element !== "undefined" && typeof Element.prototype?.remove === "function") {
        Element.prototype.remove.call(el);
        return;
      }
    } catch {}
    if (typeof el.remove === "function") el.remove();
    else if (el.parentNode) el.parentNode.removeChild(el);
  };

  let host = document.getElementById(HOST_ID);
  let state = null;
  if (host) {
    if (getAttr(host, GUIDE_ATTR) !== "1") {
      return { ok: false, error: "host_id_conflict" };
    }
    const prev = host[STATE_KEY];
    if (prev && typeof prev === "object") {
      if (prev.timer != null) clearTimeout(prev.timer);
      if (Array.isArray(prev.ghostTimers)) {
        for (const gt of prev.ghostTimers) clearTimeout(gt);
      }
      if (prev.shadow) {
        state = prev;
        state.timer = null;
        state.ghostTimers = [];
        state.seq = (Number(prev.seq) || 0) + 1;
      }
    }
    if (!state) {
      removeNode(host);
      host = null;
    }
  }

  if (!host) {
    host = document.createElement("div");
    host.id = HOST_ID;
    host.setAttribute(GUIDE_ATTR, "1");
    host.setAttribute("aria-hidden", "true");
    host.style.cssText = HOST_STYLE;
    const shadow = host.attachShadow({ mode: "closed" });
    docRoot.appendChild(host);
    state = { shadow, timer: null, ghostTimers: [], seq: 1 };
    host[STATE_KEY] = state;
  } else {
    host.setAttribute(GUIDE_ATTR, "1");
    host.setAttribute("aria-hidden", "true");
    host.style.cssText = HOST_STYLE;
    if (!host.parentNode) docRoot.appendChild(host);
  }

  const mySeq = state.seq;
  const shadow = state.shadow;
  while (shadow.firstChild) shadow.removeChild(shadow.firstChild);

  const styleEl = document.createElement("style");
  styleEl.textContent =
    ":host { all: initial; position: fixed !important; inset: 0 !important; width: 100vw !important; height: 100vh !important; pointer-events: none !important; z-index: 2147483646 !important; contain: strict !important; margin: 0 !important; padding: 0 !important; border: 0 !important; background: transparent !important; }" +
    " svg, * { pointer-events: none !important; user-select: none !important; }";
  shadow.appendChild(styleEl);

  const rawW = (typeof window !== "undefined" && Number(window.innerWidth)) || Number(docRoot.clientWidth) || 1280;
  const rawH = (typeof window !== "undefined" && Number(window.innerHeight)) || Number(docRoot.clientHeight) || 720;
  const vw = Number.isFinite(rawW) && rawW > 0 ? rawW : 1280;
  const vh = Number.isFinite(rawH) && rawH > 0 ? rawH : 720;

  const isPlain = (v) => {
    if (v === null || typeof v !== "object" || Array.isArray(v)) return false;
    const proto = Object.getPrototypeOf(v);
    return proto === Object.prototype || proto === null;
  };
  const isNum = (v) => typeof v === "number" && Number.isFinite(v) && Math.abs(v) <= MAX_COORD;
  const cleanStroke = (v, fallback) =>
    typeof v === "number" && Number.isFinite(v) && v > 0 ? Math.min(8, Math.max(1, v)) : fallback;

  const cleanColor = (v, fallback) => {
    if (typeof v !== "string") return fallback;
    const trimmed = v.trim();
    if (!trimmed || trimmed.length > 64) return fallback;
    if (HEX_RE.test(trimmed)) return trimmed.toLowerCase();
    const lower = trimmed.toLowerCase();
    if (COLOR_NAMES.has(lower)) return lower;
    const rgbMatch = RGB_RE.exec(trimmed);
    if (rgbMatch) {
      const r = Number(rgbMatch[1]);
      const g = Number(rgbMatch[2]);
      const b = Number(rgbMatch[3]);
      if (Number.isFinite(r) && Number.isFinite(g) && Number.isFinite(b) && r <= 255 && g <= 255 && b <= 255) {
        return `rgb(${Math.round(r)}, ${Math.round(g)}, ${Math.round(b)})`;
      }
      return fallback;
    }
    const rgbaMatch = RGBA_RE.exec(trimmed);
    if (rgbaMatch) {
      const r = Number(rgbaMatch[1]);
      const g = Number(rgbaMatch[2]);
      const b = Number(rgbaMatch[3]);
      const a = Number(rgbaMatch[4]);
      if (
        Number.isFinite(r) &&
        Number.isFinite(g) &&
        Number.isFinite(b) &&
        Number.isFinite(a) &&
        r <= 255 &&
        g <= 255 &&
        b <= 255 &&
        a >= 0 &&
        a <= 1
      ) {
        return `rgba(${Math.round(r)}, ${Math.round(g)}, ${Math.round(b)}, ${a})`;
      }
      return fallback;
    }
    return fallback;
  };

  const stripBlock = (input, tagName) => {
    const openToken = `<${tagName}`;
    const closeToken = `</${tagName}`;
    const lower = input.toLowerCase();
    let out = "";
    let pos = 0;
    while (pos < input.length) {
      const start = lower.indexOf(openToken, pos);
      if (start === -1) {
        out += input.slice(pos);
        break;
      }
      const nextCode = lower.charCodeAt(start + openToken.length);
      const isBoundary = Number.isNaN(nextCode) || nextCode === 62 || nextCode === 47 || nextCode <= 32;
      if (!isBoundary) {
        out += input.slice(pos, start + openToken.length);
        pos = start + openToken.length;
        continue;
      }
      out += input.slice(pos, start);
      const close = lower.indexOf(closeToken, start + openToken.length);
      if (close === -1) break;
      const closeEnd = lower.indexOf(">", close + closeToken.length);
      if (closeEnd === -1) break;
      pos = closeEnd + 1;
    }
    return out;
  };

  const stripTags = (input) => {
    let out = "";
    let pos = 0;
    while (pos < input.length) {
      const lt = input.indexOf("<", pos);
      if (lt === -1) {
        out += input.slice(pos);
        break;
      }
      out += input.slice(pos, lt);
      const next = input[lt + 1] || "";
      if (/[a-zA-Z!/]/.test(next)) {
        const gt = input.indexOf(">", lt + 1);
        if (gt === -1) break;
        pos = gt + 1;
      } else {
        pos = lt + 1;
      }
    }
    return out;
  };

  const cleanText = (v, maxLen) => {
    if (typeof v !== "string") return "";
    const capped = v.length > 4096 ? v.slice(0, 4096) : v;
    const noBlocks = stripBlock(stripBlock(capped, "script"), "style");
    const stripped = stripTags(noBlocks)
      .replace(/[<>]/g, "")
      .replace(/[\t\n\r]+/g, " ")
      .replace(/[\u0000-\u001f\u007f-\u009f\u061c\u200b\u200c\u200e\u200f\u202a-\u202e\u2060\u2066-\u2069]/g, "")
      .replace(/\s+/g, " ")
      .trim();
    return Array.from(stripped).slice(0, maxLen).join("").trim();
  };

  const cleanBadge = (v) => {
    if (typeof v === "number") {
      return Number.isInteger(v) && v >= 0 && v <= 999 ? String(v) : "";
    }
    if (typeof v === "string") return cleanText(v, 6);
    return "";
  };

  const estimateTextWidth = (str) => {
    let width = 0;
    for (const ch of str) {
      const cp = ch.codePointAt(0) || 0;
      if (
        (cp >= 0x1100 && cp <= 0x115f) ||
        (cp >= 0x2e80 && cp <= 0xa4cf) ||
        (cp >= 0xac00 && cp <= 0xd7a3) ||
        (cp >= 0xf900 && cp <= 0xfaff) ||
        (cp >= 0xfe10 && cp <= 0xfe6f) ||
        (cp >= 0xff00 && cp <= 0xff60) ||
        (cp >= 0xffe0 && cp <= 0xffe6) ||
        cp >= 0x1f000
      ) {
        width += 13;
      } else if (cp >= 0x41 && cp <= 0x5a) {
        width += 8.2;
      } else if ("iIl1.,:;|!'` ".includes(ch)) {
        width += 4.2;
      } else {
        width += 7.2;
      }
    }
    return Math.ceil(width);
  };

  const mkEl = (tag, attrs) => {
    const el = document.createElementNS(SVG_NS, tag);
    el.setAttribute("pointer-events", "none");
    if (attrs) {
      for (const key of Object.keys(attrs)) {
        el.setAttribute(key, String(attrs[key]));
      }
    }
    return el;
  };

  const svg = mkEl("svg", {
    width: "100%",
    height: "100%",
    viewBox: `0 0 ${vw} ${vh}`,
    "aria-hidden": "true",
    xmlns: SVG_NS,
  });
  const defs = mkEl("defs");
  svg.appendChild(defs);

  const arrowMarkerMap = new Map();
  let arrowMarkerSeq = 0;
  const getArrowMarkerId = (color) => {
    const existing = arrowMarkerMap.get(color);
    if (existing) return existing;
    arrowMarkerSeq += 1;
    const id = `pl-guide-arrow-${arrowMarkerSeq}`;
    const marker = mkEl("marker", {
      id,
      viewBox: "0 0 10 10",
      refX: "8.5",
      refY: "5",
      markerWidth: "6.5",
      markerHeight: "6.5",
      orient: "auto",
    });
    const path = mkEl("path", {
      d: "M 0 1 L 10 5 L 0 9 L 2.2 5 z",
      fill: color,
      stroke: "#ffffff",
      "stroke-width": "0.6",
      "stroke-linejoin": "round",
    });
    marker.appendChild(path);
    defs.appendChild(marker);
    arrowMarkerMap.set(color, id);
    return id;
  };

  const measurePill = (text, badgeText) => {
    const pillH = 22;
    const hasBadge = badgeText.length > 0;
    const hasText = text.length > 0;
    const badgeW = hasBadge ? (badgeText.length <= 2 ? 18 : Math.max(22, estimateTextWidth(badgeText) + 10)) : 0;
    const textW = hasText ? estimateTextWidth(text) : 0;
    const padX = hasBadge && hasText ? 6 : 8;
    const gap = hasBadge && hasText ? 6 : 0;
    const pillW =
      hasBadge && !hasText
        ? Math.max(22, badgeW + 4)
        : Math.max(24, padX + badgeW + gap + textW + 8);
    return { pillW, pillH, hasBadge, hasText, badgeW, padX, gap };
  };

  const appendPill = (parent, x, y, text, color, badgeText) => {
    const m = measurePill(text, badgeText);
    const pillGroup = mkEl("g");
    const cy = y + m.pillH / 2;

    if (m.hasBadge && !m.hasText) {
      if (badgeText.length <= 2) {
        pillGroup.appendChild(
          mkEl("circle", {
            cx: x + m.pillW / 2,
            cy,
            r: 10,
            fill: color,
            stroke: "#ffffff",
            "stroke-width": 1.6,
          }),
        );
      } else {
        pillGroup.appendChild(
          mkEl("rect", {
            x,
            y,
            width: m.pillW,
            height: m.pillH,
            rx: 11,
            ry: 11,
            fill: color,
            stroke: "#ffffff",
            "stroke-width": 1.4,
          }),
        );
      }
      const badgeEl = mkEl("text", {
        x: x + m.pillW / 2,
        y: cy,
        fill: "#ffffff",
        "font-size": 11,
        "font-weight": 700,
        "font-family": FONT_FAMILY,
        "text-anchor": "middle",
        "dominant-baseline": "central",
      });
      badgeEl.textContent = badgeText;
      pillGroup.appendChild(badgeEl);
      parent.appendChild(pillGroup);
      return m;
    }

    pillGroup.appendChild(
      mkEl("rect", {
        x,
        y,
        width: m.pillW,
        height: m.pillH,
        rx: 11,
        ry: 11,
        fill: "rgba(15, 23, 42, 0.92)",
        stroke: color,
        "stroke-width": 1.4,
      }),
    );

    let cursorX = x + m.padX;
    if (m.hasBadge) {
      const bx = cursorX + m.badgeW / 2;
      if (badgeText.length <= 2) {
        pillGroup.appendChild(
          mkEl("circle", {
            cx: bx,
            cy,
            r: 8,
            fill: color,
            stroke: "#ffffff",
            "stroke-width": 1.2,
          }),
        );
      } else {
        pillGroup.appendChild(
          mkEl("rect", {
            x: cursorX,
            y: y + 3,
            width: m.badgeW,
            height: 16,
            rx: 8,
            ry: 8,
            fill: color,
            stroke: "#ffffff",
            "stroke-width": 1,
          }),
        );
      }
      const badgeEl = mkEl("text", {
        x: bx,
        y: cy,
        fill: "#ffffff",
        "font-size": 10.5,
        "font-weight": 700,
        "font-family": FONT_FAMILY,
        "text-anchor": "middle",
        "dominant-baseline": "central",
      });
      badgeEl.textContent = badgeText;
      pillGroup.appendChild(badgeEl);
      cursorX += m.badgeW + m.gap;
    }

    if (m.hasText) {
      const textEl = mkEl("text", {
        x: cursorX,
        y: cy,
        fill: "#ffffff",
        "font-size": 12,
        "font-weight": 600,
        "font-family": FONT_FAMILY,
        "dominant-baseline": "central",
      });
      textEl.textContent = text;
      pillGroup.appendChild(textEl);
    }

    parent.appendChild(pillGroup);
    return m;
  };

  const rawTtl = payload && typeof payload === "object" ? payload.ttlMs : undefined;
  const clampedTtl =
    typeof rawTtl === "number" && Number.isFinite(rawTtl)
      ? Math.min(MAX_TTL, Math.max(MIN_TTL, Math.round(rawTtl)))
      : DEFAULT_TTL;

  const rawMarks = payload && Array.isArray(payload.marks) ? payload.marks.slice(0, MAX_MARKS) : [];
  let rendered = 0;

  for (let i = 0; i < rawMarks.length; i += 1) {
    const mark = rawMarks[i];
    if (!isPlain(mark)) continue;
    const kind = mark.kind;

    if (kind === "box") {
      if (!isNum(mark.x) || !isNum(mark.y) || !isNum(mark.w) || !isNum(mark.h) || mark.w <= 0 || mark.h <= 0) {
        continue;
      }
      const color = cleanColor(mark.color, DEFAULT_COLORS.box);
      const sw = cleanStroke(mark.strokeWidth, 2.5);
      const labelText = cleanText(mark.label, 80);
      const badgeText = mark.n !== undefined ? cleanBadge(mark.n) : "";
      const g = mkEl("g", { "data-guide-kind": "box" });
      g.appendChild(
        mkEl("rect", {
          x: mark.x,
          y: mark.y,
          width: mark.w,
          height: mark.h,
          rx: 6,
          ry: 6,
          fill: "none",
          stroke: "rgba(255, 255, 255, 0.92)",
          "stroke-width": sw + 2.5,
        }),
      );
      g.appendChild(
        mkEl("rect", {
          x: mark.x,
          y: mark.y,
          width: mark.w,
          height: mark.h,
          rx: 6,
          ry: 6,
          fill: "none",
          stroke: color,
          "stroke-width": sw,
        }),
      );
      if (labelText || badgeText) {
        const px = vw > 64 ? Math.max(2, Math.min(vw - 28, mark.x)) : mark.x;
        const py = mark.y >= 28 ? mark.y - 26 : mark.y + 4;
        appendPill(g, px, py, labelText, color, badgeText);
      }
      svg.appendChild(g);
      rendered += 1;
      continue;
    }

    if (kind === "ellipse") {
      if (!isNum(mark.cx) || !isNum(mark.cy) || !isNum(mark.rx) || !isNum(mark.ry) || mark.rx <= 0 || mark.ry <= 0) {
        continue;
      }
      const color = cleanColor(mark.color, DEFAULT_COLORS.ellipse);
      const sw = cleanStroke(mark.strokeWidth, 2.5);
      const labelText = cleanText(mark.label, 80);
      const badgeText = mark.n !== undefined ? cleanBadge(mark.n) : "";
      const g = mkEl("g", { "data-guide-kind": "ellipse" });
      g.appendChild(
        mkEl("ellipse", {
          cx: mark.cx,
          cy: mark.cy,
          rx: mark.rx,
          ry: mark.ry,
          fill: "none",
          stroke: "rgba(255, 255, 255, 0.92)",
          "stroke-width": sw + 2.5,
        }),
      );
      g.appendChild(
        mkEl("ellipse", {
          cx: mark.cx,
          cy: mark.cy,
          rx: mark.rx,
          ry: mark.ry,
          fill: "none",
          stroke: color,
          "stroke-width": sw,
        }),
      );
      if (labelText || badgeText) {
        const top = mark.cy - mark.ry;
        const left = mark.cx - mark.rx;
        const px = vw > 64 ? Math.max(2, Math.min(vw - 28, left)) : left;
        const py = top >= 28 ? top - 26 : top + 4;
        appendPill(g, px, py, labelText, color, badgeText);
      }
      svg.appendChild(g);
      rendered += 1;
      continue;
    }

    if (kind === "arrow") {
      if (!isNum(mark.x1) || !isNum(mark.y1) || !isNum(mark.x2) || !isNum(mark.y2)) {
        continue;
      }
      const color = cleanColor(mark.color, DEFAULT_COLORS.arrow);
      const sw = cleanStroke(mark.strokeWidth, 2.5);
      const labelText = cleanText(mark.label, 80);
      const markerId = getArrowMarkerId(color);
      const g = mkEl("g", { "data-guide-kind": "arrow" });
      g.appendChild(
        mkEl("line", {
          x1: mark.x1,
          y1: mark.y1,
          x2: mark.x2,
          y2: mark.y2,
          stroke: "rgba(255, 255, 255, 0.9)",
          "stroke-width": sw + 2.5,
          "stroke-linecap": "round",
        }),
      );
      g.appendChild(
        mkEl("line", {
          x1: mark.x1,
          y1: mark.y1,
          x2: mark.x2,
          y2: mark.y2,
          stroke: color,
          "stroke-width": sw,
          "stroke-linecap": "round",
          "marker-end": `url(#${markerId})`,
        }),
      );
      if (labelText) {
        const mx = (mark.x1 + mark.x2) / 2 - 12;
        const my = (mark.y1 + mark.y2) / 2 - 26;
        const px = vw > 64 ? Math.max(2, Math.min(vw - 28, mx)) : mx;
        const py = vh > 40 ? Math.max(2, Math.min(vh - 26, my)) : my;
        appendPill(g, px, py, labelText, color, "");
      }
      svg.appendChild(g);
      rendered += 1;
      continue;
    }

    if (kind === "label") {
      if (!isNum(mark.x) || !isNum(mark.y)) continue;
      const color = cleanColor(mark.color, DEFAULT_COLORS.label);
      const labelText = typeof mark.text === "string" ? cleanText(mark.text, 80) : "";
      const badgeText = mark.n !== undefined ? cleanBadge(mark.n) : "";
      if (!labelText && !badgeText) continue;
      const g = mkEl("g", { "data-guide-kind": "label" });
      const rawAnchor = mark.anchor !== undefined ? mark.anchor : mark.to;
      if (isPlain(rawAnchor) && isNum(rawAnchor.x) && isNum(rawAnchor.y)) {
        const dims = measurePill(labelText, badgeText);
        const lx = mark.x + dims.pillW / 2;
        const ly = mark.y + dims.pillH / 2;
        g.appendChild(
          mkEl("line", {
            x1: lx,
            y1: ly,
            x2: rawAnchor.x,
            y2: rawAnchor.y,
            stroke: "rgba(255, 255, 255, 0.85)",
            "stroke-width": 3.2,
            "stroke-linecap": "round",
          }),
        );
        g.appendChild(
          mkEl("line", {
            x1: lx,
            y1: ly,
            x2: rawAnchor.x,
            y2: rawAnchor.y,
            stroke: color,
            "stroke-width": 1.6,
            "stroke-dasharray": "4 3",
            "stroke-linecap": "round",
          }),
        );
        g.appendChild(
          mkEl("circle", {
            cx: rawAnchor.x,
            cy: rawAnchor.y,
            r: 4,
            fill: color,
            stroke: "#ffffff",
            "stroke-width": 1.5,
          }),
        );
      }
      appendPill(g, mark.x, mark.y, labelText, color, badgeText);
      svg.appendChild(g);
      rendered += 1;
      continue;
    }

    if (kind === "ghost") {
      const op = mark.op;
      if (op !== "click" && op !== "drag" && op !== "hover") continue;
      if (!isPlain(mark.from) || !isNum(mark.from.x) || !isNum(mark.from.y)) continue;
      if (op === "drag" && (!isPlain(mark.to) || !isNum(mark.to.x) || !isNum(mark.to.y))) continue;
      const color = cleanColor(mark.color, DEFAULT_COLORS.ghost);
      const sw = cleanStroke(mark.strokeWidth, 2);
      const ghostTtl =
        typeof mark.ttlMs === "number" && Number.isFinite(mark.ttlMs) && mark.ttlMs > 0
          ? Math.min(600, Math.max(100, Math.round(mark.ttlMs)))
          : 600;
      const g = mkEl("g", { "data-guide-kind": "ghost" });

      if (op === "drag") {
        const markerId = getArrowMarkerId(color);
        g.appendChild(
          mkEl("line", {
            x1: mark.from.x,
            y1: mark.from.y,
            x2: mark.to.x,
            y2: mark.to.y,
            stroke: "rgba(255, 255, 255, 0.8)",
            "stroke-width": sw + 2,
            "stroke-dasharray": "6 5",
            "stroke-linecap": "round",
          }),
        );
        g.appendChild(
          mkEl("line", {
            x1: mark.from.x,
            y1: mark.from.y,
            x2: mark.to.x,
            y2: mark.to.y,
            stroke: color,
            "stroke-width": sw,
            "stroke-dasharray": "6 5",
            "stroke-linecap": "round",
            "marker-end": `url(#${markerId})`,
          }),
        );
        g.appendChild(
          mkEl("circle", {
            cx: mark.from.x,
            cy: mark.from.y,
            r: 9,
            fill: "none",
            stroke: color,
            "stroke-width": sw,
            opacity: "0.85",
          }),
        );
        g.appendChild(
          mkEl("circle", {
            cx: mark.from.x,
            cy: mark.from.y,
            r: 3.5,
            fill: color,
            stroke: "#ffffff",
            "stroke-width": 1.2,
          }),
        );
        g.appendChild(
          mkEl("circle", {
            cx: mark.to.x,
            cy: mark.to.y,
            r: 7,
            fill: color,
            "fill-opacity": "0.18",
            stroke: color,
            "stroke-width": sw,
          }),
        );
      } else if (op === "click") {
        g.appendChild(
          mkEl("circle", {
            cx: mark.from.x,
            cy: mark.from.y,
            r: 20,
            fill: "none",
            stroke: color,
            "stroke-width": 1.5,
            opacity: "0.35",
          }),
        );
        g.appendChild(
          mkEl("circle", {
            cx: mark.from.x,
            cy: mark.from.y,
            r: 12,
            fill: "none",
            stroke: color,
            "stroke-width": sw,
            opacity: "0.75",
          }),
        );
        g.appendChild(
          mkEl("circle", {
            cx: mark.from.x,
            cy: mark.from.y,
            r: 4.5,
            fill: color,
            stroke: "#ffffff",
            "stroke-width": 1.5,
          }),
        );
      } else {
        g.appendChild(
          mkEl("circle", {
            cx: mark.from.x,
            cy: mark.from.y,
            r: 18,
            fill: color,
            "fill-opacity": "0.18",
            stroke: color,
            "stroke-width": 1.5,
            "stroke-opacity": "0.65",
          }),
        );
      }

      svg.appendChild(g);
      rendered += 1;
      const ghostTimer = setTimeout(() => {
        if (host[STATE_KEY] !== state || state.seq !== mySeq) return;
        if (typeof g.remove === "function") g.remove();
        else if (g.parentNode) g.parentNode.removeChild(g);
      }, ghostTtl);
      if (ghostTimer && typeof ghostTimer.unref === "function") ghostTimer.unref();
      state.ghostTimers.push(ghostTimer);
    }
  }

  shadow.appendChild(svg);

  const expireTimer = setTimeout(() => {
    if (host[STATE_KEY] !== state || state.seq !== mySeq) return;
    if (Array.isArray(state.ghostTimers)) {
      for (const gt of state.ghostTimers) clearTimeout(gt);
      state.ghostTimers = [];
    }
    state.timer = null;
    while (shadow.firstChild) shadow.removeChild(shadow.firstChild);
    delete host[STATE_KEY];
    removeNode(host);
  }, clampedTtl);
  if (expireTimer && typeof expireTimer.unref === "function") expireTimer.unref();
  state.timer = expireTimer;

  return { ok: true, rendered, hostId: HOST_ID, ttlMs: clampedTtl };
}

/**
 * 清理页面上的视觉引导叠层。
 * 必须保持 100% 自包含（不得引用任何模块级常量、函数或闭包）。
 *
 * @returns {boolean} 是否实际移除了已有的引导叠层宿主节点
 */
export function clearGuideInPage() {
  const HOST_ID = "pagelens-visual-guide-host";
  const GUIDE_ATTR = "data-pagelens-guide";
  const STATE_KEY = Symbol.for("pagelens.visualGuide.state");
  if (typeof document === "undefined" || typeof document.getElementById !== "function") return false;
  const host = document.getElementById(HOST_ID);
  if (!host) return false;
  let attr = null;
  try {
    if (typeof Element !== "undefined" && typeof Element.prototype?.getAttribute === "function") {
      attr = Element.prototype.getAttribute.call(host, GUIDE_ATTR);
    } else if (typeof host.getAttribute === "function") {
      attr = host.getAttribute(GUIDE_ATTR);
    }
  } catch {
    return false;
  }
  if (attr !== "1") return false;
  const state = host[STATE_KEY];
  if (state && typeof state === "object") {
    if (state.timer != null) clearTimeout(state.timer);
    if (Array.isArray(state.ghostTimers)) {
      for (const gt of state.ghostTimers) clearTimeout(gt);
      state.ghostTimers = [];
    }
    state.timer = null;
    state.seq = (Number(state.seq) || 0) + 1;
    if (state.shadow) {
      while (state.shadow.firstChild) state.shadow.removeChild(state.shadow.firstChild);
    }
  }
  delete host[STATE_KEY];
  try {
    if (typeof Element !== "undefined" && typeof Element.prototype?.remove === "function") {
      Element.prototype.remove.call(host);
      return true;
    }
  } catch {}
  if (typeof host.remove === "function") host.remove();
  else if (host.parentNode) host.parentNode.removeChild(host);
  return true;
}

/**
 * 判断指定标签页当前是否有活动视觉引导叠层。
 *
 * @param {number} tabId
 * @returns {boolean}
 */
export function hasActiveVisualGuide(tabId) {
  return activeGuideTabs.has(tabId);
}

/**
 * 将指定标签页标记为已清理并取消宿主侧 TTL 定时器。
 *
 * @param {number} tabId
 * @returns {boolean} 清理前是否处于活动状态
 */
export function markVisualGuideCleared(tabId) {
  clearHostTimer(tabId);
  const wasActive = activeGuideTabs.delete(tabId);
  const st = tabState.get(tabId);
  if (st) {
    st.seq += 1;
    st.clearedSeq = st.seq;
    st.timerSeq += 1;
    pruneTabState(tabId);
  }
  return wasActive;
}

/**
 * 清理指定标签页的视觉引导叠层；若宿主记录未激活则 0ms 直接跳过。
 *
 * @param {number} tabId
 * @param {{ injectImpl?: Function | null, waitFrame?: boolean }} [options]
 * @returns {Promise<{ ok: boolean, cleared: boolean, waitedMs: number, skipped?: boolean, error?: string }>}
 */
export async function clearVisualGuide(tabId, { injectImpl = null, waitFrame = true } = {}) {
  if (!Number.isInteger(tabId) || tabId <= 0) {
    return { ok: false, cleared: false, waitedMs: 0, error: "无效的 tabId。" };
  }
  const existing = tabState.get(tabId);
  if (!activeGuideTabs.has(tabId) && !(existing && existing.inFlight > 0)) {
    return { ok: true, cleared: false, waitedMs: 0, skipped: true };
  }

  const st = getOrCreateTabState(tabId);
  const mySeq = (st.seq += 1);
  st.clearedSeq = mySeq;
  st.inFlight += 1;
  let result;
  try {
    result = await runPageScript(tabId, clearGuideInPage, [], injectImpl);
  } catch (err) {
    if (st.appliedSeq < mySeq) {
      clearHostTimer(tabId);
      activeGuideTabs.delete(tabId);
      st.timerSeq += 1;
    }
    return { ok: false, cleared: false, waitedMs: 0, error: err?.message || String(err) };
  } finally {
    st.inFlight -= 1;
    pruneTabState(tabId);
  }

  if (st.appliedSeq < mySeq) {
    clearHostTimer(tabId);
    activeGuideTabs.delete(tabId);
    st.timerSeq += 1;
    pruneTabState(tabId);
  }

  if (result === true && waitFrame) {
    await new Promise((resolve) => setTimeout(resolve, FRAME_WAIT_MS));
    return { ok: true, cleared: true, waitedMs: FRAME_WAIT_MS };
  }
  return { ok: true, cleared: result === true, waitedMs: 0 };
}

/**
 * 校验并在指定标签页展示视觉引导叠层（或 clear=true 时直接清理）。
 *
 * @param {number} tabId
 * @param {{ marks?: Array<object>, ttlMs?: number, clear?: boolean }} [spec]
 * @param {{ injectImpl?: Function | null }} [options]
 * @returns {Promise<object>}
 */
export async function showVisualGuide(
  tabId,
  { marks = [], ttlMs = DEFAULT_GUIDE_TTL_MS, clear = false } = {},
  { injectImpl = null } = {},
) {
  if (!Number.isInteger(tabId) || tabId <= 0) {
    return { ok: false, error: "无效的 tabId。" };
  }
  if (clear === true) {
    const res = await clearVisualGuide(tabId, { injectImpl, waitFrame: false });
    return { ...res, hostId: GUIDE_HOST_ID };
  }

  const validated = validateGuideMarks(marks, { ttlMs });
  if (!validated.ok) {
    return { ok: false, error: validated.error };
  }

  const st = getOrCreateTabState(tabId);
  const mySeq = (st.seq += 1);
  const clearedBefore = st.clearedSeq;
  st.inFlight += 1;

  let res;
  try {
    res = await runPageScript(
      tabId,
      renderGuideInPage,
      [{ marks: validated.marks, ttlMs: validated.ttlMs }],
      injectImpl,
    );
  } catch (err) {
    st.inFlight -= 1;
    pruneTabState(tabId);
    return { ok: false, error: err?.message || String(err) };
  }
  st.inFlight -= 1;

  if (!res || res.ok === false) {
    pruneTabState(tabId);
    return { ok: false, error: res?.error || "overlay_render_failed" };
  }

  if (st.clearedSeq > clearedBefore) {
    if (st.appliedSeq <= st.clearedSeq) {
      try {
        await runPageScript(tabId, clearGuideInPage, [], injectImpl);
      } catch {}
    }
    pruneTabState(tabId);
    return { ok: false, error: "cancelled_by_clear" };
  }

  if (mySeq > st.appliedSeq) {
    st.appliedSeq = mySeq;
    const timerSeq = (st.timerSeq += 1);
    clearHostTimer(tabId);
    activeGuideTabs.add(tabId);
    const timer = setTimeout(() => {
      if (st.timerSeq !== timerSeq) return;
      clearHostTimer(tabId);
      activeGuideTabs.delete(tabId);
      pruneTabState(tabId);
    }, validated.ttlMs + HOST_TTL_SLACK_MS);
    if (timer && typeof timer.unref === "function") timer.unref();
    activeGuideTimers.set(tabId, timer);
  }

  return {
    ok: true,
    rendered: res.rendered ?? validated.marks.length,
    hostId: GUIDE_HOST_ID,
    ttlMs: validated.ttlMs,
  };
}
