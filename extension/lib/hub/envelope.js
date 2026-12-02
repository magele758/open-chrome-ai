/**
 * 外部 Agent 上下文信封（出站 E2 默认 / E1 显式 opt-in / E0 硬排除）与入站输出净化。
 * 网页内容永远走独立 data-channel attachment，绝不拼入 goal 指令区。
 */

import { detectInjection, wrapUntrusted } from "../untrusted.js";
import { urlOrigin } from "../agent/trust/tool-classes.js";
import { assertNoE0Leak, redactForEgress, stripSensitiveUrl } from "./egress-redact.js";

export const EGRESS_BLOCKED = "EGRESS_BLOCKED";

// 控制字符（保留 \t \n \r）+ Unicode 双向控制 / RLO 欺骗 / 零宽字符
const UNSAFE_CHARS_RE = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F-\u009F\u202A-\u202E\u2066-\u2069\u200B-\u200D\uFEFF]/g;
const SPOOFED_PAGELENS_TAG_RE = /<\s*(\/?\s*pagelens_[a-z0-9_-]*)/gi;
const PAGELENS_TOKEN_ECHO_RE = /(?<![A-Za-z0-9_-])plk_[A-Za-z0-9_-]{43}(?![A-Za-z0-9_-])/g;

function utf8Bytes(str) {
  const s = String(str ?? "");
  if (typeof Buffer !== "undefined") return Buffer.byteLength(s, "utf8");
  return new TextEncoder().encode(s).byteLength;
}

function makeEgressBlockedError(message, details = {}) {
  const err = new Error(message);
  err.name = "EgressBlockedError";
  err.code = EGRESS_BLOCKED;
  err.retryable = false;
  err.details = details;
  return err;
}

function mergeRedactions(targetMap, list) {
  for (const r of list || []) {
    if (!r?.type || !r?.count) continue;
    targetMap.set(r.type, (targetMap.get(r.type) || 0) + r.count);
  }
}

function redactText(value, redactionMap, opts) {
  const res = redactForEgress(String(value ?? ""), opts);
  mergeRedactions(redactionMap, res.redactions);
  return res.text;
}

function sanitizeChatRef(raw, redactionMap, warnings, opts) {
  if (raw == null || raw === "") return null;
  if (typeof raw === "string") {
    const { safe, stripped } = assertNoE0Leak(raw);
    if (stripped.length) warnings.push(`chatRef 已过滤敏感字段：${stripped.join(", ")}`);
    return redactText(safe, redactionMap, opts);
  }
  if (typeof raw === "object" && !Array.isArray(raw)) {
    const { safe, stripped } = assertNoE0Leak(raw);
    if (stripped.length) warnings.push(`chatRef 已过滤敏感字段：${stripped.join(", ")}`);
    const out = {};
    for (const [k, v] of Object.entries(safe || {})) {
      if (typeof v === "string") out[k] = redactText(v, redactionMap, opts);
      else if (typeof v === "number" || typeof v === "boolean" || v == null) out[k] = v;
    }
    return out;
  }
  return null;
}

function sanitizeCallbackHandle(raw, redactionMap, warnings) {
  if (raw == null) return null;
  if (typeof raw === "string") {
    const { safe, stripped } = assertNoE0Leak(raw);
    if (stripped.length) warnings.push(`callbackHandle 已过滤敏感字段：${stripped.join(", ")}`);
    return redactText(safe, redactionMap);
  }
  if (typeof raw === "object" && !Array.isArray(raw)) {
    const { safe, stripped } = assertNoE0Leak(raw);
    if (stripped.length) warnings.push(`callbackHandle 已过滤敏感字段：${stripped.join(", ")}`);
    const out = {};
    for (const [k, v] of Object.entries(safe || {})) {
      // 严禁在 envelope 中携带明文 token（token 只能走 out-of-band callbackAuth）
      if (/^(?:token|plaintext|secret|authorization)$/i.test(k)) {
        warnings.push(`callbackHandle 已移除敏感键 ${k}`);
        continue;
      }
      if (typeof v === "string") out[k] = redactText(v, redactionMap);
      else out[k] = v;
    }
    return out;
  }
  return null;
}

/**
 * 构造发往外部 Agent Hub 的受控上下文信封。
 *
 * - E0 硬排除：无痕页面若请求携带页面正文/选区/截图直接抛 EGRESS_BLOCKED；所有输入经 assertNoE0Leak 过滤。
 * - 默认 E2：goal、脱敏后的 page(url/title/origin)，以及显式存在的 selection / chatRef。
 * - E1 仅在 include 中显式为 true 时包含：include.pageText / include.screenshot / include.history。
 * - 所有不可信网页附件以独立 data-channel 记录包装，绝不拼接进 goal。
 */
export function buildContextEnvelope({
  goal = "",
  page = null,
  selection = "",
  chatRef = null,
  pageText = null,
  screenshotRef = null,
  history = null,
  include = {},
  taint = "clean",
  principal = "user",
  correlationId = null,
  delegationDepth = 1,
  callbackHandle = null,
  redactContact = false,
} = {}) {
  const inc = include && typeof include === "object" ? include : {};
  const isIncognito = page?.incognito === true;
  const requestedPageContent =
    inc.pageText === true ||
    inc.screenshot === true ||
    Boolean(selection && String(selection).trim()) ||
    Boolean(pageText) ||
    Boolean(screenshotRef) ||
    Boolean(page?.text || page?.pageText || page?.selection || page?.screenshot || page?.screenshotRef);

  if (isIncognito && requestedPageContent) {
    throw makeEgressBlockedError("无痕窗口页面内容（正文/选区/截图）禁止发往外部 Agent（E0 保护）。", {
      reason: "incognito_page_content",
    });
  }

  const redactionMap = new Map();
  const warnings = [];
  const redactOpts = { redactContact: Boolean(redactContact) };
  let hasInjection = false;

  // 1. E0 过滤 goal（指令区，永远不拼入网页附件）
  const goalE0 = assertNoE0Leak(String(goal ?? ""));
  if (goalE0.stripped.length) {
    warnings.push(`goal 已剥离 E0 数据：${goalE0.stripped.join(", ")}`);
    for (const s of goalE0.stripped) redactionMap.set(`e0:${s}`, (redactionMap.get(`e0:${s}`) || 0) + 1);
  }
  const safeGoal = redactText(goalE0.safe, redactionMap, redactOpts);

  // 2. E2 页面元信息（无痕页不附带 URL/标题）
  let safePage = null;
  let pageOrigin = "";
  if (page && typeof page === "object") {
    if (isIncognito) {
      warnings.push("无痕页面元信息已省略（E0 保护）。");
    } else {
      const pageE0 = assertNoE0Leak(page);
      if (pageE0.stripped.length) {
        warnings.push(`page 已剥离 E0 数据：${pageE0.stripped.join(", ")}`);
        for (const s of pageE0.stripped) redactionMap.set(`e0:${s}`, (redactionMap.get(`e0:${s}`) || 0) + 1);
      }
      const cleanUrl = stripSensitiveUrl(pageE0.safe?.url || "");
      const rawTitle = String(pageE0.safe?.title || "");
      const titleHit = detectInjection(rawTitle);
      if (titleHit) {
        hasInjection = true;
        warnings.push("页面标题命中疑似提示词注入特征。");
      }
      const cleanTitle = redactText(rawTitle, redactionMap, redactOpts);
      pageOrigin = urlOrigin(cleanUrl) || String(pageE0.safe?.origin || "").trim();
      safePage = {
        url: cleanUrl,
        title: cleanTitle,
        origin: pageOrigin,
      };
    }
  }

  // 3. 数据通道附件（selection 为 E2；pageText / screenshot / history 为 E1 显式 opt-in）
  const attachments = [];
  let includedSelection = false;
  let includedPageText = false;
  let includedScreenshot = false;
  let includedHistory = false;

  if (selection && String(selection).trim()) {
    const selE0 = assertNoE0Leak(String(selection));
    if (selE0.stripped.length) {
      warnings.push(`selection 已剥离 E0 数据：${selE0.stripped.join(", ")}`);
      for (const s of selE0.stripped) redactionMap.set(`e0:${s}`, (redactionMap.get(`e0:${s}`) || 0) + 1);
    }
    const text = redactText(selE0.safe, redactionMap, redactOpts);
    const hit = detectInjection(text);
    if (hit) {
      hasInjection = true;
      warnings.push("网页选区命中疑似提示词注入特征。");
    }
    attachments.push({
      kind: "selection",
      origin: pageOrigin,
      trust: "untrusted",
      injection: hit,
      bytes: utf8Bytes(text),
      text,
    });
    includedSelection = true;
  }

  if (inc.pageText === true && pageText != null && pageText !== "") {
    if (typeof pageText === "object" && (pageText.payloadRef || pageText.path || pageText.sha256)) {
      const refObj = pageText.payloadRef || pageText;
      attachments.push({
        kind: "page_text",
        origin: pageOrigin,
        trust: "untrusted",
        injection: null,
        bytes: Number(refObj.bytes) || 0,
        ref: refObj,
      });
      includedPageText = true;
    } else {
      const ptE0 = assertNoE0Leak(String(pageText));
      if (ptE0.stripped.length) {
        warnings.push(`pageText 已剥离 E0 数据：${ptE0.stripped.join(", ")}`);
        for (const s of ptE0.stripped) redactionMap.set(`e0:${s}`, (redactionMap.get(`e0:${s}`) || 0) + 1);
      }
      const text = redactText(ptE0.safe, redactionMap, redactOpts);
      const hit = detectInjection(text);
      if (hit) {
        hasInjection = true;
        warnings.push("网页正文命中疑似提示词注入特征。");
      }
      attachments.push({
        kind: "page_text",
        origin: pageOrigin,
        trust: "untrusted",
        injection: hit,
        bytes: utf8Bytes(text),
        text,
      });
      includedPageText = true;
    }
  }

  if (inc.screenshot === true && screenshotRef != null) {
    const bytes =
      typeof screenshotRef === "object"
        ? Number(screenshotRef.bytes) || 0
        : utf8Bytes(String(screenshotRef));
    attachments.push({
      kind: "screenshot",
      origin: pageOrigin,
      trust: "untrusted",
      injection: null,
      bytes,
      ref: screenshotRef,
    });
    includedScreenshot = true;
  }

  let safeHistory = null;
  if (inc.history === true && history != null) {
    const histE0 = assertNoE0Leak(history);
    if (histE0.stripped.length) {
      warnings.push(`history 已剥离 E0 数据：${histE0.stripped.join(", ")}`);
      for (const s of histE0.stripped) redactionMap.set(`e0:${s}`, (redactionMap.get(`e0:${s}`) || 0) + 1);
    }
    if (Array.isArray(histE0.safe)) {
      safeHistory = histE0.safe.map((msg) => {
        if (typeof msg === "string") {
          const text = redactText(msg, redactionMap, redactOpts);
          const hit = detectInjection(text);
          if (hit) {
            hasInjection = true;
            warnings.push("历史对话命中疑似提示词注入特征。");
          }
          return { role: "unknown", content: text, trust: "untrusted", injection: hit };
        }
        const role = String(msg?.role || "unknown");
        const content = redactText(msg?.content ?? msg?.text ?? "", redactionMap, redactOpts);
        const hit = role === "user" ? null : detectInjection(content);
        if (hit) {
          hasInjection = true;
          warnings.push("历史对话命中疑似提示词注入特征。");
        }
        return {
          role,
          content,
          trust: role === "user" ? "principal" : "untrusted",
          injection: hit,
        };
      });
      includedHistory = true;
    } else if (typeof histE0.safe === "string" && histE0.safe.trim()) {
      const text = redactText(histE0.safe, redactionMap, redactOpts);
      const hit = detectInjection(text);
      if (hit) {
        hasInjection = true;
        warnings.push("历史对话命中疑似提示词注入特征。");
      }
      attachments.push({
        kind: "history",
        origin: pageOrigin,
        trust: "untrusted",
        injection: hit,
        bytes: utf8Bytes(text),
        text,
      });
      includedHistory = true;
    }
  }

  const safeChatRef = sanitizeChatRef(chatRef, redactionMap, warnings, redactOpts);
  const safeCallbackHandle = sanitizeCallbackHandle(callbackHandle, redactionMap, warnings);

  const effectiveTaint = hasInjection ? "high" : ["clean", "data", "high"].includes(taint) ? taint : "clean";
  const envelope = {
    version: 1,
    principal: principal === "agent" ? "agent" : "user",
    taint: effectiveTaint,
    correlationId: correlationId ? String(correlationId) : null,
    delegationDepth: Number.isInteger(delegationDepth) && delegationDepth >= 0 ? delegationDepth : 1,
    goal: safeGoal,
    page: safePage,
    ...(safeChatRef != null ? { chatRef: safeChatRef } : {}),
    ...(safeHistory != null ? { history: safeHistory } : {}),
    ...(safeCallbackHandle != null ? { callbackHandle: safeCallbackHandle } : {}),
    attachments,
    included: {
      pageText: includedPageText,
      screenshot: includedScreenshot,
      history: includedHistory,
      selection: includedSelection,
    },
  };

  const redactions = [...redactionMap.entries()].map(([type, count]) => ({ type, count }));
  return { envelope, redactions, warnings, hasInjection };
}

/**
 * 净化外部 Agent 返回的文本输出：
 * - 剔除控制字符、Unicode bidi/RLO 欺骗字符与零宽字符
 * - 检测提示词注入、伪造 <pagelens_*> 标签与回显的 plk_ token
 * - 脱敏回显的 plk_ token 并中和伪造的 <pagelens_*> 标签
 * - 截断到 maxChars，用 wrapUntrusted 包装为 external_agent:<hubId>
 */
export function sanitizeInboundHubOutput(raw, { hubId = "external", maxChars = 8000 } = {}) {
  const sourceText = typeof raw === "string" ? raw : raw == null ? "" : JSON.stringify(raw);
  const stripped = sourceText.replace(UNSAFE_CHARS_RE, "");

  const redactionMap = new Map();
  let spoofedTagHit = null;
  let tokenEchoHit = null;

  SPOOFED_PAGELENS_TAG_RE.lastIndex = 0;
  const tagMatch = SPOOFED_PAGELENS_TAG_RE.exec(stripped);
  if (tagMatch) {
    const start = Math.max(0, tagMatch.index - 20);
    spoofedTagHit = {
      match: tagMatch[0],
      excerpt: stripped.slice(start, tagMatch.index + tagMatch[0].length + 20).replace(/\s+/g, " ").trim(),
    };
  }
  SPOOFED_PAGELENS_TAG_RE.lastIndex = 0;

  PAGELENS_TOKEN_ECHO_RE.lastIndex = 0;
  const tokMatch = PAGELENS_TOKEN_ECHO_RE.exec(stripped);
  if (tokMatch) {
    tokenEchoHit = {
      match: "plk_[redacted]",
      excerpt: "echoed PageLens token",
    };
  }
  PAGELENS_TOKEN_ECHO_RE.lastIndex = 0;

  const rawInjection = detectInjection(stripped) || spoofedTagHit || tokenEchoHit || null;
  const injection = rawInjection
    ? {
        match: String(rawInjection.match || "").replace(PAGELENS_TOKEN_ECHO_RE, "[REDACTED_PAGELENS_TOKEN]"),
        excerpt: String(rawInjection.excerpt || "").replace(PAGELENS_TOKEN_ECHO_RE, "[REDACTED_PAGELENS_TOKEN]"),
      }
    : null;

  let cleaned = stripped.replace(PAGELENS_TOKEN_ECHO_RE, () => {
    redactionMap.set("pagelens_token", (redactionMap.get("pagelens_token") || 0) + 1);
    return "[REDACTED_PAGELENS_TOKEN]";
  });
  cleaned = cleaned.replace(SPOOFED_PAGELENS_TAG_RE, (m) => {
    redactionMap.set("spoofed_tag", (redactionMap.get("spoofed_tag") || 0) + 1);
    return m.replace("<", "‹");
  });

  const limit = Number.isFinite(Number(maxChars)) && Number(maxChars) > 0 ? Math.floor(Number(maxChars)) : 8000;
  if (cleaned.length > limit) {
    cleaned = cleaned.slice(0, limit);
  }

  const safeHub = String(hubId || "external").replace(/[^A-Za-z0-9_.-]/g, "_").slice(0, 40) || "external";
  const wrapped = wrapUntrusted(cleaned, `external_agent:${safeHub}`);
  const redactions = [...redactionMap.entries()].map(([type, count]) => ({ type, count }));

  return {
    text: cleaned,
    wrapped,
    taint: injection ? "high" : "data",
    injection,
    redactions,
  };
}
