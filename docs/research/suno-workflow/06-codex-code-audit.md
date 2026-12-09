# Suno 音乐创作独立代码审查

**VERDICT: FIX_REQUIRED**  
**P0 0 项 · P1 9 项 · P2 9 项**

优先修复扣积分的提交路径。当前实现可能在用户回读之后提交改过的表单、接受另一份页面文档上的回执，或在点击结果未知时重新开放同一次确认。接着修复滑块假回读、人工交接和标签互斥，再核对付费作品是否正确归属并完整入列。

审查对象为 `run-2361d369d629` / `att-6550e4971cb9` 的工作区源码。简报给出的基线为 `34b2e0ba05ec230fd4a8251ccbd7b36d8bf52406`，目标为 `HEAD`。本次按要求读取工作区文件，未运行 Git 命令、未读取前序审查报告，也未操作 Suno 账户或消耗积分。下文复现使用内存 DOM、受控 Chrome API 替身或源码推演。

## P1

### P1-01 · 最后一次回读和点击之间仍可修改表单，确认金额也可能偏低

**位置** [runtime.js:645](../../../extension/flows/suno/music-creation/runtime.js#L645)、[runtime.js:658](../../../extension/flows/suno/music-creation/runtime.js#L658)、[page-state.js:1383](../../../extension/flows/suno/music-creation/page-state.js#L1383)、[page-state.js:1516](../../../extension/flows/suno/music-creation/page-state.js#L1516)、[panel.js:670](../../../extension/flows/suno/music-creation/panel.js#L670)。

**复现** 离线端到端验证中，先试填风格 `ambient` 并确认，再在 `snapshot` 与 `submit` 之间把页面风格改成 `manual edit`。替身 Create 记录了改后的值，返回 `createClicked: true`。另一个夹具中的 Create 标明 20 积分，`inspect` 返回 20，`readback` 因跳过 Create 查询而返回 10。面板优先显示回读里的金额。最终提交只检查余额是否足够，余额足够就可用高于面板所示的价格点击。

**修复** 固定用户确认的规范化方案和当时展示的积分金额。在同一次 `submit` 注入中重新识别创作表单、回读全部字段并检查当前费用，接着同步点击唯一的 Create。字段、费用或页面有变化时退出，要求重新回读或确认金额。

### P1-02 · 同 URL 刷新后，试填回执能在另一份文档上被接受

**位置** [panel.js:193](../../../extension/flows/suno/music-creation/panel.js#L193)、[panel.js:331](../../../extension/flows/suno/music-creation/panel.js#L331)、[runtime.js:348](../../../extension/flows/suno/music-creation/runtime.js#L348)、[runtime.js:642](../../../extension/flows/suno/music-creation/runtime.js#L642)。

**复现** 用不含 `documentId` 的目标完成文档 A 上的试填。按原 URL 刷新，令文档 B 恢复相同的表单值，再确认。离线验证中回执上的文档为 A，第一次检查仍以 frame 定位，随后注入改用 B 并在 B 上点击。面板交给确认函数的目标覆盖了回执的 `tabId` 和 URL，但没传回执里的文档 ID。运行时只在双方都提供文档 ID 时检查一致性。

**修复** 将回执绑定完整的 `tabId`、URL、`documentId` 和方案指纹。确认阶段的首次检查也必须按回执文档注入。缺少文档、文档已销毁、文档不匹配时，返回回执过期并要求新一轮试填。

### P1-03 · 点击已经发出时取消，运行时可能丢弃回执并允许再次扣积分

**位置** [runtime.js:212](../../../extension/flows/suno/music-creation/runtime.js#L212)、[runtime.js:638](../../../extension/flows/suno/music-creation/runtime.js#L638)、[runtime.js:663](../../../extension/flows/suno/music-creation/runtime.js#L663)、[panel.js:165](../../../extension/flows/suno/music-creation/panel.js#L165)、[panel.js:338](../../../extension/flows/suno/music-creation/panel.js#L338)、[panel.js:948](../../../extension/flows/suno/music-creation/panel.js#L948)。

**复现** 注入中的替身 Create 先记录一次点击，在 Chrome API 返回前停止操作。注入完成后 `execute` 因 signal 已取消而抛出，消费回执的代码无法执行。面板取消工作后仍保留 `st.trial`，同一回执可以再次确认。运行时替身记录了两次点击，面板夹具也复现了停止后确认按钮重新可用。Chrome 刷新、路由跳转或调用异常导致提交结果丢失时，也需要区分未点击与结果未知。

**修复** 发出付费注入前预留并锁住回执，将提交中的状态与可随时取消的轮询分开。只有明确证明没有发出点击时才释放。点击结果未知时保留待核对状态，并提供刷新入口。共享标签的侧栏实例需共用提交锁，避免各实例分别持有可点击回执。

### P1-04 · 自定义滑块可以在应用状态未改变时通过独立回读

**位置** [page-state.js:638](../../../extension/flows/suno/music-creation/page-state.js#L638)、[page-state.js:808](../../../extension/flows/suno/music-creation/page-state.js#L808)、[page-state.js:1005](../../../extension/flows/suno/music-creation/page-state.js#L1005)。

**复现** 在自定义模式夹具放入初始值 20 的 `[role=slider]`，对应应用状态忽略合成键盘事件。试填 30 时，代码直接把 `aria-valuenow` 写成 30，随后又用同一属性作回读。离线执行中 `fill` 和单独的 `readback` 都返回 `OK`，应用状态仍是 20。

**修复** 自定义滑块通过站点组件实际接受的交互改变状态，再从组件渲染后的值读取。移除写回 `aria-valuenow` 的兜底。无法验证组件接受变更时，返回不支持或不匹配。原生 range 继续用原型 setter 并验证组件提交后的值。

### P1-05 · 试填期间弹出人工验证或登录时，后续写入仍会继续

**位置** [page-state.js:285](../../../extension/flows/suno/music-creation/page-state.js#L285)、[page-state.js:783](../../../extension/flows/suno/music-creation/page-state.js#L783)、[page-state.js:951](../../../extension/flows/suno/music-creation/page-state.js#L951)、[page-state.js:1224](../../../extension/flows/suno/music-creation/page-state.js#L1224)、[page-state.js:1479](../../../extension/flows/suno/music-creation/page-state.js#L1479)。

**复现** 让 Styles 的首次 `input` 后出现可见的登录对话框，同时保留工作区。离线夹具中，Title 随后收到一次写入，只有整段 `applyPlan` 返回之后，外层才报告 `LOGIN_REQUIRED`。夹具中的登录按钮点击数为 0。相同的检查间隔也存在于其他人工交接状态。文本和滑块写入还缺少统一的目标控件拒绝检查。

**修复** 每次可触发页面变更的等待后，以及下一次点击、聚焦、setter 或事件分派前，重新校验当前 URL、人工交接状态和目标属于当前创作工作区。将受保护控件判定用于全部写入入口。交接一旦触发，立即返回并禁止剩余写入。

### P1-06 · 标签在 Origin Pacer 等待期间被同传或 Agent 占用，页面注入仍会执行

**位置** [app.js:561](../../../extension/sidepanel/app.js#L561)、[runtime.js:167](../../../extension/flows/suno/music-creation/runtime.js#L167)、[runtime.js:249](../../../extension/flows/suno/music-creation/runtime.js#L249)、[runtime.js:274](../../../extension/flows/suno/music-creation/runtime.js#L274)、[origin-pacer.js:610](../../../extension/lib/agent/origin-pacer.js#L610)。

**复现** 令标签在调用开始时空闲，在 pacer 放行前把 `isMediaLive(tabId)` 从 false 改为 true。替身验证记录了原本应被拦住的一次注入和 `OK`。检查只发生在 `tabs.get` 和 pacer 等待之前，付费提交也经过同一个入口。

**修复** 在 pacer 实际执行回调时重新核对标签及占用。在会引起页面变更的调用中与其他页面操作者共享同一标签锁；同传与工作流的互斥也应在共享的标签状态上落实。轮询遇到已占用应交还控制并保留已见作品。

### P1-07 · 手动完成人机验证后，「检测页面」仍被已停机的 Pacer 拦截

**位置** [panel.js:29](../../../extension/flows/suno/music-creation/panel.js#L29)、[runtime.js:144](../../../extension/flows/suno/music-creation/runtime.js#L144)、[runtime.js:274](../../../extension/flows/suno/music-creation/runtime.js#L274)、[origin-pacer.js:648](../../../extension/lib/agent/origin-pacer.js#L648)、[origin-pacer-bar.js:202](../../../extension/sidepanel/origin-pacer-bar.js#L202)。

**复现** 使用真实的本地 pacer 状态机和模拟页面。首次检查返回 `CAPTCHA_REQUIRED`，随后清除夹具的验证状态并再次检查。第二次直接返回 `ORIGIN_HALTED`，总共只做了一次注入。创作面板仍提示验证完点「检测页面」。登录墙也会记录 halt，公用状态条另有人工恢复入口。

**修复** 在创作面板显示当前 origin 的停机状态，提供明确的人工恢复入口，或经明确用户操作执行仅限 DOM 状态的复查。继续沿用共享 pacer 的恢复语义，等站点状态和 pacer 均允许后再启用写入。不得自动完成验证码或登录。

### P1-08 · 轮询把任意新可见作品当成本次结果，并可在首个失败作品出现时报告成功

**位置** [page-state.js:1125](../../../extension/flows/suno/music-creation/page-state.js#L1125)、[page-state.js:1413](../../../extension/flows/suno/music-creation/page-state.js#L1413)、[runtime.js:307](../../../extension/flows/suno/music-creation/runtime.js#L307)、[runtime.js:578](../../../extension/flows/suno/music-creation/runtime.js#L578)、[runtime.js:685](../../../extension/flows/suno/music-creation/runtime.js#L685)、[panel.js:346](../../../extension/flows/suno/music-creation/panel.js#L346)。

**复现** 提交成功后让第一帧轮询只看见一个 `error` 作品，另一首仍没挂载。替身结果为 `ok: true`、`code: OK`、一首失败作品，面板据此显示「已生成 1 首」。全页可见 ID 减去快照也不能建立归属。切换列表、虚拟滚动露出旧作品，或另一操作同时加入作品，都会改变识别集合。此外，状态判断对整张卡片的文本应用失败和排队正则，普通歌名也可能误中。

**修复** 优先使用页面可见的提交批次或列表插入信号关联作品，将任务状态限制在专用的状态控件。按可验证的批次结束条件继续轮询，并区分全部成功、部分失败、全部失败和归属未知。未看到同批后续作品时保留进行中或待核对。

### P1-09 · 多个可用的 Create 候选在深度不同时会被当作唯一按钮

**位置** [page-state.js:467](../../../extension/flows/suno/music-creation/page-state.js#L467)、[page-state.js:595](../../../extension/flows/suno/music-creation/page-state.js#L595)、[page-state.js:1519](../../../extension/flows/suno/music-creation/page-state.js#L1519)。

**复现** 在同一可见工作区放入两个同名的可用 Create 控件，其中一个多包一层容器。离线执行实际只点击了较深的那个，未返回歧义。现有用例只覆盖同深度重复。相同的深度规则也用于表单字段。

**修复** 从同一组已回读字段识别所属创作表单，在这个范围内先去掉同一实际控件的嵌套表示。只要剩下多个独立候选，就报告歧义并停止付费操作。覆盖不同深度的同名按钮用例。

## P2

### P2-01 · 初次检查吞掉权限失败，切换标签时状态和目标可能不同步

**位置** [panel.js:193](../../../extension/flows/suno/music-creation/panel.js#L193)、[panel.js:202](../../../extension/flows/suno/music-creation/panel.js#L202)、[panel.js:245](../../../extension/flows/suno/music-creation/panel.js#L245)、[panel.js:372](../../../extension/flows/suno/music-creation/panel.js#L372)、[panel.js:996](../../../extension/flows/suno/music-creation/panel.js#L996)、[app.js:1257](../../../extension/sidepanel/app.js#L1257)。

**复现** 从已识别的 Suno 创作页打开面板，令初始检查返回 `HOST_PERMISSION`。离线面板只显示「创作页」，状态行为空。显式点「检测页面」并让请求成功后，才同时显示登录、积分和结果。源码中，后台检查在等待目标解析之后才建立控制器，取消或新操作无法使这段等待失效。较晚的目标解析还可覆盖共享的 `bound`。Chrome 的标签监听更新快捷入口，未更新已打开的 Suno 状态。

**修复** 在首次异步调用前记录打开代次与目标，用同一个校验保护目标绑定、草稿恢复、灵感开关和状态渲染。标签变动时显式显示当前绑定或刷新状态。初始权限拒绝、Agent 忙和读取错误应显示在面板上。需要静默检查时要明确传递非交互选项，`userGesture: false` 自身仍可能进入共享权限引导。

### P2-02 · 草稿重载丢失另一模式的编辑内容，清空也没有隔离延迟恢复

**位置** [panel.js:118](../../../extension/flows/suno/music-creation/panel.js#L118)、[panel.js:125](../../../extension/flows/suno/music-creation/panel.js#L125)、[panel.js:465](../../../extension/flows/suno/music-creation/panel.js#L465)、[panel.js:478](../../../extension/flows/suno/music-creation/panel.js#L478)、[brief-schema.js:682](../../../extension/flows/suno/music-creation/brief-schema.js#L682)。

**复现** 应用有词的自定义预设，切到简单模式后重建面板，再切回自定义。离线验证中，存储记录含 263 字符歌词，而重建面板的自定义歌词为空。纯音乐开关保留的 `lastLyrics` 也只存在内存。另一路径可让存储读取在「清空」之后返回旧草稿，因为清空将 `touched` 设回 false，恢复逻辑没有检查操作代次。

**修复** 为存储定义可逆的编辑草稿结构，保留两种模式的字段及暂存歌词。提交和导出时再规范化。用单调版本或代次隔离清空、恢复和编辑，明确存储失败与多表面同时编辑的结果。

### P2-03 · 规划器把通过 JSON 解析但无有效内容的回复显示为生成成功

**位置** [brief-planner.js:43](../../../extension/flows/suno/music-creation/brief-planner.js#L43)、[brief-planner.js:269](../../../extension/flows/suno/music-creation/brief-planner.js#L269)、[brief-planner.js:325](../../../extension/flows/suno/music-creation/brief-planner.js#L325)、[panel.js:437](../../../extension/flows/suno/music-creation/panel.js#L437)。

**复现** 让模型替身第一次返回只有 `mode: custom` 和标题的对象，第二次可以返回有效方案。规划器只调用一次，得到 `source: llm` 和 `style_empty`，面板用 source 判定成功并覆盖当前草稿。直接编辑一句话想法也不会推进 `editRev`，等待中的结果仍可按旧想法落地。

**修复** 规范化后把必填字段验证纳入接受条件，重试无效方案并在最终失败时保留已有草稿或标明预设回退。点击生成时冻结输入和当前编辑方案，用请求代次和输入版本识别过时的模型回复。

### P2-04 · 模型提示会把 `v4.5+` 改成不同的模型，简单模式也静默忽略高级项

**位置** [brief-schema.js:24](../../../extension/flows/suno/music-creation/brief-schema.js#L24)、[brief-schema.js:575](../../../extension/flows/suno/music-creation/brief-schema.js#L575)、[page-state.js:910](../../../extension/flows/suno/music-creation/page-state.js#L910)、[panel.js:547](../../../extension/flows/suno/music-creation/panel.js#L547)、[panel.js:885](../../../extension/flows/suno/music-creation/panel.js#L885)。

**复现** 输入 `v4.5+`，纯函数复现其变为 `v4.5`。在简单模式设置模型或滑块时，面板保留并显示这些值，适用字段却只剩模式、纯音乐和歌曲描述，全部匹配的结果不包含高级项。

**修复** 以支持的版本格式保留有语义的后缀，并让编辑、规范化和页面模型选择使用一致规则。根据模式显示可应用的控件，或逐项报告跳过原因。确认摘要应展示有效的模型选择。

### P2-05 · 导航和关闭没有统一结束轮询，作品页读取分支到不了

**位置** [runtime.js:206](../../../extension/flows/suno/music-creation/runtime.js#L206)、[runtime.js:281](../../../extension/flows/suno/music-creation/runtime.js#L281)、[runtime.js:578](../../../extension/flows/suno/music-creation/runtime.js#L578)、[runtime.js:711](../../../extension/flows/suno/music-creation/runtime.js#L711)、[page-state.js:1335](../../../extension/flows/suno/music-creation/page-state.js#L1335)、[routes.js:50](../../../extension/flows/suno/music-creation/routes.js#L50)。

**复现** 轮询期间关闭目标标签，`readTab` 返回 `TAB_CLOSED`，轮询终止集合不包含该码。若换成同 URL 新文档后注入因旧文档 ID 被拒，异常通常降级成 `ORIGIN_PACER`，仍可继续轮询到五分钟超时。另用 `/me` 作为刷新目标，离线验证直接返回 `TAB_NAVIGATED`，即使 runtime 和页面脚本都有库页或歌曲页分支。

**修复** 将标签关闭、文档丢失、已知权限失效、真实导航和临时节流分别分类，终止不可继续的轮询并返回已观察到的作品。若刷新作品支持库页和歌曲页，将只读页面 allowlist 与创作写入分开，并统一两份路由分类器。

### P2-06 · 模型服务回显的凭据可进入侧栏错误文字

**位置** [openai.js:205](../../../extension/lib/openai.js#L205)、[brief-planner.js:333](../../../extension/flows/suno/music-creation/brief-planner.js#L333)、[panel.js:445](../../../extension/flows/suno/music-creation/panel.js#L445)、[panel.js:577](../../../extension/flows/suno/music-creation/panel.js#L577)。

**复现** 用假凭据和本地 fetch 替身，模拟兼容提供方在 401 错误的 message 里回显认证值。规划器返回的 `error` 保留了完整假值，代码会将该错误显示在状态行和方案卡。正常结构化导出不会复制 settings，本项影响的是原始上游错误的本地展示。

**修复** 向面板传递可展示的错误分类和脱敏消息，在显示前移除配置中的真实密钥及认证头。需要调试的详情也必须先脱敏。

### P2-07 · 音频下载源只校验 HTTPS，未验证它是该作品的音频

**位置** [page-state.js:1044](../../../extension/flows/suno/music-creation/page-state.js#L1044)、[page-state.js:1072](../../../extension/flows/suno/music-creation/page-state.js#L1072)、[routes.js:86](../../../extension/flows/suno/music-creation/routes.js#L86)、[runtime.js:740](../../../extension/flows/suno/music-creation/runtime.js#L740)。

**复现** 在作品卡片放一个指向普通外部 HTTPS 主机的下载链接。提取器会把它列为音频。用保留域名和下载 API 替身验证，runtime 把这个地址传给 Chrome，并按 `.mp3` 命名。这里有用户点击、主机权限和协议检查，但无法验证来源与内容归属。

**修复** 优先使用与该作品绑定的实际媒体源，验证受支持的音频主机或明确显示并确认外部来源。下载前后校验可获得的媒体类型和最终来源，避免将任意文档标为 MP3。

### P2-08 · 仅用普通布局容器的 React 表单无法进入就绪状态

**位置** [page-state.js:545](../../../extension/flows/suno/music-creation/page-state.js#L545)、[page-state.js:1205](../../../extension/flows/suno/music-creation/page-state.js#L1205)、[runtime.js:485](../../../extension/flows/suno/music-creation/runtime.js#L485)。

**复现** 在夹具中保留可见且有标签的 Simple、描述、Instrumental 和 Create，把外层换成普通 `div`。源码推演中，控制项能成为 workspace 种子，但任何种子都找不到 `form`、`[role=form]` 或 `section` 祖先。初始检查最终超时，提示滚动也不会改变结构。反过来，嵌套 `section` 时会优先取最深的容器，遗漏外层字段或 Create。模型弹层则全局查找选项，未绑定到打开它的控件。

**修复** 以真机核验过的创作区域结构定位完整字段组，要求模式切换、当前模式的输入控件和 Create 同属一个创作区域。模型选项限制在当前打开的弹层。对普通容器、嵌套区域和延时挂载的模式切换各补离线夹具。

### P2-09 · 二次确认没有键盘焦点交接，作品卡复制的是当前编辑中的方案

**位置** [panel.js:664](../../../extension/flows/suno/music-creation/panel.js#L664)、[panel.js:705](../../../extension/flows/suno/music-creation/panel.js#L705)、[panel.js:923](../../../extension/flows/suno/music-creation/panel.js#L923)、[panel.css:565](../../../extension/flows/suno/music-creation/panel.css#L565)。

**复现** 用键盘点击「确认生成」。确认控件出现在该按钮之前，打开时没有将焦点移入确认组，重复渲染还会替换组内按钮，键盘顺序和当前焦点均可能丢失。生成后切换预设，再从旧作品卡点「复制提示词」或「复制歌词」，处理器读取的是此时的 `st.brief`。

**修复** 打开确认时把焦点移到确认组或取消按钮，取消时归还焦点，并让状态更新保留已聚焦控件。给可归属的作品绑定确认时的方案快照。未掌握历史作品方案时，把复制操作放到当前方案区域并明确标注。

## 已验证的边界

- **脚本序列化通过。** 用 Acorn 对 `operateSunoCreate.toString()` 做作用域检查，外部标识符只有标准 JavaScript 和浏览器全局对象，没有模块级函数、常量或导入。独立 DOM realm 重新求值后运行了检查、试填、回读与模拟提交。`runtime.js:212` 以函数和 JSON 可序列化参数注入，返回值检查顶层 frame 和文档 ID。Chrome 文档确认函数会重新序列化，以及可以限定指定文档。 [Chrome Scripting API](https://developer.chrome.com/docs/extensions/reference/api/scripting)
- **严格确认布尔值通过。** `runtime.js:630` 和 `page-state.js:120` 都要求 `confirmConsumeCredits === true`。缺省、false、数字 1 和字符串 `"true"` 的模拟提交都未触发点击。单次面板工作中的双击受 busy 状态与运行时锁拦截。取消后回执的不确定性见 P1-03。
- **静态人工交接和注入边界。** 现有测试覆盖登录墙、可见 Turnstile/CAPTCHA 和隐藏模板；初始命中时没有登录或验证码点击。注入位于顶层文档，没有验证码求解、登录表单填写或直连生成接口的路径。可达的点击入口检查常见登录和升级控件；直接文本、滑块和异步交接的缺口见 P1-05。返回对象里的交互计数是实现填入的值，验证以夹具监听到的实际事件为准。
- **渲染和导出。** 方案、页面状态及模型原文通过 `textContent` 或表单值渲染，未发现 Suno 流程可达的扩展页面 HTML 注入点。歌曲链接从严格 UUID 生成，使用 `noopener noreferrer`。JSON 和 Markdown 走本地文本 Blob，扩展设置和模型密钥不在导出字段或注入参数中。外部 Markdown 阅读器的渲染行为取决于阅读器。模型错误及下载来源的例外见 P2-06、P2-07。
- **正常入口和 React 原生控件。** 目录、页面快捷入口和侧栏绑定使用同一功能 ID。已授权且当前目标可被识别时，`openSunoMusic` 的后台检查可更新状态条；显式检查还有可朗读的结果行。原型 setter、`_valueTracker` 与 input/change 顺序具备现有原生 React 控件夹具覆盖，回读统一 NFC、换行与行尾空格。真实 Suno DOM 的当前结构、浏览器站点授权交互以及真实扣积分结果仍需实机验证。
- **自检。** `node --test extension/flows/suno/music-creation/tests/test_suno_music.mjs extension/tools/test_workflow_catalog.mjs` 共 28 项通过。额外的内存夹具验证了两次点击窗口、文档 A/B 回执、滑块假回读、人工交接、占用等待、pacer 恢复、轮询首条失败、不同深度 Create、草稿往返、初始权限显示、模型错误脱敏缺口和下载来源边界。
