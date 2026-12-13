import { idbGet, idbSet, idbDel, idbIterate, idbDeletePrefix, idbListKeys } from './idb-kv.js';
import { encodeAudioForStorage, isValidAudioHeader } from './audio-codec.js';
const PREFIX = 'dub-v2:';
const LRU_KEY = PREFIX + '__lru__';
const TTL = 7 * 86400000;
const LRU_FLUSH_DELAY = 15000;
export const DEFAULT_DUB_CACHE_MAX_BYTES = 250 * 1024 * 1024;
const pendingLruTouches = new Map();
let lruDb;
let lruFlushTimer;
let lruClock = 0;
let lruQueue = Promise.resolve();

function withLruLock(action) {
  if (globalThis.navigator?.locks?.request) {
    return globalThis.navigator.locks.request(LRU_KEY, action);
  }
  const next = lruQueue.then(action, action);
  lruQueue = next.catch(() => {});
  return next;
}

function nextLruStamp() {
  const now = Date.now();
  lruClock = now > lruClock ? now : lruClock + 1;
  return lruClock;
}

async function readLruMap() {
  const raw = await idbGet(LRU_KEY);
  return raw && typeof raw === 'object' && !Array.isArray(raw) ? { ...raw } : {};
}

function cancelLruFlush() {
  clearTimeout(lruFlushTimer);
  lruFlushTimer = undefined;
}

function currentLruDb() {
  if (lruDb !== globalThis.indexedDB) {
    lruDb = globalThis.indexedDB;
    pendingLruTouches.clear();
    cancelLruFlush();
  }
  return lruDb;
}

function scheduleLruFlush() {
  if (lruFlushTimer !== undefined || !pendingLruTouches.size) return;
  lruFlushTimer = setTimeout(() => { void flushDubCacheLru(); }, LRU_FLUSH_DELAY);
  lruFlushTimer.unref?.();
}

function touchLruKey(db, key, bytes, lastUsedAt = nextLruStamp()) {
  if (db !== currentLruDb() || !key || key === LRU_KEY || !(bytes > 0)) return;
  if (pendingLruTouches.get(key)?.lastUsedAt > lastUsedAt) return;
  const touch = { lastUsedAt, bytes };
  pendingLruTouches.set(key, touch);
  scheduleLruFlush();
  return touch;
}

function forgetLruTouch(key, touch) {
  if (touch && pendingLruTouches.get(key) === touch) {
    pendingLruTouches.delete(key);
    if (!pendingLruTouches.size) cancelLruFlush();
  }
}

export async function flushDubCacheLru() {
  const db = currentLruDb();
  cancelLruFlush();
  if (!pendingLruTouches.size) return;
  try {
    await withLruLock(async () => {
      if (db !== currentLruDb() || !pendingLruTouches.size) return;
      const batch = new Map(pendingLruTouches);
      // Another extension context may have cleared records while these touches were pending.
      // Read keys only, so checking the batch never deserializes the cached audio.
      const liveKeys = new Set(await idbListKeys(PREFIX, { throwOnError: true }));
      if (db !== currentLruDb()) return;
      for (const [key, touch] of batch) {
        if (!String(key).startsWith(PREFIX) || liveKeys.has(key)) continue;
        batch.delete(key);
        forgetLruTouch(key, touch);
      }
      if (!batch.size) return;
      const map = await readLruMap();
      if (db !== currentLruDb()) return;
      for (const [key, { lastUsedAt }] of batch) {
        map[key] = Math.max(Number(map[key]) || 0, lastUsedAt);
      }
      if (!await idbSet(LRU_KEY, map)) return;
      for (const [key, touch] of batch) {
        if (pendingLruTouches.get(key) === touch) pendingLruTouches.delete(key);
      }
    });
  } catch { /* The next flush can retry. */ }
  if (pendingLruTouches.size) scheduleLruFlush();
}

// Called under the LRU lock after the audio records have been removed.
async function dropLruKeys(keys, map) {
  if (!keys.length) return;
  for (const key of keys) pendingLruTouches.delete(key);
  if (!pendingLruTouches.size) cancelLruFlush();
  map ??= await readLruMap();
  let changed = false;
  for (const key of keys) {
    if (Object.hasOwn(map, key)) { delete map[key]; changed = true; }
  }
  if (changed) await idbSet(LRU_KEY, map);
}
export async function dubKey(value) {
  const bytes = new TextEncoder().encode(JSON.stringify(value));
  const hash = await crypto.subtle.digest('SHA-256', bytes);
  return PREFIX + [...new Uint8Array(hash)].map(b => b.toString(16).padStart(2, '0')).join('');
}
export async function dubBlobKey(blob) {
  const hash = await crypto.subtle.digest('SHA-256', await blob.arrayBuffer());
  return PREFIX + [...new Uint8Array(hash)].map(b => b.toString(16).padStart(2, '0')).join('');
}
function repairIfCorruptedArray(obj) {
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return obj;
  const keys = Object.keys(obj).filter(k => /^\d+$/.test(k));
  if (keys.length > 0 && ('0' in obj)) {
    const nonNumeric = Object.keys(obj).filter(k => !/^\d+$/.test(k) && !['blob', 'backgroundBlob', 'blobBuffer', 'backgroundBuffer', 'mime'].includes(k));
    if (nonNumeric.length === 0) {
      const arr = [];
      for (let i = 0; i < keys.length; i++) {
        if (i in obj) arr.push(obj[i]);
      }
      return arr;
    }
  }
  return obj;
}

function hasAudio(value) {
  return Boolean(value?.blob || value?.blobBuffer || value?.backgroundBlob || value?.backgroundBuffer);
}

function audioBytes(entry) {
  const value = entry?.value;
  return entry?.byteLength ?? ((value?.blobBuffer?.byteLength ?? value?.blob?.size ?? 0)
    + (value?.backgroundBuffer?.byteLength ?? value?.backgroundBlob?.size ?? 0));
}

function isKnownLegacyAudioHeader(bytes) {
  const view = ArrayBuffer.isView(bytes)
    ? new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength)
    : new Uint8Array(bytes);
  if (view.byteLength < 12) return false;
  if (isValidAudioHeader(view)) return true;
  // MP3 (ID3 tag or MPEG audio frame sync 0xFFE0+)
  if (view[0] === 0x49 && view[1] === 0x44 && view[2] === 0x33) return true;
  if (view[0] === 0xff && (view[1] & 0xe0) === 0xe0) return true;
  // MP4 / M4A (....ftyp)
  if (view[4] === 0x66 && view[5] === 0x74 && view[6] === 0x79 && view[7] === 0x70) return true;
  // FLAC (fLaC)
  if (view[0] === 0x66 && view[1] === 0x4c && view[2] === 0x61 && view[3] === 0x43) return true;
  return false;
}

async function restoreAudio(buffer, blob, mime) {
  const type = mime || blob?.type || 'audio/wav';
  if (!((buffer?.byteLength ?? blob?.size) >= 44)) return null;
  if (/^audio\/(?:x-)?(?:wav|wave|ogg|webm)(?:;|$)/i.test(type)) {
    const bytes = buffer || await blob.slice(0, 44).arrayBuffer();
    if (!isKnownLegacyAudioHeader(bytes)) return null;
  }
  return buffer ? new Blob([buffer], { type }) : blob;
}

export async function readDubCache(key) {
  const db = currentLruDb();
  const entry = await idbGet(key);
  if (!entry) return null;
  if (entry.expires < Date.now()) {
    const touch = pendingLruTouches.get(key);
    if (await idbDel(key)) forgetLruTouch(key, touch);
    return null;
  }
  let val = entry.value;
  if (!val) return null;

  val = repairIfCorruptedArray(val);
  if (Array.isArray(val)) return val;

  // If it's a plan object with lines/cues arrays, repair them if corrupted
  if (val && typeof val === 'object') {
    if (val.lines && !Array.isArray(val.lines)) val.lines = repairIfCorruptedArray(val.lines);
    if (val.cues && !Array.isArray(val.cues)) val.cues = repairIfCorruptedArray(val.cues);
  }

  if (!hasAudio(val)) return val;

  // Record the read before any Blob I/O so a concurrent clear can remove the touch.
  const touch = touchLruKey(db, key, audioBytes(entry));
  try {
    const { blobBuffer, backgroundBuffer, blob, backgroundBlob, ...meta } = val;
    const audio = await restoreAudio(blobBuffer, blob, meta.mime);
    if ((blobBuffer || blob) && !audio) throw new Error('Corrupt/empty audio buffer');
    const background = await restoreAudio(backgroundBuffer, backgroundBlob, meta.backgroundMime).catch(() => null);
    if (!audio && !background && !meta.audioRefKey && !meta.__dubAudioRef) throw new Error('Corrupt/empty audio buffer');
    return { ...meta, blob: audio, backgroundBlob: background };
  } catch (err) {
    console.warn('[dub-cache] Corrupt/stale blob in cache, purging key:', key, err);
    forgetLruTouch(key, touch);
    await idbDel(key);
    return null;
  }
}

export async function writeDubCache(key, value) {
  try {
    let byteLength = 0;
    if (hasAudio(value)) {
      const { blob, blobBuffer, backgroundBlob, backgroundBuffer, ...meta } = value;
      if (blob || blobBuffer) {
        const audio = await encodeAudioForStorage(blob || new Blob([blobBuffer], { type: meta.mime || 'audio/wav' }));
        if (!audio.buffer) return false;
        meta.blobBuffer = audio.buffer;
        meta.mime = audio.mime;
        byteLength += audio.buffer.byteLength;
      }
      if (backgroundBlob || backgroundBuffer) {
        const audio = await encodeAudioForStorage(backgroundBlob || new Blob([backgroundBuffer], { type: meta.backgroundMime || 'audio/wav' }));
        if (audio.buffer) {
          meta.backgroundBuffer = audio.buffer;
          meta.backgroundMime = audio.mime;
          byteLength += audio.buffer.byteLength;
        }
      }
      value = meta;
    }
    const savedAt = nextLruStamp();
    const db = currentLruDb();
    const ok = await idbSet(key, { expires: Date.now() + TTL, savedAt, byteLength, value });
    if (ok && byteLength > 0) touchLruKey(db, key, byteLength, savedAt);
    return ok;
  } catch {
    return false;
  }
}

export async function pruneDubCache({ maxBytes = DEFAULT_DUB_CACHE_MAX_BYTES } = {}) {
  await flushDubCacheLru();
  return withLruLock(() => pruneDubCacheLocked(maxBytes));
}

async function pruneDubCacheLocked(maxBytes) {
  const liveAudio = [];
  const stats = { deletedExpired: 0, deletedOverBudget: 0, freedBytes: 0 };
  const now = Date.now();
  const lruMap = await readLruMap();
  const removedKeys = [];
  let totalBytes = 0;
  const scanned = await idbIterate(PREFIX, ({ key, value: entry }, remove) => {
    if (key === LRU_KEY) return;
    const bytes = audioBytes(entry);
    if (entry?.expires < now) {
      remove();
      removedKeys.push(key);
      stats.deletedExpired++;
      stats.freedBytes += bytes;
    } else if (bytes > 0) {
      const fallbackStamp = Number(entry.lastUsedAt) || Number(entry.savedAt) || Number(entry.expires) || 0;
      liveAudio.push({ key, fallbackStamp, bytes });
      totalBytes += bytes;
    }
  }, { writable: true });
  if (!scanned) return { deletedExpired: 0, deletedOverBudget: 0, freedBytes: 0 };
  if (totalBytes <= maxBytes) {
    await dropLruKeys(removedKeys, lruMap);
    return stats;
  }

  const victims = [];
  let overBudget = 0;
  // Reads can arrive during the scan, or a quota error can leave touches pending.
  for (const entry of liveAudio) {
    const persisted = Number(lruMap[entry.key]) || 0;
    const pending = pendingLruTouches.get(entry.key)?.lastUsedAt || 0;
    entry.lastUsed = Math.max(persisted, pending) || entry.fallbackStamp;
  }
  liveAudio.sort((a, b) => a.lastUsed - b.lastUsed);
  for (const entry of liveAudio) {
    if (totalBytes - overBudget <= maxBytes) break;
    victims.push(entry.key);
    overBudget += entry.bytes;
  }
  if (await idbDel(victims)) {
    stats.deletedOverBudget = victims.length;
    stats.freedBytes += overBudget;
    removedKeys.push(...victims);
  }
  await dropLruKeys(removedKeys, lruMap);
  return stats;
}

export async function clearAllDubCache() {
  currentLruDb();
  return withLruLock(async () => {
    const deleted = await idbDeletePrefix(PREFIX);
    pendingLruTouches.clear();
    cancelLruFlush();
    return deleted;
  });
}


// Scope new entries to a video. Legacy shared entries remain readable until that
// video's first explicit clear; clearing one video must not evict another's work.
const videoPrefix = videoId => `${PREFIX}video:${encodeURIComponent(videoId)}:`;
export async function createVideoDubCache(videoId) {
  if (!videoId) return { get: readDubCache, set: writeDubCache, cleared: undefined };
  const prefix = videoPrefix(videoId);
  const cleared = await idbGet(prefix + 'cleared');
  return {
    cleared,
    async get(key) {
      const own = await readDubCache(prefix + key);
      if (own != null || cleared) return own;
      const legacy = await readDubCache(key);
      // Legacy audio stays readable until the first clear, without duplicating large payloads.
      if (legacy != null && !hasAudio(legacy) && !legacy.audioRefKey && !legacy.__dubAudioRef) await writeDubCache(prefix + key, legacy);
      return legacy;
    },
    set: (key, value) => writeDubCache(prefix + key, value),
  };
}

export async function clearVideoDubAudioCache(videoId) {
  if (!videoId) return 0;
  currentLruDb();
  return withLruLock(async () => {
    const removed = [];
    const scanned = await idbIterate(videoPrefix(videoId), ({ key, value }, remove) => {
      const item = value?.value;
      if (!hasAudio(item) && !item?.audioRefKey && !item?.__dubAudioRef) return;
      remove();
      removed.push(key);
    }, { writable: true });
    if (!scanned) return 0;
    await dropLruKeys(removed);
    return removed.length;
  });
}

export async function clearVideoDubCache(videoId) {
  if (!videoId) return;
  const prefix = videoPrefix(videoId);
  currentLruDb();
  await withLruLock(async () => {
    const keys = await idbListKeys(prefix);
    if (await idbDel(keys)) await dropLruKeys(keys);
    await idbSet(prefix + 'cleared', Date.now());
  });
}
