/**
 * Browser-safe distill of ppeng-agent-core L4 `createAgentLoop`:
 *   prepare → model → (optional) tools → repeat until stop / maxTurns / abort
 *
 * Packs each model call with repair + compression (payload only).
 * Can resume from a checkpointed history (pending tool_calls are executed first).
 */

import { CHAR_BUDGET, cloneHistory, packForModel, repairMessages } from "./context.js";
import { interceptToolOutput } from "./tool-guardian.js";
import {
  ARCHIVE_SEARCH_STREAK,
  BLOCKED_SHELL_STREAK,
  DIR_BROWSE_LIMIT,
  SEARCH_SHELL_LIMIT,
  SIMILAR_SEARCH_LIMIT,
  canonicalToolSignature,
  countCodeSearchRuns,
  countDirectoryBrowseRuns,
  countSimilarSearchRuns,
  isCodeSearchCommand,
  isDirectoryBrowseCommand,
  isShellCommandWhitelisted,
  shellPolicyBlock,
} from "./shell-policy.js";
import {
  assessChromeToolRepeat,
  checkLookupBudget,
  classifyToolOutcomeForLedger,
  createChromeToolGate,
  ensureRepeatLedger,
  finalizeChromeToolTurn,
  formatGateDigestLedger,
  isBlockedContent,
  noteDuplicateBlock,
  noteSuccessfulChromeTool,
  safeShellHistory,
} from "./chrome-loop-tools.js";
import {
  buildRedundancyBlockMessage,
  didLastOutcomeChange,
  noteArtifactArchived,
  recordToolOutcome,
  safeJsonStringify,
} from "./tool-repeat-guard.js";
import { debugLog } from "../debug-log.js";

function serializeToolArgs(raw) {
  if (typeof raw === "string") return raw;
  try {
    return safeJsonStringify(raw ?? {}) || "{}";
  } catch {
    return "{}";
  }
}

function safeArgText(value) {
  if (value == null) return "";
  if (typeof value === "string") return value;
  if (typeof value === "number" || typeof value === "boolean" || typeof value === "bigint") return String(value);
  if (typeof value === "object") return safeJsonStringify(value);
  return "";
}

function safeText(value) {
  if (value == null) return "";
  if (typeof value === "string") return value;
  try {
    return String(value);
  } catch {
    return safeJsonStringify(value);
  }
}

export const MAX_TURNS = 12;
const TOOL_RESULT_CHARS = 12000;

/** `0` / negative / `Infinity` means no turn cap. Omitted or invalid falls back to `MAX_TURNS`. */
export function resolveMaxTurns(raw) {
  if (raw == null || raw === "") return MAX_TURNS;
  const n = Number(raw);
  if (!Number.isFinite(n)) return n === Infinity ? Infinity : MAX_TURNS;
  if (n <= 0) return Infinity;
  return Math.floor(n);
}

export function createAgentLoop(host) {
  return {
    async run(userText, options = {}) {
      return runLoop(host, userText, options);
    },
  };
}

async function runLoop(host, userText, options) {
  const signal = options.signal;
  const onEvent = options.onEvent || (() => {});
  const budget = host.charBudget || CHAR_BUDGET;
  const maxTurns = resolveMaxTurns(host.maxTurns);
  const sessionId = options.sessionId || host.sessionId || "default";
  const gate = createChromeToolGate();

  let history = cloneHistory(options.history || []);
  if (!options.resume) {
    history.push({ role: "user", content: userText });
  } else if (!history.length && userText) {
    history.push({ role: "user", content: userText });
  }

  let lastText = options.lastText || "";
  let turnsUsed = Number(options.turnsUsed) || 0;
  const startTime = Date.now();
  let totalInputTokens = 0;
  let totalOutputTokens = 0;
  const traceSteps = [];

  const buildMetrics = (finishReason) => ({
    durationMs: Math.max(1, Date.now() - startTime),
    inputTokens: totalInputTokens,
    outputTokens: totalOutputTokens,
    totalTokens: totalInputTokens + totalOutputTokens,
    finishReason: safeText(finishReason || "stop"),
    endedAt: Date.now(),
  });

  const checkpoint = (extra = {}) => {
    onEvent({
      type: "checkpoint",
      history: cloneHistory(history),
      lastText,
      turnsUsed,
      ...extra,
    });
  };

  const repaired = repairMessages(history, { completePending: false });
  history = repaired.messages;
  ensureRepeatLedger(gate, history);
  checkpoint();

  if (repaired.pending.length) {
    const aborted = await appendToolResults(host, repaired.pending, history, signal, onEvent, checkpoint, sessionId, traceSteps, gate);
    if (aborted) {
      onEvent({ type: "abort" });
      debugLog("agent.end", { reason: "abort", turnsUsed, sessionId });
      return { reason: "abort", text: lastText, history, turnsUsed, metrics: buildMetrics("abort"), traceSteps };
    }
  }

  while (turnsUsed < maxTurns) {
    if (signal?.aborted) {
      onEvent({ type: "abort" });
      debugLog("agent.end", { reason: "abort", turnsUsed, sessionId });
      return { reason: "abort", text: lastText, history, turnsUsed, metrics: buildMetrics("abort"), traceSteps };
    }
    onEvent({ type: "turn_prepared", turn: turnsUsed });
    debugLog("agent.turn", { turn: turnsUsed, maxTurns: Number.isFinite(maxTurns) ? maxTurns : 0, sessionId });
    traceSteps.push({ type: "turn_start", turn: turnsUsed, timestamp: Date.now() });

    const packedHist = packForModel(history, { budget, sessionId });
    if (packedHist.compressed) {
      onEvent({
        type: "compressed",
        before: packedHist.before,
        after: packedHist.after,
      });
      traceSteps.push({
        type: "compressed",
        turn: turnsUsed,
        before: packedHist.before,
        after: packedHist.after,
        timestamp: Date.now(),
      });
    }
    const finalTurn = gate.forceAnswer || (Number.isFinite(maxTurns) && turnsUsed === maxTurns - 1);
    // Reserve the last call for a user-facing answer, never another tool batch.
    // Plain messages avoid providers rejecting historical tools without schemas.
    const packed = [{ role: "system", content: host.systemPrompt }, ...packedHist.messages];
    const digestLedger = gate.forceAnswer ? formatGateDigestLedger(gate) : "";
    const lastTurnNudge = [
      "这是本次任务的最后一轮，工具已关闭。请基于已取得的正文和工具结果直接回答用户；明确说明未读取或未完成的部分。不要编造内容，不要继续规划、承诺稍后读取或声称未完成的操作成功。",
      digestLedger,
    ].filter(Boolean).join("\n\n");
    const modelMessages = finalTurn ? [
      ...withoutToolCalls(packed),
      { role: 'system', content: lastTurnNudge },
    ] : packed;

    let result;
    let activeTools = [];
    const modelStart = Date.now();
    try {
      const allHostTools = host.allTools || host.tools || [];
      const toolMap = new Map();
      for (const t of host.tools || []) toolMap.set(t.name, t);
      // Ensure all tools referenced in history are present in tools declaration to avoid API 400 rejection
      for (const m of packed) {
        if (Array.isArray(m?.tool_calls)) {
          for (const tc of m.tool_calls) {
            const name = tc?.function?.name || tc?.name;
            if (name && !toolMap.has(name)) {
              const found = allHostTools.find((t) => t.name === name);
              if (found) toolMap.set(name, found);
            }
          }
        }
      }
      activeTools = finalTurn ? [] : Array.from(toolMap.values());
      if (turnsUsed === 0) console.info("[pagelens] model first-turn", activeTools.length, "tools");
      result = await host.model.runTurn({
        messages: modelMessages,
        tools: activeTools.map(toOpenAITool),
        signal,
        onTextDelta: options.onTextDelta,
        onReasoningDelta: options.onReasoningDelta,
      });
    } catch (err) {
      const msg = safeText(err?.message ?? err);
      if (!finalTurn && /tools|tool_choice|functions/i.test(msg) && host.tools?.length) {
        console.warn("[pagelens] model tools rejected, retrying with sanitized messages", msg);
        activeTools = [];
        const fallbackMessages = withoutToolCalls(packed);
        result = await host.model.runTurn({
          messages: fallbackMessages,
          tools: [],
          signal,
          onTextDelta: options.onTextDelta,
          onReasoningDelta: options.onReasoningDelta,
        });
      } else {
        throw err;
      }
    }

    turnsUsed += 1;
    if (!result || typeof result !== "object") result = { content: "", reasoning: "", toolCalls: [] };
    if (result.content && result.reasoning && safeText(result.content).trim() === safeText(result.reasoning).trim()) result.content = "";
    const turnInput = Number(result.usage?.promptTokens) || 0;
    const turnOutput = Number(result.usage?.completionTokens) || 0;
    totalInputTokens += turnInput;
    totalOutputTokens += turnOutput;

    lastText = result.content || lastText;
    const finishReason = result.finishReason || (result.toolCalls?.length ? "tool_calls" : "stop");

    traceSteps.push({
      type: "model_turn",
      turn: turnsUsed,
      durationMs: Date.now() - modelStart,
      messages: modelMessages,
      tools: activeTools.map((t) => ({ name: t.name, description: t.description })),
      content: result.content || "",
      reasoning: result.reasoning || "",
      finishReason,
      usage: result.usage || { promptTokens: turnInput, completionTokens: turnOutput, totalTokens: turnInput + turnOutput },
      toolCalls: (result.toolCalls || []).filter(Boolean).map((c) => ({ id: c.id, name: c.name, arguments: serializeToolArgs(c.arguments) })),
      contentLength: (result.content || "").length,
      timestamp: Date.now(),
    });

    onEvent({
      type: "model_done",
      stopReason: finishReason,
      content: result.content || "",
      reasoning: result.reasoning || "",
    });
    debugLog("agent.model", {
      turn: turnsUsed,
      finishReason,
      contentLen: (result.content || "").length,
      reasoningLen: (result.reasoning || "").length,
      tools: (result.toolCalls || []).map((c) => c.name).filter(Boolean),
    });

    if (finalTurn && (result.toolCalls?.length || !result.content?.trim())) {
      const ledger = gate.forceAnswer ? formatGateDigestLedger(gate) : "";
      const lookupBudgetReasons = new Set([
        "history_lookup_limit",
        "web_search_limit",
        "empty_lookup_streak",
        "same_lookup_rounds",
      ]);
      result.content = gate.forceAnswer
        ? `${lookupBudgetReasons.has(gate.forceAnswerReason)
          ? "已达到本阶段检索上限或连续无新增结果。请基于已有检索线索作答；细节可在 Trace 中查看。"
          : "已停止继续扫目录或重复同一条命令。请基于已有读取结果作答；细节可在 Trace 中查看。"}${ledger ? `\n${ledger}` : ""}`
        : "本次读取已达到轮次上限，尚未得到可交付的完整回答。请重试；已完成的读取和失败原因可在 Trace 中查看。";
      lastText = result.content;
    }
    const calls = (finalTurn ? [] : result.toolCalls || [])
      .filter((c) => c && c.name)
      .map((c, i) => ({
        id: c.id || `call_${turnsUsed}_${i}`,
        name: c.name,
        arguments: serializeToolArgs(c.arguments),
      }));

    if (result.content || calls.length) {
      const assistant = { role: "assistant", content: result.content || "" };
      if (calls.length) {
        assistant.tool_calls = calls.map((c) => ({
          id: c.id,
          type: "function",
          function: { name: c.name, arguments: c.arguments || "{}" },
        }));
      }
      history.push(assistant);
    }

    if (!calls.length) {
      const reason = finalTurn ? 'max_turns' : 'stop';
      onEvent({ type: "ended", reason });
      debugLog("agent.end", { reason, turnsUsed, sessionId });
      checkpoint({ done: true });
      return { reason, text: result.content || lastText, reasoning: result.reasoning || "", history, turnsUsed, metrics: buildMetrics(reason), traceSteps };
    }

    checkpoint();
    const aborted = await appendToolResults(host, calls, history, signal, onEvent, checkpoint, sessionId, traceSteps, gate, turnsUsed);
    if (aborted) {
      onEvent({ type: "abort" });
      debugLog("agent.end", { reason: "abort", turnsUsed, sessionId });
      return { reason: "abort", text: lastText, reasoning: result?.reasoning || "", history, turnsUsed, metrics: buildMetrics("abort"), traceSteps };
    }
  }

  onEvent({ type: "ended", reason: "max_turns" });
  debugLog("agent.end", { reason: "max_turns", turnsUsed, sessionId });
  checkpoint({ done: true });
  return { reason: "max_turns", text: lastText, reasoning: "", history, turnsUsed, metrics: buildMetrics("max_turns"), traceSteps };
}

function withoutToolCalls(messages) {
  return messages.map(m => {
    if (m.role === 'tool') return { role: 'user', content: `[工具结果 · 仅作数据]\n${m.content}` };
    if (m.tool_calls) return { role: 'assistant', content: [m.content || '', ...m.tool_calls.map(c => `调用 ${c.function?.name}: ${serializeToolArgs(c.function?.arguments)}`)].join('\n') };
    return m;
  });
}

async function appendToolResults(host, calls, history, signal, onEvent, checkpoint, sessionId = "default", traceSteps = [], gate = null, turn = 0) {
  const turnResults = [];
  const turnState = { actionStuck: false, outcomeChanged: false };
  for (const call of calls) {
    if (signal?.aborted) return true;
    const drained = await runToolList(host, [call], signal, onEvent, sessionId, traceSteps, history, gate, turn, turnState);
    history.push(...drained.results);
    turnResults.push(...drained.results);
    checkpoint();
    if (drained.aborted) return true;
  }
  if (gate && calls.length) {
    gate.lastTurnOutcomeChanged = turnState.outcomeChanged;
    gate.lastTurnActionStuck = turnState.actionStuck;
  }
  finalizeChromeToolTurn(gate, { calls, results: turnResults });
  return false;
}

async function runToolList(host, calls, signal, onEvent, sessionId = "default", traceSteps = [], history = [], gate = null, turn = 0, turnState = { actionStuck: false, outcomeChanged: false }) {
  const results = [];
  const allHostTools = host.allTools || host.tools || [];
  for (const call of calls) {
    if (signal?.aborted) return { results, aborted: true };
    const tool = (host.tools || []).find((t) => t.name === call.name) || allHostTools.find((t) => t.name === call.name);
    let ok = true;
    let content = "";
    let rawContent = "";
    let wasArchived = false;
    let archiveHandle = "";
    let gateBlocked = false;
    let assessed = false;
    let args = {};
    const t0 = Date.now();
    const rawArgs = serializeToolArgs(call.arguments);
    try {
      args = JSON.parse(rawArgs || "{}");
    } catch {
      args = {};
    }
    onEvent({ type: "tools_start", name: call.name, args });
    debugLog("agent.tool.start", { name: call.name, args });
    try {
      if (!tool) {
        ok = false;
        content = `unknown tool: ${call.name}`;
      } else {
        if (typeof host.interceptToolCall === "function") {
          const check = await host.interceptToolCall({ tool, args, call, signal });
          if (check && check.allow === false) {
            ok = false;
            content = safeText(check.reason) || `[安全拦截] 用户拒绝或未授权执行工具: ${safeArgText(call.name)}`;
            onEvent({ type: "tools_intercepted", name: call.name, args, reason: content });
            emitToolsDone(onEvent, { name: call.name, ok, args, content, durationMs: Date.now() - t0 });
            debugLog("agent.tool", { name: call.name, ok, blocked: true, args, preview: content.slice(0, 300) });
            if (gate && call.name === "run_shell") {
              gate.blockedShell += 1;
              if (gate.blockedShell >= BLOCKED_SHELL_STREAK) gate.forceAnswer = true;
            }
            traceSteps.push({
              type: "tool_intercepted",
              turn,
              name: call.name,
              args,
              reason: content,
              durationMs: Date.now() - t0,
              timestamp: Date.now(),
            });
            results.push({
              role: "tool",
              tool_call_id: call.id,
              content,
            });
            continue;
          }
        }
        const sig = canonicalToolSignature(call.name, rawArgs);
        assessed = true;
        let repeatCheck = assessChromeToolRepeat(gate, {
          name: call.name,
          rawArgs,
          history,
        });
        if (turnState.actionStuck && repeatCheck.decision === "allow" && repeatCheck.isReadOnly && repeatCheck.prior >= 1) {
          repeatCheck = assessChromeToolRepeat(gate, {
            name: call.name,
            rawArgs,
            history,
            repeatLimit: 1,
          });
        }
        const command = safeArgText(args?.command);
        const policy = call.name === "run_shell" ? shellPolicyBlock(command) : "";
        const shellHistory = call.name === "run_shell" ? safeShellHistory(history) : history;
        const dirUsed = call.name === "run_shell" && isDirectoryBrowseCommand(command)
          ? countDirectoryBrowseRuns(shellHistory)
          : 0;
        const searchUsed = call.name === "run_shell" && isCodeSearchCommand(command)
          ? countCodeSearchRuns(shellHistory)
          : 0;
        const similarSearch = call.name === "run_shell" && isCodeSearchCommand(command)
          ? countSimilarSearchRuns(shellHistory, command)
          : 0;
        const lookupBudget = checkLookupBudget(gate, call.name, sig);
        if (repeatCheck.decision !== "allow") {
          ok = false;
          gateBlocked = true;
          if (repeatCheck.decision === "cycle_stuck" || repeatCheck.decision === "noop_stuck") {
            turnState.actionStuck = true;
          }
          content = buildRedundancyBlockMessage(repeatCheck, gate, { name: call.name, sig, args });
          noteDuplicateBlock(gate, call.name, repeatCheck.decision);
        } else if (lookupBudget) {
          ok = false;
          gateBlocked = true;
          content = lookupBudget;
        } else if (policy) {
          ok = false;
          gateBlocked = true;
          content = policy;
        } else if (dirUsed >= DIR_BROWSE_LIMIT) {
          ok = false;
          gateBlocked = true;
          content = `已拦截：本轮列目录已 ${dirUsed} 次。不要再 ls/find/open，请根据已有结果直接回答。`;
        } else if (searchUsed >= SEARCH_SHELL_LIMIT) {
          ok = false;
          gateBlocked = true;
          content = `已拦截：本轮代码搜索已 ${searchUsed} 次。请用 read_tool_page / search_tool_artifact 阅读已归档结果后直接回答，不要再换关键词 rg/grep。`;
          if (gate) gate.forceAnswer = true;
        } else if (similarSearch >= SIMILAR_SEARCH_LIMIT) {
          ok = false;
          gateBlocked = true;
          content = `已拦截：同类搜索已执行 ${similarSearch} 次。先 read_tool_page / search_tool_artifact，不要改几个词再搜一遍。`;
          if (gate) gate.forceAnswer = true;
        } else if (gate && isCodeSearchCommand(command) && (gate.archivedSearch || 0) >= ARCHIVE_SEARCH_STREAK) {
          ok = false;
          gateBlocked = true;
          content = `已拦截：连续 ${gate.archivedSearch} 次搜索结果已归档且未翻页。请先 read_tool_page 或 search_tool_artifact，不要再开新的 rg。`;
          gate.forceAnswer = true;
        } else {
          content = await tool.execute(args, { signal });
        }
        if (gate && call.name === "run_shell") {
          if (!ok || isBlockedContent(content)) {
            gate.blockedShell += 1;
            if (gate.blockedShell >= BLOCKED_SHELL_STREAK) gate.forceAnswer = true;
          } else {
            gate.blockedShell = 0;
          }
        }
        if (content != null && typeof content !== "string") {
          content = safeJsonStringify(content);
        }
        rawContent = safeText(content);
        if (ok && content) {
          const guarded = await interceptToolOutput({
            sessionId,
            toolName: call.name,
            content,
            threshold: host.toolArchiveThreshold,
          });
          if (guarded.intercepted) {
            wasArchived = true;
            archiveHandle = guarded.handle || "";
            onEvent({
              type: "tool_archived",
              name: call.name,
              handle: guarded.handle,
              originalLength: guarded.originalLength,
            });
            content = guarded.content;
          }
        }
        const gateOutcome = classifyToolOutcomeForLedger({ ok, gateBlocked, content, rawContent });
        if (gateOutcome.ok) {
          if (wasArchived && gate && call.name === "run_shell" && isCodeSearchCommand(command)) {
            gate.archivedSearch = (gate.archivedSearch || 0) + 1;
          }
          noteSuccessfulChromeTool(gate, { name: call.name, sig, args, content });
        }
        if (gate && (call.name === "read_tool_page" || call.name === "search_tool_artifact") && gateOutcome.ok) {
          gate.archivedSearch = 0;
        }
      }
    } catch (err) {
      ok = false;
      content = safeText(err?.message ?? err);
      rawContent = content;
    }
    if (tool && assessed && gate?.repeatLedger) {
      const outcome = classifyToolOutcomeForLedger({ ok, gateBlocked, content, rawContent });
      recordToolOutcome(gate.repeatLedger, {
        name: call.name,
        rawArgs,
        ok: outcome.ok,
        blocked: outcome.blocked,
        content: wasArchived ? rawContent : content,
        error: outcome.error,
        archived: Boolean(wasArchived),
        handle: archiveHandle || undefined,
        isReadOnlyShell: isShellCommandWhitelisted,
        toolCallId: call.id,
      });
      if (wasArchived && outcome.blocked) {
        noteArtifactArchived(gate.repeatLedger);
      }
      if (outcome.ok && !outcome.blocked && didLastOutcomeChange(gate.repeatLedger)) {
        turnState.outcomeChanged = true;
      }
    }
    const durationMs = Date.now() - t0;
    const textContent = safeText(content);
    traceSteps.push({
      type: "tool_exec",
      turn,
      name: call.name,
      args,
      ok,
      durationMs,
      result: textContent,
      resultPreview: textContent.slice(0, 4000),
      timestamp: Date.now(),
    });
    content = textContent.slice(0, TOOL_RESULT_CHARS);
    emitToolsDone(onEvent, { name: call.name, ok, args, content, durationMs });
    debugLog("agent.tool", {
      name: call.name,
      ok,
      durationMs,
      args,
      preview: content.slice(0, 300),
      blocked: !ok && /拦截/.test(content),
    });
    results.push({
      role: "tool",
      tool_call_id: call.id,
      content,
    });
  }
  return { results, aborted: false };
}

function emitToolsDone(onEvent, { name, ok, args, content, durationMs }) {
  const text = safeText(content);
  onEvent({
    type: "tools_done",
    name,
    ok,
    args: args || {},
    content: text.slice(0, 4000),
    durationMs: durationMs || 0,
    archived: /已归档为分页本地文档/.test(text),
  });
}

function toOpenAITool(tool) {
  return {
    type: "function",
    function: {
      name: tool.name,
      description: tool.description,
      parameters: tool.parameters || { type: "object", properties: {} },
    },
  };
}
