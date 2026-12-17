import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  DEFAULT_TIMEOUT_MS,
  HOST_NAME,
  encodeMessage,
  execCommand,
  handleFs,
  handleRequest,
  createHostMessageHandler,
  isUnderAgentRoot,
  safeJoinRoot,
  tryReadMessage,
} from "./pagelens-host.mjs";

function assert(cond, msg) {
  if (!cond) throw new Error(msg);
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

console.log("PASS native-host");
