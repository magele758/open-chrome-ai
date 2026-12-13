import assert from "node:assert/strict";
import { clampHistoryQuery } from "../lib/chrome.js";
import { createAgentTools } from "../lib/agent/tools.js";
import { clearAllMemoryArtifacts, saveArtifact } from "../lib/agent/artifact-store.js";
import { isOffPageLookupIntent, packToContext, packToStub, systemPrompt } from "../lib/prompts.js";

const DAY = 86400000;
const calls = [];
const STAMP = 1767000000000.695;

const catalog = [
  { title: "Weights & Biases", url: "https://www.wandb.ai/site", visitCount: 4, lastVisitTime: STAMP },
  { title: "Warp", url: "https://warp.dev/blog", visitCount: 2, lastVisitTime: STAMP },
  { title: "Example path", url: "https://example.com/wandb", visitCount: 1, lastVisitTime: STAMP },
  { title: "Hacker News", url: "https://news.ycombinator.com/", visitCount: 8, lastVisitTime: STAMP },
  { title: "Not W", url: "https://www.not-w.example/w", visitCount: 1, lastVisitTime: STAMP },
  { title: "Coding notes", url: "https://coding.example/notes", visitCount: 3, lastVisitTime: STAMP + 1000 },
  { title: "Agent lab", url: "https://agent.example/lab", visitCount: 5, lastVisitTime: STAMP + 2000 },
];

function byUrl(url) {
  return catalog.find((item) => item.url === url);
}

globalThis.chrome = {
  history: {
    async search(query) {
      calls.push({ ...query });
      const text = String(query?.text ?? "").trim().toLowerCase();
      const cap = Math.max(1, Number(query?.maxResults) || 20);
      let rows;
      if (text === "coding agent") rows = [];
      else if (text === "coding") rows = [byUrl("https://coding.example/notes")];
      else if (text === "agent") rows = [byUrl("https://agent.example/lab")];
      else if (text === "contribute" || text === "missing") rows = [];
      else if (text === "full") {
        rows = Array.from({ length: cap }, (_, i) => ({
          title: `Full ${i}`,
          url: `https://full.example/${i}`,
          visitCount: i + 1,
          lastVisitTime: STAMP,
        }));
      } else if (text === "") rows = catalog;
      else {
        rows = catalog.filter((item) => `${item.title} ${item.url}`.toLowerCase().includes(text));
      }
      return rows.slice(0, cap);
    },
  },
  bookmarks: {
    async search() {
      return [
        { id: "b1", title: "MDN Web Docs", url: "https://developer.mozilla.org/en-US/docs/Web" },
        { id: "b2", title: "Folder only", parentId: "1" },
      ];
    },
  },
};

function near(actual, expected, slack = 5000) {
  assert.equal(typeof actual, "number");
  assert.ok(Math.abs(actual - expected) < slack, `expected ${expected} ±${slack}, got ${actual}`);
}

function takeCalls() {
  const batch = calls.splice(0, calls.length);
  return batch;
}

const tools = Object.fromEntries(createAgentTools({
  getTabId: () => 1,
  getWindowId: () => 1,
  getSessionId: () => "hist-sess",
  settings: {},
}).map((tool) => [tool.name, tool]));

const history = tools.search_history;
assert.equal(history.parameters.properties.days.minimum, 1);
assert.equal(history.parameters.properties.days.maximum, 365);
assert.equal(history.parameters.properties.maxResults.maximum, 100);
assert.equal(history.parameters.required.includes("query"), false);
assert.match(history.description, /hostPrefix/);
assert.match(history.description, /search_bookmarks/);
assert.match(history.description, /1–365|1-365/);
assert.match(history.description, /query: ""/);
assert.match(history.description, /days: 90/);
assert.match(history.description, /maxResults: 100/);
assert.match(history.description, /一次调用/);
assert.match(tools.read_tool_page.description, /6000/);
assert.doesNotMatch(tools.read_tool_page.description, /3000/);
assert.match(tools.request_toolsets.description, /浏览历史/);
assert.match(tools.recently_closed_tabs.description, /search_history/);
assert.match(tools.recently_closed_tabs.description, /刚关闭/);
assert.match(tools.search_bookmarks.description, /无 7 天限制/);

const now = Date.now();
const defaults = await history.execute({ query: "agent" });
const defaultCalls = takeCalls();
assert.equal(defaultCalls.length, 1);
assert.equal(defaultCalls[0].text, "agent");
assert.equal(defaultCalls[0].maxResults, 20);
near(defaultCalls[0].startTime, now - 7 * DAY);
assert.match(defaults, /^history query="agent" days=7 returned=1 cap=20 truncated=false broadened=false/);
assert.match(defaults, /v5  Agent lab  https:\/\/agent\.example\/lab/);
assert.doesNotMatch(defaults, /\d{12,}\.\d+/);
assert.doesNotMatch(defaults, /lastVisitTime/);

const emptyQuery = await history.execute({ query: "" });
const emptyCalls = takeCalls();
assert.equal(emptyCalls.length, 1);
assert.equal(emptyCalls[0].text, "");
assert.equal(emptyCalls[0].maxResults, 20);
assert.match(emptyQuery, /query="" days=7 /);

const wide = await history.execute({ query: "agent", days: 90 });
near(takeCalls()[0].startTime, Date.now() - 90 * DAY);
assert.match(wide, /days=90 /);

const yearCap = await history.execute({ query: "agent", days: 999 });
near(takeCalls()[0].startTime, Date.now() - 365 * DAY);
assert.match(yearCap, /days=365 /);

const dayFloor = await history.execute({ query: "agent", days: 0 });
near(takeCalls()[0].startTime, Date.now() - DAY);
assert.match(dayFloor, /days=1 /);
assert.match(dayFloor, /broadened=false/);
assert.doesNotMatch(dayFloor, /broadenedFrom=/);

const resultCap = await history.execute({ query: "agent", maxResults: 500 });
assert.equal(takeCalls()[0].maxResults, 100);
assert.match(resultCap, /cap=100 /);

const resultFloor = await history.execute({ query: "agent", maxResults: 0 });
assert.equal(takeCalls()[0].maxResults, 1);

const prefixed = await history.execute({ hostPrefix: "w", query: "" });
const prefixCalls = takeCalls();
assert.equal(prefixCalls.length, 1);
assert.equal(prefixCalls[0].text, "");
assert.equal(prefixCalls[0].maxResults, 1500);
near(prefixCalls[0].startTime, Date.now() - 30 * DAY);
assert.match(prefixed, /hostPrefix="w"/);
assert.match(prefixed, /days=30 /);
assert.match(prefixed, /https:\/\/www\.wandb\.ai\/site/);
assert.match(prefixed, /https:\/\/warp\.dev\/blog/);
assert.doesNotMatch(prefixed, /example\.com\/wandb/);
assert.doesNotMatch(prefixed, /news\.ycombinator\.com/);
assert.doesNotMatch(prefixed, /not-w\.example/);
assert.doesNotMatch(prefixed, /\d{12,}\.\d+/);

const deepSearch = chrome.history.search;
try {
  chrome.history.search = async (query) => {
    calls.push({ ...query });
    const newer = Array.from({ length: 400 }, (_, i) => ({
      title: `Newer ${i}`,
      url: `https://newer${i}.example/p`,
      visitCount: 1,
      lastVisitTime: STAMP + (400 - i) * 1000,
    }));
    const buried = {
      title: "Old W",
      url: "https://wistful.example/old",
      visitCount: 2,
      lastVisitTime: STAMP - 20 * DAY,
    };
    const cap = Math.max(1, Number(query?.maxResults) || 20);
    return [...newer, buried].slice(0, cap);
  };
  const deep = await history.execute({ query: "", hostPrefix: "w", days: 90 });
  const deepCalls = takeCalls();
  assert.equal(deepCalls.length, 1);
  assert.equal(deepCalls[0].text, "");
  assert.ok(deepCalls[0].maxResults >= 1500, `expected maxResults >= 1500, got ${deepCalls[0].maxResults}`);
  near(deepCalls[0].startTime, Date.now() - 90 * DAY);
  assert.match(deep, /hostPrefix="w"/);
  assert.match(deep, /days=90 /);
  assert.match(deep, /https:\/\/wistful\.example\/old/);
  assert.doesNotMatch(deep, /newer0\.example/);
} finally {
  chrome.history.search = deepSearch;
}

const union = await history.execute({ query: "coding agent" });
const unionCalls = takeCalls();
assert.deepEqual(unionCalls.map((call) => call.text), ["coding agent", "coding", "agent"]);
assert.equal(new Set(unionCalls.map((call) => call.startTime)).size, 1);
near(unionCalls[0].startTime, Date.now() - 7 * DAY);
assert.match(union, /https:\/\/coding\.example\/notes/);
assert.match(union, /\[term:coding\]/);
assert.match(union, /https:\/\/agent\.example\/lab/);
assert.match(union, /\[term:agent\]/);
assert.match(union, /broadened=false/);
assert.equal(unionCalls.length, 3);

const broadened = await history.execute({ query: "contribute" });
const broadCalls = takeCalls();
assert.equal(broadCalls.length, 2);
near(broadCalls[0].startTime, Date.now() - 7 * DAY);
near(broadCalls[1].startTime, Date.now() - 90 * DAY);
assert.match(broadened, /query="contribute" days=90 /);
assert.match(broadened, /returned=0 /);
assert.match(broadened, /broadened=true/);
assert.match(broadened, /broadenedFrom=7/);
assert.match(broadened, /0 hits\. Next: try days=90, hostPrefix, query="", or search_bookmarks\./);

const explicitEmpty = await history.execute({ query: "contribute", days: 7 });
const explicitCalls = takeCalls();
assert.equal(explicitCalls.length, 1);
near(explicitCalls[0].startTime, Date.now() - 7 * DAY);
assert.match(explicitEmpty, /days=7 /);
assert.match(explicitEmpty, /broadened=false/);
assert.doesNotMatch(explicitEmpty, /broadenedFrom=/);
assert.match(explicitEmpty, /search_bookmarks/);

const truncated = await history.execute({ query: "full" });
takeCalls();
assert.match(truncated, /truncated=true/);
assert.match(truncated, /Note: hit cap; narrow query\/hostPrefix or raise maxResults \(up to 100\), or check search_bookmarks\./);
assert.doesNotMatch(truncated, /\d{12,}\.\d+/);

const bookmarks = await tools.search_bookmarks.execute({ query: "mdn" });
assert.match(bookmarks, /^bookmarks query="mdn" returned=2/);
assert.match(bookmarks, /MDN Web Docs  https:\/\/developer\.mozilla\.org\/en-US\/docs\/Web/);
assert.match(bookmarks, /Folder only/);
assert.doesNotMatch(bookmarks, /"parentId"/);

clearAllMemoryArtifacts();
const saved = await saveArtifact({
  sessionId: "hist-sess",
  toolName: "search_history",
  content: `SECRET_HISTORY_TOKEN\n${"x".repeat(7000)}`,
});
const listed = await tools.search_tool_artifact.execute({ list: true });
assert.match(listed, /artifacts returned=1/);
assert.match(listed, new RegExp(`${saved.handle}  sourceTool=search_history  totalPages=\\d+  totalChars=\\d+`));
const listedByEmpty = await tools.search_tool_artifact.execute({ query: "" });
assert.match(listedByEmpty, new RegExp(saved.handle));
const searched = await tools.search_tool_artifact.execute({ query: "SECRET_HISTORY_TOKEN" });
assert.match(searched, /SECRET_HISTORY_TOKEN/);
assert.equal(tools.search_tool_artifact.parameters.required.includes("query"), false);

const bounded = clampHistoryQuery({ text: "", maxResults: 99 });
assert.equal(bounded.maxResults, 99);
assert.equal(bounded.days, undefined);
near(bounded.startTime, Date.now() - 7 * DAY);
const kept = clampHistoryQuery({ text: "x", startTime: 1, maxResults: 10, days: 90 });
assert.equal(kept.startTime, 1);
assert.equal(kept.maxResults, 10);
assert.equal(kept.days, undefined);
assert.equal(clampHistoryQuery({ maxResults: 500 }).maxResults, 100);
assert.equal(clampHistoryQuery({ maxResults: 0 }).maxResults, 1);
near(clampHistoryQuery({ days: 999 }).startTime, Date.now() - 365 * DAY);
near(clampHistoryQuery({ days: 0 }).startTime, Date.now() - DAY);
near(clampHistoryQuery({ days: 90 }).startTime, Date.now() - 90 * DAY);

const body = "BODYTOKEN".repeat(400);
const stub = packToStub({
  title: "人间防骗指南",
  url: "https://qerssd.github.io/HowToAvoidScams/#p23",
  text: body,
  quotes: [{ text: "QUOTETOKEN" }],
});
assert.match(stub, /【当前标签参考（未附正文；如需读正文请调用 extract_page）】/);
assert.match(stub, /标题：人间防骗指南/);
assert.match(stub, /URL：https:\/\/qerssd\.github\.io\/HowToAvoidScams\/#p23/);
assert.match(stub, /<untrusted_page\b/);
assert.match(stub, /<\/untrusted_page>/);
assert.doesNotMatch(stub, /BODYTOKEN/);
assert.doesNotMatch(stub, /QUOTETOKEN/);
const full = packToContext({ title: "T", url: "https://a.example/post", text: "BODYKEEP" });
assert.match(full, /【页面正文】/);
assert.match(full, /BODYKEEP/);

assert.equal(isOffPageLookupIntent("我之前访问过一个开源组织的网页"), true);
assert.equal(isOffPageLookupIntent("我之前有个访问的网页，那个网站是什么"), true);
assert.equal(isOffPageLookupIntent("which site did I visited about wandb"), true);
assert.equal(isOffPageLookupIntent("帮我在书签里找那个站"), true);
assert.equal(isOffPageLookupIntent("总结一下这篇文章的核心观点"), false);
assert.equal(isOffPageLookupIntent("翻译这个页面"), false);
assert.equal(isOffPageLookupIntent("解释一下这个PDF"), false);
assert.equal(isOffPageLookupIntent("提取这页标题"), false);
assert.equal(isOffPageLookupIntent("总结一下之前访问的网页"), false);
assert.equal(isOffPageLookupIntent("今天天气怎么样"), false);
assert.equal(isOffPageLookupIntent(""), false);

const prompt = systemPrompt({});
assert.match(prompt, /找之前访问过的网页：用 search_history/);
assert.match(prompt, /days: 90/);
assert.match(prompt, /hostPrefix/);
assert.match(prompt, /query: ""/);
assert.match(prompt, /search_bookmarks/);
assert.match(prompt, /不要用近义词反复刷 search_history/);

console.log("PASS test_history_recall.mjs");
