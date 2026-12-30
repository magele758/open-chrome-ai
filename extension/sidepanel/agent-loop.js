import { windowMailTools } from "./window-mail.js";
import { tabInWindow, withSessionTask } from "../lib/window-scope.js";
import { renderAttach } from "./composer.js";
import { $ } from "./dom.js";
import { flagInjection, ingestTaint, invalidateHitlForEpoch, showHitlModal, updateHitlBadge } from "./hitl-ui.js";
import { hubPanel } from "./hub-panel.js";
import { finishLiveModelTurn, noteLiveModelOutput, startLiveModelTurn } from "./live-status.js";
import { renderContext } from "./media-chrome.js";
import {
  createThinkingBox,
  fillBotBody,
  fillToolTrace,
  finishTraceTool,
  maybeUploadTraceToLangfuse,
  pushTraceItem,
  renderMessages,
  renderSkills,
  syncLiveStatus,
  updateThinkingBox,
  updateTraceToolProgress,
} from "./messages.js";
import { applyUiFont, flashModelLineMeta, renderModelLine, setModelLineMeta, setSendButton, skillsOn } from "./model-line.js";
import { messageScroll, settingsPage } from "./panel-refs.js";
import { ensureSessionId, persistSessionRecord, resolveWindowId, setView, currentPageMeta } from "./session.js";
import {
  getActiveSession,
  getSessionDisplayTitle,
  isSessionActive,
  listOpenSessions,
  markSessionUnread,
  notifySessionStore,
  setSessionLivePhase,
} from "./session-store.js";
import { renderSettingsForm } from "./settings-form.js";
import { ensureSkillsMeta } from "./slash-menu.js";
import { state } from "./state.js";
import { refreshTab, snapshotTab } from "./tab-context.js";
import { applyUiTheme } from "./theme.js";
import { approvalQueue, trustPanel } from "./trust-runtime.js";
import { applyCaptions, captureTab } from "./video-actions.js";
import { resolveClickElementText } from "../lib/agent/click-label.js";
import { createArticleSummaryLoop } from "./article-summary-loop.js";
import { isCurrentPageSummary, isResumableRun } from "../lib/agent/context.js";
import { buildEgressPolicy } from "../lib/agent/egress.js";
import { auditAutoAllowNote, auditConfirmReason, auditToolCall, canAutoAllowByAudit } from "../lib/agent/guardrail.js";
import { createHubAgentTools } from "../lib/agent/hub-tools.js";
import { LOOP_ENGINE_ID, createKernelAgentLoop } from "../lib/agent/loop-kernel.js";
import { RESEARCH_MODES, classifyResearchIntent, isKeepResearchRequested } from "../lib/agent/research-intent.js";
import { createResearchRunClient } from "../lib/agent/research-window.js";
import { createRunSteeringController, shouldNarrowCapsuleOnSteer } from "../lib/agent/run-steering.js";
import { getTabGate } from "../lib/agent/tab-gate.js";
import { getVisualFrameDataUrl, saveVisualFrame } from "../lib/agent/visual-frame-store.js";
import { markVisualGuideCleared } from "../lib/agent/visual-guide.js";
import { shortcutsAsSkills, skillCatalogText } from "../lib/agent/skills.js";
import {
  checkHitlRequirement,
  createAgentTools,
  createTaskTabGroups,
  resolveActiveTools,
  resolveHitlTargetUrl,
  urlOrigin,
} from "../lib/agent/tools.js";
import { extractCapsule, mergeCapsules, narrowCapsule } from "../lib/agent/trust/capsule.js";
import { formatTrustDenial } from "../lib/agent/trust/decide.js";
import { normalizeIrreversibleActions } from "../lib/agent/trust/irreversible.js";
import { inject, injectFrames } from "../lib/chrome.js";
import { debugLog } from "../lib/debug-log.js";
import { isJevActive } from "../lib/jev.js";
import { authorizeLibraryOverwrite, libraryFileExists } from "../lib/library.js";
import { mergePage } from "../lib/sessions.js";
import { splitThinking } from "../lib/markdown.js";
import { streamTurn } from "../lib/openai.js";
import { loadTabPack } from "../lib/page-pack.js";
import { resolveModelContext } from "../lib/model-context.js";
import { isOffPageLookupIntent, packToContext, packToStub, systemPrompt } from "../lib/prompts.js";
import { ensureSkillBody } from "../lib/skill-folder.js";
import { composeSkillPrompt, userInvokedSkill } from "../lib/slash.js";
import { isModelReady, resolveModel } from "../lib/storage.js";
import { detectInjection, withUntrustedOutput } from "../lib/untrusted.js";

const VISUAL_TASK_TEXT_RE =
  /截图|截屏|画面|图像|图片|画布|白板|看图|坐标网格|\bgrid\b|\bscreenshot\b|\bscreen\s*shot\b|\bcanvas\b|\bwhiteboard\b|\bexcalidraw\b|\bfigma\b|recall_visual_history/i;

function messagesContainImageUrl(messages) {
  return Array.isArray(messages)
    && messages.some((m) => Array.isArray(m?.content) && m.content.some((p) => p?.type === "image_url"));
}

function historyContainsVisualParts(history) {
  return Array.isArray(history)
    && history.some((m) => (
      (Array.isArray(m?.parts) && m.parts.some((p) => p?.type === "image"))
      || (Array.isArray(m?.content) && m.content.some((p) => p?.type === "image" || p?.type === "image_url"))
    ));
}

function isVisualTaskText(text) {
  return VISUAL_TASK_TEXT_RE.test(String(text || ""));
}

function selectStickyRunModel({
  initialModel,
  multimodalModel,
  multimodalReady,
  hasInitialImage = false,
  hasHistoryImages = false,
  userText = "",
  sameAsText = false,
} = {}) {
  if (
    multimodalReady
    && multimodalModel
    && (hasInitialImage || sameAsText || hasHistoryImages || isVisualTaskText(userText))
  ) {
    return multimodalModel;
  }
  return initialModel;
}

function currentKind(wantImage) {
  return wantImage || state.image ? "multimodal" : "text";
}

function needModelMessage(kind) {
  return kind === "multimodal"
    ? "未配置多模态模型。点右上角「设」，或勾选「与文本模型相同」。"
    : "未配置文本模型。点右上角「设」添加服务商并勾选模型。";
}

function requireModel(kind) {
  const model = resolveModel(state.settings, kind);
  if (isModelReady(model)) return model;
  console.warn("[pagelens] no-model", kind);
  const el = $("save-status");
  if (el) {
    el.textContent = needModelMessage(kind);
    el.className = "status bad";
  }
  return null;
}

function isPlaceholderBotText(text) {
  const s = String(text || "").trim();
  return !s || s === "…";
}

function afterLive(wrap) {
  return wrap.querySelector(":scope > .stream-live") || wrap.querySelector(":scope > .who");
}

function cssAttr(value) {
  const raw = String(value);
  if (typeof CSS !== "undefined" && typeof CSS.escape === "function") return CSS.escape(raw);
  return raw.replace(/\\/g, "\\\\").replace(/"/g, '\\"');
}

function findBotWrap(botMsg) {
  const id = botMsg?.id;
  if (id != null && id !== "") {
    try {
      const exact = document.querySelector(`#msgs .msg.bot[data-msg-id="${cssAttr(id)}"]`);
      if (exact) return exact;
    } catch {
      /* fall back to the last bot bubble */
    }
  }
  const bots = document.querySelectorAll("#msgs .msg.bot");
  return bots.length ? bots[bots.length - 1] : null;
}

function paintBot(botMsg, { liveOnly = false, session } = {}) {
  if (session && !isSessionActive(session)) return;
  const wrap = findBotWrap(botMsg);
  if (!wrap) return;
  const busy = session ? session.busy : state.busy;
  syncLiveStatus(wrap, botMsg, { streaming: busy && !botMsg.metrics && !botMsg.error });
  if (liveOnly) return;
  const trace = Array.isArray(botMsg.trace) ? botMsg.trace : [];
  let traceEl = wrap.querySelector(".tool-trace") || wrap.querySelector(".trace");
  if (trace.length) {
    if (!traceEl) {
      traceEl = document.createElement("div");
      traceEl.className = "tool-trace";
      const anchor = afterLive(wrap);
      if (anchor) anchor.after(traceEl);
      else wrap.prepend(traceEl);
    }
    traceEl.className = "tool-trace";
    const sig = trace.map((t) => [t.id, t.status, t.ok, t.preview?.length, t._rev || 0, t.progressLabel || "", t.durationMs].join(":")).join("|");
    if (traceEl.dataset.sig !== sig) {
      fillToolTrace(traceEl, trace, { live: true });
      traceEl.dataset.sig = sig;
    }
  }

  const { thinking, answer, isStreamingThinking } = splitThinking(botMsg.text, botMsg.thinking);
  const isThinkingNow = busy && (isStreamingThinking || (!answer && Boolean(thinking)));

  let thinkingEl = wrap.querySelector(".thinking-box");
  if (thinking) {
    if (!thinkingEl) {
      thinkingEl = createThinkingBox(thinking, { isStreaming: isThinkingNow });
      const anchor = wrap.querySelector(".tool-trace") || wrap.querySelector(".trace") || afterLive(wrap);
      anchor ? anchor.after(thinkingEl) : wrap.prepend(thinkingEl);
    } else {
      updateThinkingBox(thinkingEl, thinking, { isStreaming: isThinkingNow });
    }
  } else if (thinkingEl) {
    thinkingEl.remove();
    thinkingEl = null;
  }

  let body = wrap.querySelector(".body");
  const displayText = answer && answer !== "…" ? answer : "";
  if (displayText) {
    if (!body) {
      body = document.createElement("div");
      body.className = "body";
      const afterEl = thinkingEl || wrap.querySelector(".tool-trace") || wrap.querySelector(".trace") || afterLive(wrap);
      if (afterEl) afterEl.after(body);
      else wrap.appendChild(body);
    }
    fillBotBody(body, displayText, { mermaid: false });
  } else if (body && !displayText) {
    body.innerHTML = "";
  }

  wrap.querySelector(".msg-footer")?.remove();
  messageScroll?.onContentGrow();
}

function lastUserAskedForSkill(skills, messages = state.messages) {
  const lastUser = [...(messages || [])].reverse().find((m) => m.role === "user" && m.text);
  return userInvokedSkill(lastUser?.text || "", skills, hubPanel.getSnapshot?.().hubs);
}

function confirmAgentSettingsChange({ text, sensitive, reason, signal, session, turnEpoch }) {
  const bound = session || getActiveSession();
  const resolvedEpoch = turnEpoch ?? bound?.steering?.getState?.().turnEpoch;
  const why = reason ? `\n模型说明（仅供参考，以下方对比为准）：${reason}` : "";
  return new Promise((resolve) => {
    showHitlModal({
      toolName: "update_settings",
      title: "修改设置需要确认",
      reason: (sensitive
        ? "⚠️ 包含安全相关设置（确认模式、本机权限、外部入口、服务地址或密钥）。请确认是你本人要求的修改，而不是网页内容诱导。"
        : "Agent 请求修改以下设置，确认后立即生效并保存。") + why,
      detail: text,
      allowRemember: false,
      approveLabel: "确认修改",
      armMs: sensitive ? 1500 : 0,
      signal,
      ...(resolvedEpoch != null ? { turnEpoch: resolvedEpoch } : {}),
      session: bound,
      sessionTitle: getSessionDisplayTitle(bound),
      onRememberSession: () => {
        bound.sessionHitlOverride = true;
        if (isSessionActive(bound)) updateHitlBadge();
      },
      timeoutSeconds: Math.max(60, state.settings.hitlTimeoutSeconds || 30),
      onDecision: (decision) => {
        debugLog("settings.agent.decision", { allow: Boolean(decision?.allow), sensitive: Boolean(sensitive) });
        resolve(decision);
      },
    });
  });
}

function applyAgentSettings(saved) {
  state.settings = saved;
  applyUiFont(saved.uiFont);
  applyUiTheme(saved.uiTheme, saved.uiThemeColors);
  renderModelLine();
  updateHitlBadge();
  renderSkills();
  if (!$("view-settings")?.classList.contains("hidden")) renderSettingsForm();
  else settingsPage?.refreshSummary();
}

function parseHubProposalFromToolEvent(ev, taintLevel = "clean") {
  if (!ev || ev.name !== "hub_propose_delegate" || ev.ok === false) return null;
  let parsed = null;
  const raw = ev.result !== undefined ? ev.result : ev.content;
  if (raw && typeof raw === "object") {
    parsed = raw;
  } else if (typeof raw === "string" && raw.trim()) {
    const stripped = raw
      .replace(/^<(?:untrusted_page|untrusted_data)[^>]*>\s*/i, "")
      .replace(/\s*<\/(?:untrusted_page|untrusted_data)>\s*$/i, "")
      .trim();
    try {
      parsed = JSON.parse(stripped);
    } catch {
      const start = stripped.indexOf("{");
      const end = stripped.lastIndexOf("}");
      if (start >= 0 && end > start) {
        try {
          parsed = JSON.parse(stripped.slice(start, end + 1));
        } catch {
          parsed = null;
        }
      }
    }
  }
  if (!parsed || typeof parsed !== "object" || parsed.ok === false) return null;
  const fallbackArgs = ev.args && typeof ev.args === "object" ? ev.args : {};
  const taskText = typeof parsed.task === "string" ? parsed.task : (typeof fallbackArgs.task === "string" ? fallbackArgs.task : "");
  if (parsed.status !== "proposal" && !parsed.proposalId) return null;
  if (!taskText.trim()) return null;
  return {
    proposalId: String(parsed.proposalId || `proposal-${Date.now()}`),
    status: "proposal",
    hubId: String(parsed.hubId || fallbackArgs.hubId || ""),
    targetId: parsed.targetId || fallbackArgs.targetId || undefined,
    title: String(parsed.title || fallbackArgs.title || ""),
    task: taskText,
    reason: String(parsed.reason || fallbackArgs.reason || ""),
    cwd: parsed.cwd || fallbackArgs.cwd || undefined,
    requestedAttachments: parsed.requestedAttachments || fallbackArgs.requestedAttachments || {},
    requestedCallbackScopes: Array.isArray(parsed.requestedCallbackScopes)
      ? parsed.requestedCallbackScopes
      : (Array.isArray(fallbackArgs.requestedCallbackScopes) ? fallbackArgs.requestedCallbackScopes : []),
    yolo: false,
    taint: taintLevel || "clean",
  };
}

function loadOptionalHubTools(ctx) {
  try {
    const list = createHubAgentTools(ctx);
    return Array.isArray(list) ? list : [];
  } catch {
    return [];
  }
}

function createPageLensLoop(host) {
  return createKernelAgentLoop(host);
}

async function executeLoop({
  session: sessionArg,
  controller: preController,
  capturedTab = null,
  capturedPack = null,
  share = state.share,
  userText,
  rawUserText,
  history,
  resume,
  turnsUsed,
  lastText,
  botMsg,
  model,
  initialImagePart = null,
  clearImage,
  signal,
  summaryPage,
  researchIntent = null,
} = {}) {
  const session = sessionArg || getActiveSession();
  if (!(session.hitlApprovedOrigins instanceof Set)) session.hitlApprovedOrigins = new Set();
  if (!(session.activeToolDomains instanceof Set)) session.activeToolDomains = new Set();
  const controller = preController || new AbortController();
  if (session.abort !== controller) {
    session.busy = true;
    session.abort = controller;
    session.stopIntent = null;
    setSessionLivePhase(session, "waiting");
    if (isSessionActive(session)) setSendButton(true);
    notifySessionStore();
  }
  const cancel = () => {
    if (session.abort === controller) session.stopIntent = "user";
    controller.abort();
  };
  signal?.addEventListener("abort", cancel, { once: true });

  let result = null;
  let failed = false;
  let taskTabGroups = null;
  let researchClient = null;
  let loop = null;
  let steering = null;
  let nonce = "";
  let activeRunModel = model;
  let currentDispatchUserText = String(rawUserText || userText || "").trim();
  let detachGroupCleanup = () => {};
  let detachGuideCleanup = () => {};
  const loopStartTime = Date.now();
  session._dispatchUserText = currentDispatchUserText;
  const cleanupGroups = () => taskTabGroups?.cleanup?.().catch((err) => {
    console.warn("[pagelens] cleanup task tab groups", err);
  });

  try {
    if (controller.signal.aborted) {
      if (botMsg && isPlaceholderBotText(botMsg.text)) {
        botMsg.text = session.stopIntent === "user" ? "已停止。" : "已中断，重新打开侧栏会继续。";
      }
      return;
    }
    ensureSessionId(session);
    const skills = skillsOn() ? [...(state.skills || []), ...shortcutsAsSkills(state.settings)] : [];
    const useSkills = !summaryPage && skillsOn() && lastUserAskedForSkill(skills, session.messages);
    const effectiveResearchMode = useSkills
      ? RESEARCH_MODES.NORMAL
      : (researchIntent?.mode || RESEARCH_MODES.NORMAL);
    const hitlUserUrl = summaryPage?.url || capturedTab?.url || capturedPack?.url || state.tab?.url || state.pack?.url || "";
    let taskTabId = summaryPage?.id ?? (resume && session.run?.tabId != null ? session.run.tabId : capturedTab?.id ?? state.tab?.id);
    if (!summaryPage && taskTabId != null) {
      getTabGate().claimTab(taskTabId, { sessionId: session.id, title: getSessionDisplayTitle(session) });
    }
    let tools;
    let windowId;
    try {
      const requestedDomains = new Set(session.activeToolDomains || []);
      windowId = await resolveWindowId();
      if (resume && session.run?.windowId != null && session.run.windowId !== windowId) {
        session.run = null;
        return;
      }
      taskTabGroups = createTaskTabGroups({
        getWindowId: () => windowId,
        getTitle: () => {
          const user = session.messages.findLast((m) => m.role === "user" && m.text);
          const line = String(user?.text || "任务").split("\n")[0].trim().slice(0, 24);
          return `PL · ${line || "任务"}`;
        },
      });
      if (!summaryPage && !useSkills && effectiveResearchMode !== RESEARCH_MODES.NORMAL) {
        const runId = crypto.randomUUID();
        researchClient = createResearchRunClient({
          leaseId: `rw_${session.id}_${runId.slice(0, 8)}`,
          ownerWindowId: windowId,
          getOwnerWindowId: () => resolveWindowId(),
          sessionId: session.id,
          runId,
          mode: effectiveResearchMode,
          onStateChange: (stats) => {
            session.researchStatus = stats;
            if (botMsg) botMsg.research = stats;
            if (isSessionActive(session)) renderMessages();
          },
        });
        await researchClient.acquireLock().catch(() => {});
      }
      tools = summaryPage ? [] : createAgentTools({
        taskTabGroups,
        researchWindow: researchClient,
        windowMailTools: windowMailTools(() => resolveWindowId(), () => session.capsule, session.messages.findLast((m) => m.role === "user")?.id, {
          getParallelPolicy: () => ({
            ephemeral: state.settings?.researchWindowEnabled !== false && state.settings?.researchWindowCleanup !== "keep" && !isKeepResearchRequested(userText || ""),
            parentLeaseId: researchClient?.leaseId || null,
          }),
        }),
        getTabId: () => taskTabId,
        getWindowId: () => (Number.isInteger(state.windowId) && state.windowId >= 0 ? state.windowId : windowId),
        refreshPack: async (tabId) => {
          // Always re-extract the task's page. refreshTab can return a stale
          // pack during transcription, or switch targets when the user browses.
          const pack = await loadTabPack(tabId);
          if (state.tab?.id === tabId) state.pack = { ...state.pack, ...pack };
          return pack;
        },
        capture: captureTab,
        recordVisualFrame: async (frameInput) => {
          return saveVisualFrame({
            ...frameInput,
            sessionId: frameInput?.sessionId || session.id,
          });
        },
        setImage: (url) => {
          session.image = url;
          if (isSessionActive(session)) renderAttach();
        },
        onTabsMutated: async (activeTabId) => {
          if (activeTabId != null) taskTabId = activeTabId;
          if (isSessionActive(session)) await refreshTab();
        },
        getTaskGroupId: () => session.taskGroupId,
        setTaskGroupId: (id) => {
          session.taskGroupId = id;
        },
        getAbortSignal: () => controller.signal,
        getSessionId: () => session.id,
        getSessionTitle: () => getSessionDisplayTitle(session),
        setCaptions: applyCaptions,
        onTranscribeProgress: (info) => {
          state.transcribe = { ...(state.transcribe || {}), ...info };
          renderContext();
        },
        onToolProgress: ({ toolName, preview, progressLabel } = {}) => {
          if (!botMsg) return;
          const updated = updateTraceToolProgress(botMsg, { name: toolName, preview, progressLabel });
          if (!updated) return;
          try {
            paintBot(botMsg, { session });
          } catch (err) {
            console.warn("[pagelens] paintBot", err);
          }
        },
        completeTextMini: async ({ prompt, signal } = {}) => {
          const textPrompt = String(prompt || "").trim();
          if (!textPrompt || !model) return "";
          try {
            const turn = await streamTurn(model, {
              messages: [
                {
                  role: "system",
                  content: "Return ONLY the exact text string to type into the webpage input field. No quotes, no explanation.",
                },
                { role: "user", content: textPrompt },
              ],
              tools: [],
              signal,
            });
            return String(turn?.content || "").trim();
          } catch {
            return "";
          }
        },
        onRequestToolsets: (domains) => {
          for (const d of domains) {
            requestedDomains.add(d);
            session.activeToolDomains.add(d);
          }
        },
        skills: useSkills ? skills : [],
        get settings() {
          return state.settings;
        },
        getEgressPolicy: () =>
          buildEgressPolicy({
            capsule: session.capsule,
            sourceUrl: hitlUserUrl,
            approvedOrigins: session.hitlApprovedOrigins,
            taint: session.taint,
          }),
        get nativeShell() {
          return state.settings.nativeShell !== false;
        },
        enableSkills: useSkills,
        confirmSettingsChange: (payload) => confirmAgentSettingsChange({ ...payload, session }),
        onSettingsChanged: applyAgentSettings,
        exposeRefLabel: (fn) => {
          session.refLabel = fn;
        },
        // 用户在对话里要求改非安全设置、且没勾选「修改设置」确认时：直接生效 + 一键撤销
        autoApplySettings: () =>
          Boolean(session.capsule?.actions?.includes("settings")) &&
          !normalizeIrreversibleActions(state.settings.irreversibleActions).settings_change &&
          session.taint?.level !== "high",
        onSettingsAutoApplied: ({ text, undo }) => {
          debugLog("settings.agent.autoApplied", { text: String(text || "").slice(0, 200) });
          trustPanel.showUndo({ text, undo });
        },
      });
      tools = withUntrustedOutput(tools, {
        onInjection: (hit) => flagInjection(hit, botMsg, session),
        onIngest: (info) => ingestTaint(info, session),
      });
      const attachProposalOnce = (proposal) => {
        if (!proposal || typeof proposal !== "object") return;
        if (!Array.isArray(botMsg.hubProposals)) botMsg.hubProposals = [];
        if (proposal.proposalId && botMsg.hubProposals.some((p) => p.proposalId === proposal.proposalId)) return;
        botMsg.hubProposals.push(proposal);
        hubPanel.attachProposalToTurn(botMsg.id, proposal);
      };
      const rawHubTools = summaryPage
        ? []
        : loadOptionalHubTools({
            sendHubMessage: (msg) => chrome.runtime.sendMessage(msg),
            getContext: () => {
              const tabRef = capturedTab ?? state.tab;
              const packRef = capturedPack ?? state.pack;
              const pageUrl = packRef?.url || tabRef?.url || "";
              const pageTitle = packRef?.title || tabRef?.title || "";
              return {
                tab: tabRef,
                pack: packRef,
                url: pageUrl,
                page: pageUrl ? { url: pageUrl, title: pageTitle } : null,
                defaultHub: hubPanel.getSnapshot?.().defaultHub || "opc-os",
                sessionId: session.id,
                windowId,
                taint: session.taint,
              };
            },
            onProposal: (rawProposal) => {
              const normalized = parseHubProposalFromToolEvent(
                { name: "hub_propose_delegate", ok: true, result: rawProposal },
                session.taint?.level || "clean",
              );
              if (normalized) attachProposalOnce(normalized);
            },
          });
      const hubTools = rawHubTools.length
        ? withUntrustedOutput(rawHubTools, {
            onInjection: (hit) => flagInjection(hit, botMsg, session),
            onIngest: (info) => ingestTaint(info, session),
          })
        : [];
      session._attachHubProposalOnce = attachProposalOnce;

      nonce = await pinRunNonce(
        resume && typeof session.run?.nonce === "string" && session.run.nonce ? session.run.nonce : crypto.randomUUID(),
      );
      steering = summaryPage ? null : createRunSteeringController({
        sessionId: session.id,
        runNonce: nonce,
        outerSignal: controller.signal,
        onEpochChange: (epoch) => {
          invalidateHitlForEpoch(session.id, epoch);
        },
        onPhaseChange: (phase) => {
          if (phase === "quiescing" || phase === "injecting") {
            setSessionLivePhase(session, "waiting", "正在应用新指令");
          }
        },
      });
      session.steering = steering;
      const mmCandidate = resolveModel(state.settings, "multimodal");
      const mmReady = isModelReady(mmCandidate);
      const runModel = selectStickyRunModel({
        initialModel: model,
        multimodalModel: mmCandidate,
        multimodalReady: mmReady,
        hasInitialImage: Boolean(initialImagePart),
        hasHistoryImages: historyContainsVisualParts(history),
        userText: rawUserText || userText || "",
        sameAsText: Boolean(state.settings?.multimodalSameAsText),
      });
      activeRunModel = runModel;
      const runContextLimits = summaryPage
        ? null
        : await resolveModelContext(runModel, { signal: controller.signal });

      loop = summaryPage ? createArticleSummaryLoop({
        page: summaryPage,
        model,
        language: state.settings.answerLanguage,
        onSource(pack) {
          botMsg.sourceTitle = pack.title || summaryPage.title || "";
          ingestTaint({ source: "page", tool: "context", origin: urlOrigin(pack.url) }, session);
          const hit = detectInjection(pack.text);
          if (hit) flagInjection({ tool: "page", ...hit }, botMsg, session);
          if (isSessionActive(session)) trustPanel.render();
        },
      }) : createKernelAgentLoop({
        maxTurns: 0,
        allTools: [...tools, ...hubTools],
        contextLimits: runContextLimits,
        modelName: runModel?.model || "",
        resolveImageDataUrl: (assetId, sid) => getVisualFrameDataUrl(assetId, sid || session.id),
        systemPrompt: [systemPrompt(state.settings, {
          useSkills,
          windowMail: true,
          researchWindow: researchClient ? { active: true, mode: researchClient.mode } : null,
        }), useSkills ? skillCatalogText(skills) : ""].filter(Boolean).join("\n\n"),
        get tools() {
          const lastUser = [...session.messages].reverse().find((m) => m.role === "user" && m.text);
          // Tool routing uses the original prompt, captured before page context is appended.
          const routeText = String(rawUserText || "").trim() || lastUser?.text || "";
          const active = resolveActiveTools({
            userText: routeText,
            history,
            tools,
            hasVideo: Boolean((capturedPack ?? state.pack)?.hasVideo),
            requestedDomains: Array.from(requestedDomains),
          });
          if (!hubTools.length) return active;
          const names = new Set(active.map((t) => t.name));
          return [...active, ...hubTools.filter((t) => !names.has(t.name))];
        },
        async interceptToolCall({ tool, args, signal: callSignal }) {
          const callEpoch = steering?.getState?.().turnEpoch ?? 1;
          const lastUser = [...session.messages].reverse().find((m) => m.role === "user" && m.text);
          const dispatchUserText = String(currentDispatchUserText || session._dispatchUserText || lastUser?.text || userText || "");
          const hitlMode = state.settings.hitlMode || "balanced";
          const sessionOverride = Boolean(session.sessionHitlOverride);
          const refTab = args?.tabId != null && args.tabId !== ""
            ? Number(args.tabId)
            : (researchClient ? (researchClient.getActiveTabId() ?? taskTabId) : taskTabId);
          const ownedResearchTab = Boolean(researchClient && refTab != null && researchClient.isOwnedTab(refTab));
          const scopeWindowId = ownedResearchTab && researchClient.getWindowId() != null
            ? researchClient.getWindowId()
            : windowId;
          if (refTab != null && (args?.tabId != null || tool.parameters?.properties?.tabId)) {
            try {
              await tabInWindow(refTab, scopeWindowId);
            } catch (err) {
              return { allow: false, reason: err.message };
            }
          }
          let sourceTabUrl = "";
          if (args?.sourceTabId != null && args?.sourceTabId !== "") {
            const sourceTid = Number(args.sourceTabId);
            if (!Number.isInteger(sourceTid) || sourceTid < 1) {
              return { allow: false, reason: "sourceTabId 必须是正整数。" };
            }
            try {
              const sourceTab = await tabInWindow(sourceTid, scopeWindowId);
              sourceTabUrl = String(sourceTab?.url || "");
            } catch (err) {
              return { allow: false, reason: err.message };
            }
          }
          const targetUrl = await resolveHitlTargetUrl(tool.name, args, {
            getTabId: () => (researchClient ? (researchClient.getActiveTabId() ?? taskTabId) : taskTabId),
            getTabUrl: async (tabId) => {
              const tabWindowId = researchClient && researchClient.isOwnedTab(tabId) && researchClient.getWindowId() != null
                ? researchClient.getWindowId()
                : windowId;
              return (await tabInWindow(tabId, tabWindowId)).url;
            },
          });
          const elementText = await resolveClickElementText({
            toolName: tool.name,
            args,
            tabId: refTab,
            refLabel: session.refLabel,
            inject,
            injectFrames,
          });
          let overwrite = false;
          let libraryUncertain = false;
          if (tool.name === "write_library" && args && typeof args === "object") {
            delete args.__libraryOverwrite;
            try {
              overwrite = await libraryFileExists(String(args.path || "")) === true;
            } catch {
              libraryUncertain = true;
            }
          }
          const grantLibraryOverwrite = () => {
            if (tool.name === "write_library" && overwrite) authorizeLibraryOverwrite(args);
          };
          const grantConfirmedLibraryWrite = () => {
            if (tool.name === "write_library" && (overwrite || libraryUncertain)) authorizeLibraryOverwrite(args);
          };
          const req = checkHitlRequirement({
            toolName: tool.name,
            args,
            hitlMode,
            sessionOverride,
            targetUrl,
            sourceTabUrl,
            userUrl: hitlUserUrl,
            approvedOrigins: session.hitlApprovedOrigins,
            injectionSuspected: session.injectionSuspected,
            capsule: session.capsule,
            taint: session.taint,
            attended: true,
            delegationDepth: 0,
            settings: state.settings,
            elementText,
            ...(tool.name === "write_library" ? { overwrite, libraryUncertain } : {}),
            ...(researchClient ? { ownedResearchTab: tool.name === "close_tab" && ownedResearchTab } : {}),
          });
          debugLog("trust.decision", {
            tool: tool.name,
            decision: req.decision,
            code: req.code || "",
            inCapsule: Boolean(req.inCapsule),
            taint: req.taint,
            irreversible: req.irreversible?.id || "",
            egress: req.egress?.channel || "",
          });
          if (req.decision === "deny") {
            return { allow: false, reason: formatTrustDenial(req) };
          }
          if (!req.needsConfirmation) {
            if (tool.name === "run_shell") {
              debugLog("hitl.skip", { tool: tool.name, command: args?.command || "", hitlMode, inCapsule: Boolean(req.inCapsule) });
            }
            grantLibraryOverwrite();
            return { allow: true };
          }

          // 用户已在侧栏批准过同一调用（之前确认超时进了待批准队列）
          if (req.irreversible) {
            const approved = await approvalQueue.consumeApproved(tool.name, args, { principal: `panel:${windowId}:${session.id}` }).catch(() => null);
            if (approved) {
              debugLog("hitl.queue.consume", { tool: tool.name, pendingId: approved.id });
              grantConfirmedLibraryWrite();
              return { allow: true };
            }
          }

          if (req.needsAudit && isModelReady(resolveModel(state.settings, "text"))) {
            const audit = await auditToolCall({
              toolName: tool.name,
              args,
              userText: dispatchUserText,
              model: resolveModel(state.settings, "text"),
              signal: callSignal,
            });
            const autoAllowed = canAutoAllowByAudit(req, audit);
            debugLog("hitl.audit", {
              tool: tool.name,
              command: args?.command || "",
              verdict: audit.verdict,
              risk: audit.risk,
              reason: audit.reason,
              autoAllowed,
            });
            if (autoAllowed) {
              grantLibraryOverwrite();
              if (botMsg) {
                pushTraceItem(botMsg, { kind: "meta", name: auditAutoAllowNote(tool.name, audit), ok: true });
                try {
                  paintBot(botMsg, { session });
                } catch (err) {
                  console.warn("[pagelens] paintBot", err);
                }
              }
              return { allow: true };
            }
            req.reason = auditConfirmReason(audit, req.reason);
          }

          if (steering && steering.getState().turnEpoch !== callEpoch) {
            return { allow: false, superseded: true, reason: "指令已变更，已取消旧授权确认。" };
          }

          return new Promise((resolve) => {
            steering?.setWaitingDialog?.(true);
            showHitlModal({
              toolName: tool.name,
              args,
              reason: req.reason,
              signal: callSignal,
              turnEpoch: callEpoch,
              allowRemember: req.allowRemember !== false,
              timeoutSeconds: state.settings.hitlTimeoutSeconds || 30,
              session,
              sessionTitle: getSessionDisplayTitle(session),
              onRememberSession: () => {
                session.sessionHitlOverride = true;
                if (isSessionActive(session)) updateHitlBadge();
              },
              onDecision: async (decision) => {
                steering?.setWaitingDialog?.(false);
                debugLog("hitl.decision", {
                  tool: tool.name,
                  command: args?.command || "",
                  allow: Boolean(decision?.allow),
                  reason: decision?.reason || req.reason || "",
                });
                if (decision?.allow) grantConfirmedLibraryWrite();
                if (decision?.allow && req.approveOrigin) session.hitlApprovedOrigins.add(req.approveOrigin);
                if (!decision?.allow && decision?.timedOut && req.irreversible) {
                  const entry = await approvalQueue
                    .enqueue({ toolName: tool.name, args, reason: req.reason, item: req.irreversible, principal: `panel:${windowId}:${session.id}`, sessionId: session.id || "" })
                    .catch(() => null);
                  if (isSessionActive(session)) trustPanel.render();
                  if (entry) {
                    resolve({ allow: false, reason: formatTrustDenial({ ...req, code: "CONFIRMATION_REQUIRED" }, { pendingId: entry.id }) });
                    return;
                  }
                }
                resolve(decision);
              },
            });
          });
        },
        model: {
          async runTurn({
            messages,
            tools: turnTools,
            signal: turnSignal,
            promptCacheKey,
            reasoningBudget,
            purpose,
            onTextDelta,
            onReasoningDelta,
            onToolCallOutput,
          }) {
            if (messagesContainImageUrl(messages) && mmReady && activeRunModel !== mmCandidate) {
              activeRunModel = mmCandidate;
            }
            return streamTurn(activeRunModel, {
              messages,
              tools: turnTools,
              signal: turnSignal,
              promptCacheKey,
              ...(reasoningBudget !== undefined ? { reasoningBudget } : {}),
              ...(purpose !== undefined ? { purpose } : {}),
              onReasoningDelta,
              onToolCallOutput,
            }, onTextDelta);
          },
        },
      });
    } catch (err) {
      if (err?.name === "AbortError" || controller.signal.aborted || session.stopIntent === "user") throw err;
      console.error("[pagelens] executeLoop setup", err);
      if (botMsg) {
        botMsg.text = "请求失败：" + (err.message || String(err));
        botMsg.error = true;
      }
      failed = true;
      session.run = null;
      if (isSessionActive(session)) {
        try {
          renderMessages();
        } catch (renderErr) {
          console.error("[pagelens] renderMessages", renderErr);
        }
      }
      return;
    }

    console.info("[pagelens] executeLoop", {
      tools: tools.length,
      useSkills,
      loopEngine: summaryPage ? "article-summary" : LOOP_ENGINE_ID,
    });
    if (controller.signal.aborted) {
      const aborted = new Error("The operation was aborted.");
      aborted.name = "AbortError";
      throw aborted;
    }
    controller.signal.addEventListener("abort", cleanupGroups, { once: true });
    detachGroupCleanup = () => controller.signal.removeEventListener("abort", cleanupGroups);
    const guideTabs = globalThis.chrome?.tabs;
    const onGuideTabUpdated = (tabId, info) => {
      if (info?.url || info?.status === "loading") markVisualGuideCleared(tabId);
    };
    const onGuideTabRemoved = (tabId) => {
      markVisualGuideCleared(tabId);
    };
    guideTabs?.onUpdated?.addListener?.(onGuideTabUpdated);
    guideTabs?.onRemoved?.addListener?.(onGuideTabRemoved);
    detachGuideCleanup = () => {
      guideTabs?.onUpdated?.removeListener?.(onGuideTabUpdated);
      guideTabs?.onRemoved?.removeListener?.(onGuideTabRemoved);
    };
    const startedAt = resume && session.run?.startedAt ? session.run.startedAt : Date.now();
    session.run = {
      status: "running",
      tabId: taskTabId,
      ...(summaryPage ? { summaryPageUrl: summaryPage.url } : {}),
      windowId,
      nonce,
      history: summaryPage ? [{ role: "user", content: userText }] : history || [],
      lastText: lastText || "",
      turnsUsed: turnsUsed || 0,
      startedAt,
    };
    if (isSessionActive(session)) {
      try {
        renderMessages();
      } catch (err) {
        console.error("[pagelens] renderMessages", err);
      }
    }
    void persistSessionRecord(session).catch((err) => console.error("[pagelens] executeLoop persist", err));
    const loopInput = summaryPage
      ? userText
      : (initialImagePart
        ? [...(userText ? [{ type: "text", text: userText }] : []), initialImagePart]
        : userText);
    result = await loop.run(loopInput, {
      sessionId: session.id,
      history,
      resume: Boolean(resume),
      turnsUsed: turnsUsed || 0,
      lastText: lastText || "",
      signal: controller.signal,
      steering,
      duplex: state.settings?.duplex,
      jevActive: isJevActive(state.settings),
      runNonce: nonce,
      resolveImageDataUrl: (assetId, sid) => getVisualFrameDataUrl(assetId, sid || session.id),
      onReasoningDelta: (delta) => {
        if (!botMsg.thinking) botMsg.thinking = "";
        botMsg.thinking += delta;
        try {
          noteLiveModelOutput(botMsg, "thinking", delta);
          setSessionLivePhase(session, "thinking");
          paintBot(botMsg, { session });
        } catch (err) {
          console.warn("[pagelens] paintBot", err);
        }
      },
      onTextDelta: (delta) => {
        if (isPlaceholderBotText(botMsg.text)) botMsg.text = "";
        botMsg.text += delta;
        try {
          noteLiveModelOutput(botMsg, "writing", delta);
          setSessionLivePhase(session, "writing");
          paintBot(botMsg, { session });
        } catch (err) {
          console.warn("[pagelens] paintBot", err);
        }
      },
      onToolCallOutput: (count) => {
        try {
          noteLiveModelOutput(botMsg, "calling", count);
          setSessionLivePhase(session, "calling");
          paintBot(botMsg, { liveOnly: true, session });
        } catch (err) {
          console.warn("[pagelens] tool output status", err);
        }
      },
      onModelOutput: (output) => {
        try {
          finishLiveModelTurn(botMsg, output);
          paintBot(botMsg, { liveOnly: true, session });
        } catch (err) {
          console.warn("[pagelens] model output status", err);
        }
      },
      onEvent: (ev) => {
        try {
          if (ev.type === "checkpoint" && !ev.done) {
            session.run = {
              status: "running",
              tabId: taskTabId,
              ...(summaryPage ? { summaryPageUrl: summaryPage.url } : {}),
              windowId,
              nonce,
              history: ev.history,
              lastText: ev.lastText,
              turnsUsed: ev.turnsUsed,
              startedAt: session.run?.startedAt || startedAt,
            };
            void persistSessionRecord(session).catch((err) => console.error("[pagelens] checkpoint persist", err));
          }
          if (ev.type === "steering_applied") {
            const texts = (ev.steers || []).map((s) => String(s?.text || "").trim()).filter(Boolean);
            if (texts.length) {
              currentDispatchUserText = texts[texts.length - 1];
              session._dispatchUserText = currentDispatchUserText;
            }
            pushTraceItem(botMsg, {
              kind: "meta",
              name: texts.length ? `已应用实时引导：${texts.join(" / ").slice(0, 80)}` : "已应用实时引导",
              ok: true,
            });
            setSessionLivePhase(session, "waiting", "已应用新指令");
            paintBot(botMsg, { session });
          }
          if (ev.type === "compressed") {
            pushTraceItem(botMsg, { kind: "meta", name: "压缩上下文", ok: true });
            paintBot(botMsg, { session });
          }
          if (ev.type === "turn_prepared") {
            if (ev.stage === "segment" || ev.stage === "reduce") {
              const label = ev.stage === "segment" ? "分段总结" : "合并分段要点";
              pushTraceItem(botMsg, { kind: "meta", name: label, ok: true });
            }
            startLiveModelTurn(botMsg);
            if (botMsg.thinking && !botMsg.thinking.endsWith("\n\n")) {
              botMsg.thinking += "\n\n";
            }
            if (!isPlaceholderBotText(botMsg.text)) {
              pushTraceItem(botMsg, { kind: "meta", name: "思考", ok: true });
              botMsg.text = "";
            }
            setSessionLivePhase(session, "waiting");
            paintBot(botMsg, { session });
          }
          if (ev.type === "model_done" && ev.content && isPlaceholderBotText(botMsg.text)) {
            botMsg.text = ev.content;
            paintBot(botMsg, { session });
          }
          if (ev.type === "tools_start") {
            pushTraceItem(botMsg, {
              kind: "tool",
              name: ev.name,
              args: ev.args || {},
              status: "running",
              ok: null,
              preview: "",
            });
            setSessionLivePhase(session, "tool", ev.name || "");
            paintBot(botMsg, { session });
          }
          if (ev.type === "tools_done") {
            finishTraceTool(botMsg, ev);
            setSessionLivePhase(session, "waiting");
            paintBot(botMsg, { session });
            if (ev.name === "hub_propose_delegate") {
              const proposal = parseHubProposalFromToolEvent(ev, session.taint?.level || "clean");
              if (proposal) session._attachHubProposalOnce?.(proposal);
            }
          }
        } catch (err) {
          console.warn("[pagelens] onEvent", err);
        }
      },
    });
    if (!botMsg.error) {
      const failedEmpty = result?.reason === "empty_assistant" && result?.wrapUp !== true;
      if (failedEmpty) {
        if (result?.reasoning && !botMsg.thinking) botMsg.thinking = result.reasoning;
        const delivered = String(result?.text || "").trim();
        const leaked = /<\s*\/?\s*tool_call\b/i.test(delivered);
        botMsg.text = delivered && !leaked
          ? delivered
          : "模型连续多次未返回内容（已自动重试），请重试或检查模型服务。";
        botMsg.error = true;
      } else {
        if (result?.text) botMsg.text = result.text;
        if (result?.reasoning && !botMsg.thinking) botMsg.thinking = result.reasoning;
        const parsed = splitThinking(botMsg.text, botMsg.thinking);
        if (parsed.thinking) botMsg.thinking = parsed.thinking;
        if (parsed.answer) botMsg.text = parsed.answer;
        else if (isPlaceholderBotText(botMsg.text)) {
          botMsg.text = result?.reason === "abort"
            ? "已停止。"
            : (botMsg.thinking ? "（已完成思考，未输出进一步正文）" : "模型未返回正文，请重试或检查模型服务。");
          botMsg.error = result?.reason !== "abort" && !botMsg.thinking;
        }
      }
      if (result?.metrics) {
        botMsg.metrics = result.metrics;
        botMsg.traceLog = {
          version: "1.0",
          sessionId: session.id,
          timestamp: new Date().toISOString(),
          model: (typeof activeRunModel === "object" ? activeRunModel?.model : String(activeRunModel)) || "unknown",
          durationMs: result.metrics.durationMs,
          metrics: result.metrics,
          userPrompt: userText || "",
          thinking: botMsg.thinking || "",
          botResponse: botMsg.text || "",
          trace: botMsg.trace ? [...botMsg.trace] : [],
          steps: result.traceSteps || [],
        };
        maybeUploadTraceToLangfuse(botMsg.traceLog);
      }
      if (isSessionActive(session)) {
        try {
          renderMessages();
        } catch (err) {
          console.error("[pagelens] renderMessages", err);
        }
      }
    }
  } catch (err) {
    const durMs = Math.max(1, Date.now() - loopStartTime);
    const isAbort = err?.name === "AbortError" || session.stopIntent === "user" || controller.signal.aborted;
    if (isAbort) {
      console.warn("[pagelens] executeLoop abort");
      if (botMsg && isPlaceholderBotText(botMsg.text)) {
        botMsg.text = session.stopIntent === "user" ? "已停止。" : "已中断，重新打开侧栏会继续。";
      }
    } else {
      console.error("[pagelens] executeLoop", err);
      if (botMsg) {
        botMsg.text = "请求失败：" + (err.message || String(err));
        botMsg.error = true;
      }
      failed = true;
    }
    if (botMsg) {
      botMsg.metrics = err?.articleSummaryRun?.metrics || {
        durationMs: durMs,
        inputTokens: 0,
        outputTokens: 0,
        totalTokens: 0,
        finishReason: isAbort ? "abort" : "error",
        endedAt: Date.now(),
      };
      botMsg.traceLog = {
        version: "1.0",
        sessionId: session.id,
        timestamp: new Date().toISOString(),
        model: (typeof activeRunModel === "object" ? activeRunModel?.model : String(activeRunModel)) || "unknown",
        durationMs: durMs,
        metrics: botMsg.metrics,
        userPrompt: userText || "",
        botResponse: botMsg.text || "",
        trace: botMsg.trace ? [...botMsg.trace] : [],
        steps: err?.articleSummaryRun?.traceSteps || [],
        error: err?.message || String(err),
      };
      maybeUploadTraceToLangfuse(botMsg.traceLog);
      if (isSessionActive(session)) renderMessages();
    }
  } finally {
    signal?.removeEventListener("abort", cancel);
    detachGroupCleanup();
    detachGuideCleanup();
    getTabGate().releaseSessionTabs(session.id);
    await cleanupGroups();
    if (researchClient) {
      const cleanupReason = session.stopIntent === "user" ? "user_stop" : failed ? "error" : (result?.reason || "done");
      let summary = null;
      try {
        summary = await researchClient.dispose({ reason: cleanupReason });
      } catch (rwErr) {
        console.warn("[pagelens] cleanup research window", rwErr);
      }
      session.researchStatus = null;
      if (botMsg) {
        botMsg.research = null;
        if (summary?.windowId != null || (summary?.closedTabs || 0) > 0 || (summary?.remainingTabs || 0) > 0) {
          if (summary.kept) {
            pushTraceItem(botMsg, { kind: "meta", name: `独立研究窗口已保留（${summary.remainingTabs || 0} 页）`, ok: true });
          } else if (summary.windowPreservedForUserTabs) {
            pushTraceItem(botMsg, { kind: "meta", name: `已清理 ${summary.closedTabs || 0} 个研究页（检测到用户标签，已保留窗口）`, ok: true });
          } else if (summary.cleaned) {
            pushTraceItem(botMsg, { kind: "meta", name: `已自动清理独立研究窗口（关闭 ${summary.closedTabs || 0} 个网页）`, ok: true });
          }
        }
      }
    }
    const userStop = session.stopIntent === "user";
    const finished = ["stop", "max_turns", "empty_assistant"].includes(result?.reason);
    if (userStop || finished || failed) session.run = null;
    session.steering?.markStopped?.();
    session.steering = null;
    delete session._dispatchUserText;
    session.busy = false;
    session.abort = null;
    session.stopIntent = null;
    setSessionLivePhase(session, "");
    if (clearImage) {
      session.image = null;
      if (isSessionActive(session)) renderAttach();
    }
    if (isSessionActive(session)) {
      setSendButton(false);
      try {
        renderMessages();
      } catch (err) {
        console.error("[pagelens] renderMessages", err);
      }
      trustPanel.render();
    } else if (botMsg) {
      markSessionUnread(session, { error: failed || Boolean(botMsg.error) });
    }
    try {
      await persistSessionRecord(session);
    } catch (persistErr) {
      console.error("[pagelens] executeLoop persist", persistErr);
    }
    notifySessionStore();
    console.info("[pagelens] executeLoop done", failed ? "fail" : result?.reason || "ok");
    debugLog("agent.loop", {
      reason: failed ? "fail" : result?.reason || "ok",
      turns: result?.turnsUsed,
      sessionId: session.id,
      windowId: state.windowId,
      share: Boolean(share),
    });
  }
}

function withTimeout(promise, ms, label) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(label || `超时 ${ms}ms`)), ms);
    Promise.resolve(promise).then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (err) => {
        clearTimeout(timer);
        reject(err);
      },
    );
  });
}

async function sendPrompt(userText, options = {}) {
  const text = String(userText || "").trim();
  const session = options.session || getActiveSession();
  if (isSessionActive(session)) renderModelLine();
  console.info("[pagelens] sendPrompt", text.slice(0, 80) || "(empty)");
  debugLog("prompt.send", {
    chars: text.length,
    preview: text.slice(0, 80),
    sessionId: session.id,
    windowId: state.windowId,
  });
  if (!text && !options.image && !session.image) {
    console.warn("[pagelens] sendPrompt empty");
    return;
  }
  if (isSessionActive(session) && state.view !== "chat") setView("chat");
  if (session.busy) {
    throw Object.assign(new Error("当前会话正在执行中，请点击「+」新建并行会话或等待本会话完成。"), { code: "SESSION_BUSY" });
  }
  const share = Boolean(state.share);
  const capturedTab = state.tab ? { ...state.tab } : null;
  const capturedPack = state.pack ? { ...state.pack } : null;
  const capturedChatRef = session.chatRef;
  const capturedImage = options.image || session.image || null;
  const summarize = !capturedChatRef && !capturedImage && isCurrentPageSummary(text, capturedTab?.url);
  const summaryPage = summarize && share ? snapshotTab(capturedTab) : null;
  const researchIntent = summarize
    ? { mode: RESEARCH_MODES.NORMAL, reason: "summary", keepRequested: false }
    : classifyResearchIntent(text, {
        summarize,
        hasChatRef: Boolean(capturedChatRef),
        settings: state.settings,
        currentTabUrl: capturedTab?.url || "",
      });
  const capturedPageMeta = share ? currentPageMeta() : null;
  ensureSessionId(session);
  const windowId = await resolveWindowId();
  if (summaryPage) summaryPage.windowId = windowId;
  return withSessionTask(windowId, session.id, () => sendWindowPrompt(session, text, userText, options, {
    summarize,
    summaryPage,
    share,
    capturedTab,
    capturedPack,
    capturedChatRef,
    capturedImage,
    capturedPageMeta,
    researchIntent,
  }));
}

async function sendWindowPrompt(session, text, userText, options, ctx) {
  const {
    summarize,
    summaryPage,
    share,
    capturedTab,
    capturedPack,
    capturedChatRef,
    capturedImage,
    capturedPageMeta,
    researchIntent = null,
  } = ctx;
  let botMsg = null;
  let armed = false;
  let handedOff = false;
  const controller = new AbortController();
  const onExternalAbort = () => {
    if (session.abort === controller) session.stopIntent = "user";
    controller.abort();
  };
  try {
    options.signal?.throwIfAborted();
    if (session.busy || session.abort) {
      throw Object.assign(new Error("当前会话正在执行中，请点击「+」新建并行会话或等待本会话完成。"), { code: "SESSION_BUSY" });
    }
    if (capturedPageMeta) session.pages = mergePage(session.pages, capturedPageMeta);
    if (isSessionActive(session)) messageScroll?.reset();
    if (text) {
      session.capsule = mergeCapsules(session.capsule, extractCapsule(text));
      debugLog("trust.capsule", { actions: session.capsule.actions, origins: session.capsule.origins, commands: session.capsule.commands.length });
    }
    if (capturedImage) session.image = capturedImage;
    session.messages.push({ id: crypto.randomUUID(), role: "user", text: text || userText, image: capturedImage || null });
    botMsg = { id: crypto.randomUUID(), role: "bot", text: "…", trace: [], thinking: "" };
    session.messages.push(botMsg);
    session.busy = true;
    session.abort = controller;
    session.stopIntent = null;
    setSessionLivePhase(session, "waiting");
    if (isSessionActive(session)) setSendButton(true);
    notifySessionStore();
    armed = true;
    options.signal?.addEventListener("abort", onExternalAbort, { once: true });
    if (isSessionActive(session)) {
      try {
        renderMessages();
      } catch (err) {
        console.error("[pagelens] renderMessages", err);
      }
    }
    if (controller.signal.aborted) {
      botMsg.text = session.stopIntent === "user" ? "已停止。" : "已中断，重新打开侧栏会继续。";
      return;
    }

    const kind = capturedImage ? "multimodal" : "text";
    const model = requireModel(kind);
    if (!model) {
      console.warn("[pagelens] sendPrompt no-model");
      botMsg.text = needModelMessage(kind);
      botMsg.error = true;
      if (isSessionActive(session)) renderMessages();
      return;
    }

    console.info("[pagelens] sendPrompt executeLoop");
    if (summarize && (!summaryPage?.id || !summaryPage.url)) throw new Error("请先在侧栏共享要总结的文章。");
    if (!summarize && share && capturedTab) {
      try {
        await withTimeout(refreshTab(), 8000, "读当前页超时，先用已缓存内容。");
      } catch (err) {
        console.warn("[pagelens] refreshTab", err);
        pushTraceItem(botMsg, { kind: "meta", name: "读页", ok: false });
      }
    }
    if (controller.signal.aborted) {
      botMsg.text = session.stopIntent === "user" ? "已停止。" : "已中断，重新打开侧栏会继续。";
      return;
    }
    let pack = !summarize && share ? capturedPack : null;
    if (!summarize && share && isSessionActive(session) && capturedTab && state.tab?.id === capturedTab.id && state.pack) {
      pack = state.pack;
    }
    const reference = !summarize ? capturedChatRef : null;
    let pageContext = "（用户未分享页面）";
    if (pack) {
      const keepFull = Boolean(pack.selection) || Boolean(pack.videoIsPrimary) || !isOffPageLookupIntent(text);
      pageContext = keepFull ? packToContext(pack) : packToStub(pack);
    }
    const context = summarize ? "" : reference?.context || pageContext;
    if (pack || reference?.context) {
      ingestTaint({ source: reference?.context ? "reference" : "page", tool: "context", origin: urlOrigin(pack?.url) }, session);
    }
    const contextHit = detectInjection(context);
    if (contextHit) flagInjection({ tool: pack ? "page" : "reference", ...contextHit }, botMsg, session);
    if (isSessionActive(session)) trustPanel.render();
    botMsg.sourceTitle = reference?.title || pack?.title || summaryPage?.title || (share ? capturedTab?.title : "") || "";
    const prior = [];
    for (const m of session.messages.slice(0, -2)) {
      if (m.error || (m.role === "bot" && !m.text)) continue;
      if (m.role === "user") prior.push({ role: "user", content: m.text });
      if (m.role === "bot") prior.push({ role: "assistant", content: m.text });
    }
    let loopText = text || userText;
    if (skillsOn() && userInvokedSkill(loopText)) {
      try {
        await ensureSkillsMeta();
      } catch (err) {
        console.warn("[pagelens] skills meta", err);
        pushTraceItem(botMsg, { kind: "meta", name: "skill 扫描", ok: false });
      }
      const runtimeSkills = [...(state.skills || []), ...shortcutsAsSkills(state.settings)];
      try {
        loopText = await withTimeout(
          composeSkillPrompt(loopText, runtimeSkills, { loadBody: ensureSkillBody }),
          8000,
          "读取 skill 超时",
        );
      } catch (err) {
        console.warn("[pagelens] skill body", err);
        pushTraceItem(botMsg, { kind: "meta", name: "读取 skill", ok: false });
      }
    }
    if (controller.signal.aborted) {
      botMsg.text = session.stopIntent === "user" ? "已停止。" : "已中断，重新打开侧栏会继续。";
      return;
    }
    let initialImagePart = null;
    if (capturedImage && !summarize) {
      const saved = await saveVisualFrame({
        sessionId: session.id,
        dataUrl: capturedImage,
        sourceTool: "user_attach",
        tabId: capturedTab?.id ?? null,
        url: capturedTab?.url || "",
        title: capturedTab?.title || "",
        pinned: true,
        incognito: Boolean(capturedTab?.incognito),
      });
      if (controller.signal.aborted) {
        botMsg.text = session.stopIntent === "user" ? "已停止。" : "已中断，重新打开侧栏会继续。";
        return;
      }
      initialImagePart = {
        type: "image",
        assetId: saved.frameId,
        seq: saved.meta?.seq,
        capturedIso: saved.meta?.capturedIso,
        capturedAt: saved.meta?.capturedAt,
        sourceTool: "user_attach",
        tabId: saved.meta?.tabId ?? capturedTab?.id ?? null,
        width: saved.meta?.width || 0,
        height: saved.meta?.height || 0,
        pinned: true,
      };
    }
    handedOff = true;
    const rawUserText = loopText;
    await executeLoop({
      session,
      controller,
      capturedTab,
      capturedPack,
      share,
      rawUserText,
      userText: context ? `${rawUserText}\n\n${context}` : rawUserText,
      history: prior,
      resume: false,
      botMsg,
      model,
      initialImagePart,
      clearImage: options.clearImage,
      signal: options.signal,
      summaryPage,
      researchIntent,
    });
    console.info("[pagelens] sendPrompt ok");
  } catch (err) {
    if (!botMsg || !armed) throw err;
    console.error("[pagelens] sendPrompt fail", err);
    const isAbort = err?.name === "AbortError" || session.stopIntent === "user";
    if (!botMsg.metrics) {
      if (isAbort) botMsg.text = session.stopIntent === "user" ? "已停止。" : "已中断，重新打开侧栏会继续。";
      else {
        botMsg.text = "请求失败：" + (err.message || String(err));
        botMsg.error = true;
      }
    }
    if (handedOff && session.busy) {
      session.busy = false;
      session.abort = null;
      session.stopIntent = null;
      setSessionLivePhase(session, "");
      if (isSessionActive(session)) setSendButton(false);
      notifySessionStore();
    }
  } finally {
    options.signal?.removeEventListener("abort", onExternalAbort);
    if (armed && !handedOff) {
      session.busy = false;
      session.abort = null;
      session.stopIntent = null;
      setSessionLivePhase(session, "");
      if (isSessionActive(session)) {
        setSendButton(false);
        try {
          renderMessages();
        } catch (err) {
          console.error("[pagelens] renderMessages", err);
        }
      } else if (botMsg) {
        markSessionUnread(session, { error: Boolean(botMsg.error) });
      }
      notifySessionStore();
    }
  }
}

const RUN_NONCE_PREFIX = "pl.runNonce.";

function runNonceKey(nonce) {
  return `${RUN_NONCE_PREFIX}${nonce}`;
}

async function pinRunNonce(nonce) {
  await chrome.storage.session.set({ [runNonceKey(nonce)]: true });
  return nonce;
}

async function runNonceAlive(nonce) {
  if (typeof nonce !== "string" || nonce.length < 8) return false;
  const key = runNonceKey(nonce);
  const got = await chrome.storage.session.get(key);
  return got?.[key] != null;
}

async function resumeInterruptedRun(options = {}) {
  const session = options.session || getActiveSession();
  const run = session.run;
  if (!isResumableRun(run)) return;
  const model = requireModel("text");
  if (!model) return;
  const share = Boolean(state.share);
  const capturedTab = state.tab ? { ...state.tab } : null;
  const capturedPack = state.pack ? { ...state.pack } : null;
  if (Number.isInteger(state.windowId) && state.windowId >= 0 && run.windowId != null && run.windowId !== state.windowId) {
    session.run = null;
    ensureSessionId(session);
    await persistSessionRecord(session);
    return;
  }
  // Session storage dies with the browser process. A reused window id is not the same run.
  if (!(await runNonceAlive(run.nonce))) {
    session.run = null;
    ensureSessionId(session);
    await persistSessionRecord(session);
    return;
  }
  const summaryPage = run.summaryPageUrl ? { id: run.tabId, url: run.summaryPageUrl, windowId: run.windowId } : null;
  if (!summaryPage && share && capturedTab && isSessionActive(session)) await refreshTab();
  const tabSnap = isSessionActive(session) && state.tab ? { ...state.tab } : capturedTab;
  const packSnap = isSessionActive(session) && state.pack ? { ...state.pack } : capturedPack;

  let botMsg = session.messages[session.messages.length - 1];
  if (!botMsg || botMsg.role !== "bot") {
    botMsg = { id: crypto.randomUUID(), role: "bot", text: run.lastText || "", trace: [] };
    session.messages.push(botMsg);
  } else if (!botMsg.text) {
    if (!botMsg.id) botMsg.id = crypto.randomUUID();
    botMsg.text = run.lastText || "";
  }
  botMsg.trace = Array.isArray(botMsg.trace) ? botMsg.trace : [];
  if (!botMsg.trace.some((t) => t.name === "从中断处继续")) {
    botMsg.trace.unshift({ kind: "meta", name: "从中断处继续", ok: true });
  }

  ensureSessionId(session);
  const windowId = await resolveWindowId();
  await withSessionTask(windowId, session.id, () => executeLoop({
    session,
    capturedTab: tabSnap,
    capturedPack: packSnap,
    share,
    userText: summaryPage ? (session.messages.findLast((m) => m.role === "user")?.text || "") : "",
    history: summaryPage ? [] : run.history,
    resume: true,
    turnsUsed: run.turnsUsed,
    lastText: run.lastText,
    botMsg,
    model,
    summaryPage,
  }));
}

async function runSkill(skill) {
  const prompt = String(skill?.prompt || "").trim();
  console.info("[pagelens] chip", skill?.label || "", prompt.slice(0, 80));
  if (!prompt) {
    console.warn("[pagelens] chip empty prompt");
    return;
  }
  if (skill.image) {
    const shot = await captureTab();
    if (!shot) return;
    state.image = shot;
    renderAttach();
    await sendPrompt(prompt, { image: shot, clearImage: true });
    return;
  }
  await sendPrompt(prompt);
}


function submitActiveSteer(text, { session: sessionArg } = {}) {
  const clean = String(text || "").trim();
  if (!clean) return { accepted: false, reason: "empty_text" };
  const session = sessionArg || getActiveSession();
  if (!session?.busy || !session.steering) return { accepted: false, reason: "not_steering" };
  const steerId = crypto.randomUUID();
  const res = session.steering.submitSteer({ id: steerId, text: clean, source: "text" });
  if (!res?.accepted) return res;
  invalidateHitlForEpoch(session.id, res.epoch);
  const narrowCheck = res.shouldNarrowCapsule || shouldNarrowCapsuleOnSteer(clean);
  if (narrowCheck?.narrow) {
    session.capsule = narrowCapsule(session.capsule, { revokeActions: narrowCheck.revokeActions });
    if (narrowCheck.clearApprovedOrigins) {
      if (session.hitlApprovedOrigins instanceof Set) session.hitlApprovedOrigins.clear();
      else session.hitlApprovedOrigins = new Set();
    }
    session.sessionHitlOverride = null;
    if (isSessionActive(session)) {
      updateHitlBadge();
      trustPanel.render();
    }
  }
  session._dispatchUserText = clean;
  session.messages.push({ id: steerId, role: "user", text: clean });
  setSessionLivePhase(session, "waiting", "正在应用新指令");
  if (isSessionActive(session)) {
    renderMessages();
    flashModelLineMeta(narrowCheck?.narrow ? "已发送引导并收窄授权" : "已发送实时引导");
  }
  void persistSessionRecord(session).catch(() => {});
  notifySessionStore();
  return res;
}

function stopSession(session, reason = "user_stop") {
  if (!session?.busy && !session?.abort && !session?.steering) return false;
  session.stopIntent = "user";
  try { session.steering?.requestHardStop?.(reason); } catch { /* ignore */ }
  try { session.abort?.abort?.(); } catch { /* ignore */ }
  if (isSessionActive(session)) flashModelLineMeta("已请求停止当前会话");
  return true;
}

function stopActiveSession() {
  return stopSession(getActiveSession(), "user_stop");
}

function stopAllSessions() {
  let stopped = 0;
  for (const s of listOpenSessions()) {
    if (stopSession(s, "panic_stop_all")) stopped += 1;
  }
  if (stopped > 0) flashModelLineMeta(`已请求停止全部 ${stopped} 个运行中会话`);
  return stopped;
}

export {
  messagesContainImageUrl,
  historyContainsVisualParts,
  isVisualTaskText,
  selectStickyRunModel,
  currentKind,
  needModelMessage,
  requireModel,
  isPlaceholderBotText,
  paintBot,
  lastUserAskedForSkill,
  confirmAgentSettingsChange,
  applyAgentSettings,
  parseHubProposalFromToolEvent,
  createPageLensLoop,
  executeLoop,
  withTimeout,
  sendPrompt,
  resumeInterruptedRun,
  runSkill,
  submitActiveSteer,
  stopActiveSession,
  stopAllSessions,
};
