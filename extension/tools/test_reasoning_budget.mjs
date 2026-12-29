import assert from "node:assert/strict";
import { completeChat, streamTurn } from "../lib/openai.js";
import { REASONING_BUDGETS, resolveReasoningWireFields } from "../lib/reasoning-budget.js";
import {
  applyOptionalLocalSettings,
  defaultDuplexSettings,
  defaultSettings,
  loadSettings,
  normalizeDuplexSettings,
  normalizeSettings,
  PRESETS,
} from "../lib/storage.js";
import { mergeScannedModels, normalizeCatalogModel, parseRemoteModelList } from "../lib/text-providers.js";

assert.deepEqual(REASONING_BUDGETS, ["default", "off", "minimal", "low", "medium", "high"]);
assert.ok(Object.isFrozen(REASONING_BUDGETS));

const resolveBudget = (preset, model, budget, extra = {}) => resolveReasoningWireFields({
  preset,
  baseUrl: PRESETS.find((item) => item.id === preset)?.baseUrl,
  model,
  budget,
  ...extra,
});
const effort = (reasoning_effort) => ({ reasoning_effort });
const thinking = (type) => ({ thinking: { type } });
const noOverride = {
  fields: {}, requestedBudget: "default", effectiveBudget: "default", status: "default",
};

for (const { id } of PRESETS) {
  assert.deepEqual(resolveBudget(id, "example", undefined), noOverride, id);
  assert.deepEqual(resolveBudget(id, "example", "extreme"), noOverride, id);
}

const budgetCases = [
  ["deepseek", "deepseek-v4-flash", "off", thinking("disabled"), "off"],
  ["deepseek", "deepseek-v4-flash", "minimal", thinking("disabled"), "off"],
  ["deepseek", "deepseek-v4-flash", "low", { ...thinking("enabled"), ...effort("low") }, "low"],
  ["deepseek", "deepseek-v4-flash", "medium", { ...thinking("enabled"), ...effort("high") }, "high"],
  ["deepseek", "deepseek-v4-flash", "high", { ...thinking("enabled"), ...effort("high") }, "high"],
  ["openai", "gpt-5.1", "off", effort("none"), "off"],
  ["openai", "gpt-5", "off", effort("minimal"), "minimal"],
  ["openai", "o3", "off", effort("low"), "low"],
  ["gemini-compat", "gemini-2.5-flash", "off", effort("none"), "off"],
  ["gemini-compat", "gemini-2.5-pro", "off", effort("low"), "low"],
  ["gemini-compat", "gemini-2.5-pro", "high", effort("high"), "high"],
  ["openrouter", "openai/gpt-5.1", "off", { reasoning: { effort: "none" } }, "off"],
  ["openrouter", "openai/gpt-5.1", "medium", { reasoning: { effort: "medium" } }, "medium"],
  ["moonshot", "kimi-k3.2-flash", "off", effort("low"), "low"],
  ["moonshot", "kimi-k3.2-flash", "medium", effort("medium"), "medium"],
  ["dashscope", "qwen3.5-plus", "off", { enable_thinking: false }, "off"],
  ["volcengine", "doubao-seed-2-0-lite-260428", "off", thinking("disabled"), "off"],
  ["volcengine", "doubao-seed-2-0-lite-260428", "high", { ...thinking("enabled"), ...effort("high") }, "high"],
  ["siliconflow", "Qwen/Qwen3-8B", "off", { enable_thinking: false }, "off"],
  ["ollama", "gpt-oss:20b", "off", effort("low"), "low"],
  ["lmstudio", "openai/gpt-oss-20b", "off", effort("low"), "low"],
];

for (const [preset, model, requestedBudget, fields, effectiveBudget] of budgetCases) {
  assert.deepEqual(resolveBudget(preset, model, requestedBudget), {
    fields, requestedBudget, effectiveBudget,
    status: requestedBudget === effectiveBudget ? "applied" : "downgraded",
  }, `${preset} ${model} ${requestedBudget}`);
}

for (const [preset, model, fields] of [
  ["deepseek", "deepseek-v4-flash", thinking("disabled")],
  ["openai", "gpt-5.1", effort("none")],
  ["gemini-compat", "gemini-2.5-flash", effort("none")],
  ["openrouter", "example/model", { reasoning: { effort: "none" } }],
]) {
  const baseUrl = PRESETS.find(({ id }) => id === preset).baseUrl;
  assert.deepEqual(resolveBudget("custom", model, "off", { baseUrl }).fields, fields);
}

const unsupported = { fields: {}, requestedBudget: "off", effectiveBudget: "default", status: "unsupported" };
assert.deepEqual(resolveBudget("openai", "gpt-4o-mini", "off"), unsupported);
assert.deepEqual(resolveBudget("local-mock", "gpt-5.1", "off"), unsupported);
assert.deepEqual(resolveBudget("deepseek", "deepseek-v4-flash", "low", { toolMode: true }), {
  ...unsupported, requestedBudget: "low",
});
assert.deepEqual(resolveBudget("deepseek", "deepseek-v4-flash", "low", {
  toolMode: true, modelCapabilities: { supportsToolMode: true },
}).fields, { ...thinking("enabled"), ...effort("low") });
for (const baseUrl of ["https://unverified.example/v1", "https://api.openai.com.unverified.example/v1"]) {
  assert.deepEqual(resolveBudget("custom", "gpt-5.1", "off", { baseUrl }), unsupported);
}

const support = { reasoningFormat: "reasoning_effort", supportedBudgets: ["low", "high"], mandatoryReasoning: true };
assert.deepEqual(resolveBudget("custom", "gateway-model", "off", { modelCapabilities: support }), {
  fields: effort("low"), requestedBudget: "off", effectiveBudget: "low", status: "downgraded",
});
assert.deepEqual(resolveBudget("local-mock", "gateway-model", "off", {
  modelCapabilities: { reasoningFormat: "enable_thinking" },
}).fields, { enable_thinking: false });
assert.deepEqual(resolveBudget("custom", "gateway-model", "off", {
  modelCapabilities: { reasoningFormat: "temperature" },
}), unsupported);
assert.deepEqual(resolveBudget("custom", "gateway-model", "off", {
  modelCapabilities: { ...support, supportsToolMode: false }, toolMode: true,
}), unsupported);

const scanned = parseRemoteModelList({ data: [{ id: "gateway-model", reasoningSupport: support }] });
const catalogModel = normalizeCatalogModel(scanned[0]);
assert.deepEqual(catalogModel, { id: "gateway-model", enabled: true, reasoningSupport: support });
assert.deepEqual(mergeScannedModels([catalogModel], [{ id: "gateway-model" }])[0], catalogModel);
assert.deepEqual(mergeScannedModels([], scanned)[0], catalogModel);
const textProviders = [{
  id: "gateway",
  preset: "custom",
  baseUrl: "https://gateway.example/v1",
  models: [catalogModel, { id: "other", enabled: true }],
}];
const selected = normalizeSettings({ textProviders });
assert.deepEqual(selected.text.reasoningSupport, support);
const switched = normalizeSettings({ ...selected, textRef: { providerId: "gateway", modelId: "other" } });
assert.equal(switched.text.reasoningSupport, undefined, "model switch clears the old model's budget support");

const duplexDefaults = {
  enabled: false,
  fastVisualThinking: true,
  postReflect: true,
  watchdogMode: "off",
  liveWatch: false,
  tightenTaintHighCapsule: true,
  escPageInject: false,
};
assert.deepEqual(defaultDuplexSettings(), duplexDefaults);
assert.deepEqual(defaultSettings().duplex, duplexDefaults);
assert.deepEqual(normalizeSettings({}).duplex, duplexDefaults);
for (const raw of [null, [], true, "on", { enabled: "true", watchdogMode: "both", liveWatch: 1 }]) {
  assert.deepEqual(normalizeDuplexSettings(raw), duplexDefaults);
}
for (const watchdogMode of ["off", "canvas", "form"]) {
  const raw = {
    enabled: true, fastVisualThinking: false, postReflect: false, watchdogMode,
    liveWatch: true, tightenTaintHighCapsule: false, escPageInject: true,
  };
  assert.deepEqual(normalizeSettings({ duplex: { ...raw, extra: "ignored" } }).duplex, raw);
}

const model = { preset: "deepseek", baseUrl: "https://api.deepseek.com/v1", model: "deepseek-v4-flash", apiKey: "test-key" };
const messages = [{ role: "user", content: "Inspect this page" }];
const tools = [{ type: "function", function: { name: "inspect_page", parameters: { type: "object" } } }];
const sseDelta = (content) => `data: ${JSON.stringify({ choices: [{ delta: { content } }] })}\n\n`;
const sseText = (content) => new Response(`${sseDelta(content)}data: [DONE]\n\n`, {
  headers: { "Content-Type": "text/event-stream" },
});
const jsonText = (content) => Response.json({ choices: [{ message: { content }, finish_reason: "stop" }] });
const originalFetch = globalThis.fetch;
const originalChrome = globalThis.chrome;

try {
  for (const status of [400, 422]) {
    const bodies = [];
    const textDeltas = [];
    globalThis.fetch = async (_url, options) => {
      assert.deepEqual(textDeltas, [], "no deltas before the accepted response");
      bodies.push(JSON.parse(options.body));
      if (bodies.length === 1) return new Response("unsupported thinking option", { status });
      assert.equal(bodies.length, 2);
      return sseText("ready");
    };
    const result = await streamTurn(model, { messages, tools, maxTokens: 3200, reasoningBudget: "off", purpose: "act" }, (delta) => textDeltas.push(delta));
    assert.deepEqual(textDeltas, ["ready"]);
    assert.equal(result.content, "ready");
    assert.equal(result.requestedBudget, "off");
    assert.equal(result.effectiveBudget, "default");
    assert.equal(result.reasoningStatus, "fallback_stripped");
    const legacyBody = {
      model: model.model, stream: true, temperature: 0.3, messages, stream_options: { include_usage: true },
      max_tokens: 3200, tools, tool_choice: "auto",
    };
    assert.deepEqual(bodies, [{ ...legacyBody, ...thinking("disabled") }, legacyBody]);
  }

  for (const [budget, status, requests] of [["low", 422, 2], ["low", 401, 1], ["default", 400, 1], ["unknown", 400, 1]]) {
    const bodies = [];
    globalThis.fetch = async (_url, options) => {
      bodies.push(JSON.parse(options.body));
      return new Response("rejected", { status });
    };
    await assert.rejects(streamTurn(model, { messages, reasoningBudget: budget, promptCacheKey: requests === 2 ? "session" : undefined }), new RegExp(`${status} rejected`));
    assert.equal(bodies.length, requests);
    assert.deepEqual(bodies.map((body) => Object.hasOwn(body, "reasoning_effort")), budget === "low"
      ? [true, ...Array(requests - 1).fill(false)] : [false]);
  }

  {
    const bodies = [];
    globalThis.fetch = async (_url, options) => {
      bodies.push(JSON.parse(options.body));
      if (bodies.length === 1) return new Response("Unknown field: prompt_cache_key", { status: 400 });
      if (bodies.length === 2) return new Response("extra_forbidden: reasoning_effort", { status: 422 });
      assert.equal(bodies.length, 3);
      return sseText("ready");
    };
    const result = await streamTurn(model, { messages, reasoningBudget: "low", promptCacheKey: "session" });
    assert.equal(result.reasoningStatus, "fallback_stripped");
    assert.deepEqual(bodies.map((body) => body.prompt_cache_key), ["session", undefined, undefined]);
    assert.deepEqual(bodies.map((body) => body.reasoning_effort), ["low", "low", undefined]);
    assert.ok(bodies.every((body) => body.stream_options?.include_usage === true));
  }

  {
    const bodies = [];
    globalThis.fetch = async (_url, options) => {
      bodies.push(JSON.parse(options.body));
      return jsonText("planned");
    };
    const openai = { preset: "openai", model: "gpt-5.1", baseUrl: "https://api.openai.com/v1" };
    const result = await streamTurn(openai, { messages, reasoningBudget: "low", maxTokens: 2400 });
    assert.equal(result.reasoningStatus, "applied");
    assert.deepEqual(bodies, [{
      model: openai.model, stream: true, messages, stream_options: { include_usage: true },
      max_completion_tokens: 2400, reasoning_effort: "low",
    }]);
  }

  {
    const bodies = [];
    globalThis.fetch = async (_url, options) => {
      bodies.push(JSON.parse(options.body));
      return bodies.length === 1 ? new Response("unsupported reasoning", { status: 422 }) : jsonText("planned");
    };
    const result = await completeChat(model, { messages, maxTokens: 1500, reasoningBudget: "high", purpose: "plan", retry: false });
    assert.deepEqual(result, { content: "planned", requestedBudget: "high", effectiveBudget: "default", reasoningStatus: "fallback_stripped" });
    const legacyBody = { model: model.model, stream: false, temperature: 0.2, messages, max_tokens: 1500 };
    assert.deepEqual(bodies, [{ ...legacyBody, ...thinking("enabled"), ...effort("high") }, legacyBody]);
  }

  {
    const bodies = [];
    globalThis.fetch = async (_url, options) => {
      bodies.push(JSON.parse(options.body));
      return jsonText("translated");
    };
    assert.equal(await completeChat(model, { messages, lowLatency: true, reasoningBudget: "unknown" }), "translated");
    assert.deepEqual(bodies, [{
      model: model.model, stream: false, temperature: 0.2, messages, max_tokens: 400, ...thinking("disabled"),
    }]);
  }

  {
    const bodies = [];
    globalThis.fetch = async (_url, options) => {
      bodies.push(JSON.parse(options.body));
      return jsonText("ready");
    };
    const result = await streamTurn(selected.text, { messages, reasoningBudget: "off", purpose: "reflect" });
    assert.equal(result.content, "ready");
    assert.equal(result.reasoningStatus, "downgraded");
    assert.equal(result.effectiveBudget, "low");
    assert.equal(bodies.length, 1);
    assert.equal(bodies[0].reasoning_effort, "low");
    assert.equal(Object.hasOwn(bodies[0], "purpose"), false);
  }

  {
    let requests = 0;
    let streamController;
    globalThis.fetch = async () => {
      requests += 1;
      const body = new ReadableStream({
        start(controller) {
          streamController = controller;
          controller.enqueue(new TextEncoder().encode(sseDelta("dispatched")));
        },
      });
      return new Response(body, { headers: { "Content-Type": "text/event-stream" } });
    };
    const deltas = [];
    const pending = streamTurn(model, { messages, reasoningBudget: "off" }, (delta) => {
      deltas.push(delta);
      streamController.error(new Error("connection lost after output"));
    });
    await assert.rejects(pending, /connection lost after output/);
    assert.deepEqual(deltas, ["dispatched"]);
    assert.equal(requests, 1);
  }

  {
    const store = { settings: { duplex: { enabled: true, watchdogMode: "canvas", postReflect: false } } };
    globalThis.chrome = {
      runtime: { getURL: (path) => `chrome-extension://test/${path}` },
      storage: { local: {
        get: async (key) => ({ [key]: store[key] }),
        set: async (values) => { Object.assign(store, values); },
      } },
    };
    globalThis.fetch = async (url) => {
      assert.equal(url, "chrome-extension://test/local-settings.json");
      return Response.json({ rev: 1, duplex: { enabled: false, watchdogMode: "invalid", liveWatch: true } });
    };
    const saved = await applyOptionalLocalSettings();
    const duplex = { ...duplexDefaults, postReflect: false, liveWatch: true };
    assert.deepEqual(saved.duplex, duplex);
    assert.deepEqual((await loadSettings()).duplex, duplex);
    assert.equal(await applyOptionalLocalSettings(), null, "local settings revision is applied once");
  }
} finally {
  globalThis.fetch = originalFetch;
  if (originalChrome === undefined) delete globalThis.chrome;
  else globalThis.chrome = originalChrome;
}

console.log("PASS reasoning budget mapping, wire fallback, catalog metadata and duplex settings");
