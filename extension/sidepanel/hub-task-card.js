/**
 * 侧栏内联异步外部 Agent 任务卡组件。
 * 所有外部文本均通过 textContent / value 渲染，绝不使用 innerHTML，也绝不自动加载远程图片。
 * 不设置 state.busy，不对外部回复施加 30s 自动拒绝倒计时。
 */

export const HUB_ORDER = Object.freeze(["opc-os", "agent-home", "herdr", "orca"]);

export const HUB_DISPLAY_NAMES = Object.freeze({
  "opc-os": "OPC OS",
  "agent-home": "Agent Home",
  herdr: "Herdr",
  orca: "Orca",
});

export const HUB_DEEP_LINK_LABELS = Object.freeze({
  herdr: "在 Herdr 中打开",
  orca: "在 Orca 中打开",
  "agent-home": "在 Agent Home 中打开",
  "opc-os": "打开 OPC 面板",
});

export const HUB_STATUS_LABELS = Object.freeze({
  proposal: "待确认",
  queued: "排队中",
  running: "运行中",
  waiting_input: "等你回复",
  waiting_approval: "待处理",
  completed: "已完成",
  failed: "失败",
  cancelled: "已取消",
  unknown: "状态未知",
});

export const TERMINAL_HUB_STATUSES = new Set(["completed", "failed", "cancelled"]);
export const MAX_PROGRESS_STEPS = 12;

const ARTIFACT_KIND_LABELS = Object.freeze({
  diff: "改动",
  file: "文件",
  test: "测试",
  pr: "PR",
  url: "链接",
  summary: "摘要",
  log: "日志",
});

const DIALOG_KEY_PRESETS = Object.freeze([
  { label: "允许 (y + Enter)", keys: "y\r" },
  { label: "拒绝 (n + Enter)", keys: "n\r" },
  { label: "回车确认 (Enter)", keys: "\r" },
  { label: "取消 (Esc)", keys: "\x1b" },
]);

export function hubDisplayName(hubId, hubs = []) {
  const id = String(hubId || "").trim();
  const matched = Array.isArray(hubs) ? hubs.find((h) => h && h.id === id) : null;
  if (matched?.title) return String(matched.title);
  if (HUB_DISPLAY_NAMES[id]) return HUB_DISPLAY_NAMES[id];
  return id || "外部 Agent";
}

export function hubDeepLinkLabel(hubId) {
  const id = String(hubId || "").trim();
  return HUB_DEEP_LINK_LABELS[id] || `在 ${hubDisplayName(id)} 中打开`;
}

export function hubStatusLabel(status) {
  const key = String(status || "unknown");
  return HUB_STATUS_LABELS[key] || HUB_STATUS_LABELS.unknown;
}

export function taskCardKey(task) {
  return String(
    task?.cardId ||
      task?.proposalId ||
      task?.pagelensTaskId ||
      (task?.hubId && (task?.hubTaskId || task?.targetId)
        ? `${task.hubId}:${task.hubTaskId || task.targetId}`
        : ""),
  );
}

export function shortTaskTitle(task) {
  const raw = String(task?.title || task?.task || task?.summary || "外部任务")
    .replace(/\s+/g, " ")
    .trim();
  if (!raw) return "外部任务";
  return raw.length > 48 ? `${raw.slice(0, 47)}…` : raw;
}

export function isSafeHttpUrl(raw) {
  if (typeof raw !== "string" || !raw.trim()) return false;
  try {
    const parsed = new URL(raw);
    return parsed.protocol === "http:" || parsed.protocol === "https:";
  } catch {
    return false;
  }
}

export function formatArtifactQuote(task, artifact) {
  const hubName = hubDisplayName(task?.hubId);
  const title = shortTaskTitle(task);
  const lines = [];
  if (artifact) {
    const kind = ARTIFACT_KIND_LABELS[artifact.kind] || artifact.kind || "结果";
    const head = [kind, artifact.label].filter(Boolean).join(" · ");
    if (head) lines.push(head);
    if (artifact.stats) lines.push(String(artifact.stats));
    if (artifact.summary) lines.push(String(artifact.summary).trim().slice(0, 420));
    if (artifact.path) lines.push(`文件：${artifact.path}`);
    if (artifact.url) lines.push(`链接：${artifact.url}`);
  } else if (task?.summary) {
    lines.push(String(task.summary).trim().slice(0, 500));
  }
  const body = lines.filter(Boolean).join("\n") || "（无摘要）";
  return `> 【${hubName} · ${title}】\n> ${body.split("\n").join("\n> ")}\n\n`;
}

/**
 * 仅在来源会话处于当前激活对话视图、主对话未忙碌且消息流位于底部时，才允许触发自动短总结回调。
 */
export function shouldAutoSummarizeCompletion({
  task,
  activeSessionId = null,
  activeView = "chat",
  isBusy = false,
  isAtBottom = true,
} = {}) {
  if (!task || task.status !== "completed") return false;
  if (activeView !== "chat") return false;
  if (Boolean(isBusy)) return false;
  if (!Boolean(isAtBottom)) return false;
  if (task.sessionId && activeSessionId && task.sessionId !== activeSessionId) return false;
  if (task.sessionId && !activeSessionId) return false;
  return true;
}

function formatStepText(step) {
  if (typeof step === "string") return step;
  if (!step || typeof step !== "object") return "";
  const time = step.ts ? new Date(step.ts).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", second: "2-digit" }) : "";
  const body = step.summary || step.message || step.phase || step.name || step.text || "";
  return [time, body].filter(Boolean).join(" · ");
}

function getDraft(drafts, key) {
  if (!drafts || !key) return {};
  if (drafts instanceof Map) {
    if (!drafts.has(key)) drafts.set(key, {});
    return drafts.get(key);
  }
  if (!drafts[key]) drafts[key] = {};
  return drafts[key];
}

function buildHubOptions(hubs, currentHubId, defaultHub) {
  const seen = new Set();
  const list = [];
  const byId = new Map();
  if (Array.isArray(hubs)) {
    for (const h of hubs) {
      if (h?.id) byId.set(h.id, h);
    }
  }
  for (const id of [...HUB_ORDER, currentHubId, defaultHub, ...byId.keys()]) {
    if (!id || seen.has(id)) continue;
    seen.add(id);
    const info = byId.get(id);
    const label = hubDisplayName(id, hubs);
    const offline = info && info.available === false;
    list.push({
      id,
      label: offline ? `${label}（离线）` : label,
      plainLabel: label,
      available: info ? info.available !== false : true,
    });
  }
  return list;
}

function errorTextOf(err, fallback) {
  if (typeof err === "string" && err.trim()) return err.trim();
  if (err && typeof err === "object") {
    if (typeof err.message === "string" && err.message.trim()) return err.message.trim();
    if (typeof err.code === "string" && err.code.trim()) return err.code.trim();
  }
  return fallback;
}

function normalizeRequestedAttachments(raw) {
  if (Array.isArray(raw)) {
    return {
      pageText: raw.includes("pageText"),
      screenshot: raw.includes("screenshot"),
      history: raw.includes("history"),
    };
  }
  if (raw && typeof raw === "object") {
    return {
      pageText: Boolean(raw.pageText),
      screenshot: Boolean(raw.screenshot),
      history: Boolean(raw.history),
    };
  }
  return { pageText: false, screenshot: false, history: false };
}

function makeEl(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined && text !== null) node.textContent = String(text);
  return node;
}

function renderProposalCard(task, options, draft) {
  const {
    hubs = [],
    defaultHub = "opc-os",
    taintLevel = "clean",
    onConfirmProposal,
    onDismissProposal,
  } = options;
  const key = taskCardKey(task);
  const initialHubId = draft.proposalHubId || task.hubId || defaultHub || "opc-os";
  const effectiveTaint = task.taint === "high" || taintLevel === "high" ? "high" : (task.taint || taintLevel || "clean");

  const card = makeEl("article", "hub-task-card is-proposal");
  card.dataset.hubCardId = key;
  card.dataset.hubStatus = "proposal";
  card.setAttribute("aria-label", `外部 Agent 委派确认：${shortTaskTitle(task)}`);

  const header = makeEl("div", "hub-card-header");
  const titleWrap = makeEl("div", "hub-card-title-wrap");
  const titleEl = makeEl("strong", "hub-card-title", `${hubDisplayName(initialHubId, hubs)} · ${shortTaskTitle(task)}`);
  titleEl.title = `${hubDisplayName(initialHubId, hubs)} · ${task.title || task.task || ""}`;
  titleWrap.append(titleEl);
  const pill = makeEl("span", "hub-status-pill is-proposal", hubStatusLabel("proposal"));
  header.append(titleWrap, pill);
  card.append(header);

  const body = makeEl("div", "hub-card-body");

  if (task.reason) {
    body.append(makeEl("p", "hub-proposal-reason", task.reason));
  }

  // Hub selector
  const hubRow = makeEl("label", "hub-field");
  hubRow.append(makeEl("span", "hub-field-label", "目标外部 Hub"));
  const select = document.createElement("select");
  select.className = "hub-proposal-select";
  select.setAttribute("aria-label", "目标外部 Hub");
  const hubOpts = buildHubOptions(hubs, initialHubId, defaultHub);
  for (const opt of hubOpts) {
    const o = document.createElement("option");
    o.value = opt.id;
    o.textContent = opt.label;
    select.append(o);
  }
  select.value = initialHubId;
  hubRow.append(select);
  body.append(hubRow);

  // Full editable task text (NEVER truncated!)
  const taskRow = makeEl("label", "hub-field");
  taskRow.append(makeEl("span", "hub-field-label", "完整任务内容（可编辑）"));
  const taskInput = document.createElement("textarea");
  taskInput.className = "hub-proposal-textarea";
  taskInput.rows = 4;
  taskInput.setAttribute("aria-label", "完整任务内容");
  taskInput.value = draft.proposalTask !== undefined ? String(draft.proposalTask) : String(task.task || "");
  taskRow.append(taskInput);
  body.append(taskRow);

  // E1 opt-in attachments — ALL unchecked by default
  const requested = normalizeRequestedAttachments(task.requestedAttachments);
  const includeGroup = makeEl("div", "hub-check-group");
  includeGroup.append(makeEl("div", "hub-field-label", "可选附带上下文（默认不发送）"));

  const makeCheck = (attrName, attrVal, labelText, initialChecked, hintText = "") => {
    const label = makeEl("label", "hub-check");
    const box = document.createElement("input");
    box.type = "checkbox";
    box.checked = Boolean(initialChecked);
    box.setAttribute(attrName, attrVal);
    const span = makeEl("span", "", labelText);
    label.append(box, span);
    if (hintText) label.append(makeEl("small", "hub-check-hint", hintText));
    return { label, box };
  };

  const ckPage = makeCheck(
    "data-include",
    "pageText",
    "附带网页正文",
    draft.includePageText === true,
    requested.pageText ? "（模型建议）" : "",
  );
  const ckShot = makeCheck(
    "data-include",
    "screenshot",
    "附带当前截图",
    draft.includeScreenshot === true,
    requested.screenshot ? "（模型建议）" : "",
  );
  const ckHist = makeCheck(
    "data-include",
    "history",
    "附带最近对话",
    draft.includeHistory === true,
    requested.history ? "（模型建议）" : "",
  );
  includeGroup.append(ckPage.label, ckShot.label, ckHist.label);
  body.append(includeGroup);

  // Callback permissions — read-only default, page:act unchecked by default
  const cbGroup = makeEl("div", "hub-check-group");
  const requestedAct = Array.isArray(task.requestedCallbackScopes) && task.requestedCallbackScopes.includes("page:act");
  const ckAct = makeCheck(
    "data-callback-act",
    "1",
    "允许操作当前页 page:act",
    draft.allowPageAct === true,
    requestedAct ? "（模型请求）" : "",
  );
  const cbNote = makeEl("p", "hub-muted-note", "默认仅允许只读回查当前页（tabs:read / page:read），任务结束后自动失效。");
  cbGroup.append(ckAct.label, cbNote);
  body.append(cbGroup);

  // Herdr yolo opt-in (unchecked by default!)
  const yoloWrap = makeEl("div", "hub-proposal-yolo-wrap");
  const ckYolo = makeCheck("data-herdr-yolo", "1", "免审批 / yolo 模式（仅 Herdr）", draft.yolo === true);
  yoloWrap.append(ckYolo.label);
  body.append(yoloWrap);

  // Red warning banner if yolo checked OR taint === "high"
  const warnBox = makeEl("div", "hub-card-warning");
  warnBox.setAttribute("role", "alert");
  body.append(warnBox);

  const feedback = makeEl("div", "hub-card-feedback");
  feedback.setAttribute("role", "status");
  body.append(feedback);

  const actions = makeEl("div", "hub-card-actions");
  const confirmBtn = makeEl("button", "hub-btn-primary", `交给 ${hubDisplayName(initialHubId, hubs)}`);
  confirmBtn.type = "button";
  confirmBtn.dataset.action = "confirm-proposal";

  const cancelBtn = makeEl("button", "hub-btn-secondary", "取消/留下");
  cancelBtn.type = "button";
  cancelBtn.dataset.action = "dismiss-proposal";

  actions.append(confirmBtn, cancelBtn);
  body.append(actions);
  card.append(body);

  const syncProposalUi = () => {
    const selectedHub = select.value;
    const hubTitle = hubDisplayName(selectedHub, hubs);
    titleEl.textContent = `${hubTitle} · ${shortTaskTitle(task)}`;
    confirmBtn.textContent = `交给 ${hubTitle}`;
    const isHerdr = selectedHub === "herdr";
    yoloWrap.hidden = !isHerdr;
    const yoloActive = isHerdr && ckYolo.box.checked;
    const warnings = [];
    if (yoloActive) {
      warnings.push("已启用免审批 / yolo 模式：Herdr 终端将跳过本地确认提示，请确认指令与目录可信。");
    }
    if (effectiveTaint === "high") {
      warnings.push("当前页面存在高风险污点（taint=high）：请逐字核对任务内容，防止网页内容诱导外部 Agent。");
    }
    warnBox.hidden = warnings.length === 0;
    warnBox.textContent = warnings.join(" ");
  };

  select.addEventListener("change", () => {
    draft.proposalHubId = select.value;
    syncProposalUi();
  });
  taskInput.addEventListener("input", () => {
    draft.proposalTask = taskInput.value;
  });
  ckPage.box.addEventListener("change", () => {
    draft.includePageText = ckPage.box.checked;
  });
  ckShot.box.addEventListener("change", () => {
    draft.includeScreenshot = ckShot.box.checked;
  });
  ckHist.box.addEventListener("change", () => {
    draft.includeHistory = ckHist.box.checked;
  });
  ckAct.box.addEventListener("change", () => {
    draft.allowPageAct = ckAct.box.checked;
  });
  ckYolo.box.addEventListener("change", () => {
    draft.yolo = ckYolo.box.checked;
    syncProposalUi();
  });

  confirmBtn.addEventListener("click", async () => {
    const editedTask = taskInput.value.trim();
    if (!editedTask) {
      feedback.textContent = "任务内容不能为空。";
      feedback.classList.add("is-error");
      taskInput.focus();
      return;
    }
    const chosenHub = select.value;
    const allowAct = ckAct.box.checked;
    const payload = {
      hubId: chosenHub,
      targetId: task.targetId || undefined,
      cwd: task.cwd || undefined,
      task: editedTask,
      mode: "explicit",
      principal: "user",
      include: {
        pageText: ckPage.box.checked,
        screenshot: ckShot.box.checked,
        history: ckHist.box.checked,
      },
      callbackScopes: allowAct ? ["tabs:read", "page:read", "page:act"] : ["tabs:read", "page:read"],
      yolo: chosenHub === "herdr" ? ckYolo.box.checked : false,
    };
    confirmBtn.disabled = true;
    cancelBtn.disabled = true;
    feedback.classList.remove("is-error");
    feedback.textContent = `正在交给 ${hubDisplayName(chosenHub, hubs)}…`;
    try {
      const res = await onConfirmProposal?.(task, payload);
      if (res && res.ok === false) {
        throw new Error(errorTextOf(res.error, "派发失败"));
      }
    } catch (err) {
      confirmBtn.disabled = false;
      cancelBtn.disabled = false;
      feedback.classList.add("is-error");
      feedback.textContent = err?.message || String(err || "派发失败");
    }
  });

  cancelBtn.addEventListener("click", () => {
    onDismissProposal?.(task);
  });

  syncProposalUi();
  return card;
}

export function createHubTaskCard(task, options = {}) {
  const key = taskCardKey(task);
  const draft = getDraft(options.drafts, key);
  const status = String(task?.status || "unknown");

  if (status === "proposal") {
    return renderProposalCard(task, options, draft);
  }

  const {
    hubs = [],
    compact = false,
    onReply,
    onAnswerDialog,
    onCancel,
    onFocus,
    onCite,
    onToggleFollowup,
    onDismissCard,
  } = options;

  const hubName = hubDisplayName(task.hubId, hubs);
  const titleText = `${hubName} · ${shortTaskTitle(task)}`;
  const isTerminal = TERMINAL_HUB_STATUSES.has(status);
  const isUnmanaged = task.managed === false;

  const card = makeEl("article", `hub-task-card is-${status}${compact ? " is-compact" : ""}`);
  card.dataset.hubCardId = key;
  card.dataset.hubId = String(task.hubId || "");
  card.dataset.hubStatus = status;
  if (task.managed !== undefined) card.dataset.managed = String(Boolean(task.managed));

  // Header
  const header = makeEl("div", "hub-card-header");
  const titleWrap = makeEl("div", "hub-card-title-wrap");
  if (status === "running" || status === "queued") {
    titleWrap.append(makeEl("span", "hub-card-pulse"));
  }
  const titleEl = makeEl("strong", "hub-card-title", titleText);
  titleEl.title = `${hubName} · ${task.title || task.task || ""}`;
  titleWrap.append(titleEl);

  const headRight = makeEl("div", "hub-card-head-right");
  const pill = makeEl("span", `hub-status-pill is-${status}`, hubStatusLabel(status));
  const deepLinkBtn = makeEl("button", "hub-btn-link", hubDeepLinkLabel(task.hubId));
  deepLinkBtn.type = "button";
  deepLinkBtn.dataset.action = "focus";
  headRight.append(pill, deepLinkBtn);
  header.append(titleWrap, headRight);
  card.append(header);

  const body = makeEl("div", "hub-card-body");
  const feedback = makeEl("div", "hub-card-feedback");
  feedback.setAttribute("role", "status");

  const runFocus = async (artifact = null) => {
    if (!onFocus) return;
    feedback.classList.remove("is-error");
    try {
      const res = await onFocus(task, artifact);
      if (res && res.ok === false) {
        if (res.command) {
          feedback.textContent = `无法直接唤起窗口，请在终端执行：${res.command}`;
        } else {
          feedback.classList.add("is-error");
          feedback.textContent = errorTextOf(res.error, "无法打开外部目标");
        }
      }
    } catch (err) {
      feedback.classList.add("is-error");
      feedback.textContent = err?.message || String(err || "打开失败");
    }
  };
  deepLinkBtn.addEventListener("click", () => {
    void runFocus(null);
  });

  // Meta line (phase / cwd / unmanaged tag / historyGap)
  const metaBits = [];
  if (task.phase) metaBits.push(String(task.phase));
  if (task.cwd) metaBits.push(String(task.cwd));
  if (isUnmanaged) metaBits.push("已挂载外部会话");
  if (metaBits.length) {
    const metaEl = makeEl("div", "hub-card-meta", metaBits.join(" · "));
    metaEl.title = metaBits.join(" · ");
    body.append(metaEl);
  }
  if (task.historyGap) {
    body.append(makeEl("div", "hub-muted-note", "部分历史事件已跳过，已同步最新状态。"));
  }

  // Summary / Error
  if (task.summary) {
    body.append(makeEl("p", "hub-card-summary", task.summary));
  }
  if (task.error) {
    const errText = typeof task.error === "string" ? task.error : (task.error.message || task.error.code || "任务失败");
    body.append(makeEl("div", "hub-card-error", errText));
  }

  // Collapsible progress log (last 12 steps)
  const steps = Array.isArray(task.steps) ? task.steps.slice(-MAX_PROGRESS_STEPS) : [];
  if (steps.length > 0) {
    const details = makeEl("details", "hub-progress-log");
    if (draft.logOpen) details.open = true;
    const summary = makeEl("summary", "hub-progress-summary", `执行进度（最近 ${steps.length} 步）`);
    const list = makeEl("ol", "hub-progress-steps");
    for (const step of steps) {
      const text = formatStepText(step);
      if (!text) continue;
      const li = makeEl("li", "hub-progress-step", text);
      li.title = text;
      list.append(li);
    }
    details.addEventListener("toggle", () => {
      draft.logOpen = details.open;
    });
    details.append(summary, list);
    body.append(details);
  }

  // waiting_input inline reply — NO 30s timer, preserves text on submit failure!
  if (status === "waiting_input") {
    const waitBox = makeEl("div", "hub-waiting-box");
    if (task.waitingPrompt) {
      waitBox.append(makeEl("p", "hub-waiting-prompt", task.waitingPrompt));
    }
    const replyRow = makeEl("div", "hub-reply-row");
    const replyInput = document.createElement("textarea");
    replyInput.className = "hub-reply-input";
    replyInput.rows = 2;
    replyInput.placeholder = "直接回复这个 Agent…";
    replyInput.setAttribute("aria-label", `回复 ${hubName}`);
    replyInput.value = typeof draft.replyText === "string" ? draft.replyText : "";

    const replyBtn = makeEl("button", "hub-btn-primary", "回复");
    replyBtn.type = "button";
    replyBtn.dataset.action = "reply";

    const submitReply = async () => {
      const text = replyInput.value.trim();
      if (!text) {
        feedback.classList.add("is-error");
        feedback.textContent = "请先输入回复内容。";
        replyInput.focus();
        return;
      }
      replyBtn.disabled = true;
      feedback.classList.remove("is-error");
      feedback.textContent = "正在发送回复…";
      try {
        const res = await onReply?.(task, text);
        if (res && res.ok === false) {
          throw new Error(errorTextOf(res.error, "回复发送失败"));
        }
        replyInput.value = "";
        draft.replyText = "";
        feedback.textContent = "回复已发送。";
      } catch (err) {
        // Preserve text in reply box on failure; never leak into main composer!
        draft.replyText = replyInput.value;
        feedback.classList.add("is-error");
        feedback.textContent = `发送失败：${err?.message || String(err || "请重试")}`;
      } finally {
        replyBtn.disabled = false;
      }
    };

    replyInput.addEventListener("input", () => {
      draft.replyText = replyInput.value;
    });
    replyInput.addEventListener("keydown", (e) => {
      if (e.key === "Enter" && (e.metaKey || e.ctrlKey) && !e.isComposing) {
        e.preventDefault();
        e.stopPropagation();
        void submitReply();
      }
    });
    replyBtn.addEventListener("click", () => {
      void submitReply();
    });

    replyRow.append(replyInput, replyBtn);
    waitBox.append(replyRow);
    body.append(waitBox);
  }

  // waiting_approval or Herdr blocked state
  if (status === "waiting_approval" || task.blocked) {
    const blocked = task.blocked || {};
    const blockedBox = makeEl("div", "hub-blocked-box");
    const blockedHead = makeEl("div", "hub-blocked-head");
    const kindText = blocked.kind ? `阻塞类型：${blocked.kind}` : "需要你处理确认";
    blockedHead.append(makeEl("span", "hub-blocked-kind", kindText));
    if (blocked.app) blockedHead.append(makeEl("span", "hub-blocked-app", blocked.app));
    blockedBox.append(blockedHead);
    if (blocked.msg) {
      blockedBox.append(makeEl("p", "hub-blocked-msg", blocked.msg));
    }

    const openPrimary = makeEl("button", "hub-btn-primary", hubDeepLinkLabel(task.hubId));
    openPrimary.type = "button";
    openPrimary.dataset.action = "focus-blocked";
    openPrimary.addEventListener("click", () => {
      void runFocus(null);
    });
    blockedBox.append(openPrimary);

    // Collapsed opt-in quick-key dialog handler requiring explicit confirmation
    const shortcut = makeEl("details", "hub-dialog-shortcut");
    if (draft.dialogOpen) shortcut.open = true;
    shortcut.append(makeEl("summary", "hub-dialog-summary", "展开快捷按键处理"));

    const shortcutBody = makeEl("div", "hub-dialog-body");
    const keySelect = document.createElement("select");
    keySelect.className = "hub-dialog-select";
    keySelect.setAttribute("aria-label", "选择要发送的快捷按键");
    for (const preset of DIALOG_KEY_PRESETS) {
      const o = document.createElement("option");
      o.value = preset.keys;
      o.textContent = preset.label;
      keySelect.append(o);
    }
    if (typeof draft.dialogKeys === "string") keySelect.value = draft.dialogKeys;

    const confirmLabel = makeEl("label", "hub-check");
    const confirmBox = document.createElement("input");
    confirmBox.type = "checkbox";
    confirmBox.dataset.dialogConfirm = "1";
    confirmBox.checked = draft.dialogConfirmed === true;
    confirmLabel.append(confirmBox, makeEl("span", "", "我已核对上方提示，确认发送该按键"));

    const sendKeyBtn = makeEl("button", "hub-btn-secondary", "确认发送按键");
    sendKeyBtn.type = "button";
    sendKeyBtn.dataset.action = "answer-dialog";
    sendKeyBtn.disabled = !confirmBox.checked;

    keySelect.addEventListener("change", () => {
      draft.dialogKeys = keySelect.value;
    });
    confirmBox.addEventListener("change", () => {
      draft.dialogConfirmed = confirmBox.checked;
      sendKeyBtn.disabled = !confirmBox.checked;
    });
    sendKeyBtn.addEventListener("click", async () => {
      if (!confirmBox.checked) {
        feedback.classList.add("is-error");
        feedback.textContent = "请先勾选确认框后再发送按键。";
        return;
      }
      sendKeyBtn.disabled = true;
      feedback.classList.remove("is-error");
      feedback.textContent = "正在发送按键…";
      try {
        const res = await onAnswerDialog?.(task, { keys: keySelect.value, userConfirmed: true });
        if (res && res.ok === false) {
          throw new Error(errorTextOf(res.error, "发送按键失败"));
        }
        confirmBox.checked = false;
        draft.dialogConfirmed = false;
        feedback.textContent = "已发送按键。";
      } catch (err) {
        feedback.classList.add("is-error");
        feedback.textContent = err?.message || String(err || "发送按键失败");
      } finally {
        sendKeyBtn.disabled = !confirmBox.checked;
      }
    });

    shortcut.addEventListener("toggle", () => {
      draft.dialogOpen = shortcut.open;
    });
    shortcutBody.append(keySelect, confirmLabel, sendKeyBtn);
    shortcut.append(shortcutBody);
    blockedBox.append(shortcut);
    body.append(blockedBox);
  }

  // Completed structured deliverables (NO auto-loaded remote images, strictly textContent)
  const artifacts = Array.isArray(task.artifacts) ? task.artifacts : [];
  if (artifacts.length > 0) {
    const list = makeEl("div", "hub-artifacts");
    for (const artifact of artifacts) {
      if (!artifact || typeof artifact !== "object") continue;
      const row = makeEl("div", "hub-artifact-row");
      const info = makeEl("div", "hub-artifact-info");
      const head = makeEl("div", "hub-artifact-head");
      const kindLabel = ARTIFACT_KIND_LABELS[artifact.kind] || artifact.kind || "产物";
      head.append(makeEl("span", "hub-artifact-kind", kindLabel));
      const labelText = artifact.label || artifact.path || artifact.url || "结果";
      const labelEl = makeEl("strong", "hub-artifact-label", labelText);
      labelEl.title = String(labelText);
      head.append(labelEl);
      info.append(head);

      const detailParts = [artifact.stats, artifact.summary, artifact.path, artifact.url]
        .filter((v) => typeof v === "string" && v.trim() && v !== labelText);
      if (detailParts.length) {
        const detailEl = makeEl("div", "hub-artifact-detail", detailParts.join(" · "));
        detailEl.title = detailParts.join(" · ");
        info.append(detailEl);
      }

      const ops = makeEl("div", "hub-artifact-ops");
      const citeBtn = makeEl("button", "hub-btn-mini", "引用");
      citeBtn.type = "button";
      citeBtn.dataset.action = "cite-artifact";
      citeBtn.title = "插入引用到主输入框（不会自动发送）";
      citeBtn.addEventListener("click", () => {
        onCite?.(formatArtifactQuote(task, artifact), task, artifact);
      });

      const openBtn = makeEl("button", "hub-btn-mini", "打开");
      openBtn.type = "button";
      openBtn.dataset.action = "open-artifact";
      openBtn.addEventListener("click", () => {
        void runFocus(artifact);
      });
      ops.append(citeBtn, openBtn);
      row.append(info, ops);
      list.append(row);
    }
    body.append(list);
  }

  body.append(feedback);

  // Footer actions row
  const actions = makeEl("div", "hub-card-actions");

  if (!isTerminal && onToggleFollowup) {
    const pinBtn = makeEl("button", "hub-btn-secondary", task.pinned ? "取消跟进" : "单独跟进");
    pinBtn.type = "button";
    pinBtn.dataset.action = "toggle-followup";
    pinBtn.setAttribute("aria-pressed", String(Boolean(task.pinned)));
    pinBtn.addEventListener("click", () => onToggleFollowup(task));
    actions.append(pinBtn);
  }

  if (status === "completed" && (task.summary || artifacts.length > 0) && onCite) {
    const citeSummaryBtn = makeEl("button", "hub-btn-secondary", "引用摘要");
    citeSummaryBtn.type = "button";
    citeSummaryBtn.dataset.action = "cite-summary";
    citeSummaryBtn.addEventListener("click", () => {
      onCite(formatArtifactQuote(task, null), task, null);
    });
    actions.append(citeSummaryBtn);
  }

  if (!isTerminal && onCancel) {
    const stopBtn = makeEl(
      "button",
      isUnmanaged ? "hub-btn-secondary" : "hub-btn-danger",
      isUnmanaged ? "断开" : "取消",
    );
    stopBtn.type = "button";
    stopBtn.dataset.action = isUnmanaged ? "detach" : "cancel";
    stopBtn.title = isUnmanaged
      ? "仅从 PageLens 断开视图，不会终止本机原有会话"
      : "取消此 PageLens 派发的外部任务";
    stopBtn.addEventListener("click", async () => {
      stopBtn.disabled = true;
      feedback.classList.remove("is-error");
      try {
        const res = await onCancel(task, { stopRemote: !isUnmanaged });
        if (res && res.ok === false) {
          throw new Error(errorTextOf(res.error, isUnmanaged ? "断开失败" : "取消失败"));
        }
      } catch (err) {
        stopBtn.disabled = false;
        feedback.classList.add("is-error");
        feedback.textContent = err?.message || String(err || "操作失败");
      }
    });
    actions.append(stopBtn);
  }

  if (isTerminal && onDismissCard) {
    const dismissBtn = makeEl("button", "hub-btn-mini", "收起卡片");
    dismissBtn.type = "button";
    dismissBtn.dataset.action = "dismiss-card";
    dismissBtn.addEventListener("click", () => onDismissCard(task));
    actions.append(dismissBtn);
  }

  if (actions.childElementCount > 0) {
    body.append(actions);
  }

  card.append(body);
  return card;
}
