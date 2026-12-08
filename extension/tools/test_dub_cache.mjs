import { installMemoryIndexedDB } from "./idb_mem.mjs";
installMemoryIndexedDB();

import assert from "node:assert/strict";
import { clearVideoDubAudioCache, createVideoDubCache, dubKey, pruneDubCache, readDubCache, writeDubCache } from "../lib/dub-cache.js";
import { idbSet, idbGet, idbDel, idbIterate, idbDeletePrefix, idbListKeys, idbValuesWithPrefix } from "../lib/idb-kv.js";
import { encodeMonoWav } from "../lib/tts.js";

let opens = 0, closes = 0, opened;
const openMemory = indexedDB.open;
indexedDB.open = (...args) => {
  opens++;
  const request = openMemory(...args);
  opened = request.result;
  opened.onclose = null;
  opened.close = () => { closes++; };
  return request;
};

console.log("Starting dub-cache test suite...");

// 1. Test Array preservation
const keyArr = await dubKey({ test: "array-preservation" });
const testLines = [
  { id: "cue-0", zh: "第一句翻译", src: "First sentence", speaker: "spk:0" },
  { id: "cue-1", zh: "第二句翻译", src: "Second sentence", speaker: "spk:1" },
];
await writeDubCache(keyArr, testLines);

const loadedLines = await readDubCache(keyArr);
assert.ok(loadedLines, "Array data should be successfully loaded");
assert.ok(Array.isArray(loadedLines), "Data should remain an Array and not be converted to Object");
assert.equal(loadedLines.length, 2, "Array length must match");
assert.equal(loadedLines[0].zh, "第一句翻译", "Array element 0 matches");
assert.equal(loadedLines[1].zh, "第二句翻译", "Array element 1 matches");
console.log("  PASS: Array preservation in writeDubCache and readDubCache");

// 2. Test Plan Object preservation
const keyPlan = await dubKey({ test: "plan-preservation" });
const testPlan = {
  lines: testLines,
  cues: [{ id: "c1", start: 0, end: 5 }],
  context: "测试视频上下文",
  sourceKey: "src-123",
};
await writeDubCache(keyPlan, testPlan);

const loadedPlan = await readDubCache(keyPlan);
assert.ok(loadedPlan, "Plan object should be loaded");
assert.ok(Array.isArray(loadedPlan.lines), "Plan lines must be Array");
assert.ok(Array.isArray(loadedPlan.cues), "Plan cues must be Array");
assert.equal(loadedPlan.context, "测试视频上下文", "Context preserved");
assert.equal(loadedPlan.lines[0].zh, "第一句翻译", "Plan line 0 matches");
console.log("  PASS: Plan object and nested arrays preservation");

// 3. Test Legacy / Corrupted Object Array Auto-Repair
const keyCorrupted = await dubKey({ test: "corrupted-array-repair" });
const corruptedObj = {
  "0": { id: "c0", zh: "修复测试0" },
  "1": { id: "c1", zh: "修复测试1" },
  blob: undefined,
  backgroundBlob: undefined,
  blobBuffer: undefined,
  backgroundBuffer: undefined,
  mime: "audio/wav",
};
await idbSet(keyCorrupted, { expires: Date.now() + 86400000, value: corruptedObj });

const repaired = await readDubCache(keyCorrupted);
assert.ok(repaired, "Corrupted entry should be read and repaired");
assert.ok(Array.isArray(repaired), "Corrupted entry should be auto-repaired to Array");
assert.equal(repaired.length, 2, "Repaired array length should be 2");
assert.equal(repaired[0].zh, "修复测试0", "Repaired item 0 content matches");
assert.equal(repaired[1].zh, "修复测试1", "Repaired item 1 content matches");
console.log("  PASS: Legacy corrupted array object auto-repair");

// 4. Test Audio Blob Serialization & Deserialization
const keyAudio = await dubKey({ test: "audio-blob-handling" });
const dummyBlob = encodeMonoWav(new Float32Array(28).fill(.1), 24000);
const dummyBytes = await dummyBlob.arrayBuffer();
const testAudioItem = {
  id: "dub-audio-1",
  zh: "配音音频",
  audioSeconds: 2.5,
  slotEnd: 2.5,
  blob: dummyBlob,
  backgroundBuffer: dummyBytes,
  backgroundMime: "audio/x-wav",
};
await writeDubCache(keyAudio, testAudioItem);

const loadedAudio = await readDubCache(keyAudio);
assert.ok(loadedAudio, "Audio entry should be loaded");
assert.ok(loadedAudio.blob instanceof Blob, "Audio blob should be reconstructed as in-memory Blob");
assert.equal(loadedAudio.blob.size, 100, "Audio blob size matches original");
assert.equal(loadedAudio.audioSeconds, 2.5, "audioSeconds preserved");
assert.equal(loadedAudio.backgroundBlob.type, "audio/x-wav");
assert.equal(loadedAudio.backgroundBlob.size, 100);
assert.equal((await idbGet(keyAudio)).byteLength, 200);
console.log("  PASS: Audio blob serialization and reconstruction");

// 5. Test Corrupted / Empty Audio Purge
const keyBadAudio = await dubKey({ test: "bad-audio-purge" });
const emptyAudioItem = {
  id: "bad-audio",
  blobBuffer: new ArrayBuffer(10), // Less than 44 bytes wav header
};
await idbSet(keyBadAudio, { expires: Date.now() + 86400000, value: emptyAudioItem });

const purged = await readDubCache(keyBadAudio);
assert.equal(purged, null, "Corrupt audio buffer should be purged and return null");
const idbDirect = await idbGet(keyBadAudio);
assert.equal(idbDirect, undefined, "Corrupt key should be removed from storage");
console.log("  PASS: Corrupt audio buffer purge");

// 5b. True LRU: reading an older audio entry keeps it ahead of a newer unread entry during pruning,
// and legacy decodable MP3 bytes under default audio/wav mime are not purged.
const mp3Bytes = new Uint8Array(64);
mp3Bytes.set([0x49, 0x44, 0x33, 0x03, 0x00, 0x00], 0); // ID3 header
await idbSet("dub-v2:legacy-mp3", { expires: Date.now() + 60000, value: { blobBuffer: mp3Bytes.buffer, mime: "audio/wav" } });
const legacyMp3 = await readDubCache("dub-v2:legacy-mp3");
assert.ok(legacyMp3?.blob && legacyMp3.blob.size === 64, "legacy MP3 bytes under audio/wav default stay readable");
await idbDel("dub-v2:legacy-mp3");

await idbDel(keyAudio);
const now = Date.now();
const audioRecord = { blobBuffer: dummyBytes, mime: "audio/wav" };
await idbSet("dub-v2:old", { expires: now + 2000, savedAt: now - 2000, byteLength: 100, value: audioRecord });
await idbSet("dub-v2:legacy", { expires: now + 3000, value: audioRecord });
await idbSet("dub-v2:new", { expires: now + 1000, savedAt: now - 1000, byteLength: 100, value: audioRecord });
await idbSet("dub-v2:expired", { expires: now - 1000, value: { backgroundBlob: dummyBlob } });
await idbSet("dub-v2:expired-plan", { expires: now - 1000, value: testPlan });
assert.deepEqual(await pruneDubCache({ maxBytes: 200 }), { deletedExpired: 2, deletedOverBudget: 1, freedBytes: 200 });
assert.equal(await idbGet("dub-v2:old"), undefined);
assert.ok(await idbGet("dub-v2:new"));
assert.ok(await idbGet("dub-v2:legacy"));
assert.deepEqual(await readDubCache(keyPlan), testPlan);

// Reading an older entry updates its LRU timestamp so a newer unread entry is evicted first.
await idbDel(["dub-v2:new", "dub-v2:legacy"]);
await idbSet("dub-v2:lru-old", { expires: now + 5000, savedAt: now - 5000, byteLength: 100, value: audioRecord });
await idbSet("dub-v2:lru-new", { expires: now + 5000, savedAt: now - 1000, byteLength: 100, value: audioRecord });
assert.ok(await readDubCache("dub-v2:lru-old"), "read touches LRU timestamp");
const lruPrune = await pruneDubCache({ maxBytes: 100 });
assert.equal(lruPrune.deletedOverBudget, 1);
assert.ok(await idbGet("dub-v2:lru-old"), "recently read entry survives LRU eviction");
assert.equal(await idbGet("dub-v2:lru-new"), undefined, "older unread entry is evicted");
await idbDel("dub-v2:lru-old");
console.log("  PASS: TTL and byte budget evict expired and oldest audio, including legacy size accounting");

const videoId = "video:one";
const video = await createVideoDubCache(videoId);
const other = await createVideoDubCache("video:two");
await video.set("plan", testPlan);
await video.set("edits", { "cue-0": "改写" });
await video.set("clip", testAudioItem);
await video.set("alias", { audioRefKey: "clip", audioSeconds: 2.5 });
await video.set("legacy-alias", { __dubAudioRef: "clip", meta: {} });
await video.set("background-alias", { audioRefKey: "clip", backgroundBlob: dummyBlob });
assert.equal((await video.get("background-alias")).backgroundBlob.size, 100);
await other.set("clip", testAudioItem);
assert.equal(await clearVideoDubAudioCache(videoId), 4);
assert.equal(await clearVideoDubAudioCache(videoId), 0);
assert.equal(await video.get("clip"), null);
assert.equal(await video.get("alias"), null);
assert.ok(await other.get("clip"));
assert.deepEqual(await video.get("plan"), testPlan);
assert.deepEqual(await video.get("edits"), { "cue-0": "改写" });
assert.equal((await createVideoDubCache(videoId)).cleared, undefined);
console.log("  PASS: video audio cleanup removes payloads and aliases while keeping text and other videos");

await Promise.all([idbSet("scan:one", 1), idbSet("scan:\ufffftwo", 2), idbSet("scan;gap", 3)]);
const visited = [];
assert.equal(await idbIterate("scan:", entry => { visited.push(entry); }), true);
assert.deepEqual(visited, [{ key: "scan:one", value: 1 }, { key: "scan:\ufffftwo", value: 2 }]);
let visits = 0;
await idbIterate("scan:", () => { visits++; return false; });
assert.equal(visits, 1);
assert.deepEqual(await idbValuesWithPrefix("scan:one"), [1]);
assert.equal(await idbDeletePrefix("scan:"), 2);
assert.deepEqual(await idbListKeys("scan:"), []);
assert.equal(await idbGet("scan;gap"), 3);
assert.equal(opens, 1, "Reads, writes and scans reuse the database handle");
assert.equal(closes, 0);
opened.onversionchange();
assert.equal(await idbGet("scan;gap"), 3);
assert.equal(opens, 2);
opened.onclose();
assert.equal(await idbGet("scan;gap"), 3);
assert.equal(opens, 3);
installMemoryIndexedDB();
assert.equal(await idbGet("scan;gap"), undefined);
assert.equal(closes, 3, "Version changes, closure and factory replacement retire old handles");
assert.equal(await idbSet("fresh", true), true);
assert.equal(await idbGet("fresh"), true);
console.log("  PASS: streaming prefix iteration, early exit, prefix deletion and connection reuse");

console.log("All dub-cache tests passed successfully!");
