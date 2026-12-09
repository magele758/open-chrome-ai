# PageLens 微信公众号草稿 Inbox 契约

日常上稿使用 [`scripts/article-publish.mjs`](../scripts/article-publish.mjs)。本文是该 CLI 投递的定向 Inbox 请求、它认可的 Outbox 回执，以及退出码对照。状态名、错误码、动作名与 `extension/flows/article-publish/contracts.js` 一致。

微信这条链路永久 `mode: "draft"`。CLI 与 Job 都不会携带 `token`。

## 目录

| 路径 | 作用 |
|---|---|
| `$PAGELENS_HOME/agent-inbox/<extensionId>/<jobId>.json` | 定向 Inbox。默认 `PAGELENS_HOME=~/.pagelens`。先写 `.<jobId>.<random>.tmp`（模式 `0600`），再 `rename` 成正式文件 |
| `$PAGELENS_HOME/agent-outbox/<jobId>.json` | 该 Job 的最终回执。CLI 只读，不删除 |
| `<repo>/extension/local-development.json` | 未指定 `--extension-id` / `PAGELENS_EXTENSION_ID` 时，用来解析 `extensionId` |

扩展 id 是 32 位 `[a-p]`。解析顺序：`--extension-id`、`PAGELENS_EXTENSION_ID`、`PAGELENS_REPO` 或仓库根的 `extension/local-development.json`、Inbox 根下唯一的扩展目录。多个目录且没有显式 id 时 CLI 退出 1，不猜测。

禁止把任务写到共享 Inbox（`agent-inbox/*.json` 直接放在根上）。禁止连接 `127.0.0.1:9222`。

## `article_fill_draft` 请求

`draft` 子命令在本地预检通过后写入。`followUp` 恒为 `true`，便于扩展在解包轮询间隔内继续收尾。

```json
{
  "id": "8b1d1b3e-1111-4222-8333-444444444444",
  "createdAt": "2026-12-08T00:00:00.000Z",
  "action": "article_fill_draft",
  "followUp": true,
  "mode": "draft",
  "title": "文章标题",
  "articleId": "stable-article-id",
  "wechatHtml": "<p>已渲染正文</p><img src=\"https://example.com/a.png\" alt=\"\">",
  "htmlFile": "/absolute/path/renders/wechat.html",
  "digest": "摘要",
  "author": "作者",
  "expectedAccountId": "gh_xxx",
  "expectedAccountName": "公众号名称",
  "expectedImages": 1,
  "coverPolicy": "optional"
}
```

| 字段 | 必需 | 说明 |
|---|---|---|
| `id` | 是 | UUID，同时是 Outbox 文件名 |
| `createdAt` | 是 | ISO-8601 |
| `action` | 是 | 固定 `article_fill_draft` |
| `followUp` | 是 | 固定 `true` |
| `mode` | 是 | 固定 `draft`。任何其它值都不会被 CLI 发出 |
| `title` | 是 | 来自 `--title`，否则 `<bundle>/article.json` 的 `title` |
| `wechatHtml` | 是 | 读入的 HTML 原文。非空、长度 ≤ `WECHAT_MAX_PAYLOAD_CHARS`（5 MiB）、不得含 `<style` 或 `<script`（大小写不敏感） |
| `htmlFile` | 是 | 上述 HTML 的绝对路径，便于扩展对照来源 |
| `articleId` | 否 | `--article-id` 或 bundle 的 `articleId` / `article_id` |
| `digest` | 否 | 超过 120 个 Unicode 码点时截断，并增加 `warnings: ["digest truncated to 120 code points"]` |
| `author` | 否 | `--author` 或 bundle `author` |
| `expectedAccountId` | 否 | `--account-id` 或 bundle `accountId` / `account_id` / `expectedAccountId` |
| `expectedAccountName` | 否 | `--account-name` 或 bundle `accountName` / `account_name` / `expectedAccountName` |
| `expectedImages` | 是 | `--expected-images`、bundle `expectedImages`，否则 HTML 中 `<img` 的个数（可以为 0） |
| `coverPolicy` | 是 | `optional`（默认）或 `required` |
| `token` | 禁止 | 定向 Job 不得出现该字段 |

`--bundle <dir>` 只补 CLI 未给出的字段。bundle 的 `mode` 若不是 `draft`（尤其是 `publish`），CLI 不写 Inbox，退出 1，`code` 为 `WECHAT_PUBLISH_FORBIDDEN`。

`--dry-run` 把上表这份 JSON 打到 stdout（包在 `job` 里，并带 `jobPath` / `outboxFile`），退出 0，不创建目录、不写文件。

本地预检失败同样不写 Inbox：

| `code` | 条件 | 退出码 |
|---|---|---|
| `WECHAT_PUBLISH_FORBIDDEN` | `--mode` 或 bundle `mode` 不是 `draft` | 1 |
| `INVALID_HTML_INPUT` | HTML 为空、超长，或含 `<style` / `<script` | 1 |
| `INVALID_INPUT` | 缺标题、缺 HTML 路径、封面策略或图片数不合法、扩展 id 无法解析 | 1 |

## `article_status` 请求

`check`，以及 `status --probe article_status`，投递只读对账。不写编辑器，不点击发表。

```json
{
  "id": "8b1d1b3e-5555-4666-8777-888888888888",
  "createdAt": "2026-12-08T00:00:00.000Z",
  "action": "article_status",
  "followUp": true,
  "runId": "optional-run-id",
  "articleId": "stable-article-id",
  "appmsgid": "optional-appmsgid",
  "reverify": true
}
```

省略的筛选项不会出现在 JSON 里。`--reverify` 才写 `reverify: true`，表示要求扩展再做一次独立回读。没有筛选项的 `check` 仍然合法，由扩展按自身账本解释。

`status --probe`（不带值）或 `--probe dev_status` 改投健康检查，而不是文章对账：

```json
{
  "id": "8b1d1b3e-9999-4aaa-8bbb-cccccccccccc",
  "createdAt": "2026-12-08T00:00:00.000Z",
  "action": "dev_status",
  "followUp": true
}
```

`dev_status` 回执 `ok: true` 且没有文章 `status` 时，CLI 退出 0。不带 `--probe` 的 `status` 只检查扩展 id 与目录是否存在，不写 Inbox。

## Outbox 回执

CLI 轮询 `agent-outbox/<jobId>.json`，直到文件是合法 JSON，或达到 `--wait-ms`（`draft` 默认 300000，`check` 默认 120000，`status --probe` 默认 20000）。解析失败或文件尚不存在会继续等，不会另开一个新 Job。

扩展回执至少会被 CLI 读这些字段（顶层优先，缺省再看 `result`）：

| 字段 | 作用 |
|---|---|
| `id` | 与请求 `id` 相同 |
| `ok` | 扩展是否把这次调用当成成功。文章流程里 CLI **不**单凭 `ok: true` 退出 0 |
| `action` | `article_fill_draft` 或 `article_status` |
| `status` 或 `state` | 下节状态机中的一个值。也接受 `result.status` / `result.state` |
| `code` 或 `errorCode` | `contracts.js` 的 `ARTICLE_ERROR_CODES`。也接受 `result.code` / `result.errorCode` |
| `error` | 人读失败原因 |
| `finishedAt` | 扩展写完回执的时间 |
| `result` | 可选明细：`runId`、`articleId`、`appmsgid`、`accountId`、`fingerprint`、`editorUrl`、`verifiedBy` |

独立回读通过时，`status` 必须是 `draft_verified`。`verifiedBy` 若存在，应为独立回读而不是「已填进编辑器」。

等待超时不会重试。CLI 自行合成这份回执并退出 4：

```json
{
  "id": "<jobId>",
  "ok": false,
  "status": "interrupted",
  "code": "WAIT_TIMEOUT",
  "timedOut": true,
  "error": "Timeout waiting for outbox <jobId> after <ms>ms",
  "outboxFile": "/absolute/agent-outbox/<jobId>.json"
}
```

## 状态机

编辑器填写、草稿落盘、公开发表是三件不同的事，不能混成一个成功态。

```text
accepted → editor_ready → draft_verified
                 ├─ needs_review
                 ├─ interrupted
                 └─ failed
publish_unconfirmed   发表是否发生无法确定（微信流程不应进入）
published_verified    公开发表已核验（微信流程禁止；CLI 不当成成功）
```

| 状态 | 含义 | 可否自动再投 `article_fill_draft` |
|---|---|---|
| `accepted` | 任务已收下，尚未完成 | 否 |
| `editor_ready` | 编辑器已填，草稿保存尚未独立回读 | 否 |
| `draft_verified` | 独立回读确认草稿已保存。唯一成功 | 不需要 |
| `published_verified` | 公开文章已核验。微信 MVP 不得产生 | 否 |
| `needs_review` | 要人看。含账号不符、候选草稿歧义、校验不一致 | 否 |
| `publish_unconfirmed` | 不能确定有没有点到发表 | 否。先只读 `check`，不要再写 |
| `interrupted` | 进程中断或 Outbox 超时 | 否 |
| `failed` | 已明确失败 | 否，先看 `code` |

`accepted`、`editor_ready`、`needs_review`、`publish_unconfirmed`、`interrupted` 都是防重放状态。看到它们时停机汇报。

## 退出码

`mapReceiptToExitCode(receipt)` 按下面的顺序判断，命中即停：

| 顺序 | 条件 | 退出码 | 调用方动作 |
|---|---|---|---|
| 1 | `status === "draft_verified"` | 0 | 可以汇报成功 |
| 2 | `code === "WECHAT_LOGIN_REQUIRED"` | 3 | 停机。请用户登录 `mp.weixin.qq.com`，不要重投 |
| 3 | `code === "CAPTCHA_REQUIRED"` 或 `code === "ORIGIN_HALTED"` | 2 | 停机。不要绕过验证码或风控页 |
| 4 | `status` 为 `needs_review`、`editor_ready`、`publish_unconfirmed`、`interrupted`，或回执 `timedOut` / `code === "WAIT_TIMEOUT"` / 错误文本为 Outbox 超时 | 4 | 停机汇报。禁止自动重试 |
| 5 | 其它（含 `failed`、`accepted`、`published_verified`、空回执） | 1 | 停机汇报 stdout 里的 `code` 与 `error` |

本地预检在写出 Inbox 之前就以退出码 1 结束，没有 Outbox。

`draft` 与 `check` 的 stdout 是一份 JSON：`ok`、`exitCode`、`extensionId`、`jobId`、`jobPath`、`outboxFile`、`receipt`。`ok: true` 只在退出码 0 时出现。`--dry-run` 则是 `dryRun: true` 加 `job`，且 `ok: true`，退出码 0。

## 内置九平台

PageLens 直接发布这 9 个平台，默认不调用外部 COSE 扩展：

| 平台 | 默认 | `--mode publish` |
|---|---|---|
| 微信公众号 | 只存草稿，并独立回读 `draft_verified` | 若平台列表里只有微信，CLI 本地拒绝，`WECHAT_PUBLISH_FORBIDDEN`。混合发布时微信仍强制草稿 |
| 知乎、小红书、B站、抖音 | 草稿（`skipPublish: true`） | 允许自动提交 |
| 掘金、CSDN、头条、网易号 | 只填编辑器 | 仍然只填编辑器（`skipPublish: true`） |

只请求微信时，`publish` 继续投递下面的 `article_fill_draft`。只要列表里有任一非微信内置平台，就改投一条 `article_multi_publish`。`--legacy-cose` 才回到 Doocs COSE 弹窗。

MCP：`article_publish_draft`、`article_publish_accounts`、`article_publish_status`。侧栏：`article_multi_draft`、`article_platform_accounts`。CLI：`publish`、`accounts`、`draft`、`check`、`status`。

## `article_multi_publish` 请求

`publish` 在包含内置非微信平台、且没有 `--legacy-cose` 时写入。无 token，`followUp` 恒为 `true`。

```json
{
  "id": "8b1d1b3e-aaaa-4222-8333-444444444444",
  "createdAt": "2026-12-09T00:00:00.000Z",
  "action": "article_multi_publish",
  "followUp": true,
  "mode": "draft",
  "platforms": ["微信公众号", "知乎", "掘金"],
  "title": "文章标题",
  "fromDoocs": true,
  "tabUrlIncludes": "localhost:8080",
  "sourceSelector": "#output",
  "htmlFile": "/absolute/renders/wechat.html",
  "markdownFile": "/absolute/article.md",
  "bundlePath": "/absolute/my-article"
}
```

未提供 `--html-file`、`--markdown-file`、`--bundle` 时 CLI 自动写 `fromDoocs: true`。扩展用它读取渲染 HTML、Markdown 和标题；`markdownFile` 与 `htmlFile` 由扩展自己读，CLI 不把正文塞进模型。混合平台且 `--mode publish` 时 `mode` 为 `publish`：运行时仍把微信改成草稿，且只对知乎、小红书、B站、抖音关闭 `skipPublish`。

共享 Inbox（`directed: false`）或 Job 上带 `token` 会被拒绝，`code` 为 `INVALID_INPUT`，不会开平台页。

回执带 `summary`（中文）、`wechat`（若请求了微信）和 `results`（每个非微信平台一条）。CLI 映射为：全部成功退出 0；微信 `WECHAT_LOGIN_REQUIRED` 退出 3；`CAPTCHA_REQUIRED` / `ORIGIN_HALTED` 退出 2；`needs_review`、`editor_ready`、`publish_unconfirmed`、`interrupted` 或等待超时退出 4；其余失败退出 1。

## `article_accounts` 请求

`accounts` 写入。只读，不发布。

```json
{
  "id": "8b1d1b3e-bbbb-4222-8333-444444444444",
  "createdAt": "2026-12-09T00:00:00.000Z",
  "action": "article_accounts",
  "followUp": true,
  "platforms": ["知乎", "掘金"]
}
```

省略 `platforms` 时扩展检查全部 9 个平台。回执的 `summary`、`loggedInPlatforms`、`notLoggedInPlatforms` 说明谁已登录。成功退出 0；等待超时退出 4。同样拒绝共享 Inbox 和 token。
