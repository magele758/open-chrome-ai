// Executed inside the Suno tab via chrome.scripting.executeScript({ world: "MAIN" }).
// Keep operateSunoCreate independent of extension modules so the serialized function runs alone.

/** Accessible-name synonyms. The injected function keeps its own copy and does not close over this export. */
export const SUNO_LABELS = Object.freeze({
  simple: Object.freeze(["Simple"]),
  custom: Object.freeze(["Custom", "Custom Mode"]),
  instrumental: Object.freeze(["Instrumental"]),
  songDescription: Object.freeze(["Song Description", "Describe your song", "Song description"]),
  lyrics: Object.freeze(["Lyrics", "Lyrics editor"]),
  stylePrompt: Object.freeze(["Styles", "Style of Music", "Style"]),
  excludeStyles: Object.freeze(["Exclude styles", "Exclude"]),
  title: Object.freeze(["Title", "Song Title", "Song Title (Optional)", "Title (Optional)"]),
  advanced: Object.freeze(["Advanced Options", "More Options"]),
  vocalGender: Object.freeze(["Vocal Gender"]),
  male: Object.freeze(["Male"]),
  female: Object.freeze(["Female"]),
  weirdness: Object.freeze(["Weirdness"]),
  styleInfluence: Object.freeze(["Style Influence"]),
  audioInfluence: Object.freeze(["Audio Influence"]),
  create: Object.freeze(["Create", "生成", "创建"]),
  models: Object.freeze(["v3.5", "v4", "v4.5", "v4.5-all", "v4.5+", "v5"]),
});

export async function operateSunoCreate(payload = {}) {
  const SUNO_LABELS = {
    simple: ["Simple"],
    custom: ["Custom", "Custom Mode"],
    instrumental: ["Instrumental"],
    songDescription: ["Song Description", "Describe your song", "Song description"],
    lyrics: ["Lyrics", "Lyrics editor"],
    stylePrompt: ["Styles", "Style of Music", "Style"],
    excludeStyles: ["Exclude styles", "Exclude"],
    title: ["Title", "Song Title", "Song Title (Optional)", "Title (Optional)"],
    advanced: ["Advanced Options", "More Options"],
    vocalGender: ["Vocal Gender"],
    male: ["Male"],
    female: ["Female"],
    weirdness: ["Weirdness"],
    styleInfluence: ["Style Influence"],
    audioInfluence: ["Audio Influence"],
    create: ["Create", "生成", "创建"],
  };
  const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
  const LOGIN_NAMES = new Set([
    "sign in", "log in", "sign up",
    "continue with google", "continue with discord", "continue with apple", "continue with microsoft",
  ]);
  const CREDIT_WALL = [
    /not enough credits/i,
    /insufficient credits/i,
    /out of credits/i,
    /no credits left/i,
    /upgrade to continue/i,
    /upgrade to create/i,
    /积分不足/u,
    /积分已用完/u,
  ];
  const CHALLENGE_COPY = /^(?:just a moment(?:\.{0,3})?|verify you are human|正在进行安全验证)$/i;

  const input = payload && typeof payload === "object" ? payload : {};
  const action = typeof input.action === "string" ? input.action : "";
  const interactions = { login: 0, captcha: 0, create: 0, upgrade: 0 };
  let createClicked = false;
  let halted = null;

  const viewOf = node => node?.ownerDocument?.defaultView || document?.defaultView || globalThis;

  function snap(partial) {
    return {
      ok: false,
      code: "OK",
      error: "",
      action,
      url: "",
      page: "other",
      loggedIn: false,
      captcha: { detected: false, kind: null },
      credits: { balance: null, raw: "", blocking: false, cost: 10 },
      mode: null,
      model: "",
      fields: [],
      diffs: [],
      matched: 0,
      applicable: 0,
      limits: {},
      snapshotIds: [],
      clips: [],
      allClipsCount: 0,
      ...partial,
      createClicked: partial.createClicked === undefined ? createClicked : partial.createClicked,
      interactions: {
        login: 0,
        captcha: 0,
        create: partial.interactions?.create ?? interactions.create,
        upgrade: 0,
      },
    };
  }

  function fail(code, extra = {}) {
    const errors = {
      LOGIN_REQUIRED: "请在原来的 Suno 标签登录。PageLens 不会代填账号。",
      CAPTCHA_REQUIRED: "Suno 要求人机验证，请在 Suno 标签里自己完成。PageLens 不会自动通过验证。",
      CREDITS_INSUFFICIENT: "积分不足，已停止。PageLens 不会点击升级或购买。",
      CREATE_CONTROLS_NOT_FOUND: "未找到创作控件。请把创作页滚到表单可见后重新检测。",
      READBACK_MISMATCH: "有字段与方案不一致，已停在生成之前。",
      COST_CHANGED: "生成费用已变化，已停在点击之前。",
      TAB_NAVIGATED: "Suno 标签已离开创作页，已停止。",
      loading: "创作页仍在加载。",
      "unsupported-action": "不支持此操作。",
    };
    const mismatch = code === "READBACK_MISMATCH" && Array.isArray(extra.diffs)
      ? extra.diffs.filter(item => item && item.matched === false).length
      : 0;
    const error = code === "READBACK_MISMATCH"
      ? `有 ${mismatch} 项与方案不一致，已停在生成之前。`
      : (extra.error || errors[code] || "Suno 页面操作已停止。");
    return snap({ ok: false, code, error, ...extra });
  }

  if (!["inspect", "fill", "readback", "snapshot", "submit", "poll"].includes(action) ||
      (action === "submit" && input.confirmConsumeCredits !== true)) {
    return fail("unsupported-action", { createClicked: false, url: readableHref() });
  }

  function readableHref() {
    try { return String(location.href || ""); } catch { return ""; }
  }

  function normalizeLabel(value) {
    return String(value ?? "")
      .replace(/[\u200b-\u200d\ufeff]/g, "")
      .replace(/\s+/g, " ")
      .trim()
      .replace(/^[*＊:：\s]+|[*＊:：\s]+$/g, "")
      .trim()
      .toLowerCase();
  }

  function namesOf(list) {
    return list.map(normalizeLabel);
  }

  function sameName(value, list) {
    const name = normalizeLabel(value);
    return Boolean(name) && namesOf(list).includes(name);
  }

  function normalizeText(value) {
    return String(value ?? "")
      .normalize("NFC")
      .replace(/\r\n/g, "\n")
      .replace(/\r/g, "\n")
      .split("\n")
      .map(line => line.trimEnd())
      .join("\n")
      .replace(/\n+$/g, "");
  }

  function normVersion(value) {
    return String(value ?? "").replace(/\s+/g, "").trim().toLowerCase();
  }

  function inJsdom() {
    try {
      const ua = String(document?.defaultView?.navigator?.userAgent || "");
      if (/jsdom/i.test(ua)) return true;
    } catch { /* ignore */ }
    try {
      return /jsdom/i.test(String(navigator.userAgent || ""));
    } catch {
      return false;
    }
  }

  function zeroSized(el) {
    if (!el || el.nodeType !== 1) return false;
    const attrZero = token => {
      const raw = String(el.getAttribute?.(token) ?? "").trim().toLowerCase();
      return raw === "0" || raw === "0px";
    };
    const style = el.getAttribute?.("style") || "";
    const widthZero = attrZero("width") || /(?:^|;)\s*width\s*:\s*0(?:\.0+)?(?:px)?\s*(?:;|$)/i.test(style);
    const heightZero = attrZero("height") || /(?:^|;)\s*height\s*:\s*0(?:\.0+)?(?:px)?\s*(?:;|$)/i.test(style);
    if (widthZero && heightZero) return true;
    if (String(el.tagName).toUpperCase() === "IFRAME" && (widthZero || heightZero)) return true;
    return false;
  }

  function rectSignal(el) {
    try {
      const list = typeof el.getClientRects === "function" ? el.getClientRects() : [];
      const count = list?.length || 0;
      let area = 0;
      for (const rect of list || []) area += Math.abs(Number(rect.width) || 0) * Math.abs(Number(rect.height) || 0);
      return { count, area };
    } catch {
      return { count: 0, area: 0 };
    }
  }

  function isVisible(el) {
    if (!el || el.nodeType !== 1) return false;
    const dialog = el.closest?.("dialog");
    if (dialog && dialog.open !== true) return false;
    const details = el.closest?.("details");
    if (details && details.open !== true && !el.closest("summary")) return false;
    let fixedSelf = false;
    if (!inJsdom()) {
      try { fixedSelf = viewOf(el).getComputedStyle(el)?.position === "fixed"; } catch { fixedSelf = false; }
    }
    for (let current = el; current && current.nodeType === 1; current = current.parentElement) {
      if (current.hidden || current.getAttribute("aria-hidden") === "true" || current.hasAttribute("inert")) return false;
      if (current.hasAttribute("hidden")) return false;
      let style = null;
      try {
        const view = viewOf(current);
        style = view.getComputedStyle(current);
      } catch { style = null; }
      if (style) {
        if (style.display === "none" || style.visibility === "hidden" || style.visibility === "collapse") return false;
        if (String(style.opacity) === "0") return false;
        if (!inJsdom() && current !== el && !fixedSelf) {
          const overflow = `${style.overflow || ""} ${style.overflowX || ""} ${style.overflowY || ""}`.toLowerCase();
          if (overflow.includes("hidden") || overflow.includes("clip")) {
            try {
              const rect = current.getBoundingClientRect();
              const width = Number(rect?.width) || 0;
              const height = Number(rect?.height) || 0;
              if (width <= 0 || height <= 0) return false;
            } catch { /* ignore */ }
          }
        }
      }
      if (zeroSized(current)) return false;
    }
    const own = rectSignal(el);
    if (own.count > 0 && own.area > 0) return true;
    if (own.count > 0 && own.area === 0) {
      const body = rectSignal(document.body);
      if (inJsdom() && body.area === 0) return true;
      return false;
    }
    if (inJsdom()) {
      const body = rectSignal(document.body);
      if (body.count > 0) return false;
      return true;
    }
    return false;
  }

  function isDisabled(el) {
    if (!el || el.nodeType !== 1) return true;
    if (el.disabled || el.getAttribute("aria-disabled") === "true") return true;
    if (el.closest?.("[inert], fieldset[disabled]")) return true;
    return false;
  }

  function usable(el) {
    return isVisible(el) && !isDisabled(el);
  }

  function labelTextOnly(label) {
    if (!label) return "";
    const clone = label.cloneNode(true);
    clone.querySelectorAll("input, textarea, select, button").forEach(node => node.remove());
    return clone.textContent || "";
  }

  function buttonText(el) {
    if (!el || el.nodeType !== 1) return "";
    const clone = el.cloneNode(true);
    clone.querySelectorAll("svg, style, script").forEach(node => node.remove());
    return clone.textContent || "";
  }

  function accessibleParts(el) {
    if (!el || el.nodeType !== 1) return [];
    const parts = [];
    const aria = el.getAttribute("aria-label");
    if (aria) parts.push(aria);
    const labelledby = el.getAttribute("aria-labelledby");
    if (labelledby) {
      const doc = el.ownerDocument;
      const text = labelledby.split(/\s+/).map(id => doc.getElementById(id)?.textContent || "").join(" ");
      if (text.trim()) parts.push(text);
    }
    if (el.labels && typeof el.labels.length === "number") {
      for (const label of [...el.labels]) parts.push(labelTextOnly(label));
    }
    const wrap = el.closest?.("label");
    if (wrap) parts.push(labelTextOnly(wrap));
    const placeholder = el.getAttribute?.("placeholder");
    if (placeholder) parts.push(placeholder);
    if (el.matches?.("button, a, summary, [role='button'], [role='tab'], [role='switch'], [role='checkbox'], [role='radio'], [role='option'], [role='menuitem']")) {
      parts.push(buttonText(el));
    }
    return parts;
  }

  function accessibleName(el) {
    const aria = el?.getAttribute?.("aria-label");
    if (aria && aria.trim()) return aria;
    const parts = accessibleParts(el).filter(part => normalizeLabel(part));
    return parts[0] || "";
  }

  function isForbidden(el) {
    if (!el || el.nodeType !== 1) return true;
    const tag = String(el.tagName || "").toUpperCase();
    if (tag === "IFRAME") return true;
    if (el.closest?.("iframe")) return true;
    const type = String(el.getAttribute?.("type") || "").toLowerCase();
    if (type === "password") return true;
    if (String(el.getAttribute?.("name") || "").toLowerCase() === "identifier") return true;
    const name = normalizeLabel(accessibleName(el) || el.textContent || "");
    if (LOGIN_NAMES.has(name)) return true;
    if (/captcha|turnstile|hcaptcha|recaptcha|verify you are human|正在进行安全验证/.test(name)) return true;
    if (/upgrade|pricing|billing|buy credits|购买积分|升级/.test(name)) return true;
    return false;
  }

  function protectedKind(el) {
    if (!el || el.nodeType !== 1) return "";
    const tag = String(el.tagName || "").toUpperCase();
    if (tag === "IFRAME" || el.closest?.("iframe")) return "captcha";
    const type = String(el.getAttribute?.("type") || "").toLowerCase();
    if (type === "password") return "login";
    if (String(el.getAttribute?.("name") || "").toLowerCase() === "identifier") return "login";
    const name = normalizeLabel(accessibleName(el) || "");
    if (LOGIN_NAMES.has(name)) return "login";
    if (/captcha|turnstile|hcaptcha|recaptcha|verify you are human|正在进行安全验证/.test(name)) return "captcha";
    if (/upgrade|pricing|billing|buy credits|购买积分|升级/.test(name)) return "upgrade";
    return "";
  }

  function activate(el) {
    if (halted) return false;
    if (!usable(el) || isForbidden(el)) return false;
    if (typeof el.click !== "function") return false;
    el.click();
    return true;
  }

  function activateInteractive(el) {
    if (halted) return false;
    if (!usable(el) || isForbidden(el)) return false;
    try { el.scrollIntoView?.({ block: "center", inline: "nearest" }); } catch { /* click still runs */ }
    const view = viewOf(el);
    let clientX = 0;
    let clientY = 0;
    try {
      const rect = typeof el.getBoundingClientRect === "function" ? el.getBoundingClientRect() : null;
      if (rect && Number(rect.width) > 0 && Number(rect.height) > 0) {
        clientX = Math.round(rect.left + rect.width / 2);
        clientY = Math.round(rect.top + rect.height / 2);
      }
    } catch { /* fallback to (0, 0) */ }
    const base = {
      bubbles: true,
      cancelable: true,
      composed: true,
      view,
      button: 0,
      clientX,
      clientY,
      detail: 1,
    };
    const Pointer = typeof view.PointerEvent === "function" ? view.PointerEvent : (typeof PointerEvent === "function" ? PointerEvent : null);
    const Mouse = typeof view.MouseEvent === "function" ? view.MouseEvent : (typeof MouseEvent === "function" ? MouseEvent : null);
    const fire = (Ctor, type, extra) => {
      if (!Ctor) return;
      try { el.dispatchEvent(new Ctor(type, { ...base, ...extra })); } catch { /* ignore */ }
    };
    const pointerMeta = { pointerId: 1, pointerType: "mouse", isPrimary: true };
    fire(Pointer, "pointerover", { ...pointerMeta, buttons: 0 });
    fire(Mouse, "mouseover", { buttons: 0 });
    fire(Pointer, "pointerdown", { ...pointerMeta, buttons: 1 });
    fire(Mouse, "mousedown", { buttons: 1 });
    if (typeof el.focus === "function") {
      try { el.focus(); } catch { /* ignore */ }
    }
    fire(Pointer, "pointerup", { ...pointerMeta, buttons: 0 });
    fire(Mouse, "mouseup", { buttons: 0 });
    if (Mouse) {
      try {
        el.dispatchEvent(new Mouse("click", { ...base, buttons: 0 }));
        return true;
      } catch { /* fall back to el.click() */ }
    }
    if (typeof el.click !== "function") return false;
    el.click();
    return true;
  }

  function classifyHref(href) {
    let url;
    try { url = new URL(String(href || ""), "https://suno.com"); } catch { return { kind: "invalid", page: "other" }; }
    const host = url.hostname.toLowerCase();
    const loginHost = host.startsWith("accounts.") || host.startsWith("clerk.");
    const sunoHost = host === "suno.com" || host === "www.suno.com";
    const loginPath = /^\/(?:sign-in|sign-up|login|signup|sso-callback)(?:\/|$)/i.test(url.pathname);
    if (loginHost || (sunoHost && loginPath)) return { kind: "login", page: "login", url };
    if (url.protocol !== "https:" || url.username || url.password || url.port) return { kind: "invalid", page: "other", url };
    if (!sunoHost) return { kind: "invalid", page: "other", url };
    if (url.pathname === "/create") return { kind: "create", page: "create", url };
    if (url.pathname === "/me") return { kind: "library", page: "library", url };
    const song = url.pathname.match(/^\/song\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/i);
    if (song && UUID_RE.test(song[1])) return { kind: "song", page: "song", id: song[1].toLowerCase(), url };
    return { kind: "other", page: "other", url };
  }

  function openDialogs() {
    return [...document.querySelectorAll("dialog, [role='dialog'], [aria-modal='true']")].filter(el => {
      if (String(el.tagName).toUpperCase() === "DIALOG") return el.open === true && isVisible(el);
      return isVisible(el);
    });
  }

  function elementText(root) {
    if (!root) return "";
    const Filter = root.ownerDocument?.defaultView?.NodeFilter || NodeFilter;
    const parts = [];
    try {
      const walker = document.createTreeWalker(root, Filter.SHOW_TEXT);
      let node = walker.nextNode();
      while (node) {
        const parent = node.parentElement;
        if (parent && !parent.closest("textarea, input, script, style, [contenteditable='true']") && isVisible(parent)) {
          parts.push(node.textContent || "");
        }
        node = walker.nextNode();
      }
    } catch {
      parts.push(root.textContent || "");
    }
    return parts.join(" ");
  }

  function challengeCopy(value) {
    const text = String(value ?? "").replace(/\s+/g, " ").trim();
    if (!text || text.length > 80) return false;
    return CHALLENGE_COPY.test(text) || /^just a moment\b/i.test(text);
  }

  function detectCaptcha() {
    const iframes = [...document.querySelectorAll("iframe")];
    for (const frame of iframes) {
      if (!isVisible(frame)) continue;
      const src = String(frame.getAttribute("src") || "");
      const lowered = src.toLowerCase();
      if (!src || lowered === "about:blank" || lowered.startsWith("about:blank")) continue;
      if (lowered.includes("challenges.cloudflare.com") || lowered.includes("turnstile")) {
        return { detected: true, kind: "turnstile" };
      }
      if (lowered.includes("hcaptcha.com")) return { detected: true, kind: "hcaptcha" };
      if (lowered.includes("recaptcha")) return { detected: true, kind: "recaptcha" };
      const title = `${frame.getAttribute("title") || ""} ${frame.getAttribute("aria-label") || ""}`;
      if (/cloudflare/i.test(title) && /turnstile|challenge|verify/i.test(title)) {
        return { detected: true, kind: "turnstile" };
      }
    }
    for (const dialog of openDialogs()) {
      const title = dialog.getAttribute("aria-label") ||
        dialog.querySelector("h1, h2, h3, [role='heading']")?.textContent || "";
      const emptyFrame = [...dialog.querySelectorAll("iframe")].some(frame => {
        const src = String(frame.getAttribute("src") || "");
        return isVisible(frame) && (!src || src === "about:blank");
      });
      if (challengeCopy(title) && (emptyFrame || ![...dialog.querySelectorAll("iframe")].some(frame => frame.getAttribute("src")))) {
        return { detected: true, kind: "unknown" };
      }
    }
    return null;
  }

  function interstitial(createReady) {
    if (createReady) return null;
    if (challengeCopy(document.title || "")) return { detected: true, kind: "interstitial" };
    const headings = [...document.querySelectorAll("h1, h2, [role='heading']")].filter(isVisible);
    if (headings.length === 1 && challengeCopy(headings[0].textContent || "")) {
      return { detected: true, kind: "interstitial" };
    }
    return null;
  }

  function detectLogin(createReady) {
    const passwords = [...document.querySelectorAll("input[type='password']")].filter(isVisible);
    if (passwords.length) return true;
    const identifiers = [...document.querySelectorAll("input[name='identifier']")].filter(el => {
      if (!isVisible(el)) return false;
      return Boolean(el.closest("dialog, [role='dialog'], [aria-modal='true']"));
    });
    if (identifiers.length) return true;
    const buttons = [...document.querySelectorAll("button, a, [role='button'], [role='link']")].filter(isVisible);
    const loginButtons = buttons.filter(el => LOGIN_NAMES.has(normalizeLabel(accessibleName(el))));
    if (!loginButtons.length) return false;
    if (!createReady) return true;
    const dialogs = openDialogs();
    return loginButtons.some(el => dialogs.some(dialog => dialog.contains(el)));
  }

  function parseCreditNumber(text) {
    const source = String(text ?? "").replace(/\s+/g, " ").trim();
    if (!source) return null;
    const patterns = [
      /(\d[\d,]*)\s*credits?\b/i,
      /credits?\s+remaining\s*[:：]?\s*(\d[\d,]*)/i,
      /remaining\s+credits?\s*[:：]?\s*(\d[\d,]*)/i,
      /credits?\s*[:：]\s*(\d[\d,]*)/i,
      /(?:剩余\s*)(\d[\d,]*)\s*积分/u,
      /(\d[\d,]*)\s*积分/u,
      /积分\s*[:：]?\s*(\d[\d,]*)/u,
    ];
    for (const pattern of patterns) {
      const match = source.match(pattern);
      if (!match) continue;
      const balance = Number(match[1].replace(/,/g, ""));
      if (!Number.isFinite(balance)) continue;
      return { balance, raw: match[0].trim() };
    }
    return null;
  }

  function readCredits() {
    const scopes = [...document.querySelectorAll("header, [role='banner'], [data-credits], [data-credit-balance]")];
    let best = null;
    const consider = (text, viaAria, el, priority = 0) => {
      if (!text || !el || !isVisible(el)) return;
      if (el.closest("textarea, input, [contenteditable='true']")) return;
      const parsed = parseCreditNumber(text);
      if (!parsed) return;
      const explicit = /credits?\s+remaining\s*:/i.test(text) ? 100 : 0;
      const score = priority + explicit + (viaAria ? 10 : 0) + (text.length <= 48 ? 2 : 0);
      if (!best || score > best.score) best = { ...parsed, score };
    };
    for (const scope of scopes) {
      consider(scope.getAttribute("aria-label"), true, scope);
      consider(elementText(scope), false, scope);
      for (const node of scope.querySelectorAll("[aria-label]")) {
        consider(node.getAttribute("aria-label"), true, node);
      }
    }
    const labelled = [...document.querySelectorAll("[aria-label]")].filter(el => {
      const label = el.getAttribute("aria-label") || "";
      return /credit/i.test(label) || label.includes("积分");
    });
    for (const el of labelled) {
      if (el.closest("textarea, input, [contenteditable='true']")) continue;
      if (insideLoginModal(el)) continue;
      if (el.closest("article, [role='listitem'], [role='row']")) continue;
      if (el.closest("a[href*='/song/']")) continue;
      consider(el.getAttribute("aria-label"), true, el);
    }
    const balance = best ? best.balance : null;
    const raw = best ? best.raw : "";
    const wallNodes = [...document.querySelectorAll("dialog[open], [role='dialog'], [role='alert'], [aria-modal='true']")]
      .filter(isVisible);
    const blocking = wallNodes.some(node => {
      const text = elementText(node);
      return CREDIT_WALL.some(pattern => pattern.test(text));
    });
    return { balance, raw, blocking, cost: 10 };
  }

  function depthOf(el) {
    let depth = 0;
    for (let node = el; node; node = node.parentElement) depth += 1;
    return depth;
  }

  function collapseNested(list) {
    const unique = [...new Set(list.filter(Boolean))];
    return unique.filter(el => !unique.some(other => other !== el && el.contains(other)));
  }

  function pickOne(list) {
    const unique = collapseNested(list);
    if (!unique.length) return { el: null, ambiguous: false };
    if (unique.length === 1) return { el: unique[0], ambiguous: false };
    return { el: null, ambiguous: true };
  }

  function previousCaption(el) {
    let node = el?.previousSibling;
    while (node) {
      if (node.nodeType === 3) {
        const text = normalizeLabel(node.textContent);
        if (text) return text;
      } else if (node.nodeType === 1) {
        if (node.matches?.("h1, h2, h3, h4, h5, h6, legend, label, span, p, div")) {
          const text = normalizeLabel(node.textContent);
          if (text) return text;
        }
      }
      node = node.previousSibling;
    }
    return "";
  }

  function nearbyCaption(el) {
    const sibling = previousCaption(el);
    if (sibling) return sibling;
    let node = el?.parentElement;
    for (let depth = 0; node && depth < 4; depth += 1, node = node.parentElement) {
      let prev = node.previousElementSibling;
      while (prev) {
        if (prev.matches?.("h1, h2, h3, h4, h5, h6, legend")) return normalizeLabel(prev.textContent);
        prev = prev.previousElementSibling;
      }
    }
    return "";
  }

  function acceptLabel(text, wanted) {
    const name = normalizeLabel(text);
    if (!name) return false;
    if (wanted.includes(name)) return true;
    const stripped = name.replace(/\s*(?:\(optional\)|（可选）)$/u, "").trim();
    return Boolean(stripped) && stripped !== name && wanted.includes(stripped);
  }

  function stripMetricLabel(value) {
    let name = normalizeLabel(value);
    if (!name) return "";
    let guard = 0;
    while (name && guard < 4) {
      const next = name.replace(/\s*\d[\d,]*(?:\.\d+)?%?$/, "").trim();
      if (next === name) break;
      name = next;
      guard += 1;
    }
    return name;
  }

  function sliderHeaderMatches(el, wanted) {
    const sliderSelector = "input[type='range'], [role='slider']";
    let node = el?.parentElement;
    for (let depth = 0; node && depth < 4; depth += 1, node = node.parentElement) {
      for (const child of [...node.children]) {
        if (child === el || child.contains(el)) continue;
        if (!child.matches?.("label, span, p, div")) continue;
        if (child.querySelector?.(sliderSelector)) continue;
        const text = stripMetricLabel(child.textContent || "");
        if (text && wanted.includes(text)) return true;
      }
    }
    return false;
  }

  function matchesExpected(el, synonyms, { role }) {
    if (!usable(el)) return false;
    if (role && !el.matches(role)) return false;
    const wanted = namesOf(synonyms);
    if (acceptLabel(el.getAttribute("aria-label") || "", wanted)) return true;
    if (acceptLabel(el.getAttribute("placeholder") || "", wanted)) return true;
    const labelled = [];
    const labelledby = el.getAttribute("aria-labelledby");
    if (labelledby) {
      const text = labelledby.split(/\s+/).map(id => document.getElementById(id)?.textContent || "").join(" ");
      labelled.push(text);
    }
    if (el.labels) {
      for (const label of [...el.labels]) labelled.push(labelTextOnly(label));
    }
    const wrap = el.closest("label");
    if (wrap) labelled.push(labelTextOnly(wrap));
    if (labelled.some(text => acceptLabel(text, wanted))) return true;
    if (!el.matches("button, a, summary, [role='button'], [role='tab'], [role='option'], [role='menuitem']")) {
      const caption = nearbyCaption(el);
      if (caption && acceptLabel(caption, wanted)) return true;
    }
    if (el.matches("button, a, summary, [role='button'], [role='tab'], [role='switch'], [role='checkbox'], [role='radio'], [role='option'], [role='menuitem']")) {
      if (acceptLabel(buttonText(el), wanted)) return true;
    }
    if (el.matches("[role='slider'], [role='combobox']")) {
      if (acceptLabel(el.textContent || "", wanted)) return true;
    }
    if (el.matches("input[type='range'], [role='slider']")) {
      const host = el.parentElement?.closest?.("[aria-label]") || null;
      if (host) {
        const workspace = findWorkspace();
        const inside = !workspace || (workspace.contains(host) && host !== workspace);
        if (inside && acceptLabel(host.getAttribute("aria-label") || "", wanted)) return true;
      }
      if (sliderHeaderMatches(el, wanted)) return true;
    }
    return false;
  }

  function findControls(root, synonyms, role) {
    if (!root) return { el: null, ambiguous: false, list: [] };
    const selector = "textarea, input, button, a, summary, select, [role='textbox'], [role='switch'], [role='checkbox'], [role='radio'], [role='slider'], [role='tab'], [role='button'], [role='combobox'], [role='listbox'], [contenteditable='true']";
    const found = [...root.querySelectorAll(selector)].filter(el => matchesExpected(el, synonyms, { role }));
    const picked = pickOne(found);
    return { ...picked, list: found };
  }

  function insideLoginModal(node) {
    const dialog = node?.closest?.("dialog, [role='dialog'], [aria-modal='true']");
    if (!dialog) return false;
    const passwords = [...dialog.querySelectorAll("input")].some(input => {
      if (!isVisible(input)) return false;
      const type = String(input.getAttribute("type") || "").toLowerCase();
      return type === "password" || String(input.getAttribute("name") || "").toLowerCase() === "identifier";
    });
    if (passwords) return true;
    return [...dialog.querySelectorAll("button, a, [role='button'], [role='link']")].some(el => {
      return isVisible(el) && LOGIN_NAMES.has(normalizeLabel(accessibleName(el)));
    });
  }

  function containerKind(node) {
    const tag = String(node.tagName || "").toUpperCase();
    const role = String(node.getAttribute?.("role") || "").toLowerCase();
    if (tag === "FORM" || role === "form" || tag === "SECTION") return "semantic";
    if (tag === "DIV" || tag === "MAIN" || tag === "ASIDE") return "generic";
    return "";
  }

  function createCandidatesIn(root, { allowDisabled = false } = {}) {
    if (!root) return [];
    return [...root.querySelectorAll("button, [role='button'], input[type='submit']")].filter(el => {
      if (allowDisabled) {
        if (!isVisible(el)) return false;
      } else if (!usable(el)) return false;
      if (el.closest("nav, header, [role='navigation'], [role='banner']")) return false;
      if (String(el.tagName).toUpperCase() === "A") return false;
      if (insideLoginModal(el)) return false;
      return Boolean(createNameInfo(el));
    });
  }

  function isAdvancedDisclosureName(value) {
    const name = normalizeLabel(value);
    if (!name) return false;
    return name === "more options"
      || name === "advanced options"
      || name.startsWith("more options")
      || name.startsWith("advanced options");
  }

  function isPopupMenuTrigger(node) {
    if (!node || node.nodeType !== 1) return false;
    const popup = String(node.getAttribute("aria-haspopup") || "").trim().toLowerCase();
    return popup === "menu" || popup === "listbox" || popup === "true";
  }

  function isInsideClipCard(node) {
    if (!node || node.nodeType !== 1) return false;
    if (node.closest?.("article, [role='listitem'], [role='row'], [data-clip-id]")) return true;
    let cur = node.parentElement;
    for (let depth = 0; cur && depth < 5 && cur !== document.body; depth += 1, cur = cur.parentElement) {
      if (cur.querySelector?.("textarea, [contenteditable='true']")) break;
      if (cur.querySelector?.("a[href*='/song/'], [data-clip-id]")) return true;
    }
    return false;
  }

  function hasAdvancedDisclosureText(node) {
    if (!node || node.nodeType !== 1) return false;
    const text = buttonText(node);
    if (isAdvancedDisclosureName(text)) return true;
    for (const child of node.querySelectorAll("span, div, p, h1, h2, h3, h4, h5, h6")) {
      if (child.closest("svg")) continue;
      const own = normalizeLabel(child.textContent || "");
      if (own === "more options" || own === "advanced options") return true;
    }
    return false;
  }

  function isAdvancedDisclosureNode(node) {
    if (!node || node.nodeType !== 1) return false;
    if (!node.matches?.("button, summary, [role='button']")) return false;
    if (!usable(node) || isForbidden(node)) return false;
    if (isPopupMenuTrigger(node) || isInsideClipCard(node)) return false;
    return hasAdvancedDisclosureText(node);
  }

  function findAdvancedDisclosure(root) {
    if (!root) return { el: null, ambiguous: false };
    const collect = (scope, predicate) => {
      const nodes = [...scope.querySelectorAll("button, summary, [role='button']")].filter(predicate);
      const withExpanded = nodes.filter(node => node.hasAttribute("aria-expanded") || String(node.tagName || "").toUpperCase() === "SUMMARY");
      return withExpanded.length ? withExpanded : nodes;
    };
    const narrow = list => {
      const unique = collapseNested(list);
      if (unique.length <= 1) return pickOne(unique);
      const sized = unique.filter(node => {
        try {
          const rect = node.getBoundingClientRect();
          return Number(rect?.width) > 0 && Number(rect?.height) > 0;
        } catch {
          return false;
        }
      });
      if (sized.length === 1) return { el: sized[0], ambiguous: false };
      return pickOne(sized.length ? sized : unique);
    };
    const picked = narrow(collect(root, isAdvancedDisclosureNode));
    if (picked.el || picked.ambiguous) return picked;
    const ariaFallback = narrow(collect(root, node => {
      if (!node || node.nodeType !== 1) return false;
      if (!node.matches?.("button, summary, [role='button']")) return false;
      if (!usable(node) || isForbidden(node)) return false;
      if (isPopupMenuTrigger(node) || isInsideClipCard(node)) return false;
      return isAdvancedDisclosureName(node.getAttribute("aria-label") || "");
    }));
    if (ariaFallback.el || ariaFallback.ambiguous) return ariaFallback;
    return findControls(root, SUNO_LABELS.advanced, "button, summary, [role='button']");
  }

  function controlNameCandidates(el) {
    return [
      el.getAttribute("aria-label"),
      el.getAttribute("placeholder"),
      accessibleName(el),
      nearbyCaption(el),
    ].map(normalizeLabel).filter(Boolean);
  }

  function siblingOfVisibleSimple(el) {
    const parent = el?.parentElement;
    if (!parent) return false;
    const simple = new Set(namesOf(SUNO_LABELS.simple));
    return [...parent.children].some(child => {
      if (child === el || !isVisible(child)) return false;
      const name = normalizeLabel(accessibleName(child) || child.textContent || "");
      return simple.has(name);
    });
  }

  function isAdvancedModeTab(el) {
    if (!el || el.nodeType !== 1) return false;
    if (String(el.tagName).toUpperCase() === "SUMMARY") return false;
    if (el.hasAttribute("aria-expanded")) return false;
    if (el.matches?.("[role='tab'], [role='radio']")) return true;
    if (el.closest?.("[role='tablist'], [role='radiogroup']")) return true;
    return siblingOfVisibleSimple(el);
  }

  function outsideChrome(el) {
    return !el.closest("nav, header, [role='navigation'], [role='banner']");
  }

  function findWorkspace() {
    const selector = "textarea, input, button, summary, [role='textbox'], [role='tab'], [role='switch'], [role='checkbox'], [role='button'], [role='radio'], [contenteditable='true']";
    const coreNames = new Set([
      ...namesOf(SUNO_LABELS.simple),
      ...namesOf(SUNO_LABELS.custom),
      ...namesOf(SUNO_LABELS.songDescription),
      ...namesOf(SUNO_LABELS.lyrics),
      ...namesOf(SUNO_LABELS.stylePrompt),
      ...namesOf(SUNO_LABELS.instrumental),
    ]);
    const titleNames = new Set(namesOf(SUNO_LABELS.title));
    const excludeNames = new Set(namesOf(SUNO_LABELS.excludeStyles));
    const visible = [...document.querySelectorAll(selector)].filter(el => {
      if (!isVisible(el) || insideLoginModal(el)) return false;
      if (!outsideChrome(el)) return false;
      return true;
    });
    const coreSeeds = visible.filter(el => {
      const names = controlNameCandidates(el);
      if (names.some(name => coreNames.has(name))) return true;
      return names.includes("advanced") && isAdvancedModeTab(el);
    });
    if (!coreSeeds.length) return null;
    const enabledCreates = createCandidatesIn(document);
    const anyCreates = createCandidatesIn(document, { allowDisabled: true });
    const createPool = enabledCreates.length ? enabledCreates : anyCreates;
    const extraGroups = [
      { kind: "title", nodes: visible.filter(el => el.matches?.("input, textarea, [role='textbox']") && controlNameCandidates(el).some(name => titleNames.has(name))) },
      { kind: "excludeStyles", nodes: visible.filter(el => el.matches?.("input, textarea, [role='textbox'], [contenteditable='true']") && controlNameCandidates(el).some(name => excludeNames.has(name))) },
      { kind: "advanced", nodes: visible.filter(isAdvancedDisclosureNode) },
      { kind: "create", nodes: anyCreates },
    ];
    const candidates = [];
    const seen = new Set();
    const consider = node => {
      if (!node || node.nodeType !== 1 || seen.has(node)) return;
      seen.add(node);
      if (node === document.body || node === document.documentElement) return;
      if (!isVisible(node) || insideLoginModal(node)) return;
      const kind = containerKind(node);
      if (!kind) return;
      const containedSeeds = coreSeeds.filter(seed => node.contains(seed));
      if (!containedSeeds.length) return;
      let extraKindCount = 0;
      for (const group of extraGroups) {
        if (group.nodes.some(el => node.contains(el))) extraKindCount += 1;
      }
      candidates.push({
        node,
        kind,
        hasCreate: createPool.length ? createPool.some(btn => node.contains(btn)) : false,
        coreSeedCount: containedSeeds.length,
        totalCoverageCount: containedSeeds.length + extraKindCount,
        depth: depthOf(node),
      });
    };
    for (const seed of coreSeeds) {
      let node = seed.parentElement;
      while (node && node !== document.documentElement) {
        consider(node);
        node = node.parentElement;
      }
    }
    if (candidates.length) {
      candidates.sort((a, b) => {
        if (a.hasCreate !== b.hasCreate) return a.hasCreate ? -1 : 1;
        if (a.coreSeedCount !== b.coreSeedCount) return b.coreSeedCount - a.coreSeedCount;
        if (a.totalCoverageCount !== b.totalCoverageCount) return b.totalCoverageCount - a.totalCoverageCount;
        if (a.kind !== b.kind) return a.kind === "semantic" ? -1 : 1;
        return b.depth - a.depth;
      });
      return candidates[0].node;
    }
    if (document.body && coreSeeds.some(seed => document.body.contains(seed))) return document.body;
    return null;
  }

  function checkedState(el) {
    if (!el) return false;
    const aria = el.getAttribute("aria-checked") ?? el.getAttribute("aria-pressed") ?? el.getAttribute("aria-selected");
    if (aria === "true") return true;
    if (aria === "false") return false;
    const selected = el.getAttribute("data-selected");
    if (selected === "true") return true;
    if (selected === "false") return false;
    const dataChecked = el.getAttribute("data-checked");
    if (dataChecked === "" || dataChecked === "true") return true;
    if (dataChecked === "false") return false;
    if (aria == null) {
      const state = String(el.getAttribute("data-state") || "").toLowerCase();
      if (state === "on" || state === "checked" || state === "active") return true;
      if (state === "off" || state === "unchecked" || state === "inactive") return false;
    }
    if (typeof el.checked === "boolean" && el.matches?.("input")) return el.checked;
    return false;
  }

  function readMode(root) {
    const simple = findModeControl(root, SUNO_LABELS.simple);
    const custom = findModeControl(root, SUNO_LABELS.custom);
    if (simple.el && checkedState(simple.el)) return "simple";
    if (custom.el && checkedState(custom.el)) return "custom";
    const lyrics = findControls(root, SUNO_LABELS.lyrics, "textarea, input, [role='textbox'], [contenteditable='true']");
    const description = findControls(root, SUNO_LABELS.songDescription, "textarea, input, [role='textbox'], [contenteditable='true']");
    if (description.el && !lyrics.el) return "simple";
    if (lyrics.el && !description.el) return "custom";
    return null;
  }

  function createNameInfo(el) {
    const name = normalizeLabel(accessibleName(el));
    if (!name) return null;
    if (/playlist|workspace|custom/.test(name)) return null;
    const match = name.match(/^(?:create(?:\s+song)?|生成|创建)(?:\s*[\u00b7|:：,-]?\s*(\d[\d,]*)\b.*)?$/i);
    if (!match) return null;
    const cost = match[1] ? Number(match[1].replace(/,/g, "")) : null;
    return { cost: Number.isFinite(cost) ? cost : null };
  }

  function findCreateButton(root) {
    if (!root) return { el: null, ambiguous: false, cost: null };
    const picked = pickOne(createCandidatesIn(root));
    const cost = picked.el ? createNameInfo(picked.el)?.cost ?? null : null;
    return { ...picked, cost };
  }

  function readMax(el) {
    if (!el) return null;
    const raw = el.getAttribute?.("maxlength");
    if (raw == null || raw === "") return null;
    const value = Number(raw);
    if (!Number.isFinite(value) || value <= 0 || value >= 1e8) return null;
    return value;
  }

  function readEditableText(el) {
    const cleanInline = value => String(value ?? "")
      .replace(/[\u200b-\u200d\ufeff]/g, "")
      .replace(/\u00a0/g, " ");
    const blockTags = new Set(["P", "DIV", "LI", "BLOCKQUOTE", "PRE", "H1", "H2", "H3", "H4", "H5", "H6"]);
    if (!el.querySelector("p, div, li, blockquote, pre, h1, h2, h3, h4, h5, h6, br")) {
      return cleanInline(el.textContent ?? "");
    }
    const isBlock = node => node?.nodeType === 1 && blockTags.has(node.tagName);
    const textFrom = node => {
      const children = [...node.childNodes];
      const hasBlockChild = children.some(isBlock);
      let end = children.length;
      if (end > 0) {
        const last = children[end - 1];
        const onlyBreak = children.length === 1 && last.nodeType === 1 && last.tagName === "BR";
        if (onlyBreak && !hasBlockChild) return "";
        if (!onlyBreak && last.nodeType === 1 && last.tagName === "BR") end -= 1;
      }
      let rendered = "";
      for (let index = 0; index < end; index += 1) {
        const child = children[index];
        if (child.nodeType === 3) {
          const text = cleanInline(child.textContent);
          if (hasBlockChild && !text.trim()) continue;
          rendered += text;
        } else if (child.nodeType === 1 && child.tagName === "BR") {
          rendered += "\n";
        } else if (isBlock(child)) {
          rendered += `${textFrom(child)}\n`;
        } else if (child.nodeType === 1) {
          rendered += textFrom(child);
        }
      }
      return rendered;
    };
    let rendered = textFrom(el);
    if (rendered.endsWith("\n")) rendered = rendered.slice(0, -1);
    return rendered;
  }

  function readText(el) {
    if (!el) return "";
    const editable = el.isContentEditable || el.getAttribute("contenteditable") === "true";
    if (editable) return readEditableText(el);
    if (String(el.tagName).toUpperCase() === "TEXTAREA" || String(el.tagName).toUpperCase() === "INPUT") {
      return String(el.value ?? "");
    }
    if (el.getAttribute("role") === "textbox") return String(el.textContent ?? el.getAttribute("aria-valuetext") ?? "");
    return String(el.textContent ?? "");
  }

  function scaleSlider(el, value) {
    if (!Number.isFinite(value)) return null;
    const maxRaw = el.getAttribute("aria-valuemax");
    const max = maxRaw == null || maxRaw === "" ? null : Number(maxRaw);
    if (max === 1 && value >= 0 && value <= 1) return Math.round(value * 100);
    return value;
  }

  function readSlider(el) {
    if (!el) return null;
    const raw = el.getAttribute("aria-valuenow");
    if (raw != null && raw !== "") return scaleSlider(el, Number(raw));
    const text = el.getAttribute("aria-valuetext");
    if (text != null && text !== "") {
      const match = String(text).match(/-?\d+(?:\.\d+)?/);
      if (match) return scaleSlider(el, Number(match[0]));
    }
    if ("value" in el && String(el.tagName).toUpperCase() === "INPUT") {
      return scaleSlider(el, Number(el.value));
    }
    return null;
  }

  function readModel(root) {
    const control = findModelControl(root);
    if (!control) return "";
    const selected = [...control.querySelectorAll("[aria-selected='true'], [aria-checked='true']")].find(isVisible);
    const own = [...control.childNodes].filter(node => node.nodeType === 3).map(node => node.textContent).join(" ");
    const text = selected
      ? (selected.getAttribute("aria-label") || selected.textContent || "")
      : (own.trim() || control.getAttribute("aria-label") || "");
    const match = String(text).match(/v\s*\d+(?:\s*\.\s*\d+)?(?:\s*\+|\s*-\s*all)?/i);
    if (match) return match[0].replace(/\s+/g, "");
    const fallback = String(text).replace(/\s+/g, " ").trim();
    return /model/i.test(fallback) ? "" : fallback;
  }

  function findModelControl(root) {
    if (!root) return null;
    const nodes = [...root.querySelectorAll("[role='combobox'], [role='listbox'], button, [role='button']")].filter(usable);
    const scored = nodes.filter(el => {
      if (isForbidden(el)) return false;
      if (createNameInfo(el)) return false;
      const text = `${accessibleName(el)} ${el.textContent || ""}`;
      return /model/i.test(text) || /v\s*\d/i.test(text);
    });
    return pickOne(scored).el;
  }

  function fieldMap(root) {
    const textRole = "textarea, input, [role='textbox'], [contenteditable='true']";
    const map = {
      songDescription: findControls(root, SUNO_LABELS.songDescription, textRole),
      lyrics: findControls(root, SUNO_LABELS.lyrics, textRole),
      stylePrompt: findControls(root, SUNO_LABELS.stylePrompt, textRole),
      excludeStyles: findControls(root, SUNO_LABELS.excludeStyles, textRole),
      title: findControls(root, SUNO_LABELS.title, "input, textarea, [role='textbox']"),
      instrumental: findControls(root, SUNO_LABELS.instrumental, "[role='switch'], [role='checkbox'], input[type='checkbox']"),
      weirdness: findControls(root, SUNO_LABELS.weirdness, "input[type='range'], [role='slider']"),
      styleInfluence: findControls(root, SUNO_LABELS.styleInfluence, "input[type='range'], [role='slider']"),
      audioInfluence: findControls(root, SUNO_LABELS.audioInfluence, "input[type='range'], [role='slider']"),
      vocalGender: findControls(root, SUNO_LABELS.vocalGender, "[role='radiogroup'], fieldset, [role='group']"),
    };
    return map;
  }

  function limitsFrom(map) {
    const limits = {};
    for (const key of ["songDescription", "lyrics", "stylePrompt", "excludeStyles", "title"]) {
      const max = readMax(map[key]?.el);
      if (max) limits[key] = max;
    }
    return limits;
  }

  function fieldsFrom(root, map) {
    const fields = [];
    const mode = readMode(root);
    fields.push({ key: "mode", value: mode, maxLength: null });
    if (map.instrumental?.el) fields.push({ key: "instrumental", value: checkedState(map.instrumental.el), maxLength: null });
    else if (mode === "custom" && map.lyrics?.el && !map.instrumental?.el) {
      fields.push({ key: "instrumental", value: normalizeText(readText(map.lyrics.el)) === "", maxLength: null });
    }
    for (const key of ["songDescription", "lyrics", "stylePrompt", "excludeStyles", "title"]) {
      if (!map[key]?.el) continue;
      fields.push({ key, value: readText(map[key].el), maxLength: readMax(map[key].el) });
    }
    for (const key of ["weirdness", "styleInfluence", "audioInfluence"]) {
      if (!map[key]?.el) continue;
      fields.push({ key, value: readSlider(map[key].el), maxLength: null });
    }
    const gender = readGender(root);
    if (gender.group) fields.push({ key: "vocalGender", value: gender.value, maxLength: null });
    fields.push({ key: "model", value: readModel(root), maxLength: null });
    return fields;
  }

  function readGender(root) {
    const options = genderOptions(root);
    const selected = options.find(item => checkedState(item.el));
    return { group: options.length > 0, value: selected ? selected.value : "", options };
  }

  function genderOptions(root) {
    if (!root) return [];
    const group = findControls(root, SUNO_LABELS.vocalGender, "[role='radiogroup'], fieldset, section, div, [role='group']").el;
    const scope = group || root;
    const nodes = [...scope.querySelectorAll("input[type='radio'], [role='radio'], button, [role='button']")].filter(usable);
    const options = [];
    for (const el of nodes) {
      const name = normalizeLabel(accessibleName(el));
      if (namesOf(SUNO_LABELS.male).includes(name)) options.push({ el, value: "male" });
      if (namesOf(SUNO_LABELS.female).includes(name)) options.push({ el, value: "female" });
    }
    return options;
  }

  async function settle() {
    await Promise.resolve();
    await new Promise(resolve => {
      let finished = false;
      const done = () => {
        if (finished) return;
        finished = true;
        resolve();
      };
      const view = document.defaultView || globalThis;
      const raf = view.requestAnimationFrame;
      const timer = view.setTimeout || setTimeout;
      if (typeof raf === "function") {
        raf(() => raf(() => done()));
        timer(done, 32);
      } else {
        timer(done, 0);
      }
    });
  }

  function dispatchInput(el, next) {
    if (halted) return;
    const view = viewOf(el);
    const InputCtor = typeof view.InputEvent === "function" ? view.InputEvent : (typeof InputEvent === "function" ? InputEvent : null);
    if (InputCtor) {
      try {
        el.dispatchEvent(new InputCtor("input", { bubbles: true, inputType: "insertReplacementText", data: next }));
        return;
      } catch { /* fall through */ }
    }
    const EventCtor = view.Event || Event;
    el.dispatchEvent(new EventCtor("input", { bubbles: true }));
  }

  function dispatchChange(el) {
    if (halted) return;
    const view = viewOf(el);
    const EventCtor = view.Event || Event;
    el.dispatchEvent(new EventCtor("change", { bubbles: true }));
  }

  function pressKey(el, key, code, keyCode) {
    if (halted || !el) return;
    const view = viewOf(el);
    const Keyboard = typeof view.KeyboardEvent === "function" ? view.KeyboardEvent : (typeof KeyboardEvent === "function" ? KeyboardEvent : null);
    if (!Keyboard) return;
    const init = { key, code, keyCode, bubbles: true, cancelable: true };
    try { el.dispatchEvent(new Keyboard("keydown", init)); } catch { /* readback verifies */ }
    try { el.dispatchEvent(new Keyboard("keyup", init)); } catch { /* readback verifies */ }
  }

  function dispatchBeforeInput(el, inputType) {
    if (halted || !el) return;
    const view = viewOf(el);
    const InputCtor = typeof view.InputEvent === "function" ? view.InputEvent : (typeof InputEvent === "function" ? InputEvent : null);
    if (!InputCtor) return;
    try {
      el.dispatchEvent(new InputCtor("beforeinput", { bubbles: true, cancelable: true, inputType }));
    } catch { /* readback verifies */ }
  }

  function writeNative(el, next) {
    const blocked = targetBlocked(el);
    if (blocked) return { ok: false, reason: "gated", gate: blocked };
    const view = viewOf(el);
    const tag = String(el.tagName || "").toUpperCase();
    if (tag !== "TEXTAREA" && tag !== "INPUT") return { ok: false, reason: "unsupported-control" };
    const proto = tag === "TEXTAREA"
      ? view.HTMLTextAreaElement?.prototype
      : view.HTMLInputElement?.prototype;
    const set = proto ? Object.getOwnPropertyDescriptor(proto, "value")?.set : null;
    if (!set) return { ok: false, reason: "setter-missing" };
    const previous = el.value;
    set.call(el, next);
    if (el._valueTracker && typeof el._valueTracker.setValue === "function") el._valueTracker.setValue(previous);
    dispatchInput(el, next);
    dispatchChange(el);
    return { ok: true };
  }

  function richText(el) {
    if (!el || el.nodeType !== 1) return false;
    const tag = String(el.tagName || "").toUpperCase();
    if (tag === "TEXTAREA" || tag === "INPUT") return false;
    return el.isContentEditable || el.getAttribute("contenteditable") === "true" || el.getAttribute("role") === "textbox";
  }

  async function writeEditable(el, next, { fallbackTextContent = false } = {}) {
    const blocked = targetBlocked(el);
    if (blocked) return { ok: false, reason: "gated", gate: blocked };
    if (!richText(el)) return { ok: false, reason: "unsupported-control" };
    const doc = el.ownerDocument || document;
    const isLexical = el.getAttribute("data-lexical-editor") === "true";
    const commandReady = typeof doc.execCommand === "function" && (isLexical || !inJsdom());
    const useCommand = commandReady && (!fallbackTextContent || isLexical);
    if (!useCommand) {
      if (isLexical) return { ok: true };
      if (!isForbidden(el) && typeof el.focus === "function") el.focus();
      el.textContent = next;
      dispatchInput(el, next);
      dispatchChange(el);
      return { ok: true };
    }

    async function selectAllEditable(target) {
      const gate = targetBlocked(target);
      if (gate) return gate;
      if (!isForbidden(target) && typeof target.focus === "function") target.focus();
      await settle();
      const focused = liveGate();
      if (focused) return focused;
      const view = viewOf(target);
      try {
        const range = typeof doc.createRange === "function" ? doc.createRange() : new view.Range();
        const filter = view.NodeFilter || (typeof NodeFilter !== "undefined" ? NodeFilter : null);
        const showText = filter && filter.SHOW_TEXT ? filter.SHOW_TEXT : 4;
        let first = null;
        let last = null;
        if (typeof doc.createTreeWalker === "function") {
          const walker = doc.createTreeWalker(target, showText);
          let node = walker.nextNode();
          while (node) {
            if (!first) first = node;
            last = node;
            node = walker.nextNode();
          }
        }
        if (first && last) {
          range.setStart(first, 0);
          range.setEnd(last, String(last.textContent || "").length);
        } else {
          range.selectNodeContents(target);
        }
        const selection = typeof view.getSelection === "function" ? view.getSelection() : null;
        if (selection) {
          selection.removeAllRanges();
          selection.addRange(range);
        }
      } catch { /* selectionchange still notifies Lexical */ }
      try {
        const EventCtor = view.Event || Event;
        doc.dispatchEvent(new EventCtor("selectionchange"));
      } catch { /* readback verifies */ }
      await settle();
      return null;
    }

    if (normalizeText(readText(el)) !== "") {
      const g1 = await selectAllEditable(el);
      if (g1) return { ok: false, reason: "gated", gate: g1 };
      try { doc.execCommand("delete", false); } catch { /* readback verifies */ }
      await settle();
      const deleted = liveGate();
      if (deleted) return { ok: false, reason: "gated", gate: deleted };
      if (normalizeText(readText(el)) !== "") {
        const g2 = await selectAllEditable(el);
        if (g2) return { ok: false, reason: "gated", gate: g2 };
        dispatchBeforeInput(el, "deleteContentBackward");
        pressKey(el, "Backspace", "Backspace", 8);
        await settle();
        const keyed = liveGate();
        if (keyed) return { ok: false, reason: "gated", gate: keyed };
      }
    }
    if (String(next ?? "") === "") return { ok: true };
    if (doc.activeElement !== el && !isForbidden(el) && typeof el.focus === "function") {
      el.focus();
      await Promise.resolve();
    }
    const lines = String(next).replace(/\r\n/g, "\n").replace(/\r/g, "\n").split("\n");
    for (let i = 0; i < lines.length; i += 1) {
      const gate = liveGate();
      if (gate) return { ok: false, reason: "gated", gate };
      if (lines[i].length > 0) {
        try { doc.execCommand("insertText", false, lines[i]); } catch { /* readback verifies */ }
        await Promise.resolve();
      }
      if (i < lines.length - 1) {
        const beforeBreaks = el.querySelectorAll("p, div, br").length;
        try { doc.execCommand("insertParagraph", false); } catch { /* try beforeinput next */ }
        await Promise.resolve();
        if (el.querySelectorAll("p, div, br").length === beforeBreaks) {
          dispatchBeforeInput(el, "insertParagraph");
          await Promise.resolve();
        }
        if (el.querySelectorAll("p, div, br").length === beforeBreaks) {
          pressKey(el, "Enter", "Enter", 13);
          await Promise.resolve();
        }
      }
    }
    return { ok: true };
  }

  async function writeSlider(el, target) {
    const tag = String(el.tagName || "").toUpperCase();
    const type = String(el.getAttribute("type") || "").toLowerCase();
    if (tag === "INPUT" && type === "range") {
      const wrote = writeNative(el, String(target));
      if (wrote.gate) return { ok: false, reason: "slider-unreachable", gate: wrote.gate };
      await settle();
      const waited = liveGate();
      if (waited) return { ok: false, reason: "slider-unreachable", gate: waited };
      if (readSlider(el) === target) return { ok: true };
      if (wrote.ok) {
        const again = writeNative(el, String(target));
        if (again.gate) return { ok: false, reason: "slider-unreachable", gate: again.gate };
        await settle();
        const waitedAgain = liveGate();
        if (waitedAgain) return { ok: false, reason: "slider-unreachable", gate: waitedAgain };
        if (readSlider(el) === target) return { ok: true };
      }
    }
    const blocked = targetBlocked(el);
    if (blocked) return { ok: false, reason: "slider-unreachable", gate: blocked };
    if (typeof el.focus === "function") el.focus();
    const view = viewOf(el);
    const Keyboard = view.KeyboardEvent || (typeof KeyboardEvent === "function" ? KeyboardEvent : null);
    if (!Keyboard) {
      await settle();
      const waited = liveGate();
      if (waited) return { ok: false, reason: "slider-unreachable", gate: waited };
      return readSlider(el) === target ? { ok: true } : { ok: false, reason: "slider-unreachable" };
    }
    let guard = 0;
    while (readSlider(el) !== target && guard < 110) {
      const before = readSlider(el);
      const key = target > (before ?? 0) ? "ArrowRight" : "ArrowLeft";
      const gate = targetBlocked(el);
      if (gate) return { ok: false, reason: "slider-unreachable", gate };
      el.dispatchEvent(new Keyboard("keydown", { key, bubbles: true }));
      try { el.dispatchEvent(new Keyboard("keyup", { key, bubbles: true })); } catch { /* ignore */ }
      await settle();
      const waited = liveGate();
      if (waited) return { ok: false, reason: "slider-unreachable", gate: waited };
      if (readSlider(el) === before) break;
      guard += 1;
    }
    return readSlider(el) === target ? { ok: true } : { ok: false, reason: "slider-unreachable" };
  }

  function truncated(expected, actual, maxLength) {
    if (!(maxLength > 0)) return false;
    const exp = normalizeText(expected);
    const act = normalizeText(actual);
    if (act === exp) return false;
    const cut = normalizeText(String(expected ?? "").slice(0, maxLength));
    const cutNorm = normalizeText(exp.slice(0, maxLength));
    return act === cut || act === cutNorm;
  }

  function numberOrNull(value) {
    if (value === null || value === undefined || value === "") return null;
    const number = Number(value);
    if (!Number.isFinite(number)) return null;
    return Math.max(0, Math.min(100, Math.round(number)));
  }

  function briefOf(raw) {
    const source = raw && typeof raw === "object" ? raw : {};
    const mode = source.mode === "simple" ? "simple" : "custom";
    return {
      mode,
      instrumental: source.instrumental === true || source.instrumental === "true" || source.instrumental === 1,
      title: String(source.title ?? ""),
      stylePrompt: String(source.stylePrompt ?? ""),
      excludeStyles: String(source.excludeStyles ?? ""),
      lyrics: String(source.lyrics ?? ""),
      songDescription: String(source.songDescription ?? ""),
      vocalGender: source.vocalGender === "male" || source.vocalGender === "female" ? source.vocalGender : "",
      weirdness: numberOrNull(source.weirdness),
      styleInfluence: numberOrNull(source.styleInfluence),
      modelHint: String(source.modelHint ?? "").trim(),
    };
  }

  function applicablePlan(brief) {
    const plan = [{ key: "mode", kind: "mode", expected: brief.mode }, { key: "instrumental", kind: "bool", expected: brief.instrumental }];
    if (brief.mode === "simple") {
      plan.push({ key: "songDescription", kind: "text", expected: brief.songDescription });
      return plan;
    }
    plan.push({ key: "lyrics", kind: "text", expected: brief.instrumental ? "" : brief.lyrics });
    plan.push({ key: "stylePrompt", kind: "text", expected: brief.stylePrompt });
    if (brief.title.trim()) plan.push({ key: "title", kind: "text", expected: brief.title });
    if (brief.excludeStyles.trim()) plan.push({ key: "excludeStyles", kind: "text", expected: brief.excludeStyles });
    if (!brief.instrumental && brief.vocalGender) plan.push({ key: "vocalGender", kind: "gender", expected: brief.vocalGender });
    if (brief.weirdness !== null) plan.push({ key: "weirdness", kind: "slider", expected: brief.weirdness });
    if (brief.styleInfluence !== null) plan.push({ key: "styleInfluence", kind: "slider", expected: brief.styleInfluence });
    if (brief.modelHint) plan.push({ key: "model", kind: "model", expected: brief.modelHint });
    return plan;
  }

  function needsAdvanced(plan) {
    return plan.some(item => ["excludeStyles", "vocalGender", "weirdness", "styleInfluence"].includes(item.key));
  }

  let lastAdvancedTrace = null;

  function summarizeDisclosureCandidates(root) {
    const out = [];
    for (const node of [...document.querySelectorAll("button, summary, [role='button']")]) {
      const raw = `${node.getAttribute("aria-label") || ""} ${node.textContent || ""}`;
      if (!/more options|advanced options/i.test(raw)) continue;
      let rect = null;
      try {
        const r = node.getBoundingClientRect();
        rect = [Math.round(r.x), Math.round(r.y), Math.round(r.width), Math.round(r.height)];
      } catch { rect = null; }
      out.push({
        tag: String(node.tagName || "").toLowerCase(),
        inRoot: Boolean(root && root.contains(node)),
        visible: isVisible(node),
        disabled: isDisabled(node),
        forbidden: isForbidden(node),
        matched: isAdvancedDisclosureNode(node),
        expanded: node.getAttribute("aria-expanded"),
        rect,
      });
      if (out.length >= 6) break;
    }
    return out;
  }

  async function ensureAdvanced(root, plan) {
    if (!needsAdvanced(plan)) return root;
    const advancedKeys = ["excludeStyles", "vocalGender", "weirdness", "styleInfluence", "audioInfluence"];
    const snapshot = current => {
      const mapped = fieldMap(current);
      const gender = readGender(current);
      const present = key => key === "vocalGender" ? gender.options.length > 0 : Boolean(mapped[key]?.el);
      return {
        anyVisible: advancedKeys.some(present),
        missing: plan.filter(item => advancedKeys.includes(item.key) && !present(item.key)).map(item => item.key),
      };
    };
    const state = snapshot(root);
    const trace = {
      missingBefore: state.missing,
      anyVisibleBefore: state.anyVisible,
      rootTag: String(root?.tagName || "").toLowerCase(),
      rootCls: String(root?.className || "").slice(0, 60),
      candidates: summarizeDisclosureCandidates(root),
      picked: false,
      ambiguous: false,
      step: "init",
      expandedBefore: null,
      expandedAfter: null,
      missingAfter: null,
    };
    lastAdvancedTrace = trace;
    if (!state.missing.length) {
      trace.step = "none-missing";
      trace.missingAfter = [];
      return root;
    }
    const disclosure = findAdvancedDisclosure(root);
    trace.ambiguous = Boolean(disclosure.ambiguous);
    const el = disclosure.el;
    if (!el || isForbidden(el)) {
      trace.step = !el ? "no-disclosure" : "forbidden";
      return root;
    }
    trace.picked = true;
    const expanded = el.getAttribute("aria-expanded");
    trace.expandedBefore = expanded;
    const details = el.closest("details");
    const alreadyExpanded = expanded === "true" || Boolean(details && details.open === true);
    const explicitlyCollapsed = expanded === "false" || Boolean(details && details.open === false);
    if (!alreadyExpanded && !explicitlyCollapsed && state.anyVisible) {
      trace.step = "implicit-open";
      return root;
    }
    const waitForControls = async limitMs => {
      const pending = new Set(state.missing);
      const view = document.defaultView || globalThis;
      const timer = view.setTimeout || setTimeout;
      const started = Date.now();
      while (pending.size && Date.now() - started <= limitMs) {
        const gate = liveGate();
        if (gate) return gate;
        const current = snapshot(findWorkspace() || root);
        if (current.missing.length === 0) break;
        if (inJsdom() || Date.now() - started >= limitMs) break;
        await new Promise(resolve => timer(resolve, 50));
      }
      return null;
    };
    const stillCollapsed = () => {
      const liveEl = el.isConnected ? el : findAdvancedDisclosure(findWorkspace() || root).el;
      if (!liveEl) return false;
      if (liveEl.getAttribute("aria-expanded") === "false") return true;
      const liveDetails = liveEl.closest?.("details");
      if (liveDetails && liveDetails.open === false) return true;
      return false;
    };
    if (alreadyExpanded) {
      trace.step = "already-expanded";
      const waited = await waitForControls(600);
      if (waited) return waited;
      const endRoot = findWorkspace() || root;
      trace.expandedAfter = (el.isConnected ? el : findAdvancedDisclosure(endRoot).el)?.getAttribute?.("aria-expanded") ?? null;
      trace.missingAfter = snapshot(endRoot).missing;
      return endRoot;
    }
    const waitWhileCollapsed = async limitMs => {
      const view = document.defaultView || globalThis;
      const timer = view.setTimeout || setTimeout;
      const started = Date.now();
      while (stillCollapsed() && Date.now() - started <= limitMs) {
        const gate = liveGate();
        if (gate) return gate;
        if (inJsdom() || Date.now() - started >= limitMs) break;
        await new Promise(resolve => timer(resolve, 40));
      }
      return null;
    };
    const blocked = targetBlocked(el);
    if (blocked) {
      trace.step = "blocked";
      return blocked;
    }
    try { el.scrollIntoView?.({ block: "center", inline: "nearest" }); } catch { /* click still runs */ }
    await settle();
    let after = liveGate();
    if (after) return after;
    trace.step = "native-click";
    activate(el);
    await settle();
    after = liveGate();
    if (after) return after;
    const waited0 = await waitWhileCollapsed(240);
    if (waited0) return waited0;
    if (stillCollapsed()) {
      const target = el.isConnected ? el : findAdvancedDisclosure(findWorkspace() || root).el;
      if (target) {
        trace.step = "interactive-click";
        activateInteractive(target);
        await settle();
        after = liveGate();
        if (after) return after;
        const waited1 = await waitWhileCollapsed(240);
        if (waited1) return waited1;
      }
    }
    if (stillCollapsed()) {
      const target = el.isConnected ? el : findAdvancedDisclosure(findWorkspace() || root).el;
      if (target) {
        trace.step = "inner-label-click";
        const innerLabel = [...target.querySelectorAll("div, span, p")].find(node => {
          if (node.closest("svg")) return false;
          const own = normalizeLabel(node.textContent || "");
          return (own === "more options" || own === "advanced options") && isVisible(node);
        });
        if (innerLabel && !isForbidden(innerLabel)) {
          activateInteractive(innerLabel);
        } else {
          activate(target);
        }
        await settle();
        after = liveGate();
        if (after) return after;
        const waited2 = await waitWhileCollapsed(240);
        if (waited2) return waited2;
      }
    }
    if (stillCollapsed()) {
      const target = el.isConnected ? el : findAdvancedDisclosure(findWorkspace() || root).el;
      if (target) {
        trace.step = "key-enter";
        if (!isForbidden(target) && typeof target.focus === "function") target.focus();
        pressKey(target, "Enter", "Enter", 13);
        await settle();
        after = liveGate();
        if (after) return after;
        const waited3 = await waitWhileCollapsed(200);
        if (waited3) return waited3;
      }
    }
    if (stillCollapsed()) {
      const target = el.isConnected ? el : findAdvancedDisclosure(findWorkspace() || root).el;
      if (target) {
        trace.step = "key-space";
        pressKey(target, " ", "Space", 32);
        await settle();
        after = liveGate();
        if (after) return after;
      }
    }
    const waited = await waitForControls(1000);
    if (waited) return waited;
    const endRoot = findWorkspace() || root;
    trace.expandedAfter = (el.isConnected ? el : findAdvancedDisclosure(endRoot).el)?.getAttribute?.("aria-expanded") ?? null;
    trace.missingAfter = snapshot(endRoot).missing;
    return endRoot;
  }

  async function writeTextField(locate, expected) {
    const early = liveGate();
    if (early) return { ok: false, reason: "gated", gate: early, actual: "" };
    let current = locate();
    if (!current?.el) return { ok: false, reason: current?.ambiguous ? "ambiguous" : "not-on-page", actual: "" };
    if (current.ambiguous || !current.el) return { ok: false, reason: "ambiguous", actual: "" };
    let wrote = richText(current.el) ? await writeEditable(current.el, expected) : writeNative(current.el, expected);
    if (wrote.gate) return { ok: false, reason: "gated", gate: wrote.gate, actual: readText(current.el) };
    await settle();
    const mid = liveGate();
    if (mid) return { ok: false, reason: "gated", gate: mid, actual: readText(locate()?.el) };
    current = locate();
    let actual = readText(current?.el);
    const maxLength = readMax(current?.el);
    if (!wrote.ok) return { ok: false, reason: wrote.reason || "unsupported-control", actual, maxLength };
    if (normalizeText(actual) === normalizeText(expected) || truncated(expected, actual, maxLength)) {
      return { ok: normalizeText(actual) === normalizeText(expected), reason: truncated(expected, actual, maxLength) ? "truncated-to-maxlength" : "", actual, maxLength };
    }
    if (current?.el) {
      const again = liveGate();
      if (again) return { ok: false, reason: "gated", gate: again, actual };
      const lexical = current.el.getAttribute("data-lexical-editor") === "true";
      if (lexical) wrote = await writeEditable(current.el, expected);
      else if (richText(current.el)) wrote = await writeEditable(current.el, expected, { fallbackTextContent: true });
      else wrote = writeNative(current.el, expected);
      if (wrote.gate) return { ok: false, reason: "gated", gate: wrote.gate, actual: readText(current.el) };
      await settle();
      const after = liveGate();
      if (after) return { ok: false, reason: "gated", gate: after, actual: readText(locate()?.el) };
      current = locate();
      actual = readText(current?.el);
    }
    const matched = normalizeText(actual) === normalizeText(expected);
    let reason = matched ? "" : (wrote.reason || "mismatch");
    if (!matched && truncated(expected, actual, readMax(current?.el))) reason = "truncated-to-maxlength";
    if (!matched && !normalizeText(actual) && normalizeText(expected)) reason = reason === "truncated-to-maxlength" ? reason : "empty";
    return { ok: matched, reason, actual, maxLength: readMax(current?.el) ?? maxLength };
  }

  function comparePlan(root, plan) {
    const map = fieldMap(root);
    const diffs = [];
    for (const item of plan) {
      if (item.kind === "mode") {
        const actual = readMode(root);
        const matched = actual === item.expected;
        diffs.push({ key: "mode", expected: item.expected, actual, matched, reason: matched ? "" : (actual ? "mismatch" : "not-on-page") });
        continue;
      }
      if (item.kind === "bool") {
        const found = map.instrumental;
        if (found?.el) {
          const actual = checkedState(found.el);
          diffs.push({ key: item.key, expected: item.expected, actual, matched: actual === item.expected, reason: actual === item.expected ? "" : "mismatch" });
          continue;
        }
        if (found?.ambiguous) {
          diffs.push({ key: item.key, expected: item.expected, actual: null, matched: false, reason: "ambiguous" });
          continue;
        }
        if (readMode(root) === "custom" && map.lyrics?.el) {
          const actual = normalizeText(readText(map.lyrics.el)) === "";
          const matched = actual === item.expected;
          diffs.push({ key: item.key, expected: item.expected, actual, matched, reason: matched ? "" : "mismatch" });
          continue;
        }
        diffs.push({ key: item.key, expected: item.expected, actual: null, matched: false, reason: "not-on-page" });
        continue;
      }
      if (item.kind === "gender") {
        const genderState = readGender(root);
        const actual = genderState.value;
        const matched = actual === item.expected;
        const reason = matched ? "" : (genderState.options.length ? "mismatch" : "not-on-page");
        diffs.push({ key: item.key, expected: item.expected, actual, matched, reason });
        continue;
      }
      if (item.kind === "slider") {
        const found = map[item.key];
        if (!found?.el) {
          diffs.push({ key: item.key, expected: item.expected, actual: null, matched: false, reason: found?.ambiguous ? "ambiguous" : "not-on-page" });
          continue;
        }
        const actual = readSlider(found.el);
        const matched = actual === item.expected;
        const reason = matched ? "" : (item.reason || "mismatch");
        diffs.push({ key: item.key, expected: item.expected, actual, matched, reason });
        continue;
      }
      if (item.kind === "model") {
        const actual = readModel(root);
        const matched = Boolean(actual) && normVersion(actual) === normVersion(item.expected);
        const reason = matched ? "" : (item.reason || (actual ? "mismatch" : "not-on-page"));
        diffs.push({ key: "model", expected: item.expected, actual, matched, reason });
        continue;
      }
      const found = map[item.key];
      if (!found?.el) {
        diffs.push({ key: item.key, expected: item.expected, actual: "", matched: false, reason: found?.ambiguous ? "ambiguous" : "not-on-page" });
        continue;
      }
      const actual = readText(found.el);
      const maxLength = readMax(found.el);
      if (truncated(item.expected, actual, maxLength)) {
        diffs.push({ key: item.key, expected: item.expected, actual, matched: false, reason: "truncated-to-maxlength" });
        continue;
      }
      const matched = normalizeText(actual) === normalizeText(item.expected);
      let reason = "";
      if (!matched) reason = !normalizeText(actual) && normalizeText(item.expected) ? "empty" : "mismatch";
      diffs.push({ key: item.key, expected: item.expected, actual, matched, reason });
    }
    const applicable = diffs.length;
    const matched = diffs.filter(item => item.matched).length;
    return { diffs, matched, applicable };
  }

  function safeHttps(raw) {
    if (!raw) return null;
    const text = String(raw).trim();
    if (!text || /^blob:/i.test(text) || /^javascript:/i.test(text)) return null;
    try {
      const url = new URL(text, location.href);
      if (url.protocol !== "https:" || url.username || url.password) return null;
      return url.href;
    } catch {
      return null;
    }
  }

  function uuidFromHref(href) {
    if (!href || /^javascript:/i.test(String(href))) return null;
    try {
      const url = new URL(href, location.href);
      if (url.protocol !== "https:" || url.username || url.password) return null;
      const host = url.hostname.toLowerCase();
      if (host !== "suno.com" && host !== "www.suno.com") return null;
      const match = url.pathname.match(/^\/song\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/i);
      if (!match || !UUID_RE.test(match[1])) return null;
      return match[1].toLowerCase();
    } catch {
      return null;
    }
  }

  function audioFrom(card) {
    const nodes = [...card.querySelectorAll("audio, video, source, a[download]")];
    for (const el of nodes) {
      const raw = el.currentSrc || el.getAttribute("src") || el.getAttribute("href");
      const safe = safeHttps(raw);
      if (safe) return safe;
    }
    return null;
  }

  function durationFrom(card) {
    const Filter = card.ownerDocument?.defaultView?.NodeFilter || NodeFilter;
    try {
      const walker = document.createTreeWalker(card, Filter.SHOW_TEXT);
      let node = walker.nextNode();
      while (node) {
        const text = String(node.textContent || "").trim();
        if (/^\d{1,2}:\d{2}$/.test(text)) return text;
        node = walker.nextNode();
      }
    } catch { /* ignore */ }
    return null;
  }

  function cardTitle(card, link) {
    const heading = [...card.querySelectorAll("h1, h2, h3, h4, h5, h6")].find(isVisible);
    if (heading) return String(heading.textContent || "").replace(/\s+/g, " ").trim();
    if (link) return String(accessibleName(link) || link.textContent || "").replace(/\s+/g, " ").trim();
    return "";
  }

  function cardRoot(anchor) {
    const role = anchor.closest?.("article, [role='listitem'], [role='row']");
    if (role) return role;
    let parent = anchor.parentElement;
    for (let depth = 0; parent && depth < 6; depth += 1, parent = parent.parentElement) {
      if (parent.querySelector("h1, h2, h3, h4, h5, h6") && (durationFrom(parent) || parent.querySelector("[role='progressbar'], progress"))) {
        return parent;
      }
    }
    return anchor.parentElement || anchor;
  }

  function incompleteProgress(card) {
    const bars = [...card.querySelectorAll("[role='progressbar'], progress")].filter(isVisible);
    return bars.some(bar => {
      const now = Number(bar.getAttribute("aria-valuenow") ?? bar.value);
      const max = Number(bar.getAttribute("aria-valuemax") ?? bar.max ?? 100);
      if (Number.isFinite(now) && Number.isFinite(max) && max > 0 && now >= max) return false;
      return true;
    });
  }

  function statusSourceText(card) {
    const parts = [];
    const title = normalizeLabel(cardTitle(card, null));
    if (card.getAttribute?.("aria-busy") === "true") parts.push("generating");
    const selector = "[role='status'], [role='progressbar'], [aria-busy='true'], progress, [data-status], span, small, p, [class*='badge'], [class*='status']";
    for (const el of card.querySelectorAll(selector)) {
      if (!isVisible(el)) continue;
      if (el.closest("h1, h2, h3, h4, h5, h6, a, [role='heading']")) continue;
      if (el.querySelector("h1, h2, h3, h4, h5, h6, a[href]")) continue;
      if (el.getAttribute("aria-busy") === "true") parts.push("generating");
      const label = el.getAttribute("aria-label") || "";
      const named = el.getAttribute("data-status") || "";
      const text = String(el.textContent || "").replace(/\s+/g, " ").trim();
      if (title && normalizeLabel(text) === title) continue;
      if (label) parts.push(label);
      if (named) parts.push(named);
      if (text) parts.push(text);
    }
    return parts.join(" ");
  }

  function mapStatus(card, audioUrl, duration) {
    const text = statusSourceText(card);
    if (/(\berror\b|\bfailed\b|\brefunded\b|失败)/i.test(text)) return "error";
    if (/(\bqueued\b|\bin queue\b|\bsubmitted\b|排队)/i.test(text)) return "queued";
    const progress = incompleteProgress(card);
    if (progress || /(\bgenerating\b|\bcreating\b|\bworking\b|生成中)/i.test(text)) return "generating";
    if (/\bstreaming\b/i.test(text) && audioUrl) return "streaming";
    if (duration && !progress) return "ready";
    return "unknown";
  }

  function clipFrom(id, card, link) {
    const audioUrl = audioFrom(card);
    const duration = durationFrom(card);
    return {
      id,
      title: cardTitle(card, link),
      duration,
      status: mapStatus(card, audioUrl, duration),
      songUrl: `https://suno.com/song/${id}`,
      audioUrl,
    };
  }

  function collectClips(scope) {
    const root = scope || document;
    const byId = new Map();
    const remember = clip => {
      if (!clip?.id) return;
      const prev = byId.get(clip.id);
      if (!prev) {
        byId.set(clip.id, clip);
        return;
      }
      const rank = status => ({ ready: 5, error: 4, streaming: 3, generating: 2, queued: 1, unknown: 0 })[status] || 0;
      if (rank(clip.status) >= rank(prev.status)) {
        byId.set(clip.id, {
          ...prev,
          ...clip,
          title: clip.title || prev.title,
          duration: clip.duration || prev.duration,
          audioUrl: clip.audioUrl || prev.audioUrl,
        });
      }
    };
    for (const link of [...root.querySelectorAll("a[href]")]) {
      if (!isVisible(link)) continue;
      const id = uuidFromHref(link.getAttribute("href"));
      if (!id) continue;
      remember(clipFrom(id, cardRoot(link), link));
    }
    const holders = [...root.querySelectorAll("[data-clip-id], [data-id]")];
    for (const holder of holders) {
      if (!isVisible(holder)) continue;
      const raw = holder.getAttribute("data-clip-id") || holder.getAttribute("data-id") || "";
      if (!UUID_RE.test(raw)) continue;
      if (holder.closest("a[href]") && uuidFromHref(holder.closest("a[href]").getAttribute("href"))) continue;
      const id = raw.toLowerCase();
      remember(clipFrom(id, cardRoot(holder), null));
    }
    return [...byId.values()];
  }

  function songClip(id) {
    const titleNode = [...document.querySelectorAll("h1, h2")].find(isVisible);
    const audioUrl = audioFrom(document.body);
    const duration = durationFrom(document.body);
    return {
      id,
      title: titleNode ? String(titleNode.textContent || "").replace(/\s+/g, " ").trim() : "",
      duration,
      status: duration ? "ready" : "unknown",
      songUrl: `https://suno.com/song/${id}`,
      audioUrl,
    };
  }

  function modelOptionNodes() {
    const popups = [...document.querySelectorAll("[role='listbox'], [role='menu'], [data-radix-popper-content-wrapper]")].filter(el => isVisible(el) && !insideLoginModal(el));
    const scopes = popups.length ? popups : [document];
    const picked = scopes.flatMap(scope => [...scope.querySelectorAll("[role='option'], [role='menuitem']")]);
    const visible = picked.filter(el => usable(el) && !isForbidden(el));
    if (visible.length || !popups.length) return visible;
    return [...document.querySelectorAll("[role='option'], [role='menuitem']")].filter(el => usable(el) && !isForbidden(el));
  }

  async function selectModel(root, hint) {
    const current = readModel(root);
    if (normVersion(current) === normVersion(hint)) return { ok: true, actual: current };
    const opener = findModelControl(root);
    if (!opener) return { ok: false, reason: "not-on-page", actual: current };
    const blocked = targetBlocked(opener);
    if (blocked) return { ok: false, reason: "gated", gate: blocked, actual: current };
    if (opener.getAttribute("aria-expanded") !== "true") activate(opener);
    await settle();
    const afterOpen = liveGate();
    if (afterOpen) return { ok: false, reason: "gated", gate: afterOpen, actual: current };
    const options = modelOptionNodes();
    const matches = options.filter(el => {
      const text = normalizeLabel(el.textContent || "");
      const name = normalizeLabel(accessibleName(el));
      return normVersion(text) === normVersion(hint) || normVersion(name) === normVersion(hint);
    });
    if (matches.length !== 1) return { ok: false, reason: "option-not-in-picker", actual: readModel(root) || current };
    const optionBlocked = targetBlocked(matches[0]);
    if (optionBlocked) return { ok: false, reason: "gated", gate: optionBlocked, actual: readModel(root) || current };
    activate(matches[0]);
    await settle();
    const after = liveGate();
    if (after) return { ok: false, reason: "gated", gate: after, actual: readModel(findWorkspace() || root) || current };
    const actual = readModel(findWorkspace() || root);
    return normVersion(actual) === normVersion(hint)
      ? { ok: true, actual }
      : { ok: false, reason: "option-not-in-picker", actual };
  }

  function rememberHalt(result) {
    halted = result;
    return result;
  }

  function liveGate() {
    if (halted) return halted;
    const href = readableHref();
    const classified = classifyHref(href);
    if (classified.kind === "login") {
      return rememberHalt(fail("LOGIN_REQUIRED", { url: href, page: "login", loggedIn: false, createClicked: false }));
    }
    if (classified.kind !== "create" || (typeof input.expectedUrl === "string" && input.expectedUrl && input.expectedUrl !== href)) {
      return rememberHalt(fail("TAB_NAVIGATED", { url: href, page: classified.page || "other", createClicked: false }));
    }
    const workspaceNow = findWorkspace();
    const captcha = detectCaptcha() || interstitial(Boolean(workspaceNow));
    if (captcha) {
      return rememberHalt(fail("CAPTCHA_REQUIRED", {
        url: href, page: "create", loggedIn: false, captcha, createClicked: false,
      }));
    }
    if (detectLogin(Boolean(workspaceNow))) {
      return rememberHalt(fail("LOGIN_REQUIRED", {
        url: href, page: "create", loggedIn: false, createClicked: false,
      }));
    }
    const creditsNow = readCredits();
    if (creditsNow.blocking) {
      return rememberHalt(fail("CREDITS_INSUFFICIENT", {
        url: href,
        page: "create",
        loggedIn: true,
        credits: { ...creditsNow, blocking: true },
        createClicked: false,
      }));
    }
    return null;
  }

  function inCreationSurface(el) {
    if (!el || el.nodeType !== 1) return false;
    const root = findWorkspace();
    if (root && root.contains(el)) return true;
    const popup = el.closest?.("[role='listbox'], [role='menu'], [data-radix-popper-content-wrapper]");
    if (popup && isVisible(popup) && !insideLoginModal(popup)) return true;
    return false;
  }

  function targetBlocked(el) {
    const gate = liveGate();
    if (gate) return gate;
    if (!el || el.nodeType !== 1) return null;
    const kind = protectedKind(el);
    if (kind === "captcha") {
      return rememberHalt(fail("CAPTCHA_REQUIRED", {
        url: readableHref(),
        page: "create",
        loggedIn: false,
        captcha: { detected: true, kind: "unknown" },
        createClicked: false,
      }));
    }
    if (kind === "upgrade") {
      const creditsNow = readCredits();
      return rememberHalt(fail("CREDITS_INSUFFICIENT", {
        url: readableHref(),
        page: "create",
        loggedIn: true,
        credits: { ...creditsNow, blocking: true },
        createClicked: false,
      }));
    }
    if (kind === "login") {
      return rememberHalt(fail("LOGIN_REQUIRED", {
        url: readableHref(),
        page: "create",
        loggedIn: false,
        createClicked: false,
      }));
    }
    if (!inCreationSurface(el)) {
      return rememberHalt(fail("CREATE_CONTROLS_NOT_FOUND", {
        url: readableHref(),
        page: "create",
        loggedIn: true,
        createClicked: false,
        error: "目标控件已不在创作区域，已停止填写。",
      }));
    }
    return null;
  }

  async function applyPlan(root, plan) {
    let currentRoot = root;
    const modeItem = plan.find(item => item.key === "mode");
    if (modeItem && readMode(currentRoot) !== modeItem.expected) {
      const tab = findModeControl(currentRoot, modeItem.expected === "simple" ? SUNO_LABELS.simple : SUNO_LABELS.custom);
      if (!tab.el) return { ok: false, code: "CREATE_CONTROLS_NOT_FOUND", missing: ["mode"], root: currentRoot };
      const blocked = targetBlocked(tab.el);
      if (blocked) return blocked;
      activate(tab.el);
      await settle();
      const after = liveGate();
      if (after) return after;
      currentRoot = findWorkspace() || currentRoot;
    }
    const instrumental = plan.find(item => item.key === "instrumental");
    if (instrumental) {
      const found = findControls(currentRoot, SUNO_LABELS.instrumental, "[role='switch'], [role='checkbox'], input[type='checkbox']");
      if (found.el && checkedState(found.el) !== instrumental.expected) {
        const blocked = targetBlocked(found.el);
        if (blocked) return blocked;
        activate(found.el);
        await settle();
        const after = liveGate();
        if (after) return after;
        currentRoot = findWorkspace() || currentRoot;
      }
    }
    const advanced = await ensureAdvanced(currentRoot, plan);
    if (advanced && advanced.ok === false && advanced.code) return advanced;
    currentRoot = advanced || currentRoot;
    const reopenAdvanced = async () => {
      const again = await ensureAdvanced(findWorkspace() || currentRoot, plan);
      if (again && again.ok === false && again.code) return again;
      currentRoot = again || currentRoot;
      return null;
    };
    for (const item of plan) {
      if (item.kind !== "text") continue;
      if (item.key === "excludeStyles") {
        const gate = await reopenAdvanced();
        if (gate) return gate;
      }
      const role = item.key === "title"
        ? "input, textarea, [role='textbox']"
        : "textarea, input, [role='textbox'], [contenteditable='true']";
      const synonyms = SUNO_LABELS[item.key];
      const wrote = await writeTextField(() => findControls(findWorkspace() || currentRoot, synonyms, role), item.expected);
      if (wrote.gate) return wrote.gate;
      currentRoot = findWorkspace() || currentRoot;
    }
    const beforeRest = await reopenAdvanced();
    if (beforeRest) return beforeRest;
    const gender = plan.find(item => item.key === "vocalGender");
    if (gender) {
      const option = genderOptions(currentRoot).find(item => item.value === gender.expected);
      if (option && !checkedState(option.el)) {
        const blocked = targetBlocked(option.el);
        if (blocked) return blocked;
        activateInteractive(option.el);
        await settle();
        const after = liveGate();
        if (after) return after;
      }
    }
    for (const key of ["weirdness", "styleInfluence"]) {
      const item = plan.find(entry => entry.key === key);
      if (!item) continue;
      const found = findControls(currentRoot, SUNO_LABELS[key], "input[type='range'], [role='slider']");
      if (!found.el) continue;
      const wrote = await writeSlider(found.el, item.expected);
      if (wrote.gate) return wrote.gate;
      if (!wrote.ok) item.reason = wrote.reason || "slider-unreachable";
    }
    const model = plan.find(item => item.key === "model");
    if (model) {
      const selected = await selectModel(currentRoot, model.expected);
      if (selected.gate) return selected.gate;
      if (!selected.ok) model.reason = selected.reason || "option-not-in-picker";
    }
    const trailing = liveGate();
    if (trailing) return trailing;
    return { ok: true, root: findWorkspace() || currentRoot };
  }

  function modeSynonyms(synonyms) {
    const names = namesOf(synonyms);
    if ((names.includes("custom") || names.includes("custom mode")) && !names.includes("advanced")) {
      return [...synonyms, "Advanced"];
    }
    return synonyms;
  }

  function findModeControl(root, synonyms) {
    const found = findControls(root, modeSynonyms(synonyms), "button, [role='tab'], [role='radio'], [role='button']");
    const local = found.list.filter(el => {
      if (String(el.tagName).toUpperCase() === "A") return false;
      if (el.closest("nav, header, [role='navigation'], [role='banner']")) return false;
      const names = [el.getAttribute("aria-label"), accessibleName(el), el.textContent].map(normalizeLabel);
      if (names.includes("advanced") && !isAdvancedModeTab(el)) return false;
      return true;
    });
    return pickOne(local);
  }

  function gateState(createReady) {
    const captcha = detectCaptcha() || interstitial(createReady);
    if (captcha) {
      return fail("CAPTCHA_REQUIRED", {
        url: location.href,
        page: "create",
        loggedIn: false,
        captcha,
        createClicked: false,
      });
    }
    if (detectLogin(createReady)) {
      return fail("LOGIN_REQUIRED", {
        url: location.href,
        page: "create",
        loggedIn: false,
        createClicked: false,
      });
    }
    const credits = readCredits();
    if (credits.blocking) {
      return fail("CREDITS_INSUFFICIENT", {
        url: location.href,
        page: "create",
        loggedIn: true,
        credits: { ...credits, blocking: true },
        createClicked: false,
      });
    }
    return { ok: true, credits };
  }

  const href = readableHref();
  const classified = classifyHref(href);
  if (classified.kind === "login") {
    return fail("LOGIN_REQUIRED", { url: href, page: "login", loggedIn: false, createClicked: false });
  }
  if (classified.kind === "invalid") {
    return fail("TAB_NAVIGATED", { url: href, page: "other", createClicked: false });
  }
  if (typeof input.expectedUrl === "string" && input.expectedUrl && input.expectedUrl !== href) {
    return fail("TAB_NAVIGATED", { url: href, page: classified.page, createClicked: false });
  }
  if (classified.page !== "create") {
    if (action === "inspect" && (classified.page === "library" || classified.page === "song") &&
        (!input.expectedUrl || input.expectedUrl === href)) {
      const clips = classified.page === "song" ? [songClip(classified.id)] : collectClips(document);
      return snap({
        ok: true,
        code: "OK",
        error: "",
        url: href,
        page: classified.page,
        loggedIn: !detectLogin(false),
        clips,
        snapshotIds: clips.map(clip => clip.id),
        allClipsCount: clips.length,
        createClicked: false,
      });
    }
    return fail("TAB_NAVIGATED", { url: href, page: classified.page, createClicked: false });
  }

  const workspace = findWorkspace();
  const createReady = Boolean(workspace);
  const earlyCaptcha = detectCaptcha() || interstitial(createReady);
  if (earlyCaptcha) {
    return fail("CAPTCHA_REQUIRED", { url: href, page: "create", loggedIn: false, captcha: earlyCaptcha, createClicked: false });
  }
  if (detectLogin(createReady)) {
    return fail("LOGIN_REQUIRED", { url: href, page: "create", loggedIn: false, createClicked: false });
  }
  let credits = readCredits();
  if (credits.blocking) {
    return fail("CREDITS_INSUFFICIENT", {
      url: href,
      page: "create",
      loggedIn: true,
      credits: { ...credits, blocking: true },
      createClicked: false,
    });
  }
  if (!workspace) {
    if (action === "inspect") {
      return fail("loading", { url: href, page: "create", loggedIn: true, credits, createClicked: false });
    }
    return fail("CREATE_CONTROLS_NOT_FOUND", { url: href, page: "create", loggedIn: true, credits, createClicked: false });
  }

  const describe = root => {
    const map = fieldMap(root);
    const create = findCreateButton(root);
    const cost = Number.isFinite(create?.cost) ? create.cost : 10;
    return {
      mode: readMode(root),
      model: readModel(root),
      fields: fieldsFrom(root, map),
      limits: limitsFrom(map),
      credits: { ...credits, cost, blocking: false },
      create,
    };
  };

  if (action === "inspect") {
    const state = describe(workspace);
    return snap({
      ok: true,
      code: "OK",
      error: "",
      url: href,
      page: "create",
      loggedIn: true,
      credits: state.credits,
      mode: state.mode,
      model: state.model,
      fields: state.fields,
      limits: state.limits,
      createClicked: false,
    });
  }

  if (action === "snapshot" || action === "poll") {
    const clips = collectClips(document);
    const known = new Set((Array.isArray(input.snapshotIds) ? input.snapshotIds : []).map(id => String(id || "").toLowerCase()));
    const shown = action === "poll" ? clips.filter(clip => !known.has(clip.id)) : clips;
    const state = describe(workspace);
    return snap({
      ok: true,
      code: "OK",
      error: "",
      url: href,
      page: "create",
      loggedIn: true,
      credits: state.credits,
      mode: state.mode,
      model: state.model,
      fields: state.fields,
      limits: state.limits,
      clips: shown,
      snapshotIds: clips.map(clip => clip.id),
      allClipsCount: clips.length,
      createClicked: false,
    });
  }

  const brief = briefOf(input.brief);
  const plan = applicablePlan(brief);

  if (action === "readback") {
    const compared = comparePlan(workspace, plan);
    const state = describe(workspace);
    if (compared.matched !== compared.applicable) {
      return fail("READBACK_MISMATCH", {
        url: href,
        page: "create",
        loggedIn: true,
        credits: state.credits,
        mode: state.mode,
        model: state.model,
        fields: state.fields,
        limits: state.limits,
        diffs: compared.diffs,
        matched: compared.matched,
        applicable: compared.applicable,
        createClicked: false,
      });
    }
    return snap({
      ok: true,
      code: "OK",
      error: "",
      url: href,
      page: "create",
      loggedIn: true,
      credits: state.credits,
      mode: state.mode,
      model: state.model,
      fields: state.fields,
      limits: state.limits,
      diffs: compared.diffs,
      matched: compared.matched,
      applicable: compared.applicable,
      createClicked: false,
    });
  }

  if (action === "fill") {
    const applied = await applyPlan(workspace, plan);
    if (!applied.ok) {
      if (["CAPTCHA_REQUIRED", "LOGIN_REQUIRED", "CREDITS_INSUFFICIENT", "TAB_NAVIGATED", "COST_CHANGED"].includes(applied.code) && applied.error) {
        return applied;
      }
      const missing = applied.missing || [];
      return fail("CREATE_CONTROLS_NOT_FOUND", {
        url: location.href,
        page: "create",
        loggedIn: true,
        credits,
        error: missing.length
          ? `未找到创作控件：${missing.join(", ")}。请把创作页滚到表单可见后重新检测。`
          : undefined,
        createClicked: false,
      });
    }
    const again = gateState(true);
    if (!again.ok) return again;
    const fresh = findWorkspace() || applied.root;
    const compared = comparePlan(fresh, plan);
    const state = describe(fresh);
    const payloadResult = {
      url: location.href,
      page: "create",
      loggedIn: true,
      credits: state.credits,
      mode: state.mode,
      model: state.model,
      fields: state.fields,
      limits: state.limits,
      diffs: compared.diffs,
      matched: compared.matched,
      applicable: compared.applicable,
      createClicked: false,
    };
    if (compared.matched !== compared.applicable) {
      return fail("READBACK_MISMATCH", { ...payloadResult, ...(lastAdvancedTrace ? { advancedTrace: lastAdvancedTrace } : {}) });
    }
    return snap({ ok: true, code: "OK", error: "", ...payloadResult });
  }

  const before = gateState(true);
  if (!before.ok) return before;
  const submitRoot = findWorkspace() || workspace;
  if (!submitRoot) {
    return fail("CREATE_CONTROLS_NOT_FOUND", {
      url: location.href,
      page: "create",
      loggedIn: true,
      credits: before.credits || credits,
      createClicked: false,
    });
  }
  credits = before.credits || readCredits();
  if (input.brief && typeof input.brief === "object") {
    const compared = comparePlan(submitRoot, applicablePlan(briefOf(input.brief)));
    if (compared.matched !== compared.applicable) {
      const state = describe(submitRoot);
      return fail("READBACK_MISMATCH", {
        url: location.href,
        page: "create",
        loggedIn: true,
        credits: state.credits,
        mode: state.mode,
        model: state.model,
        fields: state.fields,
        limits: state.limits,
        diffs: compared.diffs,
        matched: compared.matched,
        applicable: compared.applicable,
        createClicked: false,
        interactions: { create: 0 },
      });
    }
  }
  const button = findCreateButton(submitRoot);
  const cost = Number.isFinite(button.cost) ? button.cost : 10;
  credits = { ...credits, cost, blocking: false };
  if (!button.el || button.ambiguous) {
    return fail("CREATE_CONTROLS_NOT_FOUND", {
      url: location.href,
      page: "create",
      loggedIn: true,
      credits,
      error: button.ambiguous ? "找到多个 Create 按钮，已停止。" : "未找到可用的 Create 按钮。",
      createClicked: false,
    });
  }
  if (Number.isFinite(input.expectedCost) && cost > input.expectedCost) {
    return fail("COST_CHANGED", {
      url: location.href,
      page: "create",
      loggedIn: true,
      credits,
      createClicked: false,
      interactions: { create: 0 },
    });
  }
  if (credits.balance !== null && (credits.balance < cost || credits.balance === 0)) {
    return fail("CREDITS_INSUFFICIENT", {
      url: location.href,
      page: "create",
      loggedIn: true,
      credits: { ...credits, blocking: true, cost },
      createClicked: false,
    });
  }
  const armed = gateState(true);
  if (!armed.ok) return armed;
  const submitBlocked = targetBlocked(button.el);
  if (submitBlocked) return submitBlocked;
  if (!activate(button.el)) {
    return fail("CREATE_CONTROLS_NOT_FOUND", {
      url: location.href,
      page: "create",
      loggedIn: true,
      credits,
      createClicked: false,
    });
  }
  interactions.create = 1;
  createClicked = true;
  await settle();
  const afterCaptcha = detectCaptcha() || interstitial(Boolean(findWorkspace()));
  if (afterCaptcha) {
    return fail("CAPTCHA_REQUIRED", {
      url: location.href,
      page: "create",
      loggedIn: true,
      captcha: afterCaptcha,
      credits,
      createClicked: true,
    });
  }
  const afterCredits = readCredits();
  if (afterCredits.blocking) {
    return fail("CREDITS_INSUFFICIENT", {
      url: location.href,
      page: "create",
      loggedIn: true,
      credits: { ...afterCredits, cost, blocking: true },
      createClicked: true,
    });
  }
  const clips = collectClips(document);
  const state = describe(findWorkspace() || workspace);
  return snap({
    ok: true,
    code: "OK",
    error: "",
    url: location.href,
    page: "create",
    loggedIn: true,
    credits: { ...afterCredits, cost, blocking: false },
    mode: state.mode,
    model: state.model,
    fields: state.fields,
    limits: state.limits,
    clips,
    snapshotIds: clips.map(clip => clip.id),
    allClipsCount: clips.length,
    createClicked: true,
  });
}
