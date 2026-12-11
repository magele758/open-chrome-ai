import assert from "node:assert/strict";
import { idbDeletePrefix, idbGet, idbSet } from "../lib/idb-kv.js";
import {
  ASSET_REF_RE,
  V2A_ASSET_PREFIX,
  V2A_JOB_CACHE_PREFIX,
  V2A_MAX_BYTES,
  V2A_SESSION_INDEX_PREFIX,
  V2A_TTL_MS,
  copySessionArticleAssets,
  deleteArticleAsset,
  deleteSessionArticleAssets,
  getArticleAsset,
  listSessionArticleAssets,
  loadVideoArticleCache,
  parseAssetRefs,
  pruneVideoArticleAssets,
  replaceArticleAsset,
  rewriteAssetRefs,
  saveArticleAsset,
  saveVideoArticleCache,
} from "../lib/video-article-assets.js";
import {
  STORAGE_LIMITS,
  clearArticleAssetStorage,
  estimateValueBytes,
  inspectStorageUsage,
  pruneOversizedStorage,
} from "../lib/storage-maintenance.js";
import { deleteSession, loadSession, normalizeMessage, openSessionInWindow, saveSession } from "../lib/sessions.js";
import { installMemoryIndexedDB } from "./idb_mem.mjs";

installMemoryIndexedDB();

const bag = {};
globalThis.chrome = {
  storage: {
    local: {
      get: async (keys) => {
        if (keys == null) return { ...bag };
        if (typeof keys === "string") return { [keys]: bag[keys] };
        if (Array.isArray(keys)) {
          const out = {};
          for (const key of keys) out[key] = bag[key];
          return out;
        }
        const out = {};
        for (const key of Object.keys(keys)) out[key] = bag[key];
        return out;
      },
      set: async (obj) => Object.assign(bag, obj),
      remove: async (keys) => {
        for (const key of [].concat(keys)) delete bag[key];
      },
      getBytesInUse: (_keys, cb) => cb(0),
    },
  },
  windows: { getAll: async () => [] },
};

function freshStore() {
  installMemoryIndexedDB();
  for (const key of Object.keys(bag)) delete bag[key];
}

async function backdate(id, updatedAt) {
  const record = await getArticleAsset(id);
  assert.ok(record, `asset ${id} exists`);
  record.updatedAt = updatedAt;
  await idbSet(V2A_ASSET_PREFIX + id, record);
  return record;
}

console.log("refs");
const markdown = [
  "开头",
  '![架构分层](asset:v2a_arch "1:23")',
  "![封面](asset:v2a_cover)",
  "![短](asset:abc)",
  "![外链](https://example.com/a.png)",
].join("\n");
const refs = parseAssetRefs(markdown);
assert.equal(refs.length, 2);
assert.deepEqual(refs[0], {
  raw: '![架构分层](asset:v2a_arch "1:23")',
  caption: "架构分层",
  assetId: "v2a_arch",
  timeLabel: "1:23",
});
assert.equal(refs[1].caption, "封面");
assert.equal(refs[1].assetId, "v2a_cover");
assert.equal(refs[1].timeLabel, "");
const single = parseAssetRefs("![Sample](asset:demo_frame_1 '00:05')");
assert.equal(single.length, 1);
assert.equal(single[0].assetId, "demo_frame_1");
assert.equal(single[0].timeLabel, "00:05");
assert.equal(parseAssetRefs(markdown).length, 2, "global regex can be reused");
assert.equal(parseAssetRefs(null).length, 0);
assert.ok(ASSET_REF_RE.global);
const rewritten = rewriteAssetRefs(markdown, (ref) => `![${ref.caption}](images/${ref.assetId}.webp)`);
assert.ok(rewritten.includes("![架构分层](images/v2a_arch.webp)"));
assert.ok(rewritten.includes("![封面](images/v2a_cover.webp)"));
assert.ok(rewritten.includes("![短](asset:abc)"));
assert.equal(rewriteAssetRefs(markdown, () => null), markdown);

console.log("crud");
freshStore();
const blob = new Uint8Array(32);
const saved = await saveArticleAsset({
  sessionId: "sess-a",
  videoKey: "yt:abc",
  tSec: 12.5,
  durationSec: 75,
  width: 1600,
  height: 900,
  mime: "image/webp",
  blob,
  caption: "分层",
  visualClass: "architecture",
  takeaway: "三层组件以单向调用相连",
  screened: true,
  source: "capture",
  sha256: "abc123",
});
assert.match(saved.id, /^v2a_[a-zA-Z0-9_-]{4,76}$/);
assert.match(saved.id, /^[a-zA-Z0-9_-]{4,80}$/);
assert.equal(saved.bytes, 32);
assert.equal(saved.sessionId, "sess-a");
assert.equal(saved.caption, "分层");
assert.ok(saved.createdAt > 0 && saved.updatedAt === saved.createdAt);
const loaded = await getArticleAsset(saved.id);
assert.equal(loaded.bytes, 32);
assert.equal(loaded.blob.byteLength, 32);
assert.equal(loaded.sha256, "abc123");
assert.equal(loaded.durationSec, 75);
assert.equal(loaded.visualClass, "architecture");
assert.equal(loaded.takeaway, "三层组件以单向调用相连");
assert.equal(loaded.screened, true);
assert.deepEqual(await idbGet(V2A_SESSION_INDEX_PREFIX + "sess-a"), [saved.id]);

await saveArticleAsset({ id: saved.id, sessionId: "sess-a", blob: new Uint8Array(8), caption: "again" });
assert.deepEqual(await idbGet(V2A_SESSION_INDEX_PREFIX + "sess-a"), [saved.id], "session index dedupes");

const named = await saveArticleAsset({
  id: "v2a_named",
  sessionId: "sess-a",
  blob: new Uint8Array(4),
  caption: "named",
});
assert.equal(named.id, "v2a_named");
for (const field of ["durationSec", "visualClass", "takeaway", "screened"]) {
  assert.equal(field in named, false, `legacy asset omits ${field}`);
}
const verified = await replaceArticleAsset(named.id, {
  durationSec: 10,
  visualClass: "chart",
  takeaway: "第二组数据更高",
  screened: true,
});
assert.equal(verified.visualClass, "chart");
assert.equal(verified.takeaway, "第二组数据更高");
assert.equal(verified.screened, true);
assert.equal(verified.durationSec, 10);
const listed = await listSessionArticleAssets("sess-a");
assert.deepEqual(listed.map((item) => item.id), [saved.id, "v2a_named"]);

const replaced = await replaceArticleAsset(named.id, {
  blob: new Uint8Array(20),
  caption: "replaced",
  tSec: 3.5,
  mime: "image/jpeg",
});
assert.equal(replaced.bytes, 20);
assert.equal(replaced.caption, "replaced");
assert.equal(replaced.tSec, 3.5);
assert.equal(replaced.mime, "image/jpeg");
assert.equal(replaced.durationSec, 10, "a frame edit retains the source duration");
for (const field of ["visualClass", "takeaway", "screened"]) {
  assert.equal(field in replaced, false, `changed pixels invalidate ${field}`);
}
assert.equal(replaced.createdAt, named.createdAt);
assert.ok(replaced.updatedAt >= named.updatedAt);
assert.equal(replaced.id, named.id);
assert.equal(await replaceArticleAsset("v2a_missing", { caption: "nope" }), null);
assert.equal(await getArticleAsset("no"), null);

assert.equal(await deleteArticleAsset(named.id), true);
assert.equal(await getArticleAsset(named.id), null);
assert.deepEqual(await idbGet(V2A_SESSION_INDEX_PREFIX + "sess-a"), [saved.id]);
assert.equal((await listSessionArticleAssets("sess-a")).length, 1);

console.log("shared session index");
freshStore();
const shared = await saveArticleAsset({
  id: "v2a_shared",
  sessionId: "fork-src",
  blob: new Uint8Array(16),
  caption: "shared",
  visualClass: "diagram",
  takeaway: "组件分组",
  screened: true,
});
const copied = await copySessionArticleAssets("fork-src", "fork-dst");
assert.equal(copied.length, 1);
assert.notEqual(copied[0], shared.id);
assert.equal((await getArticleAsset(copied[0])).caption, "shared");
assert.equal((await getArticleAsset(copied[0])).sessionId, "fork-dst");
assert.equal((await getArticleAsset(copied[0])).visualClass, "diagram");
assert.equal((await getArticleAsset(copied[0])).takeaway, "组件分组");
assert.equal((await getArticleAsset(copied[0])).screened, true);
assert.equal((await listSessionArticleAssets("fork-dst"))[0].id, copied[0]);
assert.deepEqual(await copySessionArticleAssets("empty-src", "nowhere"), []);
assert.equal(await idbGet(V2A_SESSION_INDEX_PREFIX + "nowhere"), undefined);

const removedSrc = await deleteSessionArticleAssets("fork-src");
assert.equal(removedSrc.deleted, 1);
assert.equal(await getArticleAsset(shared.id), null);
assert.equal((await getArticleAsset(copied[0])).caption, "shared");
assert.equal(await idbGet(V2A_SESSION_INDEX_PREFIX + "fork-src"), undefined);
const removedDst = await deleteSessionArticleAssets("fork-dst");
assert.equal(removedDst.deleted, 1);
assert.equal(await getArticleAsset(copied[0]), null);

console.log("cache");
freshStore();
const frameAsset = await saveArticleAsset({
  id: "v2a_frame",
  sessionId: "cache-sess",
  blob: new Uint8Array(12),
  caption: "frame",
});
const cached = await saveVideoArticleCache("vid/a?b", {
  transcriptSig: "sig-1",
  durationSec: 95,
  screeningVersion: 1,
  frames: [{
    id: frameAsset.id,
    targetSec: 1,
    tSec: 1.25,
    width: 320,
    height: 180,
    mime: "image/webp",
    score: 0.75,
    caption: "关键帧",
    sharpness: 120,
    structureRatio: 0.6875,
    edgeDensity: 0.23,
    dHash64: 0xabcden,
    blockGrid: Array.from({ length: 64 }, (_, i) => i),
    isBlackOrBlank: false,
    isBlurry: false,
    visualClass: "table",
    takeaway: "表格包含四列",
    screened: true,
    blob: new Uint8Array(99),
  }],
  outline: { sections: ["开场"], blob: new Uint8Array(8) },
});
assert.equal(cached.videoKey, "vid/a?b");
assert.equal(cached.frames[0].blob, undefined);
assert.equal(cached.outline.blob, undefined);
assert.deepEqual(cached.outline.sections, ["开场"]);
const round = await loadVideoArticleCache("vid/a?b");
assert.equal(round.transcriptSig, "sig-1");
assert.equal(round.durationSec, 95);
assert.equal(round.screeningVersion, 1);
assert.equal(round.frames[0].id, frameAsset.id);
assert.equal(round.frames[0].score, 0.75);
assert.equal(round.frames[0].caption, "关键帧");
assert.equal(round.frames[0].targetSec, 1);
assert.equal(round.frames[0].sharpness, 120);
assert.equal(round.frames[0].structureRatio, 0.6875);
assert.equal(round.frames[0].edgeDensity, 0.23);
assert.equal(round.frames[0].dHash64, "00000000000abcde");
assert.deepEqual(round.frames[0].blockGrid, Array.from({ length: 64 }, (_, i) => i));
assert.equal(round.frames[0].isBlackOrBlank, false);
assert.equal(round.frames[0].isBlurry, false);
assert.equal(round.frames[0].visualClass, "table");
assert.equal(round.frames[0].takeaway, "表格包含四列");
assert.equal(round.frames[0].screened, true);
assert.equal("blob" in round.frames[0], false);
assert.equal(JSON.stringify(round).includes("base64"), false);
assert.ok(String((await idbGet(V2A_JOB_CACHE_PREFIX + encodeURIComponent("vid/a?b")))?.videoKey) === "vid/a?b");
assert.equal(await loadVideoArticleCache(""), null);
assert.equal(await saveVideoArticleCache("", { transcriptSig: "x" }), null);
await idbSet(V2A_JOB_CACHE_PREFIX + "legacy", {
  videoKey: "legacy",
  durationSec: 95,
  frames: [{ id: frameAsset.id, tSec: 1.25, caption: "旧图注" }],
});
const legacy = await loadVideoArticleCache("legacy");
assert.equal(legacy.frames[0].caption, "旧图注");
assert.equal(legacy.screeningVersion, undefined);
assert.equal(legacy.frames[0].screened, undefined);
assert.equal(legacy.frames[0].dHash64, undefined);

console.log("prune");
freshStore();
const now = Date.now();
const expired = await saveArticleAsset({ id: "v2a_expired", sessionId: "live", blob: new Uint8Array(100), caption: "old" });
const kept = await saveArticleAsset({ id: "v2a_kept", sessionId: "live", blob: new Uint8Array(80), caption: "live" });
const freshOrphan = await saveArticleAsset({ id: "v2a_freshorphan", blob: new Uint8Array(40), caption: "fresh" });
const staleOrphan = await saveArticleAsset({ id: "v2a_staleorphan", blob: new Uint8Array(50), caption: "stale" });
await idbSet(V2A_SESSION_INDEX_PREFIX + "ghost", ["v2a_freshorphan"]);
await backdate(expired.id, now - V2A_TTL_MS - 5000);
await backdate(kept.id, now - 2 * 60 * 60 * 1000);
await backdate(staleOrphan.id, now - 2 * 60 * 60 * 1000);
await backdate(freshOrphan.id, now - 5 * 60 * 1000);

const pruned = await pruneVideoArticleAssets({
  maxBytes: V2A_MAX_BYTES,
  liveSessionIds: new Set(["live"]),
  now,
});
assert.equal(pruned.deletedExpired, 1);
assert.equal(await getArticleAsset(expired.id), null);
assert.equal((await getArticleAsset(kept.id)).caption, "live");
assert.equal(await idbGet(V2A_SESSION_INDEX_PREFIX + "ghost"), undefined, "orphan index dropped");
assert.equal((await getArticleAsset(freshOrphan.id)).caption, "fresh", "grace keeps a recent unreferenced frame");
assert.equal(await getArticleAsset(staleOrphan.id), null);
assert.equal(pruned.deletedOrphans, 1);
assert.equal(pruned.freedBytes, 150);
assert.deepEqual(await idbGet(V2A_SESSION_INDEX_PREFIX + "live"), ["v2a_kept"]);

const oldA = await saveArticleAsset({ id: "v2a_lru_a", sessionId: "live", blob: new Uint8Array(800) });
const oldB = await saveArticleAsset({ id: "v2a_lru_b", sessionId: "live", blob: new Uint8Array(800) });
const newest = await saveArticleAsset({ id: "v2a_lru_c", sessionId: "live", blob: new Uint8Array(800) });
await backdate(oldA.id, now - 3 * 60 * 60 * 1000);
await backdate(oldB.id, now - 2 * 60 * 60 * 1000);
await backdate(newest.id, now - 60 * 1000);
await backdate(kept.id, now - 60 * 1000);
const budget = await pruneVideoArticleAssets({ maxBytes: 900, now });
assert.equal(budget.deletedOverBudget >= 2, true);
assert.equal(await getArticleAsset(oldA.id), null);
const remaining = [];
for (const id of [kept.id, oldB.id, newest.id, oldA.id]) {
  if (await getArticleAsset(id)) remaining.push(id);
}
assert.ok(remaining.includes(newest.id));
assert.equal(remaining.includes(oldA.id), false);
assert.ok(budget.freedBytes >= 1600);

console.log("storage maintenance");
freshStore();
const asset = await saveArticleAsset({
  id: "v2a_account",
  sessionId: "acct",
  blob: new Uint8Array(64),
  caption: "account",
});
await idbSet("pl.asr.item.c", { text: "字幕" });
const usage = await inspectStorageUsage();
assert.equal(usage.articleAssetCount, 1);
assert.ok(usage.articleAssetBytes >= 64);
assert.equal(usage.otherBytes, estimateValueBytes({ text: "字幕" }));
assert.equal(usage.otherCount, 1);
assert.equal(
  usage.totalBytes,
  usage.dubCacheBytes + usage.archiveBytes + usage.sessionBytes + usage.articleAssetBytes + usage.otherBytes + usage.chromeStorageBytes,
);
const cleared = await clearArticleAssetStorage();
assert.ok(cleared.deletedKeys >= 2);
assert.equal(cleared.freedBytes, usage.articleAssetBytes);
assert.equal(await getArticleAsset(asset.id), null);
assert.equal((await inspectStorageUsage()).articleAssetBytes, 0);
assert.equal((await inspectStorageUsage()).otherBytes, usage.otherBytes);
assert.equal(STORAGE_LIMITS.maxArticleAssetBytes, V2A_MAX_BYTES);

await saveArticleAsset({ id: "v2a_big_a", blob: new Uint8Array(500) });
await saveArticleAsset({ id: "v2a_big_b", blob: new Uint8Array(500) });
await idbSet("pl.sessions.item.keep", { id: "keep", messages: [{ role: "user", text: "stay" }] });
const maintenance = await pruneOversizedStorage({ maxArticleAssetBytes: 600 });
assert.ok(maintenance.prunedArticleAssets >= 1);
assert.ok(maintenance.freedBytes >= 500);
assert.equal((await idbGet("pl.sessions.item.keep")).id, "keep");
assert.equal((await idbGet("pl.asr.item.c")).text, "字幕");

console.log("sessions");
freshStore();
const meta = normalizeMessage({
  role: "bot",
  text: '![帧](asset:v2a_meta1 "0:01")',
  image: `data:image/png;base64,${"A".repeat(400)}`,
  articleMeta: {
    videoKey: "  yt:video  ",
    title: "标".repeat(400),
    url: "https://example.com/watch?v=1",
    style: "notes",
    density: "sparse",
    tabId: 7,
    blob: new Uint8Array(80),
    image: `data:image/png;base64,${"B".repeat(800)}`,
    frames: [{ blob: new Uint8Array(10) }],
  },
});
assert.equal(meta.image, undefined);
assert.equal(meta.hasImage, true);
assert.equal(meta.articleMeta.videoKey, "yt:video");
assert.equal(meta.articleMeta.title.length, 300);
assert.equal(meta.articleMeta.url, "https://example.com/watch?v=1");
assert.equal(meta.articleMeta.style, "notes");
assert.equal(meta.articleMeta.density, "sparse");
assert.equal(meta.articleMeta.tabId, 7);
assert.equal(meta.articleMeta.blob, undefined);
assert.equal(meta.articleMeta.frames, undefined);
assert.equal(JSON.stringify(meta).includes("base64"), false);
assert.equal(normalizeMessage({ role: "user", text: "plain" }).articleMeta, undefined);
assert.equal(normalizeMessage({
  role: "bot",
  text: "x",
  articleMeta: { videoKey: "data:image/png;base64,AAAA", title: "ok" },
}).articleMeta.title, "ok");

const sessionAsset = await saveArticleAsset({
  id: "v2a_sess",
  sessionId: "src-sess",
  blob: new Uint8Array(24),
  caption: "session",
});
await saveSession({
  id: "src-sess",
  messages: [{
    role: "bot",
    text: '看图 ![帧](asset:v2a_sess "0:04")',
    image: `data:image/png;base64,${"C".repeat(300)}`,
    articleMeta: meta.articleMeta,
  }],
}, { windowId: 1 });
await saveSession({
  id: "other-sess",
  messages: [{ role: "user", text: "别的窗口" }],
}, { windowId: 2 });
const stored = await loadSession("src-sess");
assert.equal(stored.messages[0].articleMeta.videoKey, "yt:video");
assert.equal(stored.messages[0].image, undefined);
assert.ok(stored.messages[0].text.includes("asset:v2a_sess"));
assert.equal(JSON.stringify(stored).includes("base64"), false);

chrome.windows = { getAll: async () => [{ id: 1 }, { id: 2 }] };
const fork = await openSessionInWindow("src-sess", 2);
assert.ok(fork && fork.id !== "src-sess");
const forkAsset = (await listSessionArticleAssets(fork.id))[0];
assert.notEqual(forkAsset.id, sessionAsset.id);
assert.match(fork.messages[0].text, new RegExp(`asset:${forkAsset.id}`));
assert.doesNotMatch(fork.messages[0].text, /v2a_sess/);
assert.match((await loadSession("src-sess")).messages[0].text, /v2a_sess/);
await replaceArticleAsset(forkAsset.id, { tSec: 11, blob: new Uint8Array([9]) });
assert.equal((await getArticleAsset(sessionAsset.id)).caption, "session");
assert.equal((await getArticleAsset(sessionAsset.id)).blob.length, 24);
assert.equal((await getArticleAsset(forkAsset.id)).tSec, 11);
await deleteSession("src-sess");
assert.equal(await getArticleAsset(sessionAsset.id), null);
assert.equal((await getArticleAsset(forkAsset.id)).tSec, 11);
await deleteSession(fork.id);
assert.equal(await getArticleAsset(forkAsset.id), null);

const early = await saveArticleAsset({
  id: "v2a_early",
  blob: new Uint8Array([8, 8]),
  tSec: 10,
  videoKey: "yt:early",
  caption: "early",
});
assert.equal(early.sessionId, "");
await saveSession({
  id: "early-sess",
  messages: [
    { role: "user", text: "写成图文" },
    { role: "bot", text: '![帧](asset:v2a_early "0:10")' },
  ],
});
assert.equal((await getArticleAsset("v2a_early")).sessionId, "early-sess");
assert.deepEqual(await idbGet(V2A_SESSION_INDEX_PREFIX + "early-sess"), ["v2a_early"]);
await deleteSession("early-sess");
assert.equal(await getArticleAsset("v2a_early"), null);

const mutable = await saveArticleAsset({
  id: "v2a_mutable",
  sessionId: "edit-sess",
  videoKey: "yt:mutable",
  tSec: 10,
  durationSec: 80,
  blob: new Uint8Array([10]),
  mime: "image/webp",
  caption: "ten",
  visualClass: "formula",
  takeaway: "x = 10",
  screened: true,
});
await saveVideoArticleCache("yt:mutable", {
  screeningVersion: 1,
  frames: [{
    id: mutable.id, tSec: 10, mime: "image/webp", caption: "ten",
    visualClass: "formula", takeaway: "x = 10", screened: true, dHash64: "0000000000000010",
  }],
});
const moved = await replaceArticleAsset(mutable.id, { blob: new Uint8Array([11]), tSec: 11 });
assert.equal(moved.tSec, 11);
assert.equal(moved.blob[0], 11);
const cacheAfter = await loadVideoArticleCache("yt:mutable");
assert.notEqual(cacheAfter.frames[0].id, mutable.id);
assert.equal(cacheAfter.screeningVersion, 1);
assert.equal(cacheAfter.frames[0].dHash64, "0000000000000010");
assert.equal(cacheAfter.frames[0].screened, true);
const frozen = await getArticleAsset(cacheAfter.frames[0].id);
assert.equal(frozen.tSec, 10);
assert.equal(frozen.blob[0], 10);
assert.equal(frozen.durationSec, 80);
assert.equal(frozen.visualClass, "formula");
assert.equal(frozen.takeaway, "x = 10");
assert.equal(frozen.screened, true);
assert.equal((await getArticleAsset(mutable.id)).tSec, 11);

await idbDeletePrefix("pl.v2a.");

{
  let failWrites = false;
  let failCacheWrites = false;
  const data = new Map();
  globalThis.indexedDB = {
    open() {
      const tx = { oncomplete: null, onerror: null, onabort: null, error: null };
      const store = {
        get(key) {
          const req = { result: data.get(key), onsuccess: null, onerror: null };
          queueMicrotask(() => req.onsuccess?.());
          return req;
        },
        put(value, key) {
          if (failWrites || (failCacheWrites && key.startsWith(V2A_JOB_CACHE_PREFIX))) {
            tx.error = Object.assign(new Error("quota"), { name: "QuotaExceededError" });
            queueMicrotask(() => tx.onabort?.());
            return { onsuccess: null, onerror: null };
          }
          data.set(key, value);
          queueMicrotask(() => tx.oncomplete?.());
          return { onsuccess: null };
        },
        delete(key) {
          data.delete(key);
          queueMicrotask(() => tx.oncomplete?.());
          return { onsuccess: null };
        },
        getAll() {
          const req = { result: [], onsuccess: null };
          queueMicrotask(() => req.onsuccess?.());
          return req;
        },
        getAllKeys() {
          const req = { result: [], onsuccess: null };
          queueMicrotask(() => req.onsuccess?.());
          return req;
        },
      };
      tx.objectStore = () => store;
      const db = {
        objectStoreNames: { contains: () => true },
        createObjectStore() { return store; },
        transaction() { return tx; },
        close() {},
      };
      const req = { result: db, error: null, onsuccess: null, onerror: null, onupgradeneeded: null };
      queueMicrotask(() => req.onsuccess?.());
      return req;
    },
  };
  failWrites = true;
  const failed = await saveArticleAsset({ id: "v2a_unstored", sessionId: "sess-fail", blob: new Uint8Array([1, 2, 3]), tSec: 3 });
  assert.equal(failed, null);
  assert.equal(await getArticleAsset("v2a_unstored"), null);
  failWrites = false;
  const keptAsset = await saveArticleAsset({ id: "v2a_editfail", blob: new Uint8Array([4]), tSec: 4, mime: "image/webp" });
  assert.equal(keptAsset?.tSec, 4);
  failWrites = true;
  assert.equal(await replaceArticleAsset(keptAsset.id, { blob: new Uint8Array([9, 9]), tSec: 9 }), null);
  const reread = await getArticleAsset(keptAsset.id);
  assert.equal(reread.tSec, 4);
  assert.equal(reread.blob[0], 4);

  failWrites = false;
  const cacheAsset = await saveArticleAsset({
    videoKey: "yt:quota", blob: new Uint8Array([6]), tSec: 6, visualClass: "chart", screened: true,
  });
  await saveVideoArticleCache("yt:quota", {
    screeningVersion: 1,
    frames: [{ id: cacheAsset.id, tSec: 6, visualClass: "chart", screened: true }],
  });
  const beforeCount = data.size;
  failCacheWrites = true;
  assert.equal(await replaceArticleAsset(cacheAsset.id, { blob: new Uint8Array([8]), tSec: 8 }), null);
  assert.equal(data.size, beforeCount, "a failed freeze removes its unused copy");
  assert.equal((await loadVideoArticleCache("yt:quota")).frames[0].id, cacheAsset.id);
  const stillCached = await getArticleAsset(cacheAsset.id);
  assert.equal(stillCached.blob[0], 6);
  assert.equal(stillCached.screened, true);
}

console.log("video article assets ok");
