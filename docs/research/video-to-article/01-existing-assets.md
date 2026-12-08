# 01 现有视频资产盘点（v2a-existing-assets）

只读审计 `chrome-plugin-gemini` 当前视频文稿、下载、Native Host 与侧栏动作。结论供「一键视频转图文（关键帧截图）」复用边界使用。本文不设计新协议。

范围：`extension/lib/full-transcript.js`、`summarize-transcript.js`、`captions.js`、`media-url.js`、`downloaded-audio-source.js`、`interpret-source.js`、`interpret-video.js`、`video-pick.js`、`native-host.js`，`native/pagelens-host.mjs`、`native/learn-clip.mjs`，`extension/sidepanel/video-actions.js`，以及 `docs/feature-map.md` 的文章/视频行。下载细节以这些模块实际调用的 `tools/media_helper.py` 为准。

## 1. 现有视频能力盘点

| 模块 | 核心导出 | 输入 | 输出 | 缓存 | 依赖 Native Host |
| --- | --- | --- | --- | --- | --- |
| `extension/lib/captions.js` | `transcribeTab`、`loadPageCaptions`、`getCachedTranscript` / `setCachedTranscript`、`usableTranscript`、`isReusablePageTranscript`、`isAudioTranscript`、再导出 `videoIdentity` | `tabId` + `settings.asr`；`force` 可跳过缓存 | `{ status, text, cues, source, complete, duration, library? }` | IndexedDB `pl.asr.item.<sha1前10字节>`，索引 `pl.asr.index`，最多 24 条；只收 `audioOnly: true`。命中后再读文稿库 `readVideoDocFromLibrary` | 间接：写文稿库时 `library.js` 走 `nativeFs`；拉媒体失败时由下一行启动本机服务 |
| `extension/lib/full-transcript.js` | `acquireFullTranscript`、`ensureMediaHelper`、`probeMediaHelper` | `{ url, mediaUrl, asr, purpose 固定为 transcript }`，打到 `http://127.0.0.1:18789` | 字幕优先：`source: "subtitles"`；否则逐段 ASR：`source: "asr-full"`。cue 为 `{ start, end, text }` 秒 | 任务结束 `DELETE /jobs/:id`。持久缓存在媒体服务 `~/.cache/pagelens-media`（7 天） | 仅当 `/health` 失败：`pingNativeHost` 取 `repoRoot`，再 `execNativeShell` 跑 `MEDIA_HELPER_ENSURE_SHELL`（25s） |
| `extension/lib/downloaded-audio-source.js` | `openInterpretSource`、`readPcmWav`、`pcmWav` | `{ url, mediaUrl }`，`purpose` 默认 `audio` | 可 `slice(start, seconds, track)` 的 16 kHz mono PCM；附 `subtitles`、`analyze()` | 进程内 Map，最多留 2 段 PCM；服务端同一缓存目录 | 同样只在拉起媒体服务时 |
| `extension/lib/media-url.js` | `interpretSourceUrls`、`isTwimgVideoOnlyUrl`、`twitterStatusUrl` | 页面 URL、`<video>.currentSrc`、独立音轨 URL | YouTube / B 站只回 `{ url: pageUrl }`；其它站附 `mediaUrl` | 无 | 否 |
| `extension/lib/video-pick.js` | `plVideo`、`plPageAudio`、`scoreVideoInfo`、`pickBestVideoIndex` | 页面隔离世界注入。`plVideo`：`list/select/pick/snapshot/seek/media/watch` 等；`plPageAudio`：`start/take/stop` | `media` 返回 `{ src, audioSrc, poster, duration, live }`；`seek` 改 `currentTime` | 页内 `__plVideoIndex` / `__plSelectedPlayer` | 否 |
| `extension/lib/interpret-source.js` | `createInterpretSource` | 可见标签 id + 起始秒 | 后台静音标签 + `tabCapture` 分段，带 `seek/close` | 无持久缓存；用完关标签 | 否 |
| `extension/lib/interpret-video.js` | `plInterpretVideo` | `start/stop/hold/audio` + base64 wav 与 `{ start, end }` | 把中文配音锁到可见 `<video>` 时钟 | 页内 `__plInterpretSync` | 否 |
| `extension/lib/summarize-transcript.js` | `summarizeTranscript`、`splitTranscript` | 完整文稿纯文本 + 文本模型 | 一段中文总结（主题体，文末可选 3–6 个时间点） | 无 | 否。源码写明「Native Messaging 不参与视频总结」 |
| `extension/sidepanel/video-actions.js` | `startTranscribe`、`startSummarizeVideo`、`startInterpret`、`captureTab`、`applyCaptions` | 侧栏 `#btn-transcribe` / `#btn-summarize-video` / `#btn-interpret` | 文稿写入当前 pack 并 `syncPackToLibrary`；总结写入会话消息 | 会话持久化 + 文稿库 | 截图不走 Native Host |
| `extension/lib/native-host.js` | `nativeSend`、`pingNativeHost`、`execNativeShell`、`nativeFs`、`nativeSavedTabGroups`、`chooseNativeProductDirectory` | `{ op, ... }`，宿主名 `com.pagelens.host` | host JSON | 无 | 是 |
| `native/pagelens-host.mjs` | `handleRequest`、`execCommand`、`handleFs`、`HOST_VERSION = "1.4.0"` | 见第 3 节 op 列表 | 同上；stdout/stderr 各裁到 200_000 字符 | 事件 JSONL、商品目录、文稿缓存根 | 本文件即宿主 |
| `native/learn-clip.mjs` | `writeLearningClip` | 剪藏 `{ url, title, quote, note, content }` | `{ ok, readerUrl, duplicate? }`。凭证只留在 `~/.pagelens/learn-agent-clip.json` | 无本地正文缓存 | 由 op `learn_clip` 调用。与视频无关 |

`docs/feature-map.md` 已登记、本链路直接对应的入口：

- 视频「一键总结」`#btn-summarize-video`、「只要文稿」`#btn-transcribe`：提取与摘要分开，摘要可进对话。
- 「同声传译」`#btn-interpret`、同传胶囊 `#btn-dock-dub-queue`：当前视频 / 预处理队列，不是图文。
- 「总结文章」走网页/PDF 全文（`page-pack.js`），与视频文稿不是同一条链路。
- 「写入文稿文件夹」`#btn-obsidian`：`library.js` 把文稿写成 Obsidian 可读的 Markdown / VTT。
- 公众号草稿在功能地图另列（`companions.js`、inbox），吃的是 Markdown，不吃视频帧。

## 2. 字幕与转写链路

### 站点

`interpretSourceUrls`（`media-url.js`）把 `youtube.com` / `youtu.be` / `bilibili.com` 标成只传页面 URL，丢掉 `<video>.src`。这两站的真实地址是 DASH、blob 或防盗链分片，页面元素地址不能当下载源。

其它 HTML5 页：`mediaUrl` 取第一条 `https?` 的 `audioSrc`，否则取 `mediaSrc`。`plVideo("media")` 会从 `<video>/<audio>/<source>` 和 `performance` 资源里找 Twitter/X 的独立音轨（`video.twimg.com` 的 `/aud|audio/` 或 `vid/mp4a/`）。纯画面变体由 `isTwimgVideoOnlyUrl` 认出。

`plVideo` 打分偏向 YouTube `html5-main-video` 与 B 站 `.bpx-player-container` / `.bilibili-player`。`duration === Infinity` 时 `transcribeTab` 直接拒绝：「直播尚未结束」。媒体服务 `probe_media` 同样拒绝 `is_live`。

没有「读页面 `textTracks`」这条捷径。完整文稿一律经 `acquireFullTranscript`。

### 无字幕时的 ASR

`purpose: "transcript"` 时（`full-transcript.js` → `POST /jobs`）：

1. 媒体服务 `fetch_subtitles`：人工字幕优先于自动字幕；语言顺序 `zh-Hans/zh-CN/zh/zh-Hant/zh-TW/en/...`，格式 `json3` 再 `vtt/srt`。有 cue 且 purpose 是 transcript 时**不再下载音轨**，`parts: []`，状态直接 `ready`。
2. 扩展把 `job.subtitles[].start/end/src` 收成 cue，`formatTranscript`（`extension/lib/asr.js`）后 `source: "subtitles"`，`complete: true`。
3. 没有可用字幕才下载。`isAsrReady(asr)` 为假则抛「请配置语音识别」，不录音、不跟播。
4. 下载格式是 yt-dlp `-f bestaudio/best`，再 `ffmpeg -vn -ac 1 -ar 16000 -c:a pcm_s16le`，按 `PART_SECONDS = 300` 切段。扩展按段 `GET /jobs/:id/audio/:index`，`transcribeAudio` 后用 `formatTranscript(segments, part.start)` 把偏移加回全片时间。

同传用的 `openInterpretSource` 默认 `purpose: "audio"`。有字幕也仍会下完整音轨，供 `slice()` 和 `analyze()`。这和「只要文稿」不是同一条省流路径。

`createInterpretSource` 是第三条路：后台标签 + `beginPageCapture`，只服务跟播同传，`acquireFullTranscript` 注释写明「Never captures or plays the tab」。

### 时间戳精度，以及能否给图文复用

可以复用，精度要分开看：

- 结构化 cue：媒体服务 `parse_json3_cues` / `parse_vtt_srt_cues` 把毫秒收成秒，`round(..., 3)`。字段是 `start` / `end`（秒）。VTT 回写用 `formatVttTime`，保留毫秒（`library.js`）。
- 给模型看的纯文本：`formatTranscript` 收成 `[formatTime(start)] 正文`。`formatTime`（`prompts.js`）对秒 **向下取整**，格式 `m:ss` 或 `h:mm:ss`，没有毫秒。
- ASR 的 `segmentsFromTranscription` 能带 `words[].start/end`，但 `formatTranscript` 丢掉 `words`，只留句级 `start/end/text`。
- 文稿库 `cuesToMarkdown` 用 `## ${formatTime(c.start)}` 做二级标题，同样是整秒。
- `summarizeTranscript` 的系统提示禁止编造时间戳；文末索引只能引用材料里已有的 `mm:ss` / `h:mm:ss`。

因此：**抽帧应对齐 `cues[].start/end`（到毫秒），不要对齐总结正文里的整秒标签。** `complete === true` 且 `isAudioTranscript` 为真（`asr-full` / `asr` / `asr-cache` / `interpret` / `subtitles` / `subtitles-full`）的结果，才能当全片时间轴。同传中途的不完整 cue 被 `isReusablePageTranscript` 排除。

## 3. Native Host 现状与抽帧 RPC 成本

`handleRequest`（`native/pagelens-host.mjs`，`HOST_VERSION` 1.4.0）已有 op：

| op | 作用 |
| --- | --- |
| `ping` | 名称、版本、平台、`repoRoot`（仓库根，供启动媒体服务） |
| `exec` | 登录 shell `-lc`。命令最长 32_000；默认超时 60s，上限 `MAX_TIMEOUT_MS = 300_000`；输出裁切 `MAX_OUTPUT = 200_000`。先过 `shellPolicyBlock` |
| `fs` | `stat` / `ensureDir` / `readdir` / `readText` / `writeText` / `deleteFile` / `scanSkills` / `claimInboxJob` / `loadProductDirectory` / `readProductSizeChartChunk`。`writeText` 只允许 `md/txt/vtt/json/srt/csv`（`TEXT_FILE_EXT`） |
| `chooseProductDirectory` | 系统目录选择（长连接，扩展侧 125s） |
| `clipboard_write` | macOS `osascript` 写纯文本 / HTML |
| `learn_clip` | 转到 `writeLearningClip`：剪藏文字 POST 到本机配置的学习库 |
| `saved_tab_groups` | 按 Chrome profile marker 读写已保存标签组 |
| `events.append` | 诊断 JSONL |
| `hub` | Agent Hub；超 1 MiB 的帧改走 `payloadRef` |

宿主里**没有** yt-dlp、ffmpeg、抽帧、视频文件或 HTTP 代理的专用命令。yt-dlp / ffmpeg / ffprobe 都在 `tools/media_helper.py`：loopback `18789`，单任务子进程超时 3600s，同时最多 2 个未完成 job。扩展只在服务没起来时，用 Native `exec` 执行 `conda run -n pagelens-media ... media_helper.py --ensure`。

下载内容是音轨，不是可留存的视频流：

- `download_source_file` 使用 `-f bestaudio/best`。
- 无音轨的文件会被丢掉。
- 切成 PCM 后 **删除** `source.*`。
- transcript 命中字幕或命中字幕缓存时 `parts: []`，磁盘上没有媒体文件。
- 缓存目录 `~/.cache/pagelens-media` 存的是 `part-*.wav` + `meta.json`（含 subtitles），不是画面。

`learn-clip.mjs` 只证明「加一个 op 可以很薄」：`handleRequest` 里一行转到独立模块，凭证不进扩展。它不处理媒体。

在现有架构里加「关键帧」RPC 的改动量：

- **只加一个 op，改动面小。** 对照 `learn_clip`：`handleRequest` 增加分支，`native-host.js` 增加一个 `nativeSend` 包装，补 `native/test_host.mjs`。若 MCP 也要暴露，再加一条 `MCP_TOOLS`（现有本地工具只有 `exec_command` / `read_file` / `write_file` / `list_directory` / `scan_skills`）。
- **不能把 JPEG 从这条 RPC 的 stdout 或 Native Messaging 帧里带回来。** `exec` 输出裁到 20 万字符；hub/bridge 单帧上限 1 MiB（`MAX_NATIVE_FRAME_BYTES`）。`writeText` 不能写图片。正确返回是缓存目录里的文件路径。
- **现成 `exec` 也不够当抽帧通道。** 上限 300s，长视频 yt-dlp 在媒体服务里是 3600s；登录 shell 还要过 `shellPolicyBlock`。
- **真正缺的是视频文件，不是 RPC 样板。** 今天 pipeline 在拿到字幕后就停，或在抽出 PCM 后删掉容器。抽帧必须新增「保留视频或按时间拉视频流」的步骤。更贴现状的做法是给媒体服务加一种 job（它已经握着 yt-dlp/ffmpeg、磁盘和长超时），Native Host 继续只负责把服务拉起来。若坚持做宿主内 ffmpeg，也要先有视频文件路径，并把图片写到 `~/.cache` 一类目录。

## 4. 「总结视频」和「视频转图文」的复用边界

现有总结（`startSummarizeVideo` → `summarizeTranscript`）是：**完整口播文本 → 文本模型 → 主题体摘要**。提示词要求主体不要写成时间轴，时间索引最多 3–6 条，且「没有时间戳就省略」。无图、无 VLM、无关键帧。

| 能力 | 判定 | 依据 |
| --- | --- | --- |
| 视频身份 `yt:<id>` / `bili:BV…`、去追踪参数 | 100% 复用 | `library.js` `videoIdentity`；缓存键与文稿目录都用它 |
| 全片字幕 / ASR 文稿与句级 cue | 100% 复用 | `transcribeTab` → `acquireFullTranscript`；`#btn-transcribe` 已是独立入口 |
| 24 条 IDB 文稿缓存 + 文稿库 `meta.json` / `original.vtt` / `transcript.md` / `zh.vtt` | 100% 复用为文字底稿 | `setCachedTranscript`、`syncPackToLibrary`。`transcript.md` 已是 Obsidian 可读稿 |
| 文本模型分段压缩（`splitTranscript`，两段并行读、按顺序归并，最多 8 轮） | 复用为正文草稿器，提示词要改 | 今天的 user 提示明确不要图、不要逐段解说 |
| 播放器选择、`seek`、时长、直播判断 | 复用为浏览器抽帧的定位原语 | `plVideo`。`seek` 在 `interpret-source.js` 里已有「等到 `currentTime` 误差 < 0.5s、`readyState >= 2`」 |
| 160px JPEG 封面 | 只能当缩略图原型，要扩展 | `plVideo("media", { capturePoster: true })` 仅在 `interpret-host-sw.js` 使用；宽 160、质量 0.75；跨域画布 `drawImage` 失败被吞掉 |
| 整页截图 | 不能当关键帧 | `video-actions.js` `captureTab` → `chrome.js` `captureVisibleTab` JPEG quality 80。会把目标标签切到前台，截的是窗口可见区域，含标题栏与侧栏遮挡 |
| 媒体服务音轨 job | 复用其队列、cookie、字幕解析；抽帧必须扩展 | purpose 只有 `audio` \| `transcript`；没有 frame 端点 |
| Native `exec` / `fs` | 复用为「启动服务」和「写 Markdown」 | 图片字节走不通，见第 3 节 |
| 公众号 / 多平台草稿 | 复用发布壳，不复用视频内容模型 | 功能地图：对话或文稿目录 inbox → 公众号草稿。输入是 Markdown，停在编辑器。没有视频帧、没有图文混排资产 |
| 学习库剪藏 `learn_clip` | 不复用为成片导出 | 只收短选区文字（正文上限 256 KiB），无图 |
| 同传时钟 `plInterpretVideo`、后台标签采集 `createInterpretSource` | 不复用为离线抽帧 | 为了跟播配音；采集的是麦克风级页面音，不是帧 |
| 关键帧选择策略、按 cue 抽高清帧、VLM 看图写说明、图文资产目录、图文导出 | 必须新建 | 仓库里没有对应 job、存储扩展名或侧栏入口 |

文章总结（功能地图「总结文章」）读的是网页/PDF 正文，不能拿来总结视频画面。

## 5. 硬约束与坑

1. **YouTube 音视频分离。** 页面只交 watch URL。`-f bestaudio/best` 通常取到纯音频；即便某次 `best` 落到带画面的容器，切 WAV 后源文件也会删掉。字幕快路径甚至从不落盘媒体。抽帧等于一次新的视频下载或一次按时间点的 section 下载。
2. **YouTube 登录墙。** 媒体服务只在设置了 `PAGELENS_COOKIES_FILE` 或 `PAGELENS_COOKIES_FROM_BROWSER` 时给 yt-dlp 加 cookie。`/health` 只暴露 `cookiesConfigured` 布尔值。扩展下载路径不带浏览器 cookie（`downloaded-audio-source.js` 头注释）。未配置时，机器人校验 / 登录错误会变成「站点要求登录或人机验证」。JS challenge 依赖本机 deno 或 node 作为 `--js-runtimes`。
3. **B 站同样只交页面 URL。** 防盗链、分 P、登录视频都靠 yt-dlp 与上述显式 cookie，不靠扩展去读页面 Cookie。缓存键只认 `/video/(BV…|av…)`；分 P 查询参数不会进 `videoIdentity` 的 `bili:` id（`library.js` 命中 BV 就返回），同一 BV 多 P 会撞同一文稿目录。
4. **X/Twitter 画面与声音分离。** 必须用 `audioSrc`，不能把 `avc1/vp9` 纯视频 URL 当音轨。图文若只抓 `currentSrc`，会抽到无声视频轨，和文稿时间轴不是同一条资源。
5. **跨域画布。** `plVideo` 的 `capturePoster` 对污染画布直接失败。YouTube / B 站画面多数不能靠页面 `canvas.drawImage(video)` 读像素。浏览器抽帧只对同源、未加 `crossorigin` 限制的 `<video>` 可靠。
6. **可见区域截图会抢焦点。** `captureTab` 把标签 `active: true` 并等待约 280ms。批量抽帧会打扰用户，也不能截到播放器以外被挡住的帧。
7. **长视频时间。** 字幕快路径短；无字幕则每 300s 一段串行 ASR（`acquireFullTranscript` 的 for 循环）。媒体服务单命令 3600s，客户端 transcript 路径没有单独的总超时（同传 `openInterpretSource` 另有 180s「音轨准备超时」）。Native `exec` 最长 300s，不能拿来跑完整下载。
8. **直播与合集。** `duration === Infinity`、yt-dlp `is_live`、playlist / `multi_video` 都会失败。图文应同样拒绝，或先要求用户进入单个点播页。
9. **缓存语义不一致。** transcript 缓存命中只回字幕、`parts: []`。同一次 URL 稍后要抽帧，不能假设 WAV 还在。字幕算法版本是 `SUBTITLE_VERSION = 5`，旧 cue 会重拉。
10. **并发。** 媒体服务未完成 job ≥ 2 时 `429`。总结、同传、未来抽帧会抢这一个环回服务。
11. **本地网络权限。** `helperRequestInit` 在支持时带 `targetAddressSpace: "loopback"`。失败提示要求用户在扩展网站设置里允许「本地网络」，否则 127.0.0.1:18789 连不上。
12. **文稿文本不是毫秒索引。** 总结模型只看见整秒标签，还被要求少写时间轴。用总结正文反查帧会偏，应回读 `captionsCues` 或 `original.vtt`。
13. **图片进不了现有文稿文件协议。** `nativeFs` `writeText` 拒绝非文本扩展名；Obsidian 导出今天是 VTT + Markdown。图文资产要新目录约定，不能塞进 `writeText`。
14. **公众号路径不认识视频。** inbox / `companions.js` 发布的是已写好的 Markdown，且发布前要确认。关键帧图文要先变成带本地图片的 Markdown，再进这条壳。

## 6. 和后续题目的接口（本分片只标现状）

- **选帧与三条采集通道：** 时间轴用第 2 节的 cue。Native ffmpeg/yt-dlp 今天只存在于媒体服务，且产出是 PCM。浏览器通道只有 160px `capturePoster` 和整页 `captureVisibleTab`。仓库内没有 CDP 抓视频帧的现成调用（CDP 在功能地图里用于 Agent 输入，不用于播放器）。
- **成稿与 VLM：** 成稿器只有 `summarizeTranscript`（纯文本）和网页「总结文章」。没有把图像送进模型的视频链路。
- **资产与导出：** 文字在 IDB + `~/.cache/pagelens-docs`（及用户选的文稿夹）+ `~/.cache/pagelens-media`。Obsidian 已能读 `transcript.md`。公众号吃 Markdown 草稿，不吃帧。
- **已有 UX 锚点：** `#btn-transcribe`、`#btn-summarize-video`、`#btn-obsidian`。没有「转图文」按钮。
