import { idbGet, idbSet, idbDel, idbIterate, idbDeletePrefix } from './idb-kv.js';
import { encodeAudioForStorage, isValidAudioHeader } from './audio-codec.js';
const PREFIX = 'dub-v2:';
const LRU_KEY = PREFIX + '__lru__';
const TTL = 7 * 86400000;
export const DEFAULT_DUB_CACHE_MAX_BYTES = 250 * 1024 * 1024;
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

async function touchLruKey(key, stamp = nextLruStamp()) {
  if (!key || key === LRU_KEY) return;
  try {
    await withLruLock(async () => {
      const map = await readLruMap();
      map[key] = Math.max(Number(map[key]) || 0, stamp);
      await idbSet(LRU_KEY, map);
    });
  } catch { /* non-fatal */ }
}

async function dropLruKeys(keys) {
  const list = [].concat(keys || []).filter(Boolean);
  if (!list.length) return;
  try {
    await withLruLock(async () => {
      const map = await readLruMap();
      let changed = false;
      for (const k of list) {
        if (k in map) { delete map[k]; changed = true; }
      }
      if (changed) await idbSet(LRU_KEY, map);
    });
  } catch { /* non-fatal */ }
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
  const view = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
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
  const audio = buffer ? new Blob([buffer], { type }) : blob;
  if (!(audio?.size >= 44)) return null;
  if (/^audio\/(?:x-)?(?:wav|wave|ogg|webm)(?:;|$)/i.test(type)
      && !isKnownLegacyAudioHeader(await audio.slice(0, 44).arrayBuffer())) return null;
  return audio;
}

export async function readDubCache(key) {
  const entry = await idbGet(key);
  if (!entry || entry.expires < Date.now()) { if (entry) await idbDel(key); return null; }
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

  try {
    const { blobBuffer, backgroundBuffer, blob, backgroundBlob, ...meta } = val;
    const audio = await restoreAudio(blobBuffer, blob, meta.mime);
    if ((blobBuffer || blob) && !audio) throw new Error('Corrupt/empty audio buffer');
    const background = await restoreAudio(backgroundBuffer, backgroundBlob, meta.backgroundMime).catch(() => null);
    if (!audio && !background && !meta.audioRefKey && !meta.__dubAudioRef) throw new Error('Corrupt/empty audio buffer');
    await touchLruKey(key);
    return { ...meta, blob: audio, backgroundBlob: background };
  } catch (err) {
    console.warn('[dub-cache] Corrupt/stale blob in cache, purging key:', key, err);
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
    const ok = await idbSet(key, { expires: Date.now() + TTL, savedAt, byteLength, value });
    if (ok && byteLength > 0) await touchLruKey(key, savedAt);
    return ok;
  } catch {
    return false;
  }
}

export async function pruneDubCache({ maxBytes = DEFAULT_DUB_CACHE_MAX_BYTES } = {}) {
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
      const lastUsed = Number(lruMap[key]) || Number(entry.lastUsedAt) || Number(entry.savedAt) || Number(entry.expires) || 0;
      liveAudio.push({ key, lastUsed, bytes });
      totalBytes += bytes;
    }
  }, { writable: true });
  if (!scanned) return { deletedExpired: 0, deletedOverBudget: 0, freedBytes: 0 };
  if (totalBytes <= maxBytes) {
    if (removedKeys.length) await dropLruKeys(removedKeys);
    return stats;
  }

  const victims = [];
  let overBudget = 0;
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
  if (removedKeys.length) await dropLruKeys(removedKeys);
  return stats;
}

export async function clearAllDubCache() {
  await idbDeletePrefix(PREFIX);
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
  const removed = [];
  const scanned = await idbIterate(videoPrefix(videoId), ({ key, value }, remove) => {
    const item = value?.value;
    if (!hasAudio(item) && !item?.audioRefKey && !item?.__dubAudioRef) return;
    remove();
    removed.push(key);
  }, { writable: true });
  if (removed.length) await dropLruKeys(removed);
  return scanned ? removed.length : 0;
}

export async function clearVideoDubCache(videoId) {
  if (!videoId) return;
  const prefix = videoPrefix(videoId);
  await idbDeletePrefix(prefix);
  await idbSet(prefix + 'cleared', Date.now());
}
