/**
 * Host-only intent classifier for isolated ephemeral research windows.
 * Only the raw user text and trusted host metadata are inspected.
 * History, page body, tool output, and model parameters are never read.
 */

export const RESEARCH_MODES = Object.freeze({
  NORMAL: "normal",
  EPHEMERAL: "ephemeral",
  KEEP: "keep",
});

const ZH_DEICTIC = "(?:这篇文章|这个文章|这篇论文|这篇文档|这个页面|这个网页|当前页面|当前网页|当前页|本页|本文|此文|此页|该文|该页|这篇)";

/** Explicit outward research phrases. These are not page-local verbs. */
const ZH_HARD = /市场调研|竞品调研|深度调研|文献调研|论文调研|背景调查|调查一下|查资料|找资料|搜资料|联网查|联网搜|上网查|上网搜|多来源对比|竞品分析|行业分析|市场分析|对比多家|查证一下|调研/;

/** Verbs that are research only when the object is not the current page. */
const ZH_SOFT = /深入研究|研究一下|搜一下|查一下|搜索|检索/;

const EN_RESEARCH = /\b(?:web\s+search|search\s+(?:for|the\s+web|online)|look\s+up|research|investigate|deep\s+dive|competitive\s+analysis|market\s+research|fact[- ]?check)\b/i;

const MULTI_COMPARE = /对比|比较|调研|分析|\b(?:compare|research|versus|vs)\b/i;

const KEEP_ZH = /别关|不要关|不用关|别关闭|不要关闭|保留(?:这些|那些|所有)?(?:网页|页面|标签|窗口)|留着(?:看|吧|这些|那些)?|留下来|别清|不要清理|保留窗口|窗口别关/;
const KEEP_EN = /\b(?:keep\s+(?:the\s+|these\s+|those\s+)?(?:tabs?|pages?|window)\s*open|don'?t\s+close|do\s+not\s+close|leave\s+(?:the\s+|these\s+)?(?:tabs?|pages?|window)\s*open)\b/i;

const PAGE_MASKS = [
  new RegExp(`(?:请|帮我|麻烦)?研究一下${ZH_DEICTIC}`, "g"),
  new RegExp(`深入研究(?:一下)?${ZH_DEICTIC}`, "g"),
  new RegExp(`(?:总结|概括|翻译|阅读|解释)(?:一下|下)?${ZH_DEICTIC}`, "g"),
  new RegExp(`(?:查一下|搜一下|搜索一下|检索一下|搜索|检索)${ZH_DEICTIC}`, "g"),
  new RegExp(`在${ZH_DEICTIC}(?:中|里|内)?(?:搜索一下|搜一下|查一下|搜索|检索)`, "g"),
  /\bthis\s+research\s+paper\b/gi,
  /\b(?:the|the\s+current)\s+research\s+paper\b/gi,
  /\b(?:summarize|summarise)\s+this\s+research\b/gi,
  /\b(?:summarize|summarise|translate|read|explain)\s+(?:this|the\s+current)\s+(?:article|page|paper|document|tab|research(?:\s+paper)?)\b/gi,
  /\b(?:research|investigate)\s+(?:this|the\s+current)\s+(?:article|page|paper|document|tab)\b/gi,
  /\blook\s+up\s+(?:this|the\s+current)\s+(?:article|page|paper|document|tab)\b/gi,
  /\b(?:web\s+search|search)\s+(?:for\s+)?(?:this|the\s+current)\s+(?:article|page|paper|document|tab)\b/gi,
  /\bdeep\s+dive\s+(?:on|into)\s+(?:this|the\s+current)\s+(?:article|page|paper|document|tab)\b/gi,
  /\bfact[- ]?check\s+(?:this|the\s+current)\s+(?:article|page|paper|document|tab)\b/gi,
];

/**
 * Detect whether the user explicitly asked to keep researched pages/windows open.
 * @param {string} userText
 * @returns {boolean}
 */
export function isKeepResearchRequested(userText) {
  if (typeof userText !== "string" || userText.trim() === "") return false;
  return KEEP_ZH.test(userText) || KEEP_EN.test(userText);
}

/**
 * Classify whether a sidepanel turn should run in an isolated research window.
 * @param {string} userText
 * @param {object} [context]
 * @param {boolean} [context.summarize]
 * @param {boolean} [context.useSkills]
 * @param {boolean} [context.hasChatRef]
 * @param {{ researchWindowEnabled?: boolean, researchWindowCleanup?: "auto" | "keep" }} [context.settings]
 * @param {string} [context.currentTabUrl]
 * @returns {{ mode: "normal" | "ephemeral" | "keep", reason: string, keepRequested: boolean }}
 */
export function classifyResearchIntent(userText, context = {}) {
  const ctx = context && typeof context === "object" ? context : {};
  const settings = ctx.settings && typeof ctx.settings === "object" ? ctx.settings : undefined;
  const keepRequested = isKeepResearchRequested(userText);

  if (settings?.researchWindowEnabled === false) {
    return pack(RESEARCH_MODES.NORMAL, "disabled_by_setting", keepRequested);
  }
  if (typeof userText !== "string" || userText.trim() === "") {
    return pack(RESEARCH_MODES.NORMAL, "empty", false);
  }
  if (ctx.summarize === true) {
    return pack(RESEARCH_MODES.NORMAL, "summarize", keepRequested);
  }
  if (ctx.useSkills === true) {
    return pack(RESEARCH_MODES.NORMAL, "use_skills", keepRequested);
  }

  const text = userText.trim();
  if (isCurrentWindowTabTask(text)) {
    return pack(RESEARCH_MODES.NORMAL, "current_window_tabs", keepRequested);
  }
  if (isSpecifiedWindowOp(text)) {
    return pack(RESEARCH_MODES.NORMAL, "specified_window", keepRequested);
  }

  const kind = outwardResearchKind(text);
  if (!kind) {
    if (isOpenForViewing(text)) return pack(RESEARCH_MODES.NORMAL, "open_for_viewing", keepRequested);
    if (maskPageLocal(text) !== text) return pack(RESEARCH_MODES.NORMAL, "current_page", keepRequested);
    return pack(RESEARCH_MODES.NORMAL, "no_research_signal", keepRequested);
  }
  if (keepRequested || settings?.researchWindowCleanup === "keep") {
    return pack(
      RESEARCH_MODES.KEEP,
      keepRequested ? "user_requested_keep" : "setting_keep",
      keepRequested,
    );
  }
  return pack(RESEARCH_MODES.EPHEMERAL, kind, false);
}

function pack(mode, reason, keepRequested) {
  return { mode, reason, keepRequested: keepRequested === true };
}

function urlsIn(text) {
  return text.match(/https?:\/\/[^\s<>"'，。！？、）),]+/gi) || [];
}

function withoutUrls(text) {
  return text.replace(/https?:\/\/[^\s<>"'，。！？、）),]+/gi, " ");
}

function maskPageLocal(text) {
  let out = text;
  for (const re of PAGE_MASKS) {
    re.lastIndex = 0;
    out = out.replace(re, " ");
  }
  return out;
}

/** Closing pages the user already searched open is tab cleanup, not a new search. */
function stripSearchedPageCleanup(text) {
  return text.replace(/关闭(?:你|我)?搜索(?:打开|开启)的(?:网页|页面|标签页|标签)/g, " ");
}

function outwardResearchKind(text) {
  const cleaned = stripSearchedPageCleanup(text);
  const bare = withoutUrls(cleaned);
  if (urlsIn(text).length >= 2 && MULTI_COMPARE.test(bare)) return "multi_url_compare";
  if (ZH_HARD.test(bare)) return "zh_research";
  const masked = withoutUrls(maskPageLocal(cleaned));
  if (ZH_SOFT.test(masked)) return "zh_research";
  if (EN_RESEARCH.test(masked)) return "en_research";
  return null;
}

function isCurrentWindowTabTask(text) {
  if (/(?:整理|合并|关闭|列出|重排|分组)(?:一下|下|掉|了|所有|当前|这些|我的|一下当前|当前窗口的|当前窗口里的)?(?:的)?(?:标签组|标签页|标签)/.test(text)) {
    return true;
  }
  if (/(?:对比|比较)(?:一下)?(?:当前|这几个|这些|我)?已打开的(?:标签|页面|网页|页)/.test(text)) return true;
  if (/\b(?:list|close|merge|organize)\s+(?:all\s+|the\s+|my\s+)?(?:open\s+)?tabs?\b/i.test(text)) return true;
  if (/\bcompare\s+(?:the\s+|these\s+|those\s+)?(?:open\s+|opened\s+)?tabs?\b/i.test(text)) return true;
  if (/\b(?:close|merge)\s+(?:the\s+)?tab\s+groups?\b/i.test(text)) return true;
  return false;
}

function isSpecifiedWindowOp(text) {
  if (/在\s*窗口\s*\d+/.test(text)) return true;
  if (/窗口\s*\d+\s*[里中内]/.test(text)) return true;
  if (/第\s*\d+\s*个窗口/.test(text)) return true;
  if (/\bin\s+window\s+\d+\b/i.test(text)) return true;
  if (/新开(?:一个|个)?窗口给我/.test(text)) return true;
  if (/给我(?:新开|开)(?:一个|个)?(?:新)?窗口/.test(text)) return true;
  if (/^(?:请|帮我|麻烦)?新开一个窗口[吧啊。！!\s]*$/.test(text)) return true;
  if (/\bopen\s+a\s+new\s+window(?:\s+for\s+me)?\b/i.test(text)) return true;
  return false;
}

function isOpenForViewing(text) {
  if (/打开\s*https?:\/\/\S+/i.test(text)) return true;
  if (/打开(?:这个|此|该|下面这个)?链接/.test(text)) return true;
  if (/\bopen\s+https?:\/\/\S+/i.test(text)) return true;
  if (/\bopen\s+(?:this|the)\s+link\b/i.test(text)) return true;
  if (/打开[^。\n]{0,32}给我看/.test(text)) return true;
  return false;
}
