import { createAgentLoop, resolveMaxTurns, MAX_TURNS } from "../lib/agent/loop.js";
import {
  canonicalToolSignature,
  countCodeSearchRuns,
  countDirectoryBrowseRuns,
  countSimilarSearchRuns,
  HISTORY_LOOKUP_LIMIT,
} from "../lib/agent/shell-policy.js";
import {
  classifyToolOutcomeForLedger,
  createChromeToolGate,
  executeChromeToolCalls,
  repeatLimitForTool,
} from "../lib/agent/chrome-loop-tools.js";

const events = [];
const loop = createAgentLoop({
  maxTurns: 4,
  systemPrompt: "test",
  tools: [
    {
      name: "extract_page",
      description: "extract",
      parameters: { type: "object", properties: {} },
      execute: async () => "PAGE_OK",
    },
  ],
  model: {
    async runTurn({ messages }) {
      const last = messages[messages.length - 1];
      if (last.role === "tool") {
        return { content: `FINAL:${last.content}`, toolCalls: [], finishReason: "stop" };
      }
      return {
        content: "",
        finishReason: "tool_calls",
        toolCalls: [{ id: "c1", name: "extract_page", arguments: "{}" }],
      };
    },
  },
});

const out = await loop.run("总结此页", {
  onEvent: (ev) => events.push(ev.type + (ev.name ? `:${ev.name}` : "")),
});

const ok = out.reason === "stop" && out.text === "FINAL:PAGE_OK" && events.includes("tools_done:extract_page");
if (!ok) {
  console.log("FAIL", out, events);
  process.exit(1);
}

const deltas = [];
const emptyTools = createAgentLoop({
  maxTurns: 2,
  systemPrompt: "test",
  tools: undefined,
  model: {
    async runTurn({ onTextDelta, tools }) {
      if (tools && tools.length) throw new Error("expected no tools");
      onTextDelta?.("直出");
      return { content: "直出", toolCalls: [], finishReason: "stop" };
    },
  },
});
const plain = await emptyTools.run("你好", { onTextDelta: (d) => deltas.push(d) });
if (plain.reason !== "stop" || plain.text !== "直出" || deltas.join("") !== "直出") {
  console.log("FAIL plain", plain, deltas);
  process.exit(1);
}

console.log("PASS", out.reason, events);

// A tool-hungry model must spend the last allowed call answering with the
// previous tool result; it must never execute a new batch on that last call.
const assert = (await import('node:assert/strict')).default;
let executions = 0, modelCalls = 0;
const boundaryEvents = [];
const boundary = createAgentLoop({
  maxTurns: 3, systemPrompt: 'Summarize the page.',
  tools: [{ name: 'extract_page', execute: async () => { executions++; return `ARTICLE_EVIDENCE_${executions}`; } }],
  model: { async runTurn({ messages, tools }) {
    modelCalls++;
    if (modelCalls < 3) return { content: 'Looking for more.', toolCalls: [{ id: `b${modelCalls}`, name: 'extract_page', arguments: '{}' }] };
    assert.equal(tools.length, 0);
    assert.ok(messages.every(m => m.role !== 'tool' && !m.tool_calls));
    assert.ok(messages.some(m => String(m.content).includes('ARTICLE_EVIDENCE_2')));
    assert.match(messages.at(-1).content, /最后一轮/);
    return { content: 'Summary from the available evidence.', usage: { promptTokens: 10, completionTokens: 5 } };
  } },
});
const bounded = await boundary.run('Summarize', { onEvent: e => boundaryEvents.push(e) });
assert.equal(modelCalls, 3);
assert.equal(executions, 2);
assert.equal(bounded.reason, 'max_turns');
assert.equal(bounded.text, 'Summary from the available evidence.');
assert.equal(bounded.metrics.totalTokens, 15);
assert.equal(bounded.history.at(-1).content, bounded.text);
assert.equal(boundaryEvents.at(-1).done, true);
for (const broken of [{ content: '', toolCalls: [] }, { content: 'I will keep searching.', toolCalls: [{ name: 'extract_page', arguments: '{}' }] }]) {
  const forced = await createAgentLoop({ maxTurns: 1, systemPrompt: 'test', tools: [{ name: 'extract_page', execute: () => { throw new Error('must not run'); } }], model: { runTurn: async () => broken } }).run('summarize');
  assert.match(forced.text, /尚未得到可交付的完整回答/);
  assert.equal(forced.history.at(-1).tool_calls, undefined);
  assert.equal(forced.traceSteps.some(s => s.type === 'tool_exec'), false);
}
const abort = new AbortController();
abort.abort();
const stopped = await boundary.run('stop', { signal: abort.signal });
assert.equal(stopped.reason, 'abort');
assert.equal(modelCalls, 3);
console.log('PASS bounded final answer, malformed final output, and abort');

assert.equal(resolveMaxTurns(), MAX_TURNS);
assert.equal(resolveMaxTurns(12), 12);
assert.equal(resolveMaxTurns(0), Infinity);
assert.equal(resolveMaxTurns(-1), Infinity);
assert.equal(resolveMaxTurns(Infinity), Infinity);

let uncappedCalls = 0;
const uncapped = createAgentLoop({
  maxTurns: 0,
  systemPrompt: "test",
  tools: [{ name: "extract_page", execute: async () => "OK" }],
  model: {
    async runTurn({ tools }) {
      uncappedCalls += 1;
      if (uncappedCalls < 15) {
        assert.ok(tools.length, "unlimited must keep tools open");
        return { content: "", toolCalls: [{ id: `u${uncappedCalls}`, name: "extract_page", arguments: JSON.stringify({ page: uncappedCalls }) }] };
      }
      return { content: "done after 15", toolCalls: [] };
    },
  },
});
const free = await uncapped.run("go");
assert.equal(free.reason, "stop");
assert.equal(free.text, "done after 15");
assert.equal(uncappedCalls, 15);
assert.doesNotMatch(free.text, /轮次上限/);
console.log("PASS unlimited turns keep tools open");

let repeatExec = 0;
let repeatTurns = 0;
const repeater = createAgentLoop({
  maxTurns: 0,
  systemPrompt: "test",
  tools: [{ name: "extract_page", execute: async () => { repeatExec += 1; return "PAGE"; } }],
  model: {
    async runTurn() {
      repeatTurns += 1;
      if (repeatTurns >= 4) return { content: "done", toolCalls: [] };
      return { content: "", toolCalls: [{ id: `r${repeatTurns}`, name: "extract_page", arguments: "{}" }] };
    },
  },
});
const repeated = await repeater.run("again");
assert.equal(repeatExec, 2, "third identical call must not execute");
assert.equal(repeated.history.filter((m) => m.role === "tool" && /重复/.test(m.content || "")).length, 1);
console.log("PASS repeat tool-call circuit breaker");

let openTurns = 0;
let sawForcedClose = false;
const opener = createAgentLoop({
  maxTurns: 0,
  systemPrompt: "test",
  tools: [{ name: "run_shell", execute: async () => { throw new Error("open must not run"); } }],
  model: {
    async runTurn({ tools }) {
      openTurns += 1;
      if (openTurns >= 4) {
        assert.equal(tools.length, 0, "blocked shell streak must close tools");
        sawForcedClose = true;
        return { content: "ok I will stop", toolCalls: [] };
      }
      return { content: "", toolCalls: [{ id: `o${openTurns}`, name: "run_shell", arguments: JSON.stringify({ command: `open /tmp/dir${openTurns}` }) }] };
    },
  },
});
const opened = await opener.run("看一下目录");
assert.equal(sawForcedClose, true);
assert.ok(opened.history.filter((m) => m.role === "tool" && /已拦截/.test(m.content || "")).length >= 3);
console.log("PASS blocked open streak forces answer");

let lsExec = 0;
let lsTurns = 0;
const walker = createAgentLoop({
  maxTurns: 0,
  systemPrompt: "test",
  tools: [{ name: "run_shell", execute: async () => { lsExec += 1; return "ok"; } }],
  model: {
    async runTurn({ tools }) {
      lsTurns += 1;
      assert.ok(lsTurns < 20, "dir browse must not spin forever");
      if (!tools.length) return { content: "enough", toolCalls: [] };
      return { content: "", toolCalls: [{ id: `l${lsTurns}`, name: "run_shell", arguments: JSON.stringify({ command: `ls /tmp/p${lsTurns}` }) }] };
    },
  },
});
const walked = await walker.run("列目录");
assert.equal(lsExec, 8, "ninth distinct ls must not execute");
assert.ok(walked.history.some((m) => /列目录已/.test(m.content || "")));
console.log("PASS directory browse budget");

let similarExec = 0;
let similarTurns = 0;
const similar = await createAgentLoop({
  maxTurns: 0,
  systemPrompt: "test",
  tools: [{ name: "run_shell", execute: async () => { similarExec += 1; return "hit"; } }],
  model: {
    async runTurn({ tools }) {
      similarTurns += 1;
      if (!tools.length) return { content: "stop search", toolCalls: [] };
      return {
        content: "",
        toolCalls: [{
          id: `sim${similarTurns}`,
          name: "run_shell",
          arguments: JSON.stringify({ command: `rg -n "custom css theme ${similarTurns}" packages` }),
        }],
      };
    },
  },
}).run("css 怎么生效");
assert.equal(similarExec, 2, "third similar rg must not execute");
assert.ok(similar.history.some((m) => /同类搜索/.test(m.content || "")));
console.log("PASS similar rg circuit breaker");

let fatExec = 0;
let fatTurns = 0;
const fat = "x".repeat(7000);
const archived = await createAgentLoop({
  maxTurns: 0,
  systemPrompt: "test",
  tools: [{ name: "run_shell", execute: async () => { fatExec += 1; return fat; } }],
  model: {
    async runTurn({ tools }) {
      fatTurns += 1;
      if (!tools.length) return { content: "read the archive", toolCalls: [] };
      return {
        content: "",
        toolCalls: [{
          id: `fat${fatTurns}`,
          name: "run_shell",
          arguments: JSON.stringify({ command: `rg token${fatTurns}` }),
        }],
      };
    },
  },
}).run("再搜");
assert.equal(fatExec, 2, "third search after two archives must not execute");
assert.ok(archived.history.some((m) => /已归档且未翻页/.test(m.content || "")));
console.log("PASS archived search streak");

let diverseExec = 0;
let diverseTurns = 0;
const words = ["alpha", "bravo", "charlie", "delta", "echo"];
const diverse = await createAgentLoop({
  maxTurns: 0,
  systemPrompt: "test",
  tools: [{ name: "run_shell", execute: async () => { diverseExec += 1; return "ok"; } }],
  model: {
    async runTurn({ tools }) {
      diverseTurns += 1;
      if (!tools.length) return { content: "enough searches", toolCalls: [] };
      const word = words[Math.min(diverseTurns - 1, words.length - 1)];
      return {
        content: "",
        toolCalls: [{
          id: `div${diverseTurns}`,
          name: "run_shell",
          arguments: JSON.stringify({ command: `rg ${word}` }),
        }],
      };
    },
  },
}).run("多搜几次");
assert.equal(diverseExec, 4, "fifth distinct rg must not execute");
assert.ok(diverse.history.some((m) => /代码搜索已/.test(m.content || "")));
console.log("PASS code search budget");

assert.equal(
  canonicalToolSignature("search_history", '{"query":"w"}'),
  canonicalToolSignature("search_history", '{"query":"w","maxResults":20}'),
);
assert.equal(
  canonicalToolSignature("search_history", '{"maxResults":20,"query":"w","days":7}'),
  canonicalToolSignature("search_history", '{"query":"w"}'),
);
assert.notEqual(
  canonicalToolSignature("search_history", '{"query":"w","maxResults":30}'),
  canonicalToolSignature("search_history", '{"query":"w"}'),
);
assert.equal(
  canonicalToolSignature("web_search", '{"text":"cats","newTab":true}'),
  canonicalToolSignature("web_search", '{"text":"cats"}'),
);
assert.notEqual(
  canonicalToolSignature("search_history", '{"query":"w","hostPrefix":"w","days":7}'),
  canonicalToolSignature("search_history", '{"query":"w","hostPrefix":"w"}'),
);
console.log("PASS canonical lookup signatures drop defaults and sort keys");

{
  let histExec = 0;
  let histTurns = 0;
  let sawForceClose = false;
  const historyHit = JSON.stringify([
    { title: "funstuie-bit/neonstartv", url: "https://github.com/funstuie-bit/neonstartv" },
  ]);
  const zombie = await createAgentLoop({
    maxTurns: 0,
    systemPrompt: "test",
    tools: [{
      name: "search_history",
      execute: async () => {
        histExec += 1;
        return historyHit;
      },
    }],
    model: {
      async runTurn({ tools, messages }) {
        histTurns += 1;
        assert.ok(histTurns <= 5, "Trace 2 zombie loop must stop within 2-3 blocked turns");
        if (!tools.length) {
          sawForceClose = true;
          const blob = messages.map((m) => String(m.content || "")).join("\n");
          assert.match(blob, /neonstartv|已取得的工具摘要|上次结果摘要/);
          return { content: "近 7 天历史命中 neonstartv", toolCalls: [] };
        }
        return {
          content: "",
          toolCalls: [{
            id: `zh${histTurns}`,
            name: "search_history",
            arguments: JSON.stringify({ query: "w", maxResults: 30 }),
          }],
        };
      },
    },
  }).run("找回共享 coding-agent 研究的网站");
  assert.equal(histExec, 1, "identical history lookup must not re-execute");
  assert.equal(sawForceClose, true);
  assert.ok(histTurns <= 4, `forceAnswer should close tools by turn 4, got ${histTurns}`);
  const blocked = zombie.history.filter((m) => m.role === "tool" && /已拦截重复工具调用/.test(m.content || ""));
  assert.ok(blocked.length >= 1);
  assert.match(blocked[0].content, /上次结果摘要/);
  assert.match(blocked[0].content, /neonstartv/);
  assert.match(zombie.text, /neonstartv/);
  console.log("PASS Trace 2 repeated search_history digest + forceAnswer");
}

{
  let canonExec = 0;
  let canonTurns = 0;
  const canon = await createAgentLoop({
    maxTurns: 0,
    systemPrompt: "test",
    tools: [{
      name: "search_history",
      execute: async () => {
        canonExec += 1;
        return JSON.stringify([{ title: "CanonHit", url: "https://example.com/canon" }]);
      },
    }],
    model: {
      async runTurn({ tools }) {
        canonTurns += 1;
        if (!tools.length) return { content: "canon done", toolCalls: [] };
        const args = canonTurns === 1
          ? { query: "w" }
          : { query: "w", maxResults: 20 };
        return {
          content: "",
          toolCalls: [{ id: `cn${canonTurns}`, name: "search_history", arguments: JSON.stringify(args) }],
        };
      },
    },
  }).run("canonical");
  assert.equal(canonExec, 1, '{"query":"w"} and default maxResults:20 must share a signature');
  assert.ok(canon.history.some((m) => m.role === "tool" && /已拦截重复工具调用/.test(m.content || "")));
  console.log("PASS canonical signature blocks default maxResults replay");
}

{
  let budgetExec = 0;
  let budgetTurns = 0;
  let budgetClosed = false;
  const budget = await createAgentLoop({
    maxTurns: 0,
    systemPrompt: "test",
    tools: [{
      name: "search_history",
      execute: async (args) => {
        budgetExec += 1;
        return JSON.stringify([{ title: `hit-${args.query}`, url: `https://example.com/${args.query}` }]);
      },
    }],
    model: {
      async runTurn({ tools }) {
        budgetTurns += 1;
        assert.ok(budgetTurns < 20, "history lookup budget must not spin");
        if (!tools.length) {
          budgetClosed = true;
          return { content: "budget answered", toolCalls: [] };
        }
        const start = (budgetTurns - 1) * 3;
        return {
          content: "",
          toolCalls: [0, 1, 2].map((i) => ({
            id: `bd${budgetTurns}_${i}`,
            name: "search_history",
            arguments: JSON.stringify({ query: `q${start + i}` }),
          })),
        };
      },
    },
  }).run("history budget");
  assert.equal(budgetExec, HISTORY_LOOKUP_LIMIT, "history lookups beyond the per-phase limit must not execute");
  assert.equal(budgetClosed, true);
  assert.ok(budget.history.some((m) => /历史\/书签检索上限/.test(m.content || "")));
  console.log("PASS history lookup budget escalation");
}

{
  let searchExec = 0;
  let extractExec = 0;
  let researchTurns = 0;
  const research = await createAgentLoop({
    maxTurns: 0,
    systemPrompt: "test",
    tools: [
      {
        name: "web_search",
        execute: async (args) => {
          searchExec += 1;
          return JSON.stringify({ text: args.text, tabId: searchExec });
        },
      },
      {
        name: "extract_page",
        execute: async (args) => {
          extractExec += 1;
          return `PAGE ${args.tabId} https://example.com/r/${args.tabId}`;
        },
      },
    ],
    model: {
      async runTurn({ tools }) {
        researchTurns += 1;
        assert.ok(tools.length, "deep research must keep tools open");
        if (researchTurns > 10) return { content: "research done", toolCalls: [] };
        if (researchTurns % 2 === 1) {
          return {
            content: "",
            toolCalls: [{
              id: `ws${researchTurns}`,
              name: "web_search",
              arguments: JSON.stringify({ text: `topic-${researchTurns}` }),
            }],
          };
        }
        return {
          content: "",
          toolCalls: [{
            id: `ex${researchTurns}`,
            name: "extract_page",
            arguments: JSON.stringify({ tabId: researchTurns }),
          }],
        };
      },
    },
  }).run("deep research");
  assert.equal(research.reason, "stop");
  assert.equal(research.text, "research done");
  assert.equal(searchExec, 5);
  assert.equal(extractExec, 5);
  console.log("PASS deep research web_search + extract_page does not forceAnswer");
}

{
  let fillExec = 0;
  let pageExec = 0;
  let formTurns = 0;
  const form = await createAgentLoop({
    maxTurns: 0,
    systemPrompt: "test",
    tools: [
      {
        name: "fill",
        execute: async (args) => {
          fillExec += 1;
          return `filled ${args.selector}`;
        },
      },
      {
        name: "click",
        execute: async (args) => `clicked ${args.selector}`,
      },
      {
        name: "read_tool_page",
        execute: async (args) => {
          pageExec += 1;
          return `page ${args.page} of ${args.handle}`;
        },
      },
    ],
    model: {
      async runTurn({ tools }) {
        formTurns += 1;
        assert.ok(tools.length, "form filling and pagination must keep tools open");
        if (formTurns <= 10) {
          return {
            content: "",
            toolCalls: [{
              id: `fl${formTurns}`,
              name: "fill",
              arguments: JSON.stringify({ selector: `#sku-${formTurns}`, value: `v${formTurns}` }),
            }],
          };
        }
        if (formTurns <= 15) {
          const page = formTurns - 10;
          return {
            content: "",
            toolCalls: [{
              id: `pg${page}`,
              name: "read_tool_page",
              arguments: JSON.stringify({ handle: "art_form_page", page }),
            }],
          };
        }
        return { content: "form done", toolCalls: [] };
      },
    },
  }).run("fill form");
  assert.equal(form.reason, "stop");
  assert.equal(form.text, "form done");
  assert.equal(fillExec, 10);
  assert.equal(pageExec, 5);
  console.log("PASS form-filling mutations + pagination do not forceAnswer");
}

{
  let dupTurns = 0;
  let sawClose = false;
  const dupLoop = await createAgentLoop({
    maxTurns: 0,
    systemPrompt: "test",
    tools: [{ name: "extract_page", execute: async () => "PAGE" }],
    model: {
      async runTurn({ tools }) {
        dupTurns += 1;
        assert.ok(dupTurns <= 5, "non-lookup duplicate loop must close tools within 5 turns");
        if (!tools.length) {
          sawClose = true;
          return { content: "stopped duplicate extract", toolCalls: [] };
        }
        return {
          content: "",
          toolCalls: [{ id: `dup${dupTurns}`, name: "extract_page", arguments: "{}" }],
        };
      },
    },
  }).run("dup extract");
  assert.equal(sawClose, true);
  assert.ok(dupTurns <= 5, `duplicate extract_page must close within 5 turns, got ${dupTurns}`);
  const dupBlocked = dupLoop.history.filter((m) => m.role === "tool" && /已拦截重复工具调用/.test(m.content || ""));
  assert.ok(dupBlocked.length >= 1);
  assert.ok(dupBlocked.length < 16, "must not stay open for 16 duplicate blocks");
  console.log("PASS non-lookup duplicate extract_page closes tools");
}

{
  let clickExec = 0;
  let extractExec = 0;
  let pageTurns = 0;
  const paged = await createAgentLoop({
    maxTurns: 0,
    systemPrompt: "test",
    tools: [
      {
        name: "click",
        execute: async (args) => {
          clickExec += 1;
          return `clicked ${args.selector} page ${clickExec}`;
        },
      },
      {
        name: "extract_page",
        execute: async () => {
          extractExec += 1;
          return `PAGE ${extractExec}`;
        },
      },
    ],
    model: {
      async runTurn({ tools }) {
        pageTurns += 1;
        assert.ok(tools.length, "click pagination must keep tools open");
        if (pageTurns <= 6) {
          return {
            content: "",
            toolCalls: [
              {
                id: `clk${pageTurns}`,
                name: "click",
                arguments: JSON.stringify({ selector: ".next-page" }),
              },
              {
                id: `ext${pageTurns}`,
                name: "extract_page",
                arguments: "{}",
              },
            ],
          };
        }
        return { content: "clicked through 6 pages", toolCalls: [] };
      },
    },
  }).run("paginate by click");
  assert.equal(paged.reason, "stop");
  assert.equal(paged.text, "clicked through 6 pages");
  assert.equal(clickExec, 6);
  assert.equal(extractExec, 6);
  assert.equal(paged.traceSteps.some((s) => s.forceAnswerReason), false);
  console.log("PASS click next-page pagination does not forceAnswer");
}

{
  let scrollExec = 0;
  let scrollTurns = 0;
  const scrolled = await createAgentLoop({
    maxTurns: 0,
    systemPrompt: "test",
    tools: [{
      name: "scroll_page",
      execute: async (args) => {
        scrollExec += 1;
        return `scrolled ${args.direction} ${scrollExec}`;
      },
    }],
    model: {
      async runTurn({ tools }) {
        scrollTurns += 1;
        assert.ok(tools.length, "scroll pagination must keep tools open");
        if (scrollTurns <= 6) {
          return {
            content: "",
            toolCalls: [{
              id: `sc${scrollTurns}`,
              name: "scroll_page",
              arguments: JSON.stringify({ direction: "down" }),
            }],
          };
        }
        return { content: "scrolled 6 times", toolCalls: [] };
      },
    },
  }).run("scroll pages");
  assert.equal(scrolled.reason, "stop");
  assert.equal(scrolled.text, "scrolled 6 times");
  assert.equal(scrollExec, 6);
  assert.equal(scrolled.traceSteps.some((s) => s.forceAnswerReason), false);
  console.log("PASS consecutive scroll_page pagination does not forceAnswer");
}

{
  let searchExec = 0;
  let searchTurns = 0;
  const searched = await createAgentLoop({
    maxTurns: 0,
    systemPrompt: "test",
    tools: [{
      name: "web_search",
      execute: async (args) => {
        searchExec += 1;
        return JSON.stringify({
          text: args.text,
          page: args.page,
          results: [{ title: `hit-${args.page}`, url: `https://example.com/traces/${args.page}` }],
        });
      },
    }],
    model: {
      async runTurn({ tools }) {
        searchTurns += 1;
        assert.ok(tools.length, "web_search pagination must keep tools open");
        if (searchTurns <= 8) {
          return {
            content: "",
            toolCalls: [{
              id: `ws${searchTurns}`,
              name: "web_search",
              arguments: JSON.stringify({ text: "agent traces", page: searchTurns }),
            }],
          };
        }
        return { content: "searched 8 pages", toolCalls: [] };
      },
    },
  }).run("search pages");
  assert.equal(searched.reason, "stop");
  assert.equal(searched.text, "searched 8 pages");
  assert.equal(searchExec, 8);
  assert.equal(searched.traceSteps.some((s) => s.forceAnswerReason), false);
  console.log("PASS web_search page pagination does not forceAnswer");
}

{
  let readExec = 0;
  let readTurns = 0;
  const readPages = await createAgentLoop({
    maxTurns: 0,
    systemPrompt: "test",
    tools: [{
      name: "read_tool_page",
      execute: async (args) => {
        readExec += 1;
        return `page ${args.page} of ${args.handle}`;
      },
    }],
    model: {
      async runTurn({ tools }) {
        readTurns += 1;
        assert.ok(tools.length, "read_tool_page pagination must keep tools open");
        if (readTurns <= 10) {
          return {
            content: "",
            toolCalls: [{
              id: `rp${readTurns}`,
              name: "read_tool_page",
              arguments: JSON.stringify({ handle: "art_big", page: readTurns }),
            }],
          };
        }
        return { content: "read 10 pages", toolCalls: [] };
      },
    },
  }).run("read artifact pages");
  assert.equal(readPages.reason, "stop");
  assert.equal(readPages.text, "read 10 pages");
  assert.equal(readExec, 10);
  assert.equal(readPages.traceSteps.some((s) => s.forceAnswerReason), false);
  console.log("PASS read_tool_page pagination does not forceAnswer");
}

{
  let stuckExec = 0;
  let stuckTurns = 0;
  const stuck = await createAgentLoop({
    maxTurns: 0,
    systemPrompt: "test",
    tools: [{
      name: "click",
      execute: async () => {
        stuckExec += 1;
        return "clicked #submit";
      },
    }],
    model: {
      async runTurn({ tools }) {
        stuckTurns += 1;
        assert.ok(stuckTurns <= 6, "stuck identical clicks must not keep executing");
        if (!tools.length) return { content: "stopped stuck clicks", toolCalls: [] };
        return {
          content: "",
          toolCalls: [{
            id: `st${stuckTurns}`,
            name: "click",
            arguments: JSON.stringify({ selector: "#submit" }),
          }],
        };
      },
    },
  }).run("click submit");
  assert.equal(stuckExec, 2, "identical non-pagination clicks must still cap at 2");
  assert.ok(stuck.history.some((m) => m.role === "tool" && /已拦截重复工具调用/.test(m.content || "")));
  console.log("PASS stuck identical clicks still cap at repeat limit");
}

{
  const hitQueries = new Set(["w", "agent", "coding"]);
  let fanExec = 0;
  let fanTurns = 0;
  let turn2ToolsOpen = false;
  const fan = await createAgentLoop({
    maxTurns: 0,
    systemPrompt: "test",
    tools: [
      {
        name: "search_bookmarks",
        execute: async (args) => {
          fanExec += 1;
          if (!hitQueries.has(String(args.query || ""))) return "0 hits";
          return JSON.stringify([{ title: `bm-${args.query}`, url: `https://example.com/bm/${args.query}` }]);
        },
      },
      {
        name: "search_history",
        execute: async (args) => {
          fanExec += 1;
          if (!hitQueries.has(String(args.query || ""))) return "0 hits";
          return JSON.stringify([{ title: `hist-${args.query}`, url: `https://example.com/hist/${args.query}` }]);
        },
      },
    ],
    model: {
      async runTurn({ tools }) {
        fanTurns += 1;
        if (fanTurns === 1) {
          return {
            content: "",
            toolCalls: [
              { id: "fan-bm", name: "search_bookmarks", arguments: JSON.stringify({ query: "w" }) },
              { id: "fan-agent", name: "search_history", arguments: JSON.stringify({ query: "agent" }) },
              { id: "fan-coding", name: "search_history", arguments: JSON.stringify({ query: "coding" }) },
              { id: "fan-claude", name: "search_history", arguments: JSON.stringify({ query: "claude" }) },
              { id: "fan-plan", name: "search_history", arguments: JSON.stringify({ query: "plan" }) },
              { id: "fan-share", name: "search_history", arguments: JSON.stringify({ query: "share" }) },
              { id: "fan-pool", name: "search_history", arguments: JSON.stringify({ query: "pool" }) },
              { id: "fan-quota", name: "search_history", arguments: JSON.stringify({ query: "quota" }) },
              { id: "fan-multi", name: "search_history", arguments: JSON.stringify({ days: 90, hostPrefix: "w", query: "multi" }) },
              { id: "fan-community", name: "search_history", arguments: JSON.stringify({ days: 90, hostPrefix: "w", query: "community" }) },
            ],
          };
        }
        if (fanTurns === 2) {
          turn2ToolsOpen = tools.length > 0;
          return { content: "fan-out answered", toolCalls: [] };
        }
        return { content: "fan-out answered", toolCalls: [] };
      },
    },
  }).run("exploratory fan-out");
  assert.equal(fanExec, 10, "all 10 distinct exploratory lookups must execute");
  assert.equal(fan.history.filter((m) => m.role === "tool" && /已拦截/.test(m.content || "")).length, 0);
  assert.equal(turn2ToolsOpen, true, "Turn 2 must keep tools open after a mixed empty/hit fan-out");
  assert.equal(fan.text, "fan-out answered");
  console.log("PASS distinct exploratory history/bookmark fan-out is not blocked");
}

{
  let phaseExec = 0;
  let extractExec = 0;
  let phaseTurns = 0;
  const phase = await createAgentLoop({
    maxTurns: 0,
    systemPrompt: "test",
    tools: [
      {
        name: "search_history",
        execute: async (args) => {
          phaseExec += 1;
          return JSON.stringify([{ title: `hit-${args.query}`, url: `https://example.com/phase/${args.query}` }]);
        },
      },
      {
        name: "extract_page",
        execute: async () => {
          extractExec += 1;
          return "PAGE_OK";
        },
      },
    ],
    model: {
      async runTurn({ tools }) {
        phaseTurns += 1;
        if (!tools.length) return { content: "phase answered", toolCalls: [] };
        if (phaseTurns === 1) {
          return {
            content: "",
            toolCalls: Array.from({ length: 20 }, (_, i) => ({
              id: `p1-${i}`,
              name: "search_history",
              arguments: JSON.stringify({ query: `phase-a-${i}` }),
            })),
          };
        }
        if (phaseTurns === 2) {
          return { content: "", toolCalls: [{ id: "p-read", name: "extract_page", arguments: "{}" }] };
        }
        if (phaseTurns === 3) {
          return {
            content: "",
            toolCalls: Array.from({ length: 20 }, (_, i) => ({
              id: `p2-${i}`,
              name: "search_history",
              arguments: JSON.stringify({ query: `phase-b-${i}` }),
            })),
          };
        }
        return { content: "phase answered", toolCalls: [] };
      },
    },
  }).run("per-phase history budget");
  assert.equal(phaseExec, 40, "reading a page must reset the history lookup budget");
  assert.equal(extractExec, 1);
  assert.equal(phase.history.filter((m) => m.role === "tool" && /历史\/书签检索上限/.test(m.content || "")).length, 0);
  assert.equal(phase.text, "phase answered");
  console.log("PASS extract_page resets per-phase history lookup budget");
}

{
  let emptyTurnExec = 0;
  let emptyTurn = 0;
  let emptyTurn2Open = false;
  await createAgentLoop({
    maxTurns: 0,
    systemPrompt: "test",
    tools: [{
      name: "search_history",
      execute: async () => {
        emptyTurnExec += 1;
        return "0 hits";
      },
    }],
    model: {
      async runTurn({ tools }) {
        emptyTurn += 1;
        if (emptyTurn === 1) {
          return {
            content: "",
            toolCalls: Array.from({ length: 8 }, (_, i) => ({
              id: `empty-fan-${i}`,
              name: "search_history",
              arguments: JSON.stringify({ query: `empty-fan-${i}` }),
            })),
          };
        }
        emptyTurn2Open = tools.length > 0;
        return { content: "empty fan-out still open", toolCalls: [] };
      },
    },
  }).run("one empty fan-out turn");
  assert.equal(emptyTurnExec, 8);
  assert.equal(emptyTurn2Open, true, "one turn of 8 empty lookups must not forceAnswer");
  console.log("PASS one empty lookup turn does not trip empty_lookup_streak");
}

{
  let emptyStreakTurns = 0;
  let emptyStreakClosed = false;
  const emptyStreak = await createAgentLoop({
    maxTurns: 0,
    systemPrompt: "test",
    tools: [{
      name: "search_history",
      execute: async (args) => `0 hits for ${args.query}`,
    }],
    model: {
      async runTurn({ tools }) {
        emptyStreakTurns += 1;
        assert.ok(emptyStreakTurns <= 8, "empty lookup streak must close tools");
        if (!tools.length) {
          emptyStreakClosed = true;
          return { content: "", toolCalls: [{ id: "empty-force", name: "search_history", arguments: "{}" }] };
        }
        return {
          content: "",
          toolCalls: [{
            id: `empty-streak-${emptyStreakTurns}`,
            name: "search_history",
            arguments: JSON.stringify({ query: `empty-streak-${emptyStreakTurns}` }),
          }],
        };
      },
    },
  }).run("empty lookup streak");
  assert.equal(emptyStreakClosed, true);
  assert.match(emptyStreak.text, /已达到本阶段检索上限或连续无新增结果/);
  console.log("PASS six all-empty lookup turns trip empty_lookup_streak");
}

{
  let spinTurns = 0;
  let spinClosed = false;
  const spin = await createAgentLoop({
    maxTurns: 0,
    systemPrompt: "test",
    tools: [{
      name: "search_history",
      execute: async (args) => `MATCH:${args.query}`,
    }],
    model: {
      async runTurn({ tools }) {
        spinTurns += 1;
        assert.ok(spinTurns <= 8, "zero-fresh lookup turns must close tools");
        if (!tools.length) {
          spinClosed = true;
          return { content: "spin stopped", toolCalls: [] };
        }
        return {
          content: "",
          toolCalls: [{
            id: `spin-${spinTurns}`,
            name: "search_history",
            arguments: JSON.stringify({ query: `spin-${spinTurns}` }),
          }],
        };
      },
    },
  }).run("same lookup rounds");
  assert.equal(spinClosed, true);
  assert.ok(spinTurns <= 8);
  console.log("PASS six zero-fresh lookup turns trip same_lookup_rounds");
}

function historyHeader({
  query = "w", days = 90, hostPrefix = "", hitCount = 3, cap = 100,
  truncated = false, broadened = false, digest = "HISTORY_DIGEST",
} = {}) {
  const hostField = hostPrefix ? ` hostPrefix=${JSON.stringify(hostPrefix)}` : "";
  const broadenedField = broadened ? " broadenedFrom=7" : "";
  return `history query=${JSON.stringify(query)} days=${days}${hostField} returned=${hitCount} cap=${cap} truncated=${truncated} broadened=${broadened}${broadenedField}\n${digest}`;
}

function toolResultsOf(history) {
  return history.filter((m) => m.role === "tool").map((m) => String(m.content || ""));
}

{
  let histExec = 0;
  let turns = 0;
  const digest = "CACHED_DIGEST_CODING_AGENT https://history.example/coding-agent";
  const semantic = await createAgentLoop({
    maxTurns: 0,
    systemPrompt: "test",
    tools: [{
      name: "search_history",
      execute: async () => {
        histExec += 1;
        return historyHeader({ query: "coding agent", days: 7, hitCount: 1, cap: 20, digest });
      },
    }],
    model: {
      async runTurn({ tools }) {
        turns += 1;
        if (!tools.length) return { content: "used cached semantic digest", toolCalls: [] };
        if (turns === 1) {
          return { content: "", toolCalls: [{ id: "sem-1", name: "search_history", arguments: JSON.stringify({ query: "Coding  Agent" }) }] };
        }
        if (turns === 2) {
          return { content: "", toolCalls: [{ id: "sem-2", name: "search_history", arguments: JSON.stringify({ query: "agent coding" }) }] };
        }
        return { content: "used cached semantic digest", toolCalls: [] };
      },
    },
  }).run("semantic query duplicate");
  assert.equal(histExec, 1, "token-order/case/whitespace variants must not re-execute");
  const blocked = toolResultsOf(semantic.history).filter((text) => /已拦截重复工具调用/.test(text));
  assert.ok(blocked.length >= 1);
  assert.match(blocked[0], /上次结果摘要/);
  assert.match(blocked[0], /CACHED_DIGEST_CODING_AGENT/);
  console.log("PASS semantic search_history query variants are blocked with cached digest");
}

{
  let histExec = 0;
  let turns = 0;
  const digest = "CACHED_DIGEST_WANDB https://wandb.ai/home";
  const hosts = await createAgentLoop({
    maxTurns: 0,
    systemPrompt: "test",
    tools: [{
      name: "search_history",
      execute: async () => {
        histExec += 1;
        return historyHeader({ query: "", hostPrefix: "wandb.ai", days: 30, hitCount: 1, cap: 20, digest });
      },
    }],
    model: {
      async runTurn({ tools }) {
        turns += 1;
        if (!tools.length) return { content: "used cached host digest", toolCalls: [] };
        if (turns === 1) {
          return { content: "", toolCalls: [{ id: "host-1", name: "search_history", arguments: JSON.stringify({ query: "", hostPrefix: "www.Wandb.ai" }) }] };
        }
        if (turns === 2) {
          return { content: "", toolCalls: [{ id: "host-2", name: "search_history", arguments: JSON.stringify({ query: "", hostPrefix: "wandb.ai" }) }] };
        }
        return { content: "used cached host digest", toolCalls: [] };
      },
    },
  }).run("semantic hostPrefix duplicate");
  assert.equal(histExec, 1, "www-stripped hostPrefix variants must not re-execute");
  const blocked = toolResultsOf(hosts.history).filter((text) => /已拦截重复工具调用/.test(text));
  assert.ok(blocked.length >= 1);
  assert.match(blocked[0], /上次结果摘要/);
  assert.match(blocked[0], /CACHED_DIGEST_WANDB/);
  console.log("PASS semantic hostPrefix www variants are blocked with cached digest");
}

{
  let histExec = 0;
  const digest = "CACHED_DIGEST_SAME_TURN https://history.example/agent";
  const batch = await createAgentLoop({
    maxTurns: 0,
    systemPrompt: "test",
    tools: [{
      name: "search_history",
      execute: async () => {
        histExec += 1;
        return historyHeader({ query: "agent", days: 7, hitCount: 1, cap: 20, digest });
      },
    }],
    model: {
      async runTurn({ tools, messages }) {
        const last = messages[messages.length - 1];
        if (!tools.length || last.role === "tool") return { content: "same-turn batch answered", toolCalls: [] };
        return {
          content: "",
          toolCalls: [
            { id: "batch-1", name: "search_history", arguments: JSON.stringify({ query: "Agent" }) },
            { id: "batch-2", name: "search_history", arguments: JSON.stringify({ query: "agent " }) },
          ],
        };
      },
    },
  }).run("same-turn semantic batch");
  assert.equal(histExec, 1, "second semantic duplicate in the same turn must not execute");
  const results = toolResultsOf(batch.history);
  assert.equal(results.length, 2);
  assert.match(results[0], /CACHED_DIGEST_SAME_TURN/);
  assert.match(results[1], /已拦截重复工具调用/);
  assert.match(results[1], /上次结果摘要/);
  assert.match(results[1], /CACHED_DIGEST_SAME_TURN/);
  console.log("PASS same-turn batch semantic duplicate blocks the second call");
}

{
  let histExec = 0;
  let turns = 0;
  const digest = "WIDE_SCOPE_DIGEST https://history.example/w";
  const covered = await createAgentLoop({
    maxTurns: 0,
    systemPrompt: "test",
    tools: [{
      name: "search_history",
      execute: async (args) => {
        histExec += 1;
        return historyHeader({
          query: "w",
          days: args.days ?? 7,
          hitCount: 3,
          cap: args.maxResults ?? 20,
          digest,
        });
      },
    }],
    model: {
      async runTurn({ tools }) {
        turns += 1;
        if (!tools.length) return { content: "narrower window already covered", toolCalls: [] };
        if (turns === 1) {
          return { content: "", toolCalls: [{ id: "wide-1", name: "search_history", arguments: JSON.stringify({ query: "w", days: 90, maxResults: 100 }) }] };
        }
        if (turns === 2) {
          return { content: "", toolCalls: [{ id: "wide-2", name: "search_history", arguments: JSON.stringify({ query: "w", days: 7 }) }] };
        }
        return { content: "narrower window already covered", toolCalls: [] };
      },
    },
  }).run("subsume narrower days");
  assert.equal(histExec, 1, "days=7 is covered by a complete 90-day listing");
  const blocked = toolResultsOf(covered.history).find((text) => /已拦截重复工具调用/.test(text));
  assert.ok(blocked);
  assert.match(blocked, /覆盖|已覆盖|范围/);
  assert.match(blocked, /上次结果摘要/);
  assert.match(blocked, /WIDE_SCOPE_DIGEST/);
  console.log("PASS complete 90-day history listing subsumes a later 7-day query");
}

{
  let histExec = 0;
  let turns = 0;
  const digest = "BROADENED_EMPTY_DIGEST 0 hits.";
  const broadened = await createAgentLoop({
    maxTurns: 0,
    systemPrompt: "test",
    tools: [{
      name: "search_history",
      execute: async () => {
        histExec += 1;
        return historyHeader({ query: "w", days: 90, hitCount: 0, cap: 20, truncated: false, broadened: true, digest });
      },
    }],
    model: {
      async runTurn({ tools }) {
        turns += 1;
        if (!tools.length) return { content: "broadened empty already covered", toolCalls: [] };
        if (turns === 1) {
          return { content: "", toolCalls: [{ id: "br-1", name: "search_history", arguments: JSON.stringify({ query: "w" }) }] };
        }
        if (turns === 2) {
          return { content: "", toolCalls: [{ id: "br-2", name: "search_history", arguments: JSON.stringify({ query: "w", days: 90 }) }] };
        }
        return { content: "broadened empty already covered", toolCalls: [] };
      },
    },
  }).run("subsume broadened empty");
  assert.equal(histExec, 1, "broadened 90-day empty result already covers days=90");
  const blocked = toolResultsOf(broadened.history).find((text) => /已拦截重复工具调用/.test(text));
  assert.ok(blocked);
  assert.match(blocked, /上次结果摘要/);
  assert.match(blocked, /BROADENED_EMPTY_DIGEST|0 hits/);
  console.log("PASS broadened empty history result subsumes a later 90-day retry");
}

{
  let histExec = 0;
  let turns = 0;
  const widened = await createAgentLoop({
    maxTurns: 0,
    systemPrompt: "test",
    tools: [{
      name: "search_history",
      execute: async (args) => {
        histExec += 1;
        const truncated = (args.days ?? 7) === 7;
        return historyHeader({
          query: "w",
          days: args.days ?? 7,
          hitCount: truncated ? 20 : 40,
          cap: args.maxResults ?? 20,
          truncated,
          digest: truncated ? "TRUNCATED_NARROW_DIGEST" : "WIDENED_HISTORY_DIGEST https://history.example/w/wide",
        });
      },
    }],
    model: {
      async runTurn({ tools }) {
        turns += 1;
        if (!tools.length) return { content: "widened after truncated listing", toolCalls: [] };
        if (turns === 1) {
          return { content: "", toolCalls: [{ id: "wid-1", name: "search_history", arguments: JSON.stringify({ query: "w", days: 7, maxResults: 20 }) }] };
        }
        if (turns === 2) {
          return { content: "", toolCalls: [{ id: "wid-2", name: "search_history", arguments: JSON.stringify({ query: "w", days: 90, maxResults: 100 }) }] };
        }
        return { content: "widened after truncated listing", toolCalls: [] };
      },
    },
  }).run("allow widened history");
  assert.equal(histExec, 2, "truncated 7-day listing must not block a wider 90-day retry");
  assert.equal(toolResultsOf(widened.history).filter((text) => /已拦截重复工具调用/.test(text)).length, 0);
  assert.match(toolResultsOf(widened.history).at(-1), /WIDENED_HISTORY_DIGEST/);
  console.log("PASS truncated history listing still allows a wider days/maxResults retry");
}

{
  let histExec = 0;
  let turns = 0;
  const digest = "HOST_LISTING_DIGEST https://history.example/w/listing";
  const listing = await createAgentLoop({
    maxTurns: 0,
    systemPrompt: "test",
    tools: [{
      name: "search_history",
      execute: async (args) => {
        histExec += 1;
        return historyHeader({
          query: args.query ?? "",
          days: args.days ?? 90,
          hostPrefix: args.hostPrefix ?? "w",
          hitCount: 4,
          cap: args.maxResults ?? 20,
          digest,
        });
      },
    }],
    model: {
      async runTurn({ tools }) {
        turns += 1;
        if (!tools.length) return { content: "listing already covered later query", toolCalls: [] };
        if (turns === 1) {
          return { content: "", toolCalls: [{ id: "list-1", name: "search_history", arguments: JSON.stringify({ query: "", hostPrefix: "w", days: 90, maxResults: 100 }) }] };
        }
        if (turns === 2) {
          return { content: "", toolCalls: [{ id: "list-2", name: "search_history", arguments: JSON.stringify({ query: "multi", hostPrefix: "w", days: 90 }) }] };
        }
        return { content: "listing already covered later query", toolCalls: [] };
      },
    },
  }).run("subsume complete host listing");
  assert.equal(histExec, 1, "complete empty-query host listing covers a later query on that host");
  const blocked = toolResultsOf(listing.history).find((text) => /已拦截重复工具调用/.test(text));
  assert.ok(blocked);
  assert.match(blocked, /完整历史列表|覆盖/);
  assert.match(blocked, /上次结果摘要/);
  assert.match(blocked, /HOST_LISTING_DIGEST/);
  console.log("PASS complete host listing subsumes a later query on the same host");
}

{
  let listExec = 0;
  let openExec = 0;
  let closeExec = 0;
  let turns = 0;
  const mutated = await createAgentLoop({
    maxTurns: 0,
    systemPrompt: "test",
    tools: [
      { name: "list_tabs", execute: async () => { listExec += 1; return `TABS_${listExec}`; } },
      { name: "open_tab", execute: async () => { openExec += 1; return "opened https://a.test tabId=2"; } },
      { name: "close_tab", execute: async () => { closeExec += 1; return "closed tab 2"; } },
    ],
    model: {
      async runTurn({ tools }) {
        turns += 1;
        if (!tools.length) return { content: "tab mutations refreshed list_tabs", toolCalls: [] };
        const plan = [
          ["list_tabs", {}],
          ["open_tab", { url: "https://a.test" }],
          ["list_tabs", {}],
          ["close_tab", { tabId: 2 }],
          ["list_tabs", {}],
        ];
        if (turns <= plan.length) {
          const [name, args] = plan[turns - 1];
          return { content: "", toolCalls: [{ id: `tab-${turns}`, name, arguments: JSON.stringify(args) }] };
        }
        return { content: "tab mutations refreshed list_tabs", toolCalls: [] };
      },
    },
  }).run("list_tabs after mutations");
  assert.equal(listExec, 3, "each list_tabs after a real tab mutation must execute");
  assert.equal(openExec, 1);
  assert.equal(closeExec, 1);
  assert.equal(toolResultsOf(mutated.history).filter((text) => /已拦截重复工具调用/.test(text)).length, 0);
  console.log("PASS list_tabs re-executes after open_tab and close_tab");
}

{
  let listExec = 0;
  let turns = 0;
  const stuckTabs = await createAgentLoop({
    maxTurns: 0,
    systemPrompt: "test",
    tools: [{ name: "list_tabs", execute: async () => { listExec += 1; return "TABS_STABLE"; } }],
    model: {
      async runTurn({ tools }) {
        turns += 1;
        if (!tools.length) return { content: "stopped repeated list_tabs", toolCalls: [] };
        if (turns <= 3) {
          return { content: "", toolCalls: [{ id: `lt-${turns}`, name: "list_tabs", arguments: "{}" }] };
        }
        return { content: "stopped repeated list_tabs", toolCalls: [] };
      },
    },
  }).run("list_tabs without mutations");
  assert.equal(listExec, 2, "third identical list_tabs with no mutation must not execute");
  assert.ok(toolResultsOf(stuckTabs.history).some((text) => /已拦截重复工具调用/.test(text)));
  console.log("PASS three back-to-back list_tabs without mutations blocks the third");
}

{
  let readExec = 0;
  let shellExec = 0;
  let turns = 0;
  const fsEpoch = await createAgentLoop({
    maxTurns: 0,
    systemPrompt: "test",
    tools: [
      { name: "read_file", execute: async () => { readExec += 1; return `FILE_BODY_${readExec}`; } },
      { name: "run_shell", execute: async () => { shellExec += 1; return "wrote a.js"; } },
    ],
    model: {
      async runTurn({ tools }) {
        turns += 1;
        if (!tools.length) return { content: "reread after shell write", toolCalls: [] };
        if (turns === 1) return { content: "", toolCalls: [{ id: "rf-1", name: "read_file", arguments: JSON.stringify({ path: "a.js" }) }] };
        if (turns === 2) return { content: "", toolCalls: [{ id: "sh-1", name: "run_shell", arguments: JSON.stringify({ command: "echo x > a.js" }) }] };
        if (turns === 3) return { content: "", toolCalls: [{ id: "rf-2", name: "read_file", arguments: JSON.stringify({ path: "a.js" }) }] };
        return { content: "reread after shell write", toolCalls: [] };
      },
    },
  }).run("read_file after fs mutation");
  assert.equal(readExec, 2, "read_file must re-execute after a filesystem mutation");
  assert.equal(shellExec, 1);
  assert.equal(toolResultsOf(fsEpoch.history).filter((text) => /已拦截重复工具调用/.test(text)).length, 0);
  console.log("PASS read_file is allowed again after run_shell mutates the file");
}

{
  let extractExec = 0;
  let clickExec = 0;
  let turns = 0;
  const isolated = await createAgentLoop({
    maxTurns: 0,
    systemPrompt: "test",
    tools: [
      { name: "extract_page", execute: async (args) => { extractExec += 1; return `PAGE_TAB_${args.tabId}_${extractExec}`; } },
      { name: "click", execute: async (args) => { clickExec += 1; return `clicked ${args.selector} tab ${args.tabId}`; } },
    ],
    model: {
      async runTurn({ tools }) {
        turns += 1;
        if (!tools.length) return { content: "tab-scoped extract isolation held", toolCalls: [] };
        const plan = [
          ["extract_page", { tabId: 5 }],
          ["extract_page", { tabId: 5 }],
          ["click", { tabId: 9, selector: "#other" }],
          ["extract_page", { tabId: 5 }],
          ["click", { tabId: 5, selector: "#btn" }],
          ["extract_page", { tabId: 5 }],
        ];
        if (turns <= plan.length) {
          const [name, args] = plan[turns - 1];
          return { content: "", toolCalls: [{ id: `dom-${turns}`, name, arguments: JSON.stringify(args) }] };
        }
        return { content: "tab-scoped extract isolation held", toolCalls: [] };
      },
    },
  }).run("tab-scoped DOM isolation");
  assert.equal(extractExec, 3, "tab 5 extract stays blocked after an unrelated tab click, then runs after tab 5 mutates");
  assert.equal(clickExec, 2);
  const blocked = toolResultsOf(isolated.history).filter((text) => /已拦截重复工具调用/.test(text));
  assert.equal(blocked.length, 1, "only the extract after the untouched tab-9 click is blocked");
  console.log("PASS tab-scoped DOM epoch isolates extract_page across tab mutations");
}

{
  let readExec = 0;
  let turns = 0;
  const retried = await createAgentLoop({
    maxTurns: 0,
    systemPrompt: "test",
    tools: [{
      name: "read_file",
      execute: async () => {
        readExec += 1;
        if (readExec === 1) throw new Error("transient timeout");
        return "FILE_AFTER_RETRY";
      },
    }],
    model: {
      async runTurn({ tools }) {
        turns += 1;
        if (!tools.length) return { content: "retry succeeded", toolCalls: [] };
        if (turns <= 2) {
          return { content: "", toolCalls: [{ id: `retry-${turns}`, name: "read_file", arguments: JSON.stringify({ path: "a.js" }) }] };
        }
        return { content: "retry succeeded", toolCalls: [] };
      },
    },
  }).run("transient error retry");
  assert.equal(readExec, 2, "a transient timeout must not consume the duplicate budget");
  const results = toolResultsOf(retried.history);
  assert.match(results[0], /transient timeout/);
  assert.equal(results[1], "FILE_AFTER_RETRY");
  assert.equal(results.filter((text) => /已拦截重复工具调用/.test(text)).length, 0);
  console.log("PASS transient tool timeout can be retried with the same arguments");
}

{
  let clickExec = 0;
  let extractExec = 0;
  let turns = 0;
  const paged = await createAgentLoop({
    maxTurns: 0,
    systemPrompt: "test",
    tools: [
      {
        name: "click",
        execute: async (args) => {
          clickExec += 1;
          return `clicked ${args.selector} page ${clickExec}`;
        },
      },
      {
        name: "extract_page",
        execute: async () => {
          extractExec += 1;
          return `PAGE ${extractExec}`;
        },
      },
    ],
    model: {
      async runTurn({ tools }) {
        turns += 1;
        assert.ok(tools.length, "advancing pagination must keep tools open through 15 pages");
        if (turns <= 15) {
          return {
            content: "",
            toolCalls: [
              { id: `adv-clk-${turns}`, name: "click", arguments: JSON.stringify({ selector: ".next-page" }) },
              { id: `adv-ext-${turns}`, name: "extract_page", arguments: "{}" },
            ],
          };
        }
        return { content: "clicked through 15 pages", toolCalls: [] };
      },
    },
  }).run("15 advancing pages");
  assert.equal(paged.reason, "stop");
  assert.equal(paged.text, "clicked through 15 pages");
  assert.equal(clickExec, 15);
  assert.equal(extractExec, 15);
  assert.equal(paged.traceSteps.some((s) => s.forceAnswerReason), false);
  assert.deepEqual(
    toolResultsOf(paged.history).filter((text) => /^PAGE /.test(text)),
    Array.from({ length: 15 }, (_, i) => `PAGE ${i + 1}`),
  );
  console.log("PASS 15 advancing click+extract pages succeed without an arbitrary 12 cap");
}

{
  let clickExec = 0;
  let extractExec = 0;
  let turns = 0;
  let sawClose = false;
  const stuckCycle = await createAgentLoop({
    maxTurns: 0,
    systemPrompt: "test",
    tools: [
      {
        name: "click",
        execute: async () => {
          clickExec += 1;
          return "ok";
        },
      },
      {
        name: "extract_page",
        execute: async () => {
          extractExec += 1;
          return "PAGE_LAST";
        },
      },
    ],
    model: {
      async runTurn({ tools }) {
        turns += 1;
        assert.ok(turns <= 8, "stuck pagination cycle must close tools");
        if (!tools.length) {
          sawClose = true;
          return { content: "stopped stuck pagination cycle", toolCalls: [] };
        }
        return {
          content: `stuck cycle attempt ${turns}`,
          toolCalls: [
            { id: `cyc-clk-${turns}`, name: "click", arguments: JSON.stringify({ selector: ".next-page" }) },
            { id: `cyc-ext-${turns}`, name: "extract_page", arguments: "{}" },
          ],
        };
      },
    },
  }).run("stuck pagination cycle");
  assert.equal(sawClose, true);
  assert.equal(clickExec, 2, "identical PAGE_LAST cycles must stop before a third click");
  assert.equal(extractExec, 2);
  const blocked = toolResultsOf(stuckCycle.history).filter((text) => /已拦截重复工具调用/.test(text));
  assert.ok(blocked.length >= 1);
  assert.match(blocked[0], /将重复已执行两轮的 2 步操作/);
  console.log("PASS identical PAGE_LAST pagination cycle is blocked as cycle_stuck and tools close");
}

// --- Probe 1: search_history subsumption & broadening ---
{
  // Probe 1a: 90d multi-term exact hits do not block a narrower 7d multi-term search
  let histExec = 0;
  let turns = 0;
  const probe1a = await createAgentLoop({
    maxTurns: 0,
    systemPrompt: "test",
    tools: [{
      name: "search_history",
      execute: async (args) => {
        histExec += 1;
        if (args.days === 90) {
          return historyHeader({
            query: "claude plan",
            days: 90,
            hitCount: 3,
            cap: 20,
            truncated: false,
            broadened: false,
            digest: "EXACT_90D_HITS https://history.example/claude-plan-90d",
          });
        }
        return historyHeader({
          query: "claude plan",
          days: 7,
          hitCount: 2,
          cap: 20,
          truncated: false,
          broadened: false,
          digest: "NARROW_7D_FALLBACK https://history.example/claude-plan-7d",
        });
      },
    }],
    model: {
      async runTurn({ tools }) {
        turns += 1;
        if (!tools.length) return { content: "probe 1a done", toolCalls: [] };
        if (turns === 1) {
          return { content: "", toolCalls: [{ id: "p1a-1", name: "search_history", arguments: JSON.stringify({ query: "claude plan", days: 90 }) }] };
        }
        if (turns === 2) {
          return { content: "", toolCalls: [{ id: "p1a-2", name: "search_history", arguments: JSON.stringify({ query: "claude plan", days: 7 }) }] };
        }
        return { content: "probe 1a done", toolCalls: [] };
      },
    },
  }).run("probe 1a multi-term 90d to 7d");
  assert.equal(histExec, 2, "90d multi-term exact search must not block subsequent 7d multi-term search");
  const results = toolResultsOf(probe1a.history);
  assert.equal(results.filter((text) => /已拦截/.test(text)).length, 0);
  assert.match(results[0], /^history query="claude plan" days=90 returned=3 cap=20 truncated=false broadened=false/);
  assert.match(results[1], /NARROW_7D_FALLBACK/);
  console.log("PASS Probe 1a: 90d multi-term exact hits do not block 7d search_history");
}

{
  // Probe 1b: truncated cap-3 multi-term search does not block narrower cap-2 search
  let histExec = 0;
  let turns = 0;
  const probe1b = await createAgentLoop({
    maxTurns: 0,
    systemPrompt: "test",
    tools: [{
      name: "search_history",
      execute: async (args) => {
        histExec += 1;
        const cap = args.maxResults ?? 20;
        return historyHeader({
          query: "claude plan",
          days: 90,
          hitCount: cap,
          cap,
          truncated: true,
          broadened: false,
          digest: cap === 3 ? "TRUNCATED_CAP3_HITS" : "NARROW_CAP2_HITS",
        });
      },
    }],
    model: {
      async runTurn({ tools }) {
        turns += 1;
        if (!tools.length) return { content: "probe 1b done", toolCalls: [] };
        if (turns === 1) {
          return { content: "", toolCalls: [{ id: "p1b-1", name: "search_history", arguments: JSON.stringify({ query: "claude plan", days: 90, maxResults: 3 }) }] };
        }
        if (turns === 2) {
          return { content: "", toolCalls: [{ id: "p1b-2", name: "search_history", arguments: JSON.stringify({ query: "claude plan", days: 90, maxResults: 2 }) }] };
        }
        return { content: "probe 1b done", toolCalls: [] };
      },
    },
  }).run("probe 1b truncated cap-3 to cap-2");
  assert.equal(histExec, 2, "truncated cap-3 multi-term search must not block narrower cap-2 search");
  const results = toolResultsOf(probe1b.history);
  assert.equal(results.filter((text) => /已拦截/.test(text)).length, 0);
  assert.match(results[0], /returned=3 cap=3 truncated=true/);
  assert.match(results[1], /NARROW_CAP2_HITS/);
  console.log("PASS Probe 1b: truncated cap-3 multi-term search does not block narrower cap-2 search");
}

{
  // Probe 1c: explicit 7d 0-hit search does not block omitted-days search that broadens to 90d
  let histExec = 0;
  let turns = 0;
  const probe1c = await createAgentLoop({
    maxTurns: 0,
    systemPrompt: "test",
    tools: [{
      name: "search_history",
      execute: async (args) => {
        histExec += 1;
        if (Object.hasOwn(args, "days")) {
          return historyHeader({
            query: "claude",
            days: args.days,
            hitCount: 0,
            cap: 20,
            truncated: false,
            broadened: false,
            digest: "EXPLICIT_7D_ZERO",
          });
        }
        return historyHeader({
          query: "claude",
          days: 90,
          hitCount: 1,
          cap: 20,
          truncated: false,
          broadened: true,
          digest: "BROADENED_90D_HIT https://history.example/claude-90d",
        });
      },
    }],
    model: {
      async runTurn({ tools }) {
        turns += 1;
        if (!tools.length) return { content: "probe 1c done", toolCalls: [] };
        if (turns === 1) {
          return { content: "", toolCalls: [{ id: "p1c-1", name: "search_history", arguments: JSON.stringify({ query: "claude", days: 7 }) }] };
        }
        if (turns === 2) {
          return { content: "", toolCalls: [{ id: "p1c-2", name: "search_history", arguments: JSON.stringify({ query: "claude" }) }] };
        }
        return { content: "probe 1c done", toolCalls: [] };
      },
    },
  }).run("probe 1c explicit 7d zero-hit to omitted-days broadened 90d");
  assert.equal(histExec, 2, "explicit 7d zero-hit search must not block omitted-days broadening");
  const results = toolResultsOf(probe1c.history);
  assert.equal(results.filter((text) => /已拦截/.test(text)).length, 0);
  assert.match(results[0], /days=7 returned=0 cap=20 truncated=false broadened=false/);
  assert.match(results[1], /days=90 returned=1 cap=20 truncated=false broadened=true/);
  assert.match(results[1], /BROADENED_90D_HIT/);
  console.log("PASS Probe 1c: explicit 7d 0-hit search allows omitted-days 90d broadening");
}

// --- Probe 2: web_search empty-query failure & distinct arg keys ---
{
  let webExec = 0;
  let turns = 0;
  const probe2 = await createAgentLoop({
    maxTurns: 0,
    systemPrompt: "test",
    tools: [{
      name: "web_search",
      execute: async (args) => {
        webExec += 1;
        if (!args.text) return "搜索词不能为空。";
        return `WEB_SEARCH_OK:${args.text} https://search.example/test`;
      },
    }],
    model: {
      async runTurn({ tools }) {
        turns += 1;
        if (!tools.length) return { content: "probe 2 done", toolCalls: [] };
        if (turns <= 4) {
          return { content: "", toolCalls: [{ id: `p2-q-${turns}`, name: "web_search", arguments: JSON.stringify({ q: "test" }) }] };
        }
        if (turns === 5) {
          return { content: "", toolCalls: [{ id: "p2-text-5", name: "web_search", arguments: JSON.stringify({ text: "test" }) }] };
        }
        return { content: "probe 2 done", toolCalls: [] };
      },
    },
  }).run("probe 2 web_search empty query key vs text");
  assert.equal(webExec, 4, "3 empty-query failures on q (not capped at repeatLimit=2) + 4th blocked as repeated_error + 1 text call");
  const results = toolResultsOf(probe2.history);
  assert.equal(results[0], "搜索词不能为空。");
  assert.equal(results[1], "搜索词不能为空。");
  assert.equal(results[2], "搜索词不能为空。");
  assert.match(results[3], /已拦截重复工具调用/);
  assert.match(results[3], /连续 3 次返回相同错误/);
  assert.match(results[4], /WEB_SEARCH_OK:test/);
  assert.equal(results.filter((text) => /已拦截/.test(text)).length, 1);
  console.log("PASS Probe 2: repeated web_search({ q }) empty-query failures do not consume repeat budget or block web_search({ text })");
}

// --- Probe 3: shadowed toString & cyclic tool inputs ---
{
  let histExec = 0;
  let shellExec = 0;
  let seenHistArgs = null;
  let seenShellArgs = null;
  let turns = 0;
  const probe3a = await createAgentLoop({
    maxTurns: 0,
    systemPrompt: "test",
    tools: [
      {
        name: "search_history",
        execute: async (args) => {
          histExec += 1;
          seenHistArgs = args;
          return "HIST_SHADOWED_OK";
        },
      },
      {
        name: "run_shell",
        execute: async (args) => {
          shellExec += 1;
          seenShellArgs = args;
          return "SHELL_SHADOWED_OK";
        },
      },
    ],
    model: {
      async runTurn({ tools }) {
        turns += 1;
        if (!tools.length || turns > 3) return { content: "shadowed toString ok", toolCalls: [] };
        if (turns === 1) {
          return {
            content: "",
            toolCalls: [
              { id: "p3-hist", name: "search_history", arguments: '{"query":{"toString":5}}' },
              { id: "p3-shell", name: "run_shell", arguments: '{"command":{"toString":5}}' },
            ],
          };
        }
        if (turns === 2) {
          return {
            content: "",
            toolCalls: [{ id: "p3-shell-ls", name: "run_shell", arguments: JSON.stringify({ command: "ls" }) }],
          };
        }
        return {
          content: "",
          toolCalls: [{ id: "p3-shell-rg", name: "run_shell", arguments: JSON.stringify({ command: "rg foo" }) }],
        };
      },
    },
  }).run("probe 3a shadowed toString");
  assert.equal(probe3a.reason, "stop");
  assert.equal(histExec, 1, "search_history with shadowed toString must reach tool handler");
  assert.equal(shellExec, 3, "run_shell with shadowed toString and follow-up ls/rg must all reach tool handler");
  assert.equal(seenHistArgs?.query?.toString, 5);
  assert.equal(seenShellArgs?.command, "rg foo");
  assert.deepEqual(toolResultsOf(probe3a.history), [
    "HIST_SHADOWED_OK",
    "SHELL_SHADOWED_OK",
    "SHELL_SHADOWED_OK",
    "SHELL_SHADOWED_OK",
  ]);

  // Also verify cyclic arguments object in createAgentLoop and executeChromeToolCalls
  let cyclicExec = 0;
  let seenCyclicArgs = null;
  let cyclicTurns = 0;
  const probe3b = await createAgentLoop({
    maxTurns: 0,
    systemPrompt: "test",
    tools: [{
      name: "search_history",
      execute: async (args) => {
        cyclicExec += 1;
        seenCyclicArgs = args;
        return "CYCLIC_TOOL_OK";
      },
    }],
    model: {
      async runTurn({ tools }) {
        cyclicTurns += 1;
        if (!tools.length || cyclicTurns > 1) return { content: "cyclic args finished cleanly", toolCalls: [] };
        const cyclic = { query: "test" };
        cyclic.self = cyclic;
        return {
          content: "",
          toolCalls: [{ id: "p3-cyclic", name: "search_history", arguments: cyclic }],
        };
      },
    },
  }).run("probe 3b cyclic tool arguments");
  assert.equal(probe3b.reason, "stop");
  assert.equal(probe3b.text, "cyclic args finished cleanly");
  assert.equal(cyclicExec, 1);
  assert.equal(seenCyclicArgs?.query, "test");
  assert.equal(seenCyclicArgs?.self, null);
  assert.deepEqual(toolResultsOf(probe3b.history), ["CYCLIC_TOOL_OK"]);

  let directExec = 0;
  const directCyclic = { query: "test" };
  directCyclic.self = directCyclic;
  const directResults = await executeChromeToolCalls({
    host: {
      tools: [
        { name: "search_history", execute: async () => { directExec += 1; return "DIRECT_HIST_OK"; } },
        { name: "run_shell", execute: async () => { directExec += 1; return "DIRECT_SHELL_OK"; } },
      ],
    },
    toolCalls: [
      { toolCallId: "d-1", name: "search_history", input: { query: { toString: 5 } } },
      { toolCallId: "d-2", name: "run_shell", input: { command: { toString: 5 } } },
      { toolCallId: "d-3", name: "search_history", input: directCyclic },
    ],
    foldMessages: [],
    gate: createChromeToolGate(),
    sessionId: "probe3-direct",
    onEvent: () => {},
    traceSteps: [],
    turn: 1,
  });
  assert.equal(directExec, 3);
  assert.deepEqual(directResults.map((r) => r.ok), [true, true, true]);

  // Adversarial Finding 3 checks: duplicate block on shadowed toString, non-string intercept reason, Object.create(null) error, cyclic repeatLimitForTool.
  assert.doesNotThrow(() => repeatLimitForTool("click", { history: [], rawArgs: directCyclic }));
  assert.doesNotThrow(() => repeatLimitForTool({ toString: 5 }, { history: [], rawArgs: directCyclic }));
  let advTurns = 0;
  const advRes = await createAgentLoop({
    maxTurns: 0,
    systemPrompt: "test",
    interceptToolCall: async ({ tool }) => (
      tool.name === "blocked_tool" ? { allow: false, reason: { toString: 5 } } : { allow: true }
    ),
    tools: [
      { name: "blocked_tool", execute: async () => "never" },
      { name: "search_history", execute: async () => "SHADOW_DUP_OK" },
      { name: "null_proto_err", execute: async () => { throw Object.create(null); } },
    ],
    model: {
      async runTurn({ tools }) {
        advTurns += 1;
        if (!tools.length || advTurns > 4) return { content: "adversarial probe 3 ok", toolCalls: [] };
        if (advTurns === 1) return { content: "", toolCalls: [{ id: "adv-1", name: "blocked_tool", arguments: "{}" }] };
        if (advTurns === 2) return { content: "", toolCalls: [{ id: "adv-2", name: "search_history", arguments: '{"query":{"toString":5}}' }] };
        if (advTurns === 3) return { content: "", toolCalls: [{ id: "adv-3", name: "search_history", arguments: '{"query":{"toString":5}}' }] };
        return { content: "", toolCalls: [{ id: "adv-4", name: "null_proto_err", arguments: "{}" }] };
      },
    },
  }).run("probe 3c adversarial toString and null-prototype handling");
  assert.equal(advRes.reason, "stop");
  const advResults = toolResultsOf(advRes.history);
  assert.equal(advResults.length, 4, "intercepted non-string reason must not duplicate tool rows or crash");
  assert.match(advResults[0], /"toString":5/);
  assert.equal(advResults[1], "SHADOW_DUP_OK");
  assert.match(advResults[2], /已拦截重复工具调用/);
  assert.equal(advResults[3], "{}");
  console.log("PASS Probe 3: shadowed toString, null-prototype, intercept reason, and cyclic tool arguments execute cleanly without crashing");
}

// --- Probe 4: DOM epochs for implicit active tab and extract_pages multi-tab ---
{
  // Probe 4a: extract_page({}) x2 -> click({ tabId: 5 }) -> extract_page({})
  let extractExec = 0;
  let clickExec = 0;
  let turns = 0;
  const probe4a = await createAgentLoop({
    maxTurns: 0,
    systemPrompt: "test",
    tools: [
      { name: "extract_page", execute: async () => { extractExec += 1; return `ACTIVE_PAGE_${extractExec}`; } },
      { name: "click", execute: async (args) => { clickExec += 1; return `clicked ${args.selector} tab ${args.tabId}`; } },
    ],
    model: {
      async runTurn({ tools }) {
        turns += 1;
        if (!tools.length) return { content: "probe 4a done", toolCalls: [] };
        const plan = [
          ["extract_page", {}],
          ["extract_page", {}],
          ["click", { tabId: 5, selector: "#btn" }],
          ["extract_page", {}],
        ];
        if (turns <= plan.length) {
          const [name, args] = plan[turns - 1];
          return { content: "", toolCalls: [{ id: `p4a-${turns}`, name, arguments: JSON.stringify(args) }] };
        }
        return { content: "probe 4a done", toolCalls: [] };
      },
    },
  }).run("probe 4a implicit active tab DOM epoch");
  assert.equal(extractExec, 3, "extract_page({}) must execute 3 times after tab-5 click advances domAny");
  assert.equal(clickExec, 1);
  assert.equal(toolResultsOf(probe4a.history).filter((text) => /已拦截/.test(text)).length, 0);
  console.log("PASS Probe 4a: tab-scoped click refreshes implicit active-tab extract_page({})");
}

{
  // Probe 4b: extract_pages({ tabIds: [5, 9] }) x2 -> click({ tabId: 9 }) -> extract_pages({ tabIds: [5, 9] })
  let extractPagesExec = 0;
  let clickExec = 0;
  let turns = 0;
  const probe4b = await createAgentLoop({
    maxTurns: 0,
    systemPrompt: "test",
    tools: [
      { name: "extract_pages", execute: async () => { extractPagesExec += 1; return `MULTI_PAGES_${extractPagesExec}`; } },
      { name: "click", execute: async (args) => { clickExec += 1; return `clicked ${args.selector} tab ${args.tabId}`; } },
    ],
    model: {
      async runTurn({ tools }) {
        turns += 1;
        if (!tools.length) return { content: "probe 4b done", toolCalls: [] };
        const plan = [
          ["extract_pages", { tabIds: [5, 9] }],
          ["extract_pages", { tabIds: [5, 9] }],
          ["click", { tabId: 9, selector: "#btn" }],
          ["extract_pages", { tabIds: [5, 9] }],
        ];
        if (turns <= plan.length) {
          const [name, args] = plan[turns - 1];
          return { content: "", toolCalls: [{ id: `p4b-${turns}`, name, arguments: JSON.stringify(args) }] };
        }
        return { content: "probe 4b done", toolCalls: [] };
      },
    },
  }).run("probe 4b multi-tab extract_pages DOM epoch");
  assert.equal(extractPagesExec, 3, "extract_pages([5, 9]) must execute 3 times after tab-9 click");
  assert.equal(clickExec, 1);
  assert.equal(toolResultsOf(probe4b.history).filter((text) => /已拦截/.test(text)).length, 0);
  console.log("PASS Probe 4b: tab-9 click refreshes multi-tab extract_pages([5, 9])");
}

// --- Probe 5: web_search tabs epoch & archived artifact list epoch ---
{
  // Probe 5a: list_tabs({}) x2 -> web_search({ text: "hello" }) -> list_tabs({})
  let listExec = 0;
  let webExec = 0;
  let turns = 0;
  const probe5a = await createAgentLoop({
    maxTurns: 0,
    systemPrompt: "test",
    tools: [
      { name: "list_tabs", execute: async () => { listExec += 1; return `TABS_${listExec}`; } },
      { name: "web_search", execute: async (args) => { webExec += 1; return `SEARCHED:${args.text} https://search.example/hello`; } },
    ],
    model: {
      async runTurn({ tools }) {
        turns += 1;
        if (!tools.length) return { content: "probe 5a done", toolCalls: [] };
        const plan = [
          ["list_tabs", {}],
          ["list_tabs", {}],
          ["web_search", { text: "hello" }],
          ["list_tabs", {}],
        ];
        if (turns <= plan.length) {
          const [name, args] = plan[turns - 1];
          return { content: "", toolCalls: [{ id: `p5a-${turns}`, name, arguments: JSON.stringify(args) }] };
        }
        return { content: "probe 5a done", toolCalls: [] };
      },
    },
  }).run("probe 5a web_search tabs epoch");
  assert.equal(listExec, 3, "list_tabs({}) must execute 3 times after web_search opens a tab");
  assert.equal(webExec, 1);
  assert.equal(toolResultsOf(probe5a.history).filter((text) => /已拦截/.test(text)).length, 0);
  console.log("PASS Probe 5a: web_search advances tabs epoch for list_tabs({})");
}

{
  // Probe 5b: search_tool_artifact({ list: true, handle: "art_old" }) x2 -> archived extract_page (>6500 chars) -> search_tool_artifact({ list: true, handle: "art_old" })
  let artifactListExec = 0;
  let extractExec = 0;
  let turns = 0;
  const archivedEvents = [];
  const probe5b = await createAgentLoop({
    maxTurns: 0,
    systemPrompt: "test",
    tools: [
      { name: "search_tool_artifact", execute: async () => { artifactListExec += 1; return `ARTIFACT_LIST_${artifactListExec}`; } },
      { name: "extract_page", execute: async () => { extractExec += 1; return "LONG_ARCHIVED_PAGE_".repeat(360); } },
    ],
    model: {
      async runTurn({ tools }) {
        turns += 1;
        if (!tools.length) return { content: "probe 5b done", toolCalls: [] };
        const plan = [
          ["search_tool_artifact", { list: true, handle: "art_old" }],
          ["search_tool_artifact", { list: true, handle: "art_old" }],
          ["extract_page", {}],
          ["search_tool_artifact", { list: true, handle: "art_old" }],
        ];
        if (turns <= plan.length) {
          const [name, args] = plan[turns - 1];
          return { content: "", toolCalls: [{ id: `p5b-${turns}`, name, arguments: JSON.stringify(args) }] };
        }
        return { content: "probe 5b done", toolCalls: [] };
      },
    },
  }).run("probe 5b archived artifact list epoch", {
    sessionId: "probe5b-session",
    onEvent: (ev) => {
      if (ev.type === "tool_archived") archivedEvents.push(ev);
    },
  });
  assert.equal(archivedEvents.length, 1, "extract_page output (>6500 chars) must be archived by interceptToolOutput");
  assert.equal(extractExec, 1);
  assert.equal(artifactListExec, 3, "search_tool_artifact({ list: true, handle }) must execute 3 times after archiving");
  const results = toolResultsOf(probe5b.history);
  assert.equal(results.filter((text) => /已拦截/.test(text)).length, 0);
  assert.match(results[2], /已归档为分页本地文档/);
  assert.equal(results[3], "ARTIFACT_LIST_3");
  console.log("PASS Probe 5b: archived tool output advances artifacts epoch for search_tool_artifact({ list: true })");
}

// --- Probe 6: native shell timeout, resumed timeout history, ENOENT + write_file, and ok classification ---
{
  // Probe 6a: two run_shell timeouts do not block attempt 3, plus classifyToolOutcomeForLedger checks
  let shellExec = 0;
  let turns = 0;
  const probe6a = await createAgentLoop({
    maxTurns: 0,
    systemPrompt: "test",
    tools: [{
      name: "run_shell",
      execute: async () => {
        shellExec += 1;
        if (shellExec <= 2) return "exit null · 超时 · 30000ms\n\n(无输出)";
        return "On branch main\nnothing to commit";
      },
    }],
    model: {
      async runTurn({ tools }) {
        turns += 1;
        if (!tools.length) return { content: "probe 6a done", toolCalls: [] };
        if (turns <= 3) {
          return { content: "", toolCalls: [{ id: `p6a-${turns}`, name: "run_shell", arguments: JSON.stringify({ command: "git status" }) }] };
        }
        return { content: "probe 6a done", toolCalls: [] };
      },
    },
  }).run("probe 6a native shell timeout retries");
  assert.equal(shellExec, 3, "two native shell timeouts must not block attempt 3");
  const results = toolResultsOf(probe6a.history);
  assert.equal(results.filter((text) => /已拦截/.test(text)).length, 0);
  assert.match(results[2], /On branch main/);

  for (const failureOutput of [
    "exit null · 超时 · 30000ms",
    "搜索词不能为空。",
    "本机命令失败。",
    "未授予权限。",
    "当前未授权 history。",
    "设置里关闭了本机命令。",
  ]) {
    const classified = classifyToolOutcomeForLedger({
      ok: true,
      gateBlocked: false,
      content: failureOutput,
      rawContent: failureOutput,
    });
    assert.equal(classified.ok, false, `expected ok=false for ${failureOutput}`);
    assert.equal(classified.blocked, false, `expected blocked=false for ${failureOutput}`);
    assert.ok(classified.error.length > 0, `expected non-empty error for ${failureOutput}`);
  }
  const archivedBlocked = "【工具结果 · 已归档为分页本地文档】\nHandle=art_blk\n\n前瞻预览：\n已拦截：测试拦截";
  assert.deepEqual(
    classifyToolOutcomeForLedger({ ok: true, gateBlocked: false, content: archivedBlocked }),
    { ok: false, blocked: true, error: "" },
  );
  const okWebPage = "Troubleshooting guide: how to handle a connection timeout in HTTP clients.";
  assert.deepEqual(
    classifyToolOutcomeForLedger({ ok: true, gateBlocked: false, content: okWebPage, rawContent: okWebPage }),
    { ok: true, blocked: false, error: "" },
  );

  // Verify 3 consecutive shell timeouts block attempt 4 as repeated_error, and short/long ok pages mentioning "connection timeout" still block call 3.
  let repeatedTimeoutExec = 0;
  let repeatedTimeoutTurns = 0;
  const repeatedTimeoutRun = await createAgentLoop({
    maxTurns: 0,
    systemPrompt: "test",
    tools: [{ name: "run_shell", execute: async () => { repeatedTimeoutExec += 1; return "exit null · 超时 · 30000ms\n\n(无输出)"; } }],
    model: {
      async runTurn({ tools }) {
        repeatedTimeoutTurns += 1;
        if (!tools.length || repeatedTimeoutTurns > 4) return { content: "done", toolCalls: [] };
        return { content: "", toolCalls: [{ id: `rt-${repeatedTimeoutTurns}`, name: "run_shell", arguments: JSON.stringify({ command: "git status" }) }] };
      },
    },
  }).run("probe 6a repeated shell timeout cap");
  assert.equal(repeatedTimeoutExec, 3);
  assert.match(toolResultsOf(repeatedTimeoutRun.history)[3], /连续 3 次返回相同错误/);

  for (const [label, body] of [
    ["short", "Troubleshooting guide: connection timeout details."],
    ["long", `Troubleshooting guide: how to debug a connection timeout. ${"Details ".repeat(80)}`],
  ]) {
    let pageExec = 0;
    let pageTurns = 0;
    const pageRun = await createAgentLoop({
      maxTurns: 0,
      systemPrompt: "test",
      tools: [{ name: "extract_page", execute: async () => { pageExec += 1; return body; } }],
      model: {
        async runTurn({ tools }) {
          pageTurns += 1;
          if (!tools.length || pageTurns > 3) return { content: "done", toolCalls: [] };
          return { content: "", toolCalls: [{ id: `pg-${label}-${pageTurns}`, name: "extract_page", arguments: "{}" }] };
        },
      },
    }).run(`probe 6a ${label} page mentioning connection timeout`);
    assert.equal(pageExec, 2, `${label} ok page mentioning connection timeout must still block call 3`);
    assert.match(toolResultsOf(pageRun.history)[2], /已拦截重复工具调用/);
  }
  console.log("PASS Probe 6a: native shell timeout retries cleanly, 4th consecutive timeout blocks as repeated_error, and ok pages keep repeat budget");
}

{
  // Probe 6b: resumed run with 2 prior connection timeout tool results does not block read_file retry,
  // and resumed pending intercepted call with custom reason does not corrupt repeatLedger seeding.
  let readExec = 0;
  let shellExec = 0;
  let turns = 0;
  const priorHistory = [
    { role: "user", content: "read a.js" },
    {
      role: "assistant",
      content: "",
      tool_calls: [{ id: "prev-to-1", type: "function", function: { name: "read_file", arguments: JSON.stringify({ path: "a.js" }) } }],
    },
    { role: "tool", tool_call_id: "prev-to-1", content: "temporary connection timeout" },
    {
      role: "assistant",
      content: "",
      tool_calls: [{ id: "prev-to-2", type: "function", function: { name: "read_file", arguments: JSON.stringify({ path: "a.js" }) } }],
    },
    { role: "tool", tool_call_id: "prev-to-2", content: "temporary connection timeout" },
    {
      role: "assistant",
      content: "",
      tool_calls: [{ id: "prev-sh-1", type: "function", function: { name: "run_shell", arguments: JSON.stringify({ command: "git status" }) } }],
    },
    { role: "tool", tool_call_id: "prev-sh-1", content: "exit null · 超时 · 30000ms\n\n(无输出)" },
    {
      role: "assistant",
      content: "",
      tool_calls: [{ id: "prev-sh-2", type: "function", function: { name: "run_shell", arguments: JSON.stringify({ command: "git status" }) } }],
    },
    { role: "tool", tool_call_id: "prev-sh-2", content: "exit null · 超时 · 30000ms\n\n(无输出)" },
  ];
  const probe6b = await createAgentLoop({
    maxTurns: 0,
    systemPrompt: "test",
    tools: [
      { name: "read_file", execute: async () => { readExec += 1; return "RESUMED_FILE_OK"; } },
      { name: "run_shell", execute: async () => { shellExec += 1; return "RESUMED_SHELL_OK"; } },
    ],
    model: {
      async runTurn({ tools }) {
        turns += 1;
        if (!tools.length) return { content: "probe 6b done", toolCalls: [] };
        if (turns === 1) {
          return {
            content: "",
            toolCalls: [
              { id: "p6b-retry", name: "read_file", arguments: JSON.stringify({ path: "a.js" }) },
              { id: "p6b-shell", name: "run_shell", arguments: JSON.stringify({ command: "git status" }) },
            ],
          };
        }
        return { content: "probe 6b done", toolCalls: [] };
      },
    },
  }).run("", { resume: true, history: priorHistory });
  assert.equal(readExec, 1, "resumed run must allow retrying read_file after prior connection timeouts");
  assert.equal(shellExec, 1, "resumed run must allow retrying run_shell after prior native timeouts");
  const results = toolResultsOf(probe6b.history);
  assert.equal(results.filter((text) => /已拦截/.test(text)).length, 0);
  assert.equal(results.at(-2), "RESUMED_FILE_OK");
  assert.equal(results.at(-1), "RESUMED_SHELL_OK");

  // Pending call denied with a custom reason must not be mis-seeded as a completed call for the next pending call.
  let pendingExec = 0;
  let denyOnce = true;
  const pendingResume = await createAgentLoop({
    maxTurns: 2,
    systemPrompt: "test",
    interceptToolCall: async () => {
      if (denyOnce) {
        denyOnce = false;
        return { allow: false, reason: "Denied by custom policy" };
      }
      return { allow: true };
    },
    tools: [{ name: "search_history", execute: async () => { pendingExec += 1; return "PENDING_OK"; } }],
    model: { async runTurn() { return { content: "pending resumed ok", toolCalls: [] }; } },
  }).run("", {
    resume: true,
    history: [
      { role: "user", content: "search" },
      {
        role: "assistant",
        content: "",
        tool_calls: [
          { id: "pend-1", type: "function", function: { name: "search_history", arguments: JSON.stringify({ query: "abc" }) } },
          { id: "pend-2", type: "function", function: { name: "search_history", arguments: JSON.stringify({ query: "abc" }) } },
        ],
      },
    ],
  });
  assert.equal(pendingExec, 1, "second pending call must run when first pending call was intercepted");
  assert.deepEqual(toolResultsOf(pendingResume.history), ["Denied by custom policy", "PENDING_OK"]);
  console.log("PASS Probe 6b: resumed history with prior timeouts and pending intercepted calls preserves retry budgets");
}

{
  // Probe 6c: three ENOENT throws block 4th read_file as repeated_error; write_file immediately unblocks retry
  let readExec = 0;
  let writeExec = 0;
  let exists = false;
  let fileBody = "";
  let turns = 0;
  const probe6c = await createAgentLoop({
    maxTurns: 0,
    systemPrompt: "test",
    tools: [
      {
        name: "read_file",
        execute: async () => {
          readExec += 1;
          if (!exists) throw new Error("ENOENT: missing.txt");
          return fileBody;
        },
      },
      {
        name: "write_file",
        execute: async (args) => {
          writeExec += 1;
          exists = true;
          fileBody = args.content;
          return "WROTE_MISSING_TXT";
        },
      },
    ],
    model: {
      async runTurn({ tools }) {
        turns += 1;
        if (!tools.length) return { content: "probe 6c done", toolCalls: [] };
        const plan = [
          ["read_file", { path: "missing.txt" }],
          ["read_file", { path: "missing.txt" }],
          ["read_file", { path: "missing.txt" }],
          ["read_file", { path: "missing.txt" }],
          ["write_file", { path: "missing.txt", content: "ok" }],
          ["read_file", { path: "missing.txt" }],
        ];
        if (turns <= plan.length) {
          const [name, args] = plan[turns - 1];
          return { content: "", toolCalls: [{ id: `p6c-${turns}`, name, arguments: JSON.stringify(args) }] };
        }
        return { content: "probe 6c done", toolCalls: [] };
      },
    },
  }).run("probe 6c repeated ENOENT and write_file unblock");
  assert.equal(readExec, 4, "3 failing reads + 1 successful read after write_file (4th read blocked)");
  assert.equal(writeExec, 1);
  const results = toolResultsOf(probe6c.history);
  assert.equal(results.length, 6);
  assert.match(results[3], /已拦截重复工具调用/);
  assert.match(results[3], /连续 3 次返回相同错误/);
  assert.match(results[3], /ENOENT: missing\.txt/);
  assert.equal(results[4], "WROTE_MISSING_TXT");
  assert.equal(results[5], "ok");
  assert.equal(results.filter((text) => /已拦截重复工具调用/.test(text)).length, 1);
  console.log("PASS Probe 6c: repeated ENOENT blocks 4th read_file and write_file immediately unblocks retry");
}

// --- Probe 7: exact full-cycle cap for 2-step & 3-step cycles (batched and separate turns) ---
{
  // Probe 7a: 2-step batched unchanged cycle executes exactly 4 actions (2 + 2) and closes tools
  let clickExec = 0;
  let extractExec = 0;
  let turns = 0;
  let sawClose = false;
  const probe7a = await createAgentLoop({
    maxTurns: 0,
    systemPrompt: "test",
    tools: [
      { name: "click", execute: async () => { clickExec += 1; return "ok"; } },
      { name: "extract_page", execute: async () => { extractExec += 1; return "PAGE_LAST"; } },
    ],
    model: {
      async runTurn({ tools }) {
        turns += 1;
        assert.ok(turns <= 8, "probe 7a must close tools");
        if (!tools.length) {
          sawClose = true;
          return { content: `probe 7a closed on turn ${turns}`, toolCalls: [] };
        }
        return {
          content: `probe 7a varied prose turn ${turns} (${turns * 17})`,
          toolCalls: [
            { id: `p7a-clk-${turns}`, name: "click", arguments: JSON.stringify({ selector: ".next-page" }) },
            { id: `p7a-ext-${turns}`, name: "extract_page", arguments: "{}" },
          ],
        };
      },
    },
  }).run("probe 7a 2-step batched cycle");
  assert.equal(sawClose, true);
  assert.equal(clickExec, 2);
  assert.equal(extractExec, 2);
  assert.equal(clickExec + extractExec, 4);
  const blocked = toolResultsOf(probe7a.history).filter((text) => /已拦截重复工具调用/.test(text));
  assert.ok(blocked.length >= 2);
  assert.match(blocked[0], /将重复已执行两轮的 2 步操作/);
  console.log("PASS Probe 7a: 2-step batched unchanged cycle executes exactly 4 actions and closes tools");
}

{
  // Probe 7b: 2-step separate-turn unchanged cycle executes exactly 4 actions (2 + 2) and closes tools
  let clickExec = 0;
  let extractExec = 0;
  let turns = 0;
  let sawClose = false;
  const probe7b = await createAgentLoop({
    maxTurns: 0,
    systemPrompt: "test",
    tools: [
      { name: "click", execute: async () => { clickExec += 1; return "ok"; } },
      { name: "extract_page", execute: async () => { extractExec += 1; return "PAGE_LAST"; } },
    ],
    model: {
      async runTurn({ tools }) {
        turns += 1;
        assert.ok(turns <= 10, "probe 7b must close tools");
        if (!tools.length) {
          sawClose = true;
          return { content: `probe 7b closed on turn ${turns}`, toolCalls: [] };
        }
        const call = turns % 2 === 1
          ? { id: `p7b-clk-${turns}`, name: "click", arguments: JSON.stringify({ selector: ".next-page" }) }
          : { id: `p7b-ext-${turns}`, name: "extract_page", arguments: "{}" };
        return {
          content: `probe 7b varied prose turn ${turns} (${turns * 23})`,
          toolCalls: [call],
        };
      },
    },
  }).run("probe 7b 2-step separate-turn cycle");
  assert.equal(sawClose, true);
  assert.equal(clickExec, 2);
  assert.equal(extractExec, 2);
  assert.equal(clickExec + extractExec, 4);
  const blocked = toolResultsOf(probe7b.history).filter((text) => /已拦截重复工具调用/.test(text));
  assert.ok(blocked.length >= 2);
  assert.match(blocked[0], /将重复已执行两轮的 2 步操作/);
  assert.match(blocked[1], /将重复已执行两轮的 2 步操作/);
  console.log("PASS Probe 7b: 2-step separate-turn unchanged cycle executes exactly 4 actions and closes tools");
}

{
  // Probe 7c: 3-step batched unchanged cycle executes exactly 6 actions (2 + 2 + 2) and closes tools
  let clickExec = 0;
  let infoExec = 0;
  let extractExec = 0;
  let turns = 0;
  let sawClose = false;
  const probe7c = await createAgentLoop({
    maxTurns: 0,
    systemPrompt: "test",
    tools: [
      { name: "click", execute: async () => { clickExec += 1; return "ok"; } },
      { name: "get_page_info", execute: async () => { infoExec += 1; return "INFO_LAST"; } },
      { name: "extract_page", execute: async () => { extractExec += 1; return "PAGE_LAST"; } },
    ],
    model: {
      async runTurn({ tools }) {
        turns += 1;
        assert.ok(turns <= 8, "probe 7c must close tools");
        if (!tools.length) {
          sawClose = true;
          return { content: `probe 7c closed on turn ${turns}`, toolCalls: [] };
        }
        return {
          content: `probe 7c varied prose turn ${turns} (${turns * 29})`,
          toolCalls: [
            { id: `p7c-clk-${turns}`, name: "click", arguments: JSON.stringify({ selector: ".next-page" }) },
            { id: `p7c-info-${turns}`, name: "get_page_info", arguments: "{}" },
            { id: `p7c-ext-${turns}`, name: "extract_page", arguments: "{}" },
          ],
        };
      },
    },
  }).run("probe 7c 3-step batched cycle");
  assert.equal(sawClose, true);
  assert.equal(clickExec, 2);
  assert.equal(infoExec, 2);
  assert.equal(extractExec, 2);
  assert.equal(clickExec + infoExec + extractExec, 6);
  const blocked = toolResultsOf(probe7c.history).filter((text) => /已拦截重复工具调用/.test(text));
  assert.ok(blocked.length >= 3);
  assert.match(blocked[0], /将重复已执行两轮的 3 步操作/);
  console.log("PASS Probe 7c: 3-step batched unchanged cycle executes exactly 6 actions and closes tools");
}

{
  // Probe 7d: 3-step separate-turn unchanged cycle executes exactly 6 actions (2 + 2 + 2) and closes tools
  let clickExec = 0;
  let infoExec = 0;
  let extractExec = 0;
  let turns = 0;
  let sawClose = false;
  const probe7d = await createAgentLoop({
    maxTurns: 0,
    systemPrompt: "test",
    tools: [
      { name: "click", execute: async () => { clickExec += 1; return "ok"; } },
      { name: "get_page_info", execute: async () => { infoExec += 1; return "INFO_LAST"; } },
      { name: "extract_page", execute: async () => { extractExec += 1; return "PAGE_LAST"; } },
    ],
    model: {
      async runTurn({ tools }) {
        turns += 1;
        assert.ok(turns <= 12, "probe 7d must close tools");
        if (!tools.length) {
          sawClose = true;
          return { content: `probe 7d closed on turn ${turns}`, toolCalls: [] };
        }
        const steps = [
          { id: `p7d-clk-${turns}`, name: "click", arguments: JSON.stringify({ selector: ".next-page" }) },
          { id: `p7d-info-${turns}`, name: "get_page_info", arguments: "{}" },
          { id: `p7d-ext-${turns}`, name: "extract_page", arguments: "{}" },
        ];
        return {
          content: `probe 7d varied prose turn ${turns} (${turns * 31})`,
          toolCalls: [steps[(turns - 1) % 3]],
        };
      },
    },
  }).run("probe 7d 3-step separate-turn cycle");
  assert.equal(sawClose, true);
  assert.equal(clickExec, 2);
  assert.equal(infoExec, 2);
  assert.equal(extractExec, 2);
  assert.equal(clickExec + infoExec + extractExec, 6);
  const blocked = toolResultsOf(probe7d.history).filter((text) => /已拦截重复工具调用/.test(text));
  assert.ok(blocked.length >= 2);
  assert.match(blocked[0], /将重复已执行两轮的 3 步操作/);
  assert.match(blocked[1], /将重复已执行两轮的 3 步操作/);
  console.log("PASS Probe 7d: 3-step separate-turn unchanged cycle executes exactly 6 actions and closes tools");
}

{
  // Probe 7e: Cycle 3 in reversed order ([extract_page, click]) still blocks both calls at 4 total actions
  let clickExec = 0;
  let extractExec = 0;
  let turns = 0;
  let sawClose = false;
  const probe7e = await createAgentLoop({
    maxTurns: 0,
    systemPrompt: "test",
    tools: [
      { name: "click", execute: async () => { clickExec += 1; return "ok"; } },
      { name: "extract_page", execute: async () => { extractExec += 1; return "PAGE_LAST"; } },
    ],
    model: {
      async runTurn({ tools }) {
        turns += 1;
        assert.ok(turns <= 8, "probe 7e must close tools");
        if (!tools.length) {
          sawClose = true;
          return { content: "probe 7e closed", toolCalls: [] };
        }
        const pair = turns <= 2
          ? [
              { id: `p7e-clk-${turns}`, name: "click", arguments: JSON.stringify({ selector: ".next-page" }) },
              { id: `p7e-ext-${turns}`, name: "extract_page", arguments: "{}" },
            ]
          : [
              { id: `p7e-ext-${turns}`, name: "extract_page", arguments: "{}" },
              { id: `p7e-clk-${turns}`, name: "click", arguments: JSON.stringify({ selector: ".next-page" }) },
            ];
        return { content: `probe 7e turn ${turns}`, toolCalls: pair };
      },
    },
  }).run("probe 7e reversed cycle 3");
  assert.equal(sawClose, true);
  assert.equal(clickExec, 2);
  assert.equal(extractExec, 2);
  assert.equal(clickExec + extractExec, 4);
  const blocked = toolResultsOf(probe7e.history).filter((text) => /已拦截重复工具调用/.test(text));
  assert.ok(blocked.length >= 2);
  for (const msg of blocked) assert.match(msg, /将重复已执行两轮的 2 步操作/);
  console.log("PASS Probe 7e: reversed Cycle 3 order still blocks all cycle members at 4 actions");
}

// --- Wave 2b edge-case regression probes (P1 #1..#4 + P2 #5) ---
{
  // Wave 2b P1 #1: 6000-nested arrays JSON payload in loop & cyclic c.input in foldMessages passed to executeChromeToolCalls
  const deepJson = "[".repeat(6000) + "]".repeat(6000);
  let deepExec = 0;
  let turns = 0;
  const deepRun = await createAgentLoop({
    maxTurns: 4,
    systemPrompt: "test",
    tools: [{ name: "extract_page", execute: async () => { deepExec += 1; return deepJson; } }],
    model: {
      async runTurn({ tools }) {
        turns += 1;
        if (turns === 1 && tools.length) {
          return { content: "", toolCalls: [{ id: "w2b-deep-1", name: "extract_page", arguments: deepJson }] };
        }
        return { content: "deep payload handled cleanly", toolCalls: [] };
      },
    },
  }).run("wave 2b deep 6000 nested arrays");
  assert.equal(deepExec, 1);
  assert.equal(deepRun.text, "deep payload handled cleanly");

  const cyclicInput = { query: "prior" };
  cyclicInput.self = cyclicInput;
  const foldMessages = [
    { role: "user", parts: [{ type: "text", text: "hi" }] },
    {
      role: "assistant",
      parts: [{ type: "tool_call", toolCallId: "prior-cyclic", name: "search_history", input: cyclicInput }],
    },
    {
      role: "tool",
      parts: [{ type: "tool_result", toolCallId: "prior-cyclic", name: "search_history", ok: true, content: "ok" }],
    },
  ];
  let liveExec = 0;
  const gate = createChromeToolGate();
  const res = await executeChromeToolCalls({
    host: { tools: [{ name: "extract_page", execute: async () => { liveExec += 1; return "PAGE_OK"; } }] },
    toolCalls: [{ toolCallId: "call-live", name: "extract_page", input: {} }],
    foldMessages,
    gate,
    sessionId: "w2b-cyclic-fold",
    onEvent: () => {},
    traceSteps: [],
    turn: 1,
  });
  assert.equal(liveExec, 1);
  assert.equal(res[0].ok, true);
  assert.equal(res[0].content, "PAGE_OK");
  console.log("PASS Wave 2b P1 #1: 6000-nested arrays and cyclic foldMessages input never throw");
}

{
  // Wave 2b P1 #2: list_tabs x2 -> web_search({ text: 'hello', newTab: false }) -> list_tabs executes cleanly
  let listExec = 0;
  let webExec = 0;
  let turns = 0;
  const run = await createAgentLoop({
    maxTurns: 0,
    systemPrompt: "test",
    tools: [
      { name: "list_tabs", execute: async () => { listExec += 1; return `TABS_SAME_TAB_${listExec}`; } },
      { name: "web_search", execute: async () => { webExec += 1; return "searched in current tab"; } },
    ],
    model: {
      async runTurn({ tools }) {
        turns += 1;
        if (!tools.length) return { content: "done", toolCalls: [] };
        const plan = [
          ["list_tabs", {}],
          ["list_tabs", {}],
          ["web_search", { text: "hello", newTab: false }],
          ["list_tabs", {}],
        ];
        if (turns <= plan.length) {
          const [name, args] = plan[turns - 1];
          return { content: "", toolCalls: [{ id: `w2b-p2-${turns}`, name, arguments: JSON.stringify(args) }] };
        }
        return { content: "web_search newTab:false refreshed list_tabs", toolCalls: [] };
      },
    },
  }).run("wave 2b web_search newTab false");
  assert.equal(listExec, 3, "list_tabs must execute a 3rd time after web_search({ newTab: false })");
  assert.equal(webExec, 1);
  assert.equal(toolResultsOf(run.history).filter((text) => /已拦截/.test(text)).length, 0);
  console.log("PASS Wave 2b P1 #2: web_search({ newTab: false }) refreshes list_tabs");
}

{
  // Wave 2b P1 #3: search_tool_artifact({ list: true, handle: 'art_old' }) x2 -> long native timeout archived -> resume -> executes cleanly
  let artExec = 0;
  let shellExec = 0;
  let archivedEvents = 0;
  let turns1 = 0;
  const longTimeout = `exit null · 超时 · 30000ms\n${"TIMEOUT_OUTPUT_LINE\n".repeat(400)}`;
  assert.ok(longTimeout.length > 6500);
  const tools = [
    { name: "search_tool_artifact", execute: async () => { artExec += 1; return `ART_LIST_${artExec}`; } },
    { name: "run_shell", execute: async () => { shellExec += 1; return longTimeout; } },
  ];
  const run1 = await createAgentLoop({
    maxTurns: 0,
    systemPrompt: "test",
    tools,
    model: {
      async runTurn({ tools: active }) {
        turns1 += 1;
        if (!active.length) return { content: "run1 done", toolCalls: [] };
        const plan = [
          ["search_tool_artifact", { list: true, handle: "art_old" }],
          ["search_tool_artifact", { list: true, handle: "art_old" }],
          ["run_shell", { command: "rg slow" }],
        ];
        if (turns1 <= plan.length) {
          const [name, args] = plan[turns1 - 1];
          return { content: "", toolCalls: [{ id: `w2b-p3-r1-${turns1}`, name, arguments: JSON.stringify(args) }] };
        }
        return { content: "paused before listing new archive", toolCalls: [] };
      },
    },
  }).run("wave 2b p3 part 1", {
    sessionId: "w2b-p3-loop-session",
    onEvent: (ev) => { if (ev.type === "tool_archived") archivedEvents += 1; },
  });
  assert.equal(archivedEvents, 1, "long native timeout must be archived");
  assert.equal(artExec, 2);
  assert.equal(shellExec, 1);

  let turns2 = 0;
  const run2 = await createAgentLoop({
    maxTurns: 0,
    systemPrompt: "test",
    tools,
    model: {
      async runTurn({ tools: active }) {
        turns2 += 1;
        if (turns2 === 1 && active.length) {
          return {
            content: "",
            toolCalls: [{
              id: "w2b-p3-r2-1",
              name: "search_tool_artifact",
              arguments: JSON.stringify({ list: true, handle: "art_old" }),
            }],
          };
        }
        return { content: "resumed artifact listing ok", toolCalls: [] };
      },
    },
  }).run("", { resume: true, history: run1.history, sessionId: "w2b-p3-loop-session" });
  assert.equal(artExec, 3, "resumed search_tool_artifact({ list: true, handle: 'art_old' }) must execute cleanly");
  assert.equal(toolResultsOf(run2.history).filter((text) => /已拦截/.test(text)).length, 0);
  console.log("PASS Wave 2b P1 #3: resuming after archived timed-out shell output advances artifacts epoch");
}

{
  // Wave 2b P1 #4: two identical rg calls returning native timeout do NOT trip 同类搜索已执行 2 次 on attempt 3
  const timeoutHistory = [
    { role: "assistant", tool_calls: [{ id: "t1", function: { name: "run_shell", arguments: JSON.stringify({ command: "rg -n custom css theme packages" }) } }] },
    { role: "tool", tool_call_id: "t1", content: "exit null · 超时 · 30000ms\n\n(无输出)" },
    { role: "assistant", tool_calls: [{ id: "t2", function: { name: "run_shell", arguments: JSON.stringify({ command: "rg -n custom css theme packages" }) } }] },
    { role: "tool", tool_call_id: "t2", content: "【工具结果 · 已归档为分页本地文档】\nHandle=art_to\n\n前瞻预览：\nexit null · 超时 · 30000ms\n…" },
    { role: "assistant", tool_calls: [{ id: "t3", function: { name: "run_shell", arguments: JSON.stringify({ command: "ls /tmp/dir" }) } }] },
    { role: "tool", tool_call_id: "t3", content: "exit null · 超时 · 30000ms\n\n(无输出)" },
    { role: "assistant", tool_calls: [{ id: "t4", function: { name: "run_shell", arguments: JSON.stringify({ command: "rg -n custom css theme packages" }) } }] },
    { role: "tool", tool_call_id: "t4", content: "Native Host 超时（65s）" },
    { role: "assistant", tool_calls: [{ id: "t5", function: { name: "run_shell", arguments: JSON.stringify({ command: "ls /tmp/dir" }) } }] },
    { role: "tool", tool_call_id: "t5", content: "【已修补】工具 run_shell 没有返回结果（回合中断）。" },
  ];
  assert.equal(countCodeSearchRuns(timeoutHistory), 0);
  assert.equal(countSimilarSearchRuns(timeoutHistory, "rg -n custom css theme packages"), 0);
  assert.equal(countDirectoryBrowseRuns(timeoutHistory), 0);

  // Completed exit 0 runs whose stdout mentions "timeout" or "ETIMEDOUT" must still be counted.
  const completedTimeoutWordHistory = [
    { role: "assistant", tool_calls: [{ id: "ok1", function: { name: "run_shell", arguments: JSON.stringify({ command: "rg -n request timeout client" }) } }] },
    { role: "tool", tool_call_id: "ok1", content: "exit 0 · 12ms · cwd /repo\n\nstdout:\npackages/net.js:42: const timeout = 5000; // ETIMEDOUT" },
    { role: "assistant", tool_calls: [{ id: "ok2", function: { name: "run_shell", arguments: JSON.stringify({ command: "ls packages" }) } }] },
    { role: "tool", tool_call_id: "ok2", content: "exit 0 · 5ms · cwd /repo\n\nstdout:\nindex.js\ntimeout.js" },
  ];
  assert.equal(countCodeSearchRuns(completedTimeoutWordHistory), 1);
  assert.equal(countSimilarSearchRuns(completedTimeoutWordHistory, "rg -n request timeout client"), 1);
  assert.equal(countDirectoryBrowseRuns(completedTimeoutWordHistory), 1);

  let rgExec = 0;
  let turns = 0;
  const run = await createAgentLoop({
    maxTurns: 0,
    systemPrompt: "test",
    tools: [{
      name: "run_shell",
      execute: async () => {
        rgExec += 1;
        if (rgExec <= 2) return "exit null · 超时 · 30000ms\n\n(无输出)";
        return "packages/theme.css:10: custom css theme";
      },
    }],
    model: {
      async runTurn({ tools }) {
        turns += 1;
        if (!tools.length) return { content: "done", toolCalls: [] };
        if (turns <= 3) {
          return {
            content: "",
            toolCalls: [{
              id: `w2b-rg-${turns}`,
              name: "run_shell",
              arguments: JSON.stringify({ command: 'rg -n "custom css theme" packages' }),
            }],
          };
        }
        return { content: "rg succeeded on attempt 3", toolCalls: [] };
      },
    },
  }).run("wave 2b rg native timeout");
  assert.equal(rgExec, 3, "attempt 3 must execute without tripping 同类搜索已执行 2 次");
  const results = toolResultsOf(run.history);
  assert.equal(results.filter((text) => /已拦截|同类搜索|代码搜索已/.test(text)).length, 0);
  assert.match(results[2], /packages\/theme\.css/);
  console.log("PASS Wave 2b P1 #4: native timeouts do not consume similar/code/dir search budgets in loop.js");
}

{
  // Wave 2b P2 #5: omitted-days search_history broadened=true days=90 returned=1 allows subsequent explicit days=7
  let histExec = 0;
  let turns = 0;
  const run = await createAgentLoop({
    maxTurns: 0,
    systemPrompt: "test",
    tools: [{
      name: "search_history",
      execute: async (args) => {
        histExec += 1;
        if (histExec === 1) {
          return historyHeader({
            query: args.query, days: 90, hitCount: 1, cap: 20, truncated: false, broadened: true, digest: "OLD_HIT_45_DAYS_AGO",
          });
        }
        return historyHeader({
          query: args.query, days: 7, hitCount: 0, cap: 20, truncated: false, broadened: false, digest: "NO_RECENT_HITS",
        });
      },
    }],
    model: {
      async runTurn({ tools }) {
        turns += 1;
        if (!tools.length) return { content: "done", toolCalls: [] };
        if (turns === 1) {
          return { content: "", toolCalls: [{ id: "w2b-h1", name: "search_history", arguments: JSON.stringify({ query: "foo" }) }] };
        }
        if (turns === 2) {
          return { content: "", toolCalls: [{ id: "w2b-h2", name: "search_history", arguments: JSON.stringify({ query: "foo", days: 7 }) }] };
        }
        return { content: "explicit 7d check completed", toolCalls: [] };
      },
    },
  }).run("wave 2b broadened default vs explicit 7d");
  assert.equal(histExec, 2, "explicit days=7 must not be blocked by broadened 90-day result");
  const results = toolResultsOf(run.history);
  assert.equal(results.filter((text) => /已拦截/.test(text)).length, 0);
  assert.match(results[0], /days=90 returned=1.*broadened=true/);
  assert.match(results[1], /days=7 returned=0.*broadened=false/);
  console.log("PASS Wave 2b P2 #5: broadened 90d default search does not block explicit days: 7 search");
}
