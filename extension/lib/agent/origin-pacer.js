/**
 * Per-origin navigation pacer.
 *
 * Caps in-flight work, spaces starts with jitter, and steps a shared circuit
 * breaker: normal → slowed → paused, or straight to halted on a captcha / login
 * challenge. A halt never clears itself — the user must call resume() after
 * they finish the challenge. This module does not solve captchas or refresh
 * logins; it only slows, cools down, or stops.
 */

export const PACER_STATES = Object.freeze({
  NORMAL: "normal",
  SLOWED: "slowed",
  PAUSED: "paused",
  HALTED: "halted",
});

export const PACER_STORAGE_KEY = "pl.originPacer.state";

const BUILTIN_DEFAULTS = Object.freeze({
  maxInFlight: 3,
  minGapMs: 600,
  jitterRatio: 0.3,
  baseCooldownMs: 30_000,
  maxCooldownMs: 600_000,
  consecutiveFailuresToSlow: 2,
});

const BUILTIN_SELLER_DEFAULTS = Object.freeze({
  maxInFlight: 2,
  minGapMs: 1200,
  jitterRatio: 0.3,
  baseCooldownMs: 30_000,
  maxCooldownMs: 600_000,
  consecutiveFailuresToSlow: 2,
});

const SIGNAL_META = Object.freeze({
  throttle: { code: "RATE_LIMIT", reason: "站点提示请求过于频繁" },
  timeout: { code: "TIMEOUT", reason: "站点请求超时，已降速" },
  error: { code: "UPSTREAM_ERROR", reason: "站点请求失败，已降速" },
  captcha: { code: "CAPTCHA_REQUIRED", reason: "站点要求人工安全验证" },
  login: { code: "LOGIN_REQUIRED", reason: "站点登录态失效，需要人工重新登录" },
});

const RATE_LIMIT_TEXT = /操作.{0,4}频繁|请求.{0,4}频繁|提交.{0,4}频繁|too many requests|rate.?limit|429/i;
const CAPTCHA_TEXT = /captcha|verifycenter|人机验证|安全验证|滑动验证|拖动滑块/i;
const LOGIN_TEXT = /SELLER_LOGIN_REQUIRED|登录已失效|重新登录|please log in|sign in/i;
const DEGRADED = new Set([PACER_STATES.SLOWED, PACER_STATES.PAUSED, PACER_STATES.HALTED]);

function hostnameOf(value) {
  try {
    const host = new URL(value).hostname.toLowerCase().replace(/\.$/, "");
    return host || "";
  } catch {
    return "";
  }
}

/**
 * Group key is the hostname, lowercased.
 * Seller backends (seller.*, *.seller.*, sellerhub.*) stay on their own
 * subdomain. Ordinary hosts are also keyed by hostname so sibling subdomains
 * are not folded together.
 */
export function originGroupOf(urlOrOrigin) {
  const raw = String(urlOrOrigin ?? "").trim();
  if (!raw) return "";
  return hostnameOf(raw) || hostnameOf(`https://${raw}`) || raw.toLowerCase();
}

export function detectThrottleSignal(text, { status } = {}) {
  if (status === 429 || status === 503) {
    return { kind: "throttle", code: "HTTP_429", reason: "站点返回限流状态码" };
  }
  const body = text == null ? "" : String(text);
  if (!body) return null;
  if (RATE_LIMIT_TEXT.test(body)) {
    return { kind: "throttle", code: "RATE_LIMIT", reason: SIGNAL_META.throttle.reason };
  }
  if (CAPTCHA_TEXT.test(body)) {
    return { kind: "captcha", code: "CAPTCHA_REQUIRED", reason: SIGNAL_META.captcha.reason };
  }
  if (LOGIN_TEXT.test(body)) {
    return { kind: "login", code: "LOGIN_REQUIRED", reason: SIGNAL_META.login.reason };
  }
  return null;
}

function clamp01(value) {
  const n = Number(value);
  if (!Number.isFinite(n)) return 0;
  if (n <= 0) return 0;
  if (n >= 1) return 1;
  return n;
}

function finite(value, fallback, min = 0) {
  const n = Number(value);
  return Number.isFinite(n) && n >= min ? n : fallback;
}

function resolveLimits(partial, fallback) {
  const src = { ...fallback, ...(partial && typeof partial === "object" ? partial : {}) };
  return {
    maxInFlight: Math.max(1, Math.floor(finite(src.maxInFlight, fallback.maxInFlight, 1))),
    minGapMs: finite(src.minGapMs, fallback.minGapMs),
    jitterRatio: Math.min(1, finite(src.jitterRatio, fallback.jitterRatio)),
    baseCooldownMs: finite(src.baseCooldownMs, fallback.baseCooldownMs),
    maxCooldownMs: finite(src.maxCooldownMs, fallback.maxCooldownMs),
    consecutiveFailuresToSlow: Math.max(1, Math.floor(finite(
      src.consecutiveFailuresToSlow,
      fallback.consecutiveFailuresToSlow,
      1,
    ))),
  };
}

function sellerHost(group) {
  return String(group || "").includes("seller");
}

function abortError() {
  try {
    return new DOMException("The operation was aborted", "AbortError");
  } catch {
    const err = new Error("The operation was aborted");
    err.name = "AbortError";
    return err;
  }
}

function throwIfAborted(signal) {
  if (signal?.aborted) throw abortError();
}

function memoryStorage() {
  const bag = new Map();
  return {
    async get(key) {
      const keys = [].concat(key ?? []);
      const out = {};
      for (const item of keys) {
        if (bag.has(item)) out[item] = structuredClone(bag.get(item));
      }
      return out;
    },
    async set(items) {
      for (const [key, value] of Object.entries(items || {})) bag.set(key, structuredClone(value));
    },
  };
}

function defaultStorage() {
  const session = globalThis.chrome?.storage?.session;
  if (session && typeof session.get === "function" && typeof session.set === "function") return session;
  return memoryStorage();
}

function emptyStats() {
  return { waitedMs: 0, cooldowns: 0, maxInFlightSeen: 0 };
}

export function createOriginPacer({
  now = () => Date.now(),
  random = Math.random,
  sleep = defaultSleep,
  storage = defaultStorage(),
  defaults,
  sellerDefaults,
} = {}) {
  const normalLimits = resolveLimits(defaults, BUILTIN_DEFAULTS);
  const sellerLimits = resolveLimits(sellerDefaults, BUILTIN_SELLER_DEFAULTS);
  const local = new Map();
  const creating = new Map();
  let storageChain = Promise.resolve();

  function withStorage(fn) {
    const run = storageChain.then(fn, fn);
    storageChain = run.then(() => {}, () => {});
    return run;
  }

  async function readStore() {
    try {
      const data = await storage.get(PACER_STORAGE_KEY);
      const bucket = data && typeof data === "object" ? data[PACER_STORAGE_KEY] : null;
      if (!bucket || typeof bucket !== "object") return {};
      return structuredClone(bucket);
    } catch {
      // A storage read failure must not abort navigation. Memory state still paces.
      return {};
    }
  }

  function limitsFor(groupKey, kind) {
    return (kind === "seller" || sellerHost(groupKey)) ? { ...sellerLimits } : { ...normalLimits };
  }

  function fresh(groupKey, kind) {
    const seller = kind === "seller" || sellerHost(groupKey);
    return {
      key: groupKey,
      state: PACER_STATES.NORMAL,
      inFlight: 0,
      nextAllowedAt: 0,
      cooldownUntil: 0,
      consecutiveSignals: 0,
      consecutiveSuccesses: 0,
      ewmaMs: 0,
      ewmaSamples: 0,
      reason: "",
      code: "",
      updatedAt: 0,
      revision: 0,
      baseRevision: 0,
      seller,
      baseLimits: limitsFor(groupKey, kind),
      stats: emptyStats(),
      waiters: [],
      gate: Promise.resolve(),
      dropped: false,
    };
  }

  function durableOf(group) {
    return {
      state: group.state,
      nextAllowedAt: group.nextAllowedAt,
      cooldownUntil: group.cooldownUntil,
      consecutiveSignals: group.consecutiveSignals,
      consecutiveSuccesses: group.consecutiveSuccesses,
      ewmaMs: group.ewmaMs,
      ewmaSamples: group.ewmaSamples,
      reason: group.reason || "",
      code: group.code || "",
      updatedAt: group.updatedAt || 0,
      revision: group.revision || 0,
      seller: Boolean(group.seller),
      baseLimits: { ...group.baseLimits },
      stats: { ...emptyStats(), ...group.stats },
      inFlight: 0,
    };
  }

  function applyDurable(group, stored) {
    const baseLimits = stored.baseLimits && typeof stored.baseLimits === "object"
      ? resolveLimits(stored.baseLimits, group.seller ? sellerLimits : normalLimits)
      : group.baseLimits;
    group.state = DEGRADED.has(stored.state) || stored.state === PACER_STATES.NORMAL
      ? stored.state
      : PACER_STATES.NORMAL;
    group.nextAllowedAt = finite(stored.nextAllowedAt, group.nextAllowedAt);
    group.cooldownUntil = finite(stored.cooldownUntil, 0);
    group.consecutiveSignals = Math.max(0, Math.floor(finite(stored.consecutiveSignals, 0)));
    group.consecutiveSuccesses = Math.max(0, Math.floor(finite(stored.consecutiveSuccesses, 0)));
    group.ewmaMs = finite(stored.ewmaMs, 0);
    group.ewmaSamples = Math.max(0, Math.floor(finite(stored.ewmaSamples, 0)));
    group.reason = typeof stored.reason === "string" ? stored.reason : "";
    group.code = typeof stored.code === "string" ? stored.code : "";
    group.updatedAt = finite(stored.updatedAt, 0);
    group.revision = Math.max(0, Math.floor(finite(stored.revision, 0)));
    group.baseRevision = group.revision;
    group.seller = Boolean(stored.seller);
    group.baseLimits = baseLimits;
    group.stats = { ...emptyStats(), ...(stored.stats || {}) };
  }

  function absorbStored(group, stored) {
    if (!stored || (stored.revision || 0) <= (group.baseRevision || 0)) return;
    const inFlight = group.inFlight;
    const nextAllowedAt = group.nextAllowedAt;
    applyDurable(group, stored);
    group.inFlight = inFlight;
    group.nextAllowedAt = Math.max(nextAllowedAt || 0, group.nextAllowedAt || 0);
  }

  async function resolveGroup(urlOrOrigin, kind) {
    const key = originGroupOf(urlOrOrigin);
    const current = local.get(key);
    if (current && !current.dropped) {
      absorbStored(current, (await readStore())[key]);
      return current;
    }
    // Concurrent first touches must share one group object, or inFlight splits
    // across copies and the cap no longer holds.
    let pending = creating.get(key);
    if (!pending) {
      pending = (async () => {
        const stored = (await readStore())[key];
        const raced = local.get(key);
        if (raced && !raced.dropped) {
          absorbStored(raced, stored);
          return raced;
        }
        const group = fresh(key, kind);
        if (stored) applyDurable(group, stored);
        local.set(key, group);
        // A peer pacer only sees groups that have been written. First touch
        // publishes the fresh row; later mutations commit their own revision.
        if (!stored) await commit(group);
        return group;
      })();
      creating.set(key, pending);
      pending.finally(() => {
        if (creating.get(key) === pending) creating.delete(key);
      });
    }
    return pending;
  }

  async function commit(group) {
    if (group.dropped) return;
    await withStorage(async () => {
      if (group.dropped) return;
      try {
        const all = await readStore();
        if (group.dropped) return;
        const storedRev = all[group.key]?.revision || 0;
        group.revision = Math.max(storedRev, group.baseRevision || 0, group.revision || 0) + 1;
        group.baseRevision = group.revision;
        group.updatedAt = now();
        all[group.key] = durableOf(group);
        await storage.set({ [PACER_STORAGE_KEY]: all });
      } catch {
        // The breaker already changed in memory. A failed write stays local.
      }
    });
  }

  function enterGate(group) {
    const prev = group.gate || Promise.resolve();
    let unlock = () => {};
    const next = new Promise(resolve => { unlock = resolve; });
    group.gate = next;
    let opened = false;
    const release = () => {
      if (opened) return;
      opened = true;
      unlock();
    };
    return prev.then(() => release, () => release);
  }

  async function withGate(group, fn) {
    const release = await enterGate(group);
    try {
      return await fn();
    } finally {
      release();
    }
  }

  function wakeAll(group) {
    const pending = group.waiters.splice(0);
    for (const entry of pending) entry.resolve();
  }

  function waitSlot(group, signal) {
    return new Promise((resolve, reject) => {
      let settled = false;
      const entry = {};
      const finish = (fn, value) => {
        if (settled) return;
        settled = true;
        if (signal && entry.onAbort) signal.removeEventListener("abort", entry.onAbort);
        const index = group.waiters.indexOf(entry);
        if (index >= 0) group.waiters.splice(index, 1);
        fn(value);
      };
      entry.resolve = () => finish(resolve, undefined);
      entry.onAbort = () => finish(reject, abortError());
      if (signal?.aborted) {
        finish(reject, abortError());
        return;
      }
      if (signal) signal.addEventListener("abort", entry.onAbort, { once: true });
      group.waiters.push(entry);
    });
  }

  async function pause(ms, signal) {
    throwIfAborted(signal);
    const amount = Math.max(0, Number(ms) || 0);
    if (amount === 0) return;
    let onAbort = null;
    const aborted = signal
      ? new Promise((_, reject) => {
        onAbort = () => reject(abortError());
        signal.addEventListener("abort", onAbort, { once: true });
      })
      : null;
    try {
      await Promise.race([
        Promise.resolve(sleep(amount, signal)),
        ...(aborted ? [aborted] : []),
      ]);
    } finally {
      if (signal && onAbort) signal.removeEventListener("abort", onAbort);
    }
    throwIfAborted(signal);
  }

  function effectiveLimits(group) {
    const base = group.baseLimits;
    if (group.state === PACER_STATES.NORMAL || group.state === PACER_STATES.HALTED) return base;
    const slowed = {
      ...base,
      minGapMs: base.minGapMs * 2,
      maxInFlight: Math.max(1, base.maxInFlight - 1),
    };
    if (group.state === PACER_STATES.PAUSED) return { ...slowed, maxInFlight: 1 };
    return slowed;
  }

  function jitteredGap(limits) {
    if (!(limits.minGapMs > 0)) return 0;
    const swing = limits.jitterRatio > 0 ? (clamp01(random()) * 2 - 1) * limits.jitterRatio : 0;
    return limits.minGapMs * (1 + swing);
  }

  function cooldownMs(limits, consecutiveSignals, retryAfterMs) {
    const k = Math.max(1, consecutiveSignals);
    const capped = Math.min(limits.maxCooldownMs, limits.baseCooldownMs * 2 ** (k - 1));
    const factor = 1 + (clamp01(random()) * 2 - 1) * 0.2;
    const computed = capped * factor;
    const retry = Number(retryAfterMs);
    return Math.max(0, Number.isFinite(retry) ? retry : 0, computed);
  }

  function blockedError(group, code, fallback) {
    const reason = group.reason || fallback;
    return Object.assign(new Error(reason), {
      code,
      origin: group.key,
      state: group.state,
      waitMs: code === "ORIGIN_HALTED" ? Infinity : Math.max(0, group.cooldownUntil - now()),
    });
  }

  function view(group) {
    const limits = effectiveLimits(group);
    return {
      origin: group.key,
      state: group.state,
      inFlight: group.inFlight,
      nextAllowedAt: group.nextAllowedAt,
      cooldownUntil: group.cooldownUntil,
      consecutiveSignals: group.consecutiveSignals,
      consecutiveSuccesses: group.consecutiveSuccesses,
      ewmaMs: group.ewmaMs,
      reason: group.reason || "",
      code: group.code || "",
      updatedAt: group.updatedAt || 0,
      seller: Boolean(group.seller),
      limits: { maxInFlight: limits.maxInFlight, minGapMs: limits.minGapMs },
      stats: { ...emptyStats(), ...group.stats },
    };
  }

  function normalizeSignal(signalOrKind, extra = {}) {
    let kind = "error";
    let reason = "";
    let code = "";
    let retryAfterMs = extra.retryAfterMs;
    if (typeof signalOrKind === "string") {
      kind = signalOrKind.trim().toLowerCase() || "error";
    } else if (signalOrKind && typeof signalOrKind === "object") {
      kind = String(signalOrKind.kind || signalOrKind.type || "error").trim().toLowerCase();
      reason = signalOrKind.reason || "";
      code = signalOrKind.code || "";
      if (retryAfterMs == null) retryAfterMs = signalOrKind.retryAfterMs;
    }
    if (!Object.prototype.hasOwnProperty.call(SIGNAL_META, kind)) kind = "error";
    const meta = SIGNAL_META[kind];
    const retry = Number(retryAfterMs);
    return {
      kind,
      code: extra.code || code || meta.code,
      reason: extra.reason || reason || meta.reason,
      retryAfterMs: Number.isFinite(retry) && retry > 0 ? retry : 0,
    };
  }

  function applySignal(group, signalOrKind, extra) {
    const signal = normalizeSignal(signalOrKind, extra);
    group.consecutiveSuccesses = 0;
    group.reason = signal.reason;
    group.code = signal.code;
    if (signal.kind === "captcha" || signal.kind === "login") {
      group.consecutiveSignals += 1;
      group.state = PACER_STATES.HALTED;
      group.cooldownUntil = 0;
      wakeAll(group);
      return;
    }
    group.consecutiveSignals += 1;
    const threshold = group.baseLimits.consecutiveFailuresToSlow;
    if (group.state === PACER_STATES.HALTED) {
      wakeAll(group);
      return;
    }
    if (group.state === PACER_STATES.NORMAL) {
      if (group.consecutiveSignals >= threshold) group.state = PACER_STATES.SLOWED;
      return;
    }
    group.cooldownUntil = now() + cooldownMs(group.baseLimits, group.consecutiveSignals, signal.retryAfterMs);
    group.state = PACER_STATES.PAUSED;
    group.stats.cooldowns += 1;
    wakeAll(group);
  }

  function applySuccess(group, durationMs) {
    if (Number.isFinite(durationMs) && durationMs >= 0) {
      group.ewmaMs = group.ewmaSamples > 0 ? group.ewmaMs * 0.8 + durationMs * 0.2 : durationMs;
      group.ewmaSamples += 1;
    }
    if (group.state === PACER_STATES.HALTED) return;
    group.consecutiveSignals = Math.max(0, group.consecutiveSignals - 1);
    if (group.state === PACER_STATES.PAUSED) {
      // Half-open probe succeeded: step down to slowed, then require two
      // further successes before returning to normal.
      group.state = PACER_STATES.SLOWED;
      group.cooldownUntil = 0;
      group.consecutiveSuccesses = 0;
      return;
    }
    group.consecutiveSuccesses += 1;
    if (group.state === PACER_STATES.SLOWED && group.consecutiveSuccesses >= 2) {
      group.state = PACER_STATES.NORMAL;
      group.consecutiveSuccesses = 0;
      group.reason = "";
      group.code = "";
    }
  }

  function signalFromError(err) {
    if (!err || typeof err !== "object") return null;
    const status = [err.status, err.statusCode].find(value => value === 429 || value === 503
      || (typeof value === "number" && Number.isFinite(value)));
    const text = [err.message, err.reason, typeof err.body === "string" ? err.body : ""]
      .filter(Boolean)
      .join("\n");
    return detectThrottleSignal(text, { status: typeof status === "number" ? status : undefined });
  }

  async function canStart(urlOrOrigin, { kind } = {}) {
    const group = await resolveGroup(urlOrOrigin, kind);
    return withGate(group, async () => {
      const t = now();
      if (group.state === PACER_STATES.HALTED) {
        return {
          ok: false,
          state: group.state,
          code: group.code,
          reason: group.reason,
          waitMs: Infinity,
        };
      }
      if (group.state === PACER_STATES.PAUSED && t < group.cooldownUntil) {
        return {
          ok: false,
          state: group.state,
          code: group.code,
          reason: group.reason,
          waitMs: group.cooldownUntil - t,
        };
      }
      if (group.state === PACER_STATES.PAUSED) {
        if (group.inFlight >= 1) {
          return {
            ok: false,
            state: group.state,
            code: group.code,
            reason: group.reason,
            waitMs: Math.max(0, group.nextAllowedAt - t),
          };
        }
        return {
          ok: true,
          state: group.state,
          code: group.code,
          reason: group.reason,
          waitMs: Math.max(0, group.nextAllowedAt - t),
          probing: true,
        };
      }
      const limits = effectiveLimits(group);
      const waitMs = Math.max(0, group.nextAllowedAt - t);
      if (group.inFlight >= limits.maxInFlight) {
        return { ok: false, state: group.state, code: group.code, reason: group.reason, waitMs };
      }
      return { ok: true, state: group.state, waitMs };
    });
  }

  async function acquire(group, { signal, onWait }) {
    let release = await enterGate(group);
    let sleptFor = null;
    try {
      for (;;) {
        throwIfAborted(signal);
        if (group.dropped) {
          throw Object.assign(new Error("origin pacer reset"), { code: "ORIGIN_RESET", origin: group.key, state: group.state });
        }
        if (group.state === PACER_STATES.HALTED) throw blockedError(group, "ORIGIN_HALTED", "站点已停机，需要人工恢复");
        if (group.state === PACER_STATES.PAUSED && now() < group.cooldownUntil) {
          throw blockedError(group, "ORIGIN_COOLDOWN", "站点冷却中");
        }
        const cap = effectiveLimits(group).maxInFlight;
        if (group.inFlight >= cap) {
          release();
          release = null;
          await waitSlot(group, signal);
          release = await enterGate(group);
          continue;
        }
        const wait = Math.max(0, group.nextAllowedAt - now());
        if (wait > 0 && sleptFor !== group.nextAllowedAt) {
          sleptFor = group.nextAllowedAt;
          group.stats.waitedMs += wait;
          onWait?.({
            origin: group.key,
            state: group.state,
            waitMs: wait,
            reason: group.reason || "",
            code: group.code || "",
          });
          await pause(wait, signal);
          continue;
        }
        group.inFlight += 1;
        group.stats.maxInFlightSeen = Math.max(group.stats.maxInFlightSeen || 0, group.inFlight);
        group.nextAllowedAt = now() + jitteredGap(effectiveLimits(group));
        return;
      }
    } finally {
      if (release) release();
    }
  }

  function releaseSlot(group) {
    group.inFlight = Math.max(0, group.inFlight - 1);
    const entry = group.waiters[0];
    entry?.resolve();
  }

  async function run(urlOrOrigin, fn, { signal, kind = "default", waitIfPaused = false, onWait } = {}) {
    const group = await resolveGroup(urlOrOrigin, kind);
    await withGate(group, async () => {
      throwIfAborted(signal);
      if (group.state === PACER_STATES.HALTED) throw blockedError(group, "ORIGIN_HALTED", "站点已停机，需要人工恢复");
      if (group.state === PACER_STATES.PAUSED && now() < group.cooldownUntil && !waitIfPaused) {
        throw blockedError(group, "ORIGIN_COOLDOWN", "站点冷却中");
      }
    });
    if (group.state === PACER_STATES.PAUSED && now() < group.cooldownUntil && waitIfPaused) {
      const waitMs = Math.max(0, group.cooldownUntil - now());
      onWait?.({
        origin: group.key,
        state: group.state,
        waitMs,
        reason: group.reason || "",
        code: group.code || "",
      });
      group.stats.waitedMs += waitMs;
      await pause(waitMs, signal);
      // Another context may have halted or extended the cooldown while we slept.
      absorbStored(group, (await readStore())[group.key]);
    }
    let acquired = false;
    try {
      await acquire(group, { signal, onWait });
      acquired = true;
      const startedAt = now();
      try {
        const result = await fn();
        const durationMs = Math.max(0, now() - startedAt);
        await recordSuccess(urlOrOrigin, { durationMs });
        return result;
      } catch (err) {
        const detected = signalFromError(err);
        if (detected) {
          const retryAfterMs = Number(err.retryAfterMs ?? err.retryAfter);
          await recordSignal(urlOrOrigin, detected, {
            retryAfterMs: Number.isFinite(retryAfterMs) ? retryAfterMs : undefined,
            reason: detected.reason,
            code: detected.code,
          }).catch(() => {});
        }
        throw err;
      }
    } finally {
      if (acquired) releaseSlot(group);
    }
  }

  async function recordSuccess(urlOrOrigin, { durationMs } = {}) {
    const group = await resolveGroup(urlOrOrigin);
    await withGate(group, async () => {
      applySuccess(group, Number(durationMs));
      await commit(group);
    });
  }

  async function recordSignal(urlOrOrigin, signalOrKind, extra = {}) {
    const group = await resolveGroup(urlOrOrigin, extra.kind);
    await withGate(group, async () => {
      applySignal(group, signalOrKind, extra);
      await commit(group);
    });
  }

  async function shouldRetry(urlOrOrigin) {
    const group = await resolveGroup(urlOrOrigin);
    return !DEGRADED.has(group.state);
  }

  async function resume(urlOrOrigin) {
    const group = await resolveGroup(urlOrOrigin);
    await withGate(group, async () => {
      group.state = PACER_STATES.NORMAL;
      group.cooldownUntil = 0;
      group.consecutiveSignals = 0;
      group.consecutiveSuccesses = 0;
      group.reason = "";
      group.code = "";
      group.nextAllowedAt = Math.min(group.nextAllowedAt || 0, now());
      await commit(group);
    });
  }

  async function getStatus(urlOrOrigin, { kind } = {}) {
    const group = await resolveGroup(urlOrOrigin, kind);
    return view(group);
  }

  async function listStatuses() {
    const all = await readStore();
    const keys = new Set([...local.keys(), ...Object.keys(all)]);
    const rows = [];
    for (const key of [...keys].sort()) {
      if (!key || key.startsWith("_")) continue;
      rows.push(await getStatus(key));
    }
    return rows;
  }

  function reset() {
    for (const group of local.values()) {
      group.dropped = true;
      wakeAll(group);
    }
    local.clear();
    return withStorage(async () => {
      try {
        await storage.set({ [PACER_STORAGE_KEY]: {} });
      } catch {
        // Local groups are already dropped. Ignore a storage clear failure.
      }
    });
  }

  return {
    canStart,
    run,
    recordSuccess,
    recordSignal,
    shouldRetry,
    resume,
    getStatus,
    listStatuses,
    reset,
  };
}

function defaultSleep(ms, signal) {
  const amount = Math.max(0, Number(ms) || 0);
  if (amount === 0) return Promise.resolve();
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      if (signal && onAbort) signal.removeEventListener("abort", onAbort);
      resolve();
    }, amount);
    const onAbort = () => {
      clearTimeout(timer);
      reject(abortError());
    };
    if (signal?.aborted) {
      onAbort();
      return;
    }
    if (signal) signal.addEventListener("abort", onAbort, { once: true });
  });
}

let sharedPacer = null;
export function getOriginPacer() {
  sharedPacer ||= createOriginPacer();
  return sharedPacer;
}
