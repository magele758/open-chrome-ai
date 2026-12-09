---
name: pagelens-article-publish
description: "Use PageLens to save a WeChat Official Account (微信公众号) article as a verified draft (draft_verified, never click 发表) and optionally sync other platforms (知乎, 小红书, B站, 抖音) via Doocs COSE in one step. Works via PageLens MCP (article_publish_draft / article_publish_status) or the zero-dependency CLI (publish / draft / check). Trigger when the user asks to 发公众号草稿, 存微信公众号草稿, 把 localhost:8080 的文章发到公众号/知乎/小红书/B站, 用 PageLens 发文章, 回读草稿, article_publish_draft, article_fill_draft, article_status, or pagelens-article-publish. Never click 发表."
---

# PageLens 一站式文章草稿与多平台分发

## 选最短路径（二选一）

1. **当前环境已连 `pagelens` MCP（如 grok-bot、Agent Home、配了 MCP 的 Coding Agent）**：直接调 MCP 工具 **`article_publish_draft`**（查状态用 **`article_publish_status`**）。
   - 默认自动从已打开的 `localhost:8080`（Doocs MD）读取 `#output` 内联 HTML 与标题，正文不经过大模型上下文。
   - `platforms` 默认 `["微信公众号"]`；可一次传多平台如 `["微信公众号", "知乎", "小红书", "B站"]`。
   - 微信公众号永远只存草稿并做独立回读核验（`draft_verified`）；非微信平台默认预检，传 `confirmOtherPlatforms: true` 才真正点 Doocs COSE 确定同步。
2. **纯命令行 / 未配 MCP 的 Coding Agent**：直接用本技能目录里的零依赖 CLI [`scripts/article-publish.mjs`](scripts/article-publish.mjs)（仓库根快捷入口 `tools/publish-article.mjs`）：

```bash
CLI="$HOME/.agents/skills/pagelens-article-publish/scripts/article-publish.mjs"

# 一句话从已打开的 localhost:8080 存微信公众号草稿（自动取排版、标题与本机扩展 ID）
node "$CLI" publish

# 同时存公众号草稿 + 同步其他平台（微信走核验草稿，知乎/小红书/B站走受保护的 Doocs COSE）
node "$CLI" publish --platforms '微信公众号,知乎,小红书,B站' --confirm-other

# 手里已有渲染好的 HTML 文件或 bundle
node "$CLI" publish --title '文章标题' --html-file ./renders/wechat.html --platforms '微信公众号'
```

本技能仓库内路径为 `.agents/skills/pagelens-article-publish/scripts/article-publish.mjs`，用户全局路径为 `~/.agents/skills/pagelens-article-publish/scripts/article-publish.mjs`。环境变量 `PAGELENS_HOME`（默认 `~/.pagelens`）决定 Inbox / Outbox 与默认 `config.json`。

## 护栏（始终遵守）

1. **只走文件 Inbox。** 禁止连接 Chrome CDP / 端口 9222，禁止用 Playwright 或其它调试端口接管日常 Chrome，禁止在上稿过程中改 PageLens 仓库。成功只认 Outbox 回执，不认截图。
2. **微信永久只存草稿。** 禁止点击「发表」「群发」「发布」，禁止投递 `--mode publish`。CLI 会直接退出 1，`code` 为 `WECHAT_PUBLISH_FORBIDDEN`。
3. **唯一成功是 `draft_verified`（退出码 0）。** 这必须是扩展对草稿的独立回读，不是编辑器里填过字。`editor_ready` 不算完成。
4. **非 0 立即停机并汇报，禁止盲目重提 `article_fill_draft`：**
   - 退出码 **3** `WECHAT_LOGIN_REQUIRED`：微信公众平台登录失效。请用户登录后再继续。
   - 退出码 **2** `CAPTCHA_REQUIRED` 或 `ORIGIN_HALTED`：验证码或风控。不要绕过，把验证窗口留给用户。
   - 退出码 **4** `needs_review` / `editor_ready` / `publish_unconfirmed` / `interrupted`，或 Outbox 等待超时：停机汇报回执路径。不要自动再投一次草稿。
   - 退出码 **1**：其它失败（含本地预检）。先读 stdout JSON 里的 `code` 与 `error`。
5. **Job 永不携带 token。** 不要把 `PAGELENS_TOKEN` 写进定向 Inbox。

## 预检

```bash
node "$CLI" status
node "$CLI" status --probe dev_status
```

`status` 解析扩展 id（`--extension-id`、`PAGELENS_EXTENSION_ID`、`extension/local-development.json`、`~/.pagelens/config.json`、或 `~/.pagelens/agent-inbox/` 下唯一的 32 位目录），并报告该扩展的 Inbox 目录与 Outbox 目录是否存在。`--probe dev_status` 或 `--probe article_status` 才会投递探测任务。

## 单独保存微信草稿（`draft`）

```bash
# 直接从 localhost:8080 读 #output 存公众号草稿
node "$CLI" draft --from-doocs

# 或传已渲染 HTML / bundle
node "$CLI" draft \
  --title '文章标题' \
  --html-file ./renders/wechat.html \
  --digest '摘要' \
  --author '作者' \
  --account-id 'gh_xxx' \
  --account-name '公众号名称' \
  --article-id 'stable-article-id' \
  --cover-policy optional

# 用目录补齐 title / digest / 正文。CLI 显式参数优先。
node "$CLI" draft --bundle ./my-article --account-id 'gh_xxx' --dry-run
node "$CLI" draft --bundle ./my-article --account-id 'gh_xxx'
```

`--bundle <dir>` 读取 `<dir>/article.json` 与 `<dir>/renders/wechat.html`，只补 CLI 没写的字段。HTML 必须非空，且不能包含 `<style` 或 `<script`。`--dry-run` 打印将写入的 Job JSON 与 `jobPath`，退出 0，不创建文件。

正式运行会原子写入 `~/.pagelens/agent-inbox/<extensionId>/<jobId>.json`（`action` 为 `article_fill_draft`，`followUp: true`），然后轮询对应 Outbox，默认最多 300000 ms。超时退出 4，不会再投一次。

## 只读对账

```bash
node "$CLI" check --article-id 'stable-article-id' --reverify
node "$CLI" check --run-id '<runId>' --appmsgid '<appmsgid>' --reverify --dry-run
```

`check` 只投递 `article_status`。`--reverify` 要求扩展再做一次独立回读。它不会写草稿，也不会点击发表。退出码与 `draft` 相同：只有回执 `status` 为 `draft_verified` 才是 0。

## 汇报

向用户说明退出码、`jobId`、`outboxFile`、回执里的 `status` / `code`。退出码 2、3、4 时把原始回执路径一并给出，并明确没有自动重试。

字段、状态机和退出码对照见 [`references/inbox-contracts.md`](references/inbox-contracts.md)。
