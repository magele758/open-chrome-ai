/**
 * Local article-run ledger. Blocks blind replay while a run is still unconfirmed.
 * Storage key and blocking states come from ./contracts.js.
 * Serializes access per storage backend (plus browser Web Locks when using chrome.storage.local)
 * so Side Panel and Service Worker share atomic run leases and never lose concurrent updates.
 */

import {
  ARTICLE_LEDGER_STORAGE_KEY,
  ARTICLE_STATES,
  BLOCKING_REPLAY_STATES,
} from "./contracts.js";
import { redactWechatTokens } from "./routes.js";

const MAX_RUNS = 100;
const DEFAULT_LEASE_TTL_MS = 10 * 60_000;
const STORAGE_QUEUE_SYM = Symbol.for("pagelens.articleLedger.queue");
const DEFAULT_LEDGER_LOCK = "pagelens.article_ledger.default";
export const ARTICLE_RUN_LOCK_PREFIX = "pagelens.article_run.";

const fallbackQueues = new WeakMap();
let defaultQueue = Promise.resolve();

function hasCompletionMark(record) {
  return Boolean(record?.completedAt || record?.finishedAt || record?.completed === true || record?.done === true);
}

function normalizeLeases(raw) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
  const out = {};
  for (const [key, value] of Object.entries(raw)) {
    if (!key || !value || typeof value !== "object" || !value.runId) continue;
    out[key] = {
      runId: String(value.runId),
      startedAt: Number(value.startedAt) || 0,
      updatedAt: Number(value.updatedAt || value.startedAt) || 0,
      hasWebLock: value.hasWebLock === true,
    };
  }
  return out;
}

function normalizeLedger(value) {
  const runs = Array.isArray(value?.runs) ? value.runs.filter((item) => item && typeof item === "object") : [];
  const leases = normalizeLeases(value?.leases);
  return { runs, leases };
}

function unwrapStored(key, result) {
  if (result == null) return undefined;
  if (
    typeof result === "object" &&
    Object.prototype.hasOwnProperty.call(result, key) &&
    !Object.prototype.hasOwnProperty.call(result, "runs")
  ) {
    return result[key];
  }
  return result;
}

function adaptStorage(storage) {
  if (storage && typeof storage.get === "function" && typeof storage.set === "function") {
    return {
      isDefaultChrome: false,
      queueTarget: storage,
      async get(key) {
        return unwrapStored(key, await storage.get(key));
      },
      async set(key, value) {
        await storage.set(key, value);
      },
    };
  }
  const local = globalThis.chrome?.storage?.local;
  if (local?.get && local?.set) {
    return {
      isDefaultChrome: true,
      queueTarget: local,
      async get(key) {
        return unwrapStored(key, await local.get(key));
      },
      async set(key, value) {
        await local.set({ [key]: value });
      },
    };
  }
  const mem = new Map();
  return {
    isDefaultChrome: false,
    queueTarget: mem,
    async get(key) {
      return mem.has(key) ? structuredClone(mem.get(key)) : undefined;
    },
    async set(key, value) {
      mem.set(key, structuredClone(value));
    },
  };
}

function runOnStorageQueue(target, task) {
  if (target && (typeof target === "object" || typeof target === "function")) {
    try {
      const prev = target[STORAGE_QUEUE_SYM] || Promise.resolve();
      const next = prev.then(task, task);
      target[STORAGE_QUEUE_SYM] = next.catch(() => {});
      return next;
    } catch {
      const prev = fallbackQueues.get(target) || Promise.resolve();
      const next = prev.then(task, task);
      fallbackQueues.set(target, next.catch(() => {}));
      return next;
    }
  }
  const next = defaultQueue.then(task, task);
  defaultQueue = next.catch(() => {});
  return next;
}

export async function isArticleRunLockHeld(runId) {
  const locks = globalThis.navigator?.locks;
  if (!runId || typeof locks?.request !== "function") return false;
  try {
    return await locks.request(`${ARTICLE_RUN_LOCK_PREFIX}${runId}`, { ifAvailable: true }, (lock) => !lock);
  } catch {
    return false;
  }
}

async function isLeaseAlive(lease, now, ttlMs, excluded) {
  if (!lease?.runId) return false;
  if (excluded?.has(String(lease.runId))) return true;
  if (typeof globalThis.navigator?.locks?.request === "function") {
    const held = await isArticleRunLockHeld(lease.runId);
    if (held) return true;
    if (lease.hasWebLock === true) return false;
  }
  const stamp = Number(lease.updatedAt || lease.startedAt || 0);
  return stamp > 0 && now - stamp <= ttlMs;
}

function sameAccount(record, accountId) {
  if (accountId == null || accountId === "") return true;
  const want = String(accountId);
  const ids = [record.accountId, record.expectedAccountId]
    .filter((value) => value != null && value !== "")
    .map(String);
  return ids.includes(want);
}

export function createArticleLedger({ storage } = {}) {
  const store = adaptStorage(storage);

  function serialized(task) {
    const run = () => runOnStorageQueue(store.queueTarget, task);
    const locks = globalThis.navigator?.locks;
    if (store.isDefaultChrome && typeof locks?.request === "function") {
      return locks.request(DEFAULT_LEDGER_LOCK, run);
    }
    return run();
  }

  async function loadRaw() {
    const value = await store.get(ARTICLE_LEDGER_STORAGE_KEY);
    return normalizeLedger(value);
  }

  async function persistRaw(runs, leases, protectRunId = null) {
    let trimmed = runs;
    const nonBlockingCount = runs.filter((item) => !BLOCKING_REPLAY_STATES.has(item?.status)).length;
    if (nonBlockingCount > MAX_RUNS) {
      let toDrop = nonBlockingCount - MAX_RUNS;
      const kept = [];
      for (const item of runs) {
        if (
          toDrop > 0 &&
          !BLOCKING_REPLAY_STATES.has(item?.status) &&
          (!protectRunId || item?.runId !== protectRunId)
        ) {
          toDrop -= 1;
          continue;
        }
        kept.push(item);
      }
      trimmed = kept;
    }
    const payload = leases && Object.keys(leases).length > 0 ? { runs: trimmed, leases } : { runs: trimmed };
    await store.set(ARTICLE_LEDGER_STORAGE_KEY, payload);
    return trimmed;
  }

  return {
    load() {
      return serialized(async () => {
        const { runs } = await loadRaw();
        return { runs };
      });
    },
    getRun(runId) {
      return serialized(async () => {
        const { runs } = await loadRaw();
        const found = runs.find((record) => record.runId === runId);
        return found ? { ...found } : null;
      });
    },
    findByIdempotencyKey(key, accountId = null) {
      if (!key) return Promise.resolve(null);
      return serialized(async () => {
        const { runs } = await loadRaw();
        let fallback = null;
        for (let i = runs.length - 1; i >= 0; i -= 1) {
          const record = runs[i];
          if (record.idempotencyKey !== key) continue;
          if (!sameAccount(record, accountId)) continue;
          if (record.status === ARTICLE_STATES.DRAFT_VERIFIED) return { ...record };
          if (!fallback) fallback = { ...record };
        }
        return fallback;
      });
    },
    findActiveOrUnconfirmed(articleId, accountId) {
      return serialized(async () => {
        const { runs } = await loadRaw();
        for (let i = runs.length - 1; i >= 0; i -= 1) {
          const record = runs[i];
          if (record.articleId !== articleId) continue;
          if (!sameAccount(record, accountId)) continue;
          if (!BLOCKING_REPLAY_STATES.has(record.status)) continue;
          return { ...record };
        }
        return null;
      });
    },
    tryAcquireLease(key, runId, options = {}) {
      if (!key || !runId) return Promise.resolve({ acquired: false, holder: null });
      const now = options.now ?? Date.now();
      const ttlMs = Number.isFinite(Number(options.ttlMs)) ? Number(options.ttlMs) : DEFAULT_LEASE_TTL_MS;
      const hasWebLock = options.hasWebLock === true;
      const excluded = options.excludeRunIds ? new Set([...options.excludeRunIds].map(String)) : null;
      return serialized(async () => {
        const { runs, leases } = await loadRaw();
        const existing = leases[key];
        if (existing && String(existing.runId) !== String(runId)) {
          const alive = await isLeaseAlive(existing, now, ttlMs, excluded);
          if (alive) return { acquired: false, holder: { ...existing } };
        }
        leases[key] = {
          runId: String(runId),
          startedAt: existing && String(existing.runId) === String(runId) ? existing.startedAt : now,
          updatedAt: now,
          hasWebLock,
        };
        await persistRaw(runs, leases);
        return { acquired: true, holder: { ...leases[key] } };
      });
    },
    releaseLease(key, runId) {
      if (!key || !runId) return Promise.resolve();
      return serialized(async () => {
        const { runs, leases } = await loadRaw();
        if (leases[key] && String(leases[key].runId) === String(runId)) {
          delete leases[key];
          await persistRaw(runs, leases);
        }
      });
    },
    upsertRun(record) {
      if (!record || typeof record !== "object" || !record.runId) {
        return Promise.reject(new Error("upsertRun 需要带 runId 的记录"));
      }
      return serialized(async () => {
        const { runs, leases } = await loadRaw();
        const idx = runs.findIndex((item) => item.runId === record.runId);
        const merged = idx >= 0 ? { ...runs[idx], ...record } : { ...record };
        const clean = redactWechatTokens(merged);
        if (idx >= 0) runs[idx] = clean;
        else runs.push(clean);
        const trimmed = await persistRaw(runs, leases, record.runId);
        const saved = trimmed.find((item) => item.runId === record.runId);
        return saved ? { ...saved } : null;
      });
    },
    markInterruptedOnBoot(now, options = {}) {
      const stamp = now ?? Date.now();
      const ttlMs = Number.isFinite(Number(options?.ttlMs)) ? Number(options.ttlMs) : DEFAULT_LEASE_TTL_MS;
      const excluded = options?.excludeRunIds
        ? new Set([...options.excludeRunIds].map(String))
        : null;
      return serialized(async () => {
        const { runs, leases } = await loadRaw();
        const activeLeaseRunIds = new Set();
        let leasesDirty = false;
        for (const [leaseKey, lease] of Object.entries(leases)) {
          const alive = await isLeaseAlive(lease, stamp, ttlMs, excluded);
          if (alive) activeLeaseRunIds.add(String(lease.runId));
          else {
            delete leases[leaseKey];
            leasesDirty = true;
          }
        }
        const changed = [];
        const next = [];
        for (const record of runs) {
          if (record.status !== ARTICLE_STATES.ACCEPTED || hasCompletionMark(record)) {
            next.push(record);
            continue;
          }
          const rid = String(record.runId);
          if (excluded?.has(rid) || activeLeaseRunIds.has(rid) || (await isArticleRunLockHeld(rid))) {
            next.push(record);
            continue;
          }
          const updated = { ...record, status: ARTICLE_STATES.INTERRUPTED, interruptedAt: stamp };
          changed.push(updated);
          next.push(updated);
        }
        if (changed.length || leasesDirty) await persistRaw(next, leases);
        return { interrupted: changed.length, runs: changed.map((record) => ({ ...record })) };
      });
    },
    listRecent(limit = 20) {
      return serialized(async () => {
        const { runs } = await loadRaw();
        const count = Number.isFinite(Number(limit)) ? Math.max(0, Number(limit)) : 20;
        return runs.slice(-count).reverse().map((record) => ({ ...record }));
      });
    },
  };
}
