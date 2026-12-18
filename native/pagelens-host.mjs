#!/usr/bin/env node
/**
 * PageLens Chrome Native Messaging host.
 * Protocol: 4-byte native-endian length + UTF-8 JSON. Logs go to stderr only.
 */

import { randomUUID } from "node:crypto";
import fs from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { appendEventBatch } from "./event-log.mjs";
import { pickProductDirectory, reapPickerProcesses } from "./product-directory-picker.mjs";

// Node 22's synchronous ESM loader lets these public helpers load their dependencies on demand.
const require = createRequire(import.meta.url);
const MAX_NATIVE_FRAME_BYTES = 1024 * 1024;

const activeExecChildren = new Set();
const stubbornPids = new Map();
let activePickerRequests = 0;
// Timeout snapshots the group before SIGTERM. The shell can fork a replacement
// in that handler and exit, which drops it from activeExecChildren. The leader
// pid stays here so a later close can still see pgrep -g.
const liveGroups = new Map();
// Close only used to snapshot children that had already reached spawn. An exec
// accepted earlier can still be inside its async import and call spawn after
// that snapshot. Count those launches and refuse them once shutdown begins.
let execEpoch = 0;
let execSetup = 0;
const execSetupWaiters = new Set();
let beforeExecSpawn = null;
const FORCE_KILL_GRACE_MS = 1500;
// Chrome SIGKILLs a native host about 2s after the port closes. Shutdown must
// finish inside that window, so it cannot use the longer command-timeout grace.
const SHUTDOWN_GRACE_MS = 700;

export const HOST_NAME = "com.pagelens.host";
export const HOST_VERSION = "1.4.0";
export const DEFAULT_TIMEOUT_MS = 60_000;
export const MAX_TIMEOUT_MS = 300_000;
export const MAX_OUTPUT = 200_000;
export const MAX_COMMAND = 32_000;

const isMain =
  Boolean(process.argv[1]) && fileURLToPath(import.meta.url) === path.resolve(process.argv[1]);

export function encodeMessage(obj) {
  const body = Buffer.from(JSON.stringify(obj), "utf8");
  const header = Buffer.alloc(4);
  header.writeUInt32LE(body.length, 0);
  return Buffer.concat([header, body]);
}

export function tryReadMessage(buf) {
  if (buf.length < 4) return null;
  const len = buf.readUInt32LE(0);
  if (len < 0 || len > 8 * 1024 * 1024) {
    throw new Error(`native message too large: ${len}`);
  }
  if (buf.length < 4 + len) return null;
  const json = buf.subarray(4, 4 + len).toString("utf8");
  const msg = JSON.parse(json);
  return { msg, rest: buf.subarray(4 + len) };
}

function clip(text, max = MAX_OUTPUT) {
  const s = String(text || "");
  if (s.length <= max) return s;
  return `${s.slice(0, max)}\n【已截断，共 ${s.length} 字】`;
}

function resolveCwd(raw) {
  const cwd = String(raw || "").trim() || os.homedir();
  if (!path.isAbsolute(cwd)) throw new Error("cwd 必须是绝对路径。");
  if (cwd.includes("\0")) throw new Error("cwd 不合法。");
  if (!fs.existsSync(cwd) || !fs.statSync(cwd).isDirectory()) {
    throw new Error(`cwd 不存在或不是目录：${cwd}`);
  }
  return cwd;
}

function resolveTimeout(raw) {
  const n = Number(raw);
  if (!Number.isFinite(n) || n <= 0) return DEFAULT_TIMEOUT_MS;
  return Math.min(Math.floor(n), MAX_TIMEOUT_MS);
}

function loginShell() {
  const sh = process.env.SHELL && fs.existsSync(process.env.SHELL) ? process.env.SHELL : "/bin/zsh";
  if (process.platform === "win32") return { bin: process.env.ComSpec || "cmd.exe", args: ["/d", "/s", "/c"] };
  return { bin: sh, args: ["-lc"] };
}

function signalPid(pid, signal) {
  try {
    process.kill(pid, signal);
  } catch {
    /* already gone */
  }
}

function psTable() {
  if (process.platform === "win32") return [];
  let stdout = "";
  try {
    stdout = require("node:child_process").spawnSync("ps", ["-axo", "pid=,ppid=,pgid="], {
      encoding: "utf8",
      maxBuffer: 8 * 1024 * 1024,
    }).stdout || "";
  } catch {
    return [];
  }
  const rows = [];
  for (const line of stdout.split("\n")) {
    const parts = line.trim().split(/\s+/);
    if (parts.length < 3) continue;
    const pid = Number(parts[0]);
    const ppid = Number(parts[1]);
    const pgid = Number(parts[2]);
    if (Number.isInteger(pid) && pid > 0) rows.push({ pid, ppid, pgid });
  }
  return rows;
}

function alivePid(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

function pidIdentity(pid) {
  if (process.platform === "win32") return "";
  try {
    const out = require("node:child_process").spawnSync("ps", ["-p", String(pid), "-o", "lstart="], { encoding: "utf8" });
    if (out.status !== 0) return "";
    return String(out.stdout || "").trim();
  } catch {
    return "";
  }
}

function openPipeChildren() {
  return [...activeExecChildren].filter((child) =>
    [child?.stdout, child?.stderr].some(
      (stream) => stream && !stream.destroyed && !stream.readableEnded && Number.isInteger(stream._handle?.fd) && stream._handle.fd >= 0,
    ),
  );
}

function localPipeIds(fds) {
  if (!fds.length) return new Set();
  let stdout = "";
  try {
    stdout = require("node:child_process").spawnSync(
      "lsof",
      ["-nP", "-p", String(process.pid), "-a", "-d", fds.join(",")],
      { encoding: "utf8" },
    ).stdout || "";
  } catch {
    return new Set();
  }
  const ids = new Set();
  for (const row of stdout.split("\n")) {
    if (!row.includes("->")) continue;
    const match = row.match(/0x[0-9a-f]+/i);
    if (match) ids.add(match[0].toLowerCase());
  }
  return ids;
}

function linuxPipeHolderPids(children) {
  const sockInodes = new Set();
  const peerTargets = new Set();
  for (const child of children) {
    for (const stream of [child?.stdout, child?.stderr]) {
      const fd = stream?._handle?.fd;
      if (!Number.isInteger(fd) || fd < 0) continue;
      let target = "";
      try {
        target = fs.readlinkSync(`/proc/self/fd/${fd}`);
      } catch {
        continue;
      }
      if (target.startsWith("pipe:[")) {
        peerTargets.add(target);
        continue;
      }
      const sock = target.match(/^socket:\[(\d+)\]$/);
      if (sock) sockInodes.add(sock[1]);
    }
  }
  if (sockInodes.size > 0) {
    let listed = "";
    try {
      listed = require("node:child_process").spawnSync("ss", ["-H", "-x", "-a"], {
        encoding: "utf8",
        maxBuffer: 8 * 1024 * 1024,
      }).stdout || "";
    } catch {
      listed = "";
    }
    for (const line of listed.split("\n")) {
      const cols = line.trim().split(/\s+/);
      const base = cols[0] === "u_str" || cols[0] === "u_dgr" || cols[0] === "u_seq" ? 4 : 3;
      if (cols.length <= base + 3) continue;
      const localInode = cols[base + 1];
      const peerInode = cols[base + 3];
      if (sockInodes.has(localInode) && /^\d+$/.test(peerInode)) peerTargets.add(`socket:[${peerInode}]`);
      if (sockInodes.has(peerInode) && /^\d+$/.test(localInode)) peerTargets.add(`socket:[${localInode}]`);
    }
  }
  if (peerTargets.size === 0) return [];
  let entries;
  try {
    entries = fs.readdirSync("/proc");
  } catch {
    return [];
  }
  const found = new Set();
  for (const entry of entries) {
    if (!/^\d+$/.test(entry)) continue;
    const pid = Number(entry);
    if (!Number.isInteger(pid) || pid <= 0 || pid === process.pid) continue;
    let fds;
    try {
      fds = fs.readdirSync(`/proc/${entry}/fd`);
    } catch {
      continue;
    }
    for (const fdName of fds) {
      try {
        if (peerTargets.has(fs.readlinkSync(`/proc/${entry}/fd/${fdName}`))) {
          found.add(pid);
          break;
        }
      } catch {
        /* fd disappeared */
      }
    }
  }
  return [...found];
}

function pipeHolderPids(children) {
  if (process.platform === "win32") return [];
  if (process.platform === "linux") return linuxPipeHolderPids(children);
  const fds = [];
  for (const child of children) {
    for (const stream of [child?.stdout, child?.stderr]) {
      const fd = stream?._handle?.fd;
      if (Number.isInteger(fd) && fd >= 0) fds.push(fd);
    }
  }
  const localIds = localPipeIds(fds);
  if (localIds.size === 0) return [];
  let listed = "";
  try {
    // A full process listing overflows the default pipe and drops the peers.
    // Inherited stdout and stderr are fds 1 and 2, which is enough to find them.
    listed = require("node:child_process").spawnSync("lsof", ["-nP", "-d", "1,2", "-F", "pn"], {
      encoding: "utf8",
      maxBuffer: 8 * 1024 * 1024,
    }).stdout || "";
  } catch {
    return [];
  }
  const found = new Set();
  let pid = 0;
  for (const line of listed.split("\n")) {
    if (line.startsWith("p")) {
      pid = Number(line.slice(1));
      continue;
    }
    if (!line.startsWith("n->")) continue;
    const id = line.slice(3).trim().toLowerCase();
    if (localIds.has(id) && Number.isInteger(pid) && pid > 0 && pid !== process.pid) found.add(pid);
  }
  return [...found];
}

function trackPipeHolders(children, deadline) {
  // A descendant that called setsid is reparented after the shell exits, so
  // neither pgrep -P nor pgrep -g can see it. It still holds the exec pipe.
  for (const pid of pipeHolderPids(children)) {
    if (stubbornPids.has(pid)) continue;
    stubbornPids.set(pid, { leader: pid, deadline, identity: pidIdentity(pid) });
    signalPid(pid, "SIGTERM");
  }
}

function groupPids(leader) {
  if (process.platform === "win32" || !Number.isInteger(leader) || leader <= 0) return [];
  const out = [];
  for (const row of psTable()) {
    if (row.pgid === leader && row.pid !== process.pid) out.push(row.pid);
  }
  return out;
}

function snapshotTree(leader) {
  // Walking one ps snapshot captures both descendants and any children that
  // were reparented after the login shell exited while keeping its pgid.
  const rows = psTable();
  const byParent = new Map();
  const seeds = new Set([leader]);
  for (const row of rows) {
    if (!byParent.has(row.ppid)) byParent.set(row.ppid, []);
    byParent.get(row.ppid).push(row.pid);
    if (row.pgid === leader && row.pid !== process.pid) seeds.add(row.pid);
  }
  const pids = new Set();
  const stack = [...seeds];
  while (stack.length) {
    const cur = stack.pop();
    if (!Number.isInteger(cur) || cur <= 0 || cur === process.pid || pids.has(cur)) continue;
    pids.add(cur);
    for (const childPid of byParent.get(cur) || []) stack.push(childPid);
  }
  return [...pids];
}

function signalTree(leader, pids, signal) {
  if (!Number.isInteger(leader) || leader <= 0) return;
  if (process.platform === "win32") {
    try {
      const args = ["/PID", String(leader), "/T"];
      if (signal === "SIGKILL") args.push("/F");
      require("node:child_process").spawnSync("taskkill", args, { stdio: "ignore", windowsHide: true });
    } catch {
      /* ignore */
    }
    return;
  }
  try {
    process.kill(-leader, signal);
  } catch {
    /* group already gone */
  }
  for (const pid of pids) signalPid(pid, signal);
}

function sameProcess(pid, item) {
  if (!item || !alivePid(pid)) return false;
  if (!item.identity) return true;
  const nowId = pidIdentity(pid);
  return !nowId || nowId === item.identity;
}

function rememberLeader(leader, deadline) {
  const current = liveGroups.get(leader);
  if (current == null || deadline < current) liveGroups.set(leader, deadline);
}

function groupAlive(leader) {
  if (process.platform === "win32" || !Number.isInteger(leader) || leader <= 0) return false;
  try {
    process.kill(-leader, 0);
    return true;
  } catch (err) {
    return err?.code === "EPERM";
  }
}

function forceKillLeader(leader, tracked) {
  const live = [];
  for (const pid of tracked) {
    const item = stubbornPids.get(pid);
    if (!sameProcess(pid, item)) {
      stubbornPids.delete(pid);
      continue;
    }
    live.push(pid);
  }
  for (const pid of groupPids(leader)) {
    if (!live.includes(pid) && alivePid(pid)) live.push(pid);
  }
  if (live.length) signalTree(leader, live, "SIGKILL");
  for (const pid of tracked) stubbornPids.delete(pid);
  if (!groupAlive(leader)) liveGroups.delete(leader);
}

// Snapshot descendants before SIGTERM. Once the login shell exits, pgrep can no
// longer see reparented children, and a later exitCode check must not skip them.
// A child started from the SIGTERM handler is not in that snapshot; keep the
// leader id and scan the group again before the grace kill.
function beginTerminate(child, graceMs = FORCE_KILL_GRACE_MS) {
  const leader = child?.pid;
  if (!Number.isInteger(leader) || leader <= 0) return;
  const deadline = Date.now() + graceMs;
  if (liveGroups.has(leader)) {
    rememberLeader(leader, deadline);
    return;
  }
  rememberLeader(leader, deadline);
  const pids = snapshotTree(leader);
  for (const pid of pids) {
    const existing = stubbornPids.get(pid);
    if (existing) {
      if (existing.deadline > deadline) existing.deadline = deadline;
      continue;
    }
    stubbornPids.set(pid, { leader, deadline, identity: pidIdentity(pid) });
  }
  signalTree(leader, pids, "SIGTERM");
  const tracked = pids.slice();
  const timer = setTimeout(() => {
    forceKillLeader(leader, tracked);
  }, graceMs);
  timer.unref?.();
}

function trackGroup(leader, deadline) {
  for (const pid of groupPids(leader)) {
    if (stubbornPids.has(pid)) continue;
    stubbornPids.set(pid, { leader, deadline, identity: pidIdentity(pid) });
  }
}

async function reapExecProcesses({ graceMs = FORCE_KILL_GRACE_MS } = {}) {
  const cap = Date.now() + graceMs;
  for (const item of stubbornPids.values()) {
    if (item.deadline > cap) item.deadline = cap;
  }
  for (const [leader, deadline] of liveGroups) {
    if (deadline > cap) liveGroups.set(leader, cap);
  }
  const leaders = new Set(liveGroups.keys());
  for (const child of [...activeExecChildren]) {
    if (Number.isInteger(child?.pid) && child.pid > 0) leaders.add(child.pid);
    beginTerminate(child, graceMs);
  }
  const groupDeadline = Date.now() + graceMs;
  const knownClear = () => {
    const watched = [...stubbornPids.keys()].every((pid) => !alivePid(pid));
    const groups = [...leaders].every((leader) => !groupAlive(leader));
    return watched && groups;
  };
  if (knownClear()) {
    const open = openPipeChildren();
    if (open.length) trackPipeHolders(open, groupDeadline);
  }
  if (stubbornPids.size === 0 && leaders.size === 0 && openPipeChildren().length === 0) return;
  const deadlines = [
    ...[...stubbornPids.values()].map((item) => item.deadline),
    ...[...leaders].map((leader) => liveGroups.get(leader) ?? groupDeadline),
  ];
  const until = deadlines.length ? Math.max(groupDeadline, ...deadlines) : groupDeadline;
  // One immediate scan misses a child the handler has not spawned yet.
  // Require the same empty result again after the handler has had a turn.
  let sawClear = false;
  while (Date.now() < until) {
    let clear = knownClear();
    if (clear) {
      const open = openPipeChildren();
      if (open.length) {
        // The SIGTERM handler can setsid a new stdout heir after the shell exits.
        // Only pay for a pipe-holder scan once known pids and groups are gone.
        trackPipeHolders(open, until);
        clear = knownClear() && openPipeChildren().length === 0;
      }
    }
    if (sawClear && clear) {
      stubbornPids.clear();
      for (const leader of leaders) liveGroups.delete(leader);
      return;
    }
    sawClear = clear;
    await new Promise((resolve) => setTimeout(resolve, 40));
  }
  for (const leader of leaders) trackGroup(leader, until);
  const byLeader = new Map();
  for (const [pid, item] of stubbornPids) {
    if (!sameProcess(pid, item)) continue;
    if (!byLeader.has(item.leader)) byLeader.set(item.leader, []);
    byLeader.get(item.leader).push(pid);
  }
  for (const leader of leaders) {
    const pids = new Set([...(byLeader.get(leader) || []), ...groupPids(leader)]);
    if (pids.size) signalTree(leader, [...pids], "SIGKILL");
  }
  for (const [pid, item] of stubbornPids) {
    // Pipe holders that left the shell's group are keyed by their own pid.
    if (!sameProcess(pid, item) || leaders.has(item.leader)) continue;
    signalTree(pid, [pid], "SIGKILL");
  }
  const killUntil = Date.now() + 250;
  while (Date.now() < killUntil) {
    const still = [...leaders].some((leader) => groupAlive(leader))
      || [...stubbornPids.keys()].some((pid) => alivePid(pid));
    if (!still) break;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  // If a stubborn parent spawned a detached pipe heir just before SIGKILL, reap it now.
  const leftoverOpen = openPipeChildren();
  if (leftoverOpen.length) {
    const lateHolders = pipeHolderPids(leftoverOpen);
    for (const pid of lateHolders) signalPid(pid, "SIGKILL");
    const lateUntil = Date.now() + 250;
    while (lateHolders.length && Date.now() < lateUntil) {
      if (lateHolders.every((pid) => !alivePid(pid))) break;
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
  }
  stubbornPids.clear();
  for (const leader of leaders) {
    if (!groupAlive(leader)) liveGroups.delete(leader);
  }
}

function releaseExecSetup() {
  execSetup -= 1;
  if (execSetup > 0) return;
  for (const wake of execSetupWaiters) wake();
  execSetupWaiters.clear();
}

function waitForExecSetup() {
  if (execSetup === 0) return Promise.resolve();
  return new Promise((resolve) => execSetupWaiters.add(resolve));
}

const CLOSING_EXEC = { ok: false, error: "Native host is closing." };

// Tests hold the launch here so close() can be observed before spawn.
export function setBeforeExecSpawn(fn) {
  beforeExecSpawn = typeof fn === "function" ? fn : null;
}

export async function execCommand({ command, cwd, timeoutMs } = {}) {
  const epoch = execEpoch;
  execSetup += 1;
  let launched = null;
  try {
    if (epoch !== execEpoch) return CLOSING_EXEC;
    const cmd = String(command || "").trim();
    if (!cmd) return { ok: false, error: "command 不能为空。" };
    if (cmd.length > MAX_COMMAND) return { ok: false, error: "command 过长。" };
    const { shellPolicyBlock } = await import("../extension/lib/agent/shell-policy.js");
    if (epoch !== execEpoch) return CLOSING_EXEC;
    const blocked = shellPolicyBlock(cmd);
    if (blocked) return { ok: false, error: blocked };

    let workdir;
    try {
      workdir = resolveCwd(cwd);
    } catch (err) {
      return { ok: false, error: err.message || String(err) };
    }

    const timeout = resolveTimeout(timeoutMs);
    const shell = loginShell();
    const { spawn } = await import("node:child_process");
    if (beforeExecSpawn) await beforeExecSpawn();
    if (epoch !== execEpoch) return CLOSING_EXEC;
    const started = Date.now();

    launched = new Promise((resolve) => {
    let stdout = "";
    let stderr = "";
    let timedOut = false;
    let settled = false;

    const child = spawn(shell.bin, [...shell.args, cmd], {
      cwd: workdir,
      env: process.env,
      stdio: ["ignore", "pipe", "pipe"],
      // Own process group so shutdown can signal the shell and its children together.
      detached: process.platform !== "win32",
    });
    activeExecChildren.add(child);
    child.once("close", () => activeExecChildren.delete(child));
    child.once("error", () => activeExecChildren.delete(child));

    const finish = (extra) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({
        ok: true,
        code: extra.code,
        stdout: clip(stdout),
        stderr: clip(stderr),
        timedOut,
        ms: Date.now() - started,
        cwd: workdir,
      });
    };

    const releasePipes = () => {
      for (const stream of [child.stdout, child.stderr]) {
        try { stream?.destroy(); } catch { /* already closed */ }
      }
    };
    const timer = setTimeout(() => {
      timedOut = true;
      beginTerminate(child);
      const graceAt = Date.now() + FORCE_KILL_GRACE_MS;
      const holders = new Set();
      const armHolders = () => {
        for (const pid of pipeHolderPids([child])) {
          holders.add(pid);
          if (stubbornPids.has(pid)) continue;
          stubbornPids.set(pid, { leader: pid, deadline: graceAt, identity: pidIdentity(pid) });
          signalPid(pid, "SIGTERM");
        }
      };
      armHolders();
      // The shell can already have exited while a detached peer keeps the
      // pipes open. Scan again once the shell's SIGTERM handler has run,
      // then return 124 without waiting for that peer to exit.
      const cut = () => {
        armHolders();
        releasePipes();
        activeExecChildren.delete(child);
        finish({ code: 124 });
      };
      if (child.exitCode != null || child.signalCode != null) cut();
      else child.once("exit", cut);
      const killHolders = setTimeout(() => {
        for (const pid of new Set([...holders, ...pipeHolderPids([child])])) {
          const item = stubbornPids.get(pid);
          if (!item || sameProcess(pid, item)) signalPid(pid, "SIGKILL");
          stubbornPids.delete(pid);
        }
      }, FORCE_KILL_GRACE_MS);
      killHolders.unref?.();
    }, timeout);

    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk) => {
      stdout += chunk;
    });
    child.stderr.on("data", (chunk) => {
      stderr += chunk;
    });
    child.on("error", (err) => {
      stderr += err?.message || String(err);
      finish({ code: 127 });
    });
    child.on("close", (code, signal) => {
      finish({ code: timedOut ? 124 : code == null ? (signal ? 1 : 0) : code });
    });
    });
  } finally {
    releaseExecSetup();
  }
  return launched || CLOSING_EXEC;
}

function resolveAbs(raw) {
  const { expandUserPath, looksAbsolutePath } = require("../extension/lib/fs-path.js");
  const expanded = expandUserPath(raw, os.homedir());
  if (!expanded) throw new Error("路径不能为空。");
  if (expanded.includes("\0")) throw new Error("路径不合法。");
  if (!path.isAbsolute(expanded) && !looksAbsolutePath(expanded)) {
    throw new Error("必须是绝对路径（或以 ~ 开头）。");
  }
  const abs = path.resolve(expanded);
  if (!path.isAbsolute(abs)) throw new Error("必须是绝对路径（或以 ~ 开头）。");
  return abs;
}

export function safeJoinRoot(root, rel) {
  const { splitRelParts } = require("../extension/lib/fs-path.js");
  const base = resolveAbs(root);
  const parts = String(rel || "").trim() ? splitRelParts(rel) : [];
  const abs = path.resolve(base, ...parts);
  const prefix = base.endsWith(path.sep) ? base : base + path.sep;
  if (abs !== base && !abs.startsWith(prefix)) throw new Error("路径超出目录。");
  return abs;
}

const AGENT_DENY_SEG = new Set([".ssh", ".aws", ".gnupg", ".kube", ".netrc"]);

export function agentFsRoots(extra = []) {
  const home = os.homedir();
  const roots = [
    home,
    path.join(home, "Downloads"),
    path.join(home, "Desktop"),
    path.join(home, "Documents"),
    os.tmpdir(),
    path.join(home, ".cache", "pagelens-docs"),
    path.join(home, ".agent-reach"),
  ];
  for (const raw of extra || []) {
    try {
      if (raw) roots.push(resolveAbs(raw));
    } catch {
      /* skip bad extra root */
    }
  }
  return [...new Set(roots.map((r) => path.resolve(r)))];
}

export function isUnderAgentRoot(abs, extraRoots) {
  const target = path.resolve(abs);
  return agentFsRoots(extraRoots).some((root) => {
    const prefix = root.endsWith(path.sep) ? root : root + path.sep;
    return target === root || target.startsWith(prefix);
  });
}

function denyAgentAbs(abs, extraRoots) {
  const segs = String(abs || "").split(/[/\\]/);
  if (segs.some((s) => AGENT_DENY_SEG.has(s))) return `已拦截敏感路径：${abs}`;
  if (!isUnderAgentRoot(abs, extraRoots)) {
    return `已拦截：只能访问家目录、下载/桌面/文档、临时目录、字幕缓存或 ~/.agent-reach。收到：${abs}`;
  }
  return "";
}

function sortEntries(entries) {
  entries.sort((a, b) => {
    if (a.kind !== b.kind) return a.kind === "directory" ? -1 : 1;
    return a.name.localeCompare(b.name);
  });
  return entries;
}

function readFileHead(filePath, max) {
  const fd = fs.openSync(filePath, "r");
  try {
    const buf = Buffer.alloc(max);
    const n = fs.readSync(fd, buf, 0, max, 0);
    return buf.subarray(0, n).toString("utf8");
  } finally {
    fs.closeSync(fd);
  }
}

function scanSkillTreeFromPath(root, { maxSkills, maxDepth }) {
  const { isSkillFile, parseSkillMeta, SKILL_META_HEAD, shouldSkipDir } = require("../extension/lib/fs-path.js");
  const files = [];
  let truncated = false;

  const walk = (dir, prefix, depth) => {
    if (truncated) return;
    if (depth > maxDepth) return;
    let names = [];
    try {
      names = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const ent of names) {
      if (truncated) return;
      const name = ent.name;
      if (ent.isDirectory()) {
        if (shouldSkipDir(name)) continue;
        walk(path.join(dir, name), prefix ? `${prefix}/${name}` : name, depth + 1);
        continue;
      }
      if (!ent.isFile() || !isSkillFile(name)) continue;
      if (files.length >= maxSkills) {
        truncated = true;
        return;
      }
      const rel = prefix ? `${prefix}/${name}` : name;
      let text = "";
      try {
        text = readFileHead(path.join(dir, name), SKILL_META_HEAD);
      } catch {
        continue;
      }
      const meta = parseSkillMeta(text);
      files.push({
        path: rel,
        name: meta?.name || "",
        when: meta?.when || "",
      });
    }
  };

  walk(root, "", 0);
  return { files, truncated };
}

function decodeImageBase64(raw, maxBytes) {
  if (typeof raw !== "string") throw new Error("base64 必须是字符串。");
  const s = raw.trim();
  if (!s) throw new Error("base64 不能为空。");
  const maxChars = Math.ceil(maxBytes / 3) * 4;
  if (s.length > maxChars) throw new Error(`图片太大（>${maxBytes} 字节）。`);
  if (s.length % 4 !== 0 || !/^[A-Za-z0-9+/]+={0,2}$/.test(s)) throw new Error("base64 不合法。");
  const buf = Buffer.from(s, "base64");
  if (!buf.length || buf.toString("base64") !== s) throw new Error("base64 不合法。");
  return buf;
}

function imageMagicForExt(ext) {
  if (ext === "jpg" || ext === "jpeg") return "jpeg";
  if (ext === "png" || ext === "webp") return ext;
  return "";
}

function productDirectoryResponse(directory) {
  if (Buffer.byteLength(JSON.stringify(directory), "utf8") > MAX_NATIVE_FRAME_BYTES) {
    return { ok: false, error: "商品目录资料超过 Chrome 单次读取上限，请分成较小的目录读取。" };
  }
  return directory;
}

export function handleFs(req) {
  const action = String(req?.action || "").trim();
  const agentScope = req?.scope === "agent";
  try {
    if (action === "loadProductDirectory") {
      if (agentScope) return { ok: false, op: "fs", action, error: "请在 PageLens 中手动选择商品目录。" };
      const { loadProductDirectory } = require("./product-directory.mjs");
      return productDirectoryResponse(loadProductDirectory(resolveAbs(req.path)));
    }
    if (action === "readProductSizeChartChunk") {
      if (agentScope) return { ok: false, op: "fs", action, error: "请在 PageLens 中手动选择商品目录。" };
      const { readProductSizeChartChunk } = require("./product-directory.mjs");
      const { folder, expectedPath, offset, revision, asset } = req;
      return readProductSizeChartChunk({ root: resolveAbs(req.root), folder, expectedPath, offset, revision, asset });
    }
    if (agentScope && ["writeText", "writeBytes", "deleteFile", "ensureDir", "claimInboxJob"].includes(action)) {
      return { ok: false, op: "fs", action, error: "已拦截：agent 不能通过此接口写文件。" };
    }
    const {
      detectImageMagic, fileExt, IMAGE_FILE_EXT, MAX_FS_IMAGE_BYTES, MAX_FS_TEXT,
      MAX_SKILL_COUNT, MAX_SKILL_DEPTH, splitRelParts, TEXT_FILE_EXT,
    } = require("../extension/lib/fs-path.js");
    if (action === "stat") {
      const abs = resolveAbs(req.path);
      if (!fs.existsSync(abs)) return { ok: false, op: "fs", action, code: "ENOENT", error: `路径不存在：${abs}` };
      const st = fs.statSync(abs);
      return {
        ok: true,
        op: "fs",
        action,
        path: abs,
        name: path.basename(abs) || abs,
        kind: st.isDirectory() ? "directory" : "file",
      };
    }
    if (action === "ensureDir") {
      const abs = resolveAbs(req.path);
      fs.mkdirSync(abs, { recursive: true });
      const st = fs.statSync(abs);
      if (!st.isDirectory()) return { ok: false, op: "fs", action, error: `不是目录：${abs}` };
      return {
        ok: true,
        op: "fs",
        action,
        path: abs,
        name: path.basename(abs) || abs,
        kind: "directory",
      };
    }
    if (action === "readdir") {
      const abs = safeJoinRoot(req.root || req.path, req.rel || "");
      if (agentScope) {
        const denied = denyAgentAbs(abs, req.extraRoots);
        if (denied) return { ok: false, op: "fs", action, error: denied };
      }
      if (!fs.existsSync(abs) || !fs.statSync(abs).isDirectory()) {
        return { ok: false, op: "fs", action, error: `不是目录：${abs}` };
      }
      const relParts = String(req.rel || "").trim() ? splitRelParts(req.rel) : [];
      const list = (directory, prefix) => sortEntries(fs.readdirSync(directory, { withFileTypes: true }).slice(0, 200).map(ent => ({
        name: ent.name,
        kind: ent.isDirectory() ? "directory" : "file",
        path: [...prefix, ent.name].join("/"),
      })));
      const entries = list(abs, relParts);
      let directedEntries;
      if (!agentScope && /^[a-p]{32}$/.test(req.inboxId || "")) {
        const directedDir = path.join(abs, req.inboxId);
        try { directedEntries = list(directedDir, [req.inboxId]); }
        catch (error) { if (error.code !== "ENOENT") throw error; }
      }
      return {
        ok: true,
        op: "fs",
        action,
        folder: path.basename(abs),
        path: relParts.join("/"),
        count: entries.length,
        entries,
        ...(directedEntries && { directedEntries }),
      };
    }
    if (action === "readText") {
      const rel = String(req.rel || "").trim();
      const parts = rel ? splitRelParts(rel) : [];
      const abs = safeJoinRoot(req.root || req.path, rel);
      if (agentScope) {
        const denied = denyAgentAbs(abs, req.extraRoots);
        if (denied) return { ok: false, op: "fs", action, error: denied };
      }
      if (!fs.existsSync(abs) || !fs.statSync(abs).isFile()) {
        return { ok: false, op: "fs", action, code: "ENOENT", error: `文件不存在：${abs}` };
      }
      if (req.root && rel) {
        const realBase = fs.realpathSync(resolveAbs(req.root));
        const realAbs = fs.realpathSync(abs);
        const realPrefix = realBase.endsWith(path.sep) ? realBase : realBase + path.sep;
        if (realAbs !== realBase && !realAbs.startsWith(realPrefix)) {
          return { ok: false, op: "fs", action, code: "PATH_ESCAPE", error: "符号链接指向目录外，已拒绝读取。" };
        }
      }
      const text = fs.readFileSync(abs, "utf8");
      if (text.length > MAX_FS_TEXT) {
        return {
          ok: true,
          op: "fs",
          action,
          text: `${text.slice(0, MAX_FS_TEXT)}\n【已截断】`,
          bytes: text.length,
          path: parts.join("/") || path.basename(abs),
          abs,
          truncated: true,
        };
      }
      return { ok: true, op: "fs", action, text, bytes: text.length, path: parts.join("/") || path.basename(abs), abs };
    }
    if (action === "writeText") {
      const rel = String(req.rel || "").trim();
      const parts = splitRelParts(rel);
      const name = parts[parts.length - 1];
      if (!TEXT_FILE_EXT.has(fileExt(name))) {
        return { ok: false, op: "fs", action, error: `只能写入 ${[...TEXT_FILE_EXT].join("、")} 文件。` };
      }
      const body = String(req.text ?? "");
      if (body.length > MAX_FS_TEXT) {
        return { ok: false, op: "fs", action, error: `文件太大（>${MAX_FS_TEXT} 字）。` };
      }
      const abs = safeJoinRoot(req.root, rel);
      fs.mkdirSync(path.dirname(abs), { recursive: true });
      if (req.createOnly === true) {
        let fd;
        try {
          fd = fs.openSync(abs, "wx");
        } catch (err) {
          if (err?.code === "EEXIST" || err?.code === "EISDIR") {
            return { ok: false, op: "fs", action, code: "EEXIST", error: "文稿已存在，未覆盖。" };
          }
          throw err;
        }
        try {
          fs.writeFileSync(fd, body, "utf8");
        } finally {
          fs.closeSync(fd);
        }
        return { ok: true, op: "fs", action, path: parts.join("/"), bytes: body.length, created: true };
      }
      fs.writeFileSync(abs, body, "utf8");
      return { ok: true, op: "fs", action, path: parts.join("/"), bytes: body.length };
    }
    if (action === "writeBytes") {
      const rel = String(req.rel || "").trim();
      const parts = splitRelParts(rel);
      const name = parts[parts.length - 1];
      const ext = fileExt(name);
      if (!IMAGE_FILE_EXT.has(ext)) {
        return { ok: false, op: "fs", action, error: `只能写入 ${[...IMAGE_FILE_EXT].join("、")} 图片。` };
      }
      let buf;
      try {
        buf = decodeImageBase64(req.base64, MAX_FS_IMAGE_BYTES);
      } catch (err) {
        return { ok: false, op: "fs", action, error: err.message || String(err) };
      }
      if (buf.length === 0 || buf.length > MAX_FS_IMAGE_BYTES) {
        return { ok: false, op: "fs", action, error: buf.length === 0 ? "图片为空。" : `图片太大（>${MAX_FS_IMAGE_BYTES} 字节）。` };
      }
      const magic = detectImageMagic(buf);
      if (!magic || magic !== imageMagicForExt(ext)) {
        return { ok: false, op: "fs", action, error: "图片内容与扩展名不符。" };
      }
      const abs = safeJoinRoot(req.root, rel);
      fs.mkdirSync(path.dirname(abs), { recursive: true });
      fs.writeFileSync(abs, buf);
      return { ok: true, op: "fs", action, path: parts.join("/"), bytes: buf.length };
    }
    if (action === "claimInboxJob") {
      const rel = String(req.rel || "");
      if (!/^[^/\\]+\.json$/i.test(rel)) throw Error("Expected a flat JSON inbox filename");
      const pending = safeJoinRoot(req.root, rel);
      const claim = `processing/${rel}`;
      const processing = safeJoinRoot(req.root, claim);
      fs.mkdirSync(path.dirname(processing), { recursive: true, mode: 0o700 });
      try {
        // Reserve the name even if another producer submits it while the job is running.
        if (!fs.lstatSync(pending).isFile()) throw Error("Expected a regular inbox file");
        fs.linkSync(pending, processing);
      } catch (error) {
        if (error.code === "ENOENT" || error.code === "EEXIST") return { ok: true, claimed: false };
        throw error;
      }
      fs.unlinkSync(pending);
      return { ok: true, claimed: true, rel: claim };
    }
    if (action === "deleteFile") {
      const rel = String(req.rel || "").trim();
      const parts = splitRelParts(rel);
      const abs = safeJoinRoot(req.root, rel);
      if (fs.existsSync(abs)) {
        fs.unlinkSync(abs);
      }
      return { ok: true, op: "fs", action, path: parts.join("/") };
    }
    if (action === "scanSkills") {
      const abs = resolveAbs(req.path);
      if (!fs.existsSync(abs) || !fs.statSync(abs).isDirectory()) {
        return { ok: false, op: "fs", action, error: `不是目录：${abs}` };
      }
      const scanned = scanSkillTreeFromPath(abs, {
        maxSkills: Number(req.maxSkills) || MAX_SKILL_COUNT,
        maxDepth: Number(req.maxDepth) || MAX_SKILL_DEPTH,
      });
      return {
        ok: true,
        op: "fs",
        action,
        path: abs,
        name: path.basename(abs) || abs,
        count: scanned.files.length,
        truncated: scanned.truncated,
        files: scanned.files,
      };
    }
    return { ok: false, op: "fs", action, error: `未知 fs action：${action || "(空)"}` };
  } catch (err) {
    return { ok: false, op: "fs", action, code: err.code, error: err.message || String(err) };
  }
}

async function loadHubRegistry({ payloadStore, binResolver, tasksDir } = {}) {
  const [{ createHubRegistry }, { createPayloadStore }, { createBinResolver }] = await Promise.all([
    import("./hubs/registry.mjs"),
    import("./hubs/payload-store.mjs"),
    import("./hubs/bin-resolver.mjs"),
  ]);
  return createHubRegistry({
    payloadStore: payloadStore || createPayloadStore(),
    binResolver: binResolver || createBinResolver(),
    tasksDir,
  });
}

let defaultHubRegistry;

function getDefaultHubRegistry() {
  defaultHubRegistry ||= loadHubRegistry().catch((error) => {
    defaultHubRegistry = null;
    throw error;
  });
  return defaultHubRegistry;
}

/**
 * Guarantees every outbound host->extension frame is strictly < 1 MiB UTF-8.
 * Oversized hub frames are auto-externalized via payloadStore (0600 by-ref);
 * if still >= 1 MiB (or no store), returns a clean PAYLOAD_TOO_LARGE error frame.
 */
export function prepareOutboundHubFrame(frame, payloadStore) {
  const json = JSON.stringify(frame);
  if (typeof json === "string" && Buffer.byteLength(json, "utf8") < MAX_NATIVE_FRAME_BYTES) return frame;

  const { HUB_ERROR_CODES, HubError, serializeHubError, utf8ByteLength } = require("./hubs/types.mjs");
  if (typeof json !== "string") throw new HubError(HUB_ERROR_CODES.BAD_ARGS, "Frame is not JSON-serializable");

  if (payloadStore && frame && typeof frame === "object") {
    const { assertWithinNativeFrame } = require("./hubs/payload-store.mjs");
    try {
      if (frame.type === "hub.result" && frame.ok) {
        const payloadRef = payloadStore.put(JSON.stringify(frame.result), { mime: "application/json" });
        const slim = {
          type: "hub.result",
          callId: frame.callId ?? null,
          ok: true,
          externalized: true,
          payloadRef,
        };
        assertWithinNativeFrame(slim, MAX_NATIVE_FRAME_BYTES);
        return slim;
      }
      if (frame.type === "hub.event") {
        const payloadRef = payloadStore.put(JSON.stringify(frame.event), { mime: "application/json" });
        const slim = {
          type: "hub.event",
          profileMarker: frame.profileMarker,
          hubId: frame.hubId,
          seq: frame.seq,
          event: {
            type: typeof frame.event?.type === "string" ? frame.event.type : "externalized",
            externalized: true,
            payloadRef,
          },
        };
        assertWithinNativeFrame(slim, MAX_NATIVE_FRAME_BYTES);
        return slim;
      }
      if (frame.op === "hub" && frame.ok) {
        const payloadRef = payloadStore.put(JSON.stringify(frame.result), { mime: "application/json" });
        const slim = {
          ok: true,
          op: "hub",
          method: frame.method,
          externalized: true,
          payloadRef,
        };
        assertWithinNativeFrame(slim, MAX_NATIVE_FRAME_BYTES);
        return slim;
      }
    } catch {
      /* fall through to PAYLOAD_TOO_LARGE error */
    }
  }

  const bytes = utf8ByteLength(frame);
  const errorObj = serializeHubError(
    new HubError(
      HUB_ERROR_CODES.PAYLOAD_TOO_LARGE,
      `Native frame exceeds 1 MiB limit (${bytes} bytes >= ${MAX_NATIVE_FRAME_BYTES} bytes)`,
      {
        retryable: false,
        hint: "Use payloadStore by-ref payloadRef or chunked transfer.",
        details: { bytes, maxBytes: MAX_NATIVE_FRAME_BYTES },
      },
    ),
  );

  if (frame?.type === "hub.result") {
    return {
      type: "hub.result",
      callId: typeof frame.callId === "string" ? frame.callId.slice(0, 128) : frame.callId ?? null,
      ok: false,
      error: errorObj,
    };
  }
  if (frame?.type === "hub.event") {
    return {
      type: "hub.event",
      profileMarker: typeof frame.profileMarker === "string" ? frame.profileMarker.slice(0, 128) : "default",
      hubId: typeof frame.hubId === "string" ? frame.hubId.slice(0, 64) : "unknown",
      seq: frame.seq,
      event: { type: "hub.error", error: errorObj },
    };
  }
  if (frame?.op === "hub") {
    return { ok: false, op: "hub", method: frame.method, error: errorObj };
  }
  // Multiplex clients drop frames that are not `rpc.result` for the pending callId.
  // An oversized read must still name that call, or the caller times out while ping works.
  const callId = typeof frame?.callId === "string"
    ? frame.callId.slice(0, 128)
    : frame?.callId ?? null;
  if (frame?.type === "rpc.result") {
    return {
      type: "rpc.result",
      callId,
      ok: false,
      code: HUB_ERROR_CODES.PAYLOAD_TOO_LARGE,
      error: errorObj.message,
    };
  }
  return {
    ...(typeof frame?.type === "string" ? { type: frame.type } : {}),
    ...(frame && Object.prototype.hasOwnProperty.call(frame, "callId") ? { callId } : {}),
    ok: false,
    ...(typeof frame?.op === "string" ? { op: frame.op } : {}),
    code: HUB_ERROR_CODES.PAYLOAD_TOO_LARGE,
    error: errorObj.message,
  };
}

function frameBytes(frame) {
  return Buffer.byteLength(JSON.stringify(frame), "utf8");
}

function writeChunkedRpcResult(write, callId, result) {
  let json;
  try {
    json = JSON.stringify(result);
  } catch {
    return false;
  }
  if (typeof json !== "string") return false;
  const parts = [];
  let offset = 0;
  while (offset < json.length) {
    let size = Math.min(json.length - offset, 512 * 1024);
    let frame = null;
    while (size > 0) {
      const candidate = { type: "rpc.chunk", callId, index: parts.length, data: json.slice(offset, offset + size) };
      if (frameBytes(candidate) < MAX_NATIVE_FRAME_BYTES) {
        frame = candidate;
        break;
      }
      size = Math.floor(size * 0.75);
    }
    if (!frame) return false;
    parts.push(frame);
    offset += frame.data.length;
  }
  const done = { type: "rpc.result", callId, ok: true, chunked: true, count: parts.length };
  if (!parts.length || frameBytes(done) >= MAX_NATIVE_FRAME_BYTES) return false;
  for (const part of parts) write(part);
  write(done);
  return true;
}

// A bare result under 1 MiB used to fit in one native frame. Wrapping it in
// rpc.result can cross that limit; deliver the same result in chunks instead
// of turning a successful read into PAYLOAD_TOO_LARGE.
export function emitRpcResult(write, callId, result) {
  const frame = { type: "rpc.result", callId, ok: true, result };
  let encoded;
  try {
    encoded = JSON.stringify(frame);
  } catch {
    write(prepareOutboundHubFrame(frame, null));
    return;
  }
  if (typeof encoded === "string" && Buffer.byteLength(encoded, "utf8") < MAX_NATIVE_FRAME_BYTES) {
    write(frame);
    return;
  }
  if (!writeChunkedRpcResult(write, callId, result)) write(prepareOutboundHubFrame(frame, null));
}

// PID plus Date.now() collides when two clipboard writes start in the same
// millisecond and the second write replaces the script the first one runs.
export function writeClipboardScript(script) {
  for (let attempt = 0; attempt < 5; attempt += 1) {
    const tmp = path.join(os.tmpdir(), `pagelens-clip-${process.pid}-${randomUUID()}.js`);
    try {
      const fd = fs.openSync(tmp, "wx");
      try {
        fs.writeFileSync(fd, script);
      } finally {
        fs.closeSync(fd);
      }
      return tmp;
    } catch (err) {
      if (err?.code !== "EEXIST") throw err;
    }
  }
  throw new Error("clipboard script path collided");
}

async function pickTrackedProductDirectory() {
  activePickerRequests += 1;
  try {
    return await pickProductDirectory();
  } finally {
    activePickerRequests -= 1;
  }
}

export async function handleRequest(req, { pickDirectory, hubRegistry } = {}) {
  const op = String(req?.op || "").trim();
  if (op === "learn_clip") {
    const { writeLearningClip } = await import("./learn-clip.mjs");
    return writeLearningClip(req.clip);
  }
  if (op === "saved_tab_groups") {
    const { handleSavedTabGroups } = await import("./saved-tab-groups.mjs");
    return handleSavedTabGroups(req);
  }
  if (op === "events.append") return appendEventBatch(req);
  if (op === "hub") {
    const { HUB_ERROR_CODES, HubError, serializeHubError } = await import("./hubs/types.mjs");
    const method = String(req.method || req.action || "").trim();
    const profileMarker = req.profileMarker || "default";
    try {
      if (!method) {
        throw new HubError(HUB_ERROR_CODES.BAD_ARGS, "hub method is required");
      }
      const registry = hubRegistry || await getDefaultHubRegistry();
      const result =
        method === "reconcile" || method === "hub.reconcile"
          ? await registry.reconcile({ profileMarker, cursors: req.cursors || req.args?.cursors || {} })
          : await registry.call(method, req.args || {}, { profileMarker });
      return prepareOutboundHubFrame({ ok: true, op: "hub", method, result }, registry.payloadStore);
    } catch (err) {
      return { ok: false, op: "hub", method, error: serializeHubError(err) };
    }
  }
  if (op === "ping") {
    return {
      ok: true,
      op: "ping",
      name: HOST_NAME,
      version: HOST_VERSION,
      capabilities: { fsCreateOnly: true, rpcMultiplex: true },
      shell: process.env.SHELL || "",
      platform: process.platform,
      repoRoot: path.resolve(path.dirname(fileURLToPath(import.meta.url)), ".."),
    };
  }
  if (op === "exec") {
    const out = await execCommand({
      command: req.command,
      cwd: req.cwd,
      timeoutMs: req.timeoutMs,
    });
    return { op: "exec", ...out };
  }
  if (op === "fs") {
    return handleFs(req);
  }
  if (op === "chooseProductDirectory") {
    if (req.scope === "agent") return { ok: false, error: "请在 PageLens 中手动选择商品目录。" };
    try {
      const pick = pickDirectory === undefined ? pickTrackedProductDirectory : pickDirectory;
      const selected = await pick();
      if (selected === null) return { ok: true, cancelled: true };
      if (typeof selected !== "string" || !path.isAbsolute(selected) || /[\0\r\n]/u.test(selected)) {
        return { ok: false, error: "系统返回了无效的商品目录。" };
      }
      const { loadProductDirectory } = await import("./product-directory.mjs");
      return productDirectoryResponse({ ...loadProductDirectory(selected), directoryName: path.basename(selected) });
    } catch (error) {
      return { ok: false, error: error?.code === "ENOENT" ? "所选目录已不存在，请重新选择。" : error.message };
    }
  }
  if (op === "clipboard_write") {
    const textIn = String(req.text ?? "");
    const htmlIn = String(req.html ?? "");
    if (!textIn && !htmlIn) return { ok: false, op: "clipboard_write", error: "需要 text 或 html。" };
    const b64 = (s) => Buffer.from(String(s), "utf8").toString("base64");
    const plainB64 = b64(textIn || htmlIn.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim());
    const htmlB64 = b64(htmlIn || "");
    const script =
      "ObjC.import('AppKit');\n" +
      "function fromB64(b64) {\n" +
      "  if (!b64) return '';\n" +
      "  const data = $.NSData.alloc.initWithBase64EncodedStringOptions(b64, 0);\n" +
      "  return ObjC.unwrap($.NSString.alloc.initWithDataEncoding(data, $.NSUTF8StringEncoding));\n" +
      "}\n" +
      `const plain = fromB64(${JSON.stringify(plainB64)});\n` +
      `const html = fromB64(${JSON.stringify(htmlB64)});\n` +
      "const pb = $.NSPasteboard.generalPasteboard;\n" +
      "pb.clearContents;\n" +
      "const types = html ? $([$.NSPasteboardTypeString, $.NSPasteboardTypeHTML]) : $([$.NSPasteboardTypeString]);\n" +
      "pb.declareTypesOwner(types, null);\n" +
      "pb.setStringForType($(plain), $.NSPasteboardTypeString);\n" +
      "if (html) pb.setStringForType($(html), $.NSPasteboardTypeHTML);\n" +
      "'ok';\n";
    const tmp = writeClipboardScript(script);
    try {
      const out = await execCommand({
        command: `osascript -l JavaScript ${JSON.stringify(tmp)}`,
        timeoutMs: 12000,
      });
      if (out.code !== 0) {
        return { ok: false, op: "clipboard_write", error: out.stderr || out.stdout || `exit ${out.code}` };
      }
      return { ok: true, op: "clipboard_write", text: textIn.length, html: htmlIn.length };
    } catch (err) {
      return { ok: false, op: "clipboard_write", error: err?.message || String(err) };
    } finally {
      try {
        fs.unlinkSync(tmp);
      } catch {
        /* ignore */
      }
    }
  }

  return { ok: false, error: `未知 op：${op || "(空)"}` };
}

export const MCP_TOOLS = [
  {
    name: "exec_command",
    description: "Execute a shell command on the host system (with timeout and output clipping)",
    inputSchema: {
      type: "object",
      properties: {
        command: { type: "string", description: "The shell command to execute" },
        cwd: { type: "string", description: "Working directory (absolute path). Defaults to home dir." },
        timeoutMs: { type: "number", description: "Timeout in milliseconds (default 60000, max 300000)" },
      },
      required: ["command"],
    },
  },
  {
    name: "read_file",
    description: "Read text contents of a file from the host filesystem",
    inputSchema: {
      type: "object",
      properties: {
        path: { type: "string", description: "Absolute path or root directory path" },
        rel: { type: "string", description: "Optional relative path under root" },
      },
      required: ["path"],
    },
  },
  {
    name: "write_file",
    description: "Write text contents to a file on the host filesystem",
    inputSchema: {
      type: "object",
      properties: {
        root: { type: "string", description: "Root directory path" },
        rel: { type: "string", description: "Relative file path under root" },
        text: { type: "string", description: "Text content to write" },
      },
      required: ["root", "rel", "text"],
    },
  },
  {
    name: "list_directory",
    description: "List files and directories within a directory on the host filesystem",
    inputSchema: {
      type: "object",
      properties: {
        path: { type: "string", description: "Absolute path to directory" },
        rel: { type: "string", description: "Optional relative path under path" },
      },
      required: ["path"],
    },
  },
  {
    name: "scan_skills",
    description: "Scan and parse Antigravity/Agent skill definitions (.md files) in a directory tree",
    inputSchema: {
      type: "object",
      properties: {
        path: { type: "string", description: "Directory path to scan" },
        maxSkills: { type: "number", description: "Maximum skills to return (default 200)" },
        maxDepth: { type: "number", description: "Maximum directory recursion depth (default 4)" },
      },
      required: ["path"],
    },
  },
];

function mcpText(text, isError) {
  return { content: [{ type: "text", text }], isError };
}

/** 本机 shell/fs MCP 工具；未知工具返回 null。 */
export async function callLocalMcpTool(name, args = {}) {
  if (name === "exec_command") {
    const res = await execCommand({
      command: args.command,
      cwd: args.cwd,
      timeoutMs: args.timeoutMs,
    });
    const text = res.ok
      ? [res.stdout, res.stderr].filter(Boolean).join("\n") || `(Command exited with code ${res.code})`
      : `Error: ${res.error}`;
    return mcpText(text, !res.ok || (res.code != null && res.code !== 0));
  }
  if (name === "read_file") {
    const res = handleFs({
      action: "readText",
      path: args.path,
      root: args.root || args.path,
      rel: args.rel || "",
    });
    return mcpText(res.ok ? res.text : `Error: ${res.error}`, !res.ok);
  }
  if (name === "write_file") {
    const res = handleFs({
      action: "writeText",
      root: args.root,
      rel: args.rel,
      text: args.text,
    });
    return mcpText(res.ok ? `Successfully wrote ${res.bytes} characters to ${res.path}` : `Error: ${res.error}`, !res.ok);
  }
  if (name === "list_directory") {
    const res = handleFs({
      action: "readdir",
      path: args.path,
      root: args.path,
      rel: args.rel || "",
    });
    return mcpText(res.ok ? JSON.stringify(res.entries, null, 2) : `Error: ${res.error}`, !res.ok);
  }
  if (name === "scan_skills") {
    const res = handleFs({
      action: "scanSkills",
      path: args.path,
      maxSkills: args.maxSkills,
      maxDepth: args.maxDepth,
    });
    return mcpText(res.ok ? JSON.stringify(res.files, null, 2) : `Error: ${res.error}`, !res.ok);
  }
  return null;
}

function mcpInitialize(id, name, capabilities = {}) {
  return {
    jsonrpc: "2.0",
    id,
    result: {
      protocolVersion: "2024-11-05",
      capabilities: {
        tools: {},
        ...capabilities,
      },
      serverInfo: {
        name,
        version: HOST_VERSION,
      },
    },
  };
}

/** 无 token 的旧 MCP 模式：只有本机 shell/fs 工具，不连扩展。 */
export async function handleMcpRequest(req) {
  if (!req || typeof req !== "object") {
    return { jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } };
  }
  const { id, method, params } = req;

  if (method === "notifications/initialized") {
    return null;
  }

  if (method === "initialize") {
    return mcpInitialize(id, "pagelens-host");
  }

  if (method === "ping") {
    return { jsonrpc: "2.0", id, result: {} };
  }

  if (method === "tools/list") {
    return {
      jsonrpc: "2.0",
      id,
      result: {
        tools: MCP_TOOLS,
      },
    };
  }

  if (method === "tools/call") {
    const name = String(params?.name || "");
    const result = await callLocalMcpTool(name, params?.arguments || {});
    if (result) return { jsonrpc: "2.0", id, result };
    return {
      jsonrpc: "2.0",
      id,
      error: { code: -32601, message: `Tool not found: ${name}` },
    };
  }

  return {
    jsonrpc: "2.0",
    id,
    error: { code: -32601, message: `Method not found: ${method}` },
  };
}

/** 本机工具在网关模式下要求 token 持有的 scope。 */
export const LOCAL_TOOL_SCOPES = Object.freeze({
  exec_command: "host:shell",
  read_file: "host:fs",
  write_file: "host:fs",
  list_directory: "host:fs",
  scan_skills: "host:fs",
});

/** 网关里不需要暴露给 MCP 的元工具（tools/list 已覆盖）。 */
const HIDDEN_BRIDGE_TOOLS = new Set(["list_tools"]);

export function bridgeToolToMcp(tool) {
  const notes = [tool.scope ? `scope: ${tool.scope}` : "", tool.focus && tool.focus !== "none" ? `focus: ${tool.focus}` : ""]
    .filter(Boolean)
    .join("; ");
  return {
    name: tool.name,
    description: notes ? `${tool.description}（${notes}）` : tool.description,
    inputSchema: tool.parameters || { type: "object", properties: {} },
  };
}

/** bridge 响应 → MCP tools/call result；截图等图片 artifact 变成 image 内容。 */
export function bridgeResponseToMcp(res) {
  const content = [];
  if (res?.ok) {
    content.push({ type: "text", text: JSON.stringify(res.result ?? null, null, 2) });
  } else {
    const e = res?.error || { code: "TOOL_FAILED", message: "未知错误" };
    const lines = [`${e.code}: ${e.message}`];
    if (e.hint) lines.push(`提示：${e.hint}`);
    if (e.retryable) lines.push("（可重试）");
    if (e.details !== undefined) lines.push(`details: ${JSON.stringify(e.details).slice(0, 4000)}`);
    content.push({ type: "text", text: lines.join("\n") });
  }
  for (const a of res?.artifacts || []) {
    if (a.encoding === "base64" && /^image\//.test(a.mime || "")) {
      content.push({ type: "image", data: a.data, mimeType: a.mime });
    } else if (a.encoding === "base64") {
      content.push({ type: "resource", resource: { uri: `pagelens://artifact/${a.name}`, mimeType: a.mime, blob: a.data } });
    } else {
      content.push({ type: "resource", resource: { uri: `pagelens://artifact/${a.name}`, mimeType: a.mime, text: a.data } });
    }
  }
  return { content, isError: !res?.ok };
}

export const MCP_LOG_LEVELS = Object.freeze(["debug", "info", "notice", "warning", "error", "critical", "alert", "emergency"]);
export const PAGELENS_EVENT_CAPABILITY = "pagelens/events";

/** 扩展推送的事件 → MCP 通知：logging 风格的 notifications/message（level info），声明了实验能力的客户端另收 notifications/pagelens/event。 */
export function eventNotifications(event, { logLevel = "info", custom = false } = {}) {
  const out = [];
  if (MCP_LOG_LEVELS.indexOf(logLevel) <= MCP_LOG_LEVELS.indexOf("info")) {
    out.push({ jsonrpc: "2.0", method: "notifications/message", params: { level: "info", logger: "pagelens", data: event } });
  }
  if (custom) out.push({ jsonrpc: "2.0", method: "notifications/pagelens/event", params: { event } });
  return out;
}

/**
 * 带 token 的 MCP 模式：tools/list 来自扩展的会话工具（按 token scope 过滤），
 * 本机 shell/fs 工具只在 token 有 host:shell / host:fs 时出现。
 * notify：把服务端主动通知（事件）写给 MCP 客户端。
 */
export function createGatewayMcpHandler({
  token,
  socketPath,
  agentName = "",
  connect,
  connectTimeoutMs = 5000,
  notify = () => {},
} = {}) {
  let client = null;
  let connecting = null;
  let clientName = "";
  let logLevel = "info";
  let customEvents = false;

  function onEvent(event) {
    for (const msg of eventNotifications(event, { logLevel, custom: customEvents })) notify(msg);
  }

  async function ensure() {
    if (client && !client.closed) return client;
    connecting ||= (async () => {
      const { connectGateway, defaultSocketPath } = await import("./gateway.mjs");
      return (connect === undefined ? connectGateway : connect)({
        socketPath: socketPath === undefined ? defaultSocketPath() : socketPath,
        token,
        agentName: agentName || clientName || "mcp",
        timeoutMs: connectTimeoutMs,
        onEvent,
      });
    })()
      .then((c) => {
        client = c;
        return c;
      })
      .finally(() => {
        connecting = null;
      });
    return connecting;
  }

  const scopes = () => client?.agent?.scopes || [];
  const localAllowed = (name) => Boolean(LOCAL_TOOL_SCOPES[name]) && scopes().includes(LOCAL_TOOL_SCOPES[name]);

  function connectError(id, err) {
    const hint = err?.hint ? `\n提示：${err.hint}` : "";
    return { jsonrpc: "2.0", id, error: { code: -32000, message: `${err?.code && err.code !== "GATEWAY_UNAVAILABLE" ? `${err.code}: ` : ""}${err?.message || err}${hint}` } };
  }

  async function handle(req) {
    if (!req || typeof req !== "object") {
      return { jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } };
    }
    const { id, method, params } = req;
    if (method === "notifications/initialized" || (typeof method === "string" && method.startsWith("notifications/"))) return null;
    if (method === "initialize") {
      clientName = String(params?.clientInfo?.name || "").slice(0, 60);
      customEvents = Boolean(params?.capabilities?.experimental?.[PAGELENS_EVENT_CAPABILITY]);
      return mcpInitialize(id, "pagelens", { logging: {}, experimental: { [PAGELENS_EVENT_CAPABILITY]: {} } });
    }
    if (method === "logging/setLevel") {
      const level = String(params?.level || "");
      if (!MCP_LOG_LEVELS.includes(level)) return { jsonrpc: "2.0", id, error: { code: -32602, message: `未知日志级别：${level}` } };
      logLevel = level;
      return { jsonrpc: "2.0", id, result: {} };
    }
    if (method === "ping") return { jsonrpc: "2.0", id, result: {} };
    if (method === "tools/list") {
      let c;
      try {
        c = await ensure();
      } catch (err) {
        return connectError(id, err);
      }
      const tools = c.tools.filter((t) => !HIDDEN_BRIDGE_TOOLS.has(t.name)).map(bridgeToolToMcp);
      for (const t of MCP_TOOLS) if (localAllowed(t.name)) tools.push(t);
      return { jsonrpc: "2.0", id, result: { tools } };
    }
    if (method === "tools/call") {
      const name = String(params?.name || "");
      const args = params?.arguments || {};
      let c;
      try {
        c = await ensure();
      } catch (err) {
        return { jsonrpc: "2.0", id, result: mcpText(err?.message || String(err), true) };
      }
      if (LOCAL_TOOL_SCOPES[name]) {
        if (!localAllowed(name)) {
          return { jsonrpc: "2.0", id, result: mcpText(`SCOPE_DENIED: token 没有 ${LOCAL_TOOL_SCOPES[name]} 权限，不能调用 ${name}。`, true) };
        }
        return { jsonrpc: "2.0", id, result: await callLocalMcpTool(name, args) };
      }
      let res;
      try {
        const { randomUUID } = await import("node:crypto");
        res = await c.call({ id: `mcp-${randomUUID()}`, tool: name, args });
      } catch (err) {
        return { jsonrpc: "2.0", id, result: mcpText(err?.message || String(err), true) };
      }
      return { jsonrpc: "2.0", id, result: bridgeResponseToMcp(res) };
    }
    return { jsonrpc: "2.0", id, error: { code: -32601, message: `Method not found: ${method}` } };
  }

  return { handle, close: () => client?.close() };
}

export function resolveMcpToken({ argv = process.argv, env = process.env, home = os.homedir() } = {}) {
  const i = argv.indexOf("--token-file");
  if (i >= 0) {
    const raw = String(argv[i + 1] || "").trim();
    if (!raw) throw new Error("--token-file 需要路径。");
    const { expandUserPath } = require("../extension/lib/fs-path.js");
    const file = expandUserPath(raw, home);
    return { token: fs.readFileSync(file, "utf8").trim(), source: file };
  }
  const token = String(env.PAGELENS_TOKEN || "").trim();
  return token ? { token, source: "PAGELENS_TOKEN" } : { token: "", source: "" };
}

export function attachMcpStdio(
  stdin = process.stdin,
  stdout = process.stdout,
  handler = handleMcpRequest,
  { close = () => {}, exit = (code) => process.exit(code) } = {},
) {
  let lineBuf = "";
  let finishing = false;
  function finish(code) {
    if (finishing) return;
    finishing = true;
    execEpoch += 1;
    const gateway = Promise.resolve().then(close);
    const children = waitForExecSetup().then(() => reapExecProcesses({ graceMs: SHUTDOWN_GRACE_MS }));
    Promise.allSettled([gateway, children]).then(() => exit(code));
  }
  stdin.setEncoding("utf8");
  stdin.on("data", async (chunk) => {
    if (finishing) return;
    lineBuf += chunk;
    const lines = lineBuf.split("\n");
    lineBuf = lines.pop();
    for (const line of lines) {
      if (finishing) return;
      const trimmed = line.trim();
      if (!trimmed) continue;
      try {
        const parsed = JSON.parse(trimmed);
        const reply = await handler(parsed);
        if (reply && !finishing) {
          stdout.write(JSON.stringify(reply) + "\n");
        }
      } catch (err) {
        if (finishing) return;
        stdout.write(
          JSON.stringify({
            jsonrpc: "2.0",
            id: null,
            error: { code: -32700, message: `JSON parse error: ${err.message || String(err)}` },
          }) + "\n",
        );
      }
    }
  });
  stdin.on("end", () => finish(0));
  stdin.on("error", () => finish(1));
  if (stdout === process.stdout) stdout.on("error", (err) => finish(brokenPipe(err) ? 0 : 1));
}

function brokenPipe(err) {
  return err?.code === "EPIPE" || err?.code === "ERR_STREAM_DESTROYED";
}

const stdoutFlushes = new Set();

function writeReply(obj) {
  // Chrome can close the stdout read end while an earlier command is still
  // writing its reply. An unhandled EPIPE kills the host before siblings are reaped.
  // process.exit drops bytes still queued behind a full pipe, so the callback
  // is part of shutdown instead of a no-op.
  const frame = encodeMessage(obj);
  let settle = () => {};
  const flushed = new Promise((resolve) => { settle = resolve; });
  stdoutFlushes.add(flushed);
  const done = () => {
    stdoutFlushes.delete(flushed);
    settle();
  };
  try {
    process.stdout.write(frame, () => done());
  } catch (err) {
    done();
    if (!brokenPipe(err)) throw err;
  }
}

/**
 * Chrome 端口上的消息分发。一次性 op（ping/exec/fs/clipboard_write/hub）照旧一问一答；
 * connectNative 长连接可独立发 hub.attach（出站 External Agent Hub，不绑定 bridge.sock）
 * 或 broker.start（入站 MCP 网关，绑定 bridge.sock），两者互不影响。
 */
export function createHostMessageHandler({
  write,
  socketPath,
  makeBroker,
  log = () => {},
  hubRegistry,
  makeHubRegistry,
  payloadStore,
  binResolver,
  tasksDir,
}) {
  let broker = null;
  let starting = null;
  let registryInstance = hubRegistry || null;
  let loadingRegistry;
  const ownsRegistry = !hubRegistry;
  const attachedProfiles = new Map();
  let activeProfileMarker = "default";

  function getHubRegistry() {
    if (registryInstance) return registryInstance;
    loadingRegistry ||= (
      typeof makeHubRegistry === "function"
        ? Promise.resolve(makeHubRegistry({ payloadStore, binResolver, tasksDir }))
        : loadHubRegistry({ payloadStore, binResolver, tasksDir })
    )
      .then((registry) => { registryInstance = registry; return registry; })
      .finally(() => { loadingRegistry = null; });
    return loadingRegistry;
  }

  function safeWrite(obj) {
    if (obj?.type === "bridge.call") {
      const bytes = Buffer.byteLength(JSON.stringify(obj), "utf8");
      if (bytes >= MAX_NATIVE_FRAME_BYTES) {
        const { HUB_ERROR_CODES } = require("./hubs/types.mjs");
        broker?.handleExtensionMessage({
          type: "bridge.result",
          sessionId: obj.sessionId,
          callId: obj.callId,
          response: {
            v: 1,
            id: obj.request?.id ?? null,
            ok: false,
            error: {
              code: HUB_ERROR_CODES.PAYLOAD_TOO_LARGE,
              message: `bridge.call exceeds 1 MiB native frame limit (${bytes} bytes >= ${MAX_NATIVE_FRAME_BYTES} bytes)`,
              retryable: false,
              hint: "Pass large data by payloadStore reference instead of inline.",
              details: { bytes, maxBytes: MAX_NATIVE_FRAME_BYTES },
            },
            meta: {},
          },
        });
        return;
      }
      write(obj);
      return;
    }
    const store = registryInstance?.payloadStore || payloadStore || null;
    write(prepareOutboundHubFrame(obj, store));
  }

  let draft;
  let closed = false;
  let closing;
  let reaping;
  let pendingRead;
  let inspecting = false;

  async function startBroker() {
    if (broker) return broker;
    starting ||= (async () => {
      const { createBroker, defaultSocketPath } = await import("./gateway.mjs");
      const b = (makeBroker === undefined ? createBroker : makeBroker)({
        socketPath: socketPath === undefined ? defaultSocketPath() : socketPath,
        post: safeWrite,
        log,
      });
      await b.start();
      broker = b;
      return b;
    })().finally(() => {
      starting = null;
    });
    return starting;
  }

  function reapChildren() {
    if (reaping) return reaping;
    execEpoch += 1;
    const exec = waitForExecSetup().then(() => reapExecProcesses({ graceMs: SHUTDOWN_GRACE_MS }));
    const picker = reapPickerProcesses({ graceMs: SHUTDOWN_GRACE_MS });
    reaping = Promise.allSettled([exec, picker]).then((results) => {
      const failure = results.find((result) => result.status === "rejected");
      if (failure) throw failure.reason;
    });
    return reaping;
  }

  async function closeTransports() {
    draft?.close();
    pendingRead?.reject(Error("Native port closed"));
    await loadingRegistry?.catch(() => {});
    if (registryInstance) {
      for (const [marker, sink] of attachedProfiles.entries()) {
        try {
          registryInstance.detachTransport(marker, sink);
        } catch {
          /* ignore */
        }
      }
      if (ownsRegistry) {
        await registryInstance.close();
      }
    }
    attachedProfiles.clear();
    await starting?.catch(() => {});
    await broker?.close();
    broker = null;
  }

  return {
    async onMessage(msg) {
      if (closed || reaping) return;
      if (msg?.type === "mx.create" || msg?.type === "mx.repair" || msg?.type === "mx.seller") {
        try {
          const { draftPort } = await import("./mx-draft-port.mjs");
          if (closed) throw Error("Draft port disconnected");
          draft ||= draftPort(safeWrite);
          safeWrite({ type: "mx.done", ok: true, result: await draft.start(msg) });
        } catch (e) { safeWrite({ type: "mx.done", ok: false, error: e.message }); }
        return;
      }
      if (msg?.type === "mx.tool_result") { draft?.reply(msg); return; }
      if (msg?.type === "ptc.inspect_mx") {
        if (inspecting) return;
        inspecting = true;
        try {
          const { inspectWithPtc } = await import("./mx-ptc-inspect.mjs");
          if (closed) return;
          const result = await inspectWithPtc(msg, () => new Promise((resolve, reject) => {
            if (closed) {
              reject(Error("Native port closed"));
              return;
            }
            pendingRead = { resolve, reject };
            safeWrite({ type: "ptc.read_saved" });
          }));
          safeWrite({ type: "ptc.done", ok: true, result });
        } catch (error) {
          safeWrite({ type: "ptc.done", ok: false, error: error.message });
        } finally { pendingRead = null; inspecting = false; }
        return;
      }
      if (msg?.type === "ptc.read_result") {
        const pending = pendingRead;
        pendingRead = null;
        if (msg.ok) pending?.resolve(msg.result);
        else pending?.reject(Error(msg.error || "Browser read failed"));
        return;
      }
      if (msg?.type === "hub.attach") {
        const { HUB_ERROR_CODES, HUB_PROTOCOL, HubError, isValidProfileMarker, serializeHubError } =
          await import("./hubs/types.mjs");
        const protocol = msg.protocol ?? HUB_PROTOCOL;
        if (protocol !== HUB_PROTOCOL) {
          safeWrite({
            type: "hub.error",
            protocol: HUB_PROTOCOL,
            error: serializeHubError(new HubError(HUB_ERROR_CODES.BAD_ARGS, `Unsupported hub protocol: ${protocol}`)),
          });
          return;
        }
        const marker =
          msg.profileMarker === undefined || msg.profileMarker === null || msg.profileMarker === ""
            ? "default"
            : msg.profileMarker;
        if (!isValidProfileMarker(marker)) {
          safeWrite({
            type: "hub.error",
            protocol: HUB_PROTOCOL,
            error: serializeHubError(new HubError(HUB_ERROR_CODES.BAD_ARGS, `Invalid profileMarker: ${String(marker)}`)),
          });
          return;
        }
        const registry = await getHubRegistry();
        if (closed) return;
        const prevSink = attachedProfiles.get(marker);
        if (prevSink) {
          registry.detachTransport(marker, prevSink);
        }
        const sink = (evt) => {
          safeWrite({
            type: "hub.event",
            profileMarker: evt.profileMarker || marker,
            hubId: evt.hubId,
            seq: evt.seq,
            event: evt.event,
          });
        };
        registry.attachTransport(marker, sink, { defaultHub: msg.defaultHub, config: msg.config });
        attachedProfiles.set(marker, sink);
        activeProfileMarker = marker;
        try {
          const listed = await registry.listHubs({ profileMarker: marker });
          safeWrite({
            type: "hub.ready",
            protocol: HUB_PROTOCOL,
            hostVersion: HOST_VERSION,
            profileMarker: marker,
            defaultHub: listed.defaultHub,
            defaultAvailable: listed.defaultAvailable,
            fallbackHub: listed.fallbackHub,
            fallbackReason: listed.fallbackReason,
            hubs: listed.hubs,
          });
        } catch (err) {
          safeWrite({
            type: "hub.error",
            protocol: HUB_PROTOCOL,
            error: serializeHubError(err),
          });
        }
        return;
      }
      if (msg?.type === "hub.reconcile" || msg?.type === "hub.call") {
        const { serializeHubError } = await import("./hubs/types.mjs");
        const callId = msg.callId ?? null;
        try {
          const registry = await getHubRegistry();
          const marker = msg.profileMarker || activeProfileMarker || "default";
          const result = msg.type === "hub.reconcile"
            ? await registry.reconcile({ profileMarker: marker, cursors: msg.cursors || {} })
            : await registry.call(msg.method, msg.args || {}, { profileMarker: marker });
          safeWrite({ type: "hub.result", callId, ok: true, result });
        } catch (err) {
          safeWrite({ type: "hub.result", callId, ok: false, error: serializeHubError(err) });
        }
        return;
      }
      if (msg?.type === "broker.start") {
        try {
          const [b, { SOCKET_PROTOCOL }] = await Promise.all([startBroker(), import("./gateway.mjs")]);
          safeWrite({ type: "broker.ready", socketPath: b.socketPath, version: HOST_VERSION, protocol: SOCKET_PROTOCOL });
        } catch (err) {
          safeWrite({ type: "broker.error", error: err?.message || String(err) });
        }
        return;
      }
      if (msg?.type === "rpc.call") {
        if (typeof msg.callId !== "string" || !msg.callId || !msg.payload || typeof msg.payload !== "object") {
          safeWrite({ type: "rpc.result", callId: msg.callId ?? null, ok: false, error: "Invalid rpc.call frame" });
          return;
        }
        try {
          const opts = msg.payload.op === "hub" ? { hubRegistry: await getHubRegistry() } : {};
          const result = await handleRequest(msg.payload, opts);
          emitRpcResult(write, msg.callId, result);
        } catch (err) {
          safeWrite({
            type: "rpc.result",
            callId: msg.callId,
            ok: false,
            error: err?.message || String(err),
            ...(err?.code ? { code: err.code } : {}),
          });
        }
        return;
      }
      if (typeof msg?.type === "string" && msg.type.startsWith("bridge.")) {
        if (msg.type === "bridge.result") {
          const bytes = Buffer.byteLength(JSON.stringify(msg), "utf8");
          if (bytes >= MAX_NATIVE_FRAME_BYTES) {
            const { HUB_ERROR_CODES } = await import("./hubs/types.mjs");
            broker?.handleExtensionMessage({
              type: "bridge.result",
              sessionId: msg.sessionId,
              callId: msg.callId,
              response: {
                v: 1,
                id: msg.response?.id ?? null,
                ok: false,
                error: {
                  code: HUB_ERROR_CODES.PAYLOAD_TOO_LARGE,
                  message: `bridge.result exceeds 1 MiB frame limit (${bytes} bytes >= ${MAX_NATIVE_FRAME_BYTES} bytes)`,
                  retryable: false,
                  hint: "Use payloadStore by-ref payloadRef or chunked transfer.",
                  details: { bytes, maxBytes: MAX_NATIVE_FRAME_BYTES },
                },
                meta: {},
              },
            });
            return;
          }
        }
        broker?.handleExtensionMessage(msg);
        return;
      }
      try {
        const opts = msg?.op === "hub" ? { hubRegistry: await getHubRegistry() } : {};
        safeWrite(await handleRequest(msg, opts));
      } catch (err) {
        safeWrite({ ok: false, error: err.message || String(err) });
      }
    },
    close() {
      if (closing) return closing;
      closed = true;
      closing = Promise.allSettled([reapChildren(), closeTransports()]).then((results) => {
        const failure = results.find((result) => result.status === "rejected");
        if (failure) throw failure.reason;
      });
      return closing;
    },
    reapChildren,
    hasActiveChildren: () => {
      for (const [pid, item] of stubbornPids) {
        if (!sameProcess(pid, item)) stubbornPids.delete(pid);
      }
      for (const leader of [...liveGroups.keys()]) {
        if (!groupAlive(leader)) liveGroups.delete(leader);
      }
      return Boolean(
        execSetup || activeExecChildren.size || liveGroups.size || stubbornPids.size || activePickerRequests,
      );
    },
    isBroker: () => Boolean(broker),
    isHubAttached: () => attachedProfiles.size > 0,
  };
}

export function attachStdio(
  stdin = process.stdin,
  stdoutWrite = writeReply,
  {
    log = (m) => process.stderr.write(`[pagelens-host] ${m}\n`),
    hubRegistry,
    makeHubRegistry,
    payloadStore,
    binResolver,
    tasksDir,
    exit = (code) => process.exit(code),
  } = {},
) {
  const host = createHostMessageHandler({ write: stdoutWrite, log, hubRegistry, makeHubRegistry, payloadStore, binResolver, tasksDir });
  let buf = Buffer.alloc(0);
  let finishing = false;
  let stopWaitingForReplies;
  const inFlight = new Set();
  const finish = (code, { pipeBroken = false } = {}) => {
    if (finishing) {
      if (pipeBroken) stopWaitingForReplies?.();
      return;
    }
    finishing = true;
    const replyWaitMs = pipeBroken ? 0 : host.hasActiveChildren() ? 1500 : 3500;
    // Chrome force-kills the host about 2s after the port closes, so child
    // cleanup starts immediately. Keep the registry and transports alive until
    // in-flight requests already read from stdin finish writing their reply.
    host.reapChildren().catch(() => {});
    let replyTimeout;
    const replies = pipeBroken
      ? Promise.resolve()
      : Promise.race([
          (async () => {
            await Promise.allSettled([...inFlight]);
            // The handler can return as soon as write() queues the frame. Wait
            // until that frame is in the kernel before exiting.
            await Promise.allSettled([...stdoutFlushes]);
          })(),
          new Promise((resolve) => {
            stopWaitingForReplies = resolve;
            replyTimeout = setTimeout(resolve, replyWaitMs);
          }),
        ]).finally(() => {
          clearTimeout(replyTimeout);
          stopWaitingForReplies = undefined;
        });
    log("stdio shutdown");
    replies.then(() => host.close().catch(() => {})).then(() => exit(code));
  };
  if (stdoutWrite === writeReply) {
    process.stdout.on("error", (err) => {
      if (brokenPipe(err)) {
        finish(0, { pipeBroken: true });
        return;
      }
      try { process.stderr.write(`[pagelens-host] stdout: ${err?.stack || err}\n`); } catch { /* stderr may be gone too */ }
      finish(1);
    });
  }
  stdin.on("data", (chunk) => {
    // EPIPE on stdout starts shutdown while Chrome can still deliver stdin.
    // A command accepted in that window used to spawn and outlive the host.
    if (finishing) return;
    buf = Buffer.concat([buf, chunk]);
    while (!finishing) {
      let parsed;
      try {
        parsed = tryReadMessage(buf);
      } catch (err) {
        stdoutWrite({ ok: false, error: err.message || String(err) });
        finish(1);
        return;
      }
      if (!parsed) break;
      buf = parsed.rest;
      if (finishing) return;
      const task = Promise.resolve(host.onMessage(parsed.msg));
      inFlight.add(task);
      task.finally(() => inFlight.delete(task)).catch(() => {});
    }
  });
  stdin.on("end", () => finish(0));
  stdin.on("error", () => finish(1));
  return host;
}

function startMcp() {
  let resolved;
  try {
    resolved = resolveMcpToken();
  } catch (err) {
    process.stderr.write(`[pagelens-mcp] 读取 token 失败：${err.message || err}\n`);
    process.exit(1);
  }
  if (!resolved.token) {
    process.stderr.write("[pagelens-mcp] 未提供 token：只提供本机 shell/fs 工具。浏览器工具需要 PAGELENS_TOKEN 或 --token-file。\n");
    attachMcpStdio();
    return;
  }
  const nameIdx = process.argv.indexOf("--agent-name");
  const agentName = nameIdx >= 0 ? String(process.argv[nameIdx + 1] || "") : String(process.env.PAGELENS_AGENT_NAME || "");
  const gateway = createGatewayMcpHandler({
    token: resolved.token,
    agentName,
    notify: (msg) => process.stdout.write(`${JSON.stringify(msg)}\n`),
  });
  attachMcpStdio(process.stdin, process.stdout, (req) => gateway.handle(req), { close: gateway.close });
}

if (isMain) {
  const isMcp = process.argv.includes("--mcp") || Boolean(process.env.PAGELENS_MCP);
  process.stdin.resume();
  if (isMcp) {
    startMcp();
  } else {
    attachStdio();
  }
}
