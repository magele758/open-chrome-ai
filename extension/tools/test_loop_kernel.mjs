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
let repeatTurns = 0;
const repeater = createKernelAgentLoop({
  maxTurns: 0,
  systemPrompt: "test",
  tools: [{ name: "extract_page", execute: async () => { repeatExec += 1; return "PAGE"; } }],
  model: {
    async runTurn() {
      repeatTurns += 1;
      if (repeatTurns >= 4) return { content: "done", toolCalls: [] };
      return { content: "", toolCalls: [{ id: `r${repeatTurns}`, name: "extract_page", arguments: "{}" }] };
    },
  },
});
const repeated = await repeater.run("again");
assert.equal(repeatExec, 2, "third identical call must not execute");
assert.equal(repeated.history.filter((m) => m.role === "tool" && /重复/.test(m.content || "")).length, 1);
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

function qwenToolCall(name, query) {
  return `<tool_call>\n<function=${name}>\n<parameter=query>${query}</parameter>\n</function>\n</tool_call>`;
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

for (const { name, wrapText, wrapError, valid } of [
  { name: "answer", wrapText: "Answer based on the saved evidence.", valid: true },
  { name: "blank", wrapText: "  ", valid: false },
  { name: "leaked markup", wrapText: `Possible answer.\n${qwenToolCall("extract_page", "again")}`, valid: false },
  { name: "provider error", wrapError: new Error("Provider connection failed during wrap-up."), valid: false },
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
        if (tools.length) return { content: "", toolCalls: [], finishReason: "stop" };
        if (wrapError) throw wrapError;
        return { content: wrapText, toolCalls: [], finishReason: "stop" };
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
