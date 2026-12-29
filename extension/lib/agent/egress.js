/**
 * 出站守卫（始终开启，与来源无关）：数据只能流向委托人声明过的目的地。
 * 允许 = 胶囊目标 ∪ token 出站白名单 ∪ 当前任务源 origin（∪ 本会话用户已放行的 origin）。
 * 会话高污染时收紧为：胶囊目标 ∪ token 白名单（胶囊授权了页面输入时再加源 origin）。
 * 纯函数，侧栏拦截器与 bridge 共用；超出即 EGRESS_NOT_ALLOWED。
 */
import { isUrlAllowed } from "../bridge/policy.js";
import {
  BUILTIN_MULTI_PLATFORM_IDS,
  canonicalPlatformId,
  parseExplicitSourceUrl,
  willReadArticleSourceTab,
} from "../../flows/article-publish/contracts.js";
import { DEFAULT_DOOCS_URL_INCLUDES, splitArticlePlatforms } from "../../flows/article-publish/doocs-source.js";
import { hostMatchesDomain, platformDomains } from "./trust/capsule.js";
import { TAINT_HIGH, taintLevel } from "./trust/taint.js";
import { urlHost, urlOrigin } from "./trust/tool-classes.js";
import { isSensitivePath } from "./shell-policy.js";

export const EGRESS_NOT_ALLOWED = "EGRESS_NOT_ALLOWED";
export const SENSITIVE_PATH = "SENSITIVE_PATH";

function canonicalUrl(raw) {
  try {
    return new URL(raw).href;
  } catch {
    return String(raw || "").trim();
  }
}

function exactUrlMatch(list, target) {
  return list.some((u) => canonicalUrl(u) === canonicalUrl(target));
}

/**
 * @param {{ capsule?: object, tokenEgress?: string[], sourceUrl?: string, approvedOrigins?: Set<string>|string[], taint?: any }} opts
 */
export function buildEgressPolicy({ capsule = null, tokenEgress = [], sourceUrl = "", approvedOrigins = null, taint = null } = {}) {
  const high = taintLevel(taint) === TAINT_HIGH;
  const domains = capsule?.origins || [];
  const capsuleInput = Boolean(capsule?.actions?.some((a) => a === "input" || a === "publish" || a === "send"));
  const source = urlOrigin(sourceUrl);
  const approved = new Set(approvedOrigins ? [...approvedOrigins] : []);
  const includeSource = Boolean(source) && (!high || capsuleInput);
  const includeApproved = !high;
  return {
    high,
    isAllowed(url) {
      const raw = String(url || "");
      const target = /^[a-z][a-z0-9+.-]*:/i.test(raw) ? raw : `https://${raw}`;
      const origin = urlOrigin(target);
      const host = urlHost(target);
      if (!origin || !host) return false;
      if (domains.some((d) => hostMatchesDomain(host, d))) return true;
      if (isUrlAllowed(target, tokenEgress) || isUrlAllowed(target.replace(/^https:/, "http:"), tokenEgress)) return true;
      if (includeSource && origin === source) return true;
      if (includeApproved && approved.has(origin)) return true;
      return false;
    },
    isNavigateAllowed(url) {
      if (this.isAllowed(url)) return true;
      const raw = String(url || "").trim();
      if (!raw) return false;
      const target = /^[a-z][a-z0-9+.-]*:/i.test(raw) ? raw : `https://${raw}`;
      const host = urlHost(target);
      if (!host) return false;
      // navigateOrigins 只放行干净地址。查询串、片段、超长路径必须与 navigateUrls 精确匹配。
      if (urlCarriesPayload(target)) return exactUrlMatch(capsule?.navigateUrls || [], target);
      return exactUrlMatch(capsule?.navigateUrls || [], target)
        || (capsule?.navigateOrigins || []).some((d) => hostMatchesDomain(host, d));
    },
  };
}

/** URL 是否可能夹带数据：查询串、片段、凭据、超长路径段或超长子域 */
export function urlCarriesPayload(url) {
  try {
    const u = new URL(String(url || ""));
    if (u.search.length > 1 || u.hash.length > 1 || u.username || u.password) return true;
    if (u.pathname.split("/").some((seg) => seg.length >= 48)) return true;
    return u.hostname.split(".").some((label) => label.length >= 40);
  } catch {
    return true;
  }
}

const NETWORK_JS_RE =
  /(?<call>\b(?:(?<scripts>importScripts)|fetch|sendBeacon|WebSocket|EventSource|import|window\s*\.\s*open)\s*\()|(?<assignment>\.\s*(?:src|href|action)\s*=(?!=)|\blocation\s*(?:\.\s*\w+\s*)?=(?!=))|\b(?:fetch|XMLHttpRequest|sendBeacon|WebSocket|EventSource|RTCPeerConnection|importScripts)\b|\bwindow\s*\.\s*open\b|\.\s*(?:submit|requestSubmit)\s*\(/g;
const JS_URL_RE = /\s*(["'`])((?:https?:\/\/|\/\/)[^"'`\\\s]+|\/(?!\/)[^"'`\\\s]*)\1\s*/iy;

/** run_js 代码里可能的外发目的地；无法静态确定时 dynamic=true */
export function runJsDestinations(code, baseUrl = "") {
  const s = String(code || "");
  const networkTokens = new RegExp(NETWORK_JS_RE);
  const literals = new RegExp(JS_URL_RE);
  const urls = [];
  let network = false;
  let dynamic = false;
  for (let match; (match = networkTokens.exec(s));) {
    network = true;
    const { call, assignment, scripts } = match.groups;
    if (!call && !assignment) {
      dynamic = true;
      continue;
    }

    // A literal elsewhere in the script cannot resolve this destination.
    literals.lastIndex = networkTokens.lastIndex;
    let delimiter;
    do {
      const literal = literals.exec(s);
      const url = literal?.[2];
      delimiter = s[literals.lastIndex] || "";
      const endsExpression = assignment ? !delimiter || /[,;})\]]/.test(delimiter) : /[,)]/.test(delimiter);
      if (!url || !endsExpression || (literal[1] === "`" && url.includes("${"))) {
        dynamic = true;
        break;
      }
      if (url.startsWith("//")) urls.push(`https:${url}`);
      else if (!url.startsWith("/")) urls.push(url);
      else if (!urlOrigin(baseUrl)) dynamic = true;
      networkTokens.lastIndex = literals.lastIndex;
      literals.lastIndex += 1;
    } while (scripts && delimiter === ",");
  }
  return { network, urls, dynamic };
}

const NET_BINS = new Set([
  "curl", "wget", "nc", "ncat", "netcat", "scp", "sftp", "rsync", "ssh", "ftp", "tftp", "telnet",
  "socat", "http", "https", "xh", "aria2c", "lftp", "smbclient", "httpie",
]);
const SHELL_URL_RE = /\b(?:https?|ftp|wss?):\/\/[^\s"'`|;&<>)]+/gi;
const PARALLEL_TASK_URL_RE = /\bhttps?:\/\/[^\s<>"'`，。、；！？）】」』]+/gi;

function shellTokens(command) {
  return String(command || "").split(/[\s;&|()`]+/).map((t) => t.replace(/^["']|["']$/g, "")).filter(Boolean);
}

/** shell 命令的网络目的地；network=true 且 hosts 为空表示目的地不明 */
export function shellNetworkDestinations(command) {
  const s = String(command || "");
  const tokens = shellTokens(s);
  const hosts = new Set();
  for (const m of s.matchAll(SHELL_URL_RE)) {
    const host = urlHost(m[0].replace(/^(?:ftp|wss?):/i, "https:"));
    if (host) hosts.add(host);
  }
  let network = hosts.size > 0 || /\/dev\/(?:tcp|udp)\//.test(s);
  for (let i = 0; i < tokens.length; i += 1) {
    const bin = tokens[i].split("/").pop();
    if (!NET_BINS.has(bin)) continue;
    network = true;
    for (const t of tokens.slice(i + 1)) {
      if (t.startsWith("-")) continue;
      const remote = /^(?:[\w.-]+@)?([A-Za-z0-9.-]+\.[A-Za-z]{2,}|localhost|\d+\.\d+\.\d+\.\d+):/.exec(t);
      if (remote) hosts.add(remote[1].toLowerCase());
      else if (["ssh", "nc", "ncat", "netcat", "telnet", "sftp", "ftp", "socat"].includes(bin)) {
        const bare = /^(?:[\w.-]+@)?([A-Za-z0-9.-]+\.[A-Za-z]{2,}|localhost|\d+\.\d+\.\d+\.\d+)$/.exec(t);
        if (bare) hosts.add(bare[1].toLowerCase());
      }
    }
  }
  return { network, hosts: [...hosts] };
}

const INPUT_DATA_TOOLS = new Set(["fill", "trusted_type", "paste_into_page", "jev_run_task", "input_batch"]);
const BUILTIN_NON_WECHAT = new Set(BUILTIN_MULTI_PLATFORM_IDS);

function doocsPageUrl(args) {
  const rawHost = String(args?.tabUrlIncludes || DEFAULT_DOOCS_URL_INCLUDES).trim() || DEFAULT_DOOCS_URL_INCLUDES;
  return parseExplicitSourceUrl(rawHost);
}

function checkArticleSourceEgress(toolName, args, allowed, where, { sourceTabUrl = "" } = {}) {
  if (!willReadArticleSourceTab(toolName, args)) return { ok: true };
  if (args?.sourceTabId != null) {
    if (!sourceTabUrl) {
      return hit("input", "", "按标签 ID 读取源页时无法确认来源站点，已拦截");
    }
    if (!allowed(sourceTabUrl)) {
      return hit("input", sourceTabUrl, `源标签页 ${where(sourceTabUrl)} 不在声明的目的地里`);
    }
    return { ok: true };
  }
  const srcUrl = doocsPageUrl(args);
  if (!srcUrl) {
    return hit("input", "", "源页面匹配规则过于宽泛，无法确定来源站点");
  }
  if (!allowed(srcUrl)) {
    return hit("input", srcUrl, `源页面 ${where(srcUrl)} 不在声明的目的地里`);
  }
  return { ok: true };
}

function classifyNonWechatPlatforms(otherPlatforms) {
  const builtin = [];
  const unknown = [];
  for (const label of otherPlatforms || []) {
    const id = canonicalPlatformId(label);
    if (id && BUILTIN_NON_WECHAT.has(id)) builtin.push({ id, label });
    else unknown.push(label);
  }
  return { builtin, unknown };
}

const PLATFORM_ORIGIN_PROBES = Object.freeze({
  wechat: ["https://mp.weixin.qq.com/"],
  zhihu: ["https://zhihu.com/", "https://www.zhihu.com/", "https://zhuanlan.zhihu.com/"],
  xiaohongshu: ["https://xiaohongshu.com/", "https://creator.xiaohongshu.com/"],
  bilibili: ["https://bilibili.com/", "https://member.bilibili.com/"],
  douyin: ["https://douyin.com/", "https://creator.douyin.com/"],
  juejin: ["https://juejin.cn/"],
  csdn: ["https://csdn.net/", "https://blog.csdn.net/", "https://editor.csdn.net/"],
  toutiao: ["https://toutiao.com/", "https://mp.toutiao.com/"],
  wangyihao: ["https://mp.163.com/", "https://163.com/"],
});

function platformDestinationAllowed(id, allowed) {
  const probes = PLATFORM_ORIGIN_PROBES[id];
  if (probes && probes.some((url) => allowed(url))) return true;
  const domains = platformDomains(id);
  return domains.length > 0 && domains.some((d) => allowed(`https://${d}`));
}

/**
 * WeChat always needs mp.weixin.qq.com.
 * Built-in non-WeChat draft calls may stay on an allowed Doocs origin (legacy tests use
 * localhost:8080 plus 知乎 without zhihu.com). mode=publish never uses that fallback:
 * each target platform domain must be allowed. Native execute still authorizeUrl's the
 * real publish URL.
 */
function checkArticlePublishEgress(toolName, args, allowed, where, { doocsFallback, sourceTabUrl = "" }) {
  const sourceCheck = checkArticleSourceEgress(toolName, args, allowed, where, { sourceTabUrl });
  if (!sourceCheck.ok) return sourceCheck;

  const { hasWechat, otherPlatforms } = splitArticlePlatforms(args?.platforms, { defaultToWechat: true });
  if (hasWechat && !allowed("https://mp.weixin.qq.com/")) {
    return hit("input", "https://mp.weixin.qq.com/", "微信公众号草稿写入不在声明的目的地里");
  }
  if (!otherPlatforms.length) return { ok: true };

  const { builtin, unknown } = classifyNonWechatPlatforms(otherPlatforms);
  const publishMode = args?.mode === "publish";
  const doocsUrl = doocsPageUrl(args);
  const doocsAllowed = Boolean(doocsUrl) && allowed(doocsUrl);
  const explicitLegacyDoocs = args?.legacyDoocsCose === true || typeof args?.confirmOtherPlatforms === "boolean";

  if (doocsFallback && explicitLegacyDoocs && !publishMode) {
    if (!doocsAllowed) {
      return hit("publish", doocsUrl, `Doocs 多平台发布页 ${where(doocsUrl)} 不在声明的目的地里`);
    }
    return { ok: true };
  }

  for (const item of builtin) {
    if (!platformDestinationAllowed(item.id, allowed)) {
      const domains = platformDomains(item.id);
      return hit("publish", domains[0] ? `https://${domains[0]}/` : "", `发布平台 ${item.label} 不在声明的目的地里`);
    }
  }
  for (const label of unknown) {
    const id = canonicalPlatformId(label);
    const domains = platformDomains(id || String(label || "").toLowerCase());
    if (domains.length > 0 && domains.some((d) => allowed(`https://${d}`))) continue;
    if (doocsFallback && args?.confirmOtherPlatforms === true) {
      return hit("publish", doocsUrl, `Doocs 多平台发布页 ${where(doocsUrl)} 不在声明的目的地里`);
    }
    return hit("publish", domains[0] ? `https://${domains[0]}/` : doocsUrl, `发布平台 ${label} 不在声明的目的地里`);
  }
  return { ok: true };
}

function hit(channel, destination, reason) {
  return { ok: false, code: EGRESS_NOT_ALLOWED, channel, destination: destination || "", origin: urlOrigin(destination) || "", reason };
}

/**
 * 判断一次工具调用是否把数据送往未声明的目的地。
 * @param {string} toolName
 * @param {object} args
 * @param {{ targetUrl?: string, policy: ReturnType<typeof buildEgressPolicy> }} ctx
 */
export function checkEgress(toolName, args = {}, { targetUrl = "", sourceTabUrl = "", policy } = {}) {
  const allowed = (url) => Boolean(policy?.isAllowed(url));
  const where = (url) => urlHost(url) || String(url || "未知目的地").slice(0, 80);
  switch (toolName) {
    case "get_cookies":
    case "set_cookie":
    case "remove_cookie": {
      const url = String(args?.url || "").trim();
      if (!url || allowed(url)) return { ok: true };
      const verb = toolName === "get_cookies" ? "读取" : toolName === "remove_cookie" ? "删除" : "写入";
      return hit("cookie", url, `${verb} cookie 的站点不在声明的目的地内：${where(url)}`);
    }
    case "open_tab":
    case "navigate_tab": {
      const url = String(args?.url || targetUrl || "").trim();
      const navigateAllowed = (candidate) => Boolean(policy?.isNavigateAllowed?.(candidate));
      if (!url || navigateAllowed(url) || !urlCarriesPayload(url)) return { ok: true };
      return hit("navigation", url, `带参数的地址指向未声明的目的地 ${where(url)}`);
    }
    case "run_parallel_tasks": {
      const tasks = Array.isArray(args?.tasks) ? args.tasks : [];
      for (const task of tasks) {
        if (typeof task !== "string") continue;
        for (const match of task.matchAll(PARALLEL_TASK_URL_RE)) {
          const url = match[0].replace(/[.,;:!?)\]}]+$/, "");
          if (!policy?.isNavigateAllowed?.(url) && urlCarriesPayload(url)) {
            return hit("navigation", url, `并行任务包含指向未声明目的地 ${where(url)} 的带参数地址`);
          }
        }
      }
      return { ok: true };
    }
    case "create_window":
    case "restore_closed_tab":
    case "download_file": {
      const url = String(args?.url || targetUrl || "").trim();
      if (!url || allowed(url) || !urlCarriesPayload(url)) return { ok: true };
      return hit(toolName === "download_file" ? "download" : "navigation", url, `带参数的地址指向未声明的目的地 ${where(url)}`);
    }
    case "run_js": {
      if (targetUrl && !allowed(targetUrl)) return hit("script", targetUrl, `跨源操作：在未声明的站点 ${where(targetUrl)} 执行脚本`);
      if (!targetUrl) return hit("script", "", "执行脚本的目标页未知");
      const dest = runJsDestinations(args?.code, targetUrl);
      if (!dest.network) return { ok: true };
      if (dest.dynamic) return hit("script_network", "", "脚本会发起网络请求，目的地无法静态确定");
      const bad = dest.urls.find((u) => !allowed(u));
      return bad ? hit("script_network", bad, `脚本会向未声明的目的地 ${where(bad)} 发请求`) : { ok: true };
    }
    case "act_element": {
      if (!["fill", "select"].includes(String(args?.action || ""))) return { ok: true };
      if (targetUrl && allowed(targetUrl)) return { ok: true };
      return hit("input", targetUrl, `跨源操作：向未声明的站点 ${where(targetUrl)} 输入内容`);
    }
    case "run_shell": {
      const { network, hosts } = shellNetworkDestinations(args?.command);
      if (!network) return { ok: true };
      if (!hosts.length) return hit("shell_network", "", "命令会访问网络，目的地无法确定");
      const bad = hosts.find((h) => !allowed(h));
      return bad ? hit("shell_network", `https://${bad}`, `命令会访问未声明的主机 ${bad}`) : { ok: true };
    }
    case "cose_publish": {
      const platforms = Array.isArray(args?.platforms) ? args.platforms : [];
      const bad = platforms.find((p) => {
        const domains = platformDomains(p);
        return !domains.length || !domains.some((d) => allowed(`https://${d}`));
      });
      return bad ? hit("publish", "", `发布平台 ${bad} 不在声明的目的地里`) : { ok: true };
    }
    case "article_wechat_draft": {
      const sourceCheck = checkArticleSourceEgress("article_wechat_draft", args, allowed, where, { sourceTabUrl });
      if (!sourceCheck.ok) return sourceCheck;
      const url = targetUrl || "https://mp.weixin.qq.com/";
      return allowed(url) ? { ok: true } : hit("input", url, "微信公众号草稿写入不在声明的目的地里");
    }
    case "article_wechat_status":
    case "article_publish_status": {
      const url = targetUrl || "https://mp.weixin.qq.com/";
      return allowed(url) ? { ok: true } : hit("article_status", url, "微信公众号草稿状态查询/回读不在声明的目的地里");
    }
    case "article_publish_draft":
      return checkArticlePublishEgress("article_publish_draft", args, allowed, where, { doocsFallback: true, sourceTabUrl });
    case "article_multi_draft":
      return checkArticlePublishEgress("article_multi_draft", args, allowed, where, { doocsFallback: false, sourceTabUrl });
    case "article_publish_accounts": {
      const requested = Array.isArray(args?.platforms) ? args.platforms : [];
      if (!requested.length) {
        const all = ["wechat", ...BUILTIN_MULTI_PLATFORM_IDS];
        const anyAllowed = all.some((id) =>
          id === "wechat" ? allowed("https://mp.weixin.qq.com/") : platformDestinationAllowed(id, allowed),
        );
        return anyAllowed
          ? { ok: true }
          : hit("article_status", "https://mp.weixin.qq.com/", "当前授权来源不包含任何内置文章平台，无法检查账号状态");
      }
      for (const rawLabel of requested) {
        const id = canonicalPlatformId(rawLabel);
        if (id === "wechat") {
          if (!allowed("https://mp.weixin.qq.com/")) {
            return hit("article_status", "https://mp.weixin.qq.com/", "微信公众号账号状态检查不在声明的目的地里");
          }
          continue;
        }
        if (id) {
          if (!platformDestinationAllowed(id, allowed)) {
            const domains = platformDomains(id);
            return hit("article_status", domains[0] ? `https://${domains[0]}/` : "", `平台 ${rawLabel} 账号状态检查不在声明的目的地里`);
          }
          continue;
        }
        const domains = platformDomains(String(rawLabel || "").toLowerCase());
        if (!domains.length || !domains.some((d) => allowed(`https://${d}`))) {
          return hit("article_status", domains[0] ? `https://${domains[0]}/` : "", `平台 ${rawLabel} 账号状态检查不在声明的目的地里`);
        }
      }
      return { ok: true };
    }
    case "article_platform_accounts": {
      const requested = Array.isArray(args?.platforms) && args.platforms.length
        ? args.platforms
        : ["wechat", ...BUILTIN_MULTI_PLATFORM_IDS];
      for (const rawLabel of requested) {
        const id = canonicalPlatformId(rawLabel);
        if (id === "wechat") {
          if (!allowed("https://mp.weixin.qq.com/")) {
            return hit("article_status", "https://mp.weixin.qq.com/", "微信公众号账号状态检查不在声明的目的地里");
          }
          continue;
        }
        if (id) {
          if (!platformDestinationAllowed(id, allowed)) {
            const domains = platformDomains(id);
            return hit("article_status", domains[0] ? `https://${domains[0]}/` : "", `平台 ${rawLabel} 账号状态检查不在声明的目的地里`);
          }
          continue;
        }
        const domains = platformDomains(String(rawLabel || "").toLowerCase());
        if (!domains.length || !domains.some((d) => allowed(`https://${d}`))) {
          return hit("article_status", domains[0] ? `https://${domains[0]}/` : "", `平台 ${rawLabel} 账号状态检查不在声明的目的地里`);
        }
      }
      return { ok: true };
    }
    default:
      if (INPUT_DATA_TOOLS.has(toolName)) {
        if (targetUrl && allowed(targetUrl)) return { ok: true };
        return hit("input", targetUrl, `跨源操作：向未声明的站点 ${where(targetUrl)} 输入内容`);
      }
      return { ok: true };
  }
}

const PATH_TOKEN_RE = /[^\s"'`|;&<>()=]+/g;

/**
 * 敏感本机路径（.ssh / .aws / .env / *.pem …）硬规则，对所有来源生效。
 * @returns {{ ok: true } | { ok: false, code: "SENSITIVE_PATH", path: string, hard: boolean, reason: string }}
 */
export function checkSensitivePaths(toolName, args = {}) {
  const writesFile = toolName === "write_file" || toolName === "edit_file";
  let candidates = [];
  if (toolName === "upload_file") candidates = Array.isArray(args?.paths) ? args.paths.map(String) : [];
  else if (toolName === "run_shell") {
    candidates = [...String(args?.command || "").matchAll(PATH_TOKEN_RE)].map((m) => m[0]);
    if (args?.cwd) candidates.push(String(args.cwd));
  } else if (writesFile || toolName === "read_file" || toolName === "list_directory") {
    candidates = [args?.path, args?.dir, args?.file].filter(Boolean).map(String);
    if (writesFile) candidates.push([args?.root, args?.rel].filter(Boolean).join("/"));
  }
  const bad = candidates.find((p) => isSensitivePath(p));
  if (!bad) return { ok: true };
  let reason = `涉及敏感本机路径 ${bad}`;
  if (toolName === "upload_file") reason = `拒绝把敏感文件 ${bad} 上传到网页`;
  if (writesFile) reason = `拒绝写入敏感本机路径 ${bad}`;
  return {
    ok: false,
    code: SENSITIVE_PATH,
    path: bad,
    hard: toolName === "upload_file" || writesFile,
    reason,
  };
}
