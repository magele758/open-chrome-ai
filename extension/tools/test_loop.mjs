import { createAgentLoop, resolveMaxTurns, MAX_TURNS } from "../lib/agent/loop.js";
import { canonicalToolSignature, HISTORY_LOOKUP_LIMIT } from "../lib/agent/shell-policy.js";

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
