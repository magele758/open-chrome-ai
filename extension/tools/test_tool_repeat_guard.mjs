import assert from "node:assert/strict";
import { test } from "node:test";
import {
  assessToolCall,
  buildRedundancyBlockMessage,
  canonicalToolSignature,
  createToolRepeatLedger,
  didLastOutcomeChange,
  isTransientOrFailedToolOutput,
  normalizeToolCall,
  noteArtifactArchived,
  outcomeFingerprint,
  parseHistoryOutcome,
  recordToolOutcome,
  safeJsonStringify,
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

test("argument normalization, fingerprints and block messages handle cyclic objects and shadowed toString", () => {
  const query = { toString: 5 };
  const cyclic = { query };
  cyclic.self = cyclic;
  assert.equal(safeJsonStringify(cyclic), '{"query":{"toString":5},"self":null}');
  assert.equal(outcomeFingerprint(cyclic), outcomeFingerprint(safeJsonStringify(cyclic)));
  assert.equal(normalizeToolCall("search_history", '{"query":{"toString":5}}').searchSpec.queryTokens, '{"tostring":5}');
  assert.equal(normalizeToolCall("search_history", { hostPrefix: query }).searchSpec.hostPrefix, '{"tostring":5}');
  assert.equal(normalizeToolCall("search_tool_artifact", { handle: cyclic }).args.handle, safeJsonStringify(cyclic));
  assert.deepEqual(normalizeToolCall("run_shell", { command: query, cwd: query }).args, {
    command: '{"toString":5}', cwd: '{"toString":5}',
  });
  assert.equal(normalizeToolCall(query, {}).tool, '{"toString":5}');
  for (const value of [false, 0, 10n]) {
    assert.equal(normalizeToolCall("web_search", { text: value }).args.text, String(value));
  }

  const message = buildRedundancyBlockMessage({
    decision: "subsumed", prior: 1, tool: "search_history",
    coveredBy: { name: "search_history", args: cyclic, summary: "cached" },
  }, null, { args: { query: cyclic } });
  assert.match(message, /query=.*"self":null/);
  assert.match(message, /cached/);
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
    hostPrefix: "example", days: 30, explicitDays: false, maxResults: 20, hasPagination: true,
  });
  const bounded = normalizeToolCall(name, { days: 999.7, maxResults: -4, cursor: " " }).searchSpec;
  assert.equal(bounded.days, 365);
  assert.equal(bounded.maxResults, 1);
  assert.equal(bounded.hasPagination, false);
  assert.equal(normalizeToolCall(name, { days: 8.9, maxResults: 1000 }).searchSpec.days, 8);
  assert.equal(normalizeToolCall(name, { days: 8.9, maxResults: 1000 }).searchSpec.maxResults, 100);
  assert.equal(normalizeToolCall(name, { days: "", maxResults: "bad" }).searchSpec.days, 7);
  assert.equal(normalizeToolCall(name, { days: "", maxResults: "bad" }).searchSpec.maxResults, 20);
  assert.equal(bounded.explicitDays, true);
  for (const days of [null, "", "bad", Infinity]) {
    assert.equal(normalizeToolCall(name, { days }).searchSpec.explicitDays, false, String(days));
  }
});

test("bookmarks, web, artifacts and shell use their own argument semantics", () => {
  const bookmark = normalizeToolCall("search_bookmarks", { query: "  Coding Agent coding  ", folder: "" });
  assert.equal(bookmark.canonicalSig, canonicalToolSignature("search_bookmarks", { query: "agent coding" }));
  assert.deepEqual(bookmark.searchSpec, { kind: "bookmarks", queryTokens: "agent coding", tokenList: ["agent", "coding"] });

  const web = canonicalToolSignature("web_search", { text: " Cats\nDogs  ", newTab: true });
  assert.equal(web, canonicalToolSignature("web_search", { text: "cats dogs" }));
  assert.notEqual(web, canonicalToolSignature("web_search", { q: "cats dogs" }));
  assert.notEqual(web, canonicalToolSignature("web_search", { query: "Cats dogs" }));
  assert.notEqual(web, canonicalToolSignature("web_search", { text: "dogs cats" }));
  assert.notEqual(web, canonicalToolSignature("web_search", { text: "cats dogs", newTab: false }));
  assert.deepEqual(normalizeToolCall("web_search", { text: " Cats  Dogs ", query: " Birds ", q: " Fish ", newTab: "true" }).args, {
    text: "cats dogs", query: "birds", q: "fish",
  });
  const ledger = createToolRepeatLedger();
  exhaustRead(ledger, "web_search", { text: "cats dogs" }, { repeatLimit: 1, limit: 1 });
  expectDecision(ledger, "allow", "web_search", { q: "cats dogs" }, { repeatLimit: 1 });
  expectDecision(ledger, "allow", "web_search", { query: "cats dogs" }, { repeatLimit: 1 });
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
  assert.deepEqual(normalizeToolCall("extract_pages", { tabIds: [9, 5, 9, 0, -2, 1.5, Infinity, NaN, "bad"] }).tabIds, [5, 9]);
  assert.equal(normalizeToolCall("extract_pages", { tabIds: "5,9" }).tabIds, null);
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
    "scroll_page", "hover", "drag_drop", "input_batch", "upload_file", "paste_into_page", "jev_next_action", "jev_run_task", "navigate_tab", "reload_tab",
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
    ["web_search", { text: "agent" }],
    ["get_page_info", { tabId: 5 }],
    ["list_tabs", {}],
    ["search_history", { query: "agent" }, 1],
    ["search_bookmarks", { query: "agent" }, 1],
    ["read_file", { path: "note.md" }],
    ["recall", { key: "agent" }],
    ["list_settings", {}],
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
    const first = { tabId: 5 };
    const second = { tabId: 9 };
    exhaustRead(ledger, name, first);
    exhaustRead(ledger, name, second);
    exhaustRead(ledger, name);
    record(ledger, "click", { tabId: 5, selector: "#submit" });
    assert.equal(ledger.epochs.dom, 0);
    assert.equal(ledger.epochs.domAny, 1);
    assert.equal(ledger.epochs.domTabs.get(5), 1);
    assert.equal(ledger.epochs.domTabs.has(9), false);
    expectDecision(ledger, "allow", name, first);
    expectDecision(ledger, "duplicate", name, second);
    expectDecision(ledger, "allow", name);
    record(ledger, globalName, globalName === "click" ? {} : first);
    assert.equal(ledger.epochs.dom, 1);
    assert.equal(ledger.epochs.domAny, 2);
    expectDecision(ledger, "allow", name, first);
    expectDecision(ledger, "allow", name, second);
    expectDecision(ledger, "allow", name);
  }
});

test("multi-tab reads refresh for member tabs and global mutations", () => {
  const ledger = createToolRepeatLedger();
  const name = "extract_pages";
  const tabs = { tabIds: [5, 9] };
  const otherTabs = { tabIds: [5, 7] };
  const firstTab = { tabId: 5 };
  exhaustRead(ledger, name, tabs);
  exhaustRead(ledger, name, otherTabs);
  exhaustRead(ledger, "extract_page", firstTab);
  record(ledger, "click", { tabId: 9, selector: "#submit" });
  expectDecision(ledger, "allow", name, tabs);
  expectDecision(ledger, "duplicate", name, otherTabs);
  expectDecision(ledger, "duplicate", "extract_page", firstTab);

  exhaustRead(ledger, name, tabs);
  record(ledger, "click", { tabId: 5, selector: "#submit" });
  expectDecision(ledger, "allow", name, tabs);
  expectDecision(ledger, "allow", name, otherTabs);

  exhaustRead(ledger, name, tabs);
  record(ledger, "switch_tab", { tabId: 7 });
  expectDecision(ledger, "allow", name, tabs);
});

test("web search refreshes history, tabs, and the DOM when replacing the current tab", () => {
  for (const newTab of [undefined, true, "true", false, "false"]) {
    const ledger = createToolRepeatLedger();
    const opensTab = newTab !== false && newTab !== "false";
    const historyArgs = { query: "agent", days: 90 };
    const narrow = { query: "agent", days: 7 };
    exhaustRead(ledger, "list_tabs");
    exhaustRead(ledger, "extract_page");
    record(ledger, "search_history", historyArgs, historyContent({ query: "agent" }));
    expectDecision(ledger, "subsumed", "search_history", narrow);

    record(ledger, "web_search", { text: "agent", newTab }, "search executed");
    expectDecision(ledger, "allow", "list_tabs");
    expectDecision(ledger, opensTab ? "duplicate" : "allow", "extract_page");
    expectDecision(ledger, "allow", "search_history", historyArgs);
    expectDecision(ledger, "allow", "search_history", narrow);
    assert.equal(ledger.historyOutcomes.length, 0);
    assert.equal(ledger.epochs.tabs, 1);
    assert.equal(ledger.epochs.dom, opensTab ? 0 : 1);
    assert.equal(ledger.epochs.domAny, opensTab ? 0 : 1);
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
  const listWithHandle = { list: true, query: "build", handle: "art_cached" };
  const reads = [
    ["list_tool_artifacts", {}],
    ["search_tool_artifact", { query: "build" }],
    ["search_tool_artifact", { query: "build", handle: "art_cached" }],
    ["read_tool_page", { handle: "art_cached", page: 1 }],
    ["search_tool_artifact", listWithHandle],
  ];
  for (const [name, args] of reads) exhaustRead(ledger, name, args);
  noteArtifactArchived(ledger);
  assert.equal(ledger.epochs.artifacts, 1);
  for (const [name, args] of reads) expectDecision(ledger, args.handle && !args.list ? "duplicate" : "allow", name, args);

  exhaustRead(ledger, "search_tool_artifact", listWithHandle);
  record(ledger, "extract_page", {}, "完整结果 Handle=art_new", { archived: true });
  assert.equal(ledger.epochs.artifacts, 2);
  expectDecision(ledger, "duplicate", "read_tool_page", reads[3][1]);
  expectDecision(ledger, "allow", "search_tool_artifact", listWithHandle);
});

test("history headers report effective days and mock output cannot prove completeness", () => {
  const spec = normalizeToolCall("search_history", { query: "agent" }).searchSpec;
  const outcome = parseHistoryOutcome(spec, historyContent({ days: 90, hitCount: 0, broadened: true }));
  assert.equal(outcome.effectiveDays, 90);
  assert.equal(outcome.explicitDays, false);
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

test("history S1 covers a narrower host-scoped window with a complete result", () => {
  for (const truncated of [false, true]) {
    const ledger = createToolRepeatLedger();
    const prior = { query: "coding agent", hostPrefix: "example", days: 60, maxResults: 10 };
    record(ledger, "search_history", prior, historyContent({
      hostPrefix: "example", days: 60, cap: 10, hitCount: truncated ? 10 : 3, truncated,
    }));
    const narrow = { query: "AGENT Coding coding", hostPrefix: "WWW.EXAMPLE", days: 30, maxResults: 5 };
    const covered = expectDecision(ledger, truncated ? "allow" : "subsumed", "search_history", narrow);
    if (!truncated) {
      assert.equal(covered.reason, "history_scope_covered");
      assert.equal(covered.coveredBy.canonicalSig, canonicalToolSignature("search_history", prior));
    }
    expectDecision(ledger, truncated ? "allow" : "subsumed", "search_history", { ...narrow, maxResults: 25 });
    expectDecision(ledger, "allow", "search_history", { ...narrow, days: 61 });
    expectDecision(ledger, "allow", "search_history", { ...narrow, hostPrefix: "elsewhere" });
    expectDecision(ledger, "allow", "search_history", { ...narrow, cursor: "next" });
  }
});

test("a complete wide multi-term history result cannot cover a window that may use per-term fallback", () => {
  const ledger = createToolRepeatLedger();
  const name = "search_history";
  const prior = { query: "coding agent", days: 90 };
  record(ledger, name, prior, historyContent({ days: 90, hitCount: 3 }));
  expectDecision(ledger, "allow", name, { ...prior, days: 7 });
  expectDecision(ledger, "subsumed", name, { ...prior, maxResults: 25 });

  const empty = createToolRepeatLedger();
  record(empty, name, prior, historyContent({ days: 90, hitCount: 0 }));
  expectDecision(empty, "subsumed", name, { ...prior, days: 7 });
});

test("truncated multi-term history results cannot cover a smaller time window or result cap", () => {
  const ledger = createToolRepeatLedger();
  const name = "search_history";
  const prior = { query: "coding agent", days: 90, maxResults: 3 };
  record(ledger, name, prior, historyContent({ days: 90, hitCount: 3, cap: 3, truncated: true }));
  expectDecision(ledger, "allow", name, { ...prior, maxResults: 2 });
  expectDecision(ledger, "allow", name, { ...prior, days: 7 });

  const singleTerm = { ...prior, query: "agent" };
  record(ledger, name, singleTerm, historyContent({ query: "agent", days: 90, hitCount: 3, cap: 3, truncated: true }));
  expectDecision(ledger, "subsumed", name, { ...singleTerm, maxResults: 2 });
  expectDecision(ledger, "allow", name, { ...singleTerm, maxResults: 4 });
  expectDecision(ledger, "allow", name, { ...singleTerm, days: 7 });
});

test("an omitted history window can broaden after an explicit seven-day search had zero hits", () => {
  const ledger = createToolRepeatLedger();
  const name = "search_history";
  const explicit = { query: "agent", days: 7 };
  const omitted = { query: "agent" };
  const zero = historyContent({ query: "agent", days: 7, hitCount: 0 });
  assert.equal(canonicalToolSignature(name, explicit), canonicalToolSignature(name, omitted));
  assert.equal(parseHistoryOutcome(explicit, zero).explicitDays, true);
  record(ledger, name, explicit, zero);
  expectDecision(ledger, "duplicate", name, explicit);
  expectDecision(ledger, "allow", name, omitted);
  expectDecision(ledger, "allow", name, { ...omitted, maxResults: 10 });

  record(ledger, name, omitted, historyContent({ query: "agent", days: 90, hitCount: 0, broadened: true }));
  expectDecision(ledger, "duplicate", name, omitted);
  expectDecision(ledger, "subsumed", name, { ...omitted, maxResults: 10 });

  const withHits = createToolRepeatLedger();
  record(withHits, name, explicit, historyContent({ query: "agent", days: 7, hitCount: 1 }));
  expectDecision(withHits, "duplicate", name, omitted);
  expectDecision(withHits, "subsumed", name, { ...omitted, maxResults: 10 });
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
  exhaustRead(ledger, "web_search", { text: "agent" });
  exhaustRead(ledger, "collect_evidence", { query: "agent" });
  exhaustRead(ledger, "search_history", { query: "dogs" }, { limit: 2, lookupRepeatLimit: 2 });
  exhaustRead(ledger, "web_search", { text: "dogs" }, { limit: 1, repeatLimit: 1 });
});

test("blocked calls and runtime errors do not consume duplicate or mutation budgets", () => {
  const ledger = createToolRepeatLedger();
  const name = "navigate_tab";
  const args = { tabId: 2, url: "https://example.test/" };
  record(ledger, name, args, "blocked", { blocked: true, archived: true });
  assert.equal(ledger.epochs.artifacts, 0);
  record(ledger, name, args, "timeout", { ok: false, archived: true });
  assert.equal(ledger.completedByEpochSig.size, 0);
  assert.equal(ledger.actionHistory.length, 0);
  assert.equal(ledger.epochs.domTabs.size, 0);
  assert.equal(ledger.epochs.tabs, 0);
  assert.equal(ledger.epochs.history, 0);
  assert.equal(ledger.epochs.artifacts, 1);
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

test("writing a missing file opens a fresh retry budget after three ENOENT failures", () => {
  const ledger = createToolRepeatLedger();
  const name = "read_file";
  const args = { path: "note.md" };
  for (let i = 0; i < 3; i += 1) {
    expectDecision(ledger, "allow", name, args);
    record(ledger, name, args, "ENOENT: note.md", { ok: false });
  }
  expectDecision(ledger, "repeated_error", name, args);
  record(ledger, "write_file", args, "written");
  expectDecision(ledger, "allow", name, args, { repeatLimit: 1 });
  record(ledger, name, args, "contents");
  expectDecision(ledger, "duplicate", name, args, { repeatLimit: 1 });
});

test("shell timeouts and invalid web searches spend no completion budget or mutation epochs", () => {
  const ledger = createToolRepeatLedger();
  const shellArgs = { command: "example-command" };
  const timeout = "exit ? · 超时 · 800ms\n\n(无输出)";
  const webArgs = { q: "agent" };
  const emptySearch = "搜索词不能为空。";
  assert.equal(isTransientOrFailedToolOutput(timeout, { ok: true }), true);
  assert.equal(isTransientOrFailedToolOutput(emptySearch, { ok: true }), true);
  record(ledger, "run_shell", shellArgs, timeout);
  record(ledger, "web_search", webArgs, emptySearch);
  assert.equal(ledger.completedByEpochSig.size, 0);
  assert.equal(ledger.actionHistory.length, 0);
  assert.equal(ledger.epochs.fs, 0);
  assert.equal(ledger.epochs.history, 0);
  assert.equal(ledger.epochs.tabs, 0);
  expectDecision(ledger, "allow", "web_search", { text: "agent" }, { repeatLimit: 1 });
});

test("replaying untyped validation and timeout results preserves retry budgets", () => {
  const ledger = createToolRepeatLedger();
  const shellArgs = { command: "example-command" };
  const queryArgs = { q: "agent" };
  const readArgs = { path: "note.md" };
  const shortTimeout = "temporary connection timeout";
  const article = "An article about connection timeout and how a client responds. ".repeat(10);
  const archivedTimeout = "【工具结果 · 已归档为分页本地文档】\nHandle=art_timeout\n\n前瞻预览：\nexit ? · 超时 · 800ms\n\n…";
  assert.equal(isTransientOrFailedToolOutput(shortTimeout), true);
  assert.equal(isTransientOrFailedToolOutput(shortTimeout, { ok: true }), false);
  assert.equal(isTransientOrFailedToolOutput(article), false);

  seedToolRepeatLedger(ledger, [
    ...historyPair("shell-timeout", "run_shell", shellArgs, "exit ? · 超时 · 800ms\n\n(无输出)"),
    ...historyPair("archived-shell-timeout", "run_shell", shellArgs, archivedTimeout, { ok: true }),
    ...historyPair("web-validation", "web_search", queryArgs, "搜索词不能为空。"),
    ...historyPair("connection-timeout", "read_file", readArgs, shortTimeout),
    ...historyPair("long-article", "extract_page", {}, article),
    ...historyPair("confirmed-content", "extract_page", { tabId: 5 }, shortTimeout, { ok: true }),
    ...historyPair("confirmed-prefix", "read_file", { path: "report.md" }, "Error: recorded example", { ok: true }),
  ]);
  assert.equal(ledger.epochs.fs, 0);
  assert.equal(ledger.epochs.tabs, 0);
  assert.equal(ledger.epochs.artifacts, 1);
  expectDecision(ledger, "allow", "web_search", queryArgs, { repeatLimit: 1 });
  expectDecision(ledger, "allow", "read_file", readArgs, { repeatLimit: 1 });
  expectDecision(ledger, "duplicate", "read_file", { path: "report.md" }, { repeatLimit: 1 });
  expectDecision(ledger, "duplicate", "extract_page", {}, { repeatLimit: 1 });
  expectDecision(ledger, "duplicate", "extract_page", { tabId: 5 }, { repeatLimit: 1 });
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

test("identical two- and three-step cycles block every member after exactly two rounds", () => {
  const click = ["click", { selector: ".next-page" }, "clicked"];
  const extract = ["extract_page", {}, "PAGE_LAST"];
  const info = ["get_page_info", {}, "last page title"];
  const outside = ["collect_evidence", { query: "pagination" }];
  for (const steps of [[click, extract], [click, info, extract]]) {
    const ledger = createToolRepeatLedger();
    for (let i = 0; i < 2; i += 1) {
      for (const [name, args, output] of steps) {
        expectDecision(ledger, "allow", name, args);
        record(ledger, name, args, output);
      }
    }
    assert.equal(ledger.actionHistory.length, steps.length * 2);

    // Check an observation first, then assess the remaining calls without recording any result.
    for (const [name, args, output] of [extract, ...steps.slice(0, -1)]) {
      const blocked = expectDecision(ledger, "cycle_stuck", name, args);
      assert.equal(blocked.reason, "unchanged_cycle");
      assert.equal(blocked.period, steps.length);
      assert.equal(blocked.coveredBy.outcomeHash, outcomeFingerprint(output));
    }
    expectDecision(ledger, "allow", ...outside);
    record(ledger, ...outside, "failed", { ok: false });
    record(ledger, ...outside, "blocked", { blocked: true });
    for (const [name, args] of steps) {
      expectDecision(ledger, "cycle_stuck", name, args);
      record(ledger, name, args, "blocked", { blocked: true });
    }
    assert.equal(ledger.actionHistory.length, steps.length * 2);

    record(ledger, ...outside, "new evidence");
    expectDecision(ledger, "allow", ...click.slice(0, 2));
  }
});

test("last outcome progress compares each signature with its own most recent successful result", () => {
  const ledger = createToolRepeatLedger();
  const name = "extract_page";
  const first = { tabId: 5 };
  const second = { tabId: 9 };
  assert.equal(didLastOutcomeChange(ledger), false);
  record(ledger, name, first, "PAGE 1");
  assert.equal(didLastOutcomeChange(ledger), true);
  record(ledger, name, second, "PAGE 1");
  assert.equal(didLastOutcomeChange(ledger), true);
  record(ledger, name, first, "  PAGE   1  ");
  assert.equal(didLastOutcomeChange(ledger), false);
  record(ledger, name, first, "PAGE 2");
  assert.equal(didLastOutcomeChange(ledger), true);
  record(ledger, name, second, "failed", { ok: false });
  assert.equal(didLastOutcomeChange(ledger), false);
  record(ledger, name, second, "PAGE 1");
  assert.equal(didLastOutcomeChange(ledger), false);
  record(ledger, name, second, "PAGE 2");
  assert.equal(didLastOutcomeChange(ledger), true);
  record(ledger, name, first, "blocked", { blocked: true });
  assert.equal(didLastOutcomeChange(ledger), false);
});

test("two- and three-step cycle detection distinguishes identical and changing outcomes", () => {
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

test("6000-nested arrays in args or outcomes never throw RangeError", () => {
  const deepJson = "[".repeat(6000) + "]".repeat(6000);
  const deepObjJson = `{"payload":${deepJson}}`;
  const deepArray = JSON.parse(deepJson);
  const serialized = safeJsonStringify(deepArray);
  assert.ok(serialized.includes("[MaxDepth]"));
  assert.doesNotThrow(() => JSON.parse(serialized));

  const callArr = normalizeToolCall("extract_page", deepJson);
  assert.equal(callArr.tool, "extract_page");
  const callObj = normalizeToolCall("extract_page", deepObjJson);
  assert.ok(callObj.canonicalSig.includes("[MaxDepth]"));

  const fp = outcomeFingerprint(deepJson);
  assert.ok(fp.length > 0);
  const ledger = createToolRepeatLedger();
  assert.equal(assess(ledger, "extract_page", deepObjJson).decision, "allow");
  assert.doesNotThrow(() => record(ledger, "extract_page", deepObjJson, deepJson));
  assert.equal(assess(ledger, "extract_page", deepObjJson, { repeatLimit: 1 }).decision, "duplicate");

  let dag = [1];
  for (let i = 0; i < 30; i += 1) dag = [dag, dag];
  const dagSerialized = safeJsonStringify(dag);
  assert.ok(dagSerialized.includes("[MaxNodes]"));
  assert.doesNotThrow(() => JSON.parse(dagSerialized));

  const throwingDays = {};
  Object.defineProperty(throwingDays, "days", {
    enumerable: true,
    get() { throw new Error("boom"); },
  });
  assert.doesNotThrow(() => normalizeToolCall("search_history", throwingDays));
  assert.equal(normalizeToolCall("search_history", throwingDays).searchSpec.explicitDays, false);
});

test("archived timed-out shell output advances artifacts epoch live and on resumed seeding idempotently", () => {
  const listArgs = { list: true, handle: "art_old" };
  const shellArgs = { command: "rg slow" };
  const rawTimeout = `exit null · 超时 · 30000ms\n${"line\n".repeat(1500)}`;
  const archivedPreview = `【工具结果 · 已归档为分页本地文档】\n文档句柄 (Handle): \`art_timeout_resume\`\n\n前瞻预览：\nexit null · 超时 · 30000ms\nline`;

  const live = createToolRepeatLedger();
  exhaustRead(live, "search_tool_artifact", listArgs);
  recordToolOutcome(live, {
    name: "run_shell",
    rawArgs: shellArgs,
    ok: false,
    blocked: false,
    content: rawTimeout,
    error: "exit null · 超时 · 30000ms",
    archived: true,
    handle: "art_timeout_resume",
    toolCallId: "sh-timeout-1",
  });
  assert.equal(live.epochs.artifacts, 1);
  assert.equal(live.epochs.fs, 0);
  expectDecision(live, "allow", "search_tool_artifact", listArgs);

  const history = [
    ...historyPair("art-1", "search_tool_artifact", listArgs, "list-1"),
    ...historyPair("art-2", "search_tool_artifact", listArgs, "list-2"),
    ...historyPair("sh-timeout-1", "run_shell", shellArgs, archivedPreview),
  ];
  // Re-seeding the live ledger with the same toolCallId/handle must not double-bump artifacts.
  seedToolRepeatLedger(live, history);
  assert.equal(live.epochs.artifacts, 1);

  // Resuming into a fresh ledger must still advance artifacts once (and idempotently on re-seed).
  const resumed = createToolRepeatLedger();
  seedToolRepeatLedger(resumed, history);
  assert.equal(resumed.epochs.artifacts, 1);
  assert.equal(resumed.epochs.fs, 0);
  expectDecision(resumed, "allow", "search_tool_artifact", listArgs);
  seedToolRepeatLedger(resumed, history);
  assert.equal(resumed.epochs.artifacts, 1);

  // Archived soft-blocked output must not replay as a completed shell mutation.
  const archivedBlocked = createToolRepeatLedger();
  seedToolRepeatLedger(archivedBlocked, [
    ...historyPair("sh-blk-1", "run_shell", shellArgs, "【工具结果 · 已归档为分页本地文档】\n文档句柄 (Handle): `art_blk_1`\n\n前瞻预览：\n已拦截：禁止执行"),
  ]);
  assert.equal(archivedBlocked.completedByEpochSig.size, 0);
  assert.equal(archivedBlocked.epochs.fs, 0);
  assert.equal(archivedBlocked.epochs.artifacts, 1);

  // Completed native exit headers mentioning timeout/ETIMEDOUT are not transient failures, while Native Host transport timeouts are.
  assert.equal(isTransientOrFailedToolOutput("exit 0 · 12ms · cwd /repo\n\nstdout:\nsrc/net.js:42: const timeout = 5000;", { ok: false }), false);
  assert.equal(isTransientOrFailedToolOutput("exit 0 · 15ms · cwd /repo\n\nstdout:\nsrc/http.js:12: ETIMEDOUT", { ok: false }), false);
  assert.equal(isTransientOrFailedToolOutput("Native Host 超时（65s）", { ok: true }), true);
  assert.equal(isTransientOrFailedToolOutput("Native Host 超时（65s）", { ok: false }), true);
});

test("broadened default 90-day search with older hits does not block subsequent explicit days: 7 search", () => {
  const ledger = createToolRepeatLedger();
  const name = "search_history";
  const omitted = { query: "foo" };
  const explicit7 = { query: "foo", days: 7 };
  assert.equal(canonicalToolSignature(name, omitted), canonicalToolSignature(name, explicit7));

  record(ledger, name, omitted, historyContent({ query: "foo", days: 90, hitCount: 1, broadened: true }));
  expectDecision(ledger, "allow", name, explicit7);
  expectDecision(ledger, "allow", name, { query: "foo", days: 7, maxResults: 10 });
  expectDecision(ledger, "duplicate", name, omitted);
  expectDecision(ledger, "subsumed", name, { query: "foo", days: 90 });

  record(ledger, name, explicit7, historyContent({ query: "foo", days: 7, hitCount: 0, broadened: false }));
  expectDecision(ledger, "duplicate", name, explicit7);
  expectDecision(ledger, "duplicate", name, omitted);

  // Truncated broadened 90-day search -> explicit days=7 -> omitted repeat must stay blocked (no ping-pong escape).
  const truncatedLedger = createToolRepeatLedger();
  record(truncatedLedger, name, omitted, historyContent({ query: "foo", days: 90, hitCount: 20, cap: 20, truncated: true, broadened: true }));
  expectDecision(truncatedLedger, "allow", name, explicit7);
  record(truncatedLedger, name, explicit7, historyContent({ query: "foo", days: 7, hitCount: 0, broadened: false }));
  expectDecision(truncatedLedger, "duplicate", name, omitted);
  expectDecision(truncatedLedger, "duplicate", name, explicit7);

  // Broadened complete listing (query="") still subsumes unrelated queries with explicit days, while allowing same-query narrowing.
  const listingLedger = createToolRepeatLedger();
  record(listingLedger, name, { query: "" }, historyContent({ query: "", days: 90, hitCount: 3, truncated: false, broadened: true }));
  assert.equal(expectDecision(listingLedger, "subsumed", name, { query: "foo", days: 7 }).reason, "history_listing_covered");
  expectDecision(listingLedger, "allow", name, { query: "", days: 7 });
});
