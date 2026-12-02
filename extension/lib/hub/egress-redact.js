/**
 * 出站脱敏与 E0 硬过滤：确保密钥、凭据、私密路径、Cookie/Auth/Storage/密码框/无痕页内容
 * 在送往任何本机或外部 Agent 之前被确定性剥离。纯函数，零外部依赖。
 */

const PEM_PRIVATE_KEY_RE =
  /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g;

const PAGELENS_TOKEN_RE = /(?<![A-Za-z0-9_-])plk_[A-Za-z0-9_-]{43}(?![A-Za-z0-9_-])/g;

const SK_API_KEY_RE =
  /(?<![A-Za-z0-9_-])sk-(?:ant-[A-Za-z0-9_-]*|proj-|svcacct-|or-v1-|live-|test-)?[A-Za-z0-9_-]{16,}(?![A-Za-z0-9_-])/g;

const GITHUB_TOKEN_RE =
  /(?<![A-Za-z0-9_-])(?:gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,})(?![A-Za-z0-9_-])/g;

const AWS_ACCESS_KEY_RE = /(?<![A-Z0-9])AKIA[0-9A-Z]{16}(?![A-Z0-9])/g;

const SLACK_TOKEN_RE = /(?<![A-Za-z0-9_-])xox[abprs]-[A-Za-z0-9-]{10,}(?![A-Za-z0-9_-])/g;

const GOOGLE_API_KEY_RE = /(?<![A-Za-z0-9_-])AIza[0-9A-Za-z_-]{35}(?![A-Za-z0-9_-])/g;

const JWT_CANDIDATE_RE =
  /(?<![A-Za-z0-9_-])([A-Za-z0-9_-]{6,})\.([A-Za-z0-9_-]{6,})\.([A-Za-z0-9_-]{6,})(?![A-Za-z0-9_-])/g;

const BEARER_RE = /\b(Bearer)\s+([A-Za-z0-9._~+/=-]{8,})/gi;

const INLINE_SECRET_RE =
  /(["']?\b(?:password|passwd|secret|api[_-]?key|apikey|access[_-]?token|auth[_-]?token|client[_-]?secret|private[_-]?key|token)\b["']?\s*[:=]\s*)(?:"([^"\r\n]+)"|'([^'\r\n]+)'|([^\s,;}\])"'<>]+))/gi;

// 带空格的浏览器凭据库路径（Chrome Login Data / Cookies）
const BROWSER_DB_PATH_RE =
  /(?:(?:~|\/|[A-Za-z]:\\)[^\r\n"'`<>{}|]*?[/\\](?:Login Data|Cookies)|(?:Default|Profile\s+\d+)[/\\](?:Login Data|Cookies)|\bLogin Data\b)(?=$|[\s"'`,;)}\]:])/g;

// 敏感目录或文件（.ssh / .aws / .gnupg / .kube / .env / *.pem / *.key）— 线性 O(N) token 扫描，避免超长无空格串回溯
const PATH_TOKEN_RE = /(?:https?:\/\/|[A-Za-z]:\\)?[^\s"'`<>{}|,;)}\]:]+/g;
const SENSITIVE_DIR_SEGMENTS = new Set([".ssh", ".aws", ".gnupg", ".kube"]);

function isSensitivePathToken(token) {
  if (!token || /^https?:\/\//i.test(token)) return false;
  if (!token.includes(".")) return false;
  const parts = token.split(/[/\\]/);
  for (let i = 0; i < parts.length; i += 1) {
    if (SENSITIVE_DIR_SEGMENTS.has(parts[i].toLowerCase())) return true;
  }
  const last = parts[parts.length - 1];
  if (/^\.env(?:\.[A-Za-z0-9_.-]+)?$/i.test(last)) return true;
  if (/^[A-Za-z0-9_.-]+\.(?:pem|key)$/i.test(last)) return true;
  return false;
}

function replaceSensitivePaths(text, onMatch) {
  if (!text || !text.includes(".")) return text;
  return text.replace(PATH_TOKEN_RE, (token) => {
    if (!isSensitivePathToken(token)) return token;
    if (typeof onMatch === "function") onMatch(token);
    return "[REDACTED_PATH]";
  });
}

function hasBrowserDbPath(text) {
  return Boolean(text && (text.includes("Login Data") || text.includes("Cookies")));
}

const HOME_DIR_RE = /\/(?:Users|home)\/[^/\s"'`<>|]+\//g;

const EMAIL_RE = /\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g;
const PHONE_RE = /(?<!\d)(?:\+?\d{1,3}[\s.-]?)?(?:\(\d{2,4}\)|\d{2,4})[\s.-]?\d{3,4}[\s.-]?\d{4}(?!\d)/g;

const URL_SPAN_RE = /\b(?:https?|wss?|ftp|file):\/\/[^\s"'`<>()[\]{}]+/gi;
const HIGH_ENTROPY_CANDIDATE_RE = /(?<![A-Za-z0-9_+/\-])[A-Za-z0-9_+/\-]{32,}={0,2}(?![A-Za-z0-9_+/\-=])/g;

const E0_FORBIDDEN_KEY_RE =
  /^(?:cookies?|set[-_]?cookie|document[-_]?cookie|authorization|proxy[-_]?authorization|auth[-_]?headers?|x[-_]?api[-_]?key|x[-_]?auth[-_]?token|local[-_]?storage|session[-_]?storage|storage[-_]?dump|indexed[-_]?db|passwords?|passwd|password[-_]?(?:inputs?|fields?)|credentials|agent[-_]?tokens|agent[-_]?task[-_]?tokens|pagelens[-_]?token|token[-_]?plaintext)$/i;

const E0_HEADER_LINE_RE =
  /^[ \t]*(?:Authorization|Proxy-Authorization|Cookie|Set-Cookie|X-Api-Key|X-Auth-Token)\s*:\s*[^\r\n]+/gim;

const E0_PASSWORD_HTML_RE = /<input\b[^>]*\btype\s*=\s*["']?password["']?[^>]*>/gi;

const INCOGNITO_CONTENT_KEYS = new Set([
  "text",
  "pageText",
  "html",
  "selection",
  "screenshot",
  "screenshotRef",
  "screenshotDataUrl",
  "title",
  "url",
  "origin",
  "quotes",
  "history",
  "content",
  "body",
]);

function decodeBase64UrlToText(seg) {
  try {
    const padded = seg.replace(/-/g, "+").replace(/_/g, "/") + "=".repeat((4 - (seg.length % 4)) % 4);
    if (typeof Buffer !== "undefined") return Buffer.from(padded, "base64").toString("utf8");
    return atob(padded);
  } catch {
    return "";
  }
}

function isLikelyJwt(header, payload, sig) {
  if (!header || !payload || !sig) return false;
  if (header.startsWith("eyJ")) return true;
  const decoded = decodeBase64UrlToText(header).trim();
  if (!decoded.startsWith("{") || !decoded.endsWith("}")) return false;
  try {
    const parsed = JSON.parse(decoded);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed);
  } catch {
    return false;
  }
}

/** 计算字符串 Shannon 熵（bits/char） */
export function shannonEntropy(str) {
  const s = String(str || "");
  if (!s.length) return 0;
  const freq = new Map();
  for (let i = 0; i < s.length; i += 1) {
    const ch = s[i];
    freq.set(ch, (freq.get(ch) || 0) + 1);
  }
  let h = 0;
  const len = s.length;
  for (const count of freq.values()) {
    const p = count / len;
    h -= p * Math.log2(p);
  }
  return h;
}

function isCamelOrSnakeIdentifier(token) {
  if (/^[a-z]+(?:[A-Z][a-z]+){2,}$/.test(token)) return true;
  if (/^[A-Z][a-z]+(?:[A-Z][a-z]+){2,}$/.test(token)) return true;
  if (/^[a-z]+(?:[_-][a-z]+){2,}$/.test(token)) return true;
  if (/^[A-Z]+(?:_[A-Z]+){2,}$/.test(token)) return true;
  return false;
}

function isLikelyPath(token) {
  const slashes = (token.match(/\//g) || []).length;
  return slashes >= 2 && !/^[A-Za-z0-9+/]+=*$/.test(token);
}

function findUrlSpans(text) {
  const spans = [];
  for (const m of text.matchAll(URL_SPAN_RE)) {
    spans.push([m.index, m.index + m[0].length]);
  }
  return spans;
}

function insideSpans(start, end, spans) {
  for (const [a, b] of spans) {
    if (start >= a && end <= b) return true;
    if (a > end) break;
  }
  return false;
}

function isHighEntropySecret(token) {
  if (token.length < 32) return false;
  if (token.startsWith("[REDACTED") || token.startsWith("REDACTED_")) return false;
  if (isCamelOrSnakeIdentifier(token)) return false;
  if (isLikelyPath(token)) return false;
  const hasLower = /[a-z]/.test(token);
  const hasUpper = /[A-Z]/.test(token);
  const hasDigit = /\d/.test(token);
  const classes = (hasLower ? 1 : 0) + (hasUpper ? 1 : 0) + (hasDigit ? 1 : 0);
  if (classes < 2) return false;
  return shannonEntropy(token) > 4.2;
}

/**
 * 脱敏外发文本，返回 { text, redactions: Array<{ type, count }>, totalRedactions }。
 */
export function redactForEgress(input, { redactContact = false } = {}) {
  let out = String(input ?? "");
  const counts = new Map();
  const bump = (type, n = 1) => {
    if (n > 0) counts.set(type, (counts.get(type) || 0) + n);
  };

  const replacePattern = (re, type, replacement) => {
    out = out.replace(re, (...args) => {
      if (typeof replacement === "function") {
        const res = replacement(...args);
        if (res === null) return args[0];
        bump(type);
        return res;
      }
      bump(type);
      return replacement;
    });
  };

  // 1. PEM 私钥块优先，避免内部 base64 被切碎
  replacePattern(PEM_PRIVATE_KEY_RE, "private_key", "[REDACTED_PRIVATE_KEY]");

  // 2. 具名密钥与 token
  replacePattern(PAGELENS_TOKEN_RE, "pagelens_token", "[REDACTED_PAGELENS_TOKEN]");
  replacePattern(SK_API_KEY_RE, "api_key_sk", "[REDACTED_API_KEY]");
  replacePattern(GITHUB_TOKEN_RE, "github_token", "[REDACTED_GITHUB_TOKEN]");
  replacePattern(AWS_ACCESS_KEY_RE, "aws_access_key", "[REDACTED_AWS_KEY]");
  replacePattern(SLACK_TOKEN_RE, "slack_token", "[REDACTED_SLACK_TOKEN]");
  replacePattern(GOOGLE_API_KEY_RE, "google_api_key", "[REDACTED_GOOGLE_KEY]");

  // 3. JWT（三段 base64url）
  replacePattern(JWT_CANDIDATE_RE, "jwt", (match, h, p, s) => {
    if (!isLikelyJwt(h, p, s)) return null;
    return "[REDACTED_JWT]";
  });

  // 4. Bearer token
  replacePattern(BEARER_RE, "bearer_token", (match, scheme, tok) => {
    if (!tok || tok.startsWith("[REDACTED")) return null;
    return `${scheme} [REDACTED_TOKEN]`;
  });

  // 5. 行内 password/passwd/secret/api_key/token 赋值
  replacePattern(INLINE_SECRET_RE, "inline_secret", (_match, prefix, dq, sq, bare) => {
    const val = dq ?? sq ?? bare ?? "";
    if (!val || /^\[REDACTED/i.test(val)) return null;
    if (dq !== undefined) return `${prefix}"[REDACTED_SECRET]"`;
    if (sq !== undefined) return `${prefix}'[REDACTED_SECRET]'`;
    return `${prefix}[REDACTED_SECRET]`;
  });

  // 6. 敏感本机路径（在主目录替换之前处理，避免残留部分路径）
  if (hasBrowserDbPath(out)) {
    replacePattern(BROWSER_DB_PATH_RE, "sensitive_path", "[REDACTED_PATH]");
  }
  out = replaceSensitivePaths(out, () => bump("sensitive_path"));

  // 7. 用户名路径归一化：/Users/<name>/ 与 /home/<name>/ → ~/
  replacePattern(HOME_DIR_RE, "home_path", "~/");

  // 8. 可选联系方式脱敏
  if (redactContact) {
    replacePattern(EMAIL_RE, "email", "[REDACTED_EMAIL]");
    replacePattern(PHONE_RE, "phone", "[REDACTED_PHONE]");
  }

  // 9. 高熵疑似密钥（长度 >= 32，Shannon 熵 > 4.2，跳过普通 URL 与正常正文）
  const urlSpans = findUrlSpans(out);
  out = out.replace(HIGH_ENTROPY_CANDIDATE_RE, (token, offset) => {
    if (insideSpans(offset, offset + token.length, urlSpans)) return token;
    if (offset > 0 && out[offset - 1] === "[") return token;
    if (!isHighEntropySecret(token)) return token;
    bump("high_entropy_secret");
    return "[REDACTED_SECRET]";
  });

  const redactions = [...counts.entries()].map(([type, count]) => ({ type, count }));
  const totalRedactions = redactions.reduce((sum, r) => sum + r.count, 0);
  return { text: out, redactions, totalRedactions };
}

/**
 * 剥离 URL 中的 query、hash 和 userinfo，只保留 origin + pathname。
 */
export function stripSensitiveUrl(url) {
  const raw = String(url ?? "").trim();
  if (!raw) return "";
  try {
    const u = new URL(raw);
    if (u.protocol === "http:" || u.protocol === "https:") {
      return `${u.origin}${u.pathname}`;
    }
    if (u.protocol === "file:") {
      const redactedPath = redactForEgress(u.pathname).text;
      return `file://${redactedPath}`;
    }
    if (u.protocol === "data:" || u.protocol === "blob:" || u.protocol === "javascript:") {
      return `${u.protocol}//[REDACTED]`;
    }
    return `${u.protocol}//${u.host}${u.pathname}`;
  } catch {
    return raw.replace(/\/\/[^/@\s]+@/, "//").replace(/[?#].*$/, "");
  }
}

function redactE0String(value, recordStrip) {
  let out = String(value);
  if (PAGELENS_TOKEN_RE.test(out)) {
    PAGELENS_TOKEN_RE.lastIndex = 0;
    out = out.replace(PAGELENS_TOKEN_RE, "[REDACTED_PAGELENS_TOKEN]");
    recordStrip("plk_token");
  }
  PAGELENS_TOKEN_RE.lastIndex = 0;

  if (E0_HEADER_LINE_RE.test(out)) {
    E0_HEADER_LINE_RE.lastIndex = 0;
    out = out.replace(E0_HEADER_LINE_RE, (line) => {
      const lower = line.toLowerCase();
      recordStrip(lower.includes("cookie") ? "cookie_header" : "authorization_header");
      return "[REDACTED_HEADER]";
    });
  }
  E0_HEADER_LINE_RE.lastIndex = 0;

  if (E0_PASSWORD_HTML_RE.test(out)) {
    E0_PASSWORD_HTML_RE.lastIndex = 0;
    out = out.replace(E0_PASSWORD_HTML_RE, "[REDACTED_PASSWORD_INPUT]");
    recordStrip("password_input");
  }
  E0_PASSWORD_HTML_RE.lastIndex = 0;

  let pathRedacted = false;
  if (hasBrowserDbPath(out) && BROWSER_DB_PATH_RE.test(out)) {
    BROWSER_DB_PATH_RE.lastIndex = 0;
    out = out.replace(BROWSER_DB_PATH_RE, "[REDACTED_PATH]");
    pathRedacted = true;
  }
  BROWSER_DB_PATH_RE.lastIndex = 0;

  out = replaceSensitivePaths(out, () => {
    pathRedacted = true;
  });
  if (pathRedacted) recordStrip("sensitive_path");

  return out;
}

/**
 * E0 硬过滤：递归剥离 cookies、authorization headers、localStorage/sessionStorage 转储、
 * password 输入框、plk_ token、无痕页内容与敏感本机路径。
 * 不修改入参，返回 { safe, stripped }。
 */
export function assertNoE0Leak(rawContext) {
  const stripped = [];
  const seenStrip = new Set();
  const recordStrip = (tag) => {
    if (!seenStrip.has(tag)) {
      seenStrip.add(tag);
      stripped.push(tag);
    }
  };

  function walk(node, depth = 0) {
    if (depth > 20 || node == null) return node;
    if (typeof node === "string") return redactE0String(node, recordStrip);
    if (typeof node !== "object") return node;

    if (Array.isArray(node)) {
      const out = [];
      for (const item of node) {
        if (
          item &&
          typeof item === "object" &&
          !Array.isArray(item) &&
          (String(item.type || "").toLowerCase() === "password" ||
            String(item.inputType || "").toLowerCase() === "password" ||
            item.isPassword === true)
        ) {
          recordStrip("password_input");
          continue;
        }
        out.push(walk(item, depth + 1));
      }
      return out;
    }

    const isIncognito = node.incognito === true;
    const out = {};
    for (const [key, val] of Object.entries(node)) {
      if (E0_FORBIDDEN_KEY_RE.test(key)) {
        recordStrip(key);
        continue;
      }
      if (isIncognito && INCOGNITO_CONTENT_KEYS.has(key) && val != null && val !== "") {
        recordStrip("incognito");
        continue;
      }
      if (key.toLowerCase() === "headers" && val && typeof val === "object" && !Array.isArray(val)) {
        const cleanHeaders = {};
        for (const [hk, hv] of Object.entries(val)) {
          if (/^(?:cookie|set-cookie|authorization|proxy-authorization|x-api-key|x-auth-token)$/i.test(hk)) {
            recordStrip(`header:${hk.toLowerCase()}`);
            continue;
          }
          cleanHeaders[hk] = walk(hv, depth + 2);
        }
        out[key] = cleanHeaders;
        continue;
      }
      if (
        (key === "type" || key === "inputType") &&
        typeof val === "string" &&
        val.toLowerCase() === "password"
      ) {
        recordStrip("password_input");
        out[key] = val;
        continue;
      }
      out[key] = walk(val, depth + 1);
    }
    if (isIncognito && "value" in out) {
      delete out.value;
      recordStrip("incognito");
    }
    if (
      (String(node.type || "").toLowerCase() === "password" ||
        String(node.inputType || "").toLowerCase() === "password" ||
        node.isPassword === true) &&
      "value" in out
    ) {
      delete out.value;
      recordStrip("password_input");
    }
    return out;
  }

  const safe = walk(rawContext, 0);
  return { safe, stripped };
}
