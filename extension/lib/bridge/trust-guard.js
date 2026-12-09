/**
 * 持 token 的外部 Agent 直调工具 = 委托人动作（不经 LLM 确认），但两条护栏始终保留：
 *  1. 出站：目的地 ∉ token origins ∪ token egress → EGRESS_NOT_ALLOWED
 *  2. 不可逆清单：命中且 token 未显式免清单 → CONFIRMATION_REQUIRED + pendingId（进待批准队列，侧栏批准）；
 *     Agent 用相同参数重试时消费一次批准并执行。从不阻塞等待。
 * bridge 工具名到 P4 判定用的工具名的映射都在这里；bridge/index.js 与 inbox 只调用 enforceTokenGuards。
 */
import { checkEgress, buildEgressPolicy } from "../agent/egress.js";
import { decideToolCall } from "../agent/trust/decide.js";
import { IRREVERSIBLE_ITEMS, matchIrreversible, normalizeIrreversibleActions } from "../agent/trust/irreversible.js";
import { READ_ONLY_TOOLS } from "../agent/trust/tool-classes.js";
import { isSensitiveSetting } from "../agent/settings-tools.js";
import { splitArticlePlatforms } from "../../flows/article-publish/doocs-source.js";
import { BridgeError, ERROR_CODES } from "./protocol.js";
import { isSensitiveUploadPath } from "./tools-browser.js";

/** bridge 工具 → checkEgress 认识的同类工具 */
const EGRESS_ALIASES = Object.freeze({
  create_window: "open_tab",
  set_input_value: "fill",
  select_option: "fill",
  paste_rich_trusted: "paste_into_page",
  "inbox.paste_html": "paste_into_page",
  "inbox.wechat_fill_draft": "paste_into_page",
});

/** bridge 工具 → matchIrreversible 认识的同类工具 */
const IRREVERSIBLE_ALIASES = Object.freeze({
  create_window: "open_tab",
  set_input_value: "fill",
  paste_rich_trusted: "paste_into_page",
  "inbox.cose_publish": "cose_publish",
  "inbox.paste_html": "paste_into_page",
  "inbox.wechat_fill_draft": "paste_into_page",
});

/** P4 清单里没有、bridge 才有的删除类工具 */
const DELETE_TOOLS = Object.freeze({
  close_tab: "关闭标签",
  close_tab_group: "关闭整个标签组",
  delete_saved_tab_group: "永久删除已保存的标签组",
  close_window: "关闭整个窗口",
});

/** 工具自己会硬拒绝的调用（受保护设置、敏感上传路径）不进待批准队列，让 Agent 直接拿到真正的错误 */
function toolWillReject(toolName, args) {
  if (toolName === "update_settings") return (Array.isArray(args?.changes) ? args.changes : []).some((c) => isSensitiveSetting(String(c?.key || "")));
  if (toolName === "upload_file") return (Array.isArray(args?.paths) ? args.paths : []).map(String).some(isSensitiveUploadPath);
  return false;
}

export function approvalPrincipal(record) {
  return `token:${record?.id || ""}`;
}

export function tokenEgressPolicy(record) {
  return buildEgressPolicy({ tokenEgress: [...(record?.origins || []), ...(record?.egress || [])] });
}

/** 命中的不可逆清单项（尊重用户在设置里关掉的项）；null 表示未命中 */
export function matchTokenIrreversible(toolName, args = {}, settings = {}, { targetUrl = "", elementText = "" } = {}) {
  if (DELETE_TOOLS[toolName]) {
    if (!normalizeIrreversibleActions(settings?.irreversibleActions).delete) return null;
    const { id, label } = IRREVERSIBLE_ITEMS.find((i) => i.id === "delete");
    return { id, label, reason: DELETE_TOOLS[toolName] };
  }
  if (toolName === "flow_size_chart_action" && args.action === "open") {
    if (!normalizeIrreversibleActions(settings?.irreversibleActions).publish_send) return null;
    return { id: "publish_send", label: "保存 Shopee 店铺尺码表", reason: "新建并保存 Shopee 店铺尺码表" };
  }
  if (toolName === "article_publish_draft") {
    const { otherPlatforms } = splitArticlePlatforms(args?.platforms, { defaultToWechat: true });
    const sendsOutside = otherPlatforms.length > 0 && (args?.confirmOtherPlatforms === true || args?.mode === "publish");
    if (sendsOutside) {
      if (!normalizeIrreversibleActions(settings?.irreversibleActions).publish_send) return null;
      const { id, label } = IRREVERSIBLE_ITEMS.find((i) => i.id === "publish_send");
      const reason = args?.confirmOtherPlatforms === true
        ? `通过 Doocs COSE 同步到外部平台：${otherPlatforms.join("、")}`
        : `向外部平台发布：${otherPlatforms.join("、")}`;
      return { id, label, reason };
    }
  }
  const name = IRREVERSIBLE_ALIASES[toolName] || toolName;
  return matchIrreversible(name, args, settings, { targetUrl, elementText });
}

/**
 * 纯判定。
 * @returns {{ ok: true, irreversible: object|null, optOut?: boolean }
 *   | { ok: false, code: "EGRESS_NOT_ALLOWED", egress: object }
 *   | { ok: false, code: "CONFIRMATION_REQUIRED", irreversible: object }}
 */
export function checkTokenCall(toolName, args = {}, { record, settings = {}, targetUrl = "", sourceTabUrl = "", elementText = "" } = {}) {
  const egress = checkEgress(EGRESS_ALIASES[toolName] || toolName, args, { targetUrl, sourceTabUrl, policy: tokenEgressPolicy(record) });
  if (!egress.ok) return { ok: false, code: ERROR_CODES.EGRESS_NOT_ALLOWED, egress };
  const irreversible = toolWillReject(toolName, args) ? null : matchTokenIrreversible(toolName, args, settings, { targetUrl, elementText });
  if (!irreversible) return { ok: true, irreversible: null };
  if (record?.skipIrreversible === true) return { ok: true, irreversible, optOut: true };
  return { ok: false, code: ERROR_CODES.CONFIRMATION_REQUIRED, irreversible };
}

/**
 * 判定并落实：放行返回 { confirmed, irreversible, optOut }；否则抛 BridgeError。
 * approvals：approval-queue（enqueue / consumeApproved / consumeRejected）。
 */
export async function enforceTokenGuards(toolName, args = {}, { record, settings = {}, targetUrl = "", sourceTabUrl = "", elementText = "", approvals, sessionId = "" } = {}) {
  const verdict = checkTokenCall(toolName, args, { record, settings, targetUrl, sourceTabUrl, elementText });
  if (verdict.ok) return { confirmed: false, irreversible: verdict.irreversible?.id || null, optOut: verdict.optOut === true };

  if (verdict.code === ERROR_CODES.EGRESS_NOT_ALLOWED) {
    const { destination, origin, channel, reason } = verdict.egress;
    throw new BridgeError(ERROR_CODES.EGRESS_NOT_ALLOWED, `出站拦截：${reason}`, {
      hint: "目的地不在 token 的网站范围或出站白名单里。不要换别的方式外发；请用户在 PageLens 设置 → 外部 Agent 新建一个出站白名单包含它的 token。",
      details: { channel, destination: destination || null, origin: origin || null },
    });
  }

  const item = verdict.irreversible;
  const principal = approvalPrincipal(record);
  if (!approvals) {
    throw new BridgeError(ERROR_CODES.CONFIRMATION_REQUIRED, `不可逆操作需用户批准：${item.reason}（待批准队列不可用）`, {
      retryable: false,
      details: { item: { id: item.id, label: item.label } },
    });
  }
  if (await approvals.consumeApproved(toolName, args, { principal })) return { confirmed: true, irreversible: item.id, optOut: false };
  if (await approvals.consumeRejected(toolName, args, { principal })) {
    throw new BridgeError(ERROR_CODES.CONFIRMATION_REJECTED, `用户拒绝了这次操作：${item.reason}`, {
      hint: "不要换别的工具绕过。再次用相同参数调用会重新进入待批准队列。",
      details: { item: { id: item.id, label: item.label } },
    });
  }
  const entry = await approvals.enqueue({
    toolName,
    args,
    reason: `外部 Agent「${record?.name || "?"}」：${item.reason}`,
    item,
    principal,
    sessionId: sessionId || "",
  });
  throw new BridgeError(ERROR_CODES.CONFIRMATION_REQUIRED, `不可逆操作需用户批准：${item.reason}`, {
    hint: "已放入待批准队列。请用户在 PageLens 侧栏「待批准」里批准，然后用完全相同的参数重试（每次批准只放行一次）。",
    details: { pendingId: entry.id, item: { id: item.id, label: item.label } },
  });
}

// ---- Ephemeral Task Token Guards & Wait-For Reentrancy Table ----

const BRIDGE_READ_ONLY_TOOLS = new Set([
  ...READ_ONLY_TOOLS,
  "read_rendered_html",
  "pick_rich_editor",
  "wechat_pick_body_editor",
  "verify_editor_content",
  "list_windows",
  "list_tools",
  "job_status",
  "audit_log",
  "events_subscribe",
  "events_unsubscribe",
  "events_poll",
  "article_publish_status",
]);

const TASK_TRUST_ALIASES = Object.freeze({
  article_publish_status: "article_wechat_status",
  article_publish_accounts: "article_platform_accounts",
  set_input_value: "fill",
  paste_rich_trusted: "paste_into_page",
  activate_tab: "switch_tab",
  go_back: "navigate_tab",
  go_forward: "navigate_tab",
  set_checks: "click",
  copy_selection_trusted: "copy_selection",
  "inbox.cose_publish": "cose_publish",
  "inbox.paste_html": "paste_into_page",
  "inbox.wechat_fill_draft": "paste_into_page",
});

function isTaskDelegationLoopTool(toolName) {
  return toolName === "run_agent_task" || toolName.startsWith("agent_task_");
}

/**
 * 等待链重入检测表：记录“等待者 → 被等待目标”（例如 PageLens 会话/任务 A 正在等待外部任务 B），
 * 通过 BFS 检出直接或传递环路（A→B→A / A→B→C→A），阻断重入死锁与递归放大。
 */
export function createWaitForTable() {
  const edges = new Map(); // waiterId -> Set<targetId>
  const byCorrelation = new Map(); // correlationId -> Set<taskId>

  function addWait(waiterId, targetId, { correlationId = null } = {}) {
    const w = String(waiterId || "").trim();
    const t = String(targetId || "").trim();
    if (!w || !t) return;
    if (!edges.has(w)) edges.set(w, new Set());
    edges.get(w).add(t);
    if (correlationId) {
      const c = String(correlationId).trim();
      if (!byCorrelation.has(c)) byCorrelation.set(c, new Set());
      byCorrelation.get(c).add(t);
    }
  }

  function removeWait(waiterId, targetId) {
    const w = String(waiterId || "").trim();
    const t = String(targetId || "").trim();
    const set = edges.get(w);
    if (set) {
      set.delete(t);
      if (set.size === 0) edges.delete(w);
    }
  }

  function clearWaiter(waiterId) {
    edges.delete(String(waiterId || "").trim());
  }

  function clearTarget(targetId) {
    const t = String(targetId || "").trim();
    for (const [w, set] of edges) {
      set.delete(t);
      if (set.size === 0) edges.delete(w);
    }
    for (const [c, set] of byCorrelation) {
      set.delete(t);
      if (set.size === 0) byCorrelation.delete(c);
    }
  }

  /** 若加入边 fromId -> toId 会形成环（即从 toId 沿现有等待边可达 fromId），返回 true。 */
  function wouldCycle(fromId, toId) {
    const from = String(fromId || "").trim();
    const to = String(toId || "").trim();
    if (!from || !to) return false;
    if (from === to) return true;
    const visited = new Set([to]);
    const queue = [to];
    while (queue.length) {
      const cur = queue.shift();
      const nexts = edges.get(cur);
      if (!nexts) continue;
      for (const next of nexts) {
        if (next === from) return true;
        if (!visited.has(next)) {
          visited.add(next);
          queue.push(next);
        }
      }
    }
    return false;
  }

  function hasCorrelation(correlationId) {
    const c = String(correlationId || "").trim();
    return Boolean(c && byCorrelation.get(c)?.size);
  }

  function isWaitingOn(waiterId, targetId) {
    return Boolean(edges.get(String(waiterId || "").trim())?.has(String(targetId || "").trim()));
  }

  return {
    addWait,
    removeWait,
    clearWaiter,
    clearTarget,
    wouldCycle,
    hasCorrelation,
    isWaitingOn,
    size: () => edges.size,
  };
}

function mapContainsCycle(map, fromId, targetId) {
  const from = String(fromId || "").trim();
  const to = String(targetId || "").trim();
  if (!from || !to) return false;
  if (from === to) return true;
  const visited = new Set([to]);
  const queue = [to];
  while (queue.length) {
    const cur = queue.shift();
    const val = map.get(cur);
    const nexts = val instanceof Set ? [...val] : Array.isArray(val) ? val : val ? [val] : [];
    for (const n of nexts) {
      const s = String(n || "").trim();
      if (s === from) return true;
      if (s && !visited.has(s)) {
        visited.add(s);
        queue.push(s);
      }
    }
  }
  return false;
}

function checkWaitForReentrancy(record, request, ctx) {
  const waitFor = ctx?.waitFor;
  if (!waitFor) return;
  const args = request?.args || {};
  const candidates = [
    ctx.targetTaskId,
    ctx.targetSessionId,
    ctx.targetId,
    request?.targetTaskId,
    request?.targetSessionId,
    request?.targetId,
    args.targetTaskId,
    args.taskId,
    args.sessionId,
    args.targetSessionId,
  ]
    .map((v) => String(v || "").trim())
    .filter(Boolean);

  const winId = ctx.tab?.windowId ?? (Number.isInteger(Number(args.windowId)) ? Number(args.windowId) : null);
  if (winId != null) candidates.push(`window:${winId}`);
  const reqCorr = String(request?.correlationId || args?.correlationId || ctx?.correlationId || "").trim();
  if (reqCorr) candidates.push(reqCorr);

  const selfNodes = [record.taskId, record.correlationId].map((v) => String(v || "").trim()).filter(Boolean);

  let hit = false;
  if (typeof waitFor.wouldCycle === "function") {
    for (const self of selfNodes) {
      for (const target of candidates) {
        if (waitFor.wouldCycle(self, target)) {
          hit = true;
          break;
        }
      }
      if (hit) break;
    }
    if (!hit && reqCorr && typeof waitFor.hasCorrelation === "function" && waitFor.hasCorrelation(reqCorr)) {
      hit = true;
    }
  } else if (waitFor instanceof Set) {
    if (candidates.some((c) => waitFor.has(c))) hit = true;
    if (!hit && ctx.reentrant === true && selfNodes.some((s) => waitFor.has(s))) hit = true;
  } else if (waitFor instanceof Map) {
    for (const self of selfNodes) {
      for (const target of candidates) {
        if (mapContainsCycle(waitFor, self, target)) {
          hit = true;
          break;
        }
      }
      if (hit) break;
    }
  } else if (typeof waitFor === "function") {
    hit = Boolean(waitFor(record, request, ctx));
  }

  if (hit) {
    throw new BridgeError(ERROR_CODES.REENTRANT_DELEGATION, "检测到委派等待链重入循环，已拒绝回调。", {
      retryable: false,
      details: { taskId: record.taskId || null, correlationId: record.correlationId || null, tool: String(request?.tool || "") },
    });
  }
}

function collectReferencedTabIds(args, ctx) {
  const out = [];
  if (Number.isInteger(ctx?.tab?.id)) out.push(ctx.tab.id);
  if (Number.isInteger(args?.tabId)) out.push(args.tabId);
  if (args?.sourceTabId != null && args?.sourceTabId !== "" && Number.isInteger(Number(args.sourceTabId))) {
    out.push(Number(args.sourceTabId));
  }
  if (Number.isInteger(args?.source?.tabId)) out.push(args.source.tabId);
  if (Number.isInteger(args?.groupWithTab)) out.push(args.groupWithTab);
  if (Array.isArray(args?.tabIds)) {
    for (const id of args.tabIds) if (Number.isInteger(id)) out.push(id);
  }
  return [...new Set(out)];
}

function collectReferencedWindowIds(args, ctx) {
  const out = [];
  if (Number.isInteger(ctx?.tab?.windowId)) out.push(ctx.tab.windowId);
  if (Number.isInteger(args?.windowId)) out.push(args.windowId);
  return [...new Set(out)];
}

/**
 * 短期回调 Task Token 专属护栏：
 * 1. 禁止调用 run_agent_task / agent_task_*（DELEGATION_LOOP, retryable: false）
 * 2. 校验吊销、expiresAt、absMaxAt 与 maxCalls（UNAUTHORIZED）
 * 3. 检查 wait-for 重入表（REENTRANT_DELEGATION, retryable: false）
 * 4. 校验 bind.tabIds / bind.windowId / allowNewTabs（TASK_SCOPE_VIOLATION, retryable: false）
 * 5. 若 record.taint !== "clean" 且为写/操作工具，用 decideToolCall({ attended: false }) 校验 record.capsule
 */
export function enforceTaskTokenGuards(record, request, ctx = {}) {
  if (!record || record.kind !== "task") {
    return { ok: true, isTaskToken: false, decision: null };
  }
  const toolName = String(request?.tool || request?.toolName || "").trim();
  const args = request?.args && typeof request.args === "object" ? request.args : {};

  // 1. 深度 1 结构防环
  if (isTaskDelegationLoopTool(toolName)) {
    throw new BridgeError(ERROR_CODES.DELEGATION_LOOP, `任务回调 token 禁止调用 ${toolName}（最大委派深度为 1）。`, {
      retryable: false,
      details: { taskId: record.taskId || null, tool: toolName },
    });
  }

  // 2. 有效期（expiresAt / absMaxAt）与最大调用次数（maxCalls）
  const now = typeof ctx.now === "function" ? ctx.now() : (ctx.now ?? Date.now());
  if (record.revokedAt != null) {
    throw new BridgeError(ERROR_CODES.UNAUTHORIZED, `任务 token「${record.name || record.id}」已吊销。`, {
      retryable: false,
    });
  }
  if ((record.absMaxAt != null && now >= record.absMaxAt) || (record.expiresAt != null && now >= record.expiresAt)) {
    throw new BridgeError(ERROR_CODES.UNAUTHORIZED, `任务 token「${record.name || record.id}」已过期。`, {
      retryable: false,
      details: { expiresAt: record.expiresAt ?? null, absMaxAt: record.absMaxAt ?? null },
    });
  }
  const callsUsed = Number.isInteger(ctx.callCount) ? ctx.callCount : (record.callCount || 0);
  if (record.maxCalls != null && callsUsed >= record.maxCalls) {
    throw new BridgeError(ERROR_CODES.UNAUTHORIZED, `任务 token「${record.name || record.id}」已达到最大调用次数上限（${record.maxCalls}）。`, {
      retryable: false,
      details: { maxCalls: record.maxCalls, callCount: callsUsed },
    });
  }

  // 3. wait-for 重入环路检测
  checkWaitForReentrancy(record, request, ctx);

  // 4. bind.tabIds / bind.windowId / allowNewTabs 范围强制
  const bind = record.bind || {};
  const boundTabIds = new Set([
    ...(Array.isArray(bind.tabIds) ? bind.tabIds : []),
    ...(ctx.adoptedTabIds ? [...ctx.adoptedTabIds] : []),
  ]);
  const boundWindowId = Number.isInteger(bind.windowId) ? bind.windowId : null;
  const allowNewTabs = bind.allowNewTabs === true;

  if (
    toolName === "open_tab"
    || toolName === "create_window"
    || toolName === "article_publish_draft"
    || (toolName === "article_publish_status" && args?.reverify === true)
  ) {
    const { hasWechat } = toolName === "article_publish_draft"
      ? splitArticlePlatforms(args?.platforms, { defaultToWechat: true })
      : { hasWechat: false };
    const createsTabs = toolName !== "article_publish_draft"
      || hasWechat
      || !(args?.legacyDoocsCose === true && args?.confirmOtherPlatforms === false);
    if (createsTabs && !allowNewTabs) {
      throw new BridgeError(ERROR_CODES.TASK_SCOPE_VIOLATION, `任务 token 未允许新建标签或窗口（allowNewTabs=false）：${toolName}`, {
        retryable: false,
        details: { tool: toolName, allowNewTabs: false },
      });
    }
    if (toolName === "create_window" && boundWindowId != null) {
      throw new BridgeError(ERROR_CODES.TASK_SCOPE_VIOLATION, `任务 token 已绑定到窗口 ${boundWindowId}，禁止新建窗口。`, {
        retryable: false,
        details: { tool: toolName, boundWindowId },
      });
    }
  }

  if (boundTabIds.size > 0) {
    for (const tid of collectReferencedTabIds(args, ctx)) {
      if (!boundTabIds.has(tid)) {
        throw new BridgeError(ERROR_CODES.TASK_SCOPE_VIOLATION, `标签 ${tid} 不在任务 token 绑定的标签范围内。`, {
          retryable: false,
          details: { tabId: tid, boundTabIds: [...boundTabIds] },
        });
      }
    }
  }

  if (boundWindowId != null) {
    for (const wid of collectReferencedWindowIds(args, ctx)) {
      if (wid !== boundWindowId) {
        throw new BridgeError(ERROR_CODES.TASK_SCOPE_VIOLATION, `窗口 ${wid} 不在任务 token 绑定的窗口（${boundWindowId}）内。`, {
          retryable: false,
          details: { windowId: wid, boundWindowId },
        });
      }
    }
  }

  // 5. 污点非 clean 时的写/操作工具必须落入 record.capsule（经 decideToolCall attended:false 校验）
  let decision = null;
  if (ctx.checkTrust !== false && ctx.checkTab !== false && !BRIDGE_READ_ONLY_TOOLS.has(toolName) && record.taint !== "clean") {
    const mappedTool = TASK_TRUST_ALIASES[toolName] || toolName;
    const targetUrl = String(ctx.targetUrl || ctx.tab?.url || args?.url || "");
    const sourceUrl = String(ctx.sourceUrl || ctx.tab?.url || "");
    decision = decideToolCall({
      toolName: mappedTool,
      args,
      targetUrl,
      sourceTabUrl: String(ctx.sourceTabUrl || ""),
      userUrl: sourceUrl,
      capsule: record.capsule || null,
      taint: record.taint || "data",
      attended: false,
      settings: ctx.settings || {},
      tokenEgress: [...(record.origins || []), ...(record.egress || [])],
      skipIrreversible: false,
      elementText: String(ctx.elementText || ""),
      delegationDepth: record.delegationDepth ?? 1,
    });

    if (decision.decision === "deny") {
      if (decision.code === ERROR_CODES.EGRESS_NOT_ALLOWED) {
        throw new BridgeError(ERROR_CODES.EGRESS_NOT_ALLOWED, decision.reason, {
          retryable: false,
          details: decision.egress || undefined,
        });
      }
      if (decision.code === ERROR_CODES.DELEGATION_LOOP) {
        throw new BridgeError(ERROR_CODES.DELEGATION_LOOP, decision.reason, { retryable: false });
      }
      if (decision.code === "SENSITIVE_PATH") {
        throw new BridgeError(ERROR_CODES.PATH_NOT_ALLOWED, decision.reason, { retryable: false });
      }
      throw new BridgeError(ERROR_CODES.TASK_SCOPE_VIOLATION, decision.reason, {
        retryable: false,
        details: { trustCode: decision.code, taint: decision.taint, inCapsule: decision.inCapsule },
      });
    }
    if (decision.decision === "queue" && !ctx.deferQueue) {
      throw new BridgeError(ERROR_CODES.CONFIRMATION_REQUIRED, decision.reason, {
        retryable: true,
        details: { item: decision.irreversible },
      });
    }
  }

  return { ok: true, isTaskToken: true, decision };
}
