import { $ } from "./dom.js";
import { renderLibraryStatus } from "./library-ui.js";
import { skillsOn, syncSkillFolderControls } from "./model-line.js";
import { renderNativeHostStatus } from "./native-host-ui.js";
import { settingsPage } from "./panel-refs.js";
import { renderSkillFolderStatus } from "./skill-folder-ui.js";
import { hydrateSkillFolderStatus, renderShortcutList } from "./slash-menu.js";
import { state } from "./state.js";
import { escapeAttr, fieldBlock, renderTextProviders } from "./text-providers-ui.js";
import { applyUiTheme } from "./theme.js";
import { LOOP_ENGINE_ID } from "../lib/agent/loop-kernel.js";
import { IRREVERSIBLE_ITEMS, normalizeIrreversibleActions } from "../lib/agent/trust/irreversible.js";
import { testTranscriptions } from "../lib/asr.js";
import { testConnection } from "../lib/openai.js";
import { isAsrReady, isModelReady, isTtsReady, normalizeDuplexSettings, normalizeVoiceSettings, presetsFor } from "../lib/storage.js";
import { beginTabCapture, discardCapture, recordFromCapture } from "../lib/tab-audio.js";
import {
  DEFAULT_TTS_V1_MODEL,
  TTS_LANGS,
  blobToWav,
  clearTtsRef,
  durationFactorToSpeed,
  getTtsRef,
  resolveTtsConcurrency,
  setTtsRef,
  synthesizeTts,
  testTts,
  ttsProtocol,
} from "../lib/tts.js";

function renderIrreversibleList() {
  const box = $("irreversible-list");
  if (!box) return;
  const on = normalizeIrreversibleActions(state.settings.irreversibleActions);
  box.replaceChildren(
    ...IRREVERSIBLE_ITEMS.map((item) => {
      const label = document.createElement("label");
      label.className = "check";
      const input = document.createElement("input");
      input.type = "checkbox";
      input.checked = on[item.id];
      input.addEventListener("change", () => {
        state.settings.irreversibleActions = { ...normalizeIrreversibleActions(state.settings.irreversibleActions), [item.id]: input.checked };
      });
      label.append(input, ` ${item.label}`);
      return label;
    }),
  );
}

function renderSettingsForm() {
  renderTextProviders();
  $("block-asr").querySelectorAll(".field, .row-btns").forEach((n) => n.remove());
  $("block-asr").insertAdjacentHTML(
    "beforeend",
    fieldBlock("asr", state.settings.asr, {
      baseUrl: "http://127.0.0.1:8002",
      model: "可空（自建已加载）",
      key: "可空",
    }) + asrExtraFields(state.settings.asr),
  );
  renderTtsBlockContent();
  $("mm-same").checked = state.settings.multimodalSameAsText;
  $("mm-fields").innerHTML = fieldBlock("multimodal", state.settings.multimodal);
  $("mm-fields").classList.toggle("hidden", state.settings.multimodalSameAsText);
  $("answer-lang").value = state.settings.answerLanguage;
  $("ui-font").value = state.settings.uiFont || "md";
  applyUiTheme(state.settings.uiTheme, state.settings.uiThemeColors);
  if ($("native-shell")) $("native-shell").checked = state.settings.nativeShell !== false;
  if ($("cdp-input")) $("cdp-input").checked = state.settings.cdpInput !== false;
  if ($("agent-bridge")) $("agent-bridge").checked = state.settings.agentBridgeEnabled === true;
  if ($("agent-inbox")) $("agent-inbox").checked = state.settings.agentInboxEnabled === true;
  if ($("hitl-mode")) $("hitl-mode").value = state.settings.hitlMode || "balanced";
  if ($("research-window-enabled")) $("research-window-enabled").checked = state.settings.researchWindowEnabled !== false;
  if ($("research-window-cleanup")) {
    $("research-window-cleanup").value = state.settings.researchWindowCleanup === "keep" ? "keep" : "auto";
    $("research-window-cleanup").disabled = state.settings.researchWindowEnabled === false;
  }
  const duplex = normalizeDuplexSettings(state.settings.duplex);
  if ($("duplex-enabled")) $("duplex-enabled").checked = duplex.enabled;
  if ($("duplex-fast-thinking")) $("duplex-fast-thinking").checked = duplex.fastVisualThinking;
  if ($("duplex-post-reflect")) $("duplex-post-reflect").checked = duplex.postReflect;
  if ($("duplex-watchdog")) $("duplex-watchdog").value = duplex.watchdogMode;
  if ($("duplex-tighten-taint")) $("duplex-tighten-taint").checked = duplex.tightenTaintHighCapsule;
  if ($("duplex-esc-page-inject")) $("duplex-esc-page-inject").checked = duplex.escPageInject;
  const voice = normalizeVoiceSettings(state.settings.voice);
  if ($("voice-input-enabled")) $("voice-input-enabled").checked = voice.enabled;
  if ($("voice-input-mode")) $("voice-input-mode").value = voice.mode;
  if ($("voice-input-autosend")) $("voice-input-autosend").checked = voice.autoSend;
  if ($("voice-reply-tts")) $("voice-reply-tts").checked = voice.ttsReply;
  if ($("voice-realtime-enabled")) $("voice-realtime-enabled").checked = voice.realtimeEnabled;
  renderIrreversibleList();
  if ($("loop-engine-label")) $("loop-engine-label").textContent = LOOP_ENGINE_ID;
  if ($("skills-enabled")) $("skills-enabled").checked = skillsOn();
  if ($("daily-notes-folder")) $("daily-notes-folder").value = state.settings.dailyNotesFolder ?? "Daily";
  const lf = state.settings.langfuse || {};
  if ($("langfuse-enabled")) $("langfuse-enabled").checked = lf.enabled === true;
  if ($("langfuse-url")) $("langfuse-url").value = lf.baseUrl || "http://localhost:3000";
  if ($("langfuse-pk")) $("langfuse-pk").value = lf.publicKey || "";
  if ($("langfuse-sk")) $("langfuse-sk").value = lf.secretKey || "";
  if ($("langfuse-env")) $("langfuse-env").value = lf.environment || "development";
  if ($("langfuse-status")) {
    $("langfuse-status").textContent = "";
    $("langfuse-status").className = "status";
  }
  syncSkillFolderControls();
  renderLibraryStatus();
  renderSkillFolderStatus();
  hydrateSkillFolderStatus().catch(() => {});
  renderNativeHostStatus();
  renderShortcutList();
  bindSettingFields();
  bindTtsRefControls();
  settingsPage?.render();
}

function renderTtsBlockContent() {
  $("block-tts").querySelectorAll(".field, .row-btns, .tts-ref").forEach((n) => n.remove());
  $("block-tts").insertAdjacentHTML("beforeend", ttsFields(state.settings.tts));
  refreshTtsRefLabel();
}

function renderTtsBlock() {
  renderTtsBlockContent();
  bindSettingFields();
  bindTtsRefControls();
}

function asrExtraFields(asr) {
  const languageField = (key, label) => {
    const lang = asr?.[key] || "";
    return `
      <label class="field">${label}
        <select data-k="asr.${key}">
          <option value="" ${lang === "" ? "selected" : ""}>自动</option>
          <option value="zh" ${lang === "zh" ? "selected" : ""}>中文</option>
          <option value="en" ${lang === "en" ? "selected" : ""}>English</option>
        </select>
      </label>`;
  };
  return languageField("language", "普通转写识别语言") + languageField("interpretLanguage", "同传原声语言");
}

function ttsFields(tts) {
  const presetOpts = presetsFor("tts").map(
    (p) => `<option value="${p.id}" ${p.id === tts.preset ? "selected" : ""}>${p.name}</option>`,
  ).join("");
  const isV1 = ttsProtocol(tts) === "openai-speech";
  const langOpts = TTS_LANGS.map(
    (l) => `<option value="${l}" ${l === tts.lang ? "selected" : ""}>${l}</option>`,
  ).join("");
  return `
    <label class="field">预设
      <select data-k="tts.preset">${presetOpts}</select>
    </label>
    <label class="field">base_url
      <input data-k="tts.baseUrl" value="${escapeAttr(tts.baseUrl)}" placeholder="${isV1 ? "http://127.0.0.1:8022/v1" : "http://127.0.0.1:7860"}" />
    </label>
    ${isV1 ? `
    <label class="field">模型名 model
      <input data-k="tts.model" value="${escapeAttr(tts.model || DEFAULT_TTS_V1_MODEL)}" placeholder="IndexTTS-2.5" />
    </label>
    <label class="field">默认音色名 voice（可选）
      <input data-k="tts.voice" value="${escapeAttr(tts.voice || "")}" placeholder="留空则自动上传下方参考音；也可填服务端已上传音色名如 demo_voice" />
    </label>` : ""}
    <label class="field">语言
      <select data-k="tts.lang">${langOpts}</select>
    </label>
    ${isV1 ? `
    <label class="field">语速 speed（越大越快，与 Gradio duration_factor 相反）
      <input data-k="tts.speed" type="number" min="0.25" max="4" step="0.05" value="${escapeAttr(Number(tts.speed) > 0 ? tts.speed : durationFactorToSpeed(tts.durationFactor))}" />
    </label>
    <label class="field">API Key（可选）
      <input data-k="tts.apiKey" type="password" value="${escapeAttr(tts.apiKey || "")}" placeholder="可空" />
    </label>` : `
    <label class="field">时长系数 duration_factor
      <input data-k="tts.durationFactor" type="number" min="0.5" max="2" step="0.05" value="${escapeAttr(tts.durationFactor)}" />
    </label>`}
    <label class="field">配音准备方式
      <select data-k="tts.preparationMode">
        <option value="progressive" ${tts.preparationMode === 'progressive' ? 'selected' : ''}>快速起播，后台持续翻译与配音（推荐）</option>
        <option value="full" ${tts.preparationMode === 'full' ? 'selected' : ''}>完整配音后播放（播放时无需等待生成）</option>
        <option value="buffered" ${tts.preparationMode === 'buffered' ? 'selected' : ''}>全文翻译后，边准备配音边播放</option>
      </select>
    </label>
    <label class="field">翻译上下文
      <select data-k="tts.contextMode">
        <option value="sentence" ${tts.contextMode !== 'cue' ? 'selected' : ''}>按语义句合并翻译，并带上下文（推荐，避免断句）</option>
        <option value="cue" ${tts.contextMode === 'cue' ? 'selected' : ''}>按字幕条逐条翻译</option>
      </select>
    </label>
    <label class="field">配音播放方式
      <select data-k="tts.playbackMode">
        <option value="sync" ${tts.playbackMode !== 'stream' ? 'selected' : ''}>跟随视频时间轴（默认）</option>
        <option value="stream" ${tts.playbackMode === 'stream' ? 'selected' : ''}>无间隔连续播报（不等待句间空档）</option>
      </select>
    </label>
    <label class="field">连续配音预缓存（秒，快速模式中途缓冲时也使用）
      <input data-k="tts.bufferSeconds" type="number" min="5" max="120" step="5" value="${Number(tts.bufferSeconds) || 30}" />
    </label>
    <label class="field">配音并发数（OpenAI /v1 默认 2，其他默认 1）
      <input data-k="tts.concurrency" type="number" min="1" max="4" step="1" value="${escapeAttr(resolveTtsConcurrency(tts))}" />
    </label>
    <div class="tts-ref">
      <label class="field">参考音色
        <input id="tts-ref-file" type="file" accept="audio/wav,audio/x-wav,audio/mpeg,.wav,.mp3" />
      </label>
      <div class="row-btns">
        <button class="secondary" type="button" id="btn-tts-ref-video">从当前视频截取音色</button>
        <button class="secondary" type="button" id="btn-tts-ref-clear">清除参考音</button>
        <span class="status" id="tts-ref-status"></span>
      </div>
    </div>
    <div class="row-btns">
      <button class="secondary" type="button" data-test="tts">测试连接</button>
      <button class="secondary" type="button" id="btn-tts-preview">试听一句</button>
      <span class="status" data-test-status="tts"></span>
    </div>
  `;
}

async function refreshTtsRefLabel() {
  const el = $("tts-ref-status");
  if (!el) return;
  const rec = await getTtsRef();
  if (!rec) {
    el.textContent = "未上传";
    el.className = "status";
    return;
  }
  const kb = Math.max(1, Math.round((rec.bytes || 0) / 1024));
  el.textContent = `${rec.name || "ref.wav"} · ${kb} KB`;
  el.className = "status ok";
}

function bindTtsRefControls() {
  const bindOnce = (id, event, handler) => {
    const el = $(id);
    if (!el || el.dataset.settingBound) return;
    el.dataset.settingBound = "true";
    el.addEventListener(event, handler);
  };
  bindOnce("tts-ref-file", "change", async (e) => {
    const file = e.target.files?.[0];
    const el = $("tts-ref-status");
    if (!file) return;
    try {
      await setTtsRef({ blob: file, name: file.name, type: file.type });
      await refreshTtsRefLabel();
    } catch (err) {
      if (el) {
        el.textContent = err.message || String(err);
        el.className = "status bad";
      }
    }
  });
  bindOnce("btn-tts-ref-clear", "click", async () => {
    await clearTtsRef();
    const input = $("tts-ref-file");
    if (input) input.value = "";
    await refreshTtsRefLabel();
  });
  bindOnce("btn-tts-ref-video", "click", () => captureVoiceRef());
  bindOnce("btn-tts-preview", "click", () => previewTts());
}

async function captureVoiceRef() {
  const el = $("tts-ref-status");
  if (!state.tab?.id) {
    if (el) {
      el.textContent = "先打开要配音的视频标签";
      el.className = "status bad";
    }
    return;
  }
  if (el) {
    el.textContent = "正在从当前画面录约 7 秒，请让人声清楚播放…";
    el.className = "status";
  }
  let capture = null;
  try {
    capture = await beginTabCapture(state.tab.id);
    const rec = await recordFromCapture(capture, { maxSeconds: 7, minSeconds: 3, fromStart: false });
    capture = null;
    const wav = await blobToWav(rec.blob);
    const saved = await setTtsRef({ blob: wav, name: "video-ref.wav", type: "audio/wav" });
    await refreshTtsRefLabel();
    if (el) {
      el.textContent = `已截取 ${saved.name} · 可点试听（用译文合成这个音色）`;
      el.className = "status ok";
    }
  } catch (err) {
    if (el) {
      el.textContent = err.message || String(err);
      el.className = "status bad";
    }
  } finally {
    await discardCapture(capture);
  }
}

async function previewTts() {
  const status = document.querySelector(`[data-test-status="tts"]`);
  if (!isTtsReady(state.settings.tts)) {
    if (status) {
      status.textContent = "先填配音 base_url 并上传参考音";
      status.className = "status bad";
    }
    return;
  }
  if (status) {
    status.textContent = "合成中…";
    status.className = "status";
  }
  try {
    const rec = await getTtsRef();
    const v1 = ttsProtocol(state.settings.tts) === "openai-speech";
    if (!rec && !(v1 && Boolean(String(state.settings.tts?.voice || "").trim()))) {
      throw new Error(v1 ? "请先上传参考音色 wav，或填写服务端已上传的音色名 voice" : "请先上传参考音色 wav");
    }
    const out = await synthesizeTts(state.settings.tts, "你好，这是 PageLens 试听。");
    const url = URL.createObjectURL(out.blob);
    const audio = new Audio(url);
    audio.onended = () => URL.revokeObjectURL(url);
    await audio.play();
    if (status) {
      status.textContent = "已播放";
      status.className = "status ok";
    }
  } catch (err) {
    if (status) {
      status.textContent = err.message || String(err);
      status.className = "status bad";
    }
  }
}

function bindSettingFields() {
  document.querySelectorAll("[data-k]").forEach((el) => {
    if (el.dataset.settingBound) return;
    el.dataset.settingBound = "true";
    el.addEventListener("change", () => writeField(el, { committed: true }));
    el.addEventListener("input", () => writeField(el, { committed: false }));
  });
  document.querySelectorAll("[data-test]").forEach((btn) => {
    if (btn.dataset.settingBound) return;
    btn.dataset.settingBound = "true";
    btn.addEventListener("click", () => runTest(btn.dataset.test));
  });
  const researchEnabled = $("research-window-enabled");
  const researchCleanup = $("research-window-cleanup");
  if (researchEnabled && !researchEnabled.dataset.settingBound) {
    researchEnabled.dataset.settingBound = "true";
    researchEnabled.addEventListener("change", () => {
      state.settings.researchWindowEnabled = researchEnabled.checked;
      if (researchCleanup) researchCleanup.disabled = researchEnabled.checked === false;
    });
  }
  if (researchCleanup && !researchCleanup.dataset.settingBound) {
    researchCleanup.dataset.settingBound = "true";
    researchCleanup.addEventListener("change", () => {
      state.settings.researchWindowCleanup = researchCleanup.value === "keep" ? "keep" : "auto";
    });
  }
  const writeDuplexFromForm = () => {
    const current = normalizeDuplexSettings(state.settings.duplex);
    state.settings.duplex = normalizeDuplexSettings({
      ...current,
      enabled: $("duplex-enabled") ? $("duplex-enabled").checked : current.enabled,
      fastVisualThinking: $("duplex-fast-thinking") ? $("duplex-fast-thinking").checked : current.fastVisualThinking,
      postReflect: $("duplex-post-reflect") ? $("duplex-post-reflect").checked : current.postReflect,
      watchdogMode: $("duplex-watchdog") ? $("duplex-watchdog").value : current.watchdogMode,
      tightenTaintHighCapsule: $("duplex-tighten-taint") ? $("duplex-tighten-taint").checked : current.tightenTaintHighCapsule,
      escPageInject: $("duplex-esc-page-inject") ? $("duplex-esc-page-inject").checked : current.escPageInject,
    });
  };
  for (const id of ["duplex-enabled", "duplex-fast-thinking", "duplex-post-reflect", "duplex-watchdog", "duplex-tighten-taint", "duplex-esc-page-inject"]) {
    const el = $(id);
    if (!el || el.dataset.settingBound) continue;
    el.dataset.settingBound = "true";
    el.addEventListener("change", writeDuplexFromForm);
  }
  const writeVoiceFromForm = () => {
    const current = normalizeVoiceSettings(state.settings.voice);
    state.settings.voice = normalizeVoiceSettings({
      ...current,
      enabled: $("voice-input-enabled") ? $("voice-input-enabled").checked : current.enabled,
      mode: $("voice-input-mode") ? $("voice-input-mode").value : current.mode,
      autoSend: $("voice-input-autosend") ? $("voice-input-autosend").checked : current.autoSend,
      ttsReply: $("voice-reply-tts") ? $("voice-reply-tts").checked : current.ttsReply,
      realtimeEnabled: $("voice-realtime-enabled") ? $("voice-realtime-enabled").checked : current.realtimeEnabled,
    });
  };
  for (const id of ["voice-input-enabled", "voice-input-mode", "voice-input-autosend", "voice-reply-tts", "voice-realtime-enabled"]) {
    const el = $(id);
    if (!el || el.dataset.settingBound) continue;
    el.dataset.settingBound = "true";
    el.addEventListener("change", writeVoiceFromForm);
  }
}

function writeField(el, { committed = true } = {}) {
  const [group, key] = el.dataset.k.split(".");
  if (!state.settings[group]) state.settings[group] = {};
  if (key === "durationFactor") state.settings[group][key] = Number(el.value) || 1;
  else if (key === "speed") {
    const n = Number(el.value);
    state.settings[group][key] = Number.isFinite(n) && n > 0 ? Math.min(4, Math.max(0.25, n)) : 1;
  } else if (key === "summaryInputTokens") state.settings[group][key] = Number(el.value) || 200000;
  else if (key === "bufferSegments" || key === "bufferSeconds") state.settings[group][key] = Number(el.value) || 5;
  else if (key === "concurrency") {
    if (el.value === "" || el.value == null) delete state.settings[group][key];
    else {
      const n = Number(el.value);
      if (Number.isFinite(n) && n > 0) state.settings[group][key] = Math.min(4, Math.max(1, Math.round(n)));
      else delete state.settings[group][key];
    }
  } else state.settings[group][key] = el.value;
  if (key === "preset") {
    const preset = presetsFor(group).find((p) => p.id === el.value);
    if (preset) {
      state.settings[group].baseUrl = preset.baseUrl || "";
      if (group === "tts") {
        if (preset.model) state.settings.tts.model = preset.model;
        if (preset.id === "index-tts-v1" && !(Number(state.settings.tts.speed) > 0)) {
          state.settings.tts.speed = durationFactorToSpeed(state.settings.tts.durationFactor);
        }
        delete state.settings.tts.concurrency;
        renderTtsBlock();
      } else {
        const input = document.querySelector(`[data-k="${group}.baseUrl"]`);
        if (input) input.value = preset.baseUrl || "";
      }
    }
  } else if (committed && group === "tts" && key === "baseUrl") {
    const showingV1 = Boolean($("block-tts")?.querySelector('[data-k="tts.model"]'));
    if (showingV1 !== (ttsProtocol(state.settings.tts) === "openai-speech")) {
      renderTtsBlock();
    }
  }
}

async function runTest(group) {
  const status = document.querySelector(`[data-test-status="${group}"]`);
  const model = group === "multimodal" && state.settings.multimodalSameAsText
    ? state.settings.text
    : state.settings[group];
  if (group === "asr") {
    if (!isAsrReady(model)) {
      status.textContent = "请先填 ASR 的 base_url";
      status.className = "status bad";
      return;
    }
  } else if (group === "tts") {
    if (!isTtsReady(model)) {
      status.textContent = "请先填配音 base_url";
      status.className = "status bad";
      return;
    }
  } else if (!isModelReady(model)) {
    status.textContent = "请先填满 base_url、model_name、api_key";
    status.className = "status bad";
    return;
  }
  status.textContent = "测试中…";
  status.className = "status";
  try {
    let result;
    if (group === "asr") result = await testTranscriptions(model);
    else if (group === "tts") result = await testTts(model);
    else result = await testConnection(model);
    status.textContent = `可用 · ${result.ms}ms${result.note ? ` · ${result.note}` : ""}`;
    status.className = "status ok";
  } catch (err) {
    status.textContent = err.message || String(err);
    status.className = "status bad";
  }
}


export {
  renderIrreversibleList,
  renderSettingsForm,
  asrExtraFields,
  ttsFields,
  refreshTtsRefLabel,
  renderTtsBlock,
  bindTtsRefControls,
  captureVoiceRef,
  previewTts,
  bindSettingFields,
  writeField,
  runTest,
};
