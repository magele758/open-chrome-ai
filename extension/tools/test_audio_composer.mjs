import { installMemoryIndexedDB } from "./idb_mem.mjs";
installMemoryIndexedDB();

import assert from "node:assert/strict";
import { encodeMonoWav } from "../lib/tts.js";
import {
  extractPcmSamplesFromWav,
  composeFullDubTrack,
  composeCompactDubTrack,
  calculateExpireAt,
  isArchiveExpired,
  saveFullMediaArchive,
  loadFullMediaArchive,
  loadArchiveMeta,
  listDubArchives,
  cleanExpiredMediaArchives,
  deleteMediaArchive,
  mapTimelineToCompact,
  enforceArchiveStorageBudget,
  ARCHIVE_PREFIX,
  ARCHIVE_TTL_DAYS,
} from "../lib/audio-composer.js";
import { AUDIO_STORAGE_BITRATE, muxOpusPacketsToOgg, isValidAudioHeader, encodeAudioForStorage, audioExtensionForMime, oggCrc32 } from "../lib/audio-codec.js";
import { idbSet, idbGet, idbDel } from "../lib/idb-kv.js";
import { loadTimelineArchive, playTimelineArchive } from "../lib/timeline-archive.js";

console.log("--- 1. Testing PCM Extraction & Encoding ---");
const sampleRate = 16000;
const tone = new Float32Array(sampleRate); // 1 second of tone
for (let i = 0; i < tone.length; i++) {
  tone[i] = Math.sin(2 * Math.PI * 440 * (i / sampleRate)) * 0.5;
}
const wavBlob = encodeMonoWav(tone, sampleRate);
const arrayBuf = await wavBlob.arrayBuffer();
const pcm = extractPcmSamplesFromWav(arrayBuf);
assert.ok(pcm, "PCM should be extracted");
assert.equal(pcm.sampleRate, 16000, "Sample rate matches");
assert.equal(pcm.samples.length, 16000, "Sample count matches");
console.log("PASS: PCM extraction and encoding");

console.log("--- 2. Testing Compose Full Dub Track ---");
// Segment 1 at 0.5s, Segment 2 at 2.0s
const seg1Samples = new Float32Array(8000); // 0.5s
seg1Samples.fill(0.3);
const seg2Samples = new Float32Array(16000); // 1.0s
seg2Samples.fill(0.6);

const seg1Blob = encodeMonoWav(seg1Samples, sampleRate);
const seg2Blob = encodeMonoWav(seg2Samples, sampleRate);

const fullTrackBlob = await composeFullDubTrack([
  { start: 0.5, end: 1.0, blob: seg1Blob },
  { start: 2.0, end: 3.0, blob: seg2Blob },
], { sampleRate, totalDuration: 3.5 });

assert.ok(fullTrackBlob, "Full track blob generated");
assert.equal(fullTrackBlob.type, "audio/wav");
const fullTrackPcm = extractPcmSamplesFromWav(await fullTrackBlob.arrayBuffer());
assert.ok(fullTrackPcm, "Full track extracted");
assert.ok(fullTrackPcm.samples.length >= 3.0 * sampleRate, "Total samples >= 3s");
// Check that silence exists before 0.5s
assert.equal(fullTrackPcm.samples[Math.floor(0.1 * sampleRate)], 0, "Silence before seg1");
// Check that audio exists at 0.6s
assert.ok(Math.abs(fullTrackPcm.samples[Math.floor(0.6 * sampleRate)] - 0.3) < 0.05, "Seg1 placed at 0.5s");
// Check that silence exists between 1.5s and 1.9s
assert.equal(fullTrackPcm.samples[Math.floor(1.5 * sampleRate)], 0, "Silence between segments");
// Check that seg2 exists at 2.2s
assert.ok(Math.abs(fullTrackPcm.samples[Math.floor(2.2 * sampleRate)] - 0.6) < 0.05, "Seg2 placed at 2.0s");
console.log("PASS: Compose full dub track with correct timestamps");

console.log("--- 2.1 Testing Compose Compact Dub Track ---");
// Compact mode: seg1 (0.5s) + 0.25s gap + seg2 (1.0s) = 1.75s total! (No long video pause)
const compactRes = await composeCompactDubTrack([
  { id: "line-1", zh: "第一句", src: "sentence one", blob: seg1Blob },
  { id: "line-2", zh: "第二句", src: "sentence two", blob: seg2Blob },
], { sampleRate, gapMs: 250 });

assert.ok(compactRes.blob, "Compact blob generated");
assert.equal(compactRes.cues.length, 2, "2 cues returned");
assert.equal(compactRes.cues[0].compactStart, 0, "First cue starts at 0s");
assert.equal(compactRes.cues[0].compactEnd, 0.5, "First cue ends at 0.5s");
assert.equal(compactRes.cues[1].compactStart, 0.75, "Second cue starts after 0.25s gap (0.75s)");
assert.equal(compactRes.cues[1].compactEnd, 1.75, "Second cue ends at 1.75s");
assert.ok(Math.abs(compactRes.duration - 1.75) < 0.01, "Total compact duration is 1.75s");
assert.equal(compactRes.sampleRate, sampleRate);

let contexts = 0, decodes = 0, closes = 0;
globalThis.AudioContext = class {
  constructor() { contexts++; }
  async decodeAudioData(buffer) {
    decodes++;
    if (new Uint8Array(buffer)[0] === 0) throw new Error("decode failed");
    return {
      length: sampleRate / 2,
      sampleRate,
      numberOfChannels: 2,
      getChannelData: c => new Float32Array(sampleRate / 2).fill(c ? 0.75 : 0.25),
    };
  }
  async close() { closes++; }
};
try {
  const nonWav = new Blob([Uint8Array.of(1)], { type: "audio/ogg" });
  const mixed = await composeCompactDubTrack([{ blob: nonWav }, { blob: seg1Blob }, { blob: nonWav }]);
  assert.deepEqual([contexts, decodes, closes], [1, 2, 1], "Non-WAV segments share one decoder");
  const mixedPcm = extractPcmSamplesFromWav(await mixed.blob.arrayBuffer());
  assert.ok(Math.abs(mixedPcm.samples[0] - 0.5) < 0.001, "Downmix still averages both channels");
  const badClip = new Blob([Uint8Array.of(0)], { type: "audio/ogg" });
  await assert.rejects(composeCompactDubTrack([{ blob: nonWav }, { blob: badClip }]), /decode failed/);
  assert.deepEqual([contexts, decodes, closes], [2, 4, 2], "Decoder closes after a failed segment");
} finally {
  delete globalThis.AudioContext;
}
console.log("PASS: Compose compact dub track without video timeline gaps");

console.log("--- 3. Testing 7-Day TTL Expiration & Storage ---");
const now = Date.now();
const expireAt = calculateExpireAt(now);
assert.equal(Math.round((expireAt - now) / (24 * 3600 * 1000)), 7, "TTL is 7 days");
assert.equal(isArchiveExpired(expireAt), false, "Fresh archive is not expired");
assert.equal(isArchiveExpired(now - 1000), true, "Past timestamp is expired");

await saveFullMediaArchive({
  videoId: "test-video-1",
  title: "Test Video 1",
  url: "https://example.com/v1",
  duration: 120,
  lines: [{ start: 0, zh: "你好" }],
  audioBlob: fullTrackBlob,
});

const loaded = await loadFullMediaArchive("test-video-1");
assert.ok(loaded, "Archive loaded successfully");
assert.equal(loaded.title, "Test Video 1");
assert.equal(loaded.remainingDays, 7);
assert.ok(loaded.hasAudio);

// Test expired cleanup
await idbSet("pl.media.archive.expired-video", {
  videoId: "expired-video",
  expireAt: now - 3600 * 1000, // expired 1h ago
});

const deleted = await cleanExpiredMediaArchives();
assert.ok(deleted.includes("pl.media.archive.expired-video"), "Expired archive cleaned");
const expiredLoad = await loadFullMediaArchive("expired-video");
assert.equal(expiredLoad, null, "Expired archive cannot be loaded");
console.log("PASS: 7-Day TTL archive storage & automatic cleanup");

console.log("--- 3.1 Testing lightweight archive metadata ---");
const metadataDb = installMemoryIndexedDB();
const archiveGets = [];
const openMemory = indexedDB.open;
indexedDB.open = (...args) => {
  const request = openMemory(...args);
  const db = request.result;
  const transaction = db.transaction.bind(db);
  db.transaction = (...transactionArgs) => {
    const tx = transaction(...transactionArgs);
    const objectStore = tx.objectStore.bind(tx);
    tx.objectStore = (...storeArgs) => {
      const store = objectStore(...storeArgs);
      const get = store.get.bind(store);
      store.get = key => {
        if (key.startsWith("pl.media.archive.")) archiveGets.push(key);
        return get(key);
      };
      return store;
    };
    return tx;
  };
  return request;
};

for (const [id, expiry] of [["still-valid", now + 60000], ["indexed-expired", now - 1000], ["legacy", now + 60000]]) {
  await idbSet(`pl.media.archive.${id}`, {
    videoId: id, expireAt: expiry, audioBuffer: new ArrayBuffer(1024 * 1024), complete: true,
    processingVersion: "current-version",
  });
  if (id !== "legacy") {
    await idbSet(`pl.media.info.${id}`, { id, expireAt: expiry, complete: true, processingVersion: "current-version" });
  }
}
assert.equal((await loadArchiveMeta("still-valid")).processingVersion, "current-version");
assert.equal(await loadArchiveMeta("indexed-expired"), null);
assert.deepEqual(archiveGets, [], "Current metadata never loads an archive record");
assert.equal((await loadArchiveMeta("legacy")).processingVersion, "current-version");
assert.equal((await loadArchiveMeta("legacy")).complete, true);
assert.deepEqual(archiveGets, ["pl.media.archive.legacy"], "Missing metadata is backfilled once");
await idbSet("pl.media.info.legacy", { id: "legacy", expireAt: now + 60000 });
assert.equal((await loadArchiveMeta("legacy")).processingVersion, "current-version", "Older indexes are upgraded");
assert.equal((await loadArchiveMeta("legacy")).complete, true);
assert.deepEqual(archiveGets, ["pl.media.archive.legacy", "pl.media.archive.legacy"]);

archiveGets.length = 0;
assert.deepEqual(await cleanExpiredMediaArchives(), ["pl.media.archive.indexed-expired"]);
assert.deepEqual(archiveGets, [], "Indexed archives are kept or removed without deserializing their audio");
assert.ok(metadataDb.has("pl.media.archive.still-valid"));
assert.ok(!metadataDb.has("pl.media.archive.indexed-expired") && !metadataDb.has("pl.media.info.indexed-expired"));
console.log("PASS: Archive metadata lookup and expiration skip full audio for indexed records");

console.log("--- 3.2 Testing subtitle-only archive ---");
const archiveTestDb = installMemoryIndexedDB();
const subtitles = {
  videoId: "subtitles",
  title: "Subtitle Archive",
  url: "https://example.com/subtitles",
  timelineMode: "subtitle-only",
  duration: 120,
  lines: [{ start: 1, end: 3, zh: "你好" }],
  cues: [{ start: 1, end: 3, text: "Hello" }],
  complete: true,
};
const savedSubtitles = await saveFullMediaArchive(subtitles);
for (const record of [
  savedSubtitles,
  await idbGet("pl.media.archive.subtitles"),
  await loadFullMediaArchive("subtitles"),
]) {
  assert.equal(record.timelineMode, "subtitle-only");
  assert.equal(record.hasAudio, false);
  assert.equal(record.hasCompactAudio, false);
  assert.equal(record.audioBuffer, null);
  assert.equal(record.compactAudioBuffer, null);
  assert.deepEqual(record.lines, subtitles.lines);
  assert.deepEqual(record.cues, subtitles.cues);
  assert.equal(record.complete, true);
}
assert.equal(savedSubtitles.audioBlob, null);
assert.equal((await loadFullMediaArchive("subtitles")).compactAudioBlob, null);

const subtitleMeta = await loadArchiveMeta("subtitles");
assert.equal(subtitleMeta.timelineMode, "subtitle-only");
assert.equal(subtitleMeta.hasAudio, false);
assert.equal(subtitleMeta.hasCompactAudio, false);
assert.equal(subtitleMeta.byteLength, 0);
assert.equal(subtitleMeta.playable, true);
assert.equal(subtitleMeta.complete, true);
await saveFullMediaArchive({ ...subtitles, videoId: "incomplete-subtitles", complete: false });
await saveFullMediaArchive({ ...subtitles, videoId: "empty-subtitles", lines: [] });
await saveFullMediaArchive({ ...subtitles, videoId: "implicit-subtitles", timelineMode: undefined });
assert.deepEqual(await listDubArchives(), [subtitleMeta], "Only the complete, explicit subtitle archive is listed");
assert.equal((await loadArchiveMeta("incomplete-subtitles")).playable, false);
assert.equal((await loadArchiveMeta("empty-subtitles")).timelineMode, "direct");
assert.equal((await loadArchiveMeta("implicit-subtitles")).timelineMode, "direct");
await idbDel("pl.media.info.subtitles");
assert.deepEqual(await listDubArchives(), [subtitleMeta], "Listing can rederive subtitle metadata");
assert.deepEqual(await loadArchiveMeta("subtitles"), subtitleMeta, "Missing subtitle metadata is backfilled");
console.log("PASS: Subtitle-only archives preserve lines and cues, load without audio, and appear in ready lists");

console.log("--- 3.3 Testing subtitle-only timeline playback ---");
const subtitlePart = "https://www.bilibili.com/video/BV123456?p=1";
const playbackSubtitles = { ...subtitles, videoId: "bili:BV123456", url: subtitlePart };
const subtitleKey = "pl.media.archive.bili:BV123456";
await saveFullMediaArchive(playbackSubtitles);
const subtitleRecord = await idbGet(subtitleKey);
const subtitleArchive = await loadTimelineArchive(subtitlePart);
assert.deepEqual(subtitleArchive, {
  audioBlob: null, duration: subtitles.duration, lines: subtitles.lines, cues: subtitles.cues,
  compactMapped: false, subtitleOnly: true,
});
assert.equal(await loadTimelineArchive(subtitlePart, { requireAudio: true }), null);
await idbSet(`${subtitleKey}:p2`, subtitleRecord);
assert.equal(await loadTimelineArchive(subtitlePart.replace("p=1", "p=2")), null);

const videoCalls = [];
const subtitleEvents = [];
const subtitleStates = [
  { currentTime: 1.5 },
  { currentTime: 1.5, paused: true },
  { currentTime: 4 },
  { currentTime: 2, seekRevision: 1 },
  { ended: true },
];
const subtitleResult = await playTimelineArchive(subtitleArchive, {
  async video(command, args) {
    if (command === "state") return { ok: true, ...subtitleStates.shift() };
    videoCalls.push([command, args]);
    return { ok: true, paused: false };
  },
  signal: new AbortController().signal,
  onEvent: event => subtitleEvents.push(event),
  createAudio: () => assert.fail("Subtitle playback must leave audio alone"),
});
assert.deepEqual(videoCalls, [["watch", { initiallyPlaying: true }], ["control", { action: "play", system: true }], ["unwatch", undefined]]);
const subtitleStatus = { type: "status", message: "正在显示已缓存的中文字幕" };
const subtitleLineEvent = { ...subtitles.lines[0], type: "line", editable: false };
assert.deepEqual(subtitleEvents, [subtitleStatus, subtitleLineEvent, { ...subtitleStatus, clearLine: true }, subtitleLineEvent]);
assert.equal(subtitleResult.complete, true);
assert.equal(subtitleResult.mode, "audio");
assert.deepEqual(subtitleResult.lines, subtitles.lines);
assert.deepEqual(subtitleResult.captions.cues.map(cue => cue.text), ["你好"]);

const abortPlayback = new AbortController();
const abortCommands = [];
await assert.rejects(playTimelineArchive(subtitleArchive, {
  async video(command) {
    abortCommands.push(command);
    if (command === "state") abortPlayback.abort();
    return { ok: true, paused: false };
  },
  signal: abortPlayback.signal,
  onEvent() {},
}), { name: "AbortError" });
assert.deepEqual(abortCommands, ["watch", "control", "state", "unwatch"]);

for (const change of [
  { complete: false },
  { lines: [] },
  { audioBuffer: new ArrayBuffer(256) },
  { compactAudioBuffer: arrayBuf },
  { expireAt: now - 1000 },
]) {
  await idbSet(subtitleKey, { ...subtitleRecord, ...change });
  assert.equal(await loadTimelineArchive(subtitlePart), null);
}
console.log("PASS: Subtitle replay follows video and preserves original audio through playback and cancellation");

console.log("--- 4. Testing Stale / Corrupted Blob Handling & Upgrade ---");
// Simulate a legacy archive containing a corrupted/stale blob (arrayBuffer fails)
const corruptKey = ARCHIVE_PREFIX + "corrupt-video";
assert.ok(await idbSet(corruptKey, {
  videoId: "corrupt-video",
  expireAt: now + 3600 * 1000,
  compactAudioBlob: wavBlob,
  hasCompactAudio: true,
}));
archiveTestDb.get(corruptKey).compactAudioBlob.arrayBuffer = async () => { throw new Error("net::ERR_FILE_NOT_FOUND"); };

const corruptLoad = await loadFullMediaArchive("corrupt-video");
assert.equal(corruptLoad, null, "Corrupt archive with dead blob is safely purged and returns null");
assert.equal(await idbGet(corruptKey), undefined, "Corrupt archive key is purged");

// Simulate a legacy archive with readable blob that gets upgraded
const validLegacyBlob = new Blob([new Uint8Array(200)], { type: "audio/wav" });
await idbSet("pl.media.archive.legacy-video", {
  videoId: "legacy-video",
  expireAt: now + 3600 * 1000,
  compactAudioBlob: validLegacyBlob,
  hasCompactAudio: true,
});
const legacyLoad = await loadFullMediaArchive("legacy-video");
assert.ok(legacyLoad, "Legacy archive is upgraded");
assert.ok(legacyLoad.compactAudioBlob instanceof Blob, "Constructed fresh in-memory Blob");
assert.ok(legacyLoad.compactAudioBuffer instanceof ArrayBuffer, "Upgraded to store ArrayBuffer");
console.log("PASS: Stale / Corrupted blob purge and legacy archive upgrade");

console.log("--- 5. Testing Delete Media Archive ---");
await saveFullMediaArchive({ videoId: "to-delete", title: "del", duration: 10, compactAudioBlob: validLegacyBlob });
assert.ok(await loadFullMediaArchive("to-delete"), "Archive exists before deletion");
await deleteMediaArchive("to-delete");
assert.equal(await loadFullMediaArchive("to-delete"), null, "Archive is deleted after deleteMediaArchive");
console.log("PASS: Delete media archive");

async function pauseLegacyArchiveRead(videoId) {
  const readStarted = Promise.withResolvers();
  const audioBytes = Promise.withResolvers();
  // The memory store clones records on write. Delay the read on the stored Blob.
  archiveTestDb.get(ARCHIVE_PREFIX + videoId).audioBlob.arrayBuffer = () => {
    readStarted.resolve();
    return audioBytes.promise;
  };
  const loading = loadFullMediaArchive(videoId);
  await Promise.race([
    readStarted.promise,
    loading.then(() => assert.fail("Legacy archive load finished before reading its Blob")),
  ]);
  return { loading, audioBytes };
}

{
  const videoId = "delete-during-legacy-upgrade";
  const archiveKey = ARCHIVE_PREFIX + videoId;
  const infoKey = `pl.media.info.${videoId}`;
  const createdAt = Date.now();
  const expireAt = calculateExpireAt(createdAt);
  assert.ok(await idbSet(archiveKey, { videoId, createdAt, expireAt, audioBlob: wavBlob, hasAudio: true }));
  assert.ok(await idbSet(infoKey, { id: videoId, added: createdAt, expireAt, playable: true }));

  const { loading, audioBytes } = await pauseLegacyArchiveRead(videoId);
  try {
    await deleteMediaArchive(videoId);
  } finally {
    audioBytes.resolve(arrayBuf);
  }
  await loading;

  assert.equal(await idbGet(archiveKey), undefined, "Legacy upgrade cannot restore the deleted archive");
  assert.equal(await idbGet(infoKey), undefined, "Metadata stays deleted after legacy upgrade");
  assert.ok(!(await listDubArchives()).some(row => row.id === videoId), "Deleted legacy archive stays out of the list");
  console.log("PASS: Delete media archive during legacy upgrade");
}

{
  const videoId = "replace-during-legacy-read";
  const archiveKey = ARCHIVE_PREFIX + videoId;
  const infoKey = `pl.media.info.${videoId}`;
  assert.ok(await idbSet(archiveKey, {
    videoId, createdAt: 1, expireAt: calculateExpireAt(), audioBlob: wavBlob, hasAudio: true,
  }));

  const { loading, audioBytes } = await pauseLegacyArchiveRead(videoId);
  const replacement = await saveFullMediaArchive({ videoId, title: "Replacement", audioBlob: fullTrackBlob, complete: true });
  audioBytes.reject(new Error("net::ERR_FILE_NOT_FOUND"));
  assert.equal(await loading, null, "The stale corrupt archive cannot be loaded");

  assert.equal((await idbGet(archiveKey))?.createdAt, replacement.createdAt, "Corrupt cleanup preserves the replacement archive");
  assert.equal((await idbGet(infoKey))?.added, replacement.createdAt, "Corrupt cleanup preserves the replacement metadata");
  console.log("PASS: Stale corrupt archive read preserves a concurrent replacement");
}

console.log("--- 6. Testing Ogg/Opus muxer ---");
const silence = Uint8Array.from([0xf8, 0xff, 0xfe]); // valid 20 ms CELT silence packet
const oggBuf = muxOpusPacketsToOgg(Array.from({ length: 120 }, () => silence), { serialNumber: 0x1234abcd });
const ogg = new Uint8Array(oggBuf);
assert.ok(isValidAudioHeader(ogg), "Ogg header is recognised");
// Independent bitwise CRC (poly 0x04C11DB7, MSB-first, init 0, no xorout).
const refCrc = bytes => {
  let crc = 0;
  for (const b of bytes) {
    crc ^= b << 24;
    for (let k = 0; k < 8; k++) crc = (crc & 0x80000000) ? (crc << 1) ^ 0x04c11db7 : crc << 1;
  }
  return crc >>> 0;
};
const pages = [];
for (let off = 0; off < ogg.length; ) {
  assert.equal(String.fromCharCode(...ogg.subarray(off, off + 4)), "OggS", "page magic");
  const dv = new DataView(ogg.buffer, off);
  const nseg = ogg[off + 26];
  let body = 0;
  for (let i = 0; i < nseg; i++) body += ogg[off + 27 + i];
  const size = 27 + nseg + body;
  const page = ogg.slice(off, off + size);
  const stored = new DataView(page.buffer).getUint32(22, true);
  page.fill(0, 22, 26);
  assert.equal(refCrc(page), stored, "page CRC matches reference");
  assert.equal(oggCrc32(page), stored, "oggCrc32 matches");
  pages.push({ type: ogg[off + 4 + 1], granule: dv.getBigInt64(6, true), serial: dv.getUint32(14, true), seq: dv.getUint32(18, true), body: ogg.slice(off + 27 + nseg, off + size) });
  off += size;
}
assert.ok(pages.length >= 5, "head + tags + >=3 audio pages (120 packets / 50 per page)");
assert.equal(pages[0].type, 0x02, "BOS on first page");
assert.equal(String.fromCharCode(...pages[0].body.subarray(0, 8)), "OpusHead");
assert.equal(pages[0].body[8], 1, "OpusHead version 1");
assert.equal(pages[0].body[9], 1, "mono");
assert.equal(new DataView(pages[0].body.buffer, pages[0].body.byteOffset).getUint16(10, true), 312, "pre-skip");
assert.equal(String.fromCharCode(...pages[1].body.subarray(0, 8)), "OpusTags");
assert.deepEqual(pages.map(p => p.seq), pages.map((_, i) => i), "sequence numbers are contiguous");
assert.ok(pages.every(p => p.serial === 0x1234abcd), "serial is shared");
assert.equal(pages.at(-1).type & 0x04, 0x04, "EOS on last page");
assert.equal(pages.slice(0, -1).filter(p => p.type & 0x04).length, 0, "EOS only on last page");
assert.equal(pages.at(-1).granule, BigInt(120 * 960), "final granule without totalSamples matches total decoded samples");
assert.equal(pages[2].granule, BigInt(50 * 960), "intermediate granule follows RFC 7845 §4.3 without double-counting pre-skip");
const trimmedOgg = new Uint8Array(muxOpusPacketsToOgg(Array.from({ length: 101 }, () => silence), { serialNumber: 0x5678, totalSamples: 96000 }));
const trimmedPages = [];
for (let off = 0; off < trimmedOgg.length; ) {
  const dv = new DataView(trimmedOgg.buffer, off);
  const nseg = trimmedOgg[off + 26];
  let body = 0;
  for (let i = 0; i < nseg; i++) body += trimmedOgg[off + 27 + i];
  trimmedPages.push({ granule: dv.getBigInt64(6, true) });
  off += 27 + nseg + body;
}
assert.equal(trimmedPages[2].granule, BigInt(50 * 960), "trimmed intermediate granule");
assert.equal(trimmedPages.at(-1).granule, BigInt(312 + 96000), "trimmed EOS granule preserves full totalSamples after pre-skip");
assert.ok(isValidAudioHeader(await wavBlob.arrayBuffer()) && !isValidAudioHeader(new Uint8Array(64)), "header validation");
assert.equal(audioExtensionForMime("audio/ogg; codecs=opus"), ".ogg");
console.log("PASS: Ogg/Opus muxer");

console.log("--- 6.1 Testing encodeAudioForStorage ---");
const fakeWav = encodeMonoWav(new Float32Array(24000 * 2).fill(0.1), 24000); // 2 s @ 24 kHz
const wavBytes = await fakeWav.arrayBuffer();
const plain = await encodeAudioForStorage(fakeWav);
assert.equal(plain.compressed, false, "Node has no WebCodecs: falls back");
assert.equal(plain.buffer.byteLength, wavBytes.byteLength);
assert.equal(plain.mime, "audio/wav");
const alreadyOgg = await encodeAudioForStorage(new Blob([oggBuf], { type: "audio/ogg" }));
assert.deepEqual([alreadyOgg.compressed, alreadyOgg.mime, alreadyOgg.buffer.byteLength], [true, "audio/ogg", oggBuf.byteLength]);
assert.deepEqual(await encodeAudioForStorage(null), { buffer: null, mime: "audio/wav", compressed: false });
let configured, encoded = 0, packetSize = 20;
const probedBitrates = [];
globalThis.AudioData = class { constructor(init) { this.init = init; } close() {} };
const SupportedEncoder = class {
  static async isConfigSupported(config) {
    probedBitrates.push(config.bitrate);
    return { supported: config.codec === "opus" };
  }
  constructor({ output }) { this.output = output; this.encodeQueueSize = 0; }
  configure(config) { configured = config; }
  encode() { encoded++; this.output({ byteLength: packetSize, copyTo: dest => dest.fill(0xf8) }, {}); }
  async flush() {}
  close() {}
};
globalThis.AudioEncoder = SupportedEncoder;
try {
  const opus = await encodeAudioForStorage(fakeWav, { bitrate: 16000 });
  assert.equal(opus.compressed, true);
  assert.equal(opus.mime, "audio/ogg; codecs=opus");
  assert.ok(isValidAudioHeader(opus.buffer) && opus.buffer.byteLength < wavBytes.byteLength, "smaller Ogg output");
  assert.equal(encoded, 101, "2 s + 312 pre-skip flush => 101 frames of 20 ms");
  assert.equal(configured.bitrate, 16000);
  assert.equal(configured.sampleRate, 48000);
  await Promise.all([encodeAudioForStorage(fakeWav, { bitrate: 16000 }), encodeAudioForStorage(fakeWav, { bitrate: 16000 })]);
  assert.deepEqual(probedBitrates, [16000], "Repeated requests share the capability probe for this encoder and bitrate");
  // Output not smaller than the source => keep the original.
  packetSize = 2000;
  assert.equal((await encodeAudioForStorage(fakeWav)).compressed, false);
  assert.deepEqual(probedBitrates, [16000, AUDIO_STORAGE_BITRATE], "A different bitrate gets its own probe");
  packetSize = 20;

  let wavReads = 0;
  const materialize = compactRes.blob.arrayBuffer.bind(compactRes.blob);
  compactRes.blob.arrayBuffer = () => {
    wavReads++;
    return materialize();
  };
  const compactOpus = await saveFullMediaArchive({ videoId: "compact-opus", compactAudioBlob: compactRes.blob });
  assert.equal(wavReads, 0, "Composed PCM encodes without materializing the WAV");
  assert.equal(compactOpus.compactAudioMime, "audio/ogg; codecs=opus");
  assert.deepEqual(probedBitrates, [16000, AUDIO_STORAGE_BITRATE], "The PCM path shares the Blob encoder's probe");

  let unsupportedProbes = 0;
  globalThis.AudioEncoder = class {
    static async isConfigSupported() { unsupportedProbes++; return { supported: false }; }
    constructor() { assert.fail("An unsupported encoder must not be instantiated"); }
  };
  const compactFallback = await saveFullMediaArchive({ videoId: "compact-wav", compactAudioBlob: compactRes.blob });
  assert.equal(wavReads, 1, "Unsupported Opus uses the existing WAV");
  assert.equal(compactFallback.compactAudioMime, "audio/wav");
  assert.equal((await encodeAudioForStorage(fakeWav)).compressed, false);
  assert.equal(unsupportedProbes, 1, "A swapped constructor has its own capability cache");
  globalThis.AudioEncoder = SupportedEncoder;
  assert.equal((await encodeAudioForStorage(fakeWav)).compressed, true);
  assert.deepEqual(probedBitrates, [16000, AUDIO_STORAGE_BITRATE], "The original constructor retains its cached capabilities");

  globalThis.AudioEncoder.isConfigSupported = async () => { throw new Error("boom"); };
  assert.equal((await encodeAudioForStorage(fakeWav)).compressed, false, "errors never throw");
} finally {
  delete globalThis.AudioEncoder;
  delete globalThis.AudioData;
}
console.log("PASS: encodeAudioForStorage");

console.log("--- 7. Testing single-track compact-mapped archive ---");
installMemoryIndexedDB();
const mapLines = [{ id: "a", start: 10, end: 12, zh: "甲" }, { id: "b", start: 20, end: 22, zh: "乙" }];
const mapCues = [{ id: "a", compactStart: 0, compactEnd: 1.5 }, { id: "b", compactStart: 1.75, compactEnd: 3 }];
const compactWav = encodeMonoWav(new Float32Array(16000 * 3).fill(0.2), 16000);
const saved = await saveFullMediaArchive({
  videoId: "mapped", title: "Mapped", duration: 30, complete: true,
  lines: mapLines, compactCues: mapCues, audioBlob: fullTrackBlob, compactAudioBlob: compactWav,
});
assert.equal(saved.timelineMode, "compact-mapped");
const rawMapped = await idbGet("pl.media.archive.mapped");
assert.equal(rawMapped.audioBuffer, null, "full-length track is not persisted");
assert.ok(rawMapped.compactAudioBuffer.byteLength > 100);
const mappedInfo = await idbGet("pl.media.info.mapped");
assert.equal(mappedInfo.byteLength, rawMapped.compactAudioBuffer.byteLength);
assert.deepEqual([mappedInfo.timelineMode, mappedInfo.hasAudio, mappedInfo.hasCompactAudio, mappedInfo.playable], ["compact-mapped", true, true, true]);
assert.equal(mappedInfo.compactAudioMime, "audio/wav");
const mappedLoaded = await loadFullMediaArchive("mapped");
assert.equal(mappedLoaded.audioBlob, null);
assert.ok(mappedLoaded.hasAudio && mappedLoaded.hasCompactAudio);
assert.equal(mappedLoaded.compactAudioBlob.type, "audio/wav");
// Without cue mapping the compact blob stays a plain (legacy-style) compact track.
await saveFullMediaArchive({ videoId: "bare", complete: true, compactAudioBlob: compactWav });
const bare = await loadFullMediaArchive("bare");
assert.deepEqual([bare.timelineMode, bare.hasAudio, bare.hasCompactAudio], ["direct", false, true]);
console.log("PASS: compact-mapped single-track archive");

console.log("--- 7.1 Testing mapTimelineToCompact ---");
const at = t => mapTimelineToCompact(mapLines, mapCues, t);
assert.equal(at(10.5).active, true);
assert.ok(Math.abs(at(10.5).compactTime - 0.5) < 1e-9, "offset within first cue");
assert.ok(Math.abs(at(21).compactTime - 2.75) < 1e-9, "offset within second cue");
assert.equal(at(5).active, false, "before first line");
assert.equal(at(13).active, false, "silent gap");
assert.equal(at(-1).active, false);
assert.equal(mapTimelineToCompact([], mapCues, 10.5).active, false);

const tiedLines = [{ id: "first", start: 10, end: 20 }, { start: 10, end: 11 }, { id: "next", start: 12, end: 14 }];
const tiedCues = [{ id: "first", compactStart: 0, compactEnd: 2 }, { compactStart: 4, compactEnd: 5 }, { id: "next", compactStart: 6, compactEnd: 8 }];
assert.strictEqual(mapTimelineToCompact(tiedLines, tiedCues, 10.5).line, tiedLines[0], "Equal starts keep stable line order");
assert.deepEqual(mapTimelineToCompact(tiedLines, tiedCues, 12.5), {
  active: false, line: tiedLines[0], cue: tiedCues[0],
}, "The first overlapping video slot remains selected when its dubbing ends");
assert.strictEqual(mapTimelineToCompact(tiedLines, [tiedCues[2], tiedCues[0], tiedCues[1]], 10.5).cue, tiedCues[0], "ID matches take precedence over position");
const positionalLine = [{ id: "missing", start: 2, end: 4 }];
assert.strictEqual(mapTimelineToCompact(positionalLine, tiedCues, 3).cue, tiedCues[0], "Legacy tracks retain positional cue fallback");

let startReads = 0, cueReads = 0;
const manyCues = Array.from({ length: 1500 }, (_, i) => ({
  id: i, get compactStart() { cueReads++; return i * 2; }, compactEnd: i * 2 + 1,
}));
const manyLines = Array.from({ length: manyCues.length }, (_, i) => ({
  id: i, get start() { startReads++; return i * 3; }, end: i * 3 + 1,
})).reverse();
for (let step = 0; step < 3000; step++) {
  const i = (step * 41) % manyCues.length;
  const mapped = mapTimelineToCompact(manyLines, manyCues, i * 3 + 0.5);
  assert.equal(mapped.line?.id, i);
  assert.equal(mapped.compactTime, i * 2 + 0.5);
  assert.equal(mapTimelineToCompact(manyLines, manyCues, i * 3 + 1.5).active, false);
}
assert.deepEqual([startReads, cueReads], [1500, 1500], "Thousands of queries reuse the original sorted index");
const replacementCues = manyCues.slice();
replacementCues[0] = { id: 0, compactStart: 6000, compactEnd: 6001 };
assert.equal(mapTimelineToCompact(manyLines, replacementCues, 0.5).compactTime, 6000.5, "Replacing the cues invalidates the index");
replacementCues.push({ id: "extra", compactStart: 7000, compactEnd: 7001 });
manyLines.push({ id: "extra", start: 4501, end: 4502 });
assert.equal(mapTimelineToCompact(manyLines, replacementCues, 4501.5).compactTime, 7000.5, "Appends invalidate the index");
manyLines.pop();
assert.equal(mapTimelineToCompact(manyLines, replacementCues, 4501.5).active, false, "Line length alone invalidates the index");
replacementCues.shift();
assert.equal(mapTimelineToCompact(manyLines, replacementCues, 0.5).compactTime, 7000.5, "Cue length alone invalidates the index");
console.log("PASS: mapTimelineToCompact");

console.log("--- 7.2 Testing archive LRU budget ---");
installMemoryIndexedDB();
const pause = () => new Promise(resolve => setTimeout(resolve, 5));
for (const id of ["a", "b", "c"]) {
  await saveFullMediaArchive({ videoId: id, complete: true, audioBlob: wavBlob });
  await pause();
}
const wavSize = wavBlob.size;
// Unindexed legacy record, older than the rest.
await idbSet("pl.media.archive.old", { videoId: "old", createdAt: 1, expireAt: Date.now() + 60000, audioBuffer: new ArrayBuffer(wavSize), hasAudio: true });
assert.deepEqual(await enforceArchiveStorageBudget(10 * wavSize), [], "within budget: nothing evicted");
assert.ok(await idbGet("pl.media.info.old"), "legacy info backfilled");
assert.deepEqual(await enforceArchiveStorageBudget(3 * wavSize, { excludeVideoId: "c" }), ["old"], "oldest evicted first");
assert.deepEqual(await enforceArchiveStorageBudget(wavSize, { excludeVideoId: "a" }), ["b", "c"], "excluded id survives");
assert.ok(await loadFullMediaArchive("a") && !await loadFullMediaArchive("b") && !await idbGet("pl.media.info.b"));
await idbSet("pl.media.archive.stale", { videoId: "stale", createdAt: 1, expireAt: Date.now() - 1000, audioBuffer: new ArrayBuffer(wavSize) });
assert.deepEqual(await enforceArchiveStorageBudget(10 * wavSize), ["stale"], "expired dropped");
console.log("PASS: archive LRU budget");

assert.equal(mapTimelineToCompact(
  [{ id: "a", start: 0, end: 1 }, { id: "b", start: 1, end: 2 }],
  [{ id: "a", compactStart: 0, compactEnd: 2 }, { id: "b", compactStart: 2.25, compactEnd: 3.25 }],
  1.25,
).line?.id, "b", "overrunning first clip must not shadow the start of the next line");
console.log("ALL AUDIO COMPOSER TESTS PASSED!");

