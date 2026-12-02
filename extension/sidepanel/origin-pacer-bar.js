/**
 * Sidepanel OriginPacer status bar (#origin-pacer-bar).
 * Shown only while some origin is halted, paused, or slowed.
 * Origin and reason text are assigned with textContent, never HTML.
 */

import { PACER_STATES, PACER_STORAGE_KEY, getOriginPacer } from "../lib/agent/origin-pacer.js";

export const PACER_BAR_ID = "origin-pacer-bar";

const SEVERITY = {
  [PACER_STATES.HALTED]: 0,
  [PACER_STATES.PAUSED]: 1,
  [PACER_STATES.SLOWED]: 2,
};

const DEFAULT_REASON = {
  [PACER_STATES.HALTED]: "请先在网页完成验证或登录后点击恢复",
  [PACER_STATES.PAUSED]: "站点触发限流冷却，等待结束或手动恢复",
  [PACER_STATES.SLOWED]: "站点响应偏慢或触发限流，已自动降速",
};

const RESUME_PENDING = "恢复中…";

function originOf(entry) {
  return String(entry?.origin ?? "");
}

function remainSec(cooldownUntil, t) {
  return Math.max(0, Math.ceil((cooldownUntil - t) / 1000));
}

function badgeFor(entry, state, t) {
  if (state === PACER_STATES.HALTED) return "已停机";
  if (state === PACER_STATES.SLOWED) return "已降速";
  const remain = remainSec(entry?.cooldownUntil, t);
  return remain > 0 ? `冷却中 · ${remain}s` : "冷却到期";
}

function reasonFor(entry, state) {
  const raw = entry?.reason;
  if (raw != null && String(raw).trim() !== "") return String(raw);
  return DEFAULT_REASON[state] || "";
}

function buttonLabel(state) {
  return state === PACER_STATES.HALTED ? "已处理，恢复" : "立即恢复";
}

function visibleEntries(rows) {
  const list = Array.isArray(rows) ? rows : [];
  return list.filter((entry) => {
    const state = entry?.state;
    return state === PACER_STATES.HALTED
      || state === PACER_STATES.PAUSED
      || state === PACER_STATES.SLOWED;
  }).sort((a, b) => {
    const bySeverity = (SEVERITY[a.state] ?? 9) - (SEVERITY[b.state] ?? 9);
    if (bySeverity) return bySeverity;
    const ua = Number(a.updatedAt);
    const ub = Number(b.updatedAt);
    const ta = Number.isFinite(ua) ? ua : 0;
    const tb = Number.isFinite(ub) ? ub : 0;
    if (ta !== tb) return tb - ta;
    const oa = originOf(a);
    const ob = originOf(b);
    if (oa < ob) return -1;
    if (oa > ob) return 1;
    return 0;
  });
}

export function createOriginPacerBar({ container, pacer = getOriginPacer(), storage = globalThis.chrome?.storage, now = () => Date.now(), setIntervalFn = setInterval, clearIntervalFn = clearInterval } = {}) {
  let disposed = false;
  let generation = 0;
  let timer = null;
  let timerBusy = false;
  let storageListening = false;
  const liveItems = new Set();
  const untilByItem = new WeakMap();
  const canPaint = Boolean(container && typeof container.replaceChildren === "function" && container.classList);

  function stopTimer() {
    if (timer == null) return;
    clearIntervalFn(timer);
    timer = null;
  }

  function syncTimer() {
    if (liveItems.size > 0) {
      if (timer == null) timer = setIntervalFn(onTick, 1000);
      return;
    }
    stopTimer();
  }

  function onTick() {
    if (disposed || timerBusy || !canPaint) return;
    const t = now();
    let expired = false;
    for (const item of liveItems) {
      const until = untilByItem.get(item);
      const remain = remainSec(until, t);
      const badge = item.querySelector?.(".pacer-badge");
      if (remain > 0) {
        if (badge) badge.textContent = `冷却中 · ${remain}s`;
        continue;
      }
      if (badge) badge.textContent = "冷却到期";
      liveItems.delete(item);
      expired = true;
    }
    if (liveItems.size === 0) stopTimer();
    if (!expired) return;
    timerBusy = true;
    void refresh().catch(() => {}).finally(() => {
      timerBusy = false;
    });
  }

  function renderEntry(entry, t) {
    const state = entry.state;
    const origin = originOf(entry);
    const reason = reasonFor(entry, state);
    const item = document.createElement("div");
    item.className = `pacer-item is-${state}`;
    item.setAttribute("data-origin", origin);
    item.setAttribute("data-state", state);

    const dot = document.createElement("span");
    dot.className = "pacer-dot";
    dot.setAttribute("aria-hidden", "true");

    const info = document.createElement("div");
    info.className = "pacer-info";
    const head = document.createElement("div");
    head.className = "pacer-head";
    const originEl = document.createElement("span");
    originEl.className = "pacer-origin";
    originEl.title = origin;
    originEl.textContent = origin;
    const badge = document.createElement("span");
    badge.className = "pacer-badge";
    badge.textContent = badgeFor(entry, state, t);
    head.append(originEl, badge);
    const reasonEl = document.createElement("div");
    reasonEl.className = "pacer-reason";
    reasonEl.title = reason;
    reasonEl.textContent = reason;
    info.append(head, reasonEl);

    const button = document.createElement("button");
    button.type = "button";
    button.className = "pacer-resume-btn";
    button.setAttribute("data-origin", origin);
    button.textContent = buttonLabel(state);
    item.append(dot, info, button);

    if (state === PACER_STATES.PAUSED && entry.cooldownUntil > t) {
      liveItems.add(item);
      untilByItem.set(item, entry.cooldownUntil);
    }
    return item;
  }

  function paint(entries) {
    liveItems.clear();
    if (!entries.length) {
      container.hidden = true;
      container.classList.add("hidden");
      container.replaceChildren();
      stopTimer();
      return;
    }
    container.hidden = false;
    container.classList.remove("hidden");
    const t = now();
    const fragment = document.createDocumentFragment();
    for (const entry of entries) fragment.append(renderEntry(entry, t));
    container.replaceChildren(fragment);
    syncTimer();
  }

  function findItem(origin) {
    if (!canPaint || typeof container.querySelectorAll !== "function") return null;
    for (const item of container.querySelectorAll(".pacer-item")) {
      if (item.getAttribute("data-origin") === origin) return item;
    }
    return null;
  }

  function onClick(event) {
    const button = event.target?.closest?.(".pacer-resume-btn");
    if (!button || disposed || button.disabled) return;
    if (typeof container.contains === "function" && !container.contains(button)) return;
    const origin = button.getAttribute("data-origin");
    const label = button.textContent;
    button.disabled = true;
    button.textContent = RESUME_PENDING;
    void (async () => {
      try {
        await pacer.resume(origin);
      } catch (err) {
        if (disposed) return;
        const current = button.isConnected ? button : findItem(origin)?.querySelector(".pacer-resume-btn");
        const target = current || button;
        target.disabled = false;
        target.textContent = label;
        const reasonEl = (target.closest?.(".pacer-item") || findItem(origin))?.querySelector?.(".pacer-reason");
        if (reasonEl) {
          const text = `恢复失败：${err?.message || err}`;
          reasonEl.textContent = text;
          reasonEl.title = text;
        }
        return;
      }
      try {
        await refresh();
      } catch {
        /* resume already landed; a later refresh must not be labeled as a resume failure */
      }
    })();
  }

  function onStorage(changes, area) {
    if (disposed) return;
    if ((area !== undefined && area !== "session") || !changes?.[PACER_STORAGE_KEY]) return;
    void refresh().catch(() => {});
  }

  if (canPaint && typeof storage?.onChanged?.addListener === "function") {
    storage.onChanged.addListener(onStorage);
    storageListening = true;
  }
  if (canPaint && typeof container.addEventListener === "function") {
    container.addEventListener("click", onClick);
  }

  async function refresh() {
    if (disposed) return;
    const gen = ++generation;
    let rows;
    try {
      rows = await pacer.listStatuses();
    } catch (err) {
      if (disposed || gen !== generation) return;
      throw err;
    }
    if (disposed || gen !== generation || !canPaint) return;
    paint(visibleEntries(rows));
  }

  function dispose() {
    if (disposed) return;
    disposed = true;
    generation += 1;
    stopTimer();
    liveItems.clear();
    if (storageListening) {
      storage?.onChanged?.removeListener?.(onStorage);
      storageListening = false;
    }
    container?.removeEventListener?.("click", onClick);
  }

  return { refresh, dispose };
}

export function initOriginPacerBar(options = {}) {
  const container = "container" in options ? options.container : document.getElementById(PACER_BAR_ID);
  const bar = createOriginPacerBar({ ...options, container });
  void bar.refresh();
  return bar;
}
