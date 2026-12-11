import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import {
  readArticleFromDoocsTab,
  splitArticlePlatforms,
  summarizeArticlePublishResult,
} from "../doocs-source.js";
import {
  ARTICLE_CLI_EXIT_CODES,
  ARTICLE_ERROR_CODES,
  ARTICLE_INBOX_ACTIONS,
  ARTICLE_STATES,
} from "../contracts.js";
import { createBridge } from "../../../lib/bridge/index.js";
import { ERROR_CODES } from "../../../lib/bridge/protocol.js";
import { generateToken, hashToken, SCOPE_PRESETS } from "../../../lib/bridge/auth.js";
import {
  cmdDraft,
  cmdPublish,
  parseCliArgs,
} from "../../../../.agents/skills/pagelens-article-publish/scripts/article-publish.mjs";

test("splitArticlePlatforms defaults to WeChat and cleanly separates mixed platforms", () => {
  assert.deepEqual(splitArticlePlatforms(undefined), {
    platforms: ["微信公众号"],
    hasWechat: true,
    wechatLabels: ["微信公众号"],
    otherPlatforms: [],
  });
  assert.deepEqual(splitArticlePlatforms("微信公众号, 知乎、小红书\nB站; wechat"), {
    platforms: ["微信公众号", "知乎", "小红书", "B站", "wechat"],
    hasWechat: true,
    wechatLabels: ["微信公众号", "wechat"],
    otherPlatforms: ["知乎", "小红书", "B站"],
  });
  assert.deepEqual(splitArticlePlatforms(["知乎", "掘金"]), {
    platforms: ["知乎", "掘金"],
    hasWechat: false,
    wechatLabels: [],
    otherPlatforms: ["知乎", "掘金"],
  });
});

test("readArticleFromDoocsTab extracts rendered inline HTML and infers heading title", async () => {
  const authorized = [];
  const res = await readArticleFromDoocsTab(
    {},
    {
      tabs: {
        async query() {
          return [
            { id: 1, url: "https://example.com/", active: false },
            { id: 42, url: "http://localhost:8080/", active: true },
          ];
        },
      },
      async authorizeTab(id) {
        authorized.push(id);
        return { id, url: "http://localhost:8080/", title: "Doocs MD" };
      },
      async inject(tabId, fn) {
        assert.equal(tabId, 42);
        if (fn.name === "plReadRenderedHtml") {
          return {
            ok: true,
            html: "<section><h1 style=\"font-size:24px\">一篇好文章</h1><p style=\"color:#333\">正文内容</p></section>",
            stats: { chars: 10, tables: 0, imgs: 0, htmlLength: 92 },
          };
        }
        return { title: "一篇好文章", source: "h1" };
      },
    },
  );
  assert.deepEqual(authorized, [42]);
  assert.equal(res.tabId, 42);
  assert.equal(res.inferredTitle, "一篇好文章");
  assert.match(res.wechatHtml, /正文内容/);
});

test("readArticleFromDoocsTab drops generic Doocs titles and fails cleanly when tab missing", async () => {
  const res = await readArticleFromDoocsTab(
    {},
    {
      tabs: {
        async query() {
          return [{ id: 7, url: "http://localhost:8080/editor", active: true }];
        },
      },
      async inject(_tabId, fn) {
        if (fn.name === "plReadRenderedHtml") {
          return { ok: true, html: "<p>正文</p>", stats: { chars: 2 } };
        }
        return { title: "Doocs MD", source: "document.title" };
      },
    },
  );
  assert.equal(res.inferredTitle, "");

  await assert.rejects(
    () => readArticleFromDoocsTab({}, { tabs: { async query() { return []; } } }),
    (err) => err?.code === ARTICLE_ERROR_CODES.INVALID_INPUT && /localhost:8080/.test(err.message),
  );
});

test("summarizeArticlePublishResult produces crisp human summaries for all states", () => {
  const okSummary = summarizeArticlePublishResult({
    platforms: ["微信公众号", "知乎"],
    wechat: { status: ARTICLE_STATES.DRAFT_VERIFIED, appmsgid: "998877" },
    otherPlatforms: { checked: ["知乎"], confirmed: true, dispatched: true },
  });
  assert.match(okSummary, /998877/);
  assert.match(okSummary, /知乎/);

  const loginSummary = summarizeArticlePublishResult({
    wechat: { code: ARTICLE_ERROR_CODES.WECHAT_LOGIN_REQUIRED },
  });
  assert.match(loginSummary, /未登录/);

  const collisionSummary = summarizeArticlePublishResult({
    platforms: ["小红书"],
    otherPlatforms: { wanted: ["小红书"], code: ARTICLE_ERROR_CODES.DIALOG_ALREADY_SYNCING },
  });
  assert.match(collisionSummary, /同步中/);
});

async function makeBridgeHarness({ origins, skipIrreversible = false, runArticleDraft, reconcileArticleStatus, doocsBridgeCall } = {}) {
  const token = generateToken();
  const record = {
    id: "tok_article_test",
    name: "grok-bot",
    hash: await hashToken(token),
    scopes: [...SCOPE_PRESETS.operate],
    origins: origins || ["http://localhost:8080", "https://mp.weixin.qq.com"],
    egress: [],
    skipIrreversible,
    createdAt: 1000,
    expiresAt: null,
    revokedAt: null,
  };
  const tabs = [
    { id: 10, url: "http://localhost:8080/", title: "Doocs MD", active: true },
  ];
  const bridge = createBridge({
    getSettings: async () => ({ agentBridgeEnabled: true, agentBridgeOrigins: record.origins, cdpInput: true }),
    tabs: {
      query: async () => tabs,
      get: async (id) => tabs.find((t) => t.id === id),
      create: async () => ({ id: 99, url: "about:blank" }),
      update: async (id) => tabs.find((t) => t.id === id),
    },
    inject: async (_tabId, fn) => {
      if (fn.name === "plReadRenderedHtml") {
        return {
          ok: true,
          html: "<section><h1>自动化标题</h1><p>这是一段已经渲染好的正文内容。</p></section>",
          stats: { chars: 18, tables: 0, imgs: 0 },
        };
      }
      return { title: "自动化标题", source: "h1" };
    },
    runJs: async () => ({ ok: true, result: null }),
    cdp: { send: async () => ({}) },
    clipboard: { write: async () => ({ via: "mock" }) },
    platform: () => "mac",
    sleep: async () => {},
    now: () => 2000,
    extensionVersion: () => "0.12.1",
    getAgentTokens: async () => [record],
    runArticleDraft,
    reconcileArticleStatus,
    doocsBridgeCall,
  });
  return {
    bridge,
    session: { token, sessionId: "sess-1", agentName: "grok-bot" },
  };
}

test("Bridge / MCP exposes article_publish_draft & article_publish_status and runs WeChat-only from Doocs in one call", async () => {
  const received = [];
  const { bridge, session } = await makeBridgeHarness({
    async runArticleDraft(input) {
      received.push(input);
      return {
        ok: true,
        verified: true,
        published: false,
        status: ARTICLE_STATES.DRAFT_VERIFIED,
        appmsgid: "776655",
      };
    },
    async reconcileArticleStatus(args) {
      return {
        ok: true,
        verified: true,
        status: ARTICLE_STATES.DRAFT_VERIFIED,
        appmsgid: args.appmsgid || "776655",
      };
    },
  });

  const hello = await bridge.hello({ session });
  const names = hello.tools.map((t) => t.name);
  assert.ok(names.includes("article_publish_draft"), "article_publish_draft advertised to MCP operate token");
  assert.ok(names.includes("article_publish_status"), "article_publish_status advertised to MCP operate token");

  const draftRes = await bridge.call(
    { id: "c1", tool: "article_publish_draft", args: {} },
    { session },
  );
  assert.equal(draftRes.ok, true);
  assert.equal(draftRes.result.ok, true);
  assert.equal(draftRes.result.wechat.status, ARTICLE_STATES.DRAFT_VERIFIED);
  assert.match(draftRes.result.summary, /776655/);
  assert.equal(received.length, 1);
  assert.equal(received[0].mode, "draft");
  assert.equal(received[0].title, "自动化标题");
  assert.match(received[0].wechatHtml, /已经渲染好的正文内容/);

  const statusRes = await bridge.call(
    { id: "c2", tool: "article_publish_status", args: { appmsgid: "776655", reverify: true } },
    { session },
  );
  assert.equal(statusRes.ok, true);
  assert.equal(statusRes.result.status, ARTICLE_STATES.DRAFT_VERIFIED);
  assert.match(statusRes.result.summary, /776655/);
});

test("Bridge / MCP enforces egress on mp.weixin.qq.com and irreversible confirmation on confirmOtherPlatforms", async () => {
  const noWechat = await makeBridgeHarness({
    origins: ["http://localhost:8080"],
    async runArticleDraft() {
      throw new Error("must not run when mp.weixin.qq.com is outside token origins");
    },
  });
  const blocked = await noWechat.bridge.call(
    { id: "e1", tool: "article_publish_draft", args: { platforms: ["微信公众号"] } },
    { session: noWechat.session },
  );
  assert.equal(blocked.ok, false);
  assert.equal(blocked.error.code, ERROR_CODES.EGRESS_NOT_ALLOWED);

  const nonExempt = await makeBridgeHarness({
    skipIrreversible: false,
    async runArticleDraft() {
      throw new Error("must wait for approval before confirming other platforms");
    },
  });
  const pending = await nonExempt.bridge.call(
    {
      id: "e2",
      tool: "article_publish_draft",
      args: { platforms: ["微信公众号", "知乎"], confirmOtherPlatforms: true },
    },
    { session: nonExempt.session },
  );
  assert.equal(pending.ok, false);
  assert.equal(pending.error.code, ERROR_CODES.CONFIRMATION_REQUIRED);

  // Dry-run for other platforms (confirmOtherPlatforms=false) does NOT require publish_send approval
  const dryCalls = [];
  const dry = await makeBridgeHarness({
    skipIrreversible: false,
    async runArticleDraft() {
      return { ok: true, status: ARTICLE_STATES.DRAFT_VERIFIED, appmsgid: "112233" };
    },
    async doocsBridgeCall(tool) {
      dryCalls.push(tool);
      if (tool === "run_js") return { result: { open: false, dialogCount: 0, checkCount: 0, text: "" } };
      return {};
    },
  });
  const dryRes = await dry.bridge.call(
    {
      id: "e3",
      tool: "article_publish_draft",
      args: { platforms: ["微信公众号", "知乎"], confirmOtherPlatforms: false },
    },
    { session: dry.session },
  );
  assert.equal(dryRes.ok, true);
  assert.equal(dryRes.result.ok, true);
  assert.equal(dryRes.result.wechat.appmsgid, "112233");
  assert.equal(dryRes.result.otherPlatforms.confirmed, false);
  assert.deepEqual(dryCalls, ["run_js"]);
});

test("CLI cmdPublish reads default extensionId from PAGELENS_HOME/config.json and orchestrates WeChat + other platforms", async () => {
  const tempHome = await mkdtemp(path.join(tmpdir(), "pagelens-unified-home-"));
  const prevHome = process.env.PAGELENS_HOME;
  const prevExt = process.env.PAGELENS_EXTENSION_ID;
  const prevRepo = process.env.PAGELENS_REPO;
  const extId = "anpjolmpgjncncpocenkchhpkefopjne";
  try {
    process.env.PAGELENS_HOME = tempHome;
    delete process.env.PAGELENS_EXTENSION_ID;
    process.env.PAGELENS_REPO = tempHome;
    await writeFile(path.join(tempHome, "config.json"), JSON.stringify({ extensionId: extId }), "utf8");

    // 1. --legacy-cose dry-run still splits WeChat fill_draft from Doocs COSE, and resolves extensionId from config
    const { opts: dryOpts } = parseCliArgs(["publish", "--platforms", "微信公众号,知乎", "--confirm-other", "--legacy-cose", "--dry-run"]);
    const dryRes = await cmdPublish(dryOpts);
    assert.equal(dryRes.exitCode, ARTICLE_CLI_EXIT_CODES.OK);
    assert.equal(dryRes.output.extensionId, extId);
    assert.equal(dryRes.output.wechat.job.action, ARTICLE_INBOX_ACTIONS.FILL_DRAFT);
    assert.equal(dryRes.output.wechat.job.fromDoocs, true);
    assert.equal(dryRes.output.wechat.job.mode, "draft");
    assert.deepEqual(dryRes.output.otherPlatforms.wanted, ["知乎"]);

    // 2. Mixed execution: WeChat verified + Zhihu COSE confirmed -> exit 0 + plain-language summary
    const { opts: mixOpts } = parseCliArgs(["publish", "--platforms", "微信公众号,知乎", "--confirm-other"]);
    const mixRes = await cmdPublish(mixOpts, {
      async runDraft() {
        return {
          exitCode: ARTICLE_CLI_EXIT_CODES.OK,
          output: {
            ok: true,
            receipt: { ok: true, status: ARTICLE_STATES.DRAFT_VERIFIED, appmsgid: "554433" },
          },
        };
      },
      async runOther(args) {
        assert.equal(args.platforms, "知乎");
        assert.equal(args.confirm, true);
        assert.equal(args["extension-id"], extId);
        return {
          exitCode: ARTICLE_CLI_EXIT_CODES.NEEDS_REVIEW,
          payload: {
            ok: false,
            verified: false,
            state: ARTICLE_STATES.NEEDS_REVIEW,
            legacyBridge: true,
            checked: ["知乎"],
            confirmed: true,
          },
        };
      },
    });
    assert.equal(mixRes.exitCode, ARTICLE_CLI_EXIT_CODES.OK);
    assert.equal(mixRes.output.ok, true);
    assert.match(mixRes.output.summary, /554433/);
    assert.match(mixRes.output.summary, /知乎/);

    // 3. WeChat login required takes precedence and exits 3
    const loginRes = await cmdPublish(mixOpts, {
      async runDraft() {
        return {
          exitCode: ARTICLE_CLI_EXIT_CODES.LOGIN_REQUIRED,
          output: {
            ok: false,
            receipt: { ok: false, code: ARTICLE_ERROR_CODES.WECHAT_LOGIN_REQUIRED },
          },
        };
      },
      async runOther() {
        return { exitCode: ARTICLE_CLI_EXIT_CODES.OK, payload: { ok: true, confirmed: false, wanted: ["知乎"] } };
      },
    });
    assert.equal(loginRes.exitCode, ARTICLE_CLI_EXIT_CODES.LOGIN_REQUIRED);
    assert.equal(loginRes.output.ok, false);
    assert.match(loginRes.output.summary, /未登录/);

    // 4. Doocs sync collision exits 4 (NEEDS_REVIEW)
    const collisionRes = await cmdPublish(mixOpts, {
      async runDraft() {
        return {
          exitCode: ARTICLE_CLI_EXIT_CODES.OK,
          output: { ok: true, receipt: { ok: true, status: ARTICLE_STATES.DRAFT_VERIFIED, appmsgid: "554433" } },
        };
      },
      async runOther() {
        return {
          exitCode: ARTICLE_CLI_EXIT_CODES.NEEDS_REVIEW,
          payload: {
            ok: false,
            confirmed: false,
            state: ARTICLE_STATES.NEEDS_REVIEW,
            code: ARTICLE_ERROR_CODES.DIALOG_ALREADY_SYNCING,
            wanted: ["知乎"],
          },
        };
      },
    });
    assert.equal(collisionRes.exitCode, ARTICLE_CLI_EXIT_CODES.NEEDS_REVIEW);
    assert.equal(collisionRes.output.ok, false);
    assert.match(collisionRes.output.summary, /同步中/);

    // 5. Legacy cmdDraft without --from-doocs still rejects missing --title / --html-file
    const legacyFail = await cmdDraft({ "extension-id": extId });
    assert.equal(legacyFail.exitCode, ARTICLE_CLI_EXIT_CODES.FAILED);
    assert.equal(legacyFail.output.code, ARTICLE_ERROR_CODES.INVALID_INPUT);
  } finally {
    if (prevHome == null) delete process.env.PAGELENS_HOME;
    else process.env.PAGELENS_HOME = prevHome;
    if (prevExt == null) delete process.env.PAGELENS_EXTENSION_ID;
    else process.env.PAGELENS_EXTENSION_ID = prevExt;
    if (prevRepo == null) delete process.env.PAGELENS_REPO;
    else process.env.PAGELENS_REPO = prevRepo;
    await rm(tempHome, { recursive: true, force: true });
  }
});

test("Directed inbox article_fill_draft resolves fromDoocs HTML and inferred title without token", async () => {
  const prevChrome = globalThis.chrome;
  globalThis.chrome = {
    runtime: { id: "anpjolmpgjncncpocenkchhpkefopjne", getManifest: () => ({ version: "0.0.0" }) },
    storage: { local: { get: async () => ({}), set: async () => {} } },
  };
  try {
    const { executeJob } = await import("../../../lib/agent/inbox.js");
    const seen = [];
    const res = await executeJob(
      {
        id: "doocs-job-1",
        action: ARTICLE_INBOX_ACTIONS.FILL_DRAFT,
        fromDoocs: true,
        tabUrlIncludes: "localhost:8080",
      },
      {
        directed: true,
        settings: { cdpInput: true },
        async readArticleFromDoocs(opts) {
          assert.equal(opts.tabUrlIncludes, "localhost:8080");
          return {
            tabId: 8,
            tabUrl: "http://localhost:8080/",
            wechatHtml: "<section><p>来自 Doocs 的正文内容。</p></section>",
            inferredTitle: "Doocs 推断标题",
          };
        },
        async runArticleDraft(input) {
          seen.push(input);
          return { ok: true, status: ARTICLE_STATES.DRAFT_VERIFIED, appmsgid: "445566" };
        },
      },
    );
    assert.equal(res.ok, true);
    assert.equal(res.status, ARTICLE_STATES.DRAFT_VERIFIED);
    assert.equal(seen.length, 1);
    assert.equal(seen[0].title, "Doocs 推断标题");
    assert.match(seen[0].wechatHtml, /来自 Doocs 的正文内容/);
    assert.equal(seen[0].mode, "draft");

    // Token or non-directed inbox is still strictly rejected even with fromDoocs
    const sharedRejected = await executeJob(
      { id: "doocs-job-2", action: ARTICLE_INBOX_ACTIONS.FILL_DRAFT, fromDoocs: true },
      { directed: false },
    );
    assert.equal(sharedRejected.ok, false);
    assert.equal(sharedRejected.code, ARTICLE_ERROR_CODES.INVALID_INPUT);
  } finally {
    if (prevChrome === undefined) delete globalThis.chrome;
    else globalThis.chrome = prevChrome;
  }
});
