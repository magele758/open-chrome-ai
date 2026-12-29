#!/usr/bin/env node
// Real Chrome canvas round trip. Run with node extension/tools/e2e_canvas_visual_batch.mjs.
// Uses a temporary Chrome profile and loopback fixtures only.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { CdpConnection } from "../../tools/pl-bridge.mjs";

const chromeBin = process.env.CHROME_BIN || (process.platform === "darwin"
  ? "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome"
  : "google-chrome");
const extensionPath = fileURLToPath(new URL("../", import.meta.url));
const profile = await mkdtemp(join(tmpdir(), "pl-canvas-e2e-"));

async function waitFor(check, message) {
  for (let attempt = 0; attempt < 100; attempt++) {
    if (await check()) return;
    await delay(50);
  }
  throw new Error(message);
}

const fixture = createServer((req, res) => {
  const port = fixture.address().port;
  const pages = {
    "/": `
      <canvas id="board" width="360" height="240"></canvas>
      <iframe id="outer" style="left:400px;top:100px;border:4px solid;transform:scale(2);transform-origin:0 0"
        src="http://localhost:${port}/outer"></iframe>
      <script>
        const ctx = board.getContext("2d");
        let dragging = false;
        window.shape = { x: 100, y: 100, trusted: false };
        function paint() {
          ctx.fillStyle = "#fff";
          ctx.fillRect(0, 0, 360, 240);
          ctx.fillStyle = "#b51621";
          ctx.fillRect(shape.x - 7, shape.y - 7, 14, 14);
        }
        paint();
        board.onpointerdown = e => {
          if (Math.abs(e.offsetX - shape.x) > 7 || Math.abs(e.offsetY - shape.y) > 7) return;
          dragging = e.isTrusted;
          board.setPointerCapture(e.pointerId);
        };
        board.onpointerup = e => {
          if (!dragging) return;
          dragging = false;
          Object.assign(shape, { x: e.offsetX, y: e.offsetY, trusted: e.isTrusted });
          paint();
        };
      </script>`,
    "/outer": `<iframe style="left:20px;top:10px;border:2px solid"
       src="http://127.0.0.1:${port}/leaf"></iframe>
       <iframe style="left:20px;top:95px;border:2px solid" src="http://127.0.0.1:${port}/leaf"></iframe>`,
    "/leaf": `
      <button id="safe" style="position:absolute;left:10px;top:10px">Select</button>
      <button id="risk" style="position:absolute;left:58px;top:10px">Delete</button>
      <script>
        for (const button of document.querySelectorAll("button")) {
          button.onclick = e => { document.body.dataset.clicked = e.isTrusted ? button.id : "synthetic"; };
        }
      </script>`,
  };
  res.writeHead(pages[req.url] ? 200 : 404, { "content-type": "text/html; charset=utf-8" });
  res.end(`<!doctype html><style>body{margin:0}iframe{position:absolute;width:150px;height:100px}</style>${pages[req.url] || ""}`);
});

let chrome;
let cdp;
try {
  fixture.listen(0, "127.0.0.1");
  await once(fixture, "listening");
  const url = `http://127.0.0.1:${fixture.address().port}/`;
  chrome = spawn(chromeBin, [
    "--headless=new", "--no-first-run", "--no-default-browser-check", "--window-size=1000,800",
    "--remote-debugging-port=0", "--remote-debugging-pipe", "--enable-unsafe-extension-debugging",
    `--user-data-dir=${profile}`, "about:blank",
  ], { stdio: ["ignore", "ignore", "ignore", "pipe", "pipe"] });
  const extensionId = await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("Extensions.loadUnpacked timed out")), 15000);
    const finish = (fn, value) => { clearTimeout(timer); fn(value); };
    chrome.once("error", (err) => finish(reject, err));
    chrome.once("exit", (code) => finish(reject, new Error(`Chrome exited with code ${code}`)));
    let buffer = "";
    chrome.stdio[4].setEncoding("utf8");
    chrome.stdio[4].on("data", (chunk) => {
      buffer += chunk;
      const messages = buffer.split("\0");
      buffer = messages.pop();
      for (const message of messages) {
        const reply = JSON.parse(message);
        if (reply.id !== 1) continue;
        if (reply.error) finish(reject, new Error(reply.error.message));
        else finish(resolve, reply.result.id);
      }
    });
    chrome.stdio[3].write(`${JSON.stringify({
      id: 1, method: "Extensions.loadUnpacked", params: { path: extensionPath },
    })}\0`);
  });
  const port = Number((await readFile(join(profile, "DevToolsActivePort"), "utf8")).split("\n")[0]);
  cdp = await CdpConnection.connect({ port });
  const { targetId } = await cdp.send("Target.createTarget", {
    url: `chrome-extension://${extensionId}/offscreen/clipboard.html`,
    background: true,
  });
  const { sessionId } = await cdp.send("Target.attachToTarget", { targetId, flatten: true });
  const evaluate = async (expression) => {
    const response = await cdp.send("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true }, sessionId);
    if (response.exceptionDetails) throw new Error(response.exceptionDetails.exception?.description || response.exceptionDetails.text);
    return response.result.value;
  };
  await waitFor(
    () => evaluate(`globalThis.chrome?.runtime?.id === ${JSON.stringify(extensionId)}`).catch(() => false),
    "extension test page did not load",
  );
  const setup = async (fixtureUrl) => {
    const { createAgentTools } = await import(chrome.runtime.getURL("lib/agent/tools.js"));
    const tab = await chrome.tabs.create({ url: fixtureUrl, active: false });
    globalThis.canvasTest = { tabId: tab.id, images: [], allowEmbed: true };
    const tools = createAgentTools({
      getTabId: () => tab.id,
      getWindowId: () => tab.windowId,
      settings: { cdpInput: true },
      setImage: (data) => canvasTest.images.push(data),
      getEgressPolicy: () => ({
        isAllowed: (url) => {
          const host = new URL(url).hostname;
          return host === "127.0.0.1" || (host === "localhost" && canvasTest.allowEmbed);
        },
      }),
    });
    canvasTest.by = Object.fromEntries(tools.map((tool) => [tool.name, tool]));
  };
  await evaluate(`(${setup})(${JSON.stringify(url)})`);
  const run = (name, args) =>
    evaluate(`canvasTest.by[${JSON.stringify(name)}].execute(${JSON.stringify(args)})`);
  const frames = () => evaluate("chrome.webNavigation.getAllFrames({ tabId: canvasTest.tabId })");
  await waitFor(
    async () => (await frames()).filter((frame) => frame.url.endsWith("/leaf")).length === 2,
    "the two nested iframe fixtures did not load",
  );

  const readGridIntersection = async (region) => {
    const bitmap = await createImageBitmap(await (await fetch(canvasTest.images.at(-1))).blob());
    const canvas = new OffscreenCanvas(bitmap.width, bitmap.height);
    const ctx = canvas.getContext("2d");
    ctx.drawImage(bitmap, 0, 0);
    const { width, height } = bitmap;
    bitmap.close();
    const { data } = ctx.getImageData(0, 0, width, height);
    const pixel = (x, y) => data.subarray((y * width + x) * 4, (y * width + x) * 4 + 3);
    const findLine = (length, sample) => {
      const hits = [];
      for (let n = 2; n < length - 2; n++) {
        const [red, green, blue] = sample(n);
        if (red < 239 && green < 247 && blue > 200) hits.push(n);
      }
      if (!hits.length || hits.at(-1) - hits[0] > 3) {
        throw new Error(`expected one visible grid line per axis, got pixels ${hits}`);
      }
      return (hits[0] + hits.at(-1) + 1) / 2;
    };
    return {
      x: region.x + Math.round(findLine(width, (x) => pixel(x, height - 8)) * region.width / width),
      y: region.y + Math.round(findLine(height, (y) => pixel(width - 8, y)) * region.height / height),
    };
  };
  const gridPoint = async (region) => {
    assert.match(await run("screenshot", { grid: true, region, gridStep: 25 }), /已截取视口局部区域/);
    return evaluate(`(${readGridIntersection})(${JSON.stringify(region)})`);
  };
  const from = await gridPoint({ x: 80, y: 80, width: 40, height: 40 });
  const to = await gridPoint({ x: 180, y: 130, width: 40, height: 40 });
  assert.deepEqual(from, { x: 100, y: 100 });
  assert.deepEqual(to, { x: 200, y: 150 });

  const moved = JSON.parse(await run("input_batch", {
    steps: [{ op: "drag", from, to, dragSteps: 3 }],
    captureGrid: true,
  }));
  assert.equal(moved.ok, true, JSON.stringify(moved));
  assert.equal(moved.grid.annotated, true);
  const shape = await evaluate(`chrome.scripting.executeScript({
    target: { tabId: canvasTest.tabId }, world: "MAIN",
    func: () => ({ ...window.shape, fill: [...board.getContext("2d").getImageData(200, 150, 1, 1).data] }),
  }).then(([entry]) => entry.result)`);
  assert.deepEqual(shape, { ...to, trusted: true, fill: [181, 22, 33, 255] });

  const safe = JSON.parse(await run("input_batch", { steps: [{ op: "click", x: 492, y: 172 }] }));
  assert.equal(safe.ok, true, JSON.stringify(safe));
  const risk = JSON.parse(await run("input_batch", { steps: [{ op: "click", x: 592, y: 172 }] }));
  assert.equal(risk.stopReason, "safety_brake", JSON.stringify(risk));
  assert.match(risk.safetyReason, /Delete/);
  await evaluate("canvasTest.allowEmbed = false");
  const denied = JSON.parse(await run("input_batch", { steps: [{ op: "keys", keys: ["Enter"] }] }));
  assert.equal(denied.stopReason, "safety_brake", JSON.stringify(denied));
  assert.match(denied.safetyReason, /localhost/);
  await evaluate(`chrome.scripting.executeScript({
    target: { tabId: canvasTest.tabId },
    func: () => { document.getElementById("outer").style.transform = "rotate(5deg) scale(2)"; },
  })`);
  const rotated = JSON.parse(await run("input_batch", { steps: [{ op: "click", x: 492, y: 172 }] }));
  assert.equal(rotated.stopReason, "safety_brake", JSON.stringify(rotated));
  assert.match(rotated.safetyReason, /旋转/);
  const leafIds = (await frames()).filter((frame) => frame.url.endsWith("/leaf")).map(({ frameId }) => frameId);
  const clicks = await evaluate(`chrome.scripting.executeScript({
    target: { tabId: canvasTest.tabId, frameIds: ${JSON.stringify(leafIds)} },
    func: () => document.body.dataset.clicked || "",
  }).then(entries => entries.map(({ result }) => result).sort())`);
  assert.deepEqual(clicks, ["", "safe"]);
  const missed = JSON.parse(await run("input_batch", { steps: [{ op: "click", x: 8000, y: 8000 }] }));
  assert.equal(missed.stopReason, "safety_brake");

  const edge = { x: moved.grid.viewport.width - 1, y: moved.grid.viewport.height - 1, width: 1, height: 1 };
  assert.match(await run("screenshot", { grid: true, region: edge }), /未按 region/);
  console.log("PASS real Chrome: rendered grid → trusted canvas drag → shape and pixel readback, nested cross-origin frame hit, edge fallback");
} finally {
  cdp?.close();
  fixture.close();
  if (chrome?.pid && chrome.exitCode === null && chrome.signalCode === null) {
    const exited = once(chrome, "exit");
    chrome.kill();
    await exited;
  }
  await rm(profile, { recursive: true, force: true, maxRetries: 8 });
}
