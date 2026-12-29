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
import { modifySettings } from "../lib/storage.js";

let composerBound = false;
let activeHubController = null;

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

function bindComposer({ hub, force = false } = {}) {
  if (hub) activeHubController = hub;
  if (composerBound && !force) return;
  composerBound = true;
  on("btn-stop", "click", () => {
    stopActiveSession();
  });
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
}


export {
  composerBound,
  setComposerHubController,
  renderAttach,
  consumePending,
  bindComposer,
};
