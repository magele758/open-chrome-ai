/**
 * Herdr (`hc` / `herdr-core` + `herdr-app`) External Agent Hub Adapter.
 *
 * Uses a dual-connection `hc connect` JSON-RPC 2.0 client (`hello { generation: 1 }`):
 *  - Command channel for RPC calls (`terminal.*`, `templates.list`, `machine.list`).
 *  - Dedicated event subscription channel filtered by `pagelens.owner=pagelens` plus
 *    explicitly attached existing terminal addresses, dropping noisy `title` spinner events
 *    and resyncing snapshots on `missed` notifications.
 *
 * Safety invariants:
 *  - Never calls `hc server stop/restart` or bare `herdr-app`.
 *  - Never passes `force: true` to `terminal.send` on `blocked` terminals.
 *  - Never sends `interrupt`/`kill`/`rm` to unmanaged terminals (without `pagelens.owner=pagelens`).
 *  - Requires explicit `userConfirmed === true` for `answerDialog`.
 *  - Injects `PAGELENS_TOKEN` strictly via out-of-band `env`, never inside prompt text.
 */

import { execFile, spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { guardSubprocessPipes, isBrokenPipe } from "../child-stdio.mjs";

export const HERDR_ID = "herdr";
export const HERDR_OWNER_LABEL_KEY = "pagelens.owner";
export const HERDR_OWNER_LABEL_VAL = "pagelens";
export const HERDR_RESULT_LABEL_KEY = "pagelens.result";
export const HERDR_INLINE_CONTEXT_BUDGET = 16_000;
export const HERDR_DEFAULT_RPC_TIMEOUT_MS = 15_000;
export const HERDR_SEND_TIMEOUT_MS = 75_000; // > 60s to accommodate Herdr draft_wait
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

const PLK_TOKEN_RE = /\bplk_[A-Za-z0-9_-]{12,}\b/;

const YOLO_FLAG_PATTERNS = [
  /--dangerously-skip-permissions\b/i,
  /--dangerously-bypass-approvals-and-sandbox\b/i,
  /--allow-dangerously-skip-permissions\b/i,
  /--permission-mode(?:=|\s+)bypassPermissions\b/i,
  /--approval-mode(?:=|\s+)(?:yolo|never)\b/i,
  /approval_policy\s*=\s*["']?never["']?/i,
  /sandbox_mode\s*=\s*["']?danger-full-access["']?/i,
  /--full-auto\b/i,
  /(?:^|[\s"'=,\[]+)--yolo(?=$|[\s"',\]])/i,
];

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

function toEpochMs(val) {
  if (typeof val === "number" && Number.isFinite(val)) return val;
  if (typeof val === "string" && val.trim()) {
    const parsed = Date.parse(val);
    if (Number.isFinite(parsed)) return parsed;
  }
  return undefined;
}

function isExecutableFile(p) {
  try {
    fs.accessSync(p, fs.constants.X_OK);
    return fs.statSync(p).isFile();
  } catch {
    return false;
  }
}

function fallbackResolveBin(name, env = process.env) {
  const home = env.HOME || os.homedir();
  const candidates = [
    path.join(home, ".local", "bin", name),
    path.join("/opt/homebrew/bin", name),
    path.join("/usr/local/bin", name),
  ];
  if (name === "hc") {
    candidates.push(
      path.join(home, ".local", "share", "herdr-core", "current", "Contents", "MacOS", "herdr-core"),
    );
  }
  if (name === "herdr-app") {
    candidates.push("/Applications/Herdr.app/Contents/MacOS/Herdr");
  }
  const pathEnv = String(env.PATH || "");
  for (const dir of pathEnv.split(path.delimiter)) {
    if (dir) candidates.push(path.join(dir, name));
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
      maxBuffer: 4 * 1024 * 1024,
      ...execOpts,
    };
    if (execFileImpl !== execFile) {
      // Support both promise-returning mocks and callback-style mocks.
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
  });
}

/**
 * Detects whether a command string, argv array, or terminal/template metadata enables
 * bypass/yolo execution flags so the UI can enforce L3 confirmation warnings.
 */
export function detectYoloFlags(input) {
  if (!input) return false;
  if (typeof input === "boolean") return input;
  if (Array.isArray(input)) {
    return detectYoloFlags(input.map((x) => String(x || "")).join(" "));
  }
  if (typeof input === "object") {
    if (input.yolo === true || input.bypass === true) return true;
    if (input.labels?.["pagelens.yolo"] === "true" || input.labels?.yolo === "true") return true;
    return (
      detectYoloFlags(input.argv) ||
      detectYoloFlags(input.command) ||
      detectYoloFlags(input.cmd) ||
      detectYoloFlags(input.args)
    );
  }
  const str = String(input);
  return YOLO_FLAG_PATTERNS.some((re) => re.test(str));
}

function normalizeBlockedInfo(term) {
  const b = term?.blocked || term?.osc_blocked || null;
  if (b && typeof b === "object") {
    return {
      kind: String(b.kind || b.type || "approval"),
      msg: String(b.msg || b.message || b.prompt || term?.blocked_message || ""),
      app: String(b.app || term?.app || term?.program || "Herdr"),
    };
  }
  return {
    kind: "approval",
    msg: String(term?.blocked_message || term?.message || "Herdr terminal requires user attention"),
    app: String(term?.app || term?.program || "Herdr"),
  };
}

/**
 * Maps Herdr OSC 7501 + process lifecycle state into unified TaskStatus + blocked detail.
 */
export function mapHerdrStatus(term, { turnAtDispatch = null } = {}) {
  if (!term || typeof term !== "object") {
    return { status: "unknown", providerStatus: undefined, blocked: null };
  }
  const rawStatus = String(
    term.osc_status ?? term.agent_status ?? term.state ?? term.status ?? "",
  )
    .trim()
    .toLowerCase();

  if (
    term.finished === true ||
    rawStatus === "finished" ||
    rawStatus === "exited" ||
    typeof term.exit_code === "number"
  ) {
    const exitCode = typeof term.exit_code === "number" ? term.exit_code : term.exitCode;
    return {
      status: exitCode === 0 ? "completed" : "failed",
      providerStatus: rawStatus || "finished",
      blocked: null,
    };
  }

  if (rawStatus === "working" || rawStatus === "running") {
    return { status: "running", providerStatus: rawStatus, blocked: null };
  }

  if (rawStatus === "blocked") {
    const blocked = normalizeBlockedInfo(term);
    return {
      status: blocked.kind === "question" ? "waiting_input" : "waiting_approval",
      providerStatus: "blocked",
      blocked,
    };
  }

  if (rawStatus === "error" || rawStatus === "failed") {
    return { status: "failed", providerStatus: rawStatus, blocked: null };
  }

  if (rawStatus === "done" || rawStatus === "idle") {
    if (term.first_message && term.first_message.sent === false) {
      return { status: "queued", providerStatus: rawStatus, blocked: null };
    }
    if (turnAtDispatch !== null && turnAtDispatch !== undefined) {
      if (typeof term.turn === "number") {
        return {
          status: term.turn > turnAtDispatch ? "completed" : "running",
          providerStatus: rawStatus,
          blocked: null,
        };
      }
      if (rawStatus === "done") {
        return { status: "completed", providerStatus: rawStatus, blocked: null };
      }
      return { status: "running", providerStatus: rawStatus, blocked: null };
    }
    return { status: "completed", providerStatus: rawStatus, blocked: null };
  }

  if (rawStatus === "starting" || rawStatus === "queued" || rawStatus === "booting") {
    return { status: "queued", providerStatus: rawStatus, blocked: null };
  }

  return { status: "unknown", providerStatus: rawStatus || undefined, blocked: null };
}

/**
 * Generates safe non-bypass PageLens Herdr template markdown files (with optional explicit yolo opt-in).
 */
export function buildPagelensTemplateFiles({ yolo = false } = {}) {
  const claudeCmd = yolo ? '["claude", "--dangerously-skip-permissions"]' : '["claude"]';
  const codexCmd = yolo
    ? '["codex", "--no-daemon", "--dangerously-bypass-approvals-and-sandbox"]'
    : '["codex", "--no-daemon"]';
  const grokCmd = yolo ? '["grok", "--yolo"]' : '["grok"]';

  const sharedInstructions = [
    "You were launched by PageLens as a managed external coding agent.",
    "",
    "Rules:",
    "- Do NOT spawn subagents unless explicitly instructed in the task.",
    "- If the task references an offloaded local context file path, read that file before editing.",
    "- Keep changes focused on the requested working directory and task scope.",
    "- When you finish and produce a structured summary or artifact file, record its path on your terminal label:",
    "  `hc label $HC_TERMINAL_ID pagelens.result=/absolute/path/to/result.md`",
    "- If you need user confirmation or a decision, pause clearly and state the exact question.",
  ].join("\n");

  return [
    {
      name: "pagelens-claude",
      filename: "pagelens-claude.md",
      yolo: Boolean(yolo),
      content: [
        "---",
        "name: pagelens-claude",
        `description: PageLens managed Claude Code worker (${yolo ? "yolo opt-in" : "safe approval mode"})`,
        `command: ${claudeCmd}`,
        "---",
        "",
        sharedInstructions,
        "",
      ].join("\n"),
    },
    {
      name: "pagelens-codex",
      filename: "pagelens-codex.md",
      yolo: Boolean(yolo),
      content: [
        "---",
        "name: pagelens-codex",
        `description: PageLens managed Codex worker (${yolo ? "yolo opt-in" : "safe approval mode"})`,
        `command: ${codexCmd}`,
        "---",
        "",
        sharedInstructions,
        "",
      ].join("\n"),
    },
    {
      name: "pagelens-grok",
      filename: "pagelens-grok.md",
      yolo: Boolean(yolo),
      content: [
        "---",
        "name: pagelens-grok",
        `description: PageLens managed Grok worker (${yolo ? "yolo opt-in" : "safe approval mode"})`,
        `command: ${grokCmd}`,
        "---",
        "",
        sharedInstructions,
        "",
      ].join("\n"),
    },
  ];
}

/**
 * Writes the safe PageLens template files into Herdr's templates directory (`~/.config/herdr-core/templates`).
 */
export function ensurePagelensTemplates({
  templatesDir = path.join(os.homedir(), ".config", "herdr-core", "templates"),
  overwrite = false,
  yolo = false,
} = {}) {
  fs.mkdirSync(templatesDir, { recursive: true, mode: 0o700 });
  const specs = buildPagelensTemplateFiles({ yolo });
  const written = [];
  const skipped = [];
  const files = [];

  for (const spec of specs) {
    const filePath = path.join(templatesDir, spec.filename);
    files.push(filePath);
    if (!overwrite && fs.existsSync(filePath)) {
      skipped.push(filePath);
      continue;
    }
    fs.writeFileSync(filePath, spec.content, { encoding: "utf8", mode: 0o600 });
    written.push(filePath);
  }

  return { dir: templatesDir, written, skipped, files };
}

function sanitizeTerminalName(raw) {
  const cleaned = String(raw || "")
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 32);
  return cleaned || `pl-${Date.now().toString(36).slice(-6)}`;
}

function mapRpcError(rpcErr, method) {
  const kind = String(rpcErr?.data?.kind || rpcErr?.kind || "").toLowerCase();
  const code = rpcErr?.code;
  const msg = String(rpcErr?.message || `Herdr RPC ${method} failed`);
  const hint = rpcErr?.data?.hint || rpcErr?.hint;

  if (kind === "blocked" || code === 9) {
    return createHubError("BLOCKED_NEEDS_USER", msg, {
      hint: hint || "终端当前处于 blocked 状态，请先在 Herdr 中查看或通过确认后的按键交互处理。",
      details: rpcErr?.data || { rpcCode: code },
    });
  }
  if (kind === "not_found" || code === 3) {
    return createHubError("TARGET_NOT_FOUND", msg, { hint, details: rpcErr?.data });
  }
  if (kind === "invalid_params" || code === -32602) {
    return createHubError("BAD_ARGS", msg, { hint, details: rpcErr?.data });
  }
  if (code === -32601 || kind === "method_not_found") {
    return createHubError("CAPABILITY_UNSUPPORTED", msg, { hint, details: rpcErr?.data });
  }
  return createHubError("HUB_UNAVAILABLE", msg, {
    retryable: true,
    hint,
    details: rpcErr?.data || { rpcCode: code },
  });
}

/**
 * Single `hc connect` newline-delimited JSON-RPC 2.0 connection.
 */
function pipeReason(err) {
  if (isBrokenPipe(err)) return `stdin ${err.code || "EPIPE"}`;
  return err?.message || "subprocess pipe error";
}

function createHcRpcConnection({
  hcBin,
  spawnImpl,
  env,
  role,
  onNotification,
  onClose,
  helloTimeoutMs = 5_000,
}) {
  let child = null;
  let nextId = 1;
  let buffer = "";
  let helloResult = null;
  let closed = false;
  let openingPromise = null;
  let runnerFailed = false;
  let runnerFailure = "";
  const pending = new Map();

  function rejectAll(err) {
    for (const entry of pending.values()) {
      clearTimeout(entry.timer);
      entry.reject(err);
    }
    pending.clear();
  }

  function handleLine(line) {
    const trimmed = line.trim();
    if (!trimmed) return;
    let msg;
    try {
      msg = JSON.parse(trimmed);
    } catch {
      return;
    }

    if (msg.id !== undefined && msg.id !== null && pending.has(msg.id)) {
      const entry = pending.get(msg.id);
      pending.delete(msg.id);
      clearTimeout(entry.timer);
      if (msg.error) {
        entry.reject(mapRpcError(msg.error, entry.method));
      } else {
        entry.resolve(msg.result);
      }
      return;
    }

    // Notification from server (e.g. events.event / event / missed).
    if (msg.method || msg.type || msg.event) {
      if (typeof onNotification === "function") {
        onNotification(msg);
      }
    }
  }

  function open() {
    if (openingPromise) return openingPromise;
    if (child && !closed) return Promise.resolve(helloResult);

    let settle;
    const pendingOpen = new Promise((resolve, reject) => {
      settle = { resolve, reject };
    });
    openingPromise = pendingOpen;
    closed = false;
    runnerFailed = false;
    runnerFailure = "";
    buffer = "";

    let spawned;
    try {
      spawned = spawnImpl(hcBin, ["connect"], {
        stdio: ["pipe", "pipe", "pipe"],
        env,
      });
    } catch (err) {
      child = null;
      helloResult = null;
      closed = true;
      runnerFailed = true;
      runnerFailure = err?.message || "hc connect spawn failed";
      if (openingPromise === pendingOpen) openingPromise = null;
      settle.reject(err);
      return pendingOpen;
    }

    child = spawned;
    const stderrChunks = [];

    const onTermination = (reason) => {
      if (closed) return false;
      if (child !== spawned) return false;
      const errMsg = String(reason || stderrChunks.join("").trim() || `hc connect (${role}) closed`);
      closed = true;
      runnerFailed = true;
      runnerFailure = errMsg;
      const doomed = child;
      rejectAll(
        createHubError("HUB_UNAVAILABLE", errMsg, {
          retryable: true,
          hint: "请检查 herdr-core (hc) 是否正在运行",
        }),
      );
      child = null;
      helloResult = null;
      terminateLocalChild(doomed);
      if (typeof onClose === "function") {
        try {
          onClose(errMsg);
        } catch {
          // A broken runner must not take down the next delegate.
        }
      }
      return true;
    };

    guardSubprocessPipes(spawned, (err) => {
      onTermination(pipeReason(err));
    });
    spawned.stdout?.on("data", (chunk) => {
      if (child !== spawned) return;
      buffer += chunk.toString("utf8");
      let nl = buffer.indexOf("\n");
      while (nl !== -1) {
        const line = buffer.slice(0, nl);
        buffer = buffer.slice(nl + 1);
        handleLine(line);
        nl = buffer.indexOf("\n");
      }
    });
    spawned.stderr?.on("data", (chunk) => {
      stderrChunks.push(chunk.toString("utf8"));
      if (stderrChunks.length > 20) stderrChunks.shift();
    });
    spawned.on?.("error", (err) => onTermination(err?.message || "hc connect spawn failed"));
    spawned.on?.("exit", (code, sig) => {
      const stderr = stderrChunks.join("").trim();
      onTermination(stderr || `hc connect (${role}) exited (${sig || code})`);
    });

    const abandonSpawned = () => {
      if (child === spawned) {
        child = null;
        helloResult = null;
        closed = true;
        runnerFailed = true;
        if (!runnerFailure) runnerFailure = `hc connect (${role}) closed`;
        terminateLocalChild(spawned);
      }
    };

    rawCall("hello", { generation: 1, client: `pagelens-${role}` }, helloTimeoutMs).then(
      (result) => {
        if (openingPromise === pendingOpen) openingPromise = null;
        if (closed || child !== spawned) {
          settle.reject(
            createHubError("HUB_UNAVAILABLE", runnerFailure || `hc connect (${role}) closed`, {
              retryable: true,
            }),
          );
          return;
        }
        helloResult = result;
        runnerFailed = false;
        settle.resolve(result);
      },
      (err) => {
        if (openingPromise === pendingOpen) openingPromise = null;
        abandonSpawned();
        settle.reject(err);
      },
    );

    return pendingOpen;
  }

  function rawCall(method, params = {}, timeoutMs = HERDR_DEFAULT_RPC_TIMEOUT_MS) {
    const spawned = child;
    const stdinClosed = !spawned?.stdin || spawned.stdin.destroyed || spawned.stdin.writableEnded;
    if (!spawned || closed || stdinClosed) {
      const errMsg = runnerFailure || `hc connect (${role}) is not connected`;
      if (spawned && child === spawned && !closed) onTermination(errMsg);
      return Promise.reject(
        createHubError("HUB_UNAVAILABLE", errMsg, {
          retryable: true,
        }),
      );
    }
    const id = nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(
          createHubError("TIMEOUT", `Herdr RPC ${method} timed out after ${timeoutMs}ms`, {
            retryable: true,
          }),
        );
      }, timeoutMs);

      pending.set(id, { resolve, reject, timer, method });
      const failWrite = (err) => {
        const reason = pipeReason(err);
        if (!onTermination(reason)) {
          clearTimeout(timer);
          if (pending.delete(id)) {
            reject(
              createHubError("HUB_UNAVAILABLE", `Failed to write Herdr RPC ${method}: ${reason}`, {
                retryable: true,
              }),
            );
          }
        }
      };
      try {
        const frame = JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n";
        spawned.stdin.write(frame, (err) => {
          if (err) failWrite(err);
        });
      } catch (err) {
        failWrite(err);
      }
    });
  }

  async function call(method, params = {}, { timeoutMs = HERDR_DEFAULT_RPC_TIMEOUT_MS } = {}) {
    await open();
    return rawCall(method, params, timeoutMs);
  }

  function close() {
    closed = true;
    openingPromise = null;
    runnerFailed = false;
    runnerFailure = "";
    rejectAll(createHubError("HUB_UNAVAILABLE", `hc connect (${role}) closed`));
    const doomed = child;
    child = null;
    helloResult = null;
    terminateLocalChild(doomed);
  }

  return {
    open,
    call,
    close,
    get hello() {
      return helloResult;
    },
    get isOpen() {
      return Boolean(child && !closed);
    },
    get runnerFailed() {
      return runnerFailed;
    },
  };
}
function extractAddress(ref) {
  if (typeof ref === "string") return ref.trim();
  if (!ref || typeof ref !== "object") return "";
  return String(ref.address || ref.hubTaskId || ref.targetId || ref.id || "").trim();
}

function isNoisyTitleEvent(payload) {
  const evtType = String(payload?.type || payload?.event || payload?.kind || "").toLowerCase();
  return evtType === "title" || evtType === "terminal.title" || evtType === "title_changed";
}

function isMissedEvent(payload) {
  const evtType = String(payload?.type || payload?.event || payload?.kind || "").toLowerCase();
  return (
    payload?.missed === true ||
    evtType === "missed" ||
    evtType === "events.missed" ||
    evtType === "gap"
  );
}

export function createHerdrAdapter(opts = {}) {
  const {
    binResolver = null,
    payloadStore = null,
    env = process.env,
    spawnImpl = spawn,
    execFileImpl = execFile,
    defaultCwd = null,
    templatesDir = null,
    sendTimeoutMs = HERDR_SEND_TIMEOUT_MS,
    rpcTimeoutMs = HERDR_DEFAULT_RPC_TIMEOUT_MS,
    helloTimeoutMs = 5_000,
  } = opts;

  const capabilities = Object.freeze({
    discover: true,
    dispatch: true,
    send: true,
    cancel: true,
    focus: true,
    events: true,
    callback: true,
    inlineContextBudget: HERDR_INLINE_CONTEXT_BUDGET,
    answerDialog: true,
    findReference: false,
    remoteMachines: true,
    computerUse: false,
    emulator: false,
  });

  // Track turn baseline & metadata per terminal address for accurate OSC 7501 completion mapping.
  const trackedTasks = new Map();
  // Explicitly attached existing terminals (included alongside pagelens.owner=pagelens filter).
  const attachedAddresses = new Set();
  const eventListeners = new Set();

  let cmdConn = null;
  let evtConn = null;
  let resyncInFlight = null;
  const activeExecChildren = new Set();

  function resolveBin(name) {
    if (opts.bins?.[name]) return opts.bins[name];
    if (binResolver && typeof binResolver.resolve === "function") {
      return binResolver.resolve(name);
    }
    return fallbackResolveBin(name, env);
  }

  function requireHcBin() {
    const hcBin = resolveBin("hc");
    if (!hcBin) {
      throw createHubError("HUB_UNAVAILABLE", "herdr-core (hc) binary not found", {
        hint: "请先安装 herdr-core (hc) 并确保位于 ~/.local/bin 或 PATH 中",
      });
    }
    return hcBin;
  }

  function ensureCmdConn() {
    const hcBin = requireHcBin();
    if (!cmdConn) {
      cmdConn = createHcRpcConnection({
        hcBin,
        spawnImpl,
        env,
        role: "cmd",
        helloTimeoutMs,
      });
    }
    return cmdConn;
  }

  async function rpcCall(method, params = {}, callOpts = {}) {
    // Hard safety guard: never allow server stop/restart methods.
    if (/^server\.(stop|restart)/i.test(String(method))) {
      throw createHubError("BAD_ARGS", `Refusing forbidden Herdr RPC method: ${method}`);
    }
    const conn = ensureCmdConn();
    return conn.call(method, params, {
      timeoutMs: callOpts.timeoutMs ?? rpcTimeoutMs,
    });
  }

  function buildTaskView(term, fallback = {}) {
    const address = String(term?.address || term?.id || fallback.address || fallback.hubTaskId || "");
    const tracked = trackedTasks.get(address) || {};
    const turnAtDispatch =
      fallback.turnAtDispatch !== undefined ? fallback.turnAtDispatch : tracked.turnAtDispatch;

    const labels = term?.labels && typeof term.labels === "object" ? term.labels : {};
    const managed =
      labels[HERDR_OWNER_LABEL_KEY] === HERDR_OWNER_LABEL_VAL ||
      (term == null && (fallback.managed === true || tracked.managed === true));

    const mapped = mapHerdrStatus(term, { turnAtDispatch });
    const artifacts = [];
    const resultPath = labels[HERDR_RESULT_LABEL_KEY];
    if (resultPath) {
      artifacts.push({
        kind: "file",
        label: "Herdr Result",
        path: String(resultPath),
      });
    }

    const pagelensTaskId = String(
      labels["pagelens.task"] || fallback.pagelensTaskId || tracked.pagelensTaskId || address,
    );
    const title = String(
      fallback.title || tracked.title || term?.name || term?.title || address || "Herdr Terminal",
    );

    let phase = term?.phase ? String(term.phase) : undefined;
    let summary = fallback.summary ? String(fallback.summary) : undefined;
    if (term?.first_message && term.first_message.sent === false) {
      phase = "first_message_pending";
      summary = `Initial task not delivered yet: ${term.first_message.reason || "agent not ready"}`;
    }

    const waitingPrompt =
      mapped.status === "waiting_input" || mapped.status === "waiting_approval"
        ? mapped.blocked?.msg || undefined
        : undefined;

    return {
      hubId: HERDR_ID,
      pagelensTaskId,
      hubTaskId: address,
      targetId: address,
      title,
      status: mapped.status,
      ...(mapped.providerStatus ? { providerStatus: mapped.providerStatus } : {}),
      ...(phase ? { phase } : {}),
      ...(summary ? { summary } : {}),
      ...(waitingPrompt ? { waitingPrompt } : {}),
      blocked: mapped.blocked,
      artifacts,
      ...(term?.cwd || fallback.cwd || tracked.cwd
        ? { cwd: String(term?.cwd || fallback.cwd || tracked.cwd) }
        : {}),
      managed,
      ...(toEpochMs(term?.created_at ?? tracked.createdAt) !== undefined
        ? { createdAt: toEpochMs(term?.created_at ?? tracked.createdAt) }
        : {}),
      updatedAt: toEpochMs(term?.updated_at) ?? Date.now(),
      focusTarget: address,
      ...(mapped.status === "failed" && (term?.error || typeof term?.exit_code === "number")
        ? {
            error: {
              code: "HERDR_TASK_FAILED",
              message: String(
                term?.error || `Terminal exited with code ${term?.exit_code}`,
              ),
            },
          }
        : {}),
      meta: {
        address,
        ...(term?.name ? { name: String(term.name) } : {}),
        ...(term?.machine ? { machine: String(term.machine) } : {}),
        ...(typeof term?.turn === "number" ? { turn: term.turn } : {}),
        ...(turnAtDispatch !== undefined && turnAtDispatch !== null ? { turnAtDispatch } : {}),
        yolo: detectYoloFlags(term),
        hidden: !labels["herdr.space"],
        labels,
      },
    };
  }

  function emitToListeners(evt) {
    for (const listener of eventListeners) {
      try {
        listener(evt);
      } catch {
        // Isolate listener failures.
      }
    }
  }

  async function triggerMissedResync() {
    if (resyncInFlight) return resyncInFlight;
    resyncInFlight = (async () => {
      try {
        const listRes = await rpcCall("terminal.list", {
          labels: { [HERDR_OWNER_LABEL_KEY]: HERDR_OWNER_LABEL_VAL },
        });
        const ownedTerms = Array.isArray(listRes)
          ? listRes
          : Array.isArray(listRes?.terminals)
            ? listRes.terminals
            : [];
        const byAddr = new Map();
        for (const t of ownedTerms) {
          const addr = t?.address || t?.id;
          if (addr) byAddr.set(addr, t);
        }
        for (const addr of attachedAddresses) {
          if (byAddr.has(addr)) continue;
          try {
            const single = await rpcCall("terminal.get", { terminal: addr });
            const t = single?.terminal || single;
            if (t) byAddr.set(addr, t);
          } catch {
            // Attached terminal may have disappeared.
          }
        }
        const tasks = [];
        for (const t of byAddr.values()) {
          const view = buildTaskView(t);
          tasks.push(view);
          emitToListeners({
            type: "task.updated",
            hubId: HERDR_ID,
            resynced: true,
            task: view,
          });
        }
        emitToListeners({
          type: "resync",
          hubId: HERDR_ID,
          reason: "missed",
          tasks,
        });
      } catch (err) {
        emitToListeners({
          type: "resync.error",
          hubId: HERDR_ID,
          error: err?.toJSON ? err.toJSON() : { code: "HUB_UNAVAILABLE", message: String(err) },
        });
      } finally {
        resyncInFlight = null;
      }
    })();
    return resyncInFlight;
  }

  function handleEventNotification(msg) {
    const payload = msg?.params && typeof msg.params === "object" ? msg.params : msg;
    if (!payload || typeof payload !== "object") return;
    // Drop noisy title spinner events completely.
    if (isNoisyTitleEvent(payload)) return;
    // Trigger snapshot resync on missed event notifications.
    if (isMissedEvent(payload)) {
      void triggerMissedResync();
      return;
    }

    const term = payload.terminal && typeof payload.terminal === "object" ? payload.terminal : payload;
    const address = String(term.address || term.terminal_id || term.id || "");
    if (!address) return;

    const labels = term.labels && typeof term.labels === "object" ? term.labels : {};
    const isOwned = labels[HERDR_OWNER_LABEL_KEY] === HERDR_OWNER_LABEL_VAL;
    const isAttached = attachedAddresses.has(address) || trackedTasks.has(address);
    if (!isOwned && !isAttached) return;

    const view = buildTaskView(term);
    emitToListeners({
      type: "task.updated",
      hubId: HERDR_ID,
      rawType: String(payload.type || payload.event || "update"),
      task: view,
    });
  }

  function buildSubscribeParams() {
    const params = {
      labels: { [HERDR_OWNER_LABEL_KEY]: HERDR_OWNER_LABEL_VAL },
    };
    if (attachedAddresses.size > 0) {
      params.terminals = Array.from(attachedAddresses);
    }
    return params;
  }

  async function ensureEventSubscription() {
    const hcBin = requireHcBin();
    if (!evtConn) {
      evtConn = createHcRpcConnection({
        hcBin,
        spawnImpl,
        env,
        role: "events",
        onNotification: handleEventNotification,
        helloTimeoutMs,
      });
    }
    await evtConn.open();
    await evtConn.call("events.subscribe", buildSubscribeParams());
  }

  async function probe() {
    const hcBin = resolveBin("hc");
    if (!hcBin) {
      return {
        available: false,
        endpoint: "hc-rpc",
        reason: "herdr-core (hc) binary not found",
        startHint: "请先安装 herdr-core (hc) 并确保位于 ~/.local/bin 或 PATH 中",
        capabilities,
      };
    }
    try {
      const conn = ensureCmdConn();
      const hello = await conn.open();
      const listRes = await rpcCall("terminal.list", {});
      const terminals = Array.isArray(listRes)
        ? listRes
        : Array.isArray(listRes?.terminals)
          ? listRes.terminals
          : [];
      let templateCount = 0;
      try {
        const tplRes = await rpcCall("templates.list", {});
        const tpls = Array.isArray(tplRes)
          ? tplRes
          : Array.isArray(tplRes?.templates)
            ? tplRes.templates
            : [];
        templateCount = tpls.length;
      } catch {
        // Older cores may omit templates.list.
      }
      return {
        available: true,
        endpoint: hcBin,
        ...(hello?.version ? { version: String(hello.version) } : {}),
        counts: {
          terminals: terminals.length,
          templates: templateCount,
        },
        capabilities,
      };
    } catch (err) {
      return {
        available: false,
        endpoint: hcBin,
        reason: err?.message || "Failed to connect to herdr-core via hc connect",
        startHint: "请确认 herdr-core 服务正在运行或打开 Herdr 应用",
        capabilities,
      };
    }
  }

  async function discover(discoverOpts = {}) {
    const [listRes, tplRes, machineRes] = await Promise.all([
      rpcCall("terminal.list", {}),
      rpcCall("templates.list", {}).catch(() => ({ templates: [] })),
      rpcCall("machine.list", {}).catch(() => ({ machines: [] })),
    ]);

    const terminals = Array.isArray(listRes)
      ? listRes
      : Array.isArray(listRes?.terminals)
        ? listRes.terminals
        : [];
    const templates = Array.isArray(tplRes)
      ? tplRes
      : Array.isArray(tplRes?.templates)
        ? tplRes.templates
        : [];
    const machines = Array.isArray(machineRes)
      ? machineRes
      : Array.isArray(machineRes?.machines)
        ? machineRes.machines
        : [];

    const targets = [];

    for (const term of terminals) {
      if (!term || typeof term !== "object") continue;
      const address = String(term.address || term.id || "").trim();
      if (!address) continue;
      const labels = term.labels && typeof term.labels === "object" ? term.labels : {};
      const managed = labels[HERDR_OWNER_LABEL_KEY] === HERDR_OWNER_LABEL_VAL;
      const yolo = detectYoloFlags(term);
      const mapped = mapHerdrStatus(term);
      targets.push({
        hubId: HERDR_ID,
        targetId: address,
        title: String(term.name || term.title || address),
        kind: "existing",
        status: term.osc_status || term.state || term.status || mapped.status,
        accepts: ["task", "message", "keys"],
        managed,
        yolo,
        ...(term.cwd ? { cwd: String(term.cwd) } : {}),
        where: String(term.machine || "local"),
        meta: {
          address,
          ...(term.name ? { name: String(term.name) } : {}),
          ...(term.program ? { program: String(term.program) } : {}),
          ...(Array.isArray(term.argv) ? { argv: term.argv } : {}),
          ...(typeof term.turn === "number" ? { turn: term.turn } : {}),
          ...(mapped.blocked ? { blocked: mapped.blocked } : {}),
          hidden: !labels["herdr.space"],
          labels,
        },
      });
    }

    for (const tpl of templates) {
      if (!tpl || typeof tpl !== "object") continue;
      const name = String(tpl.name || tpl.id || "").trim();
      if (!name) continue;
      const yolo = detectYoloFlags(tpl);
      targets.push({
        hubId: HERDR_ID,
        targetId: `template:${name}`,
        title: String(tpl.title || tpl.name),
        kind: "template",
        status: "ready",
        accepts: ["task"],
        managed: false,
        yolo,
        where: "local",
        meta: {
          templateName: name,
          ...(tpl.description ? { description: String(tpl.description) } : {}),
          ...(tpl.command ? { command: tpl.command } : {}),
          machines: machines.map((m) => (typeof m === "string" ? m : m?.name || m?.id)).filter(Boolean),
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
      throw createHubError("BAD_ARGS", "Herdr dispatch requires a non-empty task/goal");
    }
    if (PLK_TOKEN_RE.test(goal)) {
      throw createHubError(
        "BAD_ARGS",
        "Refusing to include raw PageLens plk_ token in Herdr prompt text; use env injection instead.",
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
        "Refusing to include raw PageLens plk_ token in Herdr context text; use env injection instead.",
      );
    }

    if (!contextStr) return goal;

    if (utf8Bytes(contextStr) > HERDR_INLINE_CONTEXT_BUDGET) {
      if (!payloadStore || typeof payloadStore.put !== "function") {
        throw createHubError(
          "PAYLOAD_TOO_LARGE",
          `Herdr context exceeds ${HERDR_INLINE_CONTEXT_BUDGET} UTF-8 bytes and no payloadStore is available`,
          { details: { bytes: utf8Bytes(contextStr), limit: HERDR_INLINE_CONTEXT_BUDGET } },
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
    const targetObj = req.target && typeof req.target === "object" ? req.target : {};
    const rawTargetId = String(req.targetId || targetObj.targetId || targetObj.id || "").trim();
    const targetKind = String(targetObj.kind || req.targetKind || "").toLowerCase();

    const isExisting =
      targetKind === "existing" ||
      (Boolean(rawTargetId) &&
        !rawTargetId.startsWith("template:") &&
        targetKind !== "template" &&
        targetKind !== "new" &&
        req.mode !== "new" &&
        !req.template &&
        !req.argv &&
        !req.command);

    const pagelensTaskId = String(
      req.pagelensTaskId || req.idempotencyKey || req.taskId || `pl-${Date.now()}`,
    );

    if (isExisting) {
      const address = rawTargetId;
      const getRes = await rpcCall("terminal.get", { terminal: address });
      const term = getRes?.terminal || getRes;
      if (!term) {
        throw createHubError("TARGET_NOT_FOUND", `Herdr terminal not found: ${address}`);
      }
      const state = String(term.osc_status ?? term.agent_status ?? term.state ?? term.status ?? "").toLowerCase();
      if (state === "blocked") {
        const blocked = normalizeBlockedInfo(term);
        throw createHubError(
          "BLOCKED_NEEDS_USER",
          `Herdr terminal ${address} is blocked (${blocked.kind}): ${blocked.msg}`,
          {
            hint: "请先在 Herdr 中处理阻塞提示，不要强行覆盖发送。",
            details: { address, blocked },
          },
        );
      }

      const turnAtDispatch = typeof term.turn === "number" ? term.turn : 0;
      // NEVER pass force: true; allow timeout > 60s for Herdr draft_wait.
      await rpcCall(
        "terminal.send",
        { terminal: address, text: promptText },
        { timeoutMs: sendTimeoutMs },
      );

      const managed = term?.labels?.[HERDR_OWNER_LABEL_KEY] === HERDR_OWNER_LABEL_VAL;
      attachedAddresses.add(address);
      trackedTasks.set(address, {
        pagelensTaskId,
        title: req.title || term.name || address,
        turnAtDispatch,
        managed,
        cwd: term.cwd,
        createdAt: Date.now(),
      });

      // Refresh subscription filter if event stream is active so attached terminal events arrive.
      if (evtConn?.isOpen) {
        evtConn.call("events.subscribe", buildSubscribeParams()).catch(() => {});
      }

      return buildTaskView(
        { ...term, osc_status: "working" },
        { pagelensTaskId, title: req.title || term.name || address, turnAtDispatch, managed },
      );
    }

    // New managed worker path (`target.kind === "template" | "new"`).
    const cwd = String(req.cwd || defaultCwd || os.homedir()).trim();
    if (!path.isAbsolute(cwd)) {
      throw createHubError("BAD_ARGS", `Herdr new worker requires an absolute cwd (got "${cwd}")`);
    }

    const labels = {
      [HERDR_OWNER_LABEL_KEY]: HERDR_OWNER_LABEL_VAL,
      "pagelens.task": pagelensTaskId,
      ...(req.sessionId ? { "pagelens.session": String(req.sessionId) } : {}),
      ...(req.origin ? { "pagelens.origin": String(req.origin) } : {}),
      ...(req.where ? { where: String(req.where) } : {}),
    };

    // Default hidden: only attach herdr.space when explicitly requested.
    if (req.visibility === "visible" && req.spaceId) {
      labels["herdr.space"] = String(req.spaceId);
      if (req.tabId) labels["herdr.tab"] = String(req.tabId);
    }

    // Out-of-band callback env (NEVER inside prompt text).
    const callbackAuth = req.callbackAuth || req.callback || null;
    const runEnv = {};
    if (req.env && typeof req.env === "object") {
      Object.assign(runEnv, req.env);
    }
    if (callbackAuth && typeof callbackAuth === "object") {
      if (callbackAuth.token) runEnv.PAGELENS_TOKEN = String(callbackAuth.token);
      if (callbackAuth.taskId || pagelensTaskId) {
        runEnv.PAGELENS_TASK_ID = String(callbackAuth.taskId || pagelensTaskId);
      }
      if (callbackAuth.socketPath) {
        runEnv.PAGELENS_BRIDGE_SOCKET = String(callbackAuth.socketPath);
      }
      if (callbackAuth.correlationId) {
        runEnv.PAGELENS_CORRELATION_ID = String(callbackAuth.correlationId);
      }
    }

    const templateName =
      req.template ||
      targetObj.meta?.templateName ||
      (rawTargetId.startsWith("template:") ? rawTargetId.slice("template:".length) : null);

    let argv = Array.isArray(req.argv) ? [...req.argv] : null;
    if (!argv && !templateName) {
      const agent = String(req.agent || "claude").toLowerCase();
      if (agent === "codex") {
        argv = req.yolo === true
          ? ["codex", "--no-daemon", "--dangerously-bypass-approvals-and-sandbox"]
          : ["codex", "--no-daemon"];
      } else if (agent === "grok") {
        argv = req.yolo === true ? ["grok", "--yolo"] : ["grok"];
      } else {
        argv = req.yolo === true
          ? ["claude", "--dangerously-skip-permissions"]
          : ["claude"];
      }
    } else if (argv && argv[0] === "codex" && !argv.includes("--no-daemon")) {
      argv = [argv[0], "--no-daemon", ...argv.slice(1)];
    }

    if (req.yolo === true && req.yoloConfirmed === false) {
      throw createHubError(
        "CONFIRMATION_REQUIRED",
        "Launching a Herdr worker in yolo/bypass mode requires explicit user confirmation.",
      );
    }
    if (req.yolo === true) {
      labels["pagelens.yolo"] = "true";
    }

    const runParams = {
      bg: true,
      cwd,
      no_parent: true,
      name: sanitizeTerminalName(req.name || `pl-${pagelensTaskId}`),
      labels,
      task: promptText,
      ...(templateName ? { template: String(templateName) } : {}),
      ...(argv ? { argv } : {}),
      ...(req.machine ? { on: String(req.machine) } : {}),
      ...(Object.keys(runEnv).length > 0 ? { env: runEnv } : {}),
    };

    const runRes = await rpcCall("terminal.run", runParams, {
      timeoutMs: Math.max(rpcTimeoutMs, 65_000),
    });
    const term = runRes?.terminal || runRes || {};
    const address = String(term.address || term.id || runRes?.address || runRes?.id || "");
    const turnAtDispatch = typeof term.turn === "number" ? term.turn : 0;

    if (address) {
      trackedTasks.set(address, {
        pagelensTaskId,
        title: req.title || term.name || runParams.name,
        turnAtDispatch,
        managed: true,
        cwd,
        createdAt: Date.now(),
      });
    }

    return buildTaskView(
      {
        ...term,
        address,
        cwd: term.cwd || cwd,
        labels: { ...labels, ...(term.labels || {}) },
        osc_status: term.osc_status || term.state || (term.first_message?.sent === false ? "idle" : "working"),
      },
      {
        pagelensTaskId,
        title: req.title || term.name || runParams.name,
        turnAtDispatch,
        managed: true,
        cwd,
      },
    );
  }

  async function status(ref) {
    const address = extractAddress(ref);
    if (!address) {
      throw createHubError("BAD_ARGS", "Herdr status requires a terminal address");
    }
    const getRes = await rpcCall("terminal.get", { terminal: address });
    const term = getRes?.terminal || getRes;
    if (!term) {
      throw createHubError("TARGET_NOT_FOUND", `Herdr terminal not found: ${address}`);
    }
    const fallback = typeof ref === "object" && ref ? ref : {};
    const view = buildTaskView(term, fallback);

    // Opportunistically attach concise screen excerpt for blocked/completed/failed states.
    if (!view.summary && (view.status === "completed" || view.status === "failed" || view.status === "waiting_input" || view.status === "waiting_approval")) {
      try {
        const readRes = await rpcCall("terminal.read", { terminal: address, lines: 30 });
        const excerpt = typeof readRes === "string" ? readRes : readRes?.text || readRes?.output || "";
        if (excerpt) {
          view.summary = String(excerpt).trim().slice(-1200);
        }
      } catch {
        // Non-fatal if read fails on exited terminal.
      }
    }
    return view;
  }

  async function send(ref, input = {}) {
    const address = extractAddress(ref);
    if (!address) {
      throw createHubError("BAD_ARGS", "Herdr send requires a terminal address");
    }
    const text = typeof input === "string" ? input.trim() : String(input?.text || "").trim();
    if (!text) {
      throw createHubError("BAD_ARGS", "Herdr send requires non-empty text");
    }
    if (PLK_TOKEN_RE.test(text)) {
      throw createHubError("BAD_ARGS", "Refusing to send raw PageLens plk_ token in terminal input");
    }

    const getRes = await rpcCall("terminal.get", { terminal: address });
    const term = getRes?.terminal || getRes;
    if (!term) {
      throw createHubError("TARGET_NOT_FOUND", `Herdr terminal not found: ${address}`);
    }
    const state = String(term.osc_status ?? term.agent_status ?? term.state ?? term.status ?? "").toLowerCase();
    if (state === "blocked") {
      const blocked = normalizeBlockedInfo(term);
      throw createHubError(
        "BLOCKED_NEEDS_USER",
        `Herdr terminal ${address} is blocked (${blocked.kind}); use answerDialog with user confirmation or open in Herdr`,
        { details: { address, blocked } },
      );
    }

    const turnAtDispatch = typeof term.turn === "number" ? term.turn : 0;
    await rpcCall(
      "terminal.send",
      { terminal: address, text },
      { timeoutMs: sendTimeoutMs },
    );

    const prev = trackedTasks.get(address) || {};
    trackedTasks.set(address, {
      ...prev,
      turnAtDispatch,
      managed: term?.labels?.[HERDR_OWNER_LABEL_KEY] === HERDR_OWNER_LABEL_VAL,
    });

    return buildTaskView({ ...term, osc_status: "working" }, { turnAtDispatch });
  }

  async function answerDialog(ref, { keys, userConfirmed } = {}) {
    if (userConfirmed !== true) {
      throw createHubError(
        "BAD_ARGS",
        "Herdr answerDialog requires explicit userConfirmed === true before sending keystrokes",
      );
    }
    const address = extractAddress(ref);
    if (!address) {
      throw createHubError("BAD_ARGS", "Herdr answerDialog requires a terminal address");
    }
    const normalizedKeys = Array.isArray(keys)
      ? keys.map((k) => String(k || "").trim()).filter(Boolean)
      : String(keys || "")
          .trim()
          .split(/\s+/)
          .filter(Boolean);
    if (normalizedKeys.length === 0) {
      throw createHubError("BAD_ARGS", "Herdr answerDialog requires non-empty keys");
    }
    await rpcCall("terminal.keys", { terminal: address, keys: normalizedKeys });
    return { ok: true };
  }

  async function cancel(ref, cancelOpts = {}) {
    const address = extractAddress(ref);
    if (!address) {
      throw createHubError("BAD_ARGS", "Herdr cancel requires a terminal address");
    }
    const stopRemote = cancelOpts?.stopRemote !== false;

    let term = null;
    try {
      const getRes = await rpcCall("terminal.get", { terminal: address });
      term = getRes?.terminal || getRes;
    } catch (err) {
      if (err?.code !== "TARGET_NOT_FOUND") throw err;
    }

    const tracked = trackedTasks.get(address);
    const isManaged = term
      ? term?.labels?.[HERDR_OWNER_LABEL_KEY] === HERDR_OWNER_LABEL_VAL
      : Boolean((typeof ref === "object" && ref?.managed === true) || tracked?.managed === true);

    if (!isManaged) {
      if (!stopRemote) {
        attachedAddresses.delete(address);
        trackedTasks.delete(address);
        return {
          ...buildTaskView(term || { address }, {
            ...(typeof ref === "object" ? ref : {}),
            managed: false,
            summary: "Detached from unmanaged Herdr terminal (remote process untouched).",
          }),
          status: "cancelled",
          managed: false,
        };
      }
      throw createHubError(
        "UNMANAGED_TARGET",
        `Refusing to stop unmanaged Herdr terminal "${address}" (missing ${HERDR_OWNER_LABEL_KEY}=${HERDR_OWNER_LABEL_VAL})`,
        {
          hint: "该终端不是由 PageLens 创建的；如需从对话移除请使用断开（stopRemote: false），或在 Herdr 中手动停止。",
          details: { address },
        },
      );
    }

    if (!stopRemote) {
      attachedAddresses.delete(address);
      return {
        ...buildTaskView(term || { address }, {
          ...(typeof ref === "object" ? ref : {}),
          managed: true,
          summary: "Detached view without stopping remote managed Herdr terminal.",
        }),
        status: "cancelled",
        managed: true,
      };
    }

    // Safe shutdown sequence on managed terminal: interrupt -> kill -> rm.
    try {
      await rpcCall("terminal.interrupt", { terminal: address });
    } catch (err) {
      if (err?.code !== "TARGET_NOT_FOUND") {
        // Proceed to kill if already finishing or non-interruptible.
      }
    }
    try {
      await rpcCall("terminal.kill", { terminal: address });
    } catch (err) {
      if (err?.code !== "TARGET_NOT_FOUND") {
        // Proceed to rm if already exited.
      }
    }
    try {
      await rpcCall("terminal.rm", { terminal: address });
    } catch (err) {
      if (err?.code !== "TARGET_NOT_FOUND") {
        throw err;
      }
    }

    attachedAddresses.delete(address);
    trackedTasks.delete(address);

    return {
      ...buildTaskView(term || { address, labels: { [HERDR_OWNER_LABEL_KEY]: HERDR_OWNER_LABEL_VAL } }, {
        ...(typeof ref === "object" ? ref : {}),
        managed: true,
      }),
      status: "cancelled",
      managed: true,
    };
  }

  async function focus(refOrTarget = {}) {
    const address = extractAddress(refOrTarget);
    if (!address) {
      throw createHubError("BAD_ARGS", "Herdr focus requires a terminal address");
    }
    const attachCmd = `hc attach ${address}`;
    const herdrAppBin = resolveBin("herdr-app");

    // If hidden and a target spaceId was explicitly supplied, attach herdr.space first so the window can show it.
    const requestedSpace =
      typeof refOrTarget === "object" && refOrTarget ? refOrTarget.spaceId || refOrTarget.space : null;
    if (requestedSpace) {
      try {
        await rpcCall("terminal.label", {
          terminal: address,
          labels: { "herdr.space": String(requestedSpace) },
        });
      } catch {
        // Non-fatal; still attempt focus.
      }
    }

    if (!herdrAppBin) {
      return {
        ok: false,
        command: attachCmd,
        reason: "herdr-app binary not found",
      };
    }

    try {
      // NEVER call bare `herdr-app`; always invoke explicit `do agent.focus --terminal <addr>`.
      await execFileAsync(execFileImpl, herdrAppBin, ["do", "agent.focus", "--terminal", address], {
        env,
        timeout: 5_000,
        activeChildren: activeExecChildren,
      });
      return {
        ok: true,
        opened: `herdr://${address}`,
        command: attachCmd,
      };
    } catch (err) {
      return {
        ok: false,
        command: attachCmd,
        reason: err?.stderr?.trim() || err?.message || "herdr-app is not running",
      };
    }
  }

  function subscribe(onEvent) {
    if (typeof onEvent !== "function") {
      throw createHubError("BAD_ARGS", "Herdr subscribe requires a callback function");
    }
    eventListeners.add(onEvent);
    if (resolveBin("hc")) {
      ensureEventSubscription().catch(() => {
        // Ignore offline/startup subscribe failure quietly; caller can probe or retry later.
      });
    }

    return () => {
      eventListeners.delete(onEvent);
      if (eventListeners.size === 0 && evtConn) {
        evtConn.close();
        evtConn = null;
      }
    };
  }

  function close() {
    if (evtConn) {
      evtConn.close();
      evtConn = null;
    }
    if (cmdConn) {
      cmdConn.close();
      cmdConn = null;
    }
    for (const execChild of [...activeExecChildren]) {
      terminateLocalChild(execChild);
    }
    activeExecChildren.clear();
    eventListeners.clear();
  }

  function ensureTemplates(tplOpts = {}) {
    return ensurePagelensTemplates({
      ...(templatesDir ? { templatesDir } : {}),
      ...tplOpts,
    });
  }

  return {
    id: HERDR_ID,
    title: "Herdr",
    kind: "session",
    transport: "hc-rpc",
    capabilities,
    probe,
    discover,
    dispatch,
    status,
    send,
    answerDialog,
    cancel,
    focus,
    subscribe,
    ensureTemplates,
    close,
  };
}
