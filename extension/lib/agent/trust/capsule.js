/**
 * 意图胶囊：在任何页面内容进入上下文之前，从委托人（用户 prompt / 持 token 的外部 Agent）的指令里
 * 确定性地抽出授权范围。页面、PDF、字幕、工具结果永远不进入这里。
 */
import {
  BUILTIN_MULTI_PLATFORM_IDS,
  DEFAULT_ARTICLE_SOURCE_HOST,
  canonicalPlatformId,
  parseExplicitSourceUrl,
  willReadArticleSourceTab,
} from "../../../flows/article-publish/contracts.js";
import { ACTION_CATEGORIES, toolCategory, urlHost, urlOrigin } from "./tool-classes.js";

export const CAPSULE_VERSION = 1;

/** 已知平台：关键词 → 平台 id（与 COSE 平台 id 一致）与可作用的域名 */
export const KNOWN_PLATFORMS = Object.freeze([
  { id: "wechat", re: /公众号|微信|wechat|weixin/i, domains: ["mp.weixin.qq.com"] },
  { id: "zhihu", re: /知乎|zhihu/i, domains: ["zhihu.com"] },
  { id: "juejin", re: /掘金|juejin/i, domains: ["juejin.cn"] },
  { id: "csdn", re: /csdn/i, domains: ["csdn.net"] },
  { id: "xiaohongshu", re: /小红书|xiaohongshu|rednote/i, domains: ["xiaohongshu.com"] },
  { id: "weibo", re: /微博|weibo/i, domains: ["weibo.com"] },
  { id: "bilibili", re: /[bB]站|哔哩|bilibili/i, domains: ["bilibili.com"] },
  { id: "douyin", re: /抖音|douyin/i, domains: ["douyin.com"] },
  { id: "toutiao", re: /头条号|今日头条|toutiao/i, domains: ["toutiao.com"] },
  { id: "wangyihao", re: /网易号|网易|wangyihao/i, domains: ["mp.163.com", "163.com"] },
  { id: "x", re: /推特|twitter|\bx\.com\b|\btweet/i, domains: ["x.com", "twitter.com"] },
  { id: "github", re: /github/i, domains: ["github.com"] },
  { id: "gmail", re: /gmail|谷歌邮箱/i, domains: ["mail.google.com"] },
  { id: "youtube", re: /youtube|油管/i, domains: ["youtube.com"] },
  { id: "notion", re: /notion/i, domains: ["notion.so"] },
  { id: "medium", re: /\bmedium\b/i, domains: ["medium.com"] },
]);

const PLATFORM_BY_ID = new Map(KNOWN_PLATFORMS.map((p) => [p.id, p]));

/** 已知外部 Agent Hub 标识 */
export const KNOWN_HUBS = Object.freeze([
  { id: "opc-os", re: /\bopc[- ]?os\b|昆仑\s*zoom|\bkunlun[- ]?zoom\b/i },
  { id: "agent-home", re: /\bagent[- ]?home\b/i },
  { id: "herdr", re: /\bherdr\b/i },
  { id: "orca", re: /\borca\b/i },
]);

const HUB_ALIASES = new Map([
  ["opc-os", "opc-os"],
  ["opc os", "opc-os"],
  ["opcos", "opc-os"],
  ["kunlun-zoom", "opc-os"],
  ["agent-home", "agent-home"],
  ["agent home", "agent-home"],
  ["agenthome", "agent-home"],
  ["herdr", "herdr"],
  ["orca", "orca"],
]);

const ACTION_KEYWORDS = {
  navigate: /打开|访问|前往|跳转|进入|浏览|搜索|搜一下|\b(?:open|visit|go\s+to|navigate|browse|search)\b/i,
  input: /填写|填入|填一下|填好|输入|点击|点一下|点开|勾选|选择|登录|登入|评论|回帖|提交|\b(?:fill|type|click|enter|select|log\s*in|sign\s*in|comment|submit|press)\b/i,
  publish: /发布|发表|发到|发至|发在|同步到|投稿|推送到|上架|\b(?:publish|post|tweet|share\s+to)\b/i,
  send: /发送|发给|寄给|转发给|回复|回信|私信|邮件|\b(?:send|e-?mail|mail\s+to|reply|forward|dm)\b/i,
  download: /下载|保存到本地|\bdownload\b/i,
  upload: /上传|附件|\b(?:upload|attach)\b/i,
  shell: /运行|执行|终端|命令行|\b(?:run|execute|exec|shell|terminal|bash)\b/i,
  write: /保存|存到|存成|写入|记下|记到|笔记|收藏|书签|入库|标签组|分组|归组|重命名|改名|折叠|展开|解散|\b(?:save|write|note|bookmark|remember|tab\s*group|ungroup|rename|collapse|expand)\b/i,
  clipboard: /复制|拷贝|剪贴板|\b(?:copy|clipboard)\b/i,
  close: /关闭|关掉|关了|\bclose\b/i,
  delete: /删除|删掉|清除|清空|移除|\b(?:delete|remove|clear|erase)\b/i,
  settings: /设置|配置|设定|偏好|主题|字体|深色|暗色|浅色|回答语言|切换模型|换个模型|\b(?:settings?|config|preference|theme|font)\b/i,
  parallel: /并行|并发|分工|拆分任务|拆任务|多窗口协作|\b(?:parallel|concurrently|swarm|fan[- ]out)\b/i,
  automation: /automa|工作流|\bworkflow\b/i,
  purchase: /购买|下单|付款|支付|结账|\b(?:buy|order|checkout|pay|purchase)\b/i,
  delegate_external:
    /(?:委派给?|交给|派给|指派给?|转给)\s*(?:外部\s*agent|本机\s*agent|herdr|orca|agent[- ]?home|opc[- ]?os)|\b(?:delegate|dispatch|hand\s*off)\s+to\s+(?:external\s+agent|herdr|orca|agent[- ]?home|opc[- ]?os)\b|(?:^|\s)\/(?:herdr|orca|agent-home|opc-os)(?=\s|$)/i,
};

const QUOTED_DELEGATION_RE =
  /(?:(?:委派给?|交给|派给|指派给?|转给|发给)\s*(?:外部\s*agent|本机\s*agent|herdr|orca|agent[- ]?home|opc[- ]?os)(?:\s*(?:执行|处理|完成|去|做))?|\b(?:delegate|dispatch|send)\s+to\s+(?:external\s+agent|herdr|orca|agent[- ]?home|opc[- ]?os))\s*[:：]?\s*[“"「『`]([^”"」』`\n]+)[”"」』`]/gi;
const SLASH_HUB_DELEGATION_RE = /(?:^|\n)[ \t]*\/(herdr|orca|agent-home|opc-os)[ \t]+([^\n]+)/gi;

const URL_RE = /\bhttps?:\/\/[^\s<>"'`，。、；！？）】」』]+/gi;
const EMAIL_RE = /[\w.+-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)+/g;
const TLDS = "com|cn|net|org|io|dev|ai|app|co|me|tv|xyz|info|edu|gov|so|cc|jp|uk|de|fr|hk|tw|us|ly|gg|site|tech|top|vip|wiki|blog|news|page|cloud|link|im|to";
const DOMAIN_RE = new RegExp(`(?<![\\w.@/-])((?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\\.)+(?:${TLDS}))(?::\\d+)?(?![\\w-])`, "gi");
const HANDLE_RE = /(?<![\w@])@([A-Za-z0-9_][\w.-]{1,38})/g;
const PATH_RE = /(?<![\w:/.~])((?:~\/|\/)(?:[\w.@%+=-]+\/?)+|[A-Za-z]:\\[^\s"'”」)）]+)/g;
const FENCE_RE = /```[\w-]*\n?([\s\S]*?)```/g;
const TICK_RE = /`([^`\n]+)`/g;
const DOLLAR_RE = /^[ \t]*\$[ \t]+(.+)$/gm;
const QUOTED_RUN_RE = /(?:运行|执行|跑一下|跑|run|execute|exec)\s*[:：]?\s*[“"「『]([^”"」』\n]+)[”"」』]/gi;

function uniq(list) {
  return [...new Set(list.filter(Boolean))];
}

/** 规范化命令用于逐字比对：去首尾空白、合并空白 */
export function normalizeCommand(cmd) {
  return String(cmd || "").trim().replace(/\s+/g, " ");
}

/** 规范化外部 Agent Hub 标识 */
export function normalizeHubId(raw) {
  const s = String(raw || "").trim().toLowerCase();
  if (!s) return "";
  if (HUB_ALIASES.has(s)) return HUB_ALIASES.get(s);
  return /^[a-z0-9][a-z0-9_-]{0,40}$/.test(s) ? s : "";
}

/** 规范化外部委派指令原文用于逐字比对 */
export function normalizeDelegation(text) {
  return String(text || "").trim().replace(/\s+/g, " ");
}

/** host / URL / origin → 规范域名（小写，去掉 www.） */
export function normalizeDomain(value) {
  const raw = String(value || "").trim();
  if (!raw) return "";
  const host = /^[a-z][a-z0-9+.-]*:\/\//i.test(raw) ? urlHost(raw) : raw.toLowerCase().replace(/\/.*$/, "").replace(/:\d+$/, "");
  if (!host || !/^[a-z0-9.-]+$/.test(host) || !host.includes(".") && host !== "localhost") return "";
  return host.replace(/^www\./, "");
}

export function hostMatchesDomain(host, domain) {
  const h = String(host || "").toLowerCase().replace(/^www\./, "");
  const d = String(domain || "").toLowerCase();
  return Boolean(h && d) && (h === d || h.endsWith(`.${d}`));
}

export function emptyCapsule(principal = "user") {
  return {
    version: CAPSULE_VERSION,
    principal,
    actions: [],
    origins: [],
    urls: [],
    platforms: [],
    recipients: [],
    paths: [],
    commands: [],
    hubs: [],
    delegations: [],
    navigateOrigins: [],
    navigateUrls: [],
    widened: false,
  };
}

function extractDelegations(text) {
  const out = [];
  for (const m of text.matchAll(QUOTED_DELEGATION_RE)) out.push(m[1]);
  for (const m of text.matchAll(SLASH_HUB_DELEGATION_RE)) out.push(m[2]);
  return uniq(out.map(normalizeDelegation).filter((d) => d.length > 0 && d.length <= 2000));
}

function extractCommands(text) {
  const out = [];
  let rest = text;
  rest = rest.replace(FENCE_RE, (_m, body) => {
    for (const line of String(body).split("\n")) {
      const cmd = line.replace(/^\s*\$\s+/, "").trim();
      if (cmd && !cmd.startsWith("#")) out.push(cmd);
    }
    return " ";
  });
  for (const m of rest.matchAll(TICK_RE)) out.push(m[1]);
  for (const m of rest.matchAll(DOLLAR_RE)) out.push(m[1]);
  for (const m of rest.matchAll(QUOTED_RUN_RE)) out.push(m[1]);
  return uniq(out.map(normalizeCommand).filter((c) => c.length <= 500));
}

/**
 * 从委托人指令确定性地抽取胶囊。只能传用户/委托人本人写的文字，不能拼入页面内容。
 * @param {string} text
 * @param {{ principal?: "user"|"agent" }} [opts]
 */
export function extractCapsule(text, { principal = "user" } = {}) {
  const capsule = emptyCapsule(principal);
  const src = String(text || "").slice(0, 20000);
  if (!src.trim()) return capsule;

  const commands = extractCommands(src);
  const urls = uniq([...src.matchAll(URL_RE)].map((m) => m[0].replace(/[.,;:!?]+$/, "")).filter((u) => urlOrigin(u)));
  const emails = uniq([...src.matchAll(EMAIL_RE)].map((m) => m[0].toLowerCase()));
  const noUrls = src.replace(URL_RE, " ").replace(EMAIL_RE, " ");
  const domains = [...noUrls.matchAll(DOMAIN_RE)].map((m) => normalizeDomain(m[1]));
  const handles = [...noUrls.matchAll(HANDLE_RE)].map((m) => `@${m[1]}`);
  const pathSrc = src.replace(URL_RE, " ");
  const paths = uniq([...pathSrc.matchAll(PATH_RE)].map((m) => m[1].replace(/[.,;:!?]+$/, "")).filter((p) => p.length > 1));

  const platforms = KNOWN_PLATFORMS.filter((p) => p.re.test(src));
  const hubs = KNOWN_HUBS.filter((h) => h.re.test(src)).map((h) => h.id);
  const delegations = extractDelegations(src);
  const actions = ACTION_CATEGORIES.filter((a) => ACTION_KEYWORDS[a]?.test(src));
  if (urls.length && !actions.includes("navigate")) actions.push("navigate");
  if (commands.length && !actions.includes("shell")) actions.push("shell");
  if (delegations.length && !actions.includes("delegate_external")) actions.push("delegate_external");

  capsule.actions = actions;
  capsule.urls = urls;
  capsule.origins = uniq([
    ...urls.map(normalizeDomain),
    ...domains,
    ...platforms.flatMap((p) => p.domains),
  ]);
  capsule.platforms = platforms.map((p) => p.id);
  capsule.recipients = uniq([...emails, ...handles]);
  capsule.paths = paths;
  capsule.commands = commands;
  capsule.hubs = uniq(hubs);
  capsule.delegations = delegations;
  return capsule;
}

function stringList(raw, map = (x) => String(x || "").trim()) {
  return Array.isArray(raw) ? uniq(raw.map(map)) : [];
}

/** 校验外部传入的显式胶囊（P5 委托任务）；未知字段与非法值丢弃 */
export function normalizeCapsule(raw, { principal } = {}) {
  const c = emptyCapsule(principal || (raw?.principal === "agent" ? "agent" : "user"));
  if (!raw || typeof raw !== "object") return c;
  c.actions = stringList(raw.actions).filter((a) => ACTION_CATEGORIES.includes(a));
  c.urls = stringList(raw.urls).filter((u) => urlOrigin(u));
  c.origins = uniq([...stringList(raw.origins, normalizeDomain), ...c.urls.map(normalizeDomain)]);
  c.navigateUrls = stringList(raw.navigateUrls).filter((u) => urlOrigin(u));
  c.navigateOrigins = uniq([
    ...stringList(raw.navigateOrigins, normalizeDomain),
    ...c.navigateUrls.map(normalizeDomain),
  ]);
  c.platforms = stringList(raw.platforms).filter((p) => PLATFORM_BY_ID.has(p));
  for (const id of c.platforms) c.origins = uniq([...c.origins, ...PLATFORM_BY_ID.get(id).domains]);
  c.recipients = stringList(raw.recipients).slice(0, 50);
  c.paths = stringList(raw.paths).filter((p) => /^(?:~|\/|[A-Za-z]:\\)/.test(p) && !p.split(/[/\\]/).includes(".."));
  c.commands = stringList(raw.commands, normalizeCommand).filter((x) => x.length <= 500);
  c.hubs = stringList(raw.hubs, normalizeHubId).filter(Boolean).slice(0, 20);
  c.delegations = stringList(raw.delegations, normalizeDelegation).filter((x) => x.length > 0 && x.length <= 2000).slice(0, 50);
  c.widened = raw.widened === true;
  return c;
}

/** 合并两个胶囊（多轮对话里委托人的授权累加） */
export function mergeCapsules(a, b) {
  if (!a) return b ? normalizeCapsule(b, { principal: b.principal }) : emptyCapsule();
  if (!b) return a;
  return {
    version: CAPSULE_VERSION,
    principal: a.principal === "user" || b.principal === "user" ? "user" : "agent",
    actions: ACTION_CATEGORIES.filter((x) => a.actions.includes(x) || b.actions.includes(x)),
    origins: uniq([...a.origins, ...b.origins]),
    urls: uniq([...a.urls, ...b.urls]),
    platforms: uniq([...a.platforms, ...b.platforms]),
    recipients: uniq([...a.recipients, ...b.recipients]),
    paths: uniq([...a.paths, ...b.paths]),
    commands: uniq([...a.commands, ...b.commands]),
    hubs: uniq([...(a.hubs || []), ...(b.hubs || [])]),
    delegations: uniq([...(a.delegations || []), ...(b.delegations || [])]),
    navigateOrigins: uniq([...(a.navigateOrigins || []), ...(b.navigateOrigins || [])]),
    navigateUrls: uniq([...(a.navigateUrls || []), ...(b.navigateUrls || [])]),
    widened: Boolean(a.widened || b.widened),
  };
}

/**
 * 用户在侧栏手动扩大授权。additions 里的 text 按委托人指令抽取（每行可写域名、URL、`$ 命令`）。
 */
export function widenCapsule(capsule, { actions = [], text = "" } = {}) {
  const fromText = extractCapsule(text);
  fromText.actions = [];
  const extra = normalizeCapsule({ ...fromText, actions });
  extra.widened = true;
  return mergeCapsules(capsule || emptyCapsule(), extra);
}

/** 用户在侧栏收窄授权：取消勾选的类别 */
export function setCapsuleActions(capsule, actions) {
  const base = capsule || emptyCapsule();
  return { ...base, actions: ACTION_CATEGORIES.filter((a) => actions.includes(a)), widened: true };
}

/** 收窄显式授权。重叠域名一并撤销，避免父域名授权或平台别名恢复已撤销的站点。 */
export function narrowCapsule(capsule, { revokeActions = [], revokeOrigins = [], clearAll = false } = {}) {
  const empty = emptyCapsule(capsule?.principal);
  if (clearAll) return empty;

  const base = { ...empty, ...capsule };
  const revokedActions = new Set(revokeActions);
  const revokedDomains = stringList(revokeOrigins, normalizeDomain);
  const keepsOrigin = (value) => {
    const domain = normalizeDomain(value);
    return !revokedDomains.some((revoked) => hostMatchesDomain(domain, revoked) || hostMatchesDomain(revoked, domain));
  };

  return {
    ...base,
    actions: base.actions.filter((action) => !revokedActions.has(action)),
    origins: base.origins.filter(keepsOrigin),
    urls: base.urls.filter(keepsOrigin),
    platforms: base.platforms.filter((platform) => platformDomains(platform).every(keepsOrigin)),
    recipients: [...base.recipients],
    paths: [...base.paths],
    commands: revokedActions.has("shell") ? [] : [...base.commands],
    hubs: [...base.hubs],
    delegations: [...base.delegations],
    navigateOrigins: base.navigateOrigins.filter(keepsOrigin),
    navigateUrls: base.navigateUrls.filter(keepsOrigin),
  };
}

export const ACTION_LABELS = {
  navigate: "打开/跳转",
  input: "填写/点击",
  publish: "发布",
  send: "发送",
  download: "下载",
  upload: "上传",
  shell: "本机命令",
  write: "保存笔记/书签",
  clipboard: "剪贴板",
  close: "关闭标签",
  delete: "删除",
  settings: "改设置",
  parallel: "并行分工",
  automation: "自动化工作流",
  purchase: "购买/支付",
  delegate_external: "委派外部 Agent",
};

/** 给用户看的胶囊摘要 */
export function describeCapsule(capsule) {
  const c = capsule || emptyCapsule();
  const parts = [];
  parts.push(c.actions.length ? `动作：${c.actions.map((a) => ACTION_LABELS[a] || a).join("、")}` : "动作：仅阅读");
  if (c.origins.length) parts.push(`站点：${c.origins.join("、")}`);
  if (c.platforms.length) parts.push(`平台：${c.platforms.join("、")}`);
  if (c.recipients.length) parts.push(`收件人：${c.recipients.join("、")}`);
  if (c.paths.length) parts.push(`路径：${c.paths.join("、")}`);
  if (c.commands.length) parts.push(`命令：${c.commands.map((x) => `\`${x}\``).join("、")}`);
  if (c.hubs?.length) parts.push(`外部 Agent：${c.hubs.join("、")}`);
  if (c.delegations?.length) parts.push(`委派指令：${c.delegations.map((x) => `\`${x}\``).join("、")}`);
  return parts;
}

function originInCapsule(capsule, url) {
  const host = urlHost(url);
  return Boolean(host) && capsule.origins.some((d) => hostMatchesDomain(host, d));
}

function sameOrigin(a, b) {
  const x = urlOrigin(a);
  return Boolean(x) && x === urlOrigin(b);
}

function pathUnder(path, roots) {
  const p = String(path || "");
  if (!p || p.split(/[/\\]/).includes("..")) return false;
  return roots.some((r) => {
    const root = String(r).replace(/[/\\]+$/, "");
    return p === root || p.startsWith(`${root}/`) || p.startsWith(`${root}\\`);
  });
}

/** 对平台 id、中文别名或域名判断胶囊是否声明了该发布目标 */
export function platformInCapsule(capsule, platform) {
  const raw = String(platform || "").trim();
  const id = canonicalPlatformId(raw) || raw.toLowerCase();
  if (!id) return false;
  if (capsule.platforms.includes(id)) return true;
  const known = PLATFORM_BY_ID.get(id);
  if (!known) return false;
  return known.domains.some((d) =>
    capsule.origins.some((o) => hostMatchesDomain(d, o) || hostMatchesDomain(o, d)),
  );
}

export function platformDomains(platform) {
  return PLATFORM_BY_ID.get(String(platform || "").toLowerCase())?.domains || [];
}

/**
 * 工具调用是否落在胶囊内。
 * @returns {{ covered: boolean, why: string }}
 */
export function capsuleCovers(capsule, { toolName, args = {}, targetUrl = "", sourceUrl = "" } = {}) {
  if (!capsule) return { covered: false, why: "没有授权胶囊" };
  const category = toolCategory(toolName, args);
  const has = (a) => capsule.actions.includes(a);
  const target = targetUrl || String(args?.url || "");
  if (toolName === "article_platform_accounts" || toolName === "article_publish_accounts") {
    const requested = Array.isArray(args?.platforms) && args.platforms.length
      ? args.platforms
      : ["wechat", ...BUILTIN_MULTI_PLATFORM_IDS];
    const missing = requested.filter((p) => !platformInCapsule(capsule, p));
    return missing.length
      ? { covered: false, why: `平台 ${missing.join("、")} 账号状态检查未授权` }
      : { covered: true, why: "检查授权平台账号状态" };
  }
  if (toolName === "article_multi_draft" || toolName === "article_publish_draft" || toolName === "article_wechat_draft") {
    const isWechatOnly = toolName === "article_wechat_draft";
    const requested = isWechatOnly
      ? ["微信公众号"]
      : (Array.isArray(args?.platforms) && args.platforms.length ? args.platforms : ["微信公众号"]);
    const needsPublish = !isWechatOnly && category === "publish";
    if (needsPublish ? !has("publish") : (!has("input") && !has("publish") && !has("send"))) {
      return { covered: false, why: needsPublish ? "未授权发布" : "未授权文章草稿写入" };
    }
    const missing = requested.filter((p) => !platformInCapsule(capsule, p));
    if (missing.length) {
      return { covered: false, why: `平台 ${missing.join("、")} 未授权` };
    }
    if (willReadArticleSourceTab(toolName, args)) {
      if (args?.sourceTabId != null) {
        return { covered: false, why: "按标签 ID 读取源页不在授权胶囊内" };
      }
      const srcUrl = parseExplicitSourceUrl(args?.tabUrlIncludes || DEFAULT_ARTICLE_SOURCE_HOST);
      if (!srcUrl) {
        return { covered: false, why: "源页面匹配规则不明确，不在授权胶囊内" };
      }
      if (!originInCapsule(capsule, srcUrl) && !sameOrigin(srcUrl, sourceUrl)) {
        return { covered: false, why: `源页面 ${urlHost(srcUrl)} 不在授权胶囊内` };
      }
    }
    return { covered: true, why: needsPublish ? "发布到授权平台" : "写入授权平台草稿" };
  }
  switch (category) {
    case "read":
      return { covered: true, why: "只读" };
    case "navigate": {
      if (toolName === "web_search") return { covered: has("navigate"), why: "搜索" };
      if (toolName === "open_saved_tab_group") return { covered: has("navigate") || has("write"), why: "打开已保存标签组" };
      if (!target) return { covered: false, why: "目标未知" };
      const navigateHost = (capsule.navigateOrigins || []).some((d) => hostMatchesDomain(urlHost(target), d));
      if (capsule.urls.includes(target) || originInCapsule(capsule, target)
        || (capsule.navigateUrls || []).includes(target) || navigateHost) {
        return { covered: true, why: `打开 ${urlHost(target)}` };
      }
      if ((toolName === "switch_tab" || toolName === "reload_tab") && sameOrigin(target, sourceUrl)) return { covered: true, why: "当前任务页" };
      return { covered: false, why: `${urlHost(target) || "目标"} 不在授权站点里` };
    }
    case "input": {
      // input / download / upload / publish / write stay on capsule.origins only.
      // navigateOrigins is navigation, never a grant to type, fetch, or publish.
      if (!has("input") && !has("publish") && !has("send")) return { covered: false, why: "未授权页面输入" };
      if (!target) return { covered: false, why: "目标页未知" };
      if (originInCapsule(capsule, target) || sameOrigin(target, sourceUrl)) return { covered: true, why: `在 ${urlHost(target)} 操作` };
      return { covered: false, why: `${urlHost(target) || "目标页"} 不在授权站点里` };
    }
    case "publish": {
      if (!has("publish")) return { covered: false, why: "未授权发布" };
      const platforms = Array.isArray(args?.platforms) ? args.platforms : [];
      if (!platforms.length) return { covered: false, why: "发布平台未知" };
      const missing = platforms.filter((p) => !platformInCapsule(capsule, p));
      return missing.length ? { covered: false, why: `平台 ${missing.join("、")} 未授权` } : { covered: true, why: "发布到授权平台" };
    }
    case "download": {
      if (!has("download")) return { covered: false, why: "未授权下载" };
      const url = String(args?.url || target);
      if (!url && toolName === "save_page_mhtml") return { covered: true, why: "保存当前页" };
      return originInCapsule(capsule, url) || sameOrigin(url, sourceUrl)
        ? { covered: true, why: "从授权站点下载" }
        : { covered: false, why: `${urlHost(url) || "下载地址"} 不在授权站点里` };
    }
    case "upload": {
      if (!has("upload")) return { covered: false, why: "未授权上传" };
      const paths = Array.isArray(args?.paths) ? args.paths.map(String) : [];
      return paths.length && paths.every((p) => pathUnder(p, capsule.paths))
        ? { covered: true, why: "上传授权路径" }
        : { covered: false, why: "上传文件不在授权路径里" };
    }
    case "shell": {
      const cmd = normalizeCommand(args?.command);
      return cmd && capsule.commands.includes(cmd)
        ? { covered: true, why: "命令出自委托人原文" }
        : { covered: false, why: "命令不是委托人原文" };
    }
    case "write":
      return has("write") ? { covered: true, why: "授权保存" } : { covered: false, why: "未授权写入" };
    case "clipboard":
      return has("clipboard") || has("write") ? { covered: true, why: "授权剪贴板" } : { covered: false, why: "未授权剪贴板" };
    case "close":
      return has("close") ? { covered: true, why: "授权关闭" } : { covered: false, why: "未授权关闭标签" };
    case "delete":
      return has("delete") ? { covered: true, why: "授权删除" } : { covered: false, why: "未授权删除" };
    case "settings":
      return has("settings") ? { covered: true, why: "授权改设置" } : { covered: false, why: "未授权改设置" };
    case "parallel":
      return { covered: has("parallel") || capsule.urls.length > 1, why: "并行处理用户指定的任务或多个来源" };
    case "automation":
      return has("automation") ? { covered: true, why: "授权工作流" } : { covered: false, why: "未授权工作流" };
    case "delegate_external": {
      if (!has("delegate_external")) return { covered: false, why: "未授权委派外部 Agent" };
      const hub = normalizeHubId(args?.hubId || args?.hub || "");
      const hubs = Array.isArray(capsule.hubs) ? capsule.hubs : [];
      const delegations = Array.isArray(capsule.delegations) ? capsule.delegations : [];
      if (!hub || !hubs.includes(hub)) {
        return { covered: false, why: `外部 Agent ${hub || "(未知)"} 不在授权胶囊内` };
      }
      if (toolName === "hub_read_output" || toolName === "hub_cancel") {
        return { covered: true, why: `访问已授权外部 Agent ${hub}` };
      }
      // 逐字比对委托人原文；recipients 绝不授予外部 Agent 执行权
      const payload = normalizeDelegation(args?.task ?? args?.text ?? args?.prompt ?? args?.goal ?? "");
      return payload && delegations.includes(payload)
        ? { covered: true, why: "委派指令出自委托人原文" }
        : { covered: false, why: "委派指令不是委托人原文" };
    }
    default:
      return { covered: false, why: "未分类工具" };
  }
}
