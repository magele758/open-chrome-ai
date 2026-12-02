/**
 * Agent Home (`ppeng-agent-core`) External Agent Hub Adapter.
 *
 * Connects strictly to the local loopback HTTP daemon (default http://127.0.0.1:37070)
 * and deep-links to the local Web Console (default http://127.0.0.1:23000).
 * Never auto-spawns the daemon and never logs or leaks auth/callback tokens.
 */

import fs from "node:fs";

export const AGENT_HOME_ID = "agent-home";
export const DEFAULT_AGENT_HOME_ENDPOINT = "http://127.0.0.1:37070";
export const DEFAULT_AGENT_HOME_WEB_URL = "http://127.0.0.1:23000";
export const AGENT_HOME_GOAL_MAX_BYTES = 32_000;
export const AGENT_HOME_CONTEXT_MAX_BYTES = 64_000;
export const DEFAULT_PROBE_TIMEOUT_MS = 2_000;
export const DEFAULT_REQUEST_TIMEOUT_MS = 15_000;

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

function sliceUtf8Bytes(str, maxBytes) {
  const buf = Buffer.from(String(str ?? ""), "utf8");
  if (buf.length <= maxBytes) return String(str ?? "");
  let end = maxBytes;
  // Back off UTF-8 continuation bytes (10xxxxxx) so we never split a multi-byte char.
  while (end > 0 && (buf[end] & 0xc0) === 0x80) end -= 1;
  return buf.subarray(0, end).toString("utf8");
}

function sanitizeTextForError(text, secret) {
  let out = String(text || "");
  if (secret) out = out.split(secret).join("[REDACTED]");
  out = out.replace(/Bearer\s+\S+/gi, "Bearer [REDACTED]");
  out = out.replace(/\bplk_[A-Za-z0-9_-]+/g, "plk_[REDACTED]");
  return out.slice(0, 500);
}

/**
 * Strictly validates that an endpoint URL targets loopback (127.0.0.1 / localhost / [::1])
 * over http/https and carries no userinfo (username/password).
 */
export function assertLoopbackEndpoint(rawUrl, label = "Agent Home endpoint") {
  const input = String(rawUrl || "").trim();
  if (!input) {
    throw createHubError("INVALID_ENDPOINT", `${label} must be a non-empty loopback URL`, {
      hint: `Expected http://127.0.0.1:37070 or localhost`,
    });
  }
  let parsed;
  try {
    parsed = new URL(input);
  } catch {
    throw createHubError("INVALID_ENDPOINT", `${label} is not a valid URL`, {
      hint: `Expected http://127.0.0.1:37070`,
    });
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw createHubError(
      "INVALID_ENDPOINT",
      `${label} must use http or https protocol (got ${parsed.protocol})`,
    );
  }
  if (parsed.username || parsed.password) {
    throw createHubError("INVALID_ENDPOINT", `${label} must not contain userinfo credentials`);
  }
  // Reject non-canonical raw host formats like 127.1 or octal/hex IPs before URL normalization hides them.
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
      {
        hint: "Agent Home only allows local loopback connections for security.",
      },
    );
  }
  return parsed.origin + (parsed.pathname === "/" ? "" : parsed.pathname.replace(/\/+$/, ""));
}

function resolveBearerToken({ token, tokenFile, env = process.env, readFileSyncImpl = fs.readFileSync } = {}) {
  const direct = String(token || env.PPENG_TOKEN || env.RAW_AGENT_AUTH_TOKEN || "").trim();
  if (direct) return direct;
  const filePath = String(
    tokenFile || env.PPENG_TOKEN_FILE || env.RAW_AGENT_AUTH_TOKEN_FILE || "",
  ).trim();
  if (!filePath) return "";
  try {
    return String(readFileSyncImpl(filePath, "utf8") || "").trim();
  } catch {
    return "";
  }
}

export function mapAgentHomeStatus(rawStatus) {
  const s = String(rawStatus || "").trim().toLowerCase();
  if (!s) return "unknown";
  if (["queued", "pending", "created", "accepted", "scheduled"].includes(s)) return "queued";
  if (["running", "in_progress", "working", "executing", "active", "processing"].includes(s)) {
    return "running";
  }
  if (
    ["waiting_input", "needs_input", "waiting_for_input", "awaiting_input", "paused_for_input", "input_required"].includes(s)
  ) {
    return "waiting_input";
  }
  if (["waiting_approval", "needs_approval", "awaiting_approval", "approval_required", "blocked"].includes(s)) {
    return "waiting_approval";
  }
  if (["completed", "done", "succeeded", "finished", "success"].includes(s)) return "completed";
  if (["failed", "error", "errored", "timeout", "timed_out"].includes(s)) return "failed";
  if (["cancelled", "canceled", "aborted", "stopped"].includes(s)) return "cancelled";
  return "unknown";
}

function toEpochMs(val) {
  if (typeof val === "number" && Number.isFinite(val)) return val;
  if (typeof val === "string" && val.trim()) {
    const parsed = Date.parse(val);
    if (Number.isFinite(parsed)) return parsed;
  }
  return undefined;
}

function normalizeArtifacts(raw) {
  if (!Array.isArray(raw)) return [];
  return raw
    .filter((item) => item && typeof item === "object")
    .map((item) => ({
      kind: String(item.kind || item.type || "file"),
      label: String(item.label || item.name || item.title || item.path || item.url || "artifact"),
      ...(item.path ? { path: String(item.path) } : {}),
      ...(item.url ? { url: String(item.url) } : {}),
      ...(item.summary ? { summary: String(item.summary) } : {}),
    }));
}

function deriveShortTitle(goal) {
  const firstLine = String(goal || "")
    .trim()
    .split(/\r?\n/)[0]
    .trim();
  return firstLine.length > 72 ? `${firstLine.slice(0, 69)}...` : firstLine || "Agent Home Task";
}

function extractTaskRef(ref) {
  if (typeof ref === "string") return { hubTaskId: ref.trim() };
  if (!ref || typeof ref !== "object") return { hubTaskId: "" };
  return {
    hubTaskId: String(ref.hubTaskId || ref.taskId || ref.id || "").trim(),
    pagelensTaskId: ref.pagelensTaskId ? String(ref.pagelensTaskId) : undefined,
    targetId: ref.targetId ? String(ref.targetId) : undefined,
    title: ref.title ? String(ref.title) : undefined,
  };
}

export function createAgentHomeAdapter(opts = {}) {
  const {
    payloadStore = null,
    env = process.env,
    fetchImpl = globalThis.fetch,
    readFileSyncImpl = fs.readFileSync,
    probeTimeoutMs = DEFAULT_PROBE_TIMEOUT_MS,
    requestTimeoutMs = DEFAULT_REQUEST_TIMEOUT_MS,
  } = opts;

  let rawEndpoint =
    opts.endpoint ||
    opts.config?.endpoint ||
    env.PPENG_AGENT_CORE_URL ||
    env.AGENT_HOME_URL ||
    DEFAULT_AGENT_HOME_ENDPOINT;

  let rawWebConsoleUrl =
    opts.webConsoleUrl ||
    opts.config?.webConsoleUrl ||
    env.AGENT_HOME_WEB_URL ||
    DEFAULT_AGENT_HOME_WEB_URL;

  function configure(nextConfig = {}) {
    if (!nextConfig || typeof nextConfig !== "object") return;
    const nextEp =
      nextConfig.hubEndpoints?.[AGENT_HOME_ID] ??
      nextConfig.agentHome?.endpoint ??
      nextConfig[AGENT_HOME_ID]?.endpoint ??
      nextConfig.endpoint;
    if (typeof nextEp === "string" && nextEp.trim()) {
      rawEndpoint = nextEp.trim();
    }
    const nextWeb =
      nextConfig.agentHome?.webConsoleUrl ??
      nextConfig[AGENT_HOME_ID]?.webConsoleUrl ??
      nextConfig.webConsoleUrl;
    if (typeof nextWeb === "string" && nextWeb.trim()) {
      rawWebConsoleUrl = nextWeb.trim();
    }
  }

  const capabilities = Object.freeze({
    discover: true,
    dispatch: true,
    send: true,
    cancel: true,
    focus: true,
    events: false,
    callback: true,
    inlineContextBudget: AGENT_HOME_CONTEXT_MAX_BYTES,
    answerDialog: false,
    findReference: false,
    remoteMachines: false,
    computerUse: false,
    emulator: false,
  });

  function getValidatedEndpoint() {
    return assertLoopbackEndpoint(rawEndpoint, "Agent Home daemon endpoint");
  }

  function getValidatedWebConsoleUrl() {
    return assertLoopbackEndpoint(rawWebConsoleUrl, "Agent Home Web Console URL");
  }

  function getToken() {
    return resolveBearerToken({
      token: opts.token || opts.config?.token,
      tokenFile: opts.tokenFile || opts.config?.tokenFile,
      env,
      readFileSyncImpl,
    });
  }

  async function requestJson(pathname, { method = "GET", body, timeoutMs = requestTimeoutMs } = {}) {
    const baseUrl = getValidatedEndpoint();
    if (typeof fetchImpl !== "function") {
      throw createHubError("HUB_UNAVAILABLE", "fetch API is unavailable in this Node runtime");
    }
    const token = getToken();
    const headers = {
      Accept: "application/json",
      ...(body !== undefined ? { "Content-Type": "application/json" } : {}),
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
    };

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    let res;
    try {
      res = await fetchImpl(`${baseUrl}${pathname}`, {
        method,
        headers,
        body: body !== undefined ? JSON.stringify(body) : undefined,
        signal: controller.signal,
      });
    } catch (err) {
      clearTimeout(timer);
      if (err?.name === "AbortError") {
        throw createHubError("TIMEOUT", `Agent Home request timed out after ${timeoutMs}ms`, {
          retryable: true,
          hint: "请检查 Agent Home daemon 是否正常运行",
        });
      }
      throw createHubError(
        "HUB_UNAVAILABLE",
        `Unable to reach Agent Home daemon: ${sanitizeTextForError(err?.message || err, token)}`,
        {
          retryable: true,
          hint: "请先启动 Agent Home daemon（默认 127.0.0.1:37070）",
        },
      );
    } finally {
      clearTimeout(timer);
    }

    const rawText = typeof res.text === "function" ? await res.text() : "";
    let parsed = null;
    if (rawText) {
      try {
        parsed = JSON.parse(rawText);
      } catch {
        parsed = { raw: rawText };
      }
    }

    if (!res.ok) {
      const serverMsg = sanitizeTextForError(
        parsed?.error?.message || parsed?.message || parsed?.error || rawText || `HTTP ${res.status}`,
        token,
      );
      if (res.status === 404) {
        throw createHubError("TARGET_NOT_FOUND", `Agent Home resource not found: ${serverMsg}`, {
          details: { status: res.status },
        });
      }
      if (res.status === 400 || res.status === 422) {
        throw createHubError("BAD_ARGS", `Agent Home rejected request: ${serverMsg}`, {
          details: { status: res.status },
        });
      }
      if (res.status === 401 || res.status === 403) {
        throw createHubError("HUB_UNAVAILABLE", `Agent Home authentication failed (HTTP ${res.status})`, {
          hint: "请检查 PPENG_TOKEN 或 RAW_AGENT_AUTH_TOKEN 配置",
          details: { status: res.status },
        });
      }
      if (res.status === 413) {
        throw createHubError("PAYLOAD_TOO_LARGE", `Agent Home payload too large: ${serverMsg}`, {
          details: { status: res.status },
        });
      }
      throw createHubError("HUB_UNAVAILABLE", `Agent Home daemon error (HTTP ${res.status}): ${serverMsg}`, {
        retryable: res.status >= 500 || res.status === 429,
        details: { status: res.status },
      });
    }

    return parsed ?? {};
  }

  function toTaskView(raw, fallback = {}) {
    const data = raw?.task && typeof raw.task === "object" ? raw.task : raw || {};
    const hubTaskId = String(
      data.id || data.taskId || data.externalTaskId || fallback.hubTaskId || "",
    );
    const pagelensTaskId = String(
      data.sourceTaskId || fallback.pagelensTaskId || hubTaskId || "",
    );
    const targetId = String(
      data.botId || data.agentId || data.targetId || fallback.targetId || "default",
    );
    const providerStatus = data.status ? String(data.status) : undefined;
    const status = mapAgentHomeStatus(providerStatus || fallback.status || "queued");
    let webUrl;
    try {
      const webBase = getValidatedWebConsoleUrl();
      webUrl = hubTaskId ? `${webBase}/tasks/${encodeURIComponent(hubTaskId)}` : `${webBase}/`;
    } catch {
      webUrl = undefined;
    }

    const blocked =
      status === "waiting_approval"
        ? {
            kind: String(data.blocked?.kind || "approval"),
            msg: String(data.blocked?.msg || data.waitingPrompt || data.prompt || ""),
            app: String(data.blocked?.app || "Agent Home"),
          }
        : null;

    return {
      hubId: AGENT_HOME_ID,
      pagelensTaskId,
      hubTaskId,
      targetId,
      title: String(data.title || fallback.title || deriveShortTitle(data.goal || "")),
      status,
      ...(providerStatus ? { providerStatus } : {}),
      ...(data.phase ? { phase: String(data.phase) } : {}),
      ...(data.summary || data.resultSummary || data.output
        ? { summary: String(data.summary || data.resultSummary || data.output) }
        : {}),
      ...(data.waitingPrompt || data.inputPrompt || data.question
        ? { waitingPrompt: String(data.waitingPrompt || data.inputPrompt || data.question) }
        : {}),
      blocked,
      artifacts: normalizeArtifacts(data.artifacts),
      ...(data.cwd || fallback.cwd ? { cwd: String(data.cwd || fallback.cwd) } : {}),
      managed: true,
      ...(toEpochMs(data.createdAt) !== undefined ? { createdAt: toEpochMs(data.createdAt) } : {}),
      ...(toEpochMs(data.updatedAt) !== undefined ? { updatedAt: toEpochMs(data.updatedAt) } : {}),
      focusTarget: webUrl || hubTaskId,
      ...(data.error
        ? {
            error:
              typeof data.error === "string"
                ? { code: "HUB_ERROR", message: sanitizeTextForError(data.error) }
                : {
                    code: String(data.error.code || "HUB_ERROR"),
                    message: sanitizeTextForError(data.error.message || String(data.error)),
                  },
          }
        : {}),
    };
  }

  async function probe() {
    // Must strictly reject non-loopback endpoints with INVALID_ENDPOINT.
    const endpoint = getValidatedEndpoint();
    try {
      const health = await requestJson("/api/health", {
        method: "GET",
        timeoutMs: probeTimeoutMs,
      });
      return {
        available: true,
        endpoint,
        ...(health.version || health.coreVersion
          ? { version: String(health.version || health.coreVersion) }
          : {}),
        ...(health.counts && typeof health.counts === "object" ? { counts: health.counts } : {}),
        capabilities,
      };
    } catch (err) {
      if (err?.code === "INVALID_ENDPOINT") throw err;
      return {
        available: false,
        endpoint,
        reason: err?.message || "Agent Home daemon unreachable",
        startHint: "请先启动 Agent Home daemon（默认 127.0.0.1:37070）",
        capabilities,
      };
    }
  }

  async function discover(discoverOpts = {}) {
    const endpoint = getValidatedEndpoint();
    const res = await requestJson("/api/bot-work/status", { method: "GET" });
    const rawList = Array.isArray(res)
      ? res
      : Array.isArray(res?.bots)
        ? res.bots
        : Array.isArray(res?.agents)
          ? res.agents
          : Array.isArray(res?.items)
            ? res.items
            : Array.isArray(res?.workers)
              ? res.workers
              : [];

    const query = String(discoverOpts?.query || "").trim().toLowerCase();
    const targets = rawList
      .filter((item) => item && typeof item === "object")
      .map((item) => {
        const targetId = String(item.botId || item.agentId || item.id || item.name || "").trim();
        const title = String(item.title || item.name || item.displayName || targetId || "Agent");
        const rawStatus =
          item.status || (item.online === false ? "offline" : item.busy ? "running" : "idle");
        return {
          hubId: AGENT_HOME_ID,
          targetId,
          title,
          kind: String(item.kind || (item.botId ? "bot" : "agent")),
          status: String(rawStatus),
          accepts: ["task", "message"],
          managed: false,
          yolo: false,
          ...(item.cwd ? { cwd: String(item.cwd) } : {}),
          where: String(item.where || item.channel || endpoint),
          meta: {
            ...(item.botId ? { botId: String(item.botId) } : {}),
            ...(item.agentId ? { agentId: String(item.agentId) } : {}),
            ...(typeof item.online === "boolean" ? { online: item.online } : {}),
            ...(typeof item.activeTasks === "number" ? { activeTasks: item.activeTasks } : {}),
            ...(item.model ? { model: String(item.model) } : {}),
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
    getValidatedEndpoint();
    let goal = String(req.goal ?? req.task ?? req.prompt ?? "").trim();
    if (!goal) {
      throw createHubError("BAD_ARGS", "Agent Home dispatch requires a non-empty goal/task");
    }
    if (PLK_TOKEN_RE.test(goal)) {
      throw createHubError(
        "BAD_ARGS",
        "Refusing to include raw PageLens plk_ token inside goal text; pass callback credentials out-of-band.",
      );
    }

    const sourceTaskId = String(
      req.idempotencyKey || req.pagelensTaskId || req.taskId || `pl-${Date.now()}`,
    );

    // Prepare context string cleanly (support string, object, or envelope).
    let rawContext = req.context !== undefined ? req.context : req.envelope;
    let contextStr = "";
    let contextIsJson = false;
    if (typeof rawContext === "string") {
      contextStr = rawContext;
    } else if (rawContext && typeof rawContext === "object") {
      contextStr = JSON.stringify(rawContext);
      contextIsJson = true;
    }

    // Handle goal exceeding 32000 UTF-8 bytes without silent truncation.
    let goalRefNote = null;
    if (utf8Bytes(goal) > AGENT_HOME_GOAL_MAX_BYTES) {
      if (!payloadStore || typeof payloadStore.put !== "function") {
        throw createHubError(
          "PAYLOAD_TOO_LARGE",
          `Agent Home goal exceeds ${AGENT_HOME_GOAL_MAX_BYTES} UTF-8 bytes and no payloadStore is available`,
          { details: { bytes: utf8Bytes(goal), limit: AGENT_HOME_GOAL_MAX_BYTES } },
        );
      }
      const ref = await payloadStore.put(goal, { mime: "text/plain", ext: "txt" });
      goalRefNote = {
        offloaded: true,
        field: "goal",
        payloadRef: {
          path: ref.path,
          sha256: ref.sha256,
          bytes: ref.bytes,
          mime: ref.mime || "text/plain",
        },
      };
      const prefix = `[Full goal offloaded to ${ref.path} (sha256:${ref.sha256}, ${ref.bytes} bytes)]\n\n`;
      const avail = AGENT_HOME_GOAL_MAX_BYTES - utf8Bytes(prefix);
      goal = prefix + sliceUtf8Bytes(goal, Math.max(0, avail));
    }

    // Handle context exceeding 64000 UTF-8 bytes via payloadStore offloading (zero silent truncation).
    let offloadedPayloadRef = null;
    if (contextStr && utf8Bytes(contextStr) > AGENT_HOME_CONTEXT_MAX_BYTES) {
      if (!payloadStore || typeof payloadStore.put !== "function") {
        throw createHubError(
          "PAYLOAD_TOO_LARGE",
          `Agent Home context exceeds ${AGENT_HOME_CONTEXT_MAX_BYTES} UTF-8 bytes and no payloadStore is available`,
          { details: { bytes: utf8Bytes(contextStr), limit: AGENT_HOME_CONTEXT_MAX_BYTES } },
        );
      }
      const mime = contextIsJson ? "application/json" : "text/plain";
      const ext = contextIsJson ? "json" : "txt";
      const ref = await payloadStore.put(contextStr, { mime, ext });
      offloadedPayloadRef = {
        path: ref.path,
        sha256: ref.sha256,
        bytes: ref.bytes,
        mime: ref.mime || mime,
      };
      contextStr = JSON.stringify({
        offloaded: true,
        note: `Context exceeded ${AGENT_HOME_CONTEXT_MAX_BYTES}-byte inline limit; read full payload from local file.`,
        payloadRef: offloadedPayloadRef,
        ...(goalRefNote ? { goalOffload: goalRefNote } : {}),
      });
    } else if (goalRefNote) {
      const merged = contextStr
        ? JSON.stringify({ inlineContext: contextStr, goalOffload: goalRefNote })
        : JSON.stringify({ goalOffload: goalRefNote });
      if (utf8Bytes(merged) <= AGENT_HOME_CONTEXT_MAX_BYTES) {
        contextStr = merged;
      }
    }

    const targetObj = req.target && typeof req.target === "object" ? req.target : {};
    const targetId = String(req.targetId || targetObj.targetId || targetObj.id || "").trim();
    const botId =
      req.botId ||
      targetObj.meta?.botId ||
      (targetObj.kind === "bot" && targetId ? targetId : undefined);
    const agentId =
      req.agentId ||
      targetObj.meta?.agentId ||
      (!botId && targetId && targetId !== "default" ? targetId : undefined);

    // Pass callback credentials strictly out-of-band (never in goal text).
    const callbackAuth = req.callbackAuth || req.callback || null;
    const callbackEnv = {};
    if (req.env && typeof req.env === "object") {
      Object.assign(callbackEnv, req.env);
    }
    if (callbackAuth && typeof callbackAuth === "object") {
      if (callbackAuth.token) callbackEnv.PAGELENS_TOKEN = String(callbackAuth.token);
      if (callbackAuth.taskId || req.pagelensTaskId) {
        callbackEnv.PAGELENS_TASK_ID = String(callbackAuth.taskId || req.pagelensTaskId);
      }
      if (callbackAuth.socketPath) {
        callbackEnv.PAGELENS_BRIDGE_SOCKET = String(callbackAuth.socketPath);
      }
      if (callbackAuth.correlationId) {
        callbackEnv.PAGELENS_CORRELATION_ID = String(callbackAuth.correlationId);
      }
    }

    const metadata = {
      source: "pagelens",
      pagelensTaskId: String(req.pagelensTaskId || sourceTaskId),
      ...(req.sessionId ? { sessionId: String(req.sessionId) } : {}),
      ...(req.origin ? { origin: String(req.origin) } : {}),
      ...(callbackAuth?.correlationId ? { correlationId: String(callbackAuth.correlationId) } : {}),
      ...(Array.isArray(callbackAuth?.scopes) ? { callbackScopes: callbackAuth.scopes } : {}),
      ...(offloadedPayloadRef ? { contextPayloadRef: offloadedPayloadRef } : {}),
      ...(req.envelopeRef ? { envelopeRef: req.envelopeRef } : {}),
    };

    const payload = {
      source: "pagelens",
      sourceTaskId,
      goal,
      ...(contextStr ? { context: contextStr } : {}),
      title: String(req.title || deriveShortTitle(goal)),
      ...(botId ? { botId: String(botId) } : {}),
      ...(agentId ? { agentId: String(agentId) } : {}),
      ...(req.cwd ? { cwd: String(req.cwd) } : {}),
      ...(Object.keys(callbackEnv).length > 0 ? { env: callbackEnv } : {}),
      metadata,
    };

    const res = await requestJson("/api/external-agent/v1/tasks", {
      method: "POST",
      body: payload,
    });

    return toTaskView(res, {
      pagelensTaskId: String(req.pagelensTaskId || sourceTaskId),
      targetId: botId || agentId || "default",
      title: payload.title,
      cwd: req.cwd,
      status: "queued",
    });
  }

  async function status(ref) {
    const info = extractTaskRef(ref);
    if (!info.hubTaskId) {
      throw createHubError("BAD_ARGS", "Agent Home status requires hubTaskId");
    }
    const res = await requestJson(
      `/api/external-agent/v1/tasks/${encodeURIComponent(info.hubTaskId)}`,
      { method: "GET" },
    );
    return toTaskView(res, info);
  }

  async function send(ref, input = {}) {
    const info = extractTaskRef(ref);
    if (!info.hubTaskId) {
      throw createHubError("BAD_ARGS", "Agent Home send requires hubTaskId");
    }
    const text = typeof input === "string" ? input.trim() : String(input?.text || "").trim();
    if (!text) {
      throw createHubError("BAD_ARGS", "Agent Home send requires non-empty text");
    }
    if (PLK_TOKEN_RE.test(text)) {
      throw createHubError("BAD_ARGS", "Refusing to send raw PageLens plk_ token in task input");
    }
    const body = {
      text,
      ...(input && typeof input === "object" && input.inputId
        ? { inputId: String(input.inputId) }
        : {}),
    };
    const res = await requestJson(
      `/api/external-agent/v1/tasks/${encodeURIComponent(info.hubTaskId)}/input`,
      { method: "POST", body },
    );
    return toTaskView(res, { ...info, status: "running" });
  }

  async function cancel(ref, cancelOpts = {}) {
    const info = extractTaskRef(ref);
    if (!info.hubTaskId) {
      throw createHubError("BAD_ARGS", "Agent Home cancel requires hubTaskId");
    }
    if (cancelOpts?.stopRemote === false) {
      return toTaskView(
        { id: info.hubTaskId, status: "cancelled", summary: "Detached locally without cancelling remote task." },
        info,
      );
    }
    const res = await requestJson(
      `/api/external-agent/v1/tasks/${encodeURIComponent(info.hubTaskId)}/cancel`,
      {
        method: "POST",
        body: {
          reason: String(cancelOpts?.reason || "cancelled_by_pagelens"),
        },
      },
    );
    return toTaskView(res, { ...info, status: "cancelled" });
  }

  async function focus(refOrTarget = {}) {
    const webBase = getValidatedWebConsoleUrl();
    if (typeof refOrTarget === "string") {
      const id = refOrTarget.trim();
      return {
        ok: true,
        opened: id ? `${webBase}/tasks/${encodeURIComponent(id)}` : `${webBase}/`,
      };
    }
    const hubTaskId = String(refOrTarget?.hubTaskId || refOrTarget?.taskId || "").trim();
    const targetId = String(refOrTarget?.targetId || "").trim();
    if (hubTaskId) {
      return { ok: true, opened: `${webBase}/tasks/${encodeURIComponent(hubTaskId)}` };
    }
    if (targetId && targetId !== "default") {
      return { ok: true, opened: `${webBase}/bots/${encodeURIComponent(targetId)}` };
    }
    return { ok: true, opened: `${webBase}/` };
  }

  return {
    id: AGENT_HOME_ID,
    title: "Agent Home",
    kind: "task",
    transport: "http",
    capabilities,
    probe,
    discover,
    dispatch,
    status,
    send,
    cancel,
    focus,
    configure,
  };
}
