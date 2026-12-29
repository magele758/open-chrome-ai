import assert from "node:assert/strict";
import {
  estimateMessagesTokens,
  estimateTokens,
  estimateVisualPartTokens,
  multimodalUserContent,
  streamTurn,
} from "../lib/openai.js";
import {
  assessToolCall,
  createToolRepeatLedger,
  normalizeToolCall,
  outcomeFingerprint,
  recordToolOutcome,
} from "../lib/agent/tool-repeat-guard.js";
import { cloneMessage, repairMessages, stringifyContent } from "../lib/agent/context.js";

const model = {
  baseUrl: "https://generativelanguage.googleapis.com/v1beta/openai",
  model: "gemini-2.5-flash",
  apiKey: "x",
};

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

function sseUsageTurn(usage, content = "ok") {
  return sseResponse([
    `data: ${JSON.stringify({ choices: [{ delta: { content } }] })}\n\n`,
    `data: ${JSON.stringify({ choices: [], usage })}\n\n`,
    "data: [DONE]\n\n",
  ]);
}

function jsonTurn(usage, { noBody = false, content = "cached" } = {}) {
  const payload = {
    choices: [{ message: { content }, finish_reason: "stop" }],
    usage,
  };
  const response = Response.json(payload);
  if (noBody) Object.defineProperty(response, "body", { value: null });
  return response;
}

assert.equal(estimateVisualPartTokens({ detail: "low" }), 85);
assert.equal(estimateVisualPartTokens({ detail: "low", width: 1440, height: 900 }), 85);
assert.equal(estimateVisualPartTokens({ width: 1440, height: 900 }), 1453);
assert.equal(estimateVisualPartTokens({ width: 960, height: 640 }), 856);
assert.equal(estimateVisualPartTokens({}), 1200);
assert.equal(estimateVisualPartTokens({ width: 1440 }), 1200);
assert.equal(estimateVisualPartTokens({ height: 900 }), 1200);
assert.equal(estimateVisualPartTokens({ width: 0, height: 900 }), 1200);
assert.equal(estimateVisualPartTokens({ width: 1440, height: 0 }), 1200);
assert.equal(estimateVisualPartTokens({ width: 32, height: 32 }), 512);

const textOnly = [
  { role: "system", content: "You are helpful." },
  { role: "user", content: "Hello, summarize this." },
  { role: "assistant", content: "这是摘要。" },
];
let textExpected = 2;
for (const message of textOnly) textExpected += 4 + estimateTokens(message.content);
assert.equal(estimateMessagesTokens(textOnly), textExpected);

const imageNoDims = [{
  role: "user",
  content: [
    { type: "text", text: "see" },
    { type: "image_url", image_url: { url: "data:image/png;base64,xx" } },
  ],
}];
assert.equal(estimateMessagesTokens(imageNoDims), 2 + 4 + estimateTokens("see") + 1200);
assert.notEqual(estimateMessagesTokens(imageNoDims), 2 + 4 + estimateTokens("see") + 256);

assert.equal(estimateMessagesTokens([{
  role: "user",
  content: [{ type: "image_url", width: 1440, height: 900, image_url: { url: "data:image/png;base64,xx" } }],
}]), 2 + 4 + 1453);
assert.equal(estimateMessagesTokens([{
  role: "user",
  content: [{ type: "image_url", image_url: { url: "data:image/png;base64,xx", width: 1440, height: 900 } }],
}]), 2 + 4 + 1453);
assert.equal(estimateMessagesTokens([{
  role: "user",
  content: [{ type: "image", width: 1440, height: 900 }],
}]), 2 + 4 + 1453);
assert.equal(estimateMessagesTokens([{
  role: "user",
  content: [{ type: "image", detail: "low", width: 1440, height: 900 }],
}]), 2 + 4 + 85);
assert.equal(estimateMessagesTokens([{
  role: "user",
  content: [{ type: "image" }],
}]), 2 + 4 + 1200);

const dataUrl = "data:image/png;base64,abc";
assert.deepEqual(multimodalUserContent("hi", dataUrl), [
  { type: "text", text: "hi" },
  { type: "image_url", image_url: { url: dataUrl } },
]);
assert.equal("detail" in multimodalUserContent("hi", dataUrl)[1].image_url, false);
assert.deepEqual(multimodalUserContent("hi", dataUrl, { detail: "low" }), [
  { type: "text", text: "hi" },
  { type: "image_url", image_url: { url: dataUrl, detail: "low" } },
]);
assert.deepEqual(
  multimodalUserContent("hi", ["url1", { dataUrl: "url2", detail: "high" }], { detail: "low" }),
  [
    { type: "text", text: "hi" },
    { type: "image_url", image_url: { url: "url1", detail: "low" } },
    { type: "image_url", image_url: { url: "url2", detail: "high" } },
  ],
);

globalThis.fetch = async () => sseUsageTurn({
  prompt_tokens: 20,
  completion_tokens: 5,
  total_tokens: 25,
  prompt_tokens_details: { cached_tokens: 42 },
});
{
  const result = await streamTurn(model, { messages: [{ role: "user", content: "hi" }] });
  assert.equal(result.content, "ok");
  assert.equal(result.usage.cachedTokens, 42);
  assert.equal(result.usage.promptTokens, 20);
  assert.equal(result.usage.completionTokens, 5);
}

globalThis.fetch = async () => sseUsageTurn({
  prompt_tokens: 20,
  completion_tokens: 5,
  total_tokens: 25,
  prompt_cache_hit_tokens: 17,
});
{
  const result = await streamTurn(model, { messages: [{ role: "user", content: "hi" }] });
  assert.equal(result.usage.cachedTokens, 17);
  assert.equal(result.usage.promptTokens, 20);
  assert.equal(result.usage.completionTokens, 5);
}

globalThis.fetch = async () => sseUsageTurn({
  prompt_tokens: 20,
  completion_tokens: 15,
  total_tokens: 35,
});
{
  const result = await streamTurn(model, { messages: [{ role: "user", content: "hi" }] });
  assert.equal(result.usage.cachedTokens, 0);
  assert.equal(result.usage.promptTokens, 20);
  assert.equal(result.usage.completionTokens, 15);
}

for (const noBody of [false, true]) {
  globalThis.fetch = async () => jsonTurn({
    prompt_tokens: 11,
    completion_tokens: 3,
    total_tokens: 14,
    prompt_tokens_details: { cached_tokens: 42 },
  }, { noBody });
  const result = await streamTurn(model, { messages: [{ role: "user", content: "hi" }] });
  assert.equal(result.content, "cached");
  assert.equal(result.usage.cachedTokens, 42, `JSON cachedTokens noBody=${noBody}`);
  assert.equal(result.usage.promptTokens, 11);
  assert.equal(result.usage.completionTokens, 3);

  globalThis.fetch = async () => jsonTurn({
    prompt_tokens: 11,
    completion_tokens: 3,
    total_tokens: 14,
    prompt_cache_hit_tokens: 9,
  }, { noBody });
  const deepseek = await streamTurn(model, { messages: [{ role: "user", content: "hi" }] });
  assert.equal(deepseek.usage.cachedTokens, 9, `JSON DeepSeek cachedTokens noBody=${noBody}`);

  globalThis.fetch = async () => jsonTurn({
    prompt_tokens: 11,
    completion_tokens: 3,
    total_tokens: 14,
  }, { noBody });
  const plain = await streamTurn(model, { messages: [{ role: "user", content: "hi" }] });
  assert.equal(plain.usage.cachedTokens, 0, `JSON missing cache fields noBody=${noBody}`);
  assert.equal(plain.usage.promptTokens, 11);
  assert.equal(plain.usage.completionTokens, 3);
}

{
  const bodies = [];
  globalThis.fetch = async (_url, opts) => {
    bodies.push(JSON.parse(opts.body));
    return sseUsageTurn({ prompt_tokens: 4, completion_tokens: 1, total_tokens: 5 });
  };
  await streamTurn(model, { messages: [{ role: "user", content: "hi" }], promptCacheKey: "sess-1" });
  assert.equal(bodies[0].prompt_cache_key, "sess-1");

  bodies.length = 0;
  await streamTurn(model, { messages: [{ role: "user", content: "hi" }] });
  assert.equal("prompt_cache_key" in bodies[0], false);

  bodies.length = 0;
  await streamTurn(model, { messages: [{ role: "user", content: "hi" }], promptCacheKey: "" });
  assert.equal("prompt_cache_key" in bodies[0], false);
}

for (const status of [400, 422]) {
  const bodies = [];
  let fetches = 0;
  globalThis.fetch = async (_url, opts) => {
    fetches += 1;
    const body = JSON.parse(opts.body);
    bodies.push(body);
    if (fetches === 1) {
      assert.equal(body.prompt_cache_key, "sess-1");
      return new Response(JSON.stringify({ error: { message: "unknown field prompt_cache_key" } }), {
        status,
        headers: { "Content-Type": "application/json" },
      });
    }
    return sseUsageTurn({ prompt_tokens: 4, completion_tokens: 1, total_tokens: 5 }, "retried");
  };
  const result = await streamTurn(model, {
    messages: [{ role: "user", content: "hi" }],
    promptCacheKey: "sess-1",
  });
  assert.equal(result.content, "retried");
  assert.equal(fetches, 2, `HTTP ${status} must retry once`);
  assert.equal("prompt_cache_key" in bodies[1], false);
}

assert.equal(normalizeToolCall("recall_visual_history", {}).isReadOnly, true);

const batchA = JSON.stringify({ ok: true, clicked: 1, durationMs: 12 });
const batchB = JSON.stringify({ ok: true, clicked: 1, durationMs: 99 });
assert.equal(outcomeFingerprint(batchA), outcomeFingerprint(batchB));
for (const key of ["elapsedMs", "capturedAt", "ms"]) {
  const left = JSON.stringify({ ok: true, clicked: 1, [key]: 12 });
  const right = JSON.stringify({ ok: true, clicked: 1, [key]: 99 });
  assert.equal(outcomeFingerprint(left), outcomeFingerprint(right), key);
}

{
  const ledger = createToolRepeatLedger();
  const args = { steps: [{ action: "click", x: 10, y: 20 }] };
  recordToolOutcome(ledger, {
    name: "input_batch",
    rawArgs: args,
    ok: true,
    content: JSON.stringify({ ok: true, clicked: 1, durationMs: 12 }),
  });
  recordToolOutcome(ledger, {
    name: "input_batch",
    rawArgs: args,
    ok: true,
    content: JSON.stringify({ ok: true, clicked: 1, durationMs: 48 }),
  });
  assert.equal(assessToolCall(ledger, { name: "input_batch", rawArgs: args }).decision, "noop_stuck");
}

{
  const ledger = createToolRepeatLedger();
  const args = { query: "checkout" };
  const content = JSON.stringify({ frames: [{ id: "f1" }] });
  recordToolOutcome(ledger, { name: "recall_visual_history", rawArgs: args, ok: true, content });
  recordToolOutcome(ledger, { name: "recall_visual_history", rawArgs: args, ok: true, content });
  assert.equal(assessToolCall(ledger, { name: "recall_visual_history", rawArgs: args }).decision, "duplicate");

  recordToolOutcome(ledger, {
    name: "screenshot",
    rawArgs: {},
    ok: true,
    content: JSON.stringify({ ok: true, capturedAt: 1 }),
  });
  assert.equal(assessToolCall(ledger, { name: "recall_visual_history", rawArgs: args }).decision, "allow");
}

{
  const ledger = createToolRepeatLedger();
  const args = { query: "checkout" };
  const content = JSON.stringify({ frames: [{ id: "f1" }] });
  recordToolOutcome(ledger, { name: "recall_visual_history", rawArgs: args, ok: true, content });
  recordToolOutcome(ledger, { name: "recall_visual_history", rawArgs: args, ok: true, content });
  assert.equal(assessToolCall(ledger, { name: "recall_visual_history", rawArgs: args }).decision, "duplicate");

  recordToolOutcome(ledger, {
    name: "input_batch",
    rawArgs: { steps: [{ action: "click", x: 1, y: 2 }] },
    ok: true,
    content: JSON.stringify({ ok: true, durationMs: 8 }),
  });
  assert.equal(assessToolCall(ledger, { name: "recall_visual_history", rawArgs: args }).decision, "allow");
}

assert.equal(stringifyContent([{ type: "text", text: "hi" }, { type: "image_url" }]), "hi【截图】");
assert.equal(stringifyContent([{ type: "image", assetId: "vf_s1_0001" }]), "【截图 vf_s1_0001】");

{
  const blob = `data:image/jpeg;base64,${"A".repeat(400)}`;
  const raw = {
    role: "user",
    content: [{ type: "image", assetId: "vf_s1_0001", dataUrl: blob }],
    visualFrames: [{ frameId: "vf_s1_0001", seq: 1, width: 1440, height: 900, bytes: 12, dataUrl: blob }],
  };
  const cloned = cloneMessage(raw);
  assert.equal(cloned.visualFrames[0].frameId, "vf_s1_0001");
  assert.equal("dataUrl" in cloned.visualFrames[0], false);
  const repaired = repairMessages([
    raw,
    { role: "assistant", content: "", visualFrames: [{ frameId: "vf_s1_0001", dataUrl: blob }] },
  ]);
  assert.equal(repaired.messages[0].visualFrames[0].frameId, "vf_s1_0001");
  assert.equal(repaired.messages[1].visualFrames[0].frameId, "vf_s1_0001");
  assert.equal(JSON.stringify(repaired.messages).includes("data:image"), false);
}

console.log("PASS openai visual tokens, prompt cache usage, multimodal detail, tool-repeat visual epoch");
