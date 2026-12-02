/**
 * Service Worker 侧 External Agent Hub 统一控制器（pl.hub.* 运行时 API）。
 *
 * 职责：
 * - 统一复用 savedTabGroupsProfileMarker 作为 Chrome Profile 身份标识
 * - 处理同扩展来源（sender.id === runtime.id）的 pl.hub.* 消息
 * - 出站委派前构建脱敏 ContextEnvelope，>512 KiB 文本/截图自动分片上传为 payloadRef
 * - 按需签发短期 Task Token（kind: "task"），只通过 out-of-band callbackAuth 传递，绝不写入提示词或日志
 * - 取消或终态事件自动吊销 Task Token 并释放借用的标签租约
 * - 记录 agentDelegationLog 委派审计日志
 * - 仅在 waiting_input / waiting_approval / completed 且侧栏未在看该任务、且已授 notifications 权限时发单次桌面通知
 * - 注册 1 分钟 chrome.alarms 兜底唤醒（HUB_ALARM_NAME）
 */

import {
  TASK_TOKEN_FORBIDDEN_SCOPES,
  generateToken,
  hashToken,
  normalizeScopes,
  normalizeTokenOrigins,
} from "../bridge/auth.js";
import { getBridge } from "../bridge/index.js";
import {
  HUB_ALARM_NAME,
  HUB_CONFIG_KEY,
  HUB_TASKS_KEY,
  HubPortError,
  MAX_INLINE_BYTES,
  createHubPort,
  toHubError,
  utf8ByteLength,
} from "./port.js";

export const PROFILE_MARKER_KEY = "savedTabGroupsProfileMarker";
export const HUB_STATUS_KEY = "pagelensHubStatus";
export const TASK_TOKENS_KEY = "agentTaskTokens";
export const DELEGATION_AUDIT_KEY = "agentDelegationLog";

export const DEFAULT_HUB_CONFIG = Object.freeze({
  defaultHub: "opc-os",
  repoMappings: Object.freeze([]),
  hubEndpoints: Object.freeze({}),
});

export const TERMINAL_TASK_STATUSES = Object.freeze(new Set(["completed", "failed", "cancelled"]));
export const NOTIFY_TASK_STATUSES = Object.freeze(new Set(["waiting_input", "waiting_approval", "completed"]));

const FALLBACK_FORBIDDEN_TASK_SCOPES = new Set(TASK_TOKEN_FORBIDDEN_SCOPES);

const DEFAULT_CALLBACK_SCOPES = Object.freeze(["tabs:read", "page:read"]);
const UUID_RE = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i;
const MAX_STORED_TASKS = 200;
const DELEGATION_AUDIT_CAP = 1000;
const DEFAULT_TASK_TOKEN_TTL_MS = 10 * 60 * 1000;
const DEFAULT_TASK_TOKEN_ABS_MAX_MS = 60 * 60 * 1000;

const BIDI_AND_CTRL_RE = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F\u200B-\u200D\u202A-\u202E\u2066-\u2069\uFEFF]/g;

function isLoopbackHost(hostname) {
  const h = String(hostname || "").toLowerCase();
  return h === "127.0.0.1" || h === "localhost" || h === "::1" || h === "[::1]";
}

function validateLoopbackEndpoint(rawUrl) {
  const s = String(rawUrl || "").trim();
  if (!s) return "";
  let parsed;
  try {
    parsed = new URL(s);
  } catch {
    throw new HubPortError("INVALID_ENDPOINT", `无效的 Hub 地址：${s}`, { retryable: false });
  }
  if (!["http:", "https:"].includes(parsed.protocol)) {
    throw new HubPortError("INVALID_ENDPOINT", `Hub 地址只允许 http(s)：${s}`, { retryable: false });
  }
  if (parsed.username || parsed.password) {
    throw new HubPortError("INVALID_ENDPOINT", "Hub 地址不允许包含用户名或密码。", { retryable: false });
  }
  if (!isLoopbackHost(parsed.hostname)) {
    throw new HubPortError("INVALID_ENDPOINT", `Hub 地址必须是本机回环地址（127.0.0.1 / localhost / [::1]）：${s}`, {
      retryable: false,
    });
  }
  return s.replace(/\/+$/, "");
}

export function normalizeHubConfig(raw = {}) {
  const src = raw && typeof raw === "object" ? raw : {};
  const defaultHub = String(src.defaultHub || DEFAULT_HUB_CONFIG.defaultHub).trim() || "opc-os";
  const repoMappings = Array.isArray(src.repoMappings)
    ? src.repoMappings
        .map((item) => {
          if (!item || typeof item !== "object") return null;
          const pattern = String(
            item.pattern || item.urlPattern || item.urlPrefix || item.prefix || item.origin || item.url || "",
          ).trim();
          const cwd = String(item.cwd || item.repoPath || item.repo || item.path || "").trim();
          const hubId = item.hubId ? String(item.hubId).trim() : undefined;
          if (!pattern || !cwd) return null;
          return { pattern, cwd, ...(hubId ? { hubId } : {}) };
        })
        .filter(Boolean)
    : [];
  const hubEndpoints = {};
  if (src.hubEndpoints && typeof src.hubEndpoints === "object" && !Array.isArray(src.hubEndpoints)) {
    for (const [k, v] of Object.entries(src.hubEndpoints)) {
      const hubId = String(k || "").trim();
      const val = String(v || "").trim();
      if (!hubId || !val) continue;
      hubEndpoints[hubId] = validateLoopbackEndpoint(val);
    }
  }
  return { defaultHub, repoMappings, hubEndpoints };
}

export async function getOrCreateProfileMarker(storageLocal = globalThis.chrome?.storage?.local) {
  if (!storageLocal || typeof storageLocal.get !== "function") {
    return crypto.randomUUID();
  }
  const readOrCreate = async () => {
    const data = await storageLocal.get(PROFILE_MARKER_KEY);
    const existing = data?.[PROFILE_MARKER_KEY];
    if (typeof existing === "string" && UUID_RE.test(existing)) return existing;
    const created = crypto.randomUUID();
    await storageLocal.set({ [PROFILE_MARKER_KEY]: created });
    return created;
  };
  if (globalThis.navigator?.locks && storageLocal === globalThis.chrome?.storage?.local) {
    return globalThis.navigator.locks.request(PROFILE_MARKER_KEY, readOrCreate);
  }
  return readOrCreate();
}

function originOfUrl(url) {
  try {
    const u = new URL(String(url || ""));
    if (u.protocol === "http:" || u.protocol === "https:") return u.origin;
    return "";
  } catch {
    return "";
  }
}

function extractDataUrlMime(dataUrl) {
  const m = String(dataUrl || "").match(/^data:([^;,]+)[;,]/i);
  return m ? m[1].toLowerCase() : "image/png";
}

function summarizeTitle(task) {
  const line = String(task || "")
    .replace(/\s+/g, " ")
    .trim();
  return line.length > 48 ? `${line.slice(0, 48)}…` : line || "外部任务";
}

async function sha256Hex(text) {
  const data = new TextEncoder().encode(String(text || ""));
  const buf = await crypto.subtle.digest("SHA-256", data);
  return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

// ---- Standalone fallbacks (used before security-trust modules are merged) ----

function fallbackStripSensitiveUrl(url) {
  const raw = String(url || "").trim();
  if (!raw) return "";
  try {
    const u = new URL(raw);
    if (!["http:", "https:"].includes(u.protocol)) return "";
    return `${u.origin}${u.pathname}`;
  } catch {
    return "";
  }
}

function fallbackRedactForEgress(text) {
  let out = String(text ?? "");
  const counts = new Map();
  const hit = (type) => counts.set(type, (counts.get(type) || 0) + 1);
  const rules = [
    ["private_key", /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g, "[REDACTED_PRIVATE_KEY]"],
    ["pagelens_token", /\bplk_[A-Za-z0-9_-]{43}\b/g, "[REDACTED_PAGELENS_TOKEN]"],
    ["api_key", /\b(?:sk-[A-Za-z0-9_-]{16,}|gh[po]_[A-Za-z0-9_]{20,}|github_pat_[A-Za-z0-9_]{20,}|AKIA[0-9A-Z]{16}|xox[abp]-[A-Za-z0-9-]+|AIza[0-9A-Za-z_-]{35})\b/g, "[REDACTED_SECRET]"],
    ["bearer", /\bBearer\s+[A-Za-z0-9._~+/=-]{8,}/gi, "Bearer [REDACTED]"],
    ["kv_secret", /\b(password|passwd|secret|api_key|token)\s*([:=])\s*([^\s"',;]+)/gi, "$1$2[REDACTED]"],
    ["home_path", /(?:\/Users\/|\/home\/)[^/\s"'`]+\//g, "~/"],
  ];
  for (const [type, re, repl] of rules) {
    out = out.replace(re, (...args) => {
      hit(type);
      if (typeof repl === "string" && repl.includes("$1")) {
        return `${args[1]}${args[2]}[REDACTED]`;
      }
      return repl;
    });
  }
  const redactions = [...counts.entries()].map(([type, count]) => ({ type, count }));
  const totalRedactions = redactions.reduce((sum, r) => sum + r.count, 0);
  return { text: out, redactions, totalRedactions };
}

function fallbackBuildContextEnvelope({
  goal,
  page,
  selection,
  chatRef,
  pageText,
  screenshotRef,
  history,
  include = {},
  taint = "clean",
  principal = "user",
  correlationId,
  delegationDepth = 1,
  callbackHandle,
} = {}) {
  if (page?.incognito === true && (include.pageText || include.screenshot || selection || pageText || screenshotRef)) {
    throw new HubPortError("EGRESS_BLOCKED", "无痕窗口页面内容禁止外发到外部 Agent。", { retryable: false });
  }
  const redactionMap = new Map();
  const mergeRedactions = (list) => {
    for (const r of list || []) {
      redactionMap.set(r.type, (redactionMap.get(r.type) || 0) + r.count);
    }
  };
  const cleanGoal = fallbackRedactForEgress(String(goal || ""));
  mergeRedactions(cleanGoal.redactions);

  const safePage =
    page && typeof page === "object" && !page.incognito
      ? {
          url: fallbackStripSensitiveUrl(page.url),
          title: fallbackRedactForEgress(String(page.title || "")).text.slice(0, 300),
          origin: originOfUrl(page.url) || String(page.origin || ""),
        }
      : null;

  const attachments = [];
  if (selection) {
    const cleanSel = fallbackRedactForEgress(String(selection));
    mergeRedactions(cleanSel.redactions);
    attachments.push({
      kind: "selection",
      origin: safePage?.origin || "",
      trust: "untrusted",
      injection: null,
      bytes: utf8ByteLength(cleanSel.text),
      text: cleanSel.text,
    });
  }
  if (include.pageText === true && pageText != null && pageText !== "") {
    if (typeof pageText === "object" && (pageText.payloadRef || pageText.path || pageText.sha256)) {
      const refObj = pageText.payloadRef || pageText;
      attachments.push({
        kind: "page_text",
        origin: safePage?.origin || "",
        trust: "untrusted",
        injection: null,
        bytes: Number(refObj.bytes) || 0,
        ref: refObj,
      });
    } else if (typeof pageText === "string" && pageText.length > 0) {
      const cleanText = fallbackRedactForEgress(pageText);
      mergeRedactions(cleanText.redactions);
      attachments.push({
        kind: "page_text",
        origin: safePage?.origin || "",
        trust: "untrusted",
        injection: null,
        bytes: utf8ByteLength(cleanText.text),
        text: cleanText.text,
      });
    }
  }
  if (include.screenshot === true && screenshotRef) {
    attachments.push({
      kind: "screenshot",
      origin: safePage?.origin || "",
      trust: "untrusted",
      injection: null,
      bytes: Number(screenshotRef.bytes) || 0,
      ref: screenshotRef,
    });
  }
  if (include.history === true && Array.isArray(history) && history.length > 0) {
    const safeHistory = history.slice(-12).map((item) => {
      const cleaned = fallbackRedactForEgress(typeof item === "string" ? item : String(item?.content || ""));
      mergeRedactions(cleaned.redactions);
      return {
        role: typeof item === "object" && item?.role ? String(item.role) : "user",
        content: cleaned.text,
      };
    });
    attachments.push({
      kind: "history",
      origin: "pagelens:chat",
      trust: "mixed",
      injection: null,
      bytes: utf8ByteLength(safeHistory),
      items: safeHistory,
    });
  }

  return {
    envelope: {
      version: 1,
      correlationId: correlationId || crypto.randomUUID(),
      delegationDepth,
      principal,
      taint,
      goal: cleanGoal.text,
      page: safePage,
      ...(chatRef ? { chatRef } : {}),
      ...(callbackHandle ? { callbackHandle } : {}),
      attachments,
    },
    redactions: [...redactionMap.entries()].map(([type, count]) => ({ type, count })),
    warnings: [],
    hasInjection: false,
  };
}

function fallbackSanitizeInboundHubOutput(raw, { hubId = "external", maxChars = 8000 } = {}) {
  const cleanedRaw = String(raw ?? "")
    .replace(BIDI_AND_CTRL_RE, "")
    .slice(0, maxChars);
  const redacted = fallbackRedactForEgress(cleanedRaw);
  const spoofed = /<\s*\/?\s*(?:pagelens_|untrusted_page)/i.test(cleanedRaw) || /\bplk_[A-Za-z0-9_-]{43}\b/.test(cleanedRaw);
  const text = redacted.text;
  return {
    text,
    wrapped: `<untrusted_page source="external_agent:${hubId}">\n${text.replace(/<\s*\/?\s*untrusted_page/gi, (m) => m.replace("<", "‹"))}\n</untrusted_page>`,
    taint: spoofed ? "high" : "data",
    injection: spoofed ? { match: "spoofed_tag_or_token" } : null,
    redactions: redacted.redactions,
  };
}

function createFallbackTaskTokenStore(storageSession, nowFn) {
  let mem = [];
  let tail = Promise.resolve();

  async function load() {
    if (storageSession && typeof storageSession.get === "function") {
      try {
        const got = await storageSession.get(TASK_TOKENS_KEY);
        if (Array.isArray(got?.[TASK_TOKENS_KEY])) {
          mem = got[TASK_TOKENS_KEY].slice();
        }
      } catch {
        /* use mem */
      }
    }
    return mem.slice();
  }

  async function save(list) {
    mem = list.slice();
    if (storageSession && typeof storageSession.set === "function") {
      await storageSession.set({ [TASK_TOKENS_KEY]: mem });
    }
    return mem;
  }

  function mutate(fn) {
    const run = tail.then(async () => save(await fn(await load())));
    tail = run.catch(() => {});
    return run;
  }

  return {
    async addTaskToken(spec = {}, opts = {}) {
      const ts = opts.now ?? nowFn();
      const rawOrigins = Array.isArray(spec.origins) ? spec.origins : spec.origins ? [spec.origins] : [];
      if (rawOrigins.some((o) => String(o || "").trim() === "*")) {
        throw new HubPortError("TASK_SCOPE_VIOLATION", "Task Token 不允许使用通配符 * origin。", { retryable: false });
      }
      const rawScopes = Array.isArray(spec.scopes) ? spec.scopes : [...DEFAULT_CALLBACK_SCOPES];
      for (const s of rawScopes) {
        if (FALLBACK_FORBIDDEN_TASK_SCOPES.has(s)) {
          throw new HubPortError("TASK_SCOPE_VIOLATION", `Task Token 禁止授予高危权限：${s}`, { retryable: false });
        }
      }
      const scopes = normalizeScopes(rawScopes);
      if (!scopes.length) {
        throw new HubPortError("TASK_SCOPE_VIOLATION", "Task Token 至少需要一个合法回调权限。", { retryable: false });
      }
      const origins = normalizeTokenOrigins(rawOrigins).filter((o) => o !== "*");
      const token = generateToken();
      const hash = await hashToken(token);
      const ttlMs = Math.min(Number(spec.ttlMs) || DEFAULT_TASK_TOKEN_TTL_MS, DEFAULT_TASK_TOKEN_ABS_MAX_MS);
      const absMaxMs = Math.min(Number(spec.absMaxMs) || DEFAULT_TASK_TOKEN_ABS_MAX_MS, DEFAULT_TASK_TOKEN_ABS_MAX_MS);
      const record = {
        id: `ttok_${hash.slice(0, 12)}`,
        kind: "task",
        name: `task:${spec.hubId || "hub"}:${String(spec.taskId || "").slice(0, 16)}`,
        hash,
        taskId: spec.taskId || null,
        correlationId: spec.correlationId || null,
        hubId: spec.hubId || null,
        delegationDepth: 1,
        bind: {
          windowId: spec.windowId ?? null,
          tabIds: Array.isArray(spec.tabIds) ? spec.tabIds.filter(Number.isInteger) : [],
          allowNewTabs: Boolean(spec.allowNewTabs),
        },
        scopes,
        origins,
        egress: [],
        skipIrreversible: false,
        taint: spec.taint || "data",
        capsule: spec.capsule || null,
        maxCalls: Number(spec.maxCalls) || 200,
        callCount: 0,
        createdAt: ts,
        expiresAt: ts + ttlMs,
        absMaxAt: ts + absMaxMs,
        revokedAt: null,
        revokedReason: null,
      };
      await mutate((list) => [...list, record]);
      const { hash: _hidden, ...info } = record;
      return { token, info: { ...info, state: "active" }, record };
    },
    async revokeTaskToken(idOrTaskId, reason = "revoked", opts = {}) {
      const ts = opts.now ?? nowFn();
      const target = String(idOrTaskId || "");
      if (!target) return false;
      let changed = false;
      await mutate((list) =>
        list.map((r) => {
          if ((r.id === target || r.taskId === target) && r.revokedAt == null) {
            changed = true;
            return { ...r, revokedAt: ts, revokedReason: String(reason || "revoked") };
          }
          return r;
        }),
      );
      return changed;
    },
  };
}

function createFallbackDelegationAuditLog(storageLocal) {
  let entries = null;
  let tail = Promise.resolve();

  async function ensure() {
    if (entries) return entries;
    if (storageLocal && typeof storageLocal.get === "function") {
      try {
        const got = await storageLocal.get(DELEGATION_AUDIT_KEY);
        entries = Array.isArray(got?.[DELEGATION_AUDIT_KEY]) ? got[DELEGATION_AUDIT_KEY].slice(-DELEGATION_AUDIT_CAP) : [];
        return entries;
      } catch {
        /* fallback memory */
      }
    }
    entries = [];
    return entries;
  }

  async function flush() {
    if (!storageLocal || typeof storageLocal.set !== "function") return;
    await storageLocal.set({ [DELEGATION_AUDIT_KEY]: entries.slice() }).catch(() => {});
  }

  return {
    async append(entry) {
      const run = tail.then(async () => {
        await ensure();
        entries.push(entry);
        if (entries.length > DELEGATION_AUDIT_CAP) entries.splice(0, entries.length - DELEGATION_AUDIT_CAP);
        await flush();
      });
      tail = run.catch(() => {});
      return run;
    },
    async list({ limit = 200 } = {}) {
      await ensure();
      const n = Math.max(1, Math.min(Number(limit) || 200, DELEGATION_AUDIT_CAP));
      return entries.slice(-n).reverse();
    },
  };
}

async function tryImport(specifier) {
  try {
    return await import(specifier);
  } catch {
    return null;
  }
}

function createSecurityResolver(securityDeps = {}, { storageLocal, hasCustomStorageLocal, storageSession, bridge, leases, now }) {
  let cached = null;
  let loading = null;
  const fallbackTokens = createFallbackTaskTokenStore(storageSession, now);
  const fallbackAudit = createFallbackDelegationAuditLog(storageLocal);

  async function resolve() {
    if (cached) return cached;
    if (loading) return loading;
    loading = (async () => {
      const [envelopeMod, redactMod, tokenStoreMod, auditMod] = await Promise.all([
        securityDeps.buildContextEnvelope && securityDeps.sanitizeInboundHubOutput ? null : tryImport("./envelope.js"),
        securityDeps.redactForEgress && securityDeps.stripSensitiveUrl ? null : tryImport("./egress-redact.js"),
        securityDeps.addTaskToken && securityDeps.revokeTaskToken ? null : tryImport("../bridge/token-store.js"),
        securityDeps.delegationAuditLog || securityDeps.createDelegationAuditLog ? null : tryImport("../bridge/audit.js"),
      ]);

      let delegationAuditLog = securityDeps.delegationAuditLog || null;
      if (!delegationAuditLog) {
        if (typeof securityDeps.createDelegationAuditLog === "function") {
          delegationAuditLog = securityDeps.createDelegationAuditLog(storageLocal);
        } else if (hasCustomStorageLocal && typeof auditMod?.createDelegationAuditLog === "function") {
          delegationAuditLog = auditMod.createDelegationAuditLog(storageLocal);
        } else if (typeof auditMod?.getDelegationAuditLog === "function") {
          delegationAuditLog = auditMod.getDelegationAuditLog();
        } else if (typeof auditMod?.createDelegationAuditLog === "function") {
          delegationAuditLog = auditMod.createDelegationAuditLog();
        } else {
          delegationAuditLog = fallbackAudit;
        }
      }

      const addTaskTokenFn =
        securityDeps.addTaskToken ||
        (typeof tokenStoreMod?.addTaskToken === "function"
          ? (spec, opts = {}) => tokenStoreMod.addTaskToken(spec, { storage: storageSession, now: now(), ...opts })
          : (spec, opts = {}) => fallbackTokens.addTaskToken(spec, { now: now(), ...opts }));

      const revokeTaskTokenFn =
        securityDeps.revokeTaskToken ||
        (typeof tokenStoreMod?.revokeTaskToken === "function"
          ? (idOrTaskId, reason, opts = {}) =>
              tokenStoreMod.revokeTaskToken(idOrTaskId, reason, { storage: storageSession, now: now(), ...opts })
          : (idOrTaskId, reason, opts = {}) => fallbackTokens.revokeTaskToken(idOrTaskId, reason, { now: now(), ...opts }));

      cached = {
        buildContextEnvelope:
          securityDeps.buildContextEnvelope || envelopeMod?.buildContextEnvelope || fallbackBuildContextEnvelope,
        sanitizeInboundHubOutput:
          securityDeps.sanitizeInboundHubOutput || envelopeMod?.sanitizeInboundHubOutput || fallbackSanitizeInboundHubOutput,
        redactForEgress: securityDeps.redactForEgress || redactMod?.redactForEgress || fallbackRedactForEgress,
        stripSensitiveUrl: securityDeps.stripSensitiveUrl || redactMod?.stripSensitiveUrl || fallbackStripSensitiveUrl,
        assertNoE0Leak: securityDeps.assertNoE0Leak || redactMod?.assertNoE0Leak || ((raw) => ({ safe: raw, stripped: [] })),
        addTaskToken: addTaskTokenFn,
        revokeTaskToken: revokeTaskTokenFn,
        delegationAuditLog,
        getLeases: () => securityDeps.leases || leases || bridge?.leases || getBridge()?.leases || null,
        getWaitFor: () => securityDeps.waitFor || bridge?.waitFor || getBridge()?.waitFor || null,
      };
      return cached;
    })();
    return loading;
  }

  return { resolve };
}

function sanitizeTaskFields(task, sanitizeInboundHubOutput, fallbackHubId) {
  if (!task || typeof task !== "object") return task;
  const hubId = String(task.hubId || fallbackHubId || "external");
  const cleanText = (v, maxChars = 4000) => {
    if (typeof v !== "string" || !v) return v;
    return sanitizeInboundHubOutput(v, { hubId, maxChars }).text;
  };
  const next = { ...task, hubId };
  if (typeof next.summary === "string") next.summary = cleanText(next.summary, 8000);
  if (typeof next.waitingPrompt === "string") next.waitingPrompt = cleanText(next.waitingPrompt, 4000);
  if (next.blocked && typeof next.blocked === "object") {
    next.blocked = {
      ...next.blocked,
      msg: cleanText(next.blocked.msg || "", 1000),
    };
  }
  if (Array.isArray(next.artifacts)) {
    next.artifacts = next.artifacts.map((a) =>
      a && typeof a === "object"
        ? {
            ...a,
            ...(typeof a.summary === "string" ? { summary: cleanText(a.summary, 2000) } : {}),
            ...(typeof a.label === "string" ? { label: cleanText(a.label, 200) } : {}),
          }
        : a,
    );
  }
  // Never store or expose raw callback tokens in task snapshots
  if ("callbackAuth" in next) delete next.callbackAuth;
  if ("token" in next) delete next.token;
  return next;
}

function resolveTaskId(task) {
  return String(task?.pagelensTaskId || task?.taskId || task?.hubTaskId || "").trim();
}

function matchRepoMappings(url, repoMappings = []) {
  const cleanUrl = String(url || "").trim();
  if (!cleanUrl || !Array.isArray(repoMappings) || !repoMappings.length) return [];
  const lower = cleanUrl.toLowerCase();
  const matches = [];
  for (const mapping of repoMappings) {
    const pattern = String(mapping?.pattern || "").trim();
    if (!pattern) continue;
    if (lower.startsWith(pattern.toLowerCase()) || lower.includes(pattern.toLowerCase())) {
      matches.push({
        hubId: mapping.hubId || "herdr",
        cwd: mapping.cwd,
        pattern,
        source: "repoMapping",
      });
    }
  }
  return matches;
}

function formatErrorResult(err) {
  const e = toHubError(err);
  return {
    ok: false,
    error: e.toJSON(),
  };
}

let installedService = null;

export function getHubService() {
  return installedService;
}

export function installHubService(options = {}) {
  const hasOverrides = Object.keys(options || {}).length > 0 && options.singleton !== true;
  if (!hasOverrides && installedService) return installedService;

  const storageLocal = options.storageLocal ?? globalThis.chrome?.storage?.local;
  const storageSession = options.storageSession ?? globalThis.chrome?.storage?.session;
  const runtime = options.runtime ?? globalThis.chrome?.runtime;
  const alarms = options.alarms ?? globalThis.chrome?.alarms;
  const notifications = options.notifications ?? globalThis.chrome?.notifications;
  const permissions = options.permissions ?? globalThis.chrome?.permissions;
  const now = options.now ?? (() => Date.now());
  const bridge = options.bridge ?? null;
  const leases = options.leases ?? null;
  const security = createSecurityResolver(options.securityDeps, {
    storageLocal,
    hasCustomStorageLocal: Boolean(options.storageLocal),
    storageSession,
    bridge,
    leases,
    now,
  });

  let config = normalizeHubConfig(DEFAULT_HUB_CONFIG);
  let configLoaded = false;
  let tasksLoaded = false;
  let onlineTargets = [];
  const tasksById = new Map();
  const taskTokenIds = new Map(); // pagelensTaskId -> tokenId
  const notifiedKeys = new Set(); // `${taskId}:${status}`
  const activeViewingTasks = new Map(); // windowId/key -> taskId
  let persistTasksTail = Promise.resolve();

  function listTasks() {
    return [...tasksById.values()].sort((a, b) => (Number(b.updatedAt) || 0) - (Number(a.updatedAt) || 0));
  }

  function findTask(taskId) {
    const id = String(taskId || "").trim();
    if (!id) return null;
    if (tasksById.has(id)) return tasksById.get(id);
    for (const task of tasksById.values()) {
      if (task.hubTaskId === id || task.pagelensTaskId === id) return task;
    }
    return null;
  }

  async function ensureConfigLoaded() {
    if (configLoaded) return config;
    if (storageLocal && typeof storageLocal.get === "function") {
      try {
        const stored = await storageLocal.get(HUB_CONFIG_KEY);
        if (stored?.[HUB_CONFIG_KEY]) {
          config = normalizeHubConfig(stored[HUB_CONFIG_KEY]);
        }
      } catch {
        config = normalizeHubConfig(DEFAULT_HUB_CONFIG);
      }
    }
    configLoaded = true;
    return config;
  }

  async function ensureTasksLoaded() {
    if (tasksLoaded) return;
    if (storageLocal && typeof storageLocal.get === "function") {
      try {
        const stored = await storageLocal.get(HUB_TASKS_KEY);
        const list = Array.isArray(stored?.[HUB_TASKS_KEY]) ? stored[HUB_TASKS_KEY] : [];
        for (const t of list) {
          const id = resolveTaskId(t);
          if (!id) continue;
          tasksById.set(id, { ...t, pagelensTaskId: id });
          if (t.tokenId) taskTokenIds.set(id, t.tokenId);
        }
      } catch {
        /* ignore corrupt storage */
      }
    }
    tasksLoaded = true;
  }

  function persistTasks() {
    const run = persistTasksTail.then(async () => {
      if (!storageLocal || typeof storageLocal.set !== "function") return;
      const trimmed = listTasks().slice(0, MAX_STORED_TASKS);
      await storageLocal.set({ [HUB_TASKS_KEY]: trimmed }).catch(() => {});
    });
    persistTasksTail = run.catch(() => {});
    return run;
  }

  function broadcast(payload) {
    const msg = { type: "pl.hub.event", ...payload };
    if (typeof options.onBroadcast === "function") {
      try {
        options.onBroadcast(msg);
      } catch {
        /* ignore */
      }
    }
    if (typeof runtime?.sendMessage === "function") {
      try {
        Promise.resolve(runtime.sendMessage(msg)).catch(() => {});
      } catch {
        /* no receiver open */
      }
    }
  }

  function isPanelViewingTask(taskId) {
    if (!taskId) return false;
    for (const viewed of activeViewingTasks.values()) {
      if (viewed === taskId) return true;
    }
    return false;
  }

  async function maybeNotifyTask(task, status) {
    if (!NOTIFY_TASK_STATUSES.has(status)) return false;
    const taskId = resolveTaskId(task);
    if (!taskId) return false;
    if (isPanelViewingTask(taskId)) return false;
    const dedupeKey = `${taskId}:${status}`;
    if (notifiedKeys.has(dedupeKey)) return false;
    if (typeof notifications?.create !== "function") return false;

    if (typeof permissions?.contains === "function") {
      let granted = false;
      try {
        granted = Boolean(await permissions.contains({ permissions: ["notifications"] }));
      } catch {
        granted = false;
      }
      if (!granted) return false;
    }

    notifiedKeys.add(dedupeKey);
    const labelMap = {
      waiting_input: "等你回复",
      waiting_approval: "待你处理",
      completed: "已完成",
    };
    const hubLabel = task.hubTitle || task.hubId || "外部 Agent";
    const title = `${hubLabel} · ${labelMap[status] || status}`;
    const message =
      status === "waiting_input"
        ? String(task.waitingPrompt || task.title || "外部 Agent 需要你的回复。")
        : status === "waiting_approval"
          ? String(task.blocked?.msg || task.title || "外部 Agent 等待确认。")
          : String(task.summary || task.title || "任务已完成。");
    try {
      await notifications.create(`pagelens-hub-${taskId}-${status}`, {
        type: "basic",
        iconUrl: runtime?.getURL ? runtime.getURL("icons/icon128.png") : "icons/icon128.png",
        title: title.slice(0, 80),
        message: message.slice(0, 200),
      });
      return true;
    } catch {
      return false;
    }
  }

  async function cleanupTaskResources(taskId, reason) {
    const id = String(taskId || "").trim();
    if (!id) return { tokenRevoked: false, leaseReleased: false };
    const sec = await security.resolve();
    const task = findTask(id);
    const canonicalId = resolveTaskId(task) || id;
    const tokenId = taskTokenIds.get(canonicalId) || task?.tokenId || null;
    let tokenRevoked = false;
    if (tokenId || canonicalId) {
      try {
        if (tokenId) {
          const r1 = await sec.revokeTaskToken(tokenId, reason);
          if (r1 !== false) tokenRevoked = true;
        }
        if (!tokenRevoked && canonicalId && canonicalId !== tokenId) {
          const r2 = await sec.revokeTaskToken(canonicalId, reason);
          if (r2 !== false) tokenRevoked = true;
        }
      } catch {
        /* best effort */
      }
      taskTokenIds.delete(canonicalId);
    }
    let leaseReleased = false;
    const activeLeases = sec.getLeases();
    if (typeof activeLeases?.releaseBorrowedTabs === "function") {
      try {
        await activeLeases.releaseBorrowedTabs(canonicalId);
        leaseReleased = true;
      } catch {
        /* best effort */
      }
    }
    const activeWaitFor = sec.getWaitFor?.();
    if (typeof activeWaitFor?.clearTarget === "function") {
      try {
        activeWaitFor.clearTarget(canonicalId);
      } catch {
        /* best effort */
      }
    }
    return { tokenRevoked, leaseReleased };
  }

  async function appendAudit(entry) {
    const sec = await security.resolve();
    try {
      await sec.delegationAuditLog.append({
        ts: now(),
        ...entry,
      });
    } catch {
      /* audit failure must not crash task lifecycle */
    }
  }

  function mergeTaskRecord(incoming, extra = {}) {
    const id = resolveTaskId(incoming);
    if (!id) return null;
    const existing = findTask(id) || {};
    const merged = {
      ...existing,
      ...incoming,
      ...extra,
      pagelensTaskId: existing.pagelensTaskId || incoming.pagelensTaskId || id,
      updatedAt: Number(incoming.updatedAt) || now(),
      createdAt: Number(existing.createdAt || incoming.createdAt) || now(),
    };
    if (merged.tokenId) taskTokenIds.set(merged.pagelensTaskId, merged.tokenId);
    tasksById.set(merged.pagelensTaskId, merged);
    return merged;
  }

  async function handlePortTasks(reconciledTasks, meta = {}) {
    await ensureTasksLoaded();
    const sec = await security.resolve();
    const updated = [];
    for (const rawTask of reconciledTasks || []) {
      const sanitized = sanitizeTaskFields(rawTask, sec.sanitizeInboundHubOutput, rawTask?.hubId);
      const id = resolveTaskId(sanitized);
      if (!id) continue;
      const prev = findTask(id);
      const merged = mergeTaskRecord(sanitized);
      if (!merged) continue;
      updated.push(merged);
      if (TERMINAL_TASK_STATUSES.has(merged.status)) {
        await cleanupTaskResources(merged.pagelensTaskId, `reconcile_${merged.status}`);
      }
      if (merged.status && merged.status !== prev?.status) {
        await maybeNotifyTask(merged, merged.status);
      }
    }
    await persistTasks();
    broadcast({
      event: {
        type: "tasks.reconciled",
        tasks: listTasks(),
        gaps: meta.gaps || {},
      },
    });
    return updated;
  }

  async function handlePortEvent(frame) {
    await ensureTasksLoaded();
    const sec = await security.resolve();
    const hubId = String(frame?.hubId || frame?.event?.hubId || "").trim();
    const seq = frame?.seq ?? null;
    const rawEvent = frame?.event && typeof frame.event === "object" ? frame.event : {};
    const rawTask = rawEvent.task && typeof rawEvent.task === "object" ? rawEvent.task : null;
    const taskId = String(
      rawEvent.pagelensTaskId || rawEvent.taskId || rawTask?.pagelensTaskId || rawTask?.hubTaskId || "",
    ).trim();

    const prevTask = taskId ? findTask(taskId) : null;
    const prevStatus = prevTask?.status || null;

    let sanitizedEvent = { ...rawEvent, ...(hubId ? { hubId } : {}) };
    for (const field of ["message", "summary", "waitingPrompt", "output", "text"]) {
      if (typeof sanitizedEvent[field] === "string" && sanitizedEvent[field]) {
        sanitizedEvent[field] = sec.sanitizeInboundHubOutput(sanitizedEvent[field], { hubId: hubId || "external" }).text;
      }
    }

    let mergedTask = null;
    if (rawTask || taskId) {
      const patch = rawTask
        ? sanitizeTaskFields(rawTask, sec.sanitizeInboundHubOutput, hubId)
        : sanitizeTaskFields(
            {
              pagelensTaskId: prevTask?.pagelensTaskId || taskId,
              hubTaskId: rawEvent.hubTaskId || prevTask?.hubTaskId,
              hubId: hubId || prevTask?.hubId,
              status: rawEvent.status || prevTask?.status,
              phase: rawEvent.phase ?? prevTask?.phase,
              summary: sanitizedEvent.summary ?? prevTask?.summary,
              waitingPrompt: sanitizedEvent.waitingPrompt ?? prevTask?.waitingPrompt,
              blocked: rawEvent.blocked !== undefined ? rawEvent.blocked : prevTask?.blocked,
              artifacts: Array.isArray(rawEvent.artifacts) ? rawEvent.artifacts : prevTask?.artifacts,
              error: rawEvent.error !== undefined ? rawEvent.error : prevTask?.error,
              updatedAt: Number(rawEvent.ts || rawEvent.updatedAt) || now(),
            },
            sec.sanitizeInboundHubOutput,
            hubId,
          );
      mergedTask = mergeTaskRecord(patch);
      await persistTasks();
    }

    const nextStatus = mergedTask?.status || sanitizedEvent.status || null;
    if (taskId && nextStatus && TERMINAL_TASK_STATUSES.has(nextStatus)) {
      const cleanup = await cleanupTaskResources(mergedTask?.pagelensTaskId || taskId, `task_${nextStatus}`);
      if (cleanup.tokenRevoked || cleanup.leaseReleased) {
        await appendAudit({
          direction: "inbound",
          hub: hubId || mergedTask?.hubId || null,
          taskId: mergedTask?.pagelensTaskId || taskId,
          decision: nextStatus,
          revokedReason: `task_${nextStatus}`,
        });
      }
    }

    if (mergedTask && nextStatus && nextStatus !== prevStatus) {
      await maybeNotifyTask(mergedTask, nextStatus);
    }

    if (mergedTask) sanitizedEvent = { ...sanitizedEvent, task: mergedTask };
    broadcast({ hubId, seq, event: sanitizedEvent, ...(mergedTask ? { task: mergedTask } : {}) });
  }

  function handlePortStatus(portStatus) {
    if (storageSession && typeof storageSession.set === "function") {
      storageSession.set({ [HUB_STATUS_KEY]: portStatus }).catch(() => {});
    }
    broadcast({
      event: {
        type: "hub.status",
        connected: Boolean(portStatus.connected),
        transportState: portStatus.state,
        hubs: portStatus.hubs || [],
        error: portStatus.error || null,
      },
    });
  }

  const hubPort =
    options.port ||
    createHubPort({
      storageLocal,
      getProfileMarker: () => getOrCreateProfileMarker(storageLocal),
      getConfig: () => ensureConfigLoaded(),
      onStatus: handlePortStatus,
      onEvent: handlePortEvent,
      onTasks: handlePortTasks,
      now,
    });

  async function handleStatus(msg = {}) {
    await ensureConfigLoaded();
    await ensureTasksLoaded();
    let hubs = hubPort.getHubs?.() || [];
    if (msg.refresh === true && hubPort.isConnected()) {
      try {
        const listed = await hubPort.call("hubs.list", {});
        if (Array.isArray(listed?.hubs)) hubs = listed.hubs;
        else if (Array.isArray(listed)) hubs = listed;
      } catch {
        /* keep cached */
      }
      try {
        const discovered = await hubPort.call("targets.discover", {});
        if (Array.isArray(discovered?.targets)) onlineTargets = discovered.targets;
        else if (Array.isArray(discovered)) onlineTargets = discovered;
      } catch {
        /* keep cached */
      }
    }
    const portStatus = hubPort.status?.() || { state: hubPort.isConnected?.() ? "connected" : "offline" };
    return {
      ok: true,
      connected: hubPort.isConnected(),
      transportState: portStatus.state,
      error: portStatus.error || null,
      hostVersion: portStatus.hostVersion || null,
      hubs,
      defaultHub: config.defaultHub || "opc-os",
      config: { ...config },
      onlineTargets: onlineTargets.slice(),
      tasks: listTasks(),
    };
  }

  async function handleListHubs() {
    await ensureConfigLoaded();
    let hubs = hubPort.getHubs?.() || [];
    if (hubPort.isConnected()) {
      try {
        const res = await hubPort.call("hubs.list", {});
        if (Array.isArray(res?.hubs)) hubs = res.hubs;
        else if (Array.isArray(res)) hubs = res;
      } catch {
        /* fallback to cached hubs from hub.ready */
      }
    }
    return {
      ok: true,
      hubs,
      defaultHub: config.defaultHub || "opc-os",
    };
  }

  async function handleDiscover(msg = {}) {
    const args = {};
    if (msg.hubId) args.hubId = String(msg.hubId).trim();
    if (msg.query) args.query = String(msg.query).trim();
    const res = await hubPort.call("targets.discover", args);
    const targets = Array.isArray(res?.targets) ? res.targets : Array.isArray(res) ? res : [];
    if (!args.hubId && !args.query) {
      onlineTargets = targets.slice();
    }
    return { ok: true, targets };
  }

  async function handleDispatch(msg = {}) {
    await ensureConfigLoaded();
    await ensureTasksLoaded();
    const sec = await security.resolve();

    const taskText = String(msg.task || "").trim();
    if (!taskText) {
      throw new HubPortError("BAD_ARGS", "任务内容不能为空。", { retryable: false });
    }

    const hubId = String(msg.hubId || config.defaultHub || "opc-os").trim() || "opc-os";
    const include = msg.include && typeof msg.include === "object" ? msg.include : {};
    const principal = String(msg.principal || "user");
    const mode = String(msg.mode || "explicit");
    const pagelensTaskId = String(msg.pagelensTaskId || crypto.randomUUID());
    const correlationId = String(msg.correlationId || crypto.randomUUID());

    // Early E0 incognito check before offloading any payload to disk!
    if (msg.page?.incognito === true && (include.pageText || include.screenshot || msg.selection || msg.pageText || msg.screenshotDataUrl)) {
      throw new HubPortError("EGRESS_BLOCKED", "无痕窗口页面内容禁止外发到外部 Agent。", { retryable: false });
    }

    let inlinePageText = include.pageText === true ? msg.pageText : undefined;
    let offloadedPageTextRef = null;
    const extraRedactions = [];
    if (include.pageText === true && typeof msg.pageText === "string" && utf8ByteLength(msg.pageText) > MAX_INLINE_BYTES) {
      const redacted = sec.redactForEgress(msg.pageText);
      if (Array.isArray(redacted?.redactions)) extraRedactions.push(...redacted.redactions);
      const uploaded = await hubPort.uploadLargePayload(redacted.text, { mime: "text/plain" });
      offloadedPageTextRef = uploaded.payloadRef;
      inlinePageText = undefined;
    }

    let screenshotRef = msg.screenshotRef || null;
    if (include.screenshot === true && typeof msg.screenshotDataUrl === "string" && msg.screenshotDataUrl.length > 0 && !screenshotRef) {
      const mime = extractDataUrlMime(msg.screenshotDataUrl);
      if (utf8ByteLength(msg.screenshotDataUrl) > MAX_INLINE_BYTES) {
        const uploaded = await hubPort.uploadLargePayload(msg.screenshotDataUrl, { mime });
        screenshotRef = uploaded.payloadRef;
      } else {
        screenshotRef = {
          mime,
          bytes: utf8ByteLength(msg.screenshotDataUrl),
          dataUrl: msg.screenshotDataUrl,
        };
      }
    }

    const built = sec.buildContextEnvelope({
      goal: taskText,
      page: msg.page || null,
      selection: msg.selection || undefined,
      chatRef: msg.chatRef || undefined,
      pageText: offloadedPageTextRef || inlinePageText,
      screenshotRef: include.screenshot === true ? screenshotRef : undefined,
      history: include.history === true ? msg.history : undefined,
      include,
      taint: msg.taint || "clean",
      principal,
      correlationId,
      delegationDepth: 1,
    });

    const envelope = built.envelope && typeof built.envelope === "object" ? { ...built.envelope } : { goal: taskText, attachments: [] };
    if (offloadedPageTextRef) {
      const attachments = Array.isArray(envelope.attachments) ? envelope.attachments.slice() : [];
      const alreadyAttached = attachments.some(
        (a) => (a?.kind === "page_text" || a?.kind === "pageText") && a?.ref,
      );
      if (!alreadyAttached) {
        attachments.push({
          kind: "page_text",
          origin: originOfUrl(msg.page?.url) || String(msg.origin || ""),
          trust: "untrusted",
          injection: null,
          bytes: Number(offloadedPageTextRef.bytes) || utf8ByteLength(msg.pageText),
          ref: offloadedPageTextRef,
        });
        envelope.attachments = attachments;
      }
    }

    // Safety guard: if the assembled envelope still exceeds MAX_INLINE_BYTES, externalize the whole envelope.
    let dispatchEnvelope = envelope;
    let envelopeRef = null;
    if (utf8ByteLength(envelope) > MAX_INLINE_BYTES) {
      const uploaded = await hubPort.uploadLargePayload(JSON.stringify(envelope), { mime: "application/json" });
      envelopeRef = uploaded.payloadRef;
      dispatchEnvelope = {
        version: envelope.version || 1,
        correlationId,
        delegationDepth: 1,
        principal,
        taint: envelope.taint || msg.taint || "clean",
        goal: String(envelope.goal || "").slice(0, 32_000),
        page: envelope.page || null,
        envelopeRef,
      };
    }

    // Mint ephemeral Task Token when callback is enabled (default true)
    let callbackAuth = null;
    let mintedTokenId = null;
    const enableCallback = msg.enableCallback !== false;
    if (enableCallback) {
      const requestedScopes = Array.isArray(msg.callbackScopes)
        ? msg.callbackScopes.slice()
        : [...DEFAULT_CALLBACK_SCOPES, ...(msg.allowPageAct === true ? ["page:act"] : [])];
      if (requestedScopes.length > 0) {
        const forbiddenScopes = requestedScopes.filter((s) => FALLBACK_FORBIDDEN_TASK_SCOPES.has(s));
        if (forbiddenScopes.length > 0) {
          throw new HubPortError("TASK_SCOPE_VIOLATION", `Task Token 禁止授予高危权限：${forbiddenScopes.join(", ")}`, {
            retryable: false,
            details: { forbiddenScopes },
          });
        }
        const normalizedRequestedScopes = normalizeScopes(requestedScopes);
        if (!normalizedRequestedScopes.length) {
          throw new HubPortError("TASK_SCOPE_VIOLATION", "Task Token 至少需要一个合法回调权限。", { retryable: false });
        }
        const rawOrigins = Array.isArray(msg.origins)
          ? msg.origins
          : [msg.origin, originOfUrl(msg.page?.url)].filter(Boolean);
        if (rawOrigins.some((o) => String(o || "").trim() === "*")) {
          throw new HubPortError("TASK_SCOPE_VIOLATION", "Task Token 不允许使用通配符 * origin。", { retryable: false });
        }
        const tabIds = Number.isInteger(msg.tabId)
          ? [msg.tabId]
          : Array.isArray(msg.tabIds)
            ? msg.tabIds.filter(Number.isInteger)
            : [];
        const minted = await sec.addTaskToken({
          taskId: pagelensTaskId,
          correlationId,
          hubId,
          windowId: Number.isInteger(msg.windowId) ? msg.windowId : null,
          tabIds,
          origins: rawOrigins,
          scopes: normalizedRequestedScopes,
          allowNewTabs: Boolean(msg.allowNewTabs),
          taint: built.hasInjection ? "high" : msg.taint || "data",
          capsule: msg.capsule || null,
        });
        mintedTokenId = minted?.info?.id || minted?.record?.id || null;
        if (minted?.token) {
          callbackAuth = {
            token: minted.token,
            tokenId: mintedTokenId,
            taskId: pagelensTaskId,
            correlationId,
            scopes: minted.info?.scopes || normalizedRequestedScopes,
            origins: minted.info?.origins || rawOrigins,
            expiresAt: minted.info?.expiresAt ?? null,
          };
        }
        if (msg.sessionId) {
          const activeWaitFor = sec.getWaitFor?.();
          if (typeof activeWaitFor?.addWait === "function") {
            try {
              activeWaitFor.addWait(String(msg.sessionId), pagelensTaskId, { correlationId });
            } catch {
              /* best effort */
            }
          }
        }
        if (Number.isInteger(msg.tabId) && mintedTokenId) {
          const activeLeases = sec.getLeases();
          if (typeof activeLeases?.transferTab === "function") {
            try {
              activeLeases.transferTab(msg.tabId, {
                fromSessionId: msg.sessionId || null,
                toTaskId: pagelensTaskId,
                tokenId: mintedTokenId,
              });
            } catch {
              /* tab lease transfer is best-effort if no prior lease exists */
            }
          }
        }
      }
    }

    const payloadDigest = await sha256Hex(JSON.stringify(dispatchEnvelope));
    const attachmentsSummary = (Array.isArray(envelope.attachments) ? envelope.attachments : []).map((a) => a?.kind).filter(Boolean);
    if (envelope.included?.history === true && !attachmentsSummary.includes("history")) {
      attachmentsSummary.push("history");
    }
    const title = String(msg.title || summarizeTitle(envelope.goal || taskText));

    let activeHubId = hubId;
    let remoteTask;
    try {
      const dispatchPayload = (targetHubId) => ({
        hubId: targetHubId,
        ...(msg.targetId ? { targetId: String(msg.targetId) } : {}),
        pagelensTaskId,
        idempotencyKey: String(msg.idempotencyKey || pagelensTaskId),
        correlationId,
        title,
        goal: envelope.goal || taskText,
        mode,
        ...(msg.cwd ? { cwd: String(msg.cwd) } : {}),
        ...(msg.visibility ? { visibility: String(msg.visibility) } : {}),
        yolo: msg.yolo === true,
        envelope: dispatchEnvelope,
        ...(envelopeRef ? { envelopeRef } : {}),
        ...(callbackAuth ? { callbackAuth } : {}),
      });
      try {
        remoteTask = await hubPort.call("task.dispatch", dispatchPayload(activeHubId));
      } catch (primaryErr) {
        const fallbackHubId = String(msg.fallbackHubId || "").trim();
        if (
          msg.allowFallback === true &&
          fallbackHubId &&
          fallbackHubId !== activeHubId &&
          toHubError(primaryErr).code === "HUB_UNAVAILABLE"
        ) {
          activeHubId = fallbackHubId;
          remoteTask = await hubPort.call("task.dispatch", dispatchPayload(activeHubId));
        } else {
          throw primaryErr;
        }
      }
    } catch (err) {
      // Roll back ephemeral token and borrowed tab lease on dispatch failure!
      if (mintedTokenId) {
        await sec.revokeTaskToken(mintedTokenId, "dispatch_failed").catch(() => {});
      }
      const activeLeases = sec.getLeases();
      if (typeof activeLeases?.releaseBorrowedTabs === "function") {
        try {
          activeLeases.releaseBorrowedTabs(pagelensTaskId);
        } catch {
          /* ignore */
        }
      }
      const activeWaitFor = sec.getWaitFor?.();
      if (typeof activeWaitFor?.clearTarget === "function") {
        try {
          activeWaitFor.clearTarget(pagelensTaskId);
        } catch {
          /* ignore */
        }
      }
      await appendAudit({
        direction: "outbound",
        hub: activeHubId,
        taskId: pagelensTaskId,
        correlationId,
        depth: 1,
        principal,
        mode,
        decision: "failed",
        decidedBy: principal === "user" ? "user" : "proposal_confirmed",
        payloadDigest,
        payloadChars: String(envelope.goal || taskText).length,
        payloadHead: String(envelope.goal || taskText).slice(0, 120),
        attachments: attachmentsSummary,
        taint: built.hasInjection ? "high" : msg.taint || "clean",
        injection: Boolean(built.hasInjection),
        tokenId: mintedTokenId,
        revokedReason: mintedTokenId ? "dispatch_failed" : null,
        errorCode: toHubError(err).code,
      });
      throw err;
    }

    const sanitizedRemote = sanitizeTaskFields(
      remoteTask && typeof remoteTask === "object" ? remoteTask : {},
      sec.sanitizeInboundHubOutput,
      activeHubId,
    );
    const taskView = mergeTaskRecord(
      {
        hubId: activeHubId,
        pagelensTaskId,
        hubTaskId: sanitizedRemote.hubTaskId || sanitizedRemote.taskId || pagelensTaskId,
        targetId: sanitizedRemote.targetId || msg.targetId || null,
        title: sanitizedRemote.title || title,
        status: sanitizedRemote.status || "queued",
        ...sanitizedRemote,
      },
      {
        pagelensTaskId,
        correlationId,
        sessionId: msg.sessionId || null,
        windowId: Number.isInteger(msg.windowId) ? msg.windowId : null,
        tabId: Number.isInteger(msg.tabId) ? msg.tabId : null,
        tokenId: mintedTokenId,
        mode,
        principal,
      },
    );
    await persistTasks();

    await appendAudit({
      direction: "outbound",
      hub: activeHubId,
      taskId: pagelensTaskId,
      correlationId,
      depth: 1,
      principal,
      mode,
      decision: "dispatched",
      decidedBy: principal === "user" ? "user" : "proposal_confirmed",
      payloadDigest,
      payloadChars: String(envelope.goal || taskText).length,
      payloadHead: String(envelope.goal || taskText).slice(0, 120),
      attachments: attachmentsSummary,
      taint: built.hasInjection ? "high" : msg.taint || "clean",
      injection: Boolean(built.hasInjection),
      tokenId: mintedTokenId,
      revokedReason: null,
    });

    broadcast({
      hubId: activeHubId,
      event: {
        type: "task.dispatched",
        hubId: activeHubId,
        taskId: pagelensTaskId,
        status: taskView.status,
        task: taskView,
      },
      task: taskView,
    });

    const allRedactions = [...(built.redactions || []), ...extraRedactions];
    return {
      ok: true,
      task: taskView,
      redactions: allRedactions,
      warnings: built.warnings || [],
    };
  }

  async function handleReply(msg = {}) {
    await ensureTasksLoaded();
    const sec = await security.resolve();
    const taskId = String(msg.taskId || msg.pagelensTaskId || "").trim();
    const rawText = String(msg.text || "").trim();
    if (!taskId || !rawText) {
      throw new HubPortError("BAD_ARGS", "taskId 和回复内容均不能为空。", { retryable: false });
    }
    const existing = findTask(taskId);
    const hubId = String(msg.hubId || existing?.hubId || "").trim();
    if (!hubId) {
      throw new HubPortError("BAD_ARGS", "缺少 hubId，无法发送回复。", { retryable: false });
    }
    const redacted = sec.redactForEgress(rawText);
    const res = await hubPort.call("task.send", {
      hubId,
      taskId: existing?.hubTaskId || taskId,
      pagelensTaskId: existing?.pagelensTaskId || taskId,
      hubTaskId: existing?.hubTaskId || taskId,
      text: redacted.text,
      ...(msg.inputId ? { inputId: String(msg.inputId) } : {}),
    });
    let updatedTask = existing;
    if (res && typeof res === "object") {
      const sanitized = sanitizeTaskFields(res, sec.sanitizeInboundHubOutput, hubId);
      updatedTask = mergeTaskRecord({
        ...sanitized,
        pagelensTaskId: existing?.pagelensTaskId || sanitized.pagelensTaskId || taskId,
        hubId,
      });
      await persistTasks();
    }
    await appendAudit({
      direction: "outbound",
      hub: hubId,
      taskId: existing?.pagelensTaskId || taskId,
      correlationId: existing?.correlationId || null,
      depth: 1,
      principal: "user",
      mode: "reply",
      decision: "sent",
      decidedBy: "user",
      payloadDigest: await sha256Hex(redacted.text),
      payloadChars: redacted.text.length,
      payloadHead: redacted.text.slice(0, 120),
      attachments: [],
      taint: "clean",
      injection: false,
      tokenId: existing?.tokenId || null,
    });
    if (updatedTask) {
      broadcast({
        hubId,
        event: { type: "task.updated", hubId, taskId: updatedTask.pagelensTaskId, status: updatedTask.status, task: updatedTask },
        task: updatedTask,
      });
    }
    return { ok: true, task: updatedTask, redactions: redacted.redactions || [] };
  }

  async function handleAnswerDialog(msg = {}) {
    await ensureTasksLoaded();
    if (msg.userConfirmed !== true) {
      throw new HubPortError("CONFIRMATION_REQUIRED", "响应外部 Agent 交互弹窗必须经过用户显式确认（userConfirmed: true）。", {
        retryable: false,
      });
    }
    const taskId = String(msg.taskId || msg.pagelensTaskId || "").trim();
    const keys = msg.keys;
    const validKeys =
      (typeof keys === "string" && keys.length > 0) ||
      (Array.isArray(keys) && keys.length > 0 && keys.every((k) => typeof k === "string" && k.length > 0));
    if (!taskId || !validKeys) {
      throw new HubPortError("BAD_ARGS", "必须提供 taskId 与非空 keys。", { retryable: false });
    }
    const existing = findTask(taskId);
    const hubId = String(msg.hubId || existing?.hubId || "").trim();
    if (!hubId) {
      throw new HubPortError("BAD_ARGS", "缺少 hubId，无法发送按键确认。", { retryable: false });
    }
    const result = await hubPort.call("task.answer_dialog", {
      hubId,
      taskId: existing?.hubTaskId || taskId,
      pagelensTaskId: existing?.pagelensTaskId || taskId,
      hubTaskId: existing?.hubTaskId || taskId,
      keys,
      userConfirmed: true,
    });
    await appendAudit({
      direction: "outbound",
      hub: hubId,
      taskId: existing?.pagelensTaskId || taskId,
      correlationId: existing?.correlationId || null,
      depth: 1,
      principal: "user",
      mode: "answer_dialog",
      decision: "confirmed",
      decidedBy: "user",
      payloadDigest: await sha256Hex(JSON.stringify(keys)),
      payloadChars: JSON.stringify(keys).length,
      payloadHead: Array.isArray(keys) ? keys.join(",") : keys,
      attachments: [],
      taint: "clean",
      injection: false,
      tokenId: existing?.tokenId || null,
    });
    return { ok: true, result };
  }

  async function handleCancel(msg = {}) {
    await ensureTasksLoaded();
    const sec = await security.resolve();
    const taskId = String(msg.taskId || msg.pagelensTaskId || "").trim();
    if (!taskId) {
      throw new HubPortError("BAD_ARGS", "缺少 taskId。", { retryable: false });
    }
    const existing = findTask(taskId);
    const hubId = String(msg.hubId || existing?.hubId || "").trim();
    const stopRemote = msg.stopRemote !== false;
    const canonicalId = existing?.pagelensTaskId || taskId;

    let remoteResult = null;
    if (stopRemote) {
      if (!hubId) {
        throw new HubPortError("BAD_ARGS", "缺少 hubId，无法取消远端任务。", { retryable: false });
      }
      remoteResult = await hubPort.call("task.cancel", {
        hubId,
        taskId: existing?.hubTaskId || taskId,
        pagelensTaskId: canonicalId,
        hubTaskId: existing?.hubTaskId || taskId,
        stopRemote: true,
      });
    }

    const cleanup = await cleanupTaskResources(canonicalId, stopRemote ? "task_cancelled" : "task_detached");

    let updatedTask = existing;
    if (stopRemote) {
      const sanitized = remoteResult && typeof remoteResult === "object"
        ? sanitizeTaskFields(remoteResult, sec.sanitizeInboundHubOutput, hubId)
        : {};
      updatedTask = mergeTaskRecord({
        ...sanitized,
        pagelensTaskId: canonicalId,
        hubId: hubId || existing?.hubId || "",
        status: sanitized.status || "cancelled",
      });
    } else if (existing) {
      updatedTask = mergeTaskRecord({
        ...existing,
        pagelensTaskId: canonicalId,
        detached: true,
      });
    }
    await persistTasks();

    await appendAudit({
      direction: "outbound",
      hub: hubId || existing?.hubId || null,
      taskId: canonicalId,
      correlationId: existing?.correlationId || null,
      depth: 1,
      principal: "user",
      mode: stopRemote ? "cancel" : "detach",
      decision: stopRemote ? "cancelled" : "detached",
      decidedBy: "user",
      tokenId: existing?.tokenId || null,
      revokedReason: stopRemote ? "task_cancelled" : "task_detached",
    });

    if (updatedTask) {
      broadcast({
        hubId: updatedTask.hubId,
        event: {
          type: stopRemote ? "task.cancelled" : "task.detached",
          hubId: updatedTask.hubId,
          taskId: canonicalId,
          status: updatedTask.status,
          task: updatedTask,
        },
        task: updatedTask,
      });
    }

    return {
      ok: true,
      task: updatedTask,
      tokenRevoked: cleanup.tokenRevoked,
      leaseReleased: cleanup.leaseReleased,
    };
  }

  async function handleFocus(msg = {}) {
    await ensureTasksLoaded();
    const existing = msg.taskId ? findTask(msg.taskId) : null;
    const hubId = String(msg.hubId || existing?.hubId || "").trim();
    if (!hubId) {
      throw new HubPortError("BAD_ARGS", "缺少 hubId，无法定位外部窗口。", { retryable: false });
    }
    const res = await hubPort.call("target.focus", {
      hubId,
      ...(msg.targetId || existing?.targetId ? { targetId: String(msg.targetId || existing?.targetId) } : {}),
      ...(msg.taskId || existing?.pagelensTaskId ? { taskId: existing?.hubTaskId || String(msg.taskId) } : {}),
      ...(existing?.hubTaskId ? { hubTaskId: existing.hubTaskId } : {}),
    });
    return { ok: true, ...(res && typeof res === "object" ? res : { result: res }) };
  }

  async function handleFindReference(msg = {}) {
    await ensureConfigLoaded();
    const sec = await security.resolve();
    const cleanUrl = sec.stripSensitiveUrl(msg.url);
    if (!cleanUrl) {
      throw new HubPortError("BAD_ARGS", "需要提供有效的 http(s) URL。", { retryable: false });
    }
    const repoMatches = matchRepoMappings(cleanUrl, config.repoMappings);
    let remote = { matches: [] };
    if (hubPort.isConnected()) {
      const res = await hubPort.call("reference.find", {
        url: cleanUrl,
        ...(msg.hubId ? { hubId: String(msg.hubId).trim() } : {}),
        ...(msg.repo ? { repo: String(msg.repo).trim() } : {}),
        ...(msg.worktree ? { worktree: String(msg.worktree).trim() } : {}),
      });
      if (res && typeof res === "object") remote = res;
    }
    return {
      ok: true,
      url: cleanUrl,
      ...remote,
      matches: Array.isArray(remote.matches) ? remote.matches : [],
      ...(repoMatches.length ? { repoMatches } : {}),
    };
  }

  async function handleSetConfig(msg = {}) {
    await ensureConfigLoaded();
    const merged = normalizeHubConfig({
      defaultHub: msg.defaultHub !== undefined ? msg.defaultHub : config.defaultHub,
      repoMappings: msg.repoMappings !== undefined ? msg.repoMappings : config.repoMappings,
      hubEndpoints: msg.hubEndpoints !== undefined ? msg.hubEndpoints : config.hubEndpoints,
    });
    config = merged;
    if (storageLocal && typeof storageLocal.set === "function") {
      await storageLocal.set({ [HUB_CONFIG_KEY]: config });
    }
    hubPort.updateConfig?.(config);
    if (hubPort.isConnected()) {
      await hubPort.call("config.set", { ...config }).catch(() => {});
    }
    broadcast({
      event: {
        type: "config.updated",
        config: { ...config },
      },
    });
    return { ok: true, config: { ...config } };
  }

  async function handleAudit(msg = {}) {
    const sec = await security.resolve();
    const entries = await sec.delegationAuditLog.list({ limit: msg.limit || 200 });
    return { ok: true, entries: Array.isArray(entries) ? entries : [] };
  }

  async function handleTaskStatus(msg = {}) {
    await ensureTasksLoaded();
    const sec = await security.resolve();
    const taskId = String(msg.taskId || msg.pagelensTaskId || "").trim();
    if (!taskId) {
      throw new HubPortError("BAD_ARGS", "缺少 taskId。", { retryable: false });
    }
    const existing = findTask(taskId);
    const hubId = String(msg.hubId || existing?.hubId || "").trim();
    if (hubId && hubPort.isConnected()) {
      try {
        const res = await hubPort.call("task.status", {
          hubId,
          taskId: existing?.hubTaskId || taskId,
          pagelensTaskId: existing?.pagelensTaskId || taskId,
          hubTaskId: existing?.hubTaskId || taskId,
        });
        if (res && typeof res === "object") {
          const sanitized = sanitizeTaskFields(res, sec.sanitizeInboundHubOutput, hubId);
          const merged = mergeTaskRecord({
            ...sanitized,
            pagelensTaskId: existing?.pagelensTaskId || sanitized.pagelensTaskId || taskId,
            hubId,
          });
          if (merged && TERMINAL_TASK_STATUSES.has(merged.status)) {
            await cleanupTaskResources(merged.pagelensTaskId, `status_${merged.status}`);
          }
          await persistTasks();
          return { ok: true, task: merged };
        }
      } catch (err) {
        if (existing) return { ok: true, task: existing, stale: true, error: toHubError(err).toJSON() };
        throw err;
      }
    }
    if (existing) return { ok: true, task: existing };
    throw new HubPortError("TARGET_NOT_FOUND", `找不到任务：${taskId}`, { retryable: false });
  }

  async function handleMessage(msg) {
    switch (msg.type) {
      case "pl.hub.status":
        return handleStatus(msg);
      case "pl.hub.listHubs":
        return handleListHubs();
      case "pl.hub.discover":
        return handleDiscover(msg);
      case "pl.hub.dispatch":
        return handleDispatch(msg);
      case "pl.hub.reply":
        return handleReply(msg);
      case "pl.hub.answerDialog":
        return handleAnswerDialog(msg);
      case "pl.hub.cancel":
        return handleCancel(msg);
      case "pl.hub.focus":
        return handleFocus(msg);
      case "pl.hub.findReference":
        return handleFindReference(msg);
      case "pl.hub.setConfig":
        return handleSetConfig(msg);
      case "pl.hub.audit":
        return handleAudit(msg);
      case "pl.hub.taskStatus":
        return handleTaskStatus(msg);
      case "pl.hub.panelViewing": {
        const key = String(msg.windowId ?? "default");
        if (msg.active === false || !msg.taskId) activeViewingTasks.delete(key);
        else activeViewingTasks.set(key, String(msg.taskId));
        return { ok: true };
      }
      case "pl.hub.reconnect": {
        hubPort.kick();
        return handleStatus({});
      }
      default:
        throw new HubPortError("BAD_ARGS", `未知 Hub 消息类型：${msg.type}`, { retryable: false });
    }
  }

  function onRuntimeMessage(msg, sender, sendResponse) {
    if (typeof msg?.type !== "string" || !msg.type.startsWith("pl.hub.") || msg.type === "pl.hub.event") return false;
    // Same-extension sender guard: reject external extensions or missing runtime id.
    if (!runtime?.id || sender?.id !== runtime.id) return false;
    handleMessage(msg)
      .then((res) => sendResponse(res))
      .catch((err) => sendResponse(formatErrorResult(err)));
    return true;
  }

  function onAlarm(alarm) {
    if (alarm?.name !== HUB_ALARM_NAME) return;
    hubPort.kick?.();
  }

  async function ensureAlarm() {
    if (!alarms || typeof alarms.create !== "function") return false;
    const existing = typeof alarms.get === "function" ? await alarms.get(HUB_ALARM_NAME).catch(() => null) : null;
    if (!existing) {
      await alarms.create(HUB_ALARM_NAME, { periodInMinutes: 1 });
    }
    return true;
  }

  runtime?.onMessage?.addListener?.(onRuntimeMessage);
  alarms?.onAlarm?.addListener?.(onAlarm);

  ensureConfigLoaded().catch(() => {});
  ensureTasksLoaded().catch(() => {});
  ensureAlarm().catch(() => {});
  // Decoupled from agentGatewayEnabled: outbound hub port starts immediately on SW boot.
  hubPort.start?.();

  const service = {
    port: hubPort,
    ensureAlarm,
    kick: () => hubPort.kick?.(),
    stop: () => {
      runtime?.onMessage?.removeListener?.(onRuntimeMessage);
      alarms?.onAlarm?.removeListener?.(onAlarm);
      hubPort.stop?.();
    },
    handleMessage,
    handlePortEvent,
    handlePortTasks,
    setViewingTask(taskId, key = "default") {
      if (!taskId) activeViewingTasks.delete(String(key));
      else activeViewingTasks.set(String(key), String(taskId));
    },
    getTasks: listTasks,
    getConfig: () => ({ ...config }),
  };

  if (!hasOverrides || options.singleton === true) {
    installedService = service;
  }
  return service;
}
