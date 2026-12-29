import { isWhisperHallucination } from "./speech-quality.js";

export const VOICE_VAD_DEFAULTS = Object.freeze({
  sampleRate: 16000,
  startMs: 90,
  hangoverMs: 450,
  speechDbfs: -38,
  echoGateBoostDb: 9,
  echoGateFloorDbfs: -26,
  preRollMs: 240,
  maxUtteranceMs: 30000,
});

// Chrome MV3 loads this extension URL directly as a Web Audio module.
if (typeof globalThis.registerProcessor === "function" && typeof globalThis.AudioWorkletProcessor === "function") {
  globalThis.registerProcessor("pagelens-voice-input", class extends globalThis.AudioWorkletProcessor {
    process(inputs) {
      const channel = inputs[0]?.[0];
      if (channel?.length) {
        const frame = channel.slice();
        this.port.postMessage(frame, [frame.buffer]);
      }
      // The output remains silent. Only the microphone PCM goes to the session.
      return true;
    }
  });
}

// Fractional frame durations can accumulate small floating-point errors.
const DURATION_EPSILON_MS = 1e-6;

/** Accept signed Int16Array PCM or normalized floating-point samples. */
export function rmsDbfs(samples) {
  if (!samples?.length) return -120;
  let squares = 0;
  for (const sample of samples) squares += sample * sample;
  if (!(squares > 0)) return -120;
  const fullScale = samples instanceof Int16Array ? 32768 : 1;
  return 20 * Math.log10(Math.sqrt(squares / samples.length) / fullScale);
}

/** Encode already-quantized PCM16 samples as a little-endian mono WAV. */
export function encodeVoiceWav(int16Samples, sampleRate = 16000) {
  if (!Number.isInteger(sampleRate) || sampleRate <= 0 || sampleRate > 0x7fffffff) {
    throw new RangeError("Invalid WAV sample rate");
  }
  const dataBytes = int16Samples.length * 2;
  const wav = new Uint8Array(44 + dataBytes);
  const view = new DataView(wav.buffer);
  wav.set([82, 73, 70, 70], 0); // RIFF
  view.setUint32(4, 36 + dataBytes, true);
  wav.set([87, 65, 86, 69], 8); // WAVE
  wav.set([102, 109, 116, 32], 12); // fmt chunk
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true); // PCM
  view.setUint16(22, 1, true); // Mono
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, sampleRate * 2, true);
  view.setUint16(32, 2, true); // Block alignment
  view.setUint16(34, 16, true);
  wav.set([100, 97, 116, 97], 36); // data
  view.setUint32(40, dataBytes, true);
  for (let i = 0; i < int16Samples.length; i++) view.setInt16(44 + i * 2, int16Samples[i], true);
  return wav;
}

function copyPcm16(samples, count = samples.length) {
  if (samples instanceof Int16Array) return samples.slice(0, count);
  const pcm = new Int16Array(count);
  for (let i = 0; i < count; i++) {
    const sample = Math.max(-1, Math.min(1, samples[i]));
    pcm[i] = Math.round(sample * (sample < 0 ? 32768 : 32767));
  }
  return pcm;
}

/** Start and chunk events carry disjoint PCM16. End events report total duration. */
export function createVoiceInputVad(opts = {}) {
  const {
    sampleRate, startMs, hangoverMs, speechDbfs, echoGateBoostDb, echoGateFloorDbfs,
    preRollMs, maxUtteranceMs,
  } = { ...VOICE_VAD_DEFAULTS, ...opts };
  if (![startMs, hangoverMs, preRollMs].every((ms) => Number.isFinite(ms) && ms >= 0)
      || !Number.isFinite(maxUtteranceMs) || maxUtteranceMs <= 0
      || !Number.isFinite(sampleRate) || sampleRate <= 0) {
    throw new RangeError("Invalid voice VAD timing or sample rate");
  }
  const echoThreshold = Math.max(speechDbfs + echoGateBoostDb, echoGateFloorDbfs);
  let pending = [];
  let pendingMs = 0;
  let voicedMs = 0;
  let silenceMs = 0;
  let utteranceMs = 0;
  let lastDbfs = -120;
  let inSpeech = false;

  function clearPending() {
    pending = [];
    pendingMs = 0;
    voicedMs = 0;
  }

  function reset() {
    clearPending();
    inSpeech = false;
    silenceMs = 0;
    utteranceMs = 0;
    lastDbfs = -120;
    return [];
  }

  function flush() {
    const events = inSpeech ? [{ kind: "speech_end", durationMs: utteranceMs, dbfs: lastDbfs }] : [];
    reset();
    return events;
  }

  function trimPreRoll(keepMs) {
    while (pending.length && pendingMs - keepMs > DURATION_EPSILON_MS) {
      const frame = pending[0];
      const excessMs = pendingMs - keepMs;
      if (excessMs >= frame.durationMs) {
        pending.shift();
        pendingMs -= frame.durationMs;
      } else {
        const trimSamples = Math.round(frame.pcm.length * excessMs / frame.durationMs);
        frame.pcm = frame.pcm.subarray(trimSamples);
        frame.durationMs -= excessMs;
        pendingMs = keepMs;
      }
    }
  }

  function startSpeech(dbfs) {
    // Keep the voiced onset even if pre-roll is configured shorter than startMs.
    trimPreRoll(Math.max(voicedMs, Math.min(preRollMs, maxUtteranceMs)));
    utteranceMs = Math.min(pendingMs, maxUtteranceMs);
    let remainingMs = utteranceMs;
    const frames = pending.map(({ pcm, durationMs }) => {
      const includedMs = Math.min(remainingMs, durationMs);
      remainingMs -= includedMs;
      return pcm.subarray(0, Math.round(pcm.length * includedMs / durationMs));
    });
    const pcm = new Int16Array(frames.reduce((size, frame) => size + frame.length, 0));
    let offset = 0;
    for (const frame of frames) {
      pcm.set(frame, offset);
      offset += frame.length;
    }
    clearPending();
    inSpeech = true;
    lastDbfs = dbfs;
    const start = { kind: "speech_start", pcm, durationMs: utteranceMs, dbfs };
    return utteranceMs + DURATION_EPSILON_MS >= maxUtteranceMs ? [start, ...flush()] : [start];
  }

  function pushFrame(samples, {
    durationMs = (samples?.length || 0) * 1000 / sampleRate,
    isTtsSpeaking = false,
    hasHardwareAec = false,
  } = {}) {
    if (!samples?.length || !Number.isFinite(durationMs) || durationMs <= 0) return [];
    const dbfs = rmsDbfs(samples);
    if (!inSpeech) {
      const echoGate = isTtsSpeaking && !hasHardwareAec;
      const voiced = dbfs >= (echoGate ? echoThreshold : speechDbfs);
      if (echoGate && !voiced) {
        clearPending();
        return [];
      }
      voicedMs = voiced ? voicedMs + durationMs : 0;
      pending.push({ pcm: copyPcm16(samples), durationMs });
      pendingMs += durationMs;
      if (voiced && voicedMs + DURATION_EPSILON_MS >= startMs) return startSpeech(dbfs);
      trimPreRoll(Math.max(voicedMs, preRollMs));
      return [];
    }

    const voiced = dbfs >= speechDbfs;
    if (voiced) silenceMs = 0;
    const includedMs = Math.min(durationMs, maxUtteranceMs - utteranceMs, voiced ? Infinity : hangoverMs - silenceMs);
    const count = Math.round(samples.length * includedMs / durationMs);
    utteranceMs += includedMs;
    if (!voiced) silenceMs += includedMs;
    lastDbfs = dbfs;
    const events = count > 0 ? [{ kind: "speech_chunk", pcm: copyPcm16(samples, count), durationMs: includedMs, dbfs }] : [];
    if (utteranceMs + DURATION_EPSILON_MS >= maxUtteranceMs
        || (!voiced && silenceMs + DURATION_EPSILON_MS >= hangoverMs)) {
      events.push(...flush());
    }
    return events;
  }

  return { pushFrame, flush, reset };
}

const FILLER_WORD = /^(?:u+h+|u+m+|h+m+|m+h+m+|m{2,}|e+r+m*|a+h+|e+h+|h+u+h+|[嗯呃额啊唔哦噢欸诶]+)$/u;

export function isVoiceFillerTranscript(text) {
  const transcript = String(text ?? "").normalize("NFKC").trim();
  if (isWhisperHallucination(transcript)) return true;
  const words = transcript.toLowerCase().match(/[\p{L}\p{N}]+/gu);
  return !words || (transcript.length <= 18 && words.every((word) => FILLER_WORD.test(word)));
}

export async function requestMicStream({ mediaDevices = globalThis.navigator?.mediaDevices } = {}) {
  if (!mediaDevices?.getUserMedia) throw new Error("Microphone capture is unavailable.");
  try {
    return await mediaDevices.getUserMedia({
      audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true, channelCount: 1 },
    });
  } catch (cause) {
    if (cause?.name !== "NotAllowedError") throw cause;
    const error = new Error("Microphone permission denied. Allow microphone access in Chrome and try again.", { cause });
    error.name = "NotAllowedError";
    error.code = "MIC_PERMISSION_DENIED";
    throw error;
  }
}
