import { endsSentence } from './dub-sentences.js';

/** Source time is immutable. Translation IDs retain a complete audit trail. */
export function validateAnalysis(analysis, duration) {
  if (!analysis || Math.abs(analysis.duration - duration) > .1 || !Array.isArray(analysis.spans)) throw new Error('声音时间轴与视频不一致');
  let cursor = 0;
  for (const s of analysis.spans) {
    if (!Number.isFinite(s.start) || !Number.isFinite(s.end) || Math.abs(s.start - cursor) > .05 || s.end <= s.start || s.end > duration + .05 || !['speech','unknown','silence','music'].includes(s.kind)) throw new Error('声音时间轴存在缺口');
    cursor = s.end;
  }
  if (Math.abs(cursor - duration) > .05) throw new Error('声音时间轴不完整');
  return analysis.spans;
}

export function recognitionWindows(spans, maxSeconds = 30) {
  const out = [];
  for (const span of spans) {
    if (['silence', 'music'].includes(span.kind)) continue;
    let cursor = span.start;
    while (cursor < span.end) {
      const prev = out.at(-1);
      const join = prev && Math.abs(prev.end - cursor) < .01 && prev.speaker === span.speaker && !prev.overlap && !span.overlap && prev.end - prev.start < maxSeconds;
      const end = Math.min(span.end, (join ? prev.start : cursor) + maxSeconds);
      if (join) prev.end = end;
      else out.push({ ...span, start: cursor, end });
      cursor = end;
    }
  }
  return out;
}

// Older subtitle caches labeled every speaker spk:0. Only acoustic analysis
// can establish a shared voice identity; otherwise keep references per cue.
export function subtitleSpeaker(cue, spans, index) {
  const cueDur = Math.max(0, Number(cue.end) - Number(cue.start));
  const speakerDur = new Map();
  let overlapDur = 0;
  for (const s of spans) {
    if (['silence', 'music'].includes(s.kind)) continue;
    const ov = Math.min(cue.end, s.end) - Math.max(cue.start, s.start);
    if (!(ov > 0)) continue;
    if (s.overlap) overlapDur += ov;
    else if (s.speaker) speakerDur.set(s.speaker, (speakerDur.get(s.speaker) || 0) + ov);
  }
  const unassigned = `unassigned:subtitle:${index}`;
  if (!speakerDur.size) return { speaker: unassigned, dominantSpeaker: null, overlap: overlapDur > 0, crossSpeaker: false };
  const labeledDur = [...speakerDur.values()].reduce((n, d) => n + d, 0);
  const [[topSpk, topDur]] = [...speakerDur.entries()].sort((a, b) => b[1] - a[1]);
  const otherDur = labeledDur - topDur;
  // Tolerate a 0.05s edge sliver at a partial-diarization boundary, but still attribute short cues.
  const minSpeech = Math.min(0.25, cueDur * 0.2);
  const overlap = overlapDur >= 0.5 && overlapDur >= labeledDur * 0.25;
  const crossSpeaker = speakerDur.size > 1 && !(otherDur < 0.45 && topDur >= otherDur * 3);
  const dominantSpeaker = topDur >= minSpeech ? topSpk : null;
  const known = !overlap && !crossSpeaker && Boolean(dominantSpeaker);
  return { speaker: known ? topSpk : unassigned, dominantSpeaker, overlap, crossSpeaker };
}

/**
 * Accept container-vs-PCM duration drift (up to 3s) by normalizing the span
 * edges; validateAnalysis stays strict for callers that need exact agreement.
 */
export function reconcileAnalysisDuration(analysis, duration) {
  if (!analysis || !(Number.isFinite(analysis.duration) && analysis.duration > 0) || !Array.isArray(analysis.spans)) throw new Error('声音时间轴与视频不一致');
  validateAnalysis(analysis, analysis.duration);
  if (!(Number.isFinite(duration) && duration > 0) || Math.abs(analysis.duration - duration) <= .1) return analysis.spans;
  if (Math.abs(analysis.duration - duration) > 3) throw new Error('声音时间轴与视频不一致');
  let normalized;
  if (analysis.duration > duration) {
    normalized = analysis.spans.filter(s => s.start < duration).map(s => ({ ...s }));
    const last = normalized.at(-1);
    if (last) last.end = Math.min(last.end, duration);
  } else {
    normalized = analysis.spans.map(s => ({ ...s }));
    const last = normalized.at(-1);
    if (last && duration - analysis.duration <= .5 && ['unknown', 'silence', 'music'].includes(last.kind)) last.end = duration;
    else normalized.push({ start: analysis.duration, end: duration, kind: 'unknown', speaker: null, speakers: [], overlap: false });
  }
  validateAnalysis({ ...analysis, duration, spans: normalized }, duration);
  return normalized;
}

// Keep each subtitle whole at preparation boundaries, rather than translating
// the same text once on each side of the boundary.
/** A known stretch with no speech. Unknown time stays null so playback keeps waiting. */
export function knownQuietUntil(time, { lines, subtitles, spans, subtitlesComplete = false } = {}) {
  lines ||= []; subtitles ||= []; spans ||= [];
  const t = Number(time) || 0;
  if (lines.some(line => line.start <= t + .04 && line.end > t)) return null;
  const ordered = [...spans].sort((a, b) => a.start - b.start);
  const current = ordered.find(span => span.start <= t && span.end > t);
  if (current && !['silence', 'music'].includes(current.kind)) return null;
  let end = t;
  if (current) {
    end = current.end;
    for (const span of ordered) {
      if (span.end <= end) continue;
      if (span.start > end + .001 || !['silence', 'music'].includes(span.kind)) break;
      end = span.end;
    }
  } else if (subtitlesComplete) {
    const next = subtitles.filter(c => String(c.src || c.text || '').trim() && c.end > t).sort((a, b) => a.start - b.start)[0];
    if (!next || next.start <= t + .04) return null;
    end = next.start;
    const conflict = ordered.find(span => span.end > t && span.start < end && !['silence', 'music'].includes(span.kind));
    if (conflict) end = Math.min(end, Math.max(t, conflict.start));
  }
  for (const cue of [...lines, ...subtitles]) {
    if (cue.end > t && cue.start < end) end = Math.max(t, cue.start);
  }
  return end > t + .001 ? end : null;
}

/** Subtitle absence is evidence only for an explicitly complete track. */
export function subtitleLeadGap(cues, start, duration, { spans = [], subtitlesComplete = false } = {}) {
  const from = Number(start) || 0;
  if (!(duration > from)) return null;
  const next = (cues || []).filter(c => String(c.src || c.text || '').trim() && c.end > from).sort((a, b) => a.start - b.start)[0];
  if (next && next.start <= from + .001) return null;
  let end = subtitlesComplete ? Math.min(next?.start ?? duration, duration)
    : knownQuietUntil(from, { spans, subtitles: cues });
  if (!(end > from)) return null;
  const conflict = spans.filter(s => s.end > from && s.start < end && !['silence', 'music'].includes(s.kind)).sort((a, b) => a.start - b.start)[0];
  if (conflict) end = Math.min(end, Math.max(from, conflict.start));
  return end > from + .001 ? { kind: next ? 'gap' : 'rest', end } : null;
}

export function subtitleWindowEnd(cues, start, desiredEnd, duration) {
  let end = Math.min(desiredEnd, duration);
  for (;;) {
    const extended = cues.reduce((last, c) => c.end > start && c.start < end ? Math.max(last, Math.min(duration, c.end)) : last, end);
    if (extended <= end) return end;
    end = extended;
  }
}

/** Extends a window end so a sentence that is unfinished at the edge is completed (bounded by maxExtra/maxEnd/gap/speaker). */
export function subtitleSentenceWindowEnd(cues, start, desiredEnd, duration, { maxExtra = 10, maxGap = .6, maxSentenceSeconds = 20, maxEnd = duration } = {}) {
  let end = subtitleWindowEnd(cues, start, desiredEnd, duration);
  const ceiling = Math.min(duration, maxEnd, end + maxExtra);
  const ordered = cues.filter(c => String(c.src ?? c.text ?? '').trim() && c.end > start && c.start < ceiling + 1e-6)
    .sort((a, b) => a.start - b.start || a.end - b.end);
  let tailIndex = -1;
  ordered.forEach((c, i) => { if (c.start < end) tailIndex = i; });
  if (tailIndex < 0) return end;
  const unknown = s => !s || String(s).startsWith('unassigned:');
  const textOf = c => c.src || c.text || '';
  let tail = ordered[tailIndex];
  // Walk back to where the unfinished sentence began so maxSentenceSeconds bounds the whole run.
  let first = tail;
  for (let i = tailIndex - 1; i >= 0 && !endsSentence(textOf(ordered[i])) && ordered[i].end > start && first.start - ordered[i].end <= maxGap + 1e-6; i--) first = ordered[i];
  for (let i = tailIndex + 1; i < ordered.length; i++) {
    const next = ordered[i];
    if (endsSentence(textOf(tail))) break;
    if (next.start - tail.end > maxGap + 1e-6) break;
    if (next.end > ceiling + 1e-6) break;
    if (next.end - first.start > maxSentenceSeconds + 1e-6) break;
    if (tail.overlap || next.overlap) break;
    if (tail.speaker !== undefined && next.speaker !== undefined && tail.speaker !== next.speaker && !(unknown(tail.speaker) && unknown(next.speaker))) break;
    end = Math.max(end, Math.min(ceiling, next.end));
    tail = next;
  }
  return end;
}

export function translationBatches(cues, maxChars = 5000, maxSeconds = 90) {
  const batches = [];
  for (const cue of cues) {
    let batch = batches.at(-1);
    if (!batch || batch.reduce((n, c) => n + c.src.length, 0) + cue.src.length > maxChars || cue.end - batch[0].start > maxSeconds) batches.push(batch = []);
    batch.push(cue);
  }
  return batches;
}

/**
 * Tolerant JSON parser for LLM translation responses.
 * Recovers from unescaped quotes, unescaped newlines, markdown blocks, thinking tags, trailing commas, etc.
 */
export function parseTolerantJson(raw) {
  if (typeof raw !== 'string') return raw;
  let text = String(raw).trim();

  // 1. Strip <think>...</think> or unclosed <think>...
  text = text.replace(/<(?:think|thought)>[\s\S]*?(?:<\/(?:think|thought)>|$)/gi, '').trim();

  // 2. Fast path: direct JSON.parse
  try {
    return JSON.parse(text);
  } catch (_) {}

  // 3. Extract from markdown code fences
  const fenceMatch = text.match(/```(?:json)?\s*([\s\S]*?)(?:```|$)/i);
  if (fenceMatch && fenceMatch[1].trim()) {
    const inside = fenceMatch[1].trim();
    try {
      return JSON.parse(inside);
    } catch (_) {}
    text = inside;
  }

  // 4. Extract outermost JSON object or array
  const firstObj = text.indexOf('{');
  const firstArr = text.indexOf('[');
  let start = -1;
  if (firstObj !== -1 && firstArr !== -1) start = Math.min(firstObj, firstArr);
  else if (firstObj !== -1) start = firstObj;
  else if (firstArr !== -1) start = firstArr;

  if (start !== -1) {
    const lastObj = text.lastIndexOf('}');
    const lastArr = text.lastIndexOf(']');
    const end = Math.max(lastObj, lastArr);
    if (end > start) {
      const candidate = text.slice(start, end + 1);
      try {
        return JSON.parse(candidate);
      } catch (_) {}
      text = candidate;
    }
  }

  // 5. Repair unescaped quotes inside `"zh": "..."` or `"text": "..."` and unescaped newlines
  let repaired = text.replace(/"(?:zh|text|content)"\s*:\s*"([\s\S]*?)"\s*(?=\s*\}|\s*,\s*"(?:ids|id|zh|text|content|start|end|speaker)")/g, (m, content) => {
    const cleaned = content
      .replace(/\r\n|\r|\n/g, '\\n')
      .replace(/(?<!\\)"/g, '\\"');
    return `"zh":"${cleaned}"`;
  });

  // Repair trailing commas before } or ]
  repaired = repaired.replace(/,\s*([\}\]])/g, '$1');

  try {
    return JSON.parse(repaired);
  } catch (_) {}

  // 6. Regex line extraction fallback
  const regexLines = [];
  const itemRegex = /\{[^{}]*?"ids"\s*:\s*\[(.*?)\][^{}]*?"(?:zh|text|content)"\s*:\s*"([\s\S]*?)"[^{}]*?\}|\{[^{}]*?"(?:zh|text|content)"\s*:\s*"([\s\S]*?)"[^{}]*?"ids"\s*:\s*\[(.*?)\][^{}]*?\}/g;
  let match;
  while ((match = itemRegex.exec(text)) !== null) {
    const rawIds = match[1] ?? match[4];
    const zh = match[2] ?? match[3];
    const ids = [];
    const idRegex = /"([^"]+)"|'([^']+)'|(\d+)/g;
    let idMatch;
    while ((idMatch = idRegex.exec(rawIds)) !== null) {
      ids.push(idMatch[1] || idMatch[2] || idMatch[3]);
    }
    if (ids.length && zh) {
      regexLines.push({ ids, zh: zh.replace(/\\"/g, '"').trim() });
    }
  }
  if (regexLines.length > 0) {
    return { lines: regexLines };
  }

  throw new Error('口播稿格式不正确: 无法解析模型返回的 JSON');
}

export function validateDubTranslation(raw, cues) {
  const json = typeof raw === 'string' ? parseTolerantJson(raw) : raw;
  const rawLines = Array.isArray(json) ? json : (Array.isArray(json?.lines) ? json.lines : null);
  if (!rawLines) throw new Error('口播稿格式不正确');
  const lines = rawLines.map(l => ({
    ids: (Array.isArray(l?.ids) ? l.ids : (l?.id !== undefined ? [l.id] : [])).map(String),
    zh: typeof l?.zh === 'string' ? l.zh : (typeof l?.text === 'string' ? l.text : (typeof l?.content === 'string' ? l.content : ''))
  }));
  const expected = cues.map(c => String(c.id));
  let actual = lines.flatMap(l => l.ids || []);

  if (JSON.stringify(actual) !== JSON.stringify(expected)) throw new Error('口播稿遗漏、重复或调换了原文');
  const byId = new Map(cues.map(c => [String(c.id), c]));
  // Mid-sentence cue splits: models fold a fragment into the previous line and
  // leave it empty. That is a merge, still bound by the speaker/gap rules below.
  const folded = [];
  for (const line of lines) {
    if (folded.length && line.ids.length && !String(line.zh || '').trim()) folded.at(-1).ids.push(...line.ids);
    else folded.push({ ...line, ids: [...line.ids] });
  }
  const unknown = c => !c.speaker || String(c.speaker).startsWith('unassigned:');
  return folded.map(line => {
    if (!line.ids?.length || typeof line.zh !== 'string' || !line.zh.trim() || line.zh.length > 500) throw new Error('口播稿为空');
    const source = line.ids.map(id => byId.get(id));
    if (source.some(c => c.speaker !== source[0].speaker && !(unknown(c) && unknown(source[0]))) || source.length > 1 && source.some(c => c.overlap)) throw new Error('口播稿合并了不同说话人');
    // Limits merges only: one long source cue is the input's shape, not a model error.
    if (source.length > 1 && source.at(-1).end - source[0].start > 30.1 || source.slice(1).some((c, i) => c.start - source[i].end > .6)) throw new Error('口播段过长或跨越了原声空档');
    return { id: line.ids.join('+'), sourceIds: line.ids, start: source[0].start, end: source.at(-1).end,
      src: source.map(c => c.src).join(' '), zh: line.zh.trim(), speaker: source[0].speaker,
      overlap: source.some(c => c.overlap) };
  });
}

export function fitDub(line, audioSeconds, nextStart = line.end) {
  // Borrow at most 1.5 seconds of silence, never the next speaker's turn.
  const slotEnd = Math.max(line.end, Math.min(nextStart, line.end + 1.5));
  const available = Math.max(.2, slotEnd - line.start);
  const ownDuration = Math.max(.2, line.end - line.start);
  // Overrun speeds up (<= 1.12); shorter audio eases down to 0.9 against the line's own span, never stretching into borrowed silence.
  const rate = audioSeconds > available
    ? Math.min(1.12, audioSeconds / available)
    : Math.max(.9, Math.min(1, audioSeconds / ownDuration));
  return { ...line, audioSeconds, rate, slotEnd, holdSeconds: Math.max(0, audioSeconds / rate - available) };
}

export function continuousReadySeconds(lines, ready, time, duration) {
  for (const line of lines) {
    if (line.end <= time) continue;
    if (!ready.has(line.id)) return Math.max(0, line.start - time);
  }
  return Math.max(0, duration - time);
}

export function voiceCandidates(spans) {
  const refs = new Map();
  for (const s of spans) {
    if (s.kind !== 'speech' || !s.speaker || s.overlap || Number(s.music) > .1 || s.end - s.start < 3) continue;
    const previous = refs.get(s.speaker);
    if (!previous || s.end - s.start > previous.end - previous.start) refs.set(s.speaker, s);
  }
  return refs;
}
