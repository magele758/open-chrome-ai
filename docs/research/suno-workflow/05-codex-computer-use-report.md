# Suno 音乐创作实机验收报告（含最终录屏校验）

**最终结论：真机 Chrome 端到端全链路实测与录屏逐帧校验全部通过。从刷新后的默认折叠 `More Options` 起手，不手动触碰页面任何控件，点击「试填并回读（不耗积分）」自动展开高级选项并达成：人声预设（华语流行抒情）`9/9` 全绿一致、连续切换纯音乐预设（深夜 Lo-Fi 学习）`8/8` 全绿一致且 30 行 Lexical 歌词彻底清空、全程零积分消耗（`2,490 → 2,490`）、未点击 `Create` / `确认生成`、侧栏 Console `0` 报错 / `0` 警告。**

## 演进与根因闭环总览

| 阶段 | 关键发现 / 修复 | 检测页面 | 人声预设（华语流行抒情） | 纯音乐预设（深夜 Lo-Fi 学习） | 积分消耗 / Create 点击 |
| --- | --- | --- | --- | --- | --- |
| Wave 3b | 首次实机基线 | 已登录 / 积分未知 | FAIL：`mode` 未找到 | — | `0` / `0` |
| Wave 3c + 4b | 适配 `Advanced` tab、`Lyrics editor`、`Song Title (Optional)`、`Credits remaining`、`Create song` | **PASS**（v6 / 余额可读） | FAIL：`2/9`（Lexical 吞换行、`More Options` 折叠） | FAIL：`1/8`（Lexical 未清空） | `0` / `0` |
| Wave 3d + 4c | 修复 Lexical 异步选区清空 + `insertParagraph` 逐行写入、`data-selected`、Base UI 固定定位 range 滑块 | **PASS** | 展开态 **PASS `9/9`**；初始折叠态 `5/9` | **PASS `8/8`** | `0` / `0` |
| Wave 3g + 3h | 实机诊断 + `trial-mismatch` 轨迹定位**真正根因**：右侧「My Songs」作品卡片的 `⋯` 菜单图标按钮（`button[aria-label="More Options"][aria-expanded="false"]`）把 `findWorkspace()` 拉大到外层 `md:flex-row` 双栏容器，导致 `findAdvancedDisclosure()` 误判 `ambiguous: true` 而提前返回 | **PASS**（`2,490`） | 复现 `5/9` 并捕获完整 DOM 与轨迹证据 | — | `0` / `0` |
| **Wave 4f + 最终录屏验收** | 收紧 `isAdvancedDisclosureNode`（要求可见文字、排除作品卡行内按钮与弹出菜单触发器）+ `findWorkspace()` 按控件种类去重计分（精准锁定左侧创作栏）+ `el.click()` 优先触发 | **PASS**（已登录 / 积分 `2490` / 创作页 / 模型 `v6`） | **默认折叠态自动展开 → PASS `9/9`** | **PASS `8/8`（30 行歌词彻底清空回 placeholder）** | **`0`（`2,490 → 2,490`） / `0`** |

## 最终实机录屏逐帧核验（`suno-feature-check.mp4`）

- **录屏产物**：`<artifact-dir>/scratch/suno-w3/suno-feature-check.mp4`（`50.70s`、`1,766,510` 字节、`1380 × 910`、H.264 / `yuv420p`，含点击高亮）。
- **测试环境**：macOS 真机 Google Chrome（已登录 `https://suno.com/create?wid=default`）+ 已重载的解包 PageLens `0.12.1` 原生侧栏。

| 视频时间点 | 画面逐帧核验内容 | 结果 |
| --- | --- | --- |
| `00:01` | 刷新后的全新 `suno.com/create`：`Lyrics`、`Styles` 均为初始空占位符，`Create` 按钮置灰不可用，`More Options` 处于默认折叠态。 | **PASS** |
| `00:04` | 点击「检测页面」：顶部状态准确显示「已登录」「积分 2490」「创作页」「模型 v6」，状态提示「已读取 Suno 页面状态」。 | **PASS** |
| `00:11` | 选中预设「华语流行抒情」并点击「试填并回读（不耗积分）」（全程未手动碰 `More Options`）：页面自动滚动并**自动展开 `More Options`**（`Exclude styles`、`Vocal Gender: Male / Female` 随即显现）。 | **PASS** |
| `00:25` | 侧栏显示 **「回读 9/9 项一致」**（模式、纯音乐、歌词、风格、标题、排除风格、人声、怪诞度、风格影响力九项全绿），解锁「确认生成（约 10 积分）」（未点击）。左侧表单清晰可见展开后的 `More Options`：`rap, EDM, heavy metal, autotune`、`Female` 选中、`Weirdness 20%`、`Style Influence 65%`、`Title` 为「雨停之前」。 | **PASS (`9/9`)** |
| `00:40 – 00:45` | 切回「① 想法与方案」选择「深夜 Lo-Fi 学习」并点击「试填并回读（不耗积分）」：侧栏显示 **「回读 8/8 项一致」**（八项全绿），左侧 Lexical 歌词框中 30 行中文歌词已**彻底清空**并恢复 `Leave this empty for an instrumental` 占位提示，`Styles` 更新为 Lo-Fi 风格且 `More Options` 保持展开未误关。 | **PASS (`8/8`)** |
| `00:49` | 再次点击「检测页面」：积分仍为 **`2490`**（`2,490 → 2,490`，消耗 **`0`**），全程未点击「确认生成」或 Suno `Create` / `Create song`。 | **PASS** |
| Console 与合规 | PageLens 侧栏 DevTools Console：`0 errors / 0 warnings`。未触碰或绕过任何登录/Cloudflare Turnstile/CAPTCHA 门禁（遇到人机验证按契约立即停止写操作并提示人工在原标签完成，完成后点「检测页面」恢复）。 | **PASS** |

## 离线自动化回归（最新补丁后全量通过）

| 检查项 | 结果 |
| --- | --- |
| `node --test extension/flows/suno/music-creation/tests/test_suno_music.mjs` | **37/37 PASS**（含 `LIVE-2026` 真实双栏 `md:flex-row` + 右侧 4 个作品卡片 `aria-label="More Options"` 按钮零误触回归 + 带已选副标题的折叠 `More Options` + 隐藏 0×0 重复节点 + Lexical 异步选区清空与 30 行写入 + Base UI 固定定位滑块 + `data-selected` 性别切换） |
| `node extension/tools/test_workflow_catalog.mjs` | **5/5 PASS** |
| `node extension/tools/test_product_capture.mjs` | **3/3 PASS** |
| `node extension/tools/test_bombadil_flows.mjs` | **PASS**（400px & 900px） |
| `node extension/tools/test_feature_map.mjs` | **PASS**（61 UI references verified） |
| `node extension/tools/test_voice_contract.mjs` | **PASS** |
| `operateSunoCreate` `world: "MAIN"` 独立序列化检查 | **SERIALIZE_OK**（`function`, 101,552 chars，零外部闭包） |
