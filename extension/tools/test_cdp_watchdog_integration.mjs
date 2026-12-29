import assert from "node:assert/strict";
import { test } from "node:test";
import { createAgentTools, resolveActiveTools } from "../lib/agent/tools.js";
import { GUIDE_HOST_ID, markVisualGuideCleared, showVisualGuide } from "../lib/agent/visual-guide.js";
import { WATCHDOG_DEFAULTS } from "../lib/agent/visual-watchdog.js";
import { createCdp } from "../lib/cdp.js";

const tabId = 71;
const windowId = 10;
const tab = { id: tabId, windowId, active: true, url: "https://example.com/board", title: "Board" };
const { gridW, gridH } = WATCHDOG_DEFAULTS;
const viewport = { width: gridW * 10, height: gridH * 10 };
const marks = [{ kind: "box", x: 10, y: 10, w: 80, h: 80 }];
const click = { op: "click", x: 105, y: 105 };
const drag = { op: "drag", from: { x: 20, y: 20 }, to: { x: 55, y: 55 }, dragSteps: 2 };
const type = { op: "type", x: 105, y: 105, value: "canvas label" };
const wait = { op: "wait", ms: 0 };
const still = new Uint8Array(gridW * gridH);

function changedGrid({ x, y, width, height }) {
  const grid = new Uint8Array(still);
  for (let row = y; row < y + height; row++) {
    grid.fill(200, row * gridW + x, row * gridW + x + width);
  }
  return grid;
}

function createHarness(t, {
  frames,
  showGuideOnRelease = false,
  customCapture,
  onTabWaitState,
  tabActive = true,
  clearFailures = 0,
} = {}) {
  const originalChrome = globalThis.chrome;
  const targetTab = { ...tab, active: tabActive };
  const events = [];
  const images = [];
  let guideVisible = false;
  let frameIndex = 0;
  let remainingClearFailures = clearFailures;

  t.after(async () => {
    try {
      if (guideVisible) await byName.visual_guide.execute({ clear: true });
    } finally {
      markVisualGuideCleared(tabId);
      globalThis.chrome = originalChrome;
    }
  });

  const record = (name, details = {}) => events.push({ name, guideVisible, ...details });
  const data = "AA==";
  const dataUrl = `data:image/jpeg;base64,${data}`;
  const cdp = createCdp({
    idleMs: 0,
    shortIdleMs: 0,
    api: {
      attach: async () => {},
      detach: async () => {},
      onEvent: { addListener() {} },
      onDetach: { addListener() {} },
      sendCommand: async ({ tabId: commandTab }, method, params) => {
        assert.equal(commandTab, tabId);
        if (method === "Page.getLayoutMetrics") {
          return {
            cssVisualViewport: { clientWidth: viewport.width, clientHeight: viewport.height },
            cssContentSize: viewport,
          };
        }
        if (method === "Page.captureScreenshot") {
          record("cdp capture", params);
          return { data };
        }
        if (method.startsWith("Input.")) {
          record(method, params);
          if (showGuideOnRelease && params?.type === "mouseReleased") {
            // Bring the guide back after the batch's initial cleanup so the
            // in-batch capture has to clear it again.
            assert.equal((await showVisualGuide(tabId, { marks })).ok, true);
          }
        }
        return {};
      },
    },
  });

  globalThis.chrome = {
    tabs: {
      get: async (id) => {
        assert.equal(id, tabId);
        return targetTab;
      },
      query: async () => [targetTab],
      captureVisibleTab: async () => {
        record("visible capture");
        return dataUrl;
      },
    },
    scripting: {
      executeScript: async ({ func, args, world, target }) => {
        assert.equal(target.tabId, tabId);
        switch (func.name) {
          case "renderGuideInPage":
            assert.equal(world, "ISOLATED");
            guideVisible = true;
            record("show guide");
            return [{ result: { ok: true, rendered: args[0].marks.length, hostId: GUIDE_HOST_ID, ttlMs: args[0].ttlMs } }];
          case "clearGuideInPage": {
            assert.equal(world, "ISOLATED");
            if (remainingClearFailures > 0) {
              remainingClearFailures--;
              record("failed guide clear");
              throw new Error("guide injection interrupted");
            }
            const cleared = guideVisible;
            guideVisible = false;
            record("clear guide");
            return [{ result: cleared }];
          }
          case "inspectPointTarget":
            return [{ result: { found: true, match: "canvas" } }];
          case "inspectActiveTarget":
            return [{ result: { focused: false } }];
          case "readViewportDimensions":
            return [{ result: viewport }];
          default:
            return [{ result: null }];
        }
      },
    },
  };

  const tools = createAgentTools({
    cdp,
    getTabId: () => tabId,
    getWindowId: () => windowId,
    getSessionId: () => "watchdog-integration",
    settings: { cdpInput: true },
    setImage: (url) => images.push(url),
    onTabWaitState,
    ...(customCapture ? {
      capture: async () => {
        if (typeof customCapture === "function") await customCapture();
        record("custom capture");
        return dataUrl;
      },
    } : {}),
    ...(frames ? {
      captureWatchdogGrid: async (captureTab, { stepIndex }) => {
        assert.equal(captureTab, tabId);
        record("watchdog capture", { stepIndex });
        const grid = frames[frameIndex++];
        if (grid instanceof Error) throw grid;
        if (!grid) return { ok: false, reason: "watchdog_unavailable" };
        return { ok: true, grid, gridW, gridH, viewport };
      },
    } : {}),
  });
  const byName = Object.fromEntries(tools.map((tool) => [tool.name, tool]));
  const batch = async (args) => JSON.parse(await byName.input_batch.execute({ defaultDelayMs: 0, ...args }));
  const guide = (args = { marks }) => byName.visual_guide.execute(args);
  return { tools, byName, events, images, batch, guide };
}

function assertWatchdogStop(h, result, stopReason, classification, step) {
  assert.equal(result.ok, false);
  assert.equal(result.stopReason, stopReason);
  assert.equal(result.failedStep, 0);
  assert.equal(result.completedSteps, 1);
  assert.deepEqual(result.results.map(({ op }) => op), [step.op]);
  assert.equal(result.watchdog.class, classification);
  assert.deepEqual(
    h.events.filter(({ name }) => name === "watchdog capture").map(({ stepIndex }) => stepIndex),
    [null, 0],
  );
  assert.equal(h.images.length, 0, "watchdog frames are never attached to the conversation");
}

test("watchdog off and omitted preserve batch results without sampling", async (t) => {
  const h = createHarness(t, { frames: [still] });
  assert.deepEqual(h.byName.input_batch.parameters.properties.watchdog.enum, ["off", "canvas", "form"]);
  for (const args of [{ watchdog: "off" }, {}]) {
    const result = await h.batch({ ...args, steps: [drag, wait, type] });
    assert.equal(result.ok, true);
    assert.equal(result.completedSteps, 3);
    assert.equal(Object.hasOwn(result, "watchdog"), false);
    assert.equal(Object.hasOwn(result, "watchdogStatus"), false);
  }
  assert.deepEqual(h.events.filter(({ name }) => name.endsWith("capture")), []);
});

for (const step of [drag, type, click]) {
  test(`canvas watchdog stops a zero-change ${step.op} before the following type`, async (t) => {
    const h = createHarness(t, { frames: [still, still] });
    const result = await h.batch({ watchdog: "canvas", steps: [step, type], captureGrid: true });
    assertWatchdogStop(h, result, "silent_no_visual_change", "zero_change", step);
    assert.equal(h.events.filter(({ name }) => name === "Input.insertText").length, step === type ? 1 : 0);
    assert.equal(h.events.some(({ name }) => name === "cdp capture"), false);
  });
}

for (const [classification, bounds] of [
  ["external_disturbance", { x: 54, y: 26, width: 10, height: 10 }],
  ["unexpected_modal", { x: 17, y: 6, width: 30, height: 20 }],
]) {
  test(`canvas watchdog stops for ${classification}`, async (t) => {
    const h = createHarness(t, { frames: [still, changedGrid(bounds)] });
    const result = await h.batch({ watchdog: "canvas", steps: [drag, type] });
    assertWatchdogStop(h, result, "visual_interrupt", classification, drag);
    assert.equal(h.events.some(({ name }) => name === "Input.insertText"), false);
  });
}

test("canvas watchdog accepts visible feedback at the end of a long drag", async (t) => {
  const destination = changedGrid({ x: 49, y: 19, width: 10, height: 10 });
  const h = createHarness(t, { frames: [still, destination] });
  const result = await h.batch({
    watchdog: "canvas",
    steps: [{ ...drag, to: { x: 540, y: 240 } }],
  });
  assert.equal(result.ok, true);
  assert.deepEqual(result.watchdog, { mode: "canvas", checkpoints: 1, classes: { expected_local: 1 } });
});

test("form watchdog records benign caret changes and finishes typing", async (t) => {
  const caret = changedGrid({ x: 10, y: 10, width: 1, height: 2 });
  const h = createHarness(t, { frames: [still, caret, still] });
  const result = await h.batch({ watchdog: "form", steps: [click, type] });
  assert.equal(result.ok, true);
  assert.equal(result.completedSteps, 2);
  assert.deepEqual(result.watchdog, { mode: "form", checkpoints: 2, classes: { benign_caret: 2 } });
  assert.equal(h.events.filter(({ name }) => name === "Input.insertText").length, 1);
});

for (const [label, frames] of [["baseline", [null]], ["checkpoint", [still, new Error("capture failed")]]]) {
  test(`unavailable watchdog ${label} does not impersonate zero change`, async (t) => {
    const h = createHarness(t, { frames });
    const result = await h.batch({ watchdog: "canvas", steps: [drag, type] });
    assert.equal(result.ok, true);
    assert.equal(result.completedSteps, 2);
    assert.equal(result.watchdogStatus, "watchdog_unavailable");
    assert.equal(result.watchdog?.classes?.zero_change, undefined);
  });
}

test("visual_guide is available in core_reader and supports explicit clearing", async (t) => {
  const h = createHarness(t);
  const active = resolveActiveTools({ tools: h.tools });
  assert.ok(active.some(({ name }) => name === "visual_guide"));
  assert.ok(!active.some(({ name }) => name === "input_batch"));
  const shown = await h.guide({ marks, ttlMs: 3000 });
  assert.equal(shown.ok, true);
  assert.equal(shown.rendered, 1);
  assert.equal(shown.ttlMs, 3000);
  assert.equal((await h.guide({ tabId, clear: true })).cleared, true);
  assert.deepEqual(h.events.map(({ name }) => name), ["show guide", "clear guide"]);
});

for (const [captureName, args, customCapture] of [
  ["visible capture", {}, false],
  ["custom capture", {}, true],
  ["cdp capture", { fullPage: true }, false],
]) {
  test(`screenshot clears visual guides before ${captureName}`, async (t) => {
    const h = createHarness(t, { customCapture });
    assert.equal((await h.guide()).ok, true);
    assert.match(await h.byName.screenshot.execute(args), /^已截取/);
    assert.deepEqual(h.events.map(({ name }) => name), ["show guide", "clear guide", captureName]);
    assert.equal(h.events.at(-1).guideVisible, false);
    assert.equal(h.images.length, 1);
  });
}

test("a failed explicit guide clear is retried before the next screenshot", async (t) => {
  const h = createHarness(t, { clearFailures: 1 });
  assert.equal((await h.guide()).ok, true);
  assert.equal((await h.guide({ clear: true })).ok, false);
  assert.match(await h.byName.screenshot.execute({}), /^已截取/);
  assert.deepEqual(h.events.map(({ name }) => name), ["show guide", "failed guide clear", "clear guide", "visible capture"]);
  assert.equal(h.events.at(-1).guideVisible, false);
});

test("screenshot clears a rendered guide whose host tracking expired before the page timer", async (t) => {
  const h = createHarness(t);
  assert.equal((await h.guide()).ok, true);
  markVisualGuideCleared(tabId);
  assert.match(await h.byName.screenshot.execute({}), /^已截取/);
  assert.deepEqual(h.events.map(({ name }) => name), ["show guide", "clear guide", "visible capture"]);
  assert.equal(h.events.at(-1).guideVisible, false);
});

test("screenshot aborts on a failed visible capture cleanup and retries the cleanup next time", async (t) => {
  const h = createHarness(t, { clearFailures: 1 });
  assert.equal((await h.guide()).ok, true);
  assert.match(await h.byName.screenshot.execute({}), /^截图失败.*视觉引导/);
  assert.deepEqual(h.events.map(({ name }) => name), ["show guide", "failed guide clear"]);
  assert.deepEqual(h.images, []);
  assert.match(await h.byName.screenshot.execute({}), /^已截取/);
  assert.deepEqual(h.events.slice(-2).map(({ name }) => name), ["clear guide", "visible capture"]);
  assert.equal(h.events.at(-1).guideVisible, false);
});

test("failed background CDP cleanup cannot switch to the screenshot fallback", async (t) => {
  const h = createHarness(t, { tabActive: false, customCapture: true, clearFailures: 1 });
  assert.equal((await h.guide()).ok, true);
  assert.match(await h.byName.screenshot.execute({}), /^截图失败.*视觉引导/);
  assert.deepEqual(h.events.map(({ name }) => name), ["show guide", "failed guide clear"]);
  assert.deepEqual(h.images, []);
  assert.match(await h.byName.screenshot.execute({}), /^已截取/);
  assert.deepEqual(h.events.slice(-2).map(({ name }) => name), ["clear guide", "cdp capture"]);
  assert.equal(h.events.at(-1).guideVisible, false);
});

test("a same-session visual_guide waits for an in-flight screenshot", async (t) => {
  const started = Promise.withResolvers();
  const release = Promise.withResolvers();
  const queued = Promise.withResolvers();
  const h = createHarness(t, {
    customCapture: () => {
      started.resolve();
      return release.promise;
    },
    onTabWaitState: ({ waiting, toolName }) => {
      if (waiting && toolName === "visual_guide") queued.resolve("queued");
    },
  });
  const screenshot = h.byName.screenshot.execute({});
  const rendered = screenshot.then(() => "shot finished");
  assert.equal(await Promise.race([started.promise.then(() => "capturing"), rendered]), "capturing");
  const guide = h.guide();
  try {
    assert.equal(await Promise.race([queued.promise, guide.then(() => "guide rendered")]), "queued");
    assert.deepEqual(h.events, []);
  } finally {
    release.resolve();
    await Promise.allSettled([screenshot, guide]);
  }
  assert.match(await screenshot, /^已截取/);
  assert.equal((await guide).ok, true);
  assert.deepEqual(h.events.map(({ name }) => name), ["custom capture", "show guide"]);
});

test("input_batch clears at entry and again before captureGridShot", async (t) => {
  const h = createHarness(t, { showGuideOnRelease: true });
  assert.equal((await h.guide()).ok, true);
  const result = await h.batch({ steps: [click], captureGrid: true });
  assert.equal(result.ok, true);
  assert.ok(result.grid);
  assert.deepEqual(h.events.slice(0, 2).map(({ name }) => name), ["show guide", "clear guide"]);
  assert.deepEqual(h.events.slice(-3).map(({ name }) => name), ["show guide", "clear guide", "cdp capture"]);
  assert.equal(h.events.at(-1).guideVisible, false);
  assert.equal(h.images.length, 1);
});

test("production watchdog capture uses JPEG quality 50 and clears guides before sampling", async (t) => {
  const originalBitmap = globalThis.createImageBitmap;
  const originalCanvas = globalThis.OffscreenCanvas;
  t.after(() => {
    globalThis.createImageBitmap = originalBitmap;
    globalThis.OffscreenCanvas = originalCanvas;
  });
  globalThis.createImageBitmap = async (blob) => {
    assert.equal(blob.type, "image/jpeg");
    return { width: gridW, height: gridH, close() {} };
  };
  globalThis.OffscreenCanvas = class {
    getContext() {
      return {
        drawImage() {},
        getImageData: () => ({ data: new Uint8ClampedArray(4 * still.length) }),
      };
    }
  };

  const h = createHarness(t, { showGuideOnRelease: true });
  assert.equal((await h.guide()).ok, true);
  const result = await h.batch({ watchdog: "canvas", steps: [drag, type] });
  assert.equal(result.stopReason, "silent_no_visual_change");
  assert.equal(result.watchdog.class, "zero_change");
  const captures = h.events.filter(({ name }) => name === "cdp capture");
  assert.equal(captures.length, 2);
  for (const capture of captures) {
    assert.equal(capture.quality, 50);
    assert.equal(capture.format, "jpeg");
    assert.equal(capture.guideVisible, false);
    assert.equal(h.events[h.events.indexOf(capture) - 1].name, "clear guide");
  }
  assert.equal(h.images.length, 0);
});
