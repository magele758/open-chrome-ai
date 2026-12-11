/**
 * Unified Bridge / MCP article publishing tools for external bots
 * (grok-bot, Agent Home, Coding Agents via PageLens MCP).
 *
 *   - article_publish_draft: reads rendered HTML / Markdown from localhost:8080 (Doocs MD)
 *     or direct input. WeChat always stays on the verified draft-only workflow (NEVER clicks 发表).
 *     The other eight built-in platforms run inside PageLens. Legacy Doocs COSE is used only when
 *     legacyDoocsCose is set, or when a test injects doocsBridgeCall.
 *   - article_publish_accounts: read-only login check for WeChat plus the eight built-in platforms.
 *   - article_publish_status: read-only WeChat draft ledger, plus a multi-platform run when one exists.
 */

import {
  BUILTIN_MULTI_PLATFORM_IDS,
  WECHAT_ORIGIN,
  canonicalPlatformId,
  hasInlineArticleContent,
  willReadArticleSourceTab,
} from "../../flows/article-publish/contracts.js";
import {
  DEFAULT_DOOCS_SELECTOR,
  DEFAULT_DOOCS_URL_INCLUDES,
  readArticleFromDoocsTab,
  runDoocsOtherPlatformsSync,
  splitArticlePlatforms,
  summarizeArticlePublishResult,
} from "../../flows/article-publish/doocs-source.js";
import {
  checkMultiPlatformAccounts,
  getMultiPlatformRunStatus,
  listBuiltinPlatforms,
  runMultiPlatformPublish,
} from "../../flows/article-publish/multi-platform-runtime.js";
import { reconcileWechatDraftStatus, runWechatDraftWorkflow } from "../../flows/article-publish/runtime.js";
import { plWaitFor } from "./editor-fns.js";
import { BridgeError, ERROR_CODES, toBridgeError } from "./protocol.js";

const BUILTIN_NON_WECHAT = new Set(BUILTIN_MULTI_PLATFORM_IDS);

function classifyRequestedPlatforms(raw) {
  const split = splitArticlePlatforms(raw, { defaultToWechat: true });
  const builtinNonWechat = [];
  const unknownPlatforms = [];
  const seen = new Set();
  for (const label of split.otherPlatforms) {
    const id = canonicalPlatformId(label);
    if (id && BUILTIN_NON_WECHAT.has(id)) {
      if (!seen.has(id)) {
        seen.add(id);
        builtinNonWechat.push({ id, label });
      }
    } else {
      unknownPlatforms.push(label);
    }
  }
  return { ...split, builtinNonWechat, unknownPlatforms };
}

function articleOptionals(args) {
  return {
    ...(args.digest != null ? { digest: args.digest } : {}),
    ...(args.author != null ? { author: args.author } : {}),
    ...(args.articleId != null ? { articleId: args.articleId } : {}),
    ...(args.expectedAccountId != null ? { expectedAccountId: args.expectedAccountId } : {}),
    ...(args.expectedAccountName != null ? { expectedAccountName: args.expectedAccountName } : {}),
    ...(args.expectedImages != null ? { expectedImages: args.expectedImages } : {}),
    ...(args.coverPolicy != null ? { coverPolicy: args.coverPolicy } : {}),
  };
}

function sourcePayload(doocsSource) {
  if (!doocsSource) return {};
  return {
    source: {
      tabId: doocsSource.tabId,
      tabUrl: doocsSource.tabUrl,
      selector: doocsSource.selector,
      inferredTitle: doocsSource.inferredTitle || null,
      stats: doocsSource.stats,
    },
  };
}

function wechatDraftVerified(result) {
  return result?.ok === true && (result.status === "draft_verified" || result.state === "draft_verified");
}

function extractWechatResult(multi) {
  if (!multi || typeof multi !== "object") return null;
  if (multi.wechat && typeof multi.wechat === "object") return multi.wechat;
  const results = Array.isArray(multi.results) ? multi.results : [];
  return results.find((item) => {
    const id = item?.id || item?.platformId || canonicalPlatformId(item?.platform || item?.name || "");
    return id === "wechat";
  }) || null;
}

function multiRunIsPresent(status) {
  if (!status || typeof status !== "object") return false;
  if (status.found === true || status.run) return true;
  return Array.isArray(status.runs) && status.runs.length > 0;
}

function accountSummary(loggedIn, notLoggedIn) {
  const inn = loggedIn.length ? `已登录：${loggedIn.join("、")}` : "没有已登录的平台";
  const out = notLoggedIn.length ? `未登录：${notLoggedIn.join("、")}` : "没有未登录的平台";
  return `${inn}；${out}`;
}

function normalizeAccountCheck(raw) {
  const builtinPlatforms = listBuiltinPlatforms();
  if (raw && typeof raw === "object" && !Array.isArray(raw)) {
    const accounts = Array.isArray(raw.accounts) ? raw.accounts : [];
    const loggedInPlatforms = Array.isArray(raw.loggedInPlatforms)
      ? raw.loggedInPlatforms
      : accounts.filter((item) => item?.loggedIn === true).map((item) => item.id || item.platform).filter(Boolean);
    const notLoggedInPlatforms = Array.isArray(raw.notLoggedInPlatforms)
      ? raw.notLoggedInPlatforms
      : accounts.filter((item) => item?.loggedIn === false).map((item) => item.id || item.platform).filter(Boolean);
    return {
      ok: raw.ok !== false,
      accounts,
      loggedInPlatforms,
      notLoggedInPlatforms,
      builtinPlatforms: Array.isArray(raw.builtinPlatforms) && raw.builtinPlatforms.length ? raw.builtinPlatforms : builtinPlatforms,
      summary: raw.summary || accountSummary(loggedInPlatforms, notLoggedInPlatforms),
    };
  }
  const accounts = Array.isArray(raw) ? raw : [];
  const loggedInPlatforms = accounts.filter((item) => item?.loggedIn === true).map((item) => item.id || item.platform).filter(Boolean);
  const notLoggedInPlatforms = accounts.filter((item) => item?.loggedIn === false).map((item) => item.id || item.platform).filter(Boolean);
  return {
    ok: true,
    accounts,
    loggedInPlatforms,
    notLoggedInPlatforms,
    builtinPlatforms,
    summary: accountSummary(loggedInPlatforms, notLoggedInPlatforms),
  };
}

function parseJsonToolText(text) {
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new BridgeError(ERROR_CODES.BAD_ARGS, String(text || "").slice(0, 300));
  }
  if (parsed?.ok === false) {
    const failed = Array.isArray(parsed.results) ? parsed.results.filter((r) => !r.ok) : [];
    throw toBridgeError(new Error(parsed.error || (failed.length ? JSON.stringify(failed) : "工具失败")));
  }
  return parsed;
}

export function createArticleBridgeTools(env, { obj, trusted, withBusyRetry, page }) {
  const sleep = env.sleep || ((ms) => new Promise((r) => setTimeout(r, ms)));

  function createInternalDoocsBridgeCall(ctx) {
    return async function internalBridgeCall(tool, args = {}) {
      if (tool === "list_tabs") {
        const needle = String(args.query || "").toLowerCase();
        const tabs = scopedTaskTabs(await env.tabs.query({}), ctx.taskBind);
        const out = [];
        for (const tab of tabs || []) {
          if (!tab?.url) continue;
          if (needle && !String(tab.url).toLowerCase().includes(needle) && !String(tab.title || "").toLowerCase().includes(needle)) {
            continue;
          }
          try {
            await ctx.authorizeTab(tab.id);
            out.push({ id: tab.id, url: tab.url, title: tab.title || "", active: Boolean(tab.active) });
          } catch {
            // Omit tabs outside caller's origin allowlist.
          }
        }
        return out;
      }

      const tab = await ctx.authorizeTab(args.tabId);

      if (tool === "run_js") {
        const res = await env.runJs(tab.id, args.code);
        if (!res?.ok) throw new BridgeError(ERROR_CODES.TOOL_FAILED, res?.error || "run_js 失败", { details: res });
        return { result: res.result };
      }

      if (tool === "wait_for") {
        const res = await page(tab.id, plWaitFor, [{
          selector: args.selector,
          text: args.text,
          timeoutMs: args.timeoutMs,
        }]);
        if (!res?.ok) throw new BridgeError(ERROR_CODES.TIMEOUT, res?.error || "等待元素超时", { retryable: true });
        return res;
      }

      if (tool === "trusted_click" || tool === "set_checks") {
        const inner = trusted?.get?.(tool);
        if (!inner) throw new BridgeError(ERROR_CODES.TOOL_FAILED, `内部工具 ${tool} 不可用`);
        const exec = async () => parseJsonToolText(await inner.execute({ ...args, tabId: tab.id }));
        return typeof withBusyRetry === "function" ? withBusyRetry(exec) : exec();
      }

      throw new BridgeError(ERROR_CODES.UNKNOWN_TOOL, `Doocs 内部桥接不支持工具：${tool}`);
    };
  }

  function publisherDeps(ctx) {
    const boundWindowId = Number.isInteger(ctx.taskBind?.windowId) ? ctx.taskBind.windowId : undefined;
    return {
      cdp: ctx.settings?.cdpInput !== false ? env.cdp : undefined,
      cdpEnabled: ctx.settings?.cdpInput !== false,
      ...(boundWindowId != null ? { windowId: boundWindowId, requireWindowId: true } : {}),
      signal: ctx.signal,
    };
  }

  function scopedTaskTabs(tabs, taskBind) {
    if (!taskBind || !Array.isArray(tabs)) return Array.isArray(tabs) ? tabs : [];
    const boundWindowId = Number.isInteger(taskBind.windowId) ? taskBind.windowId : null;
    const boundTabs = new Set([
      ...(Array.isArray(taskBind.tabIds) ? taskBind.tabIds : []),
      ...(taskBind.adoptedTabIds ? [...taskBind.adoptedTabIds] : []),
    ]);
    return tabs.filter((t) => {
      if (boundWindowId != null && t?.windowId !== boundWindowId) return false;
      if (boundTabs.size > 0 && !boundTabs.has(t?.id)) return false;
      return true;
    });
  }

  async function readDoocsOnce(args, ctx) {
    try {
      return await readArticleFromDoocsTab(
        {
          sourceTabId: args.sourceTabId,
          tabUrlIncludes: args.tabUrlIncludes || DEFAULT_DOOCS_URL_INCLUDES,
          sourceSelector: args.sourceSelector || DEFAULT_DOOCS_SELECTOR,
        },
        {
          tabs: env.tabs,
          inject: env.inject,
          authorizeTab: ctx.authorizeTab,
          listTabs: async () => scopedTaskTabs(await env.tabs.query({}), ctx.taskBind),
        },
      );
    } catch (err) {
      if (err instanceof BridgeError) throw err;
      throw new BridgeError(ERROR_CODES.BAD_ARGS, err?.message || String(err));
    }
  }

  function authorizeBuiltinTargets(ctx, ids) {
    const catalog = listBuiltinPlatforms();
    for (const id of ids) {
      const platform = catalog.find((item) => item.id === id);
      const url = platform?.publishUrl || platform?.url;
      if (url) ctx.authorizeUrl(url);
    }
  }

  async function executeLegacyDoocsPublish(args, ctx) {
    const mode = args.mode === "publish" ? "publish" : "draft";
    const { platforms, hasWechat, otherPlatforms } = splitArticlePlatforms(args.platforms, {
      defaultToWechat: true,
    });
    if (!platforms.length) {
      throw new BridgeError(ERROR_CODES.BAD_ARGS, "至少需要指定一个目标平台。");
    }

    const directHtml = (typeof args.wechatHtml === "string" && args.wechatHtml.trim())
      || (typeof args.html === "string" && args.html.trim())
      || "";
    const shouldReadDoocs = hasWechat && (
      args.fromDoocs === true || (!directHtml && args.fromDoocs !== false) || args.sourceTabId != null
    );

    let doocsSource = null;
    let wechatResult = null;
    let otherResult = null;

    if (hasWechat) {
      ctx.authorizeUrl(`${WECHAT_ORIGIN}/`);
      let wechatHtml = directHtml;
      let title = String(args.title || "").trim();

      if (shouldReadDoocs) {
        doocsSource = await readDoocsOnce(args, ctx);
        if (!wechatHtml) wechatHtml = doocsSource.wechatHtml;
        if (!title && doocsSource.inferredTitle) title = doocsSource.inferredTitle;
      }

      if (!title) {
        throw new BridgeError(ERROR_CODES.BAD_ARGS, "缺少文章标题：请传 title，或在 Doocs 正文里包含一级标题。");
      }
      if (!wechatHtml) {
        throw new BridgeError(ERROR_CODES.BAD_ARGS, "缺少已渲染正文：请先打开 localhost:8080 渲染文章，或传入 wechatHtml。");
      }

      const runWechat = env.runArticleDraft || runWechatDraftWorkflow;
      wechatResult = await runWechat(
        { mode: "draft", title, wechatHtml, ...articleOptionals(args) },
        publisherDeps(ctx),
      );
    }

    if (otherPlatforms.length) {
      const bridgeCall = env.doocsBridgeCall || createInternalDoocsBridgeCall(ctx);
      try {
        otherResult = await runDoocsOtherPlatformsSync(
          {
            platforms: otherPlatforms,
            confirm: args.confirmOtherPlatforms === true,
            openDialog: args.openOtherDialog === true,
            waitSec: args.waitSec ?? 15,
            tabUrlIncludes: args.tabUrlIncludes || DEFAULT_DOOCS_URL_INCLUDES,
            sourceTabId: args.sourceTabId ?? doocsSource?.tabId ?? null,
          },
          { bridgeCall, sleep },
        );
      } catch (err) {
        if (err instanceof BridgeError) throw err;
        otherResult = {
          ok: false,
          verified: false,
          state: "failed",
          legacyBridge: true,
          wanted: otherPlatforms,
          error: err?.message || String(err),
        };
      }
    }

    const wechatOk = !hasWechat || wechatDraftVerified(wechatResult);
    const otherOk = !otherPlatforms.length || (
      otherResult?.ok === true || otherResult?.dispatched === true || otherResult?.confirmed === true
    );
    const summary = summarizeArticlePublishResult({
      platforms,
      wechat: wechatResult,
      otherPlatforms: otherResult,
    });

    return {
      ok: wechatOk && otherOk,
      summary,
      platforms,
      mode,
      ...sourcePayload(doocsSource),
      ...(wechatResult ? { wechat: wechatResult } : {}),
      ...(otherResult ? { otherPlatforms: otherResult } : {}),
    };
  }

  async function executeBuiltinPublish(args, ctx) {
    const mode = args.mode === "publish" ? "publish" : "draft";
    const { platforms, hasWechat, wechatLabels, builtinNonWechat, unknownPlatforms } = classifyRequestedPlatforms(args.platforms);
    if (!platforms.length) {
      throw new BridgeError(ERROR_CODES.BAD_ARGS, "至少需要指定一个目标平台。");
    }

    const directHtml = (typeof args.wechatHtml === "string" && args.wechatHtml.trim())
      || (typeof args.html === "string" && args.html.trim())
      || "";
    const directMarkdown = typeof args.markdown === "string" ? args.markdown.trim() : "";
    const shouldReadDoocs = willReadArticleSourceTab("article_publish_draft", args)
      && (args.fromDoocs === true || args.sourceTabId != null || (!hasInlineArticleContent(args) && args.fromDoocs !== false));

    const doocsSource = shouldReadDoocs ? await readDoocsOnce(args, ctx) : null;
    let title = String(args.title || "").trim();
    let wechatHtml = directHtml;
    let markdown = directMarkdown;
    if (doocsSource) {
      if (!wechatHtml) wechatHtml = String(doocsSource.wechatHtml || "");
      if (!markdown && doocsSource.markdown) markdown = String(doocsSource.markdown);
      if (!title && doocsSource.inferredTitle) title = doocsSource.inferredTitle;
    }

    const builtinIds = [
      ...(hasWechat ? ["wechat"] : []),
      ...builtinNonWechat.map((item) => item.id),
    ];
    let wechatResult = null;
    let multiResult = null;

    if (builtinIds.length) {
      const directWechatOnly = builtinIds.length === 1
        && builtinIds[0] === "wechat"
        && typeof env.runMultiPlatformPublish !== "function";
      if (!title) {
        throw new BridgeError(ERROR_CODES.BAD_ARGS, "缺少文章标题：请传 title，或在 Doocs 正文里包含一级标题。");
      }
      if (hasWechat && !wechatHtml) {
        throw new BridgeError(ERROR_CODES.BAD_ARGS, "缺少已渲染正文：请先打开 localhost:8080 渲染文章，或传入 wechatHtml。");
      }
      if (!hasWechat && !wechatHtml && !markdown) {
        throw new BridgeError(ERROR_CODES.BAD_ARGS, "缺少正文：请先打开 localhost:8080 渲染文章，或传入 markdown / wechatHtml。");
      }

      if (directWechatOnly) {
        ctx.authorizeUrl(`${WECHAT_ORIGIN}/`);
        const runWechat = env.runArticleDraft || runWechatDraftWorkflow;
        wechatResult = await runWechat(
          { mode: "draft", title, wechatHtml, ...articleOptionals(args) },
          publisherDeps(ctx),
        );
      } else {
        authorizeBuiltinTargets(ctx, builtinIds);
        const labels = [
          ...(hasWechat ? [wechatLabels[0] || "微信公众号"] : []),
          ...builtinNonWechat.map((item) => item.label),
        ];
        const run = env.runMultiPlatformPublish || runMultiPlatformPublish;
        multiResult = await run(
          {
            platforms: labels,
            mode,
            title,
            ...(wechatHtml ? { wechatHtml, html: wechatHtml } : {}),
            ...(markdown ? { markdown } : {}),
            ...articleOptionals(args),
          },
          {
            ...publisherDeps(ctx),
            runWechatDraft: async (input, deps) => {
              const inner = env.runArticleDraft || runWechatDraftWorkflow;
              return inner({ ...input, mode: "draft" }, deps);
            },
            authorizeUrl: (url) => ctx.authorizeUrl(url),
          },
        );
        wechatResult = hasWechat ? extractWechatResult(multiResult) : null;
      }
    }

    const unsupportedPlatforms = unknownPlatforms;
    const wechatOk = !hasWechat || (wechatResult ? wechatDraftVerified(wechatResult) : multiResult?.ok === true);
    const othersOk = !builtinNonWechat.length || multiResult?.ok === true;
    const summaryBase = typeof multiResult?.summary === "string" && multiResult.summary
      ? multiResult.summary
      : summarizeArticlePublishResult({ platforms, wechat: wechatResult });
    const summary = unsupportedPlatforms.length
      ? `${summaryBase && summaryBase !== "未执行任何平台发布任务。" ? `${summaryBase}；` : ""}未支持的平台：${unsupportedPlatforms.join("、")}`
      : summaryBase;

    return {
      ok: wechatOk && othersOk && unsupportedPlatforms.length === 0,
      summary,
      platforms,
      mode,
      ...sourcePayload(doocsSource),
      ...(wechatResult ? { wechat: wechatResult } : {}),
      ...(Array.isArray(multiResult?.results) ? { results: multiResult.results } : {}),
      ...(unsupportedPlatforms.length ? { unsupportedPlatforms } : {}),
    };
  }

  return [
    {
      name: "article_publish_draft",
      scope: "page:act",
      requiredScopes: () => ["page:read", "tabs:read"],
      focus: "emulated",
      needsTab: false,
      description:
        "一站式发文章（对话首选）：默认从已打开的 localhost:8080（Doocs MD）读取已渲染 HTML、Markdown 与标题，无需经过大模型传正文。微信公众号走独立回读核验，永远只存草稿、不点击发表。知乎、小红书、B站、抖音、掘金、CSDN、头条、网易号默认在 PageLens 内直接完成，不需要外部 COSE 扩展。mode 默认 draft；mode=publish 只对支持自动发布的非微信平台生效。仅当 legacyDoocsCose=true（或调用方注入了旧 Doocs 桥）时，其他平台才走 Doocs COSE 弹窗。",
      parameters: obj({
        platforms: {
          type: "array",
          items: { type: "string" },
          description: "目标平台列表，默认 [\"微信公众号\"]；可同时填如 [\"微信公众号\", \"知乎\", \"小红书\", \"B站\", \"掘金\"]",
        },
        mode: {
          type: "string",
          enum: ["draft", "publish"],
          description: "draft（默认）只存草稿；publish 仅对支持自动发布的非微信平台生效，微信公众号始终只存草稿",
        },
        title: { type: "string", description: "文章标题；从 Doocs 读取时可省略（自动取正文首个标题）" },
        fromDoocs: {
          type: "boolean",
          description: "从已打开的 localhost:8080 Doocs 标签读取渲染 HTML；未提供 wechatHtml/html 时默认为 true",
        },
        sourceTabId: { type: "integer", minimum: 1, description: "显式指定读取渲染 HTML 的标签 ID（可选）" },
        tabUrlIncludes: {
          type: "string",
          description: `定位 Doocs 标签页的 URL 子串，默认 ${DEFAULT_DOOCS_URL_INCLUDES}`,
        },
        sourceSelector: {
          type: "string",
          description: `提取渲染 HTML 的 CSS 选择器，默认 ${DEFAULT_DOOCS_SELECTOR}`,
        },
        wechatHtml: { type: "string", description: "直接传入已渲染的微信内联 HTML（可选，不得含 style/script）" },
        html: { type: "string", description: "wechatHtml 的别名（可选）" },
        markdown: { type: "string", description: "直接传入 Markdown 正文，供知乎、掘金、CSDN 等内置平台使用（可选）" },
        legacyDoocsCose: {
          type: "boolean",
          description: "为 true 时改走旧的 Doocs COSE 弹窗同步。默认 false：八个内置平台在 PageLens 内完成；不在内置列表里的平台会记入 unsupportedPlatforms",
        },
        digest: { type: "string", description: "微信公众号摘要（可选）" },
        author: { type: "string", description: "微信公众号作者（可选）" },
        articleId: { type: "string", description: "稳定文章 ID，用于草稿账本去重对账（可选）" },
        expectedAccountId: { type: "string", description: "期望公众号账号 ID（可选）" },
        expectedAccountName: { type: "string", description: "期望公众号名称（可选）" },
        expectedImages: { type: "integer", minimum: 0, description: "期望正文图片数（可选）" },
        coverPolicy: { type: "string", enum: ["optional", "required"], description: "封面策略，默认 optional" },
        confirmOtherPlatforms: {
          type: "boolean",
          description: "对知乎/小红书/B站/抖音等非微信平台是否真的点击 Doocs COSE「确定」同步；默认 false（仅预检）",
        },
        openOtherDialog: {
          type: "boolean",
          description: "仅预检非微信平台时是否打开 Doocs 发布弹窗核对勾选项；默认 false",
        },
        waitSec: {
          type: "integer",
          minimum: 0,
          maximum: 60,
          description: "非微信平台点击确定后观察同步状态的秒数，默认 15",
        },
      }),
      async execute(args, ctx) {
        const useLegacy = args.legacyDoocsCose === true || typeof env.doocsBridgeCall === "function";
        if (useLegacy) return executeLegacyDoocsPublish(args, ctx);
        return executeBuiltinPublish(args, ctx);
      },
    },
    {
      name: "article_publish_status",
      scope: "page:read",
      focus: "none",
      needsTab: false,
      description: "只读查询并核对微信公众号草稿任务状态（不改编辑器，不点击发表）。传 reverify=true 可再做一次独立草稿箱回读。",
      parameters: obj({
        runId: { type: "string", description: "草稿运行 ID（可选）" },
        articleId: { type: "string", description: "稳定文章 ID（可选）" },
        appmsgid: { type: "string", description: "已回读到的草稿 appmsgid（可选）" },
        reverify: { type: "boolean", description: "为 true 时再做一次独立回读对账" },
      }),
      async execute(args, ctx) {
        ctx.authorizeUrl(`${WECHAT_ORIGIN}/`);
        const reconcile = env.reconcileArticleStatus || reconcileWechatDraftStatus;
        const boundWindowId = Number.isInteger(ctx.taskBind?.windowId) ? ctx.taskBind.windowId : undefined;
        const result = await reconcile(args || {}, {
          signal: ctx.signal,
          ...(boundWindowId != null ? { windowId: boundWindowId, requireWindowId: true } : {}),
        });
        const payload = {
          ...result,
          summary: summarizeArticlePublishResult({ wechat: result }),
        };
        try {
          const multiRun = (env.getMultiPlatformRunStatus || getMultiPlatformRunStatus)(args || {});
          if (multiRunIsPresent(multiRun)) payload.multiRun = multiRun;
        } catch {
          // WeChat status stays readable when the multi-platform ledger is unavailable.
        }
        return payload;
      },
    },
    {
      name: "article_publish_accounts",
      scope: "page:read",
      focus: "none",
      needsTab: false,
      description: "只读检查微信公众号和八个内置平台（知乎、小红书、B站、抖音、掘金、CSDN、头条、网易号）的登录状态。不改页面，不发布。",
      parameters: obj({
        platforms: {
          type: "array",
          items: { type: "string" },
          description: "要检查登录状态的平台列表，省略则检查微信公众号 + 全部 8 个内置平台",
        },
      }),
      async execute(args, ctx) {
        const catalog = listBuiltinPlatforms();
        const byId = new Map(catalog.map((item) => [item.id, item]));
        const authorizePlatform = (desc) => {
          const urls = [...new Set([desc?.url, desc?.publishUrl].filter(Boolean))];
          let lastErr = null;
          for (const url of urls) {
            try {
              ctx.authorizeUrl(url);
              return true;
            } catch (err) {
              lastErr = err;
            }
          }
          if (lastErr) throw lastErr;
          return true;
        };
        const hasExplicit = Array.isArray(args?.platforms) && args.platforms.length > 0;
        let authorizedPlatforms;
        if (hasExplicit) {
          authorizedPlatforms = [];
          for (const rawLabel of args.platforms) {
            const id = canonicalPlatformId(rawLabel);
            const desc = id ? byId.get(id) : null;
            if (!desc) {
              throw new BridgeError(ERROR_CODES.BAD_ARGS, `不支持检查该平台账号：${rawLabel}`);
            }
            authorizePlatform(desc);
            if (!authorizedPlatforms.includes(id)) authorizedPlatforms.push(id);
          }
        } else {
          authorizedPlatforms = [];
          for (const desc of catalog) {
            try {
              authorizePlatform(desc);
              authorizedPlatforms.push(desc.id);
            } catch {
              // Omit platforms outside caller's origin allowlist when checking default set.
            }
          }
          if (!authorizedPlatforms.length) {
            throw new BridgeError(
              ERROR_CODES.ORIGIN_NOT_ALLOWED,
              "当前授权来源不包含任何内置文章平台，无法检查账号登录状态。",
            );
          }
        }
        const raw = await (env.checkMultiPlatformAccounts || checkMultiPlatformAccounts)(authorizedPlatforms);
        return normalizeAccountCheck(raw);
      },
    },
  ];
}
