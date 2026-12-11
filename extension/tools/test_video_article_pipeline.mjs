import assert from "node:assert/strict";
import { getArticleAsset, loadVideoArticleCache, parseAssetRefs, saveArticleAsset, saveVideoArticleCache } from "../lib/video-article-assets.js";
import { analyzeFrameRgba } from "../lib/video-article-capture.js";
import {
  nudgeArticleKeyframe,
  replaceKeyframeWithCurrentPlayer,
  runVideoToArticle,
} from "../lib/video-article-pipeline.js";
import {
  ARTICLE_DENSITIES,
  ARTICLE_STYLES,
  computeFigureBudget,
  condenseCueTranscript,
  detectVisualDeictics,
  exportCleanMarkdown,
  normalizeCuesForArticle,
  planVideoArticle,
  validateArticlePlaceholders,
} from "../lib/video-article-planner.js";
import { installMemoryIndexedDB } from "./idb_mem.mjs";

installMemoryIndexedDB();

function figureCount(plan) {
  return plan.sections.reduce((sum, section) => sum + section.figures.length, 0);
}

function assertWindow(figure, durationSec) {
  assert.equal(figure.windowStartSec, Math.max(0, figure.targetSec - 2));
  assert.equal(figure.windowEndSec, Math.min(durationSec, figure.targetSec + 6));
  assert.ok(figure.targetSec >= 0 && figure.targetSec <= durationSec);
  assert.ok(figure.windowStartSec >= 0 && figure.windowEndSec <= durationSec);
}

console.log("styles");
assert.deepEqual(Object.values(ARTICLE_STYLES).map(({ id }) => id), ["deep", "tutorial", "notes"]);
assert.equal(ARTICLE_STYLES.deep.label, "内容介绍文档");
assert.deepEqual(Object.values(ARTICLE_DENSITIES).map(({ id, min, max }) => [id, min, max]), [
  ["compact", 0, 5], ["balanced", 0, 9], ["rich", 0, 14],
]);
assert.equal(ARTICLE_DENSITIES.balanced.label, "按需配图（复杂概念与图表）");

console.log("cues");
const normalized = normalizeCuesForArticle([
  null,
  { start: 1.234, end: 1.987, text: "  hello   world \n next " },
  { start: "nope", text: "skip" },
  { start: 65.5, text: "  second  " },
  { start: 70.25, end: 71.5, text: "third" },
]);
assert.equal(normalized.length, 3);
assert.equal(normalized[0].cueId, "c0001");
assert.equal(normalized[1].cueId, "c0002");
assert.equal(normalized[2].cueId, "c0003");
assert.equal(normalized[0].start, 1.234);
assert.equal(normalized[0].end, 1.987);
assert.equal(normalized[0].text, "hello world next");
assert.equal(normalized[0].durationSec, normalized[0].end - normalized[0].start);
assert.equal(normalized[1].start, 65.5);
assert.equal(normalized[1].end, 70.25);
assert.equal(normalized[1].durationSec, 70.25 - 65.5);
assert.equal(normalized[2].end, 71.5);
assert.equal(normalizeCuesForArticle(null).length, 0);

console.log("deictics");
const zh = detectVisualDeictics("如图所示，请看这里的架构，再看终端");
assert.equal(zh.matched, true);
assert.ok(zh.score >= 4);
assert.deepEqual(zh.hints.slice(0, 3), ["如图", "看这里", "架构"]);
assert.ok(zh.hints.includes("终端"));
const en = detectVisualDeictics("As you can see on screen, look at the diagram and the code.");
assert.equal(en.matched, true);
assert.ok(en.hints.includes("as you can see"));
assert.ok(en.hints.includes("on screen"));
assert.ok(en.hints.includes("look at"));
assert.ok(en.hints.includes("diagram"));
assert.ok(en.hints.includes("code"));
const none = detectVisualDeictics("今天只是随便聊聊天气");
assert.deepEqual(none, { matched: false, score: 0, hints: [] });
assert.equal(detectVisualDeictics("the decoder is fine").matched, false);

console.log("budget");
const talk = computeFigureBudget({
  durationSec: 900,
  density: "balanced",
  style: "deep",
  detectedType: "talking_head",
});
const podcast = computeFigureBudget({
  durationSec: 900,
  density: "rich",
  style: "tutorial",
  detectedType: "podcast",
});
const tutorial = computeFigureBudget({
  durationSec: 900,
  density: "balanced",
  style: "tutorial",
  detectedType: "tutorial",
});
assert.equal(talk.min, 0);
assert.equal(talk.max, Math.min(3, ARTICLE_DENSITIES.balanced.max));
assert.equal(podcast.min, 0);
assert.equal(podcast.max, Math.min(3, ARTICLE_DENSITIES.rich.max));
assert.ok(tutorial.max > talk.max);
assert.equal(tutorial.min, 0);
assert.ok(tutorial.minGapSec < talk.minGapSec);
const short = computeFigureBudget({ durationSec: 30, density: "balanced", style: "deep" });
const mid = computeFigureBudget({ durationSec: 600, density: "balanced", style: "deep" });
const long = computeFigureBudget({ durationSec: 3 * 3600, density: "balanced", style: "deep" });
assert.ok(short.max < mid.max);
assert.ok(short.max <= 2);
assert.equal(mid.max, ARTICLE_DENSITIES.balanced.max);
assert.ok(long.max > mid.max);
assert.ok(long.max <= 22);
assert.ok(short.min <= short.max && mid.min <= mid.max && long.min <= long.max);
assert.ok(mid.minGapSec > 0 && long.minGapSec > 0);
assert.deepEqual(computeFigureBudget({ durationSec: 0 }).max, 0);

console.log("transcript windows");
const longCues = [];
for (let i = 0; i < 800; i += 1) {
  const marker = i === 0
    ? "OPENING_MARKER "
    : i === 399
      ? "MIDDLE_MARKER "
      : i === 799
        ? "ENDING_MARKER "
        : "";
  longCues.push({
    start: i * 5.25,
    end: i * 5.25 + 2.125,
    text: `${marker}普通字幕${"字".repeat(70)}`,
  });
}
const packed = normalizeCuesForArticle(longCues);
const rawTranscript = packed.map((cue) => `[${cue.cueId}] ${cue.text}`).join("\n");
assert.ok(rawTranscript.length > 24000);
const condensed = condenseCueTranscript(packed);
assert.ok(condensed.length > 24000 && condensed.length <= 64000);
assert.ok(condensed.includes("OPENING_MARKER"));
assert.ok(condensed.includes("MIDDLE_MARKER"));
assert.ok(condensed.includes("ENDING_MARKER"));
assert.ok(condensed.indexOf("OPENING_MARKER") < condensed.indexOf("MIDDLE_MARKER"));
assert.ok(condensed.indexOf("MIDDLE_MARKER") < condensed.indexOf("ENDING_MARKER"));
assert.ok(condensed.includes("省略"));
assert.ok(condenseCueTranscript(packed, { maxChars: 12000 }).length <= 12000);

console.log("plan json");
const baseCues = [
  { start: 2.5, end: 6.25, text: "先讲背景" },
  { start: 12.5, end: 18, text: "如图，看这里的架构分层" },
  { start: 40, end: 48.5, text: "下面代码在终端里执行" },
  { start: 70, end: 76, text: "对比图说明差异" },
  { start: 100, end: 108, text: "收束结论" },
];
const fenced = await planVideoArticle({
  title: "缓存怎么命中",
  url: "https://www.youtube.com/watch?v=planjson01",
  durationSec: 100,
  cues: baseCues,
  style: "deep",
  density: "balanced",
  model: { model: "planner" },
  completeChatImpl: async (_model, opts) => {
    assert.equal(opts.temperature, 0.2);
    assert.ok(opts.messages.some((message) => String(message.content).includes("c0002")));
    assert.ok(String(opts.messages[1].content).includes("[0:12]"));
    return [
      "可以，计划如下：",
      "```json",
      JSON.stringify({
        articleTitle: "缓存命中",
        summary: "第二次请求走缓存。",
        contentType: "tutorial",
        sections: [
          {
            id: "intro",
            title: "背景",
            startSec: -5,
            endSec: 30,
            keyPoints: ["先看请求"],
            visualNeed: "demo",
            figures: [{
              id: "shot-a",
              targetSec: 10.5,
              visualNeed: "diagram",
              reason: "架构图",
              captionHint: "分层",
            }],
          },
          {
            title: "越界",
            startSec: 80,
            endSec: 9999,
            keyPoints: ["结尾"],
            figures: [{ id: "shot-b", targetSec: 1000, reason: "超出时长" }],
          },
        ],
      }),
      "```",
      "希望有帮助",
    ].join("\n");
  },
});
assert.equal(fenced.articleTitle, "缓存命中");
assert.equal(fenced.contentType, "tutorial");
assert.equal(fenced.sections[0].startSec, 0);
assert.equal(fenced.sections[0].endSec, 30);
assert.equal(fenced.sections[0].figures[0].targetSec, 10.5);
assertWindow(fenced.sections[0].figures[0], 100);
assert.equal(fenced.sections[0].figures[0].windowStartSec, 8.5);
assert.equal(fenced.sections[0].figures[0].windowEndSec, 16.5);
assert.equal(figureCount(fenced), 1);

for (const requested of [[], [{ targetSec: 46, visualNeed: "diagram", windowStartSec: 44, windowEndSec: 52 }]]) {
  const conceptual = await planVideoArticle({
    title: "缓存架构与工作原理",
    durationSec: 120,
    cues: baseCues,
    visualPeaks: [{ timestampSec: 46, structureRatio: 0.73 }],
    completeChatImpl: async (_model, opts) => {
      assert.match(opts.messages.map(({ content }) => content).join("\n"), /46/);
      return JSON.stringify({
        articleTitle: "缓存架构",
        sections: [
          { title: "定义", startSec: 40, endSec: 60, keyPoints: ["定义依赖关系"], figures: requested },
          { title: "结果示例", startSec: 0, endSec: 18, keyPoints: ["说明更早出现的结果"], figures: [] },
        ],
      });
    },
  });
  assert.deepEqual(conceptual.sections.map(({ startSec }) => startSec), [40, 0]);
  assert.equal(figureCount(conceptual), requested.length);
  if (requested.length) assert.equal(conceptual.sections[0].figures[0].windowEndSec, 52);
}

const capped = await planVideoArticle({
  title: "口播",
  url: "https://www.youtube.com/watch?v=plantalk01",
  durationSec: 600,
  cues: baseCues,
  style: "deep",
  density: "balanced",
  completeChatImpl: async () => JSON.stringify({
    articleTitle: "口播",
    summary: "访谈",
    contentType: "talking_head",
    sections: [{
      id: "s1",
      title: "全片",
      startSec: 0,
      endSec: 600,
      keyPoints: ["聊"],
      figures: Array.from({ length: 12 }, (_item, index) => ({
        id: `fig${index + 1}`,
        targetSec: index * 30,
        reason: "镜头",
      })),
    }],
  }),
});
assert.equal(capped.contentType, "talking_head");
assert.ok(figureCount(capped) <= 3);
for (const figure of capped.sections.flatMap((section) => section.figures)) assertWindow(figure, 600);

console.log("plan fallback");
let plannerCalls = 0;
const fallback = await planVideoArticle({
  title: "实操演示",
  url: "https://youtu.be/fallback01",
  durationSec: 600,
  cues: [
    { start: 5, end: 9, text: "开场" },
    { start: 30.5, end: 36, text: "如图，看屏幕上的界面" },
    { start: 90, end: 96, text: "中间过渡一下" },
    { start: 180, end: 188, text: "终端里跑下面代码" },
    { start: 300, end: 308, text: "这张对比图" },
    { start: 420, end: 430, text: "继续演示" },
    { start: 560, end: 590, text: "结尾回顾 PPT" },
  ],
  style: "tutorial",
  density: "balanced",
  completeChatImpl: async () => {
    plannerCalls += 1;
    return "抱歉，我无法输出 JSON {这不是对象";
  },
});
assert.equal(plannerCalls, 1);
assert.ok(fallback.sections.length >= 1);
assert.equal(fallback.plannerFallback, true);
assert.ok(figureCount(fallback) >= 1);
assert.ok(figureCount(fallback) <= computeFigureBudget({
  durationSec: 600,
  density: "balanced",
  style: "tutorial",
  detectedType: fallback.contentType,
}).max);
for (const figure of fallback.sections.flatMap((section) => section.figures)) assertWindow(figure, 600);
const thrown = await planVideoArticle({
  title: "异常也要成稿",
  durationSec: 80,
  cues: [{ start: 1.5, end: 4, text: "如图" }],
  completeChatImpl: async () => {
    throw new Error("planner down");
  },
});
assert.ok(thrown.sections.length >= 1);
assert.equal(thrown.articleTitle, "异常也要成稿");
const noVisualCues = Array.from({ length: 10 }, (_, index) => ({
  start: index * 55, end: index * 55 + 20, text: "这种系统通过队列和背压隔离负载。",
}));
const noCueFallback = await planVideoArticle({
  title: "事件驱动工作原理", durationSec: 600, density: "rich", cues: noVisualCues,
  completeChatImpl: async () => "bad response",
});
assert.equal(figureCount(noCueFallback), 0);
assert.notEqual(noCueFallback.contentType, "talking_head");

console.log("placeholders");
const sourceMd = [
  "正文",
  '![架构](asset:v2a_ok01 "1:02")',
  '![假图](asset:v2a_missing "3:04")',
  "![外链](https://evil.test/a.png)",
  "![短](asset:abc)",
].join("\n");
const cleaned = validateArticlePlaceholders(sourceMd, new Map([["v2a_ok01", { id: "v2a_ok01" }]]));
assert.ok(cleaned.includes('![架构](asset:v2a_ok01 "1:02")'));
assert.equal(cleaned.includes("asset:v2a_missing"), false);
assert.ok(cleaned.includes("> 假图（3:04）"));
assert.equal(cleaned.includes("https://evil.test"), false);
assert.ok(cleaned.includes("> 外链"));
assert.ok(cleaned.includes("![短](asset:abc)"));
const quoted = validateArticlePlaceholders("![Sample](asset:demo_frame_1 '00:05')", new Set());
assert.equal(quoted.includes("asset:demo_frame_1"), false);
assert.ok(quoted.includes("> Sample（00:05）"));
const keptQuote = validateArticlePlaceholders("![Sample](asset:demo_frame_1 '00:05')", new Set(["demo_frame_1"]));
assert.ok(keptQuote.includes("asset:demo_frame_1"));
const fromObject = validateArticlePlaceholders(sourceMd, { v2a_ok01: true, v2a_missing: false });
assert.equal(fromObject.includes("asset:v2a_missing"), false);
assert.equal(validateArticlePlaceholders(cleaned, { v2a_ok01: true }).includes("asset:v2a_ok01"), true);

const plain = exportCleanMarkdown(sourceMd, { mode: "plain" });
assert.equal(plain.includes('> [视频截图 1:02] 架构'), true);
assert.equal(plain.includes('> [视频截图 3:04] 假图'), true);
assert.equal(plain.includes("asset:v2a_"), false);
assert.ok(plain.includes("![短](asset:abc)"));
const relative = exportCleanMarkdown('![架构](asset:v2a_ok01 "1:02")', {
  mode: "relative",
  assetsById: { v2a_ok01: { mime: "image/png" } },
});
assert.equal(relative, '![架构](./assets/v2a_ok01.png "1:02")');

console.log("pipeline");
const demoCues = [
  { start: 1, end: 4, text: "先说目标" },
  { start: 10, end: 16, text: "如图，看这里的架构" },
  { start: 28, end: 34, text: "过渡说明" },
  { start: 50, end: 58, text: "终端里执行下面代码" },
  { start: 90, end: 98, text: "界面上这张对比图" },
  { start: 130, end: 140, text: "演示最后一屏 PPT" },
];

function diagramPlan(times = [10, 50, 90, 130]) {
  return JSON.stringify({
    articleTitle: "系统的工作原理",
    contentType: "concept_explainer",
    summary: "把请求的职责拆成独立组件。",
    sections: [{
      id: "main",
      title: "核心架构",
      startSec: 0,
      endSec: 180,
      keyPoints: ["入口、调度和执行之间有明确边界。"],
      figures: times.map((targetSec, index) => ({
        id: `shot-${index}`, targetSec, visualNeed: "diagram", captionHint: `字幕提示 ${index}`,
      })),
    }],
  });
}

function metrics(index = 0) {
  return {
    sharpness: 600,
    structureRatio: 0.35,
    edgeDensity: 0.18,
    isBlackOrBlank: false,
    isBlurry: false,
    blockGrid: Array(64).fill(index * 28),
  };
}

function capturedFrame(request, index) {
  return {
    ...metrics(index),
    index,
    requestId: request.id,
    tSec: request.targetSec,
    blob: Uint8Array.from([index + 1, Math.round(request.targetSec) % 255]),
    width: 1280,
    height: 720,
    mime: "image/webp",
    captionHint: request.captionHint,
  };
}

function harness() {
  const captureCalls = [];
  const streamCalls = [];
  const enrichCalls = [];
  return {
    captureCalls,
    streamCalls,
    enrichCalls,
    deps: {
      async completeChatImpl() {
        return diagramPlan();
      },
      async enrichCaption({ asset }) {
        enrichCalls.push(asset.tSec);
        return "终端里的成功日志";
      },
      async captureKeyframes(options) {
        captureCalls.push(options);
        if (options.signal?.aborted) throw new DOMException("Aborted", "AbortError");
        assert.equal(typeof options.interpretRunning, "boolean");
        options.onProgress({ channel: "media-helper", completed: 1, total: options.requests.length });
        return {
          ok: true,
          channel: "media-helper",
          frames: options.requests.map(capturedFrame),
        };
      },
      async streamChat(_model, input, onDelta) {
        streamCalls.push(input);
        const body = input.messages.map((message) => message.content).join("\n");
        const tokens = [...body.matchAll(/!\[[^\]]*\]\(asset:v2a_[a-zA-Z0-9_-]+ "[^"]*"\)/g)].map((item) => item[0]);
        const text = [
          "# 生成稿",
          "",
          "这里接上真实截图。",
          "",
          tokens[0] || "",
          "",
          tokens[0] || "",
          "",
          '![幻觉](asset:v2a_ghost99 "8:00")',
          "",
          "![外链](https://evil.test/nope.png)",
          "",
        ].join("\n");
        onDelta(text.slice(0, 12));
        onDelta(text.slice(12));
        return text;
      },
    },
  };
}

const main = harness();
const stages = [];
const deltas = [];
const article = await runVideoToArticle({
  tabId: 7,
  url: "https://www.youtube.com/watch?v=v2aPipeLine01",
  mediaUrl: "https://cdn.example/video.mp4",
  title: "流水线样例",
  durationSec: 180,
  cues: demoCues,
  style: "deep",
  density: "balanced",
  sessionId: "sess-v2a",
  interpretRunning: true,
  model: { model: "writer" },
  multimodalModel: { model: "vision" },
  signal: new AbortController().signal,
  onStage: (event) => stages.push(event),
  onDelta: (piece) => deltas.push(piece),
  deps: { ...main.deps, completeChat: main.deps.completeChatImpl },
});
assert.equal(article.videoKey, "yt:v2aPipeLine01");
assert.equal(article.style, "deep");
assert.equal(article.density, "balanced");
assert.deepEqual(stages.map((event) => event.stage), ["transcript", "plan", "capture", "capture", "write", "done"]);
assert.equal(stages[0].label, "获取文稿");
assert.equal(stages[0].progress, 0.1);
assert.ok(stages[0].detail);
assert.equal(stages[1].label, "规划章节与截图点");
assert.equal(stages[1].progress, 0.25);
assert.equal(stages[2].label, "抽取关键帧");
assert.equal(stages[2].progress, 0.45);
assert.equal(stages[3].detail, "已处理 1/4 个截图点");
assert.equal(stages[3].channel, "media-helper");
assert.ok(stages[3].progress > 0.45 && stages[3].progress < 0.72);
assert.equal(stages[4].label, "生成图文文章");
assert.equal(stages[4].progress, 0.72);
assert.equal(stages[5].label, "已完成");
assert.equal(stages[5].progress, 1);
assert.equal(main.captureCalls.length, 1);
assert.equal(main.captureCalls[0].interpretRunning, true);
assert.equal(main.captureCalls[0].tabId, 7);
assert.ok(main.captureCalls[0].requests.length >= 1);
assert.ok(deltas.length >= 2);
assert.equal(deltas.join("").includes("asset:v2a_ghost99"), true);
assert.equal(article.markdown.includes("asset:v2a_ghost99"), false);
assert.equal(article.markdown.includes("https://evil.test"), false);
assert.doesNotMatch(article.markdown, /幻觉|外链/);
assert.deepEqual(parseAssetRefs(article.markdown).map(({ assetId }) => assetId), [article.assets[0].id]);
assert.equal(article.stats.assetCount, article.assets.length);
assert.equal(article.stats.reusedCacheCount, 0);
assert.equal(article.stats.captureChannel, "media-helper");
assert.ok(article.stats.durationMs >= 0);
assert.equal(main.enrichCalls.length, 4);
assert.equal(article.captureSummary.qualified, 4);
assert.equal(article.captureSummary.used, 1);
assert.equal(article.assets[0].caption, "终端里的成功日志");
assert.equal(article.assets[0].screened, true);
const stored = await getArticleAsset(article.assets[0].id);
assert.ok(stored?.blob);

console.log("cache reuse");
const againStages = [];
const again = await runVideoToArticle({
  tabId: 7,
  url: "https://www.youtube.com/watch?v=v2aPipeLine01",
  mediaUrl: "https://cdn.example/video.mp4",
  title: "流水线样例",
  durationSec: 180,
  cues: demoCues,
  style: "notes",
  density: "balanced",
  sessionId: "sess-v2a",
  interpretRunning: false,
  model: { model: "writer" },
  multimodalModel: { model: "vision" },
  onStage: (event) => againStages.push(event),
  deps: { ...main.deps, completeChat: main.deps.completeChatImpl },
});
assert.equal(again.style, "notes");
assert.equal(againStages.at(-1).stage, "done");
assert.ok(again.stats.reusedCacheCount > 0);
assert.equal(main.captureCalls.length, 1);
assert.equal(main.enrichCalls.length, 4);
assert.ok(again.assets.length >= 1);
assert.equal(again.stats.captureChannel, "cache");
const firstIds = new Set(article.assets.map((asset) => asset.id));
assert.equal(again.assets.every((asset) => asset.id && !firstIds.has(asset.id)), true);
const firstBefore = await getArticleAsset(article.assets[0].id);
const editedCopy = await nudgeArticleKeyframe({
  assetId: again.assets[0].id,
  deltaSec: 1,
  deps: {
    async captureSingleKeyframe() {
      return {
        ok: true,
        frame: {
          blob: Uint8Array.from([11, 11]),
          tSec: (Number(again.assets[0].tSec) || 0) + 1,
          width: 4,
          height: 4,
          mime: "image/jpeg",
        },
      };
    },
  },
});
assert.equal(editedCopy.ok, true);
const firstAfter = await getArticleAsset(article.assets[0].id);
assert.equal(firstAfter.tSec, firstBefore.tSec);
assert.deepEqual(firstAfter.blob, firstBefore.blob);

console.log("abort");
const aborted = new AbortController();
aborted.abort();
const abortHarness = harness();
await assert.rejects(
  () => runVideoToArticle({
    url: "https://www.youtube.com/watch?v=v2aAbortEarly",
    durationSec: 180,
    cues: demoCues,
    signal: aborted.signal,
    deps: abortHarness.deps,
  }),
  (error) => error.name === "AbortError",
);
assert.equal(abortHarness.captureCalls.length, 0);

const midAbort = new AbortController();
const midHarness = harness();
const midStages = [];
midHarness.deps.streamChat = async () => {
  midAbort.abort();
  throw new DOMException("Aborted", "AbortError");
};
await assert.rejects(
  () => runVideoToArticle({
    url: "https://www.youtube.com/watch?v=v2aAbortMid1",
    durationSec: 180,
    cues: demoCues,
    signal: midAbort.signal,
    onStage: (event) => midStages.push(event),
    deps: { ...midHarness.deps, completeChat: midHarness.deps.completeChatImpl },
  }),
  (error) => error.name === "AbortError",
);
assert.ok(midStages.some((event) => event.stage === "write"));
assert.equal(midStages.some((event) => event.stage === "done"), false);

console.log("acquire and write fallback");
let acquired = 0;
const acquiredRun = await runVideoToArticle({
  url: "https://www.youtube.com/watch?v=v2aAcquire01",
  title: "补文稿",
  durationSec: 180,
  sessionId: "sess-acquire",
  model: { model: "writer" },
  deps: {
    async acquireTranscript() {
      acquired += 1;
      return { cues: demoCues };
    },
    completeChat() {
      return "nope";
    },
    captureKeyframes: midHarness.deps.captureKeyframes,
    async streamChat() {
      throw new Error("writer down");
    },
  },
});
assert.equal(acquired, 1);
assert.match(acquiredRun.markdown, /^# /);
assert.doesNotMatch(acquiredRun.markdown, /asset:v2a_/);
assert.equal(acquiredRun.stats.assetCount, 0);
assert.ok(acquiredRun.warnings.some(({ code }) => code === "WRITER_FALLBACK"));
assert.ok(acquiredRun.warnings.some(({ code }) => code === "VLM_SKIPPED"));

console.log("nudge and replace");
const assetId = article.assets[0].id;
const before = await getArticleAsset(assetId);
const nudged = await nudgeArticleKeyframe({
  assetId,
  deltaSec: 2.25,
  url: article.url,
  mediaUrl: "https://cdn.example/video.mp4",
  tabId: 7,
  interpretRunning: true,
  deps: {
    async captureSingleKeyframe(options) {
      assert.equal(options.interpretRunning, true);
      assert.equal(options.tSec, Math.max(0, (Number(before.tSec) || 0) + 2.25));
      return {
        ok: true,
        channel: "media-helper",
        frame: {
          blob: Uint8Array.from([9, 9, 9]),
          width: 640,
          height: 360,
          mime: "image/jpeg",
          tSec: options.tSec,
        },
      };
    },
  },
});
assert.equal(nudged.ok, true);
assert.equal(nudged.tSec, (Number(before.tSec) || 0) + 2.25);
const shifted = await nudgeArticleKeyframe({
  assetId,
  deltaSec: 1,
  deps: {
    async captureSingleKeyframe() {
      return {
        ok: true,
        channel: "media-helper",
        frame: { blob: Uint8Array.from([7]), tSec: 14.9, width: 12, height: 8, mime: "image/jpeg" },
      };
    },
  },
});
assert.equal(shifted.ok, true);
assert.equal(shifted.tSec, 14.9);
assert.equal((await getArticleAsset(assetId)).tSec, 14.9);
assert.equal(nudged.asset.width, 640);
assert.equal(nudged.asset.mime, "image/jpeg");
assert.deepEqual(nudged.asset.blob, Uint8Array.from([9, 9, 9]));
const replaced = await replaceKeyframeWithCurrentPlayer({
  assetId,
  tabId: 9,
  deps: {
    async captureCurrentPlayerFrame(options) {
      assert.equal(options.tabId, 9);
      return {
        ok: true,
        tSec: 42.5,
        blob: Uint8Array.from([4, 2]),
        width: 800,
        height: 450,
        mime: "image/png",
      };
    },
  },
});
assert.equal(replaced.ok, true);
assert.equal(replaced.tSec, 42.5);
assert.equal(replaced.asset.source, "player");
const after = await getArticleAsset(assetId);
assert.equal(after.tSec, 42.5);
assert.equal(after.mime, "image/png");
assert.equal(after.width, 800);
const foreign = await nudgeArticleKeyframe({
  assetId,
  deltaSec: 1,
  videoKey: "yt:someone-else",
  deps: {
    async getArticleAsset() {
      return { id: assetId, tSec: 42.5, videoKey: "yt:v2aPipeLine01", blob: Uint8Array.from([1]) };
    },
    async captureSingleKeyframe() {
      throw new Error("foreign article must not be recaptured");
    },
  },
});
assert.equal(foreign.ok, false);
assert.equal(foreign.error, "wrong-article");

console.log("cancel keeps finished frames");
const cancelController = new AbortController();
const cancelHarness = harness();
cancelHarness.deps.captureKeyframes = async (options) => {
  cancelController.abort();
  const request = options.requests[0];
  return {
    ok: true,
    aborted: true,
    channel: "media-helper",
    frames: [{
      ...metrics(),
      index: 0,
      requestId: request.id,
      requestedSec: request.targetSec,
      tSec: request.targetSec,
      blob: Uint8Array.from([7, 7]),
      width: 320,
      height: 180,
      mime: "image/webp",
    }],
  };
};
await assert.rejects(() => runVideoToArticle({
  tabId: 7,
  url: "https://www.youtube.com/watch?v=v2aCancelKeep01",
  mediaUrl: "https://cdn.example/video.mp4",
  title: "取消保留",
  durationSec: 180,
  cues: demoCues,
  style: "deep",
  density: "balanced",
  sessionId: "sess-cancel",
  model: { model: "writer" },
  multimodalModel: { model: "vision" },
  signal: cancelController.signal,
  deps: { ...cancelHarness.deps, completeChat: cancelHarness.deps.completeChatImpl },
}), (error) => error?.name === "AbortError");
const keptCache = await loadVideoArticleCache("yt:v2aCancelKeep01");
assert.ok(keptCache.frames.length >= 1);
const keptAsset = await getArticleAsset(keptCache.frames[0].id);
assert.deepEqual([...keptAsset.blob], [7, 7]);
const retryHarness = harness();
await runVideoToArticle({
  tabId: 7,
  url: "https://www.youtube.com/watch?v=v2aCancelKeep01",
  mediaUrl: "https://cdn.example/video.mp4",
  title: "取消保留",
  durationSec: 180,
  cues: demoCues,
  style: "deep",
  density: "balanced",
  sessionId: "sess-cancel-retry",
  model: { model: "writer" },
  multimodalModel: { model: "vision" },
  signal: new AbortController().signal,
  deps: { ...retryHarness.deps, completeChat: retryHarness.deps.completeChatImpl },
});
const retryRequests = retryHarness.captureCalls.flatMap((call) => call.requests);
assert.ok(retryRequests.every((request) => Math.abs(Number(request.targetSec) - Number(keptCache.frames[0].tSec)) > 3));
assert.deepEqual([...(await getArticleAsset(keptCache.frames[0].id)).blob], [7, 7]);

console.log("blank frame skipped");
const blankRun = harness();
blankRun.deps.captureKeyframes = async (options) => {
  blankRun.captureCalls.push(options);
  return {
    ok: true,
    channel: "browser-b1",
    frames: options.requests.map((request, index) => ({
      index,
      requestId: request.id,
      tSec: request.targetSec,
      blank: true,
      isBlackOrBlank: true,
      blob: Uint8Array.from([0, 0, 0]),
      width: 8,
      height: 8,
      mime: "image/webp",
    })),
  };
};
const blankArticle = await runVideoToArticle({
  tabId: 7,
  url: "https://www.youtube.com/watch?v=v2aBlankSkip01",
  mediaUrl: "https://cdn.example/video.mp4",
  title: "空白帧",
  durationSec: 180,
  cues: demoCues,
  style: "notes",
  density: "compact",
  sessionId: "sess-blank",
  model: { model: "writer" },
  multimodalModel: { model: "vision" },
  deps: { ...blankRun.deps, completeChat: blankRun.deps.completeChatImpl },
});
assert.equal(blankArticle.assets.length, 0);
assert.equal(blankArticle.stats.assetCount, 0);
assert.ok(blankArticle.warnings.some(({ code }) => code === "NO_QUALIFYING_FRAMES"));

function testRun(key, { count = 8, deps = {}, ...options } = {}) {
  return runVideoToArticle({
    url: `https://youtu.be/${key}`,
    cues: demoCues,
    durationSec: 180,
    title: "系统的工作原理",
    density: "rich",
    model: { model: "writer" },
    deps: {
      completeChatImpl: async () => diagramPlan(Array.from({ length: count }, (_, index) => 10 + index * 10)),
      async captureKeyframes({ requests }) {
        return { ok: true, channel: "media-helper", frames: requests.map(capturedFrame) };
      },
      async streamChat(_model, { messages }) {
        return ["# 核心机制", "", ...parseAssetRefs(messages[1].content).map(({ raw }) => raw)].join("\n");
      },
      ...deps,
    },
    ...options,
  });
}

console.log("technical frame filter");
function pixelMetrics(pattern) {
  const size = 64;
  const rgba = new Uint8ClampedArray(size * size * 4);
  for (let pixel = 0; pixel < size * size; pixel++) {
    const luma = pattern(pixel % size, Math.floor(pixel / size));
    rgba.set([luma, luma, luma, 255], pixel * 4);
  }
  return analyzeFrameRgba(rgba, size, size);
}
const slide = pixelMetrics((x, y) =>
  (x % 16 > 4 && x % 16 < 10 && y % 16 > 3 && y % 16 < 13) || y % 16 === 8 ? 240 : 25);
const chart = pixelMetrics((x, y) =>
  y % 8 === 0 || (x > 36 && x % 10 < 6 && y > (x - 20) / 2) ? 10 : 225);
const technicalSamples = [
  pixelMetrics(() => 255),
  pixelMetrics((x) => 90 + x / 30),
  pixelMetrics((x, y) => x < 3 && y < 20 && y % 4 < 2 ? 210 : 125),
  slide,
  { ...slide, blockGrid: undefined, dHash64: slide.dHash64 ^ 3n, sharpness: slide.sharpness - 10 },
  chart,
  { ...chart, dHash64: undefined, sharpness: chart.sharpness - 10 },
];
const technical = await testRun("v2aTechnical", {
  count: technicalSamples.length,
  deps: {
    async captureKeyframes({ requests }) {
      return {
        ok: true,
        frames: requests.map((request, index) => ({
          ...capturedFrame(request, index), ...technicalSamples[index],
        })),
      };
    },
  },
});
assert.deepEqual(technical.captureSummary.rejected, { blank: 1, blurry: 1, lowStructure: 1, duplicate: 2 });
assert.deepEqual(technical.assets.map(({ tSec }) => tSec), [40, 60]);
assert.ok(technical.warnings.some(({ code }) => code === "VLM_SKIPPED"));

console.log("batched visual evidence and author placement");
const screenedBatches = [];
let inventory;
const semantic = await testRun("v2aSemantic", {
  deps: {
    async screenFrames({ frames }) {
      screenedBatches.push(frames.length);
      const classes = ["diagram", "chart", "talking_head", "b_roll", "transition", "other", "code", "formula"];
      return frames.map(({ id, tSec }) => {
        const index = (tSec - 10) / 10;
        return {
          id, keep: index !== 5, visualClass: classes[index],
          caption: index === 0 ? "可见画面 0，路径 C:\\" : `可见画面 ${index}`,
          takeaway: index === 0 ? "入口由调度器连接到两个执行节点" : `可验证要点 ${index}`,
        };
      }).reverse();
    },
    async streamChat(_model, { messages }) {
      inventory = messages[1].content;
      const [diagramRef, chartRef] = parseAssetRefs(inventory);
      return [
        "# 内容介绍",
        `\\${diagramRef.raw}`,
        "",
        `    ${chartRef.raw}`,
        "",
        "> ```md",
        `> ${diagramRef.raw}`,
        "> ```",
        "调度器负责分配任务。",
        diagramRef.raw,
        "终端示例：",
        "```md",
        chartRef.raw,
        "```",
        '<img src="https://example.test/unknown.jpg">',
        "![参考图][external]",
        "[external]: https://example.test/unknown.jpg",
        "结论",
      ].join("\n");
    },
  },
});
assert.deepEqual(screenedBatches, [6, 2]);
assert.match(inventory, /画面类别：diagram/);
assert.match(inventory, /入口由调度器连接到两个执行节点/);
assert.match(inventory, /画面类别：chart/);
assert.match(inventory, /可验证要点 1/);
assert.doesNotMatch(inventory, /可见画面 [2345]/);
assert.deepEqual(semantic.assets.map(({ visualClass }) => visualClass), ["diagram"]);
assert.equal(semantic.assets[0].takeaway, "入口由调度器连接到两个执行节点");
assert.equal((await getArticleAsset(semantic.assets[0].id)).screened, true);
assert.match(semantic.markdown, /调度器负责分配任务。\n!\[可见画面 0，路径 C:\\\\\]/);
assert.equal(parseAssetRefs(semantic.markdown).length, 1);
assert.doesNotMatch(semantic.markdown, /<img|!\[参考图\]/);
assert.ok(semantic.markdown.endsWith("结论"));
assert.equal(semantic.captureSummary.visionScreened, 8);
assert.equal(semantic.captureSummary.rejected.visual, 4);
assert.equal(semantic.captureSummary.qualified, 4);

const omitted = await testRun("v2aOmitted", {
  count: 1,
  deps: {
    async screenFrames({ frames }) {
      return [{ id: frames[0].id, keep: true, visualClass: "chart", caption: "图表", takeaway: "时间趋势" }];
    },
    async streamChat(_model, { messages }) {
      return `# 纯文\n\n标记 \`asset:${parseAssetRefs(messages[1].content)[0].assetId}\`。\n\n总结。`;
    },
  },
});
assert.equal(omitted.captureSummary.qualified, 1);
assert.deepEqual(omitted.assets, []);
assert.equal(parseAssetRefs(omitted.markdown).length, 0);
assert.ok(omitted.markdown.endsWith("总结。"));

console.log("single-request vision batches and circuit breaker");
const visionCalls = [];
const jpegSizes = [];
const previousBitmap = globalThis.createImageBitmap;
const previousCanvas = globalThis.OffscreenCanvas;
try {
  globalThis.createImageBitmap = async () => ({ width: 800, height: 1600, close() {} });
  globalThis.OffscreenCanvas = class {
    constructor(width, height) { this.width = width; this.height = height; }
    getContext() { return { drawImage() {} }; }
    async convertToBlob({ type }) {
      jpegSizes.push([this.width, this.height, type]);
      return new Blob([Uint8Array.of(255, 216, 255, 217)], { type });
    }
  };
  const visionFailed = await testRun("v2aCircuit", {
    count: 13,
    multimodalModel: { model: "vision" },
    deps: {
      async captureKeyframes({ requests }) {
        return {
          ok: true,
          channel: "media-helper",
          frames: requests.map((request, index) => ({
            ...capturedFrame(request, index),
            blockGrid: Array.from({ length: 64 }, (_, cell) => cell % 16 === index ? 220 : 30),
          })),
        };
      },
      async completeChat(model, options) {
        if (model.model !== "vision") return diagramPlan(Array.from({ length: 13 }, (_, index) => 10 + index * 10));
        visionCalls.push(options);
        if (visionCalls.length === 2) throw new Error("HTTP 400: image_url is unsupported");
        const parts = options.messages[0].content;
        return JSON.stringify(parts.filter(({ type }) => type === "text").slice(1).map(({ text }) => ({
          id: JSON.parse(text).id, keep: false, visualClass: "talking_head", caption: "", takeaway: "",
        })));
      },
    },
  });
  assert.equal(visionCalls.length, 2);
  for (const { messages, retry, lowLatency } of visionCalls) {
    assert.equal(retry, false);
    assert.equal(lowLatency, true);
    const images = messages[0].content.filter(({ type }) => type === "image_url");
    assert.equal(images.length, 6);
    assert.ok(images.every(({ image_url }) => image_url.url.startsWith("data:image/jpeg;base64,")));
  }
  assert.deepEqual(jpegSizes, Array.from({ length: 12 }, () => [256, 512, "image/jpeg"]));
  assert.equal(visionFailed.captureSummary.rejected.visual, 6);
  assert.equal(visionFailed.assets.length, 7);
  assert.equal(visionFailed.warnings.find(({ code }) => code === "VLM_FALLBACK").remaining, 7);
} finally {
  globalThis.createImageBitmap = previousBitmap;
  globalThis.OffscreenCanvas = previousCanvas;
}

console.log("capture warnings");
const tainted = await testRun("v2aTainted", {
  count: 1,
  deps: {
    captureDeps: {
      async captureFramesViaMediaHelper() {
        return { ok: false, fallbackReason: "helper-unavailable", frames: [] };
      },
      async captureFramesViaBrowser() {
        return { ok: false, channel: "browser-b0", errorCode: "CANVAS_TAINTED", error: "画布无法读取", frames: [] };
      },
    },
    captureKeyframes: undefined,
  },
});
assert.deepEqual(tainted.warnings.map(({ stage, code }) => [stage, code]), [
  ["capture", "HELPER_UNAVAILABLE"],
  ["capture", "CANVAS_TAINTED"],
  ["capture", "NO_QUALIFYING_FRAMES"],
]);
assert.equal(tainted.captureSummary.channel, "browser-b0");
assert.equal(tainted.captureSummary.rejected.unavailable, 1);

console.log("legacy cache invalidation and forced recapture");
const legacyKey = "v2aLegacyScreen";
const legacy = await saveArticleAsset({
  videoKey: `yt:${legacyKey}`, tSec: 10, blob: Uint8Array.from([55]), caption: "旧口播截图",
});
await saveVideoArticleCache(`yt:${legacyKey}`, { frames: [{ ...legacy, ...metrics() }] });
const fresh = await testRun(legacyKey, { count: 1 });
assert.equal(fresh.stats.reusedCacheCount, 0);
assert.notEqual(fresh.assets[0].caption, legacy.caption);
assert.equal((await loadVideoArticleCache(`yt:${legacyKey}`)).screeningVersion, 1);
const forced = await testRun(legacyKey, { count: 1, forceRecapture: true });
assert.equal(forced.stats.reusedCacheCount, 0);
assert.equal(forced.captureSummary.captured, 1);
const refreshed = await testRun(legacyKey, {
  count: 1,
  forceRecapture: true,
  deps: {
    async screenFrames({ frames }) {
      return [{ id: frames[0].id, keep: true, visualClass: "talking_head" }];
    },
  },
});
assert.equal(refreshed.captureSummary.rejected.visual, 1);
assert.deepEqual((await loadVideoArticleCache(`yt:${legacyKey}`)).frames, []);
assert.equal((await testRun(legacyKey, { count: 1 })).stats.reusedCacheCount, 0);

const reclassified = await testRun("v2aPipeLine01", {
  count: 1,
  deps: {
    async screenFrames({ frames }) {
      return [{ id: frames[0].id, keep: false, visualClass: "b_roll" }];
    },
  },
});
assert.equal(reclassified.stats.reusedCacheCount, 1);
assert.equal(reclassified.captureSummary.rejected.visual, 1);
assert.deepEqual(reclassified.assets, []);

console.log("nudge clamps source boundaries");
for (const [deltaSec, expected] of [[900, 180], [-900, 0]]) {
  const landed = await nudgeArticleKeyframe({
    assetId: fresh.assets[0].id,
    deltaSec,
    deps: {
      async captureSingleKeyframe({ tSec }) {
        assert.equal(tSec, expected);
        return { ok: true, frame: { blob: Uint8Array.of(55), tSec } };
      },
    },
  });
  assert.equal(landed.tSec, expected);
}
const atZero = await nudgeArticleKeyframe({
  assetId: fresh.assets[0].id, deltaSec: 5, durationSec: 0,
  deps: {
    async captureSingleKeyframe({ tSec }) {
      assert.equal(tSec, 0);
      return { ok: true, frame: { blob: Uint8Array.of(25), tSec: 0.25 } };
    },
  },
});
assert.equal(atZero.tSec, 0);

console.log("exact nudge stays on the requested second");
const exactAsset = await saveArticleAsset({
  videoKey: "yt:nudgeExact9",
  tSec: 10,
  blob: Uint8Array.of(1),
  durationSec: 30,
});
const exactSeen = [];
const exactNudge = await nudgeArticleKeyframe({
  assetId: exactAsset.id,
  deltaSec: -1,
  durationSec: 30,
  url: "https://www.youtube.com/watch?v=nudgeExact9",
  deps: {
    captureDeps: {
      async captureFramesViaMediaHelper() {
        return { ok: false, fallbackReason: "helper-unavailable", frames: [] };
      },
      async captureFramesViaBrowser(options) {
        exactSeen.push(options);
        return {
          ok: true,
          channel: "browser-b1",
          frames: [{ index: 0, ok: true, tSec: options.exact ? options.timestamps[0] : 12, blob: Uint8Array.of(9) }],
        };
      },
    },
  },
});
assert.equal(exactSeen.length, 1);
assert.equal(exactSeen[0].exact, true);
assert.deepEqual(exactSeen[0].timestamps, [9]);
assert.equal(exactSeen[0].windows?.[0]?.exact, true);
assert.equal(exactSeen[0].timestamps.some((value) => value >= 11), false);
assert.equal(exactNudge.ok, true);
assert.equal(exactNudge.tSec, 9);

console.log("ok");
