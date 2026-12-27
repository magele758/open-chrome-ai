import { defaultSettings, normalizeSettings, isAsrReady, isModelReady, isTtsReady, isSkillsEnabled, ASR_PRESETS } from "../lib/storage.js";
import {
  transcriptionsUrl,
  transcribeUrl,
  asrHealthUrl,
  asrProtocol,
  asrLanguageValue,
  filenameForMime,
  silentWav,
  segmentsFromTranscription,
  formatTranscript,
  collapseRollingCues,
  rollingDelta,
  transcribeAudio,
} from "../lib/asr.js";
import { buildGenSingleData, ttsOrigin, encodeMonoWav, TTS_EMO_SAME_AS_REF } from "../lib/tts.js";
import { videoIdentity } from "../lib/captions.js";
import { packToContext, formatTime } from "../lib/prompts.js";

function assert(cond, msg) {
  if (!cond) throw new Error(msg);
}

assert(transcriptionsUrl("https://api.openai.com/v1") === "https://api.openai.com/v1/audio/transcriptions", "url join");
assert(transcriptionsUrl("https://x/v1/") === "https://x/v1/audio/transcriptions", "trim slash");
assert(
  transcriptionsUrl("http://127.0.0.1:8000/v1/audio/transcriptions") ===
    "http://127.0.0.1:8000/v1/audio/transcriptions",
  "already complete",
);
assert(filenameForMime("audio/webm;codecs=opus") === "audio.webm", "webm name");
assert(filenameForMime("audio/wav") === "audio.wav", "wav name");

const wav = silentWav(0.2);
assert(wav.size === 44 + 16000 * 0.2 * 2, "wav size " + wav.size);
assert(wav.type === "audio/wav", "wav type");

const segs = segmentsFromTranscription({
  text: "hello world",
  segments: [
    { start: 1.2, end: 3.4, text: " hello " },
    { start: 4, end: 5, text: "world" },
  ],
});
assert(asrProtocol({ preset: "v1-transcribe" }) === "v1-transcribe", "preset protocol");
assert(asrProtocol({ baseUrl: "http://127.0.0.1:8002/v1/transcribe" }) === "v1-transcribe", "url protocol");
assert(asrProtocol({ preset: "openai", baseUrl: "https://api.openai.com/v1" }) === "openai", "openai protocol");
assert(transcribeUrl({ preset: "v1-transcribe", baseUrl: "http://127.0.0.1:8002" }) === "http://127.0.0.1:8002/v1/transcribe", "v1 url");
assert(transcribeUrl({ preset: "v1-transcribe", baseUrl: "http://127.0.0.1:8002/v1" }) === "http://127.0.0.1:8002/v1/transcribe", "v1 suffix");
assert(asrHealthUrl({ baseUrl: "http://127.0.0.1:8002/v1" }) === "http://127.0.0.1:8002/health", "health url");
for (const language of ["zh", "zh-CN", "zh-SG", "zh-Hans", "zh-Hant", "zh-TW", "zh-HK", "zh_CN", "zh_TW", "zh-sg", "ZH-hAnT", "ZH"]) {
  assert(asrLanguageValue({ language }) === "zh", `normalize Chinese ASR language ${language}`);
}
for (const [language, expected] of [["auto", ""], ["", ""], ["en", "en"], ["pt-BR", "pt-BR"], ["zho", "zho"]]) {
  assert(asrLanguageValue({ language }) === expected, `preserve ASR handling for ${JSON.stringify(language)}`);
}
assert(isAsrReady({ preset: "v1-transcribe", baseUrl: "http://127.0.0.1:8002", model: "" }), "v1 ready without model");
assert(!isAsrReady({ preset: "openai", baseUrl: "https://api.openai.com/v1", model: "" }), "openai needs model");
assert(!isTtsReady(defaultSettings().tts), "tts off by default");
assert(isTtsReady({ baseUrl: "http://127.0.0.1:7860" }), "tts ready with url");
assert(ttsOrigin("http://127.0.0.1:7860/") === "http://127.0.0.1:7860", "tts origin");
const payload = buildGenSingleData({ promptFile: { path: "x" }, text: "你好", lang: "ZH", durationFactor: 1 });
assert(TTS_EMO_SAME_AS_REF === "Same as the voice reference", "index-tts2.5 emo label");
assert(payload.length === 26 && payload[0] === TTS_EMO_SAME_AS_REF && payload[2] === "你好" && payload[3] === "ZH", "gen_single arity");
const refWav = encodeMonoWav(new Float32Array(16000), 16000);
assert(refWav.size === 44 + 16000 * 2 && refWav.type === "audio/wav", "encode ref wav");
assert(!JSON.stringify(payload).includes("100.97"), "no private host in payload");

assert(segs.length === 2 && segs[0].start === 1.2 && segs[0].end === 3.4 && segs[0].text === "hello", "parse segments");
assert(segmentsFromTranscription({ text: "only" })[0].text === "only", "text only");
assert(segmentsFromTranscription("plain").length === 1, "plain string");

const formatted = formatTranscript(segs);
assert(formatted.status === "ready", "ready");
assert(formatTime(1.2) === "0:01", "format 1.2s");
assert(formatted.text.includes("[0:01] hello"), "cue 1: " + formatted.text);
assert(formatted.text.includes("[0:04] world"), "cue 2");
const shifted = formatTranscript(segs, 60);
assert(shifted.text.includes(`[${formatTime(64)}] world`), "offset");
const chineseTranscript = formatTranscript([
  { start: 0.3, end: 3.2, text: " 大家好，今天聊聊旧城里的公共空间。 " },
  { start: 690.8, end: 693.5, text: "今天就聊到这里，我们下次见。" },
  { start: 695.2, end: 696.4, text: "我们下次见。" },
]);
assert(chineseTranscript.status === "ready", "Chinese transcript is ready");
assert(chineseTranscript.text === [
  "[0:00] 大家好，今天聊聊旧城里的公共空间。",
  "[11:30] 今天就聊到这里，我们下次见。",
  "[11:35] 我们下次见。",
].join("\n"), `Chinese transcript preserves timestamped segments: ${chineseTranscript.text}`);
assert(rollingDelta("", "团队成员以及 招聘") === "团队成员以及 招聘", "first window");
assert(rollingDelta("团队成员以及 招聘", "团队成员以及 招聘人员都谈论") === "人员都谈论", "cjk tail");
assert(rollingDelta("团队成员以及 招聘人员都谈论", "招聘人员都谈论对") === "对", "cjk slide");
assert(rollingDelta("沿着河岸", "河岸种了不少柳树。") === "种了不少柳树。", "rolling Chinese windows overlap without spaces");
assert(rollingDelta("我们下次见。", "我们下次见。") === "", "identical rolling windows add no text");
assert(rollingDelta("hello everyone welcome", "everyone welcome to the show") === "to the show", "en slide");
const rolled = collapseRollingCues([
  { start: 1, text: "团队成员以及 招聘" },
  { start: 2, text: "团队成员以及 招聘人员都谈论" },
  { start: 3, text: "招聘人员都谈论对" },
]);
assert(rolled.map((c) => c.text).join("|") === "团队成员以及 招聘|人员都谈论|对", "collapse rolling youtube windows");
const rolledFmt = formatTranscript([
  { start: 1, end: 3.5, text: "hello everyone welcome" },
  { start: 3, end: 5, text: "hello everyone welcome to the show" },
]);
assert(!rolledFmt.text.includes("[0:03] hello everyone welcome to the show"), rolledFmt.text);
assert(rolledFmt.text.includes("[0:03] to the show"), rolledFmt.text);

const empty = normalizeSettings(null);
assert(empty.asr && empty.asr.baseUrl === "", "default asr");
assert(!isAsrReady(empty.asr), "asr not ready");
assert(!isModelReady(empty.text), "text not ready");
const ready = normalizeSettings({ asr: { baseUrl: "http://127.0.0.1:8000/v1", model: "whisper-1" } });
assert(isAsrReady(ready.asr), "local asr no key");
assert(ASR_PRESETS.some((p) => p.id === "groq"), "groq preset");
assert(ASR_PRESETS.some((p) => p.id === "v1-transcribe"), "v1 preset");
assert(defaultSettings().asr, "default asr slot");
assert(defaultSettings().tts.preset === "off", "tts off");
assert(defaultSettings().skillsEnabled === false, "skills off by default");
assert(isSkillsEnabled(defaultSettings()) === false, "skills helper off");
assert(isSkillsEnabled(normalizeSettings({})) === false, "missing skills stays off");
assert(isSkillsEnabled(normalizeSettings({ skillsEnabled: true })) === true, "persist skills on");
assert(isSkillsEnabled(normalizeSettings({ skillsEnabled: false })) === false, "persist skills off");

assert(videoIdentity("https://www.youtube.com/watch?v=dQw4w9wgGcQ&t=12") === "yt:dQw4w9wgGcQ", "yt id");
assert(videoIdentity("https://youtu.be/dQw4w9wgGcQ?t=3") === "yt:dQw4w9wgGcQ", "youtu.be");
assert(videoIdentity("https://www.bilibili.com/video/BV1xx411c7mD?p=1") === "bili:BV1xx411c7mD", "bili");
assert(!videoIdentity("https://example.com/a?utm_source=x").includes("utm_source"), "strip utm");

const ctx = packToContext({
  videoIsPrimary: true,
  video: { duration: 90, currentTime: 3 },
  title: "Demo",
  url: "https://youtu.be/x",
  captionsText: "[0:01] hi",
  captionsSource: "asr",
});
assert(/语音转写/.test(ctx), "asr note in context");
assert(/\[0:01\] hi/.test(ctx), "captions in context");

const missing = packToContext({
  videoIsPrimary: true,
  video: { duration: 10, currentTime: 0 },
  title: "No",
  url: "https://example.com/",
});
assert(/transcribe_video/.test(missing), "hint transcribe");

let fetchUrl = "";
let fetchFile = "";
let fetchLanguage;
globalThis.fetch = async (url, opts) => {
  fetchUrl = url;
  const form = opts.body;
  fetchFile = form.get("file")?.name || "";
  fetchLanguage = form.get("language");
  return {
    ok: true,
    headers: { get: () => "application/json" },
    json: async () => ({
      text: "hello world",
      segments: [
        { start: 0.5, text: "hello" },
        { start: 1.5, text: "world" },
      ],
    }),
  };
};

const out = await transcribeAudio(
  { baseUrl: "http://127.0.0.1:8000/v1", model: "whisper-1", apiKey: "" },
  wav,
  { filename: "silent.wav" },
);
assert(fetchUrl.endsWith("/audio/transcriptions"), "posted transcriptions " + fetchUrl);
assert(fetchFile === "silent.wav", "filename " + fetchFile);
assert(out[0].text === "hello" && out[1].start === 1.5, "transcribeAudio segments");
await transcribeAudio({ baseUrl: "http://127.0.0.1:8002", preset: "v1-transcribe", language: "ZH_hant" }, wav);
assert(fetchUrl.endsWith("/v1/transcribe") && fetchLanguage === "zh", "faster-whisper receives the Chinese language code");

console.log("PASS asr");

assert(!("interpretUseCaptions" in normalizeSettings({ interpretUseCaptions: true })), "legacy caption switch removed");

const forms = [];
globalThis.fetch = async (_url, opts) => {
  forms.push(opts.body);
  return forms.length === 1
    ? new Response('unsupported response_format', { status: 400 })
    : Response.json({ text: 'hello' });
};
await transcribeAudio({ baseUrl: 'https://asr.test/v1', model: 'w', language: 'en' }, wav);
assert(forms.length === 2, 'unsupported verbose format falls back once');
assert(forms.every(form => form.get('language') === 'en'), 'language survives format fallback');
assert(forms[1].get('response_format') === 'json', 'fallback uses json');
let failedRequests = 0;
globalThis.fetch = async () => { failedRequests++; return new Response('unauthorized', { status: 401 }); };
try {
  await transcribeAudio({ baseUrl: 'https://asr.test/v1', model: 'w' }, wav);
  throw new Error('expected auth failure');
} catch (error) { assert(/^401/.test(error.message), 'surface auth error'); }
assert(failedRequests === 1, 'auth errors must not trigger format negotiation');
