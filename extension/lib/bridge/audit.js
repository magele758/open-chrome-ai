/**
 * 外部 Agent 调用的持久审计：IndexedDB（pagelens-data / agentAuditLog），滚动保留 AUDIT_CAP 条。
 * 只记参数摘要：正文/代码/输入值只留长度，密钥类整项隐藏，URL 去掉 query 与 hash。
 */

import { idbGet, idbSet } from "../idb-kv.js";

export const AUDIT_KEY = "agentAuditLog";
export const AUDIT_CAP = 2000;
export const DELEGATION_AUDIT_KEY = "agentDelegationLog";
export const DELEGATION_AUDIT_CAP = 1000;
const MAX_STR = 120;
const MAX_PAYLOAD_HEAD = 200;
const PLK_TOKEN_RE = /(?<![A-Za-z0-9_-])plk_[A-Za-z0-9_-]{16,}(?![A-Za-z0-9_-])/g;

const SECRET_KEY = /token|secret|password|passwd|api.?key|cookie|auth/i;
const SHOWN_STRING_KEYS = new Set(["selector", "editorSelector", "titleSelector", "query", "url", "jobId", "tool", "key", "platform"]);

function stripUrl(value) {
  try {
    const u = new URL(value);
    return `${u.origin}${u.pathname}`;
  } catch {
    return value;
  }
}

function summarizeValue(key, value, depth) {
  if (value == null || typeof value === "number" || typeof value === "boolean") return value ?? null;
  if (SECRET_KEY.test(key)) return "[redacted]";
  if (typeof value === "string") {
    if (!SHOWN_STRING_KEYS.has(key)) return `[${value.length} chars]`;
    const shown = key === "url" ? stripUrl(value) : value;
    return shown.length > MAX_STR ? `${shown.slice(0, MAX_STR)}…` : shown;
  }
  if (Array.isArray(value)) return `[${value.length} items]`;
  if (typeof value === "object") {
    if (depth >= 1) return "[object]";
    return summarizeArgs(value, depth + 1);
  }
  return `[${typeof value}]`;
}

export function summarizeArgs(args, depth = 0) {
  if (!args || typeof args !== "object" || Array.isArray(args)) return {};
  const out = {};
  for (const [key, value] of Object.entries(args)) out[key] = summarizeValue(key, value, depth);
  return out;
}

export function originOfUrl(url) {
  try {
    const u = new URL(String(url || ""));
    return u.origin === "null" ? `${u.protocol}//` : u.origin;
  } catch {
    return null;
  }
}

export function auditEntry({ ts, agent, agentId, sessionId, tool, origin, args, ok, code, confirmed = false, irreversible = null, optOut = false, ms }) {
  return {
    ts,
    agent: agent || "unknown",
    agentId: agentId || null,
    sessionId: sessionId || null,
    tool: String(tool || ""),
    origin: origin || null,
    argsSummary: summarizeArgs(args),
    ok: Boolean(ok),
    code: code || null,
    confirmed: Boolean(confirmed),
    ...(irreversible ? { irreversible: String(irreversible) } : {}),
    ...(optOut ? { optOut: true } : {}),
    ...(ms != null ? { ms } : {}),
  };
}

/**
 * 内存镜像 + 串行写回。SW 随时可能被回收，所以每次追加都尽快落盘；写入中又有新条目时合并成下一次写。
 */
export function createAuditLog({ cap = AUDIT_CAP, load = () => idbGet(AUDIT_KEY), save = (v) => idbSet(AUDIT_KEY, v) } = {}) {
  let entries = null;
  let loading = null;
  let writing = null;
  let dirty = false;

  async function ensure() {
    if (entries) return entries;
    loading ||= Promise.resolve()
      .then(load)
      .then((v) => {
        const prior = Array.isArray(v) ? v : [];
        entries = [...prior, ...(entries || [])].slice(-cap);
        return entries;
      })
      .catch(() => (entries ||= []));
    return loading;
  }

  function flush() {
    if (writing) {
      dirty = true;
      return writing;
    }
    writing = Promise.resolve()
      .then(() => save(entries.slice()))
      .catch(() => false)
      .finally(() => {
        writing = null;
        if (dirty) {
          dirty = false;
          flush();
        }
      });
    return writing;
  }

  return {
    async append(entry) {
      await ensure();
      entries.push(entry);
      if (entries.length > cap) entries.splice(0, entries.length - cap);
      await flush();
    },
    async list({ agentId, limit = 50 } = {}) {
      await ensure();
      const n = Math.max(1, Math.min(Number(limit) || 50, cap));
      const filtered = agentId ? entries.filter((e) => e.agentId === agentId) : entries;
      return filtered.slice(-n).reverse();
    },
    async clear() {
      await ensure();
      entries.length = 0;
      await flush();
    },
    async whenIdle() {
      while (writing) await writing;
    },
  };
}

let shared = null;
export function getAuditLog() {
  shared ||= createAuditLog();
  return shared;
}

// ---- Outbound / Bidirectional External Agent Delegation Audit Log ----

function sanitizeAuditText(raw, maxLen = MAX_PAYLOAD_HEAD) {
  const s = String(raw ?? "").replace(PLK_TOKEN_RE, "[redacted]");
  return s.length > maxLen ? `${s.slice(0, maxLen)}…` : s;
}

function summarizeAttachments(raw) {
  if (!Array.isArray(raw)) return [];
  return raw.slice(0, 20).map((a) => {
    if (typeof a === "string") return { kind: sanitizeAuditText(a, 40) };
    if (!a || typeof a !== "object") return { kind: "unknown" };
    return {
      kind: String(a.kind || "unknown").slice(0, 40),
      ...(a.origin ? { origin: String(a.origin).slice(0, 120) } : {}),
      ...(a.trust ? { trust: String(a.trust).slice(0, 24) } : {}),
      ...(Number.isFinite(Number(a.bytes)) ? { bytes: Number(a.bytes) } : {}),
      ...(a.injection ? { injection: true } : {}),
    };
  });
}

function summarizeInjection(raw) {
  if (!raw) return null;
  if (raw === true) return { detected: true };
  if (typeof raw === "object") {
    return {
      ...(raw.match ? { match: sanitizeAuditText(raw.match, 80) } : {}),
      ...(raw.excerpt ? { excerpt: sanitizeAuditText(raw.excerpt, 120) } : {}),
    };
  }
  return { match: sanitizeAuditText(raw, 80) };
}

export function delegationAuditEntry({
  ts = Date.now(),
  direction = "outbound",
  hub = "",
  taskId = null,
  correlationId = null,
  depth = 0,
  principal = "user",
  mode = "explicit",
  decision = "allow",
  decidedBy = "user",
  payloadDigest = null,
  payloadChars = 0,
  payloadHead = "",
  attachments = [],
  taint = "clean",
  injection = null,
  tokenId = null,
  revokedReason = null,
  ok = true,
  code = null,
  ms = null,
} = {}) {
  return {
    ts: Number.isFinite(Number(ts)) ? Number(ts) : Date.now(),
    direction: String(direction || "outbound"),
    hub: String(hub || ""),
    taskId: taskId ? String(taskId) : null,
    correlationId: correlationId ? String(correlationId) : null,
    depth: Number.isInteger(Number(depth)) ? Number(depth) : 0,
    principal: String(principal || "user"),
    mode: String(mode || "explicit"),
    decision: String(decision || "allow"),
    decidedBy: String(decidedBy || "user"),
    payloadDigest: payloadDigest ? String(payloadDigest).slice(0, 128) : null,
    payloadChars: Number.isFinite(Number(payloadChars)) ? Math.max(0, Math.floor(Number(payloadChars))) : 0,
    payloadHead: sanitizeAuditText(payloadHead, MAX_PAYLOAD_HEAD),
    attachments: summarizeAttachments(attachments),
    taint: String(taint || "clean"),
    injection: summarizeInjection(injection),
    tokenId: tokenId ? String(tokenId) : null,
    revokedReason: revokedReason ? sanitizeAuditText(revokedReason, 120) : null,
    ok: Boolean(ok),
    code: code ? String(code) : null,
    ...(ms != null ? { ms: Number(ms) } : {}),
  };
}

/**
 * 外部 Agent 委派专用持久审计日志（agentDelegationLog，上限 1000 条）。
 * 复用 createAuditLog 的内存镜像 + 串行落盘引擎；支持传 IndexedDB 默认、{ load, save, cap }、或 storage({ get, set }) 适配器。
 */
export function createDelegationAuditLog(storageOrOpts = {}) {
  let cap = DELEGATION_AUDIT_CAP;
  let load = () => idbGet(DELEGATION_AUDIT_KEY);
  let save = (v) => idbSet(DELEGATION_AUDIT_KEY, v);

  if (storageOrOpts && typeof storageOrOpts === "object") {
    if (Number.isInteger(storageOrOpts.cap) && storageOrOpts.cap > 0) cap = storageOrOpts.cap;
    if (typeof storageOrOpts.load === "function" || typeof storageOrOpts.save === "function") {
      if (typeof storageOrOpts.load === "function") load = storageOrOpts.load;
      if (typeof storageOrOpts.save === "function") save = storageOrOpts.save;
    } else if (typeof storageOrOpts.get === "function" && typeof storageOrOpts.set === "function") {
      const store = storageOrOpts;
      load = async () => (await store.get(DELEGATION_AUDIT_KEY))?.[DELEGATION_AUDIT_KEY];
      save = async (v) => {
        await store.set({ [DELEGATION_AUDIT_KEY]: v });
        return true;
      };
    }
  }

  const engine = createAuditLog({ cap, load, save });

  return {
    async append(entry) {
      return engine.append(delegationAuditEntry(entry));
    },
    async list({ hub, direction, taskId, correlationId, decision, limit = 50 } = {}) {
      const all = await engine.list({ limit: cap });
      const n = Math.max(1, Math.min(Number(limit) || 50, cap));
      const filtered = all.filter((e) => {
        if (hub && e.hub !== hub) return false;
        if (direction && e.direction !== direction) return false;
        if (taskId && e.taskId !== taskId) return false;
        if (correlationId && e.correlationId !== correlationId) return false;
        if (decision && e.decision !== decision) return false;
        return true;
      });
      return filtered.slice(0, n);
    },
    clear: () => engine.clear(),
    whenIdle: () => engine.whenIdle(),
  };
}

let sharedDelegation = null;
export function getDelegationAuditLog() {
  sharedDelegation ||= createDelegationAuditLog();
  return sharedDelegation;
}
