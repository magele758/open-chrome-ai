import assert from "node:assert/strict";
import { test } from "node:test";
import { installMemoryIndexedDB } from "./idb_mem.mjs";
import { idbGet, idbSet } from "../lib/idb-kv.js";
import {
  INTERPRET_EXTENSION_ID,
  PAGELENS_EXTENSION_ID,
  SYNC_NOTIFY_MSG,
  chooseSettingsSyncAction,
  decodeRecordFromWire,
  encodeRecordForWire,
  hasSyncableChange,
  installInterpretSync,
  isSyncableIdbKey,
  joinBase64Chunks,
  mergeSharedSettings,
  notifySyncChange,
  splitUint8Chunks,
} from "../lib/interpret-sync.js";

function makeMemoryStorage(initial = {}) {
  const store = structuredClone(initial);
  const listeners = [];
  return {
    store,
    listeners,
    local: {
      get: async (keys) => {
        if (keys == null) return structuredClone(store);
        const list = Array.isArray(keys) ? keys : typeof keys === "string" ? [keys] : Object.keys(keys);
        const out = {};
        for (const k of list) if (k in store) out[k] = structuredClone(store[k]);
        return out;
      },
      set: async (obj) => {
        const changes = {};
        for (const [k, v] of Object.entries(obj || {})) {
          changes[k] = { oldValue: structuredClone(store[k]), newValue: structuredClone(v) };
          store[k] = structuredClone(v);
        }
        for (const fn of listeners) fn(changes, "local");
      },
      remove: async (keys) => {
        const list = Array.isArray(keys) ? keys : [keys];
        for (const k of list) delete store[k];
      },
    },
    onChanged: { addListener: (fn) => listeners.push(fn) },
  };
}

function makeExtensionBus() {
  const nodes = new Map();
  function createChrome(id, initialStorage) {
    const storage = makeMemoryStorage(initialStorage);
    const internalListeners = [];
    const externalListeners = [];
    const chromeApi = {
      storage,
      runtime: {
        id,
        onMessage: { addListener: (fn) => internalListeners.push(fn) },
        onMessageExternal: { addListener: (fn) => externalListeners.push(fn) },
        sendMessage: (arg1, arg2) => {
          if (typeof arg1 === "string") {
            const target = nodes.get(arg1);
            if (!target) return Promise.reject(new Error("Receiving end does not exist"));
            return new Promise((resolve, reject) => {
              let handled = false;
              for (const fn of target.externalListeners) {
                const res = fn(structuredClone(arg2), { id }, (reply) => resolve(structuredClone(reply)));
                if (res === true) handled = true;
              }
              if (!handled) reject(new Error("No external handler"));
            });
          }
          for (const fn of internalListeners) fn(structuredClone(arg1), { id }, () => {});
          return Promise.resolve({ ok: true });
        },
      },
    };
    nodes.set(id, { chromeApi, storage, externalListeners, internalListeners });
    return chromeApi;
  }
  return { createChrome };
}

test("initial sync picks PageLens real settings even when PageLens 同传 only has local-settings overlay", () => {
  const pagelens = {
    text: { baseUrl: "https://api.example/v1", model: "gpt-4o", apiKey: "k1", summaryInputTokens: 120000 },
    textProviders: [{ id: "p1", name: "Main", baseUrl: "https://api.example/v1", models: [{ id: "gpt-4o", enabled: true }] }],
    asr: { preset: "v1-transcribe", baseUrl: "http://127.0.0.1:8002" },
    tts: { preset: "index-tts", baseUrl: "http://127.0.0.1:7860", lang: "ZH" },
    hitlMode: "strict",
  };
  const interpret = {
    text: { baseUrl: "", model: "", apiKey: "", summaryInputTokens: 200000 },
    textProviders: [],
    asr: { preset: "v1-transcribe", baseUrl: "http://127.0.0.1:8002" },
    tts: { preset: "index-tts", baseUrl: "http://127.0.0.1:7860", lang: "ZH" },
  };
  assert.equal(
    chooseSettingsSyncAction({ role: "interpret", settings: interpret, updatedAt: 0 }, { role: "pagelens", settings: pagelens, updatedAt: 0 }),
    "pull",
  );
  const mergedOnPagelens = mergeSharedSettings(pagelens, { ...pagelens, text: { ...pagelens.text, summaryInputTokens: 200000 } });
  assert.equal(mergedOnPagelens.text.summaryInputTokens, 120000);
  assert.equal(mergedOnPagelens.hitlMode, "strict");
});

test("chunked binary wire encoding round-trips archive ArrayBuffers intact", () => {
  const buf1 = new Uint8Array(1024 * 32);
  for (let i = 0; i < buf1.length; i++) buf1[i] = i % 251;
  const record = {
    videoId: "yt:abc",
    title: "Test",
    audioBuffer: buf1.buffer,
    compactAudioBuffer: new Uint8Array([1, 2, 3, 4, 5, 6]).buffer,
  };
  const { payload, binaries } = encodeRecordForWire(record);
  assert.equal(binaries.length, 2);
  const reassembled = binaries.map((b) => joinBase64Chunks(splitUint8Chunks(b, 4096)));
  const decoded = decodeRecordFromWire(payload, reassembled);
  assert.equal(decoded.videoId, "yt:abc");
  assert.deepEqual(new Uint8Array(decoded.audioBuffer), buf1);
  assert.deepEqual(new Uint8Array(decoded.compactAudioBuffer), new Uint8Array([1, 2, 3, 4, 5, 6]));
});

test("bidirectional sync migrates PageLens settings & data and syncs changes back without loops", async () => {
  installMemoryIndexedDB();
  const bus = makeExtensionBus();
  const pagelensChrome = bus.createChrome(PAGELENS_EXTENSION_ID, {
    settings: {
      text: { baseUrl: "https://api.openai.com/v1", model: "gpt-4o-mini", apiKey: "sk-test", summaryInputTokens: 150000 },
      textProviders: [{ id: "oa", name: "OpenAI", baseUrl: "https://api.openai.com/v1", apiKey: "sk-test", models: [{ id: "gpt-4o-mini", enabled: true }] }],
      textRef: { providerId: "oa", modelId: "gpt-4o-mini" },
      asr: { preset: "v1-transcribe", baseUrl: "http://127.0.0.1:8002", language: "en" },
      tts: { preset: "index-tts", baseUrl: "http://127.0.0.1:7860", lang: "ZH" },
      uiTheme: "cyber",
      hitlMode: "strict",
    },
  });
  const interpretChrome = bus.createChrome(INTERPRET_EXTENSION_ID, {
    settings: {
      text: { baseUrl: "", model: "", apiKey: "" },
      asr: { preset: "v1-transcribe", baseUrl: "http://127.0.0.1:8002" },
      tts: { preset: "off", baseUrl: "" },
      uiTheme: "default",
    },
  });

  // Shared memory IDB stands in for both profiles. Settings still travel through separate chrome.storage stores.
  await idbSet("pl.asr.item.demo", { id: "demo", at: 100, text: "caption line" });
  await idbSet("dub-queue:yt:demo", { id: "yt:demo", url: "https://youtu.be/demo", title: "Demo", status: "queued", added: 100 });
  await idbSet("pl.media.archive.yt:demo", { createdAt: 100, complete: true, marker: "keep-archive" });
  await idbSet("dub-v2:video:demo:0", { expires: 100, marker: "keep-dub" });

  installInterpretSync({ role: "pagelens", chromeApi: pagelensChrome });
  const interpretSync = installInterpretSync({ role: "interpret", chromeApi: interpretChrome });

  const status = await interpretSync.syncWithPeer({ reason: "test-initial" });
  assert.equal(status.connected, true);
  const synced = interpretChrome.storage.store.settings;
  assert.equal(synced.text.model, "gpt-4o-mini");
  assert.equal(synced.text.apiKey, "sk-test");
  assert.equal(synced.asr.language, "en");
  assert.equal(synced.tts.baseUrl, "http://127.0.0.1:7860");
  assert.equal(synced.uiTheme, "cyber");
  assert.equal(synced.hitlMode, undefined, "PageLens-only agent fields are not copied");

  // Update theme in PageLens 同传 and verify it propagates back to PageLens while preserving hitlMode!
  await interpretChrome.storage.local.set({
    settings: { ...synced, uiTheme: "warm", tts: { ...synced.tts, lang: "EN" } },
  });
  await new Promise((r) => setTimeout(r, 30));
  assert.equal(pagelensChrome.storage.store.settings.uiTheme, "warm");
  assert.equal(pagelensChrome.storage.store.settings.tts.lang, "EN");
  assert.equal(pagelensChrome.storage.store.settings.hitlMode, "strict");
  assert.equal(pagelensChrome.storage.store.settings.text.summaryInputTokens, 150000);

  const manifest = await interpretSync.handleExternal({ type: "pl.sync.getManifest" });
  assert.equal(manifest.records["pl.asr.item.demo"].ts, 100);
  assert.equal(manifest.records["dub-queue:yt:demo"], undefined);
  assert.equal(manifest.records["pl.media.archive.yt:demo"], undefined);
  assert.equal(manifest.records["dub-v2:video:demo:0"], undefined);
  assert.equal((await idbGet("pl.asr.item.demo")).text, "caption line");
  assert.equal((await idbGet("dub-queue:yt:demo")).status, "queued");
  assert.equal((await idbGet("pl.media.archive.yt:demo")).marker, "keep-archive");
  assert.equal((await idbGet("dub-v2:video:demo:0")).marker, "keep-dub");
});

test("captions and voice reference sync; legacy audio, archive, and queue keys are skipped", async () => {
  installMemoryIndexedDB();
  const bus = makeExtensionBus();
  const pagelensChrome = bus.createChrome(PAGELENS_EXTENSION_ID, {});
  const interpretChrome = bus.createChrome(INTERPRET_EXTENSION_ID, {});
  const pagelensSync = installInterpretSync({ role: "pagelens", chromeApi: pagelensChrome });
  const interpretSync = installInterpretSync({ role: "interpret", chromeApi: interpretChrome });

  assert.equal(isSyncableIdbKey("pl.asr.item.cap1"), true);
  assert.equal(isSyncableIdbKey("pl.media.archive.yt:keep"), false);
  assert.equal(isSyncableIdbKey("pl.media.info.yt:keep"), false);
  assert.equal(isSyncableIdbKey("dub-v2:video:x:0"), false);
  assert.equal(isSyncableIdbKey("dub-queue:yt:keep"), false);

  await idbSet("pl.media.archive.yt:keep", { createdAt: 9, complete: true, audio: "STAY" });
  await idbSet("pl.media.info.yt:keep", { id: "yt:keep", added: 9, playable: true, audio: "STAY-INFO" });
  await idbSet("dub-v2:video:x:0", { expires: 99, audio: "STAY" });
  await idbSet("dub-queue:yt:keep", { id: "yt:keep", status: "queued", added: 9 });

  const skippedRead = await pagelensSync.handleExternal({
    type: "pl.sync.beginRead",
    kind: "idb",
    key: "pl.media.archive.yt:keep",
  });
  assert.equal(skippedRead.ok, true);
  assert.equal(skippedRead.skipped, true);
  assert.equal(skippedRead.exists, false);

  const skippedDubRead = await interpretSync.handleExternal({
    type: "pl.sync.beginRead",
    kind: "idb",
    key: "dub-v2:video:x:0",
  });
  assert.equal(skippedDubRead.skipped, true);
  assert.equal(skippedDubRead.exists, false);

  const skippedWrite = await pagelensSync.handleExternal({
    type: "pl.sync.beginWrite",
    transferId: "legacy-archive",
    kind: "idb",
    key: "pl.media.archive.yt:keep",
    payload: { audio: "REPLACED" },
    binaryCount: 4,
  });
  assert.deepEqual(skippedWrite, { ok: true, skipped: true });

  const skippedChunk = await pagelensSync.handleExternal({
    type: "pl.sync.writeChunk",
    transferId: "legacy-archive",
    binIndex: 0,
    chunkIndex: 0,
    totalChunks: 1,
    data: "AAAA",
  });
  assert.deepEqual(skippedChunk, { ok: true, skipped: true });

  const skippedCommit = await pagelensSync.handleExternal({
    type: "pl.sync.commitWrite",
    transferId: "legacy-archive",
  });
  assert.deepEqual(skippedCommit, { ok: true, skipped: true });

  const skippedInline = await interpretSync.handleExternal({
    type: "pl.sync.putInline",
    kind: "idb",
    key: "dub-queue:yt:keep",
    payload: { id: "yt:keep", status: "done", added: 1 },
  });
  assert.equal(skippedInline.skipped, true);
  assert.equal((await idbGet("dub-queue:yt:keep")).status, "queued");

  const skippedDelete = await pagelensSync.handleExternal({
    type: "pl.sync.deleteRecord",
    kind: "idbDelete",
    keys: ["pl.media.archive.yt:keep", "pl.media.info.yt:keep", "dub-v2:video:x:0", "dub-queue:yt:keep"],
    deletedAt: Date.now(),
  });
  assert.equal(skippedDelete.skipped, true);
  const skippedClear = await interpretSync.handleExternal({
    type: "pl.sync.deleteRecord",
    kind: "clearVideoDubCache",
    keys: ["x"],
    deletedAt: Date.now(),
  });
  assert.equal(skippedClear.skipped, true);
  assert.equal((await idbGet("pl.media.archive.yt:keep")).audio, "STAY");
  assert.equal((await idbGet("pl.media.info.yt:keep")).audio, "STAY-INFO");
  assert.equal((await idbGet("dub-v2:video:x:0")).audio, "STAY");

  await pagelensChrome.runtime.sendMessage({
    type: SYNC_NOTIFY_MSG,
    kind: "idb",
    key: "dub-v2:video:x:0",
  });
  await pagelensChrome.runtime.sendMessage({
    type: SYNC_NOTIFY_MSG,
    kind: "idbBatch",
    keys: ["dub-queue:yt:keep", "pl.media.archive.yt:keep"],
  });
  await pagelensChrome.runtime.sendMessage({
    type: SYNC_NOTIFY_MSG,
    kind: "idbDelete",
    keys: ["dub-v2:video:x:0"],
    deletedAt: Date.now(),
  });
  await pagelensChrome.runtime.sendMessage({
    type: SYNC_NOTIFY_MSG,
    kind: "clearVideoDubCache",
    videoId: "x",
    keys: ["dub-v2:video:x:0"],
    deletedAt: Date.now(),
  });
  await new Promise((resolve) => setTimeout(resolve, 40));
  assert.equal((await idbGet("dub-v2:video:x:0")).audio, "STAY");
  assert.equal(pagelensChrome.storage.store.plSyncTombstones, undefined);

  const now = Date.now();
  pagelensChrome.storage.store.plSyncTombstones = {
    ttsRef: now,
    "pl.asr.item.old": now,
    "dub-v2:video:x:0": now,
    "pl.media.archive.yt:keep": now,
    "dub-queue:yt:keep": now,
  };
  const cleaned = await pagelensSync.handleExternal({ type: "pl.sync.getManifest" });
  assert.equal(cleaned.records["pl.media.archive.yt:keep"], undefined);
  assert.equal(cleaned.records["dub-v2:video:x:0"], undefined);
  assert.equal(cleaned.records["dub-queue:yt:keep"], undefined);
  assert.equal(cleaned.tombstones.ttsRef, now);
  assert.equal(cleaned.tombstones["pl.asr.item.old"], now);
  assert.equal(cleaned.tombstones["dub-v2:video:x:0"], undefined);
  assert.equal(pagelensChrome.storage.store.plSyncTombstones["pl.media.archive.yt:keep"], undefined);
  assert.equal(pagelensChrome.storage.store.plSyncTombstones["dub-queue:yt:keep"], undefined);
  assert.equal((await idbGet("pl.media.archive.yt:keep")).audio, "STAY");

  const captionPut = await pagelensSync.handleExternal({
    type: "pl.sync.putInline",
    kind: "idb",
    key: "pl.asr.item.cap1",
    payload: { id: "cap1", at: 1234, text: "hola" },
  });
  assert.equal(captionPut.ok, true);
  assert.equal(captionPut.skipped, undefined);
  assert.equal((await idbGet("pl.asr.item.cap1")).text, "hola");
  assert.equal(pagelensChrome.storage.store["pl.asr.index"][0].id, "cap1");
  assert.equal(pagelensChrome.storage.store["pl.asr.index"][0].at, 1234);

  const captionRead = await interpretSync.handleExternal({
    type: "pl.sync.beginRead",
    kind: "idb",
    key: "pl.asr.item.cap1",
  });
  assert.equal(captionRead.ok, true);
  assert.equal(captionRead.exists, true);
  assert.equal(captionRead.inline, true);
  assert.equal(captionRead.payload.text, "hola");
  const manifest = await interpretSync.handleExternal({ type: "pl.sync.getManifest" });
  assert.equal(manifest.records["pl.asr.item.cap1"].ts, 1234);

  const record = {
    name: "voice",
    bytes: 4,
    updatedAt: 77,
    buffer: new Uint8Array([1, 2, 3, 4]).buffer,
  };
  const { payload, binaries } = encodeRecordForWire(record);
  const begin = await interpretSync.handleExternal({
    type: "pl.sync.beginWrite",
    transferId: "tts-1",
    kind: "ttsRef",
    key: "ttsRefAudio",
    payload,
    binaryCount: binaries.length,
  });
  assert.equal(begin.ok, true);
  assert.equal(begin.skipped, undefined);
  const chunks = splitUint8Chunks(binaries[0], 2);
  for (let i = 0; i < chunks.length; i++) {
    const part = await interpretSync.handleExternal({
      type: "pl.sync.writeChunk",
      transferId: "tts-1",
      binIndex: 0,
      chunkIndex: i,
      totalChunks: chunks.length,
      data: chunks[i],
    });
    assert.equal(part.ok, true);
  }
  const commit = await interpretSync.handleExternal({ type: "pl.sync.commitWrite", transferId: "tts-1" });
  assert.equal(commit.ok, true);
  const ttsRead = await pagelensSync.handleExternal({
    type: "pl.sync.beginRead",
    kind: "ttsRef",
    key: "ttsRefAudio",
  });
  assert.equal(ttsRead.exists, true);
  assert.equal(ttsRead.payload.name, "voice");
  const ttsBytes = joinBase64Chunks([
    (await pagelensSync.handleExternal({
      type: "pl.sync.readChunk",
      transferId: ttsRead.transferId,
      binIndex: 0,
      chunkIndex: 0,
    })).data,
  ]);
  assert.deepEqual(ttsBytes, new Uint8Array([1, 2, 3, 4]));
  const ttsManifest = await pagelensSync.handleExternal({ type: "pl.sync.getManifest" });
  assert.equal(ttsManifest.ttsRefMeta.exists, true);
  assert.equal(ttsManifest.ttsRefMeta.name, "voice");

  await interpretSync.handleExternal({
    type: "pl.sync.deleteRecord",
    kind: "idbDelete",
    keys: ["pl.asr.item.cap1"],
    deletedAt: Date.now(),
  });
  assert.equal(await idbGet("pl.asr.item.cap1"), undefined);
  assert.equal((await idbGet("pl.media.archive.yt:keep")).audio, "STAY");
  assert.equal((await idbGet("dub-v2:video:x:0")).audio, "STAY");
  assert.equal((await idbGet("dub-queue:yt:keep")).status, "queued");
});

test("local-only change notices exit before reading sync state or messaging", async () => {
  assert.equal(hasSyncableChange({ kind: "idb", key: "dub-queue:yt:a" }), false);
  assert.equal(hasSyncableChange({ kind: "idbBatch", keys: ["dub-queue:yt:a", "pl.media.archive.yt:a"] }), false);
  assert.equal(hasSyncableChange({ kind: "idbDelete", keys: ["dub-queue:yt:a", "pl.media.info.yt:a"] }), false);
  assert.equal(hasSyncableChange({ kind: "clearVideoDubCache", keys: ["x"] }), false);
  assert.equal(hasSyncableChange({ kind: "idb", key: "pl.asr.item.cap" }), true);
  assert.equal(hasSyncableChange({ kind: "idbDelete", keys: ["dub-queue:yt:a", "pl.asr.item.cap"] }), true);
  assert.equal(hasSyncableChange({ kind: "ttsRef", updatedAt: 1 }), true);

  const previous = globalThis.chrome;
  const sent = [];
  globalThis.chrome = { runtime: { sendMessage: async (msg) => { sent.push(msg); } } };
  try {
    notifySyncChange({ kind: "idb", key: "dub-queue:yt:a" });
    notifySyncChange({ kind: "idbDelete", keys: ["dub-queue:yt:a", "pl.media.archive.yt:a"], deletedAt: 1 });
    assert.deepEqual(sent, [], "queue and archive writes send no sync notice");
    notifySyncChange({ kind: "idb", key: "pl.asr.item.cap" });
    assert.deepEqual(sent.map((m) => m.key), ["pl.asr.item.cap"]);
  } finally {
    globalThis.chrome = previous;
  }

  installMemoryIndexedDB();
  const bus = makeExtensionBus();
  const pagelensChrome = bus.createChrome(PAGELENS_EXTENSION_ID, {});
  installInterpretSync({ role: "pagelens", chromeApi: pagelensChrome });
  const get = pagelensChrome.storage.local.get;
  let reads = 0;
  pagelensChrome.storage.local.get = async (keys) => { reads++; return get(keys); };
  await pagelensChrome.runtime.sendMessage({ type: SYNC_NOTIFY_MSG, kind: "idb", key: "dub-queue:yt:a" });
  await pagelensChrome.runtime.sendMessage({ type: SYNC_NOTIFY_MSG, kind: "idbBatch", keys: ["dub-queue:yt:a"] });
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(reads, 0, "non-syncable notices skip readSyncState");
});
