# 把 fork 的 COSE 接进 PageLens

状态：2026-12-02 按「装一个包就有全部功能」改过结论。产品代码未改。分支 `research/cose-internal-integration`。功能地图第 48 行（对话或文稿目录 inbox → 公众号草稿 / 多平台发布）的入口和约定都还没动，所以这轮不改 `docs/feature-map.md`。

调研来自三路只读 Agent，加上这一轮对两边 manifest、service worker 和 offscreen 的核对。

## 结论

装一个 PageLens 包就带上多平台填草稿。用户看到的还是工具 `cose_publish` 和 `cose_accounts`。发布引擎的字节在这一个扩展里，由 PageLens 的 service worker 直接调用。

Chrome 里一个 CRX 就是一个扩展 ID。把两个扩展打进同一个 zip，安装时仍是两个扩展，达不到「装一次」。扩展互调（`COSE_PUBLISH`）因此从主路径降为过渡。商店版 COSE、解压 fork 的 ID 白名单都不再是安装前提。

COSE 仓库继续拥有选择器和平台脚本。Vite 打出一个库模块，PageLens 构建时放进扩展目录，`sw.js` 用相对路径 import。库的入口只导出填稿、查状态、平台目录、登录检查。`background.js` 顶层会注册 `onMessage`、`onMessageExternal`、`onInstalled`、`onStartup` 和标签监听，整文件 import 进 PageLens 会把第二套监听装进同一个 worker。

网页里的 `window.$cose.addTask` 不再作为发布成功路径。登录检查走引擎里已有的 `checkAllPlatforms`，不再依赖页面上的 `$cose.getAccounts`。

确认仍在调用引擎之前。默认 `mode=draft`。一次批准只覆盖填草稿。知乎、B 站、小红书、抖音上真的点发布，等 Inbox 那道题有答案再做，并且是另一次确认。

## 今天实际在发生什么

功能地图写的是：明确要求发布时，把 Markdown 同步到公众号、知乎等平台草稿，填写后停在编辑器，发布先确认。

代码有两条路，语义不一致。

| 路径 | 位置 | 实际行为 |
| --- | --- | --- |
| 对话工具 `cose_publish` | `extension/lib/agent/companions.js` 的 `cosePublish` | 在当前页主世界找 `window.$cose`，调 `addTask`。`post.content` 和 `post.markdown` 都是同一段 Markdown。`onComplete` 只要回调就当成 `{ok:true}`，平台失败也算成功。不传 `skipPublish`。 |
| 文稿脚本 | `tools/doocs-publish.mjs` | 不调 `addTask`。经 agent-inbox 的 `bridge_call` 去点 Doocs 页面上的 COSE 对话框。默认 dry-run，`--confirm` 才真点。 |
| 登录探测 | 同 `companions.js` 的 `coseGetAccounts` | `$cose.getAccounts()`，映射 uid/type、标题、是否登录。 |

`list_companion_extensions` 和提示词里「Chrome 不允许扩展互调」对这个 fork 不成立。COSE 用 `chrome.runtime.onMessageExternal`，manifest 里没有 `externally_connectable`。未声明时，别的扩展可以 `sendMessage`，网页不行。鉴权只看调用方扩展 ID 白名单。

商店版 COSE ID `ilhikcdphhpjofhlnbojifbihhfmmhfk` 写在 `COMPANIONS` 里，从未用于 `sendMessage`。商店包没有 `external-api.js`。解压 fork 的 manifest 没有 `key`，扩展 ID 随加载路径变，也不是商店 ID。

`addTask` 对需要微信 HTML 的平台会在当前页点复制按钮并读剪贴板 `text/html`。失败则 `wechatHtml` 为空，正文退回原始内容。知乎、B 站、小红书、抖音在这条路上可能真的点发布。工具文案写的「草稿」盖不住这件事。

Inbox 动作 `cose_publish` 复用同一个 `cosePublish`。信任等级是 `publish`，不可逆项 `publish_send`，与参数无关。有人在场要确认且不能记住；无人值守进批准队列。`skipIrreversible` 是唯一豁免，审计记 `optOut`。无 token 的 inbox 是 60 秒确认窗，不进队列。有 token 需要 `page:act`，别名 `inbox.cose_publish`。按钮文案「发表 / 发布 / 发送」命中不可逆；「保存草稿」不命中。`wechat_fill_draft` 映射到粘贴，并注明没有点发表。

`pickCoseTab` 只接受 https 白名单标签，所以 `http://localhost:8080` 的 Doocs 不能当 inbox 的 cose 标签，尽管 localhost 在 bridge 白名单里。

## Fork 提供的接口

仓库：`https://github.com/magele758/cose.git`，分支 `main`，HEAD `1fd3b5a`（diagnostics、抖音音乐、小红书）。许可证文件是 Apache-2.0（README 徽章写成 MIT，以文件为准）。相对上游 doocs/cose（以 `1538af5` 为界）多出外部 API、诊断、微信草稿、B 站 Tiptap、知乎/B 站点发布、抖音、小红书。

外部消息（`apps/extension/src/external-api.js`，`background.js` 约 569–603 行接入），API 版本 1：

| type | 作用 |
| --- | --- |
| `COSE_PING` | 存活 |
| `COSE_GET_PLATFORMS` | 静态目录：id、name、title、autoPublish、draftOnly、usesWechatHtml |
| `COSE_PUBLISH` | 入队填充 |
| `COSE_STATUS` | 查任务 |
| `COSE_GET_DIAGNOSTICS` | 诊断 |

默认允许的调用方：`EXTERNAL_ALLOWED_IDS = ['anpjolmpgjncncpocenkchhpkefopjne']`（PageLens 解压稳定 ID）。存储键 `allowedExtensionIds` 若是数组，会整表替换默认值；空数组等于全部拒绝。不要在 COSE manifest 里声明 `externally_connectable.ids`，否则这套存储白名单的设计会失效。

`COSE_PUBLISH` 要求非空 `title`，以及 `html` 或 `wechatHtml` 至少一个。只有 markdown 会被拒绝。可选 `markdown`、`author`、`desc`、`thumb`。`platforms` 必须是已知 id。`mode` 默认 `draft`，只接受 `draft` | `publish`。`skipPublish = mode !== 'publish'`。体积上限约 5MB 字符。

会真的点发布的只有知乎、B 站、小红书、抖音，而且仅当 `mode=publish`。微信永远只存草稿。外部接口不读剪贴板，也不依赖 md.doocs.org。

任务全局串行，单平台超时 5 分钟，最多留 20 条，存在 session storage（否则 local）。Service worker 被杀掉标 `interrupted`，不续跑。`published === true` 只在成功且 `result.published === true` 时成立；知乎可以成功但 `published` 为 false。

没有登录状态消息。登录仍走 `$cose.getAccounts` → 内部 `CHECK_PLATFORM_STATUS`。

填充发生在 COSE 的 service worker：开标签、`scripting.executeScript`（MAIN）、标签组、Cookie、带登录态的 offscreen 抓取。微信摘要和抖音音乐需要 `chrome.debugger`。千帆 / 微博 / sspai 用 declarativeNetRequest。`host_permissions` 是站点列表。同步用的是用户已经登录的 Chrome profile。同步标签留在一个标签组里。

规模（不含 dist、node_modules、测试）：约 1.9 万行 JS。`platforms` 约 1.04 万行、31 个平台（微信约 3200，抖音约 2000，小红书约 2000）。扩展源码约 6400 行。构建后的 background 包约 500KB。PageLens 的 `sw.js` 是原生 ESM、没有 Vite，不能直接 `import '@cose/core'`。若把源码搬进来，Apache-2.0 第 4 节要求带上声明；仓库里没有 NOTICE。

需要微信 HTML 的平台：微信、百家号、网易号、Medium、少数派、B 站、微博、小红书、头条、搜狐、抖音。PageLens 里 `marked` 产出的 HTML 没有微信内联样式，不能直接当 `wechatHtml`。`tools/doocs-publish.mjs` 留到有等价的 `wechatHtml` 来源再退役。

## 一个安装包里装什么

| 放进 PageLens | 留在 COSE 仓库，随构建产物进来 | 不放进 PageLens |
| --- | --- | --- |
| 工具 `cose_publish`、`cose_accounts`，确认和任务状态 | `packages/core` 的平台填充、`external-api.js` 里的入队和状态语义 | 全站 `content_scripts`（`http://*/*`、`https://*/*` 注入 `$cose`） |
| `declarativeNetRequest` 权限。规则仍是动态的，manifest 里不加静态 `rule_resources` | Vite 库包。PageLens `sw.js` 是原生 ESM，不能 `import '@cose/core'` | COSE 弹窗，以及它打开 md.doocs.org 的那条 UI |
| 和录音、同传共用的那一个 offscreen 文档 | `offscreen.html` 里带登录态的 fetch（`DOM_SCRAPING`）要并进这个文档 | 第二个扩展 ID、`onMessageExternal` 白名单 |

填充已经在 COSE 的 service worker 里用 `chrome.scripting.executeScript({ func })` 完成，函数来自 `@cose/core`。`bundles/platforms/*.js` 和 `inject.js` 服务于页面上的 `$cose`，主路径用不到。

PageLens 已有 `debugger`、`cookies`、`scripting`、`tabGroups`、`clipboardRead`、`offscreen`、`storage`、`activeTab`，以及 `<all_urls>`。要新加的权限是 `declarativeNetRequest`（千帆登录跳转、微博、少数派的动态规则）。

分发构建产物仍是 Apache-2.0 的衍生作品。包里带上许可证和来源声明。README 徽章写成 MIT，以仓库里的 LICENSE 为准。

模型只保留一条成功路径：工具调用引擎的入队，再用任务号看状态。入队成功只表示任务被收下。每个平台的成功、`published`、`interrupted` 分开给用户看。

用户机器上若仍装着独立的 COSE，两个扩展会抢同一个编辑器标签。PageLens 不依赖它。实现时探测到已安装就提示关掉，避免两套脚本同时填。

## 三条方案（约束变了之后）

| | 谁拥有什么 | 现在的位置 |
| --- | --- | --- |
| 一个包，当前结论 | PageLens 拥有确认、正文、任务号、状态。引擎在同一个 service worker 里填编辑器 | 按「装一个包」做 |
| 扩展互调 | 同上，传输是 `sendMessage` 到第二个 COSE | 装两个扩展才能用，不再当主路径 |
| 手抄选择器 | 把约 1 万行平台文件贴进 PageLens 源码树 | 会和 COSE 仓库分叉。用 Vite 产物，选择器只在 COSE 改 |

一次批准只覆盖「填草稿」或「真的点发布」其中一件。在你拍板之前，实现默认 `mode=draft`。

## 建议的第一刀

工具名保持 `cose_publish`，信任表和 inbox 别名不用改名。

1. 在 COSE 增加库入口：导出填稿、状态、平台目录、`checkAllPlatforms`。这个入口不注册 `onMessage` / `onMessageExternal`。
2. Vite 打出 ESM，PageLens 构建拷进扩展目录，`sw.js` 相对路径引入。
3. `cose_publish` 在现有确认之后调用它。默认 `mode=draft`。任务号、按平台结果、`interrupted` 照外部 API 已有语义。
4. `cose_accounts` 改为调用 `checkAllPlatforms`。
5. manifest 增加 `declarativeNetRequest`。动态规则随引擎代码走。
6. 把 COSE 的 offscreen fetch 并进 `extension/lib/offscreen-doc.js` 管的那一个文档。创建时带上 `USER_MEDIA`、`AUDIO_PLAYBACK`、`DOM_SCRAPING`。COSE 现在的 `ensureOffscreen` 会在没有文档时新建 `offscreen.html`；PageLens 在文档不是 `offscreen/audio.html` 时会空等约 3 秒再失败。两边不能各建各的。
7. 改掉提示词和 `list_companion_extensions` 里「扩展不能互调」的说法。伴侣列表里的商店 COSE 不再是这条工具的前提。
8. `page:act` 这个 scope 名字现在的含义是主世界注入。引擎在 worker 里跑之后，名字会误导，实现时单独记一笔，这轮先不改权限表。
9. `pickCoseTab` 的 https 限制不再是这条路径的前提。
10. 出站 `KNOWN_PLATFORMS` 大约只列了 10 个站。COSE 多出来的站在补进名单或明确拒绝之前，出站会拒绝。
11. `debugger.attach` 在同一个扩展里也要加锁（微信摘要、抖音音乐，以及 PageLens 自己的调试用途）。失败要报出来。

不改 `extension/tools/test_voice_contract.mjs`。不把下面这些断言改成「让新设计通过」：

- `test_companions.mjs`：`$cose` 不在则 cose 为 false。它不断言 `coseGetAccounts` / `cosePublish` 的新语义。
- `test_hitl.mjs`：`cose_publish` 是特权。
- `test_agent_inbox.mjs`：需要确认、未确认、缺 `page:act`、token 进队列且最多一次探测、确认后执行一次、再次投递重新排队、`skipIrreversible` 记 optOut、无 token 不进队列。粘贴和 `wechat_fill_draft` 的确认保持原样。
- `test_agent_delegate.mjs`：不可逆进批准队列；数据里带的指令不能放宽胶囊；token 的 `skipIrreversible` 与批准。
- `test_trust_decision.mjs`、`test_trust_capsule.mjs`、`test_trust_egress.mjs`、`test_bridge_trust_guard.mjs`（「发表」命中，「保存草稿」不命中）、`test_delegate_panel.mjs`。
- `test_feature_map.mjs` 的 `#id` 唯一。入口真的变了再改地图。

## 会踩错的三件事

1. `addTask` 和外部 API 的发布语义不同：是否跳过点击、正文来自剪贴板还是调用方传入的 html、回调 `ok:true` 还是按平台状态。两条同时当成功路径，模型会对同一篇文章做两次不同的事。进包之后只留引擎这条，语义沿用外部 API：调用方传入 html，`mode=draft` 时 `skipPublish`。
2. 整份 `background.js` 当库 import。它在顶层注册监听，还会自己 `createDocument('offscreen.html')`。一个扩展只有一个 service worker、一个 offscreen 文档。要抽库入口，并把 fetch 并进 PageLens 已有的音频文档。
3. 任务仍是全局串行，单平台 5 分钟，service worker 被杀掉标 `interrupted`，最多留 20 条。用的是用户已经登录的 Cookie，同步标签留在一个标签组里。抖音音乐和微信摘要要 `debugger`。分发构建产物要带 Apache-2.0 声明。PageLens 的 `host_permissions` 已是 `<all_urls>`，不再受 COSE 那份站点列表限制。

## 为什么不再走第二个扩展

「装一个包」已经成立。扩展互调还要用户另装 COSE，并维护解压扩展 ID 白名单。商店包没有 `external-api.js`。这些都不满足一次安装。

同一篇稿若外部 API 和 `addTask` 的填充结果量出来不一致，先改 COSE 的库，再重新构建进 PageLens。选择器不在 PageLens 里手改。

微信内联 HTML 仍要 Doocs 的复制按钮，只说明 PageLens 还不能独自产出公众号正文。`tools/doocs-publish.mjs` 留到有等价的 `wechatHtml` 来源再退役。这不把 `addTask` 请回主路径。

## 还没在浏览器里核实

- 库入口抽出来之后，Vite 产物能否在 PageLens 的原生 ESM service worker 里加载。这轮只核对了源码入口和监听注册，没有跑构建。
- `skipPublish` 在知乎、小红书、抖音处理函数里的读取点。外部 API 总会在交给 `syncToPlatform` 的 content 上带 `skipPublish`。B 站在 `background.js` 里有一处读取。平台文件里是否再读一遍，不影响「默认 draft、真发布单独批准」这条建议。
- 本机 PageLens 解压 ID 与 `sendMessage` 是否互通。引擎进同一个 worker 之后，这条不再是安装前提。

## 待你决定

工具能不能使用 `mode=publish`，从而在知乎、B 站、小红书、抖音上真的点击发布。其余平台即使在 publish 模式下也不会自动点。决定之前，实现保持只填草稿，并且一次「批准 cose_publish」不能同时授权那一次点击。
