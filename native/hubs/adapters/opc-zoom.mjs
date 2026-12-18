/**
 * OPC OS / 昆仑 Zoom (`kunlun-zoom` / `opc-os`) External Agent Hub Adapter.
 *
 * Resolves the CLI binary via `binResolver` (`kunlun-zoom` / `opc-os`) and discovers
 * any optional loopback endpoint dynamically from environment (`KUNLUN_URL` / `OPC_OS_URL`)
 * or saved local connection config — NEVER hardcoding a fixed port.
 *
 * When OPC OS is offline or unconfigured, returns structured `HUB_UNAVAILABLE` errors
 * (or `{ available: false }` on `probe()`) with actionable hints so users can smoothly
 * switch to Agent Home, Herdr, or Orca.
 */

import { execFile } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export const OPC_OS_ID = "opc-os";
export const OPC_INLINE_CONTEXT_BUDGET = 32_000;
export const OPC_DEFAULT_TIMEOUT_MS = 15_000;
export const OPC_PROBE_TIMEOUT_MS = 3_000;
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

const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "::1", "[::1]"]);
const PLK_TOKEN_RE = /\bplk_[A-Za-z0-9_-]{12,}\b/;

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

function fallbackResolveBin(name, env = process.env) {
  const home = env.HOME || os.homedir();
  const candidates = [
    path.join(home, ".local", "bin", name),
    path.join("/opt/homebrew/bin", name),
    path.join("/usr/local/bin", name),
  ];
  const pathEnv = String(env.PATH || "");
  for (const dir of pathEnv.split(path.delimiter)) {
    if (dir) candidates.push(path.join(dir, name));
  }
  for (const candidate of candidates) {
    if (isExecutableFile(candidate)) return candidate;
  }
  return null;
}

function assertLoopbackUrl(rawUrl, label = "OPC OS endpoint") {
  const input = String(rawUrl || "").trim();
  let parsed;
  try {
    parsed = new URL(input);
  } catch {
    throw createHubError("INVALID_ENDPOINT", `${label} is not a valid URL`);
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw createHubError("INVALID_ENDPOINT", `${label} must use http or https`);
  }
  if (parsed.username || parsed.password) {
    throw createHubError("INVALID_ENDPOINT", `${label} must not contain userinfo credentials`);
  }
  const authorityMatch = input.match(/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\/([^/?#]+)/);
  const rawAuthority = authorityMatch ? authorityMatch[1] : "";
  if (rawAuthority.includes("@")) {
    throw createHubError("INVALID_ENDPOINT", `${label} must not contain userinfo credentials`);
  }
  const rawHost = rawAuthority.startsWith("[")
    ? rawAuthority.slice(0, rawAuthority.indexOf("]") + 1).toLowerCase()
    : rawAuthority.split(":")[0].toLowerCase();
  const normalizedHost = parsed.hostname.toLowerCase();
  if (!LOOPBACK_HOSTS.has(normalizedHost) || !LOOPBACK_HOSTS.has(rawHost)) {
    throw createHubError(
      "INVALID_ENDPOINT",
      `${label} must target a loopback address (127.0.0.1, localhost, or [::1]); refused "${rawHost || normalizedHost}"`,
    );
  }
  return parsed.origin + (parsed.pathname === "/" ? "" : parsed.pathname.replace(/\/+$/, ""));
}

function readDynamicUrlFromFiles({ configFile, env = process.env, readFileSyncImpl = fs.readFileSync }) {
  const home = env.HOME || os.homedir();
  const paths = [
    configFile,
    env.OPC_OS_CONFIG,
    env.KUNLUN_CONFIG,
    path.join(home, ".config", "opc-os", "connection.json"),
    path.join(home, ".config", "kunlun-zoom", "connection.json"),
    path.join(home, ".kunlun", "connection.json"),
  ].filter(Boolean);

  for (const filePath of paths) {
    try {
      const content = String(readFileSyncImpl(filePath, "utf8") || "").trim();
      if (!content) continue;
      if (content.startsWith("{")) {
        const parsed = JSON.parse(content);
        const url = parsed?.url || parsed?.endpoint || parsed?.KUNLUN_URL || parsed?.kunlunUrl;
        if (url && typeof url === "string") return url.trim();
      } else {
        const m = content.match(/^\s*(?:KUNLUN_URL|OPC_OS_URL)\s*=\s*["']?([^"'\r\n#]+)["']?/m);
        if (m?.[1]) return m[1].trim();
      }
    } catch {
      // Missing or unreadable optional config file; keep checking.
    }
  }
  return "";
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
              resolve({ stdout: String(val?.stdout ?? ""), stderr: String(val?.stderr ?? "") });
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
    // Some CLI builds print log lines before a final JSON line.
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

export function mapOpcStatus(rawStatus) {
  const s = String(rawStatus || "").trim().toLowerCase();
  if (!s) return "unknown";
  if (["open", "queued", "pending", "created", "submitted", "offer", "stage_offer"].includes(s)) {
    return "queued";
  }
  if (["claimed", "running", "in_progress", "active", "working", "executing"].includes(s)) {
    return "running";
  }
  if (["waiting_input", "waiting_reply", "question", "asked", "needs_input", "waiting"].includes(s)) {
    return "waiting_input";
  }
  if (["waiting_approval", "pending_approval", "approval", "needs_approval", "blocked"].includes(s)) {
    return "waiting_approval";
  }
  if (["done", "completed", "resolved", "accepted", "closed", "succeeded"].includes(s)) {
    return "completed";
  }
  if (["failed", "error", "rejected", "errored"].includes(s)) {
    return "failed";
  }
  if (["released", "cancelled", "canceled", "aborted"].includes(s)) {
    return "cancelled";
  }
  return "unknown";
}

function extractTaskRef(ref) {
  if (typeof ref === "string") return { hubTaskId: ref.trim() };
  if (!ref || typeof ref !== "object") return { hubTaskId: "" };
  return {
    hubTaskId: String(ref.hubTaskId || ref.runId || ref.taskId || ref.id || "").trim(),
    pagelensTaskId: ref.pagelensTaskId ? String(ref.pagelensTaskId) : undefined,
    targetId: ref.targetId ? String(ref.targetId) : undefined,
    title: ref.title ? String(ref.title) : undefined,
  };
}

function deriveShortTitle(goal) {
  const firstLine = String(goal || "")
    .trim()
    .split(/\r?\n/)[0]
    .trim();
  return firstLine.length > 72 ? `${firstLine.slice(0, 69)}...` : firstLine || "OPC OS Task";
}

function toEpochMs(val) {
  if (typeof val === "number" && Number.isFinite(val)) return val;
  if (typeof val === "string" && val.trim()) {
    const parsed = Date.parse(val);
    if (Number.isFinite(parsed)) return parsed;
  }
  return undefined;
}

function sanitizeMessage(msg) {
  return String(msg || "")
    .replace(/Bearer\s+\S+/gi, "Bearer [REDACTED]")
    .replace(/\bplk_[A-Za-z0-9_-]+/g, "plk_[REDACTED]")
    .slice(0, 500);
}

export function createOpcZoomAdapter(opts = {}) {
  const {
    binResolver = null,
    payloadStore = null,
    env = process.env,
    fetchImpl = globalThis.fetch,
    execFileImpl = execFile,
    readFileSyncImpl = fs.readFileSync,
    timeoutMs = OPC_DEFAULT_TIMEOUT_MS,
    probeTimeoutMs = OPC_PROBE_TIMEOUT_MS,
  } = opts;

  const capabilities = Object.freeze({
    discover: true,
    dispatch: true,
    send: true,
    cancel: true,
    focus: true,
    events: false,
    callback: true,
    inlineContextBudget: OPC_INLINE_CONTEXT_BUDGET,
    answerDialog: false,
    findReference: false,
    remoteMachines: false,
    computerUse: false,
    emulator: false,
  });
  const activeChildren = new Set();

  function resolveCliBin() {
    if (opts.bin) return opts.bin;
    if (opts.bins?.["kunlun-zoom"]) return opts.bins["kunlun-zoom"];
    if (opts.bins?.["opc-os"]) return opts.bins["opc-os"];
    if (binResolver && typeof binResolver.resolve === "function") {
      return binResolver.resolve("kunlun-zoom") || binResolver.resolve("opc-os");
    }
    return fallbackResolveBin("kunlun-zoom", env) || fallbackResolveBin("opc-os", env);
  }

  let configuredEndpoint = opts.endpoint || opts.config?.endpoint || "";
  let configuredConfigFile = opts.configFile || opts.config?.configFile || "";

  function configure(nextConfig = {}) {
    if (!nextConfig || typeof nextConfig !== "object") return;
    const nextEp =
      nextConfig.hubEndpoints?.[OPC_OS_ID] ??
      nextConfig.opcOs?.endpoint ??
      nextConfig[OPC_OS_ID]?.endpoint ??
      nextConfig.endpoint;
    if (typeof nextEp === "string" && nextEp.trim()) {
      configuredEndpoint = nextEp.trim();
    }
    const nextFile =
      nextConfig.opcOs?.configFile ??
      nextConfig[OPC_OS_ID]?.configFile ??
      nextConfig.configFile;
    if (typeof nextFile === "string" && nextFile.trim()) {
      configuredConfigFile = nextFile.trim();
    }
  }

  function resolveDynamicEndpoint() {
    const raw =
      configuredEndpoint ||
      env.KUNLUN_URL ||
      env.OPC_OS_URL ||
      readDynamicUrlFromFiles({
        configFile: configuredConfigFile || undefined,
        env,
        readFileSyncImpl,
      });
    if (!raw) return null;
    return assertLoopbackUrl(raw, "OPC OS / Zoom endpoint");
  }

  function buildExecEnv(dynamicUrl) {
    return {
      ...env,
      ...(dynamicUrl && !env.KUNLUN_URL ? { KUNLUN_URL: dynamicUrl } : {}),
    };
  }

  async function runOpcCli(args, { stdinText, callTimeoutMs = timeoutMs } = {}) {
    const dynamicUrl = resolveDynamicEndpoint();
    const bin = resolveCliBin();
    if (!bin) {
      throw createHubError(
        "HUB_UNAVAILABLE",
        "OPC OS / kunlun-zoom CLI is not installed or not configured",
        {
          hint: "请先安装并连接 OPC OS / kunlun-zoom CLI，或在设置中切换至 Agent Home / Herdr / Orca。",
        },
      );
    }

    for (const a of args) {
      if (String(a).includes("\0")) {
        throw createHubError("BAD_ARGS", "CLI argument contains invalid null byte");
      }
    }

    try {
      const { stdout } = await execFileAsync(execFileImpl, bin, args, {
        env: buildExecEnv(dynamicUrl),
        timeout: callTimeoutMs,
        activeChildren,
        ...(stdinText !== undefined ? { input: stdinText } : {}),
      });
      return parseJsonOutput(stdout);
    } catch (err) {
      if (err?.code === "INVALID_ENDPOINT" || err?.code === "BAD_ARGS") throw err;
      const stderrText = sanitizeMessage(err?.stderr || err?.message || "");
      if (err?.killed || err?.code === "ETIMEDOUT") {
        throw createHubError("TIMEOUT", `OPC OS command timed out: ${args.slice(0, 2).join(" ")}`, {
          retryable: true,
        });
      }
      if (/not\s+found|404|unknown\s+(?:ticket|stage|task|run)/i.test(stderrText)) {
        throw createHubError("TARGET_NOT_FOUND", `OPC OS task/stage not found: ${stderrText}`);
      }
      if (/invalid|required|missing\s+argument/i.test(stderrText) && !/connect|config|token|url/i.test(stderrText)) {
        throw createHubError("BAD_ARGS", `OPC OS rejected arguments: ${stderrText}`);
      }
      throw createHubError(
        "HUB_UNAVAILABLE",
        `OPC OS / Zoom unavailable: ${stderrText || "command failed"}`,
        {
          retryable: true,
          hint: "请确认 OPC OS 已连接并运行（opc-os connect / 启动本地服务），或切换至 Agent Home / Herdr / Orca。",
        },
      );
    }
  }

  function toTaskView(raw, fallback = {}) {
    const data = raw?.stage || raw?.ticket || raw?.task || raw?.run || raw || {};
    const hubTaskId = String(
      data.id || data.runId || data.taskId || data.ticketId || fallback.hubTaskId || "",
    );
    const pagelensTaskId = String(
      data.task || data.requestId || data.sourceTaskId || fallback.pagelensTaskId || hubTaskId || "",
    );

    // Check replies/events if present to detect latest user feedback or waiting prompt.
    const events = Array.isArray(raw?.events)
      ? raw.events
      : Array.isArray(data.events)
        ? data.events
        : Array.isArray(raw?.replies)
          ? raw.replies
          : [];
    const lastEvent = events.length > 0 ? events[events.length - 1] : null;

    let providerStatus = data.status ? String(data.status) : undefined;
    if (!providerStatus && data.pendingApproval) providerStatus = "waiting_approval";
    if (!providerStatus && data.pendingQuestion) providerStatus = "waiting_input";
    const status = mapOpcStatus(providerStatus || fallback.status || "queued");

    const waitingPrompt =
      data.waitingPrompt ||
      data.pendingQuestion?.body ||
      data.pendingQuestion?.text ||
      (status === "waiting_input" || status === "waiting_approval" ? data.question || lastEvent?.body : undefined);

    const blocked =
      status === "waiting_approval"
        ? {
            kind: "approval",
            msg: String(waitingPrompt || data.title || "Waiting for approval in OPC OS Zoom"),
            app: "OPC OS / Zoom",
          }
        : null;

    const artifacts = [];
    const rawEvidence = Array.isArray(data.evidence)
      ? data.evidence
      : Array.isArray(data.artifacts)
        ? data.artifacts
        : [];
    for (const ev of rawEvidence) {
      if (typeof ev === "string") {
        artifacts.push({ kind: "file", label: path.basename(ev) || ev, path: ev });
      } else if (ev && typeof ev === "object") {
        artifacts.push({
          kind: String(ev.kind || "file"),
          label: String(ev.label || ev.title || ev.path || ev.url || "evidence"),
          ...(ev.path ? { path: String(ev.path) } : {}),
          ...(ev.url ? { url: String(ev.url) } : {}),
          ...(ev.summary ? { summary: String(ev.summary) } : {}),
        });
      }
    }

    const summary =
      data.summary ||
      data.result ||
      (lastEvent && (lastEvent.body || lastEvent.choice)
        ? [lastEvent.choice, lastEvent.body].filter(Boolean).join(": ")
        : fallback.summary);

    return {
      hubId: OPC_OS_ID,
      pagelensTaskId,
      hubTaskId,
      targetId: String(data.stage || data.folder || fallback.targetId || "zoom-inbox"),
      title: String(data.title || data.goal || fallback.title || deriveShortTitle(data.summary || "")),
      status,
      ...(providerStatus ? { providerStatus } : {}),
      ...(data.stage ? { phase: String(data.stage) } : {}),
      ...(summary ? { summary: String(summary) } : {}),
      ...(waitingPrompt ? { waitingPrompt: String(waitingPrompt) } : {}),
      blocked,
      artifacts,
      managed: data.source ? data.source === "pagelens" : true,
      ...(toEpochMs(data.createdAt) !== undefined ? { createdAt: toEpochMs(data.createdAt) } : {}),
      ...(toEpochMs(data.updatedAt) !== undefined ? { updatedAt: toEpochMs(data.updatedAt) } : {}),
      focusTarget: data.url || hubTaskId || "zoom-inbox",
      ...(data.error
        ? {
            error: {
              code: "OPC_ERROR",
              message: sanitizeMessage(
                typeof data.error === "string" ? data.error : data.error.message || String(data.error),
              ),
            },
          }
        : {}),
      meta: {
        ...(data.folder ? { folder: String(data.folder) } : {}),
        ...(data.stage ? { stage: String(data.stage) } : {}),
        ...(events.length > 0 ? { repliesCount: events.length } : {}),
      },
    };
  }

  async function probe() {
    // Validate dynamic URL strictly first (throws INVALID_ENDPOINT if non-loopback).
    const dynamicUrl = resolveDynamicEndpoint();
    const bin = resolveCliBin();

    if (!bin && !dynamicUrl) {
      return {
        available: false,
        endpoint: null,
        reason: "OPC OS / kunlun-zoom CLI not found and no KUNLUN_URL configured",
        startHint: "请先安装并连接 OPC OS / 昆仑 Zoom，或切换到 Agent Home / Herdr / Orca",
        capabilities,
      };
    }

    if (bin) {
      try {
        const res = await runOpcCli(["stage", "list"], {
          callTimeoutMs: probeTimeoutMs,
        });
        const items = Array.isArray(res)
          ? res
          : Array.isArray(res?.stages)
            ? res.stages
            : Array.isArray(res?.items)
              ? res.items
              : Array.isArray(res?.tickets)
                ? res.tickets
                : [];
        return {
          available: true,
          endpoint: dynamicUrl || bin,
          ...(res?.version ? { version: String(res.version) } : {}),
          counts: { stages: items.length },
          capabilities,
        };
      } catch (err) {
        if (err?.code === "INVALID_ENDPOINT") throw err;
        return {
          available: false,
          endpoint: dynamicUrl || bin,
          reason: err?.message || "OPC OS / Zoom is offline or unconfigured",
          startHint: "请先运行 opc-os connect 或启动本地 OPC OS 服务，也可切换至 Agent Home / Herdr / Orca",
          capabilities,
        };
      }
    }

    // Dynamic loopback URL configured without CLI binary: lightweight HTTP health check.
    if (typeof fetchImpl === "function") {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), probeTimeoutMs);
      try {
        const res = await fetchImpl(`${dynamicUrl}/api/health`, {
          method: "GET",
          signal: controller.signal,
        });
        clearTimeout(timer);
        if (res.ok) {
          return {
            available: true,
            endpoint: dynamicUrl,
            capabilities,
          };
        }
        return {
          available: false,
          endpoint: dynamicUrl,
          reason: `OPC OS health check returned HTTP ${res.status}`,
          startHint: "请确认 OPC OS 本地服务已启动，或切换至 Agent Home / Herdr / Orca",
          capabilities,
        };
      } catch (err) {
        clearTimeout(timer);
        return {
          available: false,
          endpoint: dynamicUrl,
          reason: sanitizeMessage(err?.message || "OPC OS HTTP endpoint unreachable"),
          startHint: "请确认 OPC OS 本地服务已启动，或切换至 Agent Home / Herdr / Orca",
          capabilities,
        };
      }
    }

    return {
      available: false,
      endpoint: dynamicUrl,
      reason: "OPC OS CLI missing and fetch unavailable",
      startHint: "请先安装 OPC OS / kunlun-zoom CLI，或切换至 Agent Home / Herdr / Orca",
      capabilities,
    };
  }

  async function discover(discoverOpts = {}) {
    const args = ["stage", "list"];
    if (discoverOpts?.status) args.push("--status", String(discoverOpts.status));
    if (discoverOpts?.agent) args.push("--agent", String(discoverOpts.agent));
    const res = await runOpcCli(args);
    const items = Array.isArray(res)
      ? res
      : Array.isArray(res?.stages)
        ? res.stages
        : Array.isArray(res?.items)
          ? res.items
          : Array.isArray(res?.tickets)
            ? res.tickets
            : [];

    const query = String(discoverOpts?.query || "").trim().toLowerCase();
    const targets = items
      .filter((item) => item && typeof item === "object")
      .map((item) => {
        const targetId = String(item.id || item.ticketId || item.stageId || "").trim();
        const title = String(item.title || item.goal || item.summary || targetId || "OPC Stage");
        return {
          hubId: OPC_OS_ID,
          targetId,
          title,
          kind: String(item.kind || "stage"),
          status: mapOpcStatus(item.status),
          accepts: ["task", "message"],
          managed: item.source === "pagelens",
          yolo: false,
          where: String(item.folder || item.stage || "zoom-inbox"),
          meta: {
            ...(item.stage ? { stage: String(item.stage) } : {}),
            ...(item.folder ? { folder: String(item.folder) } : {}),
            ...(item.agent || item.assignee ? { assignee: String(item.agent || item.assignee) } : {}),
            ...(item.source ? { source: String(item.source) } : {}),
          },
        };
      })
      .filter((t) => Boolean(t.targetId));

    if (!query) return targets;
    return targets.filter(
      (t) =>
        t.title.toLowerCase().includes(query) ||
        t.targetId.toLowerCase().includes(query) ||
        String(t.where || "").toLowerCase().includes(query),
    );
  }

  async function dispatch(req = {}) {
    const goal = String(req.goal ?? req.task ?? req.prompt ?? "").trim();
    if (!goal) {
      throw createHubError("BAD_ARGS", "OPC OS dispatch requires a non-empty goal/task");
    }
    if (PLK_TOKEN_RE.test(goal)) {
      throw createHubError(
        "BAD_ARGS",
        "Refusing to include raw PageLens plk_ token inside OPC OS goal text.",
      );
    }

    const taskKey = String(
      req.idempotencyKey || req.pagelensTaskId || req.taskId || `pl-${Date.now()}`,
    );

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
        "Refusing to include raw PageLens plk_ token inside OPC OS context text.",
      );
    }

    if (contextStr && utf8Bytes(contextStr) > OPC_INLINE_CONTEXT_BUDGET) {
      if (!payloadStore || typeof payloadStore.put !== "function") {
        throw createHubError(
          "PAYLOAD_TOO_LARGE",
          `OPC OS context exceeds ${OPC_INLINE_CONTEXT_BUDGET} UTF-8 bytes and no payloadStore is available`,
        );
      }
      const ref = await payloadStore.put(contextStr, {
        mime: isJson ? "application/json" : "text/plain",
        ext: isJson ? "json" : "txt",
      });
      contextStr = JSON.stringify({
        offloaded: true,
        payloadRef: { path: ref.path, sha256: ref.sha256, bytes: ref.bytes, mime: ref.mime },
      });
    }

    const useStart = req.dispatchMode === "start" || req.target?.kind === "track";
    const args = useStart
      ? ["start", goal, "--source", "pagelens", "--task", taskKey]
      : ["goal", goal, "--request-id", taskKey, "--source", "pagelens", "--task", taskKey];

    if (!useStart && contextStr) {
      args.push("--context", contextStr);
    }
    if (req.folder) args.push("--folder", String(req.folder));
    if (req.stage) args.push("--stage", String(req.stage));

    const res = await runOpcCli(args);
    return toTaskView(res, {
      pagelensTaskId: String(req.pagelensTaskId || taskKey),
      title: req.title || deriveShortTitle(goal),
      targetId: req.stage || req.folder || "zoom-inbox",
      status: "queued",
    });
  }

  async function status(ref) {
    const info = extractTaskRef(ref);
    if (!info.hubTaskId) {
      throw createHubError("BAD_ARGS", "OPC OS status requires hubTaskId");
    }

    let stageRes = null;
    try {
      stageRes = await runOpcCli(["stage", "show", info.hubTaskId]);
    } catch (err) {
      if (err?.code !== "TARGET_NOT_FOUND") throw err;
    }

    let repliesRes = null;
    if (!stageRes || stageRes?.events === undefined) {
      try {
        repliesRes = await runOpcCli(["replies", info.hubTaskId]);
      } catch (err) {
        if (!stageRes) throw err;
      }
    }

    const combined = {
      ...(stageRes || {}),
      ...(repliesRes && typeof repliesRes === "object"
        ? {
            events: repliesRes.events || repliesRes.replies || stageRes?.events || [],
            ...(repliesRes.status && !stageRes?.status ? { status: repliesRes.status } : {}),
          }
        : {}),
    };
    return toTaskView(combined, info);
  }

  async function send(ref, input = {}) {
    const info = extractTaskRef(ref);
    if (!info.hubTaskId) {
      throw createHubError("BAD_ARGS", "OPC OS send requires hubTaskId");
    }
    const text = typeof input === "string" ? input.trim() : String(input?.text || "").trim();
    if (!text) {
      throw createHubError("BAD_ARGS", "OPC OS send requires non-empty text");
    }
    if (PLK_TOKEN_RE.test(text)) {
      throw createHubError("BAD_ARGS", "Refusing to send raw PageLens plk_ token to OPC OS");
    }

    const isAsk =
      input &&
      typeof input === "object" &&
      (input.kind === "ask" || input.approval === true || Array.isArray(input.choices));

    const args = isAsk ? ["ask", info.hubTaskId, text] : ["update", info.hubTaskId, text];
    if (input?.eventId || input?.inputId) {
      args.push("--id", String(input.eventId || input.inputId));
    }
    if (isAsk && input.approval === true) {
      args.push("--approval");
    }
    if (isAsk && Array.isArray(input.choices)) {
      for (const ch of input.choices) {
        if (String(ch || "").trim()) args.push("--choice", String(ch).trim());
      }
    }
    const res = await runOpcCli(args);
    return toTaskView(res, {
      ...info,
      status: isAsk ? (input.approval ? "waiting_approval" : "waiting_input") : "running",
    });
  }

  async function cancel(ref, cancelOpts = {}) {
    const info = extractTaskRef(ref);
    if (!info.hubTaskId) {
      throw createHubError("BAD_ARGS", "OPC OS cancel requires hubTaskId");
    }
    if (cancelOpts?.stopRemote === false) {
      return toTaskView(
        { id: info.hubTaskId, status: "cancelled", summary: "Detached locally without releasing OPC stage." },
        info,
      );
    }
    const args = ["stage", "release", info.hubTaskId];
    const res = await runOpcCli(args);
    return toTaskView({ ...res, id: res?.id || info.hubTaskId, status: "released" }, info);
  }

  async function focus(refOrTarget = {}) {
    const dynamicUrl = resolveDynamicEndpoint();
    const bin = resolveCliBin();
    if (!bin) {
      return {
        ok: Boolean(dynamicUrl),
        ...(dynamicUrl ? { opened: dynamicUrl } : {}),
        command: "opc-os inbox --open",
        ...(dynamicUrl ? {} : { reason: "OPC OS CLI not installed" }),
      };
    }
    try {
      const res = await runOpcCli(["inbox", "--open"], {
        callTimeoutMs: probeTimeoutMs,
      });
      return {
        ok: true,
        opened: String(res?.url || dynamicUrl || "opc-os://inbox"),
        command: `${bin} inbox --open`,
      };
    } catch (err) {
      return {
        ok: false,
        command: `${bin} inbox --open`,
        reason: err?.message || "Unable to open OPC OS Zoom inbox",
      };
    }
  }

  function close() {
    // Local CLI reap only. Never calls cancel() or `stage release`.
    for (const child of [...activeChildren]) {
      terminateLocalChild(child);
    }
    activeChildren.clear();
  }

  return {
    id: OPC_OS_ID,
    title: "OPC OS / Zoom",
    kind: "hybrid",
    transport: "cli",
    capabilities,
    probe,
    discover,
    dispatch,
    status,
    send,
    cancel,
    focus,
    configure,
    close,
  };
}
