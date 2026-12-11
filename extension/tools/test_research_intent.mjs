import assert from "node:assert/strict";
import { test } from "node:test";
import {
  RESEARCH_MODES,
  classifyResearchIntent,
  isKeepResearchRequested,
} from "../lib/agent/research-intent.js";

function expectIntent(text, context, expected) {
  assert.deepEqual(
    classifyResearchIntent(text, context),
    expected,
    JSON.stringify({ text, context }),
  );
}

test("research mode constants are frozen", () => {
  assert.deepEqual({ ...RESEARCH_MODES }, { NORMAL: "normal", EPHEMERAL: "ephemeral", KEEP: "keep" });
  assert.equal(Object.isFrozen(RESEARCH_MODES), true);
});

test("keep phrases match the host wording and ignore ordinary text", () => {
  for (const text of [
    "别关",
    "不要关",
    "不用关",
    "别关闭",
    "不要关闭",
    "保留网页",
    "保留这些页面",
    "保留那些标签",
    "保留所有窗口",
    "保留窗口",
    "留着看",
    "留着吧",
    "留着这些",
    "留下来",
    "别清",
    "不要清理",
    "窗口别关",
    "keep the tabs open",
    "keep these pages open",
    "keep those pages open",
    "keep the window open",
    "don't close",
    "do not close",
    "leave the tabs open",
    "leave the window open",
    "Don't close the tabs",
  ]) assert.equal(isKeepResearchRequested(text), true, text);

  for (const text of ["", "   ", "请调研新能源汽车", "keep going", "close the tabs", "保留意见", "leave a comment"]) {
    assert.equal(isKeepResearchRequested(text), false, text);
  }
  assert.equal(isKeepResearchRequested(null), false);
  assert.equal(isKeepResearchRequested(undefined), false);
  assert.equal(isKeepResearchRequested(12), false);
});

test("disabled setting and empty input stay in the normal window", () => {
  expectIntent("调研一下竞品定价", { settings: { researchWindowEnabled: false } }, {
    mode: "normal", reason: "disabled_by_setting", keepRequested: false,
  });
  expectIntent("调研一下竞品，窗口别关", {
    settings: { researchWindowEnabled: false, researchWindowCleanup: "keep" },
  }, {
    mode: "normal", reason: "disabled_by_setting", keepRequested: true,
  });
  expectIntent("", { settings: { researchWindowEnabled: false } }, {
    mode: "normal", reason: "disabled_by_setting", keepRequested: false,
  });
  for (const text of ["", "   ", "\n\t"]) {
    expectIntent(text, {}, { mode: "normal", reason: "empty", keepRequested: false });
  }
  for (const text of [null, undefined, 0, 12, {}]) {
    expectIntent(text, undefined, { mode: "normal", reason: "empty", keepRequested: false });
  }
  expectIntent("调研竞品", null, { mode: "ephemeral", reason: "zh_research", keepRequested: false });
});

test("summary shortcut and explicit skills never open a research window", () => {
  expectIntent("调研一下竞品定价", { summarize: true }, {
    mode: "normal", reason: "summarize", keepRequested: false,
  });
  expectIntent("调研竞品，别关", { summarize: true }, {
    mode: "normal", reason: "summarize", keepRequested: true,
  });
  expectIntent("搜索资料并上架这个商品", { useSkills: true }, {
    mode: "normal", reason: "use_skills", keepRequested: false,
  });
  expectIntent("帮我用 TikTok 上架技能处理这个链接", { useSkills: true }, {
    mode: "normal", reason: "use_skills", keepRequested: false,
  });
});

test("current-page reading and in-page lookup stay normal", () => {
  for (const text of [
    "总结本文",
    "总结一下这篇文章",
    "翻译当前页",
    "帮我研究一下这篇文章",
    "研究一下本页",
    "帮我研究一下这篇论文",
    "深入研究这篇论文",
    "查一下当前页",
    "搜一下当前页面",
    "在当前页里搜索关键词",
    "Summarise this research paper and highlight its key takeaways.",
    "summarize this research",
    "research this article",
    "look up this page",
    "translate the current page",
  ]) {
    expectIntent(text, {}, { mode: "normal", reason: "current_page", keepRequested: false });
  }
});

test("opening a link for the user to see stays normal", () => {
  for (const text of [
    "打开 https://example.com",
    "帮我打开百度给我看",
    "打开这个链接",
    "open https://example.com",
    "Open https://example.com/docs",
    "please open this link",
    "打开 https://a.example 和 https://b.example",
  ]) {
    expectIntent(text, {}, { mode: "normal", reason: "open_for_viewing", keepRequested: false });
  }
});

test("current-window tab chores and named windows stay normal", () => {
  for (const text of [
    "整理标签",
    "合并标签组",
    "关闭标签组",
    "对比当前已打开的标签",
    "对比这几个已打开的页面",
    "列出所有标签",
    "list all tabs",
    "compare the open tabs",
    "整理标签并搜索资料",
    "对比当前已打开的标签，再联网搜行业报告",
  ]) {
    expectIntent(text, {}, { mode: "normal", reason: "current_window_tabs", keepRequested: false });
  }
  expectIntent("整理标签，别关", {}, {
    mode: "normal", reason: "current_window_tabs", keepRequested: true,
  });
  for (const text of [
    "在窗口 2 里打开淘宝",
    "在窗口2里把这个页面滚到底",
    "新开一个窗口给我",
    "open a new window for me",
    "在窗口 2 里调研竞品",
    "窗口 3 里搜索行业报告",
  ]) {
    expectIntent(text, {}, { mode: "normal", reason: "specified_window", keepRequested: false });
  }
});

test("chinese research requests open an ephemeral window", () => {
  for (const text of [
    "调研一下新能源汽车市场",
    "做一份市场调研",
    "写一版竞品调研",
    "深度调研固态电池",
    "背景调查这家供应商",
    "调查一下出口政策",
    "查资料：墨西哥税号",
    "找资料写行业简报",
    "搜资料看运费",
    "联网查最新配额",
    "联网搜官方文档",
    "上网查召回新闻",
    "上网搜同款评价",
    "搜索 Chrome 扩展权限",
    "搜一下运费模板",
    "检索学术来源",
    "查一下 OpenAI 最新定价",
    "多来源对比三家报价",
    "做一版竞品分析",
    "行业分析宠物食品",
    "市场分析拉美电商",
    "文献调研注意力机制",
    "论文调研 RAG",
    "帮我研究一下供应链韧性",
    "深入研究关税政策",
    "对比多家云厂商的报价",
    "查证一下这条新闻",
    "帮我研究一下这篇文章，并搜索作者的其他论文",
    "新开一个窗口帮我调研竞品",
  ]) {
    expectIntent(text, {}, { mode: "ephemeral", reason: "zh_research", keepRequested: false });
  }
});

test("english research requests open an ephemeral window", () => {
  for (const text of [
    "web search for vector databases",
    "search for the EU AI Act",
    "search the web for tab group limits",
    "search online for MX import tax",
    "look up the Chrome side panel API",
    "research browser extension market share",
    "investigate the tabGroups API",
    "deep dive into service worker lifetimes",
    "competitive analysis of Notion",
    "market research on TikTok Shop Mexico",
    "fact-check the claim that MV3 blocks remote code",
    "fact check the recall notice",
    "Summarise this research paper and fact-check the citations",
  ]) {
    expectIntent(text, {}, { mode: "ephemeral", reason: "en_research", keepRequested: false });
  }
});

test("two or more external URLs plus compare or analysis is research", () => {
  expectIntent("对比 https://a.example/one 和 https://b.example/two 的定价", {}, {
    mode: "ephemeral", reason: "multi_url_compare", keepRequested: false,
  });
  expectIntent("compare https://a.example and https://b.example", {}, {
    mode: "ephemeral", reason: "multi_url_compare", keepRequested: false,
  });
  expectIntent("https://a.example vs https://b.example 做个分析", {}, {
    mode: "ephemeral", reason: "multi_url_compare", keepRequested: false,
  });
  expectIntent("打开 https://a.example 和 https://b.example 做个对比", {}, {
    mode: "ephemeral", reason: "multi_url_compare", keepRequested: false,
  });
  expectIntent("research https://a.example/docs and https://b.example/docs", {}, {
    mode: "ephemeral", reason: "multi_url_compare", keepRequested: false,
  });
});

test("keep wording and the keep setting choose the keep mode only after a research hit", () => {
  expectIntent("调研竞品，窗口别关", {}, {
    mode: "keep", reason: "user_requested_keep", keepRequested: true,
  });
  expectIntent("查资料，保留这些页面", {}, {
    mode: "keep", reason: "user_requested_keep", keepRequested: true,
  });
  expectIntent("Research the extension market and don't close", {}, {
    mode: "keep", reason: "user_requested_keep", keepRequested: true,
  });
  expectIntent("look up fusion startups and keep the tabs open", {}, {
    mode: "keep", reason: "user_requested_keep", keepRequested: true,
  });
  expectIntent("对比 https://a.example 和 https://b.example，留下来", {}, {
    mode: "keep", reason: "user_requested_keep", keepRequested: true,
  });
  expectIntent("调研竞品定价", { settings: { researchWindowCleanup: "keep" } }, {
    mode: "keep", reason: "setting_keep", keepRequested: false,
  });
  expectIntent("调研竞品，别关闭", { settings: { researchWindowCleanup: "keep" } }, {
    mode: "keep", reason: "user_requested_keep", keepRequested: true,
  });
  expectIntent("检索进口配额", { settings: { researchWindowCleanup: "auto" } }, {
    mode: "ephemeral", reason: "zh_research", keepRequested: false,
  });
  expectIntent("写一首关于海的诗", { settings: { researchWindowCleanup: "keep" } }, {
    mode: "normal", reason: "no_research_signal", keepRequested: false,
  });
  expectIntent("别关", {}, { mode: "normal", reason: "no_research_signal", keepRequested: true });
});

test("ambiguous browsing requests stay in the normal window", () => {
  for (const text of [
    "你好",
    "帮我看看",
    "今天天气怎么样",
    "写一个标题",
    "打开设置",
    "研究生奖学金怎么申请",
    "https://example.com/research/paper",
  ]) {
    expectIntent(text, {}, { mode: "normal", reason: "no_research_signal", keepRequested: false });
  }
});

test("host metadata that is not an exclusion does not change the decision", () => {
  const research = { mode: "ephemeral", reason: "zh_research", keepRequested: false };
  expectIntent("调研竞品", { hasChatRef: true, currentTabUrl: "https://news.example/a" }, research);
  expectIntent("调研竞品", { hasChatRef: false, currentTabUrl: "https://news.example/b" }, research);
  expectIntent("调研竞品", { settings: { researchWindowEnabled: true } }, research);

  const context = { settings: { researchWindowEnabled: true } };
  Object.defineProperty(context, "pageText", { get() { throw new Error("page body"); } });
  Object.defineProperty(context, "history", { get() { throw new Error("history"); } });
  assert.deepEqual(classifyResearchIntent("调研竞品", context), research);
});

test("the same utterance classifies the same way every time", () => {
  const text = "帮我研究一下这篇文章";
  const first = classifyResearchIntent(text);
  assert.deepEqual(classifyResearchIntent(text), first);
  assert.deepEqual(classifyResearchIntent("fact-check the recall and keep the window open"), {
    mode: "keep", reason: "user_requested_keep", keepRequested: true,
  });
  assert.equal(first.mode, RESEARCH_MODES.NORMAL);
});

test("closing pages opened by a previous search stays normal", () => {
  for (const text of [
    "关闭你搜索打开的网页",
    "请给出选型建议。做完之后关闭你搜索开启的网页",
    "分析这个仓库…做完之后关闭你搜索开启的网页",
  ]) {
    const intent = classifyResearchIntent(text);
    assert.equal(intent.mode, RESEARCH_MODES.NORMAL, text);
    assert.notEqual(intent.reason, "zh_research", `${text} -> ${intent.reason}`);
  }
  expectIntent("搜索 Chrome 扩展权限", {}, { mode: "ephemeral", reason: "zh_research", keepRequested: false });
  expectIntent("搜索 Chrome 扩展权限，做完之后关闭你搜索开启的网页", {}, {
    mode: "ephemeral", reason: "zh_research", keepRequested: false,
  });
  expectIntent("请对比两个方案并给出选型建议。", {}, {
    mode: "normal", reason: "no_research_signal", keepRequested: false,
  });
});
