import { sendPrompt, stopActiveSession, submitActiveSteer } from "./agent-loop.js";
import { openClipModal } from "./clippings-ui.js";
import { $, on } from "./dom.js";
import { hubPanel } from "./hub-panel.js";
import { pushError } from "./messages.js";
import { fitInput, renderModelLine, setModelLineMeta, setSendButton } from "./model-line.js";
import { setView } from "./session.js";
import { getActiveSession, isSessionActive } from "./session-store.js";
import { handleSlashKey, hideSlashMenu, updateSlashMenu } from "./slash-menu.js";
import { state } from "./state.js";
import { syncTextCatalog } from "./text-providers-ui.js";
import { hydrateTextCatalog } from "../lib/text-providers.js";
import { modifySettings, normalizeVoiceSettings } from "../lib/storage.js";
import { createVoiceReplyController } from "../lib/voice-reply.js";
import { createVoiceSession } from "../lib/voice-session.js";

let composerBound = false;
let activeHubController = null;
let interpretRunningCheck = () => false;
let voiceReplyController = null;
let voiceSessionController = null;
let voiceSessionFactory = createVoiceSession;
let voiceReplyFactory = createVoiceReplyController;
let voiceHoldTimer = null;
let voiceHoldActive = false;
let voiceSuppressClick = false;
let voiceLastState = { status: "idle", mode: null, active: false, error: null };

function getVoiceSettings() {
  return normalizeVoiceSettings(state.settings?.voice);
}

function ensureVoiceReply() {
  if (!voiceReplyController) {
    voiceReplyController = voiceReplyFactory({ enabled: getVoiceSettings().ttsReply });
  }
  return voiceReplyController;
}

function getVoiceReply() {
  return voiceReplyController;
}

function getVoiceSession() {
  return voiceSessionController;
}

function renderMicButtonState(sessionState = voiceLastState) {
  const btn = $("btn-mic");
  if (!btn) return;
  const voice = getVoiceSettings();
  if (!voice.enabled) {
    btn.classList.add("hidden");
    btn.hidden = true;
    btn.classList.remove("is-listening", "is-recording", "is-transcribing", "is-error");
    btn.setAttribute("aria-pressed", "false");
    return;
  }
  btn.classList.remove("hidden");
  btn.hidden = false;
  const status = sessionState?.status || "idle";
  const active = Boolean(sessionState?.active);
  btn.classList.toggle("is-listening", status === "listening" || status === "starting");
  btn.classList.toggle("is-recording", status === "recording");
  btn.classList.toggle("is-transcribing", status === "transcribing" || status === "dispatching");
  btn.classList.toggle("is-error", status === "error");
  btn.setAttribute("aria-pressed", String(active));
  const label = active
    ? "停止语音输入"
    : voice.mode === "hands_free"
      ? "开启免提 VAD 语音输入"
      : "按住说话 / 点击开始语音";
  btn.setAttribute("data-tooltip", label);
  btn.setAttribute("aria-label", label);
}

function ensureVoiceSession() {
  if (!voiceSessionController) {
    voiceSessionController = voiceSessionFactory({
      getSettings: () => state.settings,
      isInterpretRunning: () => {
        try { return Boolean(interpretRunningCheck()); } catch { return false; }
      },
      isBusy: () => Boolean(state.busy),
      onSteer: (text) => submitActiveSteer(text),
      onAbortAndWaitIdle: async () => {
        stopActiveSession();
        for (let i = 0; i < 40 && state.busy; i += 1) {
          await new Promise((resolve) => setTimeout(resolve, 50));
        }
        return !state.busy;
      },
      onSendPrompt: (text) => sendPrompt(text, { clearImage: false }),
      onFillDraft: (text) => {
        const value = String(text || "");
        if ($("input")) {
          $("input").value = value;
          fitInput();
        }
        getActiveSession().draft = value;
        setSendButton(Boolean(state.busy), { hasDraft: Boolean(value.trim()) });
      },
      voiceReply: ensureVoiceReply(),
      onStateChange: (next) => {
        voiceLastState = next || voiceLastState;
        renderMicButtonState(voiceLastState);
      },
    });
  }
  return voiceSessionController;
}

function stopVoiceSession() {
  if (voiceHoldTimer) {
    clearTimeout(voiceHoldTimer);
    voiceHoldTimer = null;
  }
  voiceHoldActive = false;
  const session = voiceSessionController;
  if (session) {
    try {
      const result = session.stop?.();
      if (typeof result?.catch === "function") result.catch(() => {});
    } catch {
      /* keep teardown non-throwing */
    }
    renderMicButtonState(session.getState?.() || { status: "idle", mode: null, active: false, error: null });
  } else {
    voiceLastState = { status: "idle", mode: null, active: false, error: null };
    renderMicButtonState(voiceLastState);
  }
}

function syncVoiceControls() {
  const voice = getVoiceSettings();
  if (voiceReplyController) {
    voiceReplyController.setEnabled(voice.ttsReply);
  }
  if (!voice.enabled && voiceSessionController?.getState?.()?.active) {
    stopVoiceSession();
  }
  renderMicButtonState(voiceSessionController?.getState?.() || voiceLastState);
}

function openMicPermissionPage() {
  const url = globalThis.chrome?.runtime?.getURL?.("mic-permission.html");
  if (url && typeof globalThis.chrome?.tabs?.create === "function") {
    Promise.resolve(globalThis.chrome.tabs.create({ url })).catch(() => {});
  }
  setModelLineMeta("请先在麦克风权限页允许访问后重试");
}

function handleVoiceStartResult(res) {
  if (!res || res.ok) return res;
  if (
    res.reason === "MIC_PERMISSION_DENIED"
    || res.error?.name === "NotAllowedError"
    || res.error?.code === "MIC_PERMISSION_DENIED"
  ) {
    openMicPermissionPage();
  } else if (res.reason === "interpret_active") {
    setModelLineMeta("同声传译运行中，暂不可开启语音输入");
  } else if (res.reason && res.reason !== "already_active" && res.reason !== "stopped") {
    setModelLineMeta("语音输入未启动：" + res.reason);
  }
  return res;
}

async function startVoiceByMode() {
  const voice = getVoiceSettings();
  if (!voice.enabled) return { ok: false, reason: "disabled" };
  let interpretActive = false;
  try {
    interpretActive = Boolean(interpretRunningCheck());
  } catch {
    interpretActive = false;
  }
  if (interpretActive) {
    setModelLineMeta("同声传译运行中，暂不可开启语音输入");
    return { ok: false, reason: "interpret_active" };
  }
  const session = ensureVoiceSession();
  try {
    const res = voice.mode === "hands_free"
      ? await session.start({ mode: "hands_free", autoSend: voice.autoSend })
      : await session.startPtt({ autoSend: voice.autoSend });
    return handleVoiceStartResult(res);
  } catch (err) {
    if (err?.name === "NotAllowedError" || err?.code === "MIC_PERMISSION_DENIED") {
      return handleVoiceStartResult({ ok: false, reason: "MIC_PERMISSION_DENIED", error: err });
    }
    throw err;
  }
}

async function stopVoiceByMode() {
  if (!voiceSessionController) return { ok: false, reason: "not_recording" };
  const cur = voiceSessionController.getState?.();
  if (cur?.mode === "ptt") return await voiceSessionController.stopPtt();
  return await voiceSessionController.stop();
}

function getComposerHub() {
  return activeHubController || hubPanel;
}

function setComposerHubController(controller) {
  activeHubController = controller || null;
}

function renderAttach() {
  const row = $("attach-row");
  if (!row) return;
  row.classList.toggle("hidden", !state.image);
  if (state.image && $("attach-thumb")) $("attach-thumb").src = state.image;
}

async function consumePending() {
  if (state.surfaceCoordinator && !(await state.surfaceCoordinator.shouldConsumeContextMenu(state.windowId))) return;
  const key = `pl.contextMenu.${state.windowId}`;
  const { [key]: pending } = await chrome.storage.session.get(key);
  if (!pending) return;
  await chrome.storage.session.remove(key);
  if (pending.clip) {
    openClipModal({ ...pending.clip, selection: Boolean(pending.clip.text) });
    return;
  }
  const pendingSelection = pending.selection;
  if (!pendingSelection) return;
  if ($("input")) {
    $("input").value = `关于这段选区：\n${pendingSelection}\n\n请解释它在本页里的含义。`;
    $("input").focus();
  }
}

function bindComposer({ hub, force = false, isInterpretRunning, voiceSession, voiceReply } = {}) {
  if (hub) activeHubController = hub;
  if (typeof isInterpretRunning === "function") interpretRunningCheck = isInterpretRunning;
  if (voiceReply !== undefined) voiceReplyController = voiceReply || null;
  if (voiceSession !== undefined) {
    voiceSessionController = voiceSession || null;
    if (!voiceSessionController) {
      voiceLastState = { status: "idle", mode: null, active: false, error: null };
    }
  }
  if (composerBound && !force) {
    syncVoiceControls();
    return;
  }
  composerBound = true;
  on("btn-stop", "click", () => {
    stopActiveSession();
  });
  const micBtn = $("btn-mic");
  if (micBtn && !micBtn.dataset?.voiceBound) {
    if (micBtn.dataset) micBtn.dataset.voiceBound = "1";
    const clearHoldTimer = () => {
      if (voiceHoldTimer) {
        clearTimeout(voiceHoldTimer);
        voiceHoldTimer = null;
      }
    };
    const handleHoldEnd = () => {
      clearHoldTimer();
      if (!voiceHoldActive) return;
      voiceHoldActive = false;
      voiceSuppressClick = true;
      stopVoiceByMode().catch((err) => {
        setModelLineMeta("语音输入失败：" + (err?.message || err));
      });
    };
    on("btn-mic", "pointerdown", (e) => {
      if (e.button !== 0) return;
      if (voiceSessionController?.getState?.()?.active) return;
      const voice = getVoiceSettings();
      if (!voice.enabled || voice.mode !== "ptt") return;
      clearHoldTimer();
      voiceHoldTimer = setTimeout(() => {
        voiceHoldTimer = null;
        voiceHoldActive = true;
        startVoiceByMode().catch((err) => {
          setModelLineMeta("语音输入失败：" + (err?.message || err));
        });
      }, 260);
    });
    on("btn-mic", "pointerup", handleHoldEnd);
    on("btn-mic", "pointercancel", handleHoldEnd);
    on("btn-mic", "click", () => {
      if (voiceSuppressClick) {
        voiceSuppressClick = false;
        return;
      }
      if (voiceSessionController?.getState?.()?.active) {
        stopVoiceByMode().catch((err) => {
          setModelLineMeta("语音输入失败：" + (err?.message || err));
        });
      } else {
        startVoiceByMode().catch((err) => {
          setModelLineMeta("语音输入失败：" + (err?.message || err));
        });
      }
    });
  }
  on("btn-send", "click", () => {
    try {
      const text = $("input")?.value?.trim();
      const hubCtrl = getComposerHub();
      if (hubCtrl?.hasActiveHubTarget?.() && text) {
        if ($("input")) $("input").value = "";
        hideSlashMenu();
        fitInput();
        const hadImage = Boolean(state.image);
        hubCtrl.dispatchFromComposer(text).then(() => {
          if (hadImage) {
            state.image = null;
            renderAttach();
          }
        }).catch((err) => {
          console.error("[pagelens] hub dispatch", err);
          pushError("外部派发失败：" + (err?.message || err));
        });
        return;
      }
      if (state.busy) {
        if (text) {
          const res = submitActiveSteer(text);
          if (res?.accepted) {
            if ($("input")) $("input").value = "";
            getActiveSession().draft = "";
            hideSlashMenu();
            fitInput();
            setSendButton(true, { hasDraft: false });
          } else if (res?.reason === "not_steering") {
            setModelLineMeta("当前阶段暂不支持插话引导，可点击停止按钮中止");
          } else {
            setModelLineMeta("引导未发送：" + (res?.reason || "当前不可引导"));
          }
          return;
        }
        console.info("[pagelens] sendPrompt busy-stop");
        stopActiveSession();
        return;
      }
      if (!text) {
        console.info("[pagelens] sendPrompt empty");
        return;
      }
      if ($("input")) $("input").value = "";
      const targetSession = getActiveSession();
      targetSession.draft = "";
      hideSlashMenu();
      fitInput();
      sendPrompt(text, { clearImage: true }).catch((err) => {
        if (err?.code === "WINDOW_BUSY" || err?.code === "SESSION_BUSY") {
          if (!targetSession.draft) targetSession.draft = text;
          if (isSessionActive(targetSession)) {
            if ($("input") && !$("input").value) $("input").value = text;
            fitInput();
          }
          setModelLineMeta(err.message);
          return;
        }
        console.error("[pagelens] send", err);
        pushError("发送失败：" + (err.message || err));
      });
    } catch (err) {
      console.error("[pagelens] click send", err);
      pushError("发送失败：" + (err.message || err));
    }
  });
  on("input", "keydown", (e) => {
    if (handleSlashKey(e)) return;
    const hubCtrl = getComposerHub();
    if (e.key === "Escape" && !e.isComposing && hubCtrl?.hasActiveHubTarget?.()) {
      e.preventDefault();
      hubCtrl.clearHubTargetChip();
      return;
    }
    if (e.key !== "Enter" || e.isComposing) return;
    if (e.shiftKey) return;
    e.preventDefault();
    $("btn-send")?.click();
  });
  on("input", "input", () => {
    fitInput();
    updateSlashMenu();
    getActiveSession().draft = $("input")?.value || "";
    setSendButton(Boolean(state.busy), { hasDraft: Boolean($("input")?.value?.trim()) });
  });
  on("input", "click", updateSlashMenu);
  on("input", "keyup", (e) => {
    if (e.key === "ArrowLeft" || e.key === "ArrowRight" || e.key === "Home" || e.key === "End") {
      updateSlashMenu();
    }
  });
  $("text-model-pick")?.addEventListener("change", async (e) => {
    const value = String(e.target.value || "");
    const sep = value.indexOf("::");
    if (sep < 0) return;
    const picked = { providerId: value.slice(0, sep), modelId: value.slice(sep + 2) };
    state.settings.textRef = picked;
    syncTextCatalog();
    try {
      const saved = await modifySettings((latest) => {
        const catalog = hydrateTextCatalog({ ...latest, textRef: picked }, latest.text);
        return {
          ...latest,
          textProviders: catalog.textProviders,
          textRef: catalog.textRef,
          text: { ...catalog.text, summaryInputTokens: latest.text?.summaryInputTokens },
        };
      });
      state.settings.textProviders = saved.textProviders;
      state.settings.textRef = saved.textRef;
      state.settings.text = saved.text;
      state.settings.agentBridgeOrigins = saved.agentBridgeOrigins;
    } catch {
      /* keep local selection */
    }
    renderModelLine();
  });
  console.info("[pagelens] wire send", Boolean($("btn-send")), "shortcuts", Boolean($("skills")));
  syncVoiceControls();
}


export {
  composerBound,
  setComposerHubController,
  renderAttach,
  consumePending,
  bindComposer,
  syncVoiceControls,
  stopVoiceSession,
  getVoiceReply,
  getVoiceSession,
};
