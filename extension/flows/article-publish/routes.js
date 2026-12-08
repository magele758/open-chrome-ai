/**
 * WeChat MP URL predicates and draft-box builders.
 * Origin comes from ./contracts.js. New-draft shape matches the locked COSE editor URL.
 */

import { WECHAT_ORIGIN } from "./contracts.js";

function parseUrl(url) {
  try {
    return new URL(String(url || ""));
  } catch {
    return null;
  }
}

export function isWechatOriginUrl(url) {
  const parsed = parseUrl(url);
  return Boolean(parsed && parsed.origin === WECHAT_ORIGIN);
}

export function isWechatLoginUrl(url) {
  const parsed = parseUrl(url);
  if (!parsed || parsed.origin !== WECHAT_ORIGIN) return false;
  const path = parsed.pathname.replace(/\/+$/, "") || "/";
  if (path === "/" || path === "/cgi-bin/loginpage" || path === "/cgi-bin/login") return true;
  return /bizlogin|scanlogin|\/login\b/i.test(path);
}

export function isWechatDraftEditorUrl(url) {
  const parsed = parseUrl(url);
  if (!parsed || parsed.origin !== WECHAT_ORIGIN) return false;
  if (!parsed.pathname.includes("/cgi-bin/appmsg")) return false;
  const action = parsed.searchParams.get("action") || "";
  if (action === "list" || action === "list_card") return false;
  const view = parsed.searchParams.get("t") || "";
  const type = parsed.searchParams.get("type") || "";
  if (view.includes("appmsg_edit") || action === "edit") return true;
  return type === "77" || type === "10";
}

export function extractWechatToken(url) {
  const parsed = parseUrl(url);
  if (!parsed || parsed.origin !== WECHAT_ORIGIN) return "";
  const token = parsed.searchParams.get("token") || "";
  return /^\d+$/.test(token) ? token : "";
}

export function extractAppMsgId(url) {
  if (!isWechatOriginUrl(url)) return "";
  const matched = String(url).match(/[?&]appmsgid=(\d+)/i);
  return matched ? matched[1] : "";
}

function query(pairs) {
  return pairs.map(([key, value]) => `${key}=${value}`).join("&");
}

export function buildWechatDraftListUrl(token, { begin = 0, count = 10 } = {}) {
  const safeBegin = Number.isFinite(Number(begin)) ? Number(begin) : 0;
  const safeCount = Number.isFinite(Number(count)) ? Number(count) : 10;
  const qs = query([
    ["begin", safeBegin],
    ["count", safeCount],
    ["type", "77"],
    ["action", "list_card"],
    ["token", encodeURIComponent(String(token ?? ""))],
    ["lang", "zh_CN"],
  ]);
  return `${WECHAT_ORIGIN}/cgi-bin/appmsg?${qs}`;
}

export function buildWechatDraftEditUrl(token, appmsgid) {
  const qs = query([
    ["t", "media/appmsg_edit_v2"],
    ["action", "edit"],
    ["type", "10"],
    ["appmsgid", encodeURIComponent(String(appmsgid ?? ""))],
    ["token", encodeURIComponent(String(token ?? ""))],
    ["lang", "zh_CN"],
  ]);
  return `${WECHAT_ORIGIN}/cgi-bin/appmsg?${qs}`;
}

export function buildWechatNewDraftUrl(token) {
  const qs = query([
    ["t", "media/appmsg_edit_v2"],
    ["action", "edit"],
    ["isNew", "1"],
    ["type", "10"],
    ["token", encodeURIComponent(String(token ?? ""))],
    ["lang", "zh_CN"],
  ]);
  return `${WECHAT_ORIGIN}/cgi-bin/appmsg?${qs}`;
}

function decodeOnce(text) {
  return String(text || "").replace(/%([0-9a-fA-F]{2})/g, (full, hex) => {
    const byte = parseInt(hex, 16);
    return byte >= 0x20 && byte <= 0x7e ? String.fromCharCode(byte) : full;
  });
}

function safeDecodeSegment(text, maxPasses = 8) {
  let out = String(text || "");
  for (let i = 0; i < maxPasses; i += 1) {
    if (!out.includes("%")) break;
    const next = decodeOnce(out);
    if (next === out) break;
    out = next;
  }
  return out;
}

function isTokenAssignment(segment) {
  if (/^token=/i.test(segment)) return true;
  if (!segment.includes("%")) return false;
  return /^token=/i.test(safeDecodeSegment(segment));
}

function hasAnyToken(text) {
  const str = String(text || "");
  if (/token=/i.test(str)) return true;
  if (!str.includes("%")) return false;
  return /token=/i.test(safeDecodeSegment(str));
}

function scrubMaybeEncodedValue(val, depth) {
  const str = String(val || "");
  if (depth >= 8) return str;
  const trimmed = str.trim();
  if (/^https?:\/\//i.test(trimmed) && !/\s/.test(trimmed)) {
    return stripWechatTokenFromUrl(trimmed, depth + 1);
  }
  if (/token=/i.test(str)) {
    return scrubTokenSegments(str, depth + 1);
  }
  if (str.includes("%") && hasAnyToken(str)) {
    const once = decodeOnce(str);
    if (once !== str) {
      return encodeURIComponent(scrubMaybeEncodedValue(once, depth + 1));
    }
  }
  return str;
}

function scrubTokenSegments(text, depth = 0) {
  const SENTINEL = "\u0000PL_REDACTED_TOK\u0000";
  let scrubbed = String(text || "").replace(/token=\[REDACTED\]/gi, SENTINEL);
  scrubbed = scrubbed.replace(
    /([#?&])((?:[^#&?\s"'`(\[{<）)\]}>,;\u0000:]|:(?!\u0000))+)/g,
    (full, sep, pair) => {
      if (isTokenAssignment(pair)) {
        return `${sep}${SENTINEL}`;
      }
      if (depth < 8 && pair.includes("%") && hasAnyToken(pair)) {
        const eqIdx = pair.indexOf("=");
        if (eqIdx > 0) {
          const key = pair.slice(0, eqIdx);
          const rawVal = pair.slice(eqIdx + 1);
          const onceVal = decodeOnce(rawVal);
          if (onceVal !== rawVal) {
            const cleanVal = scrubMaybeEncodedValue(onceVal, depth + 1);
            return `${sep}${key}=${encodeURIComponent(cleanVal)}`;
          }
          return `${sep}${key}=${scrubMaybeEncodedValue(rawVal, depth + 1)}`;
        }
        const oncePair = decodeOnce(pair);
        if (oncePair !== pair) {
          return `${sep}${encodeURIComponent(scrubMaybeEncodedValue(oncePair, depth + 1))}`;
        }
      }
      return full;
    },
  );
  // Also redact standalone or colon-prefixed token fragments (e.g. "[token%3D123456]", "err:token=abc:def") outside URLs.
  scrubbed = scrubbed.replace(
    /(^|[\s"'`(\[{<（,;:])((?:[^#&?\s"'`(\[{<）)\]}>,;\u0000:]|:(?!\u0000))+)/g,
    (full, lead, chunk) => {
      if (isTokenAssignment(chunk)) {
        return `${lead}${SENTINEL}`;
      }
      let colonIdx = chunk.indexOf(":");
      while (colonIdx !== -1) {
        if (isTokenAssignment(chunk.slice(colonIdx + 1))) {
          return `${lead}${chunk.slice(0, colonIdx + 1)}${SENTINEL}`;
        }
        colonIdx = chunk.indexOf(":", colonIdx + 1);
      }
      if (depth < 8 && chunk.includes("%") && hasAnyToken(chunk)) {
        const once = decodeOnce(chunk);
        if (once !== chunk) {
          return `${lead}${encodeURIComponent(scrubMaybeEncodedValue(once, depth + 1))}`;
        }
      }
      return full;
    },
  );
  return scrubbed.replaceAll(SENTINEL, "token=[REDACTED]");
}

function stripTokenParamsFromParsedUrl(parsed, depth = 0) {
  const rebuilt = new URLSearchParams();
  for (const [key, val] of parsed.searchParams.entries()) {
    const decodedKey = safeDecodeSegment(key);
    if (/^token(?:=|$)/i.test(key) || /^token(?:=|$)/i.test(decodedKey)) {
      continue;
    }
    if (depth < 8 && hasAnyToken(val)) {
      rebuilt.append(key, scrubMaybeEncodedValue(val, depth));
    } else {
      rebuilt.append(key, val);
    }
  }
  parsed.search = rebuilt.toString();
  if (parsed.hash) {
    parsed.hash = scrubTokenSegments(parsed.hash, depth);
  }
  return parsed.toString();
}

/** Remove session token from any URL before persisting or returning in receipts/tools. */
export function stripWechatTokenFromUrl(url, depth = 0) {
  const raw = String(url || "").trim();
  if (!raw) return "";
  const parsed = parseUrl(raw);
  if (!parsed || (parsed.protocol !== "http:" && parsed.protocol !== "https:")) {
    return scrubTokenSegments(raw, depth);
  }
  return stripTokenParamsFromParsedUrl(parsed, depth);
}

/** Recursively strip WeChat session tokens from any stored or returned receipt/error/metadata tree. */
export function redactWechatTokens(value, seen = new WeakMap()) {
  if (typeof value === "string") {
    if (!hasAnyToken(value)) return value;
    const trimmed = value.trim();
    if (/^https?:\/\//i.test(trimmed) && !/\s/.test(trimmed)) {
      const parsed = parseUrl(trimmed);
      if (parsed) return stripTokenParamsFromParsedUrl(parsed);
      return stripWechatTokenFromUrl(trimmed);
    }
    return scrubTokenSegments(value);
  }
  if (!value || typeof value !== "object") return value;
  if (seen.has(value)) return seen.get(value);
  if (Array.isArray(value)) {
    const out = [];
    seen.set(value, out);
    for (const item of value) out.push(redactWechatTokens(item, seen));
    return out;
  }
  const out = {};
  seen.set(value, out);
  for (const [key, val] of Object.entries(value)) {
    if (key.toLowerCase() === "token") continue;
    out[key] = redactWechatTokens(val, seen);
  }
  return out;
}
