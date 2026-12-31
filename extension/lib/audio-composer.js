/**
 * Audio Composer and 7-Day TTL Media Archive Manager.
 * Stitches multiple TTS dubbing slices into a synchronized full-length WAV audio track
 * using OfflineAudioContext or direct PCM sample placement.
 * Manages 7-day lifecycle storage, metadata tracking, and preloaded replay.
 */

import { encodeMonoWav } from "./tts.js";
import { idbGet, idbSet, idbSetAll, idbDel, idbListKeys, idbValuesWithPrefix } from "./idb-kv.js";
import { encodeAudioForStorage, encodePcmForStorage, extractPcmSamplesFromWav } from "./audio-codec.js";

export { extractPcmSamplesFromWav };

export const ARCHIVE_TTL_DAYS = 7;
export const ARCHIVE_TTL_MS = ARCHIVE_TTL_DAYS * 24 * 60 * 60 * 1000;
export const ARCHIVE_PREFIX = "pl.media.archive.";
export const DEFAULT_ARCHIVE_MAX_BYTES = 500 * 1024 * 1024;

const infoPrefix = "pl.media.info.";
const legacyInfo = new Map();
const archiveLocks = new Map();
const archiveDeleteEpochs = new Map();
const compactPcmByBlob = new WeakMap();
const compactIndexByLines = new WeakMap();

/** Serializes concurrent reads/writes to the same videoId archive across SW & sidepanel. */
export function withArchiveLock(videoId, action) {
  const lockName = `pl.archive.${String(videoId || "")}`;
  if (globalThis.navigator?.locks?.request) {
    return globalThis.navigator.locks.request(lockName, action);
  }
  const prev = archiveLocks.get(lockName) || Promise.resolve();
  const next = prev.then(action, action);
  const cleanup = next.catch(() => {});
  archiveLocks.set(lockName, cleanup);
  cleanup.finally(() => {
    if (archiveLocks.get(lockName) === cleanup) archiveLocks.delete(lockName);
  });
  return next;
}

const sizeOf = (buffer, blob) => buffer?.byteLength ?? blob?.size ?? 0;

// Archives are local-only; the info record carries everything the list UI and LRU budget need.
function archiveInfo(record) {
  const audioSize = sizeOf(record.audioBuffer, record.audioBlob);
  const compactSize = sizeOf(record.compactAudioBuffer, record.compactAudioBlob);
  const subtitleOnly = record.timelineMode === "subtitle-only" && Array.isArray(record.lines) && record.lines.length > 0;
  const playable = audioSize > 100 || compactSize > 100 || subtitleOnly;
  const hasFallbackVoice = Array.isArray(record.lines) && record.lines.some(line => Boolean(line?.fallbackVoice));
  return { id: record.videoId, url: record.url, title: record.title, added: record.createdAt || 0,
    expireAt: record.expireAt, status: "ready", playable: Boolean(playable && record.complete !== false),
    complete: record.complete !== false, processingVersion: record.processingVersion ?? null,
    hasFallbackVoice,
    byteLength: audioSize + compactSize, timelineMode: record.timelineMode || "direct",
    hasAudio: record.hasAudio ?? audioSize > 100, hasCompactAudio: record.hasCompactAudio ?? compactSize > 100,
    audioMime: record.audioMime || null, compactAudioMime: record.compactAudioMime || null };
}

export function archiveKeys(id) {
  return [ARCHIVE_PREFIX + id, infoPrefix + id];
}

function archiveDeleteEpoch(videoId) {
  return archiveDeleteEpochs.get(String(videoId)) || 0;
}

// Call while holding the lock for this archive.
function deleteArchiveRecords(videoId, extraKeys = []) {
  const id = String(videoId);
  archiveDeleteEpochs.set(id, archiveDeleteEpoch(id) + 1);
  legacyInfo.delete(id);
  return idbDel([...extraKeys, ...archiveKeys(id)]);
}

export async function listDubArchives() {
  const info = new Map((await idbValuesWithPrefix(infoPrefix)).map(row => [row.id, row]));
  const rows = [];
  const keys = await idbListKeys(ARCHIVE_PREFIX);
  for (const key of keys) {
    if (!String(key).startsWith(ARCHIVE_PREFIX)) continue;
    const id = key.slice(ARCHIVE_PREFIX.length);
    const epoch = archiveDeleteEpoch(id);
    let row = info.get(id) || legacyInfo.get(id);
    if (!row) {
      // Old archives lack a metadata record. Read those one at a time and
      // retain only the lightweight fields for subsequent panel refreshes.
      const archive = await idbGet(key);
      if (!archive || archiveDeleteEpoch(id) !== epoch) continue;
      row = archiveInfo({ ...archive, videoId: id });
      legacyInfo.set(id, row);
    }
    if (row.playable && !isArchiveExpired(row.expireAt)) rows.push({ row, epoch });
  }
  return rows.filter(({ row, epoch }) => archiveDeleteEpoch(row.id) === epoch)
    .map(({ row }) => row).sort((a, b) => b.added - a.added);
}

export function calculateExpireAt(fromTime = Date.now()) {
  return Number(fromTime || Date.now()) + ARCHIVE_TTL_MS;
}

export function isArchiveExpired(expireAt) {
  const ts = Number(expireAt);
  return Number.isFinite(ts) && ts > 0 && Date.now() > ts;
}

/**
 * Composes multiple timed audio segments into a single full-length WAV Blob.
 *
 * @param {Array<{ start: number, end?: number, blob: Blob }>} segments
 * @param {object} [opts]
 * @param {number} [opts.sampleRate=24000]
 * @param {number} [opts.totalDuration]
 * @returns {Promise<Blob>}
 */
export async function composeFullDubTrack(segments = [], opts = {}) {
  const validSegments = (Array.isArray(segments) ? segments : []).filter(
    (s) => s && s.blob && Number.isFinite(Number(s.start))
  );

  if (validSegments.length === 0) {
    const emptyRate = opts.sampleRate || 24000;
    return encodeMonoWav(new Float32Array(emptyRate), emptyRate);
  }

  // 1. Calculate target duration and sample rate
  let defaultRate = Number(opts.sampleRate) || 24000;
  let maxEnd = Number(opts.totalDuration) || 0;

  for (const seg of validSegments) {
    const start = Math.max(0, Number(seg.start) || 0);
    const end = Number.isFinite(Number(seg.end)) ? Number(seg.end) : start + 3;
    if (end > maxEnd) maxEnd = end;
  }
  maxEnd = Math.max(1, maxEnd);

  // 2. Try Web Audio OfflineAudioContext if available (Browser environment)
  const AC = globalThis.OfflineAudioContext || globalThis.webkitOfflineAudioContext;
  const AudioCtx = globalThis.AudioContext || globalThis.webkitAudioContext;

  if (AC && AudioCtx && typeof AudioCtx.prototype.decodeAudioData === "function") {
    try {
      const sampleRate = defaultRate;
      const totalFrames = Math.ceil(maxEnd * sampleRate);
      const offline = new AC(1, totalFrames, sampleRate);
      const decoder = new AudioCtx();

      try {
        for (const seg of validSegments) {
          const ab = await seg.blob.arrayBuffer();
          const decoded = await decoder.decodeAudioData(ab.slice(0));
          const source = offline.createBufferSource();
          source.buffer = decoded;
          source.connect(offline.destination);
          source.start(Math.max(0, Number(seg.start) || 0));
        }
        const rendered = await offline.startRendering();
        const samples = rendered.getChannelData(0);
        return encodeMonoWav(samples, sampleRate);
      } finally {
        try { await decoder.close(); } catch { /* ignore */ }
      }
    } catch {
      // Fallback to direct PCM stitching
    }
  }

  // 3. Fast pure-JS direct PCM placement (Node.js & fallback)
  let sampleRate = defaultRate;
  const decodedSegments = [];

  for (const seg of validSegments) {
    const ab = await seg.blob.arrayBuffer();
    const pcm = extractPcmSamplesFromWav(ab);
    if (pcm && pcm.samples.length > 0) {
      sampleRate = pcm.sampleRate || sampleRate;
      const startSec = Math.max(0, Number(seg.start) || 0);
      decodedSegments.push({
        startSec,
        samples: pcm.samples,
        rate: pcm.sampleRate,
      });
      const estEnd = startSec + pcm.samples.length / pcm.sampleRate;
      if (estEnd > maxEnd) maxEnd = estEnd;
    }
  }

  const totalSamples = Math.ceil(maxEnd * sampleRate);
  const masterBuffer = new Float32Array(Math.max(sampleRate, totalSamples));

  for (const seg of decodedSegments) {
    const startIdx = Math.floor(seg.startSec * sampleRate);
    const ratio = sampleRate / seg.rate;
    const len = seg.samples.length;

    if (Math.abs(ratio - 1) < 0.01) {
      for (let i = 0; i < len; i += 1) {
        const dest = startIdx + i;
        if (dest < masterBuffer.length) {
          masterBuffer[dest] = Math.max(-1, Math.min(1, masterBuffer[dest] + seg.samples[i]));
        }
      }
    } else {
      // Simple linear resampling
      const targetLen = Math.floor(len * ratio);
      for (let i = 0; i < targetLen; i += 1) {
        const srcIdx = i / ratio;
        const i0 = Math.floor(srcIdx);
        const i1 = Math.min(len - 1, i0 + 1);
        const frac = srcIdx - i0;
        const val = seg.samples[i0] * (1 - frac) + seg.samples[i1] * frac;
        const dest = startIdx + i;
        if (dest < masterBuffer.length) {
          masterBuffer[dest] = Math.max(-1, Math.min(1, masterBuffer[dest] + val));
        }
      }
    }
  }

  return encodeMonoWav(masterBuffer, sampleRate);
}

/**
 * Composes multiple audio segments sequentially without original video timeline gaps (compact audio).
 * Inserts a natural conversational pause (gapMs, default 250ms) between segments.
 *
 * @param {Array<{ id?: string, zh?: string, src?: string, speaker?: string, blob: Blob }>} segments
 * @param {object} [opts]
 * @param {number} [opts.sampleRate=24000]
 * @param {number} [opts.gapMs=250]
 * @returns {Promise<{ blob: Blob, duration: number, cues: Array, sampleRate: number }>}
 */
export async function composeCompactDubTrack(segments = [], opts = {}) {
  const validSegments = (Array.isArray(segments) ? segments : []).filter(
    (s) => s && s.blob
  );

  const defaultRate = Number(opts.sampleRate) || 24000;
  const gapSec = Math.max(0, (Number(opts.gapMs) || 250) / 1000);

  let sampleRate = defaultRate;
  const decoded = [];
  let currentOffset = 0;
  const cues = [];
  const AC = globalThis.AudioContext || globalThis.webkitAudioContext;
  let decoder;

  try {
    for (let i = 0; i < validSegments.length; i += 1) {
      const seg = validSegments[i];
      const ab = await seg.blob.arrayBuffer();
      let pcm = extractPcmSamplesFromWav(ab);
      if (!pcm) {
        if (!AC) throw new Error(`第 ${i + 1} 段音频无法解码`);
        decoder ??= new AC();
        const audio = await decoder.decodeAudioData(ab.slice(0));
        const samples = new Float32Array(audio.length);
        for (let c = 0; c < audio.numberOfChannels; c++) {
          const channel = audio.getChannelData(c);
          for (let n = 0; n < samples.length; n++) samples[n] += channel[n] / audio.numberOfChannels;
        }
        pcm = { samples, sampleRate: audio.sampleRate };
      }
      if (!pcm.samples.length) throw new Error(`第 ${i + 1} 段音频为空`);
      sampleRate = pcm.sampleRate || sampleRate;
      const segDuration = pcm.samples.length / pcm.sampleRate;
      const start = currentOffset;
      const end = start + segDuration;
      decoded.push({
        samples: pcm.samples,
        rate: pcm.sampleRate,
        start,
      });
      cues.push({
        id: seg.id || `cue:${i}`,
        zh: seg.zh || "",
        src: seg.src || "",
        speaker: seg.speaker || "spk:0",
        compactStart: Math.round(start * 1000) / 1000,
        compactEnd: Math.round(end * 1000) / 1000,
      });
      currentOffset = end + (i < validSegments.length - 1 ? gapSec : 0);
    }
  } finally {
    try { await decoder?.close(); } catch { /* ignore */ }
  }

  const totalSamples = Math.ceil(currentOffset * sampleRate);
  const masterBuffer = new Float32Array(Math.max(sampleRate, totalSamples));

  for (const seg of decoded) {
    const startIdx = Math.floor(seg.start * sampleRate);
    const ratio = sampleRate / seg.rate;
    const len = seg.samples.length;

    if (Math.abs(ratio - 1) < 0.01) {
      for (let i = 0; i < len; i += 1) {
        const dest = startIdx + i;
        if (dest < masterBuffer.length) {
          masterBuffer[dest] = Math.max(-1, Math.min(1, masterBuffer[dest] + seg.samples[i]));
        }
      }
    } else {
      const targetLen = Math.floor(len * ratio);
      for (let i = 0; i < targetLen; i += 1) {
        const srcIdx = i / ratio;
        const i0 = Math.floor(srcIdx);
        const i1 = Math.min(len - 1, i0 + 1);
        const frac = srcIdx - i0;
        const val = seg.samples[i0] * (1 - frac) + seg.samples[i1] * frac;
        const dest = startIdx + i;
        if (dest < masterBuffer.length) {
          masterBuffer[dest] = Math.max(-1, Math.min(1, masterBuffer[dest] + val));
        }
      }
    }
  }

  const blob = encodeMonoWav(masterBuffer, sampleRate);
  compactPcmByBlob.set(blob, { samples: masterBuffer, sampleRate });
  return {
    blob,
    duration: currentOffset,
    cues,
    sampleRate,
  };
}

async function encodeCompactAudioForStorage(blob) {
  const pcm = compactPcmByBlob.get(blob);
  if (!pcm) return encodeAudioForStorage(blob);
  const encoded = await encodePcmForStorage(pcm.samples, pcm.sampleRate);
  if (encoded && encoded.buffer.byteLength < blob.size) return encoded;
  return { buffer: await blob.arrayBuffer().catch(() => null), mime: blob.type };
}

/**
 * Saves a completed interpretation session archive into IndexedDB (local-only, never synced).
 *
 * Preferred layout is a single compressed compact track (`timelineMode: 'compact-mapped'`) that the
 * player maps onto the video timeline via `compactCues`; the full-length video-synced track is not stored.
 * A `subtitle-only` archive stores timed lines and cues without an audio track.
 */
export async function saveFullMediaArchive({
  videoId,
  title,
  url,
  duration,
  lines = [],
  cues = [],
  audioBlob = null,
  compactAudioBlob = null,
  compactDuration = 0,
  compactCues = [],
  processingVersion = 'chunk-v0',
  ttsIdentity = null,
  configuredVoiceKey = null,
  complete = false,
  timelineMode,
} = {}) {
  if (!videoId) return null;
  const now = Date.now();
  const expireAt = calculateExpireAt(now);

  const cueList = Array.isArray(compactCues) ? compactCues : [];
  const lineList = Array.isArray(lines) ? lines : [];
  const hasMapping = cueList.length > 0 && lineList.length > 0;
  const singleTrack = Boolean(compactAudioBlob) && (hasMapping || timelineMode === 'compact-mapped');
  const subtitleOnly = timelineMode === 'subtitle-only' && !audioBlob && !compactAudioBlob && lineList.length > 0;

  let audioBuffer = null;
  let compactAudioBuffer = null;
  let audioMime = null;
  let compactAudioMime = null;
  if (audioBlob && !singleTrack) ({ buffer: audioBuffer, mime: audioMime } = await encodeAudioForStorage(audioBlob));
  if (compactAudioBlob) ({ buffer: compactAudioBuffer, mime: compactAudioMime } = await encodeCompactAudioForStorage(compactAudioBlob));

  const hasCompactAudio = Boolean(compactAudioBuffer && compactAudioBuffer.byteLength > 100);
  const mode = subtitleOnly ? 'subtitle-only' : singleTrack ? 'compact-mapped' : 'direct';
  const hasAudio = singleTrack
    ? hasCompactAudio && hasMapping
    : Boolean(audioBuffer && audioBuffer.byteLength > 100);

  const archiveRecord = {
    videoId,
    processingVersion,
    ...(ttsIdentity != null ? { ttsIdentity } : {}),
    ...(configuredVoiceKey != null ? { configuredVoiceKey } : {}),
    complete: complete === true,
    title: String(title || "视频同传").trim(),
    url: String(url || ""),
    duration: Number(duration) || 0,
    compactDuration: Number(compactDuration) || 0,
    createdAt: now,
    expireAt,
    timelineMode: mode,
    lines: lineList,
    cues: Array.isArray(cues) ? cues : [],
    compactCues: cueList,
    audioBuffer,
    compactAudioBuffer,
    audioMime,
    compactAudioMime,
    hasAudio,
    hasCompactAudio,
    byteLength: (audioBuffer?.byteLength || 0) + (compactAudioBuffer?.byteLength || 0),
  };

  await withArchiveLock(videoId, async () => {
    if (!await idbSetAll({ [ARCHIVE_PREFIX + videoId]: archiveRecord, [infoPrefix + videoId]: archiveInfo(archiveRecord) })) {
      throw new Error("音频保存失败，请检查浏览器存储空间后重试");
    }
  });
  try { await enforceArchiveStorageBudget(DEFAULT_ARCHIVE_MAX_BYTES, { excludeVideoId: videoId }); } catch { /* non-fatal */ }
  return {
    ...archiveRecord,
    audioBlob: audioBuffer ? new Blob([audioBuffer], { type: audioMime || 'audio/wav' }) : null,
    compactAudioBlob: compactAudioBuffer ? new Blob([compactAudioBuffer], { type: compactAudioMime || 'audio/wav' }) : null,
  };
}

/**
 * Loads media archive for a video, automatically enforcing 7-day TTL expiration.
 */
export async function loadFullMediaArchive(videoId) {
  return readMediaArchive(videoId);
}

async function readMediaArchive(videoId, { lockHeld = false } = {}) {
  if (!videoId) return null;
  const key = ARCHIVE_PREFIX + videoId;
  const epoch = archiveDeleteEpoch(videoId);
  const item = await idbGet(key);
  if (!item) return null;

  function updateCurrent(action) {
    const update = async () => {
      const latest = await idbGet(key);
      if (!latest || archiveDeleteEpoch(videoId) !== epoch ||
          (latest.createdAt || 0) !== (item.createdAt || 0) ||
          (latest.expireAt || 0) !== (item.expireAt || 0)) return false;
      await action(latest);
      return true;
    };
    return lockHeld ? update() : withArchiveLock(videoId, update);
  }
  const deleteCurrent = () => updateCurrent(() => deleteArchiveRecords(videoId));

  if (isArchiveExpired(item.expireAt)) {
    await deleteCurrent();
    return null;
  }

  let audioBlob = null;
  let compactAudioBlob = null;
  let audioBuffer = item.audioBuffer || null;
  let compactAudioBuffer = item.compactAudioBuffer || null;

  try {
    if (!audioBuffer && item.audioBlob) {
      try {
        const buf = await item.audioBlob.arrayBuffer();
        if (buf && buf.byteLength > 100) {
          audioBuffer = buf;
        }
      } catch {
        console.warn('[audio-composer] Stale audioBlob in archive, dropped');
      }
    }

    if (!compactAudioBuffer && item.compactAudioBlob) {
      try {
        const buf = await item.compactAudioBlob.arrayBuffer();
        if (buf && buf.byteLength > 100) {
          compactAudioBuffer = buf;
        }
      } catch {
        console.warn('[audio-composer] Stale compactAudioBlob in archive, dropped');
      }
    }

    if (audioBuffer && audioBuffer.byteLength > 100) {
      audioBlob = new Blob([audioBuffer], { type: item.audioMime || 'audio/wav' });
    }
    if (compactAudioBuffer && compactAudioBuffer.byteLength > 100) {
      compactAudioBlob = new Blob([compactAudioBuffer], { type: item.compactAudioMime || 'audio/wav' });
    }

    // Only archives that claim to have audio can be corrupt because a track is missing.
    if (!audioBlob && !compactAudioBlob && (item.hasAudio || item.hasCompactAudio)) {
      console.warn('[audio-composer] All archive audio blobs are unreadable/missing, purging key:', key);
      await deleteCurrent();
      return null;
    }

    // Upgrade legacy stored record in IDB
    if ((!item.audioBuffer && audioBuffer) || (!item.compactAudioBuffer && compactAudioBuffer)) {
      const current = await updateCurrent(async latest => {
        // Storage maintenance may have compressed or removed a track while we read the Blob.
        const upgradeAudio = !item.audioBuffer && audioBuffer && !latest.audioBuffer && latest.audioBlob;
        const upgradeCompact = !item.compactAudioBuffer && compactAudioBuffer && !latest.compactAudioBuffer && latest.compactAudioBlob;
        if (!upgradeAudio && !upgradeCompact) return;
        await idbSet(key, {
          ...latest,
          ...(upgradeAudio ? { audioBlob: undefined, audioBuffer } : {}),
          ...(upgradeCompact ? { compactAudioBlob: undefined, compactAudioBuffer } : {}),
        });
      });
      if (!current) return null;
    }
  } catch (err) {
    console.warn('[audio-composer] Failed to process archive blobs:', err);
    await deleteCurrent();
    return null;
  }

  const remainingMs = item.expireAt - Date.now();
  const remainingDays = Math.max(0, Math.ceil(remainingMs / (24 * 3600 * 1000)));
  const mapped = item.timelineMode === 'compact-mapped' && Boolean(compactAudioBlob?.size > 100) &&
    item.compactCues?.length > 0 && item.lines?.length > 0;

  return {
    ...item,
    audioBuffer,
    compactAudioBuffer,
    audioBlob,
    compactAudioBlob,
    hasAudio: Boolean(audioBlob?.size > 100) || mapped,
    hasCompactAudio: Boolean(compactAudioBlob?.size > 100),
    hasFallbackVoice: Boolean(item.hasFallbackVoice || (Array.isArray(item.lines) && item.lines.some(line => Boolean(line?.fallbackVoice)))),
    remainingDays,
    isValid: true,
  };
}

/** Reads archive status without loading audio. Older records are indexed on first use. */
export async function loadArchiveMeta(videoId) {
  if (!videoId) return null;
  const key = infoPrefix + videoId;
  const hasStatus = info => typeof info?.complete === "boolean" && Object.hasOwn(info, "processingVersion");
  const info = await idbGet(key);
  if (isArchiveExpired(info?.expireAt)) return null;
  if (hasStatus(info)) return info;

  return withArchiveLock(videoId, async () => {
    const latest = await idbGet(key);
    if (isArchiveExpired(latest?.expireAt)) return null;
    if (hasStatus(latest)) return latest;
    // Keep the archive validation and metadata write under the same lock.
    const archive = await readMediaArchive(videoId, { lockHeld: true });
    if (!archive) return null;
    const row = archiveInfo({ ...archive, videoId });
    await idbSet(key, row);
    return row;
  });
}

/**
 * Automatically purges expired archives older than 7 days.
 */
export async function cleanExpiredMediaArchives() {
  const [keys, infoRows] = await Promise.all([
    idbListKeys(ARCHIVE_PREFIX),
    idbValuesWithPrefix(infoPrefix).catch(() => []),
  ]);
  const info = new Map(infoRows.filter(row => row?.id).map(row => [row.id, row]));
  const deleted = [];
  const now = Date.now();
  const needsRemoval = row => !row?.expireAt || now > Number(row.expireAt);

  for (const key of keys) {
    if (typeof key !== "string" || !key.startsWith(ARCHIVE_PREFIX)) continue;
    const id = key.slice(ARCHIVE_PREFIX.length);
    const row = info.get(id);
    if (row && !needsRemoval(row)) continue;

    const removed = await withArchiveLock(id, async () => {
      // A fresh archive may have been saved since the scan started.
      const indexed = await idbGet(infoPrefix + id);
      const latest = indexed?.expireAt ? indexed : await idbGet(key);
      return needsRemoval(latest) && deleteArchiveRecords(id);
    });
    if (removed) deleted.push(key);
  }
  return deleted;
}

/**
 * Deletes media archive for a specific video (local-only; not synced to peers).
 */
export async function deleteMediaArchive(videoId, extraKeys = []) {
  if (!videoId) return true;
  return withArchiveLock(videoId, () => deleteArchiveRecords(videoId, extraKeys));
}

function buildCompactIndex(lines, compactCues) {
  const cueById = new Map();
  for (const cue of compactCues) {
    if (cue?.id != null) cueById.set(String(cue.id), cue);
  }
  const entries = [];
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    if (!line) continue;
    const cue = (line.id != null ? cueById.get(String(line.id)) : null) || compactCues[i];
    if (!cue) continue;
    const cStart = Number(cue.compactStart);
    const cEnd = Number(cue.compactEnd);
    const cDur = cEnd - cStart;
    const start = Number(line.start);
    if (!Number.isFinite(start) || !Number.isFinite(cStart) || !Number.isFinite(cEnd) || cDur <= 0) continue;
    entries.push({ line, cue, start, cStart, cEnd, cDur });
  }
  entries.sort((a, b) => a.start - b.start);
  let maxSlotEnd = -Infinity;
  for (let i = 0; i < entries.length; i += 1) {
    const item = entries[i];
    const nextStart = i + 1 < entries.length ? entries[i + 1].start : Infinity;
    const lineEnd = Number(item.line.end);
    const rawEnd = Number.isFinite(lineEnd) && lineEnd > item.start
      ? Math.max(lineEnd, item.start + item.cDur)
      : item.start + item.cDur;
    // Never let an overrun clip shadow the start of the following line.
    // When a clip is longer than its video slot, speedScale compresses it smoothly into the slot.
    const slotEnd = nextStart > item.start ? Math.min(rawEnd, nextStart) : rawEnd;
    const slotDur = slotEnd - item.start;
    item.speedScale = item.cDur > slotDur && slotDur > 0.05 ? Math.min(2.0, item.cDur / slotDur) : 1;
    // Equal starts can produce overlapping slots. A prefix maximum preserves
    // the original choice of the first matching slot in sorted order.
    maxSlotEnd = Math.max(maxSlotEnd, slotEnd);
    item.maxSlotEnd = maxSlotEnd;
  }
  return { compactCues, linesLength: lines.length, cuesLength: compactCues.length, entries };
}

/** Maps a video-timeline position onto an archive's stable line and cue arrays. */
export function mapTimelineToCompact(lines, compactCues, videoTime) {
  if (!Array.isArray(lines) || !Array.isArray(compactCues) || !lines.length || !compactCues.length) {
    return { active: false };
  }
  const t = Number(videoTime);
  if (!Number.isFinite(t) || t < 0) return { active: false };

  let index = compactIndexByLines.get(lines);
  if (!index || index.compactCues !== compactCues || index.linesLength !== lines.length || index.cuesLength !== compactCues.length) {
    index = buildCompactIndex(lines, compactCues);
    compactIndexByLines.set(lines, index);
  }
  const { entries } = index;
  let low = 0;
  let high = entries.length;
  while (low < high) {
    const mid = Math.floor((low + high) / 2);
    if (entries[mid].maxSlotEnd <= t) low = mid + 1;
    else high = mid;
  }
  const item = entries[low];
  if (!item || t < item.start) return { active: false };
  const { line, cue, speedScale } = item;
  const offset = (t - item.start) * speedScale;
  if (offset >= item.cDur) return { active: false, line, cue };
  return { active: true, line, cue, speedScale, compactTime: Math.min(item.cEnd, item.cStart + offset) };
}

/**
 * LRU byte budget for local archives: drops expired entries, then evicts the oldest archives
 * (never `excludeVideoId`) until the total stored audio size fits `maxBytes`.
 * @returns {Promise<string[]>} deleted video ids
 */
export async function enforceArchiveStorageBudget(maxBytes = DEFAULT_ARCHIVE_MAX_BYTES, { excludeVideoId } = {}) {
  let infoRows = [];
  try { infoRows = await idbValuesWithPrefix(infoPrefix); } catch { /* treat as no index */ }
  const info = new Map(infoRows.filter(row => row?.id).map(row => [row.id, row]));
  const deleted = [];
  const entries = [];
  for (const key of await idbListKeys(ARCHIVE_PREFIX)) {
    if (!String(key).startsWith(ARCHIVE_PREFIX)) continue;
    const id = key.slice(ARCHIVE_PREFIX.length);
    let row = info.get(id);
    if (!row || typeof row.byteLength !== "number") {
      // Unindexed or pre-budget record: derive and backfill its metadata once.
      row = await withArchiveLock(id, async () => {
        const archive = await idbGet(key);
        if (!archive) {
          await idbDel(infoPrefix + id);
          return null;
        }
        const latest = archiveInfo({ ...archive, videoId: id });
        if (!isArchiveExpired(latest.expireAt)) await idbSet(infoPrefix + id, latest);
        return latest;
      });
      if (!row) continue;
    }
    if (isArchiveExpired(row.expireAt)) {
      const removed = await withArchiveLock(id, async () => {
        const latest = await idbGet(ARCHIVE_PREFIX + id);
        if (!latest || !isArchiveExpired(latest.expireAt)) return false;
        return deleteArchiveRecords(id);
      });
      if (removed) deleted.push(id);
      continue;
    }
    if (row.timelineMode === "subtitle-only" && row.byteLength === 0) continue;
    entries.push({ id, bytes: row.byteLength || 0, added: Number(row.added) || 0, expireAt: Number(row.expireAt) || 0 });
  }
  let total = entries.reduce((sum, entry) => sum + entry.bytes, 0);
  for (const entry of entries.sort((a, b) => a.added - b.added)) {
    if (total <= maxBytes) break;
    if (entry.id === excludeVideoId) continue;
    const removed = await withArchiveLock(entry.id, async () => {
      const latest = await idbGet(ARCHIVE_PREFIX + entry.id);
      if (!latest) return false;
      // Do not evict a newer replacement saved concurrently after our scan.
      if ((Number(latest.createdAt) || 0) !== entry.added || (Number(latest.expireAt) || 0) !== entry.expireAt) return false;
      return deleteArchiveRecords(entry.id);
    });
    if (removed) {
      deleted.push(entry.id);
      total -= entry.bytes;
    }
  }
  return deleted;
}

export async function extractArchiveLineBlobs(archive) {
  const out = new Map();
  if (!archive?.compactCues?.length) return out;
  let buf = archive.compactAudioBuffer || null;
  if (!buf && archive.compactAudioBlob) {
    try { buf = await archive.compactAudioBlob.arrayBuffer(); } catch { buf = null; }
  }
  if (!buf || buf.byteLength < 44) return out;
  let pcm = extractPcmSamplesFromWav(buf);
  if (!pcm) {
    const AC = globalThis.AudioContext || globalThis.webkitAudioContext;
    if (!AC) return out;
    const decoder = new AC();
    try {
      const decoded = await decoder.decodeAudioData(buf.slice(0));
      const samples = new Float32Array(decoded.length);
      for (let c = 0; c < decoded.numberOfChannels; c += 1) {
        const ch = decoded.getChannelData(c);
        for (let i = 0; i < samples.length; i += 1) samples[i] += ch[i] / decoded.numberOfChannels;
      }
      pcm = { samples, sampleRate: decoded.sampleRate };
    } catch {
      return out;
    } finally {
      try { await decoder.close(); } catch { /* ignore */ }
    }
  }
  if (!pcm?.samples?.length || !pcm.sampleRate) return out;
  const { samples, sampleRate } = pcm;
  for (const cue of archive.compactCues) {
    if (!cue?.id) continue;
    const cStart = Number(cue.compactStart);
    const cEnd = Number(cue.compactEnd);
    if (!Number.isFinite(cStart) || !Number.isFinite(cEnd) || cEnd <= cStart) continue;
    const s0 = Math.max(0, Math.min(samples.length, Math.round(cStart * sampleRate)));
    const s1 = Math.max(s0, Math.min(samples.length, Math.round(cEnd * sampleRate)));
    if (s1 <= s0) continue;
    const slice = samples.subarray(s0, s1);
    out.set(String(cue.id), {
      blob: encodeMonoWav(slice, sampleRate),
      audioSeconds: slice.length / sampleRate,
    });
  }
  return out;
}
