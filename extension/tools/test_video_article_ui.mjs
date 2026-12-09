import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { access } from "node:fs/promises";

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
assert.match(html, /data-v2a-style="deep"[\s\S]*深度图文长文/);
assert.match(html, /data-v2a-style="tutorial"[\s\S]*实操步骤教程/);
assert.match(html, /data-v2a-style="notes"[\s\S]*精炼图文笔记/);
assert.match(html, /data-v2a-density="compact"[\s\S]*精简/);
assert.match(html, /data-v2a-density="balanced"[\s\S]*适中/);
assert.match(html, /data-v2a-density="rich"[\s\S]*详尽/);
assert.match(html, /data-stage="transcript"[\s\S]*字幕/);
assert.match(html, /data-stage="plan"[\s\S]*规划/);
assert.match(html, /data-stage="capture"[\s\S]*抓帧/);
assert.match(html, /data-stage="write"[\s\S]*成文/);
assert.match(html, /id="video-article-popover"[^>]*hidden/);
assert.match(html, /id="btn-video-article-run-preset"/);
assert.match(html, /id="video-article-progress"[^>]*hidden/);
assert.match(css, /\.video-article-popover\s+\.ctx-action\.is-active/);
assert.match(css, /\.video-article-popover\s+\.ctx-action\[aria-pressed="true"\]/);
assert.match(css, /\.video-article-progress\.is-error/);
assert.match(media, /articleErrored/);
assert.match(app, /btn-video-article-run-preset/);
assert.match(app, /startVideoToArticle\(\)\.catch\(/);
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

assert.match(stateSrc, /videoArticle:\s*null/);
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
assert.match(actions, /startTranscribe\(\{ ownerAbort: abort, isolated: true \}\)/);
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
assert.match(media, /停止生成/);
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

console.log("video article ui ok");
