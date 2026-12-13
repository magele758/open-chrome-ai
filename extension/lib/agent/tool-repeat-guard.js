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
};

const MUTATING_TOOLS = {
  dom: [
    "click", "trusted_click", "act_element", "fill", "trusted_type", "select_option",
    "set_checks", "press_key", "press_keys", "scroll_page", "hover", "drag_drop",
    "upload_file", "paste_into_page", "jev_next_action", "navigate_tab", "reload_tab",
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

function stableValue(value, omitNullKeys = false, ancestors = new Set()) {
  if (value === null || typeof value !== "object") return value;
  if (ancestors.has(value)) return null;
  ancestors.add(value);
  const sorted = Array.isArray(value)
    ? value.map((item) => stableValue(item, omitNullKeys, ancestors))
    : Object.fromEntries(Object.keys(value).sort()
      .filter((key) => !omitNullKeys || value[key] != null)
      .map((key) => [key, stableValue(value[key], omitNullKeys, ancestors)]));
  ancestors.delete(value);
  return sorted;
}

function compactSpace(value) {
  return String(value ?? "").trim().replace(/\s+/g, " ");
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

function boundedInt(value, fallback, max) {
  if (value == null || value === "") return fallback;
  const number = Number(value);
  return Number.isFinite(number) ? Math.min(max, Math.max(1, Math.trunc(number))) : fallback;
}

function paginationKeyOf(args) {
  const entries = PAGINATION_KEYS
    .filter((key) => Object.hasOwn(args, key) && (typeof args[key] !== "string" || args[key].trim()))
    .map((key) => [key, args[key]]);
  return entries.length ? JSON.stringify(Object.fromEntries(entries)) : "";
}

export function normalizeToolCall(name, rawArgs, { isReadOnlyShell } = {}) {
  const tool = String(name || "");
  const parsed = parseJson(rawArgs);
  const args = isObject(parsed) ? stableValue(parsed, true) : {};
  const paginationKey = paginationKeyOf(args);
  let searchSpec = null;

  if (tool === "search_history") {
    const hostPrefix = String(args.hostPrefix ?? "").trim().toLowerCase().replace(/^www\./, "");
    const defaultDays = hostPrefix ? 30 : 7;
    const days = boundedInt(args.days, defaultDays, 365);
    const maxResults = boundedInt(args.maxResults, 20, 100);
    const tokens = searchTokens(args.query);
    dropBlankArgs(args);
    args.query = tokens.queryTokens;
    if (hostPrefix) args.hostPrefix = hostPrefix;
    else delete args.hostPrefix;
    if (days === defaultDays) delete args.days;
    else args.days = days;
    if (maxResults === 20) delete args.maxResults;
    else args.maxResults = maxResults;
    searchSpec = { kind: "history", ...tokens, hostPrefix, days, maxResults, hasPagination: Boolean(paginationKey) };
  } else if (tool === "search_bookmarks") {
    const tokens = searchTokens(args.query);
    args.query = tokens.queryTokens;
    dropBlankArgs(args);
    searchSpec = { kind: "bookmarks", ...tokens };
  } else if (tool === "web_search") {
    args.query = searchText(args.text ?? args.query ?? args.q);
    delete args.text;
    delete args.q;
    if (args.newTab === true || args.newTab === "true") delete args.newTab;
  } else if (tool === "search_tool_artifact") {
    args.query = searchText(args.query);
    args.list = Boolean(args.list || !args.query);
    const handle = String(args.handle ?? "").trim();
    if (handle) args.handle = handle;
    else delete args.handle;
  } else if (tool === "run_shell") {
    for (const key of ["command", "cwd"]) {
      if (Object.hasOwn(args, key)) args[key] = String(args[key]).trim();
    }
  }

  const tabNumber = typeof args.tabId === "number" || typeof args.tabId === "string" ? Number(args.tabId) : NaN;
  const tabId = Number.isInteger(tabNumber) && tabNumber > 0 ? tabNumber : null;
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
    canonicalSig: `${tool}:${JSON.stringify(stableValue(args))}`,
    domain: readDomain ?? mutations[0] ?? "other",
    tabId,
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
    epochs: { dom: 0, domTabs: new Map(), tabs: 0, history: 0, bookmarks: 0, fs: 0, artifacts: 0, memory: 0, settings: 0, web: 0 },
    completedByEpochSig: new Map(),
    historyOutcomes: [],
    actionHistory: [],
    consecutiveSameError: new Map(),
    replayedResults: new Map(),
  };
}

function epochOf(ledger, call) {
  const { tool, domain, tabId, args } = call;
  const { epochs } = ledger;
  if (domain === "dom") return `${epochs.dom}:${tabId == null ? "*" : (epochs.domTabs.get(tabId) ?? 0)}`;
  if (tool === "read_tool_page" || (tool === "search_tool_artifact" && args.handle)) return "immutable";
  return epochs[domain] ?? 0;
}

function completionKey(call, epoch) {
  return JSON.stringify([call.domain, epoch, call.canonicalSig]);
}

export function noteArtifactArchived(ledger) {
  ledger.epochs.artifacts += 1;
}

function advanceEpochs(ledger, call) {
  if (!call.isStatefulAction) return;
  const { epochs } = ledger;
  for (const domain of MUTATION_DOMAINS.get(call.tool)) {
    if (domain === "dom" && call.tabId != null) {
      epochs.domTabs.set(call.tabId, (epochs.domTabs.get(call.tabId) ?? 0) + 1);
      if (call.tool !== "switch_tab" && call.tool !== "open_tab") continue;
    }
    epochs[domain] += 1;
    if (domain === "history") ledger.historyOutcomes.length = 0;
  }
}

function contentText(content) {
  if (content == null) return "";
  return typeof content === "string" ? content : JSON.stringify(stableValue(content)) ?? "";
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

export function outcomeFingerprint(content) {
  const text = archivePreview(contentText(content)).trim();
  if (!text) return "";
  const parsed = parseJson(text);
  const normalized = parsed === undefined ? compactSpace(text) : JSON.stringify(stableValue(parsed));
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
        || parsed.moved === false || parsed.notFound === true || /没有匹配元素/.test(parsed.error || ""),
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
  return JSON.stringify([String(id), call.canonicalSig, handle || outcomeFingerprint(text)]);
}

/** Pass the original output and its handle when the result was archived. */
export function recordToolOutcome(ledger, {
  name, rawArgs, ok, blocked, content, error, archived, handle, isReadOnlyShell, toolCallId, callId,
}) {
  if (blocked) return;
  const call = normalizeToolCall(name, rawArgs, { isReadOnlyShell });
  if (!ok) {
    const normalizedError = compactSpace(error?.message ?? error ?? content);
    const previous = ledger.consecutiveSameError.get(call.canonicalSig);
    const count = previous?.error === normalizedError ? previous.count + 1 : 1;
    ledger.consecutiveSameError.set(call.canonicalSig, { error: normalizedError, count });
    return;
  }
  ledger.consecutiveSameError.delete(call.canonicalSig);

  const text = contentText(content);
  const archiveHandle = handle || ARTIFACT_HANDLE.exec(text)?.[0] || "";
  const didArchive = archived ?? text.trimStart().startsWith(ARCHIVE_HEADER);
  const epoch = epochOf(ledger, call);
  const key = completionKey(call, epoch);
  const entry = {
    canonicalSig: call.canonicalSig,
    name: call.tool,
    args: call.args,
    summary: clip(archivePreview(text), 360),
    handle: archiveHandle,
    outcomeHash: outcomeFingerprint(text),
    domain: call.domain,
    epoch,
    historyOutcome: call.searchSpec?.kind === "history" ? parseHistoryOutcome(call.searchSpec, text) : null,
    count: (ledger.completedByEpochSig.get(key)?.count ?? 0) + 1,
  };
  ledger.completedByEpochSig.set(key, entry);
  if (entry.historyOutcome?.hasHeader && !entry.historyOutcome.hasPagination) ledger.historyOutcomes.push(entry);
  const previous = ledger.actionHistory.at(-1);
  const consecutiveOutcomes = previous && sameOutcome(previous, entry) ? previous.consecutiveOutcomes + 1 : 1;
  ledger.actionHistory.push({ ...entry, ...actionOutcomeFlags(text), consecutiveOutcomes });
  if (ledger.actionHistory.length > ACTION_HISTORY_LIMIT) ledger.actionHistory.shift();
  if (didArchive) noteArtifactArchived(ledger);
  advanceEpochs(ledger, call);

  const id = toolCallId ?? callId;
  if (id != null) {
    const replayKey = resultReplayKey(id, call, text, didArchive ? archiveHandle : "");
    ledger.replayedResults.set(replayKey, (ledger.replayedResults.get(replayKey) ?? 0) + 1);
  }
}

function replayFailed(result, text) {
  if (result.blocked || result.ok === false || result.isError || result.error) return true;
  return /^(?:已拦截|\[安全拦截\]|已达到单阶段历史\/书签检索上限|【已修补】)/.test(text)
    || /^(?:未授予权限。|当前未授权 \w+。|设置里关闭了本机命令。)/.test(text)
    || (result.ok !== true && /^(?:aborted$|unknown tool\b|(?:error|[a-z]+error):|执行失败|工具(?:执行)?失败|并行任务全部失败)/i.test(text));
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
      if (replayFailed(result, text.trimStart())) continue;

      const call = normalizeToolCall(input.name, input.rawArgs);
      const archived = result.archived ?? text.trimStart().startsWith(ARCHIVE_HEADER);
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

    const sameQuery = spec.queryTokens === prior.queryTokens;
    const prefixCovered = !prior.hostPrefix || spec.hostPrefix.startsWith(prior.hostPrefix);
    const listed = prior.queryTokens === "" && !prior.truncated && prefixCovered;
    const empty = prior.hitCount === 0 && !prior.truncated && prefixCovered && (!prior.queryTokens || sameQuery);
    const sameScope = sameQuery && spec.hostPrefix === prior.hostPrefix && (!prior.truncated || spec.maxResults <= prior.maxResults);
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
    if (start < 0 || history[start].canonicalSig !== signature) continue;
    const previousCycle = history.slice(start, start + period);
    if (previousCycle.every((step) => step.canonicalSig === signature)) continue;
    if (previousCycle.every((step, index) => sameOutcome(step, history[start + period + index]))) {
      return { period, coveredBy: history[start + period] };
    }
  }
  return null;
}

export function assessToolCall(ledger, {
  name, rawArgs, isReadOnlyShell, repeatLimit = 2, lookupRepeatLimit = 1, blindPaginationCap = 12,
}) {
  const call = normalizeToolCall(name, rawArgs, { isReadOnlyShell });
  const epoch = epochOf(ledger, call);
  const completed = ledger.completedByEpochSig.get(completionKey(call, epoch));
  const assessment = { ...call, epoch, prior: completed?.count ?? 0 };
  const repeatedError = ledger.consecutiveSameError.get(call.canonicalSig);
  if (repeatedError?.count >= ERROR_LIMIT) {
    return { ...assessment, decision: "repeated_error", reason: "identical_runtime_error", ...repeatedError };
  }

  if (call.isStatefulAction) {
    const history = ledger.actionHistory;
    const cycle = actionCycle(history, call.canonicalSig);
    if (cycle) return { ...assessment, decision: "cycle_stuck", reason: "unchanged_cycle", ...cycle };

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
    const limit = HISTORY_LOOKUPS.has(call.tool) ? lookupRepeatLimit : repeatLimit;
    if (completed && completed.count >= limit) {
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
  const tool = name ?? assessment.tool;
  const covered = assessment.coveredBy;
  const cached = covered ?? gate?.resultDigest?.get(assessment.canonicalSig ?? sig);
  const query = args?.query ?? args?.text ?? args?.q ?? assessment.args?.query;
  const subject = query ? `${tool} query=${JSON.stringify(query)}` : tool;
  const source = covered ? `${covered.name} ${clip(JSON.stringify(covered.args), 160)}` : "";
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
    cached?.summary && `上次结果摘要：${cached.summary}`,
    cached?.handle && `完整结果 Handle=${cached.handle}。可用 read_tool_page / search_tool_artifact 阅读。`,
  ].filter(Boolean).join(" ");
}
