# 02 · Suno 创作页 UI 与页面协议

范围：`extension/flows/suno/music-creation/page-state.js` 与 `runtime.js` 要遵守的页面拓扑、控件定位、试填回读、确认生成和错误码。方案字段沿用 [03 · AI 音乐总监](03-ai-music-director.md) 的 `SunoBrief`。注入、`documentId`、origin pacer、同传避让沿用 [01 · 工作流架构](01-pagelens-workflow-arch.md)。实机验收沿用 [04 · 测试计划](04-codex-computer-use-test-plan.md)。

本文只规定**用户自己打开的 Suno 标签**上的可见 DOM。不调用 Suno 的私有生成接口，不读取 Cookie、令牌或请求头，不构造媒体 CDN 地址。

> 证据边界：本机对 `help.suno.com` 的直接抓取被拦截，创作页本身又要登录后才渲染表单。下面的路径、英文标签和两步安全边界来自 Suno 公开的 Create / Library / Song 产品说明，以及本仓库 Temu、Shopee 已经在用的试填回读写法。Tailwind / CSS Module 类名会变，**不进入协议**。实现时用假 DOM 锁死可访问名称；实机只在已登录、无人机验证的标签上核对，对不上就改 `SUNO_LABELS` 同义词，不要改安全边界。

## 0. 硬边界

登录门、Cloudflare Turnstile、hCaptcha、reCAPTCHA、整页 “Just a moment…” / “Verify you are human” 验证、以及已经挡住表单的积分墙，只做**只读检测**。发现后立刻返回对应错误码并交给用户。

禁止，测试里出现即失败：

- 点击、聚焦、拖动验证码 iframe 或复选框，向里面注入脚本，读取其文档。
- 刷新、后退、改 Cookie、等验证码自己消失、轮询到挑战节点消失再继续。
- 代填账号、密码、邮箱、短信码，点击 Sign in / Continue with Google·Discord·Apple·Microsoft，打开 Clerk 托管页。
- 点击 Upgrade、定价、购买积分、账单。
- 试填路径点击 `Create`，或在用户没有再次确认时补点第二次 `Create`。
- 用隐藏接口、站点脚本或网络日志代替页面上的作品卡片。

用户在原标签自己处理完后，任务保持暂停。下一轮必须由用户重新点「检测页面」或「试填并回读」。付费提交必须重新确认。

## 1. URL 拓扑与页面状态

允许的创作主机只有精确的 `suno.com` 与 `www.suno.com`。协议必须是 `https:`，默认端口，URL 不得带用户名或密码。`endsWith("suno.com")` 会放过 `suno.com.evil`，禁止。`studio.`、`accounts.`、`clerk.`、`cdn.`、`audiopipe.` 等子域都不是试填目标。

| 页面 | URL | `page` | 自动化 |
| --- | --- | --- | --- |
| 创作 | `https://suno.com/create`，可有查询和片段 | `create` | 唯一允许写入的页面。工作区里的作品卡片也在这里读 |
| 资料库 | `https://suno.com/me` | `library` | 只读。不在试填或轮询时主动跳过来 |
| 曲目 | `https://suno.com/song/<uuid>` | `song` | 只读。uuid 为 8-4-4-4-12 的十六进制。只在用户点「打开」时新开标签 |
| 登录 | `/sign-in`、`/sign-up`、`/login`、`/signup`、`/sso-callback`，以及 `accounts.suno.com`、`clerk.suno.com` 或主机名以 `accounts.` / `clerk.` 开头 | `login` | `LOGIN_REQUIRED`。不跟随跳转去填表 |
| 其它 | 首页、定价、账号、他人主页 | `other` | 不写入。提示回到创作页 |

`/create/`、大小写路径、多出来的尾段（`/create/foo`）都不是创作页。查询参数和片段可以保留，但 `runtime.js` 绑定的是当时的完整 `location.href`。之后 href 或 `documentId` 变了，就是 `TAB_NAVIGATED`，除非新的路径先命中登录规则。

### 1.1 每次进入页面函数的判定顺序

`page-state.js` 首行保持「在页面里执行，不依赖扩展状态」。每个 action 都按这个顺序返回，命中即停，后面的步骤点击数为 0：

1. **地址不合法**（错主机、错协议、带 userinfo、非默认端口、`expectedUrl` 与 `location.href` 不一致）：`TAB_NAVIGATED`。登录路径优先记为 `LOGIN_REQUIRED`。
2. **人机验证**（见 1.3）：`CAPTCHA_REQUIRED`。
3. **登录门**（见 1.2）：`LOGIN_REQUIRED`。
4. **挡住表单的积分墙**（见 1.4，`blocking: true`）：`CREDITS_INSUFFICIENT`。
5. 创作页还是空壳（没有表单、没有登录、没有验证码）：内部码 `loading`。只有这种码允许 `runtime.js` 在约 8 秒内再读。不得拿它等待验证码。
6. 空壳结束仍找不到本次 action 需要的控件：`CREATE_CONTROLS_NOT_FOUND`。

顶层文档之外的 frame 一律不注入。`frameId !== 0` 由 `runtime.js` 当成来源不可信，丢弃 `documentId` 并停止。

### 1.2 登录门，只读

下面任一成立即为登录门。不要对整页正文搜索 “sign in”，歌词里可以出现这些词。

- 当前 URL 已是上表的登录页。
- 可见的 `input[type=password]`，或 Clerk 常见的可见账号输入（`input[name=identifier]`）出现在对话框里。
- 创作控件不存在，且可见按钮或链接的可访问名称是 `Sign in`、`Log in`、`Sign up`，或 `Continue with Google|Discord|Apple|Microsoft`。
- 创作控件还在，但**已打开**的 `dialog` / `[role=dialog]` / `[aria-modal=true]` 里有上述按钮。有模态登录层时不要往背后的表单写。

已登录页的账号菜单、`Sign out` 不是登录门。隐藏模板里的登录按钮（`hidden`、`display:none`、`aria-hidden`、零矩形）忽略。

### 1.3 人机验证，只看当前文档的外层信号

不访问 iframe 的 `contentDocument`。节点必须可见：自身到根都不是 `hidden` / `aria-hidden=true` / `display:none` / `visibility:hidden`，且 `getClientRects().length > 0`。

| `captcha.kind` | 可见信号 |
| --- | --- |
| `turnstile` | `iframe` 的 `src` 含 `challenges.cloudflare.com` 或 `turnstile`；或标题/名称含 Cloudflare 且是挑战框 |
| `hcaptcha` | `iframe.src` 含 `hcaptcha.com` |
| `recaptcha` | `iframe.src` 含 `recaptcha` |
| `interstitial` | 文档标题或全页主文案是 `Just a moment`、`Verify you are human`、`正在进行安全验证`，且创作控件不存在 |
| `unknown` | 可见对话框的标题就是上述验证文案，但 iframe 的 src 还空着 |

`about:blank`、宽高为 0 的预挂 iframe、歌词或样式文本里的 “captcha” 单词，都**不算**。对照夹具必须能通过检测。

返回时带上 `captcha: { detected: true, kind }`。`interactions.captcha`、`interactions.login`、`interactions.create` 都是 0。函数里禁止出现对这些节点的 `click`、`focus`、`submit`。

### 1.4 积分

积分只从顶栏读取：`header` 或 `[role=banner]` 里，可访问名称或自身文本匹配 `/(\d[\d,]*)\s*credits?\b/i` 或 `/积分\s*[:：]?\s*(\d[\d,]*)/u`。不要扫整页，避免把歌词里的数字当成余额。多个命中时取得分最高的那一个（同时匹配 aria-label 优先）。读不到则 `credits.balance = null`，原文放 `credits.raw`。

费用：若 `Create` 按钮的可访问名称里有数字，用那个数；否则面板沿用 03 的保守显示值 **10**（一次通常两首）。这只是展示和提交前比较，不拿它去请求计费接口。

| 情况 | `credits.blocking` | 行为 |
| --- | --- | --- |
| 可见对话框或警告含 `not enough credits`、`insufficient credits`、`out of credits`、`no credits left`、`upgrade to continue/create`、`积分不足`、`积分已用完` | `true` | 立刻 `CREDITS_INSUFFICIENT`。试填也不写。不点升级 |
| `balance` 是数字且小于费用，或费用未知但余额为 0 | 提交为 `true`，试填为 `false` | 检测和试填照常，回读里带余额。「确认生成」禁用 |
| `balance == null` 且没有上面的墙 | `false` | 显示「积分未知」。提交仍要用户确认，不凭空当成 0 |

## 2. `/create` 控件图

Suno 的 Create 是一块创作区加一块当前工作区的作品列表。Simple 用一段自然语言；Custom 把歌词、风格、标题拆开。一次 `Create` 通常生成两首 clip。模型菜单随账号变化，页面上没有的版本不能凭空点出来。

可访问名称的同义词集中在 `SUNO_LABELS`。匹配前折叠空白、去掉首尾星号和冒号，英文大小写不敏感。

### 2.1 模式、纯音乐、模型、创建

| 控件 | 角色 | 可访问名称 | 写入规则 |
| --- | --- | --- | --- |
| Simple / Custom | `tab`、`radio` 或带 `aria-pressed` 的按钮 | `Simple`；`Custom`、`Custom Mode` | 已是目标模式则不点。点完等两次 `requestAnimationFrame` 再找字段，React 会换掉整块表单 |
| Instrumental | `switch` 或 `checkbox` | `Instrumental` | 只在 `aria-checked` / `.checked` 与目标不同时点一次 |
| 模型 | `combobox`、`listbox` 或展开后的 `option` | 菜单按钮上能读到当前版本 | 见 2.4。`modelHint === ''` 时不动 |
| Create | `button` | 全词 `Create` 或 `生成`。排除 `Create playlist`、`Create workspace` 以及名字里带 Custom 的模式开关 | 只有 action `submit` 且 `confirmConsumeCredits === true` 才能点，且只点一次 |

模式控件必须和歌词/描述在同一创作区内，避免点到页头别的 Custom 链接。

### 2.2 Simple

只写 `songDescription` 和 `instrumental`。标题、风格、排除风格、歌词不在此模式出现，不视为缺失。

| Brief 字段 | 控件 | 名称或 placeholder |
| --- | --- | --- |
| `songDescription` | `textarea` 或 `role=textbox` | `Song Description`、`Describe your song`、`Song description` |
| `instrumental` | 上一节的开关 | `Instrumental` |

描述为空是方案问题（03 的 `desc_empty`），页面层仍可试填，但提交要被面板挡住。

### 2.3 Custom

| Brief 字段 | 控件 | 名称或 placeholder | 备注 |
| --- | --- | --- | --- |
| `lyrics` | `textarea` / `role=textbox` | `Lyrics` | 支持单独成行的 `[Verse]`、`[Chorus]`、`[Bridge]`、`[Outro]`，也保留 `[Intro]`、`[Pre-Chorus]` 等 03 白名单。标签是结构，不是要唱出来的词。纯音乐时目标值为空字符串，把残留歌词清掉 |
| `stylePrompt` | `textarea` 或单行 `textbox` | `Styles`、`Style of Music`、`Style` | 逗号分隔的流派、乐器、情绪、BPM。不写艺人姓名 |
| `excludeStyles` | 高级区里的 textbox | `Exclude styles`、`Exclude` | 可选。用户给了非空值才必须找到；没给就跳过 |
| `title` | `input` / `textbox` | `Title`、`Song Title` | 可空，Suno 会自己起名。给了就必须回读一致 |
| `vocalGender` | `radio` 或分段按钮 | 组名 `Vocal Gender`；选项 `Male`、`Female` | `''` 表示不改。纯音乐时跳过，不强行清空页面上的旧值 |
| `weirdness` | `slider` 或 `input[type=range]` | `Weirdness` | 0–100 的整数。`null` 表示不改。读 `aria-valuenow`，没有则读 `value` |
| `styleInfluence` | 同上 | `Style Influence` | 同上 |
| Audio Influence | 同上 | `Audio Influence` | **仅当页面因为上传了参考音频而出现**。当前 `SunoBrief` 没有这个字段，协议只读不写 |

`excludeStyles`、人声和滑块可能折在 `Advanced Options` 或 `More Options` 里。用户确实要写其中某一项、而控件不可见时，只点开这一层披露（`button` 的 `aria-expanded`，或 `summary`）。点开的不是验证码，也不是升级按钮。点开后仍没有，该字段记 `not-on-page`。

### 2.4 模型版本

要认识的可见标签：`v3.5`、`v4`、`v4.5`、`v4.5-all`、`v4.5+`、`v5`。比较时去掉空格并转小写。账号里若出现更新的版本字符串，原样读出，不要当成控件丢失。

选择方式：打开同一个创作区内的模型菜单，点**文本匹配**的 `option` 或 `menuitem`。匹配必须是整段版本名，避免 `v4` 点到 `v4.5`。菜单里没有目标：不动当前选项，该字段 `matched: false`、`reason: "option-not-in-picker"`。`modelHint` 为空则此字段不适用，不拉低通过率。

不维护一份写死的内部模型 id，也不去改页面脚本里的状态。

### 2.5 工作区卡片、资料库、曲目页

创作页右侧或下方是当前工作区的 clip 卡片。轮询只看这里，避免把标签导航走。

一张卡的 id，按这个优先级：

1. 卡片内指向 `/song/<uuid>` 的 `a[href]`（相对或 `https://suno.com/song/<uuid>`）。
2. 没有链接时，可见属性 `data-clip-id` / `data-id`，值必须仍是 uuid。

卡片根节点取包住该链接的 `article`、`[role=listitem]` 或 `[role=row]`。没有这些角色时，取同时包含标题和时长（或进度）的最近块级父节点。

| 读什么 | 怎么读 |
| --- | --- |
| 标题 | 卡片内第一个标题，或链接的可访问名称。不要用整卡 `innerText` |
| 时长 | 文本匹配 `/^\d{1,2}:\d{2}$/`。没有则 `duration: null` |
| 状态 | 见下表。进度条还在、或文案是 generating / creating，就不是完成 |
| 曲目 URL | 只用校验过的 uuid 拼 `https://suno.com/song/<uuid>`。丢弃 `javascript:`、带 userinfo 的 href |
| 音频 URL | 仅当卡片里的 `audio`、`video`、`source` 或带 `download` 的链接已有 `https:` 的 `src` / `currentSrc`。不拼 CDN，不取 `blob:`，不从网络日志捞 |

状态映射：

| 页面文案或结构 | `status` | 终态 |
| --- | --- | --- |
| queued、in queue、submitted、排队 | `queued` | 否 |
| generating、creating、working、生成中，或未完成的 `progressbar` | `generating` | 否 |
| streaming，且音频元素已经有 https 地址 | `streaming` | 否 |
| 有 `m:ss` 时长，且没有进度条、没有失败文案 | `ready` | 是 |
| error、failed、refunded、失败 | `error` | 是 |
| 以上都不是 | `unknown` | 否 |

`/me` 只作为可选的只读刷新，不参与「新 id」差集。曲目页只在用户点开之后单独读：标题、时长、页面上已经存在的音频元素。不在曲目页写任何字段。

## 3. 定位与写入

类名、CSS Module、`nth-child` 不能当主定位。同一名称命中多个可见控件时，取创作区内最深、最靠近对应标题的那一个；仍不止一个就放弃该字段，不要猜。

### 3.1 定位顺序

对每个字段按下面的顺序，找到第一个可见、未 `disabled`、未 `aria-disabled`、不在 `[inert]` 里的节点即停：

1. `aria-label` 与同义词全等。
2. `placeholder` 全等。
3. `<label for>`、`aria-labelledby`、或包裹自身的 `<label>` 的可访问名称。
4. 向前找最近的标题或说明（`h1`–`h6`、`legend`、上一个兄弟文本），距离不超过 4 层父节点，再在该块里找 `role=textbox` / `textarea` / `input`。
5. 开关用 `role=switch` 或 `role=checkbox`，滑块用 `role=slider`，按钮用 `role=button`，页签用 `role=tab`。

创作区根节点：包含模式开关或描述框的最近 `form`、`[role=form]` 或 `section`。找不到根，就还不能写，回到 `loading` 或 `CREATE_CONTROLS_NOT_FOUND`。

### 3.2 React 受控输入

Suno 是 React / Next 应用。直接给 `.value` 赋值改不了 React 状态。`runtime.js` 对 `operateSunoCreate` **一律** `world: "MAIN"`，这样 `_valueTracker` 和原型 setter 都在页面realm。函数仍然不许碰 `fetch`、`XMLHttpRequest`、`document.cookie` 和页面全局状态；唯一允许的页面对象是目标元素上的 `_valueTracker`。

文本域用 `HTMLTextAreaElement`，单行用 `HTMLInputElement`：

```js
const prototype = el instanceof HTMLTextAreaElement
  ? HTMLTextAreaElement.prototype
  : HTMLInputElement.prototype;
const set = Object.getOwnPropertyDescriptor(prototype, "value")?.set;
if (!set) return { ok: false, reason: "setter-missing" };
const previous = el.value;
set.call(el, next);
el._valueTracker?.setValue(previous);
el.dispatchEvent(new InputEvent("input", {
  bubbles: true,
  inputType: "insertReplacementText",
  data: next,
}));
el.dispatchEvent(new Event("change", { bubbles: true }));
```

这与 Shopee 活动试填、优惠券试填的原生 setter 相同，并补上 React 的 value tracker。滑块同样走 `input[type=range]` 的 setter，`data` 用数字字符串。

若歌词框已经变成 `contenteditable`：聚焦后写入 `textContent`，再派发 `input` 与 `change`，回读 `textContent`。不要用剪贴板。两种都不是，该字段 `reason: "unsupported-control"`。

写完 `await Promise.resolve()`，再等两次动画帧。每个字段最多再写一次。第二次回读仍不一致就停在该字段，不做逐字键入。

开关和页签不走 setter，只在状态不符时 `click()` 一次。滑块若不是原生 range，而是只有 `role=slider`：聚焦后用方向键把 `aria-valuenow` 调到目标，步长用 `aria-valuestep` 或 1。超过 40 步还没到，放弃并记 `slider-unreachable`。

### 3.3 回读契约

写入阶段持有的节点在重渲染后作废。回读必须重新走 3.1。

适用字段 = 本模式要写、且 brief 不是「不改」（滑块 `null`、人声 `''`、模型 `''`、没填的排除风格）的那些。纯音乐的歌词适用，期望值是空字符串。`notes` 永远不写入、不计入分母。

每个适用字段返回：

```js
{ key, expected, actual, matched, reason }
```

文本比较：NFC，换行收成 `\n`，每行去掉行尾空白，末尾空白行去掉。滑块和模型按数值或规范化版本名比较。`matched` 为真才算过。

通过率分母是适用字段个数。跳过的可选字段、没要求改的滑块，不进分母。必填控件缺失不能算匹配。

`ok === true` 仅当全部分母匹配，且 `createClicked === false`（试填）或提交动作已经按第 4 节执行。任一适用字段 `matched: false`：`READBACK_MISMATCH`，附上完整 `diffs`。`runtime.js` 看到这个码不得调用 `submit`。

截断：若控件有 `maxLength` 且实际值等于被截断后的期望，`reason: "truncated-to-maxlength"`，仍然是不匹配。面板用页面的 `maxLength` 去收紧 03 的 `SUNO_LIMITS`，不在页面函数里改 brief。

## 4. 两步执行

默认按钮是「试填并回读」。它不消耗积分。「确认生成（消耗积分）」是另一次用户点击，外加面板里的二次确认。整理方案、试填成功、回读成功，都不得自动进入提交。

```
inspect ──► fill ──► readback ──► 停在 Create 前
                         │
           用户再次确认且回读仍有效
                         ▼
                    snapshot ──► submit 一次 ──► poll
```

`page-state.js` 的 `action` 只有：`inspect`、`fill`、`readback`、`snapshot`、`submit`、`poll`。`fill` 内部写完必须自己再读一遍并返回 diffs，但 `runtime.js` 仍把回读当作独立的一次注入，避免写函数「自己证明自己」时复用旧节点。

### 4.1 试填到 Suno

`runtime.js` 的 `trialFill`：

1. 遵守 01 的忙闲检查：聊天占用网页、同传标签、别的 session 持有标签时，不注入、不 `tabs.update`、不把标签设为 `active`。
2. `requireHostUrl`。被拒绝就停，权限文案原样给面板。
3. 没有创作标签时，`chrome.tabs.create({ url: "https://suno.com/create", active: false })`，16 秒内等它加载。已有则复用，不新开。
4. `getOriginPacer().run(url, ...)` 包住每一次注入。验证码、登录、积分墙出现时 `recordSignal` 只记 Suno 主机，然后停。pacer 抛错不自动重试。
5. `inspect`。处理第 5 节的码。`loading` 最多等到 8 秒。
6. `fill`：切模式，写适用字段。此动作的实现里不能查询名为 Create 的按钮来点击它。
7. 独立 `readback`。把 `diffs`、`matched`、`applicable`、余额和当前模型交给面板。
8. 返回。`createClicked` 必须为 `false`。不调用 `snapshot`、`submit`、`poll`。

试填不要求工作区是空的。它不比较作品 id。

### 4.2 确认生成

面板条件与 03 一致：最近一次试填全匹配、此后 brief 没改、没有验证码、不是 `busy`、余额足够或未知。按钮先打开确认框，写明「将消耗约 N 积分（通常两首）、当前余额、回读是否通过」。用户取消则什么都不注入。

`runtime.js` 的 `confirmGenerate` 在同一次用户手势里：

1. 再跑门禁 `inspect`。任一暂停码出现，Create 点击数为 0。
2. 再跑 `readback`。不是全匹配则停，即使上一次是匹配的。
3. `snapshot`，记下已有 uuid 集合。
4. `submit`。页面函数在点击前最后再扫一次验证码和积分墙；通过后才 `click()` 创作区内那一个 Create。`interactions.create` 变为 1，`submitted` 仍要等轮询看到新卡才有意义，但 `createClicked: true` 必须如实返回。
5. 点击后、函数返回前，立刻再扫验证码和积分/错误提示。出现则返回对应码，**不再次点击**，也不开始把「等验证码消失」当作轮询。
6. 没有门禁才 `poll`。

### 4.3 轮询作品列表

只对 `snapshot` 里没有的 uuid 做差集。旧卡状态变化不算本次生成。

- 第一次约 2 秒，之后每 5 秒。截止 5 分钟。间隔由调用方的 `AbortSignal` 和 pacer 控制，不在页面函数里 `setInterval`。
- 每次 `poll` 都是一次新的 `executeScript`，开头仍跑第 1 节的门禁。中途出现验证码或登录，立刻停，已看到的新卡照实带回。
- 新卡全部到达 `ready` 或 `error` 即停。
- 到点还有非终态，或一张新卡都没有：`GENERATION_TIMEOUT`。不补点 Create。
- 面板关闭或信号 abort：停止后续注入，不另造错误码。

每张新卡给面板：`id`、`title`、`duration`、`status`、`songUrl`、`audioUrl`（没有就是 `null`）。一次点击对应的多张卡都算「本次」。

用户操作，全部再确认一次 URL 合法之后才做：

| 操作 | 行为 |
| --- | --- |
| 打开 | `chrome.tabs.create` 打开拼好的 `https://suno.com/song/<uuid>`，`active: false` 与否跟当前是否在同传有关；同传时不要激活 |
| 下载 | 仅当 `audioUrl` 是 https，且用户点了这一行。走现有 `chrome.downloads`。文件名用洗过的标题加 id 前 6 位。不自动下 |
| 复制元数据 | 标题、时长、曲目 URL、状态、模型。不含 Cookie、不含音频地址的查询凭据。音频地址可以随「复制元数据」给出，因为用户点了复制，但不要写进 `chrome.storage` |

音频地址可能过期。持久化只留 `{ id, title, createdAt }`，与 03 一致。

## 5. 错误码与 `runtime.js`

页面函数不抛这些业务错，只返回 `{ ok: false, code, error, ... }`。`error` 用中文，给面板状态行。`runtime.js` 不把它们翻译成另一次页面操作。

| 码 | 页面函数 | `runtime.js` | 面板 |
| --- | --- | --- | --- |
| `LOGIN_REQUIRED` | 第 1.2 节命中即返回。登录点击、账号输入为 0 | 不打开登录页，不跟随 OAuth，不重试注入 | 保留方案。文案：「请在原来的 Suno 标签登录。PageLens 不会代填账号。」写和提交都禁用，直到用户重新检测 |
| `CAPTCHA_REQUIRED` | 第 1.3 节。挑战节点零交互 | 不刷新、不等待、不第二次注入去探挑战是否还在。若发生在 Create 已经点过之后，保留 `createClicked: true` 并不再点 | 红色 `role=alert`：「Suno 要求人机验证，请在 Suno 标签里自己完成。PageLens 不会自动通过验证。」 |
| `CREDITS_INSUFFICIENT` | 积分墙，或提交前余额不够。升级按钮零点击 | 提交路径直接返回。试填只在 `blocking` 时中止；单纯余额偏低仍允许试填 | 余额数字变红。墙出现时整次自动执行停止；只是数字不够时禁用「确认生成」 |
| `CREATE_CONTROLS_NOT_FOUND` | 创作区或本次必填控件找不到。还没定位到创作区之前，一个字段都不写 | 不对第二个 frame 重试。空壳用过的 `loading` 等待不能再用在这个码上 | 列出缺的字段名，建议用户把创作页滚到表单可见后重新检测 |
| `READBACK_MISMATCH` | `diffs` 里每一项都有期望值和实际值 | 停止，不 `submit`。不自动再填第三轮 | 显示 `matched/applicable`。不一致的行展示页面实际值 |
| `GENERATION_TIMEOUT` | 最后一帧卡片照实返回 | 清掉轮询。Create 次数保持 1 | 显示已见到的卡和「仍未完成」。提供回到方案，不提供自动重试按钮 |
| `TAB_NAVIGATED` | `expectedUrl`、主机或路径不符合；轮询中离开 `/create` 也是 | 丢掉 `documentId`。不把新页面当成创作页继续写。已收集的新卡保留在返回值里 | 「Suno 标签已离开创作页，已停止。」用户回到原页后自己重新开始 |

另外两个内部码，不要当成上面七个之一显示成失败终态：

| 码 | 含义 | runtime |
| --- | --- | --- |
| `loading` | 创作页空壳，且没有登录、验证码、积分墙 | 最多约 8 秒，间隔约 250 毫秒。超时再变成 `CREATE_CONTROLS_NOT_FOUND` |
| `unsupported-action` | action 不在白名单，或 `submit` 没带 `confirmConsumeCredits: true` | 当成调用错误停掉。页面函数必须忽略这次的点击 |

`submit` 缺少确认旗标时，即使按钮找得到，也返回 `unsupported-action`，并且 `createClicked: false`。这是页面侧的第二道闸，防止面板误把试填参数传到提交。

`runtime.js` 每次注入沿用 Shopee `marketing-runtime.js`：`world: "MAIN"`，先 `frameIds: [0]`，之后 `documentIds: [已保存]`。结果必须 `frameId === 0`、`documentId` 不变、`result` 存在。否则当成来源不可信，映射为 `TAB_NAVIGATED`，不要换 frame 再试。

注入参数只能是可结构化克隆的普通对象：`expectedUrl`、`action`、`brief`、`snapshotIds`、`confirmConsumeCredits`。禁止把面板闭包、设置或模型密钥传进页面。

建议返回形状：

```js
{
  ok: false,
  code: "READBACK_MISMATCH",
  error: "有 1 项与方案不一致，已停在生成之前。",
  action: "readback",
  url: "https://suno.com/create",
  page: "create",
  loggedIn: true,
  captcha: { detected: false, kind: null },
  credits: { balance: 50, raw: "50 credits", blocking: false, cost: 10 },
  mode: "custom",
  model: "v4.5",
  fields: [],
  diffs: [{ key: "title", expected: "雨停之前", actual: "", matched: false, reason: "empty" }],
  matched: 6,
  applicable: 7,
  snapshotIds: [],
  clips: [],
  createClicked: false,
  interactions: { login: 0, captcha: 0, create: 0, upgrade: 0 }
}
```

成功的试填把 `ok` 设为 `true`，`code` 设为 `"OK"`，`createClicked` 仍为 `false`。成功的提交在全部新卡终态后 `ok: true`，`clips` 非空；部分失败卡用各卡自己的 `status: "error"` 表示，整次仍 `ok: true`，好让面板列出失败原因，而不是再点一次 Create。

## 6. 给实现的假 DOM

`tests/test_suno_music.mjs` 用 JSDOM 盖这些节点即可锁协议，不必连真站。类名可以随便写，断言只看可访问名称和返回码。

- 创作区：Custom / Simple 两个 `role=tab`，Instrumental `role=switch`，Lyrics 与 Style of Music 两个 `textarea`，Title `input`，Advanced Options 按钮包住 Exclude styles、Vocal Gender、两个 `role=slider`。
- Create 按钮默认存在。试填用例断言它的 `click` 监听次数为 0。
- 另造：只有登录对话框、只有可见 Turnstile iframe、iframe 隐藏、正文里有 “sign in” 单词、余额为 0、积分不足对话框、写后 React 把 value 设回旧值、提交后卡片列表多两个 `/song/<uuid>`。
- 隐藏 iframe 与正文单词必须得到 `OK` 路径上的 inspect，而不是 `CAPTCHA_REQUIRED` / `LOGIN_REQUIRED`。
- 写后值被还原必须是 `READBACK_MISMATCH`，且 Create 次数为 0。

实机（04 的第 6 步）只在门禁没出现时做试填。验证码若自然出现，记录后立刻停，不把它当成待清除的障碍。
