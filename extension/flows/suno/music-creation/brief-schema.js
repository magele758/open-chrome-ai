/** SunoBrief schema, normalizer, and exporters. Pure: no Chrome APIs and no network. */

export const SUNO_LIMITS = Object.freeze({
  title: 80,
  stylePrompt: 1000,
  stylePromptLegacy: 200,
  excludeStyles: 200,
  lyrics: 5000,
  lyricsLegacy: 3000,
  songDescription: 500,
  notes: 600,
  stylePromptSoftTarget: 180,
});

export const LYRICS_METATAGS = ["[Intro]", "[Verse]", "[Pre-Chorus]", "[Chorus]", "[Bridge]", "[Outro]"];

const BRIEF_FIELDS = [
  "mode", "instrumental", "title", "stylePrompt", "excludeStyles", "lyrics",
  "songDescription", "vocalGender", "weirdness", "styleInfluence", "modelHint",
  "language", "notes",
];

const LEGACY_MODEL = /^v?[34](\.0)?$/i;
const MODEL_HINT = /^[\w.+\- ]{0,24}$/;

const SECTION_RULES = [
  [/^(?:pre[-\s]?chorus|预副歌|导歌)$/i, "[Pre-Chorus]"],
  [/^(?:post[-\s]?chorus|后副歌)$/i, "[Post-Chorus]"],
  [/^(?:verse|主歌)\s*([1-9])$/i, match => `[Verse ${match[1]}]`],
  [/^(?:verse|主歌)$/i, "[Verse]"],
  [/^(?:chorus|副歌)$/i, "[Chorus]"],
  [/^(?:intro|前奏|引子)$/i, "[Intro]"],
  [/^(?:bridge|桥段|桥)$/i, "[Bridge]"],
  [/^(?:interlude|间奏)$/i, "[Interlude]"],
  [/^(?:instrumental|纯音乐|器乐段?)$/i, "[Instrumental]"],
  [/^(?:solo|独奏)$/i, "[Solo]"],
  [/^drop$/i, "[Drop]"],
  [/^(?:outro|尾奏|尾声|结尾)$/i, "[Outro]"],
  [/^(?:end|结束)$/i, "[End]"],
];

const ONOMATOPOEIA = new Set(
  "ooh oh ahh ah hey yeah ya yay la na hmm mm mmm uh hu ha whoa woah wow nah doo da ba sha hoo ay yo eh er um huh ow aw wah bam pow whoo woo laa naa haa ohh aaa".split(" "),
);

const LANG_ALIASES = new Map([
  ["中文", "zh"], ["国语", "zh"], ["普通话", "zh"], ["汉语", "zh"], ["华语", "zh"],
  ["mandarin", "zh"], ["chinese", "zh"], ["zh-cn", "zh"], ["zh-hans", "zh"], ["zh-tw", "zh"],
  ["粤语", "yue"], ["cantonese", "yue"],
  ["英文", "en"], ["英语", "en"], ["english", "en"], ["en-us", "en"], ["en-gb", "en"],
  ["日语", "ja"], ["日文", "ja"], ["japanese", "ja"],
  ["韩语", "ko"], ["韩文", "ko"], ["korean", "ko"],
]);

/** @type {{ name: string, source: string, flags: string, replacement: string }[]} */
const ARTISTS = [
  { name: "Taylor Swift", source: "(?<![A-Za-z])taylor\\s+swift(?![A-Za-z])|泰勒\\s*[·•.]?\\s*斯威夫特|泰勒斯威夫特", flags: "gi", replacement: "流行民谣叙事女声" },
  { name: "周杰伦", source: "周杰伦|周杰倫|(?<![A-Za-z])jay\\s+chou(?![A-Za-z])", flags: "gi", replacement: "华语 R&B 流行, 中国风元素" },
  { name: "Hans Zimmer", source: "(?<![A-Za-z])hans\\s+zimmer(?![A-Za-z])|汉斯\\s*[·•.]?\\s*季默|汉斯季默", flags: "gi", replacement: "cinematic orchestral, emotive strings" },
  { name: "久石让", source: "久石让|久石讓|(?<![A-Za-z])joe\\s+hisaishi(?![A-Za-z])", flags: "gi", replacement: "cinematic orchestral, emotive strings" },
  { name: "Beyoncé", source: "(?<![A-Za-z])beyonc[eé](?![A-Za-z])|碧昂丝|碧昂絲", flags: "gi", replacement: "" },
  { name: "Billie Eilish", source: "(?<![A-Za-z])billie\\s+eilish(?![A-Za-z])", flags: "gi", replacement: "" },
  { name: "Ed Sheeran", source: "(?<![A-Za-z])ed\\s+sheeran(?![A-Za-z])", flags: "gi", replacement: "" },
  { name: "Ariana Grande", source: "(?<![A-Za-z])ariana\\s+grande(?![A-Za-z])", flags: "gi", replacement: "" },
  { name: "The Weeknd", source: "(?<![A-Za-z])(?:the\\s+)?weeknd(?![A-Za-z])", flags: "gi", replacement: "" },
  { name: "The Beatles", source: "(?<![A-Za-z])(?:the\\s+)?beatles(?![A-Za-z])|披头士|披頭四", flags: "gi", replacement: "" },
  { name: "BLACKPINK", source: "(?<![A-Za-z])black\\s*pink(?![A-Za-z])", flags: "gi", replacement: "" },
  { name: "Radiohead", source: "(?<![A-Za-z])radiohead(?![A-Za-z])", flags: "gi", replacement: "" },
  { name: "Coldplay", source: "(?<![A-Za-z])coldplay(?![A-Za-z])", flags: "gi", replacement: "" },
  { name: "Eminem", source: "(?<![A-Za-z])eminem(?![A-Za-z])", flags: "gi", replacement: "" },
  { name: "Drake", source: "(?<![A-Za-z])drake(?![A-Za-z])", flags: "gi", replacement: "" },
  { name: "Adele", source: "(?<![A-Za-z])adele(?![A-Za-z])", flags: "gi", replacement: "" },
  { name: "BTS", source: "(?<![A-Za-z0-9])bts(?![A-Za-z0-9])", flags: "gi", replacement: "" },
  { name: "陈奕迅", source: "陈奕迅|陳奕迅", flags: "g", replacement: "" },
  { name: "邓紫棋", source: "邓紫棋|鄧紫棋", flags: "g", replacement: "" },
  { name: "林俊杰", source: "林俊杰|林俊傑", flags: "g", replacement: "" },
  { name: "王菲", source: "王菲", flags: "g", replacement: "" },
];

const COPYRIGHT_PATTERNS = [
  /\b(?:covers?|remix(?:es)?)\s+of\s+[^,\n，。]{1,60}/gi,
  /翻唱\s*[:：]?\s*[^,\n，。]{0,40}/g,
  /[^,\n，。]{0,24}翻唱/g,
  /Disney\s*主题曲/gi,
  /迪士尼主题曲/g,
  /\bDisney\s+theme(?:\s+song)?\b/gi,
];

export function isLegacyModelHint(modelHint) {
  return LEGACY_MODEL.test(String(modelHint ?? "").trim());
}

export function limitsForBrief(brief, pageLimits) {
  const hint = brief && typeof brief === "object" ? brief.modelHint : "";
  const legacy = isLegacyModelHint(hint);
  const limits = {
    title: SUNO_LIMITS.title,
    stylePrompt: legacy ? SUNO_LIMITS.stylePromptLegacy : SUNO_LIMITS.stylePrompt,
    excludeStyles: SUNO_LIMITS.excludeStyles,
    lyrics: legacy ? SUNO_LIMITS.lyricsLegacy : SUNO_LIMITS.lyrics,
    songDescription: SUNO_LIMITS.songDescription,
    notes: SUNO_LIMITS.notes,
  };
  if (!pageLimits || typeof pageLimits !== "object") return limits;
  for (const key of Object.keys(limits)) {
    const raw = pageLimits[key];
    const n = typeof raw === "number" ? raw : typeof raw === "string" && raw.trim() !== "" ? Number(raw) : NaN;
    if (Number.isFinite(n) && n >= 0 && n < limits[key]) limits[key] = Math.floor(n);
  }
  return limits;
}

/** UTF-16 slice that never ends on a lone surrogate. */
export function sliceUnicodeSafe(str, max) {
  const text = String(str ?? "");
  const limit = Number(max);
  if (!Number.isFinite(limit) || limit <= 0) return "";
  if (text.length <= limit) return text;
  let end = Math.floor(limit);
  const tail = text.charCodeAt(end - 1);
  if (tail >= 0xD800 && tail <= 0xDBFF) end -= 1;
  return text.slice(0, Math.max(0, end));
}

function cleanChars(value) {
  return String(value ?? "")
    .normalize("NFC")
    .replace(/\r\n?/g, "\n")
    .replace(/[\u200b-\u200d\ufeff\u2060]/g, "")
    .replace(/\u00a0|\u3000/g, " ")
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, "");
}

function collapseWs(value) {
  return cleanChars(value).replace(/\s+/g, " ").trim();
}

function stripFence(value) {
  const text = String(value ?? "").trim();
  const fenced = text.match(/^```[a-z0-9_-]*\s*\n?([\s\S]*?)\n?```$/i);
  return fenced ? fenced[1].trim() : text;
}

function stripDecor(value) {
  let text = stripFence(collapseWs(value));
  text = text.replace(/\*\*|__|`/g, "");
  text = text.replace(/^(?:#{1,6}\s+)+/u, "");
  return text.trim();
}

function stripPrefixes(value, labels) {
  let text = value;
  const pattern = new RegExp(`^(?:${labels})\\s*[:：]\\s*`, "i");
  for (let i = 0; i < 3 && pattern.test(text); i += 1) text = text.replace(pattern, "").trim();
  return text;
}

function stripWrapQuotes(value) {
  let text = String(value ?? "").trim();
  const pairs = [
    ['"', '"'], ["'", "'"], ["「", "」"], ["『", "』"], ["《", "》"],
    ["“", "”"], ["‘", "’"], ["〈", "〉"], ["【", "】"],
  ];
  let changed = true;
  while (changed) {
    changed = false;
    for (const [open, close] of pairs) {
      if (text.startsWith(open) && text.endsWith(close) && text.length > open.length + close.length) {
        text = text.slice(open.length, -close.length).trim();
        changed = true;
      }
    }
  }
  return text;
}

function styleItems(value) {
  const text = stripDecor(value).replace(/[；;、|／/，]+/g, ",");
  const seen = new Set();
  const items = [];
  for (const part of text.split(",")) {
    const item = part.trim().replace(/[。．.]+$/g, "").trim();
    if (!item) continue;
    const key = item.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    items.push(item);
  }
  return items;
}

function joinStyle(items) {
  return items.join(", ");
}

function isInstrumentalItem(item) {
  return /^\s*instrumentals?\s*$/i.test(item);
}

function hasInstrumentalWord(items) {
  return items.some(item => /\binstrumentals?\b/i.test(item));
}

function stripVocalItem(item) {
  return item
    .replace(/\bfemale\s+vocals?\b/gi, "")
    .replace(/\bmale\s+vocals?\b/gi, "")
    .replace(/\bvocals?\b/gi, "")
    .replace(/(^|[\s,，、])(?:人声|女声|男声)(?=$|[\s,，、])/g, "$1")
    .replace(/\s{2,}/g, " ")
    .replace(/^[,\s.。]+|[,\s.。]+$/g, "")
    .trim();
}

function ensureInstrumental(items) {
  if (hasInstrumentalWord(items) && items.some(isInstrumentalItem)) {
    const idx = items.findIndex(isInstrumentalItem);
    if (idx === items.length - 1) return items;
    const copy = items.slice();
    const [token] = copy.splice(idx, 1);
    copy.push(token);
    return copy;
  }
  if (hasInstrumentalWord(items)) return items;
  return [...items, "instrumental"];
}

function fitStyleItems(items, max, pinInstrumental) {
  let list = items.slice();
  let pin = "";
  if (pinInstrumental) {
    const idx = list.findIndex(isInstrumentalItem);
    if (idx >= 0) pin = list.splice(idx, 1)[0];
    else if (!hasInstrumentalWord(list)) pin = "instrumental";
  }
  const join = (body, pinToken) => joinStyle(pinToken ? [...body, pinToken] : body);
  while (list.length > 1 && join(list, pin).length > max) list.pop();
  if (join(list, pin).length > max && list.length) {
    const room = Math.max(0, max - (pin ? pin.length + 2 : 0));
    const cut = sliceUnicodeSafe(list[0], room).replace(/[,\s]+$/g, "").trim();
    list = cut ? [cut] : [];
  }
  let result = join(list, pin);
  if (result.length > max) result = sliceUnicodeSafe(result, max).replace(/[,\s]+$/g, "").trim();
  return result;
}

function expandArtistSpan(text, start, end) {
  const before = text.slice(0, start);
  const after = text.slice(end);
  const latin = before.match(/(?:in\s+the\s+style\s+of|style\s+of|(?<![A-Za-z])like)\s*$/i);
  const chinese = before.match(/类似\s*$/);
  const prefix = latin || chinese;
  const nextStart = prefix ? start - prefix[0].length : start;
  const suffix = after.match(/^\s*的?风格|^\s+style\b/i);
  const nextEnd = suffix ? end + suffix[0].length : end;
  return [nextStart, nextEnd];
}

function collectArtistHits(text) {
  const hits = [];
  for (const artist of ARTISTS) {
    const re = new RegExp(artist.source, artist.flags.includes("g") ? artist.flags : `${artist.flags}g`);
    for (const match of text.matchAll(re)) {
      const [start, end] = expandArtistSpan(text, match.index, match.index + match[0].length);
      hits.push({
        start,
        end,
        phrase: text.slice(start, end),
        artist: artist.name,
        replacement: artist.replacement,
        kind: "artist",
      });
    }
  }
  for (const pattern of COPYRIGHT_PATTERNS) {
    const re = new RegExp(pattern.source, pattern.flags.includes("g") ? pattern.flags : `${pattern.flags}g`);
    for (const match of text.matchAll(re)) {
      hits.push({
        start: match.index,
        end: match.index + match[0].length,
        phrase: match[0],
        artist: "",
        replacement: "",
        kind: "copyright",
      });
    }
  }
  hits.sort((a, b) => a.start - b.start || (b.end - b.start) - (a.end - a.start));
  const merged = [];
  let cursor = -1;
  for (const hit of hits) {
    if (hit.start < cursor) continue;
    merged.push({ ...hit, phrase: text.slice(hit.start, hit.end) });
    cursor = hit.end;
  }
  return merged;
}

function tidyEdited(text) {
  return text
    .replace(/[ \t]{2,}/g, " ")
    .replace(/\s*,\s*/g, ", ")
    .replace(/(?:,\s*){2,}/g, ", ")
    .replace(/^[,\s]+|[,\s]+$/g, "")
    .trim();
}

/**
 * @param {string} text
 * @param {{ replace?: boolean }} [options]
 * @returns {{ text: string, hits: Array<{phrase:string, artist:string, replacement:string, kind:string}> }}
 */
export function stripArtistRefs(text, options = {}) {
  const replace = !options || options.replace !== false;
  const source = typeof text === "string" ? text.normalize("NFC") : text == null ? "" : String(text);
  const hits = collectArtistHits(source).map(hit => ({
    phrase: hit.phrase,
    artist: hit.artist,
    replacement: hit.replacement,
    kind: hit.kind,
  }));
  if (!replace || hits.length === 0) return { text: source, hits };
  const spans = collectArtistHits(source);
  let out = "";
  let cursor = 0;
  for (const hit of spans) {
    out += source.slice(cursor, hit.start);
    if (hit.replacement) out += hit.replacement;
    cursor = hit.end;
  }
  out += source.slice(cursor);
  return { text: tidyEdited(out), hits };
}

function mapSectionName(raw) {
  const name = String(raw ?? "").trim().replace(/\s+/g, " ");
  if (!name) return "";
  for (const [pattern, tag] of SECTION_RULES) {
    const match = name.match(pattern);
    if (!match) continue;
    return typeof tag === "function" ? tag(match) : tag;
  }
  return "";
}

function descriptiveTag(inner) {
  const text = String(inner ?? "").trim().replace(/\s+/g, " ");
  if (!text || Array.from(text).length > 40) return "";
  if (stripArtistRefs(text, { replace: false }).hits.length) return "";
  return `[${text}]`;
}

function matchBracket(line) {
  const match = line.match(/^[\s]*[\[【［(（]\s*([^\]】］)）\n]+?)\s*[\]】］)）]\s*(?:[:：]\s*)?(.*)$/u);
  if (!match) return null;
  return { inner: match[1].trim(), rest: match[2] ?? "" };
}

function stripMarkdownDecor(line) {
  let text = line.replace(/\t/g, " ");
  text = text.replace(/^\s*>\s?/u, "");
  text = text.replace(/^\s*(?:[-*+]|\d+[.)])\s+/u, "");
  text = text.replace(/\*\*|__|`/g, "");
  text = text.replace(/^\s*#{1,6}\s+/u, "");
  return text.trimEnd();
}

function isOnomatopoeia(inner) {
  const text = String(inner ?? "").trim();
  if (!text || text.length > 8) return false;
  if (!/^[A-Za-z!'\s]+$/.test(text)) return false;
  const words = text.replace(/!/g, "").split(/\s+/).filter(Boolean);
  return words.length > 0 && words.every(word => ONOMATOPOEIA.has(word.toLowerCase()));
}

function stripStageParens(line) {
  return line.replace(/[（(]([^）)]*)[）)]/g, (full, inner) => isOnomatopoeia(inner) ? full : "")
    .replace(/[ \t]{2,}/g, " ")
    .trim();
}

function classifyLine(line) {
  const stripped = stripMarkdownDecor(line);
  if (!stripped.trim()) return { type: "blank" };
  const bracket = matchBracket(stripped);
  if (bracket) {
    const mapped = mapSectionName(bracket.inner);
    if (mapped && !bracket.rest.trim()) return { type: "tag", tag: mapped };
    if (mapped) return { type: "tag+text", tag: mapped, text: stripStageParens(bracket.rest) };
    if (!bracket.rest.trim()) {
      const descriptive = descriptiveTag(bracket.inner);
      if (descriptive) return { type: "tag", tag: descriptive };
      return { type: "drop" };
    }
  }
  const bareSource = stripped.trim();
  const bare = bareSource.replace(/\s*[:：]\s*$/u, "");
  const bareTag = mapSectionName(bare);
  const bareLabel = /[:：]\s*$/.test(bareSource) || /\p{Script=Han}/u.test(bare);
  if (bareTag && bareLabel && bare.length <= 16 && !/[,.，。!！?？]/.test(bare)) return { type: "tag", tag: bareTag };
  return { type: "lyric", text: stripStageParens(stripped.trim()) };
}

function similarity(a, b) {
  const left = a.replace(/\s+/g, "").toLowerCase();
  const right = b.replace(/\s+/g, "").toLowerCase();
  if (left === right) return 1;
  if (!left || !right) return 0;
  const x = Array.from(left).slice(0, 400);
  const y = Array.from(right).slice(0, 400);
  const rows = x.length + 1;
  const cols = y.length + 1;
  const dp = new Uint16Array(rows * cols);
  for (let i = 0; i < rows; i += 1) dp[i * cols] = i;
  for (let j = 0; j < cols; j += 1) dp[j] = j;
  for (let i = 1; i < rows; i += 1) {
    for (let j = 1; j < cols; j += 1) {
      const cost = x[i - 1] === y[j - 1] ? 0 : 1;
      const del = dp[(i - 1) * cols + j] + 1;
      const ins = dp[i * cols + (j - 1)] + 1;
      const sub = dp[(i - 1) * cols + (j - 1)] + cost;
      dp[i * cols + j] = Math.min(del, ins, sub);
    }
  }
  const dist = dp[rows * cols - 1];
  return 1 - dist / Math.max(x.length, y.length);
}

function labelUntagged(paragraphs) {
  const n = paragraphs.length;
  if (!n) return [];
  if (n === 1) return [{ tag: "[Verse]", body: paragraphs[0] }];
  if (n === 2) return [{ tag: "[Verse]", body: paragraphs[0] }, { tag: "[Chorus]", body: paragraphs[1] }];
  const chorus = paragraphs.map(() => false);
  for (let i = 1; i < n; i += 1) {
    for (let j = 0; j < i; j += 1) {
      if (similarity(paragraphs[i], paragraphs[j]) < 0.8) continue;
      chorus[i] = true;
      if (j !== 0) chorus[j] = true;
    }
  }
  const tags = paragraphs.map((_, index) => index === 0 ? "[Verse]" : chorus[index] ? "[Chorus]" : "[Verse]");
  if (n >= 4) {
    const nonRepeat = [];
    for (let i = 0; i < n; i += 1) if (!chorus[i]) nonRepeat.push(i);
    if (!chorus[n - 1]) tags[n - 1] = "[Outro]";
    if (nonRepeat.length >= 2) {
      const bridgeAt = nonRepeat[nonRepeat.length - 2];
      if (bridgeAt !== 0 && tags[bridgeAt] !== "[Outro]") tags[bridgeAt] = "[Bridge]";
    }
  }
  return paragraphs.map((body, index) => ({ tag: tags[index], body }));
}

function renderSections(sections) {
  return sections
    .map(section => ({ tag: section.tag, body: String(section.body ?? "").trim() }))
    .filter(section => section.tag && section.body)
    .map(section => `${section.tag}\n${section.body}`)
    .join("\n\n");
}

function sectionsFromTokens(tokens) {
  const sections = [];
  const preamble = [];
  let current = null;
  const push = () => {
    if (current) sections.push(current);
    current = null;
  };
  for (const token of tokens) {
    if (token.type === "tag" || token.type === "tag+text") {
      if (!current && preamble.length) {
        const body = preamble.splice(0).join("\n").trim();
        if (body) sections.push({ tag: "[Verse]", body });
      }
      push();
      current = { tag: token.tag, body: token.text || "" };
      continue;
    }
    if (token.type === "drop") continue;
    const line = token.type === "blank" ? "" : token.text;
    if (!current) {
      preamble.push(line);
      continue;
    }
    current.body = current.body ? `${current.body}\n${line}` : line;
  }
  push();
  if (!sections.length) return { sections: [], untagged: preamble.join("\n") };
  return { sections, untagged: "" };
}

/**
 * @param {string} text
 * @returns {{ text: string, warnings: string[] }}
 */
export function normalizeLyrics(text) {
  const warnings = [];
  const source = stripPrefixes(
    stripFence(cleanChars(text).split("\n").map(line => line.trimEnd()).join("\n")).replace(/\n{4,}/g, "\n\n\n").trim(),
    "lyrics?|歌词",
  );
  if (!source) return { text: "", warnings };
  const tokens = source.split("\n").map(classifyLine);
  const tagged = tokens.some(token => token.type === "tag" || token.type === "tag+text");
  let rendered = "";
  let auto = false;
  if (!tagged) {
    const paragraphs = tokens
      .map(token => token.type === "lyric" ? token.text : "")
      .join("\n")
      .split(/\n[ \t]*\n+/)
      .map(part => part.trim())
      .filter(Boolean);
    rendered = renderSections(labelUntagged(paragraphs));
    auto = rendered !== source;
  } else {
    rendered = renderSections(sectionsFromTokens(tokens).sections);
  }
  rendered = rendered.replace(/\n{4,}/g, "\n\n\n").trim();
  if (rendered !== source.trim()) {
    warnings.push(auto && !tagged ? "已为无标签歌词补上段落结构" : "已整理歌词标签与格式");
  }
  const hasChorus = /^\[Chorus\]$/m.test(rendered) || rendered.split("\n").some(line => line.trim() === "[Chorus]");
  const hasTag = rendered.split("\n").some(line => /^\[[^\]]+\]$/.test(line.trim()));
  if (rendered && hasTag && !hasChorus) warnings.push("歌词缺少 [Chorus] 标签");
  return { text: rendered, warnings };
}

function cleanSlider(value, label, warnings) {
  if (value == null || value === "") return null;
  if (typeof value === "number") {
    if (!Number.isFinite(value)) {
      warnings.push(`${label}无效，已忽略`);
      return null;
    }
  } else if (typeof value === "string" && value.trim()) {
    // parsed below
  } else {
    warnings.push(`${label}无效，已忽略`);
    return null;
  }
  const n = typeof value === "number" ? value : Number(value.trim());
  if (!Number.isFinite(n)) {
    warnings.push(`${label}无效，已忽略`);
    return null;
  }
  const clamped = Math.min(100, Math.max(0, Math.round(n)));
  if (n < 0 || n > 100) warnings.push(`${label}已限制在 0–100`);
  return clamped;
}

function cleanVocal(value) {
  const text = collapseWs(value).toLowerCase();
  if (!text) return "";
  if (text === "male" || text === "m" || text === "男" || text === "男声") return "male";
  if (text === "female" || text === "f" || text === "女" || text === "女声") return "female";
  return "";
}

function cleanLanguage(value, warnings) {
  const raw = collapseWs(value);
  if (!raw) return "";
  const key = raw.toLowerCase();
  if (LANG_ALIASES.has(raw) || LANG_ALIASES.has(key)) return LANG_ALIASES.get(raw) || LANG_ALIASES.get(key);
  const primary = key.split(/[-_]/)[0];
  if (LANG_ALIASES.has(primary)) return LANG_ALIASES.get(primary);
  if (/^[a-z]{2,3}$/.test(primary)) return primary;
  warnings.push("语言无法识别，已留空");
  return "";
}

function cleanModelHint(value, warnings) {
  let text = collapseWs(value);
  if (!text) return "";
  if (MODEL_HINT.test(text)) return text;
  text = text.replace(/[^\w.+\- ]/g, "").trim().slice(0, 24).trim();
  if (text && MODEL_HINT.test(text)) {
    warnings.push("模型提示已清理");
    return text;
  }
  warnings.push("模型提示无法识别，已留空");
  return "";
}

function truthyInstrumental(value) {
  if (value === true || value === 1) return true;
  if (typeof value === "string" && value.trim().toLowerCase() === "true") return true;
  return false;
}

function emptyBrief() {
  return {
    mode: "custom",
    instrumental: false,
    title: "",
    stylePrompt: "",
    excludeStyles: "",
    lyrics: "",
    songDescription: "",
    vocalGender: "",
    weirdness: null,
    styleInfluence: null,
    modelHint: "",
    language: "",
    notes: "",
  };
}

function artistWarnings(hits) {
  return hits.slice(0, 8).map(hit => {
    const phrase = hit.phrase.replace(/\s+/g, " ").trim().slice(0, 40);
    if (hit.replacement) return `已将艺人引用「${phrase}」替换为风格描述`;
    return `已移除艺人引用「${phrase}」`;
  });
}

function fitPlain(text, max) {
  if (text.length <= max) return { text, trimmed: false };
  return { text: sliceUnicodeSafe(text, max).trim(), trimmed: true };
}

function fitLyrics(text, max) {
  if (text.length <= max) return { text, trimmed: false };
  const parts = text.split(/\n{2,}/);
  while (parts.length > 1 && parts.join("\n\n").length > max) parts.pop();
  let next = parts.join("\n\n").trim();
  if (next.length > max) next = sliceUnicodeSafe(next, max).replace(/\n+$/g, "").trim();
  return { text: next, trimmed: true };
}

function normalizeBriefInner(raw, ctx) {
  const warnings = [];
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return { brief: emptyBrief(), warnings: raw == null ? [] : ["方案格式无法识别，已重置为空方案"] };
  }
  const context = ctx && typeof ctx === "object" ? ctx : {};
  const forced = collapseWs(context.mode).toLowerCase();
  let mode = forced === "custom" || forced === "simple"
    ? forced
    : collapseWs(raw.mode).toLowerCase();
  if (mode !== "custom" && mode !== "simple") {
    if (collapseWs(raw.mode)) warnings.push("模式无法识别，已按自定义处理");
    mode = "custom";
  }
  const instrumental = truthyInstrumental(raw.instrumental);
  let vocalGender = cleanVocal(raw.vocalGender);
  if (collapseWs(raw.vocalGender) && !vocalGender && !/^(none|auto|未指定|无)$/i.test(collapseWs(raw.vocalGender))) {
    warnings.push("人声性别无法识别，已留空");
  }
  const modelHint = cleanModelHint(raw.modelHint, warnings);
  const language = cleanLanguage(raw.language, warnings);
  const weirdness = cleanSlider(raw.weirdness, "怪诞度", warnings);
  const styleInfluence = cleanSlider(raw.styleInfluence, "风格影响力", warnings);

  let title = stripPrefixes(stripDecor(raw.title), "title|标题|歌名");
  title = stripWrapQuotes(title);
  let stylePrompt = stripPrefixes(stripDecor(raw.stylePrompt), "style(?:\\s*prompt)?|风格(?:描述|提示)?");
  let excludeStyles = stripPrefixes(stripDecor(raw.excludeStyles), "exclude(?:\\s*styles)?|排除(?:风格)?|negative");
  let songDescription = stripPrefixes(stripDecor(raw.songDescription), "song\\s*description|歌曲描述|描述");
  let notes = stripPrefixes(stripDecor(raw.notes), "notes?|备注|说明");
  let lyrics = stripPrefixes(
    stripFence(cleanChars(raw.lyrics).split("\n").map(line => line.trimEnd()).join("\n")).replace(/\n{4,}/g, "\n\n\n").trim(),
    "lyrics?|歌词",
  );

  const titleHits = stripArtistRefs(title, { replace: true });
  title = collapseWs(titleHits.text);
  warnings.push(...artistWarnings(titleHits.hits));
  const styleHits = stripArtistRefs(joinStyle(styleItems(stylePrompt)), { replace: true });
  warnings.push(...artistWarnings(styleHits.hits));
  stylePrompt = joinStyle(styleItems(styleHits.text));
  const excludeHits = stripArtistRefs(joinStyle(styleItems(excludeStyles)), { replace: true });
  warnings.push(...artistWarnings(excludeHits.hits));
  excludeStyles = joinStyle(styleItems(excludeHits.text));
  const descHits = stripArtistRefs(songDescription, { replace: true });
  songDescription = collapseWs(descHits.text);
  warnings.push(...artistWarnings(descHits.hits));

  if (mode === "simple") {
    if (!songDescription) {
      const fallback = [title, stylePrompt].filter(Boolean).join(" ");
      if (fallback) {
        songDescription = fallback;
        warnings.push("简单模式缺少描述，已根据标题和风格补全");
      }
    }
    title = "";
    stylePrompt = "";
    excludeStyles = "";
    lyrics = "";
  } else if (!stylePrompt && songDescription) {
    const take = Math.min(SUNO_LIMITS.stylePromptSoftTarget, 1000);
    const sliced = sliceUnicodeSafe(songDescription, take).trim();
    stylePrompt = joinStyle(styleItems(sliced));
    warnings.push("风格提示为空，已用歌曲描述兜底");
    songDescription = "";
  } else {
    songDescription = "";
  }

  const lyricsBeforeInstrumental = lyrics;
  if (instrumental) {
    if (lyricsBeforeInstrumental) warnings.push("器乐模式已清空歌词");
    lyrics = "";
    vocalGender = "";
    if (mode === "custom") {
      const beforeItems = styleItems(stylePrompt);
      const strippedItems = styleItems(joinStyle(beforeItems.map(stripVocalItem).filter(Boolean)));
      const nextItems = ensureInstrumental(strippedItems);
      if (joinStyle(strippedItems) !== joinStyle(beforeItems)) warnings.push("已从风格中移除人声描述");
      if (!hasInstrumentalWord(beforeItems) && hasInstrumentalWord(nextItems)) warnings.push("已在风格中补上 instrumental");
      stylePrompt = joinStyle(nextItems);
    }
  }

  if (mode === "custom" && !instrumental && lyrics) {
    const lyricHits = stripArtistRefs(lyrics, { replace: false });
    if (lyricHits.hits.length) warnings.push("歌词里出现艺人名，Suno 可能拒绝");
    const normalized = normalizeLyrics(lyrics);
    lyrics = normalized.text;
    warnings.push(...normalized.warnings);
  }

  const limits = limitsForBrief({ modelHint }, context.pageLimits);
  const fittedTitle = fitPlain(title, limits.title);
  if (fittedTitle.trimmed) warnings.push("标题已截断");
  title = fittedTitle.text;
  if (mode === "custom") {
    const fittedStyle = fitStyleItems(styleItems(stylePrompt), limits.stylePrompt, instrumental);
    if (fittedStyle !== stylePrompt) warnings.push("风格描述已按长度上限截断");
    stylePrompt = fittedStyle;
    const fittedExclude = fitStyleItems(styleItems(excludeStyles), limits.excludeStyles, false);
    if (fittedExclude !== excludeStyles) warnings.push("排除风格已按长度上限截断");
    excludeStyles = fittedExclude;
    const fittedLyrics = fitLyrics(lyrics, limits.lyrics);
    if (fittedLyrics.trimmed) warnings.push("歌词已按段落截断");
    lyrics = fittedLyrics.text;
  }
  const fittedDesc = fitPlain(songDescription, limits.songDescription);
  if (fittedDesc.trimmed) warnings.push("歌曲描述已截断");
  songDescription = fittedDesc.text;
  const fittedNotes = fitPlain(notes, limits.notes);
  if (fittedNotes.trimmed) warnings.push("说明已截断");
  notes = fittedNotes.text;

  return {
    brief: {
      mode,
      instrumental,
      title,
      stylePrompt,
      excludeStyles,
      lyrics,
      songDescription,
      vocalGender,
      weirdness,
      styleInfluence,
      modelHint,
      language,
      notes,
    },
    warnings,
  };
}

/** Pure, idempotent, never throws. */
export function normalizeBrief(raw, ctx = {}) {
  try {
    return normalizeBriefInner(raw, ctx);
  } catch {
    return { brief: emptyBrief(), warnings: ["方案格式无法识别，已重置为空方案"] };
  }
}

function asText(value) {
  return typeof value === "string" ? value : "";
}

function lyricScriptCounts(lyrics) {
  const body = asText(lyrics)
    .split("\n")
    .filter(line => !/^\s*\[[^\]]+\]\s*$/.test(line))
    .join("\n");
  const count = pattern => (body.match(pattern) || []).length;
  return {
    han: count(/\p{Script=Han}/gu),
    kana: count(/\p{Script=Hiragana}|\p{Script=Katakana}/gu),
    hang: count(/\p{Script=Hangul}/gu),
    latin: count(/\p{Script=Latin}/gu),
  };
}

function languageMismatch(language, lyrics) {
  if (!language || !asText(lyrics).trim()) return false;
  const { han, kana, hang, latin } = lyricScriptCounts(lyrics);
  const total = han + kana + hang + latin;
  if (total < 12) return false;
  if (language === "zh" || language === "yue") return han / total < 0.35;
  if (language === "ja") return (han + kana) / total < 0.35;
  if (language === "ko") return hang / total < 0.35;
  if (language === "en") return latin < han + kana + hang;
  return false;
}

function pushWarning(warnings, code, field, message) {
  warnings.push({ code, field, message });
}

function pushError(errors, code, field, message) {
  errors.push({ code, field, message });
}

export function validateBrief(brief, pageLimits) {
  try {
    const source = brief && typeof brief === "object" && !Array.isArray(brief) ? brief : {};
    const mode = asText(source.mode).trim().toLowerCase() === "simple" ? "simple" : "custom";
    const instrumental = truthyInstrumental(source.instrumental);
    const title = asText(source.title).trim();
    const stylePrompt = asText(source.stylePrompt).trim();
    const excludeStyles = asText(source.excludeStyles).trim();
    const lyrics = asText(source.lyrics).trim();
    const songDescription = asText(source.songDescription).trim();
    const limits = limitsForBrief(source, pageLimits);
    const errors = [];
    const warnings = [];
    if (mode === "custom" && !stylePrompt) {
      pushError(errors, "style_empty", "stylePrompt", "自定义模式需要填写风格");
    }
    if (mode === "simple" && !songDescription) {
      pushError(errors, "desc_empty", "songDescription", "简单模式需要填写歌曲描述");
    }
    const lengths = { title, stylePrompt, excludeStyles, lyrics, songDescription };
    for (const [field, value] of Object.entries(lengths)) {
      if (value.length > limits[field]) {
        pushError(errors, "over_limit", field, `${field} 超出字数上限（${value.length}/${limits[field]}）`);
      }
    }
    if (mode === "custom" && !instrumental && !lyrics) {
      pushWarning(warnings, "lyrics_empty", "lyrics", "未填写歌词，Suno 可能会自动写词");
    }
    if (mode === "custom" && !instrumental && lyrics && !/\[chorus\]/i.test(lyrics)) {
      pushWarning(warnings, "lyrics_no_chorus", "lyrics", "歌词缺少 [Chorus] 标签");
    }
    if (lyrics && stripArtistRefs(lyrics, { replace: false }).hits.length) {
      pushWarning(warnings, "artist_in_lyrics", "lyrics", "歌词里出现艺人名，Suno 可能拒绝");
    }
    if (mode === "custom" && !title) {
      pushWarning(warnings, "title_empty", "title", "未填写标题，Suno 会自动取名");
    }
    if (mode === "custom" && !instrumental && languageMismatch(asText(source.language).trim().toLowerCase(), lyrics)) {
      pushWarning(warnings, "lyrics_language_mismatch", "lyrics", "歌词语种与语言设置不一致");
    }
    return { ok: errors.length === 0, errors, warnings };
  } catch {
    return {
      ok: false,
      errors: [{ code: "style_empty", field: "stylePrompt", message: "方案无效" }],
      warnings: [],
    };
  }
}

function projectBrief(brief) {
  const source = brief && typeof brief === "object" ? brief : {};
  const normalized = normalizeBrief(source).brief;
  // Prefer the caller's already-normalized values, but never copy unknown keys.
  const out = emptyBrief();
  for (const key of BRIEF_FIELDS) {
    if (key === "instrumental") out[key] = source.instrumental === true || source.instrumental === false ? source.instrumental : normalized.instrumental;
    else if (key === "weirdness" || key === "styleInfluence") {
      out[key] = source[key] == null || source[key] === "" ? null
        : typeof source[key] === "number" && Number.isFinite(source[key]) ? source[key]
        : normalized[key];
    } else if (key === "mode") out[key] = source.mode === "simple" || source.mode === "custom" ? source.mode : normalized.mode;
    else out[key] = typeof source[key] === "string" ? source[key] : normalized[key];
  }
  return out;
}

/**
 * @returns {{ schema: "pagelens.suno-brief/1", brief: object, meta: object }}
 * Settings and API keys are never copied.
 */
export function exportBriefJson(brief, meta = {}) {
  const safeMeta = meta && typeof meta === "object" ? meta : {};
  return {
    schema: "pagelens.suno-brief/1",
    brief: projectBrief(brief),
    meta: {
      source: typeof safeMeta.source === "string" ? safeMeta.source : null,
      presetId: typeof safeMeta.presetId === "string" ? safeMeta.presetId : null,
      createdAt: typeof safeMeta.createdAt === "string" && safeMeta.createdAt.trim()
        ? safeMeta.createdAt
        : new Date().toISOString(),
      warnings: Array.isArray(safeMeta.warnings) ? safeMeta.warnings.slice() : [],
    },
  };
}

function voiceLabel(value) {
  if (value === "female") return "女";
  if (value === "male") return "男";
  return "无";
}

/** @returns {string} */
export function exportBriefMarkdown(brief, meta = {}) {
  const source = projectBrief(brief);
  const title = source.title.trim() || "未命名";
  const mode = source.mode === "simple" ? "简单" : "自定义";
  const lines = [
    `# ${title}`,
    "",
    `- 模式：${mode} · 纯音乐：${source.instrumental ? "是" : "否"} · 语言：${source.language || "自动"} · 人声：${voiceLabel(source.vocalGender)}`,
  ];
  if (source.mode === "simple") {
    lines.push(`- 歌曲描述：${source.songDescription}`);
  } else {
    lines.push(`- 风格（Style）：\`${source.stylePrompt}\``);
    lines.push(`- 排除（Exclude）：\`${source.excludeStyles}\``);
    const weird = source.weirdness == null ? "未设置" : source.weirdness;
    const influence = source.styleInfluence == null ? "未设置" : source.styleInfluence;
    lines.push(`- 怪诞度：${weird} · 风格影响力：${influence}`);
  }
  if (source.notes.trim()) {
    lines.push("");
    for (const row of source.notes.split("\n")) lines.push(`> ${row}`);
  }
  if (source.mode === "simple") {
    lines.push("", "## 歌曲描述", "", source.songDescription);
  } else if (!source.instrumental) {
    lines.push("", "## 歌词", "", source.lyrics);
  }
  return `${lines.join("\n").replace(/\n{3,}/g, "\n\n").trimEnd()}\n`;
}
