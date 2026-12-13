/**
 * Fail-safe local JSONL sink for PageLens Native Host diagnostics.
 *
 * Daily files are named events-YYYY-MM-DD.jsonl. The date is UTC from
 * Date#toISOString().slice(0, 10), not the host's local timezone.
 * Secrets are redacted before any byte hits disk. Filesystem errors return
 * { ok: false } and never throw, so a full disk cannot break the host.
 * This module must not write to stdout (no console.log).
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export const DEFAULT_RETENTION_DAYS = 7;
export const MAX_BATCH_ENTRIES = 200;
export const MAX_LINE_BYTES = 8192;
export const MAX_DAILY_FILE_BYTES = 50 * 1024 * 1024;

const MAX_STRING_CHARS = 4000;
const MAX_OBJECT_KEYS = 40;
const MAX_ARRAY_ITEMS = 30;
const MAX_DEPTH = 5;
const DAY_MS = 86_400_000;
const prunedDirectoryDays = new Set();

const SECRET_KEY = /api.?key|authorization|cookie|password|secret|token|headers|blob|buffer|base64/i;
const AUTH_SCHEME_SECRET = /(\bauthorization\s*[:=]\s*)(?:basic|bearer|digest|token|apikey)\s+\S+/gi;
const COOKIE_HEADER_SECRET = /(\b(?:set-)?cookie\s*[:=]\s*)[^\r\n"'{}]+/gi;
const ASSIGNED_SECRET = /(["']?(?:x-api-key|api[\s._-]?key|authorization|cookie|password|passwd|secret|access[_-]?token|refresh[_-]?token|id[_-]?token|auth[_-]?token|token)["']?\s*[=:]\s*)(?:"[^"]*"|'[^']*'|[^\s"'`,;&]+)/gi;
const EVENT_FILE_RE = /^events-(\d{4}-\d{2}-\d{2})\.jsonl$/;
const YOUTUBE_HOST_RE = /(^|\.)youtube\.com$/i;

const IDENTITY_KEYS = [
  "receivedAt",
  "source",
  "time",
  "event",
  "cat",
  "seq",
  "level",
  "errorCode",
  "component",
  "surfaceMode",
  "windowId",
  "traceId",
  "sessionId",
  "durationMs",
];

function isPlainObject(value) {
  if (value == null || typeof value !== "object" || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function utcDay(now) {
  const ms = Number.isFinite(now) ? now : Date.now();
  const date = new Date(ms);
  if (Number.isNaN(date.getTime())) return new Date().toISOString().slice(0, 10);
  return date.toISOString().slice(0, 10);
}

function validUtcDay(iso) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(iso)) return false;
  const ms = Date.parse(`${iso}T00:00:00.000Z`);
  return Number.isFinite(ms) && new Date(ms).toISOString().slice(0, 10) === iso;
}

function capString(text) {
  if (text.length <= MAX_STRING_CHARS) return text;
  return `${text.slice(0, MAX_STRING_CHARS)}…[truncated]`;
}

function stripUrl(raw) {
  try {
    const url = new URL(raw);
    const video = YOUTUBE_HOST_RE.test(url.hostname) ? url.searchParams.get("v") : null;
    const base = `${url.origin}${url.pathname}`;
    if (!video) return base;
    return `${base}?v=${encodeURIComponent(video)}`;
  } catch {
    return "[url]";
  }
}

/** Bearer, sk-, hf_, and plk_ tokens, then URL userinfo/query/hash. YouTube ?v= stays. */
export function redactString(text) {
  let out = String(text);
  out = out.replace(AUTH_SCHEME_SECRET, "$1[redacted]");
  out = out.replace(COOKIE_HEADER_SECRET, "$1[redacted]");
  out = out.replace(/Bearer\s+\S+/gi, "Bearer [redacted]");
  out = out.replace(/\bsk-[A-Za-z0-9_-]{4,}/g, "sk-[redacted]");
  out = out.replace(/\bhf_[A-Za-z0-9_-]{4,}/g, "hf_[redacted]");
  out = out.replace(/\bplk_[A-Za-z0-9_-]{4,}/g, "plk_[redacted]");
  out = out.replace(ASSIGNED_SECRET, "$1[redacted]");
  out = out.replace(/(?:https?|wss?):\/\/[^\s"'<>]+/gi, (raw) => stripUrl(raw));
  return out;
}

function sanitizeSource(source) {
  if (typeof source !== "string") return "pagelens";
  const redacted = redactString(source);
  if (redacted !== source || SECRET_KEY.test(source)) return "pagelens";
  const cleaned = source.trim().replace(/[^\w.:-]/g, "").slice(0, 64);
  return cleaned || "pagelens";
}

function sanitizeValue(value, key, depth, seen) {
  if (typeof key === "string" && key && SECRET_KEY.test(key)) return "[redacted]";
  if (depth > MAX_DEPTH) return "[depth limit]";
  if (typeof value === "string") return capString(redactString(value));
  if (value == null || typeof value === "boolean") return value;
  if (typeof value === "number") return Number.isFinite(value) ? value : null;
  if (typeof value === "bigint") return capString(value.toString());
  if (value instanceof Error) return { name: String(value.name || "Error").slice(0, 120) };
  if (value instanceof Date) return Number.isFinite(value.getTime()) ? value.toISOString() : null;
  if (typeof ArrayBuffer !== "undefined" && (ArrayBuffer.isView(value) || value instanceof ArrayBuffer)) {
    return "[redacted]";
  }
  if (Array.isArray(value)) {
    if (seen.has(value)) return "[circular]";
    seen.add(value);
    return value.slice(0, MAX_ARRAY_ITEMS).map((item) => sanitizeValue(item, "", depth + 1, seen));
  }
  if (typeof value !== "object") return capString(redactString(String(value)));
  if (!isPlainObject(value)) return "[redacted]";
  if (seen.has(value)) return "[circular]";
  seen.add(value);

  if (typeof value.key === "string" && Object.prototype.hasOwnProperty.call(value, "value") && SECRET_KEY.test(value.key)) {
    const rest = {};
    for (const [childKey, childValue] of Object.entries(value)) {
      if (childKey === "value") continue;
      rest[childKey] = childValue;
    }
    const safeRest = sanitizeValue(rest, "", depth, seen);
    if (isPlainObject(safeRest)) return { ...safeRest, value: "[redacted]" };
    return { value: "[redacted]" };
  }

  const out = {};
  let count = 0;
  for (const [childKey, childValue] of Object.entries(value)) {
    if (count >= MAX_OBJECT_KEYS) break;
    if (childKey === "__proto__" || childKey === "constructor" || childKey === "prototype") continue;
    out[childKey] = sanitizeValue(childValue, childKey, depth + 1, seen);
    count += 1;
  }
  return out;
}

function encodeLine(entry) {
  const budget = MAX_LINE_BYTES - 1;
  let current = entry;
  let json = JSON.stringify(current);
  if (Buffer.byteLength(json) <= budget) return json;

  for (const key of ["context", "detail", "details", "extra", "payload", "data", "args", "stack"]) {
    if (current[key] == null) continue;
    current = { ...current, [key]: "[truncated]" };
    json = JSON.stringify(current);
    if (Buffer.byteLength(json) <= budget) return json;
  }

  if (typeof current.message === "string") {
    let lo = 0;
    let hi = current.message.length;
    let best = 0;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      const message = mid > 0 ? `${current.message.slice(0, mid)}…[truncated]` : "[truncated]";
      const trial = JSON.stringify({ ...current, message });
      if (Buffer.byteLength(trial) <= budget) {
        best = mid;
        lo = mid + 1;
      } else {
        hi = mid - 1;
      }
    }
    const message = best > 0 ? `${current.message.slice(0, best)}…[truncated]` : "[truncated]";
    current = { ...current, message };
    json = JSON.stringify(current);
    if (Buffer.byteLength(json) <= budget) return json;
  }

  const keep = {};
  for (const key of IDENTITY_KEYS) {
    if (current[key] == null) continue;
    const value = current[key];
    keep[key] = typeof value === "string" ? value.slice(0, 80) : value;
  }
  keep.message = "[truncated]";
  json = JSON.stringify(keep);
  if (Buffer.byteLength(json) <= budget) return json;
  return JSON.stringify({
    receivedAt: typeof entry.receivedAt === "string" ? entry.receivedAt : new Date().toISOString(),
    source: "pagelens",
    event: "truncated",
  });
}

export function resolveEventsDir(overrideDir) {
  return overrideDir || process.env.PAGELENS_EVENTS_DIR || path.join(os.homedir(), ".pagelens", "events");
}

/**
 * @param {unknown} raw
 * @param {{ source?: unknown, now?: number }} [opts]
 * @returns {Record<string, unknown> | null} null when raw is not a plain object
 */
export function sanitizeEventEntry(raw, { source, now } = {}) {
  if (!isPlainObject(raw)) return null;
  const clock = Number.isFinite(now) ? now : Date.now();
  const receivedAt = new Date(clock).toISOString();
  const safeSource = sanitizeSource(source);
  const body = sanitizeValue(raw, "", 0, new WeakSet());
  if (!isPlainObject(body)) return { receivedAt, source: safeSource };
  return { ...body, receivedAt, source: safeSource };
}

/**
 * Delete events-YYYY-MM-DD.jsonl files whose UTC day is older than retentionDays.
 * Unrelated names (notes.txt, invalid dates, other suffixes) are left in place.
 */
export function pruneOldEventFiles(dir, { retentionDays = DEFAULT_RETENTION_DAYS, now = Date.now() } = {}) {
  const deleted = [];
  if (typeof dir !== "string" || !dir) return { ok: true, deleted };
  let names;
  try {
    names = fs.readdirSync(dir);
  } catch (err) {
    if (err && err.code === "ENOENT") return { ok: true, deleted };
    return { ok: false, deleted, error: "prune failed" };
  }
  const keepDays = Number.isFinite(retentionDays) ? Math.max(0, Math.floor(retentionDays)) : DEFAULT_RETENTION_DAYS;
  const today = utcDay(now);
  if (!validUtcDay(today)) return { ok: true, deleted };
  const todayMs = Date.parse(`${today}T00:00:00.000Z`);
  for (const name of names) {
    const match = EVENT_FILE_RE.exec(name);
    if (!match || !validUtcDay(match[1])) continue;
    const ageDays = Math.floor((todayMs - Date.parse(`${match[1]}T00:00:00.000Z`)) / DAY_MS);
    if (ageDays <= keepDays) continue;
    const full = path.join(dir, name);
    try {
      const st = fs.lstatSync(full);
      if (!st.isFile()) continue;
      fs.unlinkSync(full);
      deleted.push(name);
    } catch {
      /* leave the file; diagnostics must not take down the host */
    }
  }
  return { ok: true, deleted };
}

function fileSizeIfExists(file) {
  try {
    const st = fs.lstatSync(file);
    if (!st.isFile()) return { ok: false, error: "event log path is not a file" };
    return { ok: true, size: st.size };
  } catch (err) {
    if (err && err.code === "ENOENT") return { ok: true, size: 0 };
    throw err;
  }
}

function writeBatch(req, options) {
  if (!Array.isArray(req?.entries)) {
    return { ok: false, error: "entries must be an array" };
  }
  if (req.entries.length === 0) return { ok: true, written: 0 };

  const now = Number.isFinite(options.now) ? options.now : Date.now();
  const batchSource = options.source ?? req.source;
  const capped = req.entries.slice(0, MAX_BATCH_ENTRIES);
  let dropped = req.entries.length - capped.length;
  const lines = [];
  for (const item of capped) {
    if (!isPlainObject(item)) {
      dropped += 1;
      continue;
    }
    const clean = sanitizeEventEntry(item, { source: batchSource ?? item.source, now });
    if (!clean) {
      dropped += 1;
      continue;
    }
    lines.push(encodeLine(clean));
  }

  const dir = resolveEventsDir(options.dir);
  const day = utcDay(now);
  const file = path.join(dir, `events-${day}.jsonl`);
  if (lines.length === 0) return { ok: true, written: 0, dropped, file };

  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const maxDaily = Number.isFinite(options.maxDailyBytes) && options.maxDailyBytes >= 0
    ? options.maxDailyBytes
    : MAX_DAILY_FILE_BYTES;
  const sized = fileSizeIfExists(file);
  if (!sized.ok) return sized;

  const runPrune = () => {
    if (options.prune === false) return;
    const key = `${day}:${path.resolve(dir)}`;
    if (prunedDirectoryDays.has(key)) return;
    prunedDirectoryDays.add(key);
    pruneOldEventFiles(dir, {
      retentionDays: options.retentionDays,
      now,
    });
  };

  if (sized.size + Buffer.byteLength(lines[0]) + 1 > maxDaily) {
    dropped += lines.length;
    runPrune();
    return { ok: true, written: 0, dropped, reason: "daily_cap_reached", file };
  }

  const flags = fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_APPEND | (fs.constants.O_NOFOLLOW || 0);
  const fd = fs.openSync(file, flags, 0o600);
  let accepted;
  try {
    const st = fs.fstatSync(fd);
    if (!st.isFile()) return { ok: false, error: "event log path is not a file" };
    let budget = maxDaily - st.size;
    accepted = [];
    for (let idx = 0; idx < lines.length; idx += 1) {
      const line = lines[idx];
      const bytes = Buffer.byteLength(line) + 1;
      if (bytes > budget) {
        dropped += lines.length - idx;
        break;
      }
      accepted.push(line);
      budget -= bytes;
    }
    if (!accepted.length) {
      runPrune();
      return { ok: true, written: 0, dropped, reason: "daily_cap_reached", file };
    }
    fs.writeSync(fd, `${accepted.join("\n")}\n`, null, "utf8");
  } finally {
    fs.closeSync(fd);
  }
  runPrune();
  const result = { ok: true, written: accepted.length, dropped, file };
  if (accepted.length < lines.length) result.reason = "daily_cap_reached";
  return result;
}

export function appendEventBatch(req, options = {}) {
  try {
    const opts = options && typeof options === "object" ? options : {};
    return writeBatch(req, opts);
  } catch {
    return { ok: false, error: "events.append failed" };
  }
}
