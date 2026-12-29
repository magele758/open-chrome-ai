import { enabledModelOptions } from "../lib/text-providers.js";
import { isModelReady, isAsrReady, isTtsReady, normalizeDuplexSettings, normalizeVoiceSettings } from "../lib/storage.js";
import { normalizeJevSettings, isJevConfigured, testJevConnection } from "../lib/jev.js";

const SETTINGS_DISCLOSURE_PREFIX = "pagelens.settingsDisclosure.";

function rememberDisclosures(root) {
  for (const node of root.querySelectorAll("details.accordion, details.settings-group")) {
    if (!node.id) continue;
    const key = SETTINGS_DISCLOSURE_PREFIX + node.id;
    let stored = null;
    try { stored = localStorage.getItem(key); } catch { stored = null; }
    if (stored === "open") node.open = true;
    else if (stored === "collapsed") node.open = false;
    node.addEventListener("toggle", () => {
      try { localStorage.setItem(key, node.open ? "open" : "collapsed"); } catch { /* 存储不可用时仍可展开 */ }
    });
  }
}

/** Grouping is presentational: never recreate forms when switching tabs. */
export function createSettingsPage({ root, getSettings, onModelChange }) {
  const find = (id) => root.querySelector(`#${id}`);
  const tabs = [...root.querySelectorAll("[data-settings-tab]")];
  const scroll = find("settings-scroll");
  const positions = { basic: 0, advanced: 0 };
  let active = "basic";
  const setText = (id, text) => { find(id).textContent = text; };

  function showTab(name, focus = false) {
    if (!["basic", "advanced"].includes(name)) return;
    positions[active] = scroll.scrollTop;
    active = name;
    for (const tab of tabs) {
      const selected = tab.dataset.settingsTab === name;
      tab.setAttribute("aria-selected", String(selected));
      tab.tabIndex = selected ? 0 : -1;
      find(tab.getAttribute("aria-controls")).hidden = !selected;
      if (selected && focus) tab.focus();
    }
    scroll.scrollTop = positions[name];
  }

  function reveal(id) {
    const target = find(id);
    if (!target) return;
    const panel = target.closest('[role="tabpanel"]');
    if (panel) showTab(panel.id === "settings-basic" ? "basic" : "advanced");
    for (let node = target; node && node !== root; node = node.parentElement) {
      if (node.tagName === "DETAILS") node.open = true;
    }
    target.scrollIntoView({ block: "nearest" });
  }

  function refreshSummary() {
    const settings = getSettings();
    setText("settings-model-state", isModelReady(settings.text) ? "已配置" : "待配置");
    const asrReady = isAsrReady(settings.asr), ttsReady = isTtsReady(settings.tts);
    setText("settings-state-audio", asrReady && ttsReady ? "已配置" : asrReady ? "仅转写" : ttsReady ? "仅配音" : "未配置");
    setText("settings-state-parameters", Number(settings.text?.summaryInputTokens) === 200000 ? "默认" : "自定义");
    setText("settings-state-skills", settings.skillsEnabled ? "已启用" : "未启用");
    setText("settings-state-native", settings.nativeShell === false ? "命令已关闭" : ({ strict: "严格", balanced: "智能审查", autonomous: "全自动" }[settings.hitlMode] || "智能审查"));
    setText("settings-state-trace", settings.langfuse?.enabled ? "已启用" : "未启用");
    setText("settings-state-colors", Object.keys(settings.uiThemeColors?.[settings.uiTheme] || {}).length ? "自定义" : "默认");
    setText("settings-state-shortcuts", `${settings.shortcuts?.length || 0} 条`);
    setText("jev-toggle-label", settings.jev?.enabled ? "已开启" : "已关闭");
    setText("settings-state-jev", isJevConfigured(settings.jev) ? "已填写" : "待配置");
    const duplexState = find("settings-state-duplex");
    if (duplexState) duplexState.textContent = settings.duplex?.enabled ? "已开启" : "已关闭";
  }

  function refreshModels() {
    const settings = getSettings();
    const select = find("settings-text-model");
    const options = enabledModelOptions(settings.textProviders);
    select.replaceChildren();
    if (!options.length) select.append(new Option("请先添加服务商和模型", ""));
    for (const option of options) {
      select.append(new Option(`${option.providerName} · ${option.modelId}`, `${option.providerId}::${option.modelId}`));
    }
    select.disabled = !options.length;
    if (settings.textRef) select.value = `${settings.textRef.providerId}::${settings.textRef.modelId}`;
    if (!options.length) find("settings-provider-manager").open = true;

    // Update model-top provider preview info
    const activeProvider = (settings.textRef && settings.textProviders?.find((p) => p.id === settings.textRef.providerId))
      || settings.textProviders?.[0];
    if (find("settings-provider-name")) {
      find("settings-provider-name").textContent = activeProvider?.name || "我的模型服务";
    }
    if (find("settings-provider-type")) {
      find("settings-provider-type").textContent = isModelReady(settings.text)
        ? (activeProvider?.preset === "custom" ? "OpenAI 兼容服务" : (activeProvider?.name ? `${activeProvider.name} · 服务` : "OpenAI 兼容服务"))
        : "尚未配置模型服务";
    }

    refreshSummary();
  }

  function render() {
    const settings = getSettings();
    const jev = normalizeJevSettings(settings.jev);
    find("jev-enabled").checked = jev.enabled;
    find("jev-model").value = jev.model;
    find("jev-api-key").value = jev.apiKey;
    find("jev-url").value = jev.baseUrl;
    const duplex = normalizeDuplexSettings(settings.duplex);
    if (find("duplex-enabled")) find("duplex-enabled").checked = duplex.enabled;
    if (find("duplex-fast-thinking")) find("duplex-fast-thinking").checked = duplex.fastVisualThinking;
    if (find("duplex-post-reflect")) find("duplex-post-reflect").checked = duplex.postReflect;
    if (find("duplex-watchdog")) find("duplex-watchdog").value = duplex.watchdogMode;
    if (find("duplex-tighten-taint")) find("duplex-tighten-taint").checked = duplex.tightenTaintHighCapsule;
    if (find("duplex-esc-page-inject")) find("duplex-esc-page-inject").checked = duplex.escPageInject;
    const voice = normalizeVoiceSettings(settings.voice);
    if (find("voice-input-enabled")) find("voice-input-enabled").checked = voice.enabled;
    if (find("voice-input-mode")) find("voice-input-mode").value = voice.mode;
    if (find("voice-input-autosend")) find("voice-input-autosend").checked = voice.autoSend;
    if (find("voice-reply-tts")) find("voice-reply-tts").checked = voice.ttsReply;
    if (find("voice-realtime-enabled")) find("voice-realtime-enabled").checked = voice.realtimeEnabled;
    root.querySelector('[data-k="text.summaryInputTokens"]').value = settings.text?.summaryInputTokens || 200000;
    refreshModels();
  }

  for (const tab of tabs) {
    tab.addEventListener("click", () => showTab(tab.dataset.settingsTab));
    tab.addEventListener("keydown", (event) => {
      if (!["ArrowLeft", "ArrowRight", "Home", "End"].includes(event.key)) return;
      event.preventDefault();
      showTab(event.key === "Home" ? "basic" : event.key === "End" ? "advanced" : active === "basic" ? "advanced" : "basic", true);
    });
  }
  root.querySelectorAll("[data-settings-link]").forEach(button => {
    button.addEventListener("click", () => reveal(button.dataset.settingsLink));
  });
  find("settings-text-model").addEventListener("change", (event) => onModelChange(event.target.value));

  const toggleBtn = find("btn-toggle-provider-manager");
  const mgr = find("settings-provider-manager");
  if (toggleBtn && mgr) {
    toggleBtn.addEventListener("click", (e) => {
      e.preventDefault();
      mgr.open = !mgr.open;
      toggleBtn.setAttribute("aria-expanded", String(mgr.open));
      toggleBtn.textContent = mgr.open ? "收起" : "管理";
    });
    mgr.addEventListener("toggle", () => {
      toggleBtn.setAttribute("aria-expanded", String(mgr.open));
      toggleBtn.textContent = mgr.open ? "收起" : "管理";
    });
  }

  function writeJev() {
    const settings = getSettings();
    settings.jev = {
      ...normalizeJevSettings(settings.jev),
      enabled: find("jev-enabled").checked,
      model: find("jev-model").value.trim(),
      apiKey: find("jev-api-key").value.trim(),
      baseUrl: find("jev-url").value.trim(),
    };
    setText("jev-test-status", "");
    refreshSummary();
  }
  find("jev-enabled").addEventListener("change", () => {
    writeJev();
    if (find("jev-enabled").checked) find("jev-connection").open = true;
  });
  for (const id of ["jev-model", "jev-api-key", "jev-url"]) find(id).addEventListener("input", writeJev);
  find("btn-jev-test").addEventListener("click", async () => {
    writeJev();
    const config = { ...getSettings().jev };
    const button = find("btn-jev-test");
    const status = find("jev-test-status");
    button.disabled = true;
    status.textContent = "连接测试中…";
    status.className = "status";
    try {
      const result = await testJevConnection(config);
      if (JSON.stringify(config) !== JSON.stringify(getSettings().jev)) {
        status.textContent = "配置已更改，请重新测试。";
      } else {
        status.textContent = `连接可用 · ${result.ms}ms`;
        status.className = "status ok";
      }
    } catch (error) {
      status.textContent = error.message;
      status.className = "status bad";
    } finally { button.disabled = false; }
  });
  function writeDuplex() {
    const settings = getSettings();
    const current = normalizeDuplexSettings(settings.duplex);
    settings.duplex = normalizeDuplexSettings({
      ...current,
      enabled: find("duplex-enabled") ? find("duplex-enabled").checked : current.enabled,
      fastVisualThinking: find("duplex-fast-thinking") ? find("duplex-fast-thinking").checked : current.fastVisualThinking,
      postReflect: find("duplex-post-reflect") ? find("duplex-post-reflect").checked : current.postReflect,
      watchdogMode: find("duplex-watchdog") ? find("duplex-watchdog").value : current.watchdogMode,
      tightenTaintHighCapsule: find("duplex-tighten-taint") ? find("duplex-tighten-taint").checked : current.tightenTaintHighCapsule,
      escPageInject: find("duplex-esc-page-inject") ? find("duplex-esc-page-inject").checked : current.escPageInject,
    });
    refreshSummary();
  }
  for (const id of ["duplex-enabled", "duplex-fast-thinking", "duplex-post-reflect", "duplex-watchdog", "duplex-tighten-taint", "duplex-esc-page-inject"]) {
    find(id)?.addEventListener("change", writeDuplex);
  }
  function writeVoice() {
    const settings = getSettings();
    const current = normalizeVoiceSettings(settings.voice);
    settings.voice = normalizeVoiceSettings({
      ...current,
      enabled: find("voice-input-enabled") ? find("voice-input-enabled").checked : current.enabled,
      mode: find("voice-input-mode") ? find("voice-input-mode").value : current.mode,
      autoSend: find("voice-input-autosend") ? find("voice-input-autosend").checked : current.autoSend,
      ttsReply: find("voice-reply-tts") ? find("voice-reply-tts").checked : current.ttsReply,
      realtimeEnabled: find("voice-realtime-enabled") ? find("voice-realtime-enabled").checked : current.realtimeEnabled,
    });
    refreshSummary();
  }
  for (const id of ["voice-input-enabled", "voice-input-mode", "voice-input-autosend", "voice-reply-tts", "voice-realtime-enabled"]) {
    find(id)?.addEventListener("change", writeVoice);
  }
  root.addEventListener("input", (event) => {
    if (!event.target.matches("[data-theme-color], #mx-approval-enabled")) {
      setText("save-status", "有未保存的更改");
      find("save-status").className = "status";
    }
    queueMicrotask(refreshSummary);
  });
  root.addEventListener("change", () => queueMicrotask(refreshSummary));
  root.addEventListener("click", (event) => {
    if (event.target.closest('[data-ui-theme],#btn-theme-reset,#btn-add-shortcut,[data-del]')) queueMicrotask(refreshSummary);
  });
  rememberDisclosures(root);
  render();
  return { render, refreshModels, refreshSummary, showTab, reveal };
}
