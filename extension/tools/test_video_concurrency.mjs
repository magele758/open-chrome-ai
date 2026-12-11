import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import vm from 'node:vm';
import { usableTranscript } from '../lib/captions.js';
import { videoIdentity } from '../lib/library.js';
import { completeChat, estimateTokens } from '../lib/openai.js';
import { captureFramesViaBrowser, captureKeyframes } from '../lib/video-article-capture.js';
import { createSessionRecord, setSessionLivePhase } from '../sidepanel/session-store.js';

// Exercise the actual panel handlers with deferred network/capture operations.
const actions = await readFile(new URL('../sidepanel/video-actions.js', import.meta.url), 'utf8');
const chromeUi = await readFile(new URL('../sidepanel/media-chrome.js', import.meta.url), 'utf8');
const tabContext = await readFile(new URL('../sidepanel/tab-context.js', import.meta.url), 'utf8');
const handlers = actions.slice(actions.indexOf('function applyCaptions('), actions.indexOf('async function captureTab('));
const mediaPack = tabContext.slice(tabContext.indexOf('function packForMediaWrite('), tabContext.indexOf('function releaseMediaSourceIfIdle('));
const videoContext = tabContext.slice(tabContext.indexOf('function isVideoUrl('), tabContext.indexOf('function isMediaPlaybackActive('));
const renderFn = chromeUi.indexOf('function renderTranscribeAction(');
let renderEnd = chromeUi.indexOf('\nfunction ', renderFn + 1);
if (renderEnd < 0) renderEnd = chromeUi.indexOf('\nexport {');
const render = chromeUi.slice(chromeUi.indexOf('const isTranscribing ='), renderEnd);
const gate = () => { let resolve; const promise = new Promise(r => { resolve = r; }); return { promise, resolve }; };
const full = { status: 'ready', source: 'asr-full', text: 'entire audio', cues: [], complete: true };
function harness({ runArticle, captureBrowser, loadPageCaptions } = {}) {
  const extraction = gate(), live = gate(), summary = gate();
  const elements = new Map();
  const syncedPacks = [];
  const state = { tab: { id: 1, url: 'https://video.test', title: 'video' }, pack: { video: {} }, settings: { asr: {} }, share: true, messages: [], busy: false };
  const session = runArticle && createSessionRecord({ id: 'article-session' });
  if (session) {
    for (const [key, field] of [['sessionId', 'id'], ['messages', 'messages'], ['busy', 'busy'], ['abort', 'abort'], ['stopIntent', 'stopIntent'], ['videoArticle', 'videoArticle']]) {
      Object.defineProperty(state, key, {
        get: () => session[field],
        set: value => { session[field] = value; },
      });
    }
  }
  let interpretationSignal;
  let captured = 0;
  let currentAbort = null;
  const interpretController = {
    isRunning: tabId => state.interpret?.status === 'running',
    getState: tabId => state.interpret || { status: 'idle' },
    getRunningTasks: () => state.interpret?.status === 'running' ? [state.interpret] : [],
    stop: async tabId => {
      if (currentAbort) currentAbort.abort();
      state.interpret = { status: 'idle' };
    },
    start: async ({ tab, settings, onCaptionsReady }) => {
      const abort = new AbortController();
      currentAbort = abort;
      interpretationSignal = abort.signal;
      state.interpret = { status: 'running', mode: 'audio' };
      try {
        const res = await live.promise;
        if (res?.captions) onCaptionsReady?.(res.captions);
        state.interpret = { status: 'idle' };
      } catch (e) {
        state.interpret = { status: 'error', error: e.message };
      }
    },
  };
  const compactController = { stop: async () => {}, isRunning: () => false };
  const context = vm.createContext({
    state, AbortController, setTimeout, clearTimeout, crypto, usableTranscript, videoIdentity, interpretController, compactController, completeChat, estimateTokens,
    compactPlaying: false, compactSegments: [], compactStreamPlayer: null, compactPlayerAudio: null,
    compactPendingAutoplay: false, compactFullGenerating: false,
    stopCompactPlayback() {}, clearCompactSegments() {}, getSharedAudioContext() {}, needAsrSettings() {}, toggleOriginalAudio() {},
    document: { createElement: () => ({ classList: { toggle() {}, add() {}, remove() {}, contains() { return false; } }, append() {}, appendChild() {}, setAttribute() {} }) },
    $: id => { if (!elements.has(id)) elements.set(id, { classList: { toggle() {}, add() {}, remove() {}, contains() { return false; } }, appendChild() {}, append() {} }); return elements.get(id); },
    renderContext() {}, renderVideoArticleChrome() {}, syncPackToLibrary: async pack => { syncedPacks.push(pack); }, abortRecording() {}, discardCapture: async () => {},
    renderSettingsForm() {}, setView() {}, needModelMessage: () => '', requireModel: () => ({}), isAsrReady: () => true, isModelReady: () => true,
    resolveModel: () => null, runVideoToArticle: runArticle, captureFramesViaBrowser: captureBrowser,
    getActiveSession: session ? () => session : undefined, isSessionActive: candidate => candidate === session,
    setSessionLivePhase, setSendButton() {}, messageScroll: null, ensureSessionId: record => record.id,
    maybeUploadTraceToLangfuse() {}, persistSessionRecord: async () => {},
    injectVideo: async () => ({ ok: true, paused: true, currentTime: 3 }),
    beginCapture: async () => { captured += 1; return { stream: {} }; },
    loadPageCaptions,
    transcribeTab: async ({ signal }) => { await extraction.promise; signal.throwIfAborted(); return full; },
    runInterpret: async ({ signal, cues }) => { assert.equal(cues, undefined); interpretationSignal = signal; return live.promise; },
    summarizeTranscript: async ({ text }) => { assert.equal(text, full.text); return summary.promise; },
    pushError: message => { throw new Error(message); }, renderMessages() {}, paintBot() {}, persistSession: async () => {}, formatTime: String,
  });
  vm.runInContext([render, videoContext, mediaPack, handlers, 'globalThis.api = { applyCaptions, startTranscribe, startSummarizeVideo, startInterpret, stopInterpret, startVideoToArticle, renderTranscribeAction };'].join('\n'), context);
  return { state, api: context.api, extraction, live, summary, elements, syncedPacks, captured: () => captured, get siSignal() { return interpretationSignal; } };
}
const flush = async () => { for (let i = 0; i < 15; i++) await Promise.resolve(); };
for (const first of ['interpret', 'summary']) {
  const h = harness();
  let si, sum;
  if (first === 'interpret') { si = h.api.startInterpret(); await flush(); sum = h.api.startSummarizeVideo(); }
  else { sum = h.api.startSummarizeVideo(); await flush(); si = h.api.startInterpret(); }
  await flush();
  assert.equal(h.state.interpret.status, 'running');
  assert.equal(h.state.transcribe.status, 'extracting');
  assert.equal(h.siSignal.aborted, false);
  assert.equal(h.state.workAbort.signal.aborted, false);
  h.api.renderTranscribeAction();
  assert.equal(h.elements.get('btn-interpret').disabled, false, 'stop interpretation remains available during extraction');
  assert.equal(h.elements.get('btn-transcribe').disabled, false, 'stop extraction remains available during interpretation');
  h.extraction.resolve(); await flush();
  assert.equal(h.state.busy, true, 'summary and interpretation overlap');
  h.live.resolve({ captions: { status: 'ready', source: 'interpret', text: 'partial translation' }, lines: [1] });
  await si;
  assert.equal(h.state.pack.captionsText, full.text, 'live fragments cannot overwrite full transcript');
  h.summary.resolve('summary'); await sum;
  assert.equal(h.state.messages.at(-1).text, 'summary');
}
{
  const h = harness();
  const si = h.api.startInterpret(); await flush();
  h.api.renderTranscribeAction();
  assert.equal(h.elements.get('btn-summarize-video').disabled, false);
  assert.equal(h.elements.get('btn-summarize-bar').disabled, false);
  const tr = h.api.startTranscribe(); await flush();
  await h.api.startSummarizeVideo();
  assert.equal(h.siSignal.aborted, false, 'cancel extraction does not cancel interpretation');
  h.extraction.resolve(); await tr;
  h.live.resolve({}); await si;
}
{
  const h = harness();
  const tr = h.api.startTranscribe(); await flush();
  const si = h.api.startInterpret(); await flush();
  h.api.stopInterpret();
  assert.equal(h.state.workAbort.signal.aborted, false, 'stop interpretation does not cancel extraction');
  h.extraction.resolve(); await tr;
  h.live.resolve({}); await si;
  assert.equal(h.state.pack.captionsText, full.text);
}
{
  const h = harness();
  const sum = h.api.startSummarizeVideo();
  await flush();
  assert.equal(h.state.transcribe.status, 'extracting');
  h.extraction.resolve();
  h.summary.resolve('summary');
  await sum;
  assert.equal(h.captured(), 0, 'one-click summary never records the tab');
  assert.equal(h.state.messages.at(-1).text, 'summary');
}
for (const source of ['transcribe', 'interpret']) {
  const h = harness();
  const previousUrl = 'https://www.youtube.com/watch?v=old-video';
  const nextUrl = 'https://www.youtube.com/watch?v=new-video';
  h.state.tab = { ...h.state.tab, url: previousUrl };
  h.state.pack = { url: previousUrl, video: {} };
  const pending = source === 'transcribe' ? h.api.startTranscribe() : h.api.startInterpret();
  await flush();
  const nextPack = { url: nextUrl, video: {}, captionsText: 'new video captions', captionsComplete: false };
  h.state.tab = { ...h.state.tab, url: nextUrl };
  h.state.pack = nextPack;
  if (source === 'transcribe') h.extraction.resolve();
  else h.live.resolve({ captions: { ...full, source: 'interpret' } });
  await pending;
  assert.equal(h.state.pack, nextPack);
  assert.equal(h.state.pack.captionsText, 'new video captions', `late ${source} cannot write to another video in the same tab`);
  assert.equal(h.state.pack.captionsComplete, false);
  assert.equal(h.syncedPacks.length, 0, 'stale captions are never synced under the new video');
}
{
  const h = harness();
  const sourceUrl = 'https://www.youtube.com/watch?v=same-video';
  h.state.tab = { ...h.state.tab, url: sourceUrl };
  h.state.pack = { url: sourceUrl, video: {} };
  const pending = h.api.startTranscribe();
  await flush();
  // A player timestamp can change the page URL without replacing the video.
  const sameVideoUrl = 'https://youtu.be/same-video?t=15';
  h.state.tab = { ...h.state.tab, url: sameVideoUrl };
  h.state.pack = { url: sameVideoUrl, video: {} };
  h.extraction.resolve();
  await pending;
  assert.equal(h.state.pack.captionsText, full.text);
  assert.deepEqual(h.syncedPacks, [h.state.pack]);
}
{
  const currentUrl = 'https://www.youtube.com/watch?v=current-video';
  const actual = { ...full, text: 'verified captions for the current video' };
  const h = harness({ loadPageCaptions: async (id, url) => {
    assert.equal(id, 1);
    assert.equal(url, currentUrl);
    return actual;
  } });
  h.state.tab.url = currentUrl;
  h.state.pack.url = currentUrl;
  h.api.applyCaptions({ ...full, text: 'tool result without a source' });
  await flush();
  assert.equal(h.state.pack.captionsText, actual.text);
  assert.deepEqual(h.syncedPacks, [h.state.pack]);
}
for (const lateInterpretation of [false, true]) {
  const captureModes = [];
  const helperStarted = gate();
  const helperResult = gate();
  const h = harness({
    captureBrowser: async (options) => {
      if (options.interpretRunning && options.allowInPlace) return captureFramesViaBrowser(options);
      captureModes.push(options.allowInPlace);
      return { ok: false, frames: [] };
    },
    runArticle: async ({ url, tabId, interpretRunning, signal, deps }) => {
      assert.equal(interpretRunning, !lateInterpretation);
      const result = await captureKeyframes({
        url, tabId, interpretRunning, signal,
        requests: [{ id: 'figure', targetSec: 10 }],
        deps: {
          ...deps?.captureDeps,
          captureFramesViaMediaHelper: async () => {
            helperStarted.resolve(true);
            return helperResult.promise;
          },
        },
      });
      assert.equal(result.errorCode, 'INTERPRET_RUNNING');
      return { markdown: 'article without frames', assets: [] };
    },
  });
  h.state.tab.url = 'https://www.youtube.com/watch?v=source-video';
  h.state.pack = {
    video: { duration: 60 },
    url: h.state.tab.url,
    captionsStatus: 'ready',
    captionsSource: full.source,
    captionsComplete: true,
    captionsText: full.text,
    captionsCues: [{ start: 0, end: 1, text: full.text }],
  };
  let interpreting;
  if (!lateInterpretation) {
    interpreting = h.api.startInterpret();
    await flush();
  }
  const article = h.api.startVideoToArticle();
  assert.equal(await Promise.race([helperStarted.promise, article]), true, 'article reaches capture');
  if (lateInterpretation) {
    interpreting = h.api.startInterpret();
    await flush();
  }
  assert.equal(h.state.interpret.status, 'running');
  helperResult.resolve({ ok: false, frames: [] });
  await article;
  assert.deepEqual(captureModes, [false], 'failed background capture never seeks the interpreting tab in place');
  assert.equal(h.siSignal.aborted, false, 'the article leaves live interpretation running');
  assert.equal(h.state.messages.at(-1).text, 'article without frames');
  h.live.resolve({});
  await interpreting;
}
console.log('PASS video actions: both start orders, simultaneous summary, independent cancellation, complete transcript preservation, video identity for delayed captions, article capture isolation');
