import { transcribeAudio } from './asr.js';
import {
  createVoiceInputVad,
  encodeVoiceWav,
  isVoiceFillerTranscript,
  requestMicStream,
  VOICE_VAD_DEFAULTS,
} from './voice-input.js';

function cleanupCapture(capture) {
  if (!capture) return;
  for (const track of capture.stream?.getTracks() || []) track.stop();
  if (capture.processor) {
    capture.processor.port.onmessage = null;
    capture.processor.port.close();
    capture.processor.disconnect();
  }
  capture.source?.disconnect();
  if (capture.context && capture.context.state !== 'closed') {
    capture.context.close().catch(() => {});
  }
}

function transcriptText(result) {
  if (Array.isArray(result)) return result.map((segment) => segment?.text || '').join(' ').trim();
  return String(typeof result === 'string' ? result : result?.text ?? '').trim();
}

function appendPcm(job, samples, maxSamples) {
  const length = Math.min(samples.length, maxSamples - job.sampleCount);
  if (length <= 0) return;
  const pcm = new Int16Array(length);
  if (samples instanceof Int16Array) {
    pcm.set(samples.subarray(0, length));
  } else {
    for (let i = 0; i < length; i += 1) {
      pcm[i] = Math.max(-32768, Math.min(32767, Math.round(samples[i] * 32768)));
    }
  }
  job.frames.push(pcm);
  job.sampleCount += length;
}

function utteranceWav(job, sampleRate) {
  const pcm = new Int16Array(job.sampleCount);
  let offset = 0;
  for (const frame of job.frames) {
    pcm.set(frame, offset);
    offset += frame.length;
  }
  job.frames.length = 0;
  return new Blob([encodeVoiceWav(pcm, sampleRate)], { type: 'audio/wav' });
}

export function createVoiceSession({
  getSettings,
  isInterpretRunning,
  isBusy,
  onSteer,
  onAbortAndWaitIdle,
  onSendPrompt,
  onFillDraft,
  onSoftPause,
  transcribeImpl = transcribeAudio,
  voiceReply = null,
  onStateChange,
  micStreamImpl = requestMicStream,
  mode: defaultMode = 'ptt',
  autoSend: defaultAutoSend = true,
  captureMic: defaultCaptureMic = true,
  vadOptions,
} = {}) {
  const vadConfig = { ...VOICE_VAD_DEFAULTS, ...vadOptions };
  const { sampleRate, maxUtteranceMs } = vadConfig;
  const maxSamples = Math.round(sampleRate * maxUtteranceMs / 1000);
  const vad = createVoiceInputVad(vadConfig);
  let capture = null;
  let utterance = null;
  let mode = null;
  let utteranceGen = 0;
  let status = 'idle';
  let error = null;

  function getState() {
    return {
      status,
      mode,
      active: Boolean(capture),
      utteranceGen,
      bargeInPending: Boolean(utterance?.bargeInPending),
      error,
    };
  }

  function publish(nextStatus, nextError = null) {
    status = nextStatus;
    error = nextError;
    onStateChange?.(getState());
  }

  function releaseSoftPause(job) {
    if (job?.softPaused) {
      job.softPaused = false;
      onSoftPause(false);
    }
  }

  function invalidateUtterance() {
    const previous = utterance;
    utterance = null;
    if (!previous) return;
    previous.frames.length = 0;
    previous.controller.abort();
    releaseSoftPause(previous);
  }

  function endCapture() {
    const previous = capture;
    capture = null;
    vad.reset();
    cleanupCapture(previous);
  }

  function stop() {
    endCapture();
    invalidateUtterance();
    mode = null;
    voiceReply?.stop();
    publish('idle');
  }

  function current(job) {
    if (utterance !== job || job.gen !== utteranceGen || job.controller.signal.aborted) return false;
    if (!isInterpretRunning?.()) return true;
    stop();
    return false;
  }

  async function abortAndWaitIdle() {
    if (!onAbortAndWaitIdle) return { ok: false, reason: 'busy' };
    const result = await onAbortAndWaitIdle();
    if (result === false || result?.ok === false || isBusy?.()) return { ok: false, reason: 'busy' };
    return { ok: true };
  }

  function beginUtterance(activeCapture) {
    voiceReply?.stop();
    if (capture !== activeCapture) return null;
    invalidateUtterance();
    if (capture !== activeCapture) return null;
    const job = {
      gen: ++utteranceGen,
      controller: new AbortController(),
      autoSend: activeCapture.autoSend,
      frames: [],
      sampleCount: 0,
      bargeInPending: Boolean(isBusy?.()),
    };
    utterance = job;

    if (job.bargeInPending && job.autoSend) {
      if (onSteer && onSoftPause) {
        job.softPaused = true;
        onSoftPause(true);
      } else if (!onSteer && onAbortAndWaitIdle) {
        // Start stopping the old turn as soon as speech is confirmed. Store the
        // outcome because the utterance may be cancelled before transcription.
        job.idle = abortAndWaitIdle().catch((cause) => ({ ok: false, reason: 'abort_failed', error: cause }));
      }
    }
    if (utterance === job) publish('recording');
    return utterance === job ? job : null;
  }

  async function dispatchTranscript(job, text) {
    if (!job.autoSend) {
      if (!onFillDraft) return { ok: false, reason: 'no_draft_handler', text };
      await onFillDraft(text);
      return { ok: true, action: 'draft', text };
    }
    if (isBusy?.() && onSteer) {
      const result = await onSteer(text);
      if (!current(job)) return { ok: false, reason: 'stale' };
      if (result !== false && result?.ok !== false && result?.accepted !== false) {
        return { ok: true, action: 'steered', text };
      }
    }
    releaseSoftPause(job);
    if (isBusy?.()) {
      const idle = await abortAndWaitIdle();
      if (!current(job)) return { ok: false, reason: 'stale' };
      if (!idle.ok) return { ...idle, text };
    }
    if (!current(job)) return { ok: false, reason: 'stale' };
    if (!onSendPrompt) return { ok: false, reason: 'no_send_handler', text };
    await onSendPrompt(text);
    return { ok: true, action: 'sent', text };
  }

  async function finishUtterance(job) {
    let failure = null;
    try {
      if (!current(job)) return { ok: false, reason: 'stale' };
      if (!job.sampleCount) return { ok: false, reason: 'empty' };
      publish('transcribing');
      if (job.idle) {
        const idle = await job.idle;
        if (!current(job)) return { ok: false, reason: 'stale' };
        if (!idle.ok) {
          failure = idle.error;
          return idle;
        }
      }
      const settings = await getSettings?.();
      if (!current(job)) return { ok: false, reason: 'stale' };
      const result = await transcribeImpl(settings?.asr, utteranceWav(job, sampleRate), {
        signal: job.controller.signal,
        filename: 'voice-input.wav',
      });
      if (!current(job)) return { ok: false, reason: 'stale' };
      const text = transcriptText(result);
      if (isVoiceFillerTranscript(text)) return { ok: false, reason: 'filler' };
      publish('dispatching');
      if (!current(job)) return { ok: false, reason: 'stale' };
      return await dispatchTranscript(job, text);
    } catch (cause) {
      if (!current(job)) return { ok: false, reason: 'stale' };
      failure = cause;
      return { ok: false, reason: 'voice_input_failed', error: cause };
    } finally {
      if (utterance === job) {
        utterance = null;
        releaseSoftPause(job);
        publish(failure ? 'error' : capture ? 'listening' : 'idle', failure);
      }
    }
  }

  function stopPtt() {
    if (capture?.mode !== 'ptt') return Promise.resolve({ ok: false, reason: 'not_recording' });
    const job = utterance;
    endCapture();
    if (job) return finishUtterance(job);
    publish('idle');
    return Promise.resolve({ ok: false, reason: 'empty' });
  }

  function pushAudioFrame(samples, options = {}) {
    const activeCapture = capture;
    if (!activeCapture?.ready || !samples?.length) return undefined;
    if (isInterpretRunning?.()) {
      stop();
      return undefined;
    }
    if (activeCapture.mode === 'ptt') {
      if (utterance) appendPcm(utterance, samples, maxSamples);
      return undefined;
    }

    let completion;
    const events = vad.pushFrame(samples, {
      ...options,
      isTtsSpeaking: options.isTtsSpeaking ?? Boolean(voiceReply?.speaking),
    });
    for (const event of events) {
      if (capture !== activeCapture) break;
      if (event.kind === 'speech_start') beginUtterance(activeCapture);
      if (event.pcm && utterance) appendPcm(utterance, event.pcm, maxSamples);
      if (event.kind === 'speech_end' && utterance) completion = finishUtterance(utterance);
    }
    return completion;
  }

  async function startMic(activeCapture) {
    const stream = await micStreamImpl();
    if (capture !== activeCapture) {
      cleanupCapture({ stream });
      return;
    }
    activeCapture.stream = stream;
    if (isInterpretRunning?.()) return;
    const tracks = stream.getAudioTracks();
    if (!tracks.some((track) => track.readyState !== 'ended')) {
      throw new Error('No live microphone track is available.');
    }
    for (const track of tracks) {
      track.addEventListener('ended', () => {
        if (capture === activeCapture) stop();
      }, { once: true });
    }
    const context = new AudioContext({ sampleRate });
    activeCapture.context = context;
    if (context.sampleRate !== sampleRate) throw new Error('Voice input sample rate is unavailable.');
    await context.audioWorklet.addModule(new URL('./voice-input.js', import.meta.url).href);
    if (capture !== activeCapture || isInterpretRunning?.()) return;
    const source = context.createMediaStreamSource(stream);
    activeCapture.source = source;
    const processor = new AudioWorkletNode(context, 'pagelens-voice-input', {
      channelCount: 1,
      channelCountMode: 'explicit',
      outputChannelCount: [1],
    });
    activeCapture.processor = processor;
    processor.port.onmessage = ({ data }) => {
      if (capture === activeCapture) pushAudioFrame(data);
    };
    processor.addEventListener('processorerror', () => {
      if (capture !== activeCapture) return;
      stop();
      publish('error', new Error('Microphone audio processing stopped.'));
    });
    source.connect(processor);
    processor.connect(context.destination);
    if (context.state === 'suspended') await context.resume();
  }

  async function start({
    mode: nextMode = defaultMode,
    autoSend = defaultAutoSend,
    captureMic = defaultCaptureMic,
  } = {}) {
    if (isInterpretRunning?.()) {
      if (capture || utterance) stop();
      return { ok: false, reason: 'interpret_active' };
    }
    if (nextMode !== 'ptt' && nextMode !== 'hands_free') return { ok: false, reason: 'invalid_mode' };
    if (capture) return { ok: false, reason: 'already_active' };
    const activeCapture = { mode: nextMode, autoSend, ready: false };
    capture = activeCapture;
    mode = nextMode;
    vad.reset();
    try {
      invalidateUtterance();
      if (capture !== activeCapture) return { ok: false, reason: 'stopped' };
      publish('starting');
      if (capture !== activeCapture) return { ok: false, reason: 'stopped' };
      if (captureMic) await startMic(activeCapture);
      if (capture !== activeCapture) return { ok: false, reason: 'stopped' };
      if (isInterpretRunning?.()) {
        stop();
        return { ok: false, reason: 'interpret_active' };
      }
      activeCapture.ready = true;
      if (mode === 'ptt') beginUtterance(activeCapture);
      else publish('listening');
      return capture === activeCapture ? { ok: true } : { ok: false, reason: 'stopped' };
    } catch (cause) {
      if (capture !== activeCapture) return { ok: false, reason: 'stopped' };
      endCapture();
      invalidateUtterance();
      publish('error', cause);
      return { ok: false, reason: cause?.code || 'mic_unavailable', error: cause };
    }
  }

  return {
    start,
    startPtt: (options) => start({ ...options, mode: 'ptt' }),
    stopPtt,
    pushAudioFrame,
    stop,
    getState,
  };
}
