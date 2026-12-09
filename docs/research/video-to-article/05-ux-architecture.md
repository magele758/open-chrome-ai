# 视频一键转图文文章：UX 与端到端架构设计

- 任务：`v2a-ux-architecture`（shard）· run `run-fd3d5502c6cc` · base `6bf294a`
- 范围：一键入口、异步任务体验、关键帧微调、数据契约、分期路线。关键帧抽取通道（ffmpeg / canvas / CDP）、VLM 融合、导出集成由同批其他报告展开，这里只定义与 UX 相关的接口边界。
- 约定：文中路径均相对仓库根；符号名取自当前工作区代码。本文是设计稿，未改动任何源码。

## 0. 结论摘要

1. 入口放在 `#btn-summarize-video` 同一行（`.media-video-actions`），做成**分裂按钮**「一键转图文 ▾」。主体点击就按上次或默认预设直接开跑；`▾` 里只有「风格」和「配图密度」两组单选。总结、同传、图文是三个不同产物，各自保持独立。
2. 任务编排先留在侧栏，复用 `startSummarizeVideo` 的会话忙碌与取消骨架（`session.busy` / `session.abort`）。每个阶段结束都把检查点写进 IndexedDB，关闭侧栏后可恢复。后台宿主化放到 V2。
3. 结果是消息流里的一张「图文卡」，消息只存 `jobId`。图片二进制和候选帧放 IndexedDB（`va:` 前缀），不能内联进会话记录，否则会撞上 `storage-maintenance` 刚清理过的臃肿记录问题。
4. 换风格重写、微调图片都不重跑转写和抽帧：`transcript` 与 `candidates` 按 `videoIdentity(url)` 缓存，写作阶段是唯一重复付费的步骤。
5. 关键帧微调的最小闭环是四个动作：`-1s / +1s` 重截、替换为当前播放画面、删除、点时间戳跳回原视频。其中后三个只依赖现有的 `injectVideo` 命令，不依赖新服务。

## 1. 一键入口与产品定位

### 1.1 三个视频动作的分工

| 动作 | 用户心智 | 产物 | 现有实现 | 是否占用播放器 |
| --- | --- | --- | --- | --- |
| 一键总结视频 | 帮我读懂 | 一屏以内的纯文字摘要，时间轴作文末补充 | `video-actions.js` 的 `startSummarizeVideo`、`lib/summarize-transcript.js`，结果区 `#video-summary-result` | 否 |
| 同声传译 | 边看边听中文 | 实时字幕与配音 | `startInterpret`、`interpretController` | 是，要占住音频所有者 |
| **一键转图文**（新增） | 给我一篇能发的文章 | 带关键帧的 Markdown 文章与可导出资产包 | 新增 `video-article` 模块，复用转写、`captureTab` 与 `injectVideo` | 默认否，只在抽帧时短暂 seek |

不打架的三条规则：

- **共享文稿，不共享产物。** 三个动作都经过 `packForMedia()` → `usableTranscript()` 取同一份 `captionsCues`，不用各自重复转写。一键总结生成的文稿，图文可直接用，反之亦然。
- **共享互斥只在播放器上。** 图文抽帧要 seek 视频，而同传把播放器当时钟（`interpret-host.js` 依赖播放进度）。同传正在运行时，图文默认走「不碰播放器」通道（离屏或本机 ffmpeg），拿不到通道就提示「同传期间无法抽帧，先停止同传或使用本机媒体服务」。这条规则与 `docs/sidepanel-redesign-development.md` §6.3「后台准备不能调用页面暂停、播放、seek、静音」一致。
- **图文不覆盖总结。** 总结继续写入 `state.videoSummary` 和 `#video-summary-result`。图文走独立 `state.videoArticle`，并作为一条消息进入会话，对应该文档 §3.4 的「总结视频结果不覆盖文章对话」。

### 1.2 入口位置

按顺手程度排序，MVP 只做 A 和 B。

| 位置 | 做法 | 理由 |
| --- | --- | --- |
| A. 音视频区主按钮（`media-chrome.js` + `index.html:243` 一行） | 在 `.media-video-actions` 里 `#btn-summarize-video` 之后插入 `#btn-video-article`（分裂按钮）。`renderTranscribeAction()` 里按 `sum` 的同一判断控制 `disabled`、忙碌态和文案 | 视频用户的视线已在这里。`renderTranscribeAction()` 已集中处理 `hasPlayer / canShare / recording` 的可用性，可复用同一套判断 |
| B. 收起态与窄栏的紧凑条 | 在 `index.html:614` 的 `#btn-summarize-bar` / `#btn-interpret-bar` 旁加 `#btn-article-bar`（单字「文」）。运行中变 `■` 表示取消 | 沿用 `bar.textContent = recording ? "■" : "总"` 的模式，侧栏收起音视频区后依然一键可达 |
| C. 对话输入框上方芯片（`workflow-shortcuts.js`） | 现有 `shortcutsForPage(tab.url)` 只按电商站点返回功能。V2 可在 `flows/workflow-context.js` 增加视频站点页类型（YouTube、B 站），渲染一个「转图文」芯片，点击仍调用同一入口函数 | 让在对话区的用户也能触发，但依赖 `flows/` 的页面识别扩展，放 V2 |
| D. 斜杠与 Skill（`slash-menu.js`） | `slash-menu.js` 只列出 `slashItemsFromSkills` 与 Hub 项，没有内置命令。可在 `extension/skills/index.json` 注册一个内置技能「视频转图文」，用户在输入框键入 `/视频` 或说「把这个视频写成图文」时由模型调用同一工具 | 给喜欢打字的用户和外部 Agent 一个入口。V2 做，见 §1.4 |

不建议的位置：塞进「文稿与工具」折叠区（`#media-tools`）。这个区默认收起，会违背一键的承诺。

### 1.3 「点下就出图文」与轻量可选项

**默认预设：** `style = "notes"`（要点图文笔记）、`density = "medium"`。第一次点击完全不弹窗，直接开跑。

**分裂按钮 `▾` 弹层只有两组单选，各三到四项：**

| 组 | 选项 | 对写作与抽帧的实际影响 |
| --- | --- | --- |
| 风格 `style` | 要点笔记 `notes`（默认）· 公众号长文 `longform` · 小红书图文 `xhs` · 教程步骤 `tutorial` | 切换提示词模板与段落形态；`xhs` 同时把每图配文限制到短句，`tutorial` 偏向每步一图 |
| 配图密度 `density` | 精简 `light` · 适中 `medium` · 丰富 `rich` | 决定「规划截图点」阶段的目标张数与最小间隔，见 §3.4 的 `DENSITY_PRESETS` |

设计要点：

- 选项只在点 `▾` 时出现，选择后**立刻记住**并更新按钮副标题，例如「一键转图文 · 公众号长文」。再次点击主体按钮直接用该预设。
- 偏好写进 `state.settings.videoArticle`（`lib/storage.js` 的 `normalizeSettings` 对应加一个浅层字段），不新增设置页。「设置 → 高级配置」不放它。
- 结果出来之后换风格走卡片上的「换风格重写」，不回到入口修改。这是第二次点击的路径，见 §2.3。

**首次点击前置检查**（与 `startSummarizeVideo` 一致）：

1. `requireModel("text")`；失败走 `pushError(needModelMessage("text"))`。
2. 没有可用文稿时调用 `startTranscribe()`，沿用 `needAsrSettings` 的缺 ASR 引导。
3. 图文新增前置：配图需要 VLM（视觉模型）时，检查 `state.settings` 是否有可用视觉模型；没有就降级为「纯文本章节 + 自动抽帧但不让模型看图」，在进度卡里标注「未使用视觉模型，配图按时间点均匀选取」，并给「去配置」链接。不能因此阻止出稿。
4. 专注标签页模式（`state.surfaceMode === "tab"`）下没有自动关联网页。沿用 `noInterpretTargetNotice` 的做法，没有目标视频页时提示「请先点击『关联网页』选择视频标签页」，并复用 `mediaActionTab()` 解析目标标签。

### 1.4 斜杠与对话路径

对话路径只是同一个任务的另一种触发方式，不要再造一条流水线：

- 内置 Skill「视频转图文」的正文只描述两件事：何时调用，以及调用统一的 `start_video_article` 工具（V2 注册到 `lib/agent/tools.js`）。工具内部走和按钮同样的 `startVideoArticle()`，返回 `jobId` 与摘要，不把整篇文章塞回对话上下文。
- 工具结果仍然渲染成同一张图文卡，保证对话入口和按钮入口行为一致。

## 2. 异步长任务与交互体验

### 2.1 任务归属与不中断

一个视频任务通常需要几分钟到十几分钟。必须满足三条：

1. **切标签不中断。** 任务发起时就把来源固化为快照，同 `startTranscribe` 中 `const tab = { ...target }` 的做法。`VideoArticleJob.source` 保存 `tabId`、`url`、`videoIdentity`、`title`、`duration`。此后所有阶段只看快照，不读 `state.tab`。`docs/sidepanel-redesign-development.md` §6.1 也强调任务身份不能只靠 tabId。
2. **切会话不中断。** 任务绑定发起时的 `session`（`session.busy`、`session.abort`、`notifySessionStore()`、`markSessionUnread()`）。非前台会话完成时标记未读，和 `startSummarizeVideo` 的 `foreground()` 判定相同。
3. **关侧栏可恢复。** 每个阶段的产出写入 IndexedDB，任务记录带 `stage` 与 `status`。侧栏重开时发现 `status = "running"` 且没有存活的执行者，将其置为 `paused` 并显示「继续」，不静默重跑。MVP 的执行者在侧栏里，所以关闭侧栏等同暂停。真正后台运行放到 V2（见 §5）。

任务并发策略：每个会话同一时间最多一个图文任务（再次点击变成「取消」）。全局最多 2 个在跑，其余排队，沿用 `docs/sidepanel-redesign-development.md` §6.2 提议的 2 路上限，避免长任务挤满模型槽位。

### 2.2 阶段与进度可视化

四个用户可理解的阶段，每个都可取消，也都有独立缓存键：

| # | 阶段 `stage` | 用户看到的文案 | 实际工作 | 复用 / 缓存 | 失败后的可恢复点 |
| --- | --- | --- | --- | --- | --- |
| 1 | `transcript` | 获取字幕 / 转写 | 字幕优先；没有字幕时走 `transcribeTab`（下载音轨 + ASR） | `getCachedTranscript(url)`、`loadPageCaptions`、`isReusablePageTranscript`；同源命中直接跳过 | 带 `complete=true` 的文稿已持久化 |
| 2 | `plan` | 规划章节与截图点 | 模型读文稿，输出章节结构与候选截图时间点，只产出 JSON，不写正文 | 键为 `identity + transcriptHash + style + density`；换风格只重做这一步和第 4 步 | 计划 JSON 已持久化 |
| 3 | `frames` | 抽取关键帧 | 按计划时间点并带抖动窗口取多张候选帧，可选 VLM 评分去重 | 键为 `identity + timeBucket`；**与风格无关，不随换风格失效** | 每张候选帧已写入 `va:frame:` |
| 4 | `write` | 图文生成中 | 模型把章节、文稿片段与入选关键帧合成 Markdown，流式输出 | 不缓存模型输出，只保留最新版本，旧版本进 `revisions` | 流式文本每 N 个 token 落盘一次 |

用户可见的体验：

```text
┌ 图文任务 · 《视频标题》 ───────────────────────────── [取消] ┐
│ ✓ 获取字幕   ✓ 规划章节(7 节/12 张)   ● 抽取关键帧 8/12   ○ 生成图文 │
│ ░░░░░░░░░░░░░░░▓▓▓▓▓░░░  复用了本地文稿缓存 · 已用 1:42             │
└────────────────────────────────────────────────────────────────┘
```

- 卡片作为 bot 消息出现在消息流里，进度更新走 `paintBot(botMsg, { session })` 的同一增量渲染通道，不新建全局 DOM。
- 同一状态摘要同步到：`videoContextBits()` 的底部提示（「图文：抽帧 8/12」）、`renderMediaChrome` 的 `media-status-label`，以及并行会话标签条里的阶段短语（`session-tabs.js` 的 `PHASE_LABEL` 机制）。
- 每个阶段完成后增量展示：阶段 2 结束就能看到章节大纲和占位图；阶段 3 中每截到一张就把占位换成缩略图；阶段 4 流式输出时图片已在原位。用户在第 2 分钟就能看到东西，不用盯空转圈。
- 取消：按钮变 `■`，`abort.abort()`。已完成阶段的产出保留，卡片显示「已取消，已保留文稿与 8 张候选帧，点击继续」。取消不删除任何缓存。
- 失败分类给出下一步动作，而不是一条 `err.message`：缺 ASR → 去配置；下载被拒 → 更新 yt-dlp（`media_helper.py` 已有分类文案）；抽帧不可用 → 切换通道或接受均匀取点；模型超时 → 重试第 4 步。

### 2.3 缓存复用与「二次改稿 100% 复用」

缓存分三层，键都以 `videoIdentity(url)`（`lib/library.js`，已处理 YouTube、B 站分 P 等规范化）开头：

| 层 | 内容 | 存放 | 键 | 何时失效 |
| --- | --- | --- | --- | --- |
| L1 文稿 | cues + text + `source` + `complete` | 现有 `captions.js` 缓存与文稿库 | `identity` | 用户点「重新取文稿」 |
| L2 候选帧 | 每个候选时间点的缩略图 + 原图 Blob + 抽取参数 | `idb-kv.js`，前缀 `va:frame:<identity>:<tMs>` | `identity + 毫秒时间点 + 通道` | 用户清除视频缓存，或超出容量被淘汰 |
| L3 计划与成稿 | `ArticleSection[]`、Markdown、`revisions` | `idb-kv.js`，前缀 `va:job:` | `jobId` | 删除任务 |

三类二次操作的复用关系：

| 用户动作 | 重跑阶段 | 复用 | 额外成本 |
| --- | --- | --- | --- |
| 换风格重写（`notes` → `longform`） | 2（可选）+ 4 | L1 文稿、L2 全部候选帧，已入选的帧优先沿用 | 仅两次模型调用，无下载与抽帧 |
| 微调某张图 | 无 | 全部 | 仅重截一帧并替换 |
| 改密度（`medium` → `rich`） | 2 + 3（只补抽新增点）+ 4 | L1、已有 L2 | 只抽新增时间点的帧 |
| 重新取文稿 | 1 起全部 | 无 | 全量 |

**验收标准：** 同一视频第二次换风格，网络下载量为 0、`transcribeTab` 调用 0 次、抽帧 0 次。

存储与淘汰：

- `va:frame:*` 并入 `lib/storage-maintenance.js` 的统计与瘦身（目前统计配音缓存、配音归档、历史会话与其他数据），新增一个分类「图文素材」并在「设置 → 高级配置 → 存储与缓存」可单独清理。沿用 `dub-cache.js` 的 LRU 和 7 天 TTL 思路，帧缓存默认 14 天、容量默认 200 MB，可配置。
- 候选帧存 JPEG（质量 0.8，长边不超过 1280px），另存 240px 缩略图用于微调面板。不要存 PNG 或 base64 字符串。
- 会话记录里只保留 `{ kind: "video-article", jobId }`，历史导出时再展开。

### 2.4 关键帧微调：最小闭环

用户最痛的是截到过渡帧、眨眼帧、转场叠化、字幕遮挡。目标是不离开侧栏、两次点击内修好一张图。

**图文卡里每张图的悬浮操作条（桌面悬停，窄栏点击展开）：**

| 控件 | 行为 | 依赖 | 成本 |
| --- | --- | --- | --- |
| `−1s` / `+1s` | 以当前 `tMs` 为中心偏移后重截。长按连续微调，步长 0.1 s、0.5 s、1 s 可在小菜单里切换。结果写成新的 `KeyframeAsset`，旧的保留在 `history` 里供「撤销」 | 抽帧通道 `grab(tMs)`；缓存里有相邻候选则秒出 | 一次抽帧，无模型调用 |
| 候选条（可选） | 在图下方显示该点附近 3 到 5 张候选缩略图（来自 L2），点选替换 | L2 候选帧 | 零成本 |
| 用当前播放画面 | 通过 `injectVideo(tabId, "state")` 读 `currentTime`，再按 `grab` 截该时刻，并把图的时间戳改为该时刻。用户先在原视频里拖到想要的画面，再回侧栏点它 | `injectVideo` 的 `state`、`seek` 命令；需要视频标签仍在 | 一次抽帧 |
| 删除此图 | 把资产标记 `deleted`，Markdown 中移除对应图片行，保留撤销（5 秒 toast 加卡片底部「恢复」） | 无 | 零 |
| 点击时间戳 | 在原标签 `injectVideo(tabId, "seek", { seconds, paused: true })`，并调用 `activateMediaTab(tabId)`（`media-chrome.js`）把标签切到前台。标签已关闭则提示「原视频页已关闭」并提供「重新打开此时间点」（`url` + `?t=`） | `seek` 的 `paused` 选项已存在 | 零 |

关键约束：

- 微调只改本张图，**不触发整篇重写**。Markdown 中图片用稳定引用 `![](va://frame/<assetId>)`，导出时再换成真实路径或 URL，所以更换 `assetId` 的指向就能原位替换。
- 图下的说明文字（`caption`）是模型生成的。图被替换后，说明默认保留；只在用户点「重写说明」且有 VLM 时才让模型重看图再写，避免因换帧意外改变整段正文。
- 微调动作不进模型上下文，也不计入会话 Token。
- 播放器相关的三个动作（`用当前播放画面`、`点击时间戳`、通道为页面内抓取的重截）在源标签已关闭或页面导航到别的视频时都要失效并说明原因，不能操作新页面。这一点沿用现有 `docs/sidepanel-redesign-development.md` §6.3「源导航和关闭不得让任务操作新页面」的规则。校验方式：执行前比对 `videoIdentity(tab.url)` 与 `job.source.identity`。

### 2.5 边界情况与降级

| 情形 | 表现 | 降级 |
| --- | --- | --- |
| 视频无字幕且未配 ASR | 阶段 1 失败 | 复用 `needAsrSettings` 引导；已有本机归档时 `loadTimelineArchive(url)` 命中则可继续 |
| 直播、无时长、超长（> 2 小时） | 估算成本高 | 超过阈值时弹确认并给出预计张数与 Token 上限，用户选「只处理前 N 分钟」或「分段出稿」 |
| 多视频页（`videoCount > 1`） | 目标不唯一 | 沿用 `#btn-video-switch` 当前选中的画面，卡片头部显示「画面 2/3」 |
| DRM、跨域受限的画面 | 页面内抓取得到黑屏或抛安全错误 | 自动尝试下一个通道（本机 ffmpeg），再失败则该节为「无图」并在卡片标注，不阻断出稿 |
| 纯音频或播客页 | 没有画面可抽 | 入口按钮置灰并说明「没有可截取的画面」，引导使用一键总结 |
| 抽到黑屏、片头片尾、转场帧 | 质量差 | 先做廉价规则过滤（平均亮度、与相邻帧的差异、拉普拉斯方差）；有 VLM 时再评分。过滤后候选不足就扩大抖动窗口 |
| 同传正在运行 | 播放器被占用 | 见 §1.1 规则二 |
| 模型输出引用了不存在的图 | 悬空图片引用 | 写作结果落盘前做校验，丢弃未知 `va://` 引用，并追加漏用的高分图到章节末尾 |
| 视频页导航到别的视频 | 来源失效 | 任务继续，但所有页面内动作被禁用，提示来源已变 |
| 存储空间不足 | 写入失败 | 提示清理并保留已完成阶段，不静默丢帧 |
| 用户提示注入（字幕里含指令） | 安全 | 沿用 `wrapUntrusted`，文稿一律作为不可信引用材料，与 `summarizeTranscript` 的系统提示一致 |

## 3. 端到端数据契约草案

三个核心对象加两个辅助对象。用 JSDoc 风格表达，实现时放在 `extension/lib/video-article/schema.js`（新建，MVP 范围，纯数据与校验，无 DOM 依赖，便于 Node 单测）。

```ts
type Stage = "transcript" | "plan" | "frames" | "write";
type JobStatus = "queued" | "running" | "paused" | "done" | "canceled" | "error";
type ArticleStyle = "notes" | "longform" | "xhs" | "tutorial";
type Density = "light" | "medium" | "rich";

interface VideoArticleJob {
  schema: 1;
  id: string;                    // crypto.randomUUID()
  sessionId: string;             // 发起会话；消息只存 jobId
  messageId?: string;            // 图文卡所在的 bot 消息
  source: {
    tabId: number | null;        // 仅用于本次运行时的页面内动作，不能作为身份
    url: string;
    identity: string;            // videoIdentity(url)，缓存主键
    title: string;
    durationSec: number;
    videoIndex?: number;         // 多视频页的画面序号
    platform: "youtube" | "bilibili" | "other";
  };
  options: {
    style: ArticleStyle;
    density: Density;
    language: string;            // 默认 state.settings.answerLanguage
    useVision: boolean;          // 实际是否让模型看图（无视觉模型时为 false）
    channel: "auto" | "page" | "helper";  // 抽帧通道偏好
  };
  stage: Stage;                  // 当前或失败时所在阶段
  status: JobStatus;
  stages: Record<Stage, {
    status: "pending" | "running" | "done" | "skipped" | "error";
    cache: "hit" | "miss" | "partial" | null;
    startedAt?: number; endedAt?: number;
    progress?: { done: number; total: number };
    error?: { code: string; message: string; action?: "config-asr" | "update-helper" | "retry" | "switch-channel" };
  }>;
  transcript: {
    source: string;              // captionsSource: subtitles | asr-full | ...
    hash: string;                // 文稿内容哈希，用于计划缓存键
    cueCount: number;
    complete: boolean;
  };
  sections: ArticleSection[];    // 阶段 2 产出，阶段 4 补全正文
  assets: Record<string, KeyframeAsset>;   // assetId → 资产，含候选帧
  article: {
    markdown: string;            // 使用 va://frame/<assetId> 引用图片
    revisions: { at: number; style: ArticleStyle; markdown: string }[]; // 最多保留 5 版
    title: string;
    summary: string;             // 导语或摘要，导出到平台时复用
  } | null;
  metrics: { inputTokens: number; outputTokens: number; visionImages: number; durationMs: number };
  createdAt: number;
  updatedAt: number;
}

interface ArticleSection {
  id: string;
  title: string;
  startSec: number;              // 对应视频区间，用于校验图片时间与回跳
  endSec: number;
  cueRange: [number, number];    // 文稿 cue 下标区间，写作时按需取原文片段
  intent: string;                // 本节要表达什么，规划阶段给出
  plannedShots: {
    tSec: number;                // 规划的截图时间点
    reason: string;              // 为何此处值得配图（例如「出现架构图」）
    assetId?: string;            // 选定后的资产
  }[];
  body?: string;                 // 阶段 4 生成的段落
}

interface KeyframeAsset {
  id: string;                    // 稳定，用于 va://frame/<id>
  jobId: string;
  tMs: number;                   // 在视频中的毫秒时间点（用户可见时间戳从它格式化）
  requestedMs: number;           // 规划时请求的时间点，用于判断被微调偏移了多少
  channel: "page-canvas" | "helper-ffmpeg" | "visible-tab";
  blobKey: string;               // idb-kv 键 va:frame:<identity>:<tMs>:<channel>
  thumbKey: string;
  width: number; height: number;
  bytes: number;
  quality: {                     // 可选，用于自动选图和解释
    luma?: number; sharpness?: number; diffFromPrev?: number;
    vlmScore?: number; vlmNote?: string;
  };
  caption?: string;
  status: "candidate" | "selected" | "deleted";
  origin: "plan" | "nudge" | "playhead" | "manual";  // 用于微调历史与统计
  supersedes?: string;           // 被本资产替换的旧 assetId，用于撤销
  createdAt: number;
}
```

契约说明：

- **主键与身份：** `source.identity` 才是缓存身份；`tabId` 只是本次运行时的页面句柄。
- **Markdown 内的图引用：** 固定 `va://frame/<assetId>`，由 `export` 层统一替换：复制到剪贴板与公众号用内嵌图或图床 URL，Obsidian 用相对路径附件，下载用 zip。具体导出由其他报告设计，这里只约定引用协议。
- **存储位置：**
  - 任务元数据：`idb-kv.js` 键 `va:job:<id>`，含 `sections` 与 `article`，不含二进制。
  - 帧二进制：`va:frame:*`，被多个任务共享（同一视频不同风格）。引用计数不需要，删除视频缓存时按前缀 `idbDeletePrefix` 一并清。
  - 会话消息：`{ role: "bot", kind: "video-article", jobId, text: article.summary }`，`text` 只放摘要，保证旧代码路径（复制、剪藏、Obsidian 导出）退化后仍有意义。
- **版本：** `schema: 1`，读取时按版本迁移，不兼容时降级为只读文本。
- **安全：** 不在任务、资产或日志中保存 Cookie、令牌或本机路径。调试日志（`lib/debug-log.js`）里只记录阶段、耗时和计数。

### 3.1 关键模块接口

```ts
// extension/lib/video-article/pipeline.js（纯函数 + 依赖注入，便于 Node 测试）
runVideoArticle(job, deps: {
  getTranscript, planSections, grabFrames, writeArticle, store, signal, onUpdate
}): Promise<VideoArticleJob>;

// 抽帧通道抽象，具体实现由「关键帧抽取」报告决定
interface FrameProvider {
  id: "page-canvas" | "helper-ffmpeg" | "visible-tab";
  available(ctx): Promise<{ ok: boolean; reason?: string }>;
  grab(ctx, tMs: number, opts: { maxEdge: number; quality: number; signal }): Promise<Blob>;
}
```

两条约束：

1. `grab` 必须是幂等且可取消的纯输入输出，微调与批量抽取共用同一函数。
2. `visible-tab`（`chrome.tabs.captureVisibleTab`，见 `lib/chrome.js` `captureTab`）要求目标标签在前台、可见，**不能满足切标签不中断**，仅作最后兜底，且必须明确提示用户会切换前台标签。

### 3.2 `DENSITY_PRESETS`（规划阶段用）

| density | 目标张数 | 最小间隔 | 每节上限 |
| --- | --- | --- | --- |
| `light` | 每 10 分钟 3 到 4 张，总数不超过 8 | 60 s | 1 |
| `medium` | 每 10 分钟 6 到 8 张，总数不超过 16 | 30 s | 2 |
| `rich` | 每 10 分钟 12 张上下，总数不超过 30 | 15 s | 3 |

这是初始建议值，上线前用实测样例调整。小红书风格自动取 `rich` 但每张配文更短。

## 4. 与现有代码的接入点

| 需求 | 接入位置 | 改动性质 |
| --- | --- | --- |
| 入口按钮、`▾` 弹层 | `extension/sidepanel/index.html`（`.media-video-actions` 一行）、`media-chrome.js` 的 `renderTranscribeAction()` | 新增元素与状态分支 |
| 点击处理与前置检查 | 新建 `extension/sidepanel/video-article.js`，在 `app.js` 的 `$("btn-summarize-video")?.addEventListener(...)` 旁绑定；模仿 `video-actions.js` 的 `startSummarizeVideo` | 新增模块，不改既有函数体 |
| 复用转写 | `video-actions.js` 的 `startTranscribe`、`applyCaptions`，以及 `lib/captions.js` 的 `usableTranscript` | 只调用，必要时导出 |
| 会话忙碌与取消 | `session-store.js`（`getActiveSession`、`isSessionActive`、`markSessionUnread`、`notifySessionStore`） | 只调用 |
| 图文卡渲染 | `messages.js` 的 `renderMessages()` 增加 `msg.kind === "video-article"` 分支；`createMessageFooter()` 的复制、剪藏、写入 Obsidian 按钮继续生效，其中复制与导出需要识别 `kind` 并展开成完整 Markdown | 新增分支 |
| 来源回跳与前台 | `media-chrome.js` 的 `activateMediaTab(tabId)`；`chrome.js` 的 `injectVideo(tabId, "seek" \| "state", …)` | 只调用，必要时导出 `activateMediaTab` |
| 抽帧通道 | `lib/chrome.js` `injectVideo`/`inject`（页面内）、`tools/media_helper.py` 本机助手（目前只下载音轨：`ffmpeg -vn`，`GET /jobs/<id>/audio/<n>`，没有视频或帧接口，需新增） | 新通道，MVP 先做页面内 |
| 存储与清理 | `lib/idb-kv.js`、`lib/storage-maintenance.js`、`sidepanel/storage-settings-ui.js` | 新增前缀与分类 |
| 导出 | `lib/library.js`（Obsidian 文稿库，`cuesToMarkdown` 同风格）、`lib/agent/companions.js`（公众号与 COSE 草稿，见 `docs/research/article-workflow/`） | V2，V3 对接 |
| 功能地图 | `docs/feature-map.md` 增加「视频 → 一键转图文」一行 | 与实现同一改动 |
| 测试 | `extension/tools/test_video_article_*.mjs`（纯函数与流水线），UI 部分追加到 `test_utility_dock.mjs` 一类的侧栏单测里 | 新增 |

保持现有契约不变：`extension/tools/test_voice_contract.mjs` 约束的同传音色行为一概不碰；图文与同传仅在播放器占用上互斥。

## 5. 分期落地路线图

### 5.1 MVP（第 1 期）：一键出一篇带图的稿，能微调

**目标：** 对「有字幕或已配置 ASR」的 YouTube、B 站普通视频，一键得到带 6 到 16 张关键帧的 Markdown 图文，复制可用，图能微调。

范围：

- 入口 A、B（分裂按钮 + 紧凑条），风格 4 种、密度 3 档。
- 四阶段流水线，侧栏内执行，每阶段检查点落盘，切标签与切会话不中断，可取消。
- 抽帧只做**页面内通道**（`injectVideo` 在 `<video>` 上 seek 并 `drawImage`，具体可行性与回退由抽帧报告确认），无 VLM 时用规则过滤，有视觉模型则让它从候选里选图。
- 图文卡：流式预览、四阶段进度、关键帧四个微调动作、换风格重写、复制 Markdown（图转为内嵌 data URL 或下载 zip）。
- 缓存：L1、L2、L3，二次改稿零重抓。

最小文件改动：

| 类型 | 文件 |
| --- | --- |
| 新增 | `extension/lib/video-article/{schema,pipeline,plan,write,frames-page,cache}.js`、`extension/sidepanel/video-article.js`、`extension/sidepanel/video-article.css`、`extension/tools/test_video_article_{schema,pipeline,cache}.mjs` |
| 小改 | `extension/sidepanel/index.html`、`media-chrome.js`（`renderTranscribeAction` 一处）、`app.js`（绑定）、`messages.js`（`renderMessages` 分支）、`lib/storage.js`（`videoArticle` 偏好）、`lib/storage-maintenance.js`（新分类）、`docs/feature-map.md` |
| 不动 | `native/`、`tools/media_helper.py`、`lib/interpret-*`、`lib/agent/*` |

依赖前提：

- 现有文稿获取可用（`transcribeTab` 与字幕）。
- 文本模型可用；视觉模型不是必须。
- 目标页的 `<video>` 可被 `drawImage` 读取（非 DRM、非跨域污染）。这是 MVP 最大的外部假设，开工第一天先在 YouTube 与 B 站各 3 个样本上做可行性验证。

验收标准：

1. 样本集 10 个视频（5 YouTube、5 B 站，时长 5 到 30 分钟）中，至少 8 个一键出稿成功，且每篇至少 80% 的计划图位有有效图。
2. 一次点击到首个阶段可见产出 ≤ 2 s（命中文稿缓存时）；到第一张缩略图出现 ≤ 30 s。
3. 同一视频第二次换风格：零下载、零转写、零抽帧（日志可验证）。
4. 生成中切到其他标签、切到其他会话：任务继续，完成后未读标记正确。
5. 取消后重新进入：已完成阶段保留，继续时不重复。
6. 单张微调（`±1s`）从点击到出图 ≤ 2 s（命中候选缓存时 < 300 ms）。
7. 来源标签关闭或导航后，页面内动作被禁用并给出原因，不会操作新页面。
8. 现有「一键总结视频」「同声传译」回归测试全部通过。

最大工程风险：

| 风险 | 影响 | 缓解 |
| --- | --- | --- |
| 页面内抓帧在 MSE、跨域、DRM 或后台标签上黑屏或被节流 | 核心能力不可用 | 抽取通道抽象 + 先做样本可行性；不可用时降级为 `visible-tab`（明确提示）或进入 V2 的本机 ffmpeg |
| seek 后帧未解码就截图，拿到上一帧 | 图不对 | 用 `seeked` 加 `requestVideoFrameCallback` 确认；失败则重试一次 |
| 会话体积膨胀 | 启动变慢，触发存储迁移 | 只存 `jobId`，帧进 IndexedDB |
| 侧栏关闭即暂停 | 长视频体验差 | MVP 明示「关闭侧栏会暂停」；V2 宿主化 |
| 模型输出不遵循图片引用协议 | 图丢失或错位 | 落盘前校验并自动补图 |

### 5.2 V2：增强

**目标：** 更稳的抽帧、更好的选图、可后台运行、可导出。

- 本机 ffmpeg 通道：`tools/media_helper.py` 增加仅取视频流关键片段的接口（复用已有 `yt-dlp` 下载与 `/jobs` 轮询，新增按时间点抽帧的端点与 `ffprobe` 场景检测）。不依赖标签页，可真正后台与批量；同传占用播放器时也能出图。
- VLM 融合：对候选帧做相关性与可读性打分，章节写作时把入选图送入模型；失败降级回规则过滤。
- 后台宿主：把编排迁到 SW 或 offscreen（参考 `interpret-host-sw.js`、`interpret-controller.js` 的任务模型），侧栏只订阅事件，关闭侧栏不中断。
- 入口 C、D：`workflow-shortcuts` 的视频站芯片；内置 Skill 与 `start_video_article` 工具。
- 导出：写入 Obsidian（经 `lib/library.js`，图作为附件目录）、下载 zip（Markdown + `images/`）、复制为富文本（`writeClipboardRich`，消息区已有）。
- 候选条与「重写说明」「重新规划此节」。
- 加入同传预处理队列的并列项：把「转图文」作为 `dub-queue` 的另一种任务类型（谨慎，需避免两个队列各自限流）。

最小文件改动：`tools/media_helper.py` 与 `native/` 不动协议的新增端点、`extension/lib/video-article/{frames-helper,vision,export-*}.js`、`lib/agent/tools.js` 与 `extension/skills/index.json` 各加一项、`flows/workflow-context.js`、对应测试。

依赖前提：MVP 的数据契约稳定；本机助手已是用户可选组件（`probeMediaHelper` / `ensureMediaHelper` 已有）。

验收标准：关闭侧栏 10 分钟后重开，任务已完成或在继续；同传运行时可正常出图；有视觉模型时选图人工满意率较纯规则提升（以样本集盲评为准，目标 +15 个百分点）；Obsidian 导出的 Markdown 图片链接全部可打开；本机助手不可用时自动回落页面内通道。

最大工程风险：

| 风险 | 缓解 |
| --- | --- |
| 本机助手分发与 ffmpeg 版本差异 | 维持可选；`health_payload` 已探测 ffmpeg、ffprobe，缺失时给出安装指引 |
| 下载整段视频的流量、磁盘与站点限流 | 仅下载需要的片段或低码率流；复用 `clean_cache` 与 TTL；遵守站点限速 |
| 视觉模型成本与延迟 | 先用规则预选，每篇限制送图张数，且可关闭 |
| 宿主迁移引入状态竞态 | 事件带 `jobId + runId`（沿用 `docs/sidepanel-redesign-development.md` §5.3 的运行代次） |

### 5.3 V3：分发闭环

**目标：** 从视频到发布草稿的完整闭环，用户确认后一键进入各平台草稿，不自动发布。

- 平台变体：同一份 `VideoArticleJob` 派生公众号、小红书、知乎等变体（标题长度、摘要长度、图片数、版式规则按平台配置）。
- 公众号草稿：接入 `docs/research/article-workflow/` 设计的 `Article Bundle`，把 `va://frame/` 图转存为平台可识别的图并写入草稿，**回读校验封面与正文图**，默认只到草稿，不自动发布（与 `AGENTS.md` 与文章工作流报告中的不可逆动作规则一致）。
- 图床与资产一致性：导出前统一上传或转存，核对摘要与响应类型。
- 迭代：发布后的回读结果回写到任务（草稿 ID、状态），支持「基于已发布版本继续改」。
- 评价与学习：保存用户对风格、密度的修改偏好，作为下次默认预设。

最小文件改动：`extension/lib/video-article/bundle.js`（生成 `Article Bundle`）、`lib/agent/companions.js` 对接点、`extension/flows/` 下新增 `article-publish` Flow（以文章工作流报告的最终设计为准）、侧栏「发布」入口与回执视图、测试。

依赖前提：文章发布工作流（`docs/research/article-workflow/05-synthesis-and-roadmap.md` 判决的 `article-publish` Flow）已落地；平台写入适配器与回读校验可用。

验收标准：同一任务能生成至少两个平台变体；公众号草稿回读正文与图片数量一致、封面已设置；重复点击不重复建稿；出现验证码、登录失效时停机，不盲目重试。

最大工程风险：平台编辑器的 DOM 变化与图片转存失败；账号错配导致误写；草稿与成稿一致性难以自动判定。这些风险与文章工作流报告一致，采取同样的缓解：写前核对账号、按动作授权、回读校验、未知状态标记为 `needs_review`。

## 6. 待决事项（需要用户或其他报告回答）

| # | 问题 | 倾向 | 阻塞 |
| --- | --- | --- | --- |
| 1 | MVP 页面内抓帧在目标站点的可行性 | 先做样本验证再定通道，见 §5.1 | 抽帧报告 |
| 2 | 默认风格与密度是否合适 | 要点笔记 + 适中，上线后按使用数据调整 | 无 |
| 3 | 图文卡放消息流还是独立结果区 | 消息流（可持久、可导出、可回看），独立结果区只放摘要 | 无 |
| 4 | 帧缓存默认容量与保留期 | 200 MB、14 天，可在存储设置里改 | 无 |
| 5 | 是否把图文任务并入同传预处理队列 | V2 再评估 | 无 |
| 6 | 无视觉模型时是否仍出稿 | 出稿，按均匀取点，并明示 | 无 |

## 7. 一页总览

```mermaid
flowchart LR
  Btn["一键转图文 ▾<br/>风格 · 密度"] --> Job[VideoArticleJob]
  Job --> S1[1 获取字幕/转写]
  S1 --> S2[2 规划章节与截图点]
  S2 --> S3[3 抽取关键帧]
  S3 --> S4[4 图文生成]
  Cache1[(L1 文稿缓存)] -.复用.-> S1
  Cache2[(L2 候选帧 va:frame)] -.复用.-> S3
  S4 --> Card[图文卡 · 消息流]
  Card --> Edit["微调：±1s · 当前画面 · 删除 · 回跳"]
  Edit --> Cache2
  Card --> Rewrite[换风格重写]
  Rewrite --> S2
  Card --> Export["导出：复制 · zip · Obsidian（V2）<br/>公众号草稿（V3）"]
```
