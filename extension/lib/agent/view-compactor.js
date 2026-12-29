/**
 * Budget-gated kernel view compactor, CJK-aware fold budgeter, and WAL auto-compactor.
 *
 * Designed to plug cleanly into `@mage-ai-lab/agent-loop` mini preset via:
 *   - io.prepareMessagesForModel -> createKernelViewPreparer(...)
 *   - io.applyFoldBudget         -> createCjkFoldBudgeter(...)
 *   - io.autoCompact             -> createKernelAutoCompactor(...)
 *
 * Key invariants:
 *   1. Tier 0 no-op below triggerRatio * budget (byte-identical KV cache prefix).
 *   2. Consumed-only compaction (assistantFollowsToolResult): unconsumed or parallel-batch
 *      tool results are never wiped before the model sees them.
 *   3. Substantive recency + recent-turn + recall-tool protection: short errors/blocks
 *      never consume recency slots or evict substantive or recalled outputs.
 *   4. Unified callable `art_*` handles (with lazy archival) and zero `msg=msg_...` pointers.
 *   5. CJK-aware token estimation via `estimateTokens` from `../openai.js`.
 */

import { estimateTokens, estimateVisualPartTokens } from "../openai.js";
import { saveArtifact } from "./artifact-store.js";
import { SKIP_GUARDIAN_TOOLS, parseHandleFromText } from "./tool-guardian.js";
import { VF_LIMITS } from "./visual-frame-store.js";

export const RECALL_EXEMPT_TOOLS = new Set([
  ...SKIP_GUARDIAN_TOOLS,
  "list_tool_artifacts",
]);

export const DEFAULT_VIEW_COMPACT_CONFIG = Object.freeze({
  enabled: true,
  triggerRatio: 0.60,
  targetRatio: 0.50,
  recallEvictRatio: 0.78,
  fallbackBudgetTokens: 24000,
  keepRecentSubstantive: 6,
  keepRecentTurns: 3,
  minCompactChars: 500,
  substantiveMinChars: 200,
  lazyArchiveThresholdChars: 800,
  digestMaxChars: 280,
});

export const DEFAULT_VISUAL_COMPACT_CONFIG = Object.freeze({
  highWaterFrames: 6,
  lowWaterFrames: 2,
  maxVisualBudgetRatio: 0.30,
  pinInitialUserImage: true,
  recallPinTurns: 1,
});

const HANDLE_GLOBAL_RE = /\b(art_[a-zA-Z0-9_-]+)\b/g;
const FRAME_ID_RE = /^vf_[a-zA-Z0-9_-]+$/;
const VISUAL_INDEX_PREFIX = "Active Visual Frame Index";
const WORKING_SUMMARY_HEADER = "[working-memory compact-summary]";
const UNTRUSTED_MARKUP = /<\s*\/?\s*untrusted_(?:page|summary)\b/i;
const UNTRUSTED_SUMMARY_BLOCK = /<untrusted_summary\b[^>]*>[\s\S]*?<\/untrusted_summary>/gi;
const PRIORITY_ARG_KEYS = [
  "query",
  "handle",
  "page",
  "url",
  "text",
  "command",
  "path",
  "days",
  "tabId",
  "key",
];

function resolveVisualConfig(config, visualConfig) {
  return { ...DEFAULT_VISUAL_COMPACT_CONFIG, ...config, ...config?.visual, ...visualConfig };
}

function safeJsonStringify(value) {
  try {
    return JSON.stringify(value);
  } catch {
    return String(value ?? "");
  }
}

function collapseWs(text) {
  return String(text ?? "").replace(/\s+/g, " ").trim();
}

function truncateText(text, maxLen) {
  const s = String(text ?? "");
  if (maxLen <= 0) return "";
  if (s.length <= maxLen) return s;
  if (maxLen === 1) return "…";
  return `${s.slice(0, maxLen - 1).trimEnd()}…`;
}

function stripUntrustedWrapper(text) {
  const s = String(text ?? "").trim();
  const opening = /^<(untrusted_page|untrusted_summary)(?:\s[^>]*)?>\s*/i.exec(s);
  if (!opening) return s;
  const closing = new RegExp(`\\s*</${opening[1]}>(?:\\s*[….]+)?$`, "i");
  return s.slice(opening[0].length).replace(closing, "").trim();
}

export function untrustedSource(raw, metadata, fallback) {
  const markup = UNTRUSTED_MARKUP.test(raw);
  const marked = metadata?.untrusted === true || metadata?.trusted === false || metadata?.trust === "untrusted";
  if (!markup && !marked) return "";
  const taggedSource = /<untrusted_(?:page|summary)\s+source=["']([^"'<>]*)["']/i.exec(raw)?.[1];
  return String(metadata?.source || taggedSource || fallback || "external");
}

function escapeSummaryText(text) {
  return text.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
}

function wrapUntrustedSummary(text, source, maxChars = Infinity, handle = null) {
  const closing = "</untrusted_summary>";
  const cleanSource = source.replace(/["'<>\x00-\x1f&]/g, " ").trim().slice(0, 80) || "external";
  const opening = `<untrusted_summary source="${cleanSource}">`;
  const escaped = escapeSummaryText(text);
  if (!Number.isFinite(maxChars)) return `${opening}${escaped}${closing}`;
  const bodyLimit = maxChars - opening.length - closing.length;
  const body = bodyLimit > 0 ? clampDigestPreservingHandle(escaped, bodyLimit, handle) : "";
  return `${opening}${body}${closing}`;
}

function visualTokens(part) {
  return estimateVisualPartTokens({
    detail: visualField(part, "detail") ?? part.image_url?.detail,
    width: visualField(part, "width") ?? part.image_url?.width,
    height: visualField(part, "height") ?? part.image_url?.height,
  });
}

function extractHostname(url) {
  if (typeof url !== "string" || !url.trim()) return "";
  try {
    const u = new URL(url.trim());
    return u.hostname.replace(/^www\./i, "");
  } catch {
    return "";
  }
}

function shortUrlLabel(url, maxLen = 40) {
  if (typeof url !== "string" || !url.trim()) return "";
  try {
    const u = new URL(url.trim());
    const host = u.hostname.replace(/^www\./i, "");
    const path = u.pathname && u.pathname !== "/" ? u.pathname : "";
    return truncateText(`${host}${path}`, maxLen);
  } catch {
    return truncateText(url.trim(), maxLen);
  }
}

function parseCallArgs(callArgs) {
  if (callArgs == null || callArgs === "") return null;
  if (typeof callArgs === "string") {
    const trimmed = callArgs.trim();
    if (!trimmed) return null;
    try {
      const parsed = JSON.parse(trimmed);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) return parsed;
      return { value: parsed };
    } catch {
      return { raw: trimmed };
    }
  }
  if (typeof callArgs === "object" && !Array.isArray(callArgs)) return callArgs;
  return { value: callArgs };
}

function formatCallLabel(toolName, callArgs) {
  const name = String(toolName || "tool").trim() || "tool";
  const parsed = parseCallArgs(callArgs);
  if (!parsed) return name;
  const keys = Object.keys(parsed);
  if (!keys.length) return name;

  const ordered = [
    ...PRIORITY_ARG_KEYS.filter((k) => Object.hasOwn(parsed, k)),
    ...keys.filter((k) => !PRIORITY_ARG_KEYS.includes(k)),
  ];

  const pairs = [];
  let totalLen = 0;
  for (const key of ordered) {
    const val = parsed[key];
    if (val === undefined) continue;
    let formatted;
    if (typeof val === "string") {
      const isHandle = key === "handle" || val.startsWith("art_");
      const cap = isHandle ? 64 : 36;
      formatted = `${key}=${JSON.stringify(truncateText(collapseWs(val), cap))}`;
    } else if (typeof val === "number" || typeof val === "boolean" || val === null) {
      formatted = `${key}=${String(val)}`;
    } else {
      formatted = `${key}=${truncateText(safeJsonStringify(val), 32)}`;
    }
    if (pairs.length > 0 && totalLen + formatted.length + 2 > 96) break;
    pairs.push(formatted);
    totalLen += formatted.length + (pairs.length > 1 ? 2 : 0);
  }
  return pairs.length ? `${name}(${pairs.join(", ")})` : name;
}

function resolveBudget(getHistoryBudgetTokens, session, fallback = DEFAULT_VIEW_COMPACT_CONFIG.fallbackBudgetTokens) {
  try {
    const raw =
      typeof getHistoryBudgetTokens === "function"
        ? getHistoryBudgetTokens(session)
        : getHistoryBudgetTokens;
    const n = Number(raw);
    if (Number.isFinite(n) && n > 0) return Math.floor(n);
  } catch {
    // fall back to default
  }
  return fallback;
}

export function estimateSessionMessageTokens(message) {
  if (!message) return 0;
  let total = 4;
  if (Array.isArray(message.parts)) {
    for (const part of message.parts) {
      if (!part) continue;
      if (part.type === "text" && typeof part.text === "string" && part.text) {
        total += estimateTokens(part.text);
      } else if (part.type === "tool_call") {
        if (part.name) total += estimateTokens(part.name);
        if (part.input !== undefined) {
          const serialized = typeof part.input === "string" ? part.input : safeJsonStringify(part.input);
          if (serialized) total += estimateTokens(serialized);
        }
      } else if (part.type === "tool_result") {
        if (part.name) total += estimateTokens(part.name);
        if (typeof part.content === "string" && part.content) {
          total += estimateTokens(part.content);
        }
      } else if (part.type === "image") {
        total += visualTokens(part);
      }
    }
    return total;
  }
  // OpenAI-style fallback
  if (typeof message.content === "string" && message.content) {
    total += estimateTokens(message.content);
  } else if (Array.isArray(message.content)) {
    for (const part of message.content) {
      if (part?.type === "text" && part.text) total += estimateTokens(part.text);
      else if (part?.type === "image_url" || part?.type === "image") total += visualTokens(part);
    }
  }
  if (Array.isArray(message.tool_calls)) {
    for (const tc of message.tool_calls) {
      total += estimateTokens(tc.function?.name || tc.name || "");
      total += estimateTokens(tc.function?.arguments || tc.arguments || "");
    }
  }
  return total;
}

export function estimateSessionMessagesTokens(messages) {
  if (!Array.isArray(messages) || !messages.length) return 0;
  let total = 2;
  for (const m of messages) {
    total += estimateSessionMessageTokens(m);
  }
  return total;
}

function clampDigestPreservingHandle(text, maxChars, handle = null) {
  const limit = Number.isFinite(Number(maxChars)) && Number(maxChars) > 0 ? Math.floor(Number(maxChars)) : 280;
  const cleaned = collapseWs(text);
  if (cleaned.length <= limit) return cleaned;
  if (handle && !cleaned.slice(0, Math.max(0, limit - 1)).includes(handle)) {
    const suffix = ` | handle=${handle}`;
    if (suffix.length < limit - 4) {
      const stripped = cleaned
        .replace(`handle=${handle}`, "")
        .replace(handle, "")
        .replace(/\s*\|\s*\|\s*/g, " | ")
        .replace(/\s*\|\s*$/, "")
        .trim();
      return `${truncateText(stripped, limit - suffix.length)}${suffix}`;
    }
  }
  return truncateText(cleaned, limit);
}

function tryParseJson(text) {
  if (!text) return null;
  const first = text[0];
  if (first !== "[" && first !== "{") return null;
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

function formatRecordItem(item, titleCap = 32) {
  if (item == null) return "";
  if (typeof item === "string") return truncateText(collapseWs(item), titleCap);
  if (typeof item !== "object") return truncateText(String(item), titleCap);
  const title = collapseWs(item.title || item.name || item.filename || item.label || "");
  const url = typeof item.url === "string" ? item.url : typeof item.href === "string" ? item.href : "";
  const host = extractHostname(url);
  if (title && host) {
    if (title.toLowerCase().includes(host.toLowerCase())) {
      return truncateText(title, titleCap);
    }
    return `${truncateText(title, Math.max(14, titleCap - host.length - 3))} (${host})`;
  }
  if (title) return truncateText(title, titleCap);
  if (url) return shortUrlLabel(url, titleCap);
  if (typeof item.text === "string" && item.text.trim()) return truncateText(collapseWs(item.text), titleCap);
  return truncateText(safeJsonStringify(item), titleCap);
}

function formatItemArraySummary(items, maxItems = 5, availChars = 190) {
  if (!Array.isArray(items)) return "";
  if (items.length === 0) return "0 hits";
  const picked = [];
  let used = 0;
  const cap = Math.min(maxItems, items.length);
  for (let i = 0; i < cap; i += 1) {
    const label = formatRecordItem(items[i], 34);
    if (!label) continue;
    const moreLen = items.length > i + 1 ? ` (+${items.length - (i + 1)} more)`.length : 0;
    const sep = picked.length > 0 ? 2 : 0;
    if (picked.length > 0 && used + sep + label.length + moreLen > availChars) break;
    picked.push(label);
    used += sep + label.length;
  }
  const remaining = items.length - picked.length;
  const more = remaining > 0 ? ` (+${remaining} more)` : "";
  return `${items.length} hits${picked.length ? `: ${picked.join("; ")}${more}` : ""}`;
}

function extractTruncatedJsonRecords(text, maxItems = 4) {
  const out = [];
  const objRe = /\{[^{}]*"(?:title|url)"[^{}]*\}/g;
  let m;
  while ((m = objRe.exec(text)) !== null && out.length < maxItems) {
    try {
      const obj = JSON.parse(m[0]);
      const label = formatRecordItem(obj, 30);
      if (label && !out.includes(label)) out.push(label);
    } catch {
      // ignore partial object
    }
  }
  if (out.length > 0) return out;
  const titleRe = /"title"\s*:\s*"((?:[^"\\]|\\.)*)"/g;
  while ((m = titleRe.exec(text)) !== null && out.length < maxItems) {
    const val = collapseWs(m[1].replace(/\\"/g, '"'));
    if (val) out.push(truncateText(val, 30));
  }
  if (out.length > 0) return out;
  const urlRe = /"url"\s*:\s*"(https?:\/\/[^"]+)"/g;
  while ((m = urlRe.exec(text)) !== null && out.length < maxItems) {
    const label = shortUrlLabel(m[1], 32);
    if (label && !out.includes(label)) out.push(label);
  }
  return out;
}

function extractLineOrientedSummary(cleaned, toolName) {
  const lines = cleaned
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l && !/^<\/?untrusted_page(?:\s[^>]*)?>$/i.test(l));
  if (!lines.length) return null;

  const firstLine = lines[0];
  const isCompactHeader = /^(?:history|bookmarks?|h\s+d=)\b/i.test(firstLine);
  const isSearchLines =
    (toolName === "search_history" || toolName === "search_bookmarks") &&
    lines.length >= 2 &&
    lines.slice(1, 6).some((l) => /https?:\/\//i.test(l));

  if (!isCompactHeader && !isSearchLines) return null;

  const header = truncateText(collapseWs(firstLine), 95);
  const dataLines = lines.slice(1).filter((l) => !/^0 hits\b/i.test(l));
  if (!dataLines.length) {
    const hint = lines.length > 1 ? ` | ${truncateText(collapseWs(lines[1]), 90)}` : "";
    return `${header}${hint}`;
  }

  const parsedItems = [];
  for (const line of dataLines.slice(0, 4)) {
    const urlMatch = /(https?:\/\/\S+)/i.exec(line);
    const url = urlMatch ? urlMatch[1].replace(/[),.;]+$/, "") : "";
    const withoutUrl = url ? line.replace(urlMatch[0], " ") : line;
    const title = collapseWs(
      withoutUrl
        .replace(/^\d{2}-\d{2}\s+\d{2}:\d{2}\s+v\d+\s+/i, "")
        .replace(/^\d{4}-\d{2}-\d{2}[T\s]\d{2}:\d{2}(?::\d{2})?\s+/i, "")
        .replace(/^\[\d+\]\s*/, "")
        .replace(/^[-*•]\s*/, ""),
    );
    if (title && url) {
      parsedItems.push(`${truncateText(title, 26)} (${shortUrlLabel(url, 24)})`);
    } else if (title) {
      parsedItems.push(truncateText(title, 34));
    } else if (url) {
      parsedItems.push(shortUrlLabel(url, 34));
    }
  }
  const extra = dataLines.length > parsedItems.length ? ` (+${dataLines.length - parsedItems.length} more)` : "";
  return `${header}${parsedItems.length ? ` | ${parsedItems.join("; ")}${extra}` : ""}`;
}

function extractProseSummary(cleaned, maxBodyChars = 180) {
  const lines = cleaned
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);
  if (!lines.length) return "(empty)";

  let title = "";
  let url = "";
  const bodyParts = [];

  for (const line of lines) {
    if (!title) {
      const tm = /^(?:标题|title)\s*[：:]\s*(.+)$/i.exec(line) || /^#{1,4}\s+(.+)$/.exec(line);
      if (tm) {
        title = truncateText(collapseWs(tm[1]), 64);
        continue;
      }
    }
    if (!url) {
      const um = /^(?:url|链接|网址)\s*[：:]\s*(https?:\/\/\S+)/i.exec(line);
      if (um) {
        url = um[1];
        continue;
      }
    }
    if (/^(?:类型|页数)\s*[：:]/.test(line)) continue;
    bodyParts.push(line);
    if (bodyParts.join(" ").length >= maxBodyChars) break;
  }

  if (!url) {
    const inlineUrl = /(https?:\/\/[^\s"'<>)\]]+)/i.exec(cleaned);
    if (inlineUrl) url = inlineUrl[1];
  }

  const headBits = [];
  if (title) headBits.push(title);
  if (url) headBits.push(shortUrlLabel(url, 48));
  const excerpt = bodyParts.length ? truncateText(collapseWs(bodyParts.join(" ")), maxBodyChars) : "";

  if (headBits.length && excerpt) {
    return `${headBits.join(" | ")} — ${excerpt}`;
  }
  return headBits.join(" | ") || excerpt || truncateText(collapseWs(cleaned), maxBodyChars);
}

/**
 * Deterministic zero-LLM digest extractor for tool results.
 * Always includes compact `toolName(args)` call label when `callArgs` is provided.
 */
export function extractToolResultDigest(toolName, callArgs, content, maxChars = 280, metadata) {
  const limit = Number.isFinite(Number(maxChars)) && Number(maxChars) > 0 ? Math.floor(Number(maxChars)) : 280;
  const callLabel = formatCallLabel(toolName, callArgs);
  const raw = String(content?.content ?? content?.text ?? content ?? "");
  const cleaned = stripUntrustedWrapper(raw);
  const existingHandle = parseHandleFromText(raw) || null;
  const parsedArgs = parseCallArgs(callArgs);
  const parsed = tryParseJson(cleaned);
  const source =
    untrustedSource(raw, metadata, toolName) ||
    untrustedSource(raw, content, toolName) ||
    untrustedSource(String(parsed?.content ?? ""), parsed, toolName);
  const finish = (text, handle = existingHandle) =>
    source ? wrapUntrustedSummary(text, source, limit, handle) : clampDigestPreservingHandle(text, limit, handle);

  if (!cleaned) {
    return finish(`${callLabel} | (empty)`);
  }

  // 1. tool-guardian archived preview
  if (raw.includes("已归档为分页本地文档") || (raw.includes("文档句柄 (Handle)") && existingHandle)) {
    const pageMatch = /共\s*(\d+)\s*页\s*\/\s*(\d+)\s*字符/.exec(raw);
    const meta = pageMatch ? `${pageMatch[1]}p/${pageMatch[2]}ch` : "";
    const previewIdx = raw.search(/前瞻预览\s*[：:]/);
    let previewBody = "";
    if (previewIdx >= 0) {
      const rawPreview = raw
        .slice(previewIdx)
        .replace(/^前瞻预览\s*[：:]\s*/, "")
        .replace(/\s*[….]+$/, "")
        .trim();
      previewBody = stripUntrustedWrapper(rawPreview);
    }

    let previewDigest = "";
    if (previewBody) {
      const parsedPreview = tryParseJson(previewBody);
      if (Array.isArray(parsedPreview)) {
        previewDigest = formatItemArraySummary(parsedPreview, 4, Math.max(80, limit - callLabel.length - 75));
      } else if (previewBody.startsWith("[")) {
        const recs = extractTruncatedJsonRecords(previewBody, 4);
        previewDigest = recs.length ? recs.join("; ") : extractProseSummary(previewBody, 110);
      } else {
        const lineSummary = extractLineOrientedSummary(previewBody, toolName);
        previewDigest = lineSummary || extractProseSummary(previewBody, 110);
      }
    }

    const parts = [callLabel];
    if (existingHandle) parts.push(`handle=${existingHandle}${meta ? ` (${meta})` : ""}`);
    else if (meta) parts.push(meta);
    if (previewDigest) parts.push(previewDigest);
    return finish(parts.join(" | "));
  }

  // 2. JSON payloads (search_tool_artifact, read_tool_page, JSON arrays of {title, url, ...})
  if (parsed != null) {
    // 2a. search_tool_artifact output
    if (
      toolName === "search_tool_artifact" ||
      (typeof parsed === "object" && !Array.isArray(parsed) && Array.isArray(parsed.matches))
    ) {
      const query = parsed.query ?? parsedArgs?.query ?? "";
      const total = Number.isFinite(Number(parsed.totalMatches))
        ? Number(parsed.totalMatches)
        : Array.isArray(parsed.matches)
          ? parsed.matches.length
          : 0;
      const handle =
        parsedArgs?.handle ||
        (Array.isArray(parsed.matches) ? parsed.matches.find((m) => m?.handle)?.handle : null) ||
        existingHandle;

      const snippets = (Array.isArray(parsed.matches) ? parsed.matches : [])
        .slice(0, 3)
        .map((m) => {
          const p = m?.page ? `p.${m.page}:` : "";
          const prev = truncateText(collapseWs(m?.preview || ""), 52);
          return prev ? `${p}${prev}` : "";
        })
        .filter(Boolean);

      const head = [callLabel];
      const matchTag = `${total} matches${query && !callLabel.includes(String(query)) ? ` q=${JSON.stringify(truncateText(String(query), 28))}` : ""}`;
      head.push(matchTag);
      if (handle && !callLabel.includes(handle)) head.push(`handle=${handle}`);
      if (snippets.length) head.push(snippets.join(" ; "));
      else if (parsed.note) head.push(truncateText(collapseWs(parsed.note), 80));
      else if (parsed.error) head.push(truncateText(collapseWs(parsed.error), 80));

      return finish(head.join(" | "), handle || existingHandle);
    }

    // 2b. read_tool_page output
    if (
      toolName === "read_tool_page" ||
      (typeof parsed === "object" &&
        !Array.isArray(parsed) &&
        typeof parsed.handle === "string" &&
        typeof parsed.page === "number" &&
        typeof parsed.content === "string")
    ) {
      const handle = parsed.handle || parsedArgs?.handle || existingHandle;
      const parts = [callLabel];
      if (handle && !callLabel.includes(handle)) parts.push(`handle=${handle}`);
      if (parsed.ok === false || (parsed.error && typeof parsed.content !== "string")) {
        parts.push(truncateText(collapseWs(parsed.error || "read_tool_page error"), 120));
        return finish(parts.join(" | "), handle || existingHandle);
      }
      const pageLabel = parsed.totalPages ? `p.${parsed.page}/${parsed.totalPages}` : `p.${parsed.page || 1}`;
      const inner = stripUntrustedWrapper(parsed.content || "");
      const innerSummary =
        extractLineOrientedSummary(inner, parsed.toolName || toolName) || extractProseSummary(inner, 120);
      parts.push(pageLabel);
      if (innerSummary) parts.push(innerSummary);
      return finish(parts.join(" | "), handle || existingHandle);
    }

    // 2c. JSON arrays (or wrapper objects containing an item array)
    let items = null;
    if (Array.isArray(parsed)) {
      items = parsed;
    } else if (typeof parsed === "object") {
      for (const key of ["results", "items", "tabs", "bookmarks", "hits"]) {
        if (Array.isArray(parsed[key])) {
          items = parsed[key];
          break;
        }
      }
    }
    if (items) {
      const avail = Math.max(80, limit - callLabel.length - 12);
      const arrSummary = formatItemArraySummary(items, 5, avail);
      const parts = [callLabel, arrSummary];
      if (existingHandle && !arrSummary.includes(existingHandle)) parts.push(`handle=${existingHandle}`);
      return finish(parts.join(" | "));
    }
  }

  // 3. Line-oriented history / bookmarks compact text
  const lineSummary = extractLineOrientedSummary(cleaned, toolName);
  if (lineSummary) {
    const parts = [callLabel, lineSummary];
    if (existingHandle && !lineSummary.includes(existingHandle) && !callLabel.includes(existingHandle)) {
      parts.push(`handle=${existingHandle}`);
    }
    return finish(parts.join(" | "));
  }

  // 4. General prose / page text
  const prose = extractProseSummary(cleaned, Math.max(80, limit - callLabel.length - 20));
  const parts = [callLabel];
  if (existingHandle && !prose.includes(existingHandle) && !callLabel.includes(existingHandle)) {
    parts.push(`handle=${existingHandle}`);
  }
  parts.push(prose);
  return finish(parts.join(" | "));
}

function hasSubstantiveAssistantContent(message) {
  if (message?.role !== "assistant") return false;
  if (Array.isArray(message.parts)) {
    return message.parts.some(
      (p) =>
        (p?.type === "text" && typeof p.text === "string" && p.text.trim().length > 0) ||
        p?.type === "tool_call",
    );
  }
  if (typeof message.content === "string" && message.content.trim().length > 0) return true;
  if (Array.isArray(message.tool_calls) && message.tool_calls.length > 0) return true;
  return false;
}

function assistantFollowsToolResult(messages, msgIdx) {
  for (let i = msgIdx + 1; i < messages.length; i += 1) {
    if (hasSubstantiveAssistantContent(messages[i])) return true;
  }
  return false;
}

function visualFrameId(part) {
  const id = part?.assetId ?? part?.frameId ?? part?.meta?.frameId ?? part?.frame?.frameId;
  return part?.type === "image" && typeof id === "string" && FRAME_ID_RE.test(id) ? id : null;
}

function visualField(part, key) {
  return part[key] ?? part.meta?.[key] ?? part.frame?.[key];
}

function formatVisualStub(id, part, message) {
  const seq = visualField(part, "seq") ?? message.seq;
  const iso = visualField(part, "capturedIso");
  const capturedAt = visualField(part, "capturedAt") ?? message.createdAt;
  const date = new Date(capturedAt);
  const ts = /^\d{4}-\d\d-\d\dT[\d:.]+(?:Z|[+-]\d\d:\d\d)$/.test(iso || "")
    ? iso
    : Number.isFinite(date.getTime()) ? date.toISOString() : "unknown";
  const tool = String(visualField(part, "sourceTool") || "user").replace(/[^\w.:-]/g, "_");
  const tabId = visualField(part, "tabId");
  return `[visual_frame stripped: id=${id} seq=${Number.isInteger(seq) ? seq : "unknown"} ts=${ts} tool=${tool} tab=${Number.isInteger(tabId) ? tabId : "null"} | recall via recall_visual_history(frameIds=["${id}"])]`;
}

function assistantTurnsAfter(messages) {
  let turns = 0;
  const counts = new Array(messages.length);
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    counts[i] = turns;
    if (hasSubstantiveAssistantContent(messages[i])) turns += 1;
  }
  return counts;
}

function isProtectedVisual(part, laterTurns, recallPinTurns) {
  return laterTurns === 0 || (visualField(part, "recalled") === true && laterTurns <= recallPinTurns);
}

function buildToolCallIndex(messages) {
  const index = new Map();
  for (const m of messages || []) {
    if (m?.role !== "assistant" || !Array.isArray(m.parts)) continue;
    for (const part of m.parts) {
      if (part?.type === "tool_call" && part.toolCallId) {
        index.set(part.toolCallId, {
          name: part.name || "",
          input: part.input,
        });
      }
    }
  }
  return index;
}

function isSubstantiveToolResult(part, minChars = 200) {
  if (!part || part.type !== "tool_result") return false;
  if (part.ok === false) return false;
  const content = typeof part.content === "string" ? part.content : "";
  if (content.length < minChars) return false;
  if (content.trimStart().startsWith("已拦截")) return false;
  return true;
}

function formatCompactedStub(digest, handle) {
  if (handle) {
    if (digest.includes(`handle=${handle}`)) {
      return `[compacted: ${digest} | recall via search_tool_artifact/read_tool_page]`;
    }
    return `[compacted: ${digest} | handle=${handle} (recall via search_tool_artifact/read_tool_page)]`;
  }
  return `[compacted: ${digest}]`;
}

/**
 * Tier 0 / Tier 1 budget-gated view preparer compatible with
 * `createMiniAssembledLoop({ io: { prepareMessagesForModel } })`.
 */
export function createKernelViewPreparer({
  sessionId,
  getHistoryBudgetTokens,
  config = {},
  visualConfig = {},
  onMicroCompact,
} = {}) {
  const cfg = {
    ...DEFAULT_VIEW_COMPACT_CONFIG,
    ...(config || {}),
    triggerRatio:
      config?.triggerRatio ?? config?.microCompactTriggerRatio ?? DEFAULT_VIEW_COMPACT_CONFIG.triggerRatio,
    targetRatio:
      config?.targetRatio ?? config?.microCompactTargetRatio ?? DEFAULT_VIEW_COMPACT_CONFIG.targetRatio,
  };
  const memo = new Map();
  const visualCfg = resolveVisualConfig(config, visualConfig);
  const strippedFrameIds = new Set();
  const downgradedFrameIds = new Set();
  let visualEpoch = 0;
  let pendingForceStrip = null;

  function prepareVisuals(session, messages) {
    if (!Array.isArray(messages) || messages.length === 0) return messages;
    const forceStrip = pendingForceStrip;
    pendingForceStrip = null;
    const frames = [];
    const active = [];
    messages.forEach((message, msgIdx) => {
      if (!Array.isArray(message?.parts)) return;
      message.parts.forEach((part, partIdx) => {
        const id = visualFrameId(part);
        if (!id) return;
        // Recalling a stripped asset creates a new occurrence. The old occurrence stays a stub.
        const key = JSON.stringify([message.id ?? message.seq ?? msgIdx, partIdx, id]);
        const frame = { id, key, msgIdx, partIdx, part };
        frames.push(frame);
        if (!strippedFrameIds.has(key)) active.push(frame);
      });
    });
    if (!frames.length) return messages;

    const budget = resolveBudget(getHistoryBudgetTokens, session, cfg.fallbackBudgetTokens);
    const visualBudget = budget * visualCfg.maxVisualBudgetRatio;
    let activeCount = active.length;
    const frameTokens = ({ key, part }) => downgradedFrameIds.has(key)
      ? estimateVisualPartTokens({ detail: "low" })
      : visualTokens(part);
    let activeTokens = active.reduce((total, frame) => total + frameTokens(frame), 0);
    let changed = false;

    if (forceStrip || activeCount > visualCfg.highWaterFrames || activeTokens > visualBudget) {
      const initialUserIdx = !forceStrip && visualCfg.pinInitialUserImage ? findFirstRealUserIndex(messages) : -1;
      const turnsAfter = assistantTurnsAfter(messages);
      const oldestToKeep = forceStrip ? Math.max(0, active.length - forceStrip.keepNewest) : active.length;
      for (let i = 0; i < oldestToKeep; i += 1) {
        if (!forceStrip && activeCount <= visualCfg.lowWaterFrames && activeTokens <= 0.65 * visualBudget) break;
        const frame = active[i];
        if (isProtectedVisual(frame.part, turnsAfter[frame.msgIdx], visualCfg.recallPinTurns)) continue;
        if (frame.msgIdx === initialUserIdx) continue;
        strippedFrameIds.add(frame.key);
        activeCount -= 1;
        activeTokens -= frameTokens(frame);
        changed = true;
      }
    }
    if (forceStrip?.downgradeDetail === "low") {
      for (const { key, part } of active) {
        if (strippedFrameIds.has(key) || downgradedFrameIds.has(key) || visualField(part, "detail") === "low") continue;
        downgradedFrameIds.add(key);
        changed = true;
      }
    }
    if (changed) visualEpoch += 1;

    const rewrites = new Map();
    for (const { key, id, msgIdx, partIdx, part } of frames) {
      if (strippedFrameIds.has(key)) {
        rewrites.set(`${msgIdx}:${partIdx}`, { type: "text", text: formatVisualStub(id, part, messages[msgIdx]) });
      } else if (downgradedFrameIds.has(key) && part.detail !== "low") {
        rewrites.set(`${msgIdx}:${partIdx}`, { ...part, detail: "low" });
      }
    }
    if (!rewrites.size) return messages;

    return messages.map((message, msgIdx) => {
      if (!Array.isArray(message?.parts)) return message;
      const parts = message.parts.map((part, partIdx) => rewrites.get(`${msgIdx}:${partIdx}`) ?? part);
      return parts.some((part, partIdx) => part !== message.parts[partIdx]) ? { ...message, parts } : message;
    });
  }

  async function prepareMessagesForModel(session, messages) {
    messages = prepareVisuals(session, messages);
    if (!cfg.enabled || !Array.isArray(messages) || messages.length === 0) {
      return messages;
    }

    const budget = resolveBudget(getHistoryBudgetTokens, session, cfg.fallbackBudgetTokens);
    const tokensBefore = estimateSessionMessagesTokens(messages);
    const triggerTokens = cfg.triggerRatio * budget;

    // Tier 0: No-Op below budget (preserves byte-identical KV cache prefix)
    if (tokensBefore < triggerTokens) {
      return messages;
    }

    const resolvedSessionId =
      sessionId || session?.metadata?.chromeSessionId || session?.id || "default";
    const callIndex = buildToolCallIndex(messages);

    // Collect all tool_result positions in chronological order
    const positions = [];
    const substantivePositions = [];
    const assistantIndices = [];

    messages.forEach((message, msgIdx) => {
      if (message?.role === "assistant") {
        assistantIndices.push(msgIdx);
      }
      if (!Array.isArray(message?.parts)) return;
      message.parts.forEach((part, partIdx) => {
        if (part?.type !== "tool_result") return;
        const pos = { msg: msgIdx, part: partIdx, key: `${msgIdx}:${partIdx}` };
        positions.push(pos);
        if (isSubstantiveToolResult(part, cfg.substantiveMinChars)) {
          substantivePositions.push(pos);
        }
      });
    });

    if (positions.length === 0) {
      return messages;
    }

    // Build protection set:
    // 1. Last keepRecentSubstantive substantive tool results
    const protectedKeys = new Set();
    const keepSubstantive = Math.max(0, Number(cfg.keepRecentSubstantive) || 0);
    if (keepSubstantive > 0 && substantivePositions.length > 0) {
      const start = Math.max(0, substantivePositions.length - keepSubstantive);
      for (let i = start; i < substantivePositions.length; i += 1) {
        protectedKeys.add(substantivePositions[i].key);
      }
    }

    // 2. All tool results belonging to the last keepRecentTurns assistant turns
    const keepTurns = Math.max(0, Number(cfg.keepRecentTurns) || 0);
    if (keepTurns > 0 && assistantIndices.length > 0) {
      const turnCutoffIdx = assistantIndices[Math.max(0, assistantIndices.length - keepTurns)];
      const recentCallIds = new Set();
      for (let i = turnCutoffIdx; i < messages.length; i += 1) {
        const m = messages[i];
        if (m?.role !== "assistant" || !Array.isArray(m.parts)) continue;
        for (const p of m.parts) {
          if (p?.type === "tool_call" && p.toolCallId) {
            recentCallIds.add(p.toolCallId);
          }
        }
      }
      for (const pos of positions) {
        const part = messages[pos.msg].parts[pos.part];
        if (pos.msg > turnCutoffIdx || (part.toolCallId && recentCallIds.has(part.toolCallId))) {
          protectedKeys.add(pos.key);
        }
      }
    }

    // Partition eligible candidates into non-recall (Pass 1) and recall-exempt (Pass 2)
    const pass1Candidates = [];
    const pass2RecallCandidates = [];

    for (const pos of positions) {
      if (protectedKeys.has(pos.key)) continue;
      // Consumed-only invariant: NEVER wipe unconsumed or parallel-batch tool results
      if (!assistantFollowsToolResult(messages, pos.msg)) continue;

      const part = messages[pos.msg].parts[pos.part];
      const content = typeof part.content === "string" ? part.content : "";
      if (content.length < cfg.minCompactChars) continue;

      const callMeta = part.toolCallId ? callIndex.get(part.toolCallId) : null;
      const toolName = part.name || callMeta?.name || "tool";
      const entry = { pos, part, content, toolName, callArgs: callMeta?.input };

      if (RECALL_EXEMPT_TOOLS.has(toolName)) {
        pass2RecallCandidates.push(entry);
      } else {
        pass1Candidates.push(entry);
      }
    }

    const targetTokens = cfg.targetRatio * budget;
    const recallEvictTokens = cfg.recallEvictRatio * budget;
    let currentTokens = tokensBefore;
    const rewrites = new Map();
    const compactedHandles = [];
    const seenHandles = new Set();
    let compactedCount = 0;

    const compactCandidate = async (candidate) => {
      const { pos, part, content, toolName, callArgs } = candidate;
      const message = messages[pos.msg];
      const memoKey = message.id
        ? `${message.id}:${pos.part}`
        : part.toolCallId
          ? `call:${part.toolCallId}:${pos.part}`
          : `pos:${pos.msg}:${pos.part}`;

      let cached = memo.get(memoKey);
      if (!cached) {
        let handle = parseHandleFromText(content) || null;
        if (!handle && content.length > cfg.lazyArchiveThresholdChars) {
          try {
            const manifest = await saveArtifact({
              sessionId: resolvedSessionId,
              toolName,
              content,
            });
            handle = manifest?.handle || null;
          } catch {
            handle = null;
          }
        }
        const digest = extractToolResultDigest(toolName, callArgs, content, cfg.digestMaxChars, part);
        const stub = formatCompactedStub(digest, handle);
        cached = { stub, handle };
        memo.set(memoKey, cached);
      }

      const { stub, handle } = cached;
      if (stub.length >= content.length) return;

      const origTokens = estimateTokens(content);
      const stubTokens = estimateTokens(stub);
      if (stubTokens >= origTokens) return;
      const saved = origTokens - stubTokens;

      rewrites.set(pos.key, stub);
      currentTokens = Math.max(0, currentTokens - saved);
      compactedCount += 1;
      if (handle && !seenHandles.has(handle)) {
        seenHandles.add(handle);
        compactedHandles.push(handle);
      }
    };

    // Pass 1: Non-recall tool results oldest-first, stop at targetRatio * budget
    for (const candidate of pass1Candidates) {
      if (currentTokens <= targetTokens) break;
      await compactCandidate(candidate);
    }

    // Pass 2: Recall-tool spillover ONLY if tokens still exceed 0.78 * budget
    if (currentTokens > recallEvictTokens) {
      for (const candidate of pass2RecallCandidates) {
        if (currentTokens <= targetTokens) break;
        await compactCandidate(candidate);
      }
    }

    if (rewrites.size === 0) {
      return messages;
    }

    const out = messages.map((message, msgIdx) => {
      if (!Array.isArray(message?.parts)) return message;
      let changed = false;
      for (let partIdx = 0; partIdx < message.parts.length; partIdx += 1) {
        if (rewrites.has(`${msgIdx}:${partIdx}`)) {
          changed = true;
          break;
        }
      }
      if (!changed) return message;

      const parts = message.parts.map((part, partIdx) => {
        const replacement = rewrites.get(`${msgIdx}:${partIdx}`);
        if (replacement === undefined || part?.type !== "tool_result") return part;
        return { ...part, content: replacement };
      });
      return { ...message, parts };
    });

    const tokensAfter = estimateSessionMessagesTokens(out);
    if (compactedCount > 0 && typeof onMicroCompact === "function") {
      onMicroCompact({
        compactedCount,
        tokensBefore,
        tokensAfter,
        handles: compactedHandles,
      });
    }

    return out;
  }

  prepareMessagesForModel.prepareVisuals = prepareVisuals;
  prepareMessagesForModel.getVisualEpoch = () => visualEpoch;
  prepareMessagesForModel.forceStripVisuals = ({ keepNewest = 1, downgradeDetail = "low" } = {}) => {
    pendingForceStrip = { keepNewest: Math.max(0, Math.floor(Number(keepNewest) || 0)), downgradeDetail };
  };
  return prepareMessagesForModel;
}

// ---------------------------------------------------------------------------
// Shared closed-wave / atomic-range helpers (matching agent-loop-mini.mjs)
// ---------------------------------------------------------------------------

function toolCallIdsOf(message) {
  const ids = [];
  for (const part of message?.parts || []) {
    if (part?.type === "tool_call" && part.toolCallId) ids.push(part.toolCallId);
  }
  return ids;
}

function toolResultIdsOf(message) {
  const ids = [];
  for (const part of message?.parts || []) {
    if (part?.type === "tool_result" && part.toolCallId) ids.push(part.toolCallId);
  }
  return ids;
}

function atomicRanges(messages) {
  const ranges = [];
  let i = 0;
  while (i < messages.length) {
    const calls = new Set(toolCallIdsOf(messages[i]));
    if (messages[i]?.role === "assistant" && calls.size > 0) {
      let j = i + 1;
      while (j < messages.length && calls.size > 0) {
        const msg = messages[j];
        const nextCalls = toolCallIdsOf(msg);
        if (msg?.role === "user" || (msg?.role === "assistant" && nextCalls.length > 0)) break;
        let matched = false;
        for (const id of toolResultIdsOf(msg)) {
          if (calls.delete(id)) matched = true;
        }
        if (!matched && msg?.role !== "tool") break;
        j += 1;
      }
      ranges.push({ start: i, end: j });
      i = j;
      continue;
    }
    ranges.push({ start: i, end: i + 1 });
    i += 1;
  }
  return ranges;
}

function stripOrphanToolMessages(messages) {
  const open = new Set();
  const out = [];
  for (const message of messages) {
    const calls = toolCallIdsOf(message);
    const results = toolResultIdsOf(message);
    const orphan =
      message?.role === "tool" &&
      calls.length === 0 &&
      results.length > 0 &&
      results.every((id) => !open.has(id));
    if (orphan) continue;
    for (const id of calls) open.add(id);
    for (const id of results) open.delete(id);
    out.push(message);
  }
  return out;
}

function leadingSystemCount(messages) {
  let i = 0;
  while (i < messages.length && messages[i]?.role === "system") i += 1;
  return i;
}

function isRealUserMessage(message) {
  return message?.role === "user" &&
    message.key !== "compact-summary" &&
    !(typeof message.key === "string" && /^visual-observation(?:$|:)/.test(message.key)) &&
    !message.parts?.some((part) => part?.type === "text" && part.text === "[visual observation]");
}

function findFirstRealUserIndex(messages) {
  return messages.findIndex(isRealUserMessage);
}

function findLatestRealUserIndex(messages) {
  return messages.findLastIndex(isRealUserMessage);
}

export function rangeHasUnseenToolResult(messages, range) {
  if (!Array.isArray(messages) || !range || range.start >= range.end) return false;
  for (let i = range.start; i < range.end; i += 1) {
    const parts = messages[i]?.parts;
    if (!Array.isArray(parts)) continue;
    if (parts.some((p) => p?.type === "tool_result") && !assistantFollowsToolResult(messages, i)) {
      return true;
    }
  }
  return false;
}

function isSummaryRange(messages, range) {
  if (!range || range.start >= range.end) return false;
  for (let i = range.start; i < range.end; i += 1) {
    if (messages[i]?.key !== "compact-summary") return false;
  }
  return true;
}

function isSystemRange(messages, range) {
  if (!range || range.start >= range.end) return false;
  for (let i = range.start; i < range.end; i += 1) {
    if (messages[i]?.role !== "system") return false;
  }
  return true;
}

function isRecoverySystemRange(messages, range) {
  if (!isSystemRange(messages, range)) return false;
  for (let i = range.start; i < range.end; i += 1) {
    if (messageTextOf(messages[i]).startsWith("[recovery]")) return true;
  }
  return false;
}

function isEmptyAssistantRange(messages, range) {
  if (!range || range.start >= range.end) return false;
  for (let i = range.start; i < range.end; i += 1) {
    const m = messages[i];
    if (m?.role !== "assistant" || hasSubstantiveAssistantContent(m)) return false;
  }
  return true;
}

function isRealContentRange(messages, range) {
  return (
    !isSummaryRange(messages, range) &&
    !isSystemRange(messages, range) &&
    !isEmptyAssistantRange(messages, range)
  );
}

/**
 * CJK-aware fold budgeter compatible with `io.applyFoldBudget`.
 * Pins leading system messages, initial user goal, any `compact-summary` node,
 * the latest user message, any unseen tool-result range (and its paired tool_call),
 * the final range, and any trailing `system` `[recovery]` range, while preserving
 * tool_call/tool_result pairing.
 */
export function createCjkFoldBudgeter({ getHistoryBudgetTokens, prepareVisuals } = {}) {
  return function applyFoldBudget(session, foldedMessages) {
    if (!Array.isArray(foldedMessages) || foldedMessages.length === 0) {
      return foldedMessages;
    }

    foldedMessages = prepareVisuals?.(session, foldedMessages) ?? foldedMessages;
    const budget = resolveBudget(getHistoryBudgetTokens, session, DEFAULT_VIEW_COMPACT_CONFIG.fallbackBudgetTokens);
    const totalTokens = estimateSessionMessagesTokens(foldedMessages);
    if (totalTokens <= budget) {
      return foldedMessages;
    }

    const ranges = atomicRanges(foldedMessages);
    const sysCount = leadingSystemCount(foldedMessages);
    const firstUserIdx = findFirstRealUserIndex(foldedMessages);
    const latestUserIdx = findLatestRealUserIndex(foldedMessages);

    const unseenRangeFlags = ranges.map((range) => rangeHasUnseenToolResult(foldedMessages, range));
    const unseenCallIds = new Set();
    ranges.forEach((range, idx) => {
      if (!unseenRangeFlags[idx]) return;
      for (let i = range.start; i < range.end; i += 1) {
        if (assistantFollowsToolResult(foldedMessages, i)) continue;
        for (const id of toolResultIdsOf(foldedMessages[i])) {
          unseenCallIds.add(id);
        }
      }
    });

    let trailingRealBeforeRecoveryIdx = -1;
    const trailingRecoveryIndices = new Set();
    for (let idx = ranges.length - 1; idx >= 0; idx -= 1) {
      if (isRecoverySystemRange(foldedMessages, ranges[idx])) {
        trailingRecoveryIndices.add(idx);
      } else if (
        isSystemRange(foldedMessages, ranges[idx]) ||
        isSummaryRange(foldedMessages, ranges[idx]) ||
        isEmptyAssistantRange(foldedMessages, ranges[idx])
      ) {
        continue;
      } else {
        if (trailingRecoveryIndices.size > 0) {
          trailingRealBeforeRecoveryIdx = idx;
        }
        break;
      }
    }

    const pinned = ranges.map((range, idx) => {
      if (range.start < sysCount) return true;
      if (firstUserIdx >= range.start && firstUserIdx < range.end) return true;
      if (latestUserIdx >= range.start && latestUserIdx < range.end) return true;
      if (idx === ranges.length - 1) return true;
      if (trailingRecoveryIndices.has(idx)) return true;
      if (idx === trailingRealBeforeRecoveryIdx) return true;
      if (unseenRangeFlags[idx]) return true;
      for (let i = range.start; i < range.end; i += 1) {
        if (foldedMessages[i]?.key === "compact-summary") return true;
        if (foldedMessages[i]?.parts?.some(visualFrameId)) return true;
        if (unseenCallIds.size > 0 && toolCallIdsOf(foldedMessages[i]).some((id) => unseenCallIds.has(id))) {
          return true;
        }
      }
      return false;
    });

    const rangeTokens = ranges.map((range) => {
      let t = 0;
      for (let i = range.start; i < range.end; i += 1) {
        t += estimateSessionMessageTokens(foldedMessages[i]);
      }
      return t;
    });

    const dropped = new Set();
    let currentTokens = 2 + rangeTokens.reduce((sum, t) => sum + t, 0);

    for (let idx = 0; idx < ranges.length && currentTokens > budget; idx += 1) {
      if (pinned[idx]) continue;
      dropped.add(idx);
      currentTokens -= rangeTokens[idx];
    }

    const kept = [];
    ranges.forEach((range, idx) => {
      if (dropped.has(idx)) return;
      for (let i = range.start; i < range.end; i += 1) {
        kept.push(foldedMessages[i]);
      }
    });

    return stripOrphanToolMessages(kept);
  };
}

// ---------------------------------------------------------------------------
// Tier 2 WAL Auto-Compactor
// ---------------------------------------------------------------------------

function messageTextOf(message) {
  if (!message) return "";
  if (Array.isArray(message.parts)) {
    return message.parts
      .filter((p) => p?.type === "text" && typeof p.text === "string")
      .map((p) => p.text)
      .join("\n")
      .trim();
  }
  return typeof message.content === "string" ? message.content.trim() : "";
}

function extractInitialGoalText(folded, firstUserIdx) {
  if (firstUserIdx < 0 || !folded[firstUserIdx]) return "";
  let text = messageTextOf(folded[firstUserIdx]);
  // Strip attached full-page dump if present so goal stays concise
  const dumpIdx = text.indexOf("【页面正文】");
  if (dumpIdx > 0) text = text.slice(0, dumpIdx).trim();
  return truncateText(collapseWs(text), 260);
}

function extractAllHandles(messages) {
  const handles = [];
  const seen = new Set();
  const scan = (str) => {
    if (typeof str !== "string" || !str.includes("art_")) return;
    HANDLE_GLOBAL_RE.lastIndex = 0;
    let m;
    while ((m = HANDLE_GLOBAL_RE.exec(str)) !== null) {
      if (!seen.has(m[1])) {
        seen.add(m[1]);
        handles.push(m[1]);
      }
    }
  };
  for (const msg of messages || []) {
    for (const part of msg?.parts || []) {
      if (part?.type === "text") scan(part.text);
      else if (part?.type === "tool_result") scan(part.content);
      else if (part?.type === "tool_call" && part.input !== undefined) scan(safeJsonStringify(part.input));
    }
  }
  return handles;
}

function formatVisualIndex(messages) {
  const ids = new Set();
  for (const message of messages || []) {
    for (const part of message?.parts || []) {
      const id = visualFrameId(part);
      if (id) ids.add(id);
      if (part?.type !== "text") continue;
      const stubId = /^\[visual_frame stripped: id=(vf_[a-zA-Z0-9_-]+) /.exec(part.text)?.[1];
      if (stubId) ids.add(stubId);
      if (message.key !== "compact-summary") continue;
      const indexText = String(part.text || "").replace(UNTRUSTED_SUMMARY_BLOCK, "");
      for (const line of indexText.split("\n")) {
        if (!line.startsWith(`${VISUAL_INDEX_PREFIX} (`)) continue;
        for (const match of line.matchAll(/\bvf_[a-zA-Z0-9_-]+\b/g)) ids.add(match[0]);
      }
    }
  }
  if (!ids.size) return "";
  const listed = [...ids].slice(-VF_LIMITS.l2MaxFramesPerSession);
  return `${VISUAL_INDEX_PREFIX} (recall via recall_visual_history): ${listed.join(", ")}`;
}

function extractUrlsAndTitles(messages, maxItems = 10) {
  const findings = [];
  const seen = new Set();
  const push = (label) => {
    const clean = collapseWs(label);
    if (!clean || seen.has(clean) || findings.length >= maxItems) return;
    seen.add(clean);
    findings.push(clean);
  };

  for (const msg of messages || []) {
    for (const part of msg?.parts || []) {
      if (findings.length >= maxItems) break;
      const raw =
        part?.type === "tool_result"
          ? String(part.content || "")
          : part?.type === "text" && msg.key !== "compact-summary"
            ? String(part.text || "")
            : "";
      if (!raw) continue;
      const cleaned = stripUntrustedWrapper(raw);
      const parsed = tryParseJson(cleaned);
      const source = untrustedSource(raw, part, part.name) ||
        untrustedSource(String(parsed?.content ?? ""), parsed, part.name);
      const addFact = (fact) => push(source ? wrapUntrustedSummary(fact, source) : fact);
      const arr = Array.isArray(parsed)
        ? parsed
        : parsed && typeof parsed === "object"
          ? parsed.results || parsed.items || parsed.tabs || parsed.bookmarks || null
          : null;
      if (Array.isArray(arr)) {
        for (const item of arr.slice(0, 6)) {
          if (findings.length >= maxItems) break;
          if (!item || typeof item !== "object") continue;
          const title = collapseWs(item.title || item.name || "");
          const url = typeof item.url === "string" ? item.url.trim() : "";
          if (title && url) addFact(`${truncateText(title, 48)} — ${url}`);
          else if (url) addFact(url);
          else if (title) addFact(truncateText(title, 60));
        }
        continue;
      }

      // Line-oriented or inline URL extraction
      const urlRe = /(https?:\/\/[^\s"'<>)\]]+)/g;
      let m;
      while ((m = urlRe.exec(cleaned)) !== null && findings.length < maxItems) {
        const url = m[1].replace(/[),.;]+$/, "");
        addFact(url);
      }
    }
  }
  return findings;
}

function buildDeterministicWorkingSummary({ initialGoal, currentRequest = "", replacedMessages, visualIndex }) {
  const callIndex = buildToolCallIndex(replacedMessages);
  const ledgerMap = new Map();
  const handleSources = new Map();
  const priorSummaries = [];
  const assistantNotes = [];

  for (const msg of replacedMessages || []) {
    if (msg?.key === "compact-summary") {
      const priorText = messageTextOf(msg);
      if (priorText) {
        const excerpt = truncateText(collapseWs(priorText), 500);
        priorSummaries.push(UNTRUSTED_MARKUP.test(priorText) ? wrapUntrustedSummary(excerpt, "working-memory") : excerpt);
      }
      continue;
    }
    if (msg?.role === "assistant") {
      const txt = collapseWs(messageTextOf(msg));
      if (txt && txt.length >= 12 && assistantNotes.length < 3) {
        const note = truncateText(txt, 140);
        if (!assistantNotes.includes(note)) assistantNotes.push(note);
      }
    }
    for (const part of msg?.parts || []) {
      if (part?.type !== "tool_result") continue;
      const callMeta = part.toolCallId ? callIndex.get(part.toolCallId) : null;
      const toolName = part.name || callMeta?.name || "tool";
      const callArgs = callMeta?.input;
      const content = typeof part.content === "string" ? part.content : "";
      const callLabel = formatCallLabel(toolName, callArgs);
      const digest = extractToolResultDigest(toolName, callArgs, content, 160, part);

      const existing = ledgerMap.get(callLabel);
      if (existing) {
        existing.count += 1;
        existing.digest = digest;
      } else {
        ledgerMap.set(callLabel, { count: 1, digest });
      }

      const foundHandle = parseHandleFromText(content);
      if (foundHandle && !handleSources.has(foundHandle)) {
        handleSources.set(foundHandle, callLabel);
      }
    }
  }

  for (const h of extractAllHandles(replacedMessages)) {
    if (!handleSources.has(h)) handleSources.set(h, "prior context");
  }

  const urlsAndFacts = extractUrlsAndTitles(replacedMessages, 10);

  const lines = [WORKING_SUMMARY_HEADER];
  if (initialGoal) {
    lines.push(`Initial Goal: ${initialGoal}`);
  }
  if (currentRequest && currentRequest !== initialGoal) {
    lines.push(`Current Request: ${currentRequest}`);
  }
  if (visualIndex) lines.push(visualIndex);
  if (handleSources.size > 0) {
    lines.push("Active Artifact Handles (recall via search_tool_artifact / read_tool_page):");
    for (const [handle, src] of handleSources.entries()) {
      lines.push(`- ${handle} (${src})`);
    }
  }
  if (priorSummaries.length) {
    lines.push(`Prior Summary: ${priorSummaries.join(" | ")}`);
  }
  if (ledgerMap.size > 0) {
    lines.push("Executed Tools / Queries:");
    let count = 0;
    for (const [label, entry] of ledgerMap.entries()) {
      if (count >= 14) {
        lines.push(`- (+${ledgerMap.size - count} more tool calls)`);
        break;
      }
      const suffix = entry.count > 1 ? ` (x${entry.count})` : "";
      lines.push(`- ${entry.digest}${suffix}`);
      count += 1;
    }
  }
  if (urlsAndFacts.length > 0) {
    lines.push("Key URLs / Titles / Facts:");
    for (const item of urlsAndFacts) {
      lines.push(`- ${item}`);
    }
  }
  if (assistantNotes.length > 0) {
    lines.push("Key Findings:");
    for (const note of assistantNotes) {
      lines.push(`- ${note}`);
    }
  }

  const joined = lines.join("\n");
  if (joined.length <= 2800) return joined;
  // Trim whole lines so an untrusted summary wrapper can never be cut in half.
  return `${joined.slice(0, joined.lastIndexOf("\n", 2798))}\n…`;
}

function isRangeClosed(messages, range) {
  const calls = new Set();
  const results = new Set();
  for (let i = range.start; i < range.end; i += 1) {
    const m = messages[i];
    if (!Number.isInteger(m?.seq)) return false;
    for (const p of m.parts || []) {
      if (p?.type === "tool_call" && p.toolCallId) calls.add(p.toolCallId);
      else if (p?.type === "tool_result" && p.toolCallId) results.add(p.toolCallId);
    }
  }
  for (const id of calls) {
    if (!results.has(id)) return false;
  }
  return true;
}

function isSeqSliceClosed(folded, startSeq, endSeq) {
  if (!Number.isInteger(startSeq) || !Number.isInteger(endSeq) || startSeq > endSeq) return false;
  const priorCalls = new Set();
  const calls = new Set();
  const results = new Set();
  let matched = 0;
  for (const m of folded) {
    if (!Number.isInteger(m?.seq)) continue;
    if (m.seq < startSeq) {
      for (const p of m.parts || []) {
        if (p?.type === "tool_call" && p.toolCallId) priorCalls.add(p.toolCallId);
        else if (p?.type === "tool_result" && p.toolCallId) priorCalls.delete(p.toolCallId);
      }
      continue;
    }
    if (m.seq > endSeq) continue;
    matched += 1;
    for (const p of m.parts || []) {
      if (p?.type === "tool_call" && p.toolCallId) calls.add(p.toolCallId);
      else if (p?.type === "tool_result" && p.toolCallId) results.add(p.toolCallId);
    }
  }
  if (matched === 0) return false;
  for (const id of calls) {
    if (!results.has(id)) return false;
  }
  for (const id of results) {
    if (priorCalls.has(id)) return false;
  }
  return true;
}

/**
 * Tier 2 WAL auto-compactor compatible with `io.autoCompact`.
 * Triggers on `opts?.force === true` or `usedTokens >= triggerRatio * budget`.
 */
export function createKernelAutoCompactor({
  store,
  sessionId,
  getHistoryBudgetTokens,
  prepareVisuals,
  config,
  visualConfig,
  summarizeFn,
  triggerRatio = 0.82,
  targetRatio = 0.55,
  keepTailWaves = 2,
} = {}) {
  const { recallPinTurns } = resolveVisualConfig(config, visualConfig);
  return async function autoCompact(context, opts = {}) {
    const walSessionId =
      context?.session?.id && (typeof store?.getSession !== "function" || store.getSession(context.session.id))
        ? context.session.id
        : sessionId || context?.session?.id;

    if (
      !store ||
      !walSessionId ||
      typeof store.foldMessages !== "function" ||
      typeof store.appendReplacement !== "function"
    ) {
      return { compacted: false, replaced: undefined };
    }

    const folded = store.foldMessages(walSessionId);
    if (!Array.isArray(folded) || folded.length < 3) {
      return { compacted: false, replaced: undefined };
    }

    const budget = resolveBudget(getHistoryBudgetTokens, context?.session, DEFAULT_VIEW_COMPACT_CONFIG.fallbackBudgetTokens);
    const view = prepareVisuals?.(context?.session, folded) ?? folded;
    const usedTokens = estimateSessionMessagesTokens(view);
    const force = Boolean(opts?.force);

    if (!force && usedTokens < triggerRatio * budget) {
      return { compacted: false, replaced: undefined };
    }

    const ranges = atomicRanges(folded);
    const sysCount = leadingSystemCount(folded);
    const firstUserIdx = findFirstRealUserIndex(folded);
    const latestUserIdx = findLatestRealUserIndex(folded);
    const latestUserRangeIdx =
      latestUserIdx >= 0
        ? ranges.findIndex((r) => latestUserIdx >= r.start && latestUserIdx < r.end)
        : -1;

    // Protect leading system messages and initial user goal
    let headEndRangeIdx = 0;
    while (headEndRangeIdx < ranges.length) {
      const r = ranges[headEndRangeIdx];
      if (r.start < sysCount || (firstUserIdx >= 0 && r.start <= firstUserIdx)) {
        headEndRangeIdx += 1;
      } else {
        break;
      }
    }

    const rangeTokens = ranges.map((r) => {
      let t = 0;
      for (let i = r.start; i < r.end; i += 1) t += estimateSessionMessageTokens(view[i]);
      return t;
    });

    const turnsAfter = assistantTurnsAfter(folded);
    const unseenRangeFlags = ranges.map((range) => {
      if (rangeHasUnseenToolResult(folded, range)) return true;
      for (let i = range.start; i < range.end; i += 1) {
        if (folded[i]?.parts?.some((part) => visualFrameId(part) && isProtectedVisual(part, turnsAfter[i], recallPinTurns))) {
          return true;
        }
      }
      return false;
    });
    const firstUserSeq = firstUserIdx >= 0 ? folded[firstUserIdx]?.seq : null;
    const latestUserSeq = latestUserIdx >= 0 ? folded[latestUserIdx]?.seq : null;
    const unseenSeqs = new Set();
    ranges.forEach((r, idx) => {
      if (!unseenRangeFlags[idx]) return;
      for (let i = r.start; i < r.end; i += 1) {
        const seq = folded[i]?.seq;
        if (Number.isInteger(seq)) unseenSeqs.add(seq);
      }
    });

    const sliceViolatesProtection = (startSeq, endSeq) => {
      if (Number.isInteger(firstUserSeq) && firstUserSeq >= startSeq && firstUserSeq <= endSeq) {
        return true;
      }
      if (Number.isInteger(latestUserSeq) && latestUserSeq >= startSeq && latestUserSeq <= endSeq) {
        return true;
      }
      for (const seq of unseenSeqs) {
        if (seq >= startSeq && seq <= endSeq) return true;
      }
      return false;
    };

    const targetTokens = targetRatio * budget;
    const summaryAllowance = 450;

    const evaluateRegionCandidate = (regionId, regionStart, regionEnd, keepTail) => {
      if (regionStart < 0 || regionEnd < regionStart || regionEnd >= ranges.length) {
        return null;
      }

      // Exclude compact-summary nodes and standalone system messages (e.g. trailing [recovery])
      // when counting real waves so neither counts as a kept tail wave or stalls multi-pass compaction.
      let firstUnseenRangeIdx = -1;
      const regionRealIndices = [];
      for (let idx = regionStart; idx <= regionEnd; idx += 1) {
        if (firstUnseenRangeIdx === -1 && unseenRangeFlags[idx]) {
          firstUnseenRangeIdx = idx;
        }
        if (isRealContentRange(folded, ranges[idx])) {
          regionRealIndices.push(idx);
        }
      }

      if (regionRealIndices.length === 0) {
        return null;
      }

      const realBeforeUnseen =
        firstUnseenRangeIdx >= 0
          ? regionRealIndices.filter((idx) => idx < firstUnseenRangeIdx)
          : regionRealIndices;

      let compactableRealCount;
      if (!keepTail) {
        // Region 1: prior completed turns before latestUserRangeIdx.
        compactableRealCount = realBeforeUnseen.length;
      } else {
        // Region 2: keep effectiveKeepTail real tail waves (counting unseen tail ranges
        // as already-kept) while staying strictly before the earliest unseen tool-result range.
        const regionRealCount = regionRealIndices.length;
        const effectiveKeepTail =
          force || regionRealCount <= keepTailWaves ? 1 : Math.max(1, keepTailWaves);
        compactableRealCount = Math.min(regionRealCount - effectiveKeepTail, realBeforeUnseen.length);
      }

      if (compactableRealCount < 1) {
        return null;
      }

      const maxCandidateEnd = realBeforeUnseen[compactableRealCount - 1];

      // Try starting from realBeforeUnseen[0]; if a leading range is unclosed or coupled to a
      // prior tool_call across a steer boundary, advance to the next compactable real range so
      // subsequent closed waves in the region never stall permanently.
      for (let startPos = 0; startPos < compactableRealCount; startPos += 1) {
        const firstCandidateIdx = realBeforeUnseen[startPos];
        let chosenEnd = -1;
        let reclaimedTokens = 0;
        let selectedRealCount = 0;

        for (let rIdx = firstCandidateIdx; rIdx <= maxCandidateEnd; rIdx += 1) {
          if (!isRangeClosed(folded, ranges[rIdx])) break;
          if (unseenRangeFlags[rIdx]) break;
          chosenEnd = rIdx;
          if (isRealContentRange(folded, ranges[rIdx])) {
            reclaimedTokens += rangeTokens[rIdx];
            selectedRealCount += 1;
          } else if (isSystemRange(folded, ranges[rIdx]) || isEmptyAssistantRange(folded, ranges[rIdx])) {
            reclaimedTokens += rangeTokens[rIdx];
          }
          if (
            keepTail &&
            !force &&
            selectedRealCount > 0 &&
            usedTokens - reclaimedTokens + summaryAllowance <= targetTokens
          ) {
            break;
          }
        }

        if (chosenEnd < firstCandidateIdx || selectedRealCount === 0) {
          continue;
        }

        // Verify seq closure + zero overlap with firstUserIdx, latestUserIdx, or any unseen tool-result range
        let startSeq = null;
        let endSeq = null;
        while (chosenEnd >= firstCandidateIdx) {
          const candidateStart = folded[ranges[firstCandidateIdx].start]?.seq;
          const candidateEnd = folded[ranges[chosenEnd].end - 1]?.seq;
          if (
            isSeqSliceClosed(folded, candidateStart, candidateEnd) &&
            !sliceViolatesProtection(candidateStart, candidateEnd)
          ) {
            const sliceMsgs = folded.filter(
              (m) => Number.isInteger(m?.seq) && m.seq >= candidateStart && m.seq <= candidateEnd,
            );
            if (
              sliceMsgs.some(
                (m) =>
                  m?.key !== "compact-summary" &&
                  m?.role !== "system" &&
                  (m?.role !== "assistant" || hasSubstantiveAssistantContent(m)),
              )
            ) {
              startSeq = candidateStart;
              endSeq = candidateEnd;
              break;
            }
          }
          chosenEnd -= 1;
        }

        if (startSeq == null || endSeq == null) {
          continue;
        }

        let verifiedReclaimedTokens = 0;
        for (let rIdx = firstCandidateIdx; rIdx <= chosenEnd; rIdx += 1) {
          if (!isSummaryRange(folded, ranges[rIdx])) {
            verifiedReclaimedTokens += rangeTokens[rIdx];
          }
        }

        return {
          regionId,
          regionStart,
          regionEnd,
          startSeq,
          endSeq,
          reclaimedTokens: verifiedReclaimedTokens,
        };
      }

      return null;
    };

    const hasSeparateLatestUser = latestUserIdx > firstUserIdx && latestUserRangeIdx >= 0;
    const candidates = [];
    if (hasSeparateLatestUser && latestUserRangeIdx > headEndRangeIdx) {
      const region1 = evaluateRegionCandidate("region1", headEndRangeIdx, latestUserRangeIdx - 1, false);
      if (region1) candidates.push(region1);
    }
    const region2Start = hasSeparateLatestUser
      ? Math.max(headEndRangeIdx, latestUserRangeIdx + 1)
      : headEndRangeIdx;
    const region2 = evaluateRegionCandidate("region2", region2Start, ranges.length - 1, true);
    if (region2) candidates.push(region2);

    if (candidates.length === 0) {
      return { compacted: false, replaced: undefined };
    }

    // Pick whichever valid region yields the largest reclaimable tokens (tie-break: Region 1 first).
    let chosen = candidates[0];
    for (let i = 1; i < candidates.length; i += 1) {
      if (candidates[i].reclaimedTokens > chosen.reclaimedTokens) {
        chosen = candidates[i];
      }
    }

    const { startSeq, endSeq, regionStart, regionEnd } = chosen;
    const replacedMessages = folded.filter(
      (m) => Number.isInteger(m?.seq) && m.seq >= startSeq && m.seq <= endSeq,
    );
    if (!replacedMessages.some((m) => m?.key !== "compact-summary" && m?.role !== "system")) {
      return { compacted: false, replaced: undefined };
    }

    // Only merge outside compact-summary nodes that belong to the same region being replaced;
    // do not duplicate or hide a surviving compact-summary that remains intact in the other region.
    const regionMsgStart = ranges[regionStart].start;
    const regionMsgEnd = ranges[regionEnd].end;
    const sameRegionOutsideSummaries = [];
    const otherRegionSummaries = [];
    for (let i = 0; i < folded.length; i += 1) {
      const m = folded[i];
      if (m?.key !== "compact-summary") continue;
      if (Number.isInteger(m?.seq) && m.seq >= startSeq && m.seq <= endSeq) continue;
      if (i >= regionMsgStart && i < regionMsgEnd) {
        sameRegionOutsideSummaries.push(m);
      } else {
        otherRegionSummaries.push(m);
      }
    }

    const canHideSameRegionSummaries =
      sameRegionOutsideSummaries.length > 0 &&
      ((typeof store.hideRange === "function" &&
        sameRegionOutsideSummaries.every((m) => Number.isInteger(m?.seq))) ||
        (otherRegionSummaries.length === 0 && typeof store.hideByKey === "function"));
    const mergeSummaries = canHideSameRegionSummaries ? sameRegionOutsideSummaries : [];
    const consolidationSource = mergeSummaries.length
      ? [...mergeSummaries, ...replacedMessages]
      : replacedMessages;

    const initialGoal = extractInitialGoalText(folded, firstUserIdx);
    const rawCurrentRequest =
      latestUserIdx >= 0 && latestUserIdx !== firstUserIdx
        ? extractInitialGoalText(folded, latestUserIdx)
        : "";
    const currentRequest = rawCurrentRequest && rawCurrentRequest !== initialGoal ? rawCurrentRequest : "";
    const activeHandles = extractAllHandles(consolidationSource);
    const visualIndex = formatVisualIndex(consolidationSource);
    const deterministicSummary = buildDeterministicWorkingSummary({
      initialGoal,
      currentRequest,
      replacedMessages: consolidationSource,
      visualIndex,
    });
    const containsUntrusted = UNTRUSTED_MARKUP.test(deterministicSummary) ||
      consolidationSource.some((message) => message.parts?.some((part) => {
        if (part?.type !== "tool_result") return false;
        const raw = String(part.content || "");
        const parsed = tryParseJson(raw.trim());
        return Boolean(untrustedSource(raw, part, part.name) ||
          untrustedSource(String(parsed?.content ?? ""), parsed, part.name));
      }));

    let summary = "";
    if (typeof summarizeFn === "function") {
      try {
        const res = await summarizeFn(consolidationSource, {
          initialGoal,
          currentRequest,
          deterministicSummary,
          handles: activeHandles,
          startSeq,
          endSeq,
          session: context?.session,
          force,
        });
        if (typeof res === "string" && res.trim()) {
          summary = res.trim();
          if (summary !== deterministicSummary) {
            summary = summary.split("\n")
              .filter((line) => !line.trimStart().startsWith(`${VISUAL_INDEX_PREFIX} (`))
              .join("\n").trim();
            if (containsUntrusted && summary) summary = wrapUntrustedSummary(summary, "working-memory");
          }
        }
      } catch {
        summary = "";
      }
    }

    if (!summary) {
      summary = deterministicSummary;
    }
    if ((visualIndex || containsUntrusted) && !summary.startsWith(`${WORKING_SUMMARY_HEADER}\n`)) {
      summary = `${WORKING_SUMMARY_HEADER}\n${summary}`;
    }
    if (visualIndex && !summary.split("\n").includes(visualIndex)) {
      summary = `${summary}\n${visualIndex}`;
    }
    if (activeHandles.length > 0) {
      const missingHandles = activeHandles.filter((h) => !summary.includes(h));
      if (missingHandles.length > 0) {
        summary = `${summary}\nActive Artifact Handles: ${missingHandles.join(", ")}`;
      }
    }

    const useHideRange =
      mergeSummaries.length > 0 &&
      typeof store.hideRange === "function" &&
      mergeSummaries.every((m) => Number.isInteger(m?.seq));
    const useHideByKey =
      mergeSummaries.length > 0 &&
      !useHideRange &&
      otherRegionSummaries.length === 0 &&
      typeof store.hideByKey === "function";

    if (useHideByKey) {
      store.hideByKey(walSessionId, "compact-summary");
    }

    store.appendReplacement(walSessionId, {
      startSeq,
      endSeq,
      role: "user",
      key: "compact-summary",
      parts: [{ type: "text", text: summary }],
    });

    if (useHideRange) {
      for (const m of mergeSummaries) {
        store.hideRange(walSessionId, m.seq, m.seq);
      }
    }

    return {
      compacted: true,
      replaced: { startSeq, endSeq },
    };
  };
}
