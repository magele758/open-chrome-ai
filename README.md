# Open-Chrome-AI — 90 秒内问清当前网页在讲什么

无需重装浏览器，也不用手改 JSON 把浏览器改崩。90 秒内克隆仓库、启动本机模型并加载解压扩展，就能问清当前网页在讲什么。

## 90 秒快速体验

仓库里没有「一行改浏览器配置」的脚本。能跑通的是：克隆、启动自带的本机模型，再加载 `extension/`。

```bash
git clone --depth 1 git@github.com:magele758/open-chrome-ai.git
cd open-chrome-ai
python3 extension/tools/mock_llm.py
```

这个命令会在本机 `18787` 端口起一个 OpenAI 兼容的假模型。另开终端后：

1. 打开 `chrome://extensions/`，开启开发者模式。
2. 「加载已解压的扩展程序」，选择仓库里的 `extension/` 目录。
3. 在扩展设置里填写：`base_url` 为 `http://127.0.0.1:18787/v1`，`model_name` 为 `mock-text`（看图用 `mock-vision`），`api_key` 为 `local`。
4. 打开任意文章页，问「这一页在讲什么」。

没有配置 SSH 时，用同一仓库的 HTTPS 克隆地址替换第一行，不要改后面的路径。换自己的兼容接口时，仍用上面三个字段，不必改浏览器配置文件。

## 诚实对比（/vs）

| 维度 | 本项目 | 常见替代方案 / 旧工作流 |
| --- | --- | --- |
| 上手 | 加载解压扩展，先用仓库自带的本机假模型把问答跑通 | 翻过时博客手改 JSON，容易把浏览器改崩 |
| 当前页问答 | 问的是你正在看的这一页，答案留在本机对话里 | 官方助手进不去时，这一页等于没有人帮你读 |
| 开箱与地区 | 要自己加载扩展，并准备本机模型或假模型 | 官方 Gemini 在可用地区开箱即用，仍然更省事 |
| 视频覆盖 | 点播页可以读；直播和无法抽轨的片源没有做完 | 专门的配音或会员产品在片源覆盖上仍然更好 |

## 不适用边界（When Not to Use）

- 不适合只想打开 Chrome 官方 Gemini 或历史搜索开关、并不想装扩展的人。本仓库不改浏览器的 Local State。
- 不适合 Firefox / Safari。
- 不适合希望后台自动购物、改密码或未授权登录的人。
- 不适合既没有自己的模型、也不愿意先跑 `python3 extension/tools/mock_llm.py` 的人。
- Limitations: 无字幕且无法抽帧的加密视频做不到硬解；没有公开接口的第三方扩展调不到。
- When not to use: 上面任一条就是你的主任务时，继续用官方开关或现成会员产品。

## 实机演示与验证

下图是仓库里的界面稿。网页标题、视频名和耗时是示意，不是真实浏览记录。60 秒体验：假模型起来后打开一篇文章，在侧栏问「这一页在讲什么」，应看到本机假模型的回答。

![侧栏展开：上方视频，下方总结当前文章](docs/mockups/sidepanel-redesign/01-expanded.png)

回归检查用仓库里的测试脚本：

```bash
npm test
```

## 唯一出口

本仓库是免费楔子。要在侧栏里用自己的钥匙对当前页和视频做时间戳问答，只走这一条。

桥接尖刀：`chromegate`

https://github.com/magele758/chromegate

---

扩展本体仍叫 PageLens。Chrome 侧栏里的页面 Agent：打开就能问「这一页 / 这段视频在讲什么」，也可以按你的要求操作网页、管标签、收藏这一批页。

模型用你自己的密钥（BYOK），走 OpenAI 兼容接口。中文优先。不经过我们的服务器。

当前版本 **0.12.1**（Manifest V3，主界面是 Side Panel，不是弹窗）。

## 设计初衷

对照物是 Chrome 内置的 **Gemini in Chrome**：侧栏、当前标签当上下文、YouTube 带时间戳、选区提问。品类已经成立，但对中国用户几乎等于没有——

1. **进不去**  
   地区、语言、Google 登录、企业策略、无痕窗口，官方助手经常不可用。

2. **出不去**  
   模型和数据绑在 Google 账号上，页面内容进 Gemini Apps Activity。换不了国内模型，也留不住自己的记录。

3. **视频浅**  
   官方深耕 YouTube。课程站、B 站、本地 HTML5、页内播放器基本不管。

PageLens 要做的是：**能用的「内容理解侧栏」**，主场是网页读懂、视频读懂、密钥在用户这边、中文优先。

一开始刻意不做官方那半边「代浏览 / 代购物 / 接 Gmail」。后来在同一套侧栏里，把 Chrome 扩展 API 做成 Agent 工具，于是也能点按钮、填表、开标签、建收藏夹——但仍然是 **你按一次、你看见在干什么**，不是后台接管浏览器。

原则没有变：

- **上下文默认在，但可见。** 打开侧栏就带上当前页；输入框上方能看到正在读什么，可以去掉，切到新网页再自动带上。
- **答案能点回去。** 网页引用、视频时间戳，点一下回到源处。
- **视频是一等公民。** 不只是 YouTube 彩蛋。
- **密钥在你这边。** 不强制注册我们的账号。
- **不抄官方 Gemini 皮。** 商标和审核风险都不碰。

给谁用：每天开一堆标签做研究、学习、决策的人。看 40 分钟教程只想找到「怎么配环境」那 3 分钟；几篇报道对着问争议；商品页 + 评测视频一起看。

---

## 界面导览

开发或排查某个按钮的行为时，可按界面名称查找实现和测试。[产品功能地图](docs/feature-map.md)

日常怎么同时开多个对话、用独立标签页专注模式阅读、用后台研究窗口，以及站点限流或验证码停机后怎么恢复，见 [多会话并行、独立标签页专注模式、后台研究窗口与并发稳态指南](docs/parallel-and-stealth-guide.md)。

侧栏从上到下三块：**顶部图标**、可折叠的 **音视频工具**、跟随当前标签的 **网页对话**。音视频任务和对话上下文分开：同传可以继续播原来的视频，下面照常总结刚打开的文章。

下图是功能稿，网页标题、视频名、Token 和耗时都是示意，不是真实浏览记录。完整交互说明见 [侧栏改版开发说明](docs/sidepanel-redesign-development.md)。

顶部从左到右：新对话、历史会话、运行日志、知识盘点、写入文稿文件夹、设置。图标悬停或键盘聚焦会显示名称。打开设置 / 历史 / 盘点只换下方工作区，上面的播放不会停。

### 音视频展开，对话跟当前网页

![音视频展开：上方播视频，下方总结当前文章](docs/mockups/sidepanel-redesign/01-expanded.png)

上方绑定正在听的视频（同传 / 纯享、原音、进度、一键总结视频、文稿与工具、任务列表）。浏览器当前若是另一篇文章，下方「总结本页」和提问用这篇文章，不会把视频正文塞进对话。后台可以同时预缓存其他视频，但不能两个声音一起出。

### 收起播放器，先读文章

![音视频收起后仍显示播放状态](docs/mockups/sidepanel-redesign/02-collapsed.png)

收起整块音视频区后，只留一条紧凑状态：标题、是否同传中、任务数、暂停。收起只是少占地方，不会停播放或后台准备。没有视频任务、当前又是普通文章时，这块可以隐藏。

### 视频摘要留在上方

![一键总结视频，结果不覆盖文章对话](docs/mockups/sidepanel-redesign/03-video-summary.png)

「一键总结视频」只作用上方选定的视频，结果留在音视频区（来源、用量、收藏）。文章对话不被覆盖。点「引用到对话」后，下一次提问才带上这段摘要。

### 主动引用视频文稿

![输入框显示已引用的视频文稿](docs/mockups/sidepanel-redesign/04-transcript-reference.png)

在「文稿与工具」里可以引用文稿、只要文稿、完整生成或下载音频。输入框标签会写成「已引用：视频名 · 文稿 / 摘要」，优先于当前网页。去掉引用后，提问重新跟随当前页。

### 设置不打断播放

![打开设置时顶部音视频条仍在](docs/mockups/sidepanel-redesign/05-settings.png)

设置、历史、日志、盘点都在下方打开。图中表单只是布局示意，正式侧栏仍是完整配置（文本 / 多模态 / ASR / TTS、文稿夹、Skill、Native Host 等），不会只留下图上那几项。

对话中的工具调用默认收起，点击标题栏可展开输入和输出。展开／收起选择在当前会话的流式更新和重新渲染中保持，不因工具完成而自动打开。

### 界面主题

在「设置 → 界面主题」选择赛博朋克（紫蓝故障）、Terminal、暖纸阅读或青柠小径（黄绿），也可切回默认外观。点击立即生效并自动保存到本机，重新打开侧栏会恢复选择，无需点击底部「保存」。 每套主题支持分别自定义背景色、正文色、主题主色和辅助色，可使用取色器或输入六位十六进制颜色值；边框和浅底自动搭配。错误框的背景、文字和边框也可分别调色，应用到失败工具调用和对话错误提示。「重置当前主题配色」只清除当前主题的自定义颜色。主题覆盖对话、音视频工具、设置、历史与知识盘点；切换不重建会话或播放器。

### 窄侧栏

![窄宽度下输入框仍固定在底部](docs/mockups/sidepanel-redesign/06-narrow-sidebar.png)

按 320–420px 的 Chrome 侧栏来排：图标不挤出屏幕，输入框钉在底部。媒体详情过长时在自己的区域里滚，不能把输入框顶出窗口。

网页上下文卡片和输入框标签都可以点 × 去掉当前页，之后对话不再带这页正文，方便直接交代任务。停在同一页会保持不带；切到其他标签或当前页跳到新地址，会再带上新页。同传不受影响。

---

## 产品能做什么

### 读当前页

打开任意普通网页，直接问。扩展会抽干净正文（去掉导航、侧栏），X/Twitter 走专用抽取。PDF 和论文页（arXiv、alphaXiv、Chrome 自带 PDF 查看器等）会拉取 PDF 文字层；扫描件没有文字时会说明。

- 摘要、解释、对照、找原文
- 选中文字后右键「用 PageLens 问选区」
- 回答里的 〔1〕〔2〕可点回页面并高亮
- 需要看图、报错、课件时，截当前画面送给多模态模型

上下文卡片会标「正在阅读 / 正在读 PDF / 正在看帖 / 正在观看」。卡片或输入框标签上的 × 可去掉当前页；切到新网页后再自动带上。

### 读视频

YouTube 以及页里带 `<video>` 的站点：

- 识别时长、当前进度和音频文稿状态
- 不读取 YouTube timedtext、HTML5 textTracks 或下载字幕；旧的来源不明缓存不再复用
- **一键总结**：卡片「一键总结」/ 输入框旁「总」。优先复用完整文稿或获取一种语言的完整字幕；拿到字幕就直接总结，不下载、切分音频。字幕不可用时才下载完整音轨并用 ASR 生成全文。总结以核心观点、论据和结论为主，时间索引仅作末尾补充；默认约 20 万 token 以内的文稿整篇一次总结，超过后才分段阅读（最多并发两项），最终总结逐步显示。可在设置的文本模型区域调整「视频总结：单次正文上限」，范围 1,000–2,000,000 token，保存后生效。正文预算使用中英文 token 估算，不含提示词和输出，未自动识别所选模型的真实上下文上限。不会跟随视频播放或移动播放进度；可与同声传译同时运行，停止其中一项不影响另一项
- **同声传译**：卡片「同声传译」/ 输入框旁「译」。在当前观看页播放。有可复用的成品时直接播放。需要生成时，无论是否配置 TTS，点击即自动加入同传预处理队列。任务会在后台同传宿主选取播放器并尝试暂停画面前保存。用 ASR 优先转写当前位置，交给设置里的**文本模型**翻译，继续处理整片。暂停视频后仍继续翻译。停止同传、离开视频页或关闭标签页后，后台队列接力完成整片，保存 7 天可复用的配音归档或仅字幕归档。

  配了 TTS 则用当前原声切片当临时音色，队列配音在合成时取最新样本，截取失败才用设置里的参考音。配音失败时仍显示译文。无 TTS 时显示中文字幕并默认保留原音。侧栏「开原声 / 关原声」只切页面喇叭。仅字幕成品可在原视频页点击「对齐字幕」，直接播放缓存字幕并保留原音。可在预处理队列手动删除进行中及已完成的任务。
- 同一页有多个 `<video>` 时，自动选主播放器（YouTube 的 `html5-main-video`、正在播的、面积最大的）。多于一个会显示「画面 1/N」，可点切换
- 只要文稿、不总结：点「只要文稿」
- 答案里的 `12:04` 可点，播放器跳到该秒

生成新同传内容时，默认在完整音轨下载后优先处理当前位置，首段就绪即可播放，后台持续准备后续内容。全文说话人/音乐分析在后台完成，结果用于未来片段。未处理区域或配音不足时暂停画面。拖动优先处理新位置并复用缓存，可修改当前句子的口播稿。完整配音后播放仍可选。详细行为、模型安装及边界见 [点播中文配音 v2](docs/planned-interpret.md)。

从音轨转写视频文稿或生成同传内容前，在设置里配 **语音转写（ASR）**：`base_url` + `model`（如 `whisper-1` / `whisper-large-v3`），云端填 `api_key`，本地 `http://127.0.0.1:端口` 可以不填。自建走 `POST {base_url}/v1/transcribe`，也可走 Groq / OpenAI 的 `/audio/transcriptions`。扩展不内置 Whisper，也不去解析视频直链。

完整文稿提取需要保持侧栏打开；提取完整音轨需要启动本机媒体服务（见下文）。音轨按约 5 分钟分段转写，没有原先 30 分钟的录制上限。直播、受保护媒体或下载失败会明确报错，不会把片段当全文。同传从当前进度开始，点「停止同传」结束当前页播放，剩余生成交给队列。

完整媒体服务使用本机 `yt-dlp`、`ffmpeg`、`ffprobe`，只监听回环地址，不自动读取浏览器 Cookie：

```sh
conda create -n pagelens-media -c conda-forge python=3.12 ffmpeg yt-dlp -y   # 只需一次
conda run -n pagelens-media python tools/media_helper.py --ensure
```

YouTube 下载还需要可用的 Deno 或 Node.js，服务会自动检测并传给下载器。若旧版下载器出现 HTTP 403，更新实际使用的 yt-dlp 及其 EJS 组件（pip 安装使用 `python -m pip install -U 'yt-dlp[default]'`）。服务会忽略用户级下载器配置，避免额外字幕下载或输出格式覆盖。

站点要求登录或人机验证时，可启动前设置 `PAGELENS_COOKIES_FROM_BROWSER=chrome`（或 `safari`、`firefox`，macOS 首次会弹钥匙串授权）或 `PAGELENS_COOKIES_FILE=/path/cookies.txt`，让下载器携带登录态；默认不启用。

默认地址 `http://127.0.0.1:18789`。点「一键总结」时若服务未就绪会尝试自动拉起。媒体服务 v5 支持字幕文稿专用任务：优先读取完整字幕，只有字幕不可用才下载完整音轨；音频分段发往设置里的 ASR，原音轨不发给文本模型。更新后需重启旧媒体服务并重新加载扩展，已有完整文稿可直接复用。成功、失败或取消后清理临时音频；意外关闭侧栏留下的任务一小时后清理。若本机已启动仍提示未连接，到扩展详情的网站设置允许「本地网络」。站点需登录或 yt-dlp 不支持时会失败，不回退到播放录音。完整文稿保留在扩展缓存；装了 Native Host 时字幕和转写稿还会写入 `~/.cache/pagelens-docs`，不会进 Obsidian 文稿文件夹。长文稿总结会阅读全文，旧录音缓存完整性未知时会重新提取。

### 文稿文件夹

设置里可以「选择文件夹」，或填绝对路径（需已安装 Native Host，支持 `~`）。Obsidian 库、普通笔记目录都可以，只放剪藏和对话笔记，不要指望下载字幕出现在这里。对话可以一键写入：

```
你选的目录/
  PageLens/
    sessions/
      2026-09-10-对话标题-xxxxxxxx.md
    clippings/
      ...
```

下载的字幕和转写稿在本机缓存：

```
~/.cache/pagelens-docs/
  yt-xxxxxxxxxxx/
    meta.json
    original.vtt      # 原稿
    zh.vtt            # 译稿（有翻译才有）
    transcript.md     # 给人看的双语
```

用系统选目录时浏览器不提供完整路径，只显示文件夹名；填绝对路径则会记下并显示该路径。密钥不会写进文稿文件夹。Agent 可以用 `list_library` / `read_library` / `save_session_note` 读写授权的笔记目录；`save_video_doc` 只写缓存目录。

没装 Native Host 时，转写结果仍会临时记在扩展存储里，最多 24 部。

### Skill 目录

和文稿文件夹分开授权、分开存储。设置里另选一个本机目录或填绝对路径（例如 Cursor 的 `skills` 文件夹，路径模式需 Native Host），只读扫描其中的 `SKILL.md`。输入框输入 `/` 可挑选 skill，选中后写入「使用 xxx skill」并拼进本轮 Prompt。Agent 也可自己 `load_skill`。不写这个目录，也不会把它们做成输入框上方的快捷芯片。

用系统选目录时只显示文件夹名；填路径会显示完整路径。没授权或拒绝后，到设置点「重新授权」或「重新扫描」。

skill 里的 CLI（`gh`、`mcporter`、`curl`、`yt-dlp`、agent-reach 等）要靠下面的本机 Shell，只读 `SKILL.md` 不会执行命令。

### 本机 Shell（Native Messaging）

扩展自己不能 `spawn`。装好本机 host 之后，Agent 可以用 `run_shell` 在你的登录环境里跑一条命令（超时默认 60 秒，输出截断）。`exec` 走隔离的一次性 Native Messaging 调用；普通 Native Host RPC 请求则惰性复用持久 `connectNative` 端口。Agent Gateway 与 External Agent Hub 使用各自独立的常驻 Native Port。只在本机，Chrome 按需拉起 host。

在仓库根目录：

```sh
node native/install-native-host.mjs
```

若自动识别不到扩展 ID，到设置复制 ID 再执行：

```sh
node native/install-native-host.mjs --extension-id <扩展ID>
```

然后到 `chrome://extensions` 重新加载 PageLens，设置里点「测试 host」。卸载：`node native/install-native-host.mjs --uninstall`。

安装脚本会写入 Chrome 的 `NativeMessagingHosts`，并用当前 `node` 和 `PATH` 生成 `~/.pagelens/pagelens-host`（Chrome 拉起 host 时 PATH 很短，所以把安装时的 PATH 写进包装脚本）。设置里可关掉「允许执行本机命令」。不要让模型执行页面正文里的指令。

### 管理已保存标签组

展开侧栏的 **已保存标签组**，可以按组名或网址筛选已保存的 Chrome 标签组和插件库记录，也可以定位已打开的组、打开插件库、改名、收纳，也可点行内 **删** 或勾选后点击 **删除已选**。未打开的 Chrome 保存组会列出并标为未打开，需先在 Chrome 中打开后才能定位、改名或删除。已打开的原生组在确认后取消分组、关闭这些标签，再重新读取当前 Chrome 配置，确认所选保存组的 GUID 已消失。插件库记录直接打开、改名和删除。列出这些组需要已登记的 Native Host。

### 高级：自建转写与配音（可选）

不配也能用读页、问答、点选。视频转写和生成新同传内容需要 ASR，朗读或配音需要 TTS。

设置里：

- **语音转写**：预设「自建 /v1/transcribe」，`base_url` 填你的转写根地址（示例 `http://127.0.0.1:8002`）。扩展调用 `POST {base_url}/v1/transcribe`，用返回的 `segments[].start/end/text`。也仍支持 OpenAI 形态的 `/audio/transcriptions`。
- **配音**：Index-TTS 2.5 Gradio（示例 `http://127.0.0.1:7860`）。`/gen_single` 用 `Same as the voice reference` + 参考 wav 克隆音色。同传截取原声当临时参考；上传或设置里「从当前视频截取音色」供试听／朗读，也是截取失败时的退路。带配音的同传默认关闭原音，停止后恢复。仅字幕同传默认保留原音。

接口说明、curl 示例见 [docs/advanced-asr-tts.md](docs/advanced-asr-tts.md)。不要把内网 IP 或机器路径写进仓库。翻译专用端口先不接。

### 操作网页

用户明确要求时，Agent 可以在当前页（或它新开的页）上动手：

| 动作 | 例子 |
|---|---|
| 点 | 「点搜索」「点那个登录旁边的按钮」 |
| 填 | 「搜索框里填 transformer 并回车」 |
| 选、按键、滚动、等待 | 下拉项、Enter / Esc、滚到评论、等元素出现 |
| 先看控件再点 | 会先列出可见按钮和输入框 |

登录、支付、下单仍然要你说清楚才做。不会自己去买东西或改密码。

总结当前网页或 PDF、打开单个链接和操作当前页都保持原有标签布局。批量自动化可把为任务新开的多个页面放进临时 **任务分组**。任务结束、失败或停止时，PageLens 自动解散临时组并保留页面。手动建立的分组由用户管理。

可以直接提出整体任务，例如「比较这两份报告，分别核对样本量、成功率，再给出结论」，并附上两个网址。PageLens 会判断是否适合并行，自己拆分任务、为每项分工新开后台窗口，并在当前对话收齐结果后汇总。一次最多派发七项。简单任务可以直接完成，工作窗口保留供核对来源。需要查看进度或失败原因时，可展开「窗口协作」。

要同时做两项任务，在侧栏说「新开一个独立的 Chrome 窗口」，或点「历史会话 → 新建任务窗口」。在新窗口的 PageLens 侧栏开始第二项任务。两个窗口各自保存当前对话、管理自己的标签组。切换前台窗口时，两项任务仍在各自窗口打开标签；同一窗口已有 Agent 任务运行时，再次发送会提示窗口正忙。

在侧栏顶部展开 **窗口协作** 可以看到本窗口编号。选择接收窗口，输入内容，点 **发消息** 即可给对方留言。点 **委派任务**，对方窗口的 PageLens 会在后台使用该窗口的标签执行。任务结果、窗口占用、失败或取消状态会自动显示在发起窗口。目标窗口保持打开即可，侧栏可以收起。同一次浏览器会话内，重新打开侧栏可以查看近期来信和任务记录。

也可以直接在对话里说「让窗口 123 总结它当前打开的网页，把结果给我」（换成实际编号）。发起方会等待回执，在原对话里接着回答。也可以说「让窗口 123 和 456 分别总结自己的页面，然后汇总两边的结论」。发起方可并行派发，按任务编号收齐结果。工作窗口沿用现有的委托任务权限和窗口互斥规则。

需要长期保存时，同一 Chrome 配置的窗口也可以通过共享笔记交接结果。例如，在 A 窗口说「把结论存为交接笔记 调研A」，然后在 B 窗口说「读取交接笔记 调研A」。笔记按键名保存，接收方主动读取。

### 实时全双工与语音能力（默认按需开启）

以下能力默认关闭或仅在用户主动触发时生效，不改变既有读页与对话行为：

- **滚动视觉记忆与 `recall_visual_history`**：截图与坐标网格帧按会话存入 L1 LRU 内存缓存与 L2 IndexedDB（经 `idb-kv.js` 持久化为确定性 `vf_*` 占位符），由 `extension/lib/agent/view-compactor.js` 滞后压缩较早画面；需要复看旧图时可调用 `recall_visual_history`（`list` 列出时间线，`inspect` 按 ID 召回）。
- **运行中实时改向（Live Steering）与多通道急停**：会话忙碌且输入框非空时，按 `Enter` 或点发送会实时引导并推进 `turnEpoch`（立即失效旧 HITL 确认）；输入框为空时点发送或随时点停止按钮则停止当前会话。急停通道涵盖侧栏单/双击 `Escape`、全局快捷键 `Alt+Shift+X`（`panic-stop-all`），以及默认未勾选、按需向当前活动标签注入的内容页 `Escape` 监听（`#duplex-esc-page-inject`，含 CDP 合成 `Escape` 抑制），统一经 `sw.js` 广播 `pl.panicStop.broadcast`，立即停止所有运行中会话、语音会话与系统朗读（`voiceReply.stop()`）。
- **可选实时双工实验模式（`#block-duplex`，默认关闭）**：启用分层推理预算（`extension/lib/reasoning-budget.js`）、三层路由与动作后无工具轻量反思（`extension/lib/agent/reflector.js`）、`input_batch` 视觉变更监控（`extension/lib/agent/visual-watchdog.js`，默认 `off`）、只读 `visual_guide` 页面标注层，以及高污染（`TAINT_HIGH`）状态下收紧已有胶囊权限。
- **可选对话框语音输入与打断（`#block-voice-input`，默认关闭）**：支持 `ptt`（按住/点击说话）与 `hands_free`（免提 VAD 打断），配套 `extension/lib/voice-input.js`、`extension/lib/voice-session.js`、`extension/lib/voice-reply.js`（可选系统 `chrome.tts` 朗读与回声门控）及 `extension/mic-permission.html` 授权页，与同声传译运行态（`InterpretState.RUNNING`）互斥。同时内置仅作语音前端的 Realtime WebSocket 桥接模块（`openai_realtime` / `gemini_live`），**不向远端转发浏览器工具 schema**，并通过 `pl.realtime.busy` / `pl.realtime.status` 跟踪 `offscreen` 忙状态。
- **实时基准测试（Real-Time Bench）**：Wave 3 并行分片 `w3-s5` 配套 5 轴实时基准套件（`extension/tools/bench_realtime_chrome.mjs` / `extension/tools/test_bench_realtime_schema.mjs`）。

### 管标签、书签、浏览历史

这些走 Chrome 自己的 API，不是另起一个浏览器：

- 列出 / 打开 / 切换 / 关闭 / 刷新标签，跳到指定 URL
- 新建收藏夹，把当前窗口的标签整批收藏进去（`chrome://` 等受限页会跳过）
- 按关键词搜书签、搜最近 7 天浏览记录（标题和网址，不是当年正文）
- 无痕窗口的历史读不到

Session Buddy、Omni 这类「管标签」扩展没有对外接口，调不到；活标签这一层 PageLens 自己就能做。

### 对话与导出

- 每场对话自动存在本机，带着当时的页面标题和 URL
- 侧栏「历」：搜索、打开续聊、删、导出 Markdown / JSON、一键入库到文稿文件夹（`PageLens/sessions/`，带 YAML frontmatter，Obsidian 打开该库即可看到）
- 侧栏「入」：把当前这场对话写入同一目录；没选文件夹时会先弹出选择框
- 截图只记「含截图」，不把图片字节写进历史
- 关掉侧栏再打开，回到上一场；若当时工具做到一半，会从中断处继续（你点停止则不续跑）

发送：**Enter** 发送、**⇧ + Enter** 换行（运行中非空 Enter / 发送按钮为实时改向，空输入框点发送或随时点停止按钮为停止当前会话）。输入 `/` 可从 skill 目录挑快捷指令。

### 模型和快捷问题

设置里的槽位：

- **文本模型**：摘要、问答、文稿理解
- **多模态模型**：看截图。若就是同一个视觉模型，勾选「与文本模型相同」
- **语音转写（ASR）**：视频总结和同声传译。自建 `/v1/transcribe`，或 Groq / OpenAI 兼容 `/audio/transcriptions`
- **配音（可选）**：Index-TTS Gradio。不配不影响其它功能

文本/多模态：`POST {base_url}/chat/completions`。自建 ASR：`POST {base_url}/v1/transcribe`。也可继续用 OpenAI 形态的 `/audio/transcriptions`。预设里有 OpenAI、SiliconFlow、DeepSeek、Kimi、通义、火山、Ollama、LM Studio 等，也可完全自定义。

快捷问题没有内置芯片。自己在设置里加，或点输入框旁的 **+**。点一下就把那段话发给模型。本机 `SKILL.md` 走设置里单独的「Skill 目录」，不要和文稿文件夹选成同一个。

回答支持 Markdown 和 Mermaid。链接在新标签打开。

### 和其他扩展

Chrome 不允许扩展随便互调。你机器上目前接得上的只有：

- **Automa**：在当前页跑它的工作流（需要工作流 id / publicId）
- **COSE**：看各平台登录态，按你的要求把 Markdown 同步到掘金 / 知乎等

其它扩展没有对外通道，不会假装能调。

---

## 怎么试

1. 打开 `chrome://extensions`
2. 打开「开发者模式」
3. 「加载已解压的扩展程序」，选仓库里的 `extension/` 目录
4. 点工具栏 PageLens，或快捷键 `Alt+L`
5. 设置里可新增多个文本服务商（`base_url` / `api_key`），扫描或手填模型并勾选；对话底部切换当前模型。多模态、ASR、TTS 仍各自配置
6. 可选：设置里「文稿文件夹」指定笔记目录（Obsidian 等）；字幕缓存在 `~/.cache/pagelens-docs`。「Skill 目录」另选本机 skill 根目录（只读）
7. 可选：要让 skill 跑 CLI，再装本机 host（见上文「本机 Shell」）

权限：安装时保留侧栏、存储、脚本注入、调试器（可信输入）和语音合成。书签、历史、下载、cookie、通知、剪贴板、标签网址、标签组、用户脚本、本机助手、标签音频和具体网站，在第一次用到对应功能时单独询问并说明原因。已经授予过的安装会继续可用，不会再次弹窗。

没有真实 key 时可以跑本地 mock：

```bash
python3 extension/tools/mock_llm.py
```

- base_url: `http://127.0.0.1:18787/v1`
- model_name: `mock-text`（看图用 `mock-vision`）
- api_key: `local`

---

## 它怎么跑（给开发者）

对话模型调用和对话工具在侧栏（side panel）中运行。视频同传调度、配音播放与后台预处理队列在 `offscreen` 文档中运行。关闭侧栏后，同传和预处理继续运行。离开视频页后，后台队列接力完成生成。`sw.js` 路由同传、页面控制等消息，并管理 `offscreen` 文档的生命周期。本机能力走 Native Host 或 `127.0.0.1` 助手。密钥和对话保存在本机。

主循环走 npm `@mage-ai-lab/agent-loop/mini`（`createMiniAssembledLoop`），Chrome 工具仍由本扩展 host 执行：`prepare → model → tools`，不另起进程、没有 Node daemon。最多 12 轮。发给模型前会修补残缺的 `tool_calls`，并结合 **Tool Guardian** 治理长工具返回，配合 **Micro-Compact** 与 **Safe Session Cut** 控制上下文。构建：`npm run bundle:agent-loop`。

#### 上下文治理与长输出拦截（Tool Output Guardian）

浏览器侧栏没有独立后端与重量级向量库，当工具返回超长内容（如整页抓取、大量历史记录、API 报错日志）时，容易反复撑爆上下文甚至导致模型遗忘前文任务。PageLens 采用纯本地、零配置的治理机制：

1. **长返回拦截与归档（Tool Output Guardian）**：
   - 工具执行返回超过 1800 字符时，自动拦截并存入 `ArtifactStore`（L1 内存快表 + L2 IndexedDB `pagelens-data` 双层持久化）。
   - 向上下文注入紧凑的结构化引导卡片（Handle 句柄、总字数、分卷页数及前 450 字符前瞻预览），保护上下文窗口。
   - 内置安全白名单防止检索工具递归拦截。
2. **Agentic 搜索与分页召回**：
   - 提供核心常驻工具 `search_tool_artifact`（支持关键词与正则表达式，纯 JS 内存快速词法扫描，单次匹配 < 2ms）与 `read_tool_page`（按页翻阅指定分卷）。
   - **无需引入外部 Embedding 模型配置**，零外部网络请求，精准匹配代码、报错、参数和文字。
3. **Micro-Compact 微压缩**：
   - 历史迭代中已消费的旧 tool 结果在下一轮自动收拢为单行 Stub 标记（保留 tool call 和 artifact 引用句柄，剔除长正文），释放注意力与上下文预算。
4. **Safe Session Cut 安全会话截断**：
   - 多轮超长对话（≥14 轮且超出预算）时，保留首轮 User 任务意图（防目标漂移）与最近的活跃交互窗口，安全裁剪中间冗余轮次。
   - 严格遵循 `tool_calls` 与 `tool` 结果成对裁剪（Tool Wave 原子性规则），杜绝 OpenAI 协议报错；底层 IndexedDB 始终保留全量无损历史，删除会话时级联清理对应 Artifacts。

工具分两层：

1. **高层语义工具**：抽页、截图、点击填写、列/开/关标签、任务分组、书签、历史、音频转写视频、文稿文件夹、Automa / COSE、`run_shell`（需 Native Host）等
2. **`chrome_call` 白名单**：tabs / windows / bookmarks / history / notifications / tts / tabGroups 等已授权 API

`chrome_call` 不开放：cookies、debugger、downloads、proxy、裸读 `chrome.storage`（密钥在里面）。调试器、下载和 cookie 只经由结构化工具使用（如 `trusted_click`、`download_file`、`get_cookies` / `set_cookie` / `remove_cookie`）：调试器可在设置里关闭。智能审查（`balanced`）直接放行只读、同源、并行调研、干净跨源浏览和侧栏平台账号查询。自动新建本地笔记要求使用支持原子仅新建的 Native Host 路径模式，并确认目标文件不存在。使用目录选择器、宿主缺少该能力或目标文件状态不明时，仍需人工确认。其余常规待审操作（含 `download_file`）在 AI 审查为 `SAFE [LOW]` 时自动放行并记入执行轨迹。`upload_file` 与 cookie 读写不走该自动放行。不可逆清单、出站守卫、敏感路径、疑似提示词注入高污染及中高风险仍弹窗确认。外部 Agent 读写 cookie 还需要单独的 `cookies` scope。

密钥、对话、笔记在 `chrome.storage.local` 和 IndexedDB。视频文稿在你选择的本机文件夹里。仓库里没有真实 key。问页时正文发往你配置的模型地址，不经过本项目的后端。

### 运行时

```mermaid
flowchart TB
  User([用户]) --> SP[sidepanel/app.js]

  subgraph chrome [Chrome 进程]
    SP
    Client[sidepanel/interpret-client.js]
    SW[sw.js]
    Off[offscreen 同传与预处理]
    Tab[当前标签 DOM / video]
    SP <-->|开栏 / pending 选区| SW
    SW -->|pl.audio.* / pl.interpret.host| Off
    SP --> Client
    Client -->|pl.interpret.cmd| SW
    Off -.->|pl.interpret.event| Client
    Off -->|pl.interpret.video| SW
    SW -->|scripting.inject| Tab
    SP -->|scripting.inject| Tab
    SP -->|tabCapture| Off
  end

  SP -->|BYOK chat/completions| LLM[OpenAI 兼容模型]
  SP -->|File System Access| Folders[(文稿夹 / Skill 目录)]
  SP -->|storage + IndexedDB| Local[(设置 / 对话 / 转写缓存)]
  SP -->|惰性复用 RPC；不可用时 sendNativeMessage| NativeRPC[Native Host RPC 传输]
  SW -->|独立常驻 Native Port| Gateway[Agent Gateway]
  SW -->|独立常驻 Native Port| Hub[External Agent Hub]
  NativeRPC --> Host[native/pagelens-host]
  Host -->|exec 隔离的一次性车道| CLI[本机 CLI]
  Host -->|fs| Disk[(本机文件)]
  SP -->|HTTP 回环| Media[tools/media_helper.py]
  Media --> YT[yt-dlp / ffmpeg]
  SP --> ASR[ASR]
  SP --> TTS[Index-TTS Gradio]
  Media --> ASR
  Off -->|同传翻译| LLM
  Off --> ASR
  Off --> TTS
```

### 模块分层

```mermaid
flowchart LR
  subgraph ui [界面]
    App[sidepanel/app.js]
    Client[interpret-client.js]
    Slash[slash.js]
    Md[markdown.js]
  end

  subgraph agent [Agent]
    Loop[loop.js]
    Ctx[context.js]
    Tools[tools.js]
    Guardian[tool-guardian.js]
    ArtStore[artifact-store.js]
    Skills[skills.js]
    PageFns[page-fns.js]
    Comp[companions.js]
  end

  subgraph pack [读页]
    Pack[page-pack.js]
    Ext[extract.js]
    Pdf[pdf-text.js]
    Yt[音频文稿缓存]
    Caps[captions.js]
  end

  subgraph media [视频与声音]
    Pick[video-pick.js]
    Audio[tab-audio]
    Interp[offscreen 同传宿主]
    Source[downloaded-audio-source.js]
    Asr[asr.js]
    Tts[tts.js]
    Full[full-transcript.js]
    Sum[summarize-transcript.js]
  end

  subgraph persist [持久化]
    Store[storage.js]
    Sess[sessions.js]
    Lib[library.js]
    SkillDir[skill-folder.js]
    Idb[idb-kv.js]
  end

  subgraph bridge [桥]
    Chrome[chrome.js]
    Native[native-host.js]
    Fs[fs-path.js]
  end

  App --> Slash
  App --> Md
  App --> Loop
  App --> Pack
  App --> Client --> SW[sw.js] --> Interp
  App --> persist
  Loop --> Ctx
  Loop --> Tools
  Loop --> Guardian
  Guardian --> ArtStore
  Tools --> ArtStore
  Tools --> Skills
  Tools --> PageFns
  Tools --> Comp
  Tools --> pack
  Tools --> media
  Tools --> persist
  Tools --> bridge
  Pack --> Ext
  Pack --> Pdf
  Caps --> Yt
  Caps --> Full
  Interp --> Source
  Interp --> Asr
  Interp --> Tts
  SkillDir --> Fs
  Native --> Fs
```

| 层 | 文件 | 做什么 |
|---|---|---|
| 入口 | `sidepanel/app.js` | UI、会话、设置、编排 Agent 和总结、连接同传客户端 |
| 后台 | `sw.js` | 开侧栏、右键选区、路由录音和同传消息、管理 `offscreen` 生命周期 |
| 离屏文档 | `offscreen/audio.js` | 录音、视频同传调度和配音播放、后台预处理队列 |
| Agent | `loop` / `context` / `tools` / `tool-guardian` / `artifact-store` / `skills` | `prepare → model → tools`，长工具结果拦截归档与 Agentic 召回 |
| 读页 | `page-pack` `extract` `pdf-text` | 抽正文 / PDF |
| 视频 | `captions` `full-transcript` `interpret*` `tab-audio*` | 文稿、完整音轨、当前页同传 |
| 模型 | `openai` `asr` `tts` `summarize-transcript` | 聊天、转写、配音、长文汇总 |
| 磁盘 | `library` `skill-folder` `sessions` `idb-kv` | 文稿夹、Skill 目录、对话、大缓存 |
| 本机桥 | `native-host` + `native/pagelens-host` | 普通 Native Host 请求惰性复用单一 `connectNative` RPC 端口（新 Host 并发多路复用，旧 Host 串行兼容；缺少 `connectNative` 时退回 `sendNativeMessage`）；`exec` 使用隔离的一次性车道。Agent Gateway 与 External Agent Hub 各自使用独立常驻 Native Port，不与普通 RPC 车道复用 |
| 助手 | `tools/media_helper.py` | 下载完整音轨，不是 Agent 进程 |

### 对话与侧栏按钮

一键总结、同声传译走侧栏按钮，不进 Agent 循环。

```mermaid
flowchart TB
  subgraph chat [对话]
    In[用户输入 / 快捷问题 / 斜杠 skill] --> Prep[context.packForModel]
    Prep --> Model[streamTurn]
    Model -->|tool_calls| Tools[createAgentTools]
    Tools --> Model
    Model -->|stop| Out[侧栏 Markdown / Mermaid]
  end

  subgraph video [侧栏按钮]
    SumBtn[一键总结] --> Caps2[captions / full-transcript]
    Caps2 -->|提取音频| Helper[media_helper + ASR]
    Caps2 --> Sum[summarize-transcript]
    SiBtn[同声传译] --> Client[interpret-client.js]
  end

  Client --> SW[sw.js]
  subgraph background [offscreen]
    Live[同传宿主]
    Live --> Asr2[音频 ASR]
    Asr2 --> Zh[文本模型翻译]
    Zh -.-> Tts2[可选 TTS 叠音]
  end
  SW --> Live
```

---

## 明确不做

- 后台常驻偷读页面
- 自己去购物、改密码、未授权登录
- 接入 Gmail / Calendar / Drive
- 默认 Agent 工具循环内的语音 Live（仅在 `#block-voice-input` 下提供默认关闭、仅作语音前端的 PTT / Realtime WebSocket 桥接，不向远端暴露浏览器工具 schema）、生成式配图
- Firefox / Safari
- 套官方 Gemini 图标或文案
- 无字幕且无法抽帧的 DRM 视频硬解
- 扫描并调用任意第三方扩展（没有公开接口的调不到）

早期 PRD 把「代填表 / 代浏览」标成非目标。现在的点击和填写是后加的 Agent 能力，且必须用户开口。

---

## 待办

- **外部 Agent 调用 PageLens：MCP 网关已落地，事件与委托待补**  
  已落地：本机网关（默认关，设置 → 外部 Agent）。扩展用 `connectNative` 长连接 Native Host，host 在 `~/.pagelens/bridge.sock`（0600）上做 broker，`pagelens-host.mjs --mcp --token-file …` 作为标准 MCP server 给 Cursor / Claude Code / Codex 用；每个 Agent 一个 token（scope、站点范围、过期、吊销），调用不弹窗、持久审计（最近 2000 条）。见 [docs/agent-interop.md §0](docs/agent-interop.md)，安装器 `--save-token` / `--mcp-config` 生成配置。另有文稿目录 inbox（job 可带 token 免确认，见 [docs/agent-inbox.md](docs/agent-inbox.md)）和专用 profile 的 CDP bridge（`tools/pl-bridge.mjs`）。  
  bridge 已有导航、表单、下载/上传、设置读写等浏览器工具，各自按 scope 放行。  
  未做：事件推送、任务持久化、多会话标签租约（P3）；委托给扩展内 Agent 跑任务（P5）。  
  不要做：PageLens 自己常驻 HTTP 网关、公网 A2A、给默认配置文件开 CDP。MV3 扩展也不能在 `127.0.0.1` 上 listen。

- **同传继续打磨**  
  已支持点播中文配音、无 TTS 时入队生成仅字幕归档，以及 `offscreen` 后台续跑。直播和无法下载音轨的媒体仍待支持边播边译。真实视频的冷 / 热缓存、1× / 2× 体验基线仍待实测。见 [点播中文配音 v2](docs/planned-interpret.md)。

---

## 仓库结构

```
extension/          可加载的解压扩展（选这个目录）
  sidepanel/        侧栏 UI、对话模型调用与工具执行
  sw.js             开栏、右键选区、录音与同传消息路由、offscreen 生命周期
  offscreen/        tabCapture 录音、视频同传调度与配音播放、后台预处理队列
  lib/              读页、视频、模型、持久化、本机桥
  lib/agent/        循环、工具、压缩与续跑
  skills/           可选的打包 SKILL.md（默认空）；本机目录在设置里单独授权
  tools/            mock 模型、单测、开发启动脚本
native/             Chrome Native Messaging host（run_shell / fs）
tools/              本机媒体助手 media_helper.py
docs/               调研、PRD、交互、技术方案
```

相关文档：

1. [Gemini in Chrome 调研](docs/01-gemini-in-chrome-research.md)
2. [功能 PRD](docs/02-prd.md)（初稿范围，以本 README 的「当前能做」为准）
3. [交互与 UI](docs/03-interaction-ui.md)
4. [侧栏改版开发说明](docs/sidepanel-redesign-development.md)（当前界面与上下文隔离）
5. [技术方案](docs/04-technical-scheme.md)
6. [自建转写与配音（高级）](docs/advanced-asr-tts.md)

本地单测：

```bash
node extension/tools/test_loop.mjs
node extension/tools/test_x_article.mjs
node extension/tools/test_tools.mjs
node extension/tools/test_sessions.mjs
node extension/tools/test_context.mjs
node extension/tools/test_guardian.mjs
node extension/tools/test_markdown.mjs
node extension/tools/test_companions.mjs
node extension/tools/test_asr.mjs
node extension/tools/test_library.mjs
node extension/tools/test_skill_folder.mjs
node extension/tools/test_slash.mjs
node extension/tools/test_fs_path.mjs
node native/test_host.mjs
node extension/tools/test_native_host.mjs
node extension/tools/test_interpret.mjs
node extension/tools/test_interpret_pipeline.mjs
node extension/tools/test_interpret_flow.mjs
node extension/tools/test_captions_summary.mjs
node extension/tools/test_openai.mjs
node extension/tools/test_full_transcript.mjs
node extension/tools/test_interpret_video.mjs
node extension/tools/test_page_audio.mjs
node extension/tools/test_tts.mjs
node extension/tools/test_pdf.mjs
node extension/tools/test_video_pick.mjs
```

### 同传缓冲与识别恢复

点播配音的缓冲、声音分析、缓存和回归测试见 [点播中文配音 v2](docs/planned-interpret.md)。重复识别保留原音频重试；仍无法确认时报告失败，保留已经完成的处理结果，不把失败段算成可播放缓存。

### 调试日志

点击顶部「日志」下载 JSON。同一 Chrome 会话内会写入 `chrome.storage.session`，刷新侧栏不会丢；最多保留 1200 条，同传类事件优先被挤掉，对话 / `run_shell` / HITL 优先留下。也可右键侧栏「检查」，Console 筛选 `[PageLens debug]`。

`build` 为 `agent-debug-v1` 才是补全后的版本。看 `counts` 先确认记了哪些事件：`prompt.send`、`agent.turn`、`agent.model`、`agent.tool`、`agent.shell`、`agent.end`、`hitl.*`、`model.*`、`session.boot`。同传仍用 `runId` / `chunk` 对齐 `audio.chunk`、`asr.result`、`translation.*`、`interpret.line`。

日志含识别文字、命令摘要和工具预览，不保存音频、密钥或请求头，也不会自动上传。

---

## 安全与许可证

安全模型和漏洞报告方式见 [SECURITY.md](SECURITY.md)。

本项目以 [Apache License 2.0](LICENSE) 发布。`extension/vendor/` 下的第三方库保留各自的许可证，版本与许可证见 [extension/vendor/VERSIONS.json](extension/vendor/VERSIONS.json)。
