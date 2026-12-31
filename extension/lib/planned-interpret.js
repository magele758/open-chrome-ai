import { injectVideo, sleep } from './chrome.js';
import { openInterpretSource } from './downloaded-audio-source.js';
import { transcribeInterpretSlice } from './interpret-asr.js';
import { completeChat } from './openai.js';
import { isAsrReady, isTtsReady, resolveModel } from './storage.js';
import { StreamingAudioPlayer } from './streaming-audio-player.js';
import { synthesizeTts, getTtsRef, resolveTtsConcurrency } from './tts.js';
import { linesToCaptions, stripTimeline, voiceRefFromBlob } from './interpret.js';
import { withInterpretDeadline, unfinishedSpeech } from './interpret-semantic.js';
import { validateAnalysis, recognitionWindows, translationBatches, validateDubTranslation, fitDub, continuousReadySeconds, voiceCandidates, parseTolerantJson, subtitleSpeaker, subtitleWindowEnd, subtitleSentenceWindowEnd, subtitleLeadGap, knownQuietUntil, reconcileAnalysisDuration, diarizedHorizon, lineSpansMultipleSpeakers } from './dub-timeline.js';
import { buildTranslationInput, createInterpretContext } from './interpret-context.js';
import { groupSentences, restoreSentenceBreaks, budgetChars, endsSentence, hanCount, sentenceUnitsFromRestore, resolveSentenceEdit } from './dub-sentences.js';
import { dubKey, dubBlobKey, readDubCache, writeDubCache, pruneDubCache, createVideoDubCache, clearVideoDubAudioCache } from './dub-cache.js';
import { composeCompactDubTrack, extractArchiveLineBlobs, loadFullMediaArchive, saveFullMediaArchive } from './audio-composer.js';
import { videoIdentity } from './library.js';
import { interpretSourceUrls } from './media-url.js';
import { isSpeakerReferenceClean, prepareSpeakerReference } from './interpret-reference.js';
import { stripSubtitleDirections } from './subtitle-text.js';
import { retryInterpretRequest, hedgeInterpretRequest, isTransientInterpretError } from './interpret-retry.js';
import { debugLog } from './debug-log.js';
import { INTERPRET_VERSION, dubArchiveVersion, speechUnits, safeBudgetRewrite, failedTranslation, bufferingTarget, stableAudioIdentity, ttsAudioIdentity } from './interpret-policy.js';

const interpretAsr = asr => ({ ...asr, language: asr?.interpretLanguage || '' });
const modelIdentity = model => ({ baseUrl: model?.baseUrl, model: model?.model, language: model?.language, preset: model?.preset });
const parseJson = text => parseTolerantJson(text);
// Punctuation-only cues ("。") carry no speech; models return empty text for them.
const hasSpeech = text => /[\p{L}\p{N}]/u.test(String(text || ''));
const SENTENCE_MERGE_OPTIONS = { maxGap: 0.6 };
const dubContextMode = settings => settings?.tts?.contextMode === 'sentence' ? 'sentence' : 'cue';
const translateAheadSeconds = settings => {
  const ahead = Number(settings?.tts?.translateAheadSeconds);
  return Number.isFinite(ahead) && ahead >= 30 ? ahead : 600;
};
const REQUEST_FAILED = 'translation-request-failed';
const MAX_WINDOW_RETRIES = 3;
const MIN_ASR_WINDOW_SECONDS = 0.35;
const MIN_ASR_WARN_SECONDS = 2.5;
const isRequestFailure = line => line?.translationStatus === 'failed' && line.failureReason === REQUEST_FAILED;
const isUnassignedSpeaker = speaker => !speaker || String(speaker).startsWith('unassigned:');
const isLocalSpeaker = speaker => !speaker || /^(unassigned|asr):/.test(String(speaker));
function attachCueCaptionSources(validated, current) {
  const byId = new Map(current.map(c => [String(c.id), c]));
  return validated.map(line => {
    if (Array.isArray(line.captionSources) && line.captionSources.length) return line;
    const sources = (line.sourceIds || []).map(id => byId.get(String(id))).filter(Boolean).map(c => ({ ...c }));
    return sources.length ? { ...line, captionSources: sources } : line;
  });
}

function logEmptyAsrSpan(start, end, { skipped = false } = {}) {
  const duration = end - start;
  debugLog('asr.empty_span', {
    level: 'warn',
    component: 'asr',
    errorCode: skipped ? 'ASR_WINDOW_SKIPPED' : 'ASR_EMPTY_SPAN',
    skipped: Boolean(skipped),
    requested: !skipped,
    start,
    end,
    duration: Number((Number.isFinite(duration) ? duration : 0).toFixed(3)),
  });
}

function sliceWindowSpans(spans, start, end) {
  const length = end - start;
  if (!Array.isArray(spans) || !spans.length || !(length > 0)) {
    return [{ start: 0, end: Math.max(0, length), kind: 'unknown', speaker: null }];
  }
  const clipped = [];
  for (const s of spans) {
    const lo = Math.max(s.start, start) - start;
    const hi = Math.min(s.end, end) - start;
    if (hi - lo <= 1e-4) continue;
    clipped.push({ ...s, start: lo, end: hi });
  }
  if (!clipped.length) return [{ start: 0, end: length, kind: 'unknown', speaker: null }];
  clipped[0].start = 0;
  clipped[clipped.length - 1].end = length;
  return clipped;
}
const recentTranslationMs = [];
const hedgeDelayMs = () => recentTranslationMs.length
  ? Math.max(12000, 2 * recentTranslationMs.reduce((a, b) => a + b, 0) / recentTranslationMs.length) : 15000;
const clipBrief = text => [...String(text || '')].slice(0, 800).join('').trim();

function sentenceSystem(brief) {
  const head = clipBrief(brief);
  const body = '你是一名专业视频演说同传与配音译者。将当前对话/演讲忠实改写为自然流畅、富有表现力的简体中文口播稿。\n' +
    '核心要求：\n' +
    '1. 口播化表达：遵循中文口语习惯，短句为主，生动地道，彻底去除生硬的字对字欧化翻译腔。\n' +
    '2. 节奏与字数自适应：中文正常发音速度约为每秒 3.5 到 4 字。current 里的 budgetChars 是该句汉字预算，duration 是原声秒数，请把译文字数控制在预算内。\n' +
    '3. 忠实严谨：保留原意、逻辑、数字与事实，不做主观摘要或添油加醋。\n' +
    '只输出实际对白，不要添加或朗读“（微笑）”“（叹气）”等舞台动作提示。\n' +
    '4. brief、glossary、history、lookahead 只供理解上下文。不要翻译 lookahead，不要重复翻译 history 或 brief。\n' +
    '结合 lookahead 预判句意走向（如英文中的定语从句后置、状语后置、因果条件倒装等），并在当前句（current）中重构为语序通顺连贯的中文，但严禁将 lookahead 里的未来内容提前输出到当前译文中。\n' +
    '允许把同一说话人、时间连续、没有跨说话人重叠的 current.id 合并成一条口播；不得跨说话人合并。合并后时长不得超过 30 秒，相邻 id 间隔不得超过 0.6 秒。\n' +
    '每条 current.id 必须按顺序恰好出现一次。\n' +
    '译文若需引用请使用中文书名号《》或中文双引号“”，切勿在字符串中包含未转义的半角双引号。\n' +
    '返回 JSON {"lines":[{"ids":["current.id"],"zh":"中文口播稿","zh_parts":["与该条 sourceIds 等长，可省略"],"terms":[{"source":"原词","target":"译词"}]}]}。terms 只记录本批原文和译文里确实出现的专名或术语。';
  return head ? `全文简报（只帮助理解，不要翻译这段简报）：\n${head}\n\n${body}` : body;
}

function unitView(unit) {
  return {
    id: unit.id,
    sourceIds: unit.sourceIds,
    src: unit.src,
    start: unit.start,
    end: unit.end,
    duration: Math.max(0, Number(unit.end) - Number(unit.start)),
    budgetChars: budgetChars(unit.start, unit.end),
    speaker: unit.speaker,
  };
}

function validatedPrefix(parsed, cues) {
  const lines = Array.isArray(parsed?.lines) ? parsed.lines : Array.isArray(parsed) ? parsed : [];
  const expected = cues.map(cue => String(cue.id));
  let used = 0, count = 0;
  for (const line of lines) {
    const ids = (Array.isArray(line?.ids) ? line.ids : line?.id !== undefined ? [line.id] : []).map(String);
    if (!ids.length || ids.some((id, k) => id !== expected[count + k])) break;
    used++; count += ids.length;
  }
  if (!count || count >= expected.length) return null;
  try { return { count, lines: validateDubTranslation({ lines: lines.slice(0, used) }, cues.slice(0, count)) }; } catch { return null; }
}

function attachCueMembers(units, cues) {
  const byId = new Map(cues.map(cue => [cue.id, cue]));
  return units.map(unit => ({
    ...unit,
    cues: unit.cues || (unit.sourceIds || []).map(id => {
      const cue = byId.get(id);
      if (!cue) throw new Error(`Missing source fragment: ${id}`);
      return cue;
    }),
  }));
}

async function unitsForCues(cues, askOnce) {
  const grouped = groupSentences(cues, SENTENCE_MERGE_OPTIONS);
  const unpunctuated = cues.length > 0 && cues.every(cue => !endsSentence(cue.src));
  if (!unpunctuated || typeof askOnce !== 'function') return attachCueMembers(grouped, cues);
  let restored = null;
  try {
    const text = cues.map(cue => cue.src).join(' ');
    restored = await restoreSentenceBreaks(text, (system, userText) => askOnce(system, userText, 800));
  } catch {
    restored = null;
  }
  return attachCueMembers(sentenceUnitsFromRestore(cues, restored, SENTENCE_MERGE_OPTIONS) || grouped, cues);
}

function deferOpenTail(units, cues, enabled) {
  if (!enabled || !units.length) return { units, deferredCues: [] };
  const last = units[units.length - 1];
  if (last.end - last.start >= 20 || endsSentence(last.src) || !unfinishedSpeech(last.src)) return { units, deferredCues: [] };
  const known = new Set(cues.map(cue => cue.id));
  const ids = (last.sourceIds || []).filter(id => known.has(id));
  const deferredCues = ids.length === last.sourceIds.length
    ? cues.filter(cue => ids.includes(cue.id))
    : [{ id: last.id, start: last.start, end: last.end, src: last.src, speaker: last.speaker, overlap: last.overlap }];
  return { units: units.slice(0, -1), deferredCues };
}

function normalizeToUnitIds(parsed) {
  const sourceLines = Array.isArray(parsed?.lines) ? parsed.lines : Array.isArray(parsed) ? parsed : [];
  return { lines: sourceLines.map(line => ({ ...line,
    ids: Array.isArray(line?.ids) ? line.ids.map(String) : line?.id != null ? [String(line.id)] : [],
  })) };
}

function expandTranslatedUnits(validated, rawLines, batch, extraTerms = []) {
  const byId = new Map(batch.map(unit => [String(unit.id), unit]));
  return validated.map((line, index) => {
    const raw = rawLines[index] || {};
    const members = [];
    for (const id of line.sourceIds) {
      const unit = byId.get(String(id));
      if (!unit) continue;
      members.push(...(unit.cues?.length ? unit.cues : [unit]));
    }
    const cues = members.length ? members : [{ id: line.id, start: line.start, end: line.end, src: line.src, speaker: line.speaker, overlap: line.overlap }];
    const sourceIds = cues.map(item => item.id);
    const ownTerms = Array.isArray(raw.terms) ? raw.terms : [];
    return {
      id: sourceIds.join('+'),
      sourceIds,
      start: cues[0].start,
      end: cues.at(-1).end,
      src: cues.map(item => item.src).join(' '),
      zh: line.zh,
      speaker: cues[0].speaker,
      overlap: cues.some(item => item.overlap),
      zhParts: Array.isArray(raw.zh_parts) ? raw.zh_parts : Array.isArray(raw.zhParts) ? raw.zhParts : undefined,
      terms: [...ownTerms, ...extraTerms],
      captionSources: cues.map(item => ({ ...item })),
      timingQuality: cues.some(item => item.timingQuality === 'estimated') ? 'estimated' : 'segment',
    };
  });
}

async function fitBudget(line, askOnce) {
  const budget = budgetChars(line.start, line.end);
  if (!(speechUnits(line.zh) > budget * 1.15) || typeof askOnce !== 'function') return line;
  try {
    const limit = Math.max(1, Math.ceil(budget * 1.15));
    const raw = await askOnce(
      `把这句中文口播压缩到不超过 ${limit} 个汉字。不得改变事实、数字、否定、专名和逻辑，不要加解释。只输出压缩后的句子。`,
      { zh: line.zh, src: line.src, budgetChars: budget },
      800,
    );
    let text = String(raw || '').trim();
    if (text.startsWith('{') || text.startsWith('[')) {
      try {
        const parsed = parseJson(text);
        const picked = Array.isArray(parsed) ? parsed[0] : parsed;
        text = String(picked?.zh || picked?.text || '').trim();
      } catch { /* model returned plain text */ }
    }
    text = stripSubtitleDirections(text).trim();
    if (text.length > 500 || !safeBudgetRewrite(line.zh, text, limit)) return line;
    return { ...line, zh: text, zhParts: undefined };
  } catch {
    return line;
  }
}

async function hierarchicalBrief(cues, askOnce) {
  const batches = translationBatches(cues);
  if (!batches.length) return '';
  let summaries = [];
  for (const batch of batches) {
    const note = await askOnce('请为后续忠实翻译整理本段主题、人物指代、术语及数字条件。只输出简洁的上下文笔记，不超过500字，不创作内容。', batch, 1200);
    if (note) summaries.push(String(note));
  }
  if (!summaries.length) return '';
  while (summaries.join('\n').length > 10000) {
    const reduced = [];
    for (let i = 0; i < summaries.length; i += 8) {
      const note = await askOnce('合并这些按源顺序排列的上下文笔记，保留主题、指代及术语。用不超过800字输出。', summaries.slice(i, i + 8), 1800);
      if (note) reduced.push(String(note));
    }
    if (!reduced.length || reduced.join('\n').length >= summaries.join('\n').length) break;
    summaries = reduced;
  }
  return summaries.join('\n');
}

async function rememberSubtitleBrief({ subtitles, chat, model, signal, briefBox }) {
  const askOnce = async (system, input, maxTokens = 1200) => {
    try {
      signal.throwIfAborted();
      return await withInterpretDeadline(requestSignal => chat(model, {
        messages: [{ role: 'system', content: system }, { role: 'user', content: JSON.stringify(input) }],
        signal: requestSignal, temperature: .1, maxTokens, rejectTruncated: true, lowLatency: true,
      }), signal, 20000, { stage: '文本模型：翻译上下文' });
    } catch (error) {
      if (signal.aborted || error?.name === 'AbortError') throw error;
      return '';
    }
  };
  const cues = (subtitles || []).map(cue => ({ ...cue, src: stripSubtitleDirections(cue.src || cue.text || '') })).filter(cue => cue.src);
  const head = cues.filter(cue => Number(cue.start) < 180).map(cue => cue.src).join(' ');
  if (head) {
    const quick = clipBrief(await askOnce('用不超过300字写翻译简报：主题、人物、术语和语体。不要写成完整口播，不要编造。', head.slice(0, 6000), 800));
    if (quick && !briefBox.full) briefBox.text = quick;
  }
  if (!briefBox.text && cues.length > 0) {
    const sample = cues.filter((_, i) => i % Math.max(1, Math.floor(cues.length / 20)) === 0).map(c => c.src).join(' ');
    const fallback = clipBrief(await askOnce('用不超过300字写翻译简报：主题、人物、术语和语体。不要写成完整口播，不要编造。', sample.slice(0, 6000), 800));
    if (fallback) { briefBox.text = fallback; briefBox.full = true; }
  } else if (briefBox.text && !briefBox.full) {
    briefBox.full = true;
  }
}

function startBriefJob({ cues, askOnce, getBrief, setBrief, windowed }) {
  let text = typeof getBrief === 'function' ? String(getBrief() || '') : '';
  const publish = value => {
    const clipped = clipBrief(value);
    if (!clipped) return;
    text = clipped;
    if (typeof setBrief === 'function') setBrief(clipped);
  };
  const job = (async () => {
    try {
      const head = cues.filter(cue => Number(cue.start) < 180).map(cue => cue.src).join(' ');
      if (head) publish(await askOnce('用不超过300字写翻译简报：主题、人物、术语和语体。不要写成完整口播，不要编造。', head.slice(0, 6000), 800));
      if (!windowed) publish(await hierarchicalBrief(cues, askOnce));
    } catch { /* 简报失败时继续用已有译文 */ }
  })();
  return { read: () => text, job };
}

async function polishChapters(lines, ask) {
  if (lines.length < 2) return lines;
  const next = lines.map(line => ({ ...line }));
  for (let i = 0; i < next.length; i += 20) {
    const slice = next.slice(i, i + 20);
    try {
      const response = await ask(
        '你在做章节润色。只调整各句之间的衔接和术语一致性，不改变事实、数字、否定和说话人。不得改 id、时间或说话人。返回 JSON {"lines":[{"id":"原id","zh":"润色后的中文"}]}，行数和 id 必须与输入一致。',
        { lines: slice.map(line => ({ id: line.id, src: line.src, zh: line.zh, speaker: line.speaker })) },
        5000,
      );
      const parsed = parseJson(response);
      const incoming = Array.isArray(parsed?.lines) ? parsed.lines : null;
      if (!incoming || incoming.length !== slice.length) continue;
      const byId = new Map(incoming.map(line => [String(line.id), line]));
      if (slice.some(line => !byId.has(String(line.id)))) continue;
      for (const line of slice) {
        const zh = stripSubtitleDirections(String(byId.get(String(line.id)).zh || '')).trim();
        if (!zh || zh.length > 500 || !safeBudgetRewrite(line.zh, zh, budgetChars(line.start, line.end) * 1.15)) continue;
        line.zh = zh;
        line.zhParts = undefined;
      }
    } catch { /* 这一章保留原译文 */ }
  }
  return next;
}

function shiftPlannedLine(original, start, fingerprint) {
  const speaker = /^(asr|unassigned):/.test(original.speaker || '') ? `${original.speaker}:${fingerprint}:${start}` : original.speaker;
  const line = { ...original, speaker, id: `${start}:${fingerprint}:${original.id}`, start: original.start + start, end: original.end + start };
  if (Array.isArray(original.captionSources)) {
    line.captionSources = original.captionSources.map(cue => ({ ...cue, start: cue.start + start, end: cue.end + start }));
  }
  return line;
}

async function translateSentenceBatch({ batch, input, ask, askOnce, cacheGet, cacheSet, translationKey, signal, status, onLines = () => {} }) {
  const system = sentenceSystem(input.brief);
  const groupKey = await dubKey({ translationKey, ids: batch.map(unit => unit.id), brief: input.brief, history: input.history, lookahead: input.lookahead, sentence: 1 });
  const saved = await cacheGet(groupKey);
  if (saved) { await onLines(saved); return saved; }
  const unitCues = batch.map(unit => ({ id: unit.id, start: unit.start, end: unit.end, src: unit.src, speaker: unit.speaker, overlap: unit.overlap }));
  let lastError;
  let lastResponse = '';
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const response = await ask(system, { ...input, correction: lastError?.message });
      lastResponse = response;
      const parsed = parseJson(response);
      const normalized = normalizeToUnitIds(parsed, batch);
      if (Array.isArray(normalized.lines)) normalized.lines = normalized.lines.map(line => ({ ...line, zh: typeof line.zh === 'string' ? stripSubtitleDirections(line.zh) : line.zh }));
      const validated = validateDubTranslation(normalized, unitCues);
      const rawLines = Array.isArray(parsed?.lines) ? parsed.lines : Array.isArray(parsed) ? parsed : [];
      const extraTerms = Array.isArray(parsed?.terms) ? parsed.terms : [];
      const expanded = [];
      for (const line of expandTranslatedUnits(validated, rawLines, batch, extraTerms)) {
        const fitted = await fitBudget(line, askOnce);
        expanded.push(fitted);
        await onLines([fitted]);
      }
      await cacheSet(groupKey, expanded);
      return expanded;
    } catch (error) {
      signal.throwIfAborted();
      if (error.requestFailure) {
        if (/\b(401|403)\b/.test(error.message)) throw error;
        const failed = batch.map(c => failedTranslation(c, 'translation-request-failed'));
        await onLines(failed); return failed;
      }
      lastError = error;
    }
  }
  if (batch.length === 1) {
    const line = failedTranslation(batch[0]);
    await onLines([line]);
    return [line];
  }
  status('正在按原句重新整理译文，保留各自音色…');
  const result = [];
  for (let n = 0; n < batch.length; n++) {
    signal.throwIfAborted();
    const unit = batch[n];
    const isolated = buildTranslationInput({
      brief: input.brief,
      glossary: input.glossary,
      history: input.history,
      current: [unitView(unit)],
      lookahead: input.lookahead,
    });
    result.push(...await translateSentenceBatch({ batch: [unit], input: isolated, ask, askOnce, cacheGet, cacheSet, translationKey, signal, status, onLines }));
  }
  return result;
}

async function runSentenceTranslation({ cues, settings, signal, status, ask, askOnce, cacheGet, cacheSet, translationKey, windowed, skipBrief, getBrief, setBrief, extraLookahead, deferUnfinished, priorLines, translationContext, onLines = () => {} }) {
  let units = await unitsForCues(cues, windowed ? undefined : askOnce);
  const deferred = deferOpenTail(units, cues, deferUnfinished);
  units = deferred.units;
  const brief = skipBrief || windowed
    ? { read: () => String(getBrief?.() || ''), job: Promise.resolve() }
    : startBriefJob({ cues, askOnce, getBrief, setBrief, windowed });
  const glossary = translationContext || createInterpretContext({ maxSentences: 12, maxChars: 3000 });
  if (!translationContext) for (const line of priorLines || []) glossary.commit(line.src, line.zh, line.terms || []);
  const publish = async incoming => {
    for (const line of incoming) if (line.translationStatus !== 'failed') glossary.commit(line.src, line.zh, line.terms);
    await onLines(incoming);
  };
  const batches = [];
  for (let i = 0; i < units.length; i += 15) batches.push(units.slice(i, i + 15));
  const lines = [];
  for (let i = 0; i < batches.length; i++) {
    signal.throwIfAborted();
    status(`正在生成中文口播稿 ${i + 1}/${Math.max(1, batches.length)}…`);
    const batch = batches[i];
    const upcoming = [...batches.slice(i + 1).flat(), ...(extraLookahead || [])];
    const lookahead = upcoming.slice(0, 4).map(unit => ({ id: unit.id, src: unit.src }));
    const input = buildTranslationInput({
      brief: brief.read(),
      glossary: glossary.terms(),
      history: glossary.snapshot(),
      current: batch.map(unitView),
      lookahead,
    });
    const translated = await translateSentenceBatch({ batch, input, ask, askOnce: windowed ? undefined : askOnce, cacheGet, cacheSet, translationKey, signal, status, onLines: publish });
    lines.push(...translated);
  }
  if (!windowed) await brief.job;
  const polished = !windowed && ['full', 'buffered'].includes(settings?.tts?.preparationMode) ? await polishChapters(lines, ask) : lines;
  return { lines: polished, context: brief.read(), deferredCues: deferred.deferredCues };
}

export async function prepareDubPlan({ source, settings, signal, status = () => {}, recoveryStatus = status,
  transcribe = transcribeInterpretSlice, chat = completeChat, cacheGet = readDubCache, cacheSet = writeDubCache, incrementalContext, sourceOffset = 0,
  prefixCues, priorLines, deferUnfinished = false, extraLookahead, windowed = false, skipBrief = false, getBrief, setBrief, translationContext, onLines = () => {}, onMetric = () => {}, hedgeMs }) {
  if (!windowed) status('正在分析说话人、停顿与音乐，画面保持暂停…');
  const analysis = await source.analyze();
  const spans = Number.isFinite(analysis?.duration) && analysis.duration > 0
    ? reconcileAnalysisDuration(analysis, source.duration)
    : validateAnalysis(analysis, source.duration);
  const sourceKey = analysis.fingerprint || await dubKey({ analysis, url: source.url });
  const subtitles = source.subtitles?.map((c, n) => ({ ...c, src: stripSubtitleDirections(c.src || c.text), ...subtitleSpeaker(c, spans, n) })).filter(c => c.src);
  const hasSubtitles = Boolean(source.subtitles?.length);
  const hasCrossSubtitles = Boolean(subtitles?.some(c => c.crossSpeaker));
  const hasCleanSubtitles = Boolean(subtitles?.some(c => !c.crossSpeaker));
  const asrReady = isAsrReady(settings.asr);
  const useSubtitles = hasSubtitles && (!hasCrossSubtitles || !asrReady);
  const splitMixedSubtitles = hasSubtitles && hasCrossSubtitles && hasCleanSubtitles && asrReady;
  const recognitionKey = await dubKey({ sourceKey, spans, subtitles, analysisVersion: analysis.version, asr: modelIdentity(interpretAsr(settings.asr)), version: 7 });
  let incompleteRecognition = false;
  let cues = await cacheGet(recognitionKey);
  if (!cues) {
    const toSubtitleCue = (c, n) => ({
      id: c.id || `sub:${n}`,
      start: Math.max(0, Number(c.start) || 0),
      end: Math.max(Number(c.start) || 0, Math.min(source.duration, Number(c.end) || 0)),
      src: stripTimeline(c.src || c.text || ''),
      // When a mixed caption stays as subtitle, keep the dominant speaker's solo spans for timbre.
      speaker: c.crossSpeaker && c.dominantSpeaker ? c.dominantSpeaker : c.speaker,
      overlap: c.crossSpeaker && c.dominantSpeaker ? true : c.overlap,
      timingQuality: 'segment'
    });
    const transcribeWindow = async (window, idPrefix, { markIncomplete = true } = {}) => {
      const span = window.end - window.start;
      if (!(span >= MIN_ASR_WINDOW_SECONDS)) {
        if (window.kind === 'speech') logEmptyAsrSpan(window.start, window.end, { skipped: true });
        return [];
      }
      const key = await dubKey({ recognitionKey, start: window.start, end: window.end });
      let segments = await cacheGet(key);
      if (!segments) {
        const slice = await source.slice(window.start, span);
        if (!slice) throw new Error('原音轨切片缺失');
        let missed = false, silent = false;
        segments = await transcribe(interpretAsr(settings.asr), slice, {
          signal,
          onSilent: () => { silent = true; },
          onUnrecognized: range => {
            missed = true;
            if (markIncomplete) {
              incompleteRecognition = true;
              logEmptyAsrSpan(window.start + (Number(range?.start) || 0), window.start + (Number(range?.end) || 0));
              recoveryStatus(`无法确认 ${(sourceOffset + window.start + range.start).toFixed(1)}–${(sourceOffset + window.start + range.end).toFixed(1)} 秒的人声，已跳过并继续处理后续内容。`);
            }
          },
        });
        signal.throwIfAborted();
        if (!missed && !silent && !segments.length && window.kind === 'speech' && span >= MIN_ASR_WARN_SECONDS) {
          missed = true;
          logEmptyAsrSpan(window.start, window.end);
          if (markIncomplete) {
            incompleteRecognition = true;
            recoveryStatus(`检测到 ${(sourceOffset + window.start).toFixed(1)}–${(sourceOffset + window.end).toFixed(1)} 秒的人声但未识别到文字，已跳过并继续处理后续内容。`);
          }
        }
        if (!missed) await cacheSet(key, segments);
      }
      return segments.map((s, n) => {
        const start = window.start + Math.max(0, Math.min(span, Number(s.start) || 0));
        const end = window.start + Math.max(0, Math.min(span, Number.isFinite(s.end) ? s.end : Number(segments[n + 1]?.start) || span));
        return {
          id: `${idPrefix}:${n}`, start, end: Math.max(start, end),
          src: stripTimeline(stripSubtitleDirections(s.text)),
          speaker: window.speaker || (s.speaker ? `asr:${idPrefix}:${s.speaker}` : `unassigned:${idPrefix}:${n}`),
          overlap: window.overlap,
          timingQuality: Number.isFinite(s.end) ? 'segment' : 'estimated',
        };
      }).filter(c => c.src && c.end > c.start);
    };
    const windows = recognitionWindows(spans);
    if (useSubtitles) {
      cues = subtitles.map(toSubtitleCue).filter(c => hasSpeech(c.src) && c.end > c.start);
      if (!incompleteRecognition) await cacheSet(recognitionKey, cues);
    } else if (splitMixedSubtitles) {
      status('部分字幕跨越说话人，正在按原声局部拆分以保留各自音色…');
      const expanded = [];
      for (let n = 0; n < subtitles.length; n++) {
        signal.throwIfAborted();
        const c = subtitles[n];
        const fallbackCue = toSubtitleCue(c, n);
        if (!hasSpeech(fallbackCue.src) || !(fallbackCue.end > fallbackCue.start)) continue;
        if (!c.crossSpeaker) { expanded.push(fallbackCue); continue; }
        const cueSpans = sliceWindowSpans(spans, fallbackCue.start, fallbackCue.end).map(s => ({
          ...s, start: fallbackCue.start + s.start, end: fallbackCue.start + s.end,
        }));
        const cueWindows = recognitionWindows(cueSpans).filter(w => w.end - w.start >= MIN_ASR_WINDOW_SECONDS);
        let splitCues = [];
        try {
          for (let w = 0; w < cueWindows.length; w++) {
            signal.throwIfAborted();
            splitCues.push(...await transcribeWindow(cueWindows[w], `subsplit:${n}:${w}`, { markIncomplete: false }));
          }
        } catch (err) {
          signal.throwIfAborted();
          if (/\b(401|403)\b/.test(err?.message || '')) throw err;
          splitCues = [];
        }
        expanded.push(...(splitCues.length ? splitCues : [fallbackCue]));
      }
      cues = expanded.sort((a, b) => a.start - b.start || a.end - b.end);
      if (!incompleteRecognition) await cacheSet(recognitionKey, cues);
    } else {
      if (!asrReady) {
        const missing = recognitionWindows(spans).map((span, i) => failedTranslation({ ...span, id: `gap:${i}`, src: '', speaker: span.speaker }, 'missing-subtitles-and-asr'));
        await onLines(missing);
        return { lines: missing, cues: [], context: '', incompleteTranslation: true, spans, sourceKey, background: analysis.background };
      }
      if (subtitles?.length) {
        status('字幕跨越说话人，正在按原声重新分句以保留各自音色…');
      }
      const results = new Array(windows.length);
      let next = 0;
      await Promise.all(Array.from({ length: Math.min(2, windows.length) }, async () => {
        while (next < windows.length) {
          const i = next++, window = windows[i];
          signal.throwIfAborted();
          status(`正在转写完整原稿 ${i + 1}/${windows.length}，画面保持暂停…`);
          results[i] = await transcribeWindow(window, String(i));
        }
      }));
      cues = results.flat();
      if (!incompleteRecognition) await cacheSet(recognitionKey, cues);
    }
  }
  const model = resolveModel(settings, 'text');
  const mode = dubContextMode(settings);
  if (mode === 'sentence' && Array.isArray(prefixCues) && prefixCues.length) {
    const prefixIds = new Set(prefixCues.map(cue => cue.id));
    cues = [...prefixCues, ...cues].filter(cue => cue?.src && cue.end > cue.start).sort((a, b) => a.start - b.start || a.end - b.end);
    // ASR speaker ids restart in every window. An unfinished tail is the same utterance as the next words when the gap is still inside the merge limit.
    const fresh = cues.filter(cue => !prefixIds.has(cue.id));
    const carried = cues.filter(cue => prefixIds.has(cue.id));
    const next = fresh[0];
    const tail = carried.at(-1);
    if (next && tail && !tail.overlap && !next.overlap && next.start - tail.end <= SENTENCE_MERGE_OPTIONS.maxGap + 1e-6 && isLocalSpeaker(tail.speaker)) {
      const previous = tail.speaker;
      for (const cue of carried) if (cue.speaker === previous) cue.speaker = next.speaker;
    }
  }
  const translationKey = await dubKey({
    recognitionKey, cues, model: modelIdentity(model),
    incrementalContext: mode === 'cue' ? incrementalContext : undefined,
    contextMode: mode,
    prior: mode === 'sentence' ? (priorLines || []).slice(-12).map(line => [line.src, line.zh]) : undefined,
    version: INTERPRET_VERSION,
    windowed, deferUnfinished, brief: getBrief?.() || '', glossary: translationContext?.terms() || [],
  });
  const cached = await cacheGet(translationKey);
  if (cached) status('已复用缓存的中文口播稿…');
  if (cached) {
    for (const line of cached.lines) translationContext?.commit(line.src, line.zh, line.terms || []);
    await onLines(cached.lines);
    return { ...cached, incompleteRecognition, spans, sourceKey, background: analysis.background, diarized: !windowed && diarizedHorizon(spans) > 0 };
  }
  if (!cues.length) return { lines: [], cues, context: '', deferredCues: [], incompleteRecognition, spans, sourceKey, background: analysis.background };
  let requestDeadline, requests = 0;
  const ask = async (system, input, maxTokens = 5000) => {
    signal.throwIfAborted();
    // A failed window is delivered as original audio, so the budget must cover
    // a normal slow LLM response (two attempts), not only the fast path.
    if (!requestDeadline || !windowed) requestDeadline = Date.now() + 90000;
    const remaining = requestDeadline - Date.now();
    // Real-service runs also see slow replies beyond 30 s. Give both playback
    // modes 45 s per attempt instead of discarding a still-running translation
    // at 30 s, while retaining a bounded retry count.
    if (remaining < 8000 || ++requests > (windowed ? 12 : Infinity)) throw Object.assign(new Error('翻译预算耗尽'), { requestFailure: true });
    const began = Date.now();
    const send = s => chat(model, {
      messages: [{ role: 'system', content: system }, { role: 'user', content: JSON.stringify(input) }],
      signal: s, temperature: .1, maxTokens, rejectTruncated: true, lowLatency: true,
    });
    return retryInterpretRequest(s => windowed
      ? hedgeInterpretRequest(send, { signal: s, delayMs: hedgeMs ?? hedgeDelayMs(), onHedge: () => onMetric({ stage: 'translation-hedge', sourceOffset }) })
      : send(s), { signal, stage: '文本模型：口播翻译', trace: { sourceOffset }, attempts: 2, timeoutMs: Math.min(remaining - 500, 45000),
      onRetry: ({ error }) => recoveryStatus(/timeout|超时/i.test(`${error?.name} ${error?.message}`)
        ? '翻译响应较慢，正在重试当前段，已完成内容保留…'
        : '翻译连接暂时中断，正在重试当前段，已完成内容保留…') }).catch(error => {
        signal.throwIfAborted();
        recoveryStatus(`文本模型翻译失败：${error.message}`);
        error.requestFailure = true;
        throw error;
      })
      .then(out => { recentTranslationMs.push(Date.now() - began); if (recentTranslationMs.length > 8) recentTranslationMs.shift(); return out; })
      .finally(() => onMetric({ stage: 'translation', durationMs: Date.now() - began, sourceOffset }));
  };
  let repairRemaining = windowed ? 2500 : 20000;
  const askOnce = async (system, input, maxTokens = 1200) => {
    const began = Date.now();
    if (repairRemaining <= 0) return '';
    try {
      signal.throwIfAborted();
      return await withInterpretDeadline(requestSignal => chat(model, {
        messages: [{ role: 'system', content: system }, { role: 'user', content: JSON.stringify(input) }],
        signal: requestSignal, temperature: .1, maxTokens, rejectTruncated: true, lowLatency: true,
      }), signal, repairRemaining, { stage: '文本模型：译文修复', trace: { sourceOffset } });
    } catch (error) {
      if (signal.aborted || error?.name === 'AbortError') throw error;
      return '';
    } finally { repairRemaining -= Date.now() - began; onMetric({ stage: 'text-repair', durationMs: Date.now() - began, sourceOffset }); }
  };
  if (mode === 'sentence') {
    const sentence = await runSentenceTranslation({
      cues, settings, signal, status, ask, askOnce, cacheGet, cacheSet, translationKey,
      windowed, skipBrief, getBrief, setBrief, extraLookahead, deferUnfinished, priorLines, translationContext, onLines,
    });
    const result = { lines: sentence.lines, cues, context: sentence.context, deferredCues: sentence.deferredCues, incompleteTranslation: sentence.lines.some(l => l.translationStatus === 'failed') };
    if (!result.incompleteTranslation) await cacheSet(translationKey, result);
    return { ...result, incompleteRecognition, spans, sourceKey, background: analysis.background, diarized: !windowed && diarizedHorizon(spans) > 0 };
  }
  const batches = translationBatches(cues);
  status('正在阅读全文并统一人物、术语与指代…');
  let summaries = [];
  for (const batch of incrementalContext === undefined ? batches : []) {
    summaries.push(await ask('请为后续忠实翻译整理本段主题、人物指代、术语及数字条件。只输出简洁的上下文笔记，不超过500字，不创作内容。', batch, 1200));
  }
  // Hierarchical reduction bounds long-video context without throwing away chapters.
  while (summaries.join('\n').length > 10000) {
    const reduced = [];
    for (let i = 0; i < summaries.length; i += 8) reduced.push(await ask('合并这些按源顺序排列的上下文笔记，保留主题、指代及术语。用不超过800字输出。', summaries.slice(i, i + 8), 1800));
    if (reduced.join('\n').length >= summaries.join('\n').length) throw new Error('全文上下文压缩失败，请重试');
    summaries = reduced;
  }
  const context = incrementalContext ?? summaries.join('\n');
  const lines = [];
  for (const [i, batch] of batches.entries()) {
    signal.throwIfAborted();
    status(`正在生成中文口播稿 ${i + 1}/${batches.length}…`);
    const key = await dubKey({ translationKey, batch });
    let translated = await cacheGet(key);
    if (!translated) {
      const system = '你是一名专业视频演说同传与配音译者。将当前对话/演讲忠实改写为自然流畅、富有表现力的简体中文口播稿。' +
        '核心要求：\n' +
        '1. 口播化表达：遵循中文口语习惯，短句为主，生动地道，彻底去除生硬的字对字欧化翻译腔。\n' +
        '2. 节奏与字数自适应：中文正常发音速度约为每秒 3.5 到 4 字。请参考每句原声的时长，将中文译文字数控制在合理区间内，确保后续配音节奏契合画面，不赶不拖。\n' +
        '3. 忠实严谨：保留原意、逻辑、数字与事实，不做主观摘要或添油加醋。\n' +
        '只输出实际对白，不要添加或朗读“（微笑）”“（叹气）”等舞台动作提示。\n' +
        '4. 格式约束：上下文仅供理解，不得重复翻译。每条原文id必须按顺序恰好出现一次，单独输出一条中文，ids数组只能含该条的一个id，禁止跨句合并。' +
        '译文若需引用请使用中文书名号《》或中文双引号“”，切勿在字符串中包含未转义的半角双引号。' +
        '返回JSON {"lines":[{"ids":["原文id"],"zh":"中文口播稿"}]}，只翻译current中的内容。';
      const translateGroup = async (current, before, after) => {
        const groupKey = await dubKey({ translationKey, current, before, after, recovery: 1 });
        const saved = await cacheGet(groupKey);
        if (saved) return saved;
        let lastError;
        let lastResponse = '';
        for (let attempt = 0; attempt < 2; attempt++) {
          // Service/authentication errors are not formatting errors: never fan them out.
          try {
            const response = await ask(system, { context, before, current, after, correction: lastError?.message });
            lastResponse = response;
            const parsed = parseJson(response);
            if (Array.isArray(parsed?.lines)) parsed.lines = parsed.lines.map(l => ({ ...l, zh: typeof l.zh === 'string' ? stripSubtitleDirections(l.zh) : l.zh }));
            let result;
            try { result = attachCueCaptionSources(validateDubTranslation(parsed, current), current); } catch (error) {
              // Models often stop early on long batches. Keep the verified leading
              // lines and translate only the remainder instead of one cue at a time.
              const head = validatedPrefix(parsed, current);
              if (!head) throw error;
              const tail = await translateGroup(current.slice(head.count), [...(before || []), ...current.slice(0, head.count)].slice(-2), after);
              return [...attachCueCaptionSources(head.lines, current.slice(0, head.count)), ...tail];
            }
            await cacheSet(groupKey, result);
            return result;
          } catch (error) {
            signal.throwIfAborted();
            if (error.requestFailure) {
              if (/\b(401|403)\b/.test(error.message)) throw error;
              return current.map(c => failedTranslation(c, 'translation-request-failed'));
            }
            lastError = error;
          }
        }
        if (current.length === 1) return [failedTranslation(current[0])];
        status('正在按原句重新整理译文，保留各自音色…');
        const result = [];
        // A malformed merge cannot be split by guessing which Chinese words belong to whom.
        // Re-translate each original cue with its neighboring context and immutable timing.
        for (let n = 0; n < current.length; n++) {
          signal.throwIfAborted();
          result.push(...await translateGroup([current[n]], [...(before || []), ...current.slice(0, n)].slice(-2), [...current.slice(n + 1), ...(after || [])].slice(0, 2)));
        }
        return result;
      };
      translated = await translateGroup(batch, batches[i - 1]?.slice(-2), batches[i + 1]?.slice(0, 2));
      if (!translated.some(l => l.translationStatus === 'failed')) await cacheSet(key, translated);
    }
    lines.push(...translated);
    await onLines(translated);
  }
  const result = { lines, cues, context, incompleteTranslation: lines.some(l => l.translationStatus === 'failed') };
  if (!result.incompleteTranslation) await cacheSet(translationKey, result);
  return { ...result, incompleteRecognition, spans, sourceKey, background: analysis.background, diarized: !windowed && diarizedHorizon(spans) > 0 };
}

const PRUNE_DUB_CACHE_INTERVAL_MS = 15 * 60 * 1000;
let lastPruneDubCacheAt = 0;

function maybePruneDubCache() {
  const now = Date.now();
  if (lastPruneDubCacheAt > 0 && now - lastPruneDubCacheAt < PRUNE_DUB_CACHE_INTERVAL_MS) return;
  lastPruneDubCacheAt = now;
  void pruneDubCache();
}

function parseWavDurationFromBuffer(buffer, totalBytes) {
  if (!buffer || buffer.byteLength < 44) return null;
  const bytes = new Uint8Array(buffer);
  if (
    bytes[0] !== 0x52 || bytes[1] !== 0x49 || bytes[2] !== 0x46 || bytes[3] !== 0x46 ||
    bytes[8] !== 0x57 || bytes[9] !== 0x41 || bytes[10] !== 0x56 || bytes[11] !== 0x45
  ) return null;
  const view = new DataView(buffer);
  let byteRate = 0;
  let fmtFound = false;
  let dataSize = -1;
  let dataOffset = -1;
  let offset = 12;
  while (offset + 8 <= buffer.byteLength) {
    const id0 = bytes[offset], id1 = bytes[offset + 1], id2 = bytes[offset + 2], id3 = bytes[offset + 3];
    const size = view.getUint32(offset + 4, true);
    const bodyStart = offset + 8;
    if (id0 === 0x66 && id1 === 0x6d && id2 === 0x74 && id3 === 0x20) {
      if (size < 16 || bodyStart + 16 > buffer.byteLength) return null;
      const audioFormat = view.getUint16(bodyStart, true);
      const channels = view.getUint16(bodyStart + 2, true);
      const sampleRate = view.getUint32(bodyStart + 4, true);
      const headerByteRate = view.getUint32(bodyStart + 8, true);
      const bitsPerSample = view.getUint16(bodyStart + 14, true);
      if ((audioFormat !== 1 && audioFormat !== 3) || !channels || !sampleRate || !bitsPerSample || (bitsPerSample % 8 !== 0)) {
        return null;
      }
      const computedByteRate = sampleRate * channels * (bitsPerSample / 8);
      if (!(computedByteRate > 0) || (headerByteRate > 0 && headerByteRate !== computedByteRate)) return null;
      byteRate = headerByteRate || computedByteRate;
      fmtFound = true;
    } else if (id0 === 0x64 && id1 === 0x61 && id2 === 0x74 && id3 === 0x61) {
      dataOffset = bodyStart;
      dataSize = size;
    }
    if (fmtFound && dataSize >= 0) break;
    const next = bodyStart + size + (size & 1);
    if (next <= offset) return null;
    offset = next;
  }
  if (!fmtFound || dataSize <= 0 || dataOffset < 0) return null;
  if (dataSize === 0xffffffff || dataOffset + dataSize > totalBytes) return null;
  const duration = dataSize / byteRate;
  return Number.isFinite(duration) && duration > 0 ? duration : null;
}

export async function audioDuration(blob, options = {}) {
  if (blob && typeof blob.slice === 'function' && typeof blob.size === 'number' && blob.size >= 44) {
    try {
      const headSize = Math.min(blob.size, 4096);
      const headBuf = await blob.slice(0, headSize).arrayBuffer();
      const fast = parseWavDurationFromBuffer(headBuf, blob.size);
      if (fast != null) return fast;
      const headBytes = new Uint8Array(headBuf);
      if (
        headSize < blob.size &&
        headBytes[0] === 0x52 && headBytes[1] === 0x49 && headBytes[2] === 0x46 && headBytes[3] === 0x46 &&
        headBytes[8] === 0x57 && headBytes[9] === 0x41 && headBytes[10] === 0x56 && headBytes[11] === 0x45
      ) {
        const fullFast = parseWavDurationFromBuffer(await blob.arrayBuffer(), blob.size);
        if (fullFast != null) return fullFast;
      }
    } catch { /* fall back to AudioContext */ }
  }
  const externalCtx = options?.decodeCtx || (typeof options?.getDecodeContext === 'function' ? options.getDecodeContext() : null);
  if (externalCtx) {
    return (await externalCtx.decodeAudioData(await blob.arrayBuffer())).duration;
  }
  const AC = globalThis.AudioContext || globalThis.webkitAudioContext;
  const context = new AC();
  try { return (await context.decodeAudioData(await blob.arrayBuffer())).duration; }
  finally { await context.close(); }
}

/** All expensive work is cached independently from playback and seeking. */
export async function runPlannedInterpret(opts) {
  const { tabId, settings } = opts;
  const ttsOn = isTtsReady(settings?.tts);
  const startedAt = Date.now();
  let firstPlay = false;
  let manuallyMuted = false;
  const controller = new AbortController(), signal = controller.signal;
  const recordManualMute = () => {
    if (!ttsOn && typeof opts.wantOriginalAudio === 'function' && !opts.wantOriginalAudio()) {
      manuallyMuted = true;
    }
  };
  const stop = () => {
    recordManualMute();
    controller.abort();
  };
  opts.signal?.addEventListener('abort', stop, { once: true });
  if (opts.signal?.aborted) stop();
  const video = opts.video || ((cmd, arg) => injectVideo(tabId, cmd, arg));
  const emit = event => { if (!signal.aborted) { try { opts.onEvent?.({ mode: 'audio', ...event }); } catch { /* UI callback */ } } };
  let stageHint = '';
  let lastWaitText = '';
  const status = message => {
    if (stageHint === message) return;
    stageHint = message || '';
    lastWaitText = '';
    emit({ type: 'status', message, hint: message });
  };
  const showWait = message => {
    const stage = stageHint && !stageHint.startsWith('画面已暂停') ? stageHint : '';
    const text = stage ? `${stage} ${message}` : message;
    if (lastWaitText === text) return;
    lastWaitText = text;
    emit({ type: 'status', message: text, hint: text });
  };
  let runDecodeCtx = null;
  let runDecodeCtor = null;
  const getDecodeContext = () => {
    const AC = globalThis.AudioContext || globalThis.webkitAudioContext;
    if (!AC) return null;
    if (runDecodeCtx && (runDecodeCtor !== AC || runDecodeCtx.state === 'closed')) {
      const stale = runDecodeCtx;
      runDecodeCtx = null;
      runDecodeCtor = null;
      try { stale.close?.()?.catch?.(() => {}); } catch {}
    }
    if (!runDecodeCtx) {
      runDecodeCtx = new AC();
      runDecodeCtor = AC;
    }
    return runDecodeCtx;
  };
  const closeDecodeContext = async () => {
    const ctx = runDecodeCtx;
    runDecodeCtx = null;
    runDecodeCtor = null;
    if (ctx) {
      try { await ctx.close?.(); } catch {}
    }
  };
  const measureAudioDuration = opts.audioDuration || (blob => audioDuration(blob, { getDecodeContext }));
  const extractVoiceRef = opts.voiceRef || (blob => voiceRefFromBlob(blob, { getDecodeContext }));
  const videoId = opts.sourceUrl ? videoIdentity(opts.sourceUrl) : null;
  const videoCache = await createVideoDubCache(videoId);
  const cacheGet = opts.cacheGet || videoCache.get, cacheSet = opts.cacheSet || videoCache.set;
  let saveProgress;
  let reused = 0, generated = 0, fullyPrepared = false;
  const isStreamMode = Boolean(opts.streamPlayback || opts.streamMode);
  const audioOnly = opts.audioOnly === true;
  let source, held = false, muted = false, active = null, activeUrl = null;
  let background = null, backgroundUrl = null, backgroundStart = 0;
  let production = Promise.resolve(), planning = Promise.resolve(), resplitJob = Promise.resolve(), productionError, watching = false;
  const completed = new Set(), ready = new Map();
  let revision, currentIndex = 0, shown = null;
  let playbackFrom, failed = false;
  let playhead = Number(opts.startAt) || 0;
  let currentPlaybackRate = 1;
  let productionFailure = null;
  const streamPlayer = isStreamMode ? (opts.streamPlayer || new StreamingAudioPlayer({
    gapMs: Number(settings?.tts?.gapMs) || 0,
    playbackRate: Number(settings?.tts?.playbackRate) || 1.0,
    volume: Number.isFinite(Number(opts.volume)) ? Math.max(0, Math.min(1, Number(opts.volume))) : 1.0,
    audioDuration: measureAudioDuration,
    AudioContextClass: opts.AudioContextClass,
    createAudioElement: opts.createAudioElement || (opts.createAudio ? (() => opts.createAudio()) : undefined),
    signal,
    onItemStart: (item) => {
      shown = item.id;
      completed.add(item.id);
      emit({ type: 'line', ...item, blob: undefined });
    },
    onBuffering: (isBuffering) => {
      emit({
        type: 'status',
        message: isBuffering ? '等待后续译文缓冲…' : '正在流畅播报…',
        hint: isBuffering ? '正在后台合成下一句' : '',
        isBuffering,
      });
    },
    onQueueUpdate: (stats) => {
      emit({ type: 'stream_stats', stats });
    },
  })) : null;
  if (streamPlayer) opts.onStreamPlayer?.(streamPlayer);
  let plan, preparing = true, preparationMonitor = Promise.resolve();
  let archiveJob = null;
  let archiveGeneration = 0;
  let reusedArchiveAt;
  let configuredKey = 'none';
  const archiveLinesReused = new WeakSet();
  async function archiveCompletedAudio(gen = archiveGeneration) {
    const superseded = () => Boolean(opts.signal?.aborted || gen !== archiveGeneration);
    try {
      const snapshot = [...plan.lines];
      if (!ttsOn) {
        if (!superseded() && fullyPrepared && !plan.incompleteRecognition && !plan.incompleteTranslation && videoId && snapshot.length > 0) {
          const archive = await saveFullMediaArchive({
            videoId,
            title: opts.title || '视频同传',
            url: opts.sourceUrl,
            duration: source?.duration || 0,
            lines: snapshot,
            cues: linesToCaptions(snapshot).cues,
            timelineMode: 'subtitle-only',
            processingVersion: dubArchiveVersion(settings.asr),
            complete: true,
          });
          if (!superseded()) opts.onEvent?.({ type: 'archive_saved', mode: 'subtitle', archive });
        }
        return;
      }
      const dubbedSegments = [];
      for (const line of snapshot) {
        const item = ready.get(line.id);
        if (item?.blob) {
          dubbedSegments.push({
            id: line.id,
            start: line.start,
            end: item.slotEnd || line.end,
            zh: line.zh,
            src: line.src,
            speaker: line.speaker,
            blob: item.blob,
          });
        }
      }
      if (!superseded() && fullyPrepared && !plan.incompleteRecognition && !plan.incompleteTranslation && !plan.incompleteAudio && videoId && dubbedSegments.length > 0 && dubbedSegments.length === plan.lines.length) {
        if (snapshot.every(line => archiveLinesReused.has(line))) {
          const existing = await loadFullMediaArchive(videoId);
          if (superseded()) return;
          const sameTimeline = existing?.timelineMode === 'compact-mapped' && existing.createdAt === reusedArchiveAt
            && existing.duration === source.duration && existing.lines.length === snapshot.length && existing.lines.every((line, i) => {
              const current = snapshot[i];
              return line.id === current.id && line.zh === current.zh && line.src === current.src && line.speaker === current.speaker
                && line.start === current.start && line.end === current.end;
            });
          if (sameTimeline && fullyPrepared && snapshot.length === plan.lines.length && snapshot.every((line, i) => line === plan.lines[i])) {
            if (!superseded()) opts.onEvent?.({ type: 'archive_saved', mode: 'audio', archive: existing });
            return;
          }
        }
        opts.onEvent?.({ type: 'status', message: '整段配音已生成，正在拼接并保存完整音频…' });
        const compactAudio = await composeCompactDubTrack(dubbedSegments, { sampleRate: 24000, gapMs: 250 });
        opts.signal?.throwIfAborted();
        if (superseded() || !fullyPrepared || snapshot.some((line, i) => line !== plan.lines[i]) || snapshot.length !== plan.lines.length) return;
        const archiveLines = snapshot.map(line => {
          const { fallbackVoice: _staleFallback, ...cleanLine } = line;
          return ready.get(line.id)?.fallbackVoice ? { ...cleanLine, fallbackVoice: true } : cleanLine;
        });
        const archive = await saveFullMediaArchive({
          videoId,
          title: opts.title || '视频同传',
          url: opts.sourceUrl,
          duration: source?.duration || 0,
          compactDuration: compactAudio.duration,
          lines: archiveLines,
          hasFallbackVoice: archiveLines.some(l => Boolean(l.fallbackVoice)),
          cues: linesToCaptions(snapshot).cues,
          compactCues: compactAudio.cues,
          compactAudioBlob: compactAudio.blob,
          timelineMode: 'compact-mapped',
          processingVersion: dubArchiveVersion(settings.asr),
          ttsIdentity: ttsAudioIdentity(settings.tts),
          configuredVoiceKey: configuredKey ?? '',
          complete: true,
        });
        if (superseded()) return;
        await clearVideoDubAudioCache(videoId);
        if (!superseded()) opts.onEvent?.({ type: 'archive_saved', mode: 'audio', archive });
      }
    } catch (error) {
      if (!superseded()) opts.onEvent?.({ type: 'warn', message: '完整音频拼接或保存失败：' + error.message });
    }
  }
  let emittedDubComplete = false;
  const read = async () => { const s = await video('state'); if (!s?.ok) throw new Error('播放器已关闭'); return s; };
  const hold = async currentState => {
    if (isStreamMode) {
      try {
        const state = currentState || await read();
        if (!state.paused) {
          await video('control', { action: 'pause', system: true });
          held = true;
          return true;
        }
      } catch {}
      held = true;
      return false;
    }
    const state = currentState || await read();
    let changed = false;
    if (!state.paused) {
      await video('control', { action: 'pause', system: true });
      if (!(await read()).paused) throw new Error('无法暂停画面，已停止配音。');
      changed = true;
    }
    held = true;
    return changed;
  };
  const resume = async () => {
    if (isStreamMode) {
      held = false;
      return false;
    }
    if (!held || signal.aborted) return false;
    const s = await read();
    if (s.userPaused) return false;
    const result = await video('control', { action: 'play', system: true });
    if (!result?.ok || result.paused) throw new Error('无法恢复视频播放');
    held = false;
    return true;
  };
  const speaker = async (original, currentState) => {
    if (muted === !original) {
      if (currentState && typeof currentState.silenced === 'boolean') {
        if (currentState.silenced === !original) return;
      } else {
        // The panel or host player may have changed the actual gate since last tick.
        const actual = await read();
        if (actual.silenced === undefined || actual.silenced === !original) return;
      }
    }
    const result = await video(original ? 'restore' : 'silence', { fadeSeconds: original ? .08 : 0 });
    if (!result?.ok) throw new Error('无法切换原声');
    muted = !original;
  };
  const wantOriginalAudio = () => (typeof opts.wantOriginalAudio === 'function'
    ? Boolean(opts.wantOriginalAudio())
    : !ttsOn);
  const clearBackground = () => {
    if (background) {
      background.pause();
      background.onended = background.onerror = null;
      background.src = '';
      background = null;
    }
    if (backgroundUrl) {
      const u = backgroundUrl;
      setTimeout(() => { try { URL.revokeObjectURL(u); } catch {} }, 2000);
      backgroundUrl = null;
    }
  };
  const clearAudio = (includeBackground = true) => {
    if (includeBackground) clearBackground();
    if (active) {
      active.pause();
      active.onended = active.onerror = null;
      active.src = '';
      active = null;
    }
    if (activeUrl) {
      const u = activeUrl;
      setTimeout(() => { try { URL.revokeObjectURL(u); } catch {} }, 2000);
      activeUrl = null;
    }
  };
  try {
    signal.throwIfAborted();
    await video('pick', { fresh: true });
    if (!audioOnly) {
      await video('watch', { initiallyPlaying: true }); watching = true;
    }
    if (!isStreamMode && !audioOnly) {
      await hold();
      preparationMonitor = (async () => {
        while (preparing && !signal.aborted) {
          const s = await read();
          if (!s.paused) await hold(s);
          await sleep(100);
        }
      })().catch(error => { productionError = error; controller.abort(); });
    }
    const media = await video('media');
    source = await (opts.openSource || openInterpretSource)({ ...interpretSourceUrls({ pageUrl: opts.sourceUrl, mediaSrc: media?.src, audioSrc: media?.audioSrc }), signal, onProgress: p => status(p.hint) });
    emit({ type: 'metric', stage: 'source-ready', durationMs: Date.now() - startedAt });
    if (media?.duration > 0 && Math.abs(source.duration - media.duration) > 3) throw new Error('音轨与播放器时长不一致');
    const hasSubtitles = Boolean(source.subtitles?.length);
    if (!hasSubtitles && !isAsrReady(settings.asr)) throw new Error('当前视频未检测到字幕，请先配置语音识别（ASR）。');
    if (hasSubtitles) status('检测到视频字幕，正在使用字幕优先极速起播（免 ASR）…');
    const savedPlanKey = await dubKey({ videoId: videoIdentity(opts.sourceUrl), duration: source.duration,
      subtitles: source.subtitles, text: modelIdentity(resolveModel(settings, 'text')),
      asr: modelIdentity(interpretAsr(settings.asr)), contextMode: dubContextMode(settings), preparationMode: settings.tts?.preparationMode, version: INTERPRET_VERSION });
    const savedPlan = opts.plan || await cacheGet(savedPlanKey);
    const realtime = !['full', 'buffered'].includes(settings.tts?.preparationMode);
    const progressive = !savedPlan && realtime;
    if (savedPlan) status('已复用完整翻译，正在读取已生成的配音…');
    const progressKey = savedPlanKey + ':progress-v1';
    const previous = progressive && opts.generateFull ? await cacheGet(progressKey) : null;
    const coverage = previous?.coverage || [];
    const coveredUntil = time => {
      let end = time;
      for (const range of coverage) if (range.start <= end + .001 && range.end > end) end = range.end;
      return end;
    };
    plan = savedPlan || (progressive ? { lines: previous?.lines || [], cues: [], spans: [], sourceKey: await dubKey({ url: opts.sourceUrl ? videoIdentity(opts.sourceUrl) : 'unknown', duration: Math.round(Number(source.duration) || 0) }), background: false }
      : await prepareDubPlan({ source, settings, signal, status, cacheGet, cacheSet, transcribe: opts.transcribe, chat: opts.chat }));
    if (progressive && opts.generateFull) {
      const PROGRESS_SAVE_INTERVAL_MS = 15000;
      let lastProgressSaveAt = 0;
      let progressDirty = false;
      saveProgress = ({ force = false } = {}) => {
        if (plan.incompleteRecognition || plan.incompleteTranslation || hasPendingResplit() || resplitAborted) return;
        if (!force) progressDirty = true;
        if (force && !progressDirty) return;
        const now = Date.now();
        if (!force && lastProgressSaveAt > 0 && now - lastProgressSaveAt < PROGRESS_SAVE_INTERVAL_MS) return;
        lastProgressSaveAt = now;
        progressDirty = false;
        return cacheSet(progressKey, { lines: [...plan.lines], coverage: [...coverage] });
      };
    }
    let analysisRevision = 0;
    let currentDiarizedHorizon = diarizedHorizon(plan.spans);
    let analysisSettled = false;
    let analysisDiarized = false;
    let diarizationFailed = false;
    let diarizationTimedOutRev = -1;
    let activeDiarizationWait = null;
    const analysisWaiters = new Set();
    const notifyAnalysis = () => {
      for (const wake of [...analysisWaiters]) wake();
    };
    const createCancelableWait = (waiterSet, ms) => {
      let settled = false;
      let timer;
      let resolvePromise;
      let rejectPromise;
      const cleanup = () => {
        clearTimeout(timer);
        waiterSet.delete(finish);
        signal.removeEventListener('abort', fail);
      };
      const finish = () => {
        if (settled) return;
        settled = true;
        cleanup();
        resolvePromise();
      };
      const fail = () => {
        if (settled) return;
        settled = true;
        cleanup();
        const reason = signal.reason;
        rejectPromise(reason instanceof Error ? reason : new DOMException('The operation was aborted.', 'AbortError'));
      };
      const promise = new Promise((resolve, reject) => {
        resolvePromise = resolve;
        rejectPromise = reject;
        if (signal.aborted) { fail(); return; }
        timer = setTimeout(finish, ms);
        waiterSet.add(finish);
        signal.addEventListener('abort', fail);
      });
      const cancel = () => {
        if (settled) return;
        settled = true;
        cleanup();
        resolvePromise();
      };
      return { promise, cancel };
    };
    const waitAnalysisOrSleep = ms => createCancelableWait(analysisWaiters, ms).promise;
    const isDiarizationDone = () => analysisSettled || analysisDiarized;
    const isTimeCoveredByDiarization = time =>
      isDiarizationDone() || (currentDiarizedHorizon > 0 && time <= currentDiarizedHorizon + 0.05);
    const isLineCoveredByDiarization = line => isTimeCoveredByDiarization(line.end);
    const waitForDiarizationAt = async targetTime => {
      if (productionFailure || isTimeCoveredByDiarization(targetTime)) return false;
      if (diarizationTimedOutRev === analysisRevision) return false;
      const startRev = analysisRevision;
      const parsedWait = opts.diarizationWaitMs != null ? Number(opts.diarizationWaitMs) : NaN;
      const configuredWait = Number.isFinite(parsedWait)
        ? Math.max(0, parsedWait)
        : ((currentDiarizedHorizon > 0 || startRev > 0) ? 60000 : 20000);
      if (configuredWait <= 0) {
        diarizationTimedOutRev = startRev;
        return false;
      }
      const now = Date.now();
      if (!activeDiarizationWait || activeDiarizationWait.revision !== startRev) {
        activeDiarizationWait = { revision: startRev, deadline: now + configuredWait };
      }
      const deadline = activeDiarizationWait.deadline;
      let waited = false;
      while (!signal.aborted) {
        if (productionFailure || isTimeCoveredByDiarization(targetTime) || analysisRevision !== startRev) return waited;
        const remaining = deadline - Date.now();
        if (remaining <= 0) {
          if (analysisRevision === startRev && !isDiarizationDone()) diarizationTimedOutRev = startRev;
          return waited;
        }
        waited = true;
        await waitAnalysisOrSleep(Math.min(remaining, 1000));
      }
      signal.throwIfAborted();
      return waited;
    };
    const resplitQueue = [];
    const activeResplitItems = new Set();
    const resplitRevisions = new WeakMap();
    const resplitWaiters = new Set();
    let resplitAborted = false;
    let flushStreamQueue = () => {};
    const notifyResplit = () => {
      for (const wake of [...resplitWaiters]) wake();
      flushStreamQueue();
    };
    const hasPendingResplit = () => resplitQueue.length > 0 || activeResplitItems.size > 0;
    const earliestResplitAfter = t => {
      let earliest = Infinity;
      for (const item of activeResplitItems) if (item.end > t && item.start < earliest) earliest = item.start;
      for (const item of resplitQueue) if (item.end > t && item.start < earliest) earliest = item.start;
      return earliest;
    };
    const waitResplitOrSleep = ms => createCancelableWait(resplitWaiters, ms).promise;
    let productionLatency = 0;
    const translationContext = createInterpretContext({ maxSentences: 12, maxChars: 3000 });
    for (const line of plan.lines.slice(-12)) translationContext.commit(line.src, line.zh);
    // Declared before analysis callbacks so a fast onUpdate cannot hit the temporal dead zone.
    const references = new Map();
    const speakerFailures = new Map();
    const inFlightProduction = new Map();
    let sharedVoice = null, sharedVoiceMeta = null, sharedVoiceSearched = false, sharedVoiceRounds = 0;
    let refEvictionEpoch = 0;
    let prefetched = null;
    const ttsConcurrency = opts.ttsConcurrency != null
      ? Math.min(4, Math.max(1, Math.round(Number(opts.ttsConcurrency) || 1)))
      : resolveTtsConcurrency(settings.tts);
    const resolveLineSpeakerFromSpans = (line, spans) => {
      if (!spans?.length || !line) return null;
      const attr = subtitleSpeaker(line, spans, 0);
      const speaker = attr.speaker && !attr.speaker.startsWith('unassigned:') ? attr.speaker : (attr.dominantSpeaker || null);
      if (!speaker) return null;
      return { speaker, overlap: Boolean(attr.overlap || attr.crossSpeaker) };
    };
    const canResplitLine = (line, spans) => {
      if (!line || !spans?.length || line.translationStatus === 'failed') return false;
      if (resplitRevisions.get(line) === analysisRevision) return false;
      if (!lineSpansMultipleSpeakers(line, spans)) return false;
      if ((Array.isArray(line.captionSources) && line.captionSources.length >= 2) || isAsrReady(settings.asr)) return true;
      return hasSubtitles && source.subtitles.filter(c => c.end > line.start + 0.05 && c.start < line.end - 0.05).length >= 2;
    };
    let refreshSpeakers = () => {};
    const applyAnalysis = analysis => {
      if (signal.aborted || !analysis) return false;
      const nextSpans = reconcileAnalysisDuration(analysis, source.duration);
      plan.spans = nextSpans;
      plan.background = Boolean(analysis.background);
      currentDiarizedHorizon = diarizedHorizon(nextSpans);
      analysisRevision++;
      if (analysis.complete === true || analysis.stage === 'diarized' || analysis.stage === 'complete' || currentDiarizedHorizon >= source.duration - 0.1) {
        analysisDiarized = true;
      }
      const evictedSpeakers = new Set();
      let sharedVoiceEvicted = false;
      for (const [speakerId, entry] of [...references.entries()]) {
        if (!isSpeakerReferenceClean(entry, nextSpans)) {
          references.delete(speakerId);
          evictedSpeakers.add(speakerId);
        }
      }
      if (sharedVoice && (!sharedVoiceMeta || !isSpeakerReferenceClean(sharedVoiceMeta, nextSpans))) {
        sharedVoice = null;
        sharedVoiceMeta = null;
        sharedVoiceEvicted = true;
      }
      if (evictedSpeakers.size > 0 || sharedVoiceEvicted) refEvictionEpoch++;
      speakerFailures.clear();
      if (!sharedVoice) {
        sharedVoiceSearched = false;
        sharedVoiceRounds = 0;
      }
      refreshSpeakers({ evictedSpeakers, sharedVoiceEvicted });
      notifyAnalysis();
      return true;
    };
    const recoverSavedSpeakers = !opts.plan && Boolean(savedPlan) && !plan.diarized && Array.isArray(plan.lines) && (
      savedPlan.diarized === false
      || plan.lines.some(l => isLocalSpeaker(l.speaker) || l.end > currentDiarizedHorizon + 0.05)
    );
    const waitForOfflineDiarization = ttsOn && audioOnly && opts.generateFull && (progressive || recoverSavedSpeakers);
    if (progressive || recoverSavedSpeakers) {
      // Whole-file diarization improves pending lines and later windows; it does not gate live first audio.
      void Promise.resolve(source.analyze({ onUpdate: analysis => { try { applyAnalysis(analysis); } catch (err) { if (!signal.aborted) console.warn('[planned-interpret] Partial analysis ignored:', err.message); } } })).then(analysis => { applyAnalysis(analysis); analysisDiarized = true; }).catch(error => { diarizationFailed = true; if (!signal.aborted) { console.warn('[planned-interpret] Background voice analysis unavailable, fallback to progressive translation:', error.message); debugLog('interpret.diarization_failed', { level: 'warn', component: 'diarization', errorCode: 'DIARIZATION_FAILED', message: String(error?.message || '').slice(0, 300) }); } }).finally(() => { analysisSettled = true; notifyAnalysis(); });
    } else {
      analysisSettled = true;
      analysisDiarized = Boolean(plan.diarized || currentDiarizedHorizon > 0);
      notifyAnalysis();
    }
    signal.throwIfAborted();
    const configuredRef = await (opts.getTtsRef || getTtsRef)();
    const configuredBlob = configuredRef?.buffer ? new Blob([configuredRef.buffer], { type: configuredRef.type || 'audio/wav' }) : undefined;
    const refKeys = new Map();
    configuredKey = configuredBlob ? await dubBlobKey(configuredBlob) : 'none';
    const lines = plan.lines;
    const publishedLineIds = new Set(lines.map(l => l.id));
    const editsKey = await dubKey({ sourceKey: plan.sourceKey, ids: progressive ? 'progressive' : lines.map(l => [l.id, l.src]), version: 'edits-1' });
    const edits = await cacheGet(editsKey) || {};
    for (const line of lines) {
      const edited = resolveSentenceEdit(line, edits, lines);
      if (typeof edited === 'string') line.zh = edited;
    }
    const pending = new Set(lines.map(l => l.id));
    let resplitRunning = false;
    const restoreResplitFallback = (line, rev) => {
      const resolved = resolveLineSpeakerFromSpans(line, plan.spans);
      const restored = resolved
        ? { ...line, speaker: resolved.speaker, overlap: resolved.overlap }
        : { ...line };
      resplitRevisions.set(restored, rev);
      if (!lines.some(existing => existing.id === restored.id)) {
        lines.push(restored);
        pending.add(restored.id);
        lines.sort((a, b) => a.start - b.start);
        notifyAnalysis();
      }
    };
    const resplitOne = async line => {
      const rev = analysisRevision;
      const currentSpans = plan.spans;
      if (!lineSpansMultipleSpeakers(line, currentSpans)) {
        restoreResplitFallback(line, rev);
        return;
      }
      let rawCues = Array.isArray(line.captionSources) && line.captionSources.length ? line.captionSources : null;
      if (!rawCues && hasSubtitles) {
        const ownedIds = new Set(lines.flatMap(l => (l.sourceIds || [l.id]).map(String)));
        const overlapping = source.subtitles.filter(c => c.end > line.start + 0.05 && c.start < line.end - 0.05 && !ownedIds.has(String(c.id)));
        rawCues = overlapping.length ? overlapping : [{ id: line.id, start: line.start, end: line.end, src: line.src }];
      }
      const cueStart = c => { const n = Number(c?.start); return Number.isFinite(n) ? n : line.start; };
      const cueEnd = c => { const n = Number(c?.end); return Number.isFinite(n) ? n : line.end; };
      const rawStart = rawCues?.length ? Math.min(line.start, ...rawCues.map(cueStart)) : line.start;
      const rawEnd = rawCues?.length ? Math.max(line.end, ...rawCues.map(cueEnd)) : line.end;
      const winStart = Math.max(0, rawStart);
      const winEnd = Math.min(source.duration, rawEnd);
      if (!(winEnd > winStart)) { restoreResplitFallback(line, rev); return; }
      const spans = sliceWindowSpans(currentSpans, winStart, winEnd);
      const fingerprint = await dubKey({
        source: plan.sourceKey, resplit: 1, rev, start: winStart, end: winEnd,
        ids: rawCues?.map(c => c.id) || [line.id],
      });
      const partSubtitles = rawCues
        ? rawCues.map(c => ({ ...c, speaker: undefined, overlap: false, start: Math.max(0, cueStart(c) - winStart), end: Math.min(winEnd - winStart, cueEnd(c) - winStart) }))
        : null;
      const mode = dubContextMode(settings);
      const part = await prepareDubPlan({
        source: {
          duration: winEnd - winStart,
          subtitles: partSubtitles,
          analyze: async () => ({ duration: winEnd - winStart, fingerprint, spans }),
          slice: (offset, seconds) => source.slice(winStart + offset, seconds),
        },
        settings,
        signal,
        status: () => {},
        recoveryStatus: status,
        cacheGet,
        cacheSet,
        transcribe: opts.transcribe,
        chat: opts.chat,
        incrementalContext: mode === 'cue'
          ? lines.filter(l => l.end <= winStart).slice(-12).map(l => `${l.src} → ${l.zh}`).join('\n').slice(-6000)
          : undefined,
        sourceOffset: winStart,
        hedgeMs: opts.hedgeMs,
        onMetric: metric => emit({ type: 'metric', ...metric }),
        priorLines: lines.filter(l => l.end <= winStart + 0.001).slice(-12),
        deferUnfinished: false,
        windowed: true,
        skipBrief: true,
      });
      signal.throwIfAborted();
      const incoming = part.lines || [];
      if (!incoming.length || incoming.every(l => l.translationStatus === 'failed')) {
        restoreResplitFallback(line, rev);
        return;
      }
      for (const original of incoming) {
        const nextLine = shiftPlannedLine(original, winStart, fingerprint);
        resplitRevisions.set(nextLine, rev);
        if (lines.some(existing => existing.id === nextLine.id)) continue;
        publishedLineIds.add(nextLine.id);
        const edited = resolveSentenceEdit(nextLine, edits, [...lines, nextLine]);
        if (typeof edited === 'string') { nextLine.zh = edited; nextLine.zhParts = undefined; nextLine.translationStatus = 'translated'; }
        if (analysisRevision !== rev && canResplitLine(nextLine, plan.spans)) {
          resplitQueue.push(nextLine);
          continue;
        }
        if (analysisRevision !== rev) {
          const resolved = resolveLineSpeakerFromSpans(nextLine, plan.spans);
          if (resolved) { nextLine.speaker = resolved.speaker; nextLine.overlap = resolved.overlap; }
        }
        lines.push(nextLine);
        pending.add(nextLine.id);
        if (nextLine.translationStatus === 'failed') {
          plan.incompleteTranslation = true;
          status(audioOnly || isStreamMode ? '本段翻译无法确认。' : '本段翻译无法确认，播放到该句时将暂停画面。');
        }
      }
      lines.sort((a, b) => a.start - b.start);
      notifyAnalysis();
    };
    const scheduleResplit = () => {
      if (resplitRunning || signal.aborted || !resplitQueue.length) return;
      resplitRunning = true;
      resplitJob = (async () => {
        try {
          while (!signal.aborted && resplitQueue.length) {
            resplitQueue.sort((a, b) => a.start - b.start || a.end - b.end);
            const audioPlayhead = Number(opts.getAudioPlayhead?.()) || 0;
            const currentPlayhead = Math.max(isStreamMode && streamPlayer ? streamPlayer.getCurrentSourceTime() : playhead, audioPlayhead);
            const idx = resplitQueue.findIndex(item => item.end > currentPlayhead);
            const item = resplitQueue.splice(idx >= 0 ? idx : 0, 1)[0];
            if (!item) break;
            activeResplitItems.add(item);
            try {
              await resplitOne(item);
            } catch (error) {
              if (signal.aborted || error?.name === 'AbortError') {
                resplitAborted = true;
                throw error;
              }
              restoreResplitFallback(item, analysisRevision);
            } finally {
              activeResplitItems.delete(item);
              notifyResplit();
              notifyAnalysis();
            }
          }
        } catch (error) {
          if (!signal.aborted && error?.name !== 'AbortError') productionError = error;
        } finally {
          resplitRunning = false;
          notifyResplit();
          notifyAnalysis();
          if (!signal.aborted && resplitQueue.length) scheduleResplit();
        }
      })();
    };
    refreshSpeakers = ({ evictedSpeakers = new Set(), sharedVoiceEvicted = false } = {}) => {
      // Published audio stays immutable. Pending lines and in-flight cross-speaker merges
      // that have not yet published audio still pick up a later diarization.
      // Reopen only inferred subtitle gaps contradicted by new speech evidence.
      // Already committed line ranges and already watched source time stay intact.
      const revised = [];
      for (const range of coverage) {
        let pieces = [range];
        if (range.quiet) for (const span of plan.spans.filter(s => s.kind === 'speech' && s.end > playhead)) {
          const from = Math.max(playhead, span.start), to = span.end;
          pieces = pieces.flatMap(piece => {
            if (piece.end <= from || piece.start >= to) return [piece];
            return [piece.start < from ? { ...piece, end: from } : null,
              piece.end > to ? { ...piece, start: to } : null].filter(Boolean);
          });
        }
        revised.push(...pieces);
      }
      coverage.splice(0, coverage.length, ...revised.sort((a, b) => a.start - b.start));
      if (prefetched && (sharedVoiceEvicted
          || evictedSpeakers.has(prefetched.line.speaker)
          || evictedSpeakers.has(prefetched.speaker))) {
        prefetched = null;
      }
      let invalidated = 0;
      const kept = [];
      for (const line of lines) {
        if (ready.has(line.id)) {
          kept.push(line);
          continue;
        }
        const isPending = pending.has(line.id);
        const inFlight = !isPending ? inFlightProduction.get(line.id) : null;
        if (!isPending && !inFlight) {
          kept.push(line);
          continue;
        }
        if (canResplitLine(line, plan.spans)) {
          if (isPending) pending.delete(line.id);
          if (inFlight) {
            inFlight.superseded = true;
            inFlight.controller.abort(new DOMException('Line superseded by diarization', 'AbortError'));
          }
          resplitQueue.push(line);
          invalidated++;
          if (prefetched?.line === line) prefetched = null;
          continue;
        }
        if (isPending) {
          const resolved = resolveLineSpeakerFromSpans(line, plan.spans);
          if (resolved) {
            const changed = line.speaker !== resolved.speaker || Boolean(line.overlap) !== resolved.overlap;
            line.speaker = resolved.speaker;
            line.overlap = resolved.overlap;
            if (changed && prefetched?.line === line) prefetched = null;
          }
        } else if (inFlight) {
          const resolved = resolveLineSpeakerFromSpans(line, plan.spans);
          if (inFlight.speaker === undefined) {
            if (resolved) {
              line.speaker = resolved.speaker;
              line.overlap = resolved.overlap;
            }
            if (prefetched?.line === line) prefetched = null;
            kept.push(line);
            continue;
          }
          const nextSpeaker = resolved?.speaker || line.speaker;
          const refSpeakerMismatch = Boolean(
            inFlight.refMeta && nextSpeaker && !isLocalSpeaker(nextSpeaker) && (() => {
              const refAttr = subtitleSpeaker(inFlight.refMeta, plan.spans, 0);
              const refOwner = refAttr.speaker && !refAttr.speaker.startsWith('unassigned:')
                ? refAttr.speaker
                : refAttr.dominantSpeaker;
              return Boolean(refOwner && refOwner !== nextSpeaker);
            })()
          );
          const knownSpeakerReassigned = Boolean(
            inFlight.speaker && !isLocalSpeaker(inFlight.speaker)
            && nextSpeaker && !isLocalSpeaker(nextSpeaker)
            && inFlight.speaker !== nextSpeaker
          );
          const refEvicted = Boolean(
            knownSpeakerReassigned
            || (inFlight.speaker && !isLocalSpeaker(inFlight.speaker) && evictedSpeakers.has(inFlight.speaker))
            || (nextSpeaker && !isLocalSpeaker(nextSpeaker) && inFlight.speaker === nextSpeaker && evictedSpeakers.has(nextSpeaker))
            || (sharedVoiceEvicted && inFlight.usedSharedVoice && (Boolean(opts.generateFull) || !nextSpeaker || isLocalSpeaker(nextSpeaker) || refSpeakerMismatch))
            || (Boolean(opts.generateFull) && inFlight.usedSharedVoice && refSpeakerMismatch)
          );
          if (refEvicted) {
            if (resolved) {
              line.speaker = resolved.speaker;
              line.overlap = resolved.overlap;
            }
            inFlight.superseded = true;
            inFlight.requeue = true;
            inFlight.controller.abort(new DOMException('Reference evicted by diarization', 'AbortError'));
            pending.add(line.id);
            invalidated++;
            if (prefetched?.line === line) prefetched = null;
          }
        }
        kept.push(line);
      }
      if (invalidated > 0) {
        lines.splice(0, lines.length, ...kept);
        scheduleResplit();
      }
      emit({ type: 'metric', stage: 'analysis', revision: analysisRevision, invalidated });
    };
    if (plan.spans?.some(s => s.kind === 'speech' && s.speaker)) refreshSpeakers();
    // A window whose translation request stalled or died is retried from the
    // last committed line while the picture waits; only exhausted retries publish
    // failed lines. Later batches never cover an unpublished earlier batch.
    let windowRetries = 0;
    const publishLines = async (incoming, start, fingerprint, gate) => {
      signal.throwIfAborted();
      if (gate?.blocked) return;
      for (const original of incoming) {
        if (gate && isRequestFailure(original) && windowRetries < MAX_WINDOW_RETRIES) { gate.blocked = true; break; }
        const line = shiftPlannedLine(original, start, fingerprint);
        if (publishedLineIds.has(line.id) || lines.some(existing => existing.id === line.id)) continue;
        publishedLineIds.add(line.id);
        const edited = resolveSentenceEdit(line, edits, [...lines, line]);
        if (typeof edited === 'string') { line.zh = edited; line.zhParts = undefined; line.translationStatus = 'translated'; }
        if (plan.spans.length) {
          if (canResplitLine(line, plan.spans)) {
            resplitQueue.push(line);
            scheduleResplit();
            if (line.end > start) coverage.push({ start: Math.min(start, line.start), end: line.end });
            continue;
          }
          const resolved = resolveLineSpeakerFromSpans(line, plan.spans);
          if (resolved) { line.speaker = resolved.speaker; line.overlap = resolved.overlap; }
        }
        lines.push(line); pending.add(line.id);
        if (line.translationStatus === 'failed') {
          plan.incompleteTranslation = true;
          status(audioOnly || isStreamMode ? '本段翻译无法确认。' : '本段翻译无法确认，播放到该句时将暂停画面。');
        }
        // Only the contiguous committed prefix becomes playback coverage.
        if (line.end > start) coverage.push({ start: Math.min(start, line.start), end: line.end });
      }
      lines.sort((a, b) => a.start - b.start);
      coverage.sort((a, b) => a.start - b.start);
    };
    const retryStalledWindow = async gate => {
      if (!gate.blocked) return false;
      if (windowRetries >= MAX_WINDOW_RETRIES) { gate.blocked = false; return false; }
      windowRetries++;
      status(`翻译服务暂时无响应，画面保持等待并重试（${windowRetries}/${MAX_WINDOW_RETRIES}）…`);
      await sleep(opts.windowRetryDelayMs ?? 1500);
      return true;
    };
    if (progressive) planning = (async () => {
      const sentenceMode = dubContextMode(settings) === 'sentence';
      const briefBox = { text: '', full: false };
      let briefStarted = false;
      let carried = [];
      let recognizedUntil = 0;
      let cachedSubtitlesRef = null;
      let cachedSubtitlesLen = -1;
      let cachedSubtitlesHash = '';
      let cachedSortedSubtitles = null;
      const getSubtitlesHash = async () => {
        const subs = source.subtitles;
        if (!subs) return '';
        if (subs === cachedSubtitlesRef && subs.length === cachedSubtitlesLen && cachedSubtitlesHash) {
          return cachedSubtitlesHash;
        }
        cachedSubtitlesHash = await dubKey(subs);
        if (subs !== cachedSubtitlesRef || subs.length !== cachedSubtitlesLen) {
          cachedSubtitlesRef = subs;
          cachedSubtitlesLen = subs.length;
          cachedSortedSubtitles = null;
        }
        return cachedSubtitlesHash;
      };
      const getSortedSubtitles = () => {
        const subs = source.subtitles;
        if (!subs?.length) return [];
        if (subs === cachedSubtitlesRef && subs.length === cachedSubtitlesLen && cachedSortedSubtitles) {
          return cachedSortedSubtitles;
        }
        let sorted = true;
        for (let i = 1; i < subs.length; i++) {
          if (subs[i].start < subs[i - 1].start) { sorted = false; break; }
        }
        cachedSortedSubtitles = sorted ? subs : [...subs].sort((a, b) => a.start - b.start);
        if (subs !== cachedSubtitlesRef || subs.length !== cachedSubtitlesLen) {
          cachedSubtitlesRef = subs;
          cachedSubtitlesLen = subs.length;
          cachedSubtitlesHash = '';
        }
        return cachedSortedSubtitles;
      };
      const sliceLookaheadSubtitles = (afterTime, maxCues = 32) => {
        const ordered = getSortedSubtitles();
        if (!ordered.length) return [];
        const targetTime = afterTime - 1e-6;
        let lo = 0, hi = ordered.length;
        while (lo < hi) {
          const mid = (lo + hi) >>> 1;
          if (ordered[mid].start < targetTime) lo = mid + 1;
          else hi = mid;
        }
        const out = [];
        for (let i = lo; i < ordered.length && out.length < maxCues; i++) {
          const cue = ordered[i];
          const src = stripSubtitleDirections(cue.src || cue.text || '');
          if (src) out.push({ ...cue, src });
        }
        return out;
      };
      while (!signal.aborted) {
        const audioPlayhead = Number(opts.getAudioPlayhead?.()) || 0;
        const currentPlayhead = Math.max(
          isStreamMode && streamPlayer ? streamPlayer.getCurrentSourceTime() : playhead,
          audioPlayhead
        );
        const scheduledAudioTime = Math.max(
          streamPlayer ? streamPlayer.getScheduledSourceTime() : 0,
          Number(opts.getAudioScheduledTime?.()) || 0
        );
        const isAudioActive = isStreamMode || Boolean(opts.isAudioActive?.());
        const continuousEnd = coveredUntil(0);
        const ahead = coveredUntil(currentPlayhead);
        const start = currentPlayhead > continuousEnd + 15 && ahead < source.duration ? ahead : continuousEnd;
        const bufferLimit = Math.max(120, (Number(settings.tts?.bufferSeconds) || 30) * 4);
        const bufferedAhead = scheduledAudioTime - currentPlayhead;
        const aheadLimit = sentenceMode ? translateAheadSeconds(settings) : bufferLimit;
        const planTargetTime = Math.min(source.duration, start + 0.1);
        const beyondDiarized = !isTimeCoveredByDiarization(planTargetTime);
        const firstPlanned = lines.find(l => l.end > currentPlayhead);
        const speechAnchor = firstPlanned ? Math.max(currentPlayhead, firstPlanned.start) : start;
        const undiarizedAhead = Math.max(30, (Number(settings.tts?.bufferSeconds) || 30) * Math.max(1, currentPlaybackRate));
        const waitingForDiarizedRoom = realtime && !opts.generateFull && beyondDiarized && start - speechAnchor >= undiarizedAhead;
        const waiting = (sentenceMode
          ? (!opts.generateFull && start - currentPlayhead >= aheadLimit)
          : (!opts.generateFull && start - currentPlayhead >= bufferLimit && (!isAudioActive || bufferedAhead >= 30)))
          || waitingForDiarizedRoom;
        if (start >= source.duration || waiting) {
          if (sentenceMode && hasSubtitles && !briefStarted && continuousReadySeconds(lines, ready, currentPlayhead, source.duration) >= 30) {
            briefStarted = true;
            void rememberSubtitleBrief({ subtitles: source.subtitles, chat: opts.chat || completeChat, model: resolveModel(settings, 'text'), signal, briefBox }).catch(() => {});
          }
          await waitAnalysisOrSleep(100);
          continue;
        }
        if (hasSubtitles) {
          const gap = subtitleLeadGap(source.subtitles, start, source.duration, { spans: plan.spans, subtitlesComplete: source.subtitlesComplete === true });
          if (gap && gap.end > start + 0.001) {
            coverage.push({ start, end: gap.end, quiet: true });
            coverage.sort((a, b) => a.start - b.start);
            status(gap.kind === 'gap' ? `字幕从 ${Math.floor(gap.end)} 秒开始，先跳过前面的无台词片段…` : '后面没有字幕了');
            continue;
          }
        }
        if (waitForOfflineDiarization && beyondDiarized && diarizationTimedOutRev !== analysisRevision) {
          if (await waitForDiarizationAt(planTargetTime)) continue;
        }
        if (!sentenceMode) {
          // Small first window; subsequent windows retain paragraph context without a whole-file barrier.
          const horizonCap = !isDiarizationDone() && currentDiarizedHorizon > start + 0.5 ? currentDiarizedHorizon : source.duration;
          const desiredEnd = Math.min(source.duration, horizonCap, start + (coverage.length ? 24 : 12), ...coverage.filter(r => r.start > start).map(r => r.start));
          const end = hasSubtitles ? subtitleWindowEnd(source.subtitles, start, desiredEnd, source.duration) : desiredEnd;
          const partSubtitles = source.subtitles ? source.subtitles.filter(c => c.end > start && c.start < end) : null;
          if (hasSubtitles && !partSubtitles.length) {
            coverage.push({ start, end }); coverage.sort((a, b) => a.start - b.start);
            await saveProgress?.();
            continue;
          }
          const slice = hasSubtitles ? null : await source.slice(start, end - start);
          if (!hasSubtitles && !slice) throw new Error('原音轨切片缺失');
          const fingerprint = hasSubtitles ? await dubKey({ source: plan.sourceKey, start, end, subtitlesHash: await getSubtitlesHash() }) : await dubBlobKey(slice.blob);
          const spans = sliceWindowSpans(plan.spans, start, end);
          const context = lines.filter(l => l.end <= start).slice(-12).map(l => `${l.src} → ${l.zh}`).join('\n').slice(-6000);
          status(hasSubtitles ? `正在准备 ${Math.floor(start)}–${Math.ceil(end)} 秒的口播翻译与配音…` : `正在后台准备 ${Math.floor(start)}–${Math.ceil(end)} 秒的中文配音…`);
          const gate = { blocked: false };
          const part = await prepareDubPlan({ source: {
            duration: end - start,
            subtitles: partSubtitles ? partSubtitles.map(c => ({ ...c, start: Math.max(0, c.start - start), end: Math.min(end - start, c.end - start) })) : null,
            analyze: async () => ({ duration: end - start, fingerprint, spans }),
            slice: (offset, seconds) => source.slice(start + offset, seconds),
          }, settings, signal, status: () => {}, recoveryStatus: status, cacheGet, cacheSet, transcribe: opts.transcribe, chat: opts.chat, incrementalContext: context, sourceOffset: start, windowed: true, hedgeMs: opts.hedgeMs, onMetric: metric => emit({ type: 'metric', ...metric }), onLines: incoming => publishLines(incoming, start, fingerprint, gate) });
          signal.throwIfAborted();
          if (await retryStalledWindow(gate)) continue;
          plan.incompleteRecognition ||= part.incompleteRecognition;
          plan.incompleteTranslation ||= part.incompleteTranslation;
          await publishLines(part.lines, start, fingerprint, gate);
          windowRetries = 0;
          coverage.push({ start, end }); coverage.sort((a, b) => a.start - b.start);
          await saveProgress?.();
          continue;
        }
        const jumped = start > continuousEnd + 15;
        if (jumped) { carried = []; recognizedUntil = start; translationContext.reset(); }
        const newStart = !hasSubtitles && !jumped && recognizedUntil > start + 0.001 ? recognizedUntil : start;
        let end;
        if (hasSubtitles) {
          // Quiet coverage (including a long intro) is not a warmed speech buffer.
          // Keep startup/refill windows short until playable speech is available;
          // the 10-minute lookahead remains a background translation target.
          const playableSpeech = lines.some(line => line.end > currentPlayhead && ready.has(line.id));
          const speechAhead = playableSpeech
            ? Math.min(continuousReadySeconds(lines, ready, currentPlayhead, source.duration),
              Math.max(0, coveredUntil(currentPlayhead) - currentPlayhead)) : 0;
          const warm = playableSpeech && speechAhead >= (progressive ? 3 : Math.max(5, Number(settings.tts?.bufferSeconds) || 30));
          const maxLookahead = currentPlayhead + translateAheadSeconds(settings);
          const unDiarizedWindow = !isDiarizationDone() && newStart >= currentDiarizedHorizon - 0.5;
          const horizonCap = !isDiarizationDone() && currentDiarizedHorizon > newStart + 0.5 ? currentDiarizedHorizon : source.duration;
          const desiredEnd = Math.min(source.duration, horizonCap, warm && !unDiarizedWindow
            ? Math.max(newStart + 24, Math.min(newStart + 120, maxLookahead))
            : newStart + (playableSpeech ? 24 : 12));
          const nextCoverage = Math.min(source.duration, ...coverage.filter(r => r.start > newStart).map(r => r.start));
          const maxEnd = Math.min(nextCoverage, horizonCap);
          const baseEnd = subtitleWindowEnd(source.subtitles, newStart, Math.min(desiredEnd, maxEnd), source.duration);
          const sentenceCues = plan.spans.length
            ? source.subtitles.filter(cue => cue.end > newStart && cue.start < Math.min(source.duration, Math.max(baseEnd, maxEnd), baseEnd + 20) + 1e-6)
              .map((cue, index) => ({ ...cue, src: stripSubtitleDirections(cue.src || cue.text || ''), ...subtitleSpeaker(cue, plan.spans, index) }))
              .filter(cue => cue.src)
            : source.subtitles;
          end = subtitleSentenceWindowEnd(
            sentenceCues,
            newStart,
            Math.min(desiredEnd, maxEnd),
            source.duration,
            playableSpeech ? { maxEnd } : { maxEnd, maxExtra: 4, maxSentenceSeconds: 16 },
          );
          if (warm) {
            // Use the same speaker boundaries as prepareDubPlan. Otherwise null
            // speakers merge here but expand into dozens of units during translation.
            const windowCues = source.subtitles.filter(cue => cue.end > newStart && cue.start < end).map((cue, index) => ({ ...cue, src: stripSubtitleDirections(cue.src || cue.text || ''), ...subtitleSpeaker(cue, plan.spans, index) })).filter(cue => cue.src);
            const units = groupSentences(windowCues, SENTENCE_MERGE_OPTIONS);
            if (units.length > 15) end = subtitleSentenceWindowEnd(sentenceCues, newStart, units[14].end, source.duration, { maxEnd });
          }
        } else {
          const span = (coverage.length || carried.length) ? 24 : 12;
          const horizonCap = !isDiarizationDone() && currentDiarizedHorizon > newStart + 0.5 ? currentDiarizedHorizon : source.duration;
          end = Math.min(source.duration, horizonCap, newStart + span, ...coverage.filter(r => r.start > newStart).map(r => r.start));
        }
        if (!(end > newStart)) { await sleep(100); continue; }
        const partSubtitles = hasSubtitles ? source.subtitles.filter(cue => cue.end > newStart && cue.start < end) : null;
        if (hasSubtitles && !partSubtitles.length) {
          coverage.push({ start: newStart, end });
          coverage.sort((a, b) => a.start - b.start);
          await saveProgress?.();
          continue;
        }
        const slice = hasSubtitles ? null : await source.slice(newStart, end - newStart);
        if (!hasSubtitles && !slice) throw new Error('原音轨切片缺失');
        const fingerprint = hasSubtitles ? await dubKey({ source: plan.sourceKey, start: newStart, end, subtitlesHash: await getSubtitlesHash() }) : await dubBlobKey(slice.blob);
        const spans = sliceWindowSpans(plan.spans, newStart, end);
        const later = hasSubtitles
          ? groupSentences(sliceLookaheadSubtitles(end, 32), SENTENCE_MERGE_OPTIONS).slice(0, 4).map(unit => ({ id: unit.id, src: unit.src }))
          : [];
        status(hasSubtitles ? `正在准备 ${Math.floor(newStart)}–${Math.ceil(end)} 秒的口播翻译与配音…` : `正在后台准备 ${Math.floor(newStart)}–${Math.ceil(end)} 秒的中文配音…`);
        const gate = { blocked: false };
        const part = await prepareDubPlan({ source: {
          duration: end - newStart,
          subtitles: partSubtitles ? partSubtitles.map(cue => ({ ...cue, start: Math.max(0, cue.start - newStart), end: Math.min(end - newStart, cue.end - newStart) })) : null,
          analyze: async () => ({ duration: end - newStart, fingerprint, spans }),
          slice: (offset, seconds) => source.slice(newStart + offset, seconds),
        }, settings, signal, status: () => {}, recoveryStatus: status, cacheGet, cacheSet, transcribe: opts.transcribe, chat: opts.chat, sourceOffset: newStart, hedgeMs: opts.hedgeMs,
          onMetric: metric => emit({ type: 'metric', ...metric }),
          translationContext, onLines: incoming => publishLines(incoming, newStart, fingerprint, gate),
          prefixCues: carried.map(cue => ({ ...cue, start: cue.start - newStart, end: cue.end - newStart })),
          priorLines: lines.filter(line => line.end <= newStart + 0.001).slice(-12),
          deferUnfinished: !hasSubtitles && end < source.duration - 0.05,
          extraLookahead: later, windowed: true, skipBrief: hasSubtitles, getBrief: () => briefBox.text,
          setBrief: text => { if (text && !briefBox.full) briefBox.text = text; },
        });
        signal.throwIfAborted();
        if (await retryStalledWindow(gate)) continue;
        plan.incompleteRecognition ||= part.incompleteRecognition;
        plan.incompleteTranslation ||= part.incompleteTranslation;
        await publishLines(part.lines || [], newStart, fingerprint, gate);
        windowRetries = 0;
        const deferred = (part.deferredCues || []).map(cue => ({ ...cue, start: cue.start + newStart, end: cue.end + newStart }));
        if (!hasSubtitles) {
          const coverFrom = carried[0]?.start ?? newStart;
          const committedEnd = deferred.length ? Math.min(...deferred.map(cue => cue.start)) : end;
          if (committedEnd > coverFrom + 0.001 && (!deferred.length || part.lines?.length)) {
            coverage.push({ start: coverFrom, end: deferred.length ? committedEnd : end });
          }
          recognizedUntil = end;
          carried = deferred;
        } else {
          coverage.push({ start: newStart, end });
        }
        coverage.sort((a, b) => a.start - b.start);
        await saveProgress?.();
      }
    })().catch(error => { productionError = error; });
    opts.onEditable?.(async (id, text) => {
      const i = lines.findIndex(l => l.id === id);
      const zh = String(text || '').trim();
      if (i < 0 || !zh || zh.length > 500) throw new Error('请输入1–500字的中文口播稿');
      const edited = lines[i] = { ...lines[i], zh };
      fullyPrepared = false;
      emittedDubComplete = false;
      archiveGeneration++;
      ready.delete(id); completed.delete(id); pending.add(id);
      const oldArchiveJob = archiveJob;
      edits[id] = zh;
      await oldArchiveJob;
      if (archiveJob === oldArchiveJob) archiveJob = null;
      await cacheSet(editsKey, edits);
      if (active?.dubItem.id === id) clearAudio();
      await hold();
      await video('seek', { seconds: edited.start, paused: true });
      status('已保存修改，正在重新准备这一句配音…');
    });
    preparing = false;
    await preparationMonitor;
    const full = settings.tts?.preparationMode === 'full';
    const target = Math.max(5, Math.min(120, Number(settings.tts?.bufferSeconds) || 30));
    const saveCompletedPlan = async () => {
      if (hasPendingResplit() || resplitAborted || inFlightProduction.size > 0) return;
      if (progressive && coveredUntil(0) < source.duration) return;
      if (!fullyPrepared) {
        await saveProgress?.({ force: true });
        fullyPrepared = true;
        const hasFallbackVoice = plan.lines.some(l => ready.get(l.id)?.fallbackVoice);
        plan.diarized = Boolean(
          analysisDiarized && !diarizationFailed && currentDiarizedHorizon > 0 && !hasFallbackVoice
          && !plan.lines.some(l => isLocalSpeaker(l.speaker) || l.end > currentDiarizedHorizon + 0.05)
        );
        if (!plan.incompleteRecognition && !plan.incompleteTranslation && !plan.incompleteAudio) await cacheSet(savedPlanKey, plan);
      }
      if (ready.size >= lines.length && lines.length && !archiveJob) {
        const gen = ++archiveGeneration;
        archiveJob = archiveCompletedAudio(gen);
      }
    };
    // One worker preserves voice-service capacity, while playback is independent.
    const extractReference = async line => {
      // Download time is not extraction time: slices block until the audio track is ready.
      await source.audioReady?.();
      let selected = null;
      try {
        const blob = await withInterpretDeadline(s => prepareSpeakerReference({
          line, spans: plan.spans, source, signal: s, voiceRef: extractVoiceRef,
          onSelected: info => { selected = info; },
        }), signal, opts.referenceTimeoutMs ?? 8000, { stage: '音色参考提取' });
        if (!blob) return null;
        return {
          blob,
          start: selected ? selected.start : line.start,
          end: selected ? selected.end : line.end,
          speaker: selected ? selected.speaker : (isLocalSpeaker(line.speaker) ? null : line.speaker),
        };
      } catch { signal.throwIfAborted(); return null; }
    };
    // Without diarization every cue is an unknown speaker. Sampling each cue's own
    // audio makes the cloned timbre drift line by line, so pick one clean, long
    // sample for the whole video and keep it. Voice-clone TTS also rejects
    // requests without any reference.
    let sharedVoicePromise = null;
    const videoVoice = async current => {
      if (sharedVoice || sharedVoiceSearched) return sharedVoice;
      if (sharedVoicePromise) return sharedVoicePromise;
      sharedVoicePromise = searchVideoVoice(current);
      try { return await sharedVoicePromise; } finally { sharedVoicePromise = null; }
    };
    const searchVideoVoice = async current => {
      // First round ranks the longest early cues; later rounds only try the
      // current line, and give up after a few so failures stay cheap.
      let candidates = current ? [current] : [];
      if (!sharedVoiceRounds) {
        // Rank by speech density, not length: long cues often span intro music,
        // applause or pauses, and the clone then imitates the slow delivery.
        const density = c => speechUnits(c.src || c.text || '') / Math.max(.1, c.end - c.start);
        const rawPool = (source.subtitles?.length ? source.subtitles : lines).filter(c => c.end - c.start >= 3 && c.end - c.start <= 12);
        const cleanPool = plan.spans.length
          ? rawPool.filter(c => { const attr = subtitleSpeaker(c, plan.spans, 0); return !attr.overlap && !attr.crossSpeaker; })
          : rawPool;
        const pool = cleanPool.length ? cleanPool : rawPool;
        const early = pool.filter(c => c.start < 300);
        candidates = [...(early.length ? early : pool).slice().sort((a, b) => density(b) - density(a)).slice(0, 4), ...candidates];
      }
      if (++sharedVoiceRounds >= 3) sharedVoiceSearched = true;
      for (const cand of candidates) {
        const startRev = analysisRevision;
        // Strip legacy/untrusted speaker labels (e.g. 'spk:0') so prepareSpeakerReference
        // treats the shared-voice candidate as an unlabeled clip instead of excluding all real speakers.
        const candidate = await extractReference({ ...cand, speaker: null, overlap: Boolean(cand.overlap) });
        if (candidate) {
          const meta = { start: candidate.start, end: candidate.end, speaker: null };
          if (analysisRevision !== startRev && !isSpeakerReferenceClean(meta, plan.spans)) continue;
          sharedVoiceSearched = true;
          sharedVoiceMeta = meta;
          return (sharedVoice = candidate.blob);
        }
      }
      return null;
    };
    // Timbre stays per speaker; tone and pacing follow each line's own original audio.
    const lineEmotion = async line => {
      if (opts.emotionReference === false || !(line.end - line.start >= 1)) return null;
      await source.audioReady?.();
      try {
        return await withInterpretDeadline(async () => {
          const sample = await source.slice(line.start, Math.min(10, line.end - line.start));
          return sample?.blob ? await extractVoiceRef(sample.blob) : null;
        }, signal, opts.referenceTimeoutMs ?? 8000, { stage: '情绪参考提取' });
      } catch { signal.throwIfAborted(); return null; }
    };
    let archivedLines;
    const loadArchivedLines = async () => {
      const cleared = videoCache.cleared;
      if (!videoId || cleared === true) return new Map();
      const archive = await loadFullMediaArchive(videoId);
      const currentTtsIdentity = JSON.stringify(ttsAudioIdentity(settings.tts));
      const archiveTtsIdentity = archive?.ttsIdentity != null ? JSON.stringify(archive.ttsIdentity) : null;
      const archiveVoiceKey = archive?.configuredVoiceKey != null ? String(archive.configuredVoiceKey) : null;
      if (!archive?.complete || archive.processingVersion !== dubArchiveVersion(settings.asr)
          || archiveTtsIdentity !== currentTtsIdentity
          || archiveVoiceKey !== String(configuredKey ?? '')
          || (cleared && !(archive.createdAt > cleared))) return new Map();
      if (videoId.startsWith('bili:')) {
        const part = url => url ? new URL(url).searchParams.get('p') || '1' : '1';
        if (part(archive.url) !== part(opts.sourceUrl)) return new Map();
      }
      const clips = await extractArchiveLineBlobs(archive);
      if (clips.size) reusedArchiveAt = archive.createdAt;
      for (const line of archive.lines || []) {
        const clip = clips.get(String(line.id));
        if (clip) {
          clip.zh = line.zh;
          clip.speaker = line.speaker;
          clip.fallbackVoice = Boolean(line.fallbackVoice);
        }
      }
      return clips;
    };
    const readPreparedAudio = async key => {
      let value = await cacheGet(key);
      if (value?.audioRefKey && !value.blob) {
        const audio = await cacheGet(value.audioRefKey);
        value = { ...value, blob: audio?.blob };
      }
      if (value?.backgroundRefKey && !value.backgroundBlob) {
        const bg = await cacheGet(value.backgroundRefKey);
        value = { ...value, backgroundBlob: bg?.backgroundBlob || bg?.blob || null };
      }
      if (!value?.blob || !(value.audioSeconds > 0) || !Number.isFinite(value.audioSeconds)) return null;
      try { await value.blob.slice(0, 16).arrayBuffer(); return value; } catch { return null; }
    };
    const prepareClip = async (line, i, blob, seconds) => {
      const fitted = { ...fitDub(line, seconds, realtime ? line.end : (lines[i + 1]?.start ?? source.duration)), blob };
      if (plan.background) {
        try { fitted.backgroundBlob = (await withInterpretDeadline(() => source.slice(line.start, fitted.slotEnd - line.start, 'background'), signal, 2000, { stage: '背景音轨读取' }))?.blob; }
        catch { signal.throwIfAborted(); }
      }
      return fitted;
    };
    // Prepare at most one following line while the current TTS request runs.
    // Timbre selection stays ordered; emotion extraction is independent of it.
    const referenceInflight = new Map();
    const extractKnownSpeakerRef = async (speakerId, line) => {
      for (let pass = 0; pass < 3; pass++) {
        if (line.speaker !== speakerId) return null;
        const existing = references.get(speakerId);
        if (existing) return existing.blob;
        const startRev = analysisRevision;
        const failure = speakerFailures.get(speakerId);
        if (failure && failure.revision === startRev) {
          const retryable = failure.attempts < 3 && !line.overlap && (line.end - line.start) >= 1 && !failure.triedLineIds.has(line.id);
          if (!retryable) return null;
        }
        let ref;
        let waitedOtherLine = false;
        const inflight = referenceInflight.get(speakerId);
        if (inflight && inflight.revision === startRev) {
          waitedOtherLine = inflight.lineId !== line.id;
          ref = await inflight.promise;
        } else {
          const sampleLine = { ...line, speaker: speakerId, overlap: Boolean(line.overlap) };
          const task = (async () => {
            const candidate = await extractReference(sampleLine);
            if (candidate) {
              const stillClean = analysisRevision === startRev || isSpeakerReferenceClean(candidate, plan.spans);
              if (stillClean && line.speaker === speakerId) {
                references.set(speakerId, candidate);
                speakerFailures.delete(speakerId);
                return candidate.blob;
              }
              return null;
            }
            if (analysisRevision === startRev && line.speaker === speakerId) {
              const prev = speakerFailures.get(speakerId);
              const next = prev && prev.revision === startRev
                ? prev
                : { revision: startRev, attempts: 0, triedLineIds: new Set() };
              next.attempts += 1;
              if (line.id != null) next.triedLineIds.add(line.id);
              speakerFailures.set(speakerId, next);
            }
            return null;
          })();
          const entry = { revision: startRev, lineId: line.id, promise: task };
          referenceInflight.set(speakerId, entry);
          try { ref = await task; } finally {
            if (referenceInflight.get(speakerId) === entry) referenceInflight.delete(speakerId);
          }
        }
        if (ref) return ref;
        if (line.speaker !== speakerId) return null;
        if (analysisRevision === startRev && !waitedOtherLine) return null;
        // Analysis advanced while extraction was in flight, or another line's inflight failed and this line may still retry.
      }
      return line.speaker === speakerId ? (references.get(speakerId)?.blob || null) : null;
    };
    const prepareAudioInputs = async line => {
      const startRevision = analysisRevision;
      if (plan.spans.length) {
        const resolved = resolveLineSpeakerFromSpans(line, plan.spans);
        if (resolved) { line.speaker = resolved.speaker; line.overlap = resolved.overlap; }
      }
      const speakerUsed = line.speaker;
      const overlapUsed = Boolean(line.overlap);
      const stableAudioKey = await dubKey(stableAudioIdentity({ source: plan.sourceKey, line,
        tts: ttsAudioIdentity(settings.tts), configuredKey, background: plan.background }));
      const prepared = await readPreparedAudio(stableAudioKey);
      if (prepared) return { prepared, speakerUsed, overlapUsed, analysisRevision: startRevision };

      archivedLines ??= loadArchivedLines().catch(() => new Map());
      const archived = (await archivedLines).get(String(line.id));
      if (archived?.blob && !archived.fallbackVoice && archived.zh === line.zh && archived.speaker === line.speaker) return { archived, speakerUsed, overlapUsed, analysisRevision: startRevision };

      let refKey = configuredKey;
      const unknownVoice = isUnassignedSpeaker(line.speaker);
      const diarizedBefore = isLineCoveredByDiarization(line) && !diarizationFailed && currentDiarizedHorizon > 0;
      let usedFallbackVoice = false;
      let usedSharedVoice = false;
      let refMeta = null;
      const referenceStart = Date.now();
      const timbre = (async () => {
        let referenceBlob;
        if (unknownVoice) {
          referenceBlob = await videoVoice(line);
          if (referenceBlob && referenceBlob === sharedVoice) {
            usedSharedVoice = true;
            refMeta = sharedVoiceMeta;
          }
          if (!diarizedBefore || !isLineCoveredByDiarization(line) || diarizationFailed || currentDiarizedHorizon <= 0) {
            usedFallbackVoice = true;
          }
        } else {
          referenceBlob = await extractKnownSpeakerRef(line.speaker, line);
          if (referenceBlob) {
            refMeta = references.get(line.speaker) || null;
          } else {
            usedFallbackVoice = true;
          }
        }
        emit({ type: 'metric', stage: 'reference', durationMs: Date.now() - referenceStart });
        if (!referenceBlob) {
          referenceBlob = configuredBlob || (unknownVoice ? null : await videoVoice());
          if (referenceBlob && referenceBlob === sharedVoice) {
            usedSharedVoice = true;
            refMeta = sharedVoiceMeta;
          }
        }
        if (referenceBlob) {
          if (!refKeys.has(referenceBlob)) refKeys.set(referenceBlob, await dubBlobKey(referenceBlob));
          refKey = refKeys.get(referenceBlob);
        }
        return referenceBlob;
      })();
      const [referenceBlob, emotionBlob] = await Promise.all([timbre, lineEmotion(line)]);
      const emotionKey = emotionBlob ? await dubBlobKey(emotionBlob) : 'none';
      const key = await dubKey({ source: plan.sourceKey, line, tts: ttsAudioIdentity(settings.tts), reference: refKey, emotion: emotionKey,
        background: Boolean(plan.background), version: INTERPRET_VERSION });
      return { prepared: await readPreparedAudio(key), stableAudioKey, referenceBlob, refKey, key, emotionBlob, emotionKey, usedFallbackVoice, usedSharedVoice, refMeta, speakerUsed, overlapUsed, analysisRevision: startRevision };
    };
    const prefetchInputs = line => {
      if (!line || !ttsOn || line.translationStatus === 'failed') return;
      prefetched = {
        line,
        speaker: line.speaker,
        overlap: Boolean(line.overlap),
        analysisRevision,
        refEvictionEpoch,
        result: prepareAudioInputs(line).then(value => ({ value }), error => ({ error })),
      };
    };
    // Produces one dubbed line. Returns the stream segment to enqueue (or null).
    const produceLine = async (line, lineSignal, prefetchedInput = null, currentPlayhead = 0, inFlight = null) => {
      const isSuperseded = () => Boolean(inFlight?.superseded || !lines.includes(line));
      const effectiveSignal = inFlight ? AbortSignal.any([lineSignal, inFlight.controller.signal]) : lineSignal;
      if (isSuperseded()) return null;
      const productionStart = Date.now();
      let inputs = prefetchedInput;
      if (inputs && inputs.analysisRevision !== analysisRevision) {
        const resolvedNow = plan.spans.length ? resolveLineSpeakerFromSpans(line, plan.spans) : null;
        if (resolvedNow && (resolvedNow.speaker !== inputs.speakerUsed || Boolean(resolvedNow.overlap) !== inputs.overlapUsed)) {
          line.speaker = resolvedNow.speaker;
          line.overlap = resolvedNow.overlap;
          inputs = null;
        } else if (line.speaker !== inputs.speakerUsed || Boolean(line.overlap) !== inputs.overlapUsed) {
          inputs = null;
        }
      }
      for (let pass = 0; pass < 3; pass++) {
        if (isSuperseded()) return null;
        if (!inputs) {
          const evictionBefore = refEvictionEpoch;
          const revBefore = analysisRevision;
          const preparedInputs = await prepareAudioInputs(line);
          if (isSuperseded()) return null;
          const resolvedAfter = analysisRevision !== revBefore && plan.spans.length
            ? resolveLineSpeakerFromSpans(line, plan.spans)
            : null;
          const speakerDrifted = Boolean(
            resolvedAfter && (
              resolvedAfter.speaker !== preparedInputs.speakerUsed
              || Boolean(resolvedAfter.overlap) !== preparedInputs.overlapUsed
            )
          );
          if (refEvictionEpoch !== evictionBefore || line.speaker !== preparedInputs.speakerUsed || Boolean(line.overlap) !== preparedInputs.overlapUsed || speakerDrifted) {
            if (resolvedAfter) {
              line.speaker = resolvedAfter.speaker;
              line.overlap = resolvedAfter.overlap;
            }
            continue;
          }
          inputs = preparedInputs;
        }
        break;
      }
      if (!inputs) {
        if (isSuperseded()) return null;
        inputs = await prepareAudioInputs(line);
      }
      if (isSuperseded()) return null;
      let { prepared } = inputs;
      const { archived, stableAudioKey, referenceBlob, refKey, key, emotionBlob, emotionKey, usedFallbackVoice, usedSharedVoice, refMeta, speakerUsed } = inputs;
      if (inFlight) {
        inFlight.speaker = speakerUsed;
        inFlight.usedSharedVoice = Boolean(usedSharedVoice);
        inFlight.refMeta = refMeta || null;
      }
      // One GPU synthesis at a time; hide next-line I/O beneath that request.
      if (ttsConcurrency === 1) {
        const following = lines.filter(l => pending.has(l.id));
        const nextLine = following.find(l => l.end > currentPlayhead) ?? following[0];
        const resplitFloor = isStreamMode || audioOnly ? 0 : (playbackFrom ?? currentPlayhead);
        if (nextLine && earliestResplitAfter(resplitFloor) >= nextLine.start && (!waitForOfflineDiarization || isLineCoveredByDiarization(nextLine))) {
          prefetchInputs(nextLine);
        }
      }

      if (archived) {
        prepared = await prepareClip(line, lines.indexOf(line), archived.blob, archived.audioSeconds);
        if (isSuperseded()) return null;
        archiveLinesReused.add(line);
      }
      let ttsContentKey, storeReferences = false;
      if (!prepared) {
        ttsContentKey = await dubKey({
          zh: String(line.zh || '').trim(),
          tts: ttsAudioIdentity(settings.tts),
          reference: refKey,
          emotion: emotionKey,
          version: `${INTERPRET_VERSION}:tts-content`,
        });
        const cachedContent = await cacheGet(ttsContentKey);
        if (isSuperseded()) return null;
        if (cachedContent?.blob) {
          try {
            await cachedContent.blob.slice(0, 16).arrayBuffer();
            const seconds = cachedContent.audioSeconds || (await measureAudioDuration(cachedContent.blob));
            if (isSuperseded()) return null;
            if (seconds > 0 && Number.isFinite(seconds)) {
              prepared = await prepareClip(line, lines.indexOf(line), cachedContent.blob, seconds);
              if (isSuperseded()) return null;
              storeReferences = true;
            }
          } catch {
            lineSignal.throwIfAborted();
            if (isSuperseded()) return null;
            prepared = null;
          }
        }
      }

      const wasReused = Boolean(prepared?.blob);
      if (!prepared) {
        if (isSuperseded()) return null;
        status(`正在准备中文配音 ${ready.size + 1}/${lines.length}…`);
        try {
          const output = await retryInterpretRequest(s => (opts.synthesizeTts || synthesizeTts)(settings.tts, line.zh, { signal: s, referenceBlob, emotionBlob, lang: settings.tts.lang || 'ZH' }), {
            signal: effectiveSignal, stage: 'Index-TTS 配音', trace: { start: line.start, end: line.end }, attempts: realtime ? 2 : 3, timeoutMs: opts.ttsTimeoutMs ?? 90000,
            onRetry: ({ attempt, attempts }) => status(`正在重试当前句配音（第 ${attempt + 1}/${attempts} 次），已完成内容保留…`),
          });
          if (isSuperseded()) return null;
          if (!output?.blob) throw new Error('配音生成失败');
          const seconds = await withInterpretDeadline(() => measureAudioDuration(output.blob), effectiveSignal, 5000, { stage: '配音时长解码' });
          if (isSuperseded()) return null;
          if (!(seconds > 0) || !Number.isFinite(seconds)) throw new Error('配音时长无效');
          prepared = await prepareClip(line, lines.indexOf(line), output.blob, seconds);
          if (isSuperseded()) return null;
          storeReferences = await cacheSet(ttsContentKey, { blob: output.blob, audioSeconds: seconds, zh: line.zh }) !== false;
        } catch (error) {
          lineSignal.throwIfAborted();
          if (isSuperseded()) return null;
          plan.incompleteAudio = true;
          const ttsMessage = String(error?.message || '');
          const errorCode = /无法连接|failed to fetch|fetch failed|ECONNREFUSED|network/i.test(ttsMessage)
            ? 'TTS_UNREACHABLE'
            : (error?.code === 'INTERPRET_TIMEOUT' || /超时|timeout|timed out/i.test(ttsMessage))
              ? 'TTS_TIMEOUT'
              : /时长无效|生成失败/.test(ttsMessage) ? 'TTS_BAD_AUDIO' : 'TTS_FAILED';
          const httpStatus = Number(error?.status ?? error?.statusCode);
          debugLog('tts.failed', {
            level: 'error', component: 'tts', errorCode,
            message: ttsMessage.slice(0, 300),
            ...(Number.isFinite(httpStatus) && httpStatus >= 100 && httpStatus < 600 ? { status: httpStatus } : {}),
            start: line.start, end: line.end,
            audioOnly: Boolean(audioOnly),
            transient: isTransientInterpretError(error),
          });
          if (audioOnly && isTransientInterpretError(error)) {
            throw new Error(`配音连续请求失败，本次处理已停止。已保留完成的分段，服务恢复后可重新处理。原因：${error.message}`, { cause: error });
          }
          ready.set(line.id, { ...line, slotEnd: line.end, fallbackOriginal: true });
          const failure = audioOnly || isStreamMode ? '本句配音未能生成。' : '本句配音重试失败，播放到该句时将暂停画面，请重试同传。';
          emit({ type: 'warn', message: `${failure} ${error.message}` });
          emit({ type: 'dub_gap', start: line.start, end: line.end, reason: 'tts-failed' });
          return null;
        }
      }
      if (isSuperseded()) return null;
      // Real-time delivery must not retranslate and re-synthesize an already
      // usable clip. Fit its measured duration when playing; never discard it.
      productionLatency = Math.max(productionLatency * .8, (Date.now() - productionStart) / 1000);
      emit({ type: 'metric', stage: 'tts-ready', durationMs: Date.now() - productionStart,
        audioSeconds: prepared.audioSeconds, sourceSeconds: line.end - line.start, holdSeconds: prepared.holdSeconds, reused: wasReused });
      if (!isSuperseded()) {
        if (usedFallbackVoice) prepared = { ...prepared, fallbackVoice: true };
        if (storeReferences) {
          const { blob: _audio, backgroundBlob, ...metadata } = prepared;
          const reference = { ...metadata, audioRefKey: ttsContentKey };
          if (plan.background && backgroundBlob) {
            const backgroundRefKey = `${key}:bg`;
            const bgSaved = await cacheSet(backgroundRefKey, { backgroundBlob, __dubAudioRef: true });
            if (isSuperseded()) return null;
            if (bgSaved !== false) reference.backgroundRefKey = backgroundRefKey;
            else reference.backgroundBlob = backgroundBlob;
          }
          await cacheSet(key, reference);
          if (isSuperseded()) return null;
          // Never poison stableAudioKey (which omits refKey) when a known speaker fell back to another/fixed voice.
          if (!usedFallbackVoice) await cacheSet(stableAudioKey, reference);
          if (isSuperseded()) return null;
        }
        if (wasReused) reused++;
        else generated++;
        ready.set(line.id, prepared);
        emit({ type: 'generation_progress', reused, generated, ready: ready.size, total: lines.length,
          covered: progressive ? coveredUntil(0) : source.duration, duration: source.duration });
        emit({
          type: 'dub_segment',
          segment: {
            id: line.id,
            zh: line.zh,
            src: line.src,
            speaker: line.speaker,
            start: line.start,
            end: prepared.slotEnd || line.end,
            blob: prepared.blob,
            duration: prepared.audioSeconds || 0,
          },
        });
        if (isStreamMode && streamPlayer && ttsOn) {
          return {
            id: line.id,
            zh: line.zh,
            src: line.src,
            speaker: line.speaker,
            start: line.start,
            end: prepared.slotEnd || line.end,
            blob: prepared.blob,
            duration: prepared.audioSeconds || 0,
          };
        }
      }
      return null;
    };
    const activeWorkers = new Set();
    const productionAbort = new AbortController();
    const streamPendingSegments = [];
    const hasEarlierStreamWork = start => {
      const floor = Math.max(0, Number(opts.startAt) || 0);
      if (earliestResplitAfter(floor) < start - 1e-3) return true;
      for (const item of lines) {
        if (item.end > floor + 1e-3 && item.start < start - 1e-3 && (pending.has(item.id) || inFlightProduction.has(item.id))) return true;
      }
      return false;
    };
    flushStreamQueue = () => {
      if (!isStreamMode || !streamPlayer || !ttsOn) return;
      streamPendingSegments.sort((a, b) => a.start - b.start || a.end - b.end);
      while (streamPendingSegments.length) {
        const next = streamPendingSegments[0];
        if (hasEarlierStreamWork(next.start)) break;
        streamPendingSegments.shift();
        void streamPlayer.enqueue(next);
      }
    };
    const enqueueStreamSegment = segment => {
      if (!segment || !isStreamMode || !streamPlayer || !ttsOn) return;
      streamPendingSegments.push(segment);
      flushStreamQueue();
    };
    const abortProduction = () => productionAbort.abort(signal.reason);
    if (signal.aborted) abortProduction(); else signal.addEventListener('abort', abortProduction, { once: true });
    production = (async () => {
      try {
        while (!signal.aborted) {
        const audioPlayhead = Number(opts.getAudioPlayhead?.()) || 0;
        const livePlayhead = Math.max(
          isStreamMode && streamPlayer ? streamPlayer.getCurrentSourceTime() : playhead,
          audioPlayhead
        );
        const unheardNext = !audioOnly && !isStreamMode && playbackFrom !== undefined
          ? lines.find(l => l.end > playbackFrom && !completed.has(l.id))
          : null;
        const currentPlayhead = unheardNext ? Math.min(livePlayhead, unheardNext.start) : livePlayhead;
        const resplitFloor = isStreamMode || audioOnly ? 0 : (playbackFrom ?? currentPlayhead);
        if (ttsConcurrency > 1) {
          if (productionFailure) break;
          if (activeWorkers.size >= ttsConcurrency) { await Promise.race(activeWorkers); continue; }
          if (!pending.size) {
            if (activeWorkers.size === 0 && inFlightProduction.size === 0) {
              if (!emittedDubComplete && !hasPendingResplit() && lines.length > 0 && (progressive ? coveredUntil(0) >= source.duration : true)) {
                await saveCompletedPlan();
                emittedDubComplete = true;
                emit({ type: plan.incompleteRecognition || plan.incompleteTranslation || plan.incompleteAudio ? 'dub_partial' : 'dub_complete', totalLines: lines.length, duration: source.duration });
              }
              await waitAnalysisOrSleep(100);
            } else await Promise.race([...activeWorkers, sleep(50)]);
            continue;
          }
          const candidates = lines.filter(l => pending.has(l.id));
          const line = candidates.find(l => l.end > currentPlayhead) ?? candidates[0];
          const resplitBefore = earliestResplitAfter(resplitFloor);
          if (resplitBefore < line.start) {
            await waitResplitOrSleep(40);
            continue;
          }
          if (ttsOn && line.translationStatus !== 'failed' && !isLineCoveredByDiarization(line)) {
            if (waitForOfflineDiarization) {
              if (diarizationTimedOutRev !== analysisRevision && await waitForDiarizationAt(line.end)) {
                continue;
              }
            } else if (realtime && !opts.generateFull) {
              const firstUpcoming = lines.find(l => l.end > currentPlayhead);
              const readyAnchor = firstUpcoming ? Math.max(currentPlayhead, firstUpcoming.start) : currentPlayhead;
              const hasReadyUpcoming = lines.some(l => l.end > currentPlayhead && ready.has(l.id));
              const readyAhead = hasReadyUpcoming ? continuousReadySeconds(lines, ready, readyAnchor, source.duration) : 0;
              const undiarizedAhead = Math.max(30, (Number(settings.tts?.bufferSeconds) || 30) * Math.max(1, currentPlaybackRate));
              if (readyAhead >= undiarizedAhead) {
                await waitAnalysisOrSleep(100);
                continue;
              }
              if (activeWorkers.size >= 1) {
                const waiter = createCancelableWait(analysisWaiters, 100);
                try { await Promise.race([...activeWorkers, waiter.promise]); } finally { waiter.cancel(); }
                continue;
              }
            }
          }
          pending.delete(line.id);
          if (!ttsOn) {
            ready.set(line.id, { ...line, slotEnd: line.end });
            generated++;
            emit({ type: 'generation_progress', reused, generated, ready: ready.size, total: lines.length, covered: progressive ? coveredUntil(0) : source.duration, duration: source.duration });
            continue;
          }
          if (line.translationStatus === 'failed') {
            ready.set(line.id, { ...line, slotEnd: line.end, fallbackOriginal: true });
            emit({ type: 'dub_gap', start: line.start, end: line.end, reason: line.failureReason });
            flushStreamQueue();
            continue;
          }
          const streaming = isStreamMode && streamPlayer && ttsOn;
          const inFlight = { line, controller: new AbortController(), superseded: false };
          inFlightProduction.set(line.id, inFlight);
          const worker = (async () => {
            let segment = null;
            try { segment = await produceLine(line, productionAbort.signal, null, currentPlayhead, inFlight); }
            catch (error) {
              if (!productionFailure) { productionFailure = error; productionAbort.abort(error); notifyAnalysis(); notifyResplit(); }
            } finally {
              if (inFlightProduction.get(line.id) === inFlight) inFlightProduction.delete(line.id);
              if (streaming) {
                if (segment) enqueueStreamSegment(segment);
                else flushStreamQueue();
              }
            }
          })().finally(() => activeWorkers.delete(worker));
          activeWorkers.add(worker);
          continue;
        }
        if (!pending.size) {
          if (inFlightProduction.size === 0 && !emittedDubComplete && !hasPendingResplit() && lines.length > 0 && (progressive ? coveredUntil(0) >= source.duration : true)) {
            await saveCompletedPlan();
            emittedDubComplete = true;
            emit({ type: plan.incompleteRecognition || plan.incompleteTranslation || plan.incompleteAudio ? 'dub_partial' : 'dub_complete', totalLines: lines.length, duration: source.duration });
          }
          await waitAnalysisOrSleep(100);
          continue;
        }
        // Seek changes priority, never discards completed work.
        const candidates = lines.filter(l => pending.has(l.id));
        const line = candidates.find(l => l.end > currentPlayhead) ?? candidates[0];
        const resplitBefore = earliestResplitAfter(resplitFloor);
        if (resplitBefore < line.start) {
          await waitResplitOrSleep(40);
          continue;
        }
        if (ttsOn && line.translationStatus !== 'failed' && !isLineCoveredByDiarization(line)) {
          if (waitForOfflineDiarization) {
            if (diarizationTimedOutRev !== analysisRevision && await waitForDiarizationAt(line.end)) {
              continue;
            }
          } else if (realtime && !opts.generateFull) {
            const firstUpcoming = lines.find(l => l.end > currentPlayhead);
            const readyAnchor = firstUpcoming ? Math.max(currentPlayhead, firstUpcoming.start) : currentPlayhead;
            const hasReadyUpcoming = lines.some(l => l.end > currentPlayhead && ready.has(l.id));
            const readyAhead = hasReadyUpcoming ? continuousReadySeconds(lines, ready, readyAnchor, source.duration) : 0;
            const undiarizedAhead = Math.max(30, (Number(settings.tts?.bufferSeconds) || 30) * Math.max(1, currentPlaybackRate));
            if (readyAhead >= undiarizedAhead) {
              await waitAnalysisOrSleep(100);
              continue;
            }
          }
        }
        pending.delete(line.id);
        if (!ttsOn) {
          ready.set(line.id, { ...line, slotEnd: line.end });
          generated++;
          emit({ type: 'generation_progress', reused, generated, ready: ready.size, total: lines.length, covered: progressive ? coveredUntil(0) : source.duration, duration: source.duration });
          continue;
        }
        if (line.translationStatus === 'failed') {
          ready.set(line.id, { ...line, slotEnd: line.end, fallbackOriginal: true });
          emit({ type: 'dub_gap', start: line.start, end: line.end, reason: line.failureReason });
          flushStreamQueue();
          continue;
        }
        const inFlight = { line, controller: new AbortController(), superseded: false };
        inFlightProduction.set(line.id, inFlight);
        try {
          let prefetchedInput = null;
          if (prefetched) {
            const previous = prefetched;
            prefetched = null;
            const result = await previous.result;
            signal.throwIfAborted();
            if (inFlight.superseded || !lines.includes(line)) continue;
            if (previous.line === line && previous.speaker === line.speaker && previous.overlap === Boolean(line.overlap) && previous.refEvictionEpoch === refEvictionEpoch) {
              if (result.error) throw result.error;
              prefetchedInput = result.value;
            }
          }
          if (inFlight.superseded || !lines.includes(line)) continue;
          const segment = await produceLine(line, signal, prefetchedInput, currentPlayhead, inFlight);
          if (segment) enqueueStreamSegment(segment);
        } finally {
          if (inFlightProduction.get(line.id) === inFlight) inFlightProduction.delete(line.id);
          flushStreamQueue();
        }
      }
      if (activeWorkers.size) await Promise.allSettled([...activeWorkers]);
      if (productionFailure) throw productionFailure;
      } finally {
        signal.removeEventListener('abort', abortProduction);
      }
    })().catch(error => { productionError = error; });
    if (audioOnly) {
      // Generation follows the audio playhead, never the paused video's clock.
      while (!signal.aborted) {
        if (productionError) throw productionError;
        playhead = Number(opts.getAudioPlayhead?.()) || 0;
        if (pending.size === 0 && activeWorkers.size === 0 && inFlightProduction.size === 0 && !hasPendingResplit() && ready.size >= lines.length &&
            (!progressive || coveredUntil(0) >= source.duration)) {
          await saveCompletedPlan();
          emit({ type: plan.incompleteRecognition || plan.incompleteTranslation || plan.incompleteAudio ? 'dub_partial' : 'dub_complete', totalLines: lines.length, duration: source.duration });
          break;
        }
        await sleep(60);
      }
    } else if (isStreamMode && streamPlayer) {
      status('正在流式播报中文译音（已开启无间隔连续播放）…');
      await speaker(wantOriginalAudio()).catch(() => {});

      while (!signal.aborted) {
        if (productionError) throw productionError;
        const streamSourceTime = streamPlayer.getCurrentSourceTime();
        playhead = streamSourceTime;

        await speaker(wantOriginalAudio()).catch(() => {});

        const allProduced = pending.size === 0 && activeWorkers.size === 0 && inFlightProduction.size === 0 && !hasPendingResplit() && ready.size >= lines.length && (progressive ? coveredUntil(playhead) >= source.duration : true);
        if (allProduced) {
          flushStreamQueue();
          await saveCompletedPlan();
        }
        if (allProduced && !streamPlayer.streamClosed) {
          flushStreamQueue();
          streamPlayer.closeStream();
        }

        if (allProduced && streamPlayer.state === 'idle' && streamPlayer.queue.length === 0 && streamPlayer.scheduledItems.length === 0) {
          break;
        }

        await sleep(60);
      }
    } else {
    let buffering = true;
    let refill = false, waitSince = 0;
    while (!signal.aborted) {
      if (productionError) throw productionError;
      const state = await read();
      if (signal.aborted) break;
      playhead = state.currentTime;
      if (playbackFrom === undefined || state.seekRevision !== revision) playbackFrom = playhead;
      if (revision !== undefined && state.seekRevision !== revision) {
        clearAudio(); completed.clear(); buffering = true; refill = false; waitSince = 0; translationContext.reset();
        status('已跳转，正在读取对应位置的配音缓存…');
      }
      revision = state.seekRevision;
      if (state.seeking) { active?.pause(); await sleep(50); continue; }
      if (pending.size === 0 && activeWorkers.size === 0 && inFlightProduction.size === 0 && !hasPendingResplit() && ready.size >= lines.length && (!progressive || coveredUntil(0) >= source.duration)) await saveCompletedPlan();
      // Only an explicit seek can discard unheard sentences. Timer/injection
      // delays and overlapping cues must not move the delivery cursor forward.
      currentIndex = lines.findIndex(l => l.end > playbackFrom && !completed.has(l.id));
      const resplitBarrier = earliestResplitAfter(playbackFrom ?? playhead);
      if (state.ended && !active && currentIndex < 0 && !hasPendingResplit() && (!progressive || coveredUntil(playhead) >= source.duration)) break;
      const quietUntil = (!active && progressive && !full && resplitBarrier > playhead + .04 && (currentIndex < 0 || lines[currentIndex].start > playhead + .04))
        ? knownQuietUntil(playhead, { lines, subtitles: source?.subtitles, spans: plan?.spans, subtitlesComplete: source?.subtitlesComplete === true })
        : null;
      if (quietUntil) {
        buffering = false;
        lastWaitText = '';
        await speaker(ttsOn ? true : wantOriginalAudio(), state);
        if (!state.userPaused && !state.ended) await resume();
        if (stageHint !== '无台词，播放原声') {
          shown = null;
          status('无台词，播放原声');
        }
        await sleep(state.userPaused ? 400 : 50);
        continue;
      }
      const knownEnd = Math.min(progressive ? coveredUntil(playhead) : source.duration, resplitBarrier);
      const rate = Math.max(.25, Number(state.playbackRate) || 1);
      currentPlaybackRate = rate;
      if ((progressive || resplitBarrier < Infinity) && knownEnd <= playhead && playhead < source.duration && !active) {
        if (!buffering) refill = true;
        buffering = true;
      }
      const isPureAudio = false; // Video sync never changes mode based on another player.
      if (buffering) {
        const ahead = Math.min(continuousReadySeconds(lines, ready, playhead, source.duration), Math.max(0, knownEnd - playhead)) / rate;
        const bufferTarget = realtime ? bufferingTarget({ refill, configured: target, latencySeconds: productionLatency, playbackRate: rate, remaining: source.duration - playhead }) : target;
        const nextReady = currentIndex >= 0 && lines[currentIndex].start < resplitBarrier && ready.has(lines[currentIndex].id);
        // Start with the first complete utterance. A refill deadline relaxes the
        // waterline, never advances past speech whose request is still pending.
        const waited = waitSince && Date.now() - waitSince >= (opts.playbackWaitMs ?? 8000);
        const enough = full ? (!hasPendingResplit() && ready.size === lines.length) :
          (realtime && nextReady && (!refill || waited)) || ahead >= Math.min(bufferTarget, (source.duration - playhead) / rate);
        if (!enough) {
          if (!waitSince || state.userPaused) waitSince = Date.now();
          if (!isPureAudio) {
            await hold(state);
            showWait(full ? `画面已暂停，等待完整配音 ${ready.size}/${lines.length}…` : `画面已暂停，连续配音缓冲 ${Math.floor(ahead)}/${bufferTarget} 秒…`);
          }
          await sleep(100); continue;
        }
        if (waitSince) emit({ type: 'metric', stage: 'buffer-wait', durationMs: Date.now() - waitSince });
        waitSince = 0; buffering = false;
        refill = false; lastWaitText = '';
      }
      const next = currentIndex < 0 ? null : lines[currentIndex];
      if (!active && next && playhead >= next.start - .04) {
        let item = ready.get(next.id);
        if (!item) { buffering = true; refill = true; if (!isPureAudio) await hold(state); continue; }
        // Refit even cached audio against the currently known next turn. Never
        // borrow unprocessed time; later windows may contain another speaker.
        if (ttsOn && item.audioSeconds > 0) {
          const nextStart = lines[currentIndex + 1]?.start ?? knownEnd;
          item = { ...item, ...fitDub(next, item.audioSeconds, Math.min(nextStart, knownEnd)) };
          ready.set(next.id, item);
        }
        if (ttsOn && item.fallbackOriginal) {
          await hold(state);
          throw new Error(`该句${item.translationStatus === 'failed' ? '翻译' : '配音'}失败，画面已暂停，请重试同传（${Math.floor(item.start)} 秒）。`);
        }
        if (!ttsOn) {
          completed.add(item.id);
          shown = item.id; emit({ type: 'line', ...item });
        } else if (isPureAudio) {
          // In pure audio mode, StreamingAudioPlayer handles dub playback.
          // Do not play active audio through the video element loop.
          shown = item.id;
        } else {
          clearBackground();
          if (item.backgroundBlob) {
            backgroundUrl = URL.createObjectURL(item.backgroundBlob);
            background = (opts.createAudio || (url => new Audio(url)))(backgroundUrl);
            backgroundStart = item.start;
            background.volume = .65;
            background.preservesPitch = true;
          }
          activeUrl = URL.createObjectURL(item.blob);
          active = (opts.createAudio || (url => new Audio(url)))(activeUrl);
          active.preservesPitch = true;
          active.dubItem = item;
          const owner = active;
          active.onended = () => { if (active !== owner) return; completed.add(item.id); clearAudio(false); };
          active.onerror = () => { if (active !== owner) return; productionError = new Error('中文配音播放失败'); clearAudio(); };
          shown = item.id; emit({ type: 'line', ...item, blob: undefined });
        }
      }
      const speechNow = lines.some(l => l.start <= playhead && l.end > playhead);
      if (shown && !active && !speechNow && !isPureAudio) {
        shown = null;
        lastWaitText = '';
        emit({ type: 'status', clearLine: true, message: '间奏 / 停顿', hint: '' });
      }
      if (!isPureAudio) {
        await speaker(wantOriginalAudio(), state);
      }
      let controlChanged = false;
      const voice = active;
      if (state.userPaused || state.readyState < 3 && !held && !state.ended) {
        active?.pause();
      } else if (voice) {
        if (playhead >= voice.dubItem.slotEnd) controlChanged = await hold(state);
        else if (!state.ended) controlChanged = await resume();
        // Audio may end, fail, or be replaced while the video command is pending.
        if (active !== voice || signal.aborted) continue;
        voice.playbackRate = Math.min(4, Math.max(.25, (Number(state.playbackRate) || 1) * voice.dubItem.rate));
        if (voice.paused) {
          try {
            await withInterpretDeadline(() => active === voice ? voice.play() : undefined, signal, 15000, { stage: '音频播放启动' });
            if (!firstPlay && active === voice) { firstPlay = true; emit({ type: 'metric', stage: 'first-play', durationMs: Date.now() - startedAt }); }
          } catch (error) { if (active === voice || signal.aborted) throw error; }
        }
      } else {
        if (!isPureAudio) {
          controlChanged = await resume();
        }
      }
      const accompaniment = background;
      if (accompaniment) {
        const live = controlChanged ? await read() : state;
        if (background !== accompaniment || signal.aborted) continue;
        if (live.paused || live.seeking || live.userPaused || !speechNow || opts.wantOriginalAudio?.()) accompaniment.pause();
        else {
          if (Number.isFinite(accompaniment.duration)) {
            const offset = Math.max(0, Math.min(accompaniment.duration, live.currentTime - backgroundStart));
            if (Math.abs(accompaniment.currentTime - offset) > .15) accompaniment.currentTime = offset;
          }
          accompaniment.playbackRate = Math.max(.25, Math.min(4, Number(live.playbackRate) || 1));
          if (accompaniment.paused && !accompaniment.ended) {
            try {
              await withInterpretDeadline(() => background === accompaniment ? accompaniment.play() : undefined, signal, 15000, { stage: '音频播放启动' });
            } catch (error) { if (background === accompaniment || signal.aborted) throw error; }
          }
        }
      }
      await sleep(state?.userPaused ? 400 : 50);
    }
    }
    signal.throwIfAborted();
    if (plan.incompleteRecognition) emit({ type: 'warn', message: '部分原声无法可靠识别，已跳过；可重试补全，已完成分段会复用，当前结果未标记为完整音频。' });
    return { mode: 'audio', lines, captions: linesToCaptions(lines), prepared: ready.size, streamPlayer,
      complete: !plan.incompleteRecognition && !plan.incompleteTranslation && !plan.incompleteAudio };
  } catch (error) {
    failed = !opts.signal?.aborted;
    // Fail closed before restoring the original track or waiting for workers.
    if (failed && watching && !audioOnly && !isStreamMode) {
      await video('control', { action: 'pause', system: true }).catch(() => {});
    }
    throw error;
  } finally {
    controller.abort(); preparing = false; clearAudio();
    streamPlayer?.stop();
    await preparationMonitor;
    await Promise.all([production, planning, resplitJob]);
    if (!fullyPrepared) await saveProgress?.({ force: true });
    if (watching) {
      const state = await read().catch(() => null);
      if (muted || state?.silenced || manuallyMuted) await video('restore').catch(() => {});
      if (!failed && !audioOnly && !isStreamMode && held && state && !state.userPaused && !state.ended) await video('control', { action: 'play', system: true }).catch(() => {});
      await video('unwatch').catch(() => {});
    }
    await source?.close();
    opts.signal?.removeEventListener('abort', stop);
    await archiveJob;
    await closeDecodeContext();
    maybePruneDubCache();
  }
}
