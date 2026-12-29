import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { setTimeout as delay } from "node:timers/promises";
import { build } from "esbuild";
import { JSDOM, VirtualConsole } from "jsdom";
import { PANIC_STOP_BROADCAST_MSG } from "../lib/agent/content-panic-stop.js";
import {
  defaultSettings,
  defaultVoiceSettings,
  loadSettings,
  normalizeVoiceSettings,
  saveSettings,
} from "../lib/storage.js";
import { createSettingsPage } from "../sidepanel/settings-page.js";

const EXPECTED_VOICE_DEFAULTS = {
  enabled: false,
  mode: "ptt",
  autoSend: true,
  ttsReply: false,
  realtimeEnabled: false,
  realtimeProvider: "openai_realtime",
  realtimeBaseUrl: "",
  realtimeModel: "",
  realtimeApiKey: "",
};

const EXPECTED_ASR_DEFAULTS = {
  preset: "custom",
  baseUrl: "",
  model: "",
  apiKey: "",
  language: "",
};

const EXPECTED_TTS_DEFAULTS = {
  preset: "off",
  baseUrl: "",
  lang: "ZH",
  durationFactor: 1,
  bufferSegments: 5,
  preparationMode: "progressive",
  contextMode: "sentence",
  translateAheadSeconds: 600,
  bufferSeconds: 30,
  playbackMode: "sync",
  gapMs: 0,
};

const VOICE_KEYS = Object.keys(EXPECTED_VOICE_DEFAULTS);
const SIDEPANEL_DIR = fileURLToPath(new URL("../sidepanel/", import.meta.url));
const INDEX_HTML_URL = new URL("../sidepanel/index.html", import.meta.url);

function installGlobals(entries) {
  const saved = [];
  for (const [key, value] of Object.entries(entries)) {
    const desc = Object.getOwnPropertyDescriptor(globalThis, key);
    saved.push({ key, hadOwn: Boolean(desc), desc });
    Object.defineProperty(globalThis, key, {
      value,
      writable: true,
      configurable: true,
      enumerable: true,
    });
  }
  let restored = false;
  return () => {
    if (restored) return;
    restored = true;
    for (const { key, hadOwn, desc } of saved.reverse()) {
      if (hadOwn && desc) {
        Object.defineProperty(globalThis, key, desc);
      } else {
        delete globalThis[key];
      }
    }
  };
}

function makeMemoryLocalStorage() {
  const map = new Map();
  return {
    getItem: (key) => (map.has(String(key)) ? map.get(String(key)) : null),
    setItem: (key, value) => {
      map.set(String(key), String(value));
    },
    removeItem: (key) => {
      map.delete(String(key));
    },
    clear: () => {
      map.clear();
    },
  };
}

function makeChromeStorageArea(initial = {}) {
  const store = structuredClone(initial);
  return {
    store,
    area: {
      async get(keys) {
        if (keys == null) return structuredClone(store);
        if (typeof keys === "string") {
          return Object.hasOwn(store, keys) ? { [keys]: structuredClone(store[keys]) } : {};
        }
        if (Array.isArray(keys)) {
          const out = {};
          for (const key of keys) {
            if (Object.hasOwn(store, key)) out[key] = structuredClone(store[key]);
          }
          return out;
        }
        const out = {};
        for (const [key, fallback] of Object.entries(keys)) {
          out[key] = Object.hasOwn(store, key) ? structuredClone(store[key]) : structuredClone(fallback);
        }
        return out;
      },
      async set(values) {
        Object.assign(store, structuredClone(values));
      },
      async remove(keys) {
        for (const key of [].concat(keys)) delete store[key];
      },
    },
  };
}

function makeChromeMock({
  runtimeId = "test-pagelens-ext",
  initialLocal = {},
  initialSession = {},
  onTabsCreate,
  messageListeners = [],
} = {}) {
  const local = makeChromeStorageArea(initialLocal);
  const session = makeChromeStorageArea(initialSession);
  const noopEvent = { addListener() {}, removeListener() {} };
  const chrome = {
    storage: {
      local: local.area,
      session: session.area,
      onChanged: noopEvent,
    },
    runtime: {
      id: runtimeId,
      getURL: (path) => `chrome-extension://${runtimeId}/${String(path || "").replace(/^\/+/, "")}`,
      sendMessage: async () => ({ ok: false, error: "offline test mock" }),
      onMessage: {
        addListener(fn) {
          messageListeners.push(fn);
        },
        removeListener(fn) {
          const idx = messageListeners.indexOf(fn);
          if (idx >= 0) messageListeners.splice(idx, 1);
        },
      },
    },
    tabs: {
      get: async () => undefined,
      query: async () => [],
      create: async (details) => {
        onTabsCreate?.(details);
        return { id: 42, ...details };
      },
      onActivated: noopEvent,
      onUpdated: noopEvent,
      onRemoved: noopEvent,
      onAttached: noopEvent,
    },
    windows: {
      getCurrent: async () => ({ id: 1 }),
      getAll: async () => [{ id: 1 }],
      onCreated: noopEvent,
      onRemoved: noopEvent,
    },
    permissions: {
      contains: async () => false,
    },
    scripting: {
      executeScript: async () => [{ result: { ok: true } }],
    },
  };
  return { chrome, localStore: local.store, sessionStore: session.store, messageListeners };
}

async function until(check, label, maxAttempts = 200) {
  for (let i = 0; i < maxAttempts; i += 1) {
    if (check()) return;
    await delay(10);
  }
  assert.fail(typeof label === "function" ? label() : label);
}

test("defaultVoiceSettings & normalizeVoiceSettings defaults, edge cases, isolation, and round-trip", async (t) => {
  const { chrome } = makeChromeMock();
  t.after(installGlobals({ chrome }));

  assert.deepEqual(defaultVoiceSettings(), EXPECTED_VOICE_DEFAULTS);
  assert.deepEqual(defaultSettings().voice, EXPECTED_VOICE_DEFAULTS);
  assert.deepEqual(normalizeVoiceSettings(undefined), EXPECTED_VOICE_DEFAULTS);
  assert.deepEqual(normalizeVoiceSettings(null), EXPECTED_VOICE_DEFAULTS);

  // Mode, autoSend, booleans, realtimeProvider, and trimming edge cases
  assert.equal(normalizeVoiceSettings({ mode: "continuous" }).mode, "ptt");
  assert.equal(normalizeVoiceSettings({ mode: "" }).mode, "ptt");
  assert.equal(normalizeVoiceSettings({ mode: 123 }).mode, "ptt");
  assert.equal(normalizeVoiceSettings({ mode: "hands_free" }).mode, "hands_free");

  assert.equal(normalizeVoiceSettings({ autoSend: false }).autoSend, false);
  assert.equal(normalizeVoiceSettings({}).autoSend, true);

  assert.deepEqual(
    normalizeVoiceSettings({
      enabled: 1,
      mode: "invalid",
      ttsReply: "true",
      realtimeEnabled: "yes",
      realtimeProvider: "invalid_provider",
      realtimeBaseUrl: 42,
      realtimeModel: null,
      realtimeApiKey: undefined,
    }),
    EXPECTED_VOICE_DEFAULTS,
  );

  assert.deepEqual(
    normalizeVoiceSettings({
      enabled: true,
      mode: "hands_free",
      autoSend: false,
      ttsReply: true,
      realtimeEnabled: true,
      realtimeProvider: "gemini_live",
      realtimeBaseUrl: "  wss://realtime.example.test/v1  ",
      realtimeModel: "  gemini-live-2.5  ",
      realtimeApiKey: "  sk-voice-secret  ",
    }),
    {
      enabled: true,
      mode: "hands_free",
      autoSend: false,
      ttsReply: true,
      realtimeEnabled: true,
      realtimeProvider: "gemini_live",
      realtimeBaseUrl: "wss://realtime.example.test/v1",
      realtimeModel: "gemini-live-2.5",
      realtimeApiKey: "sk-voice-secret",
    },
  );

  // No voice keys leaked into default asr or tts
  const defaults = defaultSettings();
  assert.deepEqual(defaults.asr, EXPECTED_ASR_DEFAULTS);
  assert.deepEqual(defaults.tts, EXPECTED_TTS_DEFAULTS);
  for (const key of VOICE_KEYS) {
    assert.equal(Object.hasOwn(defaults.asr, key), false, `voice key "${key}" leaked into asr`);
    assert.equal(Object.hasOwn(defaults.tts, key), false, `voice key "${key}" leaked into tts`);
  }

  // saveSettings / loadSettings round-trip preserves hidden realtime fields
  const customVoice = {
    enabled: true,
    mode: "hands_free",
    autoSend: false,
    ttsReply: true,
    realtimeEnabled: true,
    realtimeProvider: "gemini_live",
    realtimeBaseUrl: "wss://example.test/ws",
    realtimeModel: "gemini-live-test",
    realtimeApiKey: "k-test",
  };
  await saveSettings({ ...defaults, voice: customVoice });
  const reloaded = await loadSettings();
  assert.deepEqual(reloaded.voice, customVoice);
});

test("#block-voice-input & #duplex-esc-page-inject DOM layout and settings round-trip", async (t) => {
  const { chrome } = makeChromeMock();
  t.after(installGlobals({ chrome }));

  const html = await readFile(INDEX_HTML_URL, "utf8");
  const dom1 = new JSDOM(html);
  const restoreDom1 = installGlobals({
    window: dom1.window,
    document: dom1.window.document,
    localStorage: makeMemoryLocalStorage(),
    Option: dom1.window.Option,
  });

  let reloadedSettings;
  const expectedCustomVoice = {
    enabled: true,
    mode: "hands_free",
    autoSend: false,
    ttsReply: true,
    realtimeEnabled: true,
    realtimeProvider: "gemini_live",
    realtimeBaseUrl: "wss://example.test/ws",
    realtimeModel: "gemini-live-test",
    realtimeApiKey: "k-test",
  };

  try {
    const doc = dom1.window.document;
    const { Node } = dom1.window;

    // #btn-mic uniqueness, position before #btn-stop / #btn-send, and default hidden state
    const micMatches = doc.querySelectorAll("#btn-mic");
    assert.equal(micMatches.length, 1, "#btn-mic must exist uniquely");
    const btnMic = micMatches[0];
    const composerRow = doc.querySelector(".composer .input-box .row");
    const btnStop = doc.querySelector("#btn-stop");
    const btnSend = doc.querySelector("#btn-send");
    assert.ok(composerRow && composerRow.contains(btnMic), "#btn-mic must live inside composer action row");
    assert.ok(btnStop && (btnMic.compareDocumentPosition(btnStop) & Node.DOCUMENT_POSITION_FOLLOWING), "#btn-mic must precede #btn-stop");
    assert.ok(btnSend && (btnMic.compareDocumentPosition(btnSend) & Node.DOCUMENT_POSITION_FOLLOWING), "#btn-mic must precede #btn-send");
    assert.equal(btnMic.classList.contains("hidden"), true);
    assert.equal(btnMic.hidden, true);

    const root1 = doc.querySelector("#view-settings");
    assert.ok(root1, "#view-settings must exist");
    const advanced = root1.querySelector("#settings-advanced");
    const blockDuplex = root1.querySelector("#block-duplex");
    const groupAudio = root1.querySelector("#settings-group-audio");
    assert.ok(advanced && blockDuplex && advanced.contains(blockDuplex), "#block-duplex must live inside #settings-advanced");
    assert.ok(groupAudio && advanced.contains(groupAudio), "#settings-group-audio must live inside #settings-advanced");

    // #duplex-esc-page-inject unique inside #block-duplex, unchecked by default
    const escMatches = doc.querySelectorAll("#duplex-esc-page-inject");
    assert.equal(escMatches.length, 1, "#duplex-esc-page-inject must exist uniquely");
    const ctrlEscInject = escMatches[0];
    assert.ok(blockDuplex.contains(ctrlEscInject), "#duplex-esc-page-inject must live inside #block-duplex");
    assert.equal(ctrlEscInject.checked, false);

    // #block-voice-input unique inside #settings-group-audio with all 5 controls
    const voiceBlockMatches = doc.querySelectorAll("#block-voice-input");
    assert.equal(voiceBlockMatches.length, 1, "#block-voice-input must exist uniquely");
    const blockVoice = voiceBlockMatches[0];
    assert.ok(groupAudio.contains(blockVoice), "#block-voice-input must live inside #settings-group-audio");

    const ctrlEnabled = blockVoice.querySelector("#voice-input-enabled");
    const ctrlMode = blockVoice.querySelector("#voice-input-mode");
    const ctrlAutoSend = blockVoice.querySelector("#voice-input-autosend");
    const ctrlTtsReply = blockVoice.querySelector("#voice-reply-tts");
    const ctrlRealtime = blockVoice.querySelector("#voice-realtime-enabled");
    assert.ok(ctrlEnabled && ctrlMode && ctrlAutoSend && ctrlTtsReply && ctrlRealtime);
    assert.equal(doc.querySelectorAll("#voice-input-enabled").length, 1);
    assert.equal(doc.querySelectorAll("#voice-input-mode").length, 1);
    assert.equal(doc.querySelectorAll("#voice-input-autosend").length, 1);
    assert.equal(doc.querySelectorAll("#voice-reply-tts").length, 1);
    assert.equal(doc.querySelectorAll("#voice-realtime-enabled").length, 1);

    // Expected HTML defaults
    assert.equal(ctrlEnabled.checked, false);
    assert.equal(ctrlMode.value, "ptt");
    assert.equal(ctrlAutoSend.checked, true);
    assert.equal(ctrlTtsReply.checked, false);
    assert.equal(ctrlRealtime.checked, false);

    const currentSettings = defaultSettings();
    currentSettings.duplex = { ...currentSettings.duplex, liveWatch: true };
    currentSettings.voice = {
      ...currentSettings.voice,
      realtimeProvider: "gemini_live",
      realtimeBaseUrl: "wss://example.test/ws",
      realtimeModel: "gemini-live-test",
      realtimeApiKey: "k-test",
    };

    createSettingsPage({
      root: root1,
      getSettings: () => currentSettings,
      onModelChange: () => {},
    });

    assert.equal(ctrlEscInject.checked, false);
    assert.equal(ctrlEnabled.checked, false);
    assert.equal(ctrlMode.value, "ptt");
    assert.equal(ctrlAutoSend.checked, true);
    assert.equal(ctrlTtsReply.checked, false);
    assert.equal(ctrlRealtime.checked, false);

    // Toggle all controls and dispatch change events
    const setAndDispatch = (el, prop, value) => {
      el[prop] = value;
      el.dispatchEvent(new dom1.window.Event("change", { bubbles: true }));
    };
    setAndDispatch(ctrlEscInject, "checked", true);
    setAndDispatch(ctrlEnabled, "checked", true);
    setAndDispatch(ctrlMode, "value", "hands_free");
    setAndDispatch(ctrlAutoSend, "checked", false);
    setAndDispatch(ctrlTtsReply, "checked", true);
    setAndDispatch(ctrlRealtime, "checked", true);

    assert.equal(currentSettings.duplex.escPageInject, true);
    assert.equal(currentSettings.duplex.liveWatch, true);
    assert.deepEqual(currentSettings.voice, expectedCustomVoice);

    await saveSettings(currentSettings);
    reloadedSettings = await loadSettings();
    assert.equal(reloadedSettings.duplex.escPageInject, true);
    assert.equal(reloadedSettings.duplex.liveWatch, true);
    assert.deepEqual(reloadedSettings.voice, expectedCustomVoice);
  } finally {
    restoreDom1();
    dom1.window.close();
  }

  // Re-render persisted settings in a fresh JSDOM instance
  const dom2 = new JSDOM(html);
  const restoreDom2 = installGlobals({
    window: dom2.window,
    document: dom2.window.document,
    localStorage: makeMemoryLocalStorage(),
    Option: dom2.window.Option,
  });
  try {
    const root2 = dom2.window.document.querySelector("#view-settings");
    createSettingsPage({
      root: root2,
      getSettings: () => reloadedSettings,
      onModelChange: () => {},
    });
    assert.equal(root2.querySelector("#duplex-esc-page-inject").checked, true);
    assert.equal(root2.querySelector("#voice-input-enabled").checked, true);
    assert.equal(root2.querySelector("#voice-input-mode").value, "hands_free");
    assert.equal(root2.querySelector("#voice-input-autosend").checked, false);
    assert.equal(root2.querySelector("#voice-reply-tts").checked, true);
    assert.equal(root2.querySelector("#voice-realtime-enabled").checked, true);
  } finally {
    restoreDom2();
    dom2.window.close();
  }

  // Also verify settings-form.js bindSettingFields preserves liveWatch and hidden realtime* fields
  const dom3 = new JSDOM(html);
  const restoreDom3 = installGlobals({
    window: dom3.window,
    document: dom3.window.document,
    localStorage: makeMemoryLocalStorage(),
    Option: dom3.window.Option,
  });
  const { state } = await import("../sidepanel/state.js");
  const { bindSettingFields } = await import("../sidepanel/settings-form.js");
  const prevSettings = state.settings;
  try {
    const doc = dom3.window.document;
    state.settings = {
      ...defaultSettings(),
      duplex: { ...defaultSettings().duplex, liveWatch: true, escPageInject: false },
      voice: {
        ...defaultSettings().voice,
        realtimeProvider: "gemini_live",
        realtimeBaseUrl: "wss://example.test/ws",
        realtimeModel: "gemini-live-test",
        realtimeApiKey: "k-test",
      },
    };
    bindSettingFields();
    const setAndDispatch = (el, prop, value) => {
      el[prop] = value;
      el.dispatchEvent(new dom3.window.Event("change", { bubbles: true }));
    };
    setAndDispatch(doc.querySelector("#duplex-esc-page-inject"), "checked", true);
    setAndDispatch(doc.querySelector("#voice-input-enabled"), "checked", true);
    setAndDispatch(doc.querySelector("#voice-input-mode"), "value", "hands_free");
    setAndDispatch(doc.querySelector("#voice-input-autosend"), "checked", false);
    setAndDispatch(doc.querySelector("#voice-reply-tts"), "checked", true);
    setAndDispatch(doc.querySelector("#voice-realtime-enabled"), "checked", true);

    assert.equal(state.settings.duplex.escPageInject, true);
    assert.equal(state.settings.duplex.liveWatch, true);
    assert.deepEqual(state.settings.voice, expectedCustomVoice);
  } finally {
    state.settings = prevSettings;
    restoreDom3();
    dom3.window.close();
  }
});

test("composer #btn-mic visibility, NotAllowedError permission fallback, interpret mutex, hands-free mode, and stopVoiceSession", async (t) => {
  const createdTabs = [];
  const { chrome } = makeChromeMock({
    onTabsCreate: (details) => createdTabs.push(details),
  });
  const html = await readFile(INDEX_HTML_URL, "utf8");
  const dom = new JSDOM(html);
  const restore = installGlobals({
    chrome,
    window: dom.window,
    document: dom.window.document,
    localStorage: makeMemoryLocalStorage(),
    Option: dom.window.Option,
  });

  const { state } = await import("../sidepanel/state.js");
  const {
    bindComposer,
    getVoiceReply,
    stopVoiceSession,
    syncVoiceControls,
  } = await import("../sidepanel/composer.js");
  const prevSettings = state.settings;
  t.after(() => {
    bindComposer({ voiceSession: null, voiceReply: null, isInterpretRunning: () => false });
    state.settings = prevSettings;
    restore();
    dom.window.close();
  });

  const doc = dom.window.document;
  const btnMic = doc.querySelector("#btn-mic");
  const meta = doc.querySelector("#model-line-meta");
  assert.ok(btnMic && meta);

  let interpretRunning = false;
  const sessionCalls = [];
  const replyCalls = [];
  const permissionDenied = Object.assign(new Error("denied"), {
    name: "NotAllowedError",
    code: "MIC_PERMISSION_DENIED",
  });
  let startPttImpl = async () => ({
    ok: false,
    reason: "MIC_PERMISSION_DENIED",
    error: permissionDenied,
  });
  let startImpl = async () => ({ ok: true });
  let mockSessionState = { status: "idle", mode: null, active: false, error: null };

  const voiceSession = {
    startPtt: (opts) => {
      sessionCalls.push({ fn: "startPtt", opts });
      return startPttImpl(opts);
    },
    start: (opts) => {
      sessionCalls.push({ fn: "start", opts });
      return startImpl(opts);
    },
    stopPtt: () => {
      sessionCalls.push({ fn: "stopPtt" });
      mockSessionState = { status: "idle", mode: null, active: false, error: null };
      return Promise.resolve({ ok: true });
    },
    stop: () => {
      sessionCalls.push({ fn: "stop" });
      mockSessionState = { status: "idle", mode: null, active: false, error: null };
    },
    getState: () => mockSessionState,
  };
  const voiceReply = {
    speaking: false,
    setEnabled: (enabled) => replyCalls.push({ fn: "setEnabled", enabled }),
    stop: () => replyCalls.push({ fn: "stop" }),
  };

  state.settings = defaultSettings();
  bindComposer({
    voiceSession,
    voiceReply,
    isInterpretRunning: () => interpretRunning,
    force: true,
  });

  // Disabled by default: #btn-mic stays hidden
  syncVoiceControls();
  assert.equal(btnMic.classList.contains("hidden"), true);
  assert.equal(btnMic.hidden, true);
  assert.equal(getVoiceReply(), voiceReply);

  // Enable voice input: #btn-mic becomes visible
  state.settings.voice.enabled = true;
  state.settings.voice.ttsReply = true;
  syncVoiceControls();
  assert.equal(btnMic.classList.contains("hidden"), false);
  assert.equal(btnMic.hidden, false);
  assert.deepEqual(replyCalls.at(-1), { fn: "setEnabled", enabled: true });

  // PTT click with MIC_PERMISSION_DENIED / NotAllowedError opens mic-permission.html
  btnMic.click();
  await until(
    () => createdTabs.length === 1,
    "expected chrome.tabs.create to be called with mic-permission.html",
  );
  assert.equal(sessionCalls.filter((c) => c.fn === "startPtt").length, 1);
  assert.deepEqual(createdTabs[0], { url: chrome.runtime.getURL("mic-permission.html") });

  // InterpretState.RUNNING mutex blocks voice start and shows interpret-active message
  const startPttCountBeforeMutex = sessionCalls.filter((c) => c.fn === "startPtt").length;
  interpretRunning = true;
  btnMic.click();
  await delay(20);
  assert.equal(sessionCalls.filter((c) => c.fn === "startPtt").length, startPttCountBeforeMutex);
  assert.match(meta.textContent || "", /同声传译运行中/);

  // Hands-free mode calls voiceSession.start({ mode: "hands_free", autoSend: true })
  interpretRunning = false;
  state.settings.voice.mode = "hands_free";
  state.settings.voice.autoSend = true;
  startImpl = async () => {
    mockSessionState = { status: "listening", mode: "hands_free", active: true, error: null };
    return { ok: true };
  };
  btnMic.click();
  await until(
    () => sessionCalls.some((c) => c.fn === "start"),
    "expected voiceSession.start to be called for hands_free mode",
  );
  assert.deepEqual(
    sessionCalls.find((c) => c.fn === "start"),
    { fn: "start", opts: { mode: "hands_free", autoSend: true } },
  );

  // stopVoiceSession() invokes voiceSession.stop() and clears active state
  const stopCountBefore = sessionCalls.filter((c) => c.fn === "stop").length;
  stopVoiceSession();
  assert.equal(sessionCalls.filter((c) => c.fn === "stop").length, stopCountBefore + 1);
  assert.equal(mockSessionState.active, false);
});

test("pl.panicStop.broadcast handler in bundled app.js stops all sessions, voice session, and voiceReply only for matching sender.id", async (t) => {
  assert.equal(PANIC_STOP_BROADCAST_MSG, "pl.panicStop.broadcast");

  const appJsPath = resolve(SIDEPANEL_DIR, "app.js");
  const agentLoopPath = resolve(SIDEPANEL_DIR, "agent-loop.js");
  const composerPath = resolve(SIDEPANEL_DIR, "composer.js");

  const spyPlugin = {
    name: "voice-ui-wiring-spies",
    setup(buildApi) {
      buildApi.onResolve({ filter: /^\.\/(agent-loop|composer)\.js$/ }, (args) => {
        if (args.importer !== appJsPath) return null;
        if (args.path === "./agent-loop.js") {
          return { path: "spy:agent-loop", namespace: "voice-ui-spy" };
        }
        if (args.path === "./composer.js") {
          return { path: "spy:composer", namespace: "voice-ui-spy" };
        }
        return null;
      });
      buildApi.onLoad({ filter: /^spy:/, namespace: "voice-ui-spy" }, (args) => {
        if (args.path === "spy:agent-loop") {
          return {
            loader: "js",
            resolveDir: SIDEPANEL_DIR,
            contents: `
              export * from ${JSON.stringify(agentLoopPath)};
              import { stopAllSessions as _realStopAllSessions } from ${JSON.stringify(agentLoopPath)};
              export function stopAllSessions(...args) {
                globalThis.__voiceUiWiringSpies.stopAllSessions += 1;
                return _realStopAllSessions(...args);
              }
            `,
          };
        }
        return {
          loader: "js",
          resolveDir: SIDEPANEL_DIR,
          contents: `
            export * from ${JSON.stringify(composerPath)};
            import {
              stopVoiceSession as _realStopVoiceSession,
              getVoiceReply as _realGetVoiceReply,
            } from ${JSON.stringify(composerPath)};
            export function stopVoiceSession(...args) {
              globalThis.__voiceUiWiringSpies.stopVoiceSession += 1;
              return _realStopVoiceSession(...args);
            }
            export function getVoiceReply(...args) {
              const reply = _realGetVoiceReply(...args);
              return {
                ...(reply || {}),
                stop(...stopArgs) {
                  globalThis.__voiceUiWiringSpies.voiceReplyStop += 1;
                  return reply?.stop?.(...stopArgs);
                },
              };
            }
          `,
        };
      });
    },
  };

  const bundled = await build({
    stdin: {
      resolveDir: SIDEPANEL_DIR,
      contents: `import "./app.js";`,
    },
    plugins: [spyPlugin],
    define: { "import.meta.url": "location.href" },
    external: ["../vendor/pdfjs/pdf.min.mjs"],
    bundle: true,
    write: false,
    format: "iife",
    target: "es2022",
  });

  const rawHtml = await readFile(INDEX_HTML_URL, "utf8");
  const baseDom = new JSDOM(rawHtml);
  for (const node of baseDom.window.document.querySelectorAll("script, link")) node.remove();
  for (const file of ["styles", "dub-queue", "themes", "sidechat", "settings"]) {
    const style = baseDom.window.document.createElement("style");
    style.textContent = await readFile(resolve(SIDEPANEL_DIR, `${file}.css`), "utf8");
    baseDom.window.document.head.append(style);
  }
  const script = baseDom.window.document.createElement("script");
  script.textContent = bundled.outputFiles[0].text.replace(/<\/script/gi, "<\\/script");
  baseDom.window.document.body.append(script);
  const pageHtml = baseDom.serialize();
  baseDom.window.close();

  const messageListeners = [];
  const { chrome } = makeChromeMock({
    runtimeId: "pagelens-self-id",
    initialLocal: {
      settings: {
        ...defaultSettings(),
        text: {
          preset: "custom",
          baseUrl: "https://model.invalid/v1",
          model: "fixture-model",
          apiKey: "fixture-key",
          summaryInputTokens: 200000,
        },
        voice: {
          ...defaultSettings().voice,
          enabled: true,
          ttsReply: true,
        },
      },
    },
    messageListeners,
  });

  const spies = {
    stopAllSessions: 0,
    stopVoiceSession: 0,
    voiceReplyStop: 0,
  };

  const bootErrors = [];
  const virtualConsole = new VirtualConsole()
    .on("jsdomError", (err) => bootErrors.push(err))
    .on("error", (...args) => bootErrors.push(args));
  const dom = new JSDOM(pageHtml, {
    url: "https://fixture.invalid/",
    runScripts: "dangerously",
    pretendToBeVisual: true,
    virtualConsole,
    beforeParse(w) {
      w.chrome = chrome;
      w.__voiceUiWiringSpies = spies;
      Object.assign(w, {
        TextEncoder,
        TextDecoder,
        structuredClone,
        fetch: async () => {
          throw new Error("Offline test fixture");
        },
      });
      w.HTMLElement.prototype.scrollIntoView = () => {};
    },
  });
  t.after(() => dom.window.close());

  await until(
    () => (
      dom.window.document.documentElement.dataset.pagelensWired === "1"
      && messageListeners.some((fn) => fn.toString().includes("stopAllSessions"))
    ),
    () => `expected app.js to wire panicStop broadcast listener; listeners=${messageListeners.length}; errors=${bootErrors.map((e) => String(e)).join(" | ")}`,
    300,
  );
  assert.deepEqual(bootErrors, []);

  const payload = {
    type: PANIC_STOP_BROADCAST_MSG,
    source: "command",
    isDouble: true,
    ts: Date.now(),
  };

  // Foreign sender.id must be ignored
  for (const listener of messageListeners) {
    listener(payload, { id: "other-ext" }, () => {});
  }
  assert.deepEqual(spies, {
    stopAllSessions: 0,
    stopVoiceSession: 0,
    voiceReplyStop: 0,
  });

  // Own runtime id must invoke all 3 stop paths
  for (const listener of messageListeners) {
    listener(payload, { id: chrome.runtime.id }, () => {});
  }
  assert.ok(spies.stopAllSessions >= 1, `expected stopAllSessions >= 1, got ${spies.stopAllSessions}`);
  assert.ok(spies.stopVoiceSession >= 1, `expected stopVoiceSession >= 1, got ${spies.stopVoiceSession}`);
  assert.ok(spies.voiceReplyStop >= 1, `expected voiceReplyStop >= 1, got ${spies.voiceReplyStop}`);
});
