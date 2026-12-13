import assert from "node:assert/strict";
import { listSessionArtifacts, readArtifactPage, saveArtifact } from "../lib/agent/artifact-store.js";
import { createKernelAgentLoop } from "../lib/agent/loop-kernel.js";
import { createAgentTools } from "../lib/agent/tools.js";
import { estimateMessagesTokens, estimateTokens } from "../lib/openai.js";

const SYSTEM_PROMPT = "Answer using observed PageLens evidence.";
const VISIT_TIME = Date.now() - 1000;

function kernel(sessionId, inputTokens, tools, runTurn, compaction) {
  return createKernelAgentLoop({
    sessionId,
    modelName: "local-test-model",
    contextLimits: { inputTokens },
    systemPrompt: SYSTEM_PROMPT,
    maxTurns: 20,
    tools,
    model: { runTurn },
    compaction,
  });
}

function browserTools(sessionId, names) {
  const tools = createAgentTools({ getSessionId: () => sessionId, settings: {} });
  return names.map((name) => {
    const tool = tools.find((entry) => entry.name === name);
    assert.ok(tool, `missing production tool ${name}`);
    return tool;
  });
}

function installHistoryFixture(entries) {
  const queries = [];
  globalThis.chrome = {
    permissions: { contains: async () => true },
    history: {
      async search({ text, maxResults }) {
        queries.push(text);
        assert.ok(entries.has(text), `unexpected browser history query ${text}`);
        return entries.get(text).slice(0, maxResults);
      },
    },
  };
  return queries;
}

function historyRows(query, count, titlePadding) {
  return Array.from({ length: count }, (_, index) => ({
    title: `${query} record ${index + 1} ${titlePadding}`,
    url: `https://history.example/${query}/${index + 1}`,
    lastVisitTime: VISIT_TIME,
    visitCount: index + 1,
  }));
}

function call(id, name, args) {
  return { id, name, arguments: JSON.stringify(args) };
}

function historyCall(query) {
  return call(query, "search_history", { query, days: 7 });
}

function toolTurn(...toolCalls) {
  return { content: "", toolCalls, finishReason: "tool_calls" };
}

function answer(content) {
  return { content, toolCalls: [], finishReason: "stop" };
}

function toolResults(messages) {
  return new Map(messages.filter(({ role }) => role === "tool").map((message) => [message.tool_call_id, message.content]));
}

function assertPairedTools(messages) {
  const calls = messages.flatMap((message) => (message.tool_calls || []).map(({ id }) => id));
  const results = messages.filter(({ role }) => role === "tool").map(({ tool_call_id }) => tool_call_id);
  assert.deepEqual(results, calls, "provider receives every call with its matching result");
}

function assertNoPlaceholders(messages) {
  for (const result of toolResults(messages).values()) {
    assert.doesNotMatch(result, /\[compacted:|omitted to save space|msg=msg_/i);
  }
}

{
  const sessionId = "kernel-tier0-history";
  const inputTokens = 12000;
  const queries = Array.from({ length: 12 }, (_, index) => `topic-${index + 1}`);
  const entries = new Map(queries.map((query) => [query, historyRows(query, 8, "previous coding research notes")]));
  const browserQueries = installHistoryFixture(entries);
  const modelInputs = [];
  let passTurn = 0;
  let queryOffset = 0;
  const loop = kernel(sessionId, inputTokens, browserTools(sessionId, ["search_history"]), async ({ messages }) => {
    modelInputs.push(messages);
    if (passTurn++ === 3) return answer(`Finished pass ${queryOffset / 6}`);
    const searchBatch = queries.slice(queryOffset, queryOffset + 2);
    queryOffset += searchBatch.length;
    return toolTurn(...searchBatch.map(historyCall));
  });

  // Two user requests share a conversation and each stays within the per-request lookup limit.
  const first = await loop.run("Find the first group in my Chrome history.");
  passTurn = 0;
  const second = await loop.run("Find the remaining group.", { history: first.history });
  assert.equal(first.reason, "stop");
  assert.equal(second.reason, "stop");
  assert.equal(modelInputs.length, 8);
  assert.deepEqual(browserQueries, queries);
  assert.equal(first.traceSteps.filter((step) => step.type === "tool_exec" && step.ok).length, 6);
  assert.equal(second.traceSteps.filter((step) => step.type === "tool_exec" && step.ok).length, 6);
  assert.ok([...first.traceSteps, ...second.traceSteps].every((step) => !["micro_compacted", "compressed"].includes(step.type)));
  assert.deepEqual(await listSessionArtifacts(sessionId), []);

  const finalInput = modelInputs.at(-1);
  assert.ok(estimateMessagesTokens(finalInput) < inputTokens * 0.60);
  const observations = toolResults(finalInput);
  assert.deepEqual([...observations.keys()], queries);
  assert.deepEqual(observations, toolResults(second.history), "Tier 0 leaves model-visible tool output byte-identical");
  for (const query of queries) {
    assert.ok(observations.get(query).includes("returned=8"));
    assert.ok(observations.get(query).includes(`history.example/${query}/8`));
  }
  for (const [index, messages] of modelInputs.entries()) {
    assertPairedTools(messages);
    assertNoPlaceholders(messages);
    if (index > 0) {
      assert.deepEqual(messages.slice(0, modelInputs[index - 1].length), modelInputs[index - 1], "request prefix remains byte-identical");
    }
  }
  console.log("PASS kernel Tier 0 preserves six batches of two real history calls across a conversation");
}

{
  const sessionId = "kernel-parallel-wave";
  const inputTokens = 4500;
  const queries = Array.from({ length: 5 }, (_, index) => `parallel-${index + 1}`);
  const entries = new Map(queries.map((query) => [query, historyRows(query, 7, "并行观察中的网页正文证据和出处".repeat(4))]));
  const browserQueries = installHistoryFixture(entries);
  const modelInputs = [];
  const loop = kernel(sessionId, inputTokens, browserTools(sessionId, ["search_history"]), async ({ messages }) => {
    modelInputs.push(messages);
    if (modelInputs.length === 1) return toolTurn(...queries.map(historyCall));
    return answer("Read all five observations.");
  }, { keepRecentSubstantive: 1, keepRecentTurns: 0 });

  const out = await loop.run("Search these five topics as one batch.");
  assert.equal(out.reason, "stop");
  assert.equal(modelInputs.length, 2);
  assert.deepEqual(browserQueries, queries);
  const observations = toolResults(modelInputs[1]);
  assert.ok(estimateMessagesTokens(modelInputs[1]) > inputTokens * 0.60, "the unseen batch crosses the view-compaction trigger");
  assert.deepEqual([...observations.keys()], queries);
  assert.deepEqual(observations, toolResults(out.history));
  assertPairedTools(modelInputs[1]);
  assertNoPlaceholders(modelInputs[1]);
  assert.deepEqual(await listSessionArtifacts(sessionId), []);
  assert.ok(out.traceSteps.every((step) => !["micro_compacted", "compressed"].includes(step.type)));
  console.log("PASS kernel preserves each unconsumed result of a five-tool provider batch");
}

{
  const sessionId = "kernel-tier1-recall";
  const inputTokens = 5900;
  const oldest = "earliest-evidence";
  const retained = "recent-evidence";
  const archive = await saveArtifact({
    sessionId,
    toolName: "extract_page",
    content: `${"较早归档的独立资料保留出处与有效结论。".repeat(49)}\nRECALLED_END_MARKER`,
  });
  const entries = new Map([
    [oldest, historyRows(oldest, 14, "历史页面的标题保留足够的可检索原文".repeat(4))],
    [retained, historyRows(retained, 13, "应保留的最近实质观察含页面出处".repeat(4))],
  ]);
  installHistoryFixture(entries);
  const modelInputs = [];
  const errors = Array.from({ length: 5 }, (_, index) => `error-${index + 1}`);
  const read = call("seeded-recall", "read_tool_page", { handle: archive.handle, page: 1 });
  const tools = [
    ...browserTools(sessionId, ["search_history", "read_tool_page", "search_tool_artifact"]),
    {
      name: "read_failing_source",
      async execute({ id }) {
        throw new Error(`Source ${id} failed: ${"retry refused ".repeat(4)}`);
      },
    },
  ];
  const toolTurns = [
    historyCall(oldest),
    read,
    historyCall(retained),
    ...errors.map((id) => call(id, "read_failing_source", { id })),
  ];
  let firstObservationArchives;
  let availableHistoryTokens;
  let exposedHandle;
  const loop = kernel(sessionId, inputTokens, tools, async ({ messages, tools: modelTools }) => {
    const turn = modelInputs.length;
    modelInputs.push(messages);
    if (turn === 0) availableHistoryTokens = inputTokens - estimateTokens(SYSTEM_PROMPT) - 4 - estimateTokens(modelTools);
    if (turn === 1) firstObservationArchives = await listSessionArtifacts(sessionId);
    if (turn < toolTurns.length) return toolTurn(toolTurns[turn]);
    if (turn === toolTurns.length) {
      const stub = toolResults(messages).get(oldest) || "";
      exposedHandle = stub.match(/\bhandle=(art_[a-zA-Z0-9_-]+)/)?.[1];
      if (!exposedHandle) return answer("Missing archived evidence.");
      return toolTurn(call("lazy-recall", "search_tool_artifact", {
        handle: exposedHandle,
        query: `history.example/${oldest}/14`,
      }));
    }
    return answer("Restored the earliest evidence from its artifact handle.");
  }, { keepRecentSubstantive: 1, keepRecentTurns: 0, substantiveMinChars: 50 });

  const out = await loop.run("Recover the evidence from my history and stored artifacts.");
  assert.equal(out.reason, "stop");
  assert.deepEqual(firstObservationArchives.map(({ handle }) => handle), [archive.handle], "the tool guardian did not pre-archive the earliest result");
  const micro = out.traceSteps.filter((step) => step.type === "micro_compacted");
  assert.ok(micro.length, "Tier 1 emits micro_compacted telemetry");
  assert.ok(micro.every(({ tokensBefore, tokensAfter, compactedCount }) => tokensAfter < tokensBefore && compactedCount > 0));
  assert.ok(out.traceSteps.every((step) => step.type !== "compressed"), "Tier 1 rewrites only the model view");
  assert.ok(exposedHandle, "the model saw a real lazy archive handle");
  assert.ok(micro.some(({ handles }) => handles.includes(exposedHandle)));
  const beforeRecallCompaction = micro.find(({ turn }) => turn === toolTurns.length);
  assert.ok(beforeRecallCompaction);
  assert.ok(beforeRecallCompaction.tokensAfter > availableHistoryTokens * 0.50, "recall and recent evidence survive even above the compaction target");
  assert.ok(beforeRecallCompaction.tokensAfter < availableHistoryTokens * 0.78, "the resulting view fits without recall eviction");
  const beforeRecall = toolResults(modelInputs[toolTurns.length]);
  const original = toolResults(out.history);
  assert.match(beforeRecall.get(oldest), /^\[compacted: search_history\(query="earliest-evidence"/);
  assert.doesNotMatch(beforeRecall.get(oldest), /msg=msg_/);
  assert.equal(beforeRecall.get(read.id), original.get(read.id), "a consumed old recall result is still verbatim under view pressure");
  assert.match(beforeRecall.get(read.id), /RECALLED_END_MARKER/);
  assert.equal(beforeRecall.get(retained), original.get(retained), "later failures do not evict the most recent substantive result");
  assert.match(beforeRecall.get(retained), /history\.example\/recent-evidence\/13/);
  const failures = out.traceSteps.filter((step) => step.type === "tool_exec" && step.name === "read_failing_source" && !step.ok);
  assert.deepEqual(failures.map(({ args }) => args.id), errors);
  for (const id of errors) {
    assert.ok(beforeRecall.get(id).length >= 50, "failure exceeds the configured substantive length floor");
    assert.equal(beforeRecall.get(id), original.get(id), "short failures are not replaced with compaction stubs");
  }
  const recalled = JSON.parse(toolResults(modelInputs.at(-1)).get("lazy-recall"));
  assert.equal(recalled.totalMatches, 1);
  assert.equal(recalled.matches[0].handle, exposedHandle);
  const page = await readArtifactPage({ sessionId, handle: exposedHandle });
  assert.equal(page.content, original.get(oldest));
  const oldestArchives = (await listSessionArtifacts(sessionId)).filter(({ sourceTool, totalChars }) =>
    sourceTool === "search_history" && totalChars === original.get(oldest).length);
  assert.deepEqual(oldestArchives.map(({ handle }) => handle), [exposedHandle], "repeated preparations reuse the lazy archive");
  console.log("PASS kernel Tier 1 archives consumed evidence lazily and protects recalled evidence from error spam");
}

async function runWalScenario({ sessionId, inputTokens, waveCount, charsPerWave, overflow, summaryReply }) {
  const initialGoal = `Research the preserved PageLens goal for ${sessionId}.`;
  const evidence = Array.from({ length: waveCount }, (_, index) => `wave-${index + 1}`);
  const { handle } = await saveArtifact({ sessionId, toolName: "extract_page", content: "Reference for the original evidence." });
  const modelInputs = [];
  const summaries = [];
  const tool = {
    name: "extract_page",
    execute: async ({ id }) => `Full evidence for ${id} at https://evidence.example/${id}\n${"重".repeat(charsPerWave)}\n${id === evidence[0] ? `Handle=${handle}` : `TAIL_${id}`}`,
  };
  const loop = kernel(sessionId, inputTokens, [tool], async (input) => {
    const { messages, tools } = input;
    if (tools.length === 0) {
      summaries.push(input);
      return summaryReply();
    }
    const attempt = modelInputs.length;
    modelInputs.push(messages);
    if (attempt < waveCount) return toolTurn(call(evidence[attempt], tool.name, { id: evidence[attempt] }));
    if (overflow && attempt === waveCount) throw overflow;
    return answer("Answered using working memory and the newest evidence.");
  });
  const out = await loop.run(initialGoal);
  return { out, modelInputs, summaries, evidence, initialGoal, handle };
}

function assertWalReplacement({ out, modelInputs, summaries, evidence, initialGoal, handle }, expectedSummary) {
  assert.equal(out.reason, "stop");
  assert.equal(out.text, "Answered using working memory and the newest evidence.");
  assert.equal(summaries.length, 1, "the WAL replacement requests one bounded summary");
  assert.deepEqual(summaries[0].tools, []);
  assert.ok(summaries[0].signal instanceof AbortSignal);
  assert.ok(summaries[0].messages.some(({ content }) => String(content).includes(initialGoal)));
  const compressed = out.traceSteps.filter((step) => step.type === "compressed");
  assert.equal(compressed.length, 1, "kernel records the WAL replacement");
  assert.equal(compressed[0].before, 2, "WAL replaces history starting after the initial goal");
  assert.ok(compressed[0].after > compressed[0].before);
  const finalInput = modelInputs.at(-1);
  assertPairedTools(finalInput);
  const observations = toolResults(finalInput);
  assert.ok(!observations.has(evidence[0]), "old evidence was replaced by working memory");
  assert.match(observations.get(evidence.at(-1)), /TAIL_wave-/);
  assert.ok(finalInput.some(({ role, content }) => role === "user" && content === initialGoal));
  const summary = finalInput.find(({ role, content }) => role === "user" && content.includes(expectedSummary));
  assert.ok(summary, `model sees ${expectedSummary}`);
  assert.ok(summary.content.includes(handle), "working memory retains active artifact handles");
  assert.ok(out.history.some(({ role, content }) => role === "user" && content === summary.content), "summary persists in folded history");
  assert.ok(!toolResults(out.history).has(evidence[0]), "the replacement affects WAL rather than only the model view");
  return summary.content;
}

{
  const summary = "Compaction summary retained the important page evidence.";
  const scenario = await runWalScenario({
    sessionId: "kernel-tier2-budget",
    inputTokens: 5350,
    waveCount: 4,
    charsPerWave: 930,
    summaryReply: () => answer(summary),
  });
  assert.equal(scenario.modelInputs.length, 5);
  assertWalReplacement(scenario, summary);
  console.log("PASS kernel Tier 2 writes a budget-triggered summary to WAL and preserves the newest tool wave");
}

{
  const initialGoal = "Research coding agent evaluations and record their source evidence.";
  const currentRequest = "Compare the two studies' benchmark methodology and scoring.";
  const firstAnswer = "I found the two studies and recorded their sources.";
  const finalAnswer = "The studies use different scoring methods.";
  const summary = "Working memory retains the earlier study evidence.";
  const firstWaves = ["study-a", "study-b"];
  const secondWaves = ["method-a", "method-b", "scoring-tail"];
  const tailId = secondWaves.at(-1);
  const evidence = new Map([...firstWaves, ...secondWaves].map((id) => [
    id,
    `${id}\n${"来源证据".repeat(id === tailId ? 375 : 210)}\nEND_${id}`,
  ]));
  const tool = { name: "extract_page", execute: async ({ id }) => evidence.get(id) };
  const summaries = [];
  const secondInputs = [];
  let firstWave = 0;
  let secondWave = 0;
  const loop = kernel("kernel-tier2-multi-turn", 6000, [tool], async ({ messages, tools }) => {
    if (tools.length === 0) {
      summaries.push(messages);
      return answer(summary);
    }
    const latestUser = messages.findLast(({ role }) => role === "user");
    if (latestUser?.content === initialGoal) {
      const id = firstWaves[firstWave++];
      return id ? toolTurn(call(id, tool.name, { id })) : answer(firstAnswer);
    }
    secondInputs.push(messages);
    const id = secondWaves[secondWave++];
    return id ? toolTurn(call(id, tool.name, { id })) : answer(finalAnswer);
  });

  const first = await loop.run(initialGoal);
  assert.equal(first.text, firstAnswer);
  assert.ok(first.traceSteps.every(({ type }) => type !== "compressed"));
  assert.deepEqual([...toolResults(first.history).keys()], firstWaves);
  const second = await loop.run(currentRequest, { history: first.history });
  assert.equal(second.reason, "stop");
  assert.equal(second.text, finalAnswer);
  assert.equal(secondInputs.length, secondWaves.length + 1);
  assert.equal(summaries.length, 1);
  assert.deepEqual(second.traceSteps.filter(({ type }) => type === "compressed").map(({ turn }) => turn), [secondWaves.length]);
  const nextInput = secondInputs.at(-1);
  const userTexts = nextInput.filter(({ role }) => role === "user").map(({ content }) => content);
  assert.ok(userTexts.includes(initialGoal), "the prior goal survives as a verbatim user message");
  assert.ok(userTexts.includes(currentRequest), "the current request survives as a verbatim user message");
  assert.ok(userTexts.includes(summary), "the next provider turn receives the WAL replacement");
  assertPairedTools(nextInput);
  assert.equal(toolResults(nextInput).get(tailId), evidence.get(tailId), "the unseen result reaches the provider verbatim");
  assert.equal(toolResults(second.history).get(tailId), evidence.get(tailId), "the unseen result survives the WAL replacement");
  console.log("PASS kernel multi-turn WAL compaction preserves both user requests and the unseen tail wave verbatim");
}

for (const { label, overflow, summaryReply } of [
  {
    label: "HTTP 413",
    overflow: Object.assign(new Error("HTTP request exceeded server limits"), { status: 413 }),
    summaryReply: () => answer(" "),
  },
  {
    label: "Chinese context limit",
    overflow: new Error("上下文长度超过模型限制"),
    summaryReply: () => { throw new Error("summary provider unavailable"); },
  },
  {
    label: "mirrored reasoning in the summary response",
    overflow: Object.assign(new Error("HTTP request exceeded server limits"), { status: 413 }),
    summaryReply: () => ({ ...answer(" private summary thought "), reasoning: "private summary thought" }),
  },
]) {
  const inputTokens = 12000;
  const scenario = await runWalScenario({
    sessionId: `kernel-overflow-${label}`,
    inputTokens,
    waveCount: 3,
    charsPerWave: 800,
    overflow,
    summaryReply,
  });
  const failedInput = scenario.modelInputs.at(-2);
  assert.ok(estimateMessagesTokens(failedInput) < inputTokens * 0.60, "provider overflow occurs below local thresholds");
  assert.deepEqual([...toolResults(failedInput).keys()], scenario.evidence);
  assert.equal(scenario.modelInputs.length, 5, "provider receives a single retry after overflow compaction");
  const summary = assertWalReplacement(scenario, "[working-memory compact-summary]");
  assert.ok(summary.includes(scenario.initialGoal));
  assert.match(summary, /extract_page\(id="wave-1"\)/);
  assert.match(summary, /https:\/\/evidence\.example\/wave-1/);
  assert.ok(scenario.out.traceSteps.some((step) => step.kind === "model_error" && step.data?.overflow && step.data.message.includes(overflow.message)));
  console.log(`PASS kernel ${label} forces WAL compaction and retries with deterministic fallback memory`);
}

{
  const sessionId = "kernel-tier2-repeat-memory";
  const inputTokens = 5350;
  const digest = "EARLIEST_TARGET_DIGEST https://history.example/earliest-target/1";
  const firstResult = `history query="earliest-target" days=7 returned=1 cap=20 truncated=false broadened=false\n${digest}`;
  const summary = "Working memory retained the earliest-target history digest after WAL compaction.";
  const waveCount = 4;
  const charsPerWave = 930;
  let searchExec = 0;
  let wave = 0;
  let retried = false;
  const modelInputs = [];
  const summaries = [];
  const tools = [
    {
      name: "search_history",
      execute: async () => {
        searchExec += 1;
        return firstResult;
      },
    },
    {
      name: "extract_page",
      execute: async ({ id }) => `Full evidence for ${id} at https://evidence.example/${id}\n${"重".repeat(charsPerWave)}\nTAIL_${id}`,
    },
  ];
  const loop = kernel(sessionId, inputTokens, tools, async ({ messages, tools: modelTools }) => {
    if (modelTools.length === 0) {
      summaries.push(messages);
      return answer(summary);
    }
    modelInputs.push(messages);
    if (searchExec === 0) {
      return toolTurn(call("hist-first", "search_history", { query: "earliest-target" }));
    }
    const sawSummary = messages.some(({ role, content }) => role === "user" && String(content).includes(summary));
    if (!sawSummary) {
      wave += 1;
      assert.ok(wave <= waveCount + 2, "WAL compaction must trigger before the duplicate retry");
      return toolTurn(call(`wave-${wave}`, "extract_page", { id: `wave-${wave}` }));
    }
    if (!retried) {
      retried = true;
      return toolTurn(call("hist-retry", "search_history", { query: "Earliest-Target" }));
    }
    return answer("Reused the cached earliest-target digest after compaction.");
  });

  const out = await loop.run("Find the earliest target in history, then keep reading heavy pages.");
  assert.equal(out.reason, "stop");
  assert.equal(out.text, "Reused the cached earliest-target digest after compaction.");
  assert.equal(searchExec, 1, "post-compaction case-variant search_history must not re-execute");
  assert.equal(retried, true);
  const compressed = out.traceSteps.filter((step) => step.type === "compressed");
  assert.ok(compressed.length >= 1, "Tier 2 WAL compaction must replace earlier tool rows");
  assert.ok(summaries.length >= 1);
  const compactedInputs = modelInputs.filter((messages) =>
    messages.some(({ role, content }) => role === "user" && String(content).includes(summary)));
  assert.ok(compactedInputs.length, "the model retries only after the WAL summary is visible");
  const foldedTools = toolResults(out.history);
  assert.equal([...foldedTools.values()].some((content) => content === firstResult), false, "foldMessages no longer has the original search_history row");
  assert.ok(out.history.some(({ role, content }) => role === "user" && String(content).includes(summary)));
  const blocked = [...foldedTools.values()].find((content) => /已拦截重复工具调用/.test(content));
  assert.ok(blocked, "repeatLedger must still block the duplicate after WAL compaction");
  assert.match(blocked, /上次结果摘要/);
  assert.match(blocked, /EARLIEST_TARGET_DIGEST/);
  assert.equal([...toolResults(compactedInputs[0]).values()].includes(firstResult), false, "the compacted model view dropped the original tool row");
  console.log("PASS kernel WAL compaction keeps repeatLedger duplicate memory and cached digest");
}
