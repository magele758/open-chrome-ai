// Dub-queue UI regression: manual deletion of in-progress/completed/compact rows,
// subtitle-only alignment without ASR/text model, and original-audio button reset.
import assert from "node:assert/strict";
import { setTimeout as delay } from "node:timers/promises";
import { installMemoryIndexedDB } from "./idb_mem.mjs";
import { VIDEO_A, VIDEO_B, ARTICLE, mount, waitForTab, until, taskFor } from "./panel_feedback_harness.mjs";

const tests = [];
const test = (name, run) => tests.push({ name, run });

function installFixtureAudio(win) {
  if (typeof win.URL.createObjectURL !== "function") {
    win.URL.createObjectURL = () => "blob:compact-fixture";
  }
  if (typeof win.URL.revokeObjectURL !== "function") win.URL.revokeObjectURL = () => {};
  win.Audio = function FixtureAudio(src) {
    const el = win.document.createElement("audio");
    let paused = true;
    Object.defineProperty(el, "paused", { configurable: true, get: () => paused });
    el.play = () => {
      paused = false;
      return Promise.resolve();
    };
    el.pause = () => { paused = true; };
    try { if (src) el.src = src; } catch { /* jsdom may reject blob URLs */ }
    return el;
  };
}

test("queue add stays disabled on ordinary pages even when queueList fails", async () => {
  const ctx = await mount({ activeTabId: ARTICLE.id, queueListFails: true });
  try {
    const { host, $, click } = ctx;
    await waitForTab(ctx, 18);
    const add = $("queue-add");
    assert.equal(add.disabled, true, "disabled at init");
    click("btn-dock-dub-queue");
    click("btn-dub-tab-queue");
    await until(() => host.ops("queueList").length >= 1, "queueList attempted");
    await until(() => $("queue-status").textContent.includes("queue offline"), "list error shown");
    assert.equal(add.disabled, true, "still disabled after queueList failure");
    add.onclick();
    await delay(30);
    assert.deepEqual(host.ops("queueAdd"), []);
    assert.match($("queue-status").textContent, /不是视频页/);
  } finally { ctx.close(); }
});

test("hidden queue pane does not poll while the live dub tab is showing", async () => {
  const ctx = await mount();
  try {
    const { host, $, click } = ctx;
    await waitForTab(ctx, 17);
    const before = host.ops("queueList").length;
    click("btn-dock-dub-queue");
    await delay(2200);
    assert.equal($("dub-pane-queue").hidden, true);
    assert.equal(host.ops("queueList").length, before, "viewing #dub-pane-live must not poll queueList");
    click("btn-dub-tab-queue");
    await until(() => host.ops("queueList").length > before, "switching to the queue pane refreshes once");
    const visible = host.ops("queueList").length;
    await delay(2200);
    assert.ok(host.ops("queueList").length > visible, "a visible queue pane keeps the 2s refresh");
  } finally { ctx.close(); }
});

test("queue add on a video page still works", async () => {
  const ctx = await mount();
  try {
    const { host, $, click } = ctx;
    await waitForTab(ctx, 17);
    click("btn-dock-dub-queue");
    click("btn-dub-tab-queue");
    await until(() => !$("queue-add").disabled, "enabled on video");
    $("queue-add").click();
    await until(() => host.ops("queueAdd").length === 1, "queueAdd sent");
    assert.equal(host.ops("queueAdd")[0].msg.tab.id, 17);
  } finally { ctx.close(); }
});

test("queue delete works for in-progress and finished rows, and subtitle-only ready can align captions", async () => {
  const expireAt = Date.now() + 7 * 24 * 3600 * 1000;
  const jobs = [
    { id: "yt:LIVEVID00001", url: "https://www.youtube.com/watch?v=LIVEVID00001", title: "实时同传", status: "live", live: true, detail: "正在听" },
    { id: "yt:RUNNINGVID01", url: "https://www.youtube.com/watch?v=RUNNINGVID01", title: "后台处理", status: "running", detail: "正在准备音轨" },
    { id: "yt:QUEUEDVID001", url: "https://www.youtube.com/watch?v=QUEUEDVID001", title: "等待处理", status: "queued" },
    { id: "yt:AUDIOREADY01", url: "https://www.youtube.com/watch?v=AUDIOREADY01", title: "音频成品", status: "ready", hasAudio: true, timelineMode: "compact-mapped", expireAt },
    { id: "yt:AAAAAAAAAAA", url: VIDEO_A.url, title: "仅字幕成品", status: "ready", hasAudio: false, timelineMode: "subtitle-only", detail: "字幕已对齐", expireAt },
  ];
  const ctx = await mount({ queueJobs: jobs });
  try {
    const { host, $, click, document, dom } = ctx;
    await waitForTab(ctx, 17);
    click("btn-dock-dub-queue");
    click("btn-dub-tab-queue");
    await until(() => document.querySelectorAll("#queue-items [data-action='remove']").length === jobs.length, "queue rows rendered");

    const itemFor = (id) => document.querySelector(`[data-action-key="${id}:remove"]`)?.closest("li");
    for (const job of jobs) {
      const remove = itemFor(job.id)?.querySelector("[data-action='remove']");
      assert.ok(remove, job.id + " has remove");
      assert.equal(remove.getAttribute("aria-label"), job.status === "ready" ? "删除成品" : "删除任务");
    }

    const audio = itemFor("yt:AUDIOREADY01");
    assert.match(audio.querySelector(".queue-meta").textContent, /^已完成$/);
    assert.equal(audio.querySelector("[data-action='play']").getAttribute("aria-label"), "试听");
    assert.equal(audio.querySelector("[data-action='sync']"), null);

    const subtitles = itemFor("yt:AAAAAAAAAAA");
    assert.equal(subtitles.querySelector(".queue-meta").textContent, "已完成 · 仅字幕 · 字幕已对齐");
    assert.equal(subtitles.querySelector("[data-action='play']"), null);
    assert.equal(subtitles.querySelector("[data-action='sync']").getAttribute("aria-label"), "对齐字幕");
    assert.equal(subtitles.querySelector("[data-action='remove']").getAttribute("aria-label"), "删除成品");

    dom.window.__pl.state.dubPlaying = true;
    dom.window.__pl.state.pack.archive = { videoId: "yt:AAAAAAAAAAA", timelineMode: "subtitle-only", lines: [{ zh: "字幕" }] };
    for (const job of jobs) {
      const listsBefore = host.ops("queueList").length;
      const deletesBefore = host.ops("queueDelete").length;
      itemFor(job.id).querySelector("[data-action='remove']").click();
      await until(() => host.ops("queueDelete").length > deletesBefore && host.ops("queueList").length > listsBefore, "queueDelete " + job.id);
      assert.equal(host.ops("queueDelete").at(-1).msg.id, job.id);
    }
    assert.equal(dom.window.__pl.state.dubPlaying, false, "deleting the playing archive clears dub playback");
    assert.equal(dom.window.__pl.state.pack.archive, null);
    assert.ok($("queue-items"));
  } finally { ctx.close(); }
});

test("deleting the playing compact product stops only that player", async () => {
  const expireAt = Date.now() + 7 * 24 * 3600 * 1000;
  const jobs = [
    { id: "yt:AAAAAAAAAAA", url: VIDEO_A.url, title: "当前纯享", status: "ready", hasAudio: true, timelineMode: "compact-mapped", expireAt },
    { id: "yt:BBBBBBBBBBB", url: VIDEO_B.url, title: "其他成品", status: "ready", hasAudio: true, timelineMode: "compact-mapped", expireAt },
  ];
  const ctx = await mount({ queueJobs: jobs });
  try {
    const { host, document, dom, click } = ctx;
    await waitForTab(ctx, 17);
    const win = dom.window;
    installFixtureAudio(win);
    click("btn-dock-dub-queue");
    click("btn-dub-tab-queue");
    await until(() => document.querySelectorAll("#queue-items [data-action='remove']").length === jobs.length, "compact queue rows");

    const blob = new win.Blob([new Uint8Array(64)], { type: "audio/wav" });
    await win.__pl.startCompactArchivePlayback(blob, { videoId: "yt:AAAAAAAAAAA", url: VIDEO_A.url, compactCues: [] });
    const audio = win.__pl.compactPlayerAudio;
    assert.ok(audio, "compact player element exists");
    assert.equal(audio.paused, false, "compact audio is playing");
    assert.equal(win.__pl.compactPlaying, true);

    const listsBefore = host.ops("queueList").length;
    const deletesBefore = host.ops("queueDelete").length;
    document.querySelector("[data-action-key='yt:BBBBBBBBBBB:remove']").click();
    await until(() => host.ops("queueDelete").length > deletesBefore && host.ops("queueList").length > listsBefore, "unrelated delete finished");
    assert.equal(host.ops("queueDelete").at(-1).msg.id, "yt:BBBBBBBBBBB");
    assert.equal(win.__pl.compactPlaying, true, "deleting another video keeps compact playback");
    assert.equal(win.__pl.compactPlayerAudio, audio, "unrelated delete does not drop the player");
    assert.equal(audio.paused, false);

    const listsAfter = host.ops("queueList").length;
    document.querySelector("[data-action-key='yt:AAAAAAAAAAA:remove']").click();
    await until(() => host.ops("queueDelete").length > deletesBefore + 1 && host.ops("queueList").length > listsAfter, "playing product deleted");
    assert.equal(host.ops("queueDelete").at(-1).msg.id, "yt:AAAAAAAAAAA");
    assert.equal(win.__pl.compactPlaying, false, "deleting the playing product stops compact playback");
    assert.equal(win.__pl.compactPlayerAudio, null, "compact audio element is cleared");
    assert.equal(audio.paused, true, "compact audio element was paused");
    assert.equal(audio.getAttribute("src") ?? "", "", "compact audio src was cleared");
  } finally { ctx.close(); }
});

test("subtitle stop and idle restore the original-audio button to on", async () => {
  const ctx = await mount();
  try {
    const { host, $, dom } = ctx;
    await waitForTab(ctx, 17);
    const muted = taskFor(VIDEO_A, { originalAudioOn: false, zh: "纯字幕" });
    await host.emit({ type: "started", tabId: 17 }, muted, [muted]);
    await host.emit({ type: "line", tabId: 17, line: { zh: "纯字幕" } }, muted, [muted]);
    assert.equal(dom.window.__pl.state.originalAudioOn, false, "manual mute is mirrored while subtitle playback runs");
    assert.match($("btn-original-audio").textContent, /原音：关/);

    const restored = { tabId: 17, url: VIDEO_A.url, title: VIDEO_A.title, fsmState: "idle", status: "idle", originalAudioOn: true, zh: "", src: "" };
    await host.emit({ type: "stopped", tabId: 17, result: { complete: true } }, restored, []);
    assert.equal(dom.window.__pl.state.originalAudioOn, true);
    assert.match($("btn-original-audio").textContent, /原音：开/);

    await host.emit({ type: "started", tabId: 17 }, muted, [muted]);
    assert.equal(dom.window.__pl.state.originalAudioOn, false);
    await host.emit({ type: "idle", tabId: 17 }, restored, []);
    assert.equal(dom.window.__pl.state.originalAudioOn, true);
    assert.match($("btn-original-audio").textContent, /原音：开/);
  } finally { ctx.close(); }
});

test("align subtitles starts subtitle-only playback without ASR or text model", async () => {
  const expireAt = Date.now() + 7 * 24 * 3600 * 1000;
  const jobs = [
    { id: "yt:AAAAAAAAAAA", url: VIDEO_A.url, title: "仅字幕成品", status: "ready", hasAudio: false, timelineMode: "subtitle-only", detail: "字幕已对齐", expireAt },
  ];
  const ctx = await mount({ queueJobs: jobs });
  try {
    const { host, $, document, dom, click } = ctx;
    await waitForTab(ctx, 17);
    const win = dom.window;
    installMemoryIndexedDB(win);
    const saved = await win.__pl.idbSet(win.__pl.ARCHIVE_PREFIX + "yt:AAAAAAAAAAA", {
      videoId: "yt:AAAAAAAAAAA",
      complete: true,
      timelineMode: "subtitle-only",
      url: VIDEO_A.url,
      title: "仅字幕成品",
      duration: 2,
      lines: [{ start: 0, end: 2, zh: "已缓存字幕" }],
      cues: [],
      compactCues: [],
      hasAudio: false,
      hasCompactAudio: false,
      expireAt,
    });
    assert.equal(saved, true, "subtitle archive stored");
    const settings = win.__pl.state.settings;
    settings.tts = { baseUrl: "https://tts.invalid" };
    settings.asr = { baseUrl: "", model: "" };
    settings.text = { baseUrl: "", model: "" };

    click("btn-dock-dub-queue");
    click("btn-dub-tab-queue");
    await until(() => document.querySelector("[data-action-key='yt:AAAAAAAAAAA:sync']"), "align-subtitles button");
    const startsBefore = win.__pl.interpretStarts.length;
    document.querySelector("[data-action-key='yt:AAAAAAAAAAA:sync']").click();
    await until(() => win.__pl.interpretStarts.length > startsBefore, "subtitleOnly start");
    const call = win.__pl.interpretStarts.at(-1);
    assert.equal(call.subtitleOnly, true);
    assert.equal(call.tab.id, 17);
    assert.equal(host.ops("start").length, 1);
    const noise = [$("queue-status"), $("save-status"), $("msgs")].map((el) => el?.textContent || "").join("\n");
    assert.equal(/语音转写|ASR|未配置文本模型/.test(noise), false, noise);
    assert.equal(/缓存已清除或过期/.test(noise), false, noise);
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
