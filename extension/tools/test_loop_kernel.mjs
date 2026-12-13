import assert from "node:assert/strict";
import {
  CHROME_LAST_TURN_FALLBACK,
  CHROME_LAST_TURN_NUDGE,
  createKernelAgentLoop,
  LOOP_ENGINE_ID,
  MAX_TURNS,
  resolveMaxTurns,
} from "../lib/agent/loop-kernel.js";
import { createAgentLoop } from "../lib/agent/loop.js";
import { canonicalToolSignature } from "../lib/agent/shell-policy.js";
import { estimateTokens } from "../lib/openai.js";

function countLastTurnNudges(messages) {
  return messages.map((m) => m.content).join("\n").split(CHROME_LAST_TURN_NUDGE).length - 1;
}

const events = [];
const modelOutput = [];
const toolOutput = [];
let outputBeforeTools;
const loop = createKernelAgentLoop({
  maxTurns: 4,
  systemPrompt: "test",
  tools: [
    {
      name: "extract_page",
      description: "extract",
      parameters: { type: "object", properties: {} },
      execute: async () => {
        outputBeforeTools = modelOutput.length;
        return "PAGE_OK";
      },
    },
  ],
  model: {
    async runTurn({ messages, onToolCallOutput }) {
      const last = messages[messages.length - 1];
      if (last.role === "tool" || (last.role === "user" && String(last.content).includes("PAGE_OK"))) {
        return {
          content: `FINAL:${String(last.content).includes("PAGE_OK") ? "PAGE_OK" : last.content}`,
          toolCalls: [], finishReason: "stop", usage: { promptTokens: 99, completionTokens: 12 },
        };
      }
      onToolCallOutput?.(2);
      return {
        content: "",
        finishReason: "tool_calls",
        toolCalls: [{ id: "c1", name: "extract_page", arguments: "{}" }],
      };
    },
  },
});

const out = await loop.run("总结此页", {
  onEvent: (ev) => events.push(ev.type + (ev.name ? `:${ev.name}` : "")),
  onToolCallOutput: (tokens) => toolOutput.push(tokens),
  onModelOutput: (sample) => modelOutput.push(sample),
});

assert.equal(out.engine, LOOP_ENGINE_ID);
assert.equal(out.reason, "stop");
assert.match(out.text, /FINAL:PAGE_OK/);
assert.ok(events.includes("tools_done:extract_page"));
assert.deepEqual(toolOutput, [2]);
assert.equal(outputBeforeTools, 1, "a completed model sample is visible before the tool runs");
assert.deepEqual(modelOutput.map(({ tokens, estimated }) => ({ tokens, estimated })), [
  { tokens: estimateTokens("extract_page{}"), estimated: true },
  { tokens: 12, estimated: false },
]);
assert.ok(modelOutput.every(({ durationMs }) => Number.isFinite(durationMs) && durationMs >= 0));
assert.equal(out.metrics.outputTokens, 12, "live telemetry does not replace usage accounting");
console.log("PASS kernel basic tool then answer", out.reason, events.filter((e) => e.startsWith("tools_")));

const deltas = [];
const emptyTools = createKernelAgentLoop({
  maxTurns: 2,
  systemPrompt: "test",
  tools: undefined,
  model: {
    async runTurn({ onTextDelta, tools }) {
      if (tools && tools.length) throw new Error("expected no tools");
      onTextDelta?.("直出");
      return { content: "直出", toolCalls: [], finishReason: "stop" };
    },
  },
});
const plain = await emptyTools.run("你好", { onTextDelta: (d) => deltas.push(d) });
assert.equal(plain.reason, "stop");
assert.equal(plain.text, "直出");
assert.equal(deltas.join(""), "直出");
console.log("PASS kernel plain text");

let executions = 0;
let modelCalls = 0;
const boundaryEvents = [];
const boundary = createKernelAgentLoop({
  maxTurns: 3,
  systemPrompt: "Summarize the page.",
  tools: [{ name: "extract_page", execute: async () => { executions += 1; return `ARTICLE_EVIDENCE_${executions}`; } }],
  model: {
    async runTurn({ messages, tools }) {
      modelCalls += 1;
      if (modelCalls < 3) {
        return { content: "Looking for more.", toolCalls: [{ id: `b${modelCalls}`, name: "extract_page", arguments: "{}" }] };
      }
      assert.equal(tools.length, 0);
      assert.ok(messages.every((m) => m.role !== "tool" && !m.tool_calls));
      assert.ok(messages.some((m) => String(m.content).includes("ARTICLE_EVIDENCE_2")));
      assert.match(messages.at(-1).content, /最后一轮/);
      assert.equal(countLastTurnNudges(messages), 1);
      assert.match(messages.at(-1).content, /工具结果摘要[\s\S]*ARTICLE_EVIDENCE_2/);
      return { content: "Summary from the available evidence.", usage: { promptTokens: 10, completionTokens: 5 } };
    },
  },
});
const bounded = await boundary.run("Summarize", { onEvent: (e) => boundaryEvents.push(e) });
assert.equal(modelCalls, 3);
assert.equal(executions, 2);
assert.equal(bounded.reason, "max_turns");
assert.equal(bounded.text, "Summary from the available evidence.");
assert.equal(bounded.metrics.totalTokens, 15);
assert.equal(bounded.history.at(-1).content, bounded.text);
assert.equal(boundaryEvents.at(-1).done, true);
console.log("PASS kernel last-turn reservation");

for (const broken of [{ content: "", toolCalls: [] }, { content: "I will keep searching.", toolCalls: [{ name: "extract_page", arguments: "{}" }] }]) {
  const forced = await createKernelAgentLoop({
    maxTurns: 1,
    systemPrompt: "test",
    tools: [{ name: "extract_page", execute: () => { throw new Error("must not run"); } }],
    model: { runTurn: async () => broken },
  }).run("summarize");
  assert.match(forced.text, /尚未得到可交付的完整回答/);
  assert.equal(forced.history.at(-1).tool_calls, undefined);
  assert.equal(forced.traceSteps.some((s) => s.type === "tool_exec"), false);
}
console.log("PASS kernel last-turn fallback copy");

{
  const reasoning = "Private reasoning on the reserved last turn.";
  const completed = [];
  const forced = await createKernelAgentLoop({
    maxTurns: 1,
    systemPrompt: "test",
    tools: [{ name: "extract_page", execute: () => { throw new Error("must not run"); } }],
    model: {
      async runTurn({ tools }) {
        assert.equal(tools.length, 0);
        return { reasoning, content: "", toolCalls: [] };
      },
    },
  }).run("Summarize", {
    onEvent: (event) => { if (event.type === "model_done") completed.push(event); },
  });
  assert.equal(forced.reason, "max_turns");
  assert.equal(forced.text, CHROME_LAST_TURN_FALLBACK);
  assert.equal(forced.reasoning, reasoning);
  assert.equal(forced.history.at(-1).content, CHROME_LAST_TURN_FALLBACK);
  assert.deepEqual(completed.map(({ content, reasoning }) => ({ content, reasoning })), [
    { content: CHROME_LAST_TURN_FALLBACK, reasoning },
  ]);
}
console.log("PASS kernel keeps reasoning private on the reserved last turn");

const abort = new AbortController();
abort.abort();
const stopped = await boundary.run("stop", { signal: abort.signal });
assert.equal(stopped.reason, "abort");
assert.equal(modelCalls, 3);
console.log("PASS kernel abort");

assert.equal(resolveMaxTurns(), MAX_TURNS);
assert.equal(resolveMaxTurns(0), Infinity);

let uncappedCalls = 0;
const uncapped = createKernelAgentLoop({
  maxTurns: 0,
  systemPrompt: "test",
  tools: [{ name: "extract_page", execute: async () => "OK" }],
  model: {
    async runTurn({ tools }) {
      uncappedCalls += 1;
      if (uncappedCalls < 15) {
        assert.ok(tools.length, "unlimited must keep tools open");
        return { content: "", toolCalls: [{ id: `u${uncappedCalls}`, name: "extract_page", arguments: JSON.stringify({ page: uncappedCalls }) }] };
      }
      return { content: "done after 15", toolCalls: [] };
    },
  },
});
const free = await uncapped.run("go");
assert.equal(free.reason, "stop");
assert.equal(free.text, "done after 15");
assert.equal(uncappedCalls, 15);
console.log("PASS kernel unlimited turns");

let repeatExec = 0;
const repeatTools = [];
const repeater = createKernelAgentLoop({
  maxTurns: 0,
  systemPrompt: "test",
  tools: [{ name: "extract_page", execute: async () => { repeatExec += 1; return "PAGE"; } }],
  model: {
    async runTurn({ tools }) {
      const repeatTurns = repeatTools.push(tools.length);
      if (repeatTurns >= 4) return { content: "done", toolCalls: [] };
      return { content: "", toolCalls: [{ id: `r${repeatTurns}`, name: "extract_page", arguments: "{}" }] };
    },
  },
});
const repeated = await repeater.run("again");
assert.equal(repeatExec, 2, "third identical call must not execute");
assert.equal(repeated.history.filter((m) => m.role === "tool" && /重复/.test(m.content || "")).length, 1);
assert.deepEqual(repeatTools, [1, 1, 1, 0]);
assert.ok(repeated.traceSteps.some((step) => step.forceAnswerReason === "verbatim_repetition"));
console.log("PASS kernel repeat tool-call circuit breaker");

let openTurns = 0;
let sawForcedClose = false;
const opener = createKernelAgentLoop({
  maxTurns: 0,
  systemPrompt: "test",
  tools: [{ name: "run_shell", execute: async () => { throw new Error("open must not run"); } }],
  model: {
    async runTurn({ tools }) {
      openTurns += 1;
      if (openTurns >= 4) {
        assert.equal(tools.length, 0, "blocked shell streak must close tools");
        sawForcedClose = true;
        return { content: "ok I will stop", toolCalls: [] };
      }
      return { content: "", toolCalls: [{ id: `o${openTurns}`, name: "run_shell", arguments: JSON.stringify({ command: `open /tmp/dir${openTurns}` }) }] };
    },
  },
});
const opened = await opener.run("看一下目录");
assert.equal(sawForcedClose, true);
assert.ok(opened.history.filter((m) => m.role === "tool" && /已拦截/.test(m.content || "")).length >= 3);
console.log("PASS kernel blocked open streak");

let hitlDenied = 0;
let hitlTurns = 0;
const hitl = createKernelAgentLoop({
  maxTurns: 3,
  systemPrompt: "test",
  tools: [{ name: "run_shell", execute: async () => { throw new Error("must not run after deny"); } }],
  interceptToolCall: async () => {
    hitlDenied += 1;
    return { allow: false, reason: "[安全拦截] 用户拒绝" };
  },
  model: {
    async runTurn({ tools }) {
      hitlTurns += 1;
      if (!tools.length || hitlTurns >= 2) return { content: "已按拦截结果作答", toolCalls: [] };
      return { content: "", toolCalls: [{ id: "h1", name: "run_shell", arguments: JSON.stringify({ command: "ls" }) }] };
    },
  },
});
const blocked = await hitl.run("列目录");
assert.equal(hitlDenied, 1);
assert.equal(blocked.traceSteps.some((s) => s.type === "tool_exec"), false);
assert.ok(blocked.history.some((m) => m.role === "tool" && /拦截|拒绝/.test(m.content || "")));
assert.match(blocked.text, /作答/);
console.log("PASS kernel HITL intercept stays on chrome host");

const seenTools = [];
const named = createKernelAgentLoop({
  maxTurns: 2,
  systemPrompt: "test",
  tools: [
    { name: "extract_page", execute: async () => "PAGE" },
    { name: "run_shell", execute: async () => "SHELL" },
  ],
  model: {
    async runTurn({ tools }) {
      seenTools.push((tools || []).map((t) => t.function?.name || t.name));
      if (seenTools.length === 1) {
        return { content: "", toolCalls: [{ id: "n1", name: "extract_page", arguments: "{}" }] };
      }
      return { content: "ok", toolCalls: [] };
    },
  },
});
const namedOut = await named.run("总结");
assert.deepEqual(seenTools[0].sort(), ["extract_page", "run_shell"]);
assert.equal(namedOut.text, "ok");
assert.ok(!JSON.stringify(seenTools).includes("bash"));
assert.ok(!JSON.stringify(seenTools).includes("browser_"));
console.log("PASS kernel exposes only chrome host tools");

function modelCall(id, name, args = {}) {
  return { id, name, arguments: JSON.stringify(args) };
}

function exposedNames(tools) {
  return tools.map((t) => t.function.name).sort();
}

{
  const maxAttempts = 2 + 16;
  let executions = 0;
  let turns = 0;
  let closedAt;
  const result = await createKernelAgentLoop({
    maxTurns: 0,
    systemPrompt: "test",
    tools: [{ name: "extract_page", execute: async () => { executions += 1; return "PAGE"; } }],
    model: {
      async runTurn({ tools }) {
        turns += 1;
        if (!tools.length) {
          closedAt = turns;
          return { content: "Stopped duplicate extraction." };
        }
        if (turns > maxAttempts) return { content: "The model stopped requesting duplicates." };
        return {
          // Vary the prose so closing tools depends on duplicate blocks, not a repeated fingerprint.
          content: `Extraction attempt ${turns}.`,
          toolCalls: [modelCall(`duplicate-${turns}`, "extract_page")],
        };
      },
    },
  }).run("Extract the page");
  assert.ok(closedAt <= 5, `duplicate extract_page must close tools within five turns, closed at ${closedAt}`);
  assert.equal(executions, 2);
  assert.equal(result.history.filter((m) => m.role === "tool" && /已拦截重复工具调用/.test(m.content)).length, 2);
  assert.ok(result.traceSteps.some((step) => step.forceAnswerReason === "consecutive_blocked_turns"));
  assert.equal(result.reason, "stop");
  assert.equal(result.text, "Stopped duplicate extraction.");
}
console.log("PASS kernel closes non-lookup duplicate extraction within five turns");

for (const { name, rounds, responses, wave } of [
  {
    name: "scroll_page down",
    rounds: 6,
    responses: { scroll_page: ({ direction }, round) => `Scrolled ${direction} to page ${round}.` },
    wave: () => [["scroll_page", { direction: "down" }]],
  },
  {
    name: "click next page then extract",
    rounds: 6,
    responses: {
      click: ({ selector }, round) => `Clicked ${selector} to open page ${round}.`,
      extract_page: (_args, round) => `Page ${round} contents.`,
    },
    wave: () => [["click", { selector: ".next-page" }], ["extract_page", {}]],
  },
  {
    name: "web_search pages",
    rounds: 8,
    responses: {
      web_search: ({ text, page }) => ({
        text,
        page,
        results: [{ title: `Trace ${page}`, url: `https://example.test/traces/${page}` }],
      }),
    },
    wave: (page) => [["web_search", { text: "agent traces", page }]],
  },
  {
    name: "read_tool_page pages",
    rounds: 8,
    responses: { read_tool_page: ({ handle, page }) => `Page ${page} of ${handle}.` },
    wave: (page) => [["read_tool_page", { handle: "art_p", page }]],
  },
]) {
  const waves = Array.from({ length: rounds }, (_, i) => wave(i + 1));
  const executed = [];
  const toolCounts = [];
  const answer = `Completed ${rounds} rounds of ${name}.`;
  const result = await createKernelAgentLoop({
    maxTurns: 0,
    systemPrompt: "test",
    tools: Object.entries(responses).map(([toolName, response]) => ({
      name: toolName,
      async execute(args) {
        executed.push([toolName, args]);
        return response(args, toolCounts.length);
      },
    })),
    model: {
      async runTurn({ tools }) {
        const turn = toolCounts.push(tools.length) - 1;
        if (turn >= rounds || !tools.length) return { content: answer };
        return {
          content: "",
          toolCalls: waves[turn].map(([toolName, args], i) => modelCall(`page-${turn}-${i}`, toolName, args)),
        };
      },
    },
  }).run(`Paginate using ${name}`);
  assert.equal(toolCounts.length, rounds + 1, `${name}: the model completed every page and answered`);
  assert.ok(toolCounts.every((count) => count > 0), `${name}: tools stay open throughout pagination`);
  assert.deepEqual(executed, waves.flat(), `${name}: each requested tool call executes in order`);
  assert.equal(result.traceSteps.some((step) => step.forceAnswerReason), false);
  assert.equal(result.reason, "stop");
  assert.equal(result.text, answer);
  console.log(`PASS kernel keeps tools open for ${name}`);
}

{
  const requests = [];
  const executed = [];
  let unlocked = false;
  const requestToolsets = {
    name: "request_toolsets",
    async execute() {
      unlocked = true;
      return "Research toolset enabled.";
    },
  };
  const expanded = {
    name: "research_tool",
    async execute() {
      executed.push("expanded");
      return "RESEARCH";
    },
  };
  const old = {
    name: "legacy_research",
    async execute() {
      executed.push("history");
      return "LEGACY";
    },
  };
  const dormant = Array.from({ length: 103 }, (_, i) => ({ name: `dormant_${i}`, execute: async () => "unused" }));
  const scoped = await createKernelAgentLoop({
    maxTurns: 5,
    systemPrompt: "test",
    get tools() { return unlocked ? [requestToolsets, expanded] : [requestToolsets]; },
    allTools: [requestToolsets, expanded, old, ...dormant],
    model: {
      async runTurn({ messages, tools }) {
        requests.push({ messages, names: exposedNames(tools) });
        if (requests.length === 1) return { toolCalls: [modelCall("enable-research", "request_toolsets")] };
        if (requests.length === 2) return { toolCalls: [modelCall("historical-tool", old.name), modelCall("expanded-tool", expanded.name)] };
        return { content: "Scope preserved." };
      },
    },
  }).run("Follow up", { history: [
    { role: "user", content: "Earlier request" },
    {
      role: "assistant",
      content: "",
      tool_calls: [{ id: "old-call", type: "function", function: { name: old.name, arguments: "{}" } }],
    },
    { role: "tool", tool_call_id: "old-call", content: "EARLIER_RESEARCH" },
  ] });
  assert.deepEqual(requests.map((r) => r.names), [
    ["legacy_research", "request_toolsets"],
    ["legacy_research", "request_toolsets", "research_tool"],
    ["legacy_research", "request_toolsets", "research_tool"],
  ]);
  assert.ok(requests[0].messages.some((m) => m.tool_calls?.some((c) => c.id === "old-call" && c.function.name === old.name)));
  assert.ok(requests[0].messages.some((m) => m.role === "tool" && m.tool_call_id === "old-call" && m.content === "EARLIER_RESEARCH"));
  assert.deepEqual(executed.sort(), ["expanded", "history"]);
  assert.equal(scoped.text, "Scope preserved.");
}
console.log("PASS kernel scopes declarations to active tools and prior calls");

function qwenToolCall(name, value, parameter = "query") {
  return `<tool_call>\n<function=${name}>\n<parameter=${parameter}>${value}</parameter>\n</function>\n</tool_call>`;
}

{
  const calls = [];
  const completed = [];
  const firstCall = qwenToolCall("search_history", "first");
  const secondCall = qwenToolCall("search_history", "second");
  let turns = 0;
  const salvaged = await createKernelAgentLoop({
    maxTurns: 5,
    systemPrompt: "test",
    tools: [{
      name: "search_history",
      async execute(args) {
        calls.push(args);
        return `EVIDENCE:${args.query}`;
      },
    }],
    model: {
      async runTurn({ messages }) {
        turns += 1;
        if (turns === 1) return { content: `Checking history.\n${firstCall}`, toolCalls: [] };
        if (turns === 2) return { reasoning: `Checking another source.\n${firstCall}\n${secondCall}`, toolCalls: [] };
        const toolResults = messages.filter((m) => m.role === "tool").map((m) => m.content);
        assert.equal(toolResults[0], "EVIDENCE:first");
        assert.match(toolResults[1], /已拦截重复/);
        assert.equal(toolResults[2], "EVIDENCE:second", "a fresh call is allowed in a mixed batch");
        return { content: "Found both records." };
      },
    },
  }).run("Find the records", { onEvent: (event) => { if (event.type === "model_done") completed.push(event); } });
  assert.deepEqual(calls, [{ query: "first" }, { query: "second" }]);
  assert.equal(salvaged.text, "Found both records.");
  assert.equal(completed[0].content.trim(), "Checking history.");
  assert.equal(completed[1].reasoning.trim(), "Checking another source.");
  const resultIds = salvaged.history.filter((m) => m.role === "tool").map((m) => m.tool_call_id);
  assert.equal(new Set(resultIds).size, 3, "separate salvaged turns have distinct tool call IDs");
}

for (const [kind, content] of [
  ["unknown", `Safe answer.\n${qwenToolCall("inactive_lookup", "unknown")}`],
  ["fenced", `Example:\n\`\`\`xml\n${qwenToolCall("search_history", "example")}\n\`\`\``],
  ["unclosed", `${qwenToolCall("search_history", "first")}\n<tool_call>\n<function=search_history>`],
  ["partial tag", "Checking the result. <tool_call"],
]) {
  let executions = 0;
  let turns = 0;
  const active = { name: "search_history", execute: async () => { executions += 1; return "unexpected"; } };
  const inactive = { ...active, name: "inactive_lookup" };
  const rejected = await createKernelAgentLoop({
    maxTurns: 5,
    systemPrompt: "test",
    tools: [active],
    allTools: [active, inactive],
    model: { async runTurn() { return { content: ++turns === 1 ? content : "Safe answer.", toolCalls: [] }; } },
  }).run("Answer safely");
  assert.equal(executions, 0, `${kind} markup must not execute`);
  assert.ok(rejected.history.every((m) => !m.tool_calls), `${kind} markup must not become a structured call`);
  assert.equal(rejected.text.trim(), "Safe answer.");
  if (kind === "unknown") {
    assert.equal(turns, 1, "unknown complete markup is stripped without another model request");
  }
}

{
  let executions = 0;
  const requests = [];
  const duplicate = qwenToolCall("search_history", "same query");
  const forced = await createKernelAgentLoop({
    maxTurns: 6,
    systemPrompt: "test",
    tools: [{ name: "search_history", execute: async () => { executions += 1; return "FIRST_RESULT"; } }],
    model: {
      async runTurn({ messages, tools }) {
        requests.push({ messages, names: exposedNames(tools) });
        if (requests.length === 1) return { toolCalls: [modelCall("search-once", "search_history", { query: "same query", maxResults: 20 })] };
        if (requests.length === 2) return { content: duplicate, toolCalls: [] };
        return {
          content: `Answer from evidence.\n${qwenToolCall("search_history", "fresh query")}`,
          reasoning: `Evidence is sufficient.\n${qwenToolCall("search_history", "another query")}`,
          toolCalls: [],
        };
      },
    },
  }).run("Search once");
  assert.deepEqual(requests.map((r) => r.names), [["search_history"], ["search_history"], []]);
  assert.equal(executions, 1);
  assert.equal(forced.history.filter((m) => m.role === "tool").length, 1, "repeat-blocked XML was dropped before tool execution");
  assert.ok(forced.traceSteps.some((step) => step.forceAnswerReason === "leaked_repeat_tool"));
  assert.equal(forced.text.trim(), "Answer from evidence.");
  assert.equal(forced.reasoning.trim(), "Evidence is sufficient.");
  assert.match(requests.at(-1).messages.at(-1).content, /工具结果摘要[\s\S]*FIRST_RESULT/);
}
console.log("PASS kernel salvages active Qwen tools and rejects unsafe or blocked markup");

{
  const clicks = [];
  let turns = 0;
  const nextPage = qwenToolCall("click", ".next-page", "selector");
  const result = await createKernelAgentLoop({
    maxTurns: 0,
    systemPrompt: "test",
    tools: [{
      name: "click",
      async execute({ selector }) {
        clicks.push(selector);
        return `Opened page ${clicks.length}.`;
      },
    }],
    model: {
      async runTurn({ tools }) {
        turns += 1;
        if (turns <= 4 && tools.length) return { content: nextPage };
        return { content: "Pagination finished." };
      },
    },
  }).run("Open the next four pages");
  assert.deepEqual(clicks, Array(4).fill(".next-page"));
  assert.equal(result.traceSteps.some((step) => step.forceAnswerReason), false);
  assert.equal(result.text, "Pagination finished.");
}
console.log("PASS kernel applies pagination repeat limits to salvaged click calls");

{
  const seen = [];
  const plans = ["Checking  the same evidence.", "Checking\n the same evidence.", "Checking the same evidence. "];
  const repeated = await createKernelAgentLoop({
    maxTurns: 10,
    systemPrompt: "test",
    tools: [
      { name: "web_search", execute: async () => "https://example.test/result" },
      { name: "collect_evidence", execute: async () => "EVIDENCE" },
    ],
    model: {
      async runTurn({ tools }) {
        const turn = seen.length;
        seen.push(exposedNames(tools));
        if (turn >= plans.length) return { content: "Here is the evidence." };
        const calls = [
          modelCall(`web-${turn}`, "web_search", turn === 1 ? { newTab: true, query: "topic" } : { query: "topic" }),
          modelCall(`collect-${turn}`, "collect_evidence", turn === 1 ? { page: 1, key: "topic" } : { key: "topic", page: 1 }),
        ];
        return { content: plans[turn], toolCalls: turn === 1 ? calls.reverse() : calls };
      },
    },
  }).run("Collect evidence");
  assert.deepEqual(seen.map((names) => names.length), [2, 2, 2, 0]);
  assert.ok(repeated.traceSteps.some((step) => step.forceAnswerReason === "verbatim_repetition"));
  assert.equal(repeated.text, "Here is the evidence.");
}

{
  let executions = 0;
  const seen = [];
  const blockedLookup = await createKernelAgentLoop({
    maxTurns: 10,
    systemPrompt: "test",
    tools: [{ name: "search_history", execute: async ({ query }) => { executions += 1; return `MATCH:${query}`; } }],
    model: {
      async runTurn({ tools }) {
        const turn = seen.length;
        seen.push(exposedNames(tools));
        if (turn === 0) return { toolCalls: [modelCall("first-a", "search_history", { query: "a" }), modelCall("first-b", "search_history", { query: "b" })] };
        if (turn <= 2) {
          const query = turn === 1 ? "a" : "b";
          return { content: `Checking ${query} again.`, toolCalls: [modelCall(`repeat-${turn}`, "search_history", { query })] };
        }
        return { content: "Both records are already available." };
      },
    },
  }).run("Find both records");
  assert.deepEqual(seen.map((names) => names.length), [1, 1, 1, 0]);
  assert.equal(executions, 2);
  assert.equal(blockedLookup.history.filter((m) => m.role === "tool" && /已拦截重复/.test(m.content)).length, 2);
  assert.ok(blockedLookup.traceSteps.some((step) => step.forceAnswerReason === "consecutive_blocked_turns"));
  assert.equal(blockedLookup.text, "Both records are already available.");
}
console.log("PASS kernel closes tools after verbatim repetition or consecutive blocked lookup turns");

const distillStillWorks = createAgentLoop({
  maxTurns: 1,
  systemPrompt: "test",
  tools: [],
  model: { async runTurn() { return { content: "legacy", toolCalls: [] }; } },
});
const legacy = await distillStillWorks.run("hi");
assert.equal(legacy.text, "legacy");
assert.equal(legacy.engine, undefined);
console.log("PASS original distill loop still available");

// Empty replies: SDK retries with a [recovery] note that must reach the model,
// and recovers without surfacing an error once the model answers.
{
  const seen = [];
  const recovering = createKernelAgentLoop({
    maxTurns: 4, systemPrompt: "test", tools: [{ name: "noop", description: "noop", parameters: { type: "object", properties: {} }, execute: async () => "" }],
    model: { async runTurn({ messages }) {
      seen.push(messages);
      return seen.length < 3 ? { content: "", toolCalls: [], finishReason: "stop" } : { content: "OK_AFTER_RETRY", toolCalls: [], finishReason: "stop" };
    } },
  });
  const recovered = await recovering.run("hi");
  assert.equal(recovered.text, "OK_AFTER_RETRY");
  assert.equal(recovered.reason, "stop");
  assert.ok(!seen[0].some((m) => /\[recovery\]/.test(String(m.content))));
  const last = seen[1][seen[1].length - 1];
  assert.equal(last.role, "user");
  assert.match(last.content, /^\[recovery\]/);
  assert.ok(!seen[2].some((m) => m.role === "assistant" && !m.content), "empty assistant rows are not replayed");
  assert.ok(!recovered.history.some((m) => /\[recovery\]/.test(String(m.content))), "nudges are not persisted into chat history");

  let calls = 0;
  const dead = await createKernelAgentLoop({
    maxTurns: 6, systemPrompt: "test", tools: [],
    model: { async runTurn() { calls++; return { content: "", toolCalls: [], finishReason: "stop" }; } },
  }).run("hi");
  assert.equal(dead.reason, "empty_assistant");
  assert.equal(dead.text, "");
  assert.equal(calls, 3, "one call plus two automatic retries");
  console.log("PASS empty-reply recovery reaches the model and ends as empty_assistant");
}

for (const mirrored of [false, true]) {
  const thoughts = ["Private thought before retry.", "Private thought during retry.", "Private thought after retry."];
  const textDeltas = [];
  const reasoningDeltas = [];
  const samples = [];
  let turns = 0;
  const result = await createKernelAgentLoop({
    maxTurns: 6,
    systemPrompt: "test",
    tools: [],
    model: {
      async runTurn({ onReasoningDelta }) {
        const reasoning = thoughts[turns++];
        onReasoningDelta?.(reasoning);
        return { content: mirrored ? ` ${reasoning} \n` : "", reasoning, toolCalls: [] };
      },
    },
  }).run("Answer directly", {
    onTextDelta: (delta) => textDeltas.push(delta),
    onReasoningDelta: (delta) => reasoningDeltas.push(delta),
    onModelOutput: (sample) => samples.push(sample),
  });
  assert.equal(turns, thoughts.length);
  assert.equal(result.reason, "empty_assistant");
  assert.equal(result.text, "");
  assert.equal(result.reasoning, thoughts.at(-1));
  assert.deepEqual(textDeltas, []);
  assert.deepEqual(reasoningDeltas, thoughts);
  const turnsInTrace = result.traceSteps.filter((step) => step.type === "model_turn");
  assert.deepEqual(turnsInTrace.map((step) => step.reasoning), thoughts);
  assert.ok(turnsInTrace.every((step) => step.content === ""));
  assert.ok(result.history.every((message) => !String(message.content).includes("Private thought")));
  assert.equal(samples.length, thoughts.length);
  assert.ok(samples.every(({ tokens }) => tokens > 0), "reasoning-only requests still report token output");
}
console.log("PASS kernel retries pure-chat reasoning-only replies and preserves reasoning separately");

const postToolReasoning = "Private reasoning about the tool result.";
const wrapReasoningOnly = "Private reasoning during wrap-up.";
for (const { name, turnReasoning, wrapText, wrapReasoning, wrapError, valid } of [
  { name: "answer", wrapText: "Answer based on the saved evidence.", valid: true },
  { name: "blank", wrapText: "  ", valid: false },
  { name: "leaked markup", wrapText: `Possible answer.\n${qwenToolCall("extract_page", "again")}`, valid: false },
  { name: "provider error", wrapError: new Error("Provider connection failed during wrap-up."), valid: false },
  {
    name: "answer after reasoning-only retries",
    turnReasoning: postToolReasoning,
    wrapText: "Answer based on the saved evidence.",
    valid: true,
  },
  {
    name: "reasoning-only wrap-up",
    turnReasoning: postToolReasoning,
    wrapText: "",
    wrapReasoning: wrapReasoningOnly,
    valid: false,
  },
  {
    name: "mirrored reasoning wrap-up",
    turnReasoning: postToolReasoning,
    wrapText: ` ${wrapReasoningOnly} \n`,
    wrapReasoning: wrapReasoningOnly,
    valid: false,
  },
]) {
  const requests = [];
  const events = [];
  let executions = 0;
  const wrapped = await createKernelAgentLoop({
    maxTurns: 8,
    systemPrompt: "test",
    tools: [{ name: "extract_page", execute: async () => { executions += 1; return "SAVED_EVIDENCE"; } }],
    model: {
      async runTurn({ messages, tools }) {
        requests.push({ messages, names: exposedNames(tools) });
        if (requests.length === 1) {
          return { content: "I will read the page.", toolCalls: [modelCall("wrap-evidence", "extract_page")] };
        }
        if (tools.length) return { content: "", reasoning: turnReasoning, toolCalls: [], finishReason: "stop" };
        if (wrapError) throw wrapError;
        return { content: wrapText, reasoning: wrapReasoning, toolCalls: [], finishReason: "stop" };
      },
    },
  }).run("Summarize the page", { onEvent: (event) => events.push(event) });

  assert.deepEqual(requests.map((r) => r.names.length), [1, 1, 1, 1, 0], `${name}: exactly one additional tool-less call`);
  const wrapRequest = requests.at(-1).messages;
  assert.ok(wrapRequest.every((m) => m.role !== "tool" && !m.tool_calls));
  assert.ok(wrapRequest.some((m) => m.role === "user" && String(m.content).includes("SAVED_EVIDENCE")));
  assert.match(wrapRequest.at(-1).content, /工具结果摘要[\s\S]*SAVED_EVIDENCE/);
  assert.equal(countLastTurnNudges(wrapRequest), 1);
  assert.equal(executions, 1);
  assert.equal(wrapped.reason, valid ? "stop" : "empty_assistant");
  assert.equal(wrapped.wrapUp, valid);
  assert.equal(wrapped.text, valid ? wrapText : CHROME_LAST_TURN_FALLBACK);
  assert.deepEqual(events.filter((e) => e.type === "ended").map((e) => e.reason), [wrapped.reason]);
  assert.equal(events.at(-1).lastText, wrapped.text);
  if (valid) assert.equal(wrapped.history.at(-1).content, wrapText);
  if (turnReasoning) {
    assert.ok(requests.slice(2, -1).some(({ messages }) => messages.some((m) => /^\[recovery\]/.test(m.content))));
    assert.equal(wrapped.reasoning, wrapReasoning || turnReasoning);
    const visible = [
      wrapped.text,
      ...wrapped.history.map((message) => message.content),
      ...events.flatMap(({ content, lastText }) => [content, lastText]),
    ];
    assert.ok(visible.every((text) => !String(text).includes("Private reasoning")));
  }
}

{
  let turns = 0;
  const providerError = new Error("Provider connection failed during a model turn.");
  const errorAfterTool = createKernelAgentLoop({
    maxTurns: 8,
    systemPrompt: "test",
    tools: [{ name: "extract_page", execute: async () => "SAVED_EVIDENCE" }],
    model: {
      async runTurn() {
        if (++turns === 1) return { toolCalls: [modelCall("before-error", "extract_page")] };
        throw providerError;
      },
    },
  });
  await assert.rejects(errorAfterTool.run("Summarize the page"), (error) => error === providerError);
  assert.equal(turns, 2, "an unrelated provider error does not trigger overflow recovery or wrap-up");
}
console.log("PASS kernel uses one tool-less wrap-up after tool results and never delivers tool-turn planning");

assert.notEqual(
  canonicalToolSignature("search_history", '{"query":"w","hostPrefix":"w","days":7}'),
  canonicalToolSignature("search_history", '{"query":"w","hostPrefix":"w"}'),
);
console.log("PASS kernel canonical signature keeps hostPrefix days=7 distinct from omitted days");

{
  const hitQueries = new Set(["w", "agent", "coding"]);
  let fanExec = 0;
  const seen = [];
  const fan = await createKernelAgentLoop({
    maxTurns: 0,
    systemPrompt: "test",
    tools: [
      {
        name: "search_bookmarks",
        execute: async (args) => {
          fanExec += 1;
          if (!hitQueries.has(String(args.query || ""))) return "0 hits";
          return JSON.stringify([{ title: `bm-${args.query}`, url: `https://example.com/bm/${args.query}` }]);
        },
      },
      {
        name: "search_history",
        execute: async (args) => {
          fanExec += 1;
          if (!hitQueries.has(String(args.query || ""))) return "0 hits";
          return JSON.stringify([{ title: `hist-${args.query}`, url: `https://example.com/hist/${args.query}` }]);
        },
      },
    ],
    model: {
      async runTurn({ tools }) {
        seen.push(exposedNames(tools));
        if (seen.length === 1) {
          return {
            toolCalls: [
              modelCall("fan-bm", "search_bookmarks", { query: "w" }),
              modelCall("fan-agent", "search_history", { query: "agent" }),
              modelCall("fan-coding", "search_history", { query: "coding" }),
              modelCall("fan-claude", "search_history", { query: "claude" }),
              modelCall("fan-plan", "search_history", { query: "plan" }),
              modelCall("fan-share", "search_history", { query: "share" }),
              modelCall("fan-pool", "search_history", { query: "pool" }),
              modelCall("fan-quota", "search_history", { query: "quota" }),
              modelCall("fan-multi", "search_history", { days: 90, hostPrefix: "w", query: "multi" }),
              modelCall("fan-community", "search_history", { days: 90, hostPrefix: "w", query: "community" }),
            ],
          };
        }
        return { content: "fan-out answered" };
      },
    },
  }).run("exploratory fan-out");
  assert.equal(fanExec, 10, "all 10 distinct exploratory lookups must execute");
  assert.equal(fan.history.filter((m) => m.role === "tool" && /已拦截/.test(m.content || "")).length, 0);
  assert.ok(seen[1]?.length > 0, "Turn 2 must keep tools open after a mixed empty/hit fan-out");
  assert.equal(fan.traceSteps.some((step) => step.forceAnswerReason), false);
  assert.equal(fan.text, "fan-out answered");
  console.log("PASS kernel distinct exploratory history/bookmark fan-out is not blocked");
}

{
  let phaseExec = 0;
  let extractExec = 0;
  let phaseTurns = 0;
  const phase = await createKernelAgentLoop({
    maxTurns: 0,
    systemPrompt: "test",
    tools: [
      {
        name: "search_history",
        execute: async (args) => {
          phaseExec += 1;
          return JSON.stringify([{ title: `hit-${args.query}`, url: `https://example.com/phase/${args.query}` }]);
        },
      },
      {
        name: "extract_page",
        execute: async () => {
          extractExec += 1;
          return "PAGE_OK";
        },
      },
    ],
    model: {
      async runTurn({ tools }) {
        phaseTurns += 1;
        if (!tools.length) return { content: "phase answered" };
        if (phaseTurns === 1) {
          return {
            toolCalls: Array.from({ length: 20 }, (_, i) => modelCall(`p1-${i}`, "search_history", { query: `phase-a-${i}` })),
          };
        }
        if (phaseTurns === 2) return { toolCalls: [modelCall("p-read", "extract_page")] };
        if (phaseTurns === 3) {
          return {
            toolCalls: Array.from({ length: 20 }, (_, i) => modelCall(`p2-${i}`, "search_history", { query: `phase-b-${i}` })),
          };
        }
        return { content: "phase answered" };
      },
    },
  }).run("per-phase history budget");
  assert.equal(phaseExec, 40, "reading a page must reset the history lookup budget");
  assert.equal(extractExec, 1);
  assert.equal(phase.history.filter((m) => m.role === "tool" && /历史\/书签检索上限/.test(m.content || "")).length, 0);
  assert.equal(phase.traceSteps.some((step) => step.forceAnswerReason === "history_lookup_limit"), false);
  assert.equal(phase.text, "phase answered");
  console.log("PASS kernel extract_page resets per-phase history lookup budget");
}

{
  let emptyTurnExec = 0;
  const seen = [];
  const emptyTurn = await createKernelAgentLoop({
    maxTurns: 0,
    systemPrompt: "test",
    tools: [{
      name: "search_history",
      execute: async () => {
        emptyTurnExec += 1;
        return "0 hits";
      },
    }],
    model: {
      async runTurn({ tools }) {
        seen.push(exposedNames(tools));
        if (seen.length === 1) {
          return {
            toolCalls: Array.from({ length: 8 }, (_, i) => modelCall(`empty-fan-${i}`, "search_history", { query: `empty-fan-${i}` })),
          };
        }
        return { content: "empty fan-out still open" };
      },
    },
  }).run("one empty fan-out turn");
  assert.equal(emptyTurnExec, 8);
  assert.ok(seen[1]?.length > 0, "one turn of 8 empty lookups must not forceAnswer");
  assert.equal(emptyTurn.traceSteps.some((step) => step.forceAnswerReason === "empty_lookup_streak"), false);
  console.log("PASS kernel one empty lookup turn does not trip empty_lookup_streak");
}

{
  let emptyStreakTurns = 0;
  const emptyStreak = await createKernelAgentLoop({
    maxTurns: 0,
    systemPrompt: "test",
    tools: [{
      name: "search_history",
      execute: async (args) => `0 hits for ${args.query}`,
    }],
    model: {
      async runTurn({ tools }) {
        emptyStreakTurns += 1;
        assert.ok(emptyStreakTurns <= 8, "empty lookup streak must close tools");
        if (!tools.length) return { content: "empty streak answered" };
        return {
          toolCalls: [modelCall(`empty-streak-${emptyStreakTurns}`, "search_history", { query: `empty-streak-${emptyStreakTurns}` })],
        };
      },
    },
  }).run("empty lookup streak");
  assert.ok(emptyStreak.traceSteps.some((step) => step.forceAnswerReason === "empty_lookup_streak"));
  assert.equal(emptyStreak.text, "empty streak answered");
  console.log("PASS kernel six all-empty lookup turns trip empty_lookup_streak");
}

{
  let histExec = 0;
  let histTurns = 0;
  let sawForceClose = false;
  const zombie = await createKernelAgentLoop({
    maxTurns: 0,
    systemPrompt: "test",
    tools: [{
      name: "search_history",
      execute: async () => {
        histExec += 1;
        return JSON.stringify([{ title: "funstuie-bit/neonstartv", url: "https://github.com/funstuie-bit/neonstartv" }]);
      },
    }],
    model: {
      async runTurn({ tools }) {
        histTurns += 1;
        assert.ok(histTurns <= 5, "Trace 2 zombie loop must stop within 2-3 blocked turns");
        if (!tools.length) {
          sawForceClose = true;
          return { content: "近 7 天历史命中 neonstartv" };
        }
        return {
          toolCalls: [modelCall(`zh${histTurns}`, "search_history", { query: "w", maxResults: 30 })],
        };
      },
    },
  }).run("找回共享 coding-agent 研究的网站");
  assert.equal(histExec, 1, "identical history lookup must not re-execute");
  assert.equal(sawForceClose, true);
  assert.ok(histTurns <= 4, `forceAnswer should close tools by turn 4, got ${histTurns}`);
  assert.ok(zombie.history.some((m) => m.role === "tool" && /已拦截重复工具调用/.test(m.content || "")));
  console.log("PASS kernel Trace 2 repeated search_history still blocks on call 2");
}

{
  let spinTurns = 0;
  const spin = await createKernelAgentLoop({
    maxTurns: 0,
    systemPrompt: "test",
    tools: [{
      name: "search_history",
      execute: async (args) => `MATCH:${args.query}`,
    }],
    model: {
      async runTurn({ tools }) {
        spinTurns += 1;
        assert.ok(spinTurns <= 8, "zero-fresh lookup turns must close tools");
        if (!tools.length) return { content: "spin stopped" };
        return {
          toolCalls: [modelCall(`spin-${spinTurns}`, "search_history", { query: `spin-${spinTurns}` })],
        };
      },
    },
  }).run("same lookup rounds");
  assert.ok(spin.traceSteps.some((step) => step.forceAnswerReason === "same_lookup_rounds"));
  assert.equal(spin.text, "spin stopped");
  console.log("PASS kernel six zero-fresh lookup turns trip same_lookup_rounds");
}

function historyHeader({
  query = "w", days = 90, hostPrefix = "", hitCount = 3, cap = 100,
  truncated = false, broadened = false, digest = "HISTORY_DIGEST",
} = {}) {
  const hostField = hostPrefix ? ` hostPrefix=${JSON.stringify(hostPrefix)}` : "";
  const broadenedField = broadened ? " broadenedFrom=7" : "";
  return `history query=${JSON.stringify(query)} days=${days}${hostField} returned=${hitCount} cap=${cap} truncated=${truncated} broadened=${broadened}${broadenedField}\n${digest}`;
}

function toolResultsOf(history) {
  return history.filter((m) => m.role === "tool").map((m) => String(m.content || ""));
}

{
  let histExec = 0;
  let turns = 0;
  const digest = "CACHED_DIGEST_CODING_AGENT https://history.example/coding-agent";
  const semantic = await createKernelAgentLoop({
    maxTurns: 0,
    systemPrompt: "test",
    tools: [{
      name: "search_history",
      execute: async () => {
        histExec += 1;
        return historyHeader({ query: "coding agent", days: 7, hitCount: 1, cap: 20, digest });
      },
    }],
    model: {
      async runTurn({ tools }) {
        turns += 1;
        if (!tools.length) return { content: "used cached semantic digest" };
        if (turns === 1) return { toolCalls: [modelCall("sem-1", "search_history", { query: "Coding  Agent" })] };
        if (turns === 2) return { toolCalls: [modelCall("sem-2", "search_history", { query: "agent coding" })] };
        return { content: "used cached semantic digest" };
      },
    },
  }).run("semantic query duplicate");
  assert.equal(histExec, 1, "token-order/case/whitespace variants must not re-execute");
  const blocked = toolResultsOf(semantic.history).filter((text) => /已拦截重复工具调用/.test(text));
  assert.ok(blocked.length >= 1);
  assert.match(blocked[0], /上次结果摘要/);
  assert.match(blocked[0], /CACHED_DIGEST_CODING_AGENT/);
  console.log("PASS kernel semantic search_history query variants are blocked with cached digest");
}

{
  let histExec = 0;
  let turns = 0;
  const digest = "CACHED_DIGEST_WANDB https://wandb.ai/home";
  const hosts = await createKernelAgentLoop({
    maxTurns: 0,
    systemPrompt: "test",
    tools: [{
      name: "search_history",
      execute: async () => {
        histExec += 1;
        return historyHeader({ query: "", hostPrefix: "wandb.ai", days: 30, hitCount: 1, cap: 20, digest });
      },
    }],
    model: {
      async runTurn({ tools }) {
        turns += 1;
        if (!tools.length) return { content: "used cached host digest" };
        if (turns === 1) return { toolCalls: [modelCall("host-1", "search_history", { query: "", hostPrefix: "www.Wandb.ai" })] };
        if (turns === 2) return { toolCalls: [modelCall("host-2", "search_history", { query: "", hostPrefix: "wandb.ai" })] };
        return { content: "used cached host digest" };
      },
    },
  }).run("semantic hostPrefix duplicate");
  assert.equal(histExec, 1, "www-stripped hostPrefix variants must not re-execute");
  const blocked = toolResultsOf(hosts.history).filter((text) => /已拦截重复工具调用/.test(text));
  assert.ok(blocked.length >= 1);
  assert.match(blocked[0], /上次结果摘要/);
  assert.match(blocked[0], /CACHED_DIGEST_WANDB/);
  console.log("PASS kernel semantic hostPrefix www variants are blocked with cached digest");
}

{
  let histExec = 0;
  const digest = "CACHED_DIGEST_SAME_TURN https://history.example/agent";
  const batch = await createKernelAgentLoop({
    maxTurns: 0,
    systemPrompt: "test",
    tools: [{
      name: "search_history",
      execute: async () => {
        histExec += 1;
        return historyHeader({ query: "agent", days: 7, hitCount: 1, cap: 20, digest });
      },
    }],
    model: {
      async runTurn({ tools, messages }) {
        const last = messages[messages.length - 1];
        if (!tools.length || last.role === "tool") return { content: "same-turn batch answered" };
        return {
          toolCalls: [
            modelCall("batch-1", "search_history", { query: "Agent" }),
            modelCall("batch-2", "search_history", { query: "agent " }),
          ],
        };
      },
    },
  }).run("same-turn semantic batch");
  assert.equal(histExec, 1, "second semantic duplicate in the same turn must not execute");
  const results = toolResultsOf(batch.history);
  assert.equal(results.length, 2);
  assert.match(results[0], /CACHED_DIGEST_SAME_TURN/);
  assert.match(results[1], /已拦截重复工具调用/);
  assert.match(results[1], /上次结果摘要/);
  assert.match(results[1], /CACHED_DIGEST_SAME_TURN/);
  console.log("PASS kernel same-turn batch semantic duplicate blocks the second call");
}

{
  let histExec = 0;
  let turns = 0;
  const digest = "WIDE_SCOPE_DIGEST https://history.example/w";
  const covered = await createKernelAgentLoop({
    maxTurns: 0,
    systemPrompt: "test",
    tools: [{
      name: "search_history",
      execute: async (args) => {
        histExec += 1;
        return historyHeader({
          query: "w",
          days: args.days ?? 7,
          hitCount: 3,
          cap: args.maxResults ?? 20,
          digest,
        });
      },
    }],
    model: {
      async runTurn({ tools }) {
        turns += 1;
        if (!tools.length) return { content: "narrower window already covered" };
        if (turns === 1) return { toolCalls: [modelCall("wide-1", "search_history", { query: "w", days: 90, maxResults: 100 })] };
        if (turns === 2) return { toolCalls: [modelCall("wide-2", "search_history", { query: "w", days: 7 })] };
        return { content: "narrower window already covered" };
      },
    },
  }).run("subsume narrower days");
  assert.equal(histExec, 1, "days=7 is covered by a complete 90-day listing");
  const blocked = toolResultsOf(covered.history).find((text) => /已拦截重复工具调用/.test(text));
  assert.ok(blocked);
  assert.match(blocked, /覆盖|已覆盖|范围/);
  assert.match(blocked, /上次结果摘要/);
  assert.match(blocked, /WIDE_SCOPE_DIGEST/);
  console.log("PASS kernel complete 90-day history listing subsumes a later 7-day query");
}

{
  let histExec = 0;
  let turns = 0;
  const digest = "BROADENED_EMPTY_DIGEST 0 hits.";
  const broadened = await createKernelAgentLoop({
    maxTurns: 0,
    systemPrompt: "test",
    tools: [{
      name: "search_history",
      execute: async () => {
        histExec += 1;
        return historyHeader({ query: "w", days: 90, hitCount: 0, cap: 20, truncated: false, broadened: true, digest });
      },
    }],
    model: {
      async runTurn({ tools }) {
        turns += 1;
        if (!tools.length) return { content: "broadened empty already covered" };
        if (turns === 1) return { toolCalls: [modelCall("br-1", "search_history", { query: "w" })] };
        if (turns === 2) return { toolCalls: [modelCall("br-2", "search_history", { query: "w", days: 90 })] };
        return { content: "broadened empty already covered" };
      },
    },
  }).run("subsume broadened empty");
  assert.equal(histExec, 1, "broadened 90-day empty result already covers days=90");
  const blocked = toolResultsOf(broadened.history).find((text) => /已拦截重复工具调用/.test(text));
  assert.ok(blocked);
  assert.match(blocked, /上次结果摘要/);
  assert.match(blocked, /BROADENED_EMPTY_DIGEST|0 hits/);
  console.log("PASS kernel broadened empty history result subsumes a later 90-day retry");
}

{
  let histExec = 0;
  let turns = 0;
  const widened = await createKernelAgentLoop({
    maxTurns: 0,
    systemPrompt: "test",
    tools: [{
      name: "search_history",
      execute: async (args) => {
        histExec += 1;
        const truncated = (args.days ?? 7) === 7;
        return historyHeader({
          query: "w",
          days: args.days ?? 7,
          hitCount: truncated ? 20 : 40,
          cap: args.maxResults ?? 20,
          truncated,
          digest: truncated ? "TRUNCATED_NARROW_DIGEST" : "WIDENED_HISTORY_DIGEST https://history.example/w/wide",
        });
      },
    }],
    model: {
      async runTurn({ tools }) {
        turns += 1;
        if (!tools.length) return { content: "widened after truncated listing" };
        if (turns === 1) return { toolCalls: [modelCall("wid-1", "search_history", { query: "w", days: 7, maxResults: 20 })] };
        if (turns === 2) return { toolCalls: [modelCall("wid-2", "search_history", { query: "w", days: 90, maxResults: 100 })] };
        return { content: "widened after truncated listing" };
      },
    },
  }).run("allow widened history");
  assert.equal(histExec, 2, "truncated 7-day listing must not block a wider 90-day retry");
  assert.equal(toolResultsOf(widened.history).filter((text) => /已拦截重复工具调用/.test(text)).length, 0);
  assert.match(toolResultsOf(widened.history).at(-1), /WIDENED_HISTORY_DIGEST/);
  console.log("PASS kernel truncated history listing still allows a wider days/maxResults retry");
}

{
  let histExec = 0;
  let turns = 0;
  const digest = "HOST_LISTING_DIGEST https://history.example/w/listing";
  const listing = await createKernelAgentLoop({
    maxTurns: 0,
    systemPrompt: "test",
    tools: [{
      name: "search_history",
      execute: async (args) => {
        histExec += 1;
        return historyHeader({
          query: args.query ?? "",
          days: args.days ?? 90,
          hostPrefix: args.hostPrefix ?? "w",
          hitCount: 4,
          cap: args.maxResults ?? 20,
          digest,
        });
      },
    }],
    model: {
      async runTurn({ tools }) {
        turns += 1;
        if (!tools.length) return { content: "listing already covered later query" };
        if (turns === 1) {
          return { toolCalls: [modelCall("list-1", "search_history", { query: "", hostPrefix: "w", days: 90, maxResults: 100 })] };
        }
        if (turns === 2) {
          return { toolCalls: [modelCall("list-2", "search_history", { query: "multi", hostPrefix: "w", days: 90 })] };
        }
        return { content: "listing already covered later query" };
      },
    },
  }).run("subsume complete host listing");
  assert.equal(histExec, 1, "complete empty-query host listing covers a later query on that host");
  const blocked = toolResultsOf(listing.history).find((text) => /已拦截重复工具调用/.test(text));
  assert.ok(blocked);
  assert.match(blocked, /完整历史列表|覆盖/);
  assert.match(blocked, /上次结果摘要/);
  assert.match(blocked, /HOST_LISTING_DIGEST/);
  console.log("PASS kernel complete host listing subsumes a later query on the same host");
}

{
  let listExec = 0;
  let openExec = 0;
  let closeExec = 0;
  let turns = 0;
  const mutated = await createKernelAgentLoop({
    maxTurns: 0,
    systemPrompt: "test",
    tools: [
      { name: "list_tabs", execute: async () => { listExec += 1; return `TABS_${listExec}`; } },
      { name: "open_tab", execute: async () => { openExec += 1; return "opened https://a.test tabId=2"; } },
      { name: "close_tab", execute: async () => { closeExec += 1; return "closed tab 2"; } },
    ],
    model: {
      async runTurn({ tools }) {
        turns += 1;
        if (!tools.length) return { content: "tab mutations refreshed list_tabs" };
        const plan = [
          ["list_tabs", {}],
          ["open_tab", { url: "https://a.test" }],
          ["list_tabs", {}],
          ["close_tab", { tabId: 2 }],
          ["list_tabs", {}],
        ];
        if (turns <= plan.length) {
          const [name, args] = plan[turns - 1];
          return { toolCalls: [modelCall(`tab-${turns}`, name, args)] };
        }
        return { content: "tab mutations refreshed list_tabs" };
      },
    },
  }).run("list_tabs after mutations");
  assert.equal(listExec, 3, "each list_tabs after a real tab mutation must execute");
  assert.equal(openExec, 1);
  assert.equal(closeExec, 1);
  assert.equal(toolResultsOf(mutated.history).filter((text) => /已拦截重复工具调用/.test(text)).length, 0);
  assert.equal(mutated.traceSteps.some((step) => step.forceAnswerReason), false);
  console.log("PASS kernel list_tabs re-executes after open_tab and close_tab");
}

{
  let listExec = 0;
  let turns = 0;
  const stuckTabs = await createKernelAgentLoop({
    maxTurns: 0,
    systemPrompt: "test",
    tools: [{ name: "list_tabs", execute: async () => { listExec += 1; return "TABS_STABLE"; } }],
    model: {
      async runTurn({ tools }) {
        turns += 1;
        if (!tools.length) return { content: "stopped repeated list_tabs" };
        if (turns <= 3) return { toolCalls: [modelCall(`lt-${turns}`, "list_tabs")] };
        return { content: "stopped repeated list_tabs" };
      },
    },
  }).run("list_tabs without mutations");
  assert.equal(listExec, 2, "third identical list_tabs with no mutation must not execute");
  assert.ok(toolResultsOf(stuckTabs.history).some((text) => /已拦截重复工具调用/.test(text)));
  console.log("PASS kernel three back-to-back list_tabs without mutations blocks the third");
}

{
  let readExec = 0;
  let shellExec = 0;
  let turns = 0;
  const fsEpoch = await createKernelAgentLoop({
    maxTurns: 0,
    systemPrompt: "test",
    tools: [
      { name: "read_file", execute: async () => { readExec += 1; return `FILE_BODY_${readExec}`; } },
      { name: "run_shell", execute: async () => { shellExec += 1; return "wrote a.js"; } },
    ],
    model: {
      async runTurn({ tools }) {
        turns += 1;
        if (!tools.length) return { content: "reread after shell write" };
        if (turns === 1) return { toolCalls: [modelCall("rf-1", "read_file", { path: "a.js" })] };
        if (turns === 2) return { toolCalls: [modelCall("sh-1", "run_shell", { command: "echo x > a.js" })] };
        if (turns === 3) return { toolCalls: [modelCall("rf-2", "read_file", { path: "a.js" })] };
        return { content: "reread after shell write" };
      },
    },
  }).run("read_file after fs mutation");
  assert.equal(readExec, 2, "read_file must re-execute after a filesystem mutation");
  assert.equal(shellExec, 1);
  assert.equal(toolResultsOf(fsEpoch.history).filter((text) => /已拦截重复工具调用/.test(text)).length, 0);
  console.log("PASS kernel read_file is allowed again after run_shell mutates the file");
}

{
  let extractExec = 0;
  let clickExec = 0;
  let turns = 0;
  const isolated = await createKernelAgentLoop({
    maxTurns: 0,
    systemPrompt: "test",
    tools: [
      { name: "extract_page", execute: async (args) => { extractExec += 1; return `PAGE_TAB_${args.tabId}_${extractExec}`; } },
      { name: "click", execute: async (args) => { clickExec += 1; return `clicked ${args.selector} tab ${args.tabId}`; } },
    ],
    model: {
      async runTurn({ tools }) {
        turns += 1;
        if (!tools.length) return { content: "tab-scoped extract isolation held" };
        const plan = [
          ["extract_page", { tabId: 5 }],
          ["extract_page", { tabId: 5 }],
          ["click", { tabId: 9, selector: "#other" }],
          ["extract_page", { tabId: 5 }],
          ["click", { tabId: 5, selector: "#btn" }],
          ["extract_page", { tabId: 5 }],
        ];
        if (turns <= plan.length) {
          const [name, args] = plan[turns - 1];
          return { toolCalls: [modelCall(`dom-${turns}`, name, args)] };
        }
        return { content: "tab-scoped extract isolation held" };
      },
    },
  }).run("tab-scoped DOM isolation");
  assert.equal(extractExec, 3, "tab 5 extract stays blocked after an unrelated tab click, then runs after tab 5 mutates");
  assert.equal(clickExec, 2);
  const blocked = toolResultsOf(isolated.history).filter((text) => /已拦截重复工具调用/.test(text));
  assert.equal(blocked.length, 1, "only the extract after the untouched tab-9 click is blocked");
  console.log("PASS kernel tab-scoped DOM epoch isolates extract_page across tab mutations");
}

{
  let readExec = 0;
  let turns = 0;
  const retried = await createKernelAgentLoop({
    maxTurns: 0,
    systemPrompt: "test",
    tools: [{
      name: "read_file",
      execute: async () => {
        readExec += 1;
        if (readExec === 1) throw new Error("transient timeout");
        return "FILE_AFTER_RETRY";
      },
    }],
    model: {
      async runTurn({ tools }) {
        turns += 1;
        if (!tools.length) return { content: "retry succeeded" };
        if (turns <= 2) return { toolCalls: [modelCall(`retry-${turns}`, "read_file", { path: "a.js" })] };
        return { content: "retry succeeded" };
      },
    },
  }).run("transient error retry");
  assert.equal(readExec, 2, "a transient timeout must not consume the duplicate budget");
  const results = toolResultsOf(retried.history);
  assert.match(results[0], /transient timeout/);
  assert.equal(results[1], "FILE_AFTER_RETRY");
  assert.equal(results.filter((text) => /已拦截重复工具调用/.test(text)).length, 0);
  console.log("PASS kernel transient tool timeout can be retried with the same arguments");
}

{
  let clickExec = 0;
  let extractExec = 0;
  let turns = 0;
  const paged = await createKernelAgentLoop({
    maxTurns: 0,
    systemPrompt: "test",
    tools: [
      {
        name: "click",
        execute: async (args) => {
          clickExec += 1;
          return `clicked ${args.selector} page ${clickExec}`;
        },
      },
      {
        name: "extract_page",
        execute: async () => {
          extractExec += 1;
          return `PAGE ${extractExec}`;
        },
      },
    ],
    model: {
      async runTurn({ tools }) {
        turns += 1;
        assert.ok(tools.length, "advancing pagination must keep tools open through 15 pages");
        if (turns <= 15) {
          return {
            toolCalls: [
              modelCall(`adv-clk-${turns}`, "click", { selector: ".next-page" }),
              modelCall(`adv-ext-${turns}`, "extract_page"),
            ],
          };
        }
        return { content: "clicked through 15 pages" };
      },
    },
  }).run("15 advancing pages");
  assert.equal(paged.reason, "stop");
  assert.equal(paged.text, "clicked through 15 pages");
  assert.equal(clickExec, 15);
  assert.equal(extractExec, 15);
  assert.equal(paged.traceSteps.some((s) => s.forceAnswerReason), false);
  assert.deepEqual(
    toolResultsOf(paged.history).filter((text) => /^PAGE /.test(text)),
    Array.from({ length: 15 }, (_, i) => `PAGE ${i + 1}`),
  );
  console.log("PASS kernel 15 advancing click+extract pages succeed without an arbitrary 12 cap");
}

{
  let clickExec = 0;
  let extractExec = 0;
  let turns = 0;
  let sawClose = false;
  const stuckCycle = await createKernelAgentLoop({
    maxTurns: 0,
    systemPrompt: "test",
    tools: [
      {
        name: "click",
        execute: async () => {
          clickExec += 1;
          return "ok";
        },
      },
      {
        name: "extract_page",
        execute: async () => {
          extractExec += 1;
          return "PAGE_LAST";
        },
      },
    ],
    model: {
      async runTurn({ tools }) {
        turns += 1;
        assert.ok(turns <= 8, "stuck pagination cycle must close tools");
        if (!tools.length) {
          sawClose = true;
          return { content: "stopped stuck pagination cycle" };
        }
        return {
          content: `stuck cycle attempt ${turns}`,
          toolCalls: [
            modelCall(`cyc-clk-${turns}`, "click", { selector: ".next-page" }),
            modelCall(`cyc-ext-${turns}`, "extract_page"),
          ],
        };
      },
    },
  }).run("stuck pagination cycle");
  assert.equal(sawClose, true);
  assert.equal(clickExec, 2, "identical PAGE_LAST cycles must stop before a third click");
  assert.equal(extractExec, 2);
  const blocked = toolResultsOf(stuckCycle.history).filter((text) => /已拦截重复工具调用/.test(text));
  assert.ok(blocked.length >= 1);
  assert.match(blocked[0], /将重复已执行两轮的 2 步操作/);
  assert.ok(stuckCycle.traceSteps.some((step) => step.forceAnswerReason));
  console.log("PASS kernel identical PAGE_LAST pagination cycle is blocked as cycle_stuck and tools close");
}
