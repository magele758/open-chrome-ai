import assert from "node:assert/strict";
import { test } from "node:test";
import {
  foldedToChromeHistory,
  fromChromeModelResult,
  hasLeakedToolCallMarkup,
  lastAssistantText,
  lastDeliverableAssistantText,
  parseToolArgs,
  pendingRecoveryNudges,
  salvageQwenToolCalls,
  stripLeakedToolCallMarkup,
  toOpenAIMessages,
} from "../lib/agent/chrome-loop-codec.js";

const searchHistory = `<tool_call>
<function=search_history>
<parameter=query>
  w
</parameter>
<parameter=days>90</parameter>
<parameter=maxResults>30</parameter>
</function>
</tool_call>`;
const searchArtifact = `<tool_call>
<function=search_tool_artifact>
<parameter=handle>art_saved_history</parameter>
<parameter=query>coding</parameter>
</function>
</tool_call>`;
const activeTools = new Set(["search_history", "search_tool_artifact"]);
const toolCall = {
  type: "tool_call",
  toolCallId: "call_history",
  name: "search_history",
  input: { query: "w", days: 90 },
};
const toolResult = {
  type: "tool_result",
  toolCallId: toolCall.toolCallId,
  name: toolCall.name,
  ok: true,
  content: "Saved tool evidence.",
};
const textPart = (text) => ({ type: "text", text });
const message = (role, text, extra = {}) => ({ role, parts: [textPart(text)], ...extra });
const toolTurn = {
  role: "assistant",
  parts: [textPart("Let me try searching again."), { type: "reasoning", text: "Private planning." }, toolCall],
};

test("Qwen salvage converts both channels into ordered structured calls and removes their markup", () => {
  const result = salvageQwenToolCalls(
    `Visible note.${searchHistory}`,
    `${searchArtifact}Reasoning note.`,
    activeTools,
  );

  assert.equal(result.salvaged, true);
  assert.equal(result.content, "Visible note.");
  assert.equal(result.reasoning, "Reasoning note.");
  assert.deepEqual(
    result.toolCalls.map(({ id, name, arguments: args }) => ({ id, name, args: JSON.parse(args) })),
    [
      { id: "call_salvaged_0", name: "search_history", args: { query: "w", days: 90, maxResults: 30 } },
      { id: "call_salvaged_1", name: "search_tool_artifact", args: { handle: "art_saved_history", query: "coding" } },
    ],
  );
});

test("Qwen parameter values parse structured literals and preserve ordinary strings", () => {
  const xml = `<tool_call>
<function=search_history>
<parameter=query> expired </parameter>
<parameter=query> [unfinished </parameter>
<parameter=enabled>true</parameter>
<parameter=archived>false</parameter>
<parameter=offset>-2.5</parameter>
<parameter=tags>["notes", 2]</parameter>
<parameter=filter>{"source":"history"}</parameter>
<parameter=literal>null</parameter>
</function>
</tool_call>`;
  const result = salvageQwenToolCalls("", xml, ["search_history"]);

  assert.equal(result.salvaged, true);
  assert.equal(result.reasoning, "");
  assert.deepEqual(JSON.parse(result.toolCalls[0].arguments), {
    query: "[unfinished",
    enabled: true,
    archived: false,
    offset: -2.5,
    tags: ["notes", 2],
    filter: { source: "history" },
    literal: "null",
  });
});

test("Qwen salvage clears provider-mirrored XML without replaying the same channel twice", () => {
  const repeated = searchHistory + searchHistory;
  const result = salvageQwenToolCalls(repeated, repeated, activeTools);

  assert.equal(result.salvaged, true);
  assert.deepEqual(result.toolCalls.map(({ id }) => id), ["call_salvaged_0", "call_salvaged_1"]);
  assert.equal(result.content, "");
  assert.equal(result.reasoning, "");
});

test("markup detection, stripping, and salvage ignore fenced XML examples", () => {
  const quotedHistory = searchHistory.split("\n").map((line) => `> ${line}`).join("\n");
  const fencedExamples = [
    ["```xml", searchHistory, "```"].join("\n"),
    ["~~~xml", searchHistory, "~~~~"].join("\n"),
    ["````xml", "```", searchHistory, "````"].join("\n"),
    ["```xml", searchHistory].join("\n"),
    ["~~~xml", "```", searchHistory].join("\n"),
    ["> ```xml", quotedHistory, "> ```"].join("\r\n"),
    ["> ~~~xml", quotedHistory].join("\n"),
  ];
  for (const fenced of fencedExamples) {
    assert.equal(hasLeakedToolCallMarkup(fenced), false, fenced);
    assert.equal(stripLeakedToolCallMarkup(fenced), fenced);
    const result = salvageQwenToolCalls(fenced, fenced, activeTools);
    assert.deepEqual(result.toolCalls, []);
    assert.equal(result.salvaged, false);
    assert.equal(result.content, fenced);
    assert.equal(result.reasoning, fenced);
  }

  const prose = `${fencedExamples[0]}\nAfter the example.`;
  const mixed = `${prose}${searchArtifact}`;
  assert.equal(hasLeakedToolCallMarkup(mixed), true);
  assert.equal(stripLeakedToolCallMarkup(mixed), prose);
  const result = salvageQwenToolCalls(mixed, "", activeTools);
  assert.deepEqual(result.toolCalls.map(({ name }) => name), ["search_tool_artifact"]);
  assert.equal(result.content, prose);

  const quotedFence = fencedExamples.at(-1);
  const afterQuote = `${quotedFence}\n\n${searchArtifact}`;
  assert.equal(hasLeakedToolCallMarkup(afterQuote), true);
  assert.equal(stripLeakedToolCallMarkup(afterQuote), `${quotedFence}\n\n`);
  assert.deepEqual(
    salvageQwenToolCalls(afterQuote, "", activeTools).toolCalls.map(({ name }) => name),
    ["search_tool_artifact"],
  );
});

test("non-Qwen tool markers trigger leak detection outside fences only", () => {
  const examples = [
    '<antml:invoke name="search_history">',
    '<invoke name="search_history">',
    "<function_calls>",
    "<|DSML|tool_calls>",
    "<minimax:tool_call>",
  ];
  for (const markup of examples) {
    assert.equal(hasLeakedToolCallMarkup(markup), true, markup);
    const fenced = ["```xml", markup, "```"].join("\n");
    assert.equal(hasLeakedToolCallMarkup(fenced), false, markup);
    assert.equal(hasLeakedToolCallMarkup(`~~~xml\n${markup}`), false, markup);
  }
});

test("an unknown tool or empty allowlist rejects and strips the whole Qwen batch", () => {
  for (const allowed of [new Set(["search_history"]), []]) {
    const result = salvageQwenToolCalls(
      `${searchHistory}Visible note.`,
      `Reasoning note.${searchArtifact}`,
      allowed,
    );

    assert.deepEqual(result.toolCalls, []);
    assert.equal(result.salvaged, false);
    assert.equal(result.rejectedUnknown, true);
    assert.equal(result.content, "Visible note.");
    assert.equal(result.reasoning, "Reasoning note.");
  }
});

test("an unclosed Qwen tag keeps both channels intact and prevents partial salvage", () => {
  const incompleteExamples = [
    "An unfinished tag: <tool_call",
    "An unfinished function tag: <function=search_tool_artifact",
    "An unfinished parameter tag: <parameter=query",
    "A stray closing tag: </parameter>",
    searchArtifact.replace("</tool_call>", ""),
    searchArtifact.replace("</function>", ""),
    searchArtifact.replace("</parameter>", ""),
    searchArtifact.replace("</function>", "```\n</function>"),
  ];
  for (const incomplete of incompleteExamples) {
    assert.equal(hasLeakedToolCallMarkup(incomplete), true);
    const content = `Visible note.${searchHistory}`;
    const result = salvageQwenToolCalls(content, incomplete, activeTools);

    assert.deepEqual(result.toolCalls, []);
    assert.equal(result.salvaged, false);
    assert.equal(result.hadMarkup, true);
    assert.equal(result.content, content);
    assert.equal(result.reasoning, incomplete);
  }
});

test("folded history keeps compaction summaries and paired calls while removing tool-turn prose", () => {
  const messages = [
    message("user", "Find the earlier notes."),
    message("system", "Internal system note."),
    message("system", "Compacted history.", { key: "compact-summary" }),
    message("user", "Another compaction summary.", { key: "compact-summary" }),
    toolTurn,
    { role: "tool", parts: [toolResult] },
    message("assistant", "  Here are the notes.\n"),
  ];

  assert.deepEqual(foldedToChromeHistory(messages), [
    { role: "user", content: "Find the earlier notes." },
    { role: "user", content: "Compacted history." },
    { role: "user", content: "Another compaction summary." },
    {
      role: "assistant",
      content: "",
      tool_calls: [{
        id: toolCall.toolCallId,
        type: "function",
        function: { name: toolCall.name, arguments: JSON.stringify(toolCall.input) },
      }],
    },
    { role: "tool", tool_call_id: toolCall.toolCallId, content: toolResult.content },
    { role: "assistant", content: "  Here are the notes.\n" },
  ]);
});

test("only the latest qualifying trailing recovery note is replayed", () => {
  const older = message("system", "[recovery] Retry with a structured tool call.");
  const newest = message("system", "  [recovery] Answer directly.  ");
  const stopped = message("system", "[recovery] Stopped: No reply after retries.");
  const other = message("system", "Unrelated system message.");
  const assistant = message("assistant", "");
  const expected = [{ role: "user", content: "[recovery] Answer directly." }];

  assert.deepEqual(pendingRecoveryNudges([older, newest, newest, other, stopped]), expected);
  assert.deepEqual(pendingRecoveryNudges([older, assistant, newest]), expected);
  assert.deepEqual(pendingRecoveryNudges([older, assistant, stopped]), []);
  assert.deepEqual(pendingRecoveryNudges([stopped]), []);
});

test("deliverable text skips tool turns and empty assistant rows", () => {
  const messages = [
    message("assistant", "Earlier answer."),
    message("assistant", "  The latest answer.\n"),
    toolTurn,
    { role: "tool", parts: [toolResult] },
    message("assistant", "   "),
    message("system", "[recovery] Stopped: No reply after retries."),
  ];

  assert.equal(lastDeliverableAssistantText(messages), "  The latest answer.\n");
  assert.equal(lastAssistantText(messages), "Let me try searching again.");
  assert.equal(lastDeliverableAssistantText(messages.slice(2)), "");
});

test("Chrome model mapping leaves duplicated content out of the assistant text parts", () => {
  const reasoning = "I should look up the earlier notes.";
  const calls = [{ id: toolCall.toolCallId, name: toolCall.name, arguments: JSON.stringify(toolCall.input) }];
  const duplicated = fromChromeModelResult({
    content: reasoning,
    reasoning,
    toolCalls: calls,
    usage: { promptTokens: 9, completionTokens: 3 },
  });

  assert.deepEqual(duplicated.assistantParts, [{ type: "reasoning", text: reasoning }, toolCall]);
  assert.equal(duplicated.stopReason, "tool_use");
  assert.equal(duplicated.finishReason, "tool_calls");
  assert.deepEqual(duplicated.usage, { inputTokens: 9, outputTokens: 3, totalTokens: 12, requests: 1 });
  assert.deepEqual(
    fromChromeModelResult({ reasoning, content: "Here are the notes." }).assistantParts,
    [{ type: "reasoning", text: reasoning }, textPart("Here are the notes.")],
  );
});

test("Chrome model mapping gives reasoning-only turns an empty text part", () => {
  const reasoning = "private thought";
  for (const content of ["", " private thought "]) {
    const { assistantParts, stopReason } = fromChromeModelResult({ content, reasoning });
    assert.deepEqual(assistantParts, [textPart("")]);
    assert.equal(stopReason, "end");
  }
});

test("OpenAI wrap-up messages preserve compacted findings and use one last-turn nudge", () => {
  const nudge = "Use the findings to answer directly.";
  const digestLedger = "Found archived notes in art_saved_history.";
  const systemPrompt = "You are PageLens.";
  const history = [
    message("user", "Find the earlier notes."),
    toolTurn,
    { role: "tool", parts: [toolResult] },
  ];
  const options = { stripTools: true, lastTurnNudge: nudge, digestLedger };

  for (const prompt of [systemPrompt, `${systemPrompt}\n${nudge}`]) {
    const messages = toOpenAIMessages(prompt, history, options);
    assert.equal(messages[0].content, prompt);
    assert.ok(messages.every((row) => row.role !== "tool" && !row.tool_calls));
    assert.ok(messages.some((row) => row.content.includes(toolResult.content)));
    assert.ok(messages.at(-1).content.includes(digestLedger));
    assert.equal(messages.map((row) => row.content).join("\n").split(nudge).length - 1, 1);
    assert.equal(messages.filter((row) => row.content.includes(digestLedger)).length, 1);
  }

  const ledgerOnly = toOpenAIMessages(systemPrompt, history, { stripTools: true, digestLedger });
  assert.ok(ledgerOnly.at(-1).content.includes(digestLedger));

  const sdkPrompt = `${systemPrompt}\n\n${nudge}`;
  const reservedTurn = toOpenAIMessages(sdkPrompt, history, { stripTools: true, lastTurnNudge: nudge });
  assert.equal(reservedTurn[0].content, systemPrompt);
  assert.deepEqual(reservedTurn.at(-1), { role: "system", content: nudge });
  const reservedTurnWithLedger = toOpenAIMessages(sdkPrompt, history, options);
  assert.equal(reservedTurnWithLedger[0].content, systemPrompt);
  assert.ok(reservedTurnWithLedger.at(-1).content.includes(nudge));
  assert.ok(reservedTurnWithLedger.at(-1).content.includes(digestLedger));

  const messages = toOpenAIMessages(systemPrompt, history, {
    lastTurnNudge: nudge,
    digestLedger,
  });
  assert.equal(messages.at(-1).role, "tool");
  assert.ok(messages.every((row) => !row.content.includes(nudge) && !row.content.includes(digestLedger)));
});

test("foldedToChromeHistory and toOpenAIMessages safely serialize cyclic and deeply nested tool_call inputs", () => {
  const cyclic = { query: "notes" };
  cyclic.self = cyclic;
  const deepArray = JSON.parse("[".repeat(6000) + "]".repeat(6000));
  const messages = [
    message("user", "Run tools with unusual inputs."),
    {
      role: "assistant",
      parts: [
        { type: "tool_call", toolCallId: "call_cyclic", name: "search_history", input: cyclic },
        { type: "tool_call", toolCallId: "call_deep", name: "extract_page", input: { payload: deepArray } },
      ],
    },
  ];

  const chromeHistory = foldedToChromeHistory(messages);
  assert.equal(chromeHistory.length, 2);
  const [cyclicCall, deepCall] = chromeHistory[1].tool_calls;
  assert.equal(cyclicCall.id, "call_cyclic");
  assert.deepEqual(JSON.parse(cyclicCall.function.arguments), { query: "notes", self: null });
  assert.equal(deepCall.id, "call_deep");
  assert.doesNotThrow(() => JSON.parse(deepCall.function.arguments));
  assert.doesNotThrow(() => toOpenAIMessages("You are PageLens.", messages));
  assert.doesNotThrow(() => parseToolArgs(Object.create(null)));
});

test("parseToolArgs and salvageQwenToolCalls bound deeply nested JSON arguments for Node 22 recursive JSON.stringify", () => {
  const maxDepth = (root) => {
    let deepest = 0;
    const stack = [[root, 0]];
    while (stack.length) {
      const [val, depth] = stack.pop();
      if (depth > deepest) deepest = depth;
      if (!val || typeof val !== "object") continue;
      for (const child of Array.isArray(val) ? val : Object.values(val)) {
        stack.push([child, depth + 1]);
      }
    }
    return deepest;
  };

  const deepJson = "[".repeat(6000) + "]".repeat(6000);
  const parsedNonObject = parseToolArgs(deepJson);
  assert.ok(maxDepth(parsedNonObject) <= 34, `expected bounded depth, got ${maxDepth(parsedNonObject)}`);
  assert.doesNotThrow(() => JSON.stringify(parsedNonObject));

  const parsedObject = parseToolArgs(`{"ok":true,"nested":${deepJson}}`);
  assert.equal(parsedObject.ok, true);
  assert.ok(maxDepth(parsedObject) <= 34, `expected bounded object depth, got ${maxDepth(parsedObject)}`);
  assert.doesNotThrow(() => JSON.stringify(parsedObject));

  const qwenDeep = `<tool_call><function=search_history><parameter=query>abc</parameter><parameter=nested>${deepJson}</parameter></function></tool_call>`;
  const salvaged = salvageQwenToolCalls(qwenDeep, "", ["search_history"]);
  assert.equal(salvaged.salvaged, true);
  assert.equal(salvaged.toolCalls.length, 1);
  const salvagedParsed = JSON.parse(salvaged.toolCalls[0].arguments);
  assert.equal(salvagedParsed.query, "abc");
  assert.ok(maxDepth(salvagedParsed) <= 34, `expected bounded Qwen depth, got ${maxDepth(salvagedParsed)}`);
});
