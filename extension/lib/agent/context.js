/**
 * Pack messages for the model: repair tool-call sequences, compress old bulk.
 * Canonical history in the loop stays full; only the API payload is compacted.
 */

import { extractCapsule } from "./trust/capsule.js";

export const CHAR_BUDGET = 48000;
export const KEEP_TAIL = 8;
export const RUN_STALE_MS = 24 * 3600 * 1000;

const SUMMARY_INTENT = /总结|摘要|概括|归纳|提炼|主要内容|核心观点|(?:讲|说|写)(?:了|的)?什么|\b(?:summari[sz]e|summary|tl;dr|key takeaways|what(?:'s| is) .+ about)\b/i;
const CURRENT_DOCUMENT = /本文|本页|这页|(?:这[个篇份一]*|当前的?|本)\s*(?:网页|文章|页面|文档|论文|标签页|PDF)|\b(?:this|the|current) (?:current )?(?:web\s?page|page|article|document|(?:research )?paper|PDF|tab)\b/i;
const SUMMARY_SHORTCUT = /^(?:请)?(?:总结|概括)(?:一下)?(?:文章|文档|网页|页面)[。！!]?$/;
const BROADER_TASK = /新开|另开|新建|对比|比较|调研|查找|联网|另一|另外|其他|其它|[多两几]篇|\b(?:compare|comparison|other|another|look up|research (?!paper\b))\b/i;

function linkedDocument(value) {
  try {
    const url = new URL(value);
    // A heading shares its document. A hash-based route can identify a different article.
    if (!/^#[!/]/.test(url.hash)) url.hash = "";
    return url.href;
  } catch {
    return "";
  }
}

/** Pass only the user's authored request, before attaching page contents or history. */
export function isCurrentPageSummary(text, pageUrl = "") {
  if (typeof text !== "string" || !SUMMARY_INTENT.test(text)) return false;
  let request = text.trim();
  for (const link of extractCapsule(request).urls) {
    if (linkedDocument(link) !== linkedDocument(pageUrl)) return false;
    request = request.replaceAll(link, "this page");
  }
  // These phrases describe which tab to read, without asking to navigate.
  request = request.replace(/当前(?:已经?|正)?打开的/g, "当前").replace(/\bcurrently open\b/gi, "current")
    .replace(/\bwrite(?= (?:a |the )?(?:short |brief |concise )?summary\b)/gi, "give")
    .replace(/(?:不要|无需|不用)(?:另开|新开|打开新)的?(?:标签页?|窗口)/g, "");
  const instruction = request.split(/[：:\n]/u, 1)[0].trim();
  if (!SUMMARY_INTENT.test(instruction)) return false;
  if (!CURRENT_DOCUMENT.test(instruction) && !SUMMARY_SHORTCUT.test(instruction)) return false;
  return !BROADER_TASK.test(request) && extractCapsule(request).actions.length === 0;
}

const BLOCKED_VISUAL_KEYS = new Set([
  "dataurl",
  "data_url",
  "base64",
  "blob",
  "thumb64",
  "thumb",
  "imagedata",
  "bytesbase64",
  "screenshotbase64",
  "buffer",
  "binary",
]);
const SHORT_REF_MAX = 256;
const VF_ID_RE = /^vf_[A-Za-z0-9_-]+/;

function isBinaryLike(value) {
  if (!value || typeof value !== "object") return false;
  if (typeof ArrayBuffer !== "undefined" && (value instanceof ArrayBuffer || ArrayBuffer.isView(value))) return true;
  if (typeof Blob !== "undefined" && value instanceof Blob) return true;
  return false;
}

function looksLikeDataUrl(value) {
  return typeof value === "string" && /^\s*data:/i.test(value);
}

function isHttpUrl(value) {
  return typeof value === "string" && /^https?:\/\//i.test(value.trim());
}

function isShortRef(value) {
  return typeof value === "string" && value.length > 0 && value.length <= SHORT_REF_MAX && !looksLikeDataUrl(value);
}

function vfIdFrom(value) {
  if (typeof value !== "string") return "";
  const m = VF_ID_RE.exec(value.trim());
  return m ? m[0] : "";
}

function isUrlKey(key) {
  return /url$/i.test(key) || key === "src" || key === "href";
}

function isLikelyBase64Blob(value) {
  if (typeof value !== "string" || value.length < 256) return false;
  const compact = value.replace(/\s+/g, "");
  return compact.length >= 256 && /^[A-Za-z0-9+/]+=*$/.test(compact);
}

function sanitizeVisualValue(value, seen = new WeakSet(), depth = 0) {
  if (value == null) return value;
  if (typeof value === "number" || typeof value === "boolean") return value;
  if (typeof value === "string") {
    if (looksLikeDataUrl(value) || isLikelyBase64Blob(value)) return undefined;
    return value;
  }
  if (typeof value !== "object") return undefined;
  if (isBinaryLike(value)) return undefined;
  if (seen.has(value) || depth > 6) return undefined;
  seen.add(value);
  if (Array.isArray(value)) {
    return value
      .map((item) => sanitizeVisualValue(item, seen, depth + 1))
      .filter((item) => item !== undefined);
  }
  const out = {};
  for (const [key, raw] of Object.entries(value)) {
    if (BLOCKED_VISUAL_KEYS.has(String(key).toLowerCase())) continue;
    if (key === "bytes") {
      if (typeof raw === "number" && Number.isFinite(raw)) out.bytes = raw;
      continue;
    }
    if (isUrlKey(key)) {
      if (isHttpUrl(raw)) out[key] = raw;
      continue;
    }
    if (key === "text" && typeof raw === "string") {
      out.text = looksLikeDataUrl(raw) ? "" : raw;
      continue;
    }
    const next = sanitizeVisualValue(raw, seen, depth + 1);
    if (next !== undefined) out[key] = next;
  }
  return out;
}

function sanitizeVisualList(list) {
  if (!Array.isArray(list)) return [];
  return list
    .map((item) => sanitizeVisualValue(item))
    .filter((item) => item !== undefined);
}

function attachVisualMeta(out, raw) {
  if (!out || !raw) return out;
  if (Array.isArray(raw.visualFrames)) out.visualFrames = sanitizeVisualList(raw.visualFrames);
  if (Array.isArray(raw.parts)) out.parts = sanitizeVisualList(raw.parts);
  if (Array.isArray(raw.visualFrameIds)) {
    out.visualFrameIds = raw.visualFrameIds.filter((id) => isShortRef(id));
  } else if (isShortRef(raw.visualFrameIds)) {
    out.visualFrameIds = raw.visualFrameIds;
  }
  if (isShortRef(raw.assetId)) out.assetId = raw.assetId;
  if (isShortRef(raw.frameId)) out.frameId = raw.frameId;
  return out;
}

function screenshotStubFromPart(part) {
  if (!part || typeof part !== "object") return "";
  const id = vfIdFrom(part.assetId) || vfIdFrom(part.frameId);
  if (part.type === "image" || id) return id ? `【截图 ${id}】` : (part.type === "image" ? "【截图】" : "");
  return "";
}

function firstVisualId(raw) {
  if (!raw || typeof raw !== "object") return "";
  const direct = vfIdFrom(raw.assetId) || vfIdFrom(raw.frameId);
  if (direct) return direct;
  if (Array.isArray(raw.visualFrameIds)) {
    for (const id of raw.visualFrameIds) {
      const found = vfIdFrom(id);
      if (found) return found;
    }
  }
  const lists = [raw.visualFrames, raw.parts, Array.isArray(raw.content) ? raw.content : null];
  for (const list of lists) {
    if (!Array.isArray(list)) continue;
    for (const item of list) {
      if (typeof item === "string") {
        const found = vfIdFrom(item);
        if (found) return found;
        continue;
      }
      if (!item || typeof item !== "object") continue;
      const found = vfIdFrom(item.assetId) || vfIdFrom(item.frameId) || vfIdFrom(item.id);
      if (found) return found;
    }
  }
  return "";
}

function hasVisualKeepSignal(raw) {
  if (!raw || typeof raw !== "object") return false;
  if (Array.isArray(raw.visualFrames) && raw.visualFrames.length) return true;
  if (vfIdFrom(raw.assetId) || vfIdFrom(raw.frameId)) return true;
  if (Array.isArray(raw.visualFrameIds) && raw.visualFrameIds.some((id) => vfIdFrom(id))) return true;
  const lists = [raw.parts, Array.isArray(raw.content) ? raw.content : null];
  for (const list of lists) {
    if (!Array.isArray(list)) continue;
    for (const part of list) {
      if (!part || typeof part !== "object") {
        if (vfIdFrom(part)) return true;
        continue;
      }
      if (part.type === "image" || part.type === "image_url") return true;
      if (vfIdFrom(part.assetId) || vfIdFrom(part.frameId) || vfIdFrom(part.id)) return true;
    }
  }
  return false;
}

function visualMessageStub(raw) {
  if (!hasVisualKeepSignal(raw)) return "";
  const id = firstVisualId(raw);
  return id ? `【截图 ${id}】` : "【截图】";
}

export function stringifyContent(content) {
  if (content == null) return "";
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content
      .map((part) => {
        if (typeof part === "string") return part;
        if (part?.type === "text") return part.text || "";
        if (part?.type === "image_url") return "【截图】";
        const stub = screenshotStubFromPart(part);
        if (stub) return stub;
        return "";
      })
      .join("");
  }
  return String(content);
}

export function messageChars(messages) {
  let n = 0;
  for (const m of messages || []) {
    n += stringifyContent(m.content).length;
    if (m.role === "assistant" && m.tool_calls) {
      for (const call of m.tool_calls) {
        n += (call.id || "").length + (call.function?.name || "").length + (call.function?.arguments || "").length;
      }
    }
    if (m.role === "tool") n += (m.tool_call_id || "").length;
  }
  return n;
}

export function cloneMessage(m) {
  if (!m) return m;
  const out = { role: m.role, content: m.content };
  if (m.tool_call_id) out.tool_call_id = m.tool_call_id;
  if (Array.isArray(m.tool_calls)) {
    out.tool_calls = m.tool_calls.map((c) => ({
      id: c.id,
      type: c.type || "function",
      function: {
        name: c.function?.name || c.name || "",
        arguments: c.function?.arguments || c.arguments || "{}",
      },
    }));
  }
  return attachVisualMeta(out, m);
}

export function cloneHistory(list) {
  return (list || []).map(cloneMessage);
}

function normalizeToolCalls(raw) {
  if (!Array.isArray(raw) || !raw.length) return [];
  return raw
    .map((c, i) => {
      const name = c?.function?.name || c?.name || "";
      if (!name) return null;
      return {
        id: String(c.id || `call_repair_${i}`),
        type: "function",
        function: {
          name,
          arguments: String(c.function?.arguments || c.arguments || "{}"),
        },
      };
    })
    .filter(Boolean);
}

/**
 * Make a history legal for chat/completions tool calling.
 * pending: tool_calls still missing a tool result (resume should execute these).
 */
export function repairMessages(messages, { completePending = false } = {}) {
  const out = [];
  const pending = new Map();
  let seq = 0;

  const flushPending = (reason) => {
    for (const [id, info] of pending) {
      out.push({
        role: "tool",
        tool_call_id: id,
        content: `【已修补】工具 ${info.name || id} 没有返回结果（${reason}）。`,
      });
    }
    pending.clear();
  };

  for (const raw of messages || []) {
    const role = raw?.role;
    if (role === "system") continue;

    if (role === "user") {
      if (completePending) flushPending("被新的用户消息打断");
      else if (pending.size) flushPending("被新的用户消息打断");
      let content = stringifyContent(raw.content);
      if (!content.trim()) {
        const stub = visualMessageStub(raw);
        if (!stub) continue;
        content = stub;
      }
      out.push(attachVisualMeta({ role: "user", content }, raw));
      continue;
    }

    if (role === "assistant") {
      if (pending.size) flushPending("被下一条助手消息打断");
      const calls = normalizeToolCalls(raw.tool_calls);
      let content = stringifyContent(raw.content);
      if (!calls.length && !content.trim()) {
        const stub = visualMessageStub(raw);
        if (!stub) continue;
        content = stub;
      }
      const msg = { role: "assistant", content };
      if (calls.length) {
        msg.tool_calls = calls.map((c) => {
          seq += 1;
          const id = c.id || `call_repair_${seq}`;
          return { ...c, id };
        });
        for (const c of msg.tool_calls) {
          pending.set(c.id, {
            name: c.function.name,
            arguments: c.function.arguments || "{}",
          });
        }
      }
      out.push(attachVisualMeta(msg, raw));
      continue;
    }

    if (role === "tool") {
      const id = String(raw.tool_call_id || raw.id || "");
      if (!id || !pending.has(id)) continue;
      pending.delete(id);
      out.push(attachVisualMeta({
        role: "tool",
        tool_call_id: id,
        content: stringifyContent(raw.content),
      }, raw));
    }
  }

  if (completePending && pending.size) flushPending("回合中断");

  return {
    messages: out,
    pending: [...pending.entries()].map(([id, info]) => ({ id, ...info })),
  };
}

function shrinkText(text, keep) {
  const s = String(text || "");
  if (s.length <= keep) return s;
  return `【已压缩 ${s.length}→${keep} 字】\n${s.slice(0, keep)}\n…`;
}

function stripUntrustedTags(text) {
  return String(text || "")
    .replace(/<\/?untrusted_page(?:\s[^>]*)?>/gi, "")
    .trim();
}

function extractFirstConciseLine(text, maxLen = 140) {
  if (typeof text !== "string" || !text.trim()) return "";
  const cleaned = text
    .replace(/^<untrusted_page(?:\s[^>]*)?>\s*/i, "")
    .replace(/\s*<\/untrusted_page>(?:\s*[….]+)?\s*$/i, "")
    .trim();
  if (!cleaned) return "";
  const lines = cleaned
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
  if (!lines.length) return "";
  let chosen = lines[0];
  if (chosen.includes("已归档为分页本地文档")) {
    const handleLine = lines.find((line) => line.includes("文档句柄") || /art_[a-zA-Z0-9_-]+/.test(line));
    const previewIdx = lines.findIndex((line) => /^前瞻预览\s*[：:]/.test(line));
    let previewFirst = "";
    if (previewIdx >= 0) {
      for (let i = previewIdx + 1; i < lines.length; i += 1) {
        const candidate = stripUntrustedTags(lines[i]);
        if (candidate && candidate !== "…") {
          previewFirst = candidate;
          break;
        }
      }
    }
    const combined = [handleLine, previewFirst].filter(Boolean).join(" | ");
    if (combined) chosen = combined;
  }
  const normalized = stripUntrustedTags(chosen).replace(/\s+/g, " ").trim();
  if (!normalized) return "";
  if (normalized.length <= maxLen) return normalized;
  return `${normalized.slice(0, maxLen - 1).trimEnd()}…`;
}

export function formatToolResultStub(name = "tool", ref = null, originalContent = "") {
  const resolvedRef = ref || extractHandle(originalContent);
  const base = `[previous: used ${name} — output dropped from context]`;
  const withRef = resolvedRef ? `${base} ref=${resolvedRef}` : base;
  const firstLine = extractFirstConciseLine(originalContent, 140);
  if (firstLine) return `${withRef} | ${firstLine}`;
  return withRef;
}

export function extractHandle(text) {
  if (typeof text !== "string") return null;
  const m = /`?(art_[a-zA-Z0-9_-]+)`?/.exec(text);
  return m ? m[1] : null;
}

function findToolCallName(messages, toolCallId) {
  if (!toolCallId) return "tool";
  for (const m of messages) {
    if (m.role === "assistant" && Array.isArray(m.tool_calls)) {
      const call = m.tool_calls.find((c) => c.id === toolCallId);
      if (call?.function?.name) return call.function.name;
    }
  }
  return "tool";
}

/**
 * Micro-compaction: tool results that have already been acted on by a subsequent assistant
 * are collapsed into lightweight stubs. The model view shrinks while keeping references intact.
 */
export function microCompactMessages(messages, { keepRecent = 2 } = {}) {
  const msgs = cloneHistory(messages);
  const toolIndices = [];
  msgs.forEach((m, idx) => {
    if (m.role === "tool") toolIndices.push(idx);
  });

  if (!toolIndices.length) return msgs;

  const keepFrom = Math.max(0, toolIndices.length - keepRecent);

  toolIndices.forEach((msgIdx, rank) => {
    // If it's within the most recent N tool results, keep it verbatim
    if (rank >= keepFrom) return;

    // Check if an assistant message exists AFTER this tool result (consumed)
    const hasSubsequentAssistant = msgs.slice(msgIdx + 1).some((m) => m.role === "assistant");
    if (!hasSubsequentAssistant) return;

    const m = msgs[msgIdx];
    const content = stringifyContent(m.content);
    // Don't compact already stubbed outputs
    if (content.includes("output dropped from context")) return;

    const name = findToolCallName(msgs, m.tool_call_id);
    const ref = extractHandle(content);
    m.content = formatToolResultStub(name, ref, content);
  });

  return msgs;
}

/**
 * Safe Session Cut: when session is over budget and has many turns (>= 14),
 * preserve the initial User intent (first user message) and the active tail window,
 * safely pruning intermediate closed turns without orphaning tool calls.
 */
export function safeSessionCut(messages, budget = CHAR_BUDGET, keepTail = KEEP_TAIL) {
  if (messages.length < 14) return messages;
  if (messageChars(messages) <= budget) return messages;

  const msgs = cloneHistory(messages);
  const firstUserIdx = msgs.findIndex((m) => m.role === "user");
  if (firstUserIdx === -1 || msgs.length <= keepTail + 2) return msgs;

  // Search backwards from the target cut point for a clean turn boundary (role === "user")
  let cutEnd = Math.max(firstUserIdx + 1, msgs.length - keepTail);
  while (cutEnd < msgs.length && msgs[cutEnd].role === "tool") {
    cutEnd += 1;
  }

  // Find where the wave before cutEnd starts
  while (cutEnd > firstUserIdx + 1 && msgs[cutEnd]?.role !== "user") {
    cutEnd -= 1;
  }

  if (cutEnd <= firstUserIdx + 1) return msgs;

  const head = msgs.slice(0, firstUserIdx + 1);
  const tail = msgs.slice(cutEnd);

  // Validate tool wave invariant in tail: if tail starts with orphaned tools, drop them
  const validTail = [];
  const pendingCalls = new Set();
  for (const m of tail) {
    if (m.role === "assistant" && Array.isArray(m.tool_calls)) {
      m.tool_calls.forEach((c) => pendingCalls.add(c.id));
      validTail.push(m);
    } else if (m.role === "tool") {
      if (pendingCalls.has(m.tool_call_id)) {
        pendingCalls.delete(m.tool_call_id);
        validTail.push(m);
      }
    } else {
      validTail.push(m);
    }
  }

  const prunedCount = cutEnd - (firstUserIdx + 1);
  const bridge = [
    {
      role: "user",
      content: `【系统提示：为优化上下文窗口，中间早前轮次已归档截断（共裁剪 ${prunedCount} 条记录），已保留初始目标与最近活跃窗口。可随时使用 search_tool_artifact 查阅早期文档】`,
    },
    {
      role: "assistant",
      content: "已获悉历史背景与初始目标，继续执行当前操作。",
    },
  ];

  return [...head, ...bridge, ...validTail];
}

/**
 * Multi-stage context compacting:
 * 1. Micro-compact / shrink older tool results outside keepTail
 * 2. Second-tier tool shrinking for multiple historical tools
 * 3. Safe Session Cut (preserving initial user goal and clean tail wave on long sessions)
 * 4. Fallback: Shrink remaining oversized text
 */
export function compressMessages(messages, budget = CHAR_BUDGET, keepTail = KEEP_TAIL) {
  let msgs = cloneHistory(messages);
  const before = messageChars(msgs);
  if (before <= budget) return { messages: msgs, compressed: false, before, after: before };

  // Stage 1: Shrink older tool results and long texts outside keepTail
  const cut = Math.max(0, msgs.length - keepTail);
  for (let i = 0; i < cut; i += 1) {
    const m = msgs[i];
    if (m.role === "tool") {
      const content = stringifyContent(m.content);
      if (content.includes("output dropped from context")) continue;
      if (content.length > 480) {
        const ref = extractHandle(content);
        const name = findToolCallName(msgs, m.tool_call_id);
        if (ref) {
          m.content = formatToolResultStub(name, ref, content);
        } else {
          m.content = shrinkText(content, 480);
        }
      }
    } else if ((m.role === "user" || m.role === "assistant") && stringifyContent(m.content).length > 1600) {
      m.content = shrinkText(stringifyContent(m.content), 1200);
    }
  }

  let after = messageChars(msgs);
  if (after <= budget) return { messages: msgs, compressed: true, before, after };

  // Stage 2: Shrink older tool results further if multiple tool results exist
  let keptTools = 0;
  for (let i = msgs.length - 1; i >= 0; i -= 1) {
    if (msgs[i].role !== "tool") continue;
    keptTools += 1;
    const content = stringifyContent(msgs[i].content);
    if (content.includes("output dropped from context")) continue;
    if (keptTools > 2 && content.length > 240) {
      const ref = extractHandle(content);
      const name = findToolCallName(msgs, msgs[i].tool_call_id);
      if (ref) {
        msgs[i].content = formatToolResultStub(name, ref, content);
      } else {
        msgs[i].content = shrinkText(content, 240);
      }
    }
  }

  after = messageChars(msgs);
  if (after <= budget) return { messages: msgs, compressed: true, before, after };

  // Stage 3: For long conversations (>= 14 messages), perform Safe Session Cut
  if (msgs.length >= 14) {
    const sliced = safeSessionCut(msgs, budget, keepTail);
    const slicedChars = messageChars(sliced);
    if (slicedChars < after) {
      msgs = sliced;
      after = slicedChars;
      if (after <= budget) return { messages: msgs, compressed: true, before, after };
    }
  }

  // Stage 4: Remaining oversized text shrink
  for (const m of msgs) {
    if (m.role === "user" && stringifyContent(m.content).length > 8000) {
      m.content = shrinkText(stringifyContent(m.content), 6000);
    } else if (m.role === "assistant" && stringifyContent(m.content).length > 8000) {
      m.content = shrinkText(stringifyContent(m.content), 6000);
    }
  }

  after = messageChars(msgs);
  return { messages: msgs, compressed: after < before, before, after };
}

export function packForModel(history, { budget = CHAR_BUDGET, sessionId = "default" } = {}) {
  const repaired = repairMessages(history, { completePending: true }).messages;
  const compact = compressMessages(repaired, budget);
  return compact;
}

export function isResumableRun(run, now = Date.now()) {
  if (!run || run.status !== "running") return false;
  if (run.startedAt && now - Number(run.startedAt) > RUN_STALE_MS) return false;
  const hist = run.history || [];
  if (!hist.some((m) => m.role === "user")) return false;
  const { messages, pending } = repairMessages(hist, { completePending: false });
  if (pending.length) return true;
  const last = messages[messages.length - 1];
  if (!last) return false;
  if (last.role === "tool" || last.role === "user") return true;
  if (last.role === "assistant" && last.tool_calls?.length) return true;
  return false;
}
