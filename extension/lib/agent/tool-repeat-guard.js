const READ_TOOLS = {
  dom: [
    "extract_page", "extract_pages", "get_page_info", "get_links", "query_dom",
    "find_in_page", "list_controls", "snapshot_controls", "screenshot", "get_selection", "get_captions",
  ],
  tabs: ["list_tabs", "get_active_tab", "list_tab_groups", "list_saved_tab_groups", "recently_closed_tabs"],
  history: ["search_history"],
  bookmarks: ["search_bookmarks", "list_bookmarks"],
  fs: ["read_file", "list_directory", "list_dir", "search_files", "list_downloads"],
  artifacts: ["list_tool_artifacts", "read_tool_page", "search_tool_artifact"],
  memory: ["recall", "list_notes", "search_notes", "get_note"],
  settings: ["get_settings", "list_settings"],
  web: ["web_search"],
  visual: ["recall_visual_history"],
};

const MUTATING_TOOLS = {
  dom: [
    "click", "trusted_click", "act_element", "fill", "trusted_type", "select_option",
    "set_checks", "press_key", "press_keys", "scroll_page", "hover", "drag_drop", "input_batch",
    "upload_file", "paste_into_page", "jev_next_action", "jev_run_task", "navigate_tab", "reload_tab",
    "switch_tab", "open_tab", "handle_dialog", "run_js",
  ],
  tabs: [
    "open_tab", "close_tab", "switch_tab", "navigate_tab", "reload_tab", "create_window",
    "close_window", "move_tab", "pin_tab", "group_tabs", "ungroup_tabs", "update_tab_group",
    "collapse_tab_group", "save_tab_group", "restore_tab_group", "delete_saved_tab_group", "reopen_closed_tab",
  ],
  history: ["open_tab", "navigate_tab", "reload_tab", "delete_history"],
  bookmarks: [
    "add_bookmark", "create_bookmark", "create_bookmark_folder", "bookmark_open_tabs",
    "remove_bookmark", "delete_bookmark", "update_bookmark", "move_bookmark",
  ],
  fs: ["write_file", "edit_file", "delete_file", "move_file", "create_directory", "download_file", "save_file", "run_shell"],
  memory: ["remember", "save_note", "delete_note", "save_clip", "save_daily_note"],
  settings: ["update_settings", "set_setting", "set_theme"],
};

const READ_DOMAIN = new Map(Object.entries(READ_TOOLS).flatMap(([domain, names]) => names.map((name) => [name, domain])));
const MUTATION_DOMAINS = new Map();
for (const [domain, names] of Object.entries(MUTATING_TOOLS)) {
  for (const name of names) MUTATION_DOMAINS.set(name, [...(MUTATION_DOMAINS.get(name) ?? []), domain]);
}

const HISTORY_LOOKUPS = new Set(["search_history", "search_bookmarks"]);
const PAGINATION_KEYS = ["page", "offset", "cursor", "pageToken", "page_token", "nextToken", "after", "start", "skip", "before"];
const PAGINATION_MOVES = new Set(["scroll_page", "press_key", "press_keys"]);
const PAGINATION_CLICKS = new Set(["click", "trusted_click", "act_element"]);
const PAGINATION_TARGET = /next|more|page|下一页|加载更多|翻页/i;
const PAGINATION_ACK_FIELDS = new Set([
  "ok", "via", "action", "tag", "text", "role", "id", "selector", "match", "count", "url", "key", "keys",
  "focusSource", "at", "frameId",
]);
const ARCHIVE_HEADER = "【工具结果 · 已归档为分页本地文档】";
const ARTIFACT_HANDLE = /\bart_[a-zA-Z0-9_-]+/;
const ACTION_HISTORY_LIMIT = 64;
const ERROR_LIMIT = 3;
const HISTORY_BROADENED_DAYS = 90;
const MAX_STABLE_DEPTH = 32;
const MAX_STABLE_NODES = 10000;
const VOLATILE_TIMING_KEYS = new Set(["durationMs", "elapsedMs", "ms", "capturedAt"]);
const VISUAL_EPOCH_PRODUCERS = new Set(["screenshot", "input_batch"]);

function parseJson(value) {
  if (typeof value !== "string") return value;
  try {
    return JSON.parse(value);
  } catch {
    return undefined;
  }
}

function isObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function stableValue(value, omitNullKeys = false, ancestors = new Set(), depth = 0, budget = { nodes: 0 }) {
  if (typeof value === "bigint") return String(value);
  if (typeof value === "function") return undefined;
  if (value === null || typeof value !== "object") return value;
  if (ancestors.has(value)) return null;
  if (depth >= MAX_STABLE_DEPTH) return "[MaxDepth]";
  budget.nodes += 1;
  if (budget.nodes > MAX_STABLE_NODES) return "[MaxNodes]";
  ancestors.add(value);
  try {
    if (Array.isArray(value)) {
      return value.map((item) => stableValue(item, omitNullKeys, ancestors, depth + 1, budget));
    }
    const entries = [];
    for (const key of Object.keys(value).sort()) {
      let prop;
      try {
        prop = value[key];
      } catch {
        continue;
      }
      if (omitNullKeys && prop == null) continue;
      entries.push([key, stableValue(prop, omitNullKeys, ancestors, depth + 1, budget)]);
    }
    return Object.fromEntries(entries);
  } catch {
    return null;
  } finally {
    ancestors.delete(value);
  }
}

export function safeJsonStringify(value) {
  try {
    return JSON.stringify(stableValue(value)) ?? "";
  } catch {
    return "";
  }
}

function safeString(value) {
  if (value == null) return "";
  if (typeof value === "string") return value;
  if (["number", "boolean", "bigint"].includes(typeof value)) return String(value);
  if (typeof value === "object") return safeJsonStringify(value);
  return "";
}

function compactSpace(value) {
  return safeString(value).trim().replace(/\s+/g, " ");
}

function searchText(value) {
  return compactSpace(value).toLowerCase();
}

function searchTokens(value) {
  const query = searchText(value);
  const tokenList = query ? [...new Set(query.split(" "))].sort() : [];
  return { queryTokens: tokenList.join(" "), tokenList };
}

function dropBlankArgs(args) {
  for (const [key, value] of Object.entries(args)) {
    if (typeof value === "string" && !value.trim()) delete args[key];
  }
}

function finiteNumberArg(value) {
  if (value == null || value === "") return null;
  try {
    const number = Number(value);
    return Number.isFinite(number) ? number : null;
  } catch {
    return null;
  }
}

function boundedInt(number, fallback, max) {
  return number === null ? fallback : Math.min(max, Math.max(1, Math.trunc(number)));
}

function positiveTabId(value) {
  const number = typeof value === "number" || typeof value === "string" ? Number(value) : NaN;
  return Number.isInteger(number) && number > 0 ? number : null;
}

function paginationKeyOf(args) {
  const entries = PAGINATION_KEYS
    .filter((key) => Object.hasOwn(args, key) && (typeof args[key] !== "string" || args[key].trim()))
    .map((key) => [key, args[key]]);
  return entries.length ? safeJsonStringify(Object.fromEntries(entries)) : "";
}

export function normalizeToolCall(name, rawArgs, { isReadOnlyShell } = {}) {
  const tool = safeString(name);
  const parsed = parseJson(rawArgs);
  let args = {};
  if (isObject(parsed)) {
    try {
      const normalized = stableValue(parsed, true);
      if (isObject(normalized)) args = normalized;
    } catch {
      args = {};
    }
  }
  const paginationKey = paginationKeyOf(args);
  let searchSpec = null;

  if (tool === "search_history") {
    const hostPrefix = safeString(args.hostPrefix).trim().toLowerCase().replace(/^www\./, "");
    const defaultDays = hostPrefix ? 30 : 7;
    const givenDays = Object.hasOwn(args, "days") ? finiteNumberArg(args.days) : null;
    const days = boundedInt(givenDays, defaultDays, 365);
    const maxResults = boundedInt(finiteNumberArg(args.maxResults), 20, 100);
    const tokens = searchTokens(args.query);
    dropBlankArgs(args);
    args.query = tokens.queryTokens;
    if (hostPrefix) args.hostPrefix = hostPrefix;
    else delete args.hostPrefix;
    if (days === defaultDays) delete args.days;
    else args.days = days;
    if (maxResults === 20) delete args.maxResults;
    else args.maxResults = maxResults;
    searchSpec = {
      kind: "history", ...tokens, hostPrefix, days, explicitDays: givenDays !== null, maxResults,
      hasPagination: Boolean(paginationKey),
    };
  } else if (tool === "search_bookmarks") {
    const tokens = searchTokens(args.query);
    args.query = tokens.queryTokens;
    dropBlankArgs(args);
    searchSpec = { kind: "bookmarks", ...tokens };
  } else if (tool === "web_search") {
    for (const key of ["text", "query", "q"]) {
      if (Object.hasOwn(args, key)) args[key] = searchText(args[key]);
    }
    if (args.newTab === true || args.newTab === "true") delete args.newTab;
  } else if (tool === "search_tool_artifact") {
    args.query = searchText(args.query);
    args.list = Boolean(args.list || !args.query);
    const handle = safeString(args.handle).trim();
    if (handle) args.handle = handle;
    else delete args.handle;
  } else if (tool === "run_shell") {
    for (const key of ["command", "cwd"]) {
      if (Object.hasOwn(args, key)) args[key] = safeString(args[key]).trim();
    }
  }

  const tabId = positiveTabId(args.tabId);
  const tabIds = Array.isArray(args.tabIds)
    ? [...new Set(args.tabIds.map(positiveTabId).filter((id) => id !== null))].sort((a, b) => a - b)
    : null;
  const shellRead = tool === "run_shell" && (typeof isReadOnlyShell === "function"
    ? isReadOnlyShell(args.command ?? "", { cwd: args.cwd }) === true
    : isReadOnlyShell === true);
  const mutations = shellRead ? [] : MUTATION_DOMAINS.get(tool) ?? [];
  const readDomain = shellRead ? "fs" : READ_DOMAIN.get(tool);
  const clickTarget = [args.selector, args.text, args.target?.selector, args.target?.text];
  const isPaginationNav = PAGINATION_MOVES.has(tool) || (
    PAGINATION_CLICKS.has(tool) && (tool !== "act_element" || !args.action || args.action === "click")
    && clickTarget.some((target) => typeof target === "string" && PAGINATION_TARGET.test(target))
  );

  return {
    tool,
    args,
    canonicalSig: `${tool}:${safeJsonStringify(args)}`,
    domain: readDomain ?? mutations[0] ?? "other",
    tabId,
    tabIds,
    searchSpec,
    isLookup: HISTORY_LOOKUPS.has(tool) || tool === "web_search",
    isReadOnly: Boolean(readDomain),
    isStatefulAction: mutations.length > 0,
    isPaginationNav,
    paginationKey,
  };
}

export function canonicalToolSignature(name, rawArgs) {
  return normalizeToolCall(name, rawArgs).canonicalSig;
}

export function createToolRepeatLedger() {
  return {
    epochs: { dom: 0, domAny: 0, domTabs: new Map(), tabs: 0, history: 0, bookmarks: 0, fs: 0, artifacts: 0, memory: 0, settings: 0, web: 0, visual: 0 },
    completedByEpochSig: new Map(),
    historyOutcomes: [],
    actionHistory: [],
    activeStuckCycle: null,
    lastOutcomeChanged: false,
    consecutiveSameError: new Map(),
    replayedResults: new Map(),
  };
}

function epochOf(ledger, call) {
  const { tool, domain, tabId, tabIds, args } = call;
  const { epochs } = ledger;
  if (domain === "dom") {
    if (tabIds?.length) {
      const tabs = tabIds.map((id) => `${id}=${epochs.domTabs.get(id) ?? 0}`).join(",");
      return `${epochs.dom}:tabs=[${tabs}]`;
    }
    if (tabId != null) return `${epochs.dom}:tab=${epochs.domTabs.get(tabId) ?? 0}`;
    return `${epochs.dom}:any=${epochs.domAny}`;
  }
  if (tool === "read_tool_page" || (tool === "search_tool_artifact" && args.handle && !args.list)) return "immutable";
  if (domain === "visual") return epochs.visual ?? 0;
  return epochs[domain] ?? 0;
}

function completionKey(call, epoch) {
  return safeJsonStringify([call.domain, epoch, call.canonicalSig]);
}

export function noteArtifactArchived(ledger) {
  ledger.epochs.artifacts += 1;
}

function advanceEpochs(ledger, call) {
  if (VISUAL_EPOCH_PRODUCERS.has(call.tool)) {
    ledger.epochs.visual = (ledger.epochs.visual ?? 0) + 1;
  }
  const webSearch = call.tool === "web_search";
  if (!call.isStatefulAction && !webSearch) return;
  const { epochs } = ledger;
  const replacesCurrentTab = call.args.newTab === false || call.args.newTab === "false";
  const domains = webSearch ? (replacesCurrentTab ? ["dom", "tabs", "history"] : ["tabs", "history"]) : MUTATION_DOMAINS.get(call.tool);
  for (const domain of domains) {
    if (domain === "dom") {
      epochs.domAny += 1;
      if (!webSearch && call.tabId != null) {
        epochs.domTabs.set(call.tabId, (epochs.domTabs.get(call.tabId) ?? 0) + 1);
        if (call.tool !== "switch_tab" && call.tool !== "open_tab") continue;
      }
    }
    epochs[domain] += 1;
    if (domain === "history") ledger.historyOutcomes.length = 0;
  }
}

function contentText(content) {
  return safeString(content);
}

function archivePreview(text) {
  if (!text.trimStart().startsWith(ARCHIVE_HEADER)) return text;
  const match = /(?:^|\n)前瞻预览：\r?\n/.exec(text);
  return match ? text.slice(match.index + match[0].length) : "";
}

function isEmptyHistoryResult(text) {
  if (!text.trim() || /\b(?:0 hits|returned\s*[=:]\s*0)\b/i.test(text)) return true;
  const parsed = parseJson(text);
  return (Array.isArray(parsed) && !parsed.length) || (
    isObject(parsed) && (
      !Object.keys(parsed).length || ["returned", "hits", "count"].some((key) => parsed[key] === 0)
      || ["results", "items"].some((key) => Array.isArray(parsed[key]) && !parsed[key].length)
    )
  );
}

export function parseHistoryOutcome(argsOrSpec, content) {
  const spec = argsOrSpec?.kind === "history" && "queryTokens" in argsOrSpec
    ? argsOrSpec : normalizeToolCall("search_history", argsOrSpec).searchSpec;
  const text = archivePreview(contentText(content)).trimStart();
  const firstLine = text.split(/\r?\n/, 1)[0];
  // Remove quoted query and host values before reading fields from the result header.
  const fields = firstLine.replace(/"(?:[^"\\]|\\.)*"/g, '""');
  const days = /(?:^|\s)days=(\d+)(?=\s|$)/.exec(fields);
  const hits = /(?:^|\s)returned=(\d+)(?=\s|$)/.exec(fields);
  const truncated = /(?:^|\s)truncated=(true|false)(?=\s|$)/.exec(fields);
  const broadened = /(?:^|\s)broadened=(true|false)(?=\s|$)/.exec(fields);
  const hasHeader = /^history\b/.test(fields) && Boolean(days && hits && truncated);
  return {
    ...spec,
    hasHeader,
    effectiveDays: hasHeader ? Number(days[1]) : spec.days,
    truncated: !hasHeader || truncated[1] === "true",
    broadened: hasHeader && broadened?.[1] === "true",
    hitCount: hasHeader ? Number(hits[1]) : isEmptyHistoryResult(text) ? 0 : null,
  };
}

function omitVolatileTiming(value, ancestors = new Set(), depth = 0, budget = { nodes: 0 }) {
  if (value === null || typeof value !== "object") return value;
  if (ancestors.has(value)) return null;
  if (depth >= MAX_STABLE_DEPTH) return "[MaxDepth]";
  budget.nodes += 1;
  if (budget.nodes > MAX_STABLE_NODES) return "[MaxNodes]";
  ancestors.add(value);
  try {
    if (Array.isArray(value)) {
      return value.map((item) => omitVolatileTiming(item, ancestors, depth + 1, budget));
    }
    const entries = [];
    for (const key of Object.keys(value)) {
      if (VOLATILE_TIMING_KEYS.has(key)) continue;
      let prop;
      try {
        prop = value[key];
      } catch {
        continue;
      }
      entries.push([key, omitVolatileTiming(prop, ancestors, depth + 1, budget)]);
    }
    return Object.fromEntries(entries);
  } catch {
    return null;
  } finally {
    ancestors.delete(value);
  }
}

export function outcomeFingerprint(content) {
  const text = archivePreview(contentText(content)).trim();
  if (!text) return "";
  const parsed = parseJson(text);
  const payload = parsed !== undefined && parsed !== null && typeof parsed === "object"
    ? omitVolatileTiming(parsed)
    : parsed;
  const normalized = parsed === undefined ? compactSpace(text) : (safeJsonStringify(payload) || compactSpace(text));
  let hash = 0x811c9dc5;
  for (let i = 0; i < normalized.length; i += 1) {
    hash = Math.imul(hash ^ normalized.charCodeAt(i), 0x01000193);
  }
  return `${normalized.length.toString(36)}:${(hash >>> 0).toString(36)}`;
}

function actionOutcomeFlags(text) {
  const output = archivePreview(text).trim();
  const parsed = parseJson(output);
  if (isObject(parsed)) {
    return {
      boundary: parsed.ok === false || parsed.atBottom === true || parsed.atEnd === true
        || parsed.moved === false || parsed.notFound === true || /没有匹配元素/.test(safeString(parsed.error)),
      blindAck: parsed.ok === true && Object.keys(parsed).every((key) => PAGINATION_ACK_FIELDS.has(key)),
    };
  }
  return {
    boundary: /没有匹配元素|^atBottom[.!]?$/i.test(output)
      || /(?:^|[,{\s])"?ok"?\s*[:=]\s*false\b/i.test(output)
      || /(?:^|[,{\s])"?atBottom"?\s*[:=]\s*true\b/i.test(output),
    blindAck: /^(?:ok|done|success|clicked|pressed|scrolled|true)[.!]?$/i.test(output),
  };
}

function clip(text, limit) {
  const summary = compactSpace(text);
  return summary.length <= limit ? summary : `${summary.slice(0, limit - 1)}…`;
}

function resultReplayKey(id, call, text, handle) {
  return safeJsonStringify([safeString(id), call.canonicalSig, handle || outcomeFingerprint(text)]);
}

/** Pass the original output and its handle when the result was archived. */
export function recordToolOutcome(ledger, {
  name, rawArgs, ok, blocked, content, error, archived, handle, isReadOnlyShell, toolCallId, callId,
}) {
  ledger.lastOutcomeChanged = false;
  if (blocked) return;
  const call = normalizeToolCall(name, rawArgs, { isReadOnlyShell });
  const epoch = epochOf(ledger, call);
  const key = completionKey(call, epoch);
  const text = contentText(content);
  const archiveHandle = handle || ARTIFACT_HANDLE.exec(text)?.[0] || "";
  const didArchive = archived ?? text.trimStart().startsWith(ARCHIVE_HEADER);
  const id = toolCallId ?? callId;
  if (!ok || isTransientOrFailedToolOutput(text, { ok })) {
    const normalizedError = compactSpace(error?.message ?? error ?? content);
    const previous = ledger.consecutiveSameError.get(key);
    const count = previous?.error === normalizedError ? previous.count + 1 : 1;
    ledger.consecutiveSameError.set(key, { error: normalizedError, count });
    if (didArchive) {
      noteArtifactArchived(ledger);
      if (id != null) {
        const replayKey = resultReplayKey(id, call, text, archiveHandle);
        ledger.replayedResults.set(replayKey, (ledger.replayedResults.get(replayKey) ?? 0) + 1);
      }
    }
    return;
  }
  ledger.consecutiveSameError.delete(key);

  const previousCompleted = ledger.completedByEpochSig.get(key);
  const historyOutcome = call.searchSpec?.kind === "history" ? parseHistoryOutcome(call.searchSpec, text) : null;
  const entry = {
    canonicalSig: call.canonicalSig,
    name: call.tool,
    args: call.args,
    summary: clip(archivePreview(text), 360),
    handle: archiveHandle,
    outcomeHash: outcomeFingerprint(text),
    domain: call.domain,
    epoch,
    historyOutcome,
    seenExplicitDays: Boolean(previousCompleted?.seenExplicitDays || historyOutcome?.explicitDays),
    seenOmittedDays: Boolean(previousCompleted?.seenOmittedDays || (historyOutcome && !historyOutcome.explicitDays)),
    count: (previousCompleted?.count ?? 0) + 1,
  };
  ledger.completedByEpochSig.set(key, entry);
  if (entry.historyOutcome?.hasHeader && !entry.historyOutcome.hasPagination) ledger.historyOutcomes.push(entry);
  const history = ledger.actionHistory;
  const previousMatching = history.findLast((step) => step.canonicalSig === call.canonicalSig);
  ledger.lastOutcomeChanged = previousMatching?.outcomeHash !== entry.outcomeHash;
  if (ledger.activeStuckCycle && !ledger.activeStuckCycle.signatures.has(call.canonicalSig)) {
    ledger.activeStuckCycle = null;
  }
  const previous = history.at(-1);
  const consecutiveOutcomes = previous && sameOutcome(previous, entry) ? previous.consecutiveOutcomes + 1 : 1;
  history.push({ ...entry, ...actionOutcomeFlags(text), consecutiveOutcomes });
  if (history.length > ACTION_HISTORY_LIMIT) history.shift();
  if (didArchive) noteArtifactArchived(ledger);
  advanceEpochs(ledger, call);

  if (id != null) {
    const replayKey = resultReplayKey(id, call, text, didArchive ? archiveHandle : "");
    ledger.replayedResults.set(replayKey, (ledger.replayedResults.get(replayKey) ?? 0) + 1);
  }
}

export function didLastOutcomeChange(ledger) {
  return ledger?.lastOutcomeChanged === true;
}

export function isTransientOrFailedToolOutput(content, { ok } = {}) {
  const output = contentText(content).trim();
  const text = archivePreview(output).trimStart();
  // Native host separates the timeout marker from the rest of the header with whitespace and ·.
  if (/^exit\s+\S+\s*·\s*超时(?=\s|·|$)/.test(text)) return true;
  if (/^exit\s+\S+\s*·/.test(text)) return false;
  if (/^(?:搜索词不能为空。|本机命令失败。|未授予权限。|当前未授权 \w+。|设置里关闭了本机命令。|Native Host (?:超时|意外退出。|调用失败。)|未安装 Native Host|当前环境没有 Native Messaging。|host 返回无效。)/.test(text)) return true;
  if (ok === true) return false;
  if (/^(?:aborted$|unknown tool\b|(?:error|[a-z]+error):|执行失败|工具(?:执行)?失败|并行任务全部失败)/i.test(text)) return true;
  return output.length <= 400
    && /\b(?:connection\s+timeout|timed?\s+out|ETIMEDOUT|ECONNRESET|ECONNREFUSED|ENOTFOUND|network\s+error)\b/i.test(text);
}

function replayFailed(result, text) {
  if (result.blocked || result.ok === false || result.isError || result.error) return true;
  const preview = archivePreview(text).trimStart();
  return /^(?:已拦截|\[安全拦截\]|已达到单阶段历史\/书签检索上限|【已修补】)/.test(text)
    || /^(?:已拦截|\[安全拦截\]|已达到单阶段历史\/书签检索上限|【已修补】)/.test(preview)
    || isTransientOrFailedToolOutput(text, { ok: result.ok });
}

/** Seed completed Chrome history rows, or folded rows that still carry the result status. */
export function seedToolRepeatLedger(ledger, history, { isReadOnlyShell } = {}) {
  const pending = new Map();
  const occurrences = new Map();
  for (const message of history ?? []) {
    if (message?.role === "assistant") {
      const calls = message.tool_calls ?? message.parts?.filter((part) => part.type === "tool_call") ?? [];
      for (const call of calls) {
        const id = String(call.id ?? call.toolCallId ?? "");
        const name = call.function?.name ?? call.name;
        if (id && name) pending.set(id, { name, rawArgs: call.function?.arguments ?? call.arguments ?? call.input });
      }
    }
    if (message?.role !== "tool") continue;
    const results = message.parts?.filter((part) => part.type === "tool_result") ?? [message];
    for (const result of results) {
      const id = String(result.tool_call_id ?? result.toolCallId ?? "");
      const input = pending.get(id);
      if (!input) continue;
      pending.delete(id);
      const text = contentText(result.content);
      const archived = result.archived ?? text.trimStart().startsWith(ARCHIVE_HEADER);
      if (replayFailed(result, text.trimStart())) {
        if (archived && !result.blocked) {
          const call = normalizeToolCall(input.name, input.rawArgs);
          const handle = result.handle ?? ARTIFACT_HANDLE.exec(text)?.[0] ?? "";
          const key = resultReplayKey(id, call, text, handle);
          const occurrence = (occurrences.get(key) ?? 0) + 1;
          occurrences.set(key, occurrence);
          if (occurrence > (ledger.replayedResults.get(key) ?? 0)) {
            noteArtifactArchived(ledger);
            ledger.replayedResults.set(key, (ledger.replayedResults.get(key) ?? 0) + 1);
          }
        }
        continue;
      }

      const call = normalizeToolCall(input.name, input.rawArgs);
      const handle = result.handle ?? ARTIFACT_HANDLE.exec(text)?.[0];
      const key = resultReplayKey(id, call, text, archived ? handle : "");
      const occurrence = (occurrences.get(key) ?? 0) + 1;
      occurrences.set(key, occurrence);
      if (occurrence > (ledger.replayedResults.get(key) ?? 0)) {
        recordToolOutcome(ledger, { ...input, ok: true, content: text, archived, handle, isReadOnlyShell, toolCallId: id });
      }
    }
  }
  return ledger;
}

function historyCoverage(ledger, spec, epoch) {
  if (spec.hasPagination) return null;
  for (let i = ledger.historyOutcomes.length - 1; i >= 0; i -= 1) {
    const coveredBy = ledger.historyOutcomes[i];
    const prior = coveredBy.historyOutcome;
    if (coveredBy.epoch !== epoch || spec.days > prior.effectiveDays) continue;
    if (!spec.explicitDays && prior.effectiveDays < HISTORY_BROADENED_DAYS && !(prior.hitCount > 0)) continue;

    const sameQuery = spec.queryTokens === prior.queryTokens;
    if (spec.explicitDays && sameQuery && prior.broadened && prior.hitCount > 0 && spec.days < prior.effectiveDays) continue;
    const prefixCovered = !prior.hostPrefix || spec.hostPrefix.startsWith(prior.hostPrefix);
    const listed = prior.queryTokens === "" && !prior.truncated && prefixCovered;
    const empty = prior.hitCount === 0 && !prior.truncated && prefixCovered && (!prior.queryTokens || sameQuery);
    const sameDays = spec.days === prior.effectiveDays;
    // A narrower time window can reduce exact hits enough to trigger per-term fallback.
    const multiTermFallback = spec.tokenList.length >= 2 && !spec.hostPrefix;
    const completeScope = !prior.truncated && (!multiTermFallback || sameDays || prior.hitCount === 0);
    const cappedScope = sameDays && spec.tokenList.length <= 1 && spec.maxResults <= prior.maxResults;
    const sameScope = sameQuery && spec.hostPrefix === prior.hostPrefix && (completeScope || cappedScope);
    if (empty) return { reason: "history_empty_superset", coveredBy };
    if (sameScope) return { reason: "history_scope_covered", coveredBy };
    if (listed) return { reason: "history_listing_covered", coveredBy };
  }
  return null;
}

function sameOutcome(first, second) {
  return first.canonicalSig === second.canonicalSig && Boolean(first.outcomeHash) && first.outcomeHash === second.outcomeHash;
}

function actionCycle(history, signature) {
  for (const period of [2, 3]) {
    const start = history.length - 2 * period;
    if (start < 0) continue;
    const previousCycle = history.slice(start, start + period);
    if (!previousCycle.some((step) => step.canonicalSig === signature)) continue;
    if (previousCycle.every((step) => step.canonicalSig === signature)) continue;
    if (previousCycle.every((step, index) => sameOutcome(step, history[start + period + index]))) {
      return { period, steps: history.slice(start + period) };
    }
  }
  return null;
}

export function assessToolCall(ledger, {
  name, rawArgs, isReadOnlyShell, repeatLimit = 2, lookupRepeatLimit = 1, blindPaginationCap = 12,
}) {
  const call = normalizeToolCall(name, rawArgs, { isReadOnlyShell });
  const epoch = epochOf(ledger, call);
  const key = completionKey(call, epoch);
  const completed = ledger.completedByEpochSig.get(key);
  const assessment = { ...call, epoch, prior: completed?.count ?? 0 };
  const repeatedError = ledger.consecutiveSameError.get(key);
  if (repeatedError?.count >= ERROR_LIMIT) {
    return { ...assessment, decision: "repeated_error", reason: "identical_runtime_error", ...repeatedError };
  }

  const history = ledger.actionHistory;
  if (!ledger.activeStuckCycle) {
    const cycle = actionCycle(history, call.canonicalSig);
    if (cycle) {
      const stepsBySig = new Map(cycle.steps.map((step) => [step.canonicalSig, step]));
      ledger.activeStuckCycle = {
        period: cycle.period, signatures: new Set(stepsBySig.keys()), stepsBySig, startActionLen: history.length,
      };
    }
  }
  const stuckCycle = ledger.activeStuckCycle;
  if (stuckCycle?.signatures.has(call.canonicalSig)) {
    return {
      ...assessment, decision: "cycle_stuck", reason: "unchanged_cycle", period: stuckCycle.period,
      coveredBy: stuckCycle.stepsBySig.get(call.canonicalSig),
    };
  }

  if (call.isStatefulAction) {
    const latest = history.at(-1);
    if (latest?.canonicalSig === call.canonicalSig && latest.outcomeHash) {
      const limit = call.isPaginationNav && latest.blindAck && !latest.boundary ? Math.max(2, blindPaginationCap) : 2;
      if (latest.consecutiveOutcomes >= limit) {
        return {
          ...assessment, decision: "noop_stuck", reason: "identical_outcome_noop",
          prior: latest.consecutiveOutcomes, coveredBy: latest, boundary: latest.boundary,
        };
      }
    }
  } else {
    const priorHistory = completed?.historyOutcome;
    const canBroadenOmitted = call.searchSpec?.explicitDays === false
      && !completed?.seenOmittedDays
      && priorHistory?.hasHeader && priorHistory.explicitDays
      && priorHistory.hitCount === 0 && priorHistory.effectiveDays < HISTORY_BROADENED_DAYS;
    const narrowsBroadenedHits = call.searchSpec?.explicitDays === true
      && !completed?.seenExplicitDays
      && priorHistory?.broadened === true && priorHistory.hitCount > 0
      && call.searchSpec.days < priorHistory.effectiveDays;
    const limit = HISTORY_LOOKUPS.has(call.tool) ? lookupRepeatLimit : repeatLimit;
    if (completed && completed.count >= limit && !canBroadenOmitted && !narrowsBroadenedHits) {
      return { ...assessment, decision: "duplicate", reason: "same_epoch_signature", coveredBy: completed };
    }
    if (call.searchSpec?.kind === "history") {
      const coverage = historyCoverage(ledger, call.searchSpec, epoch);
      if (coverage) return { ...assessment, decision: "subsumed", ...coverage };
    }
  }
  return { ...assessment, decision: "allow" };
}

export function buildRedundancyBlockMessage(assessment, gate, { name, sig, args } = {}) {
  const tool = safeString(name ?? assessment.tool);
  const covered = assessment.coveredBy;
  const cached = covered ?? gate?.resultDigest?.get(assessment.canonicalSig ?? sig);
  const input = args ?? assessment.args;
  const query = input?.query ?? input?.text ?? input?.q;
  const subject = query ? `${tool} query=${safeJsonStringify(query)}` : tool;
  const source = covered ? `${safeString(covered.name)} ${clip(safeJsonStringify(covered.args), 160)}` : "";
  let explanation;
  switch (assessment.decision) {
    case "subsumed": {
      const outcome = covered?.historyOutcome;
      const scope = outcome ? `（${outcome.effectiveDays} 天，返回 ${outcome.hitCount} 条）` : "";
      const proof = {
        history_scope_covered: "之前的查询已覆盖本次的时间和条数范围",
        history_listing_covered: "之前的完整历史列表已覆盖本次查询的主机和时间范围",
        history_empty_superset: "之前在覆盖本次查询的范围内检索，确认没有命中",
      }[assessment.reason];
      explanation = `${subject}：${proof || "已有历史检索覆盖本次查询"}。依据 ${source}${scope}。`;
      break;
    }
    case "noop_stuck":
      explanation = `${subject} 连续 ${assessment.prior} 次返回相同结果${assessment.boundary ? "，工具报告已到边界或找不到目标" : ""}。先读取当前页面或目标状态，再决定下一步。`;
      break;
    case "cycle_stuck":
      explanation = `${subject} 将重复已执行两轮的 ${assessment.period} 步操作，每一步的返回结果都相同。请根据当前状态调整操作。`;
      break;
    case "repeated_error":
      explanation = `${subject} 连续 ${assessment.count} 次返回相同错误${assessment.error ? `（${clip(assessment.error, 360)}）` : ""}。修正错误原因后再重试。`;
      break;
    default:
      explanation = `${subject} 在当前状态下已用等效参数执行 ${assessment.prior} 次。请使用已有结果。`;
      break;
  }
  return [
    `已拦截重复工具调用：${explanation}`,
    cached?.summary && `上次结果摘要：${safeString(cached.summary)}`,
    cached?.handle && `完整结果 Handle=${safeString(cached.handle)}。可用 read_tool_page / search_tool_artifact 阅读。`,
  ].filter(Boolean).join(" ");
}
