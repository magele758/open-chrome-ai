import assert from "node:assert/strict";
import { computeGridSpec, overlayCoordinateGrid } from "../lib/agent/visual-grid.js";

function multiplesInRange(step, start, end) {
  const out = [];
  const first = Math.ceil(start / step) * step;
  for (let v = first; v <= end; v += step) {
    if (v >= start && v <= end) out.push(v);
  }
  return out;
}

function createMockCanvas() {
  const ops = [];
  const ctx = {
    strokeStyle: "",
    fillStyle: "",
    lineWidth: 1,
    font: "",
    textAlign: "left",
    textBaseline: "alphabetic",
    globalAlpha: 1,
    save() {
      ops.push({ op: "save" });
    },
    restore() {
      ops.push({ op: "restore" });
    },
    beginPath() {
      ops.push({ op: "beginPath" });
    },
    closePath() {},
    moveTo(x, y) {
      ops.push({ op: "moveTo", x, y });
    },
    lineTo(x, y) {
      ops.push({ op: "lineTo", x, y });
    },
    stroke() {
      ops.push({ op: "stroke", strokeStyle: this.strokeStyle, lineWidth: this.lineWidth });
    },
    fill() {
      ops.push({ op: "fill", fillStyle: this.fillStyle });
    },
    fillRect(x, y, w, h) {
      ops.push({ op: "fillRect", x, y, w, h, fillStyle: this.fillStyle });
    },
    strokeRect(x, y, w, h) {
      ops.push({ op: "strokeRect", x, y, w, h, strokeStyle: this.strokeStyle });
    },
    clearRect() {},
    rect(x, y, w, h) {
      ops.push({ op: "rect", x, y, w, h });
    },
    roundRect(x, y, w, h) {
      ops.push({ op: "roundRect", x, y, w, h });
    },
    arc() {},
    clip() {},
    translate() {},
    scale() {},
    setTransform() {},
    drawImage(...args) {
      ops.push({ op: "drawImage", args });
    },
    fillText(text, x, y) {
      ops.push({
        op: "fillText",
        text: String(text),
        x,
        y,
        fillStyle: this.fillStyle,
        font: this.font,
      });
    },
    strokeText(text, x, y) {
      ops.push({ op: "strokeText", text: String(text), x, y });
    },
    measureText(text) {
      return { width: String(text).length * 7 };
    },
  };
  const canvas = {
    width: 0,
    height: 0,
    ops,
    getContext() {
      return ctx;
    },
    toDataURL(mimeType = "image/png", quality) {
      ops.push({ op: "toDataURL", mimeType, quality, width: this.width, height: this.height });
      return `data:${mimeType};base64,MOCKGRID`;
    },
  };
  return canvas;
}

function mockLoader(width, height) {
  return async (dataUrl) => ({ width, height, src: dataUrl });
}

// ---------------------------------------------------------------------------
// computeGridSpec: full viewport defaults
// ---------------------------------------------------------------------------
{
  const spec = computeGridSpec({ viewportWidth: 1280, viewportHeight: 800 });
  assert.deepEqual(spec.viewport, { width: 1280, height: 800 });
  assert.deepEqual(spec.region, { x: 0, y: 0, width: 1280, height: 800 });
  assert.equal(spec.isCropped, false);
  assert.equal(spec.gridStep, 100);
  assert.equal(spec.minorStep, 50);
  assert.deepEqual(spec.verticalLines, multiplesInRange(100, 0, 1280));
  assert.deepEqual(spec.horizontalLines, multiplesInRange(100, 0, 800));
  assert.ok(spec.verticalLines.includes(0));
  assert.ok(spec.verticalLines.includes(1200));
  assert.ok(!spec.verticalLines.includes(1280), "1280 is not a multiple of 100");
  assert.ok(spec.horizontalLines.includes(800));
  assert.ok(spec.verticalLines.every((x) => x >= 0 && x <= 1280));
  assert.ok(spec.horizontalLines.every((y) => y >= 0 && y <= 800));
}

// invalid viewport falls back to 1280x800; non-integers round to positive ints
{
  const missing = computeGridSpec({});
  assert.deepEqual(missing.viewport, { width: 1280, height: 800 });
  assert.equal(missing.isCropped, false);

  const bad = computeGridSpec({ viewportWidth: 0, viewportHeight: -4 });
  assert.deepEqual(bad.viewport, { width: 1280, height: 800 });

  const nan = computeGridSpec({ viewportWidth: Number.NaN, viewportHeight: "nope" });
  assert.deepEqual(nan.viewport, { width: 1280, height: 800 });

  const rounded = computeGridSpec({ viewportWidth: 1280.6, viewportHeight: 799.4 });
  assert.deepEqual(rounded.viewport, { width: 1281, height: 799 });
}

// ---------------------------------------------------------------------------
// cropped region clamping
// ---------------------------------------------------------------------------
{
  const spec = computeGridSpec({
    viewportWidth: 1280,
    viewportHeight: 800,
    region: { x: -20, y: -8, width: 10, height: 12 },
  });
  assert.equal(spec.isCropped, true);
  assert.equal(spec.region.x, 0);
  assert.equal(spec.region.y, 0);
  assert.equal(spec.region.width, 40);
  assert.equal(spec.region.height, 40);
}

{
  const spec = computeGridSpec({
    viewportWidth: 1280,
    viewportHeight: 800,
    region: { x: 2000, y: 900, width: 400, height: 400 },
  });
  assert.equal(spec.isCropped, true);
  assert.equal(spec.region.x, 1279);
  assert.equal(spec.region.y, 799);
  assert.ok(spec.region.width >= 1);
  assert.ok(spec.region.height >= 1);
  assert.ok(spec.region.x + spec.region.width <= 1280);
  assert.ok(spec.region.y + spec.region.height <= 800);
}

{
  const spec = computeGridSpec({
    viewportWidth: 1280,
    viewportHeight: 800,
    region: { x: 100, y: 50, width: 5000, height: 5000 },
  });
  assert.equal(spec.region.x, 100);
  assert.equal(spec.region.y, 50);
  assert.equal(spec.region.width, 1180);
  assert.equal(spec.region.height, 750);
}

{
  const spec = computeGridSpec({
    viewportWidth: 1280,
    viewportHeight: 800,
    region: { x: 80.4, y: 40.6, width: 200.2, height: 160.8 },
  });
  assert.equal(spec.isCropped, true);
  assert.equal(spec.region.x, 80);
  assert.equal(spec.region.y, 41);
  assert.equal(spec.region.width, 200);
  assert.equal(spec.region.height, 161);
}

// ---------------------------------------------------------------------------
// auto gridStep 100 / 50 / 25 and explicit clamp
// ---------------------------------------------------------------------------
{
  const large = computeGridSpec({ viewportWidth: 1280, viewportHeight: 800 });
  assert.equal(large.gridStep, 100);
  assert.equal(large.minorStep, 50);

  const mid = computeGridSpec({
    viewportWidth: 1280,
    viewportHeight: 800,
    region: { x: 0, y: 0, width: 400, height: 300 },
  });
  assert.equal(Math.max(mid.region.width, mid.region.height), 400);
  assert.equal(mid.gridStep, 50);
  assert.equal(mid.minorStep, 25);

  const at640 = computeGridSpec({
    viewportWidth: 1280,
    viewportHeight: 800,
    region: { x: 0, y: 0, width: 640, height: 200 },
  });
  assert.equal(at640.gridStep, 50);

  const over640 = computeGridSpec({
    viewportWidth: 1280,
    viewportHeight: 800,
    region: { x: 0, y: 0, width: 641, height: 200 },
  });
  assert.equal(over640.gridStep, 100);

  const small = computeGridSpec({
    viewportWidth: 1280,
    viewportHeight: 800,
    region: { x: 10, y: 10, width: 200, height: 180 },
  });
  assert.equal(small.gridStep, 25);
  assert.equal(small.minorStep, 0);

  const at260 = computeGridSpec({
    viewportWidth: 1280,
    viewportHeight: 800,
    region: { x: 0, y: 0, width: 260, height: 100 },
  });
  assert.equal(at260.gridStep, 25);

  const over260 = computeGridSpec({
    viewportWidth: 1280,
    viewportHeight: 800,
    region: { x: 0, y: 0, width: 261, height: 100 },
  });
  assert.equal(over260.gridStep, 50);
}

{
  const low = computeGridSpec({ viewportWidth: 1280, viewportHeight: 800, gridStep: 10 });
  assert.equal(low.gridStep, 25);
  assert.equal(low.minorStep, 0);

  const high = computeGridSpec({ viewportWidth: 1280, viewportHeight: 800, gridStep: 999 });
  assert.equal(high.gridStep, 200);
  assert.equal(high.minorStep, 100);

  const explicit = computeGridSpec({ viewportWidth: 1280, viewportHeight: 800, gridStep: 52.4 });
  assert.equal(explicit.gridStep, 52);
  assert.equal(explicit.minorStep, 26);

  const ignored = computeGridSpec({
    viewportWidth: 1280,
    viewportHeight: 800,
    gridStep: Number.POSITIVE_INFINITY,
  });
  assert.equal(ignored.gridStep, 100, "non-finite gridStep falls back to auto");
}

// cropped lines stay in ORIGINAL viewport CSS pixels
{
  const spec = computeGridSpec({
    viewportWidth: 1280,
    viewportHeight: 800,
    region: { x: 50, y: 70, width: 200, height: 160 },
    gridStep: 50,
  });
  assert.deepEqual(spec.verticalLines, multiplesInRange(50, 50, 250));
  assert.deepEqual(spec.horizontalLines, multiplesInRange(50, 70, 230));
  assert.ok(spec.verticalLines.includes(50));
  assert.ok(spec.verticalLines.includes(250));
  assert.ok(spec.horizontalLines.includes(100));
  assert.ok(!spec.verticalLines.includes(0), "lines are viewport coords, not crop-local");
}

// ---------------------------------------------------------------------------
// intersections: sparse labels, skip 32px ruler gutters
// ---------------------------------------------------------------------------
{
  const spec = computeGridSpec({ viewportWidth: 1280, viewportHeight: 800 });
  assert.ok(spec.verticalLines.length > 4);
  assert.ok(spec.horizontalLines.length > 4);
  assert.ok(spec.intersections.length > 0);
  for (const pt of spec.intersections) {
    assert.ok(spec.verticalLines.includes(pt.x));
    assert.ok(spec.horizontalLines.includes(pt.y));
    assert.ok(pt.x >= spec.region.x + 32, `intersection x=${pt.x} too close to left ruler`);
    assert.ok(pt.y >= spec.region.y + 32, `intersection y=${pt.y} too close to top ruler`);
    assert.ok(pt.x <= spec.region.x + spec.region.width);
    assert.ok(pt.y <= spec.region.y + spec.region.height);
  }
  const xs = [...new Set(spec.intersections.map((p) => p.x))].sort((a, b) => a - b);
  const ys = [...new Set(spec.intersections.map((p) => p.y))].sort((a, b) => a - b);
  assert.ok(xs.length < spec.verticalLines.length, "x labels should be sparser than every major line");
  assert.ok(ys.length < spec.horizontalLines.length, "y labels should be sparser than every major line");
  assert.ok(!spec.intersections.some((p) => p.x === 0 || p.y === 0));
}

{
  const spec = computeGridSpec({
    viewportWidth: 1280,
    viewportHeight: 800,
    region: { x: 100, y: 80, width: 80, height: 80 },
    gridStep: 25,
  });
  assert.ok(spec.verticalLines.length <= 4);
  assert.ok(spec.horizontalLines.length <= 4);
  for (const x of spec.verticalLines) {
    for (const y of spec.horizontalLines) {
      const nearRuler = x < spec.region.x + 32 || y < spec.region.y + 32;
      const found = spec.intersections.some((p) => p.x === x && p.y === y);
      if (nearRuler) assert.equal(found, false, `(${x},${y}) is inside the 32px ruler gutter`);
      else assert.equal(found, true, `(${x},${y}) should be labeled when each axis has <= 4 lines`);
    }
  }
}

// ---------------------------------------------------------------------------
// overlayCoordinateGrid: headless / missing input fallback
// ---------------------------------------------------------------------------
{
  const dataUrl = "data:image/png;base64,AAAA";
  const result = await overlayCoordinateGrid(dataUrl, {
    viewportWidth: 1280,
    viewportHeight: 800,
  });
  assert.equal(result.annotated, false);
  assert.equal(result.dataUrl, dataUrl);
  assert.equal(result.gridStep, 100);
  assert.deepEqual(result.viewport, { width: 1280, height: 800 });
  assert.equal(result.isCropped, false);
}

{
  const result = await overlayCoordinateGrid("", {
    viewportWidth: 800,
    viewportHeight: 600,
    loadImage: mockLoader(800, 600),
    createCanvas: () => createMockCanvas(),
  });
  assert.equal(result.annotated, false);
  assert.equal(result.dataUrl, "");
}

{
  const dataUrl = "data:image/png;base64,BBBB";
  const result = await overlayCoordinateGrid(dataUrl, {
    viewportWidth: 640,
    viewportHeight: 480,
    loadImage: mockLoader(640, 480),
  });
  assert.equal(result.annotated, false, "loadImage without a canvas still falls back");
  assert.equal(result.dataUrl, dataUrl);
}

{
  const dataUrl = "data:image/png;base64,NOCANVAS";
  const reqRegion = { x: 100, y: 50, width: 200, height: 150 };
  const result = await overlayCoordinateGrid(dataUrl, {
    viewportWidth: 640,
    viewportHeight: 400,
    region: reqRegion,
  });
  assert.equal(result.annotated, false);
  assert.equal(result.isCropped, false, "fallback returns uncropped original image");
  assert.deepEqual(result.region, { x: 0, y: 0, width: 640, height: 400 });
  assert.deepEqual(result.requestedRegion, reqRegion);
  assert.equal(result.dataUrl, dataUrl);
}

{
  const dataUrl = "data:image/png;base64,NOVIEWPORT";
  const reqRegion = { x: 10, y: 20, width: 100, height: 80 };
  const result = await overlayCoordinateGrid(dataUrl, {
    region: reqRegion,
    loadImage: mockLoader(1920, 1080),
    createCanvas: () => assert.fail("must not draw fake 1280x800 grid when viewport is unknown"),
  });
  assert.equal(result.annotated, false);
  assert.equal(result.isCropped, false);
  assert.equal(result.viewport, null);
  assert.equal(result.region, null);
  assert.deepEqual(result.requestedRegion, reqRegion);
  assert.equal(result.dataUrl, dataUrl);
  assert.match(result.error, /viewport/i);
}

// ---------------------------------------------------------------------------
// overlayCoordinateGrid: Retina 2x DPR mapping, labels, crop rect
// ---------------------------------------------------------------------------
{
  const canvases = [];
  const dataUrl = "data:image/jpeg;base64,FULL";
  const result = await overlayCoordinateGrid(dataUrl, {
    viewportWidth: 1280,
    viewportHeight: 800,
    mimeType: "image/jpeg",
    quality: 0.88,
    loadImage: mockLoader(2560, 1600),
    createCanvas: (w, h) => {
      const canvas = createMockCanvas();
      canvas.width = w;
      canvas.height = h;
      canvases.push(canvas);
      return canvas;
    },
  });
  assert.equal(result.annotated, true);
  assert.equal(result.dataUrl, "data:image/jpeg;base64,MOCKGRID");
  assert.equal(result.isCropped, false);
  assert.equal(result.gridStep, 100);
  assert.equal(canvases.length, 1);
  assert.equal(canvases[0].width, 1440, "full viewport caps natural width at 1440");
  assert.equal(canvases[0].height, 900);

  const ops = canvases[0].ops;
  const draw = ops.find((o) => o.op === "drawImage");
  assert.ok(draw, "source image is drawn first");
  const texts = ops.filter((o) => o.op === "fillText").map((o) => o.text);
  assert.ok(texts.some((t) => t === "100" || t.includes("100")), "top/left rulers use original CSS x/y");
  assert.ok(texts.some((t) => t === "800" || t.includes("800")));
  assert.ok(
    texts.some((t) => /\(?\s*200\s*,\s*200\s*\)?/.test(t)),
    "intersection tags use original viewport CSS coordinates",
  );
  const strokes = ops.filter((o) => o.op === "stroke").map((o) => o.strokeStyle);
  assert.ok(strokes.some((s) => String(s).includes("37, 99, 235") && String(s).includes("0.24")));
  assert.ok(strokes.some((s) => String(s).includes("37, 99, 235") && String(s).includes("0.10")));
  const exported = ops.find((o) => o.op === "toDataURL");
  assert.equal(exported.mimeType, "image/jpeg");
  assert.equal(exported.quality, 0.88);
}

{
  const canvases = [];
  const dataUrl = "data:image/png;base64,CROP";
  const result = await overlayCoordinateGrid(dataUrl, {
    viewportWidth: 640,
    viewportHeight: 400,
    region: { x: 100, y: 50, width: 200, height: 150 },
    loadImage: mockLoader(1280, 800),
    createCanvas: (w, h) => {
      const canvas = createMockCanvas();
      canvas.width = w;
      canvas.height = h;
      canvases.push(canvas);
      return canvas;
    },
  });
  assert.equal(result.annotated, true);
  assert.equal(result.isCropped, true);
  assert.deepEqual(result.region, { x: 100, y: 50, width: 200, height: 150 });
  assert.equal(result.gridStep, 25);
  assert.equal(canvases.length, 1);
  assert.equal(canvases[0].width, 600, "crop upscales 3x toward ~960px max side");
  assert.equal(canvases[0].height, 450);

  const draw = canvases[0].ops.find((o) => o.op === "drawImage");
  assert.ok(draw);
  assert.equal(draw.args.length, 9, "cropped draw uses source rect");
  const [, sx, sy, sw, sh, dx, dy, dw, dh] = draw.args;
  assert.equal(sx, 200, "Retina 2x maps CSS x=100 to image x=200");
  assert.equal(sy, 100, "Retina 2x maps CSS y=50 to image y=100");
  assert.equal(sw, 400);
  assert.equal(sh, 300);
  assert.equal(dx, 0);
  assert.equal(dy, 0);
  assert.equal(dw, 600);
  assert.equal(dh, 450);

  const texts = canvases[0].ops.filter((o) => o.op === "fillText").map((o) => o.text);
  assert.ok(texts.some((t) => t === "100" || t.includes("100")), "crop rulers keep original CSS x");
  assert.ok(texts.some((t) => t === "50" || t.includes("50")), "crop rulers keep original CSS y");
  assert.ok(
    texts.some((t) => /\(?\s*150\s*,\s*100\s*\)?/.test(t) || /\(?\s*175\s*,\s*100\s*\)?/.test(t)),
    "cropped intersection tags stay in viewport CSS pixels",
  );
}

{
  const canvases = [];
  const result = await overlayCoordinateGrid("data:image/png;base64,SMALL", {
    viewportWidth: 800,
    viewportHeight: 600,
    loadImage: mockLoader(800, 600),
    createCanvas: (w, h) => {
      const canvas = createMockCanvas();
      canvas.width = w;
      canvas.height = h;
      canvases.push(canvas);
      return canvas;
    },
  });
  assert.equal(result.annotated, true);
  assert.equal(canvases[0].width, 800, "full viewport preserves natural width when <= 1440");
  assert.equal(canvases[0].height, 600);
}

// small crop with coarse gridStep tightens step so lines and labels are never empty
{
  const canvases = [];
  const result = await overlayCoordinateGrid("data:image/png;base64,TINY40", {
    viewportWidth: 1280,
    viewportHeight: 800,
    region: { x: 101, y: 101, width: 40, height: 40 },
    gridStep: 100,
    loadImage: mockLoader(1280, 800),
    createCanvas: (w, h) => {
      const canvas = createMockCanvas();
      canvas.width = w;
      canvas.height = h;
      canvases.push(canvas);
      return canvas;
    },
  });
  assert.equal(result.annotated, true);
  assert.equal(result.isCropped, true);
  assert.equal(result.gridStep, 25);
  assert.deepEqual(result.verticalLines, [125]);
  assert.deepEqual(result.horizontalLines, [125]);
  const ops = canvases[0].ops;
  assert.ok(ops.filter((o) => o.op === "stroke").length >= 2, "must draw both vertical and horizontal lines");
  const texts = ops.filter((o) => o.op === "fillText").map((o) => o.text);
  assert.ok(texts.filter((t) => t === "125").length >= 2, "must draw ruler labels for both axes");
}

// edge crop where even step 25 has no multiple on an axis still draws an anchor reference line and label
{
  const canvases = [];
  const result = await overlayCoordinateGrid("data:image/png;base64,EDGE1", {
    viewportWidth: 1280,
    viewportHeight: 800,
    region: { x: 1279, y: 799, width: 1, height: 1 },
    gridStep: 100,
    loadImage: mockLoader(1280, 800),
    createCanvas: (w, h) => {
      const canvas = createMockCanvas();
      canvas.width = w;
      canvas.height = h;
      canvases.push(canvas);
      return canvas;
    },
  });
  assert.equal(result.annotated, true);
  assert.equal(result.verticalLines.length, 1);
  assert.equal(result.horizontalLines.length, 1);
  assert.deepEqual(result.verticalLines, [1279]);
  assert.deepEqual(result.horizontalLines, [800]);
  const ops = canvases[0].ops;
  assert.ok(ops.filter((o) => o.op === "stroke").length >= 2);
  const texts = ops.filter((o) => o.op === "fillText").map((o) => o.text);
  assert.ok(texts.includes("1279"));
  assert.ok(texts.includes("800"));
}

console.log(
  "PASS visual grid: full viewport, crop clamping, auto gridStep 100/50/25, retina crop mapping, headless fallback",
);
