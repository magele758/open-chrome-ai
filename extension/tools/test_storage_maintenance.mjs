import { readFileSync } from "node:fs";
import assert from "node:assert/strict";
import { installMemoryIndexedDB } from "./idb_mem.mjs";
import { idbGet, idbSet } from "../lib/idb-kv.js";
import { INTERPRET_HOST } from "../lib/interpret-messages.js";
import { AUDIO_PAGE } from "../lib/offscreen-doc.js";
import {
  STORAGE_CLEANUP_ALARM,
  STORAGE_LIMITS,
  STORAGE_MIGRATION_KEY,
  STORAGE_MIGRATION_VERSION,
  clearDubCacheStorage,
  clearMediaArchiveStorage,
  estimateValueBytes,
  inspectStorageUsage,
  installStorageMaintenanceAlarm,
  pruneOversizedStorage,
  runStorageMigrationOnce,
} from "../lib/storage-maintenance.js";

installMemoryIndexedDB();

function wavBuffer(size) {
  const total = Math.max(46, size);
  const buf = new ArrayBuffer(total);
  const bytes = new Uint8Array(buf);
  const dv = new DataView(buf);
  const dataSize = total - 44;
  bytes.set([0x52, 0x49, 0x46, 0x46], 0); // RIFF
  dv.setUint32(4, total - 8, true);
  bytes.set([0x57, 0x41, 0x56, 0x45], 8); // WAVE
  bytes.set([0x66, 0x6d, 0x74, 0x20], 12); // fmt 
  dv.setUint32(16, 16, true); // PCM fmt chunk size
  dv.setUint16(20, 1, true); // PCM format
  dv.setUint16(22, 1, true); // mono
  dv.setUint32(24, 24000, true); // sample rate
  dv.setUint32(28, 48000, true); // byte rate
  dv.setUint16(32, 2, true); // block align
  dv.setUint16(34, 16, true); // bits per sample
  bytes.set([0x64, 0x61, 0x74, 0x61], 36); // data
  dv.setUint32(40, dataSize, true);
  return buf;
}

function truncatedWavBuffer(actualSize, declaredDataSize) {
  const buf = wavBuffer(actualSize);
  new DataView(buf).setUint32(40, declaredDataSize, true);
  return buf;
}

function clearBag(bag) {
  for (const key of Object.keys(bag)) delete bag[key];
}

const bag = {};
const alarms = { created: [], listeners: [] };
let byteQuery = null;
let byteQueries = 0;

function installChrome() {
  globalThis.chrome = {
    storage: {
      local: {
        async get(keys) {
          if (keys == null) return { ...bag };
          if (typeof keys === "string") return { [keys]: bag[keys] };
          if (Array.isArray(keys)) {
            const out = {};
            for (const key of keys) out[key] = bag[key];
            return out;
          }
          return { ...bag };
        },
        async set(obj) { Object.assign(bag, obj); },
        async remove(keys) {
          for (const key of [].concat(keys)) delete bag[key];
        },
        async getBytesInUse(arg) {
          byteQuery = arg;
          byteQueries++;
          return 42;
        },
      },
    },
    alarms: {
      create(name, info) { alarms.created.push({ name, info }); },
      onAlarm: { addListener(fn) { alarms.listeners.push(fn); } },
    },
  };
}

installChrome();

console.log("estimateValueBytes");
const raw = new ArrayBuffer(16);
const view = new Uint8Array(raw);
view[0] = 9;
assert.equal(estimateValueBytes(raw), 16);
assert.equal(estimateValueBytes(view), 16);
assert.equal(view[0], 9, "estimator must not copy or detach the view");
assert.equal(raw.byteLength, 16);
assert.equal(estimateValueBytes(new Blob([new Uint8Array(5)])), 5);
assert.equal(estimateValueBytes("ab"), 4);
assert.equal(estimateValueBytes("你好"), 4);
assert.equal(estimateValueBytes(1.5), 8);
assert.equal(estimateValueBytes(false), 8);
assert.equal(estimateValueBytes(null), 0);
assert.equal(estimateValueBytes(undefined), 0);
assert.equal(estimateValueBytes(["a", 1]), 10);
assert.equal(estimateValueBytes({ a: 1 }), 10);
const shared = new ArrayBuffer(10);
assert.equal(estimateValueBytes({ a: shared, b: shared }), 14, "shared buffer counted once");
const cycle = { n: 1 };
cycle.self = cycle;
assert.equal(estimateValueBytes(cycle), 18);
let deep = { v: 1 };
for (let i = 0; i < 80; i += 1) deep = { v: deep };
const deepBytes = estimateValueBytes(deep);
assert.equal(Number.isFinite(deepBytes), true);
assert.ok(deepBytes > 0 && deepBytes < 1000);

console.log("inspect + clear");
installMemoryIndexedDB();
clearBag(bag);
const empty = await inspectStorageUsage();
assert.equal(byteQuery, null);
assert.equal(empty.chromeStorageBytes, 42);
assert.equal(empty.totalBytes, 42);
assert.equal(empty.dubCacheCount + empty.archiveCount + empty.sessionCount + empty.otherCount, 0);

const dubA = {
  expires: 4_000_000_000_000,
  savedAt: 10,
  byteLength: 100,
  value: { blobBuffer: new ArrayBuffer(100), mime: "audio/wav" },
};
const dubB = {
  expires: 4_000_000_000_000,
  savedAt: 11,
  byteLength: 40,
  value: { blobBuffer: new ArrayBuffer(40), mime: "audio/wav" },
};
const archive = {
  videoId: "v",
  complete: true,
  expireAt: Date.now() + 86_400_000,
  title: "t",
  audioBuffer: new ArrayBuffer(200),
};
const info = { id: "v", byteLength: 200, title: "t", expireAt: archive.expireAt };
const session1 = { id: "s1", messages: [{ role: "user", text: "hello" }] };
const session2 = { id: "s2", messages: [{ role: "bot", text: "world" }] };
const caption = { text: "字幕", at: 1 };
const product = { sku: "abc", title: "cap" };
const queue = { videoId: "v", status: "queued" };
const audit = { event: "boot", ok: true };

await idbSet("dub-v2:a", dubA);
await idbSet("dub-v2:b", dubB);
await idbSet("pl.media.archive.v", archive);
await idbSet("pl.media.info.v", info);
await idbSet("pl.sessions.item.s1", session1);
await idbSet("pl.sessions.item.s2", session2);
await idbSet("pl.asr.item.c", caption);
await idbSet("captured-product:p", product);
await idbSet("dub-queue:q", queue);
await idbSet("audit:boot", audit);

const usage = await inspectStorageUsage();
assert.equal(usage.dubCacheCount, 2);
assert.equal(usage.archiveCount, 1);
assert.equal(usage.sessionCount, 2);
assert.equal(usage.otherCount, 4);
assert.equal(usage.dubCacheBytes, estimateValueBytes(dubA) + estimateValueBytes(dubB));
assert.equal(usage.archiveBytes, estimateValueBytes(archive) + estimateValueBytes(info));
assert.ok(usage.archiveBytes > estimateValueBytes(archive), "info bytes included, info rows not counted");
assert.equal(usage.sessionBytes, estimateValueBytes(session1) + estimateValueBytes(session2));
assert.equal(usage.otherBytes, estimateValueBytes(caption) + estimateValueBytes(product) + estimateValueBytes(queue) + estimateValueBytes(audit));
assert.equal(usage.chromeStorageBytes, 42);
assert.equal(usage.totalBytes, usage.dubCacheBytes + usage.archiveBytes + usage.sessionBytes + usage.otherBytes + 42);

const savedGetBytes = chrome.storage.local.getBytesInUse;
chrome.storage.local.getBytesInUse = (keys, cb) => { cb(7); };
assert.equal((await inspectStorageUsage()).chromeStorageBytes, 7);
chrome.storage.local.getBytesInUse = async () => { throw new Error("quota"); };
assert.equal((await inspectStorageUsage()).chromeStorageBytes, 0);
chrome.storage.local.getBytesInUse = undefined;
assert.equal((await inspectStorageUsage()).chromeStorageBytes, 0);
chrome.storage.local.getBytesInUse = savedGetBytes;

const clearedDub = await clearDubCacheStorage();
assert.equal(clearedDub.deletedKeys, 2);
assert.equal(clearedDub.freedBytes, usage.dubCacheBytes);
assert.equal(await idbGet("dub-v2:a"), undefined);
assert.equal((await idbGet("pl.sessions.item.s1"))?.id, "s1");
assert.equal((await idbGet("pl.asr.item.c")).text, "字幕");
assert.equal((await idbGet("pl.media.archive.v")).videoId, "v");
const afterDub = await inspectStorageUsage();
assert.equal(afterDub.dubCacheCount, 0);
assert.equal(afterDub.archiveBytes, usage.archiveBytes);
assert.equal(afterDub.sessionBytes, usage.sessionBytes);
assert.equal(afterDub.otherBytes, usage.otherBytes);

const clearedArchive = await clearMediaArchiveStorage();
assert.equal(clearedArchive.deletedKeys, 2);
assert.equal(clearedArchive.freedBytes, usage.archiveBytes);
assert.equal(await idbGet("pl.media.archive.v"), undefined);
assert.equal(await idbGet("pl.media.info.v"), undefined);
assert.equal((await idbGet("pl.sessions.item.s2")).id, "s2");
assert.equal((await idbGet("captured-product:p")).sku, "abc");
assert.equal((await idbGet("dub-queue:q")).status, "queued");
assert.equal((await idbGet("audit:boot")).event, "boot");
assert.equal((await idbGet("pl.asr.item.c")).text, "字幕");

console.log("prune");
installMemoryIndexedDB();
clearBag(bag);
const future = Date.now() + 86_400_000;
await idbSet("pl.media.archive.stale", {
  videoId: "stale", expireAt: 1, createdAt: 1, complete: true, audioBuffer: new ArrayBuffer(80),
});
await idbSet("pl.media.info.stale", { id: "stale", byteLength: 80, expireAt: 1, added: 1 });
await idbSet("pl.media.archive.big", {
  videoId: "big", expireAt: future, createdAt: 2, complete: true, audioBuffer: new ArrayBuffer(100),
});
await idbSet("pl.media.info.big", { id: "big", byteLength: 100, expireAt: future, added: 2 });
await idbSet("dub-v2:expired", {
  expires: 1, savedAt: 1, byteLength: 30, value: { blobBuffer: new ArrayBuffer(30), mime: "audio/wav" },
});
await idbSet("dub-v2:over", {
  expires: future, savedAt: 2, byteLength: 50, value: { blobBuffer: new ArrayBuffer(50), mime: "audio/wav" },
});
await idbSet("dub-v2:plan", { expires: future, value: { lines: [{ id: "keep" }] } });
await idbSet("pl.sessions.item.keep", { id: "keep", messages: [{ role: "user", text: "stay" }] });
const queriesBeforeMeasuredPrune = byteQueries;
const pruned = await pruneOversizedStorage({ maxDubCacheBytes: 10, maxArchiveBytes: 10 });
assert.equal(byteQueries - queriesBeforeMeasuredPrune, 2, "manual prune measures before and after");
assert.equal(pruned.expiredArchives, 1);
assert.equal(pruned.prunedArchives, 1);
assert.equal(pruned.prunedDubKeys, 2);
assert.ok(pruned.freedBytes >= 80);
assert.equal(await idbGet("pl.media.archive.stale"), undefined);
assert.equal(await idbGet("pl.media.archive.big"), undefined);
assert.equal(await idbGet("dub-v2:expired"), undefined);
assert.equal(await idbGet("dub-v2:over"), undefined);
assert.equal((await idbGet("dub-v2:plan")).value.lines[0].id, "keep");
assert.equal((await idbGet("pl.sessions.item.keep")).id, "keep");
assert.equal(STORAGE_LIMITS.maxDubCacheBytes, 250 * 1024 * 1024);
assert.equal(STORAGE_LIMITS.maxArchiveBytes, 500 * 1024 * 1024);
await idbSet("dub-v2:unmeasured", { expires: 1, byteLength: 30, value: { blobBuffer: new ArrayBuffer(30) } });
const queriesBeforeUnmeasuredPrune = byteQueries;
const unmeasured = await pruneOversizedStorage({ measureFreed: false });
assert.equal(byteQueries, queriesBeforeUnmeasuredPrune, "unmeasured prune skips both full usage scans");
assert.equal(unmeasured.prunedDubKeys, 1);
assert.equal(unmeasured.freedBytes, 30);

console.log("migration");
installMemoryIndexedDB();
clearBag(bag);
const videoId = "vid/1";
const compact = wavBuffer(256 * 1024 + 128);
const chunkKey = `dub-v2:video:${encodeURIComponent(videoId)}:0`;
const planKey = `dub-v2:video:${encodeURIComponent(videoId)}:plan`;
const partialId = "partial vid";
const partialKey = `dub-v2:video:${encodeURIComponent(partialId)}:0`;
await idbSet(`pl.media.archive.${videoId}`, {
  videoId,
  complete: true,
  expireAt: future,
  createdAt: 50,
  title: "legacy",
  url: "https://example.com/v",
  timelineMode: "direct",
  lines: [{ id: "l1", start: 0, end: 1.2, text: "你好" }],
  compactCues: [{ id: "l1", compactStart: 0, compactEnd: 1.2 }],
  audioBuffer: new ArrayBuffer(4096),
  compactAudioBuffer: compact,
  audioMime: "audio/wav",
  compactAudioMime: "audio/wav",
});
await idbSet(`pl.media.info.${videoId}`, {
  id: videoId,
  byteLength: compact.byteLength + 4096,
  timelineMode: "direct",
  expireAt: future,
  added: 50,
  title: "legacy",
  url: "https://example.com/v",
});
await idbSet(chunkKey, {
  expires: future, savedAt: 10, byteLength: 32,
  value: { blobBuffer: new ArrayBuffer(32), mime: "audio/wav" },
});
await idbSet(planKey, { expires: future, value: { lines: [{ id: "l1", zh: "保持" }] } });
await idbSet("dub-v2:legacy-expired", {
  expires: 1, savedAt: 1, byteLength: 16,
  value: { blobBuffer: new ArrayBuffer(16), mime: "audio/wav" },
});
await idbSet(`pl.media.archive.${partialId}`, {
  videoId: partialId,
  complete: false,
  expireAt: future,
  timelineMode: "direct",
  lines: [{ id: "p", start: 0, end: 1 }],
  compactCues: [],
  audioBuffer: new ArrayBuffer(16),
});
await idbSet(partialKey, {
  expires: future, savedAt: 3, byteLength: 16,
  value: { blobBuffer: new ArrayBuffer(16), mime: "audio/wav" },
});
await idbSet("pl.media.archive.expired", {
  videoId: "expired",
  complete: true,
  expireAt: 1,
  lines: [{ id: "e", start: 0, end: 1 }],
  compactCues: [{ id: "e", compactStart: 0, compactEnd: 1 }],
  audioBuffer: new ArrayBuffer(64),
  compactAudioBuffer: new ArrayBuffer(64),
});
await idbSet("pl.media.info.expired", { id: "expired", byteLength: 128, expireAt: 1, added: 1 });
await idbSet("pl.media.archive.direct", {
  videoId: "direct",
  complete: true,
  expireAt: future,
  createdAt: 5,
  title: "direct",
  timelineMode: "direct",
  lines: [{ id: "d", start: 0, end: 1 }],
  compactCues: [],
  audioBuffer: new ArrayBuffer(128),
  compactAudioBuffer: null,
});
const clean = {
  id: "clean",
  marker: "clean-session",
  messages: [{ role: "bot", text: "ok", traceLog: { version: 1, steps: [{ type: "turn", content: "short" }] } }],
};
const cleanJson = JSON.stringify(clean);
await idbSet("pl.sessions.item.clean", clean);
await idbSet("pl.sessions.item.live", {
  id: "live",
  marker: "live-session",
  messages: [{
    id: "m1",
    role: "bot",
    text: "hello",
    traceLog: {
      version: 1,
      sessionId: "live",
      steps: [{
        type: "turn",
        turn: 1,
        content: "ok",
        messages: [{ role: "user", content: "x".repeat(4000) }],
        tools: [{ name: "dom", schema: "y".repeat(4000) }],
      }],
    },
  }],
});
bag["pl.sessions.index"] = [{ id: "live" }, { id: "clean" }];
await idbSet("pl.art.idx.live", ["shared", "onlyLive"]);
await idbSet("pl.art.shared", { content: "shared" });
await idbSet("pl.art.onlyLive", { content: "onlyLive" });
await idbSet("pl.art.idx.dead", ["shared", "onlyDead"]);
await idbSet("pl.art.onlyDead", { content: "onlyDead" });
await idbSet("pl.art.ghost", { content: "ghost" });
await idbSet("pl.asr.item.cap1", { text: "字幕保持", at: 5 });
await idbSet("dub-queue:keep", { videoId, status: "done" });
bag.plSyncTombstones = {
  ttsRef: 123,
  "pl.asr.item.cap1": 456,
  "pl.media.archive.old": 789,
  "dub-v2:abc": 111,
};

const migrated = await runStorageMigrationOnce();
assert.equal(migrated.skipped, false);
assert.equal(migrated.version, STORAGE_MIGRATION_VERSION);
assert.equal(migrated.deletedDubAudioKeys, 2);
assert.equal(migrated.slimmedArchives, 1);
assert.equal(migrated.compactedSessions, 1);
assert.equal(migrated.deletedOrphanArtifacts, 3);
assert.ok(migrated.freedBytes > 0);
assert.equal(bag[STORAGE_MIGRATION_KEY], STORAGE_MIGRATION_VERSION);

assert.equal(await idbGet(chunkKey), undefined);
assert.equal((await idbGet(planKey)).value.lines[0].zh, "保持");
assert.equal((await idbGet(partialKey)).value.blobBuffer.byteLength, 16);
assert.equal(await idbGet("dub-v2:legacy-expired"), undefined);
const saved = await idbGet(`pl.media.archive.${videoId}`);
assert.equal(saved.audioBuffer, null);
assert.equal(saved.timelineMode, "compact-mapped");
assert.equal(saved.title, "legacy");
assert.equal(saved.lines[0].text, "你好");
assert.equal(saved.compactCues.length, 1);
assert.ok(saved.compactAudioBuffer.byteLength > 0);
const savedInfo = await idbGet(`pl.media.info.${videoId}`);
assert.equal(savedInfo.byteLength, saved.compactAudioBuffer.byteLength);
assert.equal(savedInfo.timelineMode, "compact-mapped");
if (typeof globalThis.AudioEncoder !== "function") {
  assert.equal(saved.compactAudioBuffer.byteLength, compact.byteLength);
  assert.equal(saved.compactAudioMime, "audio/wav");
}
assert.equal(await idbGet("pl.media.archive.expired"), undefined);
assert.equal(await idbGet("pl.media.info.expired"), undefined);
const direct = await idbGet("pl.media.archive.direct");
assert.equal(direct.audioBuffer.byteLength, 128);
assert.equal(direct.timelineMode, "direct");
const live = await idbGet("pl.sessions.item.live");
assert.equal(live.marker, "live-session");
assert.equal(live.messages[0].text, "hello");
assert.equal(live.messages[0].traceLog.steps[0].messages, undefined);
assert.equal(live.messages[0].traceLog.steps[0].tools, undefined);
assert.equal(live.messages[0].traceLog.steps[0].content, "ok");
assert.equal(live.messages[0].traceLog.sessionId, "live");
assert.equal(JSON.stringify(await idbGet("pl.sessions.item.clean")), cleanJson);
assert.equal((await idbGet("pl.art.shared")).content, "shared");
assert.equal((await idbGet("pl.art.onlyLive")).content, "onlyLive");
assert.deepEqual(await idbGet("pl.art.idx.live"), ["shared", "onlyLive"]);
assert.equal(await idbGet("pl.art.idx.dead"), undefined);
assert.equal(await idbGet("pl.art.onlyDead"), undefined);
assert.equal(await idbGet("pl.art.ghost"), undefined);
assert.equal((await idbGet("pl.asr.item.cap1")).text, "字幕保持");
assert.equal((await idbGet("dub-queue:keep")).status, "done");
assert.deepEqual(bag.plSyncTombstones, { ttsRef: 123, "pl.asr.item.cap1": 456 });

const second = await runStorageMigrationOnce();
assert.equal(second.skipped, true);
assert.equal(second.version, STORAGE_MIGRATION_VERSION);
assert.equal((await idbGet("pl.art.shared")).content, "shared");

const prevEncoder = globalThis.AudioEncoder;
const prevAudioData = globalThis.AudioData;
globalThis.AudioEncoder = class AudioEncoder {
  static async isConfigSupported() { return { supported: false }; }
};
globalThis.AudioData = class AudioData {};
try {
  const large = wavBuffer(256 * 1024 + 64);
  await idbSet("pl.media.archive.large2", {
    videoId: "large2",
    complete: true,
    expireAt: future,
    createdAt: 80,
    title: "large2",
    timelineMode: "direct",
    lines: [{ id: "z", start: 0, end: 1 }],
    compactCues: [{ id: "z", compactStart: 0, compactEnd: 1 }],
    audioBuffer: new ArrayBuffer(512),
    compactAudioBuffer: large,
    compactAudioMime: "audio/wav",
  });
  const forced = await runStorageMigrationOnce({ force: true });
  assert.equal(forced.skipped, false);
  assert.equal(forced.slimmedArchives, 1);
  const large2 = await idbGet("pl.media.archive.large2");
  assert.equal(large2.audioBuffer, null);
  assert.equal(large2.timelineMode, "compact-mapped");
  assert.equal(large2.compactAudioBuffer.byteLength, large.byteLength);
  assert.equal((await idbGet("pl.media.info.large2")).byteLength, large.byteLength);
  assert.equal((await idbGet("pl.art.shared")).content, "shared");
  assert.equal((await idbGet(partialKey)).value.blobBuffer.byteLength, 16);
} finally {
  if (prevEncoder) globalThis.AudioEncoder = prevEncoder;
  else delete globalThis.AudioEncoder;
  if (prevAudioData) globalThis.AudioData = prevAudioData;
  else delete globalThis.AudioData;
}

console.log("alarm");
const installed = installStorageMaintenanceAlarm();
assert.equal(installed.installed, true);
assert.equal(alarms.created[0].name, STORAGE_CLEANUP_ALARM);
assert.equal(alarms.created[0].info.periodInMinutes, 360);
assert.equal(alarms.listeners.length, 1);
installStorageMaintenanceAlarm();
assert.equal(alarms.listeners.length, 1, "alarm listener registered once");
assert.equal(alarms.created[1].info.periodInMinutes, 360);

await idbSet("dub-v2:alarm-expired", {
  expires: 1, byteLength: 8, value: { blobBuffer: new ArrayBuffer(8) },
});
await idbSet("dub-v2:alarm-live", {
  expires: future, savedAt: Date.now(), byteLength: 8, value: { blobBuffer: new ArrayBuffer(8) },
});
alarms.listeners[0]({ name: "other-alarm" });
await new Promise((resolve) => setTimeout(resolve, 30));
assert.ok(await idbGet("dub-v2:alarm-expired"));
let hostBusy = true;
const hostQueries = [];
const offscreenUrl = `chrome-extension://pagelens/${AUDIO_PAGE}`;
chrome.runtime = {
  async getContexts() { return [{ documentUrl: offscreenUrl }]; },
  getURL: () => offscreenUrl,
  async sendMessage(message) {
    hostQueries.push(message);
    return { ok: true, busy: hostBusy };
  },
};
const queriesBeforeAlarm = byteQueries;
alarms.listeners[0]({ name: STORAGE_CLEANUP_ALARM });
await new Promise(resolve => setTimeout(resolve, 0));
assert.deepEqual(hostQueries, [{ type: INTERPRET_HOST, op: "busy" }]);
const deferred = alarms.created.at(-1);
assert.notEqual(deferred.name, STORAGE_CLEANUP_ALARM, "one-shot retry preserves the periodic alarm");
assert.deepEqual(deferred.info, { delayInMinutes: 15 });
assert.ok(await idbGet("dub-v2:alarm-expired"), "busy host defers cleanup");
assert.equal(byteQueries, queriesBeforeAlarm);
hostBusy = false;
alarms.listeners[0]({ name: deferred.name });
const started = Date.now();
while (await idbGet("dub-v2:alarm-expired") && Date.now() - started < 1500) {
  await new Promise((resolve) => setTimeout(resolve, 20));
}
assert.equal(await idbGet("dub-v2:alarm-expired"), undefined);
assert.equal(hostQueries.length, 2, "retry checks the host again before cleaning");
assert.equal(byteQueries, queriesBeforeAlarm, "scheduled cleanup skips both full usage scans");
assert.equal((await idbGet("dub-v2:alarm-live")).byteLength, 8);
assert.equal((await idbGet("pl.sessions.item.live")).marker, "live-session");

const sw = readFileSync(new URL("../sw.js", import.meta.url), "utf8");
assert.match(sw, /import \{ installStorageMaintenanceAlarm, runStorageMigrationOnce \} from "\.\/lib\/storage-maintenance\.js";/);
assert.equal(sw.split("installStorageMaintenanceAlarm(").length - 1, 1);
assert.equal(sw.split("runStorageMigrationOnce()").length - 1, 2);

// Audit regressions: expired archive does not delete fresh dub cache; corrupt compact buffer keeps legacy WAV;
// fresh artifacts within grace window survive; existing alarm is preserved across SW restarts.
console.log("audit-regressions");
installMemoryIndexedDB();
clearBag(bag);
const wavHead = wavBuffer(256);
const truncatedWav = truncatedWavBuffer(256, 48000);
await idbSet("pl.media.archive.exp-vid", {
  videoId: "exp-vid", complete: true, expireAt: Date.now() - 5000,
  audioBuffer: wavHead.slice(0),
});
await idbSet("dub-v2:video:exp-vid:clip1", {
  expires: future, savedAt: Date.now(), byteLength: 256,
  value: { blobBuffer: wavHead.slice(0), mime: "audio/wav" },
});
await idbSet("pl.media.archive.bad-compact", {
  videoId: "bad-compact", complete: true, expireAt: future,
  lines: [{ id: "1", start: 0, end: 1 }], compactCues: [{ id: "1", compactStart: 0, compactEnd: 1 }],
  audioBuffer: wavHead.slice(0),
  compactAudioBuffer: truncatedWav.slice(0),
});
await idbSet("pl.art.fresh_live", { manifest: { handle: "fresh_live", createdAt: Date.now() }, content: "live" });
await idbSet("pl.art.stale_orphan", { manifest: { handle: "stale_orphan", createdAt: Date.now() - 2 * 3600 * 1000 }, content: "old" });
await runStorageMigrationOnce({ force: true });
assert.ok(await idbGet("dub-v2:video:exp-vid:clip1"), "expired archive must not delete fresh dub cache");
assert.ok((await idbGet("pl.media.archive.bad-compact")).audioBuffer, "truncated compactAudioBuffer must not drop playable legacy WAV");
assert.ok(await idbGet("pl.art.fresh_live"), "recent artifact within grace window survives orphan sweep");
assert.equal(await idbGet("pl.art.stale_orphan"), undefined, "stale orphan artifact is removed");

console.log("subtitle-only archive maintenance");
installMemoryIndexedDB();
clearBag(bag);
const subtitleArchive = {
  videoId: "subtitle",
  complete: true,
  expireAt: future,
  createdAt: 1,
  timelineMode: "subtitle-only",
  hasAudio: false,
  hasCompactAudio: false,
  audioBuffer: null,
  compactAudioBuffer: null,
  lines: [{ id: "subtitle-line", start: 0, end: 1, zh: "保留字幕" }],
  cues: [{ start: 0, end: 1, text: "原字幕" }],
};
const subtitleKey = "pl.media.archive.subtitle";
const subtitleInfoKey = "pl.media.info.subtitle";
const subtitleDubKey = "dub-v2:video:subtitle:0";
await idbSet(subtitleKey, subtitleArchive);
await idbSet("pl.media.archive.subtitle-expired", {
  ...subtitleArchive, videoId: "subtitle-expired", expireAt: 1,
});
await idbSet("pl.media.info.subtitle-expired", { id: "subtitle-expired", byteLength: 0, expireAt: 1 });
await idbSet(subtitleDubKey, {
  expires: future, byteLength: wavHead.byteLength, value: { blobBuffer: wavHead.slice(0), mime: "audio/wav" },
});
const subtitleMigration = await runStorageMigrationOnce({ force: true });
assert.equal(subtitleMigration.incomplete, undefined);
assert.equal(subtitleMigration.slimmedArchives, 0);
assert.equal(subtitleMigration.deletedDubAudioKeys, 0);
assert.deepEqual(await idbGet(subtitleKey), subtitleArchive);
assert.equal((await idbGet(subtitleDubKey)).value.blobBuffer.byteLength, wavHead.byteLength);
assert.equal(await idbGet("pl.media.archive.subtitle-expired"), undefined);
assert.equal(await idbGet("pl.media.info.subtitle-expired"), undefined);
const subtitleInfo = await idbGet(subtitleInfoKey);
assert.equal(subtitleInfo.playable, true);
assert.equal(subtitleInfo.timelineMode, "subtitle-only");
assert.equal(subtitleInfo.hasAudio, false);
assert.equal(subtitleInfo.hasCompactAudio, false);
assert.equal(subtitleInfo.byteLength, 0);

await idbSet("pl.media.archive.audio-over-budget", {
  videoId: "audio-over-budget", complete: true, expireAt: future, createdAt: 2,
  audioBuffer: wavHead.slice(0),
});
const subtitlePrune = await pruneOversizedStorage({ maxArchiveBytes: 128 });
assert.equal(subtitlePrune.prunedArchives, 1);
assert.equal(await idbGet("pl.media.archive.audio-over-budget"), undefined);
assert.deepEqual(await idbGet(subtitleKey), subtitleArchive);
assert.deepEqual(await idbGet(subtitleInfoKey), subtitleInfo);

// Existing alarm preserved when alarms.get reports it already scheduled.
const existingAlarms = {
  created: [],
  listeners: [],
  async get(name) { return name === STORAGE_CLEANUP_ALARM ? { name, periodInMinutes: 360 } : null; },
  create(name, info) { this.created.push({ name, info }); },
  onAlarm: { addListener(fn) { existingAlarms.listeners.push(fn); } },
};
installStorageMaintenanceAlarm({ chromeApi: { alarms: existingAlarms } });
await new Promise((resolve) => setTimeout(resolve, 20));
assert.equal(existingAlarms.created.length, 0, "existing alarm schedule is preserved across SW restarts");

console.log("migration retry cooldown");
installMemoryIndexedDB();
clearBag(bag);
const local = chrome.storage.local;
const setLocal = local.set;
const getLocal = local.get;
let migrationRuns = 0;
local.get = async keys => {
  if (keys === "plSyncTombstones") migrationRuns++;
  return getLocal(keys);
};
local.set = async () => { throw new DOMException("storage full", "QuotaExceededError"); };
try {
  await assert.rejects(runStorageMigrationOnce(), { name: "QuotaExceededError" });
  assert.equal(migrationRuns, 1);
  const restarted = await import("../lib/storage-maintenance.js?migration-restart-test");
  const skipped = await restarted.runStorageMigrationOnce();
  assert.equal(skipped.skipped, true);
  assert.ok(skipped.retryAt > Date.now(), "retry stamp survives a worker restart when local storage is full");
  assert.equal(migrationRuns, 1, "cooldown skips the migration scans");
  await assert.rejects(restarted.runStorageMigrationOnce({ force: true }), { name: "QuotaExceededError" });
  assert.equal(migrationRuns, 2);
  const backedOff = await restarted.runStorageMigrationOnce();
  assert.ok(backedOff.retryAt >= skipped.retryAt + 15 * 60_000, "a repeated failure lengthens the cooldown");
} finally {
  local.set = setLocal;
  local.get = getLocal;
}
assert.equal((await runStorageMigrationOnce({ force: true })).skipped, false, "manual retry recovers after quota is available");
assert.equal(bag[STORAGE_MIGRATION_KEY], STORAGE_MIGRATION_VERSION);

console.log("PASS: storage maintenance");
