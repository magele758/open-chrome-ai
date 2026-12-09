import assert from 'node:assert/strict';
import fs from 'node:fs';
import { prepareDubPlan, runPlannedInterpret } from '../lib/planned-interpret.js';
import { subtitleSpeaker, subtitleWindowEnd } from '../lib/dub-timeline.js';
const settings={text:{baseUrl:'https://text.test',model:'test'},asr:{baseUrl:'https://asr.test',model:'test'},tts:{baseUrl:'https://tts.test',preparationMode:'progressive',bufferSeconds:5}};
const signal=new AbortController().signal;
const chat=async(_,{messages})=>{const p=JSON.parse(messages[1].content);return p.current?JSON.stringify({lines:p.current.map(c=>({ids:[c.id],zh:c.src}))}):'context';};
const noCache={cacheGet:async()=>null,cacheSet:async()=>true};
const spans=[{start:0,end:4,speaker:'A'},{start:4,end:8,speaker:'B'},{start:8,end:12,speaker:'A'},{start:12,end:24,speaker:'B'}].map(s=>({...s,kind:'speech'}));
const subtitles=spans.map((s,i)=>({id:`sub:${i}`,start:s.start,end:s.end,src:`sentence ${i}`,speaker:'spk:0'}));
const source={duration:24,subtitles,analyze:async()=>({duration:24,spans})};
const plan=await prepareDubPlan({source,settings,signal,chat,...noCache,transcribe:async()=>{throw Error('should use subtitle text');}});
assert.deepEqual(plan.lines.map(l=>l.speaker),['A','B','A','B']);
const unknown=[{start:0,end:24,kind:'unknown',speaker:null}];
assert.notEqual(subtitleSpeaker(subtitles[0],unknown,0).speaker,subtitleSpeaker(subtitles[1],unknown,1).speaker);
let asrCalls=0;
const mixed=await prepareDubPlan({source:{...source,subtitles:[{id:'mixed',start:0,end:8,src:'two voices'}],slice:async(start,seconds)=>({start,seconds,blob:new Blob(['audio'])})},settings,signal,chat,...noCache,
 transcribe:async(_m,slice)=>{asrCalls++;return [{start:0,end:slice.seconds,text:'recognized speaker'}];}});
assert.ok(asrCalls>1);
assert.deepEqual(mixed.lines.map(l=>l.speaker),['A','B','A','B']);
assert.equal(subtitleWindowEnd([{start:11.92,end:14.64}],0,12,3224),14.64);

const sleep=ms=>new Promise(r=>setTimeout(r,ms));
async function until(fn){for(let n=0;n<400;n++){if(fn())return;await sleep(10);}throw Error('timeout '+fn);}
const state={ok:true,currentTime:0,duration:24,paused:false,userPaused:false,seekRevision:0,readyState:4,playbackRate:1};
const abort=new AbortController(),audios=[],requests=[];
let releaseAnalysis;
const gate=new Promise(r=>releaseAnalysis=r);
const person=t=>t<4?'A':t<8?'B':t<12?'A':'B';
class AudioMock {constructor(){this.paused=true;audios.push(this);}pause(){this.paused=true;}async play(){this.paused=false;}removeAttribute(){}load(){}}
const running=runPlannedInterpret({tabId:1,sourceUrl:'https://fixture.test/subtitle-voices',settings,signal:abort.signal,
 openSource:async()=>({...source,analyze:async()=>{await gate;return {duration:24,spans};},close:async()=>{},slice:async(start,seconds)=>({start,end:start+seconds,seconds,blob:new Blob([person(start)])})}),
 video:async(cmd,arg={})=>{if(cmd==='control')state.paused=arg.action==='pause';return {...state};},
 getTtsRef:async()=>({buffer:new TextEncoder().encode('fixed'),type:'audio/wav'}),
 chat,...noCache,transcribe:async()=>{throw Error('ordinary subtitle cues need no ASR');},
 voiceRef:async b=>b,audioDuration:async()=>2,createAudio:()=>new AudioMock(),
 synthesizeTts:async(_m,text,{referenceBlob,emotionBlob})=>{requests.push({text,ref:await referenceBlob.text(),emo:await emotionBlob?.text()});return {blob:new Blob(['dub'])};}});
const outcome=running.then(value=>({value}),error=>({error}));
try {
 await until(()=>requests.length>=4&&audios.length===1&&!audios[0].paused);
 // Without diarization, per-cue samples make the cloned timbre drift line by line;
 // unlabeled cues share one voice sampled once from a speech-dense cue.
 assert.equal(new Set(requests.slice(0,4).map(r=>r.ref)).size,1,'unlabeled subtitles share one consistent video voice');
 assert.deepEqual(requests.slice(0,4).map(r=>r.emo),['A','B','A','B'],'tone follows each line\'s own original audio');
 // Speech can finish before the source interval: late analysis must not replay it.
 state.currentTime=2;audios[0].onended();releaseAnalysis();
 await sleep(100);
 assert.equal(requests.length,4,'analysis must preserve the four prepared utterances');
 state.currentTime=4;
 await until(()=>audios.length>=2&&!audios[1].paused);
 assert.equal(audios[1].dubItem.zh,'sentence 1');
 assert.equal(requests[1].ref,requests[0].ref,'preserved provisional audio keeps the shared voice');
 assert.equal(requests.filter(r=>r.text==='sentence 0').length,1);
 assert.ok(requests.filter(r=>r.text==='sentence 1').every(r=>r.ref===requests[0].ref));
} finally {abort.abort();releaseAnalysis();const result=await outcome;assert.equal(result.error?.name,'AbortError');}
console.log('PASS subtitle A/B/A, legacy spk:0 cache, shared voice for unlabeled cues, late-analysis playback, cross-speaker ASR');

if(process.argv[2]) {
 const cues=JSON.parse(fs.readFileSync(process.argv[2],'utf8'));
 const duration=Math.max(...cues.map(c=>c.end));
 let start=0,windows=0,counts=new Map(),oldCounts=new Map();
 for(let s=0;s<duration;s=s===0?12:s+24){const end=s+(s===0?12:24);for(const c of cues.filter(c=>c.end>s&&c.start<end))oldCounts.set(c.id,(oldCounts.get(c.id)||0)+1);}
 while(start<duration){const end=subtitleWindowEnd(cues,start,start+(windows?24:12),duration);assert.ok(end>start);for(const c of cues.filter(c=>c.end>start&&c.start<end))counts.set(c.id,(counts.get(c.id)||0)+1);start=end;windows++;}
 assert.equal(counts.size,cues.length);
 assert.ok([...counts.values()].every(n=>n===1));
 console.log(JSON.stringify({realSubtitleCues:cues.length,oldRepeatedCues:[...oldCounts.values()].filter(n=>n>1).length,newRepeatedCues:[...counts.values()].filter(n=>n>1).length,windows}));
}

// Exercise the real preparation/playback loops, not just boundary arithmetic.
{
 const captions=[{id:'a',start:0,end:11.92,src:'same words'},{id:'b',start:11.92,end:14.64,src:'boundary sentence'},{id:'c',start:14.64,end:30,src:'same words'},{id:'d',start:30,end:40,src:'last sentence'}];
 const state={ok:true,currentTime:0,duration:40,paused:false,userPaused:false,seekRevision:0,readyState:4,playbackRate:1};
 const abort=new AbortController(),played=[],translated=[];
 let release;const gate=new Promise(r=>release=r);
 class AudioMock{constructor(){this.paused=true;played.push(this);}pause(){this.paused=true;}async play(){this.paused=false;}removeAttribute(){}load(){}}
 const running=runPlannedInterpret({tabId:1,settings,signal:abort.signal,...noCache,
  openSource:async()=>({duration:40,subtitles:captions,close:async()=>{},analyze:async()=>{await gate;return {duration:40,spans:[{start:0,end:40,kind:'unknown',speaker:null}]};},slice:async(start,seconds)=>({start,seconds,blob:new Blob([String(start)])})}),
  video:async(cmd,arg={})=>{if(cmd==='control')state.paused=arg.action==='pause';return {...state};},
  chat:async(_m,input)=>{const p=JSON.parse(input.messages[1].content);translated.push(...p.current.map(c=>c.id));return chat(_m,input);},
  getTtsRef:async()=>null,voiceRef:async b=>b,audioDuration:async()=>2,createAudio:()=>new AudioMock(),synthesizeTts:async()=>({blob:new Blob(['dub'])})});
 const outcome=running.then(value=>({value}),error=>({error}));
 try{
  for(let i=0;i<captions.length;i++){
   state.currentTime=captions[i].start;
   await until(()=>played.length===i+1&&!played[i].paused);
   assert.equal(played[i].dubItem.zh,captions[i].src);
   assert.equal(played[i].dubItem.end,captions[i].end);
   played[i].onended();
  }
  assert.deepEqual(translated,['a','b','c','d'],'no duplicate translation at 12s; genuine repeated source words stay intact');
 }finally{abort.abort();release();const result=await outcome;assert.equal(result.error?.name,'AbortError');}
 console.log('PASS crossing-12s cue translated and played once; genuine repeated source sentences preserved');
}

// Pending lines adopt a late diarization; the utterance already in TTS stays put.
{
 const spans = [
  { start: 0, end: 3.1, kind: 'speech', speaker: 'A' },
  { start: 3.1, end: 3.2, kind: 'speech', speaker: 'B' },
  { start: 3.2, end: 3.6, kind: 'unknown', speaker: null },
  { start: 3.6, end: 6.4, kind: 'speech', speaker: 'B' },
  { start: 6.4, end: 6.8, kind: 'unknown', speaker: null },
  { start: 6.8, end: 9.0, kind: 'speech', speaker: 'A' },
  { start: 9.0, end: 9.2, kind: 'unknown', speaker: null },
  { start: 9.2, end: 9.3, kind: 'speech', speaker: 'A' },
  { start: 9.3, end: 12, kind: 'speech', speaker: 'B' },
 ];
 const cues = [
  { id: 'c0', start: 0, end: 3.2, src: 'sentence 0' },
  { id: 'c1', start: 3.6, end: 6.4, src: 'sentence 1' },
  { id: 'c2', start: 6.8, end: 9.0, src: 'sentence 2' },
  { id: 'c3', start: 9.2, end: 12, src: 'sentence 3' },
 ];
 const state = { ok: true, currentTime: 0, duration: 12, paused: false, userPaused: false, seekRevision: 0, readyState: 4, playbackRate: 1 };
 const abort = new AbortController(), requests = [];
 let publishAnalysis, releaseTts, analysisApplied = false;
 const analysisGate = new Promise(r => { publishAnalysis = r; });
 const ttsGate = new Promise(r => { releaseTts = r; });
 class AudioMock { constructor() { this.paused = true; } pause() { this.paused = true; } async play() { this.paused = false; } removeAttribute() {} load() {} }
 const running = runPlannedInterpret({
  tabId: 1, sourceUrl: 'https://fixture.test/progressive-speakers', settings, signal: abort.signal, ...noCache,
  openSource: async () => ({
   duration: 12, subtitles: cues, subtitlesComplete: true, close: async () => {},
   analyze: async ({ onUpdate }) => {
    const analysis = { duration: 12, spans };
    await analysisGate;
    onUpdate(analysis);
    analysisApplied = true;
    return analysis;
   },
   slice: async (start, seconds) => {
    const host = spans.find(s => start >= s.start && start < s.end);
    return { start, seconds, blob: new Blob([host?.speaker || 'gap']) };
   },
  }),
  video: async (cmd, arg = {}) => { if (cmd === 'control') state.paused = arg.action === 'pause'; return { ...state }; },
  chat, getTtsRef: async () => null, voiceRef: async b => b, audioDuration: async () => 1, createAudio: () => new AudioMock(),
  synthesizeTts: async (_m, text, { referenceBlob }) => {
   requests.push({ text, ref: await referenceBlob.text() });
   if (requests.length === 1) await ttsGate;
   return { blob: new Blob(['dub']) };
  },
 });
 const outcome = running.then(value => ({ value }), error => ({ error }));
 try {
  await until(() => requests.length >= 1);
  publishAnalysis();
  await until(() => analysisApplied);
  releaseTts();
  await until(() => requests.length >= 4);
  assert.equal(requests.filter(r => r.text === 'sentence 0').length, 1, 'the in-flight line is not synthesized again');
  assert.equal(requests.find(r => r.text === 'sentence 1').ref, 'B');
  assert.equal(requests.find(r => r.text === 'sentence 2').ref, 'A');
  assert.equal(requests.find(r => r.text === 'sentence 3').ref, 'B');
  assert.equal(new Set(requests.slice(1).map(r => r.ref)).size, 2, 'pending lines keep distinct speaker timbres');
 } finally {
  publishAnalysis();
  releaseTts();
  abort.abort();
  const result = await outcome;
  assert.equal(result.error?.name, 'AbortError');
 }
 console.log('PASS pending lines upgrade to per-speaker timbres; in-flight line stays shared');
}

// A speaker rejected on a short milestone-1 turn can be sampled again after the full turn arrives.
{
 const m1 = [
  { start: 0, end: 2.5, kind: 'speech', speaker: 'A' },
  { start: 2.5, end: 3.0, kind: 'speech', speaker: 'B' },
  { start: 3.0, end: 5.0, kind: 'unknown', speaker: null },
  { start: 5.0, end: 7.5, kind: 'speech', speaker: 'A' },
  { start: 7.5, end: 8.0, kind: 'speech', speaker: 'B' },
  { start: 8.0, end: 12, kind: 'unknown', speaker: null },
 ];
 const m2 = [
  { start: 0, end: 2.5, kind: 'speech', speaker: 'A' },
  { start: 2.5, end: 5, kind: 'speech', speaker: 'B' },
  { start: 5, end: 7.5, kind: 'speech', speaker: 'A' },
  { start: 7.5, end: 12, kind: 'speech', speaker: 'B' },
 ];
 let currentSpans = m1;
 const cues = [
  { id: 'a1', start: 0, end: 2.5, src: 'alpha one' },
  { id: 'b1', start: 2.5, end: 5, src: 'beta one' },
  { id: 'a2', start: 5, end: 7.5, src: 'alpha two' },
  { id: 'b2', start: 7.5, end: 10, src: 'beta two' },
 ];
 const state = { ok: true, currentTime: 0, duration: 12, paused: false, userPaused: false, seekRevision: 0, readyState: 4, playbackRate: 1 };
 const abort = new AbortController(), requests = [];
 let deliverM2 = () => {}, shortBRejected = false, m2Applied = false;
 class AudioMock { constructor() { this.paused = true; } pause() { this.paused = true; } async play() { this.paused = false; } removeAttribute() {} load() {} }
 const running = runPlannedInterpret({
  tabId: 1, sourceUrl: 'https://fixture.test/speaker-retry', settings, signal: abort.signal, ...noCache,
  openSource: async () => ({
   duration: 12, subtitles: cues, subtitlesComplete: true, close: async () => {},
   analyze: async ({ onUpdate }) => {
    onUpdate({ duration: 12, spans: m1 });
    await new Promise(resolve => {
     deliverM2 = () => { currentSpans = m2; onUpdate({ duration: 12, spans: m2 }); m2Applied = true; resolve(); };
    });
    return { duration: 12, spans: m2 };
   },
   slice: async (start, seconds) => {
    const host = currentSpans.find(s => start >= s.start - 1e-9 && start < s.end - 1e-9);
    const label = host?.speaker === 'A' ? `A:${start.toFixed(2)}` : host?.speaker === 'B' && host.end - host.start >= 3 ? `B-long:${start.toFixed(2)}` : `nope:${start.toFixed(2)}`;
    return { start, seconds, blob: new Blob([label]) };
   },
  }),
  video: async (cmd, arg = {}) => { if (cmd === 'control') state.paused = arg.action === 'pause'; return { ...state }; },
  getTtsRef: async () => ({ buffer: new TextEncoder().encode('FIXED'), type: 'audio/wav' }),
  chat, voiceRef: async blob => {
   const text = await blob.text();
   if (text.startsWith('B-long') || text.startsWith('A:')) return blob;
   shortBRejected = true;
   return null;
  },
  audioDuration: async () => 1, createAudio: () => new AudioMock(),
  synthesizeTts: async (_m, text, { referenceBlob }) => {
   const ref = await referenceBlob.text();
   requests.push({ text, ref });
   if (requests.length === 1) {
    await until(() => shortBRejected);
    deliverM2();
    await until(() => m2Applied);
   }
   return { blob: new Blob(['dub']) };
  },
 });
 const outcome = running.then(value => ({ value }), error => ({ error }));
 try {
  await until(() => requests.filter(r => r.text === 'beta two').length === 1);
  assert.equal(requests.filter(r => r.text === 'beta one').length, 1);
  assert.equal(requests.find(r => r.text === 'beta one').ref, 'FIXED', 'the short turn stays on the fallback voice');
  assert.ok(requests.find(r => r.text === 'beta two').ref.startsWith('B-long'), 'milestone 2 clears the speaker failure and samples the long turn');
 } finally {
  deliverM2();
  abort.abort();
  const result = await outcome;
  assert.equal(result.error?.name, 'AbortError');
 }
 console.log('PASS milestone 2 retries a speaker rejected on a short milestone 1 turn');
}

// Container duration can be a fraction ahead of the analyzer's integer PCM duration.
{
 const pcmSpans = [
  { start: 0, end: 4, kind: 'speech', speaker: 'A' },
  { start: 4, end: 8, kind: 'speech', speaker: 'B' },
  { start: 8, end: 24, kind: 'silence', speaker: null },
 ];
 const cues = [
  { id: 'a', start: 0, end: 4, src: 'float A' },
  { id: 'b', start: 4, end: 8, src: 'float B' },
 ];
 const state = { ok: true, currentTime: 0, duration: 24.4, paused: false, userPaused: false, seekRevision: 0, readyState: 4, playbackRate: 1 };
 const abort = new AbortController(), requests = [], warns = [];
 const origWarn = console.warn;
 console.warn = (...args) => { warns.push(args.join(' ')); };
 class AudioMock { constructor() { this.paused = true; } pause() { this.paused = true; } async play() { this.paused = false; } removeAttribute() {} load() {} }
 const running = runPlannedInterpret({
  tabId: 1, sourceUrl: 'https://fixture.test/duration-reconcile', settings, signal: abort.signal, ...noCache,
  openSource: async () => ({
   duration: 24.4, subtitles: cues, subtitlesComplete: true, close: async () => {},
   analyze: async () => ({ duration: 24, spans: pcmSpans }),
   slice: async (start, seconds) => ({ start, seconds, blob: new Blob([start < 4 ? 'A' : 'B']) }),
  }),
  video: async (cmd, arg = {}) => { if (cmd === 'control') state.paused = arg.action === 'pause'; return { ...state }; },
  chat, getTtsRef: async () => null, voiceRef: async b => b, audioDuration: async () => 1, createAudio: () => new AudioMock(),
  synthesizeTts: async (_m, text, { referenceBlob }) => {
   requests.push({ text, ref: await referenceBlob.text() });
   return { blob: new Blob(['dub']) };
  },
 });
 const outcome = running.then(value => ({ value }), error => ({ error }));
 try {
  await until(() => requests.length >= 2);
  assert.equal(requests.find(r => r.text === 'float A').ref, 'A');
  assert.equal(requests.find(r => r.text === 'float B').ref, 'B');
  assert.ok(!warns.some(w => w.includes('Background voice analysis') || w.includes('Partial analysis')), warns.join('\n'));
 } finally {
  console.warn = origWarn;
  abort.abort();
  const result = await outcome;
  assert.equal(result.error?.name, 'AbortError');
 }
 console.log('PASS integer analysis duration is reconciled onto a fractional source');
}

// Subtitle-only viewers keep a mixed caption instead of failing the whole window.
{
 let asrCalls = 0;
 const mixedCue = { id: 'mixed', start: 0, end: 8, src: 'two voices together' };
 const soloCue = { id: 'solo', start: 8, end: 12, src: 'only the first voice' };
 const noAsr = { text: settings.text, tts: settings.tts };
 const kept = await prepareDubPlan({
  source: { duration: 24, subtitles: [mixedCue, soloCue], analyze: async () => ({ duration: 24, spans }) },
  settings: noAsr, signal, chat, ...noCache,
  transcribe: async () => { asrCalls++; return [{ start: 0, end: 1, text: 'should not run' }]; },
 });
 const attr = subtitleSpeaker(mixedCue, spans, 0);
 assert.equal(asrCalls, 0);
 assert.equal(attr.crossSpeaker, true);
 assert.ok(attr.dominantSpeaker);
 assert.ok(!kept.lines.some(l => l.failureReason === 'missing-subtitles-and-asr'));
 const mixedLine = kept.lines.find(l => l.src.includes('two voices'));
 const soloLine = kept.lines.find(l => l.src.includes('only the first'));
 assert.equal(mixedLine.speaker, attr.dominantSpeaker);
 assert.equal(mixedLine.overlap, true);
 assert.equal(soloLine.speaker, 'A');
 assert.equal(soloLine.overlap, false);
 console.log('PASS mixed subtitle without ASR keeps the dominant speaker and does not fail the window');
}

// Micro speech slivers (e.g. 0.02s boundary fragments) and silent speech clips must never crash ASR.
{
 const sliverSpans = [
  { start: 0, end: 0.02, kind: 'speech', speaker: 'A' },
  { start: 0.02, end: 0.3, kind: 'unknown', speaker: null },
  { start: 0.3, end: 1.0, kind: 'speech', speaker: 'A' },
  { start: 1.0, end: 5.0, kind: 'speech', speaker: 'B' },
 ];
 const sliced = [];
 const plan = await prepareDubPlan({
  source: {
   duration: 5,
   analyze: async () => ({ duration: 5, spans: sliverSpans }),
   slice: async (start, seconds) => { sliced.push([start, seconds]); return { start, end: start + seconds, seconds, blob: new Blob(['a']) }; },
  },
  settings, signal, chat, ...noCache,
  transcribe: async (_m, slice, { onSilent } = {}) => {
   if (slice.start < 1) { onSilent?.(); return []; }
   return [{ start: 0, end: slice.seconds, text: 'speaker B line' }];
  },
 });
 assert.ok(sliced.every(([, sec]) => sec >= 0.35), `micro slivers must not reach ASR: ${JSON.stringify(sliced)}`);
 assert.equal(plan.incompleteRecognition, false);
 assert.deepEqual(plan.lines.map(l => [l.speaker, l.src]), [['B', 'speaker B line']]);
 console.log('PASS micro speech slivers and silent speech windows never crash ASR');
}

// One mixed subtitle inside a clean window splits ONLY that cue via ASR (and falls back cleanly if ASR is empty).
{
 const localAsrSlices = [];
 const mixedCue = { id: 'mixed', start: 0, end: 8, src: 'two voices together' };
 const soloCue1 = { id: 'solo1', start: 8, end: 12, src: 'only speaker A' };
 const soloCue2 = { id: 'solo2', start: 12, end: 24, src: 'only speaker B' };
 const plan = await prepareDubPlan({
  source: {
   duration: 24,
   subtitles: [mixedCue, soloCue1, soloCue2],
   analyze: async () => ({ duration: 24, spans }),
   slice: async (start, seconds) => { localAsrSlices.push([start, seconds]); return { start, end: start + seconds, seconds, blob: new Blob(['a']) }; },
  },
  settings, signal, chat, ...noCache,
  transcribe: async (_m, slice) => [{ start: 0, end: slice.seconds, text: slice.start < 4 ? 'part A' : 'part B' }],
 });
 assert.deepEqual(localAsrSlices, [[0, 4], [4, 4]], 'ASR runs only on the mixed cue, never re-transcribing clean subtitles');
 assert.deepEqual(plan.lines.map(l => [l.speaker, l.src]), [
  ['A', 'part A'], ['B', 'part B'], ['A', 'only speaker A'], ['B', 'only speaker B'],
 ]);
 const fallbackPlan = await prepareDubPlan({
  source: {
   duration: 24,
   subtitles: [mixedCue, soloCue1],
   analyze: async () => ({ duration: 24, spans }),
   slice: async (start, seconds) => ({ start, end: start + seconds, seconds, blob: new Blob(['a']) }),
  },
  settings, signal, chat, ...noCache,
  transcribe: async () => [],
 });
 assert.equal(fallbackPlan.incompleteRecognition, false);
 assert.equal(fallbackPlan.lines.length, 2);
 assert.equal(fallbackPlan.lines[0].src, 'two voices together');
 assert.equal(fallbackPlan.lines[1].src, 'only speaker A');
 console.log('PASS isolated mixed subtitle splits locally via ASR without discarding clean captions');
}
