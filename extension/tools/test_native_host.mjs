import strict from "node:assert/strict";
import {
  NATIVE_HOST_NAME,
  closeIdleNativeTransport,
  closeNativeTransport,
  createNativeRpcTransport,
  describeNativeError,
  execNativeShell,
  formatExecResult,
  getNativeTransportStats,
  installHint,
  nativeFs,
  nativeSavedTabGroups,
  nativeSend,
  pingNativeHost,
} from "../lib/native-host.js";

function assert(cond, msg) {
  if (!cond) throw new Error(msg);
}

assert(NATIVE_HOST_NAME === "com.pagelens.host", "host name");
assert(installHint("abcdefghijklmnopqrstuvwxyzabcdef").includes("--extension-id"), "install hint id");
assert(/未安装 Native Host/.test(describeNativeError(new Error("Specified native messaging host not found."))), "missing");
assert(/forbidden|对不上|未安装/.test(describeNativeError(new Error("Access to the specified native messaging host is forbidden."))), "forbidden");

const formatted = formatExecResult({
  ok: true,
  code: 0,
  stdout: "hello\n",
  stderr: "warn\n",
  timedOut: false,
  ms: 12,
  cwd: "/tmp",
});
assert(/exit 0/.test(formatted) && /hello/.test(formatted) && /warn/.test(formatted), "format ok");
assert(/本机命令失败|boom/.test(formatExecResult({ ok: false, error: "boom" })), "format err");
assert(/无输出/.test(formatExecResult({ ok: true, code: 0, stdout: "", stderr: "" })), "format empty");

globalThis.chrome = {
  runtime: {
    id: "abcdefghijklmnopqrstuvwxyzabcdef",
    sendNativeMessage: async (name, msg) => {
      assert(name === NATIVE_HOST_NAME, "name");
      if (msg.op === "ping") return { ok: true, op: "ping", version: "1.1.0" };
      if (msg.op === "fs" && msg.action === "stat") return { ok: true, kind: "directory", path: "/tmp/notes", name: "notes" };
      return { ok: false, error: "nope" };
    },
  },
};

const ping = await pingNativeHost();
assert(ping.ok && ping.version === "1.1.0" && ping.ms >= 0, "ping");
const stat = await nativeFs({ action: "stat", path: "/tmp/notes" });
assert(stat.ok && stat.kind === "directory", "native fs");

const bad = await nativeSend({ op: "exec" });
assert(bad.ok === false, "exec mocked fail");

const local = {};
chrome.storage = { local: {
  get: async (key) => ({ [key]: local[key] }),
  set: async (items) => Object.assign(local, items),
} };
const reads = [];
chrome.runtime.sendNativeMessage = async (_, msg) => {
  reads.push(msg);
  return { ok: true, groups: [], profileMarker: msg.profileMarker };
};
assert((await nativeSavedTabGroups()).ok, "bound native saved group list");
assert((await nativeSavedTabGroups({ profileMarker: "wrong" })).ok, "caller cannot override profile marker");
assert(reads[0].profileMarker === reads[1].profileMarker && reads[0].profileMarker.length === 36, "stable local marker");
let lookupAttempts = 0;
chrome.runtime.sendNativeMessage = async (_, msg) => ++lookupAttempts === 1
  ? { ok: false, code: "PROFILE_MARKER_MISMATCH" }
  : { ok: true, groups: [], profileMarker: msg.profileMarker };
assert((await nativeSavedTabGroups()).ok && lookupAttempts === 2, "first read waits for local storage flush");
lookupAttempts = 0;
assert(!(await nativeSavedTabGroups({ action: "open" })).ok && lookupAttempts === 1, "never retry native actions");
chrome.runtime.sendNativeMessage = async () => ({ ok: true, groups: [] });
assert((await nativeSavedTabGroups()).code === "HOST_UPDATE_REQUIRED", "reject unbound list from old host");
chrome.extension = { inIncognitoContext: true };
assert(!(await nativeSavedTabGroups()).ok, "incognito cannot read persistent groups");
delete chrome.extension;

const originalTimer = globalThis.setTimeout;
const deadlines = [];
try {
  globalThis.setTimeout = (fn, ms) => {
    deadlines.push(ms);
    return originalTimer(fn, ms);
  };
  chrome.runtime.sendNativeMessage = async (_, msg) => ({ ok: true, commandMs: msg.timeoutMs });
  for (const [requested, expected] of [[undefined, 60000], [180000, 180000], [400000, 300000]]) {
    const result = await execNativeShell({ command: "true", timeoutMs: requested });
    assert(result.commandMs === expected && deadlines.at(-1) > expected, "wait for the host exit status");
  }
} finally {
  globalThis.setTimeout = originalTimer;
}

chrome.runtime.sendNativeMessage = async () => {
  throw new Error("Specified native messaging host not found.");
};
const miss = await pingNativeHost();
assert(miss.ok === false && /未安装/.test(miss.error), "ping missing");

console.log("PASS native-host client");

function fakeEvent() {
  const listeners = new Set();
  return {
    addListener: (listener) => listeners.add(listener),
    removeListener: (listener) => listeners.delete(listener),
    emit: (...args) => {
      for (const listener of [...listeners]) listener(...args);
    },
  };
}

async function withFakeNative(run, { page } = {}) {
  const previous = {
    chrome: globalThis.chrome,
    setTimeout: globalThis.setTimeout,
    clearTimeout: globalThis.clearTimeout,
  };
  const ports = [];
  const oneShots = [];
  const timers = new Set();
  const transports = [];
  const permissions = { onRemoved: fakeEvent() };
  let now = 0;

  const runtime = {
    id: "abcdefghijklmnopqrstuvwxyzabcdef",
    connectNative(name) {
      strict.equal(name, NATIVE_HOST_NAME);
      const port = {
        sent: [],
        disconnectCount: 0,
        onMessage: fakeEvent(),
        onDisconnect: fakeEvent(),
        postMessage(message) {
          strict.equal(port.disconnectCount, 0, "cannot post on a closed port");
          port.sent.push(structuredClone(message));
        },
        disconnect() {
          port.disconnectCount++;
        },
        hostDisconnect(message = "Native host has exited.") {
          port.disconnectCount++;
          runtime.lastError = { message };
          try {
            port.onDisconnect.emit(port);
          } finally {
            delete runtime.lastError;
          }
        },
      };
      ports.push(port);
      return port;
    },
    async sendNativeMessage(name, message) {
      strict.equal(name, NATIVE_HOST_NAME);
      oneShots.push(structuredClone(message));
      return { ok: true, channel: "oneshot" };
    },
  };
  globalThis.chrome = { runtime, permissions };
  if (page) globalThis.window = page;
  globalThis.setTimeout = (fn, ms) => {
    const timer = {
      fn,
      ms,
      at: now + ms,
      unref() { this.unrefed = true; },
    };
    timers.add(timer);
    return timer;
  };
  globalThis.clearTimeout = (timer) => timers.delete(timer);

  try {
    await run({
      runtime, permissions, ports, oneShots, timers,
      createTransport(options) {
        const transport = createNativeRpcTransport({ now: () => now, ...options });
        transports.push(transport);
        return transport;
      },
      advance(ms) {
        now += ms;
        for (const timer of [...timers].sort((a, b) => a.at - b.at)) {
          if (timer.at <= now && timers.delete(timer)) timer.fn();
        }
      },
    });
  } finally {
    closeNativeTransport("test_cleanup");
    for (const transport of transports) transport.close("test_cleanup");
    Object.assign(globalThis, previous);
    if (page) delete globalThis.window;
  }
}

const flushDispatch = () => new Promise(resolve => setImmediate(resolve));
const fsStat = (path) => ({ op: "fs", action: "stat", path });

function rpcReply(port, request, result) {
  strict.equal(request.type, "rpc.call");
  strict.ok(request.callId, "RPC calls carry a correlation ID");
  port.onMessage.emit({ type: "rpc.result", callId: request.callId, ok: true, result });
}

async function warmPort(transport, ports) {
  const ping = transport.send({ op: "ping" });
  await flushDispatch();
  const port = ports.at(-1);
  rpcReply(port, port.sent.at(-1), { ok: true });
  strict.deepEqual(await ping, { ok: true });
  return port;
}

await withFakeNative(async ({ ports, oneShots, timers, advance }) => {
  const initialStats = getNativeTransportStats();
  strict.equal(initialStats.connected, false);
  strict.equal(ports.length, 0, "import and stats do not start a host");

  const reads = ["/first", "/second", "/third"].map(path => nativeFs({ action: "stat", path }));
  await flushDispatch();
  strict.equal(ports.length, 1, "cold concurrent calls share one port");
  const [port] = ports;
  strict.equal(port.sent.length, 3, "same-budget cold calls are sent before the first reply");
  strict.deepEqual(port.sent.map(({ payload }) => payload), ["/first", "/second", "/third"].map(fsStat));
  closeIdleNativeTransport("inbox_disabled");
  strict.equal(port.disconnectCount, 0, "idle close preserves protocol negotiation");

  rpcReply(port, port.sent[0], { ok: true, path: "/first" });
  await flushDispatch();
  strict.equal(port.sent.length, 3, "multiplex does not open a second port for followers already sent");
  strict.equal(new Set(port.sent.map(({ callId }) => callId)).size, 3);
  strict.deepEqual(port.sent.map(({ payload }) => payload), ["/first", "/second", "/third"].map(fsStat));
  const [, second, third] = port.sent;
  rpcReply(port, { type: "rpc.call", callId: "unknown" }, { ok: true, path: "mismatch" });
  rpcReply(port, third, { ok: true, path: "/third" });
  rpcReply(port, third, { ok: true, path: "duplicate" });
  const shell = await execNativeShell({ command: "true" });
  strict.deepEqual(shell, { ok: true, channel: "oneshot" });
  strict.equal(oneShots.length, 1);
  strict.equal(oneShots[0].op, "exec");
  strict.equal(port.sent.length, 3, "exec bypasses the busy RPC port");
  strict.equal(ports.length, 1, "exec opens no additional persistent port");
  closeIdleNativeTransport("inbox_disabled");
  strict.equal(port.disconnectCount, 0, "idle close preserves active nativeFs");
  rpcReply(port, second, { ok: true, path: "/second" });

  strict.deepEqual((await Promise.all(reads)).map(result => result.path), ["/first", "/second", "/third"]);
  const stats = getNativeTransportStats();
  strict.equal(stats.connected, true);
  strict.equal(stats.protocolMode, "multiplex");
  strict.equal(stats.inFlight, 0);
  strict.equal(stats.connectCount, initialStats.connectCount + 1);
  strict.ok(stats.reuseHits >= initialStats.reuseHits + 2);
  strict.equal(stats.fallbackOneShotCount, initialStats.fallbackOneShotCount + 1);
  strict.deepEqual([...timers].map(({ ms, unrefed }) => [ms, unrefed]), [[90_000, true]]);
  closeIdleNativeTransport("inbox_disabled");
  strict.equal(port.disconnectCount, 1, "idle close immediately releases the port");
  strict.equal(getNativeTransportStats().connected, false);
  advance(90_000);
  strict.equal(port.disconnectCount, 1, "explicit close clears the idle timer");
});

await withFakeNative(async ({ createTransport, ports, oneShots, advance }) => {
  const transport = createTransport();
  const first = transport.send(fsStat("/legacy-first"));
  const next = transport.send(fsStat("/legacy-next"));
  const long = transport.send(fsStat("/legacy-long"), { timeoutMs: 30_001 });
  await flushDispatch();
  const [port] = ports;
  strict.equal(port.sent.filter((message) => message.type === "rpc.call").length, 3, "same-budget and longer cold calls share the first port");
  port.onMessage.emit({ ok: false, error: "未知 op：(空)" });
  await flushDispatch();
  strict.deepEqual(port.sent.filter((message) => message.type !== "rpc.call"), [fsStat("/legacy-first")], "strip the envelope and keep legacy sends serial");
  strict.deepEqual(oneShots, [fsStat("/legacy-long")], "long calls queued during negotiation move to the isolated lane");
  strict.deepEqual(await long, { ok: true, channel: "oneshot" });
  strict.equal(transport.stats().protocolMode, "serial");
  port.onMessage.emit({ ok: true, path: "/legacy-first" });
  strict.deepEqual(await first, { ok: true, path: "/legacy-first" });
  await flushDispatch();
  strict.deepEqual(port.sent.at(-1), fsStat("/legacy-next"));
  port.onMessage.emit({ ok: true, path: "/legacy-next" });
  strict.deepEqual(await next, { ok: true, path: "/legacy-next" });
  strict.equal(ports.length, 1);

  const active = transport.send(fsStat("/still-active"), { timeoutMs: 2000 });
  const expiresInQueue = transport.send(fsStat("/never-posted"), { timeoutMs: 1000 });
  await flushDispatch();
  const sentBeforeExpiry = port.sent.length;
  advance(1000);
  strict.deepEqual(await expiresInQueue, { ok: false, error: "Native Host 超时（1s）" });
  strict.equal(port.sent.length, sentBeforeExpiry, "an expired queued call is never sent");
  strict.equal(port.disconnectCount, 0, "a queued timeout cannot close the active serial request's port");
  port.onMessage.emit({ ok: true, path: "/still-active" });
  strict.deepEqual(await active, { ok: true, path: "/still-active" });

  const slow = transport.send(fsStat("/legacy-slow"), { timeoutMs: 1000 });
  const recovered = transport.send(fsStat("/after-timeout"));
  await flushDispatch();
  strict.deepEqual(port.sent.at(-1), fsStat("/legacy-slow"));
  advance(1000);
  strict.equal(port.disconnectCount, 1, "serial timeout closes the port immediately");
  strict.deepEqual(await slow, { ok: false, error: "Native Host 超时（1s）" });
  await flushDispatch();
  strict.equal(ports.length, 2, "queued work opens a replacement after an active serial timeout");
  const replacement = ports.at(-1);
  if (replacement.sent[0].type === "rpc.call") {
    replacement.onMessage.emit({ ok: false, error: "Unknown op: empty" });
    await flushDispatch();
  }
  strict.deepEqual(replacement.sent.at(-1), fsStat("/after-timeout"));
  port.onMessage.emit({ ok: true, path: "stale old port" });
  replacement.onMessage.emit({ ok: true, path: "/after-timeout" });
  strict.deepEqual(await recovered, { ok: true, path: "/after-timeout" });

  transport.close("test_closed_serial");
  const isolated = fsStat("/known-legacy-long");
  strict.deepEqual(await transport.send(isolated, { timeoutMs: 30_001 }), { ok: true, channel: "oneshot" });
  strict.deepEqual(oneShots, [fsStat("/legacy-long"), isolated]);
  strict.equal(ports.length, 2, "a known serial host does not open a port for an isolated call");
});

await withFakeNative(async ({ createTransport, ports, oneShots, timers, advance }) => {
  const transport = createTransport();
  const message = fsStat("/long-first-call");
  const long = transport.send(message, { timeoutMs: 40_000 });
  await flushDispatch();
  const [port] = ports;
  strict.equal(port.sent[0].type, "rpc.call");
  advance(500);
  port.onMessage.emit({ ok: false, error: "unknown op" });
  strict.equal(port.sent.length, 1, "legacy host never gets the bare long operation on the shared port");
  strict.deepEqual(oneShots, [message]);
  strict.ok([...timers].some(({ ms }) => ms === 39_500), "one-shot keeps the deadline spent on negotiation");
  strict.deepEqual(await long, { ok: true, channel: "oneshot" });
});

await withFakeNative(async ({ createTransport, ports, advance }) => {
  const transport = createTransport();
  const port = await warmPort(transport, ports);
  const slow = transport.send(fsStat("/slow"), { timeoutMs: 1000 });
  const sibling = transport.send(fsStat("/fast"));
  await flushDispatch();
  const [slowCall, siblingCall] = port.sent.slice(-2);
  advance(1000);
  strict.deepEqual(await slow, { ok: false, error: "Native Host 超时（1s）" });
  strict.equal(port.disconnectCount, 0, "multiplex timeout keeps the port open");
  strict.equal(transport.stats().inFlight, 1);
  rpcReply(port, slowCall, { ok: true, path: "late" });
  rpcReply(port, siblingCall, { ok: true, path: "/fast" });
  strict.deepEqual(await sibling, { ok: true, path: "/fast" });
  strict.equal(port.disconnectCount, 1, "the stalled port closes once its remaining call finishes");
  strict.equal(ports.length, 1);

  const refused = transport.send(fsStat("/refused"));
  await flushDispatch();
  strict.equal(ports.length, 2, "a request after a multiplex timeout opens a fresh host");
  const replacement = ports.at(-1);
  const { callId } = replacement.sent.at(-1);
  replacement.onMessage.emit({ type: "rpc.result", callId, ok: false, code: "NOT_ALLOWED" });
  strict.deepEqual(await refused, { ok: false, error: "Native Host 调用失败。", code: "NOT_ALLOWED" });
});

await withFakeNative(async ({ createTransport, ports, advance }) => {
  const transport = createTransport();
  const port = await warmPort(transport, ports);
  const slow = transport.send(fsStat("/overlap-slow"), { timeoutMs: 1_000 });
  let siblingResult;
  const sibling = transport.send(fsStat("/overlap-sibling"), { timeoutMs: 8_000 })
    .then((result) => { siblingResult = result; return result; });
  await flushDispatch();
  const siblingCall = port.sent.at(-1);
  advance(1_000);
  strict.equal((await slow).ok, false);
  strict.equal(port.disconnectCount, 0, "the original port stays up for the call still in flight");
  const next = transport.send(fsStat("/overlap-legacy"));
  await flushDispatch();
  const fresh = ports.at(-1);
  strict.notEqual(fresh, port, "the replacement is opened while the original port is still finishing");
  fresh.onMessage.emit({ ok: false, error: "未知 op：(空)" });
  await flushDispatch();
  strict.equal(transport.stats().protocolMode, "serial");
  rpcReply(port, siblingCall, { ok: true, path: "/overlap-sibling" });
  await flushDispatch();
  strict.deepEqual(siblingResult, { ok: true, path: "/overlap-sibling" });
  fresh.onMessage.emit({ ok: true, path: "/overlap-legacy" });
  strict.deepEqual(await next, { ok: true, path: "/overlap-legacy" });
  await sibling;
  advance(8_000);
});

await withFakeNative(async ({ createTransport, ports, timers, advance }) => {
  const transport = createTransport({ idleMs: 40 });
  const port = await warmPort(transport, ports);
  strict.deepEqual([...timers].map(({ ms, unrefed }) => [ms, unrefed]), [[40, true]]);
  advance(39);
  const active = transport.send(fsStat("/before-idle"));
  await flushDispatch();
  advance(2);
  strict.equal(port.disconnectCount, 0, "new work cancels the old idle deadline");
  rpcReply(port, port.sent.at(-1), { ok: true });
  await active;
  advance(39);
  strict.equal(port.disconnectCount, 0, "idle countdown restarts after the response");
  advance(1);
  strict.equal(port.disconnectCount, 1);
  strict.equal(transport.stats().connected, false);
  await warmPort(transport, ports);
  strict.equal(ports.length, 2);
});

const page = new EventTarget();
await withFakeNative(async ({ createTransport, ports, timers }) => {
  const transport = createTransport();
  const port = await warmPort(transport, ports);
  strict.deepEqual([...timers].map(({ ms }) => ms), [45_000]);
  const active = transport.send(fsStat("/pagehide"));
  await flushDispatch();
  page.dispatchEvent(new Event("pagehide"));
  strict.equal(port.disconnectCount, 1, "pagehide immediately releases the port");
  strict.equal((await active).ok, false);
  strict.equal(ports.length, 1, "pagehide does not reissue even an active read");
}, { page });

await withFakeNative(async ({ createTransport, ports, oneShots }) => {
  const transport = createTransport();
  const logged = transport.send({ op: "events.append", entries: [] }, { timeoutMs: 20_000 });
  const listed = transport.send({ op: "fs", action: "readdir", root: "/inbox", rel: "" }, { timeoutMs: 12_000 });
  await flushDispatch();
  strict.equal(ports.length, 1, "a cold interpret log and inbox readdir share one connection");
  strict.equal(oneShots.length, 0, "the shorter readdir must not open another host before the first reply");
  strict.equal(ports[0].sent.length, 2, "the readdir frame is sent on the shared port before the probe replies");
  strict.equal(ports[0].sent[0].payload.op, "events.append");
  strict.equal(ports[0].sent[1].payload.action, "readdir");
  rpcReply(ports[0], ports[0].sent[1], { ok: true, entries: [] });
  strict.deepEqual(await listed, { ok: true, entries: [] });
  strict.equal(oneShots.length, 0);
  rpcReply(ports[0], ports[0].sent[0], { ok: true, appended: true });
  strict.deepEqual(await logged, { ok: true, appended: true });
});

await withFakeNative(async ({ createTransport, ports, advance }) => {
  const transport = createTransport();
  const list = transport.send({ op: "saved_tab_groups", action: "list" }, { timeoutMs: 20_000 });
  const ping = transport.send({ op: "ping" }, { timeoutMs: 12_000 });
  await flushDispatch();
  const [port] = ports;
  strict.equal(port.sent.length, 2, "different budgets share the cold port");
  port.onMessage.emit({ ok: false, error: "未知 op：(空)" });
  port.onMessage.emit({ ok: false, error: "未知 op：(空)" });
  await flushDispatch();
  const bare = port.sent.filter((message) => message.type !== "rpc.call");
  strict.equal(bare.length, 1, "legacy bare resends stay serial");
  strict.equal(bare[0].action, "list");
  port.onMessage.emit({ ok: true, groups: ["kept"] });
  await flushDispatch();
  strict.equal(port.sent.filter((message) => message.type !== "rpc.call").at(-1).op, "ping");
  port.onMessage.emit({ ok: true, op: "ping", version: "old" });
  strict.deepEqual(await list, { ok: true, groups: ["kept"] });
  strict.deepEqual(await ping, { ok: true, op: "ping", version: "old" });
});

await withFakeNative(async ({ createTransport, ports, advance }) => {
  const transport = createTransport();
  let listSettled = false;
  const list = transport.send({ op: "saved_tab_groups", action: "list" }, { timeoutMs: 20_000 })
    .then((result) => { listSettled = true; return result; });
  const ping = transport.send({ op: "ping" }, { timeoutMs: 12_000 });
  await flushDispatch();
  const [port] = ports;
  advance(12_000);
  strict.deepEqual(await ping, { ok: false, error: "Native Host 超时（12s）" });
  strict.equal(port.disconnectCount, 0, "the timed out probe must not drop the longer list");
  port.onMessage.emit({ ok: false, error: "未知 op：(空)" });
  port.onMessage.emit({ ok: false, error: "未知 op：(空)" });
  await flushDispatch();
  strict.equal(listSettled, false, "a late handshake error must not complete the list");
  const bare = port.sent.filter((message) => message.type !== "rpc.call");
  strict.equal(bare.at(-1)?.action, "list", "the list is resent bare after the handshake");
  port.onMessage.emit({ ok: true, groups: ["kept"] });
  strict.deepEqual(await list, { ok: true, groups: ["kept"] });
});

await withFakeNative(async ({ createTransport, ports, oneShots, advance }) => {
  const transport = createTransport();
  const long = transport.send(fsStat("/legacy-hold"), { timeoutMs: 40_000 });
  const list = transport.send({ op: "saved_tab_groups", action: "list" }, { timeoutMs: 1_000 });
  let writeResult;
  const write = transport.send({ op: "fs", action: "writeText", path: "/out.txt", text: "x" }, { timeoutMs: 5_000 })
    .then((result) => { writeResult = result; return result; });
  await flushDispatch();
  const [port] = ports;
  strict.equal(port.sent.filter((message) => message.type === "rpc.call").length, 3);
  port.onMessage.emit({ ok: false, error: "未知 op：(空)" });
  await flushDispatch();
  strict.equal(oneShots.length, 1, "the long call leaves the legacy port");
  strict.deepEqual(port.sent.filter((message) => message.type !== "rpc.call"), [{ op: "saved_tab_groups", action: "list" }]);
  advance(1_000);
  await flushDispatch();
  strict.deepEqual(await list, { ok: false, error: "Native Host 超时（1s）" });
  strict.equal(port.disconnectCount, 1, "the active legacy timeout closes the port");
  strict.deepEqual(
    port.sent.filter((message) => message.type !== "rpc.call"),
    [{ op: "saved_tab_groups", action: "list" }],
    "queued writeText is not delivered to the port that is closing",
  );
  strict.equal(writeResult, undefined, "the caller does not fail a write that was not sent");
  strict.equal(ports.length, 2, "the unsent write is moved to a replacement port");
  const frame = ports[1].sent.at(-1);
  strict.equal((frame.payload || frame).action, "writeText");
  if (frame.type === "rpc.call") rpcReply(ports[1], frame, { ok: true, path: "/out.txt" });
  else ports[1].onMessage.emit({ ok: true, path: "/out.txt" });
  strict.deepEqual(await write, { ok: true, path: "/out.txt" });
  await long;
});

await withFakeNative(async ({ createTransport, ports, advance }) => {
  const transport = createTransport();
  let pingSettled = false;
  const list = transport.send({ op: "saved_tab_groups", action: "list" }, { timeoutMs: 12_000 });
  const ping = transport.send({ op: "ping" }, { timeoutMs: 12_000 })
    .then((result) => { pingSettled = true; return result; });
  await flushDispatch();
  const [port] = ports;
  strict.equal(ports.length, 1);
  strict.equal(port.sent.length, 2, "a same-budget ping is sent with the slow list");
  strict.equal(port.sent[1].payload.op, "ping");
  advance(11_999);
  strict.equal(pingSettled, false, "the ping must not time out while its frame is already on the port");
  rpcReply(port, port.sent[1], { ok: true, op: "ping" });
  strict.deepEqual(await ping, { ok: true, op: "ping" });
  rpcReply(port, port.sent[0], { ok: true, groups: [] });
  strict.deepEqual(await list, { ok: true, groups: [] });

  transport.close("reset-cold");
  const short = transport.send({ op: "ping" }, { timeoutMs: 12_000 });
  const longer = transport.send({ op: "saved_tab_groups", action: "open", groupId: "g" }, { timeoutMs: 65_000 });
  await flushDispatch();
  const opened = ports.at(-1);
  strict.equal(ports.length, 2);
  strict.equal(opened.sent.length, 2, "a longer follower is sent on the cold port");
  strict.equal(opened.sent[1].payload.action, "open");
  rpcReply(opened, opened.sent[0], { ok: true, op: "ping" });
  rpcReply(opened, opened.sent[1], { ok: true, opened: true });
  strict.deepEqual(await short, { ok: true, op: "ping" });
  strict.deepEqual(await longer, { ok: true, opened: true });
});

await withFakeNative(async ({ createTransport, ports, advance }) => {
  const transport = createTransport();
  const port = await warmPort(transport, ports);
  const results = [];
  for (let i = 0; i < 12; i += 1) {
    const pending = transport.send(fsStat(`/stuck-${i}`), { timeoutMs: 6_000 });
    await flushDispatch();
    advance(6_000);
    results.push(await pending);
    await flushDispatch();
  }
  strict.equal(results.every((result) => result.ok === false), true);
  strict.equal(new Set(results.map((result) => result.error)).size, 1);
  strict.equal(ports.length, 12, "stalled multiplex polls must not keep reusing one port");
  strict.equal(transport.stats().connected, false);
});

await withFakeNative(async ({ createTransport, ports, advance }) => {
  const transport = createTransport();
  const logged = transport.send({ op: "events.append", entries: [1] }, { timeoutMs: 20_000 });
  const listed = transport.send({ op: "fs", action: "readdir", root: "/inbox", rel: "" }, { timeoutMs: 12_000 });
  await flushDispatch();
  const [port] = ports;
  strict.equal(port.sent.length, 2);
  advance(12_000);
  strict.deepEqual(await listed, { ok: false, error: "Native Host 超时（12s）" });
  strict.equal(port.disconnectCount, 0, "a short timeout before the first reply keeps the longer call's port");
  rpcReply(port, port.sent[0], { ok: true, appended: true });
  strict.deepEqual(await logged, { ok: true, appended: true });
});

await withFakeNative(async ({ createTransport, ports, oneShots }) => {
  const transport = createTransport();
  const cold = transport.send({ op: "ping" });
  await flushDispatch();
  ports[0].hostDisconnect();
  strict.match((await cold).error, /意外退出/);
  strict.equal(ports.length, 1, "a disconnect on the first use does not retry");

  const port = await warmPort(transport, ports);
  const reads = ["/retry-first", "/retry-next"].map(path => transport.send(fsStat(path)));
  const mutations = [
    ...["writeText", "writeBytes", "deleteFile", "ensureDir", "claimInboxJob"].map(action => ({ op: "fs", action })),
    { op: "clipboard_write" },
    { op: "saved_tab_groups", action: "open" },
    { op: "saved_tab_groups", action: "delete" },
    { op: "events.append" },
  ];
  const writes = mutations.map(message => transport.send(message));
  await flushDispatch();
  strict.deepEqual(port.sent.slice(-mutations.length).map(({ payload }) => payload), mutations);
  port.hostDisconnect();
  for (const write of await Promise.all(writes)) strict.match(write.error, /意外退出/);
  await flushDispatch();
  strict.equal(ports.length, 3, "concurrent read retries share one replacement port");
  const replacement = ports.at(-1);
  const firstRetry = replacement.sent[0];
  rpcReply(replacement, firstRetry, { ok: true, path: firstRetry.payload.path });
  await flushDispatch();
  const nextRetry = replacement.sent.at(-1);
  strict.notEqual(firstRetry.callId, nextRetry.callId);
  rpcReply(replacement, nextRetry, { ok: true, path: nextRetry.payload.path });
  strict.deepEqual((await Promise.all(reads)).map(result => result.path), ["/retry-first", "/retry-next"]);
  strict.deepEqual(replacement.sent.map(({ payload }) => payload), [fsStat("/retry-first"), fsStat("/retry-next")]);

  const singleRetry = transport.send(fsStat("/retry-only-once"));
  await flushDispatch();
  replacement.hostDisconnect();
  await flushDispatch();
  strict.equal(ports.length, 4);
  ports.at(-1).hostDisconnect();
  strict.match((await singleRetry).error, /意外退出/);
  strict.equal(ports.length, 4, "second hangup never starts a third attempt");

  const hot = await warmPort(transport, ports);
  const fatal = transport.send({ op: "ping" });
  await flushDispatch();
  hot.hostDisconnect("Access to the specified native messaging host is forbidden.");
  strict.match((await fatal).error, /未安装 Native Host/);
  strict.equal(ports.length, 5, "fatal errors do not retry even on a reused port");
  strict.equal(oneShots.length, 0, "disconnects never replay through one-shot");
});

await withFakeNative(async ({ ports, permissions }) => {
  let granted = true;
  permissions.contains = async () => granted;
  permissions.request = async () => granted;
  const first = nativeSend({ op: "ping" }, { interactive: false });
  await flushDispatch();
  const [port] = ports;
  rpcReply(port, port.sent[0], { ok: true });
  strict.deepEqual(await first, { ok: true });
  const active = nativeSend(fsStat("/revoke"), { interactive: false });
  await flushDispatch();
  permissions.onRemoved.emit({ permissions: ["downloads"] });
  strict.equal(port.disconnectCount, 0);
  granted = false;
  permissions.onRemoved.emit({ permissions: ["nativeMessaging"] });
  strict.equal(port.disconnectCount, 1, "permission removal immediately releases the port");
  strict.equal(getNativeTransportStats().connected, false);
  strict.equal((await active).ok, false);
  strict.match((await nativeSend({ op: "ping" }, { interactive: false })).error, /未授予权限/);
  strict.equal(ports.length, 1, "permission removal and the next denied send do not reconnect");
});

await withFakeNative(async ({ createTransport, ports, oneShots, timers }) => {
  const transport = createTransport();
  const calls = [
    [{ op: "chooseProductDirectory" }, {}],
    [fsStat("/isolated"), { lane: "isolated" }],
    [fsStat("/forced"), { transport: "oneshot" }],
  ];
  for (const [message, options] of calls) {
    strict.deepEqual(await transport.send(message, options), { ok: true, channel: "oneshot" });
  }
  strict.deepEqual(oneShots, calls.map(([message]) => message));
  strict.equal(ports.length, 0, "isolated requests never start a shared port");
  strict.equal(timers.size, 0, "isolated requests leave no idle timer");
  strict.equal(transport.stats().fallbackOneShotCount, 3);
  globalThis.chrome.runtime = { sendNativeMessage: async () => ({ ok: true, channel: "replaced" }) };
  strict.deepEqual(await transport.send({ op: "ping" }), { ok: true, channel: "replaced" });
});

await withFakeNative(async ({ createTransport, runtime, oneShots, timers }) => {
  const transport = createTransport();
  let attempts = 0;
  runtime.connectNative = () => {
    attempts++;
    throw new Error("Specified native messaging host not found.");
  };
  strict.match((await transport.send({ op: "ping" })).error, /未安装 Native Host/);
  strict.equal(attempts, 1, "fatal synchronous connection failure is attempted once");

  let invalidDisconnects = 0;
  runtime.connectNative = () => ({ disconnect: () => invalidDisconnects++ });
  strict.match((await transport.send({ op: "ping" })).error, /无效端口/);
  strict.equal(invalidDisconnects, 1, "invalid connections with a disconnect method are released");
  strict.equal(transport.stats().connected, false);
  strict.equal(transport.stats().inFlight, 0);
  strict.equal(oneShots.length, 0, "connection setup failures do not send a one-shot request");
  strict.equal(timers.size, 0, "failed setup clears the request deadline");
});

await withFakeNative(async ({ createTransport, ports }) => {
  const transport = createTransport();
  const pending = transport.send({ op: "fs", action: "readText", path: "/job.json" });
  await flushDispatch();
  const port = ports.at(-1);
  const request = port.sent.at(-1);
  const payload = { ok: true, op: "fs", action: "readText", text: '{"id":"job-1","title":"可读任务"}', bytes: 28 };
  const json = JSON.stringify(payload);
  const mid = Math.ceil(json.length / 2);
  port.onMessage.emit({ type: "rpc.chunk", callId: request.callId, index: 0, data: json.slice(0, mid) });
  port.onMessage.emit({ type: "rpc.chunk", callId: request.callId, index: 1, data: json.slice(mid) });
  port.onMessage.emit({ type: "rpc.result", callId: request.callId, ok: true, chunked: true, count: 2 });
  strict.deepEqual(await pending, payload);
  strict.equal(JSON.parse((await pending).text).id, "job-1");

  const broken = transport.send({ op: "fs", action: "readText", path: "/broken.json" });
  await flushDispatch();
  const brokenRequest = port.sent.at(-1);
  port.onMessage.emit({ type: "rpc.chunk", callId: brokenRequest.callId, index: 0, data: "{\"ok\":true" });
  port.onMessage.emit({ type: "rpc.result", callId: brokenRequest.callId, ok: true, chunked: true, count: 2 });
  strict.equal((await broken).ok, false);
});

await withFakeNative(async ({ createTransport, ports }) => {
  const transport = createTransport();
  const port = await warmPort(transport, ports);
  const pending = transport.send({ op: "fs", action: "readText", path: "/retry-chunks" });
  await flushDispatch();
  const first = port.sent.at(-1);
  port.onMessage.emit({ type: "rpc.chunk", callId: first.callId, index: 0, data: "one" });
  port.onMessage.emit({ type: "rpc.chunk", callId: first.callId, index: 1, data: "two" });
  port.onMessage.emit({ type: "rpc.chunk", callId: first.callId, index: 2, data: "stale" });
  port.hostDisconnect();
  await flushDispatch();
  const retryPort = ports.at(-1);
  const retry = retryPort.sent.at(-1);
  strict.notEqual(retry.callId, first.callId);
  const payload = { ok: true, text: "fresh" };
  const json = JSON.stringify(payload);
  const mid = Math.ceil(json.length / 2);
  retryPort.onMessage.emit({ type: "rpc.chunk", callId: retry.callId, index: 0, data: json.slice(0, mid) });
  retryPort.onMessage.emit({ type: "rpc.chunk", callId: retry.callId, index: 1, data: json.slice(mid) });
  retryPort.onMessage.emit({ type: "rpc.result", callId: retry.callId, ok: true, chunked: true, count: 2 });
  strict.deepEqual(await pending, payload);
});

console.log("PASS native-host RPC transport");
