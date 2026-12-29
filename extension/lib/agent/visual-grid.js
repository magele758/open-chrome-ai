/**
 * 通用坐标网格与局部放大截图标注。
 * 只在离屏 canvas 上绘制，不改目标页 DOM。网格坐标一律使用原始视口 CSS 像素，
 * 方便模型把读到的 (x, y) 直接交给 trusted_click / drag_drop / input_batch。
 */

const FALLBACK_VIEWPORT = Object.freeze({ width: 1280, height: 800 });
const MIN_CROP = 40;
const MIN_GRID_STEP = 25;
const MAX_GRID_STEP = 200;
const RULER_GUTTER = 32;
const MAX_FULL_WIDTH = 1440;
const CROP_TARGET_MAX = 960;
const MINOR_LINE = "rgba(37, 99, 235, 0.10)";
const MAJOR_LINE = "rgba(37, 99, 235, 0.24)";
const RULER_PILL = "rgba(15, 23, 42, 0.72)";
const RULER_TEXT = "rgba(255, 255, 255, 0.96)";
const TAG_PILL = "rgba(15, 23, 42, 0.58)";
const TAG_TEXT = "rgba(255, 255, 255, 0.94)";

function clamp(n, min, max) {
  return Math.min(max, Math.max(min, n));
}

function positiveInt(value, fallback) {
  const n = Number(value);
  if (!Number.isFinite(n) || n <= 0) return fallback;
  return Math.max(1, Math.round(n));
}

function finiteNumber(value, fallback = 0) {
  const n = Number(value);
  return Number.isFinite(n) ? n : fallback;
}

function majorLines(step, start, end) {
  const out = [];
  if (!(step > 0) || end <= start) return out;
  let v = Math.ceil(start / step) * step;
  if (v < start) v += step;
  for (; v < end; v += step) {
    const rounded = Math.round(v);
    if (rounded >= start && rounded < end) out.push(rounded);
  }
  return out;
}

function pickSparse(lines) {
  if (lines.length <= 4) return lines.slice();
  return lines.filter((_, i) => i % 2 === 0);
}

function resolveGridStep(gridStep, region) {
  const n = Number(gridStep);
  if (gridStep != null && Number.isFinite(n)) {
    return clamp(Math.round(n), MIN_GRID_STEP, MAX_GRID_STEP);
  }
  const span = Math.max(region.width, region.height);
  if (span <= 260) return 25;
  if (span <= 640) return 50;
  return 100;
}

function clampCropAxis(origin, size, viewport) {
  const o = clamp(Math.round(finiteNumber(origin, 0)), 0, Math.max(0, viewport - 1));
  const remaining = Math.max(1, viewport - o);
  const minSize = Math.min(MIN_CROP, remaining);
  const requested = Math.round(finiteNumber(size, MIN_CROP));
  return { origin: o, size: clamp(requested, minSize, remaining) };
}

/**
 * @param {{ viewportWidth?: number, viewportHeight?: number, region?: { x:number, y:number, width:number, height:number } | null, gridStep?: number | null }} [opts]
 */
export function computeGridSpec({
  viewportWidth,
  viewportHeight,
  region = null,
  gridStep = null,
} = {}) {
  const width = positiveInt(viewportWidth, FALLBACK_VIEWPORT.width);
  const height = positiveInt(viewportHeight, FALLBACK_VIEWPORT.height);

  let isCropped = false;
  let rx = 0;
  let ry = 0;
  let rw = width;
  let rh = height;
  if (region && typeof region === "object") {
    isCropped = true;
    const xAxis = clampCropAxis(region.x, region.width, width);
    const yAxis = clampCropAxis(region.y, region.height, height);
    rx = xAxis.origin;
    ry = yAxis.origin;
    rw = xAxis.size;
    rh = yAxis.size;
  }

  const resolvedRegion = { x: rx, y: ry, width: rw, height: rh };
  let step = resolveGridStep(gridStep, resolvedRegion);
  let verticalLines = majorLines(step, rx, rx + rw);
  let horizontalLines = majorLines(step, ry, ry + rh);
  if (isCropped && (verticalLines.length === 0 || horizontalLines.length === 0)) {
    const candidates = [...new Set([Math.floor(step / 2), 50, 25])]
      .filter((c) => c >= MIN_GRID_STEP && c < step)
      .sort((a, b) => b - a);
    let partial = null;
    for (const candidate of candidates) {
      const v = majorLines(candidate, rx, rx + rw);
      const h = majorLines(candidate, ry, ry + rh);
      if (v.length > 0 && h.length > 0) {
        step = candidate;
        verticalLines = v;
        horizontalLines = h;
        partial = null;
        break;
      }
      if (!partial && (v.length > 0 || h.length > 0)) {
        partial = { step: candidate, verticalLines: v, horizontalLines: h };
      }
    }
    if (partial) {
      step = partial.step;
      verticalLines = partial.verticalLines;
      horizontalLines = partial.horizontalLines;
    }
  }
  const minorStep = step >= 50 ? Math.round(step / 2) : 0;
  if (verticalLines.length === 0) {
    verticalLines = [clamp(Math.round(rx + rw / 2), rx, rx + rw - 1)];
  }
  if (horizontalLines.length === 0) {
    horizontalLines = [clamp(Math.round(ry + rh / 2), ry, ry + rh - 1)];
  }

  const labelXs = pickSparse(verticalLines).filter((x) => x >= rx + RULER_GUTTER);
  const labelYs = pickSparse(horizontalLines).filter((y) => y >= ry + RULER_GUTTER);
  const intersections = [];
  for (const y of labelYs) {
    for (const x of labelXs) {
      intersections.push({ x, y });
    }
  }

  return {
    viewport: { width, height },
    region: resolvedRegion,
    isCropped,
    gridStep: step,
    minorStep,
    verticalLines,
    horizontalLines,
    intersections,
  };
}

function canLoadImage(loadImage) {
  return (
    typeof loadImage === "function" ||
    typeof Image === "function" ||
    typeof createImageBitmap === "function"
  );
}

function resolveCreateCanvas(createCanvas) {
  if (typeof createCanvas === "function") return createCanvas;
  if (typeof document !== "undefined" && typeof document.createElement === "function") {
    return (w, h) => {
      const canvas = document.createElement("canvas");
      canvas.width = w;
      canvas.height = h;
      return canvas;
    };
  }
  if (typeof OffscreenCanvas === "function") {
    return (w, h) => new OffscreenCanvas(w, h);
  }
  return null;
}

async function defaultLoadImage(dataUrl) {
  if (typeof createImageBitmap === "function" && typeof fetch === "function") {
    const res = await fetch(dataUrl);
    const blob = await res.blob();
    return createImageBitmap(blob);
  }
  if (typeof Image === "function") {
    return await new Promise((resolve, reject) => {
      const img = new Image();
      img.onload = () => resolve(img);
      img.onerror = () => reject(new Error("image load failed"));
      img.src = dataUrl;
    });
  }
  return null;
}

function imageSize(img) {
  const width = Number(img?.width || img?.naturalWidth || 0);
  const height = Number(img?.height || img?.naturalHeight || 0);
  return { width, height };
}

function outputSize(spec, img) {
  const src = imageSize(img);
  if (!spec.isCropped) {
    const naturalW = src.width || spec.viewport.width;
    const naturalH = src.height || spec.viewport.height;
    if (naturalW > MAX_FULL_WIDTH) {
      return {
        outW: MAX_FULL_WIDTH,
        outH: Math.max(1, Math.round((naturalH * MAX_FULL_WIDTH) / naturalW)),
      };
    }
    return { outW: Math.max(1, naturalW), outH: Math.max(1, naturalH) };
  }
  const maxCss = Math.max(spec.region.width, spec.region.height, 1);
  const scale = clamp(CROP_TARGET_MAX / maxCss, 1, 3);
  return {
    outW: Math.max(1, Math.round(spec.region.width * scale)),
    outH: Math.max(1, Math.round(spec.region.height * scale)),
  };
}

function bytesToBase64(bytes) {
  if (typeof Buffer !== "undefined") return Buffer.from(bytes).toString("base64");
  let binary = "";
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  return btoa(binary);
}

async function canvasToDataUrl(canvas, mimeType, quality) {
  if (typeof canvas.toDataURL === "function") {
    return canvas.toDataURL(mimeType, quality);
  }
  if (typeof canvas.convertToBlob === "function") {
    const blob = await canvas.convertToBlob({ type: mimeType, quality });
    const bytes = new Uint8Array(await blob.arrayBuffer());
    return `data:${mimeType};base64,${bytesToBase64(bytes)}`;
  }
  throw new Error("canvas export unavailable");
}

function roundRectPath(ctx, x, y, w, h, r) {
  const radius = Math.max(0, Math.min(r, w / 2, h / 2));
  if (typeof ctx.roundRect === "function") {
    ctx.beginPath();
    ctx.roundRect(x, y, w, h, radius);
    return;
  }
  ctx.beginPath();
  ctx.moveTo(x + radius, y);
  ctx.lineTo(x + w - radius, y);
  ctx.quadraticCurveTo?.(x + w, y, x + w, y + radius);
  ctx.lineTo(x + w, y + h - radius);
  ctx.quadraticCurveTo?.(x + w, y + h, x + w - radius, y + h);
  ctx.lineTo(x + radius, y + h);
  ctx.quadraticCurveTo?.(x, y + h, x, y + h - radius);
  ctx.lineTo(x, y + radius);
  ctx.quadraticCurveTo?.(x, y, x + radius, y);
  ctx.closePath();
}

function drawPill(ctx, text, cx, cy, fill, color, fontPx, bounds) {
  ctx.font = `600 ${fontPx}px sans-serif`;
  const metrics = typeof ctx.measureText === "function" ? ctx.measureText(text) : { width: text.length * fontPx * 0.6 };
  const padX = Math.max(4, Math.round(fontPx * 0.4));
  const padY = Math.max(2, Math.round(fontPx * 0.22));
  const w = Math.ceil(metrics.width) + padX * 2;
  const h = fontPx + padY * 2;
  if (w > bounds.width || h > bounds.height) return false;
  const x = clamp(Math.round(cx - w / 2), 0, bounds.width - w);
  const y = clamp(Math.round(cy - h / 2), 0, bounds.height - h);
  if (bounds.pills.some((pill) =>
    x < pill.x + pill.w && x + w > pill.x && y < pill.y + pill.h && y + h > pill.y
  )) return false;
  ctx.fillStyle = fill;
  roundRectPath(ctx, x, y, w, h, Math.round(h / 2));
  if (typeof ctx.fill === "function") ctx.fill();
  else if (typeof ctx.fillRect === "function") ctx.fillRect(x, y, w, h);
  ctx.fillStyle = color;
  ctx.textAlign = "center";
  ctx.textBaseline = "middle";
  ctx.fillText(text, x + w / 2, y + h / 2);
  bounds.pills.push({ x, y, w, h });
  return true;
}

function drawGrid(ctx, spec, outW, outH) {
  const { region, gridStep, minorStep, verticalLines, horizontalLines, intersections } = spec;
  const scaleX = outW / region.width;
  const scaleY = outH / region.height;
  const toX = (cssX) => (cssX - region.x) * scaleX;
  const toY = (cssY) => (cssY - region.y) * scaleY;
  const fontPx = Math.max(10, Math.round(Math.min(outW, outH) / 64));
  let linesDrawn = 0;
  const bounds = { width: outW, height: outH, pills: [] };

  const strokeLine = (x1, y1, x2, y2, color, width) => {
    ctx.strokeStyle = color;
    ctx.lineWidth = width;
    ctx.beginPath();
    ctx.moveTo(x1, y1);
    ctx.lineTo(x2, y2);
    ctx.stroke();
    linesDrawn += 1;
  };

  if (minorStep > 0) {
    const minorXs = majorLines(minorStep, region.x, region.x + region.width).filter((x) => x % gridStep !== 0);
    const minorYs = majorLines(minorStep, region.y, region.y + region.height).filter((y) => y % gridStep !== 0);
    for (const x of minorXs) strokeLine(toX(x), 0, toX(x), outH, MINOR_LINE, 1);
    for (const y of minorYs) strokeLine(0, toY(y), outW, toY(y), MINOR_LINE, 1);
  }

  for (const x of verticalLines) strokeLine(toX(x), 0, toX(x), outH, MAJOR_LINE, 1);
  for (const y of horizontalLines) strokeLine(0, toY(y), outW, toY(y), MAJOR_LINE, 1);

  const topY = Math.round(RULER_GUTTER * scaleY * 0.35);
  const leftX = Math.round(RULER_GUTTER * scaleX * 0.45);
  let hasXLabel = false;
  let hasYLabel = false;
  for (const x of verticalLines) {
    if (drawPill(ctx, String(x), toX(x), topY, RULER_PILL, RULER_TEXT, fontPx, bounds)) hasXLabel = true;
  }
  for (const y of horizontalLines) {
    if (drawPill(ctx, String(y), leftX, toY(y), RULER_PILL, RULER_TEXT, fontPx, bounds)) hasYLabel = true;
  }

  const tagFont = Math.max(9, fontPx - 1);
  for (const pt of intersections) {
    drawPill(ctx, `(${pt.x},${pt.y})`, toX(pt.x) + tagFont, toY(pt.y) + tagFont, TAG_PILL, TAG_TEXT, tagFont, bounds);
  }
  return linesDrawn > 0 && hasXLabel && hasYLabel;
}

function hasPositiveViewport(options) {
  const width = Number(options?.viewportWidth);
  const height = Number(options?.viewportHeight);
  return Number.isFinite(width) && width > 0 && Number.isFinite(height) && height > 0;
}

function fallbackResult(dataUrl, spec) {
  const fullRegion = { x: 0, y: 0, width: spec.viewport.width, height: spec.viewport.height };
  return {
    dataUrl,
    ...spec,
    region: fullRegion,
    isCropped: false,
    annotated: false,
    ...(spec.isCropped ? { requestedRegion: spec.region } : {}),
  };
}

/**
 * 在截图上叠加坐标网格；可选按 region 局部放大。失败时原样返回，不抛错。
 *
 * @param {string} dataUrl
 * @param {{
 *   viewportWidth?: number,
 *   viewportHeight?: number,
 *   region?: { x:number, y:number, width:number, height:number } | null,
 *   gridStep?: number | null,
 *   mimeType?: string,
 *   quality?: number,
 *   createCanvas?: (w:number, h:number) => any,
 *   loadImage?: (dataUrl:string) => Promise<any>,
 * }} [options]
 */
export async function overlayCoordinateGrid(dataUrl, options = {}) {
  if (!hasPositiveViewport(options)) {
    const requestedRegion =
      options.region && typeof options.region === "object" ? { ...options.region } : null;
    return {
      dataUrl,
      viewport: null,
      region: null,
      isCropped: false,
      gridStep: null,
      minorStep: null,
      verticalLines: [],
      horizontalLines: [],
      intersections: [],
      annotated: false,
      error: "missing trusted viewport dimensions",
      ...(requestedRegion ? { requestedRegion } : {}),
    };
  }
  const spec = computeGridSpec(options);
  const mimeType = options.mimeType || "image/jpeg";
  const quality = options.quality == null ? 0.88 : options.quality;
  const createCanvas = resolveCreateCanvas(options.createCanvas);

  if (!dataUrl || !canLoadImage(options.loadImage) || !createCanvas) {
    return fallbackResult(dataUrl, spec);
  }

  const ownsImage = typeof options.loadImage !== "function";
  let img = null;
  try {
    const loader = ownsImage ? defaultLoadImage : options.loadImage;
    img = await loader(dataUrl);
    const src = imageSize(img);
    if (!img || src.width <= 0 || src.height <= 0) return fallbackResult(dataUrl, spec);

    const { outW, outH } = outputSize(spec, img);
    // Two rulers need room for readable text and distinct labels.
    if (outW < 64 || outH < 40) return fallbackResult(dataUrl, spec);
    const canvas = createCanvas(outW, outH);
    if (!canvas || typeof canvas.getContext !== "function") return fallbackResult(dataUrl, spec);
    canvas.width = outW;
    canvas.height = outH;
    const ctx = canvas.getContext("2d");
    if (!ctx) return fallbackResult(dataUrl, spec);

    const scaleX = src.width / spec.viewport.width;
    const scaleY = src.height / spec.viewport.height;
    if (spec.isCropped) {
      ctx.drawImage(
        img,
        spec.region.x * scaleX,
        spec.region.y * scaleY,
        spec.region.width * scaleX,
        spec.region.height * scaleY,
        0,
        0,
        outW,
        outH,
      );
    } else if (typeof ctx.drawImage === "function") {
      ctx.drawImage(img, 0, 0, outW, outH);
    }

    if (!drawGrid(ctx, spec, outW, outH)) {
      return fallbackResult(dataUrl, spec);
    }
    const outDataUrl = await canvasToDataUrl(canvas, mimeType, quality);
    return { dataUrl: outDataUrl, ...spec, annotated: true };
  } catch {
    return fallbackResult(dataUrl, spec);
  } finally {
    if (ownsImage) {
      try {
        img?.close?.();
      } catch {
        /* ImageBitmap 清理失败不影响返回值 */
      }
    }
  }
}
