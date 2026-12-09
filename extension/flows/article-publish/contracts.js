/**
 * Frozen shared contracts for the PageLens article-publish workflow (Phase 0 + Phase 1 WeChat MVP).
 * Every shard in extension/flows/article-publish/ and .agents/skills/pagelens-article-publish/
 * MUST import states, error codes, and storage/action constants from here.
 */

export const ARTICLE_FLOW_VERSION = 1;
export const ARTICLE_LEDGER_STORAGE_KEY = "pagelens.articlePublish.ledger.v1";

/** Strict four+ state model: never conflate editor fill, draft persistence, and public publish. */
export const ARTICLE_STATES = Object.freeze({
  ACCEPTED: "accepted",
  EDITOR_READY: "editor_ready",
  DRAFT_VERIFIED: "draft_verified",
  PUBLISHED_VERIFIED: "published_verified",
  NEEDS_REVIEW: "needs_review",
  PUBLISH_UNCONFIRMED: "publish_unconfirmed",
  INTERRUPTED: "interrupted",
  FAILED: "failed",
});

/** States that MUST block automatic blind resubmission for the same article + account. */
export const BLOCKING_REPLAY_STATES = Object.freeze(new Set([
  ARTICLE_STATES.ACCEPTED,
  ARTICLE_STATES.EDITOR_READY,
  ARTICLE_STATES.NEEDS_REVIEW,
  ARTICLE_STATES.PUBLISH_UNCONFIRMED,
  ARTICLE_STATES.INTERRUPTED,
]));

export const ARTICLE_ERROR_CODES = Object.freeze({
  WECHAT_PUBLISH_FORBIDDEN: "WECHAT_PUBLISH_FORBIDDEN",
  INVALID_HTML_INPUT: "INVALID_HTML_INPUT",
  INVALID_INPUT: "INVALID_INPUT",
  WECHAT_LOGIN_REQUIRED: "WECHAT_LOGIN_REQUIRED",
  ACCOUNT_MISMATCH: "ACCOUNT_MISMATCH",
  CAPTCHA_REQUIRED: "CAPTCHA_REQUIRED",
  ORIGIN_HALTED: "ORIGIN_HALTED",
  UNCONFIRMED_IN_FLIGHT: "UNCONFIRMED_IN_FLIGHT",
  AMBIGUOUS_DRAFT_CANDIDATES: "AMBIGUOUS_DRAFT_CANDIDATES",
  DIALOG_ALREADY_SYNCING: "DIALOG_ALREADY_SYNCING",
  COSE_LIB_UNAVAILABLE: "COSE_LIB_UNAVAILABLE",
  VERIFY_MISMATCH: "VERIFY_MISMATCH",
  LEGACY_AUTO_WRITE_DISABLED: "LEGACY_AUTO_WRITE_DISABLED",
});

/** Directed inbox action names (tokenless directed inbox, matching TikTok MX security isolation). */
export const ARTICLE_INBOX_ACTIONS = Object.freeze({
  FILL_DRAFT: "article_fill_draft",
  STATUS: "article_status",
  MULTI_PUBLISH: "article_multi_publish",
  ACCOUNTS: "article_accounts",
});

/** Built-in non-WeChat platforms supported natively inside PageLens via vendored cose-platforms.mjs. */
export const BUILTIN_MULTI_PLATFORM_IDS = Object.freeze([
  "zhihu",
  "xiaohongshu",
  "bilibili",
  "douyin",
  "juejin",
  "csdn",
  "toutiao",
  "wangyihao",
]);

/** Non-WeChat platforms where explicit mode="publish" can click submit (WeChat is NEVER here). */
export const AUTO_PUBLISH_PLATFORM_IDS = Object.freeze([
  "zhihu",
  "bilibili",
  "xiaohongshu",
  "douyin",
]);

/** Honest per-platform outcome states for built-in multi-platform runs. */
export const MULTI_PLATFORM_STATES = Object.freeze({
  DRAFT_SAVED: "draft_saved",
  EDITOR_FILLED: "editor_filled",
  PUBLISHED: "published",
  LOGIN_REQUIRED: "login_required",
  UNSUPPORTED: "unsupported",
  FAILED: "failed",
});

/** Message types multiplexed onto PageLens's single shared offscreen document (offscreen/audio.html). */
export const COSE_OFFSCREEN_MESSAGES = Object.freeze({
  PING: "pl.coseOffscreen.ping",
  API_FETCH: "pl.coseOffscreen.apiFetch",
  WARM_FETCH: "pl.coseOffscreen.warmFetch",
  DETECT_XIAOHONGSHU: "pl.coseOffscreen.detectXiaohongshu",
  DETECT_CNBLOGS: "pl.coseOffscreen.detectCnblogs",
  DETECT_CTO51: "pl.coseOffscreen.detectCto51",
});

const PLATFORM_ALIAS_MATCHERS = Object.freeze([
  { id: "wechat", re: /^(?:微信|微信公众号|公众号|wechat|weixin|mp)$/i },
  { id: "zhihu", re: /^(?:知乎|知乎专栏|zhihu)$/i },
  { id: "xiaohongshu", re: /^(?:小红书|小紅書|xhs|rednote|xiaohongshu)$/i },
  { id: "bilibili", re: /^(?:b站|b站专栏|哔哩哔哩|bilibili|bili)$/i },
  { id: "douyin", re: /^(?:抖音|抖音图文|抖音文章|douyin)$/i },
  { id: "juejin", re: /^(?:掘金|稀土掘金|juejin)$/i },
  { id: "csdn", re: /^(?:csdn|csdn博客)$/i },
  { id: "toutiao", re: /^(?:头条|头条号|今日头条|toutiao)$/i },
  { id: "wangyihao", re: /^(?:网易号|网易|wangyihao|163)$/i },
]);

/** Map a user-supplied Chinese or English platform label to a canonical platform id, or "" if unknown. */
export function canonicalPlatformId(label) {
  const clean = String(label || "").trim();
  if (!clean) return "";
  for (const entry of PLATFORM_ALIAS_MATCHERS) {
    if (entry.re.test(clean)) return entry.id;
  }
  if (/微信|公众号|wechat|weixin/i.test(clean)) return "wechat";
  if (/知乎|zhihu/i.test(clean)) return "zhihu";
  if (/小红书|小紅書|xiaohongshu|rednote/i.test(clean)) return "xiaohongshu";
  if (/[bB]站|哔哩|bilibili/i.test(clean)) return "bilibili";
  if (/抖音|douyin/i.test(clean)) return "douyin";
  if (/掘金|juejin/i.test(clean)) return "juejin";
  if (/csdn/i.test(clean)) return "csdn";
  if (/头条|toutiao/i.test(clean)) return "toutiao";
  if (/网易|wangyihao/i.test(clean)) return "wangyihao";
  return "";
}

/** Standard CLI exit codes (aligned with pagelens-tiktok-mx-listing). */
export const ARTICLE_CLI_EXIT_CODES = Object.freeze({
  OK: 0,
  FAILED: 1,
  CAPTCHA_OR_RISK: 2,
  LOGIN_REQUIRED: 3,
  NEEDS_REVIEW: 4,
});

export const WECHAT_ORIGIN = "https://mp.weixin.qq.com";
export const WECHAT_MAX_DIGEST_CODEPOINTS = 120;
export const WECHAT_MAX_PAYLOAD_CHARS = 5 * 1024 * 1024;
export const ARTICLE_INBOX_MAX_HTML_CHARS = 400_000;
export const ARTICLE_INBOX_MAX_JOB_CHARS = 380_000;
export const ARTICLE_INBOX_MAX_UTF8_BYTES = 900_000;
export const WECHAT_DEFAULT_MIN_BODY_RATIO = 0.8;
export const DEFAULT_ARTICLE_SOURCE_HOST = "localhost:8080";

function effectivePort(u) {
  return u.port || (u.protocol === "https:" ? "443" : "80");
}

function defaultSchemeForSchemeless(raw) {
  const m = /^(\[[^\]]+\]|[^/:?#]+)(?::(\d+))?(?:[/?#]|$)/.exec(raw);
  const host = (m?.[1] || "").toLowerCase();
  const port = m?.[2] || "";
  if (port === "443") return "https://";
  if (port === "80") return "http://";
  if (host === "localhost" || host === "127.0.0.1" || host === "[::1]" || /^\d+\.\d+\.\d+\.\d+$/.test(host)) {
    return "http://";
  }
  return "https://";
}

/**
 * Parse an explicit http(s) source tab pattern (e.g. "localhost:8080" or "https://doocs.example/md").
 * Rejects wildcard/bare substrings like "/", "http", "https://", "com" that would match arbitrary tabs.
 * Uses the exact same scheme/port normalization as tabMatchesSourcePattern so egress, capsule,
 * and tab matching always agree on the exact origin.
 */
export function parseExplicitSourceUrl(raw) {
  const s = String(raw || "").trim();
  if (!s || /^https?:?\/{0,2}$/i.test(s) || /^\/+$/.test(s)) return "";
  const hasScheme = /^[a-z][a-z0-9+.-]*:\/\//i.test(s);
  const candidate = hasScheme ? s : `${defaultSchemeForSchemeless(s)}${s}`;
  try {
    const u = new URL(candidate);
    if (!/^https?:$/.test(u.protocol)) return "";
    const host = u.hostname.toLowerCase();
    if (!host) return "";
    if (host === "localhost" || host === "127.0.0.1" || host === "[::1]" || /^\d+\.\d+\.\d+\.\d+$/.test(host)) {
      return u.href;
    }
    if (!host.includes(".") || host.startsWith(".") || host.endsWith(".")) return "";
    return u.href;
  } catch {
    return "";
  }
}

/**
 * Strictly match a browser tab URL against a source tab pattern by exact origin (scheme + host +
 * effective port) and optional path prefix. Guarantees 1:1 equivalence with parseExplicitSourceUrl.
 */
export function tabMatchesSourcePattern(tabUrl, rawPattern) {
  const explicit = parseExplicitSourceUrl(rawPattern);
  if (!explicit) return false;
  try {
    const target = new URL(String(tabUrl || ""));
    const pattern = new URL(explicit);
    if (!/^https?:$/.test(target.protocol) || !/^https?:$/.test(pattern.protocol)) return false;
    if (target.protocol !== pattern.protocol) return false;
    if (effectivePort(target) !== effectivePort(pattern)) return false;
    if (target.hostname.toLowerCase() !== pattern.hostname.toLowerCase()) return false;
    if (pattern.pathname && pattern.pathname !== "/" && !target.pathname.startsWith(pattern.pathname)) return false;
    return true;
  } catch {
    return false;
  }
}

/** Whether args contain non-empty string inline body content (immune to non-string falsy values like false/0). */
export function hasInlineArticleContent(args = {}) {
  return [args?.wechatHtml, args?.html, args?.markdown].some(
    (v) => typeof v === "string" && v.trim().length > 0,
  );
}

/** Whether an article draft tool invocation will read or drive DOM content on an open source tab. */
export function willReadArticleSourceTab(toolName, args = {}) {
  if (args?.fromDoocs === true || args?.sourceTabId != null) return true;
  if (
    toolName === "article_publish_draft"
    && (args?.legacyDoocsCose === true || typeof args?.confirmOtherPlatforms === "boolean")
  ) {
    return true;
  }
  if (toolName === "article_wechat_draft") {
    return Boolean(args?.tabUrlIncludes) || Boolean(args?.sourceSelector);
  }
  return !hasInlineArticleContent(args) && args?.fromDoocs !== false;
}
