import assert from 'node:assert/strict';
import { mock } from 'node:test';
import { debugLog, debugId, exportDebugLog, DEBUG_LIMIT } from '../lib/debug-log.js';
import { setDebugLogContext, setDebugLogSink, flushDebugLog, installNativeDebugLogSink } from '../lib/debug-log.js';
import { closeNativeTransport, getNativeTransportStats } from '../lib/native-host.js';
const original = console.info;
const printed = [];
console.info = (...args) => printed.push(args);
try {
  assert.notEqual(debugId('test'), debugId('test'));
  debugLog('test', { apiKey: 'secret1', authorization: 'secret2', blob: 'audio-bytes',
    url: 'https://user:password@example.test/video?token=secret3#secret4',
    error: new Error('secret5'), nested: { headers: { Authorization: 'secret6' } },
    text: '优优独播剧场——', auth: 'Bearer secret7' });
  const saved = exportDebugLog();
  for (const token of ['secret1','secret2','secret3','secret4','secret5','secret6','secret7','audio-bytes','user:password']) assert(!saved.includes(token), token);
  assert(saved.includes('优优独播剧场'), 'keep diagnostic ASR text');
  debugLog('agent.tool.start', { name: 'update_settings', args: { changes: [{ key: 'asr.apiKey', value: 'secret8' }, { key: 'uiTheme', value: 'cyber' }] } });
  const settingsLog = exportDebugLog();
  assert(!settingsLog.includes('secret8'), 'key/value pairs naming a secret are redacted');
  assert(settingsLog.includes('cyber') && settingsLog.includes('asr.apiKey'), 'non-secret settings stay readable');
  assert.equal(printed[0][0], '[PageLens debug]');
  assert.equal(JSON.parse(printed[0][1]).event, 'test');
  for (let i = 0; i < DEBUG_LIMIT + 20; i++) debugLog('translation.raw', { i, text: 'x'.repeat(5000) });
  debugLog('agent.tool', { name: 'run_shell', command: 'ls /tmp' });
  const log = JSON.parse(exportDebugLog());
  assert.equal(log.entries.length, DEBUG_LIMIT);
  assert.ok(log.counts, 'export includes event counts');
  assert.ok(log.entries.some((e) => e.event === 'agent.tool'), 'prefer keeping agent events over media flood');
  assert(log.entries.find((e) => e.event === 'translation.raw').text.length < 4050);
  console.info = () => { throw new Error('broken console'); };
  assert.doesNotThrow(() => debugLog('still-safe'));
} finally { console.info = original; }
console.log('PASS debug logs: console/export, IDs, redaction, retention limits, failure isolation');

const quietInfo = console.info;
console.info = () => {};
try {
  const sk = 'sk-' + 'AbcdEFGH1234';
  const hf = 'hf_' + 'AbcdEFGH12';
  const plk = 'plk_' + 'Abcd_123';
  debugLog('err-code', {
    error: Object.assign(new Error('secret5'), { code: 'ASR_REPETITION' }),
    numbered: Object.assign(new Error('secret5'), { code: 12 }),
    empty: Object.assign(new Error('secret5'), { code: '' }),
    text: `keep sk-short and ${sk} plus ${hf} plus ${plk}`,
  });
  const redacted = exportDebugLog();
  const errEntry = JSON.parse(redacted).entries.find((e) => e.event === 'err-code');
  assert.equal(errEntry.error.name, 'Error');
  assert.equal(errEntry.error.code, 'ASR_REPETITION');
  assert.equal(errEntry.error.message, undefined);
  assert.equal(errEntry.numbered.code, '12');
  assert.equal(errEntry.empty.code, undefined);
  assert(!redacted.includes('secret5'), 'Error.message secret5 stays redacted');
  debugLog('tts.failed', { level: 'error', message: 'TTS down api_key=synthetic-secret-value' });
  const ttsSaved = exportDebugLog();
  assert(!ttsSaved.includes('synthetic-secret-value'), 'api_key inside a TTS error string is redacted');
  assert(ttsSaved.includes('api_key=[redacted]'));
  assert(!redacted.includes(sk) && !redacted.includes(hf) && !redacted.includes(plk), 'inline secret tokens are redacted');
  assert(redacted.includes('sk-short'), 'short tokens stay readable');
  assert(redacted.includes('[redacted]'));

  let inlinePasses = 0;
  const replace = String.prototype.replace;
  String.prototype.replace = function (pattern, ...args) {
    if (pattern?.source?.startsWith('sk-') && this.includes('single-pass')) inlinePasses++;
    return replace.call(this, pattern, ...args);
  };
  try {
    debugLog('single-pass', {
      text: `single-pass https://www.youtube.com/watch?v=video-id&private=hidden#hidden ${sk} api_key=private-value`,
    });
  } finally {
    String.prototype.replace = replace;
  }
  const singlePass = JSON.parse(exportDebugLog()).entries.find((e) => e.event === 'single-pass');
  assert.equal(inlinePasses, 1, 'applies inline redaction once per string');
  assert.equal(singlePass.text, 'single-pass https://www.youtube.com/watch?v=video-id [redacted] api_key=[redacted]');

  debugLog('keep.error', { level: 'error', text: 'priority-error-marker' });
  debugLog('keep.warn', { level: 'warn', text: 'priority-warn-marker' });
  debugLog('translation.raw', { level: 'info', errorCode: 'INTERPRET_TIMEOUT', text: 'priority-code-marker' });
  for (let i = 0; i < DEBUG_LIMIT + 5; i++) debugLog('audio.chunk', { i, text: 'media-flood' });
  const kept = JSON.parse(exportDebugLog());
  assert.equal(kept.entries.length, DEBUG_LIMIT);
  assert.ok(kept.entries.some((e) => e.text === 'priority-error-marker'), 'error level survives media flood');
  assert.ok(kept.entries.some((e) => e.text === 'priority-warn-marker'), 'warn level survives media flood');
  assert.ok(kept.entries.some((e) => e.errorCode === 'INTERPRET_TIMEOUT'), 'errorCode survives media flood');

  setDebugLogContext({ surfaceMode: 'sw', windowId: 42, ignored: 'nope' });
  setDebugLogContext({ release: undefined, source: 'pagelens' });
  debugLog('ctx', { text: 'ctx-marker' });
  debugLog('ctx-override', { surfaceMode: 'panel', windowId: null, text: 'ctx-override' });
  const ctxLog = JSON.parse(exportDebugLog());
  const ctx = ctxLog.entries.find((e) => e.event === 'ctx');
  const over = ctxLog.entries.find((e) => e.event === 'ctx-override');
  assert.equal(ctx.surfaceMode, 'sw');
  assert.equal(ctx.windowId, 42);
  assert.equal(ctx.source, 'pagelens');
  assert.equal(ctx.release, undefined);
  assert.equal(ctx.ignored, undefined);
  assert.equal(over.surfaceMode, 'panel');
  assert.equal(over.windowId, null);

  for (let i = 0; i < DEBUG_LIMIT + 3; i++) debugLog('priority.only', { level: 'error', errorCode: 'WINDOW_SCOPE', i });
  const priorityEntries = JSON.parse(exportDebugLog()).entries;
  assert.equal(priorityEntries.length, DEBUG_LIMIT);
  assert.equal(priorityEntries[0].i, 3, 'priority-only ring evicts oldest');
  assert.equal(priorityEntries.at(-1).i, DEBUG_LIMIT + 2);

  const batches = [];
  let mode = 'ok';
  setDebugLogSink((batch) => {
    if (mode === 'throw') throw new Error('sink down');
    if (mode === 'reject') return Promise.reject(new Error('sink down'));
    if (mode === 'bad') return { ok: false };
    batches.push(batch.map((e) => e.event));
    return { ok: true };
  }, { flushMs: 30, batchSize: 3, backoffMs: 40 });
  debugLog('sink.a', { level: 'info' });
  debugLog('sink.b', { level: 'info' });
  assert.equal(batches.length, 0, 'below batch size waits for the timer');
  debugLog('sink.c', { level: 'info' });
  assert.deepEqual(batches.at(-1), ['sink.a', 'sink.b', 'sink.c']);
  debugLog('sink.err', { level: 'error' });
  assert.deepEqual(batches.at(-1), ['sink.err'], 'error level flushes immediately');
  debugLog('sink.partial', { level: 'info' });
  assert.equal(batches.flat().includes('sink.partial'), false);
  flushDebugLog();
  assert.deepEqual(batches.at(-1), ['sink.partial']);
  mode = 'throw';
  assert.doesNotThrow(() => debugLog('sink.throw', { level: 'error' }));
  mode = 'ok';
  debugLog('sink.backoff', { level: 'error' });
  assert.equal(batches.flat().includes('sink.backoff'), false, 'sink failure backs off without throwing');
  await new Promise((resolve) => setTimeout(resolve, 60));
  debugLog('sink.after', { level: 'error' });
  assert.ok(batches.flat().includes('sink.after'), 'flush resumes after backoff');

  setDebugLogSink((batch) => {
    if (mode === 'reject') return Promise.reject(new Error('sink down'));
    batches.push(batch.map((e) => e.event));
    return { ok: true };
  }, { flushMs: 1000, batchSize: 20, backoffMs: 50 });
  mode = 'reject';
  debugLog('sink.reject', { level: 'error' });
  await new Promise((resolve) => setTimeout(resolve, 0));
  mode = 'ok';
  debugLog('sink.reject-backoff', { level: 'error' });
  assert.equal(batches.flat().includes('sink.reject-backoff'), false, 'rejected sink backs off');

  const capped = [];
  let calls = 0;
  setDebugLogSink((batch) => {
    calls += 1;
    if (calls === 1) return { ok: false };
    capped.push(...batch);
    return { ok: true };
  }, { flushMs: 10000, batchSize: 40, backoffMs: 20 });
  for (let i = 0; i < 250; i++) debugLog('cap', { level: 'info', i });
  await new Promise((resolve) => setTimeout(resolve, 40));
  debugLog('cap.after', { level: 'error' });
  const cappedEvents = capped.filter((entry) => entry.event === 'cap');
  assert.ok(cappedEvents.length > 0 && cappedEvents.length <= 200, 'failed sink keeps at most 200 buffered events');
  assert.ok(capped.some((entry) => entry.event === 'cap.after'));

  const auto = [];
  let autoCalls = 0;
  setDebugLogSink((batch) => {
    autoCalls += 1;
    if (autoCalls === 1) return { ok: false };
    auto.push(...batch.map((entry) => entry.event));
    return { ok: true };
  }, { flushMs: 10000, batchSize: 40, backoffMs: 30 });
  debugLog('auto.fail', { level: 'error' });
  await new Promise((resolve) => setTimeout(resolve, 80));
  assert.ok(auto.includes('auto.fail'), 'backoff expiry flushes the queued batch without another event');

  let timed = 0;
  setDebugLogSink((batch) => {
    timed += batch.length;
    return { ok: true };
  }, { flushMs: 30, batchSize: 50, backoffMs: 60000 });
  debugLog('timer.held', { level: 'info' });
  assert.equal(timed, 0, 'info events wait for the flush timer');
  setDebugLogSink(null);
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.equal(timed, 0, 'clearing the sink drops the pending flush timer');
  setDebugLogSink((batch) => {
    timed += batch.length;
    return { ok: true };
  }, { flushMs: 30, batchSize: 50 });
  debugLog('timer.live', { level: 'info' });
  await new Promise((resolve) => setTimeout(resolve, 60));
  assert.equal(timed, 1, 'flush timer delivers the pending batch and does not keep the process stuck');
  setDebugLogSink(null);

  const sent = [];
  let requested = false;
  const cleanup = installNativeDebugLogSink({
    source: 'pagelens',
    hostName: 'com.pagelens.host',
    chromeApi: {
      runtime: {
        sendNativeMessage: async (host, payload) => {
          sent.push({ host, payload });
          return { ok: true };
        },
      },
      permissions: {
        contains: async (query) => query?.permissions?.includes('nativeMessaging'),
        request: async () => { requested = true; return true; },
      },
    },
  });
  debugLog('native.err', { level: 'error', apiKey: 'secret9', text: 'native-marker' });
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(requested, false, 'native sink never calls permissions.request');
  assert.equal(sent.length, 1);
  assert.equal(sent[0].host, 'com.pagelens.host');
  assert.equal(sent[0].payload.op, 'events.append');
  assert.equal(sent[0].payload.source, 'pagelens');
  assert.ok(sent[0].payload.entries.some((e) => e.event === 'native.err' && e.surfaceMode === 'sw'));
  assert(!JSON.stringify(sent).includes('secret9'));
  cleanup();

  const denied = [];
  const denyCleanup = installNativeDebugLogSink({
    source: 'pagelens',
    chromeApi: {
      runtime: { sendNativeMessage: async () => { denied.push('sent'); return { ok: true }; } },
      permissions: {
        contains: async () => false,
        request: async () => { requested = true; return true; },
      },
    },
  });
  assert.doesNotThrow(() => debugLog('native.denied', { level: 'error' }));
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(denied.length, 0, 'ungranted nativeMessaging does not send');
  assert.equal(requested, false, 'native sink never calls permissions.request');
  denyCleanup();
  const inactive = installNativeDebugLogSink({ chromeApi: {} });
  assert.equal(typeof inactive, 'function');
  assert.doesNotThrow(() => debugLog('native.skipped', { level: 'error' }));
  inactive();

  // Offscreen proxy: sendNativeMessage attached AFTER installNativeDebugLogSink still delivers.
  const lazySent = [];
  const lazyRuntime = {};
  const lazyCleanup = installNativeDebugLogSink({
    source: 'pagelens-offscreen',
    chromeApi: { runtime: lazyRuntime },
  });
  lazyRuntime.sendNativeMessage = async (host, payload) => {
    lazySent.push({ host, payload });
    return { ok: true };
  };
  debugLog('offscreen.late_proxy', {
    level: 'error',
    message: 'Authorization: Basic dXNlcjpwYXNz Cookie: sid=cookie-secret-9',
  });
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(lazySent.length, 1, 'late-bound offscreen native proxy delivers events');
  assert(!JSON.stringify(lazySent).includes('dXNlcjpwYXNz'), 'Authorization Basic value redacted');
  assert(!JSON.stringify(lazySent).includes('cookie-secret-9'), 'Cookie header value redacted');
  lazyCleanup();
} finally {
  console.info = quietInfo;
  setDebugLogSink(null);
}
console.log('PASS debug logs: error codes, priority retention, context, batch sink');

const nativeBatches = [];
const nativeChrome = { runtime: { sendNativeMessage: async (_host, payload) => {
  nativeBatches.push(payload.entries);
  return { ok: true };
} } };
const nativeLog = await import('../lib/debug-log.js?native-sink-tests');
const originalChrome = globalThis.chrome;
console.info = () => {};
mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 0 });
try {
  const cleanup = nativeLog.installNativeDebugLogSink({ chromeApi: nativeChrome, batchSize: 3 });
  for (let i = 0; i < 10; i++) nativeLog.debugLog('tts.cooldown', { level: 'error', i });
  assert.deepEqual(nativeBatches.map((batch) => batch.length), [1], 'ten rapid errors start just one native flush');
  mock.timers.tick(4999);
  nativeLog.debugLog('tts.cooldown', { level: 'error', i: 10 });
  assert.equal(nativeBatches.length, 1, 'a full batch cannot bypass the error cooldown');
  mock.timers.tick(1);
  nativeLog.debugLog('tts.cooldown', { level: 'error', i: 11 });
  assert.deepEqual(nativeBatches.map((batch) => batch.length), [1, 11], 'errors flush immediately when the cooldown expires');
  cleanup();

  nativeBatches.length = 0;
  const defaultCleanup = nativeLog.installNativeDebugLogSink({ chromeApi: nativeChrome });
  nativeLog.debugLog('interpret.metric', { text: 'silent-native-metric' });
  nativeLog.debugLog('interpret.metric', { level: 'info', text: 'info-native-metric' });
  nativeLog.debugLog('interpret.metric', { level: 'warn' });
  mock.timers.tick(14999);
  assert.equal(nativeBatches.length, 0, 'default native timer waits 15 seconds');
  mock.timers.tick(1);
  assert.deepEqual(nativeBatches.flat().map((entry) => entry.level), ['warn']);
  nativeLog.debugLog('interpret.metric', { level: 'error' });
  assert.equal(nativeBatches.length, 1, 'a timer flush also starts the error cooldown');
  mock.timers.tick(15000);
  assert.deepEqual(nativeBatches.flat().map((entry) => entry.level), ['warn', 'error']);
  const exported = JSON.parse(await nativeLog.exportDebugLogFresh());
  assert.ok(exported.entries.some((entry) => entry.text === 'silent-native-metric'));
  assert.ok(exported.entries.some((entry) => entry.text === 'info-native-metric'));
  defaultCleanup();

  nativeBatches.length = 0;
  const metricCleanup = nativeLog.installNativeDebugLogSink({
    chromeApi: nativeChrome, flushMs: 15, errorFlushCooldownMs: 20, includeMetrics: true,
  });
  nativeLog.debugLog('interpret.metric', { level: 'info' });
  mock.timers.tick(14);
  assert.equal(nativeBatches.length, 0);
  mock.timers.tick(1);
  assert.equal(nativeBatches[0][0].event, 'interpret.metric', 'opt-in metrics use the configured timer');
  mock.timers.tick(20);
  nativeLog.debugLog('tts.cooldown', { level: 'error' });
  assert.equal(nativeBatches.length, 2, 'native installer honors the configured error cooldown');
  metricCleanup();

  let resolvePrevious;
  nativeLog.installNativeDebugLogSink({ chromeApi: { runtime: {
    sendNativeMessage: () => new Promise((resolve) => { resolvePrevious = resolve; }),
  } } });
  nativeLog.debugLog('native.previous', { level: 'error' });
  nativeBatches.length = 0;
  const nextCleanup = nativeLog.installNativeDebugLogSink({ chromeApi: nativeChrome });
  resolvePrevious({ ok: false });
  await new Promise(setImmediate);
  nativeLog.debugLog('native.replacement', { level: 'error' });
  assert.deepEqual(nativeBatches.flat().map((entry) => entry.event), ['native.replacement']);
  nextCleanup();

  // The exact global Chrome object routes the debug sink through the shared port.
  closeNativeTransport('debug-log test reset');
  nativeBatches.length = 0;
  let containsCalls = 0;
  let permissionRequests = 0;
  let connectionCount = 0;
  const sharedFrames = [];
  const nativePort = ({ autoReply = true } = {}) => {
    const messageListeners = new Set();
    const disconnectListeners = new Set();
    return {
      onMessage: {
        addListener: listener => messageListeners.add(listener),
        removeListener: listener => messageListeners.delete(listener),
      },
      onDisconnect: {
        addListener: listener => disconnectListeners.add(listener),
        removeListener: listener => disconnectListeners.delete(listener),
      },
      postMessage(frame) {
        sharedFrames.push(frame.payload);
        if (!autoReply) return;
        for (const listener of messageListeners) {
          listener({ type: 'rpc.result', callId: frame.callId, ok: true, result: { ok: true } });
        }
      },
      disconnect() {
        for (const listener of disconnectListeners) listener();
      },
      remoteDisconnect() {
        for (const listener of disconnectListeners) listener();
      },
    };
  };
  globalThis.chrome = {
    runtime: { connectNative: () => { connectionCount++; return nativePort(); } },
    permissions: {
      contains: async query => { containsCalls++; return query.permissions.includes('nativeMessaging'); },
      request: async () => { permissionRequests++; return true; },
    },
  };
  const sharedCleanup = nativeLog.installNativeDebugLogSink({ batchSize: 1, backoffMs: 60000, errorFlushCooldownMs: 0 });
  nativeLog.debugLog('native.shared.one', { level: 'error' });
  await new Promise(setImmediate);
  nativeLog.debugLog('native.shared.two', { level: 'error' });
  await new Promise(setImmediate);
  assert.equal(connectionCount, 1, 'repeated debug flushes reuse the shared native connection');
  assert.ok(containsCalls >= 2, 'shared native sends check nativeMessaging permission without prompting');
  assert.equal(permissionRequests, 0, 'native debug sink never requests permission');
  assert.deepEqual(sharedFrames.map(message => message.op), ['events.append', 'events.append']);
  assert.equal(getNativeTransportStats().connectCount, 1);

  // A remote disconnect fails the sink send and holds queued entries for its full backoff.
  const activePort = nativePort({ autoReply: false });
  globalThis.chrome.runtime.connectNative = () => { connectionCount++; return activePort; };
  closeNativeTransport('replace test connection');
  nativeLog.debugLog('native.disconnect.pending', { level: 'error' });
  await new Promise(setImmediate);
  activePort.remoteDisconnect();
  await new Promise(resolve => setImmediate(() => setImmediate(resolve)));
  const connectsBeforeBackoff = connectionCount;
  nativeLog.debugLog('native.disconnect.queued', { level: 'error' });
  mock.timers.tick(59999);
  await new Promise(setImmediate);
  assert.equal(connectionCount, connectsBeforeBackoff, 'disconnect failure keeps the debug sink in 60 second backoff');
  mock.timers.tick(1);
  await new Promise(setImmediate);
  assert.equal(connectionCount, connectsBeforeBackoff + 1, 'debug sink retries when the 60 second backoff expires');
  closeNativeTransport('debug-log test cleanup');
  assert.equal(getNativeTransportStats().connected, false, 'closeNativeTransport clears the shared connection');
  assert.equal(getNativeTransportStats().inFlight, 0, 'closeNativeTransport settles pending shared requests');
  sharedCleanup();

  const persisted = [];
  globalThis.chrome = { storage: { session: {
    get: async () => ({}),
    set: async (value) => { persisted.push(value['pl.debug.log'].entries); },
  } } };
  nativeLog.debugLog('persist.timer');
  mock.timers.tick(3999);
  assert.equal(persisted.length, 0);
  mock.timers.tick(1);
  assert.equal(persisted.length, 1, 'session persistence waits four seconds');
  nativeLog.debugLog('persist.fresh');
  await nativeLog.exportDebugLogFresh();
  assert.equal(persisted.length, 2, 'fresh export persists pending entries immediately');
  assert.equal(persisted.at(-1).at(-1).event, 'persist.fresh');
  mock.timers.tick(4000);
  assert.equal(persisted.length, 2, 'fresh export clears the pending persistence timer');
} finally {
  closeNativeTransport('debug-log test teardown');
  mock.timers.reset();
  if (originalChrome === undefined) delete globalThis.chrome;
  else globalThis.chrome = originalChrome;
  console.info = quietInfo;
  nativeLog.setDebugLogSink(null);
}
console.log('PASS debug logs: native cooldown, timer overrides, metric filtering and session persistence');
