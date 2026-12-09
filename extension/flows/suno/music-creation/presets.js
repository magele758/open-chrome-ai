/** Eight zero-LLM Suno briefs. Pure data: no Chrome APIs and no network. */

import { normalizeBrief, validateBrief } from "./brief-schema.js";

const RAW_PRESETS = [
  {
    id: "lofi-study", label: "深夜 Lo-Fi 学习", emoji: "🌙",
    brief: {
      mode: "custom", instrumental: true,
      title: "深夜自习室",
      stylePrompt: "lo-fi hip hop, chillhop, mellow Rhodes piano, dusty vinyl crackle, soft boom-bap drums, warm tape saturation, 72 BPM, relaxed, instrumental",
      excludeStyles: "vocals, heavy drums, aggressive, EDM drop, distortion",
      lyrics: "", songDescription: "", vocalGender: "",
      weirdness: 25, styleInfluence: 70, modelHint: "", language: "", notes: "适合 2-3 分钟循环学习背景；想更长可在 Suno 里 Extend。",
    },
  },
  {
    id: "cinematic-epic", label: "电影史诗配乐", emoji: "🎬",
    brief: {
      mode: "custom", instrumental: true,
      title: "黎明前的号角",
      stylePrompt: "epic cinematic orchestral, soaring strings, powerful brass, taiko drums, choir pads, slow build to massive climax, trailer score, 90 BPM, instrumental",
      excludeStyles: "vocals, lo-fi, acoustic guitar, pop drums, rap",
      lyrics: "", songDescription: "", vocalGender: "",
      weirdness: 30, styleInfluence: 75, modelHint: "", language: "", notes: "先铺垫后高潮的动态曲线，适合预告片/宣传片。",
    },
  },
  {
    id: "mandopop-ballad", label: "华语流行抒情", emoji: "🎤",
    brief: {
      mode: "custom", instrumental: false,
      title: "雨停之前",
      stylePrompt: "Mandopop ballad, emotional female vocal, piano and strings, gentle build, heartfelt, 68 BPM, Mandarin",
      excludeStyles: "rap, EDM, heavy metal, autotune",
      lyrics: [
        "[Verse]", "窗外的雨还没有停", "你留下的外套还有余温", "我把沉默折成一封信", "不敢寄给过去的人",
        "", "[Chorus]", "如果雨停之前你还愿意回头", "我会把所有遗憾都说出口", "就算时间不肯为我停留", "至少这一刻我没有逃走",
        "", "[Verse]", "街灯把影子拉得很长", "像我们没说完的那句话", "该怎么才算是放下", "原来想念也会慢慢发芽",
        "", "[Chorus]", "如果雨停之前你还愿意回头", "我会把所有遗憾都说出口", "就算时间不肯为我停留", "至少这一刻我没有逃走",
        "", "[Bridge]", "也许天亮以后一切会不同", "也许我也终于学会从容",
        "", "[Outro]", "雨停了，我也该出发了",
      ].join("\n"),
      songDescription: "", vocalGender: "female",
      weirdness: 20, styleInfluence: 65, modelHint: "", language: "zh", notes: "主歌-副歌-桥段-尾奏完整结构，可直接生成。",
    },
  },
  {
    id: "cyberpunk-synthwave", label: "赛博朋克 Synthwave", emoji: "🌆",
    brief: {
      mode: "custom", instrumental: true,
      title: "Neon Rain 2087",
      stylePrompt: "synthwave, cyberpunk, retro analog synths, pulsing arpeggiator bassline, gated reverb snare, neon night drive, dark and cinematic, 110 BPM, instrumental",
      excludeStyles: "acoustic, folk, vocals, country, orchestral",
      lyrics: "", songDescription: "", vocalGender: "",
      weirdness: 45, styleInfluence: 70, modelHint: "", language: "", notes: "如需人声：关闭器乐，加 [Verse]/[Chorus] 歌词，风格里加 robotic vocoder vocals。",
    },
  },
  {
    id: "warm-folk-guitar", label: "温暖民谣吉他", emoji: "🎸",
    brief: {
      mode: "custom", instrumental: false,
      title: "老屋的午后",
      stylePrompt: "acoustic folk, fingerpicked nylon guitar, warm male vocal, soft harmonica, intimate, nostalgic, 84 BPM, Mandarin",
      excludeStyles: "electronic, distortion, rap, heavy drums",
      lyrics: [
        "[Verse]", "阳光落在老屋的窗台", "旧唱片慢慢转出尘埃", "外婆的茶还在冒着烟", "时光在这里不着急走开",
        "", "[Chorus]", "慢慢走，慢慢唱", "把日子过成一首轻轻的歌", "慢慢爱，慢慢想", "平凡的温柔最长久",
        "", "[Verse]", "院子里的树又长高了", "风把往事吹得很轻", "我们都曾远行又回来", "才懂家是最远的风景",
        "", "[Chorus]", "慢慢走，慢慢唱", "把日子过成一首轻轻的歌", "慢慢爱，慢慢想", "平凡的温柔最长久",
        "", "[Outro]", "啦啦啦……",
      ].join("\n"),
      songDescription: "", vocalGender: "male",
      weirdness: 20, styleInfluence: 65, modelHint: "", language: "zh", notes: "",
    },
  },
  {
    id: "bgm-intro", label: "播客 / 视频开场 BGM", emoji: "🎙️",
    brief: {
      mode: "custom", instrumental: true,
      title: "Opening Hook",
      stylePrompt: "upbeat corporate pop, bright plucky synths, light claps, punchy bass, catchy hook within 5 seconds, clean modern production, 120 BPM, short intro stinger, instrumental",
      excludeStyles: "vocals, long intro, ambient, sad, heavy distortion",
      lyrics: "", songDescription: "", vocalGender: "",
      weirdness: 20, styleInfluence: 75, modelHint: "", language: "", notes: "前 5 秒出主旋律；可在 Suno 里裁出 10-20 秒做片头。",
    },
  },
  {
    id: "anime-rock", label: "燃系摇滚动漫风", emoji: "🔥",
    brief: {
      mode: "custom", instrumental: false,
      title: "燃烧吧，黎明",
      stylePrompt: "anime opening rock, J-rock energy, fast driving drums, shredding electric guitar riffs, powerful female vocal, soaring chorus, key change, 168 BPM, Mandarin",
      excludeStyles: "lo-fi, ballad, acoustic, slow tempo",
      lyrics: [
        "[Intro]", "(Hey!) (Hey!)",
        "", "[Verse]", "夜空裂开一道光", "我握紧拳头不再彷徨", "身后是倒下的伙伴", "前方是未知的战场",
        "", "[Pre-Chorus]", "心跳越来越响", "把恐惧全部点燃",
        "", "[Chorus]", "燃烧吧，黎明", "就算全世界与我为敌", "燃烧吧，黎明", "我的信念永不熄灭",
        "", "[Bridge]", "就算跌倒千次", "也要再站起来",
        "", "[Chorus]", "燃烧吧，黎明", "就算全世界与我为敌", "燃烧吧，黎明", "我的信念永不熄灭",
        "", "[Outro]", "直到黎明",
      ].join("\n"),
      songDescription: "", vocalGender: "female",
      weirdness: 40, styleInfluence: 70, modelHint: "", language: "zh", notes: "想要日语版：把歌词换成日文，并将 language 改为 ja、风格里的 Mandarin 改为 Japanese。",
    },
  },
  {
    id: "simple-quick", label: "一句话速写（Simple）", emoji: "⚡",
    brief: {
      mode: "simple", instrumental: false, title: "", stylePrompt: "", excludeStyles: "", lyrics: "",
      songDescription: "一首轻快的夏日清新流行歌，关于周末骑车去海边，女声，吉他和合成器",
      vocalGender: "", weirdness: null, styleInfluence: null, modelHint: "", language: "zh", notes: "Simple 模式由 Suno 自动写词，适合先听个大概。",
    },
  },
];

function freezePreset(preset) {
  return Object.freeze({
    id: preset.id,
    label: preset.label,
    emoji: preset.emoji,
    brief: Object.freeze({ ...preset.brief }),
  });
}

export const SUNO_PRESETS = Object.freeze(RAW_PRESETS.map(freezePreset));

function briefDelta(actual, expected) {
  const keys = Object.keys(expected);
  return keys
    .filter(key => actual[key] !== expected[key])
    .map(key => `${key}: ${JSON.stringify(actual[key])} !== ${JSON.stringify(expected[key])}`)
    .join("\n");
}

const seenIds = new Set();
for (const preset of SUNO_PRESETS) {
  if (seenIds.has(preset.id)) throw new Error(`duplicate Suno preset id: ${preset.id}`);
  seenIds.add(preset.id);
  if (preset.brief.stylePrompt.length > 200) {
    throw new Error(`Suno preset ${preset.id} stylePrompt is ${preset.brief.stylePrompt.length} chars`);
  }
  const normalized = normalizeBrief(preset.brief);
  if (normalized.warnings.length) {
    throw new Error(`Suno preset ${preset.id} warnings: ${normalized.warnings.join("；")}`);
  }
  const delta = briefDelta(normalized.brief, preset.brief);
  if (delta) throw new Error(`Suno preset ${preset.id} is not a normalize fixed point:\n${delta}`);
  const valid = validateBrief(preset.brief);
  if (!valid.ok) {
    throw new Error(`Suno preset ${preset.id} invalid: ${valid.errors.map(error => error.code).join(",")}`);
  }
}

/** @returns {object|null} deep clone, so callers cannot mutate SUNO_PRESETS */
export function getSunoPreset(id) {
  const found = SUNO_PRESETS.find(preset => preset.id === id);
  return found ? structuredClone(found) : null;
}
