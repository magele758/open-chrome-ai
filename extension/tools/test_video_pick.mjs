import { pickBestVideoIndex, plPageAudio, plVideo, scoreVideoInfo } from "../lib/video-pick.js";
import { cleanTranslation } from "../lib/interpret.js";

function assert(cond, msg) {
  if (!cond) throw new Error(msg);
}

const preview = {
  boxW: 160,
  boxH: 90,
  duration: 8,
  currentTime: 0,
  playing: false,
  mainClass: false,
  inPlayer: false,
  hidden: false,
  tag: "video",
  readyState: 1,
};
const main = {
  boxW: 1280,
  boxH: 720,
  duration: 660,
  currentTime: 12,
  playing: true,
  mainClass: true,
  inPlayer: true,
  hidden: false,
  tag: "video",
  readyState: 4,
};
const adish = {
  boxW: 640,
  boxH: 360,
  duration: 15,
  currentTime: 2,
  playing: true,
  mainClass: false,
  inPlayer: true,
  hidden: false,
  tag: "video",
  readyState: 4,
};

assert(scoreVideoInfo(main) > scoreVideoInfo(preview), "main beats preview");
assert(scoreVideoInfo(main) > scoreVideoInfo(adish), "html5-main-video beats other in-player");
assert(pickBestVideoIndex([preview, adish, main]) === 2, "pick main among three");
assert(pickBestVideoIndex([preview, adish]) === 1, "playing larger wins without main class");
assert(pickBestVideoIndex([]) === -1, "empty");

assert(cleanTranslation("<think>plan</think>\n你好世界", "x") === "你好世界", "strip think");

{
  const makeEl = () => ({
    tagName: "VIDEO",
    className: "html5-main-video",
    offsetWidth: 1280,
    offsetHeight: 720,
    videoWidth: 1280,
    videoHeight: 720,
    duration: 60,
    currentTime: 3,
    paused: false,
    ended: false,
    muted: false,
    volume: 1,
    readyState: 4,
    playbackRate: 1,
    isConnected: true,
    closest: () => ({}),
    getAttribute: () => "",
    setAttribute(key) { if (key === "data-pagelens-player") branded.push(key); },
  });
  const first = makeEl();
  const second = makeEl();
  let current = first;
  const gains = [];
  const branded = [];
  globalThis.document = {
    querySelectorAll: () => [current],
  };
  globalThis.getComputedStyle = () => ({ display: "block", visibility: "visible", opacity: "1" });
  globalThis.window = globalThis;
  globalThis.AudioContext = class {
    createMediaElementSource(el) {
      this.el = el;
      return { connect() {} };
    }
    createGain() {
      const node = { connect() {}, gain: { value: 1 } };
      gains.push(node);
      return node;
    }
    createMediaStreamDestination() { return { stream: { getAudioTracks: () => [{}] } }; }
    resume() {}
  };
  delete globalThis.__plAudioTap;
  delete globalThis.__plSiMute;
  const a = plVideo("silence");
  assert(a.via === "webaudio", "silence uses webaudio");
  assert(gains[0].gain.value === 0, "speaker gain is 0");
  assert(plVideo("state").silenced === true, "state reports silenced");
  let cancelledRamp = false;
  gains[0].gain.value = .5;
  gains[0].gain.cancelScheduledValues = () => { cancelledRamp = true; };
  plVideo('silence', { fadeSeconds: 0 });
  assert(cancelledRamp, 'immediate mute cancels a pending original-audio restore ramp');
  assert(gains[0].gain.value === 0, 'mute closes the original track immediately');
  first.isConnected = false;
  current = second;
  const b = plVideo("silence");
  assert(b.rebound === true, "YouTube remount must rebuild the tap on the new video");
  assert(gains[1].gain.value === 0, "new tap is silent");
  assert(globalThis.__plAudioTap.el === second, "tap follows the new video");
  assert(plVideo("state").silenced === true, "new element is silenced");
  delete globalThis.__plAudioTap;
  delete globalThis.__plSiMute;
  const listeners = new Map();
  second.addEventListener = (name, fn) => listeners.set(name, fn);
  second.removeEventListener = name => listeners.delete(name);
  globalThis.AudioContext = class { constructor() { throw Error('already attached'); } };
  assert(plVideo('silence').via === 'element-mute', 'fallback mute');
  second.muted = false; second.volume = 1;
  listeners.get('volumechange')();
  assert(second.muted && second.volume === 0, 'host volume changes cannot reopen original');
  plVideo('restore');
  assert(!listeners.size, 'restore releases the mute guard');
  assert(!second.muted && second.volume === 1, 'restore recovers original settings');
  assert(branded.length === 0, "plVideo must not set data-pagelens-player");
  delete globalThis.__plAudioTap;
  delete globalThis.__plSiMute;
  delete globalThis.__plSelectedPlayer;
}

{
  const branded = [];
  const makeEl = (info) => ({
    tagName: "VIDEO",
    className: info.className,
    offsetWidth: info.w,
    offsetHeight: info.h,
    videoWidth: info.w,
    videoHeight: info.h,
    duration: info.duration,
    currentTime: info.currentTime,
    paused: info.paused,
    ended: false,
    muted: false,
    volume: 1,
    readyState: 4,
    playbackRate: 1,
    isConnected: true,
    closest: (sel) => (sel.includes("html5-video-player") && info.inPlayer ? {} : null),
    getAttribute: () => "",
    setAttribute(key) { if (key === "data-pagelens-player") branded.push(key); },
    removeAttribute() {},
  });
  const preview = makeEl({ id: "preview", className: "", w: 160, h: 90, duration: 8, currentTime: 0, paused: true, inPlayer: false });
  const main = makeEl({ id: "main", className: "html5-main-video", w: 1280, h: 720, duration: 660, currentTime: 40, paused: true, inPlayer: true });
  globalThis.document = {
    querySelectorAll: () => [preview, main],
  };
  globalThis.getComputedStyle = () => ({ display: "block", visibility: "visible", opacity: "1" });
  delete globalThis.__plVideoIndex;
  delete globalThis.__plSelectedPlayer;
  globalThis.__plVideoIndex = 0;
  globalThis.__plSelectedPlayer = preview;
  const st = plVideo("state");
  assert(Math.abs(st.currentTime - 40) < 0.01, `stale preview must not win over mid-video main, got ${st.currentTime}`);
  assert(branded.length === 0, "plVideo must not set data-pagelens-player");
  delete globalThis.__plVideoIndex;
  delete globalThis.__plSelectedPlayer;
}

{
  // 1. unwatch & restore must succeed before pick() even when the video is detached/hidden
  const makeEl = () => {
    const listeners = new Map();
    return {
      tagName: "VIDEO",
      className: "html5-main-video",
      offsetWidth: 1280,
      offsetHeight: 720,
      videoWidth: 1280,
      videoHeight: 720,
      duration: 120,
      currentTime: 5,
      paused: false,
      ended: false,
      muted: false,
      volume: 0.75,
      readyState: 4,
      playbackRate: 1,
      isConnected: true,
      closest: () => ({}),
      addEventListener(name, fn) { listeners.set(name, fn); },
      removeEventListener(name, fn) { if (listeners.get(name) === fn) listeners.delete(name); },
      _listeners: listeners,
    };
  };
  const v = makeEl();
  let qsaCalls = 0;
  let visibleList = [v];
  globalThis.document = { querySelectorAll: () => { qsaCalls++; return visibleList; } };
  globalThis.getComputedStyle = () => ({ display: "block", visibility: "visible", opacity: "1" });
  globalThis.window = globalThis;
  let cancelCount = 0;
  let rampTarget = null;
  globalThis.AudioContext = class {
    constructor() { this.currentTime = 10; }
    createMediaElementSource() { return { connect() {}, disconnect() {} }; }
    createGain() {
      return {
        connect() {},
        disconnect() {},
        gain: {
          value: 1,
          cancelScheduledValues() { cancelCount++; },
          setValueAtTime() {},
          linearRampToValueAtTime(val) { rampTarget = val; },
        },
      };
    }
    resume() {}
  };
  delete globalThis.__plAudioTap;
  delete globalThis.__plSiMute;
  delete globalThis.__plLiveWatch;
  delete globalThis.__plSelectedPlayer;
  delete globalThis.__plVideoIndex;
  delete globalThis.__plVideoCount;

  assert(plVideo("watch").ok, "watch attaches");
  assert(v._listeners.size === 3, "watch registers 3 listeners");
  assert(plVideo("silence").via === "webaudio", "silence via webaudio");
  globalThis.__plVideoIndex = 2;

  // Detach video: querySelectorAll now returns []
  v.isConnected = false;
  visibleList = [];
  qsaCalls = 0;
  const uw = plVideo("unwatch");
  assert(uw.ok === true, "unwatch works with no visible video");
  assert(qsaCalls === 0, "unwatch does not call querySelectorAll");
  assert(!globalThis.__plLiveWatch, "unwatch deletes __plLiveWatch");
  assert(v._listeners.size === 0, "unwatch disposes listeners");

  const rFade = plVideo("restore", { fadeSeconds: 0.1 });
  assert(rFade.ok === true && rFade.index === 2, "restore with fade works when detached");
  assert(qsaCalls === 0, "restore does not call querySelectorAll");
  assert(globalThis.__plSiMute === false, "restore resets __plSiMute");
  assert(rampTarget === 1 && cancelCount === 1, "restore fade schedules ramp to 1");

  globalThis.__plAudioTap.speaker.gain.value = 0;
  const rNow = plVideo("restore");
  assert(rNow.ok === true && rNow.index === 2, "immediate restore works when detached");
  assert(cancelCount === 2 && globalThis.__plAudioTap.speaker.gain.value === 1, "immediate restore cancels scheduled values and sets gain=1");
  assert(v.muted === false && v.volume === 0.75, "restore recovers prevMuted and prevVolume");

  // Detached restore also detaches fallback guard listeners
  const v2 = makeEl();
  const guard = () => {};
  v2.addEventListener("volumechange", guard);
  v2.addEventListener("play", guard);
  v2.muted = true;
  v2.volume = 0;
  globalThis.__plSiMute = true;
  globalThis.__plAudioTap = { fallback: true, el: v2, guard, prevMuted: false, prevVolume: 0.5 };
  const rFb = plVideo("restore");
  assert(rFb.ok === true && v2._listeners.size === 0 && !globalThis.__plAudioTap.guard, "detached restore clears fallback guard");
  assert(v2.muted === false && v2.volume === 0.5, "detached restore restores fallback muted/volume");

  delete globalThis.__plAudioTap;
  delete globalThis.__plSiMute;
  delete globalThis.__plLiveWatch;
  delete globalThis.__plSelectedPlayer;
  delete globalThis.__plVideoIndex;
  delete globalThis.__plVideoCount;
}

{
  // 2 & 3. Fast-path when watched + pick() single nodes() and single score() per node
  const makeEl = (info) => ({
    tagName: "VIDEO",
    className: info.className || "",
    offsetWidth: info.w,
    offsetHeight: info.h,
    videoWidth: info.w,
    videoHeight: info.h,
    duration: info.duration,
    currentTime: info.currentTime,
    paused: info.paused,
    ended: false,
    muted: false,
    volume: 1,
    readyState: 4,
    playbackRate: 1,
    isConnected: true,
    closest: (sel) => (sel.includes("html5-video-player") && info.inPlayer ? {} : null),
    addEventListener() {},
    removeEventListener() {},
    pause() { this.paused = true; },
    play() { this.paused = false; return Promise.resolve(); },
  });
  const p1 = makeEl({ w: 160, h: 90, duration: 8, currentTime: 0, paused: true, inPlayer: false });
  const p2 = makeEl({ w: 320, h: 180, duration: 15, currentTime: 0, paused: true, inPlayer: false });
  const p3 = makeEl({ w: 480, h: 270, duration: 30, currentTime: 0, paused: true, inPlayer: false });
  const main = makeEl({ className: "html5-main-video", w: 1280, h: 720, duration: 600, currentTime: 30, paused: false, inPlayer: true });
  let qsaCalls = 0;
  let styleCalls = 0;
  globalThis.document = { querySelectorAll: () => { qsaCalls++; return [p1, p2, p3, main]; } };
  globalThis.getComputedStyle = () => { styleCalls++; return { display: "block", visibility: "visible", opacity: "1" }; };
  globalThis.window = globalThis;
  globalThis.AudioContext = class {
    createMediaElementSource() { return { connect() {}, disconnect() {} }; }
    createGain() { return { connect() {}, disconnect() {}, gain: { value: 1 } }; }
    resume() {}
  };
  delete globalThis.__plAudioTap;
  delete globalThis.__plSiMute;
  delete globalThis.__plLiveWatch;
  delete globalThis.__plVideoCount;

  // Trigger staleSticky (sticky p1 vs playing main) and verify 1 nodes() + N score() calls
  globalThis.__plVideoIndex = 0;
  globalThis.__plSelectedPlayer = p1;
  const picked = plVideo("pick");
  assert(picked.ok && picked.video.i === 3, "pick resolves main over stale sticky preview");
  assert(qsaCalls === 1, `pick must call querySelectorAll once, got ${qsaCalls}`);
  assert(styleCalls === 4, `pick must call getComputedStyle once per node (4), got ${styleCalls}`);
  assert(globalThis.__plVideoCount === 4, "pick caches __plVideoCount");

  qsaCalls = 0;
  styleCalls = 0;
  globalThis.__plVideoIndex = 0;
  globalThis.__plSelectedPlayer = p1;
  const stUnwatched = plVideo("state");
  assert(stUnwatched.index === 3 && stUnwatched.count === 4, "unwatched state runs pick()");
  assert(qsaCalls === 1 && styleCalls === 4, `unwatched state calls nodes once & score once per node, got qsa=${qsaCalls} style=${styleCalls}`);

  // Start watch -> fast-path for state, control, silence, seek
  assert(plVideo("watch").ok, "watch attaches to main");
  qsaCalls = 0;
  styleCalls = 0;
  const stFast = plVideo("state");
  assert(stFast.ok && stFast.index === 3 && stFast.count === 4 && stFast.userPaused === false, "fast-path state returns cached idx/count and watch fields");
  const ctrlFast = plVideo("control", { action: "pause", system: true });
  assert(ctrlFast.ok && main.paused === true, "fast-path control pauses watched video");
  const silFast = plVideo("silence");
  assert(silFast.ok && silFast.index === 3, "fast-path silence works on watched video");
  const seekFast = plVideo("seek", { seconds: 42, paused: true });
  assert(seekFast.ok && seekFast.currentTime === 42 && seekFast.count === 4, "fast-path seek updates time and returns cached count");
  assert(qsaCalls === 0 && styleCalls === 0, `fast-path must not call querySelectorAll or getComputedStyle, got qsa=${qsaCalls} style=${styleCalls}`);

  // fresh: true or explicit index bypasses fast-path
  plVideo("state", { fresh: true });
  assert(qsaCalls === 1, "fresh: true bypasses fast-path");
  plVideo("state", { index: 1 });
  assert(qsaCalls === 2, "explicit index bypasses fast-path");

  // Disconnected watched element bypasses fast-path
  main.isConnected = false;
  qsaCalls = 0;
  plVideo("state");
  assert(qsaCalls === 1, "disconnected watched element falls back to pick()");

  plVideo("unwatch");
  delete globalThis.__plAudioTap;
  delete globalThis.__plSiMute;
  delete globalThis.__plLiveWatch;
  delete globalThis.__plSelectedPlayer;
  delete globalThis.__plVideoIndex;
  delete globalThis.__plVideoCount;
}

{
  // 4. Lazy MediaStreamDestination + plPageAudio stop cleanup + SPA rebind cleanup + executeScript self-containment
  const makeEl = () => {
    const listeners = new Map();
    return {
      tagName: "VIDEO",
      className: "html5-main-video",
      offsetWidth: 1280,
      offsetHeight: 720,
      videoWidth: 1280,
      videoHeight: 720,
      duration: 60,
      currentTime: 2,
      paused: false,
      ended: false,
      muted: false,
      volume: 1,
      readyState: 4,
      playbackRate: 1,
      isConnected: true,
      closest: () => ({}),
      addEventListener(name, fn) { listeners.set(name, fn); },
      removeEventListener(name, fn) { if (listeners.get(name) === fn) listeners.delete(name); },
      _listeners: listeners,
    };
  };
  const first = makeEl();
  const second = makeEl();
  let current = first;
  let destCreates = 0;
  const connectedTo = [];
  const disconnectedArgs = [];
  let speakerDisconnected = 0;
  let destDisconnected = 0;
  let ctxClosed = 0;
  let trackStopped = 0;

  globalThis.document = {
    querySelectorAll: () => [current],
    querySelector: () => current,
  };
  globalThis.getComputedStyle = () => ({ display: "block", visibility: "visible", opacity: "1" });
  globalThis.window = globalThis;
  globalThis.AudioContext = class {
    createMediaElementSource() {
      return {
        connect(target) { connectedTo.push(target); },
        disconnect(...args) { disconnectedArgs.push(args); },
      };
    }
    createGain() {
      return {
        connect() {},
        disconnect() { speakerDisconnected++; },
        gain: { value: 1 },
      };
    }
    createMediaStreamDestination() {
      destCreates++;
      return {
        stream: {
          getAudioTracks: () => [{}],
          getTracks: () => [{ stop() { trackStopped++; } }],
        },
        disconnect() { destDisconnected++; },
      };
    }
    resume() {}
    close() {
      ctxClosed++;
      return Promise.reject(new Error("already closed"));
    }
  };
  globalThis.MediaRecorder = class {
    static isTypeSupported() { return true; }
    constructor() { this.state = "inactive"; this.mimeType = "audio/webm"; }
    start() { this.state = "recording"; }
    stop() { this.state = "inactive"; }
  };
  delete globalThis.__plAudioTap;
  delete globalThis.__plSiMute;
  delete globalThis.__plLiveWatch;
  delete globalThis.__plSelectedPlayer;
  delete globalThis.__plVideoIndex;
  delete globalThis.__plVideoCount;
  delete globalThis.__plPageAudio;

  // Test executeScript self-containment by deserializing both functions
  const plVideoIsolated = new Function(`return (${plVideo.toString()})`)();
  const plPageAudioIsolated = new Function(`return (${plPageAudio.toString()})`)();

  const s1 = plVideoIsolated("silence");
  assert(s1.ok && s1.via === "webaudio", "isolated plVideo silences");
  assert(destCreates === 0, "attachSilence must NOT create MediaStreamDestination eagerly");
  assert(globalThis.__plAudioTap.dest === null, "tap.dest is null until plPageAudio needs it");

  const rStart = plPageAudioIsolated("start");
  assert(rStart.ok, "isolated plPageAudio starts using lazy dest");
  assert(destCreates === 1, "plPageAudio lazily creates MediaStreamDestination");
  assert(globalThis.__plAudioTap.dest !== null && globalThis.__plAudioTap.destLazy === true, "tap.dest and destLazy set");
  assert(connectedTo.includes(globalThis.__plAudioTap.dest), "src connected to lazy dest");
  const lazyDest = globalThis.__plAudioTap.dest;

  const rStop = plPageAudioIsolated("stop");
  assert(rStop.ok, "plPageAudio stops cleanly");
  assert(trackStopped === 1, "stream tracks stopped");
  assert(disconnectedArgs.some((args) => args[0] === lazyDest), "stop disconnects lazy dest from src");
  assert(globalThis.__plAudioTap.dest === null && globalThis.__plAudioTap.destLazy === false, "stop clears lazy dest");

  // Re-attach a dest so we verify SPA rebind disconnects src/speaker/dest and closes ctx
  assert(plPageAudioIsolated("start").ok, "lazy dest can be recreated on subsequent start");
  assert(destCreates === 2, "second start recreates MediaStreamDestination");
  disconnectedArgs.length = 0;
  first.isConnected = false;
  current = second;
  const s2 = plVideoIsolated("silence");
  assert(s2.ok && s2.rebound === true, "SPA replacement triggers rebind");
  assert(disconnectedArgs.length === 1 && disconnectedArgs[0].length === 0, "rebind disconnects old src");
  assert(speakerDisconnected === 1, "rebind disconnects old speaker");
  assert(destDisconnected === 1, "rebind disconnects old dest");
  assert(ctxClosed === 1, "rebind closes old AudioContext (catching rejection)");
  assert(globalThis.__plAudioTap.el === second && globalThis.__plAudioTap.dest === null, "new tap attached with dest: null");

  // Verify SPA rebind from fallback tap detaches old guard listeners
  const third = makeEl();
  const oldGuard = () => {};
  second.addEventListener("volumechange", oldGuard);
  second.addEventListener("play", oldGuard);
  globalThis.__plAudioTap = { fallback: true, el: second, guard: oldGuard, prevMuted: false, prevVolume: 1 };
  second.isConnected = false;
  current = third;
  const s3 = plVideoIsolated("silence");
  assert(s3.ok && s3.rebound === true, "fallback SPA replacement triggers rebind");
  assert(second._listeners.size === 0, "rebind removes old fallback guard listeners");

  // Flush microtasks to ensure rejected ctx.close() does not trigger unhandledRejection
  await new Promise((r) => setTimeout(r, 0));

  delete globalThis.__plAudioTap;
  delete globalThis.__plSiMute;
  delete globalThis.__plLiveWatch;
  delete globalThis.__plSelectedPlayer;
  delete globalThis.__plVideoIndex;
  delete globalThis.__plVideoCount;
  delete globalThis.__plPageAudio;
  delete globalThis.MediaRecorder;
}

{
  // Selecting another player explicitly must override an active __plLiveWatch fast path.
  let disposed = 0;
  const makePlayer = (time) => ({
    tagName: "VIDEO",
    className: "html5-main-video",
    offsetWidth: 1280,
    offsetHeight: 720,
    videoWidth: 1280,
    videoHeight: 720,
    duration: 120,
    currentTime: time,
    paused: false,
    ended: false,
    muted: false,
    volume: 1,
    readyState: 4,
    playbackRate: 1,
    isConnected: true,
    closest: () => ({}),
    getAttribute: () => "",
    addEventListener() {},
    removeEventListener() {},
  });
  const first = makePlayer(11);
  const second = makePlayer(77);
  globalThis.document = { querySelectorAll: () => [first, second] };
  globalThis.getComputedStyle = () => ({ display: "block", visibility: "visible", opacity: "1" });
  delete globalThis.__plVideoIndex;
  delete globalThis.__plSelectedPlayer;
  globalThis.__plLiveWatch = { el: first, dispose() { disposed++; } };
  globalThis.__plSelectedPlayer = first;
  assert(Math.abs(plVideo("state").currentTime - 11) < 0.01, "watched player returns fast-path state");
  const sel = plVideo("select", { index: 1 });
  assert(sel.ok && Math.abs(sel.video.currentTime - 77) < 0.01, "select picks second player");
  assert(disposed === 1 && !globalThis.__plLiveWatch, "select disposes stale live watch on different player");
  assert(Math.abs(plVideo("state").currentTime - 77) < 0.01, "state after select reads newly selected player");
  delete globalThis.__plVideoIndex;
  delete globalThis.__plSelectedPlayer;
  delete globalThis.__plVideoCount;
  delete globalThis.__plLiveWatch;
}

console.log("ok video-pick");
