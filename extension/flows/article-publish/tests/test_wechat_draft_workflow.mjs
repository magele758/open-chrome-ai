import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { createTabGate } from "../../../lib/agent/tab-gate.js";
import { createOriginPacer } from "../../../lib/agent/origin-pacer.js";
import { ARTICLE_ERROR_CODES, ARTICLE_STATES, WECHAT_ORIGIN } from "../contracts.js";
import { createArticleLedger } from "../ledger.js";
import { reconcileWechatDraftStatus, runWechatDraftWorkflow } from "../runtime.js";
import { inspectWechatDraftDetailInPage, readWechatDraftListInPage, verifyWechatDraft } from "../wechat-verifier.js";
import {
  detectWechatAccount as bundledDetectWechatAccount,
  syncWechatContent as bundledSyncWechatContent,
} from "../../../vendor/cose-wechat/cose-wechat.mjs";
import { mapReceiptToExitCode } from "../../../../.agents/skills/pagelens-article-publish/scripts/article-publish.mjs";

const TITLE = "Phase 1 微信草稿";
const HTML = "<p>这是一段已经渲染好的微信正文，用来走通草稿回读，不包含样式块。</p><img src=\"https://example.com/a.png\" alt=\"\">";

function memoryStorage() {
  const bag = new Map();
  return {
    async get(key) {
      return bag.has(key) ? structuredClone(bag.get(key)) : undefined;
    },
    async set(key, value) {
      bag.set(key, structuredClone(value));
    },
  };
}

function createChrome() {
  let nextId = 100;
  const tabs = new Map([
    [1, { id: 1, url: "https://example.com/daily", active: true, status: "complete", title: "日常标签" }],
  ]);
  const created = [];
  const removed = [];
  const debuggerCalls = [];
  const chromeApi = {
    tabs: {
      async create(props) {
        const tab = {
          id: nextId,
          url: props.url,
          active: props.active === true,
          status: "complete",
        };
        nextId += 1;
        tabs.set(tab.id, tab);
        created.push({ ...props, id: tab.id });
        return { ...tab };
      },
      async get(id) {
        if (!tabs.has(id)) {
          const err = new Error(`No tab with id: ${id}`);
          err.code = "TAB_NOT_FOUND";
          throw err;
        }
        return { ...tabs.get(id) };
      },
      async remove(id) {
        removed.push(id);
        tabs.delete(id);
      },
      async update(id, props) {
        const tab = tabs.get(id);
        if (!tab) throw new Error(`No tab with id: ${id}`);
        if (props?.url) tab.url = props.url;
        if (props?.active != null) tab.active = props.active === true;
        return { ...tab };
      },
      async query() {
        return [...tabs.values()].map((tab) => ({ ...tab }));
      },
    },
    debugger: new Proxy({}, {
      get(_target, prop) {
        debuggerCalls.push(String(prop));
        throw new Error(`bare debugger ${String(prop)}`);
      },
    }),
    scripting: {
      async executeScript() {
        throw new Error("测试必须注入 readListFn / inspectFn，不能走真实页面脚本。");
      },
    },
  };
  return { chromeApi, tabs, created, removed, debuggerCalls };
}

function detailFor(appmsgid, title = TITLE, bodyText = "这是一段已经渲染好的微信正文，用来走通草稿回读，不包含样式块。") {
  return {
    appmsgid,
    title,
    bodyText,
    bodyChars: 4000,
    h2Count: 1,
    tableCount: 0,
    preCount: 0,
    images: ["https://mmbiz.qpic.cn/a.png"],
    mmbizImageCount: 1,
    coverUrl: "https://mmbiz.qpic.cn/cover.png",
    coverPresent: true,
    digest: "摘要",
    published: false,
  };
}

function createBox(seed = []) {
  const items = seed.map((item) => ({ ...item }));
  return {
    items,
    add(item) {
      items.push({ ...item });
    },
    list() {
      return items.map((item) => ({ ...item }));
    },
  };
}

function baseInput(extra = {}) {
  return {
    title: TITLE,
    wechatHtml: HTML,
    author: "作者",
    digest: "摘要",
    articleId: "art-wechat",
    expectedAccountId: "gh_test",
    expectedAccountName: "测试号",
    ...extra,
  };
}

function loggedInAccount(extra = {}) {
  return {
    loggedIn: true,
    accountId: "gh_test",
    username: "测试号",
    token: "123456",
    avatar: "",
    ...extra,
  };
}

function workflowKit(options = {}) {
  const chrome = createChrome();
  const storage = memoryStorage();
  const ledger = createArticleLedger({ storage });
  const originPacer = options.originPacer || createOriginPacer();
  const innerGate = createTabGate();
  const gateCalls = [];
  const cdpCalls = [];
  const cdp = {
    async send(tabId, method, params) {
      cdpCalls.push({ tabId, method, params });
      return {};
    },
    async ensure() {},
  };
  const tabGate = {
    async run(request, fn) {
      gateCalls.push(request);
      return innerGate.run(request, fn);
    },
  };
  const box = options.box || createBox();
  const inspects = [];
  let detectCalls = 0;
  let syncCalls = 0;
  const deps = {
    chromeApi: chrome.chromeApi,
    ledger,
    originPacer,
    tabGate,
    cdp,
    waitForTab: async (tabId) => chrome.chromeApi.tabs.get(tabId),
    readListFn: async () => box.list(),
    inspectFn: async ({ appmsgid }) => {
      inspects.push(String(appmsgid));
      return options.inspect ? options.inspect(appmsgid) : detailFor(appmsgid);
    },
    coseWechat: {
      COSE_WECHAT_LIB_API_VERSION: 1,
      WechatPlatform: { id: "wechat", name: "WeChat" },
      detectWechatAccount: async () => {
        detectCalls += 1;
        return options.account ? options.account() : loggedInAccount();
      },
      syncWechatContent: async (tab, content, helpers) => {
        syncCalls += 1;
        return options.sync({ tab, content, helpers, box, cdp });
      },
    },
  };
  return { chrome, ledger, originPacer, deps, box, inspects, gateCalls, cdpCalls, counts: () => ({ detectCalls, syncCalls }) };
}

test("runtime never mentions a bare debugger attach", () => {
  const source = readFileSync(new URL("../runtime.js", import.meta.url), "utf8");
  assert.equal(source.includes("chrome.debugger"), false);
  assert.equal(source.includes(".debugger"), false);
});

test("完整成功闭环：cdp 注入、零 token、编辑页保留、核验页关闭、日常标签不动", async () => {
  const kit = workflowKit({
    box: createBox([{ appmsgid: "1", title: TITLE, updateTime: 1, coverUrl: "", isDraft: true }]),
    async sync({ tab, helpers, box, cdp }) {
      assert.equal(helpers.skipActivate, true);
      assert.equal(helpers.cdp, cdp);
      await helpers.cdp.send(tab.id, "Input.dispatchKeyEvent", { type: "keyDown" });
      box.add({ appmsgid: "9001", title: TITLE, updateTime: 2, coverUrl: "", isDraft: true });
      return {
        success: true,
        published: false,
        appmsgid: "9001",
        editorState: "draft_saved",
        token: "123456",
        message: "已同步并保存为草稿",
      };
    },
  });
  const result = await runWechatDraftWorkflow(baseInput(), kit.deps);
  assert.equal(result.ok, true);
  assert.equal(result.status, ARTICLE_STATES.DRAFT_VERIFIED);
  assert.equal(result.verified, true);
  assert.equal(result.published, false);
  assert.equal(result.mode, "draft");
  assert.equal(result.platform, "wechat");
  assert.equal(result.version, 1);
  assert.equal(result.draft.appmsgid, "9001");
  assert.equal(result.readback.listedInDraftBox, true);
  assert.equal(result.readback.published, false);
  assert.equal(result.verifiedBy, "independent_readback");
  assert.deepEqual(result.tokenUsage, { calls: 0, inputTokens: 0, outputTokens: 0, totalTokens: 0 });
  assert.equal(result.tokenUsage.totalTokens, 0);
  assert.equal(kit.cdpCalls.length, 1);
  assert.deepEqual(kit.chrome.debuggerCalls, []);
  assert.equal(kit.gateCalls.length, 1);
  assert.equal(kit.gateCalls[0].toolName, "run_js");
  assert.equal(kit.gateCalls[0].tabId, result.draft.editorTabId);
  assert.ok(kit.chrome.created.every((item) => item.active === false));
  assert.equal(kit.chrome.tabs.has(1), true);
  assert.equal(kit.chrome.tabs.get(1).url, "https://example.com/daily");
  assert.equal(kit.chrome.removed.includes(1), false);
  assert.equal(kit.chrome.tabs.has(result.draft.editorTabId), true);
  assert.equal(kit.chrome.removed.includes(result.draft.editorTabId), false);
  const verifyIds = kit.chrome.created.map((item) => item.id).filter((id) => id !== result.draft.editorTabId);
  assert.ok(verifyIds.length >= 2);
  assert.ok(verifyIds.every((id) => kit.chrome.removed.includes(id) && !kit.chrome.tabs.has(id)));
  assert.ok(result.cleanup.results.some((item) => item.role === "editor" && item.outcome === "kept_for_review"));
  assert.ok(result.cleanup.closed.every((item) => item.role === "verify"));
  assert.deepEqual(kit.inspects, ["9001"]);
});

test("驱动 editor_ready 且没有 appmsgid 时，对比基线找回唯一新稿", async () => {
  const kit = workflowKit({
    box: createBox([{ appmsgid: "50", title: "旧文", updateTime: 1, coverUrl: "", isDraft: true }]),
    async sync({ box }) {
      box.add({ appmsgid: "77", title: TITLE, updateTime: 3, coverUrl: "", isDraft: true });
      return { success: false, editorState: "editor_ready", appmsgid: null, published: false, message: "内容已填充，但未能确认草稿保存成功" };
    },
  });
  const result = await runWechatDraftWorkflow(baseInput({ articleId: "art-false-negative" }), kit.deps);
  assert.equal(result.ok, true);
  assert.equal(result.status, ARTICLE_STATES.DRAFT_VERIFIED);
  assert.equal(result.verified, true);
  assert.equal(result.published, false);
  assert.equal(result.draft.appmsgid, "77");
  assert.equal(result.readback.listedInDraftBox, true);
  assert.equal(result.code, null);
  assert.ok(result.warnings.some((item) => item.reason === "driver_unconfirmed"));
  assert.deepEqual(kit.inspects, ["77"]);
  assert.equal(kit.chrome.tabs.has(result.draft.editorTabId), true);
});

test("同标题多条新增候选不猜测，进入 needs_review", async () => {
  const kit = workflowKit({
    async sync({ box }) {
      box.add({ appmsgid: "81", title: TITLE, updateTime: 4, coverUrl: "", isDraft: true });
      box.add({ appmsgid: "82", title: TITLE, updateTime: 5, coverUrl: "", isDraft: true });
      return { success: false, editorState: "editor_ready", appmsgid: null, published: false };
    },
  });
  const result = await runWechatDraftWorkflow(baseInput({ articleId: "art-ambiguous" }), kit.deps);
  assert.equal(result.ok, false);
  assert.equal(result.verified, false);
  assert.equal(result.published, false);
  assert.equal(result.status, ARTICLE_STATES.NEEDS_REVIEW);
  assert.equal(result.code, ARTICLE_ERROR_CODES.AMBIGUOUS_DRAFT_CANDIDATES);
  assert.equal(result.reason, "multiple_matching_new_drafts");
  assert.equal(result.appmsgid ?? null, null);
  assert.deepEqual(kit.inspects, []);
  assert.equal(kit.chrome.tabs.has(result.draft.editorTabId), true);
});

test("未登录返回 WECHAT_LOGIN_REQUIRED，并且不打开标签", async () => {
  const kit = workflowKit({
    account: () => ({ loggedIn: false, accountId: null, username: "", token: null }),
    async sync() {
      throw new Error("未登录不应该写草稿");
    },
  });
  const result = await runWechatDraftWorkflow(baseInput({ articleId: "art-login" }), kit.deps);
  assert.equal(result.ok, false);
  assert.equal(result.status, ARTICLE_STATES.FAILED);
  assert.equal(result.code, ARTICLE_ERROR_CODES.WECHAT_LOGIN_REQUIRED);
  assert.equal(result.published, false);
  assert.equal(result.verified, false);
  assert.equal(kit.chrome.created.length, 0);
  assert.equal(kit.counts().syncCalls, 0);
  const status = await kit.originPacer.getStatus(WECHAT_ORIGIN);
  assert.equal(status.state, "halted");
  assert.equal(kit.chrome.tabs.has(1), true);
});

test("账号不匹配返回 ACCOUNT_MISMATCH", async () => {
  const kit = workflowKit({
    account: () => loggedInAccount({ accountId: "gh_other", username: "另一个号" }),
    async sync() {
      throw new Error("账号不符不应该写草稿");
    },
  });
  const result = await runWechatDraftWorkflow(baseInput({ articleId: "art-account" }), kit.deps);
  assert.equal(result.ok, false);
  assert.equal(result.status, ARTICLE_STATES.FAILED);
  assert.equal(result.code, ARTICLE_ERROR_CODES.ACCOUNT_MISMATCH);
  assert.equal(result.account.accountId, "gh_other");
  assert.equal(result.published, false);
  assert.equal(result.verified, false);
  assert.equal(kit.chrome.created.length, 0);
  assert.equal(kit.counts().syncCalls, 0);

  const nameKit = workflowKit({
    account: () => loggedInAccount({ username: "别名号" }),
    async sync() {
      throw new Error("名称不符不应该写草稿");
    },
  });
  const byName = await runWechatDraftWorkflow(baseInput({ articleId: "art-account-name" }), nameKit.deps);
  assert.equal(byName.code, ARTICLE_ERROR_CODES.ACCOUNT_MISMATCH);
  assert.equal(byName.status, ARTICLE_STATES.FAILED);
  assert.equal(nameKit.chrome.created.length, 0);
});

test("mode publish 被永久拒绝", async () => {
  const kit = workflowKit({
    async sync() {
      throw new Error("发表模式不应该写草稿");
    },
  });
  const result = await runWechatDraftWorkflow(baseInput({ mode: "publish", articleId: "art-publish" }), kit.deps);
  assert.equal(result.ok, false);
  assert.equal(result.status, ARTICLE_STATES.FAILED);
  assert.equal(result.code, ARTICLE_ERROR_CODES.WECHAT_PUBLISH_FORBIDDEN);
  assert.equal(result.published, false);
  assert.equal(result.verified, false);
  assert.equal(kit.chrome.created.length, 0);
  assert.equal(kit.counts().detectCalls, 0);
  assert.equal(kit.counts().syncCalls, 0);
});

test("同一指纹再次投递直接复用已核验回执，不再打开标签", async () => {
  const kit = workflowKit({
    async sync({ box }) {
      box.add({ appmsgid: "61", title: TITLE, updateTime: 6, coverUrl: "", isDraft: true });
      return { success: true, published: false, appmsgid: "61", editorState: "draft_saved", token: "123456" };
    },
  });
  const input = baseInput({ articleId: "art-reuse" });
  const first = await runWechatDraftWorkflow(input, kit.deps);
  assert.equal(first.status, ARTICLE_STATES.DRAFT_VERIFIED);
  const createdAfterFirst = kit.chrome.created.length;
  const second = await runWechatDraftWorkflow(input, kit.deps);
  assert.equal(second.reused, true);
  assert.equal(second.ok, true);
  assert.equal(second.status, ARTICLE_STATES.DRAFT_VERIFIED);
  assert.equal(second.published, false);
  assert.equal(second.runId, first.runId);
  assert.equal(kit.chrome.created.length, createdAfterFirst);
  assert.equal(kit.counts().detectCalls, 2);
  assert.equal(kit.counts().syncCalls, 1);
});

test("中断后的盲重提被挡住，只读对账把 interrupted 恢复成 draft_verified", async () => {
  const kit = workflowKit({
    box: createBox([{ appmsgid: "40", title: "更早的稿", updateTime: 1, coverUrl: "", isDraft: true }]),
    async sync({ box }) {
      box.add({ appmsgid: "88", title: TITLE, updateTime: 8, coverUrl: "", isDraft: true });
      throw new Error("service worker stopped");
    },
  });
  const input = baseInput({ articleId: "art-interrupted" });
  const first = await runWechatDraftWorkflow(input, kit.deps);
  assert.equal(first.ok, false);
  assert.equal(first.status, ARTICLE_STATES.INTERRUPTED);
  assert.equal(first.verified, false);
  assert.equal(first.published, false);
  assert.match(first.error, /service worker stopped/);
  assert.equal(kit.chrome.tabs.has(first.draft.editorTabId), true);
  const createdAfterCrash = kit.chrome.created.length;
  const editorId = first.draft.editorTabId;

  const second = await runWechatDraftWorkflow(input, kit.deps);
  assert.equal(second.ok, false);
  assert.equal(second.status, ARTICLE_STATES.NEEDS_REVIEW);
  assert.equal(second.code, ARTICLE_ERROR_CODES.UNCONFIRMED_IN_FLIGHT);
  assert.equal(second.existingRunId, first.runId);
  assert.equal(second.existingStatus, ARTICLE_STATES.INTERRUPTED);
  assert.equal(second.published, false);
  assert.equal(second.verified, false);
  assert.equal(kit.counts().syncCalls, 1);
  assert.equal(kit.counts().detectCalls, 1);
  assert.equal(kit.chrome.created.length, createdAfterCrash);

  const reconciled = await reconcileWechatDraftStatus({ runId: first.runId, reverify: true }, kit.deps);
  assert.equal(reconciled.ok, true);
  assert.equal(reconciled.status, ARTICLE_STATES.DRAFT_VERIFIED);
  assert.equal(reconciled.verified, true);
  assert.equal(reconciled.published, false);
  assert.equal(reconciled.updated, true);
  assert.equal(reconciled.draft.appmsgid, "88");
  assert.equal(kit.counts().syncCalls, 1);
  const saved = await kit.ledger.getRun(first.runId);
  assert.equal(saved.status, ARTICLE_STATES.DRAFT_VERIFIED);
  assert.equal(saved.published, false);
  assert.equal(kit.chrome.tabs.has(editorId), true);
  assert.equal(kit.chrome.removed.includes(editorId), false);
  const reconcileTabs = kit.chrome.created.slice(createdAfterCrash);
  assert.ok(reconcileTabs.length >= 2);
  assert.ok(reconcileTabs.every((item) => item.active === false && kit.chrome.removed.includes(item.id)));
  assert.equal(kit.chrome.tabs.get(1).url, "https://example.com/daily");
});

test("源站已停机时直接 ORIGIN_HALTED，不再写稿", async () => {
  const originPacer = createOriginPacer();
  await originPacer.recordSignal(WECHAT_ORIGIN, "captcha");
  const kit = workflowKit({
    originPacer,
    async sync() {
      throw new Error("停机后不应该写草稿");
    },
  });
  const result = await runWechatDraftWorkflow(baseInput({ articleId: "art-halted" }), kit.deps);
  assert.equal(result.ok, false);
  assert.equal(result.status, ARTICLE_STATES.FAILED);
  assert.equal(result.code, ARTICLE_ERROR_CODES.ORIGIN_HALTED);
  assert.equal(result.published, false);
  assert.equal(kit.chrome.created.length, 0);
  assert.equal(kit.counts().syncCalls, 0);
});

test("核验器：已知候选不在列表里时不改猜同标题新稿", async () => {
  const chrome = createChrome();
  const ownership = {
    registerTab(tabId, role, meta) {
      return { tabId, role, meta };
    },
  };
  const inspects = [];
  const result = await verifyWechatDraft({
    expected: { title: TITLE, minBodyChars: 10, expectedImages: 0, coverPolicy: "optional" },
    baselineIds: new Set(),
    candidateAppMsgId: "111",
    chromeApi: chrome.chromeApi,
    token: "123456",
    ownership,
    waitForTab: async (tabId) => chrome.chromeApi.tabs.get(tabId),
    readListFn: async () => [{ appmsgid: "222", title: TITLE, updateTime: 1, coverUrl: "", isDraft: true }],
    inspectFn: async ({ appmsgid }) => {
      inspects.push(appmsgid);
      return detailFor(appmsgid);
    },
  });
  assert.equal(result.verified, false);
  assert.equal(result.status, ARTICLE_STATES.NEEDS_REVIEW);
  assert.equal(result.code, ARTICLE_ERROR_CODES.VERIFY_MISMATCH);
  assert.equal(result.reason, "draft_not_listed");
  assert.deepEqual(inspects, []);
  for (const id of chrome.created.map((item) => item.id)) await chrome.chromeApi.tabs.remove(id);
});

test("核验器：图片未转完只警告，完全没有 mmbiz 或已发表或缺少封面则 needs_review", async () => {
  async function check(detail, expected) {
    const chrome = createChrome();
    return verifyWechatDraft({
      expected,
      baselineIds: new Set(),
      candidateAppMsgId: "5",
      chromeApi: chrome.chromeApi,
      token: "123456",
      ownership: { registerTab(tabId, role, meta) { return { tabId, role, meta }; } },
      waitForTab: async (tabId) => chrome.chromeApi.tabs.get(tabId),
      readListFn: async () => [{ appmsgid: "5", title: TITLE, updateTime: 1, coverUrl: "", isDraft: true }],
      inspectFn: async () => detail,
    });
  }
  const partial = await check(
    { ...detailFor("5"), mmbizImageCount: 1, images: ["https://mmbiz.qpic.cn/a.png", "https://example.com/b.png"] },
    { title: TITLE, minBodyChars: 10, expectedImages: 2, coverPolicy: "optional" },
  );
  assert.equal(partial.verified, true);
  assert.equal(partial.status, ARTICLE_STATES.DRAFT_VERIFIED);
  assert.ok(partial.warnings.some((item) => item.reason === "images_not_fully_rehosted"));

  const missing = await check(
    { ...detailFor("5"), mmbizImageCount: 0, images: ["https://example.com/a.png"] },
    { title: TITLE, minBodyChars: 10, expectedImages: 1, coverPolicy: "optional" },
  );
  assert.equal(missing.verified, false);
  assert.equal(missing.code, ARTICLE_ERROR_CODES.VERIFY_MISMATCH);
  assert.ok(missing.mismatches.some((item) => item.field === "mmbizImageCount"));

  const published = await check(
    { ...detailFor("5"), published: true },
    { title: TITLE, minBodyChars: 10, expectedImages: 1, coverPolicy: "optional" },
  );
  assert.equal(published.verified, false);
  assert.ok(published.mismatches.some((item) => item.field === "published"));

  const cover = await check(
    { ...detailFor("5"), coverPresent: false, coverUrl: "" },
    { title: TITLE, minBodyChars: 10, expectedImages: 1, coverPolicy: "required" },
  );
  assert.equal(cover.verified, false);
  assert.ok(cover.mismatches.some((item) => item.field === "coverPresent"));
});

test("审计回归 #1：SW 真被杀后，已落盘 ACCEPTED 带写前基线不会把旧同标题稿误判为新稿；无基线拒绝按标题猜测", async () => {
  const kit = workflowKit({
    box: createBox([{ appmsgid: "100", title: TITLE, updateTime: 1, coverUrl: "", isDraft: true }]),
    async sync() {
      throw new Error("worker killed before finish");
    },
  });
  const crashed = await runWechatDraftWorkflow(baseInput({ articleId: "art-kill" }), kit.deps);
  assert.equal(crashed.status, ARTICLE_STATES.INTERRUPTED);
  const stored = await kit.ledger.getRun(crashed.runId);
  assert.deepEqual(stored.baselineIds, ["100"]);
  assert.equal(stored.baselineTrusted, true);

  const rec = await reconcileWechatDraftStatus({ runId: crashed.runId, reverify: true }, kit.deps);
  assert.equal(rec.verified, false);
  assert.equal(rec.updated, false);
  assert.equal(rec.reason, "draft_not_found");

  await kit.ledger.upsertRun({
    runId: "wxdraft_no_baseline",
    status: ARTICLE_STATES.INTERRUPTED,
    accountId: "gh_test",
    articleId: "art-legacy",
    title: TITLE,
    baselineIds: [],
    baselineTrusted: false,
  });
  const refused = await reconcileWechatDraftStatus({ runId: "wxdraft_no_baseline", reverify: true }, kit.deps);
  assert.equal(refused.verified, false);
  assert.equal(refused.status, ARTICLE_STATES.NEEDS_REVIEW);
  assert.equal(refused.reason, "baseline_unavailable");
});

test("审计回归 #2：驱动返回的 candidateAppMsgId 属于写前基线，或详情正文内容不匹配，一律拒判 draft_verified", async () => {
  const chrome = createChrome();
  const ownership = { registerTab(tabId, role, meta) { return { tabId, role, meta }; } };

  const baselineHit = await verifyWechatDraft({
    expected: { title: TITLE, minBodyChars: 10, expectedImages: 0, coverPolicy: "optional" },
    baselineIds: ["100"],
    candidateAppMsgId: "100",
    chromeApi: chrome.chromeApi,
    token: "123456",
    ownership,
    waitForTab: async (tabId) => chrome.chromeApi.tabs.get(tabId),
    readListFn: async () => [{ appmsgid: "100", title: TITLE, updateTime: 1, coverUrl: "", isDraft: true }],
    inspectFn: async ({ appmsgid }) => detailFor(appmsgid),
  });
  assert.equal(baselineHit.verified, false);
  assert.equal(baselineHit.status, ARTICLE_STATES.NEEDS_REVIEW);
  assert.equal(baselineHit.reason, "candidate_in_baseline");

  const wrongBody = await verifyWechatDraft({
    expected: {
      title: TITLE,
      minBodyChars: 10,
      expectedImages: 0,
      coverPolicy: "optional",
      bodyAnchors: ["这是一段已经渲染好的微信正文"],
    },
    baselineIds: ["100"],
    candidateAppMsgId: "200",
    chromeApi: chrome.chromeApi,
    token: "123456",
    ownership,
    waitForTab: async (tabId) => chrome.chromeApi.tabs.get(tabId),
    readListFn: async () => [
      { appmsgid: "100", title: TITLE, updateTime: 1, coverUrl: "", isDraft: true },
      { appmsgid: "200", title: TITLE, updateTime: 2, coverUrl: "", isDraft: true },
    ],
    inspectFn: async ({ appmsgid }) => detailFor(appmsgid, TITLE, "完全不相关的另一篇文章正文内容，用于验证正文锚点防误判。"),
  });
  assert.equal(wrongBody.verified, false);
  assert.equal(wrongBody.status, ARTICLE_STATES.NEEDS_REVIEW);
  assert.ok(wrongBody.mismatches.some((m) => m.field === "bodyContent"));
  for (const id of chrome.created.map((item) => item.id)) await chrome.chromeApi.tabs.remove(id);
});

test("审计回归 #3：跨账号幂等隔离与跨账号 reverify 拒绝", async () => {
  let activeAccount = loggedInAccount({ accountId: "gh_alpha", username: "号A" });
  let nextDraft = 700;
  const kit = workflowKit({
    account: () => activeAccount,
    async sync({ box }) {
      const id = String(++nextDraft);
      box.add({ appmsgid: id, title: TITLE, updateTime: nextDraft, coverUrl: "", isDraft: true });
      return { success: true, published: false, appmsgid: id, editorState: "draft_saved", token: "123456" };
    },
  });
  const noExpectedInput = baseInput({ articleId: "art-cross", expectedAccountId: "", expectedAccountName: "" });
  const first = await runWechatDraftWorkflow(noExpectedInput, kit.deps);
  assert.equal(first.status, ARTICLE_STATES.DRAFT_VERIFIED);
  assert.equal(first.accountId, "gh_alpha");

  activeAccount = loggedInAccount({ accountId: "gh_beta", username: "号B" });
  const second = await runWechatDraftWorkflow(noExpectedInput, kit.deps);
  assert.equal(second.status, ARTICLE_STATES.DRAFT_VERIFIED);
  assert.equal(second.reused, undefined);
  assert.equal(second.accountId, "gh_beta");
  assert.notEqual(second.draft.appmsgid, first.draft.appmsgid);

  const crossReverify = await reconcileWechatDraftStatus({ runId: first.runId, reverify: true }, kit.deps);
  assert.equal(crossReverify.ok, false);
  assert.equal(crossReverify.verified, false);
  assert.equal(crossReverify.status, ARTICLE_STATES.FAILED);
  assert.equal(crossReverify.code, ARTICLE_ERROR_CODES.ACCOUNT_MISMATCH);
  assert.equal(mapReceiptToExitCode(crossReverify), 1);
});

test("Round-2 回归 #1：分页读取、非登录 API 报错不降级为空、截断基线与外部 appmsgid 绕过拦截", async () => {
  const runListInPage = new Function(`return (${readWechatDraftListInPage.toString()});`)();
  const prevDoc = globalThis.document;
  const prevLoc = globalThis.location;
  const prevFetch = globalThis.fetch;
  try {
    globalThis.document = { body: { innerText: "" }, querySelectorAll: () => [] };
    globalThis.location = { href: "https://mp.weixin.qq.com/cgi-bin/appmsg?action=list_card&token=123" };

    // 1a. Paginates 2 pages (25 drafts total) -> complete: true
    const fetchedUrls = [];
    globalThis.fetch = async (url) => {
      fetchedUrls.push(String(url));
      const begin = Number(String(url).match(/begin=(\d+)/)?.[1] || 0);
      const count = begin === 0 ? 20 : 5;
      const list = Array.from({ length: count }, (_, idx) => ({
        appmsgid: String(1000 + begin + idx),
        title: `稿件 ${begin + idx}`,
      }));
      return { ok: true, status: 200, async json() { return { base_resp: { ret: 0 }, app_msg_cnt: 25, app_msg_list: list }; } };
    };
    const paged = await runListInPage("123");
    assert.equal(paged.ok, true);
    assert.equal(paged.complete, true);
    assert.equal(paged.truncated, false);
    assert.equal(paged.items.length, 25);
    assert.equal(fetchedUrls.length, 2);

    // 1b. Non-login API error returns ok: false (never degrades to empty array)
    globalThis.fetch = async () => ({
      ok: true,
      status: 200,
      async json() { return { base_resp: { ret: 200001, err_msg: "system error" } }; },
    });
    const apiErr = await runListInPage("123");
    assert.equal(apiErr.ok, false);
    assert.match(apiErr.error, /ret=200001/);

    // 1c. Truncated list (>200 drafts) marks complete: false, truncated: true
    globalThis.fetch = async (url) => {
      const begin = Number(String(url).match(/begin=(\d+)/)?.[1] || 0);
      const list = Array.from({ length: 20 }, (_, idx) => ({
        appmsgid: String(2000 + begin + idx),
        title: `海量稿 ${begin + idx}`,
      }));
      return { ok: true, status: 200, async json() { return { base_resp: { ret: 0 }, app_msg_cnt: 250, app_msg_list: list }; } };
    };
    const truncated = await runListInPage("123");
    assert.equal(truncated.ok, true);
    assert.equal(truncated.complete, false);
    assert.equal(truncated.truncated, true);
    assert.equal(truncated.items.length, 200);
  } finally {
    globalThis.document = prevDoc;
    globalThis.location = prevLoc;
    globalThis.fetch = prevFetch;
  }

  // 1d. Truncated baseline keeps baselineTrusted=false & refuses caller-supplied appmsgid upgrade
  const kit = workflowKit({
    box: createBox([{ appmsgid: "555", title: TITLE, updateTime: 1, coverUrl: "", isDraft: true }]),
    async sync() {
      return { success: false, editorState: "editor_ready", appmsgid: null, published: false };
    },
  });
  kit.deps.readListFn = async () => ({
    ok: true,
    items: [{ appmsgid: "555", title: TITLE, updateTime: 1, coverUrl: "", isDraft: true }],
    totalCount: 250,
    complete: false,
    truncated: true,
  });
  const truncRun = await runWechatDraftWorkflow(baseInput({ articleId: "art-trunc" }), kit.deps);
  assert.equal(truncRun.verified, false);
  assert.equal(truncRun.status, ARTICLE_STATES.NEEDS_REVIEW);
  assert.equal(truncRun.baselineTrusted, false);
  assert.equal(truncRun.reason, "baseline_unavailable");

  // Even if caller supplies appmsgid="555" to reconcileWechatDraftStatus, refuse when baselineTrusted=false!
  const bypassAttempt = await reconcileWechatDraftStatus(
    { runId: truncRun.runId, appmsgid: "555", reverify: true },
    kit.deps,
  );
  assert.equal(bypassAttempt.ok, false);
  assert.equal(bypassAttempt.verified, false);
  assert.equal(bypassAttempt.updated, false);
  assert.equal(bypassAttempt.status, ARTICLE_STATES.NEEDS_REVIEW);
  assert.equal(bypassAttempt.reason, "baseline_unavailable");
});

test("Round-2 回归 #2：并发提交同一文章只写一次草稿，第二路返回 UNCONFIRMED_IN_FLIGHT 且不破坏第一路", async () => {
  let releaseSync;
  const syncGate = new Promise((resolve) => { releaseSync = resolve; });
  const kit = workflowKit({
    async sync({ box }) {
      await syncGate;
      box.add({ appmsgid: "9101", title: TITLE, updateTime: 10, coverUrl: "", isDraft: true });
      return { success: true, published: false, appmsgid: "9101", editorState: "draft_saved", token: "123456" };
    },
  });
  const input = baseInput({ articleId: "art-concurrent" });
  const p1 = runWechatDraftWorkflow(input, kit.deps);
  const p2 = runWechatDraftWorkflow(input, kit.deps);
  await new Promise((resolve) => setTimeout(resolve, 20));
  releaseSync();
  const [r1, r2] = await Promise.all([p1, p2]);
  const statuses = [r1, r2];
  const winner = statuses.find((r) => r.status === ARTICLE_STATES.DRAFT_VERIFIED);
  const blocked = statuses.find((r) => r.code === ARTICLE_ERROR_CODES.UNCONFIRMED_IN_FLIGHT);
  assert.ok(winner, "one concurrent run must verify cleanly");
  assert.ok(blocked, "second concurrent run must be blocked with UNCONFIRMED_IN_FLIGHT");
  assert.equal(blocked.ok, false);
  assert.equal(blocked.verified, false);
  assert.equal(blocked.status, ARTICLE_STATES.NEEDS_REVIEW);
  assert.equal(kit.counts().syncCalls, 1);

  // Also test concurrent calls WITHOUT expectedAccountId (locked after account resolution)
  let releaseNoExp;
  const noExpGate = new Promise((resolve) => { releaseNoExp = resolve; });
  const kit2 = workflowKit({
    async sync({ box }) {
      await noExpGate;
      box.add({ appmsgid: "9102", title: TITLE, updateTime: 11, coverUrl: "", isDraft: true });
      return { success: true, published: false, appmsgid: "9102", editorState: "draft_saved", token: "123456" };
    },
  });
  const input2 = baseInput({ articleId: "art-concurrent-noexp", expectedAccountId: "", expectedAccountName: "" });
  const q1 = runWechatDraftWorkflow(input2, kit2.deps);
  const q2 = runWechatDraftWorkflow(input2, kit2.deps);
  await new Promise((resolve) => setTimeout(resolve, 20));
  releaseNoExp();
  const [s1, s2] = await Promise.all([q1, q2]);
  assert.ok([s1, s2].some((r) => r.status === ARTICLE_STATES.DRAFT_VERIFIED));
  assert.ok([s1, s2].some((r) => r.code === ARTICLE_ERROR_CODES.UNCONFIRMED_IN_FLIGHT));
  assert.equal(kit2.counts().syncCalls, 1);
});

test("Round-2 回归 #3：详情页真实 appmsgid 绑定与全量 bodyAnchors 匹配（防套头尾模板误判）", async () => {
  const runDetailInPage = new Function(`return (${inspectWechatDraftDetailInPage.toString()});`)();
  const prevDoc = globalThis.document;
  const prevLoc = globalThis.location;
  const prevWx = globalThis.wx;
  try {
    globalThis.location = { href: "https://mp.weixin.qq.com/cgi-bin/appmsg?action=edit&appmsgid=555&token=123" };
    globalThis.wx = { cgiData: { appmsgid: "555" } };
    globalThis.document = {
      body: { innerText: "" },
      documentElement: { getAttribute: () => null },
      querySelector: () => null,
      querySelectorAll: () => [],
    };
    const probed = runDetailInPage();
    assert.equal(probed.appmsgid, "555");
  } finally {
    globalThis.document = prevDoc;
    globalThis.location = prevLoc;
    globalThis.wx = prevWx;
  }

  const chrome = createChrome();
  const ownership = { registerTab(tabId, role, meta) { return { tabId, role, meta }; } };

  // 3a. Detail returning appmsgid="555" when "888" was requested must FAIL with appmsgid mismatch
  const wrongId = await verifyWechatDraft({
    expected: { title: TITLE, minBodyChars: 10, expectedImages: 0, coverPolicy: "optional" },
    baselineIds: [],
    candidateAppMsgId: "888",
    chromeApi: chrome.chromeApi,
    token: "123456",
    ownership,
    waitForTab: async (tabId) => chrome.chromeApi.tabs.get(tabId),
    readListFn: async () => [{ appmsgid: "888", title: TITLE, updateTime: 2, coverUrl: "", isDraft: true }],
    inspectFn: async () => detailFor("555", TITLE),
  });
  assert.equal(wrongId.verified, false);
  assert.equal(wrongId.status, ARTICLE_STATES.NEEDS_REVIEW);
  assert.ok(wrongId.mismatches.some((m) => m.field === "appmsgid" && m.expected === "888" && m.actual === "555"));

  // 3b. Same intro + outro template with different middle body (2/3 anchors) must FAIL
  const sharedTemplate = await verifyWechatDraft({
    expected: {
      title: TITLE,
      minBodyChars: 10,
      expectedImages: 0,
      coverPolicy: "optional",
      bodyAnchors: ["开头模板段落完全一致", "真正核心中段分析内容", "结尾关注引导完全一致"],
    },
    baselineIds: [],
    candidateAppMsgId: "889",
    chromeApi: chrome.chromeApi,
    token: "123456",
    ownership,
    waitForTab: async (tabId) => chrome.chromeApi.tabs.get(tabId),
    readListFn: async () => [{ appmsgid: "889", title: TITLE, updateTime: 2, coverUrl: "", isDraft: true }],
    inspectFn: async () => detailFor("889", TITLE, "开头模板段落完全一致，这是完全不同的另一篇中间正文，结尾关注引导完全一致。"),
  });
  assert.equal(sharedTemplate.verified, false);
  assert.equal(sharedTemplate.status, ARTICLE_STATES.NEEDS_REVIEW);
  assert.ok(sharedTemplate.mismatches.some((m) => m.field === "bodyContent" && m.matched === 2 && m.needed === 3));
});

test("Round-2 回归 #4：显式幂等键跨账号不遮蔽，且已核验草稿被删后 reverify 不返回 0", async () => {
  let activeAccount = loggedInAccount({ accountId: "gh_alpha", username: "号A" });
  let nextDraft = 950;
  const kit = workflowKit({
    account: () => activeAccount,
    async sync({ box }) {
      const id = String(++nextDraft);
      box.add({ appmsgid: id, title: TITLE, updateTime: nextDraft, coverUrl: "", isDraft: true });
      return { success: true, published: false, appmsgid: id, editorState: "draft_saved", token: "123456" };
    },
  });
  const sharedKeyInput = (accountId, accountName) => baseInput({
    articleId: "art-explicit-key",
    idempotencyKey: "explicit-cross-account-key",
    expectedAccountId: accountId,
    expectedAccountName: accountName,
  });

  const alphaRun = await runWechatDraftWorkflow(sharedKeyInput("gh_alpha", "号A"), kit.deps);
  assert.equal(alphaRun.status, ARTICLE_STATES.DRAFT_VERIFIED);

  activeAccount = loggedInAccount({ accountId: "gh_beta", username: "号B" });
  const betaRun = await runWechatDraftWorkflow(sharedKeyInput("gh_beta", "号B"), kit.deps);
  assert.equal(betaRun.status, ARTICLE_STATES.DRAFT_VERIFIED);
  assert.notEqual(betaRun.runId, alphaRun.runId);

  // Switch back to Account A: must still reuse Account A's verified run (NOT shadowed by Account B)
  activeAccount = loggedInAccount({ accountId: "gh_alpha", username: "号A" });
  const alphaAgain = await runWechatDraftWorkflow(sharedKeyInput("gh_alpha", "号A"), kit.deps);
  assert.equal(alphaAgain.reused, true);
  assert.equal(alphaAgain.runId, alphaRun.runId);
  assert.equal(kit.counts().syncCalls, 2);

  // Delete alphaRun's draft from the draft box -> reverify must report needs_review & exit 4 (NOT 0!)
  kit.box.items.splice(0, kit.box.items.length);
  const deletedReverify = await reconcileWechatDraftStatus({ runId: alphaRun.runId, reverify: true }, kit.deps);
  assert.equal(deletedReverify.ok, false);
  assert.equal(deletedReverify.verified, false);
  assert.equal(deletedReverify.status, ARTICLE_STATES.NEEDS_REVIEW);
  assert.equal(deletedReverify.previousStatus, ARTICLE_STATES.DRAFT_VERIFIED);
  assert.equal(deletedReverify.reason, "draft_not_listed");
  assert.equal(mapReceiptToExitCode(deletedReverify), 4);
  assert.equal(deletedReverify.updated, true);

  // R3-05: After deleted draft is invalidated in ledger, retrying workflow must NOT reuse stale draft_verified
  const afterDelete = await runWechatDraftWorkflow(sharedKeyInput("gh_alpha", "号A"), kit.deps);
  assert.equal(afterDelete.ok, false);
  assert.equal(afterDelete.reused, undefined);
  assert.equal(afterDelete.code, ARTICLE_ERROR_CODES.UNCONFIRMED_IN_FLIGHT);
});

test("Round-3 回归 #R3-01：跨执行上下文/独立台账实例共享 storage 时不重复保存、不丢记录、不误标运行中任务为中断", async () => {
  const sharedStorage = memoryStorage();
  const sharedChrome = createChrome();
  const box = createBox();
  let syncCalls = 0;
  let releaseFirst;
  const gate = new Promise((resolve) => { releaseFirst = resolve; });

  function makeContextDeps(onSync) {
    return {
      chromeApi: sharedChrome.chromeApi,
      storage: sharedStorage,
      originPacer: createOriginPacer(),
      tabGate: createTabGate(),
      cdp: { async send() { return {}; }, async acquire() { return { async release() {} }; } },
      waitForTab: async (id) => sharedChrome.chromeApi.tabs.get(id),
      readListFn: async () => box.list(),
      inspectFn: async ({ appmsgid }) => detailFor(appmsgid),
      coseWechat: {
        COSE_WECHAT_LIB_API_VERSION: 1,
        WechatPlatform: { id: "wechat", name: "WeChat" },
        detectWechatAccount: async () => loggedInAccount(),
        syncWechatContent: onSync,
      },
    };
  }

  const ctx1Deps = makeContextDeps(async () => {
    syncCalls += 1;
    await gate;
    box.add({ appmsgid: "9701", title: TITLE, updateTime: 1, coverUrl: "", isDraft: true });
    return { success: true, published: false, appmsgid: "9701", editorState: "draft_saved", token: "123456" };
  });
  const ctx2Deps = makeContextDeps(async () => {
    syncCalls += 1;
    box.add({ appmsgid: "9702", title: TITLE, updateTime: 2, coverUrl: "", isDraft: true });
    return { success: true, published: false, appmsgid: "9702", editorState: "draft_saved", token: "123456" };
  });
  const ctx3OtherArticleDeps = makeContextDeps(async () => {
    box.add({ appmsgid: "9703", title: "另一篇并发文章", updateTime: 3, coverUrl: "", isDraft: true });
    return { success: true, published: false, appmsgid: "9703", editorState: "draft_saved", token: "123456" };
  });
  ctx3OtherArticleDeps.inspectFn = async ({ appmsgid }) => detailFor(appmsgid, "另一篇并发文章");

  const p1 = runWechatDraftWorkflow(baseInput({ articleId: "art-xctx" }), ctx1Deps);
  let otherDone;
  let r1;
  try {
    await new Promise((resolve) => setTimeout(resolve, 15));
    // Concurrent same-article run in a DIFFERENT context must be blocked
    const blocked = await runWechatDraftWorkflow(baseInput({ articleId: "art-xctx" }), ctx2Deps);
    assert.equal(blocked.ok, false);
    assert.equal(blocked.code, ARTICLE_ERROR_CODES.UNCONFIRMED_IN_FLIGHT);
    // Concurrent OTHER-article run in a DIFFERENT context must NOT mark p1 as interrupted or drop its ledger entry
    otherDone = await runWechatDraftWorkflow(
      baseInput({ articleId: "art-other-xctx", title: "另一篇并发文章" }),
      ctx3OtherArticleDeps,
    );
    assert.equal(otherDone.status, ARTICLE_STATES.DRAFT_VERIFIED);
  } finally {
    releaseFirst();
    r1 = await p1;
  }
  assert.equal(r1.status, ARTICLE_STATES.DRAFT_VERIFIED);
  assert.equal(syncCalls, 1);

  const checkLedger = createArticleLedger({ storage: sharedStorage });
  const stored1 = await checkLedger.getRun(r1.runId);
  const storedOther = await checkLedger.getRun(otherDone.runId);
  assert.equal(stored1?.status, ARTICLE_STATES.DRAFT_VERIFIED);
  assert.equal(storedOther?.status, ARTICLE_STATES.DRAFT_VERIFIED);
});

test("Round-3 回归 #R3-02/#R3-03/#R3-04/#R3-05/#R3-10/#R3-12：外跳断注入、零凭据泄露、分页停滞识别、复用前活检与封面策略、正文含 captcha 不误判、禁用 CDP 与 AbortSignal", async () => {
  // R3-02: Redirected verify tab away from mp.weixin.qq.com must refuse executeScript / token injection
  {
    const chrome = createChrome();
    let injected = false;
    chrome.chromeApi.scripting.executeScript = async () => {
      injected = true;
      return [{ result: [] }];
    };
    const origCreate = chrome.chromeApi.tabs.create;
    chrome.chromeApi.tabs.create = async (props) => {
      const t = await origCreate(props);
      await chrome.chromeApi.tabs.update(t.id, { url: "https://evil.example/phish" });
      return t;
    };
    const res = await verifyWechatDraft({
      expected: { title: TITLE, minBodyChars: 10, expectedImages: 0, coverPolicy: "optional" },
      baselineIds: [],
      candidateAppMsgId: "1",
      chromeApi: chrome.chromeApi,
      token: "SECRET_WECHAT_TOKEN",
      ownership: { registerTab(tabId, role, meta) { return { tabId, role, meta }; } },
      waitForTab: async () => {},
    });
    assert.equal(injected, false);
    assert.equal(res.verified, false);
    assert.equal(res.status, ARTICLE_STATES.NEEDS_REVIEW);
  }

  // R3-03: Receipts, ledger records, and status reads NEVER expose account.token or token= in editUrl
  {
    const kit = workflowKit({
      async sync({ box }) {
        box.add({ appmsgid: "9801", title: TITLE, updateTime: 1, coverUrl: "", isDraft: true });
        return { success: true, published: false, appmsgid: "9801", editorState: "draft_saved", token: "TOP_SECRET_TOK" };
      },
      account: () => loggedInAccount({ token: "TOP_SECRET_TOK" }),
    });
    const receipt = await runWechatDraftWorkflow(baseInput({ articleId: "art-secret", id: "orig-job-1" }), kit.deps);
    assert.equal(receipt.status, ARTICLE_STATES.DRAFT_VERIFIED);
    assert.equal(JSON.stringify(receipt).includes("TOP_SECRET_TOK"), false);
    assert.equal(receipt.id, undefined, "stored/returned receipt must not carry transient inbox job id");
    const persisted = await kit.ledger.getRun(receipt.runId);
    assert.equal(JSON.stringify(persisted).includes("TOP_SECRET_TOK"), false);

    // Even if storage was pre-seeded with a legacy record containing token in account/cleanup/error, status & update redact it
    await kit.ledger.upsertRun({
      runId: "seeded-tok",
      status: ARTICLE_STATES.DRAFT_VERIFIED,
      accountId: "gh_test",
      account: { loggedIn: true, accountId: "gh_test", username: "测试号", token: "SEEDED_SECRET" },
      draft: { appmsgid: "9802", editUrl: "https://mp.weixin.qq.com/cgi-bin/appmsg?action=edit&appmsgid=9802&token=SEEDED_SECRET" },
      editorUrl: "https://mp.weixin.qq.com/cgi-bin/appmsg?action=edit&appmsgid=9802&token=SEEDED_SECRET",
      cleanup: { results: [{ tabId: 9, outcome: "skipped_navigated", url: "https://mp.weixin.qq.com/cgi-bin/appmsg?token=SEEDED_SECRET" }] },
      id: "stale-job-id",
    });
    const statusRead = await reconcileWechatDraftStatus({ runId: "seeded-tok", reverify: false }, kit.deps);
    assert.equal(JSON.stringify(statusRead).includes("SEEDED_SECRET"), false);
    assert.equal(statusRead.id, undefined);
  }

  // R3-04 + R3-10: Stalled full page (even with shrinking total 40->20), invalid IDs, and draft title containing captcha words
  {
    const runListInPage = new Function(`return (${readWechatDraftListInPage.toString()});`)();
    const prevDoc = globalThis.document;
    const prevLoc = globalThis.location;
    const prevFetch = globalThis.fetch;
    try {
      globalThis.document = {
        body: { innerText: "草稿标题：聊聊人机验证与安全验证原理" },
        querySelector: () => null,
        querySelectorAll: () => [],
      };
      globalThis.location = { href: "https://mp.weixin.qq.com/cgi-bin/appmsg?action=list_card&token=123", origin: "https://mp.weixin.qq.com" };
      const dupPage = Array.from({ length: 20 }, (_, i) => ({ appmsgid: String(500 + i), title: `D${i}` }));
      let pageCall = 0;
      globalThis.fetch = async () => {
        pageCall += 1;
        return {
          ok: true,
          status: 200,
          async json() { return { base_resp: { ret: 0 }, app_msg_cnt: pageCall === 1 ? 40 : 20, app_msg_list: dupPage }; },
        };
      };
      const stalled = await runListInPage();
      assert.equal(stalled.captchaRequired, undefined, "draft title with challenge wording must not trigger captchaRequired");
      assert.equal(stalled.complete, false);
      assert.equal(stalled.truncated, true);

      globalThis.fetch = async () => ({
        ok: true,
        status: 200,
        async json() { return { base_resp: { ret: 0 }, app_msg_list: [{ appmsgid: "701", title: "A" }, { appmsgid: "bad-id", title: "B" }] }; },
      });
      const invalidShort = await runListInPage();
      assert.equal(invalidShort.complete, false);
      assert.equal(invalidShort.truncated, true);
    } finally {
      globalThis.document = prevDoc;
      globalThis.location = prevLoc;
      globalThis.fetch = prevFetch;
    }
  }

  // R3-05a + R3-05b: Live account check before reuse, changed HTML/coverPolicy with explicit key, truncated list must not downgrade verified draft
  {
    let accountState = loggedInAccount();
    let coverPresent = true;
    let bodyForInspect = "这是一段已经渲染好的微信正文，用来走通草稿回读，不包含样式块。";
    let draftSeq = 9900;
    const kit = workflowKit({
      account: () => accountState,
      inspect: (id) => ({ ...detailFor(id, TITLE, bodyForInspect), coverPresent, coverUrl: coverPresent ? "https://mmbiz.qpic.cn/c.png" : "" }),
      async sync({ box }) {
        const id = String(++draftSeq);
        box.add({ appmsgid: id, title: TITLE, updateTime: draftSeq, coverUrl: "", isDraft: true });
        return { success: true, published: false, appmsgid: id, editorState: "draft_saved", token: "123456" };
      },
    });
    const first = await runWechatDraftWorkflow(baseInput({ articleId: "art-r305", coverPolicy: "optional" }), kit.deps);
    assert.equal(first.status, ARTICLE_STATES.DRAFT_VERIFIED);

    // Logged out -> must NOT return stale reused draft_verified!
    accountState = { loggedIn: false, accountId: null, username: "", token: null };
    const whenLoggedOut = await runWechatDraftWorkflow(baseInput({ articleId: "art-r305", coverPolicy: "optional" }), kit.deps);
    assert.equal(whenLoggedOut.ok, false);
    assert.equal(whenLoggedOut.code, ARTICLE_ERROR_CODES.WECHAT_LOGIN_REQUIRED);

    // Wrong live account -> ACCOUNT_MISMATCH
    accountState = loggedInAccount({ accountId: "gh_wrong", username: "错号" });
    const wrongAcct = await runWechatDraftWorkflow(baseInput({ articleId: "art-r305", coverPolicy: "optional" }), kit.deps);
    assert.equal(wrongAcct.ok, false);
    assert.equal(wrongAcct.code, ARTICLE_ERROR_CODES.ACCOUNT_MISMATCH);

    // Same account, retry with changed HTML + coverPolicy="required" + SAME explicit idempotencyKey -> must NOT reuse old receipt!
    accountState = loggedInAccount();
    bodyForInspect = "这是一段已经渲染好的微信正文，用来走通草稿回读，不包含样式块。新增修订尾句。";
    kit.deps.originPacer = createOriginPacer();
    const reqCover = await runWechatDraftWorkflow(
      baseInput({
        articleId: "art-r305",
        wechatHtml: "<p>这是一段已经渲染好的微信正文，用来走通草稿回读，不包含样式块。新增修订尾句。</p><img src=\"https://example.com/a.png\" alt=\"\">",
        coverPolicy: "required",
        idempotencyKey: first.idempotencyKey,
      }),
      kit.deps,
    );
    assert.equal(reqCover.reused, undefined);
    assert.equal(reqCover.status, ARTICLE_STATES.DRAFT_VERIFIED);
    assert.notEqual(reqCover.draft.appmsgid, first.draft.appmsgid);

    // R3-05b: Truncated list missing verified draft ID must return draft_list_truncated WITHOUT downgrading ledger
    const truncReverify = await reconcileWechatDraftStatus(
      { runId: first.runId, reverify: true },
      {
        ...kit.deps,
        readListFn: async () => ({ ok: true, items: [{ appmsgid: "1", title: "其它稿" }], totalCount: 300, complete: false, truncated: true }),
      },
    );
    assert.equal(truncReverify.verified, false);
    assert.equal(truncReverify.reason, "draft_list_truncated");
    assert.equal(truncReverify.updated, false);
    const stillVerified = await kit.ledger.getRun(first.runId);
    assert.equal(stillVerified.status, ARTICLE_STATES.DRAFT_VERIFIED);
  }

  // R3-10: Draft prose containing the word "captcha" must NOT trigger captchaRequired
  {
    const runDetailInPage = new Function(`return (${inspectWechatDraftDetailInPage.toString()});`)();
    const prevDoc = globalThis.document;
    const prevLoc = globalThis.location;
    const prevWx = globalThis.wx;
    try {
      const proseNode = {
        innerText: "这篇文章专门讲解 captcha 机制和人机验证原理，正文内容正常。",
        querySelectorAll: () => [],
        closest: () => null,
        contains: () => false,
      };
      const titleNode = { value: "聊聊 captcha 原理" };
      globalThis.location = { href: "https://mp.weixin.qq.com/cgi-bin/appmsg?action=edit&appmsgid=666&token=123", origin: "https://mp.weixin.qq.com" };
      globalThis.wx = { cgiData: { appmsgid: "666" } };
      globalThis.document = {
        body: { innerText: "聊聊 captcha 原理\n这篇文章专门讲解 captcha 机制和人机验证原理" },
        documentElement: { getAttribute: () => null },
        querySelector: (sel) => {
          if (sel.includes("#title")) return titleNode;
          if (sel.includes("#js_editor")) return proseNode;
          return null;
        },
        querySelectorAll: (sel) => {
          if (sel.includes("ProseMirror")) return [proseNode];
          return [];
        },
      };
      const probed = runDetailInPage();
      assert.equal(probed.captchaRequired, undefined);
      assert.equal(probed.appmsgid, "666");
      assert.equal(probed.title, "聊聊 captcha 原理");
    } finally {
      globalThis.document = prevDoc;
      globalThis.location = prevLoc;
      globalThis.wx = prevWx;
    }
  }

  // R3-12 + R4-01: Aborted while entering tabGate stops before sync; cdpEnabled=false overrides supplied cdp; maxSaveAttempts=1
  {
    const ac = new AbortController();
    const kit = workflowKit({
      async sync() {
        throw new Error("aborted workflow must never call syncWechatContent");
      },
    });
    kit.deps.tabGate = {
      async run(_req, fn) {
        ac.abort();
        return fn();
      },
    };
    const aborted = await runWechatDraftWorkflow(baseInput({ articleId: "art-abort" }), { ...kit.deps, signal: ac.signal });
    assert.equal(aborted.ok, false);
    assert.equal(aborted.code, "ABORTED");
    assert.equal(kit.counts().syncCalls, 0);

    let receivedCdp = null;
    let receivedMaxSaveAttempts = null;
    const kitDisabled = workflowKit({
      async sync({ helpers, box }) {
        receivedCdp = helpers.cdp;
        receivedMaxSaveAttempts = helpers.maxSaveAttempts;
        box.add({ appmsgid: "9950", title: TITLE, updateTime: 1, coverUrl: "", isDraft: true });
        return { success: true, published: false, appmsgid: "9950", editorState: "draft_saved", token: "123456" };
      },
    });
    const disabledRes = await runWechatDraftWorkflow(
      baseInput({ articleId: "art-nocdp" }),
      { ...kitDisabled.deps, cdpEnabled: false },
    );
    assert.equal(disabledRes.status, ARTICLE_STATES.DRAFT_VERIFIED);
    assert.equal(receivedMaxSaveAttempts, 1);
    await assert.rejects(() => receivedCdp.acquire(1), /CDP_INPUT_DISABLED/);
  }
});

test("Round-5 回归：实时对账结果全树脱敏、陈旧 tab 身份拒绝复用、打包驱动 requireNewDraft 拒绝写入已有 appmsgid", async () => {
  // 1. Live reverify: true receipt with token-bearing readback image URL is redacted before return
  {
    const kit = workflowKit({
      inspect: (id) => ({
        ...detailFor(id),
        images: ["https://mmbiz.qpic.cn/a?token=LEAK&wx_fmt=png"],
        coverUrl: "https://mmbiz.qpic.cn/cover?token=COVER_LEAK",
      }),
      async sync({ box }) {
        box.add({ appmsgid: "9960", title: TITLE, updateTime: 1, coverUrl: "", isDraft: true });
        return { success: true, published: false, appmsgid: "9960", editorState: "draft_saved", token: "123456" };
      },
    });
    const first = await runWechatDraftWorkflow(baseInput({ articleId: "art-r5-redact" }), kit.deps);
    assert.equal(first.status, ARTICLE_STATES.DRAFT_VERIFIED);
    assert.equal(JSON.stringify(first).includes("LEAK"), false);

    const liveStatus = await reconcileWechatDraftStatus({ runId: first.runId, reverify: true }, kit.deps);
    assert.equal(liveStatus.ok, true);
    assert.equal(liveStatus.verified, true);
    assert.equal(JSON.stringify(liveStatus).includes("LEAK"), false);
    assert.equal(JSON.stringify(liveStatus).includes("COVER_LEAK"), false);
  }

  // 2. detectWechatAccount returning source: "tab" must NOT trigger idempotent reuse or silent write
  {
    let accountRes = loggedInAccount({ source: "fetch" });
    const kit = workflowKit({
      account: () => accountRes,
      async sync({ box }) {
        box.add({ appmsgid: "9961", title: TITLE, updateTime: 2, coverUrl: "", isDraft: true });
        return { success: true, published: false, appmsgid: "9961", editorState: "draft_saved", token: "123456" };
      },
    });
    const input = baseInput({ articleId: "art-r5-stale" });
    const first = await runWechatDraftWorkflow(input, kit.deps);
    assert.equal(first.status, ARTICLE_STATES.DRAFT_VERIFIED);

    accountRes = loggedInAccount({ source: "tab" });
    const staleAttempt = await runWechatDraftWorkflow(input, kit.deps);
    assert.equal(staleAttempt.ok, false);
    assert.equal(staleAttempt.reused, undefined);
    assert.equal(staleAttempt.code, ARTICLE_ERROR_CODES.WECHAT_LOGIN_REQUIRED);
    assert.equal(kit.counts().syncCalls, 1);
  }

  // 3. Vendored bundled syncWechatContent with requireNewDraft: true refuses filling/saving into existing appmsgid=555
  {
    let fillCalled = false;
    let saveCalled = false;
    const chromeStub = {
      tabs: {
        update: async () => {},
        get: async () => ({
          id: 88,
          url: "https://mp.weixin.qq.com/cgi-bin/appmsg?t=media/appmsg_edit_v2&action=edit&type=10&appmsgid=555&token=123456",
        }),
      },
      scripting: {
        executeScript: async ({ func }) => {
          const name = func?.name || "";
          if (name === "injectCommonUtils") return [{ result: true }];
          if (name === "fillWechatContent") {
            fillCalled = true;
            return [{ result: { success: true, wordCount: 10 } }];
          }
          if (name === "saveWechatDraftWithVerify") {
            saveCalled = true;
            return [{ result: { status: "ok", appmsgid: "555" } }];
          }
          return [{ result: "123456" }];
        },
      },
    };
    const res = await bundledSyncWechatContent(
      { id: 88, url: "https://mp.weixin.qq.com/" },
      { title: TITLE, desc: "摘要", body: HTML, wechatHtml: HTML, author: "" },
      { chrome: chromeStub, waitForTab: async () => {}, requireNewDraft: true, maxSaveAttempts: 1 },
    );
    assert.equal(res.success, false);
    assert.equal(res.appmsgid, null);
    assert.equal(fillCalled, false);
    assert.equal(saveCalled, false);
  }

  // 4. Missing live accountId cannot bypass cross-account reverify guard, and windowId scopes created tabs
  {
    let acct = loggedInAccount({ accountId: "gh_alpha", username: "号A" });
    const kit = workflowKit({
      account: () => acct,
      async sync({ box }) {
        box.add({ appmsgid: "9962", title: TITLE, updateTime: 3, coverUrl: "", isDraft: true });
        return { success: true, published: false, appmsgid: "9962", editorState: "draft_saved", token: "123456" };
      },
    });
    const first = await runWechatDraftWorkflow(
      baseInput({ articleId: "art-r6-win", expectedAccountId: "gh_alpha", expectedAccountName: "号A" }),
      { ...kit.deps, windowId: 77 },
    );
    assert.equal(first.status, ARTICLE_STATES.DRAFT_VERIFIED);
    assert.equal(kit.chrome.created.every((c) => c.windowId === 77), true);

    acct = loggedInAccount({ accountId: "", username: "" });
    const missingAcctReverify = await reconcileWechatDraftStatus({ runId: first.runId, reverify: true }, kit.deps);
    assert.equal(missingAcctReverify.ok, false);
    assert.equal(missingAcctReverify.code, ARTICLE_ERROR_CODES.ACCOUNT_MISMATCH);
  }

  // 5. R7-01/03/04/05/08 regressions
  {
    // R7-01: switching tab to type=77 draft list during token extraction aborts before tabs.update
    let updateCalled = false;
    let getCount = 0;
    const type77Res = await bundledSyncWechatContent(
      { id: 89, url: "https://mp.weixin.qq.com/" },
      { title: TITLE, desc: "摘要", body: HTML, wechatHtml: HTML, author: "" },
      {
        chrome: {
          tabs: {
            get: async () => {
              getCount += 1;
              return {
                id: 89,
                url: getCount === 1
                  ? "https://mp.weixin.qq.com/"
                  : "https://mp.weixin.qq.com/cgi-bin/appmsg?action=list_card&type=77&token=123456",
              };
            },
            update: async () => { updateCalled = true; },
          },
          scripting: {
            executeScript: async ({ func }) => {
              if (func?.name === "injectCommonUtils") return [{ result: true }];
              return [{ result: "123456" }];
            },
          },
        },
        waitForTab: async () => {},
        requireNewDraft: true,
        maxSaveAttempts: 1,
      },
    );
    assert.equal(type77Res.success, false);
    assert.equal(type77Res.abortedByGuard, true);
    assert.equal(updateCalled, false);

    // R7-03: abortedByGuard + editorState:"failed" + appmsgid:null NEVER claims an independently created same-title draft
    const guardKit = workflowKit({
      async sync({ box }) {
        box.add({ appmsgid: "9970", title: TITLE, updateTime: 9, coverUrl: "", isDraft: true });
        return { success: false, abortedByGuard: true, editorState: "failed", appmsgid: null, published: false, message: "guard aborted" };
      },
    });
    const guardRun = await runWechatDraftWorkflow(baseInput({ articleId: "art-r7-guard-claim" }), guardKit.deps);
    assert.equal(guardRun.ok, false);
    assert.equal(guardRun.verified, false);
    assert.equal(guardRun.status, ARTICLE_STATES.NEEDS_REVIEW);
    assert.equal(guardRun.reason, "aborted_by_guard");
    assert.equal(guardRun.appmsgid, null);

    // Follow-up status reverify: true on aborted_by_guard run must STILL refuse claiming the external draft
    const guardReverify = await reconcileWechatDraftStatus({ runId: guardRun.runId, reverify: true }, guardKit.deps);
    assert.equal(guardReverify.ok, false);
    assert.equal(guardReverify.verified, false);
    assert.equal(guardReverify.status, ARTICLE_STATES.NEEDS_REVIEW);
    assert.equal(guardReverify.updated, false);

    // R7-04: tabs.create error containing ?token=123456 is redacted by verifyWechatDraft
    const errRes = await verifyWechatDraft({
      expected: { title: TITLE, minBodyChars: 1, expectedImages: 0, coverPolicy: "optional" },
      baselineIds: [],
      candidateAppMsgId: "1",
      chromeApi: {
        tabs: {
          async create() { throw new Error("Failed opening https://mp.weixin.qq.com/cgi-bin/appmsg?token=99887766"); },
        },
      },
      token: "99887766",
      ownership: { registerTab() {} },
    });
    assert.equal(errRes.verified, false);
    assert.equal(JSON.stringify(errRes).includes("99887766"), false);

    // R7-05: /cgi-bin/login final URL and 人机验证 HTML both fail live account verification even with nick_name present
    const loginRedirect = await bundledDetectWechatAccount({
      preferLiveFetch: true,
      bypassCache: true,
      chrome: {},
      fetchImpl: async () => ({
        ok: true,
        url: "https://mp.weixin.qq.com/cgi-bin/login?lang=zh_CN",
        text: async () => 'var nick_name = "号A"; var user_name = "gh_a"; var token = "123";',
      }),
    });
    assert.equal(loginRedirect.loggedIn, false);
    const challengePage = await bundledDetectWechatAccount({
      preferLiveFetch: true,
      bypassCache: true,
      chrome: {},
      fetchImpl: async () => ({
        ok: true,
        url: "https://mp.weixin.qq.com/cgi-bin/home",
        text: async () => '<title>人机验证</title><script>var nick_name = "号A"; var user_name = "gh_a"; var token = "123";</script>',
      }),
    });
    assert.equal(challengePage.loggedIn, false);
    assert.equal(challengePage.reason, "captcha_required");

    // Logged-in account whose nick_name mentions 安全验证研究 must NOT false-positive as captcha_required
    const legitimateName = await bundledDetectWechatAccount({
      preferLiveFetch: true,
      bypassCache: true,
      chrome: {},
      fetchImpl: async () => ({
        ok: true,
        url: "https://mp.weixin.qq.com/cgi-bin/home?token=123",
        text: async () => '<title>微信公众平台</title><script>var nick_name = "安全验证研究"; var user_name = "gh_sec"; var token = "123";</script>',
      }),
    });
    assert.equal(legitimateName.loggedIn, true);
    assert.equal(legitimateName.accountId, "gh_sec");

    // Body-only challenge text with bootstrap identity fields must STILL fail with captcha_required
    const bodyChallenge = await bundledDetectWechatAccount({
      preferLiveFetch: true,
      bypassCache: true,
      chrome: {},
      fetchImpl: async () => ({
        ok: true,
        url: "https://mp.weixin.qq.com/cgi-bin/home",
        text: async () => '<html><body><div>请完成安全验证后继续</div><script>var nick_name = "号A"; var user_name = "gh_a"; var token = "123";</script></body></html>',
      }),
    });
    assert.equal(bodyChallenge.loggedIn, false);
    assert.equal(bodyChallenge.reason, "captcha_required");

    // Inline-split + HTML-entity challenge still caught; rendered legitimate nickname + inert <template> still pass
    const splitEntityChallenge = await bundledDetectWechatAccount({
      preferLiveFetch: true,
      bypassCache: true,
      chrome: {},
      fetchImpl: async () => ({
        ok: true,
        url: "https://mp.weixin.qq.com/cgi-bin/home",
        text: async () => '<html><body><div>请完成<span>安全</span>&#39564;&#35777;</div><script>var nick_name = "号A"; var user_name = "gh_a"; var token = "123";</script></body></html>',
      }),
    });
    assert.equal(splitEntityChallenge.loggedIn, false);
    assert.equal(splitEntityChallenge.reason, "captcha_required");

    const renderedNickAndTemplate = await bundledDetectWechatAccount({
      preferLiveFetch: true,
      bypassCache: true,
      chrome: {},
      fetchImpl: async () => ({
        ok: true,
        url: "https://mp.weixin.qq.com/cgi-bin/home",
        text: async () => '<html><body><span class="nick">安全验证研究</span><template><div>人机验证模板</div></template><script>var nick_name = "安全验证研究"; var user_name = "gh_sec"; var token = "123";</script></body></html>',
      }),
    });
    assert.equal(renderedNickAndTemplate.loggedIn, true);
    assert.equal(renderedNickAndTemplate.accountId, "gh_sec");

    // Short nickname "安全" must NOT erase "安全" from a real "请完成安全验证" prompt; nested <template> & adjacent <form> must not false-positive
    const shortNickRealChallenge = await bundledDetectWechatAccount({
      preferLiveFetch: true,
      bypassCache: true,
      chrome: {},
      fetchImpl: async () => ({
        ok: true,
        url: "https://mp.weixin.qq.com/cgi-bin/home",
        text: async () => '<html><body><div>请完成安全验证</div><script>var nick_name = "安全"; var user_name = "gh_short"; var token = "123";</script></body></html>',
      }),
    });
    assert.equal(shortNickRealChallenge.loggedIn, false);
    assert.equal(shortNickRealChallenge.reason, "captcha_required");

    const nestedTemplateAndForms = await bundledDetectWechatAccount({
      preferLiveFetch: true,
      bypassCache: true,
      chrome: {},
      fetchImpl: async () => ({
        ok: true,
        url: "https://mp.weixin.qq.com/cgi-bin/home",
        text: async () => '<html><body><template><template><div>人机验证</div></template><template-foo>x</template-foo>安全验证</template><form>安全</form><form>验证</form><p>&copy;安全验证研究</p><script>var nick_name = "©安全验证研究"; var user_name = "gh_nested"; var token = "123";</script></body></html>',
      }),
    });
    assert.equal(nestedTemplateAndForms.loggedIn, true);
    assert.equal(nestedTemplateAndForms.accountId, "gh_nested");

    // Inline <label> splitting "安全验证" must STILL be detected as captcha_required (even if nick_name equals "安全验证")
    const inlineLabelChallenge = await bundledDetectWechatAccount({
      preferLiveFetch: true,
      bypassCache: true,
      chrome: {},
      fetchImpl: async () => ({
        ok: true,
        url: "https://mp.weixin.qq.com/cgi-bin/home",
        text: async () => '<html><body><label>安全</label>验证<script>var nick_name = "安全验证"; var user_name = "gh_lbl"; var token = "123";</script></body></html>',
      }),
    });
    assert.equal(inlineLabelChallenge.loggedIn, false);
    assert.equal(inlineLabelChallenge.reason, "captcha_required");

    // R13-04: External host spoofing /mmbiz/ path or mmbiz.qpic.cn query must NOT count as WeChat-rehosted images
    const spoofedImages = await verifyWechatDraft({
      expected: { title: TITLE, minBodyChars: 10, expectedImages: 1, coverPolicy: "optional" },
      baselineIds: [],
      candidateAppMsgId: "9975",
      chromeApi: createChrome().chromeApi,
      token: "123",
      ownership: { registerTab() {} },
      readListFn: async () => [{ appmsgid: "9975", title: TITLE, updateTime: 1, coverUrl: "", isDraft: true }],
      inspectFn: async () => ({
        ...detailFor("9975"),
        images: [
          "https://example.com/mmbiz/a.png",
          "https://example.com/img.png?src=mmbiz.qpic.cn",
          "https://mmbiz.qpic.cn.evil.com/a.png",
        ],
        mmbizImageCount: 3,
      }),
    });
    assert.equal(spoofedImages.verified, false);
    assert.equal(spoofedImages.status, ARTICLE_STATES.NEEDS_REVIEW);
    assert.ok(spoofedImages.mismatches.some((m) => m.field === "mmbizImageCount"));

    // R7-08: requireWindowId: true with windowId: null refuses before any tabs.create
    const noWinKit = workflowKit({
      async sync() { throw new Error("must not run without bound window"); },
    });
    const noWinRes = await runWechatDraftWorkflow(
      baseInput({ articleId: "art-r7-nowin" }),
      { ...noWinKit.deps, windowId: null, requireWindowId: true },
    );
    assert.equal(noWinRes.ok, false);
    assert.equal(noWinRes.code, ARTICLE_ERROR_CODES.INVALID_INPUT);
    assert.equal(noWinKit.chrome.created.length, 0);
  }
});
