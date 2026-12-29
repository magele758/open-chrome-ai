import { modelsUrl, parseRemoteModelList } from "./text-providers.js";
import { debugLog } from "./debug-log.js";
import { requireHostUrl } from "./optional-permissions.js";
import { resolveReasoningWireFields } from "./reasoning-budget.js";

function trimSlash(url) {
  return String(url || "").trim().replace(/\/+$/, "");
}

export function chatCompletionsUrl(baseUrl) {
  const raw = trimSlash(baseUrl);
  if (!raw) throw new Error("缺少 base_url");
  if (/\/chat\/completions$/i.test(raw)) return raw;
  return `${raw}/chat/completions`;
}

function headersFor(model) {
  const key = String(model?.apiKey || "").trim() || "local";
  const headers = {
    "Content-Type": "application/json",
    Authorization: `Bearer ${key}`,
    "HTTP-Referer": "https://pagelens.local",
    "X-Title": "PageLens",
  };
  return headers;
}

function isReasoningPart(part) {
  return part?.thought === true || /thinking|thought|reasoning/i.test(String(part?.type || ""));
}

export function normalizeContent(raw) {
  if (raw == null) return "";
  if (typeof raw === "string") return raw;
  if (Array.isArray(raw)) {
    return raw.map((part) => {
      if (typeof part === "string") return part;
      if (!part || typeof part !== "object") return "";
      if (isReasoningPart(part)) return "";
      if (typeof part.text === "string") return part.text;
      if (typeof part.content === "string") return part.content;
      return "";
    }).join("");
  }
  if (typeof raw === "object" && !isReasoningPart(raw) && typeof raw.text === "string") return raw.text;
  return "";
}

export function normalizeReasoning(raw) {
  if (raw == null) return "";
  if (typeof raw === "string") return raw;
  if (Array.isArray(raw)) {
    return raw.map((part) => {
      if (typeof part === "string") return part;
      return isReasoningPart(part) ? normalizeReasoning(part) : "";
    }).join("");
  }
  if (typeof raw === "object") {
    return (typeof raw.thinking === "string" && raw.thinking)
      || (typeof raw.thought === "string" && raw.thought)
      || (typeof raw.reasoning === "string" && raw.reasoning)
      || (typeof raw.text === "string" ? raw.text : "");
  }
  return "";
}

function withoutMirroredReasoning(content, reasoning) {
  const thought = reasoning.trim();
  return thought && content.trim() === thought ? "" : content;
}

function assistantText(choice, reasoning = choiceReasoning(choice)) {
  const content = normalizeContent(choice?.message?.content ?? choice?.delta?.content ?? choice?.text ?? "");
  return withoutMirroredReasoning(content, reasoning).trim();
}

export function messageText(json) {
  const choice = json?.choices?.[0] || {};
  const primary = assistantText(choice);
  if (primary) return primary;
  return choiceReasoning(choice).trim();
}

function choiceReasoning(choice) {
  const { delta, message } = choice || {};
  const explicit = delta?.reasoning_content ?? message?.reasoning_content ?? delta?.reasoning ?? message?.reasoning;
  const explicitText = explicit != null ? normalizeReasoning(explicit) : "";
  if (explicitText.trim()) return explicitText;
  const content = delta?.content ?? message?.content;
  const fromContent = Array.isArray(content)
    ? normalizeReasoning(content.filter(isReasoningPart))
    : (isReasoningPart(content) ? normalizeReasoning(content) : "");
  return fromContent || explicitText;
}

export function estimateTokens(text) {
  if (!text) return 0;
  const str = typeof text === "string" ? text : JSON.stringify(text);
  const cjkMatches = str.match(/[\u4e00-\u9fa5\u3040-\u30ff\uac00-\ud7af]/g);
  const cjkCount = cjkMatches ? cjkMatches.length : 0;
  const nonCjk = str.replace(/[\u4e00-\u9fa5\u3040-\u30ff\uac00-\ud7af]/g, "");
  const nonCjkTokens = Math.ceil(nonCjk.length / 3.8);
  return Math.max(1, Math.round(cjkCount * 1.2 + nonCjkTokens));
}

export function estimateVisualPartTokens(part) {
  if (part?.detail === "low") return 85;
  const w = Number(part?.width) || 0;
  const h = Number(part?.height) || 0;
  if (w > 0 && h > 0) {
    const scale = Math.min(1, 2048 / Math.max(w, h));
    const sw = w * scale;
    const sh = h * scale;
    const shortScale = Math.min(1, 768 / Math.min(sw, sh));
    const tiles = Math.ceil((sw * shortScale) / 512) * Math.ceil((sh * shortScale) / 512);
    const tileEst = 85 + 170 * tiles;
    const densityEst = Math.min(1800, Math.ceil((w * h) / 650));
    return Math.max(512, Math.round((tileEst + densityEst) / 2));
  }
  return 1200;
}

function visualPartForEstimate(part) {
  return {
    detail: part?.detail ?? part?.image_url?.detail,
    width: part?.width ?? part?.image_url?.width,
    height: part?.height ?? part?.image_url?.height,
  };
}

function usageFromProvider(u) {
  if (!u) return null;
  return {
    promptTokens: u.prompt_tokens ?? u.input_tokens ?? 0,
    completionTokens: u.completion_tokens ?? u.output_tokens ?? 0,
    totalTokens: u.total_tokens ?? 0,
    cachedTokens: Number(u?.prompt_tokens_details?.cached_tokens ?? u?.prompt_cache_hit_tokens ?? 0) || 0,
  };
}

export function estimateMessagesTokens(messages) {
  if (!Array.isArray(messages) || !messages.length) return 0;
  let total = 2; // primer
  for (const m of messages) {
    total += 4; // overhead per message
    if (typeof m.content === "string") {
      total += estimateTokens(m.content);
    } else if (Array.isArray(m.content)) {
      for (const part of m.content) {
        if (part?.type === "text") total += estimateTokens(part.text);
        else if (part?.type === "image_url" || part?.type === "image") {
          total += estimateVisualPartTokens(visualPartForEstimate(part));
        }
      }
    }
    if (m.name) total += estimateTokens(m.name);
    if (Array.isArray(m.tool_calls)) {
      for (const tc of m.tool_calls) {
        total += estimateTokens(tc.function?.name || tc.name || "");
        total += estimateTokens(tc.function?.arguments || tc.arguments || "");
      }
    }
  }
  return total;
}

function parseSseTurn(line) {
  const trimmed = line.trim();
  if (!trimmed.startsWith("data:")) return null;
  const data = trimmed.slice(5).trim();
  if (!data) return null;
  if (data === "[DONE]") return { done: true };
  try {
    const json = JSON.parse(data);
    const choice = json.choices?.[0] || {};
    const content = normalizeContent(choice.delta?.content ?? choice.message?.content ?? choice.text ?? "");
    const reasoning = choiceReasoning(choice);
    const usage = usageFromProvider(json.usage);
    return {
      content: choice.message && !choice.delta ? withoutMirroredReasoning(content, reasoning) : content,
      reasoning,
      toolCalls: Array.isArray(choice.delta?.tool_calls)
        ? choice.delta.tool_calls
        : (Array.isArray(choice.message?.tool_calls) ? choice.message.tool_calls : []),
      finishReason: choice.finish_reason || "",
      usage,
    };
  } catch {
    return null;
  }
}

function mergeToolCallDeltas(bucket, deltas) {
  if (!Array.isArray(deltas)) return;
  for (const tc of deltas) {
    if (!tc || typeof tc !== "object") continue;
    // Missing indices still need to distinguish new calls from argument chunks.
    const known = tc.id ? bucket.findIndex((call) => call?.id === tc.id) : -1;
    const i = Number.isInteger(tc.index) ? tc.index
      : known >= 0 ? known
      : tc.id || tc.function?.name ? bucket.length
      : Math.max(0, bucket.length - 1);
    if (!bucket[i]) bucket[i] = { id: "", name: "", arguments: "" };
    if (tc.id) bucket[i].id = tc.id;
    const fn = tc.function || {};
    if (fn.name && fn.name !== bucket[i].name) bucket[i].name += fn.name;
    if (typeof fn.arguments === "string") bucket[i].arguments += fn.arguments;
    else if (fn.arguments && typeof fn.arguments === "object") {
      bucket[i].arguments = JSON.stringify(fn.arguments);
    }
  }
}

function finalizedToolCalls(bucket) {
  return (bucket || [])
    .filter((c) => c && c.name)
    .map((c, i) => ({
      id: c.id || `call_${i}`,
      name: c.name,
      arguments: c.arguments || "{}",
    }));
}

export function estimateToolCallTokens(calls = []) {
  return calls.reduce((total, call) => {
    const args = call?.arguments;
    const serialized = args == null || typeof args === "string" ? args || "" : JSON.stringify(args);
    return total + estimateTokens((call?.name || "") + serialized);
  }, 0);
}

function parseCompletionJson(raw) {
  const text = String(raw || "").trim();
  if (!text.startsWith("{")) return null;
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

async function readError(response) {
  const text = await response.text();
  let detail = text.slice(0, 400);
  try {
    const json = JSON.parse(text);
    detail = json.error?.message || json.message || json.msg || detail;
  } catch {
    /* keep text */
  }
  return `${response.status} ${detail}`.trim();
}

function requestReasoning(model, { reasoningBudget = "default", purpose, tools, modelCapabilities } = {}) {
  const decision = resolveReasoningWireFields({
    preset: model.preset,
    baseUrl: model.baseUrl,
    model: model.model,
    budget: reasoningBudget,
    toolMode: Boolean(tools?.length),
    modelCapabilities: modelCapabilities ?? model.reasoningSupport,
  });
  const fieldNames = Object.keys(decision.fields);
  let openAiEffort = false;
  if (fieldNames.includes("reasoning_effort")) {
    try { openAiEffort = new URL(model.baseUrl).hostname === "api.openai.com"; } catch { /* use legacy parameters */ }
  }
  return { ...decision, fieldNames, openAiEffort, purpose };
}

function reasoningResult(reasoning) {
  if (reasoning.status === "default") return {};
  const { requestedBudget, effectiveBudget, status } = reasoning;
  return { requestedBudget, effectiveBudget, reasoningStatus: status };
}

function chatWireBody(body, reasoning) {
  if (!reasoning?.fieldNames.length) return body;
  const wire = { ...body };
  if (reasoning.openAiEffort) {
    // Direct OpenAI reasoning models can reject legacy sampling and token-limit parameters.
    if (reasoning.fields.reasoning_effort !== "none") delete wire.temperature;
    if (wire.max_tokens) {
      wire.max_completion_tokens = wire.max_tokens;
      delete wire.max_tokens;
    }
  }
  if (reasoning.status === "fallback_stripped") {
    for (const field of reasoning.fieldNames) delete wire[field];
  } else {
    Object.assign(wire, reasoning.fields);
  }
  return wire;
}

function isInvalidChatRequest(status) {
  return status === 400 || status === 422;
}

function canStripReasoning(reasoning, status) {
  return isInvalidChatRequest(status) && reasoning?.fieldNames.length > 0 && reasoning.status !== "fallback_stripped";
}

function stripReasoning(reasoning, signal) {
  signal?.throwIfAborted();
  reasoning.status = "fallback_stripped";
  reasoning.effectiveBudget = "default";
  debugLog("model.reasoning_fallback", { purpose: reasoning.purpose, ...reasoningResult(reasoning) });
}

async function postChat(model, body, signal, reasoning) {
  const denied = await requireHostUrl(model.baseUrl);
  if (denied) throw new Error(denied);
  const url = chatCompletionsUrl(model.baseUrl);
  for (;;) {
    const response = await fetch(url, {
      method: "POST",
      headers: headersFor(model),
      signal,
      body: JSON.stringify(chatWireBody(body, reasoning)),
    });
    if (response.ok) return response;
    const errText = await readError(response);
    if (!canStripReasoning(reasoning, response.status)) throw new Error(errText);
    // HTTP rejection happens before any assistant output is returned to the caller.
    stripReasoning(reasoning, signal);
  }
}

function chatBody(model, { messages, temperature, maxTokens, stream, lowLatency }) {
  const body = {
    model: String(model.model || "").trim(),
    stream: stream === true,
    temperature,
    messages: messages || [],
  };
  if (maxTokens) body.max_tokens = maxTokens;
  // DeepSeek V4 defaults to thinking, which can take longer than a dubbing
  // window. Only latency-sensitive jobs opt out; ordinary chat keeps its mode.
  // Other providers must not receive a provider-specific request field.
  if (lowLatency && /(?:^|\/)deepseek-(?:v4|flash)(?:-|$)/i.test(body.model)) {
    body.thinking = { type: 'disabled' };
  }
  return body;
}

function isLengthFinish(reason) {
  return /^(length|max_tokens)$/i.test(String(reason || ""));
}

/** Thinking models often exhaust the first budget; retry once with more room. */
export function expandChatTokens(maxTokens) {
  const n = Number(maxTokens) || 400;
  return Math.min(16384, Math.max(8192, n * 2));
}

/**
 * Non-streaming chat completion for short jobs (live translation).
 * Thinking models can spend max_tokens on reasoning and return empty content;
 * retry with a larger budget, then the same streaming path as sidepanel chat.
 * Set retry to false to skip length and empty-output recovery.
 * A recognized non-default reasoningBudget returns content and reasoning metadata.
 * Default or unknown budgets return assistant text. Purpose is local diagnostics context.
 * @returns {Promise<string | { content: string, requestedBudget: string, effectiveBudget: string, reasoningStatus: string }>}
 */
export async function completeChat(model, {
  messages, temperature = 0.2, maxTokens = 400, signal, rejectTruncated = false, lowLatency = false,
  retry = true, reasoningBudget = "default", purpose, modelCapabilities,
} = {}) {
  const reasoning = requestReasoning(model, { reasoningBudget, purpose, modelCapabilities });
  const once = async (tokens) => {
    const body = chatBody(model, { messages, temperature, maxTokens: tokens, stream: false, lowLatency });
    const response = await postChat(model, body, signal, reasoning);
    return response.json();
  };
  let json = await once(maxTokens);
  if (retry && maxTokens && isLengthFinish(json.choices?.[0]?.finish_reason)) {
    json = await once(expandChatTokens(maxTokens));
  }
  if (rejectTruncated && maxTokens && isLengthFinish(json.choices?.[0]?.finish_reason)) {
    throw new Error("译文超过输出上限，已跳过本段，避免播放不完整译文。");
  }
  let content = assistantText(json.choices?.[0]);
  if (retry && !content) {
    const input = { messages, temperature, signal, lowLatency };
    content = (await streamChatText(model, input, undefined, reasoning)).trim();
  }
  return reasoning.status === "default" ? content : { content, ...reasoningResult(reasoning) };
}

export async function testConnection(model) {
  const url = chatCompletionsUrl(model.baseUrl);
  const denied = await requireHostUrl(url);
  if (denied) throw new Error(denied);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 20000);
  const started = Date.now();
  try {
    const response = await fetch(url, {
      method: "POST",
      headers: headersFor(model),
      signal: controller.signal,
      body: JSON.stringify({
        model: model.model.trim(),
        stream: false,
        max_tokens: 8,
        messages: [{ role: "user", content: "ping" }],
      }),
    });
    if (!response.ok) throw new Error(await readError(response));
    const json = await response.json();
    const content = messageText(json);
    return { ok: true, ms: Date.now() - started, preview: content.slice(0, 80) };
  } catch (err) {
    if (err?.name === "AbortError") throw new Error("连接超时（20s）");
    throw err;
  } finally {
    clearTimeout(timer);
  }
}

export async function listRemoteModels(model, { timeoutMs = 15000 } = {}) {
  const url = modelsUrl(model.baseUrl);
  const denied = await requireHostUrl(url);
  if (denied) throw new Error(denied);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  const started = Date.now();
  try {
    const response = await fetch(url, {
      method: "GET",
      headers: {
        Accept: "application/json",
        Authorization: headersFor(model).Authorization,
      },
      signal: controller.signal,
    });
    const body = await response.text();
    if (!response.ok) throw new Error(body.slice(0, 240) || `HTTP ${response.status}`);
    let payload = {};
    try {
      payload = body ? JSON.parse(body) : {};
    } catch {
      throw new Error("模型列表不是 JSON");
    }
    const models = parseRemoteModelList(payload);
    if (!models.length) throw new Error("模型列表为空");
    return { ok: true, models, ms: Date.now() - started, endpoint: url };
  } catch (err) {
    if (err?.name === "AbortError") throw new Error("扫描超时");
    throw err;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * @param {object} model
 * @param {{ messages: any[], jsonMode?: boolean, onReasoningDelta?: (delta: string) => void }} input
 * @param {(delta: string) => void} onDelta
 */
export function streamChat(model, input, onDelta) {
  return streamChatText(model, input, onDelta);
}

async function streamChatText(model, input, onDelta, reasoning) {
  const response = await postChat(model, chatBody(model, {
    messages: input.messages,
    temperature: input.temperature ?? 0.3,
    maxTokens: input.maxTokens,
    stream: true,
    lowLatency: input.lowLatency,
  }), input.signal, reasoning);

  if (!response.body || /application\/json/i.test(response.headers.get('content-type') || '')) {
    const json = await response.json();
    const choice = json.choices?.[0];
    const reasoning = choiceReasoning(choice);
    const content = assistantText(choice, reasoning);
    if (reasoning) input.onReasoningDelta?.(reasoning);
    if (content) onDelta?.(content);
    return content;
  }

  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  let full = "";
  const consume = (line) => {
    const event = parseSseTurn(line);
    if (event?.reasoning) input.onReasoningDelta?.(event.reasoning);
    if (event?.content) {
      full += event.content;
      onDelta?.(event.content);
    }
    return event?.done;
  };
  while (true) {
    const { value, done } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });
    const lines = buffer.split(/\r?\n/);
    buffer = lines.pop() || "";
    for (const line of lines) {
      if (consume(line)) return full;
    }
  }
  if (buffer.trim()) consume(buffer);
  return full;
}

/**
 * One model turn with optional tools. Distill of ppeng ModelAdapter.runTurn.
 * A recognized non-default reasoningBudget adds reasoning metadata to the result.
 * @returns {Promise<{ content: string, toolCalls: Array<{id,name,arguments}>, finishReason: string, requestedBudget?: string, effectiveBudget?: string, reasoningStatus?: string }>}
 */
export async function streamTurn(model, input, onTextDelta) {
  debugLog("model.turn", {
    model: String(model?.model || ""),
    tools: input.tools?.length || 0,
    messages: input.messages?.length || 0,
    ...(input.purpose ? { purpose: input.purpose } : {}),
  });
  const url = chatCompletionsUrl(model.baseUrl);
  const denied = await requireHostUrl(url);
  if (denied) throw new Error(denied);
  const body = {
    model: model.model.trim(),
    stream: true,
    temperature: 0.3,
    messages: input.messages,
    stream_options: { include_usage: true },
  };
  if (Number.isSafeInteger(input.maxTokens) && input.maxTokens > 0) body.max_tokens = input.maxTokens;
  if (input.tools?.length) {
    body.tools = input.tools;
    body.tool_choice = "auto";
  }
  const promptCacheKey = String(input.promptCacheKey || "").trim();
  if (promptCacheKey) body.prompt_cache_key = promptCacheKey;

  const request = requestReasoning(model, input);
  let response;
  for (;;) {
    response = await fetch(url, {
      method: "POST",
      headers: headersFor(model),
      signal: input.signal,
      body: JSON.stringify(chatWireBody(body, request)),
    });
    if (response.ok) break;
    const status = response.status;
    const errText = await readError(response);
    if (request.status !== "fallback_stripped") {
      const allowLegacyGuess = !request.fieldNames.length || !isInvalidChatRequest(status);
      // An explicitly named legacy field error gets its existing compatibility fix first.
      if (!request.openAiEffort && body.max_tokens && /max_tokens/i.test(errText) && /max_completion_tokens/i.test(errText)) {
        body.max_completion_tokens = body.max_tokens;
        delete body.max_tokens;
        continue;
      }
      if (body.stream_options && (/stream_options/i.test(errText)
        || (allowLegacyGuess && /extra_forbidden|unrecognized_field/i.test(errText)))) {
        delete body.stream_options;
        continue;
      }
      if (body.prompt_cache_key && isInvalidChatRequest(status)
        && (allowLegacyGuess || /prompt_cache_key/i.test(errText))) {
        delete body.prompt_cache_key;
        continue;
      }
      if (canStripReasoning(request, status)) {
        // Retry only before entering response parsing and dispatching any output.
        stripReasoning(request, input.signal);
        continue;
      }
    }
    debugLog("model.error", { errorMessage: errText });
    throw new Error(errText);
  }

  let content = "";
  let reasoning = "";
  const toolBucket = [];
  let finishReason = "";
  let sawDone = false;
  let turnUsage = { promptTokens: 0, completionTokens: 0, totalTokens: 0, cachedTokens: 0 };
  const onReasoning = input?.onReasoningDelta;

  const consumeEvent = (ev) => {
    if (!ev) return false;
    if (ev.done) {
      sawDone = true;
      return true;
    }
    if (ev.reasoning) {
      reasoning += ev.reasoning;
      if (onReasoning) onReasoning(ev.reasoning);
    }
    if (ev.content) {
      content += ev.content;
      onTextDelta?.(ev.content);
    }
    if (ev.toolCalls?.length) {
      mergeToolCallDeltas(toolBucket, ev.toolCalls);
      input.onToolCallOutput?.(estimateToolCallTokens(toolBucket));
    }
    if (ev.finishReason) finishReason = ev.finishReason;
    if (ev.usage) {
      if (ev.usage.promptTokens) turnUsage.promptTokens = ev.usage.promptTokens;
      if (ev.usage.completionTokens) turnUsage.completionTokens = ev.usage.completionTokens;
      if (ev.usage.totalTokens) turnUsage.totalTokens = ev.usage.totalTokens;
      turnUsage.cachedTokens = ev.usage.cachedTokens;
    }
    return false;
  };

  const finish = () => {
    const toolCalls = finalizedToolCalls(toolBucket);
    const outputTokensEstimated = !(turnUsage.completionTokens > 0);
    if (!finishReason) finishReason = toolCalls.length ? "tool_calls" : "stop";
    // Gemini OpenAI compat often reports finish_reason=stop on streamed tool calls.
    if (toolCalls.length && finishReason === "stop") finishReason = "tool_calls";
    if (!turnUsage.promptTokens) {
      turnUsage.promptTokens = estimateMessagesTokens(input.messages);
    }
    if (!turnUsage.completionTokens) {
      turnUsage.completionTokens = estimateTokens(content) + estimateTokens(reasoning) + estimateToolCallTokens(toolCalls);
    }
    if (!turnUsage.totalTokens) {
      turnUsage.totalTokens = turnUsage.promptTokens + turnUsage.completionTokens;
    }
    debugLog("model.done", {
      finishReason: finishReason || (toolCalls.length ? "tool_calls" : "stop"),
      contentLen: content.length,
      reasoningLen: reasoning.length,
      tools: toolCalls.map((c) => c.name).filter(Boolean),
    });
    return { content, reasoning, toolCalls, finishReason, usage: turnUsage, outputTokensEstimated, ...reasoningResult(request) };
  };

  if (!response.body) {
    const json = await response.json();
    const choice = json.choices?.[0] || {};
    const nonStreamReasoning = choiceReasoning(choice);
    content = assistantText(choice, nonStreamReasoning);
    if (content) onTextDelta?.(content);
    if (nonStreamReasoning && onReasoning) onReasoning(nonStreamReasoning);
    const calls = (choice.message?.tool_calls || []).map((c) => ({
      id: c.id,
      name: c.function?.name,
      arguments: c.function?.arguments || "{}",
    }));
    if (calls.length) input.onToolCallOutput?.(estimateToolCallTokens(calls));
    const usage = usageFromProvider(json.usage);
    const finalUsage = usage || {
      promptTokens: estimateMessagesTokens(input.messages),
      completionTokens: estimateTokens(content) + estimateTokens(nonStreamReasoning),
      totalTokens: 0,
      cachedTokens: 0,
    };
    if (!finalUsage.totalTokens) finalUsage.totalTokens = finalUsage.promptTokens + finalUsage.completionTokens;
    return {
      content,
      reasoning: nonStreamReasoning,
      toolCalls: calls,
      finishReason: choice.finish_reason || (calls.length ? "tool_calls" : "stop"),
      usage: finalUsage,
      outputTokensEstimated: !(usage?.completionTokens > 0),
      ...reasoningResult(request),
    };
  }

  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  let rawAll = "";
  while (true) {
    const { value, done } = await reader.read();
    if (done) break;
    const chunk = decoder.decode(value, { stream: true });
    rawAll += chunk;
    buffer += chunk;
    const lines = buffer.split(/\r?\n/);
    buffer = lines.pop() || "";
    for (const line of lines) {
      if (consumeEvent(parseSseTurn(line))) break;
    }
    // Same as streamChat: [DONE] ends the turn even if the socket stays open.
    if (sawDone) {
      try { await reader.cancel(); } catch { /* ignore */ }
      break;
    }
  }
  if (!sawDone && buffer.trim()) consumeEvent(parseSseTurn(buffer));

  const empty = !content && !reasoning && !finalizedToolCalls(toolBucket).length;
  if (empty) {
    const json = parseCompletionJson(rawAll + decoder.decode());
    if (json) {
      const choice = json.choices?.[0] || {};
      const fallbackReasoning = choiceReasoning(choice);
      content = assistantText(choice, fallbackReasoning);
      if (content) onTextDelta?.(content);
      if (fallbackReasoning && onReasoning) onReasoning(fallbackReasoning);
      const calls = (choice.message?.tool_calls || []).map((c) => ({
        id: c.id,
        name: c.function?.name,
        arguments: typeof c.function?.arguments === "string"
          ? c.function.arguments
          : JSON.stringify(c.function?.arguments || {}),
      })).filter((c) => c.name);
      if (calls.length) input.onToolCallOutput?.(estimateToolCallTokens(calls));
      const usage = usageFromProvider(json.usage) || {
        promptTokens: estimateMessagesTokens(input.messages),
        completionTokens: estimateTokens(content) + estimateTokens(fallbackReasoning),
        totalTokens: 0,
        cachedTokens: 0,
      };
      if (!usage.totalTokens) usage.totalTokens = usage.promptTokens + usage.completionTokens;
      return {
        content,
        reasoning: fallbackReasoning || reasoning,
        toolCalls: calls,
        finishReason: choice.finish_reason || (calls.length ? "tool_calls" : "stop"),
        usage,
        outputTokensEstimated: !((json.usage?.completion_tokens ?? json.usage?.output_tokens) > 0),
        ...reasoningResult(request),
      };
    }
  }

  return finish();
}

export function textUserContent(text) {
  return text;
}

export function multimodalUserContent(text, imageOrImages, { detail } = {}) {
  const parts = [{ type: "text", text }];
  const images = Array.isArray(imageOrImages) ? imageOrImages : (imageOrImages ? [imageOrImages] : []);
  for (const item of images) {
    const dataUrl = typeof item === "string" ? item : item?.dataUrl;
    if (!dataUrl) continue;
    const itemDetail = item && typeof item === "object" ? item.detail : undefined;
    const resolvedDetail = itemDetail ?? detail;
    const image_url = { url: dataUrl };
    if (resolvedDetail) image_url.detail = resolvedDetail;
    parts.push({ type: "image_url", image_url });
  }
  return parts;
}
