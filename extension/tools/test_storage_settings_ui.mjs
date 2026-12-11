import { readFileSync } from "node:fs";
import assert from "node:assert/strict";
import { JSDOM } from "jsdom";
import { installMemoryIndexedDB } from "./idb_mem.mjs";
import { idbGet, idbSet } from "../lib/idb-kv.js";
import { bindStorageSettingsUi, formatBytes } from "../sidepanel/storage-settings-ui.js";

installMemoryIndexedDB();
globalThis.chrome = { storage: { local: { async get() { return {}; }, async getBytesInUse() { return 0; } } } };

console.log("formatBytes");
assert.equal(formatBytes(0), "0 B");
assert.equal(formatBytes(-5), "0 B");
assert.equal(formatBytes(NaN), "0 B");
assert.equal(formatBytes(512), "512 B");
assert.equal(formatBytes(1536), "1.5 KB");
assert.equal(formatBytes(128 * 1024 * 1024), "128 MB");
assert.equal(formatBytes(2 * 1024 ** 3), "2 GB");

const html = readFileSync(new URL("../sidepanel/index.html", import.meta.url), "utf8");
const dom = new JSDOM(html);
const { document, Event } = dom.window;
const $ = id => document.getElementById(id);
const settle = async () => { for (let i = 0; i < 30; i += 1) await new Promise(r => setTimeout(r, 0)); };

console.log("markup");
const group = $("settings-group-storage");
assert.ok(group, "storage group exists");
assert.equal(group.parentElement.id, "settings-advanced");
assert.equal(group.previousElementSibling.id, "settings-group-trace");
assert.equal($("settings-state-storage").textContent, "计算中…");
assert.equal($("storage-cleanup-status").getAttribute("role"), "status");
assert.equal(group.querySelectorAll("input, select, textarea").length, 0, "no draft-tracked fields");

const wav = size => new Uint8Array(size);
await idbSet("dub-v2:a", wav(2048));
await idbSet("dub-v2:b", wav(1024));
await idbSet("pl.media.archive.v1", { videoId: "v1", audioBlob: new Blob([wav(4096)]) });
await idbSet("pl.sessions.item.s1", { id: "s1", title: "t" });
await idbSet("misc:x", { a: 1 });

let inspects = 0;
const real = await import("../lib/storage-maintenance.js");
const ui = bindStorageSettingsUi({
  root: document,
  inspect: async () => { inspects += 1; return real.inspectStorageUsage(); },
});
assert.equal(inspects, 0, "no stats before opening");

console.log("lazy refresh on toggle");
group.open = true;
group.dispatchEvent(new Event("toggle"));
await settle();
assert.equal(inspects, 1);
assert.notEqual($("settings-state-storage").textContent, "计算中…");
assert.match($("storage-usage-dub").textContent, /3 KB（2 条）/);
assert.match($("storage-usage-archive").textContent, /4(\.\d)? KB（1 个视频）/);
assert.match($("storage-usage-sessions").textContent, /（1 个）/);
group.dispatchEvent(new Event("toggle"));
await settle();
assert.equal(inspects, 1, "reopening does not recompute");

console.log("refresh button");
$("btn-storage-refresh").click();
await settle();
assert.equal(inspects, 2);

console.log("clear dub cache");
$("btn-storage-clear-dub").click();
assert.ok($("btn-storage-clear-dub").disabled, "disabled while busy");
assert.ok($("btn-storage-prune").disabled);
await settle();
assert.equal(await idbGet("dub-v2:a"), undefined);
assert.ok(await idbGet("pl.media.archive.v1"));
assert.match($("storage-cleanup-status").textContent, /已释放 3 KB/);
assert.match($("storage-usage-dub").textContent, /0 B（0 条）/);
assert.equal($("btn-storage-clear-dub").disabled, false);

console.log("clear archives");
$("btn-storage-clear-archives").click();
await settle();
assert.equal(await idbGet("pl.media.archive.v1"), undefined);
assert.ok(await idbGet("pl.sessions.item.s1"));
assert.match($("storage-cleanup-status").textContent, /已释放/);
assert.match($("storage-usage-archive").textContent, /0 B（0 个视频）/);

console.log("article assets");
await idbSet("pl.v2a.asset.v2a_ui", { id: "v2a_ui", blob: wav(2048) });
$("btn-storage-refresh").click();
await settle();
assert.ok($("storage-usage-article"), "article usage row");
assert.match($("storage-usage-article").textContent, /图文配图：/);
assert.match($("storage-usage-article").textContent, /KB（1 张）/);
assert.ok($("btn-storage-clear-article"), "article clear button");
$("btn-storage-clear-article").click();
await settle();
assert.equal(await idbGet("pl.v2a.asset.v2a_ui"), undefined);
assert.ok(await idbGet("pl.sessions.item.s1"));
assert.match($("storage-usage-article").textContent, /0 B（0 张）/);
assert.match($("storage-cleanup-status").textContent, /已释放/);

console.log("prune");
let pruneCalls = 0;
const doc2 = new JSDOM(html).window.document;
const ui2 = bindStorageSettingsUi({
  root: doc2,
  inspect: async () => ({ totalBytes: 128 * 1024 * 1024, dubCacheBytes: 0, archiveBytes: 0, sessionBytes: 0, otherBytes: 0 }),
  prune: async () => { pruneCalls += 1; return { expiredArchives: 1, prunedArchives: 2, prunedDubKeys: 3, freedBytes: 1024 }; },
});
doc2.getElementById("btn-storage-prune").click();
await settle();
assert.equal(pruneCalls, 1);
assert.equal(doc2.getElementById("settings-state-storage").textContent, "128 MB");
assert.match(doc2.getElementById("storage-cleanup-status").textContent, /过期归档 1、超额归档 2、配音缓存 3 条，已释放 1 KB/);

console.log("failure surfaces");
const failing = new JSDOM(html).window.document;
bindStorageSettingsUi({ root: failing, inspect: async () => ({ totalBytes: 0 }), clearDub: async () => { throw new Error("boom"); } });
failing.getElementById("btn-storage-clear-dub").click();
await settle();
assert.match(failing.getElementById("storage-cleanup-status").textContent, /操作失败：boom/);
assert.equal(failing.getElementById("btn-storage-clear-dub").disabled, false);

assert.ok(ui && ui2);
dom.window.close();
console.log("Passed storage settings UI tests.");
