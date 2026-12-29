import assert from 'node:assert/strict';
import {
  createOpenAiRealtimeAdapter,
  resolveOpenAiRealtimeUrl,
} from '../lib/realtime/openai-realtime.js';
import {
  createGeminiLiveAdapter,
  resamplePcm16,
  resolveGeminiLiveUrl,
} from '../lib/realtime/gemini-live.js';
import {
  createRealtimeVoiceBridge,
  resolveRealtimeProvider,
} from '../lib/realtime/bridge.js';

const OPENAI_MODEL = 'gpt-4o-realtime-preview';
const GEMINI_MODEL = 'gemini-2.0-flash-live-001';
const OPENAI_KEY = 'sk-test-openai';
const GEMINI_KEY = 'test-gemini-key';
const TOOL_KEYS = new Set([
  'tools',
  'tool_choice',
  'functions',
  'functionDeclarations',
  'function_declarations',
]);

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function until(fn, timeoutMs = 2000, label = 'condition') {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await fn()) return;
    await sleep(10);
  }
  throw new Error(`timeout waiting for ${label}`);
}

function pcmFixture(n) {
  const samples = new Int16Array(n);
  for (let i = 0; i < n; i += 1) samples[i] = ((i * 17) % 2000) - 1000;
  return samples;
}

function decodeBase64(b64) {
  return Buffer.from(String(b64 || ''), 'base64');
}

function walkKeys(value, visit) {
  if (!value || typeof value !== 'object') return;
  if (Array.isArray(value)) {
    for (const item of value) walkKeys(item, visit);
    return;
  }
  for (const [key, child] of Object.entries(value)) {
    visit(key, child);
    walkKeys(child, visit);
  }
}

function findDeep(value, key) {
  if (!value || typeof value !== 'object') return undefined;
  if (!Array.isArray(value) && Object.prototype.hasOwnProperty.call(value, key)) {
    return value[key];
  }
  const items = Array.isArray(value) ? value : Object.values(value);
  for (const child of items) {
    const found = findDeep(child, key);
    if (found !== undefined) return found;
  }
  return undefined;
}

function assertNoToolsOnWire(payloads, label) {
  for (const payload of payloads) {
    walkKeys(payload, (key) => {
      assert.equal(TOOL_KEYS.has(key), false, `${label} must not put ${key} on the wire`);
    });
  }
}

function assertNoPrivate100Host(url, label) {
  const parsed = new URL(url);
  assert.equal(
    /^100\./.test(parsed.hostname),
    false,
    `${label} default URL must not use a 100.x host`,
  );
}

function eventText(ev) {
  return String(ev?.text ?? ev?.delta ?? ev?.transcript ?? '');
}

class MockWebSocket {
  static CONNECTING = 0;
  static OPEN = 1;
  static CLOSING = 2;
  static CLOSED = 3;
  static instances = [];

  constructor(url, protocols) {
    this.url = url;
    this.protocols = protocols;
    this.readyState = MockWebSocket.CONNECTING;
    this.sent = [];
    this.rawSent = [];
    this.binaryType = 'blob';
    this.CONNECTING = MockWebSocket.CONNECTING;
    this.OPEN = MockWebSocket.OPEN;
    this.CLOSING = MockWebSocket.CLOSING;
    this.CLOSED = MockWebSocket.CLOSED;
    this.onopen = null;
    this.onmessage = null;
    this.onerror = null;
    this.onclose = null;
    this._listeners = { open: [], message: [], error: [], close: [] };
    MockWebSocket.instances.push(this);
    queueMicrotask(() => this.open());
  }

  addEventListener(type, handler) {
    if (!this._listeners[type]) this._listeners[type] = [];
    this._listeners[type].push(handler);
  }

  removeEventListener(type, handler) {
    const list = this._listeners[type];
    if (!list) return;
    this._listeners[type] = list.filter((fn) => fn !== handler);
  }

  _dispatch(type, event) {
    const prop = this[`on${type}`];
    if (typeof prop === 'function') prop.call(this, event);
    for (const handler of this._listeners[type] || []) handler.call(this, event);
  }

  send(data) {
    const text = typeof data === 'string' ? data : String(data);
    this.rawSent.push(text);
    try {
      this.sent.push(JSON.parse(text));
    } catch {
      this.sent.push(text);
    }
  }

  open() {
    if (this.readyState !== MockWebSocket.CONNECTING) return;
    this.readyState = MockWebSocket.OPEN;
    this._dispatch('open', { type: 'open', target: this });
  }

  emit(obj) {
    this._dispatch('message', { type: 'message', data: JSON.stringify(obj), target: this });
  }

  close() {
    if (this.readyState === MockWebSocket.CLOSED) return;
    this.readyState = MockWebSocket.CLOSED;
    this._dispatch('close', {
      type: 'close',
      code: 1000,
      reason: '',
      wasClean: true,
      target: this,
    });
  }
}

function resetSockets() {
  MockWebSocket.instances = [];
}

function lastSocket() {
  return MockWebSocket.instances.at(-1);
}

function collectEvents() {
  const events = [];
  return {
    events,
    onEvent(ev) {
      events.push(ev);
    },
  };
}

async function connectGemini(adapter) {
  let settled = false;
  const pending = adapter.connect().then(
    () => {
      settled = true;
    },
    (err) => {
      settled = err;
    },
  );
  await until(() => lastSocket()?.sent?.some((msg) => msg && msg.setup), 2000, 'gemini setup');
  assert.equal(settled, false, 'Gemini connect must wait for setupComplete');
  lastSocket().emit({ setupComplete: {} });
  await pending;
  if (settled !== true) throw settled instanceof Error ? settled : new Error('Gemini connect failed');
}

// 1. OpenAI URL default
{
  const url = resolveOpenAiRealtimeUrl({ model: OPENAI_MODEL });
  assert.ok(url.includes('wss://api.openai.com/v1/realtime'), 'OpenAI default URL host/path');
  assert.ok(/[?&]model=/.test(url), 'OpenAI default URL includes model query');
  assert.ok(url.includes(encodeURIComponent(OPENAI_MODEL)) || url.includes(OPENAI_MODEL));
  assertNoPrivate100Host(url, 'OpenAI');
  console.log('PASS OpenAI URL default contains wss://api.openai.com/v1/realtime and model query');
}

// 2. Gemini URL default
{
  const url = resolveGeminiLiveUrl({ apiKey: GEMINI_KEY });
  assert.ok(url.includes('BidiGenerateContent'), 'Gemini default URL contains BidiGenerateContent');
  assert.ok(url.includes(`key=${GEMINI_KEY}`) || url.includes(`key=${encodeURIComponent(GEMINI_KEY)}`));
  assertNoPrivate100Host(url, 'Gemini');
  console.log('PASS Gemini URL default contains BidiGenerateContent and key=');
}

// 3. resolveRealtimeProvider
{
  assert.equal(resolveRealtimeProvider({ provider: 'openai_realtime' }), 'openai_realtime');
  assert.equal(resolveRealtimeProvider({ provider: 'gemini_live' }), 'gemini_live');
  assert.equal(resolveRealtimeProvider({ provider: 'unknown-voice' }), null);
  assert.equal(resolveRealtimeProvider({}), null);
  console.log('PASS resolveRealtimeProvider openai_realtime / gemini_live / null');
}

// 4. OpenAI full lifecycle
{
  resetSockets();
  const { events, onEvent } = collectEvents();
  const adapter = createOpenAiRealtimeAdapter({
    url: resolveOpenAiRealtimeUrl({ model: OPENAI_MODEL }),
    apiKey: OPENAI_KEY,
    model: OPENAI_MODEL,
    transcriptionModel: 'gpt-4o-mini-transcribe',
    WebSocketImpl: MockWebSocket,
    onEvent,
  });
  await adapter.connect();
  const ws = lastSocket();
  assert.ok(ws, 'OpenAI adapter opened a mock socket');
  await until(() => ws.sent.some((msg) => msg?.type === 'session.update'), 2000, 'session.update');

  const update = ws.sent.find((msg) => msg?.type === 'session.update');
  const session = update.session || update;
  assert.deepEqual(session.modalities, ['text']);
  assert.equal(session.input_audio_format, 'pcm16');
  assert.ok(session.input_audio_transcription, 'session.update includes input_audio_transcription');
  const vad = session.turn_detection;
  assert.equal(vad.type, 'server_vad');
  assert.equal(vad.threshold, 0.55);
  assert.equal(vad.prefix_padding_ms, 250);
  assert.equal(vad.silence_duration_ms, 450);
  assertNoToolsOnWire(ws.sent, 'OpenAI session.update');

  const pcm = pcmFixture(240);
  adapter.pushAudio(pcm, 24000);
  const append = ws.sent.find((msg) => msg?.type === 'input_audio_buffer.append');
  assert.ok(append, 'pushAudio sends input_audio_buffer.append');
  assert.equal(typeof append.audio, 'string');
  assert.ok(append.audio.length > 0, 'append audio is base64');
  assert.equal(decodeBase64(append.audio).length, pcm.length * 2);

  ws.emit({ type: 'input_audio_buffer.speech_started' });
  await until(
    () => events.some((ev) => ev?.type === 'user_speech_started')
      && events.some((ev) => ev?.type === 'interrupted' && ev?.reason === 'barge_in'),
    2000,
    'speech_started events',
  );

  adapter.cancel();
  assert.ok(ws.sent.some((msg) => msg?.type === 'response.cancel'), 'cancel sends response.cancel');
  assert.ok(
    ws.sent.some((msg) => msg?.type === 'input_audio_buffer.clear'),
    'cancel sends input_audio_buffer.clear',
  );

  ws.emit({
    type: 'conversation.item.input_audio_transcription.completed',
    transcript: 'hello world',
  });
  await until(
    () => events.some((ev) => ev?.type === 'user_transcript_final' && eventText(ev).includes('hello world')),
    2000,
    'user_transcript_final',
  );

  ws.emit({ type: 'response.text.delta', delta: 'Hel' });
  ws.emit({ type: 'response.output_text.delta', delta: 'lo' });
  await until(
    () => events.filter((ev) => ev?.type === 'model_text_delta').length >= 2,
    2000,
    'model_text_delta',
  );
  const deltas = events.filter((ev) => ev?.type === 'model_text_delta').map(eventText).join('');
  assert.ok(deltas.includes('Hel') && deltas.includes('lo'));

  ws.emit({ type: 'response.done' });
  await until(() => events.some((ev) => ev?.type === 'turn_complete'), 2000, 'turn_complete');

  adapter.close();
  console.log('PASS OpenAI full lifecycle: session.update, audio, barge-in, cancel, transcript, deltas, turn_complete');
}

// 5. Gemini full lifecycle
{
  const src = pcmFixture(240);
  const resampled = resamplePcm16(src, 24000, 16000);
  assert.equal(resampled.length, Math.round(240 * 16000 / 24000));
  assert.equal(resampled.length, 160);
  console.log('PASS resamplePcm16 24k->16k: 240 samples -> 160');

  resetSockets();
  const { events, onEvent } = collectEvents();
  const adapter = createGeminiLiveAdapter({
    url: resolveGeminiLiveUrl({ apiKey: GEMINI_KEY }),
    apiKey: GEMINI_KEY,
    model: GEMINI_MODEL,
    resumeHandle: 'resume-old',
    WebSocketImpl: MockWebSocket,
    onEvent,
  });
  await connectGemini(adapter);
  const ws = lastSocket();
  const setupMsg = ws.sent.find((msg) => msg && msg.setup);
  assert.ok(setupMsg, 'Gemini connect sends setup');
  const setup = setupMsg.setup;
  const modelPath = String(setup.model || findDeep(setup, 'model') || '');
  assert.ok(modelPath.includes(`models/${GEMINI_MODEL}`) || modelPath === `models/${GEMINI_MODEL}`);
  const modalities = setup.generationConfig?.responseModalities
    || setup.responseModalities
    || findDeep(setup, 'responseModalities');
  assert.deepEqual(modalities, ['TEXT']);
  assert.ok(
    setup.inputAudioTranscription && typeof setup.inputAudioTranscription === 'object',
    'setup includes inputAudioTranscription {}',
  );
  assert.ok(
    setup.contextWindowCompression?.slidingWindow
      || findDeep(setup, 'slidingWindow') !== undefined,
    'setup includes contextWindowCompression.slidingWindow',
  );
  assert.ok(setup.sessionResumption !== undefined || findDeep(setupMsg, 'sessionResumption') !== undefined);
  assert.ok(JSON.stringify(setupMsg).includes('resume-old'), 'resumeHandle is sent in setup');
  assertNoToolsOnWire(ws.sent, 'Gemini setup');

  adapter.pushAudio(pcmFixture(240), 24000);
  const audioMsg = ws.sent.find((msg) => msg?.realtimeInput?.audio);
  assert.ok(audioMsg, 'pushAudio sends realtimeInput.audio');
  assert.equal(audioMsg.realtimeInput.audio.mimeType, 'audio/pcm;rate=16000');
  const decoded = decodeBase64(audioMsg.realtimeInput.audio.data);
  assert.equal(decoded.length, 160 * 2, '24k pushAudio is resampled to 16k before send');

  ws.emit({ serverContent: { interrupted: true } });
  await until(
    () => events.some((ev) => ev?.type === 'interrupted' && ev?.reason === 'barge_in'),
    2000,
    'gemini interrupted',
  );

  ws.emit({ serverContent: { inputTranscription: { text: 'hel' } } });
  await until(
    () => events.some((ev) => ev?.type === 'user_transcript_partial'),
    2000,
    'user_transcript_partial',
  );
  ws.emit({ serverContent: { inputTranscription: { text: 'hello', finished: true } } });
  await until(
    () => events.some((ev) => ev?.type === 'user_transcript_final'),
    2000,
    'user_transcript_final',
  );
  const partialIdx = events.findIndex((ev) => ev?.type === 'user_transcript_partial');
  const finalIdx = events.findIndex((ev) => ev?.type === 'user_transcript_final');
  assert.ok(partialIdx >= 0 && finalIdx > partialIdx, 'partial then final transcript');

  ws.emit({ sessionResumptionUpdate: { newHandle: 'handle-xyz', resumable: true } });
  await until(() => {
    const state = typeof adapter.getState === 'function' ? adapter.getState() : {};
    const handle = state.resumeHandle
      || (typeof adapter.getResumeHandle === 'function' ? adapter.getResumeHandle() : null);
    return handle === 'handle-xyz';
  }, 2000, 'resumeHandle persisted');

  ws.emit({ goAway: { timeLeft: '8s' } });
  await until(
    () => events.some((ev) => ev?.type === 'go_away' && ev?.timeLeft != null),
    2000,
    'go_away',
  );
  const goAway = events.find((ev) => ev?.type === 'go_away');
  assert.equal(goAway.timeLeft, '8s');

  ws.emit({ serverContent: { modelTurn: { parts: [{ text: 'Hi there' }] } } });
  await until(
    () => events.some((ev) => ev?.type === 'model_text_delta' && eventText(ev).includes('Hi there')),
    2000,
    'gemini model_text_delta',
  );
  ws.emit({ serverContent: { turnComplete: true } });
  await until(() => events.some((ev) => ev?.type === 'turn_complete'), 2000, 'gemini turn_complete');

  adapter.close();
  console.log('PASS Gemini full lifecycle: setup wait, resample, transcript, resume, goAway, deltas, turn_complete');
}

// 6. Bridge isBusy / queue / tools / teardown
{
  resetSockets();
  const openaiEvents = collectEvents();
  const openaiBridge = createRealtimeVoiceBridge({
    provider: 'openai_realtime',
    model: OPENAI_MODEL,
    apiKey: OPENAI_KEY,
    transcriptionModel: 'gpt-4o-mini-transcribe',
    WebSocketImpl: MockWebSocket,
    onEvent: openaiEvents.onEvent,
    tools: [{ type: 'function', name: 'lookup' }],
    tool_choice: 'auto',
    functions: [{ name: 'lookup' }],
    maxQueue: 4,
  });
  assert.equal(openaiBridge.isBusy(), false, 'isBusy false before connect');
  const subscribed = [];
  const unsubscribe = openaiBridge.onEvent((ev) => subscribed.push(ev));
  await openaiBridge.connect();
  assert.equal(openaiBridge.isBusy(), true, 'isBusy true after connect');
  const openaiWs = lastSocket();
  await until(() => openaiWs.sent.some((msg) => msg?.type === 'session.update'), 2000, 'bridge session.update');
  assertNoToolsOnWire(openaiWs.sent, 'OpenAI bridge');

  openaiBridge.pushAudio(pcmFixture(80), 24000);
  assert.ok(openaiWs.sent.some((msg) => msg?.type === 'input_audio_buffer.append'));

  openaiWs.emit({ type: 'input_audio_buffer.speech_started' });
  await until(
    () => openaiEvents.events.some((ev) => ev?.type === 'user_speech_started')
      && subscribed.some((ev) => ev?.type === 'interrupted' && ev?.reason === 'barge_in'),
    2000,
    'bridge onEvent subscribe',
  );

  openaiBridge.cancel();
  assert.ok(openaiWs.sent.some((msg) => msg?.type === 'response.cancel'));
  assert.ok(openaiWs.sent.some((msg) => msg?.type === 'input_audio_buffer.clear'));
  openaiBridge.close();
  assert.equal(openaiBridge.isBusy(), false, 'isBusy false after close');
  assert.doesNotThrow(() => openaiBridge.pushAudio(pcmFixture(16), 24000));
  unsubscribe();
  console.log('PASS bridge OpenAI isBusy, no tools on wire, cancel/close, pushAudio after close');

  resetSockets();
  const geminiBridge = createRealtimeVoiceBridge({
    provider: 'gemini_live',
    model: GEMINI_MODEL,
    apiKey: GEMINI_KEY,
    resumeHandle: 'resume-bridge',
    WebSocketImpl: MockWebSocket,
    tools: [{ functionDeclarations: [{ name: 'search' }] }],
    tool_choice: 'auto',
    functions: [{ name: 'search' }],
  });
  assert.equal(geminiBridge.isBusy(), false);
  let geminiSettled = false;
  const geminiConnecting = geminiBridge.connect().then(() => {
    geminiSettled = true;
  });
  await until(() => lastSocket()?.sent?.some((msg) => msg && msg.setup), 2000, 'bridge gemini setup');
  assert.equal(geminiSettled, false, 'bridge Gemini connect waits for setupComplete');
  lastSocket().emit({ setupComplete: {} });
  await geminiConnecting;
  assert.equal(geminiBridge.isBusy(), true);
  assertNoToolsOnWire(lastSocket().sent, 'Gemini bridge');
  lastSocket().emit({ sessionResumptionUpdate: { newHandle: 'bridge-handle', resumable: true } });
  await until(() => geminiBridge.getState()?.resumeHandle === 'bridge-handle', 2000, 'bridge resumeHandle');
  geminiBridge.cancel();
  geminiBridge.close();
  assert.equal(geminiBridge.isBusy(), false);
  assert.doesNotThrow(() => geminiBridge.pushAudio(pcmFixture(16), 24000));
  console.log('PASS bridge Gemini setupComplete gate, resumeHandle, no tools, teardown');
}

// 7. Redlines
{
  const openaiUrl = resolveOpenAiRealtimeUrl({});
  const geminiUrl = resolveGeminiLiveUrl({ apiKey: GEMINI_KEY });
  assertNoPrivate100Host(openaiUrl, 'OpenAI');
  assertNoPrivate100Host(geminiUrl, 'Gemini');
  assert.ok(openaiUrl.startsWith('wss://api.openai.com/'));
  assert.ok(geminiUrl.includes('BidiGenerateContent'));

  resetSockets();
  const bridge = createRealtimeVoiceBridge({
    provider: 'openai_realtime',
    model: OPENAI_MODEL,
    apiKey: OPENAI_KEY,
    WebSocketImpl: MockWebSocket,
    tools: [{ type: 'function', function: { name: 'danger' } }],
    tool_choice: 'required',
    functions: [{ name: 'danger' }],
  });
  await bridge.connect();
  assertNoToolsOnWire(lastSocket().sent, 'redline OpenAI');
  assertNoPrivate100Host(lastSocket().url, 'OpenAI socket');
  bridge.close();

  resetSockets();
  const gemini = createRealtimeVoiceBridge({
    provider: 'gemini_live',
    model: GEMINI_MODEL,
    apiKey: GEMINI_KEY,
    WebSocketImpl: MockWebSocket,
    tools: [{ functionDeclarations: [{ name: 'danger' }] }],
  });
  const connecting = gemini.connect();
  await until(() => lastSocket()?.sent?.some((msg) => msg && msg.setup), 2000, 'redline gemini setup');
  lastSocket().emit({ setupComplete: {} });
  await connecting;
  assertNoToolsOnWire(lastSocket().sent, 'redline Gemini');
  assertNoPrivate100Host(lastSocket().url, 'Gemini socket');
  gemini.close();
  console.log('PASS redlines: default URLs have no 100.x hosts and no tools on the wire');
}

console.log('PASS test_realtime_bridge.mjs');
