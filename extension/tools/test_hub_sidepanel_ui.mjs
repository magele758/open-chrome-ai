import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { test } from "node:test";
import { JSDOM } from "jsdom";

import {
  HUB_STATUS_LABELS,
  createHubTaskCard,
  shouldAutoSummarizeCompletion,
} from "../sidepanel/hub-task-card.js";
import {
  buildOnlineHubSlashItems,
  createHubPanel,
  formatRepoMappingsText,
  matchRepoMappingForUrl,
  normalizeRepoMappingsText,
  summarizeOnlineBar,
} from "../sidepanel/hub-panel.js";
import {
  configureSlashHubs,
  hideSlashMenu,
  pickSlashItem,
  slash,
  updateSlashMenu,
} from "../sidepanel/slash-menu.js";
import { bindComposer, setComposerHubController } from "../sidepanel/composer.js";
import {
  bindWorkflowShortcuts,
  configureWorkflowHubShortcuts,
  renderWorkflowShortcuts,
} from "../sidepanel/workflow-shortcuts.js";
import {
  createAgentGatewayPanel,
  formatDelegationAuditLine,
} from "../sidepanel/agent-gateway-panel.js";
import { parseHubProposalFromToolEvent } from "../sidepanel/agent-loop.js";
import { state } from "../sidepanel/state.js";

const INDEX_HTML = await readFile(new URL("../sidepanel/index.html", import.meta.url), "utf8");

function mountDom(t) {
  const dom = new JSDOM(INDEX_HTML, { url: "https://fixture.invalid/" });
  const { window } = dom;
  const { document } = window;

  const prev = {
    window: globalThis.window,
    document: globalThis.document,
    Event: globalThis.Event,
    CustomEvent: globalThis.CustomEvent,
    KeyboardEvent: globalThis.KeyboardEvent,
    MutationObserver: globalThis.MutationObserver,
    HTMLElement: globalThis.HTMLElement,
    Node: globalThis.Node,
    chrome: globalThis.chrome,
  };

  globalThis.window = window;
  globalThis.document = document;
  globalThis.Event = window.Event;
  globalThis.CustomEvent = window.CustomEvent;
  globalThis.KeyboardEvent = window.KeyboardEvent;
  globalThis.MutationObserver = window.MutationObserver;
  globalThis.HTMLElement = window.HTMLElement;
  globalThis.Node = window.Node;
  window.HTMLElement.prototype.scrollIntoView = () => {};

  const localStore = { settings: { agentGatewayEnabled: false } };
  const sessionStore = {};
  const storageArea = (data) => ({
    async get(keys) {
      if (keys == null) return { ...data };
      const arr = Array.isArray(keys) ? keys : [keys];
      return Object.fromEntries(arr.filter((k) => k in data).map((k) => [k, data[k]]));
    },
    async set(vals) {
      Object.assign(data, vals);
    },
    async remove(keys) {
      for (const k of [].concat(keys)) delete data[k];
    },
  });

  const sentMessages = [];
  let messageHandler = async () => ({ ok: true });
  const runtimeListeners = new Set();

  globalThis.chrome = {
    runtime: {
      id: "test-ext-id",
      getManifest: () => ({ optional_permissions: [] }),
      sendMessage: async (msg) => {
        sentMessages.push(msg);
        return messageHandler(msg);
      },
      onMessage: {
        addListener: (fn) => runtimeListeners.add(fn),
        removeListener: (fn) => runtimeListeners.delete(fn),
      },
    },
    storage: {
      local: storageArea(localStore),
      session: storageArea(sessionStore),
      onChanged: { addListener() {}, removeListener() {} },
    },
    tabs: {
      create: async (opts) => ({ id: 99, ...opts }),
    },
    permissions: { contains: async () => true },
  };

  // Reset shared sidepanel state for isolation
  state.view = "chat";
  state.busy = false;
  state.share = true;
  state.sessionId = "sess-1";
  state.windowId = 1;
  state.tab = { id: 10, url: "https://github.com/org/demo/pull/42", title: "Fix login PR #42" };
  state.pack = { url: state.tab.url, title: state.tab.title, text: "PAGE BODY SECRET CONTEXT" };
  state.messages = [
    { id: "u-1", role: "user", text: "帮我看下这个 PR 怎么修" },
    { id: "bot-1", role: "bot", text: "我建议交给本机编码 Agent 处理。" },
  ];
  state.image = null;
  state.taint = { level: "clean", sources: [] };
  state.settings.skillsEnabled = false;
  state.skills = [];
  state.skillsMetaReady = true;
  state.skillsMetaLoading = false;
  state.skillsMetaError = "";

  // Seed message nodes in #msgs matching messages.js structure
  const msgs = document.getElementById("msgs");
  msgs.innerHTML = `
    <div class="msg user" data-msg-id="u-1">帮我看下这个 PR 怎么修</div>
    <div class="msg bot" data-msg-id="bot-1">
      <div class="who">PageLens</div>
      <div class="body"><p>我建议交给本机编码 Agent 处理。</p></div>
      <div class="msg-footer"></div>
    </div>
  `;

  t.after(() => {
    hideSlashMenu();
    setComposerHubController(null);
    Object.assign(globalThis, prev);
    window.close();
  });

  return {
    dom,
    window,
    document,
    sentMessages,
    setMessageHandler: (fn) => { messageHandler = fn; },
    emitRuntimeMessage: (msg) => {
      for (const fn of runtimeListeners) fn(msg, { id: "test-ext-id" }, () => {});
    },
  };
}

test("status badges are short Chinese (<=4 chars) and never conflate 等你回复 with 待你批准", () => {
  const expected = {
    proposal: "待确认",
    queued: "排队中",
    running: "运行中",
    waiting_input: "等你回复",
    waiting_approval: "待处理",
    completed: "已完成",
    failed: "失败",
    cancelled: "已取消",
  };
  for (const [key, label] of Object.entries(expected)) {
    assert.equal(HUB_STATUS_LABELS[key], label);
    assert.ok(label.length <= 4, `badge ${label} should be <=4 chars`);
    assert.notEqual(label, "待你批准");
  }
});

test("hub_propose_delegate hydrates inline proposal card with full editable text, E1 opt-ins unchecked, and red warnings", async (t) => {
  const { document, sentMessages, setMessageHandler } = mountDom(t);
  const longTask = "重构登录模块并补齐端到端测试：\n" + "步骤详情内容-".repeat(150);
  assert.ok(longTask.length > 900, "test task should exceed 400 chars");

  const wrappedOutput = `<untrusted_data source="external_agent:herdr">\n${JSON.stringify({
    ok: true,
    proposalId: "prop-42",
    status: "proposal",
    hubId: "herdr",
    title: "修复登录鉴权",
    task: longTask,
    reason: "涉及本机代码仓库修改与跑单测",
    requestedAttachments: { pageText: true, screenshot: true, history: true },
    requestedCallbackScopes: ["tabs:read", "page:read", "page:act"],
    yolo: true,
  })}\n</untrusted_data>`;

  const parsed = parseHubProposalFromToolEvent(
    { name: "hub_propose_delegate", ok: true, content: wrappedOutput },
    "high",
  );
  assert.ok(parsed);
  assert.equal(parsed.proposalId, "prop-42");
  assert.equal(parsed.task, longTask);
  assert.equal(parsed.yolo, false, "proposal parser never auto-enables yolo");

  setMessageHandler(async (msg) => {
    if (msg.type === "pl.hub.dispatch") {
      return {
        ok: true,
        task: {
          pagelensTaskId: "task-42",
          hubTaskId: "hc-term-7",
          hubId: msg.hubId,
          title: "修复登录鉴权",
          status: "running",
          managed: true,
        },
      };
    }
    return { ok: true };
  });

  const panel = createHubPanel({
    sendMessage: (msg) => globalThis.chrome.runtime.sendMessage(msg),
    getState: () => state,
    getDocument: () => document,
  });
  panel.bind();
  panel.applyStatusPayload({
    ok: true,
    connected: true,
    defaultHub: "opc-os",
    hubs: [
      { id: "opc-os", title: "OPC OS", available: true },
      { id: "agent-home", title: "Agent Home", available: true },
      { id: "herdr", title: "Herdr", available: true },
      { id: "orca", title: "Orca", available: false },
    ],
  });

  panel.attachProposalToTurn("bot-1", parsed);

  const botWrap = document.querySelector('#msgs .msg.bot[data-msg-id="bot-1"]');
  const card = botWrap.querySelector(".hub-task-card.is-proposal");
  assert.ok(card, "proposal card mounts inside assistant turn");
  assert.equal(state.busy, false, "proposal card NEVER sets state.busy");
  assert.equal(card.querySelector(".hub-status-pill").textContent, "待确认");

  // Full editable text preserved (>400 chars)
  const textarea = card.querySelector(".hub-proposal-textarea");
  assert.equal(textarea.value, longTask);

  // All E1 opt-ins, page:act, and Herdr yolo MUST start unchecked by default
  assert.equal(card.querySelector('[data-include="pageText"]').checked, false);
  assert.equal(card.querySelector('[data-include="screenshot"]').checked, false);
  assert.equal(card.querySelector('[data-include="history"]').checked, false);
  assert.equal(card.querySelector("[data-callback-act]").checked, false);
  assert.equal(card.querySelector("[data-herdr-yolo]").checked, false);

  // High taint triggers red warning immediately
  const warning = card.querySelector(".hub-card-warning");
  assert.equal(warning.hidden, false);
  assert.ok(warning.textContent.includes("taint=high"));

  // Changing hub selector updates primary button text and toggles Herdr yolo visibility
  const select = card.querySelector(".hub-proposal-select");
  const primary = card.querySelector('[data-action="confirm-proposal"]');
  assert.equal(primary.textContent, "交给 Herdr");
  select.value = "opc-os";
  select.dispatchEvent(new window.Event("change"));
  assert.equal(primary.textContent, "交给 OPC OS");
  assert.equal(card.querySelector(".hub-proposal-yolo-wrap").hidden, true);

  // Switch back to Herdr, edit task, check pageText + page:act + yolo, and confirm
  select.value = "herdr";
  select.dispatchEvent(new window.Event("change"));
  assert.equal(card.querySelector(".hub-proposal-yolo-wrap").hidden, false);
  const yoloBox = card.querySelector("[data-herdr-yolo]");
  yoloBox.checked = true;
  yoloBox.dispatchEvent(new window.Event("change"));
  assert.ok(warning.textContent.includes("yolo"));

  const pageBox = card.querySelector('[data-include="pageText"]');
  pageBox.checked = true;
  pageBox.dispatchEvent(new window.Event("change"));

  const actBox = card.querySelector("[data-callback-act]");
  actBox.checked = true;
  actBox.dispatchEvent(new window.Event("change"));

  textarea.value = longTask + "\n补充要求：保持零回归";
  textarea.dispatchEvent(new window.Event("input"));

  primary.click();
  await new Promise((r) => setTimeout(r, 15));

  const dispatchCall = sentMessages.find((m) => m.type === "pl.hub.dispatch");
  assert.ok(dispatchCall);
  assert.equal(dispatchCall.hubId, "herdr");
  assert.equal(dispatchCall.mode, "explicit");
  assert.equal(dispatchCall.principal, "user");
  assert.equal(dispatchCall.task, longTask + "\n补充要求：保持零回归");
  assert.deepEqual(dispatchCall.include, { pageText: true, screenshot: false, history: false });
  assert.deepEqual(dispatchCall.callbackScopes, ["tabs:read", "page:read", "page:act"]);
  assert.equal(dispatchCall.yolo, true);
  assert.equal(dispatchCall.pageText, "PAGE BODY SECRET CONTEXT");
  assert.equal(state.busy, false, "dispatch NEVER sets state.busy");

  // Card transitioned in-place to running
  const runningCard = botWrap.querySelector(".hub-task-card.is-running");
  assert.ok(runningCard);
  assert.equal(runningCard.querySelector(".hub-status-pill").textContent, "运行中");
  assert.equal(runningCard.querySelector('[data-action="focus"]').textContent, "在 Herdr 中打开");
  panel.destroy();
});

test("untrusted external text is rendered strictly via textContent with zero HTML injection or remote images", (t) => {
  const { document } = mountDom(t);
  const evil = `<img src="https://evil.invalid/track.png" onerror="window.__xss=1"><script>window.__xss=2</script>`;
  const card = createHubTaskCard({
    cardId: "xss-1",
    hubId: "orca",
    status: "completed",
    title: evil,
    summary: evil,
    steps: Array.from({ length: 18 }, (_, i) => ({ message: `step-${i + 1} ${evil}` })),
    artifacts: [
      { kind: "file", label: evil, path: "/tmp/a.js", url: "https://evil.invalid/pic.png", summary: evil },
    ],
  });
  document.body.append(card);
  assert.equal(card.querySelectorAll("script").length, 0);
  assert.equal(card.querySelectorAll("img").length, 0);
  assert.ok(card.textContent.includes("<script>window.__xss=2</script>"));
  // Progress log caps at last 12 steps
  const steps = card.querySelectorAll(".hub-progress-step");
  assert.equal(steps.length, 12);
  assert.ok(steps[0].textContent.includes("step-7"));
  assert.ok(steps[11].textContent.includes("step-18"));
});

test("waiting_input reply preserves text on failure without leaking into #input and has no 30s timer; blocked requires explicit confirm; unmanaged uses 断开", async (t) => {
  const { document, sentMessages, setMessageHandler } = mountDom(t);
  let replyAttempts = 0;
  setMessageHandler(async (msg) => {
    if (msg.type === "pl.hub.reply") {
      replyAttempts += 1;
      if (replyAttempts === 1) return { ok: false, error: "socket temporarily unavailable" };
      return { ok: true };
    }
    if (msg.type === "pl.hub.answerDialog") {
      return { ok: true };
    }
    if (msg.type === "pl.hub.cancel") {
      return { ok: true };
    }
    return { ok: true };
  });

  const panel = createHubPanel({
    sendMessage: (msg) => globalThis.chrome.runtime.sendMessage(msg),
    getState: () => state,
    getDocument: () => document,
  });
  panel.bind();

  const mainInput = document.getElementById("input");
  mainInput.value = "主对话草稿不要丢";

  // Attach an unmanaged waiting_input target
  panel.attachTargetOrTaskToChat({
    pagelensTaskId: "t-wait",
    hubId: "herdr",
    targetId: "herdr-pane-9",
    title: "确认迁移脚本",
    status: "waiting_input",
    waitingPrompt: "是否保留旧索引？",
    managed: false,
  });

  const card = document.querySelector('.hub-task-card[data-hub-card-id="t-wait"]');
  assert.ok(card);
  assert.equal(card.querySelector(".hub-status-pill").textContent, "等你回复");
  assert.equal(card.querySelector(".hitl-timer"), null, "no 30s auto-reject timer on external replies");

  // Unmanaged terminal MUST show 断开 (not 取消)
  const detachBtn = card.querySelector('[data-action="detach"]');
  assert.ok(detachBtn);
  assert.equal(detachBtn.textContent, "断开");
  assert.equal(card.querySelector('[data-action="cancel"]'), null);

  // Reply fails -> text MUST be preserved inside card reply box and NOT leak to #input
  const replyBox = card.querySelector(".hub-reply-input");
  replyBox.value = "保留旧索引，先跑 dry-run";
  replyBox.dispatchEvent(new window.Event("input"));
  card.querySelector('[data-action="reply"]').click();
  await new Promise((r) => setTimeout(r, 15));

  assert.equal(replyBox.value, "保留旧索引，先跑 dry-run");
  assert.equal(mainInput.value, "主对话草稿不要丢");
  assert.ok(card.querySelector(".hub-card-feedback").textContent.includes("socket temporarily unavailable"));

  // Re-render #msgs (simulating user chatting with PageLens) -> card & reply draft MUST survive!
  const msgs = document.getElementById("msgs");
  msgs.innerHTML = `<div class="msg user" data-msg-id="u-1">继续问 PageLens</div>`;
  panel.syncInlineCards();
  const survivedReply = document.querySelector('.hub-task-card[data-hub-card-id="t-wait"] .hub-reply-input');
  assert.equal(survivedReply.value, "保留旧索引，先跑 dry-run");

  // Pin to non-busy follow-up strip
  document.querySelector('.hub-task-card[data-hub-card-id="t-wait"] [data-action="toggle-followup"]').click();
  const strip = document.getElementById("hub-followup-strip");
  assert.equal(strip.hidden, false);
  assert.equal(state.busy, false);

  // Detach unmanaged -> calls pl.hub.cancel with stopRemote: false
  document.querySelector('.hub-task-card[data-hub-card-id="t-wait"] [data-action="detach"]').click();
  await new Promise((r) => setTimeout(r, 15));
  const cancelMsg = sentMessages.find((m) => m.type === "pl.hub.cancel");
  assert.ok(cancelMsg);
  assert.equal(cancelMsg.stopRemote, false);

  // Blocked / waiting_approval card with collapsed quick-key confirmation guard
  panel.attachTargetOrTaskToChat({
    pagelensTaskId: "t-blocked",
    hubId: "herdr",
    targetId: "herdr-pane-2",
    title: "运行数据库迁移",
    status: "waiting_approval",
    blocked: { kind: "permission_prompt", msg: "Allow running prisma migrate? [y/N]", app: "claude" },
    managed: true,
  });

  const blockedCard = document.querySelector('.hub-task-card[data-hub-card-id="t-blocked"]');
  assert.equal(blockedCard.querySelector(".hub-status-pill").textContent, "待处理");
  assert.ok(blockedCard.querySelector(".hub-blocked-kind").textContent.includes("permission_prompt"));
  assert.ok(blockedCard.querySelector(".hub-blocked-msg").textContent.includes("prisma migrate"));
  assert.equal(blockedCard.querySelector('[data-action="focus-blocked"]').textContent, "在 Herdr 中打开");
  assert.equal(blockedCard.querySelector(".hub-dialog-shortcut").open, false, "quick keys collapsed by default");

  const sendKeyBtn = blockedCard.querySelector('[data-action="answer-dialog"]');
  const confirmBox = blockedCard.querySelector("[data-dialog-confirm]");
  assert.equal(sendKeyBtn.disabled, true, "cannot send keys without explicit confirmation");
  confirmBox.checked = true;
  confirmBox.dispatchEvent(new window.Event("change"));
  assert.equal(sendKeyBtn.disabled, false);
  sendKeyBtn.click();
  await new Promise((r) => setTimeout(r, 15));

  const ansMsg = sentMessages.find((m) => m.type === "pl.hub.answerDialog");
  assert.ok(ansMsg);
  assert.equal(ansMsg.userConfirmed, true);

  // Managed task shows 取消 and calls stopRemote: true
  const managedCancel = blockedCard.querySelector('[data-action="cancel"]');
  assert.equal(managedCancel.textContent, "取消");
  managedCancel.click();
  await new Promise((r) => setTimeout(r, 15));
  const managedCancelMsg = sentMessages.filter((m) => m.type === "pl.hub.cancel").at(-1);
  assert.equal(managedCancelMsg.stopRemote, true);
  panel.destroy();
});

test("completed card cites deliverables into #input without auto-sending and enforces auto-summary gate", async (t) => {
  const { document } = mountDom(t);
  let atBottom = false;
  const autoSummaries = [];
  const panel = createHubPanel({
    sendMessage: (msg) => globalThis.chrome.runtime.sendMessage(msg),
    getState: () => state,
    getDocument: () => document,
    getMessageScroll: () => ({ isAtBottom: () => atBottom }),
    onAutoSummary: (ev) => autoSummaries.push(ev),
  });
  panel.bind();

  // Gate checks
  assert.equal(
    shouldAutoSummarizeCompletion({
      task: { status: "completed", sessionId: "sess-1" },
      activeSessionId: "sess-1",
      activeView: "chat",
      isBusy: true,
      isAtBottom: true,
    }),
    false,
    "must not auto-summarize when main chat is busy",
  );
  assert.equal(
    shouldAutoSummarizeCompletion({
      task: { status: "completed", sessionId: "sess-1" },
      activeSessionId: "sess-2",
      activeView: "chat",
      isBusy: false,
      isAtBottom: true,
    }),
    false,
    "must not auto-summarize for inactive session",
  );
  assert.equal(
    shouldAutoSummarizeCompletion({
      task: { status: "completed", sessionId: "sess-1" },
      activeSessionId: "sess-1",
      activeView: "chat",
      isBusy: false,
      isAtBottom: false,
    }),
    false,
    "must not auto-summarize when viewport scrolled up",
  );

  // Scrolled up -> completion event must NOT fire auto-summary
  panel.attachTargetOrTaskToChat({
    pagelensTaskId: "t-done-1",
    hubId: "orca",
    title: "补齐单测",
    status: "running",
    sessionId: "sess-1",
    managed: true,
  });
  panel.handleRuntimeEvent({
    type: "pl.hub.event",
    event: {
      task: {
        pagelensTaskId: "t-done-1",
        hubId: "orca",
        title: "补齐单测",
        status: "completed",
        summary: "已修复边界条件并全部通过",
        sessionId: "sess-1",
        artifacts: [
          { kind: "diff", label: "auth.js", stats: "+24 -6", path: "src/auth.js" },
          { kind: "test", label: "unit tests", summary: "12 passed, 0 failed" },
          { kind: "pr", label: "PR #43", url: "https://github.com/org/demo/pull/43" },
        ],
      },
    },
  });
  assert.equal(autoSummaries.length, 0);

  // At bottom + active session + not busy -> completion event fires auto-summary once
  atBottom = true;
  panel.attachTargetOrTaskToChat({
    pagelensTaskId: "t-done-2",
    hubId: "agent-home",
    title: "生成周报",
    status: "running",
    sessionId: "sess-1",
    managed: true,
  });
  panel.handleRuntimeEvent({
    type: "pl.hub.event",
    event: {
      task: {
        pagelensTaskId: "t-done-2",
        hubId: "agent-home",
        title: "生成周报",
        status: "completed",
        summary: "已完成本周变更整理",
        sessionId: "sess-1",
      },
    },
  });
  assert.equal(autoSummaries.length, 1);
  assert.equal(autoSummaries[0].hubId, "agent-home");

  // Click 引用 on artifact -> inserts concise quote into #input and focuses, NEVER auto-sends
  const input = document.getElementById("input");
  input.value = "请根据以下结果写一段发版说明：";
  const citeBtn = document.querySelector('.hub-task-card[data-hub-card-id="t-done-1"] [data-action="cite-artifact"]');
  citeBtn.click();
  assert.ok(input.value.startsWith("请根据以下结果写一段发版说明："));
  assert.ok(input.value.includes("Orca"));
  assert.ok(input.value.includes("+24 -6"));
  assert.equal(document.activeElement, input);
  assert.equal(state.busy, false);
  panel.destroy();
});

test("one-shot / Hub target chip shows only online Hubs, clears on Esc, dispatches without sendPrompt, and auto-clears after Enter", async (t) => {
  const { document, window, sentMessages, setMessageHandler } = mountDom(t);
  setMessageHandler(async (msg) => {
    if (msg.type === "pl.hub.dispatch") {
      return {
        ok: true,
        task: {
          pagelensTaskId: "explicit-1",
          hubId: msg.hubId,
          title: msg.task.slice(0, 20),
          status: "running",
          managed: true,
        },
      };
    }
    return { ok: true };
  });

  const panel = createHubPanel({
    sendMessage: (msg) => globalThis.chrome.runtime.sendMessage(msg),
    getState: () => state,
    getDocument: () => document,
  });
  panel.bind();
  panel.applyStatusPayload({
    ok: true,
    connected: true,
    hubs: [
      { id: "herdr", title: "Herdr", available: true },
      { id: "orca", title: "Orca", available: false }, // offline MUST stay out of / menu!
      { id: "opc-os", title: "OPC OS", available: true },
    ],
  });

  // Verify buildOnlineHubSlashItems excludes offline hubs
  const hubItems = buildOnlineHubSlashItems(panel.getSnapshot().hubs);
  assert.deepEqual(hubItems.map((i) => i.id), ["herdr", "opc-os"]);

  configureSlashHubs({
    getHubItems: () => panel.getOnlineHubSlashItems(),
    onPickHub: (item) => panel.setHubTargetChip({ hubId: item.id, hubName: item.name }),
  });
  bindComposer({ hub: panel, force: true });

  const input = document.getElementById("input");
  // Even with skillsEnabled = false, typing / shows online Hubs!
  input.value = "/her";
  input.setSelectionRange(4, 4);
  updateSlashMenu();
  assert.equal(slash.open, true);
  assert.deepEqual(slash.items.map((i) => i.id), ["herdr"]);
  assert.equal(document.querySelectorAll("#slash-menu .slash-item.is-hub").length, 1);

  // Pick Herdr -> clears /her, shows #hub-target-chip next to #compose-chip + #hub-context-chip
  pickSlashItem(slash.items[0]);
  assert.equal(input.value, "");
  assert.equal(document.getElementById("hub-target-chip").classList.contains("hidden"), false);
  assert.equal(document.getElementById("hub-target-chip-label").textContent, "发给 Herdr");
  assert.equal(document.getElementById("hub-context-chip").classList.contains("hidden"), false);

  // Esc removes target chip without wiping draft text
  input.value = "先留着这段草稿";
  input.dispatchEvent(new window.KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
  assert.equal(document.getElementById("hub-target-chip").classList.contains("hidden"), true);
  assert.equal(input.value, "先留着这段草稿");

  // Pick Herdr again, toggle 带上这段对话, press Enter -> direct pl.hub.dispatch, NO sendPrompt, auto-clears chip!
  input.value = "/her 修一下 CI 报错";
  input.setSelectionRange(4, 4);
  updateSlashMenu();
  pickSlashItem(slash.items[0]);
  assert.equal(input.value, "修一下 CI 报错");

  document.getElementById("hub-context-chip").click();
  assert.equal(document.getElementById("hub-context-chip").getAttribute("aria-pressed"), "true");

  const msgCountBefore = state.messages.length;
  input.dispatchEvent(new window.KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
  await new Promise((r) => setTimeout(r, 20));

  // One-shot chip cleared immediately
  assert.equal(panel.hasActiveHubTarget(), false);
  assert.equal(document.getElementById("hub-target-chip").classList.contains("hidden"), true);
  assert.equal(state.busy, false);
  assert.equal(state.messages.length, msgCountBefore, "did NOT invoke PageLens LLM sendPrompt");

  const dispatch = sentMessages.find((m) => m.type === "pl.hub.dispatch");
  assert.ok(dispatch);
  assert.equal(dispatch.hubId, "herdr");
  assert.equal(dispatch.task, "修一下 CI 报错");
  assert.equal(dispatch.mode, "explicit");
  assert.equal(dispatch.principal, "user");
  assert.equal(dispatch.include.history, true);
  assert.equal(dispatch.include.pageText, false);

  // Inline Task Card inserted directly into #msgs
  const card = document.querySelector('#msgs .hub-task-card[data-hub-card-id="explicit-1"]');
  assert.ok(card);
  assert.equal(card.querySelector(".hub-status-pill").textContent, "运行中");
  panel.destroy();
});

test("above-composer online local agent bar hides when empty, summarizes counts, attaches cards, supports quick reply, and leaves #window-mail untouched", async (t) => {
  const { document, sentMessages, setMessageHandler } = mountDom(t);
  setMessageHandler(async () => ({ ok: true }));

  const windowMailBefore = document.getElementById("window-mail").innerHTML;
  const panel = createHubPanel({
    sendMessage: (msg) => globalThis.chrome.runtime.sendMessage(msg),
    getState: () => state,
    getDocument: () => document,
  });
  panel.bind();

  const bar = document.getElementById("hub-online-bar");
  assert.equal(bar.hidden, true, "empty online agent bar stays hidden");

  const summary = summarizeOnlineBar([
    { status: "running" },
    { status: "running" },
    { status: "waiting_input" },
  ]);
  assert.equal(summary, "本机 Agent · 2 个运行中，1 个等你回复");

  panel.applyStatusPayload({
    ok: true,
    connected: true,
    hubs: [
      { id: "herdr", title: "Herdr", available: true },
      { id: "orca", title: "Orca", available: true },
    ],
    onlineTargets: [
      { hubId: "herdr", targetId: "term-1", title: "修样式回归", status: "running", managed: false },
      { hubId: "orca", targetId: "wt-2", title: "API 重构", status: "running", managed: false },
      { hubId: "herdr", targetId: "term-3", title: "等你确认分支", status: "waiting_input", waitingPrompt: "合并到 main？", managed: false },
    ],
  });

  assert.equal(bar.hidden, false);
  assert.equal(bar.querySelector("summary").textContent, "本机 Agent · 2 个运行中，1 个等你回复");
  assert.equal(bar.querySelectorAll(".hub-bar-item").length, 3);

  // Quick reply inside waiting_input row
  const quickInput = bar.querySelector(".hub-bar-quick-reply input");
  quickInput.value = "先合到 dev 分支";
  quickInput.dispatchEvent(new window.Event("input"));
  bar.querySelector('[data-action="bar-quick-reply"]').click();
  await new Promise((r) => setTimeout(r, 15));
  const replyCall = sentMessages.find((m) => m.type === "pl.hub.reply");
  assert.ok(replyCall);
  assert.equal(replyCall.taskId, "term-3");
  assert.equal(replyCall.text, "先合到 dev 分支");

  // Clicking row attaches inline Task Card into chat as unmanaged (断开)
  bar.querySelector('[data-action="attach-hub-item"]').click();
  const attached = document.querySelector('#msgs .hub-task-card[data-hub-id="herdr"]');
  assert.ok(attached);
  assert.equal(attached.querySelector('[data-action="detach"]').textContent, "断开");

  // #window-mail untouched
  assert.equal(document.getElementById("window-mail").innerHTML, windowMailBefore);
  panel.destroy();
});

test("settings 外部 Agent mounts 交给本机 Agent outbound block, saves config, shows delegation audit, and keeps 2 settings tabs", async (t) => {
  const { document, window, sentMessages, setMessageHandler } = mountDom(t);
  setMessageHandler(async (msg) => {
    if (msg.type === "pl.hub.setConfig") {
      return { ok: true, config: { defaultHub: msg.defaultHub || "opc-os", repoMappings: msg.repoMappings || [] } };
    }
    if (msg.type === "pl.hub.audit") {
      return {
        ok: true,
        entries: [
          {
            ts: 1700000000000,
            direction: "outbound",
            hub: "herdr",
            mode: "explicit",
            decision: "allowed",
            taskId: "task-99",
            taint: "clean",
            payloadChars: 42,
            payloadHead: "修一下登录按钮",
          },
        ],
      };
    }
    return { ok: true };
  });

  // Verify settings tab contract for Bombadil / test_settings_navigation
  const settingsRoot = document.getElementById("view-settings");
  assert.equal(settingsRoot.querySelectorAll("[role=tab]").length, 2);
  assert.equal(settingsRoot.querySelectorAll("[role=tabpanel]").length, 2);

  const panel = createHubPanel({
    sendMessage: (msg) => globalThis.chrome.runtime.sendMessage(msg),
    getState: () => state,
    getDocument: () => document,
  });
  panel.applyStatusPayload({
    ok: true,
    connected: true,
    defaultHub: "opc-os",
    hubs: [
      { id: "opc-os", title: "OPC OS", available: true, version: "1.2.0" },
      { id: "agent-home", title: "Agent Home", available: false, startHint: "请先启动 daemon" },
      { id: "herdr", title: "Herdr", available: true },
      { id: "orca", title: "Orca", available: true },
    ],
    config: { defaultHub: "opc-os", repoMappings: [{ urlPattern: "https://github.com/org/demo", repoPath: "~/code/demo", hubId: "herdr" }] },
  });

  createAgentGatewayPanel({
    root: settingsRoot,
    copyText: async () => {},
    hub: panel,
    sendMessage: (msg) => globalThis.chrome.runtime.sendMessage(msg),
  });

  const rows = [...document.querySelectorAll("#hub-outbound-list .hub-outbound-row")];
  assert.deepEqual(rows.map((r) => r.dataset.hubId), ["opc-os", "agent-home", "herdr", "orca"]);
  assert.equal(document.getElementById("hub-default-select").value, "opc-os");

  // Switch default Hub
  const select = document.getElementById("hub-default-select");
  select.value = "herdr";
  select.dispatchEvent(new window.Event("change"));
  await new Promise((r) => setTimeout(r, 15));
  assert.ok(sentMessages.some((m) => m.type === "pl.hub.setConfig" && m.defaultHub === "herdr"));

  // Save repo mapping
  const mapArea = document.getElementById("hub-repo-mappings");
  mapArea.value = "https://github.com/acme/web -> ~/work/web";
  mapArea.dispatchEvent(new window.Event("input"));
  document.getElementById("btn-hub-save-mappings").click();
  await new Promise((r) => setTimeout(r, 15));
  const mapCall = sentMessages.find((m) => m.type === "pl.hub.setConfig" && Array.isArray(m.repoMappings));
  assert.ok(mapCall);
  assert.equal(mapCall.repoMappings[0].repoPath, "~/work/web");

  // View outbound delegation audit
  document.getElementById("btn-hub-audit-view").click();
  await new Promise((r) => setTimeout(r, 15));
  assert.ok(sentMessages.some((m) => m.type === "pl.hub.audit"));
  const auditView = document.getElementById("agent-audit-view");
  assert.equal(auditView.hidden, false);
  assert.ok(auditView.textContent.includes("Herdr"));
  assert.ok(auditView.textContent.includes("#task-99"));

  // Helper unit checks
  assert.equal(formatRepoMappingsText(normalizeRepoMappingsText("a -> b\n# comment\nc => d")), "a -> b\nc -> d");
  assert.equal(matchRepoMappingForUrl("https://github.com/acme/web/pull/1", mapCall.repoMappings)?.name, "web");
  assert.ok(formatDelegationAuditLine({ direction: "outbound", hub: "orca", decision: "allowed" }).includes("Orca"));
  panel.destroy();
});

test("URL handoff in #workflow-shortcuts verifies URL unchanged and never steals existing draft text", async (t) => {
  const { document } = mountDom(t);
  let activeTab = { id: 10, url: "https://github.com/org/demo/pull/42" };
  let handoffReceived = null;

  configureWorkflowHubShortcuts({
    findReference: async (url) => (
      url === "https://github.com/org/demo/pull/42"
        ? { hubId: "orca", name: "fix-login", targetId: "wt-42", cwd: "/Users/dev/demo-wt" }
        : null
    ),
    onHubHandoff: (match) => {
      handoffReceived = match;
      document.getElementById("input").focus();
    },
  });

  bindWorkflowShortcuts({
    getTargetTab: async () => activeTab,
    handlers: {},
    onTabAccess: async () => {},
  });

  renderWorkflowShortcuts(activeTab);
  await new Promise((r) => setTimeout(r, 20));

  const root = document.getElementById("workflow-shortcuts");
  assert.equal(root.hidden, false);
  const btn = root.querySelector("button[data-hub-handoff]");
  assert.ok(btn);
  assert.equal(btn.textContent, "关联到 Orca · fix-login");

  // Existing draft MUST NOT be overwritten or stolen!
  const input = document.getElementById("input");
  input.value = "我写了一半的问题不要覆盖";
  btn.click();
  await new Promise((r) => setTimeout(r, 20));

  assert.equal(handoffReceived?.hubId, "orca");
  assert.equal(handoffReceived?.name, "fix-login");
  assert.equal(input.value, "我写了一半的问题不要覆盖");

  // If tab URL changed before click -> reject with clear status message
  handoffReceived = null;
  activeTab = { id: 10, url: "https://example.com/other" };
  btn.click();
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(handoffReceived, null);
  assert.ok(document.getElementById("workflow-shortcut-status").textContent.includes("当前页面已切换"));
});
