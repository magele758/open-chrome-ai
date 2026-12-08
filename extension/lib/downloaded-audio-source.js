import { MEDIA_HELPER, ensureMediaHelper, helperRequestInit, mediaHelperStartHint } from './full-transcript.js';

export function readPcmWav(buffer) {
  const v = new DataView(buffer);
  const tag = i => String.fromCharCode(...new Uint8Array(buffer, i, 4));
  if (buffer.byteLength < 44 || tag(0) !== 'RIFF' || tag(8) !== 'WAVE') throw new Error('音轨格式无效');
  let pcm;
  let valid = false;
  for (let i = 12; i + 8 <= buffer.byteLength;) {
    const size = v.getUint32(i + 4, true), end = i + 8 + size;
    if (end > buffer.byteLength) throw new Error('音轨文件不完整');
    if (tag(i) === 'fmt ') valid = size >= 16 && v.getUint16(i + 8, true) === 1 && v.getUint16(i + 10, true) === 1 && v.getUint32(i + 12, true) === 16000 && v.getUint16(i + 22, true) === 16;
    if (tag(i) === 'data') pcm = new Uint8Array(buffer, i + 8, size);
    i = end + (size % 2);
  }
  if (!valid || !pcm) throw new Error('需要 16kHz 单声道 PCM 音轨');
  return pcm;
}
export function pcmWav(pieces) {
  const size = pieces.reduce((n, p) => n + p.length, 0);
  const buf = new ArrayBuffer(44 + size), v = new DataView(buf), bytes = new Uint8Array(buf);
  const tag = (i, s) => [...s].forEach((c, n) => v.setUint8(i + n, c.charCodeAt(0)));
  tag(0, 'RIFF'); v.setUint32(4, size + 36, true); tag(8, 'WAVE'); tag(12, 'fmt ');
  v.setUint32(16, 16, true); v.setUint16(20, 1, true); v.setUint16(22, 1, true);
  v.setUint32(24, 16000, true); v.setUint32(28, 32000, true); v.setUint16(32, 2, true); v.setUint16(34, 16, true);
  tag(36, 'data'); v.setUint32(40, size, true);
  let offset = 44; for (const p of pieces) { bytes.set(p, offset); offset += p.length; }
  return new Blob([buf], { type: 'audio/wav' });
}

// Independent audio source: no tab recording, player play(), or browser cookies.
export async function openInterpretSource({ url, mediaUrl, signal, onProgress = () => {}, fetchImpl = fetch }) {
  let id, closed = false;
  const request = async (path, options = {}) => {
    signal?.throwIfAborted();
    if (closed) throw new DOMException('Closed', 'AbortError');
    const r = await fetchImpl(MEDIA_HELPER + path, helperRequestInit({ ...options, signal }));
    if (!r.ok) throw new Error((await r.json().catch(() => ({}))).error || (path.endsWith('/analysis') && r.status === 404 ? '本机媒体服务版本过旧，请重启媒体服务后重试。' : `媒体服务错误 ${r.status}`));
    return r;
  };
  const close = async () => {
    closed = true;
    if (id) await fetchImpl(`${MEDIA_HELPER}/jobs/${id}`, helperRequestInit({ method: 'DELETE', signal: AbortSignal.timeout(5000) })).catch(() => {});
  };
  try {
    if (!(await ensureMediaHelper({ fetchImpl, signal, onProgress })).ok) throw new Error(mediaHelperStartHint());
    id = (await (await request('/jobs', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ url, mediaUrl }) })).json()).id;
    if (!/^[a-f0-9]{32}$/.test(id || '')) { id = null; throw new Error('媒体服务返回无效任务'); }
    let job;
    const sleep = ms => new Promise((resolve, reject) => {
      const stop = () => { clearTimeout(timer); signal?.removeEventListener('abort', stop); reject(signal.reason || new DOMException('Aborted', 'AbortError')); };
      const timer = setTimeout(() => { signal?.removeEventListener('abort', stop); resolve(); }, ms);
      signal?.addEventListener('abort', stop, { once: true });
      if (signal?.aborted) stop();
    });
    const wait = () => sleep(100);
    const openedAt = Date.now();
    const poll = async () => {
      if (Date.now() - openedAt > 180000) throw new Error('音轨准备超时，请稍后重试');
      job = await (await request(`/jobs/${id}`)).json();
      if (job.status === 'error') throw new Error(job.error || '音轨下载失败');
    };
    for (;;) {
      await poll();
      if (job.status === 'ready' || job.duration > 0 && job.subtitles?.length) break;
      onProgress({ hint: '正在读取字幕与独立音轨…' });
      await wait();
    }
    const expectedDuration = job.duration;
    let readyJob;
    const ensureReady = () => readyJob ||= (async () => {
      while (job.status !== 'ready') { await wait(); await poll(); }
      if (!job.parts?.length || !(job.duration > 0)) throw new Error('未取得可用音轨');
      if (Math.abs(job.duration - expectedDuration) > 3) throw new Error('音轨与字幕时长不一致');
      let covered = 0;
      for (const p of job.parts) {
        if (Math.abs(p.start - covered) > .1 || !(p.duration > 0)) throw new Error('音轨分段不连续');
        covered += p.duration;
      }
      if (Math.abs(covered - job.duration) > 1) throw new Error('音轨不完整');
    })();
    if (job.status === 'ready') await ensureReady();
    const cache = new Map(), loading = new Map();
    const loadPart = async (track, index) => {
      const key = `${track}:${index}`;
      if (cache.has(key)) return cache.get(key);
      if (!loading.has(key)) {
        const task = (async () => {
          const pcm = readPcmWav(await (await request(`/jobs/${id}/${track}/${index}`)).arrayBuffer());
          cache.set(key, pcm);
          while (cache.size > 2) cache.delete(cache.keys().next().value);
          return pcm;
        })().finally(() => loading.delete(key));
        loading.set(key, task);
      }
      return loading.get(key);
    };
    return {
      get duration() { return job.duration; }, close, subtitles: job.subtitles || null, subtitlesComplete: job.subtitlesComplete === true,
      audioReady: ensureReady,
      async analyze(options = {}) {
        const { onUpdate } = options || {};
        await ensureReady();
        await request(`/jobs/${id}/analysis`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' });
        let lastPartialKey = null;
        for (;;) {
          signal?.throwIfAborted();
          const state = await (await request(`/jobs/${id}/analysis`)).json();
          if (state.status === 'ready') return state.result;
          if (state.status === 'error') throw new Error(state.error || '声音分析失败');
          const partial = state.partial;
          if (partial && Array.isArray(partial.spans)) {
            const key = partial.revision != null ? `rev:${partial.revision}:${partial.stage || ''}` : `len:${partial.spans.length}:${partial.duration}`;
            if (key !== lastPartialKey) {
              lastPartialKey = key;
              await onUpdate?.(partial);
            }
          }
          await sleep(500);
        }
      },
      async slice(start, seconds = 5, track = 'audio') {
        signal?.throwIfAborted();
        await ensureReady();
        if (!['audio', 'background'].includes(track)) throw new Error('未知音轨');
        const end = Math.min(job.duration, start + seconds), pieces = [];
        if (!(end > start)) return null;
        for (const p of job.parts) {
          if (p.start >= end || p.start + p.duration <= start) continue;
          const pcm = await loadPart(track, p.index);
          const from = Math.round(Math.max(0, start - p.start) * 16000) * 2;
          const to = Math.min(pcm.length, Math.round(Math.min(p.duration, end - p.start) * 16000) * 2);
          pieces.push(pcm.subarray(from, to));
        }
        const blob = pcmWav(pieces);
        return { blob, mime: 'audio/wav', start, end, seconds: (blob.size - 44) / 32000 };
      },
    };
  } catch (error) { await close(); throw error; }
}
