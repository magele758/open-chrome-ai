/**
 * Gemini Live (BidiGenerateContent) WebSocket adapter.
 * PCM16 mono in, JSON events out. No tools / function-calling on this path.
 */

const DEFAULT_GEMINI_LIVE_URL =
  "wss://generativelanguage.googleapis.com/ws/google.ai.generativelanguage.v1beta.GenerativeService.BidiGenerateContent";
const GEMINI_HOST = "generativelanguage.googleapis.com";
const TARGET_RATE = 16000;
const WS_OPEN = 1;

function toInt16Array(input) {
  if (input == null) return new Int16Array(0);
  if (input instanceof Int16Array) return input;
  if (typeof input.length !== "number" || typeof input === "string") return new Int16Array(0);
  try {
    return Int16Array.from(input);
  } catch {
    return new Int16Array(0);
  }
}

function clampInt16(value) {
  if (value > 32767) return 32767;
  if (value < -32768) return -32768;
  return value;
}

/**
 * Linear PCM16 mono resampler.
 * @param {Int16Array|ArrayLike<number>} int16Samples
 * @param {number} fromRate
 * @param {number} toRate
 * @returns {Int16Array}
 */
export function resamplePcm16(int16Samples, fromRate, toRate) {
  const src = toInt16Array(int16Samples);
  const nSrc = src.length;
  if (!nSrc) return new Int16Array(0);

  const from = Number(fromRate);
  const to = Number(toRate);
  if (!Number.isFinite(from) || !Number.isFinite(to) || from <= 0 || to <= 0 || from === to) {
    return new Int16Array(src);
  }

  const nDst = Math.max(1, Math.round(nSrc * to / from));
  const out = new Int16Array(nDst);
  if (nSrc === 1) {
    out[0] = src[0];
    return out;
  }

  const step = from / to;
  for (let i = 0; i < nDst; i += 1) {
    const srcPos = i * step;
    let i0 = Math.floor(srcPos);
    if (i0 >= nSrc - 1) {
      out[i] = src[nSrc - 1];
      continue;
    }
    if (i0 < 0) i0 = 0;
    const i1 = i0 + 1;
    const frac = srcPos - i0;
    const sample = src[i0] + (src[i1] - src[i0]) * frac;
    out[i] = clampInt16(Math.round(sample));
  }
  return out;
}

function isOpenAiRealtimeUrl(raw) {
  try {
    const parsed = new URL(raw);
    return /\/v1\/realtime(?:\/|$)/i.test(parsed.pathname);
  } catch {
    return /\/v1\/realtime(?:\/|\?|$)/i.test(String(raw || ""));
  }
}

function hasKeyQuery(raw) {
  try {
    return new URL(raw).searchParams.has("key");
  } catch {
    return /[?&]key=/.test(String(raw || ""));
  }
}

function appendApiKey(raw, apiKey) {
  const key = String(apiKey || "").trim();
  if (!key || hasKeyQuery(raw)) return raw;
  try {
    const parsed = new URL(raw);
    parsed.searchParams.set("key", key);
    return parsed.toString();
  } catch {
    const join = String(raw).includes("?") ? "&" : "?";
    return `${raw}${join}key=${encodeURIComponent(key)}`;
  }
}

/**
 * Resolve the Gemini Live WebSocket URL and optionally attach `key`.
 * @param {{ baseUrl?: string, apiKey?: string }} [opts]
 * @returns {string}
 */
export function resolveGeminiLiveUrl({ baseUrl, apiKey } = {}) {
  let resolved = DEFAULT_GEMINI_LIVE_URL;
  const raw = String(baseUrl || "").trim();

  if (raw) {
    if (/^wss?:\/\//i.test(raw)) {
      if (!isOpenAiRealtimeUrl(raw)) resolved = raw;
    } else if (/^https?:\/\//i.test(raw)) {
      try {
        const parsed = new URL(raw);
        if (parsed.hostname === GEMINI_HOST) {
          if (parsed.pathname.includes("BidiGenerateContent")) {
            parsed.protocol = parsed.protocol === "http:" ? "ws:" : "wss:";
            resolved = parsed.toString();
          } else {
            const dest = new URL(DEFAULT_GEMINI_LIVE_URL);
            dest.search = parsed.search;
            resolved = dest.toString();
          }
        }
      } catch {
        resolved = DEFAULT_GEMINI_LIVE_URL;
      }
    }
  }

  return appendApiKey(resolved, apiKey);
}

function encodeBase64(bytes) {
  if (typeof Buffer !== "undefined") {
    return Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString("base64");
  }
  let binary = "";
  const step = 0x8000;
  for (let i = 0; i < bytes.length; i += step) {
    binary += String.fromCharCode(...bytes.subarray(i, i + step));
  }
  return btoa(binary);
}

function pcm16ToLeBytes(samples) {
  const out = new Uint8Array(samples.length * 2);
  const view = new DataView(out.buffer);
  for (let i = 0; i < samples.length; i += 1) {
    view.setInt16(i * 2, samples[i], true);
  }
  return out;
}

function attachWs(ws, type, handler) {
  const prop = `on${type}`;
  try { ws[prop] = handler; } catch { /* some mocks only expose addEventListener */ }
  if (ws[prop] !== handler && typeof ws.addEventListener === "function") {
    ws.addEventListener(type, handler);
  }
}

function eventData(ev) {
  if (ev && typeof ev === "object" && "data" in ev) return ev.data;
  return ev;
}

async function decodeWsPayload(data) {
  if (data == null) return null;
  if (typeof data === "string") return data;
  if (typeof Blob !== "undefined" && data instanceof Blob) return data.text();
  if (data instanceof ArrayBuffer) return new TextDecoder().decode(data);
  if (ArrayBuffer.isView(data)) {
    return new TextDecoder().decode(data);
  }
  if (typeof data === "object") return data;
  return String(data);
}

function parseMessage(payload) {
  if (payload && typeof payload === "object") return payload;
  if (typeof payload !== "string" || !payload) return null;
  try {
    return JSON.parse(payload);
  } catch {
    return null;
  }
}

function pick(obj, camel, snake) {
  if (!obj || typeof obj !== "object") return undefined;
  if (obj[camel] !== undefined) return obj[camel];
  return obj[snake];
}

function modelPath(model) {
  const name = String(model || "gemini-2.0-flash-live-001");
  return name.startsWith("models/") ? name : `models/${name}`;
}

/**
 * @param {{
 *   url?: string,
 *   apiKey?: string,
 *   model?: string,
 *   resumeHandle?: string|null,
 *   WebSocketImpl?: typeof WebSocket,
 *   onEvent?: (event: object) => void,
 * }} [opts]
 */
export function createGeminiLiveAdapter({
  url,
  apiKey,
  model = "gemini-2.0-flash-live-001",
  resumeHandle = null,
  WebSocketImpl = globalThis.WebSocket,
  onEvent,
} = {}) {
  const resolvedUrl = resolveGeminiLiveUrl({ baseUrl: url, apiKey });
  let socket = null;
  let ready = false;
  let closed = false;
  let socketOpen = false;
  let handle = resumeHandle ? String(resumeHandle) : null;
  let transcriptBuf = "";
  let connectPromise = null;
  let connectWaiter = null;

  function emit(event) {
    if (typeof onEvent === "function") {
      try { onEvent(event); } catch { /* ignore listener errors */ }
    }
  }

  function isSocketOpen() {
    if (!socket) return false;
    if (socketOpen) return true;
    return socket.readyState === WS_OPEN || socket.readyState === socket.OPEN;
  }

  function settleConnect(ok, err) {
    const waiter = connectWaiter;
    connectWaiter = null;
    connectPromise = null;
    if (!waiter) return;
    if (ok) waiter.resolve();
    else waiter.reject(err instanceof Error ? err : new Error(String(err || "Gemini Live connect failed")));
  }

  function markReady() {
    if (ready) return;
    ready = true;
    closed = false;
    settleConnect(true);
    emit({ type: "ready" });
  }

  function flushTranscriptFinal() {
    const text = transcriptBuf.trim();
    transcriptBuf = "";
    if (text) emit({ type: "user_transcript_final", text });
  }

  function handleInputTranscription(tr) {
    if (!tr || typeof tr !== "object") return;
    if (typeof tr.text === "string" && tr.text) transcriptBuf += tr.text;
    const finished = tr.finished === true;
    const text = transcriptBuf.trim();
    if (finished) {
      emit({ type: "user_transcript_final", text });
      transcriptBuf = "";
      return;
    }
    if (text) emit({ type: "user_transcript_partial", text });
  }

  function handleServerContent(sc) {
    if (!sc || typeof sc !== "object") return;

    if (sc.interrupted === true) {
      emit({ type: "interrupted", reason: "barge_in" });
    }

    const transcription = pick(sc, "inputTranscription", "input_transcription");
    if (transcription) handleInputTranscription(transcription);

    const modelTurn = pick(sc, "modelTurn", "model_turn");
    const parts = Array.isArray(modelTurn?.parts) ? modelTurn.parts : [];
    for (const part of parts) {
      if (part && typeof part.text === "string") {
        emit({ type: "model_text_delta", delta: part.text });
      }
    }

    const turnComplete = pick(sc, "turnComplete", "turn_complete");
    if (turnComplete === true) {
      if (transcriptBuf.trim()) flushTranscriptFinal();
      emit({ type: "turn_complete" });
    }
  }

  function handleMessage(msg) {
    if (!msg || typeof msg !== "object") return;

    if ("setupComplete" in msg || "setup_complete" in msg) {
      markReady();
    }

    const resumption = pick(msg, "sessionResumptionUpdate", "session_resumption_update");
    if (resumption && typeof resumption === "object") {
      const next = resumption.newHandle ?? resumption.new_handle;
      if (next) {
        handle = String(next);
        emit({ type: "session_resumption", handle });
      }
    }

    const goAway = pick(msg, "goAway", "go_away");
    if (goAway && typeof goAway === "object") {
      emit({
        type: "go_away",
        timeLeft: goAway.timeLeft ?? goAway.time_left ?? null,
      });
    } else if (goAway === true) {
      emit({ type: "go_away", timeLeft: null });
    }

    const serverContent = pick(msg, "serverContent", "server_content");
    if (serverContent) handleServerContent(serverContent);
  }

  function onSocketMessage(ev) {
    const data = eventData(ev);
    const isBlob = typeof Blob !== "undefined" && data instanceof Blob;
    if (!isBlob) {
      try {
        let payload = data;
        if (data instanceof ArrayBuffer) payload = new TextDecoder().decode(data);
        else if (ArrayBuffer.isView(data)) payload = new TextDecoder().decode(data);
        const msg = parseMessage(payload);
        if (msg) handleMessage(msg);
      } catch {
        /* ignore malformed frames */
      }
      return;
    }
    decodeWsPayload(data).then((decoded) => {
      const msg = parseMessage(decoded);
      if (msg) handleMessage(msg);
    }).catch(() => {});
  }

  function sendJson(payload) {
    if (!socket || !isSocketOpen()) return false;
    socket.send(JSON.stringify(payload));
    return true;
  }

  function buildSetup() {
    return {
      model: modelPath(model),
      generationConfig: { responseModalities: ["TEXT"] },
      inputAudioTranscription: {},
      contextWindowCompression: { slidingWindow: {} },
      sessionResumption: handle ? { handle } : {},
    };
  }

  function connect() {
    if (ready && isSocketOpen()) return Promise.resolve();
    if (connectPromise) return connectPromise;

    connectPromise = new Promise((resolve, reject) => {
      connectWaiter = { resolve, reject };

      if (typeof WebSocketImpl !== "function") {
        settleConnect(false, new Error("WebSocket is not available"));
        return;
      }

      closed = false;
      ready = false;
      socketOpen = false;
      transcriptBuf = "";

      let ws;
      try {
        ws = new WebSocketImpl(resolvedUrl);
      } catch (err) {
        settleConnect(false, err);
        return;
      }
      socket = ws;

      attachWs(ws, "open", () => {
        socketOpen = true;
        try {
          ws.send(JSON.stringify({ setup: buildSetup() }));
        } catch (err) {
          settleConnect(false, err);
        }
      });

      attachWs(ws, "message", (ev) => {
        onSocketMessage(ev);
      });

      attachWs(ws, "error", () => {
        if (!ready) {
          settleConnect(false, new Error("Gemini Live websocket error"));
        }
      });

      attachWs(ws, "close", () => {
        socketOpen = false;
        ready = false;
        closed = true;
        if (connectWaiter) {
          settleConnect(false, new Error("Gemini Live socket closed before setupComplete"));
        }
      });
    });

    return connectPromise;
  }

  function pushAudio(pcm16, sampleRate = 24000) {
    if (!ready || !isSocketOpen()) return;
    let samples = toInt16Array(pcm16);
    if (!samples.length) return;
    const rate = Number(sampleRate) || 24000;
    if (rate !== TARGET_RATE) {
      samples = resamplePcm16(samples, rate, TARGET_RATE);
    }
    const data = encodeBase64(pcm16ToLeBytes(samples));
    sendJson({
      realtimeInput: {
        audio: {
          mimeType: "audio/pcm;rate=16000",
          data,
        },
      },
    });
  }

  function cancel() {
    // Gemini Live has no explicit cancel; keep this local-only.
  }

  function close() {
    ready = false;
    closed = true;
    socketOpen = false;
    transcriptBuf = "";
    if (connectWaiter) {
      settleConnect(false, new Error("Gemini Live socket closed before setupComplete"));
    }
    const ws = socket;
    socket = null;
    if (ws) {
      try { ws.close(); } catch { /* ignore */ }
    }
  }

  function isOpen() {
    return isSocketOpen();
  }

  function getResumeHandle() {
    return handle;
  }

  function getState() {
    return {
      provider: "gemini_live",
      ready,
      closed,
      url: resolvedUrl,
      resumeHandle: handle,
    };
  }

  return {
    connect,
    pushAudio,
    cancel,
    close,
    isOpen,
    getResumeHandle,
    getState,
  };
}
