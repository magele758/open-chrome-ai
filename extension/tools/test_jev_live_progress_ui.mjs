import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { test } from "node:test";
import { JSDOM } from "jsdom";

function mountDom(t) {
  const dom = new JSDOM('<!doctype html><html><body><div id="msgs"></div></body></html>', {
    url: "https://fixture.invalid/",
  });
  const { window } = dom;
  const prev = {
    window: globalThis.window,
    document: globalThis.document,
    localStorage: globalThis.localStorage,
    CSS: globalThis.CSS,
    chrome: globalThis.chrome,
  };
  globalThis.window = window;
  globalThis.document = window.document;
  globalThis.localStorage = window.localStorage;
  globalThis.CSS = { escape: (s) => String(s) };
  globalThis.chrome = {
    storage: { local: { get: async () => ({}), set: async () => {} } },
    runtime: { getURL: (p) => p },
  };
  t.after(() => {
    window.close();
    for (const [k, v] of Object.entries(prev)) {
      if (v === undefined) delete globalThis[k];
      else globalThis[k] = v;
    }
  });
  return { document: window.document };
}

test("updateTraceToolProgress updates running tool status, equal-length previews via _rev, and finishTraceTool clears progressLabel", async (t) => {
  const { document } = mountDom(t);
  const {
    toolStatusLabel,
    pushTraceItem,
    updateTraceToolProgress,
    finishTraceTool,
    fillToolTrace,
  } = await import("../sidepanel/messages.js");
  const { paintBot } = await import("../sidepanel/agent-loop.js");
  const { getActiveSession } = await import("../sidepanel/session-store.js");

  assert.equal(toolStatusLabel({ status: "running" }), "执行中");
  assert.equal(toolStatusLabel({ status: "running", progressLabel: "   " }), "执行中");
  assert.equal(toolStatusLabel({ status: "running", progressLabel: "第 2/12 步" }), "执行中 · 第 2/12 步");

  const botMsg = { id: "bot-jev-1", role: "bot", text: "…", trace: [] };
  assert.equal(updateTraceToolProgress(botMsg, { name: "jev_run_task", preview: "x", progressLabel: "第 1/12 步" }), null);

  pushTraceItem(botMsg, {
    kind: "tool",
    name: "jev_run_task",
    args: { goal: "search" },
    status: "ok",
    ok: true,
    preview: "done earlier",
    durationMs: 1200,
  });
  assert.equal(updateTraceToolProgress(botMsg, { name: "jev_run_task", preview: "nope" }), null);
  assert.equal(botMsg.trace[0].preview, "done earlier");

  pushTraceItem(botMsg, {
    kind: "tool",
    name: "jev_run_task",
    args: { goal: "open docs" },
    status: "running",
    ok: null,
    preview: "",
  });

  const first = updateTraceToolProgress(botMsg, {
    name: "jev_run_task",
    preview: "步骤 1: 读取页面\n步骤 2: 点击导航",
    progressLabel: "第 2/12 步",
  });
  assert.equal(first, botMsg.trace[1]);
  assert.equal(first._rev, 1);
  assert.equal(first.progressLabel, "第 2/12 步");

  const traceRoot = document.createElement("div");
  traceRoot.className = "tool-trace";
  fillToolTrace(traceRoot, botMsg.trace, { live: true });
  const runningCards = traceRoot.querySelectorAll(".tool-card.running");
  assert.equal(runningCards.length, 1);
  assert.equal(runningCards[0].querySelector(".tool-card-meta")?.textContent, "执行中 · 第 2/12 步");
  assert.equal(
    runningCards[0].querySelectorAll(".tool-card-pre")[1]?.textContent,
    "步骤 1: 读取页面\n步骤 2: 点击导航",
  );

  // Mount inside #msgs so paintBot diffs via data-sig.
  const msgsRoot = document.getElementById("msgs");
  const wrap = document.createElement("div");
  wrap.className = "msg bot";
  wrap.dataset.msgId = botMsg.id;
  msgsRoot.appendChild(wrap);

  const session = getActiveSession();
  const prevBusy = session.busy;
  session.busy = true;
  t.after(() => { session.busy = prevBusy; });
  paintBot(botMsg, { session });
  let liveCard = wrap.querySelector(".tool-card.running");
  assert.ok(liveCard);
  assert.equal(liveCard.querySelector(".tool-card-meta")?.textContent, "执行中 · 第 2/12 步");

  // Equal-length preview replacement with same progressLabel must still repaint because _rev increments.
  const equalA = "step1=open";
  const equalB = "step2=type";
  assert.equal(equalA.length, equalB.length);

  updateTraceToolProgress(botMsg, { name: "jev_run_task", preview: equalA });
  assert.equal(botMsg.trace[1]._rev, 2);
  paintBot(botMsg, { session });
  liveCard = wrap.querySelector(".tool-card.running");
  assert.equal(liveCard.querySelectorAll(".tool-card-pre")[1]?.textContent, equalA);
  assert.equal(liveCard.querySelector(".tool-card-meta")?.textContent, "执行中 · 第 2/12 步");

  updateTraceToolProgress(botMsg, { name: "jev_run_task", preview: equalB });
  assert.equal(botMsg.trace[1]._rev, 3);
  paintBot(botMsg, { session });
  liveCard = wrap.querySelector(".tool-card.running");
  assert.equal(liveCard.querySelectorAll(".tool-card-pre")[1]?.textContent, equalB);

  // Non-string arguments leave existing fields intact while incrementing _rev.
  updateTraceToolProgress(botMsg, { name: "jev_run_task", preview: undefined, progressLabel: "第 3/12 步" });
  assert.equal(botMsg.trace[1]._rev, 4);
  assert.equal(botMsg.trace[1].preview, equalB);
  assert.equal(botMsg.trace[1].progressLabel, "第 3/12 步");
  paintBot(botMsg, { session });
  liveCard = wrap.querySelector(".tool-card.running");
  assert.equal(liveCard.querySelector(".tool-card-meta")?.textContent, "执行中 · 第 3/12 步");
  assert.equal(liveCard.querySelectorAll(".tool-card-pre")[1]?.textContent, equalB);

  // Finishing clears progressLabel and updates card status/output.
  finishTraceTool(botMsg, {
    name: "jev_run_task",
    ok: true,
    content: "已完成 3 步任务",
    durationMs: 2400,
  });
  assert.equal(botMsg.trace[1].progressLabel, undefined);
  assert.equal(botMsg.trace[1].status, "ok");

  paintBot(botMsg, { session });
  assert.equal(wrap.querySelector(".tool-card.running"), null);
  const doneCards = wrap.querySelectorAll(".tool-card.ok");
  assert.equal(doneCards.length, 2);
  assert.equal(doneCards[1].querySelector(".tool-card-meta")?.textContent, "2.4s");
  assert.equal(doneCards[1].querySelectorAll(".tool-card-pre")[1]?.textContent, "已完成 3 步任务");

  // Also ensure the older agent-loop wiring passes both callbacks with the expected streamTurn signature.
  const loopSrc = await readFile(new URL("../sidepanel/agent-loop.js", import.meta.url), "utf8");
  assert.match(loopSrc, /onToolProgress:\s*\(\{\s*toolName,\s*preview,\s*progressLabel\s*\}/);
  assert.match(loopSrc, /completeTextMini:\s*async\s*\(\{\s*prompt,\s*signal\s*\}/);
  assert.match(loopSrc, /streamTurn\(model,\s*\{/);
});
