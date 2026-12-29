import assert from "node:assert/strict";
import { createAgentTools, resolveActiveTools } from "../lib/agent/tools.js";
import { inject, injectFrames, runJsInTab } from "../lib/chrome.js";
import { systemPrompt } from "../lib/prompts.js";
import { runJs } from "../lib/agent/page-fns.js";
import { JEV_MAX_CONCURRENCY, askJev, isJevActive, isJevConfigured, testJevConnection } from "../lib/jev.js";
import {
  buildJevRequest,
  formatSnapshot,
  interpretJevAnswers,
  mergeFrameSnapshots,
} from "../lib/jev-actions.js";

const item = (over) => ({ node: 1, role: "button", label: "x", kind: "click", rect: { x: 0, y: 0, w: 10, h: 10 }, ...over });
const top = {
  url: "https://a.example/",
  title: "A",
  w: 1000,
  h: 700,
  scroll: { y: 0, height: 2000 },
  text: "顶层文字",
  omitted: 0,
  items: [
    item({ node: 1, role: "textbox", label: "出发地", kind: "fill", value: "" }),
    item({ node: 2, label: "搜索" }),
    item({ node: 3, role: "combobox", label: "舱位", kind: "select", value: "经济舱", options: [{ value: "e", label: "经济舱" }, { value: "b", label: "商务舱" }] }),
  ],
};
const frame = { url: "https://pay.example/", title: "pay", w: 400, h: 300, scroll: { y: 0, height: 300 }, text: "卡号", items: [item({ node: 1, label: "支付", role: "button" })], omitted: 0 };
const tiny = { ...frame, w: 1, h: 1 };
const merged = mergeFrameSnapshots([
  { frameId: 0, result: top },
  { frameId: 7, result: frame },
  { frameId: 9, result: tiny },
]);
assert.equal(merged.items.length, 4);
assert.deepEqual(merged.items.map((i) => i.index), [1, 2, 3, 4]);
assert.equal(merged.items[3].frameId, 7, "iframe control keeps its frame id");
assert.equal(merged.items[3].frameUrl, "https://pay.example/", "iframe control keeps its frame URL");
assert.equal(merged.topFrameId, 0);
assert.deepEqual(merged.frameUrls, { 0: "https://a.example/", 7: "https://pay.example/" });
assert.deepEqual(merged.frameTexts, [
  { frameId: 0, url: "https://a.example/", text: "顶层文字" },
  { frameId: 7, url: "https://pay.example/", text: "卡号" },
]);
assert.match(merged.text, /\[iframe 7\] 卡号/);
assert.equal(merged.subframes, 1, "1x1 tracker frames are ignored");
assert.match(formatSnapshot(merged), /\[4\] button\s+支付 · iframe 7/);
assert.equal(mergeFrameSnapshots([]), null);

const req = buildJevRequest(merged, "订机票", [{ action: "click", text: "x" }]);
assert.deepEqual(Object.keys(req.questions).sort(), ["click_target", "operation", "select_target", "type_text_target"]);
assert.ok("SCROLL_DOWN" in req.questions.operation.criteria);
assert.ok(!("SCROLL_UP" in req.questions.operation.criteria), "already at top");
assert.deepEqual(Object.keys(req.questions.select_target.criteria), ["3:1", "3:2"]);
assert.ok("1" in req.questions.click_target.criteria, "editable fields can also be clicked");

const uniform = (ids, choice, confidence = 0.9) => {
  const probabilities = Object.fromEntries(
    ids.map((id) => [id, ids.length === 1 ? 1 : id === choice ? 0.7 : 0.3 / (ids.length - 1)]),
  );
  return { choice, probabilities, confidence };
};
const opIds = Object.keys(req.questions.operation.criteria);
const clickIds = Object.keys(req.questions.click_target.criteria);
const decision = interpretJevAnswers(
  { operation: uniform(opIds, "CLICK"), click_target: uniform(clickIds, "2", 0.8) },
  req.space,
);
assert.equal(decision.operation, "CLICK");
assert.equal(decision.item.label, "搜索");
assert.equal(decision.alternatives[0].target, "2");
assert.equal(decision.targetConfidence, 0.8);

const selectDecision = interpretJevAnswers(
  { operation: uniform(opIds, "SELECT"), select_target: uniform(["3:1", "3:2"], "3:2") },
  req.space,
);
assert.equal(selectDecision.option.value, "b");
assert.equal(interpretJevAnswers({ operation: uniform(opIds, "DONE") }, req.space).operation, "DONE");
assert.throws(
  () => interpretJevAnswers({ operation: { choice: "CLICK", probabilities: { CLICK: 0.2 }, confidence: 0.9 } }, req.space),
  /不合法/,
  "malformed choice must never execute",
);
assert.throws(
  () => interpretJevAnswers({ operation: uniform(opIds, "CLICK"), click_target: uniform(["99"], "99") }, req.space),
  /不合法/,
  "target outside the offered set is rejected",
);
assert.throws(
  () => interpretJevAnswers({ operation: { ...uniform(opIds, "CLICK"), error: "sk-choice-secret" } }, req.space),
  (err) => /不合法/.test(err.message) && !/sk-choice-secret/.test(err.message),
  "choice carrying an error field must be rejected without echoing the server payload",
);

const jev = { enabled: true, apiKey: "k", model: "jev-latest", baseUrl: "https://jev.example/v1" };
assert.equal(isJevActive({ jev }), true);
assert.equal(isJevActive({ jev: { ...jev, enabled: false } }), false);
assert.equal(isJevActive({ jev: { ...jev, apiKey: "" } }), false);
assert.equal(isJevActive({}), false);

// Tailscale CGNAT (100.64.0.0/10) & *.ts.net allow self-hosted keyless connections; out-of-range & spoofed hosts do not.
for (const baseUrl of [
  "http://100.64.0.1:8023/v1/systemone",
  "http://100.100.100.100:8023/v1/systemone",
  "http://100.127.255.254:8023/v1/systemone",
  "http://demo.ts.net/v1/systemone",
  "https://box.tailnet.ts.net/v1/systemone",
  "http://demo.ts.net./v1/systemone",
  "http://[fd7a:115c:a1e0::1]:8023/v1/systemone",
  "http://127.0.0.1:8023/v1/systemone",
  "http://localhost:8023/v1/systemone",
  "http://[::1]:8023/v1/systemone",
  "http://192.168.1.20:8023/v1/systemone",
  "http://172.16.0.5:8023/v1/systemone",
  "http://10.0.0.5:8023/v1/systemone",
  "http://box.local:8023/v1/systemone",
]) {
  assert.equal(isJevConfigured({ baseUrl, model: "mobius-1", apiKey: "" }), true, `keyless allowed: ${baseUrl}`);
  assert.equal(isJevConfigured({ baseUrl, model: "", apiKey: "" }), true, `keyless+modelless allowed: ${baseUrl}`);
}
for (const baseUrl of [
  "http://100.63.255.254:8023/v1/systemone",
  "http://100.128.0.1:8023/v1/systemone",
  "http://100.64.example.com/v1/systemone",
  "http://10.example.com/v1/systemone",
  "https://ts.net/v1/systemone",
  "https://notts.net/v1/systemone",
  "https://ts.net.example.com/v1/systemone",
]) {
  assert.equal(isJevConfigured({ baseUrl, model: "mobius-1", apiKey: "" }), false, `keyless rejected: ${baseUrl}`);
  assert.equal(isJevConfigured({ baseUrl, model: "mobius-1", apiKey: "k" }), true, `with key allowed: ${baseUrl}`);
}
const tailscaleJev = { enabled: true, baseUrl: "http://100.64.0.1:8023/v1/systemone", model: "mobius-1", apiKey: "" };
assert.equal(isJevActive({ jev: tailscaleJev }), true);

let tailscaleHeaders;
let tailscaleBody;
await askJev(
  tailscaleJev,
  { state: { page: {} }, questions: { ready: { type: "noul" } } },
  {
    fetchImpl: async (_url, init) => {
      tailscaleHeaders = init.headers;
      tailscaleBody = JSON.parse(init.body);
      return { ok: true, status: 200, json: async () => ({ answers: { ready: { noul: 0.9 } } }) };
    },
  },
);
assert.equal(tailscaleHeaders.Authorization, undefined, "no Authorization header when apiKey is empty");
assert.equal(tailscaleBody.model, "mobius-1");

let attempts = 0;
const answers = await askJev(
  jev,
  { state: {}, questions: {} },
  {
    fetchImpl: async () => {
      attempts += 1;
      if (attempts === 1) return { ok: false, status: 503, json: async () => ({}) };
      return { ok: true, status: 200, json: async () => ({ answers: { ready: { noul: 1 } } }) };
    },
  },
);
assert.equal(attempts, 2, "503 is retried");
assert.equal(answers.ready.noul, 1);
await assert.rejects(
  askJev(jev, { state: {}, questions: {} }, { fetchImpl: async () => ({ ok: false, status: 401, text: async () => "sk-secret" }) }),
  (err) => /401/.test(err.message) && !/sk-secret/.test(err.message),
);
await assert.rejects(
  askJev(
    tailscaleJev,
    { state: {}, questions: { operation: { type: "choice" } } },
    { fetchImpl: async () => ({ ok: true, status: 200, json: async () => ({ answers: { operation: { error: "sk-leaked-secret" } } }) }) },
  ),
  (err) => /operation/.test(err.message) && !/sk-leaked-secret/.test(err.message),
  "per-question error on HTTP 200 must reject clearly without echoing response body",
);
await assert.rejects(
  askJev(
    tailscaleJev,
    { state: {}, questions: { operation: { type: "choice" } } },
    { fetchImpl: async () => ({ ok: true, status: 200, json: async () => ({ error: { message: "sk-top-secret" } }) }) },
  ),
  (err) => /错误/.test(err.message) && !/sk-top-secret/.test(err.message),
  "top-level error on HTTP 200 must reject clearly without echoing response body",
);
await assert.rejects(
  askJev(
    tailscaleJev,
    { state: {}, questions: { operation: { type: "choice" } } },
    { fetchImpl: async () => ({ ok: true, status: 200, json: async () => { throw new SyntaxError('Unexpected token s in "sk-raw-secret"'); } }) },
  ),
  (err) => /无效数据/.test(err.message) && !/sk-raw-secret/.test(err.message),
  "invalid JSON error must not leak raw body snippets",
);
await assert.rejects(
  askJev(tailscaleJev, { state: {}, questions: {} }, { fetchImpl: async () => ({ ok: true, status: 200, json: async () => ({ answers: [] }) }) }),
  /无效数据/,
);

// Concurrency limiter caps simultaneous in-flight JEV requests at JEV_MAX_CONCURRENCY (4) and releases slots on failure/timeout.
assert.equal(JEV_MAX_CONCURRENCY, 4);
{
  let inFlight = 0;
  let maxInFlight = 0;
  let seq = 0;
  const slowFetch = async () => {
    const id = ++seq;
    inFlight += 1;
    maxInFlight = Math.max(maxInFlight, inFlight);
    await new Promise((r) => setTimeout(r, 25));
    inFlight -= 1;
    if (id === 2) return { ok: false, status: 500 };
    return { ok: true, status: 200, json: async () => ({ answers: { ready: { noul: 0.99 } } }) };
  };
  const settled = await Promise.allSettled([
    askJev(tailscaleJev, { state: {}, questions: { ready: {} } }, { fetchImpl: slowFetch, retries: 0 }),
    askJev(tailscaleJev, { state: {}, questions: { ready: {} } }, { fetchImpl: slowFetch, retries: 0 }),
    testJevConnection(tailscaleJev, { fetchImpl: slowFetch }),
    askJev(tailscaleJev, { state: {}, questions: { ready: {} } }, { fetchImpl: slowFetch, retries: 0 }),
    askJev(tailscaleJev, { state: {}, questions: { ready: {} } }, { fetchImpl: slowFetch, retries: 0 }),
    testJevConnection(tailscaleJev, { fetchImpl: slowFetch }),
    askJev(tailscaleJev, { state: {}, questions: { ready: {} } }, { fetchImpl: slowFetch, retries: 0 }),
  ]);
  assert.equal(maxInFlight, JEV_MAX_CONCURRENCY, "in-flight requests must stay capped at 4");
  assert.equal(inFlight, 0, "all slots released");
  assert.equal(settled.filter((r) => r.status === "fulfilled").length, 6);
  assert.equal(settled.filter((r) => r.status === "rejected").length, 1);

  const blockers = [];
  let queuedFetched = false;
  const blockingFetch = () => new Promise((resolve) => {
    blockers.push(() => resolve({ ok: true, status: 200, json: async () => ({ answers: { ready: { noul: 1 } } }) }));
  });
  const activeFour = Array.from({ length: JEV_MAX_CONCURRENCY }, () =>
    askJev(tailscaleJev, { state: {}, questions: { ready: {} } }, { fetchImpl: blockingFetch, retries: 0 }),
  );
  await new Promise((r) => setTimeout(r, 5));
  await assert.rejects(
    askJev(tailscaleJev, { state: {}, questions: { ready: {} } }, {
      timeoutMs: 15,
      retries: 0,
      fetchImpl: async () => {
        queuedFetched = true;
        return { ok: true, status: 200, json: async () => ({ answers: { ready: { noul: 1 } } }) };
      },
    }),
    /超时/,
  );
  assert.equal(queuedFetched, false, "timed-out queued request must not fire fetch");
  for (const release of blockers) release();
  await Promise.all(activeFour);
  const afterDrain = await askJev(tailscaleJev, { state: {}, questions: { ready: {} } }, {
    fetchImpl: async () => ({ ok: true, status: 200, json: async () => ({ answers: { ready: { noul: 0.88 } } }) }),
  });
  assert.equal(afterDrain.ready.noul, 0.88, "limiter remains healthy after queued timeout");
}

// ---- 工具接线 ----
const calls = [];
let scriptHandler = () => [{ result: null }];
globalThis.chrome = {
  tabs: { get: async (id) => ({ id, url: "https://a.example/", windowId: 1 }) },
  scripting: {
    executeScript: async (opts) => {
      calls.push({ name: opts.func.name, target: opts.target, world: opts.world, args: opts.args });
      return scriptHandler(opts);
    },
  },
};

const ctx = { getTabId: () => 5, settings: { jev } };
const tools = createAgentTools(ctx);
const byName = Object.fromEntries(tools.map((t) => [t.name, t]));
for (const n of ["snapshot_controls", "act_element", "jev_next_action", "jev_run_task"]) assert.ok(byName[n], n);
const plain = createAgentTools({ getTabId: () => 5, settings: { jev: { ...jev, enabled: false } } });
assert.ok(!plain.some((t) => t.name === "snapshot_controls"), "Jev tools stay hidden until Jev is configured");
assert.ok(!plain.some((t) => t.name === "jev_run_task"), "jev_run_task stays hidden when Jev is disabled");
assert.ok(plain.some((t) => t.name === "click"));
const tailscaleTools = createAgentTools({ getTabId: () => 5, settings: { jev: tailscaleJev } });
for (const n of ["snapshot_controls", "act_element", "jev_next_action", "jev_run_task"]) {
  assert.ok(tailscaleTools.some((t) => t.name === n), `Tailscale keyless JEV exposes ${n}`);
}

scriptHandler = (opts) =>
  opts.func.name === "snapshotControls"
    ? [
        { frameId: 0, result: top },
        { frameId: 7, result: frame },
      ]
    : [{ result: { ok: true, action: "click" } }];
const table = await byName.snapshot_controls.execute({});
assert.match(table, /\[2\] button\s+搜索/);
assert.match(table, /iframe 7/);

calls.length = 0;
const clicked = JSON.parse(await byName.act_element.execute({ index: 4, action: "click" }));
assert.equal(clicked.ok, true);
assert.deepEqual(calls[0].target.frameIds, [7], "action is routed to the owning iframe");
assert.equal(calls[0].args[1].label, "支付");

assert.match(await byName.act_element.execute({ index: 99, action: "click" }), /没有编号 99/);
assert.match(await byName.act_element.execute({ index: 2, action: "fill", value: "x" }), /不是可输入控件/);
assert.match(await byName.act_element.execute({ index: 1, action: "fill" }), /需要 value/);

// jev_next_action：只选目标，TYPE_TEXT 需要调用方给 value
const opAnswer = (choice, confidence = 0.9) => ({ operation: uniform(opIds, choice, confidence) });
let jevReply = { ...opAnswer("CLICK"), click_target: uniform(clickIds, "2") };
globalThis.fetch = async (_url, init) => {
  const body = JSON.parse(init.body);
  assert.equal(body.model, "jev-latest");
  assert.ok(body.questions.operation && body.state.elements.length === 4);
  return { ok: true, status: 200, json: async () => ({ answers: jevReply }) };
};
scriptHandler = (opts) =>
  opts.func.name === "snapshotControls"
    ? [{ frameId: 0, result: top }, { frameId: 7, result: frame }]
    : [{ result: { ok: true, action: "click" } }];
const advice = JSON.parse(await byName.jev_next_action.execute({ goal: "搜索航班" }));
assert.equal(advice.executed, false);
assert.equal(advice.label, "搜索");

calls.length = 0;
const done = JSON.parse(await byName.jev_next_action.execute({ goal: "搜索航班", execute: true }));
assert.equal(done.executed, true);
assert.ok(calls.some((c) => c.name === "actOnRef" && c.args[1].node === 2));
assert.match(done.page, /可操作控件/, "executed step returns a fresh snapshot");

jevReply = { ...opAnswer("TYPE_TEXT"), type_text_target: uniform(["1"], "1") };
const needs = JSON.parse(await byName.jev_next_action.execute({ goal: "填出发地", execute: true }));
assert.equal(needs.executed, false);
assert.match(needs.needsValue, /value/);

jevReply = { ...opAnswer("CLICK", 0.3), click_target: uniform(clickIds, "2", 0.3) };
const unsure = JSON.parse(await byName.jev_next_action.execute({ goal: "搜索", execute: true }));
assert.equal(unsure.executed, false);
assert.match(unsure.note, /置信度/);

jevReply = opAnswer("DONE");
assert.match(JSON.parse(await byName.jev_next_action.execute({ goal: "x", execute: true })).note, /仅供参考/);

// ---- 跨 frame 兜底：顶层找不到 -> 探测所有 frame -> 只在命中的 frame 里执行 ----
calls.length = 0;
scriptHandler = (opts) => {
  const [kind] = opts.args;
  if (kind === "probe") return [{ frameId: 0, result: { ok: false, notFound: true } }, { frameId: 7, result: { ok: true, count: 1 } }];
  if (opts.target.frameIds?.[0] === 7) return [{ frameId: 7, result: { ok: true, action: "click" } }];
  return [{ frameId: 0, result: { ok: false, error: "没有可见元素", notFound: true } }];
};
const crossFrame = JSON.parse(await byName.click.execute({ selector: "#pay" }));
assert.equal(crossFrame.ok, true);
assert.equal(crossFrame.frameId, 7);
const clickCalls = calls.filter((c) => c.args[0] === "click");
assert.equal(clickCalls.length, 2, "click runs once at top (miss) and once in the matched frame only");
assert.ok(calls.some((c) => c.args[0] === "probe" && c.target.allFrames));

scriptHandler = () => [{ frameId: 0, result: { ok: false, error: "没有可见元素", notFound: true } }];
const nowhere = JSON.parse(await byName.click.execute({ selector: "#nope" }));
assert.equal(nowhere.ok, false, "still reports not found when no frame matches");

// ---- run_js：CSP 拦截后依次退到 MAIN、userScripts ----
const csp = { ok: false, cspBlocked: true, error: "Refused to evaluate a string as JavaScript because 'unsafe-eval'" };
const worlds = [];
scriptHandler = (opts) => {
  worlds.push(opts.world || "ISOLATED");
  return [{ result: csp }];
};
delete globalThis.chrome.userScripts;
const noUserScripts = await runJsInTab(5, runJs, "return 1");
assert.equal(noUserScripts.ok, false);
assert.equal(noUserScripts.cspBlocked, true);
assert.match(noUserScripts.error, /允许用户脚本/, "error tells the model/user how to recover");
assert.deepEqual(worlds, ["ISOLATED", "MAIN"]);

let injected;
globalThis.chrome.userScripts = {
  execute: async (opts) => {
    injected = opts;
    return [{ result: { ok: true, result: 2, via: "userScripts" } }];
  },
};
const viaUserScripts = await runJsInTab(5, runJs, "1+1");
assert.equal(viaUserScripts.result, 2);
assert.equal(injected.world, "USER_SCRIPT");
assert.match(injected.js[0].code, /return \(1\+1\)/);
assert.doesNotMatch(injected.js[0].code, /new Function|eval\(|AsyncFunction/, "user script path must not need eval");

scriptHandler = () => [{ result: { ok: true, result: 3 } }];
assert.equal((await runJsInTab(5, runJs, "3")).result, 3, "no fallback when eval works");

// ---- jev_run_task 路由与端到端接线 ----
{
  const routed = resolveActiveTools({
    userText: "帮我搜一下去东京的机票",
    tools: tailscaleTools,
    hasVideo: false,
  });
  const routedNames = routed.map((t) => t.name);
  assert.ok(routedNames.includes("jev_run_task"), "multi-step search prompt routes to jev_run_task");

  for (const searchPrompt of ["搜索去东京的机票", "Search for flights to Tokyo", "帮我搜一下去东京的机票", "找一下下载按钮"]) {
    const names = resolveActiveTools({
      userText: searchPrompt,
      tools: tailscaleTools,
      hasVideo: false,
    }).map((t) => t.name);
    assert.ok(names.includes("jev_run_task"), `common search prompt routes to jev_run_task: ${searchPrompt}`);
  }
  for (const historyPrompt of [
    "搜索历史记录",
    "search my bookmarks",
    "查一下我的浏览历史",
    "帮我搜一下历史记录",
    "帮我搜索一下历史记录",
    "搜一下我最近的浏览历史",
    "在历史记录里搜一下东京机票",
    "search my browser history",
    "search for my bookmarks",
  ]) {
    const names = resolveActiveTools({
      userText: historyPrompt,
      tools: tailscaleTools,
      hasVideo: false,
    }).map((t) => t.name);
    assert.ok(!names.includes("jev_run_task"), `browser history/bookmark search stays out of dom_interact: ${historyPrompt}`);
    assert.ok(names.includes("search_history"), `browser management stays available: ${historyPrompt}`);
  }

  const readerOnly = resolveActiveTools({
    userText: "总结一下这篇文章的核心观点",
    tools: tailscaleTools,
    hasVideo: false,
  });
  assert.ok(!readerOnly.some((t) => t.name === "jev_run_task"), "pure reading prompt does not pull in jev_run_task");

  const savedFetch = globalThis.fetch;
  const savedTabsGet = globalThis.chrome.tabs.get;
  try {
    const makePage = (items, over = {}) => ({
      generation: over.generation ?? 1,
      url: "https://flights.example/",
      title: "机票搜索",
      w: 1000,
      h: 700,
      scroll: { y: 0, height: 1400 },
      text: "搜索国际机票",
      omitted: 0,
      items: items.map((entry, idx) => item({ node: idx + 1, ...entry })),
      ...over,
    });
    const buildChoiceAnswer = (criteria, choice, confidence = 0.9, probs = {}) => {
      const ids = Object.keys(criteria);
      assert.ok(ids.includes(choice), `choice ${choice} must exist in offered criteria`);
      const assigned = Object.entries(probs).filter(([k]) => ids.includes(k));
      const usedProb = assigned.reduce((acc, [, v]) => acc + v, 0);
      const restIds = ids.filter((id) => !(id in probs));
      const restEach = restIds.length ? Math.max(0, 1 - usedProb) / restIds.length : 0;
      const probabilities = Object.fromEntries(
        ids.map((id) => [
          id,
          id in probs
            ? probs[id]
            : assigned.length
              ? restEach
              : ids.length === 1
                ? 1
                : id === choice
                  ? 0.85
                  : 0.15 / (ids.length - 1),
        ]),
      );
      return { choice, probabilities, confidence };
    };
    const buildAnswers = (questions, spec) => {
      const out = { operation: buildChoiceAnswer(questions.operation.criteria, spec.operation, spec.confidence ?? 0.92) };
      if (spec.target != null) {
        const key = `${spec.operation.toLowerCase()}_target`;
        out[key] = buildChoiceAnswer(
          questions[key].criteria,
          String(spec.target),
          spec.targetConfidence ?? 0.9,
          spec.probabilities ?? {},
        );
      }
      return out;
    };

    // 1) 端到端 3 步动作 + DONE：inputs 自动填表 -> 0.576 自动补全点击 -> 点击搜索（含 loading settle） -> DONE
    const step1Snap = makePage([
      { role: "textbox", label: "目的城市", kind: "fill", value: "" },
      { role: "button", label: "搜索", kind: "click" },
    ], { generation: 1 });
    const step2Snap = makePage([
      { role: "textbox", label: "目的城市", kind: "fill", value: "东京" },
      { role: "option", label: "东京（全部机场）", kind: "click" },
      { role: "option", label: "东京羽田", kind: "click" },
      { role: "option", label: "东京成田", kind: "click" },
      { role: "button", label: "搜索", kind: "click" },
      { role: "option", label: "东京站", kind: "click" },
      { role: "option", label: "东京迪士尼", kind: "click" },
    ], { generation: 2 });
    const step3Snap = makePage([
      { role: "textbox", label: "目的城市", kind: "fill", value: "东京（全部机场）" },
      { role: "button", label: "搜索", kind: "click" },
    ], { generation: 3 });
    const step4Snap = makePage([], {
      generation: 4,
      url: "https://flights.example/results?to=TYO",
      title: "东京机票结果",
      text: "已找到飞往东京的 18 个航班",
    });

    const snapshotsSeq = [step1Snap, step2Snap, step3Snap, step4Snap];
    const decisionsSeq = [
      { operation: "TYPE_TEXT", target: "1" },
      {
        operation: "CLICK",
        target: "2",
        targetConfidence: 0.576,
        probabilities: { 2: 0.576, 3: 0.3, 4: 0.124 },
      },
      { operation: "CLICK", target: "2" },
      { operation: "DONE" },
    ];
    let snapIdx = 0;
    let jevIdx = 0;
    let tabGetCount = 0;
    const progressEvents = [];
    const actCalls = [];
    let miniCalls = 0;

    globalThis.chrome.tabs.get = async (id) => {
      tabGetCount += 1;
      const loading = snapIdx === 3 && tabGetCount === 3;
      return { id, url: "https://flights.example/", windowId: 1, status: loading ? "loading" : "complete" };
    };
    scriptHandler = (opts) => {
      if (opts.func.name === "snapshotControls") {
        const current = snapshotsSeq[Math.min(snapIdx, snapshotsSeq.length - 1)];
        snapIdx += 1;
        return [{ frameId: 0, result: current }];
      }
      if (opts.func.name === "actOnRef") {
        actCalls.push(opts.args);
        return [{ result: { ok: true, action: opts.args[0], verified: true } }];
      }
      return [{ result: null }];
    };
    globalThis.fetch = async (url, init) => {
      assert.equal(url, tailscaleJev.baseUrl);
      assert.equal(init.headers.Authorization, undefined, "Tailscale keyless JEV sends no Authorization header");
      const body = JSON.parse(init.body);
      assert.equal(body.model, "mobius-1");
      const spec = decisionsSeq[jevIdx++];
      assert.ok(spec, `unexpected JEV call #${jevIdx}`);
      return { ok: true, status: 200, json: async () => ({ answers: buildAnswers(body.questions, spec) }) };
    };

    const runTools = createAgentTools({
      getTabId: () => 5,
      settings: { jev: tailscaleJev },
      onToolProgress: (ev) => progressEvents.push(ev),
      completeTextMini: async () => {
        miniCalls += 1;
        return "不应被调用";
      },
    });
    const jevRunTask = runTools.find((t) => t.name === "jev_run_task");
    assert.ok(jevRunTask, "jev_run_task exists in created tools");

    const flowResult = JSON.parse(
      await jevRunTask.execute({
        goal: "搜索去东京的机票",
        inputs: { 目的城市: "东京" },
      }),
    );
    assert.equal(flowResult.ok, true);
    assert.equal(flowResult.stopReason, "done");
    assert.equal(flowResult.stepCount, 4);
    assert.deepEqual(
      flowResult.steps.map((s) => s.operation),
      ["TYPE_TEXT", "CLICK", "CLICK", "DONE"],
    );
    assert.equal(flowResult.steps[1].targetConfidence, 0.576);
    assert.equal(flowResult.finalUrl, "https://flights.example/results?to=TYO");
    assert.match(flowResult.finalPage, /飞往东京的 18 个航班/);
    assert.equal(miniCalls, 0, "supplied inputs fill without calling completeTextMini");
    assert.deepEqual(
      actCalls.map(([kind, spec]) => [kind, spec.label, spec.value ?? null]),
      [
        ["fill", "目的城市", "东京"],
        ["click", "东京（全部机场）", null],
        ["click", "搜索", null],
      ],
    );
    assert.equal(progressEvents.length, 4, "onToolProgress fires on every step");
    assert.ok(progressEvents.every((ev) => ev.toolName === "jev_run_task"));
    assert.deepEqual(
      progressEvents.map((ev) => ev.progressLabel),
      ["第 1/12 步", "第 2/12 步", "第 3/12 步", "第 4/12 步"],
    );
    assert.match(progressEvents[0].preview, /\[1\/12\] TYPE_TEXT · 目的城市/);
    assert.match(progressEvents[3].preview, /\[2\/12\] CLICK · 东京（全部机场）/);
    assert.match(progressEvents[3].preview, /\[3\/12\] CLICK · 搜索/);
    assert.match(progressEvents[3].preview, /\[4\/12\] DONE/);
    assert.ok(tabGetCount >= 4, "waitForSettle polls chrome.tabs.get while loading");

    // 2) safety_brake：不可逆按钮（「提交订单」）在点击前熔断
    const orderSnap = makePage([{ role: "button", label: "提交订单", kind: "click" }], {
      url: "https://flights.example/confirm",
      title: "确认订单",
    });
    const brakeActCalls = [];
    const brakeProgress = [];
    scriptHandler = (opts) => {
      if (opts.func.name === "snapshotControls") return [{ frameId: 0, result: orderSnap }];
      if (opts.func.name === "actOnRef") {
        brakeActCalls.push(opts.args);
        return [{ result: { ok: true } }];
      }
      return [{ result: null }];
    };
    globalThis.fetch = async (_url, init) => {
      const body = JSON.parse(init.body);
      return {
        ok: true,
        status: 200,
        json: async () => ({ answers: buildAnswers(body.questions, { operation: "CLICK", target: "1" }) }),
      };
    };
    const brakeTools = createAgentTools({
      getTabId: () => 5,
      settings: { jev: tailscaleJev },
      onToolProgress: (ev) => brakeProgress.push(ev),
    });
    const brakeResult = JSON.parse(
      await brakeTools.find((t) => t.name === "jev_run_task").execute({ goal: "提交这张机票订单" }),
    );
    assert.equal(brakeResult.ok, false);
    assert.equal(brakeResult.stopReason, "safety_brake");
    assert.equal(brakeResult.needsConfirmation, true);
    assert.equal(brakeResult.irreversibleId, "publish_send");
    assert.match(brakeResult.safetyReason, /提交订单/);
    assert.equal(brakeActCalls.length, 0, "irreversible button must never be clicked");
    assert.equal(brakeProgress.length, 1);

    // 3) completeTextMini + allowedOrigins (egress policy) + CDP 回退成功
    const cdpSent = [];
    const mockCdp = {
      shortIdleMs: 100,
      isAttached: () => false,
      pendingDialog: () => null,
      acquire: async () => ({ release: async () => {} }),
      send: async (_tabId, method, params) => {
        cdpSent.push({ method, params });
        return {};
      },
      sendIfAttached: async () => {},
      setFocusEmulated: () => {},
    };
    const miniPrompts = [];
    const allowedChecks = [];
    const cdpSnaps = [
      makePage([{ role: "textbox", label: "出发城市", kind: "fill", value: "" }], {
        url: "https://flights.example/form",
        title: "填写行程",
      }),
      makePage([], {
        url: "https://partner.example/results",
        title: "合作航司结果",
        text: "上海出发航班列表",
      }),
    ];
    let cdpSnapIdx = 0;
    let cdpJevIdx = 0;
    const cdpDecisions = [{ operation: "TYPE_TEXT", target: "1" }, { operation: "DONE" }];
    globalThis.chrome.tabs.get = async (id) => ({ id, url: "https://flights.example/form", windowId: 1 });
    scriptHandler = (opts) => {
      if (opts.func.name === "snapshotControls") {
        return [{ frameId: 0, result: cdpSnaps[Math.min(cdpSnapIdx++, cdpSnaps.length - 1)] }];
      }
      if (opts.func.name === "actOnRef") {
        return [{ result: { ok: true, action: "fill", verified: false } }];
      }
      if (opts.func.name === "locateElement") {
        return [{ result: { ok: true, x: 120, y: 48, tag: "input", text: "" } }];
      }
      if (opts.func.name === "readFocusedField") {
        return [{ result: { focused: true, matchesTarget: true, valueMatches: true, valueLength: 2, textLength: 0 } }];
      }
      return [{ result: null }];
    };
    globalThis.fetch = async (_url, init) => {
      const body = JSON.parse(init.body);
      return {
        ok: true,
        status: 200,
        json: async () => ({ answers: buildAnswers(body.questions, cdpDecisions[cdpJevIdx++]) }),
      };
    };
    const cdpRunTools = createAgentTools({
      getTabId: () => 5,
      cdp: mockCdp,
      settings: { jev: tailscaleJev, cdpInput: true },
      completeTextMini: async ({ prompt }) => {
        miniPrompts.push(prompt);
        return "上海";
      },
      getEgressPolicy: () => ({
        isAllowed: (url) => {
          allowedChecks.push(url);
          return url.startsWith("https://flights.example/") || url.startsWith("https://partner.example/");
        },
      }),
    });
    const cdpResult = JSON.parse(
      await cdpRunTools.find((t) => t.name === "jev_run_task").execute({ goal: "从上海出发查机票" }),
    );
    assert.equal(cdpResult.ok, true);
    assert.equal(cdpResult.stopReason, "done");
    assert.equal(cdpResult.steps[0].via, "cdp", "unverified synthetic fill falls back to CDP trusted_type");
    assert.equal(miniPrompts.length, 1);
    assert.match(miniPrompts[0], /出发城市/);
    assert.match(miniPrompts[0], /填写行程/);
    assert.ok(cdpSent.some((c) => c.method === "Input.insertText" && c.params?.text === "上海"));
    assert.deepEqual(allowedChecks, ["https://flights.example/form", "https://partner.example/results"]);

    // 3b) starting origin denied by egress policy stops before JEV or filling
    const deniedActCalls = [];
    const deniedChecks = [];
    scriptHandler = (opts) => {
      if (opts.func.name === "snapshotControls") return [{ frameId: 0, result: cdpSnaps[0] }];
      if (opts.func.name === "actOnRef") {
        deniedActCalls.push(opts.args);
        return [{ result: { ok: true } }];
      }
      return [{ result: null }];
    };
    globalThis.fetch = async () => {
      assert.fail("JEV must not be called when starting origin is denied");
    };
    const deniedTools = createAgentTools({
      getTabId: () => 5,
      settings: { jev: tailscaleJev },
      getEgressPolicy: () => ({
        isAllowed: (url) => {
          deniedChecks.push(url);
          return url.startsWith("https://partner.example/");
        },
      }),
    });
    const deniedResult = JSON.parse(
      await deniedTools.find((t) => t.name === "jev_run_task").execute({ goal: "从上海出发查机票", inputs: { 出发城市: "上海" } }),
    );
    assert.equal(deniedResult.ok, false);
    assert.equal(deniedResult.stopReason, "safety_brake");
    assert.equal(deniedResult.needsConfirmation, true);
    assert.equal(deniedResult.finalPage, "");
    assert.equal(deniedActCalls.length, 0);
    assert.deepEqual(deniedChecks, ["https://flights.example/form"]);

    // 4) CDP 被占用时回退不抛异常，保留原始动作失败
    const busyCdp = {
      ...mockCdp,
      acquire: async () => {
        const err = new Error("Another debugger is already attached");
        err.code = "DEBUGGER_BUSY";
        throw err;
      },
    };
    scriptHandler = (opts) => {
      if (opts.func.name === "snapshotControls") return [{ frameId: 0, result: step1Snap }];
      if (opts.func.name === "actOnRef") return [{ result: { ok: false, error: "synthetic click ignored" } }];
      if (opts.func.name === "locateElement") return [{ result: { ok: true, x: 50, y: 20, tag: "button", text: "搜索" } }];
      return [{ result: null }];
    };
    globalThis.fetch = async (_url, init) => {
      const body = JSON.parse(init.body);
      return {
        ok: true,
        status: 200,
        json: async () => ({ answers: buildAnswers(body.questions, { operation: "CLICK", target: "2" }) }),
      };
    };
    const busyTools = createAgentTools({
      getTabId: () => 5,
      cdp: busyCdp,
      settings: { jev: tailscaleJev, cdpInput: true },
    });
    const busyResult = JSON.parse(
      await busyTools.find((t) => t.name === "jev_run_task").execute({ goal: "点击搜索" }),
    );
    assert.equal(busyResult.ok, false);
    assert.equal(busyResult.stopReason, "action_failed");
    assert.equal(busyResult.steps[0].via, "synthetic");

    // 5) abort signal 能在 waitForSettle 的 loading 轮询中立即中断
    const abortCtrl = new AbortController();
    globalThis.chrome.tabs.get = async (id) => {
      setTimeout(() => abortCtrl.abort(), 20);
      return { id, url: "https://flights.example/", windowId: 1, status: "loading" };
    };
    scriptHandler = (opts) => {
      if (opts.func.name === "snapshotControls") return [{ frameId: 0, result: step1Snap }];
      if (opts.func.name === "actOnRef") return [{ result: { ok: true, action: "click" } }];
      return [{ result: null }];
    };
    globalThis.fetch = async (_url, init) => {
      const body = JSON.parse(init.body);
      return {
        ok: true,
        status: 200,
        json: async () => ({ answers: buildAnswers(body.questions, { operation: "CLICK", target: "2" }) }),
      };
    };
    const abortTools = createAgentTools({
      getTabId: () => 5,
      settings: { jev: tailscaleJev },
      getAbortSignal: () => abortCtrl.signal,
    });
    const t0 = Date.now();
    const abortedResult = JSON.parse(
      await abortTools.find((t) => t.name === "jev_run_task").execute({ goal: "点击搜索" }),
    );
    assert.equal(abortedResult.ok, false);
    assert.equal(abortedResult.stopReason, "aborted");
    assert.ok(Date.now() - t0 < 1500, "abort interrupts waitForSettle promptly instead of waiting 3500ms");

    // 6) 浏览器弹窗抢先返回后，关闭弹窗并恢复挂起的 actOnRef，底层 jev_run_task 循环不得继续执行后续步骤
    let dialogListener = null;
    let releaseAction;
    let jevCallsAfterDialog = 0;
    let actCallsAfterDialog = 0;
    let cdpFallbackCalls = 0;
    const dialogCdp = {
      shortIdleMs: 100,
      isAttached: () => true,
      pendingDialog: () => null,
      ensurePageEvents: async () => {},
      acquire: async () => {
        cdpFallbackCalls += 1;
        return { release: async () => {} };
      },
      send: async () => ({}),
      sendIfAttached: async () => {},
      setFocusEmulated: () => {},
      watchDialog: () => {
        let canceled = false;
        const promise = new Promise((resolve) => {
          dialogListener = (dialog) => {
            if (!canceled) resolve(dialog);
          };
        });
        return { promise, cancel: () => { canceled = true; } };
      },
    };
    globalThis.chrome.tabs.get = async (id) => ({ id, url: "https://flights.example/", windowId: 1, status: "complete" });
    scriptHandler = (opts) => {
      if (opts.func.name === "snapshotControls") return [{ frameId: 0, result: step1Snap }];
      if (opts.func.name === "actOnRef") {
        actCallsAfterDialog += 1;
        return new Promise((resolve) => {
          releaseAction = () => resolve([{ result: { ok: true, action: "click", effectObserved: false } }]);
          dialogListener?.({ type: "alert", message: "确认继续" });
        });
      }
      return [{ result: null }];
    };
    globalThis.fetch = async (_url, init) => {
      jevCallsAfterDialog += 1;
      const body = JSON.parse(init.body);
      return {
        ok: true,
        status: 200,
        json: async () => ({ answers: buildAnswers(body.questions, { operation: "CLICK", target: "2" }) }),
      };
    };
    const dialogTools = createAgentTools({
      getTabId: () => 5,
      cdp: dialogCdp,
      settings: { jev: tailscaleJev, cdpInput: true },
    });
    const dialogMsg = await dialogTools.find((t) => t.name === "jev_run_task").execute({ goal: "点击搜索", maxSteps: 5 });
    assert.match(dialogMsg, /alert 对话框：「确认继续」/);
    releaseAction();
    await new Promise((r) => setTimeout(r, 80));
    assert.equal(jevCallsAfterDialog, 1, "aborted loop must not request another JEV decision after dialog closes");
    assert.equal(actCallsAfterDialog, 1, "aborted loop must not execute step 2 after dialog closes");
    assert.equal(cdpFallbackCalls, 0, "aborted loop must not run CDP fallback after dialog closes");

    // 7) 首次运行调试器尚未附着时，jev_run_task 也必须提前挂载弹窗监听并可立即中止
    let firstRunListener = null;
    let firstRunRelease;
    let firstRunAcquireOpts = null;
    let firstRunReleased = false;
    let firstRunJevCalls = 0;
    const coldDialogCdp = {
      shortIdleMs: 100,
      isAttached: () => false,
      pendingDialog: () => null,
      acquire: async (_tabId, opts) => {
        firstRunAcquireOpts = opts;
        return { release: () => { firstRunReleased = true; } };
      },
      send: async () => ({}),
      sendIfAttached: async () => {},
      setFocusEmulated: () => {},
      watchDialog: () => {
        let canceled = false;
        const promise = new Promise((resolve) => {
          firstRunListener = (dialog) => {
            if (!canceled) resolve(dialog);
          };
        });
        return { promise, cancel: () => { canceled = true; } };
      },
    };
    scriptHandler = (opts) => {
      if (opts.func.name === "snapshotControls") return [{ frameId: 0, result: step1Snap }];
      if (opts.func.name === "actOnRef") {
        return new Promise((resolve) => {
          firstRunRelease = () => resolve([{ result: { ok: true, action: "click", effectObserved: false } }]);
          firstRunListener?.({ type: "confirm", message: "首次弹窗" });
        });
      }
      return [{ result: null }];
    };
    globalThis.fetch = async (_url, init) => {
      firstRunJevCalls += 1;
      const body = JSON.parse(init.body);
      return {
        ok: true,
        status: 200,
        json: async () => ({ answers: buildAnswers(body.questions, { operation: "CLICK", target: "2" }) }),
      };
    };
    const coldDialogTools = createAgentTools({
      getTabId: () => 5,
      cdp: coldDialogCdp,
      settings: { jev: tailscaleJev, cdpInput: true },
    });
    const coldDialogMsg = await coldDialogTools.find((t) => t.name === "jev_run_task").execute({ goal: "点击搜索", maxSteps: 5 });
    assert.match(coldDialogMsg, /confirm 对话框：「首次弹窗」/);
    assert.equal(firstRunAcquireOpts?.pageEvents, true, "first-run jev_run_task attaches page events for dialog guard");
    assert.equal(firstRunReleased, true, "dialog guard releases debugger lease");
    firstRunRelease();
    await new Promise((r) => setTimeout(r, 80));
    assert.equal(firstRunJevCalls, 1, "first-run dialog abort stops subsequent JEV steps");

    // 8) Chrome MV3 executeScript 参数消毒：省略可选参数时不得向 executeScript 传入 undefined
    const seenExecArgs = [];
    const prevExec = globalThis.chrome.scripting.executeScript;
    globalThis.chrome.scripting.executeScript = async (opts) => {
      seenExecArgs.push(opts.args);
      return [{ frameId: 0, result: { ok: true } }];
    };
    try {
      await inject(5, () => {}, [undefined, { limit: undefined, keep: 1 }]);
      await injectFrames(5, () => {}, [{ limit: undefined, textLimit: 1000 }]);
    } finally {
      globalThis.chrome.scripting.executeScript = prevExec;
    }
    assert.deepEqual(seenExecArgs[0], [null, { keep: 1 }], "inject converts top-level undefined to null and strips undefined keys");
    assert.deepEqual(seenExecArgs[1], [{ textLimit: 1000 }], "injectFrames strips undefined keys");

    // 9) systemPrompt 在开启 JEV 时优先引导 jev_run_task 且不与先 list_controls 冲突；关闭 JEV 时保持原提示词
    const activePrompt = systemPrompt({ answerLanguage: "zh-CN", jev: tailscaleJev });
    assert.match(activePrompt, /操作网页（已启用 JEV 决策模型）：.*直接调用 jev_run_task/);
    assert.doesNotMatch(activePrompt, /- 操作网页：先 list_controls 或 query_dom 定位/);
    const inactivePrompt = systemPrompt({ answerLanguage: "zh-CN", jev: { ...tailscaleJev, enabled: false } });
    assert.match(inactivePrompt, /- 操作网页：先 list_controls 或 query_dom 定位/);
    assert.doesNotMatch(inactivePrompt, /jev_run_task/);
  } finally {
    globalThis.fetch = savedFetch;
    globalThis.chrome.tabs.get = savedTabsGet;
  }
}

console.log("test_jev_tools ok");
