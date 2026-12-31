import assert from 'node:assert/strict';
import { isSpeakerReferenceClean, prepareSpeakerReference } from '../lib/interpret-reference.js';

const speech = (start, end, speaker, extra = {}) => ({ start, end, speaker, kind: 'speech', ...extra });
const music = (start, end) => ({ start, end, kind: 'music', speaker: null });

function fixture() {
  const attempts = [];
  const source = {
    slice: async (start, seconds) => {
      attempts.push([start, seconds]);
      return { blob: new Blob([String(start)]) };
    },
  };
  return { attempts, source };
}

// 1. The established pause-recovery order stays intact: start, middle, end.
{
  const { attempts, source } = fixture();
  const ref = await prepareSpeakerReference({
    line: speech(60, 61, 'A'), spans: [speech(0, 14, 'A'), speech(20, 30, 'B')],
    source, voiceRef: async b => Number(await b.text()) === 7 ? new Blob(['A']) : null,
  });
  assert.equal(await ref.text(), 'A');
  assert.deepEqual(attempts, [[0, 7], [3.5, 7], [7, 7]]);
}

// 2. A turn with light background music (score above the limit) is never sampled,
//    even if it is the longest turn of that speaker.
{
  const { attempts, source } = fixture();
  const ref = await prepareSpeakerReference({
    line: speech(60, 61, 'A'),
    spans: [speech(0, 20, 'A', { music: .12 }), speech(30, 40, 'A')],
    source, voiceRef: async b => Number(await b.text()) === 30 ? new Blob(['A']) : null,
  });
  assert.equal(await ref.text(), 'A');
  assert.deepEqual(attempts, [[30, 7]], 'only the clean turn is sampled');
  assert.ok(attempts.every(([start, seconds]) => start >= 30 && start + seconds <= 40), 'no slice touches the music turn');
}

// 3. A music span inside a clean turn is cut out instead of poisoning every window.
{
  const { attempts, source } = fixture();
  const ref = await prepareSpeakerReference({
    line: speech(60, 61, 'A'),
    spans: [speech(0, 14, 'A'), music(5, 8), speech(20, 30, 'B')],
    source, voiceRef: async b => Number(await b.text()) === 8 ? new Blob(['A']) : null,
  });
  assert.equal(await ref.text(), 'A');
  assert.deepEqual(attempts, [[0, 5], [8, 6]]);
  assert.ok(attempts.every(([start, seconds]) => start + seconds <= 5 || start >= 8), 'no window overlaps the music span');
  assert.ok(attempts.every(([start, seconds]) => start + seconds <= 14), 'never borrows speaker B');
}

// 4. Diarization says that moment is someone else: the line's own audio is not sampled either.
{
  const { attempts, source } = fixture();
  const ref = await prepareSpeakerReference({
    line: speech(60, 61, 'A'),
    spans: [speech(0, 10, 'A', { music: .4 }), speech(20, 30, 'B'), speech(60, 61, 'B')],
    source, voiceRef: async () => new Blob(['wrong']),
  });
  assert.equal(ref, null, 'no reference beats another speaker\'s voice');
  assert.deepEqual(attempts, [], 'speaker B is never sampled for A');
}

// 5. An unlabeled cue overlapping two speakers only samples the single-voice part.
{
  const { attempts, source } = fixture();
  const ref = await prepareSpeakerReference({
    line: speech(0, 10, 'unassigned:subtitle:0'),
    spans: [speech(0, 4, 'A'), speech(2, 10, 'B')],
    source, voiceRef: async b => Number(await b.text()) === 4 ? new Blob(['C']) : null,
  });
  assert.equal(await ref.text(), 'C');
  assert.deepEqual(attempts, [[0, 2], [4, 6]]);
  assert.ok(attempts.every(([start, seconds]) => start + seconds <= 2 || start >= 4), 'overlap region is skipped');
}

// 6. Short cues are skipped instead of cloning from a fragment; a full second still counts.
{
  const { attempts, source } = fixture();
  const ref = await prepareSpeakerReference({
    line: speech(10, 10.4, 'unassigned:subtitle:0'), spans: [],
    source, voiceRef: async () => new Blob(['fragment']),
  });
  assert.equal(ref, null);
  assert.deepEqual(attempts, []);
  const oneSecond = await prepareSpeakerReference({
    line: speech(10, 11, 'unassigned:subtitle:0'), spans: [],
    source, voiceRef: async () => new Blob(['ok']),
  });
  assert.equal(await oneSecond.text(), 'ok');
  assert.deepEqual(attempts, [[10, 1]]);
}

// 7. A cue carrying background music is not used as its own fallback reference.
{
  const { attempts, source } = fixture();
  const ref = await prepareSpeakerReference({
    line: speech(10, 11, 'A', { music: .2 }), spans: [],
    source, voiceRef: async () => new Blob(['music']),
  });
  assert.equal(ref, null);
  assert.deepEqual(attempts, []);
}

// 8. An overlapping turn still uses the speaker's clean solo turn, never its mixed window.
{
  const { attempts, source } = fixture();
  const ref = await prepareSpeakerReference({
    line: speech(10, 11, 'A', { overlap: true }),
    spans: [speech(0, 4, 'A'), speech(10, 11, 'A', { overlap: true })],
    source, voiceRef: async b => Number(await b.text()) === 0 ? new Blob(['A']) : null,
  });
  assert.equal(await ref.text(), 'A');
  assert.deepEqual(attempts, [[0, 4]], 'the overlapping window is never sampled');
}

// 9. A known speaker with only 0.35s of confirmed speech and 2.65s of unclassified
//    audio must never sample the whole 3.0s line as that speaker's voice.
{
  const { attempts, source } = fixture();
  const ref = await prepareSpeakerReference({
    line: speech(0, 3, 'A'),
    spans: [speech(0, 0.35, 'A'), { start: 0.35, end: 3, kind: 'unknown', speaker: null }],
    source, voiceRef: async () => new Blob(['contaminated']),
  });
  assert.equal(ref, null, 'sub-second confirmed speech plus unknown tail yields no reference');
  assert.deepEqual(attempts, [], 'unclassified audio is never sliced for a known speaker');

  const sparse = await prepareSpeakerReference({
    line: speech(0, 3, 'A'),
    spans: [speech(0, 0.35, 'A')],
    source, voiceRef: async () => new Blob(['contaminated']),
  });
  assert.equal(sparse, null, 'sparse spans do not fall back to unsampled line tail');
  assert.deepEqual(attempts, []);
}

// 10. Reference revalidation evicts cached intervals contradicted by revised spans.
{
  const refA = { start: 0, end: 4, speaker: 'A' };
  const shared = { start: 0, end: 4, speaker: null };
  assert.equal(isSpeakerReferenceClean(refA, [speech(0, 4, 'A'), speech(4, 8, 'B')]), true);
  assert.equal(isSpeakerReferenceClean(refA, [speech(0, 4, 'B'), speech(4, 8, 'A')]), false, 'speaker reassignment evicts A');
  assert.equal(isSpeakerReferenceClean(refA, [speech(0, 2, 'A'), speech(2, 4, 'B')]), false, 'partial reassignment evicts A');
  assert.equal(isSpeakerReferenceClean(refA, [music(0, 4), speech(4, 8, 'A')]), false, 'final music span evicts A');
  assert.equal(isSpeakerReferenceClean(refA, [speech(0, 4, 'A', { music: .25 }), speech(4, 8, 'A')]), false, 'final music score evicts A');
  assert.equal(isSpeakerReferenceClean(refA, [{ start: 0, end: 4, kind: 'unknown', speaker: null }]), false, 'unknown span evicts A');
  assert.equal(isSpeakerReferenceClean(refA, [{ start: 0, end: 4, kind: 'silence', speaker: null }]), false, 'silence span evicts A');
  assert.equal(isSpeakerReferenceClean(shared, [music(0, 4), { start: 4, end: 8, kind: 'unknown', speaker: null }]), false, 'final music evicts shared voice');
  assert.equal(isSpeakerReferenceClean(shared, [speech(0, 4, 'A', { music: .25 })]), false, 'music score evicts shared voice');
  assert.equal(isSpeakerReferenceClean(shared, [speech(0, 2, 'A'), speech(2, 4, 'B')]), false, 'multi-speaker interval evicts shared voice');
  assert.equal(isSpeakerReferenceClean(shared, [speech(0, 4, 'A'), speech(4, 8, 'B')]), true, 'single clean speaker keeps shared voice');
}

console.log('PASS speaker reference hardening: pause order, music-score and music-span exclusion, cross-speaker isolation, overlap trimming, short-cue skip, overlapping-turn solo fallback, unknown-tail exclusion, revision revalidation');
