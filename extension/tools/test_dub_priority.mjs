import assert from "node:assert/strict";
import { test } from "node:test";
import { DubQueue, loadDubJobs, unifiedDubList } from "../lib/dub-queue.js";
import { ARCHIVE_PREFIX, archiveKeys, listDubArchives, loadFullMediaArchive, saveFullMediaArchive } from "../lib/audio-composer.js";
import { loadTimelineArchive, playTimelineArchive } from "../lib/timeline-archive.js";
import { encodeMonoWav } from "../lib/tts.js";
import { installMemoryIndexedDB } from "./idb_mem.mjs";
import { idbSet, idbGet } from "../lib/idb-kv.js";

test("[AC:unified-dub-priority#AC-1] stored archives, including pre-index audio, can be listed and removed", async () => {
  installMemoryIndexedDB();
  const bytes = new ArrayBuffer(180);
  const old = { videoId: "old", hasAudio: true, audioBuffer: bytes, title: "Old", expireAt: Date.now()+10000 };
  await idbSet("pl.media.archive.old", old);
  await saveFullMediaArchive({videoId:"new", complete:true, audioBlob:new Blob([bytes])});
  const rows = await listDubArchives();
  assert.deepEqual(rows.map(r => r.id).sort(), ["new","old"]);
  const queue = new DubQueue({ load: async () => [{id:"new",status:"ready"}] });
  assert.equal(unifiedDubList(await queue.list(), rows, []).length, 2);
  await queue.remove("old");
  await queue.remove("new");
  assert.deepEqual(await listDubArchives(), []);
  assert.deepEqual(await queue.list(), []);
  assert.equal(await idbGet("pl.media.archive.old"), undefined);
});

test("[AC:unified-dub-priority#AC-2] a live video shows queue progress in a single row", () => {
  const jobs = [{ id: "a", status: "running" }, { id: "b", status: "queued" }];
  const live = [{ id: "b", status: "live" }];
  const rows = unifiedDubList(jobs, [], live);
  assert.deepEqual(rows, [jobs[0], { id: "b", status: "queued", live: true }]);
});

test("deleting queued and active jobs waits for pending saves and continues the queue", async () => {
  installMemoryIndexedDB();
  const started = Promise.withResolvers();
  const ran = [];
  const queue = new DubQueue({ process: async (row, progress, signal) => {
    ran.push(row.id);
    if (row.id === "running") {
      started.resolve();
      await new Promise(resolve => signal.addEventListener("abort", resolve, { once: true }));
      // Simulate an archive write that began before cancellation and finished afterward.
      await saveFullMediaArchive({ videoId: row.id, complete: true, audioBlob: new Blob(["audio"]) });
    }
    return Date.now() + 10000;
  } });
  for (const id of ["running", "queued", "next"]) await queue.enqueue({ id });
  const worker = queue.drain();
  await started.promise;
  await queue.remove("queued");
  await queue.remove("running");
  await worker;
  assert.deepEqual(ran, ["running", "next"]);
  assert.deepEqual((await queue.list()).map(row => [row.id, row.status]), [["next", "ready"]]);
  assert.equal(await idbGet("dub-queue:running"), undefined);
  assert.equal(await idbGet("dub-queue:queued"), undefined);
  assert.deepEqual(await listDubArchives(), []);
});

test("manual pause frees the worker and a moved task keeps its position across restart", async () => {
  installMemoryIndexedDB();
  const started = Promise.withResolvers();
  const order = [];
  const queue = new DubQueue({ process: async (row, progress, signal) => {
    order.push(row.id);
    if (row.id === "one") {
      started.resolve();
      await new Promise(resolve => signal.addEventListener("abort", resolve, { once: true }));
    }
    return Date.now() + 1000;
  } });
  for (const id of ["one", "two", "three"]) await queue.enqueue({ id });
  const worker = queue.drain();
  await started.promise;
  await queue.setPaused("two", true);
  await queue.move("three", -1);
  await queue.setPaused("one", true);
  await worker;
  assert.deepEqual(order, ["one", "three"]);
  const restored = new DubQueue({ process: async row => { order.push(row.id); return Date.now() + 1000; } });
  const paused = (await restored.list()).filter(row => row.status === "paused");
  assert.deepEqual(paused.map(row => row.id).sort(), ["one", "two"]);
  await restored.move("two", -1);
  await restored.setPaused("two", false);
  await restored.setPaused("one", false);
  await restored.drain();
  assert.deepEqual(order, ["one", "three", "two", "one"]);
});

test("moving the next preload above running work hands off the worker and resumes the displaced job", async () => {
  installMemoryIndexedDB();
  const began = Promise.withResolvers();
  const attempts = [];
  const queue = new DubQueue({ process: async (row, _, signal) => {
    attempts.push(row.id);
    if (attempts.length === 1) {
      began.resolve();
      await new Promise(resolve => signal.addEventListener("abort", resolve, { once: true }));
    }
    return Date.now() + 60000;
  } });
  await queue.enqueue({ id: "first" });
  await queue.enqueue({ id: "second" });
  const worker = queue.drain();
  await began.promise;
  await queue.move("second", -1);
  await worker;
  assert.deepEqual(attempts, ["first", "second", "first"]);
});

test("automatic video playback accepts legacy timeline WAVs and skips partial, compact-only, expired or unrelated audio", async () => {
  installMemoryIndexedDB();
  const wav = encodeMonoWav(new Float32Array(120), 16000);
  const url = "https://youtu.be/archived";
  const key = "pl.media.archive.yt:archived";
  const legacy = { audioBlob: wav, url, expireAt: Date.now() + 60000 };
  await idbSet(key, legacy);
  assert.equal((await loadTimelineArchive(url)).audioBlob.size, wav.size);
  for (const changes of [
    { complete: false },
    { audioBlob: null, compactAudioBlob: wav },
    { audioBlob: new Blob([new Uint8Array(256)]) },
    { expireAt: Date.now() - 1000 },
  ]) {
    await idbSet(key, { ...legacy, ...changes });
    assert.equal(await loadTimelineArchive(url), null);
  }
  const part = "https://www.bilibili.com/video/BV123456?p=";
  await idbSet("pl.media.archive.bili:BV123456", { ...legacy, url: part + "1" });
  assert.equal(await loadTimelineArchive(part + "2"), null);
});

test("compact-mapped archives load for automatic playback while a bare compact track stays unplayable", async () => {
  installMemoryIndexedDB();
  const wav = encodeMonoWav(new Float32Array(16000 * 3), 16000);
  const url = "https://youtu.be/mapped";
  const lines = [{ id: "a", start: 10, end: 12 }, { id: "b", start: 20, end: 22 }];
  const compactCues = [{ id: "a", compactStart: 0, compactEnd: 1.5 }, { id: "b", compactStart: 1.75, compactEnd: 3 }];
  await saveFullMediaArchive({ videoId: "yt:mapped", url, complete: true, compactAudioBlob: wav });
  assert.equal(await loadTimelineArchive(url), null, "compact audio without cue mapping");
  await saveFullMediaArchive({ videoId: "yt:mapped", url, complete: true, lines, compactCues, compactAudioBlob: wav });
  const archive = await loadTimelineArchive(url);
  assert.equal(archive.compactMapped, true);
  assert.equal(archive.audioBlob, archive.compactAudioBlob);
  assert.deepEqual(archive.compactCues, compactCues);
  const key = "pl.media.archive.yt:mapped";
  const stored = await idbGet(key);
  for (const changes of [{ compactAudioBuffer: new ArrayBuffer(256) }, { timelineMode: "direct" }, { compactCues: [] }, { lines: [] }]) {
    await idbSet(key, { ...stored, ...changes });
    assert.equal(await loadTimelineArchive(url), null);
  }
});

test("compact-mapped playback seeks per cue and pauses audio in silent gaps", async () => {
  const archive = { compactMapped: true, lines: [{ id: "a", start: 10, end: 12 }, { id: "b", start: 20, end: 22 }],
    compactCues: [{ id: "a", compactStart: 0, compactEnd: 1.5 }, { id: "b", compactStart: 1.75, compactEnd: 3 }],
    audioBlob: new Blob(["x"]) };
  const times = [10.5, 10.5, 13, 21]; // first value seeds the clock
  let index = 0;
  const audio = { currentTime: 0, paused: true, ended: false, playbackRate: 1,
    play() { this.paused = false; return Promise.resolve(); }, pause() { this.paused = true; } };
  const observed = [];
  const video = async command => {
    if (command === "state") {
      if (index > 0) observed.push({ time: audio.currentTime, paused: audio.paused });
      const ended = index >= times.length;
      return { ok: true, currentTime: times[index++] ?? 22, seekRevision: 0, paused: false, readyState: 4, ended };
    }
    return { ok: true, paused: false };
  };
  URL.createObjectURL = () => "blob:x"; URL.revokeObjectURL = () => {};
  await playTimelineArchive(archive, { video, signal: new AbortController().signal, onEvent() {}, wantOriginalAudio: () => true, createAudio: () => audio });
  // Each observation shows the audio after the previous loop iteration (active, gap, second cue).
  assert.deepEqual(observed.slice(1, 4), [
    { time: 0.5, paused: false },
    { time: 0.5, paused: true },
    { time: 2.75, paused: false },
  ]);
});

test("markReady finishes a waiting live job without preprocessing it, and leaves other rows alone", async () => {
  installMemoryIndexedDB();
  const ran = [];
  const started = Promise.withResolvers();
  const queue = new DubQueue({ process: async (row, progress, signal) => {
    ran.push(row.id);
    if (row.id === "busy") {
      started.resolve();
      await new Promise(resolve => signal.addEventListener("abort", resolve, { once: true }));
    }
    return Date.now() + 1000;
  } });
  for (const id of ["busy", "live", "later"]) await queue.enqueue({ id });
  await queue.setPaused("later", true);
  const worker = queue.drain();
  await started.promise;
  await queue.claimLive("live");
  await queue.markReady("live", 4242);
  await queue.markReady("later", 1);
  await queue.markReady("missing", 1);
  await queue.markReady("busy", 777);
  await worker;
  queue.live.delete("live");
  await queue.drain();
  assert.deepEqual(ran, ["busy"], "ready rows are never preprocessed");
  const rows = Object.fromEntries((await queue.list()).map(row => [row.id, row]));
  assert.equal(rows.live.status, "ready");
  assert.equal(rows.live.expireAt, 4242);
  assert.equal(rows.busy.status, "ready", "a running background job is stopped and marked ready");
  assert.equal(rows.busy.expireAt, 777);
  assert.equal(rows.later.status, "paused", "paused rows keep their state");
  assert.equal((await idbGet("dub-queue:live")).status, "ready");
});

test("drain() synchronously sets worker and isBusy() while writes are pending, runs after save completes, and clears isBusy() when idle", async () => {
  const firstSave = Promise.withResolvers();
  const handoffSave = Promise.withResolvers();
  const ran = [];
  const stored = new Map();
  let saveCalls = 0;

  const queue = new DubQueue({
    load: async () => [],
    save: async row => {
      saveCalls += 1;
      if (row.id === "pending" && saveCalls === 1) await firstSave.promise;
      if (row.id === "handoff" && row.status === "queued") await handoffSave.promise;
      stored.set(row.id, structuredClone(row));
    },
    process: async row => {
      assert.equal(queue.isBusy(), true, "isBusy() stays true while processing");
      assert.equal(queue.background?.id, row.id);
      ran.push(row.id);
      return Date.now() + 60000;
    },
  });

  assert.equal(queue.worker, null);
  assert.equal(queue.isBusy(), false);

  const enqueuePending = queue.enqueue({ id: "pending" });
  const worker = queue.drain();
  assert.ok(queue.worker, "queue.worker is synchronously truthy while writes/save are pending");
  assert.equal(queue.worker, worker);
  assert.equal(queue.isBusy(), true, "queue.isBusy() is synchronously true while writes/save are pending");
  assert.equal(queue.drain(), worker, "repeated drain() while writes are pending returns the active worker");
  assert.deepEqual(ran, [], "processing waits for pending writes before starting");

  firstSave.resolve();
  await enqueuePending;
  await worker;

  assert.deepEqual(ran, ["pending"]);
  assert.equal(stored.get("pending").status, "ready");
  assert.equal(queue.worker, null);
  assert.equal(queue.background, null);
  assert.equal(queue.isBusy(), false, "isBusy() returns to false after drain finishes");

  // Live-to-queue handoff: deleting live and calling drain() keeps isBusy() continuously true even while writes are pending.
  await queue.claimLive("live-handoff");
  assert.equal(queue.isBusy(), true, "active live claim keeps isBusy() true");
  const enqueueHandoff = queue.enqueue({ id: "handoff" });
  queue.live.delete("live-handoff");
  const handoffWorker = queue.drain();
  assert.ok(queue.worker, "handoff drain() sets queue.worker synchronously");
  assert.equal(queue.isBusy(), true, "handoff never dips isBusy() to false while save is pending");
  handoffSave.resolve();
  await enqueueHandoff;
  await handoffWorker;

  assert.deepEqual(ran, ["pending", "handoff"]);
  assert.equal(queue.worker, null);
  assert.equal(queue.isBusy(), false);
});

test("concurrent enqueue and resume + drain() during run() wind-down never drop late work", async () => {
  const lateSave = Promise.withResolvers();
  const ran = [];
  const stored = new Map();
  let runCalls = 0;
  let lateEnqueue;
  let lateResume;

  const queue = new DubQueue({
    load: async () => [],
    save: async row => {
      if (row.id === "late" && row.status === "queued") await lateSave.promise;
      stored.set(row.id, structuredClone(row));
    },
    process: async row => {
      ran.push(row.id);
      return Date.now() + 60000;
    },
  });

  await queue.enqueue({ id: "first" });
  await queue.enqueue({ id: "paused-job" });
  await queue.setPaused("paused-job", true);

  const originalRun = queue.run.bind(queue);
  let activeWorker;
  queue.run = async () => {
    runCalls += 1;
    await originalRun();
    if (runCalls === 1) {
      // Simulate enqueue + setPaused + drain arriving right as run() winds down.
      lateEnqueue = queue.enqueue({ id: "late" });
      lateResume = queue.setPaused("paused-job", false);
      const reused = queue.drain();
      assert.equal(reused, activeWorker, "drain() during run() wind-down reuses the active loop");
      assert.equal(queue.isBusy(), true);
      lateSave.resolve();
    }
  };

  activeWorker = queue.drain();
  await activeWorker;
  await Promise.all([lateEnqueue, lateResume]);

  assert.equal(runCalls, 2, "while(drainRequested) re-entered run() after awaiting latest writes");
  assert.deepEqual(ran, ["first", "paused-job", "late"]);
  assert.equal(stored.get("first").status, "ready");
  assert.equal(stored.get("paused-job").status, "ready");
  assert.equal(stored.get("late").status, "ready");
  assert.equal(queue.worker, null);
  assert.equal(queue.isBusy(), false);

  // Microtask-edge drain right as run() finishes with drainRequested === false also never loses a wakeup,
  // both on the same microtask turn (before loop exits) and on the next microtask turn (right after while exits).
  let edgeWorker = null;
  let edgeEnqueue = null;
  let gapWorker = null;
  let gapEnqueue = null;
  let edgePhase = 0;
  queue.run = async () => {
    await originalRun();
    if (edgePhase === 0) {
      edgePhase = 1;
      queueMicrotask(() => {
        edgeEnqueue = queue.enqueue({ id: "microtask-edge" });
        edgeWorker = queue.drain();
      });
    } else if (edgePhase === 1 && ran.includes("microtask-edge")) {
      edgePhase = 2;
      queueMicrotask(() => {
        queueMicrotask(() => {
          gapEnqueue = queue.enqueue({ id: "microtask-gap" });
          gapWorker = queue.drain();
        });
      });
    }
  };

  await queue.drain();
  await edgeEnqueue;
  assert.ok(edgeWorker, "microtask-edge drain() ran");
  await edgeWorker;
  await new Promise(resolve => setImmediate(resolve));
  await gapEnqueue;
  assert.ok(gapWorker, "microtask-gap drain() ran");
  await gapWorker;
  assert.deepEqual(ran, ["first", "paused-job", "late", "microtask-edge", "microtask-gap"]);
  assert.equal(stored.get("microtask-edge").status, "ready");
  assert.equal(stored.get("microtask-gap").status, "ready");
  assert.equal(queue.worker, null);
  assert.equal(queue.isBusy(), false);
});

test("unifiedDubList and remove(id) handle in-progress jobs and completed audio or subtitle-only archives and clear IDB", async () => {
  installMemoryIndexedDB();
  const runningStarted = Promise.withResolvers();
  const expireAt = Date.now() + 60000;
  const wavBytes = new ArrayBuffer(180);

  // Seed completed archives in IDB: one with audio and two subtitle-only archives (with and without a queue row).
  await saveFullMediaArchive({
    videoId: "ready-audio",
    url: "https://youtu.be/audio1",
    title: "Audio Done",
    complete: true,
    audioBlob: new Blob([wavBytes]),
  });

  const subtitleArchive = (id, url, title) => ({
    videoId: id,
    url,
    title,
    complete: true,
    createdAt: Date.now(),
    expireAt,
    timelineMode: "subtitle-only",
    lines: [{ id: "l1", start: 0, end: 2, src: "Hello", zh: "你好" }],
    cues: [{ id: "l1", start: 0, end: 2, text: "你好" }],
    compactCues: [],
    audioBuffer: null,
    compactAudioBuffer: null,
    hasAudio: false,
    hasCompactAudio: false,
    hasSubtitles: true,
    byteLength: 0,
  });
  const subtitleInfo = (id, url, title) => ({
    id,
    url,
    title,
    added: Date.now(),
    expireAt,
    status: "ready",
    playable: false,
    complete: true,
    byteLength: 0,
    timelineMode: "subtitle-only",
    hasAudio: false,
    hasCompactAudio: false,
    hasSubtitles: true,
    audioMime: null,
    compactAudioMime: null,
  });

  const readySubInfo = subtitleInfo("ready-sub", "https://youtu.be/sub1", "Subtitle Only");
  const archiveOnlySubInfo = subtitleInfo("archive-only-sub", "https://youtu.be/sub2", "Archive Only Sub");
  const [readySubArchiveKey, readySubInfoKey] = archiveKeys("ready-sub");
  const [archiveOnlySubKey, archiveOnlySubInfoKey] = archiveKeys("archive-only-sub");
  await idbSet(readySubArchiveKey, subtitleArchive("ready-sub", "https://youtu.be/sub1", "Subtitle Only"));
  await idbSet(readySubInfoKey, readySubInfo);
  await idbSet(archiveOnlySubKey, subtitleArchive("archive-only-sub", "https://youtu.be/sub2", "Archive Only Sub"));
  await idbSet(archiveOnlySubInfoKey, archiveOnlySubInfo);

  // Seed ready queue rows in IDB before constructing DubQueue so loadDubJobs restores them.
  await idbSet("dub-queue:ready-audio", {
    id: "ready-audio",
    url: "https://youtu.be/audio1",
    title: "Audio Done",
    status: "ready",
    expireAt,
    added: 1,
    order: 1,
  });
  await idbSet("dub-queue:ready-sub", {
    id: "ready-sub",
    url: "https://youtu.be/sub1",
    title: "Subtitle Only",
    poster: "https://img.test/sub1.jpg",
    status: "ready",
    expireAt,
    added: 2,
    order: 2,
  });

  const queue = new DubQueue({
    process: async (row, _progress, signal) => {
      if (row.id === "running-job") {
        runningStarted.resolve();
        await new Promise(resolve => signal.addEventListener("abort", resolve, { once: true }));
      }
      return expireAt;
    },
  });

  await queue.enqueue({ id: "running-job", url: "https://youtu.be/run1", title: "Running" });
  await queue.enqueue({ id: "queued-job", url: "https://youtu.be/q1", title: "Queued" });
  await queue.enqueue({ id: "paused-job", url: "https://youtu.be/p1", title: "Paused" });
  await queue.enqueue({ id: "live-job", url: "https://youtu.be/l1", title: "Live Queued" });
  await queue.setPaused("paused-job", true);
  await queue.claimLive("live-job");

  const worker = queue.drain();
  await runningStarted.promise;

  const archives = [...(await listDubArchives()), readySubInfo, archiveOnlySubInfo];
  const live = [
    { id: "pure-live", url: "https://youtu.be/live0", title: "Pure Live", status: "live", detail: "实时翻译中" },
    { id: "live-job", url: "https://youtu.be/l1", title: "Live Queued", status: "live" },
  ];
  const unified = unifiedDubList(await queue.list(), archives, live);
  const byId = Object.fromEntries(unified.map(row => [row.id, row]));

  assert.equal(unified[0].id, "pure-live", "pure live row sorts first");
  assert.equal(byId["running-job"].status, "running");
  assert.equal(byId["queued-job"].status, "queued");
  assert.equal(byId["paused-job"].status, "paused");
  assert.equal(byId["live-job"].status, "queued");
  assert.equal(byId["live-job"].live, true);
  assert.equal(byId["ready-audio"].status, "ready");
  assert.equal(byId["ready-audio"].hasAudio, true);
  assert.equal(byId["ready-sub"].status, "ready", "subtitle-only archive stays ready instead of expired");
  assert.equal(byId["ready-sub"].hasAudio, false);
  assert.equal(byId["ready-sub"].hasSubtitles, true);
  assert.equal(byId["ready-sub"].timelineMode, "subtitle-only");
  assert.equal(byId["ready-sub"].poster, "https://img.test/sub1.jpg");
  assert.equal(byId["archive-only-sub"].status, "ready");
  assert.equal(byId["archive-only-sub"].hasAudio, false);
  assert.equal(byId["archive-only-sub"].hasSubtitles, true);

  // Remove every in-progress and completed entry (including subtitle-only archives).
  const allIds = ["queued-job", "paused-job", "running-job", "live-job", "ready-audio", "ready-sub", "archive-only-sub"];
  queue.live.delete("live-job");
  for (const id of allIds) {
    await queue.remove(id);
  }
  await worker;

  assert.deepEqual(await queue.list(), []);
  assert.deepEqual(await loadDubJobs(), []);
  assert.deepEqual(await listDubArchives(), []);
  assert.deepEqual(unifiedDubList(await queue.list(), await listDubArchives(), []), []);
  for (const id of allIds) {
    assert.equal(await idbGet("dub-queue:" + id), undefined, `dub-queue:${id} deleted from IDB`);
    for (const key of archiveKeys(id)) {
      assert.equal(await idbGet(key), undefined, `${key} deleted from IDB`);
    }
  }
  assert.equal(queue.worker, null);
  assert.equal(queue.background, null);
  assert.equal(queue.isBusy(), false);
});

test("[AC:unified-dub-priority#AC-4] queue.remove(id) prevents concurrent legacy archive migration from resurrecting deleted records", async () => {
  const db = installMemoryIndexedDB();
  const id = "legacy-queue-delete";
  const wav = encodeMonoWav(new Float32Array(1200), 8000);
  const bytes = await wav.arrayBuffer();
  const readStarted = Promise.withResolvers();
  const gate = Promise.withResolvers();
  const now = Date.now();
  const expireAt = now + 60_000;
  assert.ok(await idbSet(ARCHIVE_PREFIX + id, {
    videoId: id,
    title: "Legacy Queued Archive",
    url: "https://youtu.be/legacyDel",
    createdAt: now,
    expireAt,
    complete: true,
    hasAudio: true,
    audioMime: "audio/wav",
    audioBlob: wav,
    lines: [{ id: "l1", start: 0, end: 1, zh: "测试" }],
  }));
  db.get(ARCHIVE_PREFIX + id).audioBlob.arrayBuffer = () => {
    readStarted.resolve();
    return gate.promise.then(() => bytes.slice(0));
  };
  await idbSet("dub-queue:" + id, {
    id,
    url: "https://youtu.be/legacyDel",
    title: "Legacy Queued Archive",
    status: "ready",
    expireAt,
    added: now,
    order: 0,
  });

  const queue = new DubQueue({});
  const migrating = loadFullMediaArchive(id);
  await readStarted.promise;

  try {
    await queue.remove(id);
  } finally {
    gate.resolve();
  }
  const migrated = await migrating;

  assert.equal(migrated, null, "aborted legacy migration returns null once deleted via queue.remove");
  assert.equal(await idbGet("dub-queue:" + id), undefined, "queue row stays deleted");
  for (const key of archiveKeys(id)) {
    assert.equal(await idbGet(key), undefined, `${key} stays deleted after migration settles`);
  }
  assert.deepEqual(await listDubArchives(), [], "deleted legacy archive does not reappear in listDubArchives");
  assert.deepEqual(unifiedDubList(await queue.list(), await listDubArchives(), []), [], "unified queue stays empty");
});
