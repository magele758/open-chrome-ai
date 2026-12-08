import assert from 'node:assert/strict';
import { session, gate, until, source, blob, settings, sleep } from './interpret-test-harness.mjs';
import { synthesizeTts } from '../lib/tts.js';

// Gates establish actual dependency overlap, independent of machine speed.
{
  const voiceGate = gate(), ttsGate = gate(), slices = [], requests = [];
  const lines = [0, 1, 2].map(i => ({ id: `l${i}`, start: i * 4, end: i * 4 + 4, src: `Sentence ${i}.`, zh: `译文${i}`, speaker: 'A' }));
  let inFlight = 0, maxInFlight = 0;
  const s = session({ plan: { lines, spans: [], sourceKey: 'prefetch' },
    openSource: async () => source(lines, 12, { slice: async start => {
      slices.push(start);
      if (slices.length === 1) await voiceGate.promise;
      return { blob: new Blob([String(start)]) };
    } }),
    voiceRef: async b => b,
    synthesizeTts: async (_, text, options) => {
      inFlight++; maxInFlight = Math.max(maxInFlight, inFlight);
      requests.push({ text, ref: await options.referenceBlob.text(), emo: await options.emotionBlob.text() });
      if (requests.length === 1) await ttsGate.promise;
      inFlight--;
      return { blob };
    },
  });
  try {
    await until(() => slices.length === 2);
    assert.equal(requests.length, 0, 'TTS must wait for both exact references');
    voiceGate.release();
    await until(() => requests.length === 1 && slices.includes(4));
    assert(!slices.includes(8), 'lookahead bounded to one following line');
    ttsGate.release();
    await until(() => requests.length === 3);
    assert.equal(maxInFlight, 1, 'GPU synthesis remains sequential');
    assert.deepEqual(requests.map(r => [r.ref, r.emo]), [['0', '0'], ['0', '4'], ['0', '8']], 'stable timbre and per-line emotion unchanged');
  } finally { voiceGate.release(); ttsGate.release(); await s.stop(); }
}

// A seek during synthesis cannot bind the prefetched line's emotion/cache to
// the newly prioritized line, and does not increase the speculative depth.
{
  const held = gate(), requests = [], slices = [];
  const lines = [0, 1, 2].map(i => ({ id: `seek${i}`, start: i * 4, end: i * 4 + 4, src: `Sentence ${i}.`, zh: `译文${i}`, speaker: 'A' }));
  const s = session({ plan: { lines, spans: [], sourceKey: 'seek-prefetch' },
    openSource: async () => source(lines, 12, { slice: async start => {
      slices.push(start); return { blob: new Blob([String(start)]) };
    } }), voiceRef: async b => b,
    synthesizeTts: async (_, text, options) => {
      requests.push({ text, emo: await options.emotionBlob.text() });
      if (requests.length === 1) await held.promise;
      return { blob };
    },
  });
  try {
    await until(() => requests.length === 1 && slices.includes(4));
    s.state.currentTime = 8; s.state.seekRevision++;
    await until(() => s.events.some(e => e.type === 'status' && e.message?.includes('已跳转')));
    held.release();
    await until(() => requests.length === 3);
    assert.deepEqual(requests.map(r => [r.text, r.emo]), [['译文0', '0'], ['译文2', '8'], ['译文1', '4']]);
  } finally { held.release(); await s.stop(); }
}

// Both uploads start before either responds; generation waits for both files.
{
  const originalFetch = globalThis.fetch, uploads = [], submitted = [];
  const held = gate();
  globalThis.fetch = async (url, opts = {}) => {
    const path = new URL(url).pathname;
    if (path === '/gradio_api/upload') {
      const text = await opts.body.get('files').text(); uploads.push(text);
      await held.promise;
      return Response.json([`/tmp/${text}.wav`]);
    }
    if (path === '/gradio_api/call/gen_single') { submitted.push(JSON.parse(opts.body).data); return Response.json({ event_id: 'e' }); }
    if (path.endsWith('/gen_single/e')) return new Response('event: complete\ndata: [{"path":"/tmp/out.wav","url":"/gradio_api/file=/tmp/out.wav"}]\n\n');
    if (path.includes('/file=')) return new Response(blob);
    throw Error(path);
  };
  const running = synthesizeTts({ baseUrl: 'https://prefetch.test' }, '译文', { referenceBlob: new Blob(['voice']), emotionBlob: new Blob(['emotion']) });
  try {
    await until(() => uploads.length === 2);
    assert.equal(submitted.length, 0);
    held.release(); await running;
    assert.equal(submitted[0][1].path, '/tmp/voice.wav');
    assert.equal(submitted[0][4].path, '/tmp/emotion.wav');
  } finally { held.release(); await running; globalThis.fetch = originalFetch; }
}
// Bounded concurrent TTS pool: OpenAI /v1 defaults to 2, explicit tts.concurrency overrides.
const v1Tts = (extra = {}) => ({ ...settings.tts, preset: 'index-tts-v1', baseUrl: 'http://127.0.0.1:8022/v1', ...extra });
async function poolRun(tts, count = 4) {
  const hold = gate(), requests = [];
  const lines = Array.from({ length: count }, (_, i) => ({ id: `p${i}`, start: i * 4, end: i * 4 + 4, src: `Sentence ${i}.`, zh: `译文${i}`, speaker: 'A' }));
  let inFlight = 0, maxInFlight = 0;
  const s = session({ settings: { ...settings, tts }, plan: { lines, spans: [], sourceKey: `pool-${JSON.stringify(tts)}` },
    openSource: async () => source(lines, count * 4, { slice: async start => ({ blob: new Blob([String(start)]) }) }),
    voiceRef: async b => b,
    synthesizeTts: async (_, text, options) => {
      inFlight++; maxInFlight = Math.max(maxInFlight, inFlight);
      requests.push({ text, ref: options.referenceBlob, emotionBlob: options.emotionBlob, emo: await options.emotionBlob.text() });
      try { await hold.promise; } finally { inFlight--; }
      return { blob };
    },
  });
  return { s, hold, requests, lines, max: () => maxInFlight };
}
{
  const { s, hold, requests, max } = await poolRun(v1Tts());
  try {
    await until(() => requests.length === 2);
    await sleep(150);
    assert.equal(requests.length, 2, 'OpenAI /v1 defaults to two concurrent syntheses');
    hold.release();
    await until(() => requests.length === 4);
    await until(() => s.events.some(e => e.type === 'dub_complete'));
    assert.equal(max(), 2, 'never above the default of two');
    assert(requests.every(r => r.ref === requests[0].ref), 'speaker A reference extracted once and shared');
    assert.deepEqual(requests.map(r => r.emo).sort(), ['0', '12', '4', '8'], 'each line carries its own emotion reference');
    assert.equal(new Set(requests.map(r => r.emotionBlob)).size, 4, 'distinct emotion blobs');
  } finally { hold.release(); await s.stop(); }
}
{
  const { s, hold, requests, max } = await poolRun(v1Tts({ concurrency: 1 }));
  try {
    await until(() => requests.length === 1);
    await sleep(150);
    assert.equal(requests.length, 1, 'explicit concurrency 1 stays sequential on /v1');
    hold.release();
    await until(() => requests.length === 4);
    assert.equal(max(), 1);
  } finally { hold.release(); await s.stop(); }
}
{
  const { s, hold, requests, max } = await poolRun(v1Tts({ concurrency: 3 }));
  try {
    await until(() => requests.length === 3);
    await sleep(150);
    assert.equal(requests.length, 3, 'explicit concurrency 3 reaches three syntheses');
    hold.release();
    await until(() => requests.length === 4);
    assert.equal(max(), 3);
  } finally { hold.release(); await s.stop(); }
}

// Out-of-order completion keeps strict dispatch order for the stream player and
// dub_complete waits for every active worker.
{
  const gates = { '译文0': gate(), '译文1': gate() }, requests = [], enqueued = [];
  const lines = [0, 1].map(i => ({ id: `o${i}`, start: i * 4, end: i * 4 + 4, src: `Sentence ${i}.`, zh: `译文${i}`, speaker: 'A' }));
  const streamPlayer = { state: 'idle', queue: [], scheduledItems: [], streamClosed: false,
    enqueue: async item => { enqueued.push(item.id); },
    closeStream() { this.streamClosed = true; }, stop() {},
    getCurrentSourceTime: () => 0, getScheduledSourceTime: () => 0 };
  const s = session({ settings: { ...settings, tts: v1Tts({ concurrency: 2 }) }, streamPlayback: true, streamPlayer,
    plan: { lines, spans: [], sourceKey: 'stream-order' },
    openSource: async () => source(lines, 8, { slice: async start => ({ blob: new Blob([String(start)]) }) }),
    voiceRef: async b => b,
    synthesizeTts: async (_, text) => { requests.push(text); await gates[text].promise; return { blob }; },
  });
  try {
    await until(() => requests.length === 2);
    gates['译文1'].release();
    await sleep(150);
    assert.deepEqual(enqueued, [], 'line 1 waits behind unfinished line 0');
    assert(!s.events.some(e => e.type === 'dub_complete'), 'no completion while a worker is active');
    gates['译文0'].release();
    await until(() => enqueued.length === 2);
    assert.deepEqual(enqueued, ['o0', 'o1'], 'enqueued strictly in dispatch order');
    await until(() => s.events.some(e => e.type === 'dub_complete'));
  } finally { gates['译文0'].release(); gates['译文1'].release(); await s.stop(); }
}
console.log('PASS parallel reference extraction/uploads, bounded next-line prefetch, ordered TTS, exact voice/emotion, bounded concurrent pool');
