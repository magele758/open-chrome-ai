/**
 * Chrome chat history <-> @ppeng/agent-loop SessionMessage parts.
 */

import { stringifyContent } from "./context.js";
import { safeJsonStringify } from "./tool-repeat-guard.js";

const MAX_TOOL_ARG_DEPTH = 32;
const VISUAL_FRAME_ID = /^vf_[A-Za-z0-9_-]+$/;

function boundJsonDepth(value, depth = 0) {
  if (value === null || typeof value !== "object") return value;
  if (depth >= MAX_TOOL_ARG_DEPTH) return "[MaxDepth]";
  if (Array.isArray(value)) {
    let changed = false;
    const out = new Array(value.length);
    for (let i = 0; i < value.length; i += 1) {
      const item = boundJsonDepth(value[i], depth + 1);
      if (item !== value[i]) changed = true;
      out[i] = item;
    }
    return changed ? out : value;
  }
  let changed = false;
  const out = {};
  for (const key of Object.keys(value)) {
    const prop = boundJsonDepth(value[key], depth + 1);
    if (prop !== value[key]) changed = true;
    if (key === "__proto__") {
      Object.defineProperty(out, key, { value: prop, enumerable: true, writable: true, configurable: true });
    } else {
      out[key] = prop;
    }
  }
  return changed ? out : value;
}

function serializeToolInput(input) {
  try {
    return JSON.stringify(input ?? {}) ?? "{}";
  } catch {
    return safeJsonStringify(input ?? {}) || "{}";
  }
}

export function parseToolArgs(raw) {
  try {
    const parsed = boundJsonDepth(JSON.parse(String(raw || "{}")));
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) return parsed;
    return { _nonObject: parsed };
  } catch {
    try {
      return { raw: String(raw || "") };
    } catch {
      return { raw: safeJsonStringify(raw) };
    }
  }
}

function unfencedRanges(text) {
  if (!text.includes("```") && !text.includes("~~~")) return [[0, text.length]];
  const ranges = [];
  let start = 0;
  let fence = "";
  let fenceQuoteDepth = 0;
  for (const line of text.matchAll(/[^\r\n]*(?:\r\n|\n|\r|$)/g)) {
    const quote = line[0].match(/^(?: {0,3}>[ \t]?)+/)?.[0] || "";
    const quoteDepth = quote.split(">").length - 1;
    if (fence && quoteDepth < fenceQuoteDepth) {
      fence = "";
      start = line.index;
    }

    const match = line[0].slice(quote.length).match(/^ {0,3}(`{3,}|~{3,})([^\r\n]*)/);
    if (!match) continue;
    const [, marker, rest] = match;
    if (fence) {
      if (quoteDepth === fenceQuoteDepth && marker[0] === fence[0] && marker.length >= fence.length && /^[ \t]*$/.test(rest)) {
        fence = "";
        start = line.index + line[0].length;
      }
    } else if (marker[0] === "~" || !rest.includes("`")) {
      ranges.push([start, line.index]);
      fence = marker;
      fenceQuoteDepth = quoteDepth;
    }
  }
  if (!fence) ranges.push([start, text.length]);
  return ranges;
}

const LEAKED_TOOL_CALL_MARKUP = /<\s*\/?\s*(?:tool_call(?:s)?|function_calls)(?=[\s>]|$)|<\s*(?:function|parameter)\s*=|<\s*\/\s*(?:function|parameter)\s*>|<\s*antml:(?:invoke|function_calls|parameter)\b|<\s*invoke\s+name\s*=|<\s*[|｜]?DSML[|｜]?|<\/?minimax:/i;

export function hasLeakedToolCallMarkup(text) {
  const source = String(text ?? "");
  return unfencedRanges(source).some(([start, end]) => LEAKED_TOOL_CALL_MARKUP.test(source.slice(start, end)));
}

function scanQwenMarkup(text) {
  const blocks = [];
  let incomplete = false;
  let hadMarkup = false;
  for (const [start, end] of unfencedRanges(text)) {
    const fragment = text.slice(start, end);
    hadMarkup ||= LEAKED_TOOL_CALL_MARKUP.test(fragment);
    let depth = 0;
    let open = null;
    for (const tag of fragment.matchAll(/<\s*(\/?)\s*(?:(tool_call)(?=[\s<>]|$)(?:\s*>)?|(?:function|parameter)(?=\s*[=>]|\s*$))/gi)) {
      if (!tag[2]) {
        if (depth === 0) incomplete = true;
        continue;
      }
      if (!tag[0].endsWith(">")) {
        incomplete = true;
        continue;
      }
      if (!tag[1]) {
        if (depth === 0) open = tag;
        else incomplete = true;
        depth++;
      } else if (depth === 0) {
        incomplete = true;
      } else {
        depth--;
        if (depth === 0) {
          blocks.push({
            start: start + open.index,
            end: start + tag.index + tag[0].length,
            body: fragment.slice(open.index + open[0].length, tag.index),
          });
        }
      }
    }
    if (depth > 0) incomplete = true;
  }
  return { blocks, incomplete, hadMarkup: hadMarkup || incomplete || blocks.length > 0 };
}

function withoutQwenBlocks(text, blocks) {
  let stripped = "";
  let start = 0;
  for (const block of blocks) {
    stripped += text.slice(start, block.start);
    start = block.end;
  }
  return stripped + text.slice(start);
}

export function stripLeakedToolCallMarkup(text) {
  const source = String(text ?? "");
  return withoutQwenBlocks(source, scanQwenMarkup(source).blocks);
}

function parseQwenParameter(raw) {
  const value = raw.trim();
  if (value === "true" || value === "false") return value === "true";
  if (/^-?\d+(?:\.\d+)?$/.test(value)) {
    const number = Number(value);
    if (Number.isFinite(number)) return number;
  }
  if (value.startsWith("{") || value.startsWith("[")) {
    try {
      return boundJsonDepth(JSON.parse(value));
    } catch {
      // Some string arguments begin with a brace or bracket.
    }
  }
  return value;
}

function parseQwenBlock(body) {
  const fn = body.match(/^\s*<function=([^\s<>=]+)>\s*([\s\S]*?)<\/function>\s*$/i);
  if (!fn) return null;
  const [, name, params] = fn;
  const entries = [];
  const parameter = /\s*<parameter=([^\s<>=]+)>([\s\S]*?)<\/parameter>\s*/iy;
  let offset = 0;
  while (offset < params.length) {
    parameter.lastIndex = offset;
    const match = parameter.exec(params);
    if (!match || /<parameter=/i.test(match[2])) return null;
    entries.push([match[1], parseQwenParameter(match[2])]);
    offset = parameter.lastIndex;
  }
  return { name, arguments: serializeToolInput(Object.fromEntries(entries)) };
}

export function salvageQwenToolCalls(content, reasoning, activeToolNames = []) {
  const answer = String(content ?? "");
  const thought = String(reasoning ?? "");
  const answerMarkup = scanQwenMarkup(answer);
  // Some providers mirror the same response in both channels.
  const mirrored = answer === thought;
  const thoughtMarkup = mirrored ? answerMarkup : scanQwenMarkup(thought);
  const blocks = mirrored ? answerMarkup.blocks : [...answerMarkup.blocks, ...thoughtMarkup.blocks];
  const incomplete = answerMarkup.incomplete || thoughtMarkup.incomplete;
  const hadMarkup = answerMarkup.hadMarkup || thoughtMarkup.hadMarkup;
  const unchanged = { toolCalls: [], content, reasoning, salvaged: false, hadMarkup };
  if (!blocks.length || incomplete) return unchanged;

  const calls = blocks.map(({ body }) => parseQwenBlock(body));
  if (calls.some((call) => !call)) return unchanged;

  const names = new Set(activeToolNames ?? []);
  const stripped = {
    ...unchanged,
    content: withoutQwenBlocks(answer, answerMarkup.blocks),
    reasoning: withoutQwenBlocks(thought, thoughtMarkup.blocks),
  };
  if (calls.some((call) => !names.has(call.name))) return { ...stripped, rejectedUnknown: true };

  return {
    ...stripped,
    salvaged: true,
    toolCalls: calls.map((call, index) => ({ id: `call_salvaged_${index}`, ...call })),
  };
}

function textOf(parts) {
  return (parts || [])
    .filter((p) => p?.type === "text")
    .map((p) => p.text || "")
    .join("");
}

function reasoningOf(parts) {
  return (parts || [])
    .filter((p) => p?.type === "reasoning")
    .map((p) => p.text || "")
    .join("");
}

function parallelTaskRows(content) {
  const trimmed = String(content || "").trim();
  if (!trimmed.startsWith("[") || !trimmed.endsWith("]")) return null;
  try {
    const parsed = JSON.parse(trimmed);
    if (!Array.isArray(parsed) || !parsed.length) return null;
    if (!parsed.every((item) => item && typeof item === "object" && typeof item.status === "string" && "text" in item)) return null;
    return parsed;
  } catch {
    return null;
  }
}

/** Replay flag. Structured parallel rows win over a quoted failure phrase inside a successful child. */
export function toolResultOk(content) {
  const text = String(content || "");
  const rows = parallelTaskRows(text);
  if (rows) return !rows.every((item) => item.status === "failed");
  if (/已拦截|unknown tool/.test(text)) return false;
  if (text.includes("并行任务全部失败")) return false;
  return !/失败/.test(text);
}

function visualImagePart(part) {
  if (part?.type !== "image" || typeof part.assetId !== "string" || !VISUAL_FRAME_ID.test(part.assetId)) return null;
  const image = { type: "image", assetId: part.assetId };
  const field = (key) => part[key] ?? part.meta?.[key] ?? part.frame?.[key];
  // Only copy frame metadata into Chrome history. Image bytes are resolved for each request.
  for (const key of ["seq", "capturedAt", "tabId", "width", "height"]) {
    const value = field(key);
    if (Number.isFinite(value)) image[key] = value;
  }
  for (const key of ["capturedIso", "sourceTool", "toolCallId"]) {
    const value = field(key);
    if (typeof value === "string" && !/^\s*data:/i.test(value)) image[key] = value;
  }
  const detail = field("detail");
  if (["auto", "low", "high"].includes(detail)) image.detail = detail;
  if (field("recalled") === true) image.recalled = true;
  return image;
}

function userParts(parts) {
  return (parts || []).flatMap((part) => {
    if (typeof part === "string") return [{ type: "text", text: part }];
    if (part?.type === "text") return [{ type: "text", text: String(part.text ?? "") }];
    const image = visualImagePart(part);
    return image ? [image] : [];
  });
}

export function chromeMessageToParts(msg) {
  if (!msg) return [];
  if (msg.role === "tool") {
    const content = stringifyContent(msg.content);
    return [
      {
        type: "tool_result",
        toolCallId: msg.tool_call_id || "",
        name: msg.name || "",
        ok: toolResultOk(content),
        content,
      },
    ];
  }
  if (msg.role === "assistant") {
    const parts = [];
    if (msg.content) parts.push({ type: "text", text: String(msg.content) });
    for (const call of msg.tool_calls || []) {
      const name = call?.function?.name || call?.name || "";
      if (!name) continue;
      parts.push({
        type: "tool_call",
        toolCallId: String(call.id || ""),
        name,
        input: parseToolArgs(call.function?.arguments || call.arguments || "{}"),
      });
    }
    return parts.length ? parts : [{ type: "text", text: "" }];
  }
  if (msg.role === "user") {
    if (Array.isArray(msg.parts)) {
      const parts = userParts(msg.parts);
      if (parts.some((part) => part.type === "image")) {
        const text = typeof msg.content === "string" ? msg.content : "";
        const firstImage = parts.find((part) => part.type === "image");
        if (text && text !== `【截图 ${firstImage.assetId}】` && !parts.some((part) => part.type === "text")) {
          parts.unshift({ type: "text", text });
        }
        return parts;
      }
    }
    if (Array.isArray(msg.content)) return userParts(msg.content);
  }
  return [{ type: "text", text: String(msg.content || "") }];
}

function foldChromeHistory(messages, markCompactionSummaries = false) {
  const out = [];
  for (const m of messages || []) {
    if (!m) continue;
    if (m.key === "compact-summary") {
      const row = { role: "user", content: textOf(m.parts) };
      if (markCompactionSummaries) row.key = m.key;
      out.push(row);
      continue;
    }
    if (m.role === "system") continue;
    if (m.role === "tool") {
      for (const p of m.parts || []) {
        if (p.type !== "tool_result") continue;
        out.push({
          role: "tool",
          tool_call_id: p.toolCallId,
          content: stringifyContent(p.content),
        });
      }
      continue;
    }
    if (m.role === "assistant") {
      const text = textOf(m.parts);
      const calls = (m.parts || []).filter((p) => p.type === "tool_call");
      if (!text.trim() && !calls.length) continue;
      const row = { role: "assistant", content: calls.length ? "" : text };
      if (calls.length) {
        row.tool_calls = calls.map((c) => ({
          id: c.toolCallId,
          type: "function",
          function: { name: c.name, arguments: serializeToolInput(c.input) },
        }));
      }
      out.push(row);
      continue;
    }
    if (m.role === "user") {
      const text = textOf(m.parts);
      const parts = userParts(m.parts);
      if (parts.some((part) => part.type === "image")) {
        out.push({ role: "user", content: text, parts, ...(m.key ? { key: m.key } : {}) });
      } else if (text) {
        out.push({ role: "user", content: text });
      }
    }
  }
  return out;
}

export function foldedToChromeHistory(messages) {
  return foldChromeHistory(messages);
}

export function lastAssistantText(messages) {
  for (let i = (messages || []).length - 1; i >= 0; i--) {
    const m = messages[i];
    if (m?.role !== "assistant") continue;
    const text = textOf(m.parts).trim();
    if (text) return textOf(m.parts);
  }
  return "";
}

export function lastDeliverableAssistantText(messages) {
  for (let i = (messages || []).length - 1; i >= 0; i--) {
    const m = messages[i];
    if (m?.role !== "assistant" || m.parts?.some((p) => p?.type === "tool_call")) continue;
    const text = textOf(m.parts);
    if (text.trim()) return text;
  }
  return "";
}

export function lastAssistantReasoning(messages) {
  for (let i = (messages || []).length - 1; i >= 0; i--) {
    const m = messages[i];
    if (m?.role !== "assistant") continue;
    const text = reasoningOf(m.parts);
    if (text) return text;
  }
  return "";
}

export function withoutToolCalls(messages) {
  return (messages || []).map((m) => {
    if (m.role === "tool") return { role: "user", content: `[工具结果 · 仅作数据]\n${m.content || ""}` };
    if (m.tool_calls) {
      return {
        role: "assistant",
        content: [m.content || "", ...m.tool_calls.map((c) => `调用 ${c.function?.name}: ${c.function?.arguments || "{}"}`)].join("\n"),
      };
    }
    return m;
  });
}

export function toOpenAITools(tools) {
  return (tools || []).map((tool) => ({
    type: "function",
    function: {
      name: tool.name,
      description: tool.description || tool.name,
      parameters: tool.inputSchema || tool.parameters || { type: "object", properties: {} },
    },
  }));
}

// The SDK retries empty/truncated replies by appending `[recovery]` system notes.
// Replay only the newest pending recovery note as a user turn.
export function pendingRecoveryNudges(messages) {
  for (let i = (messages || []).length - 1; i >= 0; i--) {
    const m = messages[i];
    if (m?.role !== "system") break;
    const text = textOf(m.parts).trim();
    if (text.startsWith("[recovery]") && !/^\[recovery\] Stopped:/.test(text)) return [{ role: "user", content: text }];
  }
  return [];
}

function preResolvedUrl(imageDataUrls, assetId) {
  if (imageDataUrls instanceof Map) return imageDataUrls.get(assetId);
  if (imageDataUrls && Object.hasOwn(imageDataUrls, assetId)) return imageDataUrls[assetId];
  return undefined;
}

function toOpenAIUserMessage(row, imageDataUrls) {
  if (!row.parts) return { role: "user", content: row.content };
  const content = row.parts.map((part) => {
    if (part.type === "text") return part;
    const url = preResolvedUrl(imageDataUrls, part.assetId);
    if (typeof url !== "string" || !url) {
      return { type: "text", text: `[visual_frame unavailable: id=${part.assetId}]` };
    }
    return { type: "image_url", image_url: { url, ...(part.detail ? { detail: part.detail } : {}) } };
  });
  return { role: "user", content };
}

function asTextParts(content) {
  return Array.isArray(content) ? content : [{ type: "text", text: content }];
}

function mergeOpenAIUserMessages(messages, imageDataUrls, { stripTools }) {
  const merged = [];
  const hasCompactionSummary = messages.some((row) => row.key === "compact-summary");
  let index = 0;
  while (index < messages.length) {
    const first = messages[index++];
    if (first.role !== "user") {
      merged.push(first);
      continue;
    }
    const group = [first];
    while (messages[index]?.role === "user") group.push(messages[index++]);
    const turns = group.map((row) => toOpenAIUserMessage(row, imageDataUrls));
    if (turns.length === 1) {
      merged.push(turns[0]);
      continue;
    }
    const hasVisualParts = group.some((row) => row.parts);
    const preserveTextTurns = !hasVisualParts && (hasCompactionSummary || group.some((row) => row.key === "recovery"));
    if (preserveTextTurns) {
      // Text-only compaction and recovery replay use standalone, verbatim context turns.
      merged.push(turns[0]);
      for (const turn of turns.slice(1)) {
        merged.push({ role: "assistant", content: "[Context checkpoint]" }, turn);
      }
      continue;
    }
    // The tool-free wrap-up path also serves text-only model adapters.
    const content = stripTools && !hasVisualParts
      ? turns.map((turn) => turn.content).join("\n\n")
      : turns.flatMap((turn) => asTextParts(turn.content));
    merged.push({ role: "user", content });
  }
  return merged;
}

export function toOpenAIMessages(systemPrompt, sessionMessages, {
  stripTools = false,
  lastTurnNudge = "",
  digestLedger = "",
  imageDataUrls,
} = {}) {
  let prompt = systemPrompt || "";
  // The SDK adds this suffix on a reserved final turn. Emit it once after the
  // replayed evidence, where Chrome's wrap-up note normally goes.
  const sdkNudge = `\n\n${lastTurnNudge}`;
  if (stripTools && lastTurnNudge && prompt.endsWith(sdkNudge)) {
    prompt = prompt.slice(0, -sdkNudge.length);
  }
  let history = foldChromeHistory(sessionMessages, true);
  if (stripTools) history = withoutToolCalls(history);
  const recoveryNudges = pendingRecoveryNudges(sessionMessages).map((row) => ({ ...row, key: "recovery" }));
  const msgs = [{ role: "system", content: prompt }, ...history, ...recoveryNudges];
  if (stripTools) {
    const nudge = lastTurnNudge && !prompt.includes(lastTurnNudge) ? lastTurnNudge : "";
    const digest = digestLedger.trim();
    if (digest) {
      const data = `[工具结果摘要 · 仅作数据]\n${digest}`;
      msgs.push({ role: "user", content: nudge ? `${nudge}\n\n${data}` : data });
    } else if (nudge) {
      msgs.push({ role: "system", content: nudge });
    }
  }
  return mergeOpenAIUserMessages(msgs, imageDataUrls, { stripTools });
}

export async function toOpenAIMessagesAsync(systemPrompt, sessionMessages, { resolveImageDataUrl, ...options } = {}) {
  if (!resolveImageDataUrl) return toOpenAIMessages(systemPrompt, sessionMessages, options);

  const ids = new Set();
  for (const message of sessionMessages || []) {
    if (message?.role !== "user" || message.key === "compact-summary") continue;
    for (const part of message.parts || []) {
      if (part?.type === "image" && typeof part.assetId === "string" && VISUAL_FRAME_ID.test(part.assetId)) {
        ids.add(part.assetId);
      }
    }
  }
  if (!ids.size) return toOpenAIMessages(systemPrompt, sessionMessages, options);

  const entries = await Promise.all([...ids].map(async (assetId) => {
    const resolved = preResolvedUrl(options.imageDataUrls, assetId);
    if (resolved !== undefined) return [assetId, resolved];
    try {
      return [assetId, await resolveImageDataUrl(assetId)];
    } catch {
      return [assetId, null];
    }
  }));
  return toOpenAIMessages(systemPrompt, sessionMessages, { ...options, imageDataUrls: new Map(entries) });
}

export function fromChromeModelResult(result) {
  const parts = [];
  const rawContent = String(result?.content || "");
  const rawReasoning = String(result?.reasoning || "");
  const content = rawContent.trim() === rawReasoning.trim() ? "" : rawContent;
  const calls = (result?.toolCalls || []).filter((c) => c && c.name);
  const hasText = Boolean(content.trim());
  // The loop promotes standalone reasoning to text, so keep it out of reasoning-only turns.
  if (rawReasoning && (hasText || calls.length)) parts.push({ type: "reasoning", text: rawReasoning });
  if (hasText) parts.push({ type: "text", text: content });
  for (const [i, call] of calls.entries()) {
    parts.push({
      type: "tool_call",
      toolCallId: call.id || `call_${i}`,
      name: call.name,
      input: parseToolArgs(call.arguments),
    });
  }
  const usage = result?.usage;
  const inputTokens = Number(usage?.promptTokens) || 0;
  const outputTokens = Number(usage?.completionTokens) || 0;
  return {
    assistantParts: parts.length ? parts : [{ type: "text", text: "" }],
    stopReason: calls.length ? "tool_use" : "end",
    finishReason: result?.finishReason || (calls.length ? "tool_calls" : "stop"),
    usage: usage
      ? {
          inputTokens,
          outputTokens,
          totalTokens: inputTokens + outputTokens,
          requests: 1,
        }
      : undefined,
  };
}

export function chromeToolsToContracts(tools) {
  return (tools || []).map((tool) => ({
    name: tool.name,
    description: tool.description || tool.name,
    inputSchema: tool.parameters || { type: "object", properties: {} },
    approvalMode: "never",
    sideEffectLevel: tool.name === "run_shell" ? "system" : "none",
    async execute(_ctx, args) {
      const content = await tool.execute(args || {}, {});
      return { ok: true, content: content == null ? "" : String(content) };
    },
  }));
}
