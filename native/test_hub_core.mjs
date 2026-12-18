/**
 * Comprehensive unit & contract test suite for the PageLens External Agent Hub
 * Native Host Core & Transport Foundation.
 */

import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import { fileURLToPath } from "node:url";

import {
  DEFAULT_BIN_NAMES,
  FIXED_CANDIDATES,
  createBinResolver,
  defaultBinIndexPath,
  writeBinIndex,
} from "./hubs/bin-resolver.mjs";
import { assertWithinNativeFrame, createPayloadStore } from "./hubs/payload-store.mjs";
import { createHubRegistry } from "./hubs/registry.mjs";
import {
  HUB_ERROR_CODES,
  HUB_IDS,
  HUB_PROTOCOL,
  HubError,
  MAX_INLINE_BYTES,
  MAX_NATIVE_FRAME_BYTES,
  PAYLOAD_TTL_MS,
  TASK_STATUSES,
  TERMINAL_STATUSES,
  isValidProfileMarker,
  normalizeTarget,
  normalizeTaskView,
  utf8ByteLength,
} from "./hubs/types.mjs";
import { installBinIndex } from "./install-native-host.mjs";
import {
  HOST_VERSION,
  attachStdio,
  createHostMessageHandler,
  encodeMessage,
  handleRequest,
  prepareOutboundHubFrame,
  tryReadMessage,
} from "./pagelens-host.mjs";

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "pagelens-hub-core-"));
const hostPath = fileURLToPath(new URL("./pagelens-host.mjs", import.meta.url));

function makeExecutable(filePath, content = "#!/bin/sh\necho ok\n") {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, content, { mode: 0o755 });
  fs.chmodSync(filePath, 0o755);
  return filePath;
}

/** Build an object whose JSON UTF-8 byte length is EXACTLY `targetBytes`. */
function makeExactJsonFrame(templateFn, targetBytes, char = "a") {
  const charBytes = Buffer.byteLength(char, "utf8");
  const base = templateFn("");
  const baseBytes = Buffer.byteLength(JSON.stringify(base), "utf8");
  const remaining = targetBytes - baseBytes;
  assert.ok(remaining >= 0, `template already exceeds targetBytes (${baseBytes} > ${targetBytes})`);
  const repeats = Math.floor(remaining / charBytes);
  const padRemainder = remaining - repeats * charBytes;
  const payload = char.repeat(repeats) + "x".repeat(padRemainder);
  const frame = templateFn(payload);
  assert.equal(Buffer.byteLength(JSON.stringify(frame), "utf8"), targetBytes);
  return frame;
}

function createMockAdapter(id, { available = true, title = id, kind = "hybrid", transport = "cli" } = {}) {
  const tasks = new Map();
  let subListener = null;
  let dispatchCalls = 0;
  let cancelCalls = 0;
  let sendCalls = 0;
  let answerCalls = 0;
  let focusCalls = 0;
  let templateCalls = 0;
  let seqCounter = 0;
  let nextDispatchPayload = null;

  const adapter = {
    id,
    title,
    kind,
    transport,
    capabilities: {
      discover: true,
      dispatch: true,
      send: true,
      cancel: true,
      focus: true,
      events: true,
      callback: true,
      inlineContextBudget: MAX_INLINE_BYTES,
      answerDialog: true,
      findReference: true,
    },
    async probe() {
      return {
        available,
        endpoint: available ? `mock://${id}` : null,
        version: "1.0.0",
        ...(available ? {} : { reason: `${id} offline`, startHint: `Start ${id}` }),
        capabilities: adapter.capabilities,
      };
    },
    async discover() {
      return [
        {
          hubId: id,
          targetId: `${id}-worker-1`,
          title: `${title} Worker 1`,
          kind: "session",
          status: "running",
          accepts: ["text"],
          managed: true,
          cwd: "/repo/demo",
          where: "local",
        },
      ];
    },
    async dispatch(req) {
      dispatchCalls += 1;
      const hubTaskId = `${id}-task-${++seqCounter}`;
      const view = {
        hubId: id,
        pagelensTaskId: req.pagelensTaskId,
        hubTaskId,
        targetId: req.targetId || `${id}-worker-1`,
        title: req.title || req.task || "Untitled",
        status: "running",
        managed: true,
        ...(nextDispatchPayload ? { summary: nextDispatchPayload } : {}),
      };
      nextDispatchPayload = null;
      tasks.set(hubTaskId, view);
      return view;
    },
    async status(ref) {
      const existing = tasks.get(ref.hubTaskId);
      if (!existing) {
        throw new HubError(HUB_ERROR_CODES.TARGET_NOT_FOUND, `No task ${ref.hubTaskId}`);
      }
      return { ...existing };
    },
    async send(ref, { text }) {
      sendCalls += 1;
      const existing = tasks.get(ref.hubTaskId);
      if (!existing) throw new HubError(HUB_ERROR_CODES.TARGET_NOT_FOUND, "missing");
      const updated = { ...existing, summary: `replied: ${text}`, status: "running" };
      tasks.set(ref.hubTaskId, updated);
      return updated;
    },
    async answerDialog(ref, { keys, userConfirmed }) {
      if (userConfirmed !== true) throw new HubError(HUB_ERROR_CODES.BAD_ARGS, "userConfirmed required");
      answerCalls += 1;
      return { ok: true, sent: keys, task: ref.hubTaskId };
    },
    async cancel(ref) {
      cancelCalls += 1;
      const existing = tasks.get(ref.hubTaskId);
      const updated = { ...(existing || ref), status: "cancelled" };
      if (existing) tasks.set(ref.hubTaskId, updated);
      return updated;
    },
    async focus(ref) {
      focusCalls += 1;
      return { ok: true, opened: `${id}://${ref.targetId || ref.hubTaskId}` };
    },
    async findReference({ url }) {
      return {
        matches: url.includes("github.com")
          ? [{ targetId: `${id}-worker-1`, linked: true, live: true, url }]
          : [],
        truncated: false,
      };
    },
    async ensureTemplates({ templatesDir } = {}) {
      templateCalls += 1;
      return { ok: true, dir: templatesDir || "/tmp/templates", files: ["pagelens-claude.md"] };
    },
    subscribe(onEvent) {
      subListener = onEvent;
      return () => {
        subListener = null;
      };
    },
    // test helpers
    emitEvent(ev) {
      if (subListener) subListener(ev);
    },
    setTask(hubTaskId, patch) {
      const prev = tasks.get(hubTaskId);
      if (prev) tasks.set(hubTaskId, { ...prev, ...patch });
    },
    setNextDispatchSummary(text) {
      nextDispatchPayload = text;
    },
    getTask(hubTaskId) {
      return tasks.get(hubTaskId);
    },
    counts: () => ({ dispatchCalls, cancelCalls, sendCalls, answerCalls, focusCalls, templateCalls }),
  };

  return adapter;
}

try {
  // =========================================================================
  // 0. types.mjs contract
  // =========================================================================
  assert.equal(HUB_PROTOCOL, 1);
  assert.equal(MAX_INLINE_BYTES, 512 * 1024);
  assert.equal(MAX_NATIVE_FRAME_BYTES, 1024 * 1024);
  assert.equal(PAYLOAD_TTL_MS, 24 * 60 * 60 * 1000);
  assert.deepEqual([...HUB_IDS], ["opc-os", "agent-home", "herdr", "orca"]);
  assert.deepEqual(
    [...TASK_STATUSES],
    ["queued", "running", "waiting_input", "waiting_approval", "completed", "failed", "cancelled", "unknown"],
  );
  assert.ok(TERMINAL_STATUSES.has("completed") && TERMINAL_STATUSES.has("failed") && TERMINAL_STATUSES.has("cancelled"));
  assert.ok(!TERMINAL_STATUSES.has("running"));
  for (const code of [
    "HUB_UNAVAILABLE",
    "HUB_NOT_FOUND",
    "TARGET_NOT_FOUND",
    "CAPABILITY_UNSUPPORTED",
    "UNMANAGED_TARGET",
    "BLOCKED_NEEDS_USER",
    "PAYLOAD_TOO_LARGE",
    "BAD_ARGS",
    "INVALID_ENDPOINT",
    "DELEGATION_LOOP",
    "REENTRANT_DELEGATION",
    "TASK_SCOPE_VIOLATION",
    "EGRESS_BLOCKED",
    "CONFIRMATION_REQUIRED",
    "TIMEOUT",
  ]) {
    assert.equal(HUB_ERROR_CODES[code], code);
  }

  const errPos = new HubError(HUB_ERROR_CODES.TIMEOUT, "timed out", { retryable: true, hint: "retry", details: { ms: 5 } });
  assert.equal(errPos.code, "TIMEOUT");
  assert.equal(errPos.retryable, true);
  assert.equal(errPos.hint, "retry");
  assert.deepEqual(errPos.details, { ms: 5 });

  const errObj = new HubError({ code: HUB_ERROR_CODES.BAD_ARGS, message: "bad" });
  assert.equal(errObj.code, "BAD_ARGS");
  assert.equal(errObj.message, "bad");

  assert.equal(utf8ByteLength("中文"), 6);
  assert.equal(utf8ByteLength({ a: "中文" }), Buffer.byteLength('{"a":"中文"}', "utf8"));
  assert.equal(isValidProfileMarker("01020304-5678-1234-8901-123456789abc"), true);
  assert.equal(isValidProfileMarker("profile_1"), true);
  assert.equal(isValidProfileMarker("../etc"), false);
  assert.equal(isValidProfileMarker("a/b"), false);
  assert.equal(isValidProfileMarker(""), false);
  assert.equal(isValidProfileMarker(".."), false);

  const normTask = normalizeTaskView({ hubId: "herdr", pagelensTaskId: "t1", status: "bogus_status" });
  assert.equal(normTask.status, "unknown");
  assert.equal(normTask.blocked, null);
  assert.deepEqual(normTask.artifacts, []);

  const normTarget = normalizeTarget({ hubId: "orca", targetId: "wt-1", accepts: ["text"] });
  assert.equal(normTarget.title, "wt-1");
  assert.deepEqual(normTarget.accepts, ["text"]);

  // =========================================================================
  // 1. Exact 1 MiB UTF-8 frame boundary (1,048,575 passes; 1,048,576 guarded)
  // =========================================================================
  {
    const framePassAscii = makeExactJsonFrame((s) => ({ type: "hub.result", callId: "c1", ok: true, result: s }), 1_048_575, "a");
    assert.equal(assertWithinNativeFrame(framePassAscii), 1_048_575);

    const frameFailAscii = makeExactJsonFrame((s) => ({ type: "hub.result", callId: "c1", ok: true, result: s }), 1_048_576, "a");
    assert.throws(
      () => assertWithinNativeFrame(frameFailAscii),
      (err) => err instanceof HubError && err.code === HUB_ERROR_CODES.PAYLOAD_TOO_LARGE,
    );

    // Multi-byte UTF-8 boundary (3-byte CJK chars: char length << byte length!)
    const framePassUtf8 = makeExactJsonFrame((s) => ({ type: "hub.result", callId: "c2", ok: true, result: s }), 1_048_575, "中");
    assert.ok(framePassUtf8.result.length < 400_000, "char count is much smaller than UTF-8 byte count");
    assert.equal(assertWithinNativeFrame(framePassUtf8), 1_048_575);

    const frameFailUtf8 = makeExactJsonFrame((s) => ({ type: "hub.result", callId: "c2", ok: true, result: s }), 1_048_576, "中");
    assert.throws(
      () => assertWithinNativeFrame(frameFailUtf8),
      (err) => err instanceof HubError && err.code === HUB_ERROR_CODES.PAYLOAD_TOO_LARGE,
    );

    // Outbound hub.result auto-externalizes cleanly without truncation when store is present
    const store = createPayloadStore({ rootDir: path.join(tmpRoot, "boundary-store") });
    const passed = prepareOutboundHubFrame(framePassUtf8, store);
    assert.equal(passed, framePassUtf8, "1,048,575 bytes passes untouched");

    const externalized = prepareOutboundHubFrame(frameFailUtf8, store);
    assert.equal(externalized.type, "hub.result");
    assert.equal(externalized.ok, true);
    assert.equal(externalized.externalized, true);
    assert.ok(externalized.payloadRef?.path && externalized.payloadRef?.sha256);
    assert.ok(utf8ByteLength(externalized) < MAX_NATIVE_FRAME_BYTES);
    const recovered = JSON.parse(store.get(externalized.payloadRef).text);
    assert.equal(recovered, frameFailUtf8.result, "zero silent truncation — full UTF-8 payload recovered");

    // Without store, triggers PAYLOAD_TOO_LARGE cleanly
    const errFrame = prepareOutboundHubFrame(frameFailUtf8, null);
    assert.equal(errFrame.type, "hub.result");
    assert.equal(errFrame.ok, false);
    assert.equal(errFrame.error.code, HUB_ERROR_CODES.PAYLOAD_TOO_LARGE);

    // Outbound hub.event at exact 1,048,576 bytes auto-externalizes too
    const evtFail = makeExactJsonFrame(
      (s) => ({ type: "hub.event", profileMarker: "p1", hubId: "herdr", seq: 7, event: { type: "task.log", text: s } }),
      1_048_576,
      "汉",
    );
    const evtOut = prepareOutboundHubFrame(evtFail, store);
    assert.equal(evtOut.type, "hub.event");
    assert.equal(evtOut.event.externalized, true);
    assert.ok(utf8ByteLength(evtOut) < MAX_NATIVE_FRAME_BYTES);
    assert.equal(JSON.parse(store.get(evtOut.event.payloadRef).text).text, evtFail.event.text);

    // Inbound bridge.result & outbound bridge.call boundaries via createHostMessageHandler
    const brokerDelivered = [];
    const hostWritten = [];
    let brokerPostFn = null;
    const fakeBroker = {
      socketPath: "/tmp/fake.sock",
      async start() {},
      handleExtensionMessage(m) {
        brokerDelivered.push(m);
      },
      async close() {},
    };
    const host = createHostMessageHandler({
      write: (m) => hostWritten.push(m),
      makeBroker: ({ post }) => {
        brokerPostFn = post;
        return fakeBroker;
      },
      payloadStore: store,
    });
    await host.onMessage({ type: "broker.start" });
    assert.equal(hostWritten[0].type, "broker.ready");

    // Outbound bridge.call at exact 1,048,576 bytes must NOT hit Chrome native port; synthesizes PAYLOAD_TOO_LARGE
    const bcFail = makeExactJsonFrame(
      (s) => ({ type: "bridge.call", sessionId: "s1", callId: "b0", token: "t", agentName: "a", request: { id: "r0", tool: "x", args: { data: s } } }),
      1_048_576,
      "a",
    );
    const writtenBefore = hostWritten.length;
    brokerPostFn(bcFail);
    assert.equal(hostWritten.length, writtenBefore, "oversized bridge.call must never be written to native port");
    assert.equal(brokerDelivered.length, 1);
    assert.equal(brokerDelivered[0].callId, "b0");
    assert.equal(brokerDelivered[0].response.ok, false);
    assert.equal(brokerDelivered[0].response.error.code, HUB_ERROR_CODES.PAYLOAD_TOO_LARGE);

    const brPass = makeExactJsonFrame(
      (s) => ({ type: "bridge.result", sessionId: "s1", callId: "b1", response: { v: 1, id: "r1", ok: true, result: s } }),
      1_048_575,
      "a",
    );
    await host.onMessage(brPass);
    assert.equal(brokerDelivered.length, 2);
    assert.equal(brokerDelivered[1].response.ok, true);
    assert.equal(brokerDelivered[1].response.result, brPass.response.result);

    const brFail = makeExactJsonFrame(
      (s) => ({ type: "bridge.result", sessionId: "s1", callId: "b2", response: { v: 1, id: "r2", ok: true, result: s } }),
      1_048_576,
      "中",
    );
    await host.onMessage(brFail);
    assert.equal(brokerDelivered.length, 3);
    assert.equal(brokerDelivered[2].callId, "b2");
    assert.equal(brokerDelivered[2].response.ok, false);
    assert.equal(brokerDelivered[2].response.error.code, HUB_ERROR_CODES.PAYLOAD_TOO_LARGE);
    await host.close();
  }

  // =========================================================================
  // 2. payload-store: 0700/0600, chunked upload, sha256, traversal, 24h TTL
  // =========================================================================
  {
    let fakeNow = 1_750_000_000_000;
    const storeDir = path.join(tmpRoot, "payloads");
    const store = createPayloadStore({ rootDir: storeDir, ttlMs: PAYLOAD_TTL_MS, now: () => fakeNow });

    // put + mode checks + sha256 verification
    const ref = store.put({ hello: "世界" }, { mime: "application/json" });
    assert.equal(fs.statSync(storeDir).mode & 0o777, 0o700, "store dir must be 0700");
    assert.equal(fs.statSync(ref.path).mode & 0o777, 0o600, "payload file must be 0600");
    const loaded = store.get(ref);
    assert.equal(loaded.sha256, ref.sha256);
    assert.deepEqual(JSON.parse(loaded.text), { hello: "世界" });

    // sha256 mismatch detection
    assert.throws(
      () => store.get({ ...ref, sha256: "0".repeat(64) }),
      (err) => err instanceof HubError && err.code === HUB_ERROR_CODES.BAD_ARGS && /sha256/i.test(err.message),
    );

    // Path traversal & symlink escape rejection
    const outsideFile = path.join(tmpRoot, "secret.txt");
    fs.writeFileSync(outsideFile, "top-secret");
    assert.throws(
      () => store.get({ path: path.join(storeDir, "..", "secret.txt") }),
      (err) => err instanceof HubError && err.code === HUB_ERROR_CODES.BAD_ARGS,
    );
    assert.throws(
      () => store.get({ path: "../secret.txt" }),
      (err) => err instanceof HubError && err.code === HUB_ERROR_CODES.BAD_ARGS,
    );
    const evilLink = path.join(storeDir, "evil-link.txt");
    fs.symlinkSync(outsideFile, evilLink);
    assert.throws(
      () => store.get({ path: evilLink }),
      (err) => err instanceof HubError && err.code === HUB_ERROR_CODES.BAD_ARGS,
    );
    fs.unlinkSync(evilLink);

    // maybeExternalize exact 512 KiB threshold
    const exactInline = "a".repeat(MAX_INLINE_BYTES);
    const inlined = store.maybeExternalize(exactInline, { mime: "text/plain" });
    assert.equal(inlined.inline, exactInline);
    assert.equal(inlined.payloadRef, undefined);

    const overInline = "a".repeat(MAX_INLINE_BYTES + 1);
    const offloaded = store.maybeExternalize(overInline, { mime: "text/plain" });
    assert.equal(offloaded.inline, undefined);
    assert.equal(offloaded.payloadRef.bytes, MAX_INLINE_BYTES + 1);
    assert.equal(store.get(offloaded.payloadRef).text, overInline);

    // Chunked upload (>512 KiB across 4 chunks of 160 KiB)
    const bigRaw = crypto.randomBytes(640 * 1024);
    const chunkSize = 160 * 1024;
    const totalChunks = Math.ceil(bigRaw.length / chunkSize);
    for (let i = 0; i < totalChunks; i += 1) {
      const part = bigRaw.subarray(i * chunkSize, (i + 1) * chunkSize);
      const w = store.writeChunk({
        uploadId: "up-640k",
        chunkIndex: i,
        totalChunks,
        base64Data: part.toString("base64"),
      });
      assert.equal(w.ok, true);
    }
    const committed = store.commitUpload({ uploadId: "up-640k", mime: "application/octet-stream" });
    assert.equal(committed.bytes, bigRaw.length);
    assert.equal(committed.sha256, crypto.createHash("sha256").update(bigRaw).digest("hex"));
    assert.equal(fs.statSync(committed.path).mode & 0o777, 0o600);
    const gotBig = store.get(committed);
    assert.ok(gotBig.data.equals(bigRaw));

    // Reject traversal uploadId & incomplete chunks
    assert.throws(
      () => store.writeChunk({ uploadId: "../escape", chunkIndex: 0, base64Data: "YQ==" }),
      (err) => err instanceof HubError && err.code === HUB_ERROR_CODES.BAD_ARGS,
    );
    store.writeChunk({ uploadId: "up-incomplete", chunkIndex: 0, totalChunks: 2, base64Data: "YQ==" });
    assert.throws(
      () => store.commitUpload({ uploadId: "up-incomplete" }),
      (err) => err instanceof HubError && err.code === HUB_ERROR_CODES.BAD_ARGS,
    );

    // 24h TTL cleanup
    assert.equal(store.cleanupExpired(fakeNow + PAYLOAD_TTL_MS - 1000).removed, 0, "not expired before 24h");
    assert.ok(fs.existsSync(ref.path));

    const swept = store.cleanupExpired(fakeNow + PAYLOAD_TTL_MS + 1000);
    assert.equal(swept.removed, 3, "all 3 stored payloads expired after 24h");
    assert.ok(!fs.existsSync(ref.path));
    assert.ok(!fs.existsSync(committed.path));
  }

  // =========================================================================
  // 3. bin-resolver: stripped PATH=/usr/bin:/bin + fake $HOME + 0600 bin-index.json
  // =========================================================================
  {
    const fakeHome = path.join(tmpRoot, "fake-home");
    const customDir = path.join(tmpRoot, "custom-install-bins");
    const fakeHc = makeExecutable(path.join(customDir, "hc"));
    const fakeOpc = makeExecutable(path.join(fakeHome, ".local", "bin", "opc-os"));
    const fakeHerdrCore = makeExecutable(
      path.join(fakeHome, ".local", "share", "herdr-core", "current", "Contents", "MacOS", "herdr-core"),
    );
    const nonExec = path.join(fakeHome, ".local", "bin", "kunlun-zoom");
    fs.writeFileSync(nonExec, "not executable", { mode: 0o644 });
    fs.chmodSync(nonExec, 0o644);

    assert.deepEqual([...DEFAULT_BIN_NAMES], ["hc", "herdr-app", "orca", "kunlun-zoom", "opc-os"]);
    assert.ok(FIXED_CANDIDATES("herdr-app", fakeHome).includes("/Applications/Herdr.app/Contents/MacOS/Herdr"));
    assert.ok(FIXED_CANDIDATES("orca", fakeHome).includes("/Applications/Orca.app/Contents/MacOS/orca"));
    assert.ok(FIXED_CANDIDATES("herdr-core", fakeHome).includes(fakeHerdrCore));

    // Step 3a: installBinIndex writes ~/.pagelens/bin-index.json (0600) using rich install-time PATH
    const written = installBinIndex({
      home: fakeHome,
      env: { PATH: `${customDir}:/usr/bin:/bin` },
    });
    assert.equal(written.indexPath, defaultBinIndexPath(fakeHome));
    assert.equal(fs.statSync(written.indexPath).mode & 0o777, 0o600, "bin-index.json must be 0600");
    assert.equal(written.bins.hc, path.resolve(fakeHc));
    assert.equal(written.bins["opc-os"], path.resolve(fakeOpc));

    // Step 3b: Runtime resolver under stripped Chrome PATH=/usr/bin:/bin finds hc via bin-index.json
    const resolver = createBinResolver({
      home: fakeHome,
      env: { PATH: "/usr/bin:/bin" },
    });
    assert.equal(resolver.resolve("hc"), path.resolve(fakeHc));
    assert.equal(resolver.resolve("opc-os"), path.resolve(fakeOpc));
    assert.equal(resolver.resolve("herdr-core"), path.resolve(fakeHerdrCore));
    assert.equal(resolver.resolve("../sh"), null, "traversal name rejected");

    // Step 3c: Even without bin-index.json, stripped PATH finds ~/.local/bin/<name> via FIXED_CANDIDATES
    const fakeHome2 = path.join(tmpRoot, "fake-home-noindex");
    const fixedOpc = makeExecutable(path.join(fakeHome2, ".local", "bin", "opc-os"));
    const resolver2 = createBinResolver({
      home: fakeHome2,
      env: { PATH: "/usr/bin:/bin" },
    });
    assert.equal(resolver2.resolve("opc-os"), path.resolve(fixedOpc));
    const all = resolver2.resolveAll(["opc-os"]);
    assert.equal(all["opc-os"], path.resolve(fixedOpc));

    // Also test writeBinIndex explicit indexPath
    const altIndex = path.join(tmpRoot, "alt-bin-index.json");
    writeBinIndex({ indexPath: altIndex, home: fakeHome2, env: { PATH: "/usr/bin:/bin" }, names: ["opc-os"] });
    assert.equal(fs.statSync(altIndex).mode & 0o777, 0o600);
  }

  // =========================================================================
  // 4. hub.attach decoupled from bridge.sock + broker.error isolation
  // =========================================================================
  {
    const tasksDir = path.join(tmpRoot, "hub-tasks-attach");
    const store = createPayloadStore({ rootDir: path.join(tmpRoot, "hub-payloads-attach") });
    const opcMock = createMockAdapter("opc-os", { available: false, title: "OPC OS / Zoom" });
    const herdrMock = createMockAdapter("herdr", { available: true, title: "Herdr" });
    const registry = createHubRegistry({
      adapters: [opcMock, herdrMock],
      payloadStore: store,
      tasksDir,
    });

    let brokerStartAttempts = 0;
    const outbound = [];
    const host = createHostMessageHandler({
      write: (m) => outbound.push(m),
      socketPath: path.join(tmpRoot, "occupied.sock"),
      makeBroker: () => ({
        socketPath: path.join(tmpRoot, "occupied.sock"),
        async start() {
          brokerStartAttempts += 1;
          throw new Error("已有 PageLens 网关在 occupied.sock 上运行");
        },
        handleExtensionMessage() {},
        async close() {},
      }),
      hubRegistry: registry,
    });

    // Attach hub BEFORE broker.start — must NOT touch broker or socket!
    await host.onMessage({
      type: "hub.attach",
      protocol: 1,
      profileMarker: "11111111-2222-3333-4444-555555555555",
    });
    assert.equal(brokerStartAttempts, 0, "hub.attach must NOT call startBroker");
    assert.equal(host.isBroker(), false);
    assert.equal(host.isHubAttached(), true);
    assert.equal(outbound[0].type, "hub.ready");
    assert.equal(outbound[0].protocol, 1);
    assert.equal(outbound[0].hostVersion, HOST_VERSION);
    assert.equal(outbound[0].defaultHub, "opc-os");
    assert.equal(outbound[0].defaultAvailable, false);
    assert.equal(outbound[0].fallbackHub, "herdr");

    // Now broker.start FAILS (occupied bridge.sock) -> broker.error MUST NOT tear down hub.attach!
    await host.onMessage({ type: "broker.start", protocol: 2 });
    assert.equal(brokerStartAttempts, 1);
    assert.equal(outbound[1].type, "broker.error");
    assert.equal(host.isBroker(), false);
    assert.equal(host.isHubAttached(), true, "broker.error must NOT detach hub.attach");

    // Hub RPC & push events still work seamlessly after broker.error!
    await host.onMessage({
      type: "hub.call",
      callId: "c-dispatch-1",
      method: "task.dispatch",
      args: { hubId: "herdr", pagelensTaskId: "pl-1", title: "Fix bug", task: "Fix login" },
    });
    const dispatchRes = outbound.find((m) => m.type === "hub.result" && m.callId === "c-dispatch-1");
    assert.ok(dispatchRes?.ok, JSON.stringify(dispatchRes));
    assert.equal(dispatchRes.result.hubId, "herdr");
    assert.equal(dispatchRes.result.status, "running");

    // Adapter live push event arrives as hub.event!
    herdrMock.emitEvent({ type: "task.progress", pagelensTaskId: "pl-1", text: "running tests" });
    const pushed = outbound.find((m) => m.type === "hub.event" && m.event?.type === "task.progress");
    assert.ok(pushed, "adapter event forwarded after broker.error");
    assert.equal(pushed.profileMarker, "11111111-2222-3333-4444-555555555555");
    assert.equal(pushed.hubId, "herdr");
    assert.ok(pushed.seq >= 2);

    // Single-shot op: "hub" works on the same host too
    await host.onMessage({
      op: "hub",
      method: "targets.discover",
      profileMarker: "11111111-2222-3333-4444-555555555555",
      args: { hubId: "herdr", query: "worker" },
    });
    const singleShot = outbound.find((m) => m.op === "hub" && m.method === "targets.discover");
    assert.ok(singleShot?.ok && singleShot.result.targets.length === 1);

    await host.close();
  }

  // =========================================================================
  // 5. reconcile: idempotent seq replay + gap: true fallback + persistence + RPCs
  // =========================================================================
  {
    const tasksDir = path.join(tmpRoot, "hub-tasks-reconcile");
    const store = createPayloadStore({ rootDir: path.join(tmpRoot, "hub-payloads-reconcile") });
    const herdrMock = createMockAdapter("herdr", { available: true, title: "Herdr" });
    const profileA = "aaaaaaaa-1111-2222-3333-444444444444";
    const profileB = "bbbbbbbb-1111-2222-3333-444444444444";

    const registry = createHubRegistry({
      adapters: [herdrMock],
      payloadStore: store,
      tasksDir,
      eventRingSize: 5,
    });

    // Exercise lazy adapter loading without contacting installed hubs.
    const standaloneReg = createHubRegistry({
      payloadStore: store,
      tasksDir: path.join(tmpRoot, "standalone-tasks"),
      binResolver: { resolve: () => null },
      env: { HOME: tmpRoot, AGENT_HOME_URL: "http://offline.invalid" },
    });
    try {
      const list = await standaloneReg.listHubs({ profileMarker: profileA });
      assert.deepEqual(list.hubs.map(({ id }) => id), ["opc-os", "agent-home", "herdr", "orca"]);
    } finally {
      standaloneReg.close();
    }

    // Idempotent dispatch (sequential + concurrent)
    const [d1, d2] = await Promise.all([
      registry.call("task.dispatch", { hubId: "herdr", pagelensTaskId: "idem-1", title: "Task A" }, { profileMarker: profileA }),
      registry.call("task.dispatch", { hubId: "herdr", pagelensTaskId: "idem-1", title: "Task A" }, { profileMarker: profileA }),
    ]);
    const d3 = await registry.call("task.dispatch", { hubId: "herdr", pagelensTaskId: "idem-1", title: "Task A" }, { profileMarker: profileA });
    assert.equal(herdrMock.counts().dispatchCalls, 1, "dispatch must be strictly idempotent");
    assert.equal(d1.hubTaskId, d2.hubTaskId);
    assert.equal(d1.hubTaskId, d3.hubTaskId);

    // Profile isolation & 0600 state file permissions
    const stateFileA = path.join(tasksDir, profileA, "state.json");
    assert.equal(fs.statSync(path.dirname(stateFileA)).mode & 0o777, 0o700);
    assert.equal(fs.statSync(stateFileA).mode & 0o777, 0o600);
    assert.equal(registry.getTasks(profileB).length, 0, "profiles must be strictly bucketed");

    // Verify full RPC suite: send, answer_dialog confirmation guard, focus, reference.find, templates.ensure, config, payload
    const sent = await registry.call("task.send", { pagelensTaskId: "idem-1", text: "continue" }, { profileMarker: profileA });
    assert.match(sent.summary, /replied: continue/);

    await assert.rejects(
      registry.call("task.answer_dialog", { pagelensTaskId: "idem-1", keys: ["y"] }, { profileMarker: profileA }),
      (err) => err instanceof HubError && err.code === HUB_ERROR_CODES.CONFIRMATION_REQUIRED,
    );
    const answered = await registry.call(
      "task.answer_dialog",
      { pagelensTaskId: "idem-1", keys: ["y"], userConfirmed: true },
      { profileMarker: profileA },
    );
    assert.equal(answered.ok, true);

    const focused = await registry.call("target.focus", { pagelensTaskId: "idem-1" }, { profileMarker: profileA });
    assert.equal(focused.ok, true);

    const refRes = await registry.call("reference.find", { url: "https://github.com/org/repo/pull/1" }, { profileMarker: profileA });
    assert.equal(refRes.matches.length, 1);

    const tplRes = await registry.call("templates.ensure", { hubId: "herdr" }, { profileMarker: profileA });
    assert.equal(tplRes.ok, true);

    const cfgSet = await registry.call("config.set", { defaultHub: "herdr", repoMappings: [{ prefix: "https://github.com/a/b", cwd: "/tmp" }] }, { profileMarker: profileA });
    assert.equal(cfgSet.defaultHub, "herdr");
    assert.equal((await registry.call("config.get", {}, { profileMarker: profileA })).defaultHub, "herdr");

    await registry.call("payload.write_chunk", { uploadId: "rpc-up", chunkIndex: 0, totalChunks: 1, base64Data: Buffer.from("rpc-data").toString("base64") }, { profileMarker: profileA });
    const rpcRef = await registry.call("payload.commit", { uploadId: "rpc-up", mime: "text/plain" }, { profileMarker: profileA });
    const rpcRead = await registry.call("payload.read", { ref: rpcRef }, { profileMarker: profileA });
    assert.equal(rpcRead.text, "rpc-data");

    // Emit extra events to overflow eventRingSize=5 (so earliest events get pruned)
    for (let i = 0; i < 6; i += 1) {
      registry.recordEvent(profileA, "herdr", { type: "task.log", idx: i });
    }
    // We now have 1 (created) + 1 (send) + 1 (dialog) + 6 (log) = 9 events total; ring retains seq 5..9!
    const rFull = await registry.reconcile({ profileMarker: profileA, cursors: { herdr: 7 } });
    assert.deepEqual(rFull.gaps, {}, "cursor 7 is inside retained window 5..9");
    assert.deepEqual(rFull.events.map((e) => e.seq), [8, 9]);
    assert.equal(rFull.nextCursors.herdr, 9);

    // Exact boundary cursor=4 -> next expected is 5 (earliest retained), NO gap!
    const rExactEdge = await registry.reconcile({ profileMarker: profileA, cursors: { herdr: 4 } });
    assert.deepEqual(rExactEdge.gaps, {}, "cursor 4 expects seq 5 which is retained -> no gap");
    assert.deepEqual(rExactEdge.events.map((e) => e.seq), [5, 6, 7, 8, 9]);

    // Idempotent replay with nextCursors -> 0 events, no gap (both direct reconcile and via call("hub.reconcile"))
    const rIdem = await registry.reconcile({ profileMarker: profileA, cursors: rFull.nextCursors });
    assert.equal(rIdem.events.length, 0);
    assert.deepEqual(rIdem.gaps, {});
    assert.equal(rIdem.nextCursors.herdr, 9);
    assert.equal(rIdem.tasks.length, 1);

    const rViaCall = await registry.call("hub.reconcile", { cursors: rFull.nextCursors }, { profileMarker: profileA });
    assert.equal(rViaCall.events.length, 0);
    assert.deepEqual(rViaCall.gaps, {});
    assert.equal(rViaCall.nextCursors.herdr, 9);

    // Stale cursor=1 (older than retained seq 5) -> gaps.herdr === true + authoritative tasks snapshot!
    herdrMock.setTask(d1.hubTaskId, { status: "waiting_input", waitingPrompt: "Need approval?" });
    const rGap = await registry.reconcile({ profileMarker: profileA, cursors: { herdr: 1 } });
    assert.equal(rGap.gaps.herdr, true, "stale cursor triggers gap: true");
    assert.equal(rGap.tasks.length, 1);
    assert.equal(rGap.tasks[0].status, "waiting_input", "reconcile refreshes authoritative task status");
    assert.equal(rGap.tasks[0].waitingPrompt, "Need approval?");
    assert.equal(rGap.nextCursors.herdr, 10); // seq 10 emitted by status transition

    // Fresh registry instance reloads persisted state.json across host restarts!
    const registryReloaded = createHubRegistry({
      adapters: [herdrMock],
      payloadStore: store,
      tasksDir,
      eventRingSize: 5,
    });
    const rAfterRestart = await registryReloaded.reconcile({ profileMarker: profileA, cursors: rGap.nextCursors });
    assert.equal(rAfterRestart.events.length, 0);
    assert.deepEqual(rAfterRestart.gaps, {});
    assert.equal(rAfterRestart.tasks.length, 1);
    assert.equal(rAfterRestart.tasks[0].pagelensTaskId, "idem-1");
  }

  // =========================================================================
  // 6. Closing host stdin / host.close() NEVER cancels running external tasks
  // =========================================================================
  {
    const tasksDir = path.join(tmpRoot, "hub-tasks-close");
    const store = createPayloadStore({ rootDir: path.join(tmpRoot, "hub-payloads-close") });
    const herdrMock = createMockAdapter("herdr", { available: true, title: "Herdr" });
    const registry = createHubRegistry({ adapters: [herdrMock], payloadStore: store, tasksDir });

    const stdin = new PassThrough();
    const written = [];
    let exitCode = null;
    const host = attachStdio(stdin, (m) => written.push(m), {
      hubRegistry: registry,
      exit: (code) => {
        exitCode = code;
      },
    });

    const marker = "cccccccc-1111-2222-3333-444444444444";
    stdin.write(encodeMessage({ type: "hub.attach", protocol: 1, profileMarker: marker }));
    stdin.write(
      encodeMessage({
        type: "hub.call",
        callId: "run-1",
        method: "task.dispatch",
        args: { hubId: "herdr", pagelensTaskId: "long-task-1", title: "Long Running Job" },
      }),
    );

    const waitFor = async (pred, label) => {
      for (let i = 0; i < 100 && !pred(); i += 1) {
        await new Promise((r) => setTimeout(r, 15));
      }
      assert.ok(pred(), `timeout waiting for ${label}`);
    };

    await waitFor(() => written.some((m) => m.type === "hub.result" && m.callId === "run-1"), "dispatch result");
    const created = written.find((m) => m.type === "hub.result" && m.callId === "run-1").result;
    assert.equal(created.status, "running");

    // Close host stdin (simulating Chrome Service Worker idle unload / disconnect!)
    stdin.end();
    await waitFor(() => exitCode === 0, "attachStdio finish(0)");
    assert.equal(host.isHubAttached(), false, "transport detached on close");

    // External task MUST STILL BE RUNNING and cancel MUST NEVER have been called!
    assert.equal(herdrMock.counts().cancelCalls, 0, "closing stdin/host MUST NOT call adapter.cancel");
    assert.equal(herdrMock.getTask(created.hubTaskId).status, "running", "external task remains running");

    // Detach-only task.cancel (stopRemote: false) ALSO must not call adapter.cancel!
    const detached = await registry.call("task.cancel", { pagelensTaskId: "long-task-1", stopRemote: false }, { profileMarker: marker });
    assert.equal(detached.detached, true);
    assert.equal(herdrMock.counts().cancelCalls, 0, "stopRemote: false must not call adapter.cancel");
    assert.equal(herdrMock.getTask(created.hubTaskId).status, "running");

    // ONLY explicit task.cancel (stopRemote: true) cancels the remote task!
    const cancelled = await registry.call("task.cancel", { pagelensTaskId: "long-task-1", stopRemote: true }, { profileMarker: marker });
    assert.equal(cancelled.status, "cancelled");
    assert.equal(herdrMock.counts().cancelCalls, 1, "explicit cancel invokes adapter.cancel once");
    assert.equal(herdrMock.getTask(created.hubTaskId).status, "cancelled");

    // Also test real spawned pagelens-host.mjs process with isolated HOME
    const spawnHome = path.join(tmpRoot, "spawn-home");
    fs.mkdirSync(spawnHome, { recursive: true });
    const child = spawn(process.execPath, [hostPath], {
      stdio: ["pipe", "pipe", "pipe"],
      env: { ...process.env, HOME: spawnHome },
    });
    const childFrames = [];
    const childDone = new Promise((resolve, reject) => {
      let buf = Buffer.alloc(0);
      const timer = setTimeout(() => reject(new Error("spawned host hub.attach timeout")), 5000);
      child.stdout.on("data", (chunk) => {
        buf = Buffer.concat([buf, chunk]);
        let parsed;
        while ((parsed = tryReadMessage(buf))) {
          buf = parsed.rest;
          childFrames.push(parsed.msg);
        }
      });
      child.on("error", (e) => {
        clearTimeout(timer);
        reject(e);
      });
      child.on("exit", (code) => {
        clearTimeout(timer);
        resolve(code);
      });
    });

    child.stdin.write(encodeMessage({ type: "hub.attach", protocol: 1, profileMarker: "spawn-test-1" }));
    child.stdin.write(encodeMessage({ op: "hub", method: "config.get", profileMarker: "spawn-test-1" }));
    child.stdin.end();
    const code = await childDone;
    assert.equal(code, 0, "spawned host exits cleanly with 0 on stdin EOF");
    assert.ok(childFrames.some((f) => f.type === "hub.ready" && f.protocol === 1), `expected hub.ready in ${JSON.stringify(childFrames)}`);
    assert.ok(childFrames.some((f) => f.op === "hub" && f.ok && f.result.defaultHub === "opc-os"), `expected op:hub config.get in ${JSON.stringify(childFrames)}`);
  }

  // =========================================================================
  // 7. handleRequest op:"hub" oversized payload auto-externalization
  // =========================================================================
  {
    const store = createPayloadStore({ rootDir: path.join(tmpRoot, "single-shot-payloads") });
    const tasksDir = path.join(tmpRoot, "single-shot-tasks");
    const mock = createMockAdapter("herdr", { available: true });
    mock.setNextDispatchSummary("汉".repeat(380_000)); // ~1.14 MB UTF-8
    const registry = createHubRegistry({ adapters: [mock], payloadStore: store, tasksDir });

    const out = await handleRequest(
      {
        op: "hub",
        method: "task.dispatch",
        profileMarker: "single-shot-1",
        args: { hubId: "herdr", pagelensTaskId: "big-1", title: "Big Result" },
      },
      { hubRegistry: registry },
    );
    assert.equal(out.ok, true);
    assert.equal(out.op, "hub");
    assert.equal(out.externalized, true);
    assert.ok(utf8ByteLength(out) < MAX_NATIVE_FRAME_BYTES);
    const parsed = JSON.parse(store.get(out.payloadRef).text);
    assert.equal(parsed.summary.length, 380_000);
  }

  console.log("PASS native-hub-core");
} finally {
  fs.rmSync(tmpRoot, { recursive: true, force: true });
}
