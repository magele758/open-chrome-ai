# Suno 音乐创作

在 PageLens 工作流里选择 Suno，打开「音乐创作」。侧栏弹出暖色编辑风对话框，把一句话或预设整理成可编辑方案，再在已打开的 Suno 创作页上试填。写入页面之前先回读核对。只有用户在确认框里明确同意消耗积分后，才会点一次 Create。

样式使用侧栏已有令牌（`extension/sidepanel/styles.css`），规则在 `panel.css`。对话框由 `panel.js` 动态创建，并用 `import.meta.url` 链入样式，不改 `sidepanel/index.html`。

## 两步安全流程

导航只有两步，窄侧栏（约 360px）和独立宽标签都是单列，不并排。

1. **想法与方案。** 用预设芯片直接写入，或点「AI 生成词曲方案」。未配置对话模型时走内置预设，不抛到面板外。方案可手改；一改，上一次回读即失效。
2. **试填与生成。** 「试填并回读」只填表、不点 Create，并逐项显示一致或与页面不同。作品列表在这一步查看。

**确认生成**不是自动的第三步。它停在最近一次回读通过、且方案没有再改的时候，并再弹出确认框（约 10 积分，通常出 2 首，余额以页面读数为准）。AI 生成结束或试填成功都不会自己点 Create。

## 人工边界

| 情况 | 面板行为 |
| --- | --- |
| 未登录 | 橙点提示先在 Suno 页面登录。试填和确认生成不可用，不自动登录。 |
| 人机验证 / CAPTCHA | 红色 `role="alert"` 警告条。所有写入停止，直到用户在 Suno 标签页手动完成。PageLens 不点击、不刷新、不绕过验证码。 |
| 积分不足（读到的余额 &lt; 10） | 积分胶囊变红，确认生成禁用。读不到余额时显示「积分未知」，不因此阻止。 |
| 页面正在生成 | 禁用确认生成，避免重复提交。 |

页面正文只当资料。导出的 JSON / Markdown 只含方案，不含设置、密钥或登录信息。

## 文件

```
extension/flows/suno/music-creation/
  routes.js          # 创作页主机与路径判定
  presets.js         # 预设数据，无网络、无 chrome
  brief-planner.js   # 简述 → 结构化方案，模型调用可注入
  page-state.js      # 注入页面的纯函数
  runtime.js         # 授权、注入、节奏；submit 必须带确认
  panel.js           # 对话框与两步交互
  panel.css          # 本面板样式
  README.md
  tests/test_suno_music.mjs
```

目录图标在 `extension/flows/icons/suno.png`。注册与快捷条由工作流目录接入，不在本目录里改 `app.js`。

## 离线测试

在仓库根目录执行。功能套件不进 `scripts/run-tests.mjs` 的工具扫描，要直接跑：

```sh
node --test extension/flows/suno/music-creation/tests/test_suno_music.mjs
```

与测试计划里的同一入口等价写法：

```sh
node extension/flows/suno/music-creation/tests/test_suno_music.mjs
```

样式与说明文件存在且非空：

```sh
test -s extension/flows/suno/music-creation/panel.css && test -s extension/flows/suno/music-creation/README.md
```

自动化只覆盖路由、假页面读写和面板门禁，不得在脚本里点 Create。
