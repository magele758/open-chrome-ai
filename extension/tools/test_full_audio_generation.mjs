import assert from 'node:assert/strict';
import { session, until } from './interpret-test-harness.mjs';
import { installMemoryIndexedDB } from './idb_mem.mjs';
import { runPlannedInterpret } from '../lib/planned-interpret.js';
import { encodeMonoWav } from '../lib/tts.js';
import { loadFullMediaArchive, composeCompactDubTrack } from '../lib/audio-composer.js';
import { videoIdentity } from '../lib/library.js';
import { createVideoDubCache, clearVideoDubCache, dubKey, writeDubCache, pruneDubCache } from '../lib/dub-cache.js';
import { idbSet } from '../lib/idb-kv.js';
import { preprocessAudio } from '../lib/preprocess-audio.js';
import { loadTimelineArchive, playTimelineArchive } from '../lib/timeline-archive.js';
const db = installMemoryIndexedDB();
const url = 'https://www.youtube.com/watch?v=full-audio-test';
const videoId = videoIdentity(url);
const cachePrefix = id => `dub-v2:video:${encodeURIComponent(id)}:`;
function cachedAudio(id) {
  const prefix = cachePrefix(id);
  const audio = new Map();
  for (const key of db.keys(prefix)) {
    const entry = db.get(key);
    const value = entry?.value;
    if (value?.blobBuffer || value?.backgroundBuffer || value?.blob || value?.backgroundBlob || value?.audioRefKey || value?.__dubAudioRef) {
      audio.set(key.slice(prefix.length), entry);
    }
  }
  return audio;
}
const blob = encodeMonoWav(new Float32Array(2400).fill(.1), 24000);
let chatCalls = 0, ttsCalls = 0;
const source = {
  duration: 180,
  subtitles: Array.from({ length: 30 }, (_, i) => ({ start: i * 6, end: i * 6 + 5, text: `Sentence ${i}` })),
  analyze: async () => { throw Error('no analysis'); },
  slice: async (start, seconds) => ({ start, end: start + seconds, seconds, blob }), close: async () => {},
};
const settings = { text: { baseUrl: 'https://text.test', model: 'm' }, tts: { baseUrl: 'https://tts.test', preparationMode: 'progressive' } };
async function run(extra = {}) {
  const events = [];
  const result = await runPlannedInterpret({
    sourceUrl: url, tabId: 1, audioOnly: true, generateFull: true, settings,
    signal: AbortSignal.timeout(10000),
    // No playback at all: generation must still cover the entire source.
    getAudioPlayhead: () => 0, getAudioScheduledTime: () => 0, isAudioActive: () => false,
    video: async cmd => { assert(['pick', 'media'].includes(cmd)); return { ok: true }; },
    openSource: async () => source, getTtsRef: async () => null, voiceRef: async () => null,
    chat: async (_, { messages }) => {
      chatCalls++;
      return JSON.stringify({ lines: JSON.parse(messages[1].content).current.map(c => ({ ids: [c.id], zh: `译文 ${c.src}` })) });
    },
    synthesizeTts: async () => { ttsCalls++; return { blob }; }, audioDuration: async () => .1,
    ...extra, onEvent: ev => { events.push(ev); extra.onEvent?.(ev); },
  });
  return { events, result };
}
let beforeArchive, afterArchive;
const first = await run({ onEvent: ev => {
  if (ev.type === 'dub_segment') beforeArchive = cachedAudio(videoId);
  if (ev.type === 'archive_saved') afterArchive = cachedAudio(videoId);
} });
assert.equal(first.result.lines.length, 30);
assert.equal(ttsCalls, 30);
const archive = await loadFullMediaArchive(videoId);
assert.equal(archive.complete, true);
assert.equal(archive.timelineMode, 'compact-mapped');
assert.equal(archive.audioBuffer, null);
assert.equal(archive.compactCues.length, 30);
assert(archive.compactAudioBlob.size > 100);
assert(Math.abs(archive.compactDuration - (30 * .1 + 29 * .25)) < .01);
assert(first.events.some(e => e.type === 'archive_saved'));
const payloads = [...beforeArchive.values()].filter(entry => entry.value.blobBuffer);
const aliases = [...beforeArchive.values()].filter(entry => entry.value.audioRefKey);
assert.equal(payloads.length, 30, 'Each synthesized sentence stores one audio buffer');
assert.equal(aliases.length, 60, 'Fit and stable keys hold references');
for (const { value } of aliases) {
  assert.equal(value.blobBuffer, undefined);
  assert.equal(value.backgroundBuffer, undefined);
  assert.equal(beforeArchive.get(value.audioRefKey)?.value.zh, value.zh);
}
assert.equal(afterArchive.size, 0, 'Archive event follows removal of payloads and references');
assert.ok(db.keys(cachePrefix(videoId)).some(key => db.get(key)?.value?.lines?.length === 30));
console.log('PASS: full generation without playback produces all 30 segments and a downloadable joined WAV');

const archiveKey = `pl.media.archive.${videoId}`;
const storedArchive = db.get(archiveKey);
const compactBytes = storedArchive.compactAudioBuffer;
let audioReads = 0;
Object.defineProperty(storedArchive, 'compactAudioBuffer', {
  configurable: true,
  get() { audioReads++; return compactBytes; },
});
try {
  assert.equal(await preprocessAudio({ id: videoId, url }, { asr: settings.asr }, () => {}), archive.expireAt);
  assert.equal(audioReads, 0, 'the queue reuses completed archive metadata without accessing audio');
} finally {
  Object.defineProperty(storedArchive, 'compactAudioBuffer', { value: compactBytes, writable: true, configurable: true });
}
assert.ok(compactBytes.byteLength > 65_536);
const validatedBytes = [];
const blobArrayBuffer = Blob.prototype.arrayBuffer;
Blob.prototype.arrayBuffer = function () {
  validatedBytes.push(this.size);
  return blobArrayBuffer.call(this);
};
try {
  assert.equal((await loadTimelineArchive(url)).audioBlob.size, compactBytes.byteLength);
  await idbSet(archiveKey, { ...storedArchive, compactAudioBuffer: compactBytes.slice(0, -1) });
  assert.equal(await loadTimelineArchive(url), null, 'a long WAV missing its last byte cannot be replayed');
  assert.deepEqual(validatedBytes, [65_536, 65_536]);
} finally {
  Blob.prototype.arrayBuffer = blobArrayBuffer;
  await idbSet(archiveKey, storedArchive);
}
console.log('PASS: queue reuse reads metadata and archived WAV playback validates only the prefix');

const playbackStates = [
  { currentTime: 5 },
  { currentTime: 5, paused: true },
  { currentTime: 3 },
  { currentTime: 9 },
  { ended: true },
];
const playbackEvents = [], pollDelays = [];
const nativeSetTimeout = globalThis.setTimeout;
globalThis.setTimeout = (callback, delay, ...args) => {
  if (delay === 100 || delay === 400) {
    pollDelays.push(delay);
    delay = 0;
  }
  return nativeSetTimeout(callback, delay, ...args);
};
try {
  await playTimelineArchive({ audioBlob: archive.compactAudioBlob, lines: [
    { id: 'same', start: 4, end: 7, zh: 'first in original order' },
    { id: 'same', start: 0, end: 6, zh: 'earlier onset' },
  ] }, {
    video: async cmd => ({ ok: true, paused: false, readyState: 4, ...(cmd === 'state' && playbackStates.shift()) }),
    signal: new AbortController().signal,
    onEvent: event => playbackEvents.push(event),
    wantOriginalAudio: () => true,
    createAudio: () => ({ currentTime: 0, paused: true,
      play() { this.paused = false; return Promise.resolve(); },
      pause() { this.paused = true; },
    }),
  });
} finally {
  globalThis.setTimeout = nativeSetTimeout;
}
assert.deepEqual(pollDelays, [400, 100, 100]);
assert.deepEqual(playbackEvents.filter(event => event.type === 'line').map(line => line.zh), ['first in original order', 'earlier onset']);
assert.equal(playbackEvents.at(-1).clearLine, true);
console.log('PASS: archived playback polls at 400 ms when paused and preserves overlapping captions');

chatCalls = ttsCalls = 0;
let secondRunAudioKeys = 0;
const second = await run({ onEvent: ev => {
  if (ev.type === 'dub_segment') secondRunAudioKeys = Math.max(secondRunAudioKeys, cachedAudio(videoId).size);
} });
assert.equal(chatCalls, 0, 'Complete plan must bypass translation');
assert.equal(ttsCalls, 0, 'Generated audio must be reused');
assert.equal(second.events.filter(e => e.type === 'generation_progress').at(-1).reused, 30);
assert.equal(secondRunAudioKeys, 0, 'Reusing the archive does not restore dub-v2 audio records');
assert.equal(second.events.find(e => e.type === 'archive_saved').archive.createdAt, archive.createdAt,
  'Fully reused audio keeps the original archive instead of encoding it again');
console.log('PASS: second run makes zero translation and zero TTS calls');
const key = await dubKey({ legacy: 'shared' });
await writeDubCache(key, ['old']);
const other = await createVideoDubCache('another-video');
await other.set(key, ['keep']);
await clearVideoDubCache(videoId);
await pruneDubCache();
assert.equal(await (await createVideoDubCache(videoId)).get(key), null, 'Clear disables legacy fallback');
assert.deepEqual(await other.get(key), ['keep']);
chatCalls = ttsCalls = 0;
await run();
assert(chatCalls > 0);
assert.equal(ttsCalls, 30);
chatCalls = ttsCalls = 0;
await run();
assert.equal(chatCalls, 0);
assert.equal(ttsCalls, 0, 'New archives can be reused after explicit regeneration');
console.log('PASS: clearing one video forces regeneration without clearing another video');
await assert.rejects(composeCompactDubTrack([{ blob: new Blob(['invalid']) }]), /无法解码/);
console.log('PASS: corrupt segments fail export instead of silently producing an incomplete file');
const cancelledUrl = 'https://www.youtube.com/watch?v=cancelled-full-audio';
const abort = new AbortController();
await assert.rejects(run({ sourceUrl: cancelledUrl, signal: abort.signal,
  onEvent: ev => { if (ev.type === 'dub_segment') abort.abort(); },
}), error => error.name === 'AbortError');
assert.equal(await loadFullMediaArchive(videoIdentity(cancelledUrl)), null);
console.log('PASS: cancellation never publishes a partial file as a completed archive');

// The first translated window and its emitted audio survive transfer to a fresh worker.
const handoffUrl = 'https://www.youtube.com/watch?v=handoff-progress';
const translated = [], synthesized = [];
const handoff = {
  sourceUrl: handoffUrl,
  chat: async (_, { messages }) => {
    const { current } = JSON.parse(messages[1].content);
    translated.push(...current.map(c => c.src));
    return JSON.stringify({ lines: current.map(c => ({ ids: [c.id], zh: '译文 ' + c.src })) });
  },
  synthesizeTts: async (_, text) => { synthesized.push(text); return { blob }; },
};
const transfer = new AbortController();
await assert.rejects(run({ ...handoff, signal: transfer.signal, onEvent: e => {
  if (e.type === 'dub_segment') transfer.abort();
} }), { name: 'AbortError' });
const handoffId = videoIdentity(handoffUrl);
const committed = cachedAudio(handoffId);
let firstResumedAudio;
const finished = await run({ ...handoff, onEvent: ev => {
  if (ev.type === 'dub_segment') firstResumedAudio ??= cachedAudio(handoffId);
} });
assert.equal(finished.result.lines.length, 30);
assert.equal(new Set(synthesized).size, 30);
assert.equal(synthesized.length, 30, 'completed audio is not synthesized again');
assert.equal(translated.filter(text => text === 'Sentence 0').length, 1);
assert.equal(committed.size, 3);
for (const [key, entry] of committed) {
  assert.equal(firstResumedAudio.get(key), entry, 'The stable hit must not rewrite its cached entries');
}
console.log('PASS partial handoff reuses committed translations and audio before finishing the archive');

// An offline provider must not consume another retry budget for every remaining line.
const outageUrl = 'https://www.youtube.com/watch?v=offline-full-audio';
const attempted = [];
await assert.rejects(run({ sourceUrl: outageUrl, synthesizeTts: async (_, line) => {
  attempted.push(line);
  if (attempted.length === 1) return { blob };
  throw new TypeError('Failed to fetch');
} }), /处理已停止.*Failed to fetch/);
assert.equal(attempted.length, 3);
assert.equal(attempted[1], attempted[2]);
assert.equal(await loadFullMediaArchive(videoIdentity(outageUrl)), null);
const resumedLines = [];
await run({ sourceUrl: outageUrl, synthesizeTts: async (_, line) => {
  resumedLines.push(line);
  return { blob };
} });
assert.equal(resumedLines.length, 29);
assert(!resumedLines.includes(attempted[0]));
console.log('PASS offline TTS stops the job and retry preserves completed audio');

// A held playhead must not delay saving a fully generated live dub.
const liveUrl = 'https://video.test/live-auto-save';
const live = session({
  sourceUrl: liveUrl, settings, generateFull: true, openSource: async () => source,
  voiceRef: async () => blob, synthesizeTts: async () => ({ blob }),
});
try {
  await until(() => live.events.some(e => e.type === 'archive_saved'), 10000);
  const saved = await loadFullMediaArchive(videoIdentity(liveUrl));
  assert(saved.complete && saved.compactAudioBlob.size > 100);
  assert.equal(live.state.currentTime, 0);
  assert.equal(live.events.filter(e => e.type === 'archive_saved').length, 1);
} finally { await live.stop(); }
console.log('PASS completed audio saves once while the live player is still open');

// Changing TTS endpoint or durationFactor must bypass archive sentence reuse and synthesize fresh clips.
ttsCalls = 0;
await run({
  settings: {
    ...settings,
    tts: { ...settings.tts, baseUrl: 'https://tts-other.test', durationFactor: 1.2 },
  },
});
assert.equal(ttsCalls, 30, 'different TTS identity must bypass archived clips and synthesize all 30 lines');
console.log('PASS archive sentence reuse respects TTS identity');

{
  chatCalls = ttsCalls = 0;
  const subtitleOnlyUrl = 'https://www.youtube.com/watch?v=subtitle-only-offline';
  const offline = await run({
    settings: { text: settings.text },
    sourceUrl: subtitleOnlyUrl,
  });
  assert.equal(offline.result.lines.length, 30);
  assert.equal(ttsCalls, 0);
  const progress = offline.events.filter(event => event.type === 'generation_progress');
  assert.ok(progress.length);
  assert.equal(progress.at(-1).ready, 30);
  assert.equal(progress.at(-1).generated, 30);
  assert.equal(offline.events.find(event => event.type === 'archive_saved').mode, 'subtitle');
  const archive = await loadFullMediaArchive(videoIdentity(subtitleOnlyUrl));
  assert.equal(archive.timelineMode, 'subtitle-only');
  assert.equal(archive.complete, true);
  assert.equal(archive.lines.length, 30);
  assert.equal(archive.audioBuffer ?? null, null);
  assert.equal(archive.compactAudioBuffer ?? null, null);
  assert.equal(archive.compactAudioBlob ?? null, null);
  const timeline = await loadTimelineArchive(subtitleOnlyUrl, { requireAudio: false });
  assert.equal(timeline.subtitleOnly, true);
  assert.equal(timeline.lines.length, 30);
  assert.equal(await loadTimelineArchive(subtitleOnlyUrl, { requireAudio: true }), null);
  console.log('PASS: full generation without TTS saves a subtitle-only archive');
}

{
  const liveUrl = 'https://www.youtube.com/watch?v=subtitle-only-live';
  const live = session({
    sourceUrl: liveUrl,
    settings: { text: settings.text },
    generateFull: true,
    openSource: async () => source,
    voiceRef: async () => blob,
    synthesizeTts: async () => { throw new Error('tts must not run'); },
  });
  try {
    await until(() => live.events.some(event => event.type === 'archive_saved'), 10000);
    const savedEvents = live.events.filter(event => event.type === 'archive_saved');
    assert.equal(savedEvents.length, 1);
    assert.equal(savedEvents[0].mode, 'subtitle');
    assert.equal(live.state.currentTime, 0);
    const saved = await loadFullMediaArchive(videoIdentity(liveUrl));
    assert.equal(saved.timelineMode, 'subtitle-only');
    assert.equal(saved.complete, true);
    const timeline = await loadTimelineArchive(liveUrl, { requireAudio: false });
    assert.ok(timeline);
    assert.equal(timeline.subtitleOnly, true);
    assert.equal(await loadTimelineArchive(liveUrl, { requireAudio: true }), null);
  } finally {
    await live.stop();
  }
  console.log('PASS: live generation without TTS saves subtitles once while playback stays at 0');
}

{
  const subtitleUrl = 'https://www.youtube.com/watch?v=subtitle-only-queue';
  const noTts = { text: settings.text };
  let subtitleChat = 0, subtitleTts = 0;
  const hooks = {
    openSource: async () => source,
    getTtsRef: async () => null,
    voiceRef: async () => null,
    audioDuration: async () => .1,
    chat: async (_, { messages }) => {
      subtitleChat++;
      return JSON.stringify({ lines: JSON.parse(messages[1].content).current.map(c => ({ ids: [c.id], zh: `译文 ${c.src}` })) });
    },
    synthesizeTts: async () => { subtitleTts++; return { blob }; },
  };
  const messages = [];
  const id = videoIdentity(subtitleUrl);
  const row = { id, url: subtitleUrl, title: '纯字幕' };
  const expiry = await preprocessAudio(row, noTts, message => messages.push(message), undefined, hooks);
  assert.ok(subtitleChat > 0);
  assert.equal(subtitleTts, 0);
  assert.ok(messages.some(message => message.includes('已翻译')));
  assert.ok(!messages.some(message => message.includes('已配音')));
  const archive = await loadFullMediaArchive(id);
  assert.equal(archive.timelineMode, 'subtitle-only');
  assert.equal(archive.complete, true);
  assert.equal(expiry, archive.expireAt);
  const chatsAfterFirst = subtitleChat;
  const second = await preprocessAudio(row, noTts, () => { throw new Error('reuse must not report progress'); }, undefined, hooks);
  assert.equal(second, expiry);
  assert.equal(subtitleChat, chatsAfterFirst);
  const ttsSettings = { text: settings.text, tts: { baseUrl: 'https://tts.test', preparationMode: 'progressive' } };
  const upgradedMessages = [];
  const upgraded = await preprocessAudio(row, ttsSettings, message => upgradedMessages.push(message), undefined, hooks);
  assert.equal(subtitleChat, chatsAfterFirst);
  assert.equal(subtitleTts, 30);
  assert.ok(upgradedMessages.some(message => message.includes('已配音')));
  const upgradedArchive = await loadFullMediaArchive(id);
  assert.equal(upgradedArchive.timelineMode, 'compact-mapped');
  assert.equal(upgradedArchive.complete, true);
  assert.ok(upgradedArchive.compactAudioBlob.size > 100);
  assert.equal(typeof upgraded, 'number');
  const queuedTimeline = await loadTimelineArchive(subtitleUrl);
  assert.ok(queuedTimeline.audioBlob.size > 0);
  assert.notEqual(await loadTimelineArchive(subtitleUrl, { requireAudio: true }), null);
  console.log('PASS: subtitle queue reuses the translation, then dubs all 30 lines after TTS is configured');
}
