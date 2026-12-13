/**
 * Independent streaming runner for SideChat threads.
 * Each sideChatId gets its own AbortController on the owning session and never
 * blocks another session's main loop.
 */

import { currentPageMeta, persistSessionRecord } from "./session.js";
import { getActiveSession, isSessionActive } from "./session-store.js";
import { state } from "./state.js";
import { completeChat, streamTurn } from "../lib/openai.js";
import { buildDistillMessages, buildForkMessages, deriveSideChatTitle } from "../lib/sidechat-context.js";
import { isModelReady, resolveModel } from "../lib/storage.js";

function sideChatRuntime(session) {
  if (!session) return { chats: [], aborts: new Map(), running: new Set() };
  if (!Array.isArray(session.sideChats)) session.sideChats = [];
  if (!(session.sideChatAborts instanceof Map)) session.sideChatAborts = new Map();
  if (!(session.sideChatRunningIds instanceof Set)) session.sideChatRunningIds = new Set();
  return { chats: session.sideChats, aborts: session.sideChatAborts, running: session.sideChatRunningIds };
}

function findSideChat(id, session = getActiveSession()) {
  return sideChatRuntime(session).chats.find((sc) => sc.id === id) || null;
}

function emitSideChat(session, fn, ...args) {
  if (!isSessionActive(session)) return;
  fn?.(...args);
}

export function isSideChatRunning(id) {
  return Boolean(id && sideChatRuntime(getActiveSession()).running.has(id));
}

export function stopSideChatTurn(sideChatId) {
  const ctrl = sideChatRuntime(getActiveSession()).aborts.get(sideChatId);
  if (ctrl) {
    try {
      ctrl.abort();
    } catch {
      /* ignore */
    }
  }
}

export async function sendSideChatTurn(sideChatId, userText, { onUpdate, onDone } = {}) {
  const session = getActiveSession();
  const { aborts, running } = sideChatRuntime(session);
  const cleanText = String(userText || "").trim();
  const sc = findSideChat(sideChatId, session);
  if (!sc || !cleanText) return;

  if (running.has(sideChatId)) {
    aborts.get(sideChatId)?.abort();
  }

  const now = Date.now();
  const isFirstTurn = (sc.messages || []).length === 0;
  if (isFirstTurn && sc.forkType !== "selection") {
    sc.title = deriveSideChatTitle({ userText: cleanText, forkType: sc.forkType });
  }

  const userMsg = {
    id: crypto.randomUUID(),
    role: "user",
    text: cleanText,
    createdAt: now,
  };
  const botMsg = {
    id: crypto.randomUUID(),
    role: "bot",
    text: "…",
    thinking: "",
    createdAt: now,
  };
  sc.messages.push(userMsg, botMsg);
  sc.updatedAt = now;

  const model = resolveModel(state.settings, "text");
  if (!isModelReady(model)) {
    botMsg.text = "未配置文本模型。请先点击右上角设置添加服务商并勾选模型。";
    botMsg.error = true;
    emitSideChat(session, onUpdate, sideChatId);
    emitSideChat(session, onDone, sideChatId);
    return;
  }

  const abort = new AbortController();
  aborts.set(sideChatId, abort);
  running.add(sideChatId);
  emitSideChat(session, onUpdate, sideChatId);

  const pageMeta = currentPageMeta();
  const pageExcerpt = state.share
    ? (session.chatRef?.context || state.pack?.text || "")
    : "";

  const apiMessages = buildForkMessages({
    settings: state.settings,
    sessionMessages: session.messages,
    pageMeta,
    pageExcerpt,
    sideChat: sc,
    userText: cleanText,
  });

  const startedAt = Date.now();
  try {
    const res = await streamTurn(
      model,
      {
        messages: apiMessages,
        signal: abort.signal,
        onReasoningDelta: (delta) => {
          botMsg.thinking = (botMsg.thinking || "") + delta;
          emitSideChat(session, onUpdate, sideChatId, { streaming: true });
        },
      },
      (delta) => {
        if (botMsg.text === "…") botMsg.text = "";
        botMsg.text += delta;
        emitSideChat(session, onUpdate, sideChatId, { streaming: true });
      },
    );

    if (res?.content) botMsg.text = res.content;
    else if (botMsg.text === "…") {
      const reasoningOnly = Boolean(res?.reasoning);
      botMsg.text = reasoningOnly ? "（已完成思考，未输出进一步正文）" : "模型未返回正文，请重试。";
      // A reasoning-only placeholder is not an answer. Mark it so the next turn
      // skips it in history and it does not count as a distillable reply.
      if (reasoningOnly) botMsg.error = true;
    }
    if (res?.reasoning && !botMsg.thinking) botMsg.thinking = res.reasoning;
    botMsg.metrics = {
      durationMs: Math.max(1, Date.now() - startedAt),
      inputTokens: res?.usage?.promptTokens || 0,
      outputTokens: res?.usage?.completionTokens || 0,
      totalTokens: res?.usage?.totalTokens || 0,
      finishReason: res?.finishReason || "stop",
      endedAt: Date.now(),
    };
  } catch (err) {
    const isAbort = err?.name === "AbortError";
    if (isAbort) {
      botMsg.text = botMsg.text && botMsg.text !== "…" ? botMsg.text : "已停止。";
    } else {
      botMsg.text = "请求失败：" + (err?.message || String(err));
      botMsg.error = true;
    }
    botMsg.metrics = {
      durationMs: Math.max(1, Date.now() - startedAt),
      inputTokens: 0,
      outputTokens: 0,
      totalTokens: 0,
      finishReason: isAbort ? "abort" : "error",
      endedAt: Date.now(),
    };
  } finally {
    if (aborts.get(sideChatId) === abort) aborts.delete(sideChatId);
    running.delete(sideChatId);
    sc.updatedAt = Date.now();
    await persistSessionRecord(session).catch(() => {});
    emitSideChat(session, onDone, sideChatId);
  }
}

export async function distillSideChatNote(sideChatId, { onDone } = {}) {
  const session = getActiveSession();
  const sc = findSideChat(sideChatId, session);
  if (!sc) return "";
  const model = resolveModel(state.settings, "text");
  if (!isModelReady(model)) {
    throw new Error("未配置文本模型");
  }
  const hasAnswer = (sc.messages || []).some((m) => m.role === "bot" && !m.error && m.text && m.text !== "…");
  if (!hasAnswer) {
    throw new Error("请先在旁注里至少完成一轮问答后再凝练批注");
  }
  const messages = buildDistillMessages({ settings: state.settings, sideChat: sc });
  const summary = await completeChat(model, {
    messages,
    temperature: 0.2,
    maxTokens: 240,
  });
  const clean = String(summary || "").replace(/^["「『]+|["」』]+$/g, "").replace(/\s+/g, " ").trim();
  if (!clean) throw new Error("未能生成有效总结，请重试");
  sc.pinnedNote = clean.slice(0, 300);
  sc.updatedAt = Date.now();
  await persistSessionRecord(session).catch(() => {});
  emitSideChat(session, onDone, sideChatId);
  return sc.pinnedNote;
}
