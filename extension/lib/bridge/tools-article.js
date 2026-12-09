/**
 * Unified Bridge / MCP article publishing tools for external bots
 * (grok-bot, Agent Home, Coding Agents via PageLens MCP).
 *
 * Exposes two simple high-level tools:
 *   - article_publish_draft: reads rendered HTML from localhost:8080 (Doocs MD) or direct HTML,
 *     routes WeChat to the Phase 1 verified draft-only workflow (NEVER clicks 发表), and routes
 *     other platforms (知乎/小红书/B站/抖音...) to safeguarded Doocs COSE sync.
 *   - article_publish_status: read-only WeChat draft ledger / independent readback reconciliation.
 */

import { WECHAT_ORIGIN } from "../../flows/article-publish/contracts.js";
import {
  DEFAULT_DOOCS_SELECTOR,
  DEFAULT_DOOCS_URL_INCLUDES,
  readArticleFromDoocsTab,
  runDoocsOtherPlatformsSync,
  splitArticlePlatforms,
  summarizeArticlePublishResult,
} from "../../flows/article-publish/doocs-source.js";
import { reconcileWechatDraftStatus, runWechatDraftWorkflow } from "../../flows/article-publish/runtime.js";
import { plWaitFor } from "./editor-fns.js";
import { BridgeError, ERROR_CODES, toBridgeError } from "./protocol.js";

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
        const tabs = await env.tabs.query({});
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

  return [
    {
      name: "article_publish_draft",
      scope: "page:act",
      requiredScopes: () => ["page:read", "tabs:read"],
      focus: "emulated",
      needsTab: false,
      description:
        "一站式发文章草稿（对话首选）：默认直接从已打开的 localhost:8080（Doocs MD）读取已渲染内联 HTML 与标题，无需经过大模型传正文。自动分流：微信公众号走独立回读核验草稿流程（永久不点击发表）；知乎/小红书/B站/抖音等其他平台走受保护的 Doocs COSE 同步（默认预检，传 confirmOtherPlatforms=true 才真正点确认）。",
      parameters: obj({
        platforms: {
          type: "array",
          items: { type: "string" },
          description: "目标平台列表，默认 [\"微信公众号\"]；可同时填如 [\"微信公众号\", \"知乎\", \"小红书\", \"B站\"]",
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
        const { platforms, hasWechat, otherPlatforms } = splitArticlePlatforms(args.platforms, {
          defaultToWechat: true,
        });
        if (!platforms.length) {
          throw new BridgeError(ERROR_CODES.BAD_ARGS, "至少需要指定一个目标平台。");
        }

        const directHtml = String(args.wechatHtml ?? args.html ?? "").trim();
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
            try {
              doocsSource = await readArticleFromDoocsTab(
                {
                  sourceTabId: args.sourceTabId,
                  tabUrlIncludes: args.tabUrlIncludes || DEFAULT_DOOCS_URL_INCLUDES,
                  sourceSelector: args.sourceSelector || DEFAULT_DOOCS_SELECTOR,
                },
                {
                  tabs: env.tabs,
                  inject: env.inject,
                  authorizeTab: ctx.authorizeTab,
                },
              );
            } catch (err) {
              if (err instanceof BridgeError) throw err;
              throw new BridgeError(ERROR_CODES.BAD_ARGS, err?.message || String(err));
            }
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
            {
              mode: "draft",
              title,
              wechatHtml,
              ...(args.digest != null ? { digest: args.digest } : {}),
              ...(args.author != null ? { author: args.author } : {}),
              ...(args.articleId != null ? { articleId: args.articleId } : {}),
              ...(args.expectedAccountId != null ? { expectedAccountId: args.expectedAccountId } : {}),
              ...(args.expectedAccountName != null ? { expectedAccountName: args.expectedAccountName } : {}),
              ...(args.expectedImages != null ? { expectedImages: args.expectedImages } : {}),
              ...(args.coverPolicy != null ? { coverPolicy: args.coverPolicy } : {}),
            },
            {
              cdp: ctx.settings?.cdpInput !== false ? env.cdp : undefined,
              cdpEnabled: ctx.settings?.cdpInput !== false,
              signal: ctx.signal,
            },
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

        const wechatOk = !hasWechat || (
          wechatResult?.ok === true &&
          (wechatResult?.status === "draft_verified" || wechatResult?.state === "draft_verified")
        );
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
          ...(doocsSource
            ? {
                source: {
                  tabId: doocsSource.tabId,
                  tabUrl: doocsSource.tabUrl,
                  selector: doocsSource.selector,
                  inferredTitle: doocsSource.inferredTitle || null,
                  stats: doocsSource.stats,
                },
              }
            : {}),
          ...(wechatResult ? { wechat: wechatResult } : {}),
          ...(otherResult ? { otherPlatforms: otherResult } : {}),
        };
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
        const result = await reconcile(args || {}, { signal: ctx.signal });
        return {
          ...result,
          summary: summarizeArticlePublishResult({ wechat: result }),
        };
      },
    },
  ];
}
