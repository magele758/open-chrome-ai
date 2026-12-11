import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { MEDIA_HELPER } from '../lib/full-transcript.js';
import {
  analyzeFrameRgba,
  blockDiffRatio,
  captureCurrentPlayerFrame,
  captureFramesViaBrowser,
  captureFramesViaMediaHelper,
  captureKeyframes,
  captureSingleKeyframe,
  expandCompactedFrames,
  hammingDistance64,
  isDuplicateFrame,
  selectBestFrames,
  videoArticlePageTask,
} from '../lib/video-article-capture.js';

function paint(width, height, pixel) {
  const rgba = new Uint8ClampedArray(width * height * 4);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const value = pixel(x, y);
      const index = (y * width + x) * 4;
      rgba[index] = rgba[index + 1] = rgba[index + 2] = value;
      rgba[index + 3] = 255;
    }
  }
  return rgba;
}

function grid(fill, edits = []) {
  const cells = Array(64).fill(fill);
  for (const [index, value] of edits) cells[index] = value;
  return cells;
}

function makeVideo(overrides = {}) {
  const listeners = new Map();
  const video = {
    videoWidth: 64,
    videoHeight: 36,
    duration: 120,
    readyState: 4,
    seeking: false,
    paused: true,
    muted: false,
    playbackRate: 1,
    mediaKeys: null,
    webkitKeys: null,
    __plDrmBlack: false,
    __plEncrypted: false,
    seekCount: 0,
    _t: 0,
    listeners,
    addEventListener(name, fn) {
      const list = listeners.get(name) || [];
      list.push(fn);
      listeners.set(name, list);
    },
    removeEventListener(name, fn) {
      listeners.set(name, (listeners.get(name) || []).filter((item) => item !== fn));
    },
    emit(name) {
      for (const fn of [...(listeners.get(name) || [])]) fn();
    },
    pause() { this.paused = true; },
    play() { this.paused = false; return Promise.resolve(); },
    requestVideoFrameCallback(callback) {
      queueMicrotask(() => callback(0, { mediaTime: this.currentTime }));
      return 1;
    },
    ...overrides,
  };
  Object.defineProperty(video, 'currentTime', {
    configurable: true,
    get() { return this._t; },
    set(value) {
      this.seeking = true;
      this._t = Number(value);
      this.seekCount += 1;
      this.seeking = false;
      queueMicrotask(() => this.emit('seeked'));
    },
  });
  return video;
}

function installDocument(video, { pixels, securityError = false, videos } = {}) {
  const list = videos || [video];
  const previous = globalThis.document;
  globalThis.document = {
    querySelectorAll(selector) {
      return selector === 'video' ? list : [];
    },
    createElement(tag) {
      if (tag !== 'canvas') return {};
      return {
        width: 1,
        height: 1,
        getContext() {
          return {
            drawImage() {},
            getImageData(_x, _y, w, h) {
              if (securityError) {
                const error = new Error('The canvas has been tainted by cross-origin data.');
                error.name = 'SecurityError';
                throw error;
              }
              return { data: pixels || new Uint8ClampedArray(Math.max(4, w * h * 4)).fill(180) };
            },
          };
        },
        toDataURL(type = 'image/webp') {
          return `data:${type};base64,${Buffer.from('frame').toString('base64')}`;
        },
      };
    },
  };
  return () => {
    if (previous === undefined) delete globalThis.document;
    else globalThis.document = previous;
  };
}

function chromeFor(video, { cloneId = 77, userTab = 5, url = 'https://video.test/watch', onScript } = {}) {
  const created = [];
  const removed = [];
  const scripts = [];
  const api = {
    tabs: {
      async get(id) { return { id, url }; },
      async create(options) {
        created.push(options);
        return { id: cloneId };
      },
      async remove(id) { removed.push(id); },
    },
    scripting: {
      async executeScript({ target, func, args }) {
        scripts.push({ tabId: target.tabId, mode: args?.[0]?.mode });
        if (onScript) {
          const canned = await onScript({ target, args });
          if (canned !== undefined) return [{ result: canned }];
        }
        return [{ result: await func(...(args || [])) }];
      },
    },
  };
  return { api, created, removed, scripts, video };
}

const black = analyzeFrameRgba(paint(32, 24, () => 0), 32, 24);
assert.equal(black.meanLuma, 0);
assert.equal(black.stdLuma, 0);
assert.equal(black.darkRatio, 1);
assert.equal(black.brightRatio, 0);
assert.equal(black.isBlackOrBlank, true);
assert.equal(black.isBlurry, false, 'solid blank is not classified as blurry');
assert.equal(typeof black.dHash64, 'bigint');
assert.equal(black.blockGrid.length, 64);

const white = analyzeFrameRgba(paint(16, 16, () => 255), 16, 16);
assert.equal(white.brightRatio, 1);
assert.equal(white.isBlackOrBlank, true);
assert.equal(white.isBlurry, false);

const gray = analyzeFrameRgba(paint(16, 16, () => 128), 16, 16);
assert.ok(Math.abs(gray.meanLuma - 128) < 1e-9);
assert.equal(gray.isBlackOrBlank, false);
assert.equal(gray.isBlurry, true);
assert.ok(gray.sharpness < 12);

const blurry = analyzeFrameRgba(paint(64, 48, (x) => 30 + (x / 63) * 170), 64, 48);
assert.equal(blurry.isBlackOrBlank, false);
assert.equal(blurry.isBlurry, true, `gradient sharpness ${blurry.sharpness}`);
assert.ok(blurry.sharpness < 12);

const sharp = analyzeFrameRgba(paint(64, 48, (x) => (Math.floor(x / 8) % 2 === 0 ? 20 : 220)), 64, 48);
assert.equal(sharp.isBlackOrBlank, false);
assert.equal(sharp.isBlurry, false, `bar sharpness ${sharp.sharpness}`);
assert.ok(sharp.sharpness >= 12);

const codeA = analyzeFrameRgba(paint(64, 64, () => 30), 64, 64);
const codeEdit = analyzeFrameRgba(paint(64, 64, (x, y) => (y < 8 && x < 16 ? 200 : 30)), 64, 64);
const codeFlicker = analyzeFrameRgba(paint(64, 64, (x, y) => (y < 8 && x < 8 ? 80 : 30)), 64, 64);
const editRatio = blockDiffRatio(codeA.blockGrid, codeEdit.blockGrid);
const flickerRatio = blockDiffRatio(codeA.blockGrid, codeFlicker.blockGrid);
assert.ok(editRatio >= 0.03 && editRatio < 0.08, `two-block edit ratio ${editRatio}`);
assert.ok(flickerRatio < 0.03, `single-cell flicker ratio ${flickerRatio}`);
assert.equal(blockDiffRatio(codeA.blockGrid, codeA.blockGrid), 0);
assert.equal(isDuplicateFrame(codeA, codeA, { visualNeed: 'terminal' }), true);
assert.equal(isDuplicateFrame(codeA, codeA, { visualNeed: 'chart' }), true);
assert.equal(isDuplicateFrame(codeA, codeEdit, { visualNeed: 'code' }), false);
assert.equal(isDuplicateFrame(codeA, codeEdit, { visualNeed: 'slide' }), false);
assert.equal(isDuplicateFrame(codeA, codeFlicker, { visualNeed: 'code' }), true);

const flat = Array(64).fill(0);
const barely = Array(64).fill(0);
barely[4] = 10;
assert.equal(blockDiffRatio(flat, barely), 0);
barely[4] = 20;
assert.equal(blockDiffRatio(flat, barely), 1 / 64);

const natural = analyzeFrameRgba(paint(90, 80, (x) => (x < 45 ? 180 : 40)), 90, 80);
const naturalNear = analyzeFrameRgba(paint(90, 80, (x, y) => (y < 10 && x >= 40 && x < 50 ? 180 : (x < 45 ? 180 : 40))), 90, 80);
const naturalFar = analyzeFrameRgba(paint(90, 80, (x) => (x < 45 ? 40 : 180)), 90, 80);
const nearDistance = hammingDistance64(natural.dHash64, naturalNear.dHash64);
const farDistance = hammingDistance64(natural.dHash64, naturalFar.dHash64);
assert.equal(hammingDistance64(natural.dHash64, natural.dHash64), 0);
assert.ok(nearDistance <= 6, `near-scene distance ${nearDistance}`);
assert.ok(farDistance > 6, `inverted-scene distance ${farDistance}`);
assert.equal(isDuplicateFrame(natural, naturalNear, { visualNeed: 'face' }), true);
assert.equal(isDuplicateFrame(natural, naturalNear, { visualNeed: 'product' }), true);
assert.equal(isDuplicateFrame(natural, naturalFar, { visualNeed: 'demo' }), false);
assert.equal(hammingDistance64(0n, 1n), 1);
assert.equal(hammingDistance64(0n, (1n << 64n) - 1n), 64);
assert.equal(hammingDistance64(null, 1n), 64);

const sameBlocks = { blockGrid: Array(64).fill(1), dHash64: 0n };
const differentHash = { blockGrid: Array(64).fill(1), dHash64: (1n << 64n) - 1n };
assert.equal(isDuplicateFrame(sameBlocks, differentHash, { visualNeed: 'code' }), true);
assert.equal(isDuplicateFrame(sameBlocks, differentHash, { visualNeed: 'slide' }), true);
assert.equal(isDuplicateFrame(sameBlocks, differentHash, { visualNeed: 'face' }), false);
assert.equal(isDuplicateFrame({ dHash64: 0n }, { dHash64: 0b111111n }, { visualNeed: 'demo' }), true);
assert.equal(isDuplicateFrame({ dHash64: 0n }, { dHash64: 0b1111111n }, { visualNeed: 'demo' }), false);

const gridA = grid(10);
const gridClose = grid(10, [[0, 40], [1, 40], [2, 40]]);
const gridFar = grid(10, [[0, 40], [1, 40], [2, 40], [3, 40], [4, 40], [5, 40], [6, 40], [7, 40]]);
const gridChart = gridFar.map((value, index) => (index >= 8 && index < 11 ? 90 : value));
const pool = [
  { ok: false, tSec: 1, sharpness: 999, dHash64: 1n, blockGrid: gridA },
  { windowId: 'soft', tSec: 200, isBlurry: true, sharpness: 4, dHash64: 0xaaaaaaaaaaaaaaaan, blockGrid: gridA, visualNeed: 'demo' },
  { windowId: 'soft', tSec: 202, isBlackOrBlank: true, sharpness: 1, dHash64: 99n, blockGrid: gridA },
  { windowId: 'soft', tSec: 201, isBlurry: true, sharpness: 9, dHash64: 0xaaaaaaaaaaaaaaaan, blockGrid: gridA, visualNeed: 'demo' },
  { windowId: 'empty', tSec: 300, isBlackOrBlank: true, sharpness: 30, dHash64: 5n, blockGrid: gridA },
  { tSec: 500, isBlurry: true, sharpness: 11, dHash64: 0x1234n, blockGrid: gridA, visualNeed: 'demo' },
  { tSec: 900, analysis: { isBlackOrBlank: true, sharpness: 80, dHash64: 1n, blockGrid: gridA } },
  { tSec: 0, visualNeed: 'code', sharpness: 40, dHash64: 0n, blockGrid: gridA },
  { tSec: 5, visualNeed: 'code', sharpness: 40, dHash64: 99n, blockGrid: gridClose },
  { tSec: 6, visualNeed: 'slide', sharpness: 40, dHash64: 77n, blockGrid: gridFar },
  { tSec: 7, visualNeed: 'chart', sharpness: 70, dHash64: 88n, blockGrid: gridChart },
  { tSec: 10, visualNeed: 'demo', sharpness: 50, dHash64: (1n << 64n) - 1n, blockGrid: gridA },
  { tSec: 40, visualNeed: 'demo', sharpness: 50, dHash64: (1n << 64n) - 1n, blockGrid: gridA },
  { tSec: 60, visualNeed: 'face', sharpness: 20, dHash64: (1n << 64n) - 1n, blockGrid: gridA },
  { tSec: 100, visualNeed: 'product', sharpness: 80, dHash64: 0xff00ff00ff00ff00n, blockGrid: gridA },
];
const picked = selectBestFrames(pool, { maxFrames: 10, minGapSec: 15 });
assert.deepEqual(picked.map((frame) => frame.tSec), [0, 6, 40, 100, 201]);
assert.equal(picked.find((frame) => frame.tSec === 201).isBlurry, true);
assert.deepEqual(picked.map((frame) => frame.tSec), [...picked.map((frame) => frame.tSec)].sort((a, b) => a - b));
const capped = selectBestFrames(pool, { maxFrames: 3, minGapSec: 15 });
assert.deepEqual(capped.map((frame) => frame.tSec), [0, 40, 100]);

const successCalls = [];
const successProgress = [];
let jobPolls = 0;
let deletedOk = 0;
let deleteSignalOk = null;
const userForSuccess = new AbortController();
const successResult = await captureFramesViaMediaHelper({
  url: 'https://video.test/watch',
  mediaUrl: 'https://cdn.test/video.mp4',
  timestamps: [1.25, 8],
  width: 960,
  quality: 82,
  format: 'webp',
  signal: userForSuccess.signal,
  onProgress: (event) => successProgress.push(event),
  fetchImpl: async (url, options = {}) => {
    const method = options.method || 'GET';
    const href = String(url);
    successCalls.push({ href, method, body: options.body, signal: options.signal });
    if (href.endsWith('/health')) return Response.json({ ok: true, service: 'pagelens-media', frames: true });
    if (method === 'POST') return Response.json({ id: 'job-ok' });
    if (method === 'DELETE') {
      deletedOk += 1;
      deleteSignalOk = options.signal;
      return Response.json({ ok: true });
    }
    if (href.endsWith('/frame/0')) return new Response(Uint8Array.from([9, 8, 7]), { headers: { 'content-type': 'image/webp' } });
    if (href.endsWith('/jobs/job-ok')) {
      jobPolls += 1;
      if (jobPolls === 1) return Response.json({ status: 'running', completed: 1, total: 2, duration: 88 });
      return Response.json({
        status: 'ready',
        duration: 88,
        completed: 2,
        total: 2,
        frames: [
          { index: 0, ok: true, t: 1.25, width: 960, height: 540, mime: 'image/webp' },
          { index: 1, ok: false, error: 'decode-failed' },
        ],
      });
    }
    throw new Error(`unexpected ${method} ${href}`);
  },
});
assert.equal(successResult.ok, true);
assert.equal(successResult.channel, 'media-helper');
assert.equal(successResult.duration, 88);
assert.equal(successResult.frames.length, 2);
assert.equal(successResult.frames[0].ok, true);
assert.equal(successResult.frames[0].tSec, 1.25);
assert.equal(successResult.frames[0].blob.size, 3);
assert.equal(successResult.frames[0].mime, 'image/webp');
assert.equal(successResult.frames[1].ok, false);
assert.equal(successResult.frames[1].error, 'decode-failed');
assert.equal(deletedOk, 1);
assert.ok(deleteSignalOk);
assert.notEqual(deleteSignalOk, userForSuccess.signal);
assert.equal(deleteSignalOk.aborted, false);
assert.equal(successCalls.filter((call) => call.href.endsWith('/frame/1')).length, 0);
const posted = successCalls.find((call) => call.method === 'POST');
assert.equal(posted.href, `${MEDIA_HELPER}/jobs`);
const postedBody = JSON.parse(posted.body);
assert.equal(postedBody.purpose, 'frames');
assert.deepEqual(postedBody.timestamps, [1.25, 8]);
assert.equal(postedBody.width, 960);
assert.equal(postedBody.quality, 82);
assert.equal(postedBody.format, 'webp');
assert.equal(postedBody.mediaUrl, 'https://cdn.test/video.mp4');
assert.ok(successProgress.some((event) => event.channel === 'media-helper' && event.completed === 1 && event.total === 2));
assert.ok(successProgress.some((event) => event.channel === 'media-helper' && event.completed === 2 && event.total === 2));

let ensured = 0;
let postsWhileDown = 0;
const unavailable = await captureFramesViaMediaHelper({
  url: 'https://video.test/watch',
  timestamps: [1],
  fetchImpl: async (url) => {
    if (String(url).endsWith('/health')) return Response.json({ ok: true, service: 'pagelens-media', frames: false });
    postsWhileDown += 1;
    return Response.json({ id: 'nope' });
  },
  ensureHelperImpl: async () => { ensured += 1; return { ok: true }; },
});
assert.equal(unavailable.ok, false);
assert.equal(unavailable.fallbackReason, 'helper-unavailable');
assert.equal(ensured, 0);
assert.equal(postsWhileDown, 0);

let healthTries = 0;
let ensuredAfterDown = 0;
const recovered = await captureFramesViaMediaHelper({
  url: 'https://video.test/watch',
  timestamps: [3],
  ensureHelperImpl: async () => { ensuredAfterDown += 1; return { ok: true }; },
  fetchImpl: async (url, options = {}) => {
    const href = String(url);
    if (href.endsWith('/health')) {
      healthTries += 1;
      if (healthTries === 1) throw new TypeError('Failed to fetch');
      return Response.json({ service: 'pagelens-media', frames: true });
    }
    if (options.method === 'POST') return Response.json({ id: 'job-re' });
    if (options.method === 'DELETE') return Response.json({ ok: true });
    if (href.endsWith('/frame/0')) return new Response(Uint8Array.from([1]), { headers: { 'content-type': 'image/webp' } });
    return Response.json({ status: 'ready', duration: 4, completed: 1, total: 1, frames: [{ index: 0, ok: true, t: 3 }] });
  },
});
assert.equal(recovered.ok, true);
assert.equal(healthTries, 2);
assert.equal(ensuredAfterDown, 1);

let deletedError = 0;
const failedJob = await captureFramesViaMediaHelper({
  url: 'https://video.test/watch',
  timestamps: [4],
  fetchImpl: async (url, options = {}) => {
    const href = String(url);
    if (href.endsWith('/health')) return Response.json({ frames: true, service: 'pagelens-media' });
    if (options.method === 'POST') return Response.json({ id: 'job-bad' });
    if (options.method === 'DELETE') { deletedError += 1; return Response.json({ ok: true }); }
    return Response.json({ status: 'error', error: 'ffmpeg failed' });
  },
});
assert.equal(failedJob.ok, false);
assert.equal(failedJob.fallbackReason, 'helper-error');
assert.match(failedJob.error, /ffmpeg failed/);
assert.equal(deletedError, 1);

const abortUser = new AbortController();
let deletedAbort = 0;
let abortDeleteSignal = null;
await assert.rejects(captureFramesViaMediaHelper({
  url: 'https://video.test/watch',
  timestamps: [2],
  signal: abortUser.signal,
  fetchImpl: async (url, options = {}) => {
    const href = String(url);
    if (options.method === 'DELETE') {
      deletedAbort += 1;
      abortDeleteSignal = options.signal;
      return Response.json({ ok: true });
    }
    if (href.endsWith('/health')) return Response.json({ frames: true, service: 'pagelens-media' });
    if (options.method === 'POST') return Response.json({ id: 'job-abort' });
    if (href.includes('/frame/')) throw new Error('frame fetched after abort');
    abortUser.abort();
    return Response.json({ status: 'running', completed: 0, total: 1, duration: 3 });
  },
}), /abort/i);
assert.equal(deletedAbort, 1);
assert.notEqual(abortDeleteSignal, abortUser.signal);
assert.equal(abortDeleteSignal.aborted, false);

const ensuredFailed = await captureFramesViaMediaHelper({
  url: 'https://video.test/watch',
  timestamps: [1],
  ensureHelperImpl: async () => ({ ok: false }),
  fetchImpl: async () => { throw new TypeError('Failed to fetch'); },
});
assert.equal(ensuredFailed.fallbackReason, 'helper-unavailable');

const chain = [];
const chained = await captureKeyframes({
  url: 'https://video.test/watch',
  tabId: 5,
  requests: [{ id: 'shot-1', targetSec: 12.5, visualNeed: 'code', captionHint: 'the loop' }],
  deps: {
    captureFramesViaMediaHelper: async () => ({ ok: false, fallbackReason: 'helper-unavailable' }),
    captureFramesViaBrowser: async (options) => {
      chain.push(options.allowInPlace === true);
      if (!options.allowInPlace) return { ok: false, fallbackReason: 'video-not-ready' };
      return {
        ok: true,
        channel: 'browser-b1',
        duration: 9,
        frames: [{ index: 0, ok: true, tSec: options.timestamps[0], blob: new Blob(['b1']) }],
      };
    },
  },
});
assert.deepEqual(chain, [false, true]);
assert.equal(chained.ok, true);
assert.equal(chained.channel, 'browser-b1');
assert.equal(chained.frames[0].requestId, 'shot-1');
assert.equal(chained.frames[0].visualNeed, 'code');
assert.equal(chained.frames[0].captionHint, 'the loop');

const blockedCalls = [];
const blocked = await captureKeyframes({
  url: 'https://video.test/watch',
  tabId: 5,
  interpretRunning: true,
  requests: [{ id: 'live', targetSec: 4, visualNeed: 'demo' }],
  deps: {
    captureFramesViaMediaHelper: async () => ({ ok: false, fallbackReason: 'helper-unavailable' }),
    captureFramesViaBrowser: async (options) => {
      blockedCalls.push(options.allowInPlace === true);
      assert.equal(options.interpretRunning, true);
      return { ok: false, fallbackReason: 'video-not-ready' };
    },
  },
});
assert.deepEqual(blockedCalls, [false]);
assert.equal(blocked.ok, false);
assert.equal(blocked.errorCode, 'INTERPRET_RUNNING');

let drmBrowserCalls = 0;
const drmChain = await captureKeyframes({
  url: 'https://video.test/watch',
  tabId: 5,
  requests: [{ targetSec: 6 }],
  deps: {
    captureFramesViaMediaHelper: async () => ({ ok: false, fallbackReason: 'helper-unavailable' }),
    captureFramesViaBrowser: async (options) => {
      drmBrowserCalls += 1;
      assert.equal(options.allowInPlace, false);
      return { ok: false, errorCode: 'DRM_PROTECTED', error: '该视频受版权保护，无法截图' };
    },
  },
});
assert.equal(drmBrowserCalls, 1);
assert.equal(drmChain.ok, false);
assert.equal(drmChain.errorCode, 'DRM_PROTECTED');

let browserWhenHelperOk = 0;
const helperFirst = await captureKeyframes({
  url: 'https://video.test/watch',
  requests: [{ id: 'wide', targetSec: 1, visualNeed: 'demo', captionHint: 'wide' }],
  deps: {
    captureFramesViaMediaHelper: async () => ({
      ok: true,
      channel: 'media-helper',
      duration: 4,
      frames: [{ index: 0, ok: true, tSec: 1, blob: new Blob(['a']) }],
    }),
    captureFramesViaBrowser: async () => { browserWhenHelperOk += 1; return { ok: false }; },
  },
});
assert.equal(browserWhenHelperOk, 0);
assert.equal(helperFirst.channel, 'media-helper');
assert.equal(helperFirst.frames[0].requestId, 'wide');
assert.equal(helperFirst.frames[0].captionHint, 'wide');

const single = await captureSingleKeyframe({
  url: 'https://video.test/watch',
  tSec: 8,
  requestId: 'one',
  visualNeed: 'product',
  captionHint: 'label',
  deps: {
    captureFramesViaMediaHelper: async (options) => {
      assert.deepEqual(options.timestamps, [8]);
      return { ok: true, channel: 'media-helper', duration: 20, frames: [{ index: 0, ok: true, tSec: 8, blob: new Blob(['s']) }] };
    },
  },
});
assert.equal(single.ok, true);
assert.equal(single.tSec, 8);
assert.equal(single.frame.requestId, 'one');
assert.equal(single.frame.visualNeed, 'product');
assert.equal(single.frame.captionHint, 'label');

const refused = await captureFramesViaBrowser({
  tabId: 5,
  timestamps: [1],
  allowInPlace: true,
  interpretRunning: true,
  chromeApi: new Proxy({}, { get() { throw new Error('chrome touched while interpretation is running'); } }),
});
assert.equal(refused.ok, false);
assert.equal(refused.errorCode, 'INTERPRET_RUNNING');
assert.equal(refused.fallbackReason, 'interpret-running');

{
  const video = makeVideo({ _t: 2, paused: true, muted: false });
  video.requestVideoFrameCallback = undefined;
  const restore = installDocument(video);
  try {
    const harness = chromeFor(video);
    const captured = await captureFramesViaBrowser({
      tabId: 5,
      url: 'https://video.test/watch',
      timestamps: [9],
      allowInPlace: true,
      chromeApi: harness.api,
    });
    assert.equal(captured.ok, true);
    assert.equal(captured.channel, 'browser-b1');
    assert.ok(Math.abs(captured.frames[0].tSec - 9.4) < 0.001);
    assert.equal(video.currentTime, 2);
    assert.equal(video.paused, true);
    assert.equal(video.muted, false);
  } finally {
    restore();
  }
}

{
  const video = makeVideo({ _t: 12, paused: false, muted: false });
  const restore = installDocument(video);
  try {
    const harness = chromeFor(video);
    const captured = await captureFramesViaBrowser({
      tabId: 5,
      url: 'https://video.test/watch',
      timestamps: [40],
      allowInPlace: true,
      width: 320,
      quality: 0.8,
      format: 'image/webp',
      chromeApi: harness.api,
    });
    assert.equal(captured.ok, true);
    assert.equal(captured.channel, 'browser-b1');
    assert.ok(Math.abs(captured.frames[0].tSec - 40.4) < 0.001);
    assert.equal(await captured.frames[0].blob.text(), 'frame');
    assert.equal(video.currentTime, 12);
    assert.equal(video.paused, false);
    assert.equal(video.muted, false);
    assert.equal(harness.created.length, 0);
  } finally {
    restore();
  }
}

{
  const video = makeVideo({ _t: 8, paused: false, muted: true });
  const restore = installDocument(video, { securityError: true });
  try {
    const harness = chromeFor(video);
    const tainted = await captureFramesViaBrowser({
      tabId: 5,
      url: 'https://video.test/watch',
      timestamps: [15],
      allowInPlace: true,
      chromeApi: harness.api,
    });
    assert.equal(tainted.ok, false);
    assert.equal(tainted.errorCode, 'CANVAS_TAINTED');
    assert.equal(video.currentTime, 8);
    assert.equal(video.paused, false);
    assert.equal(video.muted, true);
    assert.equal(harness.created.length, 0);
  } finally {
    restore();
  }
}

{
  const video = makeVideo();
  video.mediaKeys = {};
  const restore = installDocument(video);
  try {
    const seen = await videoArticlePageTask({ mode: 'probe' });
    assert.equal(seen.errorCode, 'DRM_PROTECTED');
    assert.equal(video.seekCount, 0);
    const harness = chromeFor(video);
    const reported = await captureFramesViaBrowser({
      tabId: 5,
      url: 'https://video.test/watch',
      timestamps: [10],
      chromeApi: harness.api,
    });
    assert.equal(reported.ok, false);
    assert.equal(reported.errorCode, 'DRM_PROTECTED');
    assert.equal(harness.created.length, 0);
    assert.equal(video.seekCount, 0);
  } finally {
    restore();
  }
}

{
  const video = makeVideo();
  video.__plEncrypted = true;
  const restore = installDocument(video, { pixels: new Uint8ClampedArray(64).fill(0) });
  try {
    const blackDrm = await videoArticlePageTask({
      mode: 'capture',
      timestamps: [5],
      width: 32,
      quality: 0.8,
      format: 'image/webp',
      restore: true,
    });
    assert.equal(blackDrm.ok, false);
    assert.equal(blackDrm.errorCode, 'DRM_PROTECTED');
    assert.equal(video.currentTime, 0);
  } finally {
    restore();
  }
}

{
  const video = makeVideo({ _t: 7, paused: true, muted: false });
  const restore = installDocument(video);
  try {
    const harness = chromeFor(video);
    const current = await captureCurrentPlayerFrame({ tabId: 5, width: 320, chromeApi: harness.api });
    assert.equal(current.ok, true);
    assert.equal(current.tSec, 7);
    assert.equal(await current.blob.text(), 'frame');
    assert.equal(current.mime, 'image/webp');
    assert.ok(current.width > 0);
    assert.ok(current.height > 0);
    assert.equal(video.currentTime, 7);
    assert.equal(video.seekCount, 0);
    assert.equal(video.paused, true);
    assert.equal(video.muted, false);
  } finally {
    restore();
  }
}

{
  const video = makeVideo();
  const restore = installDocument(video);
  try {
    const harness = chromeFor(video);
    const background = await captureFramesViaBrowser({
      tabId: 5,
      url: 'https://video.test/watch',
      timestamps: [18, 36],
      width: 320,
      chromeApi: harness.api,
    });
    assert.equal(background.ok, true);
    assert.equal(background.channel, 'browser-b0');
    assert.equal(background.frames.length, 2);
    assert.ok(Math.abs(background.frames[0].tSec - 18.4) < 0.001);
    assert.ok(Math.abs(background.frames[1].tSec - 36.4) < 0.001);
    assert.equal(harness.created.length, 1);
    assert.equal(harness.created[0].active, false);
    assert.equal(harness.created[0].url, 'https://video.test/watch');
    assert.deepEqual(harness.removed, [77]);
  } finally {
    restore();
  }
}

{
  const video = makeVideo();
  const restore = installDocument(video);
  try {
    const harness = chromeFor(video);
    const background = await captureFramesViaBrowser({
      tabId: 5,
      url: 'https://video.test/watch',
      timestamps: [22],
      interpretRunning: true,
      chromeApi: harness.api,
    });
    assert.equal(background.ok, true);
    assert.equal(background.channel, 'browser-b0');
    assert.ok(harness.scripts.length > 0);
    assert.ok(harness.scripts.every((script) => script.tabId === 77));
    assert.deepEqual(harness.removed, [77]);
  } finally {
    restore();
  }
}

{
  const video = makeVideo({ duration: 15 });
  const restore = installDocument(video);
  try {
    const harness = chromeFor(video, {
      onScript: ({ target, args }) => {
        if (target.tabId === 5 && args?.[0]?.mode === 'probe') {
          return { ok: true, duration: 120, currentTime: 1, paused: true, playbackRate: 1, muted: false, readyState: 4, drm: false, mediaKeys: false };
        }
        return undefined;
      },
    });
    video.mediaKeys = {};
    const drm = await captureFramesViaBrowser({
      tabId: 5,
      url: 'https://video.test/watch',
      timestamps: [9],
      chromeApi: harness.api,
    });
    assert.equal(drm.ok, false);
    assert.equal(drm.errorCode, 'DRM_PROTECTED');
    assert.deepEqual(harness.removed, [77]);
    assert.equal(video.seekCount, 0);
  } finally {
    restore();
  }
}

{
  const video = makeVideo({ duration: 12 });
  const restore = installDocument(video);
  try {
    const harness = chromeFor(video);
    const notReady = await captureFramesViaBrowser({
      tabId: 5,
      url: 'https://video.test/watch',
      timestamps: [3],
      referenceDuration: 400,
      readyTimeoutMs: 180,
      chromeApi: harness.api,
    });
    assert.equal(notReady.ok, false);
    assert.equal(notReady.fallbackReason, 'video-not-ready');
    assert.deepEqual(harness.removed, [77]);
  } finally {
    restore();
  }
}

const partialCalls = [];
const partial = await captureKeyframes({
  url: 'https://video.test/watch',
  tabId: 5,
  requests: [
    { id: 'keep', targetSec: 10, captionHint: 'kept' },
    { id: 'miss', targetSec: 20, captionHint: 'missing' },
  ],
  deps: {
    captureFramesViaMediaHelper: async () => ({
      ok: true,
      channel: 'media-helper',
      frames: [
        { index: 0, ok: true, tSec: 10, blob: new Blob(['kept']) },
        { index: 1, ok: false, tSec: 20, error: 'decode-failed' },
      ],
    }),
    captureFramesViaBrowser: async (options) => {
      partialCalls.push(options.timestamps.slice());
      return {
        ok: true,
        channel: 'browser-b0',
        frames: [{ index: 0, ok: true, tSec: 14.9, blob: new Blob(['filled']) }],
      };
    },
  },
});
assert.deepEqual(partialCalls, [[20]]);
assert.equal(partial.ok, true);
assert.equal(partial.frames[0].requestId, 'keep');
assert.equal(await partial.frames[0].blob.text(), 'kept');
assert.equal(partial.frames[1].requestId, 'miss');
assert.equal(partial.frames[1].tSec, 14.9);
assert.equal(await partial.frames[1].blob.text(), 'filled');

const actualClient = await captureFramesViaMediaHelper({
  url: 'https://video.test/watch',
  timestamps: [20],
  fetchImpl: async (url, options = {}) => {
    const href = String(url);
    const method = options.method || 'GET';
    if (href.endsWith('/health')) return Response.json({ ok: true, frames: true, service: 'pagelens-media' });
    if (method === 'POST') return Response.json({ id: 'job-actual' });
    if (method === 'DELETE') return Response.json({ ok: true });
    if (href.endsWith('/frame/0')) return new Response(Uint8Array.from([4]), { headers: { 'content-type': 'image/webp' } });
    return Response.json({
      status: 'ready',
      duration: 15,
      frames: [{ index: 0, ok: true, requestedSec: 20, actualSec: 14.9, width: 320, height: 180 }],
    });
  },
});
assert.equal(actualClient.ok, true);
assert.equal(actualClient.frames[0].tSec, 14.9);

{
  const video = makeVideo({ _t: 1, paused: true });
  const restore = installDocument(video);
  try {
    const harness = chromeFor(video, { url: 'https://www.youtube.com/watch?v=videoBbbbbb' });
    const mismatch = await captureFramesViaBrowser({
      tabId: 5,
      url: 'https://www.youtube.com/watch?v=videoAaaaaa',
      timestamps: [3],
      allowInPlace: true,
      chromeApi: harness.api,
    });
    assert.equal(mismatch.ok, false);
    assert.equal(mismatch.fallbackReason, 'source-mismatch');
    assert.equal(video.seekCount || 0, 0);
  } finally {
    restore();
  }
}

const tenBlob = new Blob(['ten']);
const thirtyBlob = new Blob(['thirty']);
const duplicates = await captureKeyframes({
  url: 'https://video.test/watch',
  requests: [
    { id: 'a', targetSec: 10 },
    { id: 'b', targetSec: 10 },
    { id: 'c', targetSec: 30 },
  ],
  deps: {
    captureFramesViaMediaHelper: async () => ({
      ok: true,
      channel: 'media-helper',
      frames: [
        { index: 0, ok: true, requestedSec: 10, tSec: 10, blob: tenBlob },
        { index: 1, ok: true, requestedSec: 30, tSec: 30, blob: thirtyBlob },
      ],
    }),
    captureFramesViaBrowser: async () => {
      throw new Error('duplicate timestamps should reuse the helper frame');
    },
  },
});
assert.equal(duplicates.frames.length, 3);
assert.equal(duplicates.frames[0].requestId, 'a');
assert.equal(duplicates.frames[1].requestId, 'b');
assert.equal(duplicates.frames[2].requestId, 'c');
assert.equal(await duplicates.frames[1].blob.text(), 'ten');
assert.equal(await duplicates.frames[2].blob.text(), 'thirty');

const cancelController = new AbortController();
const cancelDeletes = [];
const cancelFrames = [];
let cancelPolls = 0;
const cancelled = await captureFramesViaMediaHelper({
  url: 'https://video.test/watch',
  timestamps: [10, 30],
  signal: cancelController.signal,
  fetchImpl: async (url, options = {}) => {
    const href = String(url);
    const method = options.method || 'GET';
    if (href.endsWith('/health')) return Response.json({ ok: true, frames: true, service: 'pagelens-media' });
    if (method === 'POST') return Response.json({ id: 'job-keep' });
    if (method === 'DELETE') {
      cancelDeletes.push(href);
      return Response.json({ ok: true });
    }
    if (href.endsWith('/frame/0')) {
      cancelFrames.push(0);
      return new Response(Uint8Array.from([10]), { headers: { 'content-type': 'image/webp' } });
    }
    cancelPolls += 1;
    if (cancelPolls === 1) cancelController.abort();
    return Response.json({
      status: 'extracting',
      frames: [{ index: 0, ok: true, requestedSec: 10, actualSec: 10, width: 8, height: 8 }],
    });
  },
});
assert.equal(cancelled.aborted, true);
assert.equal(cancelled.frames[0].tSec, 10);
assert.equal(cancelled.frames[0].blob.size, 1);
assert.deepEqual(cancelFrames, [0]);
assert.equal(cancelDeletes.length, 1);

{
  const small = makeVideo({ _t: 4, videoWidth: 160, videoHeight: 90, offsetWidth: 160, offsetHeight: 90 });
  const large = makeVideo({ _t: 9, videoWidth: 1280, videoHeight: 720, offsetWidth: 1280, offsetHeight: 720 });
  small.isConnected = true;
  large.isConnected = true;
  const previousPlayer = globalThis.__plSelectedPlayer;
  globalThis.__plSelectedPlayer = small;
  const restore = installDocument(small, { videos: [large, small] });
  try {
    const current = await videoArticlePageTask({ mode: 'current' });
    assert.equal(current.tSec, 4);
    assert.equal(large.seekCount || 0, 0);
    const captured = await videoArticlePageTask({ mode: 'capture', timestamps: [3] });
    assert.equal(captured.ok, true);
    assert.ok((small.seekCount || 0) > 0);
    assert.equal(large.seekCount || 0, 0);
  } finally {
    restore();
    if (previousPlayer === undefined) delete globalThis.__plSelectedPlayer;
    else globalThis.__plSelectedPlayer = previousPlayer;
  }
}

{
  const original = 'https://www.youtube.com/watch?v=abcdefghijk';
  const replacement = 'https://www.youtube.com/watch?v=lmnopqrstuv';
  let current = original;
  const calls = [];
  const chromeApi = {
    tabs: { get: async (id) => ({ id, url: current }) },
    scripting: {
      executeScript: async ({ args }) => {
        const request = args?.[0] || {};
        calls.push([request.mode, current]);
        if (request.mode === 'probe') {
          return [{ result: { ok: true, currentTime: 42, paused: false, muted: true, playbackRate: 2 } }];
        }
        if (request.mode === 'capture') {
          current = replacement;
          throw new Error('Frame navigated');
        }
        return [{ result: { ok: true } }];
      },
    },
  };
  const navigated = await captureFramesViaBrowser({
    tabId: 1,
    url: original,
    timestamps: [12],
    allowInPlace: true,
    chromeApi,
  });
  assert.equal(navigated.ok, false);
  assert.deepEqual(calls, [
    ['probe', original],
    ['capture', original],
  ]);
}

{
  const video = makeVideo({ _t: 12, paused: false });
  const restore = installDocument(video, { pixels: new Uint8ClampedArray(64).fill(0) });
  try {
    const harness = chromeFor(video);
    const blank = await captureFramesViaBrowser({
      tabId: 5,
      url: 'https://video.test/watch',
      timestamps: [40],
      allowInPlace: true,
      chromeApi: harness.api,
    });
    assert.equal(blank.ok, false);
    assert.equal((blank.frames || []).some((frame) => frame.blob), false);
  } finally {
    restore();
  }
}

{
  const video = makeVideo({ _t: 12, paused: true });
  const restore = installDocument(video, {
    pixels: new Uint8ClampedArray(64).fill(0),
  });
  const canvas = globalThis.document.createElement('canvas');
  const previous = canvas.getContext('2d').getImageData;
  canvas.getContext = undefined;
  globalThis.document.createElement = (tag) => {
    if (tag !== 'canvas') return {};
    return {
      width: 1,
      height: 1,
      getContext() {
        return {
          drawImage() {},
          getImageData(_x, _y, w, h) {
            const data = new Uint8ClampedArray(Math.max(4, w * h * 4));
            data.fill(Math.abs(video.currentTime - 40) < 0.05 ? 0 : 180);
            return { data };
          },
        };
      },
      toDataURL(type = 'image/webp') {
        return `data:${type};base64,${Buffer.from('frame').toString('base64')}`;
      },
    };
  };
  try {
    const harness = chromeFor(video);
    const picked = await captureFramesViaBrowser({
      tabId: 5,
      url: 'https://video.test/watch',
      timestamps: [40],
      windows: [{ start: 38, end: 46 }],
      allowInPlace: true,
      chromeApi: harness.api,
    });
    assert.equal(picked.ok, true);
    assert.notEqual(picked.frames[0].tSec, 40);
    assert.ok(picked.frames[0].blob);
    assert.equal(video.currentTime, 12);
  } finally {
    void previous;
    restore();
  }
}

{
  const controller = new AbortController();
  const video = makeVideo({ _t: 3, paused: true });
  const restore = installDocument(video);
  try {
    const harness = chromeFor(video, {
      onScript({ args }) {
        if (args?.[0]?.mode === 'capture') controller.abort();
      },
    });
    const kept = await captureFramesViaBrowser({
      tabId: 5,
      url: 'https://video.test/watch',
      timestamps: [10, 30],
      allowInPlace: true,
      signal: controller.signal,
      chromeApi: harness.api,
    });
    assert.equal(kept.aborted, true);
    assert.equal(kept.ok, true);
    assert.ok(kept.frames.filter((frame) => frame.blob).length >= 1);
  } finally {
    restore();
  }
}

{
  const rejected = await captureKeyframes({
    url: 'https://video.test/watch',
    tabId: 5,
    preferChannel: 'browser-b0',
    requests: [{ id: 'black', targetSec: 10 }],
    deps: {
      captureFramesViaBrowser: async () => ({
        ok: true,
        channel: 'browser-b0',
        frames: [{ index: 0, ok: true, blank: true, tSec: 10, blob: new Blob([0]) }],
      }),
    },
  });
  assert.equal(rejected.ok, false);
  assert.equal(rejected.frames.some((frame) => frame.blob), false);
}

{
  const video = makeVideo({ _t: 4, paused: true });
  const restore = installDocument(video);
  const original = 'https://www.youtube.com/watch?v=abcdefghijk';
  const replacement = 'https://www.youtube.com/watch?v=lmnopqrstuv';
  let current = original;
  const previousLocation = globalThis.location;
  try {
    const api = {
      tabs: {
        async get() { return { id: 5, url: current }; },
      },
      scripting: {
        async executeScript({ func, args }) {
          current = replacement;
          globalThis.location = { href: replacement };
          return [{ result: await func(...(args || [])) }];
        },
      },
    };
    const frame = await captureCurrentPlayerFrame({
      tabId: 5,
      url: original,
      videoKey: 'yt:abcdefghijk',
      chromeApi: api,
    });
    assert.equal(frame.ok, false);
    assert.equal(frame.errorCode, 'SOURCE_MISMATCH');
    assert.equal(frame.blob, undefined);
  } finally {
    if (previousLocation === undefined) delete globalThis.location;
    else globalThis.location = previousLocation;
    restore();
  }
}

{
  const video = makeVideo({ _t: 1, paused: true });
  const restore = installDocument(video);
  const original = 'https://www.youtube.com/watch?v=abcdefghijk';
  const replacement = 'https://www.youtube.com/watch?v=lmnopqrstuv';
  let current = original;
  try {
    const api = {
      tabs: { async get() { return { id: 5, url: current }; } },
      scripting: {
        async executeScript({ func, args }) {
          if (args?.[0]?.mode === 'capture') current = replacement;
          return [{ result: await func(...(args || [])) }];
        },
      },
    };
    const captured = await captureFramesViaBrowser({
      tabId: 5,
      url: original,
      timestamps: [12],
      allowInPlace: true,
      chromeApi: api,
    });
    assert.equal(captured.ok, false);
    assert.equal(captured.errorCode, 'SOURCE_MISMATCH');
    assert.equal((captured.frames || []).some((frame) => frame.blob), false);
  } finally {
    restore();
  }
}

{
  const video = makeVideo({ _t: 6, paused: true });
  const restore = installDocument(video);
  const url = 'https://www.bilibili.com/video/BV1xx411c7mD/?spm_id_from=333.1007';
  const previous = globalThis.location;
  globalThis.location = { href: url };
  try {
    const api = {
      tabs: { async get() { return { id: 5, url }; } },
      scripting: {
        async executeScript({ func, args }) {
          return [{ result: await func(...(args || [])) }];
        },
      },
    };
    const frame = await captureCurrentPlayerFrame({
      tabId: 5,
      url,
      videoKey: 'bili:BV1xx411c7mD',
      chromeApi: api,
    });
    assert.equal(frame.ok, true, frame.error);
    assert.ok(frame.blob);
  } finally {
    if (previous === undefined) delete globalThis.location;
    else globalThis.location = previous;
    restore();
  }
}

{
  const video = makeVideo({ videoWidth: 320, videoHeight: 180, _t: 2, paused: true });
  const restore = installDocument(video);
  globalThis.document.createElement = (tag) => {
    if (tag !== 'canvas') return {};
    return {
      width: 1,
      height: 1,
      getContext() {
        return {
          drawImage() {},
          getImageData(_x, _y, w, h) {
            const data = new Uint8ClampedArray(Math.max(4, w * h * 4));
            data.fill(200);
            return { data };
          },
        };
      },
      toDataURL(type = 'image/webp') {
        return `data:${type};base64,${Buffer.from('letter').toString('base64')}`;
      },
    };
  };
  try {
    const harness = chromeFor(video);
    const shot = await captureFramesViaBrowser({
      tabId: 5,
      url: 'https://video.test/watch',
      timestamps: [8],
      allowInPlace: true,
      width: 320,
      chromeApi: harness.api,
    });
    assert.equal(shot.ok, true);
    assert.ok(shot.frames[0].blob);
  } finally {
    restore();
  }
}

{
  const blackJpeg = Buffer.from('/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAAoHBwgHBgoICAgLCgoLDhgQDg0NDh0VFhEYIx8lJCIfIiEmKzcvJik0KSEiMEExNDk7Pj4+JS5ESUM8SDc9Pjv/2wBDAQoLCw4NDhwQEBw7KCIoOzs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozv/wAARCAAYACADASIAAhEBAxEB/8QAHwAAAQUBAQEBAQEAAAAAAAAAAAECAwQFBgcICQoL/8QAtRAAAgEDAwIEAwUFBAQAAAF9AQIDAAQRBRIhMUEGE1FhByJxFDKBkaEII0KxwRVS0fAkM2JyggkKFhcYGRolJicoKSo0NTY3ODk6Q0RFRkdISUpTVFVWV1hZWmNkZWZnaGlqc3R1dnd4eXqDhIWGh4iJipKTlJWWl5iZmqKjpKWmp6ipqrKztLW2t7i5usLDxMXGx8jJytLT1NXW19jZ2uHi4+Tl5ufo6erx8vP09fb3+Pn6/8QAHwEAAwEBAQEBAQEBAQAAAAAAAAECAwQFBgcICQoL/8QAtREAAgECBAQDBAcFBAQAAQJ3AAECAxEEBSExBhJBUQdhcRMiMoEIFEKRobHBCSMzUvAVYnLRChYkNOEl8RcYGRomJygpKjU2Nzg5OkNERUZHSElKU1RVVldYWVpjZGVmZ2hpanN0dXZ3eHl6goOEhYaHiImKkpOUlZaXmJmaoqOkpaanqKmqsrO0tba3uLm6wsPExcbHyMnK0tPU1dbX2Nna4uPk5ebn6Onq8vP09fb3+Pn6/9oADAMBAAIRAxEAPwDxmiiigAooooAKKKKACiiigD//2Q==', 'base64');
  const grayJpeg = Buffer.from('/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAAoHBwgHBgoICAgLCgoLDhgQDg0NDh0VFhEYIx8lJCIfIiEmKzcvJik0KSEiMEExNDk7Pj4+JS5ESUM8SDc9Pjv/2wBDAQoLCw4NDhwQEBw7KCIoOzs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozv/wAARCAAYACADASIAAhEBAxEB/8QAHwAAAQUBAQEBAQEAAAAAAAAAAAECAwQFBgcICQoL/8QAtRAAAgEDAwIEAwUFBAQAAAF9AQIDAAQRBRIhMUEGE1FhByJxFDKBkaEII0KxwRVS0fAkM2JyggkKFhcYGRolJicoKSo0NTY3ODk6Q0RFRkdISUpTVFVWV1hZWmNkZWZnaGlqc3R1dnd4eXqDhIWGh4iJipKTlJWWl5iZmqKjpKWmp6ipqrKztLW2t7i5usLDxMXGx8jJytLT1NXW19jZ2uHi4+Tl5ufo6erx8vP09fb3+Pn6/8QAHwEAAwEBAQEBAQEBAQAAAAAAAAECAwQFBgcICQoL/8QAtREAAgECBAQDBAcFBAQAAQJ3AAECAxEEBSExBhJBUQdhcRMiMoEIFEKRobHBCSMzUvAVYnLRChYkNOEl8RcYGRomJygpKjU2Nzg5OkNERUZHSElKU1RVVldYWVpjZGVmZ2hpanN0dXZ3eHl6goOEhYaHiImKkpOUlZaXmJmaoqOkpaanqKmqsrO0tba3uLm6wsPExcbHyMnK0tPU1dbX2Nna4uPk5ebn6Onq8vP09fb3+Pn6/9oADAMBAAIRAxEAPwDqqKKKACiiigAooooAKKKKAP/Z', 'base64');
  const browserCalls = [];
  const replaced = await captureKeyframes({
    url: 'https://video.test/watch',
    tabId: 5,
    requests: [{ id: 'black-jpeg', targetSec: 4 }],
    deps: {
      captureFramesViaMediaHelper: async () => ({
        ok: true,
        channel: 'media-helper',
        frames: [{ index: 0, ok: true, tSec: 4, mime: 'image/jpeg', blob: new Blob([blackJpeg], { type: 'image/jpeg' }) }],
      }),
      captureFramesViaBrowser: async () => {
        browserCalls.push('black');
        return { ok: true, channel: 'browser-b1', frames: [{ index: 0, ok: true, tSec: 4, blob: new Blob(['visible']) }] };
      },
    },
  });
  assert.deepEqual(browserCalls, ['black']);
  assert.equal(await replaced.frames[0].blob.text(), 'visible');
  const kept = await captureKeyframes({
    url: 'https://video.test/watch',
    tabId: 5,
    requests: [{ id: 'gray-jpeg', targetSec: 5 }],
    deps: {
      captureFramesViaMediaHelper: async () => ({
        ok: true,
        channel: 'media-helper',
        frames: [{ index: 0, ok: true, tSec: 5, mime: 'image/jpeg', blob: new Blob([grayJpeg], { type: 'image/jpeg' }) }],
      }),
      captureFramesViaBrowser: async () => {
        browserCalls.push('gray');
        return { ok: false, frames: [] };
      },
    },
  });
  assert.deepEqual(browserCalls, ['black']);
  assert.equal(kept.ok, true);
  assert.ok(kept.frames[0].blob);
}

{
  // Round 6 regression 1: default WebP black frame is rejected and falls back to browser capture.
  const blackWebp = Buffer.from('UklGRjIAAABXRUJQVlA4ICYAAADQAgCdASogABIAPm00lkekIyIhKAgAgA2JaQAAPaOgAP77nMAAAA==', 'base64');
  const grayWebp = Buffer.from('UklGRjIAAABXRUJQVlA4ICYAAADQAgCdASogABIAPm00l0gkIyIhKAgAgA2JaQAAPaOgAP7N8AAAAA==', 'base64');
  const hasFfmpeg = spawnSync('ffmpeg', ['-version'], { stdio: 'ignore' }).status === 0;
  const prevBitmap = globalThis.createImageBitmap;
  const prevOffscreen = globalThis.OffscreenCanvas;
  if (!hasFfmpeg) {
    globalThis.createImageBitmap = async (blob) => {
      const buf = Buffer.from(await blob.arrayBuffer());
      const luma = buf.equals(blackWebp) ? 0 : 128;
      return { width: 32, height: 18, _luma: luma, close() {} };
    };
    globalThis.OffscreenCanvas = class {
      constructor(width, height) {
        this.width = width;
        this.height = height;
        this._luma = 128;
      }
      getContext() {
        return {
          drawImage: (bitmap) => { this._luma = bitmap._luma; },
          getImageData: () => ({ data: paint(this.width, this.height, () => this._luma) }),
        };
      }
    };
  }
  try {
    const browserCalls = [];
    const replaced = await captureKeyframes({
      url: 'https://video.test/watch',
      tabId: 5,
      format: 'webp',
      requests: [{ id: 'black-webp', targetSec: 4 }],
      deps: {
        captureFramesViaMediaHelper: async () => ({
          ok: true,
          channel: 'media-helper',
          frames: [{ index: 0, ok: true, tSec: 4, mime: 'image/webp', blob: new Blob([blackWebp], { type: 'image/webp' }) }],
        }),
        captureFramesViaBrowser: async () => {
          browserCalls.push('black-webp');
          return { ok: true, channel: 'browser-b0', frames: [{ index: 0, ok: true, tSec: 4, blob: new Blob(['visible-webp']) }] };
        },
      },
    });
    assert.deepEqual(browserCalls, ['black-webp']);
    assert.equal(await replaced.frames[0].blob.text(), 'visible-webp');

    const helperOnlyBlack = await captureKeyframes({
      url: 'https://video.test/watch',
      tabId: 5,
      preferChannel: 'media-helper',
      format: 'webp',
      requests: [{ id: 'black-webp-only', targetSec: 4 }],
      deps: {
        captureFramesViaMediaHelper: async () => ({
          ok: true,
          channel: 'media-helper',
          frames: [{ index: 0, ok: true, tSec: 4, mime: 'image/webp', blob: new Blob([blackWebp], { type: 'image/webp' }) }],
        }),
      },
    });
    assert.equal(helperOnlyBlack.ok, false);
    assert.equal(helperOnlyBlack.fallbackReason, 'blank-frame');

    const keptWebp = await captureKeyframes({
      url: 'https://video.test/watch',
      tabId: 5,
      format: 'webp',
      requests: [{ id: 'gray-webp', targetSec: 5 }],
      deps: {
        captureFramesViaMediaHelper: async () => ({
          ok: true,
          channel: 'media-helper',
          frames: [{ index: 0, ok: true, tSec: 5, mime: 'image/webp', blob: new Blob([grayWebp], { type: 'image/webp' }) }],
        }),
        captureFramesViaBrowser: async () => {
          browserCalls.push('gray-webp');
          return { ok: false, frames: [] };
        },
      },
    });
    assert.deepEqual(browserCalls, ['black-webp']);
    assert.equal(keptWebp.ok, true);
    assert.ok(keptWebp.frames[0].blob);
  } finally {
    if (!hasFfmpeg) {
      globalThis.createImageBitmap = prevBitmap;
      globalThis.OffscreenCanvas = prevOffscreen;
    }
  }
}

{
  // Round 6 regression 2: equivalent generic URLs differing only by tracking/timestamp query params must match.
  const video = makeVideo({ _t: 9, paused: true });
  const restore = installDocument(video);
  const originalWithTracking = 'https://courses.example.com/lesson/42?utm_source=newsletter&t=15&si=abc#intro';
  const strippedUrl = 'https://courses.example.com/lesson/42';
  const previous = globalThis.location;
  globalThis.location = { href: strippedUrl };
  try {
    const api = {
      tabs: { async get() { return { id: 5, url: strippedUrl }; } },
      scripting: {
        async executeScript({ func, args }) {
          return [{ result: await func(...(args || [])) }];
        },
      },
    };
    const frame = await captureCurrentPlayerFrame({
      tabId: 5,
      url: originalWithTracking,
      chromeApi: api,
    });
    assert.equal(frame.ok, true, frame.error);
    assert.ok(frame.blob);
  } finally {
    if (previous === undefined) delete globalThis.location;
    else globalThis.location = previous;
    restore();
  }
}

{
  // Round 6 regression 3: in-place restore must NOT mutate replacement video if tab navigated right before restore script executes.
  const videoA = makeVideo({ _t: 14, paused: false, playbackRate: 1.5, muted: false });
  const videoB = makeVideo({ _t: 55, paused: true, playbackRate: 1.0, muted: true });
  let activeVideo = videoA;
  const restoreDoc = installDocument(videoA);
  const origQsa = globalThis.document.querySelectorAll;
  globalThis.document.querySelectorAll = (sel) => (sel === 'video' ? [activeVideo] : origQsa(sel));
  const originalUrl = 'https://www.youtube.com/watch?v=abcdefghijk';
  const replacementUrl = 'https://www.youtube.com/watch?v=lmnopqrstuv';
  const previousLoc = globalThis.location;
  globalThis.location = { href: originalUrl };
  try {
    const api = {
      tabs: {
        async get() {
          // Simulates race: tabs.get still sees originalUrl just before navigation completes in the page.
          return { id: 5, url: originalUrl };
        },
      },
      scripting: {
        async executeScript({ func, args }) {
          if (args?.[0]?.mode === 'restore') {
            activeVideo = videoB;
            globalThis.location = { href: replacementUrl };
          }
          return [{ result: await func(...(args || [])) }];
        },
      },
    };
    await captureFramesViaBrowser({
      tabId: 5,
      url: originalUrl,
      timestamps: [20],
      allowInPlace: true,
      chromeApi: api,
    });
    assert.equal(videoB.currentTime, 55, 'replacement video currentTime must remain untouched');
    assert.equal(videoB.playbackRate, 1.0, 'replacement video playbackRate must remain untouched');
    assert.equal(videoB.muted, true, 'replacement video muted must remain untouched');
    assert.equal(videoB.paused, true, 'replacement video paused must remain untouched');
  } finally {
    if (previousLoc === undefined) delete globalThis.location;
    else globalThis.location = previousLoc;
    restoreDoc();
  }
}

{
  const diagramA = grid(10);
  const diagramB = grid(10, [[0, 90], [1, 90], [2, 90], [3, 90], [4, 90], [5, 90], [6, 90]]);
  assert.equal(isDuplicateFrame(
    { blockGrid: Array(64).fill(1), dHash64: 1n },
    { blockGrid: Array(64).fill(1), dHash64: 2n },
    { visualNeed: 'diagram' },
  ), true);
  const diagrams = selectBestFrames([
    { tSec: 0, visualNeed: 'diagram', sharpness: 40, dHash64: 1n, blockGrid: diagramA },
    { tSec: 10, visualNeed: 'diagram', sharpness: 50, dHash64: 2n, blockGrid: diagramB },
  ], { maxFrames: 5, minGapSec: 15 });
  assert.deepEqual(diagrams.map((frame) => frame.tSec), [0, 10]);
  const aligned = expandCompactedFrames(
    [{ index: 0, ok: true, requestedSec: 40, tSec: 44, blob: new Blob(['later']) }],
    [{ targetSec: 40 }],
  );
  assert.equal(aligned[0].requestedSec, 40);
  assert.equal(aligned[0].tSec, 44);
}

{
  const bodies = [];
  const fetchFor = (version) => async (url, options = {}) => {
    const href = String(url);
    const method = options.method || 'GET';
    if (href.endsWith('/health')) return Response.json({ ok: true, frames: true, framesVersion: version, service: 'pagelens-media' });
    if (method === 'POST') {
      bodies.push(JSON.parse(options.body));
      return Response.json({ id: `job-v${version}` });
    }
    if (method === 'DELETE') return Response.json({ ok: true });
    if (href.endsWith('/frame/0')) return new Response(Uint8Array.from([3]), { headers: { 'content-type': 'image/webp' } });
    return Response.json({
      status: 'ready',
      duration: 90,
      frames: [{
        index: 0,
        ok: true,
        requestedSec: 40,
        actualSec: 44,
        timestampSec: 44,
        sharpness: 33,
        edgeDensity: 0.25,
        structureRatio: 0.4,
        isBlackOrBlank: false,
        isBlurry: false,
        dHash64: '0123456789abcdef',
        blockGrid: [16, 32, 48, 64, 80, 96, 112, 128, 144],
        settledOffsetSec: 4,
        width: 320,
        height: 180,
      }],
    });
  };
  const v2 = await captureFramesViaMediaHelper({
    url: 'https://video.test/watch',
    timestamps: [40],
    windows: [{ targetSec: 40, windowStartSec: 38, windowEndSec: 46, visualNeed: 'diagram', label: 'arch' }],
    fetchImpl: fetchFor(2),
  });
  assert.deepEqual(bodies[0].timestamps, [40]);
  assert.equal(bodies[0].windows[0].windowStartSec, 38);
  assert.equal(bodies[0].windows[0].windowEndSec, 46);
  assert.equal(bodies[0].windows[0].visualNeed, 'diagram');
  assert.equal(v2.frames[0].tSec, 44);
  assert.equal(v2.frames[0].requestedSec, 40);
  assert.equal(v2.frames[0].sharpness, 33);
  assert.equal(v2.frames[0].structureRatio, 0.4);
  assert.equal(v2.frames[0].dHash64, '0123456789abcdef');
  assert.equal(v2.frames[0].blockGrid.length, 9);
  const kept = await captureKeyframes({
    url: 'https://video.test/watch',
    preferChannel: 'media-helper',
    requests: [{ id: 'arch', targetSec: 40, visualNeed: 'diagram', windowStartSec: 38, windowEndSec: 46 }],
    deps: {
      captureFramesViaMediaHelper: async () => ({
        ok: true,
        channel: 'media-helper',
        frames: [{
          index: 0,
          ok: true,
          tSec: 44,
          requestedSec: 40,
          sharpness: 33,
          edgeDensity: 0.25,
          structureRatio: 0.4,
          isBlackOrBlank: false,
          isBlurry: false,
          dHash64: '0123456789abcdef',
          blockGrid: [16, 32, 48, 64, 80, 96, 112, 128, 144],
          blob: new Blob(['metrics']),
        }],
      }),
    },
  });
  assert.equal(kept.frames[0].sharpness, 33);
  assert.equal(kept.frames[0].structureRatio, 0.4);
  assert.equal(kept.frames[0].edgeDensity, 0.25);
  assert.equal(kept.frames[0].dHash64, '0123456789abcdef');
  assert.equal(kept.frames[0].isBlurry, false);
  bodies.length = 0;
  await captureFramesViaMediaHelper({
    url: 'https://video.test/watch',
    timestamps: [40],
    windows: [{ targetSec: 40, windowStartSec: 38, windowEndSec: 46, visualNeed: 'diagram' }],
    fetchImpl: fetchFor(1),
  });
  assert.equal(Object.hasOwn(bodies[0], 'windows'), false);
  assert.deepEqual(bodies[0].timestamps, [40]);
}

{
  let seenWindows = null;
  const singleWindow = await captureSingleKeyframe({
    url: 'https://video.test/watch',
    tSec: 40,
    requestId: 'refresh',
    visualNeed: 'chart',
    windowStartSec: 38,
    windowEndSec: 46,
    deps: {
      captureFramesViaMediaHelper: async (options) => {
        seenWindows = options.windows;
        return { ok: true, channel: 'media-helper', frames: [{ index: 0, ok: true, tSec: 42, requestedSec: 40, blob: new Blob(['one']) }] };
      },
    },
  });
  assert.equal(singleWindow.ok, true);
  assert.equal(seenWindows[0].windowStartSec, 38);
  assert.equal(seenWindows[0].windowEndSec, 46);
  assert.equal(seenWindows[0].visualNeed, 'chart');
  assert.equal(seenWindows[0].targetSec, 40);
}

{
  const duped = await captureKeyframes({
    url: 'https://video.test/watch',
    preferChannel: 'media-helper',
    requests: [
      { id: 'a', targetSec: 1, visualNeed: 'demo' },
      { id: 'b', targetSec: 30, visualNeed: 'demo' },
    ],
    deps: {
      captureFramesViaMediaHelper: async () => ({
        ok: true,
        channel: 'media-helper',
        frames: [
          { index: 0, ok: true, tSec: 1.4, requestedSec: 1, dHash64: '0123456789abcdef', blob: new Blob(['a']) },
          { index: 1, ok: true, tSec: 30.4, requestedSec: 30, dHash64: '0123456789abcdef', blob: new Blob(['b']) },
        ],
      }),
    },
  });
  assert.equal(duped.frames.length, 2);
  assert.equal(duped.frames[0].ok, true);
  assert.ok(duped.frames[0].blob);
  assert.equal(duped.frames[1].index, 1);
  assert.equal(duped.frames[1].ok, false);
  assert.equal(duped.frames[1].duplicate, true);
  assert.equal(duped.frames[1].error, 'duplicate-frame');
  assert.equal(duped.frames[1].blob, undefined);
  assert.equal(duped.frames[1].requestId, 'b');
}

{
  const calls = [];
  const tainted = await captureKeyframes({
    url: 'https://video.test/watch',
    tabId: 5,
    requests: [{ targetSec: 12, visualNeed: 'slide' }],
    deps: {
      captureFramesViaMediaHelper: async () => ({ ok: false, fallbackReason: 'helper-unavailable' }),
      captureFramesViaBrowser: async (options) => {
        calls.push(options.allowInPlace === true);
        return { ok: false, errorCode: 'CANVAS_TAINTED', error: '画布被跨域污染，无法读取画面', frames: [] };
      },
    },
  });
  assert.deepEqual(calls, [false]);
  assert.equal(tainted.errorCode, 'CANVAS_TAINTED');
  assert.equal(tainted.diagnostics.reason, 'CANVAS_TAINTED');
  const liveCalls = [];
  const blocked = await captureKeyframes({
    url: 'https://video.test/watch',
    tabId: 5,
    interpretRunning: true,
    requests: [{ targetSec: 8 }],
    deps: {
      captureFramesViaMediaHelper: async () => ({ ok: false, fallbackReason: 'helper-unavailable' }),
      captureFramesViaBrowser: async (options) => {
        liveCalls.push(options.allowInPlace === true);
        assert.equal(options.interpretRunning, true);
        return { ok: false, fallbackReason: 'video-not-ready' };
      },
    },
  });
  assert.deepEqual(liveCalls, [false]);
  assert.equal(blocked.errorCode, 'INTERPRET_RUNNING');
}

{
  const video = makeVideo({ _t: 1, paused: true });
  const restore = installDocument(video);
  try {
    const harness = chromeFor(video);
    const updates = [];
    harness.api.tabs.update = async (id, info) => { updates.push({ id, ...info }); };
    const background = await captureFramesViaBrowser({
      tabId: 5,
      url: 'https://video.test/watch',
      timestamps: [18],
      chromeApi: harness.api,
    });
    assert.equal(background.ok, true);
    assert.equal(video.seekCount, 4);
    assert.deepEqual(updates, [{ id: 77, muted: true }]);
    const inplace = makeVideo({ _t: 1, paused: true });
    const assigned = [];
    Object.defineProperty(inplace, 'currentTime', {
      configurable: true,
      get() { return this._t; },
      set(value) {
        assigned.push(Number(value));
        this.seeking = true;
        this._t = Number(value);
        this.seekCount += 1;
        this.seeking = false;
        queueMicrotask(() => this.emit('seeked'));
      },
    });
    const restoreIn = installDocument(inplace);
    try {
      const inPlace = await captureFramesViaBrowser({
        tabId: 5,
        url: 'https://video.test/watch',
        timestamps: [18],
        allowInPlace: true,
        chromeApi: chromeFor(inplace).api,
      });
      assert.equal(inPlace.ok, true);
      const forward = assigned.filter((value) => value > 2);
      assert.equal(forward.length, 2, `in-place seeks ${assigned.join(',')}`);
    } finally {
      restoreIn();
    }
  } finally {
    restore();
  }
}

{
  const video = makeVideo({ _t: 0, paused: true });
  video.requestVideoFrameCallback = () => 1;
  const realAdd = video.addEventListener.bind(video);
  video.addEventListener = (name, fn) => {
    realAdd(name, (...args) => {
      if (name === 'seeked' && video._t < 20) return;
      fn(...args);
    });
  };
  const restore = installDocument(video);
  try {
    const harness = chromeFor(video);
    const isolated = await captureFramesViaBrowser({
      tabId: 5,
      url: 'https://video.test/watch',
      timestamps: [5, 30],
      allowInPlace: true,
      seekTimeoutMs: 40,
      chromeApi: harness.api,
    });
    assert.equal(isolated.frames.length, 2);
    assert.equal(isolated.frames[0].ok, false);
    assert.equal(isolated.frames[0].error, 'seek-timeout');
    assert.equal(isolated.frames[0].index, 0);
    assert.equal(isolated.frames[1].ok, true);
    assert.ok(isolated.frames[1].blob);
    assert.equal(isolated.frames[1].index, 1);
    assert.ok(isolated.frames[1].tSec >= 30);
  } finally {
    restore();
  }
}

{
  const video = makeVideo({ _t: 12, paused: true });
  const restore = installDocument(video);
  globalThis.document.createElement = (tag) => {
    if (tag !== 'canvas') return {};
    return {
      width: 1,
      height: 1,
      getContext() {
        return {
          drawImage() {},
          getImageData(_x, _y, w, h) {
            const data = new Uint8ClampedArray(w * h * 4);
            const slide = video.currentTime >= 44;
            for (let y = 0; y < h; y++) {
              for (let x = 0; x < w; x++) {
                const value = slide ? ((Math.floor(x / 4) % 2 === 0) ? 20 : 230) : 140;
                const offset = (y * w + x) * 4;
                data[offset] = data[offset + 1] = data[offset + 2] = value;
                data[offset + 3] = 255;
              }
            }
            return { data };
          },
        };
      },
      toDataURL(type = 'image/webp') {
        return `data:${type};base64,${Buffer.from('slide').toString('base64')}`;
      },
    };
  };
  try {
    const harness = chromeFor(video);
    const picked = await captureFramesViaBrowser({
      tabId: 5,
      url: 'https://video.test/watch',
      timestamps: [40],
      windows: [{ start: 38, end: 46, visualNeed: 'diagram' }],
      chromeApi: harness.api,
    });
    assert.equal(picked.ok, true);
    assert.ok(picked.frames[0].tSec >= 44, `settled tSec ${picked.frames[0].tSec}`);
    assert.notEqual(picked.frames[0].tSec, 40);
    assert.ok(picked.frames[0].sharpness > 12);
    assert.ok(picked.frames[0].structureRatio > 0);
    assert.match(String(picked.frames[0].dHash64), /^[0-9a-f]{16}$/);
    assert.equal(picked.frames[0].blockGrid.length, 9);
    assert.equal(typeof picked.frames[0].edgeDensity, 'number');
  } finally {
    restore();
  }
}

{
  const video = makeVideo({ _t: 3, paused: true, muted: false });
  const restore = installDocument(video);
  try {
    const harness = chromeFor(video);
    const realExec = harness.api.scripting.executeScript.bind(harness.api.scripting);
    let stopInterpret = false;
    harness.api.scripting.executeScript = async (request) => {
      const result = await realExec(request);
      if (request.args?.[0]?.mode === 'capture') stopInterpret = true;
      return result;
    };
    const raced = await captureFramesViaBrowser({
      tabId: 5,
      url: 'https://video.test/watch',
      timestamps: [4, 12],
      allowInPlace: true,
      isInterpretRunning: () => stopInterpret,
      chromeApi: harness.api,
    });
    assert.equal(raced.ok, false);
    assert.equal(raced.errorCode, 'INTERPRET_RUNNING');
    assert.equal(raced.fallbackReason, 'interpret-running');
    assert.equal(raced.error, '同传进行中，不会改动当前播放器');
    assert.deepEqual(raced.frames, []);
    assert.equal(harness.scripts.filter((item) => item.mode === 'capture').length, 1);
    assert.equal(harness.scripts.some((item) => item.mode === 'restore'), false);
    assert.notEqual(video.currentTime, 3);
  } finally {
    restore();
  }
}

{
  // B1 must check isInterpretRunning before every single sample seek AND after await articleTabMatchesSource in finally.
  const video = makeVideo({ _t: 5, paused: true, muted: false });
  const restore = installDocument(video);
  try {
    const harness = chromeFor(video);
    let active = false;
    const captureArgs = [];
    const realExec = harness.api.scripting.executeScript.bind(harness.api.scripting);
    harness.api.scripting.executeScript = async (request) => {
      if (request.args?.[0]?.mode === 'capture') captureArgs.push(request.args[0]);
      return realExec(request);
    };
    const realTabsGet = harness.api.tabs.get.bind(harness.api.tabs);
    let tabGetCalls = 0;
    harness.api.tabs.get = async (id) => {
      const tab = await realTabsGet(id);
      tabGetCalls += 1;
      // Flip interpretation active while the finally restore tab-match await is in flight.
      if (tabGetCalls === 4) active = true;
      return tab;
    };
    const res = await captureFramesViaBrowser({
      tabId: 5,
      url: 'https://video.test/watch',
      timestamps: [10],
      windows: [{ start: 8, end: 14, visualNeed: 'diagram' }],
      allowInPlace: true,
      isInterpretRunning: () => active,
      chromeApi: harness.api,
    });
    assert.equal(res.ok, true);
    assert.equal(captureArgs.length, 2, 'each B1 sample runs in its own single-sample injection');
    assert.ok(captureArgs.every((item) => item.timestamps.length === 1 && item.maxSamples === 1));
    assert.equal(harness.scripts.some((item) => item.mode === 'restore'), false, 'restore skipped when interpretation starts during tab lookup');
  } finally {
    restore();
  }
}

{
  const video = makeVideo({ _t: 2, paused: true });
  const assigned = [];
  const descriptor = Object.getOwnPropertyDescriptor(video, 'currentTime');
  Object.defineProperty(video, 'currentTime', {
    configurable: true,
    get() { return video._t; },
    set(value) {
      assigned.push(Number(value));
      descriptor.set.call(video, value);
    },
  });
  const restore = installDocument(video);
  try {
    const pageExact = await videoArticlePageTask({
      mode: 'capture',
      timestamps: [9],
      exact: true,
      restore: true,
      width: 32,
      quality: 0.8,
      format: 'image/webp',
    });
    assert.ok(Math.abs(pageExact.frames[0].tSec - 9) < 0.001, `page exact tSec ${pageExact.frames[0].tSec}`);
    const harness = chromeFor(video);
    const exactShot = await captureFramesViaBrowser({
      tabId: 5,
      url: 'https://video.test/watch',
      timestamps: [9],
      allowInPlace: true,
      exact: true,
      chromeApi: harness.api,
    });
    assert.equal(exactShot.ok, true);
    assert.ok(Math.abs(exactShot.frames[0].tSec - 9) < 0.001, `exact tSec ${exactShot.frames[0].tSec}`);
    assert.equal(assigned.some((value) => value >= 11), false, `seeks ${assigned.join(',')}`);
  } finally {
    restore();
  }
}

{
  const calls = [];
  const shot = await captureSingleKeyframe({
    url: 'https://video.test/watch',
    tSec: 9,
    exact: true,
    preferChannel: 'browser-b1',
    deps: {
      captureFramesViaBrowser: async (options) => {
        calls.push(options);
        return { ok: true, channel: 'browser-b1', frames: [{ index: 0, ok: true, tSec: 9, blob: new Blob(['e']) }] };
      },
    },
  });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].allowInPlace, true);
  assert.equal(calls[0].exact, true);
  assert.deepEqual(calls[0].timestamps, [9]);
  assert.equal(calls[0].windows[0].exact, true);
  assert.equal(shot.frame.tSec, 9);
}

{
  const posted = [];
  const dup = await captureFramesViaMediaHelper({
    url: 'https://video.test/watch',
    timestamps: [10, 10],
    windows: [
      { targetSec: 10, windowStartSec: 8, windowEndSec: 14, visualNeed: 'slide' },
      { targetSec: 10, windowStartSec: 9, windowEndSec: 16, visualNeed: 'code' },
    ],
    fetchImpl: async (url, options = {}) => {
      const href = String(url);
      const method = options.method || 'GET';
      if (href.endsWith('/health')) return Response.json({ ok: true, frames: true, framesVersion: 2, service: 'pagelens-media' });
      if (method === 'POST') {
        posted.push(JSON.parse(options.body));
        return Response.json({ id: 'job-dup' });
      }
      if (method === 'DELETE') return Response.json({ ok: true });
      if (href.endsWith('/frame/0')) return new Response(Uint8Array.from([1]), { headers: { 'content-type': 'image/webp' } });
      if (href.endsWith('/frame/1')) return new Response(Uint8Array.from([2, 2]), { headers: { 'content-type': 'image/webp' } });
      return Response.json({
        status: 'ready',
        framesProgress: { completed: 2, total: 2 },
        frames: [
          { index: 0, ok: true, requestedSec: 10, t: 10.2 },
          { index: 1, ok: true, requestedSec: 10, t: 11 },
        ],
      });
    },
  });
  assert.deepEqual(posted[0].timestamps, [10, 10]);
  assert.equal(posted[0].windows.length, 2);
  assert.equal(posted[0].windows[0].visualNeed, 'slide');
  assert.equal(posted[0].windows[1].visualNeed, 'code');
  assert.equal(dup.frames.length, 2);
  assert.equal(dup.frames[0].index, 0);
  assert.equal(dup.frames[1].index, 1);
  assert.equal(dup.frames[0].blob.size, 1);
  assert.equal(dup.frames[1].blob.size, 2);
}

{
  const progress = [];
  await captureFramesViaMediaHelper({
    url: 'https://video.test/watch',
    timestamps: [1, 2, 3, 4],
    onProgress: (event) => progress.push(event),
    fetchImpl: async (url, options = {}) => {
      const href = String(url);
      const method = options.method || 'GET';
      if (href.endsWith('/health')) return Response.json({ ok: true, frames: true, service: 'pagelens-media' });
      if (method === 'POST') return Response.json({ id: 'job-fp' });
      if (method === 'DELETE') return Response.json({ ok: true });
      if (href.includes('/frame/')) return new Response(Uint8Array.from([7]), { headers: { 'content-type': 'image/webp' } });
      return Response.json({
        status: 'ready',
        framesProgress: { completed: 3, total: 4 },
        frames: [
          { index: 0, ok: true, t: 1 },
          { index: 1, ok: false, error: 'failed-shot' },
          { index: 2, ok: true, t: 3 },
        ],
      });
    },
  });
  assert.ok(progress.some((event) => event.completed === 3 && event.total === 4), JSON.stringify(progress));
}

console.log('test_video_article_capture: ok');
