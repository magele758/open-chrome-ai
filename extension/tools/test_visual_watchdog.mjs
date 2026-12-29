import assert from "node:assert/strict";
import {
  WATCHDOG_DEFAULTS,
  computeLumaGrid,
  cssRectToSourcePx,
  diffLumaGrids,
  decodeDataUrlToLumaGrid,
  shouldCheckpointStep,
  createLiveWatchController,
} from "../lib/agent/visual-watchdog.js";

const VW = 1280;
const VH = 720;
const GW = 64;
const GH = 36;
const TOTAL = GW * GH;
const VIEWPORT = { width: VW, height: VH };

function fillGrid(value = 128) {
  const grid = new Uint8Array(TOTAL);
  grid.fill(value);
  return grid;
}

function paintTiles(grid, tiles, value) {
  for (const [tx, ty] of tiles) {
    grid[ty * GW + tx] = value;
  }
  return grid;
}

function patternGrid() {
  const grid = new Uint8Array(TOTAL);
  for (let ty = 0; ty < GH; ty++) {
    for (let tx = 0; tx < GW; tx++) {
      grid[ty * GW + tx] = (tx * 17 + ty * 13) % 256;
    }
  }
  return grid;
}

function shiftGridX(src, dx) {
  const out = new Uint8Array(TOTAL);
  for (let ty = 0; ty < GH; ty++) {
    for (let tx = 0; tx < GW; tx++) {
      const sx = tx - dx;
      out[ty * GW + tx] = sx >= 0 && sx < GW ? src[ty * GW + sx] : 16;
    }
  }
  return out;
}

function makeRgba(width, height, fill = [128, 128, 128, 255]) {
  const rgba = new Uint8ClampedArray(width * height * 4);
  for (let i = 0; i < width * height; i++) {
    rgba[i * 4] = fill[0];
    rgba[i * 4 + 1] = fill[1];
    rgba[i * 4 + 2] = fill[2];
    rgba[i * 4 + 3] = fill[3];
  }
  return rgba;
}

function paintRgbaRect(rgba, width, rect, rgb) {
  const x0 = Math.max(0, Math.floor(rect.x));
  const y0 = Math.max(0, Math.floor(rect.y));
  const x1 = Math.min(width, Math.ceil(rect.x + rect.width));
  const height = rgba.length / (width * 4);
  const y1 = Math.min(height, Math.ceil(rect.y + rect.height));
  for (let y = y0; y < y1; y++) {
    for (let x = x0; x < x1; x++) {
      const i = (y * width + x) * 4;
      rgba[i] = rgb[0];
      rgba[i + 1] = rgb[1];
      rgba[i + 2] = rgb[2];
      rgba[i + 3] = 255;
    }
  }
}

function tileRange(x0, y0, x1, y1) {
  const tiles = [];
  for (let ty = y0; ty <= y1; ty++) {
    for (let tx = x0; tx <= x1; tx++) tiles.push([tx, ty]);
  }
  return tiles;
}

// ---------------------------------------------------------------------------
// defaults
// ---------------------------------------------------------------------------
{
  assert.equal(Object.isFrozen(WATCHDOG_DEFAULTS), true);
  assert.deepEqual(
    { ...WATCHDOG_DEFAULTS },
    {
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
    },
  );
}

// ---------------------------------------------------------------------------
// computeLumaGrid: Rec.601 rounding, no DOM
// ---------------------------------------------------------------------------
{
  const rgba = makeRgba(64, 36, [255, 0, 0, 255]);
  const grid = computeLumaGrid(rgba, 64, 36);
  assert.equal(grid instanceof Uint8Array, true);
  assert.equal(grid.length, TOTAL);
  const expected = Math.round(0.299 * 255 + 0.587 * 0 + 0.114 * 0);
  assert.equal(grid[0], expected);
  assert.equal(grid[TOTAL - 1], expected);
}

{
  const srcW = 128;
  const srcH = 72;
  const rgba = makeRgba(srcW, srcH, [10, 20, 30, 255]);
  paintRgbaRect(rgba, srcW, { x: 20, y: 20, width: 40, height: 40 }, [200, 200, 200]);
  const cropped = computeLumaGrid(rgba, srcW, srcH, {
    gridW: 32,
    gridH: 32,
    roiPx: { x: 20, y: 20, width: 40, height: 40 },
  });
  assert.equal(cropped.length, 32 * 32);
  assert.equal(cropped[0], 200);
  assert.equal(cropped[32 * 32 - 1], 200);

  const clamped = computeLumaGrid(rgba, srcW, srcH, {
    gridW: 8,
    gridH: 8,
    roiPx: { x: -10, y: -10, width: 1000, height: 1000 },
  });
  assert.equal(clamped.length, 64);
}

// ---------------------------------------------------------------------------
// cssRectToSourcePx: DPR 1x / 2x / 3x
// ---------------------------------------------------------------------------
{
  const css = { x: 10, y: 10, width: 20, height: 20 };
  assert.deepEqual(cssRectToSourcePx(css, VIEWPORT, 1280, 720), {
    x: 10,
    y: 10,
    width: 20,
    height: 20,
  });
  assert.deepEqual(cssRectToSourcePx(css, VIEWPORT, 2560, 1440), {
    x: 20,
    y: 20,
    width: 40,
    height: 40,
  });
  assert.deepEqual(cssRectToSourcePx(css, VIEWPORT, 3840, 2160), {
    x: 30,
    y: 30,
    width: 60,
    height: 60,
  });
}

// DPR=2 CSS ROI (10,10,20,20) crops source pixels (20,20,40,40)
{
  const srcW = 2560;
  const srcH = 1440;
  const rgba = makeRgba(srcW, srcH, [0, 0, 0, 255]);
  paintRgbaRect(rgba, srcW, { x: 20, y: 20, width: 40, height: 40 }, [255, 255, 255]);
  const roiPx = cssRectToSourcePx({ x: 10, y: 10, width: 20, height: 20 }, VIEWPORT, srcW, srcH);
  assert.deepEqual(roiPx, { x: 20, y: 20, width: 40, height: 40 });
  const grid = computeLumaGrid(rgba, srcW, srcH, { gridW: 32, gridH: 32, roiPx });
  assert.equal(grid[0], 255);
  assert.equal(grid[32 * 16 + 16], 255);
}

// ---------------------------------------------------------------------------
// identical frames → ratio 0 / zero_change
// ---------------------------------------------------------------------------
{
  const a = fillGrid(90);
  const diff = diffLumaGrids(a, a, { viewport: VIEWPORT });
  assert.equal(diff.ratio, 0);
  assert.equal(diff.tilesChanged, 0);
  assert.equal(diff.totalTiles, TOTAL);
  assert.equal(diff.class, "zero_change");
  assert.equal(diff.shiftDetected, false);
}

// ---------------------------------------------------------------------------
// Δ=14 ignored, Δ=15 counted; single-tile ratio = 1/2304
// ---------------------------------------------------------------------------
{
  const prev = fillGrid(128);
  const d14 = fillGrid(128);
  d14[18 * GW + 32] = 128 + 14;
  const diff14 = diffLumaGrids(prev, d14, { viewport: VIEWPORT });
  assert.equal(diff14.tilesChanged, 0);
  assert.equal(diff14.ratio, 0);
  assert.equal(diff14.class, "zero_change");

  const d15 = fillGrid(128);
  d15[18 * GW + 32] = 128 + 15;
  const diff15 = diffLumaGrids(prev, d15, { viewport: VIEWPORT });
  assert.equal(diff15.tilesChanged, 1);
  assert.equal(diff15.totalTiles, TOTAL);
  assert.equal(diff15.ratio, 1 / TOTAL);
  assert.ok(diff15.ratio < WATCHDOG_DEFAULTS.zeroChangeRatio);
}

// ---------------------------------------------------------------------------
// caret 8×16 CSS → benign_caret (even though ratio < 0.004)
// ---------------------------------------------------------------------------
{
  const srcW = VW;
  const srcH = VH;
  const prevRgba = makeRgba(srcW, srcH, [128, 128, 128, 255]);
  const nextRgba = makeRgba(srcW, srcH, [128, 128, 128, 255]);
  paintRgbaRect(nextRgba, srcW, { x: 400, y: 360, width: 8, height: 16 }, [255, 255, 255]);
  const prev = computeLumaGrid(prevRgba, srcW, srcH);
  const next = computeLumaGrid(nextRgba, srcW, srcH);
  const diff = diffLumaGrids(prev, next, {
    viewport: VIEWPORT,
    lastActionPointCss: { x: 404, y: 368 },
    expectVisual: true,
  });
  assert.ok(diff.tilesChanged > 0 && diff.tilesChanged <= WATCHDOG_DEFAULTS.caretMaxTiles);
  assert.ok(diff.ratio < WATCHDOG_DEFAULTS.zeroChangeRatio);
  assert.equal(diff.class, "benign_caret");
}

// 8×16 caret that straddles a tile boundary still suppresses as benign_caret
{
  const srcW = VW;
  const srcH = VH;
  const prevRgba = makeRgba(srcW, srcH, [128, 128, 128, 255]);
  const nextRgba = makeRgba(srcW, srcH, [128, 128, 128, 255]);
  paintRgbaRect(nextRgba, srcW, { x: 396, y: 360, width: 8, height: 16 }, [255, 255, 255]);
  const diff = diffLumaGrids(
    computeLumaGrid(prevRgba, srcW, srcH),
    computeLumaGrid(nextRgba, srcW, srcH),
    {
      viewport: VIEWPORT,
      lastActionPointCss: { x: 400, y: 368 },
      expectVisual: true,
    },
  );
  assert.ok(diff.tilesChanged >= 2);
  assert.equal(diff.class, "benign_caret");
}

// caret far from last action is not suppressed
{
  const prev = fillGrid(128);
  const next = fillGrid(128);
  paintTiles(next, [[20, 18]], 200);
  const diff = diffLumaGrids(prev, next, {
    viewport: VIEWPORT,
    lastActionPointCss: { x: 20, y: 20 },
  });
  assert.notEqual(diff.class, "benign_caret");
}

// ---------------------------------------------------------------------------
// canvas stroke 200×8 → expected_local
// ---------------------------------------------------------------------------
{
  const prev = fillGrid(128);
  const next = fillGrid(128);
  // CSS {x:100,y:596,w:200,h:8} → tiles tx 5..14, ty 29
  paintTiles(next, tileRange(5, 29, 14, 29), 210);
  const diff = diffLumaGrids(prev, next, {
    viewport: VIEWPORT,
    lastActionPointCss: { x: 200, y: 600 },
    expectVisual: true,
  });
  assert.equal(diff.tilesChanged, 10);
  assert.ok(diff.ratio > WATCHDOG_DEFAULTS.zeroChangeRatio);
  assert.ok(diff.ratio < WATCHDOG_DEFAULTS.disturbanceRatio);
  assert.equal(diff.class, "expected_local");
}

// ---------------------------------------------------------------------------
// full-frame pan/scroll → external_disturbance
// ---------------------------------------------------------------------------
{
  const prev = patternGrid();
  const next = shiftGridX(prev, 2);
  const diff = diffLumaGrids(prev, next, {
    viewport: VIEWPORT,
    lastActionPointCss: { x: 640, y: 360 },
    expectVisual: true,
  });
  assert.ok(diff.ratio >= WATCHDOG_DEFAULTS.disturbanceRatio);
  assert.equal(diff.shiftDetected, true);
  assert.equal(diff.class, "external_disturbance");
}

// large local change far from last action → external_disturbance
{
  const prev = fillGrid(128);
  const next = fillGrid(128);
  paintTiles(next, tileRange(40, 20, 49, 26), 220); // 10×7 = 70 tiles ≈ 3.04%
  const diff = diffLumaGrids(prev, next, {
    viewport: VIEWPORT,
    lastActionPointCss: { x: 40, y: 40 },
    expectVisual: true,
  });
  assert.ok(diff.ratio >= WATCHDOG_DEFAULTS.disturbanceRatio);
  assert.equal(diff.shiftDetected, false);
  assert.equal(diff.class, "external_disturbance");
}

// ---------------------------------------------------------------------------
// center popup → unexpected_modal
// ---------------------------------------------------------------------------
{
  const prev = fillGrid(128);
  const next = fillGrid(128);
  // CSS {x:320,y:180,w:640,h:360} → tiles tx 16..47, ty 9..26 = 576 tiles, ratio 0.25
  paintTiles(next, tileRange(16, 9, 47, 26), 240);
  const diff = diffLumaGrids(prev, next, {
    viewport: VIEWPORT,
    expectVisual: false,
  });
  assert.equal(diff.tilesChanged, 576);
  assert.equal(diff.ratio, 576 / TOTAL);
  assert.ok(diff.ratio >= 0.12);
  const cx = diff.changedRectNorm.x + diff.changedRectNorm.width / 2;
  const cy = diff.changedRectNorm.y + diff.changedRectNorm.height / 2;
  assert.ok(cx >= 0.2 && cx <= 0.8);
  assert.ok(cy >= 0.2 && cy <= 0.8);
  assert.equal(diff.class, "unexpected_modal");

  const afterFarClick = diffLumaGrids(prev, next, {
    viewport: VIEWPORT,
    lastActionPointCss: { x: 40, y: 40 },
    expectVisual: true,
  });
  assert.equal(afterFarClick.class, "unexpected_modal");
}

// ---------------------------------------------------------------------------
// ignoreRectsCss masks tiles out of the diff
// ---------------------------------------------------------------------------
{
  const prev = fillGrid(128);
  const next = fillGrid(128);
  paintTiles(next, [[0, 0]], 200);
  const masked = diffLumaGrids(prev, next, {
    viewport: VIEWPORT,
    ignoreRectsCss: [{ x: 0, y: 0, width: 20, height: 20 }],
  });
  assert.equal(masked.tilesChanged, 0);
  assert.equal(masked.class, "zero_change");
}

// ---------------------------------------------------------------------------
// benign_animation: identical small region while !expectVisual
// ---------------------------------------------------------------------------
{
  const prev = fillGrid(128);
  const next = fillGrid(128);
  paintTiles(next, tileRange(5, 29, 14, 29), 210);
  const first = diffLumaGrids(prev, next, {
    viewport: VIEWPORT,
    lastActionPointCss: { x: 200, y: 600 },
    expectVisual: false,
  });
  const second = diffLumaGrids(prev, next, {
    viewport: VIEWPORT,
    lastActionPointCss: { x: 200, y: 600 },
    expectVisual: false,
    prevDiff: first,
  });
  assert.equal(second.class, "benign_animation");
}

// ---------------------------------------------------------------------------
// decode failure must not masquerade as zero_change
// ---------------------------------------------------------------------------
{
  const result = await decodeDataUrlToLumaGrid("data:image/png;base64,AAAA", {
    viewport: VIEWPORT,
  });
  assert.equal(result.ok, false);
  assert.equal(result.reason, "watchdog_unavailable");
  assert.equal(result.class, undefined);
  assert.notEqual(result.ratio, 0);
}

// ---------------------------------------------------------------------------
// shouldCheckpointStep cadence
// ---------------------------------------------------------------------------
{
  assert.equal(
    shouldCheckpointStep({ op: "wait", index: 0, nextOp: null, totalSteps: 8, mode: "off" }),
    false,
  );
  assert.equal(
    shouldCheckpointStep({
      op: "click",
      index: 0,
      nextOp: "type",
      totalSteps: 8,
      mode: "canvas",
    }),
    true,
  );
  assert.equal(
    shouldCheckpointStep({
      op: "click",
      index: 0,
      nextOp: "keys",
      totalSteps: 8,
    }),
    true,
  );
  assert.equal(
    shouldCheckpointStep({
      op: "click",
      index: 0,
      nextOp: "hover",
      totalSteps: 8,
    }),
    false,
  );
  assert.equal(
    shouldCheckpointStep({
      op: { op: "type", x: 120, y: 80, value: "hi" },
      index: 1,
      nextOp: "wait",
      totalSteps: 8,
    }),
    true,
  );
  assert.equal(
    shouldCheckpointStep({
      op: "hover",
      index: 3,
      nextOp: "hover",
      totalSteps: 8,
    }),
    true,
    "every 4th step (1-based index 4)",
  );
  assert.equal(
    shouldCheckpointStep({
      op: "hover",
      index: 1,
      nextOp: "hover",
      totalSteps: 8,
    }),
    false,
  );
  assert.equal(
    shouldCheckpointStep({
      op: "drag",
      index: 1,
      nextOp: "hover",
      totalSteps: 8,
      cumulativeDragPx: 81,
    }),
    true,
  );
  assert.equal(
    shouldCheckpointStep({
      op: "drag",
      index: 1,
      nextOp: "hover",
      totalSteps: 8,
      cumulativeDragPx: 80,
    }),
    false,
  );
  assert.equal(
    shouldCheckpointStep({
      op: "wait",
      index: 2,
      nextOp: "click",
      totalSteps: 8,
    }),
    true,
  );
}

// ---------------------------------------------------------------------------
// 3-tier Live Watch backoff + principal/attended invariant
// ---------------------------------------------------------------------------
{
  const watch = createLiveWatchController();
  const t0 = 1_000_000;

  const active = watch.observe({ ratio: 0.04, now: t0 });
  assert.equal(active.emit, true);
  assert.equal(active.tier, "active");
  assert.equal(active.intervalMs, WATCHDOG_DEFAULTS.liveActiveIntervalMs);
  assert.equal(active.callLlm, true);
  assert.equal(active.event.principal, "watchdog");
  assert.equal(active.event.attended, false);

  watch.noteNoop();
  watch.noteNoop();
  const stillActive = watch.snapshot();
  assert.equal(stillActive.consecutiveNoops, 2);
  assert.equal(stillActive.tier, "active");

  watch.noteNoop();
  const backoff = watch.snapshot();
  assert.equal(backoff.consecutiveNoops, 3);
  assert.equal(backoff.tier, "backoff");
  assert.equal(backoff.intervalMs, WATCHDOG_DEFAULTS.liveBackoffIntervalMs);
  assert.equal(backoff.ratioThreshold, WATCHDOG_DEFAULTS.liveBackoffRatio);
  assert.equal(backoff.callLlm, true);

  const tooSmall = watch.observe({ ratio: 0.1, now: t0 + 10_000 });
  assert.equal(tooSmall.emit, false);
  assert.equal(tooSmall.event.principal, "watchdog");
  assert.equal(tooSmall.event.attended, false);

  const backoffHit = watch.observe({ ratio: 0.16, now: t0 + 10_000 });
  assert.equal(backoffHit.emit, true);
  assert.equal(backoffHit.tier, "backoff");
  assert.equal(backoffHit.callLlm, true);
  assert.equal(backoffHit.event.principal, "watchdog");
  assert.equal(backoffHit.event.attended, false);

  watch.noteNoop();
  watch.noteNoop();
  watch.noteNoop();
  const archive = watch.snapshot();
  assert.equal(archive.consecutiveNoops, 6);
  assert.equal(archive.tier, "archive");
  assert.equal(archive.intervalMs, WATCHDOG_DEFAULTS.liveArchiveIntervalMs);
  assert.equal(archive.ratioThreshold, WATCHDOG_DEFAULTS.liveArchiveRatio);
  assert.equal(archive.callLlm, false);
  assert.equal(archive.archiveOnly, true);

  const archiveSkip = watch.observe({ ratio: 0.16, now: t0 + 20_000 });
  assert.equal(archiveSkip.emit, false);
  assert.equal(archiveSkip.callLlm, false);

  const archiveHit = watch.observe({ ratio: 0.2, now: t0 + 20_000 });
  assert.equal(archiveHit.emit, true);
  assert.equal(archiveHit.archiveOnly, true);
  assert.equal(archiveHit.callLlm, false);
  assert.equal(archiveHit.event.principal, "watchdog");
  assert.equal(archiveHit.event.attended, false);

  watch.resetBackoff();
  const restored = watch.snapshot();
  assert.equal(restored.consecutiveNoops, 0);
  assert.equal(restored.tier, "active");
  assert.equal(restored.callLlm, true);
}

console.log(
  "PASS visual watchdog: tile-diff thresholds, caret/stroke/pan/modal classes, DPR ROI, checkpoint cadence, 3-tier live backoff",
);
