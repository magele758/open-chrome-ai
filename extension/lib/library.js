/**
 * User-chosen folder for video manuscripts (File System Access API).
 * Handle lives in IndexedDB; files are real VTT/Markdown on disk.
 */

import { formatTranscript } from "./asr.js";
import { detectImageMagic, fileExt, IMAGE_FILE_EXT, MAX_FS_IMAGE_BYTES, MAX_FS_TEXT, pathBasename, splitRelParts, TEXT_FILE_EXT } from "./fs-path.js";
import { nativeFs, nativeFsWriteBytes, pingNativeHost } from "./native-host.js";
import { formatTime } from "./prompts.js";
import { sessionNoteRelPath, sessionToObsidianMarkdown } from "./sessions.js";

const DB_NAME = "pagelens-fs";
const STORE = "kv";
const ROOT_KEY = "libraryRoot";
const PATH_KEY = "libraryPath";
const TEXT_EXT = TEXT_FILE_EXT;
const MAX_TEXT = MAX_FS_TEXT;
export const TRANSCRIPT_CACHE_PATH = "~/.cache/pagelens-docs";
const VIDEO_DOC_FILES = ["meta.json", "original.vtt", "transcript.md", "zh.vtt"];

function biliPartSuffix(url) {
  const raw = url.searchParams.get("p");
  if (raw == null || !/^[1-9]\d*$/.test(raw)) return "";
  const n = Number(raw);
  if (!Number.isSafeInteger(n) || n <= 1) return "";
  return ":p" + n;
}

export function videoIdentity(url) {
  try {
    const u = new URL(url);
    const host = u.hostname.replace(/^www\./, "").toLowerCase();
    if (host === "youtube.com" || host === "m.youtube.com" || host === "music.youtube.com") {
      const v = u.searchParams.get("v");
      if (v) return "yt:" + v;
      const parts = u.pathname.split("/").filter(Boolean);
      if (["shorts", "embed", "live"].includes(parts[0]) && parts[1]) return "yt:" + parts[1];
    }
    if (host === "youtu.be") {
      const id = u.pathname.split("/").filter(Boolean)[0];
      if (id) return "yt:" + id;
    }
    if (host.endsWith("bilibili.com") || host === "b23.tv") {
      const part = biliPartSuffix(u);
      const bv = u.pathname.match(/BV[\w]+/);
      if (bv) return "bili:" + bv[0] + part;
      const av = u.pathname.match(/\/av(\d+)/i);
      if (av) return "bili:av" + av[1] + part;
    }
    u.hash = "";
    for (const key of ["t", "start", "t_s", "utm_source", "utm_medium", "utm_campaign", "si"]) {
      u.searchParams.delete(key);
    }
    return u.toString();
  } catch {
    return String(url || "");
  }
}

export function folderNameFor(identity) {
  const raw = String(identity || "unknown")
    .replace(/https?:\/\//i, "")
    .replace(/[^a-zA-Z0-9._-]+/g, "-")
    .replace(/-+/g, "-")
    .replace(/^-|-$/g, "");
  return (raw || "unknown").slice(0, 80);
}

export function splitRelPath(rel) {
  return splitRelParts(rel);
}

export function extOf(name) {
  return fileExt(name);
}

export function formatVttTime(seconds) {
  const s = Math.max(0, Number(seconds) || 0);
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const rest = s % 60;
  const whole = Math.floor(rest);
  const ms = Math.min(999, Math.round((rest - whole) * 1000));
  const pad = (n, w = 2) => String(n).padStart(w, "0");
  return `${pad(h)}:${pad(m)}:${pad(whole)}.${pad(ms, 3)}`;
}

function parseVttStamp(raw) {
  const m = String(raw || "")
    .trim()
    .match(/^(?:(\d+):)?(\d{1,2}):(\d{2})(?:\.(\d+))?/);
  if (!m) return NaN;
  const h = m[1] != null ? Number(m[1]) : 0;
  const min = Number(m[2]);
  const sec = Number(m[3]);
  const frac = m[4] ? Number(m[4].padEnd(3, "0").slice(0, 3)) : 0;
  return h * 3600 + min * 60 + sec + frac / 1000;
}

export function cuesToVtt(cues, textKey = "text") {
  const rows = Array.isArray(cues) ? cues : [];
  const lines = ["WEBVTT", ""];
  let n = 0;
  rows.forEach((c, i) => {
    const start = Number(c.start) || 0;
    const next = Number(rows[i + 1]?.start);
    const end = Number.isFinite(Number(c.end)) ? Number(c.end) : Number.isFinite(next) ? next : start + 3;
    const text = String(c[textKey] || "").replace(/\s+/g, " ").trim();
    if (!text) return;
    n += 1;
    lines.push(String(n));
    lines.push(`${formatVttTime(start)} --> ${formatVttTime(Math.max(end, start + 0.2))}`);
    lines.push(text);
    lines.push("");
  });
  return lines.join("\n");
}

export function parseVtt(text) {
  const cues = [];
  const body = String(text || "").replace(/^\uFEFF/, "");
  const blocks = body.split(/\n\s*\n/);
  for (const block of blocks) {
    const lines = block
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter((l) => l && l !== "WEBVTT" && !l.startsWith("NOTE") && !l.startsWith("STYLE"));
    const timeLine = lines.find((l) => l.includes("-->"));
    if (!timeLine) continue;
    const [startRaw, endRaw] = timeLine.split("-->");
    const start = parseVttStamp(startRaw);
    const end = parseVttStamp(endRaw);
    const textLines = lines.filter((l) => l !== timeLine && !/^\d+$/.test(l));
    const cueText = textLines.join(" ").replace(/\s+/g, " ").trim();
    if (cueText && Number.isFinite(start)) cues.push({ start, end: Number.isFinite(end) ? end : undefined, text: cueText });
  }
  return cues;
}

export function parseTimedText(text) {
  const cues = [];
  for (const raw of String(text || "").split(/\r?\n/)) {
    const line = raw.trim();
    const m = line.match(/^\[(?:(\d+):)?(\d{1,2}):(\d{2})\]\s*(.*)$/);
    if (!m) continue;
    const h = m[1] != null ? Number(m[1]) : 0;
    const start = h * 3600 + Number(m[2]) * 60 + Number(m[3]);
    const t = (m[4] || "").trim();
    if (t) cues.push({ start, text: t });
  }
  return cues;
}

function yamlScalar(value) {
  const s = String(value ?? "");
  if (s === "") return '""';
  if (/[:#\n"'\\]/.test(s) || /^-/.test(s)) return JSON.stringify(s);
  return s;
}

export function cuesToMarkdown(meta, cues) {
  const title = meta?.title || meta?.identity || "untitled";
  const lines = [
    "---",
    `id: ${yamlScalar(meta?.identity || "")}`,
    `title: ${yamlScalar(title)}`,
    `url: ${yamlScalar(meta?.url || "")}`,
    `source: ${yamlScalar(meta?.source || "")}`,
    `updated: ${yamlScalar(meta?.updatedAt || new Date().toISOString())}`,
    "---",
    "",
    `# ${title}`,
    "",
  ];
  if (meta?.url) {
    lines.push(`来源：${meta.url}`, "");
  }
  for (const c of cues || []) {
    lines.push(`## ${formatTime(c.start)}`);
    if (c.text) lines.push(String(c.text).trim());
    if (c.zh) lines.push(String(c.zh).trim());
    lines.push("");
  }
  return lines.join("\n");
}

export function mergeZhCues(srcCues, zhCues) {
  const src = Array.isArray(srcCues) ? srcCues : [];
  const zh = Array.isArray(zhCues) ? zhCues : [];
  return src.map((c, i) => {
    let hit = zh[i];
    if (!hit || Math.abs((hit.start || 0) - (c.start || 0)) > 1.5) {
      hit = zh.find((z) => Math.abs((z.start || 0) - (c.start || 0)) <= 1.5);
    }
    return { ...c, zh: hit?.text || c.zh || "" };
  });
}

function openDb() {
  return new Promise((resolve, reject) => {
    if (typeof indexedDB === "undefined") {
      reject(new Error("当前环境没有 IndexedDB。"));
      return;
    }
    const req = indexedDB.open(DB_NAME, 1);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(STORE)) db.createObjectStore(STORE);
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error || new Error("打开文稿库失败"));
  });
}

async function idbGet(key) {
  if (typeof indexedDB === "undefined") return null;
  try {
    const db = await openDb();
    return await new Promise((resolve, reject) => {
      const tx = db.transaction(STORE, "readonly");
      const req = tx.objectStore(STORE).get(key);
      req.onsuccess = () => resolve(req.result ?? null);
      req.onerror = () => reject(req.error);
    });
  } catch {
    return null;
  }
}

async function idbPut(key, value) {
  const db = await openDb();
  await new Promise((resolve, reject) => {
    const tx = db.transaction(STORE, "readwrite");
    tx.objectStore(STORE).put(value, key);
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
  });
}

async function idbDelete(...keys) {
  if (typeof indexedDB === "undefined") return;
  try {
    const db = await openDb();
    await new Promise((resolve, reject) => {
      const tx = db.transaction(STORE, "readwrite");
      const store = tx.objectStore(STORE);
      for (const key of keys) store.delete(key);
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });
  } catch {
    /* ignore */
  }
}

let cachedRootHandle = null;

export async function getSavedHandle() {
  if (cachedRootHandle) return cachedRootHandle;
  const handle = await idbGet(ROOT_KEY);
  if (handle) cachedRootHandle = handle;
  return handle;
}

export async function setSavedHandle(handle) {
  cachedRootHandle = handle || null;
  await idbPut(ROOT_KEY, handle);
  await idbDelete(PATH_KEY);
}

export async function getSavedLibraryPath() {
  const raw = await idbGet(PATH_KEY);
  const path = String(raw || "").trim();
  return path || "";
}

export async function clearSavedHandle() {
  cachedRootHandle = null;
  await idbDelete(ROOT_KEY, PATH_KEY);
}

export async function ensurePermission(handle, { request = false } = {}) {
  if (!handle) return false;
  const opts = { mode: "readwrite" };
  try {
    if (typeof handle.queryPermission === "function") {
      const q = await handle.queryPermission(opts);
      if (q === "granted") return true;
      const qRead = await handle.queryPermission({ mode: "read" });
      if (qRead === "granted") return true;
    }
    // Test if handle is directly accessible in current memory session without prompt
    if (typeof handle.keys === "function") {
      try {
        const iter = handle.keys();
        await iter.next();
        return true;
      } catch {
        /* not accessible */
      }
    }
    if (request && typeof handle.requestPermission === "function") {
      try {
        const res = await handle.requestPermission(opts);
        if (res === "granted") return true;
      } catch {
        /* requestPermission might fail in extension sidepanel */
      }
      try {
        const resRead = await handle.requestPermission({ mode: "read" });
        if (resRead === "granted") return true;
      } catch {
        /* ignore */
      }
    }
  } catch {
    return false;
  }
  return false;
}

function missingLibraryError() {
  return "还没有选择文稿文件夹。到设置里选一个目录，或填绝对路径。";
}

function missingCacheError() {
  return "无法使用字幕缓存目录 ~/.cache/pagelens-docs。需要已安装 Native Host。";
}

export async function ensureTranscriptCache() {
  const ensured = await nativeFs({ action: "ensureDir", path: TRANSCRIPT_CACHE_PATH });
  if (ensured.ok && ensured.kind === "directory") {
    return { granted: true, path: ensured.path, name: ensured.name || "pagelens-docs" };
  }
  const wrote = await nativeFs({ action: "writeText", root: TRANSCRIPT_CACHE_PATH, rel: ".keep", text: "" });
  if (!wrote.ok) return { granted: false, error: wrote.error || ensured.error || missingCacheError() };
  const stat = await nativeFs({ action: "stat", path: TRANSCRIPT_CACHE_PATH });
  if (stat.ok && stat.kind === "directory") {
    return { granted: true, path: stat.path, name: stat.name || "pagelens-docs" };
  }
  return { granted: false, error: stat.error || missingCacheError() };
}

export async function libraryStatus({ request = false } = {}) {
  const root = await getLibraryRoot({ request });
  if (!root) return { ok: true, configured: false, granted: false, name: "", mode: "", path: "" };
  return {
    ok: true,
    configured: true,
    granted: root.granted,
    mode: root.mode || "picker",
    name: root.name || "",
    path: root.mode === "path" ? root.path || "" : "",
    permission: root.granted ? "granted" : "prompt",
    error: root.error || "",
  };
}

export async function pickLibraryFolder() {
  if (typeof window === "undefined" || typeof window.showDirectoryPicker !== "function") {
    throw new Error("当前 Chrome 不支持选择文件夹。需要较新的 Chrome，并在侧栏里点选。");
  }
  const oldHandle = await getSavedHandle();
  const options = {
    id: "pagelens-library",
    mode: "readwrite",
  };
  if (oldHandle) {
    options.startIn = oldHandle;
  } else {
    options.startIn = "documents";
  }
  let handle;
  try {
    handle = await window.showDirectoryPicker(options);
  } catch (err) {
    if (options.startIn !== "documents") {
      handle = await window.showDirectoryPicker({ id: "pagelens-library", mode: "readwrite", startIn: "documents" });
    } else {
      throw err;
    }
  }
  await setSavedHandle(handle);
  return { ok: true, mode: "picker", name: handle.name, granted: true };
}

export async function setLibraryPath(raw) {
  const res = await nativeFs({ action: "stat", path: String(raw || "") });
  if (!res.ok) throw new Error(res.error || "无法访问路径。填绝对路径需要已安装 Native Host。");
  if (res.kind !== "directory") throw new Error("必须是目录。");
  await idbPut(PATH_KEY, res.path);
  await idbDelete(ROOT_KEY);
  return {
    ok: true,
    configured: true,
    granted: true,
    mode: "path",
    path: res.path,
    name: res.name || pathBasename(res.path),
  };
}

export async function getLibraryRoot({ request = false } = {}) {
  const savedPath = await getSavedLibraryPath();
  if (savedPath) {
    const stat = await nativeFs({ action: "stat", path: savedPath });
    if (!stat.ok || stat.kind !== "directory") {
      return {
        mode: "path",
        path: savedPath,
        name: pathBasename(savedPath),
        granted: false,
        error: stat.error || "路径不可用。填绝对路径需要已安装 Native Host。",
      };
    }
    return {
      mode: "path",
      path: stat.path || savedPath,
      name: stat.name || pathBasename(savedPath),
      granted: true,
    };
  }
  const handle = await getSavedHandle();
  if (!handle) return null;
  const granted = await ensurePermission(handle, { request });
  if (!granted) return { mode: "picker", handle, granted: false, name: handle.name || "" };
  return { mode: "picker", handle, granted: true, name: handle.name || "" };
}

async function walkDir(root, dirParts, create) {
  let dir = root;
  for (const part of dirParts) {
    dir = await dir.getDirectoryHandle(part, { create: Boolean(create) });
  }
  return dir;
}

export async function writeSessionNote(session, { request = false } = {}) {
  const rel = sessionNoteRelPath(session);
  const written = await writeLibraryText(rel, sessionToObsidianMarkdown(session), { request });
  return { ...written, path: rel };
}

export async function writeSessionNotes(sessions, { request = false } = {}) {
  const files = [];
  for (const session of sessions || []) {
    files.push(await writeSessionNote(session, { request }));
  }
  return { ok: true, count: files.length, folder: "PageLens/sessions", files };
}

function requireLibraryRoot(root) {
  if (!root) throw new Error(missingLibraryError());
  if (!root.granted) {
    throw new Error(root.mode === "path"
      ? (root.error || "文稿路径不可用。确认已安装 Native Host，并到设置重新填路径。")
      : "文稿文件夹未授权。到设置点「重新授权」。");
  }
  return root;
}

/** 旧宿主的 writeText 会忽略未知字段。只有 ping 明确声明该能力时，才发送仅新建写入。 */
export function nativeHostSupportsFsCreateOnly(ping) {
  return ping?.ok === true && ping?.capabilities?.fsCreateOnly === true;
}

const CREATE_ONLY_HOST_ERROR = "当前 Native Host 不支持仅新建写入，已拒绝，避免覆盖已有文稿。请更新本机 Native Host 后重试。";
let fsCreateOnlyReady = false;

async function assertFsCreateOnlyHost() {
  if (fsCreateOnlyReady) return;
  const ping = await pingNativeHost();
  if (!nativeHostSupportsFsCreateOnly(ping)) throw new Error(CREATE_ONLY_HOST_ERROR);
  fsCreateOnlyReady = true;
}

async function writeNativeText(rootPath, rel, text, { createOnly = false } = {}) {
  const parts = splitRelPath(rel);
  const name = parts[parts.length - 1];
  if (!TEXT_EXT.has(extOf(name))) {
    throw new Error(`只能写入 ${[...TEXT_EXT].join("、")} 文件。`);
  }
  const body = String(text ?? "");
  if (body.length > MAX_TEXT) throw new Error(`文件太大（>${MAX_TEXT} 字）。`);
  if (createOnly) await assertFsCreateOnlyHost();
  const res = await nativeFs({
    action: "writeText",
    root: rootPath,
    rel: parts.join("/"),
    text: body,
    createOnly: createOnly === true,
  });
  if (!res.ok) throw new Error(res.error || "写入失败。");
  return { ok: true, path: parts.join("/"), bytes: body.length };
}

async function readNativeText(rootPath, rel) {
  const parts = splitRelPath(rel);
  const res = await nativeFs({ action: "readText", root: rootPath, rel: parts.join("/") });
  if (!res.ok) throw new Error(res.error || "读取失败。");
  return { ok: true, path: parts.join("/"), text: res.text || "", bytes: res.bytes || 0 };
}

export async function writeCacheText(rel, text) {
  const root = await ensureTranscriptCache();
  if (!root.granted) throw new Error(root.error || missingCacheError());
  return writeNativeText(root.path, rel, text);
}

export async function readCacheText(rel) {
  const root = await ensureTranscriptCache();
  if (!root.granted) throw new Error(root.error || missingCacheError());
  return readNativeText(root.path, rel);
}

const LIBRARY_EXISTS = "文稿已存在，未覆盖。";

/** 模型参数里的同名标志无效。只有信任边界调用 authorizeLibraryOverwrite 才能覆盖。 */
export const libraryOverwriteAuth = Symbol("pagelens.libraryOverwrite");

export function authorizeLibraryOverwrite(args) {
  if (args && typeof args === "object") args[libraryOverwriteAuth] = true;
}

export function libraryWriteCreateOnly(args) {
  return args?.[libraryOverwriteAuth] !== true;
}

function libraryCreateLock(dir, name, fn) {
  const locks = globalThis.navigator?.locks;
  if (typeof locks?.request !== "function") return fn();
  return locks.request(`pagelens-library-create:${String(dir?.name || "dir")}/${name}`, fn);
}

async function directoryFileExists(dir, name) {
  try {
    await dir.getFileHandle(name);
    return true;
  } catch (err) {
    if (err?.name === "NotFoundError") return false;
    throw err;
  }
}

/** 先写入临时文件，再用不会覆盖目标的 move 换成正式名字。move 不可用时，提交前再次确认目标仍是空文件。 */
export async function writeNewDirectoryFile(dir, name, body) {
  return libraryCreateLock(dir, name, () => writeNewDirectoryFileUnlocked(dir, name, body));
}

async function writeNewDirectoryFileUnlocked(dir, name, body) {
  if (await directoryFileExists(dir, name)) throw new Error(LIBRARY_EXISTS);
  const tempName = `.pagelens-new-${globalThis.crypto?.randomUUID?.() || Math.random().toString(36).slice(2)}.md`;
  const temp = await dir.getFileHandle(tempName, { create: true });
  const staging = await temp.createWritable();
  await staging.write(body);
  await staging.close();
  if (typeof temp.move === "function") {
    try {
      await temp.move(name);
      return;
    } catch (err) {
      let existsNow;
      try {
        existsNow = await directoryFileExists(dir, name);
      } catch (probeErr) {
        await dir.removeEntry?.(tempName).catch(() => {});
        throw probeErr;
      }
      await dir.removeEntry?.(tempName).catch(() => {});
      if (existsNow) throw new Error(LIBRARY_EXISTS);
      const moveUnsupported = err?.name === "InvalidModificationError"
        || err?.name === "NoModificationAllowedError"
        || err?.name === "TypeError";
      if (!moveUnsupported) throw err;
    }
  } else {
    await dir.removeEntry?.(tempName).catch(() => {});
  }
  if (await directoryFileExists(dir, name)) throw new Error(LIBRARY_EXISTS);
  const handle = await dir.getFileHandle(name, { create: true });
  const snapshot = await handle.getFile();
  if (snapshot.size > 0) throw new Error(LIBRARY_EXISTS);
  const writable = await handle.createWritable();
  let committed = false;
  try {
    const raced = await handle.getFile();
    if (raced.size > 0) throw new Error(LIBRARY_EXISTS);
    await writable.write(body);
    const beforeCommit = await handle.getFile();
    if (beforeCommit.size > 0) throw new Error(LIBRARY_EXISTS);
    await writable.close();
    committed = true;
  } finally {
    if (!committed) {
      await writable.abort?.().catch(() => {});
      try {
        const leftover = await handle.getFile();
        if (!leftover.size) await dir.removeEntry?.(name);
      } catch {
        /* 目标已有内容时保留，不能删掉别人刚写下的笔记。 */
      }
    }
  }
}

export async function writeLibraryText(rel, text, { request = false, createOnly = false } = {}) {
  const root = requireLibraryRoot(await getLibraryRoot({ request }));
  const parts = splitRelPath(rel);
  const name = parts[parts.length - 1];
  if (!TEXT_EXT.has(extOf(name))) {
    throw new Error(`只能写入 ${[...TEXT_EXT].join("、")} 文件。`);
  }
  const body = String(text ?? "");
  if (body.length > MAX_TEXT) throw new Error(`文件太大（>${MAX_TEXT} 字）。`);
  if (root.mode === "path") {
    return writeNativeText(root.path, parts.join("/"), body, { createOnly });
  }
  const dir = await walkDir(root.handle, parts.slice(0, -1), true);
  if (createOnly) {
    await writeNewDirectoryFile(dir, name, body);
    return { ok: true, path: parts.join("/"), bytes: body.length };
  }
  const file = await dir.getFileHandle(name, { create: true });
  const writable = await file.createWritable();
  await writable.write(body);
  await writable.close();
  return { ok: true, path: parts.join("/"), bytes: body.length };
}

export async function readLibraryText(rel, { request = false } = {}) {
  const root = requireLibraryRoot(await getLibraryRoot({ request }));
  const parts = splitRelPath(rel);
  const name = parts[parts.length - 1];
  if (root.mode === "path") {
    const res = await nativeFs({ action: "readText", root: root.path, rel: parts.join("/") });
    if (!res.ok) throw new Error(res.error || "读取文稿失败。");
    return { ok: true, path: parts.join("/"), text: res.text || "", bytes: res.bytes || 0 };
  }
  const dir = await walkDir(root.handle, parts.slice(0, -1), false);
  const file = await dir.getFileHandle(name, { create: false });
  const blob = await file.getFile();
  const body = await blob.text();
  return { ok: true, path: parts.join("/"), text: body, bytes: body.length };
}

function statMeansMissing(res) {
  return res?.code === "ENOENT" || /不存在/.test(String(res?.error || ""));
}

/** 目标是文件或目录时返回 true，确认不存在时返回 false。探测失败抛错，不能当成不存在。 */
export async function libraryFileExists(rel) {
  const root = await getLibraryRoot({ request: false });
  if (!root?.granted) throw new Error(root?.error || "无法确认文稿是否已存在。");
  const parts = splitRelPath(rel);
  if (root.mode === "path") {
    const separator = root.path.includes("\\") ? "\\" : "/";
    const fullPath = [root.path.replace(/[/\\]+$/, ""), ...parts].join(separator);
    const res = await nativeFs({ action: "stat", path: fullPath });
    if (res?.ok && (res.kind === "file" || res.kind === "directory")) return true;
    if (!res?.ok && statMeansMissing(res)) return false;
    throw new Error(res?.error || "无法确认文稿是否已存在。");
  }
  if (root.mode !== "picker") throw new Error("无法确认文稿是否已存在。");
  const name = parts[parts.length - 1];
  try {
    const dir = await walkDir(root.handle, parts.slice(0, -1), false);
    await dir.getFileHandle(name, { create: false });
    return true;
  } catch (err) {
    if (err?.name === "NotFoundError") return false;
    throw new Error("无法确认文稿是否已存在。");
  }
}

export async function deleteLibraryFile(rel, { request = false } = {}) {
  const root = requireLibraryRoot(await getLibraryRoot({ request }));
  const parts = splitRelPath(rel);
  const name = parts[parts.length - 1];
  if (root.mode === "path") {
    const res = await nativeFs({ action: "deleteFile", root: root.path, rel: parts.join("/") });
    if (!res.ok) throw new Error(res.error || "删除文稿失败。");
    return { ok: true, path: parts.join("/") };
  }
  const dir = await walkDir(root.handle, parts.slice(0, -1), false);
  if (dir && typeof dir.removeEntry === "function") {
    await dir.removeEntry(name, { recursive: false });
    return { ok: true, path: parts.join("/") };
  }
  return { ok: false, error: "无法删除文稿" };
}

export async function listLibrary(rel = "", { request = false } = {}) {
  const root = requireLibraryRoot(await getLibraryRoot({ request }));
  const parts = String(rel || "").trim() ? splitRelPath(rel) : [];
  if (root.mode === "path") {
    const res = await nativeFs({ action: "readdir", root: root.path, rel: parts.join("/") });
    if (!res.ok) throw new Error(res.error || "列出文稿失败。");
    return {
      ok: true,
      folder: root.name,
      path: parts.join("/"),
      count: res.count || (res.entries || []).length,
      entries: (res.entries || []).slice(0, 200),
    };
  }
  const dir = await walkDir(root.handle, parts, false);
  const entries = [];
  if (typeof dir.entries === "function") {
    for await (const [name, handle] of dir.entries()) {
      entries.push({
        name,
        path: [...parts, name].join("/"),
        kind: handle.kind || (typeof handle.getFile === "function" ? "file" : "directory"),
      });
    }
  } else if (typeof dir.values === "function") {
    for await (const handle of dir.values()) {
      entries.push({
        name: handle.name,
        path: [...parts, handle.name].join("/"),
        kind: handle.kind,
      });
    }
  }
  entries.sort((a, b) => {
    if (a.kind !== b.kind) return a.kind === "directory" ? -1 : 1;
    return a.name.localeCompare(b.name);
  });
  return {
    ok: true,
    folder: root.name,
    path: parts.join("/"),
    count: entries.length,
    entries: entries.slice(0, 200),
  };
}

const lastSync = new Map();

function normalizeCues(doc) {
  if (Array.isArray(doc.cues) && doc.cues.length) return doc.cues;
  if (doc.text) return parseTimedText(doc.text);
  return [];
}

const REUSABLE_DOC_SOURCES = new Set(["asr-full", "asr", "subtitles", "subtitles-full"]);

export async function readVideoDocFiles(readText, folder) {
  const vtt = await readText(`${folder}/original.vtt`);
  const cues = parseVtt(vtt.text);
  if (!cues.length) return null;
  const formatted = formatTranscript(cues);
  const meta = await readText(`${folder}/meta.json`).then((r) => JSON.parse(r.text)).catch(() => ({}));
  if (meta.audioOnly !== true && !REUSABLE_DOC_SOURCES.has(meta.source)) return null;
  return { status: "ready", ...formatted, source: meta.source || "unknown", complete: meta.complete === true, duration: meta.duration };
}

export async function writeVideoDoc(doc, { required = false } = {}) {
  const root = await ensureTranscriptCache();
  if (!root.granted) {
    return required
      ? { ok: false, error: root.error || missingCacheError() }
      : { ok: true, skipped: true };
  }
  const identity = doc.identity || videoIdentity(doc.url || "");
  const folder = folderNameFor(identity);
  if (!doc.complete) {
    const prior = await readCacheText(`${folder}/meta.json`).then((r) => JSON.parse(r.text)).catch(() => ({}));
    if (prior.complete) return { ok: true, skipped: true, folder, cache: root.path };
  }
  const cues = normalizeCues(doc);
  if (!cues.length) return { ok: false, error: "没有可写入的字幕。" };

  let zhCues = Array.isArray(doc.zhCues) ? doc.zhCues : [];
  if (!zhCues.length) {
    try {
      const existing = await readCacheText(`${folder}/zh.vtt`);
      zhCues = parseVtt(existing.text);
    } catch {
      zhCues = [];
    }
  }
  const merged = mergeZhCues(cues, zhCues);
  const updatedAt = new Date().toISOString();
  const meta = {
    id: identity,
    folder,
    title: doc.title || "",
    url: doc.url || "",
    duration: doc.duration || null,
    source: doc.source || "",
    audioOnly: ["asr-full", "asr", "asr-cache", "interpret"].includes(doc.source),
    complete: doc.complete === true,
    cueCount: cues.length,
    hasZh: merged.some((c) => c.zh),
    updatedAt,
  };
  await writeCacheText(`${folder}/meta.json`, `${JSON.stringify(meta, null, 2)}\n`);
  await writeCacheText(`${folder}/original.vtt`, cuesToVtt(cues, "text"));
  if (merged.some((c) => c.zh)) {
    await writeCacheText(`${folder}/zh.vtt`, cuesToVtt(merged, "zh"));
  }
  await writeCacheText(`${folder}/transcript.md`, cuesToMarkdown({ ...meta, identity }, merged));
  lastSync.set(identity, `${doc.source || ""}:${cues.length}:${(doc.text || "").length}`);
  return {
    ok: true,
    folder,
    cache: root.path,
    files: VIDEO_DOC_FILES.filter((name) => name !== "zh.vtt" || merged.some((c) => c.zh)),
  };
}

export async function readVideoDocFromLibrary(url, { request = false } = {}) {
  const identity = videoIdentity(url);
  if (!identity) return null;
  const folder = folderNameFor(identity);
  try {
    return await readVideoDocFiles(readCacheText, folder);
  } catch {
    try {
      return await readVideoDocFiles((rel) => readLibraryText(rel, { request }), folder);
    } catch {
      return null;
    }
  }
}

export async function syncPackToLibrary(pack, { request = false, required = false } = {}) {
  if (!pack?.url || pack.captionsStatus !== "ready") return { ok: false, skipped: true };
  const identity = videoIdentity(pack.url);
  const sig = `${pack.captionsSource || ""}:${(pack.captionsText || "").length}`;
  if (lastSync.get(identity) === sig) return { ok: true, skipped: true };
  const result = await writeVideoDoc(
    {
      identity,
      url: pack.url,
      title: pack.title || "",
      duration: pack.video?.duration,
      source: pack.captionsSource || "",
      complete: pack.captionsComplete === true,
      cues: pack.captionsCues,
      text: pack.captionsText,
    },
    { required },
  );
  if (result.ok) lastSync.set(identity, sig);
  return result;
}

function bytesToBase64(bytes) {
  const view = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  let binary = "";
  const chunk = 0x8000;
  for (let i = 0; i < view.length; i += chunk) {
    binary += String.fromCharCode(...view.subarray(i, i + chunk));
  }
  return btoa(binary);
}

function base64ToBytes(raw) {
  if (typeof raw !== "string") throw new Error("base64 必须是字符串。");
  const s = raw.trim();
  if (!s) throw new Error("base64 不能为空。");
  if (s.length % 4 !== 0 || !/^[A-Za-z0-9+/]+={0,2}$/.test(s)) throw new Error("base64 不合法。");
  let binary = "";
  try {
    binary = atob(s);
  } catch {
    throw new Error("base64 不合法。");
  }
  if (!binary.length) throw new Error("图片为空。");
  const out = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) out[i] = binary.charCodeAt(i) & 0xff;
  return out;
}

async function imageBytesOf(input) {
  if (input == null) throw new Error("缺少图片数据。");
  if (typeof Blob !== "undefined" && input instanceof Blob) {
    return new Uint8Array(await input.arrayBuffer());
  }
  if (input instanceof ArrayBuffer) return new Uint8Array(input);
  if (ArrayBuffer.isView(input)) return new Uint8Array(input.buffer, input.byteOffset, input.byteLength);
  if (typeof input === "object" && typeof input.base64 === "string") return base64ToBytes(input.base64);
  if (typeof input?.arrayBuffer === "function") return new Uint8Array(await input.arrayBuffer());
  throw new Error("不支持的图片数据。");
}

function magicForImageExt(ext) {
  if (ext === "jpg" || ext === "jpeg") return "jpeg";
  if (ext === "png" || ext === "webp") return ext;
  return "";
}

export async function writeLibraryBytes(rel, blobOrBytes, { request = false } = {}) {
  const root = requireLibraryRoot(await getLibraryRoot({ request }));
  const parts = splitRelPath(rel);
  const name = parts[parts.length - 1];
  const ext = extOf(name);
  if (!IMAGE_FILE_EXT.has(ext)) throw new Error(`只能写入 ${[...IMAGE_FILE_EXT].join("、")} 图片。`);
  const data = await imageBytesOf(blobOrBytes);
  if (data.length === 0 || data.length > MAX_FS_IMAGE_BYTES) {
    throw new Error(data.length === 0 ? "图片为空。" : `图片太大（>${MAX_FS_IMAGE_BYTES} 字节）。`);
  }
  const magic = detectImageMagic(data);
  if (!magic || magic !== magicForImageExt(ext)) throw new Error("图片内容与扩展名不符。");
  const relPath = parts.join("/");
  if (root.mode === "path") {
    const res = await nativeFsWriteBytes({ root: root.path, rel: relPath, base64: bytesToBase64(data) });
    if (!res?.ok) throw new Error(res?.error || "写入失败。");
    return { ok: true, path: relPath, bytes: data.length };
  }
  const dir = await walkDir(root.handle, parts.slice(0, -1), true);
  const file = await dir.getFileHandle(name, { create: true });
  const writable = await file.createWritable();
  await writable.write(data);
  await writable.close();
  return { ok: true, path: relPath, bytes: data.length };
}

function articleSlug(title) {
  const cleaned = String(title || "")
    .replace(/https?:\/\//gi, "")
    .replace(/[<>:"/\\|?*\u0000-\u001f]/g, " ")
    .replace(/[^\p{L}\p{N}._ -]+/gu, " ")
    .trim();
  const slug = Array.from(
    cleaned
      .replace(/[.\s_]+/g, "-")
      .replace(/-+/g, "-")
      .replace(/^-+|-+$/g, ""),
  )
    .slice(0, 56)
    .join("")
    .replace(/[.-]+$/g, "");
  if (!slug || slug === "." || slug === "..") return "article";
  if (/^(con|prn|aux|nul|com[1-9]|lpt[1-9])$/i.test(slug)) return `a-${slug}`;
  return slug;
}

export function articleFolderRelPath({ title, createdAt, id } = {}) {
  const when = new Date(createdAt || Date.now());
  const day = Number.isNaN(when.getTime()) ? new Date().toISOString().slice(0, 10) : when.toISOString().slice(0, 10);
  const short = String(id || "").replace(/[^a-zA-Z0-9]/g, "").slice(0, 8) || "article";
  return `PageLens/articles/${day}-${articleSlug(title)}-${short}`;
}

function yamlQuoted(value) {
  return JSON.stringify(String(value ?? "").replace(/\r\n|\r|\n/g, " "));
}

function articleDocument({ title, url, videoKey, style, createdAt }, body) {
  const created = new Date(createdAt || Date.now());
  const createdIso = Number.isNaN(created.getTime()) ? new Date().toISOString() : created.toISOString();
  return [
    "---",
    `title: ${yamlQuoted(title)}`,
    `source_url: ${yamlQuoted(url)}`,
    `video_key: ${yamlQuoted(videoKey)}`,
    `style: ${yamlQuoted(style)}`,
    `created: ${yamlQuoted(createdIso)}`,
    "tags: [pagelens, video-article]",
    "---",
    "",
    String(body || "").replace(/^\uFEFF/, ""),
  ].join("\n");
}

function indexAssets(assets) {
  const map = new Map();
  if (assets instanceof Map) {
    for (const [key, rec] of assets) {
      const id = String(key ?? rec?.id ?? "");
      if (id) map.set(id, rec || {});
    }
    return map;
  }
  if (Array.isArray(assets)) {
    for (const rec of assets) {
      if (rec && rec.id != null && rec.id !== "") map.set(String(rec.id), rec);
    }
  }
  return map;
}

function extFromMime(mime) {
  const kind = String(mime || "").toLowerCase().split(";")[0].trim();
  if (kind === "image/png") return "png";
  if (kind === "image/jpeg" || kind === "image/jpg") return "jpg";
  return "webp";
}

export function clockLabel(tSec) {
  const s = Math.max(0, Math.floor(Number(tSec) || 0));
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const sec = s % 60;
  if (h > 0) return `${h}:${String(m).padStart(2, "0")}:${String(sec).padStart(2, "0")}`;
  return `${m}:${String(sec).padStart(2, "0")}`;
}

function missingImage(caption, timeLabel) {
  const detail = [String(caption || "").trim(), String(timeLabel || "").trim()].filter(Boolean).join(" · ");
  return `*（配图缺失：${detail || "未命名"}）*`;
}

function assetPayload(rec) {
  if (!rec || typeof rec !== "object") return null;
  if (rec.blob != null) return rec.blob;
  if (rec.bytes != null) return rec.bytes;
  if (typeof rec.base64 === "string") return { base64: rec.base64 };
  return null;
}

function safeAssetFile(id, ext) {
  const name = String(id || "");
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,80}$/.test(name)) return "";
  return `${name}.${ext}`;
}

async function rewriteArticleAssets(markdown, folder, assets, request) {
  const map = indexAssets(assets);
  const src = String(markdown || "");
  const re = /!\[([^\]]*)\]\(asset:([^)\s]+)(?:\s+(?:"([^"]*)"|'([^']*)'|\(([^)]*)\)))?\)/g;
  let out = "";
  let last = 0;
  let assetCount = 0;
  const writtenAssets = [];
  const writtenById = new Map();
  const failed = new Set();
  for (const match of src.matchAll(re)) {
    assetCount += 1;
    const caption = match[1] || "";
    const id = match[2];
    const title = match[3] || match[4] || match[5] || "";
    const rec = map.get(id);
    const timeLabel = title || (rec && Number.isFinite(Number(rec.tSec)) ? clockLabel(rec.tSec) : "");
    out += src.slice(last, match.index);
    last = match.index + match[0].length;
    if (!rec || failed.has(id)) {
      out += missingImage(caption, timeLabel);
      continue;
    }
    try {
      let rel = writtenById.get(id);
      if (!rel) {
        const fileName = safeAssetFile(id, extFromMime(rec.mime));
        const payload = assetPayload(rec);
        if (!fileName || payload == null) throw new Error("无法写入配图。");
        rel = `${folder}/assets/${fileName}`;
        await writeLibraryBytes(rel, payload, { request });
        writtenById.set(id, rel);
        writtenAssets.push(rel);
      }
      const fileName = rel.split("/").pop();
      out += title
        ? `![${caption}](./assets/${fileName} "${title}")`
        : `![${caption}](./assets/${fileName})`;
    } catch {
      failed.add(id);
      out += missingImage(caption, timeLabel);
    }
  }
  out += src.slice(last);
  return { markdown: out, assetCount, writtenAssets };
}

export async function writeVideoArticleToLibrary(article, { request = false } = {}) {
  const spec = article || {};
  const folder = articleFolderRelPath({ title: spec.title, createdAt: spec.createdAt, id: spec.id });
  const rewritten = await rewriteArticleAssets(spec.markdown, folder, spec.assets, request);
  const indexPath = `${folder}/index.md`;
  await writeLibraryText(indexPath, articleDocument({
    title: spec.title,
    url: spec.url,
    videoKey: spec.videoKey,
    style: spec.style,
    createdAt: spec.createdAt,
  }, rewritten.markdown), { request });
  return {
    ok: true,
    folder,
    indexPath,
    assetCount: rewritten.assetCount,
    writtenAssets: rewritten.writtenAssets,
  };
}
