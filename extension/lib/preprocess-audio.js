import { loadArchiveMeta, loadFullMediaArchive } from "./audio-composer.js";
import { archiveHasFallbackVoice, dubArchiveVersion } from "./interpret-policy.js";
import { runPlannedInterpret } from "./planned-interpret.js";
import { isTtsReady } from "./storage.js";

export async function preprocessAudio(row, settings, progress, signal, hooks = {}) {
  const archive = await loadArchiveMeta(row.id);
  signal?.throwIfAborted();
  const ttsOn = isTtsReady(settings?.tts);
  let hasFallbackVoice = archiveHasFallbackVoice(archive);
  if (ttsOn && archive?.complete && archive.processingVersion === dubArchiveVersion(settings?.asr)
      && archive.hasAudio && archive.hasCompactAudio && !Object.hasOwn(archive, "hasFallbackVoice")) {
    const full = await loadFullMediaArchive(row.id);
    signal?.throwIfAborted();
    hasFallbackVoice = archiveHasFallbackVoice(full);
  }
  // Audio archives are reusable with or without TTS unless TTS is on and a speaker fell back.
  // A subtitle-only archive is reusable only while TTS stays off; enabling TTS continues so dubbing can be filled in and dub-v2 translation cache is reused.
  if (archive?.complete && archive.processingVersion === dubArchiveVersion(settings?.asr)
      && ((archive.hasAudio && archive.hasCompactAudio && (!ttsOn || !hasFallbackVoice))
        || (!ttsOn && archive.timelineMode === "subtitle-only" && archive.playable))) {
    return archive.expireAt;
  }
  let expiry, warning;
  await runPlannedInterpret({
    sourceUrl: row.url, title: row.title, settings, signal, audioOnly: true, generateFull: true,
    // Resolve the source captured at enqueue time even after its tab closes.
    video: async cmd => cmd === "media" ? row.media : undefined,
    ...hooks,
    onEvent(event) {
      if (event.type === "status") progress(event.message);
      if (event.type === "generation_progress") progress(`${ttsOn ? "已配音" : "已翻译"} ${event.ready} 句 · 已分析 ${Math.round(event.covered)} / ${Math.round(event.duration)} 秒`);
      if (event.type === "warn") warning = event.message;
      if (event.type === "archive_saved") expiry = event.archive.expireAt;
    },
  });
  if (!expiry) throw Error(warning || (ttsOn ? "没有可保存的完整配音" : "没有可保存的完整字幕翻译"));
  return expiry;
}
