import assert from "node:assert";
import {
  createAgentTools,
  resolveActiveTools,
  TOOL_DOMAINS,
} from "../lib/agent/tools.js";

const MAX_READER_TOOLS = 14;

const allTools = createAgentTools({
  getTabId: () => 1,
  getWindowId: () => 1,
  settings: {},
});

assert(allTools.length >= 50, "default returns all tools");

// 1. Reader only (pure summary / reading prompt)
const readerTools = resolveActiveTools({
  userText: "总结一下这篇文章的核心观点",
  tools: allTools,
  hasVideo: false,
});
const readerNames = readerTools.map((t) => t.name);
assert(readerNames.includes("extract_page"), "has extract_page");
assert(readerNames.includes("screenshot"), "has screenshot");
assert(readerNames.includes("visual_guide"), "visual coaching is available without requesting interaction tools");
assert(readerNames.includes("request_toolsets"), "has request_toolsets meta-tool");
assert(readerNames.includes("extract_pages"), "has extract_pages");
assert(readerNames.includes("clipboard_read"), "has clipboard_read");
assert(!readerNames.includes("click"), "does not have click");
assert(!readerNames.includes("solve_risk_control"), "reader does not have solve_risk_control");
assert(!readerNames.includes("open_tab"), "does not have open_tab");
assert(!readerNames.includes("run_shell"), "does not have run_shell");
assert(readerTools.length <= MAX_READER_TOOLS, `reader tool count ${readerTools.length} exceeds ${MAX_READER_TOOLS}`);

// 2. DOM interaction intent
const domTools = resolveActiveTools({
  userText: "点击登录按钮并在输入框填写用户名",
  tools: allTools,
  hasVideo: false,
});
const domNames = domTools.map((t) => t.name);
assert(domNames.includes("click"), "has click");
assert(domNames.includes("fill"), "has fill");
assert(domNames.includes("list_controls"), "has list_controls");
assert(domNames.includes("wait_for_navigation"), "has wait_for_navigation");
assert(!domNames.includes("open_tab"), "does not have open_tab");

// 2b. Risk-control playground intent stays on dom_interact
const rcTools = resolveActiveTools({
  userText: "把风控沙盒的验证码和拼图自动做完",
  tools: allTools,
  hasVideo: false,
});
const rcNames = rcTools.map((t) => t.name);
assert(rcNames.includes("solve_risk_control"), "has solve_risk_control");
assert(!rcNames.includes("open_tab"), "risk-control intent does not open tabs");

// 3. Browser management intent
const tabTools = resolveActiveTools({
  userText: "把当前窗口的未激活标签全部关掉",
  tools: allTools,
  hasVideo: false,
});
const tabNames = tabTools.map((t) => t.name);
assert(tabNames.includes("create_window"), "has create_window");
assert(tabNames.includes("close_tab"), "has close_tab");
assert(tabNames.includes("list_tabs"), "has list_tabs");
assert(!domNames.includes("run_shell"), "does not have run_shell");

// 4. System / Shell intent
const sysTools = resolveActiveTools({
  userText: "运行 shell 命令测试一下",
  tools: allTools,
  hasVideo: false,
});
const sysNames = sysTools.map((t) => t.name);
assert(sysNames.includes("run_shell"), "has run_shell");
assert(sysNames.includes("list_directory"), "has list_directory");
assert(sysNames.includes("read_file"), "has read_file");
assert(sysNames.includes("load_skill"), "has load_skill");

// 5. Video / Media intent
const videoTools = resolveActiveTools({
  userText: "这篇内容是什么",
  tools: allTools,
  hasVideo: true,
});
const videoNames = videoTools.map((t) => t.name);
assert(videoNames.includes("seek_video"), "has seek_video");
assert(videoNames.includes("get_captions"), "has get_captions");

// 6. Dynamic expansion via requestedDomains
const expanded = resolveActiveTools({
  userText: "纯阅读",
  tools: allTools,
  hasVideo: false,
  requestedDomains: ["dom_interact", "system_ops"],
});
const expNames = expanded.map((t) => t.name);
assert(expNames.includes("click"), "expanded has click");
assert(expNames.includes("run_shell"), "expanded has run_shell");

// 8. Authorization keyword and history context
const authTools = resolveActiveTools({
  userText: "我授权了，还是显示未授权",
  tools: allTools,
  hasVideo: false,
});
const authNames = authTools.map((t) => t.name);
assert(authNames.includes("library_info"), "has library_info when mentioning 授权");
assert(authNames.includes("list_library"), "has list_library when mentioning 授权");

const historyTools = resolveActiveTools({
  userText: "试一下",
  history: [
    { role: "assistant", content: "请重新授权 Obsidian 文稿文件夹" }
  ],
  tools: allTools,
  hasVideo: false,
});
const histNames = historyTools.map((t) => t.name);
assert(histNames.includes("library_info"), "has library_info when previous history mentioned obsidian/授权");

const priorVisit = resolveActiveTools({
  userText: "我之前有个访问的网页，好像是个开源组织的，那个网站是什么",
  tools: allTools,
  hasVideo: false,
});
const priorNames = priorVisit.map((t) => t.name);
assert(priorNames.includes("search_history"), "prior-visit query routes search_history");
assert(priorNames.includes("search_bookmarks"), "prior-visit query routes search_bookmarks");

const visitedEn = resolveActiveTools({
  userText: "which site did I visited about sharing coding agents",
  tools: allTools,
  hasVideo: false,
});
assert(visitedEn.map((t) => t.name).includes("search_history"), "English visited routes search_history");

assert(!readerNames.includes("search_history"), "plain reading does not load search_history");
assert(!readerNames.includes("search_bookmarks"), "plain reading does not load search_bookmarks");

// 9. Canvas / whiteboard visual coordinate batch routing (input_batch in dom_interact)
assert(TOOL_DOMAINS.dom_interact.includes("input_batch"), "TOOL_DOMAINS.dom_interact includes input_batch");
assert(!TOOL_DOMAINS.core_reader.includes("input_batch"), "TOOL_DOMAINS.core_reader excludes input_batch");

const cdpTools = createAgentTools({
  getTabId: () => 1,
  getWindowId: () => 1,
  settings: { cdpInput: true },
  cdp: {
    send: async () => ({}),
    isAttached: () => false,
  },
});

const cdpReaderTools = resolveActiveTools({
  userText: "总结一下这篇文章的核心观点",
  tools: cdpTools,
  hasVideo: false,
});
const cdpReaderNames = cdpReaderTools.map((t) => t.name);
assert(!cdpReaderNames.includes("input_batch"), "pure reading prompt excludes input_batch");
assert(cdpReaderNames.includes("visual_guide"), "CDP-enabled reading retains visual coaching");
assert(cdpReaderTools.length <= MAX_READER_TOOLS, `CDP reader tool count ${cdpReaderTools.length} exceeds ${MAX_READER_TOOLS}`);

const cdpDomTools = resolveActiveTools({
  userText: "点击登录按钮并在输入框填写用户名",
  tools: cdpTools,
  hasVideo: false,
});
assert(cdpDomTools.map((t) => t.name).includes("input_batch"), "standard DOM interaction prompt includes input_batch");

const canvasPrompts = [
  "在白板上画一个流程图并用箭头连线",
  "在 Excalidraw 画布上画两个矩形",
  "Draw a wireframe diagram on the whiteboard canvas",
  "用网格截图看看这个区域，然后框选拖动",
];
for (const prompt of canvasPrompts) {
  const names = resolveActiveTools({
    userText: prompt,
    tools: cdpTools,
    hasVideo: false,
  }).map((t) => t.name);
  for (const expected of ["input_batch", "drag_drop", "trusted_click", "press_keys", "screenshot"]) {
    assert(names.includes(expected), `canvas prompt "${prompt}" exposes ${expected}`);
  }
}

const requestedDomTools = resolveActiveTools({
  userText: "总结一下这篇文章的核心观点",
  tools: cdpTools,
  hasVideo: false,
  requestedDomains: ["dom_interact"],
});
assert(
  requestedDomTools.map((t) => t.name).includes("input_batch"),
  "requestedDomains=['dom_interact'] on pure reading prompt includes input_batch",
);

console.log("PASS test_tool_router.mjs");
