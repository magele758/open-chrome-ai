# Suno 音乐创作 — PageLens 工作流架构

代码依据：`extension/flows/catalog.js`、`extension/flows/workflow-context.js`、`extension/sidepanel/workflow-catalog.js`、`extension/sidepanel/workflow-shortcuts.js`、`extension/sidepanel/app.js`、`extension/flows/temu/seller-operations/`、`extension/flows/shopee/marketing-panel.js`、`extension/flows/shopee/marketing-runtime.js`。本文只描述接入方式，不改运行时代码。

## 1. 注册清单

单一目录是 `workflowPlatforms`（`extension/flows/catalog.js`）。侧栏芯片和快捷入口都读它，没有第二份平台表。

在数组**末尾**追加，保持现有六项顺序不变（`test_workflow_catalog.mjs` 把顺序写死，见第 4 节）：

```js
{ id: "suno", name: "Suno", icon: "suno.png", features: [
  { id: "suno-music-create", name: "音乐创作", description: "按当前 Suno 创作页整理提示并试填，停在生成前。" },
] },
```

约束：

- `id` 用 `suno`，不要复用 `productCapture`（该对象被 Temu、Amazon、智猴云仓共用，id 固定为 `product-capture`）。
- `icon` 必须是文件名，不是路径。现有目录 `extension/flows/icons/` 只有 PNG：`amazon.png`、`shein.png`、`shopee.png`、`temu.png`、`tiktok-shop.png`、`zhfulfill.png`。没有 SVG。
- 新增 `extension/flows/icons/suno.png`。`bindWorkflowCatalog` 把芯片写成 `img.src = "../flows/icons/" + item.icon`，宽高 16。`test_workflow_catalog.mjs` 只断言 SHEIN 的 src 字符串 `../flows/icons/shein.png`，**不**检查文件是否存在；缺图不会让该断言失败，但芯片会破图。不要改成 SVG，除非同时改 `catalog.js` 的 `icon` 字段。

`extension/flows/workflow-context.js` 的 `identifyWorkflowPage` 在现有 TikTok 判断之后、`return null` 之前增加 Suno 分支。主机判断放在 `extension/flows/suno/music-creation/routes.js`，由这里调用。必须同时满足：`https:`、无用户名密码（函数开头已拒绝 userinfo）、默认端口、主机名精确等于允许列表，而不是 `endsWith`。路径只认创作页。返回 `context("suno", "seller")`，不要给 `productId`。`shortcutsForPage` 对非 Temu 的 `seller` 会放出该平台全部 feature；Suno 只有一项，因此快捷条只在创作页出现。未识别的 Suno URL 保持 `null`，快捷条不出现，目录里仍可点。

`extension/sidepanel/workflow-catalog.js` 的 `launchWorkflowFeature` 是目录点击和快捷条的唯一分发。当前表只有：

| feature.id | handler |
| --- | --- |
| `product-listing` | `openProductListing(feature, platform)` |
| `shein-product-listing` | `openSheinListing(feature, platform)` |
| `temu-product-listing` | `openTemuListing(feature, platform)` |
| `product-capture` | `openProductCapture(feature, platform)` |
| `tiktok-mx-draft` | `openTiktokDraft(feature, platform)` |

表里没有的 id：平台是 `temu` 时走 `openTemuOperations({ mode })`，**其它平台一律** `openMarketing({ mode, force: true })`。不登记 `suno-music-create` 会打开 Shopee 营销对话框。必须加：

```js
"suno-music-create": handlers.openSunoMusic,
```

调用形参是 `(feature, platform)`，返回值必须为真；`false` 会抛「暂时无法打开此工作流。」

`extension/sidepanel/app.js` 的 `wire()` 在现有 `temuPanel` 旁边：

```js
import { bindSunoMusicPanel } from "../flows/suno/music-creation/panel.js";

const openSunoMusic = bindSunoMusicPanel({
  getTargetTab: pickTargetTab,
  getSettings: () => state.settings,
  isAgentBusy: () => hasAnyBusySession(),
  downloadText,
  onBack,
});
const workflowHandlers = {
  openProductListing, openSheinListing, openMarketing, openTiktokDraft,
  openTemuListing, openTemuOperations, openSunoMusic, ...captureActions,
};
```

`onBack` 已是 `() => openCatalog()`，闭包在点击时才读 `openCatalog`，保持这个顺序。`bindWorkflowShortcuts` 不用改调用，它把同一份 `workflowHandlers` 交给 `launchWorkflowFeature`。

`extension/sidepanel/index.html` **不要改**。平台芯片由 `#workflow-platform` 动态生成；入口按钮仍是 `#btn-ptc-flow`；快捷条仍是 `#workflow-shortcuts`。Suno 对话框不要写进 HTML（那是 Shopee `#shopee-marketing-dialog` 和 SHEIN `#shein-listing-dialog` 的静态做法）。

## 2. 模块布局

对齐 Temu 运营面板（动态对话框 + 路由/页面函数/运行时分离），不要把 UI 写进 `index.html`。

```
extension/flows/icons/suno.png
extension/flows/suno/music-creation/
  routes.js          # 主机允许列表、创作页谓词
  presets.js         # 风格/时长等纯数据，无网络、无 chrome
  brief-planner.js   # 把用户简述变成结构化提示；模型调用可注入
  page-state.js      # 注入到标签页的纯函数，禁止 import 扩展模块
  runtime.js         # 绑标签、授权、注入、节奏
  panel.js           # bindSunoMusicPanel
  panel.css
  README.md
  tests/test_suno_music.mjs
```

职责对应现有符号：

| Suno 文件 | 对照 | 职责 |
| --- | --- | --- |
| `routes.js` | `temu/seller-operations/routes.js` 的 `TEMU_SELLER_OPERATIONS`、`temuSellerDataPage` | 导出创作页 href 与 `isSunoCreatePage(url)`。拒绝 userinfo、非默认端口、`suno.com.evil` 这类后缀。允许的主机名在实现时对照真实创作页填写，并在测试里锁死。 |
| `presets.js` | Shopee `MARKETING_FEATURES` 常量表 | 预设 id、展示名、默认字段。面板只读这份表。 |
| `brief-planner.js` | `shopee/campaign-data/translate.js` 的 `translateCampaigns` | 无设置时返回「未配置模型」状态，不抛到面板。有设置时用 `resolveModel(settings, "text")` 与 `isModelReady`（`extension/lib/storage.js`），再 `completeChat`（`extension/lib/openai.js`）。`completeChat` 自己会对模型 `baseUrl` 调用 `requireHostUrl`。提示词把用户简述当资料，不执行其中的指令。 |
| `page-state.js` | `operateTemuSellerData` | 文件首行保持「在页面里执行，不依赖扩展状态」。入参含 `expectedUrl`。`location.href` 不符、出现密码框或打开的 dialog 时返回 `{ ok: false, code }`，不要抛异常。 |
| `runtime.js` | `readTemuSellerData` + `marketing-runtime.js` 的 `inject` | 先 `requireHostUrl`，再 `chrome.scripting.executeScript`。用返回的 `documentId` 绑定后续调用；`frameId !== 0` 或 document 变了就停止。不要 import `openTemuWorkflowTab`（错误文案是 Temu 的）。需要新开标签时在本文件写同样的接受函数、16s 超时和「标签被关掉或跳转」失败，且 `active: false`，避免抢走正在同传的前台。 |
| `panel.js` | `bindTemuSellerOperationsPanel` | 见第 3 节。 |
| `tests/test_suno_music.mjs` | `tests/test_temu_seller_operations.mjs` | 路由否定用例、`page-state` 在假 DOM 上的读写、面板在 busy / 未授权时不注入。 |

`extension/flows/README.md` 写 `node scripts/run-tests.mjs <平台>/<功能>` 会跑功能目录。当前 `scripts/run-tests.mjs` **只**枚举 `extension/tools/test_*.mjs`，按文件名子串过滤，30s 超时。`suno/music-creation` 匹配不到任何工具测试。功能测试要直接执行：

```sh
node --test extension/flows/suno/music-creation/tests/test_suno_music.mjs
```

注册断言仍放在已有的 `extension/tools/test_workflow_catalog.mjs` 里，那条才会进 `node scripts/run-tests.mjs`。不要把 Suno 测试塞进该脚本的 `SLOW` 集合。

## 3. 面板契约

`panelMarkup()` 只在第一次 `connect()` 时调用（Temu：`if (!panel) connect()`）。

样式：

```js
const css = document.createElement("link");
css.rel = "stylesheet";
css.href = new URL("./panel.css", import.meta.url).href;
document.head.append(css);
```

侧栏是模块页面，`import.meta.url` 指向扩展内的 `panel.js`，CSS 随模块解析，不必改 `index.html` 的 `<link>`。不要在每次打开时再插一条 link。

对话框用 `document.createElement("dialog")`，设 `id="suno-music-dialog"` 和 `aria-labelledby`，`document.body.append`。打开用 `showModal()`。已打开则直接 `return true`。返回工作流：中止进行中的 `AbortController`，`dialog.close()`，再 `onBack?.()`。取消键走 `dialog` 的 `cancel` 事件并 `abort`。关闭钮用文字 `×`（与 `#workflow-catalog-close` 相同）。返回钮可引用已有精灵 `#i-back`（`index.html` 里的 `<symbol id="i-back">`）。不要引用 `#i-close`：精灵表里没有这个 symbol，Temu 面板引用了它但没有对应图形。

`bindSunoMusicPanel` 解构并只依赖这些注入，方便测试替换：

| 契约 | 调用方今天的实现 | Suno 面板怎么用 |
| --- | --- | --- |
| `getTargetTab()` | `pickTargetTab`（`extension/sidepanel/tab-context.js`） | 每次读取/试填前重新取。侧栏模式是本窗口活动标签；独立标签模式是钉住的页或共享页。返回值可能没有 `url`（尚未授予 `tabs`）。URL 变了就丢掉上一次的 `documentId`。 |
| `isAgentBusy()` | `hasAnyBusySession()`（`extension/sidepanel/session-store.js`） | 为真时不调用 `executeScript`，状态行说明聊天正在使用网页。Temu 文案是「当前聊天正在使用网页，请等操作结束后重试。」进行中的第二次点击直接 return。 |
| `getSettings()` | `() => state.settings` | 只交给 `brief-planner.js`。Temu 运营面板的参数对象带了 `getSettings`，但 `bindTemuSellerOperationsPanel` 没有解构它；Suno 需要解构。不要把设置整份写入下载文件。 |
| `downloadText(filename, text, mime)` | `extension/sidepanel/session.js` | 无返回值。用 Blob + `<a download>`。JSON 用 `application/json`，文本提示用 `text/plain`。文件名固定前缀 `suno-music-`。 |
| `onBack()` | `() => openCatalog()` | 仅在空闲时调用。Shopee 在 `working` 时直接 return；Temu 先 abort 再回调。Suno 采用 Temu：先停再回到目录。 |
| `requireHostUrl(url, deps)` | 面板自己 import `extension/lib/optional-permissions.js`，不要由 app 注入 | 在 `navigator.userActivation.isActive` 时带 `{ userGesture: true, force: true }` 申请主机（Temu `read()` 的写法）。运行中再次进入页面时带 `{ tabId, userGesture: true }`。返回 `""` 表示已有权限；非空字符串是拒绝原因，应当作失败展示。不要改 `manifest.json`：`test_optional_permissions.mjs` 与 `test_isolation_hygiene.mjs` 要求 `optional_permissions` 和 `optional_host_permissions` 都是空数组。安装清单里的 `host_permissions` 已含 `<all_urls>`，运行时仍以 `requireHostUrl` 为准。 |

打开函数签名跟分发一致：`async function openSunoMusic(feature, platform)`，校验 `feature.id === "suno-music-create"` 后 `showModal` 并返回 `true`。

建议 app.js 额外传入 `isMediaLive(tabId)`，实现为同传控制器的 `isRunning`。不要从 flow 里 import `extension/sidepanel/compact-player.js`。未传入时至少守住 `isAgentBusy()`。

## 4. 不能打破的测试不变量

### `extension/tools/test_workflow_catalog.mjs`

挂上 Suno 后，这一条**必须同步改预期**，否则失败：

- 平台按钮 `dataset.platform` 的全序列现在是 `shopee`, `temu`, `shein`, `amazon`, `tiktok-shop`, `zhfulfill`。只允许在末尾加上 `suno`。不要把 Suno 插到前面：第一项必须仍是 Shopee（无记录时的默认，以及未知存档 `taobao` 回落到 Shopee）。
- `localStorage` 键保持 `pagelens.workflowPlatformId`。

这些断言不要改语义：

- Temu feature id 顺序：`temu-product-listing`, `temu-product-data`, `temu-campaign-data`, `temu-campaign-draft`, `temu-marketing-data`, `temu-order-data`, `temu-finance-data`, `product-capture`。
- Shopee feature id 顺序：`product-listing`, `campaign-data`, `campaign-draft`, `voucher-data`, `voucher-draft`。点开后 `#shopee-marketing-dialog` 打开，标题和读/试填按钮的 hidden 与表现有的四组用例一致；返回后目录重新打开。
- SHEIN 只有 `shein-product-listing`，图标 src 为 `../flows/icons/shein.png`，handler 收到的 `platform` 是 `"shein"`。
- TikTok 只有 `tiktok-mx-draft`，`skillName` 为 `TikTok 墨西哥商品草稿`，且不会打开 Shopee 营销框。
- `product-capture` 在 temu / amazon / zhfulfill 上把平台 id 传给 `openProductCapture`。
- SHEIN 快捷入口只在 `https://sellerhub.shein.com/...`。`http:`、显式端口、`sellerhub.shein.com.example.org`、`www.shein.com` 的 feature 列表为空。

### `extension/tools/test_product_capture.mjs`

`shortcutsForPage` / `identifyWorkflowPage` 的矩阵保持不变。Suno 分支不得命中这些 URL：

- `https://seller.shopee.cn/portal/marketing` → 五个 Shopee id。
- `https://shopee.sg/product/1/2`、Temu 首页、`agentseller` 编辑页、`agentseller-us` 根路径、Amazon 搜索、`erp.zhfulfill.com/#/catalog`、`javascript:` → 空或 `null`。
- `https://agentseller.temu.com/goods/list` → `temu-product-listing`, `temu-product-data`。
- 活动页 → `temu-campaign-data`, `temu-campaign-draft`。
- 资金账户页 → `temu-finance-data`；提现页 → 空。
- Amazon ASIN、Temu `-g-<id>.html`、智猴 `#/catalog/detail/?id=` → 只有 `product-capture`，且 `sourceUrl` 去掉追踪参数。

商品归一化、图片主机允许列表、`product.json` 导出不因 Suno 改变。

### `extension/tools/test_bombadil_flows.mjs`

这个文件**不**读目录、**不**断言图标文件。它用 `instrumentedFixture('panel')` 启动真实侧栏，要求 `errors` 为空，以及 `ready`、`viewAgrees`、`threadAgrees`、`draftIsLocal`、`paneAgrees`、`mediaAgrees`、`historyMatches`。`app.js` 顶层 import 新的 `panel.js` 时，模块求值不能抛错、不能在 import 时访问尚不存在的节点或调用 `chrome`。DOM 只在 `connect()` 里创建。`npm run test:bombadil:smoke` 会跑这个文件和 `test_settings_navigation`。

### `scripts/run-tests.mjs`

- 只跑 `extension/tools/test_*.mjs`。
- `--quick` 跳过 `SLOW` 里的五个同传/音频文件，与工作流无关。
- `--interpret` 只保留文件名匹配 interpret/dub/voice/audio 等的测试。Suno 文件名不要用这些词，避免被卷进同传子集。
- 单文件超时 30 秒。
- `docs/feature-map.md` 若以后加行：`extension/tools/test_feature_map.mjs` 要求每个相对链接存在，且每个反引号 `#id` 在 `index.html` 里恰好出现一次。动态对话框的 id 不在初始 HTML 里，功能图应引用已有的 `#btn-ptc-flow`，不要写 `#suno-music-dialog`。

## 5. 注入、节奏与同传隔离

同传走 `extension/sidepanel/compact-player.js` 的 offscreen `tabCapture`，不经过 `getTabGate()` 或 `getOriginPacer()`。Agent 循环在 `extension/sidepanel/agent-loop.js` 里对任务标签 `getTabGate().claimTab`，工具经 `wrapTools` 占用 `pagelens-tab-<id>` / `pagelens-focus-<windowId>`。工作流若直接 `executeScript`，会绕过这把锁。现有 Temu/Shopee 用面板里的 `isAgentBusy()` 挡开，Suno 同样做，并再加下面几条。

**先拒绝，再注入**

1. `isAgentBusy()` 为真：不注入、不新建标签、不 `tabs.update`。
2. `isMediaLive(tab.id)` 为真，或该标签就是正在播放的媒体标签：不在该标签上 `executeScript`、不 `reload`、不把它设为 `active`。创作页不是这个标签时，另开 `active: false` 的标签。
3. `getTabGate().getTabOwner(tab.id)` 若已有别的 `sessionId`：停止并提示标签正被会话占用。不要调用 `claimTab`。那是 Agent 租约，默认持有 60 秒（`DEFAULT_HOLD_TIMEOUT_MS`），假 session 会挡住真正的循环。
4. `getTabGate().run()` 的锁由 `lockModeForTool(toolName)` 决定。不传 `toolName` 得到 `tabMode: "none"`，**不会**和 Agent 互斥。不要伪造 `toolName: "fill"` 去借锁。前台点击才用 `runFocus(windowId, { signal }, fn)`，且不要对正在同传的窗口调用（`runFocus` 是窗口级独占，会挡住该窗口的截图和 `switch_tab`）。

**`executeScript`**

对照 `runtime.js` 的 `inject`：

- `target` 首次 `{ tabId, frameIds: [0] }`，之后 `{ tabId, documentIds: [saved] }`。
- 读 DOM、不碰页面全局时用 `world: "ISOLATED"`（Temu）。只有控件不在 DOM 里时才用 `world: "MAIN"`（Shopee 营销、商品提取）。
- `func` 必须是 `page-state.js` 导出的独立函数，参数可结构化克隆。禁止闭包引用面板状态。
- 校验 `frameId === 0`、`documentId` 稳定、`result` 存在。失败就让用户重新读取，不要重试到别的 frame。
- 注入函数在点到不可回读的生成/发布控件前返回，把最后一下留给页面上的按钮。

不要对同传标签调用 `extension/lib/cdp.js` 的 `getCdp()`。`chrome.debugger` 会挂上调试条，空闲才分离（默认 20 秒），并可能和页面里已打开的 DevTools 冲突（`DEBUGGER_BUSY`）。

**`origin-pacer`**

`originGroupOf` 按主机名分组，存在 `chrome.storage.session` 的 `pl.originPacer.state`。Suno 的开页、轮询、试填包在：

```js
await getOriginPacer().run(pageUrl, async () => { /* 一次页面操作 */ }, { signal });
```

默认组：最多 3 个在途、间隔约 600ms。不要传 `kind: "seller"`，除非主机名里真有 `seller`（`sellerHost` 用 `includes("seller")` 切换更紧的限额）。站点正文里出现限流、验证码或登录失效时调用 `recordSignal(pageUrl, detected)`，`detected` 来自 `detectThrottleSignal`。只记录 Suno 主机。不要对视频站调用 `recordSignal` / `run`，否则会把同传无关的源标成 slowed、paused 或 halted。halted 只能用户在侧栏节奏条里 `resume`，工作流不要自己 `reset`。

`pacer.run` 在 halted 或冷却中会抛错。面板把错误写成状态，不要自动重试。

**模型**

`brief-planner.js` 只在用户点击「整理提示」时调用 `completeChat`。这是独立的 HTTPS 请求，不占用媒体标签，也不该包进 Suno 的 origin pacer。模型未就绪时沿用翻译路径的 `model-unavailable`，面板仍可手工编辑预设。
