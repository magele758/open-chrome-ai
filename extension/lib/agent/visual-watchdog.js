/**
 * MiniSkydive-grade visual watchdog: 64×36 luma tile diff, caret ROI suppression,
 * disturbance / modal classification, and 3-tier Live Watch backoff.
 * Pure JS — no DOM. Safe in Node tests, Sidepanel, and MV3 Service Worker.
 */

export const WATCHDOG_DEFAULTS = Object.freeze({
  gridW: 64,
  gridH: 36,
  roiGridW: 32,
  roiGridH: 32,
  lumaThreshold: 15,
  zeroChangeRatio: 0.004,
  disturbanceRatio: 0.03,
  caretMaxTiles: 3,
  caretBoxCss: 32,
  caretProximityCss: 28,
  liveActiveIntervalMs: 350,
  liveBackoffIntervalMs: 6000,
  liveBackoffRatio: 0.15,
  liveArchiveIntervalMs: 5000,
  liveArchiveRatio: 0.18,
});

const UNAVAILABLE = Object.freeze({ ok: false, reason: "watchdog_unavailable" });
const MODAL_RATIO = 0.12;
const ANIMATION_RATIO_EPS = 1e-6;
const SHIFT_MARGIN = 0.08;

function finiteNumber(value, fallback = 0) {
  const n = Number(value);
  return Number.isFinite(n) ? n : fallback;
}

function clamp(n, min, max) {
  return Math.min(max, Math.max(min, n));
}

function lumaOf(r, g, b) {
  return Math.round(0.299 * r + 0.587 * g + 0.114 * b);
}

function clampRoiPx(roiPx, srcWidth, srcHeight) {
  const srcW = Math.max(0, Math.floor(finiteNumber(srcWidth)));
  const srcH = Math.max(0, Math.floor(finiteNumber(srcHeight)));
  if (!roiPx) return { x: 0, y: 0, width: srcW, height: srcH };
  const x0 = clamp(Math.floor(finiteNumber(roiPx.x)), 0, srcW);
  const y0 = clamp(Math.floor(finiteNumber(roiPx.y)), 0, srcH);
  const x1 = clamp(Math.ceil(finiteNumber(roiPx.x) + finiteNumber(roiPx.width)), 0, srcW);
  const y1 = clamp(Math.ceil(finiteNumber(roiPx.y) + finiteNumber(roiPx.height)), 0, srcH);
  return { x: x0, y: y0, width: Math.max(0, x1 - x0), height: Math.max(0, y1 - y0) };
}

/**
 * Downsample an RGBA buffer into a luma grid. Optional roiPx is clamped to source bounds.
 */
export function computeLumaGrid(rgba, srcWidth, srcHeight, { gridW = 64, gridH = 36, roiPx = null } = {}) {
  const gw = Math.max(1, Math.floor(finiteNumber(gridW, 64)));
  const gh = Math.max(1, Math.floor(finiteNumber(gridH, 36)));
  const out = new Uint8Array(gw * gh);
  const srcW = Math.max(0, Math.floor(finiteNumber(srcWidth)));
  const srcH = Math.max(0, Math.floor(finiteNumber(srcHeight)));
  if (!rgba || srcW <= 0 || srcH <= 0) return out;

  const roi = clampRoiPx(roiPx, srcW, srcH);
  if (roi.width <= 0 || roi.height <= 0) return out;

  for (let gy = 0; gy < gh; gy++) {
    const y0 = roi.y + Math.floor((gy * roi.height) / gh);
    const y1 = roi.y + Math.floor(((gy + 1) * roi.height) / gh);
    const yEnd = Math.max(y0 + 1, y1);
    for (let gx = 0; gx < gw; gx++) {
      const x0 = roi.x + Math.floor((gx * roi.width) / gw);
      const x1 = roi.x + Math.floor(((gx + 1) * roi.width) / gw);
      const xEnd = Math.max(x0 + 1, x1);
      let sum = 0;
      let count = 0;
      for (let y = y0; y < yEnd && y < srcH; y++) {
        for (let x = x0; x < xEnd && x < srcW; x++) {
          const i = (y * srcW + x) * 4;
          sum += lumaOf(rgba[i] || 0, rgba[i + 1] || 0, rgba[i + 2] || 0);
          count += 1;
        }
      }
      out[gy * gw + gx] = count > 0 ? Math.round(sum / count) : 0;
    }
  }
  return out;
}

/**
 * Scale a CSS viewport rect into source-image pixels. DPR is implicit: src / viewport.
 */
export function cssRectToSourcePx(cssRect, viewport, srcWidth, srcHeight) {
  const vw = Math.max(1e-9, finiteNumber(viewport?.width, 1));
  const vh = Math.max(1e-9, finiteNumber(viewport?.height, 1));
  const scaleX = finiteNumber(srcWidth) / vw;
  const scaleY = finiteNumber(srcHeight) / vh;
  return {
    x: finiteNumber(cssRect?.x) * scaleX,
    y: finiteNumber(cssRect?.y) * scaleY,
    width: finiteNumber(cssRect?.width) * scaleX,
    height: finiteNumber(cssRect?.height) * scaleY,
  };
}

function viewportSize(viewport, gridW, gridH) {
  const width = finiteNumber(viewport?.width);
  const height = finiteNumber(viewport?.height);
  if (width > 0 && height > 0) return { width, height };
  return { width: gridW, height: gridH };
}

function tileCssRect(tx, ty, gridW, gridH, viewport) {
  const x0 = (tx * viewport.width) / gridW;
  const y0 = (ty * viewport.height) / gridH;
  const x1 = ((tx + 1) * viewport.width) / gridW;
  const y1 = ((ty + 1) * viewport.height) / gridH;
  return { x: x0, y: y0, width: x1 - x0, height: y1 - y0 };
}

function rectsOverlap(a, b) {
  return a.x < b.x + b.width && a.x + a.width > b.x && a.y < b.y + b.height && a.y + a.height > b.y;
}

function tileIgnored(tx, ty, gridW, gridH, viewport, ignoreRectsCss) {
  if (!ignoreRectsCss || ignoreRectsCss.length === 0) return false;
  const tile = tileCssRect(tx, ty, gridW, gridH, viewport);
  for (const rect of ignoreRectsCss) {
    if (!rect) continue;
    if (rectsOverlap(tile, {
      x: finiteNumber(rect.x),
      y: finiteNumber(rect.y),
      width: finiteNumber(rect.width),
      height: finiteNumber(rect.height),
    })) {
      return true;
    }
  }
  return false;
}

function emptyRect() {
  return { x: 0, y: 0, width: 0, height: 0 };
}

function projectCols(grid, gridW, gridH) {
  const cols = new Float64Array(gridW);
  for (let y = 0; y < gridH; y++) {
    const row = y * gridW;
    for (let x = 0; x < gridW; x++) cols[x] += grid[row + x] || 0;
  }
  return cols;
}

function projectRows(grid, gridW, gridH) {
  const rows = new Float64Array(gridH);
  for (let y = 0; y < gridH; y++) {
    let sum = 0;
    const row = y * gridW;
    for (let x = 0; x < gridW; x++) sum += grid[row + x] || 0;
    rows[y] = sum;
  }
  return rows;
}

function shiftedPearson(a, b, shift) {
  const xs = [];
  const ys = [];
  for (let i = 0; i < a.length; i++) {
    const j = i + shift;
    if (j < 0 || j >= b.length) continue;
    xs.push(a[i]);
    ys.push(b[j]);
  }
  const n = xs.length;
  if (n < 4) return 0;
  let mx = 0;
  let my = 0;
  for (let i = 0; i < n; i++) {
    mx += xs[i];
    my += ys[i];
  }
  mx /= n;
  my /= n;
  let dot = 0;
  let na = 0;
  let nb = 0;
  for (let i = 0; i < n; i++) {
    const dx = xs[i] - mx;
    const dy = ys[i] - my;
    dot += dx * dy;
    na += dx * dx;
    nb += dy * dy;
  }
  if (na <= 1e-9 || nb <= 1e-9) return 0;
  return dot / Math.sqrt(na * nb);
}

function maskedCopy(grid, gridW, gridH, viewport, ignoreRectsCss) {
  const out = grid instanceof Uint8Array ? grid.slice() : Uint8Array.from(grid || []);
  if (!ignoreRectsCss || ignoreRectsCss.length === 0) return out;
  for (let ty = 0; ty < gridH; ty++) {
    for (let tx = 0; tx < gridW; tx++) {
      if (tileIgnored(tx, ty, gridW, gridH, viewport, ignoreRectsCss)) {
        out[ty * gridW + tx] = 0;
      }
    }
  }
  return out;
}

function detectShift(prevGrid, nextGrid, gridW, gridH, ratio, viewport, ignoreRectsCss) {
  if (!(ratio >= WATCHDOG_DEFAULTS.disturbanceRatio)) return false;
  const prev = maskedCopy(prevGrid, gridW, gridH, viewport, ignoreRectsCss);
  const next = maskedCopy(nextGrid, gridW, gridH, viewport, ignoreRectsCss);
  const colsP = projectCols(prev, gridW, gridH);
  const colsN = projectCols(next, gridW, gridH);
  const rowsP = projectRows(prev, gridW, gridH);
  const rowsN = projectRows(next, gridW, gridH);
  const base = shiftedPearson(colsP, colsN, 0) + shiftedPearson(rowsP, rowsN, 0);
  let best = base;
  for (let k = 1; k <= 3; k++) {
    for (const s of [k, -k]) {
      best = Math.max(best, shiftedPearson(colsP, colsN, s) + shiftedPearson(rowsP, rowsN, 0));
      best = Math.max(best, shiftedPearson(colsP, colsN, 0) + shiftedPearson(rowsP, rowsN, s));
    }
  }
  return best >= base + SHIFT_MARGIN;
}

function pointToRectDistance(point, rect) {
  if (!point || !rect) return Infinity;
  const px = finiteNumber(point.x);
  const py = finiteNumber(point.y);
  const cx = clamp(px, rect.x, rect.x + rect.width);
  const cy = clamp(py, rect.y, rect.y + rect.height);
  const dx = px - cx;
  const dy = py - cy;
  return Math.hypot(dx, dy);
}

function rectCenter(rect) {
  return { x: rect.x + rect.width / 2, y: rect.y + rect.height / 2 };
}

function sameRegion(a, b) {
  if (!a || !b) return false;
  return (
    finiteNumber(a.x) === finiteNumber(b.x) &&
    finiteNumber(a.y) === finiteNumber(b.y) &&
    finiteNumber(a.width) === finiteNumber(b.width) &&
    finiteNumber(a.height) === finiteNumber(b.height)
  );
}

function caretBoxLimit(caretBoxCss, tileCss) {
  // Tile union overestimates a sub-tile caret by < 1 tile on each axis.
  return caretBoxCss + Math.max(0, tileCss);
}

function classifyDiff({
  tilesChanged,
  ratio,
  changedRectCss,
  changedRectNorm,
  shiftDetected,
  lastActionPointCss,
  expectVisual,
  prevDiff,
  tileW,
  tileH,
}) {
  const {
    caretMaxTiles,
    caretBoxCss,
    caretProximityCss,
    zeroChangeRatio,
    disturbanceRatio,
  } = WATCHDOG_DEFAULTS;

  if (
    tilesChanged > 0 &&
    tilesChanged <= caretMaxTiles &&
    changedRectCss.width < caretBoxLimit(caretBoxCss, tileW) &&
    changedRectCss.height < caretBoxLimit(caretBoxCss, tileH)
  ) {
    const near =
      lastActionPointCss == null ||
      pointToRectDistance(lastActionPointCss, changedRectCss) <= caretProximityCss;
    if (near) return "benign_caret";
  }

  if (tilesChanged === 0 || ratio < zeroChangeRatio) return "zero_change";

  if (shiftDetected) return "external_disturbance";

  const cx = changedRectNorm.x + changedRectNorm.width / 2;
  const cy = changedRectNorm.y + changedRectNorm.height / 2;
  const coversCenter = cx >= 0.2 && cx <= 0.8 && cy >= 0.2 && cy <= 0.8;
  const targetedDrag =
    lastActionPointCss != null &&
    pointToRectDistance(lastActionPointCss, changedRectCss) <= caretProximityCss;
  // Modal is checked before the far-point disturbance branch so a centered
  // popup (ratio >= 0.12, always >= 0.03) stays unexpected_modal.
  if (ratio >= MODAL_RATIO && coversCenter && !targetedDrag) return "unexpected_modal";

  if (ratio >= disturbanceRatio && lastActionPointCss) {
    const dist = Math.hypot(
      finiteNumber(lastActionPointCss.x) - rectCenter(changedRectCss).x,
      finiteNumber(lastActionPointCss.y) - rectCenter(changedRectCss).y,
    );
    if (dist > caretProximityCss) return "external_disturbance";
  }

  if (
    !expectVisual &&
    prevDiff &&
    Math.abs(finiteNumber(prevDiff.ratio) - ratio) <= ANIMATION_RATIO_EPS &&
    (prevDiff.tilesChanged == null || prevDiff.tilesChanged === tilesChanged) &&
    (sameRegion(prevDiff.changedRectCss, changedRectCss) ||
      sameRegion(prevDiff.changedRectNorm, changedRectNorm)) &&
    ratio < disturbanceRatio
  ) {
    return "benign_animation";
  }

  return "expected_local";
}

/**
 * Per-tile luma diff + deterministic 6-class label.
 */
export function diffLumaGrids(
  prevGrid,
  nextGrid,
  {
    gridW = 64,
    gridH = 36,
    viewport = null,
    lumaThreshold = 15,
    lastActionPointCss = null,
    expectVisual = true,
    prevDiff = null,
    ignoreRectsCss = [],
  } = {},
) {
  const gw = Math.max(1, Math.floor(finiteNumber(gridW, 64)));
  const gh = Math.max(1, Math.floor(finiteNumber(gridH, 36)));
  const vp = viewportSize(viewport, gw, gh);
  const threshold = finiteNumber(lumaThreshold, WATCHDOG_DEFAULTS.lumaThreshold);
  const totalCells = gw * gh;

  let tilesChanged = 0;
  let validTiles = 0;
  let minTx = gw;
  let minTy = gh;
  let maxTx = -1;
  let maxTy = -1;

  for (let ty = 0; ty < gh; ty++) {
    for (let tx = 0; tx < gw; tx++) {
      if (tileIgnored(tx, ty, gw, gh, vp, ignoreRectsCss)) continue;
      validTiles += 1;
      const i = ty * gw + tx;
      const delta = Math.abs((prevGrid?.[i] || 0) - (nextGrid?.[i] || 0));
      if (delta >= threshold) {
        tilesChanged += 1;
        if (tx < minTx) minTx = tx;
        if (ty < minTy) minTy = ty;
        if (tx > maxTx) maxTx = tx;
        if (ty > maxTy) maxTy = ty;
      }
    }
  }

  const totalTiles = validTiles > 0 ? validTiles : totalCells;
  const ratio = totalTiles > 0 ? tilesChanged / totalTiles : 0;

  let changedRectNorm = emptyRect();
  let changedRectCss = emptyRect();
  if (tilesChanged > 0) {
    changedRectNorm = {
      x: minTx / gw,
      y: minTy / gh,
      width: (maxTx - minTx + 1) / gw,
      height: (maxTy - minTy + 1) / gh,
    };
    changedRectCss = {
      x: (minTx * vp.width) / gw,
      y: (minTy * vp.height) / gh,
      width: ((maxTx - minTx + 1) * vp.width) / gw,
      height: ((maxTy - minTy + 1) * vp.height) / gh,
    };
  }

  const shiftDetected = detectShift(prevGrid, nextGrid, gw, gh, ratio, vp, ignoreRectsCss);
  const klass = classifyDiff({
    tilesChanged,
    ratio,
    changedRectCss,
    changedRectNorm,
    shiftDetected,
    lastActionPointCss,
    expectVisual,
    prevDiff,
    tileW: vp.width / gw,
    tileH: vp.height / gh,
  });

  return {
    ratio,
    tilesChanged,
    totalTiles,
    changedRectNorm,
    changedRectCss,
    class: klass,
    shiftDetected,
  };
}

function resolveCanvasFactory() {
  if (typeof OffscreenCanvas === "function") {
    return (w, h) => new OffscreenCanvas(w, h);
  }
  if (typeof document !== "undefined" && typeof document.createElement === "function") {
    return (w, h) => {
      const canvas = document.createElement("canvas");
      canvas.width = w;
      canvas.height = h;
      return canvas;
    };
  }
  return null;
}

async function loadBitmap(dataUrl) {
  if (typeof createImageBitmap !== "function") return null;
  if (typeof fetch === "function") {
    const res = await fetch(dataUrl);
    const blob = await res.blob();
    return createImageBitmap(blob);
  }
  return null;
}

/**
 * Decode a data URL into a luma grid. Failures return watchdog_unavailable —
 * never a fake zero_change.
 */
export async function decodeDataUrlToLumaGrid(dataUrl, { viewport, roiCss, gridW, gridH } = {}) {
  const createCanvas = resolveCanvasFactory();
  if (!dataUrl || typeof createImageBitmap !== "function" || !createCanvas) {
    return { ...UNAVAILABLE };
  }

  let bitmap = null;
  try {
    bitmap = await loadBitmap(dataUrl);
    const srcWidth = Number(bitmap?.width || 0);
    const srcHeight = Number(bitmap?.height || 0);
    if (!bitmap || srcWidth <= 0 || srcHeight <= 0) return { ...UNAVAILABLE };

    const canvas = createCanvas(srcWidth, srcHeight);
    if (!canvas || typeof canvas.getContext !== "function") return { ...UNAVAILABLE };
    canvas.width = srcWidth;
    canvas.height = srcHeight;
    const ctx = canvas.getContext("2d");
    if (!ctx || typeof ctx.drawImage !== "function" || typeof ctx.getImageData !== "function") {
      return { ...UNAVAILABLE };
    }
    ctx.drawImage(bitmap, 0, 0);
    const image = ctx.getImageData(0, 0, srcWidth, srcHeight);
    const rgba = image?.data;
    if (!rgba) return { ...UNAVAILABLE };

    const useRoi = roiCss && viewport;
    const outW = Math.max(
      1,
      Math.floor(finiteNumber(gridW, useRoi ? WATCHDOG_DEFAULTS.roiGridW : WATCHDOG_DEFAULTS.gridW)),
    );
    const outH = Math.max(
      1,
      Math.floor(finiteNumber(gridH, useRoi ? WATCHDOG_DEFAULTS.roiGridH : WATCHDOG_DEFAULTS.gridH)),
    );
    const roiPx = useRoi ? cssRectToSourcePx(roiCss, viewport, srcWidth, srcHeight) : null;
    const grid = computeLumaGrid(rgba, srcWidth, srcHeight, { gridW: outW, gridH: outH, roiPx });
    return { ok: true, grid, srcWidth, srcHeight, gridW: outW, gridH: outH };
  } catch {
    return { ...UNAVAILABLE };
  } finally {
    try {
      bitmap?.close?.();
    } catch {
      /* ignore */
    }
  }
}

function opName(op) {
  if (op == null) return "";
  if (typeof op === "string") return op;
  return String(op.op || "");
}

function isPureCoordinateType(op) {
  if (!op || typeof op !== "object") return false;
  if (opName(op) !== "type") return false;
  return op.x != null && op.y != null && op.index == null && !op.selector && !op.text;
}

/**
 * Mid-batch checkpoint cadence. mode==='off' disables all sampling.
 */
export function shouldCheckpointStep({
  op,
  index,
  nextOp,
  totalSteps,
  mode = "canvas",
  cumulativeDragPx = 0,
} = {}) {
  if (mode === "off") return false;
  const name = opName(op);
  const next = opName(nextOp);
  if (name === "click" && (next === "type" || next === "keys")) return true;
  if (isPureCoordinateType(op)) return true;
  const i = finiteNumber(index, -1);
  if (i >= 0 && (i + 1) % 4 === 0) return true;
  if (finiteNumber(cumulativeDragPx) > 80) return true;
  if (name === "wait") return true;
  void totalSteps;
  return false;
}

function tagEvent(payload = {}) {
  return { ...payload, principal: "watchdog", attended: false };
}

/**
 * 3-tier Live Watch noop backoff. Emitted events are always unattended watchdog signals.
 */
export function createLiveWatchController(opts = {}) {
  const activeIntervalMs = finiteNumber(opts.liveActiveIntervalMs, WATCHDOG_DEFAULTS.liveActiveIntervalMs);
  const backoffIntervalMs = finiteNumber(opts.liveBackoffIntervalMs, WATCHDOG_DEFAULTS.liveBackoffIntervalMs);
  const backoffRatio = finiteNumber(opts.liveBackoffRatio, WATCHDOG_DEFAULTS.liveBackoffRatio);
  const archiveIntervalMs = finiteNumber(opts.liveArchiveIntervalMs, WATCHDOG_DEFAULTS.liveArchiveIntervalMs);
  const archiveRatio = finiteNumber(opts.liveArchiveRatio, WATCHDOG_DEFAULTS.liveArchiveRatio);
  const activeRatio = finiteNumber(opts.liveActiveRatio, WATCHDOG_DEFAULTS.disturbanceRatio);

  let consecutiveNoops = 0;
  let lastEmitAt = Number.NEGATIVE_INFINITY;

  function tierState() {
    if (consecutiveNoops >= 6) {
      return {
        tier: "archive",
        intervalMs: archiveIntervalMs,
        ratioThreshold: archiveRatio,
        callLlm: false,
        archiveOnly: true,
      };
    }
    if (consecutiveNoops >= 3) {
      return {
        tier: "backoff",
        intervalMs: backoffIntervalMs,
        ratioThreshold: backoffRatio,
        callLlm: true,
        archiveOnly: false,
      };
    }
    return {
      tier: "active",
      intervalMs: activeIntervalMs,
      ratioThreshold: activeRatio,
      callLlm: true,
      archiveOnly: false,
    };
  }

  function snapshot() {
    return { consecutiveNoops, ...tierState() };
  }

  return {
    noteNoop() {
      consecutiveNoops += 1;
      return snapshot();
    },
    noteAction() {
      consecutiveNoops = 0;
      return snapshot();
    },
    resetBackoff() {
      consecutiveNoops = 0;
      return snapshot();
    },
    snapshot,
    observe({ ratio = 0, now = Date.now() } = {}) {
      const state = tierState();
      const r = finiteNumber(ratio);
      const t = finiteNumber(now, Date.now());
      const due = t - lastEmitAt >= state.intervalMs;
      const hot = r >= state.ratioThreshold;
      const emit = due && hot;
      if (emit) lastEmitAt = t;
      return {
        emit,
        ...state,
        consecutiveNoops,
        event: tagEvent({
          ratio: r,
          tier: state.tier,
          archiveOnly: state.archiveOnly,
          callLlm: state.callLlm && emit,
        }),
      };
    },
    emit(payload = {}) {
      return tagEvent(payload);
    },
  };
}
