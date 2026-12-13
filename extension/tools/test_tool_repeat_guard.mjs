import assert from "node:assert/strict";
import { test } from "node:test";
import {
  assessToolCall,
  buildRedundancyBlockMessage,
  canonicalToolSignature,
  createToolRepeatLedger,
  normalizeToolCall,
  noteArtifactArchived,
  outcomeFingerprint,
  parseHistoryOutcome,
  recordToolOutcome,
  seedToolRepeatLedger,
} from "../lib/agent/tool-repeat-guard.js";

function assess(ledger, name, rawArgs = {}, options = {}) {
  return assessToolCall(ledger, { name, rawArgs, ...options });
}

function record(ledger, name, rawArgs = {}, content = "ok", options = {}) {
  return recordToolOutcome(ledger, { name, rawArgs, content, ok: true, ...options });
}

function expectDecision(ledger, decision, name, args, options) {
  const result = assess(ledger, name, args, options);
  assert.equal(result.decision, decision, name);
  return result;
}

function exhaustRead(ledger, name, args = {}, { limit = 2, ...options } = {}) {
  for (let i = 0; i < limit; i += 1) {
    expectDecision(ledger, "allow", name, args, options);
    record(ledger, name, args, "sample", options);
  }
  expectDecision(ledger, "duplicate", name, args, options);
}

function historyContent({
  query = "coding agent", days = 90, hostPrefix = "", hitCount = 3, cap = 20,
  truncated = false, broadened = false,
} = {}) {
  const hostField = hostPrefix ? ` hostPrefix=${JSON.stringify(hostPrefix)}` : "";
  const broadenedField = broadened ? " broadenedFrom=7" : "";
  return `history query=${JSON.stringify(query)} days=${days}${hostField} returned=${hitCount} cap=${cap} truncated=${truncated} broadened=${broadened}${broadenedField}\nResult rows`;
}

function historyPair(id, name, rawArgs, content, resultMeta = {}) {
  return [
    { role: "assistant", tool_calls: [{ id, function: { name, arguments: JSON.stringify(rawArgs) } }] },
    { role: "tool", tool_call_id: id, content, ...resultMeta },
  ];
}

test("canonical signatures sort nested object keys, drop nullish keys, and keep array order", () => {
  const name = "collect_evidence";
  const input = { b: null, a: { z: undefined, b: [{ y: 2, nil: null, x: 1 }, false, 0], a: "A" } };
  const equivalent = '{"a":{"a":"A","b":[{"x":1,"y":2},false,0]}}';
  assert.equal(canonicalToolSignature(name, input), canonicalToolSignature(name, equivalent));
  assert.notEqual(canonicalToolSignature(name, input), canonicalToolSignature(name, { a: { a: "A", b: [0, false, { x: 1, y: 2 }] } }));
  assert.equal(input.b, null);
  assert.ok(Object.hasOwn(input.a, "z"));
  assert.doesNotThrow(() => normalizeToolCall(name, "{broken json"));
});

test("history signatures normalize query terms and hosts and retain existing default identities", () => {
  const name = "search_history";
  assert.equal(canonicalToolSignature(name, '{"query":"w"}'), canonicalToolSignature(name, '{"query":"w","maxResults":20,"days":7}'));
  assert.notEqual(canonicalToolSignature(name, '{"query":"w","maxResults":30}'), canonicalToolSignature(name, '{"query":"w"}'));
  assert.equal(canonicalToolSignature(name, { hostPrefix: "w", query: "w", days: 30 }), canonicalToolSignature(name, { hostPrefix: "w", query: "w" }));
  assert.notEqual(canonicalToolSignature(name, { hostPrefix: "w", query: "w", days: 7 }), canonicalToolSignature(name, { hostPrefix: "w", query: "w" }));
  assert.equal(canonicalToolSignature(name, {}), canonicalToolSignature(name, { query: " \t ", hostPrefix: " www." }));

  const first = normalizeToolCall(name, { query: " Coding\n Agent CODING ", hostPrefix: " WWW.Example ", page: 0 });
  assert.equal(first.canonicalSig, canonicalToolSignature(name, { query: "agent coding", hostPrefix: "example", page: 0 }));
  assert.notEqual(first.canonicalSig, canonicalToolSignature(name, { query: "agent coding", hostPrefix: "example" }));
  assert.deepEqual(first.searchSpec, {
    kind: "history", queryTokens: "agent coding", tokenList: ["agent", "coding"],
    hostPrefix: "example", days: 30, maxResults: 20, hasPagination: true,
  });
  const bounded = normalizeToolCall(name, { days: 999.7, maxResults: -4, cursor: " " }).searchSpec;
  assert.equal(bounded.days, 365);
  assert.equal(bounded.maxResults, 1);
  assert.equal(bounded.hasPagination, false);
  assert.equal(normalizeToolCall(name, { days: 8.9, maxResults: 1000 }).searchSpec.days, 8);
  assert.equal(normalizeToolCall(name, { days: 8.9, maxResults: 1000 }).searchSpec.maxResults, 100);
  assert.equal(normalizeToolCall(name, { days: "", maxResults: "bad" }).searchSpec.days, 7);
  assert.equal(normalizeToolCall(name, { days: "", maxResults: "bad" }).searchSpec.maxResults, 20);
});

test("bookmarks, web, artifacts and shell use their own argument semantics", () => {
  const bookmark = normalizeToolCall("search_bookmarks", { query: "  Coding Agent coding  ", folder: "" });
  assert.equal(bookmark.canonicalSig, canonicalToolSignature("search_bookmarks", { query: "agent coding" }));
  assert.deepEqual(bookmark.searchSpec, { kind: "bookmarks", queryTokens: "agent coding", tokenList: ["agent", "coding"] });

  const web = canonicalToolSignature("web_search", { text: " Cats\nDogs  ", newTab: true });
  assert.equal(web, canonicalToolSignature("web_search", { q: "cats dogs" }));
  assert.equal(web, canonicalToolSignature("web_search", { query: "Cats dogs" }));
  assert.notEqual(web, canonicalToolSignature("web_search", { query: "dogs cats" }));
  assert.notEqual(web, canonicalToolSignature("web_search", { query: "cats dogs", newTab: false }));
  for (const key of ["page", "offset", "cursor", "pageToken", "page_token", "nextToken", "after", "start", "skip", "before"]) {
    const paged = normalizeToolCall("web_search", { text: "cats dogs", [key]: 0 });
    assert.notEqual(web, paged.canonicalSig, key);
    assert.ok(paged.paginationKey, key);
  }

  const artifact = canonicalToolSignature("search_tool_artifact", { query: "  Build\n Log ", handle: " art_cached  " });
  assert.equal(artifact, canonicalToolSignature("search_tool_artifact", { query: "build log", handle: "art_cached", list: false }));
  assert.notEqual(artifact, canonicalToolSignature("search_tool_artifact", { query: "build log", handle: "art_cached", list: true }));
  assert.equal(canonicalToolSignature("search_tool_artifact", { query: " ", list: false }), canonicalToolSignature("search_tool_artifact", { query: "", list: true }));

  const shell = canonicalToolSignature("run_shell", { command: "  printf '%s' 'a  b' \n", cwd: " /tmp " });
  assert.equal(shell, canonicalToolSignature("run_shell", { command: "printf '%s' 'a  b'", cwd: "/tmp" }));
  assert.notEqual(shell, canonicalToolSignature("run_shell", { command: "printf '%s' 'a b'", cwd: "/tmp" }));
});

test("tab IDs are positive finite integers and pagination classification distinguishes ordinary clicks", () => {
  assert.equal(normalizeToolCall("extract_page", { tabId: 5 }).tabId, 5);
  for (const tabId of [undefined, null, 0, -2, 1.5, Infinity, NaN, "nonnumeric"]) {
    assert.equal(normalizeToolCall("extract_page", { tabId }).tabId, null);
  }
  const targets = [
    ["click", { selector: "#next" }],
    ["trusted_click", { text: "加载更多" }],
    ["act_element", { text: "翻页" }],
    ["scroll_page", {}],
    ["press_key", { key: "PageDown" }],
    ["press_keys", { key: "ArrowDown" }],
  ];
  for (const [name, args] of targets) assert.equal(normalizeToolCall(name, args).isPaginationNav, true, name);
  assert.equal(normalizeToolCall("click", { selector: "#submit" }).isPaginationNav, false);
});

const domains = [
  ["dom", ["extract_page", "extract_pages", "get_page_info", "get_links", "query_dom", "find_in_page", "list_controls",
    "snapshot_controls", "screenshot", "get_selection", "get_captions"],
  ["click", "trusted_click", "act_element", "fill", "trusted_type", "select_option", "set_checks", "press_key", "press_keys",
    "scroll_page", "hover", "drag_drop", "upload_file", "paste_into_page", "jev_next_action", "navigate_tab", "reload_tab",
    "switch_tab", "open_tab", "handle_dialog", "run_js"]],
  ["tabs", ["list_tabs", "get_active_tab", "list_tab_groups", "list_saved_tab_groups", "recently_closed_tabs"],
    ["open_tab", "close_tab", "switch_tab", "navigate_tab", "reload_tab", "create_window", "close_window", "move_tab", "pin_tab",
      "group_tabs", "ungroup_tabs", "update_tab_group", "collapse_tab_group", "save_tab_group", "restore_tab_group",
      "delete_saved_tab_group", "reopen_closed_tab"]],
  ["history", ["search_history"], ["open_tab", "navigate_tab", "reload_tab", "delete_history"]],
  ["bookmarks", ["search_bookmarks", "list_bookmarks"],
    ["add_bookmark", "create_bookmark", "remove_bookmark", "delete_bookmark", "update_bookmark", "move_bookmark"]],
  ["fs", ["read_file", "list_directory", "list_dir", "search_files", "list_downloads"],
    ["write_file", "edit_file", "delete_file", "move_file", "create_directory", "download_file", "save_file"]],
  ["artifacts", ["list_tool_artifacts", "search_tool_artifact"], []],
  ["memory", ["recall", "list_notes", "search_notes", "get_note"], ["remember", "save_note", "delete_note", "save_clip", "save_daily_note"]],
  ["settings", ["get_settings", "list_settings"], ["update_settings", "set_setting", "set_theme"]],
  ["web", ["web_search"], []],
];

test("each read and mutation belongs to the specified state domains", () => {
  for (const [domain, readers] of domains) {
    for (const name of readers) {
      const call = normalizeToolCall(name, {});
      assert.equal(call.domain, domain, name);
      assert.equal(call.isReadOnly || call.isLookup, true, name);
      assert.equal(call.isStatefulAction, false, name);
    }
  }
  const tools = new Set(domains.flatMap(([, , actions]) => actions));
  for (const name of tools) {
    const ledger = createToolRepeatLedger();
    const call = normalizeToolCall(name, {});
    assert.equal(call.isStatefulAction, true, name);
    record(ledger, name);
    for (const [domain, , actions] of domains) {
      assert.equal(ledger.epochs[domain], Number(actions.includes(name)), `${name} -> ${domain}`);
    }
  }
});

test("mutations refresh only affected read domains while history and tabs can change together", () => {
  const ledger = createToolRepeatLedger();
  const reads = [
    ["get_page_info", { tabId: 5 }],
    ["list_tabs", {}],
    ["search_history", { query: "agent" }, 1],
    ["search_bookmarks", { query: "agent" }, 1],
    ["read_file", { path: "note.md" }],
    ["recall", { key: "agent" }],
    ["list_settings", {}],
    ["web_search", { text: "agent" }],
  ];
  for (const [name, args, limit] of reads) exhaustRead(ledger, name, args, { limit });
  record(ledger, "navigate_tab", { tabId: 5, url: "https://example.test" });
  record(ledger, "write_file", { path: "note.md" });
  record(ledger, "remember", { key: "agent", value: "new" });
  record(ledger, "update_settings", { theme: "light" });
  record(ledger, "add_bookmark", { url: "https://example.test" });
  for (const [name, args] of reads) {
    expectDecision(ledger, name === "web_search" ? "duplicate" : "allow", name, args);
  }
});

test("DOM epochs isolate explicit tabs and react globally to active-tab mutations", () => {
  for (const globalName of ["click", "switch_tab", "open_tab"]) {
    const ledger = createToolRepeatLedger();
    const name = "extract_page";
    const first = { tabId: 3 };
    const second = { tabId: 8 };
    exhaustRead(ledger, name, first);
    exhaustRead(ledger, name, second);
    exhaustRead(ledger, name);
    record(ledger, "fill", { tabId: 3, value: "new" });
    assert.equal(ledger.epochs.dom, 0);
    assert.equal(ledger.epochs.domTabs.get(3), 1);
    assert.equal(ledger.epochs.domTabs.has(8), false);
    expectDecision(ledger, "allow", name, first);
    expectDecision(ledger, "duplicate", name, second);
    expectDecision(ledger, "duplicate", name);
    record(ledger, globalName, globalName === "click" ? {} : { tabId: 3 });
    assert.equal(ledger.epochs.dom, 1);
    expectDecision(ledger, "allow", name, first);
    expectDecision(ledger, "allow", name, second);
    expectDecision(ledger, "allow", name);
  }
});

test("shell callback distinguishes read-only completions from filesystem mutations", () => {
  const ledger = createToolRepeatLedger();
  const isReadOnlyShell = (command) => command === "cat note.md";
  const options = { isReadOnlyShell };
  const read = { command: " cat note.md " };
  const write = { command: "touch note.md" };
  exhaustRead(ledger, "run_shell", read, options);
  assert.equal(ledger.epochs.fs, 0);
  assert.equal(normalizeToolCall("run_shell", write, options).isStatefulAction, true);
  record(ledger, "run_shell", write, "wrote", options);
  assert.equal(ledger.epochs.fs, 1);
  expectDecision(ledger, "allow", "run_shell", read, options);
});

test("only mutable artifact lookups refresh when new results are archived", () => {
  const ledger = createToolRepeatLedger();
  const reads = [
    ["list_tool_artifacts", {}],
    ["search_tool_artifact", { query: "build" }],
    ["search_tool_artifact", { query: "build", handle: "art_cached" }],
    ["read_tool_page", { handle: "art_cached", page: 1 }],
  ];
  for (const [name, args] of reads) exhaustRead(ledger, name, args);
  noteArtifactArchived(ledger);
  assert.equal(ledger.epochs.artifacts, 1);
  for (const [name, args] of reads) expectDecision(ledger, args.handle ? "duplicate" : "allow", name, args);

  record(ledger, "extract_page", {}, "完整结果 Handle=art_new", { archived: true });
  assert.equal(ledger.epochs.artifacts, 2);
  expectDecision(ledger, "duplicate", "read_tool_page", reads[3][1]);
});

test("history headers report effective days and mock output cannot prove completeness", () => {
  const spec = normalizeToolCall("search_history", { query: "agent" }).searchSpec;
  const outcome = parseHistoryOutcome(spec, historyContent({ days: 90, hitCount: 0, broadened: true }));
  assert.equal(outcome.effectiveDays, 90);
  assert.equal(outcome.hitCount, 0);
  assert.equal(outcome.truncated, false);
  assert.equal(outcome.broadened, true);

  const misleading = parseHistoryOutcome(spec, historyContent({
    query: 'agent days=999 returned=0 truncated=true broadened=false', days: 60, hitCount: 4, broadened: true,
  }));
  assert.equal(misleading.effectiveDays, 60);
  assert.equal(misleading.hitCount, 4);
  assert.equal(misleading.truncated, false);
  assert.equal(misleading.broadened, true);

  for (const [text, hitCount] of [["", 0], ["[]", 0], ['{"returned":0}', 0], ["some mock results", null]]) {
    const mock = parseHistoryOutcome(spec, text);
    assert.equal(mock.effectiveDays, 7, text);
    assert.equal(mock.truncated, true, text);
    assert.equal(mock.hitCount, hitCount, text);
  }
});

test("history S1 covers a narrower same-query window and respects cap when truncated", () => {
  for (const truncated of [false, true]) {
    const ledger = createToolRepeatLedger();
    const prior = { query: "coding agent", hostPrefix: "example", days: 60, maxResults: 10 };
    record(ledger, "search_history", prior, historyContent({
      hostPrefix: "example", days: 60, cap: 10, hitCount: truncated ? 10 : 3, truncated,
    }));
    const narrow = { query: "AGENT Coding coding", hostPrefix: "WWW.EXAMPLE", days: 30, maxResults: 5 };
    const covered = expectDecision(ledger, "subsumed", "search_history", narrow);
    assert.equal(covered.reason, "history_scope_covered");
    assert.equal(covered.coveredBy.canonicalSig, canonicalToolSignature("search_history", prior));
    expectDecision(ledger, truncated ? "allow" : "subsumed", "search_history", { ...narrow, maxResults: 25 });
    expectDecision(ledger, "allow", "search_history", { ...narrow, days: 61 });
    expectDecision(ledger, "allow", "search_history", { ...narrow, hostPrefix: "elsewhere" });
    expectDecision(ledger, "allow", "search_history", { ...narrow, cursor: "next" });
  }
});

test("history S2 covers narrower hosts and queries only after a complete listing", () => {
  for (const hostPrefix of ["", "ex"]) {
    for (const truncated of [false, true]) {
      const ledger = createToolRepeatLedger();
      record(ledger, "search_history", { query: "", days: 90, hostPrefix }, historyContent({
        query: "", days: 90, hostPrefix, truncated, hitCount: truncated ? 20 : 3,
      }));
      const next = { query: "topic", days: 7, hostPrefix: "example", maxResults: 35 };
      const result = expectDecision(ledger, truncated ? "allow" : "subsumed", "search_history", next);
      if (!truncated) assert.equal(result.reason, "history_listing_covered");
      expectDecision(ledger, "allow", "search_history", { ...next, days: 91 });
      if (hostPrefix) expectDecision(ledger, "allow", "search_history", { ...next, hostPrefix: "" });
    }
  }
});

test("history S3 uses the broadened zero-hit scope and keeps multi-word union searches open", () => {
  const ledger = createToolRepeatLedger();
  const name = "search_history";
  record(ledger, name, { query: "claude", hostPrefix: "ex" }, historyContent({
    query: "claude", hostPrefix: "ex", days: 90, hitCount: 0, broadened: true,
  }));
  const next = { query: "Claude", hostPrefix: "example", days: 85, maxResults: 70 };
  assert.equal(expectDecision(ledger, "subsumed", name, next).reason, "history_empty_superset");
  expectDecision(ledger, "allow", name, { ...next, days: 91 });
  expectDecision(ledger, "allow", name, { ...next, query: "claude plan" });
  expectDecision(ledger, "allow", name, { ...next, query: "" });
  expectDecision(ledger, "allow", name, { ...next, hostPrefix: "other" });
  record(ledger, "reload_tab", { tabId: 8 });
  expectDecision(ledger, "allow", name, next);
});

test("paginated and mock results cannot prove a complete history listing", () => {
  const name = "search_history";
  const next = { query: "agent", hostPrefix: "example", days: 10, maxResults: 80 };
  const paginated = createToolRepeatLedger();
  const prior = { query: "", hostPrefix: "ex", days: 90, page: 2 };
  record(paginated, name, prior, historyContent({ query: "", hostPrefix: "ex", days: 90 }));
  expectDecision(paginated, "allow", name, next);
  expectDecision(paginated, "duplicate", name, prior);

  const mocked = createToolRepeatLedger();
  record(mocked, name, { query: "", hostPrefix: "ex", days: 90 }, '{"results":[]}');
  expectDecision(mocked, "allow", name, next);
});

test("history and bookmarks default to one run while web and custom tools default to two", () => {
  const ledger = createToolRepeatLedger();
  for (const name of ["search_history", "search_bookmarks"]) exhaustRead(ledger, name, { query: "agent" }, { limit: 1 });
  for (const name of ["web_search", "collect_evidence"]) exhaustRead(ledger, name, { query: "agent" });
  exhaustRead(ledger, "search_history", { query: "dogs" }, { limit: 2, lookupRepeatLimit: 2 });
  exhaustRead(ledger, "web_search", { text: "dogs" }, { limit: 1, repeatLimit: 1 });
});

test("blocked calls and runtime errors do not consume duplicate or mutation budgets", () => {
  const ledger = createToolRepeatLedger();
  const name = "navigate_tab";
  const args = { tabId: 2, url: "https://example.test/" };
  record(ledger, name, args, "blocked", { blocked: true, archived: true });
  record(ledger, name, args, "timeout", { ok: false, archived: true });
  assert.equal(ledger.completedByEpochSig.size, 0);
  assert.equal(ledger.actionHistory.length, 0);
  assert.equal(ledger.epochs.domTabs.size, 0);
  assert.equal(ledger.epochs.tabs, 0);
  assert.equal(ledger.epochs.history, 0);
  assert.equal(ledger.epochs.artifacts, 0);
  expectDecision(ledger, "allow", name, args);
});

test("repeated deterministic errors block only after three matching failures for the same signature", () => {
  const ledger = createToolRepeatLedger();
  const name = "read_file";
  const args = { path: "note.md" };
  for (let i = 0; i < 2; i += 1) {
    record(ledger, name, args, "temporary timeout", { ok: false });
    expectDecision(ledger, "allow", name, args);
  }
  record(ledger, name, args, "", { ok: false, error: new Error("invalid  path") });
  record(ledger, name, args, "", { ok: false, error: new Error("  invalid path ") });
  expectDecision(ledger, "allow", name, args);
  record(ledger, name, args, "", { ok: false, error: new Error("invalid path") });
  const result = expectDecision(ledger, "repeated_error", name, args);
  assert.match(buildRedundancyBlockMessage(result, null, { name, sig: canonicalToolSignature(name, args), args }), /invalid\s+path/);
  expectDecision(ledger, "allow", name, { path: "different.md" });
  assert.equal(ledger.completedByEpochSig.size, 0);
  record(ledger, name, args, "found");
  expectDecision(ledger, "allow", name, args);
});

test("history seeding is idempotent, respects result order and survives a compacted history", () => {
  const ledger = createToolRepeatLedger();
  const history = [
    ...historyPair("history-old", "search_history", { query: "agent" }, "old hits"),
    ...historyPair("navigate", "navigate_tab", { tabId: 2, url: "https://example.test" }, "navigated"),
    ...historyPair("history-new", "search_history", { query: "agent" }, "new hits"),
    ...historyPair("blocked", "delete_history", {}, "已拦截重复工具调用：delete_history"),
    ...historyPair("denied", "delete_history", {}, "未授予权限。请在设置中授权。"),
    ...historyPair("shell-disabled", "run_shell", { command: "touch note.md" }, "设置里关闭了本机命令。"),
    ...historyPair("failed", "write_file", { path: "note.md" }, "temporary error", { ok: false }),
    ...historyPair("blocked-with-status", "write_file", { path: "note.md" }, "blocked", { blocked: true }),
    ...historyPair("unanswered", "delete_history", {}, "unused").slice(0, 1),
    { role: "tool", tool_call_id: "no-call", content: "orphan" },
  ];
  seedToolRepeatLedger(ledger, history);
  seedToolRepeatLedger(ledger, structuredClone(history.slice(2)));
  assert.equal(ledger.epochs.history, 1);
  assert.equal(ledger.epochs.fs, 0);
  assert.equal(ledger.actionHistory.length, 3);
  const compacted = [{ role: "user", content: "Summary replacing all completed tool turns" }];
  seedToolRepeatLedger(ledger, compacted);
  expectDecision(ledger, "duplicate", "search_history", { query: "agent" });
  const recent = historyPair("write", "write_file", { path: "note.md" }, "written");
  seedToolRepeatLedger(ledger, [...compacted, ...recent]);
  seedToolRepeatLedger(ledger, recent);
  assert.equal(ledger.epochs.fs, 1);
  assert.equal(ledger.actionHistory.length, 4);
});

test("folded replay preserves explicit result status and recognizes recorded tool calls", () => {
  const ledger = createToolRepeatLedger();
  const name = "run_shell";
  const rawArgs = { command: "cat note.md" };
  const isReadOnlyShell = (command) => command === rawArgs.command;
  record(ledger, name, rawArgs, "contents", { isReadOnlyShell, toolCallId: "read" });
  const history = [
    { role: "assistant", parts: [
      { type: "tool_call", toolCallId: "read", name, input: rawArgs },
      { type: "tool_call", toolCallId: "failed", name: "write_file", input: { path: "note.md" } },
      { type: "tool_call", toolCallId: "blocked", name: "delete_history", input: {} },
    ] },
    { role: "tool", parts: [
      { type: "tool_result", toolCallId: "read", ok: true, content: "contents" },
      { type: "tool_result", toolCallId: "failed", ok: false, content: "ECONNRESET" },
      { type: "tool_result", toolCallId: "blocked", ok: true, content: "已拦截：请改用只读工具" },
    ] },
  ];
  seedToolRepeatLedger(ledger, history, { isReadOnlyShell });
  assert.equal(ledger.actionHistory.length, 1);
  assert.equal(ledger.epochs.fs, 0);
  assert.equal(ledger.epochs.history, 0);
  expectDecision(ledger, "allow", name, rawArgs, { isReadOnlyShell });
  expectDecision(ledger, "duplicate", name, rawArgs, { isReadOnlyShell, repeatLimit: 1 });
});

test("outcome fingerprints normalize plain text and JSON keys while distinguishing progress", () => {
  assert.equal(outcomeFingerprint(null), "");
  assert.equal(outcomeFingerprint(" \n "), "");
  const hash = outcomeFingerprint("page 1\nloaded");
  assert.ok(hash);
  assert.equal(hash, outcomeFingerprint("  page 1\r\nloaded "));
  assert.equal(hash, outcomeFingerprint("page  1 loaded"));
  assert.notEqual(hash, outcomeFingerprint("page 2\nloaded"));
  assert.equal(outcomeFingerprint('{"page": 1, "ok": true}'), outcomeFingerprint({ ok: true, page: 1 }));
  assert.notEqual(outcomeFingerprint({ text: "a  b" }), outcomeFingerprint({ text: "a b" }));
});

test("ordinary stateful actions stop on the third equal consecutive outcome", () => {
  const ledger = createToolRepeatLedger();
  const name = "click";
  const args = { selector: "#submit" };
  record(ledger, name, args, "submitted");
  expectDecision(ledger, "allow", name, args);
  record(ledger, name, args, "submitted");
  const stuck = expectDecision(ledger, "noop_stuck", name, args);
  assert.equal(stuck.reason, "identical_outcome_noop");
  expectDecision(ledger, "allow", name, { selector: "#cancel" });
});

test("blind pagination obeys its cap and explicit boundaries stop on the third call", () => {
  const name = "click";
  const args = { selector: ".next-page" };
  const acknowledgments = [
    [name, args, "ok"],
    [name, args, { ok: true, action: "click", match: { text: "Next (ok: false)" }, count: 1, url: "https://example.test/", frameId: 1 }],
    ["trusted_click", args, { ok: true, action: "left_click", at: { x: 400, y: 600 }, match: { text: "Next" } }],
    ["press_key", { key: "PageDown" }, { ok: true, action: "press_key", key: "PageDown", focusSource: "body" }],
  ];
  for (const [tool, input, ack] of acknowledgments) {
    const ledger = createToolRepeatLedger();
    for (let i = 0; i < 12; i += 1) {
      expectDecision(ledger, "allow", tool, input);
      record(ledger, tool, input, ack);
    }
    expectDecision(ledger, "noop_stuck", tool, input);
  }

  for (const blindPaginationCap of [4, 70]) {
    const capped = createToolRepeatLedger();
    for (let i = 0; i < blindPaginationCap; i += 1) {
      expectDecision(capped, "allow", name, args, { blindPaginationCap });
      record(capped, name, args, "ok");
    }
    expectDecision(capped, "noop_stuck", name, args, { blindPaginationCap });
  }

  for (const content of ['{"atBottom":true}', "atBottom", '{"ok":false}', "没有匹配元素", '{"atEnd":true}', '{"moved":false}']) {
    const boundary = createToolRepeatLedger();
    record(boundary, "scroll_page", {}, content);
    expectDecision(boundary, "allow", "scroll_page");
    record(boundary, "scroll_page", {}, content);
    expectDecision(boundary, "noop_stuck", "scroll_page");
  }
});

test("changing action or observation outcomes support more than 20 pages", () => {
  for (const observation of [false, true]) {
    const ledger = createToolRepeatLedger();
    const name = observation ? "click" : "scroll_page";
    const args = observation ? { selector: ".next-page" } : { y: 800 };
    for (let page = 1; page <= 25; page += 1) {
      expectDecision(ledger, "allow", name, args);
      record(ledger, name, args, observation ? "ok" : `scrollY=${page * 800}`);
      if (observation) {
        expectDecision(ledger, "allow", "extract_page");
        record(ledger, "extract_page", {}, `PAGE ${page}`);
      }
    }
  }
});

test("identical two- and three-step cycles stop at the first repeated step", () => {
  const name = "click";
  const args = { selector: ".next-page" };
  for (const length of [2, 3]) {
    for (const advancing of [false, true]) {
      const ledger = createToolRepeatLedger();
      const rounds = advancing ? 25 : 2;
      for (let i = 1; i <= rounds; i += 1) {
        expectDecision(ledger, "allow", name, args);
        record(ledger, name, args, advancing ? `Clicked page ${i}` : "ok");
        if (length === 3) {
          expectDecision(ledger, "allow", "get_page_info");
          record(ledger, "get_page_info", {}, "title");
        }
        expectDecision(ledger, "allow", "extract_page");
        record(ledger, "extract_page", {}, advancing ? `PAGE ${i}` : "PAGE_LAST");
      }
      const result = expectDecision(ledger, advancing ? "allow" : "cycle_stuck", name, args);
      if (!advancing) assert.equal(result.reason, "unchanged_cycle");
    }
  }
});

test("action history stays bounded without forgetting completed executions", () => {
  const ledger = createToolRepeatLedger();
  record(ledger, "search_bookmarks", { query: "agent" }, "bookmarks");
  for (let i = 0; i < 100; i += 1) record(ledger, "collect_evidence", { i }, `evidence ${i}`);
  assert.ok(ledger.actionHistory.length < 100);
  assert.equal(ledger.actionHistory.at(-1).canonicalSig, canonicalToolSignature("collect_evidence", { i: 99 }));
  expectDecision(ledger, "duplicate", "search_bookmarks", { query: "agent" });
});

test("redundancy messages identify the decision and reuse the covering result and artifact", () => {
  const messageFor = (ledger, decision, name, args) => {
    const assessment = expectDecision(ledger, decision, name, args);
    const message = buildRedundancyBlockMessage(assessment, null, { name, sig: canonicalToolSignature(name, args), args });
    assert.match(message, /^已拦截重复工具调用/);
    return message;
  };
  const ledger = createToolRepeatLedger();
  const name = "search_history";
  const wide = { query: "agent", days: 90 };
  const narrow = { query: "agent", days: 7 };
  record(ledger, name, wide, `${historyContent({ query: "agent", days: 90 })}\nCached summary for agent. Handle=art_cached_agent`);
  const duplicate = messageFor(ledger, "duplicate", name, wide);
  const subsumed = messageFor(ledger, "subsumed", name, narrow);
  for (const message of [duplicate, subsumed]) {
    assert.match(message, /search_history/);
    assert.match(message, /Cached summary for agent/);
    assert.match(message, /art_cached_agent/);
  }
  assert.notEqual(duplicate, subsumed);

  const action = "fill";
  const args = { selector: "input", value: "agent" };
  record(ledger, action, args, "unchanged");
  record(ledger, action, args, "unchanged");
  const noop = messageFor(ledger, "noop_stuck", action, args);
  const cycling = createToolRepeatLedger();
  for (let i = 0; i < 2; i += 1) {
    record(cycling, action, args, "unchanged");
    record(cycling, "extract_page", {}, "unchanged");
  }
  const cycle = messageFor(cycling, "cycle_stuck", action, args);
  assert.notEqual(noop, cycle);
});
