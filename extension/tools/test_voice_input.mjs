import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  VOICE_VAD_DEFAULTS, createVoiceInputVad, encodeVoiceWav, isVoiceFillerTranscript, requestMicStream, rmsDbfs,
} from '../lib/voice-input.js';
import { createVoiceReplyController } from '../lib/voice-reply.js';
import { createVoiceSession } from '../lib/voice-session.js';

const frameMs = 30;
const samplesPerFrame = VOICE_VAD_DEFAULTS.sampleRate * frameMs / 1000;
const voiced = new Float32Array(samplesPerFrame).fill(0.08);
const silent = new Float32Array(samplesPerFrame);
const echo = new Float32Array(samplesPerFrame).fill(10 ** (-27 / 20));
const withoutAec = { isTtsSpeaking: true, hasHardwareAec: false };
const asr = { baseUrl: 'https://asr.test/v1', model: 'test-model' };
const getSettings = () => ({ asr });
const transcription = (text) => [{ start: 0, text }];

function pushFrames(vad, samples, count, options = {}) {
  const events = [];
  for (let i = 0; i < count; i += 1) {
    events.push(...vad.pushFrame(samples, { durationMs: frameMs, ...options }));
  }
  return events;
}

function beginUtterance(session, samples = voiced) {
  for (let i = 0; i < 3; i += 1) session.pushAudioFrame(samples, { durationMs: frameMs });
}

function endUtterance(session) {
  for (let i = 0; i < 14; i += 1) session.pushAudioFrame(silent, { durationMs: frameMs });
  return session.pushAudioFrame(silent, { durationMs: frameMs });
}

async function readWav(wav) {
  const bytes = wav instanceof Blob ? new Uint8Array(await wav.arrayBuffer()) : wav;
  return new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
}

const signature = (wav, offset) => String.fromCharCode(...new Uint8Array(wav.buffer, wav.byteOffset + offset, 4));

function mockGlobal(t, name, value) {
  const existing = Object.getOwnPropertyDescriptor(globalThis, name);
  Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
  t.after(() => {
    if (existing) Object.defineProperty(globalThis, name, existing);
    else delete globalThis[name];
  });
}

test('RMS dBFS uses the same full-scale reference for float and PCM16 audio', () => {
  assert.equal(rmsDbfs(new Float32Array()), -120);
  assert.equal(rmsDbfs(silent), -120);
  assert.equal(rmsDbfs(Int16Array.of(-32768)), 0);
  assert(Math.abs(rmsDbfs(Float32Array.of(-0.5, 0.5)) - 20 * Math.log10(0.5)) < 1e-6);
  assert(Math.abs(rmsDbfs(Int16Array.of(-16384, 16384)) - 20 * Math.log10(0.5)) < 1e-6);
});

test('WAV stores a mono PCM16 header and the original signed samples in little endian', async () => {
  const samples = Int16Array.of(-32768, -42, 0, 32767);
  const wav = await readWav(encodeVoiceWav(samples));
  assert.equal(wav.byteLength, 44 + samples.byteLength);
  assert.equal(signature(wav, 0), 'RIFF');
  assert.equal(wav.getUint32(4, true), wav.byteLength - 8);
  assert.equal(signature(wav, 8), 'WAVE');
  assert.equal(signature(wav, 12), 'fmt ');
  assert.equal(wav.getUint32(16, true), 16);
  assert.equal(wav.getUint16(20, true), 1);
  assert.equal(wav.getUint16(22, true), 1);
  assert.equal(wav.getUint32(24, true), 16000);
  assert.equal(wav.getUint32(28, true), 32000);
  assert.equal(wav.getUint16(32, true), 2);
  assert.equal(wav.getUint16(34, true), 16);
  assert.equal(signature(wav, 36), 'data');
  assert.equal(wav.getUint32(40, true), samples.byteLength);
  assert.deepEqual(Array.from(samples, (_, i) => wav.getInt16(44 + i * 2, true)), Array.from(samples));
  assert.equal((await readWav(encodeVoiceWav(samples, 24000))).getUint32(24, true), 24000);
});

test('VAD needs 90 ms of continuous voice, preserves 240 ms of pre-roll, and ends at 450 ms of silence', () => {
  const vad = createVoiceInputVad();
  assert(Object.isFrozen(VOICE_VAD_DEFAULTS));
  assert.deepEqual(VOICE_VAD_DEFAULTS, {
    sampleRate: 16000, startMs: 90, hangoverMs: 450, speechDbfs: -38,
    echoGateBoostDb: 9, echoGateFloorDbfs: -26, preRollMs: 240, maxUtteranceMs: 30000,
  });

  assert.deepEqual(pushFrames(vad, voiced, 2), []);
  assert.deepEqual(pushFrames(vad, silent, 10), []);
  assert.deepEqual(pushFrames(vad, voiced, 2), []);
  const events = pushFrames(vad, voiced, 1);
  assert.deepEqual(events.map(({ kind }) => kind), ['speech_start']);
  const [start] = events;
  assert.equal(start.durationMs, 240);
  assert.equal(start.pcm.length, samplesPerFrame * 8);
  assert(start.pcm.subarray(0, samplesPerFrame * 5).every((sample) => sample === 0));
  assert(start.pcm.subarray(samplesPerFrame * 5).every((sample) => sample > 0));

  assert(pushFrames(vad, silent, 14).every(({ kind }) => kind === 'speech_chunk'));
  assert.deepEqual(pushFrames(vad, voiced, 1).map(({ kind }) => kind), ['speech_chunk']);
  assert(pushFrames(vad, silent, 14).every(({ kind }) => kind === 'speech_chunk'));
  const end = pushFrames(vad, silent, 1).at(-1);
  assert.equal(end.kind, 'speech_end');
  assert.equal(end.dbfs, -120);
  assert.deepEqual(vad.flush(), []);
});

test('VAD raises only the TTS entry threshold to -26 dBFS without hardware AEC', () => {
  const vad = createVoiceInputVad();
  assert.deepEqual(pushFrames(vad, echo, 8, withoutAec), [], '-27 dBFS exceeds the boost-only threshold');
  const louder = new Float32Array(samplesPerFrame).fill(10 ** (-25 / 20));
  assert.deepEqual(pushFrames(vad, louder, 2, withoutAec), []);
  assert.deepEqual(pushFrames(vad, louder, 1, withoutAec).map(({ kind }) => kind), ['speech_start']);
  assert(pushFrames(vad, echo, 15, withoutAec).every(({ kind }) => kind === 'speech_chunk'));
  assert.deepEqual(vad.flush().map(({ kind }) => kind), ['speech_end']);
  vad.reset();
  assert.deepEqual(pushFrames(vad, echo, 3, { ...withoutAec, hasHardwareAec: true }).map(({ kind }) => kind), ['speech_start']);
  vad.reset();
  assert.deepEqual(pushFrames(vad, echo, 3).map(({ kind }) => kind), ['speech_start']);
});

test('VAD caps sustained speech at maxUtteranceMs and reset discards active audio', () => {
  const vad = createVoiceInputVad({ maxUtteranceMs: 150 });
  assert.deepEqual(pushFrames(vad, voiced, 4).map(({ kind }) => kind), ['speech_start', 'speech_chunk']);
  const end = pushFrames(vad, voiced, 1).at(-1);
  assert.equal(end.kind, 'speech_end');
  assert.equal(end.durationMs, 150);
  assert.deepEqual(vad.flush(), []);
  assert.deepEqual(pushFrames(vad, voiced, 3).map(({ kind }) => kind), ['speech_start']);
  vad.reset();
  assert.deepEqual(vad.flush(), []);
  assert.deepEqual(pushFrames(vad, voiced, 2), []);
});

test('filler and Whisper hallucinations are rejected while short commands are preserved', () => {
  for (const text of ['', '嗯…', 'Um.', '……！？', '中文字幕由志愿者提供', 'Thank you for watching.']) {
    assert.equal(isVoiceFillerTranscript(text), true, text);
  }
  for (const text of ['停', '好的', 'No.', '打开设置', 'Stop scrolling']) {
    assert.equal(isVoiceFillerTranscript(text), false, text);
  }
});

test('mic requests explicit audio processing and exposes denied permission by code', async () => {
  const stream = {};
  assert.equal(await requestMicStream({ mediaDevices: {
    async getUserMedia(constraints) {
      assert.deepEqual(constraints, { audio: {
        echoCancellation: true, noiseSuppression: true, autoGainControl: true, channelCount: 1,
      } });
      return stream;
    },
  } }), stream);
  await assert.rejects(requestMicStream({ mediaDevices: {
    async getUserMedia() { throw new DOMException('Denied', 'NotAllowedError'); },
  } }), { code: 'MIC_PERMISSION_DENIED' });
});

test('running interpretation blocks both mic entry points before requesting capture', async () => {
  const session = createVoiceSession({ getSettings, isInterpretRunning: () => true,
    micStreamImpl: () => assert.fail('should not request mic while interpretation is active'),
  });
  assert.deepEqual(await session.start({ mode: 'hands_free' }), { ok: false, reason: 'interpret_active' });
  assert.deepEqual(await session.startPtt(), { ok: false, reason: 'interpret_active' });
  assert.equal(session.getState().active, false);
});

test('hands-free suppresses speaker echo, stops Chrome TTS at onset, and steers with the final transcript', async (t) => {
  const calls = [];
  const voiceReply = createVoiceReplyController({ enabled: true, ttsApi: {
    speak: () => calls.push('tts.speak'),
    stop: () => calls.push('tts.stop'),
  } });
  const session = createVoiceSession({ getSettings, voiceReply, captureMic: false, isBusy: () => true,
    onSoftPause: (paused) => calls.push(paused ? 'pause' : 'resume'),
    async transcribeImpl(model, wav, { signal, filename }) {
      calls.push('transcribe');
      assert.equal(model, asr);
      assert(wav instanceof Blob);
      assert.equal(wav.type, 'audio/wav');
      assert.equal(signature(await readWav(wav), 0), 'RIFF');
      assert.equal(filename, 'voice-input.wav');
      assert.equal(signal.aborted, false);
      return transcription('Scroll to the bottom');
    },
    onSteer: (text) => calls.push(['steer', text]),
    onSendPrompt: () => assert.fail('busy session supports steering'),
    onAbortAndWaitIdle: () => assert.fail('busy session supports steering'),
  });
  t.after(() => session.stop());
  assert.equal((await session.start({ mode: 'hands_free' })).ok, true);
  voiceReply.speak('Opening settings');
  beginUtterance(session, echo);
  assert.deepEqual(calls, ['tts.speak']);
  assert.equal(voiceReply.speaking, true);
  beginUtterance(session);
  assert.deepEqual(calls, ['tts.speak', 'tts.stop', 'pause']);
  assert.equal(voiceReply.speaking, false);
  assert.equal(session.getState().bargeInPending, true);
  await endUtterance(session);
  assert.deepEqual(calls, ['tts.speak', 'tts.stop', 'pause', 'transcribe', ['steer', 'Scroll to the bottom'], 'resume']);
  assert.equal(session.getState().active, true);
  assert.equal(session.getState().bargeInPending, false);
});

test('busy hands-free without steering stops speech and waits for abort to reach idle before dispatch', async (t) => {
  const calls = [];
  const idle = Promise.withResolvers();
  let busy = true;
  const session = createVoiceSession({ getSettings, captureMic: false, isBusy: () => busy,
    voiceReply: { stop: () => calls.push('stop') },
    async onAbortAndWaitIdle() {
      calls.push('abort');
      await idle.promise;
      busy = false;
      calls.push('idle');
    },
    transcribeImpl: async () => {
      calls.push('transcribe');
      return transcription('Open the history');
    },
    onSendPrompt: (text) => calls.push(['send', text]),
  });
  t.after(() => session.stop());
  assert.equal((await session.start({ mode: 'hands_free' })).ok, true);
  beginUtterance(session);
  assert.deepEqual(calls, ['stop', 'abort']);
  const complete = endUtterance(session);
  assert.deepEqual(calls, ['stop', 'abort']);
  idle.resolve();
  await complete;
  assert.deepEqual(calls, ['stop', 'abort', 'idle', 'transcribe', ['send', 'Open the history']]);
  assert.equal(session.getState().active, true);
});

test('PTT uses explicit release and can fill a draft while filtering filler from dispatch', async (t) => {
  const calls = [];
  let text = '打开设置';
  const session = createVoiceSession({ getSettings, captureMic: false,
    transcribeImpl: async () => {
      calls.push('transcribe');
      return transcription(text);
    },
    onFillDraft: (draft) => calls.push(['draft', draft]),
    onSendPrompt: (prompt) => calls.push(['send', prompt]),
  });
  t.after(() => session.stop());
  assert.equal((await session.startPtt({ autoSend: false })).ok, true);
  session.pushAudioFrame(voiced, { durationMs: frameMs });
  for (let i = 0; i < 15; i += 1) session.pushAudioFrame(silent, { durationMs: frameMs });
  assert.deepEqual(calls, []);
  await session.stopPtt();
  assert.deepEqual(calls, ['transcribe', ['draft', '打开设置']]);
  text = 'Thank you for watching.';
  assert.equal((await session.startPtt({ autoSend: true })).ok, true);
  beginUtterance(session);
  await session.stopPtt();
  assert.deepEqual(calls, ['transcribe', ['draft', '打开设置'], 'transcribe']);
});

test('PTT consumes mic worklet frames and closes capture synchronously on release', async (t) => {
  const calls = [];
  const track = new EventTarget();
  track.stop = () => calls.push('track.stop');
  const stream = { getTracks: () => [track], getAudioTracks: () => [track] };
  const port = { onmessage: null, close: () => calls.push('port.close') };
  const source = {
    connect(node) { assert.equal(node.port, port); },
    disconnect: () => calls.push('source.disconnect'),
  };
  const destination = {};
  mockGlobal(t, 'AudioContext', class {
    constructor({ sampleRate }) {
      assert.equal(sampleRate, 16000);
      this.sampleRate = sampleRate;
      this.state = 'running';
      this.destination = destination;
      this.audioWorklet = { addModule: async (url) => assert(new URL(url).pathname.endsWith('/voice-input.js')) };
    }
    createMediaStreamSource(input) {
      assert.equal(input, stream);
      return source;
    }
    async close() { calls.push('context.close'); }
  });
  mockGlobal(t, 'AudioWorkletNode', class extends EventTarget {
    constructor(context) {
      super();
      assert.equal(context.destination, destination);
      this.port = port;
    }
    connect(output) { assert.equal(output, destination); }
    disconnect() { calls.push('worklet.disconnect'); }
  });
  const session = createVoiceSession({ getSettings, vadOptions: { maxUtteranceMs: frameMs },
    micStreamImpl: async () => stream,
    transcribeImpl: async (_model, blob) => {
      const wav = await readWav(blob);
      assert.equal(wav.getUint32(40, true), samplesPerFrame * 2);
      assert(wav.getInt16(44, true) > 0);
      return transcription('Open settings');
    },
    onSendPrompt: (text) => calls.push(text),
  });
  t.after(() => session.stop());
  const started = await session.startPtt();
  assert.equal(started.ok, true, started.error?.message);
  port.onmessage({ data: voiced });
  port.onmessage({ data: voiced });
  assert.deepEqual(calls, [], 'PTT stays active through the capture cap until explicit release');
  const complete = session.stopPtt();
  assert.equal(port.onmessage, null);
  assert.deepEqual(calls, ['track.stop', 'port.close', 'worklet.disconnect', 'source.disconnect', 'context.close']);
  await complete;
  assert.equal(calls.at(-1), 'Open settings');
});

test('stopping while waiting for mic permission closes a stream granted after cancellation', async (t) => {
  const pending = Promise.withResolvers();
  let contexts = 0;
  let trackStops = 0;
  let micRequests = 0;
  mockGlobal(t, 'AudioContext', class {
    constructor() { contexts += 1; }
  });
  const session = createVoiceSession({ getSettings,
    micStreamImpl: () => {
      micRequests += 1;
      return pending.promise;
    },
  });
  const starting = session.start({ mode: 'hands_free' });
  assert.equal(micRequests, 1);
  session.stop();
  pending.resolve({ getTracks: () => [{ stop() { trackStops += 1; } }] });
  assert.deepEqual(await starting, { ok: false, reason: 'stopped' });
  assert.equal(trackStops, 1);
  assert.equal(contexts, 0);
  assert.equal(session.getState().active, false);
});

test('new speech aborts old ASR and ignores stale results even when ASR does not honor AbortSignal', { timeout: 1000 }, async (t) => {
  const prompts = [];
  const firstStarted = Promise.withResolvers();
  const firstResult = Promise.withResolvers();
  let requests = 0;
  const session = createVoiceSession({ getSettings, captureMic: false,
    transcribeImpl: async (_model, _wav, { signal }) => {
      requests += 1;
      if (requests === 1) {
        firstStarted.resolve(signal);
        return firstResult.promise;
      }
      return transcription('Open the new tab');
    },
    onSendPrompt: (text) => prompts.push(text),
  });
  t.after(() => session.stop());
  assert.equal((await session.start({ mode: 'hands_free' })).ok, true);
  beginUtterance(session);
  const stale = endUtterance(session);
  const oldSignal = await firstStarted.promise;
  const oldGeneration = session.getState().utteranceGen;
  beginUtterance(session);
  assert(session.getState().utteranceGen > oldGeneration);
  assert.equal(oldSignal.aborted, true);
  await endUtterance(session);
  firstResult.resolve(transcription('Open the old tab'));
  await stale;
  assert.deepEqual(prompts, ['Open the new tab']);
});

test('Chrome TTS is opt-in, speaks bounded plain text, and isolates stopped utterance callbacks', () => {
  const requests = [];
  const state = [];
  let stops = 0;
  const ttsApi = {
    speak: (text, options) => requests.push({ text, options }),
    stop: () => { stops += 1; },
  };
  const reply = createVoiceReplyController({ ttsApi, rate: 1.2, onSpeakingChange: (speaking) => state.push(speaking) });
  reply.speak('Text comes first');
  assert.equal(requests.length, 0);
  assert.equal(reply.speaking, false);
  reply.setEnabled(true);
  reply.speak('# **Open** [settings](https://example.test)\n\n    indentedCode();\n\n```js\nsecretCode();\n```');
  assert.equal(requests[0].text, 'Open settings');
  assert.equal(requests[0].options.rate, 1.2);
  assert.equal(reply.speaking, true);
  reply.stop();
  assert.equal(stops, 1);
  assert.equal(reply.speaking, false);
  requests[0].options.onEvent({ type: 'start' });
  assert.equal(reply.speaking, false);
  reply.speak('a'.repeat(500));
  assert.equal(requests[1].text.length, 420);
  requests[0].options.onEvent({ type: 'end' });
  assert.equal(reply.speaking, true);
  requests[1].options.onEvent({ type: 'end' });
  assert.equal(reply.speaking, false);
  assert.deepEqual(state, [true, false, true, false]);
});
