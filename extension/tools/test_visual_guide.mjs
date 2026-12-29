import assert from "node:assert/strict";
import { performance } from "node:perf_hooks";
import { JSDOM } from "jsdom";
import {
  GUIDE_HOST_ID,
  GUIDE_KINDS,
  DEFAULT_GUIDE_TTL_MS,
  MAX_GUIDE_TTL_MS,
  MAX_GUIDE_MARKS,
  validateGuideMarks,
  renderGuideInPage,
  clearGuideInPage,
  showVisualGuide,
  clearVisualGuide,
  hasActiveVisualGuide,
  markVisualGuideCleared,
} from "../lib/agent/visual-guide.js";

function installGlobals(entries) {
  const saved = [];
  for (const [key, value] of Object.entries(entries)) {
    const desc = Object.getOwnPropertyDescriptor(globalThis, key);
    saved.push({ key, desc });
    Object.defineProperty(globalThis, key, {
      value,
      configurable: true,
      writable: true,
      enumerable: desc ? desc.enumerable : true,
    });
  }
  return () => {
    for (let i = saved.length - 1; i >= 0; i -= 1) {
      const { key, desc } = saved[i];
      if (desc) {
        Object.defineProperty(globalThis, key, desc);
      } else {
        delete globalThis[key];
      }
    }
  };
}

function createDomHarness() {
  const dom = new JSDOM(
    `<!doctype html><html><head></head><body><button id="target">导出</button></body></html>`,
    { pretendToBeVisual: true, url: "https://example.test/" },
  );
  const { window } = dom;
  const { document } = window;
  const shadows = [];
  const origAttachShadow = window.Element.prototype.attachShadow;
  window.Element.prototype.attachShadow = function patchedAttachShadow(init) {
    const shadow = origAttachShadow.call(this, init);
    shadows.push({ host: this, init, shadow });
    return shadow;
  };
  const restoreGlobals = installGlobals({
    window,
    document,
    Element: window.Element,
    HTMLElement: window.HTMLElement,
    SVGElement: window.SVGElement,
    Node: window.Node,
  });
  return {
    dom,
    window,
    document,
    shadows,
    restore() {
      window.Element.prototype.attachShadow = origAttachShadow;
      restoreGlobals();
      dom.window.close();
    },
  };
}

function installFakeTimers(win) {
  const origGlobalSet = globalThis.setTimeout;
  const origGlobalClear = globalThis.clearTimeout;
  const origWinSet = win ? win.setTimeout : undefined;
  const origWinClear = win ? win.clearTimeout : undefined;
  let now = 0;
  let nextId = 1;
  const timers = new Map();
  const scheduled = [];
  const clearedIds = [];

  function fakeSetTimeout(fn, delay = 0, ...args) {
    const id = nextId++;
    const ms = Math.max(0, Number(delay) || 0);
    const entry = { id, fn, delay: ms, dueAt: now + ms, args, cleared: false };
    timers.set(id, entry);
    scheduled.push({ id, delay: ms, dueAt: entry.dueAt });
    return id;
  }

  function fakeClearTimeout(id) {
    clearedIds.push(id);
    const entry = timers.get(id);
    if (entry) {
      entry.cleared = true;
      timers.delete(id);
    }
  }

  globalThis.setTimeout = fakeSetTimeout;
  globalThis.clearTimeout = fakeClearTimeout;
  if (win) {
    win.setTimeout = fakeSetTimeout;
    win.clearTimeout = fakeClearTimeout;
  }

  return {
    scheduled,
    clearedIds,
    pendingIds() {
      return [...timers.keys()];
    },
    pendingCount() {
      return timers.size;
    },
    advanceBy(ms) {
      const target = now + Math.max(0, Number(ms) || 0);
      while (true) {
        let nextEntry = null;
        for (const entry of timers.values()) {
          if (entry.cleared || entry.dueAt > target) continue;
          if (!nextEntry || entry.dueAt < nextEntry.dueAt || (entry.dueAt === nextEntry.dueAt && entry.id < nextEntry.id)) {
            nextEntry = entry;
          }
        }
        if (!nextEntry) break;
        now = nextEntry.dueAt;
        timers.delete(nextEntry.id);
        nextEntry.fn(...nextEntry.args);
      }
      now = target;
    },
    restore() {
      globalThis.setTimeout = origGlobalSet;
      globalThis.clearTimeout = origGlobalClear;
      if (win) {
        win.setTimeout = origWinSet;
        win.clearTimeout = origWinClear;
      }
    },
  };
}

function compileSelfContained() {
  const render = new Function("payload", `return (${renderGuideInPage.toString()})(payload);`);
  const clear = new Function(`return (${clearGuideInPage.toString()})();`);
  return { render, clear };
}

function hasLoneSurrogate(str) {
  return /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(str);
}

const SAMPLE_ALL_KINDS = [
  { kind: "box", x: 10, y: 20, w: 120, h: 48, label: "导出按钮", n: 1, color: "#f97316", strokeWidth: 2 },
  { kind: "ellipse", cx: 240, cy: 160, rx: 45, ry: 28, label: "重点区域", n: 2, color: "coral", strokeWidth: 2 },
  { kind: "arrow", x1: 130, y1: 44, x2: 200, y2: 140, label: "指向这里", color: "#0f0", strokeWidth: 2 },
  { kind: "label", x: 300, y: 80, n: 1, text: "点击导出", anchor: { x: 300, y: 80 }, to: { x: 120, y: 40 } },
  { kind: "ghost", op: "click", from: { x: 70, y: 44 } },
];

// ---------------------------------------------------------------------------
// 1. Constants exact values and frozen GUIDE_KINDS
// ---------------------------------------------------------------------------
{
  assert.equal(GUIDE_HOST_ID, "pagelens-visual-guide-host");
  assert.deepEqual(GUIDE_KINDS, ["box", "ellipse", "arrow", "label", "ghost"]);
  assert.equal(Object.isFrozen(GUIDE_KINDS), true, "GUIDE_KINDS must be frozen");
  assert.throws(() => {
    GUIDE_KINDS.push("circle");
  }, TypeError);
  assert.equal(DEFAULT_GUIDE_TTL_MS, 8000);
  assert.equal(MAX_GUIDE_TTL_MS, 20000);
  assert.equal(MAX_GUIDE_MARKS, 24);
}

// ---------------------------------------------------------------------------
// 2. validateGuideMarks
// ---------------------------------------------------------------------------
{
  // Valid marks for all 5 kinds (including optional label, anchor/to, ghost ops)
  const validAll = validateGuideMarks(
    [
      { kind: "box", x: 0, y: 0, w: 100, h: 40 },
      { kind: "box", x: 10, y: 20, w: 120, h: 50, label: "提交", n: 1, strokeWidth: 2 },
      { kind: "ellipse", cx: 150, cy: 100, rx: 30, ry: 20, n: 2, strokeWidth: 2 },
      { kind: "arrow", x1: 10, y1: 10, x2: 90, y2: 90, strokeWidth: 3 },
      { kind: "label", x: 40, y: 50, n: 1, text: "第一步", anchor: { x: 40, y: 50 } },
      { kind: "label", x: 120, y: 130, n: 2, text: "第二步", to: { x: 140, y: 150 } },
      { kind: "label", x: 60, y: 70, n: 3, text: "", anchor: { x: 60, y: 70 }, to: { x: 160, y: 170 } },
      { kind: "label", x: 80, y: 90, text: "只有文字", anchor: { x: 80, y: 90 } },
      { kind: "ghost", op: "click", from: { x: 120, y: 200 } },
      { kind: "ghost", op: "drag", from: { x: 100, y: 100 }, to: { x: 300, y: 220 } },
      { kind: "ghost", op: "hover", from: { x: 250, y: 180 } },
    ],
    { ttlMs: 5000 },
  );
  assert.equal(validAll.ok, true);
  assert.equal(validAll.marks.length, 11);
  assert.equal(validAll.ttlMs, 5000);

  // Empty array, non-array, > MAX_GUIDE_MARKS rejected; exactly 24 accepted
  assert.equal(validateGuideMarks([]).ok, false);
  for (const bad of [null, undefined, "box", {}, 42]) {
    assert.equal(validateGuideMarks(bad).ok, false, `non-array ${String(bad)} must fail`);
  }
  const exactly24 = Array.from({ length: MAX_GUIDE_MARKS }, (_, i) => ({
    kind: "box",
    x: i * 10,
    y: 10,
    w: 20,
    h: 20,
  }));
  const res24 = validateGuideMarks(exactly24);
  assert.equal(res24.ok, true);
  assert.equal(res24.marks.length, MAX_GUIDE_MARKS);
  const tooMany25 = [...exactly24, { kind: "box", x: 250, y: 10, w: 20, h: 20 }];
  assert.equal(validateGuideMarks(tooMany25).ok, false);

  // Unknown kinds rejected
  for (const kind of ["circle", "script", "", undefined, null, 123]) {
    const res = validateGuideMarks([{ kind, x: 10, y: 10, w: 20, h: 20 }]);
    assert.equal(res.ok, false, `unknown kind ${String(kind)} must fail`);
  }
  for (const badEntry of [null, undefined, "box", 123]) {
    assert.equal(validateGuideMarks([badEntry]).ok, false);
  }

  // Non-finite / invalid coords and missing required fields rejected
  const invalidMarks = [
    { kind: "box", x: Number.NaN, y: 10, w: 40, h: 20 },
    { kind: "box", x: Number.POSITIVE_INFINITY, y: 10, w: 40, h: 20 },
    { kind: "box", x: 10, y: Number.NEGATIVE_INFINITY, w: 40, h: 20 },
    { kind: "box", x: "100", y: 10, w: 40, h: 20 },
    { kind: "box", x: 10, y: 10, w: 40 },
    { kind: "box", x: 10, y: 10, w: 0, h: 20 },
    { kind: "box", x: 10, y: 10, w: -10, h: 20 },
    { kind: "box", x: 10, y: 10, w: 10, h: 0 },
    { kind: "ellipse", cx: Number.NaN, cy: 50, rx: 20, ry: 10 },
    { kind: "ellipse", cx: 50, cy: 50, rx: 0, ry: 10 },
    { kind: "ellipse", cx: 50, cy: 50, rx: -5, ry: 10 },
    { kind: "ellipse", cx: 50, cy: 50, rx: 10, ry: Number.POSITIVE_INFINITY },
    { kind: "arrow", x1: 10, y1: 10 },
    { kind: "arrow", x2: 50, y2: 50 },
    { kind: "arrow", x1: Number.NaN, y1: 10, x2: 50, y2: 50 },
    { kind: "arrow", x1: 10, y1: 10, x2: "100", y2: 50 },
    { kind: "arrow", x1: 10, y1: Number.POSITIVE_INFINITY, x2: 50, y2: 50 },
    { kind: "label", text: "缺坐标" },
    { kind: "label", x: Number.NaN, y: 20, text: "非法x" },
    { kind: "label", x: 10, y: 20, text: "" },
    { kind: "label", x: 1, y: 2, n: 3 },
    { kind: "label", x: 10, y: 20, text: "   " },
    { kind: "label", x: 10, y: 20, text: "坏锚点", n: 1, anchor: { x: Number.NaN, y: 50 } },
    { kind: "label", x: 10, y: 20, text: "坏终点", to: { x: "50", y: 60 } },
    { kind: "ghost", op: "drag", from: { x: 10, y: 20 } },
    { kind: "ghost", op: "drag", from: { x: 10, y: 20 }, to: { x: Number.NaN, y: 50 } },
    { kind: "ghost", op: "doubleclick", from: { x: 10, y: 20 } },
    { kind: "ghost", op: "", from: { x: 10, y: 20 } },
    { kind: "ghost", from: { x: 10, y: 20 } },
    { kind: "ghost", op: "click" },
    { kind: "ghost", op: "click", from: { x: "100", y: 20 } },
    { kind: "ghost", op: "hover", from: { x: 10, y: Number.POSITIVE_INFINITY } },
  ];
  for (const badMark of invalidMarks) {
    const res = validateGuideMarks([badMark]);
    assert.equal(res.ok, false, `invalid mark should fail: ${JSON.stringify(badMark)}`);
    assert.ok(typeof res.error === "string" && res.error.length > 0);
  }

  // Top-level TTL clamping
  const box = [{ kind: "box", x: 10, y: 10, w: 40, h: 20 }];
  assert.equal(validateGuideMarks(box, { ttlMs: 100 }).ttlMs, 500);
  assert.equal(validateGuideMarks(box, { ttlMs: 99999 }).ttlMs, 20000);
  assert.equal(validateGuideMarks(box, { ttlMs: undefined }).ttlMs, 8000);
  assert.equal(validateGuideMarks(box, { ttlMs: Number.NaN }).ttlMs, 8000);
  assert.equal(validateGuideMarks(box).ttlMs, 8000);

  // Ghost TTL clamping and negative rejection
  const ghostHigh = validateGuideMarks([{ kind: "ghost", op: "click", from: { x: 10, y: 20 }, ttlMs: 5000 }]);
  assert.equal(ghostHigh.ok, true);
  assert.equal(ghostHigh.marks[0].ttlMs, 600);

  const ghostLow = validateGuideMarks([{ kind: "ghost", op: "click", from: { x: 10, y: 20 }, ttlMs: 20 }]);
  assert.equal(ghostLow.ok, true);
  assert.equal(ghostLow.marks[0].ttlMs, 100);

  const ghostDefault = validateGuideMarks([{ kind: "ghost", op: "hover", from: { x: 10, y: 20 } }]);
  assert.equal(ghostDefault.ok, true);
  assert.equal(ghostDefault.marks[0].ttlMs, 600);

  const ghostNeg = validateGuideMarks([{ kind: "ghost", op: "click", from: { x: 10, y: 20 }, ttlMs: -1 }]);
  assert.equal(ghostNeg.ok, false);

  // Color sanitization
  const defaultColorRes = validateGuideMarks([{ kind: "box", x: 1, y: 2, w: 10, h: 10 }]);
  assert.equal(defaultColorRes.ok, true);
  const safeDefaultColor = defaultColorRes.marks[0].color;
  assert.ok(typeof safeDefaultColor === "string" && safeDefaultColor.length > 0);

  const validColors = ["#f97316", "#0f0", "rgb(10, 20, 30)", "rgba(249, 115, 22, 0.85)", "coral"];
  for (const color of validColors) {
    const res = validateGuideMarks([{ kind: "box", x: 1, y: 2, w: 10, h: 10, color }]);
    assert.equal(res.ok, true, `valid color ${color} must pass`);
    assert.equal(res.marks[0].color.toLowerCase(), color.toLowerCase());
  }

  const badColors = [
    "red;position:fixed;background:url(javascript:alert(1))",
    "url(evil)",
    "rgb(999,0,0)",
  ];
  for (const color of badColors) {
    const res = validateGuideMarks([{ kind: "box", x: 1, y: 2, w: 10, h: 10, color }]);
    assert.equal(res.ok, true, `bad color ${color} should fall back instead of crashing`);
    assert.equal(res.marks[0].color, safeDefaultColor, `bad color ${color} must map to safe default`);
    assert.doesNotMatch(res.marks[0].color, /[;()]|url|javascript|999/i);
  }

  // Label text sanitization and Unicode code-point truncation
  const xssCases = [
    {
      input: "<script>alert(1)</script>点击导出",
      mustInclude: "点击导出",
      mustExclude: /<|>|script/i,
    },
    {
      input: "<img src=x onerror=alert(1)>按钮",
      mustInclude: "按钮",
      mustExclude: /<|>|onerror|img/i,
    },
    {
      input: "<svg onload=alert(1)",
      mustInclude: "",
      mustExclude: /<|>|onload|svg/i,
    },
  ];
  for (const { input, mustInclude, mustExclude } of xssCases) {
    const res = validateGuideMarks([{ kind: "box", x: 1, y: 2, w: 20, h: 20, label: input }]);
    assert.equal(res.ok, true);
    const cleaned = res.marks[0].label ?? "";
    assert.doesNotMatch(cleaned, mustExclude, `XSS residue in ${JSON.stringify(cleaned)}`);
    if (mustInclude) {
      assert.ok(cleaned.includes(mustInclude), `expected ${mustInclude} in ${JSON.stringify(cleaned)}`);
    }
  }

  const longUnicode = "导出按钮🚀".repeat(20); // 100 code points, 120 UTF-16 code units
  const truncatedBox = validateGuideMarks([{ kind: "box", x: 1, y: 2, w: 20, h: 20, label: longUnicode }]);
  assert.equal(truncatedBox.ok, true);
  assert.ok(Array.from(truncatedBox.marks[0].label).length <= 80);
  assert.ok(Array.from(truncatedBox.marks[0].label).length > 0);
  assert.equal(hasLoneSurrogate(truncatedBox.marks[0].label), false, "emoji truncation must preserve surrogate pairs");

  const truncatedLabel = validateGuideMarks([
    { kind: "label", x: 10, y: 10, n: 1, text: longUnicode, anchor: { x: 20, y: 20 } },
  ]);
  assert.equal(truncatedLabel.ok, true);
  assert.ok(Array.from(truncatedLabel.marks[0].text).length <= 80);
  assert.equal(hasLoneSurrogate(truncatedLabel.marks[0].text), false);
}

// ---------------------------------------------------------------------------
// 3. Self-contained serialization check (zero closures)
// ---------------------------------------------------------------------------
{
  const harness = createDomHarness();
  try {
    const { render, clear } = compileSelfContained();
    const payload = validateGuideMarks(SAMPLE_ALL_KINDS, { ttlMs: 6000 });
    assert.equal(payload.ok, true);

    const rendered = render({ marks: payload.marks, ttlMs: payload.ttlMs });
    assert.equal(rendered.ok, true);
    assert.equal(rendered.hostId, GUIDE_HOST_ID);
    assert.equal(rendered.ttlMs, 6000);
    assert.equal(rendered.rendered, SAMPLE_ALL_KINDS.length);
    assert.ok(harness.document.getElementById(GUIDE_HOST_ID));

    assert.equal(clear(), true);
    assert.equal(harness.document.getElementById(GUIDE_HOST_ID), null);
    assert.equal(clear(), false);
  } finally {
    harness.restore();
  }
}

// ---------------------------------------------------------------------------
// 4. Closed Shadow DOM, pointer-events:none, SVG primitives, reuse, conflict, XSS
// ---------------------------------------------------------------------------
{
  const harness = createDomHarness();
  try {
    const { render, clear } = compileSelfContained();
    const validated = validateGuideMarks(SAMPLE_ALL_KINDS, { ttlMs: 7000 });
    assert.equal(validated.ok, true);

    const result = render({ marks: validated.marks, ttlMs: validated.ttlMs });
    assert.equal(result.ok, true);
    assert.equal(result.hostId, GUIDE_HOST_ID);

    const host = harness.document.getElementById(GUIDE_HOST_ID);
    assert.ok(host, "host element must exist");
    assert.equal(host.tagName, "DIV");
    assert.equal(host.parentElement, harness.document.documentElement);
    assert.equal(host.getAttribute("data-pagelens-guide"), "1");
    assert.equal(host.getAttribute("aria-hidden"), "true");
    assert.equal(host.style.pointerEvents, "none");
    assert.equal(host.style.position, "fixed");
    assert.equal(host.style.zIndex, "2147483646");
    assert.equal(host.style.contain, "strict");

    // Closed shadow root verification
    assert.equal(harness.shadows.length, 1);
    assert.deepEqual(harness.shadows[0].init, { mode: "closed" });
    assert.equal(harness.shadows[0].host, host);
    assert.equal(host.shadowRoot, null, "closed shadowRoot must stay hidden from page scripts");

    const shadow = harness.shadows[0].shadow;
    const styleEl = shadow.querySelector("style");
    assert.ok(styleEl, "shadow style element must exist");
    assert.match(styleEl.textContent, /pointer-events\s*:\s*none\s*!important/i);

    const svg = shadow.querySelector("svg");
    assert.ok(svg, "shadow svg root must exist");
    assert.equal(svg.getAttribute("pointer-events"), "none");
    assert.ok(shadow.querySelector("rect"), "box must render <rect>");
    assert.ok(shadow.querySelector("ellipse"), "ellipse must render <ellipse>");

    const line = [...shadow.querySelectorAll("line")].find((el) => el.hasAttribute("marker-end"));
    assert.ok(line, "arrow must render <line> with marker-end");
    const markerEnd = line.getAttribute("marker-end") || "";
    const markerMatch = markerEnd.match(/url\(#([^)]+)\)/);
    assert.ok(markerMatch, `line marker-end should reference a marker id, got ${markerEnd}`);
    const marker = shadow.querySelector(`defs marker[id="${markerMatch[1]}"]`);
    assert.ok(marker, "referenced <marker> must exist inside <defs>");

    const textNodes = [...shadow.querySelectorAll("text")].map((el) => el.textContent || "");
    assert.ok(textNodes.some((t) => t.includes("导出按钮") || t.includes("点击导出")), "label pill <text> must exist");

    const ghost = shadow.querySelector('g[data-guide-kind="ghost"]');
    assert.ok(ghost, 'ghost must render <g data-guide-kind="ghost">');

    // No active HTML/script elements inside shadow root
    assert.equal(shadow.querySelectorAll("script, img, iframe, foreignObject").length, 0);

    // Every element inside shadow has pointer-events none or is enforced by universal shadow CSS rule
    const cssEnforcesUniversalNone = /\*\s*[^{]*\{[^}]*pointer-events\s*:\s*none\s*!important/is.test(
      styleEl.textContent,
    );
    for (const el of shadow.querySelectorAll("*")) {
      const attr = el.getAttribute("pointer-events");
      const inline = el.style ? el.style.pointerEvents : "";
      assert.notEqual(attr, "auto");
      assert.notEqual(attr, "all");
      assert.notEqual(inline, "auto");
      assert.notEqual(inline, "all");
      assert.ok(
        cssEnforcesUniversalNone || attr === "none" || inline === "none" || el.tagName === "STYLE",
        `element <${el.tagName}> must enforce pointer-events:none`,
      );
    }

    // Re-render reuses same host and replaces previous marks without throwing
    const rerendered = render({
      marks: [{ kind: "box", x: 5, y: 5, w: 50, h: 30, label: "替换后" }],
      ttlMs: 4000,
    });
    assert.equal(rerendered.ok, true);
    assert.equal(rerendered.rendered, 1);
    assert.equal(harness.document.getElementById(GUIDE_HOST_ID), host);
    assert.equal(harness.shadows.length, 1, "must reuse existing closed shadow host");
    assert.equal(shadow.querySelectorAll("ellipse").length, 0, "prior ellipse must be cleared");
    assert.equal(shadow.querySelectorAll('g[data-guide-kind="ghost"]').length, 0, "prior ghost must be cleared");
    assert.ok([...shadow.querySelectorAll("text")].some((el) => (el.textContent || "").includes("替换后")));

    // XSS defense-in-depth directly via renderGuideInPage (bypassing validateGuideMarks)
    const xssDirect = renderGuideInPage({
      marks: [
        {
          kind: "box",
          x: 10,
          y: 10,
          w: 80,
          h: 40,
          label: '<img src=x onerror=alert(1)><script>alert(2)</script>安全标签',
          color: "red;background:url(javascript:alert(1))",
        },
      ],
      ttlMs: 4000,
    });
    assert.equal(xssDirect.ok, true);
    assert.equal(shadow.querySelectorAll("script, img, iframe, foreignObject").length, 0);
    assert.equal(harness.document.querySelectorAll("script, img, iframe").length, 0);
    for (const el of shadow.querySelectorAll("*")) {
      assert.equal(el.hasAttribute("onerror"), false);
      assert.equal(el.hasAttribute("onload"), false);
    }
    for (const textEl of shadow.querySelectorAll("text")) {
      const content = textEl.textContent || "";
      assert.doesNotMatch(content, /[<>]|script/i);
    }

    assert.equal(clear(), true);
  } finally {
    harness.restore();
  }
}

// Foreign element with same id must NOT be clobbered
{
  const harness = createDomHarness();
  try {
    const foreign = harness.document.createElement("div");
    foreign.id = GUIDE_HOST_ID;
    foreign.textContent = "foreign-content";
    harness.document.body.appendChild(foreign);

    const payload = validateGuideMarks([{ kind: "box", x: 1, y: 1, w: 10, h: 10 }]);
    const res = renderGuideInPage({ marks: payload.marks, ttlMs: payload.ttlMs });
    assert.equal(res.ok, false);
    assert.equal(res.error, "host_id_conflict");
    assert.equal(harness.document.getElementById(GUIDE_HOST_ID), foreign);
    assert.equal(foreign.textContent, "foreign-content");
    assert.equal(harness.shadows.length, 0);

    // clearGuideInPage must not remove a foreign element lacking data-pagelens-guide="1"
    assert.equal(clearGuideInPage(), false);
    assert.equal(harness.document.getElementById(GUIDE_HOST_ID), foreign);
  } finally {
    harness.restore();
  }
}

// ---------------------------------------------------------------------------
// 5. clearGuideInPage, showVisualGuide, clearVisualGuide, active tracking
// ---------------------------------------------------------------------------
{
  const usedTabs = [101, 102, 103, 104, 105, 106, 107, 108, 109];
  const harness = createDomHarness();
  try {
    const validBox = [{ kind: "box", x: 12, y: 16, w: 100, h: 40, label: "步骤" }];

    // Fast-path: no active overlay -> 0ms, skipped: true, zero injections
    {
      let injectCalls = 0;
      const injectImpl = async () => {
        injectCalls += 1;
        return [{ result: true }];
      };
      const t0 = performance.now();
      const cleared = await clearVisualGuide(101, { injectImpl });
      const elapsed = performance.now() - t0;
      assert.equal(cleared.ok, true);
      assert.equal(cleared.skipped, true);
      assert.equal(cleared.cleared, false);
      assert.equal(cleared.waitedMs, 0);
      assert.equal(injectCalls, 0);
      assert.ok(elapsed < 15, `expected fast-path < 15ms, got ${elapsed.toFixed(2)}ms`);
      assert.equal(hasActiveVisualGuide(101), false);
    }

    // showVisualGuide injects renderGuideInPage in ISOLATED world and marks active
    {
      const calls = [];
      const injectImpl = async (req) => {
        calls.push(req);
        const result = req.func(...(req.args || []));
        return [{ result }];
      };
      const shown = await showVisualGuide(102, { marks: validBox, ttlMs: 4000 }, { injectImpl });
      assert.equal(shown.ok, true);
      assert.equal(calls.length, 1);
      assert.deepEqual(calls[0].target, { tabId: 102 });
      assert.equal(calls[0].world, "ISOLATED");
      assert.equal(calls[0].func, renderGuideInPage);
      assert.equal(hasActiveVisualGuide(102), true);

      // showVisualGuide(..., { clear: true }) clears without 32ms wait
      const t0 = performance.now();
      const cleared = await showVisualGuide(102, { clear: true }, { injectImpl });
      const elapsed = performance.now() - t0;
      assert.equal(cleared.ok, true);
      assert.equal(cleared.waitedMs, 0);
      assert.equal(calls.length, 2);
      assert.equal(calls[1].world, "ISOLATED");
      assert.equal(calls[1].func, clearGuideInPage);
      assert.ok(elapsed < 20, `clear: true must skip 32ms wait, got ${elapsed.toFixed(2)}ms`);
      assert.equal(hasActiveVisualGuide(102), false);
    }

    // Invalid tabId or invalid marks fail without calling injectImpl
    {
      let injectCalls = 0;
      const injectImpl = async () => {
        injectCalls += 1;
        return [{ result: { ok: true } }];
      };
      for (const badTabId of [0, -1, "1", Number.NaN, undefined]) {
        const res = await showVisualGuide(badTabId, { marks: validBox }, { injectImpl });
        assert.equal(res.ok, false, `invalid tabId ${String(badTabId)} must fail`);
      }
      assert.equal((await showVisualGuide(103, { marks: [] }, { injectImpl })).ok, false);
      assert.equal((await showVisualGuide(103, { marks: [{ kind: "bogus" }] }, { injectImpl })).ok, false);
      assert.equal(injectCalls, 0);
      assert.equal(hasActiveVisualGuide(103), false);
    }

    // Fallback to globalThis.chrome.scripting.executeScript when injectImpl is null
    {
      const calls = [];
      const restoreChrome = installGlobals({
        chrome: {
          scripting: {
            executeScript: async (req) => {
              calls.push(req);
              return [{ result: req.func(...(req.args || [])) }];
            },
          },
        },
      });
      try {
        const shown = await showVisualGuide(104, { marks: validBox, ttlMs: 3000 }, { injectImpl: null });
        assert.equal(shown.ok, true);
        assert.equal(calls.length, 1);
        assert.deepEqual(calls[0].target, { tabId: 104 });
        assert.equal(calls[0].world, "ISOLATED");
        assert.equal(calls[0].func, renderGuideInPage);
        assert.equal(hasActiveVisualGuide(104), true);
        clearGuideInPage();
      } finally {
        restoreChrome();
      }
    }

    // clearVisualGuide with waitFrame: true waits ~32ms when overlay was present
    {
      const calls = [];
      const injectImpl = async (req) => {
        calls.push(req);
        return [{ result: req.func(...(req.args || [])) }];
      };
      await showVisualGuide(105, { marks: validBox, ttlMs: 5000 }, { injectImpl });
      assert.equal(hasActiveVisualGuide(105), true);

      const t0 = performance.now();
      const cleared = await clearVisualGuide(105, { injectImpl, waitFrame: true });
      const elapsed = performance.now() - t0;
      assert.equal(cleared.ok, true);
      assert.equal(cleared.cleared, true);
      assert.equal(cleared.waitedMs, 32);
      assert.ok(elapsed >= 20, `expected real ~32ms wait (>=20ms), got ${elapsed.toFixed(2)}ms`);
      assert.equal(calls.length, 2);
      assert.equal(calls[1].world, "ISOLATED");
      assert.equal(calls[1].func, clearGuideInPage);
      assert.equal(hasActiveVisualGuide(105), false);
    }

    // clearVisualGuide with waitFrame: false skips wait
    {
      const injectImpl = async (req) => [{ result: req.func(...(req.args || [])) }];
      await showVisualGuide(106, { marks: validBox, ttlMs: 5000 }, { injectImpl });
      const cleared = await clearVisualGuide(106, { injectImpl, waitFrame: false });
      assert.equal(cleared.ok, true);
      assert.equal(cleared.cleared, true);
      assert.equal(cleared.waitedMs, 0);
      assert.equal(hasActiveVisualGuide(106), false);
    }

    // clearVisualGuide when in-page already expired (returns false) skips wait
    {
      const injectShow = async (req) => [{ result: req.func(...(req.args || [])) }];
      await showVisualGuide(107, { marks: validBox, ttlMs: 5000 }, { injectImpl: injectShow });
      clearGuideInPage(); // simulate overlay already gone in page
      const cleared = await clearVisualGuide(107, {
        injectImpl: async () => [{ result: false }],
        waitFrame: true,
      });
      assert.equal(cleared.ok, true);
      assert.equal(cleared.cleared, false);
      assert.equal(cleared.waitedMs, 0);
      assert.equal(hasActiveVisualGuide(107), false);
    }

    // clearVisualGuide swallows injection errors cleanly and clears active state
    {
      await showVisualGuide(
        108,
        { marks: validBox, ttlMs: 5000 },
        { injectImpl: async () => [{ result: { ok: true, rendered: 1, hostId: GUIDE_HOST_ID, ttlMs: 5000 } }] },
      );
      assert.equal(hasActiveVisualGuide(108), true);
      const cleared = await clearVisualGuide(108, {
        injectImpl: async () => {
          throw new Error("tab_closed");
        },
      });
      assert.equal(cleared.ok, false);
      assert.equal(cleared.cleared, false);
      assert.match(String(cleared.error || ""), /tab_closed/);
      assert.equal(hasActiveVisualGuide(108), false);
    }

    // markVisualGuideCleared immediately marks inactive so next clearVisualGuide takes 0ms fast-path
    {
      let injectCalls = 0;
      const injectImpl = async () => {
        injectCalls += 1;
        return [{ result: { ok: true, rendered: 1, hostId: GUIDE_HOST_ID, ttlMs: 5000 } }];
      };
      await showVisualGuide(109, { marks: validBox, ttlMs: 5000 }, { injectImpl });
      assert.equal(hasActiveVisualGuide(109), true);
      assert.equal(markVisualGuideCleared(109), true);
      assert.equal(hasActiveVisualGuide(109), false);
      assert.equal(markVisualGuideCleared(109), false);

      injectCalls = 0;
      const cleared = await clearVisualGuide(109, { injectImpl });
      assert.equal(cleared.skipped, true);
      assert.equal(cleared.cleared, false);
      assert.equal(cleared.waitedMs, 0);
      assert.equal(injectCalls, 0);
    }
  } finally {
    for (const tabId of usedTabs) {
      markVisualGuideCleared(tabId);
    }
    harness.restore();
  }
}

// ---------------------------------------------------------------------------
// 6. Auto-TTL expiry & ghost TTL expiry (deterministic fake timers)
// ---------------------------------------------------------------------------
{
  const harness = createDomHarness();
  const clock = installFakeTimers(harness.window);
  try {
    const { render, clear } = compileSelfContained();

    // Ghost expires at ghost TTL while main host remains alive until main TTL
    const validated = validateGuideMarks(
      [
        { kind: "box", x: 10, y: 10, w: 60, h: 30 },
        { kind: "ghost", op: "click", from: { x: 40, y: 25 }, ttlMs: 500 },
      ],
      { ttlMs: 4000 },
    );
    assert.equal(validated.ok, true);
    const rendered = render({ marks: validated.marks, ttlMs: validated.ttlMs });
    assert.equal(rendered.ok, true);

    const host = harness.document.getElementById(GUIDE_HOST_ID);
    const shadow = harness.shadows[harness.shadows.length - 1].shadow;
    assert.ok(host);
    assert.ok(shadow.querySelector('g[data-guide-kind="ghost"]'));

    clock.advanceBy(499);
    assert.ok(harness.document.getElementById(GUIDE_HOST_ID), "host must remain before main TTL");
    assert.ok(shadow.querySelector('g[data-guide-kind="ghost"]'), "ghost must remain before ghost TTL");

    clock.advanceBy(1);
    assert.equal(shadow.querySelector('g[data-guide-kind="ghost"]'), null, "ghost must disappear at ghost TTL");
    assert.ok(harness.document.getElementById(GUIDE_HOST_ID), "main host must survive ghost TTL");
    assert.ok(shadow.querySelector("rect"), "non-ghost marks must survive ghost TTL");

    clock.advanceBy(3499);
    assert.ok(harness.document.getElementById(GUIDE_HOST_ID), "host must remain before main TTL expiry");

    clock.advanceBy(1);
    assert.equal(harness.document.getElementById(GUIDE_HOST_ID), null, "host must be removed when main TTL fires");

    // clearGuideInPage() before expiry cancels BOTH main timer and ghost timers
    const scheduledBefore = clock.scheduled.length;
    const multiGhost = validateGuideMarks(
      [
        { kind: "box", x: 10, y: 10, w: 60, h: 30 },
        { kind: "ghost", op: "click", from: { x: 30, y: 20 }, ttlMs: 400 },
        { kind: "ghost", op: "hover", from: { x: 50, y: 40 }, ttlMs: 600 },
      ],
      { ttlMs: 5000 },
    );
    assert.equal(multiGhost.ok, true);
    render({ marks: multiGhost.marks, ttlMs: multiGhost.ttlMs });

    const newTimerIds = clock.scheduled.slice(scheduledBefore).map((t) => t.id);
    assert.ok(newTimerIds.length >= 2, `expected main + ghost timers, got ${newTimerIds.length}`);
    assert.equal(clear(), true);
    for (const id of newTimerIds) {
      assert.ok(clock.clearedIds.includes(id), `timer ${id} must be cancelled by clearGuideInPage`);
    }
    assert.equal(clock.pendingCount(), 0, "all in-page timers must be cleared");
    clock.advanceBy(10000);
    assert.equal(harness.document.getElementById(GUIDE_HOST_ID), null);

    // Host-side TTL timer marks hasActiveVisualGuide(tabId) back to false after ttlMs + 25 ms
    const tabId = 110;
    const shown = await showVisualGuide(
      tabId,
      { marks: [{ kind: "box", x: 10, y: 10, w: 50, h: 25 }], ttlMs: 1000 },
      { injectImpl: async (req) => [{ result: req.func(...(req.args || [])) }] },
    );
    assert.equal(shown.ok, true);
    assert.equal(hasActiveVisualGuide(tabId), true);

    clock.advanceBy(999);
    assert.equal(hasActiveVisualGuide(tabId), true, "tab must still be active before TTL expires");

    clock.advanceBy(26);
    assert.equal(hasActiveVisualGuide(tabId), false, "tab must expire after ttlMs + 25ms");

    let postExpiryInjects = 0;
    const afterExpiry = await clearVisualGuide(tabId, {
      injectImpl: async () => {
        postExpiryInjects += 1;
        return [{ result: true }];
      },
    });
    assert.equal(afterExpiry.skipped, true);
    assert.equal(postExpiryInjects, 0);

    // Race B: failed second showVisualGuide must NOT strand first show's TTL timer
    const raceTabB = 112;
    const firstShow = await showVisualGuide(
      raceTabB,
      { marks: [{ kind: "box", x: 1, y: 1, w: 20, h: 20 }], ttlMs: 1000 },
      { injectImpl: async (req) => [{ result: req.func(...(req.args || [])) }] },
    );
    assert.equal(firstShow.ok, true);
    assert.equal(hasActiveVisualGuide(raceTabB), true);
    const failedShow = await showVisualGuide(
      raceTabB,
      { marks: [{ kind: "box", x: 1, y: 1, w: 20, h: 20 }], ttlMs: 2000 },
      { injectImpl: async () => [{ result: { ok: false, error: "host_id_conflict" } }] },
    );
    assert.equal(failedShow.ok, false);
    assert.equal(failedShow.error, "host_id_conflict");
    clock.advanceBy(1030);
    assert.equal(hasActiveVisualGuide(raceTabB), false, "first TTL timer must still expire active state");
  } finally {
    markVisualGuideCleared(110);
    markVisualGuideCleared(112);
    clock.restore();
    harness.restore();
  }
}

// ---------------------------------------------------------------------------
// 7. Audit regression checks (null-proto kind, label anchor+to, DOM clobbering, Race A, ReDoS cap)
// ---------------------------------------------------------------------------
{
  // Null-prototype kind must return { ok: false } instead of throwing TypeError
  const nullProtoRes = validateGuideMarks([{ kind: Object.create(null) }]);
  assert.equal(nullProtoRes.ok, false);

  // Label with valid anchor + invalid `to` must fail validation
  const badToRes = validateGuideMarks([
    { kind: "label", x: 10, y: 10, text: "提示", anchor: { x: 20, y: 20 }, to: { x: "bad", y: 5 } },
  ]);
  assert.equal(badToRes.ok, false);

  // Unbounded repeated unclosed tags complete quickly and strip cleanly
  const noisy = "<script".repeat(1500) + "<style".repeat(1500) + "提示";
  const noisyRes = validateGuideMarks([{ kind: "box", x: 1, y: 1, w: 10, h: 10, label: noisy }]);
  assert.equal(noisyRes.ok, true);
  assert.doesNotMatch(noisyRes.marks[0].label ?? "", /[<>]/);

  // DOM-clobbering form with named child `getAttribute` must not throw
  const harness = createDomHarness();
  try {
    const form = harness.document.createElement("form");
    form.id = GUIDE_HOST_ID;
    const inp = harness.document.createElement("input");
    inp.name = "getAttribute";
    form.appendChild(inp);
    harness.document.body.appendChild(form);

    const { render, clear } = compileSelfContained();
    const res = render({ marks: [{ kind: "box", x: 1, y: 1, w: 10, h: 10 }], ttlMs: 1000 });
    assert.equal(res.ok, false);
    assert.equal(res.error, "host_id_conflict");
    assert.equal(clear(), false);
  } finally {
    harness.restore();
  }

  // Race A: markVisualGuideCleared while showVisualGuide is in flight prevents resurrection
  const raceTabA = 111;
  let resolveRender;
  const funcsCalled = [];
  const pendingShow = showVisualGuide(
    raceTabA,
    { marks: [{ kind: "box", x: 1, y: 1, w: 20, h: 20 }], ttlMs: 2000 },
    {
      injectImpl: async (req) => {
        funcsCalled.push(req.func);
        if (req.func === renderGuideInPage) {
          return new Promise((resolve) => {
            resolveRender = () => resolve([{ result: { ok: true, rendered: 1, hostId: GUIDE_HOST_ID, ttlMs: 2000 } }]);
          });
        }
        return [{ result: true }];
      },
    },
  );
  await Promise.resolve();
  assert.equal(markVisualGuideCleared(raceTabA), false);
  resolveRender();
  const raceResult = await pendingShow;
  assert.equal(raceResult.ok, false);
  assert.equal(raceResult.error, "cancelled_by_clear");
  assert.equal(hasActiveVisualGuide(raceTabA), false);
  assert.deepEqual(funcsCalled, [renderGuideInPage, clearGuideInPage]);
  markVisualGuideCleared(raceTabA);
}

console.log("PASS test_visual_guide.mjs");
