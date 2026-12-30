import { handleAudioMessage } from "./lib/tab-audio-sw.js";
import { applyOptionalLocalSettings, normalizeSettings } from "./lib/storage.js";
import { installBridge } from "./lib/bridge/index.js";
import { createInterpretRouter } from "./lib/interpret-host-sw.js";
import { installInterpretSync } from "./lib/interpret-sync.js";
import {
  syncAgentInboxAlarm,
  wireAgentInboxAlarm,
  pollAgentInboxOnce,
  manageMxApproval,
  completeAgentPrompt,
  completeHeadlessAgentPrompt,
} from "./lib/agent/inbox.js";
import { installInboxConfirm } from "./lib/agent/inbox-confirm.js";
import { confirmDevelopmentUpdate } from "./lib/agent/inbox-development.js";
import { AGENT_TASK_EVENTS, onAgentTaskEvent } from "./lib/agent/delegate.js";
import { installWindowMail } from "./lib/window-mail.js";
import { installDelegate } from "./lib/agent/delegate-sw.js";
import { installResearchWindowService } from "./lib/agent/research-window-sw.js";
import { getCdp } from "./lib/cdp.js";
import { installAgentGateway } from "./lib/bridge/gateway.js";
import { installHubService } from "./lib/hub/client.js";
import { createTemporaryMarkerWindow, focusOpenSavedGroup } from "./lib/agent/saved-group-focus.js";
import { chooseNativeProductDirectory, nativeSend } from "./lib/native-host.js";
import { installPanelBridgeServer } from "./lib/panel-port.js";
import { OPEN_FULL_TAB_MENU_ID, OPEN_FULL_TAB_MSG, WHOAMI_WINDOW_MSG, isExtensionPanelSender, openOrFocusFullTab, resolvePanelSenderWindowId } from "./lib/panel-sender.js";
import { installStorageMaintenanceAlarm, runStorageMigrationOnce } from "./lib/storage-maintenance.js";
import { installNativeDebugLogSink, setDebugLogContext } from "./lib/debug-log.js";
import {
  PANIC_STOP_BROADCAST_MSG,
  PANIC_STOP_COMMAND,
  PANIC_STOP_MSG,
  SYNTHETIC_ESC_MSG,
  beginSyntheticEsc,
  endSyntheticEsc,
  isSyntheticEscActive,
  shouldAcceptContentPanicStop,
} from "./lib/agent/content-panic-stop.js";

setDebugLogContext({ surfaceMode: "sw", source: "pagelens" });
installNativeDebugLogSink({ source: "pagelens" });

applyOptionalLocalSettings().catch(() => {});
const delegateManager = installDelegate();
const panelBridge = installPanelBridgeServer();
const researchWindows = installResearchWindowService({
  delegateManager,
  cdp: getCdp(),
  panelBridge,
  singleton: true,
});
installDelegate({ researchWindows });
installWindowMail(delegateManager, researchWindows, { panelBridge });
onAgentTaskEvent((ev) => {
  if (ev.type === AGENT_TASK_EVENTS.FINISHED) {
    completeHeadlessAgentPrompt().catch(() => {});
    researchWindows.cleanupTaskWindow(ev.taskId, { reason: ev.status || "finished" }).catch(() => {});
  }
});
const bridge = installBridge();
installAgentGateway(bridge);
const hubService = installHubService({ bridge, singleton: true });
installInboxConfirm();
createInterpretRouter().install();
const interpretSync = installInterpretSync({ role: "pagelens", normalizeSettings });
setTimeout(() => {
  interpretSync.syncWithPeer({ reason: "sw-boot" }).catch(() => {});
}, 1200);
wireAgentInboxAlarm();
syncAgentInboxAlarm().catch(() => {});
// Kick once shortly after SW starts so agents do not wait a full alarm period (no-op when disabled).
setTimeout(() => {
  pollAgentInboxOnce().catch(() => {});
}, 1500);
installStorageMaintenanceAlarm();

chrome.runtime.onInstalled.addListener((details) => {
  confirmDevelopmentUpdate(details).catch(() => {});
  applyOptionalLocalSettings().catch(() => {});
  syncAgentInboxAlarm().catch(() => {});
  hubService.ensureAlarm().catch(() => {});
  hubService.kick();
  interpretSync.syncWithPeer({ reason: "installed" }).catch(() => {});
  runStorageMigrationOnce().catch(() => {});
  chrome.sidePanel.setPanelBehavior({ openPanelOnActionClick: true }).catch(() => {});
  chrome.contextMenus.removeAll(() => {
    chrome.contextMenus.create({
      id: "pagelens-ask-selection",
      title: "用 PageLens 问选区",
      contexts: ["selection"],
    });
    chrome.contextMenus.create({
      id: "pagelens-clip",
      title: "剪藏到 PageLens 智库",
      contexts: ["page", "selection"],
    });
    chrome.contextMenus.create({
      id: OPEN_FULL_TAB_MENU_ID,
      title: "在独立标签页打开 PageLens",
      contexts: ["action"],
    });
  });
});

chrome.runtime.onStartup.addListener(() => {
  applyOptionalLocalSettings().catch(() => {});
  syncAgentInboxAlarm().catch(() => {});
  hubService.ensureAlarm().catch(() => {});
  hubService.kick();
  interpretSync.syncWithPeer({ reason: "startup" }).catch(() => {});
  runStorageMigrationOnce().catch(() => {});
  chrome.sidePanel.setPanelBehavior({ openPanelOnActionClick: true }).catch(() => {});
});

chrome.commands?.onCommand?.addListener((command) => {
  if (command !== PANIC_STOP_COMMAND) return;
  try {
    Promise.resolve(chrome.runtime.sendMessage({
      type: PANIC_STOP_BROADCAST_MSG,
      source: "command",
      isDouble: true,
      ts: Date.now(),
    })).catch(() => {});
  } catch {
    // Ignore broadcast failures when no extension views are open.
  }
});

chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  if (msg?.type === WHOAMI_WINDOW_MSG) {
    if (!isExtensionPanelSender(_sender)) return false;
    resolvePanelSenderWindowId(_sender)
      .then((windowId) => sendResponse(windowId != null ? { ok: true, windowId } : { ok: false }))
      .catch(() => sendResponse({ ok: false }));
    return true;
  }
  if (msg?.type === OPEN_FULL_TAB_MSG) {
    if (!isExtensionPanelSender(_sender)) return false;
    openOrFocusFullTab({
      sessionId: msg.sessionId,
      sourceWindowId: msg.sourceWindowId,
      sourceTabId: msg.sourceTabId,
      newTab: Boolean(msg.newTab),
    })
      .then(({ tab, reused }) => sendResponse({
        ok: true,
        tabId: tab?.id ?? null,
        windowId: tab?.windowId ?? null,
        reused,
      }))
      .catch(error => sendResponse({ ok: false, error: error?.message || String(error) }));
    return true;
  }
  if (typeof msg?.type === "string" && msg.type.startsWith("pl.mxApproval.")) {
    if (!isExtensionPanelSender(_sender)) return false;
    manageMxApproval(msg)
      .then(state => sendResponse({ ok: true, state }))
      .catch(error => sendResponse({ ok: false, error: error?.message || String(error) }));
    return true;
  }
  if (msg?.type === "pl.ptc.chooseDirectory") {
    if (!isExtensionPanelSender(_sender)) return false;
    chooseNativeProductDirectory().then(sendResponse, error => sendResponse({ ok: false, error: error.message }));
    return true;
  }
  if (msg?.type === "pl.ptc.readDirectory" || msg?.type === "pl.ptc.readSizeChartChunk") {
    if (!isExtensionPanelSender(_sender)) return false;
    const { path, root, folder, expectedPath, offset, revision, asset } = msg;
    const request = msg.type === "pl.ptc.readDirectory"
      ? { op: "fs", action: "loadProductDirectory", path }
      : { op: "fs", action: "readProductSizeChartChunk", root, folder, expectedPath, offset, revision, asset };
    nativeSend(request, { interactive: false })
      .then(sendResponse)
      .catch(error => sendResponse({ ok: false, error: error?.message || String(error) }));
    return true;
  }
  if (msg?.type === "pl.agentInbox.poll") {
    pollAgentInboxOnce()
      .then(sendResponse)
      .catch((err) => sendResponse({ ok: false, error: err?.message || String(err) }));
    return true;
  }
  if (msg?.type === "pl.agentPrompt.done") {
    if (_sender?.id !== chrome.runtime.id) return false;
    completeAgentPrompt(msg)
      .then(sendResponse)
      .catch((err) => sendResponse({ ok: false, error: err?.message || String(err) }));
    return true;
  }
  if (msg?.type === "pl.savedGroups.createMarker") {
    if (_sender?.id !== chrome.runtime.id) return false;
    (async () => {
      try {
        sendResponse(await createTemporaryMarkerWindow(msg));
      } catch (err) {
        sendResponse({ ok: false, code: "WINDOW_NOT_FOUND", error: err?.message || String(err) });
      }
    })();
    return true;
  }
  if (msg?.type === "pl.savedGroups.focusOpen") {
    if (_sender?.id !== chrome.runtime.id) return false;
    (async () => {
      try {
        sendResponse(await focusOpenSavedGroup(msg));
      } catch (err) {
        sendResponse({ ok: false, code: "OPEN_FAILED", error: err?.message || String(err) });
      }
    })();
    return true;
  }
  if (msg?.type === SYNTHETIC_ESC_MSG) {
    if (!isExtensionPanelSender(_sender)) return false;
    const tabId = msg.tabId;
    if (msg.phase === "begin") {
      const token = beginSyntheticEsc(tabId);
      sendResponse(token != null ? { ok: true, token } : { ok: false, error: "invalid_tab_id" });
      return false;
    }
    if (msg.phase === "end") {
      sendResponse({ ok: endSyntheticEsc(tabId, msg.token) });
      return false;
    }
    sendResponse({ ok: false, error: "invalid_phase" });
    return false;
  }
  if (msg?.type === PANIC_STOP_MSG) {
    if (_sender?.id !== chrome.runtime.id) return false;
    // Prefer authoritative sender tabId over message payload to prevent cross-tab spoofing.
    const tabId = _sender?.tab?.id ?? msg.tabId ?? null;
    const isDouble = msg.isDouble === true;
    if (!shouldAcceptContentPanicStop(
      { tabId, isDouble, ts: msg.ts },
      { isSyntheticActive: (id) => isSyntheticEscActive(id) },
    )) {
      sendResponse({ ok: true, ignored: true, reason: "synthetic_esc" });
      return false;
    }
    try {
      Promise.resolve(chrome.runtime.sendMessage({
        type: PANIC_STOP_BROADCAST_MSG,
        source: "content_esc",
        tabId,
        isDouble,
        ts: Date.now(),
      })).catch(() => {});
    } catch {
      // Ignore broadcast failures when no extension views are open.
    }
    sendResponse({ ok: true });
    return false;
  }
  if (!msg?.type?.startsWith("pl.audio.")) return;
  handleAudioMessage(msg)
    .then(sendResponse)
    .catch((err) => sendResponse({ ok: false, error: err?.message || String(err) }));
  return true;
});

chrome.contextMenus.onClicked.addListener(async (info, tab) => {
  if (info.menuItemId === OPEN_FULL_TAB_MENU_ID) {
    await openOrFocusFullTab({
      sourceWindowId: tab?.windowId ?? null,
      sourceTabId: tab?.id ?? null,
    });
    return;
  }
  if (!tab?.id) return;
  const text = (info.selectionText || "").trim();
  let pending;
  if (info.menuItemId === "pagelens-clip") {
    pending = { clip: { text, title: tab.title || "", url: tab.url || "" } };
  } else if (info.menuItemId === "pagelens-ask-selection" && text) {
    pending = { selection: text };
  } else {
    return;
  }
  // Open during the menu click's user gesture. An already-open panel watches its own storage key.
  const opened = chrome.sidePanel.open({ windowId: tab.windowId }).catch(() => {});
  await chrome.storage.session.set({ [`pl.contextMenu.${tab.windowId}`]: pending });
  await opened;
});
