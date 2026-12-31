/**
 * Storage inspection, retention pruning, and a one-time slimming migration.
 * Large bodies stay in IndexedDB. chrome.storage.local keeps the migration stamp,
 * the session index, and sync tombstones.
 */

import { ARTIFACT_PREFIX, SESSION_INDEX_PREFIX } from "./agent/artifact-store.js";
import { VF_INDEX_PREFIX, VF_ITEM_PREFIX, VF_LIMITS, clearVisualFrameStorage as clearAllVisualFrames, pruneVisualFrames } from "./agent/visual-frame-store.js";
import { encodeAudioForStorage, isPlayableAudioBuffer } from "./audio-codec.js";
import {
  ARCHIVE_PREFIX,
  archiveKeys,
  cleanExpiredMediaArchives,
  enforceArchiveStorageBudget,
  isArchiveExpired,
  withArchiveLock,
} from "./audio-composer.js";
import { clearAllDubCache, clearVideoDubAudioCache, pruneDubCache } from "./dub-cache.js";
import { idbDel, idbDeletePrefix, idbGet, idbIterate, idbListKeys, idbSet, idbSetAll } from "./idb-kv.js";
import { INTERPRET_HOST } from "./interpret-messages.js";
import { withTombstoneLock } from "./interpret-sync.js";
import { createOffscreenDoc, offscreenDoc } from "./offscreen-doc.js";
import { ACTIVE_KEY, ACTIVE_WINDOW_PREFIX, INDEX_KEY, ITEM_PREFIX, compactTraceLog, withSessionIndexLock } from "./sessions.js";
import { V2A_ASSET_PREFIX, V2A_ROOT_PREFIX, pruneVideoArticleAssets } from "./video-article-assets.js";

export const STORAGE_MIGRATION_KEY = "pl.storage.migrationVersion";
export const STORAGE_MIGRATION_VERSION = 1;
export const STORAGE_CLEANUP_ALARM = "pagelens-storage-maintenance";
export const STORAGE_LIMITS = Object.freeze({
  maxDubCacheBytes: 250 * 1024 * 1024,
  maxArchiveBytes: 500 * 1024 * 1024,
  maxArticleAssetBytes: 200 * 1024 * 1024,
  maxVisualFrameBytes: VF_LIMITS.l2GlobalMaxBytes,
});

const DUB_PREFIX = "dub-v2:";
const INFO_PREFIX = "pl.media.info.";
const CAPTION_PREFIX = "pl.asr.item.";
const TOMBSTONE_KEY = "plSyncTombstones";
const MAX_ESTIMATE_DEPTH = 32;
const WAV_COMPRESS_MIN_BYTES = 256 * 1024;
const MIGRATION_BOOT_DELAY_MS = 5000;
const ORPHAN_ARTIFACT_GRACE_MS = 60 * 60 * 1000;
const STORAGE_CLEANUP_RETRY_ALARM = `${STORAGE_CLEANUP_ALARM}-retry`;
const RETRY_MINUTES = 15;
const MIGRATION_RETRY_KEY = "pl.storage.migrationRetry";
const MAX_MIGRATION_RETRY_MS = 24 * 60 * 60 * 1000;

const alarmRegistries = new WeakSet();
let migrationTimer = null;
let inFlightMigration = null;
let migrationRetryFallback = null;

export function estimateValueBytes(value) {
  return bytesOf(value, new WeakSet(), 0);
}

function bytesOf(value, seen, depth) {
  if (value == null) return 0;
  const type = typeof value;
  if (type === "string") return value.length * 2;
  if (type === "number" || type === "boolean" || type === "bigint") return 8;
  if (type !== "object") return 0;
  if (depth > MAX_ESTIMATE_DEPTH) return 0;
  if (seen.has(value)) return 0;
  seen.add(value);

  if (value instanceof ArrayBuffer) return value.byteLength || 0;
  if (ArrayBuffer.isView(value)) return value.byteLength || 0;
  if (typeof Blob !== "undefined" && value instanceof Blob) return value.size || 0;
  if (value instanceof Date) return 8;
  if (Array.isArray(value)) {
    let sum = 0;
    for (const item of value) sum += bytesOf(item, seen, depth + 1);
    return sum;
  }
  const proto = Object.getPrototypeOf(value);
  if (proto !== Object.prototype && proto !== null) return 0;

  let sum = 0;
  for (const key of Object.keys(value)) {
    sum += key.length * 2;
    sum += bytesOf(value[key], seen, depth + 1);
  }
  return sum;
}

function chromeLocal() {
  return globalThis.chrome?.storage?.local;
}

async function readChromeStorageBytes() {
  const local = chromeLocal();
  if (typeof local?.getBytesInUse !== "function") return 0;
  try {
    const value = await new Promise((resolve, reject) => {
      let settled = false;
      const finish = (n) => {
        if (settled) return;
        settled = true;
        resolve(n);
      };
      let ret;
      try {
        ret = local.getBytesInUse(null, finish);
      } catch (error) {
        reject(error);
        return;
      }
      if (ret && typeof ret.then === "function") ret.then(finish, reject);
      else if (typeof ret === "number") finish(ret);
      else if (local.getBytesInUse.length < 2) finish(0);
    });
    const n = Number(value);
    return Number.isFinite(n) && n > 0 ? n : 0;
  } catch {
    return 0;
  }
}

function infoKey(videoId) {
  return archiveKeys(videoId)[1];
}

function bufferBytes(buf) {
  if (!buf) return 0;
  if (buf instanceof ArrayBuffer) return buf.byteLength || 0;
  if (ArrayBuffer.isView(buf)) return buf.byteLength || 0;
  if (typeof Blob !== "undefined" && buf instanceof Blob) return buf.size || 0;
  return 0;
}

function nonEmpty(list) {
  return Array.isArray(list) && list.length > 0;
}

function dubEntryHasAudio(entry) {
  const item = entry?.value;
  return Boolean(
    item?.blob || item?.blobBuffer || item?.backgroundBlob || item?.backgroundBuffer
    || item?.audioRefKey || item?.__dubAudioRef,
  );
}

function hasValidCompactMapping(record) {
  if (!nonEmpty(record?.compactCues) || !nonEmpty(record?.lines)) return false;
  if (record.compactCues.length !== record.lines.length) return false;
  const cueById = new Map();
  for (const cue of record.compactCues) {
    if (cue?.id != null) cueById.set(String(cue.id), cue);
  }
  for (let i = 0; i < record.lines.length; i += 1) {
    const line = record.lines[i];
    const cue = (line?.id != null ? cueById.get(String(line.id)) : null) || record.compactCues[i];
    if (!line || !cue) return false;
    const start = Number(line.start);
    const cStart = Number(cue.compactStart);
    const cEnd = Number(cue.compactEnd);
    if (!Number.isFinite(start) || !Number.isFinite(cStart) || !Number.isFinite(cEnd) || cEnd <= cStart) {
      return false;
    }
  }
  return true;
}

function hasPlayableArchiveAudio(record) {
  if (!record || typeof record !== "object") return false;
  const aSize = bufferBytes(record.audioBuffer);
  const cSize = bufferBytes(record.compactAudioBuffer);
  if (aSize > 100 && isPlayableAudioBuffer(record.audioBuffer)) return true;
  if (cSize > 100 && isPlayableAudioBuffer(record.compactAudioBuffer)) return true;
  return false;
}

function isLegacyDualTrack(record) {
  return record?.complete === true
    && bufferBytes(record?.audioBuffer) > 0
    && bufferBytes(record?.compactAudioBuffer) > 100
    && isPlayableAudioBuffer(record.compactAudioBuffer)
    && hasValidCompactMapping(record);
}

function archiveInfoOf(record) {
  const audioSize = bufferBytes(record.audioBuffer);
  const compactSize = bufferBytes(record.compactAudioBuffer);
  const subtitleOnly = record.timelineMode === "subtitle-only" && nonEmpty(record.lines);
  const hasFallbackVoice = Array.isArray(record.lines) && record.lines.some((line) => Boolean(line?.fallbackVoice));
  return {
    id: record.videoId,
    url: record.url || "",
    title: record.title || "",
    added: record.createdAt || 0,
    expireAt: record.expireAt,
    complete: record.complete !== false,
    processingVersion: record.processingVersion ?? null,
    hasFallbackVoice,
    status: "ready",
    playable: Boolean((audioSize > 100 || compactSize > 100 || subtitleOnly) && record.complete !== false),
    byteLength: audioSize + compactSize,
    timelineMode: record.timelineMode || "direct",
    hasAudio: record.hasAudio ?? audioSize > 100,
    hasCompactAudio: record.hasCompactAudio ?? compactSize > 100,
    audioMime: record.audioMime || null,
    compactAudioMime: record.compactAudioMime || null,
  };
}

async function sumPrefix(prefix, pred) {
  let bytes = 0;
  let count = 0;
  const ok = await idbIterate(prefix, ({ key, value }) => {
    const id = String(key);
    if (prefix && !id.startsWith(prefix)) return;
    if (pred && !pred(value, id)) return;
    bytes += estimateValueBytes(value);
    count += 1;
  });
  return { bytes, count, ok };
}

async function listKeys(prefix) {
  const keys = await idbListKeys(prefix, { throwOnError: true });
  if (!Array.isArray(keys)) throw new Error(`indexedDB key scan failed: ${prefix || "*"}`);
  return keys.map(String).filter((id) => !prefix || id.startsWith(prefix));
}

export async function inspectStorageUsage() {
  const stats = {
    totalBytes: 0,
    dubCacheBytes: 0,
    dubCacheCount: 0,
    archiveBytes: 0,
    archiveCount: 0,
    sessionBytes: 0,
    sessionCount: 0,
    articleAssetBytes: 0,
    articleAssetCount: 0,
    visualFrameBytes: 0,
    visualFrameCount: 0,
    otherBytes: 0,
    otherCount: 0,
    chromeStorageBytes: 0,
  };
  await idbIterate("", ({ key, value }) => {
    const id = String(key);
    const bytes = estimateValueBytes(value);
    if (id.startsWith(DUB_PREFIX)) {
      stats.dubCacheBytes += bytes;
      stats.dubCacheCount += 1;
    } else if (id.startsWith(ARCHIVE_PREFIX) || id.startsWith(INFO_PREFIX)) {
      stats.archiveBytes += bytes;
      if (id.startsWith(ARCHIVE_PREFIX)) stats.archiveCount += 1;
    } else if (id.startsWith(ITEM_PREFIX)) {
      stats.sessionBytes += bytes;
      stats.sessionCount += 1;
    } else if (id.startsWith(V2A_ROOT_PREFIX)) {
      stats.articleAssetBytes += bytes;
      if (id.startsWith(V2A_ASSET_PREFIX)) stats.articleAssetCount += 1;
    } else if (id.startsWith(VF_ITEM_PREFIX) || id.startsWith(VF_INDEX_PREFIX)) {
      stats.visualFrameBytes += bytes;
      if (id.startsWith(VF_ITEM_PREFIX)) stats.visualFrameCount += 1;
    } else {
      stats.otherBytes += bytes;
      stats.otherCount += 1;
    }
  });
  stats.chromeStorageBytes = await readChromeStorageBytes();
  stats.totalBytes = stats.dubCacheBytes + stats.archiveBytes + stats.sessionBytes
    + stats.articleAssetBytes + stats.visualFrameBytes + stats.otherBytes + stats.chromeStorageBytes;
  return stats;
}

export async function clearDubCacheStorage() {
  const scanned = await sumPrefix(DUB_PREFIX);
  const deletedKeys = await clearAllDubCache();
  return { deletedKeys, freedBytes: deletedKeys ? scanned.bytes : 0 };
}

export async function clearMediaArchiveStorage() {
  const archives = await sumPrefix(ARCHIVE_PREFIX);
  const infos = await sumPrefix(INFO_PREFIX);
  const deletedArchives = await idbDeletePrefix(ARCHIVE_PREFIX);
  const deletedInfos = await idbDeletePrefix(INFO_PREFIX);
  return {
    deletedKeys: deletedArchives + deletedInfos,
    freedBytes: (deletedArchives ? archives.bytes : 0) + (deletedInfos ? infos.bytes : 0),
  };
}

export async function clearArticleAssetStorage() {
  const scanned = await sumPrefix(V2A_ROOT_PREFIX);
  const deletedKeys = await idbDeletePrefix(V2A_ROOT_PREFIX);
  return { deletedKeys, freedBytes: deletedKeys ? scanned.bytes : 0 };
}

export async function clearVisualFrameStorage() {
  const items = await sumPrefix(VF_ITEM_PREFIX);
  const indexes = await sumPrefix(VF_INDEX_PREFIX);
  const cleared = await clearAllVisualFrames();
  const deletedKeys = Number(cleared?.deletedKeys ?? cleared) || 0;
  return {
    deletedKeys,
    freedBytes: deletedKeys ? items.bytes + indexes.bytes : 0,
  };
}

export async function pruneOversizedStorage({
  maxDubCacheBytes = STORAGE_LIMITS.maxDubCacheBytes,
  maxArchiveBytes = STORAGE_LIMITS.maxArchiveBytes,
  maxArticleAssetBytes = STORAGE_LIMITS.maxArticleAssetBytes,
  maxVisualFrameBytes = STORAGE_LIMITS.maxVisualFrameBytes,
  measureFreed = true,
} = {}) {
  const before = measureFreed ? await inspectStorageUsage() : null;
  const expired = await cleanExpiredMediaArchives();
  const dub = await pruneDubCache({ maxBytes: maxDubCacheBytes });
  const pruned = await enforceArchiveStorageBudget(maxArchiveBytes);
  const article = await pruneVideoArticleAssets({ maxBytes: maxArticleAssetBytes });
  const visual = await pruneVisualFrames({ maxBytes: maxVisualFrameBytes });
  const orphanStats = { deletedOrphanArtifacts: 0, freedBytes: 0 };
  if (typeof chromeLocal()?.get === "function") {
    try {
      await deleteOrphanArtifacts(orphanStats, { graceMs: ORPHAN_ARTIFACT_GRACE_MS });
    } catch {
      // Periodic cleanup is best-effort for orphan artifacts if storage.local is unavailable.
    }
  }
  let delta = 0;
  if (before) {
    const after = await inspectStorageUsage();
    delta = before.dubCacheBytes + before.archiveBytes + before.articleAssetBytes + before.visualFrameBytes
      - after.dubCacheBytes - after.archiveBytes - after.articleAssetBytes - after.visualFrameBytes;
  }
  const prunedArticleAssets = (Number(article?.deletedExpired) || 0)
    + (Number(article?.deletedOrphans) || 0)
    + (Number(article?.deletedOverBudget) || 0);
  return {
    expiredArchives: Array.isArray(expired) ? expired.length : 0,
    prunedArchives: Array.isArray(pruned) ? pruned.length : 0,
    prunedDubKeys: (Number(dub?.deletedExpired) || 0) + (Number(dub?.deletedOverBudget) || 0),
    prunedArticleAssets,
    prunedVisualFrames: Number(visual?.deletedBlobs) || 0,
    deletedOrphanArtifacts: orphanStats.deletedOrphanArtifacts,
    freedBytes: Math.max(
      delta,
      (Number(dub?.freedBytes) || 0) + (Number(article?.freedBytes) || 0) + (Number(visual?.freedBytes) || 0) + orphanStats.freedBytes,
    ),
  };
}

function freshMigrationStats() {
  return {
    skipped: false,
    version: STORAGE_MIGRATION_VERSION,
    deletedDubAudioKeys: 0,
    slimmedArchives: 0,
    compactedSessions: 0,
    deletedOrphanArtifacts: 0,
    freedBytes: 0,
  };
}

async function stampMigration() {
  const local = chromeLocal();
  if (typeof local?.set !== "function") throw new Error("chrome.storage.local unavailable");
  await local.set({ [STORAGE_MIGRATION_KEY]: STORAGE_MIGRATION_VERSION, [MIGRATION_RETRY_KEY]: null });
  migrationRetryFallback = null;
  await idbDel(MIGRATION_RETRY_KEY);
}

async function recordMigrationFailure(previous) {
  const migrationFailedAttempts = Math.min((previous?.migrationFailedAttempts || 0) + 1, 8);
  const delay = Math.min(RETRY_MINUTES * 60_000 * 2 ** (migrationFailedAttempts - 1), MAX_MIGRATION_RETRY_MS);
  const retry = { version: STORAGE_MIGRATION_VERSION, migrationFailedAttempts, retryAt: Date.now() + delay };
  const local = chromeLocal();
  try {
    if (typeof local?.set !== "function") throw new Error("chrome.storage.local unavailable");
    await local.set({ [MIGRATION_RETRY_KEY]: retry });
  } catch {
    if (!await idbSet(MIGRATION_RETRY_KEY, retry)) migrationRetryFallback = retry;
  }
}

async function slimDubAudio(stats) {
  const completed = new Set();
  for (const key of await listKeys(ARCHIVE_PREFIX)) {
    const value = await idbGet(key);
    // Sentence audio is disposable only when a current archive preserves playable audio.
    if (value?.complete !== true || isArchiveExpired(value.expireAt) || !hasPlayableArchiveAudio(value)) continue;
    const videoId = key.slice(ARCHIVE_PREFIX.length);
    if (videoId) completed.add(videoId);
  }
  for (const videoId of completed) {
    const prefix = `${DUB_PREFIX}video:${encodeURIComponent(videoId)}:`;
    const scanned = await sumPrefix(prefix, (entry) => dubEntryHasAudio(entry));
    const deleted = Number(await clearVideoDubAudioCache(videoId)) || 0;
    stats.deletedDubAudioKeys += deleted;
    if (deleted) stats.freedBytes += scanned.bytes;
  }
  const pruned = await pruneDubCache({ maxBytes: STORAGE_LIMITS.maxDubCacheBytes });
  stats.deletedDubAudioKeys += (Number(pruned?.deletedExpired) || 0) + (Number(pruned?.deletedOverBudget) || 0);
  stats.freedBytes += Number(pruned?.freedBytes) || 0;
}

async function looksLikeWav(buf) {
  let bytes = null;
  if (buf instanceof ArrayBuffer) {
    if (buf.byteLength < 12) return false;
    bytes = new Uint8Array(buf, 0, 12);
  } else if (ArrayBuffer.isView(buf)) {
    if (buf.byteLength < 12) return false;
    bytes = new Uint8Array(buf.buffer, buf.byteOffset, 12);
  } else if (typeof Blob !== "undefined" && buf instanceof Blob) {
    if (buf.size < 12) return false;
    bytes = new Uint8Array(await buf.slice(0, 12).arrayBuffer());
  }
  if (!bytes || bytes.byteLength < 12) return false;
  return bytes[0] === 0x52 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x46
    && bytes[8] === 0x57 && bytes[9] === 0x41 && bytes[10] === 0x56 && bytes[11] === 0x45;
}

function webCodecsAvailable() {
  return typeof globalThis.AudioEncoder === "function" && typeof globalThis.AudioData === "function";
}

function asArrayBuffer(buf) {
  if (buf instanceof ArrayBuffer) return buf;
  if (ArrayBuffer.isView(buf)) return buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength);
  return null;
}

async function maybeCompressField(record, bufferField, mimeField) {
  const raw = record[bufferField];
  if (!(bufferBytes(raw) > WAV_COMPRESS_MIN_BYTES)) return false;
  if (!(await looksLikeWav(raw))) return false;
  if (!webCodecsAvailable()) return false;
  const encoded = await encodeAudioForStorage(asArrayBuffer(raw) || raw);
  if (!encoded?.compressed || !encoded.buffer) return false;
  record[bufferField] = encoded.buffer;
  record[mimeField] = encoded.mime || "audio/ogg; codecs=opus";
  return true;
}

async function slimArchives(stats, failureState) {
  for (const key of await listKeys(ARCHIVE_PREFIX)) {
    const videoId = key.slice(ARCHIVE_PREFIX.length);
    if (!videoId) continue;
    const initial = await idbGet(key);
    if (!initial || typeof initial !== "object") continue;
    if (isArchiveExpired(initial.expireAt)) {
      await withArchiveLock(videoId, async () => {
        const latest = await idbGet(key);
        if (!latest || !isArchiveExpired(latest.expireAt)) return;
        const info = await idbGet(infoKey(videoId));
        const freed = estimateValueBytes(latest) + estimateValueBytes(info);
        if (await idbDel(archiveKeys(videoId))) stats.freedBytes += freed;
        else failureState.failed = true;
      });
      continue;
    }
    const dualTrack = isLegacyDualTrack(initial);
    const candidate = dualTrack
      ? {
          ...initial,
          videoId: initial.videoId || videoId,
          audioBuffer: null,
          audioMime: null,
          timelineMode: "compact-mapped",
        }
      : { ...initial, videoId: initial.videoId || videoId };
    if (dualTrack && "audioBlob" in initial) candidate.audioBlob = null;
    const compressedCompact = await maybeCompressField(candidate, "compactAudioBuffer", "compactAudioMime");
    const compressedAudio = !dualTrack && await maybeCompressField(candidate, "audioBuffer", "audioMime");
    if (!dualTrack && !compressedCompact && !compressedAudio) continue;

    await withArchiveLock(videoId, async () => {
      const latest = await idbGet(key);
      // Do not overwrite if a newer archive was written concurrently while we encoded.
      if (!latest || latest.createdAt !== initial.createdAt || latest.expireAt !== initial.expireAt) return;
      const info = await idbGet(infoKey(videoId));
      const before = estimateValueBytes(latest) + estimateValueBytes(info);
      const compactSize = bufferBytes(candidate.compactAudioBuffer);
      const audioSize = bufferBytes(candidate.audioBuffer);
      candidate.byteLength = compactSize + audioSize;
      candidate.hasCompactAudio = compactSize > 100;
      candidate.hasAudio = audioSize > 100
        || Boolean(candidate.timelineMode === "compact-mapped" && candidate.hasCompactAudio && nonEmpty(candidate.lines) && nonEmpty(candidate.compactCues));
      const prev = info && typeof info === "object" && !Array.isArray(info) ? { ...info } : {};
      delete prev.audioBuffer;
      delete prev.compactAudioBuffer;
      delete prev.audioBlob;
      delete prev.compactAudioBlob;
      delete prev.lines;
      delete prev.cues;
      delete prev.compactCues;
      const nextInfo = { ...prev, ...archiveInfoOf(candidate) };
      const after = estimateValueBytes(candidate) + estimateValueBytes(nextInfo);
      if (await idbSetAll({ [key]: candidate, [infoKey(videoId)]: nextInfo })) {
        stats.slimmedArchives += 1;
        stats.freedBytes += Math.max(0, before - after);
      } else {
        failureState.failed = true;
      }
    });
  }
  await enforceArchiveStorageBudget(STORAGE_LIMITS.maxArchiveBytes);
}

async function slimSessions(stats, failureState) {
  for (const key of await listKeys(ITEM_PREFIX)) {
    await withSessionIndexLock(async () => {
      const value = await idbGet(key);
      if (!value || typeof value !== "object" || !Array.isArray(value.messages)) return;
      let changed = false;
      const messages = value.messages.map((message) => {
        if (!message || typeof message !== "object" || message.traceLog == null) return message;
        const compacted = compactTraceLog(message.traceLog);
        if (!(estimateValueBytes(compacted) < estimateValueBytes(message.traceLog))) return message;
        changed = true;
        return { ...message, traceLog: compacted };
      });
      if (!changed) return;
      const next = { ...value, messages };
      const before = estimateValueBytes(value);
      const after = estimateValueBytes(next);
      if (!(after < before)) return;
      if (await idbSet(key, next)) {
        stats.compactedSessions += 1;
        stats.freedBytes += before - after;
      } else {
        failureState.failed = true;
      }
    });
  }
}

async function listArtifacts() {
  const indexes = [];
  const arts = [];
  const ok = await idbIterate(ARTIFACT_PREFIX, ({ key, value }) => {
    const id = String(key);
    if (id.startsWith(SESSION_INDEX_PREFIX)) {
      indexes.push({
        key: id,
        sid: id.slice(SESSION_INDEX_PREFIX.length),
        handles: Array.isArray(value) ? value.filter((h) => h != null && h !== "").map((h) => String(h)) : [],
        bytes: estimateValueBytes(value),
      });
    } else if (id.startsWith(ARTIFACT_PREFIX)) {
      arts.push({
        key: id,
        handle: id.slice(ARTIFACT_PREFIX.length),
        createdAt: Number(value?.manifest?.createdAt) || 0,
        bytes: estimateValueBytes(value),
      });
    }
  });
  if (!ok) throw new Error("indexedDB scan failed: pl.art.");
  return { indexes, arts };
}

async function deleteOrphanArtifacts(stats, { graceMs = ORPHAN_ARTIFACT_GRACE_MS } = {}) {
  const local = chromeLocal();
  if (typeof local?.get !== "function") throw new Error("chrome.storage.local unavailable");
  const allLocal = await local.get(null);
  const index = allLocal?.[INDEX_KEY];
  const live = new Set();
  if (Array.isArray(index)) {
    for (const item of index) {
      if (typeof item === "string" && item) live.add(item);
      else if (item && typeof item === "object" && item.id != null && String(item.id)) live.add(String(item.id));
    }
  }
  if (typeof allLocal?.[ACTIVE_KEY] === "string" && allLocal[ACTIVE_KEY]) live.add(allLocal[ACTIVE_KEY]);
  for (const [k, v] of Object.entries(allLocal || {})) {
    if (k.startsWith(ACTIVE_WINDOW_PREFIX) && typeof v === "string" && v) live.add(v);
  }
  for (const key of await listKeys(ITEM_PREFIX)) {
    const sid = key.slice(ITEM_PREFIX.length);
    if (sid) live.add(sid);
  }
  const { indexes, arts } = await listArtifacts();
  const now = Date.now();
  const artByHandle = new Map(arts.map((art) => [art.handle, art]));
  const liveHandles = new Set();
  for (const idx of indexes) {
    const hasRecentHandle = graceMs > 0 && idx.handles.some((h) => {
      const createdAt = artByHandle.get(h)?.createdAt || 0;
      return createdAt > 0 && now - createdAt < graceMs;
    });
    if (!live.has(idx.sid) && !hasRecentHandle) continue;
    live.add(idx.sid);
    for (const handle of idx.handles) liveHandles.add(handle);
  }
  const doomed = new Set();
  const bytes = new Map();
  for (const idx of indexes) {
    bytes.set(idx.key, idx.bytes);
    if (!live.has(idx.sid)) doomed.add(idx.key);
  }
  for (const art of arts) {
    bytes.set(art.key, art.bytes);
    const recent = graceMs > 0 && art.createdAt > 0 && now - art.createdAt < graceMs;
    if (!liveHandles.has(art.handle) && !recent) doomed.add(art.key);
  }
  if (!doomed.size) return;
  const keys = [...doomed];
  let freed = 0;
  for (const key of keys) freed += bytes.get(key) || 0;
  if (await idbDel(keys)) {
    stats.deletedOrphanArtifacts += keys.length;
    stats.freedBytes += freed;
  }
}

async function stripLegacyTombstones(stats) {
  const local = chromeLocal();
  if (typeof local?.get !== "function" || typeof local?.set !== "function") {
    throw new Error("chrome.storage.local unavailable");
  }
  await withTombstoneLock(async () => {
    const data = await local.get(TOMBSTONE_KEY);
    const raw = data?.[TOMBSTONE_KEY];
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return;
    const next = {};
    let changed = false;
    for (const [key, value] of Object.entries(raw)) {
      if (key === "ttsRef" || key.startsWith(CAPTION_PREFIX)) next[key] = value;
      else changed = true;
    }
    if (!changed) return;
    const freed = Math.max(0, estimateValueBytes(raw) - estimateValueBytes(next));
    await local.set({ [TOMBSTONE_KEY]: next });
    stats.freedBytes += freed;
  });
}

async function executeStorageMigration({ force = false, orphanGraceMs = ORPHAN_ARTIFACT_GRACE_MS } = {}) {
  const state = await chromeLocal()?.get?.([STORAGE_MIGRATION_KEY, MIGRATION_RETRY_KEY]);
  if (!force && Number(state?.[STORAGE_MIGRATION_KEY]) >= STORAGE_MIGRATION_VERSION) {
    return { skipped: true, version: STORAGE_MIGRATION_VERSION };
  }
  let retry;
  for (const entry of [state?.[MIGRATION_RETRY_KEY], await idbGet(MIGRATION_RETRY_KEY), migrationRetryFallback]) {
    if (entry?.version === STORAGE_MIGRATION_VERSION && (!retry || entry.retryAt > retry.retryAt)) retry = entry;
  }
  if (!force && retry?.retryAt > Date.now()) {
    return { skipped: true, version: STORAGE_MIGRATION_VERSION, retryAt: retry.retryAt };
  }
  const stats = freshMigrationStats();
  const failureState = { failed: false };
  try {
    await slimDubAudio(stats);
    await slimArchives(stats, failureState);
    await slimSessions(stats, failureState);
    await deleteOrphanArtifacts(stats, { graceMs: orphanGraceMs });
    await stripLegacyTombstones(stats);
    if (!failureState.failed) await stampMigration();
  } catch (error) {
    await recordMigrationFailure(retry);
    throw error;
  }
  if (failureState.failed) {
    await recordMigrationFailure(retry);
    return { ...stats, incomplete: true };
  }
  return stats;
}

export async function runStorageMigrationOnce({ force = false, orphanGraceMs = ORPHAN_ARTIFACT_GRACE_MS } = {}) {
  if (inFlightMigration) return inFlightMigration;
  const run = async () => {
    if (globalThis.navigator?.locks?.request) {
      return globalThis.navigator.locks.request("pl.storage.migration", () => executeStorageMigration({ force, orphanGraceMs }));
    }
    return executeStorageMigration({ force, orphanGraceMs });
  };
  const promise = run().finally(() => {
    if (inFlightMigration === promise) inFlightMigration = null;
  });
  inFlightMigration = promise;
  return promise;
}

async function onStorageAlarm(chromeApi, host) {
  if (await host.exists().catch(() => false)) {
    const status = await Promise.resolve().then(() =>
      chromeApi.runtime.sendMessage({ type: INTERPRET_HOST, op: "busy" })).catch(() => null);
    if (!status?.ok || status.busy) {
      await chromeApi.alarms.create(STORAGE_CLEANUP_RETRY_ALARM, { delayInMinutes: RETRY_MINUTES });
      return;
    }
  }
  await pruneOversizedStorage({ measureFreed: false });
}

async function readExistingAlarm(alarms, name) {
  if (typeof alarms?.get !== "function") return null;
  try {
    return await new Promise((resolve) => {
      let settled = false;
      const done = (val) => {
        if (settled) return;
        settled = true;
        resolve(val || null);
      };
      const ret = alarms.get(name, done);
      if (ret && typeof ret.then === "function") ret.then(done, () => done(null));
      else if (ret !== undefined) done(ret);
      else if (alarms.get.length < 2) done(null);
    });
  } catch {
    return null;
  }
}

export function installStorageMaintenanceAlarm({ chromeApi = globalThis.chrome } = {}) {
  const alarms = chromeApi?.alarms;
  let installed = false;
  if (typeof alarms?.create === "function") {
    installed = true;
    const ensure = () => {
      try { alarms.create(STORAGE_CLEANUP_ALARM, { periodInMinutes: 360 }); } catch { /* best-effort */ }
    };
    if (typeof alarms.get === "function") {
      // Preserve an existing alarm's schedule across service-worker restarts.
      void readExistingAlarm(alarms, STORAGE_CLEANUP_ALARM).then((existing) => {
        if (!existing) ensure();
      });
    } else {
      ensure();
    }
  }
  const registry = alarms?.onAlarm;
  if (registry && !alarmRegistries.has(registry) && typeof registry.addListener === "function") {
    const host = chromeApi === globalThis.chrome ? offscreenDoc : createOffscreenDoc({ chromeApi });
    let cleaning = false;
    registry.addListener(alarm => {
      if (cleaning || (alarm?.name !== STORAGE_CLEANUP_ALARM && alarm?.name !== STORAGE_CLEANUP_RETRY_ALARM)) return;
      cleaning = true;
      void onStorageAlarm(chromeApi, host).catch(() => {}).finally(() => { cleaning = false; });
    });
    alarmRegistries.add(registry);
  }
  if (!migrationTimer) {
    migrationTimer = setTimeout(() => {
      void runStorageMigrationOnce().catch(() => {});
    }, MIGRATION_BOOT_DELAY_MS);
    migrationTimer.unref?.();
  }
  return { installed };
}
