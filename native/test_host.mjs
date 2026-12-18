import { deepStrictEqual } from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import { fileURLToPath } from "node:url";
import {
  DEFAULT_TIMEOUT_MS,
  HOST_NAME,
  HOST_VERSION,
  attachMcpStdio,
  encodeMessage,
  execCommand,
  handleFs,
  handleRequest,
  attachStdio,
  createHostMessageHandler,
  emitRpcResult,
  setBeforeExecSpawn,
  writeClipboardScript,
  isUnderAgentRoot,
  prepareOutboundHubFrame,
  safeJoinRoot,
  tryReadMessage,
} from "./pagelens-host.mjs";
import { pickProductDirectory, reapPickerProcesses } from "./product-directory-picker.mjs";

function assert(cond, msg) {
  if (!cond) throw new Error(msg);
}

{
  const bodies = ["first-clip", "second-clip"];
  const files = await Promise.all(bodies.map(async (body) => {
    await new Promise((resolve) => setImmediate(resolve));
    return writeClipboardScript(body);
  }));
  try {
    assert(new Set(files).size === bodies.length, "concurrent clipboard scripts must not share a path");
    files.forEach((file, index) => {
      assert(fs.readFileSync(file, "utf8") === bodies[index], "clipboard script was overwritten by the other request");
    });
  } finally {
    for (const file of files) fs.rmSync(file, { force: true });
  }
}

{
  const written = [];
  let exitCode = null;
  const stdin = new PassThrough();
  const registry = {
    async call() {
      await new Promise((resolve) => setTimeout(resolve, 200));
      return { defaultHub: "opc-os" };
    },
  };
  attachStdio(stdin, (message) => written.push(message), {
    hubRegistry: registry,
    exit: (code) => { exitCode = code; },
  });
  stdin.write(encodeMessage({ op: "hub", method: "config.get", profileMarker: "eof-delay" }));
  stdin.end();
  const deadline = Date.now() + 3000;
  while (exitCode == null && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  assert(exitCode === 0, `delayed hub config.get exit ${exitCode}`);
  assert(written.some((frame) => frame.op === "hub" && frame.ok === true && frame.result?.defaultHub === "opc-os"), "EOF dropped the in-flight hub reply");
}

// Delayed hub.attach (>1500ms) on stdin EOF must still emit hub.ready before registry.close().
{
  const stdin = new PassThrough();
  const profileMarker = "eof-attach";
  const config = { defaultHub: "opc-os", repoMappings: [], hubEndpoints: {} };
  const listed = {
    defaultHub: config.defaultHub,
    defaultAvailable: true,
    fallbackHub: null,
    fallbackReason: null,
    hubs: [{ id: config.defaultHub, available: true }],
  };
  const written = [];
  const shutdownEvents = [];
  const registry = {
    attachTransport() {},
    detachTransport() {},
    async listHubs({ profileMarker: marker }) {
      assert(marker === profileMarker, "hub.attach must list the requested profile");
      await new Promise((resolve) => setTimeout(resolve, 1600));
      assert(stdin.readableEnded, "the probe must still be running at stdin EOF");
      return listed;
    },
    async call(method, _args, { profileMarker: marker }) {
      assert(method === "config.get" && marker === profileMarker, "hub.config.get must use the requested profile");
      return config;
    },
    async close() {
      shutdownEvents.push("registry.close");
    },
  };
  const exited = new Promise((resolve) => {
    attachStdio(stdin, (frame) => {
      written.push(frame);
      if (frame.type === "hub.ready") shutdownEvents.push(frame.type);
    }, { makeHubRegistry: () => registry, exit: resolve });
  });
  stdin.write(encodeMessage({ type: "hub.attach", protocol: 1, profileMarker }));
  stdin.end(encodeMessage({ op: "hub", method: "config.get", profileMarker }));
  const exitCode = await Promise.race([
    exited,
    new Promise((_, reject) => setTimeout(() => reject(new Error("delayed hub.attach host did not exit")), 4500)),
  ]);
  assert(exitCode === 0, `delayed hub.attach host exit ${exitCode}`);
  deepStrictEqual(written.find((frame) => frame.type === "hub.ready"), {
    type: "hub.ready",
    protocol: 1,
    hostVersion: HOST_VERSION,
    profileMarker,
    ...listed,
  }, "EOF must preserve the complete hub.ready frame from the slow probe");
  deepStrictEqual(written.find((frame) => frame.op === "hub"), {
    ok: true,
    op: "hub",
    method: "config.get",
    result: config,
  }, "EOF must preserve the complete config.get reply");
  deepStrictEqual(shutdownEvents, ["hub.ready", "registry.close"], "close the owned registry after writing hub.ready");
}

const ping = await handleRequest({ op: "ping" });
assert(ping.ok && ping.name === HOST_NAME && ping.version, "ping");
assert(ping.capabilities?.fsCreateOnly === true, "ping advertises createOnly");
assert(ping.repoRoot && fs.existsSync(path.join(ping.repoRoot, "tools/media_helper.py")), "ping repoRoot");

const hostWrites = [];
const rpcHost = createHostMessageHandler({ write: (message) => hostWrites.push(message) });
const rpcCall = (callId, payload) => rpcHost.onMessage({ type: "rpc.call", callId, payload });
const waitForWrites = async (count) => {
  for (let i = 0; hostWrites.length < count && i < 100; i++) {
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  assert(hostWrites.length >= count, `expected ${count} RPC writes, got ${hostWrites.length}`);
};
const rpcPing = hostWrites.length;
await rpcCall("ping-capability", { op: "ping" });
await waitForWrites(rpcPing + 1);
assert(hostWrites[rpcPing].type === "rpc.result" && hostWrites[rpcPing].callId === "ping-capability" && hostWrites[rpcPing].ok === true, "RPC ping callId and success");
assert(hostWrites[rpcPing].result?.capabilities?.rpcMultiplex === true, "ping advertises RPC multiplex");
await rpcHost.onMessage({ op: "ping" });
await waitForWrites(rpcPing + 2);
assert(hostWrites[rpcPing + 1].ok && hostWrites[rpcPing + 1].op === "ping", "bare ping compatibility");

const rpcBase = hostWrites.length;
const slowRequest = rpcCall("slow-call", { op: "exec", command: "sleep 0.15; echo rpc-slow" });
const fastRequest = rpcCall("fast-call", { op: "exec", command: "echo rpc-fast" });
await Promise.all([slowRequest, fastRequest]);
await waitForWrites(rpcBase + 2);
const rpcResults = hostWrites.slice(rpcBase, rpcBase + 2);
assert(rpcResults[0].type === "rpc.result" && rpcResults[1].type === "rpc.result", "concurrent calls return RPC results");
assert(rpcResults[0].callId === "fast-call" && rpcResults[1].callId === "slow-call", "RPC results preserve callId on out-of-order completion");
assert(rpcResults[0].ok && /rpc-fast/.test(rpcResults[0].result.stdout), "fast RPC response matches fast call");
assert(rpcResults[1].ok && /rpc-slow/.test(rpcResults[1].result.stdout), "slow RPC response matches slow call");

const errorBase = hostWrites.length;
await rpcCall("business-error", { op: "nope" });
await waitForWrites(errorBase + 1);
assert(hostWrites[errorBase].type === "rpc.result" && hostWrites[errorBase].callId === "business-error", "business error is RPC result");
assert(hostWrites[errorBase].ok === true && hostWrites[errorBase].result?.ok === false, "business error stays inside successful RPC envelope");
const afterErrorBase = hostWrites.length;
await rpcCall("after-business-error", { op: "ping" });
await waitForWrites(afterErrorBase + 1);
assert(hostWrites[afterErrorBase].callId === "after-business-error" && hostWrites[afterErrorBase].ok && hostWrites[afterErrorBase].result?.ok, "RPC remains usable after business error");

const invalidBase = hostWrites.length;
await rpcHost.onMessage({ type: "rpc.call", callId: "invalid-frame", payload: null });
await waitForWrites(invalidBase + 1);
assert(hostWrites[invalidBase].type === "rpc.result" && hostWrites[invalidBase].callId === "invalid-frame", "invalid RPC frame returns result");
assert(hostWrites[invalidBase].ok === false && hostWrites[invalidBase].error === "Invalid rpc.call frame", "invalid RPC frame reports a failure");
await rpcHost.close();

const unknown = await handleRequest({ op: "nope" });
assert(unknown.ok === false && /未知/.test(unknown.error), "unknown op");

const empty = await execCommand({ command: "  " });
assert(empty.ok === false && /不能为空/.test(empty.error), "empty command");

const rel = await execCommand({ command: "echo x", cwd: "tmp" });
assert(rel.ok === false && /绝对路径/.test(rel.error), "cwd relative");

const blockedOpen = await execCommand({ command: "open /tmp" });
assert(blockedOpen.ok === false && /已拦截/.test(blockedOpen.error), "block open");

const echo = await execCommand({ command: "echo pagelens-host-ok", cwd: os.tmpdir() });
assert(echo.ok && echo.code === 0 && /pagelens-host-ok/.test(echo.stdout), "echo: " + echo.stdout);
assert(echo.cwd === path.resolve(os.tmpdir()), "cwd resolved");

const fail = await execCommand({ command: "exit 7" });
assert(fail.ok && fail.code === 7, "exit code");

const timed = await execCommand({ command: "sleep 5", timeoutMs: 200 });
assert(timed.ok && timed.timedOut && timed.code === 124, "timeout");
assert(timed.ms < 4000, "timeout should not wait full sleep: " + timed.ms);

const framed = encodeMessage({ op: "ping" });
const decoded = tryReadMessage(framed);
assert(decoded.msg.op === "ping" && decoded.rest.length === 0, "frame");
assert(tryReadMessage(framed.subarray(0, 3)) === null, "partial header");
assert(DEFAULT_TIMEOUT_MS === 60_000, "default timeout");

const hostPath = fileURLToPath(new URL("./pagelens-host.mjs", import.meta.url));
const child = spawn(process.execPath, [hostPath], { stdio: ["pipe", "pipe", "pipe"] });
const reply = await new Promise((resolve, reject) => {
  let buf = Buffer.alloc(0);
  const timer = setTimeout(() => reject(new Error("stdio ping timeout")), 4000);
  child.stdout.on("data", (chunk) => {
    buf = Buffer.concat([buf, chunk]);
    try {
      const parsed = tryReadMessage(buf);
      if (parsed) {
        clearTimeout(timer);
        resolve(parsed.msg);
        child.kill();
      }
    } catch (err) {
      clearTimeout(timer);
      reject(err);
    }
  });
  child.on("error", reject);
  child.stdin.write(encodeMessage({ op: "ping" }));
  child.stdin.end();
});
assert(reply.ok && reply.op === "ping", "stdio ping");

{
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "pagelens-eof-"));
  const file = path.join(root, "big.txt");
  const text = "m".repeat(100_000);
  fs.writeFileSync(file, text);
  const hostProc = spawn(process.execPath, [hostPath], { stdio: ["pipe", "pipe", "pipe"] });
  const chunks = [];
  hostProc.stdout.on("data", (chunk) => chunks.push(chunk));
  hostProc.stderr.on("data", () => {});
  hostProc.stdin.on("error", () => {});
  try {
    hostProc.stdin.write(encodeMessage({ op: "fs", action: "readText", path: file }));
    hostProc.stdin.end();
    const code = await new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        hostProc.kill("SIGKILL");
        reject(new Error(`host still alive after large read EOF, stdout=${Buffer.concat(chunks).length}`));
      }, 4000);
      hostProc.once("exit", (status) => {
        clearTimeout(timer);
        resolve(status);
      });
    });
    const buf = Buffer.concat(chunks);
    const parsed = tryReadMessage(buf);
    assert(code === 0, `large read host exit ${code}`);
    assert(buf.length > 65536, `stdout kept only ${buf.length} bytes after EOF`);
    assert(parsed?.msg?.text === text, "stdin EOF truncated the readText reply still queued on stdout");
  } finally {
    try { hostProc.kill("SIGKILL"); } catch { /* already gone */ }
    fs.rmSync(root, { recursive: true, force: true });
  }
}

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "pagelens-fs-"));
try {
  const rel = await handleRequest({ op: "fs", action: "stat", path: "relative" });
  assert(rel.ok === false && /绝对路径/.test(rel.error), "fs relative");

  const missing = await handleRequest({ op: "fs", action: "stat", path: path.join(tmp, "nope") });
  assert(missing.ok === false && missing.code === "ENOENT" && /不存在/.test(missing.error), "fs missing");

  const st = await handleRequest({ op: "fs", action: "stat", path: tmp });
  assert(st.ok && st.kind === "directory" && st.path === path.resolve(tmp), "fs stat dir");

  const nested = path.join(tmp, "cache", "docs");
  const ensured = await handleFs({ action: "ensureDir", path: nested });
  assert(ensured.ok && ensured.kind === "directory" && fs.existsSync(nested), "fs ensureDir");

  const wrote = await handleFs({ action: "writeText", root: tmp, rel: "yt-x/meta.json", text: '{"ok":1}\n' });
  assert(wrote.ok && wrote.path === "yt-x/meta.json", "fs write");
  const created = await handleFs({ action: "writeText", root: tmp, rel: "notes/new.md", text: "fresh", createOnly: true });
  assert(created.ok && created.created === true, "fs createOnly creates");
  const clash = await handleFs({ action: "writeText", root: tmp, rel: "notes/new.md", text: "replaced", createOnly: true });
  assert(clash.ok === false && clash.code === "EEXIST", "fs createOnly does not overwrite: " + clash.error);
  assert(fs.readFileSync(path.join(tmp, "notes/new.md"), "utf8") === "fresh", "createOnly leaves the existing file");
  const replaced = await handleFs({ action: "writeText", root: tmp, rel: "notes/new.md", text: "replaced" });
  assert(replaced.ok && fs.readFileSync(path.join(tmp, "notes/new.md"), "utf8") === "replaced", "plain write still overwrites");
  const read = await handleFs({ action: "readText", root: tmp, rel: "yt-x/meta.json" });
  assert(read.ok && read.text.includes('"ok":1'), "fs read");

  const listed = await handleFs({ action: "readdir", root: tmp, rel: "" });
  assert(listed.ok && listed.entries.some((e) => e.name === "yt-x" && e.kind === "directory"), "fs readdir");

  const escape = handleFs({ action: "writeText", root: tmp, rel: "../secret.md", text: "x" });
  assert(escape.ok === false && /不合法|超出/.test(escape.error), "fs escape " + escape.error);

  const badExt = handleFs({ action: "writeText", root: tmp, rel: "x.bin", text: "x" });
  assert(badExt.ok === false && /只能写入/.test(badExt.error), "fs ext");

  fs.mkdirSync(path.join(tmp, "find-skills"));
  fs.writeFileSync(path.join(tmp, "find-skills", "SKILL.md"), "---\nname: find-skills\ndescription: 搜\n---\n正文\n");
  fs.mkdirSync(path.join(tmp, "bulky"));
  fs.writeFileSync(path.join(tmp, "bulky", "SKILL.md"), `---\nname: bulky\ndescription: 头\n---\n${"x".repeat(80000)}`);
  fs.mkdirSync(path.join(tmp, "node_modules", "fake"), { recursive: true });
  fs.writeFileSync(path.join(tmp, "node_modules", "fake", "SKILL.md"), "---\nname: leak\n---\nno\n");
  const scanned = await handleFs({ action: "scanSkills", path: tmp });
  assert(scanned.ok && scanned.count === 2, "scanSkills count " + scanned.count);
  assert(scanned.files.some((f) => f.path === "find-skills/SKILL.md"), "scanSkills path");
  assert(scanned.files.every((f) => !f.text && !f.body), "scanSkills meta only");
  assert(scanned.files.find((f) => f.name === "bulky")?.when === "头", "scanSkills head only");

  let joinThrew = false;
  try {
    safeJoinRoot(tmp, "../etc/passwd");
  } catch {
    joinThrew = true;
  }
  assert(joinThrew, "safeJoin");

  const agentRoot = handleFs({ action: "readdir", path: "/", scope: "agent" });
  assert(agentRoot.ok === false && /已拦截/.test(agentRoot.error), "agent blocks /");
  const agentTmp = handleFs({ action: "readdir", root: tmp, rel: "", scope: "agent" });
  assert(agentTmp.ok && agentTmp.entries.some((e) => e.name === "yt-x"), "agent lists tmp");
  const agentSsh = handleFs({ action: "readText", path: path.join(os.homedir(), ".ssh", "id_rsa"), scope: "agent" });
  assert(agentSsh.ok === false && /敏感|拦截/.test(agentSsh.error), "agent blocks .ssh");
  const agentWrite = handleFs({ action: "writeText", root: tmp, rel: "no.md", text: "x", scope: "agent" });
  assert(agentWrite.ok === false && /写文件/.test(agentWrite.error), "agent cannot write");
  assert(isUnderAgentRoot(tmp) === true, "tmp is under agent roots");
} finally {
  fs.rmSync(tmp, { recursive: true, force: true });
}

const FRAME_LIMIT = 1024 * 1024;
{
  const bare = { ok: true, op: "fs", action: "readText", text: "", bytes: 0, path: "read.txt" };
  const wrapper = Buffer.byteLength(JSON.stringify({ type: "rpc.result", callId: "file-read", ok: true, result: bare })) - Buffer.byteLength(JSON.stringify(bare));
  const target = 1_048_561;
  let text = "a".repeat(Math.max(0, target - Buffer.byteLength(JSON.stringify(bare))));
  for (let i = 0; i < 8; i += 1) {
    bare.text = text;
    bare.bytes = text.length;
    const size = Buffer.byteLength(JSON.stringify(bare));
    if (size === target) break;
    text = "a".repeat(Math.max(0, text.length + (target - size)));
  }
  assert(Buffer.byteLength(JSON.stringify(bare)) === target, `bare file read should be ${target} bytes`);
  assert(prepareOutboundHubFrame(bare, null) === bare, "bare read under 1 MiB is delivered unchanged");
  const wrapped = { type: "rpc.result", callId: "file-read", ok: true, result: bare };
  assert(Buffer.byteLength(JSON.stringify(wrapped)) === target + wrapper, "rpc envelope is what pushes the read over the limit");
  assert(Buffer.byteLength(JSON.stringify(wrapped)) >= FRAME_LIMIT, "wrapped read must cross the frame limit");
  const frames = [];
  emitRpcResult((message) => frames.push(message), "file-read", bare);
  assert(frames.length > 1 && frames.every((frame) => Buffer.byteLength(JSON.stringify(frame)) < FRAME_LIMIT), "borderline read is split into native frames");
  assert(!frames.some((frame) => frame.code === "PAYLOAD_TOO_LARGE"), "a bare read under 1 MiB must not become PAYLOAD_TOO_LARGE");
  const done = frames.at(-1);
  assert(done?.type === "rpc.result" && done.callId === "file-read" && done.ok === true && done.chunked === true, "chunked result keeps the call");
  const joined = JSON.parse(frames.slice(0, -1).map((frame) => frame.data).join(""));
  assert(joined.text === bare.text && joined.ok === true, "chunks reassemble to the original read");
}

{
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pagelens-big-read-"));
  const file = path.join(dir, "read.txt");
  const callId = "big-read";
  try {
    let count = 349000;
    let bare = null;
    let bareBytes = 0;
    let wrappedBytes = 0;
    for (let attempt = 0; attempt < 12; attempt += 1) {
      fs.writeFileSync(file, "中".repeat(count));
      bare = await handleRequest({ op: "fs", action: "readText", path: file });
      assert(bare.ok === true && bare.truncated !== true, "boundary fixture is a full successful read");
      bareBytes = Buffer.byteLength(JSON.stringify(bare));
      wrappedBytes = Buffer.byteLength(JSON.stringify({ type: "rpc.result", callId, ok: true, result: bare }));
      if (bareBytes < FRAME_LIMIT && wrappedBytes >= FRAME_LIMIT) break;
      const overhead = Math.max(1, wrappedBytes - bareBytes);
      const aim = FRAME_LIMIT - Math.ceil(overhead / 2);
      const delta = Math.round((aim - bareBytes) / 3);
      count = Math.min(390000, Math.max(1, count + (delta === 0 ? (bareBytes < FRAME_LIMIT ? 1 : -1) : delta)));
    }
    assert(bareBytes < FRAME_LIMIT && wrappedBytes >= FRAME_LIMIT, `read boundary bare=${bareBytes} wrapped=${wrappedBytes}`);
    const frames = [];
    const host = createHostMessageHandler({ write: (message) => frames.push(message) });
    try {
      await host.onMessage({ op: "fs", action: "readText", path: file });
      assert(frames[0]?.ok === true && frames[0].bytes === bare.bytes, "bare read still succeeds on the host");
      const before = frames.length;
      await Promise.all([
        host.onMessage({ type: "rpc.call", callId, payload: { op: "fs", action: "readText", path: file } }),
        host.onMessage({ type: "rpc.call", callId: "ping-beside-big", payload: { op: "ping" } }),
      ]);
      const related = frames.slice(before).filter((message) => message.callId === callId);
      const done = related.find((message) => message.type === "rpc.result");
      const ping = frames.slice(before).find((message) => message.callId === "ping-beside-big");
      assert(done?.type === "rpc.result" && done.callId === callId && done.ok === true && done.chunked === true, "borderline read is delivered with its callId");
      assert(!related.some((message) => message.code === "PAYLOAD_TOO_LARGE"), "readable file must not be marked too large");
      assert(related.every((message) => Buffer.byteLength(JSON.stringify(message)) < FRAME_LIMIT), "every rpc frame stays under 1 MiB");
      const delivered = JSON.parse(related.filter((message) => message.type === "rpc.chunk").sort((a, b) => a.index - b.index).map((message) => message.data).join(""));
      assert(delivered.ok === true && delivered.text === bare.text, "caller receives the original file text");
      assert(ping?.type === "rpc.result" && ping.ok === true && ping.result?.ok === true, "concurrent ping on the same host still returns");
    } finally {
      await host.close();
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

if (process.platform !== "win32") {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pagelens-reap-"));
  const shellFile = path.join(dir, "shell.pid");
  const sleepFile = path.join(dir, "sleep.pid");
  const alive = (pid) => {
    try {
      process.kill(pid, 0);
      return true;
    } catch {
      return false;
    }
  };
  const waitForPid = async (file) => {
    const start = Date.now();
    while (Date.now() - start < 4000) {
      if (fs.existsSync(file)) {
        const pid = Number(fs.readFileSync(file, "utf8").trim());
        if (Number.isInteger(pid) && pid > 0 && alive(pid)) return pid;
      }
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    throw new Error(`pid file not ready: ${file}`);
  };
  let shellPid = 0;
  let sleepPid = 0;
  const frames = [];
  const host = createHostMessageHandler({ write: (message) => frames.push(message) });
  const pending = host.onMessage({
    type: "rpc.call",
    callId: "live-shell",
    payload: {
      op: "exec",
      command: `echo $$ > ${JSON.stringify(shellFile)}; sleep 30 & echo $! > ${JSON.stringify(sleepFile)}; wait`,
      cwd: dir,
      timeoutMs: 20000,
    },
  });
  try {
    shellPid = await waitForPid(shellFile);
    sleepPid = await waitForPid(sleepFile);
    assert(alive(shellPid) && alive(sleepPid), "shell and its sleep are both running before close");
    await host.close();
    let sleepGone = false;
    const deadline = Date.now() + 1500;
    while (Date.now() < deadline) {
      if (!alive(sleepPid)) { sleepGone = true; break; }
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    assert(sleepGone, `sleep ${sleepPid} survived host.close()`);
    await Promise.race([
      pending,
      new Promise((_, reject) => setTimeout(() => reject(new Error("exec still running after host.close()")), 2000)),
    ]);
    assert(!alive(shellPid), "login shell was not reaped");
    assert(!alive(sleepPid), "sleep descendant was not reaped");
  } finally {
    for (const pid of [sleepPid, shellPid]) {
      if (pid) {
        try { process.kill(pid, "SIGKILL"); } catch { /* already gone */ }
      }
    }
    await host.close().catch(() => {});
    fs.rmSync(dir, { recursive: true, force: true });
  }

  const writeStubborn = (root, { wait = true } = {}) => {
    const script = path.join(root, "ignore-term.mjs");
    const pidFile = path.join(root, "child.pid");
    fs.writeFileSync(script, [
      "import fs from 'node:fs';",
      "process.on('SIGTERM', () => {});",
      "process.on('SIGHUP', () => {});",
      "fs.writeFileSync(process.argv[2], String(process.pid));",
      "setInterval(() => {}, 1000);",
      "",
    ].join("\n"));
    return {
      pidFile,
      command: `${JSON.stringify(process.execPath)} ${JSON.stringify(script)} ${JSON.stringify(pidFile)} &${wait ? " wait" : ""}`,
    };
  };
  const killPid = (pid) => {
    if (!pid) return;
    try { process.kill(pid, "SIGKILL"); } catch { /* already gone */ }
  };

  {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "pagelens-reap-"));
    const shellFile = path.join(root, "shell.pid");
    const { pidFile, command: childCommand } = writeStubborn(root);
    const command = `echo $$ > ${JSON.stringify(shellFile)}; ${childCommand}`;
    let shellPid = 0;
    let childPid = 0;
    try {
      // The shell's stdio stays open while the child ignores SIGTERM, so the
      // exec promise resolves only after the forced kill. Check the grace window first.
      const timeoutMs = 1200;
      const started = Date.now();
      const pending = execCommand({ command, cwd: root, timeoutMs });
      shellPid = await waitForPid(shellFile);
      childPid = await waitForPid(pidFile);
      await new Promise((resolve) => setTimeout(resolve, Math.max(0, timeoutMs - (Date.now() - started)) + 500));
      assert(!alive(shellPid), "login shell exits on SIGTERM");
      assert(alive(childPid), "a descendant that ignores SIGTERM is still alive after the shell exits");
      let gone = false;
      const deadline = Date.now() + 2000;
      while (Date.now() < deadline) {
        if (!alive(childPid)) { gone = true; break; }
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
      assert(gone, `timeout left SIGTERM-ignoring descendant ${childPid} alive`);
      const result = await pending;
      assert(result.timedOut === true, "timeout path still reports the command as timed out");
    } finally {
      killPid(childPid);
      killPid(shellPid);
      fs.rmSync(root, { recursive: true, force: true });
    }
  }

  {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "pagelens-reap-"));
    const { pidFile, command } = writeStubborn(root);
    const hostProc = spawn(process.execPath, [hostPath], { stdio: ["pipe", "pipe", "pipe"] });
    let stderr = "";
    hostProc.stdout.on("data", () => {});
    hostProc.stderr.on("data", (chunk) => { stderr += chunk; });
    hostProc.stdin.on("error", () => {});
    let childPid = 0;
    try {
      hostProc.stdin.write(encodeMessage({ op: "exec", command, cwd: root, timeoutMs: 30000 }));
      childPid = await waitForPid(pidFile);
      const eofAt = Date.now();
      hostProc.stdin.end();
      const code = await new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          const childAlive = alive(childPid);
          hostProc.kill("SIGKILL");
          reject(new Error(`host still alive ${Date.now() - eofAt}ms after EOF (childAlive=${childAlive}); Chrome would have killed it\n${stderr}`));
        }, 2000);
        hostProc.once("exit", (status) => {
          clearTimeout(timer);
          resolve(status);
        });
      });
      const elapsed = Date.now() - eofAt;
      assert(elapsed < 2000, `host exited ${elapsed}ms after EOF, past Chrome's kill window`);
      assert(code === 0, `host exit ${code} ${stderr}`);
      assert(!alive(childPid), `pid ${childPid} survived host exit`);
    } finally {
      killPid(childPid);
      try { hostProc.kill("SIGKILL"); } catch { /* already gone */ }
      fs.rmSync(root, { recursive: true, force: true });
    }
  }

  {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "pagelens-reap-"));
    const { pidFile, command } = writeStubborn(root);
    const fastPidFile = path.join(root, "fast.pid");
    const hostProc = spawn(process.execPath, [hostPath], { stdio: ["pipe", "pipe", "pipe"] });
    let stderr = "";
    hostProc.stdout.on("error", () => {});
    hostProc.stdin.on("error", () => {});
    hostProc.stderr.on("data", (chunk) => { stderr += chunk; });
    let childPid = 0;
    let fastPid = 0;
    try {
      hostProc.stdin.write(encodeMessage({
        op: "exec",
        command: `echo $$ > ${JSON.stringify(fastPidFile)}; sleep 5`,
        cwd: root,
        timeoutMs: 30000,
      }));
      hostProc.stdin.write(encodeMessage({ op: "exec", command, cwd: root, timeoutMs: 30000 }));
      fastPid = await waitForPid(fastPidFile);
      childPid = await waitForPid(pidFile);
      const closedAt = Date.now();
      hostProc.stdout.destroy();
      hostProc.stdin.end();
      const code = await new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          hostProc.kill("SIGKILL");
          reject(new Error(`host still alive ${Date.now() - closedAt}ms after stdout EPIPE (childAlive=${alive(childPid)})\n${stderr}`));
        }, 2000);
        hostProc.once("exit", (status) => {
          clearTimeout(timer);
          resolve(status);
        });
      });
      assert(Date.now() - closedAt < 2000, "EPIPE must not skip shutdown, and shutdown must finish inside Chrome's kill window");
      assert(code === 0, `host exit ${code} after EPIPE ${stderr}`);
      assert(!alive(childPid), `pid ${childPid} survived a reply written after stdout closed`);
    } finally {
      killPid(childPid);
      killPid(fastPid);
      try { hostProc.kill("SIGKILL"); } catch { /* already gone */ }
      fs.rmSync(root, { recursive: true, force: true });
    }
  }

  {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "pagelens-reap-"));
    const { pidFile, command } = writeStubborn(root, { wait: false });
    const frames = [];
    const host = createHostMessageHandler({ write: (message) => frames.push(message) });
    let childPid = 0;
    const pending = host.onMessage({ op: "exec", command, cwd: root, timeoutMs: 20000 });
    try {
      childPid = await waitForPid(pidFile);
      const reparented = Date.now() + 4000;
      let ppid = 0;
      let pgid = 0;
      while (Date.now() < reparented) {
        const ps = spawnSync("ps", ["-o", "ppid=,pgid=", "-p", String(childPid)], { encoding: "utf8" });
        [ppid, pgid] = String(ps.stdout || "").trim().split(/\s+/).map(Number);
        if (ppid > 0 && pgid > 0 && ppid !== pgid && !alive(pgid)) break;
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
      assert(ppid > 0 && pgid > 0 && ppid !== pgid && !alive(pgid), `shell was still the parent (ppid=${ppid}, pgid=${pgid}); this case needs the leader to exit first`);
      const started = Date.now();
      await host.close();
      assert(!alive(childPid), `reparented pid ${childPid} still alive ${Date.now() - started}ms after host.close()`);
      await Promise.race([
        pending,
        new Promise((_, reject) => setTimeout(() => reject(new Error("exec still running after the leader's group was reaped")), 2000)),
      ]);
    } finally {
      killPid(childPid);
      await host.close().catch(() => {});
      fs.rmSync(root, { recursive: true, force: true });
    }
  }

  {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "pagelens-reap-"));
    const parentFile = path.join(root, "parent.pid");
    const childFile = path.join(root, "spawned.pid");
    const childScript = path.join(root, "spawned.mjs");
    const parentScript = path.join(root, "parent.mjs");
    fs.writeFileSync(childScript, [
      "import fs from 'node:fs';",
      "process.on('SIGTERM', () => {});",
      "process.on('SIGHUP', () => {});",
      "fs.writeFileSync(process.argv[2], String(process.pid));",
      "setInterval(() => {}, 1000);",
      "",
    ].join("\n"));
    fs.writeFileSync(parentScript, [
      "import { spawn } from 'node:child_process';",
      "import fs from 'node:fs';",
      "fs.writeFileSync(process.argv[2], String(process.pid));",
      "process.on('SIGTERM', () => {",
      "  const child = spawn(process.execPath, [process.argv[4], process.argv[3]], { stdio: 'ignore' });",
      "  child.unref();",
      "  setTimeout(() => process.exit(0), 40);",
      "});",
      "setInterval(() => {}, 1000);",
      "",
    ].join("\n"));
    const command = `${JSON.stringify(process.execPath)} ${JSON.stringify(parentScript)} ${JSON.stringify(parentFile)} ${JSON.stringify(childFile)} ${JSON.stringify(childScript)}`;
    const host = createHostMessageHandler({ write: () => {} });
    let parentPid = 0;
    let childPid = 0;
    const pending = host.onMessage({ op: "exec", command, cwd: root, timeoutMs: 20000 });
    try {
      parentPid = await waitForPid(parentFile);
      await host.close();
      assert(fs.existsSync(childFile), "SIGTERM handler did not start a same-group child");
      childPid = Number(fs.readFileSync(childFile, "utf8").trim());
      assert(!alive(childPid), `pid ${childPid} started from SIGTERM survived host.close()`);
      await Promise.race([
        pending,
        new Promise((_, reject) => setTimeout(() => reject(new Error("exec still running after SIGTERM replacement was reaped")), 2000)),
      ]);
    } finally {
      killPid(parentPid);
      killPid(childPid);
      if (!childPid && fs.existsSync(childFile)) killPid(Number(fs.readFileSync(childFile, "utf8").trim()));
      await host.close().catch(() => {});
      fs.rmSync(root, { recursive: true, force: true });
    }
  }

  {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "pagelens-reap-"));
    const parentFile = path.join(root, "parent.pid");
    const childFile = path.join(root, "spawned.pid");
    const childScript = path.join(root, "spawned.mjs");
    const parentScript = path.join(root, "parent.mjs");
    fs.writeFileSync(childScript, [
      "import fs from 'node:fs';",
      "process.on('SIGTERM', () => {});",
      "process.on('SIGHUP', () => {});",
      "fs.writeFileSync(process.argv[2], String(process.pid));",
      "setInterval(() => {}, 1000);",
      "",
    ].join("\n"));
    fs.writeFileSync(parentScript, [
      "import { spawn } from 'node:child_process';",
      "import fs from 'node:fs';",
      "fs.writeFileSync(process.argv[2], String(process.pid));",
      "process.on('SIGTERM', () => {",
      "  const child = spawn(process.execPath, [process.argv[4], process.argv[3]], { stdio: 'ignore' });",
      "  child.unref();",
      "  setTimeout(() => process.exit(0), 40);",
      "});",
      "setInterval(() => {}, 1000);",
      "",
    ].join("\n"));
    const command = `${JSON.stringify(process.execPath)} ${JSON.stringify(parentScript)} ${JSON.stringify(parentFile)} ${JSON.stringify(childFile)} ${JSON.stringify(childScript)}`;
    const hostProc = spawn(process.execPath, [hostPath], { stdio: ["pipe", "pipe", "pipe"] });
    let stderr = "";
    const stdout = [];
    hostProc.stdout.on("data", (chunk) => stdout.push(chunk));
    hostProc.stderr.on("data", (chunk) => { stderr += chunk; });
    hostProc.stdin.on("error", () => {});
    let childPid = 0;
    try {
      hostProc.stdin.write(encodeMessage({ op: "exec", command, cwd: root, timeoutMs: 1200 }));
      const reply = await new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error(`timed-out exec produced no reply\n${stderr}`)), 8000);
        const pull = () => {
          const buf = Buffer.concat(stdout);
          try {
            const parsed = tryReadMessage(buf);
            if (!parsed) return;
            clearTimeout(timer);
            resolve(parsed.msg);
          } catch (err) {
            clearTimeout(timer);
            reject(err);
          }
        };
        hostProc.stdout.on("data", pull);
        pull();
      });
      assert(reply.code === 124 && reply.timedOut === true, `timeout reply ${JSON.stringify(reply)}`);
      assert(fs.existsSync(childFile), "SIGTERM handler did not start a same-group child");
      childPid = Number(fs.readFileSync(childFile, "utf8").trim());
      assert(alive(childPid), `replacement pid ${childPid} was already dead when the command returned 124`);
      const eofAt = Date.now();
      hostProc.stdin.end();
      const code = await new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          hostProc.kill("SIGKILL");
          reject(new Error(`host still alive after timeout EOF (childAlive=${alive(childPid)})\n${stderr}`));
        }, 2000);
        hostProc.once("exit", (status) => {
          clearTimeout(timer);
          resolve(status);
        });
      });
      assert(Date.now() - eofAt < 2000, "reaping the timeout replacement must finish inside Chrome's kill window");
      assert(code === 0, `host exit ${code} ${stderr}`);
      assert(!alive(childPid), `pid ${childPid} started from SIGTERM survived host exit after code 124`);
    } finally {
      killPid(childPid);
      if (!childPid && fs.existsSync(childFile)) killPid(Number(fs.readFileSync(childFile, "utf8").trim()));
      try { hostProc.kill("SIGKILL"); } catch { /* already gone */ }
      fs.rmSync(root, { recursive: true, force: true });
    }
  }

  {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "pagelens-reap-"));
    const { pidFile, command } = writeStubborn(root);
    const lateFile = path.join(root, "after-epipe.pid");
    const hostProc = spawn(process.execPath, [hostPath], { stdio: ["pipe", "pipe", "pipe"] });
    let stderr = "";
    hostProc.stdout.on("error", () => {});
    hostProc.stdin.on("error", () => {});
    hostProc.stderr.on("data", (chunk) => { stderr += chunk; });
    let childPid = 0;
    try {
      hostProc.stdin.write(encodeMessage({ op: "exec", command, cwd: root, timeoutMs: 30000 }));
      hostProc.stdin.write(encodeMessage({
        op: "exec",
        command: "sleep 0.8; echo trigger-reply",
        cwd: root,
        timeoutMs: 30000,
      }));
      childPid = await waitForPid(pidFile);
      hostProc.stdout.destroy();
      const shutdownAt = Date.now();
      while (!stderr.includes("stdio shutdown")) {
        if (Date.now() - shutdownAt > 4000) throw new Error(`stdout close did not start shutdown\n${stderr}`);
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
      assert(hostProc.exitCode == null, "host exited before the stdin-open window");
      hostProc.stdin.write(encodeMessage({
        op: "exec",
        command: `echo $$ > ${JSON.stringify(lateFile)}; sleep 30`,
        cwd: root,
        timeoutMs: 30000,
      }));
      const code = await new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          hostProc.kill("SIGKILL");
          reject(new Error(`host still alive after EPIPE with stdin open (childAlive=${alive(childPid)}, late=${fs.existsSync(lateFile)})\n${stderr}`));
        }, 2000);
        hostProc.once("exit", (status) => {
          clearTimeout(timer);
          resolve(status);
        });
      });
      assert(code === 0, `host exit ${code} ${stderr}`);
      assert(!alive(childPid), `pid ${childPid} survived shutdown while stdin was still open`);
      assert(!fs.existsSync(lateFile), "exec sent after stdout EPIPE started a child");
    } finally {
      killPid(childPid);
      if (fs.existsSync(lateFile)) killPid(Number(fs.readFileSync(lateFile, "utf8").trim()));
      try { hostProc.kill("SIGKILL"); } catch { /* already gone */ }
      fs.rmSync(root, { recursive: true, force: true });
    }
  }

  {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "pagelens-reap-"));
    const pidFile = path.join(root, "late.pid");
    let release = () => {};
    const gate = new Promise((resolve) => { release = resolve; });
    setBeforeExecSpawn(() => gate);
    const frames = [];
    const host = createHostMessageHandler({ write: (message) => frames.push(message) });
    const pending = host.onMessage({
      op: "exec",
      command: `echo $$ > ${JSON.stringify(pidFile)}; sleep 30`,
      cwd: root,
      timeoutMs: 20000,
    });
    try {
      await new Promise((resolve) => setImmediate(resolve));
      let closed = false;
      const closing = host.close().then(() => { closed = true; });
      await new Promise((resolve) => setImmediate(resolve));
      assert(!closed, "host.close() returned before the accepted exec reached spawn");
      assert(!fs.existsSync(pidFile), "child spawned while close was still waiting");
      release();
      await closing;
      await pending;
      assert(!fs.existsSync(pidFile), "child spawned after host.close() returned");
      assert(frames.some((frame) => frame.ok === false && /closing/.test(frame.error || "")), "closed host reported a successful exec");
    } finally {
      release();
      setBeforeExecSpawn(null);
      if (fs.existsSync(pidFile)) killPid(Number(fs.readFileSync(pidFile, "utf8").trim()));
      await host.close().catch(() => {});
      fs.rmSync(root, { recursive: true, force: true });
    }
  }

  {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "pagelens-reap-"));
    const pidFile = path.join(root, "child.pid");
    const parentPidFile = path.join(root, "parent.pid");
    const marker = path.join(root, "after-close.txt");
    const childScript = path.join(root, "child.mjs");
    const parentScript = path.join(root, "parent.mjs");
    fs.writeFileSync(childScript, [
      "import fs from 'node:fs';",
      "process.on('SIGTERM', () => {});",
      "process.on('SIGHUP', () => {});",
      "fs.writeFileSync(process.argv[2], String(process.pid));",
      "setTimeout(() => fs.writeFileSync(process.argv[3], 'wrote-after-close'), 2500);",
      "setInterval(() => {}, 1000);",
      "",
    ].join("\n"));
    fs.writeFileSync(parentScript, [
      "import { spawn } from 'node:child_process';",
      "import fs from 'node:fs';",
      "fs.writeFileSync(process.argv[5], String(process.pid));",
      "const child = spawn(process.execPath, [process.argv[2], process.argv[3], process.argv[4]], { detached: true, stdio: 'inherit' });",
      "child.unref();",
      "process.exit(0);",
      "",
    ].join("\n"));
    const command = `${JSON.stringify(process.execPath)} ${JSON.stringify(parentScript)} ${JSON.stringify(childScript)} ${JSON.stringify(pidFile)} ${JSON.stringify(marker)} ${JSON.stringify(parentPidFile)}`;
    const host = createHostMessageHandler({ write: () => {} });
    let childPid = 0;
    let settled = false;
    const pending = host.onMessage({ op: "exec", command, cwd: root, timeoutMs: 20000 }).then((result) => {
      settled = true;
      return result;
    });
    try {
      childPid = await waitForPid(pidFile);
      const parentPid = Number(fs.readFileSync(parentPidFile, "utf8").trim());
      let ppid = 0;
      let pgid = 0;
      const reparented = Date.now() + 4000;
      while (Date.now() < reparented) {
        const ps = spawnSync("ps", ["-o", "ppid=,pgid=", "-p", String(childPid)], { encoding: "utf8" });
        [ppid, pgid] = String(ps.stdout || "").trim().split(/\s+/).map(Number);
        if (ppid > 0 && ppid !== parentPid && !alive(parentPid) && pgid === childPid) break;
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
      assert(ppid > 0 && ppid !== parentPid && !alive(parentPid), `descendant was not reparented (ppid ${ppid}, parent ${parentPid})`);
      assert(pgid === childPid, `descendant stayed in the shell group (pgid ${pgid})`);
      assert(!settled, "exec resolved while the reparented descendant still held stdout");
      await host.close();
      assert(!alive(childPid), `reparented pid ${childPid} survived host.close()`);
      await Promise.race([
        pending,
        new Promise((_, reject) => setTimeout(() => reject(new Error("exec still running after the new process group was reaped")), 2000)),
      ]);
      await new Promise((resolve) => setTimeout(resolve, 200));
      assert(!fs.existsSync(marker), "descendant wrote output after host.close() returned");
    } finally {
      killPid(childPid);
      if (!childPid && fs.existsSync(pidFile)) killPid(Number(fs.readFileSync(pidFile, "utf8").trim()));
      await host.close().catch(() => {});
      fs.rmSync(root, { recursive: true, force: true });
    }
  }

  {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "pagelens-reap-"));
    const parentFile = path.join(root, "parent.pid");
    const childFile = path.join(root, "heir.pid");
    const marker = path.join(root, "after-close.txt");
    const childScript = path.join(root, "heir.mjs");
    const parentScript = path.join(root, "parent.mjs");
    fs.writeFileSync(childScript, [
      "import fs from 'node:fs';",
      "process.on('SIGTERM', () => {});",
      "process.on('SIGHUP', () => {});",
      "fs.writeFileSync(process.argv[2], String(process.pid));",
      "setTimeout(() => fs.writeFileSync(process.argv[3], 'wrote-after-close'), 8000);",
      "setInterval(() => {}, 1000);",
      "",
    ].join("\n"));
    fs.writeFileSync(parentScript, [
      "import { spawn } from 'node:child_process';",
      "import fs from 'node:fs';",
      "fs.writeFileSync(process.argv[2], String(process.pid));",
      "process.on('SIGTERM', () => {",
      "  const child = spawn(process.execPath, [process.argv[3], process.argv[4], process.argv[5]], { detached: true, stdio: 'inherit' });",
      "  child.unref();",
      "  setTimeout(() => process.exit(0), 20);",
      "});",
      "setInterval(() => {}, 1000);",
      "",
    ].join("\n"));
    const command = [
      JSON.stringify(process.execPath),
      JSON.stringify(parentScript),
      JSON.stringify(parentFile),
      JSON.stringify(childScript),
      JSON.stringify(childFile),
      JSON.stringify(marker),
    ].join(" ");
    const host = createHostMessageHandler({ write: () => {} });
    let childPid = 0;
    const pending = host.onMessage({ op: "exec", command, cwd: root, timeoutMs: 20000 });
    try {
      await waitForPid(parentFile);
      await host.close();
      const appeared = Date.now() + 1000;
      while (!fs.existsSync(childFile) && Date.now() < appeared) {
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
      assert(fs.existsSync(childFile), "SIGTERM handler did not start a new-session stdout heir");
      childPid = Number(fs.readFileSync(childFile, "utf8").trim());
      assert(!alive(childPid), `new-session pid ${childPid} kept writing after host.close()`);
      await new Promise((resolve) => setTimeout(resolve, 200));
      assert(!alive(childPid), `new-session pid ${childPid} was still alive after close returned`);
      assert(!fs.existsSync(marker), "stdout heir wrote after host.close() returned");
      await Promise.race([
        pending,
        new Promise((_, reject) => setTimeout(() => reject(new Error("exec still running after the sigterm session heir was reaped")), 2000)),
      ]);
    } finally {
      killPid(childPid);
      if (!childPid && fs.existsSync(childFile)) killPid(Number(fs.readFileSync(childFile, "utf8").trim()));
      await host.close().catch(() => {});
      fs.rmSync(root, { recursive: true, force: true });
    }
  }

  {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "pagelens-reap-"));
    const pidFile = path.join(root, "holder.pid");
    const childScript = path.join(root, "holder.mjs");
    const parentScript = path.join(root, "detach.mjs");
    fs.writeFileSync(childScript, [
      "import fs from 'node:fs';",
      "process.on('SIGTERM', () => {});",
      "process.on('SIGHUP', () => {});",
      "fs.writeFileSync(process.argv[2], String(process.pid));",
      "setInterval(() => {}, 1000);",
      "",
    ].join("\n"));
    fs.writeFileSync(parentScript, [
      "import { spawn } from 'node:child_process';",
      "const child = spawn(process.execPath, [process.argv[2], process.argv[3]], { detached: true, stdio: 'inherit' });",
      "child.unref();",
      "process.exit(0);",
      "",
    ].join("\n"));
    const command = `${JSON.stringify(process.execPath)} ${JSON.stringify(parentScript)} ${JSON.stringify(childScript)} ${JSON.stringify(pidFile)}`;
    let childPid = 0;
    const started = Date.now();
    const pending = execCommand({ command, cwd: root, timeoutMs: 1000 });
    try {
      childPid = await waitForPid(pidFile);
      const result = await pending;
      const elapsed = Date.now() - started;
      assert(result.timedOut === true && result.code === 124, `timeout result ${JSON.stringify(result)}`);
      assert(elapsed < 2000, `pipe holder kept the 1s exec running for ${elapsed}ms`);
      assert(alive(childPid), "timeout result waited until the detached pipe holder exited");
    } finally {
      killPid(childPid);
      if (!childPid && fs.existsSync(pidFile)) killPid(Number(fs.readFileSync(pidFile, "utf8").trim()));
      fs.rmSync(root, { recursive: true, force: true });
    }
  }

  // Active directory picker process groups must be reaped by reapPickerProcesses and host.close().
  {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "pagelens-picker-"));
    const pidFile = path.join(root, "picker.pid");
    const fakeZenity = path.join(root, "zenity");
    fs.writeFileSync(
      fakeZenity,
      `#!/bin/sh\necho $$ > ${JSON.stringify(pidFile)}\ntrap '' TERM\nwhile true; do sleep 1; done\n`,
      { mode: 0o755 },
    );
    const previousPath = process.env.PATH;
    const host = createHostMessageHandler({ write: () => {} });
    let directPid = 0;
    let hostPid = 0;
    try {
      process.env.PATH = root + path.delimiter + (previousPath || "");
      const startPicker = () => pickProductDirectory({ platform: "linux" }).catch((err) => err);
      const directPicker = startPicker();
      directPid = await waitForPid(pidFile);
      await Promise.race([
        reapPickerProcesses({ graceMs: 100 }),
        new Promise((_, reject) => setTimeout(() => reject(new Error("picker reaper did not finish")), 1500)),
      ]);
      assert(!alive(directPid), "directory picker survived standalone reaping");
      await Promise.race([
        directPicker,
        new Promise((_, reject) => setTimeout(() => reject(new Error("picker request still pending after standalone reaping")), 1000)),
      ]);

      fs.unlinkSync(pidFile);
      const hostPicker = process.platform === "linux"
        ? host.onMessage({ type: "rpc.call", callId: "choose-directory", payload: { op: "chooseProductDirectory" } })
        : startPicker();
      hostPid = await waitForPid(pidFile);
      await Promise.race([
        host.close(),
        new Promise((_, reject) => setTimeout(() => reject(new Error("directory picker delayed host shutdown")), 2000)),
      ]);
      assert(!alive(hostPid), "active directory picker survived host.close");
      await Promise.race([
        hostPicker,
        new Promise((_, reject) => setTimeout(() => reject(new Error("picker request still pending after host.close")), 1000)),
      ]);
    } finally {
      process.env.PATH = previousPath;
      killPid(directPid);
      killPid(hostPid);
      await host.close().catch(() => {});
      fs.rmSync(root, { recursive: true, force: true });
    }
  }

  // attachMcpStdio must close gateway and reap active exec children on stdin EOF.
  {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "pagelens-mcp-reap-"));
    const { pidFile, command } = writeStubborn(root);
    const stdin = new PassThrough();
    const stdout = new PassThrough();
    let gatewayClosed = false;
    let execPid = 0;
    try {
      const exited = new Promise((resolve) => {
        attachMcpStdio(
          stdin,
          stdout,
          async () => {
            await execCommand({ command, cwd: root, timeoutMs: 20000 });
            return { jsonrpc: "2.0", id: 1, result: {} };
          },
          {
            close: () => { gatewayClosed = true; },
            exit: resolve,
          },
        );
      });
      stdin.write(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call" }) + "\n");
      execPid = await waitForPid(pidFile);
      stdin.end();
      const code = await Promise.race([
        exited,
        new Promise((_, reject) => setTimeout(() => reject(new Error("MCP stdio did not exit on EOF")), 2500)),
      ]);
      assert(code === 0, `MCP stdio exit ${code}`);
      assert(gatewayClosed, "MCP stdio must call close() on EOF");
      assert(!alive(execPid), `MCP exec child ${execPid} survived stdin EOF`);
    } finally {
      killPid(execPid);
      fs.rmSync(root, { recursive: true, force: true });
    }
  }
}

console.log("PASS native-host");
