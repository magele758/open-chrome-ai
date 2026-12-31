/** Retry clean references without ever borrowing another/unknown speaker's voice. */
const MUSIC_LIMIT = .1;
// A sub-second sample clones unstable timbre; skip it instead of submitting junk.
const MIN_REFERENCE_SECONDS = 1;
const EDGE_EPSILON = 1e-3;

const musicOf = span => Number(span?.music || 0);
const isKnownSpeaker = speaker => Boolean(speaker && !/^(unassigned|asr):/.test(String(speaker)));

/** Intervals that cannot be trusted as this line's speaker (music, overlap, unknown, or another voice). */
function uncleanIntervals(spans, line, known) {
  const dirty = [];
  const speeches = [];
  for (const s of spans) {
    if (!s || !(s.end > s.start)) continue;
    if (s.kind === 'music' || s.overlap || musicOf(s) > MUSIC_LIMIT) dirty.push([s.start, s.end]);
    if (known && s.kind === 'unknown') dirty.push([s.start, s.end]);
    if (s.kind !== 'speech') continue;
    if (s.speaker) speeches.push(s);
    // A labeled turn of someone else (or a mixed one without an owner) is never ours.
    if (known && s.speaker !== line.speaker) dirty.push([s.start, s.end]);
  }
  if (!known) {
    // An unlabeled cue overlapping two diarized speakers is not one voice.
    for (let i = 0; i < speeches.length; i += 1) for (let j = i + 1; j < speeches.length; j += 1) {
      const a = speeches[i], b = speeches[j];
      if (a.speaker === b.speaker) continue;
      const start = Math.max(a.start, b.start), end = Math.min(a.end, b.end);
      if (end > start) dirty.push([start, end]);
    }
  }
  return dirty;
}

function mergeContiguousRegions(regions) {
  if (regions.length <= 1) return regions;
  const sorted = [...regions].sort((a, b) => a.start - b.start || a.end - b.end);
  const merged = [{ start: sorted[0].start, end: sorted[0].end }];
  for (let i = 1; i < sorted.length; i += 1) {
    const prev = merged[merged.length - 1];
    const cur = sorted[i];
    if (cur.start <= prev.end + 0.01) prev.end = Math.max(prev.end, cur.end);
    else merged.push({ start: cur.start, end: cur.end });
  }
  return merged;
}

function cleanSegments(region, dirty) {
  let segments = [[region.start, region.end]];
  for (const [start, end] of dirty) {
    const next = [];
    for (const [s, e] of segments) {
      if (end <= s || start >= e) { next.push([s, e]); continue; }
      if (start > s) next.push([s, start]);
      if (end < e) next.push([end, e]);
    }
    segments = next;
  }
  return segments;
}

/** Check whether a previously sampled reference interval stays clean under revised spans. */
export function isSpeakerReferenceClean(ref, spans = []) {
  if (!ref || !Number.isFinite(ref.start) || !Number.isFinite(ref.end)) return false;
  const duration = ref.end - ref.start;
  if (!(duration >= MIN_REFERENCE_SECONDS - EDGE_EPSILON)) return false;
  const list = Array.isArray(spans) ? spans.filter(s => s && s.end > s.start) : [];
  if (!list.length) return true;
  const known = isKnownSpeaker(ref.speaker);
  const dirty = uncleanIntervals(list, { start: ref.start, end: ref.end, speaker: ref.speaker }, known);
  for (const [ds, de] of dirty) {
    if (Math.min(ref.end, de) - Math.max(ref.start, ds) > EDGE_EPSILON) return false;
  }
  if (known) {
    const owned = list
      .filter(s => s.kind === 'speech' && s.speaker === ref.speaker && !s.overlap && musicOf(s) <= MUSIC_LIMIT
        && s.end > ref.start && s.start < ref.end)
      .map(s => ({ start: Math.max(ref.start, s.start), end: Math.min(ref.end, s.end) }));
    const confirmed = mergeContiguousRegions(owned).reduce((sum, r) => sum + (r.end - r.start), 0);
    return confirmed >= MIN_REFERENCE_SECONDS - EDGE_EPSILON;
  }
  // An unlabeled/shared reference must stay single-speaker and non-silent once spans cover it.
  const speakers = new Set();
  let covered = 0;
  let nonSilence = 0;
  for (const s of list) {
    const ov = Math.min(ref.end, s.end) - Math.max(ref.start, s.start);
    if (!(ov > EDGE_EPSILON)) continue;
    covered += ov;
    if (s.kind !== 'silence') nonSilence += ov;
    if (s.kind === 'speech' && isKnownSpeaker(s.speaker)) speakers.add(s.speaker);
  }
  if (speakers.size >= 2) return false;
  return !(covered > EDGE_EPSILON) || nonSilence >= MIN_REFERENCE_SECONDS - EDGE_EPSILON;
}

export async function prepareSpeakerReference({ line, spans = [], source, voiceRef, signal, onSelected }) {
  const known = isKnownSpeaker(line?.speaker);
  const list = Array.isArray(spans) ? spans.filter(s => s && s.end > s.start) : [];
  const sameSpeaker = known
    ? mergeContiguousRegions(list.filter(s => s.speaker === line.speaker && s.kind === 'speech' && !s.overlap && musicOf(s) <= MUSIC_LIMIT))
      .sort((a, b) => (b.end - b.start) - (a.end - a.start))
      .slice(0, 3)
    : [];
  const ownSpeech = !line.overlap
    ? list.filter(s => s.end > line.start && s.start < line.end && !s.overlap && s.kind === 'speech' && musicOf(s) <= MUSIC_LIMIT && (!known || s.speaker === line.speaker))
      .map(s => ({ start: Math.max(line.start, s.start), end: Math.min(line.end, s.end) }))
    : [];
  // Once spans exist for a known speaker, only confirmed speech of that speaker can be sampled.
  const allowLineFallback = !line.overlap && musicOf(line) <= MUSIC_LIMIT && (!known || !list.length);
  const regions = [...sameSpeaker, ...(known ? mergeContiguousRegions(ownSpeech) : ownSpeech), ...(allowLineFallback ? [line] : [])];
  const dirty = uncleanIntervals(list, line, known);
  const tried = new Set();
  for (const region of regions) {
    for (const [start, end] of cleanSegments(region, dirty)) {
      const length = end - start;
      if (length < MIN_REFERENCE_SECONDS) continue;
      const seconds = Math.min(7, length);
      // A turn may start with a pause. Try its middle/end before falling back.
      for (const at of [start, start + (length - seconds) / 2, end - seconds]) {
        const key = `${at.toFixed(3)}:${seconds.toFixed(3)}`;
        if (tried.has(key)) continue;
        tried.add(key);
        signal?.throwIfAborted();
        const sample = await source.slice(at, seconds);
        signal?.throwIfAborted();
        const ref = sample && await voiceRef(sample.blob);
        signal?.throwIfAborted();
        if (ref) {
          onSelected?.({ start: at, end: at + seconds, speaker: known ? line.speaker : null });
          return ref;
        }
      }
    }
  }
  return null;
}
