/**
 * Video-to-article frame bytes live in pagelens-data/kv.
 * Session messages keep asset: references, never image blobs.
 * Schema version stays at the existing kv store; these are new key prefixes only.
 */

import { idbDel, idbDeletePrefix, idbGet, idbIterate, idbSet } from "./idb-kv.js";

export const V2A_ASSET_PREFIX = "pl.v2a.asset.";
export const V2A_SESSION_INDEX_PREFIX = "pl.v2a.idx.";
export const V2A_JOB_CACHE_PREFIX = "pl.v2a.cache.";
export const V2A_ROOT_PREFIX = "pl.v2a.";
export const V2A_MAX_BYTES = 200 * 1024 * 1024;
export const V2A_TTL_MS = 14 * 24 * 60 * 60 * 1000;
export const V2A_ORPHAN_GRACE_MS = 60 * 60 * 1000;
export const ASSET_REF_RE = /!\[([^\]\n]*)\]\(asset:([a-zA-Z0-9_-]{4,80})(?:\s+(?:"([^"]*)"|'([^']*)'))?\)/g;
export const ARTICLE_VISUAL_CLASSES = Object.freeze([
  "diagram", "chart", "architecture", "slide", "code", "ui_demo", "formula",
  "table", "talking_head", "b_roll", "transition", "other",
]);

const ASSET_ID_RE = /^[a-zA-Z0-9_-]{4,80}$/;
const VISUAL_METADATA_FIELDS = ["visualClass", "takeaway", "screened"];

function cleanAssetId(id) {
  if (id == null) return "";
  const text = String(id).trim();
  return ASSET_ID_RE.test(text) ? text : "";
}

function makeAssetId() {
  let body = "";
  if (globalThis.crypto?.randomUUID) body = crypto.randomUUID().replace(/-/g, "");
  else body = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 12)}`;
  const id = `v2a_${body}`.replace(/[^a-zA-Z0-9_-]/g, "").slice(0, 80);
  return ASSET_ID_RE.test(id) ? id : `v2a_${Date.now().toString(36)}`;
}

function numOrNull(value) {
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
}

function byteSize(blob) {
  const size = Number(blob?.size || blob?.byteLength || 0);
  return Number.isFinite(size) && size > 0 ? size : 0;
}

function textField(value, max) {
  if (value == null) return "";
  return String(value).slice(0, max);
}

function nonNegativeNumber(value) {
  return Number.isFinite(value) && value >= 0;
}

function sanitizeVisualMetadata(src) {
  const metadata = {};
  if (ARTICLE_VISUAL_CLASSES.includes(src.visualClass)) metadata.visualClass = src.visualClass;
  if (typeof src.takeaway === "string") metadata.takeaway = src.takeaway.slice(0, 1000);
  if (typeof src.screened === "boolean") metadata.screened = src.screened;
  return metadata;
}

function assetKey(id) {
  return V2A_ASSET_PREFIX + id;
}

function indexKey(sessionId) {
  return V2A_SESSION_INDEX_PREFIX + sessionId;
}

function sessionIdOf(value) {
  if (value == null) return "";
  const text = String(value).trim();
  return text;
}

function cacheStorageKey(videoKey) {
  if (videoKey == null) return "";
  const text = String(videoKey).trim();
  if (!text) return "";
  return V2A_JOB_CACHE_PREFIX + encodeURIComponent(text).slice(0, 1500);
}

function assetRefPattern() {
  return new RegExp(ASSET_REF_RE.source, "g");
}

export function parseAssetRefs(markdown) {
  const text = typeof markdown === "string" ? markdown : "";
  const refs = [];
  for (const match of text.matchAll(assetRefPattern())) {
    refs.push({
      raw: match[0],
      caption: match[1] ?? "",
      assetId: match[2],
      timeLabel: match[3] ?? match[4] ?? "",
    });
  }
  return refs;
}

export function rewriteAssetRefs(markdown, replacer) {
  const text = typeof markdown === "string" ? markdown : "";
  if (typeof replacer !== "function") return text;
  return text.replace(assetRefPattern(), (raw, caption, assetId, quoted, singleQuoted) => {
    const next = replacer({
      raw,
      caption: caption ?? "",
      assetId,
      timeLabel: quoted ?? singleQuoted ?? "",
    });
    return next == null ? raw : String(next);
  });
}

async function readSessionIndex(sessionId) {
  if (!sessionId) return [];
  const raw = await idbGet(indexKey(sessionId));
  if (!Array.isArray(raw)) return [];
  const ids = [];
  const seen = new Set();
  for (const item of raw) {
    const id = cleanAssetId(item);
    if (!id || seen.has(id)) continue;
    seen.add(id);
    ids.push(id);
  }
  return ids;
}

async function linkAssetToSession(sessionId, assetId) {
  if (!sessionId || !assetId) return;
  const ids = await readSessionIndex(sessionId);
  if (!ids.includes(assetId)) ids.push(assetId);
  await idbSet(indexKey(sessionId), ids);
}

function copyBlob(blob) {
  if (typeof Uint8Array !== "undefined" && blob instanceof Uint8Array) return blob.slice();
  if (typeof ArrayBuffer !== "undefined" && blob instanceof ArrayBuffer) return blob.slice(0);
  return blob;
}

export async function claimSessionArticleAssets(sessionId, assetIds = []) {
  const sid = sessionIdOf(sessionId);
  if (!sid) return [];
  const claimed = [];
  const seen = new Set();
  for (const raw of assetIds) {
    const id = cleanAssetId(raw);
    if (!id || seen.has(id)) continue;
    seen.add(id);
    const record = await getArticleAsset(id);
    if (!record) continue;
    const owner = sessionIdOf(record.sessionId);
    if (owner && owner !== sid) continue;
    if (!owner) await idbSet(assetKey(id), { ...record, sessionId: sid });
    await linkAssetToSession(sid, id);
    claimed.push(id);
  }
  return claimed;
}

export async function cloneArticleAsset(asset, overrides = {}) {
  const src = asset && typeof asset === "object" ? asset : {};
  const patch = overrides && typeof overrides === "object" ? overrides : {};
  const hasNewBlob = patch.blob != null && patch.blob !== src.blob;
  return saveArticleAsset({
    sessionId: patch.sessionId ?? src.sessionId ?? "",
    videoKey: patch.videoKey ?? src.videoKey,
    tSec: patch.tSec ?? src.tSec,
    durationSec: patch.durationSec ?? src.durationSec,
    width: patch.width ?? src.width,
    height: patch.height ?? src.height,
    mime: patch.mime ?? src.mime,
    blob: copyBlob(patch.blob ?? src.blob),
    caption: patch.caption ?? src.caption,
    source: patch.source ?? src.source,
    sha256: patch.sha256 ?? (hasNewBlob ? "" : src.sha256),
    ...sanitizeVisualMetadata(hasNewBlob ? patch : { ...src, ...patch }),
  });
}

export async function saveArticleAsset(input = {}) {
  const src = input && typeof input === "object" ? input : {};
  const id = cleanAssetId(src.id) || makeAssetId();
  const previous = await idbGet(assetKey(id));
  const now = Date.now();
  const blob = src.blob ?? null;
  const record = {
    id,
    sessionId: sessionIdOf(src.sessionId),
    videoKey: textField(src.videoKey, 4000),
    tSec: numOrNull(src.tSec),
    ...(nonNegativeNumber(src.durationSec) ? { durationSec: src.durationSec } : {}),
    width: numOrNull(src.width),
    height: numOrNull(src.height),
    mime: textField(src.mime, 80),
    blob,
    caption: textField(src.caption, 2000),
    source: textField(src.source, 80),
    sha256: textField(src.sha256, 128),
    ...sanitizeVisualMetadata(src),
    bytes: byteSize(blob),
    createdAt: previous && typeof previous === "object" && Number(previous.createdAt) ? Number(previous.createdAt) : now,
    updatedAt: now,
  };
  if (await idbSet(assetKey(id), record) === false) return null;
  const stored = await getArticleAsset(id);
  if (!stored) return null;
  if (record.sessionId) await linkAssetToSession(record.sessionId, id);
  return stored;
}

export async function getArticleAsset(id) {
  const clean = cleanAssetId(id);
  if (!clean) return null;
  const record = await idbGet(assetKey(clean));
  if (!record || typeof record !== "object" || Array.isArray(record)) return null;
  return record;
}

async function freezeCachedFrame(existing) {
  const videoKey = existing?.videoKey;
  const id = existing?.id;
  if (!videoKey || !id) return true;
  const cache = await loadVideoArticleCache(videoKey);
  if (!cache?.frames.some((frame) => frame.id === id)) return true;
  const frozen = await cloneArticleAsset(existing, { source: existing.source || "cache" });
  if (!frozen?.id || frozen.id === id) return false;
  const stored = await saveVideoArticleCache(videoKey, {
    ...cache,
    frames: cache.frames.map((frame) => (frame.id === id ? { ...frame, id: frozen.id } : frame)),
  });
  if (stored) return true;
  await deleteArticleAsset(frozen.id);
  return false;
}

export async function replaceArticleAsset(id, patch = {}) {
  const existing = await getArticleAsset(id);
  if (!existing) return null;
  const src = patch && typeof patch === "object" ? patch : {};
  const replacesBlob = "blob" in src;
  if ((replacesBlob || "tSec" in src) && !await freezeCachedFrame(existing)) return null;
  const next = { ...existing, id: existing.id, updatedAt: Date.now() };
  if ("tSec" in src) next.tSec = numOrNull(src.tSec);
  if ("durationSec" in src) {
    if (nonNegativeNumber(src.durationSec)) next.durationSec = src.durationSec;
    else delete next.durationSec;
  }
  if ("width" in src) next.width = numOrNull(src.width);
  if ("height" in src) next.height = numOrNull(src.height);
  if ("mime" in src) next.mime = textField(src.mime, 80);
  if ("caption" in src) next.caption = textField(src.caption, 2000);
  if ("source" in src) next.source = textField(src.source, 80);
  if (replacesBlob || "sha256" in src) next.sha256 = textField(src.sha256, 128);
  if (replacesBlob) {
    next.blob = src.blob ?? null;
    next.bytes = byteSize(src.blob);
  }
  for (const key of VISUAL_METADATA_FIELDS) {
    if (replacesBlob || key in src) delete next[key];
  }
  Object.assign(next, sanitizeVisualMetadata(src));
  if (await idbSet(assetKey(existing.id), next) === false) return null;
  const stored = await getArticleAsset(existing.id);
  if (!stored) return null;
  if ("tSec" in src && stored.tSec !== next.tSec) return null;
  if (replacesBlob && byteSize(stored.blob) !== byteSize(next.blob)) return null;
  return stored;
}

async function unlinkAsset(assetId) {
  const updates = [];
  await idbIterate(V2A_SESSION_INDEX_PREFIX, ({ key, value }) => {
    if (!Array.isArray(value)) return;
    const ids = [];
    let changed = false;
    for (const item of value) {
      const id = cleanAssetId(item);
      if (!id) {
        changed = true;
        continue;
      }
      if (id === assetId) {
        changed = true;
        continue;
      }
      ids.push(id);
    }
    if (changed) updates.push([String(key), ids]);
  });
  for (const [key, ids] of updates) await idbSet(key, ids);
}

export async function deleteArticleAsset(id) {
  const clean = cleanAssetId(id);
  if (!clean) return false;
  const existing = await idbGet(assetKey(clean));
  await idbDel(assetKey(clean));
  await unlinkAsset(clean);
  return Boolean(existing && typeof existing === "object");
}

export async function listSessionArticleAssets(sessionId) {
  const ids = await readSessionIndex(sessionIdOf(sessionId));
  const records = [];
  for (const id of ids) {
    const record = await getArticleAsset(id);
    if (record) records.push(record);
  }
  return records;
}

export async function deleteSessionArticleAssets(sessionId) {
  const sid = sessionIdOf(sessionId);
  if (!sid) return { deleted: 0 };
  const mine = await readSessionIndex(sid);
  await idbDel(indexKey(sid));
  const still = new Set();
  await idbIterate(V2A_SESSION_INDEX_PREFIX, ({ key, value }) => {
    if (String(key) === indexKey(sid) || !Array.isArray(value)) return;
    for (const item of value) {
      const id = cleanAssetId(item);
      if (id) still.add(id);
    }
  });
  let deleted = 0;
  for (const id of mine) {
    if (still.has(id)) continue;
    const existing = await idbGet(assetKey(id));
    if (existing == null) continue;
    if (await idbDel(assetKey(id))) deleted += 1;
  }
  return { deleted };
}

export async function copySessionArticleAssets(fromSessionId, toSessionId) {
  const fromId = sessionIdOf(fromSessionId);
  const toId = sessionIdOf(toSessionId);
  if (!fromId || !toId || fromId === toId) return [];
  const source = await readSessionIndex(fromId);
  if (!source.length) return [];
  const copied = [];
  for (const id of source) {
    const record = await getArticleAsset(id);
    if (!record) {
      copied.push(id);
      continue;
    }
    const clone = await cloneArticleAsset(record, { sessionId: toId });
    copied.push(clone?.id && clone.id !== id ? clone.id : id);
  }
  await idbSet(indexKey(toId), copied);
  return copied;
}

function rewriteOwnedAssetText(text, idMap) {
  return rewriteAssetRefs(text, (ref) => {
    const next = idMap.get(ref.assetId);
    if (!next || next === ref.assetId) return null;
    return ref.raw.replace(`asset:${ref.assetId}`, `asset:${next}`);
  });
}

export async function forkSessionArticleAssets(session, fromSessionId) {
  const fromId = sessionIdOf(fromSessionId);
  const toId = sessionIdOf(session?.id);
  if (!fromId || !toId || fromId === toId) return [];
  const source = await readSessionIndex(fromId);
  const copied = await copySessionArticleAssets(fromId, toId);
  const idMap = new Map(source.map((id, index) => [id, copied[index] || id]));
  const apply = (message) => {
    if (message && typeof message.text === "string") message.text = rewriteOwnedAssetText(message.text, idMap);
  };
  for (const message of session?.messages || []) apply(message);
  for (const thread of session?.sideChats || []) {
    for (const message of thread?.messages || []) apply(message);
  }
  return copied;
}

function sanitizeOutline(outline) {
  if (outline == null) return null;
  if (typeof outline === "string") return outline.slice(0, 20000);
  if (typeof outline === "number" && Number.isFinite(outline)) return outline;
  if (typeof outline !== "object") return null;
  try {
    const json = JSON.stringify(outline, (key, value) => {
      if (key === "blob" || key === "buffer" || key === "bytes") return undefined;
      if (typeof value === "string" && value.length > 20000) return value.slice(0, 20000);
      if (typeof Blob !== "undefined" && value instanceof Blob) return undefined;
      if (value instanceof ArrayBuffer || ArrayBuffer.isView(value)) return undefined;
      return value;
    });
    if (!json || json === "null" || json.length > 100000) return null;
    return JSON.parse(json);
  } catch {
    return null;
  }
}

function cacheHash(value) {
  if (typeof value === "bigint" || Number.isSafeInteger(value)) {
    return BigInt.asUintN(64, BigInt(value)).toString(16).padStart(16, "0");
  }
  if (typeof value !== "string") return "";
  return /^(?:0x)?([\da-f]{1,16})$/i.exec(value.trim())?.[1].toLowerCase().padStart(16, "0") || "";
}

function sanitizeFrameMetrics(frame) {
  const metrics = {};
  for (const key of ["targetSec", "sharpness", "structureRatio", "edgeDensity"]) {
    if (nonNegativeNumber(frame[key])) metrics[key] = frame[key];
  }
  for (const key of ["isBlurry", "isBlackOrBlank"]) {
    if (typeof frame[key] === "boolean") metrics[key] = frame[key];
  }
  const hash = cacheHash(frame.dHash64);
  if (hash) metrics.dHash64 = hash;
  const grid = frame.blockGrid;
  if (Array.isArray(grid) && grid.length > 0 && grid.length <= 64
      && Array.from(grid).every((value) => nonNegativeNumber(value) && value <= 255)) {
    metrics.blockGrid = grid.slice();
  }
  return metrics;
}

function sanitizeFrame(frame) {
  if (!frame || typeof frame !== "object" || Array.isArray(frame)) return null;
  const rawId = frame.id == null ? "" : String(frame.id).trim().slice(0, 80);
  const id = /^[a-zA-Z0-9_-]+$/.test(rawId) ? rawId : "";
  return {
    id,
    tSec: numOrNull(frame.tSec),
    width: numOrNull(frame.width),
    height: numOrNull(frame.height),
    mime: typeof frame.mime === "string" ? frame.mime.slice(0, 80) : "",
    score: numOrNull(frame.score),
    caption: typeof frame.caption === "string" ? frame.caption.slice(0, 500) : "",
    ...sanitizeFrameMetrics(frame),
    ...sanitizeVisualMetadata(frame),
  };
}

function cacheVersionFields(version) {
  if (Number.isSafeInteger(version) && version >= 0) return { screeningVersion: version };
  if (typeof version === "string" && version.trim()) return { screeningVersion: version.trim().slice(0, 80) };
  return {};
}

export async function saveVideoArticleCache(videoKey, data = {}) {
  const key = cacheStorageKey(videoKey);
  if (!key) return null;
  const src = data && typeof data === "object" ? data : {};
  const frames = Array.isArray(src.frames) ? src.frames.map(sanitizeFrame).filter(Boolean) : [];
  const record = {
    videoKey: String(videoKey).trim(),
    updatedAt: Date.now(),
    transcriptSig: typeof src.transcriptSig === "string" ? src.transcriptSig.slice(0, 500) : "",
    durationSec: numOrNull(src.durationSec),
    ...cacheVersionFields(src.screeningVersion),
    frames,
    outline: sanitizeOutline(src.outline),
  };
  return await idbSet(key, record) ? record : null;
}

export async function loadVideoArticleCache(videoKey) {
  const key = cacheStorageKey(videoKey);
  if (!key) return null;
  const raw = await idbGet(key);
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const frames = Array.isArray(raw.frames) ? raw.frames.map(sanitizeFrame).filter(Boolean) : [];
  return {
    videoKey: typeof raw.videoKey === "string" ? raw.videoKey : String(videoKey).trim(),
    updatedAt: Number(raw.updatedAt) || 0,
    transcriptSig: typeof raw.transcriptSig === "string" ? raw.transcriptSig : "",
    durationSec: numOrNull(raw.durationSec),
    ...cacheVersionFields(raw.screeningVersion),
    frames,
    outline: sanitizeOutline(raw.outline),
  };
}

function recordBytes(record) {
  const fromBlob = byteSize(record?.blob);
  if (fromBlob > 0) return fromBlob;
  const stored = Number(record?.bytes);
  return Number.isFinite(stored) && stored > 0 ? stored : 0;
}

function assetStamp(record) {
  const updatedAt = Number(record?.updatedAt);
  if (Number.isFinite(updatedAt) && updatedAt > 0) return updatedAt;
  const createdAt = Number(record?.createdAt);
  return Number.isFinite(createdAt) ? createdAt : 0;
}

export async function pruneVideoArticleAssets({
  maxBytes = V2A_MAX_BYTES,
  ttlMs = V2A_TTL_MS,
  liveSessionIds = null,
  now = Date.now(),
} = {}) {
  const stats = { deletedExpired: 0, deletedOrphans: 0, deletedOverBudget: 0, freedBytes: 0 };
  const budget = Number.isFinite(Number(maxBytes)) ? Number(maxBytes) : V2A_MAX_BYTES;
  const ttl = Number.isFinite(Number(ttlMs)) ? Number(ttlMs) : V2A_TTL_MS;
  const clock = Number.isFinite(Number(now)) ? Number(now) : Date.now();
  const live = liveSessionIds instanceof Set ? liveSessionIds : null;

  const assets = new Map();
  await idbIterate(V2A_ASSET_PREFIX, ({ key, value }) => {
    if (!value || typeof value !== "object" || Array.isArray(value)) return;
    const id = cleanAssetId(value.id) || cleanAssetId(String(key).slice(V2A_ASSET_PREFIX.length));
    if (id) assets.set(id, value);
  });
  const indexes = [];
  await idbIterate(V2A_SESSION_INDEX_PREFIX, ({ key, value }) => {
    indexes.push({
      key: String(key),
      sessionId: String(key).slice(V2A_SESSION_INDEX_PREFIX.length),
      ids: Array.isArray(value) ? value.map((item) => cleanAssetId(item)).filter(Boolean) : [],
      dirty: false,
      drop: false,
    });
  });

  const removed = new Set();
  async function dropAsset(id, bucket) {
    if (!id || removed.has(id)) return false;
    const record = assets.get(id);
    if (!record) return false;
    const size = recordBytes(record);
    const ok = await idbDel(assetKey(id));
    if (!ok) return false;
    removed.add(id);
    assets.delete(id);
    stats[bucket] += 1;
    stats.freedBytes += size;
    for (const index of indexes) {
      if (!index.ids.includes(id)) continue;
      index.ids = index.ids.filter((item) => item !== id);
      index.dirty = true;
    }
    return true;
  }

  for (const [id, record] of [...assets.entries()]) {
    if (clock - assetStamp(record) > ttl) await dropAsset(id, "deletedExpired");
  }

  // A named live set drops indexes for sessions that are already gone.
  // Assets those indexes were the last to reference stay for one hour so a frame
  // written before the session row exists is not deleted on the same pass.
  if (live) {
    for (const index of indexes) {
      if (!live.has(index.sessionId)) index.drop = true;
    }
    const referenced = new Set();
    for (const index of indexes) {
      if (index.drop) continue;
      for (const id of index.ids) referenced.add(id);
    }
    for (const [id, record] of [...assets.entries()]) {
      if (referenced.has(id)) continue;
      if (clock - assetStamp(record) > V2A_ORPHAN_GRACE_MS) await dropAsset(id, "deletedOrphans");
    }
  }

  let total = 0;
  for (const record of assets.values()) total += recordBytes(record);
  if (total > budget) {
    const ordered = [...assets.entries()].sort((a, b) => assetStamp(a[1]) - assetStamp(b[1]) || (a[0] < b[0] ? -1 : 1));
    for (const [id, record] of ordered) {
      if (total <= budget) break;
      const size = recordBytes(record);
      if (await dropAsset(id, "deletedOverBudget")) total -= size;
    }
  }

  for (const index of indexes) {
    if (index.drop) {
      await idbDel(index.key);
      continue;
    }
    if (index.dirty) await idbSet(index.key, index.ids);
  }
  return stats;
}

export async function clearVideoArticleAssetStorage() {
  const deletedKeys = await idbDeletePrefix(V2A_ROOT_PREFIX);
  return deletedKeys;
}
