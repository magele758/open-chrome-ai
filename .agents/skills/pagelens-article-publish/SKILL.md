---
name: pagelens-article-publish
description: "Use PageLens built-in publisher for all 9 platforms (微信公众号, 知乎, 小红书, B站, 抖音, 掘金, CSDN, 头条, 网易号) with zero external COSE extension. Default is draft-only. WeChat is never published. MCP: article_publish_draft, article_publish_accounts, article_publish_status. Sidepanel: article_multi_draft, article_platform_accounts. CLI: publish, accounts, draft, check, status. Trigger when the user asks to 发公众号草稿, 存微信公众号草稿, 发到知乎/小红书/B站/抖音/掘金/CSDN/头条/网易号, 用 PageLens 发文章, 查平台登录, article_publish_draft, article_multi_publish, or pagelens-article-publish."
---

# PageLens 内置九平台文章草稿

PageLens 自己发布这 9 个平台，不需要安装外部 COSE 扩展：微信公众号、知乎、小红书、B站、抖音、掘金、CSDN、头条、网易号。默认 `draft`。微信公众号永远只存草稿并独立回读，不点击发表。

## 选最短路径

1. **已连接 `pagelens` MCP**：调 **`article_publish_draft`**。查草稿用 **`article_publish_status`**。看哪些平台已登录用 **`article_publish_accounts`**。
   - 未传正文时，从已打开的 `localhost:8080`（Doocs MD）读取渲染 HTML、Markdown 与标题，正文不进模型上下文。
   - `platforms` 默认 `["微信公众号"]`。可混合，例如 `["微信公众号", "知乎", "掘金", "头条"]`。
   - `mode` 默认 `draft`。`mode: "publish"` 只对知乎、小红书、B站、抖音自动提交；掘金、CSDN、头条、网易号即使如此也只填编辑器。微信始终是草稿。
   - 侧栏里的对应工具是 `article_multi_draft` 与 `article_platform_accounts`。
   - 只有显式 `legacyDoocsCose: true` 才走旧的 Doocs COSE 弹窗。
2. **命令行**：[`scripts/article-publish.mjs`](scripts/article-publish.mjs)，仓库根快捷入口 `tools/publish-article.mjs`。

```bash
CLI="$HOME/.agents/skills/pagelens-article-publish/scripts/article-publish.mjs"

# 从已打开的 localhost:8080 存微信公众号草稿
node "$CLI" publish

# 内置多平台，默认全部只存草稿，不需要外部 COSE
node "$CLI" publish --platforms '微信公众号,知乎,小红书,B站,抖音,掘金,CSDN,头条,网易号'

# 显式发布：微信仍只存草稿；知乎/小红书/B站/抖音会提交；掘金/CSDN/头条/网易号仍只填编辑器
node "$CLI" publish --platforms '知乎,B站,掘金' --mode publish

# 查看哪些平台已经登录
node "$CLI" accounts
node tools/publish-article.mjs accounts --platforms '知乎,掘金'

# 手里已有 HTML / Markdown
node "$CLI" publish --title '文章标题' --html-file ./renders/wechat.html --markdown-file ./article.md --platforms '微信公众号,知乎'
```

只请求微信公众号时，CLI 仍投递 `article_fill_draft`，退出码与微信草稿 MVP 相同。只要带上任一内置非微信平台，就投递一条无 token 的定向 Inbox `article_multi_publish`。`--legacy-cose` 才回退到 Doocs COSE（再配 `--confirm-other` 才会点确定）。

`PAGELENS_HOME`（默认 `~/.pagelens`）决定 Inbox / Outbox。

## 护栏（始终遵守）

1. **只走文件 Inbox。** 禁止连接 Chrome CDP / 端口 9222，禁止用 Playwright 接管日常 Chrome。成功只认 Outbox 回执。
2. **微信永久只存草稿。** 不要点击「发表」「群发」「发布」。只发微信时再加 `--mode publish`，CLI 直接退出 1，`code` 为 `WECHAT_PUBLISH_FORBIDDEN`。
3. **退出码 0 表示请求的每个平台都成功。** 微信必须是独立回读的 `draft_verified`，不是 `editor_ready`。
4. **非 0 立即停机，禁止盲目重投：**
   - **3** `WECHAT_LOGIN_REQUIRED`：请用户登录微信公众平台。
   - **2** `CAPTCHA_REQUIRED` 或 `ORIGIN_HALTED`：把验证留给用户。
   - **4** `needs_review` / `editor_ready` / `publish_unconfirmed` / `interrupted` 或等待超时。
   - **1**：其它失败。先读 stdout 里的 `code` 与 `error`。
5. **Job 永不携带 token。** 定向 Inbox 拒绝共享 Inbox 和带 token 的请求。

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

## 查看平台登录（`accounts`）

```bash
node "$CLI" accounts
node "$CLI" accounts --platforms '知乎,小红书,B站' --dry-run
```

`accounts` 投递无 token 的 `article_accounts`（`followUp: true`）。省略 `--platforms` 时检查全部 9 个平台。stdout 的 `summary` 与 `loggedInPlatforms` 写明谁已登录。这是只读检查，不改页面、不发布。

## 汇报

向用户说明退出码、`jobId`、`outboxFile`、回执里的 `status` / `code`。退出码 2、3、4 时把原始回执路径一并给出，并明确没有自动重试。

字段、状态机和退出码对照见 [`references/inbox-contracts.md`](references/inbox-contracts.md)。
