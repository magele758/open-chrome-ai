import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  buildOpcOpportunityPayload,
  buildZoomMessageBody,
  runPatrol,
} from "./patrol-opc-os.mjs";

const tests = [];
function test(name, fn) {
  tests.push({ name, fn });
}

function tempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), "pl-patrol-test-"));
}

test("buildOpcOpportunityPayload rejects non-code incidents and satisfies OPC OS schema limits", () => {
  assert.throws(() => buildOpcOpportunityPayload({ fingerprint: "PL-TTS-INFRA-01", class: "infra" }), /non-code/);
  assert.throws(() => buildOpcOpportunityPayload({ fingerprint: "PL-WIN-AUTH-01", class: "auth" }), /non-code/);

  const payload = buildOpcOpportunityPayload({
    fingerprint: "PL-WIN-MISMATCH-01",
    class: "code",
    severity: "high",
    component: "research-window",
    errorCode: "PL-WIN-MISMATCH-01",
    title: "Stale windowId on moved Full-Tab",
    count: 3,
    allowedPaths: ["extension/sidepanel/session.js", "extension/sidepanel/app.js"],
    suggestedVerifyCommand: "node extension/tools/test_panel_sender.mjs",
    sampleEvents: [{ event: "research_window.denied", errorCode: "WINDOW_SCOPE", message: "Bearer secret-token-999" }],
  }, {
    now: Date.parse("2026-12-08T06:00:00Z"),
    specFile: "/tmp/PL-WIN-MISMATCH-01.json",
    probes: { mediaHelper: { ok: true, status: 200 }, asr: { configured: true, ok: true, status: 200 }, tts: { configured: true, ok: true, status: 200 } },
  });

  assert.equal(payload.project, "PageLens");
  assert.equal(payload.kind, "issue");
  assert.equal(payload.pipeline, "quick");
  assert.equal(payload.sourceId, "pagelens-obs/PL-WIN-MISMATCH-01/2026-12-08");
  assert.ok(payload.title.length <= 200);
  assert.ok(payload.rationale.length <= 1000);
  assert.ok(payload.evidence.length >= 1 && payload.evidence.length <= 8);
  assert.ok(payload.evidence.every((item) => item.length >= 1 && item.length <= 360));
  assert.equal(payload.impact, 4);
  assert.ok(!JSON.stringify(payload).includes("secret-token-999"));
});

test("runPatrol pushes code to Opportunity + Zoom approval, infra/auth to Zoom alert only, and honors cooldown + circuit breaker", async () => {
  const dir = tempDir();
  try {
    const eventsDir = path.join(dir, "events");
    const specDir = path.join(dir, "specs");
    const statePath = path.join(dir, "patrol-state.json");
    fs.mkdirSync(eventsDir, { recursive: true });
    const now = Date.parse("2026-12-08T06:00:00Z");
    const iso = new Date(now - 60_000).toISOString();
    fs.writeFileSync(path.join(eventsDir, "events-2026-12-08.jsonl"), [
      JSON.stringify({ time: iso, event: "tts.failed", level: "error", component: "tts", errorCode: "TTS_UNREACHABLE", message: "无法连接 Index-TTS" }),
      JSON.stringify({ time: iso, event: "research_window.denied", level: "warn", component: "research-window", errorCode: "WINDOW_SCOPE", sameDocument: true, hasTab: true, boundWindowId: 12, msgWindowId: 10 }),
      JSON.stringify({ time: iso, event: "window_mail.denied", level: "warn", component: "window-mail", errorCode: "WINDOW_SCOPE", sameDocument: false, hasTab: true, boundWindowId: 12, fromWindowId: 99 }),
    ].join("\n") + "\n");

    const calls = [];
    const mockOpc = (cliArgs, { stdin }) => {
      calls.push({ cliArgs, stdin });
      if (cliArgs[0] === "opportunity" && cliArgs[1] === "add") {
        return { id: "opp-1", project: JSON.parse(stdin).project };
      }
      if (cliArgs[0] === "start") {
        return { id: `task-${calls.length}` };
      }
      if (cliArgs[0] === "ask" || cliArgs[0] === "update") {
        return { id: `msg-${calls.length}` };
      }
      throw new Error(`unexpected opc call: ${cliArgs.join(" ")}`);
    };

    const res1 = await runPatrol({
      eventsDir,
      helperLogPath: path.join(dir, "missing.log"),
      probe: false,
      statePath,
      specDir,
      repoPath: dir,
      runOpcOs: mockOpc,
      now,
    });

    assert.equal(res1.ok, true);
    assert.equal(res1.incidentCount, 3);
    assert.equal(res1.pushed.length, 3);

    // Exactly ONE opportunity created (ONLY for code incident PL-WIN-MISMATCH-01!)
    const oppCalls = calls.filter((c) => c.cliArgs[0] === "opportunity");
    assert.equal(oppCalls.length, 1);
    const oppBody = JSON.parse(oppCalls[0].stdin);
    assert.equal(oppBody.sourceId, "pagelens-obs/PL-WIN-MISMATCH-01/2026-12-08");

    // Exactly ONE approval ask (for code), TWO update alerts (for infra + auth)
    const askCalls = calls.filter((c) => c.cliArgs[0] === "ask");
    const updateCalls = calls.filter((c) => c.cliArgs[0] === "update");
    assert.equal(askCalls.length, 1);
    assert.ok(askCalls[0].cliArgs.includes("--approval"));
    assert.equal(updateCalls.length, 2);

    // Spec file written for code incident ONLY
    assert.ok(fs.existsSync(path.join(specDir, "PL-WIN-MISMATCH-01.json")));
    assert.equal(fs.existsSync(path.join(specDir, "PL-TTS-INFRA-01.json")), false);

    // Second run 15 minutes later hits cooldown -> ZERO OPC OS calls!
    const callCountAfterRun1 = calls.length;
    const res2 = await runPatrol({
      eventsDir,
      helperLogPath: path.join(dir, "missing.log"),
      probe: false,
      statePath,
      specDir,
      repoPath: dir,
      runOpcOs: mockOpc,
      now: now + 15 * 60_000,
    });
    assert.equal(res2.ok, true);
    assert.equal(res2.pushed.length, 0);
    assert.equal(res2.skipped.length, 3);
    assert.equal(calls.length, callCountAfterRun1);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("runPatrol does not advance state when OPC OS push fails (retries next cycle) and stays silent when healthy", async () => {
  const dir = tempDir();
  try {
    const eventsDir = path.join(dir, "events");
    const statePath = path.join(dir, "patrol-state.json");
    const specDir = path.join(dir, "specs");
    fs.mkdirSync(eventsDir, { recursive: true });
    const now = Date.parse("2026-12-08T06:00:00Z");

    // Healthy -> 0 events, 0 OPC OS calls, no state file written
    let opcCalled = 0;
    const healthy = await runPatrol({
      eventsDir,
      helperLogPath: path.join(dir, "missing.log"),
      probe: false,
      statePath,
      specDir,
      runOpcOs: () => { opcCalled += 1; return {}; },
      now,
    });
    assert.equal(healthy.ok, true);
    assert.equal(healthy.pushed.length, 0);
    assert.equal(opcCalled, 0);
    assert.equal(fs.existsSync(statePath), false);

    // Write an incident, make OPC OS fail -> error reported, state NOT advanced
    fs.writeFileSync(path.join(eventsDir, "events-2026-12-08.jsonl"), `${JSON.stringify({
      time: new Date(now - 30_000).toISOString(),
      event: "tts.failed",
      errorCode: "TTS_UNREACHABLE",
      message: "down",
    })}\n`);
    const failedRun = await runPatrol({
      eventsDir,
      helperLogPath: path.join(dir, "missing.log"),
      probe: false,
      statePath,
      specDir,
      runOpcOs: () => { throw new Error("connection refused"); },
      now,
    });
    assert.equal(failedRun.ok, false);
    assert.equal(failedRun.errors.length, 1);
    assert.equal(failedRun.pushed.length, 0);
    assert.equal(fs.existsSync(statePath), false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("runPatrol dry-run never invokes OPC OS or writes state/spec files", async () => {
  const dir = tempDir();
  try {
    const eventsDir = path.join(dir, "events");
    const statePath = path.join(dir, "patrol-state.json");
    const specDir = path.join(dir, "specs");
    fs.mkdirSync(eventsDir, { recursive: true });
    const now = Date.parse("2026-12-08T06:00:00Z");
    fs.writeFileSync(path.join(eventsDir, "events-2026-12-08.jsonl"), `${JSON.stringify({
      time: new Date(now - 10_000).toISOString(),
      event: "tts.failed",
      errorCode: "TTS_BAD_AUDIO",
      message: "配音时长无效",
    })}\n`);

    let opcCalled = 0;
    const res = await runPatrol({
      eventsDir,
      helperLogPath: path.join(dir, "missing.log"),
      probe: false,
      statePath,
      specDir,
      dryRun: true,
      runOpcOs: () => { opcCalled += 1; return {}; },
      now,
    });
    assert.equal(res.ok, true);
    assert.equal(res.dryRun, true);
    assert.equal(res.pushed.length, 1);
    assert.equal(res.pushed[0].wouldCreateOpportunity, true);
    assert.equal(opcCalled, 0);
    assert.equal(fs.existsSync(statePath), false);
    assert.equal(fs.existsSync(specDir), false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("buildZoomMessageBody includes voice-contract guardrail for code and operator notice for infra", () => {
  const codeBody = buildZoomMessageBody({
    fingerprint: "PL-TTS-AUDIO-01",
    class: "code",
    severity: "high",
    component: "tts",
    errorCode: "TTS_BAD_AUDIO",
    count: 2,
    allowedPaths: ["extension/lib/tts.js"],
    suggestedVerifyCommand: "node extension/tools/test_voice_contract.mjs",
    sampleEvents: [],
  }, { opportunity: { id: "opp-9", project: "PageLens" }, specFile: "/tmp/spec.json" });
  assert.match(codeBody, /test_voice_contract\.mjs/);
  assert.match(codeBody, /opp-9/);

  const infraBody = buildZoomMessageBody({
    fingerprint: "PL-TTS-INFRA-01",
    class: "infra",
    severity: "critical",
    component: "tts",
    errorCode: "TTS_UNREACHABLE",
    count: 1,
    recommendedAction: "notify only; do not patch code",
    sampleEvents: [],
  });
  assert.match(infraBody, /仅通知，不自动改代码/);
});

let failed = 0;
for (const entry of tests) {
  try {
    await entry.fn();
    console.log(`PASS ${entry.name}`);
  } catch (err) {
    failed += 1;
    console.error(`FAIL ${entry.name}`);
    console.error(err?.stack || err);
  }
}
if (failed) {
  console.error(`${failed} failed, ${tests.length - failed} passed`);
  process.exit(1);
}
console.log(`ALL PASS (${tests.length})`);
