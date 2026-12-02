/**
 * 外部 Agent 的 per-agent token：只存 SHA-256 哈希；scope + origin 范围 + 过期 + 吊销。
 * 纯逻辑（crypto.subtle 在 SW / 页面 / Node 22 都有），存储见 token-store.js。
 */

import { BridgeError, ERROR_CODES } from "./protocol.js";
import { isUrlAllowed, isValidOriginPattern } from "./policy.js";

export const TOKEN_PREFIX = "plk_";
const TOKEN_RE = /^plk_[A-Za-z0-9_-]{43}$/;

export const AGENT_SCOPES = Object.freeze([
  "tabs:read",
  "tabs:manage",
  "page:read",
  "page:act",
  "page:js",
  "clipboard",
  "downloads",
  "upload",
  "cookies",
  "settings:read",
  "settings:write",
  "agent:delegate",
  "host:shell",
  "host:fs",
]);

export const SCOPE_LABELS = Object.freeze({
  "tabs:read": "列出标签",
  "tabs:manage": "打开/切换/导航标签",
  "page:read": "读页面、截图",
  "page:act": "点击、输入、粘贴",
  "page:js": "在页面执行 JS",
  clipboard: "写剪贴板",
  downloads: "下载",
  upload: "上传本机文件",
  cookies: "读写 cookie（高危，仅完全权限预设）",
  "settings:read": "读设置（非安全项）",
  "settings:write": "改设置（非安全项）",
  "agent:delegate": "委托扩展内 Agent",
  "host:shell": "本机命令（MCP 垫片）",
  "host:fs": "本机文件（MCP 垫片）",
});

/** agent:delegate 要等来源信任模型（P4）落地才开放，预设里都不含。cookies 只在 full 里。 */
export const SCOPE_PRESETS = Object.freeze({
  "read-only": Object.freeze(["tabs:read", "page:read"]),
  operate: Object.freeze(["tabs:read", "tabs:manage", "page:read", "page:act", "clipboard"]),
  full: Object.freeze(AGENT_SCOPES.filter((s) => s !== "agent:delegate")),
});

export const MAX_TOKEN_NAME = 40;

export const TASK_TOKEN_DEFAULT_TTL_MS = 10 * 60 * 1000;
export const TASK_TOKEN_MAX_TTL_MS = 60 * 60 * 1000;

/** Task Token 永不授予的高危 scope；仅允许 page:read / tabs:read 与显式 opt-in 的 page:act / tabs:manage */
export const TASK_TOKEN_FORBIDDEN_SCOPES = Object.freeze([
  "agent:delegate",
  "host:shell",
  "host:fs",
  "cookies",
  "settings:write",
  "upload",
  "downloads",
  "page:js",
  "clipboard",
]);
const TASK_FORBIDDEN_SET = new Set(TASK_TOKEN_FORBIDDEN_SCOPES);
const VALID_TAINTS = new Set(["clean", "data", "high"]);

function toHex(buf) {
  return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

function base64url(bytes) {
  let bin = "";
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

export function generateToken(randomBytes = (n) => crypto.getRandomValues(new Uint8Array(n))) {
  return `${TOKEN_PREFIX}${base64url(randomBytes(32))}`;
}

export function looksLikeToken(value) {
  return TOKEN_RE.test(String(value || ""));
}

export async function hashToken(token) {
  const data = new TextEncoder().encode(String(token || ""));
  return toHex(await crypto.subtle.digest("SHA-256", data));
}

export function normalizeScopes(raw) {
  const list = Array.isArray(raw) ? raw : [];
  return AGENT_SCOPES.filter((s) => list.includes(s));
}

export function normalizeTokenOrigins(raw) {
  const list = Array.isArray(raw) ? raw : typeof raw === "string" ? raw.split(/[\s,]+/) : [];
  const out = [];
  for (const item of list) {
    const value = String(item || "").trim().replace(/\/+$/, "");
    if (value && isValidOriginPattern(value) && !out.includes(value)) out.push(value);
  }
  return out;
}

export function normalizeTokenName(raw) {
  return String(raw || "")
    .replace(/[\u0000-\u001f]/g, "")
    .trim()
    .slice(0, MAX_TOKEN_NAME);
}

/** 安装器用名字做文件名（~/.pagelens/agents/<name>.token）。 */
export function tokenFileName(name) {
  const slug = String(name || "")
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, "-")
    .replace(/^-+|-+$/g, "");
  return slug || "agent";
}

function normalizeTaskBind(raw) {
  const src = raw && typeof raw === "object" ? raw : {};
  const win = src.windowId != null && Number.isInteger(Number(src.windowId)) ? Number(src.windowId) : null;
  const tabIds = Array.isArray(src.tabIds)
    ? [...new Set(src.tabIds.map(Number).filter((n) => Number.isInteger(n) && n >= 1))]
    : [];
  return {
    windowId: win,
    tabIds,
    allowNewTabs: src.allowNewTabs === true,
  };
}

export function normalizeTokenRecord(raw) {
  if (!raw || typeof raw !== "object") return null;
  const hash = String(raw.hash || "").toLowerCase();
  if (!/^[0-9a-f]{64}$/.test(hash)) return null;
  const num = (v) => (Number.isFinite(Number(v)) && v != null ? Number(v) : null);
  const kind = raw.kind === "task" ? "task" : "agent";
  const baseScopes = normalizeScopes(raw.scopes);
  const baseOrigins = normalizeTokenOrigins(raw.origins);
  const baseEgress = normalizeTokenOrigins(raw.egress);

  if (kind === "task") {
    const depth = Number.isInteger(Number(raw.delegationDepth)) && Number(raw.delegationDepth) >= 1
      ? Number(raw.delegationDepth)
      : 1;
    const maxCalls = Number.isInteger(Number(raw.maxCalls)) && Number(raw.maxCalls) > 0 ? Number(raw.maxCalls) : 200;
    const callCount = Number.isInteger(Number(raw.callCount)) && Number(raw.callCount) >= 0 ? Number(raw.callCount) : 0;
    const ttlMs = Number.isFinite(Number(raw.ttlMs)) && Number(raw.ttlMs) > 0
      ? Math.min(TASK_TOKEN_MAX_TTL_MS, Math.floor(Number(raw.ttlMs)))
      : TASK_TOKEN_DEFAULT_TTL_MS;
    return {
      id: String(raw.id || `ttok_${hash.slice(0, 12)}`),
      kind: "task",
      name: normalizeTokenName(raw.name) || "task",
      hash,
      scopes: baseScopes.filter((s) => !TASK_FORBIDDEN_SET.has(s)),
      origins: baseOrigins.filter((o) => o !== "*"),
      egress: baseEgress.filter((o) => o !== "*"),
      skipIrreversible: false,
      expiresAt: num(raw.expiresAt),
      absMaxAt: num(raw.absMaxAt),
      ttlMs,
      createdAt: num(raw.createdAt) ?? 0,
      revokedAt: num(raw.revokedAt),
      revokedReason: raw.revokedReason ? String(raw.revokedReason).slice(0, 120) : null,
      taskId: raw.taskId ? String(raw.taskId).trim().slice(0, 128) : null,
      correlationId: raw.correlationId ? String(raw.correlationId).trim().slice(0, 128) : null,
      hubId: raw.hubId ? String(raw.hubId).trim().slice(0, 48) : null,
      delegationDepth: depth,
      bind: normalizeTaskBind(raw.bind),
      taint: VALID_TAINTS.has(raw.taint) ? raw.taint : "data",
      capsule: raw.capsule && typeof raw.capsule === "object" && !Array.isArray(raw.capsule) ? raw.capsule : null,
      maxCalls,
      callCount,
      bootstrapNonce: raw.bootstrapNonce ? String(raw.bootstrapNonce).slice(0, 128) : null,
    };
  }

  return {
    id: String(raw.id || hash.slice(0, 12)),
    kind: "agent",
    name: normalizeTokenName(raw.name) || "agent",
    hash,
    scopes: baseScopes,
    origins: baseOrigins,
    egress: baseEgress,
    skipIrreversible: raw.skipIrreversible === true,
    expiresAt: num(raw.expiresAt),
    createdAt: num(raw.createdAt) ?? 0,
    revokedAt: num(raw.revokedAt),
  };
}

export function normalizeTokenList(raw) {
  return (Array.isArray(raw) ? raw : []).map(normalizeTokenRecord).filter(Boolean);
}

export function tokenState(record, now = Date.now()) {
  if (!record) return "missing";
  if (record.revokedAt != null) return "revoked";
  if (record.expiresAt != null && now >= record.expiresAt) return "expired";
  if (record.absMaxAt != null && now >= record.absMaxAt) return "expired";
  if (record.kind === "task" && record.maxCalls != null && (record.callCount || 0) >= record.maxCalls) return "exhausted";
  return "active";
}

export function hasActiveToken(records, now = Date.now()) {
  return normalizeTokenList(records).some((r) => tokenState(r, now) === "active");
}

/** 新建 token：返回只显示一次的明文与要存储的记录（不含明文）。 */
export async function createTokenRecord(
  { name, scopes, origins, egress, skipIrreversible = false, expiresAt = null } = {},
  { now = Date.now(), randomBytes, id } = {},
) {
  const cleanName = normalizeTokenName(name);
  if (!cleanName) throw new Error("token 名称不能为空。");
  const cleanScopes = normalizeScopes(scopes);
  if (!cleanScopes.length) throw new Error("至少选择一个 scope。");
  const token = generateToken(randomBytes);
  const hash = await hashToken(token);
  const record = normalizeTokenRecord({
    id: id || `tok_${hash.slice(0, 12)}`,
    name: cleanName,
    hash,
    scopes: cleanScopes,
    origins: normalizeTokenOrigins(origins),
    egress: normalizeTokenOrigins(egress),
    skipIrreversible: skipIrreversible === true,
    expiresAt,
    createdAt: now,
    revokedAt: null,
  });
  return { token, record };
}

/** 新建短期任务回调 Task Token：禁止 * origin、禁止高危 scope、强制 skipIrreversible=false、delegationDepth=1。 */
export async function createTaskTokenRecord(
  {
    taskId,
    correlationId = null,
    hubId = "external",
    windowId = null,
    tabIds = [],
    origins = [],
    egress = [],
    scopes = ["tabs:read", "page:read"],
    allowNewTabs = false,
    taint = "data",
    capsule = null,
    ttlMs = TASK_TOKEN_DEFAULT_TTL_MS,
    absMaxMs = TASK_TOKEN_MAX_TTL_MS,
    maxCalls = 200,
    bootstrapNonce = null,
    name = "",
  } = {},
  { now = Date.now(), randomBytes = (n) => crypto.getRandomValues(new Uint8Array(n)), id } = {},
) {
  const cleanTaskId = String(taskId || "").trim();
  if (!cleanTaskId) throw new BridgeError(ERROR_CODES.BAD_ARGS, "Task token 需要非空的 taskId。");

  const rawOriginList = Array.isArray(origins) ? origins : typeof origins === "string" ? origins.split(/[\s,]+/) : [];
  if (rawOriginList.some((o) => String(o || "").trim() === "*")) {
    throw new BridgeError(ERROR_CODES.BAD_ARGS, "Task token 禁止使用通配符 * origin。");
  }
  const rawEgressList = Array.isArray(egress) ? egress : typeof egress === "string" ? egress.split(/[\s,]+/) : [];
  if (rawEgressList.some((o) => String(o || "").trim() === "*")) {
    throw new BridgeError(ERROR_CODES.BAD_ARGS, "Task token 禁止使用通配符 * egress。");
  }

  const rawScopes = Array.isArray(scopes) ? scopes : [];
  const forbidden = rawScopes.filter((s) => TASK_FORBIDDEN_SET.has(s));
  if (forbidden.length) {
    throw new BridgeError(ERROR_CODES.SCOPE_DENIED, `Task token 禁止授予高危 scope：${forbidden.join(", ")}`, {
      details: { forbiddenScopes: forbidden },
    });
  }
  const cleanScopes = normalizeScopes(rawScopes).filter((s) => !TASK_FORBIDDEN_SET.has(s));
  if (!cleanScopes.length) {
    throw new BridgeError(ERROR_CODES.BAD_ARGS, "Task token 至少需要一个允许的 scope。");
  }

  const cleanAbsMaxMs = Math.min(TASK_TOKEN_MAX_TTL_MS, Math.max(1000, Math.floor(Number(absMaxMs) || TASK_TOKEN_MAX_TTL_MS)));
  const cleanTtlMs = Math.min(cleanAbsMaxMs, Math.max(1000, Math.floor(Number(ttlMs) || TASK_TOKEN_DEFAULT_TTL_MS)));
  const cleanMaxCalls = Math.max(1, Math.min(10000, Math.floor(Number(maxCalls) || 200)));

  const token = generateToken(randomBytes);
  const hash = await hashToken(token);
  const nonce = bootstrapNonce ? String(bootstrapNonce).slice(0, 128) : base64url(randomBytes(16));
  const cleanHub = String(hubId || "external").trim().slice(0, 48) || "external";

  const record = normalizeTokenRecord({
    id: id || `ttok_${hash.slice(0, 12)}`,
    kind: "task",
    name: normalizeTokenName(name || `task:${cleanHub}:${cleanTaskId}`),
    hash,
    scopes: cleanScopes,
    origins: normalizeTokenOrigins(rawOriginList),
    egress: normalizeTokenOrigins(rawEgressList),
    skipIrreversible: false,
    expiresAt: now + cleanTtlMs,
    absMaxAt: now + cleanAbsMaxMs,
    ttlMs: cleanTtlMs,
    createdAt: now,
    revokedAt: null,
    revokedReason: null,
    taskId: cleanTaskId,
    correlationId: correlationId ? String(correlationId).trim().slice(0, 128) : null,
    hubId: cleanHub,
    delegationDepth: 1,
    bind: {
      windowId: windowId != null && Number.isInteger(Number(windowId)) ? Number(windowId) : null,
      tabIds: Array.isArray(tabIds) ? tabIds : [],
      allowNewTabs: allowNewTabs === true,
    },
    taint: VALID_TAINTS.has(taint) ? taint : "data",
    capsule: capsule && typeof capsule === "object" && !Array.isArray(capsule) ? structuredClone(capsule) : null,
    maxCalls: cleanMaxCalls,
    callCount: 0,
    bootstrapNonce: nonce,
  });

  return { token, record };
}

/** 给 UI / hello 用的公开信息（无哈希）。 */
export function publicTokenInfo(record, now = Date.now()) {
  if (!record) return null;
  const { hash: _hash, ...rest } = record;
  return { ...rest, state: tokenState(record, now) };
}

/** 校验明文 token；失败抛 UNAUTHORIZED（不区分“格式错/不存在”，避免枚举）。 */
export async function verifyToken(records, token, now = Date.now()) {
  const plain = String(token || "");
  if (!plain) {
    throw new BridgeError(ERROR_CODES.UNAUTHORIZED, "缺少 token。", {
      hint: "在 PageLens 设置 → 外部 Agent 创建 token，并通过 PAGELENS_TOKEN 或 --token-file 传给 MCP 垫片。",
    });
  }
  if (!looksLikeToken(plain)) throw new BridgeError(ERROR_CODES.UNAUTHORIZED, "token 无效。");
  const hash = await hashToken(plain);
  const record = normalizeTokenList(records).find((r) => r.hash === hash);
  const state = tokenState(record, now);
  if (state === "missing") throw new BridgeError(ERROR_CODES.UNAUTHORIZED, "token 无效。");
  if (state === "revoked") throw new BridgeError(ERROR_CODES.UNAUTHORIZED, `token「${record.name}」已吊销。`);
  if (state === "expired") throw new BridgeError(ERROR_CODES.UNAUTHORIZED, `token「${record.name}」已过期。`);
  if (state === "exhausted") throw new BridgeError(ERROR_CODES.UNAUTHORIZED, `token「${record.name}」已达最大调用次数上限。`);
  return record;
}

export function scopeAllows(record, scope) {
  return Boolean(scope) && Array.isArray(record?.scopes) && record.scopes.includes(scope);
}

export function requireScope(record, scope, tool) {
  if (scopeAllows(record, scope)) return;
  throw new BridgeError(ERROR_CODES.SCOPE_DENIED, `token「${record?.name || "?"}」没有 ${scope || "(未声明)"} 权限，不能调用 ${tool}。`, {
    hint: "在 PageLens 设置 → 外部 Agent 新建一个 scope 更大的 token。",
    details: { scope: scope || null, tool },
  });
}

export function tokenUrlAllowed(record, url) {
  return isUrlAllowed(url, record?.origins || []);
}
