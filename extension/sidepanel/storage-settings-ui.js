import {
  clearArticleAssetStorage,
  clearDubCacheStorage,
  clearMediaArchiveStorage,
  inspectStorageUsage,
  pruneOversizedStorage,
} from "../lib/storage-maintenance.js";

export function formatBytes(bytes) {
  const n = Number(bytes);
  if (!Number.isFinite(n) || n <= 0) return "0 B";
  const units = ["B", "KB", "MB", "GB", "TB"];
  let value = n;
  let i = 0;
  while (value >= 1024 && i < units.length - 1) {
    value /= 1024;
    i += 1;
  }
  const text = i === 0 || value >= 100 ? String(Math.round(value)) : value.toFixed(1).replace(/\.0$/, "");
  return `${text} ${units[i]}`;
}

function createEl(root, tag) {
  const doc = typeof root.createElement === "function" ? root : root.ownerDocument;
  return doc.createElement(tag);
}

function ensureArticleAssetControls(root, find) {
  if (!find("storage-usage-article")) {
    const line = createEl(root, "p");
    line.className = "hint";
    line.id = "storage-usage-article";
    line.textContent = "图文配图：—";
    const other = find("storage-usage-other");
    if (other?.parentElement) other.parentElement.insertBefore(line, other);
    else find("settings-group-storage")?.querySelector(".inner")?.append(line);
  }
  if (!find("btn-storage-clear-article")) {
    const button = createEl(root, "button");
    button.type = "button";
    button.className = "compact secondary";
    button.id = "btn-storage-clear-article";
    button.textContent = "清理图文配图";
    const prune = find("btn-storage-prune");
    if (prune?.parentElement) prune.parentElement.insertBefore(button, prune);
    else find("settings-group-storage")?.querySelector(".inner")?.append(button);
  }
}

export function bindStorageSettingsUi({
  root = document,
  inspect = inspectStorageUsage,
  clearDub = clearDubCacheStorage,
  clearArchives = clearMediaArchiveStorage,
  clearArticleAssets = clearArticleAssetStorage,
  prune = pruneOversizedStorage,
} = {}) {
  const find = id => root.querySelector(`#${id}`);
  const group = find("settings-group-storage");
  if (!group) return null;
  ensureArticleAssetControls(root, find);
  const buttons = ["refresh", "clear-dub", "clear-archives", "clear-article", "prune"].map(name => find(`btn-storage-${name}`));
  const status = find("storage-cleanup-status");
  const setText = (id, text) => { const el = find(id); if (el) el.textContent = text; };
  let busy = false;
  let loaded = false;

  function setBusy(value) {
    busy = value;
    for (const button of buttons) if (button) button.disabled = value;
  }

  function paint(stats) {
    setText("settings-state-storage", formatBytes(stats.totalBytes));
    setText("storage-usage-summary", `总占用 ${formatBytes(stats.totalBytes)}`);
    setText("storage-usage-dub", `配音缓存：${formatBytes(stats.dubCacheBytes)}（${stats.dubCacheCount || 0} 条）`);
    setText("storage-usage-archive", `配音归档：${formatBytes(stats.archiveBytes)}（${stats.archiveCount || 0} 个视频）`);
    setText("storage-usage-sessions", `历史会话：${formatBytes(stats.sessionBytes)}（${stats.sessionCount || 0} 个）`);
    setText("storage-usage-article", `图文配图：${formatBytes(stats.articleAssetBytes)}（${stats.articleAssetCount || 0} 张）`);
    setText("storage-usage-other", `其他：${formatBytes((stats.otherBytes || 0) + (stats.chromeStorageBytes || 0))}`);
  }

  async function refresh() {
    try {
      paint(await inspect());
      loaded = true;
      return true;
    } catch (error) {
      setText("settings-state-storage", "统计失败");
      if (status) status.textContent = `统计失败：${error?.message || error}`;
      return false;
    }
  }

  async function run(action, describe) {
    if (busy) return;
    setBusy(true);
    if (status) status.textContent = "处理中…";
    try {
      const result = await action();
      const message = describe(result || {});
      if (await refresh() && status) status.textContent = message;
    } catch (error) {
      if (status) status.textContent = `操作失败：${error?.message || error}`;
    } finally {
      setBusy(false);
    }
  }

  const freed = result => `已释放 ${formatBytes(result.freedBytes)}`;
  find("btn-storage-refresh")?.addEventListener("click", async () => {
    if (busy) return;
    setBusy(true);
    try {
      if (await refresh() && status) status.textContent = "";
    } finally {
      setBusy(false);
    }
  });
  find("btn-storage-clear-dub")?.addEventListener("click", () => run(clearDub, freed));
  find("btn-storage-clear-archives")?.addEventListener("click", () => run(clearArchives, freed));
  find("btn-storage-clear-article")?.addEventListener("click", () => run(clearArticleAssets, freed));
  find("btn-storage-prune")?.addEventListener("click", () => run(prune, result =>
    `已整理：过期归档 ${result.expiredArchives || 0}、超额归档 ${result.prunedArchives || 0}、配音缓存 ${result.prunedDubKeys || 0} 条，${freed(result)}`));

  group.addEventListener("toggle", () => {
    if (group.open && !loaded && !busy) void refresh();
  });
  if (group.open) void refresh();
  return { refresh };
}
