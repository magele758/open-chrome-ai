import { needModelMessage, paintBot, requireModel } from "./agent-loop.js";
import { clearCompactSegments, compactController, interpretController, stopCompactPlayback, stopDubPlayback } from "./compact-player.js";
import { $ } from "./dom.js";
import { isTranscribing, paintVideoSummary, renderContext, renderVideoArticleChrome } from "./media-chrome.js";
import { maybeUploadTraceToLangfuse, pushError, renderMessages } from "./messages.js";
import { setSendButton } from "./model-line.js";
import { messageScroll, settingsPage } from "./panel-refs.js";
import { ensureSessionId, persistSession, persistSessionRecord, setView } from "./session.js";
import { getActiveSession, isSessionActive, markSessionUnread, notifySessionStore, setSessionLivePhase } from "./session-store.js";
import { renderSettingsForm } from "./settings-form.js";
import { state } from "./state.js";
import {
  bindMediaSource,
  isVideoPack,
  mediaActionTab,
  packForMedia,
  packForMediaWrite,
  refreshTab,
  releaseMediaSourceIfIdle,
} from "./tab-context.js";
import { getCachedTranscript, loadPageCaptions, transcribeTab, usableTranscript } from "../lib/captions.js";
import { captureTab as captureVisible } from "../lib/chrome.js";
import { syncPackToLibrary, videoIdentity } from "../lib/library.js";
import { completeChat, estimateTokens } from "../lib/openai.js";
import { dubArchiveVersion } from "../lib/interpret-policy.js";
import { loadTimelineArchive } from "../lib/timeline-archive.js";
import { isModelReady, isTtsReady, resolveModel } from "../lib/storage.js";
import { summarizeTranscript } from "../lib/summarize-transcript.js";
import { captureFramesViaBrowser } from "../lib/video-article-capture.js";
import { runVideoToArticle } from "../lib/video-article-pipeline.js";

function applyCaptions(caps, sourceUrl = caps?.url) {
  if (!caps) return;
  const capTabId = caps.tabId;
  if (!sourceUrl && capTabId == null) {
    // Agent tools return transcript content without identifying its source tab.
    // Only reload captions that are independently associated with the shown video.
    const tab = mediaActionTab();
    if (tab?.id != null && tab.url) {
      const { id, url } = tab;
      loadPageCaptions(id, url).then((current) => {
        if (current?.status === "ready") applyCaptions({ ...current, tabId: id }, url);
      }).catch(() => {});
    }
    return;
  }
  if (sourceUrl) {
    const current = capTabId == null
      ? (state.mediaTab && state.tab?.id !== state.mediaTab.id ? state.mediaTab : state.tab)
      : (state.tab?.id === capTabId ? state.tab : state.mediaTab?.id === capTabId ? state.mediaTab : null);
    const currentPack = current && (current === state.tab ? state.pack : state.mediaPack);
    const sourceKey = videoIdentity(sourceUrl);
    if (!current || videoIdentity(current.url) !== sourceKey) return;
    if (currentPack?.url && videoIdentity(currentPack.url) !== sourceKey) return;
  }
  let pack = null;
  if (typeof packForMediaWrite === "function") {
    pack = packForMediaWrite(capTabId);
  } else if (capTabId == null || capTabId === state.tab?.id) {
    pack = (state.pack ||= {});
  } else if (state.mediaTab?.id === capTabId) {
    pack = (state.mediaPack ||= {});
  }
  if (!pack) return;
  if (pack.captionsComplete && caps.complete !== true && caps.source === "interpret") {
    renderContext();
    return;
  }
  pack.captionsStatus = caps.status;
  pack.captionsText = caps.text;
  pack.captionsSource = caps.source;
  pack.captionsCues = caps.cues;
  pack.captionsComplete = caps.complete === true;
  renderContext();
  if (caps.status === "ready") syncPackToLibrary(pack).catch(() => {});
}

function stopInterpret(tabId) {
  const targetId = tabId || state.mediaTab?.id || state.tab?.id;
  interpretController.stop(targetId).catch(() => {});
}


function needAsrSettings(message) {
  renderSettingsForm();
  setView("settings");
  $("save-status").textContent = message || "先配置语音转写（ASR）的 base_url";
  $("save-status").className = "status bad";
  settingsPage?.reveal("block-asr");
}

async function startTranscribe({ force = false, ownerAbort = null, isolated = false, target: sourceTab, session, onProgress } = {}) {
  const target = sourceTab || (typeof mediaActionTab === "function" ? mediaActionTab() : null) || state.tab;
  if (!target?.id) return null;
  if (isTranscribing()) {
    if (!isolated) state.workAbort?.abort();
    return null;
  }
  // The article job reserves the session first. Its own transcription still has to run.
  if (session ? session.busy && session.abort !== ownerAbort : state.busy && state.abort !== ownerAbort) return null;
  const tab = { ...target };
  const abort = new AbortController();
  const stop = () => abort.abort();
  if (ownerAbort) {
    if (ownerAbort.signal.aborted) stop();
    else ownerAbort.signal.addEventListener("abort", stop, { once: true });
  }
  // Article transcription must survive a tab change. That handler aborts the shared controller.
  if (!isolated) state.workAbort = abort;
  state.transcribe = { status: "extracting", hint: "正在优先获取完整字幕" };
  renderContext();
  try {
    const caps = await transcribeTab({
      tabId: tab.id, settings: state.settings, force, signal: abort.signal,
      onProgress: (info) => {
        if (!isolated && state.workAbort !== abort) return;
        state.transcribe = { ...(state.transcribe || {}), ...info };
        onProgress?.(info);
        renderContext();
      },
    });
    abort.signal.throwIfAborted();
    if (caps.url && videoIdentity(caps.url) !== videoIdentity(tab.url)) {
      throw new Error("视频来源已切换，请在当前视频重新获取文稿。");
    }
    applyCaptions({ ...caps, tabId: caps.tabId ?? tab.id }, tab.url);
    state.transcribe = { status: "done" };
    renderContext();
    return caps;
  } catch (err) {
    state.transcribe = err?.name === "AbortError" ? { status: "idle" } : { status: "error", error: err.message || String(err) };
    renderContext();
    if (isolated && err?.name !== "AbortError") throw err;
    return null;
  } finally {
    ownerAbort?.signal.removeEventListener("abort", stop);
    if (state.workAbort === abort) state.workAbort = null;
  }
}

async function startSummarizeVideo() {
  if (isTranscribing()) {
    state.workAbort?.abort();
    return;
  }
  const session = typeof getActiveSession === "function" ? getActiveSession() : null;
  if (session ? session.busy : state.busy) return;
  const model = requireModel("text");
  if (!model) {
    pushError(needModelMessage("text"));
    return;
  }
  const sourcePack = (typeof packForMedia === "function" && packForMedia()) || state.pack;
  const packed = usableTranscript({
    status: sourcePack?.captionsStatus,
    text: sourcePack?.captionsText,
    cues: sourcePack?.captionsCues,
    source: sourcePack?.captionsSource,
    complete: sourcePack?.captionsComplete === true,
  });
  let caps = packed?.complete ? packed : null;
  if (!caps?.text) {
    const extracted = await startTranscribe();
    if (!extracted && state.transcribe?.status === "idle") return;
    caps = extracted?.complete ? usableTranscript(extracted) : null;
  }
  if (!caps?.text) {
    pushError(state.transcribe?.error || "没有可总结的完整文稿。请配置 ASR 并启动本机媒体服务，或确认视频包含字幕。");
    return;
  }
  const title = sourcePack?.title || state.mediaTab?.title || state.pack?.title || state.tab?.title;
  const abort = new AbortController();
  const foreground = () => !session || typeof isSessionActive !== "function" || isSessionActive(session);
  if (session) {
    session.busy = true;
    session.abort = abort;
    session.stopIntent = null;
    if (typeof notifySessionStore === "function") notifySessionStore();
  } else {
    state.busy = true;
    state.abort = abort;
  }
  state.videoSummary = { title, text: "正在阅读完整文稿…", metrics: null, error: false };
  if (typeof paintVideoSummary === "function") paintVideoSummary();
  if (foreground() && typeof messageScroll !== "undefined") messageScroll?.reset();
  const messages = session ? session.messages : state.messages;
  messages.push({ role: "user", text: "总结视频内容，重点解释核心观点、论据和结论，时间轴仅作为文末补充。" });
  const botMsg = { role: "bot", text: "正在阅读完整文稿…", trace: [], sourceTitle: title };
  messages.push(botMsg);
  if (foreground() && $("btn-send")) {
    $("btn-send").textContent = "■";
    $("btn-send").title = "停止";
  }
  if (foreground()) renderMessages();
  renderContext();
  const sumStart = Date.now();
  let summaryText = "";
  const traceSessionId = session ? (session.id || state.sessionId) : state.sessionId;
  try {
    botMsg.text = await summarizeTranscript({
      text: caps.text, title, model, language: state.settings.answerLanguage, signal: abort.signal,
      onProgress: hint => { botMsg.text = hint; paintBot(botMsg, session ? { session } : undefined); },
      onDelta: delta => { summaryText += delta; botMsg.text = summaryText; paintBot(botMsg, session ? { session } : undefined); },
    });
    const durMs = Math.max(1, Date.now() - sumStart);
    const inTok = estimateTokens(caps.text + " " + (title || ""));
    const outTok = estimateTokens(botMsg.text || "");
    botMsg.metrics = {
      durationMs: durMs,
      inputTokens: inTok,
      outputTokens: outTok,
      totalTokens: inTok + outTok,
      finishReason: "stop",
      endedAt: Date.now(),
    };
    botMsg.traceLog = {
      version: "1.0",
      sessionId: traceSessionId,
      timestamp: new Date().toISOString(),
      model: model?.model || "unknown",
      durationMs: durMs,
      metrics: botMsg.metrics,
      userPrompt: "总结视频内容，重点解释核心观点、论据和结论，时间轴仅作为文末补充。",
      botResponse: botMsg.text,
      trace: [{ name: "总结文稿", ok: true }],
      steps: [{ type: "summarize_transcript", durationMs: durMs, timestamp: Date.now() }],
    };
    if (typeof maybeUploadTraceToLangfuse === "function") maybeUploadTraceToLangfuse(botMsg.traceLog);
    state.videoSummary = { title, text: botMsg.text, metrics: botMsg.metrics, error: false };
    if (typeof paintVideoSummary === "function") paintVideoSummary();
  } catch (error) {
    const durMs = Math.max(1, Date.now() - sumStart);
    botMsg.text = error?.name === 'AbortError' ? '已停止总结，完整文稿已保留。' : `全文总结失败：${error.message || error}`;
    botMsg.error = error?.name !== 'AbortError';
    botMsg.metrics = {
      durationMs: durMs,
      inputTokens: 0,
      outputTokens: 0,
      totalTokens: 0,
      finishReason: error?.name === 'AbortError' ? 'abort' : 'error',
      endedAt: Date.now(),
    };
    botMsg.traceLog = {
      version: "1.0",
      sessionId: traceSessionId,
      timestamp: new Date().toISOString(),
      model: model?.model || "unknown",
      durationMs: durMs,
      metrics: botMsg.metrics,
      userPrompt: "总结视频内容，重点解释核心观点、论据和结论，时间轴仅作为文末补充。",
      botResponse: botMsg.text,
      trace: [{ name: "总结文稿", ok: false }],
      steps: [],
      error: error?.message || String(error),
    };
    if (typeof maybeUploadTraceToLangfuse === "function") maybeUploadTraceToLangfuse(botMsg.traceLog);
    state.videoSummary = { title, text: botMsg.text, metrics: botMsg.metrics, error: botMsg.error };
    if (typeof paintVideoSummary === "function") paintVideoSummary();
  } finally {
    if (session) {
      session.busy = false;
      session.abort = null;
      session.stopIntent = null;
      if (typeof notifySessionStore === "function") notifySessionStore();
    } else {
      state.busy = false;
      state.abort = null;
      state.stopIntent = null;
    }
    if (foreground() && $("btn-send")) {
      $("btn-send").textContent = "↑";
      $("btn-send").title = "发送（Enter）";
    }
    if (foreground()) renderMessages();
    else if (session && typeof isSessionActive === "function" && !isSessionActive(session) && typeof markSessionUnread === "function") {
      markSessionUnread(session, { error: Boolean(botMsg.error) });
    }
    renderContext();
    if (session && typeof persistSessionRecord === "function") await persistSessionRecord(session);
    else await persistSession();
  }
}

async function toggleOriginalAudio() {
  const id = state.mediaTab?.id || state.tab?.id;
  if (!id) return;
  try {
    const next = await interpretController.toggleOriginalAudio(id);
    state.originalAudioOn = next;
    renderContext();
  } catch (err) {
    pushError("无法切换原声：" + (err?.message || err));
  }
}

async function canStartInterpret(tab, { subtitleOnly = false } = {}) {
  if (subtitleOnly) {
    if (await loadTimelineArchive(tab.url, { requireAudio: false })) return true;
    pushError("缓存已清除或过期，请重新加入队列");
    return false;
  }
  // Subtitle-first interpretation runs without ASR when the video carries captions;
  // runPlannedInterpret checks source.subtitles before requiring ASR.
  if (isModelReady(state.settings?.text)) return true;
  const ttsOn = isTtsReady(state.settings?.tts);
  if (await loadTimelineArchive(tab.url, { requireAudio: ttsOn, ...(ttsOn ? { processingVersion: dubArchiveVersion(state.settings?.asr), allowFallbackVoice: false } : {}) })) return true;
  pushError(needModelMessage("text"));
  return false;
}

const INTERPRET_PENDING_TIMEOUT_MS = 15000;

function setInterpretPending(tabId) {
  state.interpretPending ||= {};
  state.interpretPending[tabId] = Date.now();
  const stamp = state.interpretPending[tabId];
  const timer = setTimeout(() => {
    // Safety net: a lost broadcast must never lock the button forever.
    if (state.interpretPending?.[tabId] === stamp) {
      delete state.interpretPending[tabId];
      renderContext();
    }
  }, INTERPRET_PENDING_TIMEOUT_MS);
  timer?.unref?.();
}

function clearInterpretPending(tabId) {
  if (state.interpretPending) delete state.interpretPending[tabId];
}

function reportInterpretFailure(tabId, message) {
  state.interpretErrors ||= {};
  state.interpretErrors[tabId] = { message: String(message), at: Date.now() };
}

function noInterpretTargetNotice() {
  const message = state.surfaceMode === "tab"
    ? "请先点击「关联网页」选择要同传的视频标签页"
    : "当前没有可同传的视频标签页";
  const note = $("media-note");
  if (note) {
    note.textContent = message;
    delete note.dataset.kind;
    note.classList.remove("is-error");
  }
  pushError(message);
}

async function startInterpret(options = {}) {
  const subtitleOnly = Boolean(options?.subtitleOnly);
  const shownId = state.mediaTab?.id;
  if (shownId && interpretController.isRunning(shownId)) {
    // The panel shows this video as running: the button means "stop" for exactly this tab.
    if (state.dubPlaying) stopDubPlayback();
    stopCompactPlayback();
    await interpretController.stop(shownId);
    if (typeof releaseMediaSourceIfIdle === "function") releaseMediaSourceIfIdle();
    return;
  }
  const target = (typeof mediaActionTab === "function" ? mediaActionTab() : null) || state.mediaTab || state.tab;
  if (!target?.id) {
    noInterpretTargetNotice();
    return;
  }
  if (state.interpretPending?.[target.id]) return;
  if (state.dubPlaying) stopDubPlayback();
  stopCompactPlayback();
  await compactController.stop(target.id);
  if (interpretController.isRunning(target.id)) {
    await interpretController.stop(target.id);
    if (typeof releaseMediaSourceIfIdle === "function") releaseMediaSourceIfIdle();
    return;
  }
  if (state.interpretPending?.[target.id]) return;
  state.interpretErrors ||= {};
  delete state.interpretErrors[target.id];
  setInterpretPending(target.id);
  renderContext();
  clearCompactSegments();
  try {
    if (!await canStartInterpret(target, { subtitleOnly })) {
      clearInterpretPending(target.id);
      renderContext();
      return;
    }
    if (typeof bindMediaSource === "function") {
      bindMediaSource(target, (state.tab?.id === target.id ? state.pack : state.mediaPack) || state.pack);
    }
    await interpretController.start({
      tab: target,
      settings: state.settings,
      subtitleOnly,
      onCaptionsReady: (captions) => {
        const id = captions.tabId ?? target.id;
        const pack = state.tab?.id === id ? state.pack : (state.mediaTab?.id === id ? state.mediaPack : state.pack);
        if (pack?.captionsComplete && captions.complete !== true) return;
        applyCaptions({ ...captions, tabId: id }, target.url);
      },
    });
  } catch (err) {
    clearInterpretPending(target.id);
    const message = err?.message || String(err);
    reportInterpretFailure(target.id, message);
    pushError("同传启动失败：" + message);
    renderContext();
  }
}

const VIDEO_ARTICLE_STYLES = new Set(["deep", "tutorial", "notes"]);
const VIDEO_ARTICLE_DENSITIES = new Set(["compact", "balanced", "rich"]);
const VIDEO_ARTICLE_PRESET_KEY = "pagelens.videoArticlePreset";
const VIDEO_ARTICLE_CANCELLED = "已取消视频转图文，文稿与已截画面缓存已保留。";

function normalizeVideoArticlePreset(raw) {
  return {
    style: VIDEO_ARTICLE_STYLES.has(raw?.style) ? raw.style : "deep",
    density: VIDEO_ARTICLE_DENSITIES.has(raw?.density) ? raw.density : "balanced",
  };
}

function readVideoArticlePreset() {
  try {
    const store = globalThis.localStorage;
    if (!store) return normalizeVideoArticlePreset(state.videoArticlePreset);
    const raw = store.getItem(VIDEO_ARTICLE_PRESET_KEY);
    if (!raw) return normalizeVideoArticlePreset(state.videoArticlePreset);
    return normalizeVideoArticlePreset(JSON.parse(raw));
  } catch {
    return { style: "deep", density: "balanced" };
  }
}

function writeVideoArticlePreset(patch) {
  const base = normalizeVideoArticlePreset(state.videoArticlePreset || readVideoArticlePreset());
  const next = {
    style: VIDEO_ARTICLE_STYLES.has(patch?.style) ? patch.style : base.style,
    density: VIDEO_ARTICLE_DENSITIES.has(patch?.density) ? patch.density : base.density,
  };
  state.videoArticlePreset = next;
  try {
    globalThis.localStorage?.setItem(VIDEO_ARTICLE_PRESET_KEY, JSON.stringify({ style: next.style, density: next.density }));
  } catch {
    /* private mode or quota: keep the in-memory preset */
  }
  return { ...next };
}

const VIDEO_ARTICLE_STAGE_LABELS = {
  transcript: "获取字幕",
  plan: "规划结构",
  capture: "提取关键画面",
  screen: "筛选图示",
  write: "撰写文档",
  done: "已完成",
};

function stopVideoToArticle(session = getActiveSession()) {
  const job = session?.videoArticle;
  if (job?.status === "running") job.abort?.abort();
}

function completeArticleTranscript(pack, extracted) {
  const cached = usableTranscript({
    status: pack?.captionsStatus,
    text: pack?.captionsText,
    cues: pack?.captionsCues,
    source: pack?.captionsSource,
    complete: pack?.captionsComplete === true,
  });
  if (cached?.complete && cached.cues.length) return cached;
  const fresh = usableTranscript(extracted);
  return fresh?.complete && fresh.cues.length ? fresh : null;
}

function packBoundToTab(tabId) {
  if (tabId == null) return null;
  if (state.tab?.id === tabId) return state.pack || null;
  if (state.mediaTab?.id === tabId) return state.mediaPack || null;
  return null;
}

function readArticleSource(target) {
  const tab = target || mediaActionTab();
  const tabId = tab?.id ?? null;
  const tabUrl = tab?.url || "";
  const bound = packBoundToTab(tabId) || {};
  const tabKey = videoIdentity(tabUrl);
  const packKey = videoIdentity(bound.url);
  const sameVideo = !tabKey || !packKey || tabKey === packKey;
  const sourcePack = sameVideo && bound.url
    ? bound
    : { ...(sameVideo ? bound : {}), url: tabUrl, title: (sameVideo && bound.title) || tab?.title || "" };
  return {
    target: tab,
    tabId,
    sourcePack,
    url: sourcePack.url || tabUrl,
    title: sourcePack.title || tab?.title || "",
    sameVideo,
    hasVideo: Boolean(tabId != null && sourcePack.url && (
      isVideoPack(sourcePack) || Number(sourcePack.videoCount) > 0 || sourcePack.videos?.length
    )),
  };
}

function waitUntilTranscriptSettles(signal) {
  if (!isTranscribing() || signal.aborted) return Promise.resolve();
  return new Promise((resolve) => {
    const finish = () => {
      clearInterval(timer);
      signal.removeEventListener("abort", finish);
      resolve();
    };
    const timer = setInterval(() => {
      if (!isTranscribing()) finish();
    }, 200);
    signal.addEventListener("abort", finish, { once: true });
  });
}

function articleDuration(...values) {
  return values.map(Number).find((duration) => Number.isFinite(duration) && duration > 0);
}

async function startVideoToArticle({ style, density, forceRecapture = false } = {}) {
  const session = getActiveSession();
  if (session.videoArticle?.status === "running" || session.busy) return;

  const { target: sourceTab, tabId, url, title, hasVideo, sourcePack: initialPack } = readArticleSource();
  const rejectStart = (detail) => {
    session.videoArticle = { sessionId: session.id, status: "error", stage: "transcript", detail, tabId };
    if (state.view !== "chat") setView("chat");
    renderContext();
    pushError(detail);
  };
  if (!hasVideo) {
    rejectStart("请先切到视频标签页，或关联一个视频网页。");
    return;
  }
  const target = { ...sourceTab };
  const model = requireModel("text");
  if (!model) {
    rejectStart(needModelMessage("text"));
    return;
  }

  const chosen = writeVideoArticlePreset({ style, density });
  const multimodalCandidate = resolveModel(state.settings, "multimodal");
  const multimodalModel = isModelReady(multimodalCandidate) ? multimodalCandidate : null;
  const videoKey = videoIdentity(url);
  const abort = new AbortController();
  const job = {
    status: "running",
    stage: "transcript",
    label: VIDEO_ARTICLE_STAGE_LABELS.transcript,
    detail: "正在准备完整文稿",
    progress: 0,
    abort,
    tabId,
    videoKey,
    title,
    url,
    ...chosen,
  };
  session.videoArticle = job;
  session.busy = true;
  session.abort = abort;
  session.stopIntent = null;
  const sessionId = ensureSessionId(session);
  job.sessionId = sessionId;

  const userPrompt = "提炼当前视频的内容，在有助于理解的概念和图表处配上视频原图。";
  const botMsg = {
    id: crypto.randomUUID(),
    role: "bot",
    text: "…",
    trace: [],
    sourceTitle: title,
    articleMeta: { videoKey, title, url, tabId, ...chosen },
  };
  session.messages.push({ role: "user", text: userPrompt }, botMsg);
  const foreground = () => isSessionActive(session);
  const reportStage = (info) => {
    if (abort.signal.aborted || session.videoArticle !== job) return;
    const stage = info.stage || job.stage;
    const liveStage = {
      stage,
      label: VIDEO_ARTICLE_STAGE_LABELS[stage] || info.label || job.label,
      detail: info.detail ?? job.detail,
      progress: info.progress ?? job.progress,
    };
    Object.assign(job, liveStage);
    botMsg.articleMeta.liveStage = liveStage;
    setSessionLivePhase(session, "", [liveStage.label, liveStage.detail].filter(Boolean).join(" · "));
    renderVideoArticleChrome();
    if (foreground()) paintBot(botMsg, { liveOnly: true, session });
  };

  const clearCancelledMessage = () => {
    delete botMsg.articleMeta.liveStage;
    botMsg.text = VIDEO_ARTICLE_CANCELLED;
  };
  abort.signal.addEventListener("abort", clearCancelledMessage, { once: true });
  const startedAt = Date.now();
  let sourcePack = initialPack;
  let caps = completeArticleTranscript(sourcePack);
  let finishReason = "stop";
  let failure = "";
  let result;
  try {
    if (state.view !== "chat") setView("chat");
    setSendButton(true);
    messageScroll?.reset();
    reportStage(job);
    renderMessages();
    renderContext();

    while (!caps) {
      if (isTranscribing()) {
        await waitUntilTranscriptSettles(abort.signal);
        abort.signal.throwIfAborted();
        const refreshed = readArticleSource(target);
        if (refreshed.sameVideo) sourcePack = refreshed.sourcePack;
        caps = completeArticleTranscript(sourcePack) || completeArticleTranscript(null, await getCachedTranscript(url));
        abort.signal.throwIfAborted();
        if (caps) break;
        const current = await chrome.tabs.get(tabId).catch(() => null);
        abort.signal.throwIfAborted();
        if (videoIdentity(current?.url) !== videoKey) {
          throw new Error("原视频已切换或关闭，请回到原视频重新生成。");
        }
        if (isTranscribing()) continue;
      }
      job.ownsTranscript = true;
      try {
        const extracted = await startTranscribe({
          ownerAbort: abort,
          isolated: true,
          target,
          session,
          onProgress: (info) => reportStage({ stage: "transcript", detail: info.hint || info.detail }),
        });
        abort.signal.throwIfAborted();
        caps = completeArticleTranscript(sourcePack, extracted);
      } finally {
        job.ownsTranscript = false;
      }
      if (!caps) throw new Error("没有可转成图文的完整文稿。请配置 ASR 并启动本机媒体服务，或确认视频包含字幕。");
    }

    const mediaUrl = sourcePack.video?.mediaUrl || sourcePack.video?.currentSrc || sourcePack.video?.src || sourcePack.mediaUrl || "";
    const durationSec = articleDuration(sourcePack.video?.duration, caps.duration);
    Object.assign(botMsg.articleMeta, { mediaUrl, durationSec });
    const interpretationActive = () => Boolean(interpretController.isRunning(tabId) || state.interpretPending?.[tabId]);
    const interpretRunning = interpretationActive();
    let streamed = "";
    result = await runVideoToArticle({
      tabId,
      url,
      mediaUrl,
      title,
      durationSec,
      cues: caps.cues,
      sourcePack,
      settings: state.settings,
      model,
      multimodalModel,
      ...chosen,
      sessionId,
      interpretRunning,
      isInterpretRunning: interpretationActive,
      forceRecapture: forceRecapture === true,
      signal: abort.signal,
      deps: {
        captureDeps: {
          captureFramesViaBrowser: (options) => captureFramesViaBrowser({
            ...options,
            interpretRunning: options.interpretRunning || interpretationActive(),
            isInterpretRunning: options.isInterpretRunning || interpretationActive,
          }),
        },
        completeChat: (chatModel, options) => {
          if (chatModel === multimodalModel && job.stage === "capture") {
            reportStage({ stage: "screen", detail: "核验画面中的概念与图表", progress: Math.max(job.progress, 0.66) });
          }
          return completeChat(chatModel, options);
        },
      },
      onStage: reportStage,
      onDelta: (piece) => {
        if (abort.signal.aborted || !piece) return;
        streamed += piece;
        botMsg.text = streamed;
        if (foreground()) paintBot(botMsg, { session });
      },
    });
    abort.signal.throwIfAborted();
    botMsg.text = result.markdown || streamed;
    Object.assign(botMsg.articleMeta, {
      videoKey: result.videoKey || videoKey,
      title: result.title || title,
      url: result.url || url,
      style: result.style || chosen.style,
      density: result.density || chosen.density,
      durationSec: articleDuration(result.durationSec, durationSec, result.plan?.durationSec),
      warnings: result.warnings,
      captureSummary: result.captureSummary,
      stats: result.stats,
    });
  } catch (error) {
    if (abort.signal.aborted || error?.name === "AbortError") {
      finishReason = "abort";
      clearCancelledMessage();
    } else {
      finishReason = "error";
      failure = `视频转图文失败：${error?.message || error}`;
      botMsg.text = failure;
      botMsg.error = true;
    }
  } finally {
    abort.signal.removeEventListener("abort", clearCancelledMessage);
    delete botMsg.articleMeta.liveStage;
    const durationMs = Math.max(1, Number(result?.stats?.durationMs) || Date.now() - startedAt);
    const inputTokens = finishReason === "stop" ? estimateTokens(`${caps.text} ${title}`) : 0;
    const outputTokens = finishReason === "stop" ? estimateTokens(botMsg.text) : 0;
    botMsg.metrics = {
      durationMs, inputTokens, outputTokens, totalTokens: inputTokens + outputTokens,
      finishReason, endedAt: Date.now(),
    };
    botMsg.traceLog = {
      version: "1.0",
      sessionId,
      timestamp: new Date().toISOString(),
      model: model?.model || "unknown",
      durationMs,
      metrics: botMsg.metrics,
      userPrompt,
      botResponse: botMsg.text,
      trace: [{ name: "视频转图文", ok: finishReason === "stop" }],
      steps: result ? [
        { type: "video_to_article", durationMs, timestamp: Date.now() },
        { type: "capture", channel: result.stats?.captureChannel || "", assetCount: result.stats?.assetCount || 0 },
      ] : [],
      error: failure || undefined,
    };
    maybeUploadTraceToLangfuse(botMsg.traceLog);
    Object.assign(job, {
      status: finishReason === "abort" ? "idle" : finishReason === "error" ? "error" : "done",
      detail: finishReason === "abort" ? "已取消" : failure || `${result?.stats?.assetCount || 0} 张截图`,
      abort: null,
    });
    if (session.abort === abort) {
      session.abort = null;
      session.busy = false;
      session.stopIntent = null;
      setSessionLivePhase(session, "");
    }
    if (foreground()) {
      setSendButton(Boolean(session.busy));
      renderMessages();
    } else {
      markSessionUnread(session, { error: Boolean(botMsg.error) });
    }
    renderContext();
    await persistSessionRecord(session);
  }
}

async function captureTab(tabId) {
  if (!tabId && !state.tab) await refreshTab();
  const id = tabId || state.tab?.id;
  if (!id && state.tab?.windowId == null) {
    pushError("没有可截取的标签");
    return null;
  }
  try {
    return await captureVisible(id, state.windowId);
  } catch (err) {
    pushError("截图失败：" + err.message);
    return null;
  }
}


export {
  VIDEO_ARTICLE_PRESET_KEY,
  readVideoArticlePreset,
  writeVideoArticlePreset,
  readArticleSource,
  stopVideoToArticle,
  startVideoToArticle,
  applyCaptions,
  stopInterpret,
  needAsrSettings,
  startTranscribe,
  startSummarizeVideo,
  toggleOriginalAudio,
  startInterpret,
  canStartInterpret,
  captureTab,
};
