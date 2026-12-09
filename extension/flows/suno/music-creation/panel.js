/** Suno 音乐创作侧栏对话框。导入时不碰 DOM / chrome；对话框和样式只在第一次打开时创建。 */

import {
  LYRICS_METATAGS, exportBriefJson, exportBriefMarkdown, limitsForBrief, normalizeBrief, normalizeLyrics, validateBrief,
} from "./brief-schema.js";
import { planBrief } from "./brief-planner.js";
import { SUNO_PRESETS, getSunoPreset } from "./presets.js";
import { canonicalSongUrl, isSafeHttpsUrl, isSunoCreatePage, isSunoLoginUrl, parseSunoUrl } from "./routes.js";
import * as sunoRuntime from "./runtime.js";

const FEATURE_ID = "suno-music-create";
const DRAFT_KEY = "sunoMusicDraft";
const COST = 10;
const VISIBLE_CLIPS = 10;
const BUSY_TEXT = "当前聊天正在使用网页，请等操作结束后重试。";

const FIELD_LABELS = {
  mode: "模式", instrumental: "纯音乐", title: "标题", stylePrompt: "风格", excludeStyles: "排除风格", lyrics: "歌词",
  songDescription: "歌曲描述", vocalGender: "人声", weirdness: "怪诞度", styleInfluence: "风格影响力", model: "模型",
};
const REASONS = {
  "not-on-page": "页面上找不到该控件", ambiguous: "页面上有多个同名控件", "truncated-to-maxlength": "被页面字数上限截断",
  empty: "页面为空", mismatch: "与方案不同", "unsupported-control": "控件不支持写入",
};
const CLIP_STATES = {
  ready: ["已完成", "is-ok"], error: ["失败", "is-failed"], queued: ["排队中", "is-pending"],
  generating: ["生成中", "is-pending"], streaming: ["生成中（可试听）", "is-pending"], unknown: ["状态未知", "is-pending"],
};
const ALERTS = {
  captcha: "Suno 要求人机验证。请在 Suno 标签页自己完成验证，再点「检测页面」。PageLens 不会自动通过验证码，所有写入已停止。",
  login: "Suno 未登录或登录已失效。请在原 Suno 标签页手动登录，再点「检测页面」。PageLens 不会代填账号。",
};
const defaultLoadPagePack = async (tabId, options) => (await import("../../../lib/page-pack.js")).loadTabPack(tabId, options);

function el(tag, text = "", className = "") {
  const node = document.createElement(tag);
  if (text) node.textContent = text;
  if (className) node.className = className;
  return node;
}

function button(text, className = "suno-music-button") {
  const node = el("button", text, className);
  node.type = "button";
  return node;
}

function field(label, control, counted = false) {
  const root = el("label", "", "suno-music-field");
  const count = counted ? el("span", "", "suno-music-count") : null;
  root.append(el("span", label), ...(count ? [count] : []), control);
  return { root, count };
}

function flag(label, input) {
  const root = el("label", "", "suno-music-field");
  input.type = "checkbox";
  root.append(el("span", label), input);
  return root;
}

const isAbort = err => err?.name === "AbortError" || err?.code === 20;
const hasBrief = brief => Boolean((brief.mode === "simple" ? brief.songDescription : brief.stylePrompt)?.trim());
const slug = value => String(value || "").replace(/[\\/:*?"<>|\u0000-\u001f\s]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 40);

function inspirationOk(url) {
  if (!url) return true;
  let parsed;
  try { parsed = new URL(url); } catch { return false; }
  if (!["https:", "http:"].includes(parsed.protocol)) return false;
  return !/(^|\.)suno\.com$/i.test(parsed.hostname) && parsed.hostname !== "chromewebstore.google.com";
}

function blockOf(live) {
  if (live.captcha) return "captcha";
  if (live.loggedIn === false) return "login";
  const credits = live.credits;
  if (credits && (credits.blocking || (credits.balance != null && credits.balance < (credits.cost || COST)))) return "credits";
  return null;
}

function showValue(value) {
  if (typeof value === "boolean") return value ? "是" : "否";
  if (value == null || value === "") return "空";
  const text = String(value).replace(/\s+/g, " ");
  return text.length > 80 ? `${text.slice(0, 80)}…` : text;
}

export function bindSunoMusicPanel({
  getTargetTab, getSettings, isAgentBusy, isMediaLive, downloadText, onBack, runtime, planner, loadPagePack,
} = {}) {
  const rt = { ...sunoRuntime, ...(runtime || {}) };
  const askPlanner = typeof planner === "function" ? planner : planner?.planBrief || planBrief;
  const loadPack = loadPagePack || defaultLoadPagePack;
  const st = {
    step: 1, brief: normalizeBrief({}).brief, source: "", presetId: null, warnings: [], rawText: "", planError: "",
    prompt: "", lastLyrics: "", touched: false, editRev: 0, trial: null, busy: null, confirmOpen: false,
    pendingVerify: false, clipBriefs: new Map(),
    live: { tab: "none", page: null, loggedIn: null, captcha: false, credits: null, model: "", code: "" },
    clips: [], newIds: new Set(), showAll: false,
  };
  let panel;
  let seq = 0;
  let ctl = null;
  let bgCtl = null;
  let bound = null;

  const storage = () => globalThis.chrome?.storage?.local;
  const optionsFor = (op, userGesture) => ({ signal: op.signal, isAgentBusy, isMediaLive, userGesture });
  const validation = () => validateBrief(normalizeBrief(st.brief).brief);

  function setStatus(text, error = false) {
    if (!panel) return;
    panel.status.textContent = text || "";
    if (error) panel.status.dataset.error = "1";
    else delete panel.status.dataset.error;
  }

  function saveDraft() {
    try {
      const { brief, source, presetId, prompt } = st;
      void Promise.resolve(storage()?.set?.({ [DRAFT_KEY]: { brief, source, presetId, prompt, savedAt: Date.now() } })).catch(() => {});
    } catch { /* 草稿存不了不影响创作。 */ }
  }

  async function restoreDraft() {
    if (st.touched) return;
    let draft;
    try { draft = (await storage()?.get?.(DRAFT_KEY))?.[DRAFT_KEY]; } catch { return; }
    if (!draft?.brief || st.touched || st.busy) return;
    st.brief = normalizeBrief(draft.brief).brief;
    st.source = typeof draft.source === "string" ? draft.source : "";
    st.presetId = getSunoPreset(draft.presetId)?.id || null;
    st.prompt = typeof draft.prompt === "string" ? draft.prompt : "";
    st.lastLyrics = st.brief.lyrics;
    st.trial = null;
    syncForm();
    renderAll();
  }

  function begin(kind) {
    if (st.busy) {
      setStatus("正在处理，请稍候或点「停止」。", true);
      return null;
    }
    bgCtl?.abort();
    const controller = new AbortController();
    ctl = controller;
    st.busy = kind;
    st.confirmOpen = false;
    seq += 1;
    const op = { kind, signal: controller.signal, token: seq, rev: st.editRev };
    renderGate();
    return op;
  }

  const alive = op => op.token === seq && !op.signal.aborted;

  function end(op) {
    if (op.token !== seq) return;
    ctl = null;
    st.busy = null;
    renderGate();
  }

  function cancelWork() {
    ctl?.abort();
    bgCtl?.abort();
    ctl = bgCtl = null;
    seq += 1;
    st.busy = null;
    st.confirmOpen = false;
  }

  async function run(kind, message, fn) {
    const op = begin(kind);
    if (!op) return;
    setStatus(message);
    try {
      await fn(op);
    } catch (err) {
      if (alive(op)) {
        if (kind === "confirm" && st.pendingVerify) {
          setStatus("已停止。生成指令可能已发出，请先点「刷新作品列表」确认，避免重复扣积分。", true);
        } else setStatus(isAbort(err) ? "已停止。" : err?.message || "Suno 操作失败。", !isAbort(err));
      }
    } finally {
      end(op);
    }
  }

  function pageBusy() {
    if (!isAgentBusy?.()) return false;
    setStatus(BUSY_TEXT, true);
    return true;
  }

  async function findTarget() {
    let tab = null;
    try { tab = await getTargetTab?.(); } catch { tab = null; }
    if (Number.isInteger(tab?.id) && (isSunoCreatePage(tab.url) || isSunoLoginUrl(tab.url))) {
      bound = { tabId: tab.id, windowId: tab.windowId, url: tab.url };
    }
    return { tab, target: bound ? { ...bound } : null };
  }

  function applySnapshot(res) {
    if (!res) return;
    const next = { ...st.live };
    const code = res.code;
    if (code) next.code = code;
    if (code === "TAB_REQUIRED" || code === "TAB_CLOSED") {
      bound = null;
      Object.assign(next, { tab: "none", page: null, loggedIn: null, captcha: false, credits: null, code });
    } else if (res.url) {
      const kind = parseSunoUrl(res.url)?.kind;
      next.tab = kind ? "suno" : "none";
      next.page = kind || null;
    }
    if (res.page === "create" && res.credits) {
      next.loggedIn = res.loggedIn === true;
      next.credits = res.credits;
      next.captcha = Boolean(res.captcha?.detected);
      if (res.model) next.model = res.model;
    }
    if (code === "LOGIN_REQUIRED") next.loggedIn = false;
    if (code === "CAPTCHA_REQUIRED") next.captcha = true;
    st.live = next;
    if (Array.isArray(res.clips) && res.clips.length && (res.action === "inspect" || res.action === "snapshot")) setClips(res.clips);
  }

  function setClips(clips, fresh = false) {
    const known = new Map(st.clips.map(clip => [String(clip.id).toLowerCase(), clip]));
    const merged = [];
    for (const clip of clips || []) {
      if (!clip?.id) continue;
      const id = String(clip.id).toLowerCase();
      if (fresh) st.newIds.add(id);
      merged.push({ ...known.get(id), ...clip, id });
      known.delete(id);
    }
    st.clips = [...merged, ...[...known.values()].filter(clip => fresh || st.newIds.has(clip.id))];
  }

  function resultText(res, okText) {
    return res?.ok ? okText : res?.error || res?.code || "Suno 操作失败。";
  }

  // —— 页面操作 ——

  async function inspect(op, userGesture) {
    const { target } = await findTarget();
    if (!target) {
      applySnapshot({ code: "TAB_REQUIRED" });
      setStatus("还没有可用的 Suno 创作页。点「打开 Suno」。", true);
      return;
    }
    const res = await rt.inspectSunoPage(target, optionsFor(op, userGesture));
    if (!alive(op)) return;
    applySnapshot(res);
    setStatus(resultText(res, "已读取 Suno 页面状态。"), !res.ok);
  }

  function needsOriginResume() {
    const code = st.live.code;
    return code === "ORIGIN_HALTED" || code === "CAPTCHA_REQUIRED" || code === "LOGIN_REQUIRED";
  }

  function checkPage() {
    if (pageBusy()) return;
    void run("inspect", "正在检测 Suno 页面…", async op => {
      if (needsOriginResume()) {
        const { target } = await findTarget();
        const url = target?.url || bound?.url || "";
        if (url && typeof rt.resumeSunoOrigin === "function") {
          try { await rt.resumeSunoOrigin(url); } catch { /* 恢复失败仍做只读检测。 */ }
          if (!alive(op)) return;
        }
      }
      await inspect(op, true);
    });
  }

  function openSuno() {
    if (pageBusy()) return;
    void run("open", "正在打开 Suno 创作页…", async op => {
      const res = await rt.openSunoCreateTab({ active: true, ...optionsFor(op, true) });
      if (!alive(op)) return;
      if (!res.ok) {
        applySnapshot(res);
        setStatus(resultText(res, ""), true);
        return;
      }
      bound = { tabId: res.tabId, windowId: res.windowId, url: res.url };
      await inspect(op, true);
    });
  }

  function trialFill() {
    const check = validation();
    if (!check.ok) {
      setStatus(check.errors[0]?.message || "方案还不完整。", true);
      return;
    }
    if (pageBusy()) return;
    st.pendingVerify = false;
    void run("fill", "正在试填并回读（不点 Create）…", async op => {
      const { target } = await findTarget();
      if (!target) {
        applySnapshot({ code: "TAB_REQUIRED" });
        setStatus("还没有可用的 Suno 创作页。点「打开 Suno」并登录后再试填。", true);
        return;
      }
      const brief = normalizeBrief(st.brief).brief;
      const res = await rt.trialFillSuno(target, brief, optionsFor(op, true));
      if (!alive(op)) return;
      if (!res.ok && res.fill?.advancedTrace) {
        console.info("[pagelens:suno] trial-mismatch", JSON.stringify(res.fill.advancedTrace));
      }
      applySnapshot({ ...(res.readback ?? res.fill ?? res.inspect ?? res), code: res.code });
      st.trial = {
        ok: res.ok === true && Boolean(res.receipt), matched: res.matched || 0, applicable: res.applicable || 0,
        diffs: Array.isArray(res.diffs) ? res.diffs : [], receipt: res.receipt || null, rev: op.rev, code: res.code, error: res.error || "",
      };
      st.step = 2;
      syncStep();
      renderReadback();
      const { matched, applicable } = st.trial;
      setStatus(res.ok
        ? `回读 ${matched}/${applicable} 项一致，未点击 Create。`
        : applicable ? `回读 ${matched}/${applicable} 项一致，请核对差异。${res.error ? ` ${res.error}` : ""}` : resultText(res, ""), !res.ok);
    });
  }

  function canConfirm() {
    const trial = st.trial;
    return !st.busy && !st.pendingVerify && Boolean(trial?.ok && trial.receipt && trial.rev === st.editRev) && validation().ok && !blockOf(st.live) && st.live.code !== "ORIGIN_HALTED";
  }

  function openConfirm() {
    if (!canConfirm() || pageBusy()) return;
    st.confirmOpen = true;
    renderConfirm();
  }

  function confirmGenerate() {
    if (!canConfirm()) {
      st.confirmOpen = false;
      renderGate();
      return;
    }
    if (pageBusy()) return;
    const savedTrial = st.trial;
    const { receipt } = savedTrial;
    const brief = normalizeBrief(st.brief).brief;
    const briefSnap = {
      stylePrompt: brief.stylePrompt || "",
      songDescription: brief.songDescription || "",
      lyrics: brief.lyrics || "",
    };
    void run("confirm", "已确认，正在点击 Create 并等待作品…", async op => {
      const { target } = await findTarget();
      const seed = {
        ...(target || {}),
        tabId: Number.isInteger(receipt.tabId) ? receipt.tabId : target?.tabId,
        url: receipt.url || target?.url,
        documentId: receipt.documentId || null,
      };
      const res = await rt.confirmGenerateSuno(seed, brief, {
        ...optionsFor(op, true),
        receipt,
        confirmConsumeCredits: true,
        expectedCost: receipt.expectedCost,
        onBeforeSubmit() {
          st.trial = null;
          st.pendingVerify = true;
          st.confirmOpen = false;
          renderGate();
        },
      });
      const unknown = !res || res.uncertain === true || res.code === "SUBMIT_OUTCOME_UNKNOWN" || res.createClicked == null;
      const notClicked = res?.createClicked === false && !unknown;
      if (notClicked) {
        st.pendingVerify = false;
        if (!st.trial) st.trial = savedTrial;
      } else {
        st.trial = null;
        st.pendingVerify = unknown;
      }
      if (res?.clips?.length) {
        rememberClipBriefs(res.clips, briefSnap);
        setClips(res.clips, true);
      }
      if (!alive(op) && !unknown && notClicked) return;
      applySnapshot({ ...(res?.poll ?? res?.submit ?? res?.readback ?? res?.inspect ?? res), code: res?.code });
      st.step = 2;
      syncStep();
      renderReadback();
      renderTracks();
      reportGenerate(res);
    });
  }

  function rememberClipBriefs(clips, snap) {
    if (!snap) return;
    for (const clip of clips || []) {
      if (!clip?.id) continue;
      const id = String(clip.id).toLowerCase();
      if (!st.clipBriefs.has(id)) st.clipBriefs.set(id, snap);
    }
  }

  function reportGenerate(res) {
    const clips = res?.clips || [];
    let ready = 0;
    let failed = 0;
    for (const clip of clips) {
      if (clip?.status === "ready") ready += 1;
      else if (clip?.status === "error") failed += 1;
    }
    if (res?.uncertain || res?.code === "SUBMIT_OUTCOME_UNKNOWN" || res?.createClicked == null) {
      setStatus(res?.error || "已发出生成指令但结果待核对，请先点「刷新作品列表」确认，避免重复扣积分。", true);
      return;
    }
    if (res?.code === "GENERATION_FAILED" || (res?.createClicked && clips.length > 0 && failed === clips.length)) {
      setStatus("本次生成失败", true);
      return;
    }
    if (ready > 0 && failed > 0) {
      setStatus(`部分失败：成功 ${ready} 首，失败 ${failed} 首`, true);
      return;
    }
    if (res?.ok) {
      setStatus(`已完成 ${ready || clips.length} 首`);
      return;
    }
    if (res?.createClicked) setStatus(`已点击 Create，但：${res.error || res.code}。结果待核对，请点「刷新作品列表」，不要重复提交。`, true);
    else setStatus(resultText(res, ""), true);
  }

  function refreshClips() {
    if (pageBusy()) return;
    void run("refresh", "正在读取作品列表…", async op => {
      const { target } = await findTarget();
      if (!target) {
        applySnapshot({ code: "TAB_REQUIRED" });
        setStatus("还没有可用的 Suno 页面。点「打开 Suno」。", true);
        return;
      }
      const res = await rt.refreshSunoClips(target, optionsFor(op, true));
      if (!alive(op)) return;
      applySnapshot(res);
      if (res.ok) {
        st.pendingVerify = false;
        setClips(res.clips);
      }
      st.step = 2;
      syncStep();
      renderTracks();
      setStatus(resultText(res, `已读取 ${res.clips?.length || 0} 首作品。`), !res.ok);
    });
  }

  async function backgroundRefresh() {
    if (st.busy || isAgentBusy?.()) return;
    const { tab, target } = await findTarget();
    if (!target) {
      applySnapshot(tab?.url && parseSunoUrl(tab.url) ? { url: tab.url, code: "OTHER" } : { code: "TAB_REQUIRED" });
      renderStatusBar();
      return;
    }
    const mine = new AbortController();
    bgCtl = mine;
    try {
      const res = await rt.inspectSunoPage(target, { signal: mine.signal, isAgentBusy, isMediaLive, userGesture: false });
      if (bgCtl !== mine || mine.signal.aborted) return;
      applySnapshot(res);
    } catch { /* 状态读取失败只保留上一次显示。 */ } finally {
      if (bgCtl === mine) bgCtl = null;
    }
    renderAll();
  }

  // —— 方案 ——

  function adopt(brief, { source, presetId = null, warnings = [], rawText = "", error = "" } = {}) {
    st.brief = brief;
    st.source = source;
    st.presetId = presetId;
    st.warnings = warnings;
    st.rawText = rawText;
    st.planError = error;
    st.lastLyrics = brief.lyrics || "";
    markEdited();
    syncForm();
  }

  function markEdited() {
    st.touched = true;
    st.editRev += 1;
    st.confirmOpen = false;
    saveDraft();
    if (panel) {
      renderGate();
      renderReadback();
    }
  }

  async function planWithAi() {
    const prompt = panel.prompt.value.trim();
    if (!prompt) {
      setStatus("先写一句想法，或点一个预设。", true);
      return;
    }
    await run("plan", "AI 正在设计词曲方案…", async op => {
      let page;
      if (panel.web.checked && !panel.web.disabled) {
        const { tab } = await findTarget();
        if (Number.isInteger(tab?.id) && inspirationOk(tab.url)) {
          try {
            const pack = await loadPack(tab.id, { signal: op.signal });
            page = { title: pack?.title, url: pack?.url, hostname: pack?.hostname, text: pack?.text, kind: pack?.kind };
          } catch (err) {
            if (isAbort(err)) throw err;
            setStatus("读取当前网页失败，已只按文字想法生成。");
          }
        }
      }
      const result = await askPlanner(getSettings?.(), {
        prompt, mode: "auto", page, presetId: st.presetId || undefined, signal: op.signal,
      });
      if (!alive(op)) return;
      if (op.rev !== st.editRev) {
        setStatus("方案在生成期间被改动，AI 结果已忽略。", true);
        return;
      }
      adopt(normalizeBrief(result.brief).brief, {
        source: result.source, presetId: result.presetId, warnings: result.warnings || [], rawText: result.rawText || "", error: result.error || "",
      });
      st.trial = null;
      renderAll();
      setStatus(result.source === "llm" ? "AI 方案已生成，可继续修改。" : result.error || "已用内置预设生成，可继续修改。", result.source !== "llm");
    });
  }

  function applyPreset(id) {
    if (st.busy === "plan") cancelWork();
    else if (st.busy) return;
    const preset = getSunoPreset(id);
    if (!preset) return;
    adopt(normalizeBrief(preset.brief).brief, { source: "preset", presetId: preset.id });
    st.trial = null;
    renderAll();
    setStatus(`已载入预设「${preset.label}」，可直接修改。`);
  }

  function clearAll() {
    if (st.busy && st.busy !== "plan") return;
    cancelWork();
    st.brief = normalizeBrief({}).brief;
    Object.assign(st, { source: "", presetId: null, warnings: [], rawText: "", planError: "", prompt: "", lastLyrics: "", trial: null, touched: false });
    st.editRev += 1;
    panel.prompt.value = "";
    try { void Promise.resolve(storage()?.remove?.(DRAFT_KEY)).catch(() => {}); } catch { /* 无存储时只清内存。 */ }
    syncForm();
    renderAll();
    setStatus("已清空方案。");
  }

  function toggleInstrumental(on) {
    if (on) {
      st.lastLyrics = st.brief.lyrics || st.lastLyrics;
      st.brief.lyrics = "";
    } else if (!st.brief.lyrics) {
      st.brief.lyrics = st.lastLyrics;
    }
    st.brief.instrumental = on;
    markEdited();
    syncForm();
  }

  function insertTag(tag) {
    const area = panel.inputs.lyrics;
    const start = area.selectionStart ?? area.value.length;
    const before = area.value.slice(0, start);
    const after = area.value.slice(area.selectionEnd ?? start);
    const text = `${before && !before.endsWith("\n") ? "\n" : ""}${tag}\n`;
    area.value = `${before}${text}${after}`;
    const caret = before.length + text.length;
    area.setSelectionRange?.(caret, caret);
    area.dispatchEvent(new Event("input", { bubbles: true }));
    area.focus();
  }

  function tidyLyrics() {
    const { text, warnings } = normalizeLyrics(panel.inputs.lyrics.value);
    panel.inputs.lyrics.value = text;
    st.brief.lyrics = text;
    st.lastLyrics = text || st.lastLyrics;
    markEdited();
    renderCounts();
    setStatus(warnings.length ? `已整理歌词：${warnings.join("；")}` : "已整理歌词。");
  }

  function exportBrief(kind) {
    const brief = normalizeBrief(st.brief).brief;
    const meta = { source: st.source || null, presetId: st.presetId, warnings: st.warnings.map(item => item?.message || String(item)) };
    const name = `suno-music-${slug(brief.title) || "brief"}`;
    if (kind === "json") downloadText?.(`${name}.json`, JSON.stringify(exportBriefJson(brief, meta), null, 2), "application/json");
    else downloadText?.(`${name}.md`, exportBriefMarkdown(brief, meta), "text/markdown");
  }

  async function copy(text, label, node) {
    if (!text) {
      setStatus(`方案里没有${label}。`, true);
      return;
    }
    try {
      await navigator.clipboard.writeText(text);
    } catch {
      setStatus("无法写入剪贴板。", true);
      return;
    }
    const old = node.textContent;
    node.textContent = "已复制";
    setTimeout(() => { node.textContent = old; }, 1500);
  }

  // —— 渲染 ——

  function syncStep() {
    panel.stepButtons.forEach((node, index) => {
      if (index + 1 === st.step) node.setAttribute("aria-current", "step");
      else node.removeAttribute("aria-current");
    });
    panel.sections.forEach((node, index) => { node.style.display = index + 1 === st.step ? "grid" : "none"; });
  }

  function syncForm() {
    if (!panel) return;
    const { brief } = st;
    const simple = brief.mode === "simple";
    for (const key of ["title", "stylePrompt", "excludeStyles", "lyrics", "songDescription", "modelHint"]) panel.inputs[key].value = brief[key] || "";
    panel.inputs.vocalGender.value = brief.vocalGender || "";
    for (const key of ["weirdness", "styleInfluence"]) panel.inputs[key].value = brief[key] ?? "";
    panel.inputs.instrumental.checked = brief.instrumental === true;
    panel.modeButtons.forEach(node => node.setAttribute("aria-pressed", String(node.dataset.mode === brief.mode)));
    for (const key of ["title", "stylePrompt", "excludeStyles"]) panel.fields[key].hidden = simple;
    panel.fields.lyrics.hidden = simple || brief.instrumental === true;
    panel.lyricTools.hidden = panel.fields.lyrics.hidden;
    panel.fields.songDescription.hidden = !simple;
    panel.chips.forEach(node => node.setAttribute("aria-pressed", String(node.dataset.preset === st.presetId)));
    panel.prompt.value = st.prompt;
    renderCounts();
    renderPlanCard();
  }

  function renderCounts() {
    const limits = limitsForBrief(st.brief);
    for (const key of ["title", "stylePrompt", "excludeStyles", "lyrics", "songDescription"]) {
      const count = panel.counts[key];
      const length = (panel.inputs[key].value || "").length;
      count.textContent = `${length}/${limits[key]}`;
      if (length > limits[key]) count.dataset.over = "1";
      else delete count.dataset.over;
    }
  }

  function renderPlanCard() {
    const card = panel.card;
    const note = st.planError || (st.source === "llm" ? "AI 已生成方案，请在下方核对修改。" : st.source === "preset" ? "已载入预设。" : "");
    card.hidden = !note && !st.warnings.length;
    card.dataset.source = st.source;
    const parts = [];
    if (note) parts.push(el("p", st.source === "fallback" ? `内置预设方案：${note}` : note));
    if (st.warnings.length) {
      const details = el("details");
      details.append(el("summary", `已自动调整（${st.warnings.length}）`), ...st.warnings.map(item => el("p", item?.message || String(item))));
      parts.push(details);
    }
    if (st.source === "fallback" && st.rawText) {
      const raw = el("details");
      const pre = el("pre", st.rawText);
      pre.style.whiteSpace = "pre-wrap";
      raw.append(el("summary", "模型原文"), pre);
      parts.push(raw);
    }
    card.replaceChildren(...parts);
  }

  function renderStatusBar() {
    const { live } = st;
    const pill = (text, tone = "") => el("span", text, `suno-music-pill${tone ? ` is-${tone}` : ""}`);
    const pills = [];
    if (live.tab === "none") pills.push(pill("未打开 Suno", "warn"));
    else {
      if (live.captcha) pills.push(pill("需人工验证", "bad"));
      else if (live.loggedIn === false) pills.push(pill("未登录", "warn"));
      else if (live.loggedIn === true) pills.push(pill("已登录", "ok"));
      const credits = live.credits;
      if (credits && live.loggedIn) {
        const low = blockOf(live) === "credits";
        pills.push(pill(credits.balance != null ? `积分 ${credits.balance}` : "积分未知", low ? "bad" : ""));
      }
      pills.push(pill(live.page === "create" ? "创作页" : "非创作页", live.page === "create" ? "ok" : "warn"));
      if (live.model) pills.push(pill(`模型 ${live.model}`));
    }
    panel.bar.replaceChildren(...pills);
  }

  function renderAlert() {
    const block = blockOf(st.live);
    let text = ALERTS[block] || "";
    if (!text && st.live.code === "ORIGIN_HALTED") {
      text = "Suno 请求已停机。请在 Suno 标签完成验证或登录，再点「检测页面」。PageLens 不会自动通过验证码或登录。";
    }
    if (block === "credits") {
      const balance = st.live.credits?.balance;
      text = `Suno 积分不足（当前 ${balance ?? "未知"}，生成约需 ${st.live.credits?.cost || COST}）。请在 Suno 页面自行处理，PageLens 不会点击购买或升级。`;
    }
    panel.alert.hidden = !text;
    panel.alert.textContent = text;
  }

  function gateHint(check, block) {
    if (block) return "";
    if (st.pendingVerify) return "生成结果待核对。请先点「刷新作品列表」，或重新试填后再确认。";
    if (st.live.code === "ORIGIN_HALTED") return "Suno 请求已停机。完成验证或登录后，点「检测页面」。";
    if (!check.ok) return check.errors[0]?.message || "方案还不完整。";
    if (!st.trial) return "先「试填并回读」，回读全部一致后才能确认生成。";
    if (st.trial.rev !== st.editRev) return "方案已改动，请重新试填后再确认生成。";
    if (!st.trial.ok) return "回读未全部一致，请调整方案后重新试填。";
    const rawCost = st.trial.receipt?.expectedCost;
    const cost = rawCost == null || rawCost === "" || !Number.isFinite(Number(rawCost)) ? COST : Number(rawCost);
    return `回读全部一致。确认生成还需二次确认，约 ${cost} 积分。`;
  }

  function renderGate() {
    if (!panel) return;
    const busy = Boolean(st.busy);
    const check = validation();
    const block = blockOf(st.live);
    const handoff = block === "captcha" || block === "login" || st.live.code === "ORIGIN_HALTED";
    const lockedChips = busy && st.busy !== "plan";
    panel.plan.disabled = busy;
    panel.stop.disabled = !busy;
    panel.clear.disabled = lockedChips;
    panel.chips.forEach(node => { node.disabled = lockedChips; });
    panel.open.disabled = busy;
    panel.inspect.disabled = busy;
    panel.fill.disabled = busy || !check.ok || handoff;
    panel.confirm.disabled = !canConfirm();
    panel.refresh.disabled = busy || handoff;
    const exportable = hasBrief(normalizeBrief(st.brief).brief);
    panel.json.disabled = panel.markdown.disabled = !exportable;
    panel.hint.textContent = gateHint(check, block);
    panel.confirm.title = panel.confirm.disabled ? panel.hint.textContent : "";
    renderAlert();
    renderStatusBar();
    renderConfirm();
  }

  function renderConfirm() {
    const box = panel.confirmBox;
    const open = Boolean(st.confirmOpen && canConfirm());
    if (!open) {
      box.hidden = true;
      return;
    }
    const opening = box.hidden || !box.querySelector("[data-confirm-role]");
    const active = box.ownerDocument?.activeElement;
    const role = active && box.contains(active) ? active.dataset.confirmRole || "" : "";
    const brief = normalizeBrief(st.brief).brief;
    const credits = st.live.credits;
    const rawCost = st.trial?.receipt?.expectedCost;
    const cost = rawCost == null || rawCost === "" || !Number.isFinite(Number(rawCost))
      ? (credits?.cost || COST)
      : Number(rawCost);
    const lines = [
      `将消耗约 ${cost} 积分（通常出 2 首）。当前余额：${credits?.balance ?? "未知"}。`,
      `方案：${brief.title || "未命名"} · ${brief.mode === "simple" ? "简单" : "自定义"} · ${brief.instrumental ? "纯音乐" : "含人声"}`,
      `${brief.mode === "simple" ? "描述" : "风格"}：${showValue(brief.mode === "simple" ? brief.songDescription : brief.stylePrompt)}`,
      `回读：${st.trial.matched}/${st.trial.applicable} 项一致`,
    ];
    const actions = el("div", "", "suno-music-footer-row");
    const yes = button("确认扣积分生成", "suno-music-button is-primary");
    const no = button("取消");
    yes.dataset.confirmRole = "yes";
    no.dataset.confirmRole = "cancel";
    yes.addEventListener("click", confirmGenerate);
    no.addEventListener("click", () => {
      st.confirmOpen = false;
      box.hidden = true;
      panel.confirm?.focus?.();
    });
    actions.append(yes, no);
    box.replaceChildren(...lines.map(line => el("p", line)), actions);
    box.hidden = false;
    const focusTarget = role
      ? box.querySelector(`[data-confirm-role="${role}"]`)
      : (opening ? no : null);
    focusTarget?.focus?.();
  }

  function renderReadback() {
    if (!panel) return;
    const trial = st.trial;
    if (!trial) {
      panel.readbackHead.textContent = "还没有试填结果。回到「想法与方案」确认方案后，点底部「试填并回读」。";
      panel.readback.replaceChildren();
      return;
    }
    const stale = trial.rev !== st.editRev ? "（方案已改动，需重新试填）" : "";
    panel.readbackHead.textContent = `回读 ${trial.matched}/${trial.applicable} 项一致${stale}`;
    panel.readback.replaceChildren(...trial.diffs.map(diff => {
      const row = el("li", "", `suno-music-diff-row ${diff.matched ? "is-ok" : "is-mismatch"}`);
      const wrong = ["mismatch", "empty", "truncated-to-maxlength"].includes(diff.reason);
      const mark = diff.matched ? "✓" : wrong ? "⚠" : "✗";
      const detail = diff.matched ? "" : ` — ${REASONS[diff.reason] || "未能核对"}${wrong ? `；页面：${showValue(diff.actual)}` : ""}`;
      row.append(el("span", mark), el("span", `${FIELD_LABELS[diff.key] || diff.key}${detail}`));
      return row;
    }));
  }

  function trackCard(clip) {
    const item = el("li", "", "suno-music-track");
    if (st.newIds.has(clip.id)) item.dataset.new = "1";
    const body = el("div");
    const [label, tone] = CLIP_STATES[clip.status] || CLIP_STATES.unknown;
    const head = el("div");
    head.append(el("h3", clip.title || "未命名"), el("span", label, `suno-music-state ${tone}`));
    const meta = el("p", [st.newIds.has(clip.id) && "本次", clip.duration].filter(Boolean).join(" · "));
    const actions = el("div", "", "suno-music-track-actions");
    const songUrl = canonicalSongUrl(clip.id);
    if (songUrl) {
      const open = el("a", "打开", "suno-music-button");
      open.href = songUrl;
      open.target = "_blank";
      open.rel = "noopener noreferrer";
      actions.append(open);
    }
    const saved = st.clipBriefs.get(String(clip.id || "").toLowerCase()) || null;
    const style = button("复制提示词");
    const lyrics = button("复制歌词");
    const promptText = saved ? (saved.stylePrompt || saved.songDescription || "") : (st.brief.stylePrompt || st.brief.songDescription || "");
    const lyricsText = saved ? (saved.lyrics || "") : (st.brief.lyrics || "");
    if (!saved) {
      const note = "没有这首的历史方案，复制的是当前方案";
      style.title = note;
      lyrics.title = note;
    }
    style.addEventListener("click", () => void copy(promptText, "提示词", style));
    lyrics.addEventListener("click", () => void copy(lyricsText, "歌词", lyrics));
    actions.append(style, lyrics);
    if (isSafeHttpsUrl(clip.audioUrl) && String(clip.audioUrl).startsWith("https:")) {
      const save = button("下载音频");
      save.addEventListener("click", async () => {
        save.disabled = true;
        try {
          const res = await rt.downloadSunoTrack(clip);
          setStatus(res.ok ? `已开始下载 ${res.filename}` : res.error || "下载失败。", !res.ok);
        } finally {
          save.disabled = false;
        }
      });
      actions.append(save);
    }
    body.append(head, meta, actions);
    item.append(el("div", "", "suno-music-cover"), body);
    return item;
  }

  function renderTracks() {
    if (!panel) return;
    const ordered = [...st.clips.filter(c => st.newIds.has(c.id)), ...st.clips.filter(c => !st.newIds.has(c.id))];
    const shown = st.showAll ? ordered : ordered.slice(0, VISIBLE_CLIPS);
    panel.tracks.replaceChildren(...shown.map(trackCard));
    panel.tracksEmpty.hidden = ordered.length > 0;
    panel.more.hidden = st.showAll || ordered.length <= VISIBLE_CLIPS;
  }

  function renderAll() {
    syncStep();
    renderCounts();
    renderPlanCard();
    renderReadback();
    renderTracks();
    renderGate();
  }

  // —— 构建 ——

  function build() {
    const css = el("link");
    css.rel = "stylesheet";
    css.href = new URL("./panel.css", import.meta.url).href;
    document.head.append(css);

    const dialog = el("dialog", "", "suno-music-dialog");
    dialog.id = "suno-music-dialog";
    dialog.setAttribute("aria-labelledby", "suno-music-title");

    const back = button("", "icon-btn");
    back.setAttribute("aria-label", "返回工作流");
    back.title = "返回工作流";
    const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
    svg.setAttribute("class", "ico");
    svg.setAttribute("aria-hidden", "true");
    const use = document.createElementNS("http://www.w3.org/2000/svg", "use");
    use.setAttribute("href", "#i-back");
    svg.append(use);
    back.append(svg);
    const title = el("h2", "AI 作曲 · Suno");
    title.id = "suno-music-title";
    const close = button("×", "icon-btn");
    close.setAttribute("aria-label", "关闭");
    close.title = "关闭";
    const heading = el("header", "", "suno-music-heading");
    heading.append(back, title, close);

    const bar = el("div", "", "suno-music-statusbar");
    bar.setAttribute("aria-label", "Suno 状态");
    const alert = el("p", "", "suno-music-alert");
    alert.setAttribute("role", "alert");
    alert.hidden = true;

    const steps = el("nav", "", "suno-music-steps");
    steps.setAttribute("aria-label", "步骤");
    const stepButtons = ["① 想法与方案", "② 试填与生成"].map((text, index) => {
      const node = button(text, "suno-music-step");
      node.addEventListener("click", () => { st.step = index + 1; syncStep(); });
      return node;
    });
    steps.append(...stepButtons);

    // 步骤 1
    const prompt = el("textarea");
    prompt.rows = 3;
    prompt.placeholder = "一句话描述想要的歌（Cmd/Ctrl+Enter 生成方案）";
    const promptField = field("一句话想法", prompt);
    const web = el("input");
    const webField = flag("用当前网页作灵感", web);
    const chips = SUNO_PRESETS.map(preset => {
      const node = button(`${preset.emoji} ${preset.label}`, "suno-music-chip");
      node.dataset.preset = preset.id;
      node.setAttribute("aria-pressed", "false");
      node.addEventListener("click", () => applyPreset(preset.id));
      return node;
    });
    const chipRow = el("div", "", "suno-music-chips");
    chipRow.append(...chips);
    const plan = button("AI 生成词曲方案", "suno-music-button is-accent");
    const stop = button("停止");
    const clear = button("清空");
    const planRow = el("div", "", "suno-music-chips");
    planRow.append(plan, stop, clear);
    const card = el("div", "", "suno-music-card");
    card.hidden = true;

    const modeSeg = el("div", "", "suno-music-mode-seg");
    modeSeg.setAttribute("role", "group");
    modeSeg.setAttribute("aria-label", "创作模式");
    const modeButtons = [["custom", "自定义"], ["simple", "简单"]].map(([mode, text]) => {
      const node = button(text);
      node.dataset.mode = mode;
      node.addEventListener("click", () => {
        if (st.brief.mode === mode) return;
        st.brief.mode = mode;
        markEdited();
        syncForm();
      });
      return node;
    });
    modeSeg.append(...modeButtons);

    const inputs = {
      instrumental: el("input"), title: el("input"), stylePrompt: el("textarea"), excludeStyles: el("input"),
      lyrics: el("textarea", "", "suno-music-lyrics"), songDescription: el("textarea"), vocalGender: el("select"),
      weirdness: el("input"), styleInfluence: el("input"), modelHint: el("input"),
    };
    inputs.stylePrompt.rows = 3;
    inputs.songDescription.rows = 4;
    for (const [value, text] of [["", "自动"], ["male", "男声"], ["female", "女声"]]) {
      const option = el("option", text);
      option.value = value;
      inputs.vocalGender.append(option);
    }
    for (const key of ["weirdness", "styleInfluence"]) {
      Object.assign(inputs[key], { type: "number", min: "0", max: "100", step: "1", placeholder: "不设置" });
    }
    inputs.modelHint.placeholder = "如 v4.5，留空用页面当前模型";

    const fieldNodes = {};
    const counts = {};
    const make = (key, label) => {
      const made = field(label, inputs[key], true);
      fieldNodes[key] = made.root;
      counts[key] = made.count;
      return made.root;
    };
    const instrumentalField = flag("纯音乐", inputs.instrumental);
    const lyricField = make("lyrics", "歌词");
    const lyricTools = el("div", "", "suno-music-chips");
    for (const tag of LYRICS_METATAGS) {
      const node = button(tag, "suno-music-chip is-tag");
      node.addEventListener("click", () => insertTag(tag));
      lyricTools.append(node);
    }
    const tidy = button("整理歌词");
    tidy.addEventListener("click", tidyLyrics);
    lyricTools.append(tidy);

    const advanced = el("details", "", "suno-music-advanced");
    const advancedBody = el("div");
    advancedBody.append(
      field("人声", inputs.vocalGender).root, field("怪诞度（0-100）", inputs.weirdness).root,
      field("风格影响力（0-100）", inputs.styleInfluence).root, field("模型", inputs.modelHint).root,
    );
    advanced.append(el("summary", "高级选项"), advancedBody);

    const stepOne = el("section");
    stepOne.append(
      promptField.root, webField, chipRow, planRow, card, modeSeg, instrumentalField,
      make("title", "标题"), make("stylePrompt", "风格（Styles）"), make("excludeStyles", "排除风格"),
      lyricField, lyricTools, make("songDescription", "歌曲描述"), advanced,
    );
    stepOne.style.gap = "10px";

    // 步骤 2
    const readbackHead = el("strong");
    const readback = el("ul", "", "suno-music-readback");
    const tracks = el("ul", "", "suno-music-tracks");
    const tracksEmpty = el("p", "还没有作品。点「确认生成」后新作品会出现在这里。");
    const more = button("展开更多作品");
    more.addEventListener("click", () => { st.showAll = true; renderTracks(); });
    const stepTwo = el("section");
    stepTwo.style.gap = "10px";
    stepTwo.append(readbackHead, readback, el("strong", "作品"), tracks, tracksEmpty, more);

    const body = el("div", "", "suno-music-body");
    body.append(stepOne, stepTwo);

    // 页脚
    const open = button("打开 Suno");
    const inspectBtn = button("检测页面");
    const fill = button("试填并回读（不耗积分）", "suno-music-button is-accent");
    const confirm = button("确认生成（约 10 积分）", "suno-music-button is-primary");
    const refresh = button("刷新作品列表");
    const json = button("导出 JSON");
    const markdown = button("导出 Markdown");
    const confirmBox = el("div", "", "suno-music-confirm-box");
    confirmBox.setAttribute("role", "group");
    confirmBox.setAttribute("aria-label", "确认消耗积分");
    confirmBox.hidden = true;
    const hint = el("p", "", "suno-music-status");
    const status = el("p", "", "suno-music-status");
    status.setAttribute("role", "status");
    const rowOne = el("div", "", "suno-music-footer-row");
    rowOne.append(open, inspectBtn, fill);
    const rowTwo = el("div", "", "suno-music-footer-row");
    rowTwo.append(confirm);
    const rowThree = el("div", "", "suno-music-footer-row");
    rowThree.append(refresh, json, markdown);
    const footer = el("footer", "", "suno-music-footer");
    footer.append(confirmBox, hint, status, rowOne, rowTwo, rowThree);

    dialog.append(heading, bar, alert, steps, body, footer);
    document.body.append(dialog);

    panel = {
      dialog, bar, alert, stepButtons, sections: [stepOne, stepTwo], prompt, web, chips, plan, stop, clear, card, modeButtons, inputs,
      fields: fieldNodes, counts, lyricTools, readbackHead, readback, tracks, tracksEmpty, more, open, inspect: inspectBtn, fill,
      confirm, refresh, json, markdown, confirmBox, hint, status,
    };

    const dismiss = () => { cancelWork(); dialog.close(); };
    close.addEventListener("click", dismiss);
    back.addEventListener("click", () => { dismiss(); onBack?.(); });
    dialog.addEventListener("cancel", () => cancelWork());
    dialog.addEventListener("close", () => cancelWork());
    stop.addEventListener("click", () => {
      if (!st.busy) return;
      cancelWork();
      setStatus("已停止。");
      renderGate();
    });
    clear.addEventListener("click", clearAll);
    plan.addEventListener("click", () => void planWithAi());
    prompt.addEventListener("input", () => { st.prompt = prompt.value; st.touched = true; saveDraft(); });
    prompt.addEventListener("keydown", event => {
      if (event.key === "Enter" && (event.metaKey || event.ctrlKey)) {
        event.preventDefault();
        void planWithAi();
      }
    });
    for (const key of ["title", "stylePrompt", "excludeStyles", "lyrics", "songDescription", "modelHint"]) {
      inputs[key].addEventListener("input", () => {
        st.brief[key] = inputs[key].value;
        if (key === "lyrics") st.lastLyrics = inputs[key].value || st.lastLyrics;
        markEdited();
        renderCounts();
      });
    }
    inputs.vocalGender.addEventListener("change", () => { st.brief.vocalGender = inputs.vocalGender.value; markEdited(); });
    for (const key of ["weirdness", "styleInfluence"]) {
      inputs[key].addEventListener("input", () => {
        const raw = inputs[key].value.trim();
        st.brief[key] = raw === "" || !Number.isFinite(Number(raw)) ? null : Math.min(100, Math.max(0, Math.round(Number(raw))));
        markEdited();
      });
    }
    inputs.instrumental.addEventListener("change", () => toggleInstrumental(inputs.instrumental.checked));
    open.addEventListener("click", openSuno);
    inspectBtn.addEventListener("click", checkPage);
    fill.addEventListener("click", trialFill);
    confirm.addEventListener("click", openConfirm);
    refresh.addEventListener("click", refreshClips);
    json.addEventListener("click", () => exportBrief("json"));
    markdown.addEventListener("click", () => exportBrief("markdown"));
    syncForm();
    renderAll();
  }

  async function updateWebToggle() {
    let tab = null;
    try { tab = await getTargetTab?.(); } catch { tab = null; }
    const usable = Boolean(tab) && inspirationOk(tab.url);
    panel.web.disabled = !usable;
    if (!usable) panel.web.checked = false;
    panel.web.title = usable ? "" : "当前页是 Suno 或受限页面，不能作为灵感";
  }

  return async function openSunoMusic(feature) {
    if (feature?.id !== FEATURE_ID) return false;
    if (!panel) build();
    if (!panel.dialog.open) panel.dialog.showModal();
    try {
      await restoreDraft();
      await updateWebToggle();
    } catch { /* 草稿或标签读取失败不影响打开。 */ }
    void backgroundRefresh().catch(() => {});
    return true;
  };
}
