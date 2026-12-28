import assert from 'node:assert/strict';
import { applyOptionalLocalSettings, loadSettings, saveSettings, normalizeSettings, TTS_PRESETS } from '../lib/storage.js';
import { isJevConfigured, normalizeJevSettings, testJevConnection } from '../lib/jev.js';

// Use populated legacy settings, including disabled providers and optional fields.
const legacy = {
  text: { preset: 'custom', baseUrl: 'https://text.example/v1', apiKey: 'text-test', model: 'text-model', summaryInputTokens: 78000 },
  multimodal: { preset: 'custom', baseUrl: 'https://image.example/v1', apiKey: 'image-test', model: 'image-model' },
  multimodalSameAsText: false,
  textProviders: [
    { id: 'one', name: 'Primary', preset: 'custom', baseUrl: 'https://text.example/v1', apiKey: 'text-test', models: [{ id: 'text-model', enabled: true }, { id: 'hidden-model', enabled: false }] },
    { id: 'two', name: 'Secondary', preset: 'custom', baseUrl: 'http://localhost:8888/v1', apiKey: 'second-test', models: [{ id: 'other-model', enabled: true }] },
  ],
  textRef: { providerId: 'one', modelId: 'text-model' },
  asr: { preset: 'groq', baseUrl: 'https://asr.example/v1', apiKey: 'asr-test', model: 'whisper', language: 'en' },
  tts: { preset: 'index-tts', baseUrl: 'http://localhost:7860', lang: 'EN', durationFactor: 1.2, bufferSegments: 7, preparationVersion: 1, preparationMode: 'buffered', contextMode: 'sentence', translateAheadSeconds: 600, bufferSeconds: 45, playbackMode: 'stream', gapMs: 120, customOption: 'preserve' },
  langfuse: { enabled: true, baseUrl: 'https://trace.example', publicKey: 'public-test', secretKey: 'secret-test', environment: 'test', release: 'custom-release' },
  uiTheme: 'cyber', uiFont: 'xl', uiThemeColors: { cyber: { accent: '#aabbcc', 'danger-bg': '#221122' }, mint: { surface: '#ffffff' } },
  answerLanguage: 'page', nativeShell: false, hitlMode: 'strict', hitlTimeoutSeconds: 90,
  skillsEnabled: true, shareActiveTab: false, dailyNotesFolder: 'My Daily Notes',
  shortcuts: [{ id: 'custom-question', label: 'Review', prompt: 'Review this page' }],
  futureOption: { preserve: true },
};
let stored = { settings: structuredClone(legacy), libraryPath: '/example/Notes', skillPath: '/example/skills', unrelated: { preserved: true } };
globalThis.chrome = { storage: { local: {
  get: async () => structuredClone(stored),
  set: async value => { Object.assign(stored, structuredClone(value)); },
} } };
const loaded = await loadSettings();
assert.equal(loaded.jev.enabled, false, 'Existing users must not opt into JEV automatically');
for (const key of ['multimodal', 'asr', 'tts', 'langfuse', 'uiThemeColors', 'textRef', 'shortcuts', 'futureOption']) {
  assert.deepEqual(loaded[key], legacy[key], `${key} survives load`);
}
for (const provider of legacy.textProviders) {
  const actual = loaded.textProviders.find(item => item.id === provider.id);
  assert.equal(actual.apiKey, provider.apiKey);
  assert.deepEqual(actual.models.map(({ id, enabled }) => ({ id, enabled })), provider.models);
}
const before = structuredClone(loaded);
loaded.jev = { enabled: true, baseUrl: 'https://jev.example/v1/systemone', model: 'jev-latest', apiKey: 'jev-test', futurePolicy: { untouched: true } };
await saveSettings(loaded);
let after = await loadSettings();
const { jev, ...withoutJev } = after;
const { jev: initialJev, ...beforeWithoutJev } = before;
assert.deepEqual(withoutJev, beforeWithoutJev, 'Adding JEV must preserve every normalized legacy setting');
assert.deepEqual(jev, loaded.jev);
after.jev.enabled = false;
await saveSettings(after);
after = await loadSettings();
assert.deepEqual(after.jev, { ...jev, enabled: false }, 'Switching off retains credentials and unknown future fields');
assert.equal(stored.libraryPath, '/example/Notes');
assert.equal(stored.skillPath, '/example/skills');
assert.deepEqual(stored.unrelated, { preserved: true });
assert.equal(normalizeSettings({ jev: null }).jev.enabled, false);
assert.equal(normalizeJevSettings({ baseUrl: '', model: '', apiKey: '' }).baseUrl, '', 'An explicitly empty field must stay empty');

let request;
await testJevConnection(jev, { fetchImpl: async (url, options) => {
  request = { url, options };
  return { ok: true, json: async () => ({ answers: { ready: { noul: 0.95 } } }) };
} });
assert.equal(request.url, jev.baseUrl);
assert.equal(request.options.headers.Authorization, 'Bearer jev-test');
assert.equal(request.options.redirect, 'error');
const body = JSON.parse(request.options.body);
assert.equal(body.model, 'jev-latest');
assert.deepEqual(Object.keys(body.questions), ['ready']);
assert.equal(body.state, 'PageLens connection test. The status is ready.');
await assert.rejects(testJevConnection({ ...jev, apiKey: '' }, { fetchImpl: () => { throw Error('must not fetch'); } }), /请填写/);
await assert.rejects(testJevConnection({ ...jev, baseUrl: 'file:///tmp/test' }), /请填写/);
await assert.rejects(testJevConnection({ ...jev, baseUrl: 'https://user:password@example.com' }), /请填写/);
await assert.rejects(testJevConnection(jev, { fetchImpl: async () => ({ ok: false, status: 401 }) }), /HTTP 401/);
await assert.rejects(testJevConnection(jev, { fetchImpl: async () => ({ ok: true, json: async () => ({ choices: [] }) }) }), /结构化判断/);
await assert.rejects(
  testJevConnection(jev, { fetchImpl: async () => ({ ok: true, json: async () => ({ answers: { ready: { error: 'sk-secret-body' } } }) }) }),
  (err) => /结构化判断/.test(err.message) && /ready/.test(err.message) && !/sk-secret-body/.test(err.message),
);
await assert.rejects(
  testJevConnection(jev, { fetchImpl: async () => ({ ok: true, json: async () => ({ error: 'sk-secret-body' }) }) }),
  (err) => /结构化判断/.test(err.message) && !/sk-secret-body/.test(err.message),
);
await assert.rejects(testJevConnection(jev, { fetchImpl: async () => { throw new TypeError('network'); } }), /无法连接/);
await assert.rejects(testJevConnection(jev, { timeoutMs: 5, fetchImpl: async (_, { signal }) => new Promise((_, reject) => signal.addEventListener('abort', () => reject(new Error('aborted')))) }), /超时/);

// Tailscale CGNAT (100.64.0.0/10) & *.ts.net work without API key; out-of-range IPs still require API key.
for (const baseUrl of [
  'http://100.64.0.1:8023/v1/systemone',
  'http://100.100.100.100:8023/v1/systemone',
  'http://100.127.255.254:8023/v1/systemone',
  'http://demo.ts.net/v1/systemone',
]) {
  let tsReq;
  await testJevConnection({ enabled: true, baseUrl, model: 'mobius-1', apiKey: '' }, {
    fetchImpl: async (url, options) => {
      tsReq = { url, options };
      return { ok: true, json: async () => ({ answers: { ready: { noul: 0.99 } } }) };
    },
  });
  assert.equal(tsReq.url, baseUrl);
  assert.equal(tsReq.options.headers.Authorization, undefined);
  assert.equal(JSON.parse(tsReq.options.body).model, 'mobius-1');
}
for (const outside of ['http://100.63.255.254:8023/v1/systemone', 'http://100.128.0.1:8023/v1/systemone']) {
  await assert.rejects(
    testJevConnection({ enabled: true, baseUrl: outside, model: 'mobius-1', apiKey: '' }, {
      fetchImpl: () => { throw Error('must not fetch'); },
    }),
    /请填写/,
  );
}

// applyOptionalLocalSettings merges jev alongside asr/tts/langfuse and honors rev idempotency.
{
  const prevRuntime = globalThis.chrome.runtime;
  const prevFetch = globalThis.fetch;
  const overlay = {
    rev: 4,
    asr: { preset: 'v1-transcribe', baseUrl: 'http://100.64.0.2:8002', language: 'zh' },
    tts: { preset: 'index-tts-v1', baseUrl: 'http://100.64.0.1:8022/v1', model: 'IndexTTS-2.5' },
    jev: { enabled: true, baseUrl: 'http://100.64.0.1:8023/v1/systemone', model: 'mobius-1', apiKey: '' },
  };
  globalThis.chrome.runtime = { getURL: (p) => `chrome-extension://test/${p}` };
  globalThis.fetch = async () => ({ ok: true, json: async () => structuredClone(overlay) });
  try {
    const applied = await applyOptionalLocalSettings();
    assert.ok(applied, 'new rev should apply overlay');
    assert.equal(stored.plLocalApplied, 4);
    assert.equal(applied.jev.enabled, true);
    assert.equal(applied.jev.baseUrl, 'http://100.64.0.1:8023/v1/systemone');
    assert.equal(applied.jev.model, 'mobius-1');
    assert.equal(applied.jev.apiKey, '');
    assert.deepEqual(applied.jev.futurePolicy, { untouched: true }, 'existing unknown jev fields survive overlay');
    assert.equal(isJevConfigured(applied.jev), true);
    assert.equal(applied.asr.baseUrl, 'http://100.64.0.2:8002');
    assert.equal(applied.tts.baseUrl, 'http://100.64.0.1:8022/v1');

    // User manually disables JEV afterwards; re-running overlay at same rev must not overwrite.
    const disabled = await loadSettings();
    disabled.jev.enabled = false;
    await saveSettings(disabled);
    assert.equal(await applyOptionalLocalSettings(), null, 'same rev is a no-op');
    assert.equal((await loadSettings()).jev.enabled, false, 'manual toggle off is preserved');
  } finally {
    globalThis.chrome.runtime = prevRuntime;
    globalThis.fetch = prevFetch;
  }
}

const legacyTtsKeys = ['model', 'voice', 'speed', 'apiKey', 'consent', 'textNormalization', 'concurrency'];
for (const extra of legacyTtsKeys) {
  assert.equal(Object.hasOwn(loaded.tts, extra), false, `legacy Gradio tts has no ${extra}`);
}
assert.deepEqual(normalizeSettings({ tts: legacy.tts }).tts, legacy.tts, 'legacy Gradio tts round-trips without new keys');
assert.equal(normalizeSettings({}).tts.contextMode, 'sentence', 'default contextMode is sentence');
assert.equal(normalizeSettings({ tts: { contextMode: 'cue' } }).tts.contextMode, 'cue', 'explicit cue is preserved');
assert.equal(normalizeSettings({}).tts.playbackMode, 'sync', 'default playbackMode is sync');
assert.equal(normalizeSettings({ tts: { playbackMode: 'sync' } }).tts.playbackMode, 'sync');
assert.equal(normalizeSettings({ tts: { playbackMode: 'stream' } }).tts.playbackMode, 'stream');

const v1Preset = TTS_PRESETS.find((item) => item.id === 'index-tts-v1');
assert.equal(TTS_PRESETS[0].id, 'off');
assert.equal(TTS_PRESETS[1], v1Preset);
assert.deepEqual(v1Preset, {
  id: 'index-tts-v1',
  name: 'Index-TTS 2.5（OpenAI /v1）',
  baseUrl: 'http://127.0.0.1:8022/v1',
  model: 'IndexTTS-2.5',
});
assert.equal(TTS_PRESETS.find((item) => item.id === 'custom').name, '自定义（Gradio / OpenAI /v1）');

const v1Defaults = normalizeSettings({ tts: { preset: 'index-tts-v1', baseUrl: 'http://127.0.0.1:8022/v1' } }).tts;
assert.equal(v1Defaults.model, 'IndexTTS-2.5', 'index-tts-v1 defaults the model when omitted');
assert.equal(normalizeSettings({ tts: { preset: 'index-tts-v1', model: '' } }).tts.model, 'IndexTTS-2.5');
assert.equal(normalizeSettings({ tts: { preset: 'custom', model: '   ' } }).tts.model, '');
for (const extra of ['voice', 'speed', 'apiKey', 'consent', 'textNormalization', 'concurrency']) {
  assert.equal(Object.hasOwn(v1Defaults, extra), false, `omitted ${extra} stays absent`);
}

assert.equal(normalizeSettings({ tts: { speed: 0.1 } }).tts.speed, 0.25);
assert.equal(normalizeSettings({ tts: { speed: 0.25 } }).tts.speed, 0.25);
assert.equal(normalizeSettings({ tts: { speed: 4 } }).tts.speed, 4);
assert.equal(normalizeSettings({ tts: { speed: 8 } }).tts.speed, 4);
assert.equal(normalizeSettings({ tts: { speed: 1.2346 } }).tts.speed, 1.235);
assert.equal(normalizeSettings({ tts: { speed: 0 } }).tts.speed, 1);
assert.equal(normalizeSettings({ tts: { speed: -3 } }).tts.speed, 1);
assert.equal(normalizeSettings({ tts: { speed: 'fast' } }).tts.speed, 1);
assert.equal(Object.hasOwn(normalizeSettings({ tts: { preset: 'index-tts' } }).tts, 'speed'), false);
assert.equal(Object.hasOwn(normalizeSettings({ tts: { preset: 'index-tts-v1', speed: '' } }).tts, 'speed'), false);
assert.equal(Object.hasOwn(normalizeSettings({ tts: { preset: 'index-tts-v1', speed: null } }).tts, 'speed'), false);

const echoed = normalizeSettings({
  tts: {
    preset: 'index-tts-v1',
    baseUrl: 'http://127.0.0.1:8022/v1',
    model: ' IndexTTS-2.5 ',
    voice: ' 克隆音色 ',
    consent: ' user-ok ',
    apiKey: ' sk-local ',
    speed: 1.5,
    textNormalization: true,
  },
}).tts;
assert.equal(echoed.model, 'IndexTTS-2.5');
assert.equal(echoed.voice, '克隆音色');
assert.equal(echoed.consent, 'user-ok');
assert.equal(echoed.apiKey, 'sk-local');
assert.equal(echoed.speed, 1.5);
assert.equal(echoed.textNormalization, true);
assert.equal(normalizeSettings({ tts: { preset: 'index-tts', textNormalization: false } }).tts.textNormalization, false);
assert.equal(Object.hasOwn(normalizeSettings({ tts: { preset: 'index-tts', textNormalization: false } }).tts, 'model'), false);

assert.equal(Object.hasOwn(normalizeSettings({ tts: { preset: 'index-tts' } }).tts, 'concurrency'), false);
assert.equal(Object.hasOwn(normalizeSettings({ tts: { preset: 'index-tts-v1', baseUrl: 'http://127.0.0.1:8022/v1' } }).tts, 'concurrency'), false);
assert.equal(normalizeSettings({ tts: { concurrency: 2 } }).tts.concurrency, 2);
assert.equal(normalizeSettings({ tts: { concurrency: 8 } }).tts.concurrency, 4);
assert.equal(normalizeSettings({ tts: { concurrency: 2.6 } }).tts.concurrency, 3);
assert.equal(normalizeSettings({ tts: { concurrency: 1 } }).tts.concurrency, 1);
assert.equal(normalizeSettings({ tts: { concurrency: 4 } }).tts.concurrency, 4);
for (const bad of ['', null, 0, -1, 'fast', true]) {
  assert.equal(Object.hasOwn(normalizeSettings({ tts: { preset: 'index-tts', concurrency: bad } }).tts, 'concurrency'), false, `invalid concurrency deleted: ${String(bad)}`);
  assert.equal(Object.hasOwn(normalizeSettings({ tts: { preset: 'index-tts-v1', concurrency: bad } }).tts, 'concurrency'), false, `invalid v1 concurrency deleted: ${String(bad)}`);
}

console.log('Settings preservation, JEV round-trip and connection success/failure checks passed');
