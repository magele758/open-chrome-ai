/**
 * Shared protocol constants, error types, and normalization helpers for the
 * PageLens External Agent Hub (Native Host core).
 */

export const HUB_PROTOCOL = 1;
export const MAX_INLINE_BYTES = 512 * 1024;
export const MAX_NATIVE_FRAME_BYTES = 1024 * 1024;
export const PAYLOAD_TTL_MS = 24 * 60 * 60 * 1000;

export const HUB_IDS = Object.freeze(["opc-os", "agent-home", "herdr", "orca"]);

export const TASK_STATUSES = Object.freeze([
  "queued",
  "running",
  "waiting_input",
  "waiting_approval",
  "completed",
  "failed",
  "cancelled",
  "unknown",
]);

const TASK_STATUS_SET = new Set(TASK_STATUSES);

export const TERMINAL_STATUSES = new Set(["completed", "failed", "cancelled"]);

export const HUB_ERROR_CODES = Object.freeze({
  HUB_UNAVAILABLE: "HUB_UNAVAILABLE",
  HUB_NOT_FOUND: "HUB_NOT_FOUND",
  TARGET_NOT_FOUND: "TARGET_NOT_FOUND",
  CAPABILITY_UNSUPPORTED: "CAPABILITY_UNSUPPORTED",
  UNMANAGED_TARGET: "UNMANAGED_TARGET",
  BLOCKED_NEEDS_USER: "BLOCKED_NEEDS_USER",
  PAYLOAD_TOO_LARGE: "PAYLOAD_TOO_LARGE",
  BAD_ARGS: "BAD_ARGS",
  INVALID_ENDPOINT: "INVALID_ENDPOINT",
  DELEGATION_LOOP: "DELEGATION_LOOP",
  REENTRANT_DELEGATION: "REENTRANT_DELEGATION",
  TASK_SCOPE_VIOLATION: "TASK_SCOPE_VIOLATION",
  EGRESS_BLOCKED: "EGRESS_BLOCKED",
  CONFIRMATION_REQUIRED: "CONFIRMATION_REQUIRED",
  TIMEOUT: "TIMEOUT",
});

const PROFILE_MARKER_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/;

export class HubError extends Error {
  constructor(codeOrSpec, message, opts = {}) {
    let code;
    let msg;
    let retryable = false;
    let hint;
    let details;

    if (codeOrSpec && typeof codeOrSpec === "object") {
      code = String(codeOrSpec.code || HUB_ERROR_CODES.HUB_UNAVAILABLE);
      msg = String(codeOrSpec.message || code);
      retryable = Boolean(codeOrSpec.retryable);
      hint = codeOrSpec.hint !== undefined ? String(codeOrSpec.hint) : undefined;
      details = codeOrSpec.details;
    } else {
      code = String(codeOrSpec || HUB_ERROR_CODES.HUB_UNAVAILABLE);
      msg = String(message || code);
      retryable = Boolean(opts?.retryable);
      hint = opts?.hint !== undefined ? String(opts.hint) : undefined;
      details = opts?.details;
    }

    super(msg);
    this.name = "HubError";
    this.code = code;
    this.retryable = retryable;
    if (hint !== undefined) this.hint = hint;
    if (details !== undefined) this.details = details;
  }

  toJSON() {
    return {
      code: this.code,
      message: this.message,
      retryable: this.retryable,
      ...(this.hint !== undefined ? { hint: this.hint } : {}),
      ...(this.details !== undefined ? { details: this.details } : {}),
    };
  }
}

export function serializeHubError(err, fallbackCode = HUB_ERROR_CODES.HUB_UNAVAILABLE) {
  if (!err) {
    return { code: fallbackCode, message: "Unknown error", retryable: false };
  }
  if (err instanceof HubError) {
    return err.toJSON();
  }
  if (typeof err === "object") {
    const code = typeof err.code === "string" && err.code.trim() ? err.code.trim() : fallbackCode;
    const message = typeof err.message === "string" && err.message ? err.message : String(err.error || code);
    const retryable = Boolean(err.retryable);
    const out = { code, message, retryable };
    if (err.hint !== undefined && err.hint !== null && String(err.hint) !== "") {
      out.hint = String(err.hint);
    }
    if (err.details !== undefined) {
      out.details = err.details;
    }
    return out;
  }
  return { code: fallbackCode, message: String(err), retryable: false };
}

/**
 * Compute UTF-8 byte length of a string, binary view, or JSON-serializable object.
 */
export function utf8ByteLength(obj) {
  if (obj === undefined) return 0;
  if (Buffer.isBuffer(obj)) return obj.length;
  if (ArrayBuffer.isView(obj)) return obj.byteLength;
  if (obj instanceof ArrayBuffer) return obj.byteLength;
  if (typeof obj === "string") return Buffer.byteLength(obj, "utf8");
  const json = JSON.stringify(obj);
  if (typeof json !== "string") return 0;
  return Buffer.byteLength(json, "utf8");
}

export function isValidProfileMarker(s) {
  return typeof s === "string" && PROFILE_MARKER_RE.test(s);
}

function normalizeArtifacts(rawArtifacts) {
  if (!Array.isArray(rawArtifacts)) return [];
  const out = [];
  for (const item of rawArtifacts) {
    if (!item || typeof item !== "object") continue;
    const entry = {
      kind: String(item.kind || "file"),
      label: String(item.label || item.path || item.url || "artifact"),
    };
    if (item.path !== undefined && item.path !== null && String(item.path) !== "") {
      entry.path = String(item.path);
    }
    if (item.url !== undefined && item.url !== null && String(item.url) !== "") {
      entry.url = String(item.url);
    }
    if (item.summary !== undefined && item.summary !== null && String(item.summary) !== "") {
      entry.summary = String(item.summary);
    }
    out.push(entry);
  }
  return out;
}

function normalizeBlocked(rawBlocked) {
  if (!rawBlocked || typeof rawBlocked !== "object") return null;
  return {
    kind: String(rawBlocked.kind || "unknown"),
    msg: String(rawBlocked.msg || rawBlocked.message || ""),
    app: rawBlocked.app !== undefined && rawBlocked.app !== null ? String(rawBlocked.app) : "",
  };
}

export function normalizeTaskView(raw) {
  const src = raw && typeof raw === "object" ? raw : {};
  const rawStatus = typeof src.status === "string" ? src.status.trim() : "";
  const status = TASK_STATUS_SET.has(rawStatus) ? rawStatus : "unknown";

  const view = {
    hubId: src.hubId != null ? String(src.hubId) : "",
    pagelensTaskId: src.pagelensTaskId != null ? String(src.pagelensTaskId) : "",
    hubTaskId: src.hubTaskId != null ? String(src.hubTaskId) : "",
    targetId: src.targetId != null ? String(src.targetId) : "",
    title: src.title != null ? String(src.title) : "",
    status,
    blocked: normalizeBlocked(src.blocked),
    artifacts: normalizeArtifacts(src.artifacts),
  };

  if (src.providerStatus !== undefined && src.providerStatus !== null) {
    view.providerStatus = String(src.providerStatus);
  }
  if (src.phase !== undefined && src.phase !== null) {
    view.phase = String(src.phase);
  }
  if (src.summary !== undefined && src.summary !== null) {
    view.summary = String(src.summary);
  }
  if (src.waitingPrompt !== undefined && src.waitingPrompt !== null) {
    view.waitingPrompt = String(src.waitingPrompt);
  }
  if (src.cwd !== undefined && src.cwd !== null) {
    view.cwd = String(src.cwd);
  }
  if (typeof src.managed === "boolean") {
    view.managed = src.managed;
  }
  if (typeof src.createdAt === "number" && Number.isFinite(src.createdAt)) {
    view.createdAt = src.createdAt;
  }
  if (typeof src.updatedAt === "number" && Number.isFinite(src.updatedAt)) {
    view.updatedAt = src.updatedAt;
  }
  if (src.focusTarget !== undefined && src.focusTarget !== null) {
    view.focusTarget = typeof src.focusTarget === "object" ? { ...src.focusTarget } : String(src.focusTarget);
  }
  if (src.error !== undefined && src.error !== null) {
    view.error = serializeHubError(src.error);
  }
  if (typeof src.detached === "boolean") {
    view.detached = src.detached;
  }
  if (typeof src.historyGap === "boolean") {
    view.historyGap = src.historyGap;
  }
  if (src.meta && typeof src.meta === "object") {
    view.meta = { ...src.meta };
  }

  return view;
}

export function normalizeTarget(raw) {
  const src = raw && typeof raw === "object" ? raw : {};
  const target = {
    hubId: src.hubId != null ? String(src.hubId) : "",
    targetId: src.targetId != null ? String(src.targetId) : "",
    title: src.title != null ? String(src.title) : src.targetId != null ? String(src.targetId) : "",
    kind: src.kind != null ? String(src.kind) : "agent",
    status: src.status != null ? String(src.status) : "unknown",
    accepts: Array.isArray(src.accepts) ? src.accepts.map((v) => String(v)) : [],
  };

  if (typeof src.managed === "boolean") {
    target.managed = src.managed;
  }
  if (typeof src.yolo === "boolean") {
    target.yolo = src.yolo;
  }
  if (src.cwd !== undefined && src.cwd !== null) {
    target.cwd = String(src.cwd);
  }
  if (src.where !== undefined && src.where !== null) {
    target.where = String(src.where);
  }
  if (src.meta && typeof src.meta === "object") {
    target.meta = { ...src.meta };
  }

  return target;
}
