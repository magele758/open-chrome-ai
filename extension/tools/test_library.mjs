import assert from "node:assert/strict";
import {
  authorizeLibraryOverwrite,
  libraryFileExists,
  libraryWriteCreateOnly,
  nativeHostSupportsFsCreateOnly,
  writeLibraryText,
  videoIdentity,
  folderNameFor,
  splitRelPath,
  extOf,
  formatVttTime,
  cuesToVtt,
  parseVtt,
  parseTimedText,
  cuesToMarkdown,
  mergeZhCues,
  TRANSCRIPT_CACHE_PATH,
} from "../lib/library.js";

assert(videoIdentity("https://www.youtube.com/watch?v=dQw4w9wgGcQ&t=12") === "yt:dQw4w9wgGcQ", "yt");
assert(videoIdentity("https://www.youtube.com/shorts/dQw4w9wgGcQ") === "yt:dQw4w9wgGcQ", "yt shorts");
assert(videoIdentity("https://music.youtube.com/watch?v=dQw4w9wgGcQ") === "yt:dQw4w9wgGcQ", "yt music");
assert(folderNameFor("yt:dQw4w9wgGcQ") === "yt-dQw4w9wgGcQ", "folder " + folderNameFor("yt:dQw4w9wgGcQ"));
assert(TRANSCRIPT_CACHE_PATH === "~/.cache/pagelens-docs", "cache path");
assert(folderNameFor("https://example.com/a/b") === "example.com-a-b" || folderNameFor("https://example.com/a/b").startsWith("example.com"), "http folder");

assert(splitRelPath("yt-x/original.vtt").join("/") === "yt-x/original.vtt", "rel path");
assert(extOf("yt-x/transcript.md") === "md", "ext");

let threw = false;
try {
  splitRelPath("../secret");
} catch {
  threw = true;
}
assert(threw, "reject ..");
threw = false;
try {
  splitRelPath("/tmp/x");
} catch {
  threw = true;
}
assert(threw, "reject absolute");

assert(formatVttTime(1.2) === "00:00:01.200", "vtt 1.2 " + formatVttTime(1.2));
assert(formatVttTime(3661) === "01:01:01.000", "vtt hour");

const cues = [
  { start: 1.2, text: "hello" },
  { start: 4, text: "world" },
];
const vtt = cuesToVtt(cues);
assert(vtt.startsWith("WEBVTT"), "header");
assert(vtt.includes("00:00:01.200 --> 00:00:04.000"), "range " + vtt);
assert(vtt.includes("hello") && vtt.includes("world"), "texts");

const back = parseVtt(vtt);
assert(back.length === 2 && back[0].text === "hello", "parse vtt");
assert(Math.abs(back[0].start - 1.2) < 0.001, "start");

const timed = parseTimedText("[0:01] hello\n[1:02] world\n[1:02:03] later");
assert(timed[0].start === 1 && timed[1].start === 62 && timed[2].start === 3723, JSON.stringify(timed));

const merged = mergeZhCues(cues, [{ start: 1.2, text: "你好" }]);
assert(merged[0].zh === "你好" && merged[1].text === "world" && !merged[1].zh, "merge zh");

const md = cuesToMarkdown({ identity: "yt:x", title: "Demo: 1", url: "https://youtu.be/x" }, merged);
assert(md.includes("title: "), "frontmatter");
assert(md.includes("hello") && md.includes("你好"), "bilingual md");
assert(md.includes("## 0:01") || md.includes("## 0:01"), "heading time");

const forged = { path: "notes/a.md", __libraryOverwrite: true };
assert(libraryWriteCreateOnly(forged) === true, "model overwrite flag is ignored");
authorizeLibraryOverwrite(forged);
assert(libraryWriteCreateOnly(forged) === false, "trusted overwrite auth is honored");
assert(nativeHostSupportsFsCreateOnly({ ok: true, version: "1.4.0" }) === false, "old host ping cannot create only");
assert(nativeHostSupportsFsCreateOnly({ ok: true, capabilities: { fsCreateOnly: true } }) === true, "new host advertises create only");
assert(nativeHostSupportsFsCreateOnly({ ok: false, capabilities: { fsCreateOnly: true } }) === false, "failed ping is not capable");

const pickerCreateOnlyError = {
  message: "目录选择器模式不支持原子仅新建写入，已拒绝，避免覆盖已有文稿。请确认覆盖或改用 Native Host 绝对路径文库。",
};
const hostCreateOnlyError = {
  message: "当前 Native Host 不支持仅新建写入，已拒绝，避免覆盖已有文稿。请更新本机 Native Host 后重试。",
};
const uncertainError = { message: "无法确认文稿是否已存在。" };
const notePath = "notes/a.md";
const noteText = "new note";
const pathRoot = { mode: "path", granted: true, path: "/library/" };
const newHost = { ok: true, capabilities: { fsCreateOnly: true } };
const oldHost = { ok: true, version: "1.4.0" };
const missingStat = { ok: false, code: "ENOENT" };

{
  const calls = [];
  const file = {
    async createWritable() {
      calls.push(["createWritable"]);
      return {
        async write(body) { calls.push(["write", body]); },
        async close() { calls.push(["close"]); },
      };
    },
  };
  const root = {
    mode: "picker",
    granted: true,
    handle: {
      async getDirectoryHandle(name, options) {
        calls.push(["getDirectoryHandle", name, options]);
        return {
          async getFileHandle(filename, fileOptions) {
            calls.push(["getFileHandle", filename, fileOptions]);
            return file;
          },
        };
      },
    },
  };

  await assert.rejects(writeLibraryText(notePath, noteText, { root, createOnly: true }), pickerCreateOnlyError);
  assert.deepEqual(calls, [], "picker create-only must not touch directory or file handles");

  assert.equal(await libraryFileExists(notePath, { root }), true);
  assert.deepEqual(calls.splice(0), [
    ["getDirectoryHandle", "notes", { create: false }],
    ["getFileHandle", "a.md", { create: false }],
  ]);

  assert.deepEqual(await writeLibraryText(notePath, noteText, { root, createOnly: false }), {
    ok: true,
    path: notePath,
    bytes: noteText.length,
  });
  assert.deepEqual(calls, [
    ["getDirectoryHandle", "notes", { create: true }],
    ["getFileHandle", "a.md", { create: true }],
    ["createWritable"],
    ["write", noteText],
    ["close"],
  ]);
}

for (const errorName of ["NotFoundError", "NotAllowedError"]) {
  const root = {
    mode: "picker",
    granted: true,
    handle: {
      async getFileHandle() {
        throw new DOMException("Cannot open note", errorName);
      },
    },
  };
  await assert.rejects(libraryFileExists("a.md", { root }), pickerCreateOnlyError);
}

{
  const calls = [];
  let host = newHost;
  const options = {
    root: pathRoot,
    createOnly: true,
    async ping() {
      calls.push("ping");
      return host;
    },
    async fs(request) {
      calls.push(request);
      return { ok: true };
    },
  };
  assert.deepEqual(await writeLibraryText(notePath, noteText, options), {
    ok: true,
    path: notePath,
    bytes: noteText.length,
  });
  assert.deepEqual(calls.splice(0), ["ping", {
    action: "writeText",
    root: pathRoot.path,
    rel: notePath,
    text: noteText,
    createOnly: true,
  }]);

  host = oldHost;
  await assert.rejects(writeLibraryText(notePath, noteText, options), hostCreateOnlyError);
  assert.deepEqual(calls, ["ping"], "injected ping must be rechecked and an old host must not receive a write");
}

function pathExistsWith(stat, ping = async () => assert.fail("unexpected capability ping")) {
  return libraryFileExists(notePath, {
    root: pathRoot,
    async fs(request) {
      assert.deepEqual(request, { action: "stat", path: "/library/notes/a.md" });
      return stat;
    },
    ping,
  });
}

assert.equal(await pathExistsWith({ ok: true, kind: "file" }), true);
assert.equal(await pathExistsWith({ ok: true, kind: "directory" }), true);
assert.equal(await pathExistsWith(missingStat, async () => newHost), false);
await assert.rejects(pathExistsWith(missingStat, async () => oldHost), hostCreateOnlyError);
await assert.rejects(pathExistsWith({ ok: false, error: "文稿不存在。" }), { message: "文稿不存在。" });
await assert.rejects(pathExistsWith({ ok: false, code: "EACCES", error: "访问被拒绝。" }), { message: "访问被拒绝。" });
await assert.rejects(pathExistsWith({ ok: true, kind: "unknown", code: "ENOENT" }), uncertainError);

await assert.rejects(libraryFileExists(notePath, {
  root: { ...pathRoot, granted: false, error: "文库未授权。" },
  async fs() { assert.fail("ungranted root must not be probed"); },
}), { message: "文库未授权。" });
await assert.rejects(libraryFileExists(notePath, { root: { mode: "unknown", granted: true } }), uncertainError);
await assert.rejects(pathExistsWith(missingStat, async () => { throw new Error("ping failed"); }), { message: "ping failed" });
await assert.rejects(libraryFileExists(notePath, {
  root: pathRoot,
  async fs() { throw new Error("stat failed"); },
}), { message: "stat failed" });

console.log("PASS library");
