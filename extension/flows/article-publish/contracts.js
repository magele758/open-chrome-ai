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
});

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
