const DEFAULT_MODEL = "gpt-4o-realtime-preview";
const DEFAULT_REALTIME_URL = "wss://api.openai.com/v1/realtime";
const WS_OPEN = 1;

function defaultRealtimeUrl(model) {
  return `${DEFAULT_REALTIME_URL}?model=${encodeURIComponent(model || DEFAULT_MODEL)}`;
}

function ensureHttpRealtimePath(pathname) {
  const path = String(pathname || "").replace(/\/+$/, "") || "";
  if (!path || path === "/") return "/v1/realtime";
  if (path.endsWith("/realtime")) return path;
  if (path.endsWith("/v1")) return `${path}/realtime`;
  return `${path}/v1/realtime`;
}

function withModelQuery(urlString, model) {
  const parsed = new URL(urlString);
  if (!parsed.searchParams.has("model")) {
    parsed.searchParams.set("model", model || DEFAULT_MODEL);
  }
  return parsed.toString();
}

export function resolveOpenAiRealtimeUrl({ baseUrl, model } = {}) {
  const resolvedModel = model || DEFAULT_MODEL;
  const raw = String(baseUrl || "").trim();
  if (!raw) return defaultRealtimeUrl(resolvedModel);

  const lower = raw.toLowerCase();
  const httpLike = lower.startsWith("http://") || lower.startsWith("https://");
  const wsLike = lower.startsWith("ws://") || lower.startsWith("wss://");

  let href = raw;
  if (httpLike) href = raw.replace(/^http/i, "ws");
  else if (!wsLike) href = `wss://${raw.replace(/^\/+/, "")}`;

  const parsed = new URL(href);
  if (wsLike) {
    if (!parsed.pathname || parsed.pathname === "/") parsed.pathname = "/v1/realtime";
  } else {
    parsed.pathname = ensureHttpRealtimePath(parsed.pathname);
  }
  return withModelQuery(parsed.toString(), resolvedModel);
}

function bytesToBase64(bytes) {
  if (typeof Buffer !== "undefined") {
    return Buffer.from(bytes).toString("base64");
  }
  let binary = "";
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode.apply(null, bytes.subarray(i, i + chunk));
  }
  return btoa(binary);
}

function int16ToLeBytes(samples) {
  const length = samples.length | 0;
  const bytes = new Uint8Array(length * 2);
  const view = new DataView(bytes.buffer);
  for (let i = 0; i < length; i += 1) {
    view.setInt16(i * 2, samples[i] | 0, true);
  }
  return bytes;
}

function pcm16Bytes(input) {
  if (input == null) return new Uint8Array(0);
  if (input instanceof ArrayBuffer) return new Uint8Array(input);
  if (typeof Int16Array !== "undefined" && input instanceof Int16Array) {
    return int16ToLeBytes(input);
  }
  if (typeof input.length === "number") return int16ToLeBytes(input);
  return new Uint8Array(0);
}

async function messageText(data) {
  if (data == null) return "";
  if (typeof data === "string") return data;
  if (data instanceof ArrayBuffer) return new TextDecoder().decode(data);
  if (ArrayBuffer.isView(data)) return new TextDecoder().decode(data);
  if (typeof Blob !== "undefined" && data instanceof Blob) return data.text();
  if (typeof data.text === "function") return data.text();
  return String(data);
}

function socketOpenState(WebSocketImpl) {
  return WebSocketImpl?.OPEN ?? WS_OPEN;
}

function createSocketBinder(ws) {
  const listeners = { open: [], message: [], error: [], close: [] };
  const lastEvent = { open: null, message: null, error: null, close: null };

  function dispatch(type, event) {
    if (event && typeof event === "object") {
      if (lastEvent[type] === event) return;
      lastEvent[type] = event;
    }
    for (const handler of listeners[type]) handler(event);
  }

  for (const type of ["open", "message", "error", "close"]) {
    const wrapped = (event) => dispatch(type, event);
    ws[`on${type}`] = wrapped;
    if (typeof ws.addEventListener === "function") {
      ws.addEventListener(type, wrapped);
    }
  }

  return {
    on(type, handler) {
      listeners[type].push(handler);
    },
  };
}

export function createOpenAiRealtimeAdapter({
  url,
  apiKey,
  model,
  transcriptionModel = "gpt-4o-mini-transcribe",
  WebSocketImpl = globalThis.WebSocket,
  onEvent,
} = {}) {
  const resolvedUrl = url || resolveOpenAiRealtimeUrl({ model });
  const key = String(apiKey || "").trim();
  let ws = null;
  let binder = null;
  let ready = false;
  let closed = false;
  let sessionSent = false;
  let connectPromise = null;

  function emit(event) {
    if (closed || typeof onEvent !== "function") return;
    try {
      onEvent(event);
    } catch {
      /* ignore listener errors */
    }
  }

  function isSocketOpen() {
    return Boolean(ws) && ws.readyState === socketOpenState(WebSocketImpl);
  }

  function sendJson(payload) {
    if (closed || !isSocketOpen()) return false;
    try {
      ws.send(JSON.stringify(payload));
      return true;
    } catch {
      return false;
    }
  }

  function sessionUpdatePayload() {
    return {
      type: "session.update",
      session: {
        modalities: ["text"],
        input_audio_format: "pcm16",
        input_audio_transcription: { model: transcriptionModel },
        turn_detection: {
          type: "server_vad",
          threshold: 0.55,
          prefix_padding_ms: 250,
          silence_duration_ms: 450,
        },
      },
    };
  }

  function sendSessionUpdate() {
    if (sessionSent) return true;
    const ok = sendJson(sessionUpdatePayload());
    if (ok) {
      sessionSent = true;
      ready = true;
    }
    return ok;
  }

  function mapInbound(ev) {
    if (!ev || typeof ev !== "object") return;
    const type = ev.type;
    if (type === "input_audio_buffer.speech_started") {
      emit({ type: "user_speech_started" });
      emit({ type: "interrupted", reason: "barge_in" });
      return;
    }
    if (type === "conversation.item.input_audio_transcription.delta") {
      emit({ type: "user_transcript_partial", text: ev.delta || ev.transcript || "" });
      return;
    }
    if (type === "conversation.item.input_audio_transcription.completed") {
      const text = String(ev.transcript || "").trim();
      if (!text) return;
      emit({ type: "user_transcript_final", text });
      return;
    }
    if (type === "response.text.delta" || type === "response.output_text.delta") {
      emit({ type: "model_text_delta", delta: ev.delta });
      return;
    }
    if (type === "response.done") {
      emit({ type: "turn_complete" });
      return;
    }
    if (type === "error") {
      const message = String(ev.error?.message || ev.message || "realtime error");
      if (message.includes("cancel")) return;
      emit({ type: "error", message });
    }
  }

  async function handleMessage(event) {
    if (closed) return;
    let text = "";
    try {
      text = await messageText(event?.data);
    } catch {
      return;
    }
    if (closed) return;
    let payload;
    try {
      payload = JSON.parse(text);
    } catch {
      return;
    }
    mapInbound(payload);
  }

  function attach(socket) {
    binder = createSocketBinder(socket);
    binder.on("message", (event) => {
      handleMessage(event);
    });
    binder.on("error", (event) => {
      if (closed) return;
      const message = String(event?.message || event?.error?.message || "websocket error");
      if (message.includes("cancel")) return;
      emit({ type: "error", message });
    });
    binder.on("close", () => {
      ready = false;
      sessionSent = false;
    });
  }

  function openSocket() {
    if (key) {
      return new WebSocketImpl(resolvedUrl, [
        "realtime",
        `openai-insecure-api-key.${key}`,
        "openai-beta.realtime-v1",
      ]);
    }
    return new WebSocketImpl(resolvedUrl);
  }

  function connect() {
    if (closed) {
      closed = false;
      ready = false;
      sessionSent = false;
      connectPromise = null;
      ws = null;
      binder = null;
    }
    if (connectPromise) return connectPromise;

    connectPromise = new Promise((resolve, reject) => {
      const finishOpen = () => {
        if (closed) {
          reject(new Error("realtime adapter closed"));
          return;
        }
        if (!sendSessionUpdate()) {
          connectPromise = null;
          reject(new Error("failed to send session.update"));
          return;
        }
        resolve();
      };

      try {
        if (!ws || ws.readyState === 2 || ws.readyState === 3) {
          ws = openSocket();
          attach(ws);
        }
      } catch (err) {
        connectPromise = null;
        reject(err);
        return;
      }

      if (isSocketOpen()) {
        finishOpen();
        return;
      }

      binder.on("open", () => finishOpen());
      binder.on("error", (event) => {
        if (ready || closed) return;
        connectPromise = null;
        const message = String(event?.message || event?.error?.message || "websocket connect failed");
        reject(new Error(message));
      });
      binder.on("close", (event) => {
        if (ready || closed) return;
        connectPromise = null;
        const message = String(event?.message || event?.reason || "websocket connect failed");
        reject(new Error(message));
      });
    });

    return connectPromise;
  }

  function pushAudio(pcm16Int16Array, sampleRate = 24000) {
    void sampleRate;
    if (closed || !isSocketOpen()) return;
    const audio = bytesToBase64(pcm16Bytes(pcm16Int16Array));
    sendJson({ type: "input_audio_buffer.append", audio });
  }

  function cancel() {
    sendJson({ type: "response.cancel" });
    sendJson({ type: "input_audio_buffer.clear" });
  }

  function close() {
    closed = true;
    ready = false;
    sessionSent = false;
    connectPromise = null;
    const socket = ws;
    ws = null;
    binder = null;
    if (!socket) return;
    try {
      socket.close();
    } catch {
      /* ignore */
    }
  }

  function isOpen() {
    return !closed && isSocketOpen();
  }

  function getState() {
    return {
      provider: "openai_realtime",
      ready: Boolean(ready && !closed),
      closed,
      url: resolvedUrl,
    };
  }

  return { connect, pushAudio, cancel, close, isOpen, getState };
}
