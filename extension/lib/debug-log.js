import { nativeSend, NATIVE_HOST_NAME } from "./native-host.js";

// Bounded diagnostic log. Memory + chrome.storage.session so export survives
// sidepanel reloads in the same Chrome session. No credentials or audio bodies.

export const DEBUG_BUILD = "agent-debug-v1";

export const DEBUG_LIMIT = 1200;
const EVICTION_BATCH = 100;
const STORAGE_KEY = "pl.debug.log";
const MEDIA_EVENT = /^(translation\.|audio\.|playback\.|tts\.|asr\.|transcript\.|interpret\.|semantic\.)/;
const CONTEXT_KEYS = ["surfaceMode", "windowId", "release", "source"];
const SINK_QUEUE_CAP = 200;
const INLINE_SECRET = /sk-[A-Za-z0-9_-]{12,}|hf_[A-Za-z0-9]{10,}|plk_[A-Za-z0-9_-]{8,}/g;
const AUTH_SCHEME_SECRET = /(\bauthorization\s*[:=]\s*)(?:basic|bearer|digest|token|apikey)\s+\S+/gi;
const COOKIE_HEADER_SECRET = /(\b(?:set-)?cookie\s*[:=]\s*)[^\r\n"'{}]+/gi;
const ASSIGNED_SECRET = /(["']?(?:x-api-key|api[\s._-]?key|authorization|cookie|password|passwd|secret|access[_-]?token|refresh[_-]?token|id[_-]?token|auth[_-]?token|token)["']?\s*[=:]\s*)(?:"[^"]*"|'[^']*'|[^\s"'`,;&]+)/gi;

const entries = [];
let sequence = 0;
let persistTimer = 0;
let hydrated = false;
let hydratePromise = null;
const session = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
const defaultContext = {};

let sinkFn = null;
let sinkOptions;
let sinkQueue = [];
let sinkTimer = null;
let backoffUntil = 0;
let lastSinkFlush = -Infinity;

export function debugId(prefix = "job") {
  return `${session}:${prefix}:${++sequence}`;
}

const SECRET_KEY = /api.?key|authorization|cookie|password|secret|token|headers|blob|buffer|base64/i;

function redactInline(text) {
  return String(text)
    .replace(AUTH_SCHEME_SECRET, "$1[redacted]")
    .replace(COOKIE_HEADER_SECRET, "$1[redacted]")
    .replace(/Bearer\s+\S+/gi, "Bearer [redacted]")
    .replace(INLINE_SECRET, "[redacted]")
    .replace(ASSIGNED_SECRET, "$1[redacted]");
}

function safe(value, key = "", depth = 0) {
  if (SECRET_KEY.test(key)) return "[redacted]";
  if (depth > 5) return "[depth limit]";
  if (typeof value === "string") {
    const cleaned = redactInline(value.replace(/(?:https?|wss?):\/\/[^\s"<>]+/gi, (raw) => {
      try {
        const url = new URL(raw);
        const video = /(^|\.)youtube\.com$/.test(url.hostname) ? url.searchParams.get("v") : null;
        return `${url.origin}${url.pathname}${video ? "?v=" + encodeURIComponent(video) : ""}`;
      } catch {
        return "[url]";
      }
    }));
    return cleaned.length > 4000 ? cleaned.slice(0, 4000) + "…[truncated]" : cleaned;
  }
  if (value == null || typeof value === "number" || typeof value === "boolean") return value;
  if (Array.isArray(value)) return value.slice(0, 30).map((v) => safe(v, "", depth + 1));
  if (value instanceof Error) {
    const out = { name: value.name };
    const code = value.code;
    if (typeof code === "string" && code) out.code = redactInline(code);
    else if (typeof code === "number" && Number.isFinite(code)) out.code = String(code);
    return out;
  }
  if (typeof value === "object") {
    if (typeof value.key === "string" && "value" in value && SECRET_KEY.test(value.key)) {
      const { value: _secret, ...rest } = value;
      return { ...safe(rest, key, depth), value: "[redacted]" };
    }
    return Object.fromEntries(Object.entries(value).slice(0, 40).map(([k, v]) => [k, safe(v, k, depth + 1)]));
  }
  return redactInline(String(value));
}

function category(event) {
  if (/^(agent|hitl|session|prompt|model)\./.test(event)) return "agent";
  if (MEDIA_EVENT.test(event)) return "media";
  return "app";
}

function evictionPriority(entry) {
  if (entry.level === "error" || entry.level === "warn" || entry.errorCode) return 2;
  if (entry.cat === "media" || MEDIA_EVENT.test(entry.event)) return 0;
  return 1;
}

function evict() {
  let excess = entries.length - DEBUG_LIMIT;
  if (excess <= 0) return;

  const discard = [0, 0, 0];
  for (const entry of entries) discard[evictionPriority(entry)]++;
  for (let priority = 0; priority < discard.length; priority++) {
    discard[priority] = Math.min(discard[priority], excess);
    excess -= discard[priority];
  }

  // Compact in chronological order, dropping the oldest entries of each tier.
  let retained = 0;
  for (const entry of entries) {
    const priority = evictionPriority(entry);
    if (discard[priority] > 0) {
      discard[priority]--;
      continue;
    }
    entries[retained++] = entry;
  }
  entries.length = retained;
}

function withContext(detail) {
  if (!detail || typeof detail !== "object" || Array.isArray(detail)) return detail;
  let next = null;
  for (const key of CONTEXT_KEYS) {
    if (Object.prototype.hasOwnProperty.call(detail, key) && detail[key] !== undefined) continue;
    const value = defaultContext[key];
    if (value == null) continue;
    if (!next) next = { ...detail };
    next[key] = value;
  }
  return next || detail;
}

export function setDebugLogContext(patch) {
  if (!patch || typeof patch !== "object") return;
  for (const key of CONTEXT_KEYS) {
    if (patch[key] !== undefined) defaultContext[key] = patch[key];
  }
}

function snapshot() {
  evict();
  const counts = {};
  for (const e of entries) counts[e.event] = (counts[e.event] || 0) + 1;
  return JSON.stringify({
    build: DEBUG_BUILD,
    session,
    exportedAt: new Date().toISOString(),
    limit: DEBUG_LIMIT,
    persisted: Boolean(typeof chrome !== "undefined" && chrome.storage?.session),
    counts,
    entries,
  }, null, 2);
}

function canStore() {
  return typeof chrome !== "undefined" && Boolean(chrome.storage?.session?.get);
}

export async function hydrateDebugLog() {
  if (hydrated) return;
  if (hydratePromise) return hydratePromise;
  if (!canStore()) {
    hydrated = true;
    return;
  }
  hydratePromise = (async () => {
    try {
      const data = await chrome.storage.session.get(STORAGE_KEY);
      const stored = data?.[STORAGE_KEY];
      const incoming = Array.isArray(stored?.entries) ? stored.entries : [];
      if (!incoming.length) return;
      const seen = new Set(entries.map((e) => `${e.time}|${e.event}|${e.seq ?? ""}`));
      for (const e of incoming) {
        if (!e || typeof e !== "object") continue;
        const k = `${e.time}|${e.event}|${e.seq ?? ""}`;
        if (seen.has(k)) continue;
        seen.add(k);
        entries.push(e);
      }
      entries.sort((a, b) => String(a.time).localeCompare(String(b.time)) || (Number(a.seq) || 0) - (Number(b.seq) || 0));
      evict();
    } catch {
      /* diagnostics must never throw */
    } finally {
      hydrated = true;
    }
  })();
  return hydratePromise;
}

async function persistNow() {
  if (!canStore()) return;
  try {
    evict();
    await chrome.storage.session.set({
      [STORAGE_KEY]: {
        build: DEBUG_BUILD,
        session,
        updatedAt: new Date().toISOString(),
        entries: entries.slice(),
      },
    });
  } catch {
    /* ignore quota / missing session store */
  }
}

function schedulePersist() {
  if (!canStore() || persistTimer) return;
  persistTimer = setTimeout(() => {
    persistTimer = 0;
    persistNow();
  }, 4000);
  persistTimer.unref?.();
}

function clearSinkTimer() {
  if (!sinkTimer) return;
  clearTimeout(sinkTimer);
  sinkTimer = null;
}

function capSinkQueue() {
  if (sinkQueue.length > SINK_QUEUE_CAP) sinkQueue.splice(0, sinkQueue.length - SINK_QUEUE_CAP);
}

function armSinkTimer(delayMs) {
  if (!sinkFn || sinkTimer) return;
  const timer = setTimeout(() => {
    if (sinkTimer === timer) sinkTimer = null;
    flushDebugLog();
  }, Math.max(0, delayMs));
  timer.unref?.();
  sinkTimer = timer;
}

function scheduleBackoffFlush() {
  if (!sinkFn || !sinkQueue.length || sinkTimer) return;
  armSinkTimer(Math.max(0, backoffUntil - Date.now()));
}

function failSink(sink, batch) {
  if (sinkFn !== sink) return;
  backoffUntil = Date.now() + sinkOptions.backoffMs;
  if (Array.isArray(batch) && batch.length) sinkQueue = batch.concat(sinkQueue);
  capSinkQueue();
  clearSinkTimer();
  scheduleBackoffFlush();
}

function settleSink(sink, result, batch) {
  if (result && typeof result.then === "function") {
    void (async () => {
      try {
        const res = await result;
        if (res && typeof res === "object" && res.ok === false) failSink(sink, batch);
      } catch {
        failSink(sink, batch);
      }
    })();
    return;
  }
  if (result && typeof result === "object" && result.ok === false) failSink(sink, batch);
}

export function setDebugLogSink(fn, options = {}) {
  clearSinkTimer();
  backoffUntil = 0;
  lastSinkFlush = -Infinity;
  sinkQueue = [];
  if (typeof fn !== "function") {
    sinkFn = null;
    return;
  }
  const opts = options && typeof options === "object" ? options : {};
  const flushMs = Number(opts.flushMs);
  const batchSize = Number(opts.batchSize);
  const backoffMs = Number(opts.backoffMs);
  const errorFlushCooldownMs = Number(opts.errorFlushCooldownMs);
  sinkOptions = {
    flushMs: Number.isFinite(flushMs) && flushMs >= 0 ? flushMs : 15000,
    batchSize: Number.isFinite(batchSize) && batchSize > 0 ? Math.floor(batchSize) : 40,
    backoffMs: Number.isFinite(backoffMs) && backoffMs >= 0 ? backoffMs : 60000,
    errorFlushCooldownMs: Number.isFinite(errorFlushCooldownMs) && errorFlushCooldownMs >= 0 ? errorFlushCooldownMs : 0,
    includeMetrics: opts.includeMetrics !== false,
  };
  sinkFn = fn;
}

export function flushDebugLog() {
  try {
    if (!sinkFn) return;
    clearSinkTimer();
    const now = Date.now();
    if (now < backoffUntil) {
      capSinkQueue();
      scheduleBackoffFlush();
      return;
    }
    if (!sinkQueue.length) return;
    const batch = sinkQueue.splice(0, sinkQueue.length);
    const sink = sinkFn;
    lastSinkFlush = now;
    let result;
    try {
      result = sink(batch);
    } catch {
      failSink(sink, batch);
      return;
    }
    settleSink(sink, result, batch);
  } catch {
    /* diagnostics must never throw */
  }
}

function enqueueSink(entry) {
  if (!sinkFn) return;
  if (!sinkOptions.includeMetrics && entry.event === "interpret.metric" && entry.level !== "warn" && entry.level !== "error") return;
  sinkQueue.push(entry);
  capSinkQueue();
  const now = Date.now();
  if (now < backoffUntil) {
    scheduleBackoffFlush();
    return;
  }
  // An error burst can also fill a batch, so both immediate paths share the cooldown.
  const batchReady = sinkQueue.length >= sinkOptions.batchSize || entry.level === "error";
  if (batchReady && now - lastSinkFlush >= sinkOptions.errorFlushCooldownMs) {
    flushDebugLog();
    return;
  }
  armSinkTimer(sinkOptions.flushMs);
}

export function installNativeDebugLogSink({
  source = "pagelens",
  chromeApi = globalThis.chrome,
  hostName = NATIVE_HOST_NAME,
  errorFlushCooldownMs = 5000,
  includeMetrics = false,
  ...options
} = {}) {
  if (!chromeApi?.runtime) return () => {};
  let disposed = false;
  async function sink(batch) {
    if (disposed) return { ok: false };
    const runtime = chromeApi?.runtime;
    const send = runtime?.sendNativeMessage;
    const useSharedTransport = chromeApi === globalThis.chrome && hostName === NATIVE_HOST_NAME &&
      typeof runtime?.connectNative === "function";
    if (!useSharedTransport && typeof send !== "function") return { ok: false };
    const contains = chromeApi?.permissions?.contains;
    // Already-granted check only. Never call permissions.request (it prompts).
    if (typeof contains === "function") {
      let granted = false;
      try {
        granted = await contains.call(chromeApi.permissions, { permissions: ["nativeMessaging"] });
      } catch {
        return { ok: false };
      }
      if (granted !== true) return { ok: false };
    }
    try {
      const message = { op: "events.append", source, entries: batch };
      const res = useSharedTransport
        ? await nativeSend(message, { interactive: false, timeoutMs: 15000 })
        : await send.call(runtime, hostName, message);
      if (res && typeof res === "object" && res.ok === false) return { ok: false };
      return res && typeof res === "object" ? res : { ok: true };
    } catch {
      return { ok: false };
    }
  }
  setDebugLogSink(sink, { ...options, errorFlushCooldownMs, includeMetrics: includeMetrics === true });
  return () => {
    disposed = true;
    if (sinkFn === sink) setDebugLogSink(null);
  };
}

export function debugLog(event, detail = {}) {
  try {
    const entry = {
      time: new Date().toISOString(),
      event: String(event || "unknown"),
      cat: category(event),
      seq: ++sequence,
      ...safe(withContext(detail)),
    };
    entries.push(entry);
    if (entries.length >= DEBUG_LIMIT + EVICTION_BATCH) evict();
    console.info("[PageLens debug]", JSON.stringify(entry));
    enqueueSink(entry);
    hydrateDebugLog();
    schedulePersist();
  } catch { /* Diagnostics must never stop the app. */ }
}

export function exportDebugLog() {
  return snapshot();
}

export async function exportDebugLogFresh() {
  await hydrateDebugLog();
  if (persistTimer) {
    clearTimeout(persistTimer);
    persistTimer = 0;
  }
  await persistNow();
  return snapshot();
}
