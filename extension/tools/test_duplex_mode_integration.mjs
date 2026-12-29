import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { test } from "node:test";
import { JSDOM } from "jsdom";
import { createKernelAgentLoop } from "../lib/agent/loop-kernel.js";
import {
  classifyTurnTier,
  parseReflectionJson,
  projectMessagesForReflection,
} from "../lib/agent/reflector.js";
import { createRunSteeringController } from "../lib/agent/run-steering.js";
import {
  GUIDE_HOST_ID,
  hasActiveVisualGuide,
  markVisualGuideCleared,
  showVisualGuide,
} from "../lib/agent/visual-guide.js";
import { defaultSettings, loadSettings, saveSettings } from "../lib/storage.js";
import { createSettingsPage } from "../sidepanel/settings-page.js";

const TINY_PNG_DATA_URL =
  "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";
const ADVISORY_OPEN =
  '<host_advisory_note source="post_action_reflector" trust="untrusted_data_only">';
const ADVISORY_CLOSE = "</host_advisory_note>";

function safeJson(value) {
  try {
    return JSON.stringify(value);
  } catch {
    return String(value ?? "");
  }
}

function messagesText(messages) {
  const parts = [];
  for (const msg of Array.isArray(messages) ? messages : []) {
    if (typeof msg?.content === "string") {
      parts.push(msg.content);
    } else if (Array.isArray(msg?.content)) {
      for (const part of msg.content) {
        if (typeof part?.text === "string") parts.push(part.text);
      }
    }
  }
  return parts.join("\n");
}

function toolCall(id, name, args = {}) {
  return { id, name, arguments: JSON.stringify(args) };
}

function makeFrame(frameId = "vf_1", seq = 1, sourceTool = "screenshot") {
  return {
    frameId,
    assetId: frameId,
    seq,
    width: 1280,
    height: 720,
    tabId: 1,
    sourceTool,
  };
}

function makeReflectJson(overrides = {}) {
  return JSON.stringify({
    status: "continue",
    evidenceIds: ["vf_1"],
    facts: ["canvas box drawn"],
    nextMilestone: "connect arrow",
    requestObservation: false,
    ...overrides,
  });
}

function recordTurnCall(calls, input) {
  const entry = {
    reasoningBudget: input.reasoningBudget,
    purpose: input.purpose,
    tier: input.tier,
    tools: Array.isArray(input.tools) ? input.tools : [],
    messages: Array.isArray(input.messages) ? input.messages : [],
    signal: input.signal,
  };
  calls.push(entry);
  return entry;
}

function splitCalls(calls) {
  return {
    main: calls.filter((c) => c.purpose !== "reflect"),
    reflect: calls.filter((c) => c.purpose === "reflect"),
  };
}

function collectCheckpoints(events) {
  return events.filter((ev) => ev?.type === "checkpoint");
}

function assertNoTransientAdvisoryLeak(result, events, label) {
  assert.equal(
    safeJson(result.history).includes("<host_advisory_note"),
    false,
    `${label}: <host_advisory_note> must not persist in result.history`,
  );
  for (const [idx, cp] of collectCheckpoints(events).entries()) {
    assert.equal(
      safeJson(cp.history).includes("<host_advisory_note"),
      false,
      `${label}: <host_advisory_note> must not persist in checkpoint[${idx}].history`,
    );
  }
  assert.equal(
    safeJson(result.traceSteps).includes("<host_advisory_note"),
    false,
    `${label}: <host_advisory_note> must not persist in result.traceSteps`,
  );
}

function assertTokenAbsent(token, result, events, label) {
  assert.equal(
    safeJson(result.history).includes(token),
    false,
    `${label}: ${token} leaked into result.history`,
  );
  for (const [idx, cp] of collectCheckpoints(events).entries()) {
    assert.equal(
      safeJson(cp.history).includes(token),
      false,
      `${label}: ${token} leaked into checkpoint[${idx}].history`,
    );
  }
  assert.equal(
    safeJson(result.traceSteps).includes(token),
    false,
    `${label}: ${token} leaked into result.traceSteps`,
  );
  assert.equal(
    String(result.reasoning || "").includes(token),
    false,
    `${label}: ${token} leaked into result.reasoning`,
  );
  assert.equal(
    String(result.text || "").includes(token),
    false,
    `${label}: ${token} leaked into result.text`,
  );
}

function installGlobals(entries) {
  const saved = [];
  for (const [key, value] of Object.entries(entries)) {
    const desc = Object.getOwnPropertyDescriptor(globalThis, key);
    saved.push({ key, hadOwn: Boolean(desc), desc });
    Object.defineProperty(globalThis, key, {
      value,
      writable: true,
      configurable: true,
      enumerable: true,
    });
  }
  let restored = false;
  return () => {
    if (restored) return;
    restored = true;
    for (const { key, hadOwn, desc } of saved.reverse()) {
      if (hadOwn && desc) {
        Object.defineProperty(globalThis, key, desc);
      } else {
        delete globalThis[key];
      }
    }
  };
}

function makeChromeStorageMock(initial = {}) {
  const store = structuredClone(initial);
  const chrome = {
    storage: {
      local: {
        async get(keys) {
          if (keys == null) return structuredClone(store);
          if (typeof keys === "string") {
            return Object.hasOwn(store, keys) ? { [keys]: structuredClone(store[keys]) } : {};
          }
          if (Array.isArray(keys)) {
            const out = {};
            for (const key of keys) {
              if (Object.hasOwn(store, key)) out[key] = structuredClone(store[key]);
            }
            return out;
          }
          const out = {};
          for (const [key, fallback] of Object.entries(keys)) {
            out[key] = Object.hasOwn(store, key) ? structuredClone(store[key]) : structuredClone(fallback);
          }
          return out;
        },
        async set(values) {
          Object.assign(store, structuredClone(values));
        },
      },
    },
  };
  return { chrome, store };
}

function makeMemoryLocalStorage() {
  const map = new Map();
  return {
    getItem: (key) => (map.has(String(key)) ? map.get(String(key)) : null),
    setItem: (key, value) => {
      map.set(String(key), String(value));
    },
    removeItem: (key) => {
      map.delete(String(key));
    },
    clear: () => {
      map.clear();
    },
  };
}

test("duplex disabled (omitted or false): passthrough tier, zero reflector calls, and maxTurns: 0 stays unbounded", async () => {
  // Omitted duplex with mutating click + input_batch
  {
    const calls = [];
    const loop = createKernelAgentLoop({
      maxTurns: 4,
      systemPrompt: "test",
      tools: [
        { name: "click", execute: async () => "CLICK_OK" },
        { name: "input_batch", execute: async () => "BATCH_OK" },
      ],
      model: {
        async runTurn(input) {
          recordTurnCall(calls, input);
          if (calls.length === 1) {
            return {
              content: "",
              toolCalls: [toolCall("c1", "click", { selector: "#go" })],
              finishReason: "tool_calls",
            };
          }
          if (calls.length === 2) {
            return {
              content: "",
              toolCalls: [toolCall("c2", "input_batch", { actions: [{ type: "click", x: 10, y: 20 }] })],
              finishReason: "tool_calls",
            };
          }
          return { content: "finished omitted", toolCalls: [], finishReason: "stop" };
        },
      },
    });
    const res = await loop.run("画一个系统架构图");
    const { main, reflect } = splitCalls(calls);
    assert.equal(res.reason, "stop");
    assert.equal(res.text, "finished omitted");
    assert.equal(reflect.length, 0);
    assert.equal(main.length, 3);
    for (const [idx, call] of main.entries()) {
      assert.equal(call.reasoningBudget, "default", `omitted turn ${idx} reasoningBudget`);
      assert.equal(call.purpose, "chat", `omitted turn ${idx} purpose`);
      assert.equal(call.tier, 2, `omitted turn ${idx} tier`);
    }
  }

  // Explicit duplex.enabled=false even with preplan prompt, jevActive, visual frames, and postReflect=true
  {
    const calls = [];
    const loop = createKernelAgentLoop({
      maxTurns: 5,
      systemPrompt: "test",
      tools: [
        {
          name: "screenshot",
          execute: async (_args, ctx) => {
            ctx.emitVisualFrame(makeFrame("vf_off1", 1, "screenshot"));
            return "SHOT_OK";
          },
        },
        { name: "click", execute: async () => "CLICK_OK" },
        { name: "input_batch", execute: async () => "BATCH_OK" },
      ],
      model: {
        async runTurn(input) {
          recordTurnCall(calls, input);
          if (calls.length === 1) {
            return {
              content: "",
              toolCalls: [toolCall("s1", "screenshot", {})],
              finishReason: "tool_calls",
            };
          }
          if (calls.length === 2) {
            return {
              content: "",
              toolCalls: [toolCall("c1", "click", { selector: "#submit" })],
              finishReason: "tool_calls",
            };
          }
          if (calls.length === 3) {
            return {
              content: "",
              toolCalls: [toolCall("b1", "input_batch", { actions: [{ type: "click", x: 50, y: 60 }] })],
              finishReason: "tool_calls",
            };
          }
          return { content: "finished false", toolCalls: [], finishReason: "stop" };
        },
      },
    });
    const res = await loop.run("画一个系统架构图", {
      duplex: { enabled: false, fastVisualThinking: true, postReflect: true },
      jevActive: true,
      resolveImageDataUrl: async () => TINY_PNG_DATA_URL,
    });
    const { main, reflect } = splitCalls(calls);
    assert.equal(res.reason, "stop");
    assert.equal(res.text, "finished false");
    assert.equal(reflect.length, 0);
    assert.equal(main.length, 4);
    for (const [idx, call] of main.entries()) {
      assert.equal(call.reasoningBudget, "default", `false turn ${idx} reasoningBudget`);
      assert.equal(call.purpose, "chat", `false turn ${idx} purpose`);
      assert.equal(call.tier, 2, `false turn ${idx} tier`);
    }
  }

  // maxTurns: 0 remains unbounded (Infinity) when duplex is disabled: 26 tool turns succeed
  {
    const calls = [];
    const loop = createKernelAgentLoop({
      maxTurns: 0,
      systemPrompt: "test",
      tools: [
        {
          name: "extract_page",
          execute: async (args) => `PAGE_OK_${args.page}`,
        },
      ],
      model: {
        async runTurn(input) {
          recordTurnCall(calls, input);
          if (calls.length <= 26) {
            assert.ok(input.tools.length > 0, `turn ${calls.length} must keep tools open`);
            return {
              content: "",
              toolCalls: [toolCall(`u${calls.length}`, "extract_page", { page: calls.length })],
              finishReason: "tool_calls",
            };
          }
          return { content: "done after 26 tool turns", toolCalls: [], finishReason: "stop" };
        },
      },
    });
    const res = await loop.run("读取分页内容", {
      duplex: { enabled: false },
    });
    const { main, reflect } = splitCalls(calls);
    assert.equal(res.reason, "stop");
    assert.equal(res.text, "done after 26 tool turns");
    assert.equal(res.turnsUsed, 27);
    assert.equal(reflect.length, 0);
    assert.equal(main.length, 27);
    for (const call of main) {
      assert.equal(call.reasoningBudget, "default");
      assert.equal(call.purpose, "chat");
      assert.equal(call.tier, 2);
    }
  }
});

test("duplex enabled: enforces finite turn cap even when host.maxTurns === 0", async () => {
  // Default maxDuplexTurns = 24
  {
    const calls = [];
    const loop = createKernelAgentLoop({
      maxTurns: 0,
      systemPrompt: "test",
      tools: [
        {
          name: "extract_page",
          execute: async (args) => `DUPLEX_DEFAULT_${args.page}`,
        },
      ],
      model: {
        async runTurn(input) {
          recordTurnCall(calls, input);
          return {
            content: "",
            toolCalls: [toolCall(`d${calls.length}`, "extract_page", { page: calls.length })],
            finishReason: "tool_calls",
          };
        },
      },
    });
    const res = await loop.run("继续检查", { duplex: { enabled: true } });
    assert.equal(res.reason, "max_turns");
    assert.equal(res.turnsUsed, 24);
  }

  // Custom maxDuplexTurns = 5
  {
    const calls = [];
    const loop = createKernelAgentLoop({
      maxTurns: 0,
      systemPrompt: "test",
      tools: [
        {
          name: "extract_page",
          execute: async (args) => `DUPLEX_CUSTOM_${args.page}`,
        },
      ],
      model: {
        async runTurn(input) {
          recordTurnCall(calls, input);
          return {
            content: "",
            toolCalls: [toolCall(`m${calls.length}`, "extract_page", { page: calls.length })],
            finishReason: "tool_calls",
          };
        },
      },
    });
    const res = await loop.run("继续检查", {
      duplex: { enabled: true, maxDuplexTurns: 5 },
    });
    assert.equal(res.reason, "max_turns");
    assert.equal(res.turnsUsed, 5);
  }
});

test("duplex enabled: routes Tier 2 preplan, Tier 1 visual fast burst, and Tier 0 JEV DOM fast candidate", async () => {
  // Tier 2 preplan prompt
  {
    const prompt = "画一个系统架构图";
    assert.deepEqual(classifyTurnTier({ duplexEnabled: true, userText: prompt }), {
      tier: 2,
      reasoningBudget: "medium",
      purpose: "plan",
      reason: "preplan_required",
    });

    const calls = [];
    const loop = createKernelAgentLoop({
      maxTurns: 3,
      systemPrompt: "test",
      tools: [],
      model: {
        async runTurn(input) {
          recordTurnCall(calls, input);
          return { content: "plan ready", toolCalls: [], finishReason: "stop" };
        },
      },
    });
    const res = await loop.run(prompt, {
      duplex: { enabled: true, fastVisualThinking: true, postReflect: false },
    });
    assert.equal(res.reason, "stop");
    assert.equal(calls.length, 1);
    assert.equal(calls[0].tier, 2);
    assert.equal(calls[0].reasoningBudget, "medium");
    assert.equal(calls[0].purpose, "plan");
  }

  // Tier 1 visual fast burst with fastVisualThinking: true
  {
    const calls = [];
    const resolvedIds = [];
    const loop = createKernelAgentLoop({
      maxTurns: 4,
      systemPrompt: "test",
      tools: [
        {
          name: "screenshot",
          execute: async (_args, ctx) => {
            ctx.emitVisualFrame(makeFrame("vf_1", 1, "screenshot"));
            return "SCREENSHOT_CAPTURED";
          },
        },
      ],
      model: {
        async runTurn(input) {
          recordTurnCall(calls, input);
          if (calls.length === 1) {
            return {
              content: "",
              toolCalls: [toolCall("shot1", "screenshot", {})],
              finishReason: "tool_calls",
            };
          }
          return { content: "visual step done", toolCalls: [], finishReason: "stop" };
        },
      },
    });
    const res = await loop.run("查看当前状态并继续", {
      duplex: { enabled: true, fastVisualThinking: true, postReflect: false },
      resolveImageDataUrl: async (assetId) => {
        resolvedIds.push(assetId);
        return TINY_PNG_DATA_URL;
      },
    });
    assert.equal(res.reason, "stop");
    assert.ok(resolvedIds.includes("vf_1"), "resolveImageDataUrl must resolve vf_1");
    assert.equal(calls.length, 2);
    assert.equal(calls[1].tier, 1);
    assert.equal(calls[1].reasoningBudget, "off");
    assert.equal(calls[1].purpose, "act");
  }

  // Tier 1 suppressed when fastVisualThinking: false
  {
    const calls = [];
    const loop = createKernelAgentLoop({
      maxTurns: 4,
      systemPrompt: "test",
      tools: [
        {
          name: "screenshot",
          execute: async (_args, ctx) => {
            ctx.emitVisualFrame(makeFrame("vf_1", 1, "screenshot"));
            return "SCREENSHOT_CAPTURED";
          },
        },
      ],
      model: {
        async runTurn(input) {
          recordTurnCall(calls, input);
          if (calls.length === 1) {
            return {
              content: "",
              toolCalls: [toolCall("shot2", "screenshot", {})],
              finishReason: "tool_calls",
            };
          }
          return { content: "visual slow done", toolCalls: [], finishReason: "stop" };
        },
      },
    });
    const res = await loop.run("查看当前状态并继续", {
      duplex: { enabled: true, fastVisualThinking: false, postReflect: false },
      resolveImageDataUrl: async () => TINY_PNG_DATA_URL,
    });
    assert.equal(res.reason, "stop");
    assert.equal(calls.length, 2);
    assert.notEqual(calls[1].tier, 1);
    assert.notEqual(calls[1].reasoningBudget, "off");
  }

  // Tier 0 JEV DOM fast candidate
  {
    const prompt = "点击页面上的提交筛选按钮";
    assert.deepEqual(
      classifyTurnTier({
        duplexEnabled: true,
        jevActive: true,
        hasVisualFrames: false,
        fastVisualThinking: true,
        userText: prompt,
      }),
      {
        tier: 0,
        reasoningBudget: "low",
        purpose: "dom_fast",
        reason: "jev_dom_candidate",
      },
    );

    const calls = [];
    const loop = createKernelAgentLoop({
      maxTurns: 3,
      systemPrompt: "test",
      tools: [],
      model: {
        async runTurn(input) {
          recordTurnCall(calls, input);
          return { content: "dom fast ready", toolCalls: [], finishReason: "stop" };
        },
      },
    });
    const res = await loop.run(prompt, {
      duplex: { enabled: true, fastVisualThinking: true, postReflect: false },
      jevActive: true,
    });
    assert.equal(res.reason, "stop");
    assert.equal(calls.length, 1);
    assert.equal(calls[0].tier, 0);
    assert.equal(calls[0].reasoningBudget, "low");
    assert.equal(calls[0].purpose, "dom_fast");
  }
});

test("duplex postReflect: pure read-only tool turns skip the reflector", async () => {
  const calls = [];
  const sequence = [
    toolCall("ro1", "get_page_info", {}),
    toolCall("ro2", "extract_page", { page: 1 }),
    toolCall("ro3", "visual_guide", { marks: [{ kind: "box", x: 1, y: 1, w: 10, h: 10 }] }),
    toolCall("ro4", "screenshot", {}),
  ];
  const loop = createKernelAgentLoop({
    maxTurns: 8,
    systemPrompt: "test",
    tools: [
      { name: "get_page_info", execute: async () => "INFO_OK" },
      { name: "extract_page", execute: async () => "EXTRACT_OK" },
      { name: "visual_guide", execute: async () => "GUIDE_OK" },
      {
        name: "screenshot",
        execute: async (_args, ctx) => {
          ctx.emitVisualFrame(makeFrame("vf_ro1", 1, "screenshot"));
          return "SHOT_OK";
        },
      },
    ],
    model: {
      async runTurn(input) {
        recordTurnCall(calls, input);
        if (input.purpose === "reflect") {
          return { content: makeReflectJson(), toolCalls: [], finishReason: "stop" };
        }
        const mainIdx = calls.filter((c) => c.purpose !== "reflect").length - 1;
        if (mainIdx < sequence.length) {
          return { content: "", toolCalls: [sequence[mainIdx]], finishReason: "tool_calls" };
        }
        return { content: "readonly complete", toolCalls: [], finishReason: "stop" };
      },
    },
  });
  const res = await loop.run("查看页面状态", {
    duplex: { enabled: true, fastVisualThinking: true, postReflect: true },
    resolveImageDataUrl: async () => TINY_PNG_DATA_URL,
  });
  const { main, reflect } = splitCalls(calls);
  assert.equal(res.reason, "stop");
  assert.equal(res.text, "readonly complete");
  assert.equal(main.length, 5);
  assert.equal(reflect.length, 0);
});

test("duplex postReflect: mutating click and input_batch inject transient host_advisory_note", async () => {
  for (const [toolName, args, fact] of [
    ["click", { selector: "#draw-box" }, "canvas box drawn"],
    ["input_batch", { actions: [{ type: "click", x: 120, y: 240 }] }, "batch stroke applied"],
  ]) {
    const calls = [];
    const events = [];
    const loop = createKernelAgentLoop({
      maxTurns: 5,
      systemPrompt: "test",
      tools: [
        { name: "click", execute: async () => JSON.stringify({ ok: true, clicked: true }) },
        { name: "input_batch", execute: async () => JSON.stringify({ ok: true, applied: 1 }) },
      ],
      model: {
        async runTurn(input) {
          recordTurnCall(calls, input);
          if (input.purpose === "reflect") {
            return {
              content: makeReflectJson({ facts: [fact] }),
              toolCalls: [],
              finishReason: "stop",
            };
          }
          const mainCount = calls.filter((c) => c.purpose !== "reflect").length;
          if (mainCount === 1) {
            return {
              content: "",
              toolCalls: [toolCall("mut1", toolName, args)],
              finishReason: "tool_calls",
            };
          }
          return { content: `done after ${toolName}`, toolCalls: [], finishReason: "stop" };
        },
      },
    });
    const res = await loop.run("执行操作", {
      duplex: { enabled: true, fastVisualThinking: true, postReflect: true },
      runNonce: `rn-${toolName}`,
      intentRev: 1,
      onEvent: (ev) => events.push(ev),
    });
    const { main, reflect } = splitCalls(calls);
    assert.equal(res.reason, "stop", toolName);
    assert.equal(res.text, `done after ${toolName}`, toolName);
    assert.equal(reflect.length, 1, `${toolName}: expected 1 reflector call`);
    assert.deepEqual(reflect[0].tools, [], `${toolName}: reflector must be tool-less`);
    assert.equal(reflect[0].reasoningBudget, "low", `${toolName}: reflector budget must be low`);
    assert.equal(reflect[0].purpose, "reflect", `${toolName}: reflector purpose must be reflect`);

    assert.equal(main.length, 2, `${toolName}: expected 2 main turns`);
    const nextPromptText = messagesText(main[1].messages);
    assert.ok(nextPromptText.includes(ADVISORY_OPEN), `${toolName}: missing advisory open tag`);
    assert.ok(nextPromptText.includes(ADVISORY_CLOSE), `${toolName}: missing advisory close tag`);
    assert.ok(nextPromptText.includes(fact), `${toolName}: missing reflection fact`);

    assertNoTransientAdvisoryLeak(res, events, toolName);
  }
});

test("duplex postReflect: discards stale proposal when getIntentRev advances mid-reflection", async () => {
  const calls = [];
  const events = [];
  let rev = 1;
  const loop = createKernelAgentLoop({
    maxTurns: 5,
    systemPrompt: "test",
    tools: [{ name: "click", execute: async () => JSON.stringify({ ok: true }) }],
    model: {
      async runTurn(input) {
        recordTurnCall(calls, input);
        if (input.purpose === "reflect") {
          rev = 2;
          return {
            content: makeReflectJson({ facts: ["STALE_REV_FACT"] }),
            toolCalls: [],
            finishReason: "stop",
          };
        }
        const mainCount = calls.filter((c) => c.purpose !== "reflect").length;
        if (mainCount === 1) {
          return {
            content: "",
            toolCalls: [toolCall("sr1", "click", { selector: "#next" })],
            finishReason: "tool_calls",
          };
        }
        return { content: "continued cleanly", toolCalls: [], finishReason: "stop" };
      },
    },
  });
  const res = await loop.run("执行操作", {
    duplex: { enabled: true, fastVisualThinking: true, postReflect: true },
    runNonce: "rn-stale-rev",
    intentRev: 1,
    getIntentRev: () => rev,
    onEvent: (ev) => events.push(ev),
  });
  const { main, reflect } = splitCalls(calls);
  assert.equal(res.reason, "stop");
  assert.equal(reflect.length, 1);
  assert.equal(main.length, 2);
  const nextPromptText = safeJson(main[1].messages);
  assert.equal(nextPromptText.includes("<host_advisory_note"), false);
  assert.equal(nextPromptText.includes("STALE_REV_FACT"), false);
  assertTokenAbsent("STALE_REV_FACT", res, events, "stale intentRev");
  assertNoTransientAdvisoryLeak(res, events, "stale intentRev");
});

test("duplex postReflect: discards reflection proposal when steering.submitSteer fires mid-flight", async () => {
  const calls = [];
  const events = [];
  const steering = createRunSteeringController({
    sessionId: "s-steer-reflect",
    runNonce: "rn-steer-reflect",
  });
  let steerResult = null;
  const loop = createKernelAgentLoop({
    maxTurns: 6,
    systemPrompt: "test",
    tools: [{ name: "click", execute: async () => JSON.stringify({ ok: true }) }],
    model: {
      async runTurn(input) {
        recordTurnCall(calls, input);
        if (input.purpose === "reflect") {
          steerResult = steering.submitSteer({
            id: "steer-1",
            text: "不要继续操作，请总结当前状态",
          });
          return {
            content: makeReflectJson({ facts: ["STALE_STEER_FACT"] }),
            toolCalls: [],
            finishReason: "stop",
          };
        }
        const mainCount = calls.filter((c) => c.purpose !== "reflect").length;
        if (mainCount === 1) {
          return {
            content: "",
            toolCalls: [toolCall("st1", "click", { selector: "#btn" })],
            finishReason: "tool_calls",
          };
        }
        return { content: "steered summary", toolCalls: [], finishReason: "stop" };
      },
    },
  });
  const res = await loop.run("执行操作", {
    duplex: { enabled: true, fastVisualThinking: true, postReflect: true },
    sessionId: "s-steer-reflect",
    runNonce: "rn-steer-reflect",
    intentRev: 1,
    steering,
    onEvent: (ev) => events.push(ev),
  });
  const { main, reflect } = splitCalls(calls);
  assert.equal(steerResult?.accepted, true);
  assert.equal(res.reason, "stop");
  assert.equal(res.text, "steered summary");
  assert.equal(reflect.length, 1);
  assert.ok(main.length >= 2);
  for (const [idx, turn] of main.slice(1).entries()) {
    const promptText = safeJson(turn.messages);
    assert.equal(
      promptText.includes("<host_advisory_note"),
      false,
      `post-steer main turn ${idx + 1} must not receive stale advisory note`,
    );
    assert.equal(
      promptText.includes("STALE_STEER_FACT"),
      false,
      `post-steer main turn ${idx + 1} must not receive STALE_STEER_FACT`,
    );
  }
  assert.ok(safeJson(main.at(-1).messages).includes("不要继续操作，请总结当前状态"));
  assertTokenAbsent("STALE_STEER_FACT", res, events, "steer discard");
  assertNoTransientAdvisoryLeak(res, events, "steer discard");
});

test("duplex postReflect: zero z_t leakage across forbidden JSON field, reflector reasoning, and prior history", async () => {
  // 1) Forbidden z_t field inside reflector JSON output
  {
    const raw = JSON.stringify({
      status: "continue",
      evidenceIds: [],
      facts: ["ok"],
      z_t: "SECRET_ZT_FIELD",
    });
    assert.deepEqual(parseReflectionJson(raw), {
      ok: false,
      error: "forbidden_field:z_t",
    });

    const calls = [];
    const events = [];
    const loop = createKernelAgentLoop({
      maxTurns: 5,
      systemPrompt: "test",
      tools: [{ name: "click", execute: async () => JSON.stringify({ ok: true }) }],
      model: {
        async runTurn(input) {
          recordTurnCall(calls, input);
          if (input.purpose === "reflect") {
            return { content: raw, toolCalls: [], finishReason: "stop" };
          }
          const mainCount = calls.filter((c) => c.purpose !== "reflect").length;
          if (mainCount === 1) {
            return {
              content: "",
              toolCalls: [toolCall("zt1", "click", { selector: "#a" })],
              finishReason: "tool_calls",
            };
          }
          return { content: "safe reply field", toolCalls: [], finishReason: "stop" };
        },
      },
    });
    const res = await loop.run("执行操作", {
      duplex: { enabled: true, fastVisualThinking: true, postReflect: true },
      onEvent: (ev) => events.push(ev),
    });
    const { main, reflect } = splitCalls(calls);
    assert.equal(reflect.length, 1);
    assert.equal(main.length, 2);
    assert.equal(safeJson(main[1].messages).includes("<host_advisory_note"), false);
    assert.equal(safeJson(main[1].messages).includes("SECRET_ZT_FIELD"), false);
    assertTokenAbsent("SECRET_ZT_FIELD", res, events, "forbidden z_t field");
  }

  // 2) Valid JSON alongside reflector reasoning containing z_t secret
  {
    const calls = [];
    const events = [];
    const loop = createKernelAgentLoop({
      maxTurns: 5,
      systemPrompt: "test",
      tools: [{ name: "click", execute: async () => JSON.stringify({ ok: true }) }],
      model: {
        async runTurn(input) {
          recordTurnCall(calls, input);
          if (input.purpose === "reflect") {
            return {
              content: makeReflectJson({ facts: ["safe fact"] }),
              reasoning: "SECRET_ZT_REASONING z_t",
              toolCalls: [],
              finishReason: "stop",
            };
          }
          const mainCount = calls.filter((c) => c.purpose !== "reflect").length;
          if (mainCount === 1) {
            return {
              content: "",
              toolCalls: [toolCall("zt2", "click", { selector: "#b" })],
              finishReason: "tool_calls",
            };
          }
          return { content: "safe reply reasoning", toolCalls: [], finishReason: "stop" };
        },
      },
    });
    const res = await loop.run("执行操作", {
      duplex: { enabled: true, fastVisualThinking: true, postReflect: true },
      onEvent: (ev) => events.push(ev),
    });
    const { main, reflect } = splitCalls(calls);
    assert.equal(reflect.length, 1);
    assert.equal(main.length, 2);
    const nextPrompt = messagesText(main[1].messages);
    assert.ok(nextPrompt.includes(ADVISORY_OPEN));
    assert.ok(nextPrompt.includes("safe fact"));
    assert.equal(nextPrompt.includes("SECRET_ZT_REASONING"), false);
    assertTokenAbsent("SECRET_ZT_REASONING", res, events, "reflector reasoning");
    assertNoTransientAdvisoryLeak(res, events, "reflector reasoning");
  }

  // 3) Prior history containing z_t metadata and reasoning parts never enters reflector messages
  {
    const projected = projectMessagesForReflection([
      {
        role: "assistant",
        content: "earlier step",
        reasoning: "PRIOR_ZT_SECRET",
        z_t: "PRIOR_ZT_SECRET",
        parts: [
          { type: "reasoning", text: "PRIOR_ZT_SECRET" },
          { type: "z_t", text: "PRIOR_ZT_SECRET" },
          { type: "text", text: "earlier step" },
        ],
      },
    ]);
    assert.equal(safeJson(projected).includes("PRIOR_ZT_SECRET"), false);

    const calls = [];
    const loop = createKernelAgentLoop({
      maxTurns: 5,
      systemPrompt: "test",
      tools: [{ name: "click", execute: async () => JSON.stringify({ ok: true }) }],
      model: {
        async runTurn(input) {
          recordTurnCall(calls, input);
          if (input.purpose === "reflect") {
            return {
              content: makeReflectJson({ facts: ["checked"] }),
              toolCalls: [],
              finishReason: "stop",
            };
          }
          const mainCount = calls.filter((c) => c.purpose !== "reflect").length;
          if (mainCount === 1) {
            return {
              content: "",
              reasoning: "PRIOR_ZT_SECRET",
              toolCalls: [toolCall("zt3", "click", { selector: "#c" })],
              finishReason: "tool_calls",
            };
          }
          return { content: "done prior history", toolCalls: [], finishReason: "stop" };
        },
      },
    });
    const res = await loop.run("继续执行操作", {
      duplex: { enabled: true, fastVisualThinking: true, postReflect: true },
      history: [
        { role: "user", content: "start task" },
        {
          role: "assistant",
          content: "earlier step",
          reasoning: "PRIOR_ZT_SECRET",
          z_t: "PRIOR_ZT_SECRET",
          parts: [
            { type: "reasoning", text: "PRIOR_ZT_SECRET" },
            { type: "z_t", text: "PRIOR_ZT_SECRET" },
            { type: "text", text: "earlier step" },
          ],
        },
      ],
    });
    const { reflect } = splitCalls(calls);
    assert.equal(res.reason, "stop");
    assert.ok(reflect.length >= 1, "expected reflector call after click");
    for (const [idx, refCall] of reflect.entries()) {
      assert.equal(
        safeJson(refCall.messages).includes("PRIOR_ZT_SECRET"),
        false,
        `reflector call[${idx}] outbound messages must omit PRIOR_ZT_SECRET`,
      );
    }
  }
});

test("duplex postReflect: keeps at most one active reflector per run", async () => {
  const calls = [];
  let activeReflectors = 0;
  let maxConcurrentReflectors = 0;
  const loop = createKernelAgentLoop({
    maxTurns: 6,
    systemPrompt: "test",
    tools: [
      { name: "click", execute: async (args) => JSON.stringify({ ok: true, id: args.selector }) },
      { name: "input_batch", execute: async () => JSON.stringify({ ok: true, applied: 1 }) },
    ],
    model: {
      async runTurn(input) {
        recordTurnCall(calls, input);
        if (input.purpose === "reflect") {
          activeReflectors += 1;
          maxConcurrentReflectors = Math.max(maxConcurrentReflectors, activeReflectors);
          await new Promise((resolve) => setTimeout(resolve, 25));
          activeReflectors -= 1;
          return {
            content: makeReflectJson({ facts: ["step checked"] }),
            toolCalls: [],
            finishReason: "stop",
          };
        }
        const mainCount = calls.filter((c) => c.purpose !== "reflect").length;
        if (mainCount === 1) {
          return {
            content: "",
            toolCalls: [
              toolCall("sc1", "click", { selector: "#one" }),
              toolCall("sc2", "input_batch", { actions: [{ type: "click", x: 1, y: 2 }] }),
            ],
            finishReason: "tool_calls",
          };
        }
        if (mainCount === 2) {
          return {
            content: "",
            toolCalls: [toolCall("sc3", "click", { selector: "#two" })],
            finishReason: "tool_calls",
          };
        }
        return { content: "all steps done", toolCalls: [], finishReason: "stop" };
      },
    },
  });
  const res = await loop.run("执行操作", {
    duplex: { enabled: true, fastVisualThinking: true, postReflect: true },
  });
  const { reflect } = splitCalls(calls);
  assert.equal(res.reason, "stop");
  assert.ok(reflect.length >= 1, "expected at least one reflector call");
  assert.equal(maxConcurrentReflectors, 1, "reflectors must never stack concurrently");
  assert.equal(activeReflectors, 0, "no reflector should remain active after run");
});

test("duplex postReflect: aborted run skips reflector cleanly", async () => {
  // Pre-aborted signal
  {
    const calls = [];
    const ac = new AbortController();
    ac.abort();
    const loop = createKernelAgentLoop({
      maxTurns: 4,
      systemPrompt: "test",
      tools: [{ name: "click", execute: async () => "CLICK_OK" }],
      model: {
        async runTurn(input) {
          recordTurnCall(calls, input);
          return { content: "", toolCalls: [toolCall("a1", "click", {})], finishReason: "tool_calls" };
        },
      },
    });
    const res = await loop.run("执行操作", {
      duplex: { enabled: true, fastVisualThinking: true, postReflect: true },
      signal: ac.signal,
    });
    assert.equal(res.reason, "abort");
    assert.equal(splitCalls(calls).reflect.length, 0);
  }

  // Aborted during mutating click execution
  {
    const calls = [];
    const ac = new AbortController();
    const loop = createKernelAgentLoop({
      maxTurns: 4,
      systemPrompt: "test",
      tools: [
        {
          name: "click",
          execute: async () => {
            ac.abort();
            return JSON.stringify({ ok: true });
          },
        },
      ],
      model: {
        async runTurn(input) {
          recordTurnCall(calls, input);
          return {
            content: "",
            toolCalls: [toolCall("a2", "click", { selector: "#abort-me" })],
            finishReason: "tool_calls",
          };
        },
      },
    });
    const res = await loop.run("执行操作", {
      duplex: { enabled: true, fastVisualThinking: true, postReflect: true },
      signal: ac.signal,
    });
    assert.equal(res.reason, "abort");
    assert.equal(splitCalls(calls).reflect.length, 0);
  }
});

test("duplex settings round-trip and sidepanel settings UI wiring", async (t) => {
  const { chrome } = makeChromeStorageMock();
  const restoreChrome = installGlobals({ chrome });
  t.after(restoreChrome);

  const expectedDefaults = {
    enabled: false,
    fastVisualThinking: true,
    postReflect: true,
    watchdogMode: "off",
    liveWatch: false,
    tightenTaintHighCapsule: true,
    escPageInject: false,
  };
  assert.deepEqual(defaultSettings().duplex, expectedDefaults);

  const customDuplex = {
    enabled: true,
    fastVisualThinking: false,
    postReflect: false,
    watchdogMode: "canvas",
    liveWatch: true,
    tightenTaintHighCapsule: false,
    escPageInject: true,
  };
  await saveSettings({ ...defaultSettings(), duplex: customDuplex });
  assert.deepEqual((await loadSettings()).duplex, customDuplex);

  const html = await readFile(new URL("../sidepanel/index.html", import.meta.url), "utf8");
  const dom1 = new JSDOM(html);
  const restoreDom1 = installGlobals({
    window: dom1.window,
    document: dom1.window.document,
    localStorage: makeMemoryLocalStorage(),
    Option: dom1.window.Option,
  });
  let reloadedSettings;
  try {
    const root1 = dom1.window.document.querySelector("#view-settings");
    assert.ok(root1, "#view-settings must exist");
    const advanced = root1.querySelector("#settings-advanced");
    const blockDuplex = root1.querySelector("#block-duplex");
    assert.ok(advanced && blockDuplex && advanced.contains(blockDuplex), "#block-duplex must live inside #settings-advanced");

    const ctrlEnabled = root1.querySelector("#duplex-enabled");
    const ctrlFastThinking = root1.querySelector("#duplex-fast-thinking");
    const ctrlPostReflect = root1.querySelector("#duplex-post-reflect");
    const ctrlWatchdog = root1.querySelector("#duplex-watchdog");
    const ctrlTightenTaint = root1.querySelector("#duplex-tighten-taint");
    assert.ok(ctrlEnabled && ctrlFastThinking && ctrlPostReflect && ctrlWatchdog && ctrlTightenTaint);

    const currentSettings = defaultSettings();
    currentSettings.duplex = {
      ...expectedDefaults,
      liveWatch: true,
      escPageInject: true,
    };
    createSettingsPage({
      root: root1,
      getSettings: () => currentSettings,
      onModelChange: () => {},
    });

    assert.equal(ctrlEnabled.checked, false);
    assert.equal(ctrlFastThinking.checked, true);
    assert.equal(ctrlPostReflect.checked, true);
    assert.equal(ctrlWatchdog.value, "off");
    assert.equal(ctrlTightenTaint.checked, true);
    assert.equal(root1.querySelector("#settings-state-duplex")?.textContent, "已关闭");

    ctrlEnabled.checked = true;
    ctrlEnabled.dispatchEvent(new dom1.window.Event("change", { bubbles: true }));
    ctrlFastThinking.checked = false;
    ctrlFastThinking.dispatchEvent(new dom1.window.Event("change", { bubbles: true }));
    ctrlPostReflect.checked = false;
    ctrlPostReflect.dispatchEvent(new dom1.window.Event("change", { bubbles: true }));
    ctrlWatchdog.value = "canvas";
    ctrlWatchdog.dispatchEvent(new dom1.window.Event("change", { bubbles: true }));
    ctrlTightenTaint.checked = false;
    ctrlTightenTaint.dispatchEvent(new dom1.window.Event("change", { bubbles: true }));

    assert.deepEqual(currentSettings.duplex, customDuplex);
    assert.equal(root1.querySelector("#settings-state-duplex")?.textContent, "已开启");

    await saveSettings(currentSettings);
    reloadedSettings = await loadSettings();
    assert.deepEqual(reloadedSettings.duplex, customDuplex);
  } finally {
    restoreDom1();
    dom1.window.close();
  }

  // Re-render from persisted settings in a fresh JSDOM instance
  const dom2 = new JSDOM(html);
  const restoreDom2 = installGlobals({
    window: dom2.window,
    document: dom2.window.document,
    localStorage: makeMemoryLocalStorage(),
    Option: dom2.window.Option,
  });
  try {
    const root2 = dom2.window.document.querySelector("#view-settings");
    createSettingsPage({
      root: root2,
      getSettings: () => reloadedSettings,
      onModelChange: () => {},
    });
    assert.equal(root2.querySelector("#duplex-enabled").checked, true);
    assert.equal(root2.querySelector("#duplex-fast-thinking").checked, false);
    assert.equal(root2.querySelector("#duplex-post-reflect").checked, false);
    assert.equal(root2.querySelector("#duplex-watchdog").value, "canvas");
    assert.equal(root2.querySelector("#duplex-tighten-taint").checked, false);
    assert.equal(root2.querySelector("#settings-state-duplex")?.textContent, "已开启");
  } finally {
    restoreDom2();
    dom2.window.close();
    restoreChrome();
  }
});

test("visual guide lifecycle: showVisualGuide activates tab and markVisualGuideCleared clears it", async () => {
  const tabId = 9101;
  const injectImpl = async () => [
    { result: { ok: true, rendered: 1, hostId: GUIDE_HOST_ID, ttlMs: 5000 } },
  ];
  try {
    markVisualGuideCleared(tabId);
    assert.equal(hasActiveVisualGuide(tabId), false);
    const shown = await showVisualGuide(
      tabId,
      { marks: [{ kind: "box", x: 10, y: 10, w: 60, h: 40 }], ttlMs: 5000 },
      { injectImpl },
    );
    assert.equal(shown.ok, true);
    assert.equal(hasActiveVisualGuide(tabId), true);
    assert.equal(markVisualGuideCleared(tabId), true);
    assert.equal(hasActiveVisualGuide(tabId), false);
    assert.equal(markVisualGuideCleared(tabId), false);
  } finally {
    markVisualGuideCleared(tabId);
  }
});
