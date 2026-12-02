import assert from "node:assert/strict";
import {
  CHUNK_RAW_BYTES,
  HUB_ALARM_NAME,
  HUB_CONFIG_KEY,
  HUB_CURSORS_KEY,
  HUB_PROTOCOL,
  HUB_TASKS_KEY,
  MAX_INLINE_BYTES,
  createHubPort,
  reconnectDelay,
  utf8ByteLength,
} from "../lib/hub/port.js";
import {
  DEFAULT_HUB_CONFIG,
  DELEGATION_AUDIT_KEY,
  PROFILE_MARKER_KEY,
  TASK_TOKENS_KEY,
  installHubService,
} from "../lib/hub/client.js";

function flushMicrotasks(n = 8) {
  let p = Promise.resolve();
  for (let i = 0; i < n; i += 1) p = p.then(() => {});
  return p;
}

async function waitFor(fn, label = "condition", limitMs = 2000) {
  const start = Date.now();
  while (!fn()) {
    if (Date.now() - start > limitMs) throw new Error(`Timed out waiting for: ${label}`);
    await new Promise((r) => setTimeout(r, 5));
  }
}

function createMemoryStorage(initial = {}) {
  const data = structuredClone(initial);
  return {
    data,
    async get(keys) {
      if (typeof keys === "string") return { [keys]: structuredClone(data[keys]) };
      if (Array.isArray(keys)) {
        const out = {};
        for (const k of keys) out[k] = structuredClone(data[k]);
        return out;
      }
      return structuredClone(data);
    },
    async set(obj) {
      for (const [k, v] of Object.entries(obj || {})) data[k] = structuredClone(v);
    },
    async remove(keys) {
      for (const k of Array.isArray(keys) ? keys : [keys]) delete data[k];
    },
  };
}

function createFakeNativePort() {
  const port = {
    posted: [],
    disconnected: false,
    msgListeners: [],
    dcListeners: [],
    onMessage: { addListener: (fn) => port.msgListeners.push(fn) },
    onDisconnect: { addListener: (fn) => port.dcListeners.push(fn) },
    postMessage: (msg) => port.posted.push(structuredClone(msg)),
    disconnect: () => {
      port.disconnected = true;
    },
    emit: (msg) => port.msgListeners.forEach((fn) => fn(msg)),
    hostDisconnect: () => port.dcListeners.forEach((fn) => fn()),
  };
  return port;
}

function createFakeTimers() {
  let nextId = 1;
  const active = new Map();
  const history = [];
  return {
    history,
    active,
    setTimer(fn, ms) {
      const id = nextId++;
      const rec = { id, fn, ms, cleared: false };
      active.set(id, rec);
      history.push(rec);
      return id;
    },
    clearTimer(id) {
      const rec = active.get(id);
      if (rec) rec.cleared = true;
      active.delete(id);
    },
    fireLatest() {
      const rec = [...active.values()].at(-1);
      assert.ok(rec, "expected an active timer");
      active.delete(rec.id);
      rec.fn();
      return rec;
    },
  };
}

function createFakeRuntime(id = "pagelens-ext-id") {
  const listeners = [];
  const broadcasts = [];
  return {
    id,
    broadcasts,
    getURL: (p) => `chrome-extension://${id}/${p}`,
    onMessage: {
      addListener: (fn) => listeners.push(fn),
      removeListener: (fn) => {
        const idx = listeners.indexOf(fn);
        if (idx >= 0) listeners.splice(idx, 1);
      },
    },
    sendMessage: async (msg) => {
      broadcasts.push(structuredClone(msg));
    },
    dispatchMessage(msg, sender = { id }) {
      return new Promise((resolve) => {
        let handled = false;
        for (const fn of listeners) {
          const ret = fn(msg, sender, (resp) => {
            handled = true;
            resolve({ handled: true, response: resp });
          });
          if (ret === true) {
            handled = true;
            return;
          }
        }
        if (!handled) resolve({ handled: false, response: undefined });
      });
    },
  };
}

function createFakeAlarms() {
  const created = new Map();
  const listeners = [];
  return {
    created,
    async get(name) {
      return created.get(name) || null;
    },
    async create(name, info) {
      created.set(name, { name, ...info });
    },
    onAlarm: {
      addListener: (fn) => listeners.push(fn),
      removeListener: (fn) => {
        const idx = listeners.indexOf(fn);
        if (idx >= 0) listeners.splice(idx, 1);
      },
    },
    fire(name) {
      for (const fn of listeners) fn({ name });
    },
  };
}

// ============================================================================
// 1. Outbound Hub Port lifecycle, backoff, reconcile, idempotent seq, gaps, chunk upload
// ============================================================================
{
  const storageLocal = createMemoryStorage({
    [PROFILE_MARKER_KEY]: "11111111-2222-4333-8444-555555555555",
    [HUB_CURSORS_KEY]: { herdr: 2, orca: 10 },
  });
  const ports = [];
  const timers = createFakeTimers();
  const statuses = [];
  const appliedEvents = [];
  const appliedTaskSnapshots = [];
  let failOnSeq = null;
  let lastErr = "";

  const hubPort = createHubPort({
    connect: (hostName) => {
      assert.equal(hostName, "com.pagelens.host");
      const p = createFakeNativePort();
      ports.push(p);
      return p;
    },
    lastError: () => lastErr,
    storageLocal,
    onStatus: (s) => statuses.push(s),
    onEvent: async (ev) => {
      if (failOnSeq != null && ev.seq === failOnSeq) {
        throw new Error("simulated event apply failure");
      }
      appliedEvents.push(ev);
    },
    onTasks: async (tasks, meta) => {
      appliedTaskSnapshots.push({ tasks, meta });
    },
    setTimer: timers.setTimer,
    clearTimer: timers.clearTimer,
    now: () => 1_700_000_000_000,
    extensionVersion: () => "0.12.1",
    extensionId: () => "ext-test",
  });

  // Starts independently of agentGatewayEnabled and sends hub.attach (NEVER broker.start)
  hubPort.start();
  await flushMicrotasks();
  assert.equal(ports.length, 1);
  assert.equal(ports[0].posted.length, 1);
  assert.equal(ports[0].posted[0].type, "hub.attach");
  assert.equal(ports[0].posted[0].protocol, HUB_PROTOCOL);
  assert.equal(ports[0].posted[0].profileMarker, "11111111-2222-4333-8444-555555555555");
  assert.equal(ports[0].posted[0].defaultHub, "opc-os");
  assert.ok(!ports[0].posted.some((m) => m.type === "broker.start"), "must never send broker.start");

  // broker.error must NEVER tear down hub.attach
  ports[0].emit({ type: "broker.error", error: "已有 PageLens 网关" });
  assert.equal(ports[0].disconnected, false);

  // hub.ready immediately triggers hub.reconcile with persisted cursors
  ports[0].emit({
    type: "hub.ready",
    protocol: 1,
    hostVersion: "2.0.0",
    hubs: [
      { id: "opc-os", title: "OPC OS", available: false },
      { id: "herdr", title: "Herdr", available: true },
      { id: "orca", title: "Orca", available: true },
    ],
  });
  await flushMicrotasks();
  assert.equal(hubPort.isConnected(), true);
  assert.equal(hubPort.status().hostVersion, "2.0.0");

  const reconcileFrame = ports[0].posted.find((m) => m.type === "hub.reconcile");
  assert.ok(reconcileFrame, "hub.ready triggers hub.reconcile");
  assert.deepEqual(reconcileFrame.cursors, { herdr: 2, orca: 10 });
  assert.equal(reconcileFrame.profileMarker, "11111111-2222-4333-8444-555555555555");

  // Live event arriving while reconcile is still in flight is buffered and deduped
  ports[0].emit({
    type: "hub.event",
    profileMarker: "11111111-2222-4333-8444-555555555555",
    hubId: "herdr",
    seq: 4,
    event: { type: "task.progress", taskId: "t-1", status: "running", summary: "step 4" },
  });

  // Cursors must NOT be updated before reconcile applies events
  assert.deepEqual(storageLocal.data[HUB_CURSORS_KEY], { herdr: 2, orca: 10 });

  // Respond to reconcile with: duplicate seq 2, new seq 3, new seq 4, AND gap on orca!
  ports[0].emit({
    type: "hub.result",
    callId: reconcileFrame.callId,
    ok: true,
    result: {
      tasks: [
        { pagelensTaskId: "t-1", hubId: "herdr", status: "running", title: "Herdr job" },
        { pagelensTaskId: "t-2", hubId: "orca", status: "running", title: "Orca job" },
      ],
      events: [
        { hubId: "herdr", seq: 2, event: { type: "task.progress", taskId: "t-1", summary: "dup old" } },
        { hubId: "herdr", seq: 3, event: { type: "task.progress", taskId: "t-1", summary: "step 3" } },
        { hubId: "herdr", seq: 4, event: { type: "task.progress", taskId: "t-1", summary: "step 4" } },
      ],
      nextCursors: { herdr: 4, orca: 25 },
      gaps: { orca: true },
    },
  });
  await flushMicrotasks();

  // Verify gap handling: Orca task gets historyGap: true WITHOUT being marked failed/interrupted!
  assert.equal(appliedTaskSnapshots.length, 1);
  const orcaTask = appliedTaskSnapshots[0].tasks.find((t) => t.pagelensTaskId === "t-2");
  const herdrTask = appliedTaskSnapshots[0].tasks.find((t) => t.pagelensTaskId === "t-1");
  assert.equal(orcaTask.historyGap, true);
  assert.equal(orcaTask.status, "running", "gap must not mark task failed");
  assert.equal(herdrTask.historyGap, undefined);

  // Verify idempotent seq replay: seq 2 skipped, seq 3 applied once, buffered live seq 4 NOT duplicated!
  assert.deepEqual(
    appliedEvents.map((e) => [e.hubId, e.seq]),
    [
      ["herdr", 3],
      ["herdr", 4],
    ],
  );
  // Persisted cursors updated ONLY AFTER applying events
  assert.deepEqual(storageLocal.data[HUB_CURSORS_KEY], { herdr: 4, orca: 25 });

  // Verify cursor is NOT persisted if event application fails
  failOnSeq = 5;
  ports[0].emit({
    type: "hub.event",
    hubId: "herdr",
    seq: 5,
    event: { type: "task.progress", taskId: "t-1", summary: "will throw" },
  });
  await flushMicrotasks();
  assert.equal(storageLocal.data[HUB_CURSORS_KEY].herdr, 4, "cursor must not advance when onEvent throws");
  failOnSeq = null;

  // Duplicate seq <= 4 ignored; seq 5 retried succeeds and advances cursor
  ports[0].emit({ type: "hub.event", hubId: "herdr", seq: 4, event: { type: "dup" } });
  ports[0].emit({ type: "hub.event", hubId: "herdr", seq: 5, event: { type: "task.progress", summary: "ok now" } });
  await flushMicrotasks();
  assert.equal(storageLocal.data[HUB_CURSORS_KEY].herdr, 5);
  assert.deepEqual(appliedEvents.at(-1).seq, 5);

  // RPC call success, structured error, timeout, and >1MiB frame guard
  const okCall = hubPort.call("hubs.list", {});
  const okFrame = ports[0].posted.at(-1);
  assert.equal(okFrame.type, "hub.call");
  assert.equal(okFrame.method, "hubs.list");
  ports[0].emit({ type: "hub.result", callId: okFrame.callId, ok: true, result: { hubs: [] } });
  assert.deepEqual(await okCall, { hubs: [] });

  // Externalized hub.result (>1 MiB host response offloaded to payloadRef)
  const extCall = hubPort.call("task.status", { taskId: "big-out" });
  const extFrame = ports[0].posted.at(-1);
  ports[0].emit({
    type: "hub.result",
    callId: extFrame.callId,
    ok: true,
    externalized: true,
    payloadRef: { sha256: "ff00", bytes: 1_200_000, mime: "application/json", path: "/tmp/big" },
  });
  const extRes = await extCall;
  assert.equal(extRes.externalized, true);
  assert.equal(extRes.payloadRef.sha256, "ff00");

  const errCall = hubPort.call("task.dispatch", { hubId: "missing" });
  const errFrame = ports[0].posted.at(-1);
  ports[0].emit({
    type: "hub.result",
    callId: errFrame.callId,
    ok: false,
    error: { code: "HUB_NOT_FOUND", message: "未找到 Hub", retryable: false, hint: "选择在线 Hub" },
  });
  await assert.rejects(errCall, (e) => e.code === "HUB_NOT_FOUND" && e.retryable === false && e.hint === "选择在线 Hub");

  const timeoutCall = hubPort.call("task.status", { taskId: "slow" }, { timeoutMs: 5000 });
  timers.fireLatest();
  await assert.rejects(timeoutCall, (e) => e.code === "TIMEOUT" && e.retryable === true);

  await assert.rejects(
    hubPort.call("task.dispatch", { huge: "A".repeat(1024 * 1024) }),
    (e) => e.code === "PAYLOAD_TOO_LARGE" && e.retryable === false,
  );

  // uploadLargePayload (> 512 KiB): chunks each strictly < 512 KiB and reconstructs exact payload!
  const bigText = "行".repeat(250_000); // 750,000 UTF-8 bytes (> 512 KiB)
  assert.ok(utf8ByteLength(bigText) > MAX_INLINE_BYTES);
  const receivedChunks = new Map();
  const uploadPromise = hubPort.uploadLargePayload(bigText, { mime: "text/plain" });
  let expectedChunks = Math.ceil(utf8ByteLength(bigText) / CHUNK_RAW_BYTES);
  for (let i = 0; i < expectedChunks; i += 1) {
    await flushMicrotasks();
    const frame = ports[0].posted.at(-1);
    assert.equal(frame.type, "hub.call");
    assert.equal(frame.method, "payload.write_chunk");
    assert.ok(utf8ByteLength(frame) < MAX_INLINE_BYTES, `chunk frame ${i} must be < 512 KiB`);
    assert.equal(frame.args.chunkIndex, i);
    assert.equal(frame.args.totalChunks, expectedChunks);
    receivedChunks.set(i, Buffer.from(frame.args.base64Data, "base64"));
    ports[0].emit({ type: "hub.result", callId: frame.callId, ok: true, result: { ok: true } });
  }
  await flushMicrotasks();
  const commitFrame = ports[0].posted.at(-1);
  assert.equal(commitFrame.method, "payload.commit");
  assert.equal(commitFrame.args.mime, "text/plain");
  const rebuilt = Buffer.concat([...receivedChunks.values()]).toString("utf8");
  assert.equal(rebuilt, bigText, "chunked upload must reconstruct exact UTF-8 payload");
  ports[0].emit({
    type: "hub.result",
    callId: commitFrame.callId,
    ok: true,
    result: { sha256: "abc123", bytes: utf8ByteLength(bigText), mime: "text/plain", path: "/tmp/p1" },
  });
  const uploaded = await uploadPromise;
  assert.equal(uploaded.payloadRef.sha256, "abc123");

  // onDisconnect: state -> retrying, NEVER emits cancel or marks running tasks failed; exponential backoff + kick()
  const inflight = hubPort.call("targets.discover", {});
  const postedBeforeDisconnect = ports[0].posted.length;
  lastErr = "Native host has exited.";
  ports[0].hostDisconnect();
  await assert.rejects(inflight, (e) => e.code === "HUB_UNAVAILABLE" && e.retryable === true);
  assert.equal(hubPort.status().state, "retrying");
  assert.equal(ports[0].posted.length, postedBeforeDisconnect, "disconnect must never post cancel");
  assert.ok(!ports[0].posted.some((m) => m.method === "task.cancel"), "must never cancel remote tasks on disconnect");
  assert.equal(timers.history.at(-1).ms, 1000, "first backoff is 1s");

  // Fire 1s backoff -> connect fails -> 2s backoff
  timers.fireLatest();
  await flushMicrotasks();
  assert.equal(ports.length, 2);
  ports[1].hostDisconnect();
  assert.equal(timers.history.at(-1).ms, 2000, "second backoff is 2s");

  // kick() cancels backoff timer and immediately opens a new connection
  hubPort.kick();
  await flushMicrotasks();
  assert.equal(ports.length, 3, "kick() connects immediately without waiting for backoff");
  assert.equal(reconnectDelay(0), 1000);
  assert.equal(reconnectDelay(10), 60_000);

  hubPort.stop();
  assert.equal(hubPort.status().state, "offline");
}

// ============================================================================
// 2. SW Hub Controller (installHubService): pl.hub.* API, security, token lifecycle, notifications, alarms
// ============================================================================
{
  const storageLocal = createMemoryStorage({
    [PROFILE_MARKER_KEY]: "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee",
  });
  const storageSession = createMemoryStorage();
  const runtime = createFakeRuntime("pagelens-sw-test");
  const alarms = createFakeAlarms();
  const createdNotifications = [];
  let notifPermissionGranted = true;
  const borrowedTabs = new Map();
  const releasedTasks = [];

  const mockLeases = {
    transferTab(tabId, info) {
      borrowedTabs.set(tabId, info);
    },
    releaseBorrowedTabs(taskId) {
      releasedTasks.push(taskId);
      for (const [tabId, info] of borrowedTabs) {
        if (info.toTaskId === taskId) borrowedTabs.delete(tabId);
      }
    },
  };

  const ports = [];
  const timers = createFakeTimers();
  let serviceRef = null;
  const hubPort = createHubPort({
    connect: () => {
      const p = createFakeNativePort();
      ports.push(p);
      return p;
    },
    storageLocal,
    onEvent: (ev) => serviceRef.handlePortEvent(ev),
    onTasks: (tasks, meta) => serviceRef.handlePortTasks(tasks, meta),
    setTimer: timers.setTimer,
    clearTimer: timers.clearTimer,
    now: () => 1_700_000_100_000,
  });

  serviceRef = installHubService({
    port: hubPort,
    storageLocal,
    storageSession,
    runtime,
    alarms,
    notifications: {
      create: async (id, opts) => {
        createdNotifications.push({ id, opts });
        return id;
      },
    },
    permissions: {
      contains: async () => notifPermissionGranted,
    },
    leases: mockLeases,
    now: () => 1_700_000_100_000,
  });

  await flushMicrotasks();

  // 1-min alarm registered
  assert.ok(alarms.created.has(HUB_ALARM_NAME));
  assert.equal(alarms.created.get(HUB_ALARM_NAME).periodInMinutes, 1);

  // Connect hub port & finish reconcile
  ports[0].emit({
    type: "hub.ready",
    protocol: 1,
    hostVersion: "2.1.0",
    hubs: [
      { id: "opc-os", title: "OPC OS", available: true },
      { id: "herdr", title: "Herdr", available: true },
      { id: "orca", title: "Orca", available: true },
    ],
  });
  await flushMicrotasks();
  const recFrame = ports[0].posted.find((m) => m.type === "hub.reconcile");
  ports[0].emit({
    type: "hub.result",
    callId: recFrame.callId,
    ok: true,
    result: { tasks: [], events: [], nextCursors: {}, gaps: {} },
  });
  await flushMicrotasks();

  // Same-extension sender guard
  const foreign = await runtime.dispatchMessage({ type: "pl.hub.status" }, { id: "evil-extension-id" });
  assert.equal(foreign.handled, false, "must reject messages from other extensions");
  const unrelated = await runtime.dispatchMessage({ type: "pl.other.msg" }, { id: runtime.id });
  assert.equal(unrelated.handled, false, "must ignore non-pl.hub messages");

  // pl.hub.status
  const st = await runtime.dispatchMessage({ type: "pl.hub.status" });
  assert.equal(st.handled, true);
  assert.equal(st.response.ok, true);
  assert.equal(st.response.connected, true);
  assert.equal(st.response.defaultHub, DEFAULT_HUB_CONFIG.defaultHub);
  assert.equal(st.response.hubs.length, 3);

  // pl.hub.setConfig validates loopback endpoints & persists
  const badCfg = await runtime.dispatchMessage({
    type: "pl.hub.setConfig",
    hubEndpoints: { "agent-home": "https://evil.example.com:37070" },
  });
  assert.equal(badCfg.response.ok, false);
  assert.equal(badCfg.response.error.code, "INVALID_ENDPOINT");

  const cfgPromise = runtime.dispatchMessage({
    type: "pl.hub.setConfig",
    defaultHub: "herdr",
    repoMappings: [{ pattern: "https://github.com/acme/web", cwd: "~/code/web", hubId: "herdr" }],
    hubEndpoints: { "agent-home": "http://127.0.0.1:37070/" },
  });
  await flushMicrotasks();
  const cfgCall = ports[0].posted.at(-1);
  assert.equal(cfgCall.method, "config.set");
  assert.equal(cfgCall.args.defaultHub, "herdr", "config.set sends flat config matching native registry.mjs");
  assert.equal(cfgCall.args.hubEndpoints["agent-home"], "http://127.0.0.1:37070");
  ports[0].emit({ type: "hub.result", callId: cfgCall.callId, ok: true, result: { ok: true } });
  const cfgRes = await cfgPromise;
  assert.equal(cfgRes.response.ok, true);
  assert.equal(cfgRes.response.config.defaultHub, "herdr");
  assert.equal(storageLocal.data[HUB_CONFIG_KEY].hubEndpoints["agent-home"], "http://127.0.0.1:37070");

  // pl.hub.dispatch blocks incognito page content with EGRESS_BLOCKED
  const incog = await runtime.dispatchMessage({
    type: "pl.hub.dispatch",
    task: "summarize page",
    include: { pageText: true },
    page: { url: "https://secret.example/x", title: "Private", incognito: true },
    pageText: "confidential",
  });
  assert.equal(incog.response.ok, false);
  assert.equal(incog.response.error.code, "EGRESS_BLOCKED");

  // pl.hub.dispatch rejects forbidden callback scope and wildcard origin
  const badScope = await runtime.dispatchMessage({
    type: "pl.hub.dispatch",
    task: "run job",
    callbackScopes: ["cookies"],
    origin: "https://github.com",
  });
  assert.equal(badScope.response.ok, false);
  assert.equal(badScope.response.error.code, "TASK_SCOPE_VIOLATION");

  const badOrigin = await runtime.dispatchMessage({
    type: "pl.hub.dispatch",
    task: "run job",
    origins: ["*"],
  });
  assert.equal(badOrigin.response.ok, false);
  assert.equal(badOrigin.response.error.code, "TASK_SCOPE_VIOLATION");

  // pl.hub.dispatch with >512 KiB pageText offloads redacted payload, mints ephemeral task token out-of-band, borrows tab lease
  const syntheticApiKey = ["sk", "1234567890abcdefghij"].join("-");
  const hugePageText = `secret api_key=${syntheticApiKey} ` + "a".repeat(600_000);
  const dispatchPromise = runtime.dispatchMessage({
    type: "pl.hub.dispatch",
    task: "Fix failing test in PR https://github.com/acme/web/pull/1?token=leak",
    include: { pageText: true },
    page: { url: "https://github.com/acme/web/pull/1?token=leak", title: "PR #1" },
    pageText: hugePageText,
    sessionId: "sess-1",
    windowId: 10,
    tabId: 42,
    origin: "https://github.com",
  });

  // Answer chunk uploads + commit
  let uploadedTextParts = [];
  for (let i = 0; i < 10; i += 1) {
    await flushMicrotasks();
    const frame = ports[0].posted.at(-1);
    if (frame.method === "payload.write_chunk") {
      assert.ok(utf8ByteLength(frame) < MAX_INLINE_BYTES);
      uploadedTextParts.push(Buffer.from(frame.args.base64Data, "base64"));
      ports[0].emit({ type: "hub.result", callId: frame.callId, ok: true, result: { ok: true } });
    } else if (frame.method === "payload.commit") {
      ports[0].emit({
        type: "hub.result",
        callId: frame.callId,
        ok: true,
        result: { sha256: "deadbeef", bytes: 600_000, mime: "text/plain", path: "/tmp/p-text" },
      });
      break;
    }
  }
  const uploadedText = Buffer.concat(uploadedTextParts).toString("utf8");
  assert.ok(!uploadedText.includes(syntheticApiKey), "secrets must be redacted before offloading to disk");

  await waitFor(() => ports[0].posted.at(-1)?.method === "task.dispatch", "task.dispatch after payload.commit");
  const dispatchFrame = ports[0].posted.at(-1);
  assert.equal(dispatchFrame.method, "task.dispatch");
  assert.equal(dispatchFrame.args.hubId, "herdr", "uses configured defaultHub");
  assert.ok(dispatchFrame.args.callbackAuth?.token?.startsWith("plk_"), "mints ephemeral task token out-of-band");
  assert.deepEqual(dispatchFrame.args.callbackAuth.scopes, ["tabs:read", "page:read"]);
  assert.ok(!JSON.stringify(dispatchFrame.args.envelope).includes(dispatchFrame.args.callbackAuth.token), "token NEVER in prompt/envelope");
  assert.ok(!dispatchFrame.args.goal.includes(dispatchFrame.args.callbackAuth.token), "token NEVER in goal");
  assert.equal(dispatchFrame.args.envelope.page.url, "https://github.com/acme/web/pull/1", "URL query stripped");
  assert.equal(dispatchFrame.args.envelope.attachments[0].kind, "page_text");
  assert.equal(dispatchFrame.args.envelope.attachments[0].ref.sha256, "deadbeef");
  assert.ok(borrowedTabs.has(42), "tab lease transferred to task");

  const mintedToken = dispatchFrame.args.callbackAuth.token;
  const taskId = dispatchFrame.args.pagelensTaskId;

  ports[0].emit({
    type: "hub.result",
    callId: dispatchFrame.callId,
    ok: true,
    result: {
      hubId: "herdr",
      pagelensTaskId: taskId,
      hubTaskId: "herdr-t-1",
      status: "running",
      title: "Fix PR #1",
    },
  });
  const dispatchRes = await dispatchPromise;
  assert.equal(dispatchRes.response.ok, true);
  assert.equal(dispatchRes.response.task.status, "running");

  // Plaintext token must NEVER appear in persisted tasks, storageSession, audit log, or broadcasts!
  assert.ok(!JSON.stringify(storageLocal.data[HUB_TASKS_KEY]).includes(mintedToken));
  assert.ok(!JSON.stringify(storageSession.data[TASK_TOKENS_KEY]).includes(mintedToken));
  assert.ok(!JSON.stringify(storageLocal.data[DELEGATION_AUDIT_KEY]).includes(mintedToken));
  assert.ok(!JSON.stringify(runtime.broadcasts).includes(mintedToken));

  // pl.hub.answerDialog requires explicit userConfirmed === true
  const unconfirmedDialog = await runtime.dispatchMessage({
    type: "pl.hub.answerDialog",
    hubId: "herdr",
    taskId,
    keys: ["y", "Enter"],
    userConfirmed: false,
  });
  assert.equal(unconfirmedDialog.response.ok, false);
  assert.equal(unconfirmedDialog.response.error.code, "CONFIRMATION_REQUIRED");

  const confirmedDialogPromise = runtime.dispatchMessage({
    type: "pl.hub.answerDialog",
    hubId: "herdr",
    taskId,
    keys: ["y", "Enter"],
    userConfirmed: true,
  });
  await flushMicrotasks();
  const dialogCall = ports[0].posted.at(-1);
  assert.equal(dialogCall.method, "task.answer_dialog");
  assert.equal(dialogCall.args.userConfirmed, true);
  ports[0].emit({ type: "hub.result", callId: dialogCall.callId, ok: true, result: { ok: true } });
  assert.equal((await confirmedDialogPromise).response.ok, true);

  // pl.hub.findReference strips query/hash AND includes local repoMappings
  const findRefPromise = runtime.dispatchMessage({
    type: "pl.hub.findReference",
    url: "https://github.com/acme/web/pull/1?secret=xyz#diff",
  });
  await flushMicrotasks();
  const findRefCall = ports[0].posted.at(-1);
  assert.equal(findRefCall.method, "reference.find");
  assert.equal(findRefCall.args.url, "https://github.com/acme/web/pull/1");
  ports[0].emit({
    type: "hub.result",
    callId: findRefCall.callId,
    ok: true,
    result: { matches: [{ hubId: "orca", targetId: "wt-1", name: "pr-1", linked: true, preselect: true }], uniqueLinkedLive: true },
  });
  const findRefRes = await findRefPromise;
  assert.equal(findRefRes.response.ok, true);
  assert.equal(findRefRes.response.matches.length, 1);
  assert.equal(findRefRes.response.repoMatches[0].cwd, "~/code/web");

  // Desktop notifications: never on running heartbeats; fires once on waiting_input; suppressed when panel viewing
  ports[0].emit({
    type: "hub.event",
    hubId: "herdr",
    seq: 1,
    event: { type: "task.progress", pagelensTaskId: taskId, status: "running", summary: "compiling..." },
  });
  await waitFor(() => storageLocal.data[HUB_CURSORS_KEY]?.herdr === 1, "cursor reaches seq 1");
  assert.equal(createdNotifications.length, 0, "never notify on running heartbeat");

  // Panel actively viewing task suppresses waiting_input notification
  await runtime.dispatchMessage({ type: "pl.hub.panelViewing", taskId, active: true, windowId: 10 });
  ports[0].emit({
    type: "hub.event",
    hubId: "herdr",
    seq: 2,
    event: { type: "task.waiting_input", pagelensTaskId: taskId, status: "waiting_input", waitingPrompt: "Which branch?" },
  });
  await waitFor(() => storageLocal.data[HUB_CURSORS_KEY]?.herdr === 2, "cursor reaches seq 2");
  assert.equal(createdNotifications.length, 0, "suppressed while panel actively views task");

  // Panel stops viewing -> waiting_approval fires single notification, duplicate does not fire again
  await runtime.dispatchMessage({ type: "pl.hub.panelViewing", taskId, active: false, windowId: 10 });
  ports[0].emit({
    type: "hub.event",
    hubId: "herdr",
    seq: 3,
    event: { type: "task.waiting_approval", pagelensTaskId: taskId, status: "waiting_approval", blocked: { kind: "prompt", msg: "Allow edit?" } },
  });
  ports[0].emit({
    type: "hub.event",
    hubId: "herdr",
    seq: 4,
    event: { type: "task.waiting_approval", pagelensTaskId: taskId, status: "waiting_approval", blocked: { kind: "prompt", msg: "Still waiting" } },
  });
  await waitFor(() => storageLocal.data[HUB_CURSORS_KEY]?.herdr === 4, "cursor reaches seq 4");
  assert.equal(createdNotifications.length, 1, "fires single notification per transition");

  // Terminal event (completed) auto-revokes task token, releases borrowed tab lease, and fires completion notification (only when permission granted)
  notifPermissionGranted = false;
  ports[0].emit({
    type: "hub.event",
    hubId: "herdr",
    seq: 5,
    event: { type: "task.completed", pagelensTaskId: taskId, status: "completed", summary: "All green!" },
  });
  await waitFor(() => storageLocal.data[HUB_CURSORS_KEY]?.herdr === 5, "cursor reaches seq 5");
  assert.equal(createdNotifications.length, 1, "no notification when permission not granted");
  const tokenRecords = storageSession.data[TASK_TOKENS_KEY];
  assert.equal(tokenRecords.length, 1);
  assert.ok(tokenRecords[0].revokedAt != null, "ephemeral task token auto-revoked on terminal completed event");
  assert.equal(tokenRecords[0].revokedReason, "task_completed");
  assert.ok(releasedTasks.includes(taskId), "borrowed tab lease released on terminal event");
  assert.equal(borrowedTabs.size, 0);

  // pl.hub.cancel with stopRemote: true vs stopRemote: false
  const d2Promise = runtime.dispatchMessage({
    type: "pl.hub.dispatch",
    hubId: "orca",
    task: "Investigate crash",
    tabId: 77,
    origin: "https://github.com",
  });
  await waitFor(() => ports[0].posted.at(-1)?.method === "task.dispatch", "second task.dispatch");
  const d2Frame = ports[0].posted.at(-1);
  const taskId2 = d2Frame.args.pagelensTaskId;
  ports[0].emit({
    type: "hub.result",
    callId: d2Frame.callId,
    ok: true,
    result: { hubId: "orca", pagelensTaskId: taskId2, hubTaskId: "orca-2", status: "running" },
  });
  await d2Promise;

  const cancelPromise = runtime.dispatchMessage({ type: "pl.hub.cancel", hubId: "orca", taskId: taskId2, stopRemote: true });
  await flushMicrotasks();
  const cancelFrame = ports[0].posted.at(-1);
  assert.equal(cancelFrame.method, "task.cancel");
  ports[0].emit({ type: "hub.result", callId: cancelFrame.callId, ok: true, result: { status: "cancelled" } });
  const cancelRes = await cancelPromise;
  assert.equal(cancelRes.response.ok, true);
  assert.equal(cancelRes.response.tokenRevoked, true);
  assert.equal(cancelRes.response.leaseReleased, true);
  assert.equal(cancelRes.response.task.status, "cancelled");

  // Detach (stopRemote: false) must NOT call task.cancel on remote
  const postedCountBeforeDetach = ports[0].posted.length;
  const detachRes = await runtime.dispatchMessage({ type: "pl.hub.cancel", hubId: "orca", taskId: taskId2, stopRemote: false });
  assert.equal(detachRes.response.ok, true);
  assert.equal(ports[0].posted.length, postedCountBeforeDetach, "stopRemote: false never invokes remote task.cancel");

  // pl.hub.audit returns delegation log entries
  const auditRes = await runtime.dispatchMessage({ type: "pl.hub.audit", limit: 50 });
  assert.equal(auditRes.response.ok, true);
  assert.ok(auditRes.response.entries.length >= 3);
  assert.ok(auditRes.response.entries.some((e) => e.decision === "dispatched" && e.hub === "herdr"));
  assert.ok(auditRes.response.entries.some((e) => e.mode === "answer_dialog"));

  // Disconnect + 1-min alarm triggers port.kick() without marking running tasks failed
  ports[0].hostDisconnect();
  await flushMicrotasks();
  assert.equal(ports.length, 1);
  alarms.fire(HUB_ALARM_NAME);
  await flushMicrotasks();
  assert.equal(ports.length, 2, "1-min keepalive alarm kicks reconnect immediately");

  // Reconnect port[1] and test pl.hub.listHubs, pl.hub.discover, pl.hub.reply, pl.hub.focus, large screenshot offload, and failure rollback
  ports[1].emit({
    type: "hub.ready",
    protocol: 1,
    hostVersion: "2.1.0",
    hubs: [{ id: "herdr", title: "Herdr", available: true }],
  });
  await flushMicrotasks();
  const rec2 = ports[1].posted.find((m) => m.type === "hub.reconcile");
  ports[1].emit({ type: "hub.result", callId: rec2.callId, ok: true, result: { tasks: [], events: [], nextCursors: {}, gaps: {} } });
  await flushMicrotasks();

  const listP = runtime.dispatchMessage({ type: "pl.hub.listHubs" });
  await flushMicrotasks();
  const listF = ports[1].posted.at(-1);
  assert.equal(listF.method, "hubs.list");
  ports[1].emit({ type: "hub.result", callId: listF.callId, ok: true, result: { hubs: [{ id: "herdr", title: "Herdr", available: true }] } });
  assert.equal((await listP).response.hubs[0].id, "herdr");

  const discP = runtime.dispatchMessage({ type: "pl.hub.discover", hubId: "herdr" });
  await flushMicrotasks();
  const discF = ports[1].posted.at(-1);
  assert.equal(discF.method, "targets.discover");
  ports[1].emit({ type: "hub.result", callId: discF.callId, ok: true, result: { targets: [{ hubId: "herdr", targetId: "t9", title: "Codex" }] } });
  assert.equal((await discP).response.targets[0].targetId, "t9");

  const replyP = runtime.dispatchMessage({ type: "pl.hub.reply", hubId: "herdr", taskId, text: "Use main branch Bearer secret_token_12345" });
  await flushMicrotasks();
  const replyF = ports[1].posted.at(-1);
  assert.equal(replyF.method, "task.send");
  assert.ok(!replyF.args.text.includes("secret_token_12345"), "reply redacts Bearer token");
  ports[1].emit({ type: "hub.result", callId: replyF.callId, ok: true, result: { status: "running" } });
  assert.equal((await replyP).response.ok, true);

  const focusP = runtime.dispatchMessage({ type: "pl.hub.focus", hubId: "herdr", targetId: "t9" });
  await flushMicrotasks();
  const focusF = ports[1].posted.at(-1);
  assert.equal(focusF.method, "target.focus");
  ports[1].emit({ type: "hub.result", callId: focusF.callId, ok: true, result: { ok: true, opened: "herdr" } });
  assert.equal((await focusP).response.opened, "herdr");

  // Large screenshotDataUrl (> 512 KiB) offloaded via uploadLargePayload + dispatch failure rolls back task token & tab lease!
  const bigShot = "data:image/png;base64," + "B".repeat(560_000);
  const failDispatchP = runtime.dispatchMessage({
    type: "pl.hub.dispatch",
    hubId: "herdr",
    task: "Inspect UI screenshot",
    include: { screenshot: true },
    screenshotDataUrl: bigShot,
    tabId: 88,
    origin: "https://example.com",
  });
  for (let i = 0; i < 10; i += 1) {
    await flushMicrotasks();
    const frame = ports[1].posted.at(-1);
    if (frame.method === "payload.write_chunk") {
      assert.ok(utf8ByteLength(frame) < MAX_INLINE_BYTES);
      ports[1].emit({ type: "hub.result", callId: frame.callId, ok: true, result: { ok: true } });
    } else if (frame.method === "payload.commit") {
      assert.equal(frame.args.mime, "image/png");
      ports[1].emit({ type: "hub.result", callId: frame.callId, ok: true, result: { sha256: "shot123", bytes: 560_022, mime: "image/png", path: "/tmp/shot" } });
      break;
    }
  }
  await waitFor(() => ports[1].posted.at(-1)?.method === "task.dispatch", "screenshot task.dispatch");
  const shotDispatchF = ports[1].posted.at(-1);
  assert.equal(shotDispatchF.args.envelope.attachments[0].kind, "screenshot");
  assert.equal(shotDispatchF.args.envelope.attachments[0].ref.sha256, "shot123");
  assert.ok(borrowedTabs.has(88), "tab 88 borrowed before dispatch settles");
  const failedTokenId = shotDispatchF.args.callbackAuth.tokenId;
  ports[1].emit({
    type: "hub.result",
    callId: shotDispatchF.callId,
    ok: false,
    error: { code: "HUB_UNAVAILABLE", message: "Herdr offline", retryable: true },
  });
  const failRes = await failDispatchP;
  assert.equal(failRes.response.ok, false);
  assert.equal(failRes.response.error.code, "HUB_UNAVAILABLE");
  assert.ok(!borrowedTabs.has(88), "tab lease released on dispatch failure");
  const revokedRec = storageSession.data[TASK_TOKENS_KEY].find((r) => r.id === failedTokenId);
  assert.equal(revokedRec.revokedReason, "dispatch_failed", "task token rolled back on dispatch failure");

  serviceRef.stop();
}

// ============================================================================
// 3. securityDeps injection verification (merge compatibility with security-trust)
// ============================================================================
{
  const calls = [];
  const runtime = createFakeRuntime("sec-di-test");
  const svc = installHubService({
    port: {
      isConnected: () => true,
      status: () => ({ state: "connected", connected: true }),
      getHubs: () => [{ id: "opc-os", title: "OPC OS", available: true }],
      call: async (method, args) => {
        calls.push({ method, args });
        return { hubId: args.hubId, pagelensTaskId: args.pagelensTaskId, hubTaskId: "opc-1", status: "queued" };
      },
      uploadLargePayload: async () => ({ payloadRef: { sha256: "x", bytes: 1, mime: "text/plain", path: "/p" } }),
    },
    storageLocal: createMemoryStorage(),
    storageSession: createMemoryStorage(),
    runtime,
    securityDeps: {
      buildContextEnvelope: (input) => {
        calls.push({ sec: "buildContextEnvelope", goal: input.goal });
        return { envelope: { goal: input.goal, attachments: [] }, redactions: [{ type: "custom", count: 1 }], warnings: [], hasInjection: false };
      },
      sanitizeInboundHubOutput: (raw) => ({ text: String(raw || ""), wrapped: "", taint: "data", injection: null, redactions: [] }),
      redactForEgress: (text) => ({ text, redactions: [], totalRedactions: 0 }),
      stripSensitiveUrl: (u) => u,
      addTaskToken: async (spec) => {
        calls.push({ sec: "addTaskToken", scopes: spec.scopes });
        return { token: "plk_" + "X".repeat(43), info: { id: "custom_tok_1", scopes: spec.scopes, origins: spec.origins } };
      },
      revokeTaskToken: async (id, reason) => {
        calls.push({ sec: "revokeTaskToken", id, reason });
        return true;
      },
      delegationAuditLog: {
        entries: [],
        async append(e) {
          this.entries.push(e);
        },
        async list() {
          return this.entries.slice().reverse();
        },
      },
    },
  });

  const res = await runtime.dispatchMessage({
    type: "pl.hub.dispatch",
    task: "Test DI",
    origin: "https://example.com",
  });
  assert.equal(res.response.ok, true);
  assert.ok(calls.some((c) => c.sec === "buildContextEnvelope"));
  assert.ok(calls.some((c) => c.sec === "addTaskToken"));
  assert.equal(res.response.redactions[0].type, "custom");
  svc.stop();
}

console.log("PASS hub_port_lifecycle");
