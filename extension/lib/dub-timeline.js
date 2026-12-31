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

/** End of the available speaker analysis, excluding the unclassified tail. */
export function diarizedHorizon(spans) {
  if (!Array.isArray(spans) || !spans.some(span => span?.kind === 'speech'
    && typeof span.speaker === 'string' && span.speaker.trim()
    && !/^(unassigned|asr):/.test(span.speaker))) return 0;

  // A partial result covers the full video by padding its end with unknown spans.
  let index = spans.length - 1;
  while (spans[index]?.kind === 'unknown' && !spans[index].speaker && !spans[index].overlap) index--;
  const end = spans[index]?.end;
  return Number.isFinite(end) && end > 0 ? end : 0;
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

/** Detect different voices using the latest acoustic attribution of the line and its cues. */
export function lineSpansMultipleSpeakers(line, spans) {
  if (!line || !Array.isArray(spans) || !spans.length) return false;

  if (Array.isArray(line.captionSources) && line.captionSources.length >= 2) {
    const speakers = new Set();
    for (const [index, cue] of line.captionSources.entries()) {
      const { speaker, dominantSpeaker, crossSpeaker } = subtitleSpeaker(cue, spans, index);
      if (crossSpeaker) return true;
      const knownSpeaker = String(speaker).startsWith('unassigned:') ? dominantSpeaker : speaker;
      if (knownSpeaker) speakers.add(knownSpeaker);
      if (speakers.size >= 2) return true;
    }
  }

  return subtitleSpeaker(line, spans, 0).crossSpeaker;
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

const EMPTY_LIST = [];
const EMPTY_F64 = new Float64Array(0);
const EMPTY_LINES_INDEX = { hasNonFinite: false, ordered: EMPTY_LIST, prefixMaxEnd: EMPTY_F64 };
const EMPTY_SPANS_INDEX = {
  hasNonFinite: false,
  ordered: EMPTY_LIST,
  prefixMaxEnd: EMPTY_F64,
  isDisjoint: true,
  chainEnd: EMPTY_F64,
  nonQuietOrdered: EMPTY_LIST,
  nonQuietPrefixMaxEnd: EMPTY_F64,
};
const EMPTY_SUBTITLES_INDEX = {
  hasNonFinite: false,
  allOrdered: EMPTY_LIST,
  allPrefixMaxEnd: EMPTY_F64,
  nonEmptyOrdered: EMPTY_LIST,
  nonEmptyPrefixMaxEnd: EMPTY_F64,
};

const linesIndexCache = new WeakMap();
const spansIndexCache = new WeakMap();
const subtitlesIndexCache = new WeakMap();

function isQuietKind(kind) {
  return kind === 'silence' || kind === 'music';
}

function arrayCacheMatches(entry, arr) {
  const len = arr.length;
  if (entry.length !== len) return false;
  const first = arr[0];
  const mid = arr[len >> 1];
  const last = arr[len - 1];
  return entry.first === first
    && entry.mid === mid
    && entry.last === last
    && Object.is(entry.firstStart, first?.start)
    && Object.is(entry.lastEnd, last?.end);
}

function arrayCacheSignature(arr) {
  const len = arr.length;
  const first = arr[0];
  const mid = arr[len >> 1];
  const last = arr[len - 1];
  return {
    length: len,
    first,
    mid,
    last,
    firstStart: first?.start,
    lastEnd: last?.end,
  };
}

function scanFiniteAndOrder(arr) {
  let hasNonFinite = false;
  let alreadySorted = true;
  for (let i = 0; i < arr.length; i += 1) {
    const item = arr[i];
    if (!item || !Number.isFinite(item.start) || !Number.isFinite(item.end)) {
      hasNonFinite = true;
      break;
    }
    if (i > 0 && item.start < arr[i - 1].start) alreadySorted = false;
  }
  return { hasNonFinite, alreadySorted };
}

function buildPrefixMaxEnd(ordered) {
  const n = ordered.length;
  if (n === 0) return EMPTY_F64;
  const out = new Float64Array(n);
  let maxEnd = -Infinity;
  for (let i = 0; i < n; i += 1) {
    const end = ordered[i].end;
    if (end > maxEnd) maxEnd = end;
    out[i] = maxEnd;
  }
  return out;
}

function firstEndAfter(prefixMaxEnd, t) {
  let lo = 0;
  let hi = prefixMaxEnd.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (prefixMaxEnd[mid] > t) hi = mid;
    else lo = mid + 1;
  }
  return lo;
}

function getLinesIndex(lines) {
  if (!lines || lines.length === 0) return EMPTY_LINES_INDEX;
  const cached = linesIndexCache.get(lines);
  if (cached && arrayCacheMatches(cached, lines)) return cached;
  const sig = arrayCacheSignature(lines);
  const { hasNonFinite, alreadySorted } = scanFiniteAndOrder(lines);
  let entry;
  if (hasNonFinite) {
    entry = { ...sig, hasNonFinite: true };
  } else {
    const ordered = alreadySorted ? lines.slice() : lines.slice().sort((a, b) => a.start - b.start);
    entry = { ...sig, hasNonFinite: false, ordered, prefixMaxEnd: buildPrefixMaxEnd(ordered) };
  }
  linesIndexCache.set(lines, entry);
  return entry;
}

function getSpansIndex(spans) {
  if (!spans || spans.length === 0) return EMPTY_SPANS_INDEX;
  const cached = spansIndexCache.get(spans);
  if (cached && arrayCacheMatches(cached, spans)) return cached;
  const sig = arrayCacheSignature(spans);
  const { hasNonFinite, alreadySorted } = scanFiniteAndOrder(spans);
  let entry;
  if (hasNonFinite) {
    entry = { ...sig, hasNonFinite: true };
  } else {
    const ordered = alreadySorted ? spans.slice() : spans.slice().sort((a, b) => a.start - b.start);
    const n = ordered.length;
    const prefixMaxEnd = new Float64Array(n);
    const nonQuietOrdered = [];
    let maxEnd = -Infinity;
    let isDisjoint = true;
    for (let i = 0; i < n; i += 1) {
      const s = ordered[i];
      if (s.end > maxEnd) maxEnd = s.end;
      prefixMaxEnd[i] = maxEnd;
      if (isDisjoint && (!(s.end > s.start) || (i > 0 && s.start < ordered[i - 1].end))) {
        isDisjoint = false;
      }
      if (!isQuietKind(s.kind)) nonQuietOrdered.push(s);
    }
    let chainEnd = null;
    if (isDisjoint) {
      chainEnd = new Float64Array(n);
      for (let i = n - 1; i >= 0; i -= 1) {
        const s = ordered[i];
        if (
          isQuietKind(s.kind)
          && i + 1 < n
          && isQuietKind(ordered[i + 1].kind)
          && ordered[i + 1].start <= s.end + .001
        ) {
          chainEnd[i] = chainEnd[i + 1];
        } else {
          chainEnd[i] = s.end;
        }
      }
    }
    const nonQuietPrefixMaxEnd = nonQuietOrdered.length === n ? prefixMaxEnd : buildPrefixMaxEnd(nonQuietOrdered);
    entry = {
      ...sig,
      hasNonFinite: false,
      ordered,
      prefixMaxEnd,
      isDisjoint,
      chainEnd,
      nonQuietOrdered,
      nonQuietPrefixMaxEnd,
    };
  }
  spansIndexCache.set(spans, entry);
  return entry;
}

function getSubtitlesIndex(subtitles) {
  if (!subtitles || subtitles.length === 0) return EMPTY_SUBTITLES_INDEX;
  const cached = subtitlesIndexCache.get(subtitles);
  if (cached && arrayCacheMatches(cached, subtitles)) return cached;
  const sig = arrayCacheSignature(subtitles);
  const { hasNonFinite, alreadySorted } = scanFiniteAndOrder(subtitles);
  let entry;
  if (hasNonFinite) {
    entry = { ...sig, hasNonFinite: true };
  } else {
    const allOrdered = alreadySorted ? subtitles.slice() : subtitles.slice().sort((a, b) => a.start - b.start);
    const allPrefixMaxEnd = buildPrefixMaxEnd(allOrdered);
    const nonEmpty = [];
    for (let i = 0; i < allOrdered.length; i += 1) {
      const c = allOrdered[i];
      if (String(c.src || c.text || '').trim()) nonEmpty.push(c);
    }
    const same = nonEmpty.length === allOrdered.length;
    const nonEmptyOrdered = same ? allOrdered : nonEmpty;
    const nonEmptyPrefixMaxEnd = same ? allPrefixMaxEnd : buildPrefixMaxEnd(nonEmptyOrdered);
    entry = {
      ...sig,
      hasNonFinite: false,
      allOrdered,
      allPrefixMaxEnd,
      nonEmptyOrdered,
      nonEmptyPrefixMaxEnd,
    };
  }
  subtitlesIndexCache.set(subtitles, entry);
  return entry;
}

// Keep each subtitle whole at preparation boundaries, rather than translating
// the same text once on each side of the boundary.
/** A known stretch with no speech. Unknown time stays null so playback keeps waiting. */
export function knownQuietUntil(time, { lines, subtitles, spans, subtitlesComplete = false } = {}) {
  const lineList = lines || EMPTY_LIST;
  const subList = subtitles || EMPTY_LIST;
  const spanList = spans || EMPTY_LIST;
  const t = Number(time) || 0;

  const lineIdx = getLinesIndex(lineList);
  let lineLo = 0;
  if (lineIdx.hasNonFinite) {
    if (lineList.some(line => line.start <= t + .04 && line.end > t)) return null;
  } else {
    lineLo = firstEndAfter(lineIdx.prefixMaxEnd, t);
    if (lineLo < lineIdx.ordered.length && lineIdx.ordered[lineLo].start <= t + .04) return null;
  }

  const spanIdx = getSpansIndex(spanList);
  let end = t;
  if (spanIdx.hasNonFinite) {
    const ordered = [...spanList].sort((a, b) => a.start - b.start);
    const current = ordered.find(span => span.start <= t && span.end > t);
    if (current && !isQuietKind(current.kind)) return null;
    if (current) {
      end = current.end;
      for (const span of ordered) {
        if (span.end <= end) continue;
        if (span.start > end + .001 || !isQuietKind(span.kind)) break;
        end = span.end;
      }
    } else if (subtitlesComplete) {
      const subIdx = getSubtitlesIndex(subList);
      let next;
      if (subIdx.hasNonFinite) {
        next = subList.filter(c => String(c.src || c.text || '').trim() && c.end > t).sort((a, b) => a.start - b.start)[0];
      } else {
        const nextIdx = firstEndAfter(subIdx.nonEmptyPrefixMaxEnd, t);
        next = nextIdx < subIdx.nonEmptyOrdered.length ? subIdx.nonEmptyOrdered[nextIdx] : undefined;
      }
      if (!next || next.start <= t + .04) return null;
      end = next.start;
      const conflict = ordered.find(span => span.end > t && span.start < end && !isQuietKind(span.kind));
      if (conflict) end = Math.min(end, Math.max(t, conflict.start));
    }
  } else {
    const spanLo = firstEndAfter(spanIdx.prefixMaxEnd, t);
    const current = spanLo < spanIdx.ordered.length && spanIdx.ordered[spanLo].start <= t ? spanIdx.ordered[spanLo] : null;
    if (current && !isQuietKind(current.kind)) return null;
    if (current) {
      if (spanIdx.isDisjoint) {
        end = spanIdx.chainEnd[spanLo];
      } else {
        end = current.end;
        const ordered = spanIdx.ordered;
        for (let i = spanLo + 1; i < ordered.length; i += 1) {
          const span = ordered[i];
          if (span.end <= end) continue;
          if (span.start > end + .001 || !isQuietKind(span.kind)) break;
          end = span.end;
        }
      }
    } else if (subtitlesComplete) {
      const subIdx = getSubtitlesIndex(subList);
      let next;
      if (subIdx.hasNonFinite) {
        next = subList.filter(c => String(c.src || c.text || '').trim() && c.end > t).sort((a, b) => a.start - b.start)[0];
      } else {
        const nextIdx = firstEndAfter(subIdx.nonEmptyPrefixMaxEnd, t);
        next = nextIdx < subIdx.nonEmptyOrdered.length ? subIdx.nonEmptyOrdered[nextIdx] : undefined;
      }
      if (!next || next.start <= t + .04) return null;
      end = next.start;
      const conflictIdx = firstEndAfter(spanIdx.nonQuietPrefixMaxEnd, t);
      if (conflictIdx < spanIdx.nonQuietOrdered.length && spanIdx.nonQuietOrdered[conflictIdx].start < end) {
        end = Math.min(end, Math.max(t, spanIdx.nonQuietOrdered[conflictIdx].start));
      }
    }
  }

  if (!(end > t + .001)) return null;

  if (lineIdx.hasNonFinite) {
    for (const cue of lineList) {
      if (cue.end > t && cue.start < end) end = Math.max(t, cue.start);
    }
  } else if (lineLo < lineIdx.ordered.length && lineIdx.ordered[lineLo].start < end) {
    end = Math.max(t, lineIdx.ordered[lineLo].start);
  }

  const subIdx = getSubtitlesIndex(subList);
  if (subIdx.hasNonFinite) {
    for (const cue of subList) {
      if (cue.end > t && cue.start < end) end = Math.max(t, cue.start);
    }
  } else {
    const subLo = firstEndAfter(subIdx.allPrefixMaxEnd, t);
    if (subLo < subIdx.allOrdered.length && subIdx.allOrdered[subLo].start < end) {
      end = Math.max(t, subIdx.allOrdered[subLo].start);
    }
  }

  return end > t + .001 ? end : null;
}

/** Subtitle absence is evidence only for an explicitly complete track. */
export function subtitleLeadGap(cues, start, duration, { spans = [], subtitlesComplete = false } = {}) {
  const from = Number(start) || 0;
  if (!(duration > from)) return null;
  const cueList = cues || EMPTY_LIST;
  const spanList = spans || EMPTY_LIST;
  const subIdx = getSubtitlesIndex(cueList);
  let next;
  if (subIdx.hasNonFinite) {
    next = cueList.filter(c => String(c.src || c.text || '').trim() && c.end > from).sort((a, b) => a.start - b.start)[0];
  } else {
    const nextIdx = firstEndAfter(subIdx.nonEmptyPrefixMaxEnd, from);
    next = nextIdx < subIdx.nonEmptyOrdered.length ? subIdx.nonEmptyOrdered[nextIdx] : undefined;
  }
  if (next && next.start <= from + .001) return null;
  let end = subtitlesComplete ? Math.min(next?.start ?? duration, duration)
    : knownQuietUntil(from, { spans: spanList, subtitles: cueList });
  if (!(end > from)) return null;
  const spanIdx = getSpansIndex(spanList);
  let conflict;
  if (spanIdx.hasNonFinite) {
    conflict = spanList.filter(s => s.end > from && s.start < end && !isQuietKind(s.kind)).sort((a, b) => a.start - b.start)[0];
  } else {
    const conflictIdx = firstEndAfter(spanIdx.nonQuietPrefixMaxEnd, from);
    if (conflictIdx < spanIdx.nonQuietOrdered.length && spanIdx.nonQuietOrdered[conflictIdx].start < end) {
      conflict = spanIdx.nonQuietOrdered[conflictIdx];
    }
  }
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
