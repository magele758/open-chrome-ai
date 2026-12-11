import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import {
  detectImageMagic,
  IMAGE_FILE_EXT,
  MAX_FS_IMAGE_BYTES,
  TEXT_FILE_EXT,
} from "../lib/fs-path.js";
import { handleFs } from "../../native/pagelens-host.mjs";
import { nativeFsWriteBytes } from "../lib/native-host.js";
import {
  articleFolderRelPath,
  clockLabel,
  readLibraryText,
  readVideoDocFiles,
  setLibraryPath,
  setSavedHandle,
  videoIdentity,
  writeLibraryBytes,
  writeVideoArticleToLibrary,
} from "../lib/library.js";
import { isReusablePageTranscript } from "../lib/captions.js";
import { clipDraftFromMessage } from "../sidepanel/clippings-ui.js";

installRefIndexedDB();

const PNG = Uint8Array.from([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
  0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
]);
const JPEG = Uint8Array.from([
  0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01,
]);
const WEBP = Uint8Array.from([
  0x52, 0x49, 0x46, 0x46, 0x18, 0x00, 0x00, 0x00,
  0x57, 0x45, 0x42, 0x50, 0x56, 0x50, 0x38, 0x20,
  0x0c, 0x00, 0x00, 0x00,
]);

function b64(bytes) {
  return Buffer.from(bytes).toString("base64");
}

assert.deepEqual([...TEXT_FILE_EXT], ["md", "txt", "vtt", "json", "srt", "csv"]);
assert.deepEqual([...IMAGE_FILE_EXT], ["webp", "png", "jpg", "jpeg"]);
assert.equal(MAX_FS_IMAGE_BYTES, 512 * 1024);
assert.equal(detectImageMagic(PNG), "png");
assert.equal(detectImageMagic(PNG.slice(0, 8)), "png");
assert.equal(detectImageMagic(JPEG), "jpeg");
assert.equal(detectImageMagic(JPEG.slice(0, 3)), "jpeg");
assert.equal(detectImageMagic(WEBP), "webp");
assert.equal(detectImageMagic(WEBP.slice(0, 12)), "webp");
assert.equal(detectImageMagic(Buffer.from(PNG)), "png");
assert.equal(detectImageMagic(new Uint8Array()), "");
assert.equal(detectImageMagic(null), "");
assert.equal(detectImageMagic(Uint8Array.from([0x89, 0x50, 0x4e, 0x47])), "");
assert.equal(detectImageMagic(Uint8Array.from([0xff, 0xd8])), "");
assert.equal(detectImageMagic(Uint8Array.from([
  0x52, 0x49, 0x46, 0x46, 0, 0, 0, 0, 0x58, 0x58, 0x58, 0x58,
])), "");
assert.equal(detectImageMagic(new TextEncoder().encode("not an image")), "");

const bv = "BV1xx411c7mD";
assert.equal(videoIdentity(`https://www.bilibili.com/video/${bv}`), `bili:${bv}`);
assert.equal(videoIdentity(`https://www.bilibili.com/video/${bv}?p=1`), `bili:${bv}`);
assert.equal(videoIdentity(`https://www.bilibili.com/video/${bv}?p=1&t=12`), `bili:${bv}`);
assert.equal(videoIdentity(`https://www.bilibili.com/video/${bv}?p=2`), `bili:${bv}:p2`);
assert.equal(videoIdentity(`https://m.bilibili.com/video/${bv}?p=12`), `bili:${bv}:p12`);
assert.equal(videoIdentity(`https://www.bilibili.com/video/${bv}?p=0`), `bili:${bv}`);
assert.equal(videoIdentity(`https://www.bilibili.com/video/${bv}?p=2.5`), `bili:${bv}`);
assert.equal(videoIdentity(`https://www.bilibili.com/video/${bv}?p=abc`), `bili:${bv}`);
assert.equal(videoIdentity("https://www.bilibili.com/video/av170001?p=3"), "bili:av170001:p3");
assert.equal(videoIdentity("https://www.bilibili.com/video/av170001"), "bili:av170001");
assert.equal(videoIdentity("https://www.bilibili.com/video/av170001?p=1"), "bili:av170001");
assert.equal(videoIdentity(`https://b23.tv/${bv}?p=4`), `bili:${bv}:p4`);
assert.equal(videoIdentity(`https://www.b23.tv/${bv}`), `bili:${bv}`);
assert.equal(videoIdentity("https://www.youtube.com/watch?v=dQw4w9wgGcQ&p=2"), "yt:dQw4w9wgGcQ");

const folder = articleFolderRelPath({
  title: "你好 World: 架构/分层?",
  createdAt: "2026-03-15T00:30:00.000Z",
  id: "abcd1234-zzzz",
});
assert.equal(folder, "PageLens/articles/2026-03-15-你好-World-架构-分层-abcd1234");
const longSlug = articleFolderRelPath({
  title: "测".repeat(80),
  createdAt: "2026-01-02T00:00:00.000Z",
  id: "id123456",
}).split("/").pop();
assert.equal(longSlug, `2026-01-02-${"测".repeat(56)}-id123456`);
assert.match(articleFolderRelPath({ title: "con", createdAt: "2026-01-02T00:00:00.000Z", id: "aa" }), /a-con-aa$/);
assert.equal(
  articleFolderRelPath({ title: "", createdAt: "2026-01-02T00:00:00.000Z" }),
  "PageLens/articles/2026-01-02-article-article",
);

const scratch = fs.mkdtempSync(path.join(os.tmpdir(), "pagelens-v2a-"));
const vault = path.join(scratch, "vault");
fs.mkdirSync(vault);
try {
  const rejected = [
    { rel: "../outside.png", base64: b64(PNG) },
    { rel: "foo/../../outside.png", base64: b64(PNG) },
    { rel: "..\\outside.png", base64: b64(PNG) },
    { rel: "/tmp/outside.png", base64: b64(PNG) },
    { rel: "notes/a.md", base64: b64(PNG) },
    { rel: "a.png", base64: "" },
    { rel: "a.png", base64: "****" },
    { rel: "a.png", base64: "abc" },
    { rel: "a.png", base64: 123 },
    { rel: "a.png", base64: null },
    { rel: "a.png", base64: b64(new TextEncoder().encode("this is not an image!!")) },
    { rel: "a.jpg", base64: b64(PNG) },
    { rel: "a.webp", base64: b64(JPEG) },
    { rel: "big.jpg", base64: b64(oversizedJpeg()) },
  ];
  for (const req of rejected) {
    const res = handleFs({ action: "writeBytes", root: vault, ...req });
    assert.equal(res.ok, false, `${req.rel} ${req.base64 === null ? "null" : typeof req.base64} should fail: ${res.error || ""}`);
  }
  assert.equal(fs.existsSync(path.join(scratch, "outside.png")), false);
  assert.equal(fs.existsSync(path.join(vault, "a.png")), false);
  assert.equal(fs.existsSync(path.join(vault, "big.jpg")), false);

  const agent = handleFs({
    scope: "agent",
    action: "writeBytes",
    root: vault,
    rel: "agent.png",
    base64: b64(PNG),
  });
  assert.equal(agent.ok, false);
  assert.match(agent.error, /拦截/);
  assert.equal(fs.existsSync(path.join(vault, "agent.png")), false);
  const agentText = handleFs({ scope: "agent", action: "writeText", root: vault, rel: "a.md", text: "no" });
  assert.equal(agentText.ok, false);

  const textAsImage = handleFs({ action: "writeText", root: vault, rel: "a.png", text: "nope" });
  assert.equal(textAsImage.ok, false);
  assert.match(textAsImage.error, /md|txt|vtt|json|srt|csv/);

  const pngRes = handleFs({ action: "writeBytes", root: vault, rel: "nested/shot.png", base64: b64(PNG) });
  assert.equal(pngRes.ok, true);
  assert.equal(pngRes.op, "fs");
  assert.equal(pngRes.action, "writeBytes");
  assert.equal(pngRes.path, "nested/shot.png");
  assert.equal(pngRes.bytes, PNG.length);
  assert.deepEqual(fs.readFileSync(path.join(vault, "nested/shot.png")), Buffer.from(PNG));

  const jpgRes = handleFs({ action: "writeBytes", root: vault, rel: "shot.jpg", base64: b64(JPEG) });
  assert.equal(jpgRes.ok, true);
  assert.equal(jpgRes.bytes, JPEG.length);
  const jpegExt = handleFs({ action: "writeBytes", root: vault, rel: "shot.jpeg", base64: b64(JPEG) });
  assert.equal(jpegExt.ok, true);
  const webpRes = handleFs({ action: "writeBytes", root: vault, rel: "shot.webp", base64: b64(WEBP) });
  assert.equal(webpRes.ok, true);
  assert.deepEqual(fs.readFileSync(path.join(vault, "shot.webp")), Buffer.from(WEBP));

  const exact = exactJpeg();
  const exactRes = handleFs({ action: "writeBytes", root: vault, rel: "exact.jpg", base64: b64(exact) });
  assert.equal(exactRes.ok, true);
  assert.equal(exactRes.bytes, MAX_FS_IMAGE_BYTES);

  const kept = handleFs({ action: "writeText", root: vault, rel: "keep.md", text: "# still text" });
  assert.equal(kept.ok, true);
  assert.equal(fs.readFileSync(path.join(vault, "keep.md"), "utf8"), "# still text");

  const rootHandle = memoryDir("vault");
  await setSavedHandle(rootHandle);
  const pngCopy = PNG.slice();
  const bytesWrite = await writeLibraryBytes("frames/direct.png", pngCopy);
  assert.equal(bytesWrite.ok, true);
  assert.equal(bytesWrite.path, "frames/direct.png");
  assert.equal(bytesWrite.bytes, PNG.length);
  assert.deepEqual(findFile(rootHandle, "direct.png").bytes(), PNG);
  const fromBuffer = await writeLibraryBytes("frames/buf.png", PNG.buffer.slice(PNG.byteOffset, PNG.byteOffset + PNG.byteLength));
  assert.equal(fromBuffer.bytes, PNG.length);
  const fromB64 = await writeLibraryBytes("frames/b64.jpg", { base64: b64(JPEG) });
  assert.equal(fromB64.path, "frames/b64.jpg");
  assert.deepEqual(findFile(rootHandle, "b64.jpg").bytes(), JPEG);

  await assert.rejects(() => writeLibraryBytes("notes/a.md", PNG), /图片/);
  await assert.rejects(() => writeLibraryBytes("../secret.png", PNG), /路径/);
  await assert.rejects(() => writeLibraryBytes("frames/bad.png", new TextEncoder().encode("nope")), /不符/);
  await assert.rejects(() => writeLibraryBytes("frames/big.jpg", oversizedJpeg()), /太大/);

  const pickerAssets = new Map([
    ["shotA", { id: "shotA", bytes: WEBP, mime: "image/webp", tSec: 83, caption: "架构" }],
    ["shotB", { id: "shotB", blob: new Blob([PNG], { type: "image/png" }), mime: "image/png" }],
    ["bad", { id: "bad", bytes: new TextEncoder().encode("nope"), mime: "image/png" }],
  ]);
  const markdown = [
    "# 标题",
    "",
    '![架构分层](asset:shotA "1:23")',
    "正文",
    "![封面](asset:shotB)",
    '![坏图](asset:bad "0:02")',
    '![没有](asset:missing "0:09")',
  ].join("\n");
  const picker = await writeVideoArticleToLibrary({
    title: "你好 World",
    url: `https://www.bilibili.com/video/${bv}?p=2`,
    videoKey: `bili:${bv}:p2`,
    style: "笔记",
    markdown,
    assets: pickerAssets,
    createdAt: "2026-03-15T00:30:00.000Z",
    id: "abcd1234",
  });
  const pickerFolder = "PageLens/articles/2026-03-15-你好-World-abcd1234";
  assert.equal(picker.ok, true);
  assert.equal(picker.folder, pickerFolder);
  assert.equal(picker.indexPath, `${pickerFolder}/index.md`);
  assert.equal(picker.assetCount, 4);
  assert.deepEqual(picker.writtenAssets, [
    `${pickerFolder}/assets/shotA.webp`,
    `${pickerFolder}/assets/shotB.png`,
  ]);
  assert.deepEqual(findFile(rootHandle, "shotA.webp").bytes(), WEBP);
  assert.deepEqual(findFile(rootHandle, "shotB.png").bytes(), PNG);
  assert.equal(findFile(rootHandle, "bad.png"), null);
  const pickerText = (await readLibraryText(picker.indexPath)).text;
  assert.match(pickerText, /^---\n/);
  assert.match(pickerText, /title: "你好 World"/);
  assert.match(pickerText, new RegExp(`source_url: "https://www\\.bilibili\\.com/video/${bv}\\?p=2"`));
  assert.match(pickerText, new RegExp(`video_key: "bili:${bv}:p2"`));
  assert.match(pickerText, /style: "笔记"/);
  assert.match(pickerText, /created: "2026-03-15T00:30:00\.000Z"/);
  assert.match(pickerText, /tags: \[pagelens, video-article\]/);
  assert.match(pickerText, /!\[架构分层\]\(\.\/assets\/shotA\.webp "1:23"\)/);
  assert.match(pickerText, /!\[封面\]\(\.\/assets\/shotB\.png\)/);
  assert.match(pickerText, /配图缺失：坏图 · 0:02/);
  assert.match(pickerText, /配图缺失：没有 · 0:09/);
  assert.equal(pickerText.includes("asset:"), false);

  const seen = [];
  globalThis.chrome = {
    runtime: {
      id: "abcdefghijklmnopqrstuvwxyzabcdef",
      sendNativeMessage: async (_name, msg) => {
        assert.equal(msg.op, "fs");
        seen.push(msg.action);
        if (msg.action === "writeBytes") assert.equal(typeof msg.base64, "string");
        return handleFs(msg);
      },
    },
  };
  const linked = await setLibraryPath(vault);
  assert.equal(linked.mode, "path");
  const direct = await nativeFsWriteBytes({ root: vault, rel: "via-client.webp", base64: b64(WEBP) });
  assert.equal(direct.ok, true);
  assert.equal(direct.bytes, WEBP.length);
  assert.deepEqual(fs.readFileSync(path.join(vault, "via-client.webp")), Buffer.from(WEBP));

  const pathArticle = await writeVideoArticleToLibrary({
    title: "路径模式",
    url: "https://www.bilibili.com/video/av170001?p=3",
    videoKey: "bili:av170001:p3",
    style: "提纲",
    markdown: [
      '![封面](asset:cover "0:01")',
      "![同一张](asset:cover)",
      '![静帧](asset:still "2:00")',
    ].join("\n"),
    assets: [
      { id: "cover", base64: b64(JPEG), mime: "image/jpeg", tSec: 1 },
      { id: "still", bytes: WEBP, mime: "image/webp" },
    ],
    createdAt: "2026-04-01T03:04:05.000Z",
    id: "path9999",
  });
  const pathFolder = "PageLens/articles/2026-04-01-路径模式-path9999";
  assert.equal(pathArticle.folder, pathFolder);
  assert.equal(pathArticle.assetCount, 3);
  assert.deepEqual(pathArticle.writtenAssets, [
    `${pathFolder}/assets/cover.jpg`,
    `${pathFolder}/assets/still.webp`,
  ]);
  assert.deepEqual(fs.readFileSync(path.join(vault, pathFolder, "assets/cover.jpg")), Buffer.from(JPEG));
  assert.deepEqual(fs.readFileSync(path.join(vault, pathFolder, "assets/still.webp")), Buffer.from(WEBP));
  const pathText = fs.readFileSync(path.join(vault, pathFolder, "index.md"), "utf8");
  assert.match(pathText, /title: "路径模式"/);
  assert.match(pathText, /source_url: "https:\/\/www\.bilibili\.com\/video\/av170001\?p=3"/);
  assert.match(pathText, /video_key: "bili:av170001:p3"/);
  assert.match(pathText, /style: "提纲"/);
  assert.match(pathText, /created: "2026-04-01T03:04:05\.000Z"/);
  assert.match(pathText, /tags: \[pagelens, video-article\]/);
  assert.match(pathText, /!\[封面\]\(\.\/assets\/cover\.jpg "0:01"\)/);
  assert.match(pathText, /!\[同一张\]\(\.\/assets\/cover\.jpg\)/);
  assert.match(pathText, /!\[静帧\]\(\.\/assets\/still\.webp "2:00"\)/);
  assert.equal(pathText.includes("asset:"), false);
  assert.equal(seen.includes("stat"), true);
  assert.equal(seen.includes("writeBytes"), true);
  assert.equal(seen.includes("writeText"), true);

  assert.equal(clockLabel(83), "1:23");
  assert.equal(clockLabel(3665), "1:01:05");
  assert.equal(clockLabel(3600), "1:00:00");
  assert.equal(clockLabel(0), "0:00");

  const quoted = await writeVideoArticleToLibrary({
    title: "引号与时长",
    url: "https://www.youtube.com/watch?v=dQw4w9wgGcQ",
    videoKey: "yt:dQw4w9wgGcQ",
    style: "笔记",
    markdown: [
      "![单引号](asset:quote1 '00:05')",
      "![括号](asset:quote1 (1:02))",
      "![长时](asset:hour1)",
    ].join("\n"),
    assets: [
      { id: "quote1", bytes: WEBP, mime: "image/webp" },
      { id: "hour1", tSec: 3665, mime: "image/webp" },
    ],
    createdAt: "2026-05-01T00:00:00.000Z",
    id: "quote123",
  });
  assert.equal(quoted.assetCount, 3);
  assert.deepEqual(quoted.writtenAssets, [
    "PageLens/articles/2026-05-01-引号与时长-quote123/assets/quote1.webp",
  ]);
  const quotedText = fs.readFileSync(path.join(vault, quoted.indexPath), "utf8");
  assert.match(quotedText, /!\[单引号\]\(\.\/assets\/quote1\.webp "00:05"\)/);
  assert.match(quotedText, /!\[括号\]\(\.\/assets\/quote1\.webp "1:02"\)/);
  assert.match(quotedText, /配图缺失：长时 · 1:01:05/);
  assert.equal(quotedText.includes("asset:"), false);
} finally {
  fs.rmSync(scratch, { recursive: true, force: true });
}

const vtt = "WEBVTT\n\n1\n00:00:01.000 --> 00:00:04.000\n你好字幕\n";
const subtitleDoc = await readVideoDocFiles(async (rel) => ({
  text: rel.endsWith(".vtt")
    ? vtt
    : JSON.stringify({ source: "subtitles", audioOnly: false, complete: true, duration: 12 }),
}), "subs");
assert.equal(subtitleDoc?.source, "subtitles");
assert.equal(subtitleDoc.complete, true);
assert.equal(subtitleDoc.duration, 12);
assert.match(subtitleDoc.text, /你好字幕/);
const fullDoc = await readVideoDocFiles(async (rel) => ({
  text: rel.endsWith(".vtt")
    ? vtt
    : JSON.stringify({ source: "asr-full", audioOnly: true, complete: true, duration: 12 }),
}), "full");
assert.equal(fullDoc?.source, "asr-full");
const rejectedDoc = await readVideoDocFiles(async (rel) => ({
  text: rel.endsWith(".vtt")
    ? vtt
    : JSON.stringify({ source: "youtube", audioOnly: false, complete: true }),
}), "other");
assert.equal(rejectedDoc, null);

assert.equal(isReusablePageTranscript({
  status: "ready",
  text: "完整口播归档",
  source: "dub-archive",
  complete: true,
}), true);
assert.equal(isReusablePageTranscript({
  status: "ready",
  text: "未完成归档",
  source: "dub-archive",
  complete: false,
}), false);

const clip = clipDraftFromMessage({
  text: '见图 ![架构图](asset:v2a_clip1 "1:02")',
  articleMeta: { title: "介绍文档", url: "https://www.youtube.com/watch?v=clip" },
}, { title: "当前标签", url: "https://example.com/tab" });
assert.equal(clip.title, "介绍文档");
assert.equal(clip.url, "https://www.youtube.com/watch?v=clip");
assert.equal(clip.text.includes("asset:v2a_"), false);
assert.match(clip.text, /架构图/);
assert.match(clip.text, /1:02/);

console.log("PASS video-article-export");

function oversizedJpeg() {
  const big = new Uint8Array(MAX_FS_IMAGE_BYTES + 1);
  big[0] = 0xff;
  big[1] = 0xd8;
  big[2] = 0xff;
  return big;
}

function exactJpeg() {
  const exact = new Uint8Array(MAX_FS_IMAGE_BYTES);
  exact[0] = 0xff;
  exact[1] = 0xd8;
  exact[2] = 0xff;
  return exact;
}

function memoryDir(name) {
  const entries = new Map();
  return {
    name,
    kind: "directory",
    entries,
    keys() {
      return [][Symbol.iterator]();
    },
    async getDirectoryHandle(part, opts = {}) {
      const cur = entries.get(part);
      if (cur?.kind === "directory") return cur;
      if (cur) throw new Error(`not a directory: ${part}`);
      if (!opts.create) throw new Error(`missing dir ${part}`);
      const dir = memoryDir(part);
      entries.set(part, dir);
      return dir;
    },
    async getFileHandle(part, opts = {}) {
      const cur = entries.get(part);
      if (cur?.kind === "file") return cur;
      if (cur) throw new Error(`not a file: ${part}`);
      if (!opts.create) throw new Error(`missing file ${part}`);
      const file = memoryFile(part);
      entries.set(part, file);
      return file;
    },
  };
}

function memoryFile(name) {
  let bytes = new Uint8Array();
  return {
    name,
    kind: "file",
    bytes() {
      return bytes;
    },
    async createWritable() {
      const chunks = [];
      return {
        async write(data) {
          chunks.push(data);
        },
        async close() {
          bytes = concatChunks(chunks);
        },
      };
    },
    async getFile() {
      const snapshot = bytes;
      return {
        async text() {
          return new TextDecoder().decode(snapshot);
        },
        async arrayBuffer() {
          return snapshot.buffer.slice(snapshot.byteOffset, snapshot.byteOffset + snapshot.byteLength);
        },
      };
    },
  };
}

function concatChunks(chunks) {
  const parts = chunks.map((chunk) => {
    if (typeof chunk === "string") return new TextEncoder().encode(chunk);
    if (chunk instanceof Uint8Array) return chunk;
    if (chunk instanceof ArrayBuffer) return new Uint8Array(chunk);
    throw new Error("unsupported write chunk");
  });
  const out = new Uint8Array(parts.reduce((sum, part) => sum + part.length, 0));
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.length;
  }
  return out;
}

function findFile(dir, name) {
  for (const [childName, child] of dir.entries) {
    if (child.kind === "file" && childName === name) return child;
    if (child.kind === "directory") {
      const hit = findFile(child, name);
      if (hit) return hit;
    }
  }
  return null;
}

function installRefIndexedDB() {
  const dbs = new Map();
  function request(result, upgrade) {
    const opened = { result, error: null, onsuccess: null, onerror: null, onupgradeneeded: null };
    queueMicrotask(() => {
      if (upgrade) opened.onupgradeneeded?.();
      opened.onsuccess?.();
    });
    return opened;
  }
  globalThis.indexedDB = {
    open(name) {
      const first = !dbs.has(name);
      if (first) dbs.set(name, new Map());
      const data = dbs.get(name);
      const store = () => ({
        get(key) {
          return request(data.has(key) ? data.get(key) : undefined);
        },
        put(value, key) {
          data.set(key, value);
          return request(undefined);
        },
        delete(key) {
          data.delete(key);
          return request(undefined);
        },
      });
      const db = {
        objectStoreNames: { contains: () => !first },
        createObjectStore() {
          return store();
        },
        transaction() {
          const tx = { oncomplete: null, onerror: null, objectStore: () => store() };
          queueMicrotask(() => tx.oncomplete?.());
          return tx;
        },
        close() {},
      };
      return request(db, first);
    },
  };
}
