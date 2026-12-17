import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { JSDOM } from "jsdom";
import { dragMoveDelays, dragMoveEvents, jitterPoint, typeKeyEvents } from "../lib/cdp-input.js";
import { highlightQuote } from "../lib/extract.js";
import { getPageInfo, pageAct } from "../lib/agent/page-fns.js";
import { actOnRef, iframeRect, locateElement, snapshotControls } from "../lib/agent/page-snapshot.js";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const read = (rel) => readFileSync(resolve(root, rel), "utf8");

function stripComments(src) {
  let out = "";
  let i = 0;
  let quote = "";
  while (i < src.length) {
    const c = src[i];
    const n = src[i + 1];
    if (quote) {
      out += c;
      if (c === "\\") {
        out += src[i + 1] || "";
        i += 2;
        continue;
      }
      if (c === quote) quote = "";
      i += 1;
      continue;
    }
    if (c === "'" || c === "\"" || c === "`") {
      quote = c;
      out += c;
      i += 1;
      continue;
    }
    if (c === "/" && n === "/") {
      i += 2;
      while (i < src.length && src[i] !== "\n") i += 1;
      continue;
    }
    if (c === "/" && n === "*") {
      i += 2;
      while (i < src.length && !(src[i] === "*" && src[i + 1] === "/")) i += 1;
      i += 2;
      continue;
    }
    out += c;
    i += 1;
  }
  return out;
}

const commentSample = [
  "const keep = 1; // data-pagelens-player",
  "/* data-pagelens-hl */",
  "const seen = \"data-pagelens-category-search\";",
].join("\n");
const strippedSample = stripComments(commentSample);
assert.equal(strippedSample.includes("data-pagelens-player"), false);
assert.equal(strippedSample.includes("data-pagelens-hl"), false);
assert.equal(strippedSample.includes("data-pagelens-category-search"), true);

// 1. Manifest 资源隔离，权限不被改坏。
{
  const manifest = JSON.parse(read("extension/manifest.json"));
  const wars = manifest.web_accessible_resources;
  assert.ok(Array.isArray(wars));
  const resources = wars.flatMap((entry) => entry.resources || []);
  assert.equal(resources.includes("icons/*"), false);
  assert.equal(resources.some((item) => item.startsWith("icons/")), false);
  assert.equal(resources.includes("skills/*"), false);
  assert.equal(resources.some((item) => String(item).includes("skills/*")), false);
  const seller = wars.find((entry) => (entry.resources || []).includes("skills/tiktok-mx-draft/seller-product-list.mjs"));
  assert.ok(seller, "seller list script stays web accessible");
  assert.deepEqual(seller.resources, ["skills/tiktok-mx-draft/seller-product-list.mjs"]);
  assert.deepEqual(seller.matches, ["https://seller.tiktokshopglobalselling.com/*"]);
  assert.equal(seller.use_dynamic_url, true);
  assert.ok(wars.some((entry) => (entry.resources || []).includes("audiobook-connect.html")));
  const installApi = ["activeTab", "alarms", "clipboardRead", "clipboardWrite", "contextMenus", "debugger", "favicon", "nativeMessaging", "notifications", "offscreen", "pageCapture", "scripting", "search", "sidePanel", "storage", "tabCapture", "tabGroups", "tabs", "tts", "unlimitedStorage", "userScripts", "webNavigation"];
  const optionalApi = ["bookmarks", "cookies", "downloads", "history", "sessions"];
  assert.deepEqual([...manifest.permissions].sort(), [...installApi].sort());
  assert.deepEqual([...(manifest.optional_permissions || [])].sort(), [...optionalApi].sort());
  assert.deepEqual([...(manifest.host_permissions || [])].sort(), ["http://*/*", "https://*/*"]);
  assert.deepEqual([...(manifest.optional_host_permissions || [])].sort(), ["<all_urls>", "file://*/*"]);
}

// 2. 宿主 DOM 不再写品牌属性。tiktok-mx-native.mjs 的 data-pagelens-mx-delist 不在本次扫描范围。
{
  const files = [
    "extension/lib/extract.js",
    "extension/lib/video-pick.js",
    "extension/lib/interpret-video.js",
    "extension/lib/agent/page-fns.js",
    "extension/skills/tiktok-mx-draft/tiktok-mx-editor.mjs",
  ];
  assert.equal(files.some((rel) => rel.includes("/tools/") || rel.endsWith("tiktok-mx-native.mjs")), false);
  const forbidden = ["data-pagelens-player", "data-pagelens-hl", "data-pagelens-category-search"];
  for (const rel of files) {
    const code = stripComments(read(rel));
    for (const name of forbidden) assert.equal(code.includes(name), false, `${rel} still contains ${name}`);
  }
}

const dom = new JSDOM(`<!doctype html><html><head></head><body>
  <p id="quote">独立引用句子用于高亮验证，后面还有别的字。</p>
  <video id="v1" class="html5-main-video" data-pagelens-player="1"></video>
  <video id="v2"></video>
  <label for="mail">邮箱</label><input id="mail" data-r="10,10,200,30">
  <button id="go" data-r="10,100,80,30">登录</button>
  <button id="off" disabled data-r="10,140,80,30">禁用</button>
  <button class="twin" data-r="10,180,80,30">甲</button>
  <button class="twin" data-r="100,180,80,30">乙</button>
  <select id="sel" aria-label="城市" data-r="10,220,160,30">
    <option value="cat">Cat</option>
    <option value="category">Category</option>
    <option value="apple">Red apple</option>
    <option value="pear">Red pear</option>
    <option value="off" disabled>停用</option>
  </select>
  <div id="rolebtn" role="button" data-r="10,270,80,30">角色钮</div>
  <input id="kind" type="text" aria-label="种类" data-r="10,320,120,30">
  <iframe src="https://dup.example/frame" data-r="500,100,120,80"></iframe>
  <iframe src="https://dup.example/frame" data-r="500,220,120,80"></iframe>
</body></html>`, { pretendToBeVisual: true, url: "https://shop.example/item" });
const { window } = dom;
const { document } = window;

const rectOf = (el) => {
  const raw = el.getAttribute?.("data-r");
  if (!raw) return { x: 0, y: 0, width: 0, height: 0, top: 0, left: 0, right: 0, bottom: 0 };
  const [x, y, width, height] = raw.split(",").map(Number);
  return { x, y, width, height, top: y, left: x, right: x + width, bottom: y + height };
};
window.Element.prototype.getBoundingClientRect = function () {
  return rectOf(this);
};
window.Element.prototype.scrollIntoView = function () {};
window.Element.prototype.checkVisibility = function () {
  const rect = this.getBoundingClientRect();
  return rect.width > 0 && rect.height > 0;
};
Object.defineProperty(window.HTMLElement.prototype, "innerText", {
  configurable: true,
  get() { return this.textContent; },
});
window.Range.prototype.getBoundingClientRect = () => ({ x: 0, y: 0, width: 10, height: 10, top: 0, left: 0, right: 10, bottom: 10 });
document.elementFromPoint = (x, y) => {
  const hits = [...document.querySelectorAll("*")].filter((el) => {
    const rect = rectOf(el);
    return rect.width > 0 && x >= rect.left && x < rect.right && y >= rect.top && y < rect.bottom;
  });
  return hits.at(-1) || null;
};
Object.defineProperty(window, "innerWidth", { configurable: true, value: 1000 });
Object.defineProperty(window, "innerHeight", { configurable: true, value: 800 });
Object.assign(globalThis, {
  window,
  document,
  location: window.location,
  NodeFilter: window.NodeFilter,
  HTMLElement: window.HTMLElement,
  HTMLInputElement: window.HTMLInputElement,
  HTMLTextAreaElement: window.HTMLTextAreaElement,
  HTMLSelectElement: window.HTMLSelectElement,
  Element: window.Element,
  Event: window.Event,
  InputEvent: window.InputEvent,
  KeyboardEvent: window.KeyboardEvent,
  MouseEvent: window.MouseEvent,
  getComputedStyle: window.getComputedStyle.bind(window),
  requestAnimationFrame: (fn) => setTimeout(fn, 0),
});

const quote = "独立引用句子用于高亮验证";
const highlights = new Map();
globalThis.Highlight = class Highlight {
  constructor(range) { this.range = range; }
};
globalThis.CSS = {
  highlights: {
    set: (name, value) => highlights.set(name, value),
    delete: (name) => highlights.delete(name),
    has: (name) => highlights.has(name),
  },
};
assert.equal(highlightQuote(quote), true);
assert.equal(highlights.has("pl-quote-hl"), true);
assert.equal(document.querySelector("mark"), null, "CSS Highlight path does not insert mark");
assert.equal(document.body.querySelector("[data-pagelens-hl]"), null);
clearTimeout(globalThis.__plQuoteTimer);

globalThis.Highlight = undefined;
globalThis.CSS = {};
const pending = [];
const realSetTimeout = globalThis.setTimeout;
globalThis.setTimeout = (fn, ms, ...args) => {
  const id = realSetTimeout(fn, ms, ...args);
  pending.push(id);
  return id;
};
const firstMark = (() => {
  assert.equal(highlightQuote(quote), true);
  const mark = document.querySelector("mark");
  assert.ok(mark);
  assert.equal(mark.hasAttribute("data-pagelens-hl"), false);
  return mark;
})();
assert.equal(highlightQuote(quote), true);
assert.equal(firstMark.isConnected, false, "a second highlight removes the previous mark");
const marks = [...document.querySelectorAll("mark")];
assert.equal(marks.length, 1);
assert.equal(marks[0].hasAttribute("data-pagelens-hl"), false);
globalThis.setTimeout = realSetTimeout;
for (const id of pending) clearTimeout(id);

for (const video of document.querySelectorAll("video")) {
  Object.defineProperty(video, "offsetWidth", { configurable: true, value: 320 });
  Object.defineProperty(video, "offsetHeight", { configurable: true, value: 180 });
}
const brandedReads = [];
const origGet = window.Element.prototype.getAttribute;
window.Element.prototype.getAttribute = function (name) {
  if (name === "data-pagelens-player" || name === "data-pagelens-hl" || name === "data-pagelens-category-search") brandedReads.push(name);
  return origGet.call(this, name);
};
const origQuery = document.querySelectorAll.bind(document);
document.querySelectorAll = function (selector) {
  assert.equal(String(selector).includes("data-pagelens-player"), false);
  return origQuery(selector);
};
globalThis.__plSelectedPlayer = document.getElementById("v2");
const info = getPageInfo();
assert.equal(brandedReads.length, 0, "getPageInfo does not read a branded player attribute");
assert.equal(info.video.index, 1, "the selected player wins over the branded main video");
assert.equal(getPageInfo.toString().includes("data-pagelens-player"), false);
document.querySelectorAll = origQuery;

// 3. 输入轨迹、按键和落点。
{
  const linear = dragMoveEvents({ x: 0, y: 0 }, { x: 2, y: 0 }, 8);
  const moved = linear.filter((event) => event.type === "mouseMoved" && event.buttons === 1);
  for (let i = 1; i < moved.length; i += 1) {
    assert.equal(Math.round(moved[i].x) === Math.round(moved[i - 1].x) && Math.round(moved[i].y) === Math.round(moved[i - 1].y), false);
  }
  assert.deepEqual([moved.at(-1).x, moved.at(-1).y], [2, 0]);
  assert.deepEqual([linear.at(-1).x, linear.at(-1).y], [2, 0]);
  const eased = dragMoveEvents({ x: 0, y: 0 }, { x: 2, y: 0 }, { steps: 8, ease: true });
  const easedMoves = eased.filter((event) => event.type === "mouseMoved" && event.buttons === 1);
  for (let i = 1; i < easedMoves.length; i += 1) {
    assert.equal(easedMoves[i].x === easedMoves[i - 1].x && easedMoves[i].y === easedMoves[i - 1].y, false);
  }
  const delays = dragMoveDelays({ x: 0, y: 0 }, { x: 2, y: 0 }, { steps: 8, ease: true });
  assert.equal(delays.length, eased.length);
  assert.deepEqual([eased.at(-1).x, eased.at(-1).y], [2, 0]);
  assert.deepEqual([eased.filter((event) => event.type === "mouseMoved").at(-1).x, eased.filter((event) => event.type === "mouseMoved").at(-1).y], [2, 0]);

  const keys = typeKeyEvents("a B+1\n中");
  const downs = keys.filter((event) => event.type === "keyDown" || event.type === "rawKeyDown");
  assert.deepEqual(downs.map((event) => event.key), ["a", " ", "B", "+", "1", "Enter", "中"]);
  assert.equal(downs.find((event) => event.key === " ").code, "Space");
  assert.ok(keys.some((event) => event.key === "+" && event.type === "keyUp"));
  assert.ok(keys.some((event) => event.key === "Enter" && event.type === "keyUp"));
  assert.ok(keys.some((event) => event.key === "中" && event.type === "keyDown" && event.text === "中"));
  assert.ok(keys.some((event) => event.key === "中" && event.type === "keyUp"));

  const rect = { x: 10, y: 20, w: 50, h: 40 };
  const minX = 12;
  const maxX = 58;
  const minY = 22;
  const maxY = 58;
  for (const random of [() => 0, () => 1, () => 0.5, Math.random]) {
    const point = jitterPoint({ x: 35, y: 40 }, rect, { random });
    assert.ok(point.x >= minX && point.x <= maxX, `x ${point.x}`);
    assert.ok(point.y >= minY && point.y <= maxY, `y ${point.y}`);
  }
  const tiny = jitterPoint({ x: 3, y: 4, tag: "keep" }, { x: 0, y: 0, w: 4, h: 20 }, { random: () => 0 });
  assert.equal(tiny.x, 3);
  assert.equal(tiny.y, 4);
  const smaller = jitterPoint({ x: 1, y: 1 }, { left: 0, top: 0, w: 3, h: 30 }, { random: () => 1 });
  assert.deepEqual([smaller.x, smaller.y], [1, 1]);
}

// 4. 表单语义与快照引用。
{
  let twinClicks = 0;
  for (const el of document.querySelectorAll(".twin")) el.addEventListener("click", () => { twinClicks += 1; });
  const nth = await pageAct("click", { selector: ".twin", nth: 9 });
  assert.equal(nth.ok, false);
  assert.match(nth.error, /超出范围/);
  assert.equal(twinClicks, 0, "an out-of-range nth does not click the last match");

  const blocked = await pageAct("click", { selector: "#off" });
  assert.equal(blocked.ok, false);
  assert.equal(blocked.disabled, true);

  const notEditable = await pageAct("fill", { selector: "#go", value: "x" });
  assert.equal(notEditable.ok, false);
  assert.match(notEditable.error, /不可编辑/);

  const mail = document.getElementById("mail");
  let inputs = 0;
  mail.addEventListener("input", () => { inputs += 1; });
  const filled = await pageAct("fill", { selector: "#mail", value: "hello" });
  assert.equal(inputs, 1);
  assert.equal(filled.verified, true);
  assert.equal(mail.value, "hello");

  const picked = await pageAct("select_option", { selector: "#sel", value: "Cat" });
  assert.equal(picked.ok, true);
  assert.equal(picked.value, "cat", "exact option label wins over a partial label");
  const ambiguous = await pageAct("select_option", { selector: "#sel", value: "Red" });
  assert.equal(ambiguous.ok, false);
  assert.equal(ambiguous.ambiguous, true);
  const disabledOption = await pageAct("select_option", { selector: "#sel", value: "停用" });
  assert.equal(disabledOption.ok, false);
  assert.equal(disabledOption.disabled, true);

  mail.focus();
  let keyTarget = null;
  mail.addEventListener("keydown", (event) => { keyTarget = event.target; });
  const pressed = await pageAct("press", { key: "Enter" });
  assert.equal(pressed.ok, true);
  assert.equal(pressed.focusSource, "activeElement");
  assert.equal(keyTarget, mail);

  const snap = snapshotControls({});
  const login = snap.items.find((item) => item.label === "登录");
  const roleItem = snap.items.find((item) => item.label === "角色钮");
  const kindItem = snap.items.find((item) => item.label === "种类");
  assert.ok(login && roleItem && kindItem);
  const staleGen = await actOnRef("click", { node: login.node, expectedGeneration: snap.generation + 3 });
  assert.equal(staleGen.stale, true);
  assert.equal(locateElement({ node: login.node, expectedGeneration: snap.generation + 3 }).stale, true);

  document.getElementById("rolebtn").setAttribute("role", "link");
  const staleRole = await actOnRef("click", { node: roleItem.node, label: "角色钮" });
  assert.equal(staleRole.stale, true);
  assert.match(staleRole.error, /角色/);
  document.getElementById("kind").setAttribute("type", "email");
  const staleType = await actOnRef("fill", { node: kindItem.node, label: "种类", value: "a@b.c" });
  assert.equal(staleType.stale, true);

  const denied = locateElement({ selector: "#off" });
  assert.equal(denied.ok, false);
  assert.equal(denied.disabled, true);
  const allowed = locateElement({ selector: "#off", allowDisabled: true });
  assert.equal(allowed.ok, true);
  let scrolls = 0;
  const prevScroll = window.Element.prototype.scrollIntoView;
  window.Element.prototype.scrollIntoView = function () { scrolls += 1; };
  const held = locateElement({ selector: "#go", noScroll: true });
  assert.equal(held.ok, true);
  assert.equal(scrolls, 0, "noScroll does not scroll");
  const scrolled = locateElement({ selector: "#go" });
  assert.equal(scrolled.ok, true);
  assert.ok(scrolls >= 1);
  window.Element.prototype.scrollIntoView = prevScroll;

  assert.deepEqual(iframeRect("https://dup.example/frame"), { ambiguous: true, count: 2 });
}

console.log("test_isolation_hygiene ok");
