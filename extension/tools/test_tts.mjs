import assert from 'node:assert/strict';
import {
  synthesizeTts,
  waitGradioCall,
  testTts,
  ttsProtocol,
  ttsV1BaseUrl,
  ttsModelsUrl,
  ttsVoicesUrl,
  ttsSpeechUrl,
  durationFactorToSpeed,
  resolveSpeechSpeed,
  blobToDataUri,
  resolveEmoAlpha,
  resolveTtsConcurrency,
  TTS_EMO_WEIGHT,
  DEFAULT_TTS_V1_MODEL,
  DEFAULT_TTS_V1_CONSENT,
  DEFAULT_TTS_CONCURRENCY,
  DEFAULT_TTS_V1_CONCURRENCY,
  MAX_TTS_CONCURRENCY,
} from '../lib/tts.js';
import { ttsAudioIdentity } from '../lib/interpret-policy.js';
import { isTransientInterpretError } from '../lib/interpret-retry.js';

// Exercise the complete client exchange, including the Gradio 5.45 queue rule.
// A successful POST alone does not mean GET /call/{event_id} can read its queue.
const ref = { name: 'voice.wav', bytes: 4, buffer: new Uint8Array([1, 2, 3, 4]), type: 'audio/wav' };
function request(result) {
  const r = { result };
  queueMicrotask(() => r.onsuccess());
  return r;
}
globalThis.indexedDB = {
  open: () => request({ transaction: () => ({ objectStore: () => ({ get: () => request(ref) }) }) }),
};
const baseUrl = 'https://tts.example.test';
let uploads = 0;
const uploadedBytes = [];
let submission;
let failDownload = false;
let failQueue = false;
let wrapUpdate = true;
const audio = new Uint8Array([82, 73, 70, 70, 1, 2, 3, 4]);
globalThis.fetch = async (url, options = {}) => {
  const path = new URL(url).pathname;
  if (path === '/gradio_api/upload') {
    uploads++;
    assert(options.body.get('files') instanceof Blob);
    uploadedBytes.push([...new Uint8Array(await options.body.get('files').arrayBuffer())]);
    return Response.json(['/tmp/gradio/reference.wav']);
  }
  if (path === '/gradio_api/call/gen_single') {
    submission = JSON.parse(options.body);
    assert.equal(submission.data[1].path, '/tmp/gradio/reference.wav');
    return Response.json({ event_id: 'event-123' });
  }
  if (path === '/gradio_api/call/gen_single/event-123') {
    // Real server keys its queue by session_hash when supplied, but this GET
    // route looks it up by event_id. Reproduce the user's HTTP-200 SSE error.
    if (submission.session_hash || failQueue) {
      return new Response('event: error\ndata: "404: Not Found"\n\n');
    }
    const file = { path: '/tmp/output.wav', url: '/gradio_api/file=/tmp/output.wav' };
    const result = wrapUpdate ? { __type__: 'update', visible: true, value: file } : file;
    const event = `event: heartbeat\ndata: null\n\nevent: complete\ndata: ${JSON.stringify([result])}\n\n`;
    const bytes = new TextEncoder().encode(event);
    return new Response(new ReadableStream({ start(controller) {
      controller.enqueue(bytes.slice(0, 17));
      controller.enqueue(bytes.slice(17, 63));
      controller.enqueue(bytes.slice(63));
      controller.close();
    } }));
  }
  if (path === '/gradio_api/file=/tmp/output.wav') {
    return failDownload ? new Response('Not Found', { status: 404 }) : new Response(audio, { headers: { 'Content-Type': 'audio/wav' } });
  }
  throw new Error(`Unexpected route ${path}`);
};
const out = await synthesizeTts({ baseUrl }, '你好，这是同传测试。');
assert.equal(Object.hasOwn(submission, 'session_hash'), false);
assert.equal(submission.data.length, 26);
assert.deepEqual(new Uint8Array(await out.blob.arrayBuffer()), audio);
wrapUpdate = false;
await synthesizeTts({ baseUrl }, '这是第二段。');
assert.equal(uploads, 1, 'reference audio is reused across segments');
const beforeTemporary = uploads;
await synthesizeTts({ baseUrl }, '第一段临时参考', { referenceBlob: new Blob([new Uint8Array([7, 8])], { type: 'audio/wav' }) });
await synthesizeTts({ baseUrl }, '第二段临时参考', { referenceBlob: new Blob([new Uint8Array([9, 0])], { type: 'audio/wav' }) });
assert.equal(uploads, beforeTemporary + 2, 'same-size segment references never share an upload cache');
assert.deepEqual(uploadedBytes.slice(-2), [[7, 8], [9, 0]]);
await synthesizeTts({ baseUrl }, '仍然使用保存的音色');
assert.equal(uploads, beforeTemporary + 2, 'temporary references do not overwrite saved voice cache');
failDownload = true;
await assert.rejects(synthesizeTts({ baseUrl }, '下载测试'), /下载合成音频失败：404/);
failDownload = false;
failQueue = true;
await assert.rejects(synthesizeTts({ baseUrl }, '队列测试'), /配音生成失败：404: Not Found/);
console.log('ok tts: Gradio event queue, audio download, reference reuse, stage errors');

const routedFetch = globalThis.fetch;
for (const status of [401, 503]) {
  let submissions = 0;
  const previousUploads = uploads;
  globalThis.fetch = async (url, options) => {
    if (new URL(url).pathname === '/gradio_api/call/gen_single') {
      submissions++;
      return new Response('service error', { status });
    }
    return routedFetch(url, options);
  };
  await assert.rejects(synthesizeTts({ baseUrl }, '服务故障'), new RegExp(String(status)));
  assert.equal(submissions, 1, 'provider failures do not trigger nested submission retries');
  assert.equal(uploads, previousUploads, 'provider failures do not invalidate a saved voice reference');
}

// Real HTTP chunks need not line up with SSE boundaries or UTF-8 characters.
const file = [{ url: '/中文.wav' }];
for (const separator of ['\n', '\r\n']) {
  let cancelled = false;
  const text = `event: heartbeat${separator}data: null${separator}${separator}event: complete${separator}data: ${JSON.stringify(file)}`;
  globalThis.fetch = async () => new Response(new ReadableStream({
    start(controller) {
      for (const byte of new TextEncoder().encode(text)) controller.enqueue(new Uint8Array([byte]));
      controller.close();
    },
  }));
  assert.deepEqual(await waitGradioCall(baseUrl, 'gen_single', 'e'), file, 'EOF flushes a complete final event without a blank line');
  globalThis.fetch = async () => new Response(new ReadableStream({
    start(controller) { controller.enqueue(new TextEncoder().encode(text + separator + separator)); },
    cancel() { cancelled = true; },
  }));
  assert.deepEqual(await waitGradioCall(baseUrl, 'gen_single', 'e'), file);
  assert(cancelled, 'completed SSE releases an otherwise open connection');
}
for (const text of ['event: heartbeat\ndata: null\n\n', 'event: generating\ndata: ["partial.wav"]\n\n', 'event: complete\ndata: [{"url":"cut']) {
  globalThis.fetch = async () => new Response(text);
  await assert.rejects(waitGradioCall(baseUrl, 'gen_single', 'e'), /连接中断/);
}
console.log('PASS TTS stream: CRLF, split UTF-8, final event, early disconnect and connection release');

// Network failures identify the unreachable TTS endpoint and remain transient.
{
  globalThis.fetch = async () => { throw new TypeError('Failed to fetch'); };
  let caught;
  try {
    await synthesizeTts({ baseUrl }, '断连诊断');
  } catch (err) {
    caught = err;
  }
  assert(caught, 'network error should reject');
  assert.match(caught.message, /无法连接配音服务（https:\/\/tts\.example\.test）：Failed to fetch/);
  assert.equal(isTransientInterpretError(caught), true);
}

// A restarted Gradio server rejecting a pre-restart cached upload triggers one fresh re-upload.
{
  let callCount = 0;
  let reuploads = 0;
  const segRef = new Blob([new Uint8Array([1, 2, 3, 4])], { type: 'audio/wav' });
  globalThis.fetch = async (url, options = {}) => {
    const path = new URL(url).pathname;
    if (path === '/gradio_api/upload') {
      reuploads++;
      return Response.json([`/tmp/gradio/v${reuploads}.wav`]);
    }
    if (path === '/gradio_api/call/gen_single') {
      callCount++;
      const body = JSON.parse(options.body);
      if (callCount === 1) {
        return new Response(JSON.stringify({ detail: 'InvalidPathError: Cannot move /tmp/gradio/v1.wav because it was not uploaded by a user.' }), { status: 500 });
      }
      assert.equal(body.data[1].path, '/tmp/gradio/v2.wav');
      return Response.json({ event_id: 'event-reupload' });
    }
    if (path === '/gradio_api/call/gen_single/event-reupload') {
      return new Response(`event: complete\ndata: ${JSON.stringify([{ url: '/gradio_api/file=/tmp/out.wav' }])}\n\n`);
    }
    if (path === '/gradio_api/file=/tmp/out.wav') {
      return new Response(audio, { headers: { 'Content-Type': 'audio/wav' } });
    }
    throw new Error(`Unexpected route ${path}`);
  };
  const out2 = await synthesizeTts({ baseUrl }, '重启后重传参考音', { referenceBlob: segRef });
  assert.equal(reuploads, 2);
  assert.equal(callCount, 2);
  assert.deepEqual(new Uint8Array(await out2.blob.arrayBuffer()), audio);
}
console.log('PASS TTS diagnostics & post-restart reference re-upload');

const V1 = 'http://127.0.0.1:8022/v1';
function installRef(rec) {
  globalThis.indexedDB = {
    open: () => request({ transaction: () => ({ objectStore: () => ({ get: () => request(rec) }) }) }),
  };
}
function wavResponse() {
  return new Response(audio, { headers: { 'Content-Type': 'audio/wav' } });
}

assert.equal(DEFAULT_TTS_V1_MODEL, 'IndexTTS-2.5');
assert.equal(DEFAULT_TTS_V1_CONSENT, 'lei-internal-consent');
assert.equal(ttsProtocol({ protocol: 'openai-speech' }), 'openai-speech');
assert.equal(ttsProtocol({ protocol: 'v1-speech' }), 'openai-speech');
assert.equal(ttsProtocol({ preset: 'index-tts-v1', baseUrl: 'http://127.0.0.1:7860' }), 'openai-speech');
assert.equal(ttsProtocol({ preset: 'openai-tts' }), 'openai-speech');
for (const baseUrl of [
  'http://127.0.0.1:8022/v1',
  'http://127.0.0.1:8022/v1/',
  'http://127.0.0.1:8022/V1/audio',
  'http://127.0.0.1:8022/v1/audio/speech',
  'http://127.0.0.1:8022/v1/audio/voices/',
]) assert.equal(ttsProtocol({ baseUrl }), 'openai-speech', baseUrl);
assert.equal(ttsProtocol({ preset: 'index-tts', baseUrl: 'http://127.0.0.1:7860' }), 'gradio');
assert.equal(ttsProtocol({ baseUrl: 'https://tts.example.test' }), 'gradio');
assert.equal(ttsProtocol({ baseUrl: 'http://127.0.0.1:8022/v1/models' }), 'gradio');
assert.equal(ttsProtocol(null), 'gradio');

for (const [input, expected] of [
  ['', ''],
  ['   ', ''],
  ['http://127.0.0.1:8022/v1', 'http://127.0.0.1:8022/v1'],
  ['http://127.0.0.1:8022/v1/', 'http://127.0.0.1:8022/v1'],
  ['http://127.0.0.1:8022/v1/audio/speech', 'http://127.0.0.1:8022/v1'],
  ['http://127.0.0.1:8022/v1/audio/voices/', 'http://127.0.0.1:8022/v1'],
  ['http://127.0.0.1:8022/v1/models', 'http://127.0.0.1:8022/v1'],
  ['http://127.0.0.1:8022/v1/audio', 'http://127.0.0.1:8022/v1'],
  ['http://127.0.0.1:8022', 'http://127.0.0.1:8022/v1'],
  ['HTTP://127.0.0.1:8022/V1/AUDIO/SPEECH', 'HTTP://127.0.0.1:8022/V1'],
]) assert.equal(ttsV1BaseUrl(input), expected, input);
assert.equal(ttsModelsUrl(''), '');
assert.equal(ttsVoicesUrl(''), '');
assert.equal(ttsSpeechUrl(''), '');
assert.equal(ttsModelsUrl('http://127.0.0.1:8022'), 'http://127.0.0.1:8022/v1/models');
assert.equal(ttsVoicesUrl('http://127.0.0.1:8022/v1/audio/voices'), 'http://127.0.0.1:8022/v1/audio/voices');
assert.equal(ttsSpeechUrl('http://127.0.0.1:8022/v1/audio/speech/'), 'http://127.0.0.1:8022/v1/audio/speech');

assert.equal(durationFactorToSpeed(1.25), 0.8);
assert.equal(durationFactorToSpeed(0.8), 1.25);
assert.equal(durationFactorToSpeed(0.2), 4);
assert.equal(durationFactorToSpeed(10), 0.25);
assert.equal(durationFactorToSpeed(0), 1);
assert.equal(durationFactorToSpeed(-1), 1);
assert.equal(durationFactorToSpeed(Number.NaN), 1);
assert.equal(resolveSpeechSpeed({}, { durationFactor: 1.25 }), 0.8);
assert.equal(resolveSpeechSpeed({}, { durationFactor: 0.8 }), 1.25);
assert.equal(resolveSpeechSpeed({ durationFactor: 1.25 }, { speed: 1.5 }), 1.5);
assert.equal(resolveSpeechSpeed({ speed: 2 }, { durationFactor: 1.25 }), 0.8);
assert.equal(resolveSpeechSpeed({ speed: 1.5, durationFactor: 0.5 }), 1.5);
assert.equal(resolveSpeechSpeed({ durationFactor: 0.2 }), 4);
assert.equal(resolveSpeechSpeed({}, { speed: 9 }), 4);
assert.equal(resolveSpeechSpeed({}, { speed: 0.1 }), 0.25);
assert.equal(resolveSpeechSpeed({}, { speed: 1.2346 }), 1.235);
assert.equal(resolveSpeechSpeed({}), 1);
assert.equal(resolveSpeechSpeed({ speed: 0, durationFactor: 1.25 }), 0.8);
console.log('PASS TTS /v1 protocol, URL normalization and speed inversion');

{
  let seenUrl = '';
  let seenAuth;
  globalThis.fetch = async (url, options = {}) => {
    seenUrl = url;
    seenAuth = options.headers?.Authorization;
    return Response.json({ data: [{ id: 'IndexTTS-2.5' }, { id: 'other' }, { id: 'third' }, { id: 'fourth' }] });
  };
  const ok = await testTts({ baseUrl: `${V1}/`, apiKey: 'secret', model: 'IndexTTS-2.5' });
  assert.equal(seenUrl, `${V1}/models`);
  assert.equal(seenAuth, 'Bearer secret');
  assert.equal(ok.ok, true);
  assert.equal(typeof ok.ms, 'number');
  assert.deepEqual(ok.models, ['IndexTTS-2.5', 'other', 'third', 'fourth']);
  assert.equal(ok.note, 'IndexTTS-2.5, other, third');

  seenAuth = 'unset';
  globalThis.fetch = async (_url, options = {}) => {
    seenAuth = options.headers?.Authorization;
    return Response.json({ data: ['IndexTTS-2.5'] });
  };
  const plain = await testTts({ baseUrl: V1 });
  assert.equal(seenAuth, undefined);
  assert.deepEqual(plain.models, ['IndexTTS-2.5']);

  globalThis.fetch = async () => Response.json({ data: [{ id: 'IndexTTS-2.5' }, { id: 'other' }] });
  await assert.rejects(testTts({ baseUrl: V1, model: ' missing-model ' }), (err) => {
    assert.equal(err.message, '配音服务在线，但未找到模型「missing-model」（可用：IndexTTS-2.5、other）。');
    return true;
  });
  globalThis.fetch = async () => Response.json({ data: [] });
  const emptyModels = await testTts({ baseUrl: V1, model: 'IndexTTS-2.5' });
  assert.deepEqual(emptyModels.models, []);
  assert.equal(emptyModels.note, '');
  globalThis.fetch = async () => Response.json({ data: { id: 'IndexTTS-2.5' } });
  await assert.rejects(testTts({ baseUrl: V1 }), (err) => {
    assert.equal(err.message, '配音服务返回格式无效，未找到 /v1/models 列表。');
    return true;
  });
  globalThis.fetch = async () => Response.json({ error: { message: 'bad key', type: 'auth' } }, { status: 401 });
  await assert.rejects(testTts({ baseUrl: V1, apiKey: 'x' }), (err) => {
    assert.equal(err.message, '401 bad key');
    assert.equal(err.message.includes('[object Object]'), false);
    return true;
  });
  globalThis.fetch = async () => Response.json({ error: 'plain failure' }, { status: 500 });
  await assert.rejects(testTts({ baseUrl: V1 }), /500 plain failure/);
  globalThis.fetch = async () => Response.json({ detail: 'nope' }, { status: 422 });
  await assert.rejects(testTts({ baseUrl: V1 }), /422 nope/);
  await assert.rejects(testTts({ protocol: 'openai-speech', baseUrl: '  ' }), /未配置配音 base_url/);

  globalThis.fetch = async (url) => {
    assert.equal(new URL(url).pathname, '/gradio_api/info');
    return Response.json({ named_endpoints: { '/gen_single': {} } });
  };
  const gradio = await testTts({ baseUrl: 'https://tts.example.test' });
  assert.equal(gradio.ok, true);
  assert.equal(gradio.models, undefined);
}
console.log('PASS TTS /v1 models probe and Gradio probe');

{
  let voicePosts = 0;
  const speeches = [];
  globalThis.fetch = async (url, options = {}) => {
    const path = new URL(url).pathname;
    if (path === '/v1/audio/voices') {
      voicePosts += 1;
      const form = options.body;
      assert.equal(options.headers.Authorization, 'Bearer sk-test');
      assert.equal(form.get('consent'), 'user-ok');
      assert.match(String(form.get('name')), /^pl_ref_[0-9a-z]+$/);
      assert.notEqual(form.get('name'), 'demo_voice');
      assert.equal(form.get('speaker_description'), 'saved voice reference');
      const sample = form.get('audio_sample');
      assert.ok(sample instanceof Blob);
      assert.equal(sample.name, 'voice.wav');
      assert.deepEqual([...new Uint8Array(await sample.arrayBuffer())], [1, 2, 3, 4]);
      return Response.json({ voice: { name: form.get('name') } });
    }
    if (path === '/v1/audio/speech') {
      assert.equal(options.headers.Authorization, 'Bearer sk-test');
      assert.equal(options.headers['Content-Type'], 'application/json');
      speeches.push(JSON.parse(options.body));
      return wavResponse();
    }
    throw new Error(`Unexpected ${url}`);
  };
  const tts = {
    baseUrl: V1,
    preset: 'index-tts-v1',
    model: 'IndexTTS-2.5',
    lang: 'ZH',
    durationFactor: 1.25,
    apiKey: ' sk-test ',
    consent: ' user-ok ',
    voice: 'demo_voice',
  };
  const savedEmotion = new Blob(['emotion']);
  const first = await synthesizeTts(tts, '第一句', { emotionBlob: savedEmotion });
  const second = await synthesizeTts(tts, '第二句');
  assert.equal(voicePosts, 1, 'saved reference is uploaded once');
  assert.equal(speeches[0].voice, speeches[1].voice);
  assert.notEqual(speeches[0].voice, 'demo_voice');
  assert.equal(speeches[0].model, 'IndexTTS-2.5');
  assert.equal(speeches[0].input, '第一句');
  assert.equal(speeches[0].response_format, 'wav');
  assert.equal(speeches[0].speed, 0.8);
  assert.deepEqual(speeches[0].extra_params, {
    lang: 'zh',
    text_normalization: true,
    emo_audio: await blobToDataUri(savedEmotion),
    emo_alpha: TTS_EMO_WEIGHT,
  });
  assert.equal(Object.hasOwn(speeches[1].extra_params, 'emo_audio'), false);
  assert.equal(first.mime, 'audio/wav');
  assert.deepEqual(new Uint8Array(await second.blob.arrayBuffer()), audio);
  await synthesizeTts({ ...tts, textNormalization: false, lang: 'EN' }, 'Hello', { speed: 1.5, lang: 'JA' });
  assert.equal(voicePosts, 1);
  assert.equal(speeches.at(-1).speed, 1.5);
  assert.deepEqual(speeches.at(-1).extra_params, { lang: 'ja', text_normalization: false });
  await synthesizeTts({ ...tts, speed: 3, durationFactor: 2 }, '因子', { durationFactor: 0.8 });
  assert.equal(speeches.at(-1).speed, 1.25);
  await synthesizeTts({ ...tts, speed: 1.25, durationFactor: 0.5 }, '语速');
  assert.equal(speeches.at(-1).speed, 1.25);
  for (const [lang, expected] of [['EN', 'en'], ['AR', 'ar'], ['ES', 'es'], ['FR', 'zh']]) {
    await synthesizeTts(tts, lang, { lang });
    assert.equal(speeches.at(-1).extra_params.lang, expected);
  }
  assert.equal(voicePosts, 1);
}
console.log('PASS TTS /v1 saved reference upload once and speech body');

{
  let voicePosts = 0;
  const names = [];
  const usedVoices = [];
  globalThis.fetch = async (url, options = {}) => {
    const path = new URL(url).pathname;
    if (path.endsWith('/audio/voices')) {
      voicePosts += 1;
      const form = options.body;
      names.push(String(form.get('name')));
      assert.equal(form.get('consent'), DEFAULT_TTS_V1_CONSENT);
      assert.match(names.at(-1), /^pl_seg_\d+_[0-9a-z]+$/);
      assert.equal(form.get('speaker_description'), 'per-speaker reference');
      assert.equal(form.get('audio_sample').name, 'segment-ref.wav');
      return Response.json({ voice: { name: form.get('name') } });
    }
    if (path.endsWith('/audio/speech')) {
      usedVoices.push(JSON.parse(options.body).voice);
      return wavResponse();
    }
    throw new Error(`Unexpected ${url}`);
  };
  const tts = { baseUrl: V1, consent: '   ', voice: 'demo_voice' };
  const blobA = new Blob([new Uint8Array([1, 2])], { type: 'audio/wav' });
  const blobB = new Blob([new Uint8Array([3, 4])], { type: 'audio/wav' });
  await synthesizeTts(tts, '甲', { referenceBlob: blobA });
  await synthesizeTts(tts, '乙', { referenceBlob: blobA });
  await synthesizeTts(tts, '丙', { referenceBlob: blobB });
  assert.equal(voicePosts, 2, 'same-size speaker blobs do not share a cache');
  assert.equal(usedVoices[0], usedVoices[1]);
  assert.notEqual(usedVoices[0], usedVoices[2]);
  assert.deepEqual(names, [usedVoices[0], usedVoices[2]]);
  const postsBefore = voicePosts;
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  const shared = new Blob([new Uint8Array([7])], { type: 'audio/wav' });
  globalThis.fetch = async (url, options = {}) => {
    const path = new URL(url).pathname;
    if (path.endsWith('/audio/voices')) {
      voicePosts += 1;
      const name = options.body.get('name');
      await gate;
      return Response.json({ voice: { name } });
    }
    if (path.endsWith('/audio/speech')) return wavResponse();
    throw new Error(`Unexpected ${url}`);
  };
  const pending = [
    synthesizeTts(tts, '并一', { referenceBlob: shared }),
    synthesizeTts(tts, '并二', { referenceBlob: shared }),
  ];
  try {
    assert.equal(voicePosts, postsBefore + 1, 'in-flight speaker upload is shared');
    release();
    await Promise.all(pending);
    assert.equal(voicePosts, postsBefore + 1);
  } finally { release(); }
}
console.log('PASS TTS /v1 per-speaker cache and in-flight upload');

{
  const savedDb = globalThis.indexedDB;
  try {
    installRef(null);
    let voicePosts = 0;
    let speeches = 0;
    globalThis.fetch = async (url, options = {}) => {
      const path = new URL(url).pathname;
      if (path.endsWith('/audio/voices')) {
        voicePosts += 1;
        return Response.json({ voice: { name: options.body.get('name') } });
      }
      if (path.endsWith('/audio/speech')) {
        speeches += 1;
        const body = JSON.parse(options.body);
        assert.equal(body.voice, 'demo_voice');
        assert.equal(body.model, DEFAULT_TTS_V1_MODEL);
        if (speeches === 1) return wavResponse();
        return Response.json({ error: { message: "voice 'demo_voice' does not exist" } }, { status: 400 });
      }
      throw new Error(`Unexpected ${url}`);
    };
    const tts = { baseUrl: 'http://127.0.0.1:8023/v1', voice: 'demo_voice' };
    await synthesizeTts(tts, '预设音色');
    assert.equal(voicePosts, 0, 'server voice is used without uploading when no local ref exists');
    await assert.rejects(synthesizeTts(tts, '缺失预设'), /配音生成失败：400 voice 'demo_voice' does not exist/);
    assert.equal(voicePosts, 0);
    assert.equal(speeches, 2, 'missing server voice is not retried without a local sample');
    globalThis.fetch = async () => { throw new Error('should not fetch'); };
    await assert.rejects(synthesizeTts({ baseUrl: V1 }, '无音色'), /还没有参考音色。到设置上传一段 3–10 秒的 wav，或填写服务端已上传的音色名 voice。/);
    await assert.rejects(synthesizeTts({ baseUrl: V1, voice: 'demo_voice' }, ''), /没有可朗读的文本/);
    await assert.rejects(synthesizeTts({ baseUrl: V1, voice: 'demo_voice' }, '字'.repeat(501)), /500/);
    await assert.rejects(synthesizeTts({ protocol: 'openai-speech', baseUrl: ' ' }, 'hi'), /未配置配音/);
  } finally {
    globalThis.indexedDB = savedDb;
  }
}
console.log('PASS TTS /v1 static voice and validation');

{
  const host = 'http://127.0.0.1:8024/v1';
  let uploads = 0;
  let speeches = 0;
  const names = [];
  globalThis.fetch = async (url, options = {}) => {
    const path = new URL(url).pathname;
    if (path.endsWith('/audio/voices')) {
      uploads += 1;
      names.push(String(options.body.get('name')));
      return Response.json({ voice: { name: options.body.get('name') } });
    }
    if (path.endsWith('/audio/speech')) {
      speeches += 1;
      if (speeches === 1) return Response.json({ error: { message: "Voice 'saved' does not exist" } }, { status: 400 });
      assert.equal(JSON.parse(options.body).voice, names.at(-1));
      return wavResponse();
    }
    throw new Error(`Unexpected ${url}`);
  };
  await synthesizeTts({ baseUrl: host, preset: 'index-tts-v1', voice: 'demo_voice' }, '重启后保存音色');
  assert.equal(uploads, 2);
  assert.equal(speeches, 2);
  assert.equal(names[0], names[1]);
  assert.match(names[0], /^pl_ref_[0-9a-z]+$/);
  const warmed = uploads;
  globalThis.fetch = async (url) => {
    const path = new URL(url).pathname;
    if (path.endsWith('/audio/voices')) {
      uploads += 1;
      return Response.json({ voice: { name: 'should-not-upload' } });
    }
    if (path.endsWith('/audio/speech')) return wavResponse();
    throw new Error(`Unexpected ${url}`);
  };
  await synthesizeTts({ baseUrl: host }, '缓存仍在');
  assert.equal(uploads, warmed, 'recovered saved voice stays cached');
}
console.log('PASS TTS /v1 saved voice re-upload after restart');

{
  async function voiceOutage(status, message, { retry, blob }) {
    let uploads = 0;
    let speeches = 0;
    const names = [];
    globalThis.fetch = async (url, options = {}) => {
      const path = new URL(url).pathname;
      if (path.endsWith('/audio/voices')) {
        uploads += 1;
        names.push(String(options.body.get('name')));
        return Response.json({ voice: { name: options.body.get('name') } });
      }
      if (path.endsWith('/audio/speech')) {
        speeches += 1;
        if (speeches === 1) return Response.json({ error: { message } }, { status });
        return wavResponse();
      }
      throw new Error(`Unexpected ${url}`);
    };
    const run = synthesizeTts({ baseUrl: V1, voice: 'demo_voice' }, '故障', { referenceBlob: blob });
    if (retry) {
      await run;
      assert.equal(uploads, 2, message);
      assert.equal(speeches, 2, message);
      assert.equal(names[0], names[1], message);
    } else {
      await assert.rejects(run, new RegExp(String(status)));
      assert.equal(uploads, 1, message);
      assert.equal(speeches, 1, message);
      const kept = uploads;
      globalThis.fetch = async (url, options = {}) => {
        const path = new URL(url).pathname;
        if (path.endsWith('/audio/voices')) {
          uploads += 1;
          return Response.json({ voice: { name: options.body.get('name') } });
        }
        if (path.endsWith('/audio/speech')) return wavResponse();
        throw new Error(`Unexpected ${url}`);
      };
      await synthesizeTts({ baseUrl: V1 }, '缓存保留', { referenceBlob: blob });
      assert.equal(uploads, kept, `${message} keeps the speaker cache`);
    }
  }
  await voiceOutage(400, 'uploaded audio voice was removed', { retry: true, blob: new Blob([Uint8Array.of(11)], { type: 'audio/wav' }) });
  await voiceOutage(404, '参考音色已失效', { retry: true, blob: new Blob([Uint8Array.of(12)], { type: 'audio/wav' }) });
  await voiceOutage(400, "requires 'ref_audio'", { retry: true, blob: new Blob([Uint8Array.of(13)], { type: 'audio/wav' }) });
  await voiceOutage(400, 'invalid speed', { retry: false, blob: new Blob([Uint8Array.of(14)], { type: 'audio/wav' }) });
  await voiceOutage(401, 'voice not found', { retry: false, blob: new Blob([Uint8Array.of(15)], { type: 'audio/wav' }) });
  await voiceOutage(503, 'voice missing', { retry: false, blob: new Blob([Uint8Array.of(16)], { type: 'audio/wav' }) });

  let tries = 0;
  const speaker = new Blob([Uint8Array.of(9, 9)], { type: 'audio/wav' });
  globalThis.fetch = async (url, options = {}) => {
    const path = new URL(url).pathname;
    if (path.endsWith('/audio/voices')) {
      tries += 1;
      if (tries === 1) return Response.json({ error: { message: 'upload rejected', code: 'bad' } }, { status: 500 });
      return Response.json({ voice: { name: options.body.get('name') } });
    }
    if (path.endsWith('/audio/speech')) return wavResponse();
    throw new Error(`Unexpected ${url}`);
  };
  await assert.rejects(synthesizeTts({ baseUrl: V1 }, '失败', { referenceBlob: speaker }), (err) => {
    assert.match(err.message, /500 upload rejected/);
    assert.equal(err.message.includes('[object Object]'), false);
    return true;
  });
  await synthesizeTts({ baseUrl: V1 }, '重试', { referenceBlob: speaker });
  assert.equal(tries, 2, 'rejected speaker upload is not stuck in the cache');

  globalThis.fetch = async (url) => {
    if (new URL(url).pathname.endsWith('/audio/speech')) {
      return Response.json({ error: { message: 'quota exceeded', type: 'limit' } }, { status: 429 });
    }
    if (new URL(url).pathname.endsWith('/audio/voices')) return Response.json({ voice: { name: 'unused' } });
    throw new Error(url);
  };
  await assert.rejects(
    synthesizeTts({ baseUrl: 'http://127.0.0.1:8025/v1', voice: 'demo_voice' }, '配额', { referenceBlob: new Blob([Uint8Array.of(4)], { type: 'audio/wav' }) }),
    (err) => {
      assert.equal(err.message, '配音生成失败：429 quota exceeded');
      assert.equal(err.status, 429);
      assert.equal(err.message.includes('[object Object]'), false);
      return true;
    },
  );
}
console.log('PASS TTS /v1 restart retry, auth failures and nested errors');

function dataUriBytes(uri) {
  const payload = String(uri).slice(String(uri).indexOf(',') + 1);
  const binary = atob(payload);
  const out = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) out[i] = binary.charCodeAt(i);
  return out;
}

{
  const wav = new Uint8Array([82, 73, 70, 70, 0, 255, 128, 1]);
  const standard = await blobToDataUri(new Blob([wav], { type: 'audio/wav' }));
  assert.equal(standard.startsWith('data:audio/wav;base64,'), true);
  assert.deepEqual(dataUriBytes(standard), wav);

  const emptyType = await blobToDataUri(new Blob([Uint8Array.of(9, 8)], { type: '' }));
  assert.equal(emptyType.startsWith('data:audio/wav;base64,'), true);
  assert.deepEqual(dataUriBytes(emptyType), Uint8Array.of(9, 8));

  const codecs = await blobToDataUri(new Blob([Uint8Array.of(4)], { type: 'audio/wav;codecs=1' }));
  assert.equal(codecs.startsWith('data:audio/wav;base64,'), true);
  assert.equal(codecs.includes('codecs'), false);
  assert.deepEqual(dataUriBytes(codecs), Uint8Array.of(4));

  const big = new Uint8Array(70 * 1024 + 17);
  for (let i = 0; i < big.length; i += 1) big[i] = (i * 13 + 7) & 0xff;
  const bigUri = await blobToDataUri(new Blob([big], { type: 'audio/wav' }));
  assert.equal(bigUri.startsWith('data:audio/wav;base64,'), true);
  assert.deepEqual(dataUriBytes(bigUri), big);
}
console.log('PASS TTS blobToDataUri chunked base64');

{
  assert.equal(TTS_EMO_WEIGHT, 0.8);
  assert.equal(resolveEmoAlpha(undefined, undefined), TTS_EMO_WEIGHT);
  assert.equal(resolveEmoAlpha({}, undefined), 0.8);
  assert.equal(resolveEmoAlpha({ emoAlpha: 0.4 }, 0), 0);
  assert.equal(resolveEmoAlpha({}, 0), 0);
  assert.equal(resolveEmoAlpha({ emoAlpha: 0 }, undefined), 0);
  assert.equal(resolveEmoAlpha({}, 1.7), 1);
  assert.equal(resolveEmoAlpha({}, -0.4), 0);
  assert.equal(resolveEmoAlpha({ emoAlpha: 1.4 }, undefined), 1);
  assert.equal(resolveEmoAlpha({ emoAlpha: -2 }, null), 0);
  assert.equal(resolveEmoAlpha({ emoAlpha: 0.25 }, ''), 0.25);
  assert.equal(resolveEmoAlpha({ emoAlpha: 0.25 }, 0.9), 0.9);
  assert.equal(resolveEmoAlpha({ emoAlpha: 0.1 }, false), 0.1);
}
console.log('PASS TTS resolveEmoAlpha precedence and clamp');

{
  const host = 'http://127.0.0.1:8026/v1';
  let voicePosts = 0;
  const uploaded = [];
  const speeches = [];
  const speaker = new Blob([Uint8Array.of(30, 31, 32)], { type: 'audio/wav' });
  const line1 = new Blob(['line1'], { type: 'audio/wav' });
  const line2 = new Blob(['line2'], { type: 'audio/wav' });
  globalThis.fetch = async (url, options = {}) => {
    const path = new URL(url).pathname;
    if (path.endsWith('/audio/voices')) {
      voicePosts += 1;
      const sample = options.body.get('audio_sample');
      uploaded.push(new Uint8Array(await sample.arrayBuffer()));
      assert.equal(sample.name, 'segment-ref.wav');
      return Response.json({ voice: { name: options.body.get('name') } });
    }
    if (path.endsWith('/audio/speech')) {
      speeches.push(JSON.parse(options.body));
      return wavResponse();
    }
    throw new Error(`Unexpected ${url}`);
  };
  await synthesizeTts({ baseUrl: host, voice: 'demo_voice' }, '第一行', { referenceBlob: speaker, emotionBlob: line1 });
  await synthesizeTts({ baseUrl: host, voice: 'demo_voice' }, '第二行', { referenceBlob: speaker, emotionBlob: line2 });
  assert.equal(voicePosts, 1, 'speaker reference uploads once');
  assert.equal(uploaded.length, 1);
  assert.deepEqual(uploaded[0], Uint8Array.of(30, 31, 32));
  assert.deepEqual(dataUriBytes(speeches[0].extra_params.emo_audio), new TextEncoder().encode('line1'));
  assert.deepEqual(dataUriBytes(speeches[1].extra_params.emo_audio), new TextEncoder().encode('line2'));
  assert.equal(speeches[0].extra_params.emo_audio, await blobToDataUri(line1));
  assert.equal(speeches[1].extra_params.emo_audio, await blobToDataUri(line2));
  assert.equal(speeches[0].extra_params.emo_alpha, TTS_EMO_WEIGHT);
  assert.equal(speeches[1].extra_params.emo_alpha, TTS_EMO_WEIGHT);
  assert.equal(speeches[0].extra_params.emo_alpha, 0.8);
}
console.log('PASS TTS /v1 per-line emotion data URI without voice upload');

{
  const host = 'http://127.0.0.1:8027/v1';
  let voicePosts = 0;
  const speeches = [];
  const speaker = new Blob([Uint8Array.of(40)], { type: 'audio/wav' });
  globalThis.fetch = async (url, options = {}) => {
    const path = new URL(url).pathname;
    if (path.endsWith('/audio/voices')) {
      voicePosts += 1;
      return Response.json({ voice: { name: options.body.get('name') } });
    }
    if (path.endsWith('/audio/speech')) {
      speeches.push(JSON.parse(options.body));
      return wavResponse();
    }
    throw new Error(`Unexpected ${url}`);
  };
  const tts = { baseUrl: host, voice: 'demo_voice' };
  await synthesizeTts(tts, '省略', { referenceBlob: speaker });
  await synthesizeTts(tts, '空值', { referenceBlob: speaker, emotionBlob: null });
  await synthesizeTts(tts, '空字节', { referenceBlob: speaker, emotionBlob: new Blob([]) });
  assert.equal(voicePosts, 1);
  assert.equal(speeches.length, 3);
  for (const body of speeches) {
    assert.equal(Object.hasOwn(body.extra_params, 'emo_audio'), false);
    assert.equal(Object.hasOwn(body.extra_params, 'emo_alpha'), false);
    assert.deepEqual(Object.keys(body.extra_params).sort(), ['lang', 'text_normalization']);
  }
}
console.log('PASS TTS /v1 omits emotion fields when emotionBlob is missing or empty');

{
  const savedDb = globalThis.indexedDB;
  try {
    installRef(null);
    const host = 'http://127.0.0.1:8028/v1';
    let voicePosts = 0;
    const speeches = [];
    const emotion = new Blob(['static-emo'], { type: 'audio/wav' });
    globalThis.fetch = async (url, options = {}) => {
      const path = new URL(url).pathname;
      if (path.endsWith('/audio/voices')) {
        voicePosts += 1;
        return Response.json({ voice: { name: options.body.get('name') } });
      }
      if (path.endsWith('/audio/speech')) {
        speeches.push(JSON.parse(options.body));
        return wavResponse();
      }
      throw new Error(`Unexpected ${url}`);
    };
    const tts = { baseUrl: host, voice: 'static_voice', emoAlpha: 0.33 };
    await synthesizeTts(tts, '静态情绪', { emotionBlob: emotion });
    assert.equal(voicePosts, 0, 'static voice does not upload');
    assert.equal(speeches[0].voice, 'static_voice');
    assert.equal(speeches[0].extra_params.emo_audio, await blobToDataUri(emotion));
    assert.equal(speeches[0].extra_params.emo_alpha, 0.33);
    await synthesizeTts(tts, '显式零', { emotionBlob: emotion, emoAlpha: 0 });
    assert.equal(voicePosts, 0);
    assert.equal(speeches.at(-1).extra_params.emo_alpha, 0);
    assert.equal(speeches.at(-1).extra_params.emo_audio, speeches[0].extra_params.emo_audio);
    await synthesizeTts(tts, '显式覆盖', { emotionBlob: emotion, emoAlpha: 0.5 });
    assert.equal(speeches.at(-1).extra_params.emo_alpha, 0.5);
    globalThis.fetch = async () => { throw new Error('should not fetch'); };
    await assert.rejects(
      synthesizeTts({ baseUrl: host }, '无音色有情绪', { emotionBlob: emotion }),
      /还没有参考音色。到设置上传一段 3–10 秒的 wav，或填写服务端已上传的音色名 voice。/,
    );
  } finally {
    globalThis.indexedDB = savedDb;
  }
}
console.log('PASS TTS /v1 static voice emotion inline and missing-voice error');

{
  const host = 'http://127.0.0.1:8029/v1';
  let voicePosts = 0;
  const speeches = [];
  const speaker = new Blob([Uint8Array.of(50, 51)], { type: 'audio/wav' });
  const emotion = new Blob(['retry-emo'], { type: 'audio/wav' });
  let encodes = 0;
  const readBytes = emotion.arrayBuffer.bind(emotion);
  emotion.arrayBuffer = async () => {
    encodes += 1;
    return readBytes();
  };
  globalThis.fetch = async (url, options = {}) => {
    const path = new URL(url).pathname;
    if (path.endsWith('/audio/voices')) {
      voicePosts += 1;
      const sample = options.body.get('audio_sample');
      assert.deepEqual(new Uint8Array(await sample.arrayBuffer()), Uint8Array.of(50, 51));
      return Response.json({ voice: { name: options.body.get('name') } });
    }
    if (path.endsWith('/audio/speech')) {
      const body = JSON.parse(options.body);
      speeches.push(body);
      if (speeches.length === 1) {
        return Response.json({ error: { message: 'uploaded audio voice was removed' } }, { status: 400 });
      }
      return wavResponse();
    }
    throw new Error(`Unexpected ${url}`);
  };
  await synthesizeTts({ baseUrl: host, voice: 'demo_voice' }, '重启保留情绪', {
    referenceBlob: speaker,
    emotionBlob: emotion,
    emoAlpha: 0,
  });
  assert.equal(voicePosts, 2, 'speaker voice is re-uploaded once');
  assert.equal(speeches.length, 2);
  assert.equal(encodes, 1, 'emotion data URI is encoded once and reused on retry');
  const uri = await blobToDataUri(new Blob(['retry-emo'], { type: 'audio/wav' }));
  assert.equal(speeches[0].extra_params.emo_audio, uri);
  assert.equal(speeches[1].extra_params.emo_audio, uri);
  assert.equal(speeches[0].extra_params.emo_audio, speeches[1].extra_params.emo_audio);
  assert.equal(speeches[0].extra_params.emo_alpha, 0);
  assert.equal(speeches[1].extra_params.emo_alpha, 0);
  assert.deepEqual(dataUriBytes(speeches[1].extra_params.emo_audio), new TextEncoder().encode('retry-emo'));
}
console.log('PASS TTS /v1 restart recovery keeps emotion extra_params');

assert.equal(DEFAULT_TTS_CONCURRENCY, 1);
assert.equal(DEFAULT_TTS_V1_CONCURRENCY, 2);
assert.equal(MAX_TTS_CONCURRENCY, 4);
assert.equal(resolveTtsConcurrency({ preset: 'index-tts-v1' }), 2);
assert.equal(resolveTtsConcurrency({ baseUrl: 'http://127.0.0.1:8022/v1' }), 2);
assert.equal(resolveTtsConcurrency({ preset: 'index-tts', baseUrl: 'http://127.0.0.1:7860' }), 1);
assert.equal(resolveTtsConcurrency({ preset: 'cosyvoice', baseUrl: 'http://127.0.0.1:50000' }), 1);
assert.equal(resolveTtsConcurrency({ preset: 'custom', baseUrl: 'https://tts.example.test' }), 1);
assert.equal(resolveTtsConcurrency(null), 1);
for (const n of [1, 2, 3, 4]) {
  assert.equal(resolveTtsConcurrency({ preset: 'index-tts', concurrency: n }), n, `explicit ${n}`);
  assert.equal(resolveTtsConcurrency({ preset: 'index-tts-v1', concurrency: n }), n, `explicit v1 ${n}`);
}
assert.equal(resolveTtsConcurrency({ concurrency: 9 }), 4);
assert.equal(resolveTtsConcurrency({ baseUrl: 'http://127.0.0.1:8022/v1', concurrency: 9 }), 4);
assert.equal(resolveTtsConcurrency({ concurrency: 2.6 }), 3);
assert.equal(resolveTtsConcurrency({ baseUrl: 'http://127.0.0.1:8022/v1', concurrency: 2.6 }), 3);
for (const bad of [0, -1, '', null, true]) {
  assert.equal(resolveTtsConcurrency({ baseUrl: 'http://127.0.0.1:8022/v1', concurrency: bad }), 2, `v1 fallback ${String(bad)}`);
  assert.equal(resolveTtsConcurrency({ preset: 'index-tts', concurrency: bad }), 1, `gradio fallback ${String(bad)}`);
}
const identityBase = {
  preset: 'index-tts-v1',
  baseUrl: 'http://127.0.0.1:8022/v1',
  model: 'IndexTTS-2.5',
  voice: 'narrator',
  speed: 1.25,
  lang: 'ZH',
  apiKey: 'secret',
  bufferSegments: 5,
};
const stripped = ttsAudioIdentity({ ...identityBase, concurrency: 4 });
assert.equal(Object.hasOwn(stripped, 'concurrency'), false);
assert.equal(Object.hasOwn(stripped, 'apiKey'), false);
assert.deepEqual(stripped, ttsAudioIdentity(identityBase));
assert.deepEqual(stripped, ttsAudioIdentity({ ...identityBase, concurrency: 1 }));
assert.equal(stripped.model, 'IndexTTS-2.5');
assert.equal(stripped.speed, 1.25);
console.log('PASS TTS concurrency defaults, clamp and cache-key strip');
