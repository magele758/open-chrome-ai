import "./panel-log.js";
import { bindWindowMail } from "./window-mail.js";
import { allowCurrentSite, renderAllowCurrentSite } from "./allow-current-site.js";
import { bindDubQueue } from "./dub-queue-ui.js";
import { bindMxApprovalPanel } from "./mx-approval-panel.js";
import { createAgentGatewayPanel } from "./agent-gateway-panel.js";
import { lastUserAskedForSkill, resumeInterruptedRun, sendPrompt, stopActiveSession, stopAllSessions } from "./agent-loop.js";
import {
  closeClipModal,
  sendClipToLearning,
  closeClipViewModal,
  dismissRecallBanner,
  openClipModal,
  openClipViewModal,
  submitClipModal,
} from "./clippings-ui.js";
import {
  changeCompactRate,
  clearCurrentDubbingCache,
  closeCompactPlayer,
  compactController,
  downloadCompactAudio,
  generateFullCompactAudio,
  getCompactDuration,
  interpretController,
  regenerateCurrentDubbing,
  seekCompactPlayback,
  stopDubPlayback,
  toggleCompactPlayback,
  toggleDubPlayback,
} from "./compact-player.js";
import { bindComposer, consumePending, getVoiceReply, renderAttach, stopVoiceSession, syncVoiceControls } from "./composer.js";
import { $, on } from "./dom.js";
import {
  exportAll,
  flashStatus,
  importAllToLibrary,
  importCurrentToLibrary,
  openHistoryView,
  readHistorySortMode,
  renderHistory,
  setHistorySortMode,
  syncHistSortControls,
} from "./history.js";
import { updateHitlBadge } from "./hitl-ui.js";
import { hubPanel } from "./hub-panel.js";
import { paintLibraryStatus, refreshLibraryStatus } from "./library-ui.js";
import {
  applyMediaLayout,
  backToVideoTab,
  citeTranscript,
  citeVideoSummary,
  onComposerChipAction,
  renderComposerChip,
  renderMediaChrome,
  renderContext,
  renderVideoArticleChrome,
  toggleMiniPlayback,
  toggleVideoPicker,
} from "./media-chrome.js";
import { createMessageScroll } from "./message-scroll.js";
import { pushError, renderMessages, renderSkills } from "./messages.js";
import {
  applyUiFont,
  readUiPref,
  renderModelLine,
  setModelLineMeta,
  skillsOn,
  syncComposerHints,
  syncSkillFolderControls,
  writeUiPref,
} from "./model-line.js";
import { copyText, nativeInstallCommand, paintNativeHostStatus, refreshNativeHost } from "./native-host-ui.js";
import { bindPanicStop } from "./panic-stop.js";
import { bindMessageScroll, bindSettingsPage, messageScroll, settingsPage } from "./panel-refs.js";
import { initReviewView } from "./review-view.js";
import { bindSavedGroupsPanel } from "./saved-groups-ui.js";
import { bindStorageSettingsUi } from "./storage-settings-ui.js";
import {
  abortAllSessionsSideChats,
  applySession,
  downloadText,
  openSessionRecord,
  persistAllSessions,
  persistSession,
  resolveWindowId,
  setView,
  startNewSession,
  switchToSlot,
} from "./session.js";
import { getSessionById, hasAnyBusySession, listOpenSessions, subscribeSessionStore } from "./session-store.js";
import { initSessionTabs } from "./session-tabs.js";
import { initOriginPacerBar } from "./origin-pacer-bar.js";
import { initUtilityDock } from "./utility-dock.js";
import { renderSettingsForm, refreshTtsRefLabel } from "./settings-form.js";
import { createSettingsPage } from "./settings-page.js";
import { initSideChat } from "./sidechat-ui.js";
import { applyFolderPathsFromInputs, paintSkillFolderStatus } from "./skill-folder-ui.js";
import {
  clearSkillsCache,
  ensureSkillsMeta,
  hideSlashMenu,
  hydrateSkillFolderStatus,
  renderShortcutList,
  slash,
} from "./slash-menu.js";
import { state } from "./state.js";
import { bindPinnedTab as bindPinnedTabContext, clearPinnedTab as clearPinnedTabContext, pickTargetTab, refreshTab as refreshTabContext } from "./tab-context.js";
import { applyUiTheme, bindThemeEditor } from "./theme.js";
import { delegatePanel, trustPanel } from "./trust-runtime.js";
import { bindWorkflowCatalog } from "./workflow-catalog.js";
import { bindWorkflowShortcuts, renderWorkflowShortcuts } from "./workflow-shortcuts.js";
import { bindTemuListingPanel } from "./temu-listing-panel.js";
import { bindTemuSellerOperationsPanel } from "../flows/temu/seller-operations/panel.js";
import { bindProductCapturePanel } from "./product-capture-panel.js";
import { bindSheinListingPanel } from "../flows/shein/product-listing/sidepanel/listing-panel.js";
import { bindSunoMusicPanel } from "../flows/suno/music-creation/panel.js";
import { replaySheinListing } from "../flows/shein/product-listing/runtime.js";
import { bindShopeeMarketingPanel } from "../flows/shopee/marketing-panel.js";
import { bindPtcFlow } from "../flows/shopee/product-listing/sidepanel/flow-ui.js";
import { skillCommandText } from "../lib/slash.js";
import {
  captureTab,
  readVideoArticlePreset,
  startInterpret,
  startSummarizeVideo,
  startTranscribe,
  startVideoToArticle,
  stopVideoToArticle,
  toggleOriginalAudio,
  writeVideoArticlePreset,
} from "./video-actions.js";
import { revokeAllArticleObjectUrls } from "./video-article-cards.js";
import { ACTIVITY_KEY, clearActivity, readActivity } from "../lib/agent/inbox-activity.js";
import { isResumableRun } from "../lib/agent/context.js";
import { DELEGATE_STORAGE_KEY } from "../lib/agent/delegate.js";
import { APPROVAL_STORAGE_KEY } from "../lib/agent/trust/approval-queue.js";
import { PANIC_STOP_BROADCAST_MSG, attachContentPanicStop, detachContentPanicStop } from "../lib/agent/content-panic-stop.js";
import { markVisualGuideCleared } from "../lib/agent/visual-guide.js";
import { cleanExpiredMediaArchives } from "../lib/audio-composer.js";
import { runStorageMigrationOnce } from "../lib/storage-maintenance.js";
import { injectVideo } from "../lib/chrome.js";
import { debugLog, exportDebugLogFresh, flushDebugLog, setDebugLogContext } from "../lib/debug-log.js";
import { InterpretState } from "../lib/interpret-controller.js";
import { SYNC_APPLIED_MSG, SYNC_NOW_MSG, SYNC_STATUS_MSG } from "../lib/interpret-sync.js";
import { testLangfuseConnection } from "../lib/langfuse.js";
import { clearSavedHandle, pickLibraryFolder, setLibraryPath, syncPackToLibrary } from "../lib/library.js";
import { initMarkdown } from "../lib/markdown.js";
import { formatTime } from "../lib/prompts.js";
import { FOCUS_SESSION_MSG } from "../lib/panel-sender.js";
import { loadActiveSession, loadSession, openSessionInWindow } from "../lib/sessions.js";
import {
  FULLTAB_HANDOFF_KEY,
  SURFACE_REGISTRY_KEY,
  applySurfaceAttributes,
  createSurfaceCoordinator,
  detectSurfaceMode,
  readFocusRailPref,
  writeFocusRailPref,
} from "./surface-mode.js";
import {
  createFocusSidebar,
  createPagePicker,
  openInFullTab,
  renderSurfaceConflictBar,
} from "./focus-sidebar.js";
import { clearSkillFolderHandle, pickSkillFolder, setSkillFolderPath, skillFolderStatus } from "../lib/skill-folder.js";
import {
  applyOptionalLocalSettings,
  defaultSettings,
  isModelReady,
  loadSettings,
  modifySettings,
  normalizeDuplexSettings,
  normalizeSettings,
  normalizeVoiceSettings,
  resolveModel,
} from "../lib/storage.js";
import { getSharedAudioContext } from "../lib/streaming-audio-player.js";
import { abortRecording } from "../lib/tab-audio.js";

let focusSidebar = null;
let pagePicker = null;
let windowMailUi = null;
let focusHandoffChain = Promise.resolve();
let escInjectedTabId = null;

function isAnyInterpretRunning() {
  return Boolean(
    interpretController.isRunning?.()
    || interpretController.fsmState === InterpretState.RUNNING
    || compactController.isRunning?.()
    || compactController.fsmState === InterpretState.RUNNING
  );
}

function syncContentPanicStop(nextTabId = state.tab?.id) {
  const want = state.settings?.duplex?.escPageInject === true;
  const validNext = Number.isInteger(nextTabId) && nextTabId >= 0 ? nextTabId : null;
  if (!want) {
    if (escInjectedTabId != null) {
      const oldTab = escInjectedTabId;
      escInjectedTabId = null;
      detachContentPanicStop(oldTab).catch(() => {});
    }
    return;
  }
  if (escInjectedTabId != null && escInjectedTabId !== validNext) {
    const oldTab = escInjectedTabId;
    escInjectedTabId = null;
    detachContentPanicStop(oldTab).catch(() => {});
  }
  if (validNext != null && escInjectedTabId !== validNext) {
    escInjectedTabId = validNext;
    attachContentPanicStop(validNext).catch(() => {
      if (escInjectedTabId === validNext) escInjectedTabId = null;
    });
  }
}

function handoffTargetId(handoff) {
  const raw = handoff?.targetTabId ?? handoff?.tabId;
  const id = Number(raw);
  return raw == null || raw === "" || !Number.isInteger(id) ? null : id;
}

function shouldYieldExternalPromptSync() {
  if (state.surfaceMode !== "tab") return false;
  const coord = state.surfaceCoordinator;
  if (!coord) return false;
  if (typeof coord.hasPeerSidepanelSync === "function") {
    try { return Boolean(coord.hasPeerSidepanelSync(state.windowId)); } catch { /* cached peer flag below */ }
  }
  return state.hasPeerSidepanel === true;
}

async function refreshPeerCache() {
  const coord = state.surfaceCoordinator;
  if (!coord || state.surfaceMode !== "tab") {
    state.hasPeerSidepanel = false;
    return;
  }
  try {
    if (typeof coord.hasPeerSidepanelSync === "function") {
      state.hasPeerSidepanel = Boolean(coord.hasPeerSidepanelSync(state.windowId));
      return;
    }
    if (typeof coord.shouldHandleExternalPrompt === "function") {
      state.hasPeerSidepanel = (await coord.shouldHandleExternalPrompt(state.windowId)) === false;
      return;
    }
    if (typeof coord.hasActiveSidepanelInWindow === "function") {
      state.hasPeerSidepanel = Boolean(await coord.hasActiveSidepanelInWindow(state.windowId));
    }
  } catch {
    state.hasPeerSidepanel = false;
  }
}

function paintSurfaceConflict(conflict) {
  renderSurfaceConflictBar($("surface-conflict-bar"), conflict, {
    onStartNewSession: () => {
      startNewSession({ forceNew: true }).catch((err) => flashStatus(err?.message || String(err), false));
    },
  });
}

async function clearPinnedTab() {
  await clearPinnedTabContext();
  renderWorkflowShortcuts(state.tab);
  pagePicker?.refresh?.().catch?.(() => {});
}

async function bindPinnedTab(tabId) {
  await bindPinnedTabContext(tabId);
  renderWorkflowShortcuts(state.tab);
  pagePicker?.refresh?.().catch?.(() => {});
}

async function refreshTab() {
  try {
    await refreshTabContext();
  } finally {
    renderWorkflowShortcuts(state.tab);
  }
}

async function openHistoryFromRail(summary) {
  const id = summary?.id;
  if (!id) return;
  const existing = getSessionById(id);
  if (existing) {
    await switchToSlot(existing.slotId);
    setView("chat");
    return;
  }
  const opened = await openSessionInWindow(id, state.windowId ?? await resolveWindowId());
  if (!opened) {
    flashStatus("找不到这条对话", false);
    return;
  }
  await openSessionRecord(opened);
  setView("chat");
}

async function focusHandoffSession(handoff) {
  if (state.surfaceMode !== "tab") return;
  const sessionId = String(handoff?.sessionId || "");
  if (!sessionId) return;
  const target = handoffTargetId(handoff);
  if (target != null && state.surfaceTabId != null && target !== state.surfaceTabId) return;
  const session = await loadSession(sessionId);
  if (!session) return;
  try {
    await openSessionRecord(session);
  } catch (err) {
    flashStatus(err?.message || String(err), false);
    return;
  }
  setView("chat");
  const coord = state.surfaceCoordinator;
  if (typeof coord?.updateActiveSession === "function") {
    Promise.resolve(coord.updateActiveSession(state.sessionId || "")).catch(() => {});
  }
}

function queueFocusHandoff(handoff) {
  focusHandoffChain = focusHandoffChain.then(() => focusHandoffSession(handoff)).catch((err) => {
    console.warn("[pagelens] focus handoff", err);
  });
  return focusHandoffChain;
}

async function openFullTabFromSidepanel() {
  if (state.surfaceMode === "tab") return;
  let result;
  try {
    result = await openInFullTab({
      persistCurrent: () => persistAllSessions(),
      getActiveSessionId: () => state.sessionId || "",
      getWindowId: () => state.windowId,
      getSourceTabId: () => (state.share && Number.isInteger(state.tab?.id) ? state.tab.id : null),
      hasBusySessions: () => hasAnyBusySession(),
    });
  } catch (err) {
    flashStatus(err?.message || "打开独立标签页失败", false);
    return;
  }
  if (!result?.ok) {
    flashStatus("暂时无法打开独立标签页", false);
    return;
  }
  if (result.closedSidepanel === false) {
    flashStatus("已在独立标签页打开；当前侧栏仍有后台任务运行", true);
  }
}

function initFocusUi() {
  const pickerWrap = document.querySelector(".page-picker-wrap");
  if (state.surfaceMode !== "tab") {
    if (pickerWrap) pickerWrap.hidden = true;
    return;
  }
  if (pickerWrap) pickerWrap.hidden = false;
  focusSidebar = createFocusSidebar({
    sidebar: $("focus-sidebar"),
    backdrop: $("focus-rail-backdrop"),
    toggleBtn: $("btn-focus-rail-toggle"),
    newBtn: $("btn-focus-new"),
    searchInput: $("focus-rail-search"),
    openSection: $("focus-rail-open-section"),
    openList: $("focus-rail-open-list"),
    historyList: $("focus-rail-history-list"),
    countEl: $("focus-rail-count"),
    historyBtn: $("btn-focus-history"),
    onOpenSlot: (slotId) => {
      switchToSlot(slotId).catch((err) => flashStatus(err?.message || String(err), false));
    },
    onOpenHistorySession: (summary) => {
      openHistoryFromRail(summary).catch((err) => flashStatus(err?.message || String(err), false));
    },
    onNewSession: () => {
      startNewSession().catch((err) => flashStatus(err?.message || String(err), false));
    },
    onOpenAllHistory: () => {
      openHistoryView().catch((err) => flashStatus(err?.message || String(err), false));
    },
    onToggle: (open) => {
      state.focusRailOpen = open;
      try { writeFocusRailPref(open); } catch { /* preference is best-effort */ }
    },
  });
  focusSidebar.setOpen(state.focusRailOpen !== false);
  focusSidebar.refresh().catch(() => {});
  pagePicker = createPagePicker({
    button: $("btn-pick-page"),
    menu: $("page-picker-menu"),
    getSelectedTabId: () => state.pinnedTabId,
    getSelfTabId: () => state.surfaceTabId,
    getCurrentWindowId: () => state.windowId,
    onSelectTab: (tabId) => {
      bindPinnedTab(tabId).catch((err) => flashStatus(err?.message || String(err), false));
    },
    onClearTab: () => {
      clearPinnedTab().catch((err) => flashStatus(err?.message || String(err), false));
    },
  });
}

async function initSurfaceMode() {
  let surface = { mode: "sidepanel", tabId: null, params: {} };
  try {
    const detected = await detectSurfaceMode();
    if (detected && (detected.mode === "tab" || detected.mode === "sidepanel")) surface = detected;
  } catch (err) {
    console.warn("[pagelens] surface", err);
  }
  state.surfaceMode = surface.mode === "tab" ? "tab" : "sidepanel";
  state.surfaceTabId = Number.isInteger(surface.tabId) ? surface.tabId : null;
  state.surfaceParams = surface.params || {};
  state.pinnedTabId = null;
  state.hasPeerSidepanel = false;
  try {
    if (state.surfaceMode === "tab") {
      state.share = false;
      state.focusRailOpen = readFocusRailPref() !== false;
      applySurfaceAttributes({ mode: "tab", railOpen: state.focusRailOpen });
    } else {
      state.share = true;
      state.focusRailOpen = false;
      applySurfaceAttributes({ mode: "sidepanel" });
    }
  } catch (err) {
    console.warn("[pagelens] surface attributes", err);
    if (state.surfaceMode !== "tab") state.share = true;
  }
  try {
    state.surfaceCoordinator = createSurfaceCoordinator({
      mode: state.surfaceMode,
      windowId: state.windowId,
      tabId: state.surfaceTabId,
      onConflictChange: (conflict) => {
        paintSurfaceConflict(conflict);
        refreshPeerCache().catch(() => {});
      },
    });
    await state.surfaceCoordinator.register(state.sessionId || "");
    if (typeof state.surfaceCoordinator.findSessionConflict === "function") {
      paintSurfaceConflict(await state.surfaceCoordinator.findSessionConflict(state.sessionId || ""));
    }
    await refreshPeerCache();
  } catch (err) {
    console.warn("[pagelens] surface coordinator", err);
  }
  if (!state.surfaceStoreBound) {
    state.surfaceStoreBound = true;
    subscribeSessionStore(() => {
      const coord = state.surfaceCoordinator;
      if (!coord || typeof coord.updateActiveSession !== "function") return;
      Promise.resolve(coord.updateActiveSession(state.sessionId || "")).catch(() => {});
    });
  }
}

async function runExternalPrompt(id, prompt, signal) {
  const t0 = Date.now();
  let payload;
  try {
    await refreshTab().catch(() => {});
    const before = state.messages.length;
    signal.throwIfAborted();
    await sendPrompt(prompt, { signal });
    const bot = state.messages.slice(before).reverse().find((m) => m.role === "bot");
    const aborted = bot?.metrics?.finishReason === "abort";
    const steps = (bot?.trace || [])
      .filter((t) => t.kind === "tool")
      .map((t) => ({ name: t.name, ok: t.ok !== false, preview: String(t.preview || "").slice(0, 200) }));
    payload = {
      ok: Boolean(bot) && !bot.error && !aborted,
      summary: bot?.text || "",
      steps,
      error: !bot ? "Agent 没有产生回复" : aborted ? "任务被中止" : bot.error ? bot.text : "",
      code: aborted ? "ABORTED" : bot?.error ? "AGENT_FAILED" : "",
    };
  } catch (err) {
    payload = { ok: false, summary: "", steps: [], error: err?.message || String(err), code: "AGENT_FAILED" };
  }
  await chrome.runtime
    .sendMessage({ type: "pl.agentPrompt.done", id, ms: Date.now() - t0, ...payload })
    .catch(() => {});
}

function bindExternalPromptBridge() {
  let externalRun = null;
  chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
    if (sender?.id !== chrome.runtime.id || state.windowId == null || msg?.windowId !== state.windowId) return false;
    if ((msg?.type === "pl.agentPrompt.ping" || msg?.type === "pl.agentPrompt.run") && shouldYieldExternalPromptSync()) return false;
    if (msg?.type === "pl.agentPrompt.ping") {
      sendResponse({ ok: true, busy: hasAnyBusySession() || externalRun != null, windowId: state.windowId });
      return false;
    }
    if (msg?.type === "pl.agentPrompt.run") {
      if (hasAnyBusySession() || externalRun != null) {
        sendResponse({ ok: false, code: "AGENT_BUSY", error: "侧栏 Agent 正在执行其他任务" });
        return false;
      }
      sendResponse({ ok: true });
      externalRun = { id: String(msg.id), controller: new AbortController() };
      runExternalPrompt(externalRun.id, String(msg.prompt || ""), externalRun.controller.signal).finally(() => { externalRun = null; });
      return false;
    }
    if (msg?.type === "pl.agentPrompt.cancel" && externalRun && externalRun.id === msg.id) {
      externalRun.controller.abort();
      sendResponse({ ok: true });
      return false;
    }
    return false;
  });
}

async function paintInboxActivity() {
  const box = $("inbox-activity-list");
  if (!box) return;
  const list = await readActivity().catch(() => []);
  box.replaceChildren();
  if (!list.length) {
    box.textContent = "暂无记录";
    return;
  }
  for (const item of list) {
    const row = document.createElement("div");
    const time = new Date(item.startedAt).toLocaleTimeString();
    const name = item.tool ? `${item.action}/${item.tool}` : item.action;
    row.textContent = `${item.ok ? "✓" : "✗"} ${time} ${name} ${item.ms}ms${item.error ? ` — ${item.error}` : ""}`;
    box.append(row);
  }
}

function isPanicOverlayOpen() {
  const hitlModal = $("hitl-modal");
  if (hitlModal && !hitlModal.classList.contains("hidden")) return true;
  const clipModal = $("clip-modal");
  if (clipModal && !clipModal.classList.contains("hidden")) return true;
  const clipViewModal = $("clip-view-modal");
  if (clipViewModal && !clipViewModal.classList.contains("hidden")) return true;
  const slashMenu = $("slash-menu");
  if (slash?.open || (slashMenu && !slashMenu.classList.contains("hidden"))) return true;
  const articlePopover = $("video-article-popover");
  if (articlePopover && !articlePopover.hidden && !articlePopover.classList.contains("hidden")) return true;
  const pagePickerMenu = $("page-picker-menu");
  if (pagePickerMenu && !pagePickerMenu.hidden && !pagePickerMenu.classList.contains("hidden")) return true;
  const sgDialog = $("sg-dialog");
  if (sgDialog && Boolean(sgDialog.open)) return true;
  const catalogDialog = $("workflow-catalog-dialog");
  if (catalogDialog && Boolean(catalogDialog.open)) return true;
  const hubTargetChip = $("hub-target-chip");
  if (hubTargetChip && !hubTargetChip.classList.contains("hidden")) return true;
  return Boolean(document.querySelector?.(".dock-panel[open]:not(.is-pinned)"));
}

function wire() {
  if (!settingsPage) bindSettingsPage(createSettingsPage({
    root: $("view-settings"),
    getSettings: () => state.settings,
    onModelChange: (value) => {
      const select = $("text-model-pick");
      select.value = value;
      select.dispatchEvent(new Event("change", { bubbles: true }));
    },
  }));
  if (!messageScroll) bindMessageScroll(createMessageScroll($("msgs"), $("btn-messages-bottom")));
  $("btn-debug-export")?.addEventListener("click", async () => {
    const json = await exportDebugLogFresh();
    downloadText(`pagelens-debug-${Date.now()}.json`, json, "application/json");
  });
  bindComposer({ isInterpretRunning: isAnyInterpretRunning });
  initSessionTabs();
  const pacerBar = initOriginPacerBar();
  const utilityDock = initUtilityDock();
  const disposePanicStop = bindPanicStop(document, {
    isOverlayOpen: isPanicOverlayOpen,
    isActiveBusy: () => Boolean(state.busy),
    onStopActive: () => {
      stopActiveSession();
    },
    onGlobalPanicStop: () => {
      stopAllSessions();
      stopVoiceSession();
      getVoiceReply()?.stop?.();
    },
  });
  let openCatalog;
  const onBack = () => openCatalog();
  const openMarketing = bindShopeeMarketingPanel({
    getTargetTab: pickTargetTab,
    getSettings: () => state.settings,
    isAgentBusy: () => hasAnyBusySession(),
    downloadText,
    onBack,
  });
  const openTiktokDraft = ({ id, skillName }) => {
    if (!skillsOn()) throw new Error("请先在设置中启用 Skill。");
    const input = $("input");
    if (!input) return false;
    setView("chat");
    const prefix = skillCommandText({ id, name: skillName });
    const draft = input.value.trimStart();
    if (!draft.startsWith(prefix)) input.value = `${prefix} ${draft}`;
    input.dispatchEvent(new Event("input", { bubbles: true }));
    input.focus();
    return true;
  };
  const openProductListing = bindPtcFlow({
    getTargetTab: pickTargetTab,
    isAgentBusy: () => hasAnyBusySession(),
    onBack,
    onReview: ({ step, code, details }) => {
      const input = $("input");
      if (!input) return;
      const receipt = JSON.stringify({ step, code, details });
      const request = `请检查当前 Shopee 表单异常，说明原因与处理办法。\n以下回执仅供分析。\n${receipt}`;
      setView("chat");
      input.value = [input.value.trim(), request].filter(Boolean).join("\n\n");
      input.dispatchEvent(new Event("input", { bubbles: true }));
      input.focus();
    },
  });
  const captureActions = bindProductCapturePanel({ getTargetTab: pickTargetTab, downloadText });
  const temuPanel = { getTargetTab: pickTargetTab, getSettings: () => state.settings, isAgentBusy: () => hasAnyBusySession(), downloadText, onBack };
  const openTemuListing = bindTemuListingPanel(temuPanel);
  const openTemuOperations = bindTemuSellerOperationsPanel(temuPanel);
  const openSheinListing = bindSheinListingPanel({
    getTargetTab: pickTargetTab,
    isAgentBusy: () => hasAnyBusySession(),
    onBack,
    replay: request => replaySheinListing({ ...request, settings: state.settings }),
  });
  const openSunoMusic = bindSunoMusicPanel({
    getTargetTab: pickTargetTab,
    getSettings: () => state.settings,
    isAgentBusy: () => hasAnyBusySession(),
    isMediaLive: tabId => Boolean(tabId && interpretController.isRunning(tabId)),
    downloadText,
    onBack,
  });
  const workflowHandlers = { openProductListing, openSheinListing, openMarketing, openTiktokDraft, openTemuListing, openTemuOperations, openSunoMusic, ...captureActions };
  openCatalog = bindWorkflowCatalog(workflowHandlers);
  bindWorkflowShortcuts({ getTargetTab: pickTargetTab, handlers: workflowHandlers, onTabAccess: refreshTab });
  try {
  on("btn-settings", "click", () => {
    if (state.view === "settings") {
      setView("chat");
      return;
    }
    renderSettingsForm();
    setView("settings");
  });
  on("btn-media-toggle", "click", () => {
    state.mediaExpanded = !state.mediaExpanded;
    writeUiPref("mediaExpanded", state.mediaExpanded);
    applyMediaLayout();
    renderMediaChrome();
  });
  on("btn-media-tools", "click", () => {
    state.toolsExpanded = !state.toolsExpanded;
    writeUiPref("toolsExpanded", state.toolsExpanded);
    applyMediaLayout();
  });
  on("btn-tasks-toggle", "click", () => {
    state.tasksExpanded = !state.tasksExpanded;
    writeUiPref("tasksExpanded", state.tasksExpanded);
    applyMediaLayout();
  });
  on("btn-media-mini-pause", "click", () => toggleMiniPlayback());
  on("btn-dock-media-pause", "click", () => toggleMiniPlayback());
  on("btn-media-empty-queue", "click", () => utilityDock?.setDubTab?.("queue"));
  on("btn-media-empty-pick", "click", () => {
    utilityDock?.close?.("dub-queue");
    // The picker lives under the chat composer; it is invisible from other views.
    if (state.view !== "chat") setView("chat");
    document.dispatchEvent(new CustomEvent("pagelens:open-page-picker"));
  });
  on("btn-back-video", "click", () => backToVideoTab());
  on("btn-cite-transcript", "click", () => citeTranscript());
  on("btn-clear-ref", "click", () => onComposerChipAction());
  on("btn-video-summary-cite", "click", () => citeVideoSummary());
  on("btn-video-summary-close", "click", () => {
    $("video-summary-result")?.classList.add("hidden");
  });
  on("btn-video-summary-clip", "click", () => {
    if (!state.videoSummary?.text) return;
    openClipModal({ role: "bot", text: state.videoSummary.text, metrics: state.videoSummary.metrics });
  });
  on("btn-add-video", "click", () => toggleVideoPicker());
  on("btn-download-audio", "click", () => downloadCompactAudio());
  on("btn-back", "click", async () => {
    try {
      const pathErrors = await applyFolderPathsFromInputs();
      if (pathErrors.length) flashStatus(pathErrors.join(" "), false);
    } catch (err) {
      console.warn("[pagelens] apply paths", err);
    }
    renderSkills();
    renderMessages();
    setView("chat");
  });
  on("btn-add-shortcut", "click", () => {
    if (!Array.isArray(state.settings.shortcuts)) state.settings.shortcuts = [];
    state.settings.shortcuts.push({ id: crypto.randomUUID(), label: "", prompt: "" });
    renderShortcutList();
  });
  on("btn-new", "click", () => {
    startNewSession().catch((err) => flashStatus(err.message || String(err), false));
  });
  on("btn-open-tab", "click", () => {
    openFullTabFromSidepanel().catch((err) => flashStatus(err?.message || String(err), false));
  });
  on("btn-history", "click", () => {
    if (state.view === "history") {
      setView("chat");
      return;
    }
    openHistoryView();
  });
  on("btn-new-window", "click", async () => {
    const status = $("hist-status");
    try {
      const win = await chrome.windows.create({ type: "normal", focused: true });
      try {
        await chrome.sidePanel.open({ windowId: win.id });
        status.textContent = "已打开新任务窗口。";
      } catch {
        status.textContent = "新窗口已打开。点击新窗口的 PageLens 图标即可开始任务。";
      }
    } catch (err) {
      status.textContent = `新建窗口失败：${err.message || err}`;
    }
  });
  on("btn-hist-back", "click", () => {
    setView("chat");
  });
  on("btn-export-all-md", "click", () => exportAll("md"));
  on("btn-export-all-json", "click", () => exportAll("json"));
  on("btn-import-all-obsidian", "click", () => importAllToLibrary());
  on("btn-obsidian", "click", () => importCurrentToLibrary());
  on("btn-clip-cancel", "click", () => closeClipModal());
  on("btn-clip-cancel-x", "click", () => closeClipModal());
  on("btn-clip-confirm", "click", () => submitClipModal());
  on("btn-clip-learning", "click", () => sendClipToLearning());
  on("btn-recall-open", "click", () => openClipViewModal());
  on("btn-recall-dismiss", "click", () => dismissRecallBanner());
  on("btn-clip-view-close", "click", () => closeClipViewModal());
  on("btn-clip-view-done", "click", () => closeClipViewModal());
  initReviewView();
  on("hist-q", "input", () => {
    state.histQuery = $("hist-q").value;
    renderHistory();
  });
  document.querySelectorAll("button[data-hist-sort]").forEach((btn) => {
    btn.addEventListener("click", () => {
      setHistorySortMode(btn.dataset.histSort);
    });
  });
  on("btn-transcribe", "click", () => {
    const capsReady = state.pack?.captionsStatus === "ready";
    startTranscribe({ force: capsReady });
  });
  $("btn-summarize-video")?.addEventListener("click", () => startSummarizeVideo());
  const closeVideoArticlePopover = () => {
    const pop = $("video-article-popover");
    const caret = $("btn-video-article-preset");
    if (pop) {
      pop.hidden = true;
      pop.classList.add("hidden");
    }
    caret?.setAttribute("aria-expanded", "false");
  };
  const runVideoArticleAction = () => {
    const forceRecapture = $("video-article-force-recapture")?.checked === true;
    closeVideoArticlePopover();
    startVideoToArticle({ forceRecapture }).catch((err) => {
      console.error("[pagelens] video-article", err);
    });
  };
  $("btn-video-article")?.addEventListener("click", runVideoArticleAction);
  $("btn-video-article-run-preset")?.addEventListener("click", (event) => {
    event.stopPropagation();
    runVideoArticleAction();
  });
  $("btn-video-article-preset")?.addEventListener("click", (event) => {
    event.stopPropagation();
    const pop = $("video-article-popover");
    const caret = $("btn-video-article-preset");
    if (!pop || !caret) return;
    const willOpen = pop.hidden || pop.classList.contains("hidden");
    pop.hidden = !willOpen;
    pop.classList.toggle("hidden", !willOpen);
    caret.setAttribute("aria-expanded", willOpen ? "true" : "false");
    if (willOpen) pop.scrollIntoView?.({ block: "nearest" });
  });
  document.querySelectorAll("[data-v2a-style]").forEach((btn) => {
    btn.addEventListener("click", (event) => {
      event.stopPropagation();
      writeVideoArticlePreset({ style: btn.getAttribute("data-v2a-style") });
      renderContext();
    });
  });
  document.querySelectorAll("[data-v2a-density]").forEach((btn) => {
    btn.addEventListener("click", (event) => {
      event.stopPropagation();
      writeVideoArticlePreset({ density: btn.getAttribute("data-v2a-density") });
      renderContext();
    });
  });
  document.addEventListener("click", (event) => {
    const pop = $("video-article-popover");
    const caret = $("btn-video-article-preset");
    if (!pop || pop.hidden) return;
    if (pop.contains(event.target) || caret?.contains(event.target)) return;
    closeVideoArticlePopover();
  });
  document.addEventListener("keydown", (event) => {
    if (event.key !== "Escape") return;
    const pop = $("video-article-popover");
    if (!pop || pop.hidden) return;
    event.preventDefault();
    event.stopPropagation();
    closeVideoArticlePopover();
    $("btn-video-article-preset")?.focus();
  }, { capture: true });
  $("btn-video-article-cancel")?.addEventListener("click", () => stopVideoToArticle());
  window.addEventListener("pagelens:persist-session", () => {
    persistSession();
  });
  bindDubQueue(toggleDubPlayback, startInterpret);
  bindSavedGroupsPanel();
  bindStorageSettingsUi();
  utilityDock?.sync?.();
  $("btn-interpret")?.addEventListener("click", () => {
    startInterpret();
  });
  $("btn-compact-player")?.addEventListener("click", () => {
    getSharedAudioContext();
    $("compact-player-bar")?.classList.remove("hidden");
    void toggleCompactPlayback();
  });
  $("btn-compact-bar")?.addEventListener("click", () => {
    getSharedAudioContext();
    $("compact-player-bar")?.classList.remove("hidden");
    void toggleCompactPlayback();
  });
  $("cp-play-btn")?.addEventListener("click", () => {
    toggleCompactPlayback();
  });
  $("cp-rate-btn")?.addEventListener("click", () => changeCompactRate());
  $("btn-generate-full")?.addEventListener("click", () => generateFullCompactAudio().catch(err => pushError(err.message)));
  $("btn-clear-dub-cache")?.addEventListener("click", () => clearCurrentDubbingCache().catch(err => pushError(err.message)));
  $("cp-regen-btn")?.addEventListener("click", () => regenerateCurrentDubbing());
  $("btn-regen-dub")?.addEventListener("click", () => regenerateCurrentDubbing());
  $("cp-download-btn")?.addEventListener("click", () => downloadCompactAudio());
  $("cp-close-btn")?.addEventListener("click", () => closeCompactPlayer());
  const cpSlider = $("cp-slider");
  if (cpSlider) {
    cpSlider.addEventListener("input", (e) => {
      cpSlider.dataset.dragging = "true";
      const ratio = Number(e.target.value) / 1000;
      const dur = getCompactDuration();
      const timeEl = $("cp-time");
      if (timeEl && dur > 0) {
        timeEl.textContent = `${formatTime(ratio * dur)} / ${formatTime(dur)}`;
      }
    });
    cpSlider.addEventListener("change", (e) => {
      delete cpSlider.dataset.dragging;
      const ratio = Number(e.target.value) / 1000;
      seekCompactPlayback(ratio);
    });

  }
  $("btn-play-archive")?.addEventListener("click", () => toggleDubPlayback());
  $("btn-original-audio")?.addEventListener("click", () => toggleOriginalAudio());

  $("btn-summarize-bar")?.addEventListener("click", () => startSummarizeVideo());
  $("btn-interpret-bar")?.addEventListener("click", () => {
    startInterpret();
  });
  $("btn-video-switch")?.addEventListener("click", async () => {
    if (!state.tab?.id) return;
    const n = Number(state.pack?.videoCount) || (Array.isArray(state.pack?.videos) ? state.pack.videos.length : 0);
    if (n < 2) return;
    const cur = Number.isInteger(state.pack?.videoIndex) ? state.pack.videoIndex : 0;
    const next = (cur + 1) % n;
    try {
      await injectVideo(state.tab.id, "select", { index: next });
      await refreshTab();
    } catch (err) {
      pushError("无法切换画面：" + (err?.message || err));
    }
  });
  on("btn-library-pick", "click", async () => {
    const el = $("library-status");
    try {
      const picked = await pickLibraryFolder();
      if ($("library-path")) $("library-path").value = "";
      state.library = { configured: true, granted: true, mode: "picker", name: picked.name, path: "" };
      paintLibraryStatus(state.library, `已选择 ${picked.name}`);
      renderModelLine();
      if (state.pack?.captionsStatus === "ready") syncPackToLibrary(state.pack).catch(() => {});
    } catch (err) {
      if (err?.name === "AbortError") return;
      if (el) {
        el.textContent = err.message || String(err);
        el.className = "status bad";
      }
    }
  });
  on("btn-library-path", "click", async () => {
    const el = $("library-status");
    const raw = $("library-path")?.value.trim() || "";
    if (!raw) {
      if (el) {
        el.textContent = "先填绝对路径或 ~ 路径。";
        el.className = "status bad";
      }
      return;
    }
    try {
      paintLibraryStatus(state.library, "正在验证路径…");
      const next = await setLibraryPath(raw);
      state.library = next;
      paintLibraryStatus(state.library);
      renderModelLine();
      if (state.pack?.captionsStatus === "ready") syncPackToLibrary(state.pack).catch(() => {});
    } catch (err) {
      if (el) {
        el.textContent = err.message || String(err);
        el.className = "status bad";
      }
    }
  });
  $("library-path")?.addEventListener("keydown", (e) => {
    if (e.key === "Enter") {
      e.preventDefault();
      $("btn-library-path")?.click();
    }
  });
  on("btn-library-reauth", "click", async () => {
    const el = $("library-status");
    try {
      await refreshLibraryStatus({ request: true });
      if (state.library?.granted) {
        if (state.pack?.captionsStatus === "ready") syncPackToLibrary(state.pack).catch(() => {});
        return;
      }
      const picked = await pickLibraryFolder();
      if ($("library-path")) $("library-path").value = "";
      state.library = { configured: true, granted: true, mode: "picker", name: picked.name, path: "" };
      paintLibraryStatus(state.library, `已重新授权 · ${picked.name}`);
      renderModelLine();
      if (state.pack?.captionsStatus === "ready") syncPackToLibrary(state.pack).catch(() => {});
    } catch (err) {
      if (err?.name === "AbortError") return;
      if (el) {
        el.textContent = err.message || String(err);
        el.className = "status bad";
      }
    }
  });
  on("btn-library-clear", "click", async () => {
    await clearSavedHandle();
    if ($("library-path")) $("library-path").value = "";
    state.library = { configured: false, granted: false, name: "", path: "", mode: "" };
    paintLibraryStatus(state.library, "已清除（磁盘上的文件还在）");
    renderModelLine();
  });
  $("btn-skills-pick")?.addEventListener("click", async () => {
    const el = $("skill-folder-status");
    try {
      const picked = await pickSkillFolder();
      if ($("skill-path")) $("skill-path").value = "";
      state.skillFolder = { configured: true, granted: true, mode: "picker", name: picked.name, path: "", count: 0 };
      clearSkillsCache();
      paintSkillFolderStatus(state.skillFolder, `已选择 ${picked.name}，输入 / 时再扫描`);
    } catch (err) {
      if (err?.name === "AbortError") return;
      if (el) {
        el.textContent = err.message || String(err);
        el.className = "status bad";
      }
    }
  });
  $("btn-skills-path")?.addEventListener("click", async () => {
    const el = $("skill-folder-status");
    const raw = $("skill-path")?.value.trim() || "";
    if (!raw) {
      if (el) {
        el.textContent = "先填绝对路径或 ~ 路径。";
        el.className = "status bad";
      }
      return;
    }
    try {
      paintSkillFolderStatus(state.skillFolder, "正在验证路径…");
      const next = await setSkillFolderPath(raw);
      state.skillFolder = { ...next, count: 0 };
      clearSkillsCache();
      paintSkillFolderStatus(state.skillFolder, `已设置 ${next.path}，输入 / 时再扫描`);
    } catch (err) {
      if (el) {
        el.textContent = err.message || String(err);
        el.className = "status bad";
      }
    }
  });
  $("skill-path")?.addEventListener("keydown", (e) => {
    if (e.key === "Enter") {
      e.preventDefault();
      $("btn-skills-path")?.click();
    }
  });
  $("btn-skills-reauth")?.addEventListener("click", async () => {
    if (!skillsOn()) return;
    const el = $("skill-folder-status");
    try {
      const res = await skillFolderStatus({ request: true });
      if (!res?.granted) {
        const picked = await pickSkillFolder();
        state.skillFolder = { configured: true, granted: true, mode: "picker", name: picked.name, path: "", count: 0 };
      }
      clearSkillsCache();
      await hydrateSkillFolderStatus();
    } catch (err) {
      if (err?.name === "AbortError") return;
      if (el) {
        el.textContent = err.message || String(err);
        el.className = "status bad";
      }
    }
  });
  $("btn-skills-refresh")?.addEventListener("click", async () => {
    if (!skillsOn()) return;
    await ensureSkillsMeta({ force: true, timeoutMs: 15000, request: true });
  });
  $("btn-skills-clear")?.addEventListener("click", async () => {
    await clearSkillFolderHandle();
    if ($("skill-path")) $("skill-path").value = "";
    state.skillFolder = { configured: false, granted: false, name: "", path: "", mode: "", count: 0 };
    clearSkillsCache();
    paintSkillFolderStatus(state.skillFolder, "已清除（磁盘上的 skill 还在）");
    renderModelLine();
  });
  $("skills-enabled")?.addEventListener("change", (e) => {
    state.settings.skillsEnabled = e.target.checked;
    clearSkillsCache();
    if (!e.target.checked) hideSlashMenu();
    syncSkillFolderControls();
    paintSkillFolderStatus(state.skillFolder);
    renderModelLine();
  });
  $("daily-notes-folder")?.addEventListener("input", (event) => {
    state.settings.dailyNotesFolder = event.target.value;
  });
  on("btn-save", "click", async () => {
    const button = $("btn-save");
    button.disabled = true;
    try {
      if ($("daily-notes-folder")) {
        state.settings.dailyNotesFolder = $("daily-notes-folder").value.trim();
      }
      if ($("langfuse-enabled")) {
        if (!state.settings.langfuse) state.settings.langfuse = {};
        state.settings.langfuse.enabled = $("langfuse-enabled").checked;
        if ($("langfuse-url")) state.settings.langfuse.baseUrl = $("langfuse-url").value.trim();
        if ($("langfuse-pk")) state.settings.langfuse.publicKey = $("langfuse-pk").value.trim();
        if ($("langfuse-sk")) state.settings.langfuse.secretKey = $("langfuse-sk").value.trim();
        if ($("langfuse-env")) state.settings.langfuse.environment = $("langfuse-env").value.trim();
      }
      const prevDuplex = normalizeDuplexSettings(state.settings.duplex);
      const duplexUi = {
        enabled: $("duplex-enabled") ? $("duplex-enabled").checked : prevDuplex.enabled,
        fastVisualThinking: $("duplex-fast-thinking") ? $("duplex-fast-thinking").checked : prevDuplex.fastVisualThinking,
        postReflect: $("duplex-post-reflect") ? $("duplex-post-reflect").checked : prevDuplex.postReflect,
        watchdogMode: $("duplex-watchdog") ? $("duplex-watchdog").value : prevDuplex.watchdogMode,
        tightenTaintHighCapsule: $("duplex-tighten-taint") ? $("duplex-tighten-taint").checked : prevDuplex.tightenTaintHighCapsule,
        escPageInject: $("duplex-esc-page-inject") ? $("duplex-esc-page-inject").checked : prevDuplex.escPageInject,
      };
      state.settings.duplex = normalizeDuplexSettings({ ...prevDuplex, ...duplexUi });
      const prevVoice = normalizeVoiceSettings(state.settings.voice);
      const voiceUi = {
        enabled: $("voice-input-enabled") ? $("voice-input-enabled").checked : prevVoice.enabled,
        mode: $("voice-input-mode") ? $("voice-input-mode").value : prevVoice.mode,
        autoSend: $("voice-input-autosend") ? $("voice-input-autosend").checked : prevVoice.autoSend,
        ttsReply: $("voice-reply-tts") ? $("voice-reply-tts").checked : prevVoice.ttsReply,
        realtimeEnabled: $("voice-realtime-enabled") ? $("voice-realtime-enabled").checked : prevVoice.realtimeEnabled,
      };
      state.settings.voice = normalizeVoiceSettings({ ...prevVoice, ...voiceUi });
      const pathErrors = await applyFolderPathsFromInputs();
      const form = {
        skillsEnabled: state.settings.skillsEnabled,
        dailyNotesFolder: state.settings.dailyNotesFolder,
        langfuse: state.settings.langfuse,
        shortcuts: state.settings.shortcuts,
        answerLanguage: state.settings.answerLanguage,
        uiFont: state.settings.uiFont,
        multimodalSameAsText: state.settings.multimodalSameAsText,
        multimodal: state.settings.multimodal,
        asr: state.settings.asr,
        tts: state.settings.tts,
        jev: state.settings.jev,
        nativeShell: state.settings.nativeShell,
        cdpInput: state.settings.cdpInput,
        agentBridgeEnabled: state.settings.agentBridgeEnabled,
        agentInboxEnabled: state.settings.agentInboxEnabled,
        hitlMode: state.settings.hitlMode,
        researchWindowEnabled: state.settings.researchWindowEnabled,
        researchWindowCleanup: state.settings.researchWindowCleanup,
        irreversibleActions: state.settings.irreversibleActions,
        duplex: duplexUi,
        voice: voiceUi,
      };
      state.settings = await modifySettings((latest) => ({
        ...latest,
        skillsEnabled: form.skillsEnabled,
        dailyNotesFolder: form.dailyNotesFolder,
        langfuse: {
          ...latest.langfuse,
          enabled: form.langfuse?.enabled,
          baseUrl: form.langfuse?.baseUrl,
          publicKey: form.langfuse?.publicKey,
          secretKey: form.langfuse?.secretKey,
          environment: form.langfuse?.environment,
        },
        shortcuts: form.shortcuts,
        answerLanguage: form.answerLanguage,
        uiFont: form.uiFont,
        multimodalSameAsText: form.multimodalSameAsText,
        multimodal: form.multimodal,
        asr: form.asr,
        tts: form.tts,
        jev: form.jev,
        nativeShell: form.nativeShell,
        cdpInput: form.cdpInput,
        agentBridgeEnabled: form.agentBridgeEnabled,
        agentInboxEnabled: form.agentInboxEnabled,
        hitlMode: form.hitlMode,
        researchWindowEnabled: form.researchWindowEnabled,
        researchWindowCleanup: form.researchWindowCleanup,
        irreversibleActions: form.irreversibleActions,
        duplex: normalizeDuplexSettings({ ...normalizeDuplexSettings(latest.duplex), ...form.duplex }),
        voice: normalizeVoiceSettings({ ...normalizeVoiceSettings(latest.voice), ...form.voice }),
      }));
      applyUiFont(state.settings.uiFont);
      renderModelLine();
      renderShortcutList();
      if (pathErrors.length) {
        $("save-status").textContent = `设置已保存，路径未生效：${pathErrors.join(" ")}`;
        $("save-status").className = "status bad";
        return;
      }
      $("save-status").textContent = "已保存到本机";
      $("save-status").className = "status ok";
      settingsPage?.refreshSummary();
      syncVoiceControls();
      syncContentPanicStop();
    } catch (error) {
      $("save-status").textContent = "保存失败，请重试：" + (error.message || String(error));
      $("save-status").className = "status bad";
    } finally { button.disabled = false; }
  });
  $("langfuse-enabled")?.addEventListener("change", (e) => {
    if (!state.settings.langfuse) state.settings.langfuse = {};
    state.settings.langfuse.enabled = e.target.checked;
  });
  $("langfuse-url")?.addEventListener("input", (e) => {
    if (!state.settings.langfuse) state.settings.langfuse = {};
    state.settings.langfuse.baseUrl = e.target.value.trim();
  });
  $("langfuse-pk")?.addEventListener("input", (e) => {
    if (!state.settings.langfuse) state.settings.langfuse = {};
    state.settings.langfuse.publicKey = e.target.value.trim();
  });
  $("langfuse-sk")?.addEventListener("input", (e) => {
    if (!state.settings.langfuse) state.settings.langfuse = {};
    state.settings.langfuse.secretKey = e.target.value.trim();
  });
  $("langfuse-env")?.addEventListener("input", (e) => {
    if (!state.settings.langfuse) state.settings.langfuse = {};
    state.settings.langfuse.environment = e.target.value.trim();
  });
  $("btn-langfuse-test")?.addEventListener("click", async () => {
    const status = $("langfuse-status");
    if (!status) return;
    status.textContent = "连接测试中…";
    status.className = "status";
    const cfg = {
      baseUrl: $("langfuse-url")?.value?.trim() || state.settings?.langfuse?.baseUrl,
      publicKey: $("langfuse-pk")?.value?.trim() || state.settings?.langfuse?.publicKey,
      secretKey: $("langfuse-sk")?.value?.trim() || state.settings?.langfuse?.secretKey,
    };
    const res = await testLangfuseConnection(cfg);
    status.textContent = res.message;
    status.className = res.ok ? "status ok" : "status bad";
  });
  on("mm-same", "change", (e) => {
    state.settings.multimodalSameAsText = e.target.checked;
    $("mm-fields")?.classList.toggle("hidden", e.target.checked);
  });
  on("answer-lang", "change", (e) => {
    state.settings.answerLanguage = e.target.value;
  });
  bindThemeEditor(state);
  on("ui-font", "change", (e) => {
    state.settings.uiFont = e.target.value;
    applyUiFont(state.settings.uiFont);
  });
  $("native-shell")?.addEventListener("change", (e) => {
    state.settings.nativeShell = e.target.checked;
    paintNativeHostStatus(state.nativeHost);
    renderModelLine();
  });
  $("cdp-input")?.addEventListener("change", (e) => {
    state.settings.cdpInput = e.target.checked;
  });
  on("btn-allow-current-site", "click", async (event) => {
    const button = event.currentTarget;
    const origin = button.dataset.origin;
    button.disabled = true;
    try {
      await allowCurrentSite(origin, state.windowId);
      flashStatus(`${origin} 已加入白名单`, true);
    } catch (error) {
      flashStatus(error.message, false);
    } finally {
      button.disabled = false;
    }
  });
  $("agent-bridge")?.addEventListener("change", (e) => {
    state.settings.agentBridgeEnabled = e.target.checked;
  });
  $("agent-inbox")?.addEventListener("change", (e) => {
    state.settings.agentInboxEnabled = e.target.checked;
  });
  $("hitl-mode")?.addEventListener("change", (e) => {
    state.settings.hitlMode = e.target.value;
    updateHitlBadge();
  });
  trustPanel.bind();
  chrome.storage?.onChanged?.addListener((changes, area) => {
    if (area === "local" && changes[APPROVAL_STORAGE_KEY]) trustPanel.render();
    if (area === "session" && changes[`pl.contextMenu.${state.windowId}`]?.newValue) consumePending().catch(() => {});
    if (area === "session" && changes[DELEGATE_STORAGE_KEY]) delegatePanel.render();
    if (area === "local" && changes[ACTIVITY_KEY]) paintInboxActivity();
    if ((area === "session" || area == null) && changes?.[FULLTAB_HANDOFF_KEY]?.newValue) {
      queueFocusHandoff(changes[FULLTAB_HANDOFF_KEY].newValue);
    }
    if ((area === "session" || area == null) && changes?.[SURFACE_REGISTRY_KEY]) {
      refreshPeerCache().catch(() => {});
    }
    if (area === "local" && changes.settings?.newValue) {
      state.settings = normalizeSettings(changes.settings.newValue);
      renderAllowCurrentSite($("btn-allow-current-site"), state.tab, state.settings);
      applyUiFont(state.settings.uiFont);
      applyUiTheme(state.settings.uiTheme, state.settings.uiThemeColors);
      renderModelLine();
      syncVoiceControls();
      syncContentPanicStop();
      if (state.view === "settings") renderSettingsForm();
    }
  });
  chrome.runtime?.onMessage?.addListener((msg, sender) => {
    if (msg?.type === PANIC_STOP_BROADCAST_MSG) {
      if (sender?.id !== chrome.runtime.id) return false;
      stopAllSessions();
      stopVoiceSession();
      getVoiceReply()?.stop?.();
      return false;
    }
    if (msg?.type === FOCUS_SESSION_MSG) {
      queueFocusHandoff(msg);
      return false;
    }
    if (msg?.type !== SYNC_APPLIED_MSG) return false;
    const kinds = Array.isArray(msg.kinds) ? msg.kinds : [];
    if (kinds.includes("ttsRef")) refreshTtsRefLabel().catch(() => {});
    if (kinds.includes("archive") || kinds.includes("captions")) refreshTab().catch(() => {});
    return false;
  });
  trustPanel.render();
  delegatePanel.render();
  hubPanel.bind();
  $("hitl-badge")?.addEventListener("click", () => {
    state.sessionHitlOverride = false;
    state.settings.hitlMode = "balanced";
    modifySettings((latest) => ({ ...latest, hitlMode: "balanced" }))
      .then((saved) => {
        state.settings.hitlMode = saved.hitlMode;
      })
      .catch(() => {});
    updateHitlBadge();
    if ($("hitl-mode")) $("hitl-mode").value = "balanced";
  });
  $("btn-native-copy-id")?.addEventListener("click", async () => {
    try {
      await copyText(chrome.runtime.id);
      paintNativeHostStatus(state.nativeHost, "已复制扩展 ID");
    } catch (err) {
      paintNativeHostStatus(state.nativeHost, err.message || String(err));
    }
  });
  $("btn-native-copy-install")?.addEventListener("click", async () => {
    try {
      await copyText(nativeInstallCommand());
      paintNativeHostStatus(state.nativeHost, "已复制安装命令");
    } catch (err) {
      paintNativeHostStatus(state.nativeHost, err.message || String(err));
    }
  });
  $("btn-native-test")?.addEventListener("click", async () => {
    await refreshNativeHost();
  });
  $("btn-inbox-poll")?.addEventListener("click", async () => {
    await chrome.runtime.sendMessage({ type: "pl.agentInbox.poll" }).catch(() => {});
    await paintInboxActivity();
  });
  $("btn-inbox-clear")?.addEventListener("click", async () => {
    await clearActivity();
    await paintInboxActivity();
  });
  paintInboxActivity();
  bindExternalPromptBridge();
  bindMxApprovalPanel($("settings-group-mx-approval"));
  createAgentGatewayPanel({
    root: $("view-settings"),
    copyText,
    hub: hubPanel,
    onGatewayChanged: (enabled) => {
      state.settings.agentGatewayEnabled = enabled;
    },
  });
  document.addEventListener("pointerdown", (e) => {
    if (!slash.open) return;
    const menu = $("slash-menu");
    const input = $("input");
    if (menu?.contains(e.target) || input?.contains(e.target)) return;
    hideSlashMenu();
  });
  on("btn-shot", "click", async () => {
    const shot = await captureTab();
    if (!shot) return;
    state.image = shot;
    renderAttach();
  });
  on("btn-clear-attach", "click", () => {
    state.image = null;
    renderAttach();
  });
  initFocusUi();
  chrome.tabs?.onActivated?.addListener(({ windowId, tabId }) => {
    if (state.surfaceMode === "tab") return;
    if (windowId === state.windowId) {
      refreshTab();
      syncContentPanicStop(tabId);
    }
  });
  chrome.tabs?.onUpdated?.addListener((tabId, info, tab) => {
    if (info?.url || info?.status === "loading") {
      markVisualGuideCleared(tabId);
      if (escInjectedTabId === tabId && info?.status === "loading") escInjectedTabId = null;
    }
    if (state.surfaceMode === "tab") {
      if (tabId === state.pinnedTabId && (info?.status === "complete" || info?.title || info?.url)) {
        refreshTab();
        if (info?.status === "complete") syncContentPanicStop(tabId);
      }
      return;
    }
    if (tab?.windowId === state.windowId && tab.active && (info?.status === "complete" || info?.title || info?.url)) {
      refreshTab();
      if (info?.status === "complete") syncContentPanicStop(tabId);
    }
  });
  chrome.tabs?.onRemoved?.addListener((tabId) => {
    markVisualGuideCleared(tabId);
    if (escInjectedTabId === tabId) escInjectedTabId = null;
    if (tabId === state.pinnedTabId) clearPinnedTab().catch(() => {});
  });
  chrome.tabs?.onAttached?.addListener((tabId, attachInfo) => {
    if (state.surfaceMode !== "tab" || tabId !== state.surfaceTabId) return;
    const nextWindowId = attachInfo?.newWindowId;
    if (!Number.isInteger(nextWindowId) || nextWindowId < 0 || nextWindowId === state.windowId) return;
    state.windowId = nextWindowId;
    setDebugLogContext({ windowId: nextWindowId });
    initMarkdown(nextWindowId);
    windowMailUi?.setWindowId?.(nextWindowId);
    Promise.resolve(state.surfaceCoordinator?.updateWindowId?.(nextWindowId))
      .then(() => refreshPeerCache())
      .catch(() => {});
    refreshTab().catch(() => {});
  });
  window.addEventListener("pagehide", () => {
    if (typeof stopVoiceSession === "function") stopVoiceSession();
    if (typeof getVoiceReply === "function") getVoiceReply()?.stop?.();
    if (typeof escInjectedTabId !== "undefined" && escInjectedTabId != null) {
      const t = escInjectedTabId;
      escInjectedTabId = null;
      if (typeof detachContentPanicStop === "function") detachContentPanicStop(t).catch(() => {});
    }
    if (state.dubPlaying && typeof stopDubPlayback === "function") stopDubPlayback();
    for (const session of listOpenSessions()) stopVideoToArticle(session);
    revokeAllArticleObjectUrls();
    flushDebugLog();
    focusSidebar?.dispose?.();
    pagePicker?.dispose?.();
    state.surfaceCoordinator?.dispose?.();
    utilityDock?.dispose?.();
    pacerBar?.dispose?.();
    if (typeof disposePanicStop === "function") disposePanicStop();
    persistAllSessions({ ifDirty: true });
    abortAllSessionsSideChats();
    state.recordAbort?.abort();
    state.workAbort?.abort();
    abortRecording();
  });
  initSideChat();
  } catch (err) {
    console.error("[pagelens] wire rest", err);
  }
}

function markWired() {
  document.documentElement.dataset.pagelensWired = "1";
  const line = $("model-line");
  if (line) line.dataset.pagelensBoot = "1";
}

setTimeout(() => {
  if (document.documentElement.dataset.pagelensWired) return;
  const line = $("model-line");
  if (!line || line.dataset.pagelensBoot) return;
  line.textContent = "侧栏脚本未启动。请在侧栏空白处右键→检查，看 [pagelens] 日志（不要看 chrome://extensions 的 Service Worker）。";
}, 3000);

async function boot() {
  console.info("[pagelens] boot");
  try {
    try {
      const windowId = await resolveWindowId();
      initMarkdown(windowId);
      windowMailUi = bindWindowMail(windowId);
    } catch (err) {
      console.warn("[pagelens] initMarkdown", err);
    }
    await initSurfaceMode();
    setDebugLogContext({ surfaceMode: state.surfaceMode, windowId: state.windowId, source: "pagelens-panel" });
    try {
      state.settings = (await applyOptionalLocalSettings()) || (await loadSettings());
      applyUiFont(state.settings.uiFont);
    } catch (err) {
      console.error("[pagelens] boot settings", err);
      state.settings = defaultSettings();
    }
    applyUiTheme(state.settings.uiTheme, state.settings.uiThemeColors);
    state.mediaExpanded = readUiPref("mediaExpanded", true);
    state.toolsExpanded = readUiPref("toolsExpanded", false);
    state.tasksExpanded = readUiPref("tasksExpanded", true);
    state.histSort = readHistorySortMode();
    state.videoArticlePreset = readVideoArticlePreset();
    wire();
    syncHistSortControls(state.histSort);
    markWired();
    applyMediaLayout();
    renderVideoArticleChrome();
    renderComposerChip();
    syncComposerHints();
    renderModelLine();
    syncVoiceControls();
    syncContentPanicStop();
    updateHitlBadge();
    renderSkills();
    renderMessages();
    console.info("[pagelens] wired");
  } catch (err) {
    console.error("[pagelens] boot ui", err);
    try {
      bindComposer({ isInterpretRunning: isAnyInterpretRunning });
      markWired();
    } catch (bindErr) {
      console.error("[pagelens] bindComposer", bindErr);
    }
    setModelLineMeta("启动失败：" + (err?.message || err));
  }
  refreshLibraryStatus().catch((err) => console.warn("[pagelens] library", err));
  refreshNativeHost({ silent: true }).catch(() => {});
  hubPanel.refreshStatus().catch(() => {});
  try {
    let active = null;
    const handedId = state.surfaceMode === "tab" ? String(state.surfaceParams?.sessionId || "") : "";
    if (handedId) active = await loadSession(handedId);
    if (!active) active = await loadActiveSession(await resolveWindowId());
    debugLog("session.boot", {
      windowId: state.windowId,
      sessionId: active?.id || null,
      restored: Boolean(active?.messages?.length),
    });
    if (active && (active.messages?.length || (state.surfaceMode === "tab" && active.id))) {
      applySession(active);
      renderMessages();
    }
    const handoff = await state.surfaceCoordinator?.consumeFullTabHandoff?.().catch(() => null);
    if (handoff?.sessionId) {
      const target = handoffTargetId(handoff);
      if (target != null && state.surfaceTabId != null && target !== state.surfaceTabId) {
        try {
          await chrome.storage?.session?.set?.({ [FULLTAB_HANDOFF_KEY]: handoff });
        } catch { /* the runtime message can still reach the target tab */ }
      } else {
        await queueFocusHandoff(handoff);
      }
    }
  } catch (err) {
    console.warn("[pagelens] session", err);
  }
  refreshTab().catch((err) => console.warn("[pagelens] tab", err));
  cleanExpiredMediaArchives().catch(() => {});
  runStorageMigrationOnce().catch(() => {});
  chrome.runtime?.sendMessage?.({ type: SYNC_STATUS_MSG })?.then((res) => {
    if (!res?.status?.connected || !res?.status?.lastSyncAt) {
      chrome.runtime?.sendMessage?.({ type: SYNC_NOW_MSG, reason: "panel-boot" })?.catch?.(() => {});
    }
  })?.catch?.(() => {});
  consumePending().catch(() => {});
  if (!isModelReady(resolveModel(state.settings, "text"))) {
    console.warn("[pagelens] boot no-model");
    try {
      renderSettingsForm();
    } catch (err) {
      console.warn("[pagelens] settings form", err);
    }
    setView("settings");
    return;
  }
  if (isResumableRun(state.run) && skillsOn() && lastUserAskedForSkill()) {
    resumeInterruptedRun().catch((err) => console.warn("[pagelens] resume", err));
  } else if (state.run) {
    state.run = null;
    persistSession();
  }
}

boot().catch((err) => {
  console.error("[pagelens] boot", err);
  try {
    bindComposer({ isInterpretRunning: isAnyInterpretRunning });
    markWired();
  } catch {
    /* ignore */
  }
  setModelLineMeta("启动失败：" + (err?.message || err));
});
