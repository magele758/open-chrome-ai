import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { JEV_MAX_CONCURRENCY, askJev } from "../lib/jev.js";
import { runJevFastLoop } from "../lib/agent/jev-runner.js";
import { mergeFrameSnapshots } from "../lib/jev-actions.js";
import { createCdp } from "../lib/cdp.js";
import { keyEvents, releaseKeyEvent } from "../lib/cdp-input.js";
import { createCdpTools } from "../lib/agent/cdp-tools.js";

const JEV_TEST_CONFIG = {
  baseUrl: "https://jev.example/v1",
  model: "test-model",
  apiKey: "test-key",
};

const JEV_RFC6598_CONFIG = {
  baseUrl: "http://100.64.0.1:8080/v1",
};

const JEV_PAYLOAD = {
  state: { page: { url: "https://app.example/", title: "App" } },
  questions: { operation: { type: "select", criteria: { DONE: "done" } } },
};

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function makeOkJevResponse(answers = { operation: { choice: "DONE", confidence: 0.95 } }) {
  return {
    ok: true,
    status: 200,
    async json() {
      return { answers };
    },
  };
}

function assertJevAbortError(err) {
  assert.ok(err instanceof Error, "rejection should be an Error");
  assert.equal(err.name, "AbortError");
  assert.equal(err.code, "ABORT_ERR");
  assert.equal(err.message, "JEV 请求已中止。");
}

function assertCleanKeyUp(ev, expected) {
  assert.equal(ev.type, "keyUp");
  assert.equal(ev.modifiers, expected.modifiers ?? 0);
  assert.equal(ev.key, expected.key);
  assert.equal(ev.code, expected.code);
  assert.equal(ev.windowsVirtualKeyCode, expected.windowsVirtualKeyCode);
  assert.equal(ev.nativeVirtualKeyCode, expected.nativeVirtualKeyCode);
  assert.equal("text" in ev, false, "keyUp must not have text property");
  assert.equal("unmodifiedText" in ev, false, "keyUp must not have unmodifiedText property");
  assert.equal("commands" in ev, false, "keyUp must not have commands property");
}

// ============================================================================
// 1. askJev AbortSignal (extension/lib/jev.js)
// ============================================================================
describe("askJev AbortSignal", () => {
  test("already-aborted signal rejects immediately with AbortError and 0 fetch calls (including unconfigured and RFC 6598 configs)", async () => {
    for (const [label, config] of [
      ["unconfigured empty", { baseUrl: "" }],
      ["unconfigured missing key", { baseUrl: "https://jev.example/v1", model: "", apiKey: "" }],
      ["RFC 6598 keyless", JEV_RFC6598_CONFIG],
      ["standard configured", JEV_TEST_CONFIG],
    ]) {
      const controller = new AbortController();
      controller.abort();
      let fetchCalls = 0;
      await assert.rejects(
        () => askJev(config, JEV_PAYLOAD, {
          signal: controller.signal,
          fetchImpl: async () => {
            fetchCalls += 1;
            return makeOkJevResponse();
          },
        }),
        (err) => {
          assertJevAbortError(err);
          return true;
        },
        label,
      );
      assert.equal(fetchCalls, 0, `${label}: fetchImpl must not be called`);
    }
  });

  test("abort during runJevSlot concurrency queue wait rejects promptly, never calls fetchImpl, and leaks no slots", async () => {
    assert.equal(JEV_MAX_CONCURRENCY, 4);

    const gates = Array.from({ length: JEV_MAX_CONCURRENCY }, () => ({
      entered: deferred(),
      release: deferred(),
    }));

    const activePromises = gates.map((gate) =>
      askJev(JEV_TEST_CONFIG, JEV_PAYLOAD, {
        timeoutMs: 5000,
        retries: 0,
        fetchImpl: async () => {
          gate.entered.resolve();
          await gate.release.promise;
          return makeOkJevResponse();
        },
      }),
    );

    // Wait until all 4 concurrency slots are actively inside fetchImpl.
    await Promise.all(gates.map((g) => g.entered.promise));

    const queuedController = new AbortController();
    let fifthFetchCalls = 0;
    const queuedPromise = askJev(JEV_TEST_CONFIG, JEV_PAYLOAD, {
      timeoutMs: 5000,
      retries: 0,
      signal: queuedController.signal,
      fetchImpl: async () => {
        fifthFetchCalls += 1;
        return makeOkJevResponse();
      },
    });

    // Yield so the 5th request enters runJevSlot's internal queue.
    await new Promise(setImmediate);
    const t0 = Date.now();
    queuedController.abort();

    await assert.rejects(
      () => queuedPromise,
      (err) => {
        assertJevAbortError(err);
        return true;
      },
    );
    assert.ok(Date.now() - t0 < 200, "queued abort should settle promptly");
    assert.equal(fifthFetchCalls, 0, "aborted queued request must never invoke fetchImpl");

    // Release all 4 active requests and confirm they complete cleanly.
    for (const gate of gates) gate.release.resolve();
    const results = await Promise.all(activePromises);
    assert.equal(results.length, JEV_MAX_CONCURRENCY);

    // Verify zero slot leaks: all 4 slots can be filled concurrently again and succeed.
    const followUpGates = Array.from({ length: JEV_MAX_CONCURRENCY }, () => ({
      entered: deferred(),
      release: deferred(),
    }));
    const followUp = followUpGates.map((gate, idx) =>
      askJev(JEV_RFC6598_CONFIG, JEV_PAYLOAD, {
        timeoutMs: 5000,
        retries: 0,
        fetchImpl: async () => {
          gate.entered.resolve();
          await gate.release.promise;
          return makeOkJevResponse({ slot: { choice: String(idx) } });
        },
      }),
    );
    await Promise.all(followUpGates.map((g) => g.entered.promise));
    for (const gate of followUpGates) gate.release.resolve();
    const followUpAnswers = await Promise.all(followUp);
    assert.deepEqual(
      followUpAnswers.map((a) => a.slot.choice),
      ["0", "1", "2", "3"],
      "all 4 concurrency slots must be reusable after queued abort",
    );
  });

  test("abort during active fetchImpl aborts passed signal immediately and rejects with AbortError", async () => {
    const controller = new AbortController();
    const fetchStarted = deferred();
    let passedSignal = null;
    let passedSignalAbortEvents = 0;

    const promise = askJev(JEV_TEST_CONFIG, JEV_PAYLOAD, {
      timeoutMs: 5000,
      retries: 2,
      signal: controller.signal,
      fetchImpl: (_url, init) => {
        passedSignal = init.signal;
        fetchStarted.resolve();
        return new Promise((_resolve, reject) => {
          init.signal.addEventListener("abort", () => {
            passedSignalAbortEvents += 1;
            reject(init.signal.reason || Object.assign(new Error("aborted"), { name: "AbortError" }));
          }, { once: true });
        });
      },
    });

    await fetchStarted.promise;
    assert.ok(passedSignal, "fetchImpl must receive an AbortSignal");
    assert.equal(passedSignal.aborted, false);

    controller.abort();
    assert.equal(passedSignal.aborted, true, "caller abort must propagate immediately to fetchImpl signal");
    assert.equal(passedSignalAbortEvents, 1);

    await assert.rejects(
      () => promise,
      (err) => {
        assertJevAbortError(err);
        return true;
      },
    );
  });

  test("abort during retry backoff timer cancels promptly (< 400ms) and never starts attempt 2", async () => {
    for (const retryStatus of [503, 429]) {
      const controller = new AbortController();
      let attempts = 0;
      const attempt1Returned = deferred();

      const t0 = Date.now();
      const promise = askJev(JEV_TEST_CONFIG, JEV_PAYLOAD, {
        timeoutMs: 5000,
        retries: 2,
        signal: controller.signal,
        fetchImpl: async () => {
          attempts += 1;
          queueMicrotask(() => attempt1Returned.resolve());
          return {
            ok: false,
            status: retryStatus,
            async json() { return {}; },
          };
        },
      });

      await attempt1Returned.promise;
      // Give askJev a brief tick to enter sleepWithAbort(400, signal) before aborting.
      await new Promise((resolve) => setTimeout(resolve, 15));
      controller.abort();

      await assert.rejects(
        () => promise,
        (err) => {
          assertJevAbortError(err);
          return true;
        },
        `HTTP ${retryStatus} retry backoff abort`,
      );
      const elapsed = Date.now() - t0;
      assert.equal(attempts, 1, `HTTP ${retryStatus}: attempt 2 must never start`);
      assert.ok(elapsed < 300, `HTTP ${retryStatus}: expected abort well under 400ms, got ${elapsed}ms`);
    }
  });

  test("timeout with non-aborted caller signal rejects with plain Error('JEV 请求超时。'), not AbortError", async () => {
    const controller = new AbortController();
    let fetchSignal = null;

    await assert.rejects(
      () => askJev(JEV_TEST_CONFIG, JEV_PAYLOAD, {
        timeoutMs: 25,
        retries: 0,
        signal: controller.signal,
        fetchImpl: (_url, init) => {
          fetchSignal = init.signal;
          return new Promise((_resolve, reject) => {
            init.signal.addEventListener("abort", () => {
              reject(init.signal.reason || new Error("aborted"));
            }, { once: true });
          });
        },
      }),
      (err) => {
        assert.ok(err instanceof Error);
        assert.equal(err.message, "JEV 请求超时。");
        assert.notEqual(err.name, "AbortError");
        assert.notEqual(err.code, "ABORT_ERR");
        return true;
      },
    );
    assert.equal(controller.signal.aborted, false, "caller signal must remain non-aborted on timeout");
    assert.equal(fetchSignal?.aborted, true, "internal fetch signal must abort on timeout");
  });
});

// ============================================================================
// 2. runJevFastLoop signal passthrough & structured return (jev-runner.js)
// ============================================================================
describe("runJevFastLoop signal passthrough and structured return", () => {
  const button = (label, over = {}) => ({ role: "button", label, kind: "click", ...over });
  const field = (label, over = {}) => ({ role: "textbox", label, kind: "fill", value: "", ...over });
  const makeSnap = (items, over = {}) => mergeFrameSnapshots([{
    frameId: 0,
    result: {
      url: "https://travel.example/",
      title: "Travel",
      h: 700,
      scroll: { y: 0, height: 1400 },
      text: "Find flights",
      items: items.map((item, i) => ({ node: i + 1, ...item })),
      ...over,
    },
  }]);

  const searchPage = makeSnap([button("Search")]);
  const formPage = makeSnap([field("Where to?"), button("Search")]);
  const filledPage = makeSnap([field("Where to?", { value: "Tokyo" }), button("Search")]);
  const resultsPage = makeSnap([], {
    url: "https://travel.example/results",
    title: "Results",
    text: "Flights to Tokyo",
  });

  function makeAnswer(criteria, choice, confidence = 0.9) {
    assert.ok(Object.hasOwn(criteria, choice), `expected criteria to contain ${choice}`);
    return {
      choice,
      confidence,
      probabilities: Object.fromEntries(Object.keys(criteria).map((id) => [id, id === choice ? 1 : 0])),
    };
  }

  function makeDecision(questions, { operation, confidence = 0.9, target, targetConfidence = 0.9 }) {
    const answers = { operation: makeAnswer(questions.operation.criteria, operation, confidence) };
    if (target != null) {
      const key = `${operation.toLowerCase()}_target`;
      answers[key] = makeAnswer(questions[key].criteria, String(target), targetConfidence);
    }
    return answers;
  }

  function assertStructuredShape(output, { stopReason, ok, needsConfirmation, completedSteps, stepCount }) {
    assert.equal(output.stopReason, stopReason);
    assert.equal(output.ok, ok);
    assert.equal(typeof output.needsConfirmation, "boolean");
    assert.equal(output.needsConfirmation, needsConfirmation);
    assert.equal(typeof output.completedSteps, "number");
    assert.equal(output.completedSteps, completedSteps);
    assert.equal(typeof output.stepCount, "number");
    assert.equal(output.stepCount, stepCount);
    assert.equal(output.stepCount, output.steps.length);
  }

  test("forwards caller signal to askJevFn, performAction, fallbackCdpAction (unverified fill & unchanged click), and waitForSettle", async () => {
    const controller = new AbortController();
    const seenSignals = {
      askJev: [],
      performAction: [],
      fallbackFill: [],
      fallbackClick: [],
      waitForSettle: [],
    };
    const snapshots = [formPage, filledPage, filledPage, resultsPage];
    const decisions = [
      { operation: "TYPE_TEXT", target: 1 },
      { operation: "CLICK", target: 2 },
      { operation: "CLICK", target: 2 },
      { operation: "DONE" },
    ];
    let snapIdx = 0;
    let jevIdx = 0;

    const output = await runJevFastLoop({
      goal: "Search Tokyo",
      inputs: { destination: "Tokyo" },
      jevConfig: JEV_TEST_CONFIG,
      signal: controller.signal,
      takeSnapshot: async () => snapshots[Math.min(snapIdx++, snapshots.length - 1)],
      askJevFn: async (_cfg, { questions }, options) => {
        seenSignals.askJev.push(options?.signal);
        return makeDecision(questions, decisions[jevIdx++]);
      },
      performAction: async (args) => {
        seenSignals.performAction.push(args.signal);
        if (args.action === "fill") return { ok: true, verified: false };
        return { ok: true, action: "click", effectObserved: false };
      },
      fallbackCdpAction: async (args) => {
        if (args.action === "fill") {
          seenSignals.fallbackFill.push(args.signal);
          return { ok: true, verified: true };
        }
        seenSignals.fallbackClick.push(args.signal);
        return { ok: true, action: "left_click" };
      },
      waitForSettle: async (details) => {
        seenSignals.waitForSettle.push(details.signal);
      },
    });

    assertStructuredShape(output, {
      stopReason: "done",
      ok: true,
      needsConfirmation: false,
      completedSteps: 4,
      stepCount: 4,
    });
    assert.equal(seenSignals.askJev.length, 4);
    assert.ok(seenSignals.askJev.every((s) => s === controller.signal));
    assert.equal(seenSignals.performAction.length, 2);
    assert.ok(seenSignals.performAction.every((s) => s === controller.signal));
    assert.deepEqual(seenSignals.fallbackFill, [controller.signal]);
    assert.deepEqual(seenSignals.fallbackClick, [controller.signal]);
    assert.equal(seenSignals.waitForSettle.length, 3);
    assert.ok(seenSignals.waitForSettle.every((s) => s === controller.signal));
  });

  test("WAIT sleep respects caller AbortSignal and aborts well under 1800ms", async () => {
    const controller = new AbortController();
    const t0 = Date.now();
    const output = await runJevFastLoop({
      goal: "Wait for load",
      jevConfig: JEV_TEST_CONFIG,
      signal: controller.signal,
      takeSnapshot: async () => searchPage,
      askJevFn: async (_cfg, { questions }) => {
        setTimeout(() => controller.abort(), 15);
        return makeDecision(questions, { operation: "WAIT" });
      },
      performAction: async () => assert.fail("WAIT must not call performAction"),
      waitForSettle: async () => assert.fail("aborted WAIT must not settle"),
    });

    const elapsed = Date.now() - t0;
    assert.ok(elapsed < 400, `aborted WAIT should return promptly, took ${elapsed}ms`);
    assertStructuredShape(output, {
      stopReason: "aborted",
      ok: false,
      needsConfirmation: false,
      completedSteps: 0,
      stepCount: 1,
    });
  });

  test("returns explicit structured fields across all terminal stopReasons (and maps JEV timeout to 'error', not 'aborted')", async () => {
    // 1) done
    {
      let idx = 0;
      const snaps = [searchPage, resultsPage];
      const decs = [{ operation: "CLICK", target: 1 }, { operation: "DONE" }];
      let decIdx = 0;
      const out = await runJevFastLoop({
        goal: "Click search",
        jevConfig: JEV_TEST_CONFIG,
        takeSnapshot: async () => snaps[Math.min(idx++, snaps.length - 1)],
        askJevFn: async (_cfg, { questions }) => makeDecision(questions, decs[decIdx++]),
        performAction: async () => ({ ok: true }),
        waitForSettle: async () => {},
      });
      assertStructuredShape(out, {
        stopReason: "done",
        ok: true,
        needsConfirmation: false,
        completedSteps: 2,
        stepCount: 2,
      });
    }

    // 2) safety_brake (needsConfirmation: true & false)
    {
      const outConfirm = await runJevFastLoop({
        goal: "Delete account",
        jevConfig: JEV_TEST_CONFIG,
        takeSnapshot: async () => makeSnap([button("Delete Account")]),
        askJevFn: async (_cfg, { questions }) => makeDecision(questions, { operation: "CLICK", target: 1 }),
        performAction: async () => assert.fail("must not execute irreversible action"),
      });
      assertStructuredShape(outConfirm, {
        stopReason: "safety_brake",
        ok: false,
        needsConfirmation: true,
        completedSteps: 0,
        stepCount: 1,
      });

      const outNoConfirm = await runJevFastLoop({
        goal: "Click search",
        jevConfig: JEV_TEST_CONFIG,
        takeSnapshot: async () => searchPage,
        askJevFn: async (_cfg, { questions }) => makeDecision(questions, { operation: "CLICK", target: 1 }),
        checkStepSafety: async () => ({ allow: false, needsConfirmation: false, reason: "Tab busy" }),
        performAction: async () => assert.fail("must not execute blocked action"),
      });
      assertStructuredShape(outNoConfirm, {
        stopReason: "safety_brake",
        ok: false,
        needsConfirmation: false,
        completedSteps: 0,
        stepCount: 1,
      });
    }

    // 3) low_confidence
    {
      const out = await runJevFastLoop({
        goal: "Click search",
        jevConfig: JEV_TEST_CONFIG,
        minConfidence: 0.7,
        takeSnapshot: async () => searchPage,
        askJevFn: async (_cfg, { questions }) => makeDecision(questions, { operation: "CLICK", target: 1, confidence: 0.4 }),
        performAction: async () => assert.fail("low confidence must not act"),
      });
      assertStructuredShape(out, {
        stopReason: "low_confidence",
        ok: false,
        needsConfirmation: false,
        completedSteps: 0,
        stepCount: 1,
      });
    }

    // 4) blocked
    {
      const out = await runJevFastLoop({
        goal: "Click search",
        jevConfig: JEV_TEST_CONFIG,
        takeSnapshot: async () => searchPage,
        askJevFn: async (_cfg, { questions }) => makeDecision(questions, { operation: "BLOCKED", confidence: 0.9 }),
        performAction: async () => assert.fail("blocked must not act"),
      });
      assertStructuredShape(out, {
        stopReason: "blocked",
        ok: false,
        needsConfirmation: false,
        completedSteps: 0,
        stepCount: 1,
      });
    }

    // 5) aborted
    {
      const controller = new AbortController();
      controller.abort();
      const out = await runJevFastLoop({
        goal: "Click search",
        jevConfig: JEV_TEST_CONFIG,
        signal: controller.signal,
        takeSnapshot: async () => assert.fail("already aborted must not snapshot"),
        askJevFn: async () => assert.fail("already aborted must not call JEV"),
        performAction: async () => assert.fail("already aborted must not act"),
      });
      assertStructuredShape(out, {
        stopReason: "aborted",
        ok: false,
        needsConfirmation: false,
        completedSteps: 0,
        stepCount: 0,
      });
    }

    // 6) max_steps
    {
      const snaps = [searchPage, resultsPage];
      let idx = 0;
      const out = await runJevFastLoop({
        goal: "Click search",
        jevConfig: JEV_TEST_CONFIG,
        maxSteps: 1,
        takeSnapshot: async () => snaps[Math.min(idx++, snaps.length - 1)],
        askJevFn: async (_cfg, { questions }) => makeDecision(questions, { operation: "CLICK", target: 1 }),
        performAction: async () => ({ ok: true }),
        waitForSettle: async () => {},
      });
      assertStructuredShape(out, {
        stopReason: "max_steps",
        ok: false,
        needsConfirmation: false,
        completedSteps: 1,
        stepCount: 1,
      });
    }

    // 7) no_snapshot
    {
      const out = await runJevFastLoop({
        goal: "Click search",
        jevConfig: JEV_TEST_CONFIG,
        takeSnapshot: async () => null,
        askJevFn: async () => assert.fail("no_snapshot must not call JEV"),
        performAction: async () => assert.fail("no_snapshot must not act"),
      });
      assertStructuredShape(out, {
        stopReason: "no_snapshot",
        ok: false,
        needsConfirmation: false,
        completedSteps: 0,
        stepCount: 0,
      });
    }

    // 8) stuck
    {
      const out = await runJevFastLoop({
        goal: "Click search",
        jevConfig: JEV_TEST_CONFIG,
        takeSnapshot: async () => searchPage,
        askJevFn: async (_cfg, { questions }) => makeDecision(questions, { operation: "CLICK", target: 1 }),
        performAction: async () => ({ ok: true }),
        waitForSettle: async () => {},
      });
      assertStructuredShape(out, {
        stopReason: "stuck",
        ok: false,
        needsConfirmation: false,
        completedSteps: 2,
        stepCount: 2,
      });
    }

    // 9) error — real askJev timeout with non-aborted caller signal must map to 'error', NOT 'aborted'
    {
      const controller = new AbortController();
      const out = await runJevFastLoop({
        goal: "Click search",
        jevConfig: JEV_TEST_CONFIG,
        signal: controller.signal,
        takeSnapshot: async () => searchPage,
        askJevFn: (config, payload, opts) => askJev(config, payload, {
          ...opts,
          timeoutMs: 25,
          retries: 0,
          fetchImpl: (_url, init) => new Promise((_resolve, reject) => {
            init.signal.addEventListener("abort", () => reject(init.signal.reason || new Error("aborted")), { once: true });
          }),
        }),
        performAction: async () => assert.fail("JEV timeout must not act"),
      });
      assertStructuredShape(out, {
        stopReason: "error",
        ok: false,
        needsConfirmation: false,
        completedSteps: 0,
        stepCount: 0,
      });
      assert.equal(out.error, "JEV 请求超时。");
      assert.equal(controller.signal.aborted, false);
    }
  });

  test("preserves cleanupReceipt and inputStateUnknown when fallbackCdpAction aborts (fill recovery and unchanged click retry)", async () => {
    // (a) unverified fill recovery abort
    {
      const controller = new AbortController();
      const receipt = { status: "input_state_unknown", generation: 3, releasedMouse: 0, releasedKeys: 0 };
      const out = await runJevFastLoop({
        goal: "Fill destination",
        inputs: { destination: "Tokyo" },
        jevConfig: JEV_TEST_CONFIG,
        signal: controller.signal,
        takeSnapshot: async () => formPage,
        askJevFn: async (_cfg, { questions }) => makeDecision(questions, { operation: "TYPE_TEXT", target: 1 }),
        performAction: async () => ({ ok: true, verified: false }),
        fallbackCdpAction: async ({ signal }) => {
          assert.equal(signal, controller.signal);
          controller.abort();
          return { ok: false, aborted: true, cleanupReceipt: receipt, inputStateUnknown: true };
        },
        waitForSettle: async () => assert.fail("aborted fallback must not settle"),
      });
      assertStructuredShape(out, {
        stopReason: "aborted",
        ok: false,
        needsConfirmation: false,
        completedSteps: 0,
        stepCount: 1,
      });
      assert.deepEqual(out.cleanupReceipt, receipt);
      assert.equal(out.inputStateUnknown, true);
    }

    // (b) unchanged click retry abort
    {
      const controller = new AbortController();
      const receipt = { status: "input_state_unknown", generation: 7, releasedMouse: 0, releasedKeys: 0 };
      const out = await runJevFastLoop({
        goal: "Click search",
        jevConfig: JEV_TEST_CONFIG,
        signal: controller.signal,
        takeSnapshot: async () => searchPage,
        askJevFn: async (_cfg, { questions }) => makeDecision(questions, { operation: "CLICK", target: 1 }),
        performAction: async () => ({ ok: true, action: "click", effectObserved: false }),
        fallbackCdpAction: async ({ action, signal }) => {
          assert.equal(action, "click");
          assert.equal(signal, controller.signal);
          controller.abort();
          return { ok: false, aborted: true, cleanupReceipt: receipt, inputStateUnknown: true };
        },
        waitForSettle: async () => {},
      });
      assertStructuredShape(out, {
        stopReason: "aborted",
        ok: false,
        needsConfirmation: false,
        completedSteps: 1,
        stepCount: 2,
      });
      assert.deepEqual(out.cleanupReceipt, receipt);
      assert.equal(out.inputStateUnknown, true);
    }
  });
});

// ============================================================================
// 3. cdp.js monotonic generation & sendIfGeneration
// ============================================================================
describe("cdp.js monotonic generation and sendIfGeneration", () => {
  function createMockDebugger() {
    let attachCount = 0;
    let detachCount = 0;
    const sent = [];
    let sendHandler = () => ({});
    const detachListeners = [];
    const eventListeners = [];
    const api = {
      attach: async ({ tabId }) => { attachCount += 1; return tabId; },
      detach: async ({ tabId }) => { detachCount += 1; return tabId; },
      sendCommand: async ({ tabId }, method, params) => {
        sent.push({ tabId, method, params });
        return sendHandler(method, params, tabId);
      },
      onEvent: { addListener: (fn) => eventListeners.push(fn) },
      onDetach: { addListener: (fn) => detachListeners.push(fn) },
    };
    const cdp = createCdp({ api, idleMs: 0, shortIdleMs: 0 });
    return {
      cdp,
      sent,
      get attachCount() { return attachCount; },
      get detachCount() { return detachCount; },
      setSendHandler(fn) { sendHandler = fn; },
      emitDetach(tabId) { for (const fn of detachListeners) fn({ tabId }); },
    };
  }

  test("getGeneration returns 0 on unseen tab without creating an entry or attaching", async () => {
    const mock = createMockDebugger();
    assert.equal(mock.cdp.getGeneration(99), 0);
    assert.equal(mock.cdp.isAttached(99), false);
    assert.equal(mock.attachCount, 0);
    // Calling detach on unseen tab must remain a no-op (no session entry existed).
    await mock.cdp.detach(99);
    assert.equal(mock.detachCount, 0);
    assert.equal(mock.cdp.getGeneration(99), 0);
  });

  test("acquire exposes monotonic generation as an own enumerable property across detach and re-attach", async () => {
    const mock = createMockDebugger();
    const lease1 = await mock.cdp.acquire(10);
    assert.equal(Object.hasOwn(lease1, "generation"), true);
    assert.equal(Object.prototype.propertyIsEnumerable.call(lease1, "generation"), true);
    assert.ok(Object.keys(lease1).includes("generation"));

    const g1 = lease1.generation;
    assert.ok(Number.isInteger(g1) && g1 >= 1);
    assert.equal(mock.cdp.getGeneration(10), g1);
    assert.equal(mock.attachCount, 1);

    mock.emitDetach(10);
    const g2 = mock.cdp.getGeneration(10);
    assert.ok(g2 > g1, `detach must bump generation (${g2} > ${g1})`);
    assert.equal(mock.cdp.isAttached(10), false);

    const lease2 = await mock.cdp.acquire(10);
    const g3 = lease2.generation;
    assert.ok(g3 > g2, `re-attach must bump generation (${g3} > ${g2})`);
    assert.equal(mock.cdp.getGeneration(10), g3);
    assert.equal(mock.attachCount, 2);

    // Explicit detach + re-attach also bumps monotonically.
    await mock.cdp.detach(10);
    const g4 = mock.cdp.getGeneration(10);
    assert.ok(g4 > g3);
    const lease3 = await mock.cdp.acquire(10);
    const g5 = lease3.generation;
    assert.ok(g5 > g4);
    lease3.release();
  });

  test("sendIfGeneration handles empty object, undefined, detached, re-attached generation mismatch, rejection, and mid-flight detach", async () => {
    const mock = createMockDebugger();
    const tabId = 11;
    const lease1 = await mock.cdp.acquire(tabId);
    const g1 = lease1.generation;

    // 1) Valid empty object response
    mock.setSendHandler(() => ({}));
    const okEmpty = await mock.cdp.sendIfGeneration(tabId, g1, "Input.dispatchMouseEvent", { type: "mouseReleased" });
    assert.deepEqual(okEmpty, { sent: true, ok: true, result: {}, generation: g1 });

    // 2) Valid undefined response
    mock.setSendHandler(() => undefined);
    const okUndef = await mock.cdp.sendIfGeneration(tabId, g1, "Input.dispatchKeyEvent", { type: "keyUp" });
    assert.equal(okUndef.sent, true);
    assert.equal(okUndef.ok, true);
    assert.equal(Object.hasOwn(okUndef, "result"), true);
    assert.equal(okUndef.result, undefined);
    assert.equal(okUndef.generation, g1);

    // 3) Detached tab -> sent: false, ok: false, generation: g2, never calls attach or sendCommand
    mock.emitDetach(tabId);
    const g2 = mock.cdp.getGeneration(tabId);
    assert.ok(g2 > g1);
    const sentBeforeDetachCheck = mock.sent.length;
    const attachBeforeDetachCheck = mock.attachCount;

    const whenDetached = await mock.cdp.sendIfGeneration(tabId, g1, "Input.dispatchMouseEvent", { type: "mouseReleased" });
    assert.equal(whenDetached.sent, false);
    assert.equal(whenDetached.ok, false);
    assert.equal(whenDetached.generation, g2);
    assert.equal(mock.sent.length, sentBeforeDetachCheck, "detached sendIfGeneration must never call sendCommand");
    assert.equal(mock.attachCount, attachBeforeDetachCheck, "detached sendIfGeneration must never call attach");

    // 4) Re-attached at new generation g3 !== g1 -> sent: false, ok: false, generation: g3, never fires into g3
    const lease2 = await mock.cdp.acquire(tabId);
    const g3 = lease2.generation;
    assert.ok(g3 > g2);
    const sentBeforeMismatch = mock.sent.length;

    const mismatch = await mock.cdp.sendIfGeneration(tabId, g1, "Input.dispatchMouseEvent", { type: "mouseReleased" });
    assert.equal(mismatch.sent, false);
    assert.equal(mismatch.ok, false);
    assert.equal(mismatch.generation, g3);
    assert.equal(mock.sent.length, sentBeforeMismatch, "stale generation must never fire commands into g3");

    // 5) api.sendCommand rejects -> sent: true, ok: false, error, generation: g3
    mock.setSendHandler(async () => {
      throw new Error("Target closed");
    });
    const rejected = await mock.cdp.sendIfGeneration(tabId, g3, "Input.dispatchMouseEvent", { type: "mouseReleased" });
    assert.equal(rejected.sent, true);
    assert.equal(rejected.ok, false);
    assert.equal(rejected.error, "Target closed");
    assert.equal(rejected.generation, g3);

    // 6) External detach mid-flight -> sent: true, ok: false, error, generation: g4
    const inFlight = deferred();
    const entered = deferred();
    mock.setSendHandler(() => {
      entered.resolve();
      return inFlight.promise;
    });
    const midFlightPromise = mock.cdp.sendIfGeneration(tabId, g3, "Input.dispatchMouseEvent", { type: "mouseReleased" });
    await entered.promise;
    mock.emitDetach(tabId);
    const g4 = mock.cdp.getGeneration(tabId);
    assert.ok(g4 > g3);
    inFlight.resolve({});

    const midFlight = await midFlightPromise;
    assert.equal(midFlight.sent, true);
    assert.equal(midFlight.ok, false);
    assert.ok(midFlight.error, "mid-flight detach must report error");
    assert.equal(midFlight.generation, g4);
  });
});

// ============================================================================
// 4. cdp-input.js releaseKeyEvent
// ============================================================================
describe("cdp-input.js releaseKeyEvent", () => {
  test("produces clean keyUp from Mod+A rawKeyDown without text, unmodifiedText, or commands", () => {
    const downMac = keyEvents("Mod+A", { platform: "MacIntel" })[0];
    assert.equal(downMac.type, "rawKeyDown");
    assert.ok(downMac.modifiers > 0);
    assert.deepEqual(downMac.commands, ["selectAll"]);

    const upMac = releaseKeyEvent(downMac);
    assertCleanKeyUp(upMac, {
      modifiers: 0,
      key: downMac.key,
      code: downMac.code,
      windowsVirtualKeyCode: downMac.windowsVirtualKeyCode,
      nativeVirtualKeyCode: downMac.nativeVirtualKeyCode,
    });

    const downDefault = keyEvents("Mod+A")[0];
    assert.equal(downDefault.type, "rawKeyDown");
    assert.ok(downDefault.modifiers > 0);
    assert.deepEqual(downDefault.commands, ["selectAll"]);

    const upDefault = releaseKeyEvent(downDefault);
    assertCleanKeyUp(upDefault, {
      modifiers: 0,
      key: downDefault.key,
      code: downDefault.code,
      windowsVirtualKeyCode: downDefault.windowsVirtualKeyCode,
      nativeVirtualKeyCode: downDefault.nativeVirtualKeyCode,
    });
  });

  test("produces clean keyUp from printable 'a' and 'Enter' keyDown events with no text/unmodifiedText/commands", () => {
    const downA = keyEvents("a")[0];
    assert.equal(downA.text, "a");
    assertCleanKeyUp(releaseKeyEvent({ ...downA, unmodifiedText: "a" }), {
      modifiers: 0,
      key: "a",
      code: "KeyA",
      windowsVirtualKeyCode: 65,
      nativeVirtualKeyCode: 65,
    });

    const downEnter = keyEvents("Enter")[0];
    assert.equal(downEnter.text, "\r");
    assertCleanKeyUp(releaseKeyEvent({ ...downEnter, unmodifiedText: "\r" }), {
      modifiers: 0,
      key: "Enter",
      code: "Enter",
      windowsVirtualKeyCode: 13,
      nativeVirtualKeyCode: 13,
    });
  });

  test("produces clean keyUp from combo string 'Control+Shift+Z' and raw modifier spec { key: 'Shift', code: 'ShiftLeft', vk: 16 }", () => {
    const upCombo = releaseKeyEvent("Control+Shift+Z");
    assertCleanKeyUp(upCombo, {
      modifiers: 0,
      key: "Z",
      code: "KeyZ",
      windowsVirtualKeyCode: 90,
      nativeVirtualKeyCode: 90,
    });

    const upModifier = releaseKeyEvent({ key: "Shift", code: "ShiftLeft", vk: 16 });
    assertCleanKeyUp(upModifier, {
      modifiers: 0,
      key: "Shift",
      code: "ShiftLeft",
      windowsVirtualKeyCode: 16,
      nativeVirtualKeyCode: 16,
    });
  });
});

// ============================================================================
// 5. cdp-tools.js active input ledger & same-generation cleanup
// ============================================================================
describe("cdp-tools.js active input ledger and same-generation cleanup", () => {
  let activeScriptHandler = () => [{ frameId: 0, result: null }];
  globalThis.chrome = {
    tabs: {
      get: async (id) => ({ id, url: "https://canvas.example/", title: "Canvas" }),
    },
    scripting: {
      executeScript: async (opts) => activeScriptHandler(opts),
    },
  };

  function createToolsHarness({ tabId = 20, scriptHandler = null } = {}) {
    activeScriptHandler = scriptHandler || (() => [{ frameId: 0, result: null }]);

    const timeline = [];
    const sent = [];
    let attachCount = 0;
    let commandHandler = () => ({});
    let onEvent = () => {};
    let onDetach = () => {};

    const cdp = createCdp({
      idleMs: 0,
      shortIdleMs: 0,
      api: {
        attach: async ({ tabId: id }) => {
          attachCount += 1;
          timeline.push({ kind: "attach", tabId: id });
        },
        detach: async ({ tabId: id }) => {
          timeline.push({ kind: "detach", tabId: id });
        },
        sendCommand: async ({ tabId: id }, method, params) => {
          const generation = cdp.getGeneration(id);
          const record = { kind: "command", tabId: id, method, params, generation };
          sent.push(record);
          timeline.push(record);
          return commandHandler(method, params, id, generation);
        },
        onEvent: { addListener: (fn) => { onEvent = fn; } },
        onDetach: { addListener: (fn) => { onDetach = fn; } },
      },
    });

    const origAcquire = cdp.acquire;
    cdp.acquire = async (id, options) => {
      const lease = await origAcquire(id, options);
      timeline.push({ kind: "acquire", tabId: id, generation: lease.generation });
      return {
        ...lease,
        release() {
          timeline.push({ kind: "release", tabId: id, generation: lease.generation });
          lease.release();
        },
      };
    };

    const toolsList = createCdpTools(
      { getTabId: () => tabId, settings: { cdpInput: true }, cdp },
      { cdp, resolveTabId: async (args) => args?.tabId ?? tabId },
    );
    const tools = Object.fromEntries(toolsList.map((t) => [t.name, t]));

    return {
      tabId,
      cdp,
      tools,
      sent,
      timeline,
      get attachCount() { return attachCount; },
      handleCommand(fn) { commandHandler = fn; },
      detach(id = tabId) { onDetach({ tabId: id }); },
      emit(method, params, id = tabId) { onEvent({ tabId: id }, method, params); },
    };
  }

  test("mid-drag abort (input_batch) releases mouse at lastMousePoint on same generation before focus disable and lease release", async () => {
    const h = createToolsHarness({ tabId: 21 });
    const controller = new AbortController();
    let dragMoveCount = 0;
    let g1 = null;

    h.handleCommand((method, params, _tabId, generation) => {
      if (method === "Input.dispatchMouseEvent" && params.type === "mousePressed") {
        g1 = generation;
      }
      if (method === "Input.dispatchMouseEvent" && params.type === "mouseMoved" && params.buttons === 1) {
        dragMoveCount += 1;
        if (dragMoveCount === 2) {
          // 2nd drag mouseMoved of 4 steps from (10,20) to (110,120) is (60,70).
          controller.abort();
        }
      }
      return {};
    });

    const result = JSON.parse(await h.tools.input_batch.execute(
      {
        steps: [{ op: "drag", from: { x: 10, y: 20 }, to: { x: 110, y: 120 }, dragSteps: 4 }],
        defaultDelayMs: 0,
      },
      { signal: controller.signal },
    ));

    assert.ok(Number.isInteger(g1) && g1 >= 1);
    assert.equal(result.ok, false);
    assert.equal(result.aborted, true);
    assert.deepEqual(result.cleanupReceipt, {
      status: "clean",
      generation: g1,
      releasedMouse: 1,
      releasedKeys: 0,
    });
    assert.equal(result.inputStateUnknown, undefined);

    const mouseEvents = h.sent.filter((c) => c.method === "Input.dispatchMouseEvent");
    const releases = mouseEvents.filter((c) => c.params.type === "mouseReleased");
    assert.equal(releases.length, 1);
    assert.equal(releases[0].generation, g1);
    assert.equal(releases[0].params.x, 60);
    assert.equal(releases[0].params.y, 70);
    assert.equal(releases[0].params.button, "left");
    assert.equal(releases[0].params.buttons, 0);

    // Ensure no subsequent drag moves after (60, 70) were dispatched.
    const movedPoints = mouseEvents
      .filter((c) => c.params.type === "mouseMoved" && c.params.buttons === 1)
      .map((c) => [c.params.x, c.params.y]);
    assert.deepEqual(movedPoints, [[35, 45], [60, 70]]);

    const releaseMouseIdx = h.timeline.findIndex(
      (e) => e.kind === "command" && e.method === "Input.dispatchMouseEvent" && e.params.type === "mouseReleased",
    );
    const focusOffIdx = h.timeline.findIndex(
      (e) => e.kind === "command" && e.method === "Emulation.setFocusEmulationEnabled" && e.params.enabled === false,
    );
    const leaseReleaseIdx = h.timeline.findIndex((e) => e.kind === "release" && e.generation === g1);
    assert.ok(releaseMouseIdx !== -1 && focusOffIdx !== -1 && leaseReleaseIdx !== -1);
    assert.ok(releaseMouseIdx < focusOffIdx, "cleanup mouseReleased must execute before disabling focus emulation");
    assert.ok(focusOffIdx < leaseReleaseIdx, "focus disable must execute before lease.release()");
  });

  test("mid-drag abort (drag_drop) releases mouse at lastMousePoint and disables drag interception on same generation", async () => {
    const h = createToolsHarness({ tabId: 22 });
    const controller = new AbortController();
    let dragMoveCount = 0;
    let g1 = null;

    h.handleCommand((method, params, _tabId, generation) => {
      if (method === "Input.dispatchMouseEvent" && params.type === "mousePressed") {
        g1 = generation;
      }
      if (method === "Input.dispatchMouseEvent" && params.type === "mouseMoved" && params.buttons === 1) {
        dragMoveCount += 1;
        if (dragMoveCount === 2) {
          // 2nd of default 8 drag steps from (10,20) to (110,120) is (35,45).
          controller.abort();
        }
      }
      return {};
    });

    const result = JSON.parse(await h.tools.drag_drop.execute(
      { from: { x: 10, y: 20 }, to: { x: 110, y: 120 } },
      { signal: controller.signal },
    ));

    assert.ok(Number.isInteger(g1) && g1 >= 1);
    assert.equal(result.ok, false);
    assert.equal(result.aborted, true);
    assert.deepEqual(result.cleanupReceipt, {
      status: "clean",
      generation: g1,
      releasedMouse: 1,
      releasedKeys: 0,
    });
    assert.equal(result.inputStateUnknown, undefined);

    const interceptOff = h.sent.filter(
      (c) => c.method === "Input.setInterceptDrags" && c.params.enabled === false,
    );
    assert.equal(interceptOff.length, 1);
    assert.equal(interceptOff[0].generation, g1);

    const releases = h.sent.filter(
      (c) => c.method === "Input.dispatchMouseEvent" && c.params.type === "mouseReleased",
    );
    assert.equal(releases.length, 1);
    assert.equal(releases[0].generation, g1);
    assert.equal(releases[0].params.x, 35);
    assert.equal(releases[0].params.y, 45);
    assert.equal(releases[0].params.button, "left");
    assert.equal(releases[0].params.buttons, 0);

    const interceptOffIdx = h.timeline.findIndex(
      (e) => e.kind === "command" && e.method === "Input.setInterceptDrags" && e.params.enabled === false,
    );
    const releaseMouseIdx = h.timeline.findIndex(
      (e) => e.kind === "command" && e.method === "Input.dispatchMouseEvent" && e.params.type === "mouseReleased",
    );
    const focusOffIdx = h.timeline.findIndex(
      (e) => e.kind === "command" && e.method === "Emulation.setFocusEmulationEnabled" && e.params.enabled === false,
    );
    const leaseReleaseIdx = h.timeline.findIndex((e) => e.kind === "release" && e.generation === g1);
    assert.ok(interceptOffIdx !== -1 && releaseMouseIdx !== -1 && focusOffIdx !== -1 && leaseReleaseIdx !== -1);
    assert.ok(interceptOffIdx < focusOffIdx, "Input.setInterceptDrags(false) must run before focus disable");
    assert.ok(releaseMouseIdx < focusOffIdx, "cleanup mouseReleased must run before focus disable");
    assert.ok(focusOffIdx < leaseReleaseIdx, "focus disable must run before lease.release()");
  });

  test("mid-click abort (trusted_click right button) sends same-generation right mouseReleased", async () => {
    const h = createToolsHarness({ tabId: 23 });
    const controller = new AbortController();
    let g1 = null;

    h.handleCommand((method, params, _tabId, generation) => {
      if (method === "Input.dispatchMouseEvent" && params.type === "mousePressed") {
        g1 = generation;
        controller.abort();
      }
      return {};
    });

    const result = JSON.parse(await h.tools.trusted_click.execute(
      { x: 42, y: 84, button: "right" },
      { signal: controller.signal },
    ));

    assert.ok(Number.isInteger(g1) && g1 >= 1);
    assert.equal(result.ok, false);
    assert.equal(result.aborted, true);
    assert.deepEqual(result.cleanupReceipt, {
      status: "clean",
      generation: g1,
      releasedMouse: 1,
      releasedKeys: 0,
    });
    assert.equal(result.inputStateUnknown, undefined);

    const releases = h.sent.filter(
      (c) => c.method === "Input.dispatchMouseEvent" && c.params.type === "mouseReleased",
    );
    assert.equal(releases.length, 1);
    assert.equal(releases[0].generation, g1);
    assert.equal(releases[0].params.x, 42);
    assert.equal(releases[0].params.y, 84);
    assert.equal(releases[0].params.button, "right");
    assert.equal(releases[0].params.buttons, 0);

    const releaseMouseIdx = h.timeline.findIndex(
      (e) => e.kind === "command" && e.method === "Input.dispatchMouseEvent" && e.params.type === "mouseReleased",
    );
    const focusOffIdx = h.timeline.findIndex(
      (e) => e.kind === "command" && e.method === "Emulation.setFocusEmulationEnabled" && e.params.enabled === false,
    );
    const leaseReleaseIdx = h.timeline.findIndex((e) => e.kind === "release" && e.generation === g1);
    assert.ok(releaseMouseIdx < focusOffIdx && focusOffIdx < leaseReleaseIdx);
  });

  test("mid-keyDown abort (input_batch keys) sends clean keyUp without text/commands before focus disable and lease release", async () => {
    const h = createToolsHarness({ tabId: 24 });
    const controller = new AbortController();
    let g1 = null;

    h.handleCommand((method, params, _tabId, generation) => {
      if (method === "Input.dispatchKeyEvent" && params.type === "rawKeyDown" && params.key === "a") {
        g1 = generation;
        controller.abort();
      }
      return {};
    });

    const result = JSON.parse(await h.tools.input_batch.execute(
      { steps: [{ op: "keys", keys: ["Mod+A", "Enter"] }], defaultDelayMs: 0 },
      { signal: controller.signal },
    ));

    assert.ok(Number.isInteger(g1) && g1 >= 1);
    assert.equal(result.ok, false);
    assert.equal(result.aborted, true);
    assert.deepEqual(result.cleanupReceipt, {
      status: "clean",
      generation: g1,
      releasedMouse: 0,
      releasedKeys: 1,
    });
    assert.equal(result.inputStateUnknown, undefined);

    const keyDispatches = h.sent.filter((c) => c.method === "Input.dispatchKeyEvent");
    assert.equal(keyDispatches.length, 2, "only Mod+A rawKeyDown and cleanup keyUp should be dispatched");
    assert.equal(keyDispatches[0].params.type, "rawKeyDown");
    assert.equal(keyDispatches[1].generation, g1);
    assertCleanKeyUp(keyDispatches[1].params, {
      modifiers: 0,
      key: "a",
      code: "KeyA",
      windowsVirtualKeyCode: 65,
      nativeVirtualKeyCode: 65,
    });
    assert.equal(
      keyDispatches.some((c) => c.params.key === "Enter"),
      false,
      "Enter must never be dispatched after abort",
    );

    const keyUpIdx = h.timeline.findIndex(
      (e) => e.kind === "command" && e.method === "Input.dispatchKeyEvent" && e.params.type === "keyUp",
    );
    const focusOffIdx = h.timeline.findIndex(
      (e) => e.kind === "command" && e.method === "Emulation.setFocusEmulationEnabled" && e.params.enabled === false,
    );
    const leaseReleaseIdx = h.timeline.findIndex((e) => e.kind === "release" && e.generation === g1);
    assert.ok(keyUpIdx !== -1 && keyUpIdx < focusOffIdx && focusOffIdx < leaseReleaseIdx);
  });

  test("mid-keyDown abort (trusted_type clear: true) sends clean keyUp and never dispatches Input.insertText", async () => {
    const h = createToolsHarness({
      tabId: 25,
      scriptHandler: (opts) => {
        if (opts.func.name === "locateElement") {
          return [{
            frameId: 0,
            result: { ok: true, x: 50, y: 60, page: { x: 40, y: 50, w: 120, h: 30 }, tag: "input", text: "", count: 1, editable: true },
          }];
        }
        if (opts.func.name === "readFocusedField") {
          return [{
            frameId: 0,
            result: { focused: true, matchesTarget: true, valueMatches: false, valueLength: 3, textLength: 0 },
          }];
        }
        return [{ frameId: 0, result: null }];
      },
    });
    const controller = new AbortController();
    let g1 = null;

    h.handleCommand((method, params, _tabId, generation) => {
      if (method === "Input.dispatchKeyEvent" && params.type === "rawKeyDown" && params.key === "a") {
        g1 = generation;
        controller.abort();
      }
      return {};
    });

    const result = JSON.parse(await h.tools.trusted_type.execute(
      { selector: "#editor", value: "replacement text", clear: true },
      { signal: controller.signal },
    ));

    assert.ok(Number.isInteger(g1) && g1 >= 1);
    assert.equal(result.ok, false);
    assert.equal(result.aborted, true);
    assert.deepEqual(result.cleanupReceipt, {
      status: "clean",
      generation: g1,
      releasedMouse: 0,
      releasedKeys: 1,
    });
    assert.equal(result.inputStateUnknown, undefined);

    assert.equal(
      h.sent.some((c) => c.method === "Input.insertText"),
      false,
      "Input.insertText must never be dispatched after clear abort",
    );
    const keyDispatches = h.sent.filter((c) => c.method === "Input.dispatchKeyEvent");
    assert.equal(keyDispatches.length, 2, "only Mod+A rawKeyDown and cleanup keyUp should be dispatched");
    assert.equal(keyDispatches[1].generation, g1);
    assertCleanKeyUp(keyDispatches[1].params, {
      modifiers: 0,
      key: "a",
      code: "KeyA",
      windowsVirtualKeyCode: 65,
      nativeVirtualKeyCode: 65,
    });
  });

  test("detached tab mid-drag never re-attaches, sends no mouseReleased, and reports input_state_unknown", async () => {
    const h = createToolsHarness({ tabId: 26 });
    let dragMoveCount = 0;
    let g1 = null;

    h.handleCommand((method, params, tabId, generation) => {
      if (method === "Input.dispatchMouseEvent" && params.type === "mousePressed") {
        g1 = generation;
      }
      if (method === "Input.dispatchMouseEvent" && params.type === "mouseMoved" && params.buttons === 1) {
        dragMoveCount += 1;
        if (dragMoveCount === 2) {
          h.detach(tabId);
        }
      }
      return {};
    });

    const result = JSON.parse(await h.tools.input_batch.execute({
      steps: [{ op: "drag", from: { x: 10, y: 20 }, to: { x: 110, y: 120 }, dragSteps: 4 }],
      defaultDelayMs: 0,
    }));

    assert.ok(Number.isInteger(g1) && g1 >= 1);
    assert.equal(h.attachCount, 1, "detached session must never re-attach during cleanup");
    assert.equal(
      h.sent.some((c) => c.method === "Input.dispatchMouseEvent" && c.params.type === "mouseReleased"),
      false,
      "must not send mouseReleased into a detached session",
    );
    assert.equal(
      h.sent.some((c) => c.method === "Emulation.setFocusEmulationEnabled" && c.params.enabled === false),
      false,
      "must not send focus disable into a detached session",
    );
    assert.equal(result.ok, false);
    assert.deepEqual(result.cleanupReceipt, {
      status: "input_state_unknown",
      generation: g1,
      releasedMouse: 0,
      releasedKeys: 0,
    });
    assert.equal(result.inputStateUnknown, true);
  });

  test("generation mismatch (detach + immediate re-attach before cleanup) sends ZERO commands into g2", async () => {
    const h = createToolsHarness({ tabId: 27 });
    const controller = new AbortController();
    const pressedEntered = deferred();
    const releasePressed = deferred();
    let g1 = null;

    h.handleCommand((method, params, _tabId, generation) => {
      if (method === "Input.dispatchMouseEvent" && params.type === "mousePressed") {
        g1 = generation;
        pressedEntered.resolve();
        return releasePressed.promise;
      }
      return {};
    });

    const toolPromise = h.tools.trusted_click.execute(
      { x: 30, y: 40 },
      { signal: controller.signal },
    );

    await pressedEntered.promise;
    assert.ok(Number.isInteger(g1) && g1 >= 1);

    // External detach fires and another caller immediately re-attaches on g2 > g1.
    h.detach(27);
    const newLease = await h.cdp.acquire(27);
    const g2 = newLease.generation;
    assert.ok(g2 > g1, `new generation (${g2}) must be strictly greater than g1 (${g1})`);

    // Now abort and let the suspended mousePressed settle so old scope enters finally.
    controller.abort();
    releasePressed.resolve({});

    const result = JSON.parse(await toolPromise);

    const commandsIntoG2 = h.sent.filter((c) => c.generation === g2);
    assert.deepEqual(commandsIntoG2, [], "old scope cleanup must send ZERO commands (mouseReleased or focus off) into g2");
    assert.equal(
      h.sent.some((c) => c.method === "Input.dispatchMouseEvent" && c.params.type === "mouseReleased"),
      false,
    );
    assert.equal(
      h.sent.some((c) => c.method === "Emulation.setFocusEmulationEnabled" && c.params.enabled === false),
      false,
    );

    assert.equal(result.ok, false);
    assert.equal(result.aborted, true);
    assert.deepEqual(result.cleanupReceipt, {
      status: "input_state_unknown",
      generation: g1,
      releasedMouse: 0,
      releasedKeys: 0,
    });
    assert.equal(result.inputStateUnknown, true);
    assert.equal(h.cdp.isAttached(27), true, "new session on g2 must remain attached and unaffected");
    assert.equal(h.cdp.getGeneration(27), g2);
    newLease.release();
  });

  test("cleanup ACK rejection reports input_state_unknown with zero releasedMouse", async () => {
    const h = createToolsHarness({ tabId: 28 });
    const controller = new AbortController();
    let g1 = null;

    h.handleCommand((method, params, _tabId, generation) => {
      if (method === "Input.dispatchMouseEvent" && params.type === "mousePressed") {
        g1 = generation;
        controller.abort();
        return {};
      }
      if (method === "Input.dispatchMouseEvent" && params.type === "mouseReleased") {
        return Promise.reject(new Error("Target closed"));
      }
      return {};
    });

    const result = JSON.parse(await h.tools.trusted_click.execute(
      { x: 15, y: 25 },
      { signal: controller.signal },
    ));

    assert.ok(Number.isInteger(g1) && g1 >= 1);
    assert.equal(result.ok, false);
    assert.equal(result.aborted, true);
    assert.deepEqual(result.cleanupReceipt, {
      status: "input_state_unknown",
      generation: g1,
      releasedMouse: 0,
      releasedKeys: 0,
    });
    assert.equal(result.inputStateUnknown, true);
  });

  test("cleanup ACK hang resolves within bounded timeout (< 1500ms) with input_state_unknown", async () => {
    const h = createToolsHarness({ tabId: 29 });
    const controller = new AbortController();
    let g1 = null;

    h.handleCommand((method, params, _tabId, generation) => {
      if (method === "Input.dispatchMouseEvent" && params.type === "mousePressed") {
        g1 = generation;
        controller.abort();
        return {};
      }
      if (method === "Input.dispatchMouseEvent" && params.type === "mouseReleased") {
        // Never resolves — must be bounded by CLEANUP_COMMAND_TIMEOUT_MS.
        return new Promise(() => {});
      }
      return {};
    });

    const t0 = Date.now();
    const result = JSON.parse(await h.tools.trusted_click.execute(
      { x: 15, y: 25 },
      { signal: controller.signal },
    ));
    const elapsed = Date.now() - t0;

    assert.ok(Number.isInteger(g1) && g1 >= 1);
    assert.ok(elapsed >= 400 && elapsed < 1500, `expected bounded cleanup timeout (< 1500ms), got ${elapsed}ms`);
    assert.equal(result.ok, false);
    assert.equal(result.aborted, true);
    assert.deepEqual(result.cleanupReceipt, {
      status: "input_state_unknown",
      generation: g1,
      releasedMouse: 0,
      releasedKeys: 0,
    });
    assert.equal(result.inputStateUnknown, true);
    assert.ok(
      h.timeline.some((e) => e.kind === "release" && e.generation === g1),
      "lease must still be released after bounded cleanup timeout",
    );
  });
});
