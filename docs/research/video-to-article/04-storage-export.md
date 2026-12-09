# 视频转图文：截图资产存储、侧栏渲染与导出

本文只设计「关键帧字节怎么存、侧栏怎么安全预览、怎样交给智库 / Obsidian / 公众号草稿」。不改代码。结论先说：

- 文章正文留在会话消息的 `text` 里，图片字节进 IndexedDB 独立资产库。Markdown 只用稳定引用 `![图注](asset:<id> "1:23")`。
- 侧栏不把 `asset:`、`blob:`、`data:` 交给 `marked` + DOMPurify 当图片地址。净化之后用脚本创建 `<img>`，`src` 只来自本扩展自己的 ObjectURL 缓存。
- 复制给飞书 / Notion / 公众号时，HTML 里的图片必须是公网 `https`。本地 `asset:` 和 `blob:` 粘贴后会丢图。
- 落到 Obsidian 时，Markdown 走现有 `writeLibraryText`；图片不能走 `writeText`。文件选择器模式可以仿 `exportCapturedProduct` 写 Blob；路径模式要另加二进制写入，不能把图塞回 Markdown。
- 发布不走 `cosePublish` 的「Markdown 当正文」。先收成文章包，再交给已有的公众号草稿规划。

## 和上游的交接

本层不选择抽帧通道，也不调用视觉模型。它只接收已经落地的帧和成稿。

| 上游交给本层的字段 | 用途 |
| --- | --- |
| 图片字节（PNG / JPEG / WebP） | 嗅探文件头后重压缩，写入资产库 |
| `tSec` 或 `m:ss` | 图注时间戳，侧栏跳转用 |
| 图注 | `alt` 与 `<figcaption>` |
| 成稿 Markdown | 正文消息的 `text`。模型只写引用，不写 base64 |

抽帧可以来自本机 ffmpeg / yt-dlp，也可以来自页面 `video` + canvas，或 CDP 截图。三条通道进本层之前都要变成内存里的图片字节。`extension/lib/agent/cdp-tools.js` 的截图返回 `data:image/jpeg;base64,...`，这只适合当次工具结果，不适合当文章资产的持久形态。

一篇发布稿默认仍然是 2–3 张正文图，外加可选封面。这是 `docs/research/article-workflow/04-content-pipeline-and-rendering.md` 里的规格（正文 16:9、长边约 1600、单张不超过 500KB）。资产库可以多留候选帧，发布包只挑子集。不要把十几张候选帧都送进公众号。

## 1. 为什么不能把十几张 base64 PNG 塞进会话 JSON

### 会话现在怎么存

`extension/lib/sessions.js` 把索引和当前会话 id 放在 `chrome.storage.local`（`INDEX_KEY` = `pl.sessions.index`，`ACTIVE_KEY`，`ACTIVE_WINDOW_PREFIX`）。会话正文在 IndexedDB `pagelens-data` / `kv`，键是 `pl.sessions.item.<id>`（`ITEM_PREFIX`）。`extension/lib/idb-kv.js` 的 `idbSet` 用结构化克隆写入；库打不开时 `idbSet` 返回 false，不抛错。

`writeSessionItem` 在 IndexedDB 失败时会把整份会话 `localSet` 回 `chrome.storage.local`。所以会话对象必须保持小。大图一旦进会话，失败回退会把 `chrome.storage.local` 重新撑满。

`extension/manifest.json` 有 `unlimitedStorage`，默认 10MB 的 `chrome.storage.local` 配额已经被放开。不能靠「会爆 10MB 配额」当作唯一理由。真正挡住大图的是下面几条已经写死的裁剪。

### 像素数据在落盘时会被丢掉或截断

`normalizeMessage` 只保留 `text`、`hasImage` 等字段：

- `text` 被切到 `MAX_TEXT`（100000 字符）。
- `hasImage` 只是 `Boolean(raw.image || raw.hasImage)`。`image` 字段本身不会进入存盘对象。

`extension/sidepanel/session.js` 的 `writeSessionRecord` 把 `session.messages` 交给 `saveSession`。`storeSession` 再走 `normalizeSession`。侧栏内存里的 `msg.image`（data URL）因此不会进 IndexedDB。重新打开会话后，用户气泡上的缩略图消失，只剩导出时的一句「（含截图，导出时未内嵌图片数据）」（`sessionToMarkdown`）。

`sessionStateFingerprint` 同样只哈希 `hasImage`，不哈希图片字节。这是对的：指纹不该跟着大图变。但它也说明当前持久化契约里没有像素。

运行轨迹更严。`stringifyRunContent` 遇到 `image_url` 部件直接换成「【截图】」，再切到 `MAX_TEXT`。`normalizeLoopMessage` 的工具内容上限是 `MAX_TOOL_CONTENT`（12000）。把帧塞进 tool 消息，同样留不下。

一张 1280 宽的视频帧，PNG 常常是几百 KB 到 1MB 以上。base64 还要再涨约 1/3。12 张 PNG 的 base64 是数 MB 到十几 MB，单张就可能超过 100000 字符。即使用新字段绕过 `normalizeMessage`，也会出现这些后果：

- `loadAllSessions` 用 `idbGetAll` 一次拉回索引里每个会话的完整正文。一个膨胀会话会拖慢历史列表。
- `estimateValueBytes` 把字符串按 UTF-16 估算（`length * 2`）。base64 在统计里比原始字节更大，清理面板会误判「会话」占满磁盘。
- 侧栏每次重绘把 data URL 赋给 `<img src>`（`extension/sidepanel/messages.js` 对 `msg.image` 就是这样做的）。十几张未压缩 PNG 会让面板卡顿，并且 data URL 字符串和图片解码各占一份内存。
- `chrome.storage.local` 的值必须能 JSON 序列化。Blob 放不进去。base64 字符串可以，但每次 `saveSession` 都要克隆整份会话。

`extension/lib/storage-maintenance.js` 开头已经写明：大对象留在 IndexedDB，`chrome.storage.local` 只留迁移标记、会话索引和同步墓碑。配音缓存和媒体归档是独立前缀（`dub-v2:`、归档前缀），有自己的字节预算（`STORAGE_LIMITS.maxDubCacheBytes` 250MB，`maxArchiveBytes` 500MB）。截图不该混进这两类，也不该混进会话正文。

`extension/lib/agent/artifact-store.js` 也不适合存图。它的记录是字符串分页（`DEFAULT_PAGE_SIZE` 6000），前缀 `pl.art.` / `pl.art.idx.`，给工具输出检索用。把图片塞进去会让 `searchArtifacts` 扫到二进制，孤儿清理也按文本句柄设计。

`extension/lib/clippings.js` 的 `saveClippingRecord` 把最多 1000 条剪藏放在 `chrome.storage.local` 的 `pagelens_clippings`。这里只适合放文章索引（标题、相对路径、资产 id 列表），不能放图片。

## 2. 推荐的资产库

沿用 `pagelens-data` 这一个库和 `kv` 这一个对象仓库，不要新开数据库。`DATA_VERSION` 现在是 1，加前缀不需要升级 schema。

### 键和记录

| 键 | 值 |
| --- | --- |
| `pl.v2a.asset.<assetId>` | 见下面的记录。`blob` 是 Blob，不是 base64 |
| `pl.v2a.idx.<sessionId>` | 该会话引用的 `assetId` 数组，供删除和导出 |

`assetId` 用 `plimg_` 加短随机串，字符集限制在 `[a-z0-9]`，避免进文件名时还要再清洗。

记录字段：

- `id`、`sessionId`、`articleId`（可空）
- `blob`：`image/webp` 或退回 `image/jpeg`
- `mime`、`width`、`height`、`bytes`
- `tSec`：秒，可空
- `caption`
- `createdAt`
- `sha256`：导出和发布包指纹用，不算进会话正文

`estimateValueBytes` 已经会读 `Blob.size`。统计不用把 Blob 读成字符串。

### 写入流程

1. 嗅探前 12 字节。规则直接复用 `extension/flows/product-capture.js` 的 `imageFile`：JPEG `FF D8 FF`，PNG 八字节签名，WebP 为 `RIFF` + `WEBP`。其他格式拒绝。
2. 入站上限沿用该文件的 `MAX_IMAGE_BYTES`（20MB）。超过就拒绝，不缩到会话里。
3. 用 `createImageBitmap` + `OffscreenCanvas` 重压缩。`extension/lib/clipboard.js` 的 `pngBlob` 已经用这对 API 把非 PNG 转成 PNG。资产库方向相反：长边压到 1600，优先 WebP；环境没有 WebP 编码器时用 JPEG。目标单张不超过 500KB，和文章流水线的正文图规格对齐。封面单独标记 `role: "cover"`，不写进正文 Markdown。
4. `idbSet` 失败则不要回退到 `chrome.storage`。正文仍可保存，卡片显示「图片未写入本机」。

Markdown 引用用这一句，时间放在 title，避免另造协议：

```markdown
![讲解到架构分层](asset:plimg_k3f9 "1:23")
```

选用 `asset:` 而不是 `pagelens-asset://`。后者像真实 URL，容易被 `resolveLinkHref` 或自动链接当成可打开地址。`asset:` 只在我们自己的替换函数里识别。正文里十几条这样的引用只有几十字，远低于 `MAX_TEXT`。

### 和现有清理打通

`inspectStorageUsage` 今天只区分配音缓存、媒体归档、`pl.sessions.item.` 和其他。`pl.v2a.asset.` 会掉进 `otherBytes`。实现时给它单独的 `assetBytes` / `assetCount`，设置页才能看见「图文截图」占了多少。

不要占用 `STORAGE_LIMITS` 里配音和归档的预算。建议单独上限，例如 200MB。超出时先删没有任何会话索引引用的资产，再按 `createdAt` 删最旧的。

删除挂钩对齐现有两处：

- `storeSession` 在会话被 `MAX_SESSIONS`（200）挤出时已经调用 `deleteSessionArtifacts`。同一处增加按 `pl.v2a.idx.<sessionId>` 删除资产。
- `deleteOrphanArtifacts` 用 `INDEX_KEY`、活动会话 id 和 `pl.art.idx.` 判断句柄是否还活着，并给新产物 `ORPHAN_ARTIFACT_GRACE_MS`（1 小时）宽限。资产库沿用这个宽限，避免刚截完帧、会话还没落盘就被清掉。

会话正文里只存引用。删除资产不会留下 base64 残骸。引用悬空时，卡片显示占位，不阻塞正文阅读。

## 3. 侧栏渲染和安全

### 现有渲染链不能直接拿来显示本地图

`extension/lib/markdown.js` 的 `formatAnswer`：

1. `marked.parse`（GFM、`breaks: true`、自定义 renderer）。
2. `DOMPurify.sanitize`，配置是 `USE_PROFILES: { html: true }`，额外允许 `button` / `details` / `summary`，以及 `class`、`data-t`、`data-q`、`type`、`target`、`rel`、`open`、`aria-hidden`、`aria-label`。
3. 模型输出的 `style` 默认丢掉。只有当次数学公式的 nonce 包装才留 `style`，并且拒绝 `url(`、`expression(`、`fixed`。

`resolveLinkHref` 把 `javascript`、`data`、`vbscript`、`file`、`blob`、`chrome`、`chrome-extension`、`about`、`edge` 直接判空，只留下 `http:` / `https:`。`decorateLinks` 和 `bindMarkdownLinks` 都走这个函数。`extension/lib/chrome.js` 的 `BLOCKED_PROTOCOLS` 同样包含 `blob:`、`data:`、`file:`。

`extension/manifest.json` 没有 `content_security_policy`。扩展页用的是 MV3 默认策略（`script-src 'self'`，`object-src 'self'`），默认不禁止 `<img>` 的 `blob:`。这只说明「扩展页显示自己创建的 ObjectURL」可行。它不表示可以把模型写出来的地址塞进 `src`。

因此：

- 不要把 `blob:` 或 `pagelens-asset://` 写进 Markdown，指望净化后还能显示。
- 不要为了预览去放宽 `resolveLinkHref`。那个函数是链接点击的安全边界。
- 图片节点在净化之后用 DOM API 创建，和现有时间戳按钮一样。

### 占位，再换成卡片

自定义 image renderer 不要输出 `<img src="asset:...">`。输出净化配置已经允许的按钮：

```html
<button type="button" class="pl-shot" data-asset="plimg_k3f9" data-t="1:23">讲解到架构分层</button>
```

这需要给 `formatAnswer` 的 `ADD_ATTR` 加上 `data-asset`。`data-t` 已经在名单里，时间戳跳转可以复用。在改名单之前，不要把资产 id 塞进现有的 `data-q`。`data-q` 是 `decorateInlines` 给「〔n〕」引用用的，点击会去 `state.pack.quotes`。

`extension/sidepanel/messages.js` 的 `fillBotBody` 顺序是 `formatAnswer` → `decorateInlines` → `bindMarkdownLinks` → `bindAnswerActions`。在 `decorateInlines` 之后、`bindAnswerActions` 之前插入一步 `hydrateAssetCards`：

1. 找到 `.pl-shot[data-asset]`。
2. 校验 id 字符集。对不上资产库的，换成纯文本图注。
3. 换成 `<figure class="pl-shot-card">`，里面是脚本创建的 `<img>` 和 `<figcaption>`。
4. 图注里再放一个 `class="ts"`、`data-t` 为时间戳的按钮。
5. 接着执行现有的 `bindAnswerActions`。它已经对 `.ts` 调用 `injectVideo(state.tab.id, "seek", { seconds })`。`injectVideo` 在 `extension/lib/chrome.js`，转到页面里的 `plVideo`。卡片不用另写一套跳转。

`<img>` 的 `alt` 用图注。不设置来自 Markdown 的任意 `src`。

### ObjectURL 缓存和释放

仓库里已有正确的成对用法，不要再发明：

- `extension/lib/timeline-archive.js`：播放时 `createObjectURL`，结束 `revokeObjectURL`。
- `extension/lib/streaming-audio-player.js`：换轨和停止时释放，失败路径也 `revoke`。
- `extension/lib/agent/browser-api-tools.js` 有 60 秒后释放的临时 URL。截图卡片生命周期更长，不要照搬这个定时器，否则滚动回来的图会裂。

建议一个模块级 `Map`：`assetId → { url, users, lastUsed }`。

- 同一 id 在同一次面板生命周期里只 `createObjectURL` 一次。灯箱放大复用这个 URL，不要为预览再造一个。
- `users` 是当前 DOM 里还挂着这个 URL 的 `<img>` 数量。重绘消息列表时，旧节点先减计数，新节点再加。
- 计数到 0 不立刻释放。设一个小 LRU（例如 24 条，大约两篇稿的候选帧）。挤出或切换会话时 `revokeObjectURL`。
- `pagehide` 时全部释放。
- URL 不写入 IndexedDB、不同步进 Markdown、不进剪贴板。

放大用侧栏里的 `<dialog>`，只放大这张图，并保留同一个时间戳按钮。不要 `window.open(blobUrl)`，也不要做成 `<a href="blob:...">`。那会撞上 `resolveLinkHref` 和 `BLOCKED_PROTOCOLS`。

灯箱的关闭只隐藏对话框，不释放仍被卡片使用的 URL。

## 4. 复制 Markdown 和带图富文本

### 现有剪贴板能做什么

`extension/lib/clipboard.js` 的 `writeClipboardRich` 在侧栏文档里写一个 `ClipboardItem`，类型是 `text/plain`、`text/html`，可选一个 `image/png`。非 PNG 会先画到 `OffscreenCanvas` 再变成 PNG。权限走 `requireOptionalFeature("clipboardWrite")`。没有 `ClipboardItem` 时降级为 `writeText`，图片丢失。

同一 `ClipboardItem` 里的多种 MIME 是同一种内容的不同表示，由粘贴端选一种。所以「HTML 文章 + 一张 PNG」经常变成只贴出那张图，或者只贴出文字。多图文章不要附带 `image` 字段。

读回函数 `readClipboardRich` 把 HTML 切到 `MAX_HTML`（20000）。PageLens 自己再读一次剪贴板，长文和图片都会被截掉。发布载荷不能从剪贴板读回来。

Service Worker 路径更窄。`extension/lib/clipboard-sw.js` 的 native 策略见到 `image` 直接抛「native 不支持图片」。offscreen 还和配音共用唯一文档，被占用时不会抢。图文复制按钮放在侧栏，调用 `writeClipboardRich`，不要经 SW native。

今天消息上的复制（`messages.js`）是：

```js
writeClipboardRich({ text: msg.text, html: formatAnswer(msg.text) })
```

`formatAnswer` 会把不安全的图片地址清掉。对含 `asset:` 的成稿，这个按钮只能复制到没有图的 HTML。图文复制要单独做，不能复用这一行。

### 三种复制，粘贴结果不同

| 动作 | 写入 | 飞书 / Notion / 公众号 |
| --- | --- | --- |
| 复制 Markdown | 只写 `text/plain`。引用仍是 `asset:`，或在已经落盘时改成相对路径 | 得到源码，不会出图。适合再贴回 PageLens 或 Obsidian |
| 复制带图富文本（可发布） | `text/plain` 是纯文本，`text/html` 里每张图都是 `https` | 飞书和 Notion 通常会去拉公网图。公众号编辑器会把图转到自己的图床；外链不是最终地址 |
| 复制内嵌 data URI | HTML 的 `src` 是 `data:image/webp;base64,...`，并设总大小上限（建议 4MB，超出就拒绝并提示改走公网图） | 体积大，而且不少编辑器会剥掉 `data:`。不能当公众号主路径 |

公众号丢图的条件，`docs/research/article-workflow/04-content-pipeline-and-rendering.md` 已经记过：微信优先走编辑器接口；接口不可用且正文含图时，粘贴兜底可能丢图。封面还要等正文图变成 `mmbiz` 域名之后才能选。所以「侧栏复制富文本」只是人工粘贴的快捷方式。自动存草稿必须走文章包里的 `renders/wechat.html`，图片 src 已经是上传后的公网地址。

内嵌 data URI 还有一个实现限制：`writeClipboardRich` 的 `image` 参数只会变成单独的 `image/png`，不会把多张图嵌进 HTML。多图 data URI 要在调用前自己拼进 `html` 字符串。

## 5. 保存到智库和 Obsidian

### 文本路径已经通

`extension/lib/library.js` 的文稿根目录有两种模式：

- `path`：Native Host `nativeFs({ action: "writeText" })`。
- `picker`：File System Access。句柄存在另一个库 `pagelens-fs`，键 `libraryRoot`。

两条路径都经 `writeLibraryText`。它要求扩展名属于 `TEXT_FILE_EXT`（`extension/lib/fs-path.js`：`md`、`txt`、`vtt`、`json`、`srt`、`csv`），正文不超过 `MAX_FS_TEXT`（400000 字符）。`native/pagelens-host.mjs` 的 `writeText` 用同一份扩展名白名单和同一上限，写的是 UTF-8 文本。

已有落点：

- 会话：`sessionNoteRelPath` → `PageLens/sessions/<day>-<slug>-<short>.md`，正文用 `sessionToObsidianMarkdown`，由 `writeSessionNote` 写入。
- 剪藏：`clippingNoteRelPath` → `PageLens/clippings/<day>-<slug>-<short>.md`，由 `writeClippingCard` 写入。日记追加走 `appendClippingToDailyNote`。

一篇图文不要写进「会话导出」那份 Markdown。`sessionToMarkdown` 对 `hasImage` 只会写「导出时未内嵌图片数据」，不会带出帧。

建议目录，和上面两个并列：

```text
PageLens/articles/<YYYY-MM-DD>-<slug>-<shortId>/index.md
PageLens/articles/<YYYY-MM-DD>-<slug>-<shortId>/assets/<assetId>.webp
```

`index.md` 用和剪藏相同的 YAML 头（`title`、`date`、`source`、`url`、`clipping_id` 或这里的 `article_id`）。正文里的 `asset:` 在写入前换成相对路径：

```markdown
![讲解到架构分层](assets/plimg_k3f9.webp)
```

Obsidian 能显示这种相对路径。默认不改成 `![[...]]`，因为同一份 `source.md` 还要进知乎和文章包。时间戳可以留在图注文字里（「1:23 讲解到架构分层」）。Vault 里没有 PageLens 的跳转按钮。

`index.md` 用 `writeLibraryText`。400000 字符对图文足够。

### 图片路径现在不通

`writeText` 拒绝 `.webp` / `.png` / `.jpg`。不能把图片 base64 再塞进一个 `.md` 或 `.json` 来绕过，那会把 `MAX_FS_TEXT` 和 Vault 一起撑大。

可行写法有两条，都要新函数，都不能改现有 `writeText` 的白名单：

1. **picker 模式。** 仿 `exportCapturedProduct`：`getDirectoryHandle("assets", { create: true })`，再 `createWritable()` 写 Blob。该函数已经会检查魔数、限制 20MB、最多 4 路并发，并把相对路径记进 `imageFiles[]`。图文导出复用这个写文件方式，根目录改成文稿库里的文章目录，而不是商品导出目录。
2. **path 模式。** Native Host 增加单独的 `writeBytes`（或同等名字）：仍走 `safeJoinRoot`，校验魔数和大小，只允许 `webp` / `jpg` / `png`，禁止覆盖到 `md` 文本通道。在这个动作落地之前，路径模式的「保存到 Vault」应直接失败并说明原因，不要静默只写 Markdown、让用户以为图已经在 `assets/` 里。

删除用已有的 `deleteLibraryFile`。它两条模式都能删单个相对路径。删文章时先删 `assets/` 下每个文件，再删 `index.md`。

Chrome 书签（`saveToChromeBookmarks`，文件夹名 `PageLens 智库`）只能存一个 URL，存不了图。图文的本地索引仍放 `pagelens_clippings` 这种小记录，或者只依赖 Vault 里的文件。不要把文章正文再复制进 `chrome.storage.local`。

## 6. 接到公众号草稿和 COSE

### 现在这条桥接吃不下图文

`extension/lib/agent/companions.js` 的 `cosePublish`：

- 要求 `title` 和 `markdown`（或 `content`）。
- 调页面上的 `window.$cose.addTask`。
- `post.content` 和 `post.markdown` 都是同一段 Markdown。没有 `html`、`wechatHtml`、封面或图片数组。
- `onComplete` 一回调就 `resolve`，返回 `{ ok: true, platforms }`。这里的 `ok` 只表示调用没抛错，不是草稿保存成功。

把带 `asset:` 的成稿送进去，富文本平台会看到坏链，知乎会看到无法显示的本地引用。这条函数保持给旧的纯 Markdown 平台调用，不作为视频转图文的发布入口。

`tools/doocs-publish.mjs` 做的是另一件事：通过 agent inbox 的 `bridge_call`，在已经打开的 Doocs 预览标签上点「发布」、用 `set_checks` 勾平台。不加 `--confirm` 就是 dry-run。它不生成 HTML，不上传图片，也不读 Markdown 文件。预览页里还没有带公网图的成稿时，跑这个脚本没有意义。

`extension/flows/` 当前是商品抓取和各店铺上架，没有 `article-publish` 目录。公众号草稿的状态机还在 `docs/research/article-workflow/` 的规划里，不在这条代码路径上。视频转图文不要在侧栏里新写一套平台填充。

### 文章包是交接物

`docs/research/article-workflow/04-content-pipeline-and-rendering.md` 把发布物定义成和 `exportCapturedProduct` 一样的形状：清单 JSON 加旁边的 `images/` 目录。视频转图文按这个目录交：

```text
article-bundle/<date>-<slug>/
  article.json
  source.md
  images/
    cover.webp
    body-01.webp
  renders/
    wechat.html
    clean.html
    plain.txt
  expect.json
```

从资产库生成时：

1. 选出封面和 2–3 张正文图（用户可改选，候选帧仍留在 IndexedDB）。
2. 把选中的 Blob 写成 `images/<role>.<ext>`。失败的 id 单独列出，不假装成功。这是 `exportCapturedProduct` 对 `failed[]` 的做法。
3. `source.md` 里对应引用改成公网 `https`。未上传完的图不要留 `asset:`，也不要留 `./images/...`。文章流水线要求主稿只引用公网 URL，本地路径只出现在包内文件和 `article.json` 的 `imageFiles[]`。
4. `wechat.html` 用那份文档里的路线 1：本机固定版本的 Markdown 渲染加主题 CSS 内联。不要用扩展里的 `formatAnswer`。那条链没有公众号要的内联样式，而且会把图片地址清掉。Doocs 只留作对照，直到表、代码、引用、图、公式的金样本对齐。
5. 指纹覆盖正文、图片字节或 URL、变体和渲染器版本。时间戳按钮和侧栏视口不要进指纹。

平台差异沿用那份文档的表，这里只记和截图有关的几条：

- 微信吃 `wechatHtml`。去掉与标题相同的开头 `h1`。可见文字超过 300 的引用拆掉。摘要最多 120 字。载荷大约 5MB，十几张未压缩 PNG 会顶满，所以必须先压到 500KB 并限制张数。正文图由微信转存；封面从已转存的图里选。
- 知乎、掘金、CSDN 吃 Markdown，不吃微信 HTML。发给它们的是换成公网 URL 之后的 `source.md`。
- 小红书长文标题按码点截到 20，排版规则是「一键排版 / 黑白极简」。外链图不是最终展示地址。
- 会真正点「发布」的平台和只存草稿的平台不要混在一次默认动作里。视频转图文的默认动作是草稿。`doocs-publish.mjs` 的 `--confirm` 和 `cosePublish` 的 `ok: true` 都不是草稿核验。

`docs/research/article-workflow/05-synthesis-and-roadmap.md` 的 Phase 1 是微信单账号、单稿、只存草稿，并用独立回读核对标题、正文、图片和封面。视频转图文的发布验收就用这一条：侧栏能预览本地帧，不等于草稿里看得到图。Phase 2 才用同一文章包去掉对 Doocs 复制按钮的依赖。Phase 3 再把知乎 Markdown 和图床、B 站、小红书、抖音接上。在那之前，图文产物停在文章包，不自动多平台发布。

上传仍然用现有的按日对象存储脚本那一类确定性步骤：环境变量提供凭证，上传后对公网地址做 HEAD，写清单。凭证不进扩展存储，不进本文。对象键按内容摘要生成，避免同一帧重复上传。扩展不内嵌第二套微信渲染器。

## 7. 实现顺序

只列本层要补的缝，不提前做发布器。

1. **资产库和侧栏卡片。** `pl.v2a.asset.` / `pl.v2a.idx.`，压缩，`data-asset` 占位，ObjectURL 缓存，时间戳走 `bindAnswerActions`。会话删除和 `inspectStorageUsage` 接上。此时没有导出。
2. **保存到文稿库。** picker 模式写出 `index.md` + `assets/`。path 模式在二进制写入出现之前明确失败。
3. **文章包。** 从资产库抽出封面和正文图，改写为公网 URL，交给已规划的微信草稿。复制按钮分成「Markdown」和「公网图 HTML」两种。data URI 粘贴只作为有体积上限的人工兜底。

不在这三步里做的事：改 `normalizeMessage` 去保存 data URL；放宽 `resolveLinkHref`；让 `writeText` 接受图片扩展名；让 `cosePublish` 直接发 `asset:` 正文；在扩展里再写一套微信 HTML 渲染。

## 证据

| 主张 | 位置 |
| --- | --- |
| 会话正文在 IndexedDB，索引在 `chrome.storage.local`；`text` 上限 100000；`image_url` 变成「【截图】」；落盘只留 `hasImage` | `extension/lib/sessions.js`：`ITEM_PREFIX`、`MAX_TEXT`、`stringifyRunContent`、`normalizeMessage`、`sessionToMarkdown`、`writeSessionItem`、`storeSession` |
| 侧栏保存前内存里仍有 `msg.image`，指纹不包含字节 | `extension/sidepanel/session.js` `sessionStateFingerprint`、`writeSessionRecord`；`messages.js` 用户气泡 `img.src = msg.image` |
| 大对象与配额统计、配音 / 归档预算、孤儿清理 | `extension/lib/storage-maintenance.js`：`STORAGE_LIMITS`、`estimateValueBytes`、`inspectStorageUsage`、`deleteOrphanArtifacts` |
| Blob 可以进 `pagelens-data` | `extension/lib/idb-kv.js` `idbSet` |
| 工具产物是文本分页，不是图片库 | `extension/lib/agent/artifact-store.js` |
| 剪藏索引最多 1000 条，在 `chrome.storage.local` | `extension/lib/clippings.js` `CLIPPINGS_STORAGE_KEY`、`saveClippingRecord`、`writeClippingCard` |
| Markdown 净化与时间戳跳转 | `extension/lib/markdown.js` `formatAnswer`、`resolveLinkHref`、`decorateInlines`；`messages.js` `fillBotBody`、`bindAnswerActions`；`chrome.js` `injectVideo`、`BLOCKED_PROTOCOLS` |
| 剪贴板一种 Item、PNG 转换、读回截断、native 不支持图片 | `extension/lib/clipboard.js`；`extension/lib/clipboard-sw.js` |
| 文稿只能写文本扩展名 | `extension/lib/library.js` `writeLibraryText`；`extension/lib/fs-path.js` `TEXT_FILE_EXT`、`MAX_FS_TEXT`；`native/pagelens-host.mjs` `writeText` |
| 二进制落盘的现成样子是商品导出 | `extension/flows/product-capture.js` `imageFile`、`MAX_IMAGE_BYTES`、`exportCapturedProduct` |
| 发布桥接不带 HTML / 图片；Doocs 脚本只勾选平台 | `extension/lib/agent/companions.js` `cosePublish`；`tools/doocs-publish.mjs` |
| 公网图、文章包、微信草稿约束、分阶段路线 | `docs/research/article-workflow/04-content-pipeline-and-rendering.md`；`docs/research/article-workflow/05-synthesis-and-roadmap.md` |
| 扩展声明了 `unlimitedStorage`，且没有自定义 CSP | `extension/manifest.json` |

本文件是设计说明。没有改上述任何实现，也没有写入凭证、内网地址或真实对象存储主机名。
