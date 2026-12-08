import { getArticleAsset, parseAssetRefs, rewriteAssetRefs } from "../lib/video-article-assets.js";

/** LRU pool of ObjectURLs keyed `${assetId}:${updatedAt}`. */
export function createObjectUrlPool({
  maxSize = 24,
  createUrl = (blob) => URL.createObjectURL(blob),
  revokeUrl = (url) => URL.revokeObjectURL(url),
} = {}) {
  const map = new Map();
  const limit = Math.max(1, Number(maxSize) || 24);
  const revoke = (url) => {
    try {
      revokeUrl(url);
    } catch {
      /* ignore */
    }
  };
  return {
    acquire(key, blob) {
      const k = String(key);
      if (map.has(k)) {
        const url = map.get(k);
        map.delete(k);
        map.set(k, url);
        return url;
      }
      if (!blob) return "";
      const url = createUrl(blob);
      map.set(k, url);
      while (map.size > limit) {
        const oldest = map.keys().next().value;
        const old = map.get(oldest);
        map.delete(oldest);
        revoke(old);
      }
      return url;
    },
    invalidatePrefix(assetId) {
      const prefix = `${assetId}:`;
      for (const [k, url] of [...map]) {
        if (!k.startsWith(prefix)) continue;
        map.delete(k);
        revoke(url);
      }
    },
    revokeAll() {
      for (const url of map.values()) revoke(url);
      map.clear();
    },
    size() {
      return map.size;
    },
  };
}

let sharedPool = null;
function defaultPool() {
  if (!sharedPool) sharedPool = createObjectUrlPool();
  return sharedPool;
}

export function revokeAllArticleObjectUrls() {
  sharedPool?.revokeAll();
}

export function invalidateArticleAssetUrl(assetId) {
  sharedPool?.invalidatePrefix(assetId);
}

export function formatClock(sec) {
  const s = Math.max(0, Math.floor(Number(sec) || 0));
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const ss = String(s % 60).padStart(2, "0");
  if (h > 0) return `${h}:${String(m).padStart(2, "0")}:${ss}`;
  return `${String(m).padStart(2, "0")}:${ss}`;
}

export function parseClock(label) {
  const parts = String(label || "").split(":").map(Number);
  if (!parts.length || parts.some((n) => !Number.isFinite(n))) return null;
  if (parts.length === 3) return parts[0] * 3600 + parts[1] * 60 + parts[2];
  if (parts.length === 2) return parts[0] * 60 + parts[1];
  return null;
}

/** Remove the `![..](asset:id ..)` line without leaving runs of blank lines. */
export function removeAssetFromMarkdown(markdown, assetId) {
  const src = String(markdown || "");
  const refs = parseAssetRefs(src).filter((r) => r.assetId === assetId);
  if (!refs.length) return src;
  const lines = src.split("\n");
  const out = [];
  let dropped = false;
  for (const line of lines) {
    let next = line;
    for (const ref of refs) next = next.split(ref.raw).join("");
    if (next === line) {
      if (dropped && !line.trim() && (!out.length || !out[out.length - 1].trim())) continue;
      dropped = false;
      out.push(line);
      continue;
    }
    if (next.trim()) {
      dropped = false;
      out.push(next);
      continue;
    }
    dropped = true;
  }
  const trailing = (arr) => {
    let n = 0;
    while (n < arr.length && arr[arr.length - 1 - n] === "") n += 1;
    return n;
  };
  const keep = trailing(lines);
  while (out.length && out[out.length - 1].trim() === "" && trailing(out) > keep) out.pop();
  if (lines[0].trim()) while (out.length && !out[0].trim()) out.shift();
  return out.join("\n");
}

export function updateAssetTimestampInMarkdown(markdown, assetId, newSec) {
  const label = formatClock(newSec);
  return rewriteAssetRefs(markdown, (ref) =>
    ref.assetId === assetId ? `![${ref.caption}](asset:${ref.assetId} "${label}")` : null);
}

function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text != null) node.textContent = text;
  return node;
}

function tsButton(label, onSeekTimestamp) {
  const btn = el("button", "ts pl-shot-ts", label);
  btn.type = "button";
  btn.dataset.t = label;
  btn.title = `跳转到 ${label}`;
  btn.addEventListener("click", (e) => {
    e.stopPropagation();
    const seconds = parseClock(label);
    if (seconds != null) onSeekTimestamp?.(seconds);
  });
  return btn;
}

function openLightbox(card, url, caption) {
  card.querySelector(".pl-shot-lightbox")?.remove();
  const dialog = el("dialog", "pl-shot-lightbox");
  const img = el("img", "pl-shot-lightbox-img");
  img.alt = caption || "关键帧截图";
  img.src = url;
  const cap = el("div", "pl-shot-lightbox-cap", caption || "");
  const close = el("button", "pl-shot-lightbox-close", "关闭");
  close.type = "button";
  close.setAttribute("aria-label", "关闭预览");
  const dispose = () => dialog.remove();
  close.addEventListener("click", dispose);
  dialog.addEventListener("close", dispose);
  dialog.addEventListener("click", (e) => {
    if (e.target === dialog) {
      if (typeof dialog.close === "function") dialog.close();
      else dispose();
    }
  });
  dialog.append(img, cap, close);
  card.appendChild(dialog);
  if (typeof dialog.showModal === "function") {
    try {
      dialog.showModal();
      return;
    } catch {
      /* fall through */
    }
  }
  dialog.setAttribute("open", "");
}

function createMissing({ caption, t, onSeekTimestamp }) {
  const box = el("div", "pl-shot-missing");
  box.append(el("span", "pl-shot-missing-cap", caption || "关键帧截图"), document.createTextNode(" · 配图已过期 "));
  if (t) box.appendChild(tsButton(t, onSeekTimestamp));
  return box;
}

async function hydrateOne(placeholder, ctx) {
  const { msg, opts, pool, gen, root } = ctx;
  const assetId = placeholder.dataset.asset;
  const caption = placeholder.dataset.caption || "";
  let t = placeholder.dataset.t || "";
  if (msg && typeof msg.text === "string" && !parseAssetRefs(msg.text).some((ref) => ref.assetId === assetId)) {
    placeholder.replaceWith(createMissing({ caption, t, onSeekTimestamp: opts.onSeekTimestamp }));
    return;
  }
  const read = opts.getAssetImpl || getArticleAsset;
  let asset = null;
  try {
    asset = await read(assetId);
  } catch {
    asset = null;
  }
  if (root.__plHydrateGen !== gen || !placeholder.parentNode) return;
  if (opts.requireConnected && !placeholder.isConnected) return;
  const blob = asset?.blob;
  const articleKey = msg?.articleMeta?.videoKey;
  if (articleKey && asset?.videoKey && asset.videoKey !== articleKey) {
    placeholder.replaceWith(createMissing({ caption, t, onSeekTimestamp: opts.onSeekTimestamp }));
    return;
  }
  if (!asset || !blob) {
    placeholder.replaceWith(createMissing({ caption, t, onSeekTimestamp: opts.onSeekTimestamp }));
    return;
  }
  if (!t && Number.isFinite(Number(asset.tSec))) t = formatClock(asset.tSec);

  let current = asset;
  const figure = el("figure", "pl-shot-card");
  figure.dataset.asset = assetId;
  const media = el("div", "pl-shot-media");
  const img = el("img", "pl-shot-img");
  img.setAttribute("loading", "lazy");
  img.setAttribute("decoding", "async");
  img.alt = caption || "关键帧截图";
  const keyOf = (rec) => `${assetId}:${rec.updatedAt || 0}`;
  const setImage = (rec) => {
    img.src = pool.acquire(keyOf(rec), rec.blob);
  };
  setImage(asset);
  let retried = false;
  img.addEventListener("error", () => {
    // LRU eviction may have revoked a URL that is still on screen: re-acquire once.
    if (retried || !current?.blob) return;
    retried = true;
    pool.invalidatePrefix(assetId);
    setImage(current);
  });
  img.addEventListener("click", () => openLightbox(figure, img.src, caption));
  media.appendChild(img);

  const status = el("div", "pl-shot-status");
  status.setAttribute("role", "status");
  const toolbar = el("div", "pl-shot-toolbar");
  const cap = el("figcaption", "pl-shot-cap");
  cap.appendChild(el("span", "pl-shot-cap-text", caption));
  let tsHolder = el("span", "pl-shot-ts-wrap");
  const paintTs = () => {
    tsHolder.textContent = "";
    if (t) tsHolder.appendChild(tsButton(t, opts.onSeekTimestamp));
  };
  paintTs();
  cap.appendChild(tsHolder);

  const buttons = [];
  const addAction = (label, title, run) => {
    const b = el("button", "pl-shot-act", label);
    b.type = "button";
    b.title = title;
    b.setAttribute("aria-label", title);
    b.addEventListener("click", (e) => {
      e.stopPropagation();
      run(b);
    });
    buttons.push(b);
    toolbar.appendChild(b);
    return b;
  };
  const setBusy = (busy) => {
    figure.classList.toggle("is-busy", busy);
    for (const b of buttons) b.disabled = busy;
  };
  const showError = (message) => {
    status.textContent = message;
    status.classList.add("is-error");
    setTimeout(() => {
      if (status.textContent === message) {
        status.textContent = "";
        status.classList.remove("is-error");
      }
    }, 3500);
  };
  const applyResult = (res) => {
    if (!res?.ok) {
      showError(res?.error === "missing-asset" ? "配图已过期" : `更新失败：${res?.error || "未知错误"}`);
      return;
    }
    pool.invalidatePrefix(assetId);
    current = res.asset?.blob ? res.asset : { ...current, ...(res.asset || {}) };
    if (current.blob) {
      retried = false;
      setImage(current);
    }
    const sec = Number.isFinite(Number(res.tSec)) ? Number(res.tSec) : Number(current.tSec);
    if (Number.isFinite(sec)) {
      t = formatClock(sec);
      paintTs();
      if (msg && typeof msg.text === "string") {
        msg.text = updateAssetTimestampInMarkdown(msg.text, assetId, sec);
        opts.onMutateMessage?.(msg);
      }
    }
    status.textContent = "";
    status.classList.remove("is-error");
  };
  const runAsync = async (fn) => {
    if (typeof fn !== "function") return;
    setBusy(true);
    status.textContent = "更新中…";
    status.classList.remove("is-error");
    try {
      applyResult(await fn());
    } catch (err) {
      showError(`更新失败：${err?.message || err}`);
    } finally {
      setBusy(false);
    }
  };

  addAction("−1s", "向前 1 秒重新截图", () => runAsync(() => opts.onNudgeAsset?.(assetId, -1)));
  addAction("+1s", "向后 1 秒重新截图", () => runAsync(() => opts.onNudgeAsset?.(assetId, 1)));
  addAction("当前画面", "用播放器当前画面替换", () => runAsync(() => opts.onCaptureCurrentFrame?.(assetId)));
  addAction("删除", "从文章中移除此配图", () => {
    const before = msg?.text;
    if (typeof before === "string") {
      msg.text = removeAssetFromMarkdown(before, assetId);
      opts.onMutateMessage?.(msg);
    }
    opts.onDeleteAsset?.(assetId);
    const after = msg?.text;
    const banner = el("div", "pl-shot-undo");
    banner.append(document.createTextNode("已移除配图 "));
    const undo = el("button", "pl-shot-undo-btn", "撤销");
    undo.type = "button";
    undo.addEventListener("click", () => {
      if (typeof before === "string" && msg) {
        const ref = parseAssetRefs(before).find((r) => r.assetId === assetId)?.raw;
        // Restore the exact text unless the user edited other figures meanwhile.
        msg.text = msg.text === after ? before : `${msg.text}\n\n${ref || ""}`.trimEnd();
        opts.onMutateMessage?.(msg);
      }
      const again = el("button", "pl-shot");
      again.type = "button";
      again.dataset.asset = assetId;
      again.dataset.caption = caption;
      if (t) again.dataset.t = t;
      again.textContent = caption || "关键帧截图";
      banner.replaceWith(again);
      hydrateArticleShots(again.parentNode || root, { ...opts, msg, pool });
    });
    banner.appendChild(undo);
    figure.replaceWith(banner);
  });

  media.appendChild(toolbar);
  figure.append(media, status, cap);
  placeholder.replaceWith(figure);
}

export function hydrateArticleShots(root, opts = {}) {
  if (!root?.querySelectorAll) return Promise.resolve();
  const options = opts || {};
  const pool = options.pool || defaultPool();
  const gen = (root.__plHydrateGen || 0) + 1;
  root.__plHydrateGen = gen;
  const jobs = [...root.querySelectorAll("button.pl-shot[data-asset]")].map((ph) =>
    hydrateOne(ph, { msg: options.msg, opts: options, pool, gen, root }).catch(() => {}));
  return Promise.all(jobs).then(() => {});
}
