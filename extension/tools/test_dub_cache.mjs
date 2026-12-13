import { installMemoryIndexedDB } from "./idb_mem.mjs";
installMemoryIndexedDB();

import assert from "node:assert/strict";
import { clearAllDubCache, clearVideoDubAudioCache, createVideoDubCache, dubKey, flushDubCacheLru, pruneDubCache, readDubCache, writeDubCache } from "../lib/dub-cache.js";
import { idbSet, idbGet, idbDel, idbIterate, idbDeletePrefix, idbListKeys, idbValuesWithPrefix } from "../lib/idb-kv.js";
import { encodeMonoWav } from "../lib/tts.js";

const lruKey = "dub-v2:__lru__";
let opens = 0, closes = 0, lruReads = 0, lruWrites = 0, opened;
const openMemory = indexedDB.open;
indexedDB.open = (...args) => {
  opens++;
  const request = openMemory(...args);
  opened = request.result;
  const transaction = opened.transaction;
  opened.transaction = (...txArgs) => {
    const tx = transaction(...txArgs);
    const objectStore = tx.objectStore;
    tx.objectStore = (...storeArgs) => {
      const store = objectStore(...storeArgs);
      const { get, put } = store;
      store.get = key => {
        if (key === lruKey) lruReads++;
        return get(key);
      };
      store.put = (value, key) => {
        if (key === lruKey) lruWrites++;
        return put(value, key);
      };
      return store;
    };
    return tx;
  };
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
await idbSet(keyBadAudio, { expires: Date.now() + 86400000, value: { blobBuffer: new ArrayBuffer(64) } });
const NativeBlob = globalThis.Blob;
let blobAllocations = 0;
globalThis.Blob = class extends NativeBlob {
  constructor(...args) {
    super(...args);
    blobAllocations++;
  }
};
try {
  assert.equal(await readDubCache(keyBadAudio), null);
  assert.equal(blobAllocations, 0, "The cached buffer header is checked before allocating a blob");
} finally {
  globalThis.Blob = NativeBlob;
}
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
await flushDubCacheLru();
const remainingLru = await idbGet(lruKey);
assert.ok(!Object.keys(remainingLru).some(key => key.startsWith("dub-v2:video:video%3Aone:")));
assert.ok(remainingLru["dub-v2:video:video%3Atwo:clip"]);
console.log("  PASS: video audio cleanup removes payloads and aliases while keeping text and other videos");

await clearAllDubCache();
const batchReads = lruReads;
const batchWrites = lruWrites;
const [firstClip, secondClip, thirdClip] = ["dub-v2:batch-1", "dub-v2:batch-2", "dub-v2:batch-3"];
for (const key of [firstClip, secondClip, thirdClip]) {
  assert.equal(await writeDubCache(key, { blob: dummyBlob }), true);
}
for (let i = 0; i < 25; i++) {
  assert.ok(await readDubCache(secondClip));
  assert.equal(await writeDubCache(thirdClip, { blob: dummyBlob }), true);
}
assert.equal(lruReads, batchReads, "Clip cache hits and writes avoid reading the whole LRU map");
assert.equal(lruWrites, batchWrites, "Clip cache hits and writes buffer LRU touches");
await Promise.all([flushDubCacheLru(), flushDubCacheLru()]);
assert.equal(lruReads, batchReads + 1);
assert.equal(lruWrites, batchWrites + 1, "All 53 touches coalesce into one LRU write");
assert.ok(await readDubCache(firstClip), "Touch the oldest clip after the explicit flush");
assert.deepEqual(await pruneDubCache({ maxBytes: 200 }), { deletedExpired: 0, deletedOverBudget: 1, freedBytes: 100 });
assert.ok(await idbGet(firstClip));
assert.equal(await idbGet(secondClip), undefined, "Prune evicts the least recently touched clip");
assert.ok(await idbGet(thirdClip), "Repeated replacement writes advance LRU order");
assert.ok(!Object.hasOwn(await idbGet(lruKey), secondClip));
assert.ok(await readDubCache(firstClip));
const offscreenCache = await import("../lib/dub-cache.js?separate-lru-context");
assert.ok(await offscreenCache.readDubCache(firstClip));
await idbSet("dub-v2:video:batch:cleared", Date.now());
assert.equal(await clearAllDubCache(), 4, "Clear counts both audio and metadata records");
await flushDubCacheLru();
await offscreenCache.flushDubCacheLru();
assert.equal(await idbGet(lruKey), undefined, "Clear drops queued touches as well as persisted LRU");
console.log("  PASS: 53 clip touches coalesce into one LRU write and retain exact prune order");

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
assert.equal(await writeDubCache("dub-v2:old-factory", { blob: dummyBlob }), true);
installMemoryIndexedDB();
await flushDubCacheLru();
assert.equal(await idbGet(lruKey), undefined, "Replacing IndexedDB drops touches from the old factory");
assert.equal(await idbGet("scan;gap"), undefined);
assert.equal(closes, 3, "Version changes, closure and factory replacement retire old handles");
assert.equal(await idbSet("fresh", true), true);
assert.equal(await idbGet("fresh"), true);
console.log("  PASS: streaming prefix iteration, early exit, prefix deletion and connection reuse");

console.log("All dub-cache tests passed successfully!");
