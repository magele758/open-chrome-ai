# 视频转文章：关键帧选点与多通道截帧设计

- 任务：`v2a-keyframe-capture`（shard）｜run `run-fd3d5502c6cc`｜attempt `att-8340ddbb5367`
- 基线：`6bf294aa5d9244808bc7df591e7fd4a555b66335`｜日期：2026-12-08
- 范围：只做调研与设计，不改代码。其余章节（文章生成与 VLM 融合、资产存储与导出、UX 路线图）见同目录其他报告。
- 证据等级：「已核对」= 读过本仓代码；「估算」= 按行业常见码率/GOP 推算，落地前需实测（第 7 节给出基准脚本方案）；「待验证」= 依赖站点/yt-dlp 版本，不能当事实。

## 0. 结论（先看这里）

1. **选点用「混合两阶段」**：文本大纲决定“在哪里需要图”，视觉指标决定“这一秒哪一帧最好”，VLM 只做可选的最后一道过滤。纯文本时间戳会踩到过渡帧和大头照；纯场景切分在 PPT/代码教程里会漏（内容只改几行）、在评测里会爆（手持抖动）。
2. **截帧用「低清选、高清取」**：选点阶段用便宜的源（storyboard 或 360p 流），最终 N 张用高清流按精确时间戳单帧抓取。N 约 10 张时，不需要下载整段 4K，也不需要整段 720p。
3. **主通道 A = 本机媒体服务（`tools/media_helper.py`）+ `yt-dlp` 解析直链 + `ffmpeg -ss <t> -i <url> -frames:v 1`**。仓库里已有 yt-dlp、ffmpeg、Cookie 开关、缓存、取消、回环 CORS 的完整骨架，新增一个 `frames` 任务类型即可，不要另起炉灶。
4. **降级链 B = 后台克隆标签页 + `<video>` `drawImage`** → 就地暂停截取并还原 → CDP 裁切 → `captureVisibleTab`。B0（后台克隆）是无 Native/无媒体服务用户的默认路径，仓库已有同构实现 `createInterpretSource`。
5. **通道 C（storyboard 雪碧图）只做粗筛、预览与最后兜底**，画质（约 160×90 到 320×180）不够直接进文章。
6. **图像不能走 Native Messaging 回传**：Chrome 对宿主→扩展的单条消息有约 1 MB 上限，且 `native/pagelens-host.mjs` 的 `exec` 把 stdout 截到 `MAX_OUTPUT = 200_000` 字符，`fs` 只有 `readText/writeText`。图片字节必须走媒体服务的回环 HTTP（沿用 `reply(200, bytes, mime)` 已经用于 `audio/wav` 的做法）。

## 1. 本仓现状盘点（已核对）

| 能力 | 位置 | 对本需求的意义 |
| --- | --- | --- |
| 页面视频选取、状态、seek、暂停/静音保护 | `extension/lib/video-pick.js` · `plVideo(cmd,arg)`：`list/pick/select/state/control/seek/watch/unwatch/silence/restore/media`；`scoreVideoInfo`、`pickBestVideoIndex` | 选中“主视频”、读 `duration/currentTime/paused/readyState/seeking/live`、监听用户暂停与拖动（`__plLiveWatch.seekRevision/pauseRevision`）。`control` 带 `system:true` 时不会把自己的暂停误判为用户操作 |
| 已有 `drawImage` 取帧先例 | `plVideo('media', { capturePoster:true })`，约 `video-pick.js:346-355` | 160px JPEG；`try/catch` 吞掉跨域污染画布，说明“取不到”是常态，调用方必须能降级 |
| 取页面媒体地址 | `plVideo('media')` 返回 `src/audioSrc/poster/duration/live`；调用点 `interpret-host-sw.js:53`、`captions.js:147` | YouTube/B站 的 `currentSrc` 是 `blob:`（MSE），不能直接给 ffmpeg，必须回到页面 URL 交给 yt-dlp |
| 页面 URL 与直链决策 | `extension/lib/media-url.js` · `interpretSourceUrls({pageUrl,mediaSrc,audioSrc})`：`youtube.com/youtu.be/bilibili.com` 属于 `PAGE_ONLY_HOST`，只返回页面 URL；其余才带 `mediaUrl`。`isTwimgVideoOnlyUrl` 识别 X 的纯视频变体 | 截帧不需要音轨，X 的纯视频 `video.twimg.com` 直链**可直接喂 ffmpeg**，无需 yt-dlp |
| 后台克隆标签页 | `extension/lib/interpret-source.js` · `createInterpretSource`：`chrome.tabs.create({url, active:false})`，用 `duration` 差 <3s 排除前贴片广告，`seek` 后轮询 `seeking/readyState>=2/|currentTime-t|<0.5` | 截帧可复用同一套“后台克隆 + 暂停 seek”，不打扰用户正在看的视频 |
| 可见标签截图 | `extension/lib/chrome.js:405` · `captureTab(tabId, windowId, focusOptions)`：必要时 `tabs.update({active:true})` + `sleep(280)`，经 `getTabGate().runFocus` 串行，`captureVisibleTab({format:'jpeg',quality:80})` | 会切前台，有焦点争用；是最后兜底 |
| CDP 会话 | `extension/lib/cdp.js` · `createCdp`：`attach` 引用计数、空闲 20s/短空闲 2.5s 自动 `detach`、`DEBUGGER_BUSY`（DevTools 占用）、`setFocusEmulated` 跟踪 `Emulation.setFocusEmulationEnabled` | 附加期间页面顶部有“正在调试此浏览器”横幅（文件头注释已写明）；DevTools 开着就失败 |
| CDP 元素截图 | `extension/lib/agent/cdp-tools.js:135` · `cdpScreenshot(cdp, tabId, {selector, quality})`：`locateElement` 求边界框 → `Page.captureScreenshot` + `clip`，`cdp.acquire(... idleMs: shortIdleMs)` | 直接支持“按选择器裁 `<video>` 区域”，测试见 `extension/tools/test_cdp_tools.mjs:268-303` |
| 媒体服务（HTTP） | `tools/media_helper.py`：回环 `:18789`，`POST /jobs`、`GET /jobs/{id}`、`/subtitles`、`/audio/{n}`；`downloader_args()`（`--ignore-config --no-playlist`、`--js-runtimes deno/node`、`PAGELENS_COOKIES_FILE` / `PAGELENS_COOKIES_FROM_BROWSER`）；`probe_media()`（`--skip-download --dump-single-json`，拒绝直播/播放列表）；缓存 `~/.cache/pagelens-media`，7 天过期；同时最多 2 个任务；`run()` 对 403/登录/JS 挑战有分类提示；来源只允许 `chrome-extension://` 或无 Origin | 已有 yt-dlp+ffmpeg+Cookie 透传+取消+缓存。目前只产出 16kHz WAV 分段，**没有任何视频帧能力** |
| 媒体服务客户端 | `extension/lib/full-transcript.js`：`MEDIA_HELPER`、`probeMediaHelper`（`/health` 含 `bins{yt-dlp,ffmpeg,ffprobe}`、`cookiesConfigured` 布尔）、`ensureMediaHelper`（经 Native Host 拉起）、`helperRequestInit`（`targetAddressSpace:'loopback'`）；`downloaded-audio-source.js` · `openInterpretSource` 是“建任务→轮询→取分段”的参考实现 | 帧任务沿用同一套握手与失败提示 `mediaHelperStartHint()` |
| Native Host | `native/pagelens-host.mjs`：`op: exec`（登录 shell，默认 60s、最大 300s，stdout 截 200,000 字符，有 `shellPolicyBlock`）、`fs`（`stat/readdir/readText/writeText/deleteFile...`，无二进制读）；扩展侧 `extension/lib/native-host.js` · `execNativeShell`、`pingNativeHost` | 只适合“拉起服务/直接跑 ffmpeg 并把文件写盘”，不适合回传图片 |
| 权限 | `extension/manifest.json`：`host_permissions: <all_urls>`；`permissions` 含 `debugger`、`tabs`、`scripting`、`tabCapture`、`offscreen`、`nativeMessaging`、`cookies`、`downloads`、`unlimitedStorage` | 均已具备，**方案不需要新增权限** |
| 单图 VLM 入口 | `extension/lib/openai.js:623` · `multimodalUserContent(text, imageDataUrl)` | 目前只支持单图；批量打分用“联系表”拼图（第 2.4 节）可免改 |
| 离屏文档 | `extension/lib/offscreen-doc.js:55`：`reasons: ["USER_MEDIA","AUDIO_PLAYBACK"]` | 扩展只允许一个 offscreen 文档，且 reasons 在创建时固定；改动需统一评审，非必要不动 |

## 2. 关键帧怎么选

### 2.1 三种范式对比

| 维度 | P1 纯文本时间戳规划 | P2 纯视觉场景切分 | **P3 混合两阶段（推荐）** |
| --- | --- | --- | --- |
| 做法 | LLM 读带时间戳的转写稿，直接输出“在 mm:ss 截图” | `ffmpeg select='gt(scene,x)'` 或帧差/直方图找切点，均匀抽样 | ① 文本大纲定候选时间窗；② 视觉指标在窗内精选；③ 可选 VLM 打分 |
| 与文章结构对齐 | 好（天然按小节） | 差（切点与论述无关） | 好 |
| 命中过渡帧/黑屏 | **高风险**：口播时间点常落在淡入淡出、转场、片头 | 低（切点之后的稳定段需另行选） | 低（窗内选“稳定平台”） |
| 命中无意义大头照 | 高：访谈里“强调观点”的时间点几乎都在说话人脸上 | 中 | 低（视觉 + VLM 过滤） |
| PPT/代码教程 | 中：不知道画面何时翻页 | 差：翻页 diff 小，阈值难调；代码只改几行 | 好：窗内按块差异找“内容变化后的稳定帧” |
| 手持评测 | 中 | 差：抖动触发大量假切点 | 好：稳定性 + 清晰度打分压住抖动 |
| 额外成本 | 0（已有转写稿） | 需拿到视频流（整段解码或 storyboard） | 窗内短段解码；VLM 可选且只看缩略联系表 |
| 失败模式 | 画面不匹配、重复图 | 图多、与文章无关、需大量后处理 | 流程长；需要预算与超时管理 |

结论：P1 是 P3 的第①步，P2 的指标只拿来在窗内做②，不拿来决定“在哪里”。

### 2.2 混合两阶段设计

**阶段 0：输入**
- 时间戳转写稿：已有 `acquireFullTranscript`（`full-transcript.js`），字幕优先、无字幕才 ASR。
- 章节：yt-dlp `--dump-single-json` 里的 `chapters`（有则直接作为大纲骨架）。`probe_media()` 已经在拉这份 JSON，可顺带把 `chapters/duration/width/height/formats` 的精简子集返回给客户端。
- 视频类型：由 LLM 读标题 + 前 2 分钟转写判断（`slides_code` / `talk` / `review` / `other`），并用阶段 2 的度量复核（见 2.3）。

**阶段 1：文本 → 候选时间窗**
- 让大纲 LLM 为每个小节输出：`visualNeed ∈ {slide, code, demo, chart, product, face, none}`、`anchors:[{t, reason, quote}]`。
- 直接加规则抽取“视觉指示语”：`如图/看这里/这个界面/左边这个/注意这一行/this chart/as you can see/let me show`，其时间点优先级高于 LLM 推测。
- 每个 anchor 展开为窗 `[t-2s, t+6s]`（讲完指示语后画面才稳定，所以窗口偏后）；`visualNeed=none/face` 的小节默认不出图。
- **超采样**：候选窗数量取预算的 2 到 3 倍，给阶段 2 淘汰留余地。

**阶段 2：视觉精选（每个窗内）**
窗内以 2 fps、宽 320 的灰度小图取样，约 8 到 16 个样本，一个 ffmpeg 进程可吐完整窗（`-ss t0 -t 8 -vf fps=2,scale=320:-2 -f image2pipe`）。逐帧计算：

| 指标 | 算法 | 用途 |
| --- | --- | --- |
| 黑屏/纯色 | 平均亮度 <16 或 标准差 <5 | 直接淘汰 |
| 转场（淡入淡出/溶解） | 相邻采样差分的时序导数；或 ffmpeg `blend`/`tblend`；亮度单调爬升/下降 | 淘汰转场中的帧 |
| 稳定性 | 与前后各 0.5s 采样的块差异均值，取 `max(prev,next)` 最小 | 选“稳定平台”末端（PPT 动画播完、代码敲完） |
| 清晰度 | Laplacian 方差；或 ffmpeg 7.x `blurdetect`（版本相关，**待验证**） | 避开运动模糊、对焦失败 |
| 字幕/弹幕遮挡 | 底部 15% 条带的高对比边缘密度 + 与相邻帧差异（条带内变、其余不变 ⇒ 字幕在换） | 降权，见 2.5 |
| 片头片尾 | 默认跳过首 `min(5%, 30s)`、尾 `min(5%, 45s)`；若转写稿在该区间有实质内容则豁免 | 避开 logo/订阅引导 |

候选帧在窗内的得分：`score = 0.4·stability + 0.3·sharp + 0.2·(1-subtitleOverlap) + 0.1·positionPrior`，`positionPrior` 偏向窗的后半段。权重是起点，需用 20 条样本视频调参（第 7 节）。

**阶段 2.5：全局去重**
对每个窗的胜出帧计算两种指纹：
- 感知哈希 pHash（32×32 灰度 DCT 取 8×8 低频，64 位），汉明距离 ≤ 6 判重复；适合**人像/自然画面**。
- **块差异**：把帧分 16×16 网格，统计亮度差超阈值的块占比。占比 <3% 判重复。适合**PPT/代码/终端**——它们的 pHash 对“只改了几行字”不敏感，会把真正不同的两页误合并。
- 直方图相关（HSV，Bhattacharyya/相关系数 >0.97）作为补充，用于产品评测的同一镜头。
同一指纹簇内保留得分最高者；簇与簇之间最小间隔 15 到 30 秒，避免连续出图。

**阶段 3：可选 VLM 信息量过滤**
- 输入：幸存候选（通常 ≤ 预算的 2 倍）缩成 384px 缩略图，3×3 拼成一张“联系表”，一次调用打分 9 张，避免改动 `multimodalUserContent` 的单图限制。
- 输出 JSON：`{idx, kind: slide|code|chart|product|face|broll|transition|blank, informative: 0-5, textOnScreen: bool, caption}`。
- 规则：`face` 全篇不超过 `max(1, 总数×10%)`，且仅保留“开场/嘉宾介绍”这类位置；`transition/blank` 直接丢；`informative<2` 丢。
- 成本（估算）：25 个候选 ≈ 3 次视觉调用，低细节档每张按固定小 token 计。无 VLM 配置时整步跳过，只靠阶段 2 的启发式，质量略降但可用。这一步的 `caption` 也是正文图注/alt 的来源，与“文章生成与 VLM 融合”报告共享。

### 2.3 不同视频类型的默认预算与去重

下表的“张数”以 30 分钟为基准，实际取 `clamp(round(分钟×密度), min, max)`，且每个 `visualNeed≠none` 的小节至少保 1 张，全篇硬上限 24 张（再多读者读不动）。

| 类型 | 默认张数/30min | 密度 | 候选超采样 | 去重 | 最小间隔 | 特别处理 |
| --- | --- | --- | --- | --- | --- | --- |
| PPT / 代码教程 | 12 到 20 | 0.4 到 0.65 张/分 | ×2 | **块差异**为主（<3% 判重），pHash 辅助；进度条/光标闪烁区域屏蔽 | 20 s | 取“内容变化后的稳定平台末端”；分辨率不低于 1280 宽，代码类优先 1920；格式用无损 WebP 或 q≥90 |
| 访谈 / 播客 | 3 到 6 | 0.1 到 0.2 | ×3 | pHash（≤6）+ VLM `kind` 去重；`face` 总数 ≤1 到 2 | 90 s | 默认大多不出图：只留开场信息卡、屏幕共享、数据图、字幕条之外的 B-roll；VLM 过滤强烈建议开启 |
| 产品评测 | 10 到 16 | 0.35 到 0.55 | ×2.5 | 直方图相关 >0.92 + pHash；场景阈值取 0.3 到 0.4，抖动用稳定性压 | 25 s | 优先特写、参数叠字、对比画面；清晰度权重提到 0.4 |
| 其他（vlog/新闻/讲解） | 6 到 10 | 0.2 到 0.35 | ×2 | pHash + 直方图 | 30 s | 默认模式 |
| 短视频（<5 分钟） | 3 到 6 | — | ×2 | pHash | 8 s | 竖屏见第 5 节 |
| 直播回放/>2 小时 | 先按章节分批，每批 ≤ 8 | — | ×2 | 同上 | 60 s | 先要求用户确认章节范围，避免成本失控 |

用户侧只暴露三档：「精简 / 标准 / 丰富」，对应密度 ×0.6 / ×1 / ×1.5，内部再按类型取值。

### 2.4 类型自动判别
- 用块差异与 pHash 在 storyboard（或 1 fps 的 160px 抽样）上算两个数：**内容变化率**（相邻采样 pHash 距离均值）与**大块静态占比**（多数时间画面基本不动）。静态占比高 + 文本密度高 ⇒ PPT/代码；变化率中等且多为同一人脸 ⇒ 访谈；镜头多、手持 ⇒ 评测。
- 以 LLM 的标题判断为先验，视觉数值只做复核，冲突时取“更保守（出图更少）”那一档。

### 2.5 字幕、弹幕与遮挡
- 站点叠加层（YouTube 字幕、B站弹幕、播放器控件）不在视频像素里：A 通道与 B1（`drawImage`）天然干净；B2/B3（屏幕截图类）会带上，需要在截取前注入 CSS 隐藏（如 `.ytp-chrome-bottom`、`.ytp-caption-window-container`、B站 `.bpx-player-row-dm-wrap`），选择器随站点改版会失效，**必须配合帧级校验**（边缘密度）。
- **硬字幕**（烧进画面）无法去掉。默认保留；只有当检测到“底部条带有字幕且上方内容区完整”时，在导出选项里提供“裁掉底部字幕条”开关，默认关。

## 3. 关键帧怎么截：多通道

### 3.1 通道 A：媒体服务 + yt-dlp + ffmpeg（主通道）

**为什么放媒体服务而不是 Native Host `exec`**
- `media_helper.py` 已经具备：`downloader_args()` 的 JS 运行时与 Cookie 开关、`run()` 的失败分类与取消（进程组 SIGKILL）、缓存与过期清理、2 任务并发、`sanitize_event_error` 的 URL/Cookie 脱敏。重新在 Native Host 里写一遍会重复这些并绕开脱敏。
- Native Host 回包受 1 MB 与 `MAX_OUTPUT` 限制，且 `fs` 无二进制读，图像传不回来（第 0 节第 6 条）。
- Native Host 的角色保持现状：`ensureMediaHelper` 通过 `MEDIA_HELPER_ENSURE_SHELL` 拉起服务。

**流程**
1. 客户端用 `interpretSourceUrls` 得到 `{url, mediaUrl}`，`POST /jobs { purpose:'frames', url, mediaUrl, maxHeight }`（`purpose` 白名单与请求体 64 KiB 上限需放宽，见第 4.4 节）。
2. 服务端 `probe_media()` 一次拿到 `formats`。选两条流：
   - **选点流（低清）**：`height ≤ 360` 的 H.264 视频流，约 0.3 到 0.6 Mbps（估算）。
   - **成图流（高清）**：`height ≤ 1080`（代码类）或 `≤ 720`（其余）的 H.264 视频流，优先 `avc1`（ffmpeg 解码最稳、体积中等），其次 VP9/AV1（CPU 更重）。
   - 选择表达式，参考 `bv*[height<=720][vcodec^=avc1]/bv*[height<=720]/b[height<=720]`，**不要**带音轨（不需要）。
3. 取每条流的 `url` 与 `http_headers`（yt-dlp JSON 自带 `User-Agent`、`Referer` 等；`downloader_args()` 的 Cookie 开关同样生效）。
4. 单帧抓取，**`-ss` 必须在 `-i` 前**（输入侧 seek，经容器索引随机访问；放在 `-i` 后会从头解码）：

```bash
ffmpeg -nostdin -v error \
  -headers $'User-Agent: <UA>\r\nReferer: <页面或站点来源>\r\n' \
  -rw_timeout 15000000 -reconnect 1 -reconnect_streamed 1 -reconnect_delay_max 3 \
  -ss 754.20 -i "<直链>" -frames:v 1 \
  -vf "scale='min(1280,iw)':-2:flags=lanczos" \
  -c:v libwebp -quality 82 out.webp
```

   JPEG 版：`-q:v 3 -pix_fmt yuvj420p -f image2`。窗内小图取样版：`-ss <t0> -t 8 -i <url> -vf fps=2,scale=320:-2 -f image2pipe -c:v mjpeg -`。
5. 图片通过 `GET /jobs/{id}/frame/{n}`（`image/webp`）取回，沿用现有 `reply(200, bytes, mime)`；元数据（`t, w, h, bytes, mime, blackScore, sharp, pHash`）随 `GET /jobs/{id}` 返回。

**Seek 为什么便宜（估算，待实测）**
- MP4/WebM 带索引（`moov`/`sidx`/`Cues`）：ffmpeg 先读索引（30 分钟约几十到几百 KB），再用 Range 请求跳到目标附近的关键帧，从该关键帧解码到目标时间点后丢弃前置帧。每帧实际下载量约一个 GOP。YouTube 的 GOP 常见 2 到 5 秒，720p 约 0.3 到 1.5 MB，1080p 约 0.8 到 3 MB。
- 因此 10 张图总流量约 5 到 15 MB（720p）、10 到 30 MB（1080p），耗时每帧 1 到 3 秒（含进程启动、TLS、索引、解码），并发 3 路约 10 秒。
- 阶段 2 的 25 个候选窗各取一次 8 秒小图，总流量约 25 到 60 MB（对 360p 流），可并发 3 到 4 路。

**与“下载 480p/720p 临时视频”对比（30 分钟视频，估算）**

| 方案 | 流量 | 耗时 | 磁盘 | 适用 |
| --- | --- | --- | --- | --- |
| A1 流式 seek 单帧（10 张，720p） | 5 到 15 MB | 约 10 到 30 s | ≈0 | 最终成图；网络慢时最优 |
| A1' 流式 seek（25 窗 × 8 s，360p）+ 10 张 720p | 30 到 75 MB | 约 30 到 60 s | ≈0 | 阶段 2 选点（推荐） |
| A2 下载 360p 全片 | 约 70 到 140 MB | 20 Mbps 约 1 到 1.5 分，100 Mbps 约 10 到 20 s | 同左 | 需整片扫描（scene/块差异全局去重）、流式 seek 反复失败时 |
| A2' 下载 480p 全片 | 约 110 到 225 MB | 20 Mbps 约 1.5 到 3 分 | 同左 | 同上，画质更稳 |
| A2'' 下载 720p 全片 | 约 270 到 560 MB | 20 Mbps 约 3.5 到 8 分 | 同左 | 不推荐 |
| 下载 4K | 数 GB | 数十分钟 | 数 GB | **禁止** |

下载 A2 的优点是之后所有帧本地读取，0 网络抖动，可 `-skip_frame nokey` + `select=gt(scene,0.2)` 只解关键帧，30 分钟约数秒到数十秒（估算）；缺点是流量与磁盘。策略：默认 A1/A1'；以下情况才切 A2：
- 单帧 seek 连续失败 ≥3 次或平均 >8 s（HLS 无索引、站点限速）；
- 视频类型需要整片扫描（PPT/代码教程的块差异全局去重，且 storyboard 不可用）；
- 总时长 <8 分钟（直接下 360p 更省事）。
下载走既有 `download_source_file` 同款参数，仅 `-f` 换成视频格式；临时文件用完即删，遵循现有“成功/失败/取消后清理”（见 README 描述）。

**平台具体问题**
- **YouTube（DASH，googlevideo 直链）**：直链带签名、会过期（常见数小时）、通常绑定出口 IP；`n` 参数需要 yt-dlp 借助 JS 运行时求解，否则被限速或 403（`downloader_args()` 已传 `--js-runtimes`，`run()` 对 403 有专门提示）。直链**不要缓存超过几十分钟**，过期时重新 `probe_media()`。近年 YouTube 对部分客户端强制 PO Token / SABR 流，yt-dlp 可能只能拿到低画质格式或 403，**待随 yt-dlp 版本验证**；失败自动降级 B，不要硬扛。
- **B 站（DASH，`m4s` 分片文件）**：视频流与音频流分离，直链在 `bilivideo.com`/`*.mcdn.bilivideo.cn`，**无 `Referer: https://www.bilibili.com` 与合法 UA 会 403**；`ffmpeg -headers` 必须透传 yt-dlp 给出的 `http_headers`。单个 `m4s` 是带 `sidx` 的 fMP4，ffmpeg 能 seek 但**偶发定位偏差或回退到头部扫描（待验证）**；若耗时异常，用 `yt-dlp --download-sections "*t0-t1"` 取小段，或直接切 A2。
- **X/Twitter**：`media_helper.py` 已有 `twimg` 逻辑；纯视频变体直接给 ffmpeg，无需 yt-dlp。
- **Cookie/Referer 透传**：服务沿用 `PAGELENS_COOKIES_FILE` / `PAGELENS_COOKIES_FROM_BROWSER`（默认关，`health` 只返回 `cookiesConfigured` 布尔，README 明确“不自动读取浏览器 Cookie”）。**风险**：把 Cookie 拼进 ffmpeg 的 `-headers` 会出现在进程参数里，同机其他进程可见。加固做法：媒体服务内起一个回环转发端点 `GET /proxy/<一次性 token>`，由服务端附加 Referer/Cookie 并透传 Range，ffmpeg 只读这个本地 URL；token 单次有效、随任务取消失效。没有该加固前，**对需要 Cookie 的站点不走 A，改走 B**。
- **其他**：`yt-dlp` 不支持或需要登录 → `run()` 抛出分类错误 → 降级 B。直播（`probe_media` 已拒绝）不走 A。

### 3.2 通道 B：纯浏览器降级

| 子通道 | 画面干净度 | 是否打扰用户 | 受限条件 | 速度 |
| --- | --- | --- | --- | --- |
| **B0 后台克隆标签页 + `drawImage`** | 干净（无控件/字幕/弹幕） | 否（`active:false`，用户视频不动） | 污染画布、DRM、站点禁多开、后台节流 | 每帧 0.5 到 2.5 s（MSE 需缓冲） |
| B1 就地暂停 seek `drawImage` + 还原 | 干净 | **是**：播放被打断，需还原 | 同上，且广告/直播/用户同时操作 | 同上 |
| B2 CDP `Page.captureScreenshot` + `clip`（`<video>` 边界框） | 带叠加层，可注入 CSS 隐藏 | 横幅 + 与 DevTools 互斥 | `DEBUGGER_BUSY`；DRM 区域可能黑 | 每帧 0.3 到 1 s |
| B3 `captureVisibleTab` + 裁剪 | 带叠加层 | **要切前台**（`captureTab` 里 `tabs.update active:true` + 280ms） | 约每秒 2 次配额（Chrome 文档限制）；窗口被遮挡时截到别的内容 | 每帧 0.5 s 以上 |

**B 的关键事实**

1. **画布污染（CORS tainted canvas）**
   - MSE 播放（YouTube、B站、X 的 HLS→MSE）的 `src` 是页面自己创建的 `blob:`，同源，**不污染**，可 `drawImage` 后 `toBlob`。
   - 直接 `<video src="https://cdn…mp4">` 且无 `crossorigin` 属性时，画布被污染，`toDataURL/toBlob/getImageData` 抛 `SecurityError`（现有 `plVideo('media')` 用 `try/catch` 吞掉的就是这种）。解决：不改页面元素，改走 A 或 B2/B3；**不要**去改页面 `crossorigin` 属性后重载（改变页面行为且常因 CDN 无 CORS 头而失败）。
   - 扩展自己的页面（侧栏/offscreen）里 `fetch` 视频，因 `host_permissions:<all_urls>` 可绕过 CORS，把字节转 `Blob` 后用 `blob:` URL 播放，画布不污染。仅适用于渐进式 MP4 且体积可控（≲150 MB）；DASH/HLS 不适用。定位为补丁，不作为主路径。
2. **DRM（EME / Widevine）**：`video.mediaKeys` 非空即受保护，`drawImage` 与多数截屏路径得到黑帧（也可能随平台、硬件解码不同而不同，**待验证**）。检测后直接提示“该视频受版权保护，无法截图”，**不做任何绕过**。所有通道产出都要过黑屏检测（平均亮度/方差），不依赖 `mediaKeys` 这个单一信号。
3. **seek 打断用户播放**
   - B0 不打断：克隆标签页自己 seek。
   - B1 必须：保存 `{currentTime, paused, playbackRate, muted}` → `plVideo('watch')` 监听用户手动操作 → `control {system:true, action:'pause'}`（`system:true` 让自身暂停不被误判）→ `seek {paused:true}` → 等 `seeked` 与 `requestVideoFrameCallback` 触发（保证帧已呈现）→ 绘制 → 全部还原（含 `silence/restore` 保护的静音状态）。若期间 `seekRevision/pauseRevision` 变化，说明用户介入，立刻中止并只还原。
   - 直播（`plVideo('media').live`）与存在前贴片广告的页面不使用 B1。
4. **后台克隆的边界**（`createInterpretSource` 的经验）
   - 以 `duration` 差 <3 s 判断加载的是同一正片而非广告，30 s 超时。
   - Chrome 对后台标签有计时器节流，且对 MSE 视频有“后台视频轨道优化”，可能让后台标签不渲染新帧，`drawImage` 取到旧帧。**必须以“seek 后帧时间 `mediaTime` 与目标差 <0.5 s”校验**（`requestVideoFrameCallback` 的 `metadata.mediaTime`）。
   - 有些站点禁止同账号多开或会暂停另一个播放器；克隆标签页若让用户原视频被暂停，必须还原并降级到 B1/B2。
   - 如果后台渲染不可靠，改用单独的小窗口（`chrome.windows.create`，非最小化、`focused:false`、移到屏幕外）；仓库在 `extension/lib/agent/research-window.js` 已有“研究窗口”的归属校验、数量上限与清理逻辑可借鉴。**待验证**，建议先在第 7 节的基准里测后台标签在 Chrome 稳定版的实际表现。
5. **CDP（B2）**：`cdpScreenshot(cdp, tabId, {selector:'video', quality})` 已能按选择器取 `clip`；应在截取前
   - 暂停并 seek（B0/B1 的流程），
   - 注入 CSS 隐藏控件/弹幕，
   - `Emulation.setFocusEmulationEnabled` 让后台标签也能渲染（`cdp.js` 的 `setFocusEmulated` 已记录该状态），
   - 附加期间显示调试横幅会改变视口高度，**横幅出现后再计算 `clip`**，并乘 `devicePixelRatio`。
   - 并发：同一 tab 的附加是引用计数，帧循环全程用一个 `cdp.acquire()`，结束再 `release()`，避免每帧附加/分离闪横幅。
6. **`captureVisibleTab`（B3）**：只截当前窗口可见区域，必须把目标标签切前台（`captureTab` 已封装并经 `getTabGate().runFocus` 串行，以免和别的会话抢焦点）。拿到整页截图后，用页面里 `video.getBoundingClientRect()` × `devicePixelRatio` 在扩展页的 `OffscreenCanvas`/`createImageBitmap` 里裁剪。两次截图至少间隔 500 ms 以守住每秒 2 次的配额。
7. **传输**：页面内 `toBlob({type:'image/webp', quality})` → `FileReader` 转 base64（与 `plPageAudio` 的 `toB64` 同法）→ `executeScript` 返回；单帧 100 到 300 KB 量级可接受，超过 1 MB 的帧分块返回。
8. **MV3 Service Worker 生命周期**：多帧循环不要放在 SW 里，沿用侧栏作为调度方（现有同传、转写也是如此），SW 只做 `executeScript`/`debugger` 等 API 代理，避免 30 s 空闲回收。

### 3.3 通道 C：平台原生 Storyboard / 雪碧图

- **YouTube**：yt-dlp 的 `formats` 里有 `format_id` 形如 `sb0…sb3`（`format_note: storyboard`、`ext: mhtml`），含 `fragments[].url` 的雪碧图（每张 5×5 个缩略帧）。典型缩略帧尺寸约 48×27、80×45、160×90，部分视频有 320×180（**待验证**）；帧间隔约 2 到 10 秒，随视频总长变化。
- **B站**：`x/player/videoshot` 一类的非官方接口可拿到 10×10 雪碧图与时间索引（**待验证，接口可能随时变更**）。
- 抓取：这些 URL 通常无需 Cookie，扩展的 SW 凭 `host_permissions` 可直接 `fetch`，也可由 yt-dlp 提供，**不需要 ffmpeg**。

**能不能直接用？不能进正文，但很值：**

| 用途 | 可用性 |
| --- | --- |
| 文章正文配图 | **不可用**：160×90 放到微信 750px 宽会糊成马赛克 |
| 视频类型判别、块差异去重、talking-head 粗识别 | **可用**：整段视频只需几张雪碧图，几十 KB 到几 MB，几百毫秒 |
| 阶段 2 候选窗的粗筛（先剔除静止/重复段） | **可用**，可把候选窗评估量减少一半以上 |
| UI 缩略图条、让用户手动勾选/调整时间点 | **可用**，零成本、秒出 |
| 所有通道失败时的兜底 | 可用，但要明确标注“低清预览”，不自动入文 |

## 4. 推荐架构

### 4.1 能力探测与路由

```text
probe(): 并行
  ├─ pingNativeHost()                       // native-host.js
  ├─ probeMediaHelper()                     // /health → bins{yt-dlp,ffmpeg,ffprobe}, cookiesConfigured
  ├─ plVideo('media')                       // src/blob?/live/duration
  └─ video.mediaKeys / crossOrigin 检查       // DRM / 污染预判

route(source):
  live / DRM                         → 提示不支持（仅可保存封面/poster）
  helper.ready && 站点可解析          → A1 流式 seek
      失败(连续3次/均值>8s) 或 需整片扫描 → A2 下载低清 + 本地 ffmpeg
      403/需登录/Cookie 且无 /proxy 加固 → B
  否则                                → B0 后台克隆 drawImage
      失败(污染/后台不渲染/站点多开)   → B1 就地暂停截取+还原
      失败(DRM 黑/污染)               → B2 CDP clip（需用户同意调试横幅）
      失败                           → B3 captureVisibleTab（需切前台，用户确认）
  全部失败                           → C 低清 storyboard 预览 + 提示用户手动截图
```

每个通道产出统一结构，便于上层与下游（VLM、存储）不关心来源：

```jsonc
{ "t": 754.2, "channel": "A1|A2|B0|B1|B2|B3|C", "w": 1280, "h": 720,
  "mime": "image/webp", "bytes": 91234, "blackScore": 0.02, "sharp": 183.5,
  "pHash": "9f3c…", "tainted": false, "attempts": 1 }
```

### 4.2 两分辨率策略

```text
storyboard / 360p 流 → 阶段 1 所需的粗筛与类型判别 → 阶段 2 小图取样 → 选出 N 个最终时间戳
                                                                         │
最终 N 个时间戳 ───────────────────────────────→ 720p / 1080p 流逐帧 -ss 精准抓取（只有 N 张）
```

好处：低清阶段便宜且可大并发；高清阶段只付 N 个 GOP 的流量。B 通道里“低清”由 `drawImage` 到 320px 画布实现，“高清”就是同一元素按原生分辨率绘制，同样适用。

### 4.3 图像参数

| 项 | 推荐 | 说明 |
| --- | --- | --- |
| 尺寸 | 长边 ≤ 1280；代码/PPT 且源 ≥1080p 时 ≤ 1920 | 微信正文宽约 750 CSS px（2× 屏约 1500 px），1280 足够；代码需 1920 以保证字符清晰 |
| 格式 | **WebP**（`quality 80 到 85`）为内部存储；导出微信/Obsidian 时再按目标转 JPEG（q≈85） | 微信图床/编辑器对 WebP 兼容性不稳定，导出层负责转码；转码链路见资产/导出报告 |
| PPT/代码/终端 | 无损 WebP 或 `quality ≥ 90` | 平坦色块下无损体积常小于有损；JPEG 会在文字边缘产生振铃 |
| 采样缩放 | `scale='min(W,iw)':-2:flags=lanczos` | 不放大；`-2` 保持偶数边 |
| 缩略图（VLM/UI） | 384 px 宽，JPEG q70 | 联系表拼图 3×3 一张 |
| 单帧体积（估算） | 1280×720 WebP q82 约 40 到 120 KB；JPEG q3 约 80 到 200 KB；无损屏幕类 100 到 400 KB | 10 张约 0.5 到 2 MB |
| 元数据 | 不保留 EXIF/来源 URL；文件名 `{videoKey}-{mmss}-{hash8}.webp` | 避免泄露带签名的直链 |

### 4.4 需要新增/改动的接口（设计，非本任务实施）

- `tools/media_helper.py`：`POST /jobs` 的 `purpose` 增加 `'frames'`（现在白名单只有 `audio|transcript`）；请求体需带 `times[]`/`windows[]`，现有上限是 `0 < Content-Length <= 65536`，足够但要校验数组长度（≤100）；新增 `GET /jobs/{id}/frame/{n}`、`GET /jobs/{id}/thumbs/{windowIdx}`；`health` 增加 `frames: true` 能力位，供老服务识别（`downloaded-audio-source.js` 对老服务已有“版本过旧，请重启”的先例）。
- **缓存坑**：`expire_cache_item()` 对没有 `meta.json` 的目录按 `mtime > 3600 s` 直接删除，且 `CACHE_RESERVED_NAMES = {'analysis'}`。帧缓存目录必须写 `meta.json`（含 `cached_at`），或加入保留名并另设过期策略，否则一小时后被清掉。
- `extension/lib/`：新增 `frame-source.js`（路由 + 统一结构）、`frame-pick.js`（阶段 2 评分/去重，可纯 JS 在扩展页用 `OffscreenCanvas` 跑，作为无 ffmpeg 时的 B 通道评分）、复用 `interpret-source.js` 的后台克隆骨架。
- `native/pagelens-host.mjs`：**无需改动**。
- `docs/feature-map.md`：入口落地后按仓库约定补一行；`AGENTS.md` 中的同传声音契约不涉及本功能，不要动 `test_voice_contract.mjs`。
- 测试：沿用 `extension/tools/test_cdp_tools.mjs` 的 CDP mock 方式，以及 `tools/test_media_helper.py` 里 `HAS_MEDIA_TOOLS` 的“有工具才跑”模式，用 `ffmpeg lavfi color/testsrc` 合成带黑场、转场、PPT 翻页的测试视频，**不依赖真实站点**。

### 4.5 预算：30 分钟视频出 10 张图（估算，需实测）

| 步骤 | 通道 A（有媒体服务） | 通道 B0（无服务） |
| --- | --- | --- |
| 元数据 + 直链解析 | 3 到 8 s（含 JS 挑战，命中缓存 <1 s） | 开后台标签并等待同一正片 2 到 8 s |
| 转写/大纲（已有流程） | 不计入本报告 | 同左 |
| storyboard 粗筛 | 0.3 到 1 s，几百 KB 到数 MB | 无（B 通道没有 storyboard，可选） |
| 25 个候选窗取样 | 并发 3 路，约 15 到 30 s，流量约 25 到 60 MB（360p） | 25 次 seek + 每次 2 到 4 帧绘制，约 40 到 90 s |
| VLM 过滤（可选） | 3 次调用，约 5 到 15 s | 同左 |
| 10 张高清成图 | 并发 3 路，约 8 到 20 s，流量 5 到 30 MB | 约 15 到 30 s |
| **合计** | **约 40 到 90 s；流量 30 到 90 MB；磁盘近 0** | **约 1.5 到 3 分钟；站点自身流量（用户已缓冲部分可复用）** |
| 产物体积 | 10 张 WebP 约 0.5 到 2 MB；缩略图/联系表约 0.5 MB | 同左 |

对照：若下载 720p 全片再抽帧，仅下载就需 270 到 560 MB 与 3.5 到 8 分钟（20 Mbps），明显劣于上述方案。

## 5. 竖屏、字幕、弹幕

- **竖屏（9:16，1080×1920）**：用 `videoWidth < videoHeight` 判定。长边 ≤1280、短边 ≤720，不强行补黑边到 16:9；文章渲染层限制显示宽度（约 50 到 60%）或把相邻两张并排。B2/B3 截屏时页面（如抖音、TikTok 网页版）周围有大量 UI，**必须按 `<video>` 边界框裁剪**。
- **弹幕/站点叠加**：见 2.5。A 与 B1（`drawImage`）不含 DOM 叠加层，是推荐形态；B2/B3 要注入 CSS 隐藏并做帧级校验。
- **硬字幕**：保留，提供可选裁条。字幕与正文文字重复，VLM `textOnScreen` 只在“屏幕文字不同于旁白”时才作为取点加分项。

## 6. 风险清单与规避

| # | 风险 | 表现 | 规避 |
| --- | --- | --- | --- |
| 1 | 防盗链/签名直链（Referer、UA、IP 绑定、过期） | ffmpeg 403 或中途断流 | 透传 yt-dlp 的 `http_headers`；直链随任务获取、不长缓存；过期重新 `probe_media()`；失败走 B |
| 2 | Cookie 暴露在进程参数 | 同机进程可读 | 默认不启用；启用需 `/proxy` 回环转发，不进 argv；日志沿用 `sanitize_event_error` 脱敏 |
| 3 | YouTube 新限制（PO Token/SABR/JS 挑战） | 只有低清或 403 | 更新 yt-dlp 与 JS 运行时（已有提示）；自动降级 B；A 失败不阻塞整体 |
| 4 | 无 Native Host / 无媒体服务 | `probeMediaHelper` 失败 | B0 默认可用，不强制安装；UI 给“安装后质量更好、更快、不打扰播放”的一次性引导（`mediaHelperStartHint`），不反复弹 |
| 5 | DRM 黑帧 | 全黑/纯色 | 全通道黑屏检测；明确提示“受保护内容无法截图”；**不做绕过** |
| 6 | 画布污染 | `SecurityError` | 预检 `getImageData(0,0,1,1)`；切 A/B2/B3 |
| 7 | 后台标签不渲染新帧 | 取到旧帧 | 用 `requestVideoFrameCallback.mediaTime` 校验；失败改独立小窗或 B1 |
| 8 | 打断用户播放 | 视频被暂停/跳走 | 优先 B0；B1 全程保存/还原，`watch` 监测用户介入后立即中止 |
| 9 | 广告前贴/中插 | 截到广告 | `duration` 差校验（沿用 `createInterpretSource` 的 3 s 容差）；`mediaTime` 与目标偏差校验；VLM 可识别广告卡 |
| 10 | 竖屏/多画面/画中画 | 尺寸异常、截错播放器 | `pickBestVideoIndex` 选主播放器，允许用户在 UI 选择；竖屏按 5 节处理 |
| 11 | 硬字幕/弹幕遮挡关键内容 | 画面不可用 | A/B1 无 DOM 叠加；B2/B3 隐藏叠加层；窗内降权字幕重叠；允许用户换点 |
| 12 | 直播、播放列表、超长视频 | 无法完整获取/成本失控 | `probe_media` 已拒绝直播与播放列表；>2 小时分章节批处理并要求用户确认 |
| 13 | CDP 横幅/与 DevTools 冲突 | `DEBUGGER_BUSY`、用户困惑 | 仅在 A/B0/B1 都失败时才用，并先征得同意；帧循环用单次 `acquire` |
| 14 | `captureVisibleTab` 配额与前台抢占 | 报配额或截错窗口 | ≥500 ms 间隔；走 `getTabGate().runFocus`；放最后 |
| 15 | 缓存被误清 | 帧丢失 | 见 4.4 的 `meta.json`/保留名 |
| 16 | 隐私：帧发给 VLM 与第三方 | 内容外传 | 与现有 ASR/TTS 设置一致，VLM 默认关闭或需显式配置；缩略图联系表可减少暴露面；文章流程需告知用户 |
| 17 | 版权 | 复制内容 | 仅服务于用户本人对已访问视频的个人笔记/引用，导出时保留来源与时间戳链接；不提供批量抓取站点能力 |

## 7. 落地前必须实测的清单

1. **基准脚本**（放 `extension/tools/` 或 `tools/`，用本地合成视频 + 少量公开测试视频）：测 A1 单帧耗时/流量（720p、1080p）、A2 下载耗时、`-skip_frame nokey` 场景检测耗时；对比不同 GOP。
2. **B 站 fMP4 `-ss` 行为**：是否真随机访问，还是回退线性扫描。
3. **后台标签渲染**：在 Chrome 稳定版里，后台标签 seek 后 `drawImage` 是否拿到目标帧；是否需要独立小窗。
4. **storyboard 实际可得性**：YouTube `sb*` 的帧尺寸/间隔分布；B站 videoshot 的稳定性。
5. **阶段 2 权重调参**：20 条覆盖三类视频的样本，人工标注“好帧/坏帧”，用命中率调 0.4/0.3/0.2/0.1 及去重阈值。
6. **ffmpeg 版本能力**：`blurdetect` 等滤镜是否可用（conda 环境里的 ffmpeg 版本不同）；不可用则退回 Laplacian 方差的自实现。
7. **黑屏/DRM 判定阈值**：在受保护与非受保护样例上标定亮度/方差阈值，避免误杀暗场景。

## 8. 最小可行版本（对齐 UX/MVP 路线图）

- **MVP-1（无需新服务）**：B0 后台克隆 + `drawImage`；阶段 2 在扩展页用 `OffscreenCanvas` 做黑屏/清晰度/pHash/块差异；文本大纲定候选窗；WebP 输出。
- **MVP-2**：媒体服务增加 `frames` 任务（A1 + 单帧）；两分辨率策略；storyboard 粗筛与 UI 缩略图条。
- **MVP-3**：联系表 VLM 过滤、A2 下载低清扫描、`/proxy` 加固后开放 Cookie 站点、B2/B3 兜底与站点 CSS 适配。
