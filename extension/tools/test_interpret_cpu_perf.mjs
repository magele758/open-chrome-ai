import assert from 'node:assert/strict';
import { plVideo, plPageAudio } from '../lib/video-pick.js';
import { knownQuietUntil } from '../lib/dub-timeline.js';
import { runPlannedInterpret, audioDuration } from '../lib/planned-interpret.js';
import { voiceSample, assessVoiceQuality } from '../lib/tab-audio-record.js';
import { voiceRefFromBlob } from '../lib/interpret.js';
import { blobToDataUri, encodeMonoWav, synthesizeTts } from '../lib/tts.js';

const sleep = ms => new Promise(r => setTimeout(r, ms));
async function until(fn, ms = 4000) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (fn()) return;
    await sleep(10);
  }
  throw new Error('timeout waiting for condition');
}

function cleanupVideoGlobals() {
  for (const key of [
    'document',
    'window',
    'AudioContext',
    'webkitAudioContext',
    'MediaRecorder',
    '__plLiveWatch',
    '__plAudioTap',
    '__plSiMute',
    '__plVideoIndex',
    '__plVideoCount',
    '__plSelectedPlayer',
    '__plPageAudio',
  ]) {
    delete globalThis[key];
  }
}

// (a) Watched plVideo('state') performs 0 querySelectorAll & 0 getComputedStyle calls;
//     unwatched stale preview still loses to mid-video main player.
{
  let qsaCalls = 0;
  let styleCalls = 0;
  const makeEl = (info) => {
    const listeners = new Map();
    return {
      tagName: 'VIDEO',
      className: info.className || '',
      offsetWidth: info.w,
      offsetHeight: info.h,
      videoWidth: info.w,
      videoHeight: info.h,
      duration: info.duration,
      currentTime: info.currentTime,
      paused: info.paused,
      ended: false,
      muted: false,
      volume: 1,
      readyState: 4,
      playbackRate: 1,
      isConnected: true,
      closest: (sel) => (sel.includes('html5-video-player') && info.inPlayer ? {} : null),
      addEventListener(name, fn) { listeners.set(name, fn); },
      removeEventListener(name, fn) { if (listeners.get(name) === fn) listeners.delete(name); },
      pause() { this.paused = true; },
      play() { this.paused = false; return Promise.resolve(); },
      _listeners: listeners,
    };
  };
  const preview = makeEl({ className: '', w: 160, h: 90, duration: 8, currentTime: 0, paused: true, inPlayer: false });
  const main = makeEl({ className: 'html5-main-video', w: 1280, h: 720, duration: 600, currentTime: 42, paused: false, inPlayer: true });
  const extras = Array.from({ length: 6 }, (_, i) =>
    makeEl({ className: '', w: 200 + i * 10, h: 120, duration: 10, currentTime: 0, paused: true, inPlayer: false }));
  const allVideos = [preview, ...extras, main];
  globalThis.document = {
    querySelectorAll: () => {
      qsaCalls++;
      return allVideos;
    },
  };
  globalThis.getComputedStyle = () => {
    styleCalls++;
    return { display: 'block', visibility: 'visible', opacity: '1' };
  };
  globalThis.window = globalThis;

  try {
    // Unwatched stale preview must still lose to main player via pick().
    globalThis.__plVideoIndex = 0;
    globalThis.__plSelectedPlayer = preview;
    const unwatched = plVideo('state');
    assert.equal(unwatched.ok, true);
    assert.equal(unwatched.currentTime, 42, 'unwatched stale preview loses to mid-video main');
    assert.equal(qsaCalls, 1, 'pick() calls nodes() once, not twice');
    assert.equal(styleCalls, allVideos.length, 'pick() scores each node once before sorting');

    // Now watch the main player: repeated state/control/seek calls must do 0 DOM scans and 0 style reads.
    assert.equal(plVideo('watch', { initiallyPlaying: true }).ok, true);
    qsaCalls = 0;
    styleCalls = 0;
    for (let i = 0; i < 20; i++) {
      const st = plVideo('state');
      assert.equal(st.ok, true);
      assert.equal(st.currentTime, 42);
      assert.equal(st.count, allVideos.length);
    }
    assert.equal(plVideo('control', { action: 'pause', system: true }).ok, true);
    assert.equal(plVideo('seek', { seconds: 50, paused: true }).ok, true);
    assert.equal(qsaCalls, 0, 'watched fast-path issues 0 querySelectorAll calls');
    assert.equal(styleCalls, 0, 'watched fast-path issues 0 getComputedStyle calls');
  } finally {
    cleanupVideoGlobals();
  }
  console.log('PASS (a) watched plVideo fast-path 0 DOM/style scans; unwatched stale preview loses to main');
}

// (b) unwatch and restore clean up even when <video> is detached;
//     attachSilence defers MediaStreamDestination and SPA rebind closes old AudioContext.
{
  let ctxCreated = 0;
  let ctxClosed = 0;
  let destCreated = 0;
  let currentList = [];

  const makeVideo = () => {
    const listeners = new Map();
    return {
      tagName: 'VIDEO',
      className: 'html5-main-video',
      offsetWidth: 1280,
      offsetHeight: 720,
      videoWidth: 1280,
      videoHeight: 720,
      duration: 120,
      currentTime: 5,
      paused: false,
      ended: false,
      muted: false,
      volume: 0.8,
      readyState: 4,
      playbackRate: 1,
      isConnected: true,
      closest: () => ({}),
      addEventListener(name, fn) { listeners.set(name, fn); },
      removeEventListener(name, fn) { if (listeners.get(name) === fn) listeners.delete(name); },
      _listeners: listeners,
    };
  };

  globalThis.window = globalThis;
  globalThis.getComputedStyle = () => ({ display: 'block', visibility: 'visible', opacity: '1' });
  globalThis.document = {
    querySelectorAll: () => currentList,
    querySelector: () => currentList[0] || null,
  };
  globalThis.AudioContext = class {
    constructor() {
      ctxCreated++;
      this.currentTime = 0;
      this.closed = false;
    }
    createMediaElementSource() { return { connect() {}, disconnect() {} }; }
    createGain() { return { connect() {}, disconnect() {}, gain: { value: 1, cancelScheduledValues() {} } }; }
    createMediaStreamDestination() {
      destCreated++;
      return { disconnect() {}, stream: { getAudioTracks: () => [{}], getTracks: () => [{ stop() {} }] } };
    }
    resume() {}
    close() { this.closed = true; ctxClosed++; return Promise.resolve(); }
  };

  try {
    const v1 = makeVideo();
    currentList = [v1];
    assert.equal(plVideo('watch', { initiallyPlaying: true }).ok, true);
    assert.equal(v1._listeners.size, 3);
    assert.equal(plVideo('silence').via, 'webaudio');
    assert.equal(ctxCreated, 1);
    assert.equal(destCreated, 0, 'attachSilence must not eagerly create MediaStreamDestination');
    assert.equal(globalThis.__plAudioTap.dest, null);

    // Lazily create MediaStreamDestination only when plPageAudio('start') requests capture.
    globalThis.MediaRecorder = class {
      static isTypeSupported() { return true; }
      constructor() { this.state = 'inactive'; this.mimeType = 'audio/webm'; }
      start() { this.state = 'recording'; }
      stop() { this.state = 'inactive'; }
    };
    assert.equal(plPageAudio('start').ok, true);
    assert.equal(destCreated, 1, 'plPageAudio lazily creates MediaStreamDestination');
    assert.equal(plPageAudio('stop').ok, true);
    assert.equal(globalThis.__plAudioTap.dest, null, 'plPageAudio stop releases lazy dest');

    // SPA replacement: v1 detaches, v2 mounts; silence must close old AudioContext.
    v1.isConnected = false;
    const v2 = makeVideo();
    currentList = [v2];
    const rebound = plVideo('silence');
    assert.equal(rebound.rebound, true);
    assert.equal(ctxCreated, 2);
    assert.equal(ctxClosed, 1, 'SPA rebind closes previous AudioContext');

    // Detach v2 and empty DOM: unwatch & restore must still clean up completely.
    v2.isConnected = false;
    currentList = [];
    assert.equal(plVideo('unwatch').ok, true);
    assert.equal(globalThis.__plLiveWatch, undefined);
    assert.equal(v1._listeners.size, 0, 'detached unwatch disposes listeners');

    assert.equal(plVideo('restore').ok, true);
    assert.equal(globalThis.__plSiMute, false);
    assert.equal(globalThis.__plAudioTap.speaker.gain.value, 1);
    assert.equal(v2.muted, false);
    assert.equal(v2.volume, 0.8);
  } finally {
    cleanupVideoGlobals();
  }
  console.log('PASS (b) detached unwatch/restore cleanup, lazy MediaStreamDestination, SPA AudioContext close');
}

// (c) Steady-state runPlannedInterpret sync loop issues 1 video('state') per tick (including with background),
//     deduplicates showWait buffering statuses, avoids double-encoding backgroundBlob, and throttles saveProgress.
{
  const state = {
    ok: true,
    currentTime: 0,
    duration: 20,
    paused: false,
    userPaused: false,
    seekRevision: 0,
    readyState: 4,
    playbackRate: 1,
    silenced: false,
  };
  let stateReads = 0;
  let stateReadsAfterFirstPlay = 0;
  let playingStarted = false;
  let playingSince = 0;
  const cache = new Map();
  const bgWriteKeys = [];
  const abort = new AbortController();
  const wav = encodeMonoWav(new Float32Array(2400).fill(0.1), 24000);
  const bgWav = encodeMonoWav(new Float32Array(2400).fill(0.05), 24000);
  const audios = [];
  class AudioMock {
    constructor() { this.paused = true; this.currentTime = 0; this.duration = 20; audios.push(this); }
    pause() { this.paused = true; }
    async play() {
      this.paused = false;
      if (this.dubItem && !playingStarted) {
        playingStarted = true;
        playingSince = Date.now();
        stateReadsAfterFirstPlay = 0;
      }
    }
  }
  const source = {
    duration: 20,
    subtitles: [{ id: 's0', start: 0, end: 18, src: 'Long steady playback sentence.' }],
    subtitlesComplete: true,
    close: async () => {},
    analyze: async () => ({ duration: 20, fingerprint: 'bg-steady', background: true, spans: [{ start: 0, end: 20, kind: 'speech', speaker: 'A' }] }),
    slice: async (start, seconds, track) => ({ start, end: start + seconds, seconds, blob: track === 'background' ? bgWav : wav }),
  };
  const running = runPlannedInterpret({
    tabId: 1,
    sourceUrl: 'https://fixture.test/steady-tick',
    settings: {
      text: { baseUrl: 'https://text.test', model: 'm' },
      tts: { baseUrl: 'https://tts.test', preparationMode: 'full', bufferSeconds: 5 },
    },
    signal: abort.signal,
    openSource: async () => source,
    video: async (cmd, arg = {}) => {
      if (cmd === 'state') {
        stateReads++;
        if (playingStarted) stateReadsAfterFirstPlay++;
      }
      if (cmd === 'control') state.paused = arg.action === 'pause';
      if (cmd === 'silence') state.silenced = true;
      if (cmd === 'restore') state.silenced = false;
      return { ...state };
    },
    chat: async (_m, { messages }) => {
      const input = JSON.parse(messages[1].content);
      return input.current ? JSON.stringify({ lines: input.current.map(c => ({ ids: [c.id], zh: '稳定播放的一句话。' })) }) : 'notes';
    },
    cacheGet: async k => cache.get(k),
    cacheSet: async (k, v) => {
      if (v && (v.backgroundBlob || v.backgroundBuffer)) bgWriteKeys.push(k);
      cache.set(k, v);
      return true;
    },
    getTtsRef: async () => null,
    voiceRef: async b => b,
    createAudio: () => new AudioMock(),
    synthesizeTts: async () => ({ blob: wav }),
  });
  const outcome = running.then(v => ({ v }), e => ({ e }));
  try {
    await until(() => playingStarted && !audios.find(a => !a.dubItem)?.paused);
    // Let steady-state run for ~420ms (~8 ticks at 50ms). With 1 state read/tick, expect <= 13 reads
    // (old code with speaker + accompaniment reads issued 3 reads/tick = ~24-30 reads).
    const before = stateReadsAfterFirstPlay;
    const t0 = Date.now();
    await sleep(420);
    const elapsed = Date.now() - t0;
    const deltaReads = stateReadsAfterFirstPlay - before;
    const expectedTicks = Math.max(1, elapsed / 50);
    const readsPerTick = deltaReads / expectedTicks;
    assert(readsPerTick <= 1.45, `steady-state sync loop must issue ~1 video('state')/tick (got ${deltaReads} reads in ${elapsed}ms = ${readsPerTick.toFixed(2)}/tick)`);
    assert.equal(bgWriteKeys.length, 1, `backgroundBlob must be cached once via backgroundRefKey, got ${bgWriteKeys.length} writes`);
  } finally {
    abort.abort();
    assert.equal((await outcome).e?.name, 'AbortError');
  }

  // Deduplicated showWait during buffering wait (multiple 100ms ticks emit 0 duplicates for unchanged text).
  {
    const waitState = { ok: true, currentTime: 0, duration: 12, paused: true, userPaused: false, seekRevision: 0, readyState: 4, playbackRate: 1, silenced: false };
    const waitEvents = [];
    const waitAbort = new AbortController();
    let releaseTts;
    let enteredTts = false;
    const ttsGate = new Promise(r => { releaseTts = r; });
    const runWait = runPlannedInterpret({
      tabId: 1,
      sourceUrl: 'https://fixture.test/wait-dedup',
      settings: { text: { baseUrl: 'https://text.test', model: 'm' }, tts: { baseUrl: 'https://tts.test', preparationMode: 'progressive', bufferSeconds: 10 } },
      signal: waitAbort.signal,
      onEvent: e => { if (e.type === 'status' && String(e.message || '').includes('画面已暂停')) waitEvents.push(e.message); },
      openSource: async () => ({
        duration: 12,
        subtitles: [{ id: 'w0', start: 0, end: 4, src: 'Waiting line.' }],
        subtitlesComplete: true,
        close: async () => {},
        analyze: () => new Promise(() => {}),
        slice: async (start, seconds) => ({ start, end: start + seconds, seconds, blob: wav }),
      }),
      video: async (cmd, arg = {}) => { if (cmd === 'control') waitState.paused = arg.action === 'pause'; return { ...waitState }; },
      chat: async (_m, { messages }) => {
        const input = JSON.parse(messages[1].content);
        return input.current ? JSON.stringify({ lines: input.current.map(c => ({ ids: [c.id], zh: '等待中。' })) }) : '';
      },
      cacheGet: async () => null,
      cacheSet: async () => true,
      getTtsRef: async () => null,
      voiceRef: async b => b,
      synthesizeTts: async () => { enteredTts = true; await ttsGate; return { blob: wav }; },
    });
    const waitOutcome = runWait.then(v => ({ v }), e => ({ e }));
    try {
      await until(() => enteredTts && waitEvents.some(m => m.includes('正在准备中文配音')));
      const countOnceStable = waitEvents.length;
      await sleep(420); // ~4 buffering ticks at 100ms
      assert.equal(waitEvents.length, countOnceStable, `showWait must deduplicate identical buffering messages (got ${JSON.stringify(waitEvents)})`);
      assert.equal(new Set(waitEvents).size, waitEvents.length, 'every emitted wait status must be unique');
    } finally {
      releaseTts();
      waitAbort.abort();
      assert.equal((await waitOutcome).e?.name, 'AbortError');
    }
  }

  // Throttled saveProgress during rapid multi-window planning (<15s) + flush on completion.
  {
    const progressWrites = [];
    const savedProgress = new Map();
    const multiSubs = Array.from({ length: 12 }, (_, i) => ({
      id: `p${i}`,
      start: i * 10,
      end: i * 10 + 9,
      src: `Window sentence number ${i}.`,
    }));
    const res = await runPlannedInterpret({
      tabId: 1,
      audioOnly: true,
      generateFull: true,
      sourceUrl: 'https://fixture.test/progress-throttle',
      settings: { text: { baseUrl: 'https://text.test', model: 'm' }, tts: { baseUrl: 'https://tts.test', preparationMode: 'progressive', contextMode: 'cue' } },
      signal: AbortSignal.timeout(8000),
      video: async () => ({ ok: true, paused: true, currentTime: 0 }),
      openSource: async () => ({
        duration: 120,
        subtitles: multiSubs,
        subtitlesComplete: true,
        close: async () => {},
        analyze: async () => ({ duration: 120, spans: [{ start: 0, end: 120, kind: 'speech', speaker: 'A' }] }),
        slice: async (start, seconds) => ({ start, end: start + seconds, seconds, blob: wav }),
      }),
      getAudioPlayhead: () => 0,
      chat: async (_m, { messages }) => {
        const input = JSON.parse(messages[1].content);
        return input.current ? JSON.stringify({ lines: input.current.map(c => ({ ids: [c.id], zh: `译文${c.id}` })) }) : '';
      },
      cacheGet: async k => savedProgress.get(k) || null,
      cacheSet: async (k, v) => {
        if (String(k).endsWith(':progress-v1')) progressWrites.push(v.lines.length);
        savedProgress.set(k, v);
        return true;
      },
      getTtsRef: async () => null,
      voiceRef: async b => b,
      synthesizeTts: async () => ({ blob: wav }),
    });
    assert.equal(res.lines.length, 12);
    // 5+ planning windows ran in <1s; throttling should emit at most 2 progress writes (1st window + final flush),
    // and the final flushed progress must contain all 12 lines.
    assert(progressWrites.length <= 2, `saveProgress should throttle rapid windows, got ${progressWrites.length} writes: ${JSON.stringify(progressWrites)}`);
    assert.equal(progressWrites.at(-1), 12, 'final flushed progress must include all planned lines');
  }
  console.log('PASS (c) steady-state 1 video(state)/tick with background, single backgroundBlob write, showWait dedup, throttled saveProgress');
}

// (d) knownQuietUntil on 2,000 spans/subtitles completes 2,000 calls quickly (<50 ms) with exact results.
{
  const N = 2000;
  const spans = [];
  const subtitles = [];
  const lines = [];
  for (let i = 0; i < N; i++) {
    const start = i * 5;
    const isQuiet = i % 2 === 0;
    spans.push({ start, end: start + 5, kind: isQuiet ? (i % 4 === 0 ? 'music' : 'silence') : 'speech', speaker: isQuiet ? null : 'A' });
    if (!isQuiet) {
      subtitles.push({ id: `sub:${i}`, start: start + 0.5, end: start + 4.5, src: `Line ${i}` });
      lines.push({ id: `line:${i}`, start: start + 0.5, end: start + 4.5, src: `Line ${i}`, zh: `句${i}` });
    }
  }
  // Verify exactness on representative points first.
  assert.equal(knownQuietUntil(1, { lines, subtitles, spans }), 5);
  assert.equal(knownQuietUntil(6, { lines, subtitles, spans }), null);
  assert.equal(knownQuietUntil(10.5, { lines, subtitles, spans }), 15);
  assert.equal(knownQuietUntil(20, { lines: [], subtitles, spans: [], subtitlesComplete: true }), 25.5);

  const t0 = performance.now();
  let quietHits = 0;
  for (let i = 0; i < N; i++) {
    const t = i * 5 + 1.25;
    const res = knownQuietUntil(t, { lines, subtitles, spans });
    if (i % 2 === 0) {
      assert.equal(res, i * 5 + 5);
      quietHits++;
    } else {
      assert.equal(res, null);
    }
  }
  const elapsedMs = performance.now() - t0;
  assert.equal(quietHits, N / 2);
  assert(elapsedMs < 50, `2,000 knownQuietUntil calls on 2,000 spans/subtitles took ${elapsedMs.toFixed(2)} ms (expected < 50 ms)`);
  console.log(`PASS (d) 2,000 knownQuietUntil calls on 2,000 spans/subtitles in ${elapsedMs.toFixed(2)} ms`);
}

// (e) voiceSample fast loop matches exact gain, float32 values, and quality thresholds.
{
  const sr = 16000;
  const quietSpeech = Float32Array.from({ length: sr * 4 }, (_, i) =>
    0.15 * Math.sin(i / 7) * (Math.floor(i / 1600) % 2));
  const refPeak = quietSpeech.reduce((m, v) => Math.max(m, Math.abs(v)), 0);
  const refGain = refPeak >= 0.02 ? Math.min(20, 0.9 / refPeak) : 1;
  const refNormalized = Float32Array.from(quietSpeech, v => v * refGain);
  const refAssess = assessVoiceQuality(refNormalized, sr);

  const got = voiceSample(quietSpeech, sr);
  assert.equal(got.ok, true);
  assert.equal(got.gain, refGain);
  assert.deepEqual(got.samples, refNormalized, 'voiceSample normalized samples must be bit-exact');
  assert.equal(got.score, refAssess.score);
  assert.equal(got.rms, refAssess.rms);
  assert.equal(got.peak, refAssess.peak);

  const nearSilence = Float32Array.from({ length: sr * 4 }, (_, i) => (((i * 7919) % 13) - 6) / 1600);
  const silentRes = voiceSample(nearSilence, sr);
  assert.equal(silentRes.ok, false);
  assert.equal(silentRes.gain, 1);
  assert.equal(silentRes.samples, null);
  console.log('PASS (e) voiceSample fast loop bit-exact gain, samples, and thresholds');
}

// (f) blobToDataUri memoizes retries on same Blob, encodeMonoWav is byte-exact,
//     WAV audioDuration parses without AudioContext, voiceRefFromBlob reuses decodeCtx,
//     and Gradio emotion upload memoizes retries on the same Blob.
{
  // f1: blobToDataUri memoization on same Blob (retry) vs new Blob
  const rawBytes = new Uint8Array(64 * 1024 + 13);
  for (let i = 0; i < rawBytes.length; i++) rawBytes[i] = (i * 31 + 7) & 0xff;
  const emoBlob = new Blob([rawBytes], { type: 'audio/wav' });
  let reads = 0;
  const origArrayBuffer = emoBlob.arrayBuffer.bind(emoBlob);
  emoBlob.arrayBuffer = async () => { reads++; return origArrayBuffer(); };
  const uri1 = await blobToDataUri(emoBlob);
  const uri2 = await blobToDataUri(emoBlob);
  assert.equal(uri1, uri2);
  assert.equal(reads, 1, 'blobToDataUri must memoize same Blob across retries');

  // Verify parity with fallback chunked base64 (when toBase64 is unavailable)
  const expectedBase64 = Buffer.from(rawBytes).toString('base64');
  assert.equal(uri1, `data:audio/wav;base64,${expectedBase64}`);

  // f2: encodeMonoWav byte-for-byte parity vs DataView.setInt16
  const edgeSamples = new Float32Array([-1.5, -1, -0.75, -0.5, -0.3333, -0.0001, 0, 0.0001, 0.3333, 0.5, 0.75, 1, 1.5, Number.NaN]);
  const wavBlob = encodeMonoWav(edgeSamples, 24000);
  const wavBytes = new Uint8Array(await wavBlob.arrayBuffer());
  const refBuf = new ArrayBuffer(44 + edgeSamples.length * 2);
  const refView = new DataView(refBuf);
  const writeStr = (off, s) => { for (let i = 0; i < s.length; i++) refView.setUint8(off + i, s.charCodeAt(i)); };
  writeStr(0, 'RIFF'); refView.setUint32(4, 36 + edgeSamples.length * 2, true);
  writeStr(8, 'WAVE'); writeStr(12, 'fmt '); refView.setUint32(16, 16, true);
  refView.setUint16(20, 1, true); refView.setUint16(22, 1, true);
  refView.setUint32(24, 24000, true); refView.setUint32(28, 48000, true);
  refView.setUint16(32, 2, true); refView.setUint16(34, 16, true);
  writeStr(36, 'data'); refView.setUint32(40, edgeSamples.length * 2, true);
  for (let i = 0; i < edgeSamples.length; i++) {
    const s = Math.max(-1, Math.min(1, edgeSamples[i] || 0));
    refView.setInt16(44 + i * 2, s < 0 ? s * 0x8000 : s * 0x7fff, true);
  }
  assert.deepEqual(wavBytes, new Uint8Array(refBuf), 'encodeMonoWav must be byte-for-byte identical');

  // f3: WAV audioDuration parses directly with 0 AudioContext constructions (including WAV with extra LIST chunk)
  let acCreated = 0;
  const prevAC = globalThis.AudioContext;
  globalThis.AudioContext = class {
    constructor() { acCreated++; }
    async decodeAudioData() { return { duration: 99.9 }; }
    async close() {}
  };
  try {
    const pcm2s = encodeMonoWav(new Float32Array(24000 * 2), 24000);
    const d1 = await audioDuration(pcm2s);
    assert.equal(d1, 2, 'standard PCM WAV duration must be exact');
    assert.equal(acCreated, 0, 'PCM WAV audioDuration must not construct AudioContext');

    // WAV with preceding LIST metadata chunk before fmt and data
    const pcmBytes = new Uint8Array(await pcm2s.arrayBuffer());
    const listChunk = new Uint8Array(16);
    listChunk.set([0x4c, 0x49, 0x53, 0x54, 8, 0, 0, 0, 0x49, 0x4e, 0x46, 0x4f, 0x00, 0x00, 0x00, 0x00]);
    const withList = new Uint8Array(pcmBytes.length + listChunk.length);
    withList.set(pcmBytes.subarray(0, 12), 0);
    withList.set(listChunk, 12);
    withList.set(pcmBytes.subarray(12), 12 + listChunk.length);
    new DataView(withList.buffer).setUint32(4, withList.length - 8, true);
    const d2 = await audioDuration(new Blob([withList], { type: 'audio/wav' }));
    assert.equal(d2, 2, 'WAV with extra LIST chunk must still parse without AudioContext');
    assert.equal(acCreated, 0);

    // Non-WAV falls back to passed decodeCtx without closing it
    let extClosed = false;
    const extCtx = {
      async decodeAudioData() { return { duration: 3.5 }; },
      async close() { extClosed = true; },
    };
    const d3 = await audioDuration(new Blob([new Uint8Array(64)], { type: 'audio/ogg' }), { decodeCtx: extCtx });
    assert.equal(d3, 3.5);
    assert.equal(extClosed, false, 'caller-owned decodeCtx must not be closed by audioDuration');
    assert.equal(acCreated, 0);

    // f4: voiceRefFromBlob reuses passed decodeCtx without closing it
    const sr = 16000;
    const cleanSpeech = Float32Array.from({ length: sr * 2 }, (_, i) =>
      0.4 * Math.sin(i / 7) * (Math.floor(i / 1600) % 2));
    const speechWav = encodeMonoWav(cleanSpeech, sr);
    let voiceDecodes = 0;
    const voiceCtx = {
      async decodeAudioData() {
        voiceDecodes++;
        return { sampleRate: sr, getChannelData: () => cleanSpeech };
      },
      async close() { extClosed = true; },
    };
    const ref1 = await voiceRefFromBlob(speechWav, { decodeCtx: voiceCtx });
    const ref2 = await voiceRefFromBlob(speechWav, { decodeCtx: voiceCtx });
    assert(ref1 && ref2);
    assert.equal(voiceDecodes, 2);
    assert.equal(extClosed, false, 'caller-owned decodeCtx must not be closed by voiceRefFromBlob');
    assert.equal(acCreated, 0);
  } finally {
    if (prevAC === undefined) delete globalThis.AudioContext;
    else globalThis.AudioContext = prevAC;
  }

  // f5: Gradio emotionBlob upload memoizes retry on same Blob, while distinct Blobs each upload once.
  const prevFetch = globalThis.fetch;
  try {
    const uploads = [];
    let speechAttempts = 0;
    globalThis.fetch = async (url, options = {}) => {
      const path = new URL(url).pathname;
      if (path === '/gradio_api/upload') {
        const text = await options.body.get('files').text();
        uploads.push(text);
        return Response.json([`/tmp/${text}.wav`]);
      }
      if (path === '/gradio_api/call/gen_single') {
        speechAttempts++;
        if (speechAttempts === 1) return new Response('temporary 503', { status: 503 });
        return Response.json({ event_id: `ev-${speechAttempts}` });
      }
      if (path.startsWith('/gradio_api/call/gen_single/')) {
        return new Response(`event: complete\ndata: ${JSON.stringify([{ path: '/tmp/out.wav', url: '/gradio_api/file=/tmp/out.wav' }])}\n\n`);
      }
      if (path === '/gradio_api/file=/tmp/out.wav') {
        return new Response(new Uint8Array([82, 73, 70, 70]), { headers: { 'Content-Type': 'audio/wav' } });
      }
      throw new Error(`Unexpected ${path}`);
    };
    const voice = new Blob(['voice-retry'], { type: 'audio/wav' });
    const emo1 = new Blob(['emo-line-1'], { type: 'audio/wav' });
    const emo2 = new Blob(['emo-line-2'], { type: 'audio/wav' });
    await assert.rejects(synthesizeTts({ baseUrl: 'https://gradio-perf.test' }, '第一句', { referenceBlob: voice, emotionBlob: emo1 }), /503/);
    await synthesizeTts({ baseUrl: 'https://gradio-perf.test' }, '第一句', { referenceBlob: voice, emotionBlob: emo1 });
    await synthesizeTts({ baseUrl: 'https://gradio-perf.test' }, '第二句', { referenceBlob: voice, emotionBlob: emo2 });
    assert.deepEqual(uploads, ['voice-retry', 'emo-line-1', 'emo-line-2'], 'retry reuses cached emotion upload; new sentence uploads new emotion Blob');
  } finally {
    globalThis.fetch = prevFetch;
  }
  console.log('PASS (f) blobToDataUri memoization, encodeMonoWav byte parity, WAV audioDuration 0-AudioContext, decodeCtx reuse, Gradio emotion cache');
}

console.log('ALL CPU PERF REGRESSION CHECKS PASSED');
