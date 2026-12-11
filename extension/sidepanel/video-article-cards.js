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

const VISUAL_CLASS_LABELS = {
  diagram: "图解",
  chart: "图表",
  architecture: "架构图",
  code: "代码",
  slide: "幻灯片",
  ui_demo: "演示",
  formula: "公式",
  table: "表格",
};

function visualClassBadge(visualClass) {
  const key = String(visualClass || "").trim();
  const label = VISUAL_CLASS_LABELS[key];
  if (!label) return null;
  const badge = el("span", "pl-shot-badge", label);
  badge.dataset.visual = key;
  badge.title = label;
  return badge;
}

/** `<figure>` / missing cards are block elements; lift them out of `<p>`. */
function unwrapFromParagraph(node) {
  const parent = node?.parentElement;
  if (!parent || parent.tagName !== "P") return;
  const kids = [...parent.childNodes];
  const meaningful = kids.filter((child) => !(child.nodeType === 3 && !String(child.textContent || "").trim()));
  if (meaningful.length === 1 && meaningful[0] === node) {
    parent.replaceWith(node);
    return;
  }
  const before = document.createElement("p");
  const after = document.createElement("p");
  let passed = false;
  for (const child of kids) {
    if (child === node) {
      passed = true;
      continue;
    }
    (passed ? after : before).appendChild(child);
  }
  const frag = document.createDocumentFragment();
  if ([...before.childNodes].some((child) => child.nodeType !== 3 || String(child.textContent || "").trim())) frag.appendChild(before);
  frag.appendChild(node);
  if ([...after.childNodes].some((child) => child.nodeType !== 3 || String(child.textContent || "").trim())) frag.appendChild(after);
  parent.replaceWith(frag);
}

function shotRaw(assetId, caption, t) {
  const title = t ? ` "${t}"` : "";
  return `![${caption || ""}](asset:${assetId}${title})`;
}

function neighborLines(markdown, raw) {
  const src = String(markdown || "");
  const at = raw ? src.indexOf(raw) : -1;
  if (at < 0) return { prevLine: "", nextLine: "" };
  const prev = src.slice(0, at).split("\n").map((line) => line.trim()).filter(Boolean);
  const next = src.slice(at + raw.length).split("\n").map((line) => line.trim()).filter(Boolean);
  return { prevLine: prev.at(-1) || "", nextLine: next[0] || "" };
}

function removalSnapshot(markdown, assetId, caption, t) {
  const before = typeof markdown === "string" ? markdown : "";
  const ref = parseAssetRefs(before).find((item) => item.assetId === assetId);
  const raw = ref?.raw || shotRaw(assetId, caption, t);
  return {
    before,
    after: removeAssetFromMarkdown(before, assetId),
    raw,
    ...neighborLines(before, ref?.raw || ""),
  };
}

function collapseBlankLines(lines) {
  const out = [];
  for (const line of lines) {
    if (!String(line).trim() && out.length && !String(out[out.length - 1]).trim()) continue;
    out.push(line);
  }
  return out;
}

/** Put a removed shot back between its original neighbors when later edits changed the doc. */
export function restoreAssetInMarkdown(current, snapshot) {
  if (!snapshot) return String(current || "");
  const src = String(current || "");
  if (typeof snapshot.before === "string" && src === snapshot.after) return snapshot.before;
  const raw = snapshot.raw || "";
  if (!raw || src.includes(raw)) return src;
  const lines = src.split("\n");
  const prev = String(snapshot.prevLine || "").trim();
  const next = String(snapshot.nextLine || "").trim();
  const prevIdx = prev ? lines.findIndex((line) => line.trim() === prev) : -1;
  const nextIdx = next ? lines.findIndex((line) => line.trim() === next) : -1;
  let at = lines.length;
  if (prevIdx >= 0) at = prevIdx + 1;
  else if (nextIdx >= 0) at = nextIdx;
  const block = [];
  if (at > 0 && String(lines[at - 1] || "").trim()) block.push("");
  block.push(raw);
  if (at < lines.length && String(lines[at] || "").trim()) block.push("");
  lines.splice(at, 0, ...block);
  return collapseBlankLines(lines).join("\n");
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

function makeShotPlaceholder(assetId, caption, t) {
  const again = el("button", "pl-shot");
  again.type = "button";
  again.dataset.asset = assetId;
  again.dataset.caption = caption || "";
  if (t) again.dataset.t = t;
  again.textContent = `${caption || "关键帧截图"}${t ? ` (${t})` : ""}`;
  return again;
}

async function commitShotRemoval(node, { assetId, caption, t, msg, opts, root, pool, preset }) {
  const fromPool = typeof pool?.get === "function" ? pool.get(assetId) : null;
  const read = opts.getAssetImpl || getArticleAsset;
  let fetched = null;
  try {
    fetched = await read(assetId);
  } catch {
    fetched = null;
  }
  const record = (fromPool && fromPool.blob ? fromPool : null) || preset || fetched || null;
  const savedRecord = record && typeof record === "object" ? { ...record } : null;
  const snap = typeof msg?.text === "string" ? removalSnapshot(msg.text, assetId, caption, t) : null;
  let pendingDeleteSave = Promise.resolve();
  if (snap && msg) {
    msg.text = snap.after;
    pendingDeleteSave = Promise.resolve(opts.onMutateMessage?.(msg)).catch(() => {});
  }
  opts.onDeleteAsset?.(assetId);
  const banner = el("div", "pl-shot-undo");
  banner.append(document.createTextNode("已移除配图 "));
  const undo = el("button", "pl-shot-undo-btn", "撤销");
  undo.type = "button";
  undo.addEventListener("click", async () => {
    undo.disabled = true;
    await pendingDeleteSave;
    if (savedRecord) {
      await opts.onRestoreAsset?.(savedRecord);
    }
    if (snap && msg) {
      msg.text = restoreAssetInMarkdown(msg.text, snap);
      await Promise.resolve(opts.onMutateMessage?.(msg)).catch(() => {});
    }
    const again = makeShotPlaceholder(assetId, caption, t);
    banner.replaceWith(again);
    await hydrateArticleShots(again.parentNode || root, { ...opts, msg, pool });
  });
  banner.appendChild(undo);
  node.replaceWith(banner);
}

function createMissing({ caption, t, assetId, onSeekTimestamp, onDelete, onRetry }) {
  const box = el("div", "pl-shot-missing");
  if (assetId) box.dataset.asset = assetId;
  box.append(el("span", "pl-shot-missing-cap", caption || "关键帧截图"), document.createTextNode(" · 配图已过期 "));
  if (t) box.appendChild(tsButton(t, onSeekTimestamp));
  const retry = el("button", "pl-shot-act pl-shot-missing-retry", "重试");
  retry.type = "button";
  retry.title = "重新读取或截取此配图";
  retry.setAttribute("aria-label", "重试");
  retry.addEventListener("click", (e) => {
    e.stopPropagation();
    onRetry?.(retry);
  });
  const del = el("button", "pl-shot-act pl-shot-missing-delete is-danger", "删除");
  del.type = "button";
  del.title = "从文章中移除此配图";
  del.setAttribute("aria-label", "删除");
  del.addEventListener("click", (e) => {
    e.stopPropagation();
    onDelete?.(del);
  });
  box.append(retry, del);
  return box;
}

async function hydrateOne(placeholder, ctx) {
  const { msg, opts, pool, gen, root } = ctx;
  const assetId = placeholder.dataset.asset;
  const caption = placeholder.dataset.caption || "";
  let t = placeholder.dataset.t || "";
  const showMissing = () => {
    if (!placeholder.parentNode) return;
    let box;
    box = createMissing({
      caption,
      t,
      assetId,
      onSeekTimestamp: opts.onSeekTimestamp,
      onDelete: () => commitShotRemoval(box, { assetId, caption, t, msg, opts, root, pool }),
      onRetry: async () => {
        if (typeof opts.onRetryAsset === "function") {
          try {
            await opts.onRetryAsset(assetId);
          } catch {
            /* fall through and re-read the asset */
          }
        }
        const again = makeShotPlaceholder(assetId, caption, t);
        box.replaceWith(again);
        await hydrateOne(again, ctx);
      },
    });
    placeholder.replaceWith(box);
    unwrapFromParagraph(box);
  };
  if (msg && typeof msg.text === "string" && !parseAssetRefs(msg.text).some((ref) => ref.assetId === assetId)) {
    showMissing();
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
    showMissing();
    return;
  }
  if (!asset || !blob) {
    showMissing();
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
  const badge = visualClassBadge(asset.visualClass);
  if (badge) cap.appendChild(badge);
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
  const removeBtn = addAction("删除", "从文章中移除此配图", () => {
    commitShotRemoval(figure, { assetId, caption, t, msg, opts, root, pool, preset: current });
  });
  removeBtn.classList.add("is-danger");

  cap.appendChild(toolbar);
  figure.append(media, status, cap);
  placeholder.replaceWith(figure);
  unwrapFromParagraph(figure);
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
