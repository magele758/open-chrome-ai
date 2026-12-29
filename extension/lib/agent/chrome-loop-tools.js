/**
 * Execute PageLens chrome tools inside @ppeng/agent-loop, keeping distill policies.
 */

import { interceptToolOutput } from "./tool-guardian.js";
import {
  assessToolCall,
  buildRedundancyBlockMessage,
  createToolRepeatLedger,
  didLastOutcomeChange,
  isTransientOrFailedToolOutput,
  noteArtifactArchived,
  normalizeToolCall,
  recordToolOutcome,
  safeJsonStringify,
  seedToolRepeatLedger,
} from "./tool-repeat-guard.js";
import {
  ARCHIVE_SEARCH_STREAK,
  BLOCKED_REPEAT_FORCE_LIMIT,
  BLOCKED_SHELL_STREAK,
  CONSECUTIVE_BLOCKED_TURNS_LIMIT,
  DIR_BROWSE_LIMIT,
  EMPTY_LOOKUP_STREAK,
  HISTORY_LOOKUP_LIMIT,
  HISTORY_LOOKUP_TOOLS,
  MUTATING_TOOLS,
  PAGINATION_CLICK_TOOLS,
  PAGINATION_REPEAT_LIMIT,
  PAGINATION_SCROLL_TOOLS,
  PROGRESS_READ_TOOLS,
  REPEAT_LOOKUP_TOOL_LIMIT,
  REPEAT_TOOL_LIMIT,
  SAME_LOOKUP_TOOL_ROUNDS,
  SEARCH_SHELL_LIMIT,
  SIMILAR_SEARCH_LIMIT,
  WEB_SEARCH_LIMIT,
  canonicalToolSignature,
  countCodeSearchRuns,
  countDirectoryBrowseRuns,
  countSimilarSearchRuns,
  isCodeSearchCommand,
  isDirectoryBrowseCommand,
  isHistoryLookupTool,
  isLookupTool,
  isPaginationProgressCall,
  isShellCommandWhitelisted,
  paginationArgValue,
  shellPolicyBlock,
} from "./shell-policy.js";
import { debugLog } from "../debug-log.js";
import { PAGE_CONTENT_TOOLS, wrapUntrusted } from "../untrusted.js";
import { foldedToChromeHistory } from "./chrome-loop-codec.js";
import { toolCategory } from "./trust/tool-classes.js";
import { extractToolResultDigest, untrustedSource } from "./view-compactor.js";
import { saveVisualFrame } from "./visual-frame-store.js";

const TOOL_RESULT_CHARS = 12000;
const DIGEST_SUMMARY_CHARS = 360;
const DIGEST_LEDGER_CAP = 24;
const URL_RE = /https?:\/\/[^\s"'<>\\]+/g;
const HANDLE_RE = /`?(art_[a-zA-Z0-9_-]+)`?/;
const SAFETY_BRAKE_JSON_TOOLS = new Set(["input_batch", "jev_run_task"]);
const SAFETY_BRAKE_SKIP = "[skipped_due_to_safety_brake] Tool skipped after a safety brake in this wave.";

function listHostTools(host) {
  return Array.isArray(host.tools) ? host.tools : [];
}

function listAllTools(host) {
  return host.allTools || listHostTools(host);
}

function findTool(host, name) {
  return listHostTools(host).find((t) => t.name === name) || listAllTools(host).find((t) => t.name === name);
}

function hasSafetyBrake(tool, output) {
  if (tool.isExternal || PAGE_CONTENT_TOOLS.has(tool.name) || untrustedSource("", tool, tool.name)) return false;
  let result = output;
  if (typeof result === "string") {
    // Only parse the result envelope of trusted producers. Page text can also be JSON.
    if (tool.trusted !== true && !SAFETY_BRAKE_JSON_TOOLS.has(tool.name)) return false;
    if (!result.trimStart().startsWith("{")) return false;
    try {
      result = JSON.parse(result);
    } catch {
      return false;
    }
  }
  if (!result || typeof result !== "object" || Array.isArray(result)) return false;
  if (untrustedSource("", result, tool.name)) return false;
  return (Object.hasOwn(result, "safetyBrake") && result.safetyBrake === true)
    || (Object.hasOwn(result, "stopReason") && result.stopReason === "safety_brake");
}

function mayRunAfterSafetyBrake(tool, args) {
  const { name } = tool;
  if (tool.mutating === true || MUTATING_TOOLS.has(name) || name === "seek_video" || name === "highlight_quote") return false;
  if (name === "chrome_call") {
    // The Chrome bridge exposes both reads and writes; allow only known read verbs.
    return /\.(?:get(?:[A-Z]\w*)?|query|search|detectLanguage)$/.test(safeArgText(args.method).trim());
  }
  const category = toolCategory(name, args);
  if (category) return category === "read";
  const spec = normalizeToolCall(name, args);
  return !spec.isStatefulAction && (spec.isReadOnly || tool.readOnly === true);
}

function safeArgText(value) {
  if (value == null) return "";
  if (typeof value === "string") return value;
  if (typeof value === "number" || typeof value === "boolean" || typeof value === "bigint") return String(value);
  if (typeof value === "object") return safeJsonStringify(value);
  return "";
}

function safeText(value) {
  if (value == null) return "";
  if (typeof value === "string") return value;
  try {
    return String(value);
  } catch {
    return safeJsonStringify(value);
  }
}

function emitToolsDone(onEvent, payload) {
  const text = safeText(payload.content);
  onEvent({
    type: "tools_done",
    name: payload.name,
    ok: payload.ok,
    args: payload.args || {},
    content: text.slice(0, 4000),
    durationMs: payload.durationMs || 0,
    archived: /已归档为分页本地文档/.test(text),
  });
}

export function createChromeToolGate() {
  return {
    forceAnswer: false,
    blockedShell: 0,
    archivedSearch: 0,
    blockedRepeatTotal: 0,
    consecutiveBlockedTurns: 0,
    blockedLookup: 0,
    historyLookupCalls: 0,
    webSearchCalls: 0,
    sameLookupToolName: "",
    sameLookupToolRounds: 0,
    emptyLookup: 0,
    turnHistoryLookupCalls: 0,
    turnHistoryNonEmpty: 0,
    turnFreshUrls: 0,
    forceAnswerReason: "",
    resultDigest: new Map(),
    triedQueriesByTool: new Map(),
    digestLedger: [],
    seenUrls: new Set(),
    readSinceLastWebSearch: true,
    lastPaginationArgByTool: new Map(),
    turnHadPaginationProgress: false,
    lastTurnOutcomeChanged: null,
    lastTurnActionStuck: false,
    repeatLedger: createToolRepeatLedger(),
    repeatLedgerSeeded: false,
  };
}

export function ensureRepeatLedger(gate, history) {
  if (!gate) {
    return seedToolRepeatLedger(createToolRepeatLedger(), history, {
      isReadOnlyShell: isShellCommandWhitelisted,
    });
  }
  if (!gate.repeatLedger) {
    gate.repeatLedger = createToolRepeatLedger();
    gate.repeatLedgerSeeded = false;
  }
  if (!gate.repeatLedgerSeeded) {
    seedToolRepeatLedger(gate.repeatLedger, history, {
      isReadOnlyShell: isShellCommandWhitelisted,
    });
    gate.repeatLedgerSeeded = true;
  }
  return gate.repeatLedger;
}

export function assessChromeToolRepeat(gate, { name, rawArgs, history, repeatLimit = REPEAT_TOOL_LIMIT } = {}) {
  const ledger = ensureRepeatLedger(gate, history);
  const assessment = assessToolCall(ledger, {
    name,
    rawArgs,
    isReadOnlyShell: isShellCommandWhitelisted,
    repeatLimit,
    lookupRepeatLimit: REPEAT_LOOKUP_TOOL_LIMIT,
    blindPaginationCap: PAGINATION_REPEAT_LIMIT,
  });
  const covered = assessment.coveredBy;
  if (covered) {
    const cachedSummary = gate?.resultDigest?.get(covered.canonicalSig)?.summary;
    if (untrustedSource(cachedSummary)) {
      assessment.coveredBy = { ...covered, summary: cachedSummary };
    } else if (untrustedSource(covered.summary)) {
      assessment.coveredBy = {
        ...covered,
        summary: extractToolResultDigest(covered.name, covered.args, covered.summary, DIGEST_SUMMARY_CHARS),
      };
    }
  }
  if (untrustedSource(assessment.error)) {
    assessment.error = extractToolResultDigest(name, rawArgs, assessment.error, DIGEST_SUMMARY_CHARS);
  }
  return assessment;
}

function clip(text, max) {
  const s = safeText(text).replace(/\s+/g, " ").trim();
  if (s.length <= max) return s;
  return `${s.slice(0, Math.max(0, max - 1))}…`;
}

export function extractToolDigest(content, { name, args } = {}) {
  const text = safeText(content?.content ?? content?.text ?? content);
  const handleMatch = HANDLE_RE.exec(text);
  const urls = [];
  const seen = new Set();
  for (const raw of text.match(URL_RE) || []) {
    const url = raw.replace(/[),.;]+$/, "");
    if (!url || seen.has(url)) continue;
    seen.add(url);
    urls.push(url);
    if (urls.length >= 8) break;
  }
  return {
    summary: untrustedSource(text, content, name)
      ? extractToolResultDigest(name, args, content, DIGEST_SUMMARY_CHARS)
      : clip(text, DIGEST_SUMMARY_CHARS),
    handle: handleMatch ? handleMatch[1] : "",
    urls,
  };
}

function argsPreview(args) {
  try {
    return clip(safeJsonStringify(args ?? {}).replaceAll("<", "&lt;"), 160);
  } catch {
    return "";
  }
}

function queryOf(args) {
  if (!args || typeof args !== "object") return "";
  const q = args.query ?? args.text ?? args.q;
  return safeArgText(q).trim();
}

function rememberTriedQuery(gate, name, args) {
  const q = queryOf(args);
  if (!gate || !q) return;
  if (!(gate.triedQueriesByTool instanceof Map)) gate.triedQueriesByTool = new Map();
  let set = gate.triedQueriesByTool.get(name);
  if (!(set instanceof Set)) {
    set = new Set();
    gate.triedQueriesByTool.set(name, set);
  }
  set.add(q);
}

function recordDigest(gate, { name, sig, args, content }) {
  const digest = extractToolDigest(content, { name, args });
  if (!gate) return digest;
  const entry = {
    tool: name,
    argsPreview: argsPreview(args),
    summary: digest.summary,
    handle: digest.handle,
  };
  if (!(gate.resultDigest instanceof Map)) gate.resultDigest = new Map();
  gate.resultDigest.set(sig, entry);
  if (!Array.isArray(gate.digestLedger)) gate.digestLedger = [];
  const idx = gate.digestLedger.findIndex((row) => row.sig === sig);
  const ledgerRow = { sig, ...entry };
  if (idx >= 0) gate.digestLedger[idx] = ledgerRow;
  else {
    gate.digestLedger.push(ledgerRow);
    if (gate.digestLedger.length > DIGEST_LEDGER_CAP) gate.digestLedger.shift();
  }
  return digest;
}

export function formatGateDigestLedger(gate, maxChars = 2400) {
  const rows = Array.isArray(gate?.digestLedger) ? gate.digestLedger : [];
  const heading = "已取得的工具摘要（请基于这些证据作答，不要再重复同一检索）：";
  if (!rows.length || maxChars < heading.length) return "";
  let ledger = heading;
  for (const [i, row] of rows.entries()) {
    const handle = row.handle ? ` Handle=${row.handle}` : "";
    const line = `\n${i + 1}. ${row.tool} ${row.argsPreview || ""} — ${row.summary || "（无摘要）"}${handle}`;
    if (ledger.length + line.length > maxChars) break;
    ledger += line;
  }
  return ledger;
}

function triedQueryList(gate, name, limit = 10) {
  const set = gate?.triedQueriesByTool instanceof Map ? gate.triedQueriesByTool.get(name) : null;
  if (!(set instanceof Set) || !set.size) return [];
  return [...set].slice(0, limit);
}

function digestReminder(gate, sig, name) {
  const cached = gate?.resultDigest instanceof Map ? gate.resultDigest.get(sig) : null;
  const tried = triedQueryList(gate, name);
  const parts = [];
  if (cached?.summary) parts.push(`上次结果摘要：${cached.summary}`);
  if (cached?.handle) {
    parts.push(`完整结果 Handle=${cached.handle}。可用 search_tool_artifact / read_tool_page 阅读，不要再跑同一参数。`);
  }
  if (tried.length) parts.push(`已尝试查询：${tried.join("、")}`);
  return parts.join(" ");
}

function nextLookupAction(name) {
  if (name === "search_history") {
    return "下一步：用 search_tool_artifact 阅读已有归档，或扩大 days / 改用 search_bookmarks；若证据已够请直接作答。";
  }
  if (name === "search_bookmarks") {
    return "下一步：改用 search_history、search_tool_artifact，或直接根据已有摘要作答。";
  }
  if (name === "web_search") {
    return "下一步：用 extract_page 阅读已打开的搜索结果页，或直接根据已有摘要作答。";
  }
  return "下一步：基于已有结果作答，或改用阅读类工具查看归档。";
}

export function buildRepeatBlockMessage(gate, { name, sig, prior, args }) {
  const reminder = digestReminder(gate, sig, name);
  const query = queryOf(args);
  const queryBit = query ? ` query=${safeJsonStringify(query)}` : "";
  return [
    `已拦截重复工具调用：${name}${queryBit} 同样参数已执行 ${prior} 次。`,
    reminder,
    nextLookupAction(name),
    "请基于已有结果作答，不要再打开目录或重复同一条命令。",
  ].filter(Boolean).join(" ");
}

function markForceAnswer(gate, reason) {
  if (!gate) return;
  gate.forceAnswer = true;
  if (!gate.forceAnswerReason) gate.forceAnswerReason = reason;
}

export function noteDuplicateBlock(gate, name, _decision = "") {
  if (!gate) return;
  gate.blockedRepeatTotal = (gate.blockedRepeatTotal || 0) + 1;
  if (isLookupTool(name)) gate.blockedLookup = (gate.blockedLookup || 0) + 1;
  const lookupTrip = (gate.blockedLookup || 0) >= BLOCKED_REPEAT_FORCE_LIMIT;
  const repeatTrip = (gate.blockedRepeatTotal || 0) >= BLOCKED_REPEAT_FORCE_LIMIT;
  if (lookupTrip || repeatTrip) markForceAnswer(gate, "repeat_tool_limit");
}

export function checkLookupBudget(gate, name, sig) {
  if (!gate || !isLookupTool(name)) return "";
  if (isHistoryLookupTool(name) && (gate.historyLookupCalls || 0) >= HISTORY_LOOKUP_LIMIT) {
    markForceAnswer(gate, "history_lookup_limit");
    return `已达到单阶段历史/书签检索上限（${gate.historyLookupCalls} 次，期间未打开或阅读具体页面）。${digestReminder(gate, sig, name)} 请先用 extract_page/open_tab 查看候选结果，或直接基于已有线索作答。`.replace(/\s+/g, " ").trim();
  }
  if (name === "web_search" && (gate.webSearchCalls || 0) >= WEB_SEARCH_LIMIT && !gate.readSinceLastWebSearch) {
    markForceAnswer(gate, "web_search_limit");
    return `已拦截：连续网页搜索已 ${gate.webSearchCalls} 次且未阅读结果页。${digestReminder(gate, sig, name)} 请 extract_page 阅读或直接作答。`.replace(/\s+/g, " ").trim();
  }
  return "";
}

function isProgressTool(name) {
  return PROGRESS_READ_TOOLS.has(name) || MUTATING_TOOLS.has(name) || name === "open_tab" || name === "navigate_tab";
}

function isEmptyLookupResult(content) {
  const text = safeText(content).trim();
  if (!text || text === "[]" || text === "{}") return true;
  if (/\breturned\s*[=:]\s*0\b/i.test(text) || /\b0 hits\b/i.test(text)) return true;
  try {
    const parsed = JSON.parse(text);
    if (Array.isArray(parsed)) return parsed.length === 0;
    if (parsed && typeof parsed === "object") {
      if (parsed.returned === 0 || parsed.hits === 0 || parsed.count === 0) return true;
      if (Array.isArray(parsed.results) && parsed.results.length === 0) return true;
      if (Array.isArray(parsed.items) && parsed.items.length === 0) return true;
    }
  } catch {
    /* plain text */
  }
  return false;
}

export function noteSuccessfulChromeTool(gate, { name, sig, args, content }) {
  if (!gate) return;
  const digest = recordDigest(gate, { name, sig, args, content });
  rememberTriedQuery(gate, name, args);
  if (isProgressTool(name)) {
    gate.sameLookupToolRounds = 0;
    gate.sameLookupToolName = "";
    gate.emptyLookup = 0;
    gate.historyLookupCalls = 0;
    gate.webSearchCalls = 0;
    gate.readSinceLastWebSearch = true;
  }
  if (isHistoryLookupTool(name)) {
    gate.historyLookupCalls = (gate.historyLookupCalls || 0) + 1;
    gate.turnHistoryLookupCalls = (gate.turnHistoryLookupCalls || 0) + 1;
    if (!isEmptyLookupResult(content)) {
      gate.turnHistoryNonEmpty = (gate.turnHistoryNonEmpty || 0) + 1;
    }
  }
  if (name === "web_search") {
    gate.webSearchCalls = (gate.webSearchCalls || 0) + 1;
    gate.readSinceLastWebSearch = false;
  }
  if (!isLookupTool(name)) return;
  if (!(gate.lastPaginationArgByTool instanceof Map)) gate.lastPaginationArgByTool = new Map();
  let pageVal = "";
  try {
    pageVal = paginationArgValue(args);
  } catch {
    pageVal = "";
  }
  const pageAdvanced = Boolean(pageVal) && pageVal !== gate.lastPaginationArgByTool.get(name);
  if (pageVal) gate.lastPaginationArgByTool.set(name, pageVal);
  if (!(gate.seenUrls instanceof Set)) gate.seenUrls = new Set();
  const fresh = (digest.urls || []).filter((url) => !gate.seenUrls.has(url));
  if (fresh.length) {
    for (const url of fresh) gate.seenUrls.add(url);
    gate.emptyLookup = 0;
  }
  gate.turnFreshUrls = (gate.turnFreshUrls || 0) + fresh.length;
  if (pageAdvanced || fresh.length > 0) {
    gate.turnHadPaginationProgress = true;
  }
}

function resultContent(row) {
  return safeText(row?.content);
}

const ARCHIVE_HEADER = "【工具结果 · 已归档为分页本地文档】";
const SOFT_BLOCKED_OUTPUT_RE = /^(?:已拦截|\[安全拦截\]|已达到单阶段历史\/书签检索上限)/;

function firstOutcomeLine(text) {
  const trimmed = safeText(text).trimStart();
  let body = trimmed;
  if (trimmed.startsWith(ARCHIVE_HEADER)) {
    const match = /(?:^|\n)前瞻预览：\r?\n/.exec(trimmed);
    if (match) body = trimmed.slice(match.index + match[0].length).trimStart();
  }
  return body.split(/\r?\n/, 1)[0].trim();
}

export function isBlockedContent(content) {
  return SOFT_BLOCKED_OUTPUT_RE.test(safeText(content).trimStart());
}

export function classifyToolOutcomeForLedger({ ok, gateBlocked, content, rawContent }) {
  const primary = rawContent !== undefined && rawContent !== "" ? rawContent : content;
  const text = safeText(primary);
  const trimmed = text.trimStart();
  if (gateBlocked) return { ok: false, blocked: true, error: "" };
  if (!ok) return { ok: false, blocked: false, error: safeText(content) };
  const firstLine = firstOutcomeLine(text);
  if (SOFT_BLOCKED_OUTPUT_RE.test(trimmed) || SOFT_BLOCKED_OUTPUT_RE.test(firstLine)) {
    return { ok: false, blocked: true, error: "" };
  }
  if (isTransientOrFailedToolOutput(text, { ok: true })) {
    return { ok: false, blocked: false, error: firstLine || trimmed };
  }
  return { ok: true, blocked: false, error: "" };
}

function isDuplicateBlocked(content) {
  return /^已拦截重复工具调用/.test(safeText(content).trimStart());
}

export function finalizeChromeToolTurn(gate, { calls, results } = {}) {
  if (!gate) return;
  const turnHistoryLookupCalls = gate.turnHistoryLookupCalls || 0;
  const turnHistoryNonEmpty = gate.turnHistoryNonEmpty || 0;
  const turnFreshUrls = gate.turnFreshUrls || 0;
  gate.turnHistoryLookupCalls = 0;
  gate.turnHistoryNonEmpty = 0;
  gate.turnFreshUrls = 0;
  const hadPaginationProgress = Boolean(gate.turnHadPaginationProgress);
  gate.turnHadPaginationProgress = false;
  if (!Array.isArray(calls) || !calls.length) return;
  const rows = Array.isArray(results) ? results : [];
  const blockedFlags = calls.map((_, i) => rows[i]?.skipped === "safety_brake" || isBlockedContent(resultContent(rows[i])));
  const allBlocked = blockedFlags.length === calls.length && blockedFlags.every(Boolean);
  const allLookup = calls.every((c) => isLookupTool(safeArgText(c?.name)));
  if (allBlocked) {
    gate.consecutiveBlockedTurns = (gate.consecutiveBlockedTurns || 0) + 1;
    const allDuplicateBlocked = rows.length >= calls.length && calls.every((_, i) => isDuplicateBlocked(resultContent(rows[i])));
    if ((allLookup || allDuplicateBlocked) && gate.consecutiveBlockedTurns >= CONSECUTIVE_BLOCKED_TURNS_LIMIT) {
      markForceAnswer(gate, "consecutive_blocked_turns");
    } else if (gate.consecutiveBlockedTurns >= BLOCKED_SHELL_STREAK) {
      markForceAnswer(gate, "consecutive_blocked_turns");
    }
  } else {
    gate.consecutiveBlockedTurns = 0;
  }

  const executed = [];
  for (let i = 0; i < calls.length; i += 1) {
    if (!rows[i] || blockedFlags[i]) continue;
    executed.push(safeArgText(calls[i]?.name));
  }
  if (executed.some((name) => isProgressTool(name))) {
    gate.sameLookupToolRounds = 0;
    gate.sameLookupToolName = "";
    gate.emptyLookup = 0;
    gate.historyLookupCalls = 0;
    gate.webSearchCalls = 0;
    return;
  }
  if (turnHistoryLookupCalls > 0) {
    if (turnHistoryNonEmpty === 0 && turnFreshUrls === 0) {
      gate.emptyLookup = (gate.emptyLookup || 0) + 1;
      if (gate.emptyLookup >= EMPTY_LOOKUP_STREAK) markForceAnswer(gate, "empty_lookup_streak");
    } else {
      gate.emptyLookup = 0;
    }
  }
  const lookupExecuted = executed.filter((name) => isLookupTool(name));
  if (lookupExecuted.length && lookupExecuted.length === executed.length && new Set(lookupExecuted).size === 1) {
    const name = lookupExecuted[0];
    const progressed = hadPaginationProgress || turnFreshUrls > 0;
    if (!progressed) {
      if (gate.sameLookupToolName && gate.sameLookupToolName !== name) gate.sameLookupToolRounds = 1;
      else gate.sameLookupToolRounds = (gate.sameLookupToolRounds || 0) + 1;
    }
    gate.sameLookupToolName = name;
    if (!progressed && gate.sameLookupToolRounds >= SAME_LOOKUP_TOOL_ROUNDS) {
      markForceAnswer(gate, "same_lookup_rounds");
    }
  }
}

export function safeShellHistory(history) {
  let changed = false;
  const out = (history || []).map((m) => {
    if (m?.role !== "assistant" || !Array.isArray(m.tool_calls)) return m;
    let msgChanged = false;
    const toolCalls = m.tool_calls.map((c) => {
      const name = c?.function?.name || c?.name || "";
      if (name !== "run_shell") return c;
      const raw = c?.function?.arguments || c?.arguments || "{}";
      let parsed = null;
      let forceRewrite = false;
      if (typeof raw !== "string") {
        forceRewrite = true;
        parsed = raw && typeof raw === "object" && !Array.isArray(raw) ? raw : {};
      } else {
        try {
          parsed = JSON.parse(raw || "{}");
        } catch {
          parsed = null;
        }
      }
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed) && "command" in parsed && parsed.command != null && typeof parsed.command !== "string") {
        msgChanged = true;
        const serialized = safeJsonStringify({ ...parsed, command: safeArgText(parsed.command) });
        return c.function
          ? { ...c, function: { ...c.function, arguments: serialized } }
          : { ...c, arguments: serialized };
      }
      if (forceRewrite) {
        msgChanged = true;
        const serialized = safeJsonStringify(parsed ?? {});
        return c.function
          ? { ...c, function: { ...c.function, arguments: serialized } }
          : { ...c, arguments: serialized };
      }
      return c;
    });
    if (!msgChanged) return m;
    changed = true;
    return { ...m, tool_calls: toolCalls };
  });
  return changed ? out : history;
}

export function repeatLimitForTool(name, { history, rawArgs } = {}) {
  const tool = safeArgText(name);
  if (HISTORY_LOOKUP_TOOLS.has(tool)) return REPEAT_LOOKUP_TOOL_LIMIT;
  if (PAGINATION_SCROLL_TOOLS.has(tool)) return PAGINATION_REPEAT_LIMIT;
  const safeRawArgs = typeof rawArgs === "string" ? rawArgs : safeJsonStringify(rawArgs ?? {});
  if (PAGINATION_CLICK_TOOLS.has(tool) && isPaginationProgressCall(history, tool, safeRawArgs)) {
    return PAGINATION_REPEAT_LIMIT;
  }
  return REPEAT_TOOL_LIMIT;
}

export async function executeChromeToolCalls({
  host,
  toolCalls,
  foldMessages,
  gate,
  sessionId,
  signal,
  onEvent,
  traceSteps,
  turn = 0,
}) {
  const history = foldedToChromeHistory(foldMessages);
  const seedHistory = Array.isArray(foldMessages) && foldMessages.length ? foldMessages : history;
  const results = [];
  let turnActionStuck = false;
  let turnOutcomeChanged = false;
  let waveSafetyBrake = false;
  for (const call of toolCalls || []) {
    if (signal?.aborted) {
      results.push({
        toolCallId: call.toolCallId,
        name: call.name,
        ok: false,
        content: "aborted",
      });
      continue;
    }
    let serializedArgs = "{}";
    try {
      serializedArgs = safeJsonStringify(call.input ?? {}) || "{}";
    } catch {
      serializedArgs = "{}";
    }
    const chromeCall = {
      id: call.toolCallId,
      name: call.name,
      arguments: serializedArgs,
    };
    const tool = findTool(host, call.name);
    let ok = true;
    let content = "";
    let rawContent = "";
    let wasArchived = false;
    let archiveHandle = "";
    let gateBlocked = false;
    let assessed = false;
    let safetyBrake = false;
    let markedSource = "";
    const visualFrames = [];
    let args = {};
    try {
      args = call.input && typeof call.input === "object" ? { ...call.input } : {};
    } catch {
      args = {};
    }
    if (waveSafetyBrake && tool && !mayRunAfterSafetyBrake(tool, args)) {
      results.push({
        toolCallId: call.toolCallId,
        name: call.name,
        ok: false,
        content: SAFETY_BRAKE_SKIP,
        skipped: "safety_brake",
      });
      continue;
    }
    const t0 = Date.now();
    onEvent({ type: "tools_start", name: call.name, args });
    debugLog("agent.tool.start", { name: call.name, args });
    try {
      if (!tool) {
        ok = false;
        content = `unknown tool: ${call.name}`;
      } else {
        if (signal?.aborted) throw new Error("aborted");
        if (typeof host.interceptToolCall === "function") {
          const check = await host.interceptToolCall({ tool, args, call: chromeCall, signal });
          if (signal?.aborted) throw new Error("aborted");
          if (check && check.allow === false) {
            ok = false;
            content = safeText(check.reason) || `[安全拦截] 用户拒绝或未授权执行工具: ${safeArgText(call.name)}`;
            onEvent({ type: "tools_intercepted", name: call.name, args, reason: content });
            emitToolsDone(onEvent, { name: call.name, ok, args, content, durationMs: Date.now() - t0 });
            if (gate && call.name === "run_shell") {
              gate.blockedShell += 1;
              if (gate.blockedShell >= BLOCKED_SHELL_STREAK) gate.forceAnswer = true;
            }
            traceSteps.push({
              type: "tool_intercepted",
              turn,
              name: call.name,
              args,
              reason: content,
              durationMs: Date.now() - t0,
              timestamp: Date.now(),
            });
            results.push({ toolCallId: call.toolCallId, name: call.name, ok, content });
            continue;
          }
        }
        const sig = canonicalToolSignature(call.name, chromeCall.arguments);
        assessed = true;
        let repeatCheck = assessChromeToolRepeat(gate, {
          name: call.name,
          rawArgs: chromeCall.arguments,
          history: seedHistory,
        });
        if (turnActionStuck && repeatCheck.decision === "allow" && repeatCheck.isReadOnly && repeatCheck.prior >= 1) {
          repeatCheck = assessChromeToolRepeat(gate, {
            name: call.name,
            rawArgs: chromeCall.arguments,
            history: seedHistory,
            repeatLimit: 1,
          });
        }
        const command = safeArgText(args?.command);
        const policy = call.name === "run_shell" ? shellPolicyBlock(command) : "";
        const shellHistory = call.name === "run_shell" ? safeShellHistory(history) : history;
        const dirUsed =
          call.name === "run_shell" && isDirectoryBrowseCommand(command) ? countDirectoryBrowseRuns(shellHistory) : 0;
        const searchUsed =
          call.name === "run_shell" && isCodeSearchCommand(command) ? countCodeSearchRuns(shellHistory) : 0;
        const similarSearch =
          call.name === "run_shell" && isCodeSearchCommand(command)
            ? countSimilarSearchRuns(shellHistory, command)
            : 0;
        const lookupBudget = checkLookupBudget(gate, call.name, sig);
        if (repeatCheck.decision !== "allow") {
          ok = false;
          gateBlocked = true;
          if (repeatCheck.decision === "cycle_stuck" || repeatCheck.decision === "noop_stuck") {
            turnActionStuck = true;
          }
          content = buildRedundancyBlockMessage(repeatCheck, gate, { name: call.name, sig, args });
          noteDuplicateBlock(gate, call.name, repeatCheck.decision);
        } else if (lookupBudget) {
          ok = false;
          gateBlocked = true;
          content = lookupBudget;
        } else if (policy) {
          ok = false;
          gateBlocked = true;
          content = policy;
        } else if (dirUsed >= DIR_BROWSE_LIMIT) {
          ok = false;
          gateBlocked = true;
          content = `已拦截：本轮列目录已 ${dirUsed} 次。不要再 ls/find/open，请根据已有结果直接回答。`;
        } else if (searchUsed >= SEARCH_SHELL_LIMIT) {
          ok = false;
          gateBlocked = true;
          content = `已拦截：本轮代码搜索已 ${searchUsed} 次。请用 read_tool_page / search_tool_artifact 阅读已归档结果后直接回答，不要再换关键词 rg/grep。`;
          if (gate) gate.forceAnswer = true;
        } else if (similarSearch >= SIMILAR_SEARCH_LIMIT) {
          ok = false;
          gateBlocked = true;
          content = `已拦截：同类搜索已执行 ${similarSearch} 次。先 read_tool_page / search_tool_artifact，不要改几个词再搜一遍。`;
          if (gate) gate.forceAnswer = true;
        } else if (gate && isCodeSearchCommand(command) && (gate.archivedSearch || 0) >= ARCHIVE_SEARCH_STREAK) {
          ok = false;
          gateBlocked = true;
          content = `已拦截：连续 ${gate.archivedSearch} 次搜索结果已归档且未翻页。请先 read_tool_page 或 search_tool_artifact，不要再开新的 rg。`;
          gate.forceAnswer = true;
        } else {
          let recordingVisualFrames = true;
          const emitVisualFrame = (frame) => {
            if (!recordingVisualFrames || signal?.aborted) return null;
            const id = typeof frame === "string" ? frame : frame?.frameId ?? frame?.assetId ?? frame?.meta?.frameId;
            if (typeof id !== "string" || !/^vf_[A-Za-z0-9_-]+$/.test(id)) return null;
            visualFrames.push(frame);
            return frame;
          };
          const recordVisualFrame = (frame) => {
            if (!recordingVisualFrames || signal?.aborted) return null;
            if (typeof frame?.dataUrl !== "string") return emitVisualFrame(frame);
            return saveVisualFrame({
              ...frame,
              sessionId,
              toolCallId: call.toolCallId,
              sourceTool: frame.sourceTool || call.name,
            }).then((stored) => {
              emitVisualFrame(stored);
              return stored;
            });
          };
          if (signal?.aborted) throw new Error("aborted");
          try {
            content = await tool.execute(args, {
              signal,
              sessionId,
              callId: call.toolCallId,
              recordVisualFrame,
              emitVisualFrame,
            });
          } finally {
            recordingVisualFrames = false;
          }
          safetyBrake = hasSafetyBrake(tool, content);
          waveSafetyBrake ||= safetyBrake;
          markedSource = untrustedSource("", content, call.name) || untrustedSource("", tool, call.name);
        }
        if (gate && call.name === "run_shell") {
          if (!ok || isBlockedContent(content)) {
            gate.blockedShell += 1;
            if (gate.blockedShell >= BLOCKED_SHELL_STREAK) gate.forceAnswer = true;
          } else {
            gate.blockedShell = 0;
          }
        }
        if (content != null && typeof content !== "string") content = safeJsonStringify(content);
        if (markedSource && content) {
          content = wrapUntrusted(content.replace(/<\s*\/?\s*untrusted_summary\b/gi, (tag) => tag.replace("<", "‹")), markedSource);
        }
        rawContent = safeText(content);
        if (ok && content) {
          const guarded = await interceptToolOutput({
            sessionId,
            toolName: call.name,
            content,
            threshold: host.toolArchiveThreshold,
          });
          if (guarded.intercepted) {
            wasArchived = true;
            archiveHandle = guarded.handle || "";
            onEvent({
              type: "tool_archived",
              name: call.name,
              handle: guarded.handle,
              originalLength: guarded.originalLength,
            });
            content = guarded.content;
          }
        }
        const gateOutcome = classifyToolOutcomeForLedger({ ok, gateBlocked, content, rawContent });
        if (gateOutcome.ok) {
          if (wasArchived && gate && call.name === "run_shell" && isCodeSearchCommand(command)) {
            gate.archivedSearch = (gate.archivedSearch || 0) + 1;
          }
          noteSuccessfulChromeTool(gate, { name: call.name, sig, args, content });
        }
        if (gate && (call.name === "read_tool_page" || call.name === "search_tool_artifact") && gateOutcome.ok) {
          gate.archivedSearch = 0;
        }
      }
    } catch (err) {
      ok = false;
      content = safeText(err?.message ?? err);
      rawContent = content;
    }
    if (tool && assessed && gate?.repeatLedger) {
      const outcome = classifyToolOutcomeForLedger({ ok, gateBlocked, content, rawContent });
      recordToolOutcome(gate.repeatLedger, {
        name: call.name,
        rawArgs: chromeCall.arguments,
        ok: outcome.ok,
        blocked: outcome.blocked,
        content: wasArchived ? rawContent : content,
        error: outcome.error,
        archived: Boolean(wasArchived),
        handle: archiveHandle || undefined,
        isReadOnlyShell: isShellCommandWhitelisted,
        toolCallId: call.toolCallId,
      });
      if (wasArchived && outcome.blocked) {
        noteArtifactArchived(gate.repeatLedger);
      }
      if (outcome.ok && !outcome.blocked && didLastOutcomeChange(gate.repeatLedger)) {
        turnOutcomeChanged = true;
      }
    }
    const durationMs = Date.now() - t0;
    content = safeText(content);
    if (content.length > TOOL_RESULT_CHARS) {
      content = untrustedSource(content)
        ? extractToolResultDigest(call.name, args, content, TOOL_RESULT_CHARS)
        : content.slice(0, TOOL_RESULT_CHARS);
    }
    traceSteps.push({
      type: "tool_exec",
      turn,
      name: call.name,
      args,
      ok,
      durationMs,
      result: content,
      resultPreview: content.slice(0, 4000),
      timestamp: Date.now(),
    });
    emitToolsDone(onEvent, { name: call.name, ok, args, content, durationMs });
    debugLog("agent.tool", {
      name: call.name,
      ok,
      durationMs,
      args,
      preview: content.slice(0, 300),
      blocked: !ok && /拦截/.test(content),
    });
    results.push({
      toolCallId: call.toolCallId,
      name: call.name,
      ok,
      content,
      ...(safetyBrake ? { safetyBrake: true } : {}),
      ...(visualFrames.length ? { visualFrames } : {}),
    });
    history.push({ role: "tool", tool_call_id: call.toolCallId, content });
  }
  if (!signal?.aborted) {
    if (gate && (toolCalls || []).length) {
      gate.lastTurnOutcomeChanged = turnOutcomeChanged;
      gate.lastTurnActionStuck = turnActionStuck;
    }
    finalizeChromeToolTurn(gate, {
      calls: (toolCalls || []).map((c) => ({ name: c.name, args: c.input })),
      results,
    });
  } else {
    finalizeChromeToolTurn(gate);
  }
  return results;
}
