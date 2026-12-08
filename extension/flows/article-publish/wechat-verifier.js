/**
 * Independent WeChat draft readback.
 * Driver self-reports are never success. List and detail reads use a background
 * verify tab registered with tab ownership, then chrome.scripting.
 */

import { ARTICLE_ERROR_CODES, ARTICLE_STATES } from "./contracts.js";
import {
  buildWechatDraftEditUrl,
  buildWechatDraftListUrl,
  isWechatLoginUrl,
  isWechatOriginUrl,
  redactWechatTokens,
  stripWechatTokenFromUrl,
} from "./routes.js";
import { normalizeCompareText } from "./schema.js";

function coded(code, message) {
  const err = new Error(message);
  err.code = code;
  return err;
}

function asIdSet(value) {
  if (value instanceof Set) return new Set([...value].map((id) => String(id)));
  if (Array.isArray(value)) return new Set(value.map((id) => String(id)));
  return new Set();
}

function isMmbizUrl(url) {
  try {
    const parsed = new URL(String(url || ""), "https://mp.weixin.qq.com");
    if (parsed.protocol !== "https:" && parsed.protocol !== "http:") return false;
    const host = parsed.hostname.toLowerCase();
    if (host === "mmbiz.qpic.cn" || host === "mmbiz.qlogo.cn") return true;
    if (host.endsWith(".qpic.cn") && parsed.pathname.toLowerCase().startsWith("/mmbiz")) return true;
    if (host === "mp.weixin.qq.com" && parsed.pathname.toLowerCase().startsWith("/mmbiz/")) return true;
    return false;
  } catch {
    return false;
  }
}

export function normalizeDraftListItem(raw) {
  const appmsgid = String(raw?.appmsgid ?? raw?.appMsgId ?? raw?.aid ?? "");
  return {
    appmsgid,
    title: String(raw?.title || "").trim(),
    updateTime: raw?.updateTime ?? raw?.update_time ?? null,
    coverUrl: String(raw?.coverUrl || raw?.cover || raw?.img_url || raw?.cover_url || ""),
    isDraft: raw?.isDraft !== false,
  };
}

function numericDraftId(value) {
  return /^\d+$/.test(String(value || ""));
}

export function normalizeDraftDetail(_appmsgid, raw) {
  const hasImages = Array.isArray(raw?.images);
  const images = hasImages ? raw.images.map((url) => String(url || "")).filter(Boolean) : [];
  const mmbizImageCount = hasImages
    ? images.filter(isMmbizUrl).length
    : (Number.isFinite(Number(raw?.mmbizImageCount)) ? Number(raw.mmbizImageCount) : 0);
  const coverUrl = String(raw?.coverUrl || "");
  return {
    appmsgid: String(raw?.appmsgid ?? "").trim(),
    title: String(raw?.title || ""),
    bodyText: String(raw?.bodyText || ""),
    bodyChars: Number.isFinite(Number(raw?.bodyChars)) ? Number(raw.bodyChars) : Array.from(String(raw?.bodyText || "")).length,
    h2Count: Number(raw?.h2Count) || 0,
    tableCount: Number(raw?.tableCount) || 0,
    preCount: Number(raw?.preCount) || 0,
    images,
    mmbizImageCount,
    coverUrl,
    coverPresent: raw?.coverPresent === true || Boolean(coverUrl),
    digest: String(raw?.digest || ""),
    published: raw?.published === true,
  };
}

function interpretProbe(raw) {
  if (Array.isArray(raw)) {
    const items = raw.map(normalizeDraftListItem).filter((item) => numericDraftId(item.appmsgid));
    const droppedInvalid = raw.length - items.length;
    const truncated = droppedInvalid > 0;
    return { items, complete: !truncated, truncated, totalCount: items.length };
  }
  if (!raw || typeof raw !== "object") {
    return { errorCode: ARTICLE_ERROR_CODES.VERIFY_MISMATCH, error: "草稿箱列表没有返回可读结果。" };
  }
  if (raw.loginRequired === true || raw.code === ARTICLE_ERROR_CODES.WECHAT_LOGIN_REQUIRED) {
    return { errorCode: ARTICLE_ERROR_CODES.WECHAT_LOGIN_REQUIRED, error: raw.error || "微信公众号登录态失效。" };
  }
  if (raw.captchaRequired === true || raw.code === ARTICLE_ERROR_CODES.CAPTCHA_REQUIRED) {
    return { errorCode: ARTICLE_ERROR_CODES.CAPTCHA_REQUIRED, error: raw.error || "微信公众号要求人工安全验证。" };
  }
  if (raw.ok === false) {
    return { errorCode: raw.code || ARTICLE_ERROR_CODES.VERIFY_MISMATCH, error: raw.error || "读取草稿箱失败。" };
  }
  const list = Array.isArray(raw.items) ? raw.items : Array.isArray(raw.list) ? raw.list : null;
  if (!list) return { errorCode: ARTICLE_ERROR_CODES.VERIFY_MISMATCH, error: "草稿箱列表没有返回可读结果。" };
  const items = list.map(normalizeDraftListItem).filter((item) => numericDraftId(item.appmsgid));
  const droppedInvalid = list.length - items.length;
  const reportedInvalid = Number(raw.invalidCount) || 0;
  const rawTotal = raw.totalCount ?? raw.total_count ?? raw.app_msg_cnt;
  const totalCount = rawTotal != null && Number.isFinite(Number(rawTotal)) ? Number(rawTotal) : null;
  const truncated =
    raw.truncated === true ||
    raw.complete === false ||
    droppedInvalid > 0 ||
    reportedInvalid > 0 ||
    (totalCount != null && items.length < totalCount);
  return { items, complete: !truncated, truncated, totalCount };
}

async function assertTabStillWechatOrigin(chromeApi, tabId) {
  if (typeof chromeApi?.tabs?.get !== "function") return;
  let current;
  try {
    current = await chromeApi.tabs.get(tabId);
  } catch (err) {
    throw coded(ARTICLE_ERROR_CODES.VERIFY_MISMATCH, `无法读取核验标签当前状态：${redactWechatTokens(String(err?.message || err))}`);
  }
  if (isWechatLoginUrl(current?.url)) {
    throw coded(ARTICLE_ERROR_CODES.WECHAT_LOGIN_REQUIRED, "微信公众号登录态失效。");
  }
  if (!isWechatOriginUrl(current?.url) || (current?.pendingUrl && !isWechatOriginUrl(current.pendingUrl))) {
    const safeUrl = stripWechatTokenFromUrl(current?.pendingUrl || current?.url || "unknown");
    throw coded(
      ARTICLE_ERROR_CODES.VERIFY_MISMATCH,
      `核验标签页已跳转到非微信公众平台来源（${safeUrl}），已中止注入。`,
    );
  }
}

async function executeInTab(chromeApi, tabId, func, args) {
  await assertTabStillWechatOrigin(chromeApi, tabId);
  const base = { target: { tabId }, func, args };
  try {
    return await chromeApi.scripting.executeScript({ ...base, world: "MAIN" });
  } catch (err) {
    await assertTabStillWechatOrigin(chromeApi, tabId);
    try {
      return await chromeApi.scripting.executeScript(base);
    } catch {
      throw err;
    }
  }
}

async function openVerifyTab({ chromeApi, url, ownership, purpose, waitForTab, windowId = null, requireWindowId = false }) {
  if (!chromeApi?.tabs?.create) throw coded(ARTICLE_ERROR_CODES.VERIFY_MISMATCH, "缺少 chrome.tabs，无法打开只读核验页。");
  if (typeof ownership?.registerTab !== "function") {
    throw coded(ARTICLE_ERROR_CODES.VERIFY_MISMATCH, "缺少 tab ownership，拒绝打开核验页。");
  }
  if (requireWindowId && !(Number.isInteger(windowId) && windowId >= 0)) {
    throw coded(ARTICLE_ERROR_CODES.INVALID_INPUT, "当前委托任务未绑定独立窗口，拒绝在默认焦点窗口打开微信核验页。");
  }
  const createProps = { url, active: false, ...(windowId != null ? { windowId } : {}) };
  let tab;
  try {
    tab = await chromeApi.tabs.create(createProps);
  } catch (err) {
    throw coded(ARTICLE_ERROR_CODES.VERIFY_MISMATCH, `无法打开只读核验页：${redactWechatTokens(String(err?.message || err))}`);
  }
  ownership.registerTab(tab.id, "verify", { purpose, expectedUrl: url });
  if (typeof waitForTab === "function") {
    try {
      await waitForTab(tab.id);
    } catch (err) {
      throw coded(err?.code || ARTICLE_ERROR_CODES.VERIFY_MISMATCH, redactWechatTokens(String(err?.message || err)));
    }
  }
  let current = tab;
  if (typeof chromeApi.tabs.get === "function") {
    try {
      current = await chromeApi.tabs.get(tab.id);
    } catch (err) {
      throw coded(ARTICLE_ERROR_CODES.VERIFY_MISMATCH, `无法读取核验标签当前状态：${redactWechatTokens(String(err?.message || err))}`);
    }
  }
  if (isWechatLoginUrl(current?.url)) {
    throw coded(ARTICLE_ERROR_CODES.WECHAT_LOGIN_REQUIRED, "微信公众号登录态失效。");
  }
  if (!isWechatOriginUrl(current?.url) || (current?.pendingUrl && !isWechatOriginUrl(current.pendingUrl))) {
    const safeUrl = stripWechatTokenFromUrl(current?.pendingUrl || current?.url || "unknown");
    throw coded(
      ARTICLE_ERROR_CODES.VERIFY_MISMATCH,
      `核验标签页已跳转到非微信公众平台来源（${safeUrl}），已中止注入。`,
    );
  }
  return current;
}

/** In-page draft-box reader. Must stay free of module closures so executeScript can serialize it. */
export async function readWechatDraftListInPage() {
  const href = String(location.href || "");
  let pageOrigin = String(location.origin || "");
  if (!pageOrigin && href) {
    try {
      pageOrigin = new URL(href).origin;
    } catch {
      pageOrigin = "";
    }
  }
  if (pageOrigin !== "https://mp.weixin.qq.com") {
    return { ok: false, error: `草稿箱核验页来源异常: ${pageOrigin || "unknown"}` };
  }
  if (/bizlogin|scanlogin|loginpage/i.test(href)) {
    return { loginRequired: true };
  }
  const hasCaptchaWidget = Boolean(
    document.querySelector?.("iframe[src*='captcha'], iframe[src*='tcaptcha'], #tcaptcha_transform, .tcaptcha-transform, #wx_verify, .wx_verify"),
  );
  if (hasCaptchaWidget) return { captchaRequired: true };
  const modalNodes = [...(document.querySelectorAll?.("[role='dialog'], [aria-modal='true'], .weui-desktop-dialog, .dialog_wrp") || [])]
    .filter((node) => {
      const rect = node.getBoundingClientRect?.();
      return !rect || (rect.width > 0 && rect.height > 0);
    });
  const modalText = modalNodes.map((n) => String(n.innerText || n.textContent || "")).join("\n");
  if (/扫码登录|请使用微信扫描/.test(modalText)) return { loginRequired: true };
  if (/人机验证|安全验证|滑动验证|拖动滑块|图形验证码/.test(modalText)) return { captchaRequired: true };

  const token =
    href.match(/[?&]token=(\d+)/i)?.[1] ||
    String(globalThis.wx?.commonData?.data?.t || globalThis.wx?.data?.t || "").trim();
  if (!/^\d+$/.test(token)) {
    return { loginRequired: true, error: "草稿箱页面缺少有效微信会话 token。" };
  }

  let invalidCount = 0;
  const push = (bucket, seen, raw) => {
    const appmsgid = String(raw?.appmsgid || raw?.appMsgId || raw?.aid || "");
    if (!/^\d+$/.test(appmsgid)) {
      invalidCount += 1;
      return;
    }
    if (seen.has(appmsgid)) return;
    seen.add(appmsgid);
    bucket.push({
      appmsgid,
      title: String(raw.title || "").trim(),
      updateTime: raw.update_time ?? raw.updateTime ?? null,
      coverUrl: String(raw.cover || raw.coverUrl || raw.img_url || raw.cover_url || ""),
      isDraft: true,
    });
  };

  const fromDom = () => {
    const bucket = [];
    const seen = new Set();
    const nodes = document.querySelectorAll("[data-appmsgid], a[href*='appmsgid=']");
    for (const node of nodes) {
      const hrefId = (node.getAttribute("href") || "").match(/appmsgid=(\d+)/)?.[1];
      const appmsgid = node.getAttribute("data-appmsgid") || hrefId || "";
      const titleNode = node.querySelector?.(".weui-desktop-mass-appmsg__title, .appmsg_title");
      const title = node.getAttribute?.("data-title") || titleNode?.textContent || "";
      const coverUrl = node.querySelector?.("img")?.src || "";
      push(bucket, seen, { appmsgid, title, coverUrl });
    }
    return bucket;
  };

  const PAGE_SIZE = 20;
  const MAX_PAGES = 10;
  const all = [];
  const seen = new Set();
  let totalCount = null;
  let complete = false;
  let stalled = false;

  try {
    for (let page = 0; page < MAX_PAGES; page += 1) {
      const begin = page * PAGE_SIZE;
      const res = await fetch(
        `https://mp.weixin.qq.com/cgi-bin/appmsg?begin=${begin}&count=${PAGE_SIZE}&type=77&action=list_ex&token=${encodeURIComponent(token)}&lang=zh_CN`,
        {
          credentials: "include",
          headers: { Accept: "application/json, text/plain, */*" },
        },
      );
      if (!res || res.ok === false) {
        return { ok: false, error: `草稿箱接口返回 HTTP ${res?.status ?? "error"}` };
      }
      const data = await res.json();
      const ret = data?.base_resp?.ret;
      if (ret === 200003 || ret === 200007) return { loginRequired: true };
      if (ret === 200013 || /freq|频繁|captcha|验证/i.test(String(data?.base_resp?.err_msg || ""))) {
        return { captchaRequired: true, error: String(data?.base_resp?.err_msg || "草稿箱接口触发风控") };
      }
      if (ret != null && ret !== 0) {
        return {
          ok: false,
          error: `草稿箱接口返回错误 ret=${ret}${data?.base_resp?.err_msg ? ` (${data.base_resp.err_msg})` : ""}`,
        };
      }
      const rawList = data?.app_msg_list ?? data?.app_msg_info?.item ?? data?.item;
      if (!Array.isArray(rawList)) {
        return { ok: false, error: "草稿箱接口缺少列表字段。" };
      }
      const reportedTotal = Number(
        data?.app_msg_cnt ?? data?.total_count ?? data?.app_msg_info?.file_cnt?.draft_cnt ?? NaN,
      );
      if (Number.isFinite(reportedTotal) && reportedTotal >= 0) {
        totalCount = totalCount == null ? reportedTotal : Math.max(totalCount, reportedTotal);
      }

      const beforeLen = all.length;
      for (const raw of rawList) push(all, seen, raw);
      if (rawList.length >= PAGE_SIZE && all.length === beforeLen) {
        // Full page added zero new IDs: pagination stalled even if server shrunk reportedTotal.
        stalled = true;
        complete = false;
        break;
      }
      if (rawList.length < PAGE_SIZE) {
        complete = invalidCount === 0 && (totalCount == null || all.length >= totalCount);
        break;
      }
      if (totalCount != null && all.length >= totalCount) {
        complete = invalidCount === 0;
        break;
      }
    }
    if (stalled || invalidCount > 0) complete = false;
    else if (!complete && totalCount != null && all.length >= totalCount) complete = true;
    return { ok: true, items: all, totalCount, invalidCount, complete, truncated: !complete };
  } catch (err) {
    const domItems = fromDom();
    if (domItems.length > 0) {
      return { ok: true, items: domItems, totalCount: null, invalidCount, complete: false, truncated: true, source: "dom_fallback" };
    }
    return { ok: false, error: `读取草稿箱接口失败：${String(err?.message || err)}` };
  }
}

/** In-page draft detail reader. Must stay free of module closures. */
export function inspectWechatDraftDetailInPage() {
  const href = String(location.href || "");
  let pageOrigin = String(location.origin || "");
  if (!pageOrigin && href) {
    try {
      pageOrigin = new URL(href).origin;
    } catch {
      pageOrigin = "";
    }
  }
  if (pageOrigin !== "https://mp.weixin.qq.com") {
    return { ok: false, error: `详情核验页来源异常: ${pageOrigin || "unknown"}` };
  }
  if (/bizlogin|scanlogin|loginpage/i.test(href)) {
    return { loginRequired: true };
  }

  const titleEl = document.querySelector("#title, textarea#title, .title-editor__input");
  const titleWrap = document.querySelector(".title-editor__input");
  const proseNodes = [...document.querySelectorAll("#ueditor_0 .ProseMirror, .ProseMirror")].filter(
    (node) => !titleWrap || (node !== titleWrap && !titleWrap.contains(node) && !node.closest?.(".title-editor__input")),
  );
  const prose = proseNodes[0] || document.querySelector("#js_editor");
  const insideEditor = (node) =>
    Boolean(prose && (node === prose || prose.contains?.(node) || node.closest?.("#ueditor_0, .ProseMirror, #js_editor")));

  const captchaWidgets = [
    ...(document.querySelectorAll?.("iframe[src*='captcha'], iframe[src*='tcaptcha'], #tcaptcha_transform, .tcaptcha-transform, #wx_verify, .wx_verify") || []),
  ].filter((node) => !insideEditor(node));
  if (captchaWidgets.length > 0) return { captchaRequired: true };

  // Only inspect modal/dialog chrome outside the editor, or full page when no editor mounted at all.
  const modalNodes = [...(document.querySelectorAll?.("[role='dialog'], [aria-modal='true'], .weui-desktop-dialog, .dialog_wrp") || [])]
    .filter((node) => {
      if (prose && (node === prose || node.contains?.(prose) || prose.contains?.(node))) return false;
      const rect = node.getBoundingClientRect?.();
      return !rect || (rect.width > 0 && rect.height > 0);
    });
  const modalText = modalNodes.map((n) => String(n.innerText || n.textContent || "")).join("\n");
  if (/扫码登录|请使用微信扫描/.test(modalText)) return { loginRequired: true };
  if (/人机验证|安全验证|滑动验证|拖动滑块|图形验证码/.test(modalText)) return { captchaRequired: true };
  if (!titleEl && !prose) {
    const pageText = String(document.body?.innerText || "");
    if (/扫码登录|请使用微信扫描/.test(pageText)) return { loginRequired: true };
    if (/人机验证|安全验证|滑动验证|拖动滑块|图形验证码/.test(pageText)) return { captchaRequired: true };
  }

  const urlAppMsgId = href.match(/[?&]appmsgid=(\d+)/i)?.[1] || "";
  const cgiAppMsgId = String(
    globalThis.wx?.cgiData?.appmsgid ??
    globalThis.cgiData?.appmsgid ??
    document.querySelector("input[name='appmsgid']")?.value ??
    "",
  ).trim();
  const actualAppMsgId = /^\d+$/.test(cgiAppMsgId) ? cgiAppMsgId : urlAppMsgId;
  const bodyText = (prose?.innerText || "").trim();
  const images = [...(prose?.querySelectorAll("img") || [])]
    .map((img) => img.getAttribute("src") || "")
    .filter(Boolean);
  const mmbizImageCount = images.filter((src) => {
    try {
      const parsed = new URL(String(src || ""), location.origin || "https://mp.weixin.qq.com");
      if (parsed.protocol !== "https:" && parsed.protocol !== "http:") return false;
      const host = parsed.hostname.toLowerCase();
      if (host === "mmbiz.qpic.cn" || host === "mmbiz.qlogo.cn") return true;
      if (host.endsWith(".qpic.cn") && parsed.pathname.toLowerCase().startsWith("/mmbiz")) return true;
      if (host === "mp.weixin.qq.com" && parsed.pathname.toLowerCase().startsWith("/mmbiz/")) return true;
      return false;
    } catch {
      return false;
    }
  }).length;
  const coverImg = document.querySelector("#js_cover_area img, .js_cover_preview img, .appmsg_thumb img");
  const coverUrl = coverImg?.src || "";
  const digestEl = document.querySelector("#js_description, textarea.js_desc, textarea[name='digest']");
  const digest = digestEl?.value || digestEl?.textContent || "";
  const published = document.documentElement?.getAttribute("data-pagelens-published") === "true";
  return {
    appmsgid: actualAppMsgId,
    title: (titleEl?.value || titleEl?.textContent || "").trim(),
    bodyText,
    bodyChars: Array.from(bodyText).length,
    h2Count: prose?.querySelectorAll("h2").length || 0,
    tableCount: prose?.querySelectorAll("table").length || 0,
    preCount: prose?.querySelectorAll("pre").length || 0,
    images,
    mmbizImageCount,
    coverUrl,
    coverPresent: Boolean(coverUrl),
    digest: String(digest || "").trim(),
    published,
  };
}

async function readDraftListWithScript(chromeApi, tabId) {
  const [packet] = await executeInTab(chromeApi, tabId, readWechatDraftListInPage, []);
  return packet?.result;
}

async function inspectDraftWithScript(chromeApi, tabId) {
  const [packet] = await executeInTab(chromeApi, tabId, inspectWechatDraftDetailInPage, []);
  return packet?.result;
}

export async function readWechatDraftListWithMeta({ chromeApi, token, ownership, waitForTab, readListFn, windowId = null, requireWindowId = false } = {}) {
  const tab = await openVerifyTab({
    chromeApi,
    url: buildWechatDraftListUrl(token),
    ownership,
    purpose: "draft_list",
    waitForTab,
    windowId,
    requireWindowId,
  });
  const raw = typeof readListFn === "function"
    ? await readListFn({ chromeApi, token, tab, ownership, purpose: "draft_list" })
    : await readDraftListWithScript(chromeApi, tab.id);
  const parsed = interpretProbe(raw);
  if (parsed.errorCode) throw coded(parsed.errorCode, parsed.error);
  return {
    items: parsed.items,
    complete: parsed.complete === true,
    truncated: parsed.truncated === true,
    totalCount: parsed.totalCount ?? null,
  };
}

export async function readWechatDraftList(options = {}) {
  const { items } = await readWechatDraftListWithMeta(options);
  return items;
}

export async function inspectWechatDraftDetail({ chromeApi, token, appmsgid, ownership, waitForTab, inspectFn, windowId = null, requireWindowId = false } = {}) {
  const id = String(appmsgid || "");
  const tab = await openVerifyTab({
    chromeApi,
    url: buildWechatDraftEditUrl(token, id),
    ownership,
    purpose: "draft_detail",
    waitForTab,
    windowId,
    requireWindowId,
  });
  const raw = typeof inspectFn === "function"
    ? await inspectFn({ chromeApi, token, appmsgid: id, tab, ownership, purpose: "draft_detail" })
    : await inspectDraftWithScript(chromeApi, tab.id);
  if (raw?.loginRequired === true || raw?.code === ARTICLE_ERROR_CODES.WECHAT_LOGIN_REQUIRED) {
    throw coded(ARTICLE_ERROR_CODES.WECHAT_LOGIN_REQUIRED, raw.error || "微信公众号登录态失效。");
  }
  if (raw?.captchaRequired === true || raw?.code === ARTICLE_ERROR_CODES.CAPTCHA_REQUIRED) {
    throw coded(ARTICLE_ERROR_CODES.CAPTCHA_REQUIRED, raw.error || "微信公众号要求人工安全验证。");
  }
  if (!raw || typeof raw !== "object" || raw.ok === false) {
    throw coded(ARTICLE_ERROR_CODES.VERIFY_MISMATCH, raw?.error || "无法读取草稿详情。");
  }
  return normalizeDraftDetail(id, raw);
}

function review(extra) {
  return {
    verified: false,
    status: ARTICLE_STATES.NEEDS_REVIEW,
    mismatches: [],
    warnings: [],
    ...extra,
  };
}

function hardStop(code, reason, error) {
  return {
    verified: false,
    status: ARTICLE_STATES.FAILED,
    code,
    reason,
    error,
    mismatches: [],
    warnings: [],
  };
}

function fromReadError(err) {
  const safeMessage = redactWechatTokens(String(err?.message || err));
  if (err?.code === ARTICLE_ERROR_CODES.WECHAT_LOGIN_REQUIRED) {
    return hardStop(ARTICLE_ERROR_CODES.WECHAT_LOGIN_REQUIRED, "login_required", safeMessage);
  }
  if (err?.code === ARTICLE_ERROR_CODES.CAPTCHA_REQUIRED) {
    return hardStop(ARTICLE_ERROR_CODES.CAPTCHA_REQUIRED, "captcha_required", safeMessage);
  }
  return review({
    code: err?.code || ARTICLE_ERROR_CODES.VERIFY_MISMATCH,
    reason: "list_read_failed",
    error: safeMessage,
  });
}

function compareDetail(detail, expected, warnings, expectedAppMsgId) {
  const mismatches = [];
  const expectedId = String(expectedAppMsgId || "").trim();
  const actualId = String(detail?.appmsgid || "").trim();
  if (!expectedId || actualId !== expectedId) {
    mismatches.push({ field: "appmsgid", expected: expectedId, actual: actualId });
  }
  const title = String(expected?.title || "");
  if (detail.title.trim() !== title.trim()) {
    mismatches.push({ field: "title", expected: title, actual: detail.title });
  }
  const minBodyChars = Number(expected?.minBodyChars);
  if (Number.isFinite(minBodyChars) && detail.bodyChars < minBodyChars) {
    mismatches.push({ field: "bodyChars", expected: minBodyChars, actual: detail.bodyChars });
  }
  const anchors = Array.isArray(expected?.bodyAnchors) ? expected.bodyAnchors.filter(Boolean) : [];
  if (anchors.length > 0) {
    const normalizedBody = normalizeCompareText(detail.bodyText);
    const missingAnchors = anchors.filter((anchor) => !normalizedBody.includes(normalizeCompareText(anchor)));
    const matched = anchors.length - missingAnchors.length;
    if (missingAnchors.length > 0) {
      mismatches.push({
        field: "bodyContent",
        expected: anchors,
        missing: missingAnchors,
        matched,
        needed: anchors.length,
        actualPreview: normalizedBody.slice(0, 60),
      });
    }
  }
  const expectedImages = Number(expected?.expectedImages);
  if (Number.isFinite(expectedImages) && expectedImages > 0) {
    if (!(detail.mmbizImageCount > 0)) {
      mismatches.push({ field: "mmbizImageCount", expected: ">0", actual: detail.mmbizImageCount });
    } else if (detail.mmbizImageCount < expectedImages || detail.images.length > detail.mmbizImageCount) {
      warnings.push({
        field: "images",
        reason: "images_not_fully_rehosted",
        mmbizImageCount: detail.mmbizImageCount,
        expectedImages,
        imageCount: detail.images.length,
      });
    }
  }
  if (expected?.coverPolicy === "required" && detail.coverPresent !== true) {
    mismatches.push({ field: "coverPresent", expected: true, actual: detail.coverPresent });
  }
  if (detail.published !== false) {
    mismatches.push({ field: "published", expected: false, actual: detail.published });
  }
  return mismatches;
}

/**
 * Read the draft box, bind one appmsgid, then re-open that draft and check it.
 * A known candidate is never replaced by a title guess. Several new title matches stay unresolved.
 */
export async function verifyWechatDraft({
  expected,
  baselineIds = new Set(),
  candidateAppMsgId = null,
  allowExistingDraft = false,
  chromeApi,
  token,
  ownership,
  waitForTab,
  readListFn,
  inspectFn,
  windowId = null,
  requireWindowId = false,
} = {}) {
  const warnings = [];
  let listResult;
  try {
    listResult = await readWechatDraftListWithMeta({ chromeApi, token, ownership, waitForTab, readListFn, windowId, requireWindowId });
  } catch (err) {
    return fromReadError(err);
  }
  const items = listResult.items;

  const known = new Set(asIdSet(baselineIds));
  const candidate = candidateAppMsgId == null || candidateAppMsgId === "" ? "" : String(candidateAppMsgId);
  let appmsgid = "";
  let listedInDraftBox = false;

  if (candidate) {
    if (allowExistingDraft !== true && known.has(candidate)) {
      return review({
        code: ARTICLE_ERROR_CODES.VERIFY_MISMATCH,
        reason: "candidate_in_baseline",
        appmsgid: candidate,
        editUrl: stripWechatTokenFromUrl(buildWechatDraftEditUrl(token, candidate)),
        readback: { listedInDraftBox: true, appmsgid: candidate, published: false },
        mismatches: [{ field: "appmsgid", expected: "new_draft_not_in_baseline", actual: candidate }],
      });
    }
    listedInDraftBox = items.some((item) => item.appmsgid === candidate && item.isDraft !== false);
    if (!listedInDraftBox) {
      if (listResult.truncated === true || listResult.complete !== true) {
        return review({
          code: ARTICLE_ERROR_CODES.VERIFY_MISMATCH,
          reason: "draft_list_truncated",
          appmsgid: candidate,
          editUrl: stripWechatTokenFromUrl(buildWechatDraftEditUrl(token, candidate)),
          readback: { listedInDraftBox: false, appmsgid: candidate, published: false, truncated: true },
        });
      }
      return review({
        code: ARTICLE_ERROR_CODES.VERIFY_MISMATCH,
        reason: "draft_not_listed",
        appmsgid: candidate,
        editUrl: stripWechatTokenFromUrl(buildWechatDraftEditUrl(token, candidate)),
        readback: { listedInDraftBox: false, appmsgid: candidate, published: false },
        mismatches: [{ field: "listedInDraftBox", expected: true, actual: false }],
      });
    }
    appmsgid = candidate;
  } else {
    if (listResult.truncated === true || listResult.complete !== true) {
      return review({
        code: ARTICLE_ERROR_CODES.VERIFY_MISMATCH,
        reason: "draft_list_truncated",
        readback: { listedInDraftBox: false, published: false, truncated: true },
      });
    }
    const title = String(expected?.title || "").trim();
    const fresh = items.filter((item) => item.isDraft !== false && !known.has(item.appmsgid) && item.title.trim() === title);
    if (fresh.length === 0) {
      return review({
        code: ARTICLE_ERROR_CODES.VERIFY_MISMATCH,
        reason: "draft_not_found",
        readback: { listedInDraftBox: false, published: false },
      });
    }
    if (fresh.length > 1) {
      return review({
        code: ARTICLE_ERROR_CODES.AMBIGUOUS_DRAFT_CANDIDATES,
        reason: "multiple_matching_new_drafts",
        candidates: fresh.map((item) => item.appmsgid),
        readback: { listedInDraftBox: false, published: false, candidates: fresh.map((item) => item.appmsgid) },
      });
    }
    appmsgid = fresh[0].appmsgid;
    listedInDraftBox = true;
  }

  let detail;
  try {
    detail = await inspectWechatDraftDetail({ chromeApi, token, appmsgid, ownership, waitForTab, inspectFn, windowId, requireWindowId });
  } catch (err) {
    const stopped = fromReadError(err);
    return {
      ...stopped,
      reason: stopped.reason === "list_read_failed" ? "detail_read_failed" : stopped.reason,
      appmsgid,
      editUrl: stripWechatTokenFromUrl(buildWechatDraftEditUrl(token, appmsgid)),
    };
  }

  const mismatches = compareDetail(detail, expected, warnings, appmsgid);
  const readback = { ...detail, listedInDraftBox };
  const editUrl = stripWechatTokenFromUrl(buildWechatDraftEditUrl(token, appmsgid));
  if (mismatches.length) {
    return {
      verified: false,
      status: ARTICLE_STATES.NEEDS_REVIEW,
      code: ARTICLE_ERROR_CODES.VERIFY_MISMATCH,
      appmsgid,
      editUrl,
      readback,
      mismatches,
      warnings,
    };
  }
  return {
    verified: true,
    status: ARTICLE_STATES.DRAFT_VERIFIED,
    code: null,
    appmsgid,
    editUrl,
    readback,
    mismatches: [],
    warnings,
  };
}
