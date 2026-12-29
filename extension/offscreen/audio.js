import { captureWithRecorder, getTabStream, playThrough } from "../lib/tab-audio-record.js";
import { createInterpretHost } from "../lib/interpret-host.js";
import { flushDebugLog, installNativeDebugLogSink, setDebugLogContext } from "../lib/debug-log.js";
import { COSE_OFFSCREEN_MESSAGES } from "../flows/article-publish/contracts.js";

setDebugLogContext({ surfaceMode: "offscreen", source: "pagelens-offscreen" });

let session = null;
let realtimeBusy = false;
const offscreenBusyChecks = new Set();

export function registerOffscreenBusyCheck(check) {
  if (typeof check !== "function") return () => {};
  offscreenBusyChecks.add(check);
  return () => {
    offscreenBusyChecks.delete(check);
  };
}

export function isRealtimeBusy() {
  if (realtimeBusy) return true;
  for (const check of offscreenBusyChecks) {
    try {
      if (check()) return true;
    } catch {
      /* ignore a failing extra predicate */
    }
  }
  return false;
}

export function setRealtimeBusy(flag) {
  realtimeBusy = Boolean(flag);
}

async function start(streamId) {
  if (session) throw new Error("已在录音");
  if (!streamId) throw new Error("缺少 streamId");
  const stream = await getTabStream(streamId);
  const playback = playThrough(stream);
  const rec = captureWithRecorder(stream);
  session = { stream, playback, rec };
}

async function stop() {
  if (!session) throw new Error("没有在录音");
  const { stream, playback, rec } = session;
  session = null;
  try {
    const result = await rec.stop();
    const buffer = await result.blob.arrayBuffer();
    return { ok: true, mime: result.mime, buffer, seconds: result.seconds };
  } finally {
    playback.dispose();
    stream.getTracks().forEach((t) => t.stop());
  }
}

const COSE_OFFSCREEN_TYPES = new Set(Object.values(COSE_OFFSCREEN_MESSAGES));

function cosePayload(msg) {
  return msg?.payload && typeof msg.payload === "object" ? msg.payload : {};
}

const COSE_ALLOWED_FETCH_HOST_RE =
  /(?:^|\.)(?:zhihu\.com|xiaohongshu\.com|bilibili\.com|douyin\.com|juejin\.cn|csdn\.net|toutiao\.com|163\.com|weixin\.qq\.com|cnblogs\.com|51cto\.com)$/i;

function assertAllowedCoseFetchUrl(raw) {
  let parsed;
  try {
    parsed = new URL(String(raw || ""));
  } catch {
    throw new Error("无效的检测 URL");
  }
  if (parsed.protocol !== "https:" || !COSE_ALLOWED_FETCH_HOST_RE.test(parsed.hostname)) {
    throw new Error(`拒绝访问非白名单平台地址：${parsed.hostname || raw}`);
  }
  return parsed.href;
}

/** API fetch with cookies. Mirrors COSE offscreen handleApiFetch; does not touch recording. */
async function handleCoseApiFetch(payload) {
  let url;
  try {
    url = assertAllowedCoseFetchUrl(payload?.url);
  } catch (err) {
    return { error: err?.message || String(err) };
  }
  try {
    const resp = await fetch(url, {
      method: payload.method || "GET",
      credentials: "include",
      headers: payload.headers || {},
      redirect: payload.redirect || "follow",
    });
    const status = resp.status;
    const finalUrl = resp.url;
    let body = null;
    if (payload.responseType === "json") {
      try {
        body = await resp.json();
      } catch {
        body = null;
      }
    } else {
      body = await resp.text();
    }
    return { status, url: finalUrl, body };
  } catch (err) {
    return { error: err?.message || String(err) };
  }
}

/** Warm-up GET so the document context restores session cookies. */
async function handleCoseWarmFetch(payload) {
  let url;
  try {
    url = assertAllowedCoseFetchUrl(payload?.url);
  } catch (err) {
    return { error: err?.message || String(err) };
  }
  try {
    const resp = await fetch(url, {
      method: "GET",
      credentials: "include",
      redirect: payload.redirect || "follow",
    });
    const text = await resp.text();
    return { status: resp.status, url: resp.url, length: text.length };
  } catch (err) {
    return { error: err?.message || String(err) };
  }
}

/** Xiaohongshu creator user-info probe. Same response shape as COSE offscreen.js. */
async function handleDetectXiaohongshu() {
  try {
    const resp = await fetch("https://creator.xiaohongshu.com/api/galaxy/user/info", {
      method: "GET",
      credentials: "include",
      headers: { Accept: "application/json" },
    });
    if (!resp.ok) return { loggedIn: false };
    const data = await resp.json();
    if (data?.success === true && data?.code === 0 && data?.data?.userId) {
      return {
        loggedIn: true,
        username: data.data.userName || data.data.redId || "",
        avatar: data.data.userAvatar || "",
        userId: data.data.userId,
      };
    }
    return { loggedIn: false };
  } catch (err) {
    return { loggedIn: false, error: err?.message || String(err) };
  }
}

async function handleDetectCnblogs() {
  try {
    const resp = await fetch("https://account.cnblogs.com/user/userinfo", {
      method: "GET",
      credentials: "include",
      headers: { Accept: "application/json" },
    });
    if (!resp.ok) return { loggedIn: false };
    const data = await resp.json();
    if (!data?.spaceUserId) return { loggedIn: false };
    const username = data.displayName || "";
    let avatar = data.iconName || "";
    if (avatar && !avatar.startsWith("http")) avatar = `https:${avatar}`;
    return { loggedIn: true, username, avatar };
  } catch (err) {
    return { loggedIn: false, error: err?.message || String(err) };
  }
}

async function handleDetectCto51() {
  try {
    const resp = await fetch("https://home.51cto.com/space", { credentials: "include" });
    const html = await resp.text();
    const doc = new DOMParser().parseFromString(html, "text/html");
    const avatarEl = doc.querySelector("img[alt='头像']");
    const avatar = avatarEl ? avatarEl.getAttribute("src") : "";
    let uid = "";
    if (avatar) {
      const match = avatar.match(/uid=(\d+)/);
      if (match) uid = match[1];
    }
    const nameEl = doc.querySelector("div.name > a");
    const username = nameEl ? nameEl.textContent.trim() : "";
    if (!username && !uid) {
      const title = doc.querySelector("title")?.textContent || "";
      return { loggedIn: false, _debug: { status: resp.status, url: resp.url, htmlLen: html.length, title } };
    }
    return { loggedIn: true, username, avatar, uid };
  } catch (err) {
    return { loggedIn: false, error: err?.message || String(err) };
  }
}

async function handleCoseOffscreenMessage(msg) {
  if (msg?.type === COSE_OFFSCREEN_MESSAGES.PING) return { ok: true, pong: true };
  if (msg?.type === COSE_OFFSCREEN_MESSAGES.API_FETCH) {
    return { ok: true, data: await handleCoseApiFetch(cosePayload(msg)) };
  }
  if (msg?.type === COSE_OFFSCREEN_MESSAGES.WARM_FETCH) {
    return { ok: true, data: await handleCoseWarmFetch(cosePayload(msg)) };
  }
  if (msg?.type === COSE_OFFSCREEN_MESSAGES.DETECT_XIAOHONGSHU) {
    return { ok: true, data: await handleDetectXiaohongshu() };
  }
  if (msg?.type === COSE_OFFSCREEN_MESSAGES.DETECT_CNBLOGS) {
    return { ok: true, data: await handleDetectCnblogs() };
  }
  if (msg?.type === COSE_OFFSCREEN_MESSAGES.DETECT_CTO51) {
    return { ok: true, data: await handleDetectCto51() };
  }
  return { ok: false, error: `未处理的 offscreen 消息 ${msg?.type || ""}` };
}

chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  if (msg?.type === "pl.offscreen.start") {
    start(msg.streamId)
      .then(() => sendResponse({ ok: true }))
      .catch((err) => sendResponse({ ok: false, error: err?.message || String(err) }));
    return true;
  }
  if (msg?.type === "pl.offscreen.stop") {
    stop()
      .then(sendResponse)
      .catch((err) => sendResponse({ ok: false, error: err?.message || String(err) }));
    return true;
  }
  if (COSE_OFFSCREEN_TYPES.has(msg?.type)) {
    if (_sender?.id && chrome.runtime?.id && _sender.id !== chrome.runtime.id) return false;
    handleCoseOffscreenMessage(msg)
      .then(sendResponse)
      .catch((err) => sendResponse({ ok: false, error: err?.message || String(err) }));
    return true;
  }
  if (msg?.type === "pl.realtime.busy" || msg?.type === "pl.realtime.status") {
    if (_sender?.id && chrome.runtime?.id && _sender.id !== chrome.runtime.id) return false;
    if (msg.type === "pl.realtime.busy") {
      if (typeof msg.busy === "boolean") setRealtimeBusy(msg.busy);
      else if (typeof msg.active === "boolean") setRealtimeBusy(msg.active);
      else setRealtimeBusy(Boolean(msg.busy ?? msg.active));
    }
    sendResponse({ ok: true, busy: isRealtimeBusy() });
    return true;
  }
  return false;
});

createInterpretHost({ isBusy: () => Boolean(session) || isRealtimeBusy() });
installNativeDebugLogSink({ source: "pagelens-offscreen" });
if (typeof window !== "undefined") {
  window.addEventListener("pagehide", () => {
    flushDebugLog();
  });
}
