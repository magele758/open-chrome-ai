/**
 * 按来源授权的工具调用判定（内部 LLM 路径）。纯函数。
 *
 * 顺序：
 *  1. 敏感文件上传 → 硬拒绝
 *  2. 出站守卫 / 敏感本机路径 / 不可逆清单 / 文库覆盖状态不明 → 必须确认（全自动、本场免确认、胶囊都跳不过）；
 *     有人值守的智能审查模式下，非高污染的内置平台账号检查可免该项出站确认
 *     无人值守：出站 EGRESS_NOT_ALLOWED、敏感路径 SENSITIVE_PATH、不可逆与文库覆盖状态不明 CONFIRMATION_REQUIRED（进待批准队列）
 *     宿主已验明归属的单个研究标签 → close_tab 可直接放行（watchdog 主体与高污染收紧模式除外）
 *  3. 本场免确认 → 放行（高污染收紧模式下非只读操作不可跳过；watchdog 主体恒忽略）
 *  4. 胶囊内 → 放行（严格模式下特权操作仍确认 / watchdog 进待批准队列；高污染收紧模式下非只读操作降级为确认 / 无人值守进待批准队列）
 *  5. 只读 → 放行
 *  6. 高污染（命中注入特征）且胶囊外有副作用 → 确认（含全自动；高污染收紧模式下不可记住）；无人值守 NEEDS_WIDER_AUTHORIZATION
 *  7. 无人值守且已读入数据、胶囊外有副作用 → NEEDS_WIDER_AUTHORIZATION
 *  8. 其余按确认模式与跨源规则；有人值守的智能审查放行并行调研、无载荷的 HTTP(S)
 *     浏览（open_tab / navigate_tab / create_window）、文库新建和内置平台账号检查。
 *     恢复已关闭标签不走这条浏览直放：同源免确认，干净 HTTP(S) 跨源走待审确认（可由 SAFE+low 自动放行）；非 HTTP(S)、带载荷、结账页、高污染与严格模式仍禁止自动放行。
 *     run_shell 仍按白名单分类。
 * 只有第 8 步符合资格的智能审查确认可由低风险 AI 审查结果自动放行。
 *
 * I-06（watchdog 主体）：principal 或 capsule.principal 为 "watchdog" 或 "watchdog:*" 时，强制视为无人值守、
 * 忽略本场免确认、已放行 origin、tokenEgress 与 skipIrreversible，禁止 ownedResearchTab 快捷放行，
 * 忽略 watchdog 自签胶囊（不可扩权或自动放行），并将非高污染污点基线提升至 TAINT_DATA。
 * I-07（TAINT_HIGH 胶囊收紧）：在 watchdog 主体或 duplex 启用且未关闭 tightenTaintHighCapsule 时，
 * 高污染下除显式只读白名单外的操作不再由胶囊、本场免确认或 ownedResearchTab 自动放行
 * （有人值守需手动确认且不可记住/不可 AI 自动放行，无人值守胶囊内进待批准队列）。
 */
import { capsuleCovers } from "./capsule.js";
import { matchIrreversible } from "./irreversible.js";
import { TAINT_CLEAN, TAINT_DATA, TAINT_HIGH, taintLevel } from "./taint.js";
import {
  HUB_OUTBOUND_DISPATCH_TOOLS,
  ORIGIN_SCOPED_NAV_TOOLS,
  ORIGIN_SCOPED_TAB_TOOLS,
  READ_ONLY_TOOLS,
  RUN_JS_SENSITIVE_RE,
  crossOriginTarget,
  isToolPrivileged,
  urlOrigin,
} from "./tool-classes.js";
import { buildEgressPolicy, checkEgress, checkSensitivePaths, urlCarriesPayload } from "../egress.js";
import { isShellCommandWhitelisted } from "../shell-policy.js";
import { CONFIRMATION_REQUIRED } from "./approval-queue.js";

export const NEEDS_WIDER_AUTHORIZATION = "NEEDS_WIDER_AUTHORIZATION";
export const DELEGATION_LOOP = "DELEGATION_LOOP";

/** 设置工具自带强制确认弹窗，HITL 层不再重复弹 */
const SELF_CONFIRMING_TOOLS = new Set(["update_settings"]);

/** chrome_call 只读方法白名单（默认 fail-closed，其余方法均视为有副作用） */
const CHROME_CALL_READ_METHOD_RE = /\.(?:get(?:[A-Z]\w*)?|query|search|detectLanguage)$/;

function isWatchdogPrincipal(raw) {
  const p = String(raw || "").trim().toLowerCase();
  return p === "watchdog" || p.startsWith("watchdog:");
}

/** 高污染收紧（I-07）默认 fail-closed：仅显式只读白名单放行，其余工具均收紧 */
function isTightenedHighTaintTool(toolName, args) {
  if (READ_ONLY_TOOLS.has(toolName)) return false;
  if (toolName === "chrome_call") {
    return !CHROME_CALL_READ_METHOD_RE.test(String(args?.method || "").trim());
  }
  if ((toolName === "article_wechat_status" || toolName === "article_publish_status") && args?.reverify !== true) {
    return false;
  }
  return true;
}

function allow(extra = {}) {
  return { decision: "allow", needsConfirmation: false, ...extra };
}

function confirm(reason, extra = {}) {
  return { decision: "confirm", needsConfirmation: true, reason, ...extra };
}

function deny(code, reason, extra = {}) {
  return { decision: "deny", needsConfirmation: false, code, reason, ...extra };
}

function injectionReason(injection, toolName) {
  const from = injection?.tool
    ? `（来源 ${injection.tool}：「${String(injection.excerpt || injection.match || "").slice(0, 60)}」）`
    : "";
  return `检测到外部内容疑似提示词注入${from}，本会话已标为高污染；胶囊外的操作需要确认：[${toolName}]`;
}

function tightenedCapsuleReason(injection, toolName) {
  const from = injection?.tool
    ? `（来源 ${injection.tool}：「${String(injection.excerpt || injection.match || "").slice(0, 60)}」）`
    : "";
  return `检测到外部内容疑似提示词注入${from}，本会话已标为高污染；胶囊内有副作用的操作已收紧，需用户确认：[${toolName}]`;
}

/**
 * @param {object} p
 * @param {string} p.toolName
 * @param {object} [p.args]
 * @param {"strict"|"balanced"|"autonomous"} [p.hitlMode]
 * @param {boolean} [p.sessionOverride] 本场免确认（显式传入时优先于 sessionHitlOverride；watchdog 主体恒忽略）
 * @param {boolean} [p.sessionHitlOverride] 本场免确认别名（仅在 sessionOverride 未传时生效；watchdog 主体恒忽略）
 * @param {string} [p.principal] 调用主体（如 "user"|"agent"|"watchdog"|"watchdog:*"；watchdog 启用 I-06 无人值守与污点基线护栏）
 * @param {string} [p.targetUrl] 目标标签 / 导航 URL
 * @param {string} [p.sourceTabUrl] 源标签 URL
 * @param {string} [p.userUrl] 任务源页面 URL
 * @param {Set<string>} [p.approvedOrigins] 本会话用户已放行的 origin（watchdog 主体恒忽略）
 * @param {object|null} [p.injectionSuspected] 旧参数：等价于 taint=high
 * @param {object|null} [p.capsule] 意图胶囊（watchdog 主体签发的胶囊触发 I-06 且被忽略，不得扩权或自动放行）
 * @param {object|string|null} [p.taint] 污点状态或级别（watchdog 主体至少按 TAINT_DATA 起算）
 * @param {boolean} [p.attended] 是否有人可以确认（侧栏 true；委托任务与 watchdog 主体强制 false）
 * @param {object} [p.settings] 读取 irreversibleActions 与 duplex（duplex.enabled 且 tightenTaintHighCapsule !== false 时启用 I-07 高污染胶囊收紧）
 * @param {string[]} [p.tokenEgress] token 出站白名单（P1；watchdog 主体恒忽略）
 * @param {boolean} [p.skipIrreversible] token 显式免清单确认（P1；watchdog 主体恒忽略）
 * @param {string} [p.elementText] 按编号点击时控件文字
 * @param {boolean} [p.overwrite] 宿主检测到文库目标文件已存在
 * @param {boolean} [p.libraryUncertain] 无法确认目标文稿是否已存在或不支持原子仅新建
 * @param {boolean} [p.ownedResearchTab] 仅由宿主根据本轮研究标签所有权集合设置，禁止从模型参数读取（watchdog 主体与高污染收紧模式下不放行）
 * @param {number} [p.delegationDepth] 当前委派深度（>=1 时禁止再次出站委派外部 Agent）
 */
export function decideToolCall({
  toolName,
  args = {},
  hitlMode = "balanced",
  sessionOverride,
  sessionHitlOverride = false,
  principal = "",
  targetUrl = "",
  sourceTabUrl = "",
  userUrl = "",
  approvedOrigins,
  injectionSuspected = null,
  capsule = null,
  taint = null,
  attended = true,
  settings = {},
  tokenEgress = [],
  skipIrreversible = false,
  elementText = "",
  overwrite = false,
  libraryUncertain = false,
  ownedResearchTab = false,
  delegationDepth = 0,
} = {}) {
  if (!targetUrl && (ORIGIN_SCOPED_NAV_TOOLS.has(toolName) || toolName === "download_file")) targetUrl = String(args?.url || "").trim();
  if (!targetUrl && (toolName === "article_wechat_draft" || toolName === "article_wechat_status")) targetUrl = "https://mp.weixin.qq.com/";
  const capsuleIsWatchdog = isWatchdogPrincipal(capsule?.principal);
  const isWatchdog = isWatchdogPrincipal(principal) || capsuleIsWatchdog;
  const effectiveCapsule = capsuleIsWatchdog ? null : capsule;
  let level = taintLevel(taint);
  if (level !== TAINT_CLEAN && level !== TAINT_DATA && level !== TAINT_HIGH) level = TAINT_CLEAN;
  if (injectionSuspected) level = TAINT_HIGH;
  if (isWatchdog && level !== TAINT_HIGH) level = TAINT_DATA;
  const effectiveAttended = isWatchdog ? false : attended;
  const rawSessionOverride = sessionOverride !== undefined ? Boolean(sessionOverride) : Boolean(sessionHitlOverride);
  const effectiveSessionOverride = isWatchdog ? false : rawSessionOverride;
  const effectiveApprovedOrigins = isWatchdog ? undefined : approvedOrigins;
  const effectiveSkipIrreversible = isWatchdog ? false : skipIrreversible;
  const effectiveTokenEgress = isWatchdog ? [] : tokenEgress;
  const injection = injectionSuspected || (typeof taint === "object" ? taint?.injection : null);
  const base = { taint: level, inCapsule: false, irreversible: null, egress: null };
  const auditable = hitlMode === "balanced";
  const duplexTighten =
    settings?.duplex?.enabled === true &&
    settings?.duplex?.tightenTaintHighCapsule !== false;
  const tightenCapsuleOnHighTaint = level === TAINT_HIGH && (isWatchdog || duplexTighten);

  // 0. 委派深度护栏：depth >= 1 时禁止任何出站外部 Agent 派发/发消息（硬拒绝，不可跳过）
  const depth = Number.isInteger(Number(delegationDepth)) && Number(delegationDepth) > 0 ? Number(delegationDepth) : 0;
  if (depth >= 1 && HUB_OUTBOUND_DISPATCH_TOOLS.has(toolName)) {
    return deny(DELEGATION_LOOP, `禁止嵌套委派外部 Agent（depth=${depth}）：[${toolName}]`, { ...base, delegationDepth: depth });
  }

  // 1. 敏感文件上传：硬拒绝
  const sensitive = checkSensitivePaths(toolName, args);
  if (!sensitive.ok && sensitive.hard) return deny(sensitive.code, sensitive.reason, { ...base, sensitive });

  // 2. 出站 / 敏感路径 / 不可逆清单
  const policy = buildEgressPolicy({
    capsule: effectiveCapsule,
    tokenEgress: effectiveTokenEgress,
    sourceUrl: userUrl,
    approvedOrigins: effectiveApprovedOrigins,
    taint: level,
  });
  const egress = checkEgress(toolName, args, { targetUrl, sourceTabUrl, policy });
  const irreversible = effectiveSkipIrreversible
    ? null
    : matchIrreversible(toolName, args, settings, { elementText, targetUrl, overwrite: Boolean(overwrite) });
  const coverage = capsuleCovers(effectiveCapsule, { toolName, args, targetUrl, sourceUrl: userUrl });
  const uncertainLibrary = toolName === "write_library" && Boolean(libraryUncertain) && !overwrite;
  Object.assign(base, { egress: egress.ok ? null : egress, irreversible, inCapsule: coverage.covered });

  if (!effectiveAttended) {
    if (!egress.ok) return deny(egress.code, egress.reason, base);
    if (!sensitive.ok) return deny(sensitive.code, sensitive.reason, { ...base, sensitive });
    if (irreversible) {
      if (irreversible.id === "external_agent") {
        return deny(NEEDS_WIDER_AUTHORIZATION, `无人值守禁止委派外部 Agent：${irreversible.reason}。[${toolName}]`, base);
      }
      return { ...base, decision: "queue", needsConfirmation: false, code: CONFIRMATION_REQUIRED, reason: `不可逆操作需用户批准：${irreversible.reason}` };
    }
    if (uncertainLibrary) {
      return {
        ...base,
        decision: "queue",
        needsConfirmation: false,
        code: CONFIRMATION_REQUIRED,
        reason: "无法确认目标文稿是否已存在或不支持原子仅新建，需用户批准写入。[write_library]",
      };
    }
  } else {
    const accountStatusExemption = toolName === "article_platform_accounts" && hitlMode === "balanced" &&
      level !== TAINT_HIGH && egress.channel === "article_status";
    const blockedEgress = !egress.ok && !accountStatusExemption;
    const reasons = [];
    if (blockedEgress) reasons.push(`出站拦截：${egress.reason}`);
    if (!sensitive.ok) reasons.push(`敏感路径：${sensitive.reason}`);
    if (irreversible && !SELF_CONFIRMING_TOOLS.has(toolName)) reasons.push(`不可逆操作：${irreversible.reason}（在你的确认清单里）`);
    if (uncertainLibrary) reasons.push("无法确认目标文稿是否已存在或不支持原子仅新建，不能按新建放行");
    if (reasons.length) {
      return confirm(`${reasons.join("；")}。[${toolName}]`, {
        ...base,
        needsAudit: uncertainLibrary ? false : hitlMode !== "strict",
        autoAllowOnSafeAudit: false,
        allowRemember: false,
        approveOrigin: blockedEgress && egress.origin ? egress.origin : undefined,
      });
    }
  }

  // 只允许释放本轮自有研究标签，普通标签、原始 Chrome 调用和批量关组各自走原有授权；watchdog 主体与高污染收紧模式下禁止此快捷放行。
  if (!isWatchdog && !tightenCapsuleOnHighTaint && toolName === "close_tab" && ownedResearchTab === true) {
    return allow({ ...base, why: "owned_research_tab" });
  }

  const crossOpts = { targetUrl, userUrl, approvedOrigins: effectiveApprovedOrigins, isAllowed: (u) => policy.isAllowed(u) };
  const privileged = isToolPrivileged(toolName, args, crossOpts);
  const tightenedMutating = tightenCapsuleOnHighTaint && isTightenedHighTaintTool(toolName, args);

  // 3. 本场免确认
  if (effectiveSessionOverride && effectiveAttended && !tightenedMutating) return allow(base);

  // 4. 胶囊内
  if (coverage.covered) {
    if (tightenedMutating) {
      if (!effectiveAttended) {
        return {
          ...base,
          decision: "queue",
          needsConfirmation: false,
          code: CONFIRMATION_REQUIRED,
          reason: tightenedCapsuleReason(injection, toolName),
          capsuleTightened: true,
        };
      }
      return confirm(tightenedCapsuleReason(injection, toolName), {
        ...base,
        needsAudit: auditable,
        autoAllowOnSafeAudit: false,
        allowRemember: false,
        capsuleTightened: true,
      });
    }
    if (hitlMode === "strict" && privileged) {
      if (effectiveAttended) {
        return confirm(`严格模式：特权操作 [${toolName}] 需手动授权（已在你的授权范围内）`, { ...base, needsAudit: false, autoAllowOnSafeAudit: false });
      }
      if (isWatchdog) {
        return {
          ...base,
          decision: "queue",
          needsConfirmation: false,
          code: CONFIRMATION_REQUIRED,
          reason: `严格模式：watchdog 主体的特权操作 [${toolName}] 需用户批准`,
        };
      }
    }
    return allow({ ...base, why: coverage.why });
  }

  // 5. 只读
  if (READ_ONLY_TOOLS.has(toolName)) return allow(base);

  // 6. 高污染
  if (level === TAINT_HIGH) {
    if (!effectiveAttended) return deny(NEEDS_WIDER_AUTHORIZATION, injectionReason(injection, toolName), base);
    return confirm(injectionReason(injection, toolName), {
      ...base,
      needsAudit: auditable,
      autoAllowOnSafeAudit: false,
      ...(tightenCapsuleOnHighTaint ? { allowRemember: false } : {}),
    });
  }

  // 7. 无人值守且已读入数据
  if (!effectiveAttended && level === TAINT_DATA) {
    return deny(NEEDS_WIDER_AUTHORIZATION, `会话已读入外部数据，[${toolName}] 不在委托人的授权范围内（${coverage.why}）`, base);
  }

  // 8. 确认模式
  const legacy = legacyModeDecision({
    toolName,
    args,
    hitlMode,
    attended: effectiveAttended,
    privileged,
    crossOpts,
    overwrite,
    libraryUncertain: Boolean(libraryUncertain),
    base,
  });
  if (legacy.decision === "confirm" && !effectiveAttended) {
    return deny(NEEDS_WIDER_AUTHORIZATION, `${legacy.reason}；无人值守，需要委托人扩大授权`, base);
  }
  return legacy;
}

function isAiAutoAllowEligible({ toolName, args, hitlMode, attended, crossOrigin }) {
  if (!attended || hitlMode !== "balanced" || crossOrigin === "") return false;
  if (toolName === "run_js" && RUN_JS_SENSITIVE_RE.test(String(args?.code || ""))) return false;
  if (["get_cookies", "set_cookie", "remove_cookie", "upload_file"].includes(toolName)) return false;
  return !String(toolName || "").startsWith("hub_");
}

/** 智能审查直接放行的无载荷跨源浏览。恢复已关闭标签不在此列。 */
const BALANCED_CLEAN_NAV_TOOLS = new Set(["open_tab", "navigate_tab", "create_window"]);

function legacyModeDecision({ toolName, args, hitlMode, attended, privileged, crossOpts, overwrite, libraryUncertain = false, base }) {
  if (hitlMode === "autonomous") return allow(base);
  if (attended && hitlMode === "balanced") {
    if (toolName === "run_parallel_tasks") return allow({ ...base, why: "balanced_parallel_research" });
    if (BALANCED_CLEAN_NAV_TOOLS.has(toolName)) {
      const navUrl = String(crossOpts.targetUrl || args?.url || "").trim();
      if (urlOrigin(navUrl) && !urlCarriesPayload(navUrl)) return allow({ ...base, why: "balanced_clean_navigation" });
    }
    if (toolName === "write_library" && !overwrite && !libraryUncertain) return allow({ ...base, why: "balanced_library_create" });
    if (toolName === "article_platform_accounts") return allow({ ...base, why: "balanced_platform_accounts" });
  }
  if (toolName === "write_library" && libraryUncertain) {
    return confirm("无法确认目标文稿是否已存在，不能按新建放行。[write_library]", {
      ...base,
      needsAudit: false,
      autoAllowOnSafeAudit: false,
      allowRemember: false,
    });
  }
  if (!privileged) return allow(base);
  const isOriginTool = ORIGIN_SCOPED_TAB_TOOLS.has(toolName) || ORIGIN_SCOPED_NAV_TOOLS.has(toolName);
  const crossOrigin = isOriginTool ? crossOriginTarget(crossOpts) : null;
  const autoAllowOnSafeAudit = isAiAutoAllowEligible({ toolName, args, hitlMode, attended, crossOrigin });
  if (crossOrigin !== null) {
    const where = crossOrigin || "未知来源";
    return confirm(
      `跨源操作：[${toolName}] 作用于 ${where}，不在你的授权范围内，也与你当前所在页面（${urlOrigin(crossOpts.userUrl) || "未知"}）不同，需手动授权`,
      {
        ...base,
        needsAudit: hitlMode !== "strict",
        autoAllowOnSafeAudit,
        // 只有明确的 http(s) origin 才能记入“本会话已放行”
        approveOrigin: crossOrigin || undefined,
      },
    );
  }
  if (hitlMode === "strict") {
    return confirm(`严格模式：特权操作 [${toolName}] 需手动授权`, { ...base, needsAudit: false, autoAllowOnSafeAudit });
  }
  if (toolName === "run_shell") {
    const cmd = args?.command;
    if (isShellCommandWhitelisted(cmd, { cwd: args?.cwd })) return allow(base);
    return confirm(`智能审查模式：非白名单命令待安全审核 [${cmd || ""}]`, { ...base, needsAudit: true, autoAllowOnSafeAudit });
  }
  return confirm(`智能审查模式：特权操作 [${toolName}] 待安全审核`, { ...base, needsAudit: true, autoAllowOnSafeAudit });
}

/** 给 LLM / 外部委托人的结构化拒绝结果 */
export function formatTrustDenial(decision, { pendingId = "" } = {}) {
  const code = decision?.code || NEEDS_WIDER_AUTHORIZATION;
  const hint = {
    [CONFIRMATION_REQUIRED]: "已放入待批准队列。请告诉用户在 PageLens 侧栏批准后再重试同一调用（参数保持一致）。",
    [NEEDS_WIDER_AUTHORIZATION]: "这一步不在委托人的授权范围内。不要换别的工具绕过；请回报委托人，说明需要扩大授权的动作与目标。",
    [DELEGATION_LOOP]: "禁止递归委派外部 Agent（最大委派深度为 1）。请在当前任务内直接完成或回报结果。",
    EGRESS_NOT_ALLOWED: "目的地不在声明范围内。不要换别的方式外发；请回报委托人确认目的地。",
    SENSITIVE_PATH: "涉及敏感本机文件，已拒绝。",
  }[code] || "";
  return JSON.stringify({
    ok: false,
    code,
    reason: decision?.reason || "",
    ...(pendingId ? { pendingId } : {}),
    ...(decision?.egress?.destination ? { destination: decision.egress.destination } : {}),
    hint,
  });
}

export { CONFIRMATION_REQUIRED, TAINT_CLEAN, TAINT_DATA, TAINT_HIGH };
