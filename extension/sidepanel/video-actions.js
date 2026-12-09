import { needModelMessage, paintBot, requireModel } from "./agent-loop.js";
import { clearCompactSegments, compactController, interpretController, stopCompactPlayback, stopDubPlayback } from "./compact-player.js";
import { $ } from "./dom.js";
import { isTranscribing, paintVideoSummary, renderContext } from "./media-chrome.js";
import { maybeUploadTraceToLangfuse, pushError, renderMessages } from "./messages.js";
import { messageScroll, settingsPage } from "./panel-refs.js";
import { ensureSessionId, persistSession, persistSessionRecord, setView } from "./session.js";
import { getActiveSession, isSessionActive, markSessionUnread, notifySessionStore } from "./session-store.js";
import { renderSettingsForm } from "./settings-form.js";
import { state } from "./state.js";
import {
  bindMediaSource,
  mediaActionTab,
  packForMedia,
  packForMediaWrite,
  refreshTab,
  releaseMediaSourceIfIdle,
} from "./tab-context.js";
import { transcribeTab, usableTranscript } from "../lib/captions.js";
import { captureTab as captureVisible } from "../lib/chrome.js";
import { syncPackToLibrary, videoIdentity } from "../lib/library.js";
import { estimateTokens } from "../lib/openai.js";
import { loadTimelineArchive } from "../lib/timeline-archive.js";
import { isAsrReady, isModelReady, resolveModel } from "../lib/storage.js";
import { getSharedAudioContext } from "../lib/streaming-audio-player.js";
import { summarizeTranscript } from "../lib/summarize-transcript.js";
import { runVideoToArticle } from "../lib/video-article-pipeline.js";

function applyCaptions(caps) {
  if (!caps) return;
  const capTabId = caps.tabId;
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

async function startTranscribe({ force = false, ownerAbort = null, isolated = false } = {}) {
  const target = (typeof mediaActionTab === "function" ? mediaActionTab() : null) || state.tab;
  if (!target?.id) return null;
  if (isTranscribing()) {
    if (!isolated) state.workAbort?.abort();
    return null;
  }
  // The article job reserves the session first. Its own transcription still has to run.
  if (state.busy && state.abort !== ownerAbort) return null;
  const tab = { ...target };
  const abort = new AbortController();
  if (ownerAbort) {
    const stop = () => abort.abort();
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
        renderContext();
      },
    });
    abort.signal.throwIfAborted();
    applyCaptions({ ...caps, tabId: caps.tabId ?? tab.id });
    state.transcribe = { status: "done" };
    renderContext();
    return caps;
  } catch (err) {
    state.transcribe = err?.name === "AbortError" ? { status: "idle" } : { status: "error", error: err.message || String(err) };
    renderContext();
    return null;
  } finally {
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

async function canStartInterpret(tab) {
  const asrReady = isAsrReady(state.settings.asr);
  if (asrReady && isModelReady(state.settings.text)) return true;
  if (await loadTimelineArchive(tab.url)) return true;
  if (!asrReady) needAsrSettings("按声音同传需要先配置语音转写（ASR）");
  else pushError(needModelMessage("text"));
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

async function startInterpret() {
  try { if (typeof getSharedAudioContext === 'function') getSharedAudioContext(); } catch {}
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
    if (!await canStartInterpret(target)) {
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
      onCaptionsReady: (captions) => {
        const id = captions.tabId ?? target.id;
        const pack = state.tab?.id === id ? state.pack : (state.mediaTab?.id === id ? state.mediaPack : state.pack);
        if (pack?.captionsComplete && captions.complete !== true) return;
        applyCaptions({ ...captions, tabId: id });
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

function stopVideoToArticle() {
  const job = state.videoArticle;
  if (!job || job.status !== "running") return;
  try { job.abort?.abort(); } catch { /* already aborted */ }
}

function completeArticleTranscript(pack, extra) {
  const cues = Array.isArray(pack?.captionsCues) ? pack.captionsCues : extra?.cues;
  return usableTranscript({
    status: pack?.captionsStatus || extra?.status,
    text: pack?.captionsText || extra?.text,
    cues,
    source: pack?.captionsSource || extra?.source,
    complete: pack?.captionsComplete === true || extra?.complete === true,
  });
}

function packBoundToTab(tabId) {
  if (tabId == null) return null;
  if (state.tab?.id === tabId) return state.pack || null;
  if (state.mediaTab?.id === tabId) return state.mediaPack || null;
  return null;
}

function readArticleSource(target) {
  const tab = target || (typeof mediaActionTab === "function" ? mediaActionTab() : null) || state.mediaTab || state.tab || null;
  const tabId = tab?.id ?? null;
  const tabUrl = tab?.url || "";
  const bound = packBoundToTab(tabId) || {};
  const tabKey = tabUrl ? videoIdentity(tabUrl) : "";
  const packKey = bound.url ? videoIdentity(bound.url) : "";
  const sameVideo = !tabKey || !packKey || tabKey === packKey;
  const sourcePack = sameVideo
    ? (bound.url ? bound : { ...bound, url: tabUrl, title: bound.title || tab?.title || "" })
    : { url: tabUrl, title: tab?.title || "" };
  return {
    target: tab,
    tabId,
    sourcePack,
    url: sourcePack.url || tabUrl || "",
    title: sourcePack.title || tab?.title || "",
    sameVideo,
  };
}

function waitUntilTranscriptSettles(abort) {
  if (!isTranscribing()) return Promise.resolve();
  return new Promise((resolve) => {
    const timer = setInterval(() => {
      if (abort.signal.aborted || !isTranscribing()) {
        clearInterval(timer);
        resolve();
      }
    }, 200);
    abort.signal.addEventListener("abort", () => {
      clearInterval(timer);
      resolve();
    }, { once: true });
  });
}

async function startVideoToArticle({ style, density, forceRecapture = false } = {}) {
  if (state.videoArticle?.status === "running") {
    stopVideoToArticle();
    return;
  }
  const session = typeof getActiveSession === "function" ? getActiveSession() : null;
  if (session ? session.busy : state.busy) {
    if ($("media-note")) $("media-note").textContent = "当前对话正在生成回复，请等待完成后再点「一键转图文」";
    return;
  }
  const target = (typeof mediaActionTab === "function" ? mediaActionTab() : null) || state.mediaTab || state.tab;
  const tabId = target?.id ?? null;
  const model = requireModel("text");
  if (!model) {
    const msg = needModelMessage("text");
    state.videoArticle = { status: "error", stage: "transcript", detail: msg, tabId, abort: null };
    renderContext();
    if (state.view !== "chat") setView("chat");
    pushError(msg);
    return;
  }
  const chosen = writeVideoArticlePreset({
    ...(style ? { style } : {}),
    ...(density ? { density } : {}),
  });
  const multimodalCandidate = resolveModel(state.settings, "multimodal");
  const multimodalModel = isModelReady(multimodalCandidate) ? multimodalCandidate : null;
  const abort = new AbortController();
  let locked = false;
  const releaseArticleLock = () => {
    if (!locked) return;
    locked = false;
    if (session) {
      if (session.abort === abort) {
        session.abort = null;
        session.busy = false;
        session.stopIntent = null;
      }
      if (typeof notifySessionStore === "function") notifySessionStore();
    } else if (state.abort === abort) {
      state.busy = false;
      state.abort = null;
      state.stopIntent = null;
    }
  };
  if (state.view !== "chat") setView("chat");
  if (session) {
    session.busy = true;
    session.abort = abort;
    session.stopIntent = null;
    if (typeof notifySessionStore === "function") notifySessionStore();
    locked = true;
  } else {
    state.busy = true;
    state.abort = abort;
    locked = true;
  }
  state.videoArticle = {
    status: "running",
    stage: "transcript",
    detail: "正在获取字幕",
    label: "字幕",
    abort,
    style: chosen.style,
    density: chosen.density,
    tabId,
  };
  renderContext();

  const userPrompt = "把当前视频写成带关键帧截图的图文文章。";
  const foreground = () => !session || typeof isSessionActive !== "function" || isSessionActive(session);
  const messages = session ? session.messages : state.messages;
  let botMsg = null;
  let videoKey = "";
  let title = target?.title || "";
  let url = target?.url || "";
  let traceSessionId = session ? (session.id || state.sessionId) : state.sessionId;
  let failedMessage = "";
  const sumStart = Date.now();
  try {
    let sourcePack = readArticleSource(target).sourcePack;
    let caps = completeArticleTranscript(sourcePack);
    if (!caps?.complete || !caps.text) caps = null;
    if (!caps?.text) {
      let extracted = null;
      if (isTranscribing()) {
        await waitUntilTranscriptSettles(abort);
      } else {
        if (state.videoArticle) state.videoArticle.ownsTranscript = true;
        try {
          extracted = await startTranscribe({ ownerAbort: abort, isolated: true });
        } finally {
          if (state.videoArticle) state.videoArticle.ownsTranscript = false;
        }
      }
      if (abort.signal.aborted || state.videoArticle?.abort !== abort) return;
      const refreshedSource = readArticleSource(target);
      if (refreshedSource.sameVideo) {
        sourcePack = refreshedSource.sourcePack;
      } else if (extracted?.text) {
        sourcePack = {
          url: target?.url || "",
          title: target?.title || "",
          captionsStatus: extracted.status,
          captionsText: extracted.text,
          captionsCues: extracted.cues,
          captionsSource: extracted.source,
          captionsComplete: extracted.complete === true,
        };
      } else {
        sourcePack = refreshedSource.sourcePack;
      }
      const refreshed = completeArticleTranscript(sourcePack, extracted);
      caps = refreshed?.complete && refreshed.text ? refreshed : null;
      if (caps && sourcePack?.captionsComplete === true && Array.isArray(sourcePack.captionsCues)) {
        caps = { ...caps, cues: sourcePack.captionsCues, text: sourcePack.captionsText || caps.text };
      }
    }
    if (abort.signal.aborted || state.videoArticle?.abort !== abort) return;
    if (!caps?.text) {
      failedMessage = state.transcribe?.error || "没有可转成图文的完整文稿。请配置 ASR 并启动本机媒体服务，或确认视频包含字幕。";
      pushError(failedMessage);
      return;
    }

    const cues = sourcePack?.captionsComplete === true && Array.isArray(sourcePack.captionsCues)
      ? sourcePack.captionsCues
      : (Array.isArray(caps.cues) ? caps.cues : []);
    url = sourcePack?.url || target?.url || "";
    title = sourcePack?.title || target?.title || "";
    videoKey = videoIdentity(url);
    const mediaUrl = sourcePack?.video?.mediaUrl || sourcePack?.video?.currentSrc || sourcePack?.video?.src || sourcePack?.mediaUrl || "";
    const durationSec = Number(sourcePack?.video?.duration);
    const interpretRunning = Boolean(tabId && interpretController.isRunning(tabId));
    if (session && !session.id && typeof ensureSessionId === "function") ensureSessionId(session);
    traceSessionId = session ? (session.id || state.sessionId) : state.sessionId;
    state.videoArticle = {
      ...state.videoArticle,
      videoKey,
      title,
      url,
      style: chosen.style,
      density: chosen.density,
    };

    if (session) {
      if (session.abort && session.abort !== abort) {
        locked = false;
        if (state.videoArticle?.abort === abort) {
          state.videoArticle = { status: "idle", stage: "transcript", detail: "会话已在回答", tabId, abort: null };
          renderContext();
        }
        return;
      }
      session.busy = true;
      session.abort = abort;
      session.stopIntent = null;
      if (typeof notifySessionStore === "function") notifySessionStore();
    } else {
      state.busy = true;
      state.abort = abort;
    }
    locked = true;
    if (foreground() && typeof messageScroll !== "undefined") messageScroll?.reset();
    messages.push({ role: "user", text: userPrompt });
    botMsg = {
      role: "bot",
      text: "正在获取字幕并规划图文…",
      trace: [],
      sourceTitle: title,
      articleMeta: { videoKey, title, url, style: chosen.style, density: chosen.density, tabId },
    };
    messages.push(botMsg);
    if (foreground() && $("btn-send")) {
      $("btn-send").textContent = "■";
      $("btn-send").title = "停止";
    }
    if (foreground()) renderMessages();
    renderContext();
    let streamed = "";
    const result = await runVideoToArticle({
      tabId,
      url,
      mediaUrl,
      title,
      durationSec: Number.isFinite(durationSec) ? durationSec : undefined,
      cues,
      sourcePack,
      settings: state.settings,
      model,
      multimodalModel,
      style: chosen.style,
      density: chosen.density,
      sessionId: traceSessionId,
      interpretRunning,
      forceRecapture: forceRecapture === true,
      signal: abort.signal,
      onStage: (info) => {
        if (state.videoArticle?.abort !== abort) return;
        state.videoArticle = {
          ...state.videoArticle,
          status: "running",
          stage: info?.stage || state.videoArticle.stage,
          detail: info?.detail || info?.label || state.videoArticle.detail || "",
          label: info?.label || state.videoArticle.label || "",
          progress: info?.progress,
        };
        renderContext();
      },
      onDelta: (piece) => {
        const text = String(piece ?? "");
        if (!text) return;
        streamed += text;
        botMsg.text = streamed;
        paintBot(botMsg, session ? { session } : undefined);
      },
    });
    botMsg.text = result?.markdown || streamed || botMsg.text;
    botMsg.articleMeta = {
      videoKey: result?.videoKey || videoKey,
      title: result?.title || title,
      url: result?.url || url,
      style: result?.style || chosen.style,
      density: result?.density || chosen.density,
      tabId,
    };
    const durMs = Math.max(1, Number(result?.stats?.durationMs) || (Date.now() - sumStart));
    const inTok = estimateTokens(`${caps.text || ""} ${title || ""}`);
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
      userPrompt,
      botResponse: botMsg.text,
      trace: [{ name: "视频转图文", ok: true }],
      steps: [
        { type: "video_to_article", durationMs: durMs, timestamp: Date.now() },
        { type: "capture", channel: result?.stats?.captureChannel || "", assetCount: result?.stats?.assetCount || 0 },
      ],
    };
    if (typeof maybeUploadTraceToLangfuse === "function") maybeUploadTraceToLangfuse(botMsg.traceLog);
    if (state.videoArticle?.abort === abort) {
      state.videoArticle = {
        ...state.videoArticle,
        status: "running",
        stage: "done",
        detail: result?.stats ? `${result.stats.assetCount || 0} 张截图` : "已完成",
      };
    }
    if (foreground()) renderMessages();
  } catch (error) {
    const aborted = error?.name === "AbortError" || abort.signal.aborted;
    const durMs = Math.max(1, Date.now() - sumStart);
    if (!aborted) failedMessage = `视频转图文失败：${error?.message || error}`;
    if (botMsg) {
      botMsg.text = aborted ? VIDEO_ARTICLE_CANCELLED : failedMessage;
      botMsg.error = !aborted;
      botMsg.metrics = {
        durationMs: durMs,
        inputTokens: 0,
        outputTokens: 0,
        totalTokens: 0,
        finishReason: aborted ? "abort" : "error",
        endedAt: Date.now(),
      };
      botMsg.traceLog = {
        version: "1.0",
        sessionId: traceSessionId,
        timestamp: new Date().toISOString(),
        model: model?.model || "unknown",
        durationMs: durMs,
        metrics: botMsg.metrics,
        userPrompt,
        botResponse: botMsg.text,
        trace: [{ name: "视频转图文", ok: false }],
        steps: [],
        error: aborted ? undefined : (error?.message || String(error)),
      };
      if (typeof maybeUploadTraceToLangfuse === "function") maybeUploadTraceToLangfuse(botMsg.traceLog);
    } else if (!aborted) {
      pushError(failedMessage);
    }
  } finally {
    releaseArticleLock();
    if (state.videoArticle?.abort === abort) {
      const aborted = abort.signal.aborted || botMsg?.metrics?.finishReason === "abort";
      const errored = !aborted && (Boolean(botMsg?.error) || Boolean(failedMessage));
      state.videoArticle = {
        status: aborted ? "idle" : (errored ? "error" : "done"),
        stage: aborted ? state.videoArticle.stage : (errored ? state.videoArticle.stage : "done"),
        detail: aborted ? "已取消" : (errored ? (failedMessage || state.videoArticle.detail || "生成失败") : (state.videoArticle.detail || "")),
        style: chosen.style,
        density: chosen.density,
        videoKey,
        title,
        url,
        tabId,
        abort: null,
      };
    }
    if (botMsg) {
      if (foreground() && $("btn-send")) {
        $("btn-send").textContent = "↑";
        $("btn-send").title = "发送（Enter）";
      }
      if (foreground()) renderMessages();
      else if (session && typeof isSessionActive === "function" && !isSessionActive(session) && typeof markSessionUnread === "function") {
        markSessionUnread(session, { error: Boolean(botMsg?.error) });
      }
    }
    renderContext();
    if (botMsg) {
      if (session && typeof persistSessionRecord === "function") await persistSessionRecord(session);
      else await persistSession();
    }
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
