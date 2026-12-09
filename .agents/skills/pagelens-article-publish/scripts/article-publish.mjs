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

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
const DEV_STATUS_ACTION = "dev_status";
const DEFAULT_DRAFT_WAIT_MS = 300_000;
const DEFAULT_CHECK_WAIT_MS = 120_000;
const DEFAULT_STATUS_WAIT_MS = 20_000;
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

function printHelp() {
  console.log(`PageLens → 微信公众号草稿 CLI

用法:
  article-publish.mjs --help
  article-publish.mjs status [--extension-id <id>] [--probe [dev_status|article_status]] [--wait-ms ${DEFAULT_STATUS_WAIT_MS}] [--dry-run]
  article-publish.mjs draft --title <t> (--html-file <path> | --bundle <dir>) [draft 选项]
  article-publish.mjs check [--run-id <id>] [--article-id <id>] [--appmsgid <id>] [--reverify] [check 选项]

draft 选项:
  --digest <d>            摘要（超过 ${WECHAT_MAX_DIGEST_CODEPOINTS} 个码点会截断并在 job.warnings 记录）
  --author <a>            作者
  --account-id <id>       期望公众号账号 id（写入 expectedAccountId）
  --account-name <name>   期望公众号名称（写入 expectedAccountName）
  --article-id <id>       稳定文章 id
  --expected-images <n>   期望图片数；省略时按 HTML 中 <img> 计数
  --cover-policy <policy> optional | required（默认 optional）
  --bundle <dir>          用 <dir>/article.json 与 <dir>/renders/wechat.html 补齐缺失字段
  --extension-id <id>     32 位扩展 id（a-p）；否则 PAGELENS_EXTENSION_ID、extension/local-development.json、唯一 inbox 目录
  --wait-ms <ms>          等待 Outbox 的毫秒数（默认 ${DEFAULT_DRAFT_WAIT_MS}）。超时退出 4，不自动重试
  --dry-run               只打印将投递的 Job JSON 与目标路径，不写文件
  --mode publish          永久拒绝，退出 1，code=WECHAT_PUBLISH_FORBIDDEN

check 选项:
  --reverify              要求扩展独立回读对账（仍是 article_status，只读）
  --wait-ms <ms>          默认 ${DEFAULT_CHECK_WAIT_MS}
  --dry-run               只打印 Job，不写文件

环境变量:
  PAGELENS_HOME           默认 ~/.pagelens
  PAGELENS_EXTENSION_ID   未传 --extension-id 时使用
  PAGELENS_REPO           查找 extension/local-development.json 的仓库根

退出码:
  0  status=draft_verified（唯一可接受的成功；须为独立回读）
  1  其他失败。含本地预检 WECHAT_PUBLISH_FORBIDDEN / INVALID_HTML_INPUT / INVALID_INPUT
  2  code=CAPTCHA_REQUIRED 或 ORIGIN_HALTED。立即停机，不要绕过验证码
  3  code=WECHAT_LOGIN_REQUIRED。立即停机，请用户重新登录微信公众平台
  4  status=needs_review|editor_ready|publish_unconfirmed|interrupted，或等待超时。立即停机并汇报，禁止盲目重提

本命令不会携带 token，不会连接 Chrome 9222，也不会点击「发表」。`);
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

async function cmdDraft(opts) {
  const mode = flagString(opts.mode, "mode") ?? "draft";
  const modeCheck = assertDraftMode(mode);
  if (!modeCheck.ok) return fail(modeCheck.code, modeCheck.error);

  const bundle = opts.bundle ? await loadBundle(flagString(opts.bundle, "bundle")) : null;
  if (bundle?.mode && bundle.mode !== "draft") {
    const bundleMode = assertDraftMode(bundle.mode);
    if (!bundleMode.ok) return fail(bundleMode.code, bundleMode.error);
  }

  const title = flagString(opts.title, "title") ?? bundle?.title;
  if (!title) return fail(ARTICLE_ERROR_CODES.INVALID_INPUT, "draft requires --title or bundle article.json title");

  const htmlFileFlag = flagString(opts["html-file"], "html-file");
  const htmlPath = htmlFileFlag ? path.resolve(htmlFileFlag) : bundle?.htmlPath;
  if (!htmlPath) return fail(ARTICLE_ERROR_CODES.INVALID_INPUT, "draft requires --html-file or --bundle <dir>/renders/wechat.html");
  let html;
  try {
    html = await fs.readFile(htmlPath, "utf8");
  } catch (error) {
    return fail(ARTICLE_ERROR_CODES.INVALID_INPUT, `Cannot read HTML file ${htmlPath}: ${error.message}`);
  }
  const htmlCheck = validateHtml(html);
  if (!htmlCheck.ok) return fail(htmlCheck.code, htmlCheck.error);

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
  if (expectedImages == null) expectedImages = countImages(html);

  const extensionId = resolveExtensionId(opts["extension-id"]);
  const jobId = randomUUID();
  const createdAt = new Date().toISOString();
  const job = buildDraftJobPayload({
    id: jobId,
    createdAt,
    title,
    html,
    htmlFile: htmlPath,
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
  if (cmd === "status") result = await cmdStatus(opts);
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
