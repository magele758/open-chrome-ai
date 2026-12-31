import { loadFullMediaArchive, mapTimelineToCompact } from "./audio-composer.js";
import { isPlayableAudioBuffer } from "./audio-codec.js";
import { linesToCaptions } from "./interpret.js";
import { archiveHasFallbackVoice } from "./interpret-policy.js";
import { withInterpretDeadline } from "./interpret-semantic.js";
import { videoIdentity } from "./library.js";

async function hasValidAudio(blob) {
  const header = typeof blob.slice === "function" ? blob.slice(0, 65_536) : blob;
  return isPlayableAudioBuffer(await header.arrayBuffer(), blob.size);
}

function indexTimelineLines(lines) {
  const byId = new Map();
  const ranges = [];
  for (const [order, line] of lines.entries()) {
    const start = Number(line.start);
    const end = Number(line.end);
    if (!(end > start)) continue;
    const id = line.id == null || byId.has(line.id) ? Symbol() : line.id;
    byId.set(id, line);
    ranges.push({ id, order, start, end });
  }
  ranges.sort((a, b) => a.start - b.start);
  let latestEnd = -Infinity;
  for (const range of ranges) {
    latestEnd = Math.max(latestEnd, range.end);
    range.latestEnd = latestEnd;
  }
  return time => {
    let lo = 0, hi = ranges.length;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      if (ranges[mid].start <= time) lo = mid + 1;
      else hi = mid;
    }
    let first;
    // Only overlapping ranges need inspection. Preserve the original line order on ties.
    for (let i = lo - 1; i >= 0 && ranges[i].latestEnd > time; i--) {
      const range = ranges[i];
      if (range.end > time && (!first || range.order < first.order)) first = range;
    }
    return first && byId.get(first.id);
  };
}

export async function loadTimelineArchive(url, { requireAudio = false, processingVersion = null, allowFallbackVoice = !requireAudio } = {}) {
  const id = videoIdentity(url);
  const archive = await loadFullMediaArchive(id);
  if (!archive || archive.complete === false) return null;
  if (processingVersion != null && archive.processingVersion !== processingVersion) return null;
  if (!allowFallbackVoice && archiveHasFallbackVoice(archive)) return null;
  // Bilibili parts share a BV number but have independent audio timelines.
  if (id.startsWith("bili:")) {
    const part = value => new URL(value).searchParams.get("p") || "1";
    if ((archive.url ? part(archive.url) : "1") !== part(url)) return null;
  }
  // Keep only the playing track alive, not its sibling buffers.
  const { duration, lines, cues } = archive;
  if (archive.timelineMode === "subtitle-only") {
    if (archive.audioBlob || archive.compactAudioBlob || archive.audioBuffer || archive.compactAudioBuffer) return null;
    if (requireAudio || !Array.isArray(lines) || !lines.length) return null;
    return { audioBlob: null, duration, lines, cues, compactMapped: false, subtitleOnly: true };
  }
  if (archive.audioBlob) {
    if (!(await hasValidAudio(archive.audioBlob))) return null;
    return { audioBlob: archive.audioBlob, duration, lines, cues, compactMapped: false };
  }
  // Single compressed compact track mapped onto the video timeline. A bare compact blob without
  // the mapping has no known video alignment and is not playable automatically.
  const { compactAudioBlob, compactCues } = archive;
  if (archive.timelineMode !== "compact-mapped" || !compactAudioBlob?.size || !compactCues?.length || !lines?.length) return null;
  if (!(await hasValidAudio(compactAudioBlob))) return null;
  return { audioBlob: compactAudioBlob, compactAudioBlob, compactMapped: true, duration, lines, cues, compactCues };
}

async function playSubtitleTimeline(lines, lineAt, { video, signal, onEvent, wantOriginalAudio }) {
  signal.throwIfAborted();
  let silenced = false;
  let watching = false;
  const recordSilenced = () => {
    if (wantOriginalAudio && !wantOriginalAudio()) silenced = true;
  };
  const onAbort = () => recordSilenced();
  signal.addEventListener("abort", onAbort, { once: true });
  try {
    await video("watch", { initiallyPlaying: true });
    watching = true;
    signal.throwIfAborted();
    recordSilenced();
    const playing = await video("control", { action: "play", system: true });
    signal.throwIfAborted();
    if (!playing?.ok || playing.paused) throw Error("无法恢复视频播放");
    const message = "正在显示已缓存的中文字幕";
    onEvent({ type: "status", message });
    let shown;
    for (;;) {
      signal.throwIfAborted();
      recordSilenced();
      const live = await video("state");
      signal.throwIfAborted();
      recordSilenced();
      if (live?.silenced) silenced = true;
      if (!live?.ok) throw Error("播放器已关闭");
      if (live.ended) break;
      const line = lineAt(live.currentTime || 0);
      if (line !== shown) {
        shown = line;
        onEvent(line ? { ...line, type: "line", editable: false } : { type: "status", message, clearLine: true });
      }
      if (signal.aborted) continue;
      await new Promise(resolve => {
        let timer;
        const done = () => {
          clearTimeout(timer);
          signal.removeEventListener("abort", done);
          resolve();
        };
        timer = setTimeout(done, live.paused ? 400 : 100);
        signal.addEventListener("abort", done, { once: true });
      });
    }
    return { mode: "audio", lines, captions: linesToCaptions(lines), complete: true };
  } finally {
    signal.removeEventListener("abort", onAbort);
    if (!signal.aborted) recordSilenced();
    if (silenced) await video("restore").catch(() => {});
    if (watching) await video("unwatch").catch(() => {});
  }
}

// This runs in the same offscreen task as generated interpretation. The tab's
// player remains the clock, including after the side panel closes or reopens.
export async function playTimelineArchive(archive, { video, signal, onEvent, wantOriginalAudio, createAudio = url => new Audio(url) }) {
  const lines = archive.lines?.length ? archive.lines : (archive.cues || []).map(cue => ({ ...cue, zh: cue.text }));
  const lineAt = indexTimelineLines(lines);
  if (archive.subtitleOnly || !archive.audioBlob) return playSubtitleTimeline(lines, lineAt, { video, signal, onEvent, wantOriginalAudio });
  const url = URL.createObjectURL(archive.audioBlob);
  const mappedAt = time => mapTimelineToCompact(lines, archive.compactCues, time);
  let audio, shown, revision, watching = false, mappedCue;
  try {
    audio = createAudio(url);
    await video("watch", { initiallyPlaying: true });
    watching = true;
    const state = await video("state");
    signal.throwIfAborted();
    if (!state?.ok) throw Error("播放器已关闭");
    audio.currentTime = archive.compactMapped ? (mappedAt(state.currentTime || 0).compactTime ?? 0) : state.currentTime || 0;
    if (!wantOriginalAudio?.() && !(await video("silence"))?.ok) throw Error("无法切换原声");
    signal.throwIfAborted();
    const playing = await video("control", { action: "play", system: true });
    if (!playing?.ok || playing.paused) throw Error("无法恢复视频播放");
    const message = "正在播放已缓存的同传配音";
    onEvent({ type: "status", message });
    for (;;) {
      signal.throwIfAborted();
      const live = await video("state");
      signal.throwIfAborted();
      if (!live?.ok) throw Error("播放器已关闭");
      if (live.ended) break;
      if (audio.error) throw Error("缓存配音播放失败");
      const time = live.currentTime || 0;
      const mapped = archive.compactMapped ? mappedAt(time) : null;
      if (mapped) {
        // The compact track has no audio for silent gaps between lines: seek on cue change or drift.
        if (mapped.active && (revision !== live.seekRevision || mapped.cue !== mappedCue || Math.abs(audio.currentTime - mapped.compactTime) > 0.35)) {
          audio.currentTime = mapped.compactTime;
        }
        mappedCue = mapped.active ? mapped.cue : undefined;
      } else if (revision !== live.seekRevision || Math.abs(audio.currentTime - time) > 0.3) audio.currentTime = time;
      revision = live.seekRevision;
      audio.playbackRate = (live.playbackRate || 1) * (mapped?.speedScale || 1);
      if (live.paused || live.seeking || live.readyState < 3 || (mapped && !mapped.active)) audio.pause();
      else if (audio.paused && !audio.ended) {
        await withInterpretDeadline(() => audio.play(), signal, 15000, { stage: "缓存配音播放" });
      }
      const line = lineAt(time);
      if (line !== shown) {
        shown = line;
        onEvent(line ? { ...line, type: "line", editable: false } : { type: "status", message, clearLine: true });
      }
      await new Promise(resolve => setTimeout(resolve, live.paused ? 400 : 100));
    }
    return { mode: "audio", lines, captions: linesToCaptions(lines), complete: true };
  } catch (error) {
    if (!signal.aborted) await video("control", { action: "pause", system: true }).catch(() => {});
    throw error;
  } finally {
    if (audio) { audio.pause(); audio.src = ""; }
    URL.revokeObjectURL(url);
    await video("restore").catch(() => {});
    if (watching) await video("unwatch").catch(() => {});
  }
}
