/**
 * Orca CLI (`orca`) External Agent Hub Adapter (Phase 2a + 2b).
 *
 * Strictly invokes `orca` via `execFile` with explicit argv arrays (zero shell interpolation)
 * and passes message/input bodies over stdin (`--body-file -`, `--value-stdin`, `--text-stdin`).
 *
 * Supports:
 *  - `probe()` (`orca status --environment local --json`; distinguishes CLI missing vs runtime unreachable; NEVER runs `orca open`)
 *  - `findReference()` (`orca reference find <url> --json` with strict single-linked-live-deliverable preselection)
 *  - `discover()` (`orca worktree ps --limit 100` + `orca agent list`)
 *  - `dispatch()` (`worktree create --no-parent` & `agent launch`, reading `launch.outcome` & `launch.prompt.outcome` with `agentTerminalHandle` fallback + `--retry-launch`)
 *  - Coordinator bidirectional mail (`orchestration send` / `reply` / `check --peek`) requiring explicit non-ambiguous coordinator identity
 *  - Explicit opt-in allowlisted `computerAction` and `emulatorAction` (NEVER exposing `terminal send` or `emulator exec`)
 */

import { execFile } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export const ORCA_ID = "orca";
export const ORCA_DEFAULT_ENVIRONMENT = "local";
export const ORCA_INLINE_CONTEXT_BUDGET = 32_000;
export const ORCA_DEFAULT_TIMEOUT_MS = 30_000;
export const ORCA_PROBE_TIMEOUT_MS = 4_000;
const LOCAL_CHILD_KILL_GRACE_MS = 500;
const reapingChildren = new WeakSet();

function terminateLocalChild(child) {
  if (!child || typeof child.kill !== "function") return;
  if (reapingChildren.has(child)) return;
  reapingChildren.add(child);
  let exited = child.exitCode != null || child.signalCode != null;
  const markExited = () => {
    exited = true;
  };
  if (typeof child.once === "function") child.once("exit", markExited);
  try {
    child.stdin?.end?.();
  } catch {
    // stdin may already be closed
  }
  try {
    if (!exited) child.kill("SIGTERM");
  } catch {
    // process may already be gone
  }
  const timer = setTimeout(() => {
    if (exited || child.exitCode != null || child.signalCode != null) return;
    try {
      child.kill("SIGKILL");
    } catch {
      // process may already be gone
    }
  }, LOCAL_CHILD_KILL_GRACE_MS);
  timer.unref?.();
}

function trackActiveChild(activeChildren, child) {
  if (!activeChildren || !child || typeof child.kill !== "function") return;
  activeChildren.add(child);
  const remove = () => activeChildren.delete(child);
  if (typeof child.once === "function") {
    child.once("exit", remove);
    child.once("close", remove);
  }
}

export const COMPUTER_ALLOWED_ACTIONS = Object.freeze([
  "capabilities",
  "list-apps",
  "list-windows",
  "get-app-state",
  "wait",
  "click",
  "set-value",
  "type-text",
  "press-key",
  "scroll",
]);

export const EMULATOR_ALLOWED_ACTIONS = Object.freeze([
  "list",
  "attach",
  "tap",
  "type",
  "button",
  "rotate",
  "kill",
]);

const ORCHESTRATION_VALID_TYPES = new Set([
  "question",
  "handoff",
  "status",
  "dispatch",
  "decision_gate",
  "escalation",
  "worker_done",
  "merge_ready",
]);

const COMPUTER_APP_REQUIRED_ACTIONS = new Set([
  "list-windows",
  "get-app-state",
  "wait",
  "click",
  "set-value",
  "type-text",
  "press-key",
  "scroll",
]);

const EMULATOR_DEVICE_REQUIRED_ACTIONS = new Set([
  "attach",
  "tap",
  "type",
  "button",
  "rotate",
  "kill",
]);

const PLK_TOKEN_RE = /\bplk_[A-Za-z0-9_-]{12,}\b/;
const LIVE_AGENT_STATES = new Set([
  "working",
  "running",
  "idle",
  "waiting",
  "blocked",
  "done",
  "open",
  "active",
]);

function createHubError(code, message, { retryable = false, hint, details } = {}) {
  const err = new Error(message);
  err.name = "HubError";
  err.code = code;
  err.retryable = Boolean(retryable);
  if (hint !== undefined) err.hint = hint;
  if (details !== undefined) err.details = details;
  err.toJSON = () => ({
    code: err.code,
    message: err.message,
    retryable: err.retryable,
    ...(err.hint !== undefined ? { hint: err.hint } : {}),
    ...(err.details !== undefined ? { details: err.details } : {}),
  });
  return err;
}

function utf8Bytes(str) {
  return Buffer.byteLength(String(str ?? ""), "utf8");
}

function isExecutableFile(p) {
  try {
    fs.accessSync(p, fs.constants.X_OK);
    return fs.statSync(p).isFile();
  } catch {
    return false;
  }
}

function fallbackResolveOrca(env = process.env) {
  const home = env.HOME || os.homedir();
  const candidates = [
    "/usr/local/bin/orca",
    "/opt/homebrew/bin/orca",
    path.join(home, ".local", "bin", "orca"),
    "/Applications/Orca.app/Contents/MacOS/orca",
  ];
  const pathEnv = String(env.PATH || "");
  for (const dir of pathEnv.split(path.delimiter)) {
    if (dir) candidates.push(path.join(dir, "orca"));
  }
  for (const candidate of candidates) {
    if (isExecutableFile(candidate)) return candidate;
  }
  return null;
}

function execFileAsync(execFileImpl, file, args, opts = {}) {
  const activeChildren = opts.activeChildren;
  const execOpts = { ...opts };
  delete execOpts.activeChildren;
  return new Promise((resolve, reject) => {
    const wrappedOpts = {
      encoding: "utf8",
      maxBuffer: 8 * 1024 * 1024,
      ...execOpts,
    };

    if (execFileImpl !== execFile) {
      let settled = false;
      const done = (err, stdout, stderr) => {
        if (settled) return;
        settled = true;
        if (err) {
          err.stdout = err.stdout ?? stdout;
          err.stderr = err.stderr ?? stderr;
          reject(err);
        } else {
          resolve({ stdout: String(stdout ?? ""), stderr: String(stderr ?? "") });
        }
      };
      try {
        const ret = execFileImpl(file, args, wrappedOpts, done);
        trackActiveChild(activeChildren, ret);
        if (ret && typeof ret.then === "function") {
          ret.then(
            (val) => {
              if (settled) return;
              settled = true;
              resolve({
                stdout: String(val?.stdout ?? ""),
                stderr: String(val?.stderr ?? ""),
              });
            },
            (err) => {
              if (settled) return;
              settled = true;
              reject(err);
            },
          );
        }
      } catch (err) {
        if (!settled) {
          settled = true;
          reject(err);
        }
      }
      return;
    }

    const child = execFile(file, args, wrappedOpts, (err, stdout, stderr) => {
      if (err) {
        err.stdout = stdout;
        err.stderr = stderr;
        reject(err);
      } else {
        resolve({ stdout: String(stdout ?? ""), stderr: String(stderr ?? "") });
      }
    });
    trackActiveChild(activeChildren, child);
    if (execOpts.input !== undefined && child?.stdin) {
      child.stdin.on?.("error", () => {});
      child.stdin.end(String(execOpts.input));
    }
  });
}

function parseJsonOutput(rawText) {
  const text = String(rawText || "").trim();
  if (!text) return {};
  try {
    return JSON.parse(text);
  } catch {
    const lines = text.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
    for (let i = lines.length - 1; i >= 0; i -= 1) {
      try {
        return JSON.parse(lines[i]);
      } catch {
        // continue
      }
    }
    return { raw: text };
  }
}

export function unwrapOrcaEnvelope(raw) {
  return raw?.ok === true && raw?.result && typeof raw.result === "object" ? raw.result : raw;
}

function formatWorktreeSelector(id) {
  const s = String(id || "").trim();
  if (!s) return "";
  return /^(?:id|name|branch|path|identity|folder):/.test(s) ? s : `id:${s}`;
}

export function mapOrcaState(rawState) {
  const s = String(rawState || "").trim().toLowerCase();
  if (!s) return "unknown";
  if (["queued", "pending", "starting", "booting", "journaled"].includes(s)) return "queued";
  if (["working", "running", "active", "in_progress", "handed-to-terminal", "handed_to_terminal"].includes(s)) {
    return "running";
  }
  if (["waiting", "waiting_input", "needs_input", "question"].includes(s)) return "waiting_input";
  if (["blocked", "waiting_approval", "needs_approval", "approval"].includes(s)) {
    return "waiting_approval";
  }
  if (["done", "completed", "finished", "succeeded", "idle"].includes(s)) return "completed";
  if (["failed", "error", "errored", "crashed"].includes(s)) return "failed";
  if (["cancelled", "canceled", "closed", "stopped", "abandoned"].includes(s)) return "cancelled";
  return "unknown";
}

function isAgentLive(agent) {
  if (!agent || typeof agent !== "object") return false;
  if (agent.closed === true || agent.sleeping === true || agent.exited === true || agent.live === false) {
    return false;
  }
  if (agent.live === true) return true;
  const st = String(agent.state || agent.status || "").trim().toLowerCase();
  return LIVE_AGENT_STATES.has(st);
}

function isAgentDeliverable(agent) {
  if (!agent || typeof agent !== "object") return false;
  if (agent.deliverable === false) return false;
  return Boolean(
    agent.address ||
      agent.mailbox ||
      agent.dispatchId ||
      agent.runId ||
      agent.orcaSessionId ||
      agent.handle ||
      agent.terminalHandle ||
      agent.id,
  );
}

/**
 * Classifies `orca reference find --json` output into `{ matches, uniqueLinkedLive, candidates, truncated, source }`.
 * Marks `preselect: true` ONLY when there is strictly ONE `linked: true` + live + deliverable agent
 * and the result set is NOT truncated.
 */
export function classifyReferenceMatches(raw = {}) {
  const data = unwrapOrcaEnvelope(raw);
  const rawMatches = Array.isArray(data)
    ? data
    : Array.isArray(data?.matches)
      ? data.matches
      : Array.isArray(data?.workspaces)
        ? data.workspaces
        : Array.isArray(data?.results)
          ? data.results
          : [];
  const truncated = Boolean(data?.truncated);
  const source = String(data?.source || "orca");

  const matches = [];
  const candidates = [];
  const linkedLiveDeliverable = [];

  for (const m of rawMatches) {
    if (!m || typeof m !== "object") continue;
    const linked =
      typeof m.linked === "boolean"
        ? m.linked
        : typeof m.isLinked === "boolean"
          ? m.isLinked
          : m.matchKind === "linked" || m.linkStatus === "linked";

    const wtId = m.worktreeId || m.id;
    const worktreeSelector = String(
      m.worktreeSelector ||
        m.selector ||
        (wtId ? formatWorktreeSelector(wtId) : m.name ? `name:${m.name}` : ""),
    );
    const worktreeName = String(m.displayName || m.name || m.branch || worktreeSelector || "workspace");
    const host = m.host || m.hostId;
    const rawAgents = Array.isArray(m.agents)
      ? m.agents
      : m.agent && typeof m.agent === "object"
        ? [m.agent]
        : m.orcaSessionId || m.terminalHandle || m.address || m.mailbox || m.dispatchId
          ? [m]
          : [];

    const normalizedAgents = rawAgents.map((a) => {
      const live = isAgentLive(a);
      const deliverable = isAgentDeliverable(a);
      const mailbox = a.address || a.mailbox;
      const candidate = {
        hubId: ORCA_ID,
        worktreeSelector,
        worktreeName,
        ...(m.path ? { cwd: String(m.path) } : {}),
        ...(m.repo ? { repo: String(m.repo) } : {}),
        ...(host ? { host: String(host) } : {}),
        linked,
        live,
        deliverable,
        preselect: false,
        agentId: String(a.orcaSessionId || a.handle || a.terminalHandle || a.id || ""),
        ...(a.orcaSessionId ? { orcaSessionId: String(a.orcaSessionId) } : {}),
        ...(mailbox ? { mailbox: String(mailbox) } : {}),
        ...(a.dispatchId ? { dispatchId: String(a.dispatchId) } : {}),
        ...(a.runId ? { runId: String(a.runId) } : {}),
        ...(a.terminalHandle || a.handle ? { terminalHandle: String(a.terminalHandle || a.handle) } : {}),
        state: String(a.state || a.status || "unknown"),
        title: String(a.title || a.name || a.agent || worktreeName),
      };
      candidates.push(candidate);
      if (linked && live && deliverable) {
        linkedLiveDeliverable.push(candidate);
      }
      return candidate;
    });

    // Include workspace-level candidate if workspace matched with zero running agents.
    if (normalizedAgents.length === 0) {
      candidates.push({
        hubId: ORCA_ID,
        worktreeSelector,
        worktreeName,
        ...(m.path ? { cwd: String(m.path) } : {}),
        ...(m.repo ? { repo: String(m.repo) } : {}),
        ...(host ? { host: String(host) } : {}),
        linked,
        live: false,
        deliverable: false,
        preselect: false,
        agentId: "",
        state: "no_agent",
        title: worktreeName,
      });
    }

    matches.push({
      worktreeSelector,
      worktreeName,
      ...(m.path ? { cwd: String(m.path) } : {}),
      ...(m.repo ? { repo: String(m.repo) } : {}),
      ...(host ? { host: String(host) } : {}),
      linked,
      agents: normalizedAgents,
    });
  }

  let uniqueLinkedLive = null;
  if (!truncated && linkedLiveDeliverable.length === 1) {
    linkedLiveDeliverable[0].preselect = true;
    uniqueLinkedLive = linkedLiveDeliverable[0];
  }

  return {
    matches,
    uniqueLinkedLive,
    candidates,
    truncated,
    source,
  };
}

function assertCleanArg(value, label) {
  const str = String(value ?? "");
  if (str.includes("\0")) {
    throw createHubError("BAD_ARGS", `${label} contains an invalid null byte`);
  }
  return str;
}

function sanitizeWorktreeName(raw) {
  const cleaned = String(raw || "")
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 48);
  return cleaned || `pagelens-${Date.now().toString(36).slice(-6)}`;
}

function deriveShortTitle(prompt) {
  const firstLine = String(prompt || "")
    .trim()
    .split(/\r?\n/)[0]
    .trim();
  return firstLine.length > 72 ? `${firstLine.slice(0, 69)}...` : firstLine || "Orca Task";
}

function extractRef(ref) {
  if (typeof ref === "string") return { hubTaskId: ref.trim() };
  if (!ref || typeof ref !== "object") return { hubTaskId: "" };
  return {
    hubTaskId: String(
      ref.hubTaskId || ref.orcaSessionId || ref.handle || ref.terminalHandle || ref.taskId || "",
    ).trim(),
    pagelensTaskId: ref.pagelensTaskId ? String(ref.pagelensTaskId) : undefined,
    orcaSessionId: ref.orcaSessionId ? String(ref.orcaSessionId) : undefined,
    terminalHandle: ref.terminalHandle || ref.handle ? String(ref.terminalHandle || ref.handle) : undefined,
    worktree:
      ref.worktree || ref.workspace || ref.worktreeId || ref.meta?.worktree
        ? String(ref.worktree || ref.workspace || ref.worktreeId || ref.meta?.worktree)
        : undefined,
    mailbox:
      ref.address || ref.mailbox || ref.meta?.address || ref.meta?.mailbox
        ? String(ref.address || ref.mailbox || ref.meta?.address || ref.meta?.mailbox)
        : undefined,
    dispatchId: ref.dispatchId || ref.meta?.dispatchId ? String(ref.dispatchId || ref.meta?.dispatchId) : undefined,
    runId: ref.runId || ref.meta?.runId ? String(ref.runId || ref.meta?.runId) : undefined,
    coordinatorId: ref.coordinatorId || ref.meta?.coordinatorId ? String(ref.coordinatorId || ref.meta?.coordinatorId) : undefined,
    targetId: ref.targetId ? String(ref.targetId) : undefined,
    title: ref.title ? String(ref.title) : undefined,
    managed: typeof ref.managed === "boolean" ? ref.managed : undefined,
  };
}

export function createOrcaAdapter(opts = {}) {
  const {
    binResolver = null,
    payloadStore = null,
    env = process.env,
    execFileImpl = execFile,
    environment = opts.config?.environment || ORCA_DEFAULT_ENVIRONMENT,
    defaultAgent = opts.config?.defaultAgent || "codex",
    timeoutMs = ORCA_DEFAULT_TIMEOUT_MS,
    probeTimeoutMs = ORCA_PROBE_TIMEOUT_MS,
    enableComputerUse = Boolean(opts.config?.enableComputerUse),
    enableEmulator = Boolean(opts.config?.enableEmulator),
  } = opts;

  const configuredCoordinatorId =
    opts.coordinatorId ||
    opts.config?.coordinatorId ||
    env.PAGELENS_ORCA_COORDINATOR_ID ||
    "";

  const capabilities = Object.freeze({
    discover: true,
    dispatch: true,
    send: true,
    cancel: true,
    focus: true,
    events: false,
    callback: true,
    inlineContextBudget: ORCA_INLINE_CONTEXT_BUDGET,
    answerDialog: false,
    findReference: true,
    remoteMachines: true,
    computerUse: true,
    emulator: true,
  });
  const activeChildren = new Set();

  function resolveOrcaBin() {
    if (opts.bin) return opts.bin;
    if (opts.bins?.orca) return opts.bins.orca;
    if (binResolver && typeof binResolver.resolve === "function") {
      return binResolver.resolve("orca");
    }
    return fallbackResolveOrca(env);
  }

  function requireOrcaBin() {
    const bin = resolveOrcaBin();
    if (!bin) {
      throw createHubError("HUB_UNAVAILABLE", "orca CLI binary not found", {
        hint: "请先安装 Orca CLI（/usr/local/bin/orca 或 /Applications/Orca.app）",
        details: { missingCli: true },
      });
    }
    return bin;
  }

  function requireCoordinatorId(ref, explicitFrom) {
    const candidate = explicitFrom ?? ref?.coordinatorId ?? configuredCoordinatorId;
    if (Array.isArray(candidate)) {
      throw createHubError(
        "BAD_ARGS",
        "Ambiguous Orca coordinator identity (multiple candidates provided); configure a single dedicated PageLens coordinator session ID.",
        { hint: "Pass an explicit single --from / coordinatorId or set PAGELENS_ORCA_COORDINATOR_ID." },
      );
    }
    const id = String(candidate || "").trim();
    if (!id || id === "auto" || id === "*" || /\s/.test(id)) {
      throw createHubError(
        "BAD_ARGS",
        "Orca orchestration mail requires a single explicit non-ambiguous PageLens coordinator session ID (--from).",
        {
          hint: "Configure a dedicated PageLens coordinator session ID (coordinatorId / PAGELENS_ORCA_COORDINATOR_ID) before sending or checking orchestration mail.",
        },
      );
    }
    return assertCleanArg(id, "coordinatorId");
  }

  async function runOrca(args, { stdinText, callTimeoutMs = timeoutMs, envSelector = environment } = {}) {
    const bin = requireOrcaBin();
    const finalArgs = args.map((a, idx) => assertCleanArg(a, `argv[${idx}]`));
    if (envSelector && !finalArgs.includes("--environment")) {
      finalArgs.push("--environment", assertCleanArg(envSelector, "environment"));
    }
    if (!finalArgs.includes("--json")) {
      finalArgs.push("--json");
    }

    try {
      const { stdout } = await execFileAsync(execFileImpl, bin, finalArgs, {
        env,
        timeout: callTimeoutMs,
        activeChildren,
        ...(stdinText !== undefined ? { input: stdinText } : {}),
      });
      return unwrapOrcaEnvelope(parseJsonOutput(stdout));
    } catch (err) {
      if (err?.code === "BAD_ARGS" || err?.code === "HUB_UNAVAILABLE") throw err;
      const stderrText = String(err?.stderr || err?.message || "").trim();
      const stdoutObj = err?.stdout ? parseJsonOutput(err.stdout) : null;
      const errCodeFromJson = String(stdoutObj?.error?.code || stdoutObj?.code || "").toLowerCase();
      const errMsg = String(stdoutObj?.error?.message || stderrText || "orca command failed").slice(0, 500);

      if (err?.killed || err?.code === "ETIMEDOUT") {
        throw createHubError("TIMEOUT", `Orca command timed out: ${args.slice(0, 2).join(" ")}`, {
          retryable: true,
        });
      }
      if (
        /not\s+reachable|orca\s+open|econnrefused|runtime.*(?:not\s+running|offline|unavailable)/i.test(errMsg) ||
        errCodeFromJson === "runtime_unreachable"
      ) {
        throw createHubError("HUB_UNAVAILABLE", `Orca runtime unreachable: ${errMsg}`, {
          retryable: true,
          hint: "请先打开 Orca 应用或手动运行 `orca open` 启动本地运行时。",
          details: { runtimeUnreachable: true },
        });
      }
      if (/not\s+found|unknown\s+(?:worktree|agent|terminal|session|dispatch)/i.test(errMsg) || errCodeFromJson === "not_found") {
        throw createHubError("TARGET_NOT_FOUND", `Orca target not found: ${errMsg}`);
      }
      if (/ambiguous|multiple\s+.*match/i.test(errMsg)) {
        throw createHubError("BAD_ARGS", `Orca selector is ambiguous: ${errMsg}`);
      }
      if (/invalid|required|unknown\s+flag|missing/i.test(errMsg)) {
        throw createHubError("BAD_ARGS", `Orca rejected arguments: ${errMsg}`);
      }
      throw createHubError("HUB_UNAVAILABLE", `Orca command failed: ${errMsg}`, {
        retryable: true,
      });
    }
  }

  async function probe() {
    const bin = resolveOrcaBin();
    if (!bin) {
      return {
        available: false,
        endpoint: environment,
        reason: "orca CLI not found",
        startHint: "请先安装 Orca CLI（/usr/local/bin/orca 或 /Applications/Orca.app）",
        details: { missingCli: true },
        capabilities,
      };
    }

    // NEVER run `orca open` in probe()! Strictly read-only `orca status`.
    try {
      const data = await runOrca(["status"], { callTimeoutMs: probeTimeoutMs });
      const runtimeReachable =
        data?.runtime?.reachable !== false &&
        data?.reachable !== false &&
        data?.ok !== false &&
        data?.ready !== false;

      if (!runtimeReachable) {
        return {
          available: false,
          endpoint: environment,
          reason: String(
            data?.runtime?.reason || data?.error?.message || data?.reason || "Orca runtime unreachable",
          ),
          startHint: "请先打开 Orca 应用或运行 `orca open` 启动运行时",
          details: { runtimeUnreachable: true },
          capabilities,
        };
      }

      const version =
        data?.version ||
        data?.appVersion ||
        data?.cliVersion ||
        data?.orcaVersion ||
        data?.runtime?.version ||
        data?.runtime?.appVersion;

      return {
        available: true,
        endpoint: environment,
        ...(version ? { version: String(version) } : {}),
        ...(data?.counts && typeof data.counts === "object" ? { counts: data.counts } : {}),
        capabilities,
      };
    } catch (err) {
      return {
        available: false,
        endpoint: environment,
        reason: err?.message || "Orca runtime unreachable",
        startHint: "请先打开 Orca 应用或运行 `orca open` 启动运行时",
        details: err?.details || { runtimeUnreachable: true },
        capabilities,
      };
    }
  }

  async function findReference(queryInput) {
    const qObj = typeof queryInput === "string" ? { url: queryInput } : queryInput || {};
    const url = String(qObj.url || qObj.query || "").trim();
    if (!url) {
      throw createHubError("BAD_ARGS", "Orca findReference requires a non-empty url or issue key");
    }

    const args = ["reference", "find", url];
    if (qObj.worktree) args.push("--worktree", String(qObj.worktree));
    else if (qObj.repo) args.push("--repo", String(qObj.repo));
    if (qObj.includeArchived === true) args.push("--include-archived");
    if (typeof qObj.limit === "number" && qObj.limit > 0) {
      args.push("--limit", String(Math.floor(qObj.limit)));
    }

    const res = await runOrca(args, { envSelector: qObj.environment || environment });
    return classifyReferenceMatches(res);
  }

  async function discover(discoverOpts = {}) {
    const envSelector = discoverOpts?.environment || environment;
    const [psRes, agentRes] = await Promise.all([
      runOrca(["worktree", "ps", "--limit", "100"], { envSelector }),
      runOrca(["agent", "list"], { envSelector }),
    ]);

    const worktrees = Array.isArray(psRes)
      ? psRes
      : Array.isArray(psRes?.worktrees)
        ? psRes.worktrees
        : Array.isArray(psRes?.rows)
          ? psRes.rows
          : Array.isArray(psRes?.items)
            ? psRes.items
            : [];

    const agents = Array.isArray(agentRes)
      ? agentRes
      : Array.isArray(agentRes?.agents)
        ? agentRes.agents
        : Array.isArray(agentRes?.sessions)
          ? agentRes.sessions
          : Array.isArray(agentRes?.items)
            ? agentRes.items
            : [];

    const targets = [];

    for (const wt of worktrees) {
      if (!wt || typeof wt !== "object") continue;
      const wtId = wt.worktreeId || wt.id;
      const selector = String(
        wt.selector || (wtId ? formatWorktreeSelector(wtId) : wt.name ? `name:${wt.name}` : ""),
      ).trim();
      if (!selector) continue;
      const host = wt.host || wt.hostId;
      const references = Array.isArray(wt.references)
        ? wt.references
        : Array.isArray(wt.linkedItems)
          ? wt.linkedItems
          : undefined;
      targets.push({
        hubId: ORCA_ID,
        targetId: selector,
        title: String(wt.displayName || wt.name || wt.branch || selector),
        kind: "worktree",
        status: mapOrcaState(wt.agentState || wt.status || "idle"),
        accepts: ["task", "launch"],
        managed: false,
        yolo: false,
        ...(wt.path ? { cwd: String(wt.path) } : {}),
        where: String(host || envSelector),
        meta: {
          worktree: selector,
          ...(wtId ? { worktreeId: String(wtId) } : {}),
          ...(wt.branch ? { branch: String(wt.branch) } : {}),
          ...(wt.repo ? { repo: String(wt.repo) } : {}),
          ...(host ? { host: String(host) } : {}),
          ...(references ? { references } : {}),
        },
      });
    }

    for (const ag of agents) {
      if (!ag || typeof ag !== "object") continue;
      const targetId = String(
        ag.orcaSessionId || ag.id || ag.handle || ag.terminalHandle || "",
      ).trim();
      if (!targetId) continue;
      const agWorktree = ag.workspace || ag.worktreeId || ag.worktree;
      const agMailbox = ag.address || ag.mailbox;
      const agHost = ag.host || ag.hostId;
      const agSurface = ag.surface || ag.kind;
      targets.push({
        hubId: ORCA_ID,
        targetId,
        title: String(ag.title || ag.name || ag.agent || targetId),
        kind: ag.surface === "chat" || ag.kind === "chat" ? "chat" : "agent",
        status: mapOrcaState(ag.state || ag.status),
        accepts: ["message", "mail"],
        managed: false,
        yolo: false,
        ...(ag.worktreePath || ag.cwd ? { cwd: String(ag.worktreePath || ag.cwd) } : {}),
        where: String(agWorktree || agHost || envSelector),
        meta: {
          ...(ag.orcaSessionId ? { orcaSessionId: String(ag.orcaSessionId) } : {}),
          ...(ag.agent ? { agent: String(ag.agent) } : {}),
          ...(agSurface ? { surface: String(agSurface) } : {}),
          ...(agWorktree ? { worktree: String(agWorktree) } : {}),
          ...(agMailbox ? { mailbox: String(agMailbox) } : {}),
          ...(ag.dispatchId ? { dispatchId: String(ag.dispatchId) } : {}),
          ...(ag.runId ? { runId: String(ag.runId) } : {}),
          ...(ag.terminalHandle || ag.handle ? { terminalHandle: String(ag.terminalHandle || ag.handle) } : {}),
          live: isAgentLive(ag),
          deliverable: isAgentDeliverable(ag),
        },
      });
    }

    const query = String(discoverOpts?.query || "").trim().toLowerCase();
    if (!query) return targets;
    return targets.filter(
      (t) =>
        t.title.toLowerCase().includes(query) ||
        t.targetId.toLowerCase().includes(query) ||
        String(t.cwd || "").toLowerCase().includes(query) ||
        String(t.where || "").toLowerCase().includes(query),
    );
  }

  async function buildPromptWithContext(req) {
    const goal = String(req.goal ?? req.task ?? req.prompt ?? "").trim();
    if (!goal) {
      throw createHubError("BAD_ARGS", "Orca dispatch requires a non-empty goal/prompt");
    }
    if (PLK_TOKEN_RE.test(goal)) {
      throw createHubError(
        "BAD_ARGS",
        "Refusing to include raw PageLens plk_ token inside Orca prompt text.",
      );
    }

    const rawContext = req.context !== undefined ? req.context : req.envelope;
    let contextStr = "";
    let isJson = false;
    if (typeof rawContext === "string") {
      contextStr = rawContext.trim();
    } else if (rawContext && typeof rawContext === "object") {
      contextStr = JSON.stringify(rawContext);
      isJson = true;
    }

    if (contextStr && PLK_TOKEN_RE.test(contextStr)) {
      throw createHubError(
        "BAD_ARGS",
        "Refusing to include raw PageLens plk_ token inside Orca context text.",
      );
    }

    if (!contextStr) return goal;
    if (utf8Bytes(contextStr) > ORCA_INLINE_CONTEXT_BUDGET) {
      if (!payloadStore || typeof payloadStore.put !== "function") {
        throw createHubError(
          "PAYLOAD_TOO_LARGE",
          `Orca context exceeds ${ORCA_INLINE_CONTEXT_BUDGET} UTF-8 bytes and no payloadStore is available`,
        );
      }
      const ref = await payloadStore.put(contextStr, {
        mime: isJson ? "application/json" : "text/plain",
        ext: isJson ? "json" : "txt",
      });
      return `${goal}\n\n[PageLens context file: ${ref.path} (sha256:${ref.sha256}, ${ref.bytes} bytes)]`;
    }
    return `${goal}\n\n--- PageLens Context ---\n${contextStr}`;
  }

  async function dispatch(req = {}) {
    const promptText = await buildPromptWithContext(req);
    const pagelensTaskId = String(
      req.pagelensTaskId || req.idempotencyKey || req.taskId || `pl-${Date.now()}`,
    );
    const envSelector = req.environment || environment;
    const targetObj = req.target && typeof req.target === "object" ? req.target : {};
    const worktreeSelector = String(
      req.worktree ||
        targetObj.meta?.worktree ||
        (targetObj.kind === "worktree" ? targetObj.targetId : "") ||
        (!req.createWorktree && req.targetId && /^(?:id|name|branch|path|identity|folder):/.test(String(req.targetId))
          ? req.targetId
          : ""),
    ).trim();

    const shouldCreateWorktree =
      req.createWorktree === true ||
      targetObj.kind === "new-worktree" ||
      (!worktreeSelector && Boolean(req.name || req.repo || req.project || req.reference || req.references));

    const agentId = String(req.agent || targetObj.meta?.agent || defaultAgent || "codex").trim();
    let args;

    if (shouldCreateWorktree) {
      const wtName = sanitizeWorktreeName(req.name || req.title || `pl-${pagelensTaskId}`);
      args = ["worktree", "create", "--name", wtName, "--no-parent"];
      if (req.repo) args.push("--repo", String(req.repo));
      else if (req.project) {
        args.push("--project", String(req.project));
        if (req.host) args.push("--host", String(req.host));
      }
      if (agentId) args.push("--agent", agentId);
      args.push("--prompt", promptText);
      if (req.model) args.push("--model", String(req.model));
      if (req.effort) args.push("--effort", String(req.effort));
      if (req.surface) args.push("--surface", String(req.surface));
      if (req.baseBranch) args.push("--base-branch", String(req.baseBranch));
      if (req.branch) args.push("--branch", String(req.branch));
      if (req.retryLaunch) args.push("--retry-launch", String(req.retryLaunch));
      if (req.activate === true) args.push("--activate");

      const refs = [];
      if (typeof req.reference === "string" && req.reference.trim()) refs.push(req.reference.trim());
      if (Array.isArray(req.references)) {
        for (const r of req.references) {
          if (String(r || "").trim()) refs.push(String(r).trim());
        }
      }
      for (const r of refs) {
        args.push("--reference", r);
      }
    } else {
      args = ["agent", "launch", "--agent", agentId];
      if (worktreeSelector) args.push("--worktree", worktreeSelector);
      args.push("--prompt", promptText);
      if (req.model) args.push("--model", String(req.model));
      if (req.effort) args.push("--effort", String(req.effort));
      if (req.surface) args.push("--surface", String(req.surface));
      if (req.focus === true) args.push("--focus");
      if (req.retryLaunch) args.push("--retry-launch", String(req.retryLaunch));
    }

    const res = await runOrca(args, { envSelector });

    // Read modern launch.outcome / launch.prompt.outcome with backward fallback to agentTerminalHandle.
    const launch = res?.launch && typeof res.launch === "object" ? res.launch : {};
    const outcome = launch.outcome && typeof launch.outcome === "object" ? launch.outcome : {};
    const promptInfo = launch.prompt && typeof launch.prompt === "object" ? launch.prompt : {};

    const resWtId = res?.worktree?.worktreeId || res?.worktree?.id;
    const launchKind = outcome.kind ? String(outcome.kind) : res?.surface ? String(res.surface) : undefined;
    const launchHandle = String(
      outcome.handle ||
        outcome.orcaSessionId ||
        outcome.sessionId ||
        res?.orcaSessionId ||
        res?.agentTerminalHandle ||
        res?.terminalHandle ||
        res?.handle ||
        resWtId ||
        res?.id ||
        "",
    );
    const promptOutcome = promptInfo.outcome ? String(promptInfo.outcome) : undefined;
    const operationId = launch.operationId || res?.operationId ? String(launch.operationId || res.operationId) : undefined;
    const resolvedWorktree = String(
      res?.worktree?.selector ||
        (resWtId ? formatWorktreeSelector(resWtId) : "") ||
        res?.worktreeSelector ||
        worktreeSelector ||
        "",
    );
    const resMailbox = res?.address || res?.mailbox || outcome.address || outcome.mailbox;

    const status =
      promptOutcome === "failed" || outcome.kind === "failed"
        ? "failed"
        : promptOutcome === "journaled" || promptOutcome === "handed-to-terminal"
          ? "running"
          : mapOrcaState(res?.state || res?.status || "running");

    return {
      hubId: ORCA_ID,
      pagelensTaskId,
      hubTaskId: launchHandle || resolvedWorktree || pagelensTaskId,
      targetId: resolvedWorktree || launchHandle || agentId,
      title: String(req.title || res?.worktree?.displayName || res?.worktree?.name || deriveShortTitle(promptText)),
      status,
      ...(promptOutcome ? { providerStatus: promptOutcome, phase: promptOutcome } : {}),
      ...(res?.receipt?.detail ? { summary: String(res.receipt.detail) } : {}),
      blocked: null,
      artifacts: [],
      ...(res?.worktree?.path || req.cwd ? { cwd: String(res?.worktree?.path || req.cwd) } : {}),
      managed: true,
      createdAt: Date.now(),
      updatedAt: Date.now(),
      focusTarget: launchHandle || resolvedWorktree,
      ...(status === "failed"
        ? {
            error: {
              code: "ORCA_LAUNCH_FAILED",
              message: String(promptInfo.error || outcome.error || res?.receipt?.detail || "Orca launch failed"),
            },
          }
        : {}),
      meta: {
        ...(launchKind ? { launchOutcomeKind: launchKind } : {}),
        ...(launchHandle ? { launchHandle } : {}),
        ...(promptOutcome ? { promptOutcome } : {}),
        ...(operationId ? { operationId } : {}),
        ...(res?.agentTerminalHandle ? { agentTerminalHandle: String(res.agentTerminalHandle) } : {}),
        ...(res?.orcaSessionId || outcome.orcaSessionId
          ? { orcaSessionId: String(res?.orcaSessionId || outcome.orcaSessionId) }
          : {}),
        ...(resolvedWorktree ? { worktree: resolvedWorktree } : {}),
        ...(resMailbox ? { mailbox: String(resMailbox) } : {}),
        ...(res?.dispatchId ? { dispatchId: String(res.dispatchId) } : {}),
        ...(res?.runId ? { runId: String(res.runId) } : {}),
      },
    };
  }

  async function status(ref) {
    const info = extractRef(ref);
    if (!info.hubTaskId && !info.worktree) {
      throw createHubError("BAD_ARGS", "Orca status requires hubTaskId, orcaSessionId, or worktree selector");
    }

    const sessionId =
      info.orcaSessionId ||
      (info.hubTaskId.startsWith("orca_session_id:") ? info.hubTaskId : "");

    if (sessionId) {
      const showRes = await runOrca(["agent", "show", sessionId]);
      const ag = showRes?.agent || showRes || {};
      const mappedStatus = mapOrcaState(ag.state || ag.status);
      let summary = ag.summary ? String(ag.summary) : undefined;
      if (!summary) {
        try {
          const readRes = await runOrca(["agent", "read", sessionId, "--limit", "5"]);
          const entries = Array.isArray(readRes?.entries)
            ? readRes.entries
            : Array.isArray(readRes?.messages)
              ? readRes.messages
              : [];
          const last = entries.length > 0 ? entries[entries.length - 1] : null;
          if (last?.text || last?.content) {
            summary = String(last.text || last.content).slice(0, 1000);
          }
        } catch {
          // Non-fatal if transcript unavailable.
        }
      }

      const blocked =
        mappedStatus === "waiting_approval"
          ? {
              kind: "approval",
              msg: String(ag.blockedMessage || summary || "Orca agent is blocked and waiting for user"),
              app: "Orca",
            }
          : null;

      const agWorktree = ag.workspace || ag.worktreeId || ag.worktree;
      const agMailbox = ag.address || ag.mailbox;

      return {
        hubId: ORCA_ID,
        pagelensTaskId: info.pagelensTaskId || sessionId,
        hubTaskId: sessionId,
        targetId: info.targetId || agWorktree || sessionId,
        title: info.title || String(ag.title || ag.name || ag.agent || sessionId),
        status: mappedStatus,
        ...(ag.state || ag.status ? { providerStatus: String(ag.state || ag.status) } : {}),
        ...(summary ? { summary } : {}),
        ...(mappedStatus === "waiting_input" && summary ? { waitingPrompt: summary } : {}),
        blocked,
        artifacts: [],
        ...(ag.worktreePath || ag.cwd ? { cwd: String(ag.worktreePath || ag.cwd) } : {}),
        managed: info.managed ?? false,
        updatedAt: Date.now(),
        focusTarget: ag.terminalHandle || ag.handle || agWorktree || sessionId,
        meta: {
          orcaSessionId: sessionId,
          ...(agWorktree ? { worktree: String(agWorktree) } : {}),
          ...(ag.terminalHandle || ag.handle ? { terminalHandle: String(ag.terminalHandle || ag.handle) } : {}),
          ...(agMailbox ? { mailbox: String(agMailbox) } : {}),
        },
      };
    }

    if (info.worktree) {
      const wtRes = await runOrca(["worktree", "show", "--worktree", info.worktree]);
      const wt = wtRes?.worktree || wtRes || {};
      const mappedStatus = mapOrcaState(wt.agentState || wt.status || "running");
      return {
        hubId: ORCA_ID,
        pagelensTaskId: info.pagelensTaskId || info.hubTaskId || info.worktree,
        hubTaskId: info.hubTaskId || info.worktree,
        targetId: info.worktree,
        title: info.title || String(wt.displayName || wt.name || wt.branch || info.worktree),
        status: mappedStatus,
        ...(wt.agentState || wt.status ? { providerStatus: String(wt.agentState || wt.status) } : {}),
        blocked: null,
        artifacts: [],
        ...(wt.path ? { cwd: String(wt.path) } : {}),
        managed: info.managed ?? true,
        updatedAt: Date.now(),
        focusTarget: info.terminalHandle || info.worktree,
        meta: { worktree: info.worktree },
      };
    }

    // Fallback: locate matching session in `agent list`.
    const listRes = await runOrca(["agent", "list"]);
    const agents = Array.isArray(listRes)
      ? listRes
      : Array.isArray(listRes?.agents)
        ? listRes.agents
        : Array.isArray(listRes?.sessions)
          ? listRes.sessions
          : [];
    const found = agents.find(
      (a) =>
        a &&
        (a.orcaSessionId === info.hubTaskId ||
          a.handle === info.hubTaskId ||
          a.terminalHandle === info.hubTaskId ||
          a.id === info.hubTaskId),
    );
    if (!found) {
      throw createHubError("TARGET_NOT_FOUND", `Orca agent/session not found: ${info.hubTaskId}`);
    }
    const foundWorktree = found.workspace || found.worktreeId || found.worktree;
    const foundMailbox = found.address || found.mailbox;
    return {
      hubId: ORCA_ID,
      pagelensTaskId: info.pagelensTaskId || info.hubTaskId,
      hubTaskId: info.hubTaskId,
      targetId: info.targetId || foundWorktree || info.hubTaskId,
      title: info.title || String(found.title || found.name || found.agent || info.hubTaskId),
      status: mapOrcaState(found.state || found.status),
      ...(found.state || found.status ? { providerStatus: String(found.state || found.status) } : {}),
      blocked: null,
      artifacts: [],
      ...(found.worktreePath || found.cwd ? { cwd: String(found.worktreePath || found.cwd) } : {}),
      managed: info.managed ?? false,
      updatedAt: Date.now(),
      focusTarget: found.terminalHandle || found.handle || foundWorktree || info.hubTaskId,
      meta: {
        ...(found.orcaSessionId ? { orcaSessionId: String(found.orcaSessionId) } : {}),
        ...(foundWorktree ? { worktree: String(foundWorktree) } : {}),
        ...(foundMailbox ? { mailbox: String(foundMailbox) } : {}),
      },
    };
  }

  /**
   * Sends bidirectional orchestration mail using a dedicated PageLens coordinator session
   * (`orchestration send` or `orchestration reply` with `--body-file -` via stdin).
   */
  async function send(ref, input = {}) {
    const info = extractRef(ref);
    const payload = typeof input === "string" ? { text: input } : input || {};
    const text = String(payload.text || "").trim();
    if (!text) {
      throw createHubError("BAD_ARGS", "Orca send requires non-empty message text");
    }
    if (PLK_TOKEN_RE.test(text)) {
      throw createHubError("BAD_ARGS", "Refusing to send raw PageLens plk_ token in Orca mail body");
    }

    const fromId = requireCoordinatorId(info, payload.from ?? payload.coordinatorId);
    const envSelector = payload.environment || environment;

    if (payload.messageId || payload.replyToId) {
      const msgId = assertCleanArg(String(payload.messageId || payload.replyToId).trim(), "messageId");
      const args = [
        "orchestration",
        "reply",
        "--id",
        msgId,
        "--from",
        fromId,
        "--body-file",
        "-",
      ];
      if (payload.runId || info.runId) args.push("--run", String(payload.runId || info.runId));
      if (payload.retryRequest) args.push("--retry-request", String(payload.retryRequest));

      const res = await runOrca(args, { stdinText: text, envSelector });
      return {
        hubId: ORCA_ID,
        pagelensTaskId: info.pagelensTaskId || info.hubTaskId || msgId,
        hubTaskId: info.hubTaskId || msgId,
        targetId: info.targetId || info.mailbox || info.hubTaskId,
        title: info.title || "Orca Mail Reply",
        status: "running",
        summary: res?.messageId ? `Replied (${res.messageId})` : "Reply sent via Orca orchestration",
        blocked: null,
        artifacts: [],
        managed: info.managed ?? false,
        updatedAt: Date.now(),
        focusTarget: info.terminalHandle || info.worktree || info.hubTaskId,
        meta: {
          coordinatorId: fromId,
          ...(res?.messageId ? { messageId: String(res.messageId) } : {}),
        },
      };
    }

    const toMailbox = String(
      payload.to || info.mailbox || info.dispatchId || info.targetId || info.hubTaskId || "",
    ).trim();
    if (!toMailbox) {
      throw createHubError("BAD_ARGS", "Orca orchestration send requires a target mailbox (--to)");
    }

    const msgType = String(payload.type || "question").trim().toLowerCase();
    if (!ORCHESTRATION_VALID_TYPES.has(msgType)) {
      throw createHubError(
        "BAD_ARGS",
        `Unsupported Orca orchestration message type "${msgType}"`,
        { details: { allowedTypes: Array.from(ORCHESTRATION_VALID_TYPES) } },
      );
    }

    const subject = String(payload.subject || "PageLens follow-up").trim();
    const args = [
      "orchestration",
      "send",
      "--from",
      fromId,
      "--to",
      toMailbox,
      "--type",
      msgType,
      "--subject",
      subject,
      "--body-file",
      "-",
    ];
    if (payload.runId || info.runId) args.push("--run", String(payload.runId || info.runId));
    if (payload.threadId) args.push("--thread-id", String(payload.threadId));
    if (payload.retryRequest) args.push("--retry-request", String(payload.retryRequest));

    const res = await runOrca(args, { stdinText: text, envSelector });
    return {
      hubId: ORCA_ID,
      pagelensTaskId: info.pagelensTaskId || info.hubTaskId || toMailbox,
      hubTaskId: info.hubTaskId || toMailbox,
      targetId: info.targetId || toMailbox,
      title: info.title || subject,
      status: "running",
      summary: res?.messageId ? `Sent mail (${res.messageId})` : "Message sent via Orca orchestration",
      blocked: null,
      artifacts: [],
      managed: info.managed ?? false,
      updatedAt: Date.now(),
      focusTarget: info.terminalHandle || info.worktree || info.hubTaskId,
      meta: {
        coordinatorId: fromId,
        mailbox: toMailbox,
        ...(res?.messageId ? { messageId: String(res.messageId) } : {}),
        ...(res?.threadId ? { threadId: String(res.threadId) } : {}),
      },
    };
  }

  /**
   * Peeks/checks incoming orchestration mail for the dedicated PageLens coordinator session.
   */
  async function checkMail(checkOpts = {}) {
    const fromId = requireCoordinatorId(null, checkOpts.coordinatorId ?? checkOpts.from);
    const args = ["orchestration", "check", "--terminal", fromId];
    if (checkOpts.all === true) {
      args.push("--all");
    } else if (checkOpts.peek !== false) {
      args.push("--peek");
    }
    if (checkOpts.runId) args.push("--run", String(checkOpts.runId));
    if (Array.isArray(checkOpts.types) && checkOpts.types.length > 0) {
      args.push("--types", checkOpts.types.map((t) => String(t).trim()).filter(Boolean).join(","));
    }

    const res = await runOrca(args, { envSelector: checkOpts.environment || environment });
    const messages = Array.isArray(res)
      ? res
      : Array.isArray(res?.messages)
        ? res.messages
        : Array.isArray(res?.rows)
          ? res.rows
          : [];
    return {
      coordinatorId: fromId,
      messages,
      ...(res?.deliveryId ? { deliveryId: String(res.deliveryId) } : {}),
      unreadCount: typeof res?.unreadCount === "number" ? res.unreadCount : messages.length,
    };
  }

  async function cancel(ref, cancelOpts = {}) {
    const info = extractRef(ref);
    if (!info.hubTaskId && !info.dispatchId && !info.terminalHandle) {
      throw createHubError("BAD_ARGS", "Orca cancel requires a terminalHandle, dispatchId, or hubTaskId");
    }
    const stopRemote = cancelOpts?.stopRemote !== false;

    if (info.managed === false && stopRemote) {
      throw createHubError(
        "UNMANAGED_TARGET",
        `Refusing to stop unmanaged Orca session "${info.hubTaskId}"`,
        { hint: "请使用断开（stopRemote: false）或在 Orca 中手动关闭。" },
      );
    }

    if (!stopRemote) {
      return {
        hubId: ORCA_ID,
        pagelensTaskId: info.pagelensTaskId || info.hubTaskId,
        hubTaskId: info.hubTaskId,
        targetId: info.targetId || info.hubTaskId,
        title: info.title || "Orca Task",
        status: "cancelled",
        summary: "Detached locally without stopping remote Orca session.",
        blocked: null,
        artifacts: [],
        managed: Boolean(info.managed),
        updatedAt: Date.now(),
        focusTarget: info.terminalHandle || info.worktree || info.hubTaskId,
      };
    }

    if (info.dispatchId) {
      await runOrca(["orchestration", "worker-stop", "--dispatch", info.dispatchId]);
    } else {
      const handle = info.terminalHandle || info.hubTaskId;
      await runOrca(["terminal", "close", "--terminal", handle]);
    }

    return {
      hubId: ORCA_ID,
      pagelensTaskId: info.pagelensTaskId || info.hubTaskId,
      hubTaskId: info.hubTaskId,
      targetId: info.targetId || info.hubTaskId,
      title: info.title || "Orca Task",
      status: "cancelled",
      blocked: null,
      artifacts: [],
      managed: true,
      updatedAt: Date.now(),
      focusTarget: info.terminalHandle || info.worktree || info.hubTaskId,
    };
  }

  async function focus(refOrTarget = {}) {
    const info = extractRef(refOrTarget);
    const handle = info.terminalHandle || (info.hubTaskId && !info.worktree ? info.hubTaskId : "");
    if (handle) {
      const cmd = `orca terminal switch --terminal ${handle}`;
      try {
        await runOrca(["terminal", "switch", "--terminal", handle], { callTimeoutMs: 6_000 });
        return { ok: true, opened: `orca://terminal/${handle}`, command: cmd };
      } catch (err) {
        return { ok: false, command: cmd, reason: err?.message || "Unable to focus Orca terminal" };
      }
    }
    if (info.worktree) {
      const cmd = `orca worktree activate --worktree ${info.worktree}`;
      try {
        await runOrca(["worktree", "activate", "--worktree", info.worktree], { callTimeoutMs: 6_000 });
        return { ok: true, opened: `orca://worktree/${info.worktree}`, command: cmd };
      } catch (err) {
        return { ok: false, command: cmd, reason: err?.message || "Unable to activate Orca worktree" };
      }
    }
    throw createHubError("BAD_ARGS", "Orca focus requires a terminal handle or worktree selector");
  }

  /**
   * Explicit opt-in wrapper for allowlisted `orca computer` AX/UI automation subcommands.
   * NEVER exposes arbitrary subcommands or raw `terminal send`.
   */
  async function computerAction(action, params = {}) {
    const act = String(action || "").trim();
    if (!COMPUTER_ALLOWED_ACTIONS.includes(act)) {
      throw createHubError(
        "CAPABILITY_UNSUPPORTED",
        `Disallowed Orca computer action "${act}"`,
        { details: { allowed: COMPUTER_ALLOWED_ACTIONS } },
      );
    }
    if (!enableComputerUse && params?.optIn !== true) {
      throw createHubError(
        "CONFIRMATION_REQUIRED",
        "Orca computer-use actions require explicit opt-in (enableComputerUse or optIn: true).",
      );
    }

    const args = ["computer", act];
    let stdinText;

    if (COMPUTER_APP_REQUIRED_ACTIONS.has(act)) {
      const app = String(params?.app || "").trim();
      if (!app) {
        throw createHubError("BAD_ARGS", `Orca computer ${act} requires an explicit target --app`);
      }
      args.push("--app", app);
      if (params.windowId !== undefined && params.windowId !== null && String(params.windowId).trim()) {
        args.push("--window-id", String(params.windowId).trim());
      } else if (typeof params.windowIndex === "number") {
        args.push("--window-index", String(params.windowIndex));
      }
    }

    if (act === "get-app-state") {
      if (params.query) args.push("--query", String(params.query));
      if (typeof params.elementIndex === "number") args.push("--element-index", String(params.elementIndex));
      if (typeof params.maxElements === "number") args.push("--max-elements", String(params.maxElements));
      if (params.noScreenshot !== false) args.push("--no-screenshot");
    } else if (act === "wait") {
      if (params.text) args.push("--text", String(params.text));
      else if (params.enabled) args.push("--enabled", String(params.enabled));
      else if (params.windowTitle) args.push("--window-title", String(params.windowTitle));
      else throw createHubError("BAD_ARGS", "Orca computer wait requires text, enabled, or windowTitle");
      if (typeof params.timeout === "number") args.push("--timeout", String(params.timeout));
    } else if (act === "click") {
      if (typeof params.elementIndex === "number") {
        args.push("--element-index", String(params.elementIndex));
      } else if (typeof params.x === "number" && typeof params.y === "number") {
        args.push("--x", String(params.x), "--y", String(params.y));
      } else {
        throw createHubError("BAD_ARGS", "Orca computer click requires elementIndex or x+y coordinates");
      }
      if (params.noScreenshot !== false) args.push("--no-screenshot");
    } else if (act === "set-value") {
      if (typeof params.elementIndex !== "number") {
        throw createHubError("BAD_ARGS", "Orca computer set-value requires numeric elementIndex");
      }
      if (params.value === undefined || params.value === null) {
        throw createHubError("BAD_ARGS", "Orca computer set-value requires value");
      }
      args.push("--element-index", String(params.elementIndex), "--value-stdin");
      if (params.noScreenshot !== false) args.push("--no-screenshot");
      stdinText = String(params.value);
    } else if (act === "type-text") {
      if (params.text === undefined || params.text === null || String(params.text).length === 0) {
        throw createHubError("BAD_ARGS", "Orca computer type-text requires non-empty text");
      }
      args.push("--text-stdin");
      if (typeof params.elementIndex === "number") {
        args.push("--element-index", String(params.elementIndex));
      }
      if (params.noScreenshot !== false) args.push("--no-screenshot");
      stdinText = String(params.text);
    } else if (act === "press-key") {
      const key = String(params.key || "").trim();
      if (!key) throw createHubError("BAD_ARGS", "Orca computer press-key requires key");
      args.push("--key", key);
      if (params.noScreenshot !== false) args.push("--no-screenshot");
    } else if (act === "scroll") {
      const direction = String(params.direction || "").trim();
      if (!["up", "down", "left", "right"].includes(direction)) {
        throw createHubError("BAD_ARGS", "Orca computer scroll requires direction (up|down|left|right)");
      }
      if (typeof params.elementIndex === "number") {
        args.push("--element-index", String(params.elementIndex));
      } else if (typeof params.x === "number" && typeof params.y === "number") {
        args.push("--x", String(params.x), "--y", String(params.y));
      } else {
        throw createHubError("BAD_ARGS", "Orca computer scroll requires elementIndex or x+y");
      }
      args.push("--direction", direction);
      if (typeof params.pages === "number") args.push("--pages", String(params.pages));
      if (params.noScreenshot !== false) args.push("--no-screenshot");
    }

    return runOrca(args, { stdinText, envSelector: params?.environment || environment });
  }

  /**
   * Explicit opt-in wrapper for allowlisted `orca emulator` subcommands.
   * Strictly requires explicit device ID on mutating actions and NEVER exposes `emulator exec`.
   */
  async function emulatorAction(action, params = {}) {
    const act = String(action || "").trim();
    if (act === "exec" || !EMULATOR_ALLOWED_ACTIONS.includes(act)) {
      throw createHubError(
        "CAPABILITY_UNSUPPORTED",
        `Disallowed Orca emulator action "${act}" (raw emulator exec is strictly forbidden)`,
        { details: { allowed: EMULATOR_ALLOWED_ACTIONS } },
      );
    }
    if (!enableEmulator && params?.optIn !== true) {
      throw createHubError(
        "CONFIRMATION_REQUIRED",
        "Orca emulator actions require explicit opt-in (enableEmulator or optIn: true).",
      );
    }

    const device = String(params?.device || "").trim();
    if (EMULATOR_DEVICE_REQUIRED_ACTIONS.has(act) && !device) {
      throw createHubError("BAD_ARGS", `Orca emulator ${act} requires an explicit device ID`);
    }

    const args = ["emulator", act];
    if (act === "attach") {
      args.push(device);
    } else if (act === "tap") {
      if (typeof params.x !== "number" || typeof params.y !== "number") {
        throw createHubError("BAD_ARGS", "Orca emulator tap requires numeric x and y (0..1)");
      }
      args.push(String(params.x), String(params.y), "--device", device);
    } else if (act === "type") {
      const text = String(params.text ?? "");
      if (!text) throw createHubError("BAD_ARGS", "Orca emulator type requires non-empty text");
      args.push(text, "--device", device);
    } else if (act === "button") {
      const name = String(params.name || "").trim();
      if (!name) throw createHubError("BAD_ARGS", "Orca emulator button requires button name");
      args.push(name, "--device", device);
    } else if (act === "rotate") {
      const orientation = String(params.orientation || "").trim();
      if (!orientation) throw createHubError("BAD_ARGS", "Orca emulator rotate requires orientation");
      args.push(orientation, "--device", device);
    } else if (act === "kill") {
      args.push("--device", device);
    }

    if (params.worktree) args.push("--worktree", String(params.worktree));
    return runOrca(args, { envSelector: params?.environment || environment });
  }

  function close() {
    // Local CLI reap only. Never calls cancel(), worker-stop, or terminal close.
    for (const child of [...activeChildren]) {
      terminateLocalChild(child);
    }
    activeChildren.clear();
  }

  return {
    id: ORCA_ID,
    title: "Orca",
    kind: "hybrid",
    transport: "cli",
    capabilities,
    probe,
    findReference,
    discover,
    dispatch,
    status,
    send,
    checkMail,
    cancel,
    focus,
    computerAction,
    emulatorAction,
    close,
  };
}
