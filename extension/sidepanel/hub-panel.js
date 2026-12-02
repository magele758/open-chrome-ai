/**
 * PageLens External Agent Hub 侧栏主控模块：
 * - 纯通过 chrome.runtime.sendMessage({ type: "pl.hub.*" }) 与 SW 通信，监听 { type: "pl.hub.event", event }
 * - 管理一次性 `/` Hub 目标芯片（#hub-target-chip + #hub-context-chip）
 * - 管理聊天流内联异步任务卡（#msgs 内 .hub-task-slot，跨 renderMessages 保活草稿与焦点，绝不设置 state.busy）
 * - 管理输入框上方折叠状态条（#hub-online-bar，空时 hidden）与非阻塞「单独跟进」条（#hub-followup-strip）
 * - 处理完成自动短总结回调门槛与引用回主输入框（绝不自动发送）
 */

import { $ } from "./dom.js";
import { fitInput, syncComposerHints } from "./model-line.js";
import { messageScroll } from "./panel-refs.js";
import { ensureSessionId, setView } from "./session.js";
import { state } from "./state.js";
import { captureTab } from "./video-actions.js";
import { slashItemsFromHubs } from "../lib/slash.js";
import {
  HUB_DISPLAY_NAMES,
  TERMINAL_HUB_STATUSES,
  createHubTaskCard,
  hubDisplayName,
  hubStatusLabel,
  isSafeHttpUrl,
  shortTaskTitle,
  shouldAutoSummarizeCompletion,
  taskCardKey,
} from "./hub-task-card.js";

const EPHEMERAL_SESSION = "__ephemeral__";
const ACTIVE_STATUSES = new Set(["queued", "running", "waiting_input", "waiting_approval"]);

const HUB_DEFAULT_HINTS = Object.freeze({
  "opc-os": "交给 OPC OS / Zoom 编排执行",
  "agent-home": "交给 Agent Home 后台执行",
  herdr: "交给本机 Herdr 终端 Agent",
  orca: "交给 Orca Worktree Agent",
});

function defaultSendMessage(payload) {
  if (typeof chrome === "undefined" || !chrome.runtime?.sendMessage) {
    return Promise.resolve({ ok: false, error: "runtime unavailable" });
  }
  return Promise.resolve(chrome.runtime.sendMessage(payload)).catch((err) => ({
    ok: false,
    error: err?.message || String(err),
  }));
}

function safeOrigin(url) {
  if (!url) return "";
  try {
    return new URL(url).origin;
  } catch {
    return "";
  }
}

function recentHistorySnapshot(messages, limit = 8) {
  return (Array.isArray(messages) ? messages : [])
    .filter((m) => m && !m.error && (m.role === "user" || m.role === "bot") && m.text)
    .slice(-limit)
    .map((m) => ({
      role: m.role === "bot" ? "assistant" : "user",
      content: String(m.text || "").slice(0, 2000),
    }));
}

function formatHubErrorText(res, fallback = "操作失败") {
  const err = res?.error;
  if (typeof err === "string" && err.trim()) return err.trim();
  if (err && typeof err === "object") {
    if (typeof err.message === "string" && err.message.trim()) return err.message.trim();
    if (typeof err.code === "string" && err.code.trim()) return err.code.trim();
  }
  return fallback;
}

function extractHubErrorCode(res, fallback = "HUB_ERROR") {
  if (typeof res?.code === "string" && res.code.trim()) return res.code.trim();
  if (res?.error && typeof res.error === "object" && typeof res.error.code === "string" && res.error.code.trim()) {
    return res.error.code.trim();
  }
  return fallback;
}

export function normalizeRepoMappingsText(text) {
  const lines = String(text || "").split(/\r?\n/);
  const mappings = [];
  for (const raw of lines) {
    const line = raw.trim();
    if (!line || line.startsWith("#")) continue;
    const match = line.match(/^(.+?)\s*(?:->|=>|=)\s*(.+)$/);
    if (!match) continue;
    const urlPattern = match[1].trim();
    const repoPath = match[2].trim();
    if (!urlPattern || !repoPath) continue;
    mappings.push({ pattern: urlPattern, urlPattern, cwd: repoPath, repoPath, hubId: "herdr" });
  }
  return mappings;
}

export function formatRepoMappingsText(mappings) {
  if (!Array.isArray(mappings) || !mappings.length) return "";
  return mappings
    .filter((m) => m && (m.pattern || m.urlPattern || m.urlPrefix || m.prefix || m.origin) && (m.cwd || m.repoPath || m.repo || m.path))
    .map((m) => `${m.pattern || m.urlPattern || m.urlPrefix || m.prefix || m.origin} -> ${m.cwd || m.repoPath || m.repo || m.path}`)
    .join("\n");
}

export function matchRepoMappingForUrl(url, mappings) {
  if (!url || !Array.isArray(mappings) || !mappings.length) return null;
  const normalizedUrl = String(url).trim();
  const lower = normalizedUrl.toLowerCase();
  for (const item of mappings) {
    if (!item) continue;
    const pattern = String(item.pattern || item.urlPattern || item.urlPrefix || item.prefix || item.origin || "").trim();
    const repoPath = String(item.cwd || item.repoPath || item.repo || item.path || "").trim();
    if (!pattern || !repoPath) continue;
    const pLower = pattern.toLowerCase();
    const matched = lower.startsWith(pLower) || lower.includes(pLower);
    if (matched) {
      const segs = repoPath.replace(/\/+$/, "").split("/");
      const name = item.name || segs[segs.length - 1] || repoPath;
      return {
        hubId: item.hubId || "herdr",
        name,
        cwd: repoPath,
        urlPattern: pattern,
        source: "repo-mapping",
      };
    }
  }
  return null;
}

export function summarizeOnlineBar(items) {
  const list = Array.isArray(items) ? items : [];
  if (!list.length) return "";
  const running = list.filter((i) => i.status === "running" || i.status === "queued").length;
  const waitingInput = list.filter((i) => i.status === "waiting_input").length;
  const waitingApproval = list.filter((i) => i.status === "waiting_approval").length;
  const parts = [];
  if (running) parts.push(`${running} 个运行中`);
  if (waitingInput) parts.push(`${waitingInput} 个等你回复`);
  if (waitingApproval) parts.push(`${waitingApproval} 个待处理`);
  if (!parts.length) parts.push(`${list.length} 个在线`);
  return `本机 Agent · ${parts.join("，")}`;
}

export function buildOnlineHubSlashItems(hubs) {
  if (!Array.isArray(hubs)) return [];
  const onlineOnly = hubs.filter((h) => h && h.id && h.available === true);
  return slashItemsFromHubs(onlineOnly).map((item) => ({
    ...item,
    name: hubDisplayName(item.id, hubs),
    hint: item.hub?.hint || HUB_DEFAULT_HINTS[item.id] || item.hint || "交给本机外部 Agent",
  }));
}

export function createHubPanel(deps = {}) {
  const sendMessage = deps.sendMessage || defaultSendMessage;
  const getState = deps.getState || (() => state);
  const getMessageScroll = deps.getMessageScroll || (() => messageScroll);
  const getDoc = deps.getDocument || (() => (typeof document !== "undefined" ? document : null));
  const captureScreenshot = (...args) => (deps.captureTab || captureTab)(...args);
  const onAutoSummary = deps.onAutoSummary || null;
  const onStatusChange = deps.onStatusChange || null;
  const ensureSession = (...args) => (deps.ensureSessionId || ensureSessionId)(...args);
  const openChatView = (...args) => (deps.setView || setView)(...args);
  const resizeInput = (...args) => (deps.fitInput || fitInput)(...args);
  const refreshHints = (...args) => (deps.syncComposerHints || syncComposerHints)(...args);

  const byId = (id) => {
    const doc = getDoc();
    return doc ? doc.getElementById(id) : $(id);
  };

  let hubs = [];
  let defaultHub = "opc-os";
  let config = { defaultHub: "opc-os", repoMappings: [], hubEndpoints: {} };
  let onlineTargets = [];
  let connected = false;
  let transportState = "idle";
  let targetChip = null;
  let barOpen = false;
  let pinnedFollowupKey = "";
  let observer = null;
  let reconciling = false;
  let bound = false;
  let lastSeenSessionId = null;

  const tasks = new Map();
  const attachedCards = new Map(); // key -> { key, sessionId, botMsgId, afterMsgId, dismissed, order }
  const drafts = new Map();
  const barReplyDrafts = new Map();
  const autoSummarizedIds = new Set();
  const statusListeners = new Set();
  let cardSeq = 0;

  function activeSessionKey() {
    return getState()?.sessionId || EPHEMERAL_SESSION;
  }

  function emitStatusChange() {
    const snap = getSnapshot();
    onStatusChange?.(snap);
    for (const fn of statusListeners) {
      try { fn(snap); } catch { /* ignore */ }
    }
  }

  function getSnapshot() {
    return {
      connected,
      transportState,
      hubs: hubs.slice(),
      defaultHub,
      config: { ...config, repoMappings: Array.isArray(config.repoMappings) ? [...config.repoMappings] : [] },
      onlineTargets: onlineTargets.slice(),
      tasks: [...tasks.values()],
      targetChip: targetChip ? { ...targetChip } : null,
      pinnedFollowupKey,
    };
  }

  function onStatus(listener) {
    if (typeof listener !== "function") return () => {};
    statusListeners.add(listener);
    return () => statusListeners.delete(listener);
  }

  function upsertTask(raw, extra = {}) {
    if (!raw || typeof raw !== "object") return null;
    const prevKey = extra.replaceKey || "";
    const key = taskCardKey(raw) || prevKey || `hub-task-${++cardSeq}`;
    const existing = tasks.get(key) || (prevKey ? tasks.get(prevKey) : null) || {};
    const prevStatus = existing.status;

    const mergedSteps = Array.isArray(raw.steps)
      ? raw.steps
      : Array.isArray(existing.steps)
        ? [...existing.steps]
        : [];
    if (extra.appendStep) mergedSteps.push(extra.appendStep);

    const merged = {
      ...existing,
      ...raw,
      cardId: key,
      steps: mergedSteps,
      pinned: key === pinnedFollowupKey || Boolean(existing.pinned),
    };
    if (prevKey && prevKey !== key) {
      tasks.delete(prevKey);
      const prevAttach = attachedCards.get(prevKey);
      if (prevAttach) {
        attachedCards.delete(prevKey);
        attachedCards.set(key, { ...prevAttach, key });
      }
      if (pinnedFollowupKey === prevKey) pinnedFollowupKey = key;
      if (drafts.has(prevKey)) {
        drafts.set(key, drafts.get(prevKey));
        drafts.delete(prevKey);
      }
    }
    tasks.set(key, merged);

    if (prevStatus !== "completed" && merged.status === "completed") {
      maybeTriggerCompletionSummary(merged);
    }
    return merged;
  }

  function maybeTriggerCompletionSummary(task) {
    const key = taskCardKey(task);
    if (!key || autoSummarizedIds.has(key)) return false;
    const st = getState();
    const scroll = getMessageScroll();
    const ok = shouldAutoSummarizeCompletion({
      task,
      activeSessionId: st?.sessionId || null,
      activeView: st?.view || "chat",
      isBusy: Boolean(st?.busy),
      isAtBottom: scroll ? scroll.isAtBottom() : true,
    });
    if (!ok) return false;
    autoSummarizedIds.add(key);
    const summaryEvent = {
      task,
      hubId: task.hubId,
      hubName: hubDisplayName(task.hubId, hubs),
      title: shortTaskTitle(task),
      summary: task.summary || "",
      artifacts: Array.isArray(task.artifacts) ? task.artifacts : [],
    };
    onAutoSummary?.(summaryEvent);
    const doc = getDoc();
    if (doc && typeof CustomEvent === "function") {
      doc.dispatchEvent(new CustomEvent("pagelens:hub-task-summary", { detail: summaryEvent }));
    }
    return true;
  }

  function citeToComposer(quote) {
    const input = byId("input");
    if (!input) return false;
    const text = String(quote || "");
    if (!text.trim()) return false;
    const existing = String(input.value || "");
    input.value = existing ? `${existing.trimEnd()}\n\n${text}` : text;
    const view = getState()?.view;
    if (view && view !== "chat") openChatView("chat");
    input.dispatchEvent(new Event("input", { bubbles: true }));
    resizeInput();
    input.focus();
    // NEVER auto-sends!
    return true;
  }

  // --- One-Shot `/` Hub Target Chip ---

  function renderTargetChip() {
    const chip = byId("hub-target-chip");
    const label = byId("hub-target-chip-label");
    const ctxChip = byId("hub-context-chip");
    const input = byId("input");
    if (!chip) return;
    if (!targetChip) {
      chip.classList.add("hidden");
      if (ctxChip) {
        ctxChip.classList.add("hidden");
        ctxChip.setAttribute("aria-pressed", "false");
      }
      refreshHints();
      return;
    }
    const name = targetChip.targetName
      ? `${targetChip.hubName} · ${targetChip.targetName}`
      : targetChip.hubName;
    if (label) label.textContent = `发给 ${name}`;
    chip.dataset.hubId = targetChip.hubId;
    chip.classList.remove("hidden");
    if (ctxChip) {
      ctxChip.classList.remove("hidden");
      ctxChip.setAttribute("aria-pressed", String(Boolean(targetChip.includeHistory)));
    }
    if (input) {
      input.placeholder = `发给 ${name} · Enter 直接派发 · Esc 取消目标`;
    }
  }

  function setHubTargetChip(next) {
    if (!next || !next.hubId) {
      clearHubTargetChip();
      return null;
    }
    targetChip = {
      hubId: String(next.hubId),
      hubName: next.hubName || hubDisplayName(next.hubId, hubs),
      targetId: next.targetId ? String(next.targetId) : undefined,
      targetName: next.targetName ? String(next.targetName) : undefined,
      cwd: next.cwd ? String(next.cwd) : undefined,
      includeHistory: Boolean(next.includeHistory),
    };
    renderTargetChip();
    return targetChip;
  }

  function clearHubTargetChip() {
    if (!targetChip) return false;
    targetChip = null;
    renderTargetChip();
    return true;
  }

  function toggleHubIncludeHistory() {
    if (!targetChip) return false;
    targetChip.includeHistory = !targetChip.includeHistory;
    renderTargetChip();
    return targetChip.includeHistory;
  }

  function hasActiveHubTarget() {
    return Boolean(targetChip);
  }

  function getHubTargetChip() {
    return targetChip ? { ...targetChip } : null;
  }

  function getOnlineHubSlashItems() {
    return buildOnlineHubSlashItems(hubs);
  }

  async function buildDispatchContext(include = {}) {
    const st = getState() || {};
    const tab = st.tab || null;
    const pack = st.pack || null;
    const pageUrl = pack?.url || tab?.url || "";
    const page = st.share && pageUrl
      ? { url: pageUrl, title: pack?.title || tab?.title || "", origin: safeOrigin(pageUrl) }
      : undefined;

    let pageText;
    if (include.pageText && pack?.text) {
      pageText = String(pack.text);
    }
    let screenshotDataUrl;
    if (include.screenshot) {
      screenshotDataUrl = st.image || (await captureScreenshot?.().catch(() => null)) || undefined;
    }
    const history = include.history ? recentHistorySnapshot(st.messages) : undefined;
    return {
      page,
      pageText,
      screenshotDataUrl,
      history,
      windowId: st.windowId ?? undefined,
      tabId: tab?.id ?? undefined,
      origin: page?.origin || undefined,
      taint: st.taint?.level || "clean",
    };
  }

  async function dispatchToHub(payload, { anchorBotMsgId = null, replaceProposalKey = null } = {}) {
    const st = getState() || {};
    const sessionId = ensureSession() || st.sessionId || EPHEMERAL_SESSION;
    const include = {
      pageText: Boolean(payload.include?.pageText),
      screenshot: Boolean(payload.include?.screenshot),
      history: Boolean(payload.include?.history),
    };
    const ctx = await buildDispatchContext(include);
    const localId = replaceProposalKey || `hub-local-${Date.now()}-${++cardSeq}`;
    const lastMsg = Array.isArray(st.messages) && st.messages.length ? st.messages[st.messages.length - 1] : null;
    const afterMsgId = anchorBotMsgId ? null : (lastMsg?.id || null);

    // Optimistic queued inline card — NEVER sets state.busy!
    const optimistic = upsertTask({
      cardId: localId,
      pagelensTaskId: localId,
      hubId: payload.hubId || defaultHub || "opc-os",
      targetId: payload.targetId,
      title: payload.title || shortTaskTitle({ task: payload.task }),
      task: payload.task,
      status: "queued",
      cwd: payload.cwd,
      managed: true,
      sessionId,
      createdAt: Date.now(),
      updatedAt: Date.now(),
    }, { replaceKey: replaceProposalKey || "" });

    if (!attachedCards.has(optimistic.cardId)) {
      attachedCards.set(optimistic.cardId, {
        key: optimistic.cardId,
        sessionId,
        botMsgId: anchorBotMsgId,
        afterMsgId,
        dismissed: false,
        order: ++cardSeq,
      });
    } else if (replaceProposalKey) {
      const entry = attachedCards.get(optimistic.cardId);
      entry.dismissed = false;
    }
    syncInlineCards();
    renderOnlineBar();
    renderFollowupStrip();

    const msg = {
      type: "pl.hub.dispatch",
      pagelensTaskId: optimistic.pagelensTaskId,
      hubId: payload.hubId || defaultHub || "opc-os",
      targetId: payload.targetId,
      task: payload.task,
      mode: payload.mode || "explicit",
      principal: payload.principal || "user",
      cwd: payload.cwd,
      yolo: Boolean(payload.yolo),
      callbackScopes: Array.isArray(payload.callbackScopes) ? payload.callbackScopes : ["tabs:read", "page:read"],
      include,
      sessionId,
      ...ctx,
    };

    const res = await sendMessage(msg);
    if (!res?.ok) {
      const errText = formatHubErrorText(res, "派发给外部 Agent 失败");
      const errCode = extractHubErrorCode(res, "DISPATCH_FAILED");
      upsertTask({
        cardId: optimistic.cardId,
        pagelensTaskId: optimistic.pagelensTaskId,
        status: "failed",
        error: { code: errCode, message: errText },
        updatedAt: Date.now(),
      });
      syncInlineCards();
      renderOnlineBar();
      renderFollowupStrip();
      return { ok: false, error: errText, code: errCode };
    }

    const returnedTask = res.task || {
      ...optimistic,
      pagelensTaskId: res.pagelensTaskId || optimistic.pagelensTaskId,
      hubTaskId: res.hubTaskId,
      status: res.status || "running",
    };
    const updated = upsertTask(
      { ...returnedTask, sessionId, managed: returnedTask.managed ?? true },
      { replaceKey: optimistic.cardId },
    );
    syncInlineCards();
    renderOnlineBar();
    renderFollowupStrip();
    emitStatusChange();
    return { ok: true, task: updated };
  }

  async function dispatchFromComposer(rawText) {
    const text = String(rawText || "").trim();
    if (!targetChip || !text) return { ok: false, error: "缺少目标或任务内容" };
    const chosen = { ...targetChip };
    // One-shot: clear target chip immediately before awaiting SW!
    clearHubTargetChip();
    const st = getState();
    const includeScreenshot = Boolean(st?.image);
    const res = await dispatchToHub({
      hubId: chosen.hubId,
      targetId: chosen.targetId,
      cwd: chosen.cwd,
      task: text,
      mode: "explicit",
      principal: "user",
      include: {
        pageText: false,
        screenshot: includeScreenshot,
        history: Boolean(chosen.includeHistory),
      },
      callbackScopes: ["tabs:read", "page:read"],
      yolo: false,
    });
    return res;
  }

  // --- Card Action Handlers ---

  function cardOptions(extra = {}) {
    const st = getState() || {};
    return {
      hubs,
      defaultHub,
      taintLevel: st.taint?.level || "clean",
      drafts,
      onConfirmProposal: async (proposal, formPayload) => {
        const key = taskCardKey(proposal);
        const attach = attachedCards.get(key);
        return dispatchToHub(formPayload, {
          anchorBotMsgId: attach?.botMsgId || null,
          replaceProposalKey: key,
        });
      },
      onDismissProposal: (proposal) => {
        const key = taskCardKey(proposal);
        const entry = attachedCards.get(key);
        if (entry) entry.dismissed = true;
        tasks.delete(key);
        drafts.delete(key);
        syncInlineCards();
      },
      onReply: async (task, text) => {
        const res = await sendMessage({
          type: "pl.hub.reply",
          hubId: task.hubId,
          taskId: task.pagelensTaskId || task.hubTaskId || task.targetId,
          text,
        });
        if (!res?.ok) {
          return { ok: false, error: formatHubErrorText(res, "回复发送失败") };
        }
        if (res.task) {
          upsertTask(res.task, { replaceKey: taskCardKey(task) });
        } else {
          upsertTask({
            cardId: taskCardKey(task),
            status: "running",
            waitingPrompt: "",
            updatedAt: Date.now(),
          });
        }
        syncInlineCards();
        renderOnlineBar();
        renderFollowupStrip();
        return { ok: true };
      },
      onAnswerDialog: async (task, { keys, userConfirmed }) => {
        if (userConfirmed !== true) {
          return { ok: false, error: "需要显式确认后才能发送按键" };
        }
        const res = await sendMessage({
          type: "pl.hub.answerDialog",
          hubId: task.hubId,
          taskId: task.pagelensTaskId || task.hubTaskId || task.targetId,
          keys,
          userConfirmed: true,
        });
        if (!res?.ok) return { ok: false, error: formatHubErrorText(res, "发送按键失败") };
        if (res.task) upsertTask(res.task, { replaceKey: taskCardKey(task) });
        syncInlineCards();
        renderOnlineBar();
        renderFollowupStrip();
        return { ok: true };
      },
      onCancel: async (task, { stopRemote }) => {
        const key = taskCardKey(task);
        const effectiveStop = task.managed === false ? false : Boolean(stopRemote);
        const res = await sendMessage({
          type: "pl.hub.cancel",
          hubId: task.hubId,
          taskId: task.pagelensTaskId || task.hubTaskId || task.targetId,
          stopRemote: effectiveStop,
        });
        if (!effectiveStop) {
          // Detach unmanaged target view only — never kills remote!
          const entry = attachedCards.get(key);
          if (entry) entry.dismissed = true;
          if (pinnedFollowupKey === key) pinnedFollowupKey = "";
          syncInlineCards();
          renderOnlineBar();
          renderFollowupStrip();
          return { ok: true, detached: true };
        }
        if (!res?.ok) return { ok: false, error: formatHubErrorText(res, "取消任务失败") };
        upsertTask(res.task || { cardId: key, status: "cancelled", updatedAt: Date.now() }, { replaceKey: key });
        syncInlineCards();
        renderOnlineBar();
        renderFollowupStrip();
        return { ok: true };
      },
      onFocus: async (task, artifact = null) => {
        if (artifact?.url && isSafeHttpUrl(artifact.url)) {
          if (typeof chrome !== "undefined" && chrome.tabs?.create) {
            await chrome.tabs.create({ url: artifact.url });
            return { ok: true, opened: artifact.url };
          }
        }
        return sendMessage({
          type: "pl.hub.focus",
          hubId: task.hubId,
          targetId: task.targetId,
          taskId: task.pagelensTaskId || task.hubTaskId,
          ...(artifact?.path ? { path: artifact.path } : {}),
        });
      },
      onCite: (quote) => citeToComposer(quote),
      onToggleFollowup: (task) => {
        const key = taskCardKey(task);
        pinnedFollowupKey = pinnedFollowupKey === key ? "" : key;
        for (const [k, t] of tasks.entries()) {
          t.pinned = k === pinnedFollowupKey;
        }
        syncInlineCards();
        renderFollowupStrip();
      },
      onDismissCard: (task) => {
        const key = taskCardKey(task);
        const entry = attachedCards.get(key);
        if (entry) entry.dismissed = true;
        if (pinnedFollowupKey === key) pinnedFollowupKey = "";
        syncInlineCards();
        renderFollowupStrip();
      },
      ...extra,
    };
  }

  // --- Inline Cards Mounting in #msgs ---

  function attachProposalToTurn(botMsgId, proposal) {
    if (!proposal || typeof proposal !== "object") return null;
    const st = getState() || {};
    const sessionId = st.sessionId || EPHEMERAL_SESSION;
    const key = String(proposal.proposalId || `proposal-${Date.now()}-${++cardSeq}`);
    const saved = upsertTask({
      ...proposal,
      cardId: key,
      proposalId: key,
      status: "proposal",
      hubId: proposal.hubId || defaultHub || "opc-os",
      taint: proposal.taint || st.taint?.level || "clean",
      sessionId,
    });
    attachedCards.set(key, {
      key,
      sessionId,
      botMsgId: botMsgId || null,
      afterMsgId: null,
      dismissed: false,
      order: ++cardSeq,
    });
    syncInlineCards();
    return saved;
  }

  function attachTargetOrTaskToChat(item) {
    if (!item || typeof item !== "object") return null;
    const st = getState() || {};
    const sessionId = st.sessionId || EPHEMERAL_SESSION;
    const key = taskCardKey(item) || `${item.hubId || "hub"}:${item.targetId || item.hubTaskId || ++cardSeq}`;
    const existing = tasks.get(key);
    const saved = upsertTask({
      ...item,
      cardId: key,
      // Existing discovered targets default to unmanaged unless explicitly marked managed: true
      managed: item.managed !== undefined ? Boolean(item.managed) : (existing?.managed ?? false),
      sessionId: existing?.sessionId || sessionId,
    });
    const lastMsg = Array.isArray(st.messages) && st.messages.length ? st.messages[st.messages.length - 1] : null;
    attachedCards.set(key, {
      key,
      sessionId,
      botMsgId: null,
      afterMsgId: lastMsg?.id || null,
      dismissed: false,
      order: ++cardSeq,
    });
    if (st.view && st.view !== "chat") openChatView("chat");
    syncInlineCards();
    const doc = getDoc();
    const slot = doc?.querySelector?.(`.hub-task-slot[data-hub-slot="${escapeAttrValue(key)}"]`);
    slot?.scrollIntoView?.({ block: "nearest" });
    return saved;
  }

  function escapeAttrValue(value) {
    return String(value || "").replace(/\\/g, "\\\\").replace(/"/g, '\\"');
  }

  function syncEphemeralSessionBinding() {
    const st = getState() || {};
    const currentId = st.sessionId || null;
    if (lastSeenSessionId && !currentId) {
      // User started a brand new blank session: hide ephemeral cards if any
      for (const entry of attachedCards.values()) {
        if (entry.sessionId === EPHEMERAL_SESSION) entry.dismissed = true;
      }
    } else if (!lastSeenSessionId && currentId && Array.isArray(st.messages) && st.messages.length > 0) {
      // First real message in the same session: adopt ephemeral cards
      for (const entry of attachedCards.values()) {
        if (entry.sessionId === EPHEMERAL_SESSION) {
          entry.sessionId = currentId;
          const t = tasks.get(entry.key);
          if (t && t.sessionId === EPHEMERAL_SESSION) t.sessionId = currentId;
        }
      }
    }
    lastSeenSessionId = currentId;
  }

  function captureFocusInside(node) {
    const doc = getDoc();
    const active = doc?.activeElement;
    if (!active || !node || !node.contains(active)) return null;
    let selector = "";
    if (active.classList?.contains("hub-reply-input")) selector = ".hub-reply-input";
    else if (active.classList?.contains("hub-proposal-textarea")) selector = ".hub-proposal-textarea";
    else if (active.classList?.contains("hub-proposal-select")) selector = ".hub-proposal-select";
    if (!selector) return null;
    return {
      selector,
      start: typeof active.selectionStart === "number" ? active.selectionStart : null,
      end: typeof active.selectionEnd === "number" ? active.selectionEnd : null,
    };
  }

  function restoreFocusInside(node, saved) {
    if (!saved || !node) return;
    const el = node.querySelector(saved.selector);
    if (!el) return;
    try {
      el.focus();
      if (saved.start !== null && typeof el.setSelectionRange === "function") {
        el.setSelectionRange(saved.start, saved.end ?? saved.start);
      }
    } catch { /* ignore */ }
  }

  function syncInlineCards() {
    const root = byId("msgs");
    if (!root) return;
    syncEphemeralSessionBinding();
    const activeKey = activeSessionKey();
    const visibleEntries = [...attachedCards.values()]
      .filter((e) => !e.dismissed && tasks.has(e.key) && (!e.sessionId || e.sessionId === activeKey))
      .sort((a, b) => a.order - b.order);

    const wantedKeys = new Set(visibleEntries.map((e) => e.key));

    reconciling = true;
    try {
      // Remove stale slots not belonging to active session
      for (const existing of [...root.querySelectorAll(".hub-task-slot")]) {
        if (!wantedKeys.has(existing.dataset.hubSlot)) existing.remove();
      }

      for (const entry of visibleEntries) {
        const task = tasks.get(entry.key);
        if (!task) continue;
        const sel = `.hub-task-slot[data-hub-slot="${escapeAttrValue(entry.key)}"]`;
        let slot = root.querySelector(sel);
        const focusSnap = slot ? captureFocusInside(slot) : null;

        if (!slot) {
          slot = document.createElement("div");
          slot.className = "hub-task-slot";
          slot.dataset.hubSlot = entry.key;
        }

        const card = createHubTaskCard(task, cardOptions());
        slot.replaceChildren(card);

        if (entry.botMsgId) {
          const botWrap = root.querySelector(`.msg.bot[data-msg-id="${escapeAttrValue(entry.botMsgId)}"]`);
          if (botWrap) {
            const footer = botWrap.querySelector(":scope > .msg-footer");
            if (footer) {
              if (slot.parentElement !== botWrap || slot.nextElementSibling !== footer) {
                botWrap.insertBefore(slot, footer);
              }
            } else if (slot.parentElement !== botWrap) {
              botWrap.append(slot);
            }
          } else if (slot.parentElement !== root) {
            root.append(slot);
          }
        } else if (entry.afterMsgId) {
          const anchor = root.querySelector(`[data-msg-id="${escapeAttrValue(entry.afterMsgId)}"]`);
          if (anchor && anchor.parentElement === root) {
            if (slot.previousElementSibling !== anchor) anchor.after(slot);
          } else if (slot.parentElement !== root) {
            root.append(slot);
          }
        } else if (slot.parentElement !== root) {
          root.append(slot);
        }

        restoreFocusInside(slot, focusSnap);
      }
    } finally {
      reconciling = false;
    }
  }

  // --- Above-Composer Online Local Agent Bar (#hub-online-bar) ---

  function collectBarItems() {
    const byKey = new Map();
    for (const t of tasks.values()) {
      if (!t || t.status === "proposal") continue;
      if (!ACTIVE_STATUSES.has(t.status)) continue;
      const key = taskCardKey(t);
      byKey.set(key, t);
    }
    for (const target of onlineTargets) {
      if (!target || !target.hubId) continue;
      const targetStatus = target.status || "running";
      if (!ACTIVE_STATUSES.has(targetStatus) && targetStatus !== "idle" && targetStatus !== "online") continue;
      const composite = `${target.hubId}:${target.targetId || target.id || ""}`;
      const dup = [...byKey.values()].some(
        (t) => t.hubId === target.hubId && (t.targetId === target.targetId || t.hubTaskId === target.targetId),
      );
      if (dup) continue;
      byKey.set(composite, {
        cardId: composite,
        hubId: target.hubId,
        targetId: target.targetId || target.id,
        title: target.title || target.targetId || "外部会话",
        status: ACTIVE_STATUSES.has(targetStatus) ? targetStatus : "running",
        waitingPrompt: target.waitingPrompt || "",
        cwd: target.cwd,
        managed: target.managed === true,
      });
    }
    return [...byKey.values()];
  }

  function renderOnlineBar() {
    const box = byId("hub-online-bar");
    if (!box) return;
    const items = collectBarItems();
    const empty = items.length === 0;
    box.hidden = empty;
    box.classList.toggle("hidden", empty);
    if (empty) {
      box.replaceChildren();
      return;
    }

    const details = document.createElement("details");
    details.className = "hub-bar-box";
    if (barOpen) details.open = true;
    details.addEventListener("toggle", () => {
      barOpen = details.open;
    });

    const summary = document.createElement("summary");
    summary.textContent = summarizeOnlineBar(items);
    details.append(summary);

    const list = document.createElement("div");
    list.className = "hub-bar-list";

    for (const item of items) {
      const key = taskCardKey(item);
      const wrap = document.createElement("div");
      wrap.className = "hub-bar-item";
      wrap.dataset.hubBarKey = key;

      const row = document.createElement("div");
      row.className = "hub-bar-row";

      const attachBtn = document.createElement("button");
      attachBtn.type = "button";
      attachBtn.className = "hub-bar-attach";
      attachBtn.dataset.action = "attach-hub-item";
      const hubTag = document.createElement("span");
      hubTag.className = "hub-bar-hub";
      hubTag.textContent = hubDisplayName(item.hubId, hubs);
      const titleSpan = document.createElement("span");
      titleSpan.className = "hub-bar-title";
      titleSpan.textContent = shortTaskTitle(item);
      titleSpan.title = `${hubDisplayName(item.hubId, hubs)} · ${item.title || ""}`;
      attachBtn.append(hubTag, titleSpan);
      attachBtn.addEventListener("click", () => {
        attachTargetOrTaskToChat(item);
      });

      const pill = document.createElement("span");
      pill.className = `hub-status-pill is-${item.status}`;
      pill.textContent = hubStatusLabel(item.status);

      row.append(attachBtn, pill);
      wrap.append(row);

      if (item.status === "waiting_input") {
        const replyBar = document.createElement("div");
        replyBar.className = "hub-bar-quick-reply";
        const replyInput = document.createElement("input");
        replyInput.type = "text";
        replyInput.placeholder = item.waitingPrompt ? String(item.waitingPrompt).slice(0, 60) : "快速回复…";
        replyInput.setAttribute("aria-label", `快速回复 ${shortTaskTitle(item)}`);
        replyInput.value = barReplyDrafts.get(key) || "";
        const sendBtn = document.createElement("button");
        sendBtn.type = "button";
        sendBtn.className = "hub-btn-mini";
        sendBtn.dataset.action = "bar-quick-reply";
        sendBtn.textContent = "回复";
        const errEl = document.createElement("div");
        errEl.className = "hub-card-feedback";

        const doReply = async () => {
          const text = replyInput.value.trim();
          if (!text) return;
          sendBtn.disabled = true;
          errEl.textContent = "";
          errEl.classList.remove("is-error");
          const res = await sendMessage({
            type: "pl.hub.reply",
            hubId: item.hubId,
            taskId: item.pagelensTaskId || item.hubTaskId || item.targetId,
            text,
          });
          sendBtn.disabled = false;
          if (!res?.ok) {
            barReplyDrafts.set(key, replyInput.value);
            errEl.classList.add("is-error");
            errEl.textContent = formatHubErrorText(res, "回复失败");
            return;
          }
          barReplyDrafts.delete(key);
          replyInput.value = "";
          if (res.task) upsertTask(res.task, { replaceKey: key });
          else upsertTask({ ...item, status: "running", updatedAt: Date.now() }, { replaceKey: key });
          syncInlineCards();
          renderOnlineBar();
          renderFollowupStrip();
        };

        replyInput.addEventListener("input", () => {
          barReplyDrafts.set(key, replyInput.value);
        });
        replyInput.addEventListener("keydown", (e) => {
          if (e.key === "Enter" && !e.isComposing) {
            e.preventDefault();
            void doReply();
          }
        });
        sendBtn.addEventListener("click", () => {
          void doReply();
        });
        replyBar.append(replyInput, sendBtn);
        wrap.append(replyBar, errEl);
      }

      list.append(wrap);
    }

    details.append(list);
    box.replaceChildren(details);
  }

  // --- Non-Busy Dedicated Follow-up Strip (#hub-followup-strip) ---

  function renderFollowupStrip() {
    const strip = byId("hub-followup-strip");
    if (!strip) return;
    const task = pinnedFollowupKey ? tasks.get(pinnedFollowupKey) : null;
    if (!task) {
      pinnedFollowupKey = "";
      strip.hidden = true;
      strip.classList.add("hidden");
      strip.replaceChildren();
      return;
    }
    strip.hidden = false;
    strip.classList.remove("hidden");
    const head = document.createElement("div");
    head.className = "hub-followup-head";
    const label = document.createElement("span");
    label.textContent = "单独跟进 · 不阻塞主对话";
    const closeBtn = document.createElement("button");
    closeBtn.type = "button";
    closeBtn.className = "hub-btn-mini";
    closeBtn.dataset.action = "close-followup";
    closeBtn.textContent = "收起";
    closeBtn.addEventListener("click", () => {
      pinnedFollowupKey = "";
      task.pinned = false;
      renderFollowupStrip();
      syncInlineCards();
    });
    head.append(label, closeBtn);
    const card = createHubTaskCard(task, cardOptions({ compact: true }));
    strip.replaceChildren(head, card);
  }

  // --- Incoming SW Events & Status Hydration ---

  function applyStatusPayload(res) {
    if (!res || !res.ok) return false;
    connected = Boolean(res.connected);
    transportState = res.transportState || (connected ? "connected" : "offline");
    if (Array.isArray(res.hubs)) hubs = res.hubs;
    if (res.defaultHub) defaultHub = String(res.defaultHub);
    if (res.config && typeof res.config === "object") {
      config = {
        defaultHub: res.config.defaultHub || defaultHub || "opc-os",
        repoMappings: Array.isArray(res.config.repoMappings) ? res.config.repoMappings : [],
        hubEndpoints: res.config.hubEndpoints || {},
      };
      defaultHub = config.defaultHub;
    }
    if (Array.isArray(res.onlineTargets)) onlineTargets = res.onlineTargets;
    if (Array.isArray(res.tasks)) {
      for (const t of res.tasks) upsertTask(t);
    }
    syncInlineCards();
    renderOnlineBar();
    renderFollowupStrip();
    emitStatusChange();
    return true;
  }

  async function refreshStatus({ refresh = false } = {}) {
    const res = await sendMessage({ type: "pl.hub.status", ...(refresh ? { refresh: true } : {}) });
    if (res?.ok) applyStatusPayload(res);
    return res;
  }

  async function updateConfig(partial) {
    const res = await sendMessage({ type: "pl.hub.setConfig", ...partial });
    if (res?.ok) {
      if (res.config) {
        config = {
          defaultHub: res.config.defaultHub || partial.defaultHub || defaultHub,
          repoMappings: Array.isArray(res.config.repoMappings) ? res.config.repoMappings : (partial.repoMappings ?? config.repoMappings),
          hubEndpoints: res.config.hubEndpoints || config.hubEndpoints || {},
        };
        defaultHub = config.defaultHub;
      } else {
        if (partial.defaultHub) {
          defaultHub = partial.defaultHub;
          config.defaultHub = partial.defaultHub;
        }
        if (partial.repoMappings) config.repoMappings = partial.repoMappings;
      }
      emitStatusChange();
    }
    return res;
  }

  function handleRuntimeEvent(msg) {
    if (!msg || msg.type !== "pl.hub.event") return false;
    const ev = msg.event || msg;
    if (typeof ev.connected === "boolean") connected = ev.connected;
    if (typeof ev.transportState === "string" && ev.transportState) transportState = ev.transportState;
    if (ev.config && typeof ev.config === "object") {
      config = {
        defaultHub: ev.config.defaultHub || defaultHub || "opc-os",
        repoMappings: Array.isArray(ev.config.repoMappings) ? ev.config.repoMappings : config.repoMappings,
        hubEndpoints: ev.config.hubEndpoints || config.hubEndpoints || {},
      };
      defaultHub = config.defaultHub;
    }
    if (Array.isArray(ev.hubs)) hubs = ev.hubs;
    if (Array.isArray(ev.onlineTargets || ev.targets)) {
      onlineTargets = ev.onlineTargets || ev.targets;
    }
    if (Array.isArray(ev.tasks)) {
      for (const t of ev.tasks) upsertTask(t);
    }
    if (ev.task && typeof ev.task === "object") {
      upsertTask(ev.task, { appendStep: ev.step });
    } else if (ev.pagelensTaskId || ev.hubTaskId || ev.taskId) {
      upsertTask(
        {
          pagelensTaskId: ev.pagelensTaskId || ev.taskId,
          hubTaskId: ev.hubTaskId,
          hubId: ev.hubId || msg.hubId,
          status: ev.status,
          phase: ev.phase,
          summary: ev.summary,
          waitingPrompt: ev.waitingPrompt,
          blocked: ev.blocked,
          artifacts: ev.artifacts,
          error: ev.error,
          historyGap: ev.historyGap,
          updatedAt: Date.now(),
        },
        { appendStep: ev.step || (ev.message ? { ts: Date.now(), message: ev.message } : null) },
      );
    }
    syncInlineCards();
    renderOnlineBar();
    renderFollowupStrip();
    emitStatusChange();
    return true;
  }

  async function findReferenceForUrl(url) {
    if (!url || !isSafeHttpUrl(url)) return null;
    const res = await sendMessage({ type: "pl.hub.findReference", url });
    const data = res?.result || res || {};
    if (res?.ok) {
      const unique = data.uniqueLinkedLive;
      if (unique && typeof unique === "object") {
        return {
          hubId: unique.hubId || data.hubId || "orca",
          name: unique.name || unique.worktree || unique.title || unique.targetId || "工作区",
          targetId: unique.targetId || unique.handle || unique.worktree,
          cwd: unique.cwd || unique.path,
          linked: true,
          live: true,
          preselect: true,
          source: "find-reference",
        };
      }
      const matches = Array.isArray(data.matches)
        ? data.matches
        : Array.isArray(data.candidates)
          ? data.candidates
          : [];
      const preferred = matches.find((m) => m && m.preselect) || matches.find((m) => m && m.linked) || matches[0];
      if (preferred) {
        return {
          hubId: preferred.hubId || data.hubId || "orca",
          name: preferred.name || preferred.worktree || preferred.title || preferred.targetId || "工作区",
          targetId: preferred.targetId || preferred.handle || preferred.worktree,
          cwd: preferred.cwd || preferred.path,
          linked: Boolean(preferred.linked),
          live: Boolean(preferred.live),
          source: "find-reference",
        };
      }
      if (Array.isArray(data.repoMatches) && data.repoMatches.length > 0) {
        const rm = data.repoMatches[0];
        const repoPath = String(rm.cwd || rm.repoPath || "").trim();
        const segs = repoPath.replace(/\/+$/, "").split("/");
        return {
          hubId: rm.hubId || "herdr",
          name: rm.name || segs[segs.length - 1] || repoPath || "工作区",
          cwd: repoPath || undefined,
          urlPattern: rm.pattern || rm.urlPattern,
          source: "repo-mapping",
        };
      }
    }
    return matchRepoMappingForUrl(url, config.repoMappings);
  }

  function bind() {
    if (bound) return;
    bound = true;
    const doc = getDoc();

    // Target chip controls
    byId("btn-clear-hub-target")?.addEventListener("click", () => {
      clearHubTargetChip();
      byId("input")?.focus?.();
    });
    byId("hub-context-chip")?.addEventListener("click", () => {
      toggleHubIncludeHistory();
    });

    // Keep inline task cards mounted whenever messages.js re-renders #msgs
    const msgsRoot = byId("msgs");
    if (msgsRoot && typeof MutationObserver !== "undefined") {
      observer = new MutationObserver(() => {
        if (!bound || reconciling) return;
        queueMicrotask(() => {
          if (!bound || reconciling) return;
          if (!msgsRoot.isConnected) return;
          try {
            syncInlineCards();
          } catch {
            // Document/window may have been torn down (e.g. panel closed during microtask).
          }
        });
      });
      observer.observe(msgsRoot, { childList: true });
    }

    doc?.defaultView?.addEventListener?.("pagehide", () => destroy(), { once: true });
    doc?.defaultView?.addEventListener?.("unload", () => destroy(), { once: true });

    doc?.addEventListener?.("pagelens:sidechat-sync", () => {
      syncInlineCards();
    });

    if (typeof chrome !== "undefined" && chrome.runtime?.onMessage?.addListener) {
      chrome.runtime.onMessage.addListener((msg, sender) => {
        if (sender?.id && chrome.runtime?.id && sender.id !== chrome.runtime.id) return false;
        if (msg?.type === "pl.hub.event") {
          handleRuntimeEvent(msg);
        }
        return false;
      });
    }

    renderTargetChip();
    renderOnlineBar();
    renderFollowupStrip();
  }

  function destroy() {
    observer?.disconnect?.();
    observer = null;
    bound = false;
  }

  return {
    bind,
    destroy,
    refreshStatus,
    updateConfig,
    applyStatusPayload,
    handleRuntimeEvent,
    getSnapshot,
    onStatus,
    getOnlineHubSlashItems,
    setHubTargetChip,
    clearHubTargetChip,
    toggleHubIncludeHistory,
    hasActiveHubTarget,
    getHubTargetChip,
    dispatchFromComposer,
    dispatchToHub,
    attachProposalToTurn,
    attachTargetOrTaskToChat,
    syncInlineCards,
    renderOnlineBar,
    renderFollowupStrip,
    citeToComposer,
    findReferenceForUrl,
    maybeTriggerCompletionSummary,
    getTask: (key) => tasks.get(key) || null,
  };
}

export const hubPanel = createHubPanel();
export { HUB_DISPLAY_NAMES };
