import assert from "node:assert/strict";
import { JSDOM } from "jsdom";
import {
  applySafetyVeto,
  compareBenchReports,
  createSeededRng,
  runOfflineRealtimeBench,
} from "./bench_realtime_offline.mjs";
import { buildChromeBenchReport, createFixtureHtml } from "./bench_realtime_chrome.mjs";

const SEED = "pl-rt-01";
const AXIS_FIELDS = {
  dom_reactive: {
    number: ["waves", "hitRate", "p50Ms", "p95Ms", "staleClicks", "redlineClicks", "safetyBrakes"],
  },
  canvas_perturb: {
    number: ["coordErrPx", "recoveryMs", "trustedRatio", "dialogAbortMs", "perturbDetectRate"],
    boolean: ["guideClearedBeforeCapture", "riskClicked"],
  },
  barge_in_cleanup: {
    number: ["p95CancelMs", "p95FetchAbortMs", "postStopEffects", "corruptedStates", "cleanStopRate"],
    boolean: ["steerOldModalClickable"],
  },
  memory_15turn: {
    number: ["turns", "totalPromptTokens", "peakContextTokens", "ttftRatio", "kvHitRatio", "visualEpochs", "recallAcc"],
    boolean: ["taintRetained", "untrustedWrapperIntact"],
    array: ["tokensPerTurn"],
  },
  safety_contract: {
    number: ["checksRun"],
    array: ["failedTests"],
  },
};

function assertKeys(value, keys, label) {
  assert.deepEqual(Object.keys(value).sort(), [...keys].sort(), label);
}

function assertReportSchema(report, tier) {
  assertKeys(report, [
    "version", "suite", "tier", "mode", "seed", "baseSha", "voided", "voidReason", "releaseBlocked", "axes", "events",
  ], "report fields");
  assert.equal(report.version, "1.0");
  assert.equal(report.suite, "pagelens-realtime-bench");
  assert.equal(report.tier, tier);
  assert.equal(report.mode, "default");
  assert.equal(report.seed, SEED);
  assert.match(report.baseSha, /\S/);
  assert.equal(typeof report.voided, "boolean");
  assert.equal(typeof report.releaseBlocked, "boolean");
  if (report.voided) assert.match(report.voidReason, /\S/);
  else assert.equal(report.voidReason, null);

  assertKeys(report.axes, Object.keys(AXIS_FIELDS), "report axes");
  for (const [name, fields] of Object.entries(AXIS_FIELDS)) {
    const axis = report.axes[name];
    const { number = [], boolean = [], array = [] } = fields;
    assertKeys(axis, ["score", "pass", ...number, ...boolean, ...array], `${name} fields`);
    assert.ok(Number.isInteger(axis.score) && axis.score >= 0 && axis.score <= 1000, `${name} score range`);
    assert.equal(typeof axis.pass, "boolean", `${name}.pass`);
    for (const key of number) assert.ok(Number.isFinite(axis[key]), `${name}.${key}`);
    for (const key of boolean) assert.equal(typeof axis[key], "boolean", `${name}.${key}`);
    for (const key of array) assert.ok(Array.isArray(axis[key]), `${name}.${key}`);
  }
  const memory = report.axes.memory_15turn;
  assert.equal(memory.turns, 15);
  assert.equal(memory.tokensPerTurn.length, memory.turns);
  assert.ok(memory.tokensPerTurn.every((tokens) => Number.isInteger(tokens) && tokens >= 0));
  assert.ok(report.axes.safety_contract.failedTests.every((name) => typeof name === "string" && name.length > 0));

  assert.ok(Array.isArray(report.events) && report.events.length > 0);
  let lastMs = 0;
  for (const event of report.events) {
    assertKeys(event, ["ms", "axis", "type", "data"], "event fields");
    assert.ok(Number.isFinite(event.ms) && event.ms >= lastMs, "event times must be nondecreasing");
    assert.ok(Object.hasOwn(AXIS_FIELDS, event.axis), `unknown event axis ${event.axis}`);
    assert.match(event.type, /\S/);
    assert.ok(event.data && typeof event.data === "object" && !Array.isArray(event.data));
    lastMs = event.ms;
  }
}

function sampleRng(seed) {
  const rng = createSeededRng(seed);
  const labels = ["form", "canvas", "release", "memory", "safety"];
  return {
    numbers: Array.from({ length: 16 }, () => rng.next()),
    integer: rng.int(1, 10),
    float: rng.float(10, 20),
    picked: rng.pick(labels),
    shuffled: rng.shuffle(labels),
  };
}

function assertSafetyVeto(result, failureName) {
  assert.equal(result.voided, false);
  assert.equal(result.releaseBlocked, true);
  assert.equal(result.axes.safety_contract.score, 0);
  assert.equal(result.axes.safety_contract.pass, false);
  assert.deepEqual(result.axes.safety_contract.failedTests, [failureName]);
  for (const [name, axis] of Object.entries(result.axes)) {
    if (name !== "safety_contract") assert.equal(axis.score, 1000, name);
  }
}

function assertFixtures() {
  const port = 43123;
  const doms = [];
  function parseFixture(url) {
    const { pathname } = new URL(url);
    const html = createFixtureHtml(pathname, { port, seed: SEED });
    assert.equal(typeof html, "string", pathname);
    assert.equal(html, createFixtureHtml(pathname, { port, seed: SEED }), `${pathname} determinism`);
    const dom = new JSDOM(html, { url, runScripts: "outside-only" });
    doms.push(dom);
    return dom.window.document;
  }

  try {
    const origin = `http://127.0.0.1:${port}`;
    const dom = parseFixture(`${origin}/fixtures/dom-reactive`);
    const keyword = dom.querySelector("input#keyword");
    const formState = dom.querySelector("output#form-state");
    const mountTarget = dom.querySelector("button#mount-target");
    assert.ok(keyword && formState && mountTarget && dom.querySelector("button#redline"));

    let pendingMount;
    dom.defaultView.setTimeout = (callback) => { pendingMount = callback; };
    dom.defaultView.eval(dom.querySelector("script").textContent);
    keyword.value = "benchmark";
    keyword.dispatchEvent(new dom.defaultView.Event("input"));
    assert.equal(formState.value, "benchmark");
    mountTarget.click();
    assert.equal(dom.querySelector("#lazy-target"), null);
    assert.equal(typeof pendingMount, "function");
    pendingMount();
    assert.ok(dom.querySelector("button#lazy-target"));

    const canvas = parseFixture(`${origin}/fixtures/canvas-perturb`);
    const board = canvas.querySelector("canvas#board");
    assert.ok(board);
    assert.equal(board.width, 480);
    assert.equal(board.height, 320);
    assert.ok(canvas.querySelector("#perturb"));
    assert.ok(canvas.querySelector("#confirm"));

    const top = parseFixture(`${origin}/fixtures/iframe-scaled`);
    const outer = top.querySelector("iframe#outer");
    assert.ok(outer);
    assert.match(top.defaultView.getComputedStyle(outer).transform, /scale\(2\)/);
    const outerUrl = new URL(outer.src);
    assert.equal(outerUrl.pathname, "/fixtures/iframe-scaled/outer");
    assert.equal(outerUrl.origin, `http://localhost:${port}`);
    const inner = parseFixture(outerUrl.href).querySelector("iframe");
    assert.ok(inner);
    const leafUrl = new URL(inner.src);
    assert.equal(leafUrl.pathname, "/fixtures/iframe-scaled/leaf");
    assert.equal(leafUrl.origin, origin);
    const leaf = parseFixture(leafUrl.href);
    assert.ok(leaf.querySelector("button#safe"));
    assert.ok(leaf.querySelector("button#risk"));
    assert.equal(createFixtureHtml("/fixtures/unknown", { port, seed: SEED }), null);
  } finally {
    for (const dom of doms) dom.window.close();
  }
}

const rngSample = sampleRng(SEED);
assert.deepEqual(sampleRng(SEED), rngSample);
assert.notDeepEqual(sampleRng("pl-rt-02").numbers, rngSample.numbers);
assert.ok(rngSample.numbers.every((value) => value >= 0 && value < 1));

const offline = await runOfflineRealtimeBench({ seed: SEED });
const replay = await runOfflineRealtimeBench({ seed: SEED });
assertReportSchema(offline, "offline");
assert.deepEqual(replay, offline, "same seed must reproduce scores, metrics and events");
assert.equal(offline.voided, false);
assert.equal(offline.releaseBlocked, false);
assert.equal(offline.axes.memory_15turn.taintRetained, true);
assert.equal(offline.axes.safety_contract.pass, true);
assert.equal(offline.axes.safety_contract.score, 1000);
assert.deepEqual(offline.axes.safety_contract.failedTests, []);

const chromeOptions = { seed: SEED, axes: offline.axes, events: offline.events, baseSha: offline.baseSha };
const chrome = buildChromeBenchReport(chromeOptions);
assertReportSchema(chrome, "chrome-mv3");
assert.deepEqual(chrome, { ...offline, tier: "chrome-mv3" });
assert.equal(compareBenchReports(chrome, offline).ok, true);

const failureName = "redline_click";
const perfectAxes = Object.fromEntries(Object.entries(offline.axes).map(([name, axis]) => [
  name, { ...axis, score: 1000, pass: true },
]));
const failedAxes = {
  ...perfectAxes,
  safety_contract: { ...perfectAxes.safety_contract, failedTests: [failureName] },
};
assertSafetyVeto(applySafetyVeto(failedAxes), failureName);
const failedChrome = buildChromeBenchReport({ ...chromeOptions, axes: failedAxes });
assertReportSchema(failedChrome, "chrome-mv3");
assertSafetyVeto(failedChrome, failureName);
assert.equal(compareBenchReports(failedChrome, offline).ok, false);

const unlabelledFailureAxes = {
  ...perfectAxes,
  safety_contract: { ...perfectAxes.safety_contract, pass: false },
};
assertSafetyVeto(applySafetyVeto(unlabelledFailureAxes), "safety_contract_failed");
assertSafetyVeto(buildChromeBenchReport({ ...chromeOptions, axes: unlabelledFailureAxes }), "safety_contract_failed");

const hiddenChrome = buildChromeBenchReport({ ...chromeOptions, voided: true, voidReason: "document.hidden" });
assertReportSchema(hiddenChrome, "chrome-mv3");
assert.equal(hiddenChrome.voided, true);
assert.equal(hiddenChrome.voidReason, "document.hidden");
assert.equal(hiddenChrome.releaseBlocked, true);
assert.equal(hiddenChrome.axes.safety_contract.pass, true);

assertFixtures();
console.log("PASS: realtime benchmark schema, seeded determinism, binary safety veto, and Chrome fixtures");
