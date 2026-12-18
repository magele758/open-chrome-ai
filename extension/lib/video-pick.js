/**
 * Self-contained. Injected via executeScript — no module locals / imports.
 * cmd: list | pick | state | control | seek | select
 */
export function plVideo(cmd, arg) {
  const KEY = "__plVideoIndex";
  const o = arg && typeof arg === "object" ? arg : {};

  const visible = (el) => {
    if (!el) return false;
    const w = el.offsetWidth || 0;
    const h = el.offsetHeight || 0;
    if (el.tagName === "AUDIO") return Number.isFinite(el.duration) && el.duration > 0;
    return w >= 80 && h >= 45;
  };

  const nodes = () =>
    [...document.querySelectorAll("video, audio")].filter(visible);

  const snapshot = (el, i, total) => {
    if (!el) return null;
    const w = el.offsetWidth || 0;
    const h = el.offsetHeight || 0;
    const cls = String(el.className || "");
    const dur = Number.isFinite(el.duration) ? el.duration : 0;
    return {
      i,
      total,
      tag: el.tagName.toLowerCase(),
      width: el.videoWidth || w,
      height: el.videoHeight || h,
      boxW: w,
      boxH: h,
      duration: dur,
      currentTime: el.currentTime || 0,
      paused: Boolean(el.paused),
      ended: Boolean(el.ended),
      playbackRate: el.playbackRate || 1,
      muted: Boolean(el.muted),
      readyState: el.readyState || 0,
      main: /html5-main-video|video-stream/.test(cls) || Boolean(el.closest("#movie_player")),
      label: dur
        ? `${Math.round(w)}×${Math.round(h)} · ${Math.round(dur)}s${el.paused ? "" : " · 播放中"}`
        : `${Math.round(w)}×${Math.round(h)}`,
    };
  };

  const score = (el) => {
    const w = el.offsetWidth || 0;
    const h = el.offsetHeight || 0;
    const area = w * h;
    const cls = String(el.className || "");
    const dur = Number.isFinite(el.duration) ? el.duration : 0;
    let s = Math.min(area / 800, 500);
    if (/html5-main-video/.test(cls)) s += 900;
    if (/video-stream/.test(cls)) s += 200;
    if (el.closest("#movie_player, .html5-video-player, .bpx-player-container, .bilibili-player, .xgplayer, .jwplayer")) {
      s += 250;
    }
    if (!el.paused && !el.ended) s += 320;
    if ((el.currentTime || 0) > 0.4) s += 120;
    if (dur >= 8) s += 80;
    if (dur >= 60) s += 70;
    if ((el.readyState || 0) >= 2) s += 40;
    const st = window.getComputedStyle(el);
    if (st.display === "none" || st.visibility === "hidden" || st.opacity === "0") s -= 700;
    if (area < 160 * 90) s -= 450;
    if (el.tagName === "AUDIO") s -= 60;
    return s;
  };

  const mark = (el) => {
    globalThis.__plSelectedPlayer = el || null;
  };

  const looksIdle = (el) => Boolean(el.paused || el.ended) && (el.currentTime || 0) < 1;

  const pick = () => {
    const all = nodes();
    globalThis.__plVideoCount = all.length;
    if (!all.length) return null;
    if (Number.isInteger(o.index) && all[o.index]) {
      globalThis[KEY] = o.index;
      mark(all[o.index]);
      return { el: all[o.index], all, idx: o.index };
    }
    const scored = all.map((el, i) => ({ el, i, s: score(el) }));
    const ranked = scored.slice().sort((a, b) => b.s - a.s);
    const bestEntry = ranked[0];
    const best = bestEntry.el;
    const stored = globalThis[KEY];
    const storedEntry = Number.isInteger(stored) && scored[stored] ? scored[stored] : null;
    const prev = globalThis.__plSelectedPlayer;
    const markedEntry = prev && prev.isConnected ? scored.find((entry) => entry.el === prev) || null : null;
    const stickyEntry = storedEntry || markedEntry;
    const sticky = stickyEntry?.el || null;
    const staleSticky = Boolean(
      stickyEntry &&
      bestEntry &&
      sticky !== best &&
      bestEntry.s - stickyEntry.s > 80 &&
      looksIdle(sticky) &&
      ((!best.paused && !best.ended) || (best.currentTime || 0) > (sticky.currentTime || 0) + 2)
    );
    if (!o.fresh && stickyEntry && !staleSticky) {
      mark(sticky);
      globalThis[KEY] = stickyEntry.i;
      return { el: sticky, all, idx: stickyEntry.i };
    }
    globalThis[KEY] = bestEntry.i;
    mark(best);
    return { el: best, all, idx: bestEntry.i };
  };

  const playResult = (el) => {
    if (o.fromStart && el.currentTime > 0.5) el.currentTime = 0;
    if (el.muted && !globalThis.__plSiMute) el.muted = false;
    if (o.action === "pause") {
      el.pause();
      return { ok: Boolean(el.paused), paused: Boolean(el.paused), currentTime: el.currentTime, duration: el.duration };
    }
    const play = el.play?.();
    if (play && typeof play.then === "function") {
      return play
        .then(() => ({
          ok: true,
          paused: el.paused,
          currentTime: el.currentTime,
          duration: el.duration,
        }))
        .catch((err) => ({
          ok: false,
          error: err?.message || String(err),
          paused: el.paused,
          currentTime: el.currentTime,
          duration: el.duration,
        }));
    }
    return { ok: true, paused: el.paused, currentTime: el.currentTime, duration: el.duration };
  };

  if (cmd === "list") {
    const all = nodes();
    globalThis.__plVideoCount = all.length;
    return all.map((el, i) => snapshot(el, i, all.length));
  }
  if (cmd === "select") {
    const all = nodes();
    globalThis.__plVideoCount = all.length;
    const i = Number(o.index);
    if (!all[i]) return { ok: false, error: "no-video", count: all.length };
    if (globalThis.__plLiveWatch && globalThis.__plLiveWatch.el !== all[i]) {
      globalThis.__plLiveWatch.dispose?.();
      delete globalThis.__plLiveWatch;
    }
    globalThis[KEY] = i;
    mark(all[i]);
    return { ok: true, video: snapshot(all[i], i, all.length), count: all.length };
  }
  if (cmd === "unwatch") {
    const watch = globalThis.__plLiveWatch;
    if (o.watchId && watch?.owner && watch.owner !== o.watchId) {
      return { ok: true, skipped: true };
    }
    watch?.dispose?.();
    delete globalThis.__plLiveWatch;
    return { ok: true };
  }
  if (cmd === "restore") {
    globalThis.__plSiMute = false;
    const tap = globalThis.__plAudioTap;
    if (tap?.speaker) {
      if (o.fadeSeconds && tap.speaker.gain.linearRampToValueAtTime) {
        const now = tap.ctx?.currentTime ?? 0;
        tap.speaker.gain.cancelScheduledValues?.(now);
        tap.speaker.gain.setValueAtTime(tap.speaker.gain.value, now);
        tap.speaker.gain.linearRampToValueAtTime(1, now + Math.min(.2, o.fadeSeconds));
      } else {
        tap.speaker.gain.cancelScheduledValues?.(tap.ctx?.currentTime ?? 0);
        tap.speaker.gain.value = 1;
      }
    }
    if (tap?.guard) {
      tap.el?.removeEventListener?.("volumechange", tap.guard);
      tap.el?.removeEventListener?.("play", tap.guard);
      delete tap.guard;
    }
    if (tap?.el) {
      tap.el.muted = Boolean(tap.prevMuted);
      if (Number.isFinite(Number(tap.prevVolume))) tap.el.volume = tap.prevVolume;
    }
    return { ok: true, index: Number.isInteger(globalThis[KEY]) ? globalThis[KEY] : 0 };
  }

  const fastCmd = cmd === "state" || cmd === "control" || cmd === "silence" || cmd === "seek";
  const watchedEl = globalThis.__plLiveWatch?.el;
  let el;
  let all = null;
  let idx;
  let count;
  if (
    fastCmd && !o.fresh && !Number.isInteger(o.index) && watchedEl?.isConnected &&
    (!globalThis.__plSelectedPlayer || watchedEl === globalThis.__plSelectedPlayer)
  ) {
    el = watchedEl;
    idx = Number.isInteger(globalThis[KEY]) ? globalThis[KEY] : 0;
    count = Number.isInteger(globalThis.__plVideoCount) && globalThis.__plVideoCount > 0
      ? globalThis.__plVideoCount
      : 1;
  } else {
    const picked = pick();
    if (!picked) return { ok: false, error: "no-video", count: 0 };
    el = picked.el;
    all = picked.all;
    idx = picked.idx;
    count = all.length;
  }
  if (cmd === "pick" || cmd === "snapshot") {
    return { ok: true, video: snapshot(el, idx, all.length), videos: all.map((n, i) => snapshot(n, i, all.length)) };
  }
  const tapLive = (tap, node) => Boolean(tap?.el && tap.el === node && tap.el.isConnected !== false);
  const speakerOff = (tap) => Boolean(tap?.speaker && tap.speaker.gain.value === 0);
  const attachSilence = (node) => {
    try {
      const AC = window.AudioContext || window.webkitAudioContext;
      const ctx = new AC();
      const src = ctx.createMediaElementSource(node);
      const speaker = ctx.createGain();
      src.connect(speaker);
      speaker.connect(ctx.destination);
      speaker.gain.value = 0;
      ctx.resume?.();
      globalThis.__plAudioTap = {
        ctx,
        src,
        speaker,
        dest: null,
        el: node,
        prevMuted: node.muted,
        prevVolume: node.volume,
      };
    } catch (err) {
      globalThis.__plAudioTap = {
        fallback: true,
        el: node,
        prevMuted: node.muted,
        prevVolume: node.volume,
        error: String(err?.message || err),
      };
      node.muted = true;
      node.volume = 0;
    }
  };

  if (cmd === "watch") {
    globalThis.__plLiveWatch?.dispose?.();
    const watch = { el, owner: o.watchId || null, seekRevision: 0, pauseRevision: 0,
      userPaused: Boolean(el.paused && !o.initiallyPlaying), ignoredPauses: 0, ignoredPlays: 0 };
    const pause = () => {
      if (watch.ignoredPauses) watch.ignoredPauses--;
      else if (!el.ended) { watch.userPaused = true; watch.pauseRevision++; }
    };
    const play = () => { if (watch.ignoredPlays) watch.ignoredPlays--; else watch.userPaused = false; };
    const seek = () => { watch.seekRevision++; };
    el.addEventListener('pause', pause);
    el.addEventListener('play', play);
    el.addEventListener('seeking', seek);
    watch.dispose = () => {
      el.removeEventListener('pause', pause);
      el.removeEventListener('play', play);
      el.removeEventListener('seeking', seek);
    };
    globalThis.__plLiveWatch = watch;
    return { ok: true };
  }
  if (cmd === "state") {
    const tap = globalThis.__plAudioTap;
    const live = tapLive(tap, el);
    return {
      ok: true,
      currentTime: el.currentTime || 0,
      duration: Number.isFinite(el.duration) ? el.duration : 0,
      paused: Boolean(el.paused),
      ended: Boolean(el.ended),
      playbackRate: el.playbackRate || 1,
      seeking: Boolean(el.seeking),
      readyState: el.readyState || 0,
      muted: Boolean(el.muted),
      ...(globalThis.__plLiveWatch?.el === el ? {
        userPaused: globalThis.__plLiveWatch.userPaused,
        seekRevision: globalThis.__plLiveWatch.seekRevision,
        pauseRevision: globalThis.__plLiveWatch.pauseRevision,
      } : {}),
      silenced: Boolean(globalThis.__plSiMute && live && (speakerOff(tap) || (tap?.fallback && el.muted))),
      index: idx,
      count,
    };
  }
  if (cmd === "control") {
    const watch = globalThis.__plLiveWatch;
    if (o.system && watch?.el === el) {
      if (o.action === 'pause' && !el.paused) watch.ignoredPauses++;
      if (o.action === 'play' && el.paused) watch.ignoredPlays++;
    }
    return playResult(el);
  }
  if (cmd === "silence") {
    globalThis.__plSiMute = true;
    const tap = globalThis.__plAudioTap;
    const live = tapLive(tap, el);
    let rebound = false;
    if (live && tap.speaker) {
      if (o.fadeSeconds && tap.speaker.gain.linearRampToValueAtTime) {
        const now = tap.ctx?.currentTime ?? 0;
        tap.speaker.gain.cancelScheduledValues?.(now);
        tap.speaker.gain.setValueAtTime(tap.speaker.gain.value, now);
        tap.speaker.gain.linearRampToValueAtTime(0, now + Math.min(.2, o.fadeSeconds));
      } else {
        // Cancel a previous restore ramp before closing the original track.
        tap.speaker.gain.cancelScheduledValues?.(tap.ctx?.currentTime ?? 0);
        tap.speaker.gain.value = 0;
      }
    } else if (live && tap.fallback && tap.el) {
      tap.el.muted = true;
      tap.el.volume = 0;
    } else {
      if (tap && !live) {
        if (tap.guard) {
          try {
            tap.el?.removeEventListener?.("volumechange", tap.guard);
            tap.el?.removeEventListener?.("play", tap.guard);
          } catch {
            /* ignore */
          }
          delete tap.guard;
        }
        try { tap.src?.disconnect?.(); } catch { /* ignore */ }
        try { tap.speaker?.disconnect?.(); } catch { /* ignore */ }
        try { tap.dest?.disconnect?.(); } catch { /* ignore */ }
        try {
          const closed = tap.ctx?.close?.();
          if (closed && typeof closed.catch === "function") closed.catch(() => {});
        } catch {
          /* ignore */
        }
        globalThis.__plAudioTap = null;
      }
      attachSilence(el);
      rebound = Boolean(tap && !live);
    }
    const currentTap = globalThis.__plAudioTap;
    if (currentTap?.fallback && !currentTap.guard) {
      currentTap.guard = () => {
        if (!globalThis.__plSiMute || globalThis.__plAudioTap !== currentTap) return;
        if (!currentTap.el.muted) currentTap.el.muted = true;
        if (currentTap.el.volume !== 0) currentTap.el.volume = 0;
      };
      currentTap.el.addEventListener('volumechange', currentTap.guard);
      currentTap.el.addEventListener('play', currentTap.guard);
    }
    return {
      ok: true,
      via: globalThis.__plAudioTap?.fallback ? "element-mute" : "webaudio",
      rebound,
      index: idx,
    };
  }
  if (cmd === "seek") {
    if (o.paused) el.pause();
    el.currentTime = Number(o.seconds) || 0;
    const play = o.paused ? null : el.play?.();
    if (play && typeof play.catch === "function") play.catch(() => {});
    return { ok: true, currentTime: el.currentTime, duration: el.duration, index: idx, count };
  }
  if (cmd === "media") {
    const src = el.currentSrc || el.src || "";
    const seen = [src];
    for (const node of document.querySelectorAll("video, audio, source")) {
      const href = node.currentSrc || node.src;
      if (href) seen.push(href);
    }
    try {
      for (const entry of performance.getEntriesByType("resource")) {
        if (entry.name) seen.push(entry.name);
      }
    } catch {
      /* ignore */
    }
    const audioSrc = seen.find((href) =>
      /video\.twimg\.com\/.*\/(?:aud|audio)\//i.test(href) ||
      /video\.twimg\.com\/.*\/vid\/mp4a\//i.test(href)
    ) || "";
    const cover = el.poster || document.querySelector?.('meta[property="og:image"], meta[name="twitter:image"]')?.content;
    let poster;
    try {
      const resolved = cover && new URL(cover, document.baseURI);
      if (resolved && /^https?:$/.test(resolved.protocol)) poster = resolved.href;
    } catch { /* ignore malformed artwork */ }
    if (!poster && o.capturePoster && el.videoWidth && el.videoHeight && el.readyState >= 2) {
      try {
        const canvas = document.createElement("canvas");
        canvas.width = 160;
        canvas.height = Math.min(160, Math.max(1, Math.round(160 * el.videoHeight / el.videoWidth)));
        canvas.getContext("2d").drawImage(el, 0, 0, canvas.width, canvas.height);
        poster = canvas.toDataURL("image/jpeg", 0.75);
      } catch { /* a cross-origin player may prevent reading frames */ }
    }
    return {
      src,
      audioSrc,
      poster,
      duration: Number.isFinite(el.duration) ? el.duration : null,
      live: el.duration === Infinity,
    };
  }
  return { ok: false, error: "unknown-cmd" };
}

/**
 * Record audio from the picked media element via captureStream.
 * Used when tabCapture is blocked (extension not invoked on the tab).
 * cmd: start | take | stop
 */
export function plPageAudio(cmd, arg) {
  const g = globalThis;
  const o = arg && typeof arg === "object" ? arg : {};
  const pick = () =>
    (globalThis.__plSelectedPlayer?.isConnected ? globalThis.__plSelectedPlayer : null) ||
    document.querySelector("video.html5-main-video") ||
    document.querySelector("video.video-stream") ||
    [...document.querySelectorAll("video")].sort(
      (a, b) => (b.offsetWidth || 0) * (b.offsetHeight || 0) - (a.offsetWidth || 0) * (a.offsetHeight || 0),
    )[0] ||
    null;

  const startRec = (el) => {
    const tap = g.__plAudioTap;
    if (
      tap &&
      !tap.dest &&
      tap.ctx &&
      tap.src &&
      (!tap.el || tap.el === el) &&
      typeof tap.ctx.createMediaStreamDestination === "function"
    ) {
      try {
        const dest = tap.ctx.createMediaStreamDestination();
        tap.src.connect(dest);
        tap.dest = dest;
        tap.destLazy = true;
      } catch {
        /* fall back to captureStream */
      }
    }
    let stream = null;
    if (tap?.dest?.stream && tap.dest.stream.getAudioTracks?.().length) {
      stream = tap.dest.stream;
    } else {
      const cap = el.captureStream || el.mozCaptureStream;
      if (!cap) return { ok: false, error: "当前播放器不支持从画面取声。" };
      const media = cap.call(el);
      const audioTracks = media.getAudioTracks();
      if (!audioTracks.length) return { ok: false, error: "这个画面没有音轨。" };
      stream = new MediaStream(audioTracks);
    }
    if (!stream.getAudioTracks().length) return { ok: false, error: "这个画面没有音轨。" };
    const types = ["audio/webm;codecs=opus", "audio/webm", "audio/ogg;codecs=opus"];
    const mime = types.find((t) => typeof MediaRecorder !== "undefined" && MediaRecorder.isTypeSupported?.(t)) || "";
    const rec = new MediaRecorder(stream, mime ? { mimeType: mime } : {});
    const chunks = [];
    rec.ondataavailable = (e) => {
      if (e.data && e.data.size) chunks.push(e.data);
    };
    rec.start(1000);
    g.__plPageAudio = { rec, chunks, stream, t0: Date.now(), mime: rec.mimeType || mime || "audio/webm" };
    if (o.fromStart && el.currentTime > 0.5) el.currentTime = 0;
    // Restarting the recorder must not restart the media. In particular,
    // play() on an ended video rewinds it to zero and corrupts the timeline.
    // Interpret holds the picture until the first Chinese audio is ready.
    if (cmd === "start" && el.paused && !el.ended && o.autoplay !== false) {
      const p = el.play?.();
      if (p && typeof p.catch === "function") p.catch(() => {});
    }
    return { ok: true };
  };

  const toB64 = (blob) =>
    new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => {
        const s = String(reader.result || "");
        const i = s.indexOf(",");
        resolve(i >= 0 ? s.slice(i + 1) : s);
      };
      reader.onerror = () => reject(new Error("读音频失败"));
      reader.readAsDataURL(blob);
    });

  if (cmd === "start") {
    const el = pick();
    if (!el) return { ok: false, error: "找不到可取声的视频。" };
    if (g.__plPageAudio?.rec && g.__plPageAudio.rec.state !== "inactive") {
      try {
        g.__plPageAudio.rec.stop();
      } catch {
        /* ignore */
      }
    }
    return startRec(el);
  }

  if (cmd === "take") {
    const sess = g.__plPageAudio;
    if (!sess?.rec) return Promise.resolve({ ok: false, error: "还没开始取声。" });
    const el = pick();
    return new Promise((resolve) => {
      const finish = async () => {
        const blob = new Blob(sess.chunks, { type: sess.mime });
        const seconds = (Date.now() - sess.t0) / 1000;
        let b64 = "";
        try {
          b64 = await toB64(blob);
        } catch {
          b64 = "";
        }
        const next = el ? startRec(el) : { ok: false };
        resolve({
          ok: true,
          b64,
          mime: sess.mime,
          seconds,
          size: blob.size,
          continued: Boolean(next.ok),
        });
      };
      if (sess.rec.state === "inactive") {
        finish();
        return;
      }
      sess.rec.onstop = finish;
      try {
        sess.rec.stop();
      } catch {
        finish();
      }
    });
  }

  if (cmd === "stop") {
    const sess = g.__plPageAudio;
    g.__plPageAudio = null;
    try {
      sess?.rec?.stop();
    } catch {
      /* ignore */
    }
    try {
      sess?.stream?.getTracks?.().forEach((t) => t.stop());
    } catch {
      /* ignore */
    }
    if (g.__plAudioTap?.destLazy) {
      try {
        g.__plAudioTap.src?.disconnect?.(g.__plAudioTap.dest);
      } catch {
        /* ignore */
      }
      g.__plAudioTap.dest = null;
      g.__plAudioTap.destLazy = false;
    }
    return { ok: true };
  }
  return { ok: false, error: "unknown-cmd" };
}

/** Pure scoring for tests. Keep weights aligned with plVideo. */
export function scoreVideoInfo(v) {
  const area = (Number(v.boxW) || 0) * (Number(v.boxH) || 0);
  let s = Math.min(area / 800, 500);
  if (v.mainClass) s += 900;
  if (v.streamClass) s += 200;
  if (v.inPlayer) s += 250;
  if (v.playing) s += 320;
  if ((v.currentTime || 0) > 0.4) s += 120;
  if ((v.duration || 0) >= 8) s += 80;
  if ((v.duration || 0) >= 60) s += 70;
  if ((v.readyState || 0) >= 2) s += 40;
  if (v.hidden) s -= 700;
  if (area && area < 160 * 90) s -= 450;
  if (v.tag === "audio") s -= 60;
  return s;
}

export function pickBestVideoIndex(infos) {
  if (!infos?.length) return -1;
  let best = 0;
  let bestScore = -Infinity;
  infos.forEach((v, i) => {
    const s = scoreVideoInfo(v);
    if (s > bestScore) {
      bestScore = s;
      best = i;
    }
  });
  return best;
}
