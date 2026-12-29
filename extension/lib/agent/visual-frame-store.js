/**
 * Visual Frame Store — L1 LRU memory cache + L2 IndexedDB persistence.
 * Reuses `pagelens-data/kv` via `../idb-kv.js` with no IDB version bump.
 *
 * `thumb64` is strictly L1-only for visual diff dedup and is never placed
 * inside `VisualFrameMeta` or persisted to IndexedDB.
 */

import { idbAvailable, idbDel, idbGet, idbIterate, idbListKeys, idbSet } from "../idb-kv.js";

export const VF_ITEM_PREFIX = "pl.vf.item.";
export const VF_INDEX_PREFIX = "pl.vf.idx.";
export const VF_LIMITS = Object.freeze({
  l1MaxFramesPerSession: 24,
  l1MaxBytes: 16 * 1024 * 1024,
  l1SwMaxBytes: 8 * 1024 * 1024,
  l2MaxFramesPerSession: 64,
  l2MaxBytesPerSession: 12 * 1024 * 1024,
  l2GlobalMaxBytes: 80 * 1024 * 1024,
  minKeep: 6,
  lowWaterRatio: 0.85,
  ttlMs: 7 * 86400_000,
  delegateTtlMs: 86400_000,
  diffDedupThreshold: 0.006,
});

const EMERGENCY_PRUNE_MAX_BYTES = 40 * 1024 * 1024;
const DATA_URL_RE = /^data:([^;,]+)(?:;[^;,]+)*;base64,(.*)$/is;
const FULL_EPOCH_RE = /^\d{10,}$/;
const DATE_ONLY_RE = /^(\d{4})-(\d{2})-(\d{2})$/;
const FULL_ISO_RE = /^(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2})(?::(\d{2})(?:\.(\d{1,3}))?)?(Z|[+-]\d{2}:?\d{2})?$/i;
const BARE_CLOCK_RE = /^(\d{1,2}):(\d{2})(?::(\d{2})(?:\.(\d{1,3}))?)?$/;

const SHA256_H0 = new Uint32Array([
  0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a,
  0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19,
]);

const SHA256_K = new Uint32Array([
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
  0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
  0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
  0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
  0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
  0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
]);

/**
 * @typedef {object} VisualFrameMeta
 * @property {string} frameId
 * @property {string} sessionId
 * @property {number} seq
 * @property {number} capturedAt
 * @property {string} capturedIso
 * @property {string} sourceTool
 * @property {string} [toolCallId]
 * @property {number|null} tabId
 * @property {string} url
 * @property {string} title
 * @property {string} mimeType
 * @property {number} width
 * @property {number} height
 * @property {number} bytes
 * @property {string} sha256
 * @property {{ width: number, height: number }|null} viewport
 * @property {{ x: number, y: number, width: number, height: number }|null} region
 * @property {number|null} gridStep
 * @property {boolean} annotated
 * @property {string} [label]
 */

/**
 * @typedef {object} VisualFrameRecord
 * @property {VisualFrameMeta} meta
 * @property {Uint8Array} blob
 */

// L1 internal state
/** @type {Map<string, { meta: VisualFrameMeta, bytes: Uint8Array, byteLength: number, ephemeralOnly: boolean }>} */
const l1Frames = new Map();
/** @type {Map<string, VisualFrameMeta[]>} */
const l1SessionIndex = new Map();
/** @type {Map<string, Uint8Array>} */
const l1Thumbs = new Map();
/** @type {Map<string, number>} */
const sessionSeq = new Map();
/** @type {Map<string, Promise<void>>} */
const sessionLocks = new Map();
/** @type {number|null} */
let l2KnownBytes = null;
/** @type {Set<string>} */
const inFlightSaveIds = new Set();

function currentL1MaxBytes() {
  return typeof document === "undefined" ? VF_LIMITS.l1SwMaxBytes : VF_LIMITS.l1MaxBytes;
}

function normalizeSessionId(sessionId) {
  return String(sessionId || "default").trim() || "default";
}

function normalizeMimeType(mimeType) {
  const raw = String(mimeType || "").trim().toLowerCase();
  if (raw === "image/jpg") return "image/jpeg";
  return raw || "image/jpeg";
}

function normalizeFiniteNumber(value, fallback = null) {
  if (value == null || value === "") return fallback;
  const n = Number(value);
  return Number.isFinite(n) ? n : fallback;
}

function normalizeTabId(tabId) {
  return normalizeFiniteNumber(tabId, null);
}

function normalizeGridStep(gridStep) {
  return normalizeFiniteNumber(gridStep, null);
}

function normalizeViewport(viewport) {
  if (!viewport || typeof viewport !== "object") return null;
  const width = normalizeFiniteNumber(viewport.width, null);
  const height = normalizeFiniteNumber(viewport.height, null);
  if (width === null || height === null) return null;
  return { width, height };
}

function normalizeRegion(region) {
  if (!region || typeof region !== "object") return null;
  const x = normalizeFiniteNumber(region.x, null);
  const y = normalizeFiniteNumber(region.y, null);
  const width = normalizeFiniteNumber(region.width, null);
  const height = normalizeFiniteNumber(region.height, null);
  if (x === null || y === null || width === null || height === null) return null;
  return { x, y, width, height };
}

function sameTab(a, b) {
  return (normalizeTabId(a) ?? null) === (normalizeTabId(b) ?? null);
}

function sameRegion(a, b) {
  const ra = normalizeRegion(a);
  const rb = normalizeRegion(b);
  if (ra === null && rb === null) return true;
  if (ra === null || rb === null) return false;
  return ra.x === rb.x && ra.y === rb.y && ra.width === rb.width && ra.height === rb.height;
}

function isArrayBufferLike(value) {
  return value instanceof ArrayBuffer || Object.prototype.toString.call(value) === "[object ArrayBuffer]";
}

function byteLengthOf(value) {
  if (!value) return null;
  if (value instanceof Uint8Array || ArrayBuffer.isView(value) || isArrayBufferLike(value)) {
    return value.byteLength;
  }
  return null;
}

function toPlainUint8Array(value) {
  if (!value) return null;
  if (value instanceof Uint8Array) {
    if (value.constructor === Uint8Array && value.byteOffset === 0 && value.byteLength === value.buffer.byteLength) {
      return value;
    }
    const copy = new Uint8Array(value.byteLength);
    copy.set(value);
    return copy;
  }
  if (isArrayBufferLike(value)) {
    return new Uint8Array(value.slice(0));
  }
  if (ArrayBuffer.isView(value)) {
    const view = new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
    const copy = new Uint8Array(view.byteLength);
    copy.set(view);
    return copy;
  }
  if (Array.isArray(value)) {
    return Uint8Array.from(value);
  }
  return null;
}

function normalizeThumb(thumb64) {
  if (!thumb64) return null;
  if (thumb64 instanceof Uint8Array) {
    const copy = new Uint8Array(thumb64.byteLength);
    copy.set(thumb64);
    return copy;
  }
  return toPlainUint8Array(thumb64);
}

function decodeDataUrl(dataUrl) {
  if (typeof dataUrl !== "string") {
    throw new Error("Invalid visual frame dataUrl: expected string");
  }
  const trimmed = dataUrl.trim();
  const match = DATA_URL_RE.exec(trimmed);
  if (!match) {
    throw new Error("Invalid visual frame dataUrl: expected base64 data URL");
  }
  const mimeType = normalizeMimeType(match[1]);
  const cleanB64 = match[2].replace(/\s+/g, "");
  if (!cleanB64) {
    throw new Error("Invalid visual frame dataUrl: empty base64 payload");
  }
  let bytes;
  if (typeof Buffer !== "undefined") {
    const buf = Buffer.from(cleanB64, "base64");
    bytes = new Uint8Array(buf.length);
    bytes.set(buf);
  } else if (typeof atob === "function") {
    const bin = atob(cleanB64);
    bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i += 1) {
      bytes[i] = bin.charCodeAt(i);
    }
  } else {
    throw new Error("No base64 decoder available");
  }
  return { bytes, mimeType };
}

function bytesToBase64(bytes) {
  const u8 = toPlainUint8Array(bytes);
  if (!u8) return "";
  if (typeof Buffer !== "undefined") {
    return Buffer.from(u8.buffer, u8.byteOffset, u8.byteLength).toString("base64");
  }
  const CHUNK = 0x8000;
  const parts = [];
  for (let i = 0; i < u8.length; i += CHUNK) {
    parts.push(String.fromCharCode.apply(null, u8.subarray(i, i + CHUNK)));
  }
  return btoa(parts.join(""));
}

function bytesToDataUrl(bytes, mimeType) {
  return `data:${normalizeMimeType(mimeType)};base64,${bytesToBase64(bytes)}`;
}

function rotr(x, n) {
  return (x >>> n) | (x << (32 - n));
}

function sha256HexFallback(bytes) {
  const msgLen = bytes.length;
  const bitLen = msgLen * 8;
  const paddedLen = Math.ceil((msgLen + 9) / 64) * 64;
  const padded = new Uint8Array(paddedLen);
  padded.set(bytes);
  padded[msgLen] = 0x80;

  const view = new DataView(padded.buffer);
  const bitLenHigh = Math.floor(bitLen / 0x100000000);
  const bitLenLow = bitLen >>> 0;
  view.setUint32(paddedLen - 8, bitLenHigh, false);
  view.setUint32(paddedLen - 4, bitLenLow, false);

  let h0 = SHA256_H0[0];
  let h1 = SHA256_H0[1];
  let h2 = SHA256_H0[2];
  let h3 = SHA256_H0[3];
  let h4 = SHA256_H0[4];
  let h5 = SHA256_H0[5];
  let h6 = SHA256_H0[6];
  let h7 = SHA256_H0[7];

  const w = new Uint32Array(64);
  for (let offset = 0; offset < paddedLen; offset += 64) {
    for (let i = 0; i < 16; i += 1) {
      w[i] = view.getUint32(offset + i * 4, false);
    }
    for (let i = 16; i < 64; i += 1) {
      const x = w[i - 15];
      const y = w[i - 2];
      const s0 = (rotr(x, 7) ^ rotr(x, 18) ^ (x >>> 3)) >>> 0;
      const s1 = (rotr(y, 17) ^ rotr(y, 19) ^ (y >>> 10)) >>> 0;
      w[i] = (w[i - 16] + s0 + w[i - 7] + s1) >>> 0;
    }

    let a = h0;
    let b = h1;
    let c = h2;
    let d = h3;
    let e = h4;
    let f = h5;
    let g = h6;
    let h = h7;

    for (let i = 0; i < 64; i += 1) {
      const s1 = (rotr(e, 6) ^ rotr(e, 11) ^ rotr(e, 25)) >>> 0;
      const ch = ((e & f) ^ ((~e) & g)) >>> 0;
      const temp1 = (h + s1 + ch + SHA256_K[i] + w[i]) >>> 0;
      const s0 = (rotr(a, 2) ^ rotr(a, 13) ^ rotr(a, 22)) >>> 0;
      const maj = ((a & b) ^ (a & c) ^ (b & c)) >>> 0;
      const temp2 = (s0 + maj) >>> 0;

      h = g;
      g = f;
      f = e;
      e = (d + temp1) >>> 0;
      d = c;
      c = b;
      b = a;
      a = (temp1 + temp2) >>> 0;
    }

    h0 = (h0 + a) >>> 0;
    h1 = (h1 + b) >>> 0;
    h2 = (h2 + c) >>> 0;
    h3 = (h3 + d) >>> 0;
    h4 = (h4 + e) >>> 0;
    h5 = (h5 + f) >>> 0;
    h6 = (h6 + g) >>> 0;
    h7 = (h7 + h) >>> 0;
  }

  return [h0, h1, h2, h3, h4, h5, h6, h7]
    .map((v) => (v >>> 0).toString(16).padStart(8, "0"))
    .join("");
}

async function sha256Hex(bytes) {
  const subtle = globalThis.crypto?.subtle;
  if (subtle && typeof subtle.digest === "function") {
    try {
      const digest = await subtle.digest("SHA-256", bytes);
      const out = new Uint8Array(digest);
      let hex = "";
      for (let i = 0; i < out.length; i += 1) {
        hex += out[i].toString(16).padStart(2, "0");
      }
      return hex;
    } catch {
      // Fall through to pure-JS FIPS 180-4 SHA-256.
    }
  }
  return sha256HexFallback(bytes);
}

function computeFrameId(sessionId, seq, capturedAt) {
  const safeSid6 = String(sessionId || "s").replace(/[^a-zA-Z0-9]/g, "").slice(0, 6) || "s";
  const seq4 = String(seq).padStart(4, "0");
  const ts36 = capturedAt.toString(36);
  const rand4 = Math.random().toString(36).slice(2, 6).padEnd(4, "0");
  return `vf_${safeSid6}_${seq4}_${ts36}_${rand4}`;
}

function buildMeta({
  frameId,
  sessionId,
  seq,
  capturedAt,
  sourceTool,
  toolCallId,
  tabId,
  url,
  title,
  mimeType,
  width,
  height,
  bytes,
  sha256,
  viewport,
  region,
  gridStep,
  annotated,
  label,
}) {
  /** @type {VisualFrameMeta} */
  const meta = {
    frameId,
    sessionId,
    seq,
    capturedAt,
    capturedIso: new Date(capturedAt).toISOString(),
    sourceTool: String(sourceTool || "screenshot").trim() || "screenshot",
    tabId: normalizeTabId(tabId),
    url: String(url ?? "").slice(0, 512),
    title: String(title ?? "").slice(0, 160),
    mimeType: normalizeMimeType(mimeType),
    width: normalizeFiniteNumber(width, 0),
    height: normalizeFiniteNumber(height, 0),
    bytes,
    sha256: String(sha256 || ""),
    viewport: normalizeViewport(viewport),
    region: normalizeRegion(region),
    gridStep: normalizeGridStep(gridStep),
    annotated: Boolean(annotated),
  };
  if (toolCallId !== undefined && toolCallId !== null && String(toolCallId) !== "") {
    meta.toolCallId = String(toolCallId);
  }
  if (label !== undefined && label !== null && String(label) !== "") {
    meta.label = String(label);
  }
  return meta;
}

function sanitizeMeta(raw) {
  if (!raw || typeof raw !== "object") return null;
  if (typeof raw.frameId !== "string" || !raw.frameId.trim()) return null;
  if (typeof raw.sessionId !== "string" || !raw.sessionId.trim()) return null;
  const capturedAt = normalizeFiniteNumber(raw.capturedAt, 0);
  const seq = normalizeFiniteNumber(raw.seq, 0);
  const bytes = Math.max(0, normalizeFiniteNumber(raw.bytes, 0));
  return buildMeta({
    frameId: raw.frameId.trim(),
    sessionId: raw.sessionId.trim(),
    seq,
    capturedAt,
    sourceTool: raw.sourceTool,
    toolCallId: raw.toolCallId,
    tabId: raw.tabId,
    url: raw.url,
    title: raw.title,
    mimeType: raw.mimeType,
    width: raw.width,
    height: raw.height,
    bytes,
    sha256: raw.sha256,
    viewport: raw.viewport,
    region: raw.region,
    gridStep: raw.gridStep,
    annotated: raw.annotated,
    label: raw.label,
  });
}

function sanitizeMetaList(raw) {
  if (!Array.isArray(raw)) return [];
  const out = [];
  for (const item of raw) {
    const clean = sanitizeMeta(item);
    if (clean) out.push(clean);
  }
  return out;
}

function compareMetas(a, b) {
  return (a.capturedAt - b.capturedAt)
    || (a.seq - b.seq)
    || (a.frameId < b.frameId ? -1 : a.frameId > b.frameId ? 1 : 0);
}

function sortMetas(list) {
  return list.slice().sort(compareMetas);
}

function mergeMetas(a, b) {
  const byId = new Map();
  for (const item of b || []) {
    if (item && item.frameId) byId.set(item.frameId, item);
  }
  for (const item of a || []) {
    if (item && item.frameId) byId.set(item.frameId, item);
  }
  return sortMetas([...byId.values()]);
}

function isEphemeralFrame(frameId) {
  return l1Frames.get(frameId)?.ephemeralOnly === true;
}

function touchL1(frameId) {
  const entry = l1Frames.get(frameId);
  if (!entry) return null;
  l1Frames.delete(frameId);
  l1Frames.set(frameId, entry);
  return entry;
}

function removeFrameFromAllL1Indexes(frameId) {
  for (const [sid, list] of l1SessionIndex) {
    const filtered = list.filter((m) => m.frameId !== frameId);
    if (filtered.length !== list.length) {
      if (filtered.length === 0) l1SessionIndex.delete(sid);
      else l1SessionIndex.set(sid, filtered);
    }
  }
}

function evictL1Entry(frameId) {
  const entry = l1Frames.get(frameId);
  if (!entry) return 0;
  l1Frames.delete(frameId);
  l1Thumbs.delete(frameId);
  if (entry.ephemeralOnly) {
    removeFrameFromAllL1Indexes(frameId);
  }
  return entry.byteLength;
}

function removeL1IfNotEphemeral(frameId) {
  const entry = l1Frames.get(frameId);
  if (!entry || entry.ephemeralOnly) return;
  l1Frames.delete(frameId);
  l1Thumbs.delete(frameId);
}

function enforceL1Budget(activeSessionId) {
  const sid = normalizeSessionId(activeSessionId);
  const keepN = Math.max(0, VF_LIMITS.minKeep);
  const activeEntries = [];
  const bySession = new Map();

  for (const [frameId, entry] of l1Frames) {
    const entrySid = entry.meta.sessionId;
    let group = bySession.get(entrySid);
    if (!group) {
      group = [];
      bySession.set(entrySid, group);
    }
    group.push(entry);
    if (entrySid === sid) activeEntries.push(entry);
  }

  activeEntries.sort((a, b) => compareMetas(b.meta, a.meta));
  const protectedIds = new Set(
    keepN > 0 ? activeEntries.slice(0, keepN).map((entry) => entry.meta.frameId) : [],
  );

  // Per-session frame count cap
  for (const group of bySession.values()) {
    if (group.length <= VF_LIMITS.l1MaxFramesPerSession) continue;
    group.sort((a, b) => compareMetas(a.meta, b.meta));
    let excess = group.length - VF_LIMITS.l1MaxFramesPerSession;
    for (const entry of group) {
      if (excess <= 0) break;
      const fid = entry.meta.frameId;
      if (protectedIds.has(fid)) continue;
      evictL1Entry(fid);
      excess -= 1;
    }
  }

  // Dynamic global byte cap (LRU eviction from Map head)
  const cap = currentL1MaxBytes();
  let totalBytes = 0;
  for (const entry of l1Frames.values()) {
    totalBytes += entry.byteLength;
  }
  while (totalBytes > cap) {
    let victimId = null;
    for (const frameId of l1Frames.keys()) {
      if (!protectedIds.has(frameId)) {
        victimId = frameId;
        break;
      }
    }
    if (victimId === null) break;
    totalBytes -= evictL1Entry(victimId);
  }
}

async function withSessionLock(sid, fn) {
  const prev = sessionLocks.get(sid) || Promise.resolve();
  let release;
  const gate = new Promise((resolve) => {
    release = resolve;
  });
  const chain = prev.then(() => gate, () => gate);
  sessionLocks.set(sid, chain);
  await prev.catch(() => {});
  try {
    return await fn();
  } finally {
    release();
    if (sessionLocks.get(sid) === chain) {
      sessionLocks.delete(sid);
    }
  }
}

function meanAbsDiff(a, b) {
  let sum = 0;
  for (let i = 0; i < a.length; i += 1) {
    sum += Math.abs(a[i] - b[i]) / 255;
  }
  return sum / a.length;
}

async function sessionIndexContains(sid, frameId) {
  const l1List = l1SessionIndex.get(sid);
  if (l1List && l1List.some((m) => m.frameId === frameId)) return true;
  if (!idbAvailable()) return false;
  const stored = sanitizeMetaList(await idbGet(VF_INDEX_PREFIX + sid));
  return stored.some((m) => m.frameId === frameId);
}

function buildNextL2Index(sid, l2BaseMetas, newMeta) {
  const nonEphemeralL1 = (l1SessionIndex.get(sid) || [])
    .filter((m) => !isEphemeralFrame(m.frameId));
  const merged = mergeMetas(nonEphemeralL1, l2BaseMetas);
  return mergeMetas([newMeta], merged)
    .filter((m) => !isEphemeralFrame(m.frameId));
}

function localMsOnDay(year, month, day, clock) {
  return new Date(year, month, day, clock.hh, clock.mm, clock.ss, clock.ms).getTime();
}

function parseTimeBound(raw, isEnd) {
  if (typeof raw === "number") {
    if (!Number.isFinite(raw)) return { kind: "invalid" };
    return { kind: "epoch", ms: raw };
  }
  const s = String(raw ?? "").trim();
  if (!s) return null;

  if (FULL_EPOCH_RE.test(s)) {
    const ms = Number(s);
    return Number.isFinite(ms) ? { kind: "epoch", ms } : { kind: "invalid" };
  }

  let m = DATE_ONLY_RE.exec(s);
  if (m) {
    const y = Number(m[1]);
    const mo = Number(m[2]) - 1;
    const d = Number(m[3]);
    const ms = isEnd
      ? new Date(y, mo, d, 23, 59, 59, 999).getTime()
      : new Date(y, mo, d, 0, 0, 0, 0).getTime();
    return Number.isFinite(ms) ? { kind: "full", ms } : { kind: "invalid" };
  }

  m = FULL_ISO_RE.exec(s);
  if (m) {
    const y = Number(m[1]);
    const mo = Number(m[2]) - 1;
    const d = Number(m[3]);
    const hh = Number(m[4]);
    const mm = Number(m[5]);
    const hasSec = m[6] !== undefined;
    const hasFrac = m[7] !== undefined;
    const ss = hasSec ? Number(m[6]) : (isEnd ? 59 : 0);
    const frac = hasFrac ? Number(m[7].padEnd(3, "0")) : (isEnd ? 999 : 0);
    const tz = m[8];
    if (hh > 23 || mm > 59 || ss > 59) return { kind: "invalid" };
    if (tz) {
      let normalized = s.replace(" ", "T");
      let ms = Date.parse(normalized);
      if (!Number.isFinite(ms)) return { kind: "invalid" };
      if (isEnd && !hasSec) ms += 59_999;
      else if (isEnd && !hasFrac) ms += 999;
      return { kind: "full", ms };
    }
    const ms = new Date(y, mo, d, hh, mm, ss, frac).getTime();
    return Number.isFinite(ms) ? { kind: "full", ms } : { kind: "invalid" };
  }

  m = BARE_CLOCK_RE.exec(s);
  if (m) {
    const hh = Number(m[1]);
    const mm = Number(m[2]);
    const hasSec = m[3] !== undefined;
    const hasFrac = m[4] !== undefined;
    const rawSec = hasSec ? Number(m[3]) : 0;
    const rawFrac = hasFrac ? Number(m[4].padEnd(3, "0")) : 0;
    if (hh > 23 || mm > 59 || rawSec > 59) return { kind: "invalid" };
    const ss = hasSec ? rawSec : (isEnd ? 59 : 0);
    const ms = hasFrac ? rawFrac : (isEnd ? 999 : 0);
    const startClockMs = (((hh * 60 + mm) * 60 + rawSec) * 1000) + rawFrac;
    const clockMs = (((hh * 60 + mm) * 60 + ss) * 1000) + ms;
    return {
      kind: "clock",
      hh,
      mm,
      ss,
      ms,
      rawSec,
      rawFrac,
      startClockMs,
      clockMs,
    };
  }

  const parsed = Date.parse(s);
  return Number.isFinite(parsed) ? { kind: "full", ms: parsed } : { kind: "invalid" };
}

function collectCandidateLocalDays(pool) {
  const byKey = new Map();
  const addDay = (y, mo, d) => {
    const dt = new Date(y, mo, d, 0, 0, 0, 0);
    const ny = dt.getFullYear();
    const nmo = dt.getMonth();
    const nd = dt.getDate();
    const key = `${ny}-${nmo}-${nd}`;
    if (!byKey.has(key)) {
      byKey.set(key, { y: ny, mo: nmo, d: nd, midnight: dt.getTime() });
    }
  };
  for (const meta of pool) {
    const dt = new Date(meta.capturedAt);
    addDay(dt.getFullYear(), dt.getMonth(), dt.getDate());
    addDay(dt.getFullYear(), dt.getMonth(), dt.getDate() - 1);
  }
  return [...byKey.values()].sort((a, b) => b.midnight - a.midnight);
}

function filterByTimeWindow(pool, fromTs, toTs) {
  if (pool.length === 0) return [];
  const hasFrom = fromTs != null && String(fromTs).trim() !== "";
  const hasTo = toTs != null && String(toTs).trim() !== "";
  const startBound = hasFrom ? parseTimeBound(fromTs, false) : null;
  const endBound = hasTo ? parseTimeBound(toTs, true) : null;

  if (startBound?.kind === "invalid" || endBound?.kind === "invalid") return [];

  const startIsClock = startBound?.kind === "clock";
  const endIsClock = endBound?.kind === "clock";

  if (!startIsClock && !endIsClock) {
    const lo = startBound ? startBound.ms : -Infinity;
    const hi = endBound ? endBound.ms : Infinity;
    if (lo > hi) return [];
    return pool.filter((m) => m.capturedAt >= lo && m.capturedAt <= hi);
  }

  // Mixed bound: anchor bare clock to the explicit bound's local date.
  if (startIsClock && endBound && !endIsClock) {
    const anchor = new Date(endBound.ms);
    let lo = localMsOnDay(anchor.getFullYear(), anchor.getMonth(), anchor.getDate(), startBound);
    if (lo > endBound.ms) {
      lo = localMsOnDay(anchor.getFullYear(), anchor.getMonth(), anchor.getDate() - 1, startBound);
    }
    return pool.filter((m) => m.capturedAt >= lo && m.capturedAt <= endBound.ms);
  }

  if (endIsClock && startBound && !startIsClock) {
    const anchor = new Date(startBound.ms);
    let hi = localMsOnDay(anchor.getFullYear(), anchor.getMonth(), anchor.getDate(), endBound);
    if (hi < startBound.ms) {
      hi = localMsOnDay(anchor.getFullYear(), anchor.getMonth(), anchor.getDate() + 1, endBound);
    }
    return pool.filter((m) => m.capturedAt >= startBound.ms && m.capturedAt <= hi);
  }

  const lastTs = pool[pool.length - 1].capturedAt;
  const candidateDays = collectCandidateLocalDays(pool);

  if (startIsClock && endIsClock) {
    const crossMidnight = startBound.clockMs > endBound.clockMs;
    for (const day of candidateDays) {
      const start = localMsOnDay(day.y, day.mo, day.d, startBound);
      if (start > lastTs) continue;
      const end = localMsOnDay(day.y, day.mo, crossMidnight ? day.d + 1 : day.d, endBound);
      const hits = pool.filter((m) => m.capturedAt >= start && m.capturedAt <= end);
      if (hits.length > 0) return hits;
    }
    return [];
  }

  if (startIsClock) {
    for (const day of candidateDays) {
      const start = localMsOnDay(day.y, day.mo, day.d, startBound);
      if (start > lastTs) continue;
      const hits = pool.filter((m) => m.capturedAt >= start && m.capturedAt <= lastTs);
      if (hits.length > 0) return hits;
    }
    return [];
  }

  // Bare toTs only: compare start of specified unit against lastTs so precision
  // expansion (e.g. "10:05" -> "10:05:59.999") still matches frames in 10:05.
  const endStartClock = {
    hh: endBound.hh,
    mm: endBound.mm,
    ss: endBound.rawSec,
    ms: endBound.rawFrac,
  };
  for (const day of candidateDays) {
    const endStart = localMsOnDay(day.y, day.mo, day.d, endStartClock);
    if (endStart > lastTs) continue;
    const end = localMsOnDay(day.y, day.mo, day.d, endBound);
    const hits = pool.filter((m) => m.capturedAt <= end);
    if (hits.length > 0) return hits;
  }
  return [];
}

/**
 * Save a captured visual frame into L1 memory and (unless ephemeral/incognito) L2 IndexedDB.
 */
export async function saveVisualFrame({
  sessionId = "default",
  dataUrl,
  mimeType,
  width = 0,
  height = 0,
  viewport = null,
  region = null,
  gridStep = null,
  annotated = false,
  tabId = null,
  url = "",
  title = "",
  sourceTool = "screenshot",
  toolCallId,
  label,
  incognito = false,
  ephemeralOnly = false,
  forceFresh = false,
  thumb64 = null,
  capturedAt = Date.now(),
} = {}) {
  const sid = normalizeSessionId(sessionId);
  return withSessionLock(sid, async () => {
    const isEphemeral = incognito === true || ephemeralOnly === true;
    const { bytes, mimeType: detectedMime } = decodeDataUrl(dataUrl);
    const finalMime = mimeType ? normalizeMimeType(mimeType) : detectedMime;
    const normTabId = normalizeTabId(tabId);
    const normRegion = normalizeRegion(region);
    const thumb = normalizeThumb(thumb64);
    const sha256 = await sha256Hex(bytes);

    const l1Existing = l1SessionIndex.get(sid) || [];
    const l2Existing = (!isEphemeral && idbAvailable())
      ? sanitizeMetaList(await idbGet(VF_INDEX_PREFIX + sid))
      : [];
    const existingMetas = mergeMetas(l1Existing, l2Existing);

    let maxSeq = sessionSeq.get(sid) || 0;
    for (const m of existingMetas) {
      const s = Number(m?.seq) || 0;
      if (s > maxSeq) maxSeq = s;
    }

    let lastDiffRatio = null;
    if (!forceFresh) {
      for (let i = existingMetas.length - 1; i >= 0; i -= 1) {
        const prev = existingMetas[i];
        if (isEphemeral !== isEphemeralFrame(prev.frameId)) continue;
        if (!sameTab(prev.tabId, normTabId) || !sameRegion(prev.region, normRegion)) continue;

        let exists = l1Frames.has(prev.frameId);
        if (!exists && !isEphemeral && idbAvailable()) {
          const rec = await idbGet(VF_ITEM_PREFIX + prev.frameId);
          exists = Boolean(sanitizeMeta(rec?.meta) && byteLengthOf(rec?.blob) !== null);
        }
        if (!exists) continue;

        if (prev.sha256 === sha256) {
          touchL1(prev.frameId);
          sessionSeq.set(sid, maxSeq);
          return {
            frameId: prev.frameId,
            meta: prev,
            reused: true,
            diffRatio: 0,
            ...(isEphemeral ? { ephemeralOnly: true } : {}),
          };
        }

        if (thumb) {
          const prevThumb = l1Thumbs.get(prev.frameId);
          if (prevThumb && prevThumb.length > 0 && prevThumb.length === thumb.length) {
            const diffRatio = meanAbsDiff(thumb, prevThumb);
            lastDiffRatio = diffRatio;
            if (diffRatio < VF_LIMITS.diffDedupThreshold) {
              touchL1(prev.frameId);
              sessionSeq.set(sid, maxSeq);
              return {
                frameId: prev.frameId,
                meta: prev,
                reused: true,
                diffRatio,
                ...(isEphemeral ? { ephemeralOnly: true } : {}),
              };
            }
          }
        }
        break;
      }
    }

    const seq = maxSeq + 1;
    const ts = normalizeFiniteNumber(capturedAt, Date.now());
    const frameId = computeFrameId(sid, seq, ts);
    const meta = buildMeta({
      frameId,
      sessionId: sid,
      seq,
      capturedAt: ts,
      sourceTool,
      toolCallId,
      tabId: normTabId,
      url,
      title,
      mimeType: finalMime,
      width,
      height,
      bytes: bytes.byteLength,
      sha256,
      viewport,
      region: normRegion,
      gridStep,
      annotated,
      label,
    });

    sessionSeq.set(sid, seq);
    l1Frames.set(frameId, {
      meta,
      bytes,
      byteLength: bytes.byteLength,
      ephemeralOnly: isEphemeral,
    });
    l1SessionIndex.set(sid, mergeMetas([meta], l1SessionIndex.get(sid) || []));
    if (thumb) {
      l1Thumbs.set(frameId, thumb);
    }
    enforceL1Budget(sid);

    if (isEphemeral) {
      return { frameId, meta, reused: false, diffRatio: lastDiffRatio, ephemeralOnly: true };
    }

    if (!idbAvailable()) {
      const entry = l1Frames.get(frameId);
      if (entry) entry.degradedToL1 = true;
      return { frameId, meta, reused: false, diffRatio: lastDiffRatio, degradedToL1: true };
    }

    const itemKey = VF_ITEM_PREFIX + frameId;
    const record = { meta, blob: bytes };
    const idxKey = VF_INDEX_PREFIX + sid;
    let emergencyPruned = false;
    let nextL2Idx = [];

    inFlightSaveIds.add(frameId);
    try {
      let wroteItem = await idbSet(itemKey, record);
      if (!wroteItem) {
        emergencyPruned = true;
        await pruneVisualFrames({ maxBytes: EMERGENCY_PRUNE_MAX_BYTES, now: ts });
        wroteItem = await idbSet(itemKey, record);
      }
      if (!wroteItem) {
        const entry = l1Frames.get(frameId);
        if (entry) entry.degradedToL1 = true;
        return { frameId, meta, reused: false, diffRatio: lastDiffRatio, degradedToL1: true };
      }

      const l2Base = emergencyPruned
        ? sanitizeMetaList(await idbGet(idxKey))
        : l2Existing;
      nextL2Idx = buildNextL2Index(sid, l2Base, meta);
      let wroteIdx = await idbSet(idxKey, nextL2Idx);
      if (!wroteIdx) {
        await pruneVisualFrames({ maxBytes: EMERGENCY_PRUNE_MAX_BYTES, now: ts });
        const freshL2 = sanitizeMetaList(await idbGet(idxKey));
        nextL2Idx = buildNextL2Index(sid, freshL2, meta);
        wroteIdx = await idbSet(idxKey, nextL2Idx);
      }
      if (!wroteIdx) {
        await idbDel(itemKey);
        const entry = l1Frames.get(frameId);
        if (entry) entry.degradedToL1 = true;
        return { frameId, meta, reused: false, diffRatio: lastDiffRatio, degradedToL1: true };
      }
    } finally {
      inFlightSaveIds.delete(frameId);
    }

    if (l2KnownBytes !== null) {
      l2KnownBytes += bytes.byteLength;
    }

    let sessionBytes = 0;
    for (const m of nextL2Idx) sessionBytes += Number(m.bytes) || 0;
    if (
      nextL2Idx.length > VF_LIMITS.l2MaxFramesPerSession
      || sessionBytes > VF_LIMITS.l2MaxBytesPerSession
      || (l2KnownBytes !== null && l2KnownBytes > VF_LIMITS.l2GlobalMaxBytes)
    ) {
      await pruneVisualFrames({ now: ts });
    }

    return { frameId, meta, reused: false, diffRatio: lastDiffRatio };
  });
}

/**
 * Fetch a visual frame by ID, optionally enforcing session membership.
 * @returns {Promise<{ meta: VisualFrameMeta, bytes: Uint8Array }|null>}
 */
export async function getVisualFrame(frameId, sessionId) {
  const id = String(frameId || "").trim();
  if (!id) return null;
  const sid = sessionId != null && String(sessionId).trim() !== ""
    ? normalizeSessionId(sessionId)
    : null;

  const cached = l1Frames.get(id);
  if (cached) {
    if (sid && !(await sessionIndexContains(sid, id))) {
      return null;
    }
    touchL1(id);
    return { meta: cached.meta, bytes: cached.bytes };
  }

  if (!idbAvailable()) return null;
  const record = await idbGet(VF_ITEM_PREFIX + id);
  const meta = sanitizeMeta(record?.meta);
  const bytes = toPlainUint8Array(record?.blob);
  if (!meta || !bytes) return null;
  if (sid && !(await sessionIndexContains(sid, id))) {
    return null;
  }

  l1Frames.set(id, {
    meta,
    bytes,
    byteLength: bytes.byteLength,
    ephemeralOnly: false,
  });
  enforceL1Budget(sid || meta.sessionId);
  return { meta, bytes };
}

/**
 * Fetch a visual frame encoded as a data URL, or null if missing/unauthorized.
 */
export async function getVisualFrameDataUrl(frameId, sessionId) {
  const frame = await getVisualFrame(frameId, sessionId);
  return frame ? bytesToDataUrl(frame.bytes, frame.meta.mimeType) : null;
}

/**
 * List visual frame metadata for a session without reading any blobs.
 * @returns {Promise<VisualFrameMeta[]>}
 */
export async function listSessionVisualFrames(sessionId) {
  const sid = normalizeSessionId(sessionId);
  const l1List = l1SessionIndex.get(sid) || [];
  const l2List = idbAvailable()
    ? sanitizeMetaList(await idbGet(VF_INDEX_PREFIX + sid))
    : [];
  return mergeMetas(l1List, l2List);
}

/**
 * Sample up to `maxImages` (clamped 1..4) items evenly, preserving endpoints when limit >= 2.
 */
export function sampleEvenly(items, maxImages = 3) {
  if (!Array.isArray(items) || items.length === 0) return [];
  const raw = Number(maxImages);
  const limit = Math.max(1, Math.min(4, Math.floor(Number.isFinite(raw) ? raw : 3)));
  if (items.length <= limit) return items.slice();
  if (limit === 1) return [items[items.length - 1]];
  const out = [];
  for (let i = 0; i < limit; i += 1) {
    const idx = Math.round((i * (items.length - 1)) / (limit - 1));
    out.push(items[idx]);
  }
  return out;
}

/**
 * Query a session's visual frames with strict session isolation and even sampling.
 */
export async function querySessionVisualFrames(sessionId, {
  frameIds,
  seqRange,
  fromTs,
  toTs,
  lastSeconds,
  lastN,
  tabId,
  sourceTool,
  keyword,
  maxImages = 3,
} = {}) {
  const sid = normalizeSessionId(sessionId);
  let filteredPool = await listSessionVisualFrames(sid);

  if (tabId != null && String(tabId).trim() !== "") {
    const targetTab = Number(tabId);
    filteredPool = filteredPool.filter((m) => m.tabId != null && Number(m.tabId) === targetTab);
  }
  if (sourceTool) {
    filteredPool = filteredPool.filter((m) => m.sourceTool === sourceTool);
  }
  if (typeof keyword === "string" && keyword.trim() !== "") {
    const words = keyword.trim().toLowerCase().split(/\s+/).filter(Boolean);
    if (words.length > 0) {
      const haystacks = filteredPool.map((m) =>
        [m.url, m.title, m.label, m.sourceTool].filter(Boolean).join(" ").toLowerCase(),
      );
      const andMatches = filteredPool.filter((_, idx) =>
        words.every((w) => haystacks[idx].includes(w)),
      );
      if (andMatches.length > 0 || words.length === 1) {
        filteredPool = andMatches;
      } else {
        filteredPool = filteredPool.filter((_, idx) =>
          words.some((w) => haystacks[idx].includes(w)),
        );
      }
    }
  }

  let matched;
  const hasFrom = fromTs != null && String(fromTs).trim() !== "";
  const hasTo = toTs != null && String(toTs).trim() !== "";

  if (Array.isArray(frameIds) && frameIds.length > 0) {
    const byId = new Map(filteredPool.map((m) => [m.frameId, m]));
    const seen = new Set();
    matched = [];
    for (const rawId of frameIds) {
      const id = String(rawId || "").trim();
      if (!id || seen.has(id)) continue;
      seen.add(id);
      const meta = byId.get(id);
      if (meta) matched.push(meta);
    }
  } else if (seqRange && typeof seqRange === "object" && (seqRange.from != null || seqRange.to != null)) {
    const lo = seqRange.from != null && seqRange.from !== "" ? Number(seqRange.from) : -Infinity;
    const hi = seqRange.to != null && seqRange.to !== "" ? Number(seqRange.to) : Infinity;
    matched = filteredPool.filter((m) => m.seq >= lo && m.seq <= hi);
  } else if (hasFrom || hasTo) {
    matched = filterByTimeWindow(filteredPool, fromTs, toTs);
  } else if (Number(lastSeconds) > 0) {
    if (filteredPool.length === 0) {
      matched = [];
    } else {
      const lastTs = filteredPool[filteredPool.length - 1].capturedAt;
      const cutoff = lastTs - Number(lastSeconds) * 1000;
      matched = filteredPool.filter((m) => m.capturedAt >= cutoff);
    }
  } else if (Number(lastN) > 0) {
    const n = Math.max(1, Math.floor(Number(lastN)));
    matched = filteredPool.slice(-n);
  } else {
    matched = filteredPool;
  }

  const matchedTotal = matched.length;
  const sampled = sampleEvenly(matched, maxImages);
  const frames = [];
  const missingBlobIds = [];
  for (const meta of sampled) {
    const dataUrl = await getVisualFrameDataUrl(meta.frameId, sid);
    if (dataUrl) {
      frames.push({ meta, dataUrl, missingBlob: false });
    } else {
      frames.push({ meta, dataUrl: null, missingBlob: true });
      missingBlobIds.push(meta.frameId);
    }
  }
  return { matchedTotal, frames, missingBlobIds };
}

/**
 * Shallow-copy a session's frame index into another session without duplicating blobs.
 * @returns {Promise<VisualFrameMeta[]>}
 */
export async function copySessionVisualFrames(fromSessionId, toSessionId) {
  const fromSid = normalizeSessionId(fromSessionId);
  const toSid = normalizeSessionId(toSessionId);
  if (fromSid === toSid) {
    return listSessionVisualFrames(toSid);
  }
  return withSessionLock(toSid, async () => {
    const fromMetas = await listSessionVisualFrames(fromSid);
    const toMetas = await listSessionVisualFrames(toSid);
    const merged = mergeMetas(toMetas, fromMetas);
    l1SessionIndex.set(toSid, merged);

    let maxSeq = sessionSeq.get(toSid) || 0;
    for (const m of merged) {
      const s = Number(m?.seq) || 0;
      if (s > maxSeq) maxSeq = s;
    }
    if (maxSeq > 0) sessionSeq.set(toSid, maxSeq);

    if (idbAvailable()) {
      const l2Merged = merged.filter((m) => !isEphemeralFrame(m.frameId));
      await idbSet(VF_INDEX_PREFIX + toSid, l2Merged);
    }
    return merged;
  });
}

/**
 * Delete a session's index and remove blobs not referenced by any remaining session.
 */
export async function deleteSessionVisualFrames(sessionId) {
  const sid = normalizeSessionId(sessionId);
  const mine = new Set();
  const ephemeralMine = new Set();

  for (const m of l1SessionIndex.get(sid) || []) {
    mine.add(m.frameId);
    if (isEphemeralFrame(m.frameId)) ephemeralMine.add(m.frameId);
  }
  if (idbAvailable()) {
    const stored = sanitizeMetaList(await idbGet(VF_INDEX_PREFIX + sid));
    for (const m of stored) mine.add(m.frameId);
  }

  l1SessionIndex.delete(sid);
  sessionSeq.delete(sid);
  if (idbAvailable()) {
    await idbDel(VF_INDEX_PREFIX + sid);
  }

  const stillReferenced = new Set();
  for (const list of l1SessionIndex.values()) {
    for (const m of list) stillReferenced.add(m.frameId);
  }
  if (idbAvailable()) {
    await idbIterate(VF_INDEX_PREFIX, ({ key, value }) => {
      const otherSid = String(key).slice(VF_INDEX_PREFIX.length);
      if (otherSid === sid) return;
      for (const m of sanitizeMetaList(value)) {
        stillReferenced.add(m.frameId);
      }
    });
  }

  let deletedBlobs = 0;
  let preservedShared = 0;
  let freedL2Bytes = 0;
  const accountedL1Ids = new Set();
  const l2DeleteKeys = [];

  for (const id of mine) {
    if (stillReferenced.has(id)) {
      preservedShared += 1;
      continue;
    }
    deletedBlobs += 1;
    const cached = l1Frames.get(id);
    const l1Only = Boolean(cached?.ephemeralOnly || cached?.degradedToL1 || ephemeralMine.has(id));
    if (cached && !l1Only) {
      freedL2Bytes += cached.byteLength;
      accountedL1Ids.add(id);
    }
    l1Frames.delete(id);
    l1Thumbs.delete(id);
    if (!l1Only) {
      l2DeleteKeys.push(VF_ITEM_PREFIX + id);
    }
  }

  if (l2DeleteKeys.length > 0 && idbAvailable()) {
    if (l2KnownBytes !== null) {
      for (const key of l2DeleteKeys) {
        const id = key.slice(VF_ITEM_PREFIX.length);
        if (!accountedL1Ids.has(id)) {
          const rec = await idbGet(key);
          const len = byteLengthOf(rec?.blob);
          if (len !== null) freedL2Bytes += len;
        }
      }
    }
    const delOk = await idbDel(l2DeleteKeys);
    if (delOk && l2KnownBytes !== null) {
      l2KnownBytes = Math.max(0, l2KnownBytes - freedL2Bytes);
    } else if (!delOk) {
      l2KnownBytes = null;
    }
  }

  return { deletedBlobs, preservedShared };
}

/**
 * Four-phase L2 garbage collection & hysteresis pruning:
 * 1. Orphan blobs (0 index refs)
 * 2. TTL expiry (delegate `task_*` sessions use `delegateTtlMs`)
 * 3. Per-session count & byte caps down to `lowWaterRatio` (protecting `minKeep`)
 * 4. Global byte cap down to `lowWaterRatio` (protecting each session's `minKeep`)
 */
export async function pruneVisualFrames({
  maxBytes = VF_LIMITS.l2GlobalMaxBytes,
  now = Date.now(),
  minKeep = VF_LIMITS.minKeep,
  lowWaterRatio = VF_LIMITS.lowWaterRatio,
  maxFramesPerSession = VF_LIMITS.l2MaxFramesPerSession,
  maxBytesPerSession = VF_LIMITS.l2MaxBytesPerSession,
  ttlMs = VF_LIMITS.ttlMs,
  delegateTtlMs = VF_LIMITS.delegateTtlMs,
} = {}) {
  const result = {
    deletedExpired: 0,
    deletedOverSessionBudget: 0,
    deletedOverGlobalBudget: 0,
    deletedOrphans: 0,
    deletedBlobs: 0,
    freedBytes: 0,
    remainingBytes: 0,
  };
  if (!idbAvailable()) return result;

  /** @type {Map<string, { metas: VisualFrameMeta[], dirty: boolean, evictedIds: Set<string> }>} */
  const indexes = new Map();
  /** @type {Map<string, Set<string>>} */
  const refs = new Map();
  /** @type {Map<string, { meta: VisualFrameMeta }>} */
  const metaById = new Map();

  const idxScanOk = await idbIterate(VF_INDEX_PREFIX, ({ key, value }) => {
    const sid = String(key).slice(VF_INDEX_PREFIX.length);
    const clean = sanitizeMetaList(value);
    const corrupt = !Array.isArray(value) || clean.length !== value.length;
    const metas = mergeMetas(clean, []);
    indexes.set(sid, { metas, dirty: corrupt, evictedIds: new Set() });
    for (const meta of metas) {
      let refSet = refs.get(meta.frameId);
      if (!refSet) {
        refSet = new Set();
        refs.set(meta.frameId, refSet);
      }
      refSet.add(sid);
      if (!metaById.has(meta.frameId)) metaById.set(meta.frameId, { meta });
    }
  });
  if (!idxScanOk) return result;

  /** @type {Map<string, { bytes: number, capturedAt: number, seq: number }>} */
  const items = new Map();
  const itemScanOk = await idbIterate(VF_ITEM_PREFIX, ({ key, value }) => {
    const id = String(key).slice(VF_ITEM_PREFIX.length);
    const meta = sanitizeMeta(value?.meta);
    const blobBytes = byteLengthOf(value?.blob);
    const bytes = blobBytes !== null ? blobBytes : (meta?.bytes ?? 0);
    const fallbackMeta = metaById.get(id)?.meta;
    items.set(id, {
      bytes,
      capturedAt: meta ? meta.capturedAt : (fallbackMeta?.capturedAt ?? 0),
      seq: meta ? meta.seq : (fallbackMeta?.seq ?? 0),
    });
  });
  if (!itemScanOk) return result;

  const itemBytes = (id) => items.get(id)?.bytes ?? metaById.get(id)?.meta?.bytes ?? 0;
  const pendingDelKeys = [];

  const deleteBlobFromStore = (id, counterKey) => {
    const info = items.get(id);
    if (!info) return;
    items.delete(id);
    pendingDelKeys.push(VF_ITEM_PREFIX + id);
    result.freedBytes += info.bytes;
    result.deletedBlobs += 1;
    result[counterKey] += 1;
    removeL1IfNotEphemeral(id);
  };

  const evictFromSession = (sid, id) => {
    const rec = indexes.get(sid);
    if (!rec) return;
    const next = rec.metas.filter((m) => m.frameId !== id);
    if (next.length !== rec.metas.length) {
      rec.metas = next;
      rec.dirty = true;
      rec.evictedIds.add(id);
    }
    refs.get(id)?.delete(sid);
  };

  // Phase 1: orphan blobs (0 refs in any index; never drop in-flight saves)
  for (const id of [...items.keys()]) {
    if (inFlightSaveIds.has(id)) continue;
    const refSet = refs.get(id);
    if (!refSet || refSet.size === 0) {
      deleteBlobFromStore(id, "deletedOrphans");
    }
  }

  // Phase 2: TTL expiry
  const expiredCandidates = new Set();
  for (const [sid, rec] of indexes) {
    const sessionTtl = sid.startsWith("task_") ? delegateTtlMs : ttlMs;
    for (const meta of [...rec.metas]) {
      if (now - (Number(meta.capturedAt) || 0) > sessionTtl) {
        evictFromSession(sid, meta.frameId);
        expiredCandidates.add(meta.frameId);
      }
    }
  }
  for (const id of expiredCandidates) {
    const refSet = refs.get(id);
    if (!refSet || refSet.size === 0) {
      deleteBlobFromStore(id, "deletedExpired");
    }
  }

  // Phase 3: per-session hysteresis cap
  const keepN = Math.max(0, Math.floor(Number(minKeep) || 0));
  const targetFrames = Math.floor(maxFramesPerSession * lowWaterRatio);
  const targetBytes = Math.floor(maxBytesPerSession * lowWaterRatio);
  const sessionBudgetCandidates = new Set();

  for (const [sid, rec] of indexes) {
    const metas = rec.metas;
    let sessionBytes = 0;
    for (const m of metas) sessionBytes += itemBytes(m.frameId);
    if (metas.length <= maxFramesPerSession && sessionBytes <= maxBytesPerSession) continue;

    const protectedIds = new Set(keepN > 0 ? metas.slice(-keepN).map((m) => m.frameId) : []);
    let remainingCount = metas.length;
    for (const m of [...metas]) {
      if (remainingCount <= targetFrames && sessionBytes <= targetBytes) break;
      if (protectedIds.has(m.frameId)) continue;
      evictFromSession(sid, m.frameId);
      remainingCount -= 1;
      sessionBytes -= itemBytes(m.frameId);
      sessionBudgetCandidates.add(m.frameId);
    }
  }
  for (const id of sessionBudgetCandidates) {
    const refSet = refs.get(id);
    if (!refSet || refSet.size === 0) {
      deleteBlobFromStore(id, "deletedOverSessionBudget");
    }
  }

  // Phase 4: global byte cap hysteresis
  let totalBytes = 0;
  for (const info of items.values()) totalBytes += info.bytes;

  if (totalBytes > maxBytes) {
    const targetGlobal = Math.floor(maxBytes * lowWaterRatio);
    const globalProtected = new Set();
    if (keepN > 0) {
      for (const rec of indexes.values()) {
        for (const m of rec.metas.slice(-keepN)) {
          globalProtected.add(m.frameId);
        }
      }
    }

    const candidates = [...items.entries()].map(([id, info]) => ({
      frameId: id,
      capturedAt: info.capturedAt,
      seq: info.seq,
      bytes: info.bytes,
    })).sort(compareMetas);

    for (const cand of candidates) {
      if (totalBytes <= targetGlobal) break;
      if (globalProtected.has(cand.frameId)) continue;
      const refSet = refs.get(cand.frameId);
      if (refSet) {
        for (const sid of [...refSet]) {
          evictFromSession(sid, cand.frameId);
        }
      }
      totalBytes -= cand.bytes;
      deleteBlobFromStore(cand.frameId, "deletedOverGlobalBudget");
    }
  }

  // Flush deletions and dirty indexes
  if (pendingDelKeys.length > 0) {
    const delOk = await idbDel(pendingDelKeys);
    if (!delOk) {
      l2KnownBytes = null;
      return {
        deletedExpired: 0,
        deletedOverSessionBudget: 0,
        deletedOverGlobalBudget: 0,
        deletedOrphans: 0,
        deletedBlobs: 0,
        freedBytes: 0,
        remainingBytes: 0,
      };
    }
  }
  for (const [sid, rec] of indexes) {
    if (!rec.dirty) continue;
    if (rec.metas.length === 0) {
      await idbDel(VF_INDEX_PREFIX + sid);
    } else {
      await idbSet(
        VF_INDEX_PREFIX + sid,
        rec.metas.filter((m) => !isEphemeralFrame(m.frameId)),
      );
    }
    const l1List = l1SessionIndex.get(sid);
    if (l1List && rec.evictedIds.size > 0) {
      const nextL1 = l1List.filter(
        (m) => !rec.evictedIds.has(m.frameId) || isEphemeralFrame(m.frameId),
      );
      if (nextL1.length === 0) l1SessionIndex.delete(sid);
      else l1SessionIndex.set(sid, nextL1);
    }
  }

  result.remainingBytes = Math.max(0, totalBytes);
  l2KnownBytes = result.remainingBytes;
  return result;
}

/**
 * Clear all L1 in-memory visual frame state and reset lazy L2 byte tracking.
 */
export function clearAllMemoryVisualFrames() {
  l1Frames.clear();
  l1SessionIndex.clear();
  l1Thumbs.clear();
  sessionSeq.clear();
  sessionLocks.clear();
  l2KnownBytes = null;
}

/**
 * Delete all visual frame items and session indexes from IndexedDB and clear L1 memory.
 */
export async function clearVisualFrameStorage() {
  let deletedKeys = 0;
  let freedBytes = 0;
  if (idbAvailable()) {
    const keysToDelete = [];
    const scanOk = await idbIterate(VF_ITEM_PREFIX, ({ key, value }) => {
      keysToDelete.push(key);
      freedBytes += byteLengthOf(value?.blob) ?? (Number(value?.meta?.bytes) || 0);
    });
    if (!scanOk) freedBytes = 0;
    const indexKeys = await idbListKeys(VF_INDEX_PREFIX);
    for (const key of indexKeys) {
      keysToDelete.push(key);
    }
    if (keysToDelete.length > 0) {
      const ok = await idbDel(keysToDelete);
      if (ok) deletedKeys = keysToDelete.length;
      else freedBytes = 0;
    }
  }
  clearAllMemoryVisualFrames();
  return { deletedKeys, freedBytes };
}
