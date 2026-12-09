#!/usr/bin/env node
/**
 * Phase 1 observability triage.
 * Classifies PageLens events into code / infra / auth / telemetry_gap.
 * Infra, auth, and telemetry gaps never become an hflow code-fix spec.
 * Pure Node built-ins. Secrets are stripped and never printed.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const SECRET_KEY = /api.?key|authorization|cookie|password|secret|token|headers|blob|buffer|base64/i;
const AUTH_SCHEME_SECRET = /(\bauthorization\s*[:=]\s*)(?:basic|bearer|digest|token|apikey)\s+\S+/gi;
const COOKIE_HEADER_SECRET = /(\b(?:set-)?cookie\s*[:=]\s*)[^\r\n"'{}]+/gi;
const ASSIGNED_SECRET = /(["']?(?:x-api-key|api[\s._-]?key|authorization|cookie|password|passwd|secret|access[_-]?token|refresh[_-]?token|id[_-]?token|auth[_-]?token|token)["']?\s*[=:]\s*)(?:"[^"]*"|'[^']*'|[^\s"'`,;&]+)/gi;
const MIN_ASR_WINDOW_SECONDS = 0.35;
const EVENT_FILE_RE = /^events-.*\.jsonl$/i;
const VOICE_CONTRACT = "node extension/tools/test_voice_contract.mjs";
const VOICE_CONTRACT_PATH = "extension/tools/test_voice_contract.mjs";
const MAX_FILE_BYTES = 20 * 1024 * 1024;
const SAMPLE_LIMIT = 5;

const TTS_CODE_PATHS = ["extension/lib/tts.js", "extension/lib/planned-interpret.js"];
const WIN_CODE_PATHS = [
  "extension/sidepanel/session.js",
  "extension/lib/panel-sender.js",
  "extension/sidepanel/app.js",
];
const MEDIA_CODE_PATHS = ["tools/audio_analysis.py", "tools/media_helper.py"];
const TOOL_CODE_PATHS = [
  "extension/lib/agent/loop.js",
  "extension/lib/agent/chrome-loop-tools.js",
];

const NET_CODES = new Set([
  "ECONNREFUSED",
  "ENOTFOUND",
  "ETIMEDOUT",
  "ECONNRESET",
  "EAI_AGAIN",
  "ENETUNREACH",
  "EHOSTUNREACH",
  "UND_ERR_CONNECT_TIMEOUT",
  "ABORT_ERR",
  "INTERPRET_TIMEOUT",
  "TTS_TIMEOUT",
  "ASR_TIMEOUT",
  "TimeoutError",
]);

const YTDLP_RE = /yt-dlp|yt_dlp|sign in|log\s*in|not a bot|bot check|人机|登录|cookies-from-browser/i;
const TLS_RE = /\btls\b|\bssl\b|certificate|cert_verify|CERT_/i;
const TIMEOUT_RE = /\btimeout\b|timed out|超时/i;
const NETWORK_RE = /\b(econnrefused|enotfound|etimedout|econnreset|eai_again|enetunreach|fetch failed|socket hang up|network error|network down)\b/i;
const QUOTA_RE = /quotaexceeded|quota exceeded|storage quota|exceeded the quota/i;
const CRASH_RE = /traceback|exception|zerodivision|typeerror|valueerror|runtimeerror|crash|assertion/i;

export function defaultEventsDir() {
  return process.env.PAGELENS_EVENTS_DIR || path.join(os.homedir(), ".pagelens", "events");
}

export function defaultHelperLogPath() {
  return path.join(os.tmpdir(), "pagelens-media-helper.log");
}

function repoRoot() {
  return path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
}

function isPlainObject(value) {
  if (value == null || typeof value !== "object" || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

export function redact(value, key = "", depth = 0) {
  if (typeof key === "string" && key && SECRET_KEY.test(key)) return "[redacted]";
  if (depth > 6) return "[depth limit]";
  if (typeof value === "string") {
    return value
      .replace(AUTH_SCHEME_SECRET, "$1[redacted]")
      .replace(COOKIE_HEADER_SECRET, "$1[redacted]")
      .replace(/Bearer\s+\S+/gi, "Bearer [redacted]")
      .replace(/\bsk-[A-Za-z0-9_-]{4,}/g, "sk-[redacted]")
      .replace(/\bhf_[A-Za-z0-9_-]{4,}/g, "hf_[redacted]")
      .replace(/\bplk_[A-Za-z0-9_-]{4,}/g, "plk_[redacted]")
      .replace(ASSIGNED_SECRET, "$1[redacted]")
      .replace(/(?:https?|wss?):\/\/[^\s"'<>]+/gi, (raw) => {
        try {
          const url = new URL(raw);
          const video = /(^|\.)youtube\.com$/i.test(url.hostname) ? url.searchParams.get("v") : null;
          return `${url.origin}${url.pathname}${video ? `?v=${encodeURIComponent(video)}` : ""}`;
        } catch {
          return "[url]";
        }
      });
  }
  if (value == null || typeof value === "boolean") return value;
  if (typeof value === "number") return Number.isFinite(value) ? value : null;
  if (Array.isArray(value)) return value.slice(0, 30).map((item) => redact(item, "", depth + 1));
  if (!isPlainObject(value)) return undefined;
  const out = {};
  for (const [childKey, childValue] of Object.entries(value)) {
    if (childKey === "__proto__" || childKey === "constructor" || childKey === "prototype") continue;
    const next = redact(childValue, childKey, depth + 1);
    if (next !== undefined) out[childKey] = next;
  }
  return out;
}

function eventTimeMs(raw) {
  if (!isPlainObject(raw)) return null;
  for (const key of ["time", "receivedAt", "timestamp", "ts", "at"]) {
    const value = raw[key];
    if (typeof value === "number" && Number.isFinite(value)) return value < 1e12 ? value * 1000 : value;
    if (typeof value === "string" && value.trim()) {
      const parsed = Date.parse(value);
      if (Number.isFinite(parsed)) return parsed;
    }
  }
  return null;
}

function pickString(...values) {
  for (const value of values) {
    if (typeof value === "string" && value.trim()) return value;
  }
  return "";
}

function normalizeRecord(raw, source) {
  if (!isPlainObject(raw)) return null;
  const clean = redact(raw);
  if (!isPlainObject(clean)) return null;
  const nested = isPlainObject(clean.detail) ? clean.detail : {};
  const event = pickString(clean.event, clean.type, nested.event) || "unknown";
  const errorCode = pickString(clean.errorCode, clean.code, nested.errorCode, nested.code, clean.error?.code) || null;
  const message = pickString(clean.message, clean.reason, nested.message, nested.reason, typeof clean.detail === "string" ? clean.detail : "");
  const component = pickString(clean.component, nested.component) || (source === "media-helper" ? "media-helper" : event.split(".")[0] || "pagelens");
  const level = pickString(clean.level, nested.level) || (/error|fail|denied/i.test(`${event} ${errorCode || ""}`) ? "error" : "info");
  return {
    ...clean,
    ...nested,
    event,
    errorCode,
    message,
    component,
    level,
    time: eventTimeMs(clean),
    source,
    status: httpStatus({ ...clean, ...nested, errorCode, message }),
    ok: Object.prototype.hasOwnProperty.call(clean, "ok") ? clean.ok : nested.ok,
    name: clean.name || nested.name || null,
    tool: clean.tool || nested.tool || null,
    sameDocument: boolOrNull(clean.sameDocument ?? nested.sameDocument),
    hasTab: boolOrNull(clean.hasTab ?? nested.hasTab),
    boundWindowId: idOrNull(clean.boundWindowId ?? nested.boundWindowId),
    msgWindowId: idOrNull(clean.msgWindowId ?? nested.msgWindowId),
    fromWindowId: idOrNull(clean.fromWindowId ?? nested.fromWindowId),
    tabId: clean.tabId ?? nested.tabId ?? clean.tab ?? nested.tab ?? null,
  };
}

function boolOrNull(value) {
  if (value === true || value === false) return value;
  if (value === "true") return true;
  if (value === "false") return false;
  return null;
}

function idOrNull(value) {
  if (value == null || value === "") return null;
  return value;
}

function readTextCapped(file, maxBytes = MAX_FILE_BYTES) {
  const stat = fs.statSync(file);
  if (!stat.isFile()) return "";
  const cap = Number.isFinite(maxBytes) && maxBytes >= 0 ? maxBytes : MAX_FILE_BYTES;
  const fd = fs.openSync(file, "r");
  try {
    const size = Math.min(stat.size, cap);
    const start = Math.max(0, stat.size - size);
    const buf = Buffer.alloc(size);
    fs.readSync(fd, buf, 0, size, start);
    let offset = 0;
    if (start > 0) {
      const nl = buf.indexOf(0x0a);
      if (nl < 0) return "";
      offset = nl + 1;
    }
    return buf.subarray(offset).toString("utf8");
  } finally {
    fs.closeSync(fd);
  }
}

function parseJsonLines(text, source, sink) {
  for (const line of text.split(/\r?\n/)) {
    const trimmed = line.replace(/^\uFEFF/, "").trim();
    if (!trimmed || trimmed[0] !== "{" && trimmed[0] !== "[") continue;
    try {
      const parsed = JSON.parse(trimmed);
      const rows = Array.isArray(parsed) ? parsed : [parsed];
      for (const row of rows) {
        const event = normalizeRecord(row, source);
        if (event) sink.push(event);
      }
    } catch {
      /* malformed lines are skipped */
    }
  }
}

function loadEventFiles(eventsDir, sink, maxBytes) {
  if (!eventsDir) return;
  let stat;
  try {
    stat = fs.statSync(eventsDir);
  } catch (err) {
    if (err?.code === "ENOENT") return;
    throw err;
  }
  if (stat.isFile()) {
    parseJsonLines(readTextCapped(eventsDir, maxBytes), "events", sink);
    return;
  }
  if (!stat.isDirectory()) return;
  const names = fs.readdirSync(eventsDir).filter((name) => EVENT_FILE_RE.test(name)).sort();
  for (const name of names) {
    const full = path.join(eventsDir, name);
    try {
      if (!fs.statSync(full).isFile()) continue;
      parseJsonLines(readTextCapped(full, maxBytes), "events", sink);
    } catch {
      /* unreadable daily files are skipped */
    }
  }
}

function loadHelperLog(helperLogPath, sink, maxBytes) {
  if (!helperLogPath) return;
  let text = "";
  try {
    text = readTextCapped(helperLogPath, maxBytes);
  } catch (err) {
    if (err?.code === "ENOENT") return;
    throw err;
  }
  parseJsonLines(text, "media-helper", sink);
}

function debugDocumentHadSessions(doc) {
  if (Array.isArray(doc)) return doc.length > 0;
  if (!isPlainObject(doc)) return false;
  if (Array.isArray(doc.sessions) && doc.sessions.length > 0) return true;
  if (Array.isArray(doc.entries) && doc.entries.length > 0) return true;
  if (typeof doc.session === "string" && doc.session.trim()) return true;
  if (isPlainObject(doc.counts) && Object.keys(doc.counts).length > 0) return true;
  return false;
}

function loadDebugJson(debugJsonPath, sink, maxBytes) {
  const meta = { debugHadSessions: false, debugJsonPath: debugJsonPath || null };
  if (!debugJsonPath) return meta;
  let text = "";
  try {
    text = readTextCapped(debugJsonPath, maxBytes);
  } catch (err) {
    if (err?.code === "ENOENT") return meta;
    throw err;
  }
  let doc;
  try {
    doc = JSON.parse(text);
  } catch {
    return meta;
  }
  meta.debugHadSessions = debugDocumentHadSessions(doc);
  const entries = Array.isArray(doc) ? doc : Array.isArray(doc?.entries) ? doc.entries : [];
  for (const row of entries) {
    const event = normalizeRecord(row, "debug-log");
    if (event) sink.push(event);
  }
  if (isPlainObject(doc) && (doc.telemetryGap === true || doc.telemetry_gap === true)) {
    sink.push(normalizeRecord({
      event: "telemetry_gap",
      errorCode: "TELEMETRY_GAP",
      component: "debug-log",
      level: "warn",
      message: "debug export flagged a telemetry gap",
    }, "debug-log"));
  }
  return meta;
}

/**
 * @param {{ eventsDir?: string, helperLogPath?: string, debugJsonPath?: string, sinceMs?: number, now?: number }} [opts]
 * sinceMs 0 keeps every event. Omitted sinceMs also keeps every event.
 * The CLI passes the last 60 minutes unless --since-minutes 0.
 */
export function loadEvents({
  eventsDir = defaultEventsDir(),
  helperLogPath = defaultHelperLogPath(),
  debugJsonPath = null,
  sinceMs = 0,
  now = Date.now(),
  maxFileBytes = MAX_FILE_BYTES,
} = {}) {
  const events = [];
  loadEventFiles(eventsDir, events, maxFileBytes);
  loadHelperLog(helperLogPath, events, maxFileBytes);
  const meta = loadDebugJson(debugJsonPath, events, maxFileBytes);
  const windowMs = Number(sinceMs);
  const filtered = !Number.isFinite(windowMs) || windowMs <= 0
    ? events
    : events.filter((event) => {
      if (event.time != null) return event.time >= now - windowMs;
      return event.event === "telemetry_gap" && event.source === "debug-log";
    });
  filtered.meta = meta;
  if (filtered.length === 0 && meta.debugHadSessions) filtered.meta.silentDebugSession = true;
  return filtered;
}

function safeHttpUrl(raw) {
  if (typeof raw !== "string" || !raw.trim()) return null;
  let url;
  try {
    url = new URL(raw.trim());
  } catch {
    return null;
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") return null;
  url.username = "";
  url.password = "";
  url.search = "";
  url.hash = "";
  return url;
}

function asrHealthUrl(base) {
  const url = safeHttpUrl(base);
  if (!url) return null;
  let pathname = url.pathname.replace(/\/+$/, "");
  pathname = pathname.replace(/\/v1\/transcribe$/i, "").replace(/\/health$/i, "").replace(/\/v1$/i, "");
  url.pathname = `${pathname}/health`.replace(/\/{2,}/g, "/");
  return url.toString();
}

function ttsInfoUrl(base) {
  const url = safeHttpUrl(base);
  if (!url) return null;
  const pathname = url.pathname.replace(/\/+$/, "").replace(/\/gradio_api$/i, "");
  url.pathname = `${pathname}/gradio_api/info`.replace(/\/{2,}/g, "/");
  return url.toString();
}

function mediaHealthUrl(base) {
  const url = safeHttpUrl(base);
  if (!url) return null;
  if (!/\/health$/i.test(url.pathname)) {
    url.pathname = `${url.pathname.replace(/\/+$/, "")}/health`.replace(/\/{2,}/g, "/");
  }
  return url.toString();
}

function readEndpointSettings(settingsPath) {
  const file = settingsPath || path.join(repoRoot(), "extension", "local-settings.json");
  if (!fs.existsSync(file)) return { asrBase: "", ttsBase: "" };
  try {
    const raw = JSON.parse(fs.readFileSync(file, "utf8"));
    return {
      asrBase: typeof raw?.asr?.baseUrl === "string" ? raw.asr.baseUrl : "",
      ttsBase: typeof raw?.tts?.baseUrl === "string" ? raw.tts.baseUrl : "",
    };
  } catch {
    return { asrBase: "", ttsBase: "" };
  }
}

async function probeGet(url, fetchImpl, timeoutMs) {
  if (!url) return { ok: false, status: null, error: "bad_url" };
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetchImpl(url, { method: "GET", signal: controller.signal, redirect: "manual" });
    const status = Number(response?.status);
    const finite = Number.isFinite(status) ? status : null;
    return {
      ok: finite != null && finite >= 200 && finite < 300,
      status: finite,
      error: finite != null && finite >= 200 && finite < 300 ? null : "http_status",
    };
  } catch (err) {
    return { ok: false, status: null, error: err?.name === "AbortError" ? "timeout" : "request_failed" };
  } finally {
    clearTimeout(timer);
  }
}

export async function probeEndpoints({
  settingsPath,
  mediaHelperUrl = "http://127.0.0.1:18789",
  timeoutMs = 4000,
  fetchImpl = fetch,
} = {}) {
  const settings = readEndpointSettings(settingsPath);
  const asrUrl = asrHealthUrl(settings.asrBase);
  const ttsUrl = ttsInfoUrl(settings.ttsBase);
  const mediaUrl = mediaHealthUrl(mediaHelperUrl);
  const [mediaHelper, asrProbe, ttsProbe] = await Promise.all([
    probeGet(mediaUrl, fetchImpl, timeoutMs),
    asrUrl ? probeGet(asrUrl, fetchImpl, timeoutMs) : Promise.resolve({ ok: null, status: null, error: null }),
    ttsUrl ? probeGet(ttsUrl, fetchImpl, timeoutMs) : Promise.resolve({ ok: null, status: null, error: null }),
  ]);
  return {
    mediaHelper,
    asr: { configured: Boolean(asrUrl), ...asrProbe },
    tts: { configured: Boolean(ttsUrl), ...ttsProbe },
  };
}

function textOf(event) {
  return [
    event?.errorCode,
    event?.message,
    event?.reason,
    event?.tool,
    event?.preview,
    typeof event?.error === "string" ? event.error : event?.error?.message,
    event?.detail && typeof event.detail === "string" ? event.detail : "",
  ].filter((part) => part != null && part !== false).join(" ");
}

function httpStatus(event) {
  for (const value of [event?.status, event?.httpStatus, event?.error?.status, event?.error?.statusCode]) {
    const num = Number(value);
    if (Number.isFinite(num) && num >= 100 && num < 600) return num;
  }
  const match = textOf(event).match(/\b(401|403|500|502|503|504)\b/);
  return match ? Number(match[1]) : null;
}

function isNetworkOr5xx(event) {
  const status = httpStatus(event);
  if (status != null && (status >= 500 || status === 429)) return true;
  if (event?.transient === true) return true;
  const code = String(event?.errorCode || event?.code || event?.error?.code || event?.error?.name || "");
  if (NET_CODES.has(code)) return true;
  const text = textOf(event);
  return NETWORK_RE.test(text) || TIMEOUT_RE.test(text);
}

function isAuthStatus(event) {
  const status = httpStatus(event);
  if (status === 401 || status === 403) return true;
  return /\b(401|403)\b|unauthorized|forbidden/i.test(textOf(event));
}

function sampleEvent(event) {
  return redact({
    event: event.event,
    component: event.component,
    level: event.level,
    errorCode: event.errorCode,
    message: typeof event.message === "string" ? event.message.slice(0, 300) : "",
    time: event.time,
    status: event.status ?? null,
    sameDocument: event.sameDocument,
    hasTab: event.hasTab,
    boundWindowId: event.boundWindowId,
    msgWindowId: event.msgWindowId,
    fromWindowId: event.fromWindowId,
    ok: event.ok ?? null,
    name: event.name,
    tool: event.tool,
  });
}

function makeIncident({
  fingerprint,
  klass,
  severity,
  component,
  errorCode,
  title,
  events,
  allowedPaths,
  recommendedAction,
  release,
  verify,
}) {
  const rows = events.filter(Boolean);
  return {
    fingerprint,
    class: klass,
    severity,
    component,
    errorCode: errorCode || rows.find((event) => event.errorCode)?.errorCode || null,
    title,
    count: rows.length,
    sampleEvents: rows.slice(0, SAMPLE_LIMIT).map(sampleEvent),
    suggestedVerifyCommand: verify || (klass === "code" ? VOICE_CONTRACT : "node tools/obs/triage.mjs --probe --json"),
    allowedPaths: klass === "code" ? allowedPaths : [],
    recommendedAction,
    release: release || "unknown",
  };
}

const ACTION = {
  infra: "notify only; do not patch code",
  auth: "expected security denial; do not patch",
  telemetry_gap: "telemetry gap; do not edit business logic",
  code: "emit hflow spec; red-test-first; manual closeout",
};

function classifyTts(events, probes, release) {
  const rows = events.filter((event) => {
    const code = event.errorCode;
    return event.event === "tts.failed" || event.event === "tts.error"
      || code === "TTS_UNREACHABLE" || code === "TTS_TIMEOUT" || code === "TTS_BAD_AUDIO" || code === "TTS_FAILED";
  });
  if (!rows.length) return [];
  const probeDown = probes?.tts?.ok === false;
  const auth = [];
  const infra = [];
  const badAudio = [];
  const failed = [];
  for (const event of rows) {
    if (isAuthStatus(event)) auth.push(event);
    else if (event.errorCode === "TTS_UNREACHABLE" || event.errorCode === "TTS_TIMEOUT" || probeDown || isNetworkOr5xx(event)) infra.push(event);
    else if (event.errorCode === "TTS_BAD_AUDIO") badAudio.push(event);
    else failed.push(event);
  }
  const out = [];
  if (auth.length) {
    out.push(makeIncident({
      fingerprint: "PL-TTS-AUTH-01",
      klass: "auth",
      severity: "medium",
      component: "tts",
      errorCode: "TTS_UNAUTHORIZED",
      title: "TTS rejected the request",
      events: auth,
      recommendedAction: ACTION.auth,
      release,
    }));
  }
  if (infra.length) {
    out.push(makeIncident({
      fingerprint: "PL-TTS-INFRA-01",
      klass: "infra",
      severity: "critical",
      component: "tts",
      errorCode: "TTS_UNREACHABLE",
      title: "TTS endpoint unreachable",
      events: infra,
      recommendedAction: ACTION.infra,
      release,
    }));
  }
  if (badAudio.length) {
    out.push(makeIncident({
      fingerprint: "PL-TTS-AUDIO-01",
      klass: "code",
      severity: "high",
      component: "tts",
      errorCode: "TTS_BAD_AUDIO",
      title: "TTS returned bad audio while the endpoint was healthy",
      events: badAudio,
      allowedPaths: TTS_CODE_PATHS,
      recommendedAction: ACTION.code,
      release,
    }));
  }
  if (failed.length) {
    out.push(makeIncident({
      fingerprint: "PL-TTS-CODE-01",
      klass: "code",
      severity: "high",
      component: "tts",
      errorCode: "TTS_FAILED",
      title: "TTS synthesis failed while the endpoint was healthy",
      events: failed,
      allowedPaths: TTS_CODE_PATHS,
      recommendedAction: ACTION.code,
      release,
    }));
  }
  return out;
}

function isPreRequestAsrSkip(event) {
  if (event?.skipped === true || event?.errorCode === "ASR_WINDOW_SKIPPED") return true;
  if (event?.requested === true) return false;
  const duration = Number(event?.duration);
  return (event?.event === "asr.empty_span" || event?.errorCode === "ASR_EMPTY_SPAN")
    && Number.isFinite(duration)
    && duration > 0
    && duration < MIN_ASR_WINDOW_SECONDS;
}

function isZeroSpanEvent(event) {
  if (isPreRequestAsrSkip(event)) return false;
  if (event.errorCode === "ASR_ZERO_SPAN" || event.errorCode === "ASR_EMPTY_SPAN") return true;
  if (/zero[_ .-]?span/i.test(`${event.event} ${event.message}`)) return true;
  return event.event === "asr.empty_span" && Number(event.duration) === 0;
}

function classifyAsr(events, probes, release) {
  const rows = events.filter((event) => {
    if (isPreRequestAsrSkip(event)) return false;
    return event.event === "asr.empty_span"
      || event.event === "asr.error"
      || event.errorCode === "ASR_ZERO_SPAN"
      || event.errorCode === "ASR_EMPTY_SPAN";
  });
  if (!rows.length) return [];
  const healthy = probes?.asr?.ok !== false;
  let klass = null;
  let fingerprint = null;
  let errorCode = "ASR_FAILED";
  let title = "ASR failure";
  if (probes?.asr?.ok === false || rows.some(isNetworkOr5xx)) {
    klass = "infra";
    fingerprint = "PL-ASR-INFRA-01";
    errorCode = "ASR_UNREACHABLE";
    title = "ASR endpoint unreachable or returned 5xx";
  } else if (rows.some(isAuthStatus)) {
    klass = "auth";
    fingerprint = "PL-ASR-AUTH-01";
    errorCode = "ASR_UNAUTHORIZED";
    title = "ASR rejected the request";
  } else if (healthy && rows.some(isZeroSpanEvent)) {
    klass = "code";
    fingerprint = "PL-ASR-ZERO-01";
    errorCode = "ASR_ZERO_SPAN";
    title = "ASR returned zero-length spans while the endpoint was healthy";
  }
  if (!klass) return [];
  return [makeIncident({
    fingerprint,
    klass,
    severity: klass === "code" ? "high" : klass === "auth" ? "medium" : "high",
    component: "asr",
    errorCode,
    title,
    events: rows,
    allowedPaths: ["extension/lib/asr.js", "extension/lib/interpret-asr.js"],
    recommendedAction: ACTION[klass],
    release,
  })];
}

function isMediaFamily(event) {
  return event.event === "interpret.diarization_failed"
    || event.event === "media.analysis-error"
    || event.event === "media.job-error"
    || event.event === "media.command-error"
    || event.event === "transcript.helper-down";
}

function isExternalMedia(event) {
  if (event.event === "transcript.helper-down") return true;
  const text = `${event.tool || ""} ${textOf(event)}`;
  if (YTDLP_RE.test(text) || TIMEOUT_RE.test(text) || TLS_RE.test(text) || NETWORK_RE.test(text)) return true;
  if (isNetworkOr5xx(event)) return true;
  return false;
}

function isInternalAnalysisCrash(event) {
  if (isExternalMedia(event)) return false;
  const text = textOf(event);
  const named = /audio_analysis\.py/.test(text)
    || event.tool === "audio_analysis.py"
    || event.event === "interpret.diarization_failed"
    || event.event === "media.analysis-error"
    || event.event === "media.job-error";
  if (!named) return false;
  return CRASH_RE.test(text) || /fail/i.test(`${event.event} ${event.level || ""}`);
}

function classifyMedia(events, probes, release) {
  const rows = events.filter(isMediaFamily);
  if (!rows.length) return [];
  if (probes?.mediaHelper?.ok === false || rows.some((event) => event.event === "transcript.helper-down")) {
    return [makeIncident({
      fingerprint: "PL-MEDIA-INFRA-01",
      klass: "infra",
      severity: "high",
      component: "media-helper",
      errorCode: "MEDIA_HELPER_DOWN",
      title: "Media helper or diarization dependency is down",
      events: rows,
      recommendedAction: ACTION.infra,
      release,
    })];
  }
  const external = rows.filter(isExternalMedia);
  const crashes = rows.filter(isInternalAnalysisCrash);
  const rest = rows.filter((event) => !external.includes(event) && !crashes.includes(event));
  const out = [];
  if (external.length || rest.length || crashes.length < 2) {
    const infraRows = crashes.length >= 2 ? [...external, ...rest] : [...external, ...rest, ...crashes];
    if (infraRows.length) {
      out.push(makeIncident({
        fingerprint: "PL-MEDIA-INFRA-01",
        klass: "infra",
        severity: "high",
        component: "media-helper",
        errorCode: external.some((event) => YTDLP_RE.test(textOf(event))) ? "YTDLP_LOGIN" : "MEDIA_HELPER_ERROR",
        title: "Media download or helper failed outside the code path",
        events: infraRows,
        recommendedAction: ACTION.infra,
        release,
      }));
    }
  }
  if (crashes.length >= 2) {
    out.push(makeIncident({
      fingerprint: "PL-MEDIA-ANALYSIS-01",
      klass: "code",
      severity: "high",
      component: "media-helper",
      errorCode: "AUDIO_ANALYSIS_CRASH",
      title: "audio_analysis.py crashed repeatedly",
      events: crashes,
      allowedPaths: MEDIA_CODE_PATHS,
      recommendedAction: ACTION.code,
      release,
    }));
  }
  return out;
}

function isWindowMismatch(event) {
  if (event.sameDocument !== true) return false;
  const compared = event.msgWindowId ?? event.fromWindowId;
  if (event.boundWindowId == null || compared == null) return false;
  return event.boundWindowId !== compared;
}

function classifyWindow(events, release) {
  const rows = events.filter((event) => event.event === "research_window.denied" || event.event === "window_mail.denied");
  if (!rows.length) return [];
  const bugs = rows.filter(isWindowMismatch);
  const denied = rows.filter((event) => !isWindowMismatch(event));
  const out = [];
  if (bugs.length) {
    out.push(makeIncident({
      fingerprint: "PL-WIN-MISMATCH-01",
      klass: "code",
      severity: "high",
      component: "research-window",
      errorCode: "PL-WIN-MISMATCH-01",
      title: "Stale windowId on a same-document or moved-tab sender",
      events: bugs,
      allowedPaths: WIN_CODE_PATHS,
      recommendedAction: ACTION.code,
      release,
    }));
  }
  if (denied.length) {
    out.push(makeIncident({
      fingerprint: "PL-WIN-AUTH-01",
      klass: "auth",
      severity: "medium",
      component: "research-window",
      errorCode: denied.find((event) => event.errorCode)?.errorCode || "WINDOW_DENIED",
      title: "Cross-window denial from a foreign or unauthorized sender",
      events: denied,
      recommendedAction: ACTION.auth,
      release,
    }));
  }
  return out;
}

function classifyStorage(events, release) {
  const rows = events.filter((event) =>
    event.event === "storage.write_failed"
    || event.errorCode === "STORAGE_WRITE_FAILED"
    || event.errorCode === "QUOTA_EXCEEDED"
  );
  if (!rows.length) return [];
  const quota = rows.filter((event) =>
    QUOTA_RE.test(textOf(event))
    || QUOTA_RE.test(String(event.errorName || ""))
    || event.errorCode === "QUOTA_EXCEEDED"
  );
  const other = rows.filter((event) => !quota.includes(event));
  const out = [];
  if (quota.length) {
    out.push(makeIncident({
      fingerprint: "PL-IDB-QUOTA-01",
      klass: "infra",
      severity: "high",
      component: "storage",
      errorCode: "STORAGE_QUOTA",
      title: "IndexedDB write failed because the quota is full",
      events: quota,
      recommendedAction: ACTION.infra,
      release,
    }));
  }
  if (other.length) {
    out.push(makeIncident({
      fingerprint: "PL-IDB-WRITE-01",
      klass: "telemetry_gap",
      severity: "low",
      component: "storage",
      errorCode: "STORAGE_WRITE_FAILED",
      title: "Diagnostic storage write failed",
      events: other,
      recommendedAction: ACTION.telemetry_gap,
      release,
    }));
  }
  return out;
}

function toolSlug(name) {
  const slug = String(name || "UNKNOWN").toUpperCase().replace(/[^A-Z0-9]+/g, "-").replace(/^-+|-+$/g, "");
  return slug || "UNKNOWN";
}

function toolFailureKind(event) {
  const blob = textOf(event);
  if (/DEBUGGER_BUSY/.test(blob)) return "DEBUGGER_BUSY";
  if (/\bTIMEOUT\b/.test(blob)) return "TIMEOUT";
  return "TOOL_FAILED";
}

function classifyTools(events, release) {
  const rows = events.filter((event) => event.event === "agent.tool" && event.name);
  const byName = new Map();
  for (const event of rows) {
    const list = byName.get(event.name) || [];
    list.push(event);
    byName.set(event.name, list);
  }
  const out = [];
  for (const [name, group] of byName) {
    const failures = group.filter((event) => event.ok === false);
    if (failures.length < 3) continue;
    if (failures.length / group.length < 0.3) continue;
    const kinds = failures.map(toolFailureKind);
    const tabs = new Set(failures.map((event) => event.tabId ?? null));
    const operator = kinds.every((kind) => kind === "TIMEOUT" || kind === "DEBUGGER_BUSY") && tabs.size <= 1;
    const slug = toolSlug(name);
    if (operator) {
      out.push(makeIncident({
        fingerprint: `PL-TOOL-${slug}-AUTH-01`,
        klass: "auth",
        severity: "medium",
        component: "agent",
        errorCode: kinds[0],
        title: `Tool ${name} is blocked on one tab (${kinds[0]})`,
        events: failures,
        recommendedAction: "operator: single-tab debugger or timeout; do not patch",
        release,
      }));
    } else {
      out.push(makeIncident({
        fingerprint: `PL-TOOL-${slug}-01`,
        klass: "code",
        severity: "high",
        component: "agent",
        errorCode: "TOOL_FAIL_SPIKE",
        title: `Tool ${name} failed ${failures.length} times`,
        events: failures,
        allowedPaths: TOOL_CODE_PATHS,
        recommendedAction: ACTION.code,
        release,
      }));
    }
  }
  return out;
}

function isTelemetrySignal(event) {
  return event.event === "telemetry_gap"
    || event.event === "telemetry.gap"
    || event.event === "debug.telemetry_gap"
    || event.event === "media.evicted"
    || event.errorCode === "TELEMETRY_GAP"
    || event.errorCode === "MEDIA_EVICTED";
}

function classifyTelemetry(events, release, silent) {
  const rows = events.filter(isTelemetrySignal);
  if (!rows.length && !silent) return [];
  return [makeIncident({
    fingerprint: "PL-TELEMETRY-GAP-01",
    klass: "telemetry_gap",
    severity: "low",
    component: "debug-log",
    errorCode: "TELEMETRY_GAP",
    title: rows.length ? "Explicit telemetry gap" : "Debug export had a session but no events",
    events: rows.length ? rows : [{
      event: "telemetry_gap",
      component: "debug-log",
      level: "warn",
      errorCode: "TELEMETRY_GAP",
      message: "debugJsonPath had sessions and the event window was empty",
      time: null,
    }],
    recommendedAction: ACTION.telemetry_gap,
    release,
  })];
}

export function triageEvents(events, { probes = null, release = "unknown", debugHadSessions = false } = {}) {
  const list = Array.isArray(events) ? events : [];
  const silent = list.length === 0 && (debugHadSessions || Boolean(list.meta?.debugHadSessions));
  const incidents = [
    ...classifyTts(list, probes, release),
    ...classifyAsr(list, probes, release),
    ...classifyMedia(list, probes, release),
    ...classifyWindow(list, release),
    ...classifyStorage(list, release),
    ...classifyTools(list, release),
    ...classifyTelemetry(list, release, silent),
  ];
  incidents.sort((a, b) => a.fingerprint.localeCompare(b.fingerprint) || a.class.localeCompare(b.class));
  return incidents;
}

export function buildHflowSpec(incident, { repoPath } = {}) {
  const klass = incident?.class;
  if (klass !== "code") {
    throw new Error(`buildHflowSpec refuses class ${klass || "unknown"}: only code incidents may become an hflow spec`);
  }
  const allowedPaths = (Array.isArray(incident.allowedPaths) ? incident.allowedPaths : [])
    .filter((item) => item && item !== VOICE_CONTRACT_PATH);
  const extra = incident.suggestedVerifyCommand && incident.suggestedVerifyCommand !== VOICE_CONTRACT
    ? incident.suggestedVerifyCommand
    : "";
  const verifyCommand = extra ? `${VOICE_CONTRACT} && ${extra}` : VOICE_CONTRACT;
  const description = [
    `Incident ${incident.fingerprint}: ${incident.title}.`,
    "red-test-first: add a failing test that reproduces this incident before changing production code.",
    "Do not edit extension/tools/test_voice_contract.mjs and do not weaken its assertions.",
    "Do not weaken auth guards, cross-window checks, or fail-closed security denials.",
    "Never turn infra, auth, or telemetry_gap into a code patch.",
  ].join("\n");
  return {
    schema: "herdr-flow.execution-spec.v3",
    version: 3,
    isolation: "worktree",
    repoPath: repoPath || repoRoot(),
    title: `${incident.fingerprint} ${incident.title}`,
    description,
    verifyCommand,
    verify_command: verifyCommand,
    closeout_policy: { mode: "manual", require_approval: true },
    closeoutPolicy: { mode: "manual", require_approval: true },
    allowedPaths,
    fingerprint: incident.fingerprint,
    incidentClass: "code",
    qaPolicy: {
      redTestFirst: true,
      forbidPaths: [VOICE_CONTRACT_PATH],
      forbidWeakeningAuthGuards: true,
    },
    subtasks: [{
      id: String(incident.fingerprint || "fix").toLowerCase(),
      title: incident.title,
      description,
      allowedPaths,
      verifyCommand,
    }],
  };
}

function parseArgs(argv) {
  const out = { _: [] };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--json" || arg === "--probe") {
      out[arg.slice(2)] = true;
      continue;
    }
    if (!arg.startsWith("--")) {
      out._.push(arg);
      continue;
    }
    const eq = arg.indexOf("=");
    if (eq > 2) {
      out[arg.slice(2, eq)] = arg.slice(eq + 1);
      continue;
    }
    const key = arg.slice(2);
    const next = argv[i + 1];
    if (next == null || next.startsWith("--")) out[key] = true;
    else {
      out[key] = next;
      i += 1;
    }
  }
  return out;
}

function isDirectRun() {
  const entry = process.argv[1];
  if (!entry) return false;
  return import.meta.url === pathToFileURL(path.resolve(entry)).href;
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const minutes = args["since-minutes"] == null ? 60 : Number(args["since-minutes"]);
  if (!Number.isFinite(minutes)) {
    console.error("--since-minutes must be a number (0 keeps all events)");
    process.exit(2);
  }
  const events = loadEvents({
    eventsDir: args["events-dir"] || defaultEventsDir(),
    helperLogPath: args["helper-log"] || defaultHelperLogPath(),
    debugJsonPath: args["debug-json"] || null,
    sinceMs: minutes <= 0 ? 0 : minutes * 60 * 1000,
    now: Date.now(),
  });
  const probes = args.probe
    ? await probeEndpoints({ settingsPath: args.settings, fetchImpl: fetch })
    : null;
  const incidents = triageEvents(events, {
    probes,
    release: args.release || "unknown",
    debugHadSessions: Boolean(events.meta?.debugHadSessions),
  });
  const emitDir = args["emit-hflow-spec"];
  const written = [];
  if (typeof emitDir === "string") {
    fs.mkdirSync(emitDir, { recursive: true });
    for (const incident of incidents) {
      if (incident.class !== "code") continue;
      const spec = buildHflowSpec(incident, { repoPath: args.repo || repoRoot() });
      const file = path.join(emitDir, `${incident.fingerprint}.json`);
      fs.writeFileSync(file, `${JSON.stringify(spec, null, 2)}\n`);
      written.push(file);
    }
  }
  const payload = {
    eventCount: events.length,
    debugHadSessions: Boolean(events.meta?.debugHadSessions),
    probes,
    incidents,
    writtenSpecs: written,
  };
  if (args.json) console.log(JSON.stringify(payload, null, 2));
  else {
    console.log(`events ${events.length}  incidents ${incidents.length}`);
    for (const incident of incidents) {
      console.log(`${incident.fingerprint}  ${incident.class}  ${incident.severity}  x${incident.count}  ${incident.title}`);
    }
    if (written.length) console.log(`specs ${written.join(", ")}`);
  }
}

if (isDirectRun()) {
  main().catch((err) => {
    console.error(err?.message || String(err));
    process.exit(1);
  });
}
