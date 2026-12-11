import { DELEGATE_STORAGE_KEY, MAX_CONCURRENT_TASKS } from "../lib/agent/delegate.js";
import { originGroupOf } from "../lib/agent/origin-pacer.js";
import { cancelWindowMail, listPeerWindows, mailKey, readWindowMail, sendWindowMail, waitForWindowResult, WORK_STATUS } from "../lib/window-mail.js";

export const MAX_SAME_ORIGIN_PARALLEL = 2;

const TASK_URL_RE = /https?:\/\/[^\s"'<>）)】,，。;；]+/;

export function extractTaskOrigin(text) {
  const match = String(text ?? "").match(TASK_URL_RE);
  if (!match) return "";
  return originGroupOf(match[0]) || "";
}

export function windowMailTools(from, getCapsule, userMessageId, options = {}) {
  const resolveFrom = async () => {
    const value = typeof from === "function" ? await from() : from;
    return value;
  };
  const requestKey = callId => userMessageId && callId ? `${userMessageId}/${callId}` : undefined;
  async function cancelDispatched(taskId, fromWindowId) {
    const senderWindowId = fromWindowId ?? await resolveFrom();
    await cancelWindowMail(senderWindowId, taskId);
  }
  // 停止只取消这一条，任务已不是 running 时不再发送。
  async function cancelIfStillRunning(taskId, fromWindowId) {
    const senderWindowId = fromWindowId ?? await resolveFrom();
    const row = (await readWindowMail(senderWindowId)).find(item => item.id === taskId && item.kind === "task");
    if (row && row.status !== "running") return;
    await cancelDispatched(taskId, senderWindowId);
  }
  const empty = { type: "object", properties: {}, additionalProperties: false };
  const target = { type: "object", properties: {
    windowId: { type: "integer", description: "来自 list_task_windows 的目标窗口 ID" },
    text: { type: "string", minLength: 1, maxLength: 8000 },
  }, required: ["windowId", "text"], additionalProperties: false };
  return [
    {
      name: "run_parallel_tasks",
      description: "将一个任务拆为可独立执行的子任务后，一次提交全部分工。每项自动新开一个专用后台 Chrome 窗口并行执行，收齐回执后由你汇总。简单任务直接在本窗口完成。",
      parameters: { ...empty, properties: { tasks: {
        type: "array", minItems: 2, maxItems: MAX_CONCURRENT_TASKS,
        items: { type: "string", minLength: 1, maxLength: 8000 },
        description: "每项是给一个新窗口的完整任务，含可用来源网址、要查的问题和预期产出。工作窗口从空白页开始，只能使用自己的标签。",
      } }, required: ["tasks"] },
      async execute({ tasks }, { signal, callId } = {}) {
        if (!Array.isArray(tasks) || tasks.length < 2 || tasks.length > MAX_CONCURRENT_TASKS ||
            tasks.some(t => typeof t !== "string" || !t.trim() || t.trim().length > 8000)) {
          throw new Error(`请一次提供 2 至 ${MAX_CONCURRENT_TASKS} 项独立任务，每项最多 8000 字。`);
        }
        signal?.throwIfAborted();
        const batch = requestKey(callId) || crypto.randomUUID();
        const capsule = getCapsule() || {};
        const policy = options?.getParallelPolicy?.() || {};
        const originInFlight = new Map();
        const originWaiters = new Map();
        function acquireOrigin(origin) {
          if (!origin) return Promise.resolve();
          const inflight = originInFlight.get(origin) || 0;
          if (inflight < MAX_SAME_ORIGIN_PARALLEL) {
            originInFlight.set(origin, inflight + 1);
            return Promise.resolve();
          }
          return new Promise((resolve, reject) => {
            let settled = false;
            const waiter = {
              grant() {
                if (settled) return false;
                settled = true;
                signal?.removeEventListener("abort", onAbort);
                resolve();
                return true;
              },
            };
            function onAbort() {
              if (settled) return;
              settled = true;
              const queue = originWaiters.get(origin);
              const at = queue?.indexOf(waiter) ?? -1;
              if (at >= 0) queue.splice(at, 1);
              const reason = signal?.reason;
              reject(reason instanceof Error ? reason : new DOMException("The operation was aborted.", "AbortError"));
            }
            const waiters = originWaiters.get(origin) || [];
            waiters.push(waiter);
            originWaiters.set(origin, waiters);
            if (signal?.aborted) {
              onAbort();
              return;
            }
            signal?.addEventListener("abort", onAbort, { once: true });
          });
        }
        function releaseOrigin(origin) {
          if (!origin) return;
          const waiters = originWaiters.get(origin);
          while (waiters?.length) {
            const next = waiters.shift();
            if (next.grant()) return;
          }
          originInFlight.set(origin, Math.max(0, (originInFlight.get(origin) || 0) - 1));
        }
        const results = await Promise.all(tasks.map(async (text, index) => {
          const origin = extractTaskOrigin(text);
          let held = false;
          let dispatchedId = null;
          let currentFrom = null;
          try {
            await acquireOrigin(origin);
            held = true;
            signal?.throwIfAborted();
            currentFrom = await resolveFrom();
            const entry = await sendWindowMail(currentFrom, null, "auto_task", text, capsule, `auto/${batch}/${index}`,
              policy.ephemeral === true ? { ephemeral: true, parentLeaseId: policy.parentLeaseId || null } : undefined);
            dispatchedId = entry?.id || null;
            return await waitForWindowResult(currentFrom, entry.id, signal);
          } catch (err) {
            if (signal?.aborted) signal.throwIfAborted();
            if (dispatchedId && currentFrom != null) {
              try { await cancelWindowMail(currentFrom, dispatchedId); } catch { /* 先汇报等待失败 */ }
            }
            return { text, status: "failed", result: err?.message || String(err) };
          } finally {
            if (held) releaseOrigin(origin);
          }
        }));
        if (results.length > 0 && results.every((item) => item?.status === "failed")) {
          const summary = results.map((item) => `${item.text}: ${item.result || ""}`).join("；");
          throw new Error(`并行任务全部失败：${summary}`);
        }
        return JSON.stringify(results);
      },
    },
    {
      name: "list_task_windows", description: "获取本窗口和可通信的普通窗口 ID。", parameters: empty,
      execute: async () => {
        const currentFrom = await resolveFrom();
        return JSON.stringify({ current: currentFrom, peers: await listPeerWindows(currentFrom) });
      },
    },
    {
      name: "read_window_inbox", description: "读取近期来往消息和回执。传入本窗口派发的 taskId 时会等待该任务的结果。",
      parameters: { ...empty, properties: { taskId: { type: "string" } } },
      execute: async ({ taskId } = {}, { signal } = {}) => {
        const currentFrom = await resolveFrom();
        return JSON.stringify(taskId
          ? await waitForWindowResult(currentFrom, taskId, signal) : (await readWindowMail(currentFrom)).slice(0, 20));
      },
    },
    {
      name: "send_window_message", description: "把一条文本直接送到目标窗口的收件箱。", parameters: target,
      execute: async ({ windowId, text }, { callId } = {}) => {
        const currentFrom = await resolveFrom();
        return JSON.stringify(await sendWindowMail(currentFrom, windowId, "message", text, undefined, requestKey(callId)));
      },
    },
    {
      name: "delegate_window_task", description: "请目标窗口用自己的标签完成任务，等待并返回结果。发起窗口可直接据此回答用户。",
      parameters: { ...target, properties: { ...target.properties,
        background: { type: "boolean", description: "并发分工时设为 true，立即返回 taskId。随后可用 read_window_inbox 等待结果。" },
      } },
      async execute({ windowId, text, background }, { signal, callId } = {}) {
        signal?.throwIfAborted();
        const currentFrom = await resolveFrom();
        const entry = await sendWindowMail(currentFrom, windowId, "task", text, getCapsule() || {}, requestKey(callId));
        if (signal?.aborted) {
          try { await cancelDispatched(entry.id, currentFrom); } catch { /* 中止优先于取消失败 */ }
          signal.throwIfAborted();
        }
        if (!background) return JSON.stringify(await waitForWindowResult(currentFrom, entry.id, signal));
        const taskId = entry.id;
        const onAbort = () => { cancelIfStillRunning(taskId, currentFrom).catch(() => {}); };
        signal?.addEventListener("abort", onAbort, { once: true });
        if (signal?.aborted) {
          signal.removeEventListener("abort", onAbort);
          try { await cancelDispatched(taskId, currentFrom); } catch { /* 中止优先于取消失败 */ }
          signal.throwIfAborted();
        }
        return JSON.stringify({ taskId, status: entry.status });
      },
    },
  ];
}

export function bindWindowMail(windowId) {
  const box = document.getElementById("window-mail");
  const select = document.getElementById("window-peer");
  const draft = document.getElementById("window-mail-text");
  const log = document.getElementById("window-mail-log");
  const status = document.getElementById("window-mail-status");
  const summary = box.querySelector("summary");
  const dockMeta = document.getElementById("dock-window-mail-meta");
  let currentWindowId = windowId;
  let revision = 0;
  let peerRevision = 0;
  let previous = "";
  const titleText = () => `窗口协作 · 本窗口 ${currentWindowId}`;
  function paintWindowLabels() {
    box.dataset.windowId = String(currentWindowId);
    if (dockMeta) dockMeta.textContent = `本窗口 #${currentWindowId}`;
    summary.textContent = titleText();
  }
  paintWindowLabels();
  async function refreshPeers() {
    const current = ++peerRevision;
    const peers = await listPeerWindows(currentWindowId);
    if (current !== peerRevision) return;
    const selected = select.value;
    select.replaceChildren(new Option(peers.length ? "选择接收窗口" : "暂无其他窗口", ""));
    for (const id of peers) select.add(new Option(`窗口 ${id}`, String(id)));
    select.value = peers.includes(Number(selected)) ? selected : "";
  }
  async function render() {
    const current = ++revision;
    const activeWindowId = currentWindowId;
    const entries = await readWindowMail(activeWindowId);
    if (current !== revision) return;
    const signature = JSON.stringify([activeWindowId, entries.map(e => [e.id, e.status])]);
    if (signature === previous) return;
    previous = signature;
    const latest = entries[0];
    const title = titleText();
    if (latest) {
      const returned = latest.kind === "task" && latest.status !== "running";
      const source = returned ? latest.to : latest.from;
      const peer = latest.from === activeWindowId ? latest.to : latest.from;
      const label = latest.kind === "task" ? WORK_STATUS[latest.status] : "消息";
      summary.textContent = `${title} · ${label} · ${source === activeWindowId ? "发往" : "来自"}窗口 ${peer}`;
    } else summary.textContent = title;
    const rows = entries.map(e => {
      const row = document.createElement("li");
      const label = document.createElement("strong");
      label.textContent = `窗口 ${e.from} → ${e.to} · ${e.kind === "task" ? WORK_STATUS[e.status] : "消息"}`;
      const body = document.createElement("div");
      body.textContent = e.text;
      row.append(label, body);
      if (e.result) {
        const result = document.createElement("p");
        result.textContent = `窗口 ${e.to} 回执 · ${e.result}`;
        row.append(result);
      }
      return row;
    });
    log.replaceChildren(...rows);
  }
  const report = err => { status.textContent = err.message; };
  chrome.storage.onChanged.addListener((changes, area) => {
    if (area === "session" && (changes[mailKey(currentWindowId)] || changes[DELEGATE_STORAGE_KEY])) render().catch(report);
  });
  box.addEventListener("toggle", () => { if (box.open) refreshPeers().catch(report); });
  chrome.windows.onCreated.addListener(() => refreshPeers().catch(report));
  chrome.windows.onRemoved.addListener(() => refreshPeers().catch(report));
  let sending = false;
  for (const button of box.querySelectorAll("button[data-kind]")) {
    button.addEventListener("click", async () => {
      if (sending) return;
      if (!select.value || !draft.value.trim()) {
        status.textContent = "请选择接收窗口并填写内容。";
        return;
      }
      const text = draft.value;
      sending = true;
      try {
        await sendWindowMail(currentWindowId, Number(select.value), button.dataset.kind, text);
        if (draft.value === text) draft.value = "";
        status.textContent = button.dataset.kind === "task" ? "任务已派发，结果将在此显示。" : "消息已送达。";
      } catch (err) { report(err); }
      finally { sending = false; }
    });
  }
  render().catch(report);
  refreshPeers().catch(report);
  return {
    setWindowId(nextWindowId) {
      if (!Number.isInteger(nextWindowId) || nextWindowId < 0 || nextWindowId === currentWindowId) return;
      currentWindowId = nextWindowId;
      previous = "";
      paintWindowLabels();
      render().catch(report);
      refreshPeers().catch(report);
    },
  };
}
