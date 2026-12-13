import assert from "node:assert/strict";
import {
  CHROME_LAST_TURN_FALLBACK,
  CHROME_LAST_TURN_NUDGE,
  createKernelAgentLoop,
  LOOP_ENGINE_ID,
  MAX_TURNS,
  modelOutputSample,
  resolveMaxTurns,
} from "../lib/agent/loop-kernel.js";
import { createChromeToolGate, executeChromeToolCalls, repeatLimitForTool } from "../lib/agent/chrome-loop-tools.js";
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

// Probe 1a: 90d multi-term search with exact hits does not block narrower 7d multi-term search.
{
  let histExec = 0;
  let turns = 0;
  const result = await createKernelAgentLoop({
    maxTurns: 0,
    systemPrompt: "test",
    tools: [{
      name: "search_history",
      execute: async (args) => {
        histExec += 1;
        const days = args.days ?? 7;
        return historyHeader({
          query: args.query,
          days,
          hitCount: days === 90 ? 3 : 2,
          cap: 20,
          truncated: false,
          digest: days === 90 ? "EXACT_90D_HITS" : "FALLBACK_7D_HITS",
        });
      },
    }],
    model: {
      async runTurn({ tools }) {
        turns += 1;
        if (!tools.length) return { content: "done" };
        if (turns === 1) return { toolCalls: [modelCall("p1a-1", "search_history", { query: "claude plan", days: 90 })] };
        if (turns === 2) return { toolCalls: [modelCall("p1a-2", "search_history", { query: "claude plan", days: 7 })] };
        return { content: "probe 1a ok" };
      },
    },
  }).run("probe 1a");
  assert.equal(histExec, 2, "90d multi-term search with 3 exact hits must not block 7d multi-term search");
  const results = toolResultsOf(result.history);
  assert.equal(results.filter((text) => /已拦截重复工具调用/.test(text)).length, 0);
  assert.match(results[1], /FALLBACK_7D_HITS/);
  console.log("PASS Probe 1a 90d multi-term search with exact hits does not block 7d multi-term search");
}

// Probe 1b: Truncated cap-3 multi-term search does not block narrower cap-2 multi-term search.
{
  let histExec = 0;
  let turns = 0;
  const result = await createKernelAgentLoop({
    maxTurns: 0,
    systemPrompt: "test",
    tools: [{
      name: "search_history",
      execute: async (args) => {
        histExec += 1;
        const cap = args.maxResults ?? 20;
        return historyHeader({
          query: args.query,
          days: args.days ?? 90,
          hitCount: cap,
          cap,
          truncated: true,
          digest: `CAP_${cap}_HITS`,
        });
      },
    }],
    model: {
      async runTurn({ tools }) {
        turns += 1;
        if (!tools.length) return { content: "done" };
        if (turns === 1) {
          return { toolCalls: [modelCall("p1b-1", "search_history", { query: "claude plan", days: 90, maxResults: 3 })] };
        }
        if (turns === 2) {
          return { toolCalls: [modelCall("p1b-2", "search_history", { query: "claude plan", days: 90, maxResults: 2 })] };
        }
        return { content: "probe 1b ok" };
      },
    },
  }).run("probe 1b");
  assert.equal(histExec, 2, "truncated cap-3 multi-term search must not block narrower cap-2 search");
  const results = toolResultsOf(result.history);
  assert.equal(results.filter((text) => /已拦截重复工具调用/.test(text)).length, 0);
  assert.match(results[1], /CAP_2_HITS/);
  console.log("PASS Probe 1b truncated cap-3 multi-term search does not block narrower cap-2 search");
}

// Probe 1c: Explicit days=7 returning 0 hits does not block omitted-days search that broadens to 90d.
{
  let histExec = 0;
  let turns = 0;
  const result = await createKernelAgentLoop({
    maxTurns: 0,
    systemPrompt: "test",
    tools: [{
      name: "search_history",
      execute: async (args) => {
        histExec += 1;
        if (Object.hasOwn(args, "days")) {
          return historyHeader({
            query: args.query,
            days: args.days,
            hitCount: 0,
            cap: 20,
            truncated: false,
            broadened: false,
            digest: "EMPTY_EXPLICIT_7D",
          });
        }
        return historyHeader({
          query: args.query,
          days: 90,
          hitCount: 1,
          cap: 20,
          truncated: false,
          broadened: true,
          digest: "BROADENED_90D_HIT https://claude.ai/chat",
        });
      },
    }],
    model: {
      async runTurn({ tools }) {
        turns += 1;
        if (!tools.length) return { content: "done" };
        if (turns === 1) return { toolCalls: [modelCall("p1c-1", "search_history", { query: "claude", days: 7 })] };
        if (turns === 2) return { toolCalls: [modelCall("p1c-2", "search_history", { query: "claude" })] };
        return { content: "probe 1c ok" };
      },
    },
  }).run("probe 1c");
  assert.equal(histExec, 2, "explicit days=7 empty result must not block omitted-days broadening retry");
  const results = toolResultsOf(result.history);
  assert.equal(results.filter((text) => /已拦截重复工具调用/.test(text)).length, 0);
  assert.match(results[1], /days=90\b/);
  assert.match(results[1], /returned=1\b/);
  assert.match(results[1], /broadened=true\b/);
  assert.match(results[1], /BROADENED_90D_HIT/);
  console.log("PASS Probe 1c explicit 7d empty search does not block omitted-days 90d broadening");
}

// Probe 2: web_search empty-query failure with { q } does not consume completion budget or block { text }.
{
  let webExec = 0;
  let turns = 0;
  const result = await createKernelAgentLoop({
    maxTurns: 0,
    systemPrompt: "test",
    tools: [{
      name: "web_search",
      execute: async (args) => {
        webExec += 1;
        if (!args.text) return "搜索词不能为空。";
        return `WEB_SEARCH_OK:${args.text} https://example.com/test`;
      },
    }],
    model: {
      async runTurn({ tools }) {
        turns += 1;
        if (!tools.length) return { content: "done" };
        if (turns <= 4) {
          return { content: `try q ${turns}`, toolCalls: [modelCall(`p2-${turns}`, "web_search", { q: "test" })] };
        }
        if (turns === 5) return { content: "try text", toolCalls: [modelCall("p2-5", "web_search", { text: "test" })] };
        return { content: "probe 2 ok" };
      },
    },
  }).run("probe 2");
  assert.equal(result.reason, "stop");
  assert.equal(webExec, 4, "3 failing { q } calls (past repeatLimit=2) + 4th blocked as repeated_error + 1 { text } call");
  const results = toolResultsOf(result.history);
  assert.equal(results[0], "搜索词不能为空。");
  assert.equal(results[1], "搜索词不能为空。");
  assert.equal(results[2], "搜索词不能为空。");
  assert.match(results[3], /已拦截重复工具调用/);
  assert.match(results[3], /连续 3 次返回相同错误/);
  assert.match(results[4], /WEB_SEARCH_OK:test/);
  assert.equal(results.filter((text) => /已拦截/.test(text)).length, 1);
  console.log("PASS Probe 2 web_search empty-query failures do not consume repeat budget or block { text } arg key");
}

// Probe 3: shadowed toString and cyclic tool inputs do not crash kernel loop or direct executeChromeToolCalls.
{
  let histExec = 0;
  let shellExec = 0;
  let turns = 0;
  const shadowed = await createKernelAgentLoop({
    maxTurns: 0,
    systemPrompt: "test",
    tools: [
      {
        name: "search_history",
        execute: async (args) => {
          histExec += 1;
          return `HIST_SHADOWED:${typeof args.query}`;
        },
      },
      {
        name: "run_shell",
        execute: async (args) => {
          shellExec += 1;
          return `SHELL_SHADOWED:${typeof args.command}`;
        },
      },
    ],
    model: {
      async runTurn({ tools }) {
        turns += 1;
        if (!tools.length || turns > 3) return { content: "shadowed handled" };
        if (turns === 1) {
          return {
            toolCalls: [
              { id: "p3-sh", name: "search_history", arguments: '{"query":{"toString":5}}' },
              { id: "p3-rs", name: "run_shell", arguments: '{"command":{"toString":5}}' },
            ],
          };
        }
        if (turns === 2) {
          return { toolCalls: [modelCall("p3-rs-ls", "run_shell", { command: "ls" })] };
        }
        return { toolCalls: [modelCall("p3-rs-rg", "run_shell", { command: "rg foo" })] };
      },
    },
  }).run("probe 3 shadowed toString");
  assert.equal(shadowed.reason, "stop");
  assert.equal(histExec, 1);
  assert.equal(shellExec, 3);
  const shadowedResults = toolResultsOf(shadowed.history);
  assert.deepEqual(shadowedResults, [
    "HIST_SHADOWED:object",
    "SHELL_SHADOWED:object",
    "SHELL_SHADOWED:string",
    "SHELL_SHADOWED:string",
  ]);

  let cyclicExec = 0;
  let cyclicTurns = 0;
  const cyclicArgs = { query: "cycle" };
  cyclicArgs.self = cyclicArgs;
  const cyclicRun = await createKernelAgentLoop({
    maxTurns: 0,
    systemPrompt: "test",
    tools: [{
      name: "search_history",
      execute: async (args) => {
        cyclicExec += 1;
        return `CYCLIC_OK:${args.query}:${args.self}`;
      },
    }],
    model: {
      async runTurn({ tools }) {
        cyclicTurns += 1;
        if (!tools.length || cyclicTurns > 1) return { content: "cyclic handled" };
        return {
          toolCalls: [{ id: "p3-cyc", name: "search_history", arguments: cyclicArgs }],
        };
      },
    },
  }).run("probe 3 cyclic arguments");
  assert.equal(cyclicRun.reason, "stop");
  assert.equal(cyclicExec, 1);
  assert.match(toolResultsOf(cyclicRun.history)[0], /^CYCLIC_OK:cycle:null$/);

  let directExec = 0;
  const directCyclic = { query: "direct-cycle" };
  directCyclic.self = directCyclic;
  const directResults = await executeChromeToolCalls({
    host: {
      tools: [
        {
          name: "search_history",
          execute: async (args) => {
            directExec += 1;
            return `DIRECT_OK_${directExec}:${typeof args.query}`;
          },
        },
        {
          name: "run_shell",
          execute: async (args) => {
            directExec += 1;
            return `DIRECT_SHELL_${directExec}:${typeof args.command}`;
          },
        },
      ],
    },
    toolCalls: [
      { toolCallId: "p3-dir-1", name: "search_history", input: directCyclic },
      { toolCallId: "p3-dir-2", name: "search_history", input: { query: { toString: 5 } } },
      { toolCallId: "p3-dir-3", name: "run_shell", input: { command: { toString: 5 } } },
    ],
    foldMessages: [],
    gate: createChromeToolGate(),
    sessionId: "probe-3-direct",
    onEvent: () => {},
    traceSteps: [],
    turn: 1,
  });
  assert.equal(directExec, 3);
  assert.equal(directResults.length, 3);
  assert.equal(directResults[0].ok, true);
  assert.equal(directResults[0].content, "DIRECT_OK_1:string");
  assert.equal(directResults[1].ok, true);
  assert.equal(directResults[1].content, "DIRECT_OK_2:object");
  assert.equal(directResults[2].ok, true);
  assert.equal(directResults[2].content, "DIRECT_SHELL_3:object");

  // Adversarial Finding 3 checks: modelOutputSample with cyclic inputs, repeatLimitForTool, non-string intercept reason, Object.create(null) error, duplicate block message.
  assert.doesNotThrow(() => modelOutputSample({ content: directCyclic, toolCalls: [{ name: "search_history", arguments: directCyclic }] }, 5));
  assert.doesNotThrow(() => repeatLimitForTool("click", { history: [], rawArgs: directCyclic }));
  let advTurns = 0;
  const advKernel = await createKernelAgentLoop({
    maxTurns: 0,
    systemPrompt: "test",
    interceptToolCall: async ({ tool }) => (
      tool.name === "blocked_tool" ? { allow: false, reason: { toString: 5 } } : { allow: true }
    ),
    tools: [
      { name: "blocked_tool", execute: async () => "never" },
      { name: "search_history", execute: async () => "KERNEL_SHADOW_DUP_OK" },
      { name: "null_proto_err", execute: async () => { throw Object.create(null); } },
    ],
    model: {
      async runTurn({ tools }) {
        advTurns += 1;
        if (!tools.length || advTurns > 4) return { content: "adversarial kernel probe 3 ok" };
        if (advTurns === 1) return { content: "s1", toolCalls: [{ id: "kadv-1", name: "blocked_tool", arguments: "{}" }] };
        if (advTurns === 2) return { content: "s2", toolCalls: [{ id: "kadv-2", name: "search_history", arguments: '{"query":{"toString":5}}' }] };
        if (advTurns === 3) return { content: "s3", toolCalls: [{ id: "kadv-3", name: "search_history", arguments: '{"query":{"toString":5}}' }] };
        return { content: "s4", toolCalls: [{ id: "kadv-4", name: "null_proto_err", arguments: "{}" }] };
      },
    },
  }).run("probe 3 kernel adversarial");
  assert.equal(advKernel.reason, "stop");
  const advKernelResults = toolResultsOf(advKernel.history);
  assert.equal(advKernelResults.length, 4);
  assert.match(advKernelResults[0], /"toString":5/);
  assert.equal(advKernelResults[1], "KERNEL_SHADOW_DUP_OK");
  assert.match(advKernelResults[2], /已拦截重复工具调用/);
  assert.equal(advKernelResults[3], "{}");
  console.log("PASS Probe 3 shadowed toString, null-prototype, intercept reason, and cyclic inputs do not crash kernel loop or executeChromeToolCalls");
}

// Probe 4a: implicit active-tab extract_page({}) x2 -> click(tabId=5) -> extract_page({}) executes 3 times with 0 blocks.
{
  let extractExec = 0;
  let clickExec = 0;
  let turns = 0;
  const result = await createKernelAgentLoop({
    maxTurns: 0,
    systemPrompt: "test",
    tools: [
      { name: "extract_page", execute: async () => { extractExec += 1; return `ACTIVE_PAGE_${extractExec}`; } },
      { name: "click", execute: async () => { clickExec += 1; return "clicked"; } },
    ],
    model: {
      async runTurn({ tools }) {
        turns += 1;
        if (!tools.length) return { content: "done" };
        const plan = [
          ["extract_page", {}],
          ["extract_page", {}],
          ["click", { tabId: 5, selector: "#btn" }],
          ["extract_page", {}],
        ];
        if (turns <= plan.length) {
          const [name, args] = plan[turns - 1];
          return { content: `p4a step ${turns}`, toolCalls: [modelCall(`p4a-${turns}`, name, args)] };
        }
        return { content: "probe 4a ok" };
      },
    },
  }).run("probe 4a");
  assert.equal(extractExec, 3, "implicit active-tab extract_page must refresh after click on tab 5");
  assert.equal(clickExec, 1);
  assert.equal(toolResultsOf(result.history).filter((text) => /已拦截重复工具调用/.test(text)).length, 0);
  console.log("PASS Probe 4a implicit active-tab extract_page re-executes after click on tab 5");
}

// Probe 4b: extract_pages({ tabIds: [5, 9] }) x2 -> click(tabId=9) -> extract_pages({ tabIds: [5, 9] }) executes 3 times with 0 blocks.
{
  let pagesExec = 0;
  let clickExec = 0;
  let turns = 0;
  const result = await createKernelAgentLoop({
    maxTurns: 0,
    systemPrompt: "test",
    tools: [
      { name: "extract_pages", execute: async () => { pagesExec += 1; return `MULTI_PAGES_${pagesExec}`; } },
      { name: "click", execute: async () => { clickExec += 1; return "clicked"; } },
    ],
    model: {
      async runTurn({ tools }) {
        turns += 1;
        if (!tools.length) return { content: "done" };
        const plan = [
          ["extract_pages", { tabIds: [5, 9] }],
          ["extract_pages", { tabIds: [5, 9] }],
          ["click", { tabId: 9, selector: "#btn" }],
          ["extract_pages", { tabIds: [5, 9] }],
        ];
        if (turns <= plan.length) {
          const [name, args] = plan[turns - 1];
          return { content: `p4b step ${turns}`, toolCalls: [modelCall(`p4b-${turns}`, name, args)] };
        }
        return { content: "probe 4b ok" };
      },
    },
  }).run("probe 4b");
  assert.equal(pagesExec, 3, "extract_pages([5, 9]) must refresh after click on tab 9");
  assert.equal(clickExec, 1);
  assert.equal(toolResultsOf(result.history).filter((text) => /已拦截重复工具调用/.test(text)).length, 0);
  console.log("PASS Probe 4b multi-tab extract_pages re-executes after click on member tab 9");
}

// Probe 5a: list_tabs({}) x2 -> web_search({ text: "hello" }) -> list_tabs({}) executes 3 times with 0 blocks.
{
  let listExec = 0;
  let webExec = 0;
  let turns = 0;
  const result = await createKernelAgentLoop({
    maxTurns: 0,
    systemPrompt: "test",
    tools: [
      { name: "list_tabs", execute: async () => { listExec += 1; return `TABS_STATE_${listExec}`; } },
      { name: "web_search", execute: async () => { webExec += 1; return "opened search tab https://example.com/?q=hello"; } },
    ],
    model: {
      async runTurn({ tools }) {
        turns += 1;
        if (!tools.length) return { content: "done" };
        const plan = [
          ["list_tabs", {}],
          ["list_tabs", {}],
          ["web_search", { text: "hello" }],
          ["list_tabs", {}],
        ];
        if (turns <= plan.length) {
          const [name, args] = plan[turns - 1];
          return { content: `p5a step ${turns}`, toolCalls: [modelCall(`p5a-${turns}`, name, args)] };
        }
        return { content: "probe 5a ok" };
      },
    },
  }).run("probe 5a");
  assert.equal(listExec, 3, "list_tabs must refresh after web_search opens a new tab");
  assert.equal(webExec, 1);
  assert.equal(toolResultsOf(result.history).filter((text) => /已拦截重复工具调用/.test(text)).length, 0);
  console.log("PASS Probe 5a web_search advances tabs epoch so list_tabs executes a 3rd time");
}

// Probe 5b: search_tool_artifact({ list: true, handle: "art_old" }) x2 -> archived extract_page (>6500 chars) -> 3rd call executes with 0 blocks.
{
  let artExec = 0;
  let extractExec = 0;
  let turns = 0;
  let archivedEvents = 0;
  const largePage = "LARGE_PAGE_BODY ".repeat(450); // 7200 chars > 6500
  assert.ok(largePage.length > 6500);
  const result = await createKernelAgentLoop({
    maxTurns: 0,
    systemPrompt: "test",
    tools: [
      { name: "search_tool_artifact", execute: async () => { artExec += 1; return `ARTIFACT_LIST_${artExec}`; } },
      { name: "extract_page", execute: async () => { extractExec += 1; return largePage; } },
    ],
    model: {
      async runTurn({ tools }) {
        turns += 1;
        if (!tools.length) return { content: "done" };
        const plan = [
          ["search_tool_artifact", { list: true, handle: "art_old" }],
          ["search_tool_artifact", { list: true, handle: "art_old" }],
          ["extract_page", {}],
          ["search_tool_artifact", { list: true, handle: "art_old" }],
        ];
        if (turns <= plan.length) {
          const [name, args] = plan[turns - 1];
          return { content: `p5b step ${turns}`, toolCalls: [modelCall(`p5b-${turns}`, name, args)] };
        }
        return { content: "probe 5b ok" };
      },
    },
  }).run("probe 5b", {
    sessionId: "probe-5b-session",
    onEvent: (ev) => {
      if (ev.type === "tool_archived") archivedEvents += 1;
    },
  });
  assert.equal(archivedEvents, 1, "extract_page >6500 chars must be archived by interceptToolOutput");
  assert.equal(extractExec, 1);
  assert.equal(artExec, 3, "archiving a new artifact must advance artifacts epoch for list-mode search_tool_artifact");
  assert.equal(toolResultsOf(result.history).filter((text) => /已拦截重复工具调用/.test(text)).length, 0);
  console.log("PASS Probe 5b archived tool output advances artifacts epoch for list-mode search_tool_artifact");
}

// Probe 6a: two native shell timeouts do not block attempt 3; long web page mentioning "connection timeout" still consumes budget.
{
  let shellExec = 0;
  let turns = 0;
  const shellRun = await createKernelAgentLoop({
    maxTurns: 0,
    systemPrompt: "test",
    tools: [{
      name: "run_shell",
      execute: async () => {
        shellExec += 1;
        if (shellExec <= 2) return "exit null · 超时 · 30000ms\n\n(无输出)";
        return "On branch main\nnothing to commit";
      },
    }],
    model: {
      async runTurn({ tools }) {
        turns += 1;
        if (!tools.length) return { content: "done" };
        if (turns <= 3) {
          return {
            content: `shell attempt ${turns}`,
            toolCalls: [modelCall(`p6a-sh-${turns}`, "run_shell", { command: "git status" })],
          };
        }
        return { content: "probe 6a shell ok" };
      },
    },
  }).run("probe 6a shell timeout");
  assert.equal(shellRun.reason, "stop");
  assert.equal(shellExec, 3, "two native shell timeouts must not block attempt 3");
  const shellResults = toolResultsOf(shellRun.history);
  assert.equal(shellResults.filter((text) => /已拦截/.test(text)).length, 0);
  assert.match(shellResults[2], /On branch main/);

  // 3 consecutive shell timeouts block attempt 4 as repeated_error.
  let repeatedTimeoutExec = 0;
  let repeatedTimeoutTurns = 0;
  const repeatedTimeoutRun = await createKernelAgentLoop({
    maxTurns: 0,
    systemPrompt: "test",
    tools: [{ name: "run_shell", execute: async () => { repeatedTimeoutExec += 1; return "exit null · 超时 · 30000ms\n\n(无输出)"; } }],
    model: {
      async runTurn({ tools }) {
        repeatedTimeoutTurns += 1;
        if (!tools.length || repeatedTimeoutTurns > 4) return { content: "done" };
        return {
          content: `timeout retry ${repeatedTimeoutTurns}`,
          toolCalls: [modelCall(`p6a-rt-${repeatedTimeoutTurns}`, "run_shell", { command: "git status" })],
        };
      },
    },
  }).run("probe 6a repeated shell timeout");
  assert.equal(repeatedTimeoutExec, 3);
  assert.match(toolResultsOf(repeatedTimeoutRun.history)[3], /连续 3 次返回相同错误/);

  const shortTimeoutPage = "Troubleshooting guide: how to debug a connection timeout in HTTP clients.";
  const longTimeoutPage = `Troubleshooting guide: how to debug a connection timeout in production services. ${"Details ".repeat(80)}`;
  assert.ok(shortTimeoutPage.length <= 400);
  assert.ok(longTimeoutPage.length > 400);
  for (const [label, body] of [["short", shortTimeoutPage], ["long", longTimeoutPage]]) {
    let extractExec = 0;
    let pageTurns = 0;
    const pageRun = await createKernelAgentLoop({
      maxTurns: 0,
      systemPrompt: "test",
      tools: [{
        name: "extract_page",
        execute: async () => {
          extractExec += 1;
          return body;
        },
      }],
      model: {
        async runTurn({ tools }) {
          pageTurns += 1;
          if (!tools.length) return { content: "done" };
          if (pageTurns <= 3) {
            return {
              content: `extract ${label} attempt ${pageTurns}`,
              toolCalls: [modelCall(`p6a-pg-${label}-${pageTurns}`, "extract_page")],
            };
          }
          return { content: "probe 6a page ok" };
        },
      },
    }).run(`probe 6a ${label} page mentioning connection timeout`);
    assert.equal(extractExec, 2, `a legitimate ${label} page mentioning 'connection timeout' must still consume completion budget`);
    const pageBlocks = toolResultsOf(pageRun.history).filter((text) => /已拦截重复工具调用/.test(text));
    assert.equal(pageBlocks.length, 1);
  }
  console.log("PASS Probe 6a native shell timeouts allow retry 3, block 4th as repeated_error, and short/long ok pages block call 3");
}

// Probe 6b: resumed run with 2 prior read_file / run_shell timeout results in history does not block retries.
{
  let readExec = 0;
  let shellExec = 0;
  let turns = 0;
  const priorHistory = [
    { role: "user", content: "Read a.js" },
    {
      role: "assistant",
      content: "Reading a.js (attempt 1)",
      tool_calls: [{ id: "prev-rf-1", type: "function", function: { name: "read_file", arguments: JSON.stringify({ path: "a.js" }) } }],
    },
    { role: "tool", tool_call_id: "prev-rf-1", content: "temporary connection timeout" },
    {
      role: "assistant",
      content: "Reading a.js (attempt 2)",
      tool_calls: [{ id: "prev-rf-2", type: "function", function: { name: "read_file", arguments: JSON.stringify({ path: "a.js" }) } }],
    },
    { role: "tool", tool_call_id: "prev-rf-2", content: "temporary connection timeout" },
    {
      role: "assistant",
      content: "Shell attempt 1",
      tool_calls: [{ id: "prev-sh-1", type: "function", function: { name: "run_shell", arguments: JSON.stringify({ command: "git status" }) } }],
    },
    { role: "tool", tool_call_id: "prev-sh-1", content: "exit null · 超时 · 30000ms\n\n(无输出)" },
    {
      role: "assistant",
      content: "Shell attempt 2",
      tool_calls: [{ id: "prev-sh-2", type: "function", function: { name: "run_shell", arguments: JSON.stringify({ command: "git status" }) } }],
    },
    { role: "tool", tool_call_id: "prev-sh-2", content: "exit null · 超时 · 30000ms\n\n(无输出)" },
  ];
  const resumed = await createKernelAgentLoop({
    maxTurns: 0,
    systemPrompt: "test",
    tools: [
      { name: "read_file", execute: async () => { readExec += 1; return "RESUMED_FILE_BODY"; } },
      { name: "run_shell", execute: async () => { shellExec += 1; return "RESUMED_SHELL_BODY"; } },
    ],
    model: {
      async runTurn({ tools }) {
        turns += 1;
        if (!tools.length || turns > 1) return { content: "probe 6b ok" };
        return {
          content: "Retrying read_file and run_shell after resume",
          toolCalls: [
            modelCall("p6b-rf", "read_file", { path: "a.js" }),
            modelCall("p6b-sh", "run_shell", { command: "git status" }),
          ],
        };
      },
    },
  }).run("", { resume: true, history: priorHistory });
  assert.equal(resumed.reason, "stop");
  assert.equal(readExec, 1, "resumed run must ignore prior timeout results when seeding repeat budget");
  assert.equal(shellExec, 1, "resumed run must ignore prior native shell timeout results when seeding repeat budget");
  const results = toolResultsOf(resumed.history);
  assert.equal(results.filter((text) => /已拦截重复工具调用/.test(text)).length, 0);
  assert.equal(results.at(-2), "RESUMED_FILE_BODY");
  assert.equal(results.at(-1), "RESUMED_SHELL_BODY");
  console.log("PASS Probe 6b resumed run with prior read_file and run_shell timeouts allows retries");
}

// Probe 6c: 3 ENOENT read_file errors block 4th as repeated_error, then write_file immediately unblocks the next read_file.
{
  let readExec = 0;
  let writeExec = 0;
  let fileExists = false;
  let turns = 0;
  const result = await createKernelAgentLoop({
    maxTurns: 0,
    systemPrompt: "test",
    tools: [
      {
        name: "read_file",
        execute: async (args) => {
          readExec += 1;
          if (!fileExists) throw new Error(`ENOENT: ${args.path}`);
          return "ok";
        },
      },
      {
        name: "write_file",
        execute: async (args) => {
          writeExec += 1;
          fileExists = true;
          return `wrote ${args.path}`;
        },
      },
    ],
    model: {
      async runTurn({ tools }) {
        turns += 1;
        if (!tools.length) return { content: "done" };
        const plan = [
          ["read_file", { path: "missing.txt" }],
          ["read_file", { path: "missing.txt" }],
          ["read_file", { path: "missing.txt" }],
          ["read_file", { path: "missing.txt" }],
          ["write_file", { path: "missing.txt", content: "ok" }],
          ["read_file", { path: "missing.txt" }],
        ];
        if (turns <= plan.length) {
          const [name, args] = plan[turns - 1];
          return { content: `p6c step ${turns}`, toolCalls: [modelCall(`p6c-${turns}`, name, args)] };
        }
        return { content: "probe 6c ok" };
      },
    },
  }).run("probe 6c");
  assert.equal(result.reason, "stop");
  assert.equal(readExec, 4, "3 failing reads + 4th blocked + 1 succeeding read after write_file");
  assert.equal(writeExec, 1);
  const results = toolResultsOf(result.history);
  const blocked = results.filter((text) => /已拦截重复工具调用/.test(text));
  assert.equal(blocked.length, 1, "only the 4th read_file before write_file must be blocked");
  assert.match(blocked[0], /连续 3 次返回相同错误/);
  assert.match(blocked[0], /ENOENT: missing\.txt/);
  assert.equal(results.at(-1), "ok", "read_file after write_file must execute and return file contents");
  console.log("PASS Probe 6c three ENOENT read_file errors block call 4 as repeated_error and write_file unblocks next read");
}

// Probe 7a-7d: exact full-cycle cap for 2-step & 3-step cycles, both batched and separate turns.
for (const scenario of [
  {
    label: "7a 2-step batched",
    batched: true,
    steps: [
      ["click", { selector: ".next-page" }, "ok"],
      ["extract_page", {}, "PAGE_LAST"],
    ],
    expectedActions: 4,
    expectedPeriod: 2,
  },
  {
    label: "7b 2-step separate turns",
    batched: false,
    steps: [
      ["click", { selector: ".next-page" }, "ok"],
      ["extract_page", {}, "PAGE_LAST"],
    ],
    expectedActions: 4,
    expectedPeriod: 2,
  },
  {
    label: "7c 3-step batched",
    batched: true,
    steps: [
      ["click", { selector: ".next-page" }, "ok"],
      ["get_page_info", {}, "INFO_LAST"],
      ["extract_page", {}, "PAGE_LAST"],
    ],
    expectedActions: 6,
    expectedPeriod: 3,
  },
  {
    label: "7d 3-step separate turns",
    batched: false,
    steps: [
      ["click", { selector: ".next-page" }, "ok"],
      ["get_page_info", {}, "INFO_LAST"],
      ["extract_page", {}, "PAGE_LAST"],
    ],
    expectedActions: 6,
    expectedPeriod: 3,
  },
]) {
  const counts = Object.fromEntries(scenario.steps.map(([name]) => [name, 0]));
  let turns = 0;
  let sawClose = false;
  const run = await createKernelAgentLoop({
    maxTurns: 0,
    systemPrompt: "test",
    tools: scenario.steps.map(([name, , output]) => ({
      name,
      execute: async () => {
        counts[name] += 1;
        return output;
      },
    })),
    model: {
      async runTurn({ tools }) {
        turns += 1;
        assert.ok(turns <= 12, `${scenario.label}: stuck cycle must close tools promptly`);
        if (!tools.length) {
          sawClose = true;
          return { content: `closed ${scenario.label}` };
        }
        const toolCalls = scenario.batched
          ? scenario.steps.map(([name, args], idx) => modelCall(`p7-${turns}-${idx}`, name, args))
          : (() => {
              const [name, args] = scenario.steps[(turns - 1) % scenario.steps.length];
              return [modelCall(`p7-${turns}`, name, args)];
            })();
        return {
          // Vary prose each turn so closing tools is driven strictly by cycle_stuck + blocked-turn gating.
          content: `${scenario.label} distinct prose turn ${turns}`,
          toolCalls,
        };
      },
    },
  }).run(`probe ${scenario.label}`);
  const totalActions = Object.values(counts).reduce((sum, n) => sum + n, 0);
  assert.equal(sawClose, true, `${scenario.label}: tools must close`);
  assert.equal(totalActions, scenario.expectedActions, `${scenario.label}: exact total action count`);
  for (const [name] of scenario.steps) {
    assert.equal(counts[name], 2, `${scenario.label}: ${name} must execute exactly twice`);
  }
  const blocks = toolResultsOf(run.history).filter((text) => /已拦截重复工具调用/.test(text));
  const minBlocks = scenario.batched ? scenario.expectedPeriod : 2;
  assert.ok(blocks.length >= minBlocks, `${scenario.label}: expected at least ${minBlocks} cycle_stuck blocks, got ${blocks.length}`);
  for (const block of blocks) {
    assert.match(block, new RegExp(`将重复已执行两轮的 ${scenario.expectedPeriod} 步操作`));
  }
  assert.ok(run.traceSteps.some((step) => step.forceAnswerReason && step.forceAnswerReason !== "verbatim_repetition"));
  console.log(`PASS Probe ${scenario.label} executes exactly ${scenario.expectedActions} actions and closes tools`);
}

// Probe 7e: Cycle 3 in reversed order ([extract_page, click]) still blocks all cycle members at 4 actions.
{
  let clickExec = 0;
  let extractExec = 0;
  let turns = 0;
  let sawClose = false;
  const run = await createKernelAgentLoop({
    maxTurns: 0,
    systemPrompt: "test",
    tools: [
      { name: "click", execute: async () => { clickExec += 1; return "ok"; } },
      { name: "extract_page", execute: async () => { extractExec += 1; return "PAGE_LAST"; } },
    ],
    model: {
      async runTurn({ tools }) {
        turns += 1;
        assert.ok(turns <= 8, "probe 7e must close tools");
        if (!tools.length) {
          sawClose = true;
          return { content: "closed 7e" };
        }
        const toolCalls = turns <= 2
          ? [modelCall(`p7e-clk-${turns}`, "click", { selector: ".next-page" }), modelCall(`p7e-ext-${turns}`, "extract_page")]
          : [modelCall(`p7e-ext-${turns}`, "extract_page"), modelCall(`p7e-clk-${turns}`, "click", { selector: ".next-page" })];
        return { content: `7e distinct prose turn ${turns}`, toolCalls };
      },
    },
  }).run("probe 7e");
  assert.equal(sawClose, true);
  assert.equal(clickExec, 2);
  assert.equal(extractExec, 2);
  assert.equal(clickExec + extractExec, 4);
  const blocks = toolResultsOf(run.history).filter((text) => /已拦截重复工具调用/.test(text));
  assert.ok(blocks.length >= 2);
  for (const block of blocks) assert.match(block, /将重复已执行两轮的 2 步操作/);
  console.log("PASS Probe 7e reversed Cycle 3 order still executes exactly 4 actions and blocks every member");
}

// Probe 8a: 15 advancing native [click('.next-page'), extract_page()] pages with identical planning prose.
{
  let clickExec = 0;
  let extractExec = 0;
  let turns = 0;
  const run = await createKernelAgentLoop({
    maxTurns: 0,
    systemPrompt: "test",
    tools: [
      { name: "click", execute: async () => { clickExec += 1; return "ok"; } },
      { name: "extract_page", execute: async () => { extractExec += 1; return `PAGE ${extractExec}`; } },
    ],
    model: {
      async runTurn({ tools }) {
        turns += 1;
        assert.ok(tools.length > 0, "advancing native pagination must keep tools open for all 15 pages");
        if (turns <= 15) {
          return {
            content: "Moving to the next page.",
            toolCalls: [
              modelCall(`p8a-clk-${turns}`, "click", { selector: ".next-page" }),
              modelCall(`p8a-ext-${turns}`, "extract_page"),
            ],
          };
        }
        return { content: "Finished 15 native pages." };
      },
    },
  }).run("probe 8a");
  assert.equal(run.reason, "stop");
  assert.equal(clickExec, 15);
  assert.equal(extractExec, 15);
  assert.equal(run.traceSteps.some((step) => step.forceAnswerReason), false);
  console.log("PASS Probe 8a 15 advancing native click+extract pages with identical prose succeed without forceAnswer");
}

// Probe 8b: 12 advancing native scroll_page calls with identical prose and advancing scrollY output.
{
  let scrollExec = 0;
  let turns = 0;
  const run = await createKernelAgentLoop({
    maxTurns: 0,
    systemPrompt: "test",
    tools: [
      {
        name: "scroll_page",
        execute: async () => {
          scrollExec += 1;
          return `scrollY=${scrollExec * 800}`;
        },
      },
    ],
    model: {
      async runTurn({ tools }) {
        turns += 1;
        assert.ok(tools.length > 0, "advancing scroll_page must keep tools open for all 12 pages");
        if (turns <= 12) {
          return {
            content: "Scrolling to the next page.",
            toolCalls: [modelCall(`p8b-scr-${turns}`, "scroll_page", { direction: "down" })],
          };
        }
        return { content: "Finished 12 scroll pages." };
      },
    },
  }).run("probe 8b");
  assert.equal(run.reason, "stop");
  assert.equal(scrollExec, 12);
  assert.equal(run.traceSteps.some((step) => step.forceAnswerReason), false);
  console.log("PASS Probe 8b 12 advancing scroll_page turns with identical prose succeed without forceAnswer");
}

// Probe 8c: 12 advancing pages via salvaged Qwen XML calls with identical planning prose.
{
  let clickExec = 0;
  let extractExec = 0;
  let turns = 0;
  const xmlTurn =
    "Moving to the next page.\n" +
    "<tool_call>\n<function=click>\n<parameter=selector>.next-page</parameter>\n</function>\n</tool_call>\n" +
    "<tool_call>\n<function=extract_page>\n</function>\n</tool_call>";
  const run = await createKernelAgentLoop({
    maxTurns: 0,
    systemPrompt: "test",
    tools: [
      { name: "click", execute: async () => { clickExec += 1; return "ok"; } },
      { name: "extract_page", execute: async () => { extractExec += 1; return `PAGE ${extractExec}`; } },
    ],
    model: {
      async runTurn({ tools }) {
        turns += 1;
        assert.ok(tools.length > 0, "advancing salvaged XML pagination must keep tools open for all 12 pages");
        if (turns <= 12) {
          return { content: xmlTurn, toolCalls: [] };
        }
        return { content: "Finished 12 salvaged XML pages.", toolCalls: [] };
      },
    },
  }).run("probe 8c");
  assert.equal(run.reason, "stop");
  assert.equal(clickExec, 12);
  assert.equal(extractExec, 12);
  assert.equal(run.traceSteps.some((step) => step.forceAnswerReason), false);
  console.log("PASS Probe 8c 12 advancing salvaged Qwen XML pages with identical prose succeed without forceAnswer");
}

// Probe 8d: stuck pagination with identical planning prose still stops at exactly 4 actions and closes tools.
{
  let clickExec = 0;
  let extractExec = 0;
  let turns = 0;
  let sawClose = false;
  const run = await createKernelAgentLoop({
    maxTurns: 0,
    systemPrompt: "test",
    tools: [
      { name: "click", execute: async () => { clickExec += 1; return "ok"; } },
      { name: "extract_page", execute: async () => { extractExec += 1; return "PAGE_LAST"; } },
    ],
    model: {
      async runTurn({ tools }) {
        turns += 1;
        assert.ok(turns <= 8, "stuck pagination with identical prose must close tools");
        if (!tools.length) {
          sawClose = true;
          return { content: "Stopped stuck identical-prose pagination." };
        }
        return {
          content: "Moving to the next page.",
          toolCalls: [
            modelCall(`p8d-clk-${turns}`, "click", { selector: ".next-page" }),
            modelCall(`p8d-ext-${turns}`, "extract_page"),
          ],
        };
      },
    },
  }).run("probe 8d");
  assert.equal(sawClose, true);
  assert.equal(clickExec, 2);
  assert.equal(extractExec, 2);
  assert.equal(clickExec + extractExec, 4);
  const blocks8d = toolResultsOf(run.history).filter((text) => /已拦截重复工具调用/.test(text));
  assert.ok(blocks8d.length >= 2, "both calls in stuck Cycle 3 must be blocked");
  for (const block of blocks8d) assert.match(block, /将重复已执行两轮的 2 步操作/);
  assert.ok(run.traceSteps.some((step) => step.forceAnswerReason && step.forceAnswerReason !== "verbatim_repetition"));
  console.log("PASS Probe 8d stuck pagination with identical planning prose still stops at 4 actions and closes tools");
}

// Probe 8e: single-call blind-ack pagination runs up to blindPaginationCap (12) without premature verbatim_repetition, then stops via noop_stuck.
{
  let pressExec = 0;
  let turns = 0;
  let sawClose = false;
  const run = await createKernelAgentLoop({
    maxTurns: 0,
    systemPrompt: "test",
    tools: [
      {
        name: "press_key",
        execute: async () => {
          pressExec += 1;
          return JSON.stringify({ ok: true, action: "press_key", key: "PageDown", focusSource: "body" });
        },
      },
    ],
    model: {
      async runTurn({ tools }) {
        turns += 1;
        assert.ok(turns <= 20, "blind-ack pagination must stop after blindPaginationCap");
        if (!tools.length) {
          sawClose = true;
          return { content: "Stopped blind-ack pagination at cap." };
        }
        return {
          content: "Paging down.",
          toolCalls: [modelCall(`p8e-key-${turns}`, "press_key", { key: "PageDown" })],
        };
      },
    },
  }).run("probe 8e");
  assert.equal(sawClose, true);
  assert.equal(pressExec, 12, "blind-ack press_key pagination must run all 12 calls before noop_stuck stops it");
  assert.ok(toolResultsOf(run.history).some((text) => /已拦截重复工具调用/.test(text) && /连续 12 次返回相同结果/.test(text)));
  console.log("PASS Probe 8e blind-ack press_key pagination reaches cap 12 and stops cleanly via noop_stuck");
}

// Probe 8f: 12 advancing pages with a non-matching click selector (button.chevron) + extract_page and identical prose.
{
  let clickExec = 0;
  let extractExec = 0;
  let turns = 0;
  const run = await createKernelAgentLoop({
    maxTurns: 0,
    systemPrompt: "test",
    tools: [
      { name: "click", execute: async () => { clickExec += 1; return "ok"; } },
      { name: "extract_page", execute: async () => { extractExec += 1; return `CHEVRON PAGE ${extractExec}`; } },
    ],
    model: {
      async runTurn({ tools }) {
        turns += 1;
        assert.ok(tools.length > 0, "advancing chevron pagination must keep tools open for all 12 pages");
        if (turns <= 12) {
          return {
            content: "Moving to the next page.",
            toolCalls: [
              modelCall(`p8f-clk-${turns}`, "click", { selector: "button.chevron" }),
              modelCall(`p8f-ext-${turns}`, "extract_page"),
            ],
          };
        }
        return { content: "Finished 12 chevron pages." };
      },
    },
  }).run("probe 8f");
  assert.equal(run.reason, "stop");
  assert.equal(clickExec, 12);
  assert.equal(extractExec, 12);
  assert.equal(run.traceSteps.some((step) => step.forceAnswerReason), false);
  console.log("PASS Probe 8f 12 advancing non-matching-selector click+extract pages with identical prose succeed");
}

// Probe 8g: 10 advancing pages in separate turns (click then extract_page) with identical per-step prose.
{
  let clickExec = 0;
  let extractExec = 0;
  let turns = 0;
  const run = await createKernelAgentLoop({
    maxTurns: 0,
    systemPrompt: "test",
    tools: [
      { name: "click", execute: async () => { clickExec += 1; return "ok"; } },
      { name: "extract_page", execute: async () => { extractExec += 1; return `SEP PAGE ${extractExec}`; } },
    ],
    model: {
      async runTurn({ tools }) {
        turns += 1;
        assert.ok(tools.length > 0, "separate-turn advancing pagination must keep tools open");
        if (turns > 20) return { content: "Finished 10 separate-turn pages." };
        if (turns % 2 === 1) {
          return { content: "Next page.", toolCalls: [modelCall(`p8g-clk-${turns}`, "click", { selector: ".next-page" })] };
        }
        return { content: "Reading page.", toolCalls: [modelCall(`p8g-ext-${turns}`, "extract_page")] };
      },
    },
  }).run("probe 8g");
  assert.equal(run.reason, "stop");
  assert.equal(clickExec, 10);
  assert.equal(extractExec, 10);
  assert.equal(run.traceSteps.some((step) => step.forceAnswerReason), false);
  console.log("PASS Probe 8g 10 advancing separate-turn click/extract pages with identical per-step prose succeed");
}

// Probe 8h: mixed pagination + lookup ([scroll_page, search_history]) with identical prose still trips verbatim_repetition at 3.
{
  const seenTools = [];
  const run = await createKernelAgentLoop({
    maxTurns: 10,
    systemPrompt: "test",
    tools: [
      { name: "scroll_page", execute: async () => `scrollY=${seenTools.length * 400}` },
      { name: "search_history", execute: async () => "HISTORY_HIT" },
    ],
    model: {
      async runTurn({ tools }) {
        const turn = seenTools.length;
        seenTools.push(exposedNames(tools));
        if (!tools.length || turn >= 5) return { content: "Stopped mixed pagination+lookup repetition." };
        return {
          content: "Scrolling and searching again.",
          toolCalls: [
            modelCall(`p8h-scr-${turn}`, "scroll_page", { direction: "down" }),
            modelCall(`p8h-hist-${turn}`, "search_history", { query: "foo" }),
          ],
        };
      },
    },
  }).run("probe 8h");
  assert.deepEqual(seenTools.map((names) => names.length), [2, 2, 2, 0]);
  assert.ok(run.traceSteps.some((step) => step.forceAnswerReason === "verbatim_repetition"));
  console.log("PASS Probe 8h mixed pagination + lookup repeated turns still trip verbatim_repetition at 3");
}

// --- Wave 2b edge-case regression probes (Probes 9a-9e) ---
// Probe 9a (P1 #1): 6000-nested arrays JSON payload in kernel & cyclic c.input in foldMessages passed to executeChromeToolCalls.
{
  const deepJson = "[".repeat(6000) + "]".repeat(6000);
  let deepExec = 0;
  let turns = 0;
  const run = await createKernelAgentLoop({
    maxTurns: 4,
    systemPrompt: "test",
    tools: [{ name: "extract_page", execute: async () => { deepExec += 1; return deepJson; } }],
    model: {
      async runTurn({ tools }) {
        turns += 1;
        if (turns === 1 && tools.length) {
          return { content: "", toolCalls: [{ id: "p9a-deep", name: "extract_page", arguments: deepJson }] };
        }
        return { content: "Kernel handled 6000-nested arrays." };
      },
    },
  }).run("probe 9a deep nested arrays");
  assert.equal(deepExec, 1);
  assert.equal(run.reason, "stop");
  assert.equal(run.text, "Kernel handled 6000-nested arrays.");

  const cyclicInput = { query: "prior" };
  cyclicInput.self = cyclicInput;
  const gate = createChromeToolGate();
  let callExec = 0;
  const results = await executeChromeToolCalls({
    host: { tools: [{ name: "extract_page", execute: async () => { callExec += 1; return "OK_AFTER_CYCLIC_FOLD"; } }] },
    toolCalls: [{ toolCallId: "p9a-live", name: "extract_page", input: {} }],
    foldMessages: [
      { role: "user", parts: [{ type: "text", text: "prior" }] },
      { role: "assistant", parts: [{ type: "tool_call", toolCallId: "p9a-prev", name: "search_history", input: cyclicInput }] },
      { role: "tool", parts: [{ type: "tool_result", toolCallId: "p9a-prev", name: "search_history", ok: true, content: "ok" }] },
    ],
    gate,
    sessionId: "p9a-cyclic-fold",
    onEvent: () => {},
    traceSteps: [],
    turn: 1,
  });
  assert.equal(callExec, 1);
  assert.equal(results[0].ok, true);
  assert.equal(results[0].content, "OK_AFTER_CYCLIC_FOLD");
  console.log("PASS Probe 9a kernel handles 6000-nested arrays and cyclic foldMessages without throwing");
}

// Probe 9b (P1 #2): list_tabs({}) x2 -> web_search({ text: "hello", newTab: false }) -> list_tabs({}) executes 3 times cleanly.
{
  let listExec = 0;
  let webExec = 0;
  let turns = 0;
  const run = await createKernelAgentLoop({
    maxTurns: 0,
    systemPrompt: "test",
    tools: [
      { name: "list_tabs", execute: async () => { listExec += 1; return `TABS_SAME_TAB_${listExec}`; } },
      { name: "web_search", execute: async () => { webExec += 1; return "searched in current tab"; } },
    ],
    model: {
      async runTurn({ tools }) {
        turns += 1;
        if (!tools.length) return { content: "done" };
        const plan = [
          ["list_tabs", {}],
          ["list_tabs", {}],
          ["web_search", { text: "hello", newTab: false }],
          ["list_tabs", {}],
        ];
        if (turns <= plan.length) {
          const [name, args] = plan[turns - 1];
          return { content: `p9b step ${turns}`, toolCalls: [modelCall(`p9b-${turns}`, name, args)] };
        }
        return { content: "probe 9b ok" };
      },
    },
  }).run("probe 9b");
  assert.equal(listExec, 3, "list_tabs must refresh after web_search({ newTab: false })");
  assert.equal(webExec, 1);
  assert.equal(toolResultsOf(run.history).filter((text) => /已拦截重复工具调用/.test(text)).length, 0);
  console.log("PASS Probe 9b web_search({ newTab: false }) refreshes tabs epoch for list_tabs");
}

// Probe 9c (P1 #3): search_tool_artifact({ list: true, handle: "art_old" }) x2 -> long native timeout archived -> resume from kernel history -> executes cleanly.
{
  let artExec = 0;
  let shellExec = 0;
  let archivedEvents = 0;
  let turns1 = 0;
  const longTimeout = `exit null · 超时 · 30000ms\n${"KERNEL_TIMEOUT_LINE\n".repeat(400)}`;
  assert.ok(longTimeout.length > 6500);
  const tools = [
    { name: "search_tool_artifact", execute: async () => { artExec += 1; return `KERNEL_ART_LIST_${artExec}`; } },
    { name: "run_shell", execute: async () => { shellExec += 1; return longTimeout; } },
  ];
  const run1 = await createKernelAgentLoop({
    maxTurns: 0,
    systemPrompt: "test",
    tools,
    model: {
      async runTurn({ tools: active }) {
        turns1 += 1;
        if (!active.length) return { content: "run1 done" };
        const plan = [
          ["search_tool_artifact", { list: true, handle: "art_old" }],
          ["search_tool_artifact", { list: true, handle: "art_old" }],
          ["run_shell", { command: "rg slow" }],
        ];
        if (turns1 <= plan.length) {
          const [name, args] = plan[turns1 - 1];
          return { content: `p9c r1 step ${turns1}`, toolCalls: [modelCall(`p9c-r1-${turns1}`, name, args)] };
        }
        return { content: "run1 paused after archived timeout" };
      },
    },
  }).run("probe 9c run 1", {
    sessionId: "p9c-kernel-resume-session",
    onEvent: (ev) => { if (ev.type === "tool_archived") archivedEvents += 1; },
  });
  assert.equal(archivedEvents, 1, "long native timeout must be archived by interceptToolOutput");
  assert.equal(artExec, 2);
  assert.equal(shellExec, 1);

  let turns2 = 0;
  const run2 = await createKernelAgentLoop({
    maxTurns: 0,
    systemPrompt: "test",
    tools,
    model: {
      async runTurn({ tools: active }) {
        turns2 += 1;
        if (turns2 === 1 && active.length) {
          return {
            content: "p9c resumed list",
            toolCalls: [modelCall("p9c-r2-1", "search_tool_artifact", { list: true, handle: "art_old" })],
          };
        }
        return { content: "probe 9c resumed ok" };
      },
    },
  }).run("", { resume: true, history: run1.history, sessionId: "p9c-kernel-resume-session" });
  assert.equal(artExec, 3, "resumed search_tool_artifact({ list: true, handle: 'art_old' }) must execute cleanly");
  assert.equal(toolResultsOf(run2.history).filter((text) => /已拦截/.test(text)).length, 0);
  console.log("PASS Probe 9c resuming kernel session after archived shell timeout advances artifacts epoch");
}

// Probe 9d (P1 #4): two identical rg calls returning native timeout do NOT trip 同类搜索已执行 2 次 on attempt 3.
{
  let rgExec = 0;
  let turns = 0;
  const run = await createKernelAgentLoop({
    maxTurns: 0,
    systemPrompt: "test",
    tools: [{
      name: "run_shell",
      execute: async () => {
        rgExec += 1;
        if (rgExec <= 2) return "exit null · 超时 · 30000ms\n\n(无输出)";
        return "packages/theme.css:10: custom css theme";
      },
    }],
    model: {
      async runTurn({ tools }) {
        turns += 1;
        if (!tools.length) return { content: "done" };
        if (turns <= 3) {
          return {
            content: `p9d rg attempt ${turns}`,
            toolCalls: [modelCall(`p9d-rg-${turns}`, "run_shell", { command: 'rg -n "custom css theme" packages' })],
          };
        }
        return { content: "probe 9d rg succeeded on attempt 3" };
      },
    },
  }).run("probe 9d");
  assert.equal(rgExec, 3, "attempt 3 must execute without tripping 同类搜索已执行 2 次");
  const results = toolResultsOf(run.history);
  assert.equal(results.filter((text) => /已拦截|同类搜索|代码搜索已/.test(text)).length, 0);
  assert.match(results[2], /packages\/theme\.css/);
  console.log("PASS Probe 9d two native rg timeouts do not trip similar-search limit on attempt 3 in kernel");
}

// Probe 9e (P2 #5): omitted-days search_history({ query: "foo" }) broadened=true days=90 returned=1 allows explicit days=7.
{
  let histExec = 0;
  let turns = 0;
  const run = await createKernelAgentLoop({
    maxTurns: 0,
    systemPrompt: "test",
    tools: [{
      name: "search_history",
      execute: async (args) => {
        histExec += 1;
        if (histExec === 1) {
          return historyHeader({
            query: args.query, days: 90, hitCount: 1, cap: 20, truncated: false, broadened: true, digest: "OLD_HIT_45D",
          });
        }
        return historyHeader({
          query: args.query, days: 7, hitCount: 0, cap: 20, truncated: false, broadened: false, digest: "NO_RECENT_HIT",
        });
      },
    }],
    model: {
      async runTurn({ tools }) {
        turns += 1;
        if (!tools.length) return { content: "done" };
        if (turns === 1) {
          return { content: "p9e step 1", toolCalls: [modelCall("p9e-1", "search_history", { query: "foo" })] };
        }
        if (turns === 2) {
          return { content: "p9e step 2", toolCalls: [modelCall("p9e-2", "search_history", { query: "foo", days: 7 })] };
        }
        return { content: "probe 9e ok" };
      },
    },
  }).run("probe 9e");
  assert.equal(histExec, 2, "explicit days=7 must execute cleanly after broadened 90d default search");
  const results = toolResultsOf(run.history);
  assert.equal(results.filter((text) => /已拦截/.test(text)).length, 0);
  assert.match(results[0], /days=90 returned=1.*broadened=true/);
  assert.match(results[1], /days=7 returned=0.*broadened=false/);
  console.log("PASS Probe 9e broadened 90d default search does not block explicit days: 7 search in kernel");
}
