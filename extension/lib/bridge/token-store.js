/**
 * agentTokens 存在 chrome.storage.local 顶层（不在 settings 里，避免随设置导出/被 Agent 设置工具读到）。
 * agentTaskTokens 存在 chrome.storage.session 顶层（仅当前浏览器会话存活，不污染持久 listAgentTokens）。
 */

import {
  TASK_TOKEN_DEFAULT_TTL_MS,
  createTaskTokenRecord,
  createTokenRecord,
  normalizeTokenList,
  publicTokenInfo,
  tokenState,
} from "./auth.js";

export const TOKENS_KEY = "agentTokens";
export const TASK_TOKENS_KEY = "agentTaskTokens";

function area(storage) {
  return storage || globalThis.chrome?.storage?.local;
}

function sessionArea(storage) {
  return storage || globalThis.chrome?.storage?.session;
}

export async function loadAgentTokens(storage) {
  const store = area(storage);
  if (!store) return [];
  const got = await store.get(TOKENS_KEY);
  return normalizeTokenList(got?.[TOKENS_KEY]);
}

let tail = Promise.resolve();

/** 读-改-写串行化：同一页面里快速连点“新建/吊销”不会互相覆盖。 */
function mutate(storage, fn) {
  const run = tail.then(async () => saveAgentTokens(await fn(await loadAgentTokens(storage)), storage));
  tail = run.catch(() => {});
  return run;
}

async function saveAgentTokens(list, storage) {
  const next = normalizeTokenList(list);
  await area(storage).set({ [TOKENS_KEY]: next });
  return next;
}

/** 返回 { token（明文，只此一次）, info }。 */
export async function addAgentToken(spec, { storage, now = Date.now() } = {}) {
  const { token, record } = await createTokenRecord(spec, { now });
  await mutate(storage, (list) => [...list, record]);
  return { token, info: publicTokenInfo(record, now) };
}

export async function revokeAgentToken(id, { storage, now = Date.now() } = {}) {
  return mutate(storage, (list) => list.map((r) => (r.id === id && r.revokedAt == null ? { ...r, revokedAt: now } : r)));
}

export async function removeAgentToken(id, { storage } = {}) {
  return mutate(storage, (list) => list.filter((r) => r.id !== id));
}

export async function listAgentTokens({ storage, now = Date.now() } = {}) {
  return (await loadAgentTokens(storage)).map((r) => publicTokenInfo(r, now));
}

// ---- Ephemeral Task Tokens (chrome.storage.session) ----

export async function loadTaskTokens(storage) {
  const store = sessionArea(storage);
  if (!store) return [];
  const got = await store.get(TASK_TOKENS_KEY);
  return normalizeTokenList(got?.[TASK_TOKENS_KEY]).filter((r) => r.kind === "task");
}

let taskTail = Promise.resolve();

function mutateTaskTokens(storage, fn) {
  const run = taskTail.then(async () => {
    const store = sessionArea(storage);
    if (!store) return [];
    const current = await loadTaskTokens(store);
    const next = normalizeTokenList(await fn(current)).filter((r) => r.kind === "task");
    await store.set({ [TASK_TOKENS_KEY]: next });
    return next;
  });
  taskTail = run.catch(() => {});
  return run;
}

/** 签发短期回调 Task Token，写入 chrome.storage.session（不写入持久化 agentTokens）。 */
export async function addTaskToken(spec, { storage, now = Date.now(), randomBytes, id } = {}) {
  const { token, record } = await createTaskTokenRecord(spec, { now, randomBytes, id });
  await mutateTaskTokens(storage, (list) => [...list, record]);
  return { token, info: publicTokenInfo(record, now) };
}

/** 按 tokenId 或 taskId 吊销任务 token（支持 (idOrTaskId, reason, opts) 或 (idOrTaskId, opts)）。 */
export async function revokeTaskToken(idOrTaskId, reasonOrOpts = "revoked", maybeOpts = {}) {
  const opts = typeof reasonOrOpts === "object" && reasonOrOpts !== null ? reasonOrOpts : maybeOpts;
  const reason = typeof reasonOrOpts === "string" ? reasonOrOpts : (opts?.reason || "revoked");
  const { storage, now = Date.now() } = opts || {};
  const target = String(idOrTaskId || "").trim();
  return mutateTaskTokens(storage, (list) =>
    list.map((r) =>
      (r.id === target || r.taskId === target) && r.revokedAt == null
        ? { ...r, revokedAt: now, revokedReason: String(reason || "revoked").slice(0, 120) }
        : r,
    ),
  );
}

/** 吊销全部会话级 Task Token。 */
export async function revokeAllTaskTokens(reasonOrOpts = {}, maybeOpts = {}) {
  const opts = typeof reasonOrOpts === "object" && reasonOrOpts !== null ? reasonOrOpts : maybeOpts;
  const reason = typeof reasonOrOpts === "string" ? reasonOrOpts : (opts?.reason || "revoked_all");
  const { storage, now = Date.now() } = opts || {};
  return mutateTaskTokens(storage, (list) =>
    list.map((r) => (r.revokedAt == null ? { ...r, revokedAt: now, revokedReason: String(reason).slice(0, 120) } : r)),
  );
}

/**
 * 滑动续期（不超过 absMaxAt）并递增 callCount；对已吊销或已过期的 token 返回 null。
 * 支持 touchTaskToken(id, now, opts) 与 touchTaskToken(id, opts)。
 */
export async function touchTaskToken(id, nowOrOpts = Date.now(), maybeOpts = {}) {
  const opts = typeof nowOrOpts === "object" && nowOrOpts !== null ? nowOrOpts : maybeOpts;
  const now = typeof nowOrOpts === "number" ? nowOrOpts : (opts?.now ?? Date.now());
  const { storage, ttlMs } = opts || {};
  let updated = null;
  await mutateTaskTokens(storage, (list) =>
    list.map((r) => {
      if (r.id !== id) return r;
      if (tokenState(r, now) !== "active") return r;
      const slide = Number.isFinite(Number(ttlMs)) && Number(ttlMs) > 0
        ? Number(ttlMs)
        : (r.ttlMs || TASK_TOKEN_DEFAULT_TTL_MS);
      const rawNextExp = now + slide;
      const capped = r.absMaxAt != null ? Math.min(r.absMaxAt, rawNextExp) : rawNextExp;
      const nextExp = Math.max(r.expiresAt ?? 0, capped);
      updated = {
        ...r,
        expiresAt: nextExp,
        callCount: (r.callCount || 0) + 1,
      };
      return updated;
    }),
  );
  return updated;
}

/** allowNewTabs=true 时，将任务新开的 tabId 登记到该任务 token 的 bind.tabIds 中。 */
export async function adoptTaskTokenTab(id, tabId, { storage } = {}) {
  if (!Number.isInteger(tabId) || tabId < 1) return null;
  let updated = null;
  await mutateTaskTokens(storage, (list) =>
    list.map((r) => {
      if (r.id !== id || r.bind?.allowNewTabs !== true) return r;
      const prev = Array.isArray(r.bind.tabIds) ? r.bind.tabIds : [];
      if (prev.includes(tabId)) {
        updated = r;
        return r;
      }
      updated = { ...r, bind: { ...r.bind, tabIds: [...prev, tabId] } };
      return updated;
    }),
  );
  return updated;
}

/**
 * 合并持久化 agentTokens 与会话级 agentTaskTokens，返回当前仍处于 active 的全部 token（供 verifyToken 使用）。
 * listAgentTokens() 仍只返回持久化的 agentTokens，不会被短期任务 token 污染。
 */
export async function loadAllActiveTokens({ storage, localStorage, sessionStorage, local, session, now = Date.now() } = {}) {
  const [persistent, ephemeral] = await Promise.all([
    loadAgentTokens(localStorage || local || storage),
    loadTaskTokens(sessionStorage || session),
  ]);
  return [...persistent, ...ephemeral].filter((r) => tokenState(r, now) === "active");
}
