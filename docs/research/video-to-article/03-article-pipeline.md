# PageLens 视频转图文文章生成管线

在当前视频的音视频工具中新增「生成图文文章」。一次操作取得完整文稿、规划篇章与配图、生成可编辑草稿，并输出能打开原视频对应位置的图文。首版以本地预览和 Markdown 连同图片导出为交付，微信通过现有文章发布设计的草稿接口接入。截图可用时即使没有视觉模型也保留有价值的画面，截图不可用时仍交付带可靠时间锚点的正文。

证据取自当前工作区。简报基线为 `6bf294aa`，读取时 `HEAD` 为 `aec18024`，下文分析的六个核心文件与简报基线内容一致。新增数据结构、参数和性能数字均为设计值。 [产品功能地图](../../feature-map.md)

## 1. 两条总结链路与多模态入口

| 现有链路 | 源码行为 | 本方案复用点 |
| --- | --- | --- |
| 网页、X 长文、PDF 全文总结 | `createArticleSummaryLoop()` 固定发起时的 `tabId/windowId/url`，通过 `loadTabPack(..., { summarySource: true })` 读取正文，读前读后复核原标签。`runArticleSummary()` 拒绝截断的来源。原文放得下就一轮直送，剩余会话预算最多 4,096 tokens。未知模型窗口会先试一次原文，超估算时省略历史。遇到上下文错误先去掉已经带入的历史或缩减预算。`chunkEnd()` 按完整消息的估算预算二分边界，优先贴近段落，保住代理对。`segment → reduce → final` 按原文顺序归并，多轮压不动则报错。中间每段输出上限取模型输出预算、`max(128, floor(inputTokens / 4))` 和 4,096 的最小值。循环用 `streamTurn()` 跟踪各轮，只有终稿向界面推正文增量，全程没有浏览器工具。 | 固定来源、估算消息预算、限额回退、停止信号、区分中间进度和正文。 [侧栏文章循环](../../../extension/sidepanel/article-summary-loop.js) · [文章总结](../../../extension/lib/article-summary.js) |
| 视频全文总结 | `startSummarizeVideo()` 复用 `complete` 文稿，必要时 `startTranscribe()`，然后把 `caps.text` 和文本模型交给 `summarizeTranscript()`。`splitTranscript()` 按配置的纯文稿预算切分，默认 200,000 tokens，有效配置范围 1,000–2,000,000。指令、标题和输出另计。超过预算才分段，每批并行两段，按段序合并，空段重试一次，超过 8 轮或字符数未减少则报错。各阶段请求 `maxTokens: 16384`，分段用 `completeChat()`，有 `onDelta` 时末轮用 `streamChat()`。末轮要求按主题解释观点、论据与限制，时间轴只在文末补充 3–6 个原有位置。侧栏指标以原始文稿和最终文本的估算值计数，分段与重试的实际消耗未累计。 | 复用全文入口和流式反馈。文章写作自行保留结构化 cue，与视频摘要的压缩笔记分开。 [视频入口](../../../extension/sidepanel/video-actions.js) · [转写总结](../../../extension/lib/summarize-transcript.js) · [预算配置](../../../extension/lib/storage.js) |
| 模型预算 | `resolveModelContext()` 依次使用模型配置内的限制、权限已就绪时短超时查询模型目录、内置精确模型 ID 表、32,768 估算值。输出预留 `max(1, min(maxOutputTokens 或 8192, 8192, floor(contextTokens / 8)))`。若有总窗口，输入上限取总窗口减输出与独立输入上限的较小值。若只有输入上限则以此为起点。再扣 `min(4096, ceil(inputLimit × 5%))`。`estimateTokens()` 对匹配的中日韩字符按约 1.2 token/字，其他内容按约 3.8 个 JS 代码单元/token。`estimateMessagesTokens()` 加每条消息封装开销，图片按固定 256 估算。 | 将提示词、结构约束、邻章上下文与输出预算一起计算。估算值只用于规划，按服务返回的实际使用量校准。 [窗口预算](../../../extension/lib/model-context.js) · [Token 与传输](../../../extension/lib/openai.js) |
| 视觉调用 | 两条总结链路都使用调用方给定的模型，现有视频入口明确选 `text`。普通侧栏对话在 `session.image` 存在且视觉配置就绪时，调用 `resolveModel(settings, "multimodal")` 并用 `multimodalUserContent()` 加一条截图消息，再交给 `streamTurn()`。`resolveModel()` 在启用 `multimodalSameAsText` 时返回 `settings.text`，否则返回 `settings.multimodal`。`isModelReady()` 验证连接配置，图片能力仍需实际响应确认。尺码图实现已有图片 MIME/字节校验、图文消息和 JSON 解析可参考。 | 独立发起视觉提取回合，正文仍用 `text`。 [普通对话截图入口](../../../extension/sidepanel/agent-loop.js) · [模型配置](../../../extension/lib/storage.js) · [视觉结构化实例](../../../extension/lib/size-chart.mjs) |

`prompts.js` 的 `languageInstruction()` 可沿用输出语言设置，`wrapUntrusted()` 与 `UNTRUSTED_RULE` 用来隔离字幕、OCR 和页面引用。`packToContext()` 只取视频文稿前 9,000 字符，并显式提示不能据此总结整部视频。全文管线直接取结构化文稿。 [提示词与时间格式](../../../extension/lib/prompts.js) · [外部内容包装](../../../extension/lib/untrusted.js)

视频摘要回答「讲了什么、依据是什么」。图文文章还要决定读者先知道什么、在哪里看图、图中哪些细节支撑正文，以及读者如何沿证据回到原片。摘要允许把多个近似观点压成一条并仅给文末索引，文章需要保留结论的前提、步骤顺序和关键例外，并把相关 cue 与画面绑定到具体段落。外观相似的截图可以去重，同一个结论的文字与画面证据应一起保留。

## 2. 四阶段生成管线

### Step 1 · 获取完整文稿并锁定视频

点击时固定 `videoKey`、发起的 `tabId/windowId`、规范化来源链接、时长和播放器标识。每次准备从页面取帧时校验原标签及同一视频，避免 SPA 换集、用户切标签或重试后混入别的视频。可复用 `videoIdentity()`，分集、多个播放器或同 URL 换源再补充媒体标识和时长校验。若标签消失但已经有完整文稿，继续生成正文，剩余页面截图记为缺失。 [视频标识](../../../extension/lib/library.js) · [媒体绑定与路由](../../../extension/sidepanel/tab-context.js)

1. 优先复用媒体包中同源且 `complete === true` 的 `captionsCues`。需要重新加载时调用 `transcribeTab()`，它读取完整字幕缓存、文稿目录与可复用的音频转写缓存。目录的 `readVideoDocFiles()` 目前对 `audioOnly`/ASR 来源有限制，不能把目录里的任意 `original.vtt` 都视作可复用平台字幕。 [缓存及文稿入口](../../../extension/lib/captions.js) · [文稿目录读取](../../../extension/lib/library.js)
2. 未命中时走 `acquireFullTranscript()`。媒体助手优先取站点字幕，字幕缺失时用 `yt-dlp` 获取音轨，`ffmpeg` 切成约 300 秒 WAV 片段。客户端先验覆盖无缺口，再按片发送 ASR，用 `formatTranscript(segments, part.start)` 回填全片时间，最后归并为完整文稿。直播未结束时现有文稿入口会拒绝。已下载的纯音频分片只能作 ASR 输入。 [全文文稿](../../../extension/lib/full-transcript.js) · [ASR 与时间归一化](../../../extension/lib/asr.js) · [媒体助手](../../../tools/media_helper.py)
3. 保存 `Transcript { videoKey, durationSec, source, complete, cues[] }`，每条 cue 以 `cueId/startSec/endSec?/text/timeQuality` 表示，保留秒以下精度供采帧，渲染时转成 `[04:12]` 或 `[1:04:12]`。`formatTranscript()` 的当前显示格式会生成 `[4:12]` 一类标记，补零由文章渲染层处理。纯文本 ASR 响应经 `segmentsFromTranscription()` 可产生起点为 0 的单条伪 cue，其画面定位精度只能标 `part` 或 `unknown`。旧缓存只有 `text` 时，能可靠解析既有时间标记就恢复索引，无法确认时仍可写正文，对应证据省略精确时间和自动取帧。缺完整文稿时显示获取失败或另行生成明确标明覆盖范围的片段稿。 [ASR 输出处理](../../../extension/lib/asr.js) · [当前时间格式](../../../extension/lib/prompts.js)

### Step 2 · 规划文章章节和证据截图

规划模型读取 cue 及 ID。短片一次扫描，长片先按话题、句子边界和实际可用预算分窗，建议原文每窗至多约 8k tokens，边界共享约 20–30 秒、用 cue ID 去重。每窗输出按时间排序的主题、事实和限定条件、证据 cue ID、候选截图时段以及视觉类型。全局规划以各窗结构化结果生成篇章主线和证据分配表。章节可以按读者所需的逻辑排序，来源区间始终指向原视频，跨段引用单独列证据。编排结果包含稿末主题，避免预算耗尽时只覆盖前半部。

```json
{
  "sectionId": "s02",
  "title": "确认重试命中缓存",
  "startSec": 240,
  "endSec": 314,
  "evidenceCueIds": ["c061", "c064"],
  "figures": [{
    "figureId": "s02-f01",
    "cueIds": ["c064"],
    "t_start": 249,
    "t_end": 255,
    "kind": "code",
    "reason": "日志面板同时展示首次请求与第二次请求的缓存状态"
  }]
}
```

应用层分配章节与图位 ID 并校验模型结果。主区间满足 `0 ≤ startSec < endSec ≤ durationSec`，图位窗口落在相应主区间或显式登记的次级证据区间，`cueIds` 必须存在。按 3–10 秒窗口挑开头、中间、结尾至多 3 帧。对字幕中的「这张图」「第二列」「执行后出现」等提示，提高演示、切换、结果对照的优先级。规划仅给出选图理由和预期，不把可能出现的画面写成已发生事实。

纯口播访谈基线为 0 张正文图。只有屏幕、板书、可读道具或受访对象特写能提供独立证据时才留下图。同一发言者重复镜头和只有字幕文字变化的画面去重。首页封面若用户选择，可独立保留 1 张。一般内容默认每章 0–2 图，演示密集长片首版最多 10 个送审图位，同类画面优先保留最清晰、离证据 cue 最近的一张。讲话中只有「见图」而画面未提供新信息，直接删除图位。

### Step 3 · 取帧、去重与可选视觉提取

取帧按 `figureId` 回填真实 `capturedSec`、来源通道、宽高、摘要和状态。优先复用本机可读的含视频轨素材，其次用已获准的播放器 Canvas。网页动态演示只有在播放器元素截图通道不适用且能唯一定位目标时才走隔离标签的 CDP。三条通道共用同一图片契约，重试与选择逻辑保持确定性。

| 通道 | 仓内证据与接线 | 采用条件 |
| --- | --- | --- |
| 本机 `yt-dlp` / `ffmpeg` | `tools/media_helper.py` 已有下载、作业取消、时长检查和 FFmpeg 流程，当前 `download_source_file()` 选择 `bestaudio/best`，转写流程切 WAV 并移除源文件。新增受限的取帧作业，显式获得带视频轨的素材，同一媒体只拉取一次，对候选窗定点解码，按实际帧 PTS 对齐视频起点。 | 已有视频文件或可下载且覆盖齐全的视频优先。仅有缓存 WAV、站点拒绝或时间轴对不齐时转下一通道。下载时间计入首字路径或延迟配图。 [媒体助手](../../../tools/media_helper.py) |
| 浏览器 `<video>` / Canvas | `injectVideo()` 调用 `plVideo()`，已支持 `seek`，`media.capturePoster` 已能在部分视频以 Canvas 读取 160px 封面。新增在独立受控播放上下文中 seek，等待 `seeked` 和解码就绪，优先以 `requestVideoFrameCallback()` 的 `mediaTime` 确认目标帧，并保留限定超时。 | 起始时间轴稳定，像素读取授权有效。跨域污染、加载超时、广告/换源发生时标记缺帧。自动取帧不拖动用户原播放器。 [注入入口](../../../extension/lib/chrome.js) · [播放器与封面](../../../extension/lib/video-pick.js) · [HTML Canvas 规范](https://html.spec.whatwg.org/multipage/canvas.html) · [视频帧回调规范](https://wicg.github.io/video-rvfc/) |
| CDP 元素截图 | `cdpScreenshot()` 支持 selector/clip，通过 `Page.captureScreenshot` 返回截图并管理 debugger lease。建议对可独立打开并锁定时间的已授权任务标签，裁剪播放器的确定区域，截图前后核对 URL、媒体身份与时间。 | 用于浏览器已显示且允许捕获的视频，裁剪掉聊天、播放控件和页面其余区域。现有 `captureTab()` 可能切活动标签，留给用户显式截图。受保护内容、截图策略拦截、黑帧或背景页面无法解码时使用缺帧降级。 [CDP 截图](../../../extension/lib/agent/cdp-tools.js) · [窗口截图](../../../extension/lib/chrome.js) · [Chrome 调试器 API](https://developer.chrome.com/docs/extensions/reference/api/debugger/) |

每窗先用便宜的图像信号去掉黑帧、过场、模糊、全屏控件遮挡及用户界面外溢。对裁掉字幕带的画面算感知哈希以去除幻灯片重复，只有字幕带属于待证明的 UI 状态时保留该区域。MVP 用分辨率、亮度/清晰度、时间偏差和相似度作为可调参数，先用 PPT、录屏和访谈夹具校准。给 VLM 的编码宽度默认 1,280px，细字允许用同帧较高分辨率的局部裁剪重读一次，保留原截图与裁剪位置。取帧秒数必须落在候选窗，超出窗即舍弃或重取。页面通道的时间来源和误差一并记录。

用 `isModelReady(resolveModel(settings, "multimodal"))` 判断是否进入 VLM 阶段，按图调用 `streamTurn()`，以 `multimodalUserContent()` 发送一张图、`figureId`、少量邻近 cue 与提取要求。候选图先在本地去重，模型只收通过筛选的播放器裁剪图。聊天 Trace 及正文提示仅使用图像引用或提取结果。要求返回可校验的 `VisualEvidence { figureId, readable, kind, observations[], uncertainties[], captionHint }`。每条 observation 含可见文字或结构、区域、可读性，附与相邻语音的关系 `same / supplements / conflicts / unclear`。检查 ID、长度、枚举、返回截断及空内容，拒绝生成 URL、动作或工具调用。 [图文请求与流式结果](../../../extension/lib/openai.js) · [尺码图结构化实例](../../../extension/lib/size-chart.mjs)

| 画面类型 | 补到正文的证据 | 写作约束 |
| --- | --- | --- |
| PPT / 白板 | 标题、关键词、口播省略的定义或对照项 | 标记「画面列出」，截图中缺失的论据仍由字幕支撑 |
| 代码 / 操作录屏 | 可读命令、关键参数、控件名称和可见结果 | OCR 不确定的字符或命令须保留缺口，完整步骤以相应画面或 cue 为依据 |
| 架构图 | 可见节点、箭头方向和标注的边界 | 画面遮挡或箭头歧义时在图注或审校中标注 |
| 表格 / 图表 | 列名、单位、明确可读的少量关键单元格与趋势 | 数字连单位保留来源，模糊单元格不推算。视觉与口播冲突时并列证据交审校 |

未配视觉模型、所选模型拒绝图片、单图超时或读图结果低可信时，`visualStatus` 记为 `skipped` 或 `failed`，写作模型只读字幕证据。通过本地图像筛选的截图仍可作示意，图注只描述所绑定的片段主题与实际时间，如「演示第二次请求的步骤画面 [04:12]」。正文不得引用未识别的屏中文字或数字。没有可信截图时移除图位，保留基于 cue 的跳转。整次作业遇到明确的模型不支持图片时停止余下 VLM 请求。

### Step 4 · 分章写作与确定性排版

全局提纲冻结读者、主线、术语表、章节顺序、各章可使用事实与已批准的图位。每章请求只带该章 cue（必要时按段落继续分块）、相邻章各一条承接提要、限定证据和模板。删除赘词、重述及开场寒暄，按「结论与条件 → 原理或论据 → 示例与限制」组织。教程按实际操作依赖排序。长章保留矛盾和例外，短章以最少语句交代过渡。遇到上下文拒绝时按原 cue 边界缩小当前窗或章节，重试保留章节和图位 ID，鉴权及限流分别处理。

模型给 Markdown 草稿和有序的证据引用，以 `[[FIG:s02-f01]]` 指定出图位置，以 `[[CUE:c064]]` 指向源句。渲染器解析占位符，核对证据属于当前章节的可用集合、每个图位最多使用一次、对应资产已写入并校验通过，再生成图片、图注、相对链接和可点击的 `[04:12]`。截图跳转用 `capturedSec`，引述跳转用其 cue 的 `startSec`。以 YouTube `t=`、B 站 `t=` 等站点适配器生成链接时保留必需的分集参数，只取公开的规范化 URL。无通用深链的站点在 PageLens 预览中跳已绑定播放器，导出显示时间和原片 URL。模型输出里的未知图位剔除并在审校记录标记，缺图旁不留下孤立图注或「见下图」。

1–2 小时按源内容自适应产生约 6–12 章，并行最多 2 章。首章有可用证据即进入流式写作，其余章按章准备、按提纲顺序组装。所有章节都使用同一术语、事实归属与过渡计划，重叠的 cue ID 由全局计划指定主章。最后一次仅以提纲、承接提要、术语与冲突清单生成导语、结语和少量定点修订，应用层核对全部章节、证据引用与图文绑定。若某章失败，保留已校验章节并点选重试。导出草稿如含缺章须显式标注覆盖范围。

文本和 VLM 的上下文分别用 `resolveModelContext()`，阶段上限取模型计算预算与产品自身限额的较小值，图片负载另设字节与数量限制。阶段回合复用 `streamTurn()`，独立处理正文和推理增量，拒绝空正文、非完整返回与工具调用。现有 `completeChat()` 在遇到长度或空回复时可能自动扩额或转流式，任务计量以真正发出的 HTTP 请求和服务用量为准。单独记录服务用量与估算来源，因为 `streamTurn()` 缺供应方用量时会回填本地估计。落盘按 `articleId + stage + unitId + fingerprint` 写入，区分转写、章节计划、取帧、视觉和正文产物，停止只取消该文章作业。重试同一输入复用通过验证的产物，改模板时保留 cue 和仍匹配的图像证据。 [传输行为](../../../extension/lib/openai.js) · [KV 持久化](../../../extension/lib/idb-kv.js)

## 3. 模板、资产与交付

| MVP 模式 | 文章组织 | 选图标准 |
| --- | --- | --- |
| 深度图文长文（默认） | 导语、主题章节、证据和反例、结论。长讲座或访谈突出论点之间的依赖与分歧。 | 只配能解释论点、关系或对照的画面，纯访谈可无正文图 |
| 实操步骤教程 | 目标与前置条件、任务步骤、每步结果、验证和异常处理。 | 优先关键操作前后状态、精确控件与结果，截图不足时用已有证据说明步骤 |
| 精炼图文笔记 | 核心结论、3–6 条重点证据、少量时间索引。 | 约 0–4 张有新增信息的截图，简化重复示意 |

- **草稿资产。** 在扩展持久化存储中按图像字节摘要存 Blob，图位清单保存 `figureId/sha256/path/contentType/width/height/capturedSec/channel` 和截取来源。预览临时创建对象 URL，导出生成 `source.md`、`article.json` 与 `images/<sha256前缀>.<ext>`。在图片写入和校验成功后生成可交付清单，关联同一图片的多个 `figureId` 共用一份字节。`idb-kv.js` 提供存储基础，通用 `artifact-store.js::saveArtifact()` 是文本分页路径，图片文件写入参考 `exportCapturedProduct()` 的 Blob 写盘模式。 [KV](../../../extension/lib/idb-kv.js) · [文本 Artifact](../../../extension/lib/agent/artifact-store.js) · [商品图片文件导出](../../../extension/flows/product-capture.js)
- **Obsidian。** 在用户选择的文稿库下写一个独立文章目录，`source.md` 引用同包的 `./images/...`。`library.js::getLibraryRoot()` 可复用目录选择与授权，`writeLibraryText()` 和 `writeSessionNote()` 是文本入口，二进制图片沿授权目录的 Blob 写入能力接线。缺该能力时提供可下载的整包，避免只写一份带坏图链接的 Markdown。 [现有文稿库](../../../extension/lib/library.js)
- **微信草稿。** 生成端先交付本地包。用户启动发布流程后，适配既有 `Article Bundle` 的 `source.md`、`article.json`、`images[]` 和 `body`/`cover` 角色，视频来源与时间映射作为扩展元数据。发布侧按其契约解析授权图像地址、生成内联 HTML 及 `expect.json`，保存到指定公众号草稿，再独立回读 `appmsgid`、正文和媒体。仅微信草稿回读通过才显示「已保存到微信」。本地预览无需事先上传素材。 [内容与发布包契约](../article-workflow/04-content-pipeline-and-rendering.md) · [微信草稿路线与回读](../article-workflow/05-synthesis-and-roadmap.md)

界面从现有视频工具区进入，默认模板一键开始，作业内可停止。阶段反馈显示「获取全文」「已排 X 章」「筛出 X 张图」「正在撰写第 X 章」。先展示已确认提纲与来源范围，再流式显示首章正文，后续段落可有「截图处理中」占位。整块解析完成并通过引用校验后才发布到预览，失败的图位移除或提供补图重试。完成后显示可用截图数、未读图原因和导出入口。服务只返回 JSON 时退化为交付整章，界面仍有按阶段的反馈。 [现有视频操作与流式渲染](../../../extension/sidepanel/video-actions.js) · [视频工具区](../../../extension/sidepanel/media-chrome.js) · [流式兼容性](../../../extension/lib/openai.js)

## 4. 成本、延迟与上线验证

### 容量和价格估算

假设中文视频每分钟 300 个汉字，约 1.2 token/字，再加时间戳、cue ID 和少量英文，取原文 `T ≈ 400 tokens/分钟`。`C` 为分窗数，`S` 为章节数，`V` 为去重后送读的图片数，`P` 为结构提纲输出。统计普通深度模板一次完成且无重试的逻辑回合，图片预选和最终排版用本地算法。

- 文本回合 `C + 1 + S + 1`，依次是分窗提取、全局提纲、逐章写作和连贯性收尾。输入估算按 `(T + 600C) + (700C + 1,000) + (T + 1,000S) + (1,500 + 300S)`，`600C` 计分窗提示与边界重叠，逐章额外 1,000 含约束及选中视觉摘要。输出为 `700C + P + 1,000S + 400`。长章额外分块、修复或上下文重试单独加计。
- VLM 回合 `V`，每张仅一次主请求。示算每图 350 个邻近字幕和提示 tokens 加 300 个视觉 tokens，输出 200 tokens。图像价格可能按尺寸、模型或请求计价，采用真实服务用量或按张价格替换假设，代码里固定的 256 仅用于估算消息。
- 成本以输入/输出各自单价乘实际用量再相加。下表举例采用虚拟价格，文本输入/输出每百万 token 为 USD 1/4，VLM 为 USD 2/8。无配置时 `V=0`，不会发生视觉费用。ASR 费用另按转写音频时长计算。音轨无缓存且无字幕时，按当前 300 秒一片约需 4/18/24 次 ASR 请求，另有媒体下载、分段时延与资源占用。

| 时长 | 原文 / 分窗 / 章节 | 文本回合及输入/输出 | VLM 回合及输入/输出 | 示例总成本 | 缓存命中后的首字估算 |
| --- | --- | --- | --- | --- | --- |
| 20 分钟 | 8k / 1 / 3 | 6 次，23.7k / 4.8k | 4 次，2.6k / 0.8k | USD 0.055 | 47–59 秒 |
| 90 分钟 | 36k / 5 / 8 | 15 次，91.4k / 13.2k | 8 次，5.2k / 1.6k | USD 0.167 | 99–111 秒 |
| 120 分钟 | 48k / 7 / 10 | 19 次，120.6k / 16.9k | 10 次，6.5k / 2.0k | USD 0.217 | 125–137 秒 |

### 首字路径和流式反馈

首字以点击至首个**正文**增量计时。表中计算使用全文缓存 0–2 秒，分窗提取 2 路并发、每批约 20 秒（首包和预填充 6 秒，700 输出 tokens 按 50 token/s），全局提纲固定 3 秒再写出 `P = 700 / 1,300 / 1,600` tokens。首章假设只依赖一个图位且视频已可取帧，取帧与本地初筛 3–7 秒，读图 5–9 秒，章模型首包 2–4 秒。长视频提纲约在 89–91 秒或 115–117 秒先可见。从点击即显示状态，无图位的首章可跳过图像阶段。需冷下载、排队、推理或 ASR 的真实首字可能更晚，按实际阶段叠加。缓存未命中时显示字幕/下载/转写进度，具备全文后再展示文章结构。

首章优先占用读图并发槽，其余章的取帧和读图与撰写重叠，图片与文本分别限流，用户不等全片图像就绪才能读首章。分页发送正文增量，未闭合的占位符留在缓冲区，阶段完成后校验并渲染。若目标模型响应较慢，后续可用现有章节状态汇总估计剩余时间，实测按缓存/字幕/ASR、视觉开启/跳过、站点与时长分别统计首字、完成时间 P50/P95 和服务用量。另记真实 HTTP 调用数、截图采纳率、重试数与失败阶段。 [现有文章回合指标](../../../extension/sidepanel/article-summary-loop.js) · [流式与用量回退](../../../extension/lib/openai.js)

### 实施顺序和验收用例

1. **先交付本地 MVP。** 接完整文稿、提纲、可用通道的少量取帧、选配读图、按章流式和本地导出。用 20 分钟幻灯片、30 分钟代码演示、纯口播访谈、90–120 分钟多主题视频验证。断言强制覆盖末章、引用能回到对应 cue 或帧、无视觉模型也能导出、口播同人镜头不会塞满正文。 [全文文稿测试](../../../extension/tools/test_full_transcript.mjs) · [摘要顺序与文末覆盖测试](../../../extension/tools/test_summary_content.mjs) · [文章预算与取消测试](../../../extension/tools/test_article_summary.mjs)
2. **补齐取帧兼容和恢复。** 受保护或跨域失败、模糊画面、播放器换分集、并发播放、断流和取消均有明确结果。两次生成相同输入时复用已验证资产与证据。按站点校验原视频不被暂停或 seek，截图时间与证据窗一致，导出无坏链接。 [CDP 截图测试](../../../extension/tools/test_cdp_tools.mjs) · [视频并发测试](../../../extension/tools/test_video_concurrency.mjs) · [文稿库测试](../../../extension/tools/test_library.mjs)
3. **接入读者现有去向。** 验证导出的 Markdown 与图片在 Obsidian 中可读。微信复用独立草稿工作流，用获准账号检查清单中的正文图、封面、正文和草稿 ID。延迟表的场景只是容量假设，灰度前用实际模型、站点与长视频夹具校准。 [文章发布路线](../article-workflow/05-synthesis-and-roadmap.md)

本轮直接运行的文章总结、全文转写、视频摘要、模型传输、CDP 和文稿库共 7 个现有测试脚本通过。`test_video_concurrency.mjs` 在当前工作区和简报基线的相关文件上复现失败，VM 夹具缺少 `setTimeout`。仅在内存补该依赖后原断言通过。本文新增管线、真实取帧成功率、VLM 识别质量和首字时间仍待实施后实测。
