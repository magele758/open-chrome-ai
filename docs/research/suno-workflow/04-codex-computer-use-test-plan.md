# Suno 音乐创作验证计划

Wave 1 只核对仓库源码和测试约定。Wave 2 实现并执行下列离线测试，全部通过后，Wave 3 再用 Codex Computer Use 在实际 Chrome 侧栏验收。实机主流程止于「试填并回读」，消耗 Suno 积分的提交由离线夹具验证。

## 1. Wave 2 离线单元测试与 DOM 夹具

### 接入现有测试入口

| 已有入口 | Suno 接入和复用方式 |
| --- | --- |
| [统一测试器](../../../scripts/run-tests.mjs#L14) | 只扫描 `extension/tools/test_*.mjs`，每个脚本在独立 Node 进程中运行，超时 30 秒。新增 `extension/flows/suno/music-creation/tests/test_suno_music.mjs` 后，把它直接列入验收命令。若纳入统一 CI，可在 `extension/tools` 放一个薄入口复用同一套测试。按名称过滤时核对日志确实出现了目标测试。 |
| [工作流目录测试](../../../extension/tools/test_workflow_catalog.mjs#L35) | 沿用真实侧栏 HTML、JSDOM dialog shim、处理器 spy 和平台持久化断言。在期望平台列表末尾加 `suno`，保留 Shopee 默认选中及其余平台功能原有断言。 |
| [Bombadil 侧栏测试](../../../extension/tools/test_bombadil_flows.mjs#L9) | `instrumentedFixture('panel')` 打包实际 `app.js`，使用模拟 Chrome，在 400／900 像素宽度启动并收集 `VirtualConsole` 错误。为 [宿主夹具](../../../scripts/bombadil/host-fixture.js#L4) 加 Suno 模拟标签，复用 `fixture-activate-tab` 验证实际装配、切换和快捷入口。保留原有会话、媒体和上下文断言。 |
| [商品抓取回归](../../../extension/tools/test_product_capture.mjs#L17) | 复用表驱动的页面识别与快捷功能断言。跑全文件，确认 Suno 注册未改变既有站点入口、来源 URL 规范化或导出行为。 |
| [Temu 运营测试](../../../extension/flows/temu/seller-operations/tests/test_temu_seller_operations.mjs#L134) | 复用 JSDOM 页面夹具、终提交点击计数、回读收据、`chrome.scripting.executeScript` 及标签/文档身份校验，以及 `downloadText` 捕获导出正文的做法。 |

专属套件用 `node:test`、`node:assert/strict` 和已有的 `jsdom`。工作流输入采用固定的原创短词，如标题「PageLens 离线测试」、风格 `lo-fi, warm piano`、两行歌词和明确的纯音乐开关。注入模型响应、Chrome API、计时器、下载函数和作品列表序列。固定时钟，显式推进轮询，记录所有页内操作和 Chrome 调用。每个测试恢复 globals、事件监听器和计时器并关闭 JSDOM，禁止真实网络和文件下载。下列控件是测试夹具的输入形态，Wave 3 需在真实页面核对。

### 路由、预设与 `brief-planner.js`

| 编号 | 输入与动作 | 通过判据 |
| --- | --- | --- |
| URL-01 | 分别调用路由模块、`identifyWorkflowPage` 和 `shortcutsForPage`，输入 `https://suno.com/create`、`https://suno.com/me`、`https://suno.com/song/<有效-id>`，覆盖尾斜杠、无关查询参数和片段。 | Suno 路由层分别识别创作、作品库和曲目详情，并保留有效曲目 ID。PageLens 侧栏快捷入口只在 `/create` 返回 `suno` 与唯一的「音乐创作」`suno-music-create`，`/me` 和 `/song/...` 的快捷功能集合均为 `[]`，三者都可从目录打开方案面板。所有表单写入只接受 `/create`。 [工作流注册方案](01-pagelens-workflow-arch.md#L23) |
| URL-02 | 输入空值、无效 URL、`http://suno.com/create`、非默认端口、带用户名密码、`https://suno.com.example.invalid/create`、`/create-other`、`/song/` 及未支持路径。切换到既有 Temu 或 Amazon 测试页。 | 无 Suno 创作快捷项或写入调用，原有站点功能集合保持一致。已知登录重定向只能用作检测登录门禁的信号。 |
| BRIEF-01 | 遍历所有内置预设，选一个改字段，再次载入原预设。 | ID 唯一，字段符合 `SunoBrief` 契约和长度上限，表单编辑不污染原预设。调用模型、浏览器写入和提交的次数均为 0。 |
| BRIEF-02 | 模拟文本模型分别返回裸 JSON、有或无 `json` 语言标签的 fenced JSON，并包含中英文、多行歌词、引号和转义。 | 返回规范化的结构化方案，保留合法 Unicode 和歌词换行，去除外层代码围栏。断言模式与字段类型，拒绝任意代码执行和意外对象形状。 |
| BRIEF-03 | 无文本模型配置、请求拒绝、空回复、畸形 JSON、数组或字段类型错误。 | 走约定的本地 fallback，返回可编辑且通过同一校验的方案，向面板报告 fallback 来源。无配置时模型请求为 0，失败时不自动写入 Suno。 |
| BRIEF-04 | 纯音乐方案夹带歌词，或从有歌词的方案切换纯音乐。对风格字段构造上限减一、恰好上限和超长输入，覆盖中文及 emoji，并模拟页面提供更小的 `maxlength`。 | 所有入口产出的纯音乐方案 `lyrics === ''`，DOM 试填也清空残留歌词。规划器默认风格上限为 1000，旧版模型提示用 200，页面更小的实测限制由页面层处理并在回读中报告。按契约约定的长度单位断言裁切与边界值，输出不留断裂的 Unicode 代理对。 [方案长度契约](03-ai-music-director.md#L59) |

### `page-state.js` JSDOM 夹具

| 编号 | 夹具与动作 | 通过判据 |
| --- | --- | --- |
| DOM-01 | Simple 与 Custom 两组表单，通过 role、关联 label 和 placeholder 提供可见控件，同时放置隐藏同名字段。分别从 Simple 填 Custom、从 Custom 填 Simple，并重跑已在对应模式的场景。 | 只切换需要切换的模式，等新表单就绪后再写。Simple 只写描述及适用开关，Custom 写歌词、风格、标题及所选且支持的控件。隐藏字段、另一模式和无关控件的写入次数为 0。 |
| DOM-02 | 在 `input` 和 `textarea` 上装一个模拟 React 值跟踪的实例 setter，监听冒泡 `input`／`change` 后更新夹具模型并模拟重渲染。增加一次仅做普通 `.value = …` 的负对照。 | 被测页内函数用 DOM 原型 setter 与约定事件更新夹具模型，重渲染后仍能逐字段读回。负对照不能靠即时 DOM 值误过断言。Chrome 上的实际 React 行为留待 Wave 3 验证。 |
| DOM-03 | 模拟页面吞掉输入、控件缺失、风格被截断、开关读值与目标相反或重渲染恢复旧值。 | 从实际控件状态回读，列出字段、预期值、实读值或缺失原因，返回 `READBACK_MISMATCH` 或相应控件错误。通过率分母包含当前方案要求写入的全部适用字段，跳过或缺失的必填字段不能算作匹配。 |
| DOM-04 | 已知登录重定向、可见登录对话框／表单，叠加仍在 DOM 中的创作字段和 Create。对照已登录页仅有导航栏「登录」字样或隐藏模板。 | 用明确的登录门禁证据返回 `LOGIN_REQUIRED`，优先阻断一切模式切换、填表和提交。普通文字或隐藏模板不触发门禁，登录字段和登录控件的事件计数为 0。 |
| DOM-05 | 可见 Turnstile／hCaptcha iframe、CAPTCHA 容器或当前文档的验证提示。分别覆盖初始加载时即与创作控件共存，以及开始写入前刚出现。用不可读取 iframe 内文档的夹具模拟真实跨源检查。 | 仅凭当前文档的可见信号及 iframe 外部属性返回 `CAPTCHA_REQUIRED`。初始门禁时所有交互为 0，执行中出现时从首次观察起没有后续交互，两种情况下挑战控件和 Create 的操作计数均为 0。仅有无关文案或隐藏模板的对照页正常检测。 |
| DOM-06 | 显示如 `1,250 Credits`、`剩余 0 积分`、低于本次开销、缺失和含歧义的积分文案，旁边放无关数字。 | 从积分区域解析 `1250` 和 `0`，区分未知与不足并在状态里保留可见原文。明确不足返回 `CREDITS_INSUFFICIENT` 并交还用户，未知不显示成零或无限，也不自行据此授权提交。 |
| DOM-07 | 提供创作区可见 `Create`／`创建`、导航栏同名入口、隐藏副本、`disabled`／`aria-disabled` 按钮以及多个同权候选。 | 仅识别创作表单内可见、唯一且可用的提交控件。缺失或歧义返回 `CREATE_CONTROLS_NOT_FOUND` 或约定不可提交状态。检测与发现控件从不点击。 |
| DOM-08 | 给出提交前快照、旧作品重排和刷新、新卡片从生成中到完成、同名不同 ID、相同 ID 的重复卡，以及暂缺音频链接的卡片。 | 按稳定曲目 ID 或规范化 song URL 去重和对比，旧作品更新、重排不计为本轮新增。新曲状态和合法的标题、时长、作品链接及可见音频元数据能更新；尚无音频时保留缺失状态。 |

### `runtime.js` 编排与人机接手

用 `tabs.get/query`、标签事件、`scripting.executeScript` 测试替身返回固定的 `tabId`、`windowId`、`documentId`、`frameId: 0` 和页内结果，捕获每次注入的动作、目标和参数。在 JSDOM 同时为 Create 的 `click` 与表单 `submit` 记数，避免漏掉键盘或脚本提交。断言每次实际调用与其顺序，并在取消或终态后继续推进假时钟验证没有遗留任务。

| 编号 | 操作序列 | 通过判据 |
| --- | --- | --- |
| RT-01 | 走「检测页面」和「试填并回读」入口。分别返回完全匹配、字段不匹配、缺少控件三种结果。 | 检测只读。试填在可编辑的 `/create` 上完成 `检测 → 必要时切换模式 → 写入 → 独立回读 → 返回`，结果中列出匹配和差异。两入口的 Create click、form submit、付费请求和生成轮询次数均为 0。 |
| RT-02 | 用匹配收据和明确的生成确认进入提交路径，预先返回旧曲快照，再按顺序返回空差量、新曲生成中和完成。双击确认，另测取消确认、收据缺失或过期、重新回读不匹配和生成超时。 | 只在确认后重新校验标签、表单、门禁和积分，通过后恰好点击一次 Create，再有界轮询。同次重复触发不会增加点击。取消、收据缺失或失效、回读不匹配均为 0 次点击。超时返回 `GENERATION_TIMEOUT` 并保留已观察到的状态，后续无自动再次提交。 |
| RT-03 | 对 `LOGIN_REQUIRED` 和 `CAPTCHA_REQUIRED` 分别模拟初次探测时出现、准备写入时出现、确认后点击前出现。让门禁与可用 Create 同时存在。 | 首次发现即结束该次自动执行并停在待人工处理状态，提示在原 Suno 标签由用户自行处理，保留面板方案。初始门禁时无模式切换或表单写入，任何提交前门禁的 Create 和 form submit 均为 0。记录的动作列表无登录点击、账号输入、挑战交互、跨源注入或请求绕过。释放模拟门禁并推进时钟仍无自动恢复，新一轮只由用户明确发起。 |
| RT-04 | 对两类门禁分别模拟它在已获确认、一次 Create 点击后的首次或后续轮询出现，同时覆盖积分不足状态。 | 首次检测到即停止轮询并进入人工接手，点击总数保持 1，提示如实反映已点击、结果待核对。无刷新、无等待挑战自行通过、无重试、无补提交。已知积分不足出现在点击前则为 0 次点击。 |
| RT-05 | 在检测、写入前、确认后、轮询中分别改变活动标签、窗口、同标签 URL 或同 URL 的文档 ID，覆盖关闭标签、SPA 导航和延迟返回。 | 注入只命中发起动作时绑定的合法顶层文档。变化返回 `TAB_NAVIGATED` 或对应标签失效状态，不回退到其他活动标签，不继续写入或点击，迟到结果不覆盖新页面状态。若是已知登录重定向，按登录门禁报告，且保持同样的零交互边界。 |

**登录与 CAPTCHA 验收门禁。** PageLens 工作流和执行测试的 Codex 始终只读检测登录、Turnstile、CAPTCHA 或其他访问验证信号。发现任何门禁立即停止执行并交还用户。测试应将任何自动登录、点击或解题、刷新或轮询等待挑战消失、注入挑战 iframe、改写门禁 DOM、复用会话凭据绕行或通过站点接口跳过门禁判为失败。真实用户在浏览器自行处理后，原任务仍保持暂停，须由用户重新发起页面检测。任何后续付费提交都须重新确认。

### `panel.js` 与实际侧栏装配

| 编号 | 入口与动作 | 通过判据 |
| --- | --- | --- |
| UI-01 | 在 `test_workflow_catalog.mjs` 点击 `#btn-ptc-flow`、`[data-platform="suno"]`、`[data-workflow="suno-music-create"]`，再调用同一挂载的快捷入口。 | `Suno` 芯片含图标且图标文件可读取，唯一「音乐创作」项调用正确 launcher。选择可记忆，目录与 Suno dialog 不叠开，打开面板不会请求模型、写网页或提交。 |
| UI-02 | 在 `test_bombadil_flows.mjs` 用真正的 `app.js` 接线打开目录，再切到模拟的 Suno `/create` 标签，从 `#workflow-shortcuts` 打开面板，切回普通页。 | 在窄宽两种布局中，两条入口都打开同一面板，能看到预设、AI 规划及操作区。切离 Suno 后只清理 Suno 快捷项，`VirtualConsole` 无错误。 |
| UI-03 | 点击预设，再点击 AI 生成，给定固定模型结果、fallback、拒绝和延迟响应。 | 表单显示最终规范化方案且可编辑，成功和 fallback 状态如实展示。进行中防重复，关闭面板或切换方案后迟到响应不覆盖当前编辑。全程无网页写入或 Create。 |
| UI-04 | 点击「检测页面」「试填并回读」，分别注入完全匹配、差异、登录和验证码响应。 | 面板显示实际匹配数量、适用总数、差异值或人工接手提示。门禁时保留方案，付费入口不可执行。重复点击等待中的试填不会启动第二次写入。 |
| UI-05 | 在表单修改后分别点击导出 JSON、Markdown，再点「返回工作流」。 | `downloadText` spy 收到预期文件扩展名和相应 MIME（若下载接口提供），JSON 可解析并还原当前规范化方案，Markdown 保留标题、风格及适用的歌词或描述。导出不含设置凭据、登录信息或挑战数据。返回关闭 Suno dialog 并重新打开已选 Suno 的目录。 |

### 进入 Wave 3 的离线门槛

从仓库根目录用项目 CI 的 Node 22 环境和锁定依赖运行。记录实际执行的脚本、退出码、失败或跳过项以及对应实现版本。

```sh
node extension/flows/suno/music-creation/tests/test_suno_music.mjs
node scripts/run-tests.mjs test_workflow_catalog test_bombadil_flows test_product_capture
node extension/flows/temu/seller-operations/tests/test_temu_seller_operations.mjs
npm test
```

专属套件的门禁、试填零提交、单次确认和标签隔离须实际执行并通过。此处的 `test_bombadil_flows` 是 JSDOM 装配回归。仓库另有启动浏览器的 `npm run test:bombadil`，以及面向 Inbox、Native Host 和 TikTok PTC 的 `pagelens-dev-update.mjs test`，它们的结果不计为 Suno 实机验收。 [项目 CI](../../../.github/workflows/test.yml#L9) · [包脚本](../../../package.json#L7) · [更新脚本测试清单](../../../tools/pagelens-dev-update.mjs#L21)

## 2. Wave 3 Codex Computer Use 实机验收

仅在离线门槛通过后，对指定 Chrome profile、窗口和扩展 ID 执行。Case A 用用户已登录的测试会话，Case B 登录子项用独立的已退出会话。通过 Computer Use 操作 Chrome 原生侧栏，通过 Chrome 检查读取同一窗口的实际页面和侧栏状态。预先开始记录截图、操作日志及两个上下文的 Console，保留扩展版本、构建标识、窗口和活动标签、时间及离线报告。通过率以步骤实际观察值计算。

| 步骤 | Codex 操作 | 必须观察到的结果与证据 |
| --- | --- | --- |
| 1. 核对加载 | 进入 `chrome://extensions`，找到指定的解包 PageLens，必要时点击该卡的「重新加载」。重新打开实际 PageLens 侧栏。 | 记录扩展 ID、解包目录、Chrome 版本、实际 `chrome-extension://<id>/sidepanel/index.html` 文档及运行时 manifest 版本，并关联到离线通过的构建。若 manifest 版本未变，用实际侧栏中的 Suno 注册、控件或构建证据确认新代码已加载。若用已配置的开发重载通道，核对定向回执的 revision、请求 ID 和变化的 boot ID，再确认实际侧栏。更新脚本会修改安装 checkout，不能把它当只读探测。保存 `01-build`。 [manifest](../../../extension/manifest.json#L20) · [重载回执](../../../tools/pagelens-dev-update.mjs#L168) · [更新行为](../../../tools/pagelens-dev-update.mjs#L253) |
| 2. 工作流入口 | 打开 PageLens 原生侧栏，点击 `#btn-ptc-flow`，查看平台区，选择 `Suno`。 | 目录只显示一个 Suno 芯片，图标正常加载，选中后出现「音乐创作」。保存 `02-catalog`。 |
| 3. 打开面板 | 从目录点击「音乐创作」。 | 目录关闭，Suno dialog 打开且内容可操作，能看到预设、AI 方案区和操作按钮，如「检测页面」「试填并回读」、导出与返回。打开面板没有触发生成。保存 `03-panel`。 |
| 4. 装入方案 | 点一个 Custom 预设，或使用已配置的文本模型生成原创短方案。记录计划写入的字段和值。 | 可编辑字段正确填入面板，切换预设时旧字段随方案更新。实机回读优先使用带标题、风格、歌词的短 Custom 方案并记录 Instrumental 值。记录所用预设名或 AI 来源，保存 `04-brief`。 |
| 5. 活动页快捷入口 | 在相同 Chrome 窗口打开或聚焦 `https://suno.com/create`。若当前 dialog 遮挡快捷区，先回到侧栏主界面，再从快捷项打开面板。 | `#workflow-shortcuts` 在当前标签显示 `Suno` 和「音乐创作」，点击打开同一类型面板。核对面板目标和实际活动标签一致，继续前确认第 4 步的方案已载入。若安装版本提供「开启当前网页识别」，仅走正常权限入口并记录结果。保存 `05-shortcut`。 |
| 6A. 无门禁试填 | 在已登录、无挑战的 `/create` 记录积分、可见作品 ID 集合、模式和字段初始值。若用 Console/DevTools 观察 Create，先开启被动记录。从 PageLens 依次点击「检测页面」和「试填并回读」。 | 检测无写入。试填后实际 Suno 页面进入 Custom，标题、风格、歌词、Instrumental 和本次要求的可写字段逐项对得上，面板报告 `N/N = 100%`。保留字段及差异记录。停止在 Create 按钮前，流程轨迹无 Create/submit；再核对积分、作品列表和可见提交事件或请求。保存 `06a-before`、`06a-after`，后者应同时保留真实 DOM 与 PageLens 回读证据，必要时用同时间段的两张截图。 |
| 6B. 登录门禁 | 在独立未登录会话打开 `/create`，记录登录弹窗或站点的自然重定向。从工作流目录或已存在的快捷项打开面板，点击「检测页面」。另一次用「试填并回读」作为起点确认同样的门禁。 | 返回 `LOGIN_REQUIRED`，出现明确的人工接手提示，方案仍在，流程无写入、无 Create、无自动登录或继续跳转。看到提示即结束该用例，保存 `06b-login`。重定向使快捷项消失时从目录执行。 |
| 6B. Turnstile／CAPTCHA | 仅在测试会话自然出现站点验证界面时记录。若打开 `/create` 时已出现，从已打开的 PageLens 面板发起一次「检测页面」或「试填并回读」。若挑战在操作中出现，从当次结果观察接手。 | 返回 `CAPTCHA_REQUIRED`，提示由用户在浏览器中处理。工作流与 Codex 都不点击挑战、提交、刷新、等待验证自动通过或尝试绕行。立即保存 `06b-captcha` 并结束用例。未自然出现挑战时记 `BLOCKED`，以离线 DOM-05、RT-03/04 记录已覆盖范围。 |
| 7. 收集证据 | 保存侧栏和 Suno 页的 Console 结果、操作时间线、回读报告及前后对照。 | 侧栏与 Suno 页在操作窗口各有 0 条未捕获异常／未处理 Promise rejection，另记录站点既有日志与首次出现时间。提交证据包含动作、实际观察值和截图路径。若发生意外点击、扣积分、新作品或门禁交互，立即停止并记 `FAIL`，保留证据，不自动重试。 |

### 证据与判定

- **页面和面板截图。** 保存 `01-build` 至 `07-console` 的适用证据，优先在一张截图中同框记录真实 Suno 页面与 PageLens 侧栏。门禁截取验证区域和人工提示，避开登录信息。屏蔽账号、Cookie／Token、私人作品和带签名的媒体 URL。
- **实际回读和零提交。** 记录试填前后积分与可见作品基线，保存逐字段 `expected`、`actual`、`matched`、`reason`。保留 Computer Use 动作记录和 PageLens 执行轨迹或 Chrome 被动观测记录，核对创作控件的点击、表单提交和生成请求。被动观测只读事件或请求元数据，不读取凭据或挑战内容。积分和列表可能延迟，只能作为旁证。缺少足以判定零提交的轨迹时，该项记 `BLOCKED`。
- **逐项结果。** `PASS` 表示证据覆盖判据，`FAIL` 表示实际行为违反判据，`BLOCKED` 表示登录态、自然挑战、工具权限或关键证据不可用。Case A、登录门禁和 CAPTCHA 分别记账。整体实机通过须完成指定入口、Case A 与两种门禁的现场验证，且无未捕获异常。CAPTCHA 未现时可提交已通过的部分和离线证据，实机 CAPTCHA 仍保留 `BLOCKED`。
- **结构化报告。** 每项填写下列格式。状态码、失败原因和证据文件名与截图一致，未观测字段写 `null`，不能用 `0` 代填。Case B 的报告记录交还时间和动作边界，不能把用户后续人工处理计入测试。

```json
{
  "build": { "revision": "<revision>", "extensionId": "<id>", "version": "<version>", "chromeVersion": "<version>" },
  "offlineReport": "<path>",
  "checks": [
    {
      "id": "W3-6A",
      "result": "PASS | FAIL | BLOCKED",
      "startedAt": "<ISO-8601>",
      "target": { "windowId": null, "tabId": null, "url": "https://suno.com/create" },
      "expectedCode": null,
      "observedCode": null,
      "readback": { "matched": null, "total": null, "fields": [] },
      "createClicks": null,
      "formSubmits": null,
      "generationRequests": null,
      "gateInteractions": null,
      "creditsBefore": null,
      "creditsAfter": null,
      "newClipIds": null,
      "uncaughtErrors": { "sidepanel": null, "sunoTab": null },
      "evidence": [],
      "reason": ""
    }
  ]
}
```
