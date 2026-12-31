import assert from 'node:assert/strict';
import { stripSubtitleDirections } from '../lib/subtitle-text.js';
import {
  validateAnalysis, recognitionWindows, validateDubTranslation, fitDub, continuousReadySeconds, voiceCandidates,
  parseTolerantJson, subtitleLeadGap, knownQuietUntil, subtitleSpeaker, reconcileAnalysisDuration,
  subtitleSentenceWindowEnd, diarizedHorizon, lineSpansMultipleSpeakers,
} from '../lib/dub-timeline.js';
const spans = [
  {start:0,end:3,kind:'music',speaker:null},
  {start:3,end:8,kind:'speech',speaker:'A'},
  {start:8,end:10,kind:'speech',speaker:'B'},
  {start:10,end:12,kind:'speech',speaker:null,overlap:true},
  {start:12,end:15,kind:'silence',speaker:null},
];
assert.equal(validateAnalysis({duration:15,spans},15),spans);
assert.throws(()=>validateAnalysis({duration:15,spans:spans.slice(1)},15),/缺口/);
assert.deepEqual(recognitionWindows(spans).map(s=>[s.start,s.end,s.speaker]),[[3,8,'A'],[8,10,'B'],[10,12,null]]);
assert.equal(voiceCandidates(spans).size,1,'only a clean single speaker >=3s is a voice reference');
const cues=[{id:'1',start:3,end:8,src:'Question?',speaker:'A'},{id:'2',start:8,end:10,src:'No.',speaker:'B'}];
assert.throws(()=>validateDubTranslation({lines:[{ids:['1','2'],zh:'一起'}]},cues),/不同说话人/);
assert.throws(()=>validateDubTranslation({lines:[{ids:['1'],zh:'问题'}]},cues),/遗漏/);
const lines=validateDubTranslation({lines:[{ids:['1'],zh:'问题？'},{ids:['2'],zh:'不。'}]},cues);
assert.equal(continuousReadySeconds(lines,new Map([['1',true]]),0,15),8,'a future ready segment does not bridge a failed preceding segment');
assert.equal(continuousReadySeconds(lines,new Map([['2',true]]),0,15),3);
const fitted=fitDub(lines[0],8,8);
assert.equal(fitted.slotEnd,8); assert.equal(fitted.rate,1.12); assert(fitted.holdSeconds>2);
assert.equal(fitDub(lines[0],6,10).slotEnd,9.5,'limited borrowing of silence');

// Tolerant JSON parsing tests
// 1. Unescaped quotes inside "zh" (Expected ',' or '}' after property value in JSON at position 42)
const malformedWithQuotes = '{"lines":[{"ids":["0:14"],"zh":"他说"好的"然后离开"}]}';
const parsedQuotes = parseTolerantJson(malformedWithQuotes);
assert.equal(parsedQuotes.lines[0].zh, '他说"好的"然后离开');

// 2. Markdown fence with conversational wrapper text
const fenceWrapped = '思考完成，这里是口播稿：\n```json\n{"lines":[{"ids":["1"],"zh":"这是内容"}]}\n```\n请确认。';
const parsedFence = parseTolerantJson(fenceWrapped);
assert.equal(parsedFence.lines[0].zh, '这是内容');

// 3. Thinking tags
const thinkWrapped = '<think>分析角色语气并调整节奏...</think>{"lines":[{"ids":["1"],"zh":"思考后译文"}]}';
const parsedThink = parseTolerantJson(thinkWrapped);
assert.equal(parsedThink.lines[0].zh, '思考后译文');

// 4. Trailing commas & unescaped newline
const trailingComma = '{"lines":[{"ids":["1"],"zh":"换行\\n引文\\"测试\\"",},],}';
const parsedTrailing = parseTolerantJson(trailingComma);
assert.equal(parsedTrailing.lines[0].zh, '换行\n引文"测试"');

// 5. validateDubTranslation tolerance with unescaped quotes in raw string
const unescapedRaw = '{"lines":[{"ids":["1"],"zh":"他说"没问题""},{"ids":["2"],"zh":"否定。"}]}';
const validatedWithQuotes = validateDubTranslation(unescapedRaw, cues);
assert.equal(validatedWithQuotes.length, 2);
assert.equal(validatedWithQuotes[0].zh, '他说"没问题"');

// Explicit wrong or missing IDs are not a recoverable JSON syntax error.
const singleCue = [{id:'sub:99',start:0,end:5,src:'Test cue',speaker:'A'}];
assert.throws(() => validateDubTranslation({ lines: [{ ids: ['0'], zh: '错误绑定' }] }, singleCue));
assert.throws(() => validateDubTranslation({ lines: [{ zh: '缺少 ID' }] }, singleCue));
const singleRes = validateDubTranslation({ lines: [{ id: 'sub:99', zh: '正确绑定' }] }, singleCue);
assert.equal(singleRes[0].id, 'sub:99');

// 7. Raw array format tolerance
const arrayRes = validateDubTranslation('[{"ids":["1"],"zh":"第一句"},{"ids":["2"],"zh":"第二句"}]', cues);
assert.equal(arrayRes.length, 2);
assert.equal(arrayRes[1].zh, '第二句');

const lead = [
  { start: 37.136, end: 41.364, src: '大家好。' },
  { start: 41.364, end: 45, text: '下一句' },
];
assert.deepEqual(subtitleLeadGap(lead, 0, 1368.601, { subtitlesComplete: true }), { kind: 'gap', end: 37.136 });
assert.equal(subtitleLeadGap(lead, 37.136, 1368.601), null);
assert.deepEqual(subtitleLeadGap(lead, 50, 1368.601, { subtitlesComplete: true }), { kind: 'rest', end: 1368.601 });
assert.equal(subtitleLeadGap([], 0, 10), null);
assert.equal(knownQuietUntil(0, { subtitlesComplete: true, subtitles: [{ start: 37.1, end: 40, src: 'Hello.' }] }), 37.1);
assert.equal(knownQuietUntil(37.2, { subtitles: [{ start: 37.1, end: 40, src: 'Hello.' }] }), null);
assert.equal(knownQuietUntil(0, { spans: [{ start: 0, end: 2, kind: 'music' }] }), 2);
assert.equal(knownQuietUntil(1.8, {
  subtitles: [{ start: 37.1, end: 40, src: 'Hello.' }],
  spans: [{ start: 0, end: 2, kind: 'music' }, { start: 2, end: 37.1, kind: 'silence' }]
}), 37.1, 'contiguous quiet spans do not stall near internal span boundary');
assert.equal(knownQuietUntil(1.8, {
  spans: [{ start: 0, end: 2, kind: 'music' }, { start: 2, end: 10, kind: 'silence' }, { start: 10, end: 20, kind: 'speech' }]
}), 10, 'contiguous quiet spans without subtitles extend until next speech span');
assert.equal(knownQuietUntil(12, {}), null);

console.log('PASS timeline: full coverage, music skip, speaker boundaries, overlap, references, source ID completeness, time buffering, bounded rate, tolerant JSON parsing & quote escaping');

// Videos without subtitles (ASR path) pass null tracks; must not throw.
assert.equal(knownQuietUntil(3, { lines: [], subtitles: null, spans: null }), null);
// Subtitle-team credits are not speech (and stall the translation model).
{
  assert.equal(stripSubtitleDirections('翻译人员: Shane Wang\n校对人员: Gao Begon 在我27岁的时候，'), '在我27岁的时候，');
  assert.equal(stripSubtitleDirections('Translator: Joseph Geni Reviewer: Morton Bast So I was'), 'So I was');
  assert.equal(stripSubtitleDirections('我需要翻译：这句话很重要'), '我需要翻译：这句话很重要');
}
// A fragment folded into the previous line (empty zh) is a bounded merge, not a failure.
{
  const frag = [
    { id: 'sub:36', start: 10.08, end: 14.17, src: '我给它一个序列的开头', speaker: 'unassigned:subtitle:4' },
    { id: 'sub:37', start: 14.17, end: 15.17, src: '它用结果完成序列', speaker: 'unassigned:subtitle:5' },
  ];
  const folded = validateDubTranslation({ lines: [{ ids: ['sub:36'], zh: '我给它开头，它把序列补完。' }, { ids: ['sub:37'], zh: '' }] }, frag);
  assert.deepEqual(folded.map(l => l.sourceIds), [['sub:36', 'sub:37']]);
  assert.equal(folded[0].end, 15.17);
  assert.throws(() => validateDubTranslation({ lines: [{ ids: ['sub:36'], zh: '' }, { ids: ['sub:37'], zh: '' }] }, frag), /为空/);
  const known = frag.map((c, i) => ({ ...c, speaker: i ? 'B' : 'A' }));
  assert.throws(() => validateDubTranslation({ lines: [{ ids: ['sub:36'], zh: '一句' }, { ids: ['sub:37'], zh: '' }] }, known), /不同说话人/);
}

// subtitleSpeaker tolerates breaths, backchannels and turn-boundary bleed.
{
  const sp = (start, end, speaker, extra = {}) => ({ start, end, kind: speaker || extra.overlap ? 'speech' : 'unknown', speaker: speaker || null, ...extra });
  const cue = { start: 10, end: 14 };
  const breath = subtitleSpeaker(cue, [sp(9, 11.5, 'A'), sp(11.5, 11.9, null), sp(11.9, 15, 'A')], 3);
  assert.deepEqual(breath, { speaker: 'A', dominantSpeaker: 'A', overlap: false, crossSpeaker: false });
  const backchannel = subtitleSpeaker(cue, [sp(9, 12, 'A'), sp(12, 12.1, null, { kind: 'speech', overlap: true }), sp(12.1, 15, 'A')], 3);
  assert.equal(backchannel.speaker, 'A'); assert.equal(backchannel.overlap, false);
  for (const bleed of [.07, .3]) {
    const r = subtitleSpeaker(cue, [sp(9, 14 - bleed, 'A'), sp(14 - bleed, 16, 'B')], 3);
    assert.equal(r.speaker, 'A'); assert.equal(r.crossSpeaker, false); assert.equal(r.dominantSpeaker, 'A');
  }
  const split = subtitleSpeaker(cue, [sp(8, 12, 'A'), sp(12, 16, 'B')], 7);
  assert.equal(split.speaker, 'unassigned:subtitle:7'); assert.equal(split.crossSpeaker, true); assert(split.dominantSpeaker);
  const unknown = subtitleSpeaker(cue, [sp(8, 16, null)], 5);
  assert.deepEqual(unknown, { speaker: 'unassigned:subtitle:5', dominantSpeaker: null, overlap: false, crossSpeaker: false });
  assert.equal(subtitleSpeaker(cue, [sp(13.95, 20, 'A')], 2).speaker, 'unassigned:subtitle:2', 'edge sliver at partial boundary');
  assert.equal(subtitleSpeaker({ start: 0, end: .5 }, [sp(0, 1, 'A')], 0).speaker, 'A', 'short cue still attributed');
}

// reconcileAnalysisDuration: container vs decoded PCM drift.
{
  const mk = duration => ({ duration, spans: [{ start: 0, end: 10, kind: 'speech', speaker: 'A' }, { start: 10, end: duration, kind: 'speech', speaker: 'B' }] });
  const longer = reconcileAnalysisDuration(mk(2016.51), 2017);
  assert.deepEqual([longer.at(-1).start, longer.at(-1).end, longer.at(-1).kind], [2016.51, 2017, 'unknown']);
  assert.equal(validateAnalysis({ duration: 2017, spans: longer }, 2017), longer);
  const tail = { duration: 100, spans: [{ start: 0, end: 90, kind: 'speech', speaker: 'A' }, { start: 90, end: 100, kind: 'silence', speaker: null }] };
  assert.equal(reconcileAnalysisDuration(tail, 100.4).at(-1).end, 100.4);
  const appended = reconcileAnalysisDuration({ duration: 100, spans: [{ start: 0, end: 100, kind: 'speech', speaker: 'A' }] }, 100.4);
  assert.deepEqual(appended.at(-1), { start: 100, end: 100.4, kind: 'unknown', speaker: null, speakers: [], overlap: false });
  const shorter = reconcileAnalysisDuration(mk(2017.4), 2016.5);
  assert.equal(shorter.at(-1).end, 2016.5);
  assert.equal(validateAnalysis({ duration: 2016.5, spans: shorter }, 2016.5), shorter);
  const trimmed = reconcileAnalysisDuration({ duration: 12, spans: [{ start: 0, end: 10, kind: 'speech', speaker: 'A' }, { start: 10, end: 11, kind: 'speech', speaker: 'B' }, { start: 11, end: 12, kind: 'speech', speaker: 'A' }] }, 10.5);
  assert.deepEqual(trimmed.map(x => [x.start, x.end]), [[0, 10], [10, 10.5]]);
  assert.throws(() => reconcileAnalysisDuration(mk(2016.51), 2020), /不一致/);
  assert.throws(() => validateAnalysis(mk(2016.51), 2017), /不一致/, 'validateAnalysis stays strict');
}
console.log('PASS subtitleSpeaker tolerance and reconcileAnalysisDuration');

const span = (start, end, kind, speaker = null) => ({ start, end, kind, speaker });
{
  const unknownTail = [span(60, 90, 'unknown'), span(90, 120, 'unknown')];
  assert.equal(diarizedHorizon(null), 0);
  assert.equal(diarizedHorizon([]), 0);
  assert.equal(diarizedHorizon(unknownTail), 0, 'unknown spans do not establish diarization');
  assert.equal(diarizedHorizon([
    span(0, 1, 'speech'),
    span(1, 2, 'speech', 'unassigned:subtitle:0'),
    span(2, 3, 'speech', 'asr:0:0'),
    span(3, 4, 'unknown', 'A'),
  ]), 0, 'only a real acoustic speaker on a speech span establishes diarization');

  const opening = [span(0, 28, 'speech', 'A'), span(28, 60, 'speech', 'B')];
  assert.equal(diarizedHorizon([...opening, ...unknownTail]), 60, 'a partial result excludes the entire unknown tail');
  assert.equal(diarizedHorizon([...opening, span(60, 120, 'speech', 'A')]), 120, 'a full result reaches its last span end');
  for (const kind of ['silence', 'music']) {
    const withQuiet = [...opening, span(60, 90, kind)];
    assert.equal(diarizedHorizon(withQuiet), 90, `a ${kind} tail is analyzed coverage`);
    assert.equal(diarizedHorizon([...withQuiet, unknownTail[1]]), 90, `keep ${kind} just before an unknown tail`);
  }
  const overlap = { ...span(60, 90, 'unknown'), overlap: true };
  assert.equal(diarizedHorizon([...opening, overlap, unknownTail[1]]), 90, 'overlap evidence stops unknown-tail trimming');
}

{
  const speakers = [span(0, 5, 'speech', 'A'), span(5, 9, 'speech', 'B')];
  const merged = (first, second) => ({
    start: first.start,
    end: second.end,
    speaker: 'unassigned:subtitle:0',
    captionSources: [first, second],
  });
  assert.equal(lineSpansMultipleSpeakers(null, speakers), false);
  assert.equal(lineSpansMultipleSpeakers({ start: 0, end: 9 }, null), false);
  assert.equal(lineSpansMultipleSpeakers({ start: 0, end: 9 }, []), false);
  assert.equal(lineSpansMultipleSpeakers(merged({ start: 0, end: 2 }, { start: 2, end: 4 }), speakers), false, 'same-speaker fragments stay merged');
  assert.equal(lineSpansMultipleSpeakers(merged({ start: 0, end: 5 }, { start: 5, end: 9 }), speakers), true, 're-attribute merged subtitle fragments to both speakers');
  const shortReply = merged({ start: 0, end: 5 }, { start: 5, end: 5.3 });
  assert.equal(lineSpansMultipleSpeakers(shortReply, speakers), true, 'a distinct short reply still has its own speaker');
  assert.equal(lineSpansMultipleSpeakers({ start: 0, end: 5.3 }, speakers), false, 'the same bleed tolerated when no caption boundary supports a turn');
  const singleCue = { start: 3, end: 7 };
  assert.equal(lineSpansMultipleSpeakers({ ...singleCue, captionSources: [singleCue] }, speakers), true, 'one cue can still span two speakers');

  const mixedFragment = merged({ start: 0, end: 0.45 }, { start: 0.45, end: 5 });
  const briefTurn = [span(0, 0.15, 'speech', 'A'), span(0.15, 0.45, 'speech', 'B'), span(0.45, 5, 'speech', 'A')];
  assert.equal(lineSpansMultipleSpeakers(mixedFragment, briefTurn), true, 'a mixed fragment can disclose a turn that the full line masks');

  const overlapping = [span(0, 1, 'speech', 'A'), { ...span(1, 2, 'speech'), overlap: true }, span(2, 2.3, 'speech', 'B')];
  assert.equal(lineSpansMultipleSpeakers(merged({ start: 0, end: 2 }, { start: 2, end: 2.3 }), overlapping), true, 'overlap can still leave a dominant speaker for a fragment');
  const overlapOnly = [{ ...span(0, 2, 'speech'), overlap: true, speakers: ['A', 'B'] }];
  assert.equal(lineSpansMultipleSpeakers(merged({ start: 0, end: 1 }, { start: 1, end: 2 }), overlapOnly), false, 'overlap alone does not establish separate speaker turns');
}
console.log('PASS diarizedHorizon and lineSpansMultipleSpeakers');

{
  // fitDub gentle pacing floor: ease down against the line's own span, never against borrowed silence.
  const own = { start: 0, end: 4 };
  assert.equal(fitDub(own, 3.6, 4).rate, 0.9);
  assert.equal(fitDub(own, 2, 4).rate, 0.9, 'clamped at the 0.90 floor');
  assert.equal(fitDub(own, 4, 5.5).rate, 1, 'borrowed silence does not slow the voice');
  assert.equal(fitDub(own, 4, 5.5).slotEnd, 5.5);
  const mid = fitDub(own, 3.8, 4).rate;
  assert.ok(mid > 0.9 && mid < 1, `eases proportionally, got ${mid}`);
  assert.equal(fitDub(own, 6, 4).rate, 1.12, 'speed-up ceiling preserved');
  assert.equal(fitDub(own, 4.4, 4).rate, 1.1);
  assert.equal(fitDub(own, 6, 4).holdSeconds, Math.max(0, 6 / 1.12 - 4));
}
{
  const c = (id, start, end, src, extra = {}) => ({ id, start, end, src, ...extra });
  const cueSet = [c('1', 8, 11.8, 'So the thing is'), c('2', 12.2, 13.4, 'that we need'), c('3', 13.6, 14.5, 'more time.'), c('4', 14.6, 16, 'Next one.')];
  assert.equal(subtitleSentenceWindowEnd(cueSet, 8, 12, 60), 14.5, 'extends past the window edge to finish the sentence');
  assert.equal(subtitleSentenceWindowEnd(cueSet, 8, 12, 60, { maxEnd: 14 }), 13.4, 'maxEnd stops before a cue that would exceed it');
  assert.equal(subtitleSentenceWindowEnd(cueSet, 8, 12, 60, { maxExtra: 2 }), 13.4, 'maxExtra caps the extension');
  assert.equal(subtitleSentenceWindowEnd(cueSet, 8, 12, 60, { maxSentenceSeconds: 5 }), 12, 'maxSentenceSeconds caps the run');
  assert.equal(subtitleSentenceWindowEnd([c('1', 0, 5, 'Done.'), c('2', 5.1, 9, 'Next')], 0, 5, 60), 5, 'stops at a finished sentence');
  const paused = [c('1', 8, 11.5, 'So the thing is'), c('2', 12.5, 14, 'later.')];
  assert.equal(subtitleSentenceWindowEnd(paused, 8, 12, 60), 12, 'does not cross a >0.6s pause');
  const speakers = [c('1', 8, 11.8, 'So the thing is', { speaker: 'A' }), c('2', 12.2, 14, 'later.', { speaker: 'B' })];
  assert.equal(subtitleSentenceWindowEnd(speakers, 8, 12, 60), 12, 'does not cross known speakers');
  const unknown = [c('1', 8, 11.8, 'So the thing is', { speaker: 'unassigned:subtitle:0' }), c('2', 12.2, 14, 'later.', { speaker: 'unassigned:subtitle:1' })];
  assert.equal(subtitleSentenceWindowEnd(unknown, 8, 12, 60), 14);
  assert.equal(subtitleSentenceWindowEnd(cueSet, 8, 12, 14), 13.4, 'clamped to duration');
}
console.log('PASS fitDub pacing floor and subtitleSentenceWindowEnd');

// Indexed quiet-stretch lookup: cache invalidation on mutation, overlapping spans, empty cues, and non-finite fallback.
{
  const mutSpans = [{ start: 0, end: 4, kind: 'music' }, { start: 4, end: 9, kind: 'silence' }];
  const mutLines = [];
  const mutSubs = [{ start: 20, end: 24, src: 'Later' }];
  assert.equal(knownQuietUntil(1, { lines: mutLines, subtitles: mutSubs, spans: mutSpans }), 9);
  mutSpans.push({ start: 9, end: 12, kind: 'music' });
  assert.equal(knownQuietUntil(1, { lines: mutLines, subtitles: mutSubs, spans: mutSpans }), 12, 'in-place span push invalidates cache');
  mutSpans[mutSpans.length - 1].end = 14;
  assert.equal(knownQuietUntil(1, { lines: mutLines, subtitles: mutSubs, spans: mutSpans }), 14, 'in-place lastEnd mutation invalidates cache');
  mutLines.push({ start: 6, end: 8 });
  assert.equal(knownQuietUntil(1, { lines: mutLines, subtitles: mutSubs, spans: mutSpans }), 6, 'in-place line push clamps quiet end');
  assert.equal(knownQuietUntil(6, { lines: mutLines, subtitles: mutSubs, spans: mutSpans }), null, 'active line blocks quiet stretch');

  // Overlapping spans & zero-length spans fall back cleanly from disjoint chainEnd.
  const overlapping = [
    { start: 0, end: 10, kind: 'music' },
    { start: 2, end: 5, kind: 'speech' },
    { start: 9, end: 15, kind: 'silence' },
  ];
  assert.equal(knownQuietUntil(1, { spans: overlapping }), 15);
  const zeroLen = [
    { start: 0, end: 2, kind: 'music' },
    { start: 2, end: 2, kind: 'speech' },
    { start: 2, end: 6, kind: 'silence' },
  ];
  assert.equal(knownQuietUntil(1, { spans: zeroLen }), 6);

  // Empty-text subtitle cues still clamp knownQuietUntil while being skipped for next-cue lookup.
  const mixedSubs = [
    { start: 5, end: 8, src: '   ' },
    { start: 10, end: 12, src: 'Hello' },
  ];
  assert.equal(knownQuietUntil(0, { subtitles: mixedSubs, subtitlesComplete: true }), 5);
  assert.deepEqual(subtitleLeadGap(mixedSubs, 0, 20, { subtitlesComplete: true }), { kind: 'gap', end: 10 });

  // Non-finite timestamps fall back to linear behavior without throwing.
  const badSpans = [{ start: 0, end: 4, kind: 'music' }, { start: Number.NaN, end: 7, kind: 'speech' }];
  assert.equal(knownQuietUntil(1, { spans: badSpans }), 4);
  assert.deepEqual(subtitleLeadGap([{ start: 6, end: Number.POSITIVE_INFINITY, src: 'ok' }], 0, 10, { subtitlesComplete: true }), { kind: 'gap', end: 6 });
}
console.log('PASS indexed knownQuietUntil/subtitleLeadGap edge cases');
