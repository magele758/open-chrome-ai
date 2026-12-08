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
  cleanExpiredMediaArchives,
  deleteMediaArchive,
  mapTimelineToCompact,
  enforceArchiveStorageBudget,
  ARCHIVE_TTL_DAYS,
} from "../lib/audio-composer.js";
import { muxOpusPacketsToOgg, isValidAudioHeader, encodeAudioForStorage, audioExtensionForMime, oggCrc32 } from "../lib/audio-codec.js";
import { idbSet, idbGet } from "../lib/idb-kv.js";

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

console.log("--- 4. Testing Stale / Corrupted Blob Handling & Upgrade ---");
// Simulate a legacy archive containing a corrupted/stale blob (arrayBuffer fails)
const deadBlob = {
  size: 1000,
  arrayBuffer: async () => { throw new Error("net::ERR_FILE_NOT_FOUND"); },
};
await idbSet("pl.media.archive.corrupt-video", {
  videoId: "corrupt-video",
  expireAt: now + 3600 * 1000,
  compactAudioBlob: deadBlob,
  hasCompactAudio: true,
});

const corruptLoad = await loadFullMediaArchive("corrupt-video");
assert.equal(corruptLoad, null, "Corrupt archive with dead blob is safely purged and returns null");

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
globalThis.AudioData = class { constructor(init) { this.init = init; } close() {} };
globalThis.AudioEncoder = class {
  static async isConfigSupported(config) { return { supported: config.codec === "opus" }; }
  constructor({ output }) { this.output = output; this.encodeQueueSize = 0; }
  configure(config) { configured = config; }
  encode() { encoded++; this.output({ byteLength: packetSize, copyTo: dest => dest.fill(0xf8) }, {}); }
  async flush() {}
  close() {}
};
try {
  const opus = await encodeAudioForStorage(fakeWav, { bitrate: 16000 });
  assert.equal(opus.compressed, true);
  assert.equal(opus.mime, "audio/ogg; codecs=opus");
  assert.ok(isValidAudioHeader(opus.buffer) && opus.buffer.byteLength < wavBytes.byteLength, "smaller Ogg output");
  assert.equal(encoded, 101, "2 s + 312 pre-skip flush => 101 frames of 20 ms");
  assert.equal(configured.bitrate, 16000);
  assert.equal(configured.sampleRate, 48000);
  // Output not smaller than the source => keep the original.
  packetSize = 2000;
  assert.equal((await encodeAudioForStorage(fakeWav)).compressed, false);
  packetSize = 20;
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

