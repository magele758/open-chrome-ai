// Production interpretation flow: side panel -> service worker -> offscreen host
// -> InterpretController -> runPlannedInterpret, over a JSON-serializing message
// bus like chrome.runtime. The engine must keep running after the panel closes.
import assert from 'node:assert/strict';
import { archiveKeys, loadFullMediaArchive, saveFullMediaArchive } from '../lib/audio-composer.js';
import { saveDubJob } from '../lib/dub-queue.js';
import { videoIdentity } from '../lib/library.js';
import { dubArchiveVersion } from '../lib/interpret-policy.js';
import { preprocessAudio } from '../lib/preprocess-audio.js';
import { loadTimelineArchive } from '../lib/timeline-archive.js';
import { encodeMonoWav } from '../lib/tts.js';
import { installMemoryIndexedDB } from './idb_mem.mjs';
import { createInterpretHost } from '../lib/interpret-host.js';
import { createInterpretRouter, createNativeEventPort } from '../lib/interpret-host-sw.js';
import { closeNativeTransport } from '../lib/native-host.js';
import { loadSettings, saveSettings } from '../lib/storage.js';
import { INTERPRET_EVENT, INTERPRET_HOST, INTERPRET_NATIVE, INTERPRET_VIDEO, INTERPRET_CMD, toMessage } from '../lib/interpret-messages.js';
import { AUDIO_PAGE, createOffscreenDoc } from '../lib/offscreen-doc.js';
import { RemoteInterpretController } from '../sidepanel/interpret-client.js';
import { blob, chat, settings, sleep, source, until } from './interpret-test-harness.mjs';

console.warn = console.info = () => {};
const memory = installMemoryIndexedDB();
const openMemoryDb = indexedDB.open;
let pendingQueueWrite;
indexedDB.open = (...args) => {
  const request = openMemoryDb(...args);
  const db = request.result;
  const transaction = db.transaction.bind(db);
  db.transaction = (name, mode) => {
    const tx = transaction(name, mode);
    const pending = pendingQueueWrite;
    if (!pending || mode !== 'readwrite') return tx;
    const store = tx.objectStore(name);
    const put = store.put;
    let held = false;
    store.put = (value, key) => {
      if (key === pending.key) held = true;
      return put(value, key);
    };
    return {
      ...tx,
      objectStore: () => store,
      set oncomplete(complete) {
        tx.oncomplete = () => {
          if (!held) return complete();
          pending.started = true;
          void pending.gate.promise.then(complete);
        };
      },
    };
  };
  return request;
};

function holdQueueWrite(id) {
  assert.equal(pendingQueueWrite, undefined);
  const pending = { key: `dub-queue:${id}`, gate: Promise.withResolvers(), started: false };
  pendingQueueWrite = pending;
  return {
    get started() { return pending.started; },
    release() {
      if (pendingQueueWrite === pending) pendingQueueWrite = undefined;
      pending.gate.resolve();
    },
  };
}
globalThis.chrome = { storage: { local: { get: async () => ({ settings }) } } };
const BASE = 'chrome-extension://ext/';
const wire = value => (value === undefined ? undefined : JSON.parse(JSON.stringify(value)));

function createBus() {
  const contexts = new Set();
  function deliver(from, msg) {
    const payload = wire(msg);
    return new Promise((resolve, reject) => {
      queueMicrotask(() => {
        let pending = false, done = false;
        const respond = value => { if (!done) { done = true; resolve(wire(value)); } };
        const targets = [...contexts].filter(c => c !== from);
        for (const ctx of targets) {
          for (const listener of [...ctx.listeners]) {
            if (listener(payload, { url: from.url }, respond) === true) pending = true;
          }
        }
        if (pending || done) return;
        if (!targets.some(c => c.listeners.size)) reject(new Error('Could not establish connection. Receiving end does not exist.'));
        else resolve(undefined);
      });
    });
  }
  function context(path) {
    const ctx = { url: BASE + path, listeners: new Set() };
    ctx.runtime = {
      getURL: p => BASE + p,
      sendMessage: msg => deliver(ctx, msg),
      onMessage: { addListener: fn => ctx.listeners.add(fn), removeListener: fn => ctx.listeners.delete(fn) },
    };
    contexts.add(ctx);
    return ctx;
  }
  return { context, close: ctx => { ctx.listeners.clear(); contexts.delete(ctx); } };
}

function createPlayer() {
  const state = { ok: true, currentTime: 0, duration: 38, paused: false, ended: false, readyState: 4, playbackRate: 1, silenced: false, userPaused: false, seekRevision: 0 };
  const commands = [];
  let watchId = null;
  const video = async (tabId, cmd, arg = {}) => {
    commands.push({ tabId, cmd, action: arg?.action, watchId: arg?.watchId });
    if (cmd === 'control') state.paused = arg.action === 'pause';
    if (cmd === 'silence') state.silenced = true;
    if (cmd === 'restore') state.silenced = false;
    if (cmd === 'watch') watchId = arg?.watchId;
    if (cmd === 'unwatch' && (!arg?.watchId || arg.watchId === watchId)) watchId = null;
    return { ...state };
  };
  return { state, commands, video, get watchId() { return watchId; } };
}

function holdVideoCommand(player, command) {
  const video = player.video;
  const gate = Promise.withResolvers();
  let entered = false;
  player.video = async (tabId, cmd, arg) => {
    if (cmd === command && !entered) {
      entered = true;
      await gate.promise;
    }
    return video(tabId, cmd, arg);
  };
  return { get entered() { return entered; }, release: gate.resolve };
}

const subtitles = Array.from({ length: 9 }, (_, i) => ({ id: `s${i}`, start: 1 + i * 4, end: 5 + i * 4, src: `Sentence ${i}.` }));

function createExtension({ player, audioSeconds = 3, openSource = async () => source(subtitles, 38), preprocess = async () => Date.now() + 60000, nativeReply = { ok: true, pong: true }, engine = {} }) {
  const bus = createBus();
  const sw = bus.context('sw.js');
  const audios = [];
  let offscreen = null, host = null, created = 0;
  const updatedListeners = new Set();
  const removedListeners = new Set();
  const busyChecks = [];
  const chromeApi = {
    tabs: {
      get: async () => tab,
      onUpdated: { addListener: fn => updatedListeners.add(fn) },
      onRemoved: { addListener: fn => removedListeners.add(fn) },
    },
    alarms: { create: async () => {}, onAlarm: { addListener() {} } },
    runtime: {
      ...sw.runtime,
      sendMessage: async msg => {
        const reply = await sw.runtime.sendMessage(msg);
        if (msg.type === INTERPRET_HOST && msg.op === 'busy') busyChecks.push(reply?.busy);
        return reply;
      },
      getContexts: async () => (offscreen ? [{ documentUrl: offscreen.url }] : []),
      sendNativeMessage: async (_name, message) => ({ ...nativeReply, echo: message }),
    },
    offscreen: {
      createDocument: async ({ url }) => {
        assert.equal(url, AUDIO_PAGE);
        created++;
        offscreen = bus.context(url);
        delete offscreen.runtime.sendNativeMessage;
        host = createInterpretHost({ runtime: offscreen.runtime, preprocess, engineOptions: {
          openSource,
          cacheGet: async () => null, cacheSet: async () => {}, getTtsRef: async () => null,
          voiceRef: async () => blob, audioDuration: async () => 3, synthesizeTts: async () => ({ blob }), chat,
          createAudio: () => {
            const audio = { paused: true, currentTime: 0, playbackRate: 1,
              pause() { this.paused = true; }, async play() { this.paused = false; this.played = true; } };
            audios.push(audio);
            return audio;
          },
          ...engine,
        } });
      },
      closeDocument: async () => { if (offscreen) bus.close(offscreen); offscreen = null; },
    },
  };
  const doc = createOffscreenDoc({ chromeApi, sleep: () => sleep(1) });
  createInterpretRouter({ chromeApi, doc, video: player.video }).install();
  // Plays the page and the dub elements while unpaused, like a real tab would.
  const clock = setInterval(() => {
    if (!player.state.paused && !player.state.ended) player.state.currentTime += 0.1;
    if (player.state.currentTime >= player.state.duration) { player.state.currentTime = player.state.duration; player.state.ended = true; }
    for (const audio of audios) if (!audio.paused) {
      audio.currentTime += 0.1;
      if (audio.currentTime >= audioSeconds) { audio.pause(); audio.onended?.(); }
    }
  }, 5);
  return {
    bus, doc, audios, chromeApi, busyChecks,
    updateTab: (tabId, changeInfo) => { for (const fn of updatedListeners) fn(tabId, changeInfo, { id: tabId, ...changeInfo }); },
    removeTab: tabId => { for (const fn of removedListeners) fn(tabId); },
    get host() { return host; },
    get offscreen() { return offscreen; },
    get created() { return created; },
    openPanel: () => {
      const panel = bus.context('sidepanel/index.html');
      const client = new RemoteInterpretController({ runtime: panel.runtime, loadArchive: async () => null });
      const events = [];
      client.subscribe((event, state) => events.push({ event, state }));
      return { panel, client, events, close: () => { client.dispose(); bus.close(panel); } };
    },
    stop: () => clearInterval(clock),
  };
}

const tab = { id: 7, url: 'https://video.test/watch?v=flow', title: 'Flow' };

// Panel starts, then closes mid-run; the offscreen host finishes the whole video.
{
  const player = createPlayer();
  const ext = createExtension({ player });
  try {
    const first = ext.openPanel();
    await first.client.ready;
    assert.equal(first.client.isRunning(tab.id), false);
    await first.client.start({ tab, settings });
    assert.equal(ext.created, 1, 'start creates the offscreen document');
    await until(() => first.events.some(e => e.event.type === 'line'), 5000);
    assert(first.client.isRunning(tab.id), 'panel mirrors the running host task');
    assert(first.client.getState(tab.id).zh, 'panel mirror carries the current line');
    const cmds = player.commands.map(c => c.cmd);
    for (const cmd of ['pick', 'state', 'control', 'watch']) assert(cmds.includes(cmd), `page control goes through the worker: ${cmd}`);
    assert(player.commands.every(c => c.tabId === tab.id));

    const lineAtClose = ext.host.controller.getTask(tab.id)?.details?.lineId;
    first.close();
    assert(lineAtClose, 'some speech played before the panel closed');
    const playedAtClose = ext.audios.filter(a => a.played).length;
    assert(playedAtClose < subtitles.length, 'test closes the panel mid-run');

    await until(() => ext.host.controller.tasks.size === 0, 10000);
    assert.equal(ext.audios.filter(a => a.played).length, subtitles.length, 'every line still plays after the panel closed');
    assert(player.commands.some(c => c.cmd === 'unwatch'), 'engine released the page after finishing');
    await until(() => !ext.offscreen, 2000);
  } finally { ext.stop(); }
  console.log('PASS panel close does not interrupt interpretation; idle document is released');
}

// Reopening the panel resyncs the running task and can stop it.
{
  const player = createPlayer();
  const ext = createExtension({ player });
  try {
    const first = ext.openPanel();
    await first.client.ready;
    await first.client.start({ tab, settings });
    await until(() => first.events.some(e => e.event.type === 'line'), 5000);
    first.close();

    const second = ext.openPanel();
    await second.client.ready;
    assert(second.client.isRunning(tab.id), 'reopened panel sees the running task');
    assert.equal(second.client.getRunningTasks().length, 1);
    assert(second.events.some(e => e.event.type === 'sync' && e.state.tabId === tab.id));
    assert.equal(await ext.doc.release(), false, 'busy interpretation keeps the shared offscreen document');
    assert(ext.offscreen);

    await second.client.stop(tab.id);
    assert.equal(ext.host.controller.tasks.size, 0);
    await until(() => !second.client.isRunning(tab.id));
    assert(second.events.some(e => e.event.type === 'stopped'));
    assert(player.commands.some(c => c.cmd === 'restore' || c.cmd === 'unwatch'), 'stop hands the page back');
    await until(() => !ext.offscreen, 2000);
    second.close();
  } finally { ext.stop(); }
  console.log('PASS reopened panel resyncs and stops the background task');
}

// With the panel open the run ends normally and captions reach the panel.
{
  const player = createPlayer();
  const ext = createExtension({ player });
  try {
    const view = ext.openPanel();
    await view.client.ready;
    let captions = null;
    await view.client.start({ tab, settings, onCaptionsReady: c => { captions = c; } });
    await until(() => view.events.some(e => e.event.type === 'idle'), 10000);
    assert.equal(captions?.status, 'ready');
    assert(captions.cues.length > 0);
    assert(view.events.some(e => e.event.type === 'stopped'));
    assert(!view.events.some(e => e.event.type === 'error'), view.events.find(e => e.event.type === 'error')?.event.error);
    view.close();
  } finally { ext.stop(); }
  console.log('PASS open panel receives lifecycle events and final captions');
}

// Only the offscreen host may drive pages or native messaging through the worker.
{
  const player = createPlayer();
  const ext = createExtension({ player });
  try {
    const view = ext.openPanel();
    const denied = await view.panel.runtime.sendMessage({ type: INTERPRET_VIDEO, tabId: 7, cmd: 'control', arg: { action: 'play' } });
    assert.equal(denied.ok, false);
    assert.equal(player.commands.length, 0);
    const listed = await view.panel.runtime.sendMessage({ type: INTERPRET_CMD, op: 'list' });
    assert.deepEqual(listed, { ok: true, tasks: [] });
    assert.equal(ext.created, 0, 'listing never creates the offscreen document');

    await ext.doc.ensure();
    const reply = await ext.offscreen.runtime.sendNativeMessage('com.pagelens.host', { op: 'ping' });
    assert.equal(reply.pong, true, 'offscreen native messaging is proxied through the worker');
    assert.deepEqual(reply.echo, { op: 'ping' });
    view.close();
  } finally { ext.stop(); }
  console.log('PASS worker rejects page control from non-host contexts; native proxy works');
}

// Binary payloads never cross the runtime bus; the panel reloads archives from IndexedDB.
{
  const cleaned = toMessage({ type: 'dub_segment', segment: { id: 'a', blob, buf: new ArrayBuffer(4), bytes: new Uint8Array(2) }, fn() {} });
  assert.deepEqual(cleaned, { type: 'dub_segment', segment: { id: 'a' } });
  const loaded = [];
  const client = new RemoteInterpretController({
    runtime: { onMessage: { addListener() {}, removeListener() {} }, sendMessage: async () => ({ ok: true, tasks: [] }) },
    loadArchive: async id => { loaded.push(id); return { videoId: id, complete: true, compactAudioBlob: blob }; },
  });
  const seen = [];
  client.subscribe(event => seen.push(event));
  await client.receive({ event: { type: 'archive_saved', tabId: 7, archive: { videoId: 'v1', complete: true } }, tasks: [] });
  assert.deepEqual(loaded, ['v1']);
  assert.equal(seen[0].archive.compactAudioBlob, blob);

  // Slow archive_saved hydration must NOT be dropped when stopped/idle arrive in between,
  // and must NOT overwrite the newer idle tasks mirror; a newer archive_saved for the same videoId supersedes older ones.
  let releaseFirst, releaseSecond;
  let loadCount = 0;
  const raceClient = new RemoteInterpretController({
    runtime: { onMessage: { addListener() {}, removeListener() {} }, sendMessage: async () => ({ ok: true, tasks: [] }) },
    loadArchive: id => {
      const n = ++loadCount;
      return new Promise(resolve => {
        const finish = () => resolve({ videoId: id, rev: n, complete: true, compactAudioBlob: blob });
        if (n === 1) releaseFirst = finish;
        else if (n === 2) releaseSecond = finish;
        else finish();
      });
    },
  });
  const raceEvents = [];
  raceClient.subscribe((ev, st) => raceEvents.push({ type: ev.type, rev: ev.archive?.rev, status: st?.status, tabId: st?.tabId }));
  const runningTask = { tabId: 7, status: 'running', fsmState: 'running' };
  const pArchive1 = raceClient.receive({ event: { type: 'archive_saved', tabId: 7, archive: { videoId: 'v-race', complete: true } }, state: runningTask, tasks: [runningTask] });
  await raceClient.receive({ event: { type: 'stopped', tabId: 7, complete: true }, state: { tabId: 7, status: 'stopped' }, tasks: [] });
  await raceClient.receive({ event: { type: 'idle', tabId: 7 }, state: { tabId: 7, status: 'idle' }, tasks: [] });
  assert.equal(raceClient.isRunning(7), false, 'idle mirror applies synchronously before slow archive load finishes');
  releaseFirst();
  await pArchive1;
  assert.equal(raceClient.isRunning(7), false, 'slow archive hydration does not revert idle mirror');
  assert.deepEqual(raceEvents.map(e => e.type), ['stopped', 'idle', 'archive_saved'], 'archive_saved is still delivered after stopped/idle');
  assert.equal(raceEvents[2].rev, 1);
  assert.equal(raceEvents[2].status, 'idle', 'archive_saved receives current post-idle state');
  assert.equal(raceEvents[2].tabId, 7, 'post-idle archive_saved retains event tabId for cross-tab guards');
  const pStale = raceClient.receive({ event: { type: 'archive_saved', tabId: 7, archive: { videoId: 'v-dup', complete: true } }, tasks: [] });
  const pFresh = raceClient.receive({ event: { type: 'archive_saved', tabId: 7, archive: { videoId: 'v-dup', complete: true } }, tasks: [] });
  await pFresh;
  releaseSecond();
  await pStale;
  assert.deepEqual(raceEvents.filter(e => e.type === 'archive_saved').map(e => e.rev), [1, 3], 'older archive_saved for same videoId is superseded by newer one');
  console.log('PASS events are JSON-safe and archives are rehydrated in the panel');
}

{
  const seen = [];
  const gate = Promise.withResolvers();
  const ext = createExtension({ player: createPlayer(), preprocess: async (row, _options, _progress, signal) => {
    seen.push(row.id);
    if (row.title === 'First') await gate.promise;
    assert.equal(signal.aborted, false);
    return Date.now() + 60000;
  } });
  const view = ext.openPanel();
  const command = (op, data) => view.panel.runtime.sendMessage({ type: INTERPRET_CMD, op, ...data });
  try {
    await view.client.ready;
    const first = { title: 'First', url: 'https://example.org/first' };
    await command('queueAdd', { tab: first });
    await until(() => seen.length === 1);
    await view.client.start({ tab, settings });
    await command('queueAdd', { tab });
    await command('queueAdd', { tab: { title: 'Last', url: 'https://example.org/last' } });
    await until(() => view.events.some(e => e.event.type === 'line'), 5000);
    const { jobs } = await command('queueList');
    const live = jobs.find(row => row.live);
    assert(live);
    assert.equal(live.status, 'queued');
    gate.resolve();
    await until(() => seen.length === 2);
    assert.deepEqual(seen, [first.url, 'https://example.org/last'], 'live owns its video while other queued videos still finish');
    assert(view.client.isRunning(tab.id), 'later jobs run while the live tab is still playing');
    assert.deepEqual(await command('queueDelete', { id: live.id }), { ok: true });
    assert(!(await command('queueList')).jobs.some(row => row.id === live.id));
    assert.equal(view.client.isRunning(tab.id), false);
    await assertQueueDeleted(view.client, live.id);
    await until(() => memory.get('dub-queue:https://example.org/last')?.status === 'ready');
    assert.deepEqual(seen, [first.url, 'https://example.org/last'], 'deleted live job stays stopped as the other jobs finish');
  } finally { view.close(); ext.stop(); }
  console.log('PASS deleting a live queue entry stops its interpretation and removes the row');
}

{
  const player = createPlayer();
  player.state.currentTime = 16;
  player.state.playbackRate = 1.5;
  const savedTab = { ...tab, url: 'https://youtu.be/alreadyDubbed' };
  const id = videoIdentity(savedTab.url);
  const done = { id, status: 'ready', title: '已完成', added: 123 };
  const archive = await saveFullMediaArchive({
    videoId: id, url: 'https://www.youtube.com/watch?v=alreadyDubbed', complete: true, duration: 38,
    processingVersion: dubArchiveVersion(settings.asr),
    audioBlob: encodeMonoWav(new Float32Array(38 * 8000), 8000),
    lines: [{ id: 'cached', start: 10, end: 38, src: 'already translated', zh: '队列已有的译文' }],
  });
  await saveDubJob(done);
  let sources = 0, jobs = 0;
  const ext = createExtension({ player, audioSeconds: 38, openSource: async () => { sources++; throw Error('unexpected source request'); },
    preprocess: async () => { jobs++; throw Error('unexpected preprocessing'); } });
  const view = ext.openPanel();
  try {
    await view.client.ready;
    await view.client.start({ tab: savedTab, settings });
    await until(() => view.events.some(e => e.event.type === 'line' && e.state.zh === '队列已有的译文'));
    assert.equal(ext.audios.length, 1);
    assert.equal(ext.audios[0].playbackRate, 1.5);
    assert(ext.audios[0].currentTime >= 16, 'archived playback follows the current video position');
    const list = await view.client.command('queueList');
    const row = list.jobs.find(r => r.id === id);
    assert.equal(row.status, 'ready');
    assert.equal(row.live, true);
    assert.equal(row.expireAt, archive.expireAt);
    player.state.paused = true;
    player.state.currentTime = 3;
    player.state.seekRevision++;
    await until(() => ext.audios[0].paused && ext.audios[0].currentTime === 3);
    await view.client.stop(savedTab.id);
    assert.equal(player.state.silenced, false);
    assert.equal(sources, 0);
    assert.equal(jobs, 0);
    assert.equal((await view.client.command('queueList')).jobs.find(r => r.id === id).status, 'ready');
  } finally { view.close(); ext.stop(); }
  console.log('PASS ready timeline audio follows the video playhead without reopening the source or re-enqueuing generation');
}

// A closed-panel live session stops when its tab navigates to another video or reloads.
{
  for (const change of [{ url: 'https://video.test/watch?v=next' }, { status: 'loading' }]) {
    const player = createPlayer();
    const ext = createExtension({ player });
    try {
      const view = ext.openPanel();
      await view.client.ready;
      await view.client.start({ tab, settings });
      await until(() => view.events.some(e => e.event.type === 'line'), 5000);
      view.close();
      ext.updateTab(99, change);
      ext.updateTab(tab.id, { title: 'Renamed' });
      ext.updateTab(tab.id, { url: `${tab.url}#t=3` });
      await sleep(30);
      assert(ext.host.controller.isRunning(tab.id), 'unrelated tabs, title changes and same-video URLs keep running');
      ext.updateTab(tab.id, change);
      await until(() => ext.host.controller.tasks.size === 0, 500);
      assert.equal(player.state.ended, false, 'navigation stopped live session early before video ended');
      assert(ext.audios.filter(a => a.played).length < subtitles.length, 'stopped early rather than playing to natural end');
      assert(player.commands.some(c => c.cmd === 'restore' || c.cmd === 'unwatch'), 'navigation hands the page back');
      await until(() => !ext.offscreen, 2000);
    } finally { ext.stop(); }
  }
  console.log('PASS SPA navigation or reload stops a closed-panel live session');
}

// Remote broadcasts stay small: no dub segments, no line/cue arrays in archive_saved or stopped.
{
  const ext = createExtension({ player: createPlayer() });
  const spy = ext.bus.context('spy.html');
  const broadcasts = [];
  spy.listeners.add(msg => { if (msg?.type === INTERPRET_EVENT) broadcasts.push({ msg, bytes: JSON.stringify(msg).length }); return false; });
  try {
    await ext.doc.ensure();
    const lines = Array.from({ length: 1500 }, (_, i) => ({ id: `l${i}`, start: i, end: i + 1, src: `Source sentence ${i}`, zh: `译文 ${i}`, captionSources: [{ id: `c${i}`, text: 'x'.repeat(40) }] }));
    const cyclic = { lines };
    cyclic.self = cyclic;
    const ctrl = ext.host.controller;
    ctrl.notify({ type: 'dub_segment', segment: { id: 'seg', blob, lines }, tabId: tab.id }, tab.id);
    ctrl.notify({ type: 'archive_saved', tabId: tab.id, archive: { videoId: 'big', complete: false, expireAt: 123, lines, cues: lines, compactCues: lines } }, tab.id);
    ctrl.notify({ type: 'stopped', tabId: tab.id, result: { complete: true, lines, captions: { cues: lines }, streamPlayer: cyclic } }, tab.id);
    await until(() => broadcasts.length >= 2);
    await sleep(20);
    assert.deepEqual(broadcasts.map(b => b.msg.event.type), ['archive_saved', 'stopped'], 'dub_segment is not broadcast remotely');
    for (const { bytes, msg } of broadcasts) assert(bytes < 2048, `${msg.event.type} broadcast is ${bytes} bytes`);
    assert.deepEqual(broadcasts[0].msg.event, { type: 'archive_saved', tabId: tab.id, archive: { videoId: 'big', complete: false, expireAt: 123 } });
    assert.deepEqual(broadcasts[1].msg.event, { type: 'stopped', tabId: tab.id, complete: true });
  } finally { ext.stop(); }
  console.log('PASS archive_saved and stopped broadcasts are slim; dub_segment stays in-process');
}

// A live run that saves its complete archive marks its queue row ready, so no redundant preprocessing follows.
{
  let jobs = 0;
  const wav = encodeMonoWav(new Float32Array(8000), 8000);
  const ext = createExtension({ player: createPlayer(), preprocess: async () => { jobs++; return Date.now() + 60000; },
    engine: { synthesizeTts: async () => ({ blob: wav }) } });
  const view = ext.openPanel();
  const liveTab = { ...tab, url: 'https://video.test/watch?v=complete' };
  try {
    await view.client.ready;
    await view.client.start({ tab: liveTab, settings });
    await until(() => view.events.some(e => e.event.type === 'idle'), 10000);
    const saved = view.events.find(e => e.event.type === 'archive_saved')?.event;
    assert.equal(saved?.archive?.complete, true, 'live run saved its complete archive');
    assert(!saved.archive.lines, 'archive arrives slim');
    await sleep(50);
    const row = (await view.client.command('queueList')).jobs.find(r => r.id === videoIdentity(liveTab.url));
    assert.equal(row?.status, 'ready');
    assert.equal(row.expireAt, saved.archive.expireAt);
    assert.equal(jobs, 0, 'completed live archive is not preprocessed again');
  } finally { view.close(); ext.stop(); }
  console.log('PASS completed live archive marks its queue row ready without re-preprocessing');
}

const noTts = { ...settings, tts: { preset: 'off', baseUrl: '' } };
const archivedLine = { id: 'archived', start: 1, end: 38, src: 'Previously translated', zh: '已缓存的译文' };

function saveQueueTestArchive(job, timelineMode = 'subtitle-only') {
  return saveFullMediaArchive({
    videoId: job.id, url: job.url, title: job.title, duration: 38, lines: [archivedLine],
    complete: true, timelineMode,
    audioBlob: timelineMode === 'direct' ? encodeMonoWav(new Float32Array(38 * 8000), 8000) : null,
  });
}

async function assertQueueDeleted(client, id) {
  assert(!(await client.command('queueList')).jobs.some(row => row.id === id), `deleted row ${id} is absent from queueList`);
  for (const key of [`dub-queue:${id}`, ...archiveKeys(id)]) {
    assert(!memory.has(key), `deleted key ${key} is absent from IndexedDB`);
  }
}

// A paused player must not limit subtitle-only generation to its playback buffer.
{
  const duration = 180;
  const captions = Array.from({ length: 30 }, (_, i) => ({ id: `caption-${i}`, start: i * 6, end: i * 6 + 5, src: `Sentence ${i}.` }));
  const player = createPlayer();
  Object.assign(player.state, { duration, paused: true, userPaused: true });
  const liveTab = { ...tab, url: 'https://video.test/watch?v=paused-subtitles' };
  const audioTab = { ...tab, url: 'https://video.test/watch?v=cached-audio-with-tts-off' };
  const id = videoIdentity(liveTab.url);
  const audioId = videoIdentity(audioTab.url);
  await saveQueueTestArchive({ ...audioTab, id: audioId }, 'direct');
  const calls = { openSource: 0, preprocess: 0, chat: 0, tts: 0 };
  const open = Promise.withResolvers();
  const ext = createExtension({ player,
    openSource: async () => { calls.openSource++; await open.promise; return source(captions, duration); },
    preprocess: async () => { calls.preprocess++; throw Error('completed live archive should not need preprocessing'); },
    engine: {
      chat: async (...args) => { calls.chat++; return chat(...args); },
      synthesizeTts: async () => { calls.tts++; throw Error('TTS is off'); },
    },
  });
  const view = ext.openPanel();
  try {
    await view.client.ready;
    await view.client.start({ tab: liveTab, settings: noTts });
    await until(() => memory.get(`dub-queue:${id}`)?.status === 'queued');
    const live = (await view.client.command('queueList')).jobs.find(row => row.id === id);
    assert.equal(live?.live, true, 'starting with TTS off claims a live queue entry');
    open.resolve();
    await until(() => memory.get(`dub-queue:${id}`)?.status === 'ready', 10000);
    const saved = await loadFullMediaArchive(id);
    assert.equal(saved.complete, true);
    assert.equal(saved.timelineMode, 'subtitle-only');
    assert.equal(saved.audioBlob, null);
    assert.equal(saved.compactAudioBlob, null);
    assert.equal(saved.lines.at(-1).end, captions.at(-1).end, 'paused generation reaches the final caption');
    assert.equal(saved.duration, duration);
    assert.equal(player.state.currentTime, 0);
    assert.equal(player.state.paused, true);
    assert.equal(player.state.userPaused, true);
    assert.equal(view.client.isRunning(liveTab.id), true, 'archive is ready before playback finishes');
    const ready = (await view.client.command('queueList')).jobs.find(row => row.id === id);
    assert.equal(ready?.status, 'ready');
    assert.equal(ready?.timelineMode, 'subtitle-only');
    assert.equal(calls.openSource, 1);
    assert(calls.chat > 0);
    assert.equal(calls.preprocess, 0);
    assert.equal(calls.tts, 0);

    await view.client.stop(liveTab.id);
    await until(() => !ext.offscreen);
    const callsBeforeReplay = { ...calls };
    for (const replay of [
      { tab: liveTab, duration, line: saved.lines[0] },
      { tab: audioTab, duration: 38, line: archivedLine },
    ]) {
      Object.assign(player.state, { duration: replay.duration, currentTime: replay.line.start, userPaused: false });
      const eventsBeforeReplay = view.events.length;
      const commandsBeforeReplay = player.commands.length;
      await view.client.start({ tab: replay.tab, settings: noTts });
      await until(() => view.events.slice(eventsBeforeReplay).some(({ event, state }) => event.type === 'line' && state.zh === replay.line.zh));
      assert.equal(player.state.silenced, false);
      assert(!player.commands.slice(commandsBeforeReplay).some(cmd => cmd.cmd === 'silence'));
      assert.equal(ext.audios.length, 0, 'TTS-off playback displays the cached captions without starting an audio track');
      await view.client.stop(replay.tab.id);
      await until(() => !ext.offscreen);
    }
    assert.deepEqual(calls, callsBeforeReplay, 'both kinds of archive replay need no source, model, TTS or preprocessing calls');
  } finally { open.resolve(); view.close(); ext.stop(); }
  console.log('PASS TTS-off starts queue a full translation while paused and replay cached subtitles with original audio');
}

// Explicit alignment replays a subtitle archive even when TTS is configured.
{
  const replayTab = { ...tab, url: 'https://video.test/watch?v=align-subtitles' };
  const id = videoIdentity(replayTab.url);
  await saveQueueTestArchive({ ...replayTab, id });
  const player = createPlayer();
  player.state.currentTime = archivedLine.start;
  const calls = { openSource: 0, chat: 0, preprocess: 0 };
  const ext = createExtension({ player,
    openSource: async () => { calls.openSource++; throw Error('cached playback requested a source'); },
    preprocess: async () => { calls.preprocess++; throw Error('cached playback started preprocessing'); },
    engine: { chat: async () => { calls.chat++; throw Error('cached playback requested translation'); } },
  });
  ext.chromeApi.tabs.get = async () => replayTab;
  const view = ext.openPanel();
  try {
    await view.client.ready;
    await view.client.start({ tab: replayTab, settings, subtitleOnly: true });
    await until(() => view.events.some(({ event, state }) => event.type === 'line' && state.zh === archivedLine.zh));
    assert.equal(view.events.find(({ event }) => event.type === 'started')?.state.originalAudioOn, true);
    assert.equal(view.client.getState(replayTab.id).originalAudioOn, true);
    assert.equal(player.state.silenced, false);
    assert(!player.commands.some(({ cmd }) => cmd === 'silence' || cmd === 'media'), 'alignment skips muting and media capture');
    assert.equal(ext.audios.length, 0);
    await view.client.stop(replayTab.id);
    await until(() => !ext.offscreen);
    const missingTab = { ...tab, url: 'https://video.test/watch?v=missing-aligned-subtitles' };
    ext.chromeApi.tabs.get = async () => missingTab;
    const commandsBeforeMissing = player.commands.length;
    await assert.rejects(view.client.start({ tab: missingTab, settings, subtitleOnly: true }), /缓存已清除或过期，请重新加入队列/);
    await until(() => !ext.offscreen);
    assert.equal(player.commands.length, commandsBeforeMissing, 'a missing archive fails before touching the player');
    assert(!memory.has(`dub-queue:${videoIdentity(missingTab.url)}`));
    assert.deepEqual(calls, { openSource: 0, chat: 0, preprocess: 0 });
    assert(!memory.has(`dub-queue:${id}`), 'alignment does not create a queue job');
  } finally { view.close(); ext.stop(); }
  console.log('PASS explicit subtitle alignment with TTS configured replays cached lines with original audio');
}

// SPA navigation reaches the SW while the previous subtitle playback still owns a pending restore.
{
  const oldTab = { ...tab, url: 'https://video.test/watch?v=spa-cached-subtitles' };
  const nextTab = { ...tab, url: 'https://video.test/watch?v=spa-live-tts' };
  await saveQueueTestArchive({ ...oldTab, id: videoIdentity(oldTab.url) });
  const player = createPlayer();
  player.state.currentTime = archivedLine.start;
  const restore = holdVideoCommand(player, 'restore');
  const sources = [];
  const ext = createExtension({ player, openSource: async ({ url }) => {
    sources.push(url);
    return source(subtitles, 38);
  } });
  let activeTab = oldTab;
  ext.chromeApi.tabs.get = async () => activeTab;
  const view = ext.openPanel();
  try {
    await view.client.ready;
    await view.client.start({ tab: oldTab, settings, subtitleOnly: true });
    await until(() => view.events.some(({ event, state }) => event.type === 'line' && state.zh === archivedLine.zh));
    const oldWatchId = player.watchId;
    assert(oldWatchId, 'subtitle playback owns the initial player listeners');
    assert.equal(await view.client.toggleOriginalAudio(oldTab.id), false);
    assert.equal(player.state.silenced, true);

    activeTab = nextTab;
    player.state.currentTime = 0;
    ext.updateTab(oldTab.id, { url: nextTab.url });
    await until(() => restore.entered);
    const commandCount = player.commands.length;
    const document = ext.offscreen;
    await view.client.start({ tab: nextTab, settings });
    assert(view.events.some(({ event, state }) => event.type === 'preparing' && state.url === nextTab.url));
    assert(!player.commands.slice(commandCount).some(({ cmd }) => cmd === 'pick' || cmd === 'watch'), 'replacement waits for old cleanup');
    assert.equal(player.watchId, oldWatchId);
    assert.equal(player.state.silenced, true);

    restore.release();
    await until(() => ext.audios.some(audio => audio.played), 5000);
    assert.deepEqual(sources, [nextTab.url], 'source generation starts only for the new video');
    assert.equal(ext.offscreen, document);
    assert.equal(view.client.getState(nextTab.id).originalAudioOn, false);
    assert.equal(player.state.silenced, true);
    const nextWatchId = player.watchId;
    assert(nextWatchId && nextWatchId !== oldWatchId, 'the new player listeners remain active');
    const nextWatch = player.commands.findIndex(({ cmd, watchId }) => cmd === 'watch' && watchId === nextWatchId);
    const restored = player.commands.findIndex(({ cmd }) => cmd === 'restore');
    assert(restored >= 0 && restored < nextWatch, 'the delayed restore completes before the new watch');
    const nextCommands = player.commands.slice(nextWatch + 1);
    assert(nextCommands.some(({ cmd }) => cmd === 'silence'), 'the new task mutes after inheriting the player');
    assert(!nextCommands.some(({ cmd }) => cmd === 'restore' || cmd === 'unwatch'));
    assert(!player.commands.some(({ cmd, watchId }) => cmd === 'unwatch' && watchId === oldWatchId));
    await view.client.stop(nextTab.id);
    assert.equal(player.watchId, null, 'stopping the new task releases its own listeners');
    assert.equal(player.state.silenced, false);
    await until(() => !ext.offscreen);
  } finally { restore.release(); view.close(); ext.stop(); }
  console.log('PASS same-tab SPA replacement keeps new TTS mute and player listeners despite delayed subtitle cleanup');
}

// A stop or tab close during the startup probe hands durable work to preprocessing.
{
  const getSettings = chrome.storage.local.get;
  const wav = encodeMonoWav(new Float32Array(8000), 8000);
  for (const { ttsOn, endLive } of [
    { ttsOn: true, endLive: 'stop' }, { ttsOn: true, endLive: 'tab-close' },
    { ttsOn: false, endLive: 'stop' }, { ttsOn: false, endLive: 'tab-close' },
  ]) {
    const config = ttsOn ? settings : noTts;
    const liveTab = { ...tab, url: `https://video.test/watch?v=startup-${endLive}-${ttsOn}` };
    const id = videoIdentity(liveTab.url);
    const player = createPlayer();
    const opening = holdVideoCommand(player, 'pick');
    const processing = Promise.withResolvers();
    const started = [];
    let sources = 0;
    chrome.storage.local.get = async () => ({ settings: config });
    const ext = createExtension({ player,
      openSource: async () => { sources++; throw Error('stopped live startup opened the source'); },
      preprocess: async (row, options, progress, signal) => {
        started.push(row.id);
        await processing.promise;
        return preprocessAudio(row, options, progress, signal, {
          openSource: async () => source(subtitles, 38, {
            analyze: async () => ({ duration: 38, spans: [{ start: 0, end: 38, kind: 'speech', speaker: 'SPEAKER_00' }] }),
          }), chat,
          voiceRef: async () => wav, getTtsRef: async () => null,
          synthesizeTts: async () => ({ blob: wav }), audioDuration: async () => 1,
          diarizationWaitMs: 0,
        });
      },
    });
    ext.chromeApi.tabs.get = async () => liveTab;
    const view = ext.openPanel();
    try {
      await view.client.ready;
      await view.client.start({ tab: liveTab, settings: config });
      await until(() => opening.entered);
      const document = ext.offscreen;
      assert.equal(memory.get(`dub-queue:${id}`)?.status, 'queued', 'start persisted its own queue row before pick completed');
      assert.deepEqual(started, [], 'preprocessing waits for the live owner');
      const busyBeforeStop = ext.busyChecks.length;
      const stopped = endLive === 'stop' ? view.client.stop(liveTab.id) : ext.removeTab(liveTab.id);
      await until(() => view.events.some(({ event }) => event.type === 'stopped'));
      assert.equal(ext.offscreen, document);
      assert.deepEqual(started, [], 'handoff waits for the live startup to settle');

      opening.release();
      await stopped;
      await until(() => started.length > 0 && ext.busyChecks.length > busyBeforeStop);
      assert.deepEqual(started, [id]);
      assert(ext.busyChecks.slice(busyBeforeStop).every(Boolean), 'automatic idle release sees the queue busy across handoff');
      assert.equal(ext.offscreen, document, 'the original document carries the job into preprocessing');
      assert.equal(await ext.doc.release(), false, 'offscreen stays alive throughout preprocessing');
      assert.equal(sources, 0);

      processing.resolve();
      await until(() => !ext.offscreen, 10000);
      const saved = await loadFullMediaArchive(id);
      assert.equal(memory.get(`dub-queue:${id}`)?.status, 'ready');
      assert.equal(saved?.complete, true);
      assert.equal(saved.duration, 38);
      assert.equal(saved.lines.at(-1).end, subtitles.at(-1).end, 'the background archive covers the final line');
      if (ttsOn) {
        const timeline = await loadTimelineArchive(liveTab.url, { requireAudio: true });
        assert(timeline?.audioBlob?.size > 100, 'TTS produces playable aligned audio');
      } else {
        assert.equal(saved.timelineMode, 'subtitle-only');
        assert.equal(saved.audioBlob, null);
        assert.equal(saved.compactAudioBlob, null);
      }
      assert.deepEqual(started, [id], 'handoff preprocesses the job exactly once');
      assert.equal(ext.created, 1, 'offscreen closes only after saving the final archive');
    } finally {
      opening.release(); processing.resolve(); view.close(); ext.stop();
      chrome.storage.local.get = getSettings;
    }
  }
  console.log('PASS startup stop and tab close hand off durable audio and subtitle jobs before offscreen release');
}

// A stop sent even earlier, during the initial IndexedDB write, must skip pick and retain the job.
{
  const liveTab = { ...tab, url: 'https://video.test/watch?v=stop-during-startup-write' };
  const id = videoIdentity(liveTab.url);
  const write = holdQueueWrite(id);
  const player = createPlayer();
  const started = [];
  const ext = createExtension({ player, preprocess: async row => {
    started.push(row.id);
    return (await saveQueueTestArchive(row, 'direct')).expireAt;
  } });
  ext.chromeApi.tabs.get = async () => liveTab;
  const view = ext.openPanel();
  try {
    await view.client.ready;
    const starting = view.client.start({ tab: liveTab, settings, onCaptionsReady: () => {} });
    await until(() => write.started);
    await view.client.stop(liveTab.id);
    assert(ext.offscreen, 'offscreen remains alive while the startup write is pending');
    assert.deepEqual(started, []);
    write.release();
    await starting;
    assert.equal(view.client.captionHandlers.has(liveTab.id), false, 'the cancelled start releases its captions callback');
    await until(() => !ext.offscreen);
    assert.deepEqual(started, [id]);
    assert.equal(memory.get(`dub-queue:${id}`)?.status, 'ready');
    assert(!player.commands.some(({ cmd }) => cmd === 'pick' || cmd === 'control'), 'the cancelled startup never probes or pauses the player');
  } finally { write.release(); view.close(); ext.stop(); }
  console.log('PASS stopping before the initial queue write commits skips player probing and finishes the queued job');
}

// Exercise the router's automatic idle release while a queue write is still pending.
{
  for (const endLive of ['stop', 'tab-close']) {
    const liveTab = { ...tab, url: `https://video.test/watch?v=handoff-${endLive}` };
    const id = videoIdentity(liveTab.url);
    const following = { url: `https://video.test/watch?v=after-handoff-${endLive}`, title: 'Following job' };
    following.id = videoIdentity(following.url);
    const started = [];
    const processGate = Promise.withResolvers();
    const wav = encodeMonoWav(new Float32Array(8000), 8000);
    const ext = createExtension({ player: createPlayer(), preprocess: async (row, options, progress, signal) => {
      started.push(row.id);
      if (row.id !== id) return (await saveQueueTestArchive(row)).expireAt;
      await processGate.promise;
      return preprocessAudio(row, options, progress, signal, {
        openSource: async () => source(subtitles, 38), chat,
        voiceRef: async () => wav, getTtsRef: async () => null,
        synthesizeTts: async () => ({ blob: wav }), audioDuration: async () => 1,
        diarizationWaitMs: 0,
      });
    } });
    const view = ext.openPanel();
    const write = holdQueueWrite(following.id);
    try {
      await view.client.ready;
      await view.client.start({ tab: liveTab, settings });
      await until(() => view.events.some(({ event }) => event.type === 'line'), 5000);
      assert(!await loadFullMediaArchive(id), 'live has not saved an archive yet');
      const document = ext.offscreen;
      // Stage an unrelated write without holding the SW document lock, as with a host-side progress write.
      const queued = ext.host.handle({ op: 'queueAdd', job: following });
      await until(() => write.started);
      const busyBeforeStop = ext.busyChecks.length;
      if (endLive === 'stop') await view.client.stop(liveTab.id);
      else ext.removeTab(liveTab.id);
      await until(() => view.events.some(({ event }) => event.type === 'idle') && ext.busyChecks.length > busyBeforeStop);
      assert(ext.busyChecks.slice(busyBeforeStop).every(Boolean), 'the SW idle release sees the host busy while the write is held');
      assert.equal(ext.offscreen, document);
      assert.deepEqual(started, [], 'the handoff waits for the pending write before preprocessing');
      write.release();
      await queued;
      await until(() => started.length > 0);
      assert.deepEqual(started, [id]);
      assert.equal(await ext.doc.release(), false, 'preprocessing keeps the same document open');
      assert.equal(ext.offscreen, document);
      processGate.resolve();
      await until(() => !ext.offscreen, 10000);
      assert.deepEqual(started, [id, following.id]);
      assert.equal(ext.created, 1, 'the original document runs both jobs before release');
      const saved = await loadFullMediaArchive(id);
      assert(saved?.complete && saved.compactAudioBlob?.size > 100);
      assert.equal(memory.get(`dub-queue:${id}`)?.status, 'ready');
    } finally { processGate.resolve(); write.release(); view.close(); ext.stop(); }
  }
  console.log('PASS SW idle release preserves the offscreen document across pending writes and live-to-queue handoff');
}

// Deleting while live startup waits for the player must prevent a late enqueue.
{
  for (const addAgain of [false, true]) {
    const lateTab = { ...tab, url: `https://video.test/watch?v=delete-during-startup-${addAgain}` };
    const id = videoIdentity(lateTab.url);
    const player = createPlayer();
    const opening = holdVideoCommand(player, 'pick');
    let sources = 0, jobs = 0;
    const ext = createExtension({ player,
      openSource: async () => { sources++; throw Error('deleted live start reopened the source'); },
      preprocess: async () => { jobs++; throw Error('deleted job restarted'); },
    });
    const view = ext.openPanel();
    let pausedWrite;
    try {
      await view.client.ready;
      await view.client.start({ tab: lateTab, settings });
      await until(() => opening.entered);
      if (addAgain) await view.client.command('queueAdd', { tab: lateTab });
      assert.equal(memory.get(`dub-queue:${id}`)?.status, 'queued');
      pausedWrite = holdQueueWrite(id);
      const deleting = view.client.command('queueDelete', { id });
      await until(() => pausedWrite.started);
      opening.release();
      await until(() => view.events.some(({ event }) => event.type === 'idle'), 1000);
      assert.equal(view.client.isRunning(lateTab.id), false, 'live startup exits while deletion still waits for its pause write');
      assert.equal(sources, 0);
      assert(!player.commands.some(({ cmd }) => cmd === 'watch'), 'deletion prevents the engine from taking over playback');
      pausedWrite.release();
      await deleting;
      await assertQueueDeleted(view.client, id);
      await until(() => !ext.offscreen);
      assert.equal(jobs, 0);
    } finally { pausedWrite?.release(); opening.release(); view.close(); ext.stop(); }
  }
  console.log('PASS deleting during live startup prevents late enqueue and preprocessing');
}

// Deleting queued, running and completed rows leaves siblings able to finish.
{
  const makeJob = name => {
    const url = `https://video.test/watch?v=delete-${name}`;
    return { url, id: videoIdentity(url), title: name };
  };
  const running = makeJob('running');
  const waiting = makeJob('waiting');
  const following = makeJob('following');
  const completedAudio = makeJob('completed-audio');
  const completedSubtitle = makeJob('completed-subtitle');
  const started = [];
  let aborted = false;
  const cleanup = Promise.withResolvers();
  const ext = createExtension({ player: createPlayer(), preprocess: async (row, _options, _progress, signal) => {
    started.push(row.id);
    if (row.id === running.id) {
      await new Promise(resolve => signal.addEventListener('abort', resolve, { once: true }));
      aborted = true;
      await cleanup.promise;
      // Simulate an archive write already underway when cancellation arrives.
      await saveQueueTestArchive(row);
      signal.throwIfAborted();
    }
    return (await saveQueueTestArchive(row)).expireAt;
  } });
  const view = ext.openPanel();
  try {
    for (const [row, mode] of [[completedAudio, 'direct'], [completedSubtitle, 'subtitle-only']]) {
      const archive = await saveQueueTestArchive(row, mode);
      await saveDubJob({ ...row, status: 'ready', expireAt: archive.expireAt });
    }
    await view.client.ready;
    await view.client.command('queueAdd', { tab: running });
    await until(() => started.includes(running.id));
    await view.client.command('queueAdd', { tab: waiting });
    await view.client.command('queueAdd', { tab: following });
    const { jobs } = await view.client.command('queueList');
    assert.equal(jobs.find(row => row.id === running.id)?.status, 'running');
    assert.equal(jobs.find(row => row.id === waiting.id)?.status, 'queued');
    assert.equal(jobs.find(row => row.id === completedAudio.id)?.timelineMode, 'direct');
    assert.equal(jobs.find(row => row.id === completedSubtitle.id)?.timelineMode, 'subtitle-only');
    for (const row of [waiting, completedAudio, completedSubtitle]) {
      assert(memory.has(`dub-queue:${row.id}`));
      if (row !== waiting) assert(archiveKeys(row.id).every(key => memory.has(key)));
      await view.client.command('queueDelete', { id: row.id });
      await assertQueueDeleted(view.client, row.id);
    }
    const deleting = view.client.command('queueDelete', { id: running.id });
    await until(() => aborted);
    assert.deepEqual(started, [running.id], 'sibling processing waits for the cancelled run to settle');
    cleanup.resolve();
    await deleting;
    await until(() => memory.get(`dub-queue:${following.id}`)?.status === 'ready');
    await until(() => !ext.offscreen);
    for (const row of [waiting, running, completedAudio, completedSubtitle]) await assertQueueDeleted(view.client, row.id);
    assert.deepEqual(started, [running.id, following.id], 'deleted jobs do not restart and the remaining job completes');
    assert.equal((await view.client.command('queueList')).jobs.find(row => row.id === following.id)?.status, 'ready');
  } finally { cleanup.resolve(); view.close(); ext.stop(); }
  console.log('PASS deleting queued, running and completed jobs removes IDB rows and archives while sibling work finishes');
}

// Event-log batches reuse one idle-closing native port; failures fall back to one-shot messages.
{
  const AUDIO = BASE + AUDIO_PAGE;
  function fakeChrome({ broken = false, fatalError = null } = {}) {
    const stats = { connects: 0, posts: [], oneShot: [], disconnects: 0 };
    let replies = 0;
    const chromeApi = {
      runtime: {
        getURL: p => BASE + p,
        lastError: undefined,
        sendNativeMessage: async (_name, message) => { stats.oneShot.push(message.op); return { ok: true, oneShot: true }; },
        connectNative: () => {
          stats.connects++;
          const msgFns = new Set(), dcFns = new Set();
          const port = {
            onMessage: { addListener: fn => msgFns.add(fn) },
            onDisconnect: { addListener: fn => dcFns.add(fn) },
            postMessage: message => {
              stats.posts.push(message);
              if (broken || fatalError) { setTimeout(() => { chromeApi.runtime.lastError = { message: fatalError || 'Native port disconnected unexpectedly' }; for (const fn of dcFns) fn(port); chromeApi.runtime.lastError = undefined; }, 1); return; }
              // Replies arrive asynchronously and in order, with no request id.
              setTimeout(() => { const n = ++replies; for (const fn of msgFns) fn({ ok: true, n, batch: message.batch }); }, 5);
            },
            disconnect: () => { stats.disconnects++; },
          };
          return port;
        },
      },
    };
    return { chromeApi, stats };
  }
  const append = (router, batch) => router.handle({ type: INTERPRET_NATIVE, message: { op: 'events.append', batch } }, { url: AUDIO });

  const { chromeApi, stats } = fakeChrome();
  const router = createInterpretRouter({ chromeApi, doc: {}, video: async () => ({}), nativePortOptions: { idleMs: 40 } });
  const replies = await Promise.all([append(router, 1), append(router, 2), append(router, 3)]);
  assert.deepEqual(replies.map(r => r.result.batch), [1, 2, 3], 'each batch gets its own reply');
  assert.equal(stats.connects, 1, 'one native process serves every batch');
  assert.deepEqual(stats.oneShot, []);
  const ping = await router.handle({ type: INTERPRET_NATIVE, message: { op: 'ping' } }, { url: AUDIO });
  assert.equal(ping.result.oneShot, true, 'other native calls keep the one-shot path');
  await sleep(80);
  assert.equal(stats.disconnects, 1, 'idle port closes');
  await append(router, 4);
  assert.equal(stats.connects, 2, 'next batch reopens the port');

  const broken = fakeChrome({ broken: true });
  const fallback = createInterpretRouter({ chromeApi: broken.chromeApi, doc: {}, video: async () => ({}) });
  const res = await append(fallback, 5);
  assert.equal(res.result.oneShot, true, 'disconnected port falls back to sendNativeMessage');
  assert.deepEqual(broken.stats.oneShot, ['events.append']);

  const fatal = fakeChrome({ fatalError: 'Specified native messaging host not found' });
  const fatalRouter = createInterpretRouter({ chromeApi: fatal.chromeApi, doc: {}, video: async () => ({}) });
  const fatalRes = await append(fatalRouter, 6);
  assert.deepEqual(fatalRes, { ok: true, result: { ok: false, error: 'Specified native messaging host not found' } });
  assert.deepEqual(fatal.stats.oneShot, [], 'fatal host configuration errors must not relaunch the native host');

  const slow = createNativeEventPort({ runtime: { connectNative: () => ({ onMessage: { addListener() {} }, onDisconnect: { addListener() {} }, postMessage() {}, disconnect() {} }) } }, { timeoutMs: 10 });
  await assert.rejects(slow.send({ op: 'events.append' }), /timed out/);
  assert.equal(slow.connected, false, 'timed-out port is dropped so late replies cannot be mismatched');
  console.log('PASS event-log batches reuse an idle-closing native port with one-shot fallback');
}

// Production shared route (global chrome, no injected event port): fatal host errors
// must not one-shot, and saving an unrelated theme must not drop the idle RPC port.
{
  const AUDIO = BASE + AUDIO_PAGE;
  const previousChrome = globalThis.chrome;
  const flush = async () => {
    await new Promise((resolve) => setImmediate(resolve));
    await new Promise((resolve) => setImmediate(resolve));
  };
  function installChrome({ fatal = false } = {}) {
    const stats = { connects: 0, posts: [], oneShot: [], disconnects: 0 };
    const stored = {};
    const listeners = new Set();
    const runtime = {
      id: 'ext',
      getURL: (p) => BASE + p,
      lastError: undefined,
      sendNativeMessage: async (_name, message) => { stats.oneShot.push(message?.op); return { ok: true, oneShot: true }; },
      connectNative: () => {
        stats.connects += 1;
        const msgFns = new Set();
        const dcFns = new Set();
        return {
          onMessage: { addListener: (fn) => msgFns.add(fn), removeListener: (fn) => msgFns.delete(fn) },
          onDisconnect: { addListener: (fn) => dcFns.add(fn), removeListener: (fn) => dcFns.delete(fn) },
          postMessage: (message) => {
            stats.posts.push(message);
            setTimeout(() => {
              if (fatal) {
                runtime.lastError = { message: 'Specified native messaging host not found' };
                for (const fn of dcFns) fn();
                runtime.lastError = undefined;
                return;
              }
              if (message?.type === 'rpc.call') {
                for (const fn of msgFns) fn({ type: 'rpc.result', callId: message.callId, ok: true, result: { ok: true, op: message.payload?.op } });
              }
            }, 0);
          },
          disconnect: () => { stats.disconnects += 1; },
        };
      },
    };
    globalThis.chrome = {
      runtime,
      alarms: {
        // Match the unpacked inbox period so enabling it does not schedule a poll.
        get: async () => ({ periodInMinutes: 0.1 }),
        clear: async () => {},
        create: async () => {},
        onAlarm: { addListener() {} },
      },
      permissions: {
        contains: async () => true,
        request: async () => true,
        onRemoved: { addListener() {}, removeListener() {} },
      },
      storage: {
        local: {
          async get(key) {
            if (typeof key === 'string') return { [key]: stored[key] };
            return { ...stored };
          },
          async set(obj) {
            const changes = {};
            for (const [key, value] of Object.entries(obj)) {
              changes[key] = { oldValue: stored[key], newValue: value };
              stored[key] = value;
            }
            for (const fn of listeners) fn(changes, 'local');
          },
        },
        onChanged: { addListener: (fn) => listeners.add(fn), removeListener: (fn) => listeners.delete(fn) },
      },
    };
    return stats;
  }
  const offscreen = { url: AUDIO };
  try {
    const fatalStats = installChrome({ fatal: true });
    const fatalRouter = createInterpretRouter();
    const fatalRes = await fatalRouter.handle({ type: INTERPRET_NATIVE, message: { op: 'events.append', batch: 6 } }, offscreen);
    assert.equal(fatalRes.ok, true);
    assert.equal(fatalRes.result?.ok, false);
    assert.match(fatalRes.result.error, /未安装 Native Host/);
    assert.equal(fatalStats.connects, 1, 'fatal configuration does not open a second host');
    assert.equal(fatalStats.posts.length, 1, 'fatal configuration does not replay the append');
    assert.equal(fatalStats.posts[0].type, 'rpc.call', 'production route uses the shared RPC envelope');
    assert.equal(fatalStats.posts[0].payload.op, 'events.append');
    assert.deepEqual(fatalStats.oneShot, [], 'fatal host errors must not relaunch via sendNativeMessage');

    closeNativeTransport('test_cleanup');
    const stats = installChrome();
    const { wireAgentInboxAlarm } = await import('../lib/agent/inbox.js');
    wireAgentInboxAlarm();
    const router = createInterpretRouter();
    const ping = await router.handle({ type: INTERPRET_NATIVE, message: { op: 'ping' } }, offscreen);
    const logged = await router.handle({ type: INTERPRET_NATIVE, message: { op: 'events.append', batch: 1 } }, offscreen);
    assert.equal(ping.result?.ok, true);
    assert.equal(logged.result?.op, 'events.append');
    assert.equal(stats.connects, 1, 'ping and interpret logs share one connection');
    assert.ok(stats.posts.every((message) => message.type === 'rpc.call'));
    const current = await loadSettings();
    await saveSettings({ ...current, uiTheme: 'cyber' });
    await flush();
    assert.equal(stats.disconnects, 0, 'saving the theme leaves the idle shared port open');
    assert.equal(stats.connects, 1);
    await router.handle({ type: INTERPRET_NATIVE, message: { op: 'events.append', batch: 2 } }, offscreen);
    assert.equal(stats.connects, 1, 'the next log batch reuses the same host');
    await saveSettings({ ...(await loadSettings()), agentInboxEnabled: true, agentInboxVersion: 1 });
    await flush();
    assert.equal(stats.disconnects, 0, 'turning the inbox on does not drop the shared port');
    await saveSettings({ ...(await loadSettings()), agentInboxEnabled: false, agentInboxVersion: 1 });
    await flush();
    assert.equal(stats.disconnects, 1, 'turning the inbox off still releases the idle port');
    await router.handle({ type: INTERPRET_NATIVE, message: { op: 'events.append', batch: 3 } }, offscreen);
    assert.equal(stats.connects, 2, 'a later log opens a new host only after the inbox release');
    assert.deepEqual(stats.oneShot, []);
  } finally {
    closeNativeTransport('test_cleanup');
    globalThis.chrome = previousChrome;
  }
  console.log('PASS production shared route keeps fatal errors and unrelated settings off the host relaunch path');
}

// Production forwards must not cap a 25s exec at 15s, and must keep the offscreen
// 20s media-helper budget for a helper that becomes ready between 15s and 20s.
{
  const offscreen = { url: BASE + AUDIO_PAGE };
  const previousChrome = globalThis.chrome;
  const previousSetTimeout = globalThis.setTimeout;
  const previousClearTimeout = globalThis.clearTimeout;
  const queue = [];
  let seq = 1;
  globalThis.setTimeout = (fn, ms = 0) => {
    const id = seq++;
    queue.push({ id, fn, ms: Number(ms) || 0 });
    return id;
  };
  globalThis.clearTimeout = (id) => {
    const index = queue.findIndex((timer) => timer.id === id);
    if (index >= 0) queue.splice(index, 1);
  };
  const fireUpTo = (limit) => {
    for (let guard = 0; guard < 20; guard += 1) {
      const due = queue.filter((timer) => timer.ms <= limit);
      if (!due.length) return;
      for (const timer of due) {
        const index = queue.indexOf(timer);
        if (index < 0) continue;
        queue.splice(index, 1);
        timer.fn();
      }
    }
  };
  const flush = async () => {
    await new Promise((resolve) => setImmediate(resolve));
    await new Promise((resolve) => setImmediate(resolve));
  };
  try {
    closeNativeTransport('test_cleanup');
    globalThis.chrome = {
      runtime: {
        id: 'ext',
        getURL: (p) => BASE + p,
        lastError: undefined,
        sendNativeMessage: () => new Promise((resolve) => {
          queue.push({ id: seq++, ms: 16000, fn: () => resolve({ ok: true, code: 0 }) });
        }),
        connectNative: () => {
          const listeners = new Set();
          return {
            onMessage: { addListener: (fn) => listeners.add(fn), removeListener: (fn) => listeners.delete(fn) },
            onDisconnect: { addListener() {}, removeListener() {} },
            postMessage(message) {
              queue.push({
                id: seq++,
                ms: 16000,
                fn: () => {
                  for (const fn of listeners) fn({ type: 'rpc.result', callId: message.callId, ok: true, result: { ok: true, op: message.payload?.op } });
                },
              });
            },
            disconnect() {},
          };
        },
      },
      permissions: {
        contains: async () => true,
        request: async () => true,
        onRemoved: { addListener() {}, removeListener() {} },
      },
    };
    const router = createInterpretRouter();
    const execPromise = router.handle({
      type: INTERPRET_NATIVE,
      message: { op: 'exec', command: 'true', timeoutMs: 25000 },
    }, offscreen);
    await flush();
    const execArmed = queue.map((timer) => timer.ms);
    assert.ok(execArmed.includes(30000), `25s exec was capped: ${execArmed.join(',')}`);
    assert.ok(!execArmed.includes(15000), `25s exec still arms 15s: ${execArmed.join(',')}`);
    fireUpTo(15000);
    let settled = false;
    execPromise.then(() => { settled = true; }, () => { settled = true; });
    await flush();
    assert.equal(settled, false, '25s exec must not time out at 15s');
    fireUpTo(16000);
    const execRes = await execPromise;
    assert.equal(execRes.result?.ok, true);

    const mediaPromise = router.handle({ type: INTERPRET_NATIVE, message: { op: 'media.ensure' } }, offscreen);
    await flush();
    const mediaArmed = queue.map((timer) => timer.ms);
    assert.ok(mediaArmed.includes(20000), `media helper wait was capped: ${mediaArmed.join(',')}`);
    assert.ok(!mediaArmed.includes(15000), `media helper still arms 15s: ${mediaArmed.join(',')}`);
    fireUpTo(15000);
    settled = false;
    mediaPromise.then(() => { settled = true; }, () => { settled = true; });
    await flush();
    assert.equal(settled, false, 'media helper success between 15s and 20s must not be failed early');
    fireUpTo(16000);
    const mediaRes = await mediaPromise;
    assert.equal(mediaRes.result?.ok, true);
  } finally {
    closeNativeTransport('test_cleanup');
    globalThis.setTimeout = previousSetTimeout;
    globalThis.clearTimeout = previousClearTimeout;
    globalThis.chrome = previousChrome;
  }
  console.log('PASS production native forwards keep exec and media-helper budgets');
}
