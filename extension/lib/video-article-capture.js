// Multi-channel keyframe capture for video-to-article.
// Channel A: media helper purpose=frames. Channel B0: background cloned tab.
// Channel B1: in-place seek, and only when live interpretation is not running.
// DRM (mediaKeys or a black-only protected signal) is reported, never bypassed.

import { MEDIA_HELPER, ensureMediaHelper, helperRequestInit, probeMediaHelper } from './full-transcript.js';
import { videoIdentity } from './library.js';

const STRUCTURED_NEEDS = new Set(['code', 'slide', 'chart', 'diagram', 'terminal']);
const GAP_OVERRIDE_NEEDS = new Set(['code', 'slide', 'chart', 'diagram']);
const DRM_ERROR = '该视频受版权保护，无法截图';
const HELPER_POLL_MS = 100;
const HELPER_MAX_POLLS = 600;

function lumaOf(r, g, b) {
  return 0.299 * r + 0.587 * g + 0.114 * b;
}

function boxDownsample(luma, width, height, targetW, targetH) {
  const out = new Float32Array(targetW * targetH);
  for (let y = 0; y < targetH; y++) {
    const y0 = Math.floor((y * height) / targetH);
    const y1 = Math.max(y0 + 1, Math.floor(((y + 1) * height) / targetH));
    for (let x = 0; x < targetW; x++) {
      const x0 = Math.floor((x * width) / targetW);
      const x1 = Math.max(x0 + 1, Math.floor(((x + 1) * width) / targetW));
      let sum = 0;
      let count = 0;
      for (let yy = y0; yy < y1 && yy < height; yy++) {
        const row = yy * width;
        for (let xx = x0; xx < x1 && xx < width; xx++) {
          sum += luma[row + xx];
          count++;
        }
      }
      out[y * targetW + x] = count ? sum / count : 0;
    }
  }
  return out;
}

function laplacianStats(gray, width, height) {
  if (width < 3 || height < 3) return { variance: 0, edgeDensity: 0 };
  let sum = 0;
  let sumSq = 0;
  let hot = 0;
  let count = 0;
  for (let y = 1; y < height - 1; y++) {
    for (let x = 1; x < width - 1; x++) {
      const index = y * width + x;
      const value = gray[index - width] + gray[index - 1] - 4 * gray[index] + gray[index + 1] + gray[index + width];
      sum += value;
      sumSq += value * value;
      if (Math.abs(value) > 24) hot++;
      count++;
    }
  }
  if (!count) return { variance: 0, edgeDensity: 0 };
  const mean = sum / count;
  return { variance: Math.max(0, sumSq / count - mean * mean), edgeDensity: hot / count };
}

function laplacianVariance(gray, width, height) {
  return laplacianStats(gray, width, height).variance;
}

function structureRatioOf(gray, width, height) {
  const tiles = 8;
  let hot = 0;
  for (let ty = 0; ty < tiles; ty++) {
    const y0 = Math.floor((ty * height) / tiles);
    const y1 = Math.max(y0 + 1, Math.floor(((ty + 1) * height) / tiles));
    for (let tx = 0; tx < tiles; tx++) {
      const x0 = Math.floor((tx * width) / tiles);
      const x1 = Math.max(x0 + 1, Math.floor(((tx + 1) * width) / tiles));
      const tileW = x1 - x0;
      const tileH = y1 - y0;
      if (tileW < 3 || tileH < 3) continue;
      const tile = new Float32Array(tileW * tileH);
      for (let yy = y0; yy < y1; yy++) {
        const row = yy * width;
        for (let xx = x0; xx < x1; xx++) tile[(yy - y0) * tileW + (xx - x0)] = gray[row + xx];
      }
      if (laplacianVariance(tile, tileW, tileH) >= 12) hot++;
    }
  }
  return hot / (tiles * tiles);
}

function sharpSize(width, height) {
  const maxSide = 64;
  if (width <= maxSide && height <= maxSide) return [width, height];
  if (width >= height) return [maxSide, Math.max(3, Math.round((height * maxSide) / width))];
  return [Math.max(3, Math.round((width * maxSide) / height)), maxSide];
}

export function analyzeFrameRgba(rgba, width, height) {
  const w = Math.max(0, width | 0);
  const h = Math.max(0, height | 0);
  const count = w * h;
  const luma = new Float32Array(count);
  let sum = 0;
  let sumSq = 0;
  let dark = 0;
  let bright = 0;
  for (let i = 0, pixel = 0; i < count; i++, pixel += 4) {
    const y = lumaOf(rgba?.[pixel] || 0, rgba?.[pixel + 1] || 0, rgba?.[pixel + 2] || 0);
    luma[i] = y;
    sum += y;
    sumSq += y * y;
    if (y < 16) dark++;
    else if (y > 240) bright++;
  }
  const meanLuma = count ? sum / count : 0;
  const stdLuma = count ? Math.sqrt(Math.max(0, sumSq / count - meanLuma * meanLuma)) : 0;
  const darkRatio = count ? dark / count : 0;
  const brightRatio = count ? bright / count : 0;
  const [sharpW, sharpH] = count ? sharpSize(w, h) : [0, 0];
  const sharpGray = count ? boxDownsample(luma, w, h, sharpW, sharpH) : null;
  const stats = sharpGray ? laplacianStats(sharpGray, sharpW, sharpH) : { variance: 0, edgeDensity: 0 };
  const sharpness = stats.variance;
  const edgeDensity = stats.edgeDensity;
  const structureRatio = sharpGray ? structureRatioOf(sharpGray, sharpW, sharpH) : 0;
  const isBlackOrBlank = stdLuma < 8 && (darkRatio > 0.88 || brightRatio > 0.88);
  const isBlurry = !isBlackOrBlank && sharpness < 12;
  const dHash64 = count ? differenceHash(luma, w, h) : 0n;
  const blockGrid = count ? Array.from(boxDownsample(luma, w, h, 8, 8)) : Array(64).fill(0);
  return {
    meanLuma,
    lumaMean: meanLuma,
    stdLuma,
    darkRatio,
    brightRatio,
    sharpness,
    edgeDensity,
    structureRatio,
    isBlackOrBlank,
    isBlurry,
    dHash64,
    blockGrid,
  };
}

function differenceHash(luma, width, height) {
  const cols = 9;
  const rows = 8;
  const small = boxDownsample(luma, width, height, cols, rows);
  let hash = 0n;
  for (let y = 0; y < rows; y++) {
    for (let x = 0; x < cols - 1; x++) {
      const left = small[y * cols + x];
      const right = small[y * cols + x + 1];
      hash = (hash << 1n) | (left > right ? 1n : 0n);
    }
  }
  return hash;
}

function asHash(value) {
  if (typeof value === 'bigint') return value;
  if (typeof value === 'number' && Number.isFinite(value)) return BigInt(Math.trunc(value));
  if (typeof value === 'string' && value.trim()) {
    const text = value.trim();
    try {
      if (/^0x[0-9a-f]+$/i.test(text)) return BigInt(text);
      if (/^[0-9a-f]{16}$/i.test(text)) return BigInt(`0x${text}`);
      return BigInt(text);
    } catch { return null; }
  }
  return null;
}

function hashToHex(value) {
  const hash = asHash(value);
  if (hash == null) return null;
  return (hash & ((1n << 64n) - 1n)).toString(16).padStart(16, '0');
}

export function hammingDistance64(a, b) {
  const left = asHash(a);
  const right = asHash(b);
  if (left == null || right == null) return 64;
  let bits = (left ^ right) & ((1n << 64n) - 1n);
  let distance = 0;
  while (bits) {
    distance += Number(bits & 1n);
    bits >>= 1n;
  }
  return distance;
}

export function blockDiffRatio(gridA, gridB, threshold = 10) {
  if (!gridA || !gridB || !gridA.length || !gridB.length) return 1;
  const cells = 64;
  const n = Math.min(cells, gridA.length, gridB.length);
  let different = 0;
  for (let i = 0; i < n; i++) {
    if (Math.abs(Number(gridA[i]) - Number(gridB[i])) > threshold) different++;
  }
  return different / cells;
}

export function isDuplicateFrame(prevMeta, nextMeta, { visualNeed = 'demo' } = {}) {
  const need = visualNeed || nextMeta?.visualNeed || prevMeta?.visualNeed || 'demo';
  if (STRUCTURED_NEEDS.has(need)) return blockDiffRatio(prevMeta?.blockGrid, nextMeta?.blockGrid) < 0.03;
  return hammingDistance64(prevMeta?.dHash64, nextMeta?.dHash64) <= 6;
}

function candidateView(raw, index) {
  const nested = raw?.analysis || raw?.meta || {};
  const pick = (key) => (raw?.[key] !== undefined ? raw[key] : nested[key]);
  const tSec = Number(raw?.tSec ?? raw?.t ?? raw?.targetSec ?? 0);
  return {
    raw,
    index,
    ok: raw?.ok !== false,
    tSec: Number.isFinite(tSec) ? tSec : 0,
    visualNeed: raw?.visualNeed || nested.visualNeed || 'demo',
    isBlackOrBlank: Boolean(pick('isBlackOrBlank')),
    isBlurry: Boolean(pick('isBlurry')),
    sharpness: Number(pick('sharpness')) || 0,
    dHash64: pick('dHash64'),
    blockGrid: pick('blockGrid'),
    windowId: raw?.windowId ?? raw?.window ?? nested.windowId ?? null,
  };
}

function groupCandidates(views) {
  const groups = new Map();
  for (const view of views) {
    const key = view.windowId != null && view.windowId !== '' ? `w:${view.windowId}` : `solo:${view.index}`;
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(view);
  }
  return [...groups.values()];
}

function selectWindow(views) {
  const explicit = views.some((view) => view.windowId != null && view.windowId !== '');
  const usable = views.filter((view) => view.ok && !view.isBlackOrBlank);
  const crisp = usable.filter((view) => !view.isBlurry);
  if (crisp.length) return crisp;
  // A whole soft window still contributes its sharpest non-blank frame.
  // Lone blurry samples are dropped; they are not a window that needs a representative.
  if (!explicit || !usable.length) return [];
  let best = usable[0];
  for (const view of usable) {
    if (view.sharpness > best.sharpness) best = view;
  }
  return [best];
}

function capChronological(views, maxFrames) {
  if (views.length <= maxFrames) return views;
  const ranked = views.map((view, order) => ({ view, order, score: view.sharpness }));
  ranked.sort((a, b) => b.score - a.score || a.order - b.order);
  return ranked.slice(0, maxFrames).map((item) => item.view).sort((a, b) => a.tSec - b.tSec || a.index - b.index);
}

export function selectBestFrames(candidates, { maxFrames = 10, minGapSec = 15 } = {}) {
  const limit = Math.max(0, maxFrames | 0);
  if (!limit || !Array.isArray(candidates) || !candidates.length) return [];
  const views = candidates.map(candidateView);
  const chosen = groupCandidates(views).flatMap(selectWindow);
  chosen.sort((a, b) => a.tSec - b.tSec || a.index - b.index);
  const kept = [];
  for (const view of chosen) {
    if (kept.some((prev) => isDuplicateFrame(prev, view, { visualNeed: view.visualNeed }))) continue;
    const prev = kept[kept.length - 1];
    if (prev) {
      const gap = view.tSec - prev.tSec;
      const override = GAP_OVERRIDE_NEEDS.has(view.visualNeed) && blockDiffRatio(prev.blockGrid, view.blockGrid) >= 0.08;
      if (gap < minGapSec && !override) continue;
    }
    kept.push(view);
  }
  return capChronological(kept, limit).map((view) => view.raw);
}

function throwIfAborted(signal) {
  if (!signal?.aborted) return;
  const reason = signal.reason;
  if (reason instanceof Error) throw reason;
  throw new DOMException('Aborted', 'AbortError');
}

function isAbortError(error, signal) {
  return error?.name === 'AbortError' || signal?.aborted === true;
}

function sleep(ms, signal) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(signal.reason instanceof Error ? signal.reason : new DOMException('Aborted', 'AbortError'));
      return;
    }
    const timer = setTimeout(finish, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal.reason instanceof Error ? signal.reason : new DOMException('Aborted', 'AbortError'));
    };
    function finish() {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

async function readJson(response) {
  return response.json().catch(() => ({}));
}

function secKey(value) {
  const number = Number(value);
  return Number.isFinite(number) ? Math.round(number * 1000) / 1000 : null;
}

function cloneFrameBlob(blob) {
  if (typeof Uint8Array !== 'undefined' && blob instanceof Uint8Array) return blob.slice();
  if (typeof ArrayBuffer !== 'undefined' && blob instanceof ArrayBuffer) return blob.slice(0);
  if (typeof Blob !== 'undefined' && blob instanceof Blob) return blob.slice(0, blob.size, blob.type);
  return blob;
}

// The helper keeps one frame per timestamp. Callers still ask for every figure, including duplicates.
export function expandCompactedFrames(frames, requests) {
  const list = Array.isArray(frames) ? frames : [];
  const wanted = Array.isArray(requests) ? requests : [];
  if (!wanted.length) return list;
  const aligned = list.length === wanted.length && list.every((frame, index) => {
    const frameIndex = Number.isInteger(frame?.index) ? frame.index : index;
    if (frameIndex !== index) return false;
    if (frame?.requestedSec == null) return true;
    const requested = secKey(frame.requestedSec);
    const target = secKey(wanted[index]?.targetSec);
    return requested == null || target == null || requested === target;
  });
  if (aligned) return list;
  const byTime = new Map();
  for (const frame of list) {
    const key = secKey(frame?.requestedSec ?? frame?.tSec);
    if (key == null || byTime.has(key)) continue;
    byTime.set(key, frame);
  }
  if (!byTime.size) return list;
  const used = new Set();
  return wanted.map((request, index) => {
    const key = secKey(request?.targetSec);
    const found = key == null ? null : byTime.get(key);
    if (!found) return { index, ok: false, tSec: Number(request?.targetSec), error: 'frame-failed' };
    const blob = found.blob && used.has(key) ? cloneFrameBlob(found.blob) : found.blob;
    used.add(key);
    const actual = Number(found.tSec);
    return {
      ...found,
      index,
      blob,
      tSec: Number.isFinite(actual) ? actual : Number(request?.targetSec),
    };
  });
}

function expandFramesToTimestamps(frames, times) {
  return expandCompactedFrames(frames, (times || []).map((targetSec) => ({ targetSec })));
}

const ZIGZAG = [
  0, 1, 8, 16, 9, 2, 3, 10, 17, 24, 32, 25, 18, 11, 4, 5,
  12, 19, 26, 33, 40, 48, 41, 34, 27, 20, 13, 6, 7, 14, 21, 28,
  35, 42, 49, 56, 57, 50, 43, 36, 29, 22, 15, 23, 30, 37, 44, 51,
  58, 59, 52, 45, 38, 31, 39, 46, 53, 60, 61, 54, 47, 55, 62, 63,
];

function buildHuffman(counts, symbols) {
  const minCode = new Array(17).fill(0);
  const maxCode = new Array(17).fill(-1);
  const valPtr = new Array(17).fill(0);
  let code = 0;
  let si = 0;
  for (let len = 1; len <= 16; len += 1) {
    valPtr[len] = si;
    minCode[len] = code;
    const count = counts[len - 1] || 0;
    si += count;
    if (count) maxCode[len] = code + count - 1;
    code = (code + count) << 1;
  }
  return { symbols, minCode, maxCode, valPtr };
}

function idct(block) {
  const out = new Float64Array(64);
  for (let y = 0; y < 8; y += 1) {
    for (let x = 0; x < 8; x += 1) {
      let sum = 0;
      for (let v = 0; v < 8; v += 1) {
        const cv = v ? 1 : 0.7071067811865476;
        const cosY = Math.cos(((2 * y + 1) * v * Math.PI) / 16);
        for (let u = 0; u < 8; u += 1) {
          const cu = u ? 1 : 0.7071067811865476;
          sum += cu * cv * block[v * 8 + u] * Math.cos(((2 * x + 1) * u * Math.PI) / 16) * cosY;
        }
      }
      out[y * 8 + x] = sum / 4;
    }
  }
  return out;
}

function decodeJpegRgba(bytes) {
  if (!bytes || bytes.length < 4 || bytes[0] !== 0xff || bytes[1] !== 0xd8) return null;
  const quant = [null, null, null, null];
  const huffDC = [null, null, null, null];
  const huffAC = [null, null, null, null];
  let width = 0;
  let height = 0;
  let frame = [];
  let i = 2;
  const read16 = () => {
    const value = (bytes[i] << 8) | bytes[i + 1];
    i += 2;
    return value;
  };
  while (i < bytes.length) {
    if (bytes[i] !== 0xff) return null;
    while (i < bytes.length && bytes[i] === 0xff) i += 1;
    if (i >= bytes.length) return null;
    const marker = bytes[i];
    i += 1;
    if (marker === 0xd9) return null;
    if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) continue;
    if (i + 2 > bytes.length) return null;
    const length = read16();
    const start = i;
    const end = start + length - 2;
    if (end > bytes.length) return null;
    if (marker === 0xdb) {
      let p = start;
      while (p < end) {
        const info = bytes[p];
        p += 1;
        const id = info & 0x0f;
        const precision = info >> 4;
        const table = new Float64Array(64);
        if (precision === 0) {
          for (let k = 0; k < 64; k += 1) table[ZIGZAG[k]] = bytes[p + k];
          p += 64;
        } else {
          for (let k = 0; k < 64; k += 1) table[ZIGZAG[k]] = (bytes[p + k * 2] << 8) | bytes[p + k * 2 + 1];
          p += 128;
        }
        quant[id] = table;
      }
    } else if (marker === 0xc4) {
      let p = start;
      while (p < end) {
        const info = bytes[p];
        p += 1;
        const counts = Array.from(bytes.subarray(p, p + 16));
        p += 16;
        const total = counts.reduce((sum, n) => sum + n, 0);
        const symbols = Array.from(bytes.subarray(p, p + total));
        p += total;
        const table = buildHuffman(counts, symbols);
        if (info >> 4) huffAC[info & 0x0f] = table;
        else huffDC[info & 0x0f] = table;
      }
    } else if (marker === 0xc0) {
      height = (bytes[start + 1] << 8) | bytes[start + 2];
      width = (bytes[start + 3] << 8) | bytes[start + 4];
      const count = bytes[start + 5];
      frame = [];
      let p = start + 6;
      for (let c = 0; c < count; c += 1) {
        const samp = bytes[p + 1];
        frame.push({ id: bytes[p], h: samp >> 4, v: samp & 0x0f, qid: bytes[p + 2], pred: 0 });
        p += 3;
      }
    } else if (marker === 0xda) {
      const ns = bytes[start];
      const scan = [];
      let p = start + 1;
      for (let c = 0; c < ns; c += 1) {
        const id = bytes[p];
        const sel = bytes[p + 1];
        const comp = frame.find((item) => item.id === id);
        if (!comp) return null;
        scan.push({
          comp,
          dc: huffDC[sel >> 4],
          ac: huffAC[sel & 0x0f],
          quant: quant[comp.qid],
        });
        p += 2;
      }
      return paintScan(bytes, end, width, height, scan);
    }
    i = end;
  }
  return null;
}

function paintScan(bytes, offset, width, height, scan) {
  let pos = offset;
  let bitBuf = 0;
  let bitCount = 0;
  function readBit() {
    if (bitCount === 0) {
      if (pos >= bytes.length) return 0;
      let value = bytes[pos];
      pos += 1;
      if (value === 0xff) {
        if (pos >= bytes.length) return 0;
        const next = bytes[pos];
        pos += 1;
        if (next !== 0x00) return 0;
      }
      bitBuf = value;
      bitCount = 8;
    }
    bitCount -= 1;
    return (bitBuf >> bitCount) & 1;
  }
  function receive(len) {
    let value = 0;
    for (let n = 0; n < len; n += 1) value = (value << 1) | readBit();
    return value;
  }
  function extend(value, len) {
    if (!len) return 0;
    if (value < (1 << (len - 1))) return value + ((-1) << len) + 1;
    return value;
  }
  function decodeSymbol(table) {
    if (!table) return 0;
    let code = 0;
    for (let len = 1; len <= 16; len += 1) {
      code = (code << 1) | readBit();
      if (code <= table.maxCode[len]) return table.symbols[table.valPtr[len] + code - table.minCode[len]];
    }
    return 0;
  }
  function decodeBlock(item) {
    const quant = item.quant;
    const coef = new Float64Array(64);
    const dcCat = decodeSymbol(item.dc);
    item.comp.pred += extend(receive(dcCat), dcCat);
    coef[0] = item.comp.pred * (quant ? quant[0] : 1);
    let k = 1;
    while (k < 64) {
      const symbol = decodeSymbol(item.ac);
      if (!symbol) break;
      const run = symbol >> 4;
      const size = symbol & 0x0f;
      if (!size) { k += 16; continue; }
      k += run;
      if (k >= 64) break;
      const slot = ZIGZAG[k];
      coef[slot] = extend(receive(size), size) * (quant ? quant[slot] : 1);
      k += 1;
    }
    return idct(coef);
  }

  const maxH = Math.max(...scan.map((item) => item.comp.h));
  const maxV = Math.max(...scan.map((item) => item.comp.v));
  const mcuCols = Math.ceil(width / (maxH * 8));
  const mcuRows = Math.ceil(height / (maxV * 8));
  for (const item of scan) {
    item.pixels = new Float64Array(mcuCols * item.comp.h * 8 * mcuRows * item.comp.v * 8);
    item.stride = mcuCols * item.comp.h * 8;
  }
  for (let my = 0; my < mcuRows; my += 1) {
    for (let mx = 0; mx < mcuCols; mx += 1) {
      for (const item of scan) {
        for (let by = 0; by < item.comp.v; by += 1) {
          for (let bx = 0; bx < item.comp.h; bx += 1) {
            const block = decodeBlock(item);
            const ox = (mx * item.comp.h + bx) * 8;
            const oy = (my * item.comp.v + by) * 8;
            for (let y = 0; y < 8; y += 1) {
              const row = (oy + y) * item.stride + ox;
              for (let x = 0; x < 8; x += 1) item.pixels[row + x] = block[y * 8 + x];
            }
          }
        }
      }
    }
  }
  const rgba = new Uint8ClampedArray(width * height * 4);
  const yItem = scan[0];
  const cbItem = scan[1] || null;
  const crItem = scan[2] || null;
  const sample = (item, x, y) => {
    const cw = mcuCols * item.comp.h * 8;
    const ch = mcuRows * item.comp.v * 8;
    const sx = Math.min(cw - 1, Math.max(0, Math.floor((x * cw) / width)));
    const sy = Math.min(ch - 1, Math.max(0, Math.floor((y * ch) / height)));
    return item.pixels[sy * item.stride + sx];
  };
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const Y = sample(yItem, x, y) + 128;
      const Cb = cbItem ? sample(cbItem, x, y) : 0;
      const Cr = crItem ? sample(crItem, x, y) : 0;
      const r = Y + 1.402 * Cr;
      const g = Y - 0.344136 * Cb - 0.714136 * Cr;
      const b = Y + 1.772 * Cb;
      const o = (y * width + x) * 4;
      rgba[o] = Math.max(0, Math.min(255, Math.round(r)));
      rgba[o + 1] = Math.max(0, Math.min(255, Math.round(g)));
      rgba[o + 2] = Math.max(0, Math.min(255, Math.round(b)));
      rgba[o + 3] = 255;
    }
  }
  return { width, height, rgba };
}


async function bytesOfBlob(blob) {
  if (!blob) return null;
  if (blob instanceof Uint8Array) return blob;
  if (typeof blob.arrayBuffer === 'function') return new Uint8Array(await blob.arrayBuffer());
  return null;
}

async function decodeImageViaCreateImageBitmap(blob) {
  if (typeof createImageBitmap !== 'function') return null;
  let bitmap = null;
  try {
    bitmap = await createImageBitmap(blob);
    const srcW = bitmap.width || 0;
    const srcH = bitmap.height || 0;
    if (srcW <= 0 || srcH <= 0) return null;
    const scale = Math.min(1, 64 / Math.max(srcW, srcH));
    const width = Math.max(1, Math.round(srcW * scale));
    const height = Math.max(1, Math.round(srcH * scale));
    let canvas = null;
    if (typeof OffscreenCanvas === 'function') {
      canvas = new OffscreenCanvas(width, height);
    } else if (typeof document !== 'undefined' && typeof document.createElement === 'function') {
      canvas = document.createElement('canvas');
      canvas.width = width;
      canvas.height = height;
    }
    const ctx = canvas?.getContext?.('2d', { willReadFrequently: true }) || canvas?.getContext?.('2d');
    if (!ctx) return null;
    ctx.drawImage(bitmap, 0, 0, width, height);
    const img = ctx.getImageData(0, 0, width, height);
    return { width, height, rgba: img.data };
  } catch {
    return null;
  } finally {
    bitmap?.close?.();
  }
}

async function decodeImageViaFfmpegPipe(bytes) {
  if (typeof process === 'undefined' || !process?.versions?.node) return null;
  try {
    const mod = 'node:' + 'child_process';
    const { execFileSync } = await import(mod);
    const raw = execFileSync(
      'ffmpeg',
      ['-nostdin', '-v', 'error', '-i', 'pipe:0', '-vf', 'scale=32:18,format=gray', '-f', 'rawvideo', 'pipe:1'],
      { input: Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength), timeout: 5000, maxBuffer: 64 * 1024, stdio: ['pipe', 'pipe', 'pipe'] },
    );
    if (!raw || raw.length < 32 * 18) return null;
    const width = 32;
    const height = 18;
    const rgba = new Uint8ClampedArray(width * height * 4);
    for (let i = 0; i < width * height; i += 1) {
      const v = raw[i];
      const o = i * 4;
      rgba[o] = v;
      rgba[o + 1] = v;
      rgba[o + 2] = v;
      rgba[o + 3] = 255;
    }
    return { width, height, rgba };
  } catch {
    return null;
  }
}

async function decodeImageRgba(blob, decodeImageImpl) {
  if (typeof decodeImageImpl === 'function') {
    try {
      const custom = await decodeImageImpl(blob);
      if (custom?.rgba && custom.width > 0 && custom.height > 0) return custom;
    } catch { /* fall through */ }
  }
  const fromBitmap = await decodeImageViaCreateImageBitmap(blob);
  if (fromBitmap) return fromBitmap;
  const bytes = await bytesOfBlob(blob);
  if (!bytes || bytes.length < 4) return null;
  if (bytes[0] === 0xff && bytes[1] === 0xd8) {
    return decodeJpegRgba(bytes);
  }
  const isWebp = bytes.length >= 12
    && bytes[0] === 0x52 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x46
    && bytes[8] === 0x57 && bytes[9] === 0x45 && bytes[10] === 0x42 && bytes[11] === 0x50;
  const isPng = bytes.length >= 8
    && bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47;
  if (isWebp || isPng) {
    return decodeImageViaFfmpegPipe(bytes);
  }
  return null;
}

const HELPER_METRIC_KEYS = [
  'sharpness', 'edgeDensity', 'structureRatio', 'isBlurry', 'lumaMean', 'darkRatio', 'brightRatio', 'dHash64', 'blockGrid',
];

function mergeFrameMetrics(frame, analysis) {
  if (!analysis) return { ...frame };
  const patch = {};
  for (const key of HELPER_METRIC_KEYS) {
    if (frame?.[key] !== undefined && frame?.[key] !== null) continue;
    if (key === 'dHash64') patch.dHash64 = hashToHex(analysis.dHash64);
    else if (key === 'lumaMean') patch.lumaMean = analysis.lumaMean ?? analysis.meanLuma;
    else patch[key] = analysis[key];
  }
  if (frame?.isBlackOrBlank === undefined) patch.isBlackOrBlank = false;
  return { ...frame, ...patch };
}

async function rejectBlankHelperFrames(frames, { decodeImageImpl } = {}) {
  const out = [];
  for (const frame of frames || []) {
    if (frame?.blank === true || frame?.isBlackOrBlank === true) {
      out.push({ ...frame, ok: false, blank: true, isBlackOrBlank: true, blob: undefined, error: frame.error || 'blank-frame' });
      continue;
    }
    if (!frame?.blob) {
      out.push(frame);
      continue;
    }
    let decoded = null;
    try {
      decoded = await decodeImageRgba(frame.blob, decodeImageImpl);
    } catch {
      decoded = null;
    }
    if (!decoded) {
      out.push(frame);
      continue;
    }
    const analysis = analyzeFrameRgba(decoded.rgba, decoded.width, decoded.height);
    if (analysis.isBlackOrBlank) {
      out.push({ ...frame, ...analysis, dHash64: frame.dHash64 ?? hashToHex(analysis.dHash64), ok: false, blank: true, isBlackOrBlank: true, blob: undefined, error: frame.error || 'blank-frame' });
    } else {
      out.push(mergeFrameMetrics(frame, analysis));
    }
  }
  return out;
}

async function materializeHelperFrames(jobId, described, { width, format, fetchImpl, signal, times = [] } = {}) {
  const frames = [];
  const list = Array.isArray(described) ? described : [];
  for (let index = 0; index < list.length; index += 1) {
    if (signal) throwIfAborted(signal);
    const describedFrame = list[index] || {};
    const frameIndex = Number.isInteger(describedFrame.index) ? describedFrame.index : index;
    const requestedRaw = Number(describedFrame.requestedSec ?? describedFrame.t ?? describedFrame.tSec ?? times[frameIndex] ?? times[index]);
    const actualSec = Number(describedFrame.actualSec);
    const tSec = Number.isFinite(actualSec) ? actualSec : requestedRaw;
    const requestedSec = Number.isFinite(requestedRaw) ? requestedRaw : tSec;
    if (describedFrame.ok === false) {
      frames.push({ index: frameIndex, ok: false, tSec, requestedSec, error: describedFrame.error || 'frame-failed' });
      continue;
    }
    const frameResponse = await fetchImpl(`${MEDIA_HELPER}/jobs/${jobId}/frame/${frameIndex}`, helperRequestInit({
      method: 'GET',
      ...(signal ? { signal } : {}),
    }));
    if (signal) throwIfAborted(signal);
    if (!frameResponse?.ok) {
      const body = await readJson(frameResponse);
      frames.push({ index: frameIndex, ok: false, tSec, requestedSec, error: body.error || `frame ${frameResponse?.status || 0}` });
      continue;
    }
    const blob = await frameResponse.blob();
    const metrics = {};
    for (const key of [...HELPER_METRIC_KEYS, 'isBlackOrBlank', 'settledOffsetSec', 'timestampSec']) {
      if (describedFrame[key] !== undefined) metrics[key] = describedFrame[key];
    }
    frames.push({
      index: frameIndex,
      ok: true,
      tSec,
      requestedSec,
      blob,
      mime: blob.type || describedFrame.mime || `image/${format}`,
      width: describedFrame.width || width,
      height: describedFrame.height || null,
      ...metrics,
    });
  }
  return frames;
}

function alignedHelperShotPlan(timestamps, windows) {
  const times = [];
  const aligned = [];
  const rawTimes = Array.isArray(timestamps) ? timestamps : [];
  const rawWindows = Array.isArray(windows) ? windows : [];
  for (let index = 0; index < rawTimes.length; index += 1) {
    const value = Number(rawTimes[index]);
    if (!Number.isFinite(value)) continue;
    times.push(value);
    const win = rawWindows[index];
    aligned.push(win && typeof win === 'object' ? win : {});
  }
  return { times, windows: aligned };
}

function helperWindowPayload(windows, times) {
  if (!Array.isArray(windows) || !windows.length || !Array.isArray(times) || !times.length) return null;
  const normalized = times.map((targetSec, index) => {
    const win = windows[index] && typeof windows[index] === 'object' ? windows[index] : {};
    const start = Number(win.windowStartSec ?? win.start);
    const end = Number(win.windowEndSec ?? win.end);
    const item = { targetSec: Number.isFinite(Number(win.targetSec)) ? Number(win.targetSec) : targetSec };
    if (Number.isFinite(start)) item.windowStartSec = start;
    if (Number.isFinite(end)) item.windowEndSec = end;
    if (typeof win.visualNeed === 'string' && win.visualNeed) item.visualNeed = win.visualNeed;
    if (typeof win.label === 'string' && win.label) item.label = win.label;
    if (win.exact === true) item.exact = true;
    return item;
  });
  const bounded = normalized.some((item) => item.exact === true || Number.isFinite(item.windowStartSec) || Number.isFinite(item.windowEndSec));
  return bounded ? normalized : null;
}

export async function captureFramesViaMediaHelper({
  url,
  mediaUrl,
  timestamps,
  width = 1280,
  quality = 82,
  format = 'webp',
  windows,
  signal,
  onProgress,
  fetchImpl = fetch,
  ensureHelperImpl,
  probeHelperImpl,
} = {}) {
  const shotPlan = alignedHelperShotPlan(timestamps, windows);
  const times = shotPlan.times;
  if (!times.length) return { ok: false, fallbackReason: 'no-timestamps', frames: [] };
  const probeWith = () => (probeHelperImpl ? probeHelperImpl({ fetchImpl }) : probeMediaHelper({ fetchImpl }));
  const ensureWith = () => (ensureHelperImpl ? ensureHelperImpl({ fetchImpl, signal }) : ensureMediaHelper({ fetchImpl, signal }));
  let probe = await probeWith();
  if (!probe?.ok) {
    const ensured = await ensureWith();
    if (!ensured?.ok) return { ok: false, fallbackReason: 'helper-unavailable', frames: [] };
    probe = await probeWith();
  }
  if (!probe?.ok || probe.data?.frames !== true) return { ok: false, fallbackReason: 'helper-unavailable', frames: [] };
  const framesVersion = Number(probe.data?.framesVersion);
  const postedWindows = framesVersion >= 2 ? helperWindowPayload(shotPlan.windows, times) : null;

  let jobId = '';
  try {
    throwIfAborted(signal);
    const createdResponse = await fetchImpl(`${MEDIA_HELPER}/jobs`, helperRequestInit({
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        url,
        mediaUrl,
        purpose: 'frames',
        timestamps: times,
        width,
        quality,
        format,
        ...(postedWindows ? { windows: postedWindows } : {}),
      }),
      signal,
    }));
    throwIfAborted(signal);
    if (!createdResponse?.ok) {
      const body = await readJson(createdResponse);
      return { ok: false, fallbackReason: 'helper-error', error: body.error || `媒体服务错误 ${createdResponse?.status || 0}`, frames: [] };
    }
    const created = await readJson(createdResponse);
    jobId = created.id || '';
    if (!jobId) return { ok: false, fallbackReason: 'helper-error', error: 'missing-job-id', frames: [] };

    let job = null;
    for (let poll = 0; poll < HELPER_MAX_POLLS; poll++) {
      throwIfAborted(signal);
      const response = await fetchImpl(`${MEDIA_HELPER}/jobs/${jobId}`, helperRequestInit({ method: 'GET', signal }));
      throwIfAborted(signal);
      if (!response?.ok) {
        const body = await readJson(response);
        return { ok: false, fallbackReason: 'helper-error', error: body.error || `媒体服务错误 ${response?.status || 0}`, frames: [] };
      }
      job = await readJson(response);
      const progress = job.framesProgress && typeof job.framesProgress === 'object' ? job.framesProgress : null;
      const total = Number(progress?.total ?? job.total) || times.length;
      const completedRaw = progress?.completed ?? progress?.done ?? job.completed;
      const completed = Number.isFinite(Number(completedRaw))
        ? Number(completedRaw)
        : (Array.isArray(job.frames) ? job.frames.length : 0);
      onProgress?.({ channel: 'media-helper', completed, total });
      const status = String(job.status || '');
      if (status === 'error' || status === 'failed') {
        return { ok: false, fallbackReason: 'helper-error', error: job.error || '关键帧提取失败', frames: [] };
      }
      if (status === 'ready' || status === 'done') break;
      await sleep(HELPER_POLL_MS, signal);
    }
    if (!job || (job.status !== 'ready' && job.status !== 'done')) {
      return { ok: false, fallbackReason: 'helper-error', error: '关键帧提取超时', frames: [] };
    }

    const described = Array.isArray(job.frames) && job.frames.length
      ? job.frames
      : times.map((tSec, index) => ({ index, ok: true, t: tSec }));
    const frames = await materializeHelperFrames(jobId, described, { width, format, fetchImpl, signal, times });
    const payload = { ok: true, channel: 'media-helper', duration: job.duration, frames: expandFramesToTimestamps(frames, times) };
    if (Array.isArray(job.discovered)) payload.discovered = job.discovered;
    return payload;
  } catch (error) {
    if (isAbortError(error, signal) && jobId) {
      try {
        const response = await fetchImpl(`${MEDIA_HELPER}/jobs/${jobId}`, helperRequestInit({ method: 'GET' }));
        const snapshot = response?.ok ? await readJson(response) : null;
        const ready = Array.isArray(snapshot?.frames) ? snapshot.frames.filter((frame) => frame?.ok !== false) : [];
        if (ready.length) {
          const salvaged = await materializeHelperFrames(jobId, ready, { width, format, fetchImpl, times });
          if (salvaged.some((frame) => frame?.blob)) {
            return {
              ok: true,
              aborted: true,
              channel: 'media-helper',
              duration: snapshot?.duration,
              frames: expandFramesToTimestamps(salvaged, times),
            };
          }
        }
      } catch {
        // The cancel still deletes the job below. A failed salvage leaves nothing to cache.
      }
    }
    if (isAbortError(error, signal)) throw error?.name === 'AbortError' ? error : new DOMException('Aborted', 'AbortError');
    return { ok: false, fallbackReason: 'helper-error', error: String(error?.message || error), frames: [] };
  } finally {
    if (jobId) {
      await fetchImpl(`${MEDIA_HELPER}/jobs/${jobId}`, helperRequestInit({
        method: 'DELETE',
        signal: AbortSignal.timeout(5000),
      })).catch(() => {});
    }
  }
}

function dataUrlToBlob(dataUrl) {
  const source = String(dataUrl || '');
  const comma = source.indexOf(',');
  if (comma < 0) throw new Error('bad-data-url');
  const meta = source.slice(0, comma);
  const payload = source.slice(comma + 1);
  const mime = /^data:([^;,]+)/.exec(meta)?.[1] || 'application/octet-stream';
  const binary = atob(payload);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i) & 255;
  return new Blob([bytes], { type: mime });
}

function browserFormat(format) {
  const value = String(format || 'image/webp');
  return value.includes('/') ? value : `image/${value}`;
}

function browserQuality(quality) {
  const value = Number(quality);
  if (!Number.isFinite(value)) return 0.82;
  return value > 1 ? Math.min(1, value / 100) : value;
}

// Injected into the tab. Must stay self-contained: Chrome serializes this function alone.
export async function videoArticlePageTask(request = {}) {
  const drmMessage = '该视频受版权保护，无法截图';
  const mode = request.mode || 'capture';
  if (typeof document === 'undefined') return { ok: false, error: 'no-document' };

  const pickVideo = () => {
    const nodes = document.querySelectorAll ? [...document.querySelectorAll('video')] : [];
    if (!nodes.length) return null;
    const marked = globalThis.__plSelectedPlayer;
    if (marked && marked.isConnected !== false && nodes.includes(marked)) return marked;
    const stored = globalThis.__plVideoIndex;
    if (Number.isInteger(stored) && nodes[stored]) return nodes[stored];
    const score = (el) => {
      const w = el.offsetWidth || el.videoWidth || 0;
      const h = el.offsetHeight || el.videoHeight || 0;
      const cls = String(el.className || '');
      const dur = Number.isFinite(el.duration) ? el.duration : 0;
      let s = Math.min((w * h) / 800, 500);
      if (/html5-main-video/.test(cls)) s += 900;
      if (/video-stream/.test(cls)) s += 200;
      if (typeof el.closest === 'function' && el.closest('#movie_player, .html5-video-player, .bpx-player-container, .bilibili-player, .xgplayer, .jwplayer')) s += 250;
      if (!el.paused && !el.ended) s += 320;
      if ((el.currentTime || 0) > 0.4) s += 120;
      if (dur >= 8) s += 80;
      if (dur >= 60) s += 70;
      if (w * h < 160 * 90) s -= 450;
      return s;
    };
    return nodes.slice().sort((a, b) => score(b) - score(a))[0];
  };

  const immediateDrm = (el) => Boolean(el?.mediaKeys) || Boolean(el?.webkitKeys) || el?.__plDrmBlack === true;

  const taintedError = (error) => error?.name === 'SecurityError' || /taint|security|cross-origin/i.test(String(error?.message || error));

  const analyzePixels = (data, width, height) => {
    const count = width * height;
    const emptyGrid = [0, 0, 0, 0, 0, 0, 0, 0, 0];
    if (!data || count < 1 || data.length < count * 4) {
      return {
        lumaMean: 0, darkRatio: 0, brightRatio: 0, sharpness: 0, edgeDensity: 0, structureRatio: 0,
        isBlackOrBlank: true, isBlurry: false, dHash64: '0000000000000000', blockGrid: emptyGrid, centerBlack: true,
      };
    }
    const luma = new Float64Array(count);
    let sum = 0;
    let sumSq = 0;
    let dark = 0;
    let bright = 0;
    for (let i = 0, pixel = 0; i < count; i++, pixel += 4) {
      const y = 0.299 * data[pixel] + 0.587 * data[pixel + 1] + 0.114 * data[pixel + 2];
      luma[i] = y;
      sum += y;
      sumSq += y * y;
      if (y <= 16) dark++;
      else if (y >= 240) bright++;
    }
    const mean = sum / count;
    const std = Math.sqrt(Math.max(0, sumSq / count - mean * mean));
    const darkRatio = dark / count;
    const brightRatio = bright / count;
    const maxSide = 64;
    let sharpW = width;
    let sharpH = height;
    if (width > maxSide || height > maxSide) {
      if (width >= height) {
        sharpW = maxSide;
        sharpH = Math.max(3, Math.round((height * maxSide) / width));
      } else {
        sharpH = maxSide;
        sharpW = Math.max(3, Math.round((width * maxSide) / height));
      }
    }
    const downsample = (tw, th) => {
      const out = new Float64Array(tw * th);
      for (let y = 0; y < th; y++) {
        const y0 = Math.floor((y * height) / th);
        const y1 = Math.max(y0 + 1, Math.floor(((y + 1) * height) / th));
        for (let x = 0; x < tw; x++) {
          const x0 = Math.floor((x * width) / tw);
          const x1 = Math.max(x0 + 1, Math.floor(((x + 1) * width) / tw));
          let total = 0;
          let seen = 0;
          for (let yy = y0; yy < y1 && yy < height; yy++) {
            const row = yy * width;
            for (let xx = x0; xx < x1 && xx < width; xx++) {
              total += luma[row + xx];
              seen++;
            }
          }
          out[y * tw + x] = seen ? total / seen : 0;
        }
      }
      return out;
    };
    const lap = (gray, gw, gh) => {
      if (gw < 3 || gh < 3) return { variance: 0, edgeDensity: 0 };
      let acc = 0;
      let accSq = 0;
      let hot = 0;
      let n = 0;
      for (let y = 1; y < gh - 1; y++) {
        for (let x = 1; x < gw - 1; x++) {
          const index = y * gw + x;
          const value = gray[index - gw] + gray[index - 1] - 4 * gray[index] + gray[index + 1] + gray[index + gw];
          acc += value;
          accSq += value * value;
          if (Math.abs(value) > 24) hot++;
          n++;
        }
      }
      if (!n) return { variance: 0, edgeDensity: 0 };
      const avg = acc / n;
      return { variance: Math.max(0, accSq / n - avg * avg), edgeDensity: hot / n };
    };
    const gray = downsample(sharpW, sharpH);
    const stats = lap(gray, sharpW, sharpH);
    let hotTiles = 0;
    const tiles = 8;
    for (let ty = 0; ty < tiles; ty++) {
      const y0 = Math.floor((ty * sharpH) / tiles);
      const y1 = Math.max(y0 + 1, Math.floor(((ty + 1) * sharpH) / tiles));
      for (let tx = 0; tx < tiles; tx++) {
        const x0 = Math.floor((tx * sharpW) / tiles);
        const x1 = Math.max(x0 + 1, Math.floor(((tx + 1) * sharpW) / tiles));
        const tileW = x1 - x0;
        const tileH = y1 - y0;
        if (tileW < 3 || tileH < 3) continue;
        const tile = new Float64Array(tileW * tileH);
        for (let yy = y0; yy < y1; yy++) {
          for (let xx = x0; xx < x1; xx++) tile[(yy - y0) * tileW + (xx - x0)] = gray[yy * sharpW + xx];
        }
        if (lap(tile, tileW, tileH).variance >= 12) hotTiles++;
      }
    }
    const hashGray = downsample(9, 8);
    let hash = 0n;
    for (let y = 0; y < 8; y++) {
      for (let x = 0; x < 8; x++) {
        hash = (hash << 1n) | (hashGray[y * 9 + x] > hashGray[y * 9 + x + 1] ? 1n : 0n);
      }
    }
    const grid = downsample(3, 3);
    const blockGrid = Array.from(grid, (value) => Math.max(0, Math.min(255, Math.round(value / 16) * 16)));
    const isBlackOrBlank = std < 8 && (darkRatio > 0.88 || brightRatio > 0.88);
    let centerSum = 0;
    let centerSq = 0;
    let centerN = 0;
    const cx0 = Math.floor(width * 0.35);
    const cx1 = Math.max(cx0 + 1, Math.ceil(width * 0.65));
    const cy0 = Math.floor(height * 0.35);
    const cy1 = Math.max(cy0 + 1, Math.ceil(height * 0.65));
    for (let y = cy0; y < cy1 && y < height; y++) {
      for (let x = cx0; x < cx1 && x < width; x++) {
        const yv = luma[y * width + x];
        centerSum += yv;
        centerSq += yv * yv;
        centerN++;
      }
    }
    const centerMean = centerN ? centerSum / centerN : 0;
    const centerStd = centerN ? Math.sqrt(Math.max(0, centerSq / centerN - centerMean * centerMean)) : 0;
    return {
      lumaMean: mean,
      darkRatio,
      brightRatio,
      sharpness: stats.variance,
      edgeDensity: stats.edgeDensity,
      structureRatio: hotTiles / (tiles * tiles),
      isBlackOrBlank,
      isBlurry: !isBlackOrBlank && stats.variance < 12,
      dHash64: hash.toString(16).padStart(16, '0'),
      blockGrid,
      centerBlack: centerStd < 8 && centerMean < 16,
    };
  };

  const drawFrame = (el, tSec) => {
    const sourceW = el.videoWidth || request.width || 1280;
    const sourceH = el.videoHeight || Math.round(sourceW * 9 / 16);
    const canvas = document.createElement('canvas');
    canvas.width = Math.max(1, Math.round(request.width || 1280));
    canvas.height = Math.max(1, Math.round(canvas.width * sourceH / sourceW));
    const ctx = canvas.getContext('2d');
    if (!ctx) return { ok: false, tSec, error: 'no-canvas' };
    try {
      ctx.drawImage(el, 0, 0, canvas.width, canvas.height);
      const image = ctx.getImageData(0, 0, canvas.width, canvas.height);
      const metrics = analyzePixels(image.data, canvas.width, canvas.height);
      if (metrics.centerBlack && (el.__plEncrypted === true || el.__plDrmBlack === true || Boolean(el.mediaKeys))) {
        return { ok: false, errorCode: 'DRM_PROTECTED', error: drmMessage, tSec };
      }
      const mime = request.format || 'image/webp';
      return {
        ok: true,
        tSec,
        mediaTime: el.currentTime,
        dataUrl: canvas.toDataURL(mime, request.quality ?? 0.82),
        width: canvas.width,
        height: canvas.height,
        mime,
        blank: metrics.isBlackOrBlank,
        lumaMean: metrics.lumaMean,
        darkRatio: metrics.darkRatio,
        brightRatio: metrics.brightRatio,
        sharpness: metrics.sharpness,
        edgeDensity: metrics.edgeDensity,
        structureRatio: metrics.structureRatio,
        isBlackOrBlank: metrics.isBlackOrBlank,
        isBlurry: metrics.isBlurry,
        dHash64: metrics.dHash64,
        blockGrid: metrics.blockGrid,
      };
    } catch (error) {
      if (taintedError(error)) {
        return { ok: false, errorCode: 'CANVAS_TAINTED', error: '画布被跨域污染，无法读取画面', tSec };
      }
      throw error;
    }
  };

  const seekVideo = (el, target) => new Promise((resolve, reject) => {
    const timeMatches = (mediaTime) => Math.abs(Number(mediaTime ?? el.currentTime) - target) <= 0.5 && el.readyState >= 2;
    if (timeMatches(el.currentTime) && !el.seeking) {
      resolve(el.currentTime);
      return;
    }
    let settled = false;
    let sawSeeked = false;
    let timer = 0;
    let fallbackTimer = 0;
    const finish = (error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      clearTimeout(fallbackTimer);
      el.removeEventListener?.('seeked', onSeeked);
      if (error) reject(error);
      else resolve(el.currentTime);
    };
    const armFrameCallback = () => {
      if (settled || typeof el.requestVideoFrameCallback !== 'function') return;
      el.requestVideoFrameCallback((_now, metadata) => {
        if (settled) return;
        if (timeMatches(metadata?.mediaTime)) finish();
        else armFrameCallback();
      });
    };
    // rVFC confirms the presented frame. If it never reports the new mediaTime
    // (background tabs sometimes don't), seeked + readyState >= 2 is the fallback.
    const onSeeked = () => {
      sawSeeked = true;
      if (typeof el.requestVideoFrameCallback !== 'function') {
        if (timeMatches(el.currentTime)) finish();
        return;
      }
      clearTimeout(fallbackTimer);
      fallbackTimer = setTimeout(() => {
        if (timeMatches(el.currentTime)) finish();
      }, 350);
    };
    const seekLimit = Number(request.seekTimeoutMs) > 0 ? Number(request.seekTimeoutMs) : 8000;
    timer = setTimeout(() => {
      if (sawSeeked && timeMatches(el.currentTime)) finish();
      else finish(new Error('seek-timeout'));
    }, seekLimit);
    el.addEventListener?.('seeked', onSeeked);
    try { el.currentTime = target; } catch (error) { finish(error); return; }
    armFrameCallback();
    if (typeof el.requestVideoFrameCallback !== 'function' && timeMatches(el.currentTime) && !el.seeking) finish();
  });

  const pageHref = () => {
    try {
      if (typeof location === 'undefined' || !location) return '';
      return String(location.href || '');
    } catch { return ''; }
  };
  const identityOf = (value) => {
    try {
      const u = new URL(String(value || ''));
      const host = u.hostname.replace(/^www\./, '').toLowerCase();
      if (host === 'youtube.com' || host === 'm.youtube.com' || host === 'music.youtube.com') {
        const v = u.searchParams.get('v');
        if (v) return `yt:${v}`;
        const parts = u.pathname.split('/').filter(Boolean);
        if (['shorts', 'embed', 'live'].includes(parts[0]) && parts[1]) return `yt:${parts[1]}`;
      }
      if (host === 'youtu.be') {
        const id = u.pathname.split('/').filter(Boolean)[0];
        if (id) return `yt:${id}`;
      }
      if (host.endsWith('bilibili.com') || host === 'b23.tv') {
        const rawPart = u.searchParams.get('p');
        let part = '';
        if (rawPart && /^[1-9]\d*$/.test(rawPart)) {
          const n = Number(rawPart);
          if (Number.isSafeInteger(n) && n > 1) part = `:p${n}`;
        }
        const bv = u.pathname.match(/BV[\w]+/);
        if (bv) return `bili:${bv[0]}${part}`;
        const av = u.pathname.match(/\/av(\d+)/i);
        if (av) return `bili:av${av[1]}${part}`;
      }
      u.hash = '';
      for (const key of ['t', 'start', 't_s', 'utm_source', 'utm_medium', 'utm_campaign', 'si']) {
        u.searchParams.delete(key);
      }
      return u.toString();
    } catch { return ''; }
  };
  const sourceStillHere = () => {
    const expectedKey = String(request.videoKey || '').trim();
    const expectedUrl = String(request.pageUrl || '').trim();
    if (!expectedKey && !expectedUrl) return true;
    const href = pageHref();
    if (!href) return true;
    const actual = identityOf(href);
    const expected = expectedKey && /^(?:yt|bili):/.test(expectedKey)
      ? expectedKey
      : (identityOf(expectedKey || expectedUrl) || expectedKey);
    if (!actual || !expected) return true;
    return actual === expected;
  };

  const applyRestore = (el, snapshot) => {
    try {
      if (Number.isFinite(snapshot.currentTime)) el.currentTime = snapshot.currentTime;
      if (Number.isFinite(snapshot.playbackRate)) el.playbackRate = snapshot.playbackRate;
      if (typeof snapshot.muted === 'boolean') el.muted = snapshot.muted;
      if (snapshot.paused) el.pause?.();
      else el.play?.();
    } catch { /* restoring the viewer's player is best-effort */ }
  };

  if (mode === 'restore') {
    if (!sourceStillHere()) {
      return { ok: false, errorCode: 'SOURCE_MISMATCH', error: '当前标签已不是这篇文章的视频' };
    }
    const el = pickVideo();
    if (!el) return { ok: false, error: 'no-video' };
    applyRestore(el, request.snapshot || {});
    return { ok: true };
  }

  const el = pickVideo();
  if (!el) return { ok: false, error: 'no-video', errorCode: 'NO_VIDEO' };

  if (mode === 'probe') {
    if (immediateDrm(el)) return { ok: false, errorCode: 'DRM_PROTECTED', error: drmMessage, drm: true, mediaKeys: Boolean(el.mediaKeys) };
    return {
      ok: true,
      duration: el.duration,
      currentTime: el.currentTime,
      paused: el.paused,
      playbackRate: el.playbackRate,
      muted: el.muted,
      readyState: el.readyState,
      videoWidth: el.videoWidth || 0,
      videoHeight: el.videoHeight || 0,
      drm: false,
      mediaKeys: false,
      live: el.duration === Infinity,
    };
  }

  if (immediateDrm(el)) return { ok: false, errorCode: 'DRM_PROTECTED', error: drmMessage, drm: true };

  if (mode === 'current') {
    if (!sourceStillHere()) {
      return { ok: false, errorCode: 'SOURCE_MISMATCH', error: '当前标签已不是这篇文章的视频' };
    }
    const frame = drawFrame(el, Number(el.currentTime) || 0);
    if (frame.errorCode === 'DRM_PROTECTED') return { ok: false, errorCode: 'DRM_PROTECTED', error: drmMessage, tSec: frame.tSec };
    if (frame.errorCode === 'CANVAS_TAINTED') return { ok: false, errorCode: 'CANVAS_TAINTED', error: frame.error, tSec: frame.tSec };
    if (frame.blank) return { ok: false, error: 'blank-frame', tSec: Number(el.currentTime) || 0, frames: [{ ...frame, index: 0, ok: false }] };
    return { ok: frame.ok !== false, tSec: Number(el.currentTime) || 0, duration: el.duration, frames: [{ ...frame, index: 0 }] };
  }

  if (mode !== 'capture') return { ok: false, error: 'bad-mode' };
  if (!sourceStillHere()) {
    return { ok: false, errorCode: 'SOURCE_MISMATCH', error: '当前标签已不是这篇文章的视频' };
  }

  const snapshot = {
    currentTime: el.currentTime,
    paused: el.paused,
    playbackRate: el.playbackRate,
    muted: el.muted,
  };
  const timestamps = Array.isArray(request.timestamps) ? request.timestamps : [];
  const windows = Array.isArray(request.windows) ? request.windows : [];
  const sampleTimes = (target, index) => {
    const win = windows[index] || {};
    const dur = Number.isFinite(el.duration) && el.duration !== Infinity ? el.duration : null;
    const clamp = (value) => {
      let next = Number(value);
      if (!Number.isFinite(next)) return 0;
      if (dur != null) next = Math.min(next, Math.max(0, dur - 0.05));
      return Math.max(0, next);
    };
    const round = (value) => Math.round(clamp(value) * 1000) / 1000;
    if (request.exact === true || win.exact === true) return [round(target)];
    const start = Number(win.windowStartSec ?? win.start);
    const end = Number(win.windowEndSec ?? win.end);
    const lo = Number.isFinite(start) ? start : target - 2;
    const hi = Number.isFinite(end) ? end : target + 6;
    const need = String(win.visualNeed || '').toLowerCase();
    const structured = need === 'code' || need === 'slide' || need === 'chart' || need === 'diagram' || need === 'terminal' || need === 'ui';
    let postLo = Math.max(target + 0.4, Math.min(lo, hi));
    let postHi = structured ? Math.max(lo, hi) : Math.min(Math.max(lo, hi), Math.max(postLo, target + 3));
    if (postHi < postLo) postHi = postLo;
    postLo = round(postLo);
    postHi = round(postHi);
    const span = Math.max(0, postHi - postLo);
    const cap = Math.max(1, Math.min(4, Number(request.maxSamples) || 4));
    const raw = cap <= 2
      ? [postLo, postHi]
      : [postLo, postLo + span * 0.45, postLo + span * 0.75, postHi];
    const seen = new Set();
    const times = [];
    for (const value of raw) {
      const next = round(value);
      const key = String(next);
      if (seen.has(key)) continue;
      seen.add(key);
      times.push(next);
      if (times.length >= cap) break;
    }
    return times.length ? times : [round(target)];
  };
  try {
    el.muted = true;
    if (!el.paused) el.pause?.();
    const frames = [];
    for (let index = 0; index < timestamps.length; index++) {
      const target = Number(timestamps[index]);
      for (const sample of sampleTimes(target, index)) {
        if (!sourceStillHere()) {
          return { ok: false, errorCode: 'SOURCE_MISMATCH', error: '当前标签已不是这篇文章的视频', frames };
        }
        try {
          await seekVideo(el, sample);
        } catch (error) {
          const message = String(error?.message || error);
          if (/seek-timeout|timeout/i.test(message)) {
            frames.push({ ok: false, index, targetSec: target, tSec: sample, error: 'seek-timeout' });
            continue;
          }
          throw error;
        }
        if (!sourceStillHere()) {
          return { ok: false, errorCode: 'SOURCE_MISMATCH', error: '当前标签已不是这篇文章的视频', frames };
        }
        const frame = drawFrame(el, sample);
        if (frame.errorCode === 'DRM_PROTECTED') return { ok: false, errorCode: 'DRM_PROTECTED', error: drmMessage };
        if (frame.errorCode === 'CANVAS_TAINTED') return { ok: false, errorCode: 'CANVAS_TAINTED', error: frame.error, frames };
        frames.push({ ...frame, index, targetSec: target });
      }
    }
    const blackOnly = frames.length > 0 && frames.every((frame) => frame.blank);
    if (blackOnly && el.__plEncrypted === true) return { ok: false, errorCode: 'DRM_PROTECTED', error: drmMessage };
    return { ok: frames.some((frame) => frame.ok !== false), duration: el.duration, frames };
  } finally {
    if (request.restore && sourceStillHere()) applyRestore(el, snapshot);
  }
}

async function runPage(chromeApi, tabId, request) {
  const entries = await chromeApi.scripting.executeScript({
    target: { tabId },
    func: videoArticlePageTask,
    args: [request],
  });
  return entries?.[0]?.result;
}

function framesFromPage(page, format) {
  return (page?.frames || []).map((frame, index) => {
    const next = { ...frame, index: Number.isInteger(frame.index) ? frame.index : index };
    if (next.dataUrl) {
      try {
        next.blob = dataUrlToBlob(next.dataUrl);
        next.mime = next.mime || next.blob.type || format;
      } catch (error) {
        next.ok = false;
        next.error = error.message || 'bad-data-url';
      }
      delete next.dataUrl;
    }
    return next;
  });
}

export async function articleTabMatchesSource({
  tabId,
  url,
  videoKey,
  chromeApi = globalThis.chrome,
} = {}) {
  if (tabId == null) return { ok: false, reason: 'missing-tab' };
  const expected = String(videoKey || '').trim() || (url ? videoIdentity(url) : '');
  if (typeof chromeApi?.tabs?.get !== 'function') return { ok: true, reason: 'unverified' };
  let tab = null;
  try {
    tab = await chromeApi.tabs.get(tabId);
  } catch {
    return { ok: false, reason: 'tab-closed' };
  }
  if (!tab) return { ok: false, reason: 'tab-closed' };
  if (!expected) return { ok: true, tab, reason: 'no-source' };
  const actual = videoIdentity(tab.url || '');
  if (!actual || actual !== expected) return { ok: false, reason: 'source-mismatch', tab };
  return { ok: true, tab, reason: 'match' };
}

function sourceMismatchResult(match, channel) {
  const closed = match?.reason === 'tab-closed' || match?.reason === 'missing-tab';
  return {
    ok: false,
    channel,
    fallbackReason: closed ? 'browser-unavailable' : 'source-mismatch',
    error: closed ? '原视频页已关闭' : '当前标签已不是这篇文章的视频',
    errorCode: closed ? 'BROWSER_UNAVAILABLE' : 'SOURCE_MISMATCH',
    frames: [],
  };
}

function pageFailure(page, channel) {
  if (page?.errorCode === 'DRM_PROTECTED') {
    return { ok: false, channel, errorCode: 'DRM_PROTECTED', error: page.error || DRM_ERROR, frames: [] };
  }
  return {
    ok: false,
    channel,
    errorCode: page?.errorCode,
    error: page?.error || '浏览器截帧失败',
    fallbackReason: page?.errorCode === 'CANVAS_TAINTED' ? 'canvas-tainted' : 'browser-failed',
    frames: framesFromPage(page, browserFormat()),
  };
}

function requestTarget(requests, index, fallback) {
  const request = requests?.[index];
  if (request && typeof request === 'object') {
    const value = Number(request.targetSec);
    if (Number.isFinite(value)) return value;
  }
  const direct = Number(request);
  if (Number.isFinite(direct)) return direct;
  const sample = Number(fallback);
  return Number.isFinite(sample) ? sample : NaN;
}

function gridChangeRatio(gridA, gridB) {
  if (!gridA || !gridB || !gridA.length || gridA.length !== gridB.length) return 1;
  let different = 0;
  for (let i = 0; i < gridA.length; i++) {
    if (Math.abs(Number(gridA[i]) - Number(gridB[i])) > 10) different++;
  }
  return different / gridA.length;
}

function acceptShotFrames(frames, requests) {
  const grouped = new Map();
  (frames || []).forEach((frame, position) => {
    const index = Number.isInteger(frame?.index) ? frame.index : position;
    if (!grouped.has(index)) grouped.set(index, []);
    grouped.get(index).push(frame);
  });
  const chosen = [];
  for (const [index, samples] of grouped) {
    const target = requestTarget(requests, index, samples[0]?.targetSec ?? samples[0]?.tSec);
    const usable = samples.filter((sample) => sample?.blank !== true && sample?.isBlackOrBlank !== true && frameHasBlob(sample));
    if (!usable.length) {
      const timedOut = samples.length > 0 && samples.every((sample) => sample?.error === 'seek-timeout');
      chosen.push({
        ok: false,
        index,
        tSec: Number.isFinite(target) ? target : samples[0]?.tSec,
        blank: !timedOut,
        error: timedOut ? 'seek-timeout' : (samples.find((sample) => sample?.error)?.error || 'blank-frame'),
      });
      continue;
    }
    const ordered = [...usable].sort((a, b) => (Number(a.tSec) || 0) - (Number(b.tSec) || 0));
    const stable = ordered.map(() => false);
    const fade = ordered.map(() => false);
    const diffs = ordered.map(() => 1);
    for (let i = 1; i < ordered.length; i++) {
      diffs[i] = gridChangeRatio(ordered[i - 1].blockGrid, ordered[i].blockGrid);
      const limit = (ordered[i].blockGrid?.length || 0) >= 64 ? 0.03 : 0.17;
      if (diffs[i] < limit) {
        stable[i] = true;
        stable[i - 1] = true;
      }
    }
    for (let i = 1; i < ordered.length - 1; i++) {
      const limit = (ordered[i].blockGrid?.length || 0) >= 64 ? 0.08 : 0.22;
      if (diffs[i] >= limit && diffs[i + 1] >= limit && !stable[i]) fade[i] = true;
    }
    const anyStable = stable.some(Boolean);
    let best = null;
    let bestScore = -Infinity;
    ordered.forEach((sample, i) => {
      if (fade[i] && anyStable) return;
      const sharpness = Number(sample.sharpness) || 0;
      const structure = Number(sample.structureRatio) || 0;
      const blurry = sample.isBlurry === true || (sharpness < 12 && structure < 0.02);
      const dist = Number.isFinite(target) ? Math.abs((Number(sample.tSec) || 0) - target) : 0;
      const score = (blurry ? 0 : 1000) + (stable[i] ? 40 : 0) + structure * 400 + sharpness - dist * 0.05;
      if (score > bestScore) {
        bestScore = score;
        best = sample;
      }
    });
    if (!best) best = ordered[ordered.length - 1];
    chosen.push({ ...best, ok: true, index, blank: false, isBlackOrBlank: false });
  }
  return chosen;
}

function presentBrowser(result, requests) {
  if (!result) return result;
  if (result.errorCode === 'DRM_PROTECTED' || result.errorCode === 'CANVAS_TAINTED') return result;
  const frames = acceptShotFrames(result.frames || [], requests);
  const kept = frames.some((frame) => frameHasBlob(frame));
  if (result.aborted) return { ...result, ok: kept, aborted: true, frames };
  if (!kept) {
    return {
      ...result,
      ok: false,
      frames,
      error: result.error || '画面是空白帧',
      fallbackReason: result.fallbackReason || 'blank-frame',
    };
  }
  return { ...result, ok: true, frames };
}

function settleBrowserCapture(page, channel, mime, times, signal) {
  if (page?.errorCode === 'DRM_PROTECTED' || page?.errorCode === 'CANVAS_TAINTED' || page?.errorCode === 'SOURCE_MISMATCH') {
    return pageFailure(page, channel);
  }
  const requests = (times || []).map((targetSec) => ({ targetSec }));
  const frames = acceptShotFrames(framesFromPage(page, mime), requests);
  const kept = frames.some((frame) => frameHasBlob(frame));
  if (signal?.aborted) {
    if (kept) return { ok: true, aborted: true, channel, duration: page?.duration, frames };
    throw new DOMException('Aborted', 'AbortError');
  }
  if (!kept) return { ok: false, channel, fallbackReason: 'blank-frame', error: page?.error || '画面是空白帧', frames };
  return { ok: true, channel, duration: page?.duration, frames };
}

function computeB1SampleTimes(target, win = {}, duration = null, { maxSamples = 2, exact = false } = {}) {
  const dur = Number.isFinite(Number(duration)) && Number(duration) > 0 && Number(duration) !== Infinity ? Number(duration) : null;
  const clamp = (value) => {
    let next = Number(value);
    if (!Number.isFinite(next)) return 0;
    if (dur != null) next = Math.min(next, Math.max(0, dur - 0.05));
    return Math.max(0, next);
  };
  const round = (value) => Math.round(clamp(value) * 1000) / 1000;
  if (exact || win?.exact === true) return [round(target)];
  const start = Number(win?.windowStartSec ?? win?.start);
  const end = Number(win?.windowEndSec ?? win?.end);
  const lo = Number.isFinite(start) ? start : target - 2;
  const hi = Number.isFinite(end) ? end : target + 6;
  const need = String(win?.visualNeed || '').toLowerCase();
  const structured = STRUCTURED_NEEDS.has(need);
  let postLo = Math.max(target + 0.4, Math.min(lo, hi));
  let postHi = structured ? Math.max(lo, hi) : Math.min(Math.max(lo, hi), Math.max(postLo, target + 3));
  if (postHi < postLo) postHi = postLo;
  postLo = round(postLo);
  postHi = round(postHi);
  const cap = Math.max(1, Math.min(2, Number(maxSamples) || 2));
  const raw = cap <= 1 ? [postLo] : [postLo, postHi];
  const seen = new Set();
  const times = [];
  for (const value of raw) {
    const next = round(value);
    const key = String(next);
    if (seen.has(key)) continue;
    seen.add(key);
    times.push(next);
    if (times.length >= cap) break;
  }
  return times.length ? times : [round(target)];
}

export async function captureFramesViaBrowser({
  tabId,
  url,
  timestamps,
  windows,
  width = 1280,
  quality = 0.82,
  format = 'image/webp',
  allowInPlace = false,
  interpretRunning = false,
  isInterpretRunning,
  exact = false,
  signal,
  onProgress,
  chromeApi = globalThis.chrome,
  referenceDuration,
  readyTimeoutMs = 20000,
  seekTimeoutMs,
} = {}) {
  let leavePlayerAlone = false;
  const interpretActive = () => {
    if (leavePlayerAlone || interpretRunning) {
      leavePlayerAlone = true;
      return true;
    }
    if (typeof isInterpretRunning === 'function' && isInterpretRunning()) {
      leavePlayerAlone = true;
      return true;
    }
    return false;
  };
  const interpretBlockedResult = () => ({
    ok: false,
    channel: 'browser-b1',
    errorCode: 'INTERPRET_RUNNING',
    fallbackReason: 'interpret-running',
    error: '同传进行中，不会改动当前播放器',
    frames: [],
  });
  if (allowInPlace && interpretActive()) return interpretBlockedResult();
  const shotPlan = alignedHelperShotPlan(timestamps, windows);
  const times = shotPlan.times;
  if (!times.length) return { ok: false, fallbackReason: 'no-timestamps', frames: [] };
  if (!chromeApi?.tabs || !chromeApi?.scripting) return { ok: false, fallbackReason: 'browser-unavailable', frames: [] };
  const mime = browserFormat(format);
  const pageRequest = {
    mode: 'capture',
    timestamps: times,
    windows: shotPlan.windows,
    pageUrl: url || '',
    width,
    quality: browserQuality(quality),
    format: mime,
    restore: false,
    maxSamples: allowInPlace ? 2 : 4,
    exact: exact === true,
    ...(Number(seekTimeoutMs) > 0 ? { seekTimeoutMs: Number(seekTimeoutMs) } : {}),
  };

  if (!allowInPlace) {
    let pageUrl = url;
    let reference = Number.isFinite(referenceDuration) ? referenceDuration : null;
    let liveTabMatches = true;
    if (!interpretRunning && tabId != null) {
      const sourceMatch = await articleTabMatchesSource({ tabId, url, chromeApi });
      liveTabMatches = sourceMatch.ok;
    }
    if (!interpretRunning && tabId != null && liveTabMatches) {
      try {
        const source = await runPage(chromeApi, tabId, { mode: 'probe' });
        throwIfAborted(signal);
        if (source?.errorCode === 'DRM_PROTECTED' || source?.drm || source?.mediaKeys) {
          return { ok: false, channel: 'browser-b0', errorCode: 'DRM_PROTECTED', error: source.error || DRM_ERROR, frames: [] };
        }
        if (reference == null && source?.ok && source.duration > 0 && source.duration !== Infinity) reference = source.duration;
      } catch (error) {
        if (isAbortError(error, signal)) throw error?.name === 'AbortError' ? error : new DOMException('Aborted', 'AbortError');
      }
    }
    if (!pageUrl && tabId != null) {
      try {
        const tab = await chromeApi.tabs.get(tabId);
        pageUrl = tab?.url || pageUrl;
      } catch { /* the caller can still pass url */ }
    }
    if (!pageUrl) return { ok: false, channel: 'browser-b0', fallbackReason: 'browser-unavailable', error: 'missing-url', frames: [] };

    let clonedId = null;
    try {
      throwIfAborted(signal);
      const cloned = await chromeApi.tabs.create({ url: pageUrl, active: false });
      clonedId = cloned?.id;
      if (clonedId == null) return { ok: false, channel: 'browser-b0', fallbackReason: 'browser-failed', error: 'clone-failed', frames: [] };
      try {
        const muted = chromeApi.tabs.update?.(clonedId, { muted: true });
        if (muted && typeof muted.then === 'function') await muted;
      } catch { /* background capture must not play audio; a missing mute API still continues */ }
      const deadline = Date.now() + Math.max(0, readyTimeoutMs);
      let ready = false;
      let probe = null;
      while (Date.now() < deadline) {
        throwIfAborted(signal);
        try {
          probe = await runPage(chromeApi, clonedId, { mode: 'probe' });
          if (probe?.errorCode === 'DRM_PROTECTED' || probe?.drm || probe?.mediaKeys) {
            return { ok: false, channel: 'browser-b0', errorCode: 'DRM_PROTECTED', error: probe.error || DRM_ERROR, frames: [] };
          }
          const duration = Number(probe?.duration);
          if (probe?.ok && duration > 0 && duration !== Infinity && (reference == null || Math.abs(duration - reference) < 3)) {
            ready = true;
            break;
          }
        } catch (error) {
          if (isAbortError(error, signal)) throw error?.name === 'AbortError' ? error : new DOMException('Aborted', 'AbortError');
        }
        await sleep(100, signal);
      }
      if (!ready) return { ok: false, channel: 'browser-b0', fallbackReason: 'video-not-ready', error: '后台视频未能在 20 秒内加载到正片', frames: [] };
      onProgress?.({ channel: 'browser-b0', completed: 0, total: times.length });
      const page = await runPage(chromeApi, clonedId, pageRequest);
      const settled = settleBrowserCapture(page, 'browser-b0', mime, times, signal);
      if (settled?.ok) onProgress?.({ channel: 'browser-b0', completed: times.length, total: times.length });
      return settled;
    } catch (error) {
      if (isAbortError(error, signal)) throw error?.name === 'AbortError' ? error : new DOMException('Aborted', 'AbortError');
      return { ok: false, channel: 'browser-b0', fallbackReason: 'browser-failed', error: String(error?.message || error), frames: [] };
    } finally {
      if (clonedId != null) await chromeApi.tabs.remove(clonedId).catch(() => {});
    }
  }

  if (tabId == null) return { ok: false, channel: 'browser-b1', fallbackReason: 'browser-unavailable', frames: [] };
  const sourceMatch = await articleTabMatchesSource({ tabId, url, chromeApi });
  if (!sourceMatch.ok) return sourceMismatchResult(sourceMatch, 'browser-b1');
  let snapshot = null;
  try {
    throwIfAborted(signal);
    if (interpretActive()) return interpretBlockedResult();
    const source = await runPage(chromeApi, tabId, { mode: 'probe' });
    throwIfAborted(signal);
    if (interpretActive()) return interpretBlockedResult();
    if (source?.errorCode === 'DRM_PROTECTED' || source?.drm || source?.mediaKeys) {
      return { ok: false, channel: 'browser-b1', errorCode: 'DRM_PROTECTED', error: source.error || DRM_ERROR, frames: [] };
    }
    snapshot = {
      currentTime: source?.currentTime,
      paused: source?.paused !== false,
      playbackRate: source?.playbackRate,
      muted: source?.muted === true,
    };
    const beforeCapture = await articleTabMatchesSource({ tabId, url, chromeApi });
    if (!beforeCapture.ok) return sourceMismatchResult(beforeCapture, 'browser-b1');
    if (interpretActive()) return interpretBlockedResult();
    onProgress?.({ channel: 'browser-b1', completed: 0, total: times.length });
    const shotFrames = [];
    let duration = source?.duration;
    for (let index = 0; index < times.length; index += 1) {
      if (signal?.aborted) break;
      if (interpretActive()) return interpretBlockedResult();
      const win = pageRequest.windows[index] || {};
      const samples = computeB1SampleTimes(times[index], win, duration, {
        maxSamples: pageRequest.maxSamples,
        exact: exact === true,
      });
      let shotCount = 0;
      for (const sample of samples) {
        if (signal?.aborted) break;
        if (interpretActive()) return interpretBlockedResult();
        const page = await runPage(chromeApi, tabId, {
          ...pageRequest,
          timestamps: [sample],
          windows: [{ ...win, exact: true }],
          maxSamples: 1,
          restore: false,
        });
        if (interpretActive()) return interpretBlockedResult();
        if (page?.errorCode === 'DRM_PROTECTED' || page?.errorCode === 'CANVAS_TAINTED' || page?.errorCode === 'SOURCE_MISMATCH') {
          return pageFailure(page, 'browser-b1');
        }
        if (Number.isFinite(Number(page?.duration))) duration = page.duration;
        const frames = Array.isArray(page?.frames) ? page.frames : [];
        for (const frame of frames) {
          shotFrames.push({ ...frame, index, targetSec: times[index] });
          shotCount += 1;
        }
      }
      if (signal?.aborted) break;
      if (!shotCount) {
        shotFrames.push({
          ok: false,
          index,
          tSec: times[index],
          targetSec: times[index],
          error: 'frame-failed',
        });
      }
      onProgress?.({ channel: 'browser-b1', completed: index + 1, total: times.length });
    }
    const afterCapture = await articleTabMatchesSource({ tabId, url, chromeApi });
    if (!afterCapture.ok) return sourceMismatchResult(afterCapture, 'browser-b1');
    const settled = settleBrowserCapture({ ok: true, duration, frames: shotFrames }, 'browser-b1', mime, times, signal);
    if (settled?.ok) onProgress?.({ channel: 'browser-b1', completed: times.length, total: times.length });
    return settled;
  } catch (error) {
    if (isAbortError(error, signal)) throw error?.name === 'AbortError' ? error : new DOMException('Aborted', 'AbortError');
    return { ok: false, channel: 'browser-b1', fallbackReason: 'browser-failed', error: String(error?.message || error), frames: [] };
  } finally {
    if (snapshot && !interpretActive()) {
      const still = await articleTabMatchesSource({ tabId, url, chromeApi });
      if (still.ok && !interpretActive()) {
        await runPage(chromeApi, tabId, { mode: 'restore', snapshot, pageUrl: url || '' }).catch(() => {});
      }
    }
  }
}

export async function captureCurrentPlayerFrame({
  tabId,
  url,
  videoKey,
  width = 1280,
  quality = 0.82,
  format = 'image/webp',
  chromeApi = globalThis.chrome,
} = {}) {
  const mime = browserFormat(format);
  if (url || videoKey) {
    const sourceMatch = await articleTabMatchesSource({ tabId, url, videoKey, chromeApi });
    if (!sourceMatch.ok) {
      const mismatch = sourceMismatchResult(sourceMatch, 'browser-b1');
      return { ok: false, error: mismatch.error, errorCode: mismatch.errorCode };
    }
  }
  if (tabId == null || !chromeApi?.scripting) {
    return { ok: false, error: 'browser-unavailable', errorCode: 'BROWSER_UNAVAILABLE' };
  }
  try {
    const page = await runPage(chromeApi, tabId, {
      mode: 'current',
      pageUrl: url || '',
      videoKey: videoKey || '',
      width,
      quality: browserQuality(quality),
      format: mime,
    });
    if (url || videoKey) {
      const after = await articleTabMatchesSource({ tabId, url, videoKey, chromeApi });
      if (!after.ok) {
        const mismatch = sourceMismatchResult(after, 'browser-b1');
        return { ok: false, error: mismatch.error, errorCode: mismatch.errorCode };
      }
    }
    if (page?.errorCode === 'DRM_PROTECTED' || page?.errorCode === 'SOURCE_MISMATCH') {
      return { ok: false, tSec: page.tSec, error: page.error || DRM_ERROR, errorCode: page.errorCode };
    }
    const frame = framesFromPage(page, mime)[0];
    if (!page?.ok || !frame?.blob || frame.blank || frame.isBlackOrBlank) {
      return { ok: false, tSec: page?.tSec, error: page?.error || frame?.error || '无法读取当前画面', errorCode: page?.errorCode };
    }
    return {
      ok: true,
      tSec: page.tSec ?? frame.tSec,
      blob: frame.blob,
      mime: frame.mime || mime,
      width: frame.width,
      height: frame.height,
    };
  } catch (error) {
    return { ok: false, error: String(error?.message || error), errorCode: error?.name === 'SecurityError' ? 'CANVAS_TAINTED' : undefined };
  }
}

function frameHasBlob(frame) {
  return Boolean(frame && frame.ok !== false && frame.blob);
}

function indexedFrame(frame, position) {
  return Number.isInteger(frame?.index) ? frame.index : position;
}

function coveredRequestIndexes(frames, requestCount) {
  const covered = new Set();
  (frames || []).forEach((frame, position) => {
    if (!frameHasBlob(frame)) return;
    const index = indexedFrame(frame, position);
    if (index >= 0 && index < requestCount) covered.add(index);
  });
  return covered;
}

function mergePartialFrames(helper, browser, requests, missingIdx) {
  const helperFrames = Array.isArray(helper?.frames) ? helper.frames : [];
  const browserFrames = Array.isArray(browser?.frames) ? browser.frames : [];
  const localOf = new Map(missingIdx.map((requestIndex, local) => [requestIndex, local]));
  const frames = requests.map((request, index) => {
    if (!localOf.has(index)) {
      return helperFrames.find((frame, position) => indexedFrame(frame, position) === index)
        || { index, ok: false, tSec: Number(request.targetSec), error: 'frame-failed' };
    }
    const local = localOf.get(index);
    const frame = browserFrames.find((item, position) => indexedFrame(item, position) === local) || browserFrames[local];
    if (!frameHasBlob(frame)) {
      return {
        index,
        ok: false,
        tSec: Number.isFinite(Number(frame?.tSec)) ? Number(frame.tSec) : Number(request.targetSec),
        error: frame?.error || browser?.error || 'frame-failed',
      };
    }
    return { ...frame, index };
  });
  const filledByBrowser = frames.some((frame, index) => localOf.has(index) && frameHasBlob(frame));
  const any = frames.some((frame) => frameHasBlob(frame));
  return {
    ok: any,
    channel: filledByBrowser
      ? `${helper?.channel || 'media-helper'}+${browser?.channel || 'browser'}`
      : (helper?.channel || browser?.channel || ''),
    duration: helper?.duration ?? browser?.duration,
    error: any ? undefined : (browser?.error || helper?.error),
    errorCode: any ? undefined : browser?.errorCode,
    fallbackReason: any ? undefined : (browser?.fallbackReason || helper?.fallbackReason),
    frames,
  };
}

function framesArePerceptualDup(prev, next) {
  const gridA = prev?.blockGrid;
  const gridB = next?.blockGrid;
  const hasGrid = Array.isArray(gridA) && Array.isArray(gridB) && gridA.length > 0 && gridA.length === gridB.length;
  const hasHash = prev?.dHash64 != null && prev.dHash64 !== '' && next?.dHash64 != null && next.dHash64 !== '';
  if (!hasGrid && !hasHash) return false;
  const need = next?.visualNeed || prev?.visualNeed || 'demo';
  if (STRUCTURED_NEEDS.has(need) && hasGrid) return gridChangeRatio(gridA, gridB) < 0.03;
  if (!hasHash) return false;
  return hammingDistance64(prev.dHash64, next.dHash64) <= 6;
}

function dedupeAlignedFrames(frames) {
  const list = (frames || []).map((frame) => ({ ...frame }));
  const kept = [];
  for (let index = 0; index < list.length; index++) {
    const frame = list[index];
    if (!frameHasBlob(frame)) continue;
    if (!kept.some((prev) => framesArePerceptualDup(prev, frame))) {
      kept.push(frame);
      continue;
    }
    list[index] = {
      ...frame,
      ok: false,
      blob: undefined,
      duplicate: true,
      error: 'duplicate-frame',
    };
  }
  return list;
}

function attachRequests(result, requests) {
  if (!result) return { ok: false, frames: [] };
  const frames = (result.frames || []).map((frame, index) => {
    const frameIndex = Number.isInteger(frame.index) ? frame.index : index;
    const request = requests[frameIndex] || requests.find((item) => Number(item?.targetSec) === Number(frame.tSec)) || {};
    return {
      ...frame,
      requestId: request.id ?? frame.requestId,
      visualNeed: request.visualNeed ?? frame.visualNeed,
      captionHint: request.captionHint ?? frame.captionHint,
    };
  });
  return { ...result, frames: dedupeAlignedFrames(frames) };
}

export async function captureKeyframes({
  url,
  mediaUrl,
  tabId,
  requests,
  preferChannel = 'auto',
  interpretRunning = false,
  isInterpretRunning,
  width = 1280,
  quality = 82,
  format = 'webp',
  signal,
  onProgress,
  deps = {},
} = {}) {
  const list = Array.isArray(requests) ? requests.filter((request) => request && Number.isFinite(Number(request.targetSec))) : [];
  if (!list.length) return { ok: false, error: 'no-requests', frames: [] };
  const timestamps = list.map((request) => Number(request.targetSec));
  const captureHelper = deps.captureFramesViaMediaHelper
    || ((options) => captureFramesViaMediaHelper({
      ...options,
      fetchImpl: deps.fetchImpl,
      ensureHelperImpl: deps.ensureHelperImpl,
      probeHelperImpl: deps.probeHelperImpl,
    }));
  const captureBrowser = deps.captureFramesViaBrowser
    || ((options) => captureFramesViaBrowser({ ...options, chromeApi: deps.chromeApi || options.chromeApi }));

  const attempt = async (fn) => {
    try {
      throwIfAborted(signal);
      return await fn();
    } catch (error) {
      if (isAbortError(error, signal)) throw error?.name === 'AbortError' ? error : new DOMException('Aborted', 'AbortError');
      return { ok: false, fallbackReason: 'capture-failed', error: String(error?.message || error), frames: [] };
    }
  };

  const helperOptions = {
    url,
    mediaUrl,
    timestamps,
    width,
    quality,
    format,
    signal,
    onProgress,
    windows: list.map((request) => ({
      targetSec: Number(request.targetSec),
      windowStartSec: Number(request.windowStartSec),
      windowEndSec: Number(request.windowEndSec),
      visualNeed: request.visualNeed,
      label: request.label,
      ...(request.exact === true ? { exact: true } : {}),
    })),
  };
  const browserOptions = {
    tabId,
    url,
    timestamps,
    width,
    quality,
    format,
    signal,
    onProgress,
    interpretRunning,
    isInterpretRunning,
    exact: list.every((request) => request.exact === true),
  };
  const wantHelper = preferChannel === 'auto' || preferChannel === 'media-helper';
  const wantBrowser = preferChannel === 'auto' || preferChannel === 'browser' || preferChannel === 'browser-b0' || preferChannel === 'browser-b1' || preferChannel === 'inplace';

  const browserFor = async (requests) => {
    const timestamps = requests.map((request) => Number(request.targetSec));
    const windows = requests.map((request) => ({
      start: Number(request.windowStartSec),
      end: Number(request.windowEndSec),
      visualNeed: request.visualNeed || '',
      ...(request.exact === true ? { exact: true } : {}),
    }));
    const options = {
      ...browserOptions,
      timestamps,
      windows,
      exact: requests.length > 0 && requests.every((request) => request.exact === true),
    };
    if (preferChannel === 'browser-b1' || preferChannel === 'inplace') {
      if (interpretRunning) {
        return { ok: false, errorCode: 'INTERPRET_RUNNING', fallbackReason: 'interpret-running', error: '同传进行中，不会改动当前播放器', frames: [] };
      }
      return presentBrowser(await attempt(() => captureBrowser({ ...options, allowInPlace: true })), requests);
    }
    const background = presentBrowser(await attempt(() => captureBrowser({ ...options, allowInPlace: false })), requests);
    if (background?.aborted && (background.frames || []).some((frame) => frameHasBlob(frame))) return background;
    if (background?.errorCode === 'CANVAS_TAINTED' || background?.errorCode === 'DRM_PROTECTED') {
      const reason = background.errorCode === 'CANVAS_TAINTED' ? 'CANVAS_TAINTED' : 'DRM_OR_PROTECTED';
      return {
        ...background,
        diagnostics: { ...(background.diagnostics || {}), reason },
      };
    }
    if (background?.ok) return background;
    if (preferChannel === 'browser-b0') return background;
    if (interpretRunning) {
      return {
        ...background,
        ok: false,
        fallbackReason: background?.fallbackReason || 'interpret-running',
        errorCode: background?.errorCode || 'INTERPRET_RUNNING',
        error: background?.error || '同传进行中，不会改动当前播放器',
      };
    }
    return presentBrowser(await attempt(() => captureBrowser({ ...options, allowInPlace: true })), requests);
  };

  if (wantHelper) {
    const helperRaw = await attempt(() => captureHelper(helperOptions));
    const helper = helperRaw?.frames
      ? {
          ...helperRaw,
          frames: await rejectBlankHelperFrames(expandCompactedFrames(helperRaw.frames, list), { decodeImageImpl: deps.decodeImageImpl }),
        }
      : helperRaw;
    const keptFrames = (helper?.frames || []).some((frame) => frameHasBlob(frame));
    if (helper && helper.ok && !keptFrames) {
      helper.ok = false;
      helper.fallbackReason = helper.fallbackReason || 'blank-frame';
      helper.error = helper.error || '画面是空白帧';
    }
    if (helper?.aborted || (signal?.aborted && keptFrames)) {
      return attachRequests({ ...helper, ok: keptFrames, aborted: true }, list);
    }
    if (signal?.aborted) throw new DOMException('Aborted', 'AbortError');
    if (helper?.errorCode === 'DRM_PROTECTED') return attachRequests(helper, list);
    const covered = helper?.ok ? coveredRequestIndexes(helper.frames, list.length) : new Set();
    const missingIdx = [];
    for (let index = 0; index < list.length; index += 1) {
      if (!covered.has(index)) missingIdx.push(index);
    }
    if (helper?.ok && missingIdx.length === 0) return attachRequests(helper, list);
    if (!wantBrowser || preferChannel === 'media-helper') return attachRequests(helper, list);
    if (helper?.ok && missingIdx.length > 0 && missingIdx.length < list.length) {
      let browser = null;
      try {
        browser = await browserFor(missingIdx.map((index) => list[index]));
      } catch (error) {
        if (!isAbortError(error, signal)) throw error;
        return attachRequests({ ...helper, aborted: true }, list);
      }
      const merged = mergePartialFrames(helper, browser, list, missingIdx);
      if (signal?.aborted) {
        if ((merged.frames || []).some((frame) => frameHasBlob(frame))) {
          return attachRequests({ ...merged, aborted: true }, list);
        }
        throw new DOMException('Aborted', 'AbortError');
      }
      return attachRequests(merged, list);
    }
  }

  if (!wantBrowser) return { ok: false, error: 'no-channel', frames: [] };
  return attachRequests(await browserFor(list), list);
}

export async function captureSingleKeyframe({
  url,
  mediaUrl,
  tabId,
  tSec,
  requestId,
  visualNeed,
  captionHint,
  windowStartSec,
  windowEndSec,
  interpretRunning = false,
  isInterpretRunning,
  exact = false,
  width = 1280,
  quality = 82,
  format = 'webp',
  signal,
  deps = {},
  preferChannel = 'auto',
} = {}) {
  const result = await captureKeyframes({
    url,
    mediaUrl,
    tabId,
    requests: [{
      id: requestId,
      targetSec: tSec,
      visualNeed,
      captionHint,
      windowStartSec,
      windowEndSec,
      ...(exact ? { exact: true } : {}),
    }],
    preferChannel,
    interpretRunning,
    isInterpretRunning,
    width,
    quality,
    format,
    signal,
    deps,
  });
  return { ...result, frame: result.frames?.[0] || null, tSec };
}
