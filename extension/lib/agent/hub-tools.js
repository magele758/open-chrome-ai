/**
 * 侧栏专用（sidepanel-only）外部 Agent Hub LLM 工具。
 *
 * 严格约束：
 * - 仅用于侧栏主对话（delegate-sw.js 后台委派会话绝不加载，且被 FORBIDDEN_DELEGATE_TOOLS 结构性封禁）
 * - 每个工具都声明 tabMode: "none"，永不占用标签锁
 * - hub_list_agents / hub_get_status / hub_find_reference 严格只读，且仅返回白名单净化字段
 * - hub_propose_delegate 绝不阻塞 agent loop、绝不自动派发（不调用 pl.hub.dispatch），立即返回结构化 proposal 供侧栏渲染行内确认卡片
 */

export const HUB_SIDEPANEL_ONLY_TOOL_NAMES = Object.freeze([
  "hub_list_agents",
  "hub_get_status",
  "hub_find_reference",
  "hub_propose_delegate",
]);

const ALLOWED_ATTACHMENTS = new Set(["pageText", "screenshot", "history"]);
const ALLOWED_CALLBACK_SCOPES = new Set(["tabs:read", "page:read", "page:act", "tabs:manage"]);
const DEFAULT_PROPOSAL_SCOPES = Object.freeze(["tabs:read", "page:read"]);
const BIDI_CTRL_RE = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F\u200B-\u200D\u202A-\u202E\u2066-\u2069\uFEFF]/g;
const PLK_TOKEN_RE = /\bplk_[A-Za-z0-9_-]{43}\b/g;

function cleanText(value, maxChars = 400) {
  if (value == null) return "";
  return String(value)
    .replace(BIDI_CTRL_RE, "")
    .replace(PLK_TOKEN_RE, "[REDACTED_TOKEN]")
    .trim()
    .slice(0, maxChars);
}

function stripUrl(rawUrl) {
  const s = String(rawUrl || "").trim();
  if (!s) return "";
  try {
    const u = new URL(s);
    if (!["http:", "https:"].includes(u.protocol)) return "";
    return `${u.origin}${u.pathname}`;
  } catch {
    return "";
  }
}

function sanitizeTarget(raw) {
  if (!raw || typeof raw !== "object") return null;
  const hubId = cleanText(raw.hubId, 60);
  const targetId = cleanText(raw.targetId || raw.id, 160);
  if (!hubId && !targetId) return null;
  return {
    hubId,
    targetId,
    title: cleanText(raw.title || raw.name || targetId, 160),
    kind: cleanText(raw.kind || "agent", 40),
    status: cleanText(raw.status || "unknown", 40),
    where: cleanText(raw.where || "", 160),
  };
}

function sanitizeHubInfo(raw, defaultHub) {
  if (!raw || typeof raw !== "object") return null;
  const id = cleanText(raw.id || raw.hubId, 60);
  if (!id) return null;
  return {
    id,
    title: cleanText(raw.title || raw.name || id, 80),
    kind: cleanText(raw.kind || "hybrid", 40),
    available: raw.available !== false,
    isDefault: id === defaultHub,
  };
}

function sanitizeTaskStatus(task) {
  if (!task || typeof task !== "object") return null;
  const artifacts = Array.isArray(task.artifacts)
    ? task.artifacts.slice(0, 20).map((a) => ({
        kind: cleanText(a?.kind || "artifact", 40),
        label: cleanText(a?.label || "", 120),
        ...(a?.url ? { url: stripUrl(a.url) || cleanText(a.url, 300) } : {}),
        ...(a?.summary ? { summary: cleanText(a.summary, 600) } : {}),
      }))
    : [];
  const blocked =
    task.blocked && typeof task.blocked === "object"
      ? {
          kind: cleanText(task.blocked.kind || "prompt", 60),
          msg: cleanText(task.blocked.msg || "", 400),
          ...(task.blocked.app ? { app: cleanText(task.blocked.app, 60) } : {}),
        }
      : null;
  return {
    taskId: cleanText(task.pagelensTaskId || task.taskId || task.hubTaskId, 160),
    hubId: cleanText(task.hubId, 60),
    hubTaskId: cleanText(task.hubTaskId || "", 160),
    targetId: cleanText(task.targetId || "", 160),
    title: cleanText(task.title || "", 160),
    status: cleanText(task.status || "unknown", 40),
    ...(task.phase ? { phase: cleanText(task.phase, 80) } : {}),
    ...(task.summary ? { summary: cleanText(task.summary, 2000) } : {}),
    ...(task.waitingPrompt ? { waitingPrompt: cleanText(task.waitingPrompt, 1000) } : {}),
    ...(blocked ? { blocked } : {}),
    ...(artifacts.length ? { artifacts } : {}),
    ...(task.historyGap === true ? { historyGap: true } : {}),
    ...(Number.isFinite(Number(task.updatedAt)) ? { updatedAt: Number(task.updatedAt) } : {}),
  };
}

function sanitizeReferenceMatch(raw) {
  if (!raw || typeof raw !== "object") return null;
  return {
    hubId: cleanText(raw.hubId || "orca", 60),
    ...(raw.targetId ? { targetId: cleanText(raw.targetId, 160) } : {}),
    ...(raw.name ? { name: cleanText(raw.name, 120) } : {}),
    ...(raw.title ? { title: cleanText(raw.title, 160) } : {}),
    ...(raw.worktree ? { worktree: cleanText(raw.worktree, 160) } : {}),
    ...(raw.repo ? { repo: cleanText(raw.repo, 160) } : {}),
    ...(raw.status ? { status: cleanText(raw.status, 40) } : {}),
    ...(raw.linked != null ? { linked: Boolean(raw.linked) } : {}),
    ...(raw.preselect != null ? { preselect: Boolean(raw.preselect) } : {}),
    ...(raw.source ? { source: cleanText(raw.source, 40) } : {}),
  };
}

function deriveProposalTitle(task, explicitTitle) {
  const cleanExplicit = cleanText(explicitTitle, 80);
  if (cleanExplicit) return cleanExplicit;
  const firstLine = cleanText(String(task || "").split(/\r?\n/)[0] || "", 60);
  return firstLine || "外部 Agent 任务建议";
}

function obj(properties, required = []) {
  return { type: "object", properties, additionalProperties: false, required };
}

export function createHubAgentTools({
  sendHubMessage = (msg) => chrome.runtime.sendMessage(msg),
  getContext = () => ({}),
  onProposal,
  generateId = () => crypto.randomUUID(),
} = {}) {
  const safeCtx = () => {
    try {
      const c = typeof getContext === "function" ? getContext() : getContext;
      return c && typeof c === "object" ? c : {};
    } catch {
      return {};
    }
  };

  return [
    {
      name: "hub_list_agents",
      description:
        "只读查询本机可用的外部 Agent Hub（OPC OS / Agent Home / Herdr / Orca）及当前在线/运行中的外部 Agent 列表。仅返回脱敏后的白名单摘要字段。",
      tabMode: "none",
      readOnly: true,
      sidepanelOnly: true,
      parameters: obj({
        hubId: { type: "string", description: "可选：仅过滤指定 Hub（如 opc-os / agent-home / herdr / orca）" },
        query: { type: "string", description: "可选：按名称或关键字过滤目标" },
      }),
      async execute(args = {}) {
        const hubId = cleanText(args?.hubId, 60) || undefined;
        const query = cleanText(args?.query, 120) || undefined;
        const [statusRes, discoverRes] = await Promise.all([
          Promise.resolve(sendHubMessage({ type: "pl.hub.status" })).catch((err) => ({
            ok: false,
            error: { message: err?.message || String(err) },
          })),
          Promise.resolve(
            sendHubMessage({
              type: "pl.hub.discover",
              ...(hubId ? { hubId } : {}),
              ...(query ? { query } : {}),
            }),
          ).catch((err) => ({
            ok: false,
            error: { message: err?.message || String(err) },
          })),
        ]);

        const defaultHub = cleanText(statusRes?.defaultHub || "opc-os", 60) || "opc-os";
        const hubs = (Array.isArray(statusRes?.hubs) ? statusRes.hubs : [])
          .map((h) => sanitizeHubInfo(h, defaultHub))
          .filter(Boolean);
        const rawTargets =
          discoverRes?.ok && Array.isArray(discoverRes.targets)
            ? discoverRes.targets
            : Array.isArray(statusRes?.onlineTargets)
              ? statusRes.onlineTargets
              : [];
        const targets = rawTargets
          .map(sanitizeTarget)
          .filter(Boolean)
          .filter((t) => (!hubId || t.hubId === hubId))
          .slice(0, 50);

        return JSON.stringify({
          ok: Boolean(statusRes?.ok || discoverRes?.ok),
          connected: Boolean(statusRes?.connected),
          defaultHub,
          hubs,
          targets,
          ...(discoverRes?.ok === false && discoverRes?.error?.message
            ? { warning: cleanText(discoverRes.error.message, 200) }
            : {}),
        });
      },
    },
    {
      name: "hub_get_status",
      description: "只读查询一个已知外部 Agent 任务（taskId）的当前状态、阶段、摘要、等待回复提示或产出物。",
      tabMode: "none",
      readOnly: true,
      sidepanelOnly: true,
      parameters: obj(
        {
          taskId: { type: "string", description: "任务 ID（pagelensTaskId 或 hubTaskId）" },
          hubId: { type: "string", description: "可选：所属 Hub ID" },
        },
        ["taskId"],
      ),
      async execute(args = {}) {
        const taskId = cleanText(args?.taskId, 160);
        const hubId = cleanText(args?.hubId, 60) || undefined;
        if (!taskId) {
          return JSON.stringify({ ok: false, error: "缺少 taskId。" });
        }
        let task = null;
        let res = null;
        try {
          res = await sendHubMessage({
            type: "pl.hub.taskStatus",
            taskId,
            ...(hubId ? { hubId } : {}),
          });
          if (res?.ok && res.task) task = res.task;
        } catch {
          res = null;
        }
        if (!task) {
          try {
            const statusRes = await sendHubMessage({ type: "pl.hub.status" });
            const list = Array.isArray(statusRes?.tasks) ? statusRes.tasks : [];
            task = list.find((t) => t?.pagelensTaskId === taskId || t?.hubTaskId === taskId || t?.taskId === taskId) || null;
          } catch {
            task = null;
          }
        }
        if (!task) {
          return JSON.stringify({
            ok: false,
            taskId,
            error: cleanText(res?.error?.message || `找不到外部任务 ${taskId}`, 200),
          });
        }
        return JSON.stringify({
          ok: true,
          ...sanitizeTaskStatus(task),
        });
      },
    },
    {
      name: "hub_find_reference",
      description: "只读检索当前网页或指定 URL 在本机 Orca worktree 或已配置 Herdr 仓库中的关联代理与工作区。",
      tabMode: "none",
      readOnly: true,
      sidepanelOnly: true,
      parameters: obj({
        url: { type: "string", description: "要检索的网页 URL（省略则使用当前标签页 URL）" },
        hubId: { type: "string", description: "可选：限定检索指定 Hub（如 orca / herdr）" },
      }),
      async execute(args = {}) {
        const ctx = safeCtx();
        const rawUrl = args?.url || ctx.page?.url || ctx.url || ctx.pack?.url || ctx.tab?.url || "";
        const cleanUrl = stripUrl(rawUrl);
        if (!cleanUrl) {
          return JSON.stringify({ ok: false, error: "当前没有可用于检索关联的有效 http(s) URL。", matches: [] });
        }
        const hubId = cleanText(args?.hubId, 60) || undefined;
        const res = await sendHubMessage({
          type: "pl.hub.findReference",
          url: cleanUrl,
          ...(hubId ? { hubId } : {}),
        });
        if (!res?.ok) {
          return JSON.stringify({
            ok: false,
            url: cleanUrl,
            error: cleanText(res?.error?.message || "关联检索失败。", 200),
            matches: [],
          });
        }
        const matches = (Array.isArray(res.matches) ? res.matches : [])
          .map(sanitizeReferenceMatch)
          .filter(Boolean)
          .slice(0, 30);
        const repoMatches = (Array.isArray(res.repoMatches) ? res.repoMatches : [])
          .map(sanitizeReferenceMatch)
          .filter(Boolean)
          .slice(0, 10);
        return JSON.stringify({
          ok: true,
          url: cleanUrl,
          matches,
          ...(repoMatches.length ? { repoMatches } : {}),
          ...(res.uniqueLinkedLive != null ? { uniqueLinkedLive: Boolean(res.uniqueLinkedLive) } : {}),
          ...(res.truncated != null ? { truncated: Boolean(res.truncated) } : {}),
        });
      },
    },
    {
      name: "hub_propose_delegate",
      description:
        "向用户提议将一项本地开发/跨仓库/长耗时任务委派给本机外部 Agent。此工具为非阻塞建议：不会自动执行、不会阻塞对话，会立即返回建议单，由侧栏渲染确认卡片，只有用户亲自点击确认后才会真正派发。",
      tabMode: "none",
      readOnly: false,
      sidepanelOnly: true,
      parameters: obj(
        {
          hubId: { type: "string", description: "建议的外部 Hub ID（opc-os / agent-home / herdr / orca），省略则使用默认 Hub" },
          targetId: { type: "string", description: "可选：建议投递的已有外部 Agent / worktree / 终端 ID" },
          title: { type: "string", description: "短标题，用于行内任务卡片标题" },
          task: { type: "string", description: "建议交给外部 Agent 的完整任务说明（不要自行截断）" },
          reason: { type: "string", description: "简短说明为何建议交给外部 Agent 处理" },
          requestedAttachments: {
            type: "array",
            items: { type: "string", enum: ["pageText", "screenshot", "history"] },
            description: "建议附带的可选 E1 附件（默认全不勾选，由用户在卡片中自行勾选）",
          },
          requestedCallbackScopes: {
            type: "array",
            items: { type: "string", enum: ["tabs:read", "page:read", "page:act", "tabs:manage"] },
            description: "建议的回调权限（默认只读 tabs:read, page:read；操作当前页 page:act 必须由用户勾选）",
          },
        },
        ["task"],
      ),
      async execute(args = {}) {
        const ctx = safeCtx();
        // Preserve full task text (NEVER truncate to 400 chars!) while stripping control/bidi spoofing chars.
        const task = String(args?.task ?? "")
          .replace(BIDI_CTRL_RE, "")
          .replace(PLK_TOKEN_RE, "[REDACTED_TOKEN]")
          .trim();
        if (!task) {
          throw new Error("委派建议的 task 不能为空。");
        }
        const hubId = cleanText(args?.hubId || ctx.defaultHub || "opc-os", 60) || "opc-os";
        const targetId = cleanText(args?.targetId, 160) || undefined;
        const title = deriveProposalTitle(task, args?.title);
        const reason = cleanText(args?.reason || "", 300);
        const requestedAttachments = Array.isArray(args?.requestedAttachments)
          ? [...new Set(args.requestedAttachments.filter((a) => ALLOWED_ATTACHMENTS.has(a)))]
          : [];
        const filteredScopes = Array.isArray(args?.requestedCallbackScopes)
          ? [...new Set(args.requestedCallbackScopes.filter((s) => ALLOWED_CALLBACK_SCOPES.has(s)))]
          : [];
        const requestedCallbackScopes = filteredScopes.length ? filteredScopes : [...DEFAULT_PROPOSAL_SCOPES];

        const proposal = {
          ok: true,
          proposalId: String(generateId()),
          status: "proposal",
          hubId,
          ...(targetId ? { targetId } : {}),
          title,
          task,
          reason,
          requestedAttachments,
          requestedCallbackScopes,
        };

        if (typeof onProposal === "function") {
          try {
            onProposal(proposal);
          } catch {
            /* proposal render hook must not break tool return */
          }
        }

        // Immediate non-blocking return — NEVER calls sendHubMessage / pl.hub.dispatch!
        return proposal;
      },
    },
  ];
}
