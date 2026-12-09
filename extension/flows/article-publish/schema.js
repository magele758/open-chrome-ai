/**
 * WeChat draft input schema. Runs in the Chrome service worker and in Node 22.
 * States and error codes come from ./contracts.js.
 */

import {
  stripLeadingHeading,
  stripLongBlockquotes,
} from "../../vendor/cose-wechat/cose-wechat.mjs";
import {
  ARTICLE_ERROR_CODES,
  ARTICLE_INBOX_MAX_UTF8_BYTES,
  WECHAT_DEFAULT_MIN_BODY_RATIO,
  WECHAT_MAX_DIGEST_CODEPOINTS,
  WECHAT_MAX_PAYLOAD_CHARS,
} from "./contracts.js";

const PUBLISH_FORBIDDEN_ERROR = "微信公众号工作流永久仅允许草稿模式，禁止自动发表。";

export function normalizeCompareText(text) {
  return String(text || "")
    .replace(/[\u200B-\u200D\uFEFF]/g, "")
    .replace(/\s+/g, "");
}

export function extractBodyAnchors(plainText, sliceLen = 20) {
  const norm = normalizeCompareText(plainText);
  if (!norm) return [];
  const points = Array.from(norm);
  if (points.length <= sliceLen) return [norm];
  const take = (start) => points.slice(start, start + sliceLen).join("");
  const midStart = Math.max(0, Math.floor((points.length - sliceLen) / 2));
  const endStart = Math.max(0, points.length - sliceLen);
  return [...new Set([take(0), take(midStart), take(endStart)].filter(Boolean))];
}

function decodeNumericEntities(text) {
  return String(text || "")
    .replace(/&#(\d+);?/g, (_m, dec) => {
      const cp = Number(dec);
      return Number.isInteger(cp) && cp >= 0 && cp <= 0x10ffff ? String.fromCodePoint(cp) : "";
    })
    .replace(/&#x([0-9a-f]+);?/gi, (_m, hex) => {
      const cp = parseInt(hex, 16);
      return Number.isInteger(cp) && cp >= 0 && cp <= 0x10ffff ? String.fromCodePoint(cp) : "";
    });
}

function decodeSchemeProbeEntities(text) {
  return decodeNumericEntities(
    String(text || "")
      .replace(/&colon;/gi, ":")
      .replace(/&tab;/gi, "\t")
      .replace(/&newline;/gi, "\n")
      .replace(/&nbsp;/gi, " "),
  );
}

export function stripHtmlToText(html) {
  return decodeNumericEntities(
    String(html || "")
      .replace(/<script[\s\S]*?<\/script>/gi, " ")
      .replace(/<style[\s\S]*?<\/style>/gi, " ")
      .replace(/<br\s*\/?>/gi, "\n")
      .replace(/<\/p>/gi, "\n")
      .replace(/<[^>]+>/g, " ")
      .replace(/&nbsp;/gi, " ")
      .replace(/&amp;/gi, "&")
      .replace(/&lt;/gi, "<")
      .replace(/&gt;/gi, ">")
      .replace(/&quot;/gi, '"')
      .replace(/&#39;|&apos;/gi, "'"),
  )
    .replace(/[\u00A0\u200B-\u200D\u2060\uFEFF]/g, "")
    .replace(/[ \t]+\n/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .replace(/[ \t]{2,}/g, " ")
    .trim();
}

/** Unrendered Markdown that must not be pasted into the WeChat editor as HTML. */
export function detectRawMarkdownInHtml(html) {
  const text = String(html ?? "");
  if (text.includes("\n| ---") || /(^|\n)\|\s---/.test(text)) {
    return { detected: true, reason: "raw_pipe_table" };
  }
  const hasHtmlTag = /<\/?[a-zA-Z][^>]*>/.test(text);
  if (!hasHtmlTag && /(^|\n)\s*#\s+\S/.test(text)) {
    return { detected: true, reason: "raw_markdown_heading" };
  }
  return { detected: false, reason: "" };
}

function codePoints(value) {
  return Array.from(String(value ?? ""));
}

function truncateCodePoints(value, max) {
  const points = codePoints(value);
  if (points.length <= max) return { text: points.join(""), truncated: false, length: points.length };
  return { text: points.slice(0, max).join(""), truncated: true, length: points.length };
}

/** Balanced HTML start-tag attribute tokenizer; avoids regex false positives inside quoted values like title="onclick=1". */
function hasInlineEventHandler(html) {
  const s = String(html || "");
  const len = s.length;
  let i = 0;
  while (i < len) {
    const lt = s.indexOf("<", i);
    if (lt < 0) return false;
    i = lt + 1;
    if (i >= len || !/[a-zA-Z]/.test(s[i])) continue;
    while (i < len && /[a-zA-Z0-9:-]/.test(s[i])) i += 1;
    while (i < len) {
      while (i < len && /[\s/]/.test(s[i])) i += 1;
      if (i >= len || s[i] === ">") {
        i += 1;
        break;
      }
      const nameStart = i;
      while (i < len && !/[\s=/>"'`]/.test(s[i])) i += 1;
      const attrName = s.slice(nameStart, i).toLowerCase();
      while (i < len && /\s/.test(s[i])) i += 1;
      let hasValue = false;
      if (i < len && s[i] === "=") {
        hasValue = true;
        i += 1;
        while (i < len && /\s/.test(s[i])) i += 1;
        if (i < len && (s[i] === '"' || s[i] === "'")) {
          const quote = s[i];
          i += 1;
          const close = s.indexOf(quote, i);
          i = close < 0 ? len : close + 1;
        } else {
          while (i < len && !/[\s>]/.test(s[i])) i += 1;
        }
      } else if (i === nameStart) {
        i += 1;
      }
      if (hasValue && /^on[a-z]+$/.test(attrName)) return true;
    }
  }
  return false;
}

function rejectUnsafeHtml(html) {
  const source = String(html || "");
  const lower = source.toLowerCase();
  if (lower.includes("<style")) return "HTML 含有 <style>，微信草稿拒绝内联样式块。";
  if (lower.includes("<script")) return "HTML 含有 <script>，微信草稿拒绝脚本。";
  if (/<(?:iframe|object|embed|base)\b/i.test(source) || /<meta\b[^>]*http-equiv/i.test(source)) {
    return "HTML 含有不安全的嵌入/元标签，微信草稿拒绝注入。";
  }
  if (hasInlineEventHandler(source)) {
    return "HTML 含有内联事件处理器（on*），微信草稿拒绝注入。";
  }
  const normalizedSchemeProbe = decodeSchemeProbeEntities(source)
    .replace(/[\u0000-\u0020]+/g, "")
    .toLowerCase();
  if (
    normalizedSchemeProbe.includes("javascript:") ||
    normalizedSchemeProbe.includes("vbscript:") ||
    normalizedSchemeProbe.includes("data:text/html")
  ) {
    return "HTML 含有 javascript:/vbscript:/data:text/html，微信草稿拒绝脚本 URL。";
  }
  const raw = detectRawMarkdownInHtml(html);
  if (raw.detected && raw.reason === "raw_pipe_table") return "HTML 含未渲染的 Markdown 管道表。";
  if (raw.detected) return "HTML 含未渲染的 Markdown 标题。";
  return "";
}

function countImages(html) {
  const matches = String(html || "").match(/<img\b/gi);
  return matches ? matches.length : 0;
}

function summarizeTitle(title) {
  return codePoints(String(title || "").trim().replace(/\s+/g, " ")).slice(0, 80).join("");
}

function resolveExpectedImages(input, html) {
  if (input?.expectedImages != null && input.expectedImages !== "") {
    const count = Number(input.expectedImages);
    if (Number.isFinite(count) && count >= 0) return Math.floor(count);
  }
  return countImages(html);
}

function resolveMinBodyChars(input, plainTextLength) {
  if (input?.minBodyChars != null && input.minBodyChars !== "") {
    const explicit = Number(input.minBodyChars);
    if (Number.isFinite(explicit) && explicit >= 0) return Math.floor(explicit);
  }
  const scaled = Math.floor(plainTextLength * WECHAT_DEFAULT_MIN_BODY_RATIO);
  if (plainTextLength < 50) return Math.max(1, scaled);
  return Math.max(50, scaled);
}

export async function computeArticleFingerprint(normalized) {
  const payload = JSON.stringify({
    author: String(normalized?.author || ""),
    coverPolicy: normalized?.coverPolicy === "required" ? "required" : "optional",
    digest: String(normalized?.digest || ""),
    mode: "draft",
    title: String(normalized?.title || ""),
    wechatHtml: String(normalized?.wechatHtml || ""),
  });
  const bytes = new TextEncoder().encode(payload);
  const digest = await globalThis.crypto.subtle.digest("SHA-256", bytes);
  return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}

function invalid(code, error) {
  return { ok: false, code, error };
}

/**
 * Validate and normalize a WeChat draft. `mode` other than `draft` is always rejected.
 * `input.html` is accepted only when `wechatHtml` is absent and the HTML gates pass.
 */
export async function validateWechatDraftInput(input) {
  const source = input && typeof input === "object" ? input : {};
  const mode = source.mode == null ? "draft" : source.mode;
  if (mode !== "draft") {
    return invalid(ARTICLE_ERROR_CODES.WECHAT_PUBLISH_FORBIDDEN, PUBLISH_FORBIDDEN_ERROR);
  }
  if (typeof source.title !== "string" || !source.title.trim()) {
    return invalid(ARTICLE_ERROR_CODES.INVALID_INPUT, "title 必填且必须是非空字符串。");
  }
  const title = source.title.trim();

  let wechatHtml;
  if (source.wechatHtml == null) {
    if (source.html == null) return invalid(ARTICLE_ERROR_CODES.INVALID_HTML_INPUT, "wechatHtml 必填。");
    wechatHtml = String(source.html);
  } else {
    wechatHtml = String(source.wechatHtml);
  }
  if (!wechatHtml.trim()) return invalid(ARTICLE_ERROR_CODES.INVALID_HTML_INPUT, "wechatHtml 必填。");
  const htmlProblem = rejectUnsafeHtml(wechatHtml);
  if (htmlProblem) return invalid(ARTICLE_ERROR_CODES.INVALID_HTML_INPUT, htmlProblem);
  if (wechatHtml.length > WECHAT_MAX_PAYLOAD_CHARS) {
    return invalid(ARTICLE_ERROR_CODES.INVALID_HTML_INPUT, `wechatHtml 超过 ${WECHAT_MAX_PAYLOAD_CHARS} 字符。`);
  }
  const utf8Bytes = new TextEncoder().encode(wechatHtml).byteLength;
  if (utf8Bytes > ARTICLE_INBOX_MAX_UTF8_BYTES) {
    return invalid(ARTICLE_ERROR_CODES.INVALID_HTML_INPUT, `wechatHtml UTF-8 字节数 (${utf8Bytes}) 超过 ${ARTICLE_INBOX_MAX_UTF8_BYTES} 字节上限。`);
  }

  const plainText = stripHtmlToText(wechatHtml);
  const strippedHeading = stripLeadingHeading(wechatHtml, title);
  const afterHeading = strippedHeading?.removed ? String(strippedHeading.html ?? "") : wechatHtml;
  const transformedHtml = stripLongBlockquotes(afterHeading);
  const expectedBodyText = stripHtmlToText(transformedHtml);
  if (!normalizeCompareText(expectedBodyText)) {
    return invalid(ARTICLE_ERROR_CODES.INVALID_HTML_INPUT, "wechatHtml 去除开头重复标题后正文为空，请提供有效正文。");
  }
  const plainTextLength = Array.from(expectedBodyText).length;
  const warnings = [];
  let digest;
  if (source.digest == null || source.digest === "") {
    digest = truncateCodePoints(expectedBodyText.replace(/\s+/g, " ").trim(), WECHAT_MAX_DIGEST_CODEPOINTS).text;
  } else {
    const cut = truncateCodePoints(source.digest, WECHAT_MAX_DIGEST_CODEPOINTS);
    digest = cut.text;
    if (cut.truncated && source.strictDigest !== false) {
      warnings.push(`digest 超过 ${WECHAT_MAX_DIGEST_CODEPOINTS} 个码点，已截断。`);
    }
  }

  const author = source.author == null ? "" : String(source.author);
  const expectedAccountId = source.expectedAccountId == null ? "" : String(source.expectedAccountId);
  const expectedAccountName = source.expectedAccountName == null ? "" : String(source.expectedAccountName);
  const articleId = String(source.articleId || "").trim() || summarizeTitle(title);
  const coverPolicy = source.coverPolicy === "required" ? "required" : "optional";
  const normalizedCore = {
    articleId,
    title,
    wechatHtml,
    plainText,
    plainTextLength,
    digest,
    author,
    expectedAccountId,
    expectedAccountName,
    expectedImages: resolveExpectedImages(source, wechatHtml),
    coverPolicy,
    minBodyChars: resolveMinBodyChars(source, plainTextLength),
    bodyAnchors: extractBodyAnchors(expectedBodyText),
    mode: "draft",
  };
  const fingerprint = await computeArticleFingerprint(normalizedCore);
  const explicitKey = String(source.idempotencyKey || "").trim();
  const normalized = {
    ...normalizedCore,
    fingerprint,
    idempotencyKey: explicitKey || `${articleId}:${expectedAccountId}:${fingerprint}`,
  };
  return { ok: true, warnings, normalized };
}
