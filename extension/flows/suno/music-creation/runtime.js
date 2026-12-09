/** Bind a Suno create tab, inject page-state, and keep Create behind an explicit confirm. */

import { detectThrottleSignal, getOriginPacer } from "../../../lib/agent/origin-pacer.js";
import { getTabGate } from "../../../lib/agent/tab-gate.js";
import { requireHostUrl } from "../../../lib/optional-permissions.js";
import { normalizeBrief } from "./brief-schema.js";
import { operateSunoCreate } from "./page-state.js";
import { SUNO_CREATE_URL, isSafeHttpsUrl, isSunoCreatePage, isSunoLoginUrl } from "./routes.js";

const TAB_LOAD_MS = 16_000;
const TAB_POLL_MS = 200;
const LOADING_MS = 8_000;
const LOADING_STEP_MS = 250;
const POLL_FIRST_MS = 2_000;
const POLL_NEXT_MS = 5_000;
const POLL_MAX_MS = 300_000;

const LOGIN_ERROR = "请在原来的 Suno 标签登录。PageLens 不会代填账号。";
const NAV_ERROR = "Suno 标签已离开创作页，已停止。";
const CONTROLS_ERROR = "未找到创作控件。请把创作页滚到表单可见后重新检测。";
const BUSY_ERROR = "当前聊天正在使用网页，请等操作结束后重试。";
const MEDIA_ERROR = "同声传译正在使用该标签，已停止页面操作。";
const OWNED_ERROR = "该标签正被会话占用，已停止。";
const CONFIRM_ERROR = "需要明确确认消耗积分后才能生成。";
const RECEIPT_ERROR = "回读已失效或与当前方案不一致，请重新试填。";
const TIMEOUT_ERROR = "生成超时，已保留已看到的作品。";
const CLOSED_ERROR = "Suno 标签已关闭，请重试。";
const UNSAFE_ERROR = "音频地址不是安全的 https 链接。";

const DOCUMENT_ERROR = "页面已刷新或离开，请重新试填并回读。";
const UNKNOWN_SUBMIT_ERROR = "已发出生成指令但结果待核对，请先点「刷新作品列表」确认，避免重复扣积分。";
const GENERATION_FAILED_ERROR = "本次生成失败，请查看作品状态或积分余额。";
const HARD_STOP = new Set(["CAPTCHA_REQUIRED", "LOGIN_REQUIRED", "CREDITS_INSUFFICIENT", "TAB_NAVIGATED"]);
const POLL_STOP = new Set([
  "CAPTCHA_REQUIRED", "LOGIN_REQUIRED", "TAB_NAVIGATED", "CREDITS_INSUFFICIENT",
  "TAB_CLOSED", "DOCUMENT_CHANGED", "HOST_PERMISSION", "COST_CHANGED", "SUBMIT_OUTCOME_UNKNOWN",
]);
const confirming = new Set();
const consumedReceipts = new Set();
let receiptSeq = 0;

function pick(deps, key, fallback) {
  if (deps && Object.prototype.hasOwnProperty.call(deps, key)) return deps[key];
  return typeof fallback === "function" ? fallback() : fallback;
}

function chromeApi(deps) {
  return pick(deps, "chrome", () => globalThis.chrome);
}

function pacerApi(deps) {
  return pick(deps, "originPacer", () => getOriginPacer());
}

function gateApi(deps) {
  return pick(deps, "tabGate", () => getTabGate());
}

function clock(deps) {
  const now = deps?.now;
  return typeof now === "function" ? now : () => Date.now();
}

function abortError(signal) {
  if (signal?.reason instanceof Error && signal.reason.name === "AbortError") return signal.reason;
  const err = new Error("The operation was aborted");
  err.name = "AbortError";
  return err;
}

function isAbort(err, signal) {
  if (signal?.aborted) return true;
  return err?.name === "AbortError" || err?.code === 20 || err?.code === "ABORT_ERR";
}

function throwIfAborted(signal) {
  if (signal?.aborted) throw abortError(signal);
}

async function pause(deps, ms, signal) {
  throwIfAborted(signal);
  const sleep = deps?.sleep;
  if (typeof sleep === "function") return sleep(ms, signal);
  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(abortError(signal));
    };
    if (signal?.aborted) {
      onAbort();
      return;
    }
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

function signalOf(...bags) {
  for (const bag of bags) {
    if (bag?.signal) return bag.signal;
  }
  return null;
}

function busyFn(opts, deps) {
  return opts?.isAgentBusy || deps?.isAgentBusy || null;
}

function mediaFn(opts, deps) {
  return opts?.isMediaLive || deps?.isMediaLive || null;
}

function mediaLive(media, tabs = []) {
  if (typeof media !== "function") return false;
  if (media.length === 0) {
    try {
      if (media() === true) return true;
    } catch {
      // A zero-arg guard can still throw when no player is attached.
    }
  }
  return tabs.some(tab => {
    try { return media(tab?.id) === true; } catch { return false; }
  });
}

function fail(code, error, extra = {}) {
  return {
    ok: false,
    code,
    error,
    clips: [],
    ...extra,
    createClicked: extra.createClicked === true,
  };
}

function sunoHost(url) {
  try {
    const host = new URL(url).hostname.toLowerCase();
    return host === "suno.com" || host.endsWith(".suno.com");
  } catch {
    return false;
  }
}

function paceSignal(result) {
  if (!result || result.ok) return null;
  if (result.code === "CAPTCHA_REQUIRED" || result.captcha?.detected) {
    return { kind: "captcha", code: "CAPTCHA_REQUIRED", reason: "站点要求人工安全验证" };
  }
  if (result.code === "LOGIN_REQUIRED") {
    return { kind: "login", code: "LOGIN_REQUIRED", reason: "站点登录态失效，需要人工重新登录" };
  }
  const detected = detectThrottleSignal(`${result.error || ""}\n${result.code || ""}`);
  return detected?.kind === "throttle" ? detected : null;
}

async function noteSignal(deps, url, result) {
  const signal = paceSignal(result);
  const pacer = pacerApi(deps);
  if (!signal || !sunoHost(url) || typeof pacer?.recordSignal !== "function") return;
  try {
    await pacer.recordSignal(url, signal);
  } catch {
    // A bookkeeping failure must not turn into another page action.
  }
}

function guardTarget(target, opts, deps) {
  if (busyFn(opts, deps)?.()) return fail("AGENT_BUSY", BUSY_ERROR);
  const tabId = target?.tabId;
  const live = mediaFn(opts, deps);
  if (tabId != null && live?.(tabId)) return fail("MEDIA_LIVE", MEDIA_ERROR, { tabId });
  const owner = tabId != null ? gateApi(deps)?.getTabOwner?.(tabId) : null;
  if (owner?.sessionId) return fail("TAB_OWNED", OWNED_ERROR, { tabId, owner });
  return null;
}

async function hostGate(url, tabId, opts, deps) {
  const requireHost = pick(deps, "requireHostUrl", () => requireHostUrl);
  if (typeof requireHost !== "function") return "";
  const denied = await requireHost(url, {
    tabId,
    userGesture: opts?.userGesture !== false,
  });
  return denied || "";
}

function blankUrl(url) {
  return !url || url === "about:blank" || url === "chrome://newtab/" || url === "chrome://new-tab-page/";
}

async function readTab(chrome, tabId, signal) {
  throwIfAborted(signal);
  if (!Number.isInteger(tabId)) return fail("TAB_REQUIRED", "请先打开 Suno 创作页。");
  let tab = null;
  try {
    tab = await chrome.tabs.get(tabId);
  } catch (err) {
    if (isAbort(err, signal)) throw err?.name === "AbortError" ? err : abortError(signal);
    return fail("TAB_CLOSED", CLOSED_ERROR, { tabId });
  }
  throwIfAborted(signal);
  if (!tab || tab.id !== tabId) return fail("TAB_CLOSED", CLOSED_ERROR, { tabId });
  return { ok: true, tab };
}

function classifyTab(tab) {
  if (isSunoLoginUrl(tab?.url)) return fail("LOGIN_REQUIRED", LOGIN_ERROR, { url: tab.url, tabId: tab.id, page: "login" });
  if (!isSunoCreatePage(tab?.url)) return fail("TAB_NAVIGATED", NAV_ERROR, { url: tab?.url || "", tabId: tab?.id, page: "other" });
  return null;
}

function classifyScriptError(err) {
  const code = String(err?.code || "");
  if (POLL_STOP.has(code) && code !== "SUBMIT_OUTCOME_UNKNOWN") return code;
  const message = String(err?.message || "");
  if (/No tab with id|The tab was closed|Tab not found/i.test(message)) return "TAB_CLOSED";
  if (/Cannot access contents|host permission|Missing host permission|Extension manifest must request permission/i.test(message)) return "HOST_PERMISSION";
  if (/No frame with id|document with id|frame was removed|Frame with ID/i.test(message)) return "DOCUMENT_CHANGED";
  return "";
}

function stopError(code) {
  if (code === "TAB_CLOSED") return CLOSED_ERROR;
  if (code === "DOCUMENT_CHANGED" || code === "TAB_NAVIGATED") return DOCUMENT_ERROR;
  if (code === "HOST_PERMISSION") return "没有访问该 Suno 页面的权限，已停止。";
  if (code === "COST_CHANGED") return "积分金额已变化，请重新试填并确认后再生成。";
  return "Suno 页面操作已停止。";
}

function staleDocument(result = {}) {
  return {
    ok: false,
    code: "TAB_NAVIGATED",
    error: DOCUMENT_ERROR,
    createClicked: false,
    clips: [],
    tabId: result.tabId ?? null,
    url: result.url || "",
    documentId: null,
  };
}

function unknownSubmit(extra = {}) {
  return {
    ok: false,
    code: "SUBMIT_OUTCOME_UNKNOWN",
    error: UNKNOWN_SUBMIT_ERROR,
    uncertain: true,
    clips: Array.isArray(extra.clips) ? extra.clips : [],
    tabId: extra.tabId ?? null,
    url: extra.url || "",
    documentId: extra.documentId || null,
    createClicked: null,
    inspect: extra.inspect,
    readback: extra.readback,
    snapshot: extra.snapshot,
    submit: extra.submit,
  };
}

async function execute(chrome, target, payload, signal) {
  throwIfAborted(signal);
  const locator = target.documentId ? { documentIds: [target.documentId] } : { frameIds: [0] };
  const response = await chrome.scripting.executeScript({
    target: { tabId: target.tabId, ...locator },
    world: "MAIN",
    func: operateSunoCreate,
    args: [payload],
  });
  throwIfAborted(signal);
  const injected = Array.isArray(response) ? response[0] : response;
  if (!injected || injected.frameId !== 0 || !injected.documentId || injected.result == null) {
    return { navigated: true };
  }
  if (target.documentId && injected.documentId !== target.documentId) return { navigated: true };
  return { navigated: false, documentId: injected.documentId, result: injected.result };
}

function payloadFor(action, fields) {
  const payload = { action, expectedUrl: fields.expectedUrl };
  if (fields.brief) payload.brief = normalizeBrief(fields.brief).brief;
  if (Array.isArray(fields.snapshotIds)) payload.snapshotIds = fields.snapshotIds.map(id => String(id));
  if (fields.confirmConsumeCredits === true) payload.confirmConsumeCredits = true;
  const cost = Number(fields.expectedCost);
  if (Number.isFinite(cost)) payload.expectedCost = cost;
  return payload;
}

async function paced(deps, url, signal, fn) {
  const pacer = pacerApi(deps);
  if (typeof pacer?.run !== "function") return fn();
  return pacer.run(url, fn, { signal });
}

function remember(target, documentId) {
  if (!documentId || !target || typeof target !== "object") return;
  try { target.documentId = documentId; } catch { /* frozen target */ }
}

async function callPage(target, action, fields, opts, deps) {
  const signal = signalOf(opts, target);
  const durable = opts?.durableSubmit === true;
  throwIfAborted(signal);
  const blocked = guardTarget(target, opts, deps);
  if (blocked) return blocked;
  const chrome = chromeApi(deps);
  if (!chrome?.scripting?.executeScript || !chrome?.tabs?.get) {
    return fail("NO_CHROME", "浏览器接口不可用。", { tabId: target.tabId });
  }
  const live = await readTab(chrome, target.tabId, signal);
  if (!live.ok) {
    await noteSignal(deps, live.url, live);
    return live;
  }
  const drifted = classifyTab(live.tab);
  if (drifted) {
    await noteSignal(deps, live.tab.url, drifted);
    return drifted;
  }
  const expectedUrl = fields.expectedUrl || target.url || live.tab.url;
  if (expectedUrl && live.tab.url !== expectedUrl) {
    const moved = fail("TAB_NAVIGATED", NAV_ERROR, { url: live.tab.url, tabId: live.tab.id });
    await noteSignal(deps, live.tab.url, moved);
    return moved;
  }
  const pinnedDocument = target.documentId || "";
  let phase = "queued";
  let outcome;
  try {
    outcome = await paced(deps, live.tab.url, signal, () => {
      const again = guardTarget(target, opts, deps);
      if (again) return { blocked: again };
      phase = "inject";
      if (typeof opts?.beforeInject === "function") opts.beforeInject();
      return execute(
        chrome,
        target,
        payloadFor(action, { ...fields, expectedUrl }),
        durable ? null : signal,
      );
    });
  } catch (err) {
    if (durable && phase === "inject") return { unknown: true, url: live.tab.url, tabId: live.tab.id };
    if (isAbort(err, signal)) throw err?.name === "AbortError" ? err : abortError(signal);
    const classified = classifyScriptError(err);
    if (classified) {
      const stopped = fail(classified, stopError(classified), {
        url: live.tab.url,
        tabId: live.tab.id,
        createClicked: false,
      });
      if (classified === "DOCUMENT_CHANGED") {
        remember(target, null);
        try { target.documentId = null; } catch { /* frozen */ }
      }
      return stopped;
    }
    return fail(err?.code || "ORIGIN_PACER", err?.message || "Suno 请求被节奏控制拦住。", {
      url: live.tab.url,
      tabId: live.tab.id,
    });
  }
  if (outcome?.blocked) return outcome.blocked;
  if (outcome?.unknown) return outcome;
  if (outcome.navigated) {
    const moved = fail("TAB_NAVIGATED", pinnedDocument ? DOCUMENT_ERROR : NAV_ERROR, {
      url: live.tab.url,
      tabId: live.tab.id,
      documentId: null,
    });
    remember(target, null);
    try { target.documentId = null; } catch { /* frozen */ }
    return moved;
  }
  remember(target, outcome.documentId);
  const result = {
    ...outcome.result,
    tabId: live.tab.id,
    windowId: live.tab.windowId,
    documentId: outcome.documentId,
    url: outcome.result.url || live.tab.url,
    createClicked: outcome.result.createClicked === true,
  };
  await noteSignal(deps, result.url, result);
  return result;
}

function terminalClip(clip) {
  return clip?.status === "ready" || clip?.status === "error";
}

function mergeClips(current, incoming) {
  const map = new Map();
  for (const clip of [...(current || []), ...(incoming || [])]) {
    if (!clip?.id) continue;
    map.set(String(clip.id).toLowerCase(), { ...map.get(String(clip.id).toLowerCase()), ...clip });
  }
  return [...map.values()];
}

function freshClips(clips, known) {
  return (clips || []).filter(clip => clip?.id && !known.has(String(clip.id).toLowerCase()));
}

export function briefFingerprint(brief) {
  const normalized = normalizeBrief(brief).brief;
  const ordered = {};
  for (const key of Object.keys(normalized).sort()) ordered[key] = normalized[key];
  return JSON.stringify(ordered);
}

function receiptCost(result) {
  const raw = result?.credits?.cost ?? result?.expectedCost;
  if (raw == null || raw === "") return null;
  const cost = Number(raw);
  return Number.isFinite(cost) ? cost : null;
}

function receiptOf(result, brief) {
  if (!result?.ok || result.createClicked === true) return null;
  if (!(result.applicable > 0) || result.matched !== result.applicable) return null;
  receiptSeq += 1;
  const fingerprint = briefFingerprint(brief);
  return {
    ok: true,
    receiptId: `suno-receipt-${receiptSeq}`,
    tabId: result.tabId ?? null,
    url: result.url || "",
    documentId: result.documentId || null,
    matched: result.matched,
    applicable: result.applicable,
    fingerprint,
    briefFingerprint: fingerprint,
    expectedCost: receiptCost(result),
    createClicked: false,
  };
}

function acceptReceipt(receipt, target, brief) {
  const card = receipt?.receipt?.fingerprint || receipt?.receipt?.briefFingerprint ? receipt.receipt : receipt;
  if (!card || card.ok === false || card.createClicked === true) return null;
  const matched = card.matched ?? receipt?.matched;
  const applicable = card.applicable ?? receipt?.applicable;
  if (!(applicable > 0) || matched !== applicable) return null;
  const fingerprint = card.briefFingerprint || card.fingerprint || card.briefHash || card.hash;
  if (typeof fingerprint === "string") {
    if (fingerprint !== briefFingerprint(brief)) return null;
  } else if (card.brief) {
    if (briefFingerprint(card.brief) !== briefFingerprint(brief)) return null;
  } else {
    return null;
  }
  if (card.tabId != null && target.tabId != null && card.tabId !== target.tabId) return null;
  if (card.url && target.url && card.url !== target.url) return null;
  if (card.documentId && target.documentId && card.documentId !== target.documentId) return null;
  if (card.url && !isSunoCreatePage(card.url)) return null;
  const cost = receiptCost(card);
  return { ...card, expectedCost: cost ?? receiptCost(receipt) };
}

function consumeReceipt(receipt) {
  if (!receipt?.receiptId) return;
  consumedReceipts.add(receipt.receiptId);
  while (consumedReceipts.size > 50) consumedReceipts.delete(consumedReceipts.values().next().value);
}

function releaseReceipt(receipt) {
  if (receipt?.receiptId) consumedReceipts.delete(receipt.receiptId);
}

function pageLeft(result) {
  return result?.code === "TAB_NAVIGATED" || result?.code === "DOCUMENT_CHANGED";
}

async function queryWindowTabs(chrome, windowId) {
  const scoped = { url: ["https://suno.com/create*", "https://www.suno.com/create*"] };
  const broad = {};
  if (windowId != null) {
    scoped.windowId = windowId;
    broad.windowId = windowId;
  }
  const lists = [];
  try { lists.push(await chrome.tabs.query(scoped)); } catch { /* mock without url patterns */ }
  try { lists.push(await chrome.tabs.query(broad)); } catch { /* tabs permission unavailable */ }
  const seen = new Set();
  const tabs = [];
  for (const list of lists) {
    for (const tab of list || []) {
      if (!tab || seen.has(tab.id)) continue;
      seen.add(tab.id);
      tabs.push(tab);
    }
  }
  return tabs;
}

/**
 * Reuse a create tab in the window, or open https://suno.com/create and wait up to 16s.
 * Abort, close, and navigation leave the function without a half-open write.
 */
export async function openSunoCreateTab({ active = true, windowId, signal, isAgentBusy, isMediaLive, userGesture } = {}, deps = {}) {
  const opts = { signal, isAgentBusy, isMediaLive, userGesture };
  throwIfAborted(signal);
  if (busyFn(opts, deps)?.()) return fail("AGENT_BUSY", BUSY_ERROR);
  const chrome = chromeApi(deps);
  if (!chrome?.tabs?.create || !chrome?.tabs?.get || !chrome?.tabs?.query) {
    return fail("NO_CHROME", "浏览器接口不可用。");
  }
  const denied = await hostGate(SUNO_CREATE_URL, undefined, opts, deps);
  if (denied) return fail("HOST_PERMISSION", denied);
  const windowTabs = await queryWindowTabs(chrome, windowId);
  const media = mediaFn(opts, deps);
  const quiet = !mediaLive(media, windowTabs);
  const reusable = windowTabs.find(tab =>
    (isSunoCreatePage(tab.url) || isSunoCreatePage(tab.pendingUrl)) && media?.(tab.id) !== true);
  let created = false;
  let tab = reusable || null;
  if (!tab) {
    tab = await chrome.tabs.create({
      url: SUNO_CREATE_URL,
      active: Boolean(active) && quiet,
      ...(windowId != null ? { windowId } : {}),
    });
    created = true;
  } else if (active && quiet && tab.active !== true && chrome.tabs.update) {
    tab = await chrome.tabs.update(tab.id, { active: true }) || tab;
  }
  if (!Number.isInteger(tab?.id)) return fail("TAB_CLOSED", CLOSED_ERROR);
  const now = clock(deps);
  const started = now();
  let spent = 0;
  while (spent <= TAB_LOAD_MS && now() - started <= TAB_LOAD_MS) {
    throwIfAborted(signal);
    const current = await readTab(chrome, tab.id, signal);
    if (!current.ok) return current;
    const url = current.tab.url || current.tab.pendingUrl || "";
    if (isSunoLoginUrl(url)) {
      const login = fail("LOGIN_REQUIRED", LOGIN_ERROR, { url, tabId: current.tab.id, page: "login" });
      await noteSignal(deps, url, login);
      return login;
    }
    const settled = current.tab.status === "complete" || current.tab.status == null;
    if (settled && isSunoCreatePage(url)) {
      return {
        ok: true,
        code: "OK",
        error: "",
        tab: current.tab,
        tabId: current.tab.id,
        windowId: current.tab.windowId,
        url,
        created,
        reused: !created,
        createClicked: false,
      };
    }
    if (settled && !blankUrl(url) && !isSunoCreatePage(url)) {
      return fail("TAB_NAVIGATED", NAV_ERROR, { url, tabId: current.tab.id });
    }
    if (spent >= TAB_LOAD_MS || now() - started >= TAB_LOAD_MS) break;
    const step = Math.min(TAB_POLL_MS, TAB_LOAD_MS - spent);
    await pause(deps, step, signal);
    spent += step;
  }
  return fail("TAB_TIMEOUT", "Suno 页面加载超时，请检查登录状态或页面访问权限后重试。", { tabId: tab.id });
}

export async function inspectSunoPage(target, opts = {}, deps = {}) {
  const signal = signalOf(opts, target);
  throwIfAborted(signal);
  const bound = target && typeof target === "object" ? target : {};
  if (!Number.isInteger(bound.tabId) && Number.isInteger(bound.id)) bound.tabId = bound.id;
  const blocked = guardTarget(bound, opts, deps);
  if (blocked) return blocked;
  const chrome = chromeApi(deps);
  if (!chrome?.tabs?.get || !chrome?.scripting?.executeScript) return fail("NO_CHROME", "浏览器接口不可用。");
  const live = await readTab(chrome, bound.tabId, signal);
  if (!live.ok) return live;
  const denied = await hostGate(live.tab.url || SUNO_CREATE_URL, live.tab.id, opts, deps);
  if (denied) return fail("HOST_PERMISSION", denied, { tabId: live.tab.id, url: live.tab.url || "" });
  const drifted = classifyTab(live.tab);
  if (drifted) {
    await noteSignal(deps, live.tab.url, drifted);
    return { ...drifted, windowId: live.tab.windowId };
  }
  bound.url = live.tab.url;
  const now = clock(deps);
  const started = now();
  let spent = 0;
  let last = null;
  while (spent <= LOADING_MS && now() - started <= LOADING_MS) {
    last = await callPage(bound, "inspect", { expectedUrl: bound.url }, opts, deps);
    if (last.code !== "loading") return last;
    if (spent >= LOADING_MS || now() - started >= LOADING_MS) break;
    const step = Math.min(LOADING_STEP_MS, LOADING_MS - spent);
    await pause(deps, step, signal);
    spent += step;
  }
  return {
    ...last,
    ok: false,
    code: "CREATE_CONTROLS_NOT_FOUND",
    error: CONTROLS_ERROR,
    createClicked: false,
  };
}

function trialShape(primary, extra) {
  const readback = extra.readback;
  const diffs = readback?.diffs || extra.fill?.diffs || [];
  return {
    ok: primary?.ok === true && primary?.code === "OK",
    code: primary?.code || "ERROR",
    error: primary?.error || "",
    documentId: primary?.documentId || extra.inspect?.documentId || null,
    tabId: primary?.tabId || extra.inspect?.tabId || null,
    url: primary?.url || extra.inspect?.url || "",
    inspect: extra.inspect,
    fill: extra.fill,
    readback,
    diffs,
    matched: readback?.matched ?? 0,
    applicable: readback?.applicable ?? 0,
    credits: readback?.credits || extra.fill?.credits || extra.inspect?.credits || null,
    model: readback?.model || extra.fill?.model || extra.inspect?.model || "",
    limits: readback?.limits || extra.fill?.limits || extra.inspect?.limits || null,
    createClicked: false,
  };
}

/**
 * inspect → fill → independent readback. Never snapshot, submit, or poll.
 * createClicked is always false.
 */
export async function trialFillSuno(target, brief, opts = {}, deps = {}) {
  const signal = signalOf(opts, target);
  throwIfAborted(signal);
  const seed = { ...(target || {}) };
  if (!Number.isInteger(seed.tabId) && Number.isInteger(seed.id)) seed.tabId = seed.id;
  if (!Number.isInteger(seed.tabId)) {
    const opened = await openSunoCreateTab({
      active: false,
      windowId: seed.windowId,
      signal,
      isAgentBusy: busyFn(opts, deps) || undefined,
      isMediaLive: mediaFn(opts, deps) || undefined,
      userGesture: opts.userGesture,
    }, deps);
    if (!opened.ok) return { ...opened, inspect: null, fill: null, readback: null, createClicked: false };
    seed.tabId = opened.tabId;
    seed.windowId = opened.windowId;
    seed.url = opened.url;
    seed.documentId = null;
  }
  const inspect = await inspectSunoPage(seed, opts, deps);
  if (!inspect.ok) return trialShape(inspect, { inspect, fill: null, readback: null });
  const fill = await callPage(seed, "fill", { expectedUrl: inspect.url || seed.url, brief }, opts, deps);
  if (!fill.ok && fill.code !== "READBACK_MISMATCH") {
    return trialShape(fill, { inspect, fill, readback: null });
  }
  const readback = await callPage(seed, "readback", { expectedUrl: inspect.url || seed.url, brief }, opts, deps);
  const shaped = trialShape(readback, { inspect, fill, readback });
  shaped.ok = readback.ok === true
    && readback.matched === readback.applicable
    && readback.applicable > 0
    && readback.createClicked !== true;
  shaped.code = shaped.ok ? "OK" : (readback.code && readback.code !== "OK" ? readback.code : "READBACK_MISMATCH");
  if (shaped.ok) {
    shaped.receipt = receiptOf(shaped, brief);
    shaped.fingerprint = shaped.receipt.fingerprint;
    shaped.receiptId = shaped.receipt.receiptId;
  }
  return shaped;
}

function allTerminal(clips) {
  return clips.length > 0 && clips.every(terminalClip);
}

function allErrored(clips) {
  return allTerminal(clips) && clips.every(clip => clip.status === "error");
}

function generationResult(clips, frame, failed) {
  if (failed) {
    return {
      ok: false,
      code: "GENERATION_FAILED",
      error: GENERATION_FAILED_ERROR,
      clips,
      createClicked: true,
      poll: frame,
      tabId: frame?.tabId,
      url: frame?.url,
      documentId: frame?.documentId,
      credits: frame?.credits,
      model: frame?.model,
    };
  }
  return {
    ok: true,
    code: "OK",
    error: "",
    clips,
    createClicked: true,
    poll: frame,
    tabId: frame?.tabId,
    url: frame?.url,
    documentId: frame?.documentId,
    credits: frame?.credits,
    model: frame?.model,
  };
}

async function pollGeneration(bound, knownIds, opts, deps, seen) {
  const signal = signalOf(opts, bound);
  const now = clock(deps);
  const started = now();
  let spent = 0;
  let waitMs = POLL_FIRST_MS;
  let clips = seen;
  let last = null;
  let heldSingleError = allErrored(seen) && seen.length === 1;
  while (spent < POLL_MAX_MS && now() - started < POLL_MAX_MS) {
    await pause(deps, waitMs, signal);
    spent += waitMs;
    waitMs = POLL_NEXT_MS;
    const frame = await callPage(bound, "poll", { expectedUrl: bound.url, snapshotIds: [...knownIds] }, opts, deps);
    last = frame;
    if (POLL_STOP.has(frame.code) || HARD_STOP.has(frame.code)) {
      return {
        ...frame,
        ok: false,
        clips: mergeClips(clips, freshClips(frame.clips, knownIds)),
        createClicked: true,
        poll: frame,
      };
    }
    clips = mergeClips(clips, freshClips(frame.clips, knownIds));
    if (!allTerminal(clips)) continue;
    if (allErrored(clips) && clips.length === 1 && !heldSingleError) {
      heldSingleError = true;
      continue;
    }
    return generationResult(clips, frame, allErrored(clips));
  }
  return {
    ok: false,
    code: "GENERATION_TIMEOUT",
    error: TIMEOUT_ERROR,
    clips,
    createClicked: true,
    poll: last,
    tabId: bound.tabId,
    url: bound.url,
    documentId: bound.documentId || null,
  };
}

/**
 * Requires confirmConsumeCredits and a still-matching full readback receipt.
 * Clicks Create at most once, then polls. Captcha, login, navigation, and abort stop the poll.
 */
export async function confirmGenerateSuno(target, brief, opts = {}, deps = {}) {
  const signal = signalOf(opts, target);
  throwIfAborted(signal);
  if (opts?.confirmConsumeCredits !== true) return fail("CONFIRM_REQUIRED", CONFIRM_ERROR);
  const seed = { ...(target || {}) };
  if (!Number.isInteger(seed.tabId) && Number.isInteger(seed.id)) seed.tabId = seed.id;
  const receipt = acceptReceipt(opts?.receipt, seed, brief);
  if (!receipt) return fail("RECEIPT_STALE", RECEIPT_ERROR, { tabId: seed.tabId ?? null });
  if (receipt.receiptId && consumedReceipts.has(receipt.receiptId)) {
    return fail("ALREADY_SUBMITTED", "这次回读已经用于生成，请重新试填后再确认。", { tabId: seed.tabId });
  }
  const lock = seed.tabId ?? receipt.tabId ?? "suno";
  if (confirming.has(lock)) return fail("ALREADY_CONFIRMING", "正在确认生成，请勿重复点击。", { tabId: seed.tabId ?? null });
  if (receipt.documentId) seed.documentId = receipt.documentId;
  if (receipt.url) seed.url = receipt.url;
  confirming.add(lock);
  try {
    const inspect = await inspectSunoPage(seed, opts, deps);
    if (pageLeft(inspect)) return { ...staleDocument(inspect), inspect };
    if (!inspect.ok) return { ...inspect, createClicked: false, clips: [], inspect };
    if (receipt.url && inspect.url && inspect.url !== receipt.url) return { ...staleDocument(inspect), inspect };
    if (receipt.documentId && inspect.documentId && inspect.documentId !== receipt.documentId) {
      return { ...staleDocument(inspect), inspect };
    }
    seed.url = receipt.url || inspect.url || seed.url;
    if (receipt.documentId) seed.documentId = receipt.documentId;
    const readback = await callPage(seed, "readback", { expectedUrl: seed.url, brief }, opts, deps);
    if (pageLeft(readback)) return { ...staleDocument(readback), inspect, readback };
    const matched = readback.ok === true && readback.matched === readback.applicable && readback.applicable > 0 && readback.createClicked !== true;
    if (!matched) {
      return {
        ...readback,
        ok: false,
        code: readback.code && readback.code !== "OK" ? readback.code : "READBACK_MISMATCH",
        createClicked: false,
        clips: [],
        inspect,
        readback,
      };
    }
    const snapshot = await callPage(seed, "snapshot", { expectedUrl: seed.url }, opts, deps);
    if (pageLeft(snapshot)) return { ...staleDocument(snapshot), inspect, readback, snapshot };
    if (!snapshot.ok || POLL_STOP.has(snapshot.code)) {
      return { ...snapshot, createClicked: false, clips: snapshot.clips || [], inspect, readback, snapshot };
    }
    const known = new Set((snapshot.snapshotIds || []).map(id => String(id).toLowerCase()));
    const expectedCost = receiptCost(receipt) ?? receiptCost({ expectedCost: opts?.expectedCost });
    let reserved = false;
    let submit;
    try {
      submit = await callPage(seed, "submit", {
        expectedUrl: seed.url,
        brief,
        expectedCost,
        confirmConsumeCredits: true,
        snapshotIds: [...known],
      }, {
        ...opts,
        durableSubmit: true,
        beforeInject() {
          if (typeof opts?.onBeforeSubmit === "function") opts.onBeforeSubmit();
          consumeReceipt(receipt);
          reserved = true;
        },
      }, deps);
    } catch (err) {
      if (reserved) {
        return unknownSubmit({ inspect, readback, snapshot, tabId: seed.tabId, url: seed.url, documentId: seed.documentId || null });
      }
      if (isAbort(err, signal)) throw err?.name === "AbortError" ? err : abortError(signal);
      throw err;
    }
    if (submit?.unknown || submit?.code === "SUBMIT_OUTCOME_UNKNOWN" || submit?.createClicked == null) {
      return unknownSubmit({
        ...submit,
        inspect,
        readback,
        snapshot,
        submit,
        clips: freshClips(submit?.clips, known),
        tabId: seed.tabId,
        url: seed.url,
        documentId: seed.documentId || null,
      });
    }
    const clicked = submit.createClicked === true;
    if (!clicked) releaseReceipt(receipt);
    const earlyClips = freshClips(submit.clips, known);
    if (!clicked || !submit.ok || POLL_STOP.has(submit.code)) {
      return {
        ...submit,
        createClicked: clicked,
        clips: earlyClips,
        inspect,
        readback,
        snapshot,
        submit,
      };
    }
    if (allTerminal(earlyClips) && !(allErrored(earlyClips) && earlyClips.length === 1)) {
      return {
        ...generationResult(earlyClips, submit, allErrored(earlyClips)),
        tabId: seed.tabId,
        url: seed.url,
        documentId: seed.documentId || null,
        inspect,
        readback,
        snapshot,
        submit,
        credits: submit.credits,
        model: submit.model,
      };
    }
    const polled = await pollGeneration(seed, known, opts, deps, earlyClips);
    return { ...polled, inspect, readback, snapshot, submit, createClicked: true };
  } finally {
    confirming.delete(lock);
  }
}

/** Read current workspace clip cards. No fill and no Create. */
export async function refreshSunoClips(target, opts = {}, deps = {}) {
  const signal = signalOf(opts, target);
  throwIfAborted(signal);
  const seed = { ...(target || {}) };
  if (!Number.isInteger(seed.tabId) && Number.isInteger(seed.id)) seed.tabId = seed.id;
  const inspect = await inspectSunoPage(seed, opts, deps);
  if (!inspect.ok) return { ...inspect, createClicked: false, clips: inspect.clips || [] };
  if (inspect.page === "library" || inspect.page === "song") {
    return { ...inspect, createClicked: false, clips: inspect.clips || [] };
  }
  const snapshot = await callPage(seed, "snapshot", { expectedUrl: inspect.url || seed.url }, opts, deps);
  return {
    ...snapshot,
    createClicked: false,
    clips: snapshot.clips || [],
    inspect,
  };
}

function safeFilePart(value, fallback) {
  const cleaned = String(value || "")
    .normalize("NFC")
    .replace(/[\\/:*?"<>|\u0000-\u001f]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  return (cleaned || fallback).slice(0, 80);
}

/** Download one https audio URL. The filename is `suno-<title>-<id6>.mp3`. */
export async function downloadSunoTrack(clip, deps = {}) {
  const url = String(clip?.audioUrl || clip?.audio_url || "");
  if (!isSafeHttpsUrl(url) || url.startsWith("blob:") || url.startsWith("data:")) {
    return fail("UNSAFE_URL", UNSAFE_ERROR);
  }
  const requireHost = pick(deps, "requireHostUrl", () => requireHostUrl);
  if (typeof requireHost === "function") {
    const denied = await requireHost(url, { userGesture: true });
    if (denied) return fail("HOST_PERMISSION", denied);
  }
  const title = safeFilePart(clip?.title, "track");
  const id = String(clip?.id || "").replace(/[^a-z0-9]/gi, "");
  const filename = `suno-${title}-${id.slice(0, 6) || "clip"}.mp3`;
  const chrome = chromeApi(deps);
  if (typeof chrome?.downloads?.download !== "function") return fail("NO_CHROME", "浏览器接口不可用。");
  try {
    const downloadId = await chrome.downloads.download({
      url,
      filename,
      conflictAction: "uniquify",
      saveAs: false,
    });
    return { ok: true, code: "OK", error: "", downloadId, filename, url, createClicked: false };
  } catch (err) {
    return fail("DOWNLOAD_FAILED", err?.message || "下载失败。");
  }
}

/** User-only recovery after captcha, login, or an origin halt. Never called automatically. */
export async function resumeSunoOrigin(url, deps = {}) {
  const target = typeof url === "string" ? url : (url?.url || "");
  const pacer = pacerApi(deps);
  if (!sunoHost(target) || typeof pacer?.resume !== "function") {
    return { ok: false, code: "RESUME_UNAVAILABLE", error: "当前无法恢复该站点的节奏控制。", resumed: false, createClicked: false };
  }
  await pacer.resume(target);
  return { ok: true, code: "OK", error: "", url: target, resumed: true, createClicked: false };
}

export const trialFill = trialFillSuno;
export const confirmGenerate = confirmGenerateSuno;
export const inspectSuno = inspectSunoPage;
export const refreshClips = refreshSunoClips;
