import assert from "node:assert/strict";
import { createRequire } from "node:module";
import {
  createAgentTools,
  checkHitlRequirement,
  resolveHitlTargetUrl,
} from "../lib/agent/tools.js";
import { createCdp } from "../lib/cdp.js";
import { createTabGate, lockModeForTool } from "../lib/agent/tab-gate.js";
import { systemPrompt } from "../lib/prompts.js";

/**
 * End-to-end Route A integration tests:
 * - screenshot(grid=true / region / gridStep) on active & background tabs + Retina 2x + headless fallback + validation
 * - input_batch via createAgentTools (single CDP session, Mod+ shortcuts, captureGrid + region, no raw dataUrl leak)
 * - checkStepSafety safety brakes inside createAgentTools input_batch (publish_send, delete, settings override, checkout, egress, pure-point bypass)
 * - Cross-module HITL / trust / tab-gate / systemPrompt integration
 */

async function withMockCanvasEnv({ imageWidth, imageHeight }, fn) {
  const prevOffscreenCanvas = globalThis.OffscreenCanvas;
  const prevImage = globalThis.Image;
  const prevCreateImageBitmap = globalThis.createImageBitmap;
  const prevDocument = globalThis.document;

  const canvases = [];
  const loadedImages = [];

  class MockOffscreenCanvas {
    constructor(width, height) {
      this.width = width;
      this.height = height;
      this.ops = [];
      const self = this;
      this._ctx = {
        strokeStyle: "",
        fillStyle: "",
        lineWidth: 1,
        font: "",
        textAlign: "left",
        textBaseline: "alphabetic",
        globalAlpha: 1,
        save() {
          self.ops.push({ op: "save" });
        },
        restore() {
          self.ops.push({ op: "restore" });
        },
        beginPath() {
          self.ops.push({ op: "beginPath" });
        },
        closePath() {},
        moveTo(x, y) {
          self.ops.push({ op: "moveTo", x, y });
        },
        lineTo(x, y) {
          self.ops.push({ op: "lineTo", x, y });
        },
        stroke() {
          self.ops.push({ op: "stroke", strokeStyle: this.strokeStyle, lineWidth: this.lineWidth });
        },
        fill() {
          self.ops.push({ op: "fill", fillStyle: this.fillStyle });
        },
        fillRect(x, y, w, h) {
          self.ops.push({ op: "fillRect", x, y, w, h, fillStyle: this.fillStyle });
        },
        strokeRect(x, y, w, h) {
          self.ops.push({ op: "strokeRect", x, y, w, h, strokeStyle: this.strokeStyle });
        },
        roundRect(x, y, w, h, r) {
          self.ops.push({ op: "roundRect", x, y, w, h, r });
        },
        quadraticCurveTo() {},
        drawImage(...args) {
          self.ops.push({ op: "drawImage", args });
        },
        fillText(text, x, y) {
          self.ops.push({
            op: "fillText",
            text: String(text),
            x,
            y,
            fillStyle: this.fillStyle,
            font: this.font,
          });
        },
        measureText(text) {
          return { width: String(text).length * 7 };
        },
      };
      canvases.push(this);
    }

    getContext(type) {
      if (type !== "2d") return null;
      return this._ctx;
    }

    toDataURL(mimeType = "image/jpeg", quality) {
      this.ops.push({ op: "toDataURL", mimeType, quality, width: this.width, height: this.height });
      return `data:${mimeType};base64,ANNOTATED_${this.width}x${this.height}`;
    }
  }

  class MockImage {
    constructor() {
      this.width = imageWidth;
      this.height = imageHeight;
      this.naturalWidth = imageWidth;
      this.naturalHeight = imageHeight;
      this._src = "";
      this.onload = null;
      this.onerror = null;
    }

    get src() {
      return this._src;
    }

    set src(value) {
      this._src = String(value || "");
      loadedImages.push({ src: this._src, width: this.width, height: this.height });
      queueMicrotask(() => {
        if (this._src) this.onload?.();
        else this.onerror?.(new Error("image load failed"));
      });
    }
  }

  globalThis.OffscreenCanvas = MockOffscreenCanvas;
  globalThis.Image = MockImage;
  globalThis.createImageBitmap = undefined;
  globalThis.document = undefined;

  try {
    return await fn({ canvases, loadedImages });
  } finally {
    globalThis.OffscreenCanvas = prevOffscreenCanvas;
    globalThis.Image = prevImage;
    globalThis.createImageBitmap = prevCreateImageBitmap;
    globalThis.document = prevDocument;
  }
}

async function withHeadlessEnv(fn) {
  const prevOffscreenCanvas = globalThis.OffscreenCanvas;
  const prevImage = globalThis.Image;
  const prevCreateImageBitmap = globalThis.createImageBitmap;
  const prevDocument = globalThis.document;

  globalThis.OffscreenCanvas = undefined;
  globalThis.Image = undefined;
  globalThis.createImageBitmap = undefined;
  globalThis.document = undefined;

  try {
    return await fn();
  } finally {
    globalThis.OffscreenCanvas = prevOffscreenCanvas;
    globalThis.Image = prevImage;
    globalThis.createImageBitmap = prevCreateImageBitmap;
    globalThis.document = prevDocument;
  }
}

function canvasProbe(opts) {
  if (opts.func.name === "inspectPointTarget") return [{ result: { found: true, match: "canvas" } }];
  if (opts.func.name === "inspectActiveTarget") return [{ result: { focused: false } }];
  return [{ result: null }];
}

function createHarness({
  tabs,
  activeTabId = 1,
  windowId = 10,
  settings = { cdpInput: true },
  getEgressPolicy,
  getBatchEgressPolicy,
  visibleShotDataUrl = "data:image/jpeg;base64,RAW_VISIBLE",
  cdpHandler = () => ({}),
  scriptHandler = canvasProbe,
} = {}) {
  const tabMap = new Map(
    (
      tabs || [
        { id: 1, windowId, active: true, url: "https://excalidraw.com/", title: "Excalidraw" },
        { id: 2, windowId, active: false, url: "https://whiteboard.example/board", title: "Whiteboard" },
      ]
    ).map((t) => [t.id, { ...t }]),
  );

  const cdpCalls = [];
  const lifecycle = [];
  const scriptCalls = [];
  const captureVisibleTabCalls = [];
  const tabUpdateCalls = [];
  const images = [];
  const progressEvents = [];

  let activeCdpHandler = cdpHandler;
  let activeScriptHandler = scriptHandler;

  let onCdpEvent;
  const cdp = createCdp({
    idleMs: 0,
    shortIdleMs: 0,
    api: {
      attach: async ({ tabId }) => {
        lifecycle.push({ tabId, action: "attach" });
      },
      detach: async ({ tabId }) => {
        lifecycle.push({ tabId, action: "detach" });
      },
      sendCommand: async ({ tabId }, method, params) => {
        cdpCalls.push({ tabId, method, params });
        return activeCdpHandler(method, params, tabId);
      },
      onEvent: { addListener(handler) { onCdpEvent = handler; } },
      onDetach: { addListener() {} },
    },
  });

  const origAcquire = cdp.acquire;
  cdp.acquire = async (tabId, opts) => {
    lifecycle.push({ tabId, action: "acquire" });
    const lease = await origAcquire(tabId, opts);
    return {
      ...lease,
      release() {
        lifecycle.push({ tabId, action: "release" });
        return lease.release();
      },
    };
  };

  globalThis.chrome = {
    tabs: {
      get: async (id) => {
        const tab = tabMap.get(Number(id));
        if (!tab) throw new Error(`No tab ${id}`);
        return tab;
      },
      query: async (q = {}) => {
        let rows = [...tabMap.values()];
        if (q.windowId != null) rows = rows.filter((t) => t.windowId === q.windowId);
        if (q.active != null) rows = rows.filter((t) => t.active === q.active);
        return rows;
      },
      update: async (id, props) => {
        tabUpdateCalls.push({ id, props });
        const tab = tabMap.get(Number(id));
        if (tab) Object.assign(tab, props);
        return tab;
      },
      captureVisibleTab: async (winId, opts) => {
        captureVisibleTabCalls.push({ winId, opts });
        return visibleShotDataUrl;
      },
    },
    scripting: {
      executeScript: async (opts) => {
        scriptCalls.push({ name: opts.func?.name || "", target: opts.target, args: opts.args });
        return activeScriptHandler(opts);
      },
    },
  };

  const tools = createAgentTools({
    getTabId: () => activeTabId,
    getWindowId: () => windowId,
    settings,
    cdp,
    setImage: (url) => images.push(url),
    onToolProgress: (ev) => progressEvents.push(ev),
    ...(getEgressPolicy ? { getEgressPolicy } : {}),
    ...(getBatchEgressPolicy ? { getBatchEgressPolicy } : {}),
  });
  const by = Object.fromEntries(tools.map((t) => [t.name, t]));

  return {
    by,
    cdp,
    tabMap,
    cdpCalls,
    lifecycle,
    scriptCalls,
    captureVisibleTabCalls,
    tabUpdateCalls,
    images,
    progressEvents,
    emitCdpEvent(method, params) { onCdpEvent({ tabId: activeTabId }, method, params); },
    setCdpHandler(fn) {
      activeCdpHandler = fn;
    },
    setScriptHandler(fn) {
      activeScriptHandler = fn;
    },
  };
}

// ---------------------------------------------------------------------------
// 1. screenshot with grid: true on active tab + Retina 2x mock canvas
// ---------------------------------------------------------------------------
await withMockCanvasEnv({ imageWidth: 2560, imageHeight: 1600 }, async ({ canvases, loadedImages }) => {
  const rawUrl = "data:image/jpeg;base64,RAW_ACTIVE_RETINA";
  const h = createHarness({
    visibleShotDataUrl: rawUrl,
    scriptHandler: (opts) => {
      if (opts.func.name === "readViewportDimensions") {
        return [{ result: { width: 1280, height: 800 } }];
      }
      return [{ result: null }];
    },
  });

  const reply = await h.by.screenshot.execute({ grid: true });

  assert.equal(h.captureVisibleTabCalls.length, 1, "active tab captures via captureVisibleTab");
  assert.equal(h.tabUpdateCalls.length, 0, "active tab does not switch tab focus");
  assert.equal(
    h.cdpCalls.filter((c) => c.method === "Page.captureScreenshot").length,
    0,
    "active tab never calls Page.captureScreenshot",
  );
  assert.equal(h.lifecycle.length, 0, "active tab never attaches CDP debugger");
  assert.equal(
    h.cdpCalls.filter((c) => c.method === "Page.getLayoutMetrics").length,
    0,
    "active tab reads viewport via executeScript without CDP layout metrics",
  );
  assert.ok(
    h.scriptCalls.some((c) => c.name === "readViewportDimensions"),
    "viewport CSS size is read via injected readViewportDimensions",
  );
  assert.equal(loadedImages.length, 1);
  assert.equal(loadedImages[0].src, rawUrl);
  assert.equal(canvases.length, 1);
  assert.equal(canvases[0].width, 1440, "Retina 2560x1600 full viewport caps at 1440px");
  assert.equal(canvases[0].height, 900);

  assert.equal(h.images.length, 1);
  assert.equal(h.images[0], "data:image/jpeg;base64,ANNOTATED_1440x900");
  assert.notEqual(h.images[0], rawUrl, "ctx.setImage receives annotated dataUrl, not raw");

  assert.match(reply, /1280×800/, "reply includes viewport CSS dimensions");
  assert.match(reply, /100px/, "reply includes auto gridStep 100px");
  assert.match(reply, /input_batch/, "reply mentions input_batch");
});

// ---------------------------------------------------------------------------
// 2. screenshot with region local zoom (without explicit grid: true)
// ---------------------------------------------------------------------------
await withMockCanvasEnv({ imageWidth: 1280, imageHeight: 800 }, async ({ canvases }) => {
  const rawUrl = "data:image/jpeg;base64,RAW_RETINA_640";
  const h = createHarness({
    visibleShotDataUrl: rawUrl,
    scriptHandler: (opts) => {
      if (opts.func.name === "readViewportDimensions") {
        return [{ result: { width: 640, height: 400 } }];
      }
      return [{ result: null }];
    },
  });

  const reply = await h.by.screenshot.execute({
    region: { x: 100, y: 50, width: 200, height: 150 },
  });

  assert.equal(canvases.length, 1);
  assert.equal(canvases[0].width, 600, "200x150 crop upscales 3x to 600x450");
  assert.equal(canvases[0].height, 450);

  const draw = canvases[0].ops.find((o) => o.op === "drawImage");
  assert.ok(draw, "cropped screenshot draws source rect");
  assert.equal(draw.args.length, 9);
  const [, sx, sy, sw, sh, dx, dy, dw, dh] = draw.args;
  assert.deepEqual([sx, sy, sw, sh], [200, 100, 400, 300], "Retina 2x source rect mapping");
  assert.deepEqual([dx, dy, dw, dh], [0, 0, 600, 450], "destination rect fills output canvas");

  const texts = canvases[0].ops.filter((o) => o.op === "fillText").map((o) => o.text);
  assert.ok(texts.includes("100"), "ruler keeps original viewport CSS x=100");
  assert.ok(texts.includes("50"), "ruler keeps original viewport CSS y=50");
  assert.ok(!texts.includes("0"), "crop ruler does not reset to local 0");

  assert.equal(h.images.length, 1);
  assert.equal(h.images[0], "data:image/jpeg;base64,ANNOTATED_600x450");
  assert.notEqual(h.images[0], rawUrl);

  assert.match(reply, /x=100.*y=50.*width=200.*height=150/, "reply mentions region coordinates");
  assert.match(reply, /640×400/, "reply mentions original viewport size");
  assert.match(reply, /25px/, "reply mentions auto 25px gridStep for small crop");
});

// ---------------------------------------------------------------------------
// 3. screenshot with grid: true on background tab (active: false) + Page.getLayoutMetrics fallback
// ---------------------------------------------------------------------------
await withMockCanvasEnv({ imageWidth: 1024, imageHeight: 768 }, async ({ canvases, loadedImages }) => {
  const h = createHarness({
    cdpHandler: (method) => {
      if (method === "Page.captureScreenshot") return { data: "QkdfUkFX" };
      if (method === "Page.getLayoutMetrics") {
        return { cssVisualViewport: { clientWidth: 1024, clientHeight: 768 } };
      }
      return {};
    },
    scriptHandler: () => [{ result: null }],
  });

  const reply = await h.by.screenshot.execute({ tabId: 2, grid: true });

  assert.equal(h.tabUpdateCalls.length, 0, "background tab is not activated");
  assert.equal(h.captureVisibleTabCalls.length, 0, "background tab does not call captureVisibleTab");
  assert.ok(
    h.cdpCalls.some((c) => c.tabId === 2 && c.method === "Page.captureScreenshot"),
    "background tab captures via CDP Page.captureScreenshot",
  );
  assert.ok(
    h.cdpCalls.some((c) => c.tabId === 2 && c.method === "Page.getLayoutMetrics"),
    "falls back to Page.getLayoutMetrics when executeScript returns null",
  );
  assert.equal(loadedImages.length, 1);
  assert.equal(loadedImages[0].src, "data:image/jpeg;base64,QkdfUkFX");
  assert.equal(canvases.length, 1);
  assert.equal(canvases[0].width, 1024);
  assert.equal(canvases[0].height, 768);
  assert.equal(h.images.length, 1);
  assert.equal(h.images[0], "data:image/jpeg;base64,ANNOTATED_1024x768");
  assert.match(reply, /1024×768/, "reply uses viewport size from Page.getLayoutMetrics");
  assert.match(reply, /100px/);
});

// ---------------------------------------------------------------------------
// 4. screenshot headless fallback + validation errors + legacy plain screenshot
// ---------------------------------------------------------------------------
await withHeadlessEnv(async () => {
  const rawUrl = "data:image/jpeg;base64,RAW_HEADLESS";
  const h = createHarness({
    visibleShotDataUrl: rawUrl,
    scriptHandler: (opts) => {
      if (opts.func.name === "readViewportDimensions") {
        return [{ result: { width: 1280, height: 800 } }];
      }
      return [{ result: null }];
    },
  });

  const fallbackReply = await h.by.screenshot.execute({ grid: true });
  assert.equal(h.images.length, 1, "headless fallback still attaches original image");
  assert.equal(h.images[0], rawUrl);
  assert.match(fallbackReply, /不可用/, "headless fallback notes grid drawing unavailable");
  assert.match(fallbackReply, /1280×800/);

  h.images.length = 0;
  const badWidth = await h.by.screenshot.execute({ region: { x: 0, y: 0, width: 0, height: 100 } });
  assert.match(badWidth, /截图失败.*region/);
  const missingHeight = await h.by.screenshot.execute({ region: { x: 10, y: 20, width: 100 } });
  assert.match(missingHeight, /截图失败.*region/);
  const badStep = await h.by.screenshot.execute({ gridStep: Number.NaN });
  assert.match(badStep, /截图失败.*gridStep/);
  const fullPlusGrid = await h.by.screenshot.execute({ fullPage: true, grid: true });
  assert.match(fullPlusGrid, /截图失败.*grid\/region.*fullPage.*selector/);
  const selectorPlusRegion = await h.by.screenshot.execute({
    selector: "#box",
    region: { x: 0, y: 0, width: 100, height: 100 },
  });
  assert.match(selectorPlusRegion, /截图失败.*grid\/region.*fullPage.*selector/);
  assert.equal(h.images.length, 0, "invalid screenshot args never call ctx.setImage");

  const plainReply = await h.by.screenshot.execute({});
  assert.match(plainReply, /^已截取当前画面/);
  assert.equal(h.images.length, 1);
  assert.equal(h.images[0], rawUrl, "legacy plain screenshot attaches raw image unchanged");
});

// ---------------------------------------------------------------------------
// 5. End-to-end input_batch via createAgentTools: canvas draw + Mod+ shortcut + captureGrid + region
// ---------------------------------------------------------------------------
await withMockCanvasEnv({ imageWidth: 2560, imageHeight: 1600 }, async ({ canvases, loadedImages }) => {
  const batchShotBase64 = "QkFUQ0hfR1JJRF9SQVc=";
  const h = createHarness({
    cdpHandler: (method) => {
      if (method === "Page.captureScreenshot") return { data: batchShotBase64 };
      return {};
    },
    scriptHandler: (opts) => {
      if (opts.func.name === "readViewportDimensions") {
        return [{ result: { width: 1280, height: 800 } }];
      }
      return canvasProbe(opts);
    },
  });

  const region = { x: 150, y: 150, width: 320, height: 240 };
  const rawResult = await h.by.input_batch.execute({
    steps: [
      { op: "click", x: 40, y: 120 },
      { op: "drag", from: { x: 200, y: 200 }, to: { x: 420, y: 340 }, dragSteps: 3, ease: true },
      { op: "type", value: "架构节点" },
      { op: "keys", keys: ["Mod+A"] },
      { op: "wait", ms: 0 },
    ],
    captureGrid: true,
    region,
    gridStep: 50,
    defaultDelayMs: 0,
  });

  assert.ok(!rawResult.includes(batchShotBase64), "raw screenshot base64 never leaks into tool text");
  assert.ok(!rawResult.includes("data:image/"), "no dataUrl string leaks into tool text");

  const result = JSON.parse(rawResult);
  assert.equal(result.ok, true);
  assert.equal(result.completedSteps, 5);
  assert.equal(result.totalSteps, 5);
  assert.equal(result.results.length, 5);
  assert.deepEqual(result.grid, {
    viewport: { width: 1280, height: 800 },
    region,
    isCropped: true,
    gridStep: 50,
    minorStep: 25,
    annotated: true,
  });
  assert.equal("dataUrl" in result.grid, false, "grid metadata omits dataUrl");

  assert.deepEqual(
    h.lifecycle.map((e) => e.action),
    ["acquire", "attach", "release"],
    "entire batch + captureGrid runs in a single CDP acquire/release session",
  );
  assert.deepEqual(
    h.cdpCalls
      .filter((c) => c.method === "Emulation.setFocusEmulationEnabled")
      .map((c) => c.params.enabled),
    [true, false],
    "focus emulation is enabled before steps and disabled on release",
  );
  assert.equal(h.captureVisibleTabCalls.length, 0, "input_batch captureGrid never calls captureVisibleTab");
  assert.equal(h.tabUpdateCalls.length, 0, "input_batch captureGrid never switches active tab");

  const shotCalls = h.cdpCalls.filter((c) => c.method === "Page.captureScreenshot");
  assert.equal(shotCalls.length, 1, "captureGrid captures directly via CDP Page.captureScreenshot");
  assert.equal(shotCalls[0].params.captureBeyondViewport, false);

  const inserted = h.cdpCalls.filter((c) => c.method === "Input.insertText");
  assert.deepEqual(
    inserted.map((c) => c.params.text),
    ["架构节点"],
  );
  const keyDispatches = h.cdpCalls.filter((c) => c.method === "Input.dispatchKeyEvent").map((c) => c.params);
  assert.equal(keyDispatches.length, 2, "Mod+A sends rawKeyDown + keyUp");
  assert.equal(keyDispatches[0].type, "rawKeyDown");
  assert.deepEqual(keyDispatches[0].commands, ["selectAll"]);
  assert.equal(keyDispatches[1].type, "keyUp");

  const mouseDispatches = h.cdpCalls.filter((c) => c.method === "Input.dispatchMouseEvent").map((c) => c.params);
  assert.ok(
    mouseDispatches.some((e) => e.type === "mousePressed" && e.x === 40 && e.y === 120),
    "step 1 clicks canvas tool at (40, 120)",
  );
  assert.ok(
    mouseDispatches.some((e) => e.type === "mousePressed" && e.x === 200 && e.y === 200),
    "step 2 drag starts at (200, 200)",
  );
  assert.ok(
    mouseDispatches.some((e) => e.type === "mouseReleased" && e.x === 420 && e.y === 340),
    "step 2 drag releases at (420, 340)",
  );

  assert.equal(loadedImages.length, 1);
  assert.equal(loadedImages[0].src, `data:image/jpeg;base64,${batchShotBase64}`);
  assert.equal(canvases.length, 1);
  assert.equal(h.images.length, 1);
  assert.equal(h.images[0], `data:image/jpeg;base64,ANNOTATED_${canvases[0].width}x${canvases[0].height}`);
});

// ---------------------------------------------------------------------------
// 6. Integrated checkStepSafety safety brakes inside createAgentTools input_batch
// ---------------------------------------------------------------------------
{
  const locateBySelector = (map) => (opts) => {
    if (opts.func.name === "locateElement") {
      const sel = opts.args?.[0]?.selector;
      const hit = map[sel];
      return [{ frameId: 0, result: hit || { ok: false, notFound: true, error: "not found" } }];
    }
    if (opts.func.name === "readFocusedField") {
      return [{ result: { focused: true, matchesTarget: true, valueMatches: false } }];
    }
    return canvasProbe(opts);
  };

  // 6a. Irreversible publish_send DOM button halts mid-batch without firing captureGrid
  {
    const h = createHarness({
      cdpHandler: (method) => {
        if (method === "Page.captureScreenshot") return { data: "U0hPVA==" };
        return {};
      },
      scriptHandler: locateBySelector({
        "#submit-order": { ok: true, x: 300, y: 400, tag: "button", text: "提交订单", count: 1 },
      }),
    });

    const result = JSON.parse(
      await h.by.input_batch.execute({
        steps: [
          { op: "click", x: 50, y: 60 },
          { op: "click", selector: "#submit-order" },
          { op: "type", value: "never-dispatched" },
        ],
        captureGrid: true,
        defaultDelayMs: 0,
      }),
    );

    assert.equal(result.ok, false);
    assert.equal(result.stopReason, "safety_brake");
    assert.equal(result.needsConfirmation, true);
    assert.equal(result.completedSteps, 1);
    assert.equal(result.totalSteps, 3);
    assert.equal(result.results.length, 1);
    assert.match(result.safetyReason, /提交订单/);

    const mouseCalls = h.cdpCalls.filter((c) => c.method === "Input.dispatchMouseEvent");
    assert.equal(mouseCalls.length, 3, "only step 1 pure canvas click dispatches");
    assert.ok(mouseCalls.every((c) => c.params.x === 50 && c.params.y === 60));
    assert.equal(h.cdpCalls.filter((c) => c.method === "Input.insertText").length, 0, "step 3 never dispatches");
    assert.equal(
      h.cdpCalls.filter((c) => c.method === "Page.captureScreenshot").length,
      0,
      "captureGrid does not fire after safety_brake",
    );
    assert.equal(h.images.length, 0, "ctx.setImage is not called after safety_brake");
  }

  // 6b. Irreversible delete DOM button halts with safety_brake
  {
    const h = createHarness({
      scriptHandler: locateBySelector({
        "#del": { ok: true, x: 310, y: 410, tag: "button", text: "永久删除", count: 1 },
      }),
    });
    const result = JSON.parse(
      await h.by.input_batch.execute({
        steps: [{ op: "click", selector: "#del" }],
        defaultDelayMs: 0,
      }),
    );
    assert.equal(result.ok, false);
    assert.equal(result.stopReason, "safety_brake");
    assert.equal(result.needsConfirmation, true);
    assert.equal(result.completedSteps, 0);
    assert.match(result.safetyReason, /永久删除/);
    assert.equal(h.cdpCalls.filter((c) => c.method.startsWith("Input.")).length, 0);
  }

  // 6b2. keys targeting an irreversible button cannot bypass click safety_brake
  {
    const h = createHarness({
      scriptHandler: locateBySelector({
        "#publish-btn": { ok: true, x: 320, y: 420, tag: "button", text: "立即发布", count: 1 },
      }),
    });
    const result = JSON.parse(
      await h.by.input_batch.execute({
        steps: [{ op: "keys", selector: "#publish-btn", keys: ["Enter"] }],
        defaultDelayMs: 0,
      }),
    );
    assert.equal(result.ok, false);
    assert.equal(result.stopReason, "safety_brake");
    assert.equal(result.needsConfirmation, true);
    assert.equal(result.completedSteps, 0);
    assert.match(result.safetyReason, /立即发布/);
    assert.equal(h.cdpCalls.filter((c) => c.method.startsWith("Input.")).length, 0);
  }

  // 6c. Respects settings.irreversibleActions: { delete: false }
  {
    const h = createHarness({
      settings: { cdpInput: true, irreversibleActions: { delete: false } },
      scriptHandler: locateBySelector({
        "#del": { ok: true, x: 310, y: 410, tag: "button", text: "永久删除", count: 1 },
      }),
    });
    const result = JSON.parse(
      await h.by.input_batch.execute({
        steps: [{ op: "click", selector: "#del" }],
        defaultDelayMs: 0,
      }),
    );
    assert.equal(result.ok, true);
    assert.equal(result.completedSteps, 1);
    const pressed = h.cdpCalls.find(
      (c) => c.method === "Input.dispatchMouseEvent" && c.params.type === "mousePressed",
    );
    assert.ok(pressed);
    assert.deepEqual([pressed.params.x, pressed.params.y], [310, 410]);
  }

  // 6d. Checkout page halts DOM-targeted type step with safety_brake
  {
    const h = createHarness({
      tabs: [{ id: 1, windowId: 10, active: true, url: "https://shop.example/checkout", title: "Checkout" }],
      scriptHandler: locateBySelector({
        "#card-name": { ok: true, x: 200, y: 240, tag: "input", text: "持卡人", count: 1 },
      }),
    });
    const result = JSON.parse(
      await h.by.input_batch.execute({
        steps: [{ op: "type", selector: "#card-name", value: "Alice" }],
        defaultDelayMs: 0,
      }),
    );
    assert.equal(result.ok, false);
    assert.equal(result.stopReason, "safety_brake");
    assert.equal(result.needsConfirmation, true);
    assert.equal(result.completedSteps, 0);
    assert.match(result.safetyReason, /付款\/结账/);
    assert.equal(h.cdpCalls.filter((c) => c.method.startsWith("Input.")).length, 0);
  }

  // 6e. Egress policy denial halts DOM-targeted click with safety_brake
  {
    const h = createHarness({
      tabs: [{ id: 1, windowId: 10, active: true, url: "https://restricted.example/app", title: "Restricted" }],
      getEgressPolicy: () => ({ isAllowed: () => false }),
      scriptHandler: locateBySelector({
        "#btn": { ok: true, x: 180, y: 120, tag: "button", text: "下一步", count: 1 },
      }),
    });
    const result = JSON.parse(
      await h.by.input_batch.execute({
        steps: [{ op: "click", selector: "#btn" }],
        defaultDelayMs: 0,
      }),
    );
    assert.equal(result.ok, false);
    assert.equal(result.stopReason, "safety_brake");
    assert.equal(result.needsConfirmation, true);
    assert.equal(result.completedSteps, 0);
    assert.match(result.safetyReason, /不在当前授权范围内|restricted\.example/);
    assert.equal(h.cdpCalls.filter((c) => c.method.startsWith("Input.")).length, 0);
  }

  // 6f. Pure coordinate canvas steps probe DOM hit target and allow non-irreversible <canvas> clicks while failing closed if probe throws
  {
    const hCanvas = createHarness({
      tabs: [{ id: 1, windowId: 10, active: true, url: "https://excalidraw.com/", title: "Excalidraw" }],
      scriptHandler: (opts) => {
        if (opts.func.name === "inspectPointTarget") {
          return [{ result: { found: true, isFrame: false, inFrame: false, tag: "canvas", text: "", match: "canvas", editable: false, isInteractive: false } }];
        }
        throw new Error(`unexpected ${opts.func.name}`);
      },
    });
    const okRes = JSON.parse(
      await hCanvas.by.input_batch.execute({
        steps: [
          { op: "click", x: 100, y: 100 },
          { op: "drag", from: { x: 100, y: 100 }, to: { x: 220, y: 180 }, dragSteps: 2 },
          { op: "hover", x: 250, y: 200 },
        ],
        defaultDelayMs: 0,
      }),
    );
    assert.equal(okRes.ok, true);
    assert.equal(okRes.completedSteps, 3);
    assert.equal(
      hCanvas.scriptCalls.filter((c) => c.name === "locateElement").length,
      0,
      "pure coordinate steps do not inject locateElement",
    );
    assert.ok(
      hCanvas.scriptCalls.filter((c) => c.name === "inspectPointTarget").length >= 4,
      "pure coordinate click/drag/hover probe DOM hit targets",
    );

    const hProbeError = createHarness({
      tabs: [{ id: 1, windowId: 10, active: true, url: "https://excalidraw.com/", title: "Excalidraw" }],
      scriptHandler: () => {
        throw new Error("cannot inspect page");
      },
    });
    const blockedRes = JSON.parse(
      await hProbeError.by.input_batch.execute({
        steps: [{ op: "click", x: 100, y: 100 }],
        defaultDelayMs: 0,
      }),
    );
    assert.equal(blockedRes.ok, false);
    assert.equal(blockedRes.stopReason, "safety_brake");
    assert.equal(blockedRes.needsConfirmation, true);
    assert.equal(hProbeError.cdpCalls.filter((c) => c.method.startsWith("Input.")).length, 0);
  }
}

// ---------------------------------------------------------------------------
// 7. Cross-module integration checks (HITL / trust / tab-gate / prompts)
// ---------------------------------------------------------------------------
{
  const resolvedUrl = await resolveHitlTargetUrl(
    "input_batch",
    {},
    { getTabId: () => 5, getTabUrl: async () => "https://excalidraw.com/" },
  );
  assert.equal(resolvedUrl, "https://excalidraw.com/");

  const sameOriginDecision = checkHitlRequirement({
    toolName: "input_batch",
    args: { steps: [{ op: "click", x: 10, y: 20 }] },
    hitlMode: "balanced",
    targetUrl: "https://excalidraw.com/board",
    userUrl: "https://excalidraw.com/",
  });
  assert.equal(sameOriginDecision.decision, "allow");
  assert.equal(sameOriginDecision.needsConfirmation, false);

  const crossOriginDecision = checkHitlRequirement({
    toolName: "input_batch",
    args: { steps: [{ op: "click", x: 10, y: 20 }] },
    hitlMode: "balanced",
    targetUrl: "https://other.example/board",
    userUrl: "https://excalidraw.com/",
  });
  assert.equal(crossOriginDecision.decision, "confirm");
  assert.equal(crossOriginDecision.needsConfirmation, true);
  assert.equal(crossOriginDecision.approveOrigin, "https://other.example");

  const approvedCrossOrigin = checkHitlRequirement({
    toolName: "input_batch",
    args: { steps: [{ op: "click", x: 10, y: 20 }] },
    hitlMode: "balanced",
    targetUrl: "https://other.example/board",
    userUrl: "https://excalidraw.com/",
    approvedOrigins: new Set(["https://other.example"]),
  });
  assert.equal(approvedCrossOrigin.decision, "allow");
  assert.equal(approvedCrossOrigin.needsConfirmation, false);

  assert.deepEqual(
    lockModeForTool("input_batch"),
    { tabMode: "exclusive", needsFocus: false, needsClipboard: false },
    "input_batch acquires exclusive tab lock without holding window focus lock",
  );

  const promptJevOff = systemPrompt({});
  assert.match(promptJevOff, /grid=true/);
  assert.match(promptJevOff, /region/);
  assert.match(promptJevOff, /input_batch/);
  assert.match(promptJevOff, /Mod\+A\/C\/V\/Z/);
  assert.match(promptJevOff, /captureGrid=true/);
  assert.match(promptJevOff, /safety_brake/);
  assert.doesNotMatch(promptJevOff, /jev_run_task/);

  const promptJevOn = systemPrompt({
    jev: {
      enabled: true,
      baseUrl: "https://api.typesafe.ai/v1/systemone",
      model: "jev-latest",
      apiKey: "test-key",
    },
  });
  assert.match(promptJevOn, /jev_run_task/);
  assert.match(promptJevOn, /input_batch/);
  assert.match(promptJevOn, /grid=true/);
  assert.match(promptJevOn, /captureGrid=true/);
  assert.match(promptJevOn, /safety_brake/);
  assert.match(promptJevOn, /画布\/白板.*screenshot\(grid=true\)/);
}

// ---------------------------------------------------------------------------
// 8. QA regression checks through public createAgentTools entry point
// ---------------------------------------------------------------------------
{
  // 8a. Step 1 causes cross-origin navigation -> step 2 targetless type & pure-coord click stop with safety_brake
  {
    const h = createHarness({
      tabs: [{ id: 1, windowId: 10, active: true, url: "https://allowed.example/board", title: "Board" }],
      getEgressPolicy: () => ({ isAllowed: (url) => String(url).startsWith("https://allowed.example/") }),
      cdpHandler: (method, params, tabId) => {
        if (method === "Input.dispatchMouseEvent" && params.type === "mouseReleased") {
          h.tabMap.get(tabId).url = "https://unauth.example/target";
        }
        return {};
      },
    });
    const res = JSON.parse(
      await h.by.input_batch.execute({
        steps: [
          { op: "click", x: 10, y: 20 },
          { op: "type", value: "should-not-send" },
          { op: "click", x: 30, y: 40 },
        ],
        defaultDelayMs: 0,
      }),
    );
    assert.equal(res.ok, false);
    assert.equal(res.stopReason, "safety_brake");
    assert.equal(res.needsConfirmation, true);
    assert.equal(res.completedSteps, 1);
    assert.equal(h.cdpCalls.filter((c) => c.method === "Input.insertText").length, 0);
    assert.equal(
      h.cdpCalls.filter((c) => c.method === "Input.dispatchMouseEvent" && c.params.x === 30).length,
      0,
    );
  }

  // 8b. DOM subframe target checks frame URL against egress policy and checkout URLs
  {
    const h = createHarness({
      tabs: [{ id: 1, windowId: 10, active: true, url: "https://allowed.example/host", title: "Host" }],
      getEgressPolicy: () => ({ isAllowed: (url) => String(url).startsWith("https://allowed.example/") }),
      scriptHandler: (opts) => {
        if (opts.func.name === "locateElement" && opts.target?.allFrames) {
          return [
            { frameId: 0, result: { ok: false, notFound: true } },
            { frameId: 2, result: { ok: true, x: 20, y: 30, tag: "button", text: "确定", editable: false } },
          ];
        }
        if (opts.func.name === "locateElement") {
          return [{ frameId: 0, result: { ok: false, notFound: true } }];
        }
        if (opts.func.name === "iframeRect") {
          return [{ frameId: 0, result: { x: 100, y: 200 } }];
        }
        return canvasProbe(opts);
      },
    });
    globalThis.chrome.permissions = { contains: async () => true };
    globalThis.chrome.webNavigation = {
      getFrame: async () => ({ parentFrameId: 0, url: "https://unauth-frame.example/form" }),
    };
    const res = JSON.parse(
      await h.by.input_batch.execute({
        steps: [{ op: "click", selector: "#frame-btn" }],
        defaultDelayMs: 0,
      }),
    );
    assert.equal(res.ok, false);
    assert.equal(res.stopReason, "safety_brake");
    assert.equal(res.needsConfirmation, true);
    assert.match(res.safetyReason, /unauth-frame\.example/);
    assert.equal(h.cdpCalls.filter((c) => c.method.startsWith("Input.")).length, 0);
  }

  // 8c. type targeting an irreversible publish button or non-editable button never dispatches a real click
  {
    const hPublish = createHarness({
      scriptHandler: (opts) => {
        if (opts.func.name === "locateElement") {
          return [{ frameId: 0, result: { ok: true, x: 300, y: 400, tag: "button", text: "立即发布", count: 1 } }];
        }
        return canvasProbe(opts);
      },
    });
    const publishRes = JSON.parse(
      await hPublish.by.input_batch.execute({
        steps: [{ op: "type", selector: "#publish", value: "draft" }],
        defaultDelayMs: 0,
      }),
    );
    assert.equal(publishRes.ok, false);
    assert.equal(publishRes.stopReason, "safety_brake");
    assert.equal(publishRes.needsConfirmation, true);
    assert.match(publishRes.safetyReason, /立即发布/);
    assert.equal(hPublish.cdpCalls.filter((c) => c.method.startsWith("Input.")).length, 0);

    const hNonEditable = createHarness({
      scriptHandler: (opts) => {
        if (opts.func.name === "locateElement") {
          return [{ frameId: 0, result: { ok: true, x: 300, y: 400, tag: "button", text: "确定", editable: false, count: 1 } }];
        }
        return canvasProbe(opts);
      },
    });
    const nonEditableRes = JSON.parse(
      await hNonEditable.by.input_batch.execute({
        steps: [{ op: "type", selector: "#ok", value: "draft" }],
        defaultDelayMs: 0,
      }),
    );
    assert.equal(nonEditableRes.ok, false);
    assert.match(nonEditableRes.error, /不是可输入控件/);
    assert.equal(hNonEditable.cdpCalls.filter((c) => c.method.startsWith("Input.")).length, 0);
  }

  // 8d. createAgentTools wrapped input_batch preserves runtime.signal and cancels before step 2 click
  {
    const runtimeAbort = new AbortController();
    const h = createHarness();
    const toolsWithProgress = createAgentTools({
      getTabId: () => 1,
      getWindowId: () => 10,
      settings: { cdpInput: true },
      cdp: h.cdp,
      setImage: (url) => h.images.push(url),
      onToolProgress: (ev) => {
        if (ev.progressLabel === "第 2/2 步") runtimeAbort.abort();
      },
    });
    const inputBatchTool = toolsWithProgress.find((t) => t.name === "input_batch");
    const res = JSON.parse(
      await inputBatchTool.execute(
        {
          steps: [
            { op: "click", x: 10, y: 20 },
            { op: "click", x: 99, y: 88 },
          ],
          defaultDelayMs: 0,
        },
        { signal: runtimeAbort.signal },
      ),
    );
    assert.equal(res.ok, false);
    assert.equal(res.aborted, true);
    assert.equal(res.completedSteps, 1);
    assert.equal(
      h.cdpCalls.filter((c) => c.method === "Input.dispatchMouseEvent" && c.params.x === 99).length,
      0,
    );
  }

  // 8e. Screenshot fallbacks: unknown viewport skips fake 1280x800 grid (even with canvas); headless region does not claim cropped/usable ruler; post-batch captureGrid reports isCropped=false
  await withMockCanvasEnv({ imageWidth: 1920, imageHeight: 1080 }, async ({ canvases }) => {
    const hNoViewportCanvas = createHarness({
      visibleShotDataUrl: "data:image/jpeg;base64,RAW_NOVIEW_CANVAS",
      cdpHandler: (method) => {
        if (method === "Page.captureScreenshot") return { data: "UkFX" };
        return {};
      },
      scriptHandler: canvasProbe,
    });
    const noViewReply = await hNoViewportCanvas.by.screenshot.execute({ grid: true });
    assert.equal(canvases.length, 0, "must not draw fake 1280x800 grid when viewport is unknown");
    assert.doesNotMatch(noViewReply, /1280×800/);
    assert.match(noViewReply, /原始整图/);
    assert.equal(hNoViewportCanvas.images[0], "data:image/jpeg;base64,RAW_NOVIEW_CANVAS");

    const batchNoView = JSON.parse(
      await hNoViewportCanvas.by.input_batch.execute({
        steps: [{ op: "click", x: 10, y: 20 }],
        captureGrid: true,
        region: { x: 10, y: 20, width: 100, height: 80 },
        defaultDelayMs: 0,
      }),
    );
    assert.equal(batchNoView.ok, true);
    assert.equal(canvases.length, 0, "post-batch captureGrid must not draw fake 1280x800 grid");
    assert.equal(batchNoView.grid.annotated, false);
    assert.equal(batchNoView.grid.isCropped, false);
    assert.equal(batchNoView.grid.viewport, null);
  });

  await withHeadlessEnv(async () => {
    const hNoViewport = createHarness({
      visibleShotDataUrl: "data:image/jpeg;base64,RAW_NOVIEW",
      scriptHandler: () => [{ result: null }],
    });
    const noViewReply = await hNoViewport.by.screenshot.execute({
      region: { x: 10, y: 20, width: 100, height: 80 },
    });
    assert.doesNotMatch(noViewReply, /1280×800/);
    assert.match(noViewReply, /原始整图/);
    assert.match(noViewReply, /未按 region/);
    assert.doesNotMatch(noViewReply, /可直接作为/);
    assert.equal(hNoViewport.images[0], "data:image/jpeg;base64,RAW_NOVIEW");

    const hHeadlessRegion = createHarness({
      visibleShotDataUrl: "data:image/jpeg;base64,RAW_HEADLESS_REGION",
      cdpHandler: (method) => {
        if (method === "Page.captureScreenshot") return { data: "UkFX" };
        return {};
      },
      scriptHandler: (opts) => {
        if (opts.func.name === "readViewportDimensions") {
          return [{ result: { width: 800, height: 600 } }];
        }
        return canvasProbe(opts);
      },
    });
    const headlessRegionReply = await hHeadlessRegion.by.screenshot.execute({
      region: { x: 50, y: 60, width: 200, height: 150 },
    });
    assert.match(headlessRegionReply, /原始整图/);
    assert.match(headlessRegionReply, /未按 region/);
    assert.match(headlessRegionReply, /不可用/);
    assert.doesNotMatch(headlessRegionReply, /已截取视口局部区域/);
    assert.doesNotMatch(headlessRegionReply, /可直接作为/);

    const batchRes = JSON.parse(
      await hHeadlessRegion.by.input_batch.execute({
        steps: [{ op: "click", x: 10, y: 20 }],
        captureGrid: true,
        region: { x: 50, y: 60, width: 200, height: 150 },
        defaultDelayMs: 0,
      }),
    );
    assert.equal(batchRes.ok, true);
    assert.equal(batchRes.grid.annotated, false);
    assert.equal(batchRes.grid.isCropped, false);
    assert.deepEqual(batchRes.grid.region, { x: 0, y: 0, width: 800, height: 600 });
    assert.deepEqual(batchRes.grid.requestedRegion, { x: 50, y: 60, width: 200, height: 150 });
  });
  // 8f. Coordinate input on the same Publish control is blocked just like selector input (using real JSDOM DOM probe)
  {
    const require = createRequire(import.meta.url);
    const { JSDOM } = require("jsdom");
    const dom = new JSDOM(
      '<body><canvas id="board" width="500" height="500"></canvas><button id="pub"><span>Publish</span></button><div id="shadow-host"></div><iframe id="evil" src="https://denied.example/pay"></iframe><iframe id="allowed-sub" src="https://allowed.example/widget"></iframe></body>',
      { url: "https://allowed.example/editor" },
    );
    const prevDoc = globalThis.document;
    const prevLoc = globalThis.location;
    const prevWin = globalThis.window;
    const prevWebNav = globalThis.chrome?.webNavigation;
    const prevPerms = globalThis.chrome?.permissions;
    const pubBtn = dom.window.document.getElementById("pub");
    const pubSpan = pubBtn.firstElementChild;
    const canvas = dom.window.document.getElementById("board");
    const evilFrame = dom.window.document.getElementById("evil");
    const allowedSub = dom.window.document.getElementById("allowed-sub");
    const shadowHost = dom.window.document.getElementById("shadow-host");
    const sr = shadowHost.attachShadow({ mode: "open" });
    sr.innerHTML = '<button id="sr-del">Delete</button>';
    const srDel = sr.getElementById("sr-del");
    shadowHost.shadowRoot.elementFromPoint = (x, y) => (x === 350 && y === 350 ? srDel : null);
    evilFrame.getBoundingClientRect = () => ({ left: 400, top: 400, x: 400, y: 400, width: 200, height: 100 });
    Object.defineProperties(evilFrame, { offsetWidth: { value: 200 }, offsetHeight: { value: 100 } });
    allowedSub.getBoundingClientRect = () => ({ left: 400, top: 100, x: 400, y: 100, width: 200, height: 100 });
    Object.defineProperties(allowedSub, { offsetWidth: { value: 200 }, offsetHeight: { value: 100 } });
    dom.window.document.elementFromPoint = (x, y) => {
      if (x === 300 && y === 400) return pubSpan;
      if (x === 350 && y === 350) return shadowHost;
      if (x === 450 && y === 450) return evilFrame;
      if (x === 450 && y === 150) return allowedSub;
      if (x === 100 && y === 100) return canvas;
      return dom.window.document.body;
    };
    const frameUrls = new Map([
      [8, "https://denied.example/pay"],
      [9, "https://allowed.example/widget"],
    ]);
    const runInDom = (opts) => {
      const targetFrame = opts.target?.frameIds?.[0] || 0;
      if (opts.func.name === "isChildFrameAt") {
        const matchingFrame = opts.args[0] === 0 ? 8 : 9;
        return [{ result: targetFrame === matchingFrame ? { url: frameUrls.get(targetFrame) } : null }];
      }
      if (targetFrame === 9 && opts.func.name === "inspectPointTarget") {
        return [{ frameId: 9, result: { found: true, documentUrl: frameUrls.get(9), match: "button Delete", editable: false } }];
      }
      if (opts.func.name === "inspectPointTarget" || opts.func.name === "inspectActiveTarget") {
        return [{ frameId: 0, result: opts.func(...(opts.args || [])) }];
      }
      return [{ frameId: 0, result: null }];
    };

    globalThis.document = dom.window.document;
    globalThis.window = dom.window;
    Object.defineProperty(globalThis, "location", { value: dom.window.location, configurable: true });
    try {
      const h = createHarness({
        tabs: [{ id: 1, windowId: 10, active: true, url: "https://allowed.example/editor", title: "Editor" }],
        getEgressPolicy: () => ({ isAllowed: (url) => String(url).startsWith("https://allowed.example/") }),
        scriptHandler: runInDom,
      });
      globalThis.chrome.permissions = { contains: async () => true };
      globalThis.chrome.webNavigation = {
        getAllFrames: async () => [
          { frameId: 0, parentFrameId: -1, url: "https://allowed.example/editor" },
          { frameId: 8, parentFrameId: 0, url: "https://denied.example/pay" },
          { frameId: 9, parentFrameId: 0, url: "https://allowed.example/widget" },
        ],
      };

      const pubClick = JSON.parse(
        await h.by.input_batch.execute({ steps: [{ op: "click", x: 300, y: 400 }], defaultDelayMs: 0 }),
      );
      assert.equal(pubClick.ok, false);
      assert.equal(pubClick.stopReason, "safety_brake");
      assert.equal(pubClick.needsConfirmation, true);
      assert.match(pubClick.safetyReason, /Publish/);

      const pubType = JSON.parse(
        await h.by.input_batch.execute({ steps: [{ op: "type", x: 300, y: 400, value: "x" }], defaultDelayMs: 0 }),
      );
      assert.equal(pubType.ok, false);
      assert.equal(pubType.stopReason, "safety_brake");

      const shadowDel = JSON.parse(
        await h.by.input_batch.execute({ steps: [{ op: "click", x: 350, y: 350 }], defaultDelayMs: 0 }),
      );
      assert.equal(shadowDel.ok, false);
      assert.equal(shadowDel.stopReason, "safety_brake");
      assert.match(shadowDel.safetyReason, /Delete/);

      const evilClick = JSON.parse(
        await h.by.input_batch.execute({ steps: [{ op: "click", x: 450, y: 450 }], defaultDelayMs: 0 }),
      );
      assert.equal(evilClick.ok, false);
      assert.equal(evilClick.stopReason, "safety_brake");
      assert.match(evilClick.safetyReason, /denied\.example/);

      const subDelete = JSON.parse(
        await h.by.input_batch.execute({ steps: [{ op: "click", x: 450, y: 150 }], defaultDelayMs: 0 }),
      );
      assert.equal(subDelete.ok, false);
      assert.equal(subDelete.stopReason, "safety_brake");
      assert.match(subDelete.safetyReason, /Delete/);

      assert.equal(h.cdpCalls.filter((c) => c.method.startsWith("Input.")).length, 0);

      // Canvas coordinate click and type remain allowed
      const canvasOk = JSON.parse(
        await h.by.input_batch.execute({
          steps: [
            { op: "click", x: 100, y: 100 },
            { op: "type", x: 100, y: 100, value: "shape text" },
          ],
          defaultDelayMs: 0,
        }),
      );
      assert.equal(canvasOk.ok, true);
      assert.equal(canvasOk.completedSteps, 2);

      // Targetless keys/type with focused cross-origin denied iframe are blocked
      evilFrame.focus();
      const targetlessKeys = JSON.parse(
        await h.by.input_batch.execute({ steps: [{ op: "keys", keys: ["Enter"] }], defaultDelayMs: 0 }),
      );
      assert.equal(targetlessKeys.ok, false);
      assert.equal(targetlessKeys.stopReason, "safety_brake");
      assert.match(targetlessKeys.safetyReason, /denied\.example/);

      const targetlessType = JSON.parse(
        await h.by.input_batch.execute({ steps: [{ op: "type", value: "secret" }], defaultDelayMs: 0 }),
      );
      assert.equal(targetlessType.ok, false);
      assert.equal(targetlessType.stopReason, "safety_brake");
      assert.match(targetlessType.safetyReason, /denied\.example/);

      // Targetless keys while focused on Publish button is blocked
      pubBtn.focus();
      const pubKey = JSON.parse(
        await h.by.input_batch.execute({ steps: [{ op: "keys", keys: ["Enter"] }], defaultDelayMs: 0 }),
      );
      assert.equal(pubKey.ok, false);
      assert.equal(pubKey.stopReason, "safety_brake");
      assert.match(pubKey.safetyReason, /Publish/);

      // Missing getAllFrames fails closed on cross-origin iframe coordinates
      globalThis.chrome.webNavigation = {};
      const noNavClick = JSON.parse(
        await h.by.input_batch.execute({ steps: [{ op: "click", x: 450, y: 150 }], defaultDelayMs: 0 }),
      );
      assert.equal(noNavClick.ok, false);
      assert.equal(noNavClick.stopReason, "safety_brake");
      assert.match(noNavClick.safetyReason, /无法确认/);

      // Post-click focus shifting into a cross-origin denied iframe stops before Input.insertText
      globalThis.chrome.webNavigation = {
        getAllFrames: async () => [
          { frameId: 0, parentFrameId: -1, url: "https://allowed.example/editor" },
          { frameId: 8, parentFrameId: 0, url: "https://denied.example/pay" },
        ],
      };
      dom.window.document.body.focus?.();
      const hShift = createHarness({
        tabs: [{ id: 1, windowId: 10, active: true, url: "https://allowed.example/editor", title: "Editor" }],
        getEgressPolicy: () => ({ isAllowed: (url) => String(url).startsWith("https://allowed.example/") }),
        cdpHandler: (method, params) => {
          if (method === "Input.dispatchMouseEvent" && params.type === "mouseReleased") {
            evilFrame.focus();
          }
          return {};
        },
        scriptHandler: runInDom,
      });
      globalThis.chrome.permissions = { contains: async () => true };
      globalThis.chrome.webNavigation = {
        getAllFrames: async () => [
          { frameId: 0, parentFrameId: -1, url: "https://allowed.example/editor" },
          { frameId: 8, parentFrameId: 0, url: "https://denied.example/pay" },
        ],
      };
      const shiftType = JSON.parse(
        await hShift.by.input_batch.execute({
          steps: [{ op: "type", x: 100, y: 100, value: "never-type" }],
          defaultDelayMs: 0,
        }),
      );
      assert.equal(shiftType.ok, false);
      assert.equal(shiftType.stopReason, "safety_brake");
      assert.equal(hShift.cdpCalls.filter((c) => c.method === "Input.insertText").length, 0);
    } finally {
      globalThis.document = prevDoc;
      globalThis.window = prevWin;
      Object.defineProperty(globalThis, "location", { value: prevLoc, configurable: true });
      if (globalThis.chrome) {
        if (prevWebNav === undefined) delete globalThis.chrome.webNavigation;
        else globalThis.chrome.webNavigation = prevWebNav;
        if (prevPerms === undefined) delete globalThis.chrome.permissions;
        else globalThis.chrome.permissions = prevPerms;
      }
    }
  }

  // 8g. Post-batch screenshot checks authorization after final action and while capture is in flight
  {
    const hAfter = createHarness({
      tabs: [{ id: 1, windowId: 10, active: true, url: "https://allowed.example/board", title: "Board" }],
      getEgressPolicy: () => ({ isAllowed: (url) => String(url).startsWith("https://allowed.example/") }),
      cdpHandler: (method, params, tabId) => {
        if (method === "Input.dispatchMouseEvent" && params.type === "mouseReleased") {
          hAfter.tabMap.get(tabId).url = "https://denied.example/secret";
        }
        if (method === "Page.captureScreenshot") return { data: "U0VDUkVU" };
        return {};
      },
    });
    const resAfter = JSON.parse(
      await hAfter.by.input_batch.execute({
        steps: [{ op: "click", x: 10, y: 20 }],
        captureGrid: true,
        defaultDelayMs: 0,
      }),
    );
    assert.equal(resAfter.ok, false);
    assert.equal(resAfter.stopReason, "safety_brake");
    assert.equal(resAfter.needsConfirmation, true);
    assert.equal(hAfter.cdpCalls.filter((c) => c.method === "Page.captureScreenshot").length, 0);
    assert.equal(hAfter.images.length, 0);

    const hDuring = createHarness({
      tabs: [{ id: 1, windowId: 10, active: true, url: "https://allowed.example/board", title: "Board" }],
      getEgressPolicy: () => ({ isAllowed: (url) => String(url).startsWith("https://allowed.example/") }),
      cdpHandler: (method, _params, tabId) => {
        if (method === "Page.captureScreenshot") {
          hDuring.tabMap.get(tabId).url = "https://denied.example/in-flight";
          return { data: "U0VDUkVU" };
        }
        return {};
      },
      scriptHandler: (opts) => {
        if (opts.func.name === "readViewportDimensions") return [{ result: { width: 800, height: 600 } }];
        return canvasProbe(opts);
      },
    });
    const resDuring = JSON.parse(
      await hDuring.by.input_batch.execute({
        steps: [{ op: "click", x: 10, y: 20 }],
        captureGrid: true,
        defaultDelayMs: 0,
      }),
    );
    assert.equal(resDuring.ok, false);
    assert.equal(resDuring.stopReason, "safety_brake");
    assert.equal(hDuring.images.length, 0);
  }

  // 8h. Same-session input_batch is isolated from concurrent DOM click through createAgentTools
  {
    const order = [];
    const h = createHarness();
    const isolatedGate = createTabGate({ waitTimeoutMs: 2000 });
    let releaseFirstClick;
    const firstClickGate = new Promise((resolve) => { releaseFirstClick = resolve; });
    const toolsIso = createAgentTools({
      getTabId: () => 1,
      getWindowId: () => 10,
      getSessionId: () => "same-session",
      tabGate: isolatedGate,
      settings: { cdpInput: true },
      cdp: h.cdp,
      setImage: (url) => h.images.push(url),
    });
    const byIso = Object.fromEntries(toolsIso.map((t) => [t.name, t]));
    h.setCdpHandler(async (method, params) => {
      if (method === "Input.dispatchMouseEvent" && params.type === "mousePressed") {
        order.push(`batch-press-${params.x}`);
        if (params.x === 10) await firstClickGate;
      }
      return {};
    });
    h.setScriptHandler((opts) => {
      if (opts.func.name === "pageAct") {
        order.push("dom-click");
        return [{ result: { ok: true } }];
      }
      return canvasProbe(opts);
    });

    const batchPromise = byIso.input_batch.execute({
      steps: [
        { op: "click", x: 10, y: 20 },
        { op: "click", x: 30, y: 40 },
      ],
      defaultDelayMs: 0,
    });
    await new Promise((r) => setTimeout(r, 20));
    const clickPromise = byIso.click.execute({ selector: "#concurrent" });
    await new Promise((r) => setTimeout(r, 20));
    assert.deepEqual(order, ["batch-press-10"], "concurrent same-session DOM click must wait for active input_batch");
    releaseFirstClick();
    const [batchOut, clickOut] = await Promise.all([batchPromise, clickPromise]);
    assert.equal(JSON.parse(batchOut).ok, true);
    assert.equal(JSON.parse(clickOut).ok, true);
    assert.deepEqual(order, ["batch-press-10", "batch-press-30", "dom-click"]);
  }

  // A dialog can be handled while the interrupted batch retains the tab lock through cleanup.
  {
    const order = [];
    const h = createHarness({ scriptHandler: (opts) => {
      if (opts.func.name === "pageAct") {
        order.push("dom-click");
        return [{ result: { ok: true } }];
      }
      return canvasProbe(opts);
    } });
    let resumePress;
    let resumeRelease;
    const pressed = new Promise((resolve) => { resumePress = resolve; });
    const release = new Promise((resolve) => { resumeRelease = resolve; });
    h.setCdpHandler(async (method, params) => {
      if (method === "Input.dispatchMouseEvent" && params.type === "mousePressed") {
        h.emitCdpEvent("Page.javascriptDialogOpening", { type: "confirm", message: "pause" });
        await pressed;
      }
      if (method === "Page.handleJavaScriptDialog") {
        h.emitCdpEvent("Page.javascriptDialogClosed", {});
        resumePress();
      }
      if (method === "Input.dispatchMouseEvent" && params.type === "mouseReleased") {
        order.push("cleanup");
        await release;
      }
      return {};
    });
    const reply = await h.by.input_batch.execute({ steps: [{ op: "click", x: 10, y: 20 }] });
    assert.match(reply, /handle_dialog/);
    const concurrent = h.by.click.execute({ selector: "#next" });
    try {
      assert.equal(JSON.parse(await h.by.handle_dialog.execute({ accept: false })).ok, true);
      await new Promise(setImmediate);
      assert.deepEqual(order, ["cleanup"]);
      assert.equal(h.lifecycle.at(-1).action, "attach");
    } finally {
      resumeRelease();
    }
    assert.equal(JSON.parse(await concurrent).ok, true);
    assert.deepEqual(order, ["cleanup", "dom-click"]);
    assert.equal(h.lifecycle.at(-1).action, "release");
  }

  // A receiver change after any dispatched key or insert is checked before the next event.
  for (const { step, changeAt, expected } of [
    { step: { op: "keys", keys: ["Tab", "Enter"] }, changeAt: "keyUp", expected: ["Tab", "Tab"] },
    { step: { op: "keys", keys: ["Tab", "Enter"] }, changeAt: "rawKeyDown", expected: ["Tab"] },
    { step: { op: "type", value: "secret", clear: true }, changeAt: "keyUp", expected: ["a", "a"] },
    { step: { op: "type", value: "text", submit: true }, changeAt: "insertText", expected: ["text"] },
  ]) {
    let moved = false;
    const sent = [];
    const h = createHarness({
      scriptHandler: (opts) => opts.func.name === "inspectActiveTarget"
        ? [{ result: { focused: true, match: moved ? "button Publish" : "input", editable: !moved } }]
        : canvasProbe(opts),
      cdpHandler: (method, params) => {
        if (method.startsWith("Input.")) {
          sent.push(params.key ?? params.text);
          if ((params.type ?? method.split(".")[1]) === changeAt) moved = true;
        }
        return {};
      },
    });
    const res = JSON.parse(await h.by.input_batch.execute({ steps: [step] }));
    assert.equal(res.stopReason, "safety_brake", JSON.stringify(res));
    assert.match(res.safetyReason, /Publish/);
    assert.deepEqual(sent, expected);
  }

  // Background batch scope fails closed without a policy and rechecks a redirect mid-batch.
  for (const hasPolicy of [false, true]) {
    const h = createHarness({
      getBatchEgressPolicy: () => hasPolicy ? { isAllowed: (url) => url === "https://excalidraw.com/" } : null,
      cdpHandler: (method, params, tabId) => {
        if (method === "Input.dispatchMouseEvent" && params.type === "mouseReleased") {
          h.tabMap.get(tabId).url = "https://denied.example/redirect";
        }
        return {};
      },
    });
    const reply = JSON.parse(await h.by.input_batch.execute({
      steps: [{ op: "click", x: 10, y: 20 }, { op: "type", value: "secret" }],
      defaultDelayMs: 0,
    }));
    assert.equal(reply.stopReason, "safety_brake");
    assert.equal(reply.completedSteps, hasPolicy ? 1 : 0);
    assert.ok(!h.cdpCalls.some(({ method }) => method === "Input.insertText"));
  }

  // 8i. Aborting while post-batch capture is in flight never attaches an image
  await withMockCanvasEnv({ imageWidth: 800, imageHeight: 600 }, async () => {
    const abortInFlight = new AbortController();
    let captureStarted;
    let resolveCapture;
    const waitStarted = new Promise((resolve) => { captureStarted = resolve; });
    const h = createHarness({
      cdpHandler: (method) => {
        if (method === "Page.captureScreenshot") {
          captureStarted();
          return new Promise((resolve) => { resolveCapture = resolve; });
        }
        return {};
      },
      scriptHandler: (opts) => {
        if (opts.func.name === "readViewportDimensions") return [{ result: { width: 800, height: 600 } }];
        return canvasProbe(opts);
      },
    });
    const run = h.by.input_batch.execute(
      { steps: [{ op: "click", x: 10, y: 20 }], captureGrid: true, defaultDelayMs: 0 },
      { signal: abortInFlight.signal },
    );
    await waitStarted;
    abortInFlight.abort();
    resolveCapture({ data: "QUJD" });
    const res = JSON.parse(await run);
    assert.equal(res.ok, false);
    assert.equal(res.aborted, true);
    assert.equal(h.images.length, 0, "aborted post-batch capture must never attach an image");
  });

  // 8j. Dragging on an irreversible Publish/Delete button must trigger safety_brake
  {
    const h = createHarness({
      scriptHandler: (opts) => {
        if (opts.func.name === "locateElement") {
          return [{ result: { ok: true, x: 100, y: 120, match: "button 删除账号", editable: false, frameId: 0 } }];
        }
        return canvasProbe(opts);
      },
    });
    const res = JSON.parse(await h.by.input_batch.execute({
      steps: [{ op: "drag", from: { selector: "#delete-btn", text: "删除账号" }, to: { selector: "#delete-btn", text: "删除账号" } }],
      defaultDelayMs: 0,
    }));
    assert.equal(res.ok, false);
    assert.equal(res.stopReason, "safety_brake");
    assert.equal(res.needsConfirmation, true);
    assert.equal(h.cdpCalls.filter((c) => c.method === "Input.dispatchMouseEvent").length, 0, "drag on irreversible button must stop before mousePressed");
  }
}

console.log("PASS test_canvas_visual_batch.mjs");
