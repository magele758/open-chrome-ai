import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { access, mkdtemp, mkdir, readFile, readdir, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { normalizeSettings } from "../lib/storage.js";
import { ARTICLE_ERROR_CODES, ARTICLE_STATES } from "../flows/article-publish/contracts.js";
import { mapReceiptToExitCode } from "../../.agents/skills/pagelens-article-publish/scripts/article-publish.mjs";
import { verifyVendoredBundle } from "../../scripts/sync-cose-wechat-lib.mjs";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const cliPath = path.join(repoRoot, ".agents/skills/pagelens-article-publish/scripts/article-publish.mjs");
const EXT = "abcdefghijklmnopabcdefghijklmnop";
const HTML = "<p>这是一段已经渲染好的微信正文，用来走通草稿回读。</p>";

const tabs = [{
  id: 2,
  windowId: 1,
  url: "https://mp.weixin.qq.com/cgi-bin/appmsg?type=77",
  title: "WeChat",
}];
const bag = { settings: { agentInboxEnabled: true, agentInboxVersion: 1 } };
const hostFiles = new Map();

globalThis.chrome = {
  runtime: {
    id: EXT,
    getManifest: () => ({ version: "0.0.0" }),
    getPlatformInfo: async () => ({ os: "mac" }),
    reload() {},
    async sendNativeMessage(_name, message) {
      const file = `${message.root}/${message.rel}`;
      if (message.op === "clipboard_write") return { ok: true };
      if (message.action === "ensureDir") return { ok: true };
      if (message.action === "readdir") {
        const directedRoot = message.inboxId ? `${message.root}/${message.inboxId}` : "";
        const directedEntries = [];
        if (directedRoot) {
          for (const key of hostFiles.keys()) {
            if (!key.startsWith(`${directedRoot}/`)) continue;
            const rel = key.slice(directedRoot.length + 1);
            if (rel.includes("/") || !rel.toLowerCase().endsWith(".json")) continue;
            directedEntries.push({ name: rel, kind: "file" });
          }
        }
        return { ok: true, entries: [], directedEntries };
      }
      if (message.action === "claimInboxJob") {
        const pending = `${message.root}/${message.rel}`;
        if (!hostFiles.has(pending)) return { ok: true, claimed: false };
        const rel = `processing/${message.rel}`;
        hostFiles.set(`${message.root}/${rel}`, hostFiles.get(pending));
        hostFiles.delete(pending);
        return { ok: true, claimed: true, rel };
      }
      if (message.action === "readText") {
        if (!hostFiles.has(file)) return { ok: false, code: "ENOENT", error: `missing ${file}` };
        return { ok: true, text: hostFiles.get(file) };
      }
      if (message.action === "deleteFile") {
        hostFiles.delete(file);
        return { ok: true };
      }
      if (message.action === "writeText") {
        hostFiles.set(file, message.text);
        return { ok: true };
      }
      return { ok: false, error: `unexpected ${message.action || message.op}` };
    },
  },
  storage: {
    local: {
      async get(key) {
        if (typeof key === "string") return { [key]: bag[key] };
        return { ...bag };
      },
      async set(obj) {
        Object.assign(bag, obj);
      },
      async remove(key) {
        delete bag[key];
      },
    },
  },
  tabs: {
    query: async () => tabs.map((tab) => ({ ...tab })),
    get: async (id) => {
      const tab = tabs.find((item) => item.id === id);
      if (!tab) throw new Error(`No tab with id: ${id}`);
      return { ...tab };
    },
    update: async () => ({}),
  },
  scripting: {
    async executeScript() {
      return [{ result: true }];
    },
  },
  alarms: {
    get: async () => null,
    clear: async () => {},
    create: async () => {},
    onAlarm: { addListener() {} },
  },
};

const [
  { isToolPrivileged, READ_ONLY_TOOLS, toolCategory },
  { createAgentTools, resolveHitlTargetUrl, TOOL_DOMAINS },
  { executeJob, pollAgentInboxOnce, INBOX_ROOT, OUTBOX_ROOT },
  { getOriginPacer, PACER_STATES },
  { decideToolCall, NEEDS_WIDER_AUTHORIZATION },
  { normalizeCapsule },
  { PAGE_CONTENT_TOOLS, withUntrustedOutput },
] = await Promise.all([
  import("../lib/agent/trust/tool-classes.js"),
  import("../lib/agent/tools.js"),
  import("../lib/agent/inbox.js"),
  import("../lib/agent/origin-pacer.js"),
  import("../lib/agent/trust/decide.js"),
  import("../lib/agent/trust/capsule.js"),
  import("../lib/untrusted.js"),
]);

const bundle = await verifyVendoredBundle();
assert.equal(bundle.ok, true);
assert.equal(bundle.apiVersion, 1);
assert.match(bundle.sha256, /^[a-f0-9]{64}$/);
const vendorDir = path.join(repoRoot, "extension/vendor/cose-wechat");
const license = await readFile(path.join(vendorDir, "LICENSE-APACHE-2.0.txt"), "utf8");
const manifest = JSON.parse(await readFile(path.join(vendorDir, "manifest.json"), "utf8"));
assert.match(license, /Apache License/);
assert.equal(manifest.license, "Apache-2.0");
assert.equal(manifest.sha256, bundle.sha256);

assert.equal(mapReceiptToExitCode({ status: ARTICLE_STATES.DRAFT_VERIFIED }), 0);
assert.equal(mapReceiptToExitCode({ status: "failed", code: "VERIFY_MISMATCH" }), 1);
assert.equal(mapReceiptToExitCode(null), 1);
assert.equal(mapReceiptToExitCode({ code: ARTICLE_ERROR_CODES.CAPTCHA_REQUIRED, status: "failed" }), 2);
assert.equal(mapReceiptToExitCode({ code: ARTICLE_ERROR_CODES.ORIGIN_HALTED }), 2);
assert.equal(mapReceiptToExitCode({ code: ARTICLE_ERROR_CODES.WECHAT_LOGIN_REQUIRED, status: "failed" }), 3);
assert.equal(mapReceiptToExitCode({ status: ARTICLE_STATES.NEEDS_REVIEW }), 4);
assert.equal(mapReceiptToExitCode({ status: ARTICLE_STATES.EDITOR_READY }), 4);
assert.equal(mapReceiptToExitCode({ status: ARTICLE_STATES.PUBLISH_UNCONFIRMED }), 4);
assert.equal(mapReceiptToExitCode({ status: ARTICLE_STATES.INTERRUPTED }), 4);
assert.equal(mapReceiptToExitCode({ timedOut: true, status: "interrupted", code: "WAIT_TIMEOUT" }), 4);
assert.equal(mapReceiptToExitCode({
  status: ARTICLE_STATES.DRAFT_VERIFIED,
  code: ARTICLE_ERROR_CODES.WECHAT_LOGIN_REQUIRED,
}), 3);
assert.equal(mapReceiptToExitCode({
  status: ARTICLE_STATES.DRAFT_VERIFIED,
  ok: false,
  verified: false,
  code: ARTICLE_ERROR_CODES.ACCOUNT_MISMATCH,
}), 1);
assert.equal(mapReceiptToExitCode({
  status: ARTICLE_STATES.NEEDS_REVIEW,
  ok: false,
  verified: false,
  code: ARTICLE_ERROR_CODES.VERIFY_MISMATCH,
}), 4);

const settings = normalizeSettings(bag.settings);
const files = new Map();
const fsApi = async (message) => {
  if (message.action !== "readText") return { ok: false, error: `unexpected ${message.action}` };
  const key = `${message.root}/${message.rel}`;
  if (!files.has(key)) return { ok: false, error: `missing ${key}` };
  return { ok: true, text: files.get(key) };
};

let draftCalls = 0;
const seenDrafts = [];
const runArticleDraft = async (payload, deps) => {
  draftCalls += 1;
  seenDrafts.push({ payload, hasFs: typeof deps?.nativeFs === "function" });
  return {
    ok: true,
    status: ARTICLE_STATES.DRAFT_VERIFIED,
    appmsgid: "100002133",
    verified: true,
    published: false,
    verifiedBy: "independent_readback",
  };
};

const directedError = "article_fill_draft requires a directed inbox request without a token";
const shared = await executeJob(
  { id: "shared-1", action: "article_fill_draft", title: "标题", wechatHtml: HTML },
  { directed: false, runArticleDraft },
);
assert.deepEqual(shared, { ok: false, code: "INVALID_INPUT", error: directedError });
const tokened = await executeJob(
  { id: "token-1", action: "article_fill_draft", token: "plk_secret", title: "标题", wechatHtml: HTML },
  { directed: true, runArticleDraft },
);
assert.deepEqual(tokened, { ok: false, code: "INVALID_INPUT", error: directedError });
const emptyToken = await executeJob(
  { id: "empty-token", action: "article_fill_draft", token: "", title: "标题" },
  { directed: true, runArticleDraft },
);
assert.equal(emptyToken.code, "INVALID_INPUT");
const missingId = await executeJob(
  { action: "article_fill_draft", title: "标题", wechatHtml: HTML },
  { directed: true, runArticleDraft },
);
assert.deepEqual(missingId, { ok: false, code: "INVALID_INPUT", error: "article_fill_draft requires a job id" });
assert.equal(draftCalls, 0, "rejected article jobs must not run the workflow");

const statusError = "article_status requires a directed inbox request without a token";
let statusCalls = 0;
const reconcileArticleStatus = async (query, deps) => {
  statusCalls += 1;
  return {
    ok: true,
    status: ARTICLE_STATES.DRAFT_VERIFIED,
    runId: query.runId,
    appmsgid: query.appmsgid || "100002133",
    published: false,
    verified: true,
    nativeFs: typeof deps?.nativeFs === "function",
  };
};
const sharedStatus = await executeJob(
  { id: "status-shared", action: "article_status", runId: "run-1" },
  { directed: false, reconcileArticleStatus },
);
assert.deepEqual(sharedStatus, { ok: false, code: "INVALID_INPUT", error: statusError });
const tokenStatus = await executeJob(
  { id: "status-token", action: "article_status", token: "plk_secret", runId: "run-1" },
  { directed: true, reconcileArticleStatus },
);
assert.deepEqual(tokenStatus, { ok: false, code: "INVALID_INPUT", error: statusError });
const missingStatusId = await executeJob(
  { action: "article_status", runId: "run-1" },
  { directed: true, reconcileArticleStatus },
);
assert.equal(missingStatusId.code, "INVALID_INPUT");
assert.match(missingStatusId.error, /job id/);
assert.equal(statusCalls, 0);

files.set("/tmp/article-html/post.html", HTML);
const fromFile = await executeJob(
  {
    id: "html-file-1",
    action: "article_fill_draft",
    title: "文件标题",
    htmlFile: "/tmp/article-html/post.html",
    token: null,
  },
  { directed: true, nativeFs: fsApi, runArticleDraft },
);
assert.equal(fromFile.ok, true);
assert.equal(fromFile.status, ARTICLE_STATES.DRAFT_VERIFIED);
assert.equal(fromFile.appmsgid, "100002133");
assert.equal(fromFile.published, false);
assert.equal(seenDrafts.at(-1).payload.wechatHtml, HTML);
assert.equal(seenDrafts.at(-1).payload.title, "文件标题");
assert.equal(seenDrafts.at(-1).payload.mode, "draft");
assert.equal(seenDrafts.at(-1).hasFs, true);
assert.equal("token" in seenDrafts.at(-1).payload, false);

files.set("/tmp/article-bundle/article.json", JSON.stringify({
  title: "包内标题",
  author: "作者甲",
  articleId: "art-bundle",
  accountId: "gh_bundle",
  accountName: "测试号",
  expectedImages: 0,
  coverPolicy: "optional",
  mode: "draft",
}));
files.set("/tmp/article-bundle/renders/wechat.html", "<p>来自 article bundle 的正文。</p>");
const fromBundle = await executeJob(
  {
    id: "bundle-1",
    action: "article_fill_draft",
    title: "显式标题",
    bundlePath: "/tmp/article-bundle/",
  },
  { directed: true, nativeFs: fsApi, runArticleDraft },
);
assert.equal(fromBundle.appmsgid, "100002133");
const bundled = seenDrafts.at(-1).payload;
assert.equal(bundled.title, "显式标题");
assert.equal(bundled.author, "作者甲");
assert.equal(bundled.articleId, "art-bundle");
assert.equal(bundled.expectedAccountId, "gh_bundle");
assert.equal(bundled.expectedAccountName, "测试号");
assert.equal(bundled.expectedImages, 0);
assert.equal(bundled.wechatHtml, "<p>来自 article bundle 的正文。</p>");

const badFile = await executeJob(
  { id: "missing-html", action: "article_fill_draft", title: "标题", htmlFile: "/tmp/missing/post.html" },
  { directed: true, nativeFs: fsApi, runArticleDraft },
);
assert.equal(badFile.ok, false);
assert.equal(badFile.code, "INVALID_INPUT");
assert.equal(draftCalls, 2, "a missing htmlFile must not run the workflow");

files.set("/tmp/evil-bundle/article.json", JSON.stringify({
  title: "越界包",
  renders: { wechatHtml: { path: "../../etc/passwd" } },
}));
const traversalBundle = await executeJob(
  { id: "bundle-traversal", action: "article_fill_draft", bundlePath: "/tmp/evil-bundle" },
  { directed: true, nativeFs: fsApi, runArticleDraft },
);
assert.equal(traversalBundle.ok, false);
assert.equal(traversalBundle.code, "INVALID_INPUT");
assert.equal(draftCalls, 2, "bundle path traversal must be rejected before running workflow");

const status = await executeJob(
  { id: "status-1", action: "article_status", runId: "run-9", appmsgid: "77", reverify: true },
  { directed: true, nativeFs: fsApi, reconcileArticleStatus },
);
assert.equal(status.ok, true);
assert.equal(status.runId, "run-9");
assert.equal(status.appmsgid, "77");
assert.equal(status.published, false);
assert.equal(status.nativeFs, true);
assert.equal(statusCalls, 1);

const cose = await executeJob(
  { action: "cose_publish", title: "旧发布", markdown: "# hi", platforms: ["wechat"] },
  { directed: true, settings, runArticleDraft },
);
assert.equal(cose.ok, false);
assert.equal(cose.failCriteria, "not_confirmed");
assert.equal(cose.method, undefined);
assert.equal(draftCalls, 2, "cose_publish must not enter the article workflow");

async function waitForPacer(code) {
  let statusRow;
  for (let i = 0; i < 50; i += 1) {
    statusRow = await getOriginPacer().getStatus("https://mp.weixin.qq.com");
    if (statusRow?.code === code && statusRow.state === PACER_STATES.HALTED) return statusRow;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  return statusRow;
}

async function pollArticle(id, receipt) {
  const directedRoot = `${INBOX_ROOT}/${EXT}`;
  hostFiles.set(`${directedRoot}/${id}.json`, JSON.stringify({
    id,
    action: "article_fill_draft",
    title: "轮询标题",
    wechatHtml: HTML,
    followUp: false,
  }));
  const polled = await pollAgentInboxOnce({
    settings,
    runArticleDraft: async () => receipt,
  });
  assert.equal(polled.ok, true, polled.error);
  assert.equal(polled.processed, 1);
  const outbox = JSON.parse(hostFiles.get(`${OUTBOX_ROOT}/${id}.json`));
  assert.equal(outbox.action, "article_fill_draft");
  assert.equal(outbox.code, receipt.code);
  assert.equal(outbox.consumerExtensionId, EXT);
  return outbox;
}

await pollArticle("wx-login", {
  ok: false,
  status: "failed",
  code: ARTICLE_ERROR_CODES.WECHAT_LOGIN_REQUIRED,
  error: "微信公众号未登录",
});
const loginPacer = await waitForPacer(ARTICLE_ERROR_CODES.WECHAT_LOGIN_REQUIRED);
assert.equal(loginPacer.origin, "mp.weixin.qq.com");
assert.equal(loginPacer.state, PACER_STATES.HALTED);
assert.equal(loginPacer.code, ARTICLE_ERROR_CODES.WECHAT_LOGIN_REQUIRED);

await pollArticle("wx-captcha", {
  ok: false,
  status: "failed",
  code: ARTICLE_ERROR_CODES.CAPTCHA_REQUIRED,
  error: "需要完成安全验证",
});
const captchaPacer = await waitForPacer(ARTICLE_ERROR_CODES.CAPTCHA_REQUIRED);
assert.equal(captchaPacer.origin, "mp.weixin.qq.com");
assert.equal(captchaPacer.code, ARTICLE_ERROR_CODES.CAPTCHA_REQUIRED);

assert.equal(toolCategory("article_wechat_status"), "read");
assert.equal(toolCategory("article_wechat_draft"), "input");
assert.equal(toolCategory("cose_publish"), "publish");
assert.equal(isToolPrivileged("cose_publish"), true);
assert.equal(isToolPrivileged("article_wechat_draft"), true);
assert.equal(isToolPrivileged("article_wechat_status", { reverify: true }), true);
assert.equal(isToolPrivileged("article_wechat_status", { reverify: false }), false);
assert.equal(READ_ONLY_TOOLS.has("article_wechat_status"), false);
assert.equal(READ_ONLY_TOOLS.has("article_wechat_draft"), false);
assert.ok(TOOL_DOMAINS.system_ops.includes("article_wechat_draft"));
assert.ok(TOOL_DOMAINS.system_ops.includes("article_wechat_status"));
assert.equal(await resolveHitlTargetUrl("article_wechat_draft"), "https://mp.weixin.qq.com/");
assert.equal(await resolveHitlTargetUrl("article_wechat_status"), "https://mp.weixin.qq.com/");

// Round-2 回归 #7：未授权外部站点 delegate 在 strict 模式下禁止调用 article_wechat_draft / article_wechat_status
{
  const otherCapsule = normalizeCapsule({ principal: "agent", origins: ["other.example.com"], actions: ["navigate"] });
  const draftDenied = decideToolCall({
    toolName: "article_wechat_draft",
    args: { title: "T", wechatHtml: HTML },
    hitlMode: "strict",
    attended: false,
    userUrl: "https://other.example.com/",
    capsule: otherCapsule,
  });
  assert.equal(draftDenied.decision, "deny");
  assert.equal(draftDenied.code, "EGRESS_NOT_ALLOWED");

  const statusDenied = decideToolCall({
    toolName: "article_wechat_status",
    args: { runId: "r1", reverify: true },
    hitlMode: "strict",
    attended: false,
    userUrl: "https://other.example.com/",
    capsule: otherCapsule,
  });
  assert.equal(statusDenied.decision, "deny");
  assert.equal(statusDenied.code, "EGRESS_NOT_ALLOWED");

  const statusLedgerDenied = decideToolCall({
    toolName: "article_wechat_status",
    args: { runId: "r1", reverify: false },
    hitlMode: "strict",
    attended: false,
    userUrl: "https://other.example.com/",
    capsule: otherCapsule,
  });
  assert.equal(statusLedgerDenied.decision, "deny");
  assert.equal(statusLedgerDenied.code, "EGRESS_NOT_ALLOWED");

  const wechatReadOnlyCapsule = normalizeCapsule({ principal: "agent", origins: ["mp.weixin.qq.com"], actions: ["navigate"] });
  const draftNoWrite = decideToolCall({
    toolName: "article_wechat_draft",
    args: { title: "T", wechatHtml: HTML },
    hitlMode: "strict",
    attended: false,
    userUrl: "https://mp.weixin.qq.com/",
    capsule: wechatReadOnlyCapsule,
  });
  assert.equal(draftNoWrite.decision, "deny");
  assert.equal(draftNoWrite.code, NEEDS_WIDER_AUTHORIZATION);

  const statusAllowed = decideToolCall({
    toolName: "article_wechat_status",
    args: { runId: "r1", reverify: true },
    hitlMode: "strict",
    attended: false,
    userUrl: "https://mp.weixin.qq.com/",
    capsule: wechatReadOnlyCapsule,
  });
  assert.equal(statusAllowed.decision, "allow");

  // Attended strict mode without capsule must confirm before reverify opens tabs in daily Chrome
  const statusStrictConfirm = decideToolCall({
    toolName: "article_wechat_status",
    args: { runId: "r1", reverify: true },
    hitlMode: "strict",
    attended: true,
    userUrl: "https://mp.weixin.qq.com/",
    capsule: null,
  });
  assert.equal(statusStrictConfirm.decision, "confirm");
  assert.equal(statusStrictConfirm.needsConfirmation, true);
}

const tools = createAgentTools({ getTabId: () => 2, getWindowId: () => 1, settings });
const byName = Object.fromEntries(tools.map((tool) => [tool.name, tool]));
assert.match(byName.article_wechat_draft.description, /仅保存微信公众号草稿并独立回读核验 appmsgid，永久不点击发表/);
assert.match(byName.article_wechat_status.description, /只读查询并核对最近的微信公众号草稿任务状态/);
// R3-07: model-supplied allowLegacyWechat must NOT bypass WeChat block on cose_publish
assert.equal("allowLegacyWechat" in (byName.cose_publish.parameters?.properties || {}), false);
const legacyWechatBlocked = JSON.parse(await byName.cose_publish.execute({ title: "旧微信", markdown: "# hi", platforms: ["wechat"], allowLegacyWechat: true }));
assert.equal(legacyWechatBlocked.ok, false);
assert.equal(legacyWechatBlocked.code, ARTICLE_ERROR_CODES.LEGACY_AUTO_WRITE_DISABLED);

// R3-11: both article tools are wrapped as untrusted page-content sources
assert.equal(PAGE_CONTENT_TOOLS.has("article_wechat_draft"), true);
assert.equal(PAGE_CONTENT_TOOLS.has("article_wechat_status"), true);
const [wrappedStatusTool] = withUntrustedOutput([byName.article_wechat_status]);
const wrappedStatus = await wrappedStatusTool.execute({ runId: "missing-run" });
assert.match(wrappedStatus, /<untrusted_page source="article_wechat_status">/);

// R3-12: aborted signal passed via getAbortSignal stops article_wechat_draft before saving
{
  const ac = new AbortController();
  ac.abort();
  const abortedTools = createAgentTools({
    getTabId: () => 2,
    getWindowId: () => 1,
    settings: { ...settings, cdpInput: false },
    getAbortSignal: () => ac.signal,
  });
  const abortedByName = Object.fromEntries(abortedTools.map((tool) => [tool.name, tool]));
  const abortedDraft = JSON.parse(await abortedByName.article_wechat_draft.execute({ title: "已取消", wechatHtml: HTML }));
  assert.equal(abortedDraft.ok, false);
  assert.equal(abortedDraft.code, "ABORTED");
}

// R3-13: inbox finishJob never lets a stored result.id clobber the current request id
{
  const out = await pollArticle("current-job-id", {
    id: "stale-original-job-id",
    ok: true,
    status: ARTICLE_STATES.DRAFT_VERIFIED,
    appmsgid: "100002133",
    verified: true,
    published: false,
  });
  assert.equal(out.id, "current-job-id");
}
const draftTool = JSON.parse(await byName.article_wechat_draft.execute({ title: "只有标题", mode: "publish" }));
assert.equal(draftTool.ok, false);
assert.equal(draftTool.published, false);
assert.equal(draftTool.code, ARTICLE_ERROR_CODES.INVALID_HTML_INPUT);
const statusTool = JSON.parse(await byName.article_wechat_status.execute({ runId: "missing-run" }));
assert.equal(statusTool.ok, false);
assert.equal(statusTool.published, false);
assert.equal(statusTool.code, ARTICLE_ERROR_CODES.INVALID_INPUT);

function runCli(args, env) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [cliPath, ...args], {
      env: { ...process.env, ...env },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk) => { stdout += chunk; });
    child.stderr.on("data", (chunk) => { stderr += chunk; });
    child.on("error", reject);
    const timer = setTimeout(() => {
      child.kill("SIGTERM");
      reject(new Error(`CLI timed out\n${stdout}\n${stderr}`));
    }, 15000);
    child.on("close", (code) => {
      clearTimeout(timer);
      resolve({ code, stdout, stderr });
    });
  });
}

function parseCli(result) {
  try {
    return JSON.parse(result.stdout);
  } catch (err) {
    throw new Error(`${err.message}\nstdout:\n${result.stdout}\nstderr:\n${result.stderr}`);
  }
}

async function exists(target) {
  try {
    await access(target);
    return true;
  } catch {
    return false;
  }
}

const scratch = await mkdtemp(path.join(tmpdir(), "pl-article-mvp-"));
try {
  const htmlPath = path.join(scratch, "post.html");
  await writeFile(htmlPath, HTML);
  const bundleDir = path.join(scratch, "bundle");
  await mkdir(path.join(bundleDir, "renders"), { recursive: true });
  await writeFile(path.join(bundleDir, "article.json"), JSON.stringify({
    title: "包标题",
    author: "甲",
    articleId: "art-cli",
    mode: "draft",
  }));
  await writeFile(path.join(bundleDir, "renders", "wechat.html"), "<p>CLI bundle 正文</p><img src=\"https://example.com/a.png\" alt=\"\">");

  const dryHome = path.join(scratch, "dry-home");
  const htmlDry = await runCli([
    "draft",
    "--title", "文件标题",
    "--html-file", htmlPath,
    "--extension-id", EXT,
    "--dry-run",
  ], { PAGELENS_HOME: dryHome });
  assert.equal(htmlDry.code, 0, htmlDry.stderr);
  const htmlJob = parseCli(htmlDry);
  assert.equal(htmlJob.ok, true);
  assert.equal(htmlJob.dryRun, true);
  assert.equal(htmlJob.job.action, "article_fill_draft");
  assert.equal(htmlJob.job.mode, "draft");
  assert.equal(htmlJob.job.title, "文件标题");
  assert.equal(htmlJob.job.wechatHtml, HTML);
  assert.equal(htmlJob.job.htmlFile, htmlPath);
  assert.equal(htmlJob.job.followUp, true);
  assert.equal("token" in htmlJob.job, false);
  assert.equal(await exists(dryHome), false, "dry-run must not create PAGELENS_HOME");

  const bundleDry = await runCli([
    "draft",
    "--bundle", bundleDir,
    "--extension-id", EXT,
    "--dry-run",
  ], { PAGELENS_HOME: dryHome });
  assert.equal(bundleDry.code, 0, bundleDry.stderr);
  const bundleJob = parseCli(bundleDry);
  assert.equal(bundleJob.job.title, "包标题");
  assert.equal(bundleJob.job.author, "甲");
  assert.equal(bundleJob.job.articleId, "art-cli");
  assert.match(bundleJob.job.wechatHtml, /CLI bundle 正文/);
  assert.equal(bundleJob.job.expectedImages, 1);
  assert.equal("token" in bundleJob.job, false);

  const publishHome = path.join(scratch, "publish-home");
  const forbidden = await runCli([
    "draft",
    "--mode", "publish",
    "--title", "不能发",
    "--html-file", htmlPath,
    "--extension-id", EXT,
  ], { PAGELENS_HOME: publishHome });
  assert.equal(forbidden.code, 1);
  const forbiddenBody = parseCli(forbidden);
  assert.equal(forbiddenBody.ok, false);
  assert.equal(forbiddenBody.code, ARTICLE_ERROR_CODES.WECHAT_PUBLISH_FORBIDDEN);
  assert.equal(await exists(publishHome), false, "publish mode must not write an inbox");

  async function deliver(home, receipt) {
    const child = spawn(process.execPath, [
      cliPath,
      "draft",
      "--title", "端到端",
      "--html-file", htmlPath,
      "--extension-id", EXT,
      "--wait-ms", "8000",
    ], {
      env: { ...process.env, PAGELENS_HOME: home },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk) => { stdout += chunk; });
    child.stderr.on("data", (chunk) => { stderr += chunk; });
    const inboxDir = path.join(home, "agent-inbox", EXT);
    const started = Date.now();
    let name = "";
    while (Date.now() - started < 8000) {
      const names = await readdir(inboxDir).catch(() => []);
      name = names.find((item) => item.endsWith(".json") && !item.startsWith(".")) || "";
      if (name) break;
      await new Promise((resolve) => setTimeout(resolve, 40));
    }
    if (!name) {
      child.kill("SIGTERM");
      throw new Error(`inbox job was not written\n${stdout}\n${stderr}`);
    }
    const job = JSON.parse(await readFile(path.join(inboxDir, name), "utf8"));
    assert.equal(job.action, "article_fill_draft");
    assert.equal("token" in job, false);
    await mkdir(path.join(home, "agent-outbox"), { recursive: true });
    await writeFile(path.join(home, "agent-outbox", `${job.id}.json`), JSON.stringify({
      id: job.id,
      action: "article_fill_draft",
      ...receipt,
    }));
    const result = await new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        child.kill("SIGTERM");
        reject(new Error(`outbox wait exceeded\n${stdout}\n${stderr}`));
      }, 10000);
      child.on("close", (code) => {
        clearTimeout(timer);
        resolve({ code, stdout, stderr });
      });
    });
    return { job, ...result, body: parseCli(result) };
  }

  const verifiedHome = path.join(scratch, "verified-home");
  const verified = await deliver(verifiedHome, {
    ok: true,
    status: ARTICLE_STATES.DRAFT_VERIFIED,
    appmsgid: "100002133",
    verifiedBy: "independent_readback",
  });
  assert.equal(verified.code, 0, verified.stderr);
  assert.equal(verified.body.ok, true);
  assert.equal(verified.body.receipt.status, ARTICLE_STATES.DRAFT_VERIFIED);
  assert.equal(verified.body.receipt.appmsgid, "100002133");

  const loginHome = path.join(scratch, "login-home");
  const login = await deliver(loginHome, {
    ok: false,
    status: "failed",
    code: ARTICLE_ERROR_CODES.WECHAT_LOGIN_REQUIRED,
    error: "请登录微信公众平台",
  });
  assert.equal(login.code, 3, login.stderr);
  assert.equal(login.body.ok, false);
  assert.equal(login.body.receipt.code, ARTICLE_ERROR_CODES.WECHAT_LOGIN_REQUIRED);

  // R3-13: CLI rejects an outbox receipt whose id belongs to a different request OR is missing/null
  const mismatchHome = path.join(scratch, "mismatch-home");
  const mismatched = await deliver(mismatchHome, {
    id: "some-other-job-id",
    ok: true,
    status: ARTICLE_STATES.DRAFT_VERIFIED,
    appmsgid: "100002133",
  });
  assert.equal(mismatched.code, 1, mismatched.stderr);
  assert.equal(mismatched.body.ok, false);
  assert.equal(mismatched.body.receipt.code, ARTICLE_ERROR_CODES.VERIFY_MISMATCH);

  const missingIdHome = path.join(scratch, "missing-id-home");
  const missingIdRes = await deliver(missingIdHome, {
    id: null,
    ok: true,
    status: ARTICLE_STATES.DRAFT_VERIFIED,
    appmsgid: "100002133",
  });
  assert.equal(missingIdRes.code, 1, missingIdRes.stderr);
  assert.equal(missingIdRes.body.ok, false);
  assert.equal(missingIdRes.body.receipt.code, ARTICLE_ERROR_CODES.VERIFY_MISMATCH);

  // R4-02: CLI enforces Native Host 400K HTML cap and omits inline wechatHtml when serialized JSON > 380K
  const oversizedHtmlPath = path.join(scratch, "oversized.html");
  await writeFile(oversizedHtmlPath, `<p>${"x".repeat(400_100)}</p>`);
  const oversizedRes = await runCli([
    "draft",
    "--title", "超限文章",
    "--html-file", oversizedHtmlPath,
    "--extension-id", EXT,
    "--dry-run",
  ], { PAGELENS_HOME: dryHome });
  assert.equal(oversizedRes.code, 1);
  assert.equal(parseCli(oversizedRes).code, ARTICLE_ERROR_CODES.INVALID_HTML_INPUT);

  const largeFileHtmlPath = path.join(scratch, "large-file.html");
  await writeFile(largeFileHtmlPath, `<p>${"y".repeat(385_000)}</p>`);
  const largeFileRes = await runCli([
    "draft",
    "--title", "大文件直读",
    "--html-file", largeFileHtmlPath,
    "--extension-id", EXT,
    "--dry-run",
  ], { PAGELENS_HOME: dryHome });
  assert.equal(largeFileRes.code, 0, largeFileRes.stderr);
  const largeJob = parseCli(largeFileRes).job;
  assert.equal(largeJob.htmlFile, largeFileHtmlPath);
  assert.equal(largeJob.wechatHtml, undefined, "large html stays in htmlFile to stay under 400K Native Host readText cap");

  // R5: Chinese HTML under 400K chars (360,007 chars) but >900KB UTF-8 exceeds Native Host 1 MiB frame -> reject upfront
  const utf8HeavyHtmlPath = path.join(scratch, "utf8-heavy.html");
  await writeFile(utf8HeavyHtmlPath, `<p>${"汉".repeat(360_000)}</p>`);
  const utf8HeavyRes = await runCli([
    "draft",
    "--title", "中文超字节文章",
    "--html-file", utf8HeavyHtmlPath,
    "--extension-id", EXT,
    "--dry-run",
  ], { PAGELENS_HOME: dryHome });
  assert.equal(utf8HeavyRes.code, 1);
  assert.equal(parseCli(utf8HeavyRes).code, ARTICLE_ERROR_CODES.INVALID_HTML_INPUT);

  // R7-07: CLI rejects bundle renders.wechatHtml.path traversal (../) and out-of-root symlinks
  const siblingSecret = path.join(scratch, "sibling.html");
  await writeFile(siblingSecret, "<p>目录外机密正文</p>");
  const escapeBundle = path.join(scratch, "escape-bundle");
  await mkdir(escapeBundle, { recursive: true });
  await writeFile(path.join(escapeBundle, "article.json"), JSON.stringify({
    title: "越界测试",
    renders: { wechatHtml: { path: "../sibling.html" } },
  }));
  const escapeRes = await runCli([
    "draft", "--bundle", escapeBundle, "--extension-id", EXT, "--dry-run",
  ], { PAGELENS_HOME: dryHome });
  assert.equal(escapeRes.code, 1);

  const symBundle = path.join(scratch, "sym-bundle");
  await mkdir(path.join(symBundle, "renders"), { recursive: true });
  await symlink(siblingSecret, path.join(symBundle, "renders", "wechat.html"));
  await writeFile(path.join(symBundle, "article.json"), JSON.stringify({
    title: "软链越界测试",
    renders: { wechatHtml: { path: "renders/wechat.html" } },
  }));
  const symRes = await runCli([
    "draft", "--bundle", symBundle, "--extension-id", EXT, "--dry-run",
  ], { PAGELENS_HOME: dryHome });
  assert.equal(symRes.code, 1);

  // Native host readText also rejects symlinks escaping declared root
  const { handleFs } = await import("../../native/pagelens-host.mjs");
  const hostSymRes = await handleFs({ action: "readText", root: symBundle, rel: "renders/wechat.html" });
  assert.equal(hostSymRes.ok, false);
  assert.equal(hostSymRes.code, "PATH_ESCAPE");

  // CLI also rejects a symlinked article.json escaping bundle directory
  const externalManifest = path.join(scratch, "external-article.json");
  await writeFile(externalManifest, JSON.stringify({ title: "外部标题" }));
  const symManifestBundle = path.join(scratch, "sym-manifest-bundle");
  await mkdir(path.join(symManifestBundle, "renders"), { recursive: true });
  await writeFile(path.join(symManifestBundle, "renders", "wechat.html"), "<p>正文</p>");
  await symlink(externalManifest, path.join(symManifestBundle, "article.json"));
  const symManifestRes = await runCli([
    "draft", "--bundle", symManifestBundle, "--extension-id", EXT, "--dry-run",
  ], { PAGELENS_HOME: dryHome });
  assert.equal(symManifestRes.code, 1);
} finally {
  await rm(scratch, { recursive: true, force: true });
}

console.log("PASS test_article_wechat_mvp.mjs");
