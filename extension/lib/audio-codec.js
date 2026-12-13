/**
 * Audio storage codec utilities.
 * Encodes WAV/PCM blobs to compact Ogg/Opus via WebCodecs when available in Chrome,
 * falling back cleanly to the original bytes in Node.js or unsupported environments.
 */

export const AUDIO_STORAGE_BITRATE = 32000;

const OPUS_RATE = 48000;
const OPUS_FRAME = 960; // 20 ms @ 48 kHz
const DEFAULT_OPUS_PRESKIP = 312;
const MAX_OPUS_ENCODE_QUEUE = 32;
const OPUS_DEQUEUE_FALLBACK_MS = 16;
const opusSupportByEncoder = new WeakMap();

function toBytes(bytes) {
  if (!bytes) return null;
  if (bytes instanceof Uint8Array) return bytes;
  if (bytes instanceof ArrayBuffer) return new Uint8Array(bytes);
  if (ArrayBuffer.isView(bytes)) return new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  return null;
}

function isWavHeader(view) {
  return view.byteLength >= 12 &&
    view[0] === 0x52 && view[1] === 0x49 && view[2] === 0x46 && view[3] === 0x46 &&
    view[8] === 0x57 && view[9] === 0x41 && view[10] === 0x56 && view[11] === 0x45;
}

function isOggHeader(view) {
  return view.byteLength >= 4 && view[0] === 0x4f && view[1] === 0x67 && view[2] === 0x67 && view[3] === 0x53;
}

function isWebmHeader(view) {
  return view.byteLength >= 4 && view[0] === 0x1a && view[1] === 0x45 && view[2] === 0xdf && view[3] === 0xa3;
}

/** True for WAV (RIFF/WAVE), Ogg (OggS) and WebM/EBML containers. */
export function isValidAudioHeader(bytes) {
  const view = toBytes(bytes);
  if (!view || view.byteLength < 12) return false;
  return isWavHeader(view) || isOggHeader(view) || isWebmHeader(view);
}

/**
 * Container integrity check before discarding fallbacks. Pass the original byte length when
 * validating a prefix of an audio buffer.
 * - WAV must contain a `data` chunk whose declared bytes fit within the original length.
 * - Ogg must contain a valid initial page header whose segment table + body fit in `view.byteLength`.
 * - WebM must carry EBML magic and > 44 bytes.
 */
export function isPlayableAudioBuffer(bytes, fullByteLength) {
  const view = toBytes(bytes);
  if (!view || view.byteLength < 44) return false;
  if (isWavHeader(view)) {
    const dv = new DataView(view.buffer, view.byteOffset, view.byteLength);
    const byteLength = fullByteLength ?? view.byteLength;
    let hasFmt = false;
    let dataSize = 0;
    for (let i = 12; i + 8 <= view.byteLength; ) {
      const tag = String.fromCharCode(view[i], view[i + 1], view[i + 2], view[i + 3]);
      const chunkSize = dv.getUint32(i + 4, true);
      const chunkEnd = i + 8 + chunkSize;
      if (chunkEnd > byteLength) return false;
      if (tag === "fmt ") hasFmt = chunkSize >= 16;
      else if (tag === "data") dataSize = chunkSize;
      i = chunkEnd + (chunkSize % 2);
    }
    return hasFmt && dataSize > 0;
  }
  if (isOggHeader(view)) {
    if (view.byteLength < 28) return false;
    const nseg = view[26];
    if (27 + nseg > view.byteLength) return false;
    let body = 0;
    for (let i = 0; i < nseg; i += 1) body += view[27 + i];
    return 27 + nseg + body <= view.byteLength && body > 0;
  }
  if (isWebmHeader(view)) {
    return view.byteLength > 44;
  }
  return false;
}

export function audioExtensionForMime(mime) {
  const m = String(mime || "").toLowerCase();
  if (m.includes("ogg")) return ".ogg";
  if (m.includes("webm")) return ".webm";
  if (m.includes("mp4") || m.includes("m4a")) return ".m4a";
  if (m.includes("mpeg") || m.includes("mp3")) return ".mp3";
  return ".wav";
}

/** Extracts mono float PCM from a 16-bit WAV ArrayBuffer. Returns null if not parseable. */
export function extractPcmSamplesFromWav(arrayBuffer) {
  if (!arrayBuffer || arrayBuffer.byteLength < 44) return null;
  const v = new DataView(arrayBuffer);
  const tag = (i) => String.fromCharCode(...new Uint8Array(arrayBuffer, i, 4));
  if (tag(0) !== "RIFF" || tag(8) !== "WAVE") return null;

  let sampleRate = 24000;
  let channels = 1;
  let bitsPerSample = 16;
  let pcmOffset = -1;
  let pcmSize = 0;

  for (let i = 12; i + 8 <= arrayBuffer.byteLength; ) {
    const chunkTag = tag(i);
    const chunkSize = v.getUint32(i + 4, true);
    const chunkEnd = i + 8 + chunkSize;
    if (chunkEnd > arrayBuffer.byteLength) break;

    if (chunkTag === "fmt ") {
      channels = v.getUint16(i + 8 + 2, true);
      sampleRate = v.getUint32(i + 8 + 4, true);
      bitsPerSample = v.getUint16(i + 8 + 14, true);
    } else if (chunkTag === "data") {
      pcmOffset = i + 8;
      pcmSize = chunkSize;
      break;
    }
    i = chunkEnd + (chunkSize % 2);
  }

  if (pcmOffset < 0 || pcmSize <= 0 || bitsPerSample !== 16 || channels < 1) return null;
  const monoCount = Math.floor(Math.floor(pcmSize / 2) / channels);
  const samples = new Float32Array(monoCount);
  for (let i = 0; i < monoCount; i += 1) {
    let sum = 0;
    for (let c = 0; c < channels; c += 1) {
      const raw = v.getInt16(pcmOffset + (i * channels + c) * 2, true);
      sum += raw < 0 ? raw / 0x8000 : raw / 0x7fff;
    }
    samples[i] = sum / channels;
  }
  return { samples, sampleRate };
}

// ---------------------------------------------------------------------------
// Ogg / Opus muxer
// ---------------------------------------------------------------------------

// Ogg CRC-32: polynomial 0x04C11DB7, MSB-first (unreflected), init 0, no final xor.
const OGG_CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i += 1) {
    let r = i << 24;
    for (let k = 0; k < 8; k += 1) r = (r & 0x80000000) ? ((r << 1) ^ 0x04c11db7) : (r << 1);
    table[i] = r >>> 0;
  }
  return table;
})();

export function oggCrc32(bytes) {
  let crc = 0;
  for (let i = 0; i < bytes.length; i += 1) {
    crc = ((crc << 8) ^ OGG_CRC_TABLE[((crc >>> 24) ^ bytes[i]) & 0xff]) >>> 0;
  }
  return crc >>> 0;
}

function buildOggPage({ packets, headerType, granule, serial, sequence }) {
  const lacing = [];
  let bodyLength = 0;
  for (const p of packets) {
    let n = p.byteLength;
    bodyLength += n;
    while (n >= 255) { lacing.push(255); n -= 255; }
    lacing.push(n);
  }
  if (lacing.length > 255) throw new Error("Ogg page segment overflow");
  const page = new Uint8Array(27 + lacing.length + bodyLength);
  const view = new DataView(page.buffer);
  page.set([0x4f, 0x67, 0x67, 0x53, 0, headerType & 0xff], 0);
  view.setBigInt64(6, BigInt(granule), true);
  view.setUint32(14, serial >>> 0, true);
  view.setUint32(18, sequence >>> 0, true);
  // CRC field (22..25) stays zero while computing.
  page[26] = lacing.length;
  page.set(lacing, 27);
  let offset = 27 + lacing.length;
  for (const p of packets) { page.set(p, offset); offset += p.byteLength; }
  view.setUint32(22, oggCrc32(page), true);
  return page;
}

/**
 * Wraps raw Opus packets (one per 20 ms frame by default) into a spec-compliant Ogg/Opus stream.
 * `totalSamples` (optional, 48 kHz samples, excluding pre-skip) trims the final granule position so
 * zero padding in the last frame is not played back.
 */
export function muxOpusPacketsToOgg(
  packets,
  { sampleRate = OPUS_RATE, channels = 1, preSkip = 312, frameSamples = OPUS_FRAME, serialNumber, totalSamples } = {},
) {
  const list = (packets || []).map(toBytes).filter(p => p && p.byteLength > 0);
  const serial = (serialNumber ?? Math.floor(Math.random() * 0x100000000)) >>> 0;

  const head = new Uint8Array(19);
  head.set(new TextEncoder().encode("OpusHead"), 0);
  head[8] = 1; // version
  head[9] = channels;
  new DataView(head.buffer).setUint16(10, preSkip, true);
  new DataView(head.buffer).setUint32(12, sampleRate >>> 0, true);
  // output gain (i16) = 0, channel mapping family = 0 (already zero)

  const vendor = new TextEncoder().encode("PageLens");
  const tags = new Uint8Array(8 + 4 + vendor.length + 4);
  tags.set(new TextEncoder().encode("OpusTags"), 0);
  new DataView(tags.buffer).setUint32(8, vendor.length, true);
  tags.set(vendor, 12);
  // user comment count = 0 (already zero)

  const pages = [];
  let sequence = 0;
  pages.push(buildOggPage({ packets: [head], headerType: 0x02, granule: 0, serial, sequence: sequence++ }));
  pages.push(buildOggPage({ packets: [tags], headerType: 0x00, granule: 0, serial, sequence: sequence++ }));

  const totalDecodedSamples = list.length * frameSamples;
  const finalGranule = Number.isFinite(totalSamples) && totalSamples >= 0
    ? Math.min(totalDecodedSamples, preSkip + totalSamples)
    : totalDecodedSamples;
  const MAX_PACKETS_PER_PAGE = 50; // ~1 s of audio
  let index = 0;
  let prevGranule = 0;
  if (!list.length) {
    pages.push(buildOggPage({ packets: [], headerType: 0x04, granule: preSkip, serial, sequence: sequence++ }));
  }
  while (index < list.length) {
    const group = [];
    let segments = 0;
    while (index < list.length && group.length < MAX_PACKETS_PER_PAGE) {
      const need = Math.floor(list[index].byteLength / 255) + 1;
      if (segments + need > 255) break;
      group.push(list[index]);
      segments += need;
      index += 1;
    }
    const last = index >= list.length;
    // RFC 7845 §4.3-4.5: packet 0 already contains pre_skip samples at the start of the
    // decoded stream, so intermediate page granules are index * frameSamples (NOT preSkip + ...).
    // The final EOS page trims trailing padding at preSkip + totalSamples.
    const granule = last ? Math.max(prevGranule, finalGranule) : index * frameSamples;
    prevGranule = granule;
    pages.push(buildOggPage({ packets: group, headerType: last ? 0x04 : 0x00, granule, serial, sequence: sequence++ }));
  }

  const out = new Uint8Array(pages.reduce((n, p) => n + p.byteLength, 0));
  let offset = 0;
  for (const p of pages) { out.set(p, offset); offset += p.byteLength; }
  return out.buffer;
}

// ---------------------------------------------------------------------------
// WebCodecs encoding
// ---------------------------------------------------------------------------

async function decodePcm(origBuffer) {
  const wav = extractPcmSamplesFromWav(origBuffer);
  if (wav?.samples?.length) return wav;
  const AC = globalThis.AudioContext || globalThis.webkitAudioContext;
  if (!AC) return null;
  const decoder = new AC();
  try {
    const decoded = await decoder.decodeAudioData(origBuffer.slice(0));
    const samples = new Float32Array(decoded.length);
    for (let c = 0; c < decoded.numberOfChannels; c += 1) {
      const channel = decoded.getChannelData(c);
      for (let i = 0; i < samples.length; i += 1) samples[i] += channel[i] / decoded.numberOfChannels;
    }
    return { samples, sampleRate: decoded.sampleRate };
  } finally {
    try { await decoder.close(); } catch { /* ignore */ }
  }
}

function opusEncoderConfig(bitrate) {
  return { codec: "opus", sampleRate: OPUS_RATE, numberOfChannels: 1, bitrate, opus: { frameDuration: 20000 } };
}

function supportsOpus(AudioEncoder, bitrate) {
  if (typeof AudioEncoder !== "function" || typeof globalThis.AudioData !== "function") return false;
  let byBitrate = opusSupportByEncoder.get(AudioEncoder);
  if (!byBitrate) {
    byBitrate = new Map();
    opusSupportByEncoder.set(AudioEncoder, byBitrate);
  }
  const probe = AudioEncoder.isConfigSupported;
  let entry = byBitrate.get(bitrate);
  if (!entry || entry.probe !== probe) {
    const support = Promise.resolve()
      .then(() => probe.call(AudioEncoder, opusEncoderConfig(bitrate)))
      .then(result => Boolean(result?.supported), () => false);
    entry = { probe, support };
    byBitrate.set(bitrate, entry);
  }
  return entry.support;
}

function waitForEncoderDequeue(encoder) {
  return new Promise(resolve => {
    const resume = () => {
      clearTimeout(timer);
      encoder.removeEventListener?.("dequeue", resume);
      resolve();
    };
    const timer = setTimeout(resume, OPUS_DEQUEUE_FALLBACK_MS);
    encoder.addEventListener?.("dequeue", resume, { once: true });
  });
}

async function encodeOpusPackets(samples, sampleRate, bitrate, AudioEncoder, AudioData) {
  const total48 = Math.max(1, Math.round(samples.length * OPUS_RATE / sampleRate));
  // Feed trailing silence >= Opus lookahead pre_skip so the last samples are flushed out
  // of the encoder before EOS and preSkip + total48 fits within packets.length * OPUS_FRAME.
  const frameCount = Math.ceil((total48 + DEFAULT_OPUS_PRESKIP) / OPUS_FRAME);
  const ratio = sampleRate / OPUS_RATE;
  const packets = [];
  let failure = null;
  let preSkip;
  const encoder = new AudioEncoder({
    output(chunk, meta) {
      const data = new Uint8Array(chunk.byteLength);
      chunk.copyTo(data);
      packets.push(data);
      const desc = meta?.decoderConfig?.description;
      if (preSkip === undefined && desc) {
        const d = toBytes(desc);
        if (d && d.byteLength >= 12 && d[0] === 0x4f && d[1] === 0x70) preSkip = d[10] | (d[11] << 8);
      }
    },
    error(error) { failure = error; },
  });
  try {
    encoder.configure(opusEncoderConfig(bitrate));
    const frame = new Float32Array(OPUS_FRAME);
    for (let f = 0; f < frameCount && !failure; f += 1) {
      // Linear-interpolating resampler producing one 48 kHz frame at a time.
      for (let n = 0; n < OPUS_FRAME; n += 1) {
        const pos = (f * OPUS_FRAME + n) * ratio;
        const i0 = Math.floor(pos);
        if (i0 >= samples.length) { frame[n] = 0; continue; }
        const i1 = Math.min(samples.length - 1, i0 + 1);
        const frac = pos - i0;
        frame[n] = samples[i0] * (1 - frac) + samples[i1] * frac;
      }
      const data = new AudioData({
        format: "f32", sampleRate: OPUS_RATE, numberOfFrames: OPUS_FRAME, numberOfChannels: 1,
        timestamp: f * 20000, data: frame,
      });
      try {
        encoder.encode(data);
      } finally {
        data.close();
      }
      while (encoder.encodeQueueSize > MAX_OPUS_ENCODE_QUEUE && !failure && encoder.state !== "closed") {
        await waitForEncoderDequeue(encoder);
      }
    }
    await encoder.flush();
  } finally {
    try { encoder.close(); } catch { /* ignore */ }
  }
  if (failure) throw failure;
  return { packets, preSkip, total48 };
}

function sniffMime(view) {
  if (isOggHeader(view)) return "audio/ogg";
  if (isWebmHeader(view)) return "audio/webm";
  return "audio/wav";
}

/**
 * Encodes mono float PCM directly to storage-ready Ogg/Opus, or returns null on failure.
 * The caller can compare the encoded size against its source bytes.
 * @returns {Promise<{ buffer: ArrayBuffer, mime: string, compressed: true }|null>}
 */
export async function encodePcmForStorage(samples, sampleRate, { bitrate = AUDIO_STORAGE_BITRATE } = {}) {
  if (!samples?.length || !Number.isFinite(sampleRate) || sampleRate <= 0) return null;
  try {
    const { AudioEncoder, AudioData } = globalThis;
    if (!await supportsOpus(AudioEncoder, bitrate)) return null;
    const { packets, preSkip, total48 } = await encodeOpusPackets(samples, sampleRate, bitrate, AudioEncoder, AudioData);
    if (!packets.length) return null;
    const buffer = muxOpusPacketsToOgg(packets, {
      sampleRate: OPUS_RATE, channels: 1, frameSamples: OPUS_FRAME, preSkip: preSkip ?? DEFAULT_OPUS_PRESKIP,
      totalSamples: total48,
    });
    if (buffer.byteLength > 44 && isValidAudioHeader(buffer)) {
      return { buffer, mime: "audio/ogg; codecs=opus", compressed: true };
    }
  } catch {
    // Let the caller keep the original audio.
  }
  return null;
}

/**
 * Compresses audio for IndexedDB storage. Never throws: any failure returns the original bytes.
 * @returns {Promise<{ buffer: ArrayBuffer|null, mime: string, compressed: boolean }>}
 */
export async function encodeAudioForStorage(blob, { bitrate = AUDIO_STORAGE_BITRATE } = {}) {
  if (!blob) return { buffer: null, mime: "audio/wav", compressed: false };
  let origBuffer;
  try {
    origBuffer = blob instanceof ArrayBuffer ? blob : await blob.arrayBuffer();
  } catch {
    return { buffer: null, mime: "audio/wav", compressed: false };
  }
  const declared = typeof blob.type === "string" && blob.type ? blob.type : "";
  const fallback = { buffer: origBuffer, mime: declared || "audio/wav", compressed: false };
  try {
    const head = new Uint8Array(origBuffer, 0, Math.min(12, origBuffer.byteLength));
    if (isValidAudioHeader(head) && !isWavHeader(head)) {
      return { buffer: origBuffer, mime: declared || sniffMime(head), compressed: true };
    }
    if (!await supportsOpus(globalThis.AudioEncoder, bitrate)) return fallback;
    const pcm = await decodePcm(origBuffer);
    if (!pcm) return fallback;
    const encoded = await encodePcmForStorage(pcm.samples, pcm.sampleRate, { bitrate });
    if (encoded && encoded.buffer.byteLength < origBuffer.byteLength) return encoded;
  } catch {
    // fall through to the uncompressed original
  }
  return fallback;
}
