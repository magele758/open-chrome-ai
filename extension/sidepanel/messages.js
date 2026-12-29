import { runSkill } from "./agent-loop.js";
import { openClipModal } from "./clippings-ui.js";
import { $ } from "./dom.js";
import { ensureLibraryForWrite, flashStatus, importCurrentToLibrary } from "./history.js";
import { createMessageScroll } from "./message-scroll.js";
import { messageScroll } from "./panel-refs.js";
import { openShortcutSettings } from "./slash-menu.js";
import { persistMessageSession } from "./session.js";
import { state } from "./state.js";
import { bindToolCardState, toolCardOpen } from "./tool-card-state.js";
import { hydrateArticleShots } from "./video-article-cards.js";
import { toolResultOk } from "../lib/agent/chrome-loop-codec.js";
import { redactSettingsArgs } from "../lib/agent/settings-tools.js";
import { injectVideo } from "../lib/chrome.js";
import { writeClipboardRich } from "../lib/clipboard.js";
import { highlightQuote } from "../lib/extract.js";
import { videoIdentity, writeVideoArticleToLibrary } from "../lib/library.js";
import { articleTabMatchesSource } from "../lib/video-article-capture.js";
import { isLangfuseConfigured, sendTraceToLangfuse } from "../lib/langfuse.js";
import { bindMarkdownLinks, decorateInlines, enhanceMermaid, formatAnswer, splitThinking } from "../lib/markdown.js";
import { visibleSkills } from "../lib/prompts.js";
import { getArticleAsset, parseAssetRefs, saveArticleAsset } from "../lib/video-article-assets.js";
import { nudgeArticleKeyframe, replaceKeyframeWithCurrentPlayer } from "../lib/video-article-pipeline.js";
import { exportCleanMarkdown } from "../lib/video-article-planner.js";
import { isModelReady, resolveModel } from "../lib/storage.js";
import { applyAnchorsToBody } from "../lib/sidechat-anchor.js";
import { messageEndedAtMs, replyEndText } from "../lib/reply-end.js";
import { messageShowsActionRow } from "../lib/turn-end-actions.js";
import { estimateLiveTokens, liveLines, liveModelOutput, runningToolName } from "./live-status.js";

const thinkingScrolls = new WeakMap();
const liveStarts = new WeakMap();
let liveTick = 0;

function hostOf(url) {
  try {
    return new URL(url).hostname;
  } catch {
    return "";
  }
}

function renderSkills() {
  const el = $("skills");
  if (!el) {
    console.warn("[pagelens] wire missing", "skills");
    return;
  }
  el.innerHTML = "";
  visibleSkills(state.settings).forEach((skill) => {
    const btn = document.createElement("button");
    btn.type = "button";
    btn.textContent = skill.label;
    if (skill.custom) btn.classList.add("custom");
    btn.addEventListener("click", () => {
      runSkill(skill).catch((err) => {
        console.error("[pagelens] chip failed", err);
        pushError("发送失败：" + (err.message || err));
      });
    });
    el.appendChild(btn);
  });
  const add = document.createElement("button");
  add.type = "button";
  add.className = "add-shortcut";
  add.title = "添加快捷问题";
  add.textContent = "+";
  add.addEventListener("click", () => openShortcutSettings());
  el.appendChild(add);
}

function formatTokenCount(num) {
  const n = Math.max(0, Number(num) || 0);
  if (n >= 1000000) return (n / 1000000).toFixed(1) + "M";
  if (n >= 1000) return (n / 1000).toFixed(1) + "k";
  return String(n);
}

function formatDuration(ms) {
  const n = Math.max(0, Number(ms) || 0);
  if (n < 1000) return `${n}ms`;
  return `${(n / 1000).toFixed(1)}s`;
}

function isMetaTrace(item) {
  return item?.kind === "meta" || ["思考", "压缩上下文", "从中断处继续"].includes(item?.name);
}

function truncateToolText(text, max = 80) {
  const s = String(text || "").replace(/\s+/g, " ").trim();
  if (s.length <= max) return s;
  return s.slice(0, max - 1) + "…";
}

function toolArgHint(item) {
  const args = item?.args || {};
  if (item?.name === "run_shell" && args.command) return truncateToolText(args.command, 88);
  if (args.url) return truncateToolText(args.url, 72);
  if (args.selector) return truncateToolText(args.selector, 56);
  if (args.path) return truncateToolText(args.path, 56);
  if (args.handle) return String(args.handle);
  if (args.query) return truncateToolText(args.query, 48);
  if (args.code) return truncateToolText(args.code, 56);
  return "";
}

function hasToolArgs(args) {
  return Boolean(args && typeof args === "object" && Object.keys(args).length);
}

function formatToolArgs(name, args) {
  if (!hasToolArgs(args)) return "（无输入）";
  if (name === "run_shell") {
    return [
      args.command || "",
      args.cwd ? `cwd: ${args.cwd}` : "",
      args.timeoutMs ? `timeout: ${args.timeoutMs}ms` : "",
    ].filter(Boolean).join("\n") || "（无输入）";
  }
  try {
    return JSON.stringify(name === "update_settings" ? redactSettingsArgs(args) : args, (_k, v) => (
      typeof v === "string" && v.length > 1200 ? `${v.slice(0, 1200)}…` : v
    ), 2);
  } catch {
    return String(args);
  }
}

function pickToolArgs(ev, fallback) {
  return hasToolArgs(ev?.args) ? ev.args : (hasToolArgs(fallback) ? fallback : {});
}

function toolStatusLabel(item) {
  if (item.status === "running") {
    const label = typeof item.progressLabel === "string" ? item.progressLabel.trim() : "";
    return label ? `执行中 · ${label}` : "执行中";
  }
  if (item.ok === false || item.status === "fail") {
    return /拦截/.test(String(item.preview || "")) ? "已拦截" : "失败";
  }
  const dur = Number(item.durationMs);
  const time = Number.isFinite(dur) && dur > 0 ? formatDuration(dur) : "";
  if (item.archived) return time ? `已归档 · ${time}` : "已归档";
  return time || "完成";
}

function pushTraceItem(botMsg, item) {
  if (!botMsg.trace) botMsg.trace = [];
  botMsg._traceSeq = (botMsg._traceSeq || 0) + 1;
  botMsg.trace.push({ id: String(botMsg._traceSeq), ...item });
}

function updateTraceToolProgress(botMsg, { name, preview, progressLabel } = {}) {
  if (!botMsg || !name) return null;
  const running = [...(botMsg.trace || [])].reverse().find((t) => t.name === name && t.status === "running");
  if (!running) return null;
  if (typeof preview === "string") running.preview = preview;
  if (typeof progressLabel === "string") running.progressLabel = progressLabel;
  running._rev = (running._rev || 0) + 1;
  return running;
}

function finishTraceTool(botMsg, ev) {
  const running = [...(botMsg.trace || [])].reverse().find((t) => t.name === ev.name && t.status === "running");
  const ok = ev.name === "run_parallel_tasks" && ev.ok !== false ? toolResultOk(ev.content || "") : ev.ok;
  const next = {
    kind: "tool",
    name: ev.name,
    ok,
    status: ok ? "ok" : "fail",
    args: pickToolArgs(ev, running?.args),
    preview: ev.content || "",
    durationMs: ev.durationMs || 0,
    archived: Boolean(ev.archived),
  };
  if (running) {
    Object.assign(running, next);
    delete running.progressLabel;
  } else {
    pushTraceItem(botMsg, next);
  }
}

function fillToolTrace(root, items, { live = false } = {}) {
  root.innerHTML = "";
  const list = Array.isArray(items) ? items : [];
  const meta = list.filter(isMetaTrace);
  const tools = list.filter((t) => !isMetaTrace(t));
  if (meta.length) {
    const row = document.createElement("div");
    row.className = "tool-trace-meta";
    row.textContent = meta.map((t) => t.name).join(" · ");
    root.appendChild(row);
  }
  for (const item of tools) {
    root.appendChild(createToolCard(item, { open: toolCardOpen(item), live }));
  }
}

function createToolCard(item, { open = false } = {}) {
  const details = document.createElement("details");
  const status = item.status || (item.ok === false ? "fail" : "ok");
  details.className = `tool-card ${status}`;
  details.dataset.id = String(item.id || item.name);
  if (open) details.open = true;

  const summary = document.createElement("summary");
  summary.className = "tool-card-summary";
  const title = document.createElement("span");
  title.className = "tool-card-title";
  title.textContent = item.name || "tool";
  const hint = document.createElement("span");
  hint.className = "tool-card-hint";
  hint.textContent = toolArgHint(item);
  const meta = document.createElement("span");
  meta.className = "tool-card-meta";
  meta.textContent = toolStatusLabel(item);
  if (status === "running") {
    const pulse = document.createElement("span");
    pulse.className = "tool-card-pulse";
    meta.prepend(pulse);
  }
  summary.append(title, hint, meta);

  const body = document.createElement("div");
  body.className = "tool-card-body";
  const inputLabel = document.createElement("div");
  inputLabel.className = "tool-card-label";
  inputLabel.textContent = "输入";
  const input = document.createElement("pre");
  input.className = "tool-card-pre";
  input.textContent = formatToolArgs(item.name, item.args);
  body.append(inputLabel, input);
  const resultLabel = document.createElement("div");
  resultLabel.className = "tool-card-label";
  resultLabel.textContent = status === "running" ? "输出（进行中）" : "输出";
  const result = document.createElement("pre");
  result.className = "tool-card-pre";
  result.textContent = status === "running" && !item.preview ? "执行中…" : String(item.preview || "（无输出）");
  body.append(resultLabel, result);

  details.append(summary, body);
  bindToolCardState(details, item);
  return details;
}

function finishReasonLabel(reason) {
  const map = {
    stop: "正常结束",
    max_turns: "轮次上限",
    abort: "已中断",
    error: "异常退出",
    tool_calls: "工具调用",
    length: "超长截断",
  };
  return map[reason] || reason || "结束";
}

function articleTabId(msg) {
  return msg?.articleMeta?.tabId ?? state.tab?.id;
}

function articleSourceError(match) {
  if (match?.reason === "tab-closed" || match?.reason === "missing-tab") return "原视频页已关闭";
  return "当前标签已不是这篇文章的视频";
}

function articleExpectedKey(msg) {
  const url = msg?.articleMeta?.url || "";
  const videoKey = String(msg?.articleMeta?.videoKey || "").trim();
  return videoKey || (url ? videoIdentity(url) : "");
}

function tabMatchesArticle(tab, expected, url) {
  if (tab?.id == null) return false;
  const ident = videoIdentity(tab.url || "");
  if (expected && ident && ident === expected) return true;
  if (!url || !tab.url) return false;
  if (ident && ident === videoIdentity(url)) return true;
  try {
    const actual = new URL(tab.url);
    const wanted = new URL(url);
    actual.hash = "";
    wanted.hash = "";
    return actual.href === wanted.href;
  } catch {
    return false;
  }
}

async function recoverOpenArticleTab(msg, staleId) {
  const url = msg?.articleMeta?.url || "";
  const expected = articleExpectedKey(msg);
  if (!expected && !url) return null;
  const candidates = [];
  if (state.tab) candidates.push(state.tab);
  if (state.mediaTab && state.mediaTab !== state.tab) candidates.push(state.mediaTab);
  const query = globalThis.chrome?.tabs?.query;
  if (typeof query === "function") {
    try {
      const tabs = await query({});
      if (Array.isArray(tabs)) candidates.push(...tabs);
    } catch {
      /* closed window or missing tabs permission */
    }
  }
  const seen = new Set();
  for (const tab of candidates) {
    if (tab?.id == null || seen.has(tab.id)) continue;
    seen.add(tab.id);
    if (staleId != null && tab.id === staleId) continue;
    if (tabMatchesArticle(tab, expected, url)) return tab;
  }
  return null;
}

async function guardArticleTab(msg) {
  const url = msg?.articleMeta?.url || "";
  const videoKey = msg?.articleMeta?.videoKey || "";
  const tabId = articleTabId(msg);
  let closedOrMissing = tabId == null;
  if (tabId != null) {
    const match = await articleTabMatchesSource({ tabId, url, videoKey });
    if (match.ok) return { ok: true, tabId, url, videoKey };
    closedOrMissing = match.reason === "tab-closed" || match.reason === "missing-tab";
    if (!closedOrMissing && match.reason !== "source-mismatch") {
      return { ok: false, error: articleSourceError(match) };
    }
  }
  const recovered = await recoverOpenArticleTab(msg, tabId);
  if (recovered?.id != null) {
    if (msg?.articleMeta && typeof msg.articleMeta === "object") msg.articleMeta.tabId = recovered.id;
    return { ok: true, tabId: recovered.id, url, videoKey };
  }
  if (!closedOrMissing && tabId != null) return { ok: false, error: "当前标签已不是这篇文章的视频" };
  return { ok: false, error: "原视频页已关闭" };
}

async function articleInterpretRunning(tabId) {
  if (tabId == null) return false;
  try {
    const mod = await import("./compact-player.js");
    return Boolean(mod.interpretController?.isRunning?.(tabId));
  } catch {
    return false;
  }
}

async function exportVideoArticle(msg) {
  const refs = parseAssetRefs(msg.text || "");
  const ids = [...new Set(refs.map((r) => r.assetId))];
  const assets = (await Promise.all(ids.map((id) => getArticleAsset(id).catch(() => null)))).filter(Boolean);
  await ensureLibraryForWrite();
  const meta = msg.articleMeta || {};
  const saved = await writeVideoArticleToLibrary(
    {
      id: msg.id,
      title: meta.title || msg.sourceTitle || state.tab?.title || "视频图文",
      url: meta.url || state.tab?.url || "",
      videoKey: meta.videoKey || "",
      style: meta.style || "",
      createdAt: messageEndedAtMs(msg) || Date.now(),
      markdown: msg.text,
      assets,
    },
    { request: true },
  );
  const written = saved?.writtenAssets?.length ?? saved?.assetCount ?? 0;
  flashStatus(`已导出图文到 ${saved.folder}（写入 ${written} 张图）`, true);
}

function escapeHtmlText(value) {
  return String(value || "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function isVideoArticleCopy(msg) {
  return Boolean(msg?.articleMeta) || /asset:v2a_/.test(String(msg?.text || ""));
}

function imageMime(blob) {
  const type = String(blob?.type || "").split(";")[0].trim().toLowerCase();
  return /^image\/[a-z0-9.+-]+$/.test(type) ? type : "image/png";
}

async function blobToDataUrl(blob) {
  const bytes = new Uint8Array(await blob.arrayBuffer());
  let binary = "";
  const step = 0x8000;
  for (let i = 0; i < bytes.length; i += step) {
    binary += String.fromCharCode(...bytes.subarray(i, i + step));
  }
  return `data:${imageMime(blob)};base64,${btoa(binary)}`;
}

function articleHtmlWithDataImages(markdown, images) {
  const text = String(markdown || "");
  const refs = parseAssetRefs(text);
  let html = "";
  let cursor = 0;
  for (const ref of refs) {
    const at = text.indexOf(ref.raw, cursor);
    if (at < 0) continue;
    const chunk = text.slice(cursor, at);
    if (chunk.trim()) html += formatAnswer(chunk);
    const src = images.get(ref.assetId);
    const caption = escapeHtmlText(ref.caption || "");
    const time = escapeHtmlText(ref.timeLabel || "");
    if (src) {
      const cap = caption || time ? `<figcaption>${caption}${time ? `${caption ? " " : ""}(${time})` : ""}</figcaption>` : "";
      html += `<figure><img src="${src}" alt="${caption || "视频截图"}">${cap}</figure>`;
    } else {
      const stamp = time ? ` ${time}` : "";
      html += `<blockquote>[视频截图${stamp}] ${caption || "视频截图"}</blockquote>`;
    }
    cursor = at + ref.raw.length;
  }
  const rest = text.slice(cursor);
  if (rest.trim()) html += formatAnswer(rest);
  return html;
}

async function buildVideoArticleClipboard(msg, { getAsset } = {}) {
  const text = String(msg?.text || "");
  const plain = exportCleanMarkdown(text, { mode: "plain" });
  const read = getAsset || ((id) => getArticleAsset(id).catch(() => null));
  const images = new Map();
  await Promise.all(parseAssetRefs(text).map(async (ref) => {
    if (images.has(ref.assetId)) return;
    try {
      const asset = await read(ref.assetId);
      if (!asset?.blob) return;
      const url = await blobToDataUrl(asset.blob);
      if (url.startsWith("data:image/")) images.set(ref.assetId, url);
    } catch {
      /* missing or unreadable asset: plain-text fallback */
    }
  }));
  return { text: plain, html: articleHtmlWithDataImages(text, images), imageCount: images.size };
}

function createMessageFooter(msg, { sessionEnded = false } = {}) {
  const isArticle = Boolean(msg.articleMeta || parseAssetRefs(msg.text || "").length);
  const footer = document.createElement("div");
  footer.className = "msg-footer";

  const stats = document.createElement("div");
  stats.className = "msg-stats";

  if (msg.metrics) {
    const dur = document.createElement("span");
    dur.className = "stat-item stat-duration";
    dur.title = `运行时长：${msg.metrics.durationMs}ms`;
    dur.textContent = formatDuration(msg.metrics.durationMs);
    stats.appendChild(dur);

    const inTok = document.createElement("span");
    inTok.className = "stat-item stat-tokens-in";
    inTok.title = `输入 Token：${msg.metrics.inputTokens}`;
    inTok.textContent = `入 ${formatTokenCount(msg.metrics.inputTokens)}`;
    stats.appendChild(inTok);

    const outTok = document.createElement("span");
    outTok.className = "stat-item stat-tokens-out";
    outTok.title = `输出 Token：${msg.metrics.outputTokens}`;
    outTok.textContent = `出 ${formatTokenCount(msg.metrics.outputTokens)}`;
    stats.appendChild(outTok);

    const reason = document.createElement("span");
    reason.className = `stat-item stat-reason ${msg.metrics.finishReason || ""}`;
    reason.title = `结束原因：${msg.metrics.finishReason || "未知"}`;
    reason.textContent = finishReasonLabel(msg.metrics.finishReason);
    stats.appendChild(reason);

    const endedMs = messageEndedAtMs(msg);
    const endedText = replyEndText(endedMs, sessionEnded);
    if (endedText) {
      const ended = document.createElement("time");
      ended.className = "stat-item stat-ended";
      ended.dateTime = new Date(endedMs).toISOString();
      ended.title = endedText;
      ended.textContent = endedText;
      stats.appendChild(ended);
    }
  }
  footer.appendChild(stats);

  if (msg.sourceTitle) {
    const source = document.createElement("div");
    source.className = "msg-source";
    source.textContent = `来源：${msg.sourceTitle}`;
    footer.appendChild(source);
  }

  const actions = document.createElement("div");
  actions.className = "msg-actions";

  if (msg.text && !msg.error && msg.text !== "…") {
    const clipBtn = document.createElement("button");
    clipBtn.type = "button";
    clipBtn.className = "btn-clip-card";
    clipBtn.title = "剪藏此回答至 Obsidian 卡片与 Chrome 书签";
    clipBtn.setAttribute("aria-label", clipBtn.title);
    clipBtn.innerHTML = `<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="m19 21-7-4-7 4V5a2 2 0 0 1 2-2h10a2 2 0 0 1 2 2v16z"/></svg><span>剪藏</span>`;
    clipBtn.addEventListener("click", (e) => {
      e.stopPropagation();
      openClipModal(msg);
    });
    actions.appendChild(clipBtn);

    const copyBtn = document.createElement("button");
    copyBtn.type = "button";
    copyBtn.className = "btn-copy-answer";
    copyBtn.title = "复制回答";
    copyBtn.setAttribute("aria-label", copyBtn.title);
    copyBtn.innerHTML = `<svg class="ico tiny"><use href="#i-copy"/></svg><span>复制</span>`;
    copyBtn.addEventListener("click", async (e) => {
      e.stopPropagation();
      try {
        let plain = msg.text;
        let html = formatAnswer(msg.text);
        if (isVideoArticleCopy(msg)) {
          const built = await buildVideoArticleClipboard(msg);
          plain = built.text;
          html = built.html;
        }
        await writeClipboardRich({ text: plain, html });
        const label = copyBtn.querySelector("span");
        label.textContent = "已复制";
        copyBtn.classList.add("is-done");
        setTimeout(() => {
          label.textContent = "复制";
          copyBtn.classList.remove("is-done");
        }, 1200);
      } catch (err) {
        flashStatus(err.message || String(err), false);
      }
    });
    actions.appendChild(copyBtn);

    const obsidianBtn = document.createElement("button");
    obsidianBtn.type = "button";
    obsidianBtn.className = "btn-obsidian-answer";
    obsidianBtn.title = "把当前整段对话写入文稿文件夹";
    obsidianBtn.setAttribute("aria-label", obsidianBtn.title);
    obsidianBtn.innerHTML = `<svg class="ico tiny"><use href="#i-book"/></svg><span>写入 Obsidian</span>`;
    obsidianBtn.addEventListener("click", (e) => {
      e.stopPropagation();
      importCurrentToLibrary();
    });
    actions.appendChild(obsidianBtn);

    if (isArticle) {
      const exportBtn = document.createElement("button");
      exportBtn.type = "button";
      exportBtn.className = "btn-export-video-article";
      exportBtn.title = "把图文（含配图）导出到文稿文件夹";
      exportBtn.setAttribute("aria-label", exportBtn.title);
      exportBtn.innerHTML = `<svg class="ico tiny"><use href="#i-book"/></svg><span>导出图文</span>`;
      exportBtn.addEventListener("click", async (e) => {
        e.stopPropagation();
        if (exportBtn.disabled) return;
        exportBtn.disabled = true;
        try {
          await exportVideoArticle(msg);
        } catch (err) {
          if (err?.name !== "AbortError") flashStatus(err?.message || String(err), false);
        } finally {
          exportBtn.disabled = false;
        }
      });
      actions.appendChild(exportBtn);
    }

    const forkCount = msg.id
      ? (state.sideChats || []).filter((sc) => sc.parentMessageId === msg.id).length
      : 0;
    const forkBtn = document.createElement("button");
    forkBtn.type = "button";
    forkBtn.className = "btn-fork-sidechat" + (forkCount ? " has-forks" : "");
    forkBtn.title = "从此处裂变一条 SideChat 旁注分支（不影响主线上下文）";
    forkBtn.setAttribute("aria-label", forkBtn.title);
    forkBtn.innerHTML = `<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="6" cy="6" r="3"/><circle cx="18" cy="6" r="3"/><circle cx="6" cy="18" r="3"/><path d="M6 9v6"/><path d="M18 9a9 9 0 0 1-9 9"/></svg><span>${forkCount ? `裂变 (${forkCount})` : "裂变"}</span>`;
    forkBtn.addEventListener("click", (e) => {
      e.stopPropagation();
      document.dispatchEvent(new CustomEvent("pagelens:sidechat-fork", {
        detail: {
          forkType: "message",
          messageId: msg.id,
          quoteText: String(msg.text || "").trim().slice(0, 400),
        },
      }));
    });
    actions.appendChild(forkBtn);
  }

  if (msg.traceLog || msg.metrics) {
    const dlBtn = document.createElement("button");
    dlBtn.type = "button";
    dlBtn.className = "btn-download-trace";
    dlBtn.title = "下载本次会话执行 Trace 日志（JSON）";
    dlBtn.setAttribute("aria-label", dlBtn.title);
    dlBtn.innerHTML = `<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><polyline points="7 10 12 15 17 10"/><line x1="12" y1="15" x2="12" y2="3"/></svg><span>Trace</span>`;
    dlBtn.addEventListener("click", (e) => {
      e.stopPropagation();
      downloadMessageTrace(msg);
    });
    actions.appendChild(dlBtn);
  }

  footer.appendChild(actions);

  return footer;
}

function downloadMessageTrace(msg) {
  const ts = new Date().toISOString().replace(/[:.]/g, "-");
  const sid = state.sessionId ? state.sessionId.slice(0, 8) : "session";
  const filename = `pagelens-trace-${sid}-${ts}.json`;

  const traceData = msg.traceLog || {
    version: "1.0",
    sessionId: state.sessionId,
    timestamp: new Date().toISOString(),
    metrics: msg.metrics,
    trace: msg.trace,
    content: msg.text,
    steps: [],
  };

  const exportPayload = {
    ...traceData,
    conversationContext: {
      sessionId: state.sessionId,
      sessionTitle: state.sessionTitle,
      page: state.tab ? { url: state.tab.url, title: state.tab.title } : null,
      messagesSummary: (state.messages || []).map((m) => ({
        role: m.role,
        textPreview: String(m.text || "").slice(0, 100),
        metrics: m.metrics,
      })),
    },
  };

  const blob = new Blob([JSON.stringify(exportPayload, null, 2)], { type: "application/json;charset=utf-8" });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  setTimeout(() => {
    document.body.removeChild(a);
    URL.revokeObjectURL(url);
  }, 1000);
}

function maybeUploadTraceToLangfuse(traceLog) {
  try {
    if (!traceLog) return;
    const cfg = state?.settings?.langfuse;
    if (!isLangfuseConfigured(cfg)) return;
    const pageInfo = state.tab ? { url: state.tab.url, title: state.tab.title } : null;
    const enriched = {
      ...traceLog,
      page: pageInfo,
      sessionTitle: state.sessionTitle || undefined,
    };
    sendTraceToLangfuse(enriched, cfg).catch(() => {
      // Background telemetry: never disturb user workflow on network failure
    });
  } catch {
    // Fail-safe
  }
}

function renderMessages() {
  const root = $("msgs");
  if (!root) return;
  const scrollTop = messageScroll?.beforeRender();
  root.innerHTML = "";
  if (!state.messages.length) {
    const empty = document.createElement("div");
    empty.className = "empty";
    empty.textContent = isModelReady(resolveModel(state.settings, "text"))
      ? "直接问这页，或点「总结本页」。视频总结在上方音视频区，不会覆盖这里的对话。"
      : "先到设置里添加文本服务商并勾选模型。";
    root.appendChild(empty);
    const first = visibleSkills(state.settings).slice(0, 4);
    if (first.length) {
      const actions = document.createElement("div");
      actions.className = "big-actions";
      first.forEach((skill) => {
        const b = document.createElement("button");
        b.type = "button";
        b.textContent = skill.label;
        b.addEventListener("click", () => {
          runSkill(skill).catch((err) => {
            console.error("[pagelens] chip failed", err);
            pushError("发送失败：" + (err.message || err));
          });
        });
        actions.appendChild(b);
      });
      root.appendChild(actions);
    }
    ensureLiveTick(false);
    messageScroll?.reset();
    messageScroll?.afterRender();
    return;
  }
  let streaming = false;
  let sessionEndIndex = -1;
  if (!state.busy) {
    for (let i = state.messages.length - 1; i >= 0; i -= 1) {
      if (messageShowsActionRow(state.messages, i, false)) {
        sessionEndIndex = i;
        break;
      }
    }
  }
  for (const [index, msg] of state.messages.entries()) {
    if (!msg.id) msg.id = `m-${index}`;
    const wrap = document.createElement("div");
    const continued = continuesAssistant(msg, state.messages[index - 1]);
    wrap.className = `msg ${msg.role}${msg.error ? " error" : ""}${continued ? " continued" : ""}`;
    wrap.dataset.msgId = msg.id;
    wrap.dataset.msgIndex = String(index);
    if (msg.role === "user") {
      if (msg.image) {
        const img = document.createElement("img");
        img.className = "thumb";
        img.src = msg.image;
        wrap.appendChild(img);
      }
      wrap.appendChild(document.createTextNode(msg.text || ""));
    } else {
      if (!continued) {
        const who = document.createElement("div");
        who.className = "who";
        who.textContent = "PageLens";
        wrap.appendChild(who);
      }
      const isLast = msg === state.messages[state.messages.length - 1];
      const streamingThis = state.busy && isLast && !msg.metrics && !msg.error;
      if (streamingThis) streaming = true;
      if (msg.trace?.length) {
        const tr = document.createElement("div");
        tr.className = "tool-trace";
        fillToolTrace(tr, msg.trace, { live: streamingThis });
        wrap.appendChild(tr);
      }
      const { thinking, answer, isStreamingThinking } = splitThinking(msg.text, msg.thinking);
      const isThinkingNow = streamingThis && (isStreamingThinking || (!answer && Boolean(thinking)));

      if (thinking) {
        wrap.appendChild(createThinkingBox(thinking, { isStreaming: isThinkingNow }));
      }

      const visibleAnswer = answer && answer !== "…" ? answer : "";
      const displayText = visibleAnswer || (isThinkingNow || streamingThis ? "" : (msg.text || ""));
      if (displayText) {
        const body = document.createElement("div");
        body.className = "body";
        fillBotBody(body, displayText, { mermaid: !streamingThis && !msg.error, msg: streamingThis ? null : msg });
        wrap.appendChild(body);
      }
      if (streamingThis) syncLiveStatus(wrap, msg, { streaming: true });
      if (messageShowsActionRow(state.messages, index, state.busy)) {
        wrap.appendChild(createMessageFooter(msg, { sessionEnded: index === sessionEndIndex }));
      }
      if (!streamingThis && !msg.error) {
        applyMessageSideChats(wrap, msg);
      }
    }
    root.appendChild(wrap);
  }
  ensureLiveTick(streaming);
  messageScroll?.afterRender(scrollTop);
}

function buildSideChatIndexMap() {
  const map = new Map();
  (state.sideChats || []).forEach((sc, idx) => {
    if (sc?.id) map.set(sc.id, idx + 1);
  });
  return map;
}

function applyMessageSideChats(wrap, msg, indexMap = buildSideChatIndexMap()) {
  if (!wrap || !msg?.id) return;
  const body = wrap.querySelector(":scope > .body");
  const activeId = state.sideChatUi?.activeId || "";
  const attached = (state.sideChats || []).filter((sc) => sc.parentMessageId === msg.id);

  let orphanedIds = [];
  if (body) {
    const res = applyAnchorsToBody(body, attached, { activeId, indexMap });
    orphanedIds = res.orphanedIds || [];
  }

  wrap.querySelector(":scope > .sc-msg-forks")?.remove();
  const nonInline = attached.filter(
    (sc) => sc.forkType !== "selection" || orphanedIds.includes(sc.id) || !body,
  );
  if (nonInline.length) {
    const bar = document.createElement("div");
    bar.className = "sc-msg-forks";
    for (const sc of nonInline) {
      const num = indexMap.get(sc.id) || "";
      const item = document.createElement("span");
      item.className = "sc-msg-fork-item" + (sc.id === activeId ? " is-active" : "") + (sc.status === "resolved" ? " is-resolved" : "");

      const chip = document.createElement("button");
      chip.type = "button";
      chip.className = "sc-msg-fork-chip" + (sc.id === activeId ? " is-active" : "") + (sc.status === "resolved" ? " is-resolved" : "");
      chip.dataset.scId = sc.id;
      const icon = sc.status === "resolved" ? "✓" : sc.pinnedNote ? "📌" : "⑂";
      const prefix = orphanedIds.includes(sc.id) ? "原句快照 · " : "";
      chip.textContent = `${icon} ${num ? `#${num} ` : ""}${prefix}${sc.title || "旁注分支"}`;
      chip.title = sc.pinnedNote ? `📌 ${sc.pinnedNote}` : "点击打开该 SideChat 分支";

      const del = document.createElement("button");
      del.type = "button";
      del.className = "sc-msg-fork-del";
      del.dataset.scId = sc.id;
      del.textContent = "×";
      del.title = `删除旁注：${sc.title || "SideChat"}`;
      del.setAttribute("aria-label", del.title);

      item.append(chip, del);
      bar.appendChild(item);
    }
    const footer = wrap.querySelector(":scope > .msg-footer");
    if (footer) wrap.insertBefore(bar, footer);
    else wrap.appendChild(bar);
  }

  const forkLabel = wrap.querySelector(".btn-fork-sidechat span");
  const forkBtn = wrap.querySelector(".btn-fork-sidechat");
  if (forkLabel && forkBtn) {
    forkBtn.classList.toggle("has-forks", attached.length > 0);
    forkLabel.textContent = attached.length ? `裂变 (${attached.length})` : "裂变";
  }
}

function syncMessageAnchors() {
  const root = $("msgs");
  if (!root) return;
  const indexMap = buildSideChatIndexMap();
  const wraps = root.querySelectorAll(".msg.bot[data-msg-id]");
  wraps.forEach((wrap) => {
    const idx = Number(wrap.dataset.msgIndex);
    const msg = Number.isInteger(idx) ? state.messages[idx] : state.messages.find((m) => m.id === wrap.dataset.msgId);
    if (!msg || msg.error) return;
    const isLast = msg === state.messages[state.messages.length - 1];
    if (state.busy && isLast && !msg.metrics) return;
    applyMessageSideChats(wrap, msg, indexMap);
  });
}

function continuesAssistant(msg, prev) {
  return msg?.role === "bot" && !msg.error && prev?.role === "bot" && !prev.error;
}

function describeLive(msg, now = Date.now()) {
  const stage = msg?.articleMeta?.liveStage;
  if (stage && typeof stage === "object" && (stage.label || stage.stage)) {
    if (!liveStarts.has(msg)) liveStarts.set(msg, state.run?.startedAt || now);
    const elapsedMs = Math.max(0, now - liveStarts.get(msg));
    const base = liveLines({
      phase: "waiting",
      elapsedMs,
      tokens: 0,
      showDots: false,
      research: msg.research || null,
    });
    const detail = String(stage.detail || "").trim();
    const progress = Number(stage.progress);
    const progressText = Number.isFinite(progress) ? `${Math.round(Math.min(1, Math.max(0, progress)) * 100)}%` : "";
    const pace = [detail, progressText].filter(Boolean).join(" · ");
    return {
      ...base,
      phaseKey: String(stage.stage || "article"),
      phase: String(stage.label || stage.stage),
      pace: pace || base.elapsed,
      showDots: false,
      showTool: false,
    };
  }
  const toolName = runningToolName(msg.trace);
  const { thinking, answer, isStreamingThinking } = splitThinking(msg.text, msg.thinking);
  const output = liveModelOutput(msg, now);
  const textPhase = answer && answer !== "…" ? "writing" : (thinking || isStreamingThinking) ? "thinking" : "waiting";
  const modelPhase = output?.phase === "writing" && isStreamingThinking ? "thinking" : output?.phase;
  const phase = toolName ? "tool" : modelPhase || textPhase;
  const tokens = output?.tokens ?? estimateLiveTokens({ thinking, answer });
  if (!liveStarts.has(msg)) liveStarts.set(msg, state.run?.startedAt || now);
  return liveLines({
    ...output,
    phase,
    toolName,
    elapsedMs: Math.max(0, now - liveStarts.get(msg)),
    tokens,
    showDots: phase === "waiting" && tokens === 0,
    research: msg.research || null,
  });
}

function syncLiveStatus(wrap, msg, { streaming }) {
  const existing = wrap.querySelector(":scope > .stream-live");
  if (!streaming) {
    existing?.remove();
    return;
  }
  const lines = describeLive(msg);
  const el = existing || document.createElement("details");
  if (!existing) {
    el.className = "stream-live";
    const summary = document.createElement("summary");
    summary.className = "stream-live__summary";
    summary.title = "生成速度按收到的模型输出估算，从首批输出后开始计速。整轮平均包含等待首批输出的时间。";
    summary.innerHTML = `<span class="stream-live__dots" aria-hidden="true"><span class="stream-live__dot">.</span><span class="stream-live__dot">.</span><span class="stream-live__dot">.</span></span><span class="stream-live__phase"></span><span class="stream-live__sep" aria-hidden="true">·</span><span class="stream-live__pace"></span>`;
    const detail = document.createElement("dl");
    detail.className = "stream-live__detail";
    detail.innerHTML = `<dt>已用</dt><dd data-k="elapsed"></dd><dt>速度</dt><dd data-k="speed"></dd><dt>模型输出</dt><dd data-k="tokens"></dd><dt data-k="tool-label">正在做</dt><dd data-k="tool"></dd>`;
    el.append(summary, detail);
    const who = wrap.querySelector(":scope > .who");
    if (who) who.after(el);
    else wrap.prepend(el);
  }
  el.dataset.phase = lines.phaseKey;
  const dots = el.querySelector(".stream-live__dots");
  if (dots) dots.hidden = !lines.showDots;
  const phase = el.querySelector(".stream-live__phase");
  if (phase) phase.textContent = lines.phase;
  const pace = el.querySelector(".stream-live__pace");
  if (pace) pace.textContent = lines.pace;
  const elapsed = el.querySelector('[data-k="elapsed"]');
  if (elapsed) elapsed.textContent = lines.elapsed;
  const speed = el.querySelector('[data-k="speed"]');
  if (speed) speed.textContent = lines.speed;
  const tokens = el.querySelector('[data-k="tokens"]');
  if (tokens) tokens.textContent = lines.tokens;
  const toolLabel = el.querySelector('[data-k="tool-label"]');
  const tool = el.querySelector('[data-k="tool"]');
  if (toolLabel) toolLabel.hidden = !lines.showTool;
  if (tool) {
    tool.hidden = !lines.showTool;
    tool.textContent = lines.toolName;
  }
  const badgeText = typeof lines.researchBadge === "string" ? lines.researchBadge.trim() : "";
  const badge = el.querySelector(".live-research-badge");
  if (badgeText) {
    const node = badge || document.createElement("span");
    node.className = "live-research-badge";
    node.textContent = badgeText;
    if (!badge) el.querySelector(".stream-live__summary")?.appendChild(node);
  } else {
    badge?.remove();
  }
}

function cssAttrEscape(value) {
  const text = String(value ?? "");
  if (typeof CSS !== "undefined" && typeof CSS.escape === "function") return CSS.escape(text);
  return text.replace(/\\/g, "\\\\").replace(/"/g, '\\"');
}

function streamingBotWrap(msg) {
  const id = msg?.id;
  if (id != null && id !== "") {
    try {
      const exact = document.querySelector(`#msgs .msg.bot[data-msg-id="${cssAttrEscape(id)}"]`);
      if (exact) return exact;
    } catch {
      /* malformed id falls through to the last bot bubble */
    }
  }
  return document.querySelector("#msgs .msg.bot:last-of-type");
}

function ensureLiveTick(on) {
  if (!on) {
    if (liveTick) clearInterval(liveTick);
    liveTick = 0;
    return;
  }
  if (liveTick) return;
  liveTick = setInterval(() => {
    if (!state.busy) {
      ensureLiveTick(false);
      return;
    }
    const msg = state.messages.at(-1);
    if (!msg || msg.role !== "bot" || msg.error || msg.metrics) return;
    const wrap = streamingBotWrap(msg);
    if (!wrap) return;
    syncLiveStatus(wrap, msg, { streaming: true });
  }, 400);
}

function createThinkingBox(thinking, { isStreaming = false } = {}) {
  const details = document.createElement("details");
  details.className = "thinking-box";
  if (isStreaming) {
    details.open = true;
    details.dataset.autoOpen = "true";
  }

  const summary = document.createElement("summary");
  summary.className = "thinking-summary";

  const chevronSvg = `<svg class="thinking-chevron" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M6 4l4 4-4 4"/></svg>`;

  summary.innerHTML = `
    ${chevronSvg}
    <span class="thinking-title">
      <span class="thinking-label">${isStreaming ? "正在思考" : "思考过程"}</span>
      ${isStreaming ? '<span class="thinking-pulse"></span>' : ""}
    </span>
  `;

  const content = document.createElement("div");
  content.className = "thinking-content";
  content.textContent = thinking;

  details.addEventListener("toggle", () => {
    if (!details.open) {
      delete details.dataset.autoOpen;
    }
    if (messageScroll?.isFollowing()) {
      messageScroll.scrollToBottom({ smooth: false });
    }
  });

  details.appendChild(summary);
  details.appendChild(content);
  thinkingScrolls.set(details, createMessageScroll(content));
  return details;
}

function updateThinkingBox(details, thinking, { isStreaming = false } = {}) {
  const content = details.querySelector(".thinking-content");
  if (content && content.textContent !== thinking) {
    const scroll = thinkingScrolls.get(details);
    const top = scroll?.beforeRender();
    content.textContent = thinking;
    scroll?.afterRender(top);
  }

  const label = details.querySelector(".thinking-label");
  if (label) {
    label.textContent = isStreaming ? "正在思考" : "思考过程";
  }

  const pulse = details.querySelector(".thinking-pulse");
  if (isStreaming && !pulse) {
    const p = document.createElement("span");
    p.className = "thinking-pulse";
    details.querySelector(".thinking-title")?.appendChild(p);
  } else if (!isStreaming && pulse) {
    pulse.remove();
  }

  if (isStreaming && !details.open && details.dataset.autoOpen === "true") {
    details.open = true;
  } else if (!isStreaming && details.dataset.autoOpen === "true") {
    details.open = false;
    delete details.dataset.autoOpen;
  }
}

function articleWarningText(item) {
  if (typeof item === "string") return item.trim();
  if (!item || typeof item !== "object") return "";
  return String(item.message || item.detail || item.code || "").trim();
}

function mountArticleWarnings(body, msg) {
  const warnings = msg?.articleMeta?.warnings;
  if (!Array.isArray(warnings) || !warnings.length) return;
  const lines = warnings.map(articleWarningText).filter(Boolean);
  if (!lines.length) return;
  const banner = document.createElement("div");
  banner.className = "pl-article-warnings";
  banner.setAttribute("role", "note");
  for (const text of lines) {
    const line = document.createElement("p");
    line.textContent = text;
    banner.appendChild(line);
  }
  body.prepend(banner);
}

function shotsStillStreaming(msg) {
  return !msg || msg.streaming || Boolean(msg.articleMeta?.liveStage);
}

function fillBotBody(body, text, { mermaid = false, msg = null } = {}) {
  body.innerHTML = formatAnswer(text);
  decorateInlines(body, { baseUrl: state.pack?.url || state.tab?.url });
  bindMarkdownLinks(body);
  bindAnswerActions(body);
  if (mermaid) enhanceMermaid(body);
  if (shotsStillStreaming(msg)) {
    for (const btn of body.querySelectorAll("button.pl-shot")) {
      btn.classList.add("pl-shot-pending");
      btn.setAttribute("aria-busy", "true");
    }
    return;
  }
  mountArticleWarnings(body, msg);
  if (body.querySelector("button.pl-shot")) hydrateShots(body, msg);
}

function messageOwnsAsset(msg, assetId) {
  if (!msg || typeof msg.text !== "string") return false;
  return parseAssetRefs(msg.text).some((ref) => ref.assetId === assetId);
}

function hydrateShots(body, msg) {
  const meta = msg?.articleMeta || {};
  const seek = async (seconds) => {
    const gate = await guardArticleTab(msg);
    if (!gate.ok) {
      pushError(gate.error);
      return;
    }
    try {
      await injectVideo(gate.tabId, "seek", { seconds });
    } catch (err) {
      pushError("无法跳转播放器：" + err.message);
    }
  };
  void hydrateArticleShots(body, {
    msg,
    requireConnected: true,
    onSeekTimestamp: seek,
    onMutateMessage: () => persistMessageSession(msg).catch(() => {}),
    onRestoreAsset: (record) => saveArticleAsset(record),
    onNudgeAsset: async (assetId, deltaSec) => {
      if (!messageOwnsAsset(msg, assetId)) return { ok: false, error: "missing-asset" };
      const gate = await guardArticleTab(msg);
      const tabId = gate.ok ? gate.tabId : undefined;
      return nudgeArticleKeyframe({
        assetId,
        deltaSec,
        url: meta.url || "",
        videoKey: meta.videoKey || "",
        tabId,
        durationSec: msg?.articleMeta?.durationSec,
        interpretRunning: gate.ok ? await articleInterpretRunning(tabId) : false,
      });
    },
    onCaptureCurrentFrame: async (assetId) => {
      if (!messageOwnsAsset(msg, assetId)) return { ok: false, error: "missing-asset" };
      const gate = await guardArticleTab(msg);
      if (!gate.ok) return { ok: false, error: gate.error };
      return replaceKeyframeWithCurrentPlayer({
        assetId,
        tabId: gate.tabId,
        url: gate.url,
        videoKey: gate.videoKey,
      });
    },
  });
}

function parseTimestamp(raw) {
  const parts = raw.split(":").map((n) => Number(n));
  if (parts.some((n) => Number.isNaN(n))) return null;
  if (parts.length === 3) return parts[0] * 3600 + parts[1] * 60 + parts[2];
  if (parts.length === 2) return parts[0] * 60 + parts[1];
  return null;
}

function bindAnswerActions(root) {
  root.querySelectorAll(".ts").forEach((btn) => {
    btn.addEventListener("click", async () => {
      const seconds = parseTimestamp(btn.dataset.t);
      if (seconds == null || !state.tab?.id) return;
      try {
        await injectVideo(state.tab.id, "seek", { seconds });
      } catch (err) {
        pushError("无法跳转播放器：" + err.message);
      }
    });
  });
  root.querySelectorAll(".ref").forEach((el) => {
    el.addEventListener("click", async () => {
      const idx = Number(el.dataset.q) - 1;
      const quote = state.pack?.quotes?.[idx];
      if (!quote || !state.tab?.id) return;
      try {
        await chrome.scripting.executeScript({
          target: { tabId: state.tab.id },
          func: highlightQuote,
          args: [quote.text],
        });
      } catch {
        /* ignore */
      }
    });
  });
}

function pushError(text) {
  messageScroll?.reset();
  state.messages.push({ id: crypto.randomUUID(), role: "bot", text, error: true });
  renderMessages();
}

function pushNotice(text) {
  flashStatus(text, true);
}


export {
  thinkingScrolls,
  hostOf,
  renderSkills,
  formatTokenCount,
  formatDuration,
  isMetaTrace,
  truncateToolText,
  toolArgHint,
  hasToolArgs,
  formatToolArgs,
  pickToolArgs,
  toolStatusLabel,
  pushTraceItem,
  updateTraceToolProgress,
  finishTraceTool,
  fillToolTrace,
  createToolCard,
  finishReasonLabel,
  createMessageFooter,
  downloadMessageTrace,
  maybeUploadTraceToLangfuse,
  renderMessages,
  syncMessageAnchors,
  syncLiveStatus,
  createThinkingBox,
  updateThinkingBox,
  fillBotBody,
  describeLive,
  guardArticleTab,
  buildVideoArticleClipboard,
  parseTimestamp,
  bindAnswerActions,
  pushError,
  pushNotice,
};
