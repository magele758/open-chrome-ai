#!/usr/bin/env node
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { planDispatches } from "./dispatch-loop.mjs";
import { evaluateLiveE2eOutput } from "./live-e2e-gate.mjs";
import { buildHflowSpec, loadEvents, probeEndpoints, triageEvents } from "./triage.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const tests = [];
const test = (name, fn) => tests.push({ name, fn });

function tempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), "pagelens-obs-"));
}

function findIncident(incidents, fingerprint) {
  return incidents.find((incident) => incident.fingerprint === fingerprint);
}

function assertNoCodeSpec(incident) {
  assert.notEqual(incident.class, "code");
  assert.deepEqual(incident.allowedPaths, []);
  assert.throws(() => buildHflowSpec(incident, { repoPath: "/repo" }), /refuses class/);
}

const CLEAN_REPORT = `
===== REPORT =====
first dub audio: 3.2s
video advanced: 120.0s in 130.0s after first play; paused 1.0s (0.8%)
video played through undubbed speech: 0.0s
dub audio started >1s after its source time: 0/10
pauses>=1s: 0, longest 0.0s
distinct TTS voice references: 2, requests WITHOUT reference: 0, lines with own-audio emotion reference: 1
lines shown: 10, dub audio played: 10, original-audio fallback: 0
sample: 12s 你好 (1.2s/1.4s)
`;

test("loadEvents skips malformed lines, redacts secrets, and parses helper logs", () => {
  const dir = tempDir();
  try {
    const eventsDir = path.join(dir, "events");
    fs.mkdirSync(eventsDir);
    fs.writeFileSync(path.join(eventsDir, "events-2026-12-08.jsonl"), [
      "{not json",
      "",
      JSON.stringify({
        event: "tts.failed",
        errorCode: "TTS_BAD_AUDIO",
        time: "2026-12-08T00:00:00.000Z",
        apiKey: "sk-should-not-leak",
        message: "bad audio Bearer abcdef",
      }),
    ].join("\n"));
    fs.writeFileSync(path.join(dir, "notes.txt"), "{\"event\":\"ignore.me\"}\n");
    const helper = path.join(dir, "helper.log");
    fs.writeFileSync(helper, [
      "PageLens media helper ready",
      JSON.stringify({ event: "media.cache-hit", message: "hit" }),
      "{broken",
    ].join("\n"));
    const events = loadEvents({
      eventsDir,
      helperLogPath: helper,
      debugJsonPath: path.join(dir, "missing.json"),
      sinceMs: 0,
      now: Date.parse("2026-12-08T01:00:00.000Z"),
    });
    assert.equal(events.length, 2);
    assert.equal(events[0].errorCode, "TTS_BAD_AUDIO");
    assert.equal(events[0].apiKey, "[redacted]");
    assert.match(events[0].message, /Bearer \[redacted\]/);
    assert.doesNotMatch(JSON.stringify(events), /sk-should-not-leak/);
    assert.equal(events[1].component, "media-helper");
    assert.equal(events[1].source, "media-helper");

    const recent = loadEvents({
      eventsDir,
      helperLogPath: path.join(dir, "no-helper.log"),
      sinceMs: 60 * 1000,
      now: Date.parse("2026-12-08T03:00:00.000Z"),
    });
    assert.equal(recent.length, 0);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("empty debug session becomes a telemetry gap", () => {
  const dir = tempDir();
  try {
    const debugFile = path.join(dir, "debug.json");
    fs.writeFileSync(debugFile, JSON.stringify({ session: "sess-1", entries: [] }));
    const events = loadEvents({
      eventsDir: path.join(dir, "none"),
      helperLogPath: path.join(dir, "none.log"),
      debugJsonPath: debugFile,
      sinceMs: 0,
    });
    assert.equal(events.length, 0);
    assert.equal(events.meta.debugHadSessions, true);
    const incidents = triageEvents(events, { debugHadSessions: true });
    assert.equal(incidents.length, 1);
    assert.equal(incidents[0].class, "telemetry_gap");
    assert.equal(incidents[0].fingerprint, "PL-TELEMETRY-GAP-01");
    assertNoCodeSpec(incidents[0]);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("probeEndpoints checks health URLs and never returns API keys", async () => {
  const dir = tempDir();
  try {
    const settings = path.join(dir, "settings.json");
    fs.writeFileSync(settings, JSON.stringify({
      asr: { baseUrl: "http://asr.example:8002/v1", apiKey: "super-secret-asr-key" },
      tts: { baseUrl: "http://user:pass@tts.example:7860/gradio_api", apiKey: "super-secret-tts-key" },
    }));
    const seen = [];
    const fetchImpl = async (url) => {
      seen.push(String(url));
      return { status: 200 };
    };
    const probes = await probeEndpoints({
      settingsPath: settings,
      mediaHelperUrl: "http://127.0.0.1:18789",
      fetchImpl,
    });
    assert.deepEqual(seen.sort(), [
      "http://127.0.0.1:18789/health",
      "http://asr.example:8002/health",
      "http://tts.example:7860/gradio_api/info",
    ].sort());
    assert.equal(probes.mediaHelper.ok, true);
    assert.equal(probes.asr.configured, true);
    assert.equal(probes.asr.ok, true);
    assert.equal(probes.tts.configured, true);
    const dumped = JSON.stringify(probes);
    assert.doesNotMatch(dumped, /super-secret/);
    assert.doesNotMatch(dumped, /user:pass/);
    assert.equal(probes.asr.status, 200);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("Win4090 TTS unreachable is infra and cannot emit a code spec", () => {
  const incidents = triageEvents([
    {
      event: "tts.failed",
      errorCode: "TTS_UNREACHABLE",
      component: "tts",
      message: "Win4090 TTS connect ECONNREFUSED",
    },
  ], { probes: { tts: { configured: true, ok: false, status: null, error: "request_failed" } } });
  const incident = findIncident(incidents, "PL-TTS-INFRA-01");
  assert.ok(incident);
  assert.equal(incident.class, "infra");
  assertNoCodeSpec(incident);
  assert.equal(incidents.some((item) => item.class === "code"), false);

  const healthy = { probes: { tts: { configured: true, ok: true, status: 200, error: null } } };
  const unauthorized = triageEvents([
    { event: "tts.failed", errorCode: "TTS_FAILED", status: 401, message: "HTTP 401 unauthorized" },
  ], healthy);
  assert.equal(findIncident(unauthorized, "PL-TTS-AUTH-01").class, "auth");
  assert.equal(unauthorized.some((item) => item.class === "code"), false);
  assertNoCodeSpec(findIncident(unauthorized, "PL-TTS-AUTH-01"));

  const unavailable = triageEvents([
    { event: "tts.failed", errorCode: "TTS_FAILED", status: 503, message: "HTTP 503" },
  ], healthy);
  assert.equal(findIncident(unavailable, "PL-TTS-INFRA-01").class, "infra");
  assert.equal(unavailable.some((item) => item.class === "code"), false);
  assertNoCodeSpec(findIncident(unavailable, "PL-TTS-INFRA-01"));
});

test("TTS bad audio with a healthy endpoint is code", () => {
  const incidents = triageEvents([
    { event: "tts.failed", errorCode: "TTS_BAD_AUDIO", message: "wav header missing" },
  ], { probes: { tts: { configured: true, ok: true, status: 200, error: null } } });
  const incident = findIncident(incidents, "PL-TTS-AUDIO-01");
  assert.equal(incident.class, "code");
  assert.deepEqual(incident.allowedPaths, ["extension/lib/tts.js", "extension/lib/planned-interpret.js"]);
  const spec = buildHflowSpec(incident, { repoPath: "/repo/pagelens" });
  assert.equal(spec.isolation, "worktree");
  assert.deepEqual(spec.closeout_policy, { mode: "manual", require_approval: true });
  assert.match(spec.verify_command, /node extension\/tools\/test_voice_contract\.mjs/);
  assert.match(spec.description, /red-test-first/);
  assert.match(spec.description, /Do not edit extension\/tools\/test_voice_contract\.mjs/);
  assert.match(spec.description, /Do not weaken auth guards/);
  assert.equal(spec.qaPolicy.forbidWeakeningAuthGuards, true);
  assert.ok(!spec.allowedPaths.includes("extension/tools/test_voice_contract.mjs"));
});

test("ASR zero-span follows probe health and auth status", () => {
  const zero = [
    { event: "asr.empty_span", errorCode: "ASR_ZERO_SPAN", message: "zero span" },
    { event: "asr.empty_span", message: "empty again" },
  ];
  const healthy = triageEvents(zero, { probes: { asr: { configured: true, ok: true, status: 200 } } });
  assert.equal(findIncident(healthy, "PL-ASR-ZERO-01").class, "code");

  const dead = triageEvents(zero, { probes: { asr: { configured: true, ok: false, status: 503 } } });
  assert.equal(findIncident(dead, "PL-ASR-INFRA-01").class, "infra");
  assert.equal(findIncident(dead, "PL-ASR-ZERO-01"), undefined);
  assertNoCodeSpec(findIncident(dead, "PL-ASR-INFRA-01"));

  const denied = triageEvents([
    { event: "asr.error", status: 401, message: "401 unauthorized" },
  ], { probes: { asr: { configured: true, ok: true, status: 200 } } });
  assert.equal(findIncident(denied, "PL-ASR-AUTH-01").class, "auth");
  assertNoCodeSpec(findIncident(denied, "PL-ASR-AUTH-01"));

  const producer = triageEvents([
    { event: "asr.empty_span", errorCode: "ASR_EMPTY_SPAN", duration: 0, message: "empty" },
  ], { probes: { asr: { configured: true, ok: true, status: 200 } } });
  assert.equal(findIncident(producer, "PL-ASR-ZERO-01").class, "code");

  const skipped = triageEvents([
    { event: "asr.empty_span", errorCode: "ASR_EMPTY_SPAN", duration: 0.2, message: "short window" },
    { event: "asr.empty_span", errorCode: "ASR_WINDOW_SKIPPED", duration: 0.1, skipped: true },
  ], { probes: { asr: { configured: true, ok: true, status: 200 } } });
  assert.equal(findIncident(skipped, "PL-ASR-ZERO-01"), undefined);
  assert.equal(skipped.some((item) => item.class === "code"), false);
});

test("moved-tab window mismatch is code and a foreign sender is auth", () => {
  const incidents = triageEvents([
    {
      event: "research_window.denied",
      errorCode: "WINDOW_SCOPE",
      sameDocument: true,
      hasTab: true,
      boundWindowId: 7,
      msgWindowId: 9,
    },
    {
      event: "window_mail.denied",
      errorCode: "NOT_SIDE_PANEL",
      sameDocument: false,
      hasTab: false,
      boundWindowId: null,
      fromWindowId: 4,
    },
  ]);
  const bug = findIncident(incidents, "PL-WIN-MISMATCH-01");
  const auth = findIncident(incidents, "PL-WIN-AUTH-01");
  assert.equal(bug.class, "code");
  assert.deepEqual(bug.allowedPaths, [
    "extension/sidepanel/session.js",
    "extension/lib/panel-sender.js",
    "extension/sidepanel/app.js",
  ]);
  assert.equal(auth.class, "auth");
  assertNoCodeSpec(auth);

  const moved = triageEvents([{
    event: "research_window.denied",
    sameDocument: false,
    hasTab: true,
    boundWindowId: 10,
    msgWindowId: 11,
  }]);
  assert.equal(moved[0].fingerprint, "PL-WIN-AUTH-01");
  assert.equal(moved[0].class, "auth");
  assertNoCodeSpec(moved[0]);

  const unproven = triageEvents([
    { event: "research_window.denied", hasTab: true, boundWindowId: 3, msgWindowId: 4 },
    { event: "window_mail.denied", hasTab: true, boundWindowId: 8, fromWindowId: 9 },
  ]);
  assert.equal(unproven.some((item) => item.class === "code"), false);
  assert.equal(findIncident(unproven, "PL-WIN-AUTH-01").class, "auth");
});

test("storage.write_failed is a telemetry gap unless the quota is full", () => {
  const gap = triageEvents([{ event: "storage.write_failed", errorCode: "STORAGE_WRITE_FAILED", message: "idb put failed" }]);
  assert.equal(gap[0].fingerprint, "PL-IDB-WRITE-01");
  assert.equal(gap[0].class, "telemetry_gap");
  assert.deepEqual(gap[0].allowedPaths, []);
  assertNoCodeSpec(gap[0]);

  const quota = triageEvents([{
    event: "storage.write_failed",
    errorCode: "STORAGE_WRITE_FAILED",
    message: "QuotaExceededError",
  }]);
  assert.equal(quota[0].class, "infra");
  assert.equal(quota[0].fingerprint, "PL-IDB-QUOTA-01");
});

test("media helper yt-dlp login is infra and repeated analysis crashes are code", () => {
  const dir = tempDir();
  try {
    const helper = path.join(dir, "pagelens-media-helper.log");
    fs.writeFileSync(helper, `${JSON.stringify({
      event: "media.analysis-error",
      level: "error",
      tool: "yt-dlp",
      reason: "sign in / login check required",
      message: "yt-dlp login check failed",
    })}\n`);
    const events = loadEvents({
      eventsDir: path.join(dir, "empty"),
      helperLogPath: helper,
      sinceMs: 0,
    });
    const incidents = triageEvents(events, { probes: { mediaHelper: { ok: true, status: 200 } } });
    assert.equal(incidents[0].class, "infra");
    assert.equal(incidents[0].fingerprint, "PL-MEDIA-INFRA-01");
    assertNoCodeSpec(incidents[0]);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }

  const crashes = triageEvents([
    { event: "media.analysis-error", tool: "audio_analysis.py", message: "Traceback ZeroDivisionError in audio_analysis.py" },
    { event: "interpret.diarization_failed", message: "audio_analysis.py Traceback TypeError" },
  ], { probes: { mediaHelper: { ok: true, status: 200 } } });
  const code = findIncident(crashes, "PL-MEDIA-ANALYSIS-01");
  assert.equal(code.class, "code");
  assert.deepEqual(code.allowedPaths, ["tools/audio_analysis.py", "tools/media_helper.py"]);

  const down = triageEvents([
    { event: "transcript.helper-down", message: "fetch failed" },
  ], { probes: { mediaHelper: { ok: false, status: null, error: "request_failed" } } });
  assert.equal(down[0].class, "infra");
});

test("agent tool spikes split code bugs from single-tab debugger locks", () => {
  const fail = (ok, extra) => ({ event: "agent.tool", name: "read_page", ok, ...extra });
  const spike = triageEvents([
    fail(false, { message: "boom" }),
    fail(false, { message: "boom" }),
    fail(false, { message: "boom" }),
    fail(true, {}),
  ]);
  const code = findIncident(spike, "PL-TOOL-READ-PAGE-01");
  assert.equal(code.class, "code");
  assert.match(code.fingerprint, /\d/);
  assert.match(code.fingerprint, /-/);

  const busy = triageEvents([
    fail(false, { errorCode: "DEBUGGER_BUSY", tabId: 4 }),
    fail(false, { errorCode: "TIMEOUT", tabId: 4 }),
    fail(false, { errorCode: "TIMEOUT", tabId: 4 }),
  ]);
  assert.equal(findIncident(busy, "PL-TOOL-READ-PAGE-AUTH-01").class, "auth");
  assert.equal(findIncident(busy, "PL-TOOL-READ-PAGE-01"), undefined);

  const quiet = triageEvents([fail(false, { message: "once" }), fail(false, { message: "twice" })]);
  assert.equal(quiet.length, 0);
});

test("buildHflowSpec rejects infra and auth", () => {
  for (const klass of ["infra", "auth", "telemetry_gap"]) {
    assert.throws(
      () => buildHflowSpec({ class: klass, fingerprint: "PL-X-01", title: "no", allowedPaths: ["extension/lib/tts.js"] }, { repoPath: "/repo" }),
      /refuses class/,
    );
  }
});

test("live gate fails closed on RUN ERROR, missing dub, noReference, and dub_gap", () => {
  const runError = evaluateLiveE2eOutput({ exitCode: 0, stdout: `${CLEAN_REPORT}\nRUN ERROR: socket hang up`, stderr: "" });
  assert.equal(runError.passed, false);
  assert.ok(runError.reasons.includes("run_error"));

  const never = evaluateLiveE2eOutput({
    exitCode: 0,
    stdout: CLEAN_REPORT.replace("first dub audio: 3.2s", "first dub audio: NEVER"),
  });
  assert.equal(never.passed, false);
  assert.ok(never.reasons.includes("first_dub_never"));

  const noRef = evaluateLiveE2eOutput({
    exitCode: 0,
    stdout: `${CLEAN_REPORT}\nno-reference 1\nnoReference: 1`,
  });
  assert.equal(noRef.passed, false);
  assert.ok(noRef.reasons.includes("no_reference"));
  assert.ok(noRef.metrics.noReference > 0);

  const gap = evaluateLiveE2eOutput({
    exitCode: 0,
    stdout: `${CLEAN_REPORT}\ndub_gap reasons: tts-failed`,
  });
  assert.equal(gap.passed, false);
  assert.ok(gap.reasons.includes("dub_gap"));

  const fatal = evaluateLiveE2eOutput({
    exitCode: 0,
    stdout: CLEAN_REPORT,
    stderr: "UnhandledPromiseRejection: Error: boom\n    at run (live.js:1:1)",
  });
  assert.equal(fatal.passed, false);

  const short = evaluateLiveE2eOutput({ exitCode: 0, stdout: CLEAN_REPORT, minWatchSeconds: 200 });
  assert.equal(short.passed, false);
  assert.ok(short.reasons.includes("watch_too_short"));
});

test("live gate accepts a clean report and a long enough audio-only run", () => {
  const clean = evaluateLiveE2eOutput({ exitCode: 0, stdout: CLEAN_REPORT, stderr: "" });
  assert.equal(clean.passed, true);
  assert.deepEqual(clean.reasons, []);
  assert.equal(clean.metrics.noReference, 0);
  assert.equal(clean.metrics.firstDubSeconds, 3.2);

  const audio = `
first dub audio: 2.0s
pure audio: first segment 1.5s, segments 4, listened to 80.0s, stalled 0.0s
distinct TTS voice references: 1, requests WITHOUT reference: 0, lines with own-audio emotion reference: 0
lines shown: 4, dub audio played: 4, original-audio fallback: 0
`;
  const ok = evaluateLiveE2eOutput({ exitCode: 0, stdout: audio, audioOnly: true, minWatchSeconds: 100 });
  assert.equal(ok.passed, true, ok.reasons.join(","));
  assert.equal(ok.metrics.playedSeconds, 80);

  const pure = audio.replace("first dub audio: 2.0s", "first dub audio: NEVER");
  const pureOk = evaluateLiveE2eOutput({ exitCode: 0, stdout: pure, audioOnly: true, minWatchSeconds: 100 });
  assert.equal(pureOk.passed, true, pureOk.reasons.join(","));
  assert.equal(pureOk.metrics.firstDubSeconds, null);
  assert.equal(pureOk.metrics.firstSegmentSeconds, 1.5);
  const pureNever = evaluateLiveE2eOutput({
    exitCode: 0,
    stdout: pure.replace("first segment 1.5s", "first segment NEVER"),
    audioOnly: true,
  });
  assert.equal(pureNever.passed, false);
  assert.ok(pureNever.reasons.includes("first_segment_never"));

  const missing = evaluateLiveE2eOutput({ exitCode: 0, stdout: "===== REPORT =====\nlines shown: 0\n" });
  assert.equal(missing.passed, false);
  assert.ok(missing.reasons.includes("missing_first_playback"));
});

test("dispatch notifies infra and auth, breaks the code circuit, and honors cooldown", () => {
  const infra = {
    fingerprint: "PL-TTS-INFRA-01",
    class: "infra",
    severity: "critical",
    component: "tts",
    errorCode: "TTS_UNREACHABLE",
    title: "TTS endpoint unreachable",
    count: 1,
    recommendedAction: "notify only; do not patch code",
  };
  const auth = {
    fingerprint: "PL-WIN-AUTH-01",
    class: "auth",
    severity: "medium",
    title: "foreign sender",
    recommendedAction: "expected security denial; do not patch",
  };
  const code = triageEvents([{ event: "tts.failed", errorCode: "TTS_BAD_AUDIO" }], {
    probes: { tts: { ok: true, status: 200 } },
  })[0];
  const opts = { maxAttempts: 2, cooldownMs: 6 * 3600 * 1000, repoPath: "/repo/pagelens", specDir: "/tmp/pagelens-obs-specs" };

  const first = planDispatches([infra, auth], { ...opts, state: { fingerprints: {} }, now: 1_000 });
  assert.deepEqual(first.actions.map((action) => action.action), ["notify", "notify"]);
  assert.equal(first.actions.every((action) => action.channel === "inbox"), true);
  assert.equal(JSON.stringify(first.actions).includes("emit_hflow_spec"), false);
  assert.equal(JSON.stringify(first.actions).includes("closeout --apply"), false);

  const spammed = planDispatches([infra], { ...opts, state: first.state, now: 2_000 });
  assert.equal(spammed.actions[0].action, "skip_cooldown");
  assert.equal(spammed.state.fingerprints[infra.fingerprint].attempts, 0);

  const again = planDispatches([infra], { ...opts, state: first.state, now: 1_000 + opts.cooldownMs });
  assert.equal(again.actions[0].action, "notify");

  const firstCode = planDispatches([code], { ...opts, state: { fingerprints: {} }, now: 1_000 });
  assert.equal(firstCode.actions[0].action, "emit_hflow_spec");
  const cooled = planDispatches([code], { ...opts, state: firstCode.state, now: 2_000 });
  assert.equal(cooled.actions[0].action, "skip_cooldown");
  assert.equal(cooled.state.fingerprints[code.fingerprint].attempts, 1);
  const secondCode = planDispatches([code], { ...opts, state: firstCode.state, now: 1_000 + opts.cooldownMs });
  assert.equal(secondCode.actions[0].action, "emit_hflow_spec");
  assert.equal(secondCode.state.fingerprints[code.fingerprint].attempts, 2);
  const halted = planDispatches([code], { ...opts, state: secondCode.state, now: 1_000 + opts.cooldownMs * 3 });
  assert.equal(halted.actions[0].action, "halt_circuit_breaker");
  assert.equal(halted.actions[0].reason, "max_attempts_reached");
  assert.equal(halted.state.fingerprints[code.fingerprint].attempts, 2);
  assert.equal(secondCode.state.fingerprints[code.fingerprint].lastAction, "emit_hflow_spec");
  const planned = planDispatches([code], { ...opts, state: { fingerprints: {} }, now: 5_000 });
  assert.equal(planned.actions[0].spec.isolation, "worktree");
  assert.deepEqual(planned.actions[0].spec.closeout_policy, { mode: "manual", require_approval: true });
  assert.match(planned.actions[0].spec.verify_command, /node extension\/tools\/test_voice_contract\.mjs/);
  assert.match(planned.actions[0].nextCommands[0], /^hflow decompose --spec-file /);
  assert.match(planned.actions[0].nextCommands[1], /^hflow audit --spec-file /);
  assert.equal(planned.actions[0].nextCommands[2], "plannotator review --gate --json");
  assert.equal(planned.actions[0].nextCommands.some((command) => /closeout --apply/.test(command)), false);

  const frozen = { fingerprints: {} };
  planDispatches([code], { ...opts, state: frozen, now: 0 });
  assert.deepEqual(frozen, { fingerprints: {} });
});

test("triage CLI json and emit-hflow-spec stay offline and skip non-code specs", () => {
  const dir = tempDir();
  try {
    const eventsDir = path.join(dir, "events");
    fs.mkdirSync(eventsDir);
    fs.writeFileSync(path.join(eventsDir, "events-2026-12-08.jsonl"), [
      JSON.stringify({ event: "tts.failed", errorCode: "TTS_UNREACHABLE", time: "2026-12-08T00:00:00.000Z" }),
      JSON.stringify({ event: "tts.failed", errorCode: "TTS_BAD_AUDIO", time: "2026-12-08T00:01:00.000Z" }),
    ].join("\n"));
    const emitDir = path.join(dir, "specs");
    const result = spawnSync(process.execPath, [
      path.join(here, "triage.mjs"),
      "--events-dir", eventsDir,
      "--helper-log", path.join(dir, "missing.log"),
      "--since-minutes", "0",
      "--json",
      "--emit-hflow-spec", emitDir,
    ], { encoding: "utf8" });
    assert.equal(result.status, 0, result.stderr);
    const payload = JSON.parse(result.stdout);
    assert.equal(payload.eventCount, 2);
    assert.ok(payload.incidents.some((incident) => incident.fingerprint === "PL-TTS-INFRA-01" && incident.class === "infra"));
    assert.ok(payload.incidents.some((incident) => incident.class === "code"));
    const files = fs.readdirSync(emitDir);
    assert.deepEqual(files, ["PL-TTS-AUDIO-01.json"]);
    const spec = JSON.parse(fs.readFileSync(path.join(emitDir, files[0]), "utf8"));
    assert.equal(spec.isolation, "worktree");
    assert.equal(spec.closeout_policy.require_approval, true);
    assert.match(spec.verify_command, /test_voice_contract\.mjs/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("loadEvents keeps newer incidents when a daily file exceeds the read cap", () => {
  const dir = tempDir();
  try {
    const eventsDir = path.join(dir, "events");
    fs.mkdirSync(eventsDir);
    const oldLine = JSON.stringify({ event: "tts.failed", errorCode: "TTS_OLD", message: "old" });
    const fresh = JSON.stringify({ event: "tts.failed", errorCode: "TTS_BAD_AUDIO", message: "fresh" });
    fs.writeFileSync(path.join(eventsDir, "events-2026-12-08.jsonl"), `${oldLine}\n${"x".repeat(400)}\n${fresh}\n`);
    const events = loadEvents({
      eventsDir,
      helperLogPath: path.join(dir, "missing.log"),
      sinceMs: 0,
      maxFileBytes: 180,
    });
    assert.ok(events.some((event) => event.errorCode === "TTS_BAD_AUDIO"));
    assert.equal(events.some((event) => event.errorCode === "TTS_OLD"), false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("dispatch CLI dry-run writes nothing", () => {
  const dir = tempDir();
  try {
    const incidents = path.join(dir, "incidents.json");
    fs.writeFileSync(incidents, JSON.stringify([{
      fingerprint: "PL-TTS-INFRA-01",
      class: "infra",
      severity: "critical",
      title: "down",
      recommendedAction: "notify only; do not patch code",
    }]));
    const state = path.join(dir, "state.json");
    const result = spawnSync(process.execPath, [
      path.join(here, "dispatch-loop.mjs"),
      "--incidents", incidents,
      "--state", state,
      "--repo", dir,
    ], { encoding: "utf8" });
    assert.equal(result.status, 0, result.stderr);
    const plan = JSON.parse(result.stdout);
    assert.equal(plan.dryRun, true);
    assert.equal(plan.wroteState, false);
    assert.equal(plan.actions[0].action, "notify");
    assert.equal(fs.existsSync(state), false);
    assert.doesNotMatch(result.stdout, /closeout --apply/);

    const code = triageEvents([{ event: "tts.failed", errorCode: "TTS_BAD_AUDIO" }], {
      probes: { tts: { ok: true, status: 200 } },
    })[0];
    fs.writeFileSync(incidents, JSON.stringify([code]));
    const emitDir = path.join(dir, "specs");
    const blocked = spawnSync(process.execPath, [
      path.join(here, "dispatch-loop.mjs"),
      "--incidents", incidents,
      "--state", state,
      "--emit-dir", emitDir,
      "--write-state",
      "--dry-run",
      "--max-attempts", "9",
      "--repo", dir,
    ], { encoding: "utf8" });
    assert.equal(blocked.status, 0, blocked.stderr);
    const blockedPlan = JSON.parse(blocked.stdout);
    assert.equal(blockedPlan.dryRun, true);
    assert.equal(blockedPlan.wroteState, false);
    assert.equal(fs.existsSync(state), false);
    assert.equal(fs.existsSync(emitDir), false);

    const dispatch = path.join(here, "dispatch-loop.mjs");
    const run = (now, extra = []) => spawnSync(process.execPath, [
      dispatch,
      "--incidents", incidents,
      "--state", state,
      "--emit-dir", emitDir,
      "--cooldown-ms", "0",
      "--repo", dir,
      "--now", String(now),
      ...extra,
    ], { encoding: "utf8" });
    const first = run(1000, ["--max-attempts", "99"]);
    assert.equal(first.status, 0, first.stderr);
    const firstPlan = JSON.parse(first.stdout);
    assert.equal(firstPlan.dryRun, false);
    assert.equal(firstPlan.wroteState, true);
    assert.equal(firstPlan.actions[0].action, "emit_hflow_spec");
    assert.equal(JSON.parse(fs.readFileSync(state, "utf8")).fingerprints[code.fingerprint].attempts, 1);
    const second = run(2000, ["--max-attempts", "nope"]);
    assert.equal(second.status, 0, second.stderr);
    assert.equal(JSON.parse(second.stdout).actions[0].action, "emit_hflow_spec");
    assert.equal(JSON.parse(fs.readFileSync(state, "utf8")).fingerprints[code.fingerprint].attempts, 2);
    const third = run(3000, ["--max-attempts", "0"]);
    assert.equal(third.status, 0, third.stderr);
    assert.equal(JSON.parse(third.stdout).actions[0].action, "halt_circuit_breaker");
    assert.equal(JSON.parse(fs.readFileSync(state, "utf8")).fingerprints[code.fingerprint].attempts, 2);

    // --write-state without --emit-dir must NOT burn code-dispatch attempt budget.
    const freshState = path.join(dir, "fresh-state.json");
    const noEmit = spawnSync(process.execPath, [
      dispatch,
      "--incidents", incidents,
      "--state", freshState,
      "--write-state",
      "--repo", dir,
      "--now", "5000",
    ], { encoding: "utf8" });
    assert.equal(noEmit.status, 0, noEmit.stderr);
    const savedFresh = JSON.parse(fs.readFileSync(freshState, "utf8"));
    assert.equal(savedFresh.fingerprints[code.fingerprint], undefined);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("Round 2 hardening: TTS timeout is infra, quota errorName is infra, untimed media-helper lines age out, sample line does not poison live gate", () => {
  const ttsTimeout = triageEvents([{
    event: "tts.failed",
    errorCode: "TTS_TIMEOUT",
    message: "Index-TTS 配音超时（等待 90 秒，已由扩展中止）。",
    transient: true,
  }], { probes: { tts: { configured: true, ok: true, status: 200 } } });
  assert.equal(findIncident(ttsTimeout, "PL-TTS-INFRA-01").class, "infra");
  assert.equal(ttsTimeout.some((i) => i.class === "code"), false);

  const idbQuota = triageEvents([{
    event: "storage.write_failed",
    errorCode: "QUOTA_EXCEEDED",
    errorName: "QuotaExceededError",
  }]);
  assert.equal(findIncident(idbQuota, "PL-IDB-QUOTA-01").class, "infra");

  const sameDocNullWin = triageEvents([{
    event: "research_window.denied",
    sameDocument: true,
    boundWindowId: null,
    msgWindowId: 7,
  }]);
  assert.equal(findIncident(sameDocNullWin, "PL-WIN-AUTH-01").class, "auth");
  assert.equal(sameDocNullWin.some((i) => i.class === "code"), false);

  const dir = tempDir();
  try {
    const helperLog = path.join(dir, "helper.log");
    const now = Date.parse("2026-12-08T12:00:00.000Z");
    fs.writeFileSync(helperLog, [
      JSON.stringify({ event: "media.analysis-error", error: "legacy untimed crash RuntimeError" }),
      JSON.stringify({ time: "2026-12-08T11:55:00Z", event: "media.analysis-error", error: "recent RuntimeError" }),
    ].join("\n") + "\n");
    const recent = loadEvents({ eventsDir: path.join(dir, "missing"), helperLogPath: helperLog, sinceMs: 30 * 60 * 1000, now });
    assert.equal(recent.length, 1);
    assert.match(recent[0].message || recent[0].error || "", /recent RuntimeError/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }

  const cleanWithTranscript = evaluateLiveE2eOutput({
    exitCode: 0,
    stdout: [
      "===== REPORT =====",
      "first dub audio: 3.1s",
      "video advanced: 45.0s in 45.2s after first play; paused 0.0s (0.0%)",
      "distinct TTS voice references: 2, requests WITHOUT reference: 0, lines with own-audio emotion reference: 4",
      "sample: 3.1s Error: something mentioned in transcript dub_gap (3.0s/3.2s)",
    ].join("\n"),
    minWatchSeconds: 45,
  });
  assert.equal(cleanWithTranscript.passed, true, JSON.stringify(cleanWithTranscript));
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
