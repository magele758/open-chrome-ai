#!/usr/bin/env node
/**
 * PageLens → 微信公众号草稿编排 CLI。
 * 零 npm 依赖。只经定向文件 Inbox / Outbox 与扩展通信，不连接 9222，不点击发表。
 *
 *   ~/.pagelens/agent-inbox/<extensionId>/<jobId>.json
 *   ~/.pagelens/agent-outbox/<jobId>.json
 */

import { randomUUID } from "node:crypto";
import fsSync from "node:fs";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
  ARTICLE_CLI_EXIT_CODES,
  ARTICLE_ERROR_CODES,
  ARTICLE_INBOX_ACTIONS,
  ARTICLE_INBOX_MAX_HTML_CHARS,
  ARTICLE_INBOX_MAX_JOB_CHARS,
  ARTICLE_INBOX_MAX_UTF8_BYTES,
  ARTICLE_STATES,
  WECHAT_MAX_DIGEST_CODEPOINTS,
} from "../../../../extension/flows/article-publish/contracts.js";
import {
  DEFAULT_DOOCS_SELECTOR,
  DEFAULT_DOOCS_URL_INCLUDES,
  classifyRequestedPlatforms,
  normalizePlatformList,
  splitArticlePlatforms,
  summarizeArticlePublishResult,
} from "../../../../extension/flows/article-publish/doocs-source.js";
import { runDoocsPublish } from "../../../../tools/doocs-publish.mjs";

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
const DEV_STATUS_ACTION = "dev_status";
const DEFAULT_DRAFT_WAIT_MS = 300_000;
const DEFAULT_CHECK_WAIT_MS = 120_000;
const DEFAULT_STATUS_WAIT_MS = 20_000;
const DEFAULT_ACCOUNTS_WAIT_MS = 60_000;
const EXTENSION_ID_RE = /^[a-p]{32}$/;
const REVIEW_STATUSES = new Set([
  ARTICLE_STATES.NEEDS_REVIEW,
  ARTICLE_STATES.EDITOR_READY,
  ARTICLE_STATES.PUBLISH_UNCONFIRMED,
  ARTICLE_STATES.INTERRUPTED,
]);

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function pagelensHome() {
  return process.env.PAGELENS_HOME || path.join(os.homedir(), ".pagelens");
}

function firstString(...values) {
  for (const value of values) {
    if (typeof value === "string" && value.trim()) return value.trim();
  }
  return "";
}

function omitEmpty(payload) {
  const out = {};
  for (const [key, value] of Object.entries(payload)) {
    if (key === "token" || key === "authorization") continue;
    if (value === undefined || value === null || value === "") continue;
    out[key] = value;
  }
  if (Object.prototype.hasOwnProperty.call(out, "token")) delete out.token;
  return out;
}

function repoCandidates() {
  return process.env.PAGELENS_REPO
    ? [process.env.PAGELENS_REPO]
    : [path.resolve(SCRIPT_DIR, "../../../.."), process.cwd()];
}

function resolveExtensionId(flagValue) {
  if (flagValue != null && flagValue !== false) {
    if (typeof flagValue !== "string" || !EXTENSION_ID_RE.test(flagValue.trim())) {
      throw new Error("Invalid --extension-id. Expected a 32-character Chrome extension id (a-p).");
    }
    return flagValue.trim();
  }
  const fromEnv = process.env.PAGELENS_EXTENSION_ID;
  if (fromEnv != null && String(fromEnv).trim() !== "") {
    const clean = String(fromEnv).trim();
    if (!EXTENSION_ID_RE.test(clean)) {
      throw new Error("Invalid PAGELENS_EXTENSION_ID. Expected a 32-character Chrome extension id (a-p).");
    }
    return clean;
  }
  for (const repo of repoCandidates()) {
    const localDevPath = path.join(repo, "extension", "local-development.json");
    try {
      const dev = JSON.parse(fsSync.readFileSync(localDevPath, "utf8"));
      if (dev?.extensionId && EXTENSION_ID_RE.test(dev.extensionId)) return dev.extensionId;
    } catch (error) {
      if (error?.code !== "ENOENT") {
        // Unreadable or invalid JSON: keep searching the remaining candidates.
      }
    }
  }
  const homeConfigPath = path.join(pagelensHome(), "config.json");
  try {
    const cfg = JSON.parse(fsSync.readFileSync(homeConfigPath, "utf8"));
    if (cfg?.extensionId && EXTENSION_ID_RE.test(cfg.extensionId)) return cfg.extensionId;
  } catch (error) {
    if (error?.code !== "ENOENT") {
      // Unreadable or invalid JSON: keep searching the remaining candidates.
    }
  }
  const inboxRoot = path.join(pagelensHome(), "agent-inbox");
  let dirs = [];
  try {
    dirs = fsSync.readdirSync(inboxRoot, { withFileTypes: true })
      .filter((entry) => entry.isDirectory() && EXTENSION_ID_RE.test(entry.name))
      .map((entry) => entry.name);
  } catch (error) {
    if (error?.code !== "ENOENT") throw error;
  }
  if (dirs.length === 1) return dirs[0];
  if (dirs.length > 1) {
    throw new Error(`Multiple extension inbox dirs found (${dirs.join(", ")}). Pass --extension-id or set PAGELENS_EXTENSION_ID.`);
  }
  throw new Error("Could not resolve PageLens extension ID. Pass --extension-id, set PAGELENS_EXTENSION_ID, or set PAGELENS_REPO.");
}

export function parseCliArgs(argv) {
  const args = Array.isArray(argv) ? argv : [];
  const cmd = args[0] && !String(args[0]).startsWith("-") ? String(args[0]) : null;
  const rest = cmd ? args.slice(1) : args;
  const opts = { _: [] };
  for (let i = 0; i < rest.length; i++) {
    const token = rest[i];
    if (token === "-h" || token === "--help") {
      opts.help = true;
      continue;
    }
    if (typeof token === "string" && token.startsWith("--")) {
      const key = token.slice(2);
      const next = rest[i + 1];
      if (next == null || String(next).startsWith("-")) {
        opts[key] = true;
      } else {
        opts[key] = next;
        i += 1;
      }
      continue;
    }
    opts._.push(token);
  }
  return { cmd, opts };
}

function isTimeoutReceipt(receipt) {
  if (receipt?.timedOut === true) return true;
  const code = firstString(receipt?.code, receipt?.errorCode);
  if (code === "WAIT_TIMEOUT") return true;
  return /Timeout waiting for outbox/i.test(firstString(receipt?.error, receipt?.result?.error));
}

export function mapReceiptToExitCode(receipt) {
  if (!receipt || typeof receipt !== "object") return ARTICLE_CLI_EXIT_CODES.FAILED;
  const status = firstString(receipt.status, receipt.state, receipt.result?.status, receipt.result?.state);
  const code = firstString(receipt.code, receipt.errorCode, receipt.result?.code, receipt.result?.errorCode);
  const explicitOk = receipt.ok ?? receipt.result?.ok;
  const explicitVerified = receipt.verified ?? receipt.result?.verified;
  if (code === ARTICLE_ERROR_CODES.WECHAT_LOGIN_REQUIRED) return ARTICLE_CLI_EXIT_CODES.LOGIN_REQUIRED;
  if (code === ARTICLE_ERROR_CODES.CAPTCHA_REQUIRED || code === ARTICLE_ERROR_CODES.ORIGIN_HALTED) {
    return ARTICLE_CLI_EXIT_CODES.CAPTCHA_OR_RISK;
  }
  if (REVIEW_STATUSES.has(status) || isTimeoutReceipt(receipt)) return ARTICLE_CLI_EXIT_CODES.NEEDS_REVIEW;
  if (explicitOk === false || explicitVerified === false) return ARTICLE_CLI_EXIT_CODES.FAILED;
  if (code) return ARTICLE_CLI_EXIT_CODES.FAILED;
  if (status === ARTICLE_STATES.DRAFT_VERIFIED) return ARTICLE_CLI_EXIT_CODES.OK;
  return ARTICLE_CLI_EXIT_CODES.FAILED;
}

function receiptLayers(receipt) {
  const top = receipt && typeof receipt === "object" ? receipt : {};
  const nested = top.result && typeof top.result === "object" && !Array.isArray(top.result) ? top.result : null;
  return { top, nested };
}

function layerCode(layer) {
  return firstString(layer?.code, layer?.errorCode);
}

function layerStatus(layer) {
  return firstString(layer?.status, layer?.state);
}

function collectResults(top, nested) {
  if (Array.isArray(top.results)) return top.results;
  if (Array.isArray(nested?.results)) return nested.results;
  if (Array.isArray(top.multiResults)) return top.multiResults;
  if (Array.isArray(nested?.multiResults)) return nested.multiResults;
  return [];
}

/**
 * Map one built-in article_multi_publish outbox receipt to a CLI exit code.
 * WeChat login / captcha / needs_review keep the same stop-codes as the MVP.
 * Exit 0 only when every requested platform succeeded.
 */
export function mapMultiPublishReceipt(receipt) {
  if (isTimeoutReceipt(receipt)) {
    return {
      exitCode: ARTICLE_CLI_EXIT_CODES.NEEDS_REVIEW,
      summary: "等待多平台回执超时，请勿自动重试。请到 Chrome 里查看已打开的编辑页后再查状态。",
    };
  }
  const { top, nested } = receiptLayers(receipt);
  const wechat = top.wechat || nested?.wechat || null;
  const results = collectResults(top, nested);
  const unsupported = [
    ...(Array.isArray(top.unsupportedPlatforms) ? top.unsupportedPlatforms : []),
    ...(Array.isArray(nested?.unsupportedPlatforms) ? nested.unsupportedPlatforms : []),
  ];
  const summary = firstString(top.summary, nested?.summary)
    || summarizeArticlePublishResult({ wechat, multiResults: results });
  const codes = [layerCode(top), layerCode(nested), layerCode(wechat), ...results.map(layerCode)];
  if (codes.some((code) => code === ARTICLE_ERROR_CODES.WECHAT_LOGIN_REQUIRED)) {
    return { exitCode: ARTICLE_CLI_EXIT_CODES.LOGIN_REQUIRED, summary };
  }
  if (codes.some((code) => code === ARTICLE_ERROR_CODES.CAPTCHA_REQUIRED || code === ARTICLE_ERROR_CODES.ORIGIN_HALTED)) {
    return { exitCode: ARTICLE_CLI_EXIT_CODES.CAPTCHA_OR_RISK, summary };
  }
  const statuses = [layerStatus(top), layerStatus(nested), layerStatus(wechat)];
  if (statuses.some((status) => REVIEW_STATUSES.has(status))) {
    return { exitCode: ARTICLE_CLI_EXIT_CODES.NEEDS_REVIEW, summary };
  }
  const wechatOk = !wechat || (
    wechat.ok === true && (!layerStatus(wechat) || layerStatus(wechat) === ARTICLE_STATES.DRAFT_VERIFIED)
  );
  const resultsOk = results.every((item) => item?.ok === true);
  const explicitOk = top.ok ?? nested?.ok;
  if (explicitOk === true && wechatOk && resultsOk && unsupported.length === 0) {
    return { exitCode: ARTICLE_CLI_EXIT_CODES.OK, summary };
  }
  return { exitCode: ARTICLE_CLI_EXIT_CODES.FAILED, summary };
}

function truncateDigest(digest) {
  if (digest == null || digest === "") return { digest: undefined, warnings: [] };
  const text = String(digest);
  const points = Array.from(text);
  if (points.length <= WECHAT_MAX_DIGEST_CODEPOINTS) return { digest: text, warnings: [] };
  return {
    digest: points.slice(0, WECHAT_MAX_DIGEST_CODEPOINTS).join(""),
    warnings: [`digest truncated to ${WECHAT_MAX_DIGEST_CODEPOINTS} code points`],
  };
}

export function buildDraftJobPayload(input = {}) {
  const { digest, warnings } = truncateDigest(input.digest);
  const expectedImages = input.expectedImages == null || input.expectedImages === ""
    ? undefined
    : Number(input.expectedImages);
  const coverPolicy = input.coverPolicy === "required" ? "required" : "optional";
  const payload = omitEmpty({
    id: input.id ? String(input.id) : undefined,
    createdAt: input.createdAt || new Date().toISOString(),
    action: ARTICLE_INBOX_ACTIONS.FILL_DRAFT,
    followUp: true,
    mode: "draft",
    title: input.title == null ? undefined : String(input.title),
    articleId: input.articleId == null ? undefined : String(input.articleId),
    wechatHtml: input.wechatHtml == null && input.html == null
      ? undefined
      : String(input.wechatHtml ?? input.html),
    htmlFile: input.htmlFile == null ? undefined : String(input.htmlFile),
    fromDoocs: input.fromDoocs === true ? true : undefined,
    sourceTabId: Number.isInteger(Number(input.sourceTabId)) && Number(input.sourceTabId) > 0
      ? Number(input.sourceTabId)
      : undefined,
    tabUrlIncludes: input.tabUrlIncludes == null ? undefined : String(input.tabUrlIncludes),
    sourceSelector: input.sourceSelector == null ? undefined : String(input.sourceSelector),
    digest,
    author: input.author == null ? undefined : String(input.author),
    expectedAccountId: input.accountId == null && input.expectedAccountId == null
      ? undefined
      : String(input.accountId ?? input.expectedAccountId),
    expectedAccountName: input.accountName == null && input.expectedAccountName == null
      ? undefined
      : String(input.accountName ?? input.expectedAccountName),
    expectedImages: Number.isInteger(expectedImages) && expectedImages >= 0 ? expectedImages : undefined,
    coverPolicy,
    warnings: warnings.length ? warnings : undefined,
  });
  delete payload.token;
  return payload;
}

export function buildStatusJobPayload(input = {}) {
  const action = input.action === DEV_STATUS_ACTION
    ? DEV_STATUS_ACTION
    : ARTICLE_INBOX_ACTIONS.STATUS;
  const payload = omitEmpty({
    id: input.id ? String(input.id) : undefined,
    createdAt: input.createdAt || new Date().toISOString(),
    action,
    followUp: true,
    runId: action === DEV_STATUS_ACTION || input.runId == null ? undefined : String(input.runId),
    articleId: action === DEV_STATUS_ACTION || input.articleId == null ? undefined : String(input.articleId),
    appmsgid: action === DEV_STATUS_ACTION || input.appmsgid == null ? undefined : String(input.appmsgid),
    reverify: action !== DEV_STATUS_ACTION && input.reverify === true ? true : undefined,
  });
  delete payload.token;
  return payload;
}

function positiveInt(value) {
  const n = Number(value);
  return Number.isInteger(n) && n > 0 ? n : undefined;
}

function platformList(raw) {
  if (raw == null || raw === false) return [];
  if (raw === true) {
    throw new Error("--platforms requires a comma-separated platform list");
  }
  return normalizePlatformList(raw);
}

/** Tokenless directed-inbox job for the built-in multi-platform publisher. */
export function buildMultiPublishJobPayload(input = {}) {
  const { digest, warnings } = truncateDigest(input.digest);
  const platforms = Array.isArray(input.platforms)
    ? normalizePlatformList(input.platforms)
    : platformList(input.platforms);
  const expectedImages = input.expectedImages == null || input.expectedImages === ""
    ? undefined
    : Number(input.expectedImages);
  const payload = omitEmpty({
    id: input.id ? String(input.id) : undefined,
    createdAt: input.createdAt || new Date().toISOString(),
    action: ARTICLE_INBOX_ACTIONS.MULTI_PUBLISH,
    followUp: true,
    mode: input.mode === "publish" ? "publish" : "draft",
    platforms: platforms.length ? platforms : undefined,
    title: input.title == null ? undefined : String(input.title),
    articleId: input.articleId == null ? undefined : String(input.articleId),
    wechatHtml: input.wechatHtml == null && input.html == null
      ? undefined
      : String(input.wechatHtml ?? input.html),
    htmlFile: input.htmlFile == null ? undefined : String(input.htmlFile),
    markdownFile: input.markdownFile == null ? undefined : String(input.markdownFile),
    markdown: input.markdown == null ? undefined : String(input.markdown),
    bundlePath: input.bundlePath == null ? undefined : String(input.bundlePath),
    fromDoocs: input.fromDoocs === true ? true : undefined,
    sourceTabId: positiveInt(input.sourceTabId),
    tabUrlIncludes: input.tabUrlIncludes == null ? undefined : String(input.tabUrlIncludes),
    sourceSelector: input.sourceSelector == null ? undefined : String(input.sourceSelector),
    digest,
    author: input.author == null ? undefined : String(input.author),
    expectedAccountId: input.accountId == null && input.expectedAccountId == null
      ? undefined
      : String(input.accountId ?? input.expectedAccountId),
    expectedAccountName: input.accountName == null && input.expectedAccountName == null
      ? undefined
      : String(input.accountName ?? input.expectedAccountName),
    expectedImages: Number.isInteger(expectedImages) && expectedImages >= 0 ? expectedImages : undefined,
    coverPolicy: input.coverPolicy == null || input.coverPolicy === "" ? undefined : String(input.coverPolicy),
    warnings: warnings.length ? warnings : undefined,
  });
  delete payload.token;
  return payload;
}

/** Tokenless directed-inbox job that only checks which platforms are logged in. */
export function buildAccountsJobPayload(input = {}) {
  const platforms = Array.isArray(input.platforms)
    ? normalizePlatformList(input.platforms)
    : input.platforms == null || input.platforms === false
      ? []
      : platformList(input.platforms);
  const payload = omitEmpty({
    id: input.id ? String(input.id) : undefined,
    createdAt: input.createdAt || new Date().toISOString(),
    action: ARTICLE_INBOX_ACTIONS.ACCOUNTS,
    followUp: true,
    platforms: platforms.length ? platforms : undefined,
  });
  delete payload.token;
  return payload;
}

function printHelp() {
  console.log(`PageLens → 内置九平台文章草稿 CLI（默认不需要外部 COSE 扩展）

用法:
  article-publish.mjs publish [--platforms 微信公众号,知乎,小红书,B站,抖音,掘金,CSDN,头条,网易号] [--mode draft|publish] [--from-doocs | --html-file <path> | --markdown-file <path> | --bundle <dir>]
  article-publish.mjs accounts [--platforms 知乎,掘金] [--wait-ms ${DEFAULT_ACCOUNTS_WAIT_MS}] [--dry-run]
  article-publish.mjs draft [--title <t>] (--from-doocs | --html-file <path> | --bundle <dir>)
  article-publish.mjs check [--run-id <id>] [--article-id <id>] [--appmsgid <id>] [--reverify]
  article-publish.mjs status [--probe [dev_status|article_status]]

publish:
  默认平台是微信公众号。只发微信时仍投递 article_fill_draft，退出码与微信草稿 MVP 完全一致。
  只要包含知乎/小红书/B站/抖音/掘金/CSDN/头条/网易号中的任意一个，就投递一条无 token 的定向 Inbox article_multi_publish（followUp: true），由 PageLens 内置发布，不调用外部 COSE 扩展。
  --mode 默认 draft。仅微信且 --mode publish 时本地拒绝，退出 1，code=WECHAT_PUBLISH_FORBIDDEN。
  混合平台 --mode publish 时，任务 mode 为 publish：微信仍只存草稿；知乎/小红书/B站/抖音才会真正提交；掘金/CSDN/头条/网易号仍只填编辑器。
  未给 --html-file / --markdown-file / --bundle 时自动 --from-doocs。
  --legacy-cose 才回退到 Doocs COSE（配合 --confirm-other）。测试注入 runOther 时同样走这条旧通道。

accounts:
  投递 article_accounts，打印哪些平台已登录。省略 --platforms 时检查全部 9 个平台。

共用:
  --extension-id <id>     32 位扩展 id（a-p）
  --wait-ms <ms>          publish 默认 ${DEFAULT_DRAFT_WAIT_MS}，accounts 默认 ${DEFAULT_ACCOUNTS_WAIT_MS}，check 默认 ${DEFAULT_CHECK_WAIT_MS}
  --dry-run               只打印 Job，不写 Inbox
  --title / --digest / --author / --article-id / --account-id / --account-name / --cover-policy / --expected-images
  --tab-url-includes      默认 ${DEFAULT_DOOCS_URL_INCLUDES}
  --source-selector       默认 ${DEFAULT_DOOCS_SELECTOR}

退出码:
  0  请求的每个平台都成功（微信须为 draft_verified）
  1  其它失败，或仅微信却要求发表（WECHAT_PUBLISH_FORBIDDEN）
  2  CAPTCHA_REQUIRED 或 ORIGIN_HALTED
  3  WECHAT_LOGIN_REQUIRED
  4  needs_review / editor_ready / publish_unconfirmed / interrupted / 等待超时

本命令不携带 token，不连接 Chrome 9222，微信公众号永远不点击「发表」。`);
}

function fail(code, error, extra = {}) {
  return {
    exitCode: ARTICLE_CLI_EXIT_CODES.FAILED,
    output: { ok: false, code, error, ...extra },
  };
}

function flagString(value, name) {
  if (value == null) return undefined;
  if (typeof value !== "string" || !value.trim()) {
    throw new Error(`--${name} requires a non-empty value`);
  }
  return value.trim();
}

function flagCount(value, name) {
  if (value == null) return undefined;
  if (typeof value === "boolean" || !/^\d+$/.test(String(value).trim())) {
    throw new Error(`--${name} requires a non-negative integer`);
  }
  return Number(String(value).trim());
}

function waitMs(value, fallback, name = "wait-ms") {
  if (value == null) return fallback;
  if (typeof value === "boolean" || !/^\d+$/.test(String(value).trim()) || Number(value) <= 0) {
    throw new Error(`--${name} requires a positive integer`);
  }
  return Number(String(value).trim());
}

function jobPaths(extensionId, jobId) {
  const home = pagelensHome();
  const inboxDir = path.join(home, "agent-inbox", extensionId);
  const outboxDir = path.join(home, "agent-outbox");
  return {
    home,
    inboxDir,
    outboxDir,
    jobPath: path.join(inboxDir, `${jobId}.json`),
    outboxFile: path.join(outboxDir, `${jobId}.json`),
  };
}

function assertNoToken(payload) {
  if (payload.token != null || payload.authorization != null) {
    throw new Error("Refusing to enqueue a job that carries a token");
  }
}

async function enqueueAtomic(extensionId, payload) {
  assertNoToken(payload);
  const paths = jobPaths(extensionId, payload.id);
  await fs.mkdir(paths.inboxDir, { recursive: true, mode: 0o700 });
  await fs.mkdir(paths.outboxDir, { recursive: true, mode: 0o700 });
  const tmp = path.join(paths.inboxDir, `.${payload.id}.${randomUUID()}.tmp`);
  await fs.writeFile(tmp, `${JSON.stringify(payload, null, 2)}\n`, { encoding: "utf8", mode: 0o600 });
  await fs.rename(tmp, paths.jobPath);
  return paths;
}

async function waitOutbox(outboxFile, jobId, timeoutMs) {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    try {
      const raw = await fs.readFile(outboxFile, "utf8");
      const parsed = JSON.parse(raw);
      if (!parsed || typeof parsed !== "object" || parsed.id == null || String(parsed.id) !== String(jobId)) {
        return {
          id: jobId,
          ok: false,
          verified: false,
          status: ARTICLE_STATES.FAILED,
          code: ARTICLE_ERROR_CODES.VERIFY_MISMATCH,
          error: `Outbox receipt id mismatch: expected ${jobId}, got ${parsed?.id ?? "missing"}`,
          outboxFile,
          receivedId: parsed?.id ?? null,
        };
      }
      return parsed;
    } catch (error) {
      if (error?.code !== "ENOENT" && !(error instanceof SyntaxError)) throw error;
    }
    await sleep(300);
  }
  return {
    id: jobId,
    ok: false,
    status: ARTICLE_STATES.INTERRUPTED,
    code: "WAIT_TIMEOUT",
    timedOut: true,
    error: `Timeout waiting for outbox ${jobId} after ${timeoutMs}ms`,
    outboxFile,
  };
}

function countImages(html) {
  return (String(html).match(/<img\b/gi) || []).length;
}

function validateHtml(html) {
  const text = String(html ?? "");
  if (!text.trim()) {
    return { ok: false, code: ARTICLE_ERROR_CODES.INVALID_HTML_INPUT, error: "HTML is empty" };
  }
  if (text.length > ARTICLE_INBOX_MAX_HTML_CHARS) {
    return {
      ok: false,
      code: ARTICLE_ERROR_CODES.INVALID_HTML_INPUT,
      error: `HTML exceeds Native Host Inbox limit of ${ARTICLE_INBOX_MAX_HTML_CHARS} characters`,
    };
  }
  if (Buffer.byteLength(JSON.stringify(text), "utf8") > ARTICLE_INBOX_MAX_UTF8_BYTES) {
    return {
      ok: false,
      code: ARTICLE_ERROR_CODES.INVALID_HTML_INPUT,
      error: `HTML UTF-8 encoded payload exceeds Native Host 1 MiB frame safety cap (${ARTICLE_INBOX_MAX_UTF8_BYTES} bytes)`,
    };
  }
  if (/<style/i.test(text) || /<script/i.test(text)) {
    return {
      ok: false,
      code: ARTICLE_ERROR_CODES.INVALID_HTML_INPUT,
      error: "HTML must not contain <style or <script",
    };
  }
  return { ok: true };
}

function assertDraftMode(mode) {
  if (mode !== "draft") {
    return {
      ok: false,
      code: ARTICLE_ERROR_CODES.WECHAT_PUBLISH_FORBIDDEN,
      error: "微信公众号工作流永久仅允许草稿模式，禁止自动发表。",
    };
  }
  return { ok: true };
}

function pickBundleString(json, keys) {
  for (const key of keys) {
    if (typeof json?.[key] === "string" && json[key].trim()) return json[key].trim();
  }
  return undefined;
}

async function loadBundle(dir) {
  const root = path.resolve(String(dir));
  const realRoot = await fs.realpath(root);
  const realRootPrefix = realRoot.endsWith(path.sep) ? realRoot : `${realRoot}${path.sep}`;
  const articlePath = path.join(root, "article.json");
  let realArticlePath;
  try {
    realArticlePath = await fs.realpath(articlePath);
  } catch (error) {
    throw new Error(`Cannot read bundle article.json at ${articlePath}: ${error.message}`);
  }
  if (realArticlePath !== realRoot && !realArticlePath.startsWith(realRootPrefix)) {
    throw new Error(`Bundle article.json symlink escapes bundle directory: ${articlePath}`);
  }
  let json;
  try {
    json = JSON.parse(await fs.readFile(realArticlePath, "utf8"));
  } catch (error) {
    throw new Error(`Cannot read bundle article.json at ${articlePath}: ${error.message}`);
  }
  if (!json || typeof json !== "object" || Array.isArray(json)) {
    throw new Error(`Bundle article.json must be an object: ${articlePath}`);
  }
  const meta = json.meta && typeof json.meta === "object" ? json.meta : {};
  const expectedImages = json.expectedImages ?? json.expected_images ?? (Array.isArray(json.images) ? json.images.filter((i) => i?.role === "body").length : undefined);
  const rawRelHtml = pickBundleString(json.renders?.wechatHtml, ["path"]) || path.join("renders", "wechat.html");
  const normalizedRel = rawRelHtml.replace(/\\/g, "/").trim();
  if (
    !normalizedRel ||
    path.isAbsolute(rawRelHtml) ||
    normalizedRel.startsWith("/") ||
    /^[a-zA-Z]:/.test(normalizedRel) ||
    normalizedRel.split("/").some((seg) => seg === "..")
  ) {
    throw new Error(`Bundle renders.wechatHtml.path escapes bundle directory: ${rawRelHtml}`);
  }
  const candidateHtmlPath = path.resolve(root, rawRelHtml);
  let realHtmlPath;
  try {
    realHtmlPath = await fs.realpath(candidateHtmlPath);
  } catch (error) {
    throw new Error(`Cannot read bundle HTML at ${candidateHtmlPath}: ${error.message}`);
  }
  if (realHtmlPath !== realRoot && !realHtmlPath.startsWith(realRootPrefix)) {
    throw new Error(`Bundle renders.wechatHtml.path symlink escapes bundle directory: ${rawRelHtml}`);
  }
  return {
    root,
    title: pickBundleString(json, ["title"]) || pickBundleString(meta, ["title"]),
    digest: pickBundleString(json, ["digest"]) || pickBundleString(meta, ["digest120", "digest40", "digest"]),
    author: pickBundleString(json, ["author"]) || pickBundleString(meta, ["author"]),
    articleId: pickBundleString(json, ["articleId", "article_id", "id"]),
    accountId: pickBundleString(json, ["accountId", "account_id", "expectedAccountId"]),
    accountName: pickBundleString(json, ["accountName", "account_name", "expectedAccountName"]),
    expectedImages: expectedImages == null || expectedImages === "" ? undefined : expectedImages,
    coverPolicy: pickBundleString(json, ["coverPolicy", "cover_policy"]),
    mode: pickBundleString(json, ["mode"]) || pickBundleString(json.variants?.wechat, ["mode"]),
    htmlPath: realHtmlPath,
  };
}

function probeAction(value) {
  if (value == null || value === false) return null;
  if (value === true) return DEV_STATUS_ACTION;
  const name = String(value).trim();
  if (name === DEV_STATUS_ACTION || name === ARTICLE_INBOX_ACTIONS.STATUS) return name;
  throw new Error(`--probe must be ${DEV_STATUS_ACTION} or ${ARTICLE_INBOX_ACTIONS.STATUS}`);
}

async function cmdStatus(opts) {
  const extensionId = resolveExtensionId(opts["extension-id"]);
  const paths = jobPaths(extensionId, "pending");
  const inboxDirExists = fsSync.existsSync(paths.inboxDir);
  const outboxDirExists = fsSync.existsSync(paths.outboxDir);
  const action = probeAction(opts.probe);
  const report = {
    ok: true,
    extensionId,
    pagelensHome: paths.home,
    inboxDir: paths.inboxDir,
    inboxDirExists,
    outboxDir: paths.outboxDir,
    outboxDirExists,
    probe: null,
  };
  if (!action) {
    return { exitCode: ARTICLE_CLI_EXIT_CODES.OK, output: report };
  }
  const jobId = randomUUID();
  const job = buildStatusJobPayload({
    id: jobId,
    createdAt: new Date().toISOString(),
    action,
    runId: flagString(opts["run-id"], "run-id"),
    articleId: flagString(opts["article-id"], "article-id"),
    appmsgid: flagString(opts.appmsgid, "appmsgid"),
    reverify: opts.reverify === true || opts.reverify === "true",
  });
  const located = jobPaths(extensionId, jobId);
  if (opts["dry-run"] === true || opts["dry-run"] === "true") {
    report.probe = { dryRun: true, jobPath: located.jobPath, outboxFile: located.outboxFile, job };
    return { exitCode: ARTICLE_CLI_EXIT_CODES.OK, output: report };
  }
  const timeout = waitMs(opts["wait-ms"], DEFAULT_STATUS_WAIT_MS);
  const written = await enqueueAtomic(extensionId, job);
  const receipt = await waitOutbox(written.outboxFile, jobId, timeout);
  report.probe = {
    action,
    jobId,
    jobPath: written.jobPath,
    outboxFile: written.outboxFile,
    receipt,
  };
  const mapped = mapReceiptToExitCode(receipt);
  // dev_status succeeds on ok:true. Article stop-codes still win; a bare ok is not "other failure".
  const exitCode = action === DEV_STATUS_ACTION && receipt?.ok === true && mapped === ARTICLE_CLI_EXIT_CODES.FAILED
    ? ARTICLE_CLI_EXIT_CODES.OK
    : mapped;
  report.ok = exitCode === ARTICLE_CLI_EXIT_CODES.OK;
  return { exitCode, output: report };
}

export async function cmdDraft(opts) {
  const mode = flagString(opts.mode, "mode") ?? "draft";
  const modeCheck = assertDraftMode(mode);
  if (!modeCheck.ok) return fail(modeCheck.code, modeCheck.error);

  const bundle = opts.bundle ? await loadBundle(flagString(opts.bundle, "bundle")) : null;
  if (bundle?.mode && bundle.mode !== "draft") {
    const bundleMode = assertDraftMode(bundle.mode);
    if (!bundleMode.ok) return fail(bundleMode.code, bundleMode.error);
  }

  const fromDoocs = opts["from-doocs"] === true || opts["from-doocs"] === "true";
  const sourceTabId = flagCount(opts["source-tab-id"], "source-tab-id");
  const useDoocsSource = fromDoocs || sourceTabId != null;

  const title = flagString(opts.title, "title") ?? bundle?.title;
  if (!title && !useDoocsSource) {
    return fail(ARTICLE_ERROR_CODES.INVALID_INPUT, "draft requires --title or bundle article.json title");
  }

  const htmlFileFlag = flagString(opts["html-file"], "html-file");
  const htmlPath = htmlFileFlag ? path.resolve(htmlFileFlag) : bundle?.htmlPath;
  if (!htmlPath && !useDoocsSource) {
    return fail(ARTICLE_ERROR_CODES.INVALID_INPUT, "draft requires --html-file, --bundle <dir>, or --from-doocs");
  }
  let html;
  if (htmlPath) {
    try {
      html = await fs.readFile(htmlPath, "utf8");
    } catch (error) {
      return fail(ARTICLE_ERROR_CODES.INVALID_INPUT, `Cannot read HTML file ${htmlPath}: ${error.message}`);
    }
    const htmlCheck = validateHtml(html);
    if (!htmlCheck.ok) return fail(htmlCheck.code, htmlCheck.error);
  }

  let coverPolicy = flagString(opts["cover-policy"], "cover-policy") ?? bundle?.coverPolicy ?? "optional";
  if (coverPolicy !== "optional" && coverPolicy !== "required") {
    return fail(ARTICLE_ERROR_CODES.INVALID_INPUT, "--cover-policy must be optional or required");
  }
  let expectedImages;
  try {
    expectedImages = flagCount(opts["expected-images"], "expected-images");
  } catch (error) {
    return fail(ARTICLE_ERROR_CODES.INVALID_INPUT, error.message);
  }
  if (expectedImages == null && bundle?.expectedImages != null) {
    if (typeof bundle.expectedImages === "boolean" || !/^\d+$/.test(String(bundle.expectedImages).trim())) {
      return fail(ARTICLE_ERROR_CODES.INVALID_INPUT, "bundle expectedImages must be a non-negative integer");
    }
    expectedImages = Number(String(bundle.expectedImages).trim());
  }
  if (expectedImages == null && html != null) expectedImages = countImages(html);

  const extensionId = resolveExtensionId(opts["extension-id"]);
  const jobId = randomUUID();
  const createdAt = new Date().toISOString();
  const job = buildDraftJobPayload({
    id: jobId,
    createdAt,
    title,
    html,
    htmlFile: htmlPath,
    fromDoocs: useDoocsSource && !htmlPath,
    sourceTabId,
    tabUrlIncludes: useDoocsSource ? (flagString(opts["tab-url-includes"], "tab-url-includes") ?? DEFAULT_DOOCS_URL_INCLUDES) : undefined,
    sourceSelector: useDoocsSource ? (flagString(opts["source-selector"], "source-selector") ?? DEFAULT_DOOCS_SELECTOR) : undefined,
    digest: flagString(opts.digest, "digest") ?? bundle?.digest,
    author: flagString(opts.author, "author") ?? bundle?.author,
    articleId: flagString(opts["article-id"], "article-id") ?? bundle?.articleId,
    accountId: flagString(opts["account-id"], "account-id") ?? bundle?.accountId,
    accountName: flagString(opts["account-name"], "account-name") ?? bundle?.accountName,
    expectedImages,
    coverPolicy,
  });
  const jobText = JSON.stringify(job, null, 2);
  if (
    (jobText.length > ARTICLE_INBOX_MAX_JOB_CHARS || Buffer.byteLength(jobText, "utf8") > ARTICLE_INBOX_MAX_UTF8_BYTES) &&
    job.htmlFile
  ) {
    delete job.wechatHtml;
  }
  const finalJobText = JSON.stringify(job, null, 2);
  if (finalJobText.length > ARTICLE_INBOX_MAX_JOB_CHARS || Buffer.byteLength(finalJobText, "utf8") > ARTICLE_INBOX_MAX_UTF8_BYTES) {
    return fail(
      ARTICLE_ERROR_CODES.INVALID_HTML_INPUT,
      `Job JSON exceeds Native Host Inbox frame safety limit (${ARTICLE_INBOX_MAX_JOB_CHARS} chars / ${ARTICLE_INBOX_MAX_UTF8_BYTES} UTF-8 bytes)`,
    );
  }
  const located = jobPaths(extensionId, jobId);
  if (opts["dry-run"] === true || opts["dry-run"] === "true") {
    return {
      exitCode: ARTICLE_CLI_EXIT_CODES.OK,
      output: {
        ok: true,
        dryRun: true,
        extensionId,
        jobPath: located.jobPath,
        outboxFile: located.outboxFile,
        job,
      },
    };
  }
  const timeout = waitMs(opts["wait-ms"], DEFAULT_DRAFT_WAIT_MS);
  const written = await enqueueAtomic(extensionId, job);
  const receipt = await waitOutbox(written.outboxFile, jobId, timeout);
  const exitCode = mapReceiptToExitCode(receipt);
  return {
    exitCode,
    output: {
      ok: exitCode === ARTICLE_CLI_EXIT_CODES.OK,
      exitCode,
      extensionId,
      jobId,
      jobPath: written.jobPath,
      outboxFile: written.outboxFile,
      summary: summarizeArticlePublishResult({ wechat: receipt }),
      receipt,
    },
  };
}

function flagTrue(value) {
  return value === true || value === "true";
}

function flagFalse(value) {
  return value === false || value === "false";
}

function publishMode(opts) {
  if (opts.mode == null || opts.mode === false) return { ok: true, mode: "draft" };
  let mode;
  try {
    mode = flagString(opts.mode, "mode") ?? "draft";
  } catch (error) {
    return fail(ARTICLE_ERROR_CODES.INVALID_INPUT, error.message);
  }
  if (mode !== "draft" && mode !== "publish") {
    return fail(ARTICLE_ERROR_CODES.INVALID_INPUT, "--mode 只能是 draft 或 publish");
  }
  return { ok: true, mode };
}

function resolveFromDoocs(opts) {
  const hasExplicitFile = Boolean(opts["html-file"] || opts["markdown-file"] || opts.bundle);
  if (flagFalse(opts["from-doocs"])) return { fromDoocs: false, hasExplicitFile };
  const fromDoocs = flagTrue(opts["from-doocs"]) || !hasExplicitFile;
  return { fromDoocs, hasExplicitFile };
}

async function assertReadableFile(filePath, label) {
  try {
    const stat = await fs.stat(filePath);
    if (!stat.isFile()) {
      return fail(ARTICLE_ERROR_CODES.INVALID_INPUT, `${label} 不是文件：${filePath}`);
    }
  } catch (error) {
    return fail(ARTICLE_ERROR_CODES.INVALID_INPUT, `无法读取 ${label} ${filePath}：${error.message}`);
  }
  return null;
}

async function publishBuiltin(opts, classified, mode) {
  const { fromDoocs } = resolveFromDoocs(opts);
  let htmlPath;
  let markdownPath;
  let bundlePath;
  try {
    htmlPath = opts["html-file"] ? path.resolve(flagString(opts["html-file"], "html-file")) : undefined;
    markdownPath = opts["markdown-file"] ? path.resolve(flagString(opts["markdown-file"], "markdown-file")) : undefined;
    bundlePath = opts.bundle ? path.resolve(flagString(opts.bundle, "bundle")) : undefined;
  } catch (error) {
    return fail(ARTICLE_ERROR_CODES.INVALID_INPUT, error.message);
  }
  if (htmlPath) {
    const missing = await assertReadableFile(htmlPath, "--html-file");
    if (missing) return missing;
    const html = await fs.readFile(htmlPath, "utf8");
    const htmlCheck = validateHtml(html);
    if (!htmlCheck.ok) return fail(htmlCheck.code, htmlCheck.error);
  }
  if (markdownPath) {
    const missing = await assertReadableFile(markdownPath, "--markdown-file");
    if (missing) return missing;
    const markdown = await fs.readFile(markdownPath, "utf8");
    if (!markdown.trim()) return fail(ARTICLE_ERROR_CODES.INVALID_INPUT, "Markdown 文件是空的");
  }
  if (bundlePath) {
    const articleJson = path.join(bundlePath, "article.json");
    const missing = await assertReadableFile(articleJson, "--bundle article.json");
    if (missing) return missing;
  }
  if (!fromDoocs && !htmlPath && !markdownPath && !bundlePath) {
    return fail(ARTICLE_ERROR_CODES.INVALID_INPUT, "请提供 --from-doocs、--html-file、--markdown-file 或 --bundle");
  }
  if (classified.hasWechat && !fromDoocs && !htmlPath && !bundlePath) {
    return fail(ARTICLE_ERROR_CODES.INVALID_INPUT, "包含微信公众号时需要 --html-file、--bundle 或 --from-doocs");
  }

  let title;
  let digest;
  let author;
  let articleId;
  let accountId;
  let accountName;
  let coverPolicy;
  let sourceTabId;
  try {
    title = flagString(opts.title, "title");
    digest = flagString(opts.digest, "digest");
    author = flagString(opts.author, "author");
    articleId = flagString(opts["article-id"], "article-id");
    accountId = flagString(opts["account-id"], "account-id");
    accountName = flagString(opts["account-name"], "account-name");
    coverPolicy = flagString(opts["cover-policy"], "cover-policy");
    sourceTabId = flagCount(opts["source-tab-id"], "source-tab-id");
  } catch (error) {
    return fail(ARTICLE_ERROR_CODES.INVALID_INPUT, error.message);
  }
  if (!fromDoocs && !title && !bundlePath) {
    return fail(ARTICLE_ERROR_CODES.INVALID_INPUT, "请提供 --title，或改用 --from-doocs / --bundle 读取标题");
  }
  if (coverPolicy && coverPolicy !== "optional" && coverPolicy !== "required") {
    return fail(ARTICLE_ERROR_CODES.INVALID_INPUT, "--cover-policy must be optional or required");
  }

  const extensionId = resolveExtensionId(opts["extension-id"]);
  const jobId = randomUUID();
  const job = buildMultiPublishJobPayload({
    id: jobId,
    createdAt: new Date().toISOString(),
    mode,
    platforms: classified.platforms,
    title,
    digest,
    author,
    articleId,
    accountId,
    accountName,
    coverPolicy: coverPolicy || (classified.hasWechat ? "optional" : undefined),
    htmlFile: htmlPath,
    markdownFile: markdownPath,
    bundlePath,
    fromDoocs,
    sourceTabId,
    tabUrlIncludes: fromDoocs
      ? (flagString(opts["tab-url-includes"], "tab-url-includes") ?? DEFAULT_DOOCS_URL_INCLUDES)
      : undefined,
    sourceSelector: fromDoocs
      ? (flagString(opts["source-selector"], "source-selector") ?? DEFAULT_DOOCS_SELECTOR)
      : undefined,
  });
  const located = jobPaths(extensionId, jobId);
  const dryRun = flagTrue(opts["dry-run"]);
  if (dryRun) {
    return {
      exitCode: ARTICLE_CLI_EXIT_CODES.OK,
      output: {
        ok: true,
        dryRun: true,
        builtin: true,
        extensionId,
        platforms: classified.platforms,
        mode,
        jobPath: located.jobPath,
        outboxFile: located.outboxFile,
        job,
      },
    };
  }
  const timeout = waitMs(opts["wait-ms"], DEFAULT_DRAFT_WAIT_MS);
  const written = await enqueueAtomic(extensionId, job);
  const receipt = await waitOutbox(written.outboxFile, jobId, timeout);
  const mapped = mapMultiPublishReceipt(receipt);
  return {
    exitCode: mapped.exitCode,
    output: {
      ok: mapped.exitCode === ARTICLE_CLI_EXIT_CODES.OK,
      exitCode: mapped.exitCode,
      builtin: true,
      extensionId,
      platforms: classified.platforms,
      mode,
      jobId,
      jobPath: written.jobPath,
      outboxFile: written.outboxFile,
      summary: mapped.summary,
      receipt,
    },
  };
}

async function publishLegacy(opts, deps = {}) {
  const { platforms, hasWechat, otherPlatforms } = splitArticlePlatforms(opts.platforms, {
    defaultToWechat: true,
  });
  const dryRun = flagTrue(opts["dry-run"]);
  const confirmOther = flagTrue(opts["confirm-other"]);
  const openOtherDialog = flagTrue(opts["open-other-dialog"]);
  const { fromDoocs, hasExplicitFile } = resolveFromDoocs(opts);

  const runDraft = deps.runDraft || cmdDraft;
  const runOther = deps.runOther || (async (doocsArgs) => {
    const lines = [];
    const code = await runDoocsPublish(doocsArgs, {
      ...(deps.doocsDeps || {}),
      write: (line) => lines.push(line),
    });
    let payload = null;
    for (let i = lines.length - 1; i >= 0; i -= 1) {
      try {
        payload = JSON.parse(lines[i]);
        break;
      } catch {
        // Ignore non-JSON log lines.
      }
    }
    return { exitCode: code, payload: payload || { ok: code === 0 } };
  });

  const extensionId = resolveExtensionId(opts["extension-id"]);
  let wechatRun = null;
  let otherRun = null;

  if (hasWechat) {
    wechatRun = await runDraft({
      ...opts,
      mode: "draft",
      "extension-id": extensionId,
      ...(fromDoocs && !hasExplicitFile ? { "from-doocs": true } : {}),
    });
  }

  if (otherPlatforms.length) {
    if (dryRun) {
      otherRun = {
        exitCode: ARTICLE_CLI_EXIT_CODES.OK,
        payload: {
          ok: true,
          dryRun: true,
          confirmed: false,
          legacyBridge: true,
          wanted: otherPlatforms,
          confirmOther,
          tabUrlIncludes: flagString(opts["tab-url-includes"], "tab-url-includes") ?? DEFAULT_DOOCS_URL_INCLUDES,
          note: confirmOther
            ? "dry-run：正式执行时将打开 Doocs 弹窗勾选这些平台并点击确定。"
            : "dry-run：未开启 --confirm-other，正式执行时仅做预检。",
        },
      };
    } else {
      otherRun = await runOther({
        platforms: otherPlatforms.join(","),
        ...(confirmOther ? { confirm: true } : {}),
        ...(openOtherDialog ? { "open-dialog": true } : {}),
        ...(opts.wait ? { wait: String(opts.wait) } : { wait: "15" }),
        ...(opts["tab-url-includes"] ? { "tab-url-includes": String(opts["tab-url-includes"]) } : {}),
        "extension-id": extensionId,
      });
    }
  }

  if (dryRun) {
    const exitCode = wechatRun ? wechatRun.exitCode : ARTICLE_CLI_EXIT_CODES.OK;
    return {
      exitCode,
      output: {
        ok: exitCode === ARTICLE_CLI_EXIT_CODES.OK,
        dryRun: true,
        legacyCose: true,
        extensionId,
        platforms,
        ...(wechatRun ? { wechat: wechatRun.output } : {}),
        ...(otherRun ? { otherPlatforms: otherRun.payload } : {}),
      },
    };
  }

  const wechatReceipt = wechatRun?.output?.receipt || wechatRun?.output || null;
  const otherPayload = otherRun?.payload || null;
  const otherDispatched = Boolean(otherPayload?.confirmed === true);
  const otherOk = !otherRun || otherRun.exitCode === ARTICLE_CLI_EXIT_CODES.OK || otherDispatched;
  const wechatOk = !wechatRun || wechatRun.exitCode === ARTICLE_CLI_EXIT_CODES.OK;

  let exitCode = ARTICLE_CLI_EXIT_CODES.OK;
  if (!wechatOk) exitCode = wechatRun.exitCode;
  else if (!otherOk) exitCode = otherRun.exitCode || ARTICLE_CLI_EXIT_CODES.FAILED;

  const summary = summarizeArticlePublishResult({
    platforms,
    wechat: wechatReceipt,
    otherPlatforms: otherPayload ? { ...otherPayload, dispatched: otherDispatched } : null,
  });

  return {
    exitCode,
    output: {
      ok: exitCode === ARTICLE_CLI_EXIT_CODES.OK,
      exitCode,
      legacyCose: true,
      extensionId,
      platforms,
      summary,
      ...(wechatRun ? { wechat: wechatRun.output } : {}),
      ...(otherPayload ? { otherPlatforms: { ...otherPayload, dispatched: otherDispatched } } : {}),
    },
  };
}

export async function cmdPublish(opts, deps = {}) {
  let classified;
  try {
    if (opts.platforms === true) {
      return fail(ARTICLE_ERROR_CODES.INVALID_INPUT, "--platforms 需要平台列表");
    }
    classified = classifyRequestedPlatforms(opts.platforms, { defaultToWechat: true });
  } catch (error) {
    return fail(ARTICLE_ERROR_CODES.INVALID_INPUT, error.message);
  }
  const modeResult = publishMode(opts);
  if (!modeResult.ok) return modeResult;
  const onlyWechat = classified.hasWechat
    && classified.builtinPlatformIds.length === 0
    && classified.unsupportedPlatforms.length === 0;
  if (onlyWechat && modeResult.mode === "publish") {
    return fail(
      ARTICLE_ERROR_CODES.WECHAT_PUBLISH_FORBIDDEN,
      "微信公众号工作流永久仅允许草稿模式，禁止自动发表。",
    );
  }
  const useLegacy = flagTrue(opts["legacy-cose"]) || typeof deps.runOther === "function";
  if (!useLegacy && classified.unsupportedPlatforms.length) {
    return fail(
      ARTICLE_ERROR_CODES.INVALID_INPUT,
      `暂不支持这些平台：${classified.unsupportedPlatforms.join("、")}。内置平台为微信公众号、知乎、小红书、B站、抖音、掘金、CSDN、头条、网易号。`,
    );
  }
  if (useLegacy || onlyWechat) return publishLegacy(opts, deps);
  return publishBuiltin(opts, classified, modeResult.mode);
}

export async function cmdAccounts(opts = {}) {
  let platforms;
  try {
    if (opts.platforms === true) {
      return fail(ARTICLE_ERROR_CODES.INVALID_INPUT, "--platforms 需要平台列表");
    }
    platforms = opts.platforms == null || opts.platforms === false ? [] : platformList(opts.platforms);
  } catch (error) {
    return fail(ARTICLE_ERROR_CODES.INVALID_INPUT, error.message);
  }
  if (platforms.length) {
    const classified = classifyRequestedPlatforms(platforms, { defaultToWechat: false });
    if (classified.unsupportedPlatforms.length) {
      return fail(
        ARTICLE_ERROR_CODES.INVALID_INPUT,
        `暂不支持这些平台：${classified.unsupportedPlatforms.join("、")}`,
      );
    }
  }
  const extensionId = resolveExtensionId(opts["extension-id"]);
  const jobId = randomUUID();
  const job = buildAccountsJobPayload({
    id: jobId,
    createdAt: new Date().toISOString(),
    platforms,
  });
  const located = jobPaths(extensionId, jobId);
  if (flagTrue(opts["dry-run"])) {
    return {
      exitCode: ARTICLE_CLI_EXIT_CODES.OK,
      output: {
        ok: true,
        dryRun: true,
        extensionId,
        jobPath: located.jobPath,
        outboxFile: located.outboxFile,
        job,
      },
    };
  }
  const timeout = waitMs(opts["wait-ms"], DEFAULT_ACCOUNTS_WAIT_MS);
  const written = await enqueueAtomic(extensionId, job);
  const receipt = await waitOutbox(written.outboxFile, jobId, timeout);
  if (isTimeoutReceipt(receipt)) {
    return {
      exitCode: ARTICLE_CLI_EXIT_CODES.NEEDS_REVIEW,
      output: {
        ok: false,
        exitCode: ARTICLE_CLI_EXIT_CODES.NEEDS_REVIEW,
        extensionId,
        jobId,
        jobPath: written.jobPath,
        outboxFile: written.outboxFile,
        summary: "等待平台登录检查回执超时，请勿自动重试。",
        receipt,
      },
    };
  }
  const nested = receipt?.result && typeof receipt.result === "object" ? receipt.result : {};
  const accounts = Array.isArray(receipt?.accounts) ? receipt.accounts : (Array.isArray(nested.accounts) ? nested.accounts : []);
  const loggedInPlatforms = Array.isArray(receipt?.loggedInPlatforms)
    ? receipt.loggedInPlatforms
    : (Array.isArray(nested.loggedInPlatforms) ? nested.loggedInPlatforms : accounts.filter((item) => item?.loggedIn === true).map((item) => item.title || item.name || item.id).filter(Boolean));
  const notLoggedInPlatforms = Array.isArray(receipt?.notLoggedInPlatforms)
    ? receipt.notLoggedInPlatforms
    : (Array.isArray(nested.notLoggedInPlatforms) ? nested.notLoggedInPlatforms : accounts.filter((item) => item?.loggedIn === false).map((item) => item.title || item.name || item.id).filter(Boolean));
  const summary = firstString(receipt?.summary, nested.summary)
    || (loggedInPlatforms.length ? `已登录：${loggedInPlatforms.join("、")}` : "没有已登录的平台");
  const exitCode = receipt?.ok === false ? ARTICLE_CLI_EXIT_CODES.FAILED : ARTICLE_CLI_EXIT_CODES.OK;
  return {
    exitCode,
    output: {
      ok: exitCode === ARTICLE_CLI_EXIT_CODES.OK,
      exitCode,
      extensionId,
      jobId,
      jobPath: written.jobPath,
      outboxFile: written.outboxFile,
      summary,
      loggedInPlatforms,
      notLoggedInPlatforms,
      accounts,
      receipt,
    },
  };
}


async function cmdCheck(opts) {
  const extensionId = resolveExtensionId(opts["extension-id"]);
  const jobId = randomUUID();
  const job = buildStatusJobPayload({
    id: jobId,
    createdAt: new Date().toISOString(),
    action: ARTICLE_INBOX_ACTIONS.STATUS,
    runId: flagString(opts["run-id"], "run-id"),
    articleId: flagString(opts["article-id"], "article-id"),
    appmsgid: flagString(opts.appmsgid, "appmsgid"),
    reverify: opts.reverify === true || opts.reverify === "true",
  });
  const located = jobPaths(extensionId, jobId);
  if (opts["dry-run"] === true || opts["dry-run"] === "true") {
    return {
      exitCode: ARTICLE_CLI_EXIT_CODES.OK,
      output: {
        ok: true,
        dryRun: true,
        extensionId,
        jobPath: located.jobPath,
        outboxFile: located.outboxFile,
        job,
      },
    };
  }
  const timeout = waitMs(opts["wait-ms"], DEFAULT_CHECK_WAIT_MS);
  const written = await enqueueAtomic(extensionId, job);
  const receipt = await waitOutbox(written.outboxFile, jobId, timeout);
  const exitCode = mapReceiptToExitCode(receipt);
  return {
    exitCode,
    output: {
      ok: exitCode === ARTICLE_CLI_EXIT_CODES.OK,
      exitCode,
      extensionId,
      jobId,
      jobPath: written.jobPath,
      outboxFile: written.outboxFile,
      receipt,
    },
  };
}

async function main() {
  const { cmd, opts } = parseCliArgs(process.argv.slice(2));
  if (opts.help || cmd === "help") {
    printHelp();
    process.exit(ARTICLE_CLI_EXIT_CODES.OK);
  }
  let result;
  if (cmd === "publish") result = await cmdPublish(opts);
  else if (cmd === "accounts") result = await cmdAccounts(opts);
  else if (cmd === "status") result = await cmdStatus(opts);
  else if (cmd === "draft") result = await cmdDraft(opts);
  else if (cmd === "check") result = await cmdCheck(opts);
  else {
    printHelp();
    process.exit(cmd ? ARTICLE_CLI_EXIT_CODES.FAILED : ARTICLE_CLI_EXIT_CODES.FAILED);
  }
  console.log(JSON.stringify(result.output, null, 2));
  process.exit(result.exitCode);
}

function invokedDirectly() {
  const entry = process.argv[1];
  if (!entry) return false;
  return import.meta.url === pathToFileURL(path.resolve(entry)).href;
}

if (invokedDirectly()) {
  main().catch((error) => {
    console.log(JSON.stringify({
      ok: false,
      code: error?.code || ARTICLE_ERROR_CODES.INVALID_INPUT,
      error: error?.message || String(error),
    }, null, 2));
    process.exit(ARTICLE_CLI_EXIT_CODES.FAILED);
  });
}
