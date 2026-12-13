import assert from "node:assert/strict";
import { chatCompletionsUrl, completeChat, estimateTokens, expandChatTokens, listRemoteModels, messageText, streamChat, streamTurn, testConnection } from "../lib/openai.js";
import { resetPermissionPrompter, setPermissionPrompter } from "../lib/optional-permissions.js";
import { summarizeTranscript } from "../lib/summarize-transcript.js";

assert.equal(
  chatCompletionsUrl("https://generativelanguage.googleapis.com/v1beta/openai"),
  "https://generativelanguage.googleapis.com/v1beta/openai/chat/completions",
);

assert.equal(messageText({ choices: [{ message: { content: "  hi  " } }] }), "hi");
assert.equal(messageText({
  choices: [{ message: { content: [{ type: "thinking", text: "scratch" }, { type: "text", text: "笔记" }] } }],
}), "笔记");
assert.equal(expandChatTokens(1200), 8192);
assert.equal(expandChatTokens(8192), 16384);
assert.equal(messageText({
  choices: [{ message: { content: "" }, finish_reason: "length" }],
}), "");
assert.equal(messageText({
  choices: [{ message: { content: null, reasoning_content: "  分段笔记  " } }],
}), "分段笔记");
assert.equal(messageText({
  choices: [{ message: { content: { type: "reasoning", text: "  单推理对象  " } } }],
}), "单推理对象");
assert.equal(messageText({
  choices: [{ message: { reasoning_content: "   ", content: { type: "reasoning", text: "  空白字段回退  " } } }],
}), "空白字段回退");

const model = {
  baseUrl: "https://generativelanguage.googleapis.com/v1beta/openai",
  model: "gemini-2.5-flash",
  apiKey: "x",
};

let n = 0;
const bodies = [];
globalThis.fetch = async (_url, opts) => {
  const body = JSON.parse(opts.body);
  bodies.push(body);
  n += 1;
  if (n === 1) {
    assert.equal(body.stream, false);
    assert.equal(body.max_tokens, 1200);
    return Response.json({
      choices: [{ message: { content: "" }, finish_reason: "length" }],
      usage: { completion_tokens_details: { reasoning_tokens: 1200 } },
    });
  }
  if (!body.stream) {
    assert.ok(body.max_tokens >= 8192, `retry budget ${body.max_tokens}`);
    return Response.json({
      choices: [{ message: { content: "要点：开场" }, finish_reason: "stop" }],
    });
  }
  throw new Error("should not stream after non-stream retry succeeds");
};

const note = await completeChat(model, {
  maxTokens: 1200,
  messages: [{ role: "user", content: "sum" }],
});
assert.equal(note, "要点：开场");
assert.equal(n, 2, "thinking-exhausted empty content must retry with a larger budget");

n = 0;
globalThis.fetch = async (_url, opts) => {
  const body = JSON.parse(opts.body);
  n += 1;
  if (!body.stream) {
    return Response.json({
      choices: [{ message: { content: null }, finish_reason: "stop" }],
    });
  }
  const ev = JSON.stringify({ choices: [{ delta: { content: "章节 00:01" } }] });
  return new Response(`data: ${ev}\n\ndata: [DONE]\n\n`, {
    headers: { "Content-Type": "text/event-stream" },
  });
};
assert.equal(await completeChat(model, { messages: [{ role: "user", content: "sum" }] }), "章节 00:01");
assert.ok(n >= 2, "empty non-stream content falls back to the streaming path");

for (const finishReason of ["length", "stop"]) {
  let requests = 0;
  globalThis.fetch = async (_url, opts) => {
    requests += 1;
    const body = JSON.parse(opts.body);
    assert.equal(body.stream, false);
    assert.equal(body.max_tokens, 1000);
    return Response.json({
      choices: [{ message: { reasoning_content: '{"frames":[]}' }, finish_reason: finishReason }],
    });
  };
  assert.equal(await completeChat(model, { messages: [], maxTokens: 1000, retry: false }), "");
  assert.equal(requests, 1, `single-request mode must not retry an empty ${finishReason} response`);
}

for (const content of [null, ""]) {
  let calls = 0;
  globalThis.fetch = async (_url, opts) => {
    const body = JSON.parse(opts.body);
    calls += 1;
    if (!body.stream) {
      return Response.json({
        choices: [{ message: { content, reasoning_content: "只是推理" }, finish_reason: "stop" }],
      });
    }
    const ev = JSON.stringify({ choices: [{ delta: { content: "规划正文" } }] });
    return new Response(`data: ${ev}\n\ndata: [DONE]\n\n`, {
      headers: { "Content-Type": "text/event-stream" },
    });
  };
  assert.equal(
    await completeChat(model, { messages: [{ role: "user", content: "plan" }] }),
    "规划正文",
    `empty content (${JSON.stringify(content)}) must not return reasoning`,
  );
  assert.equal(calls, 2, "reasoning-only JSON falls through to the streaming path");
}

{
  let calls = 0;
  globalThis.fetch = async (_url, opts) => {
    calls += 1;
    const body = JSON.parse(opts.body);
    assert.equal(body.stream, false);
    return Response.json({
      choices: [{ message: { content: "", reasoning_content: "只是推理" }, finish_reason: "stop" }],
    });
  };
  assert.equal(await completeChat(model, { messages: [], retry: false }), "");
  assert.equal(calls, 1, "retry:false returns empty assistant text, not reasoning");
}

globalThis.fetch = async () => Response.json({
  choices: [{ message: { content: [{ type: "text", text: "hello " }, { text: "world" }] } }],
});
assert.equal(await completeChat(model, { messages: [] }), "hello world");

const long = Array.from({ length: 3 }, (_, i) => `[${i}:00] MARKER_${i} ${"words ".repeat(1700)}\n`).join("");
globalThis.fetch = async (_url, opts) => {
  const body = JSON.parse(opts.body);
  const user = body.messages.at(-1).content;
  if (body.stream) throw new Error("summarize should succeed on the larger non-stream retry");
  if (body.max_tokens && body.max_tokens <= 4000) {
    return Response.json({ choices: [{ message: { content: "" }, finish_reason: "length" }] });
  }
  if (user.includes("提取本段要点")) {
    return Response.json({ choices: [{ message: { content: user.match(/MARKER_\d/)?.[0] || "note" } }] });
  }
  return Response.json({ choices: [{ message: { content: "要点：全文\n\n00:00 开场" } }] });
};
assert.match(await summarizeTranscript({ text: long, title: "v", model }), /要点：全文/);

function sseResponse(chunks, { close = true } = {}) {
  const encoder = new TextEncoder();
  const stream = new ReadableStream({
    start(controller) {
      for (const c of chunks) controller.enqueue(encoder.encode(c));
      if (close) controller.close();
    },
  });
  return new Response(stream, { headers: { "Content-Type": "text/event-stream" } });
}

function withTimeout(promise, ms, label) {
  return Promise.race([
    promise,
    new Promise((_, reject) => {
      setTimeout(() => reject(new Error(label || `timeout ${ms}ms`)), ms);
    }),
  ]);
}

function trackReads(response) {
  const inner = response.body.getReader();
  let reads = 0;
  let readsAfterDone = 0;
  let sawDone = false;
  return {
    ok: true,
    body: {
      getReader() {
        return {
          async read() {
            if (sawDone) readsAfterDone += 1;
            reads += 1;
            const result = await inner.read();
            if (result.value && new TextDecoder().decode(result.value).includes("[DONE]")) {
              sawDone = true;
            }
            return result;
          },
          cancel: (reason) => inner.cancel(reason),
        };
      },
    },
    get reads() { return reads; },
    get readsAfterDone() { return readsAfterDone; },
  };
}

function delayedSse(chunks, { delayMs = 25, close = false } = {}) {
  const encoder = new TextEncoder();
  return new Response(new ReadableStream({
    async start(controller) {
      for (const c of chunks) {
        controller.enqueue(encoder.encode(c));
        await new Promise((r) => setTimeout(r, delayMs));
      }
      if (close) controller.close();
    },
  }), { headers: { "Content-Type": "text/event-stream" } });
}

const proseFrames = [
  `data: ${JSON.stringify({ choices: [{ delta: { reasoning_content: "scratch" } }] })}\n\n`,
  `data: ${JSON.stringify({ choices: [{ delta: { content: [
    { type: "thinking", thinking: "draft" }, { type: "text", text: "In" }, "tro",
  ] } }] })}\n\n`,
  `data: ${JSON.stringify({ choices: [{ delta: { content: { type: "reasoning", text: "private" } } }] })}\n\n`,
  `data: ${JSON.stringify({ choices: [{ delta: { content: " document" } }] })}\n\n`,
  `data: ${JSON.stringify({ choices: [{ message: { reasoning_content: "last" } }] })}`,
];
for (const optIn of [false, true]) {
  globalThis.fetch = async () => sseResponse(proseFrames);
  const textDeltas = [];
  const reasoningDeltas = [];
  const input = { messages: [] };
  if (optIn) input.onReasoningDelta = (delta) => reasoningDeltas.push(delta);
  const result = await streamChat(model, input, (delta) => textDeltas.push(delta));
  assert.equal(result, "Intro document");
  assert.deepEqual(textDeltas, ["Intro", " document"]);
  assert.deepEqual(reasoningDeltas, optIn ? ["scratch", "draft", "private", "last"] : []);
}

globalThis.fetch = async () => Response.json({
  choices: [{ message: { content: null, reasoning_content: "hidden JSON reasoning" } }],
});
assert.equal(await streamChat(model, { messages: [] }, assert.fail), "");
const jsonReasoning = [];
assert.equal(await streamChat(model, {
  messages: [], onReasoningDelta: (delta) => jsonReasoning.push(delta),
}, assert.fail), "");
assert.deepEqual(jsonReasoning, ["hidden JSON reasoning"]);

const liveDeltas = [];
let sawFirstDelta;
const firstDelta = new Promise((resolve) => { sawFirstDelta = resolve; });
globalThis.fetch = async () => delayedSse([
  `data: ${JSON.stringify({ choices: [{ delta: { content: "你" } }] })}\n\n`,
  `data: ${JSON.stringify({ choices: [{ delta: { content: "好" } }] })}\n\n`,
  `data: ${JSON.stringify({ choices: [{ delta: { content: "啊" } }] })}\n\n`,
  "data: [DONE]\n\n",
]);
const liveTurn = streamTurn(model, { messages: [{ role: "user", content: "hi" }] }, (d) => {
  liveDeltas.push(d);
  if (liveDeltas.length === 1) sawFirstDelta();
});
await withTimeout(firstDelta, 400, "first SSE chunk did not emit onTextDelta before [DONE]");
assert.deepEqual(liveDeltas, ["你"]);
const liveResult = await withTimeout(liveTurn, 800, "streamTurn hung after [DONE]");
assert.deepEqual(liveDeltas, ["你", "好", "啊"]);
assert.equal(liveResult.content, "你好啊");

const tracked = trackReads(sseResponse([
  `data: ${JSON.stringify({ choices: [{ delta: { content: "你好" } }] })}\n\n`,
  "data: [DONE]\n\n",
], { close: false }));
globalThis.fetch = async () => tracked;
const streamed = await withTimeout(
  streamTurn(model, { messages: [{ role: "user", content: "hi" }] }),
  400,
  "streamTurn hung after [DONE]",
);
assert.equal(streamed.content, "你好");
assert.equal(streamed.toolCalls.length, 0);
assert.equal(tracked.readsAfterDone, 0, "must not reader.read() after [DONE]");

const deltas = [];
const toolReasoningDeltas = [];
const toolCounts = [];
globalThis.fetch = async () => sseResponse([
  `data: ${JSON.stringify({ choices: [{ delta: { reasoning_content: "先提取页面" } }] })}\n\n`,
  `data: ${JSON.stringify({ choices: [{ delta: { tool_calls: [{ id: "c1", function: { name: "extract_page", arguments: "{" } }] } }] })}\n\n`,
  `data: ${JSON.stringify({ choices: [{ delta: { tool_calls: [{ function: { arguments: '"tabId":123456}' } }] } }] })}\n\n`,
  `data: ${JSON.stringify({ choices: [{ finish_reason: "stop", delta: {} }] })}\n\n`,
  `data: ${JSON.stringify({ choices: [], usage: { prompt_tokens: 20, completion_tokens: 15, total_tokens: 35 } })}\n\n`,
  "data: [DONE]\n\n",
], { close: false });
const tooled = await withTimeout(
  streamTurn(model, {
    messages: [], tools: [{ type: "function", function: { name: "extract_page" } }],
    onReasoningDelta: (delta) => toolReasoningDeltas.push(delta),
    onToolCallOutput: (tokens) => toolCounts.push(tokens),
  }, (d) => deltas.push(d)),
  400,
  "streamTurn hung on Gemini tool SSE",
);
assert.equal(tooled.toolCalls.length, 1);
assert.equal(tooled.toolCalls[0].name, "extract_page");
assert.equal(tooled.toolCalls[0].arguments, '{"tabId":123456}');
assert.equal(tooled.finishReason, "tool_calls");
assert.equal(tooled.content, "");
assert.equal(tooled.reasoning, "先提取页面");
assert.deepEqual(deltas, []);
assert.deepEqual(toolReasoningDeltas, ["先提取页面"]);
assert.deepEqual(toolCounts, [estimateTokens("extract_page{"), estimateTokens('extract_page{"tabId":123456}')]);
assert.equal(tooled.usage.completionTokens, 15);
assert.equal(tooled.outputTokensEstimated, false);

const thoughtFrames = [
  `data: ${JSON.stringify({ choices: [{ delta: { reasoning_content: "先看" } }] })}\n\n`,
  `data: ${JSON.stringify({ choices: [{ delta: { reasoning_content: "标题" } }] })}\n\n`,
  `data: ${JSON.stringify({ choices: [{ finish_reason: "stop", delta: {} }] })}\n\n`,
  "data: [DONE]\n\n",
];
for (const optIn of [false, true]) {
  globalThis.fetch = async () => sseResponse(thoughtFrames);
  const textDeltas = [];
  const reasoningDeltas = [];
  const input = { messages: [] };
  if (optIn) input.onReasoningDelta = (delta) => reasoningDeltas.push(delta);
  const thought = await streamTurn(model, input, (delta) => textDeltas.push(delta));
  assert.equal(thought.content, "");
  assert.equal(thought.reasoning, "先看标题");
  assert.deepEqual(textDeltas, []);
  assert.deepEqual(reasoningDeltas, optIn ? ["先看", "标题"] : []);
  assert.equal(thought.usage.completionTokens, estimateTokens("先看标题"));
  assert.equal(thought.outputTokensEstimated, true);

  globalThis.fetch = async () => sseResponse(proseFrames);
  textDeltas.length = 0;
  reasoningDeltas.length = 0;
  const prose = await streamTurn(model, input, (delta) => textDeltas.push(delta));
  assert.equal(prose.content, "Intro document");
  assert.equal(prose.reasoning, "scratchdraftprivatelast");
  assert.deepEqual(textDeltas, ["Intro", " document"]);
  assert.deepEqual(reasoningDeltas, optIn ? ["scratch", "draft", "private", "last"] : []);
}

const flaggedThought = { type: "text", thought: true, text: "secret thought" };
for (const content of [flaggedThought, [flaggedThought]]) {
  const jsonTurn = { choices: [{ message: { content }, finish_reason: "stop" }] };
  const sseTurn = { choices: [{ delta: { content }, finish_reason: "stop" }] };
  for (const respond of [
    () => Response.json(jsonTurn),
    () => sseResponse([`data: ${JSON.stringify(sseTurn)}\n\n`, "data: [DONE]\n\n"]),
  ]) {
    globalThis.fetch = async () => respond();
    const reasoningDeltas = [];
    const result = await streamTurn(model, {
      messages: [],
      onReasoningDelta: (delta) => reasoningDeltas.push(delta),
    }, assert.fail);
    assert.equal(result.content, "");
    assert.equal(result.reasoning, "secret thought");
    assert.deepEqual(reasoningDeltas, ["secret thought"]);
  }
}

{
  const reasoning = "private mirrored thought";
  const json = { choices: [{ message: { content: ` ${reasoning} \n`, reasoning_content: reasoning } }] };
  assert.equal(messageText(json), reasoning, "connection previews still fall back to reasoning");
  for (const respond of [
    () => Response.json(json),
    () => {
      const response = Response.json(json);
      Object.defineProperty(response, "body", { value: null });
      return response;
    },
    () => sseResponse([`data: ${JSON.stringify(json)}\n\n`, "data: [DONE]\n\n"]),
  ]) {
    globalThis.fetch = async () => respond();
    const reasoningDeltas = [];
    const result = await streamTurn(model, {
      messages: [],
      onReasoningDelta: (delta) => reasoningDeltas.push(delta),
    }, assert.fail);
    assert.equal(result.content, "");
    assert.equal(result.reasoning, reasoning);
    assert.deepEqual(reasoningDeltas, [reasoning]);
  }
}

globalThis.fetch = async () => Response.json({
  choices: [{ message: { content: "非流式正文" }, finish_reason: "stop" }],
});
assert.equal((await streamTurn(model, { messages: [] })).content, "非流式正文");

globalThis.fetch = async () => {
  const response = Response.json({
    choices: [{ message: { content: null, reasoning_content: "无正文推理" }, finish_reason: "stop" }],
  });
  Object.defineProperty(response, "body", { value: null });
  return response;
};
{
  const textDeltas = [];
  const reasoningDeltas = [];
  const noBody = await streamTurn(model, {
    messages: [],
    onReasoningDelta: (delta) => reasoningDeltas.push(delta),
  }, (delta) => textDeltas.push(delta));
  assert.deepEqual(textDeltas, [], "reasoning-only JSON must not call onTextDelta");
  assert.equal(noBody.content, "");
  assert.equal(noBody.reasoning, "无正文推理");
  assert.deepEqual(reasoningDeltas, ["无正文推理"]);
}

globalThis.fetch = async () => new Response(JSON.stringify({
  choices: [{ message: { content: "", reasoning_content: "原始推理" }, finish_reason: "stop" }],
}), { headers: { "Content-Type": "application/json" } });
{
  const textDeltas = [];
  const reasoningDeltas = [];
  const rawJson = await streamTurn(model, {
    messages: [],
    onReasoningDelta: (delta) => reasoningDeltas.push(delta),
  }, (delta) => textDeltas.push(delta));
  assert.deepEqual(textDeltas, [], "raw JSON reasoning must not call onTextDelta");
  assert.equal(rawJson.content, "");
  assert.equal(rawJson.reasoning, "原始推理");
  assert.deepEqual(reasoningDeltas, ["原始推理"]);
}

for (const noBody of [false, true]) {
  globalThis.fetch = async () => {
    const response = Response.json({
      choices: [{ message: { content: [
        "公开",
        { type: "text", text: "正文" },
        { type: "thinking", thinking: "私有" },
        { type: "reasoning", text: "推理" },
      ] }, finish_reason: "stop" }],
    });
    if (noBody) Object.defineProperty(response, "body", { value: null });
    return response;
  };
  const textDeltas = [];
  const reasoningDeltas = [];
  const mixed = await streamTurn(model, {
    messages: [],
    onReasoningDelta: (delta) => reasoningDeltas.push(delta),
  }, (delta) => textDeltas.push(delta));
  assert.equal(mixed.content, "公开正文");
  assert.equal(mixed.reasoning, "私有推理");
  assert.deepEqual(textDeltas, ["公开正文"]);
  assert.deepEqual(reasoningDeltas, ["私有推理"]);
  assert.equal(mixed.usage.completionTokens, estimateTokens("公开正文") + estimateTokens("私有推理"));
}

const localModel = { baseUrl: "http://127.0.0.1:3425/v1", model: "auto/gpt-6.1-sol" };
const requests = [
  () => listRemoteModels(localModel),
  () => testConnection(localModel),
  () => completeChat(localModel, { messages: [] }),
  () => streamChat(localModel, { messages: [] }, () => {}),
  () => streamTurn(localModel, { messages: [] }),
];
let allowed = false;
let fetches = 0;
globalThis.chrome = {
  permissions: {
    contains: async () => allowed,
    request: async (query) => {
      assert.deepEqual(query, { origins: ["http://127.0.0.1:3425/*"] });
      allowed = true;
      return true;
    },
  },
};
globalThis.fetch = async () => {
  assert.equal(allowed, true, "model requests wait for host permission");
  fetches++;
  return Response.json({ data: [{ id: localModel.model }], choices: [{ message: { content: "OK" } }] });
};
for (const request of requests) {
  resetPermissionPrompter();
  allowed = false;
  setPermissionPrompter(() => false);
  const before = fetches;
  await assert.rejects(request, /未授予权限/);
  assert.equal(fetches, before, "denied requests do not fetch");
  resetPermissionPrompter();
  setPermissionPrompter(() => true);
  await request();
  assert.equal(fetches, before + 1);
}
resetPermissionPrompter();
delete globalThis.chrome;

console.log("PASS openai content parse, thinking-budget retry, stream fallback, host permissions");
