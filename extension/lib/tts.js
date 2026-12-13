/**
 * Optional Index-TTS. Gradio 5 /gen_single, or OpenAI-compatible /v1
 * (/v1/models, /v1/audio/voices, /v1/audio/speech). Unconfigured = no-op.
 */

import { recordTabAudio } from "./tab-audio.js";
import { notifySyncChange } from "./interpret-sync.js";

const DB_NAME = "pagelens-fs";
const STORE = "kv";
const REF_KEY = "ttsRefAudio";
const MAX_REF_BYTES = 8 * 1024 * 1024;

export const TTS_LANGS = ["ZH", "EN", "JA", "AR", "ES"];
export const VOICE_REF_SECONDS = 7;
/** IndexTTS 2.5 Gradio /gen_single emo_control_method — clone speaker from prompt wav. */
export const TTS_EMO_SAME_AS_REF = "Same as the voice reference";
/** Timbre from the prompt, emotion/prosody from a separate clip (the original line). */
export const TTS_EMO_FROM_AUDIO = "Use emotion reference audio";
export const TTS_EMO_WEIGHT = 0.8;

let promptCache = { origin: "", key: "", file: null };
// A shared per-speaker voice is reused for every line; upload each blob once.
const segmentUploads = new WeakMap();
const emotionUploads = new WeakMap();
// OpenAI /v1 caches stay separate so a Gradio upload never satisfies a /v1 voice.
let v1PromptCache = { baseUrl: "", key: "", voiceName: "" };
let v1PromptInflight = null;
let v1SegSeq = 0;
const v1SegmentUploads = new WeakMap();
const IS_LITTLE_ENDIAN = new Uint8Array(new Uint16Array([1]).buffer)[0] === 1;

function uploadCachedGradioRef(cache, origin, blob, filename, signal, fresh = false) {
  const hit = cache.get(blob);
  if (!fresh && hit?.origin === origin) {
    if (hit.promise) return hit.promise;
    if (hit.file) return Promise.resolve(hit.file);
  }
  let promise;
  promise = gradioUpload(origin, blob, filename, signal)
    .then((uploaded) => {
      const file = asFileData(uploaded, filename, blob.type);
      const current = cache.get(blob);
      if (!current || current.promise === promise) {
        cache.set(blob, { origin, file });
      }
      return file;
    })
    .catch((err) => {
      const current = cache.get(blob);
      if (current?.promise === promise) cache.delete(blob);
      throw err;
    });
  cache.set(blob, { origin, promise });
  return promise;
}

function uploadSegmentRef(origin, blob, filename, signal, fresh = false) {
  return uploadCachedGradioRef(segmentUploads, origin, blob, filename, signal, fresh);
}

function uploadEmotionRef(origin, blob, filename, signal, fresh = false) {
  return uploadCachedGradioRef(emotionUploads, origin, blob, filename, signal, fresh);
}

export function encodeMonoWav(samples, sampleRate) {
  const n = samples.length;
  const dataSize = n * 2;
  const buf = new ArrayBuffer(44 + dataSize);
  const view = new DataView(buf);
  const writeStr = (offset, s) => {
    for (let i = 0; i < s.length; i += 1) view.setUint8(offset + i, s.charCodeAt(i));
  };
  writeStr(0, "RIFF");
  view.setUint32(4, 36 + dataSize, true);
  writeStr(8, "WAVE");
  writeStr(12, "fmt ");
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, 1, true);
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, sampleRate * 2, true);
  view.setUint16(32, 2, true);
  view.setUint16(34, 16, true);
  writeStr(36, "data");
  view.setUint32(40, dataSize, true);
  if (IS_LITTLE_ENDIAN) {
    const pcm = new Int16Array(buf, 44, n);
    for (let i = 0; i < n; i += 1) {
      const raw = samples[i] || 0;
      const s = raw < -1 ? -1 : raw > 1 ? 1 : raw;
      pcm[i] = s < 0 ? s * 0x8000 : s * 0x7fff;
    }
  } else {
    for (let i = 0; i < n; i += 1) {
      const raw = samples[i] || 0;
      const s = raw < -1 ? -1 : raw > 1 ? 1 : raw;
      view.setInt16(44 + i * 2, s < 0 ? s * 0x8000 : s * 0x7fff, true);
    }
  }
  return new Blob([buf], { type: "audio/wav" });
}

export async function blobToWav(blob, options = {}) {
  if (!blob) throw new Error("没有音频。");
  if (/wav/i.test(blob.type || "")) return blob;
  const opts = options || {};
  let ctx = opts.decodeCtx || null;
  if (!ctx && typeof opts.getDecodeContext === "function") {
    ctx = (await opts.getDecodeContext()) || null;
  }
  let owned = false;
  if (!ctx) {
    const AC = globalThis.AudioContext || globalThis.webkitAudioContext;
    if (!AC) throw new Error("当前环境不能把音频转成 wav。");
    ctx = new AC();
    owned = true;
  }
  try {
    const audio = await ctx.decodeAudioData(await blob.arrayBuffer());
    const n = audio.length;
    const samples = new Float32Array(n);
    const chs = Math.max(1, audio.numberOfChannels);
    for (let c = 0; c < chs; c += 1) {
      const ch = audio.getChannelData(c);
      for (let i = 0; i < n; i += 1) samples[i] += ch[i] / chs;
    }
    return encodeMonoWav(samples, audio.sampleRate);
  } finally {
    if (owned) {
      try {
        await ctx.close();
      } catch {
        /* ignore */
      }
    }
  }
}

function trimSlash(url) {
  return String(url || "").trim().replace(/\/+$/, "");
}

export function ttsOrigin(baseUrl) {
  return trimSlash(baseUrl).replace(/\/gradio_api\/?$/i, "");
}

export function isTtsConfigured(tts) {
  return Boolean(String(tts?.baseUrl || "").trim());
}

export const DEFAULT_TTS_V1_MODEL = "IndexTTS-2.5";
export const DEFAULT_TTS_V1_CONSENT = "lei-internal-consent";
export const DEFAULT_TTS_CONCURRENCY = 1;
export const DEFAULT_TTS_V1_CONCURRENCY = 2;
export const MAX_TTS_CONCURRENCY = 4;

export function ttsProtocol(tts) {
  if (
    tts?.protocol === "openai-speech"
    || tts?.protocol === "v1-speech"
    || tts?.preset === "index-tts-v1"
    || tts?.preset === "openai-tts"
    || /\/v1(?:\/audio(?:\/speech|\/voices)?)?\/?$/i.test(String(tts?.baseUrl || "").trim())
  ) return "openai-speech";
  return "gradio";
}

export function resolveTtsConcurrency(tts) {
  if (
    tts?.concurrency !== undefined
    && tts.concurrency !== ""
    && tts.concurrency !== null
    && typeof tts.concurrency !== "boolean"
  ) {
    const n = Number(tts.concurrency);
    if (Number.isFinite(n) && n > 0) return Math.min(MAX_TTS_CONCURRENCY, Math.max(1, Math.round(n)));
  }
  return ttsProtocol(tts) === "openai-speech" ? DEFAULT_TTS_V1_CONCURRENCY : DEFAULT_TTS_CONCURRENCY;
}

export function ttsV1BaseUrl(baseUrl) {
  let raw = String(baseUrl || "").trim().replace(/\/+$/, "");
  if (!raw) return "";
  for (let i = 0; i < 4; i += 1) {
    const next = raw
      .replace(/\/audio\/(?:speech|voices)$/i, "")
      .replace(/\/models$/i, "")
      .replace(/\/audio$/i, "")
      .replace(/\/+$/, "");
    if (next === raw) break;
    raw = next;
  }
  if (!/\/v1$/i.test(raw)) raw += "/v1";
  return raw;
}

export function ttsModelsUrl(baseUrl) {
  const base = ttsV1BaseUrl(baseUrl);
  return base ? `${base}/models` : "";
}

export function ttsVoicesUrl(baseUrl) {
  const base = ttsV1BaseUrl(baseUrl);
  return base ? `${base}/audio/voices` : "";
}

export function ttsSpeechUrl(baseUrl) {
  const base = ttsV1BaseUrl(baseUrl);
  return base ? `${base}/audio/speech` : "";
}

function clampSpeechSpeed(value) {
  const rounded = Math.round(Number(value) * 1000) / 1000;
  return Math.min(4, Math.max(0.25, rounded));
}

function positiveNumber(value) {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? n : null;
}

export function durationFactorToSpeed(durationFactor) {
  const factor = positiveNumber(durationFactor);
  if (factor == null) return 1;
  return clampSpeechSpeed(1 / factor);
}

export function resolveSpeechSpeed(tts, options = {}) {
  const opts = options || {};
  if (positiveNumber(opts.speed) != null) return clampSpeechSpeed(opts.speed);
  if (positiveNumber(opts.durationFactor) != null) return durationFactorToSpeed(opts.durationFactor);
  if (positiveNumber(tts?.speed) != null) return clampSpeechSpeed(tts.speed);
  if (positiveNumber(tts?.durationFactor) != null) return durationFactorToSpeed(tts.durationFactor);
  return 1;
}

function ttsAuthHeaders(tts) {
  const key = String(tts?.apiKey || "").trim();
  if (!key) return {};
  return { Authorization: `Bearer ${key}` };
}

function mapV1Lang(lang) {
  const raw = String(lang || "").trim().toLowerCase();
  if (raw === "zh" || raw === "en" || raw === "ja" || raw === "ar" || raw === "es") return raw;
  return "zh";
}

function safeVoiceToken(value) {
  let hash = 2166136261;
  const text = String(value || "");
  for (let i = 0; i < text.length; i += 1) {
    hash ^= text.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  return (hash >>> 0).toString(36);
}

export function buildGenSingleData({ promptFile, text, lang = "ZH", durationFactor = 1, emotionFile = null }) {
  const factor = Number(durationFactor);
  return [
    emotionFile ? TTS_EMO_FROM_AUDIO : TTS_EMO_SAME_AS_REF,
    promptFile,
    String(text || ""),
    TTS_LANGS.includes(lang) ? lang : "ZH",
    emotionFile,
    emotionFile ? TTS_EMO_WEIGHT : 0.65,
    0, 0, 0, 0, 0, 0, 0, 0,
    "",
    false,
    120,
    Number.isFinite(factor) && factor > 0 ? factor : 1,
    true,
    0.8,
    30,
    0.8,
    0.0,
    3,
    10.0,
    1500,
  ];
}

function promptCacheKey(ref) {
  return `${ref?.bytes || 0}:${ref?.name || ""}:${ref?.type || ""}`;
}

function openDb() {
  return new Promise((resolve, reject) => {
    if (typeof indexedDB === "undefined") {
      reject(new Error("当前环境没有 IndexedDB。"));
      return;
    }
    const req = indexedDB.open(DB_NAME, 1);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(STORE)) db.createObjectStore(STORE);
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error || new Error("打开存储失败"));
  });
}

export async function getTtsRef() {
  if (typeof indexedDB === "undefined") return null;
  try {
    const db = await openDb();
    return await new Promise((resolve, reject) => {
      const tx = db.transaction(STORE, "readonly");
      const req = tx.objectStore(STORE).get(REF_KEY);
      req.onsuccess = () => resolve(req.result || null);
      req.onerror = () => reject(req.error);
    });
  } catch {
    return null;
  }
}

export async function captureVoiceRefFromTab(tabId, { signal, onProgress } = {}) {
  if (!tabId) throw new Error("没有可取声音的标签。请打开要配音的视频。");
  const rec = await recordTabAudio({
    tabId,
    maxSeconds: VOICE_REF_SECONDS,
    minSeconds: 3,
    fromStart: false,
    onProgress,
    signal,
  });
  const wav = await blobToWav(rec.blob);
  return setTtsRef({ blob: wav, name: "video-ref.wav", type: "audio/wav" });
}

export async function setTtsRef({ blob, name, type } = {}) {
  if (!blob || !blob.size) throw new Error("请选择参考音色 wav。");
  if (blob.size > MAX_REF_BYTES) throw new Error("参考音太大（上限 8MB）。");
  const buf = await blob.arrayBuffer();
  const db = await openDb();
  const rec = {
    name: String(name || "ref.wav").slice(0, 80),
    type: type || blob.type || "audio/wav",
    bytes: buf.byteLength,
    buffer: buf,
    updatedAt: Date.now(),
  };
  await new Promise((resolve, reject) => {
    const tx = db.transaction(STORE, "readwrite");
    tx.objectStore(STORE).put(rec, REF_KEY);
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
  });
  notifySyncChange({ kind: "ttsRef", updatedAt: rec.updatedAt });
  return { name: rec.name, bytes: rec.bytes };
}

export async function clearTtsRef() {
  if (typeof indexedDB === "undefined") return;
  try {
    const db = await openDb();
    await new Promise((resolve, reject) => {
      const tx = db.transaction(STORE, "readwrite");
      tx.objectStore(STORE).delete(REF_KEY);
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });
    notifySyncChange({ kind: "ttsRef", deletedAt: Date.now() });
  } catch {
    /* ignore */
  }
}

function refToBlob(rec) {
  if (!rec?.buffer) return null;
  return new Blob([rec.buffer], { type: rec.type || "audio/wav" });
}

async function readError(response) {
  const raw = await response.text();
  let detail = raw.slice(0, 400);
  try {
    const json = JSON.parse(raw);
    if (json && typeof json === "object") {
      const err = json.error;
      if (err && typeof err === "object") {
        if (typeof err.message === "string" && err.message) detail = err.message;
        else if (typeof json.message === "string" && json.message) detail = json.message;
        else if (typeof json.detail === "string" && json.detail) detail = json.detail;
      } else {
        detail = json.error || json.message || json.detail || detail;
      }
    }
  } catch {
    /* keep */
  }
  return `${response.status} ${detail}`.trim();
}

function asFileData(uploaded, origName, mime) {
  if (uploaded && typeof uploaded === "object" && uploaded.path) {
    return {
      ...uploaded,
      orig_name: uploaded.orig_name || origName,
      mime_type: uploaded.mime_type || mime,
      meta: { _type: "gradio.FileData" },
    };
  }
  const path = Array.isArray(uploaded) ? uploaded[0] : uploaded;
  return {
    path: typeof path === "string" ? path : String(path?.path || path),
    orig_name: origName,
    mime_type: mime || "audio/wav",
    meta: { _type: "gradio.FileData" },
  };
}

async function ttsFetch(origin, url, options) {
  try {
    return await fetch(url, options);
  } catch (err) {
    if (err?.name === "AbortError" || options?.signal?.aborted) throw err;
    throw new Error(`无法连接配音服务（${origin}）：${err?.message || "Failed to fetch"}`, { cause: err });
  }
}

async function gradioUpload(origin, blob, filename, signal) {
  const form = new FormData();
  form.append("files", blob, filename);
  const urls = [`${origin}/gradio_api/upload`, `${origin}/upload`];
  let last = "";
  for (const url of urls) {
    const response = await ttsFetch(origin, url, { method: "POST", body: form, signal });
    if (!response.ok) {
      last = await readError(response);
      continue;
    }
    return response.json();
  }
  throw new Error(last || "参考音上传失败。");
}

function parseSseBlock(block) {
  let event = "message";
  const data = [];
  for (const line of String(block || "").split(/\r?\n/)) {
    if (line.startsWith("event:")) event = line.slice(6).trim();
    else if (line.startsWith("data:")) data.push(line.slice(5).trim());
  }
  return { event, data: data.join("\n") };
}

function resolveGradioFileUrl(origin, file) {
  if (!file) return "";
  if (typeof file === "string") {
    if (/^https?:/i.test(file)) return file;
    if (file.startsWith("/")) return origin + file;
    return `${origin}/gradio_api/file=${file}`;
  }
  if (file.url) {
    if (/^https?:/i.test(file.url)) return file.url;
    return origin + (file.url.startsWith("/") ? file.url : `/${file.url}`);
  }
  if (file.path) return `${origin}/gradio_api/file=${file.path}`;
  return "";
}

function unwrapFile(data) {
  let cur = data;
  for (let i = 0; i < 6; i += 1) {
    if (!cur) break;
    if (Array.isArray(cur) && cur.length) {
      cur = cur[0];
      continue;
    }
    if (typeof cur === "object" && (cur.url || cur.path)) return cur;
    // IndexTTS returns gr.update(value=audio), rather than bare FileData.
    if (typeof cur === "object" && cur.__type__ === "update" && "value" in cur) {
      cur = cur.value;
      continue;
    }
    break;
  }
  return cur;
}

export async function waitGradioCall(origin, apiName, eventId, signal) {
  const response = await ttsFetch(origin, `${origin}/gradio_api/call/${apiName.replace(/^\//, "")}/${eventId}`, { signal });
  if (!response.ok) throw new Error(`获取配音结果失败：${await readError(response)}`);
  if (!response.body) {
    const json = await response.json();
    return json;
  }
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  try {
    while (true) {
      const { value, done } = await reader.read();
      buffer += done ? decoder.decode() : decoder.decode(value, { stream: true });
      const chunks = buffer.split(/\r?\n\r?\n/);
      buffer = chunks.pop() || "";
      if (done && buffer.trim()) { chunks.push(buffer); buffer = ''; }
      for (const block of chunks) {
        const ev = parseSseBlock(block);
        if (!ev.data) continue;
        if (ev.event === "error") {
          let detail = ev.data;
          try { detail = JSON.parse(detail); } catch { /* plain text error */ }
          throw new Error(`配音生成失败：${String(detail || "服务未返回错误详情").slice(0, 400)}`);
        }
        if (ev.event !== "complete") continue;
        try { return JSON.parse(ev.data); }
        catch { throw new Error('配音结果连接中断：完成事件不完整。'); }
      }
      if (done) break;
    }
    throw new Error('配音结果连接中断：未收到完成事件。');
  } finally {
    // A complete event may arrive before the server closes the long-lived stream.
    try { await reader.cancel(); } catch { /* transport already closed */ }
    reader.releaseLock();
  }
}

function v1ModelIds(data) {
  return data.map((item) => {
    if (typeof item === "string") return item.trim();
    if (item && typeof item === "object") return String(item.id || "").trim();
    return "";
  }).filter(Boolean);
}

async function testTtsV1(tts, signal) {
  const v1Base = ttsV1BaseUrl(tts?.baseUrl);
  if (!v1Base) throw new Error("未配置配音 base_url。");
  const started = Date.now();
  const response = await ttsFetch(v1Base, ttsModelsUrl(tts.baseUrl), {
    signal,
    headers: ttsAuthHeaders(tts),
  });
  if (!response.ok) throw new Error(await readError(response));
  const json = await response.json();
  if (!Array.isArray(json?.data)) throw new Error("配音服务返回格式无效，未找到 /v1/models 列表。");
  const models = v1ModelIds(json.data);
  const model = String(tts?.model || "").trim();
  if (model && models.length > 0 && !models.includes(model)) {
    throw new Error(`配音服务在线，但未找到模型「${model}」（可用：${models.join("、")}）。`);
  }
  return {
    ok: true,
    ms: Date.now() - started,
    models,
    note: models.length ? models.slice(0, 3).join(", ") : "",
  };
}

export async function testTts(tts, { signal } = {}) {
  if (ttsProtocol(tts) === "openai-speech") return testTtsV1(tts, signal);
  const origin = ttsOrigin(tts.baseUrl);
  if (!origin) throw new Error("未配置配音 base_url。");
  const started = Date.now();
  const response = await ttsFetch(origin, `${origin}/gradio_api/info`, { signal });
  if (!response.ok) throw new Error(await readError(response));
  const json = await response.json();
  const has = Boolean(json?.named_endpoints?.["/gen_single"]);
  if (!has) throw new Error("配音服务在线，但没有 /gen_single。");
  return { ok: true, ms: Date.now() - started };
}

function v1Consent(tts) {
  return String(tts?.consent || DEFAULT_TTS_V1_CONSENT).trim() || DEFAULT_TTS_V1_CONSENT;
}

async function uploadV1Voice(v1Base, tts, blob, { filename, name, description, signal }) {
  const form = new FormData();
  form.append("audio_sample", blob, filename || "ref.wav");
  form.append("consent", v1Consent(tts));
  form.append("name", name);
  form.append("speaker_description", description || "");
  const response = await ttsFetch(v1Base, ttsVoicesUrl(v1Base), {
    method: "POST",
    headers: ttsAuthHeaders(tts),
    body: form,
    signal,
  });
  if (!response.ok) throw new Error(await readError(response));
  const json = await response.json();
  return json?.voice?.name || name;
}

async function ensureSegmentVoice(v1Base, tts, blob, signal, freshName = "") {
  const hit = v1SegmentUploads.get(blob);
  if (!freshName && hit?.baseUrl === v1Base) {
    if (hit.promise) return hit.promise;
    if (hit.voiceName) return hit.voiceName;
  }
  const name = freshName || `pl_seg_${++v1SegSeq}_${Date.now().toString(36)}`;
  let promise;
  promise = uploadV1Voice(v1Base, tts, blob, {
    filename: "segment-ref.wav",
    name,
    description: "per-speaker reference",
    signal,
  }).then((uploaded) => {
    const current = v1SegmentUploads.get(blob);
    if (!current || current.promise === promise) {
      v1SegmentUploads.set(blob, { baseUrl: v1Base, voiceName: uploaded });
    }
    return uploaded;
  }).catch((err) => {
    const current = v1SegmentUploads.get(blob);
    if (current?.promise === promise) v1SegmentUploads.delete(blob);
    throw err;
  });
  v1SegmentUploads.set(blob, { baseUrl: v1Base, promise });
  return promise;
}

async function ensureSavedVoice(v1Base, tts, ref, blob, signal) {
  const cacheKey = promptCacheKey(ref);
  if (v1PromptCache.baseUrl === v1Base && v1PromptCache.key === cacheKey && v1PromptCache.voiceName) {
    return v1PromptCache.voiceName;
  }
  if (v1PromptInflight?.baseUrl === v1Base && v1PromptInflight.key === cacheKey) {
    return v1PromptInflight.promise;
  }
  const name = `pl_ref_${safeVoiceToken(cacheKey)}`;
  const promise = uploadV1Voice(v1Base, tts, blob, {
    filename: ref?.name || "ref.wav",
    name,
    description: "saved voice reference",
    signal,
  }).then((uploaded) => {
    v1PromptCache = { baseUrl: v1Base, key: cacheKey, voiceName: uploaded };
    return uploaded;
  });
  v1PromptInflight = { baseUrl: v1Base, key: cacheKey, promise };
  try {
    return await promise;
  } catch (err) {
    if (v1PromptCache.baseUrl === v1Base && v1PromptCache.key === cacheKey) {
      v1PromptCache = { baseUrl: "", key: "", voiceName: "" };
    }
    throw err;
  } finally {
    if (v1PromptInflight?.promise === promise) v1PromptInflight = null;
  }
}

const V1_VOICE_MISSING = /requires\s+'ref_audio'|uploaded\s+audio\s+voice|voice.*(?:not\s+found|does\s+not\s+exist|unknown|missing)|参考.*(?:失效|不存在)/i;

// 0x8000 stays under the call-stack limit for String.fromCharCode in extension workers and Node.
const DATA_URI_CHUNK = 0x8000;
const dataUriCache = new WeakMap();

export function blobToDataUri(blob) {
  const cacheable = blob != null && typeof blob === "object";
  if (cacheable) {
    const cached = dataUriCache.get(blob);
    if (cached) return cached;
  }
  const promise = (async () => {
    const bytes = new Uint8Array(await blob.arrayBuffer());
    let base64;
    if (typeof bytes.toBase64 === "function") {
      base64 = bytes.toBase64();
    } else {
      let binary = "";
      for (let i = 0; i < bytes.length; i += DATA_URI_CHUNK) {
        binary += String.fromCharCode.apply(null, bytes.subarray(i, i + DATA_URI_CHUNK));
      }
      base64 = btoa(binary);
    }
    const mime = String(blob?.type || "audio/wav").split(";")[0].trim() || "audio/wav";
    return `data:${mime};base64,${base64}`;
  })();
  if (cacheable) {
    dataUriCache.set(blob, promise);
    promise.catch(() => {
      if (dataUriCache.get(blob) === promise) dataUriCache.delete(blob);
    });
  }
  return promise;
}

export function resolveEmoAlpha(tts, emoAlpha) {
  const finiteUnit = (v) => {
    if (v !== undefined && v !== null && v !== "" && typeof v !== "boolean") {
      const n = Number(v);
      if (Number.isFinite(n)) return Math.round(Math.min(1, Math.max(0, n)) * 1000) / 1000;
    }
    return undefined;
  };
  const explicit = finiteUnit(emoAlpha);
  if (explicit !== undefined) return explicit;
  const configured = finiteUnit(tts?.emoAlpha);
  if (configured !== undefined) return configured;
  return TTS_EMO_WEIGHT;
}

async function synthesizeTtsV1(tts, text, { signal, lang, durationFactor, speed, referenceBlob, emotionBlob, emoAlpha } = {}) {
  const v1Base = ttsV1BaseUrl(tts?.baseUrl);
  if (!v1Base) throw new Error("未配置配音。到设置填写 Index-TTS 的地址并上传参考音。");
  const line = String(text || "").trim();
  if (!line) throw new Error("没有可朗读的文本。");
  if (line.length > 500) throw new Error("一次最多朗读 500 字，请分段。");
  const temporary = referenceBlob != null;
  const hasEmotion = emotionBlob != null && (typeof emotionBlob.size !== "number" || emotionBlob.size > 0);
  let refRecord = null;
  let localBlob = null;
  const voicePromise = (async () => {
    if (temporary) {
      localBlob = referenceBlob;
      return ensureSegmentVoice(v1Base, tts, referenceBlob, signal);
    }
    refRecord = await getTtsRef();
    localBlob = refToBlob(refRecord);
    if (localBlob) return ensureSavedVoice(v1Base, tts, refRecord, localBlob, signal);
    const staticName = String(tts?.voice || "").trim();
    if (!staticName) {
      throw new Error("还没有参考音色。到设置上传一段 3–10 秒的 wav，或填写服务端已上传的音色名 voice。");
    }
    return staticName;
  })();
  const emoPromise = hasEmotion ? blobToDataUri(emotionBlob) : Promise.resolve("");
  const resolved = await Promise.all([voicePromise, emoPromise]);
  let voiceName = resolved[0];
  const emoAudioUri = resolved[1];
  const postSpeech = async (name) => {
    const extraParams = {
      lang: mapV1Lang(lang || tts?.lang || "ZH"),
      text_normalization: tts?.textNormalization !== false,
    };
    if (emoAudioUri) {
      extraParams.emo_audio = emoAudioUri;
      extraParams.emo_alpha = resolveEmoAlpha(tts, emoAlpha);
    }
    const response = await ttsFetch(v1Base, ttsSpeechUrl(v1Base), {
      method: "POST",
      headers: { "Content-Type": "application/json", ...ttsAuthHeaders(tts) },
      body: JSON.stringify({
        model: String(tts?.model || "").trim() || DEFAULT_TTS_V1_MODEL,
        input: line,
        voice: name,
        response_format: "wav",
        speed: resolveSpeechSpeed(tts, { speed, durationFactor }),
        extra_params: extraParams,
      }),
      signal,
    });
    if (!response.ok) {
      const err = new Error(`配音生成失败：${await readError(response)}`);
      err.status = response.status;
      throw err;
    }
    const audioBlob = await response.blob();
    return { blob: audioBlob, mime: audioBlob.type || "audio/wav" };
  };
  try {
    return await postSpeech(voiceName);
  } catch (err) {
    if (err?.name === "AbortError") throw err;
    const missing = (err?.status === 400 || err?.status === 404) && V1_VOICE_MISSING.test(err?.message || "");
    if (!missing || !localBlob) throw err;
    if (temporary) {
      v1SegmentUploads.delete(referenceBlob);
      voiceName = await ensureSegmentVoice(v1Base, tts, referenceBlob, signal, voiceName);
    } else {
      v1PromptCache = { baseUrl: "", key: "", voiceName: "" };
      voiceName = await ensureSavedVoice(v1Base, tts, refRecord, localBlob, signal);
    }
    return postSpeech(voiceName);
  }
}

export async function synthesizeTts(tts, text, { signal, lang, durationFactor, speed, referenceBlob, emotionBlob, emoAlpha } = {}) {
  if (ttsProtocol(tts) === "openai-speech") {
    return synthesizeTtsV1(tts, text, { signal, lang, durationFactor, speed, referenceBlob, emotionBlob, emoAlpha });
  }
  const origin = ttsOrigin(tts.baseUrl);
  if (!origin) throw new Error("未配置配音。到设置填写 Index-TTS 的地址并上传参考音。");
  const line = String(text || "").trim();
  if (!line) throw new Error("没有可朗读的文本。");
  if (line.length > 500) throw new Error("一次最多朗读 500 字，请分段。");
  // Per-segment references are ephemeral: never replace the user's saved voice
  // or reuse the global upload cache (equal-sized clips can contain other voices).
  const temporary = referenceBlob != null;
  const ref = temporary ? { name: "segment-ref.wav", type: referenceBlob?.type } : await getTtsRef();
  const blob = temporary ? referenceBlob : refToBlob(ref);
  if (!blob) throw new Error("还没有参考音色。到设置上传一段 3–10 秒的 wav。");
  const filename = ref.name || "ref.wav";
  const cacheKey = promptCacheKey(ref);
  let promptFile =
    !temporary && promptCache.origin === origin && promptCache.key === cacheKey && promptCache.file
      ? promptCache.file
      : null;
  const promptUpload = (async () => {
    if (promptFile) return promptFile;
    if (temporary) return uploadSegmentRef(origin, blob, filename, signal);
    const uploaded = await gradioUpload(origin, blob, filename, signal);
    const file = asFileData(uploaded, filename, ref.type);
    promptCache = { origin, key: cacheKey, file };
    return file;
  })();
  const emotionUpload = emotionBlob
    ? uploadEmotionRef(origin, emotionBlob, "emotion-ref.wav", signal)
    : Promise.resolve(null);
  const uploaded = await Promise.all([promptUpload, emotionUpload]);
  promptFile = uploaded[0];
  let emotionFile = uploaded[1];
  const callOnce = async (dataFile, emoFile) => {
    const call = await ttsFetch(origin, `${origin}/gradio_api/call/gen_single`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        data: buildGenSingleData({
          promptFile: dataFile,
          text: line,
          lang: lang || tts.lang || "ZH",
          durationFactor: durationFactor ?? tts.durationFactor ?? 1,
          emotionFile: emoFile,
        }),
        // The simple /call API reads results by event_id. In Gradio 5.45,
        // a custom session_hash stores them in a different queue and the
        // GET /call/gen_single/{event_id} stream fails with "404: Not Found".
        // Omit it so Gradio uses the event_id for both sides of the call.
      }),
      signal,
    });
    if (!call.ok) throw new Error(`提交配音失败：${await readError(call)}`);
    const queued = await call.json();
    const eventId = queued.event_id || queued.eventId;
    if (!eventId) throw new Error("配音队列没有返回 event_id。");
    return waitGradioCall(origin, "gen_single", eventId, signal);
  };
  let result;
  try {
    result = await callOnce(promptFile, emotionFile);
  } catch (err) {
    if (err?.name === "AbortError") throw err;
    // Re-upload only for an expired reference/queue file. Network recovery is
    // bounded by the caller; auth and server errors cannot repair a reference.
    if (!/\b404\b|file.*(?:not found|does not exist)|no such file|not uploaded by a user|invalidpath|参考.*(?:失效|不存在)/i.test(err?.message || '')) throw err;
    const reuploadPrompt = temporary
      ? uploadSegmentRef(origin, blob, filename, signal, true)
      : (async () => {
        promptCache = { origin: "", key: "", file: null };
        const file = asFileData(await gradioUpload(origin, blob, filename, signal), filename, ref.type);
        promptCache = { origin, key: cacheKey, file };
        return file;
      })();
    const reuploadEmotion = emotionBlob
      ? uploadEmotionRef(origin, emotionBlob, "emotion-ref.wav", signal, true)
      : Promise.resolve(null);
    [promptFile, emotionFile] = await Promise.all([reuploadPrompt, reuploadEmotion]);
    result = await callOnce(promptFile, emotionFile);
  }
  const file = unwrapFile(result);
  const abs = resolveGradioFileUrl(origin, file);
  if (!abs) throw new Error("配音完成但没有音频地址。");
  const audioRes = await ttsFetch(origin, abs, { signal });
  if (!audioRes.ok) throw new Error(`下载合成音频失败：${await readError(audioRes)}`);
  const audioBlob = await audioRes.blob();
  return { blob: audioBlob, mime: audioBlob.type || "audio/wav" };
}
