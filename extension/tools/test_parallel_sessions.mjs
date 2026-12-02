import assert from "node:assert/strict";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { JSDOM, VirtualConsole } from "jsdom";
import { browserFixture } from "../../scripts/bombadil/browser-fixture.mjs";
import {
  MAX_OPEN_SESSIONS,
  createSessionRecord,
  createSessionSlot,
  getActiveSession,
  getSessionBySlot,
  listOpenSessions,
  resetSessionStoreForTest,
} from "../sidepanel/session-store.js";

const TASK_A = "任务A：分析文章一";
const TASK_B = "任务B：分析文章二";
const TASK_C = "任务C：后台持续运行";
const encoder = new TextEncoder();
const sse = (data) => encoder.encode(`data: ${JSON.stringify(data)}\n\n`);
const completion = (delta, finish_reason = null) => ({ choices: [{ delta, finish_reason }] });

let panelHtml;

function installWebLocks(nav) {
  const records = new Map();
  const recordFor = (name) => {
    let record = records.get(name);
    if (!record) {
      record = { exclusive: false, shared: 0, queue: [] };
      records.set(name, record);
    }
    return record;
  };
  const grantable = (record, mode) => {
    if (record.queue.length || record.exclusive) return false;
    if (mode === "exclusive" && record.shared > 0) return false;
    return true;
  };
  const pump = (record) => {
    while (record.queue.length) {
      const next = record.queue[0];
      if (next.mode === "exclusive") {
        if (record.shared > 0 || record.exclusive) return;
      } else if (record.exclusive) return;
      record.queue.shift();
      next.start();
      if (next.mode === "exclusive") return;
    }
  };
  const request = (name, options, callback) => {
    if (typeof options === "function") {
      callback = options;
      options = {};
    }
    options = options || {};
    const mode = options.mode === "shared" ? "shared" : "exclusive";
    const record = recordFor(name);
    const release = () => {
      if (mode === "exclusive") record.exclusive = false;
      else record.shared -= 1;
      pump(record);
    };
    const invoke = async (lock) => {
      try {
        return await callback(lock);
      } finally {
        if (lock) release();
      }
    };
    if (grantable(record, mode)) {
      if (mode === "exclusive") record.exclusive = true;
      else record.shared += 1;
      return invoke({ name, mode });
    }
    if (options.ifAvailable) return invoke(null);
    return new Promise((resolve, reject) => {
      record.queue.push({
        mode,
        start() {
          if (mode === "exclusive") record.exclusive = true;
          else record.shared += 1;
          invoke({ name, mode }).then(resolve, reject);
        },
      });
    });
  };
  const locks = { request };
  try {
    Object.defineProperty(nav, "locks", { configurable: true, value: locks });
  } catch {
    nav.locks = locks;
  }
}

function createHandle(label) {
  let controller;
  const handle = {
    label,
    done: false,
    cancelled: false,
    push(text) {
      if (handle.done) return;
      controller.enqueue(sse(completion({ content: text })));
    },
    finish(text = "") {
      if (handle.done) return;
      handle.done = true;
      try {
        if (text) controller.enqueue(sse(completion({ content: text }, "stop")));
        controller.enqueue(encoder.encode("data: [DONE]\n\n"));
        controller.close();
      } catch { /* reader already cancelled */ }
    },
    failAbort() {
      if (handle.done) return;
      handle.done = true;
      handle.cancelled = true;
      try {
        controller.error(new DOMException("The operation was aborted.", "AbortError"));
      } catch { /* already closed */ }
    },
  };
  handle.stream = new ReadableStream({
    start(next) { controller = next; },
    cancel() { handle.cancelled = true; },
  });
  return handle;
}

async function until(predicate, description, details) {
  for (let attempt = 0; attempt < 500; attempt += 1) {
    try {
      if (predicate()) return;
    } catch (err) {
      if (attempt === 499) throw err;
    }
    await delay(20);
  }
  const extra = typeof details === "function" ? `\n${details()}` : "";
  assert.fail(`Timed out waiting for ${description}${extra}`);
}

function snapshot(document, streams) {
  const tabs = [...document.querySelectorAll(".session-tab")].map((tab) =>
    `${tab.dataset.sessionId || "?"}:${tab.dataset.status}${tab.classList.contains("is-active") ? "*" : ""}`).join(" ");
  const msgs = (document.getElementById("msgs")?.textContent || "").replace(/\s+/g, " ").slice(0, 280);
  const inflight = streams.filter((stream) => !stream.done).map((stream) => stream.label).join(",") || "-";
  const send = document.getElementById("btn-send")?.textContent;
  const bar = document.getElementById("session-bar");
  return `barHidden=${bar?.classList.contains("hidden")} tabs=[${tabs}] send=${JSON.stringify(send)} inflight=[${inflight}] msgs=${JSON.stringify(msgs)}`;
}

async function mountPanel() {
  panelHtml ??= await browserFixture("panel");
  const errors = [];
  const streams = [];
  const { window } = new JSDOM(panelHtml, {
    url: "https://fixture.invalid/",
    pretendToBeVisual: true,
    runScripts: "dangerously",
    virtualConsole: new VirtualConsole().on("jsdomError", (error) => {
      errors.push(error?.message || String(error));
    }),
    beforeParse(browser) {
      Object.assign(browser, { TextEncoder, TextDecoder, structuredClone });
      browser.HTMLElement.prototype.scrollIntoView = () => {};
      installWebLocks(browser.navigator);
    },
  });
  const { document } = window;
  window.addEventListener("error", (event) => {
    errors.push(event.message || String(event.error || event));
  });
  window.addEventListener("unhandledrejection", (event) => {
    errors.push(String(event.reason?.message || event.reason));
  });
  const scripting = window.chrome?.scripting;
  let refreshHeld = false;
  let releaseRefreshHold = () => {};
  let refreshGate = Promise.resolve();
  if (scripting?.executeScript) {
    const readPage = scripting.executeScript.bind(scripting);
    scripting.executeScript = async (...args) => {
      if (refreshHeld) await refreshGate;
      return readPage(...args);
    };
  }
  const holdRefresh = () => {
    refreshHeld = true;
    refreshGate = new Promise((resolve) => { releaseRefreshHold = resolve; });
  };
  const releaseRefresh = () => {
    refreshHeld = false;
    releaseRefreshHold();
  };
  window.fetch = async (url, options = {}) => {
    const raw = typeof options.body === "string" ? options.body : "";
    const label = raw.includes(TASK_A) ? "A" : raw.includes(TASK_B) ? "B" : raw.includes(TASK_C) ? "C" : "";
    if (!label) {
      if (String(url).includes("model.invalid")) {
        const handle = createHandle("other");
        handle.snippet = raw.slice(0, 240);
        streams.push(handle);
        queueMicrotask(() => handle.finish("（意外请求）"));
        return new Response(handle.stream, { headers: { "content-type": "text/event-stream" } });
      }
      return new Response("{}", { status: 200, headers: { "content-type": "application/json" } });
    }
    const handle = createHandle(label);
    streams.push(handle);
    const abort = () => handle.failAbort();
    if (options.signal?.aborted) abort();
    else options.signal?.addEventListener("abort", abort, { once: true });
    return new Response(handle.stream, { headers: { "content-type": "text/event-stream" } });
  };
  const open = (label) => [...streams].reverse().find((stream) => stream.label === label && !stream.done);
  const details = () => snapshot(document, streams);
  return { window, document, errors, streams, open, details, holdRefresh, releaseRefresh };
}

function releasePanel(panel) {
  try { panel.releaseRefresh(); } catch { /* refresh gate already open */ }
  for (const stream of panel.streams) {
    try { stream.finish(); } catch { /* already closed */ }
  }
  panel.window.close();
}

function isStop(document) {
  return document.getElementById("btn-send")?.textContent === "■";
}

function barShown(document) {
  const bar = document.getElementById("session-bar");
  return Boolean(bar && !bar.classList.contains("hidden"));
}

function tab(document, sessionId) {
  return document.querySelector(`.session-tab[data-session-id="${sessionId}"]`);
}

function activeTab(document) {
  return document.querySelector(".session-tab.is-active");
}

function msgs(document) {
  return document.getElementById("msgs")?.textContent || "";
}

async function bootPanel(panel) {
  await until(
    () => panel.document.documentElement.dataset.pagelensWired === "1" && msgs(panel.document).includes("Reading Alpha"),
    "sidebar restored Alpha",
    panel.details,
  );
}

function typeInto(panel, text) {
  const input = panel.document.getElementById("input");
  input.value = text;
  input.dispatchEvent(new panel.window.Event("input", { bubbles: true }));
}

function sendText(panel, text) {
  typeInto(panel, text);
  panel.document.getElementById("btn-send").click();
}

test("双会话真正并行流式执行、互不串台与后台完成提示", { timeout: 60_000 }, async () => {
  const panel = await mountPanel();
  const { document, errors, open } = panel;
  try {
    await bootPanel(panel);
    sendText(panel, TASK_A);
    await until(() => {
      const current = tab(document, "Alpha");
      return barShown(document) && current?.dataset.status === "running" && current.classList.contains("is-active") && isStop(document);
    }, "session A enters running state", panel.details);
    open("A").push("甲片断1");
    await until(() => msgs(document).includes("甲片断1"), "session A first chunk", panel.details);

    document.getElementById("btn-new").click();
    await until(() => {
      const alpha = tab(document, "Alpha");
      const active = activeTab(document);
      return alpha?.dataset.status === "running"
        && active
        && active.dataset.sessionId !== "Alpha"
        && document.querySelector("#msgs .empty")
        && !isStop(document);
    }, "new session B comes to the foreground without aborting A", panel.details);

    sendText(panel, TASK_B);
    await until(() => {
      const running = document.querySelectorAll('.session-tab[data-status="running"]');
      return running.length === 2 && open("A") && open("B") && isStop(document);
    }, "A and B stream concurrently", panel.details);
    const bId = activeTab(document).dataset.sessionId;
    assert.ok(bId && bId !== "Alpha");

    open("A").push("甲片断2");
    open("B").push("乙片断1");
    await until(() => msgs(document).includes("乙片断1") && !msgs(document).includes("甲片断"), "foreground B stays isolated", panel.details);

    tab(document, "Alpha").querySelector(".session-tab-main").click();
    await until(() => (
      activeTab(document)?.dataset.sessionId === "Alpha"
      && msgs(document).includes("甲片断1甲片断2")
      && isStop(document)
    ), "session A shows both chunks live", panel.details);

    tab(document, bId).querySelector(".session-tab-main").click();
    await until(() => activeTab(document)?.dataset.sessionId === bId && msgs(document).includes("乙片断1"), "back to session B", panel.details);
    open("A").finish("甲结束");
    await until(() => tab(document, "Alpha")?.dataset.status === "done", "A finishes unread in the background", panel.details);
    assert.equal(tab(document, bId)?.dataset.status, "running");
    assert.equal(isStop(document), true);
    assert.equal(msgs(document).includes("甲片断"), false);
    assert.equal(msgs(document).includes("甲结束"), false);

    open("B").finish("乙结束");
    await until(() => !isStop(document) && msgs(document).includes("乙结束"), "session B finishes", panel.details);
    tab(document, "Alpha").querySelector(".session-tab-main").click();
    await until(() => (
      activeTab(document)?.dataset.sessionId === "Alpha"
      && tab(document, "Alpha")?.dataset.status === "idle"
      && msgs(document).includes("甲片断1甲片断2甲结束")
    ), "opening A clears the unread completion", panel.details);
    assert.deepEqual(errors, []);
  } finally {
    releasePanel(panel);
  }
});

test("独立停止与运行中页签二次点击防误关", { timeout: 60_000 }, async () => {
  const panel = await mountPanel();
  const { document, errors, open } = panel;
  try {
    await bootPanel(panel);
    // Hold page refresh so both sessions stay in the running state before either model request
    // returns; stopping there is the path that records 「已停止。」.
    panel.holdRefresh();
    sendText(panel, TASK_A);
    await until(() => tab(document, "Alpha")?.dataset.status === "running" && isStop(document) && !open("A"), "A running before its model request", panel.details);
    document.getElementById("btn-session-add").click();
    await until(() => activeTab(document)?.dataset.sessionId !== "Alpha" && !isStop(document), "blank session ready", panel.details);
    sendText(panel, TASK_B);
    await until(() => {
      const running = document.querySelectorAll('.session-tab[data-status="running"]');
      return running.length === 2 && !open("A") && !open("B");
    }, "A and B running together", panel.details);
    const bId = activeTab(document).dataset.sessionId;

    tab(document, "Alpha").querySelector(".session-tab-main").click();
    await until(() => activeTab(document)?.dataset.sessionId === "Alpha" && isStop(document), "A is the foreground stop target", panel.details);
    document.getElementById("btn-send").click();
    panel.releaseRefresh();
    await until(() => tab(document, "Alpha")?.dataset.status !== "running" && msgs(document).includes("已停止。"), "only A stops", panel.details);
    assert.equal(tab(document, bId)?.dataset.status, "running");
    await until(() => open("B"), "B continues into its model request", panel.details);
    open("B").finish("乙完整答复");
    await until(() => tab(document, bId)?.dataset.status === "done", "B completes in the background", panel.details);
    tab(document, bId).querySelector(".session-tab-main").click();
    await until(() => activeTab(document)?.dataset.sessionId === bId && msgs(document).includes("乙完整答复"), "B keeps its full answer", panel.details);

    document.getElementById("btn-session-add").click();
    await until(() => document.querySelector("#msgs .empty") && !isStop(document), "session C is blank", panel.details);
    sendText(panel, TASK_C);
    await until(() => activeTab(document)?.dataset.status === "running" && open("C"), "C running", panel.details);
    const cId = activeTab(document).dataset.sessionId;
    tab(document, "Alpha").querySelector(".session-tab-main").click();
    await until(() => activeTab(document)?.dataset.sessionId === "Alpha" && msgs(document).includes("已停止。"), "foreground returns to A", panel.details);
    const foreground = msgs(document);
    const closeBtn = () => tab(document, cId)?.querySelector(".session-tab-close");

    closeBtn().click();
    await until(() => closeBtn()?.classList.contains("is-armed") && closeBtn()?.textContent === "停", "first close arms the running tab", panel.details);
    assert.equal(tab(document, cId)?.dataset.status, "running");
    assert.ok(tab(document, cId));

    closeBtn().click();
    await until(() => !tab(document, cId), "second close aborts and removes C", panel.details);
    assert.equal(activeTab(document)?.dataset.sessionId, "Alpha");
    assert.equal(msgs(document), foreground);
    assert.equal(msgs(document).includes("已停止。"), true);
    assert.deepEqual(errors, []);
  } finally {
    releasePanel(panel);
  }
});

test("跨会话输入框草稿隔离与历史视图不中断后台运行", { timeout: 60_000 }, async () => {
  const panel = await mountPanel();
  const { document, errors, open } = panel;
  try {
    await bootPanel(panel);
    typeInto(panel, "草稿甲");
    document.getElementById("btn-new").click();
    await until(() => {
      const active = activeTab(document);
      return barShown(document) && active && active.dataset.sessionId !== "Alpha" && document.getElementById("input").value === "";
    }, "session B is a fresh draft", panel.details);
    typeInto(panel, "草稿乙");
    tab(document, "Alpha").querySelector(".session-tab-main").click();
    await until(() => activeTab(document)?.dataset.sessionId === "Alpha" && document.getElementById("input").value === "草稿甲", "draft A restored", panel.details);
    document.querySelector('.session-tab:not([data-session-id="Alpha"]) .session-tab-main').click();
    await until(() => activeTab(document)?.dataset.sessionId !== "Alpha" && document.getElementById("input").value === "草稿乙", "draft B restored", panel.details);

    tab(document, "Alpha").querySelector(".session-tab-main").click();
    await until(() => activeTab(document)?.dataset.sessionId === "Alpha" && document.getElementById("input").value === "草稿甲", "back on A before sending", panel.details);
    sendText(panel, TASK_A);
    await until(() => tab(document, "Alpha")?.dataset.status === "running" && open("A"), "A running before history", panel.details);
    document.getElementById("btn-history").click();
    await until(() => {
      const history = document.getElementById("view-history");
      const badge = document.querySelector('.hist-item[data-session-id="Alpha"] .hist-running-badge');
      return history && !history.classList.contains("hidden") && badge?.textContent.includes("运行中");
    }, "history marks the running session", panel.details);

    document.querySelector('.hist-item[data-session-id="Beta"] .hist-main').click();
    await until(() => {
      const chat = document.getElementById("view-chat");
      const alpha = tab(document, "Alpha");
      return chat && !chat.classList.contains("hidden")
        && msgs(document).includes("Reading Beta")
        && barShown(document)
        && alpha?.dataset.status === "running";
    }, "Beta opens while A keeps running", panel.details);
    open("A").finish("甲历史完成");
    await until(() => tab(document, "Alpha")?.dataset.status === "done", "A finishes behind Beta", panel.details);
    assert.equal(msgs(document).includes("Reading Beta"), true);
    assert.equal(msgs(document).includes("甲历史完成"), false);
    assert.deepEqual(errors, []);
  } finally {
    releasePanel(panel);
  }
});

test("多会话并行 HITL 授权串行排队与按会话信任隔离", async () => {
  resetSessionStoreForTest();
  const dom = new JSDOM(`<!doctype html><body>
    <div id="hitl-modal" class="hitl-modal hidden">
      <span id="hitl-title"></span>
      <span id="hitl-session-badge" class="hitl-session-badge hidden"></span>
      <span id="hitl-timer"></span>
      <div id="hitl-desc"></div>
      <pre id="hitl-cmd" class="hidden"></pre>
      <label id="hitl-session-label"><input type="checkbox" id="hitl-session-remember" /></label>
      <button type="button" id="btn-hitl-reject">拒绝</button>
      <button type="button" id="btn-hitl-approve">允许执行</button>
    </div>
    <span id="hitl-badge" class="hidden"></span>
  </body>`, { url: "https://fixture.invalid/", pretendToBeVisual: true });
  const previous = { document: globalThis.document, window: globalThis.window };
  globalThis.window = dom.window;
  globalThis.document = dom.window.document;
  const sess1 = createSessionRecord({ id: "sess1" });
  const sess2 = createSessionRecord({ id: "sess2" });
  const remembered = [];
  const decisions = {};
  const ac1 = new AbortController();
  const ac2 = new AbortController();
  try {
    const { showHitlModal } = await import("../sidepanel/hitl-ui.js");
    showHitlModal({
      toolName: "run_shell",
      args: { command: "echo sess1" },
      reason: "会话甲请求特权操作",
      session: sess1,
      sessionTitle: "甲会话",
      signal: ac1.signal,
      timeoutSeconds: 30,
      onRememberSession: () => remembered.push("sess1"),
      onDecision: (decision) => { decisions.sess1 = decision; },
    });
    showHitlModal({
      toolName: "run_shell",
      args: { command: "echo sess2" },
      reason: "会话乙请求特权操作",
      session: sess2,
      sessionTitle: "乙会话",
      signal: ac2.signal,
      timeoutSeconds: 30,
      onRememberSession: () => remembered.push("sess2"),
      onDecision: (decision) => { decisions.sess2 = decision; },
    });

    const modal = document.getElementById("hitl-modal");
    const badge = document.getElementById("hitl-session-badge");
    assert.equal(modal.classList.contains("hidden"), false);
    assert.equal(badge.classList.contains("hidden"), false);
    assert.match(badge.textContent, /甲会话/);
    assert.equal(sess1.needsAttention, true);
    assert.equal(sess2.needsAttention, true);

    document.getElementById("hitl-session-remember").checked = true;
    document.getElementById("btn-hitl-approve").click();
    assert.deepEqual(remembered, ["sess1"]);
    assert.equal(decisions.sess1?.allow, true);
    assert.equal(sess1.needsAttention, false);
    assert.equal(sess2.needsAttention, true);
    assert.equal(modal.classList.contains("hidden"), false);
    assert.match(badge.textContent, /乙会话/);
    assert.equal(document.getElementById("hitl-session-remember").checked, false);

    ac2.abort();
    assert.equal(decisions.sess2?.allow, false);
    assert.equal(modal.classList.contains("hidden"), true);
    assert.equal(sess2.needsAttention, false);
    assert.deepEqual(remembered, ["sess1"]);
  } finally {
    ac2.abort();
    ac1.abort();
    dom.window.close();
    globalThis.document = previous.document;
    globalThis.window = previous.window;
  }
});

test("并行槽位上限与空闲淘汰", () => {
  resetSessionStoreForTest();
  const running = getActiveSession();
  running.busy = true;
  running.updatedAt = 1;

  const oldestIdle = createSessionSlot({ updatedAt: 2 });
  for (let index = 0; index < 5; index += 1) createSessionSlot({ updatedAt: 50 + index });
  const activeIdle = createSessionSlot({ updatedAt: 3 });
  assert.equal(listOpenSessions().length, MAX_OPEN_SESSIONS);
  assert.equal(getActiveSession().slotId, activeIdle.slotId);

  const ninth = createSessionSlot({ updatedAt: 99 });
  assert.equal(listOpenSessions().length, MAX_OPEN_SESSIONS);
  assert.equal(getSessionBySlot(oldestIdle.slotId), null);
  assert.ok(getSessionBySlot(running.slotId));
  assert.equal(getSessionBySlot(running.slotId).busy, true);
  assert.ok(getSessionBySlot(activeIdle.slotId));
  assert.equal(getActiveSession().slotId, ninth.slotId);

  for (const session of listOpenSessions()) session.busy = true;
  assert.throws(() => createSessionSlot({ updatedAt: 1000 }), { code: "MAX_SESSIONS_BUSY" });
  assert.equal(listOpenSessions().length, MAX_OPEN_SESSIONS);
  assert.equal(listOpenSessions().every((session) => session.busy), true);
  resetSessionStoreForTest();
});
