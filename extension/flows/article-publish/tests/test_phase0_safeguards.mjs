import assert from "node:assert/strict";
import { test } from "node:test";
import { classifyDoocsDialog, parseArgs, runDoocsPublish } from "../../../../tools/doocs-publish.mjs";
import { COMPANIONS, cosePublish, probeCompanions } from "../../../lib/agent/companions.js";
import {
  ARTICLE_CLI_EXIT_CODES,
  ARTICLE_ERROR_CODES,
  ARTICLE_LEDGER_STORAGE_KEY,
  ARTICLE_STATES,
  BLOCKING_REPLAY_STATES,
  WECHAT_MAX_DIGEST_CODEPOINTS,
  WECHAT_MAX_PAYLOAD_CHARS,
} from "../contracts.js";
import { createArticleLedger } from "../ledger.js";
import {
  buildWechatDraftEditUrl,
  buildWechatDraftListUrl,
  buildWechatNewDraftUrl,
  extractAppMsgId,
  extractWechatToken,
  isWechatDraftEditorUrl,
  isWechatLoginUrl,
  isWechatOriginUrl,
  redactWechatTokens,
  stripWechatTokenFromUrl,
} from "../routes.js";
import {
  computeArticleFingerprint,
  detectRawMarkdownInHtml,
  stripHtmlToText,
  validateWechatDraftInput,
} from "../schema.js";
import { createTabOwnership } from "../tab-ownership.js";

function memoryStorage() {
  const bag = new Map();
  return {
    async get(key) {
      return bag.has(key) ? structuredClone(bag.get(key)) : undefined;
    },
    async set(key, value) {
      bag.set(key, structuredClone(value));
    },
    dump() {
      return bag;
    },
  };
}

test("parseArgs reads flags without requiring a value", () => {
  const args = parseArgs(["--platforms", "微信公众号,知乎", "--confirm", "--wait", "20", "--open-dialog"]);
  assert.equal(args.platforms, "微信公众号,知乎");
  assert.equal(args.confirm, true);
  assert.equal(args.wait, "20");
  assert.equal(args["open-dialog"], true);
});

test("classifyDoocsDialog keeps a closed dialog from being treated as a selection", () => {
  assert.deepEqual(classifyDoocsDialog({ open: false, checkCount: 3, text: "微信公众号" }), {
    kind: "closed",
    canSelect: false,
  });
});

test("classifyDoocsDialog treats the 2026-12-03 syncing dialog as not selectable", () => {
  for (const text of ["正在提交发布任务", "同步中，请稍候", "已提交，查看草稿"]) {
    const gate = classifyDoocsDialog({ open: true, checkCount: 4, text });
    assert.equal(gate.kind, "sync_in_progress");
    assert.equal(gate.canSelect, false);
    assert.equal(gate.code, ARTICLE_ERROR_CODES.DIALOG_ALREADY_SYNCING);
    assert.equal(gate.state, ARTICLE_STATES.NEEDS_REVIEW);
  }
  const empty = classifyDoocsDialog({ open: true, checkCount: 0, text: "" });
  assert.equal(empty.kind, "sync_in_progress");
  assert.equal(empty.canSelect, false);
  const selection = classifyDoocsDialog({ open: true, checkCount: 2, text: "微信公众号\n知乎" });
  assert.deepEqual(selection, { kind: "selection", canSelect: true });
});

test("a syncing dialog aborts before set_checks even when --confirm is set", async () => {
  const calls = [];
  const code = await runDoocsPublish(parseArgs(["--platforms", "知乎,B站", "--confirm"]), {
    sleep: async () => {},
    write(line) {
      calls.push({ write: line });
    },
    async bridgeCall(tool, args) {
      calls.push({ tool, args });
      if (tool === "list_tabs") return [{ id: 9, url: "http://localhost:8080/doocs" }];
      if (tool === "run_js") {
        return { result: { open: true, checkCount: 0, text: "提交发布任务\n同步中\n查看草稿" } };
      }
      if (tool === "set_checks" || tool === "trusted_click") {
        throw new Error(`${tool} must not run while the dialog is syncing`);
      }
      return {};
    },
  });
  assert.notEqual(code, 0);
  assert.equal(calls.some((call) => call.tool === "set_checks"), false);
  assert.equal(calls.some((call) => call.tool === "trusted_click"), false);
  const body = JSON.parse(calls.find((call) => call.write).write);
  assert.equal(body.ok, false);
  assert.equal(body.state, ARTICLE_STATES.NEEDS_REVIEW);
  assert.equal(body.code, ARTICLE_ERROR_CODES.DIALOG_ALREADY_SYNCING);
});

test("dry-run does not click 发布 when the dialog is closed", async () => {
  const tools = [];
  const code = await runDoocsPublish(parseArgs(["--platforms", "知乎"]), {
    sleep: async () => {},
    write() {},
    async bridgeCall(tool) {
      tools.push(tool);
      if (tool === "list_tabs") return [{ id: 3, url: "http://localhost:8080/" }];
      if (tool === "run_js") return { result: { open: false, checkCount: 0, text: "" } };
      throw new Error(`unexpected ${tool}`);
    },
  });
  assert.equal(code, 0);
  assert.deepEqual(tools, ["list_tabs", "run_js"]);
});

test("--open-dialog clicks 发布 and may select; it still does not click 确定", async () => {
  const clicks = [];
  let reads = 0;
  const code = await runDoocsPublish(parseArgs(["--platforms", "微信公众号,知乎", "--open-dialog"]), {
    sleep: async () => {},
    write() {},
    async bridgeCall(tool, args) {
      if (tool === "trusted_click") clicks.push(args.text);
      if (tool === "list_tabs") return [{ id: 3, url: "http://localhost:8080/editor" }];
      if (tool === "run_js") {
        reads += 1;
        if (reads === 1) return { result: { open: false, checkCount: 0, text: "" } };
        return { result: { open: true, checkCount: 2, text: "微信公众号\n知乎" } };
      }
      if (tool === "set_checks") {
        return {
          items: [
            { label: "微信公众号", checked: true },
            { label: "知乎", checked: true },
            { label: "全选", checked: false },
          ],
        };
      }
      return {};
    },
  });
  assert.equal(code, 0);
  assert.deepEqual(clicks, ["发布"]);
});

test("COMPANIONS and probeCompanions stay compatible", () => {
  assert.equal(COMPANIONS.length, 2);
  assert.equal(probeCompanions().automa, false);
  assert.equal(probeCompanions().cose, false);
});

test("cosePublish disable switch refuses the legacy auto-write bridge", async () => {
  let called = false;
  globalThis.$cose = { async getAccounts() { return []; }, addTask() { called = true; } };
  try {
    const refused = await cosePublish({
      disableLegacyAutoWrite: true,
      title: "T",
      markdown: "body",
      platforms: ["wechat"],
    });
    assert.equal(called, false);
    assert.equal(refused.ok, false);
    assert.equal(refused.code, ARTICLE_ERROR_CODES.LEGACY_AUTO_WRITE_DISABLED);
    assert.equal(refused.state, ARTICLE_STATES.NEEDS_REVIEW);
    assert.equal(refused.error, "旧 $cose.addTask 页面桥已退出自动写入，请改用 article_fill_draft 工作流。");
  } finally {
    globalThis.$cose = null;
  }
});

test("approved cosePublish still returns ok and platforms, plus an honest unverified warning", async () => {
  globalThis.$cose = {
    async getAccounts() {
      return [{ uid: "wechat", title: "微信公众号", loggedIn: true }];
    },
    addTask(_task, _extra, done) {
      done();
    },
  };
  try {
    const result = await cosePublish({ title: "T", markdown: "# hi", platforms: ["wechat"] });
    assert.equal(result.ok, true);
    assert.deepEqual(result.platforms, ["wechat"]);
    assert.equal(result.verified, false);
    assert.equal(result.state, ARTICLE_STATES.NEEDS_REVIEW);
    assert.equal(result.legacyBridge, true);
    assert.equal(result.warning, "旧 $cose.addTask 回调仅表示任务已派发，不代表草稿保存或发表已核验");
  } finally {
    globalThis.$cose = null;
  }
});

test("validateWechatDraftInput rejects publish mode and accepts draft by default", async () => {
  const published = await validateWechatDraftInput({
    mode: "publish",
    title: "标题",
    wechatHtml: "<p>正文</p>",
  });
  assert.equal(published.ok, false);
  assert.equal(published.code, ARTICLE_ERROR_CODES.WECHAT_PUBLISH_FORBIDDEN);
  assert.equal(published.error, "微信公众号工作流永久仅允许草稿模式，禁止自动发表。");

  const drafted = await validateWechatDraftInput({ title: "标题", wechatHtml: "<p>你好，世界</p>" });
  assert.equal(drafted.ok, true);
  assert.equal(drafted.normalized.mode, "draft");
  assert.equal(drafted.normalized.title, "标题");
  assert.equal(drafted.normalized.articleId, "标题");
  assert.equal(drafted.normalized.plainText, "你好，世界");
  assert.equal(drafted.normalized.coverPolicy, "optional");
  assert.equal(drafted.normalized.minBodyChars, 4);
  assert.match(drafted.normalized.fingerprint, /^[0-9a-f]{64}$/);
});

test("validateWechatDraftInput rejects raw markdown, style, script, and javascript URLs", async () => {
  const heading = await validateWechatDraftInput({ title: "T", wechatHtml: "# 标题\n\n正文" });
  assert.equal(heading.ok, false);
  assert.equal(heading.code, ARTICLE_ERROR_CODES.INVALID_HTML_INPUT);
  assert.equal(detectRawMarkdownInHtml("# 标题").detected, true);

  const table = await validateWechatDraftInput({ title: "T", wechatHtml: "<p>ok</p>\n| --- |\n| a |" });
  assert.equal(table.ok, false);
  assert.equal(table.code, ARTICLE_ERROR_CODES.INVALID_HTML_INPUT);

  const style = await validateWechatDraftInput({ title: "T", wechatHtml: "<p>ok</p><STYLE>p{}</STYLE>" });
  assert.equal(style.code, ARTICLE_ERROR_CODES.INVALID_HTML_INPUT);
  const script = await validateWechatDraftInput({ title: "T", wechatHtml: "<script>alert(1)</script><p>ok</p>" });
  assert.equal(script.code, ARTICLE_ERROR_CODES.INVALID_HTML_INPUT);
  const jsUrl = await validateWechatDraftInput({ title: "T", wechatHtml: '<p><a href="javascript:alert(1)">x</a></p>' });
  assert.equal(jsUrl.code, ARTICLE_ERROR_CODES.INVALID_HTML_INPUT);

  const fallback = await validateWechatDraftInput({ title: "T", html: "<p>来自 html 字段</p><img src='a.png'>" });
  assert.equal(fallback.ok, true);
  assert.equal(fallback.normalized.wechatHtml, "<p>来自 html 字段</p><img src='a.png'>");
  assert.equal(fallback.normalized.expectedImages, 1);

  const noFallback = await validateWechatDraftInput({
    title: "T",
    wechatHtml: "# 仍然是 markdown",
    html: "<p>不能用这份顶上坏的 wechatHtml</p>",
  });
  assert.equal(noFallback.ok, false);
  assert.equal(stripHtmlToText("<p>你好</p>"), "你好");
});

test("digest truncation is code-point safe and records a warning", async () => {
  const digest = `${"字".repeat(119)}😀尾`;
  const result = await validateWechatDraftInput({
    title: "T",
    wechatHtml: "<p>正文</p>",
    digest,
    author: "作者",
    expectedAccountId: "gh_1",
    expectedAccountName: "公众号",
    coverPolicy: "required",
    minBodyChars: 12,
    expectedImages: 0,
  });
  assert.equal(result.ok, true);
  assert.equal([...result.normalized.digest].length, WECHAT_MAX_DIGEST_CODEPOINTS);
  assert.equal(result.normalized.digest, `${"字".repeat(119)}😀`);
  assert.equal(JSON.parse(JSON.stringify(result.normalized)).digest, result.normalized.digest);
  assert.ok(result.warnings.length >= 1);
  assert.equal(result.normalized.author, "作者");
  assert.equal(result.normalized.coverPolicy, "required");
  assert.equal(result.normalized.minBodyChars, 12);
  assert.equal(result.normalized.expectedImages, 0);

  const quiet = await validateWechatDraftInput({
    title: "T",
    wechatHtml: "<p>正文</p>",
    digest,
    strictDigest: false,
  });
  assert.equal(quiet.warnings.length, 0);
  assert.equal([...quiet.normalized.digest].length, 120);

  const again = await computeArticleFingerprint(result.normalized);
  assert.equal(again, result.normalized.fingerprint);
  const changed = await validateWechatDraftInput({ title: "另一篇", wechatHtml: "<p>正文</p>" });
  assert.notEqual(changed.normalized.fingerprint, result.normalized.fingerprint);
});

test("wechatHtml over the payload cap is rejected", async () => {
  const huge = `<p>${"a".repeat(WECHAT_MAX_PAYLOAD_CHARS)}</p>`;
  const result = await validateWechatDraftInput({ title: "T", wechatHtml: huge });
  assert.equal(result.ok, false);
  assert.equal(result.code, ARTICLE_ERROR_CODES.INVALID_HTML_INPUT);
});

test("missing title is rejected and routes build the WeChat draft URLs", async () => {
  const missing = await validateWechatDraftInput({ wechatHtml: "<p>x</p>" });
  assert.equal(missing.ok, false);
  assert.equal(missing.code, ARTICLE_ERROR_CODES.INVALID_INPUT);

  assert.equal(isWechatOriginUrl("https://mp.weixin.qq.com/cgi-bin/home?token=1"), true);
  assert.equal(isWechatOriginUrl("https://evil.example/?next=https://mp.weixin.qq.com"), false);
  assert.equal(isWechatOriginUrl("http://mp.weixin.qq.com/"), false);
  assert.equal(isWechatLoginUrl("https://mp.weixin.qq.com/"), true);
  assert.equal(isWechatLoginUrl("https://mp.weixin.qq.com/cgi-bin/loginpage"), true);
  assert.equal(isWechatLoginUrl("https://mp.weixin.qq.com/cgi-bin/home?t=home/index&token=123"), false);

  const editor = buildWechatNewDraftUrl("9988");
  assert.equal(editor, "https://mp.weixin.qq.com/cgi-bin/appmsg?t=media/appmsg_edit_v2&action=edit&isNew=1&type=10&token=9988&lang=zh_CN");
  assert.equal(isWechatDraftEditorUrl(editor), true);
  assert.equal(extractWechatToken(editor), "9988");
  assert.equal(isWechatDraftEditorUrl("https://mp.weixin.qq.com/cgi-bin/appmsg?t=media&type=77"), true);

  const list = buildWechatDraftListUrl("9988", { begin: 10, count: 5 });
  assert.equal(list, "https://mp.weixin.qq.com/cgi-bin/appmsg?begin=10&count=5&type=77&action=list_card&token=9988&lang=zh_CN");
  assert.equal(isWechatDraftEditorUrl(list), false);
  assert.equal(buildWechatDraftListUrl("9988"), "https://mp.weixin.qq.com/cgi-bin/appmsg?begin=0&count=10&type=77&action=list_card&token=9988&lang=zh_CN");

  const edit = buildWechatDraftEditUrl("9988", "4455");
  assert.equal(extractAppMsgId(edit), "4455");
  assert.equal(isWechatDraftEditorUrl(edit), true);
  assert.equal(extractAppMsgId("https://example.com/?appmsgid=1"), "");
  assert.equal(extractWechatToken("https://mp.weixin.qq.com/cgi-bin/home"), "");
});

test("ledger blocks replay, keeps 100 runs, and marks crashed accepted runs interrupted", async () => {
  const storage = memoryStorage();
  const ledger = createArticleLedger({ storage });
  await ledger.upsertRun({
    runId: "run-accepted",
    articleId: "文章",
    accountId: "gh_1",
    status: ARTICLE_STATES.ACCEPTED,
    idempotencyKey: "key-1",
  });
  await ledger.upsertRun({
    runId: "run-done",
    articleId: "已写完",
    accountId: "gh_1",
    status: ARTICLE_STATES.ACCEPTED,
    completedAt: 5,
    idempotencyKey: "key-done",
  });
  await ledger.upsertRun({
    runId: "run-verified",
    articleId: "文章",
    accountId: "gh_1",
    status: ARTICLE_STATES.DRAFT_VERIFIED,
    idempotencyKey: "key-verified",
  });

  const blocking = await ledger.findActiveOrUnconfirmed("文章", "gh_1");
  assert.equal(blocking.runId, "run-accepted");
  assert.equal(BLOCKING_REPLAY_STATES.has(blocking.status), true);
  assert.equal((await ledger.findByIdempotencyKey("key-1")).runId, "run-accepted");
  const byKey = await ledger.findByIdempotencyKey("key-verified");
  assert.equal(byKey.runId, "run-verified");
  assert.equal(await ledger.findActiveOrUnconfirmed("另一篇", "gh_1"), null);
  assert.equal(await ledger.findActiveOrUnconfirmed("文章", "gh_other"), null);

  const booted = await ledger.markInterruptedOnBoot(1700000000000);
  assert.equal(booted.interrupted, 1);
  assert.equal(booted.runs[0].runId, "run-accepted");
  const crashed = await ledger.getRun("run-accepted");
  assert.equal(crashed.status, ARTICLE_STATES.INTERRUPTED);
  assert.equal(crashed.interruptedAt, 1700000000000);
  assert.equal((await ledger.getRun("run-done")).status, ARTICLE_STATES.ACCEPTED);
  const stillBlocking = await ledger.findActiveOrUnconfirmed("文章", "gh_1");
  assert.equal(stillBlocking.status, ARTICLE_STATES.INTERRUPTED);

  for (const status of [
    ARTICLE_STATES.EDITOR_READY,
    ARTICLE_STATES.NEEDS_REVIEW,
    ARTICLE_STATES.PUBLISH_UNCONFIRMED,
  ]) {
    await ledger.upsertRun({
      runId: `run-${status}`,
      articleId: "待确认",
      expectedAccountId: "gh_2",
      status,
    });
    const found = await ledger.findActiveOrUnconfirmed("待确认", "gh_2");
    assert.equal(found.status, status);
  }
  await ledger.upsertRun({
    runId: "run-failed",
    articleId: "失败篇",
    accountId: "gh_2",
    status: ARTICLE_STATES.FAILED,
  });
  assert.equal(await ledger.findActiveOrUnconfirmed("失败篇", "gh_2"), null);

  const many = createArticleLedger({ storage: memoryStorage() });
  for (let i = 0; i < 105; i += 1) {
    await many.upsertRun({ runId: `n-${i}`, articleId: "bulk", accountId: "gh", status: ARTICLE_STATES.FAILED });
  }
  const loaded = await many.load();
  assert.equal(loaded.runs.length, 100);
  assert.equal(loaded.runs[0].runId, "n-5");
  assert.equal(loaded.runs.at(-1).runId, "n-104");
  const recent = await many.listRecent(2);
  assert.deepEqual(recent.map((record) => record.runId), ["n-104", "n-103"]);
  assert.equal(storage.dump().has(ARTICLE_LEDGER_STORAGE_KEY), true);
});

test("empty tab ownership closes nothing and never scans Chrome tabs", async () => {
  const chromeApi = {
    tabs: {
      query() {
        throw new Error("must not scan daily Chrome tabs");
      },
      remove() {
        throw new Error("must not close any tab");
      },
    },
  };
  const ownership = createTabOwnership({ chromeApi });
  const cleaned = await ownership.cleanupOwnedTabs();
  assert.deepEqual(cleaned, { closed: [], results: [] });
  assert.equal(ownership.isOwned(1), false);
});

test("cleanup closes only owned verify and probe tabs", async () => {
  const removed = [];
  let scans = 0;
  const chromeApi = {
    tabs: {
      query() {
        scans += 1;
        return [{ id: 999, url: "https://mail.google.com/" }];
      },
      async remove(tabId) {
        removed.push(tabId);
        if (tabId === 4) {
          const error = new Error("No tab with id: 4");
          error.code = "TAB_NOT_FOUND";
          throw error;
        }
      },
    },
  };
  const ownership = createTabOwnership({
    chromeApi,
    isProtectedTab(tabId) {
      return tabId === 5;
    },
  });
  ownership.registerTab(1, "editor", { url: "https://mp.weixin.qq.com/editor" });
  ownership.registerTab(2, "verify");
  ownership.registerTab(3, "account_probe");
  ownership.registerTab(4, "verify");
  ownership.registerTab(5, "verify", { savedGroup: true });
  ownership.registerTab(6, "verify");
  assert.equal(ownership.isOwned(2), true);
  assert.equal(ownership.isOwned(999), false);
  assert.equal(ownership.getOwnedTabs().length, 6);

  const cleaned = await ownership.cleanupOwnedTabs({ forceKeepTabIds: [6] });
  assert.equal(scans, 0);
  assert.deepEqual(removed, [2, 3, 4]);
  const outcome = Object.fromEntries(cleaned.results.map((item) => [item.tabId, item.outcome]));
  assert.equal(outcome[1], "kept_for_review");
  assert.equal(cleaned.results.find((item) => item.tabId === 1).role, "editor");
  assert.equal(outcome[2], "closed");
  assert.equal(outcome[3], "closed");
  assert.equal(outcome[4], "already_closed");
  assert.equal(outcome[5], "skipped_protected");
  assert.equal(outcome[6], "kept");
  assert.equal(removed.includes(999), false);
  assert.equal(removed.includes(1), false);
  assert.equal(removed.includes(5), false);
  assert.equal(ownership.isOwned(2), false);
  assert.equal(ownership.isOwned(1), true);
});

test("cosePublish serializes cleanly for MAIN-world executeScript with zero outer closures", async () => {
  const isolated = new Function(`return (${cosePublish.toString()});`)();
  const disabled = await isolated({ disableLegacyAutoWrite: true });
  assert.equal(disabled.ok, false);
  assert.equal(disabled.code, ARTICLE_ERROR_CODES.LEGACY_AUTO_WRITE_DISABLED);
  assert.equal(disabled.state, ARTICLE_STATES.NEEDS_REVIEW);
});

test("doocs-publish --confirm exits NEEDS_REVIEW and never reports verified success without readback", async () => {
  const lines = [];
  const code = await runDoocsPublish(
    { platforms: "知乎", confirm: true, wait: "0" },
    {
      write: (line) => lines.push(line),
      sleep: async () => {},
      bridgeCall: async (tool) => {
        if (tool === "list_tabs") return [{ id: 10, url: "http://localhost:8080/" }];
        if (tool === "run_js") return { result: { open: true, checkCount: 2, text: "知乎" } };
        if (tool === "set_checks") return { items: [{ label: "知乎", checked: true }] };
        if (tool === "trusted_click") return { ok: true };
        throw new Error(`unexpected tool: ${tool}`);
      },
    },
  );
  assert.equal(code, ARTICLE_CLI_EXIT_CODES.NEEDS_REVIEW);
  const out = JSON.parse(lines.at(-1));
  assert.equal(out.ok, false);
  assert.equal(out.verified, false);
  assert.equal(out.state, ARTICLE_STATES.NEEDS_REVIEW);
  assert.equal(out.confirmed, true);
  assert.equal(out.legacyBridge, true);
});

test("Round-2 回归 #6：doocs-publish --confirm 拒绝微信旧桥且在点击确定前复检同步中状态", async () => {
  const blockedCalls = [];
  const blockedLines = [];
  const blockedCode = await runDoocsPublish(
    parseArgs(["--platforms", "微信公众号,知乎", "--confirm"]),
    {
      write: (line) => blockedLines.push(line),
      sleep: async () => {},
      bridgeCall: async (tool) => {
        blockedCalls.push(tool);
        return {};
      },
    },
  );
  assert.equal(blockedCode, ARTICLE_CLI_EXIT_CODES.FAILED);
  assert.deepEqual(blockedCalls, []);
  const blockedOut = JSON.parse(blockedLines.at(-1));
  assert.equal(blockedOut.ok, false);
  assert.equal(blockedOut.code, ARTICLE_ERROR_CODES.LEGACY_AUTO_WRITE_DISABLED);

  const raceCalls = [];
  const raceLines = [];
  let dialogReads = 0;
  const raceCode = await runDoocsPublish(
    parseArgs(["--platforms", "知乎", "--confirm"]),
    {
      write: (line) => raceLines.push(line),
      sleep: async () => {},
      bridgeCall: async (tool, args) => {
        raceCalls.push({ tool, args });
        if (tool === "list_tabs") return [{ id: 12, url: "http://localhost:8080/" }];
        if (tool === "run_js") {
          dialogReads += 1;
          if (dialogReads === 1) return { result: { open: true, checkCount: 2, text: "知乎\nB站" } };
          return { result: { open: true, checkCount: 0, text: "同步中，请稍候" } };
        }
        if (tool === "set_checks") return { items: [{ label: "知乎", checked: true }] };
        if (tool === "trusted_click") throw new Error("对话框在勾选后进入同步中，绝不允许点击确定");
        return {};
      },
    },
  );
  assert.equal(raceCode, ARTICLE_CLI_EXIT_CODES.NEEDS_REVIEW);
  assert.equal(raceCalls.some((c) => c.tool === "trusted_click"), false);
  const raceOut = JSON.parse(raceLines.at(-1));
  assert.equal(raceOut.ok, false);
  assert.equal(raceOut.code, ARTICLE_ERROR_CODES.DIALOG_ALREADY_SYNCING);
});

test("Round-2 回归 #5：cleanupOwnedTabs 实时校验 groupId / pinned / active / URL 漂移", async () => {
  const listUrl = buildWechatDraftListUrl("123456");
  const detailUrl = buildWechatDraftEditUrl("123456", "9001");
  const liveTabs = new Map([
    [10, { id: 10, url: listUrl, active: false, groupId: -1, pinned: false }],
    [11, { id: 11, url: detailUrl, active: false, groupId: -1, pinned: false }],
    [12, { id: 12, url: listUrl, active: false, groupId: 7, pinned: false }],
    [13, { id: 13, url: listUrl, active: true, groupId: -1, pinned: false }],
    [14, { id: 14, url: listUrl, active: false, groupId: -1, pinned: true }],
    [15, { id: 15, url: "https://mail.google.com/mail/u/0/", active: false, groupId: -1, pinned: false }],
    [16, { id: 16, url: buildWechatDraftEditUrl("123456", "9999"), active: false, groupId: -1, pinned: false }],
    [17, { id: 17, url: buildWechatNewDraftUrl("123456"), active: false, groupId: -1, pinned: false }],
  ]);
  const removed = [];
  const chromeApi = {
    tabs: {
      query() {
        throw new Error("must not scan daily Chrome tabs");
      },
      async get(id) {
        return { ...liveTabs.get(id) };
      },
      async remove(id) {
        removed.push(id);
        liveTabs.delete(id);
      },
    },
  };
  const ownership = createTabOwnership({ chromeApi });
  ownership.registerTab(10, "verify", { purpose: "draft_list", expectedUrl: listUrl });
  ownership.registerTab(11, "verify", { purpose: "draft_detail", expectedUrl: detailUrl });
  ownership.registerTab(12, "verify", { purpose: "draft_list", expectedUrl: listUrl });
  ownership.registerTab(13, "verify", { purpose: "draft_list", expectedUrl: listUrl });
  ownership.registerTab(14, "verify", { purpose: "draft_list", expectedUrl: listUrl });
  ownership.registerTab(15, "verify", { purpose: "draft_list", expectedUrl: listUrl });
  ownership.registerTab(16, "verify", { purpose: "draft_detail", expectedUrl: detailUrl });
  ownership.registerTab(17, "verify", { purpose: "draft_detail", expectedUrl: detailUrl });

  const cleaned = await ownership.cleanupOwnedTabs();
  assert.deepEqual(removed, [10, 11]);
  const outcome = Object.fromEntries(cleaned.results.map((item) => [item.tabId, item.outcome]));
  assert.equal(outcome[10], "closed");
  assert.equal(outcome[11], "closed");
  assert.equal(outcome[12], "skipped_grouped");
  assert.equal(outcome[13], "skipped_active");
  assert.equal(outcome[14], "skipped_pinned");
  assert.equal(outcome[15], "skipped_navigated");
  assert.equal(outcome[16], "skipped_navigated");
  assert.equal(outcome[17], "skipped_navigated");
});

test("Round-3 回归 #R3-08：cleanupOwnedTabs 保护含 pendingUrl 外跳的核验标签页", async () => {
  const listUrl = buildWechatDraftListUrl("123456");
  const liveTabs = new Map([
    [30, { id: 30, url: listUrl, pendingUrl: "https://mail.google.com/mail/u/0/", active: false, groupId: -1, pinned: false }],
    [31, { id: 31, url: listUrl, pendingUrl: buildWechatNewDraftUrl("123456"), active: false, groupId: -1, pinned: false }],
  ]);
  const removed = [];
  const ownership = createTabOwnership({
    chromeApi: {
      tabs: {
        async get(id) { return { ...liveTabs.get(id) }; },
        async remove(id) { removed.push(id); },
      },
    },
  });
  ownership.registerTab(30, "verify", { purpose: "draft_list", expectedUrl: listUrl });
  ownership.registerTab(31, "verify", { purpose: "draft_list", expectedUrl: listUrl });
  const cleaned = await ownership.cleanupOwnedTabs();
  assert.deepEqual(removed, []);
  assert.equal(cleaned.results.every((r) => r.outcome === "skipped_navigated"), true);
});

test("Round-3 回归 #R3-06：doocs-publish 拦截前缀命中微信公众号并严格限定对话框内确定按钮", async () => {
  const clicks = [];
  const lines = [];
  const prefixCode = await runDoocsPublish(
    parseArgs(["--platforms", "微", "--confirm"]),
    {
      write: (line) => lines.push(line),
      sleep: async () => {},
      bridgeCall: async (tool, args) => {
        if (tool === "trusted_click") clicks.push(args);
        if (tool === "list_tabs") return [{ id: 15, url: "http://localhost:8080/" }];
        if (tool === "run_js") return { result: { open: true, checkCount: 2, text: "微信公众号\n知乎", checkedLabels: ["微信公众号"], confirmFound: true } };
        if (tool === "set_checks") return { items: [{ label: "微信公众号", checked: true }] };
        return {};
      },
    },
  );
  assert.equal(prefixCode, ARTICLE_CLI_EXIT_CODES.FAILED);
  assert.deepEqual(clicks, []);
  const prefixOut = JSON.parse(lines.at(-1));
  assert.equal(prefixOut.code, ARTICLE_ERROR_CODES.LEGACY_AUTO_WRITE_DISABLED);

  // Confirm button click must use dialog-scoped selector, never bare page-wide text: "确定"
  const scopedClicks = [];
  const scopedCode = await runDoocsPublish(
    { platforms: "知乎", confirm: true, wait: "0" },
    {
      write: () => {},
      sleep: async () => {},
      bridgeCall: async (tool, args) => {
        if (tool === "trusted_click") scopedClicks.push(args);
        if (tool === "list_tabs") return [{ id: 16, url: "http://localhost:8080/" }];
        if (tool === "run_js") return { result: { open: true, checkCount: 1, text: "知乎", checkedLabels: ["知乎"], confirmFound: true } };
        if (tool === "set_checks") return { items: [{ label: "知乎", checked: true }] };
        return {};
      },
    },
  );
  assert.equal(scopedCode, ARTICLE_CLI_EXIT_CODES.NEEDS_REVIEW);
  assert.equal(scopedClicks.length, 1);
  assert.equal(scopedClicks[0].text, undefined);
  assert.match(String(scopedClicks[0].selector || ""), /data-pagelens-doocs-confirm/);
});

test("Round-3 回归 #R3-09：带开头 H1 标题的文章在生成 bodyAnchors 时与驱动 stripLeadingHeading 对齐，纯标题空正文被拒", async () => {
  const res = await validateWechatDraftInput({
    title: "文章主标题",
    wechatHtml: "<h1>文章主标题</h1><p>正文核心第一段落内容足够长用来生成首段锚点，中间核心分析段落，结尾总结部分。</p>",
  });
  assert.equal(res.ok, true);
  assert.equal(res.normalized.bodyAnchors.some((a) => a.includes("文章主标题")), false);
  assert.equal(res.normalized.bodyAnchors.some((a) => a.includes("正文核心第一段落")), true);

  const headingOnly = await validateWechatDraftInput({
    title: "文章主标题",
    wechatHtml: "<h1>文章主标题</h1>",
  });
  assert.equal(headingOnly.ok, false);
  assert.equal(headingOnly.code, ARTICLE_ERROR_CODES.INVALID_HTML_INPUT);
});

test("Round-4 回归 #R3-01/#R3-07/#R3-08：台账裁剪保留未确认记录、不透明 UID 微信账号被拦截、同路径不同 type 的 pendingUrl 被保护", async () => {
  // R3-01: Ledger trim never evicts blocking/interrupted runs after 100 later appends
  const ledger = createArticleLedger({ storage: memoryStorage() });
  await ledger.upsertRun({
    runId: "keep-interrupted",
    articleId: "important-article",
    accountId: "gh_1",
    status: ARTICLE_STATES.INTERRUPTED,
  });
  for (let i = 0; i < 105; i += 1) {
    await ledger.upsertRun({
      runId: `bulk-${i}`,
      articleId: `bulk-${i}`,
      accountId: "gh_1",
      status: ARTICLE_STATES.FAILED,
    });
  }
  const stillBlocking = await ledger.findActiveOrUnconfirmed("important-article", "gh_1");
  assert.equal(stillBlocking?.runId, "keep-interrupted");

  // R3-07: cosePublish with blockWechatAccounts blocks opaque UID pointing to WeChat account
  let addTaskCalled = false;
  globalThis.$cose = {
    async getAccounts() {
      return [{ uid: "acct_opaque_99", type: "wechat", title: "微信公众号", loggedIn: true }];
    },
    addTask() {
      addTaskCalled = true;
    },
  };
  try {
    const blocked = await cosePublish({
      title: "T",
      markdown: "# body",
      platforms: ["acct_opaque_99"],
      blockWechatAccounts: true,
    });
    assert.equal(addTaskCalled, false);
    assert.equal(blocked.ok, false);
    assert.equal(blocked.code, ARTICLE_ERROR_CODES.LEGACY_AUTO_WRITE_DISABLED);
  } finally {
    globalThis.$cose = null;
  }

  // R3-08: pendingUrl changing type=77 -> type=10 on same path/action must NOT be closed
  const listUrl = buildWechatDraftListUrl("123456");
  const removed = [];
  const ownership = createTabOwnership({
    chromeApi: {
      tabs: {
        async get(id) {
          return {
            id,
            url: listUrl,
            pendingUrl: "https://mp.weixin.qq.com/cgi-bin/appmsg?begin=0&count=10&type=10&action=list_card&token=123456&lang=zh_CN",
            active: false,
            groupId: -1,
            pinned: false,
          };
        },
        async remove(id) { removed.push(id); },
      },
    },
  });
  ownership.registerTab(44, "verify", { purpose: "draft_list", expectedUrl: listUrl });
  const cleaned = await ownership.cleanupOwnedTabs();
  assert.deepEqual(removed, []);
  assert.equal(cleaned.results[0].outcome, "skipped_navigated");
});

test("Round-2 回归 #2/#4：台账并发写入串行化不丢数据，且按账号隔离显式幂等键", async () => {
  const storage = memoryStorage();
  const ledger = createArticleLedger({ storage });
  await Promise.all(
    Array.from({ length: 12 }, (_, idx) =>
      ledger.upsertRun({
        runId: `concurrent-${idx}`,
        articleId: `art-${idx}`,
        accountId: idx % 2 === 0 ? "gh_alpha" : "gh_beta",
        status: ARTICLE_STATES.DRAFT_VERIFIED,
        idempotencyKey: "explicit-shared-key",
      }),
    ),
  );
  const { runs } = await ledger.load();
  assert.equal(runs.length, 12);
  const forAlpha = await ledger.findByIdempotencyKey("explicit-shared-key", "gh_alpha");
  const forBeta = await ledger.findByIdempotencyKey("explicit-shared-key", "gh_beta");
  assert.equal(forAlpha.accountId, "gh_alpha");
  assert.equal(forBeta.accountId, "gh_beta");
});

test("Round-5 回归：多弹窗中止、draft_detail type 漂移保护、emoji 码点与零宽正文、100 条阻塞台账不丢新验证回执、非微信 URL 脱敏", async () => {
  // 1. doocs-publish: dialogCount > 1 evaluated by real run_js snippet must abort BEFORE clicking 发布 or set_checks
  const multiDialogCalls = [];
  const multiDialogLines = [];
  const multiCode = await runDoocsPublish(
    parseArgs(["--platforms", "知乎", "--confirm"]),
    {
      write: (line) => multiDialogLines.push(line),
      sleep: async () => {},
      bridgeCall: async (tool, args) => {
        multiDialogCalls.push({ tool, args });
        if (tool === "list_tabs") return [{ id: 21, url: "http://localhost:8080/" }];
        if (tool === "run_js") {
          const fakeDialog = {
            getBoundingClientRect: () => ({ width: 320, height: 240 }),
            querySelectorAll: () => [],
            innerText: "可见弹窗",
          };
          const fakeDoc = {
            querySelectorAll: (sel) => (String(sel).includes("dialog") ? [fakeDialog, fakeDialog] : []),
          };
          const result = new Function("document", args.code)(fakeDoc);
          return { result };
        }
        if (tool === "trusted_click" || tool === "set_checks") {
          throw new Error(`多弹窗场景禁止调用 ${tool}`);
        }
        return {};
      },
    },
  );
  assert.equal(multiCode, ARTICLE_CLI_EXIT_CODES.NEEDS_REVIEW);
  assert.equal(multiDialogCalls.some((c) => c.tool === "trusted_click" || c.tool === "set_checks"), false);
  const multiOut = JSON.parse(multiDialogLines.at(-1));
  assert.equal(multiOut.code, ARTICLE_ERROR_CODES.DIALOG_ALREADY_SYNCING);

  // 2. tab-ownership: draft_detail changing type=10 -> type=77 on url OR pendingUrl (same appmsgid) is NOT closed
  const detailUrl = buildWechatDraftEditUrl("123456", "9001");
  const liveTabs = new Map([
    [60, {
      id: 60,
      url: "https://mp.weixin.qq.com/cgi-bin/appmsg?t=media/appmsg_edit_v2&action=edit&type=77&appmsgid=9001&lang=zh_CN",
      active: false,
      groupId: -1,
      pinned: false,
    }],
    [61, {
      id: 61,
      url: detailUrl,
      pendingUrl: "https://mp.weixin.qq.com/cgi-bin/appmsg?t=media/appmsg_edit_v2&action=edit&type=77&appmsgid=9001&lang=zh_CN",
      active: false,
      groupId: -1,
      pinned: false,
    }],
  ]);
  const removed = [];
  const ownership = createTabOwnership({
    chromeApi: {
      tabs: {
        async get(id) { return { ...liveTabs.get(id) }; },
        async remove(id) { removed.push(id); },
      },
    },
  });
  ownership.registerTab(60, "verify", { purpose: "draft_detail", expectedUrl: detailUrl });
  ownership.registerTab(61, "verify", { purpose: "draft_detail", expectedUrl: detailUrl });
  const cleaned = await ownership.cleanupOwnedTabs();
  assert.deepEqual(removed, []);
  assert.equal(cleaned.results.every((item) => item.outcome === "skipped_navigated"), true);

  // 3. schema.js: 5-emoji body uses Unicode code points (minBodyChars=4, not 8); zero-width-only body after H1 strip is rejected
  const emojiRes = await validateWechatDraftInput({
    title: "Emoji 标题",
    wechatHtml: "<p>😀😀😀😀😀</p>",
  });
  assert.equal(emojiRes.ok, true);
  assert.equal(emojiRes.normalized.minBodyChars, 4);

  const zeroWidthRes = await validateWechatDraftInput({
    title: "零宽正文标题",
    wechatHtml: "<h1>零宽正文标题</h1><p>\u200B\u200C\uFEFF</p>",
  });
  assert.equal(zeroWidthRes.ok, false);
  assert.equal(zeroWidthRes.code, ARTICLE_ERROR_CODES.INVALID_HTML_INPUT);

  // 4. ledger.js: 100 INTERRUPTED blocking records already stored must NOT evict a newly verified receipt
  const saturatedLedger = createArticleLedger({ storage: memoryStorage() });
  for (let i = 0; i < 100; i += 1) {
    await saturatedLedger.upsertRun({
      runId: `blocked-${i}`,
      articleId: `blocked-${i}`,
      accountId: "gh_sat",
      status: ARTICLE_STATES.INTERRUPTED,
    });
  }
  await saturatedLedger.upsertRun({
    runId: "fresh-verified",
    articleId: "fresh-art",
    accountId: "gh_sat",
    status: ARTICLE_STATES.DRAFT_VERIFIED,
    idempotencyKey: "fresh-art:gh_sat:fp1",
  });
  const preserved = await saturatedLedger.findByIdempotencyKey("fresh-art:gh_sat:fp1", "gh_sat");
  assert.equal(preserved?.runId, "fresh-verified");
  assert.equal((await saturatedLedger.getRun("fresh-verified"))?.status, ARTICLE_STATES.DRAFT_VERIFIED);

  // 5. routes.js: redactWechatTokens strips token= query param from ANY URL (not only mp.weixin.qq.com), case-insensitively & in hash
  assert.equal(
    redactWechatTokens("https://other.example/cb?token=SECRET&x=1"),
    "https://other.example/cb?x=1",
  );
  assert.equal(
    redactWechatTokens("https://other.example/cb?TOKEN=SECRET&x=1#view?token=HASH_SECRET"),
    "https://other.example/cb?x=1#view?token=[REDACTED]",
  );
  // R7-04: encoded token variants in query, hash, standalone fragments, and strings with literal %
  for (const encodedUrl of [
    "https://mp.weixin.qq.com/x?TOKEN%3D123456&y=1",
    "https://mp.weixin.qq.com/x?%74oken=123456&y=1",
    "https://mp.weixin.qq.com/x#route?%54OKEN=123456",
    "failed 100% on https://mp.weixin.qq.com/x?TOKEN%3D123456",
    "standalone token%3D123456 fragment",
    "bracketed [token%3D123456] diagnostic",
    "diagnostic ?token=123456,token=[REDACTED]",
    "https://mp.weixin.qq.com/#route?token=123456:def",
    "prefix:token=123456:def",
    "token=[REDACTED]:token=123456:def",
    "https://mp.weixin.qq.com/cgi-bin/login?redirect=https%3A%2F%2Fmp.weixin.qq.com%2Fcgi-bin%2Fhome%3Ftoken%3D123456%3Adef&lang=zh_CN",
    "https://mp.weixin.qq.com/#login?redirect=https%3A%2F%2Fmp.weixin.qq.com%2F%23r%3Ftoken%3D123456%3Adef",
    `https://mp.weixin.qq.com/r3?redirect=${encodeURIComponent(`https://mp.weixin.qq.com/r2?redirect=${encodeURIComponent(`https://mp.weixin.qq.com/r1?redirect=${encodeURIComponent("https://mp.weixin.qq.com/cgi-bin/home?token=123456:def")}`)}`)}`,
    `https://mp.weixin.qq.com/#r3?redirect=${encodeURIComponent(`https://mp.weixin.qq.com/r2?redirect=${encodeURIComponent(`https://mp.weixin.qq.com/r1?redirect=${encodeURIComponent("https://mp.weixin.qq.com/cgi-bin/home?token=123456:def")}`)}`)}`,
    `https://mp.weixin.qq.com/#login?redirect=${encodeURIComponent("/route?token=123456:def&next=a%20b")}`,
  ]) {
    const stripped = stripWechatTokenFromUrl(encodedUrl);
    const redacted = redactWechatTokens(encodedUrl);
    assert.equal(stripped.includes("123456"), false, encodedUrl);
    assert.equal(redacted.includes("123456"), false, encodedUrl);
    assert.equal(stripped.includes("def"), false, encodedUrl);
    assert.equal(redacted.includes("def"), false, encodedUrl);
    assert.equal(stripWechatTokenFromUrl(stripped), stripped, `strip idempotent: ${encodedUrl}`);
    assert.equal(redactWechatTokens(redacted), redacted, `redact idempotent: ${encodedUrl}`);
  }
  // Shared object DAG redaction (WeakMap must return redacted clone, never original unredacted reference)
  const sharedMeta = { token: "SHARED_SECRET", url: "https://mp.weixin.qq.com/x?token=SHARED_SECRET" };
  const sharedRedacted = redactWechatTokens({ first: sharedMeta, second: sharedMeta });
  assert.equal(JSON.stringify(sharedRedacted).includes("SHARED_SECRET"), false);
  assert.deepEqual(redactWechatTokens(sharedRedacted), sharedRedacted);
  assert.equal(
    redactWechatTokens({ nested: ["https://mmbiz.qpic.cn/a.png?token=LEAK&fmt=png"], Token: "TOP" }).nested[0],
    "https://mmbiz.qpic.cn/a.png?fmt=png",
  );
  assert.equal("Token" in redactWechatTokens({ Token: "TOP" }), false);

  // 6. schema.js: blocks real event handlers (incl. after quoted >) without false-positiving quoted attr values like title='onclick=example'
  assert.equal((await validateWechatDraftInput({ title: "T", wechatHtml: "<p title='onclick=example'>正文正常内容</p>" })).ok, true);
  assert.equal((await validateWechatDraftInput({ title: "T", wechatHtml: '<p><img src="a.png" onerror="alert(1)">正文</p>' })).code, ARTICLE_ERROR_CODES.INVALID_HTML_INPUT);
  assert.equal((await validateWechatDraftInput({ title: "T", wechatHtml: '<p title="a > b" onclick="">正文</p>' })).code, ARTICLE_ERROR_CODES.INVALID_HTML_INPUT);
  assert.equal((await validateWechatDraftInput({ title: "T", wechatHtml: '<p>正文</p><iframe src="https://x.example"></iframe>' })).code, ARTICLE_ERROR_CODES.INVALID_HTML_INPUT);
  assert.equal((await validateWechatDraftInput({ title: "T", wechatHtml: '<p><a href="&#106;avascript:alert(1)">x</a>正文</p>' })).code, ARTICLE_ERROR_CODES.INVALID_HTML_INPUT);
  assert.equal((await validateWechatDraftInput({ title: "T", wechatHtml: '<p><a href="javascript&colon;">x</a>正文</p>' })).code, ARTICLE_ERROR_CODES.INVALID_HTML_INPUT);
  assert.equal((await validateWechatDraftInput({ title: "T", wechatHtml: "<p>&#8203;&#x200b;&#160;</p>" })).code, ARTICLE_ERROR_CODES.INVALID_HTML_INPUT);
  assert.equal((await validateWechatDraftInput({ title: "T", wechatHtml: `<p>${"汉".repeat(310_000)}</p>` })).code, ARTICLE_ERROR_CODES.INVALID_HTML_INPUT);
});
