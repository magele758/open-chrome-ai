// Interpretation UI feedback regression: loads the production sidepanel (index.html + app.js)
// in JSDOM against an in-memory chrome host. No network access.
import assert from "node:assert/strict";
import { setTimeout as delay } from "node:timers/promises";
import { dubArchiveVersion } from "../lib/interpret-policy.js";
import { encodeMonoWav } from "../lib/tts.js";
import { installMemoryIndexedDB } from "./idb_mem.mjs";
import { VIDEO_A, VIDEO_B, ARTICLE, VIDEO_REMOTE, mount, waitForTab, until, visible, taskFor } from "./panel_feedback_harness.mjs";

const tests = [];
const test = (name, run) => tests.push({ name, run });

async function seedAudioArchive(win, {
  videoId = "yt:AAAAAAAAAAA",
  url = VIDEO_A.url,
  processingVersion,
  hasFallbackVoice = false,
  lines,
}) {
  const audioBlob = encodeMonoWav(new Float32Array(8000), 8000);
  const saved = await win.__pl.idbSet(win.__pl.ARCHIVE_PREFIX + videoId, {
    videoId,
    complete: true,
    timelineMode: "direct",
    url,
    title: "Fixture",
    duration: 1,
    audioBlob,
    hasAudio: true,
    hasCompactAudio: false,
    processingVersion,
    hasFallbackVoice,
    lines,
    cues: [],
    expireAt: Date.now() + 7 * 24 * 3600 * 1000,
  });
  assert.equal(saved, true, "audio archive stored");
}

test("async error followed by idle stays visible until the next start", async () => {
  const ctx = await mount();
  try {
    const { host, $, click, document } = ctx;
    await waitForTab(ctx, 17);
    click("btn-dock-dub-queue");
    click("btn-interpret");
    await until(() => host.ops("start").length === 1, "start sent");
    assert.equal(host.ops("start")[0].tabId, 17);
    const running = taskFor(VIDEO_A);
    await host.emit({ type: "started", tabId: 17 }, running, [running]);
    await host.emit({ type: "line", tabId: 17, line: { zh: "x" } }, running, [running]);
    assert.equal($("media-status-label").textContent, "同传中");
    // Host publishes the failure, then the idle notification with the task already gone.
    await host.emit({ type: "error", error: "fixture ASR offline", tabId: 17 }, { tabId: 17, fsmState: "idle", status: "error", error: "fixture ASR offline" }, []);
    await host.emit({ type: "idle", tabId: 17 }, undefined, []);

    const note = $("media-note");
    assert.match(note.textContent, /同传失败：fixture ASR offline/);
    assert.ok(note.classList.contains("is-error"));
    assert.equal(note.getAttribute("role"), "alert");
    assert.equal($("media-status-label").textContent, "同传失败");
    assert.equal($("media-zone").dataset.mediaState, "error");
    assert.equal($("media-zone").dataset.mediaStatusText, "同传失败");
    const pill = $("btn-dock-dub-queue");
    await until(() => pill.classList.contains("has-error"), "capsule error state");
    assert.equal(pill.querySelector(".dock-badge").textContent, "失败");
    assert.equal($("dock-media-meta").textContent, "同传失败");
    assert.match($("media-progress").textContent, /fixture ASR offline/);
    assert.ok(visible(note), "error note is visible in the open dock");
    assert.equal(ctx.state.interpretPending[17], undefined);

    // An unrelated re-render must not wipe it.
    await host.emit({ type: "sync" }, undefined, []);
    assert.match(note.textContent, /同传失败/);

    click("btn-interpret");
    await until(() => host.ops("start").length === 2, "retry start sent");
    await host.emit({ type: "started", tabId: 17 }, running, [running]);
    assert.equal(note.textContent, "");
    assert.ok(!note.classList.contains("is-error"));
    assert.equal(note.getAttribute("role"), "status");
    assert.equal(ctx.state.interpretErrors[17], undefined);
    assert.equal($("media-status-label").textContent, "同传中");
    assert.equal($("media-zone").dataset.mediaState, "interpreting");
    await until(() => !pill.classList.contains("has-error"), "capsule error cleared");
    assert.notEqual(pill.querySelector(".dock-badge").textContent, "失败");
    assert.ok(document.contains(note));
  } finally { ctx.close(); }
});

test("error of a background tab is recorded without leaking onto the shown video", async () => {
  const ctx = await mount();
  try {
    const { host, $ } = ctx;
    await waitForTab(ctx, 17);
    const running = taskFor(VIDEO_A);
    await host.emit({ type: "started", tabId: 17 }, running, [running]);
    await host.emit({ type: "error", error: "other video failed", tabId: 19 }, { tabId: 19, fsmState: "idle", status: "error", error: "other video failed" }, [running]);
    assert.equal(ctx.state.interpretErrors[19].message, "other video failed");
    assert.equal($("media-note").textContent.includes("other video failed"), false);
    assert.notEqual($("media-zone").dataset.mediaState, "error");
  } finally { ctx.close(); }
});

test("live translation is visible outside the collapsed tools section", async () => {
  const ctx = await mount();
  try {
    const { host, $, click } = ctx;
    await waitForTab(ctx, 17);
    assert.equal(ctx.state.toolsExpanded, false);
    const live = $("si-live");
    assert.equal(live.parentElement.id, "media-body");
    assert.ok(!$("media-tools").contains(live));
    click("btn-dock-dub-queue");
    const task = taskFor(VIDEO_A, { zh: "实时中文测试", src: "live source text" });
    await host.emit({ type: "started", tabId: 17 }, task, [task]);
    await host.emit({ type: "line", tabId: 17, line: { zh: task.zh } }, task, [task]);
    assert.ok(visible(live), "#si-live visible");
    assert.equal($("si-zh").textContent, "实时中文测试");
    assert.equal($("si-src").textContent, "live source text");
    assert.ok($("media-tools").classList.contains("hidden"), "tools stay collapsed");
    assert.ok(visible($("btn-media-tools")));
    // The tools preference still works.
    click("btn-media-tools");
    assert.ok(!$("media-tools").classList.contains("hidden"));
    assert.ok(visible(live));
  } finally { ctx.close(); }
});

test("stop targets the displayed running video, not the newly activated tab", async () => {
  const ctx = await mount();
  try {
    const { host, $, click } = ctx;
    await waitForTab(ctx, 17);
    click("btn-interpret");
    await until(() => host.ops("start").length === 1, "start A");
    const running = taskFor(VIDEO_A);
    await host.emit({ type: "started", tabId: 17 }, running, [running]);
    host.activate(19);
    await waitForTab(ctx, 19);
    assert.equal(ctx.state.mediaTab?.id, 17, "running video stays the displayed media source");
    assert.match($("media-active-title").textContent, /video A/);
    assert.match($("btn-interpret").textContent, /停止同传/);
    host.cmds.length = 0;
    click("btn-interpret");
    await until(() => host.ops("stop").length === 1, "stop sent");
    await delay(30);
    assert.equal(host.ops("stop")[0].tabId, 17);
    assert.deepEqual(host.ops("start"), [], "no start for the newly activated tab");
  } finally { ctx.close(); }
});

test("rapid double click sends one start and shows a starting state", async () => {
  const ctx = await mount();
  try {
    const { host, $ } = ctx;
    await waitForTab(ctx, 17);
    let release;
    host.startGate = new Promise((resolve) => { release = resolve; });
    const button = $("btn-interpret");
    button.click();
    button.click();
    await until(() => host.ops("start").length >= 1, "start sent");
    await delay(60);
    assert.equal(host.ops("start").length, 1);
    assert.ok(ctx.state.interpretPending[17]);
    assert.equal(button.disabled, true);
    assert.match(button.textContent, /启动中/);
    assert.ok(button.classList.contains("busy"));
    assert.equal($("media-status-label").textContent, "启动中…");
    release();
    const running = taskFor(VIDEO_A);
    await host.emit({ type: "started", tabId: 17 }, running, [running]);
    assert.equal(ctx.state.interpretPending[17], undefined);
    assert.equal(button.disabled, false);
    assert.match(button.textContent, /停止同传/);
    assert.equal(host.ops("start").length, 1);
  } finally { ctx.close(); }
});

test("synchronous start rejection releases the lock and is reported", async () => {
  const ctx = await mount();
  try {
    const { host, $ } = ctx;
    await waitForTab(ctx, 17);
    host.startError = "后台忙";
    $("btn-interpret").click();
    await until(() => ctx.state.interpretErrors[17], "rejection recorded");
    assert.equal(ctx.state.interpretPending[17], undefined);
    assert.equal($("btn-interpret").disabled, false);
    assert.match($("media-note").textContent, /同传失败：后台忙/);
    assert.match($("msgs").textContent, /同传启动失败：后台忙/);
    host.startError = "";
    $("btn-interpret").click();
    await until(() => host.ops("start").length === 2, "can retry");
  } finally { ctx.close(); }
});

test("focus mode without a bound page explains how to pick one", async () => {
  const ctx = await mount({ mode: "tab" });
  try {
    const { host, $ } = ctx;
    assert.equal(ctx.state.surfaceMode, "tab");
    assert.equal(ctx.state.tab, null);
    // #btn-interpret is disabled without a target; the dock pause control is the reachable entry.
    $("btn-dock-media-pause").click();
    await until(() => $("msgs").textContent.includes("关联网页"), "visible hint");
    assert.match($("media-note").textContent, /请先点击「关联网页」选择要同传的视频标签页/);
    assert.match($("msgs").textContent, /请先点击「关联网页」选择要同传的视频标签页/);
    assert.ok(visible($("msgs")));
    assert.deepEqual(host.ops("start"), []);
  } finally { ctx.close(); }
});

test("empty-state pick from settings returns to chat and opens a visible picker", async () => {
  const ctx = await mount({ mode: "tab" });
  try {
    const { $, click } = ctx;
    click("btn-settings");
    assert.equal(ctx.state.view, "settings");
    assert.ok($("view-chat").classList.contains("hidden"));
    click("btn-media-empty-pick");
    assert.equal(ctx.state.view, "chat");
    assert.ok(visible($("page-picker-menu")), "picker menu is visible");
    await until(() => $("page-picker-menu").querySelector('[data-tab-id="17"]'), "picker options");
  } finally { ctx.close(); }
});

test("back-to-video focuses the other window for an explicitly bound video", async () => {
  const ctx = await mount({ mode: "tab" });
  try {
    const { host, $, click, document } = ctx;
    click("btn-media-empty-pick");
    await until(() => $("page-picker-menu").querySelector('[data-tab-id="31"]'), "remote option");
    document.querySelector('#page-picker-menu [data-tab-id="31"]').click();
    await until(() => ctx.state.pinnedTabId === 31 && ctx.state.tab?.id === 31 && !ctx.state.pack?.loading, "bound");
    host.activeTabId = 17;
    click("btn-back-video");
    await until(() => host.calls.tabsUpdate.length === 1, "tab activated");
    assert.equal(JSON.stringify(host.calls.windowsUpdate), '[[2,{"focused":true}]]');
    assert.equal(JSON.stringify(host.calls.tabsUpdate), '[[31,{"active":true}]]');

    host.failTabsUpdate = true;
    click("btn-back-video");
    await until(() => $("media-note").textContent.includes("无法切换到该视频标签"), "failure surfaced");
  } finally { ctx.close(); }
});

test("same-window videos keep window-scoped activation", async () => {
  const ctx = await mount();
  try {
    const { host, click } = ctx;
    await waitForTab(ctx, 17);
    click("btn-back-video");
    await until(() => host.calls.tabsUpdate.length === 1, "tab activated");
    assert.equal(host.calls.windowsUpdate.length, 0);
    assert.equal(JSON.stringify(host.calls.tabsUpdate), '[[17,{"active":true}]]');
  } finally { ctx.close(); }
});

test("identical status broadcasts do not rebuild unchanged buttons or background rows", async () => {
  const ctx = await mount();
  try {
    const { host, $, document } = ctx;
    await waitForTab(ctx, 17);
    const running = taskFor(VIDEO_A, { zh: "同一句" });
    const other = taskFor(VIDEO_B, { zh: "后台" });
    await host.emit({ type: "started", tabId: 17 }, running, [running, other]);
    const button = $("btn-interpret");
    const tasks = $("ctx-bg-tasks");
    const buttonNode = button.firstChild;
    const row = tasks.firstChild;
    const html = button.innerHTML;
    assert.ok(buttonNode);
    assert.ok(row);
    await host.emit({ type: "status", status: { message: "缓冲" } }, running, [running, other]);
    await host.emit({ type: "status", status: { message: "缓冲" } }, running, [running, other]);
    await new Promise((resolve) => {
      const frame = document.defaultView.requestAnimationFrame;
      if (typeof frame === "function") frame.call(document.defaultView, () => frame.call(document.defaultView, resolve));
      else resolve();
    });
    await host.emit({ type: "sync" }, running, [running, other]);
    assert.equal(button.innerHTML, html);
    assert.equal(button.firstChild, buttonNode, "button markup is not rebuilt");
    assert.equal(tasks.firstChild, row, "background task row is not rebuilt");
    assert.equal(tasks.childNodes.length, 1);
  } finally { ctx.close(); }
});

test("pagehide restores page audio only when local sidepanel dub playback is active", async () => {
  const ctx = await mount();
  try {
    const { host, dom } = ctx;
    await waitForTab(ctx, 17);
    const running = taskFor(VIDEO_A, { zh: "离屏同传进行中" });
    await host.emit({ type: "started", tabId: 17 }, running, [running]);
    const restoreCalls = () => host.calls.executeScript.filter((c) => c.args?.[0] === "restore");
    assert.equal(restoreCalls().length, 0);
    dom.window.dispatchEvent(new dom.window.Event("pagehide"));
    await delay(20);
    assert.equal(restoreCalls().length, 0, "closing sidepanel during offscreen live interpret must not unmute original video");
    dom.window.__pl.state.dubPlaying = true;
    dom.window.dispatchEvent(new dom.window.Event("pagehide"));
    await delay(20);
    assert.equal(restoreCalls().length, 1, "closing sidepanel while local aligned dub is active restores page audio");
    assert.equal(restoreCalls()[0].tabId, 17);
  } finally { ctx.close(); }
});

test("post-idle archive_saved from another tab does not overwrite foreground pack archive", async () => {
  const ctx = await mount();
  try {
    const { host, dom } = ctx;
    await waitForTab(ctx, 17);
    const ownArchive = { videoId: "yt:AAAAAAAAAAA", complete: true, lines: [{ zh: "前景译文" }] };
    dom.window.__pl.state.pack.archive = ownArchive;
    dom.window.__pl.state.mediaTab = { ...VIDEO_A };
    dom.window.__pl.state.mediaPack = dom.window.__pl.state.pack;
    await host.emit({ type: "archive_saved", tabId: 19, archive: { videoId: "yt:BBBBBBBBBBB", complete: true } }, null, []);
    await delay(30);
    assert.equal(dom.window.__pl.state.pack.archive.videoId, "yt:AAAAAAAAAAA", "other tab post-idle archive_saved must not overwrite foreground tab");
  } finally { ctx.close(); }
});

test("same-tab refresh with keptArchive preserves dub-archive captions", async () => {
  const ctx = await mount();
  try {
    const { host, dom } = ctx;
    await waitForTab(ctx, 17);
    const archive = {
      videoId: "yt:AAAAAAAAAAA",
      complete: true,
      hasCompactAudio: true,
      lines: [{ start: 0, end: 2, zh: "已归档中文字幕" }],
      cues: [{ start: 0, end: 2, text: "已归档中文字幕" }],
    };
    dom.window.__pl.state.pack.archive = archive;
    dom.window.__pl.state.pack.captionsText = "";
    const beforeCalls = host.calls.executeScript.length;
    host.updateTab(17, { title: "Fixture video A (updated)" });
    await until(() => host.calls.executeScript.length > beforeCalls && dom.window.__pl.state.pack.captionsSource === "dub-archive", "keptArchive restores dub-archive captions");
    assert.equal(dom.window.__pl.state.pack.archive, archive, "archive instance reused without IDB reload");
    assert.equal(dom.window.__pl.state.pack.captionsText, "已归档中文字幕");
    assert.equal(dom.window.__pl.state.pack.captionsComplete, true);
  } finally { ctx.close(); }
});

test("no-ASR subtitle-first user starts interpret across stale archive version, fallback-voice archive, and cold start", async () => {
  const ctx = await mount();
  try {
    const { host, $, click, dom } = ctx;
    await waitForTab(ctx, 17);
    installMemoryIndexedDB(dom.window);
    const { settings } = ctx.state;
    settings.text = { baseUrl: "https://model.invalid", model: "fixture", apiKey: "fixture" };
    settings.tts = { preset: "index-tts-v1", baseUrl: "https://tts.invalid" };
    settings.asr = { baseUrl: "", model: "" };

    // 1. Stale speaker-timbre-v2 archive must not block subtitle-first start by demanding ASR.
    await seedAudioArchive(dom.window, {
      processingVersion: "planned-v4:speaker-timbre-v2:line-emotion:auto",
      lines: [{ start: 0, end: 1, zh: "旧版归档" }],
    });
    click("btn-interpret");
    await until(() => host.ops("start").length === 1, "start sent with stale archive");
    assert.equal(host.ops("start")[0].tabId, 17);
    assert.equal(ctx.state.view, "chat");
    assert.doesNotMatch($("save-status").textContent, /语音转写|ASR/);
    await host.emit({ type: "idle", tabId: 17 }, undefined, []);
    assert.equal(ctx.state.interpretPending[17], undefined);

    // 2. Current-version archive marked with fallbackVoice must also allow subtitle-first regeneration.
    await seedAudioArchive(dom.window, {
      processingVersion: dubArchiveVersion(settings.asr),
      hasFallbackVoice: true,
      lines: [{ start: 0, end: 1, zh: "回落音色", fallbackVoice: true }],
    });
    click("btn-interpret");
    await until(() => host.ops("start").length === 2, "start sent with fallback-voice archive");
    assert.equal(host.ops("start")[1].tabId, 17);
    assert.equal(ctx.state.view, "chat");
    assert.doesNotMatch($("save-status").textContent, /语音转写|ASR/);
    await host.emit({ type: "idle", tabId: 17 }, undefined, []);
    assert.equal(ctx.state.interpretPending[17], undefined);

    // 3. Cold start on a tab with no archive (TTS on -> backend missing-subtitle error -> retry with TTS off).
    host.activate(19);
    await waitForTab(ctx, 19);
    click("btn-interpret");
    await until(() => host.ops("start").length === 3, "cold start sent with TTS on");
    assert.equal(host.ops("start")[2].tabId, 19);
    assert.equal(ctx.state.view, "chat");
    assert.doesNotMatch($("save-status").textContent, /语音转写|ASR/);

    const missingSubtitlesError = "当前视频未检测到字幕，请先配置语音识别（ASR）。";
    await host.emit(
      { type: "error", error: missingSubtitlesError, tabId: 19 },
      { tabId: 19, fsmState: "idle", status: "error", error: missingSubtitlesError },
      [],
    );
    await host.emit({ type: "idle", tabId: 19 }, undefined, []);
    assert.match($("media-note").textContent, /当前视频未检测到字幕，请先配置语音识别（ASR）/);
    assert.equal(ctx.state.interpretPending[19], undefined);
    assert.equal($("btn-interpret").disabled, false);

    settings.tts = { preset: "off", baseUrl: "" };
    click("btn-interpret");
    await until(() => host.ops("start").length === 4, "cold start sent with TTS off");
    assert.equal(host.ops("start")[3].tabId, 19);
    assert.equal(ctx.state.view, "chat");
    assert.doesNotMatch($("save-status").textContent, /语音转写|ASR/);
  } finally { ctx.close(); }
});

test("without text model, clean current archive replays while stale or fallback archive asks for text model instead of ASR", async () => {
  const ctx = await mount();
  try {
    const { host, $, click, dom } = ctx;
    await waitForTab(ctx, 17);
    installMemoryIndexedDB(dom.window);
    const { settings } = ctx.state;
    settings.text = { baseUrl: "", model: "", apiKey: "" };
    settings.asr = { baseUrl: "", model: "" };
    settings.tts = { preset: "index-tts-v1", baseUrl: "https://tts.invalid" };

    // 1. Stale speaker-timbre-v2 archive cannot replay; missing text model is reported instead of ASR.
    await seedAudioArchive(dom.window, {
      processingVersion: "planned-v4:speaker-timbre-v2:line-emotion:auto",
      lines: [{ start: 0, end: 1, zh: "旧版归档" }],
    });
    click("btn-interpret");
    await until(
      () => $("msgs").textContent.includes("未配置文本模型") && ctx.state.interpretPending[17] === undefined,
      "stale archive asks for text model",
    );
    assert.equal(host.ops("start").length, 0);
    assert.equal(ctx.state.view, "chat");
    assert.doesNotMatch($("save-status").textContent, /语音转写|ASR/);

    // 2. Fallback-voice archive on current version also asks for text model instead of ASR.
    await seedAudioArchive(dom.window, {
      processingVersion: dubArchiveVersion(settings.asr),
      hasFallbackVoice: true,
      lines: [{ start: 0, end: 1, zh: "回落音色", fallbackVoice: true }],
    });
    const before = ctx.state.messages.length;
    click("btn-interpret");
    await until(
      () => ctx.state.messages.length > before && ctx.state.interpretPending[17] === undefined,
      "fallback archive asks for text model",
    );
    assert.equal(host.ops("start").length, 0);
    assert.equal(ctx.state.view, "chat");
    assert.match(ctx.state.messages.at(-1)?.text || "", /未配置文本模型/);
    assert.doesNotMatch($("save-status").textContent, /语音转写|ASR/);

    // 3. Clean current-version archive replays without needing a text model or ASR.
    await seedAudioArchive(dom.window, {
      processingVersion: dubArchiveVersion(settings.asr),
      hasFallbackVoice: false,
      lines: [{ start: 0, end: 1, zh: "当前干净归档" }],
    });
    click("btn-interpret");
    await until(() => host.ops("start").length === 1, "clean current archive replays");
    assert.equal(host.ops("start")[0].tabId, 17);
    assert.equal(ctx.state.view, "chat");
    assert.doesNotMatch($("save-status").textContent, /语音转写|ASR/);
  } finally { ctx.close(); }
});

let failed = 0;
for (const { name, run } of tests) {
  try {
    await Promise.race([run(), delay(15000).then(() => { throw new Error("timeout: " + name); })]);
    console.log(`ok  ${name}`);
  } catch (error) {
    failed += 1;
    console.error(`FAIL ${name}\n`, error);
  }
}
console.log(`\n${tests.length - failed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
