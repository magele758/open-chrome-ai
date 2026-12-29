import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { idbDel, idbGet, idbSet } from "../lib/idb-kv.js";
import {
  VF_INDEX_PREFIX,
  VF_ITEM_PREFIX,
  VF_LIMITS,
  clearAllMemoryVisualFrames,
  clearVisualFrameStorage,
  copySessionVisualFrames,
  deleteSessionVisualFrames,
  getVisualFrame,
  getVisualFrameDataUrl,
  listSessionVisualFrames,
  pruneVisualFrames,
  querySessionVisualFrames,
  sampleEvenly,
  saveVisualFrame,
} from "../lib/agent/visual-frame-store.js";
import { installMemoryIndexedDB } from "./idb_mem.mjs";

const FRAME_ID_RE = /^vf_[a-zA-Z0-9]{1,6}_\d{4}_[a-z0-9]+_[a-z0-9]{4}$/;
const SHA256_RE = /^[0-9a-f]{64}$/;

function makeUniqueBytes(size, seed = 1) {
  const bytes = new Uint8Array(size);
  let state = (seed >>> 0) || 1;
  const words = new Uint32Array(bytes.buffer, 0, Math.floor(size / 4));
  for (let i = 0; i < words.length; i += 1) {
    state ^= state << 13;
    state ^= state >>> 17;
    state ^= state << 5;
    words[i] = state >>> 0;
  }
  for (let i = words.length * 4; i < size; i += 1) {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    bytes[i] = state >>> 24;
  }
  return bytes;
}

function makeDataUrl(bytes, mimeType = "image/jpeg") {
  return `data:${mimeType};base64,${Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString("base64")}`;
}

function sha256Hex(bytes) {
  return createHash("sha256").update(bytes).digest("hex");
}

function makeThumb(fillValue, overrides = {}) {
  const arr = Array.from({ length: 64 }, () => fillValue);
  for (const [idx, val] of Object.entries(overrides)) {
    arr[Number(idx)] = val;
  }
  return arr;
}

function resetStore() {
  clearAllMemoryVisualFrames();
  return installMemoryIndexedDB();
}

function inRange(key, range) {
  if (!range) return true;
  if (range.lower !== undefined) {
    if (range.lowerOpen ? !(key > range.lower) : !(key >= range.lower)) return false;
  }
  if (range.upper !== undefined) {
    if (range.upperOpen ? !(key < range.upper) : !(key <= range.upper)) return false;
  }
  return true;
}

function installQuotaMockIDB({ shouldFailPut = () => false, onPut, onDelete } = {}) {
  const data = new Map();
  globalThis.IDBKeyRange = {
    bound: (lower, upper, lowerOpen = false, upperOpen = false) => ({
      lower,
      upper,
      lowerOpen,
      upperOpen,
    }),
  };

  function request(result) {
    const req = { result, error: null, onsuccess: null, onerror: null, onupgradeneeded: null };
    queueMicrotask(() => req.onsuccess?.());
    return req;
  }

  globalThis.indexedDB = {
    open() {
      const db = {
        objectStoreNames: { contains: () => true },
        createObjectStore() {
          return {};
        },
        transaction() {
          const tx = { oncomplete: null, onerror: null, onabort: null, error: null };
          let aborted = false;
          const staged = [];

          const store = {
            get(key) {
              return request(data.get(key));
            },
            put(value, key) {
              onPut?.(key, value);
              if (aborted || shouldFailPut(key, value)) {
                if (!aborted) {
                  aborted = true;
                  tx.error = Object.assign(new Error("quota"), { name: "QuotaExceededError" });
                }
                return { onsuccess: null, onerror: null };
              }
              staged.push({ op: "put", key, value });
              return request(undefined);
            },
            delete(key) {
              onDelete?.(key);
              if (aborted) return { onsuccess: null, onerror: null };
              staged.push({ op: "delete", key });
              return request(undefined);
            },
            getAll(range) {
              const out = [...data]
                .filter(([key]) => inRange(key, range))
                .map(([, value]) => value);
              return request(out);
            },
            getAllKeys(range) {
              const out = [...data.keys()].filter((key) => inRange(key, range));
              return request(out);
            },
          };

          tx.objectStore = () => store;
          queueMicrotask(() => {
            if (aborted) {
              tx.onabort?.();
              return;
            }
            for (const entry of staged) {
              if (entry.op === "put") data.set(entry.key, entry.value);
              else data.delete(entry.key);
            }
            tx.oncomplete?.();
          });
          return tx;
        },
        close() {},
      };
      const req = { result: db, error: null, onsuccess: null, onerror: null, onupgradeneeded: null };
      queueMicrotask(() => req.onsuccess?.());
      return req;
    },
  };

  return { data };
}

// 1. Constants check
console.log("constants");
assert.equal(VF_ITEM_PREFIX, "pl.vf.item.");
assert.equal(VF_INDEX_PREFIX, "pl.vf.idx.");
assert.deepEqual(VF_LIMITS, {
  l1MaxFramesPerSession: 24,
  l1MaxBytes: 16 * 1024 * 1024,
  l1SwMaxBytes: 8 * 1024 * 1024,
  l2MaxFramesPerSession: 64,
  l2MaxBytesPerSession: 12 * 1024 * 1024,
  l2GlobalMaxBytes: 80 * 1024 * 1024,
  minKeep: 6,
  lowWaterRatio: 0.85,
  ttlMs: 7 * 86400_000,
  delegateTtlMs: 86400_000,
  diffDedupThreshold: 0.006,
});

// 2. Raw binary Uint8Array storage, frameId format, meta fields, and truncation
console.log("raw storage & metadata");
{
  const idb = resetStore();
  const payload = makeUniqueBytes(513, 101);
  const longUrl = `https://example.com/path/${"u".repeat(600)}`;
  const longTitle = `Title-${"T".repeat(300)}`;
  const region = { x: 10, y: 20, width: 400, height: 300 };
  const viewport = { width: 1280, height: 720, dpr: 2 };
  const dataUrl = makeDataUrl(payload, "image/jpeg");

  const saved = await saveVisualFrame({
    sessionId: "sess_meta01",
    dataUrl,
    mimeType: "image/jpeg",
    width: 800,
    height: 600,
    viewport,
    region,
    gridStep: 50,
    annotated: true,
    tabId: 42,
    url: longUrl,
    title: longTitle,
    sourceTool: "browser_screenshot",
    toolCallId: "tc_001",
    label: "initial capture",
    thumb64: makeThumb(120),
    capturedAt: 1_700_000_000_000,
  });

  assert.equal(saved.reused, false);
  assert.match(saved.frameId, FRAME_ID_RE);
  assert.equal(saved.meta.frameId, saved.frameId);
  assert.equal(saved.meta.bytes, payload.byteLength);
  assert.equal(saved.meta.seq, 1);
  assert.equal(saved.meta.mimeType, "image/jpeg");
  assert.equal(saved.meta.width, 800);
  assert.equal(saved.meta.height, 600);
  assert.equal(saved.meta.tabId, 42);
  assert.equal(saved.meta.annotated, true);
  assert.equal(saved.meta.gridStep, 50);
  assert.equal(saved.meta.sourceTool, "browser_screenshot");
  assert.equal(saved.meta.toolCallId, "tc_001");
  assert.equal(saved.meta.label, "initial capture");
  assert.equal(saved.meta.capturedAt, 1_700_000_000_000);
  assert.ok(saved.meta.url.length <= 512, "url truncated to <= 512");
  assert.ok(saved.meta.url.startsWith("https://example.com/path/"));
  assert.ok(saved.meta.title.length <= 160, "title truncated to <= 160");
  assert.ok(saved.meta.title.startsWith("Title-"));
  assert.equal(saved.meta.sha256, sha256Hex(payload));

  const item = idb.get(VF_ITEM_PREFIX + saved.frameId);
  assert.ok(item, "L2 item exists");
  assert.ok(item.blob instanceof Uint8Array, "L2 blob stored as Uint8Array");
  assert.equal(item.blob.byteLength, payload.byteLength);
  assert.deepEqual(item.blob, payload);
  assert.equal(item.meta.frameId, saved.frameId);
  assert.equal("thumb64" in item.meta, false, "thumb64 not persisted in item meta");

  const idx = idb.get(VF_INDEX_PREFIX + "sess_meta01");
  assert.ok(Array.isArray(idx) && idx.length === 1);
  assert.equal(idx[0].frameId, saved.frameId);
  assert.equal("thumb64" in idx[0], false, "thumb64 not persisted in session index");
  assert.equal(idx[0].thumb64, undefined);
  assert.equal("blob" in idx[0], false, "raw blob not duplicated in session index");
  assert.equal("dataUrl" in idx[0], false, "dataUrl not persisted in session index");

  const loaded = await getVisualFrame(saved.frameId, "sess_meta01");
  assert.ok(loaded);
  assert.deepEqual(loaded.bytes, payload);
  assert.equal(await getVisualFrameDataUrl(saved.frameId, "sess_meta01"), dataUrl);
}

// 3. Monotonic seq across restart and after pruning earlier frames
console.log("monotonic seq");
{
  resetStore();
  const baseTs = Date.now() - 10 * 86400_000;
  const seqs = [];
  for (let i = 0; i < 3; i += 1) {
    const bytes = makeUniqueBytes(128, 200 + i);
    const res = await saveVisualFrame({
      sessionId: "sess_seq",
      dataUrl: makeDataUrl(bytes),
      mimeType: "image/jpeg",
      capturedAt: baseTs + i * 1000,
    });
    seqs.push(res.meta.seq);
  }
  assert.deepEqual(seqs, [1, 2, 3]);

  // Simulate SW restart
  clearAllMemoryVisualFrames();
  const afterRestart = await saveVisualFrame({
    sessionId: "sess_seq",
    dataUrl: makeDataUrl(makeUniqueBytes(128, 204)),
    mimeType: "image/jpeg",
    capturedAt: Date.now() - 10_000,
  });
  assert.equal(afterRestart.meta.seq, 4);

  // Add more fresh frames so total = 8, prune expired seq 1..3, restart, confirm seq continues at 9
  for (let i = 4; i < 8; i += 1) {
    const bytes = makeUniqueBytes(128, 201 + i);
    const res = await saveVisualFrame({
      sessionId: "sess_seq",
      dataUrl: makeDataUrl(bytes),
      mimeType: "image/jpeg",
      capturedAt: Date.now() - (8 - i) * 1000,
    });
    assert.equal(res.meta.seq, i + 1);
  }

  clearAllMemoryVisualFrames();
  const pruned = await pruneVisualFrames({ now: Date.now() });
  assert.equal(pruned.deletedExpired, 3);
  const remaining = await listSessionVisualFrames("sess_seq");
  assert.deepEqual(remaining.map((m) => m.seq), [4, 5, 6, 7, 8]);

  clearAllMemoryVisualFrames();
  const afterPrune = await saveVisualFrame({
    sessionId: "sess_seq",
    dataUrl: makeDataUrl(makeUniqueBytes(128, 299)),
    mimeType: "image/jpeg",
    capturedAt: Date.now(),
  });
  assert.equal(afterPrune.meta.seq, 9);

  // Prune down to 2 frames and verify seq remains strictly monotonic across restart
  await pruneVisualFrames({ maxFramesPerSession: 2, minKeep: 1, lowWaterRatio: 1, now: Date.now() });
  const stillLeft = await listSessionVisualFrames("sess_seq");
  assert.equal(stillLeft.length, 2);
  assert.deepEqual(stillLeft.map((m) => m.seq), [8, 9]);
  clearAllMemoryVisualFrames();
  const afterSessionPrune = await saveVisualFrame({
    sessionId: "sess_seq",
    dataUrl: makeDataUrl(makeUniqueBytes(128, 300)),
    mimeType: "image/jpeg",
    capturedAt: Date.now(),
  });
  assert.equal(afterSessionPrune.meta.seq, 10);
}

// 4. Pure-JS SHA-256 fallback (crypto.subtle temporarily hidden)
console.log("pure-JS sha256 fallback");
{
  resetStore();
  const cryptoObj = globalThis.crypto;
  assert.ok(cryptoObj, "globalThis.crypto available");
  const origSubtleDesc = Object.getOwnPropertyDescriptor(cryptoObj, "subtle");
  Object.defineProperty(cryptoObj, "subtle", {
    value: undefined,
    configurable: true,
    writable: true,
  });
  try {
    assert.equal(globalThis.crypto.subtle, undefined);
    // Test across SHA-256 block padding boundaries (55, 56, 64, 130 bytes)
    const sizes = [55, 56, 64, 130];
    let lastFrame;
    for (let i = 0; i < sizes.length; i += 1) {
      const payload = makeUniqueBytes(sizes[i], 400 + i);
      const expected = sha256Hex(payload);
      const saved = await saveVisualFrame({
        sessionId: "sess_sha",
        dataUrl: makeDataUrl(payload),
        mimeType: "image/jpeg",
        tabId: 1,
      });
      assert.match(saved.meta.sha256, SHA256_RE);
      assert.equal(saved.meta.sha256, expected, `pure-JS SHA-256 mismatch for ${sizes[i]} bytes`);
      lastFrame = { payload, saved };
    }
    const dup = await saveVisualFrame({
      sessionId: "sess_sha",
      dataUrl: makeDataUrl(lastFrame.payload),
      mimeType: "image/jpeg",
      tabId: 1,
    });
    assert.equal(dup.reused, true);
    assert.equal(dup.frameId, lastFrame.saved.frameId);
    assert.equal(dup.diffRatio, 0);
  } finally {
    if (origSubtleDesc) Object.defineProperty(cryptoObj, "subtle", origSubtleDesc);
    else delete cryptoObj.subtle;
  }
  assert.ok(globalThis.crypto.subtle, "crypto.subtle restored");
}

// 5. Dedup (SHA-256, tabId/region scoping, forceFresh, thumb64 threshold)
console.log("dedup");
{
  const idb = resetStore();
  const bytesA = makeUniqueBytes(256, 501);
  const regionA = { x: 0, y: 0, width: 300, height: 200 };
  const regionB = { x: 10, y: 10, width: 300, height: 200 };

  const f1 = await saveVisualFrame({
    sessionId: "sess_dedup",
    dataUrl: makeDataUrl(bytesA),
    mimeType: "image/jpeg",
    tabId: 7,
    region: regionA,
    thumb64: makeThumb(100),
  });
  assert.equal(f1.reused, false);
  assert.equal(idb.keys(VF_ITEM_PREFIX).length, 1);

  // Identical SHA-256, same session + tabId + region
  const f1Dup = await saveVisualFrame({
    sessionId: "sess_dedup",
    dataUrl: makeDataUrl(bytesA),
    mimeType: "image/jpeg",
    tabId: 7,
    region: regionA,
    thumb64: makeThumb(100),
  });
  assert.equal(f1Dup.reused, true);
  assert.equal(f1Dup.frameId, f1.frameId);
  assert.equal(f1Dup.diffRatio, 0);
  assert.equal(idb.keys(VF_ITEM_PREFIX).length, 1, "no duplicate blob stored");

  // Different tabId does NOT dedup
  const fDiffTab = await saveVisualFrame({
    sessionId: "sess_dedup",
    dataUrl: makeDataUrl(bytesA),
    mimeType: "image/jpeg",
    tabId: 8,
    region: regionA,
    thumb64: makeThumb(100),
  });
  assert.equal(fDiffTab.reused, false);
  assert.notEqual(fDiffTab.frameId, f1.frameId);

  // Different region does NOT dedup
  const fDiffRegion = await saveVisualFrame({
    sessionId: "sess_dedup",
    dataUrl: makeDataUrl(bytesA),
    mimeType: "image/jpeg",
    tabId: 7,
    region: regionB,
    thumb64: makeThumb(100),
  });
  assert.equal(fDiffRegion.reused, false);
  assert.notEqual(fDiffRegion.frameId, f1.frameId);

  // forceFresh bypasses SHA-256 dedup
  const fForcedSha = await saveVisualFrame({
    sessionId: "sess_dedup",
    dataUrl: makeDataUrl(bytesA),
    mimeType: "image/jpeg",
    tabId: 7,
    region: regionB,
    thumb64: makeThumb(100),
    forceFresh: true,
  });
  assert.equal(fForcedSha.reused, false);
  assert.notEqual(fForcedSha.frameId, fDiffRegion.frameId);

  // thumb64 diff below 0.006 reuses previous frame (1/255 ≈ 0.00392)
  const bytesB = makeUniqueBytes(256, 502);
  const fThumbDup = await saveVisualFrame({
    sessionId: "sess_dedup",
    dataUrl: makeDataUrl(bytesB),
    mimeType: "image/jpeg",
    tabId: 7,
    region: regionB,
    thumb64: makeThumb(101),
  });
  assert.equal(fThumbDup.reused, true);
  assert.equal(fThumbDup.frameId, fForcedSha.frameId);
  assert.ok(
    fThumbDup.diffRatio > 0 && fThumbDup.diffRatio < VF_LIMITS.diffDedupThreshold,
    `expected 0 < diffRatio < 0.006, got ${fThumbDup.diffRatio}`,
  );

  // forceFresh bypasses thumb64 diff dedup
  const fForcedThumb = await saveVisualFrame({
    sessionId: "sess_dedup",
    dataUrl: makeDataUrl(makeUniqueBytes(256, 503)),
    mimeType: "image/jpeg",
    tabId: 7,
    region: regionB,
    thumb64: makeThumb(101),
    forceFresh: true,
  });
  assert.equal(fForcedThumb.reused, false);
  assert.notEqual(fForcedThumb.frameId, fForcedSha.frameId);

  // thumb64 diff >= 0.006 stores a new frame (2/255 ≈ 0.00784)
  const fThumbNew = await saveVisualFrame({
    sessionId: "sess_dedup",
    dataUrl: makeDataUrl(makeUniqueBytes(256, 504)),
    mimeType: "image/jpeg",
    tabId: 7,
    region: regionB,
    thumb64: makeThumb(103),
  });
  assert.equal(fThumbNew.reused, false);
  assert.notEqual(fThumbNew.frameId, fForcedThumb.frameId);
  assert.ok(
    fThumbNew.diffRatio >= VF_LIMITS.diffDedupThreshold,
    `expected diffRatio >= 0.006, got ${fThumbNew.diffRatio}`,
  );
}

// 6. L1 LRU caps & minKeep protection
console.log("L1 LRU caps & minKeep");
{
  const origDocDesc = Object.getOwnPropertyDescriptor(globalThis, "document");
  const restoreDoc = () => {
    if (origDocDesc) Object.defineProperty(globalThis, "document", origDocDesc);
    else delete globalThis.document;
  };
  const setDoc = (value) => {
    if (value === undefined) delete globalThis.document;
    else Object.defineProperty(globalThis, "document", { value, configurable: true, writable: true });
  };

  try {
    // 6a. SW mode (document undefined -> 8 MiB cap): 10 frames * ~1.1 MiB (~11 MiB > 8 MiB)
    setDoc(undefined);
    assert.equal(typeof document, "undefined");
    resetStore();
    const bigSize = Math.floor(1.1 * 1024 * 1024);
    const swFrames = [];
    const swBase = Date.now() - 60_000;
    for (let i = 0; i < 10; i += 1) {
      const bytes = makeUniqueBytes(bigSize, 600 + i);
      const saved = await saveVisualFrame({
        sessionId: "sess_l1_sw",
        dataUrl: makeDataUrl(bytes),
        mimeType: "image/jpeg",
        capturedAt: swBase + i * 1000,
      });
      swFrames.push({ frameId: saved.frameId, bytes });
    }

    // Newest minKeep = 6 frames (4..9) must survive in L1 even after deleting their L2 records
    for (let i = 4; i < 10; i += 1) {
      await idbDel(VF_ITEM_PREFIX + swFrames[i].frameId);
      const hit = await getVisualFrame(swFrames[i].frameId, "sess_l1_sw");
      assert.ok(hit, `newest minKeep frame ${i} stays in L1`);
      assert.equal(hit.bytes.byteLength, bigSize);
      assert.equal(hit.bytes[0], swFrames[i].bytes[0]);
      assert.equal(hit.bytes[bigSize - 1], swFrames[i].bytes[bigSize - 1]);
    }

    // Oldest frame 0 was evicted from L1 (deleting L2 makes it unretrievable)
    await idbDel(VF_ITEM_PREFIX + swFrames[0].frameId);
    assert.equal(await getVisualFrame(swFrames[0].frameId, "sess_l1_sw"), null, "oldest frame evicted from L1");

    // Frame 1 was evicted from L1, still readable via L2 fallback, which re-populates L1
    const fallback = await getVisualFrame(swFrames[1].frameId, "sess_l1_sw");
    assert.ok(fallback, "evicted frame readable from L2 fallback");
    assert.equal(fallback.bytes[0], swFrames[1].bytes[0]);
    await idbDel(VF_ITEM_PREFIX + swFrames[1].frameId);
    const repopulated = await getVisualFrame(swFrames[1].frameId, "sess_l1_sw");
    assert.ok(repopulated, "L2 fallback re-populated L1");
    assert.equal(repopulated.bytes[0], swFrames[1].bytes[0]);

    // 6b. Sidepanel mode (document defined -> 16 MiB cap): 10 * 1.1 MiB = 11 MiB fits entirely in L1
    setDoc({});
    resetStore();
    const spFrames = [];
    const spBase = Date.now() - 60_000;
    for (let i = 0; i < 10; i += 1) {
      const bytes = makeUniqueBytes(bigSize, 700 + i);
      const saved = await saveVisualFrame({
        sessionId: "sess_l1_sp",
        dataUrl: makeDataUrl(bytes),
        mimeType: "image/jpeg",
        capturedAt: spBase + i * 1000,
      });
      spFrames.push({ frameId: saved.frameId, bytes });
    }
    for (let i = 0; i < 10; i += 1) {
      await idbDel(VF_ITEM_PREFIX + spFrames[i].frameId);
    }
    for (let i = 0; i < 10; i += 1) {
      const hit = await getVisualFrame(spFrames[i].frameId, "sess_l1_sp");
      assert.ok(hit, `sidepanel frame ${i} stays in L1 under 16 MiB cap`);
      assert.equal(hit.bytes[0], spFrames[i].bytes[0]);
    }

    // 6c. Per-session L1 frame cap of 24
    resetStore();
    const countFrames = [];
    for (let i = 0; i < 27; i += 1) {
      const bytes = makeUniqueBytes(128, 800 + i);
      const saved = await saveVisualFrame({
        sessionId: "sess_l1_cap",
        dataUrl: makeDataUrl(bytes),
        mimeType: "image/jpeg",
      });
      countFrames.push(saved.frameId);
    }
    for (let i = 0; i < 27; i += 1) {
      await idbDel(VF_ITEM_PREFIX + countFrames[i]);
    }
    for (let i = 0; i < 3; i += 1) {
      assert.equal(await getVisualFrame(countFrames[i], "sess_l1_cap"), null, `frame ${i} evicted past cap 24`);
    }
    for (let i = 3; i < 27; i += 1) {
      assert.ok(await getVisualFrame(countFrames[i], "sess_l1_cap"), `newest 24 frame ${i} stays in L1`);
    }

    // 6d. LRU touch moves accessed older frame to tail so unaccessed older frame evicts first
    setDoc(undefined);
    resetStore();
    const lruSize = 1_150_000; // 7 frames = 8.05 MB (< 8 MiB); 8 frames = 9.2 MB (> 8 MiB)
    const lruFrames = [];
    const lruBase = Date.now() - 60_000;
    for (let i = 0; i < 7; i += 1) {
      const bytes = makeUniqueBytes(lruSize, 900 + i);
      const saved = await saveVisualFrame({
        sessionId: "sess_lru",
        dataUrl: makeDataUrl(bytes),
        mimeType: "image/jpeg",
        capturedAt: lruBase + i * 1000,
      });
      lruFrames.push(saved.frameId);
    }
    // Touch frame 0 so frame 1 becomes LRU head (neither is in newest 6 once frame 7 is saved)
    assert.ok(await getVisualFrame(lruFrames[0], "sess_lru"));
    const eighth = await saveVisualFrame({
      sessionId: "sess_lru",
      dataUrl: makeDataUrl(makeUniqueBytes(lruSize, 907)),
      mimeType: "image/jpeg",
      capturedAt: lruBase + 7000,
    });
    lruFrames.push(eighth.frameId);

    await idbDel(VF_ITEM_PREFIX + lruFrames[1]);
    await idbDel(VF_ITEM_PREFIX + lruFrames[0]);
    assert.equal(await getVisualFrame(lruFrames[1], "sess_lru"), null, "unaccessed frame 1 evicted first");
    assert.ok(await getVisualFrame(lruFrames[0], "sess_lru"), "touched frame 0 preserved in L1");
  } finally {
    restoreDoc();
  }
}

// 7. L2 per-session cap (64 / 12 MiB), global cap, 85% hysteresis, minKeep, TTL, orphans
console.log("L2 pruning, hysteresis, TTL & orphans");
{
  // 7a. Saving 65 frames triggers per-session prune down to floor(64 * 0.85) = 54
  const idb = resetStore();
  const l2CountBase = Date.now() - 120_000;
  for (let i = 0; i < 65; i += 1) {
    await saveVisualFrame({
      sessionId: "sess_l2_count",
      dataUrl: makeDataUrl(makeUniqueBytes(128, 1000 + i)),
      mimeType: "image/jpeg",
      capturedAt: l2CountBase + i * 1000,
    });
  }
  const kept = await listSessionVisualFrames("sess_l2_count");
  assert.equal(kept.length, Math.floor(64 * 0.85)); // 54
  assert.equal(kept[0].seq, 12);
  assert.equal(kept.at(-1).seq, 65);
  assert.equal(idb.keys(VF_ITEM_PREFIX).length, 54);

  // 7b. Per-session byte cap hysteresis & minKeep protection
  resetStore();
  const l2BytesBase = Date.now() - 60_000;
  for (let i = 0; i < 10; i += 1) {
    await saveVisualFrame({
      sessionId: "sess_l2_bytes",
      dataUrl: makeDataUrl(makeUniqueBytes(1000, 1100 + i)),
      mimeType: "image/jpeg",
      capturedAt: l2BytesBase + i * 1000,
    });
  }
  const sessPrune = await pruneVisualFrames({
    maxBytesPerSession: 9000,
    lowWaterRatio: 0.85,
    minKeep: 6,
    now: Date.now(),
  });
  // 10000 > 9000 -> low-water 7650 -> prunes 3 oldest down to 7000
  assert.equal(sessPrune.deletedOverSessionBudget, 3);
  assert.equal(sessPrune.remainingBytes, 7000);
  assert.deepEqual((await listSessionVisualFrames("sess_l2_bytes")).map((m) => m.seq), [4, 5, 6, 7, 8, 9, 10]);

  const sessFloor = await pruneVisualFrames({
    maxBytesPerSession: 2000,
    lowWaterRatio: 0.85,
    minKeep: 6,
    now: Date.now(),
  });
  assert.equal(sessFloor.deletedOverSessionBudget, 1);
  assert.equal(sessFloor.remainingBytes, 6000, "minKeep=6 preserved even under tiny session budget");
  assert.equal((await listSessionVisualFrames("sess_l2_bytes")).length, 6);

  // 7c. Global cap no-op when total <= maxBytes
  resetStore();
  for (let i = 0; i < 4; i += 1) {
    await saveVisualFrame({
      sessionId: "sess_noop",
      dataUrl: makeDataUrl(makeUniqueBytes(1000, 1200 + i)),
      mimeType: "image/jpeg",
      capturedAt: Date.now() - 10_000 + i * 1000,
    });
  }
  const noopExact = await pruneVisualFrames({ maxBytes: 4000, now: Date.now() });
  assert.equal(noopExact.deletedOverGlobalBudget, 0);
  assert.equal(noopExact.deletedBlobs, 0);
  assert.equal(noopExact.remainingBytes, 4000);
  const noopUnder = await pruneVisualFrames({ maxBytes: 5000, now: Date.now() });
  assert.equal(noopUnder.deletedOverGlobalBudget, 0);
  assert.equal(noopUnder.remainingBytes, 4000);

  // 7d. Global cap 85% hysteresis & minKeep=6 per session
  resetStore();
  const gBase = Date.now() - 60_000;
  for (let i = 0; i < 10; i += 1) {
    await saveVisualFrame({
      sessionId: "sess_g1",
      dataUrl: makeDataUrl(makeUniqueBytes(1000, 1300 + i)),
      mimeType: "image/jpeg",
      capturedAt: gBase + i * 2000,
    });
    await saveVisualFrame({
      sessionId: "sess_g2",
      dataUrl: makeDataUrl(makeUniqueBytes(1000, 1400 + i)),
      mimeType: "image/jpeg",
      capturedAt: gBase + i * 2000 + 1000,
    });
  }
  // 20_000 > 18_000 -> low-water floor(18_000 * 0.85) = 15_300 -> prune 5 oldest down to 15_000
  const gPrune = await pruneVisualFrames({ maxBytes: 18_000, now: Date.now() });
  assert.equal(gPrune.deletedOverGlobalBudget, 5);
  assert.equal(gPrune.deletedBlobs, 5);
  assert.equal(gPrune.freedBytes, 5000);
  assert.equal(gPrune.remainingBytes, 15_000);

  // Tiny global budget still keeps minKeep=6 newest frames per session (12 frames = 12_000)
  const gTiny = await pruneVisualFrames({ maxBytes: 1000, now: Date.now() });
  assert.equal(gTiny.deletedOverGlobalBudget, 3);
  assert.equal(gTiny.remainingBytes, 12_000);
  assert.equal((await listSessionVisualFrames("sess_g1")).length, 6);
  assert.equal((await listSessionVisualFrames("sess_g2")).length, 6);

  // 7e. TTL expiry (normal 7d vs task_* delegate 24h) + 7f. orphan blob cleanup
  resetStore();
  const now = 1_790_000_000_000;
  const normalExpired = await saveVisualFrame({
    sessionId: "sess_ttl",
    dataUrl: makeDataUrl(makeUniqueBytes(200, 1501)),
    mimeType: "image/jpeg",
    capturedAt: now - VF_LIMITS.ttlMs - 1000,
  });
  const normalTwoDays = await saveVisualFrame({
    sessionId: "sess_ttl",
    dataUrl: makeDataUrl(makeUniqueBytes(200, 1502)),
    mimeType: "image/jpeg",
    capturedAt: now - VF_LIMITS.delegateTtlMs - 60_000,
  });
  const normalFresh = await saveVisualFrame({
    sessionId: "sess_ttl",
    dataUrl: makeDataUrl(makeUniqueBytes(200, 1503)),
    mimeType: "image/jpeg",
    capturedAt: now - VF_LIMITS.ttlMs + 60_000,
  });
  const delegateExpired = await saveVisualFrame({
    sessionId: "task_worker01",
    dataUrl: makeDataUrl(makeUniqueBytes(200, 1504)),
    mimeType: "image/jpeg",
    capturedAt: now - VF_LIMITS.delegateTtlMs - 1000,
  });
  const delegateFresh = await saveVisualFrame({
    sessionId: "task_worker01",
    dataUrl: makeDataUrl(makeUniqueBytes(200, 1505)),
    mimeType: "image/jpeg",
    capturedAt: now - VF_LIMITS.delegateTtlMs + 60_000,
  });
  const orphanId = "vf_orph_9999_0000_abcd";
  await idbSet(VF_ITEM_PREFIX + orphanId, {
    meta: { frameId: orphanId, bytes: 50, capturedAt: now },
    blob: makeUniqueBytes(50, 1599),
  });

  const ttlRes = await pruneVisualFrames({ now });
  assert.equal(ttlRes.deletedExpired, 2);
  assert.equal(ttlRes.deletedOrphans, 1);
  assert.equal(ttlRes.deletedBlobs, 3);
  assert.equal(ttlRes.freedBytes, 450);
  assert.equal(ttlRes.remainingBytes, 600);
  assert.equal(await getVisualFrame(normalExpired.frameId, "sess_ttl"), null);
  assert.ok(await getVisualFrame(normalTwoDays.frameId, "sess_ttl"));
  assert.ok(await getVisualFrame(normalFresh.frameId, "sess_ttl"));
  assert.equal(await getVisualFrame(delegateExpired.frameId, "task_worker01"), null);
  assert.ok(await getVisualFrame(delegateFresh.frameId, "task_worker01"));
  assert.equal(await idbGet(VF_ITEM_PREFIX + orphanId), undefined);
}

// 8. incognito & ephemeralOnly
console.log("incognito & ephemeralOnly");
{
  const idb = resetStore();
  const incBytes = makeUniqueBytes(192, 1601);
  const incUrl = makeDataUrl(incBytes);
  const inc = await saveVisualFrame({
    sessionId: "sess_incog",
    dataUrl: incUrl,
    mimeType: "image/jpeg",
    incognito: true,
    title: "Private page",
  });
  assert.equal(inc.ephemeralOnly, true);

  const ephBytes = makeUniqueBytes(192, 1602);
  const ephUrl = makeDataUrl(ephBytes);
  const eph = await saveVisualFrame({
    sessionId: "sess_eph",
    dataUrl: ephUrl,
    mimeType: "image/jpeg",
    ephemeralOnly: true,
    title: "Temp view",
  });
  assert.equal(eph.ephemeralOnly, true);

  assert.equal(idb.keys(VF_ITEM_PREFIX).length, 0, "no item keys written to IDB");
  assert.equal(idb.keys(VF_INDEX_PREFIX).length, 0, "no index keys written to IDB");

  assert.deepEqual((await getVisualFrame(inc.frameId, "sess_incog")).bytes, incBytes);
  assert.equal(await getVisualFrameDataUrl(inc.frameId, "sess_incog"), incUrl);
  assert.equal((await listSessionVisualFrames("sess_incog")).length, 1);
  assert.equal((await querySessionVisualFrames("sess_incog", { lastN: 1 })).frames[0].dataUrl, incUrl);

  assert.deepEqual((await getVisualFrame(eph.frameId, "sess_eph")).bytes, ephBytes);
  assert.equal(await getVisualFrameDataUrl(eph.frameId, "sess_eph"), ephUrl);
  assert.equal((await listSessionVisualFrames("sess_eph")).length, 1);
  assert.equal((await querySessionVisualFrames("sess_eph", { lastN: 1 })).frames[0].dataUrl, ephUrl);

  clearAllMemoryVisualFrames();
  assert.equal(await getVisualFrame(inc.frameId, "sess_incog"), null);
  assert.equal(await getVisualFrameDataUrl(inc.frameId, "sess_incog"), null);
  assert.deepEqual(await listSessionVisualFrames("sess_incog"), []);
  assert.deepEqual(await querySessionVisualFrames("sess_incog", { lastN: 1 }), {
    matchedTotal: 0,
    frames: [],
    missingBlobIds: [],
  });
  assert.equal(await getVisualFrame(eph.frameId, "sess_eph"), null);
  assert.deepEqual(await listSessionVisualFrames("sess_eph"), []);
}

// 9. querySessionVisualFrames & strict session isolation
console.log("query & session isolation");
{
  resetStore();
  // Strict session isolation
  const foreign = await saveVisualFrame({
    sessionId: "sess_B",
    dataUrl: makeDataUrl(makeUniqueBytes(160, 1700)),
    mimeType: "image/jpeg",
    title: "Secret B",
  });
  assert.equal(await getVisualFrame(foreign.frameId, "sess_A"), null);
  assert.equal(await getVisualFrameDataUrl(foreign.frameId, "sess_A"), null);
  const isolated = await querySessionVisualFrames("sess_A", { frameIds: [foreign.frameId] });
  assert.equal(isolated.matchedTotal, 0);
  assert.equal(isolated.frames.length, 0);

  // Priority order: frameIds > seqRange > fromTs/toTs > lastSeconds > lastN
  const t0 = Date.now() - 40_000;
  const qFrames = [];
  for (let i = 0; i < 5; i += 1) {
    const saved = await saveVisualFrame({
      sessionId: "sess_q",
      dataUrl: makeDataUrl(makeUniqueBytes(160, 1710 + i)),
      mimeType: "image/jpeg",
      capturedAt: t0 + i * 10_000,
    });
    qFrames.push(saved);
  }
  const byId = await querySessionVisualFrames("sess_q", {
    frameIds: [qFrames[0].frameId],
    seqRange: { from: 4, to: 5 },
    fromTs: t0 + 35_000,
    toTs: t0 + 45_000,
    lastSeconds: 1,
    lastN: 1,
  });
  assert.deepEqual(byId.frames.map((f) => f.meta.seq), [1]);

  const bySeq = await querySessionVisualFrames("sess_q", {
    seqRange: { from: 2, to: 3 },
    fromTs: t0 + 35_000,
    toTs: t0 + 45_000,
    lastSeconds: 1,
    lastN: 1,
  });
  assert.deepEqual(bySeq.frames.map((f) => f.meta.seq), [2, 3]);

  const byRangeEpoch = await querySessionVisualFrames("sess_q", {
    fromTs: t0 + 10_000,
    toTs: t0 + 25_000,
    lastSeconds: 1,
    lastN: 1,
  });
  assert.deepEqual(byRangeEpoch.frames.map((f) => f.meta.seq), [2, 3]);

  const byRangeIso = await querySessionVisualFrames("sess_q", {
    fromTs: new Date(t0 + 20_000).toISOString(),
    toTs: new Date(t0 + 30_000).toISOString(),
  });
  assert.deepEqual(byRangeIso.frames.map((f) => f.meta.seq), [3, 4]);

  const byLastSeconds = await querySessionVisualFrames("sess_q", {
    lastSeconds: 15,
    lastN: 1,
  });
  assert.deepEqual(byLastSeconds.frames.map((f) => f.meta.seq), [4, 5]);

  const byLastN = await querySessionVisualFrames("sess_q", { lastN: 2 });
  assert.deepEqual(byLastN.frames.map((f) => f.meta.seq), [4, 5]);

  // Cross-midnight local HH:MM[:SS] resolution (timezone-independent)
  const dec29_2355 = new Date(2026, 11, 29, 23, 55, 0).getTime();
  const dec30_0005 = new Date(2026, 11, 30, 0, 5, 0).getTime();
  const dec30_0010 = new Date(2026, 11, 30, 0, 10, 0).getTime();
  await saveVisualFrame({
    sessionId: "sess_mid",
    dataUrl: makeDataUrl(makeUniqueBytes(160, 1750)),
    mimeType: "image/jpeg",
    capturedAt: dec29_2355,
  });
  await saveVisualFrame({
    sessionId: "sess_mid",
    dataUrl: makeDataUrl(makeUniqueBytes(160, 1751)),
    mimeType: "image/jpeg",
    capturedAt: dec30_0005,
  });
  await saveVisualFrame({
    sessionId: "sess_mid",
    dataUrl: makeDataUrl(makeUniqueBytes(160, 1752)),
    mimeType: "image/jpeg",
    capturedAt: dec30_0010,
  });

  const crossMid = await querySessionVisualFrames("sess_mid", {
    fromTs: "23:50",
    toTs: "00:08",
    maxImages: 4,
  });
  assert.equal(crossMid.matchedTotal, 2);
  assert.deepEqual(crossMid.frames.map((f) => f.meta.capturedAt), [dec29_2355, dec30_0005]);

  const lateNight = await querySessionVisualFrames("sess_mid", {
    fromTs: "23:52",
    toTs: "23:59",
    maxImages: 4,
  });
  assert.equal(lateNight.matchedTotal, 1);
  assert.deepEqual(lateNight.frames.map((f) => f.meta.capturedAt), [dec29_2355]);

  const withSeconds = await querySessionVisualFrames("sess_mid", {
    fromTs: "23:54:30",
    toTs: "23:55:30",
    maxImages: 4,
  });
  assert.deepEqual(withSeconds.frames.map((f) => f.meta.capturedAt), [dec29_2355]);

  const afterSecond = await querySessionVisualFrames("sess_mid", {
    fromTs: "23:55:01",
    toTs: "23:59:00",
    maxImages: 4,
  });
  assert.equal(afterSecond.matchedTotal, 0);

  // Multi-day bare HH:MM picks most recent recorded date
  const dec28_2355 = new Date(2026, 11, 28, 23, 55, 0).getTime();
  await saveVisualFrame({
    sessionId: "sess_days",
    dataUrl: makeDataUrl(makeUniqueBytes(160, 1760)),
    mimeType: "image/jpeg",
    capturedAt: dec28_2355,
  });
  await saveVisualFrame({
    sessionId: "sess_days",
    dataUrl: makeDataUrl(makeUniqueBytes(160, 1761)),
    mimeType: "image/jpeg",
    capturedAt: dec29_2355,
  });
  const mostRecentDay = await querySessionVisualFrames("sess_days", {
    fromTs: "23:50",
    toTs: "23:59",
    maxImages: 4,
  });
  assert.equal(mostRecentDay.matchedTotal, 1);
  assert.deepEqual(mostRecentDay.frames.map((f) => f.meta.capturedAt), [dec29_2355]);

  // tabId, sourceTool, keyword (AND -> OR fallback)
  const kwA = await saveVisualFrame({
    sessionId: "sess_kw",
    dataUrl: makeDataUrl(makeUniqueBytes(160, 1770)),
    mimeType: "image/jpeg",
    tabId: 10,
    sourceTool: "screenshot",
    title: "Checkout Cart",
    url: "https://shop.example/cart",
    label: "step one",
  });
  const kwB = await saveVisualFrame({
    sessionId: "sess_kw",
    dataUrl: makeDataUrl(makeUniqueBytes(160, 1771)),
    mimeType: "image/jpeg",
    tabId: 10,
    sourceTool: "browser_click",
    title: "Order Confirm",
    url: "https://shop.example/confirm",
    label: "button submit",
  });
  const kwC = await saveVisualFrame({
    sessionId: "sess_kw",
    dataUrl: makeDataUrl(makeUniqueBytes(160, 1772)),
    mimeType: "image/jpeg",
    tabId: 20,
    sourceTool: "screenshot",
    title: "Account Profile",
    url: "https://shop.example/profile",
    label: "avatar settings",
  });

  assert.deepEqual(
    (await querySessionVisualFrames("sess_kw", { tabId: 10, maxImages: 4 })).frames.map((f) => f.meta.frameId),
    [kwA.frameId, kwB.frameId],
  );
  assert.deepEqual(
    (await querySessionVisualFrames("sess_kw", { sourceTool: "screenshot", maxImages: 4 })).frames.map((f) => f.meta.frameId),
    [kwA.frameId, kwC.frameId],
  );
  // AND matches only kwA
  assert.deepEqual(
    (await querySessionVisualFrames("sess_kw", { keyword: "checkout cart", maxImages: 4 })).frames.map((f) => f.meta.frameId),
    [kwA.frameId],
  );
  // AND returns 0 -> falls back to OR -> matches kwA and kwB
  assert.deepEqual(
    (await querySessionVisualFrames("sess_kw", { keyword: "cart confirm", maxImages: 4 })).frames.map((f) => f.meta.frameId),
    [kwA.frameId, kwB.frameId],
  );
  assert.equal((await querySessionVisualFrames("sess_kw", { keyword: "nonexistent" })).matchedTotal, 0);

  // sampleEvenly
  const seven = [0, 1, 2, 3, 4, 5, 6];
  assert.deepEqual(sampleEvenly([], 3), []);
  assert.deepEqual(sampleEvenly([0, 1], 3), [0, 1]);
  assert.deepEqual(sampleEvenly(seven, 1), [6]);
  assert.deepEqual(sampleEvenly(seven, 2), [0, 6]);
  assert.deepEqual(sampleEvenly(seven, 3), [0, 3, 6]);
  const s4 = sampleEvenly(seven, 4);
  assert.equal(s4.length, 4);
  assert.equal(s4[0], 0);
  assert.equal(s4[3], 6);
  assert.equal(sampleEvenly(seven, 10).length, 4, "sampleEvenly capped at 4");

  // Query maxImages capped at 4 even if caller asks for 10
  for (let i = 0; i < 7; i += 1) {
    await saveVisualFrame({
      sessionId: "sess_cap",
      dataUrl: makeDataUrl(makeUniqueBytes(120, 1780 + i)),
      mimeType: "image/jpeg",
    });
  }
  const capped = await querySessionVisualFrames("sess_cap", { maxImages: 10 });
  assert.equal(capped.matchedTotal, 7);
  assert.equal(capped.frames.length, 4);

  // Evicted blob graceful degradation
  await idbDel(VF_ITEM_PREFIX + kwB.frameId);
  clearAllMemoryVisualFrames();
  const degraded = await querySessionVisualFrames("sess_kw", {
    frameIds: [kwA.frameId, kwB.frameId],
  });
  assert.equal(degraded.matchedTotal, 2);
  assert.deepEqual(degraded.missingBlobIds, [kwB.frameId]);
  const entryA = degraded.frames.find((f) => f.meta.frameId === kwA.frameId);
  const entryB = degraded.frames.find((f) => f.meta.frameId === kwB.frameId);
  assert.equal(entryA.missingBlob, false);
  assert.ok(typeof entryA.dataUrl === "string" && entryA.dataUrl.startsWith("data:image/jpeg;base64,"));
  assert.equal(entryB.missingBlob, true);
  assert.equal(entryB.dataUrl, null);
}

// 10. copySessionVisualFrames (shallow copy) & deleteSessionVisualFrames (ref-counted)
console.log("copy & ref-counted delete");
{
  const idb = resetStore();
  const bytes1 = makeUniqueBytes(200, 1801);
  const bytes2 = makeUniqueBytes(200, 1802);
  const f1 = await saveVisualFrame({
    sessionId: "sess_src",
    dataUrl: makeDataUrl(bytes1),
    mimeType: "image/jpeg",
  });
  const f2 = await saveVisualFrame({
    sessionId: "sess_src",
    dataUrl: makeDataUrl(bytes2),
    mimeType: "image/jpeg",
  });
  assert.equal(idb.keys(VF_ITEM_PREFIX).length, 2);

  const copied = await copySessionVisualFrames("sess_src", "sess_dst");
  assert.equal(copied.length, 2);
  assert.deepEqual(copied.map((m) => m.frameId), [f1.frameId, f2.frameId]);
  assert.equal(idb.keys(VF_ITEM_PREFIX).length, 2, "shallow copy duplicates zero blobs");
  assert.equal((await listSessionVisualFrames("sess_dst")).length, 2);
  assert.equal(await getVisualFrameDataUrl(f1.frameId, "sess_dst"), makeDataUrl(bytes1));

  // Add a unique frame only in sess_src
  const f3 = await saveVisualFrame({
    sessionId: "sess_src",
    dataUrl: makeDataUrl(makeUniqueBytes(200, 1803)),
    mimeType: "image/jpeg",
  });
  assert.equal(idb.keys(VF_ITEM_PREFIX).length, 3);

  const delSrc = await deleteSessionVisualFrames("sess_src");
  assert.deepEqual(delSrc, { deletedBlobs: 1, preservedShared: 2 });
  assert.equal(idb.get(VF_INDEX_PREFIX + "sess_src"), undefined);
  assert.equal(idb.get(VF_ITEM_PREFIX + f3.frameId), undefined);
  assert.ok(idb.get(VF_ITEM_PREFIX + f1.frameId));
  assert.ok(idb.get(VF_ITEM_PREFIX + f2.frameId));
  assert.deepEqual((await getVisualFrame(f2.frameId, "sess_dst")).bytes, bytes2);

  const delDst = await deleteSessionVisualFrames("sess_dst");
  assert.deepEqual(delDst, { deletedBlobs: 2, preservedShared: 0 });
  assert.equal(idb.keys(VF_ITEM_PREFIX).length, 0);
  assert.equal(idb.get(VF_INDEX_PREFIX + "sess_dst"), undefined);
}

// 11. QuotaExceededError fallback
console.log("QuotaExceededError fallback");
{
  try {
    // Case A: first item write fails -> emergency prune clears old blobs -> retry succeeds
    clearAllMemoryVisualFrames();
    let failEnabled = false;
    let itemPutAttempts = 0;
    let itemDeleteCount = 0;
    const mockA = installQuotaMockIDB({
      shouldFailPut(key) {
        if (!failEnabled) return false;
        return key.startsWith(VF_ITEM_PREFIX) && itemPutAttempts === 1;
      },
      onPut(key) {
        if (failEnabled && key.startsWith(VF_ITEM_PREFIX)) itemPutAttempts += 1;
      },
      onDelete(key) {
        if (failEnabled && key.startsWith(VF_ITEM_PREFIX)) itemDeleteCount += 1;
      },
    });

    // Seed 12 old frames * 4 MiB = 48 MiB (emergency prune to 40 MiB * 0.85 = 34 MiB deletes 4, keeping >= minKeep=6)
    const oldIdx = [];
    const fourMb = 4 * 1024 * 1024;
    const seedNow = Date.now() - 60_000;
    for (let i = 0; i < 12; i += 1) {
      const frameId = `vf_old_${String(i + 1).padStart(4, "0")}_1000_abcd`;
      const meta = {
        frameId,
        sessionId: "sess_old",
        seq: i + 1,
        bytes: fourMb,
        mimeType: "image/jpeg",
        capturedAt: seedNow + i * 1000,
      };
      mockA.data.set(VF_ITEM_PREFIX + frameId, { meta, blob: new Uint8Array(fourMb) });
      oldIdx.push(meta);
    }
    mockA.data.set(VF_INDEX_PREFIX + "sess_old", oldIdx);

    failEnabled = true;
    const retryBytes = makeUniqueBytes(300, 1901);
    const retryUrl = makeDataUrl(retryBytes);
    const recovered = await saveVisualFrame({
      sessionId: "sess_quota_ok",
      dataUrl: retryUrl,
      mimeType: "image/jpeg",
    });
    assert.ok(!recovered.degradedToL1, "retry after emergency prune persisted to L2");
    assert.ok(itemPutAttempts >= 2, `expected retry put attempt, got ${itemPutAttempts}`);
    assert.equal(itemDeleteCount, 6, `expected 6 old frames pruned down to minKeep=6 (48 MiB > 12 MiB per-session cap), got ${itemDeleteCount}`);
    const remainingOld = (mockA.data.get(VF_INDEX_PREFIX + "sess_old") || []);
    assert.equal(remainingOld.length, 6, "minKeep=6 frames protected in sess_old");
    clearAllMemoryVisualFrames();
    assert.equal(await getVisualFrameDataUrl(recovered.frameId, "sess_quota_ok"), retryUrl);

    // Case B: persistent QuotaExceededError degrades gracefully to L1 without throwing
    clearAllMemoryVisualFrames();
    const mockB = installQuotaMockIDB({
      shouldFailPut: (key) => key.startsWith(VF_ITEM_PREFIX) || key.startsWith(VF_INDEX_PREFIX),
    });
    const degBytes = makeUniqueBytes(300, 1902);
    const degUrl = makeDataUrl(degBytes);
    const degraded = await saveVisualFrame({
      sessionId: "sess_quota_deg",
      dataUrl: degUrl,
      mimeType: "image/jpeg",
    });
    assert.equal(degraded.degradedToL1, true);
    assert.equal(mockB.data.size, 0, "no records persisted under persistent quota failure");
    assert.equal(await getVisualFrameDataUrl(degraded.frameId, "sess_quota_deg"), degUrl);
    assert.deepEqual((await getVisualFrame(degraded.frameId, "sess_quota_deg")).bytes, degBytes);

    // Case C: item write succeeds, index write fails -> orphan item cleaned up, degradedToL1=true, no dangling index
    clearAllMemoryVisualFrames();
    const mockC = installQuotaMockIDB({
      shouldFailPut: (key) => key.startsWith(VF_INDEX_PREFIX),
    });
    const idxFailBytes = makeUniqueBytes(300, 1903);
    const idxFailRes = await saveVisualFrame({
      sessionId: "sess_idx_fail",
      dataUrl: makeDataUrl(idxFailBytes),
      mimeType: "image/jpeg",
    });
    assert.equal(idxFailRes.degradedToL1, true);
    assert.equal(mockC.data.has(VF_ITEM_PREFIX + idxFailRes.frameId), false, "orphan blob cleaned after index failure");
    assert.equal(mockC.data.has(VF_INDEX_PREFIX + "sess_idx_fail"), false, "no dangling index written");
    assert.deepEqual((await getVisualFrame(idxFailRes.frameId, "sess_idx_fail")).bytes, idxFailBytes);
  } finally {
    resetStore();
  }
}

// 11b. Additional audit regressions (deleted owner isolation, sampleEvenly(0), blank tabId, idbIterate error)
console.log("audit regressions");
{
  // Origin session deleted after fork must NOT still read shared frame by meta.sessionId
  resetStore();
  const sharedSave = await saveVisualFrame({
    sessionId: "sess_origin",
    dataUrl: makeDataUrl(makeUniqueBytes(160, 2001)),
    mimeType: "image/jpeg",
  });
  await copySessionVisualFrames("sess_origin", "sess_fork");
  await deleteSessionVisualFrames("sess_origin");
  assert.equal(await getVisualFrame(sharedSave.frameId, "sess_origin"), null);
  assert.equal(await getVisualFrameDataUrl(sharedSave.frameId, "sess_origin"), null);
  assert.ok(await getVisualFrame(sharedSave.frameId, "sess_fork"));

  // sampleEvenly(items, 0) clamps to 1 (latest), not default 3
  assert.deepEqual(sampleEvenly([1, 2, 3, 4], 0), [4]);

  // Empty string tabId must not coerce to tabId 0
  const tab0 = await saveVisualFrame({
    sessionId: "sess_tab",
    dataUrl: makeDataUrl(makeUniqueBytes(160, 2002)),
    mimeType: "image/jpeg",
    tabId: 0,
  });
  const tab5 = await saveVisualFrame({
    sessionId: "sess_tab",
    dataUrl: makeDataUrl(makeUniqueBytes(160, 2003)),
    mimeType: "image/jpeg",
    tabId: 5,
  });
  const blankTabRes = await querySessionVisualFrames("sess_tab", { tabId: "" });
  assert.deepEqual(blankTabRes.frames.map((f) => f.meta.frameId), [tab0.frameId, tab5.frameId]);

  // pruneVisualFrames aborts safely when index openCursor fails (never wipes blobs as orphans)
  const dbMap = new Map();
  const keepMeta = {
    frameId: "vf_safe_0001_1000_abcd",
    sessionId: "sess_safe",
    seq: 1,
    bytes: 100,
    mimeType: "image/jpeg",
    capturedAt: Date.now(),
  };
  dbMap.set(VF_INDEX_PREFIX + "sess_safe", [keepMeta]);
  dbMap.set(VF_ITEM_PREFIX + keepMeta.frameId, { meta: keepMeta, blob: new Uint8Array(100) });
  globalThis.indexedDB = {
    open() {
      const db = {
        objectStoreNames: { contains: () => true },
        createObjectStore() {},
        transaction() {
          const tx = {
            oncomplete: null,
            onerror: null,
            onabort: null,
            error: null,
            objectStore() {
              return {
                openCursor(range) {
                  const req = { result: null, error: new Error("cursor failed"), onsuccess: null, onerror: null };
                  queueMicrotask(() => {
                    if (range?.lower === VF_INDEX_PREFIX) {
                      tx.error = req.error;
                      req.onerror?.();
                      tx.onerror?.();
                    } else {
                      req.result = null;
                      req.onsuccess?.();
                      tx.oncomplete?.();
                    }
                  });
                  return req;
                },
                delete(key) {
                  dbMap.delete(key);
                  const r = { result: undefined, onsuccess: null, onerror: null };
                  queueMicrotask(() => r.onsuccess?.());
                  return r;
                },
              };
            },
          };
          return tx;
        },
        close() {},
      };
      const req = { result: db, onsuccess: null, onerror: null, onupgradeneeded: null };
      queueMicrotask(() => req.onsuccess?.());
      return req;
    },
  };
  const aborted = await pruneVisualFrames({ maxBytes: 10 });
  assert.equal(aborted.deletedBlobs, 0);
  assert.equal(dbMap.has(VF_ITEM_PREFIX + keepMeta.frameId), true, "index scan failure must not wipe blobs");
  resetStore();
}

// 12. clearVisualFrameStorage
console.log("clearVisualFrameStorage");
{
  const idb = resetStore();
  await idbSet("pl.sessions.item.keep", { id: "keep", title: "untouched" });
  const c1 = await saveVisualFrame({
    sessionId: "sess_c1",
    dataUrl: makeDataUrl(makeUniqueBytes(250, 2001)),
    mimeType: "image/jpeg",
  });
  await saveVisualFrame({
    sessionId: "sess_c2",
    dataUrl: makeDataUrl(makeUniqueBytes(350, 2002)),
    mimeType: "image/jpeg",
  });
  assert.ok(idb.keys("pl.vf.").length === 4);

  const cleared = await clearVisualFrameStorage();
  assert.equal(cleared.deletedKeys, 4);
  assert.ok(cleared.freedBytes >= 600);
  assert.equal(idb.keys("pl.vf.").length, 0);
  assert.equal(await getVisualFrame(c1.frameId, "sess_c1"), null, "L1 cleared too");
  assert.deepEqual(await listSessionVisualFrames("sess_c1"), []);
  assert.deepEqual(await idbGet("pl.sessions.item.keep"), { id: "keep", title: "untouched" });
}

console.log("PASS: visual frame store");
