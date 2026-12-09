/**
 * Built-in multi-platform article publisher runtime inside PageLens Service Worker.
 * Runs directly on the vendored cose-platforms.mjs bundle (zero external COSE extension required).
 *
 * Invariants:
 * - WeChat ALWAYS routes through runWechatDraftWorkflow with mode="draft" (never clicks 发表).
 * - Non-WeChat draft mode ALWAYS passes skipPublish=true; publish mode only enables auto-publish
 *   for platforms in AUTO_PUBLISH_PLATFORM_IDS.
 * - All CDP usage is serialized through PageLens's single CDP manager via createSerializedDebuggerHelper.
 * - All offscreen detection calls multiplex onto PageLens's single shared offscreenDoc.
 * - Pure Node 22 import works cleanly with zero chrome globals at import time.
 */

import { getCdp } from "../../lib/cdp.js";
import { offscreenDoc } from "../../lib/offscreen-doc.js";
import {
  ARTICLE_ERROR_CODES,
  ARTICLE_STATES,
  AUTO_PUBLISH_PLATFORM_IDS,
  BUILTIN_MULTI_PLATFORM_IDS,
  COSE_OFFSCREEN_MESSAGES,
  MULTI_PLATFORM_STATES,
  WECHAT_ORIGIN,
  canonicalPlatformId,
} from "./contracts.js";
import { normalizePlatformList, summarizeArticlePublishResult } from "./doocs-source.js";
import { runWechatDraftWorkflow } from "./runtime.js";
import { stripHtmlToText } from "./schema.js";

const COSE_PLATFORMS_LIB_API_VERSION = 1;
const MULTI_PLATFORM_IDS = BUILTIN_MULTI_PLATFORM_IDS;
const WECHAT_HTML_PLATFORM_IDS = Object.freeze([
  "xiaohongshu",
  "bilibili",
  "douyin",
  "toutiao",
  "wangyihao",
]);

const MULTI_PLATFORMS = Object.freeze([
  Object.freeze({
    id: "zhihu",
    name: "Zhihu",
    title: "知乎",
    url: "https://www.zhihu.com",
    publishUrl: "https://zhuanlan.zhihu.com/write",
    type: "zhihu",
    autoPublish: true,
    draftOnly: false,
    usesWechatHtml: false,
  }),
  Object.freeze({
    id: "xiaohongshu",
    name: "Xiaohongshu",
    title: "小红书",
    url: "https://creator.xiaohongshu.com",
    publishUrl: "https://creator.xiaohongshu.com/publish/publish?from=menu&target=article",
    type: "xiaohongshu",
    autoPublish: true,
    draftOnly: false,
    usesWechatHtml: true,
  }),
  Object.freeze({
    id: "bilibili",
    name: "Bilibili",
    title: "B站专栏",
    url: "https://member.bilibili.com",
    publishUrl: "https://member.bilibili.com/york/read-editor",
    type: "bilibili",
    autoPublish: true,
    draftOnly: false,
    usesWechatHtml: true,
  }),
  Object.freeze({
    id: "douyin",
    name: "Douyin",
    title: "抖音",
    url: "https://creator.douyin.com/",
    publishUrl: "https://creator.douyin.com/creator-micro/content/post/article?default-tab=5&enter_from=publish_page&media_type=article&type=new",
    type: "douyin",
    autoPublish: true,
    draftOnly: false,
    usesWechatHtml: true,
  }),
  Object.freeze({
    id: "juejin",
    name: "Juejin",
    title: "掘金",
    url: "https://juejin.cn",
    publishUrl: "https://juejin.cn/editor/drafts/new",
    type: "juejin",
    autoPublish: false,
    draftOnly: true,
    usesWechatHtml: false,
  }),
  Object.freeze({
    id: "csdn",
    name: "CSDN",
    title: "CSDN",
    url: "https://blog.csdn.net",
    publishUrl: "https://editor.csdn.net/md/",
    type: "csdn",
    autoPublish: false,
    draftOnly: true,
    usesWechatHtml: false,
  }),
  Object.freeze({
    id: "toutiao",
    name: "Toutiao",
    title: "今日头条",
    url: "https://mp.toutiao.com",
    publishUrl: "https://mp.toutiao.com/profile_v4/graphic/publish",
    type: "toutiao",
    autoPublish: false,
    draftOnly: true,
    usesWechatHtml: true,
  }),
  Object.freeze({
    id: "wangyihao",
    name: "Wangyihao",
    title: "网易号",
    url: "https://mp.163.com",
    publishUrl: "https://mp.163.com/#/article-publish",
    type: "wangyihao",
    autoPublish: false,
    draftOnly: true,
    usesWechatHtml: true,
  }),
]);

let cosePlatformsLibPromise = null;
function loadCosePlatformsLib() {
  if (!cosePlatformsLibPromise) {
    const bundleUrl = new URL("../../vendor/cose-platforms/cose-platforms.mjs", import.meta.url).href;
    cosePlatformsLibPromise = import(bundleUrl).catch((err) => {
      cosePlatformsLibPromise = null;
      throw err;
    });
  }
  return cosePlatformsLibPromise;
}

let coseWechatLibPromise = null;
function loadCoseWechatLib() {
  if (!coseWechatLibPromise) {
    const bundleUrl = new URL("../../vendor/cose-wechat/cose-wechat.mjs", import.meta.url).href;
    coseWechatLibPromise = import(bundleUrl).catch((err) => {
      coseWechatLibPromise = null;
      throw err;
    });
  }
  return coseWechatLibPromise;
}

export const MULTI_RUNS_STORAGE_KEY = "pagelens.articlePublish.multiRuns.v1";
export const ARTICLE_TAB_GROUP_TITLE = "PageLens 文章";

const DEFAULT_PLATFORM_TIMEOUT_MS = 300_000;
const DEFAULT_ACCOUNT_TIMEOUT_MS = 15_000;
const DEFAULT_TAB_READY_TIMEOUT_MS = 20_000;
const MAX_RECORDED_RUNS = 20;

const WECHAT_PLATFORM_DESCRIPTOR = Object.freeze({
  id: "wechat",
  name: "WeChat",
  title: "微信公众号",
  url: WECHAT_ORIGIN,
  publishUrl: `${WECHAT_ORIGIN}/`,
  type: "wechat",
  autoPublish: false,
  draftOnly: true,
  usesWechatHtml: true,
  verifiedReadback: true,
});

const BUILTIN_NON_WECHAT_SET = new Set(MULTI_PLATFORM_IDS);
const AUTO_PUBLISH_SET = new Set(AUTO_PUBLISH_PLATFORM_IDS);
const WECHAT_HTML_SET = new Set(WECHAT_HTML_PLATFORM_IDS);
const PLATFORM_BY_ID = new Map(MULTI_PLATFORMS.map((p) => [p.id, p]));

const LOGIN_MESSAGE_RE = /未登录|请先?登录|需要登录|登录已过期|登录失效|请.*登录|login/i;
const LOGIN_HOST_RE = /(?:^|\.)(?:passport|login|sso)\./i;
const LOGIN_PATH_RE = /(?:^|\/)(?:login|signin|sign-in|passport|auth\/(?:page\/)?login)(?:\/|\.html?|$)/i;
const LOGIN_HASH_RE = /(?:^|#|#\/|\/)(?:login|signin|sign-in|passport)(?:\/|\?|$)/i;

const NOOP_DIAG = Object.freeze({
  snapshot: () => Promise.resolve(null),
  screenshot: () => Promise.resolve(null),
  step() {},
  attachTab() {},
  recordClick: () => false,
  schedulePostClick() {},
  watchClickFlag: () => ({ stop: () => Promise.resolve(false) }),
});

/** In-memory ring buffer (newest first, capped at MAX_RECORDED_RUNS). */
let recentRuns = [];

function makeMultiRunId() {
  if (typeof globalThis.crypto?.randomUUID === "function") {
    return `multi_${globalThis.crypto.randomUUID()}`;
  }
  return `multi_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 10)}`;
}

function createAbortError(message = "任务已取消。") {
  const err = new Error(message);
  err.code = "ABORTED";
  err.name = "AbortError";
  return err;
}

function createTimeoutError(message = "操作超时") {
  const err = new Error(message);
  err.code = "PLATFORM_TIMEOUT";
  return err;
}

function withTimeoutAndSignal(taskFn, { timeoutMs, signal = null, timeoutMessage = "操作超时" } = {}) {
  if (signal?.aborted) {
    return Promise.reject(createAbortError());
  }
  const limit = Number(timeoutMs);
  return new Promise((resolve, reject) => {
    let settled = false;
    let timer = null;

    const cleanup = () => {
      if (timer != null) {
        clearTimeout(timer);
        timer = null;
      }
      signal?.removeEventListener?.("abort", onAbort);
    };

    const finishResolve = (value) => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(value);
    };

    const finishReject = (err) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(err);
    };

    const onAbort = () => {
      finishReject(createAbortError());
    };

    if (signal && typeof signal.addEventListener === "function") {
      signal.addEventListener("abort", onAbort, { once: true });
    }

    if (Number.isFinite(limit) && limit > 0) {
      timer = setTimeout(() => {
        finishReject(createTimeoutError(timeoutMessage));
      }, limit);
      timer?.unref?.();
    }

    Promise.resolve()
      .then(() => taskFn())
      .then(finishResolve, finishReject);
  });
}

/** Detect whether a URL indicates a platform login/passport redirect page. */
export function isLoginRedirectUrl(url) {
  const raw = String(url || "").trim();
  if (!raw) return false;
  try {
    const parsed = new URL(raw);
    if (LOGIN_HOST_RE.test(parsed.hostname)) return true;
    if (LOGIN_PATH_RE.test(parsed.pathname)) return true;
    if (parsed.hash && LOGIN_HASH_RE.test(parsed.hash)) return true;
    return false;
  } catch {
    return /\/login(?:\/|\?|$)|\/signin(?:\/|\?|$)|\/passport(?:\/|\?|$)|passport\./i.test(raw);
  }
}

/** Return descriptors for WeChat plus all 8 built-in non-WeChat platforms. */
export function listBuiltinPlatforms() {
  return [
    { ...WECHAT_PLATFORM_DESCRIPTOR },
    ...MULTI_PLATFORMS.map((p) => ({ ...p, verifiedReadback: false })),
  ];
}

async function sendOffscreenPayload(offscreen, type, payload = null) {
  if (!offscreen) return null;
  if (typeof offscreen.coseFetch === "function") {
    return offscreen.coseFetch(type, payload);
  }
  const msg = {
    type,
    payload: payload ?? null,
    ...(payload && typeof payload === "object" ? payload : {}),
  };
  if (typeof offscreen.withDocument === "function" && typeof offscreen.send === "function") {
    return offscreen.withDocument(() => offscreen.send(msg));
  }
  if (typeof offscreen.ensure === "function") {
    await offscreen.ensure();
  }
  if (typeof offscreen.send === "function") {
    return offscreen.send(msg);
  }
  return null;
}

function unwrapOffscreenData(res) {
  if (!res || typeof res !== "object") return res ?? null;
  if (res.ok === false) return { ok: false, error: res.error || "offscreen request failed" };
  if (res.data && typeof res.data === "object") return res.data;
  if (res.result && typeof res.result === "object") return res.result;
  return res;
}

function pageContextFetchRunner(targetUrl, opts) {
  return (async () => {
    try {
      const fetchInit = {
        method: opts?.method || "GET",
        credentials: "include",
        headers: opts?.headers || {},
      };
      if (opts?.body != null) fetchInit.body = opts.body;
      const resp = await fetch(targetUrl, fetchInit);
      const status = resp.status;
      const ok = resp.ok;
      const text = await resp.text();
      if (opts?.isHtml) {
        return { ok, status, text, data: text };
      }
      let data = null;
      try {
        data = JSON.parse(text);
      } catch {
        data = text;
      }
      return { ok, status, data, text };
    } catch (err) {
      return { ok: false, status: 0, error: err?.message || String(err) };
    }
  })();
}

/**
 * Install the COSE detection global bridges safely on globalThis.
 * Routes offscreen requests exclusively through PageLens's shared offscreenDoc
 * (COSE_OFFSCREEN_MESSAGES) and tab-context fetches via chromeApi.tabs / chromeApi.scripting.
 */
export function installCoseDetectionGlobals({ offscreen, chromeApi } = {}) {
  const resolvedOffscreen = offscreen === undefined ? offscreenDoc : offscreen;
  const api = chromeApi || globalThis.chrome;

  const prev = {
    __coseWarmUpFetch: globalThis.__coseWarmUpFetch,
    __coseOffscreenApiFetch: globalThis.__coseOffscreenApiFetch,
    __coseDetectXiaohongshu: globalThis.__coseDetectXiaohongshu,
    __coseTabContextFetch: globalThis.__coseTabContextFetch,
  };

  globalThis.__coseWarmUpFetch = async function coseWarmUpFetch(url, options = {}) {
    const cleanUrl = String(url || "").trim();
    if (!cleanUrl) return { ok: false, error: "url required" };
    const opts = options && typeof options === "object" ? options : {};
    try {
      const res = await sendOffscreenPayload(resolvedOffscreen, COSE_OFFSCREEN_MESSAGES.WARM_FETCH, {
        ...opts,
        url: cleanUrl,
      });
      return unwrapOffscreenData(res) ?? { ok: false, error: "offscreen unavailable" };
    } catch (err) {
      return { ok: false, error: err?.message || String(err) };
    }
  };

  globalThis.__coseOffscreenApiFetch = async function coseOffscreenApiFetch(url, options = {}) {
    const cleanUrl = String(url || "").trim();
    if (!cleanUrl) return { ok: false, error: "url required" };
    const opts = options && typeof options === "object" ? options : {};
    try {
      const res = await sendOffscreenPayload(resolvedOffscreen, COSE_OFFSCREEN_MESSAGES.API_FETCH, {
        url: cleanUrl,
        method: opts.method || "GET",
        headers: opts.headers || {},
        responseType: opts.responseType || (opts.isHtml ? "text" : "json"),
        ...(opts.redirect ? { redirect: opts.redirect } : {}),
        ...(opts.body !== undefined ? { body: opts.body } : {}),
      });
      return unwrapOffscreenData(res) ?? { ok: false, error: "offscreen unavailable" };
    } catch (err) {
      return { ok: false, error: err?.message || String(err) };
    }
  };

  globalThis.__coseDetectXiaohongshu = async function coseDetectXiaohongshu() {
    try {
      const res = await sendOffscreenPayload(
        resolvedOffscreen,
        COSE_OFFSCREEN_MESSAGES.DETECT_XIAOHONGSHU,
        null,
      );
      if (!res || typeof res !== "object") return { loggedIn: false };
      if (res.ok === false) return { loggedIn: false, ...(res.error ? { error: res.error } : {}) };
      const data = unwrapOffscreenData(res);
      if (!data || typeof data !== "object") return { loggedIn: false };
      return {
        ...data,
        loggedIn: Boolean(data.loggedIn),
      };
    } catch (err) {
      return { loggedIn: false, error: err?.message || String(err) };
    }
  };

  globalThis.__coseTabContextFetch = async function coseTabContextFetch(url, options = {}) {
    const cleanUrl = String(url || "").trim();
    if (!cleanUrl || !api?.tabs?.query || !api?.scripting?.executeScript) return null;
    let parsed;
    try {
      parsed = new URL(cleanUrl);
    } catch {
      return null;
    }
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null;
    const opts = options && typeof options === "object" ? options : {};

    let candidates = [];
    try {
      const pattern = typeof opts.urlPattern === "string" && opts.urlPattern.trim()
        ? opts.urlPattern.trim()
        : `${parsed.origin}/*`;
      candidates = (await api.tabs.query({ url: pattern })) || [];
    } catch {
      candidates = [];
    }
    if (!Array.isArray(candidates) || candidates.length === 0) {
      try {
        const allTabs = (await api.tabs.query({})) || [];
        candidates = allTabs.filter((tab) => {
          try {
            return new URL(String(tab?.url || "")).origin === parsed.origin;
          } catch {
            return false;
          }
        });
      } catch {
        candidates = [];
      }
    }

    const usable = candidates.filter((tab) => Number.isInteger(tab?.id) && tab.id >= 0 && tab.discarded !== true);
    const targetTab = usable.find((tab) => tab.active) || usable[0] || null;
    if (!targetTab) return null;

    try {
      const safeOpts = {
        method: opts.method || "GET",
        headers: opts.headers || {},
        ...(opts.body !== undefined ? { body: opts.body } : {}),
        isHtml: Boolean(opts.isHtml),
      };
      const execRes = await api.scripting.executeScript({
        target: { tabId: targetTab.id },
        func: pageContextFetchRunner,
        args: [parsed.href, safeOpts],
      });
      return execRes?.[0]?.result ?? null;
    } catch (err) {
      return { ok: false, status: 0, error: err?.message || String(err) };
    }
  };

  return {
    installed: true,
    uninstall() {
      for (const [key, val] of Object.entries(prev)) {
        if (val === undefined) delete globalThis[key];
        else globalThis[key] = val;
      }
    },
  };
}

/**
 * Create a per-tab serialized `withDebugger(tabId, fn)` helper backed by PageLens's
 * single CDP manager (`cdp.acquire` / `cdp.send`), falling back to `chromeApi.debugger`
 * only when `cdp` is not provided. Focus emulation is best-effort and always cleaned up.
 */
export function createSerializedDebuggerHelper({ cdp = null, chromeApi = globalThis.chrome } = {}) {
  const queues = new Map();

  function enqueue(tabId, task) {
    const prev = queues.get(tabId) || Promise.resolve();
    const run = prev.then(task, task);
    const tail = run.catch(() => {});
    queues.set(tabId, tail);
    tail.finally(() => {
      if (queues.get(tabId) === tail) queues.delete(tabId);
    });
    return run;
  }

  return async function withDebugger(tabId, fn) {
    if (typeof fn !== "function") {
      throw new Error("withDebugger requires a callback function");
    }
    return enqueue(tabId, async () => {
      if (cdp && typeof cdp.acquire === "function" && typeof cdp.send === "function") {
        const lease = await cdp.acquire(tabId);
        const send = (method, params = {}) => cdp.send(tabId, method, params);
        let focusEnabled = false;
        try {
          try {
            await send("Emulation.setFocusEmulationEnabled", { enabled: true });
            focusEnabled = true;
          } catch {
            // Focus emulation is best-effort.
          }
          return await fn(send);
        } finally {
          if (focusEnabled) {
            const disable = typeof cdp.sendIfAttached === "function"
              ? () => cdp.sendIfAttached(tabId, "Emulation.setFocusEmulationEnabled", { enabled: false })
              : () => cdp.send(tabId, "Emulation.setFocusEmulationEnabled", { enabled: false });
            await Promise.resolve().then(disable).catch(() => {});
          }
          try {
            lease?.release?.();
          } catch {
            // Ignore release errors.
          }
        }
      }

      const debuggerApi = chromeApi?.debugger;
      if (typeof debuggerApi?.attach !== "function" || typeof debuggerApi?.sendCommand !== "function") {
        throw new Error("chrome.debugger 不可用");
      }
      const debuggee = { tabId };
      const send = (method, params = {}) => debuggerApi.sendCommand(debuggee, method, params);
      let attachedByUs = false;
      let focusEnabled = false;
      try {
        try {
          await debuggerApi.attach(debuggee, "1.3");
          attachedByUs = true;
        } catch (err) {
          if (!/already attached/i.test(err?.message || "")) throw err;
        }
        try {
          await send("Emulation.setFocusEmulationEnabled", { enabled: true });
          focusEnabled = true;
        } catch {
          // Focus emulation is best-effort.
        }
        return await fn(send);
      } finally {
        if (focusEnabled) {
          await Promise.resolve()
            .then(() => send("Emulation.setFocusEmulationEnabled", { enabled: false }))
            .catch(() => {});
        }
        if (attachedByUs && typeof debuggerApi.detach === "function") {
          await Promise.resolve()
            .then(() => debuggerApi.detach(debuggee))
            .catch(() => {});
        }
      }
    });
  };
}

function createDisabledWithDebugger() {
  return async function withDisabledDebugger() {
    const err = new Error("CDP_INPUT_DISABLED");
    err.code = "CDP_INPUT_DISABLED";
    throw err;
  };
}

function createDefaultWaitForTab(chromeApi, { timeoutMs = DEFAULT_TAB_READY_TIMEOUT_MS, signal = null } = {}) {
  return async function waitForTab(tabId) {
    if (signal?.aborted) throw createAbortError();
    if (!chromeApi?.tabs?.get) return { id: tabId };
    const first = await chromeApi.tabs.get(tabId);
    if (first?.status === "complete" || first?.status == null) return first;

    return new Promise((resolve, reject) => {
      let settled = false;
      let pollTimer = null;
      let timeoutTimer = null;

      const cleanup = () => {
        if (pollTimer != null) clearInterval(pollTimer);
        if (timeoutTimer != null) clearTimeout(timeoutTimer);
        pollTimer = null;
        timeoutTimer = null;
        chromeApi.tabs.onUpdated?.removeListener?.(onUpdated);
        signal?.removeEventListener?.("abort", onAbort);
      };

      const doneResolve = (tab) => {
        if (settled) return;
        settled = true;
        cleanup();
        resolve(tab);
      };

      const doneReject = (err) => {
        if (settled) return;
        settled = true;
        cleanup();
        reject(err);
      };

      const onAbort = () => doneReject(createAbortError());

      const onUpdated = (updatedTabId, changeInfo, updatedTab) => {
        if (updatedTabId === tabId && changeInfo?.status === "complete") {
          doneResolve(updatedTab || { id: tabId, status: "complete" });
        }
      };

      signal?.addEventListener?.("abort", onAbort, { once: true });
      chromeApi.tabs.onUpdated?.addListener?.(onUpdated);

      pollTimer = setInterval(async () => {
        if (settled) return;
        try {
          const tab = await chromeApi.tabs.get(tabId);
          if (tab?.status === "complete" || tab?.status == null) {
            doneResolve(tab);
          }
        } catch (err) {
          doneReject(err);
        }
      }, 150);
      pollTimer?.unref?.();

      timeoutTimer = setTimeout(() => {
        const err = new Error(`标签 ${tabId} 在 ${Math.round(timeoutMs / 1000)}s 内未加载完成。`);
        err.code = "TAB_NOT_READY";
        doneReject(err);
      }, timeoutMs);
      timeoutTimer?.unref?.();
    });
  };
}

function createArticleTabGrouper(chromeApi, { title = ARTICLE_TAB_GROUP_TITLE, color = "blue" } = {}) {
  let groupId = null;
  let groupWindowId = null;

  return async function addTabToSyncGroup(tabId, windowId) {
    if (!Number.isInteger(tabId) || tabId < 0 || typeof chromeApi?.tabs?.group !== "function") {
      return null;
    }
    const validWin = Number.isInteger(windowId) && windowId >= 0 ? windowId : null;
    try {
      if (groupId != null && (validWin == null || groupWindowId == null || validWin === groupWindowId)) {
        try {
          await chromeApi.tabs.group({ groupId, tabIds: [tabId] });
          return groupId;
        } catch {
          groupId = null;
          groupWindowId = null;
        }
      }
      const createOpts = validWin != null ? { createProperties: { windowId: validWin } } : {};
      const nextGroupId = await chromeApi.tabs.group({ tabIds: [tabId], ...createOpts });
      groupId = nextGroupId;
      if (validWin != null) groupWindowId = validWin;
      if (nextGroupId != null && typeof chromeApi?.tabGroups?.update === "function") {
        await Promise.resolve()
          .then(() => chromeApi.tabGroups.update(nextGroupId, { title, color }))
          .catch(() => {});
      }
      return groupId;
    } catch {
      return null;
    }
  };
}

function normalizeRequestedPlatforms(rawPlatforms) {
  let list = normalizePlatformList(rawPlatforms);
  if (!list.length) list = ["wechat"];

  let hasWechat = false;
  const builtinPlatformIds = [];
  const resolvedIds = [];
  const unsupportedPlatforms = [];
  const seenResolved = new Set();
  const seenUnsupported = new Set();

  for (const label of list) {
    const id = canonicalPlatformId(label);
    if (id === "wechat") {
      hasWechat = true;
      if (!seenResolved.has("wechat")) {
        seenResolved.add("wechat");
        resolvedIds.push("wechat");
      }
    } else if (id && BUILTIN_NON_WECHAT_SET.has(id)) {
      if (!seenResolved.has(id)) {
        seenResolved.add(id);
        builtinPlatformIds.push(id);
        resolvedIds.push(id);
      }
    } else {
      const key = label.toLowerCase();
      if (!seenUnsupported.has(key)) {
        seenUnsupported.add(key);
        unsupportedPlatforms.push(label);
      }
    }
  }

  return { hasWechat, builtinPlatformIds, resolvedIds, unsupportedPlatforms };
}

function buildPlatformContent(platform, input, requestedMode) {
  const title = String(input.title || "").trim();
  const rawWechatHtml = String(input.wechatHtml || "");
  const rawHtml = String(input.html || "");
  const rawBody = String(input.body || "");
  const rawMarkdown = String(input.markdown || "");
  const desc = String(input.desc ?? input.digest ?? "");
  const author = String(input.author || "");
  const skipPublish = requestedMode !== "publish" || !AUTO_PUBLISH_SET.has(platform.id);

  if (WECHAT_HTML_SET.has(platform.id) || platform.usesWechatHtml) {
    const preferred = rawWechatHtml || rawHtml || rawBody || rawMarkdown;
    return {
      title,
      wechatHtml: preferred,
      html: rawHtml || preferred,
      body: rawBody || preferred,
      markdown: rawMarkdown,
      desc,
      digest: desc,
      author,
      skipPublish,
    };
  }

  const htmlSource = rawHtml || rawWechatHtml;
  const fallbackMarkdown = rawMarkdown || (htmlSource ? stripHtmlToText(htmlSource) : rawBody);
  return {
    title,
    markdown: fallbackMarkdown,
    html: htmlSource,
    wechatHtml: rawWechatHtml || rawHtml,
    body: rawHtml || rawWechatHtml || rawMarkdown || rawBody,
    desc,
    digest: desc,
    author,
    skipPublish,
  };
}

function classifyPlatformDriverResult(platform, res, { content, finalUrl }) {
  const message = String(res?.message || res?.error || "").trim();
  const loginDetected = isLoginRedirectUrl(finalUrl) || LOGIN_MESSAGE_RE.test(message);

  if (loginDetected) {
    return {
      ok: false,
      status: MULTI_PLATFORM_STATES.LOGIN_REQUIRED,
      published: false,
      loginRequired: true,
      message: message || `${platform.title}未登录，请先在 Chrome 登录 ${platform.url}`,
    };
  }
  if (!res || res.success !== true) {
    return {
      ok: false,
      status: MULTI_PLATFORM_STATES.FAILED,
      published: false,
      loginRequired: false,
      message: message || `${platform.title}同步失败`,
    };
  }

  const douyinPublished =
    platform.id === "douyin" &&
    res.published === undefined &&
    res.steps?.publish?.ok === true &&
    res.steps?.publish?.verified !== false;

  if ((res.published === true || douyinPublished) && !content.skipPublish) {
    return {
      ok: true,
      status: MULTI_PLATFORM_STATES.PUBLISHED,
      published: true,
      loginRequired: false,
      message: message || `已发布到${platform.title}`,
    };
  }

  if (/草稿|draft/i.test(message)) {
    return {
      ok: true,
      status: MULTI_PLATFORM_STATES.DRAFT_SAVED,
      published: false,
      loginRequired: false,
      message,
    };
  }

  return {
    ok: true,
    status: MULTI_PLATFORM_STATES.EDITOR_FILLED,
    published: false,
    loginRequired: false,
    message: message || `已填充到${platform.title}编辑器（未发布）`,
  };
}

function isWechatResultOk(wechat) {
  if (!wechat || wechat.ok !== true) return false;
  const status = String(wechat.status || wechat.state || "");
  if (!status) return true;
  return status === ARTICLE_STATES.DRAFT_VERIFIED;
}

function summarizeSinglePlatformResult(item) {
  const label = item.title || item.platform;
  switch (item.status) {
    case MULTI_PLATFORM_STATES.PUBLISHED:
      return `${label}已发布`;
    case MULTI_PLATFORM_STATES.DRAFT_SAVED:
      return `${label}已存草稿`;
    case MULTI_PLATFORM_STATES.EDITOR_FILLED:
      return `${label}已填充编辑器（未发布）`;
    case MULTI_PLATFORM_STATES.LOGIN_REQUIRED:
      return `${label}未登录，请先在 Chrome 登录`;
    case MULTI_PLATFORM_STATES.UNSUPPORTED:
      return `${label}暂不支持`;
    default: {
      const detail = String(item.message || "执行失败").replace(/\s+/g, " ").trim().slice(0, 80);
      return `${label}失败：${detail}`;
    }
  }
}

function buildMultiPlatformSummary({ wechat, results, unsupportedPlatforms }) {
  const parts = [];
  if (wechat) {
    parts.push(summarizeArticlePublishResult({ wechat }));
  }
  for (const item of results) {
    parts.push(summarizeSinglePlatformResult(item));
  }
  if (unsupportedPlatforms.length) {
    parts.push(`不支持的平台：${unsupportedPlatforms.join("、")}`);
  }
  return parts.join("；") || "未执行任何平台发布任务。";
}

function pickWechatDeps(deps, chromeApi, validWindowId) {
  const base = {
    ...(deps.wechatDeps && typeof deps.wechatDeps === "object" ? deps.wechatDeps : {}),
    ...(chromeApi ? { chromeApi } : {}),
    ...(deps.cdp !== undefined ? { cdp: deps.cdp } : {}),
    ...(deps.cdpEnabled !== undefined ? { cdpEnabled: deps.cdpEnabled } : {}),
    ...(deps.tabGate !== undefined ? { tabGate: deps.tabGate } : {}),
    ...(deps.originPacer !== undefined ? { originPacer: deps.originPacer } : {}),
    ...(deps.ledger !== undefined ? { ledger: deps.ledger } : {}),
    ...(deps.storage !== undefined ? { storage: deps.storage } : {}),
    ...(deps.ownership !== undefined ? { ownership: deps.ownership } : {}),
    ...(deps.waitForTab !== undefined ? { waitForTab: deps.waitForTab } : {}),
    ...(deps.fetchImpl !== undefined ? { fetchImpl: deps.fetchImpl } : {}),
    ...(validWindowId != null ? { windowId: validWindowId } : {}),
    ...(deps.requireWindowId !== undefined ? { requireWindowId: deps.requireWindowId } : {}),
    ...(deps.signal !== undefined ? { signal: deps.signal } : {}),
    ...(deps.coseWechat !== undefined ? { coseWechat: deps.coseWechat } : {}),
    ...(deps.readListFn !== undefined ? { readListFn: deps.readListFn } : {}),
    ...(deps.inspectFn !== undefined ? { inspectFn: deps.inspectFn } : {}),
    ...(deps.isProtectedTab !== undefined ? { isProtectedTab: deps.isProtectedTab } : {}),
    ...(deps.nativeFs !== undefined ? { nativeFs: deps.nativeFs } : {}),
    ...(deps.wechatRunId ? { runId: deps.wechatRunId } : {}),
  };
  return base;
}

function recordRunInMemory(record) {
  recentRuns = [
    record,
    ...recentRuns.filter((item) => item?.runId !== record.runId),
  ].slice(0, MAX_RECORDED_RUNS);
}

async function hydrateRunsFromSession(sessionStorage) {
  if (recentRuns.length > 0 || typeof sessionStorage?.get !== "function") return;
  try {
    const data = await sessionStorage.get(MULTI_RUNS_STORAGE_KEY);
    const stored = data?.[MULTI_RUNS_STORAGE_KEY];
    if (Array.isArray(stored) && stored.length && recentRuns.length === 0) {
      recentRuns = stored.slice(0, MAX_RECORDED_RUNS);
    }
  } catch {
    // Best-effort hydration only.
  }
}

async function persistRunsToSession(sessionStorage) {
  if (typeof sessionStorage?.set !== "function") return;
  try {
    await sessionStorage.set({
      [MULTI_RUNS_STORAGE_KEY]: recentRuns.slice(0, MAX_RECORDED_RUNS),
    });
  } catch {
    // Best-effort persistence only.
  }
}

/** Hydrate recent multi-platform runs from chrome.storage.session after a Service Worker restart. */
export async function loadPersistedMultiPlatformRuns(deps = {}) {
  const chromeApi = deps.chromeApi || deps.chrome || globalThis.chrome;
  const sessionStorage = deps.sessionStorage || chromeApi?.storage?.session;
  await hydrateRunsFromSession(sessionStorage);
  return [...recentRuns];
}

/**
 * Execute a built-in multi-platform article draft/publish run inside PageLens.
 * WeChat ALWAYS runs as draft-only verified workflow regardless of input.mode.
 */
export async function runMultiPlatformPublish(input = {}, deps = {}) {
  const safeInput = input && typeof input === "object" ? input : {};
  const chromeApi = deps.chromeApi || deps.chrome || globalThis.chrome;
  const sessionStorage = deps.sessionStorage || chromeApi?.storage?.session;
  const signal = deps.signal || null;
  const platformTimeoutMs =
    Number(deps.platformTimeoutMs) > 0 ? Number(deps.platformTimeoutMs) : DEFAULT_PLATFORM_TIMEOUT_MS;
  const validWindowId =
    Number.isInteger(deps.windowId) && deps.windowId >= 0 ? deps.windowId : null;
  const requestedMode = safeInput.mode === "publish" ? "publish" : "draft";
  const runId = deps.runId || makeMultiRunId();
  const createdAt = new Date().toISOString();

  await hydrateRunsFromSession(sessionStorage);

  const { hasWechat, builtinPlatformIds, resolvedIds, unsupportedPlatforms } =
    normalizeRequestedPlatforms(safeInput.platforms);

  let wechat = null;
  const results = [];
  let aborted = Boolean(signal?.aborted);

  if (hasWechat) {
    if (typeof deps.authorizeUrl === "function") {
      await deps.authorizeUrl(`${WECHAT_ORIGIN}/`);
    }
    const runWechat = deps.runWechatDraft || runWechatDraftWorkflow;
    const wechatInput = { ...safeInput, mode: "draft" };
    const wechatDeps = pickWechatDeps(deps, chromeApi, validWindowId);
    wechat = await runWechat(wechatInput, wechatDeps);
  }

  if (builtinPlatformIds.length > 0) {
    const waitForTab =
      typeof deps.waitForTab === "function"
        ? deps.waitForTab
        : createDefaultWaitForTab(chromeApi, {
            timeoutMs: Math.min(DEFAULT_TAB_READY_TIMEOUT_MS, platformTimeoutMs),
            signal,
          });
    const addTabToSyncGroup =
      typeof deps.addTabToSyncGroup === "function"
        ? deps.addTabToSyncGroup
        : createArticleTabGrouper(chromeApi);
    const resolvedCdp =
      deps.cdpEnabled === false
        ? null
        : deps.cdp !== undefined
          ? deps.cdp
          : chromeApi === globalThis.chrome && globalThis.chrome?.debugger
            ? getCdp()
            : null;
    const withDebugger =
      typeof deps.withDebugger === "function"
        ? deps.withDebugger
        : deps.cdpEnabled === false
          ? createDisabledWithDebugger()
          : createSerializedDebuggerHelper({ cdp: resolvedCdp, chromeApi });
    const handlerOverrides = deps.handlers || deps.syncHandlers || {};
    const needsBundleHandlers = builtinPlatformIds.some((id) => typeof handlerOverrides[id] !== "function");
    const bundledSyncHandlers = needsBundleHandlers ? (await loadCosePlatformsLib()).MULTI_SYNC_HANDLERS || {} : {};

    for (const id of builtinPlatformIds) {
      const platform = PLATFORM_BY_ID.get(id);
      const startedAt = Date.now();
      const baseMeta = {
        id,
        platform: id,
        name: platform?.name || id,
        title: platform?.title || id,
        verifiedReadback: false,
      };

      if (signal?.aborted) {
        aborted = true;
        results.push({
          ...baseMeta,
          ok: false,
          status: MULTI_PLATFORM_STATES.FAILED,
          published: false,
          loginRequired: false,
          aborted: true,
          tabId: null,
          url: platform?.publishUrl || "",
          message: "任务已取消，未执行",
          elapsedMs: 0,
        });
        continue;
      }

      const handler = handlerOverrides[id] || bundledSyncHandlers[id];
      if (!platform || typeof handler !== "function") {
        results.push({
          ...baseMeta,
          ok: false,
          status: MULTI_PLATFORM_STATES.UNSUPPORTED,
          published: false,
          loginRequired: false,
          tabId: null,
          url: platform?.publishUrl || "",
          message: `未找到内置平台驱动：${id}`,
          elapsedMs: Date.now() - startedAt,
        });
        continue;
      }

      // Token origin rules MUST be enforced before opening any tab.
      if (typeof deps.authorizeUrl === "function") {
        await deps.authorizeUrl(platform.publishUrl);
      }

      if (deps.requireWindowId === true && validWindowId == null) {
        results.push({
          ...baseMeta,
          ok: false,
          status: MULTI_PLATFORM_STATES.FAILED,
          published: false,
          loginRequired: false,
          code: ARTICLE_ERROR_CODES.INVALID_INPUT,
          tabId: null,
          url: platform.publishUrl,
          message: "当前委托任务未绑定独立窗口，拒绝在默认焦点窗口打开平台编辑页。",
          elapsedMs: Date.now() - startedAt,
        });
        continue;
      }

      if (typeof chromeApi?.tabs?.create !== "function") {
        results.push({
          ...baseMeta,
          ok: false,
          status: MULTI_PLATFORM_STATES.FAILED,
          published: false,
          loginRequired: false,
          tabId: null,
          url: platform.publishUrl,
          message: "当前环境缺少 chrome.tabs.create，无法打开平台编辑页。",
          elapsedMs: Date.now() - startedAt,
        });
        continue;
      }

      const content = buildPlatformContent(platform, safeInput, requestedMode);
      let tab = null;
      let tabId = null;
      let currentUrl = platform.publishUrl;

      try {
        tab = await withTimeoutAndSignal(
          () =>
            chromeApi.tabs.create({
              url: platform.publishUrl,
              active: false,
              ...(validWindowId != null ? { windowId: validWindowId } : {}),
            }),
          {
            timeoutMs: platformTimeoutMs,
            signal,
            timeoutMessage: `${platform.title}打开标签页超时`,
          },
        );
        tabId = tab?.id ?? null;
        if (tab?.url) currentUrl = tab.url;

        if (tabId != null) {
          await addTabToSyncGroup(tabId, tab?.windowId ?? validWindowId);
        }

        const loadedTab = await withTimeoutAndSignal(
          async () => {
            const waited = tabId != null ? await waitForTab(tabId) : tab;
            if (waited && typeof waited === "object" && waited.url) return waited;
            if (tabId != null && typeof chromeApi?.tabs?.get === "function") {
              const fetched = await chromeApi.tabs.get(tabId).catch(() => null);
              if (fetched) return fetched;
            }
            return waited || tab;
          },
          {
            timeoutMs: platformTimeoutMs,
            signal,
            timeoutMessage: `${platform.title}页面加载超时`,
          },
        );
        if (loadedTab?.url) currentUrl = loadedTab.url;

        if (isLoginRedirectUrl(currentUrl)) {
          results.push({
            ...baseMeta,
            ok: false,
            status: MULTI_PLATFORM_STATES.LOGIN_REQUIRED,
            published: false,
            loginRequired: true,
            skipPublish: content.skipPublish,
            tabId,
            url: currentUrl,
            message: `${platform.title}未登录（已跳转到登录页），请先在 Chrome 登录 ${platform.url}`,
            elapsedMs: Date.now() - startedAt,
          });
          continue;
        }

        const remainingMs = Math.max(1, platformTimeoutMs - (Date.now() - startedAt));
        const driverRes = await withTimeoutAndSignal(
          () =>
            handler(loadedTab || tab, content, {
              chrome: chromeApi,
              waitForTab,
              addTabToSyncGroup,
              PLATFORMS: MULTI_PLATFORMS,
              diag: deps.diag || NOOP_DIAG,
              withDebugger,
            }),
          {
            timeoutMs: remainingMs,
            signal,
            timeoutMessage: `${platform.title}同步超时（>${Math.round(platformTimeoutMs / 1000)}s），已保留标签页供手动检查`,
          },
        );

        const effectiveTabId = driverRes?.tabId ?? tabId;
        let finalUrl = currentUrl;
        if (effectiveTabId != null && typeof chromeApi?.tabs?.get === "function") {
          const latestTab = await chromeApi.tabs.get(effectiveTabId).catch(() => null);
          if (latestTab?.url) finalUrl = latestTab.url;
        }

        const classified = classifyPlatformDriverResult(platform, driverRes, {
          content,
          finalUrl,
        });
        results.push({
          ...baseMeta,
          ...classified,
          skipPublish: content.skipPublish,
          tabId: effectiveTabId,
          url: finalUrl,
          ...(driverRes?.steps !== undefined ? { steps: driverRes.steps } : {}),
          ...(driverRes?.bilibiliTitle !== undefined ? { bilibiliTitle: driverRes.bilibiliTitle } : {}),
          elapsedMs: Date.now() - startedAt,
        });
      } catch (err) {
        const errMsg = String(err?.message || err);
        const isAbort = err?.code === "ABORTED" || signal?.aborted;
        const isTimeout = err?.code === "PLATFORM_TIMEOUT";
        if (isAbort) aborted = true;

        let finalUrl = currentUrl;
        if (tabId != null && typeof chromeApi?.tabs?.get === "function") {
          const latestTab = await chromeApi.tabs.get(tabId).catch(() => null);
          if (latestTab?.url) finalUrl = latestTab.url;
        }
        const loginDetected = !isAbort && !isTimeout && (isLoginRedirectUrl(finalUrl) || LOGIN_MESSAGE_RE.test(errMsg));

        results.push({
          ...baseMeta,
          ok: false,
          status: loginDetected ? MULTI_PLATFORM_STATES.LOGIN_REQUIRED : MULTI_PLATFORM_STATES.FAILED,
          published: false,
          loginRequired: loginDetected,
          ...(isAbort ? { aborted: true } : {}),
          ...(isTimeout ? { timedOut: true } : {}),
          skipPublish: content.skipPublish,
          tabId,
          url: finalUrl,
          message: errMsg,
          elapsedMs: Date.now() - startedAt,
        });
      }
    }
  }

  const finishedAt = new Date().toISOString();
  const hasAnyTarget = hasWechat || builtinPlatformIds.length > 0;
  const wechatOk = !hasWechat || isWechatResultOk(wechat);
  const builtinOk = results.every((r) => r.ok === true);
  const ok = hasAnyTarget && wechatOk && builtinOk && unsupportedPlatforms.length === 0 && !aborted;
  const summary = buildMultiPlatformSummary({ wechat, results, unsupportedPlatforms });
  const articleId = String(safeInput.articleId || wechat?.articleId || "").trim();
  const title = String(safeInput.title || wechat?.title || "").trim();

  const record = {
    ok,
    runId,
    mode: requestedMode,
    platforms: resolvedIds,
    ...(articleId ? { articleId } : {}),
    ...(title ? { title } : {}),
    wechat,
    results,
    unsupportedPlatforms,
    summary,
    createdAt,
    finishedAt,
  };

  recordRunInMemory(record);
  await persistRunsToSession(sessionStorage);

  return record;
}

function resolveAccountCheckTargets(platforms) {
  const defaultIds = ["wechat", ...MULTI_PLATFORM_IDS];
  if (platforms == null) {
    return { targetIds: defaultIds, unsupportedPlatforms: [] };
  }
  const rawList = normalizePlatformList(platforms);
  if (!rawList.length) {
    return { targetIds: defaultIds, unsupportedPlatforms: [] };
  }

  const targetIds = [];
  const unsupportedPlatforms = [];
  const seen = new Set();
  const seenUnsupported = new Set();

  for (const label of rawList) {
    const id = canonicalPlatformId(label);
    if (id === "wechat" || (id && BUILTIN_NON_WECHAT_SET.has(id))) {
      if (!seen.has(id)) {
        seen.add(id);
        targetIds.push(id);
      }
    } else {
      const key = label.toLowerCase();
      if (!seenUnsupported.has(key)) {
        seenUnsupported.add(key);
        unsupportedPlatforms.push(label);
      }
    }
  }
  return { targetIds, unsupportedPlatforms };
}

function buildAccountCheckSummary(accounts, unsupportedPlatforms) {
  const loggedIn = accounts.filter((a) => a.loggedIn);
  const notLoggedIn = accounts.filter((a) => !a.loggedIn);
  const fmtLoggedIn = (a) => (a.username ? `${a.title}(${a.username})` : a.title);
  const parts = [];

  if (loggedIn.length && notLoggedIn.length) {
    parts.push(`已登录 ${loggedIn.length} 个平台：${loggedIn.map(fmtLoggedIn).join("、")}`);
    parts.push(`未登录 ${notLoggedIn.length} 个平台：${notLoggedIn.map((a) => a.title).join("、")}`);
  } else if (loggedIn.length) {
    parts.push(`全部 ${loggedIn.length} 个平台已登录：${loggedIn.map(fmtLoggedIn).join("、")}`);
  } else if (notLoggedIn.length) {
    parts.push(`全部 ${notLoggedIn.length} 个平台未登录：${notLoggedIn.map((a) => a.title).join("、")}`);
  }

  if (unsupportedPlatforms.length) {
    parts.push(`不支持的平台：${unsupportedPlatforms.join("、")}`);
  }
  return parts.join("；") || "未检查任何平台。";
}

/**
 * Concurrently check login status for WeChat and the 8 built-in non-WeChat platforms.
 * Read-only: never modifies pages or submits content.
 */
export async function checkMultiPlatformAccounts(platforms = null, deps = {}) {
  const chromeApi = deps.chromeApi || deps.chrome || globalThis.chrome;
  const timeoutMs =
    Number(deps.timeoutMs) > 0 ? Number(deps.timeoutMs) : DEFAULT_ACCOUNT_TIMEOUT_MS;
  const signal = deps.signal || null;

  if (chromeApi || deps.offscreen !== undefined) {
    installCoseDetectionGlobals({
      offscreen: deps.offscreen !== undefined ? deps.offscreen : offscreenDoc,
      chromeApi,
    });
  }

  const { targetIds, unsupportedPlatforms } = resolveAccountCheckTargets(platforms);
  const needsWechatDetect = targetIds.includes("wechat") && typeof deps.detectWechatAccount !== "function";
  const needsOtherDetect = targetIds.some((id) => id !== "wechat") && typeof deps.detectUser !== "function";
  const detectWechat = needsWechatDetect
    ? (await loadCoseWechatLib()).detectWechatAccount
    : deps.detectWechatAccount;
  const detectOther = needsOtherDetect
    ? (await loadCosePlatformsLib()).detectUser
    : deps.detectUser;
  const descriptors = new Map(listBuiltinPlatforms().map((p) => [p.id, p]));

  const settled = await Promise.allSettled(
    targetIds.map(async (id) => {
      const desc = descriptors.get(id) || { id, name: id, title: id, url: "" };
      if (id === "wechat") {
        const raw = await withTimeoutAndSignal(
          () =>
            detectWechat({
              chrome: chromeApi,
              fetchImpl: deps.fetchImpl,
              bypassCache: deps.bypassCache !== false,
              preferLiveFetch: deps.preferLiveFetch === true,
            }),
          {
            timeoutMs,
            signal,
            timeoutMessage: "微信公众号登录检测超时",
          },
        );
        return {
          id: "wechat",
          platform: "wechat",
          name: desc.name,
          title: desc.title,
          url: desc.url,
          loggedIn: Boolean(raw?.loggedIn),
          username: String(raw?.username || raw?.nickName || raw?.nick_name || raw?.name || ""),
          avatar: String(raw?.avatar || ""),
          accountId: raw?.accountId ?? null,
          ...(raw?.reason ? { reason: String(raw.reason) } : {}),
          ...(raw?.source ? { source: String(raw.source) } : {}),
          ...(raw?.error ? { error: String(raw.error) } : {}),
        };
      }

      const raw = await withTimeoutAndSignal(() => detectOther(id), {
        timeoutMs,
        signal,
        timeoutMessage: `${desc.title}登录检测超时`,
      });
      return {
        id,
        platform: id,
        name: desc.name,
        title: desc.title,
        url: desc.url,
        loggedIn: Boolean(raw?.loggedIn),
        username: String(raw?.username || raw?.name || ""),
        avatar: String(raw?.avatar || ""),
        ...(raw?.error ? { error: String(raw.error) } : {}),
      };
    }),
  );

  const accounts = settled.map((entry, idx) => {
    const id = targetIds[idx];
    const desc = descriptors.get(id) || { id, name: id, title: id, url: "" };
    if (entry.status === "fulfilled") return entry.value;
    const err = entry.reason;
    return {
      id,
      platform: id,
      name: desc.name,
      title: desc.title,
      url: desc.url,
      loggedIn: false,
      username: "",
      avatar: "",
      error: String(err?.message || err),
      ...(err?.code === "PLATFORM_TIMEOUT" ? { timedOut: true } : {}),
    };
  });

  const loggedInPlatforms = accounts.filter((a) => a.loggedIn).map((a) => a.platform);
  const notLoggedInPlatforms = accounts.filter((a) => !a.loggedIn).map((a) => a.platform);
  const summary = buildAccountCheckSummary(accounts, unsupportedPlatforms);

  return {
    ok: true,
    accounts,
    loggedInPlatforms,
    notLoggedInPlatforms,
    ...(unsupportedPlatforms.length ? { unsupportedPlatforms } : {}),
    summary,
    checkedAt: new Date().toISOString(),
  };
}

/** Filter recent recorded multi-platform runs by runId / articleId (synchronous in-memory read). */
export function getMultiPlatformRunStatus(query = {}) {
  const q = query && typeof query === "object" ? query : {};
  let matched = [...recentRuns];

  if (q.runId != null && String(q.runId).trim() !== "") {
    const wantRunId = String(q.runId).trim();
    matched = matched.filter((r) => String(r?.runId || "") === wantRunId);
  }
  if (q.articleId != null && String(q.articleId).trim() !== "") {
    const wantArticleId = String(q.articleId).trim();
    matched = matched.filter(
      (r) => String(r?.articleId || r?.wechat?.articleId || "") === wantArticleId,
    );
  }
  if (q.platform != null && String(q.platform).trim() !== "") {
    const wantPlatform = canonicalPlatformId(q.platform) || String(q.platform).trim().toLowerCase();
    matched = matched.filter(
      (r) => Array.isArray(r?.platforms) && r.platforms.includes(wantPlatform),
    );
  }
  if (Number.isInteger(q.limit) && q.limit > 0) {
    matched = matched.slice(0, q.limit);
  }

  const found = matched.length > 0;
  const run = found ? matched[0] : null;
  return {
    ok: found,
    found,
    run,
    runs: matched,
    ...(found ? {} : { error: recentRuns.length ? "No matching multi-platform runs found" : "No multi-platform runs recorded" }),
  };
}

export {
  AUTO_PUBLISH_PLATFORM_IDS,
  COSE_PLATFORMS_LIB_API_VERSION,
  MULTI_PLATFORM_IDS,
  WECHAT_HTML_PLATFORM_IDS,
};
