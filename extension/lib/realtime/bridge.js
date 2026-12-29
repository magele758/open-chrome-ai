import {
  createOpenAiRealtimeAdapter,
  resolveOpenAiRealtimeUrl,
} from "./openai-realtime.js";
import {
  createGeminiLiveAdapter,
  resamplePcm16,
  resolveGeminiLiveUrl,
} from "./gemini-live.js";

export { resolveOpenAiRealtimeUrl, resolveGeminiLiveUrl, resamplePcm16 };

const DEFAULT_MAX_QUEUE = 32;
const GEMINI_PROVIDERS = new Set(["gemini_live", "gemini-live"]);
const OPENAI_PROVIDERS = new Set(["openai_realtime", "openai-realtime", "realtime"]);

function norm(value) {
  return String(value || "").trim().toLowerCase();
}

function knownProvider(value) {
  const token = norm(value);
  if (GEMINI_PROVIDERS.has(token)) return "gemini_live";
  if (OPENAI_PROVIDERS.has(token)) return "openai_realtime";
  return null;
}

function geminiLiveModel(model) {
  return model.includes("gemini") && model.includes("live");
}

/**
 * @param {{ provider?: string, dialect?: string, baseUrl?: string, model?: string }} [input]
 * @returns {'openai_realtime' | 'gemini_live' | null}
 */
export function resolveRealtimeProvider({ provider, dialect, baseUrl, model } = {}) {
  const named = knownProvider(provider) || knownProvider(dialect);
  if (named) return named;

  const url = norm(baseUrl);
  const modelName = norm(model);

  if (url.includes("bidigeneratecontent")) return "gemini_live";
  if (geminiLiveModel(modelName)) return "gemini_live";
  if ((url.startsWith("ws://") || url.startsWith("wss://")) && url.includes("/realtime")) {
    return "openai_realtime";
  }
  if (modelName.includes("realtime") && !modelName.includes("gemini")) return "openai_realtime";
  return null;
}

function copyPcm16(pcm16) {
  if (pcm16 == null) return new Int16Array(0);
  if (pcm16 instanceof Int16Array) return new Int16Array(pcm16);
  if (pcm16 instanceof ArrayBuffer) return new Int16Array(pcm16.slice(0));
  if (ArrayBuffer.isView(pcm16)) {
    const bytes = pcm16.buffer.slice(pcm16.byteOffset, pcm16.byteOffset + pcm16.byteLength);
    if (pcm16 instanceof Int16Array || pcm16.BYTES_PER_ELEMENT === 2) {
      return new Int16Array(bytes);
    }
    return Int16Array.from(pcm16);
  }
  if (typeof pcm16.length === "number") return Int16Array.from(pcm16);
  return new Int16Array(0);
}

function queueLimit(maxQueue) {
  const n = Number(maxQueue);
  if (Number.isFinite(n) && n > 0) return Math.floor(n);
  return DEFAULT_MAX_QUEUE;
}

function adapterResumeHandle(adapter, fallback) {
  if (typeof adapter?.getResumeHandle === "function") {
    const handle = adapter.getResumeHandle();
    if (handle) return handle;
  }
  const state = typeof adapter?.getState === "function" ? adapter.getState() : null;
  if (state?.resumeHandle) return state.resumeHandle;
  return fallback || null;
}

function adapterClosed(adapter) {
  if (!adapter) return true;
  if (typeof adapter.getState === "function") {
    const state = adapter.getState();
    if (state?.closed) return true;
  }
  return false;
}

function adapterReady(adapter) {
  if (!adapter) return false;
  if (typeof adapter.getState === "function") {
    const state = adapter.getState();
    if (typeof state?.ready === "boolean") return Boolean(state.ready) && !state.closed;
  }
  if (typeof adapter.isOpen === "function") return Boolean(adapter.isOpen());
  return false;
}

/**
 * Voice-frontend-only Realtime bridge. Listen / speak / transcribe / barge-in.
 * Chrome tool schemas are never forwarded to adapters or the wire.
 *
 * @param {object} [config]
 */
export function createRealtimeVoiceBridge(config = {}) {
  const {
    provider: providerHint,
    dialect,
    baseUrl,
    model,
    apiKey,
    url,
    transcriptionModel,
    resumeHandle: initialResumeHandle,
    WebSocketImpl,
    onEvent: configOnEvent,
    maxQueue,
  } = config;

  const resolved =
    knownProvider(providerHint) ||
    resolveRealtimeProvider({
      provider: providerHint,
      dialect,
      baseUrl: baseUrl || url,
      model,
    });
  if (!resolved) {
    throw new Error("unsupported realtime provider");
  }

  const limit = queueLimit(maxQueue);
  const listeners = new Set();
  const queue = [];

  let busy = false;
  let ready = false;
  let closed = false;
  let connectPromise = null;
  let resumeHandle = initialResumeHandle || null;

  function emit(event) {
    if (closed) return;
    if (event?.type === "session_resumption" && event.handle) {
      resumeHandle = event.handle;
    }
    if (typeof configOnEvent === "function") {
      try {
        configOnEvent(event);
      } catch {
        /* ignore listener errors */
      }
    }
    for (const fn of listeners) {
      try {
        fn(event);
      } catch {
        /* ignore listener errors */
      }
    }
  }

  const adapterConfig = {
    apiKey,
    model,
    WebSocketImpl,
    onEvent: emit,
  };

  const adapter =
    resolved === "gemini_live"
      ? createGeminiLiveAdapter({
          ...adapterConfig,
          url: url || resolveGeminiLiveUrl({ baseUrl, apiKey }),
          resumeHandle: initialResumeHandle,
        })
      : createOpenAiRealtimeAdapter({
          ...adapterConfig,
          url: url || resolveOpenAiRealtimeUrl({ baseUrl, model }),
          transcriptionModel,
        });

  function syncFromAdapter() {
    const handle = adapterResumeHandle(adapter, resumeHandle);
    if (handle) resumeHandle = handle;
    if (closed || !busy) return;
    const lostReady = ready && !adapterReady(adapter);
    if (adapterClosed(adapter) || lostReady) {
      ready = false;
      busy = false;
      queue.length = 0;
    }
  }

  function flushQueue() {
    if (closed || !ready) return;
    while (queue.length) {
      const item = queue.shift();
      try {
        adapter.pushAudio(item.pcm16, item.sampleRate);
      } catch (err) {
        emit({ type: "error", message: String(err?.message || err) });
      }
    }
  }

  function enqueue(pcm16, sampleRate) {
    if (queue.length >= limit) queue.shift();
    queue.push({ pcm16: copyPcm16(pcm16), sampleRate });
  }

  async function connect() {
    if (closed) throw new Error("realtime bridge closed");
    if (ready && adapterReady(adapter)) return;
    if (connectPromise) return connectPromise;

    busy = true;
    connectPromise = Promise.resolve()
      .then(() => adapter.connect())
      .then(() => {
        if (closed) throw new Error("realtime bridge closed");
        ready = true;
        busy = true;
        const handle = adapterResumeHandle(adapter, resumeHandle);
        if (handle) resumeHandle = handle;
        flushQueue();
      })
      .catch((err) => {
        connectPromise = null;
        ready = false;
        if (!closed) busy = false;
        throw err;
      });

    return connectPromise;
  }

  function pushAudio(pcm16, sampleRate = 24000) {
    if (closed) return;
    syncFromAdapter();
    if (closed) return;
    if (ready && adapterReady(adapter)) {
      try {
        adapter.pushAudio(pcm16, sampleRate);
      } catch (err) {
        emit({ type: "error", message: String(err?.message || err) });
      }
      return;
    }
    enqueue(pcm16, sampleRate);
  }

  function cancel() {
    if (closed) return;
    try {
      adapter.cancel();
    } catch (err) {
      emit({ type: "error", message: String(err?.message || err) });
    }
  }

  function close() {
    if (closed) {
      busy = false;
      ready = false;
      queue.length = 0;
      return;
    }
    closed = true;
    ready = false;
    busy = false;
    connectPromise = null;
    queue.length = 0;
    listeners.clear();
    try {
      adapter.close();
    } catch {
      /* ignore teardown errors */
    }
  }

  function isBusy() {
    if (closed) return false;
    syncFromAdapter();
    return Boolean(busy);
  }

  function getState() {
    syncFromAdapter();
    const state = {
      provider: resolved,
      busy: isBusy(),
      ready: Boolean(ready && !closed && adapterReady(adapter)),
      closed: Boolean(closed || adapterClosed(adapter)),
    };
    const handle = adapterResumeHandle(adapter, resumeHandle);
    if (handle) state.resumeHandle = handle;
    return state;
  }

  function onEvent(fn) {
    if (typeof fn !== "function") return () => {};
    listeners.add(fn);
    return () => {
      listeners.delete(fn);
    };
  }

  return { connect, pushAudio, cancel, close, isBusy, getState, onEvent };
}
