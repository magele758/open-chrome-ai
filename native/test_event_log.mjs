import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  DEFAULT_RETENTION_DAYS,
  MAX_BATCH_ENTRIES,
  MAX_DAILY_FILE_BYTES,
  MAX_LINE_BYTES,
  appendEventBatch,
  pruneOldEventFiles,
  resolveEventsDir,
  sanitizeEventEntry,
} from "./event-log.mjs";
import { handleRequest } from "./pagelens-host.mjs";

const tempDirs = [];

function tempDir() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pl-events-"));
  tempDirs.push(dir);
  return dir;
}

function readJsonl(file) {
  const text = fs.readFileSync(file, "utf8");
  assert.ok(text.endsWith("\n"), "jsonl ends with newline");
  const lines = text.split("\n").filter((line) => line.length > 0);
  return lines.map((line) => {
    assert.ok(Buffer.byteLength(`${line}\n`) <= MAX_LINE_BYTES, `line exceeds ${MAX_LINE_BYTES}`);
    return JSON.parse(line);
  });
}

const previousEventsDir = process.env.PAGELENS_EVENTS_DIR;
const logCalls = [];
const originalLog = console.log;
console.log = (...args) => {
  logCalls.push(args);
};

try {
  assert.equal(DEFAULT_RETENTION_DAYS, 7);
  assert.equal(MAX_BATCH_ENTRIES, 200);
  assert.equal(MAX_LINE_BYTES, 8192);
  assert.equal(MAX_DAILY_FILE_BYTES, 50 * 1024 * 1024);

  const override = tempDir();
  assert.equal(resolveEventsDir(override), override);
  process.env.PAGELENS_EVENTS_DIR = path.join(override, "from-env");
  assert.equal(resolveEventsDir(), process.env.PAGELENS_EVENTS_DIR);
  assert.equal(resolveEventsDir(""), process.env.PAGELENS_EVENTS_DIR);
  delete process.env.PAGELENS_EVENTS_DIR;
  assert.equal(resolveEventsDir(), path.join(os.homedir(), ".pagelens", "events"));
  assert.equal(resolveEventsDir(override), override);

  const now = Date.parse("2026-06-15T03:04:05.000Z");
  const dirty = {
    time: "2026-06-15T03:04:00.000Z",
    event: "interpret.fail",
    cat: "media",
    seq: 4,
    level: "error",
    errorCode: "E_UPSTREAM",
    component: "interpret-controller",
    surfaceMode: "sidepanel",
    windowId: 3,
    traceId: "trace-1",
    sessionId: "sess-1",
    durationMs: 18,
    message: "call failed Bearer super-secret-token sk-abcdefghijklmnopqrstuvwxyz hf_abcdefghijklmnopqrst plk_abcdefghijklmnopqrstuvwxyz api_key=synthetic-secret-value",
    page: "https://user:password@example.test/watch?token=secret3#secret4",
    youtube: "https://www.youtube.com/watch?v=dQw4w9WgXcQ&list=secretlist&token=sekret",
    apiKey: "secret1",
    authorization: "secret2",
    blob: "audio-bytes",
    password: "secret-pw",
    nested: { headers: { Authorization: "secret6" }, token: "nested-token", note: "优优独播剧场" },
    error: new Error("secret5"),
    changes: [
      { key: "asr.apiKey", value: "secret8" },
      { key: "uiTheme", value: "cyber" },
    ],
    context: { component: "host", errorCode: "E_AUTH", detail: "kept" },
  };
  const clean = sanitizeEventEntry(dirty, { source: "pagelens", now });
  const cleanText = JSON.stringify(clean);
  for (const token of [
    "secret1",
    "secret2",
    "secret3",
    "secret4",
    "secret5",
    "secret6",
    "secret8",
    "secret-pw",
    "audio-bytes",
    "user:password",
    "nested-token",
    "super-secret-token",
    "abcdefghijklmnopqrstuvwxyz",
    "secretlist",
    "sekret",
    "synthetic-secret-value",
  ]) {
    assert.ok(!cleanText.includes(token), `leaked ${token}`);
  }
  assert.match(clean.message, /Bearer \[redacted\]/);
  assert.match(clean.message, /sk-\[redacted\]/);
  assert.match(clean.message, /hf_\[redacted\]/);
  assert.match(clean.message, /plk_\[redacted\]/);
  assert.equal(clean.page, "https://example.test/watch");
  assert.equal(clean.youtube, "https://www.youtube.com/watch?v=dQw4w9WgXcQ");
  assert.equal(clean.apiKey, "[redacted]");
  assert.equal(clean.nested.headers, "[redacted]");
  assert.equal(clean.nested.token, "[redacted]");
  assert.equal(clean.nested.note, "优优独播剧场");
  assert.equal(clean.error.name, "Error");
  assert.equal(clean.error.message, undefined);
  assert.equal(clean.changes[0].value, "[redacted]");
  assert.equal(clean.changes[0].key, "asr.apiKey");
  assert.equal(clean.changes[1].value, "cyber");
  assert.equal(clean.event, "interpret.fail");
  assert.equal(clean.cat, "media");
  assert.equal(clean.seq, 4);
  assert.equal(clean.level, "error");
  assert.equal(clean.errorCode, "E_UPSTREAM");
  assert.equal(clean.component, "interpret-controller");
  assert.equal(clean.surfaceMode, "sidepanel");
  assert.equal(clean.windowId, 3);
  assert.equal(clean.traceId, "trace-1");
  assert.equal(clean.sessionId, "sess-1");
  assert.equal(clean.durationMs, 18);
  assert.equal(clean.context.detail, "kept");
  assert.equal(clean.receivedAt, "2026-06-15T03:04:05.000Z");
  assert.equal(clean.source, "pagelens");
  assert.equal(sanitizeEventEntry("nope", { source: "pagelens", now }), null);
  assert.equal(sanitizeEventEntry({ event: "x" }, { source: "plk_abcdefghijklmnopqrstuvwxyz", now }).source, "pagelens");

  let deep = { leaf: "keep-leaf-secret-marker" };
  for (let i = 0; i < 8; i += 1) deep = { child: deep };
  const limited = sanitizeEventEntry({ event: "deep", context: deep }, { source: "pagelens", now });
  assert.equal(limited.event, "deep");
  assert.ok(JSON.stringify(limited).includes("[depth limit]"));
  assert.ok(!JSON.stringify(limited).includes("keep-leaf-secret-marker"));

  const batchDir = tempDir();
  const batch = appendEventBatch({
    source: "sidepanel",
    entries: [
      null,
      "skip",
      { event: "host.ready", level: "info", message: "up", windowId: 1, traceId: "t1" },
      { event: "host.tick", seq: 2, durationMs: 5 },
    ],
  }, { dir: batchDir, now, prune: true });
  assert.equal(batch.ok, true);
  assert.equal(batch.written, 2);
  assert.equal(batch.dropped, 2);
  assert.equal(batch.file, path.join(batchDir, "events-2026-06-15.jsonl"));
  const rows = readJsonl(batch.file);
  assert.equal(rows.length, 2);
  assert.equal(rows[0].event, "host.ready");
  assert.equal(rows[0].source, "sidepanel");
  assert.equal(rows[0].level, "info");
  assert.equal(rows[0].message, "up");
  assert.equal(rows[0].windowId, 1);
  assert.equal(rows[0].traceId, "t1");
  assert.equal(rows[0].receivedAt, "2026-06-15T03:04:05.000Z");
  assert.equal(rows[1].event, "host.tick");
  assert.equal(rows[1].seq, 2);
  const mode = fs.statSync(batch.file).mode & 0o777;
  assert.equal(mode, 0o600);
  assert.equal(logCalls.length, 0, "event sink must not write stdout");

  const more = appendEventBatch({
    entries: [{ event: "host.again", message: "second" }],
  }, { dir: batchDir, now, source: "pagelens", prune: false });
  assert.equal(more.written, 1);
  assert.equal(readJsonl(batch.file).length, 3);

  const fat = { event: "fat", message: "m".repeat(20_000), context: { detail: "d".repeat(20_000) } };
  for (let i = 0; i < 20; i += 1) fat[`field${i}`] = "x".repeat(3000);
  const fatDir = tempDir();
  const fatResult = appendEventBatch({ entries: [fat] }, { dir: fatDir, now, prune: false });
  assert.equal(fatResult.ok, true);
  assert.equal(fatResult.written, 1);
  const fatRows = readJsonl(fatResult.file);
  assert.equal(fatRows.length, 1);
  assert.equal(fatRows[0].event, "fat");
  assert.ok(!JSON.stringify(fatRows[0]).includes("x".repeat(200)));

  const overflow = Array.from({ length: MAX_BATCH_ENTRIES + 5 }, (_, i) => ({ event: "n", seq: i }));
  overflow.push(null);
  const overflowDir = tempDir();
  const overflowResult = appendEventBatch({ entries: overflow }, { dir: overflowDir, now, prune: false });
  assert.equal(overflowResult.written, MAX_BATCH_ENTRIES);
  assert.equal(overflowResult.dropped, 6);

  const entry = { event: "fill", message: "a".repeat(80) };
  const measureDir = tempDir();
  const measured = appendEventBatch({ entries: [entry] }, { dir: measureDir, now, maxDailyBytes: 1024 * 1024, prune: false });
  assert.equal(measured.written, 1);
  const lineSize = fs.statSync(measured.file).size;
  assert.ok(lineSize > 80);
  const capDir = tempDir();
  const firstCap = appendEventBatch({ entries: [entry] }, { dir: capDir, now, maxDailyBytes: lineSize, prune: false });
  assert.equal(firstCap.ok, true);
  assert.equal(firstCap.written, 1);
  assert.ok(fs.statSync(firstCap.file).size <= lineSize);
  const before = fs.readFileSync(firstCap.file);
  const capped = appendEventBatch({
    entries: [{ event: "dropped", message: "should-not-land" }],
  }, { dir: capDir, now, maxDailyBytes: lineSize, prune: false });
  assert.deepEqual(capped, {
    ok: true,
    written: 0,
    dropped: 1,
    reason: "daily_cap_reached",
    file: firstCap.file,
  });
  assert.deepEqual(fs.readFileSync(capped.file), before);
  assert.ok(fs.statSync(capped.file).size <= lineSize);
  assert.ok(!fs.readFileSync(capped.file, "utf8").includes("should-not-land"));
  const fitDir = tempDir();
  const fitted = appendEventBatch({
    entries: [entry, entry, { event: "dropped", message: "should-not-land" }],
  }, { dir: fitDir, now, maxDailyBytes: lineSize * 2, prune: false });
  assert.equal(fitted.written, 2);
  assert.equal(fitted.dropped, 1);
  assert.equal(fitted.reason, "daily_cap_reached");
  assert.ok(fs.statSync(fitted.file).size <= lineSize * 2);
  assert.ok(!fs.readFileSync(fitted.file, "utf8").includes("should-not-land"));

  const pruneDir = tempDir();
  const pruneNow = Date.parse("2026-12-08T15:00:00.000Z");
  fs.writeFileSync(path.join(pruneDir, "events-2020-01-01.jsonl"), "{}\n");
  fs.writeFileSync(path.join(pruneDir, "events-2026-11-30.jsonl"), "{}\n");
  fs.writeFileSync(path.join(pruneDir, "events-2026-12-01.jsonl"), "{}\n");
  fs.writeFileSync(path.join(pruneDir, "events-2026-12-08.jsonl"), "{}\n");
  fs.writeFileSync(path.join(pruneDir, "events-2020-13-01.jsonl"), "{}\n");
  fs.writeFileSync(path.join(pruneDir, "notes.txt"), "keep");
  fs.mkdirSync(path.join(pruneDir, "events-2019-01-01.jsonl"));
  const pruned = pruneOldEventFiles(pruneDir, { retentionDays: DEFAULT_RETENTION_DAYS, now: pruneNow });
  assert.equal(pruned.ok, true);
  assert.ok(pruned.deleted.includes("events-2020-01-01.jsonl"));
  assert.ok(pruned.deleted.includes("events-2026-11-30.jsonl"));
  assert.ok(!fs.existsSync(path.join(pruneDir, "events-2020-01-01.jsonl")));
  assert.ok(!fs.existsSync(path.join(pruneDir, "events-2026-11-30.jsonl")));
  assert.ok(fs.existsSync(path.join(pruneDir, "events-2026-12-01.jsonl")));
  assert.ok(fs.existsSync(path.join(pruneDir, "events-2026-12-08.jsonl")));
  assert.ok(fs.existsSync(path.join(pruneDir, "events-2020-13-01.jsonl")));
  assert.equal(fs.readFileSync(path.join(pruneDir, "notes.txt"), "utf8"), "keep");
  assert.ok(fs.statSync(path.join(pruneDir, "events-2019-01-01.jsonl")).isDirectory());

  const pruneViaAppend = tempDir();
  fs.mkdirSync(pruneViaAppend, { recursive: true });
  fs.writeFileSync(path.join(pruneViaAppend, "events-2020-01-01.jsonl"), "{}\n");
  fs.writeFileSync(path.join(pruneViaAppend, "notes.txt"), "keep");
  const appended = appendEventBatch({
    entries: [{ event: "kept", message: "today" }],
  }, { dir: pruneViaAppend, now: pruneNow, prune: true });
  assert.equal(appended.written, 1);
  assert.ok(!fs.existsSync(path.join(pruneViaAppend, "events-2020-01-01.jsonl")));
  assert.equal(fs.readFileSync(path.join(pruneViaAppend, "notes.txt"), "utf8"), "keep");
  assert.equal(readJsonl(appended.file)[0].event, "kept");

  const firstScanDir = tempDir();
  const secondScanDir = tempDir();
  const beforeMidnight = Date.parse("2026-12-08T23:59:59.999Z");
  const scans = [];
  const originalReadDir = fs.readdirSync;
  fs.readdirSync = (dir, ...args) => {
    scans.push(dir);
    return originalReadDir(dir, ...args);
  };
  try {
    const req = { entries: [{ event: "host.tick" }] };
    for (const opts of [
      { dir: firstScanDir, now: pruneNow },
      { dir: firstScanDir, now: beforeMidnight },
      { dir: secondScanDir, now: beforeMidnight, prune: false },
      { dir: secondScanDir, now: beforeMidnight },
      { dir: firstScanDir, now: beforeMidnight + 1 },
      { dir: firstScanDir, now: pruneNow },
    ]) {
      assert.equal(appendEventBatch(req, opts).written, 1);
    }
    assert.deepEqual(scans, [firstScanDir, secondScanDir, firstScanDir]);
  } finally {
    fs.readdirSync = originalReadDir;
  }

  const noopDir = path.join(tempDir(), "does-not-exist");
  assert.deepEqual(appendEventBatch({ entries: [] }, { dir: noopDir }), { ok: true, written: 0 });
  assert.equal(fs.existsSync(noopDir), false);
  for (const entries of [undefined, null, "nope", { length: 1 }, 4]) {
    const rejected = appendEventBatch({ entries }, { dir: noopDir });
    assert.equal(rejected.ok, false);
    assert.match(rejected.error, /array/);
  }
  assert.equal(appendEventBatch(null, { dir: noopDir }).ok, false);
  assert.equal(fs.existsSync(noopDir), false);

  const hostDir = tempDir();
  process.env.PAGELENS_EVENTS_DIR = hostDir;
  const hostResult = await handleRequest({
    op: "events.append",
    source: "pagelens",
    entries: [
      {
        event: "host.ready",
        level: "info",
        message: "up",
        windowId: 7,
        traceId: "trace-host",
        apiKey: "do-not-write",
        note: "Bearer host-token",
      },
    ],
  });
  assert.equal(hostResult.ok, true);
  assert.equal(hostResult.written, 1);
  const hostDay = new Date().toISOString().slice(0, 10);
  assert.equal(hostResult.file, path.join(hostDir, `events-${hostDay}.jsonl`));
  const hostRows = readJsonl(hostResult.file);
  assert.equal(hostRows.length, 1);
  assert.equal(hostRows[0].event, "host.ready");
  assert.equal(hostRows[0].source, "pagelens");
  assert.equal(hostRows[0].level, "info");
  assert.equal(hostRows[0].message, "up");
  assert.equal(hostRows[0].windowId, 7);
  assert.equal(hostRows[0].traceId, "trace-host");
  assert.equal(hostRows[0].apiKey, "[redacted]");
  assert.match(hostRows[0].note, /Bearer \[redacted\]/);
  assert.ok(!fs.readFileSync(hostResult.file, "utf8").includes("do-not-write"));
  assert.ok(!fs.readFileSync(hostResult.file, "utf8").includes("host-token"));
  assert.equal(logCalls.length, 0, "host op must not write stdout");

  const badHost = await handleRequest({ op: "events.append", entries: "nope" });
  assert.equal(badHost.ok, false);
  assert.match(badHost.error, /array/);

  // Redact Authorization Basic/Digest, Cookie headers, wss URLs, and reject symlink event files.
  const authClean = sanitizeEventEntry({
    event: "net.err",
    message: "Authorization: Basic dXNlcjpwYXNz Cookie: sid=cookie-secret; theme=dark wss://u:p@ws.example/feed?token=ws-secret",
  }, { source: "api_key=leak", now });
  const authText = JSON.stringify(authClean);
  for (const leaked of ["dXNlcjpwYXNz", "cookie-secret", "ws-secret", "u:p", "leak"]) {
    assert.ok(!authText.includes(leaked), `leaked ${leaked}`);
  }
  assert.equal(authClean.source, "pagelens");

  const symDir = tempDir();
  const symTarget = path.join(symDir, "target.txt");
  fs.writeFileSync(symTarget, "keep");
  fs.symlinkSync(symTarget, path.join(symDir, "events-2026-06-15.jsonl"));
  const symRes = appendEventBatch({ entries: [{ event: "x" }] }, { dir: symDir, now, prune: false });
  assert.equal(symRes.ok, false);
  assert.equal(fs.readFileSync(symTarget, "utf8"), "keep");
} finally {
  console.log = originalLog;
  if (previousEventsDir === undefined) delete process.env.PAGELENS_EVENTS_DIR;
  else process.env.PAGELENS_EVENTS_DIR = previousEventsDir;
  for (const dir of tempDirs) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

console.log("PASS event log: jsonl sink, redaction, daily cap, once-daily retention scan, host op");
