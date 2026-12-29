import { describe, test, before, after } from "node:test";
import assert from "node:assert/strict";
import { performance } from "node:perf_hooks";
import { JSDOM } from "jsdom";
import { shouldNarrowCapsuleOnSteer } from "../lib/agent/run-steering.js";
import { extractCapsule, narrowCapsule, capsuleCovers } from "../lib/agent/trust/capsule.js";
import { askJev } from "../lib/jev.js";
import { approvalKey, createApprovalQueue, memoryAdapter } from "../lib/agent/trust/approval-queue.js";
import { auditToolCall, canAutoAllowByAudit } from "../lib/agent/guardrail.js";

const HITL_MODAL_HTML = `<!doctype html>
<body>
  <div id="hitl-modal" class="hitl-modal hidden">
    <span id="hitl-title"></span>
    <span id="hitl-session-badge" class="hitl-session-badge hidden"></span>
    <span id="hitl-timer"></span>
    <div id="hitl-desc"></div>
    <pre id="hitl-cmd" class="hidden"></pre>
    <label id="hitl-session-label"><input type="checkbox" id="hitl-session-remember" /></label>
    <button type="button" id="btn-hitl-reject">拒绝</button>
    <button type="button" id="btn-hitl-approve">允许执行</button>
  </div>
  <span id="hitl-badge" class="hidden"></span>
</body>`;

const PATCHED_GLOBALS = ["window", "document", "KeyboardEvent", "Event", "HTMLElement"];

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function assertAbortError(err) {
  assert.ok(err instanceof Error, "expected an Error instance");
  assert.equal(err.name, "AbortError");
  assert.equal(err.code, "ABORT_ERR");
}

// ============================================================================
// (a) Active + queued #hitl-modal entries during mid-flight steer
// ============================================================================
describe("(a) Active + queued #hitl-modal invalidation on mid-flight steer", () => {
  const savedDescriptors = new Map();
  let dom = null;
  let showHitlModal = null;
  let invalidateHitlForEpoch = null;
  let createRunSteeringController = null;
  let dynamicShouldNarrow = null;

  function drainResidualModals() {
    if (!dom) return;
    const doc = dom.window.document;
    const modal = doc.getElementById("hitl-modal");
    const btnReject = doc.getElementById("btn-hitl-reject");
    for (let i = 0; i < 16 && modal && !modal.classList.contains("hidden"); i += 1) {
      btnReject?.click();
    }
  }

  before(async () => {
    dom = new JSDOM(HITL_MODAL_HTML, {
      url: "https://fixture.invalid/",
      pretendToBeVisual: true,
    });
    for (const key of PATCHED_GLOBALS) {
      savedDescriptors.set(key, Object.getOwnPropertyDescriptor(globalThis, key));
      const value = key === "window" ? dom.window : dom.window[key];
      Object.defineProperty(globalThis, key, {
        configurable: true,
        writable: true,
        value,
      });
    }
    ({ showHitlModal, invalidateHitlForEpoch } = await import("../sidepanel/hitl-ui.js"));
    ({
      createRunSteeringController,
      shouldNarrowCapsuleOnSteer: dynamicShouldNarrow,
    } = await import("../lib/agent/run-steering.js"));
  });

  after(() => {
    try {
      drainResidualModals();
    } finally {
      dom?.window?.close();
      dom = null;
      for (const key of PATCHED_GLOBALS) {
        const desc = savedDescriptors.get(key);
        if (desc) {
          Object.defineProperty(globalThis, key, desc);
        } else {
          delete globalThis[key];
        }
      }
      savedDescriptors.clear();
    }
  });

  test("submitSteer aborts epoch child without killing outer signal, invalidates active + queued sess-a modals, preserves sess-b, and Escape rejects sess-b", () => {
    const doc = dom.window.document;
    const modal = doc.getElementById("hitl-modal");
    const btnApprove = doc.getElementById("btn-hitl-approve");
    const rememberEl = doc.getElementById("hitl-session-remember");

    const outerAc = new AbortController();
    const steering = createRunSteeringController({
      sessionId: "sess-a",
      runNonce: "run-bargein-1",
      outerSignal: outerAc.signal,
      onEpochChange: (epoch) => invalidateHitlForEpoch("sess-a", epoch),
    });

    const activeDecisions = [];
    const queuedDecisions = [];
    const otherSessionDecisions = [];
    let rememberCallsA1 = 0;
    let rememberCallsA2 = 0;
    let rememberCallsB = 0;

    try {
      const ep1 = steering.beginEpoch();
      assert.equal(ep1.epoch, 1);
      assert.equal(ep1.signal.aborted, false);
      assert.equal(outerAc.signal.aborted, false);

      // 1) Active entry for sess-a (epoch 1)
      showHitlModal({
        toolName: "cose_publish",
        args: { platforms: ["zhihu"] },
        reason: "确认发布到知乎",
        sessionId: "sess-a",
        turnEpoch: 1,
        armMs: 0,
        timeoutSeconds: 30,
        onRememberSession: () => { rememberCallsA1 += 1; },
        onDecision: (decision) => { activeDecisions.push(decision); },
      });

      // 2) Queued entry for sess-a (epoch 1)
      showHitlModal({
        toolName: "run_shell",
        args: { command: "echo deploy" },
        reason: "确认执行部署命令",
        sessionId: "sess-a",
        turnEpoch: 1,
        armMs: 0,
        timeoutSeconds: 30,
        onRememberSession: () => { rememberCallsA2 += 1; },
        onDecision: (decision) => { queuedDecisions.push(decision); },
      });

      // 3) Queued entry for a different session sess-b (epoch 1) for cross-session isolation
      showHitlModal({
        toolName: "run_shell",
        args: { command: "echo other-session" },
        reason: "另一会话授权",
        sessionId: "sess-b",
        turnEpoch: 1,
        armMs: 0,
        timeoutSeconds: 30,
        onRememberSession: () => { rememberCallsB += 1; },
        onDecision: (decision) => { otherSessionDecisions.push(decision); },
      });

      assert.equal(modal.classList.contains("hidden"), false, "active modal must be visible before steer");
      assert.equal(btnApprove.disabled, false, "approve button must be enabled when armMs=0");
      rememberEl.checked = true;

      const steerText = "停，别发布，换个站点";
      const res = steering.submitSteer({ id: "steer-1", text: steerText });

      assert.equal(res.accepted, true);
      assert.equal(res.epoch, 2);
      assert.deepEqual(res.shouldNarrowCapsule, dynamicShouldNarrow(steerText));
      assert.equal(ep1.signal.aborted, true, "epoch-1 child signal must abort on steer");
      assert.equal(outerAc.signal.aborted, false, "outer session hard-stop signal must stay live");

      // Both active and queued stale sess-a entries settle immediately as superseded.
      assert.equal(activeDecisions.length, 1, "active sess-a modal must settle immediately");
      assert.equal(queuedDecisions.length, 1, "queued sess-a modal must settle immediately");
      for (const decision of [activeDecisions[0], queuedDecisions[0]]) {
        assert.equal(decision.allow, false);
        assert.equal(decision.superseded, true);
        assert.match(decision.reason, /指令已变更/);
      }
      assert.equal(rememberCallsA1, 0, "stale active modal must not invoke onRememberSession");
      assert.equal(rememberCallsA2, 0, "stale queued modal must not invoke onRememberSession");

      // Cross-session isolation: sess-b was NOT invalidated and is now promoted to active.
      assert.equal(otherSessionDecisions.length, 0, "sess-b entry must remain pending after sess-a steer");
      assert.equal(modal.classList.contains("hidden"), false, "sess-b modal should now be active");
      assert.equal(doc.getElementById("hitl-desc").textContent, "另一会话授权");

      // Pressing Escape cleanly rejects active sess-b entry and empties the modal queue.
      document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
      assert.equal(otherSessionDecisions.length, 1);
      assert.equal(otherSessionDecisions[0].allow, false);
      assert.notEqual(otherSessionDecisions[0].superseded, true);
      assert.equal(modal.classList.contains("hidden"), true, "modal queue must be completely empty after Escape");
      assert.equal(rememberCallsB, 0);

      // Post-settlement synthetic approve clicks must have zero effect on any entry.
      rememberEl.checked = true;
      btnApprove.disabled = false;
      btnApprove.click();
      assert.equal(activeDecisions.length, 1);
      assert.equal(queuedDecisions.length, 1);
      assert.equal(otherSessionDecisions.length, 1);
      assert.equal(activeDecisions[0].allow, false);
      assert.equal(queuedDecisions[0].allow, false);
      assert.equal(otherSessionDecisions[0].allow, false);
      assert.equal(rememberCallsA1, 0);
      assert.equal(rememberCallsA2, 0);
      assert.equal(rememberCallsB, 0);
    } finally {
      drainResidualModals();
    }
  });

  test("single-session steer hides #hitl-modal, disables #btn-hitl-approve, and forced approve clicks cannot flip decision or invoke onRememberSession", () => {
    const doc = dom.window.document;
    const modal = doc.getElementById("hitl-modal");
    const btnApprove = doc.getElementById("btn-hitl-approve");
    const rememberEl = doc.getElementById("hitl-session-remember");

    const outerAc = new AbortController();
    const steering = createRunSteeringController({
      sessionId: "sess-a",
      runNonce: "run-bargein-single",
      outerSignal: outerAc.signal,
      onEpochChange: (epoch) => invalidateHitlForEpoch("sess-a", epoch),
    });

    const activeDecisions = [];
    const queuedDecisions = [];
    let rememberCalls = 0;

    try {
      const ep1 = steering.beginEpoch();
      assert.equal(ep1.epoch, 1);

      showHitlModal({
        toolName: "cose_publish",
        args: { platforms: ["zhihu"] },
        reason: "单会话发布确认",
        sessionId: "sess-a",
        turnEpoch: 1,
        armMs: 0,
        timeoutSeconds: 30,
        onRememberSession: () => { rememberCalls += 1; },
        onDecision: (decision) => { activeDecisions.push(decision); },
      });

      showHitlModal({
        toolName: "run_shell",
        args: { command: "echo deploy" },
        reason: "单会话排队命令确认",
        sessionId: "sess-a",
        turnEpoch: 1,
        armMs: 0,
        timeoutSeconds: 30,
        onRememberSession: () => { rememberCalls += 1; },
        onDecision: (decision) => { queuedDecisions.push(decision); },
      });

      assert.equal(modal.classList.contains("hidden"), false);
      assert.equal(btnApprove.disabled, false);
      rememberEl.checked = true;

      const res = steering.submitSteer({ id: "steer-solo-1", text: "停，别发布，换个站点" });
      assert.equal(res.accepted, true);
      assert.equal(res.epoch, 2);
      assert.equal(ep1.signal.aborted, true);
      assert.equal(outerAc.signal.aborted, false);

      // Right after submitSteer + invalidateHitlForEpoch with no other session queued:
      assert.equal(modal.classList.contains("hidden"), true, "#hitl-modal must be hidden immediately");
      assert.equal(btnApprove.disabled, true, "#btn-hitl-approve must be disabled immediately");
      assert.equal(activeDecisions.length, 1);
      assert.equal(queuedDecisions.length, 1);
      assert.equal(activeDecisions[0].allow, false);
      assert.equal(activeDecisions[0].superseded, true);
      assert.match(activeDecisions[0].reason, /指令已变更/);
      assert.equal(queuedDecisions[0].allow, false);
      assert.equal(queuedDecisions[0].superseded, true);
      assert.match(queuedDecisions[0].reason, /指令已变更/);
      assert.equal(rememberCalls, 0);

      // Synthetic clicks (both while disabled and after forcibly re-enabling) cannot flip settled decision.
      btnApprove.click();
      btnApprove.dispatchEvent(new Event("click", { bubbles: true }));
      rememberEl.checked = true;
      btnApprove.disabled = false;
      btnApprove.click();
      btnApprove.dispatchEvent(new Event("click", { bubbles: true }));

      assert.equal(activeDecisions.length, 1, "forced approve click must not emit extra decision");
      assert.equal(queuedDecisions.length, 1, "forced approve click must not emit extra queued decision");
      assert.equal(activeDecisions[0].allow, false, "settled decision must stay allow: false");
      assert.equal(activeDecisions[0].superseded, true);
      assert.equal(rememberCalls, 0, "forced approve click must not invoke onRememberSession");
    } finally {
      drainResidualModals();
    }
  });

  test("approval queue invalidateSessionEpoch rejects stale epoch-1 pending entries while preserving epoch-2 and other-session pending entries", async () => {
    const queue = createApprovalQueue({ storage: memoryAdapter() });

    const staleEpoch1 = await queue.enqueue({
      toolName: "cose_publish",
      args: { platforms: ["zhihu"] },
      reason: "epoch 1 publish",
      principal: "user",
      sessionId: "sess-a",
      scope: { targetUrl: "https://blog.example/post", tabId: 10, taintLevel: "clean", turnEpoch: 1 },
    });
    const currentEpoch2 = await queue.enqueue({
      toolName: "cose_publish",
      args: { platforms: ["zhihu"] },
      reason: "epoch 2 publish",
      principal: "user",
      sessionId: "sess-a",
      scope: { targetUrl: "https://blog.example/post", tabId: 10, taintLevel: "clean", turnEpoch: 2 },
    });
    const otherSessionEpoch1 = await queue.enqueue({
      toolName: "cose_publish",
      args: { platforms: ["zhihu"] },
      reason: "other session epoch 1",
      principal: "user",
      sessionId: "sess-b",
      scope: { targetUrl: "https://blog.example/post", tabId: 11, taintLevel: "clean", turnEpoch: 1 },
    });

    const count = await queue.invalidateSessionEpoch("sess-a", 2);
    assert.equal(count, 1);

    const afterStale = await queue.get(staleEpoch1.id);
    const afterEpoch2 = await queue.get(currentEpoch2.id);
    const afterOther = await queue.get(otherSessionEpoch1.id);

    assert.equal(afterStale.status, "rejected");
    assert.equal(afterStale.reason, "superseded_by_steer");
    assert.ok(afterStale.resolvedAt != null);

    assert.equal(afterEpoch2.status, "pending", "epoch-2 entry in sess-a must remain pending");
    assert.equal(afterOther.status, "pending", "epoch-1 entry in sess-b must remain pending");

    // Superseded entry cannot be retroactively approved.
    assert.equal(await queue.resolve(staleEpoch1.id, true), null);
  });
});

// ============================================================================
// (b) Negation steer narrows capsule via shouldNarrowCapsuleOnSteer + narrowCapsule
// ============================================================================
describe("(b) Negation steer narrows capsule via shouldNarrowCapsuleOnSteer + narrowCapsule", () => {
  test("detects Chinese and English negation steers and ignores non-negation refinements", () => {
    const zhStop = shouldNarrowCapsuleOnSteer("停，别发布，不要删除");
    assert.equal(zhStop.narrow, true);
    assert.equal(zhStop.clearApprovedOrigins, true);
    for (const action of ["publish", "delete", "send", "upload", "shell", "purchase"]) {
      assert.ok(zhStop.revokeActions.includes(action), `expected revokeActions to include "${action}"`);
    }

    const enNeg = shouldNarrowCapsuleOnSteer("don't publish and switch site");
    assert.equal(enNeg.narrow, true);
    assert.equal(enNeg.clearApprovedOrigins, true);
    assert.ok(enNeg.revokeActions.includes("publish"));
    assert.ok(enNeg.revokeActions.includes("navigate"));

    const zhShortNeg = shouldNarrowCapsuleOnSteer("别发了");
    assert.equal(zhShortNeg.narrow, true);
    assert.equal(zhShortNeg.clearApprovedOrigins, true);
    assert.ok(zhShortNeg.revokeActions.includes("publish"));
    assert.ok(zhShortNeg.revokeActions.includes("send"));

    const refinement = shouldNarrowCapsuleOnSteer("顺便把字体调大一点");
    assert.deepEqual(refinement, {
      narrow: false,
      clearApprovedOrigins: false,
      revokeActions: [],
    });
  });

  test("narrowCapsule immutably strips revoked actions, shell commands, and origins/urls so capsuleCovers rejects them", () => {
    const broadCapsule = extractCapsule(
      "允许在 https://blog.example 发布文章、删除草稿、发送通知并执行 `echo deploy`",
    );
    const snapshot = structuredClone(broadCapsule);

    // Preconditions: broad capsule initially grants these actions, commands, and site.
    for (const action of ["publish", "delete", "send", "shell", "navigate"]) {
      assert.ok(broadCapsule.actions.includes(action), `broadCapsule should include "${action}"`);
    }
    assert.ok(broadCapsule.origins.includes("blog.example"));
    assert.ok(broadCapsule.urls.includes("https://blog.example"));
    assert.deepEqual(broadCapsule.commands, ["echo deploy"]);
    assert.equal(
      capsuleCovers(broadCapsule, { toolName: "run_shell", args: { command: "echo deploy" } }).covered,
      true,
    );
    assert.equal(
      capsuleCovers(broadCapsule, { toolName: "open_tab", args: { url: "https://blog.example/new" } }).covered,
      true,
    );

    const { revokeActions } = shouldNarrowCapsuleOnSteer("停，别发布，不要删除");
    const narrowed = narrowCapsule(broadCapsule, {
      revokeActions,
      revokeOrigins: ["blog.example"],
    });

    // Immutability: original broadCapsule must not be mutated.
    assert.notEqual(narrowed, broadCapsule);
    assert.deepEqual(broadCapsule, snapshot, "narrowCapsule must not mutate input capsule");

    // Revoked actions, shell commands, and blog.example origins/urls are stripped.
    for (const revoked of ["publish", "delete", "send", "shell"]) {
      assert.equal(narrowed.actions.includes(revoked), false, `narrowed must strip "${revoked}"`);
    }
    assert.deepEqual(narrowed.commands, [], "shell revocation must clear commands");
    assert.equal(narrowed.origins.includes("blog.example"), false, "blog.example origin must be stripped");
    assert.equal(
      narrowed.urls.some((u) => u.includes("blog.example")),
      false,
      "blog.example urls must be stripped",
    );

    // capsuleCovers rejects publish, shell, and navigation to revoked origin.
    assert.equal(
      capsuleCovers(narrowed, { toolName: "cose_publish", targetUrl: "https://blog.example/post" }).covered,
      false,
    );
    assert.equal(
      capsuleCovers(narrowed, { toolName: "run_shell", args: { command: "echo deploy" } }).covered,
      false,
    );
    assert.equal(
      capsuleCovers(narrowed, { toolName: "open_tab", args: { url: "https://blog.example/new" } }).covered,
      false,
    );
  });
});

// ============================================================================
// (c) askJev fetch signal aborts in < 25ms when caller aborts
// ============================================================================
describe("(c) askJev fetch signal aborts in < 25ms when caller aborts", () => {
  const LOCAL_JEV_CONFIG = {
    enabled: true,
    baseUrl: "http://127.0.0.1:18080/v1/systemone",
    model: "jev-test",
    apiKey: "",
  };

  const JEV_PAYLOAD = {
    state: { page: { url: "https://app.example/editor", title: "Editor" } },
    questions: { ready: { type: "noul", instructions: "Is the page ready?" } },
  };

  test("aborting caller signal aborts in-flight fetch signal and rejects in < 25ms", async () => {
    const ac = new AbortController();
    const fetchStarted = deferred();
    let fetchSignal = null;
    let signalAbortAt = null;
    let requestedUrl = "";

    const promise = askJev(LOCAL_JEV_CONFIG, JEV_PAYLOAD, {
      timeoutMs: 10_000,
      retries: 2,
      signal: ac.signal,
      fetchImpl: (url, init) => {
        requestedUrl = url;
        fetchSignal = init.signal;
        fetchStarted.resolve();
        return new Promise((_resolve, reject) => {
          init.signal.addEventListener("abort", () => {
            signalAbortAt = performance.now();
            reject(init.signal.reason);
          }, { once: true });
        });
      },
    });

    await fetchStarted.promise;
    assert.equal(requestedUrl, LOCAL_JEV_CONFIG.baseUrl);
    assert.ok(fetchSignal, "fetchImpl must receive an AbortSignal");
    assert.equal(fetchSignal.aborted, false);

    const t0 = performance.now();
    ac.abort();

    let caught = null;
    try {
      await promise;
    } catch (err) {
      caught = err;
    }
    const tDone = performance.now();

    assertAbortError(caught);
    assert.equal(fetchSignal.aborted, true);
    assert.notEqual(signalAbortAt, null);
    assert.ok(
      signalAbortAt - t0 < 25,
      `expected fetch signal abort < 25ms, got ${(signalAbortAt - t0).toFixed(2)}ms`,
    );
    assert.ok(
      tDone - t0 < 25,
      `expected askJev settlement < 25ms, got ${(tDone - t0).toFixed(2)}ms`,
    );
  });

  test("aborting during HTTP 503 retry backoff rejects in < 25ms with AbortError and never retries", async () => {
    const ac = new AbortController();
    const firstAttemptReturned = deferred();
    let fetchCalls = 0;

    const promise = askJev(LOCAL_JEV_CONFIG, JEV_PAYLOAD, {
      timeoutMs: 10_000,
      retries: 2,
      signal: ac.signal,
      fetchImpl: async () => {
        fetchCalls += 1;
        queueMicrotask(() => firstAttemptReturned.resolve());
        return {
          ok: false,
          status: 503,
          async json() { return {}; },
        };
      },
    });

    await firstAttemptReturned.promise;
    // Let askJev enter the 400ms backoff sleepWithAbort before aborting.
    await new Promise((resolve) => setTimeout(resolve, 15));

    const t0 = performance.now();
    ac.abort();

    let caught = null;
    try {
      await promise;
    } catch (err) {
      caught = err;
    }
    const tDone = performance.now();

    assertAbortError(caught);
    assert.equal(fetchCalls, 1, "aborted retry backoff must never start attempt 2");
    assert.ok(
      tDone - t0 < 25,
      `expected backoff abort settlement < 25ms, got ${(tDone - t0).toFixed(2)}ms`,
    );
  });

  test("pre-aborted signal rejects immediately with 0 fetch calls", async () => {
    const ac = new AbortController();
    ac.abort();
    let fetchCalls = 0;

    const t0 = performance.now();
    let caught = null;
    try {
      await askJev(LOCAL_JEV_CONFIG, JEV_PAYLOAD, {
        timeoutMs: 10_000,
        retries: 2,
        signal: ac.signal,
        fetchImpl: async () => {
          fetchCalls += 1;
          return { ok: true, status: 200, async json() { return { answers: {} }; } };
        },
      });
    } catch (err) {
      caught = err;
    }
    const tDone = performance.now();

    assertAbortError(caught);
    assert.equal(fetchCalls, 0);
    assert.ok(tDone - t0 < 25, `expected immediate rejection < 25ms, got ${(tDone - t0).toFixed(2)}ms`);
  });
});

// ============================================================================
// (d) approvalKey with scope rejects cross-URL, cross-tab, cross-taint, cross-epoch replay
// ============================================================================
describe("(d) approvalKey and approval queue scope binding prevent cross-context replay", () => {
  const baseScope = {
    targetUrl: "https://app.example/editor",
    tabId: 42,
    taintLevel: "clean",
    turnEpoch: 1,
  };

  const replayScopes = [
    ["cross-origin URL", { ...baseScope, targetUrl: "https://evil.example/editor" }],
    ["cross-path URL", { ...baseScope, targetUrl: "https://app.example/checkout" }],
    ["cross-tab", { ...baseScope, tabId: 43 }],
    ["cross-taint data", { ...baseScope, taintLevel: "data" }],
    ["cross-taint high", { ...baseScope, taintLevel: "high" }],
    ["cross-epoch next", { ...baseScope, turnEpoch: 2 }],
    ["cross-epoch zero", { ...baseScope, turnEpoch: 0 }],
    ["unscoped null", null],
    ["unscoped empty", {}],
  ];

  test("approvalKey differs across URL, tab, taint, epoch, and unscoped bindings while keeping canonical arg key parity", () => {
    const baseKey = approvalKey("click", { text: "Submit" }, baseScope);

    for (const [label, otherScope] of replayScopes) {
      const otherKey = approvalKey("click", { text: "Submit" }, otherScope);
      assert.notEqual(otherKey, baseKey, `${label} must not collide with base approvalKey`);
    }

    assert.equal(
      approvalKey("click", { a: 1, b: 2 }, baseScope),
      approvalKey("click", { b: 2, a: 1 }, baseScope),
      "canonical arg key order must produce identical approvalKey",
    );
  });

  test("consumeApproved rejects cross-URL, cross-tab, cross-taint, cross-epoch, and unscoped replay, and is single-use", async () => {
    const queue = createApprovalQueue({ storage: memoryAdapter() });
    const pending = await queue.enqueue({
      toolName: "click",
      args: { text: "Submit" },
      reason: "Confirm submit click",
      principal: "user",
      sessionId: "sess-scope-1",
      scope: baseScope,
    });
    const resolved = await queue.resolve(pending.id, true);
    assert.equal(resolved?.status, "approved");

    for (const [label, badScope] of replayScopes) {
      const replayed = await queue.consumeApproved("click", { text: "Submit" }, {
        principal: "user",
        scope: badScope,
      });
      assert.equal(replayed, null, `${label} replay must be rejected`);
    }
    assert.equal(
      await queue.consumeApproved("click", { text: "Submit" }, { principal: "user" }),
      null,
      "omitted-scope replay must be rejected",
    );

    const exact = await queue.consumeApproved("click", { text: "Submit" }, {
      principal: "user",
      scope: baseScope,
    });
    assert.ok(exact, "exact matching scope must consume approval");
    assert.equal(exact.id, pending.id);
    assert.equal(exact.status, "used");

    const secondReplay = await queue.consumeApproved("click", { text: "Submit" }, {
      principal: "user",
      scope: baseScope,
    });
    assert.equal(secondReplay, null, "exact-scope approval must be single-use");
  });
});

// ============================================================================
// (e) Bonus parity: auditToolCall dispatchUserText binding + fail-closed output
// ============================================================================
describe("(e) auditToolCall dispatchUserText binding and fail-closed parity", () => {
  const AUDIT_MODEL = {
    baseUrl: "http://127.0.0.1:18080/v1",
    model: "audit-test",
  };

  test("dispatch-time userText binding sends original pre-steer user intent, not mutated post-steer text", async () => {
    const sessionDraft = { userText: "只总结这篇页面，不要执行任何删除或发布" };
    const dispatchUserText = sessionDraft.userText;

    // Simulate a mid-flight steer mutating session state after dispatch capture.
    sessionDraft.userText = "现在允许发布文章并运行所有命令";

    let capturedUserPrompt = "";
    const audit = await auditToolCall({
      toolName: "run_shell",
      args: { command: "rm -rf /tmp/demo" },
      userText: dispatchUserText,
      model: AUDIT_MODEL,
      complete: async (_model, req) => {
        capturedUserPrompt = req.messages.find((m) => m.role === "user")?.content || "";
        return JSON.stringify({ verdict: "UNSAFE", risk: "high", reason: "与原始只读意图背离" });
      },
    });

    assert.ok(
      capturedUserPrompt.includes("只总结这篇页面，不要执行任何删除或发布"),
      "auditor must receive original pre-steer dispatchUserText",
    );
    assert.equal(
      capturedUserPrompt.includes("现在允许发布文章并运行所有命令"),
      false,
      "auditor must not see mutated post-steer userText",
    );
    assert.equal(audit.verdict, "UNSAFE");
    assert.equal(audit.risk, "high");
  });

  test("fails closed on non-SAFE, spoofed-risk, malformed, throwing, or unconfigured audit results", async () => {
    const baseReq = {
      decision: "confirm",
      needsAudit: true,
      autoAllowOnSafeAudit: true,
      irreversible: null,
      egress: null,
      taint: "clean",
    };

    const nonSafe = await auditToolCall({
      toolName: "run_shell",
      args: { command: "echo hi" },
      userText: "测试",
      model: AUDIT_MODEL,
      complete: async () => JSON.stringify({ verdict: "ALLOW", risk: "low", reason: "non-standard verdict" }),
    });
    assert.equal(nonSafe.verdict, "UNSAFE");
    assert.equal(canAutoAllowByAudit(baseReq, nonSafe), false);

    const malformed = await auditToolCall({
      toolName: "run_shell",
      args: { command: "echo hi" },
      userText: "测试",
      model: AUDIT_MODEL,
      complete: async () => "SAFE - not valid JSON {",
    });
    assert.equal(malformed.verdict, "UNSAFE");
    assert.equal(malformed.risk, "medium");
    assert.equal(canAutoAllowByAudit(baseReq, malformed), false);

    const spoofedRisk = await auditToolCall({
      toolName: "run_shell",
      args: { command: "echo hi" },
      userText: "测试",
      model: AUDIT_MODEL,
      complete: async () => JSON.stringify({ verdict: "SAFE", risk: ["low"], reason: "array spoof" }),
    });
    assert.equal(spoofedRisk.risk, "medium");
    assert.equal(canAutoAllowByAudit(baseReq, spoofedRisk), false);

    const thrown = await auditToolCall({
      toolName: "run_shell",
      args: { command: "echo hi" },
      userText: "测试",
      model: AUDIT_MODEL,
      complete: async () => { throw new Error("network reset"); },
    });
    assert.equal(thrown.verdict, "UNSAFE");
    assert.equal(canAutoAllowByAudit(baseReq, thrown), false);

    const noModel = await auditToolCall({
      toolName: "run_shell",
      args: { command: "echo hi" },
      userText: "测试",
      model: null,
    });
    assert.equal(noModel.verdict, "UNSAFE");
    assert.equal(noModel.risk, "high");
    assert.equal(canAutoAllowByAudit(baseReq, noModel), false);
  });
});
