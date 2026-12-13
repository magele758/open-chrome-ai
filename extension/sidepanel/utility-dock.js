export const UTILITY_DOCK_ID = "utility-dock";
export const DOCK_TARGETS = Object.freeze([
  "window-mail",
  "dub-queue",
  "saved-groups-panel",
]);

const MEDIA_BUSY_LABELS = new Map([
  ["interpreting", "同传中"],
  ["playing", "播放中"],
  ["preparing", "准备中"],
  ["running", "运行中"],
]);

export function createUtilityDock({
  doc = globalThis.document,
  root = doc?.getElementById(UTILITY_DOCK_ID),
} = {}) {
  doc = root?.ownerDocument ?? doc;
  const panels = new Map();
  const pills = new Map();
  const pinButtons = new Map();
  const cleanups = [];
  let pinnedPanelId = null;
  let mutating = false;
  let disposed = false;

  for (const id of DOCK_TARGETS) {
    const panel = root?.querySelector(`details#${id}`);
    const pill = root?.querySelector(`.dock-pill[data-dock-target="${id}"]`);
    if (panel) {
      panels.set(id, panel);
      for (const button of panel.querySelectorAll(".dock-panel-pin")) {
        pinButtons.set(button, id);
      }
    }
    if (pill) pills.set(id, pill);
  }

  function listen(element, type, handler, options) {
    element.addEventListener(type, handler, options);
    cleanups.push(() => element.removeEventListener(type, handler, options));
  }

  function observe(elements, callback, options) {
    const MutationObserver = doc?.defaultView?.MutationObserver;
    if (!MutationObserver || !elements.some(Boolean)) return;
    const observer = new MutationObserver(callback);
    for (const element of elements) {
      if (element) observer.observe(element, options);
    }
    cleanups.push(() => observer.disconnect());
    return observer;
  }

  function activePanel() {
    for (const [id, panel] of panels) {
      if (panel.open) return id;
    }
    return null;
  }

  function isPinned(targetId = activePanel()) {
    return Boolean(pinnedPanelId && activePanel() === targetId && pinnedPanelId === targetId);
  }

  function syncPinButtons() {
    for (const [button, id] of pinButtons) {
      const pressed = id === pinnedPanelId;
      button.setAttribute("aria-pressed", String(pressed));
      button.classList.toggle("is-pinned", pressed);
    }
  }

  function pin(targetId = activePanel()) {
    if (disposed || !panels.has(targetId)) return;
    open(targetId);
    // The explicit open already reconciled any pending writes from before this pin.
    panelObserver?.takeRecords();
    pinnedPanelId = targetId;
    root.dataset.dockPinned = "true";
    syncPinButtons();
  }

  function unpin() {
    if (disposed) return;
    pinnedPanelId = null;
    if (root) delete root.dataset.dockPinned;
    syncPinButtons();
  }

  function togglePin(targetId = activePanel()) {
    if (isPinned(targetId)) unpin();
    else pin(targetId);
  }

  function syncPanels() {
    if (disposed || !root) return;
    const id = activePanel();
    if (pinnedPanelId && pinnedPanelId !== id) unpin();
    for (const [target, pill] of pills) {
      const isActive = target === id;
      pill.setAttribute("aria-expanded", String(isActive));
      pill.classList.toggle("is-active", isActive);
    }
    if (id) root.dataset.dockOpen = id;
    else delete root.dataset.dockOpen;
    syncDub();
  }

  function setOpenPanel(panel) {
    if (disposed || mutating) return;
    mutating = true;
    try {
      for (const other of panels.values()) {
        if (other !== panel && other.open) other.open = false;
      }
      if (panel && !panel.open) panel.open = true;
    } finally {
      mutating = false;
    }
    syncPanels();
  }

  function open(targetId) {
    const panel = panels.get(targetId);
    if (panel) setOpenPanel(panel);
  }

  function close(targetId = activePanel()) {
    const panel = panels.get(targetId);
    if (disposed || !panel) return;
    if (panel.open) panel.open = false;
    syncPanels();
  }

  function closeAll() {
    setOpenPanel(null);
  }

  function toggle(targetId) {
    if (panels.get(targetId)?.open) close(targetId);
    else open(targetId);
  }

  const savedGroups = panels.get("saved-groups-panel")?.querySelector("#saved-groups-badge");
  const dub = panels.get("dub-queue");
  const dubTabs = dub?.querySelectorAll('[role="tab"][data-dub-tab]') ?? [];
  const dubLivePane = dub?.querySelector("#dub-pane-live");
  const dubQueuePane = dub?.querySelector("#dub-pane-queue");
  const queue = dub?.querySelector("#queue-items");
  const queueCount = dub?.querySelector("#dub-tab-queue-count");
  const mediaZone = dub?.querySelector("#media-zone");
  const mediaTitle = dub?.querySelector("#media-active-title");
  const mediaStatus = dub?.querySelector("#media-status-label");
  const mediaEmpty = dub?.querySelector("#media-empty-state");
  const mediaMeta = dub?.querySelector("#dock-media-meta");
  const articlePopover = dub?.querySelector("#video-article-popover");
  const mediaPause = root?.querySelector("#utility-dock-bar #btn-dock-media-pause");
  const mediaPauseIcon = mediaPause?.querySelector("use");
  const mail = panels.get("window-mail");
  const mailSummary = mail?.querySelector("summary");
  const mailLog = mail?.querySelector("#window-mail-log");
  const mailMeta = mail?.querySelector("#dock-window-mail-meta");

  function setDubTab(tabName) {
    if (disposed || !dub || (tabName !== "live" && tabName !== "queue")) return;
    for (const tab of dubTabs) {
      const selected = tab.dataset.dubTab === tabName;
      tab.setAttribute("aria-selected", String(selected));
      tab.classList.toggle("is-active", selected);
    }
    if (dubLivePane) dubLivePane.hidden = tabName !== "live";
    if (dubQueuePane) dubQueuePane.hidden = tabName !== "queue";
    dub.dataset.dubTab = tabName;
  }

  function getDubTab() {
    return dub?.dataset.dubTab === "queue" ? "queue" : "live";
  }

  function updateBadge(id, badgeText, isBusy = false, hasError = false) {
    const pill = pills.get(id);
    if (!pill) return;
    const badge = pill.querySelector(".dock-badge");
    if (badge && badge.textContent !== badgeText) badge.textContent = badgeText;
    pill.classList.toggle("has-activity", Boolean(badgeText));
    pill.classList.toggle("is-busy", isBusy);
    pill.classList.toggle("has-error", hasError);
  }

  function syncSavedGroups() {
    const text = savedGroups?.textContent.trim() ?? "";
    updateBadge("saved-groups-panel", /^\d+$/.test(text) ? text : "");
  }

  function syncDub() {
    const queueTotal = queue?.querySelectorAll("li").length ?? 0;
    const queueActive = queue?.querySelectorAll('li[data-status="running"], li[data-status="queued"]').length ?? 0;
    const queueCountText = queueTotal > 0 ? String(queueTotal) : "";
    if (queueCount && queueCount.textContent !== queueCountText) queueCount.textContent = queueCountText;

    const mediaAvailable = Boolean(mediaZone && !mediaZone.classList.contains("hidden"));
    const showEmpty = Boolean(mediaZone && (!mediaAvailable || mediaZone.dataset.mediaAvailable === "false"));
    mediaEmpty?.classList.toggle("hidden", !showEmpty);

    const mediaState = mediaZone?.dataset.mediaState || (mediaAvailable ? "ready" : "idle");
    const busyLabel = MEDIA_BUSY_LABELS.get(mediaState);
    const isMediaBusy = mediaAvailable && (mediaZone.dataset.mediaActive === "true" || Boolean(busyLabel));
    const mediaPlayback = mediaAvailable && mediaZone.dataset.mediaPlayback === "true";
    const mediaPaused = mediaZone?.dataset.mediaPaused === "true";
    const mediaError = mediaAvailable && mediaState === "error" && !isMediaBusy && queueActive === 0;
    const articleStatus = mediaZone?.dataset.videoArticleStatus;
    const articleRunning = articleStatus === "running";
    const articleError = articleStatus === "error";
    const articleLabel = articleRunning ? "图文生成中" : articleError ? "图文失败" : "";
    const mediaBadge = isMediaBusy
      ? (busyLabel || "运行中")
      : mediaError ? "失败" : (queueActive ? String(queueActive) : queueCountText);
    updateBadge(
      "dub-queue",
      articleLabel || mediaBadge,
      articleRunning || isMediaBusy || queueActive > 0,
      articleError || (!articleRunning && mediaError),
    );
    pills.get("dub-queue")?.classList.toggle("has-media", mediaAvailable && !isMediaBusy && !articleRunning);

    let metaText = "";
    if (mediaAvailable) {
      metaText = mediaError ? "同传失败" : (mediaZone.dataset.mediaStatusText || mediaStatus?.textContent.trim() || "检测到视频");
    } else if (queueActive > 0) {
      metaText = `${queueActive} 个处理中`;
    }
    if (articleLabel) {
      metaText = (isMediaBusy || mediaError || queueActive > 0) && metaText ? `${metaText} · ${articleLabel}` : articleLabel;
    }
    if (mediaMeta && mediaMeta.textContent !== metaText) mediaMeta.textContent = metaText;

    if (mediaPause) {
      const showPause = mediaPlayback && !dub?.open;
      mediaPause.hidden = !showPause;
      mediaPause.classList.toggle("hidden", !showPause);
      const pauseLabel = mediaPaused ? "继续同传播放" : "暂停同传播放";
      const pauseHref = mediaPaused ? "#i-play" : "#i-pause";
      if (mediaPause.getAttribute("aria-label") !== pauseLabel) mediaPause.setAttribute("aria-label", pauseLabel);
      if (mediaPauseIcon && mediaPauseIcon.getAttribute("href") !== pauseHref) mediaPauseIcon.setAttribute("href", pauseHref);
    }
  }

  let dubSyncQueued = false;
  function scheduleSyncDub() {
    if (disposed || dubSyncQueued) return;
    dubSyncQueued = true;
    const flush = () => {
      dubSyncQueued = false;
      if (!disposed) syncDub();
    };
    if (typeof queueMicrotask === "function") queueMicrotask(flush);
    else Promise.resolve().then(flush);
  }

  function syncMail() {
    const summary = mailSummary?.textContent ?? "";
    const windowId = mail?.dataset.windowId?.trim() ?? "";
    const id = /^\d+$/.test(windowId) ? windowId : summary.match(/本窗口\s+(\d+)/)?.[1];
    const metaText = id ? `本窗口 #${id}` : "";
    if (mailMeta && mailMeta.textContent !== metaText) mailMeta.textContent = metaText;
    const count = mailLog?.querySelectorAll("li").length ?? 0;
    const isBusy = count > 0 && summary.includes("执行中");
    updateBadge("window-mail", isBusy ? "执行中" : (count ? String(count) : ""), isBusy);
  }

  function sync() {
    if (disposed) return;
    syncPanels();
    syncSavedGroups();
    syncMail();
  }

  for (const pill of pills.values()) {
    listen(pill, "click", () => toggle(pill.dataset.dockTarget));
  }
  for (const [button, id] of pinButtons) {
    if (button.hasAttribute("data-dock-pin")) listen(button, "click", () => togglePin(id));
  }
  for (const tab of dubTabs) {
    listen(tab, "click", () => setDubTab(tab.dataset.dubTab));
  }
  for (const [id, panel] of panels) {
    listen(panel, "toggle", (event) => {
      if (event.target !== panel || mutating) return;
      if (panel.open) open(id);
      else syncPanels();
    });
    for (const button of panel.querySelectorAll(".dock-panel-close")) {
      listen(button, "click", () => {
        const restoreFocus = panel.contains(doc.activeElement);
        close(id);
        if (restoreFocus) pills.get(id)?.focus();
      });
    }
  }
  if (root && doc) {
    listen(doc, "keydown", (event) => {
      if (event.key !== "Escape" || event.defaultPrevented || isPinned()) return;
      const id = activePanel();
      if (!id || doc.querySelector("dialog[open]")) return;
      if (id === "dub-queue" && getDubTab() === "live" && articlePopover && !articlePopover.hidden) return;
      event.preventDefault();
      close(id);
      pills.get(id)?.focus();
    });
    listen(doc, "pointerdown", (event) => {
      if (!activePanel() || isPinned() || root.contains(event.target)) return;
      if (event.target.closest?.("dialog[open]") || doc.querySelector("dialog:modal")) return;
      closeAll();
    }, true);
  }

  const textChanges = { childList: true, characterData: true, subtree: true };
  observe([savedGroups], syncSavedGroups, textChanges);
  observe([queue], scheduleSyncDub, {
    childList: true, subtree: true, attributes: true, attributeFilter: ["data-status"],
  });
  observe([mediaZone], scheduleSyncDub, {
    attributes: true,
    attributeFilter: [
      "class", "data-media-available", "data-media-state", "data-media-active",
      "data-media-playback", "data-media-paused", "data-media-status-text", "data-video-article-status",
    ],
  });
  observe([mediaTitle, mediaStatus], scheduleSyncDub, textChanges);
  observe([mailSummary, mailLog], syncMail, textChanges);
  observe([mail], syncMail, { attributes: true, attributeFilter: ["data-window-id"] });
  // Native toggle events are queued. Resolve competing open writes in DOM mutation order.
  const panelObserver = observe([...panels.values()], (records) => {
    const pinnedPanel = panels.get(pinnedPanelId);
    // A closed panel can be reopened before MutationObserver delivers the changes.
    if (records.some(({ target, oldValue }) => target === pinnedPanel && oldValue === null)) unpin();
    const latest = records.findLast(({ target }) => target.open);
    if (latest) setOpenPanel(latest.target);
    else syncPanels();
  }, { attributes: true, attributeFilter: ["open"], attributeOldValue: true });

  unpin();
  setDubTab(getDubTab());
  open(activePanel());
  sync();

  function dispose() {
    disposed = true;
    for (const cleanup of cleanups.splice(0)) cleanup();
  }

  return {
    open, close, closeAll, toggle, activePanel, sync, dispose,
    pin, unpin, togglePin, isPinned, setDubTab, getDubTab,
  };
}

export function initUtilityDock(options = {}) {
  return createUtilityDock(options);
}
