import assert from 'node:assert/strict';
import { runPlannedInterpret } from '../lib/planned-interpret.js';
import { encodeMonoWav } from '../lib/tts.js';
import { composeCompactDubTrack, loadFullMediaArchive, saveFullMediaArchive } from '../lib/audio-composer.js';
import { createVideoDubCache, dubBlobKey, dubKey } from '../lib/dub-cache.js';
import { createInterpretHost } from '../lib/interpret-host.js';
import { INTERPRET_EVENT, INTERPRET_VIDEO } from '../lib/interpret-messages.js';
import { INTERPRET_VERSION, dubArchiveVersion, ttsAudioIdentity } from '../lib/interpret-policy.js';
import { preprocessAudio } from '../lib/preprocess-audio.js';
import { loadTimelineArchive } from '../lib/timeline-archive.js';
import { videoIdentity } from '../lib/library.js';
import { installMemoryIndexedDB } from './idb_mem.mjs';
import { gate, settings, source, until } from './interpret-test-harness.mjs';

installMemoryIndexedDB();
const wav = encodeMonoWav(new Float32Array(2400).fill(.1), 24000);
const spans = ['A', 'B', 'A'].map((speaker, i) => ({
  kind: 'speech', speaker, start: i * 4, end: i * 4 + 4,
}));
// Without acoustic labels these fragments form one sentence. Legacy subtitle
// labels must not override a later A/B/A analysis.
const subtitles = ['Hello', 'welcome', 'back.'].map((src, i) => ({
  id: `sub:${i}`, start: spans[i].start, end: spans[i].end, src, speaker: 'spk:0',
}));
const translations = new Map([
  ['Hello', '你好'], ['welcome', '欢迎'], ['back.', '回来。'],
  ['Hello welcome back.', '你好，欢迎回来。'], ['Hello.', '你好'], ['welcome back.', '欢迎回来。'],
]);
const partial = { duration: 12, stage: 'partial', spans: [spans[0], { start: 4, end: 12, kind: 'unknown' }] };
const diarized = { duration: 12, stage: 'diarized', spans };
const url = name => `https://fixture.test/multispeaker/${name}`;
const archive = name => loadFullMediaArchive(videoIdentity(url(name)));
const timeline = lines => lines.map(({ start, end, speaker, zh }) => [start, end, speaker, zh]);
const expected = [[0, 4, 'A', '你好'], [4, 8, 'B', '欢迎'], [8, 12, 'A', '回来。']];
const voices = [['你好', 'A@0', 'A@0'], ['欢迎', 'B@4', 'B@4'], ['回来。', 'A@0', 'A@8']];

// Exercise the real planner, reference selection, cache and compact archive.
// Only the media and service boundaries are synthetic. Tag samples by their
// source position so reusing A's timbre cannot masquerade as per-line emotion.
async function generate(name, {
  analyze = async () => diarized, onTranslate, onSegment, onSynthesis,
  voiceRef = async blob => blob, captions = subtitles, ...options
} = {}) {
  const requests = [], batches = [], segments = [];
  const result = await runPlannedInterpret({
    tabId: 1, sourceUrl: url(name), audioOnly: true, generateFull: true, ttsConcurrency: 1,
    signal: AbortSignal.timeout(5000), settings: { ...settings, asr: {} },
    video: async () => ({ ok: true }),
    openSource: async () => source(captions, 12, {
      analyze,
      slice: async (start, seconds) => {
        const turn = spans.find(s => s.start <= start && start < s.end);
        return { start, seconds, end: start + seconds, blob: new Blob([`${turn.speaker}@${start}`]) };
      },
    }),
    getTtsRef: async () => ({ buffer: new TextEncoder().encode('FIXED'), type: 'audio/wav' }),
    voiceRef,
    chat: async (_, { messages }) => {
      const { current } = JSON.parse(messages[1].content);
      if (!current) return '';
      batches.push(current.map(c => c.src));
      onTranslate?.(batches.length);
      return JSON.stringify({ lines: current.map(c => ({ ids: [c.id], zh: translations.get(c.src) })) });
    },
    synthesizeTts: async (_, text, { referenceBlob, emotionBlob }) => {
      onSynthesis?.(text);
      requests.push([text, await referenceBlob?.text(), await emotionBlob?.text()]);
      return { blob: wav };
    },
    onEvent: event => {
      if (event.type === 'dub_segment') {
        segments.push(event.segment);
        onSegment?.(event.segment);
      }
    },
    ...options,
  });
  assert.equal(result.complete, true, `${name}: no missing speech or failed translations`);
  assert.equal(result.prepared, result.lines.length);
  assert.deepEqual(timeline(segments.sort((a, b) => a.start - b.start)), timeline(result.lines));
  return { requests, batches, lines: result.lines };
}

// The opening turn must be playable before M2, but planning the unknown tail
// early would merge the other two turns. Leave the final analysis unsettled.
{
  const finish = gate();
  let update, stage = 'M1';
  const calls = [];
  const run = await generate('milestones', {
    ttsConcurrency: 2,
    analyze: ({ onUpdate }) => {
      update = onUpdate;
      onUpdate(partial);
      return finish.promise;
    },
    onSynthesis: text => calls.push([text, stage]),
    onSegment: ({ start }) => {
      if (start !== 0) return;
      stage = 'M2';
      update(diarized);
    },
  });
  finish.release(diarized);
  assert.deepEqual(run.batches, [['Hello'], ['welcome', 'back.']]);
  assert.deepEqual(timeline(run.lines), expected);
  for (const voice of voices) {
    assert.deepEqual(run.requests.find(([text]) => text === voice[0]), voice);
  }
  assert.equal(calls.length, 3);
  assert.deepEqual(calls.map(([, milestone]) => milestone), ['M1', 'M2', 'M2']);
}

// Live translation starts before analysis. M2 arrives while the merged
// translation is in flight, before it has been published to the plan.
{
  let update;
  const finish = gate();
  const run = await generate('in-flight', {
    generateFull: false,
    analyze: ({ onUpdate }) => { update = onUpdate; return finish.promise; },
    onTranslate: batch => { if (batch === 1) update(diarized); },
  });
  finish.release(diarized);
  assert.deepEqual(run.batches, [['Hello welcome back.'], ['Hello', 'welcome', 'back.']]);
  assert.deepEqual(timeline(run.lines), expected);
  assert.deepEqual(run.requests, voices, 'never synthesize the superseded merged translation');
}

// The first utterance has already entered TTS when analysis arrives. Keep it
// intact, but invalidate the pending merged tail (including its prefetch).
{
  let update;
  const finish = gate();
  const run = await generate('pending', {
    generateFull: false,
    captions: [{ ...subtitles[0], src: 'Hello.' }, ...subtitles.slice(1)],
    analyze: ({ onUpdate }) => { update = onUpdate; return finish.promise; },
    onSynthesis: text => { if (text === '你好') update(diarized); },
  });
  finish.release(diarized);
  assert.deepEqual(run.batches, [['Hello.', 'welcome back.'], ['welcome', 'back.']]);
  assert.deepEqual(run.requests.map(([text]) => text), ['你好', '欢迎', '回来。']);
  assert.deepEqual(run.requests.slice(1), voices.slice(1));
  assert.deepEqual(timeline(run.lines.slice(1)), expected.slice(1), 'preserve absolute times after re-splitting');
}

// A finite wait permits offline completion without analysis. On the next run
// the cached merged line must be split using its original caption sources.
{
  const name = 'timeout';
  const provisional = await generate(name, { analyze: () => new Promise(() => {}), diarizationWaitMs: 10 });
  assert.deepEqual(provisional.batches, [['Hello welcome back.']]);
  assert.equal(provisional.requests.length, 1);
  assert.equal(provisional.requests[0][0], '你好，欢迎回来。');
  assert.match(provisional.requests[0][1], /^[AB]@/, 'the provisional utterance needs a video voice');
  const restored = await generate(name);
  assert.deepEqual(restored.batches, [['Hello', 'welcome', 'back.']]);
  assert.deepEqual(restored.requests, voices);
  assert.deepEqual(timeline((await archive(name)).lines), expected);
}

// No analysis revision changes between A's two turns. A transient failure
// must not lock A to the configured voice for the rest of the video.
{
  const name = 'fallback';
  let available = false;
  const first = await generate(name, {
    voiceRef: async blob => !available && (await blob.text()).startsWith('A@') ? null : blob,
    onSynthesis: text => { if (text === '你好') available = true; },
  });
  assert.deepEqual(first.requests, [['你好', 'FIXED', undefined], voices[1], voices[2]]);
  const saved = await archive(name);
  assert.deepEqual(timeline(saved.lines), expected);
  assert.deepEqual(saved.lines.filter(l => l.fallbackVoice).map(l => l.zh), ['你好']);

  let analyses = 0;
  const repaired = await generate(name, { analyze: async () => { analyses++; return diarized; } });
  assert.ok(analyses > 0, 'a plan with fallback audio must recheck speaker attribution');
  assert.deepEqual(repaired.batches, [], 'reuse the existing translations');
  assert.deepEqual(repaired.requests, [voices[0]], 'regenerate only the fallback archive clip');
  assert.ok(!(await archive(name)).lines.some(l => l.fallbackVoice));
  const reused = await generate(name);
  assert.deepEqual(reused.requests, [], 'the repaired archive should be reusable');
  assert.deepEqual(timeline(reused.lines), expected);
}

// Successful archive publication clears temporary audio. Interrupt before it
// can conceal a bad stable cache alias, then resume with a clean B sample.
{
  const name = 'interrupted';
  const abort = new AbortController();
  const attempted = [];
  await assert.rejects(generate(name, {
    signal: AbortSignal.any([abort.signal, AbortSignal.timeout(5000)]),
    voiceRef: async blob => (await blob.text()).startsWith('B@') ? null : blob,
    onSynthesis: text => attempted.push(text),
    onSegment: ({ speaker }) => { if (speaker === 'B') abort.abort(); },
  }), { name: 'AbortError' });
  assert.deepEqual(attempted, ['你好', '欢迎']);
  assert.ok(!await archive(name));
  const resumed = await generate(name);
  assert.deepEqual(resumed.batches, [], 'resume from the saved translation checkpoint');
  assert.deepEqual(resumed.requests, voices.slice(1), 'reuse A but never the fallback for B via the stable key');
  assert.deepEqual(timeline(resumed.lines), expected);
}

// P0-1: Full diarization arrives AFTER a merged cross-speaker line enters TTS,
// BEFORE audio is published — both in background audioOnly and in synced playback.
{
  // (a) Background audioOnly
  let update;
  const finish = gate();
  const mergedAttempted = [];
  const run = await generate('in-tts-merged-audio-only', {
    generateFull: true,
    diarizationWaitMs: 0,
    analyze: ({ onUpdate }) => { update = onUpdate; return finish.promise; },
    onSynthesis: text => {
      mergedAttempted.push(text);
      if (text === '你好，欢迎回来。') update(diarized);
    },
  });
  finish.release(diarized);
  assert.equal(mergedAttempted[0], '你好，欢迎回来。', 'merged line entered TTS before diarization arrived');
  assert.deepEqual(run.batches, [['Hello welcome back.'], ['Hello', 'welcome', 'back.']]);
  assert.deepEqual(timeline(run.lines), expected);
  assert.deepEqual(run.requests.filter(([text]) => text !== '你好，欢迎回来。'), voices);
  assert.deepEqual(timeline((await archive('in-tts-merged-audio-only')).lines), expected);
}

{
  // (b) Synchronous video playback
  const name = 'in-tts-merged-sync';
  let update;
  const finish = gate();
  const requests = [], batches = [], played = [];
  const state = { ok: true, currentTime: 0, duration: 12, paused: false, ended: false, userPaused: false, seekRevision: 0, readyState: 4, playbackRate: 1, silenced: false };
  class SyncAudio {
    constructor() { this.paused = true; this.playbackRate = 1; }
    pause() { this.paused = true; }
    async play() {
      this.paused = false;
      played.push(this.dubItem.zh);
      queueMicrotask(() => {
        state.currentTime = Math.max(state.currentTime, this.dubItem.end);
        if (state.currentTime >= state.duration) state.ended = true;
        this.paused = true;
        this.onended?.();
      });
    }
  }
  const result = await runPlannedInterpret({
    tabId: 1, sourceUrl: url(name), audioOnly: false, generateFull: true, ttsConcurrency: 1,
    signal: AbortSignal.timeout(8000), settings: { ...settings, asr: {} },
    video: async (cmd, arg = {}) => {
      if (cmd === 'control') state.paused = arg.action === 'pause';
      if (cmd === 'silence') state.silenced = true;
      if (cmd === 'restore') state.silenced = false;
      return { ...state };
    },
    openSource: async () => source(subtitles, 12, {
      analyze: ({ onUpdate }) => { update = onUpdate; return finish.promise; },
      slice: async (start, seconds) => {
        const turn = spans.find(s => s.start <= start && start < s.end);
        return { start, seconds, end: start + seconds, blob: new Blob([`${turn.speaker}@${start}`]) };
      },
    }),
    getTtsRef: async () => ({ buffer: new TextEncoder().encode('FIXED'), type: 'audio/wav' }),
    voiceRef: async blob => blob,
    audioDuration: async () => 1,
    createAudio: () => new SyncAudio(),
    chat: async (_, { messages }) => {
      const { current } = JSON.parse(messages[1].content);
      if (!current) return '';
      batches.push(current.map(c => c.src));
      return JSON.stringify({ lines: current.map(c => ({ ids: [c.id], zh: translations.get(c.src) })) });
    },
    synthesizeTts: async (_, text, { referenceBlob, emotionBlob }) => {
      requests.push([text, await referenceBlob?.text(), await emotionBlob?.text()]);
      if (text === '你好，欢迎回来。') update(diarized);
      return { blob: wav };
    },
  });
  finish.release(diarized);
  assert.equal(result.complete, true);
  assert.deepEqual(batches, [['Hello welcome back.'], ['Hello', 'welcome', 'back.']]);
  assert.deepEqual(played, ['你好', '欢迎', '回来。']);
  assert.deepEqual(timeline(result.lines), expected);
  assert.deepEqual(requests.filter(([text]) => text !== '你好，欢迎回来。'), voices);
  assert.deepEqual(timeline((await archive(name)).lines), expected);
}

// P0-2: Normal entrypoint (createInterpretHost) and background entrypoint (preprocessAudio)
// must reject both baseline-version archives and current-version archives with fallback voices.
{
  const runSettings = { ...settings, asr: {} };
  const makeHooks = (requests, batches, { voiceRef = async b => b } = {}) => ({
    openSource: async () => source(subtitles, 12, {
      analyze: async () => diarized,
      slice: async (start, seconds) => {
        const turn = spans.find(s => s.start <= start && start < s.end);
        return { start, seconds, end: start + seconds, blob: new Blob([`${turn.speaker}@${start}`]) };
      },
    }),
    getTtsRef: async () => ({ buffer: new TextEncoder().encode('FIXED'), type: 'audio/wav' }),
    voiceRef,
    chat: async (_, { messages }) => {
      const { current } = JSON.parse(messages[1].content);
      if (!current) return '';
      batches.push(current.map(c => c.src));
      return JSON.stringify({ lines: current.map(c => ({ ids: [c.id], zh: translations.get(c.src) })) });
    },
    synthesizeTts: async (_, text, { referenceBlob, emotionBlob }) => {
      requests.push([text, await referenceBlob?.text(), await emotionBlob?.text()]);
      return { blob: wav };
    },
  });

  // (a) Background preprocessAudio rejects baseline-version archive and fallback-voice archive.
  {
    const baseName = 'entrypoint-bg-baseline';
    const baseUrl = url(baseName);
    const baseId = videoIdentity(baseUrl);
    const badLine = [{ id: 'old:0', start: 0, end: 12, src: 'Hello welcome back.', zh: '你好，欢迎回来。', speaker: 'unassigned:subtitle:0' }];
    const compact = await composeCompactDubTrack([{ ...badLine[0], blob: wav }], { sampleRate: 24000, gapMs: 250 });
    await saveFullMediaArchive({
      videoId: baseId, url: baseUrl, title: 'baseline', duration: 12,
      compactDuration: compact.duration, lines: badLine, compactCues: compact.cues, compactAudioBlob: compact.blob,
      timelineMode: 'compact-mapped', processingVersion: `${INTERPRET_VERSION}:speaker-timbre-v2:line-emotion:auto`,
      ttsIdentity: ttsAudioIdentity(runSettings.tts), configuredVoiceKey: await dubBlobKey(new Blob(['FIXED'])), complete: true,
    });
    const requests = [], batches = [];
    await preprocessAudio({ id: baseId, url: baseUrl, title: 'baseline' }, runSettings, () => {}, AbortSignal.timeout(5000), makeHooks(requests, batches));
    assert.deepEqual(requests, voices, 'background entrypoint regenerates baseline-version archive');
    assert.deepEqual(timeline((await archive(baseName)).lines), expected);
    assert.equal((await archive(baseName)).processingVersion, dubArchiveVersion(runSettings.asr));
  }

  {
    const fbName = 'entrypoint-bg-fallback';
    const fbUrl = url(fbName);
    const fbId = videoIdentity(fbUrl);
    let allowA = false;
    const req1 = [], batch1 = [];
    await preprocessAudio({ id: fbId, url: fbUrl, title: 'fb' }, runSettings, () => {}, AbortSignal.timeout(5000), {
      ...makeHooks(req1, batch1, { voiceRef: async b => !allowA && (await b.text()).startsWith('A@') ? null : b }),
      onEvent: () => {},
      synthesizeTts: async (_, text, { referenceBlob, emotionBlob }) => {
        if (text === '你好') allowA = true;
        req1.push([text, await referenceBlob?.text(), await emotionBlob?.text()]);
        return { blob: wav };
      },
    });
    assert.equal((await archive(fbName)).lines.some(l => l.fallbackVoice), true);
    const req2 = [], batch2 = [];
    await preprocessAudio({ id: fbId, url: fbUrl, title: 'fb' }, runSettings, () => {}, AbortSignal.timeout(5000), makeHooks(req2, batch2));
    assert.deepEqual(req2, [voices[0]], 'background entrypoint repairs fallback-voice archive instead of reusing it');
    assert.equal((await archive(fbName)).lines.some(l => l.fallbackVoice), false);
    const req3 = [], batch3 = [];
    await preprocessAudio({ id: fbId, url: fbUrl, title: 'fb' }, runSettings, () => { throw new Error('clean archive must reuse metadata'); }, AbortSignal.timeout(5000), makeHooks(req3, batch3));
    assert.deepEqual(req3, [], 'repaired archive is reused on subsequent background run');
  }

  // (b) Normal interpret-host entrypoint rejects baseline archive and fallback-voice archive, then replays repaired archive.
  async function runHostOnce(tabUrl, hooks) {
    const events = [];
    const state = { ok: true, currentTime: 0, duration: 12, paused: false, ended: false, userPaused: false, seekRevision: 0, readyState: 4, playbackRate: 1, silenced: false };
    let playedCount = 0;
    class HostAudio {
      constructor() { this.paused = true; this.currentTime = 0; this.playbackRate = 1; }
      pause() { this.paused = true; }
      async play() {
        this.paused = false;
        playedCount++;
        if (this.dubItem) {
          queueMicrotask(() => {
            state.currentTime = Math.max(state.currentTime, this.dubItem.end);
            if (state.currentTime >= state.duration) state.ended = true;
            this.paused = true;
            this.onended?.();
          });
        } else {
          // Archive replay via playTimelineArchive
          queueMicrotask(() => { state.currentTime = 12; state.ended = true; });
        }
      }
    }
    const host = createInterpretHost({
      runtime: {
        onMessage: { addListener() {} },
        sendMessage(message) {
          if (message.type === INTERPRET_VIDEO) {
            if (message.cmd === 'control') state.paused = message.arg?.action === 'pause';
            if (message.cmd === 'silence') state.silenced = true;
            if (message.cmd === 'restore') state.silenced = false;
            return Promise.resolve({ ok: true, result: { ...state } });
          }
          if (message.type === INTERPRET_EVENT) events.push(message.event);
          return Promise.resolve({ ok: true });
        },
      },
      engineOptions: {
        ...hooks,
        audioDuration: async () => 1,
        createAudio: () => new HostAudio(),
      },
    });
    const tab = { id: 42, url: tabUrl, title: 'host-test' };
    await host.handle({ op: 'start', tab, settings: runSettings });
    await until(() => events.some(e => e.type === 'idle'), 8000);
    return { events, playedCount };
  }

  {
    const hostBaseName = 'entrypoint-host-baseline';
    const hostBaseUrl = url(hostBaseName);
    const hostBaseId = videoIdentity(hostBaseUrl);
    const badLine = [{ id: 'old:0', start: 0, end: 12, src: 'Hello welcome back.', zh: '你好，欢迎回来。', speaker: 'unassigned:subtitle:0' }];
    const compact = await composeCompactDubTrack([{ ...badLine[0], blob: wav }], { sampleRate: 24000, gapMs: 250 });
    await saveFullMediaArchive({
      videoId: hostBaseId, url: hostBaseUrl, title: 'baseline', duration: 12,
      compactDuration: compact.duration, lines: badLine, compactCues: compact.cues, compactAudioBlob: compact.blob,
      timelineMode: 'compact-mapped', processingVersion: `${INTERPRET_VERSION}:speaker-timbre-v2:line-emotion:auto`,
      ttsIdentity: ttsAudioIdentity(runSettings.tts), configuredVoiceKey: await dubBlobKey(new Blob(['FIXED'])), complete: true,
    });
    const requests = [], batches = [];
    await runHostOnce(hostBaseUrl, makeHooks(requests, batches));
    assert.deepEqual(requests, voices, 'normal entrypoint regenerates baseline-version archive instead of replaying it');
    assert.deepEqual(timeline((await archive(hostBaseName)).lines), expected);
  }

  {
    const hostFbName = 'entrypoint-host-fallback';
    const hostFbUrl = url(hostFbName);
    let allowA = false;
    await generate(hostFbName, {
      voiceRef: async b => !allowA && (await b.text()).startsWith('A@') ? null : b,
      onSynthesis: text => { if (text === '你好') allowA = true; },
    });
    assert.equal((await archive(hostFbName)).lines.some(l => l.fallbackVoice), true);
    const requests = [], batches = [];
    await runHostOnce(hostFbUrl, makeHooks(requests, batches));
    assert.deepEqual(requests, [voices[0]], 'normal entrypoint repairs fallback-voice archive instead of replaying it');
    assert.equal((await archive(hostFbName)).lines.some(l => l.fallbackVoice), false);
    const replayReq = [], replayBatch = [];
    const replayed = await runHostOnce(hostFbUrl, {
      ...makeHooks(replayReq, replayBatch),
      openSource: async () => { throw new Error('clean archive must replay without reopening source'); },
    });
    assert.deepEqual(replayReq, [], 'repaired archive replays directly on subsequent normal run');
    assert.ok(replayed.playedCount >= 1);
  }
}

// P0-2 upgrade: Baseline wrote B's fallback fixed voice into the old stableAudioKey
// version before interrupting. Resuming on the fixed version must ignore the baseline
// stableAudioKey and synthesize B with B's clean sample.
{
  const name = 'baseline-interrupted-upgrade';
  const targetUrl = url(name);
  const videoId = videoIdentity(targetUrl);
  const vCache = await createVideoDubCache(videoId);
  const runSettings = { ...settings, asr: {} };
  const sourceKey = await dubKey({ url: videoId, duration: 12 });
  const savedPlanKey = await dubKey({
    videoId, duration: 12, subtitles,
    text: { baseUrl: runSettings.text.baseUrl, model: runSettings.text.model, language: undefined, preset: undefined },
    asr: { baseUrl: undefined, model: undefined, language: '', preset: undefined },
    contextMode: 'sentence', preparationMode: runSettings.tts.preparationMode, version: INTERPRET_VERSION,
  });
  const lineA0 = { id: '0:fp:sub:0', sourceIds: ['sub:0'], start: 0, end: 4, src: 'Hello', zh: '你好', speaker: 'A', overlap: false, captionSources: [subtitles[0]] };
  const lineB = { id: '0:fp:sub:1', sourceIds: ['sub:1'], start: 4, end: 8, src: 'welcome', zh: '欢迎', speaker: 'B', overlap: false, captionSources: [subtitles[1]] };
  const lineA1 = { id: '0:fp:sub:2', sourceIds: ['sub:2'], start: 8, end: 12, src: 'back.', zh: '回来。', speaker: 'A', overlap: false, captionSources: [subtitles[2]] };
  await vCache.set(savedPlanKey + ':progress-v1', {
    lines: [lineA0, lineB, lineA1],
    coverage: [{ start: 0, end: 12 }],
  });
  const fixedKey = await dubBlobKey(new Blob(['FIXED']));
  // Simulate baseline writing B's fallback fixed-voice audio into baseline's stableAudioKey.
  const baselineStableKeyB = await dubKey({
    source: sourceKey, line: lineB, tts: ttsAudioIdentity(runSettings.tts),
    configuredKey: fixedKey, background: false,
    version: `${INTERPRET_VERSION}:audio:shared-voice:line-emotion`,
  });
  await vCache.set(baselineStableKeyB, { ...lineB, audioSeconds: 1, rate: 1, slotEnd: 8, holdSeconds: 0, blob: wav });
  const resumed = await generate(name);
  assert.deepEqual(resumed.batches, [], 'reuses interrupted translation checkpoint');
  assert.deepEqual(resumed.requests.find(([text]) => text === '欢迎'), voices[1], 'B ignores baseline stableAudioKey and uses B clean sample');
  assert.deepEqual(timeline((await archive(name)).lines), expected);
}

// P0-3: Cached references are revalidated on analysis revisions — both when full
// diarization corrects an opening speaker attribution and when final music
// classification marks an earlier sampled span as music.
{
  const name = 'revalidate-reassigned-opening';
  const rawAudio = t => (t < 4 ? `B@${t}` : t < 8 ? `A@${t}` : `B@${t}`);
  const rev1 = {
    duration: 12, stage: 'partial',
    spans: [
      { start: 0, end: 4, kind: 'speech', speaker: 'A' },
      { start: 4, end: 12, kind: 'unknown', speaker: null },
    ],
  };
  const rev2 = {
    duration: 12, stage: 'diarized',
    spans: [
      { start: 0, end: 4, kind: 'speech', speaker: 'B' },
      { start: 4, end: 8, kind: 'speech', speaker: 'A' },
      { start: 8, end: 12, kind: 'speech', speaker: 'B' },
    ],
  };
  const caps = [
    { id: 'c0', start: 0, end: 4, src: 'Hello.' },
    { id: 'c1', start: 4, end: 8, src: 'welcome' },
    { id: 'c2', start: 8, end: 12, src: 'back.' },
  ];
  const finish = gate();
  let update;
  const requests = [];
  const result = await runPlannedInterpret({
    tabId: 1, sourceUrl: url(name), audioOnly: true, generateFull: true, ttsConcurrency: 1,
    signal: AbortSignal.timeout(5000), settings: { ...settings, asr: {} },
    video: async () => ({ ok: true }),
    openSource: async () => source(caps, 12, {
      analyze: ({ onUpdate }) => { update = onUpdate; onUpdate(rev1); return finish.promise; },
      slice: async (start, seconds) => ({ start, seconds, end: start + seconds, blob: new Blob([rawAudio(start)]) }),
    }),
    getTtsRef: async () => ({ buffer: new TextEncoder().encode('FIXED'), type: 'audio/wav' }),
    voiceRef: async b => b,
    chat: async (_, { messages }) => {
      const { current } = JSON.parse(messages[1].content);
      if (!current) return '';
      return JSON.stringify({ lines: current.map(c => ({ ids: [c.id], zh: translations.get(c.src) })) });
    },
    synthesizeTts: async (_, text, { referenceBlob }) => {
      requests.push([text, await referenceBlob?.text()]);
      return { blob: wav };
    },
    onEvent: event => {
      if (event.type === 'dub_segment' && event.segment.start === 0) {
        update(rev2);
        finish.release(rev2);
      }
    },
  });
  assert.equal(result.complete, true);
  assert.deepEqual(requests[0], ['你好', 'B@0'], 'opening line cached B@0 under mislabeled speaker A');
  assert.deepEqual(requests.find(([text]) => text === '欢迎'), ['欢迎', 'A@4'], 'reassigned opening evicts A cache so speaker A samples A@4');
  assert.equal(requests.find(([text]) => text === '回来。')[1].startsWith('B@'), true, 'speaker B uses B sample');
}

{
  const name = 'revalidate-final-music';
  const rawAudio = t => (t < 4 ? `MUSIC_A@${t}` : t < 8 ? `CLEAN_A@${t}` : `CLEAN_B@${t}`);
  const rev1 = {
    duration: 12, stage: 'diarized',
    spans: [
      { start: 0, end: 4, kind: 'speech', speaker: 'A' },
      { start: 4, end: 8, kind: 'speech', speaker: 'A' },
      { start: 8, end: 12, kind: 'speech', speaker: 'B' },
    ],
  };
  const rev2 = {
    duration: 12, stage: 'complete', complete: true,
    spans: [
      { start: 0, end: 4, kind: 'speech', speaker: 'A', music: 0.45 },
      { start: 4, end: 8, kind: 'speech', speaker: 'A', music: 0 },
      { start: 8, end: 12, kind: 'speech', speaker: 'B', music: 0 },
    ],
  };
  const caps = [
    { id: 'm0', start: 0, end: 4, src: 'Hello.' },
    { id: 'm1', start: 4, end: 8, src: 'welcome' },
    { id: 'm2', start: 8, end: 12, src: 'back.' },
  ];
  const finish = gate();
  let update;
  const requests = [];
  const result = await runPlannedInterpret({
    tabId: 1, sourceUrl: url(name), audioOnly: true, generateFull: true, ttsConcurrency: 1,
    signal: AbortSignal.timeout(5000), settings: { ...settings, asr: {} },
    video: async () => ({ ok: true }),
    openSource: async () => source(caps, 12, {
      analyze: ({ onUpdate }) => { update = onUpdate; onUpdate(rev1); return finish.promise; },
      slice: async (start, seconds) => ({ start, seconds, end: start + seconds, blob: new Blob([rawAudio(start)]) }),
    }),
    getTtsRef: async () => ({ buffer: new TextEncoder().encode('FIXED'), type: 'audio/wav' }),
    voiceRef: async b => b,
    chat: async (_, { messages }) => {
      const { current } = JSON.parse(messages[1].content);
      if (!current) return '';
      return JSON.stringify({ lines: current.map(c => ({ ids: [c.id], zh: translations.get(c.src) })) });
    },
    synthesizeTts: async (_, text, { referenceBlob }) => {
      requests.push([text, await referenceBlob?.text()]);
      return { blob: wav };
    },
    onEvent: event => {
      if (event.type === 'dub_segment' && event.segment.start === 0) {
        update(rev2);
        finish.release(rev2);
      }
    },
  });
  assert.equal(result.complete, true);
  assert.deepEqual(requests[0], ['你好', 'MUSIC_A@0']);
  assert.deepEqual(requests.find(([text]) => text === '欢迎'), ['欢迎', 'CLEAN_A@4'], 'final music classification evicts cached music-contaminated reference');
  assert.deepEqual(requests.find(([text]) => text === '回来。'), ['回来。', 'CLEAN_B@8']);
}

{
  const name = 'revalidate-shared-voice-music';
  const rev1 = {
    duration: 12, stage: 'partial',
    spans: [{ start: 0, end: 12, kind: 'unknown', speaker: null }],
  };
  const rev2 = {
    duration: 12, stage: 'complete', complete: true,
    spans: [
      { start: 0, end: 4, kind: 'music', speaker: null },
      { start: 4, end: 12, kind: 'unknown', speaker: null },
    ],
  };
  const caps = [
    { id: 'u0', start: 0, end: 4, src: 'Hello.' },
    { id: 'u1', start: 4, end: 8, src: 'welcome' },
  ];
  const finish = gate();
  let update;
  const requests = [];
  const result = await runPlannedInterpret({
    tabId: 1, sourceUrl: url(name), audioOnly: true, generateFull: false, diarizationWaitMs: 0, ttsConcurrency: 1,
    signal: AbortSignal.timeout(5000), settings: { ...settings, asr: {} },
    video: async () => ({ ok: true }),
    openSource: async () => source(caps, 12, {
      analyze: ({ onUpdate }) => { update = onUpdate; onUpdate(rev1); return finish.promise; },
      slice: async (start, seconds) => ({ start, seconds, end: start + seconds, blob: new Blob([start < 4 ? 'INTRO_MUSIC' : `SPEECH@${start}`]) }),
    }),
    getTtsRef: async () => null,
    voiceRef: async b => b,
    chat: async (_, { messages }) => {
      const { current } = JSON.parse(messages[1].content);
      if (!current) return '';
      return JSON.stringify({ lines: current.map(c => ({ ids: [c.id], zh: translations.get(c.src) })) });
    },
    synthesizeTts: async (_, text, { referenceBlob }) => {
      requests.push([text, await referenceBlob?.text()]);
      return { blob: wav };
    },
    onEvent: event => {
      if (event.type === 'dub_segment' && event.segment.start === 0) {
        update(rev2);
        finish.release(rev2);
      }
    },
  });
  assert.equal(result.complete, true);
  assert.equal(requests.find(([text]) => text === '欢迎')[1], 'SPEECH@4', 'final music classification evicts shared video voice');
}

// P0-1 probe: preprocessAudio diarization timeout marks archive hasFallbackVoice=true,
// normal playback rejects it, and a later preprocessAudio with full A/B/A diarization regenerates it.
{
  const name = 'p0-1-preprocess-timeout-fallback-archive';
  const targetUrl = url(name);
  const id = videoIdentity(targetUrl);
  const row = { id, url: targetUrl, title: 'P0-1', media: { duration: 12 } };
  const runSettings = { ...settings, asr: {} };
  let opens = 0, ttsCalls = 0;
  const runPreprocess = async (analyzeImpl, extra = {}) => {
    const reqs = [];
    await preprocessAudio(row, runSettings, () => {}, AbortSignal.timeout(5000), {
      openSource: async () => {
        opens++;
        return source(subtitles, 12, {
          analyze: analyzeImpl,
          slice: async (start, seconds) => {
            const turn = spans.find(s => s.start <= start && start < s.end);
            return { start, seconds, end: start + seconds, blob: new Blob([`${turn.speaker}@${start}`]) };
          },
        });
      },
      getTtsRef: async () => ({ buffer: new TextEncoder().encode('FIXED'), type: 'audio/wav' }),
      voiceRef: async b => b,
      chat: async (_, { messages }) => {
        const { current } = JSON.parse(messages[1].content);
        if (!current) return '';
        return JSON.stringify({ lines: current.map(c => ({ ids: [c.id], zh: translations.get(c.src) })) });
      },
      synthesizeTts: async (_, text, { referenceBlob }) => {
        ttsCalls++;
        reqs.push([text, await referenceBlob?.text()]);
        return { blob: wav };
      },
      ...extra,
    });
    return reqs;
  };
  const firstReqs = await runPreprocess(() => new Promise(() => {}), { diarizationWaitMs: 10 });
  assert.equal(firstReqs.length, 1);
  const fallbackArchive = await loadFullMediaArchive(id);
  assert.equal(fallbackArchive?.lines?.some(l => l.fallbackVoice), true, 'timed-out archive marks fallbackVoice on lines');
  assert.equal(fallbackArchive?.hasFallbackVoice, true, 'timed-out archive records hasFallbackVoice=true');
  assert.equal(await loadTimelineArchive(targetUrl, { requireAudio: true }), null, 'normal audio playback rejects fallback-voice archive');

  opens = 0; ttsCalls = 0;
  const secondReqs = await runPreprocess(async () => diarized);
  assert.ok(opens > 0 && ttsCalls >= 3, 'second preprocessAudio regenerates instead of reusing fallback archive');
  assert.deepEqual(secondReqs, [['你好', 'A@0'], ['欢迎', 'B@4'], ['回来。', 'A@0']]);
  const cleanArchive = await loadFullMediaArchive(id);
  assert.equal(cleanArchive?.hasFallbackVoice, false, 'diarized archive clears hasFallbackVoice');
  assert.equal(cleanArchive?.lines?.length, 3);
  assert.ok(await loadTimelineArchive(targetUrl, { requireAudio: true }), 'normal audio playback accepts clean multi-speaker archive');
}

// P0-2 probe: when a revision evicts a speaker's cached reference while a single-speaker line
// of that speaker is mid-TTS, discard the obsolete B@0 output and re-synthesize with clean A@4.
{
  const name = 'p0-2-inflight-evicted-reference';
  const rev1 = {
    duration: 12, stage: 'partial',
    spans: [
      { start: 0, end: 4, kind: 'speech', speaker: 'A' },
      { start: 4, end: 8, kind: 'speech', speaker: 'A' },
      { start: 8, end: 12, kind: 'unknown', speaker: null },
    ],
  };
  const rev2 = {
    duration: 12, stage: 'complete', complete: true,
    spans: [
      { start: 0, end: 4, kind: 'speech', speaker: 'B' },
      { start: 4, end: 8, kind: 'speech', speaker: 'A' },
      { start: 8, end: 12, kind: 'speech', speaker: 'B' },
    ],
  };
  const caps = [
    { id: 'e0', start: 0, end: 4, src: 'Hello.' },
    { id: 'e1', start: 4, end: 8, src: 'welcome' },
    { id: 'e2', start: 8, end: 12, src: 'back.' },
  ];
  const finish = gate();
  const midTts = gate();
  let update;
  const requests = [];
  const published = [];
  let welcomeAttempt = 0;
  const result = await runPlannedInterpret({
    tabId: 1, sourceUrl: url(name), audioOnly: true, generateFull: true, ttsConcurrency: 1,
    signal: AbortSignal.timeout(5000), settings: { ...settings, asr: {} },
    video: async () => ({ ok: true }),
    openSource: async () => source(caps, 12, {
      analyze: ({ onUpdate }) => { update = onUpdate; onUpdate(rev1); return finish.promise; },
      slice: async (start, seconds) => ({
        start, seconds, end: start + seconds,
        blob: new Blob([start < 4 ? `B@${start}` : start < 8 ? `A@${start}` : `B@${start}`]),
      }),
    }),
    getTtsRef: async () => ({ buffer: new TextEncoder().encode('FIXED'), type: 'audio/wav' }),
    voiceRef: async b => b,
    chat: async (_, { messages }) => {
      const { current } = JSON.parse(messages[1].content);
      if (!current) return '';
      return JSON.stringify({ lines: current.map(c => ({ ids: [c.id], zh: translations.get(c.src) })) });
    },
    synthesizeTts: async (_, text, { referenceBlob, signal }) => {
      const ref = await referenceBlob?.text();
      requests.push([text, ref]);
      if (text === '欢迎' && ++welcomeAttempt === 1) {
        update(rev2);
        finish.release(rev2);
        if (signal?.aborted) throw signal.reason;
        await Promise.race([
          midTts.promise,
          new Promise((_, reject) => signal?.addEventListener('abort', () => reject(signal.reason), { once: true })),
        ]);
      }
      return { blob: wav };
    },
    onEvent: event => {
      if (event.type === 'dub_segment') published.push([event.segment.zh, event.segment.speaker]);
    },
  });
  midTts.release();
  assert.equal(result.complete, true);
  const welcomeReqs = requests.filter(([text]) => text === '欢迎');
  assert.equal(welcomeReqs.at(-1)?.[1], 'A@4', 'in-flight line whose reference was evicted must re-synthesize with clean A@4');
  const saved = await archive(name);
  const savedWelcome = saved?.lines?.find(l => l.zh === '欢迎');
  assert.equal(savedWelcome?.speaker, 'A');
  assert.equal(Boolean(savedWelcome?.fallbackVoice), false);
  assert.equal(published.filter(([zh]) => zh === '欢迎').length, 1, 'obsolete B@0 attempt must not be published');
}

// P0-3 probe: concurrent streaming playback (ttsConcurrency=2 + streamPlayback) stays strictly ordered
// [0, 4, 8, 12] when an in-flight 0..12s merged line is re-split while the 12s line finishes first.
{
  const name = 'p0-3-concurrent-stream-resplit-order';
  const spans16 = [
    { kind: 'speech', speaker: 'A', start: 0, end: 4 },
    { kind: 'speech', speaker: 'B', start: 4, end: 8 },
    { kind: 'speech', speaker: 'A', start: 8, end: 12 },
    { kind: 'speech', speaker: 'B', start: 12, end: 16 },
  ];
  const subs16 = [
    { id: 's0', start: 0, end: 4, src: 'Hello' },
    { id: 's1', start: 4, end: 8, src: 'welcome' },
    { id: 's2', start: 8, end: 12, src: 'back.' },
    { id: 's3', start: 12, end: 16, src: 'End.' },
  ];
  const trans16 = new Map([...translations, ['End.', '结束。']]);
  const full16 = { duration: 16, stage: 'complete', complete: true, spans: spans16 };
  const finish = gate();
  const abort = new AbortController();
  let update;
  let startedMerged = false, startedEnd = false, triggeredSplit = false;
  const enqueuedStarts = [];
  const mockStreamPlayer = {
    enqueue: async seg => { enqueuedStarts.push(seg.start); },
    getCurrentSourceTime: () => 0,
    getScheduledSourceTime: () => 0,
    stop: () => {},
  };
  const running = runPlannedInterpret({
    tabId: 1, sourceUrl: url(name), streamPlayback: true, generateFull: true, ttsConcurrency: 2,
    streamPlayer: mockStreamPlayer,
    signal: abort.signal,
    settings: { ...settings, asr: {}, tts: { ...settings.tts, preparationMode: 'progressive', contextMode: 'sentence', playbackMode: 'stream', concurrency: 2 } },
    video: async () => ({ ok: true, currentTime: 0, duration: 16, paused: true, readyState: 4, playbackRate: 1, silenced: true }),
    openSource: async () => source(subs16, 16, {
      analyze: ({ onUpdate }) => { update = onUpdate; return finish.promise; },
      slice: async (start, seconds) => {
        const turn = spans16.find(s => s.start <= start && start < s.end) || spans16[0];
        return { start, seconds, end: start + seconds, blob: new Blob([`${turn.speaker}@${start}`]) };
      },
    }),
    getTtsRef: async () => ({ buffer: new TextEncoder().encode('FIXED'), type: 'audio/wav' }),
    voiceRef: async b => b,
    chat: async (_, { messages }) => {
      const { current } = JSON.parse(messages[1].content);
      if (!current) return '';
      return JSON.stringify({ lines: current.map(c => ({ ids: [c.id], zh: trans16.get(c.src) || c.src })) });
    },
    synthesizeTts: async (_, text, { signal }) => {
      if (text === '你好，欢迎回来。') {
        startedMerged = true;
        if (startedEnd && !triggeredSplit) { triggeredSplit = true; update(full16); finish.release(full16); }
        await new Promise((resolve, reject) => {
          const t = setTimeout(resolve, 150);
          signal?.addEventListener('abort', () => { clearTimeout(t); reject(signal.reason); }, { once: true });
        });
      } else if (text === '结束。') {
        startedEnd = true;
        if (startedMerged && !triggeredSplit) { triggeredSplit = true; update(full16); finish.release(full16); }
      }
      return { blob: wav };
    },
  });
  const outcome = running.then(v => ({ v }), e => ({ e }));
  try {
    await until(() => enqueuedStarts.length >= 4, 5000);
    assert.deepEqual(enqueuedStarts.slice(0, 4), [0, 4, 8, 12], 'concurrent stream playback must remain chronologically ordered after mid-flight re-split');
  } finally {
    finish.release(full16);
    abort.abort();
    await outcome;
  }
}

// Audit P0-A probe: diarization arriving while prepareAudioInputs awaits videoVoice()
// must re-resolve speaker A and synthesize with A@0 rather than archiving B@4 with hasFallbackVoice=false.
{
  const name = 'audit-p0-a-diarization-during-prepare';
  const caps = [
    { id: 'p0', start: 0, end: 4, src: 'Hello.' },
    { id: 'p1', start: 4, end: 8, src: 'welcome back.' },
  ];
  const full = {
    duration: 8, stage: 'complete', complete: true,
    spans: [
      { start: 0, end: 4, kind: 'speech', speaker: 'A' },
      { start: 4, end: 8, kind: 'speech', speaker: 'B' },
    ],
  };
  const finish = gate();
  let update;
  let injectedDuringPrepare = false;
  const requests = [];
  const result = await runPlannedInterpret({
    tabId: 1, sourceUrl: url(name), audioOnly: true, generateFull: true, diarizationWaitMs: 0, ttsConcurrency: 1,
    signal: AbortSignal.timeout(5000), settings: { ...settings, asr: {} },
    video: async () => ({ ok: true }),
    openSource: async () => source(caps, 8, {
      analyze: ({ onUpdate }) => { update = onUpdate; return finish.promise; },
      slice: async (start, seconds) => {
        if (!injectedDuringPrepare && start >= 4) {
          injectedDuringPrepare = true;
          update(full);
          finish.release(full);
        }
        return { start, seconds, end: start + seconds, blob: new Blob([start < 4 ? `A@${start}` : `B@${start}`]) };
      },
    }),
    getTtsRef: async () => null,
    voiceRef: async b => b,
    chat: async (_, { messages }) => {
      const { current } = JSON.parse(messages[1].content);
      if (!current) return '';
      return JSON.stringify({ lines: current.map(c => ({ ids: [c.id], zh: translations.get(c.src) || c.src })) });
    },
    synthesizeTts: async (_, text, { referenceBlob }) => {
      requests.push([text, await referenceBlob?.text()]);
      return { blob: wav };
    },
  });
  assert.equal(result.complete, true);
  assert.deepEqual(requests.find(([text]) => text === '你好'), ['你好', 'A@0'], 'diarization arriving mid-prepareAudioInputs must switch Speaker A from B@4 to A@0');
  const saved = await archive(name);
  assert.equal(saved?.lines?.find(l => l.zh === '你好')?.speaker, 'A');
  assert.equal(saved?.hasFallbackVoice, false);
}

// Audit P0-B probe: an in-flight single-speaker line reassigned from known speaker A to B
// while A's cached reference (strictly 0..4 separated by 4..5 silence) stays clean under rev2.
{
  const name = 'audit-p0-b-known-speaker-reassigned-inflight';
  const rev1 = {
    duration: 13, stage: 'partial',
    spans: [
      { start: 0, end: 4, kind: 'speech', speaker: 'A' },
      { start: 4, end: 5, kind: 'silence', speaker: null },
      { start: 5, end: 9, kind: 'speech', speaker: 'A' },
      { start: 9, end: 13, kind: 'unknown', speaker: null },
    ],
  };
  const rev2 = {
    duration: 13, stage: 'complete', complete: true,
    spans: [
      { start: 0, end: 4, kind: 'speech', speaker: 'A' },
      { start: 4, end: 5, kind: 'silence', speaker: null },
      { start: 5, end: 9, kind: 'speech', speaker: 'B' },
      { start: 9, end: 13, kind: 'speech', speaker: 'A' },
    ],
  };
  const caps = [
    { id: 'r0', start: 0, end: 4, src: 'Hello.' },
    { id: 'r1', start: 5, end: 9, src: 'welcome' },
    { id: 'r2', start: 9, end: 13, src: 'back.' },
  ];
  const finish = gate();
  const midTts = gate();
  let update;
  let welcomeAttempt = 0;
  const requests = [];
  const published = [];
  const result = await runPlannedInterpret({
    tabId: 1, sourceUrl: url(name), audioOnly: true, generateFull: true, ttsConcurrency: 1,
    signal: AbortSignal.timeout(5000), settings: { ...settings, asr: {} },
    video: async () => ({ ok: true }),
    openSource: async () => source(caps, 13, {
      analyze: ({ onUpdate }) => { update = onUpdate; onUpdate(rev1); return finish.promise; },
      slice: async (start, seconds) => ({
        start, seconds, end: start + seconds,
        blob: new Blob([start < 4 ? `A@${start}` : start < 9 ? `B@${start}` : `A@${start}`]),
      }),
    }),
    getTtsRef: async () => null,
    voiceRef: async b => b,
    chat: async (_, { messages }) => {
      const { current } = JSON.parse(messages[1].content);
      if (!current) return '';
      return JSON.stringify({ lines: current.map(c => ({ ids: [c.id], zh: translations.get(c.src) || c.src })) });
    },
    synthesizeTts: async (_, text, { referenceBlob, signal }) => {
      const ref = await referenceBlob?.text();
      requests.push([text, ref]);
      if (text === '欢迎' && ++welcomeAttempt === 1) {
        update(rev2);
        finish.release(rev2);
        if (signal?.aborted) throw signal.reason;
        await Promise.race([
          midTts.promise,
          new Promise((_, reject) => signal?.addEventListener('abort', () => reject(signal.reason), { once: true })),
        ]);
      }
      return { blob: wav };
    },
    onEvent: event => {
      if (event.type === 'dub_segment') published.push([event.segment.zh, event.segment.speaker]);
    },
  });
  midTts.release();
  assert.equal(result.complete, true);
  assert.equal(requests.filter(([text]) => text === '欢迎').at(-1)?.[1], 'B@5', 'known-speaker reassignment A->B mid-TTS (with A ref clean at 0..4) must re-synthesize with B@5');
  assert.equal(published.filter(([zh]) => zh === '欢迎').length, 1);
  const saved = await archive(name);
  const savedWelcome = saved?.lines?.find(l => l.zh === '欢迎');
  assert.equal(savedWelcome?.speaker, 'B');
  assert.equal(saved?.hasFallbackVoice, false);
}

// Audit P0-C probe: ttsConcurrency=1 prefetch awaiting previous.result when rev2 reassigns 5..9 A->B
// while A's reference at 0..4 stays clean must invalidate the stale prefetch and synthesize B@5.
{
  const name = 'audit-p0-c-prefetch-await-reassignment';
  const rev1 = {
    duration: 13, stage: 'partial',
    spans: [
      { start: 0, end: 4, kind: 'speech', speaker: 'A' },
      { start: 4, end: 5, kind: 'silence', speaker: null },
      { start: 5, end: 9, kind: 'speech', speaker: 'A' },
      { start: 9, end: 13, kind: 'unknown', speaker: null },
    ],
  };
  const rev2 = {
    duration: 13, stage: 'complete', complete: true,
    spans: [
      { start: 0, end: 4, kind: 'speech', speaker: 'A' },
      { start: 4, end: 5, kind: 'silence', speaker: null },
      { start: 5, end: 9, kind: 'speech', speaker: 'B' },
      { start: 9, end: 13, kind: 'speech', speaker: 'A' },
    ],
  };
  const caps = [
    { id: 'pf0', start: 0, end: 4, src: 'Hello.' },
    { id: 'pf1', start: 5, end: 9, src: 'welcome' },
    { id: 'pf2', start: 9, end: 13, src: 'back.' },
  ];
  const finish = gate();
  const holdPrefetch = gate();
  let update;
  let heldPrefetchOnce = false;
  const requests = [];
  const result = await runPlannedInterpret({
    tabId: 1, sourceUrl: url(name), audioOnly: true, generateFull: true, ttsConcurrency: 1,
    signal: AbortSignal.timeout(5000), settings: { ...settings, asr: {} },
    video: async () => ({ ok: true }),
    openSource: async () => source(caps, 13, {
      analyze: ({ onUpdate }) => { update = onUpdate; onUpdate(rev1); return finish.promise; },
      slice: async (start, seconds) => {
        if (!heldPrefetchOnce && start >= 5 && start < 9) {
          heldPrefetchOnce = true;
          await holdPrefetch.promise;
        }
        return {
          start, seconds, end: start + seconds,
          blob: new Blob([start < 4 ? `A@${start}` : start < 9 ? `B@${start}` : `A@${start}`]),
        };
      },
    }),
    getTtsRef: async () => null,
    voiceRef: async b => b,
    chat: async (_, { messages }) => {
      const { current } = JSON.parse(messages[1].content);
      if (!current) return '';
      return JSON.stringify({ lines: current.map(c => ({ ids: [c.id], zh: translations.get(c.src) || c.src })) });
    },
    synthesizeTts: async (_, text, { referenceBlob }) => {
      const ref = await referenceBlob?.text();
      requests.push([text, ref]);
      if (text === '你好') {
        // Let line 0 finish TTS so main loop enters await previous.result on line 1 (5..9),
        // then inject rev2 (A->B) right before releasing the held prefetch slice!
        setTimeout(() => {
          update(rev2);
          finish.release(rev2);
          holdPrefetch.release();
        }, 25);
      }
      return { blob: wav };
    },
  });
  holdPrefetch.release();
  assert.equal(result.complete, true);
  assert.deepEqual(requests.find(([text]) => text === '欢迎'), ['欢迎', 'B@5'], 'stale prefetch resolved after rev2 A->B reassignment must not synthesize with A@0');
  const saved = await archive(name);
  assert.equal(saved?.lines?.find(l => l.zh === '欢迎')?.speaker, 'B');
  assert.equal(saved?.hasFallbackVoice, false);
}

console.log('PASS multispeaker interpretation: staged diarization, live/in-TTS/cached re-split, voice recovery, entrypoint & baseline upgrade handling, reference revalidation, P0-1/2/3 & audit P0-A/B/C probes');
