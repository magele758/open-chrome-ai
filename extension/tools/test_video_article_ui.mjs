import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { access } from "node:fs/promises";
import vm from "node:vm";
import { JSDOM } from "jsdom";
import { usableTranscript } from "../lib/captions.js";
import { videoIdentity } from "../lib/library.js";
import { estimateTokens } from "../lib/openai.js";
import { ARTICLE_DENSITIES, ARTICLE_STYLES } from "../lib/video-article-planner.js";

const root = new URL("../../", import.meta.url);
const read = (rel) => readFileSync(new URL(rel, root), "utf8");

const html = read("extension/sidepanel/index.html");
const css = read("extension/sidepanel/video-article.css");
const featureMap = read("docs/feature-map.md");
const actions = read("extension/sidepanel/video-actions.js");
const media = read("extension/sidepanel/media-chrome.js");
const app = read("extension/sidepanel/app.js");
const session = read("extension/sidepanel/session.js");
const stateSrc = read("extension/sidepanel/state.js");

function countId(source, id) {
  return source.split(`id="${id}"`).length - 1;
}

for (const id of [
  "btn-video-article",
  "btn-video-article-preset",
  "video-article-popover",
  "video-article-force-recapture",
  "video-article-progress",
  "video-article-progress-detail",
  "btn-video-article-cancel",
  "btn-summarize-video",
  "btn-interpret",
  "btn-compact-player",
]) {
  assert.equal(countId(html, id), 1, `${id} must appear once`);
}

assert.match(html, /<link rel="stylesheet" href="video-article\.css"\s*\/>/);
assert.match(html, /class="media-split-btn"/);
assert.match(html, /id="btn-video-article"[\s\S]*一键转图文/);
assert.match(html, /id="btn-video-article-preset"[\s\S]*aria-controls="video-article-popover"/);
assert.match(html, /data-v2a-style="deep"[\s\S]*内容介绍文档/);
assert.match(html, /data-v2a-style="tutorial"[\s\S]*实操步骤教程/);
assert.match(html, /data-v2a-style="notes"[\s\S]*精炼图文笔记/);
assert.match(html, /data-v2a-density="compact"[\s\S]*仅关键配图/);
assert.match(html, /data-v2a-density="balanced"[\s\S]*按需配图（复杂概念与图表）/);
assert.match(html, /data-v2a-density="rich"[\s\S]*更多有用配图/);
assert.match(html, /data-stage="transcript"[\s\S]*字幕/);
assert.match(html, /data-stage="plan"[\s\S]*规划/);
assert.match(html, /data-stage="capture"[\s\S]*提取关键画面/);
assert.match(html, /data-stage="screen"[\s\S]*筛选图示/);
assert.match(html, /data-stage="write"[\s\S]*撰写文档/);
assert.match(html, /id="video-article-popover"[^>]*hidden/);
assert.match(html, /id="btn-video-article-run-preset"/);
assert.match(html, /id="video-article-progress"[^>]*hidden/);
assert.match(css, /\.video-article-popover\s+\.ctx-action\.is-active/);
assert.match(css, /\.video-article-popover\s+\.ctx-action\[aria-pressed="true"\]/);
assert.match(css, /\.video-article-progress\.is-error/);
assert.match(media, /articleErrored/);
assert.match(app, /btn-video-article-run-preset/);
assert.match(app, /startVideoToArticle\(\{\s*forceRecapture\s*\}\)\.catch\(/);
assert.ok(html.indexOf('id="btn-summarize-video"') < html.indexOf('id="btn-video-article"'));
assert.ok(html.indexOf("media-video-actions") < html.indexOf('id="video-article-popover"'));
assert.ok(html.indexOf('id="video-article-popover"') < html.indexOf('id="video-article-progress"'));

assert.match(featureMap, /一键视频转图文文章（含关键帧截图）/);
assert.match(featureMap, /#btn-video-article/);
assert.match(featureMap, /video-article-pipeline\.js/);
assert.match(featureMap, /media_helper\.py/);
assert.match(featureMap, /native-host\.js/);
assert.match(featureMap, /test_video_article_ui\.mjs/);
for (const [, target] of featureMap.matchAll(/\[[^\]\n]+\]\(([^)\s]+)\)/g)) {
  if (target.startsWith("https://")) continue;
  if (!/video-article|media_helper|native-host/.test(target)) continue;
  await access(new URL(target, new URL("docs/feature-map.md", root)));
}

assert.match(stateSrc, /\["videoArticle",\s*"videoArticle"\]/);
assert.match(stateSrc, /videoArticlePreset:\s*\{\s*style:\s*"deep",\s*density:\s*"balanced"\s*\}/);

assert.match(actions, /export const VIDEO_ARTICLE_PRESET_KEY|VIDEO_ARTICLE_PRESET_KEY = "pagelens\.videoArticlePreset"/);
assert.match(actions, /pagelens\.videoArticlePreset/);
assert.match(actions, /function readVideoArticlePreset\(/);
assert.match(actions, /function writeVideoArticlePreset\(/);
assert.match(actions, /function stopVideoToArticle\(/);
assert.match(actions, /async function startVideoToArticle\(/);
assert.match(actions, /requireModel\("text"\)/);
assert.match(actions, /resolveModel\(state\.settings,\s*"multimodal"\)/);
assert.match(actions, /isModelReady\(multimodalCandidate\)/);
assert.match(actions, /startTranscribe\(\{\s*ownerAbort: abort,\s*isolated: true\b/);
assert.match(actions, /ownsTranscript = true/);
const tabContext = read("extension/sidepanel/tab-context.js");
assert.match(tabContext, /recording && changed && !state\.videoArticle\?\.ownsTranscript/);
assert.match(actions, /captionsCues/);
assert.match(actions, /interpretController\.isRunning\(tabId\)/);
const articleFn = actions.slice(actions.indexOf("async function startVideoToArticle"), actions.indexOf("async function captureTab"));
assert.doesNotMatch(articleFn, /interpretController\.stop\(/);
const reserveAt = articleFn.indexOf("session.busy = true");
const transcribeAt = articleFn.indexOf("startTranscribe(");
assert.ok(reserveAt >= 0 && transcribeAt > reserveAt, "article reserves the session before transcription");
assert.match(articleFn, /if \(session\.abort === abort\)/);
assert.match(actions, /runVideoToArticle\(/);
assert.match(actions, /已取消视频转图文，文稿与已截画面缓存已保留。/);
assert.match(actions, /articleMeta/);
assert.match(actions, /renderMessages\(\)/);
assert.match(actions, /paintBot\(botMsg/);
for (const name of [
  "VIDEO_ARTICLE_PRESET_KEY",
  "readVideoArticlePreset",
  "writeVideoArticlePreset",
  "stopVideoToArticle",
  "startVideoToArticle",
]) {
  assert.match(actions, new RegExp(`\\b${name}\\b`));
  assert.ok(actions.includes(name), name);
}

assert.match(media, /state\.videoArticle\?\.status === "running"/);
assert.match(media, /btn-video-article-cancel/);
assert.match(media, /video-article-progress/);
assert.match(media, /is-active/);
assert.match(media, /aria-pressed/);
assert.match(media, /data-v2a-style|\[data-v2a-style\]/);

assert.match(app, /readVideoArticlePreset/);
assert.match(app, /writeVideoArticlePreset/);
assert.match(app, /startVideoToArticle/);
assert.match(app, /stopVideoToArticle/);
assert.match(app, /revokeAllArticleObjectUrls/);
assert.match(app, /pagelens:persist-session/);
assert.match(app, /pagehide/);
assert.match(app, /btn-video-article/);
assert.match(app, /data-v2a-style/);
assert.match(app, /data-v2a-density/);
assert.match(app, /Escape/);

assert.match(session, /revokeAllArticleObjectUrls/);
assert.ok(session.indexOf("function applySession") < session.indexOf("revokeAllArticleObjectUrls", session.indexOf("function applySession")));
assert.match(session.slice(session.indexOf("async function startNewSession"), session.indexOf("async function closeSlot")), /revokeAllArticleObjectUrls\(\)/);

for (const rel of [
  "extension/sidepanel/video-actions.js",
  "extension/sidepanel/media-chrome.js",
  "extension/sidepanel/app.js",
]) {
  const checked = spawnSync(process.execPath, ["--check", new URL(rel, root).pathname], { encoding: "utf8" });
  assert.equal(checked.status, 0, `${rel} syntax\n${checked.stderr}`);
}

class MemoryStorage {
  constructor(initial) {
    this.map = new Map(initial || []);
  }
  getItem(key) {
    return this.map.has(String(key)) ? this.map.get(String(key)) : null;
  }
  setItem(key, value) {
    this.map.set(String(key), String(value));
  }
  removeItem(key) {
    this.map.delete(String(key));
  }
}

const memory = new MemoryStorage();
Object.defineProperty(globalThis, "localStorage", {
  value: memory,
  configurable: true,
  writable: true,
});

const presetModule = await import("../sidepanel/video-actions.js");
const {
  VIDEO_ARTICLE_PRESET_KEY,
  readVideoArticlePreset,
  writeVideoArticlePreset,
  stopVideoToArticle,
  startVideoToArticle,
  readArticleSource,
} = presetModule;

assert.equal(VIDEO_ARTICLE_PRESET_KEY, "pagelens.videoArticlePreset");
assert.equal(typeof readVideoArticlePreset, "function");
assert.equal(typeof writeVideoArticlePreset, "function");
assert.equal(typeof stopVideoToArticle, "function");
assert.equal(typeof startVideoToArticle, "function");

const fresh = readVideoArticlePreset();
assert.deepEqual(fresh, { style: "deep", density: "balanced" });

const saved = writeVideoArticlePreset({ style: "notes", density: "rich" });
assert.deepEqual(saved, { style: "notes", density: "rich" });
assert.equal(memory.getItem(VIDEO_ARTICLE_PRESET_KEY), JSON.stringify({ style: "notes", density: "rich" }));
assert.deepEqual(readVideoArticlePreset(), { style: "notes", density: "rich" });

const kept = writeVideoArticlePreset({ style: "nope", density: "compact" });
assert.deepEqual(kept, { style: "notes", density: "compact" });
assert.deepEqual(JSON.parse(memory.getItem(VIDEO_ARTICLE_PRESET_KEY)), { style: "notes", density: "compact" });

memory.setItem(VIDEO_ARTICLE_PRESET_KEY, "{");
assert.deepEqual(readVideoArticlePreset(), { style: "deep", density: "balanced" });

memory.setItem(VIDEO_ARTICLE_PRESET_KEY, JSON.stringify({ style: "tutorial", density: "huge", extra: true }));
assert.deepEqual(readVideoArticlePreset(), { style: "tutorial", density: "balanced" });

const throwing = {
  getItem() { return JSON.stringify({ style: "deep", density: "balanced" }); },
  setItem() { throw new Error("quota"); },
};
globalThis.localStorage = throwing;
assert.doesNotThrow(() => writeVideoArticlePreset({ style: "tutorial", density: "rich" }));
assert.deepEqual(writeVideoArticlePreset({ style: "tutorial" }), { style: "tutorial", density: "rich" });

const { state } = await import("../sidepanel/state.js");
const videoA = "https://www.youtube.com/watch?v=videoAaaaaa";
const videoB = "https://www.youtube.com/watch?v=videoBbbbbb";
state.mediaTab = { id: 1, url: videoA, title: "A" };
state.mediaPack = {
  url: videoA,
  title: "A",
  captionsText: "transcript-A",
  captionsComplete: true,
  captionsCues: [{ text: "A" }],
};
state.tab = { id: 2, url: videoB, title: "B" };
state.pack = {
  url: videoB,
  title: "B",
  captionsText: "transcript-B",
  captionsComplete: true,
  captionsCues: [{ text: "B" }],
};
const active = readArticleSource();
assert.equal(active.tabId, 2);
assert.equal(active.url, videoB);
assert.equal(active.sourcePack.captionsText, "transcript-B");

state.pack = {
  url: videoA,
  title: "A",
  captionsText: "transcript-A",
  captionsComplete: true,
  captionsCues: [{ text: "A" }],
};
const mismatched = readArticleSource();
assert.equal(mismatched.tabId, 2);
assert.equal(mismatched.url, videoB);
assert.equal(mismatched.sourcePack.captionsText, undefined);

state.tab = { id: 3, url: "https://example.com/docs", title: "Docs" };
state.pack = { url: "https://example.com/docs", title: "Docs" };
const retained = readArticleSource();
assert.equal(retained.tabId, 1);
assert.equal(retained.url, videoA);
assert.equal(retained.sourcePack.captionsText, "transcript-A");

// Run the actual UI listeners and article entry point with a controllable pipeline.
// The rest of app.js boots Chrome services that aren't present in this DOM fixture.
function sourceBlock(source, start, end) {
  const from = source.indexOf(start);
  const to = source.indexOf(end, from);
  assert.ok(from >= 0 && to > from, `expected source block ${start}`);
  return source.slice(from, to);
}

const { window } = new JSDOM(html, { url: "https://extension.invalid/sidepanel/index.html" });
const { document } = window;
globalThis.document = document;
const $ = (id) => document.getElementById(id);
const { renderMediaChrome, renderVideoArticleChrome, isTranscribing } = await import("../sidepanel/media-chrome.js");
const { setSendButton } = await import("../sidepanel/model-line.js");
const { initUtilityDock } = await import("../sidepanel/utility-dock.js");
const { isVideoPack, mediaActionTab } = await import("../sidepanel/tab-context.js");
const { ensureSessionId } = await import("../sidepanel/session.js");
const sessionStore = await import("../sidepanel/session-store.js");
const owner = sessionStore.resetSessionStoreForTest();
owner.id = "article-owner";
const other = sessionStore.createSessionSlot({ id: "other-session" }, { activate: false });
const dock = initUtilityDock({ doc: document });

const launches = [];
const attempts = [];
const unexpected = [];
const visionModel = { model: "test-vision" };
const noop = () => {};
const harness = vm.createContext({
  $, state, console, window, document, AbortController, crypto, localStorage: memory,
  isVideoPack, mediaActionTab, usableTranscript,
  estimateTokens, videoIdentity, isTranscribing, setSendButton,
  getActiveSession: sessionStore.getActiveSession,
  isSessionActive: sessionStore.isSessionActive,
  listOpenSessions: sessionStore.listOpenSessions,
  notifySessionStore: sessionStore.notifySessionStore,
  markSessionUnread: sessionStore.markSessionUnread,
  setSessionLivePhase: sessionStore.setSessionLivePhase,
  ensureSessionId,
  interpretController: { isRunning: () => false },
  messageScroll: null,
  renderContext: renderMediaChrome,
  renderVideoArticleChrome,
  renderMessages: noop,
  paintBot: noop,
  maybeUploadTraceToLangfuse: noop,
  persistSessionRecord: noop,
  pushError: (message) => unexpected.push(message),
  requireModel: () => ({ model: "test-model" }),
  resolveModel: () => visionModel,
  isModelReady: (model) => model === visionModel,
  completeChat: async (model) => {
    assert.equal(model, visionModel);
    return "[]";
  },
  revokeAllArticleObjectUrls: noop,
  flushDebugLog: noop,
  focusSidebar: null,
  pagePicker: null,
  utilityDock: dock,
  pacerBar: null,
  persistAllSessions: noop,
  abortAllSessionsSideChats: noop,
  abortRecording: noop,
  runVideoToArticle(options) {
    return new Promise((resolve, reject) => {
      launches.push({ options, resolve, reject });
      options.signal.addEventListener("abort", () => reject(options.signal.reason), { once: true });
    });
  },
});
const launch = vm.runInContext(`${sourceBlock(actions, "const VIDEO_ARTICLE_STYLES", "async function captureTab")}
startVideoToArticle;`, harness);
harness.trackAttempt = (task) => { attempts.push(task); return task; };
vm.runInContext(`const startArticle = startVideoToArticle;
startVideoToArticle = (options) => trackAttempt(startArticle(options));
${sourceBlock(app, "const closeVideoArticlePopover =", 'window.addEventListener("pagelens:persist-session"')}
${sourceBlock(app, 'window.addEventListener("pagehide"', "  initSideChat();")}`, harness);

state.videoArticlePreset = fresh;
renderMediaChrome();
const popover = $("video-article-popover");
const chosenStyle = popover.querySelector('[data-v2a-style][aria-pressed="true"]');
const chosenDensity = popover.querySelector('[data-v2a-density][aria-pressed="true"]');
assert.equal(chosenStyle.dataset.v2aStyle, "deep");
assert.match(chosenStyle.textContent, /内容介绍文档/);
assert.equal(chosenDensity.dataset.v2aDensity, "balanced");
assert.match(chosenDensity.textContent, /按需配图（复杂概念与图表）/);
assert.equal(popover.querySelector('[data-v2a-description="style"]').textContent, ARTICLE_STYLES.deep.desc);
assert.equal(popover.querySelector('[data-v2a-description="density"]').textContent, ARTICLE_DENSITIES.balanced.desc);
const recapture = popover.querySelector("#video-article-force-recapture");
assert.equal(recapture.type, "checkbox");
assert.equal(recapture.checked, false);
assert.match(recapture.labels[0].textContent, /强制重新截屏（跳过缓存）/);

state.tab = null;
state.mediaTab = null;
state.pack = null;
state.mediaPack = null;
await launch();
assert.equal(owner.busy, false, "a missing video target leaves the session idle");
assert.equal(owner.messages.length, 0);
assert.equal(launches.length, 0);
unexpected.length = 0;

state.tab = { id: 2, url: videoB, title: "B" };
state.pack = {
  url: videoB, title: "B", video: { duration: 73, mediaUrl: "https://example.invalid/video.mp4" },
  captionsStatus: "ready", captionsSource: "subtitles", captionsComplete: true,
  captionsText: "完整字幕", captionsCues: [{ startSec: 0, endSec: 3, text: "完整字幕" }],
};
renderMediaChrome();
const quick = $("btn-video-article");
const caret = $("btn-video-article-preset");
const runPreset = $("btn-video-article-run-preset");
const send = $("btn-send");
const detail = $("video-article-progress-detail");
const progress = $("video-article-progress");
const queue = $("dub-queue");
const click = (element) => element.dispatchEvent(new window.MouseEvent("click", { bubbles: true }));
const escape = (element) => element.dispatchEvent(new window.KeyboardEvent("keydown", {
  key: "Escape", bubbles: true, cancelable: true,
}));
const flushHandlers = () => new Promise((resolve) => setImmediate(resolve));

$("btn-dock-dub-queue").click();
caret.click();
assert.equal(popover.hidden, false);
assert.equal(escape(runPreset), false, "the popover consumes Escape");
assert.equal(popover.hidden, true);
assert.equal(caret.getAttribute("aria-expanded"), "false");
assert.equal(queue.open, true, "the enclosing dock remains open on the first Escape");
escape(caret);
assert.equal(queue.open, false, "a second Escape can close the dock");

$("btn-dock-dub-queue").click();
quick.click();
click(quick);
click(runPreset);
await flushHandlers();
assert.equal(launches.length, 1, "rapid clicks across both entry points start one job");
const first = launches[0];
assert.equal(first.options.signal.aborted, false, "rapid clicks do not cancel that job");
assert.equal(first.options.forceRecapture, false);
assert.equal(first.options.durationSec, 73);
assert.equal(quick.disabled, true);
assert.equal(runPreset.disabled, true);
assert.equal(send.getAttribute("aria-label"), "停止");
$("msgs").dispatchEvent(new window.PointerEvent("pointerdown", { bubbles: true }));
assert.equal(queue.open, false, "interacting with the chat collapses the dock");
assert.equal(progress.hidden, false);
assert.equal(progress.closest("[hidden], .hidden, details:not([open])"), null);
assert.equal($("btn-video-article-cancel").hidden, false);

function assertStage(event) {
  assert.equal(detail.textContent, event.detail);
  assert.equal(progress.querySelector("[data-stage].is-active").textContent.trim(), event.label);
  assert.deepEqual({ ...owner.messages.at(-1).articleMeta.liveStage }, event);
}
const planStage = { stage: "plan", label: "规划结构", detail: "内容介绍文档", progress: 0.25 };
first.options.onStage({ ...planStage, label: "规划章节与截图点" });
assertStage(planStage);
const captureStage = { stage: "capture", label: "提取关键画面", detail: "2 个截图点", progress: 0.45 };
first.options.onStage({ ...captureStage, label: "抽取关键帧" });
assertStage(captureStage);
assert.equal(await first.options.deps.completeChat(first.options.multimodalModel, {}), "[]");
assertStage({ stage: "screen", label: "筛选图示", detail: "核验画面中的概念与图表", progress: 0.66 });
const writeStage = { stage: "write", label: "撰写文档", detail: "生成正文", progress: 0.72 };
first.options.onStage({ ...writeStage, label: "生成图文文章" });
assertStage(writeStage);

sessionStore.activateSessionSlot(other.slotId);
renderMediaChrome();
assert.equal(progress.hidden, true, "the foreground controls show only their own session's job");
assert.equal(quick.disabled, false);
first.options.onStage({ stage: "write", label: "撰写文档", detail: "生成正文", progress: 0.8 });
assert.equal(owner.messages.at(-1).articleMeta.liveStage.detail, "生成正文");
assert.equal(other.messages.length, 0);
assert.equal(progress.hidden, true);
sessionStore.activateSessionSlot(owner.slotId);
renderMediaChrome();
assert.equal(detail.textContent, "生成正文");

const warnings = [{ stage: "capture", code: "NO_QUALIFYING_FRAMES", message: "没有合适的配图" }];
const captureSummary = { planned: 2, used: 0 };
const stats = { durationMs: 21, assetCount: 0 };
first.resolve({ markdown: "文章正文", plan: { durationSec: 73 }, warnings, captureSummary, stats });
await Promise.all(attempts);
const finished = owner.messages.at(-1);
assert.equal(finished.text, "文章正文");
assert.equal(finished.articleMeta.durationSec, 73);
assert.equal(finished.articleMeta.mediaUrl, "https://example.invalid/video.mp4");
assert.deepEqual(finished.articleMeta.warnings, warnings);
assert.deepEqual(finished.articleMeta.captureSummary, captureSummary);
assert.deepEqual(finished.articleMeta.stats, stats);
assert.equal(finished.articleMeta.liveStage, undefined);
assert.equal(send.querySelector("svg use").getAttribute("href"), "#i-up", "completion restores the send SVG");

$("btn-dock-dub-queue").click();
caret.click();
recapture.click();
runPreset.click();
click(runPreset);
await flushHandlers();
assert.equal(launches.length, 2);
assert.equal(launches[1].options.forceRecapture, true, "the preset run reads the checkbox");
assert.equal(launches[1].options.signal.aborted, false);
launches[1].reject(new Error("写作服务测试故障"));
await Promise.all(attempts);
assert.equal(owner.messages.at(-1).articleMeta.liveStage, undefined);
queue.open = false;
assert.equal(progress.hidden, false, "errors remain visible with the dock closed");
assert.equal(progress.closest("[hidden], .hidden, details:not([open])"), null);
assert.match(detail.textContent, /写作服务测试故障/);
assert.equal($("btn-video-article-cancel").hidden, true);

quick.click();
sessionStore.activateSessionSlot(other.slotId);
renderMediaChrome();
quick.click();
await flushHandlers();
assert.equal(launches.length, 4);
const [background, foreground] = launches.slice(2).map(({ options }) => options);
assert.notEqual(background.sessionId, foreground.sessionId);
window.dispatchEvent(new window.Event("pagehide"));
assert.equal(background.signal.aborted, true);
assert.equal(foreground.signal.aborted, true);
await Promise.all(attempts);
assert.equal(owner.busy, false);
assert.equal(other.busy, false);
assert.equal(send.querySelector("svg use").getAttribute("href"), "#i-up");
assert.deepEqual(unexpected, []);
window.close();
delete globalThis.document;

console.log("video article ui ok");
