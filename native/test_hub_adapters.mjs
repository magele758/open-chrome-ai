#!/usr/bin/env node
/**
 * Comprehensive deterministic unit & contract tests for all 4 External Agent Hub adapters,
 * the default adapter factory, and the opt-in live probe script.
 *
 * Uses strictly in-memory mocks and isolated temporary directories — ZERO real side effects
 * on running Herdr / Orca / Agent Home / OPC OS processes.
 */

import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import crypto from "node:crypto";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import {
  AGENT_HOME_CONTEXT_MAX_BYTES,
  COMPUTER_ALLOWED_ACTIONS,
  EMULATOR_ALLOWED_ACTIONS,
  assertLoopbackEndpoint,
  buildPagelensTemplateFiles,
  classifyReferenceMatches,
  createAgentHomeAdapter,
  createDefaultAdapters,
  createHerdrAdapter,
  createOpcZoomAdapter,
  createOrcaAdapter,
  detectYoloFlags,
  ensurePagelensTemplates,
  mapHerdrStatus,
  unwrapOrcaEnvelope,
} from "./hubs/adapters/index.mjs";
import { runLiveHubProbe } from "./live_hub_probe.mjs";

let passed = 0;
const failures = [];

async function test(name, fn) {
  try {
    await fn();
    passed += 1;
    console.log(`  ok - ${name}`);
  } catch (err) {
    failures.push({ name, err });
    console.error(`  FAIL - ${name}\n    ${err?.stack || err}`);
  }
}

function makeMockPayloadStore(tmpDir) {
  const stored = [];
  return {
    stored,
    async put(data, { mime = "application/octet-stream", ext = "bin" } = {}) {
      const buf = Buffer.isBuffer(data) ? data : Buffer.from(String(data), "utf8");
      const sha256 = crypto.createHash("sha256").update(buf).digest("hex");
      const filePath = path.join(tmpDir, `${sha256.slice(0, 16)}.${ext}`);
      fs.writeFileSync(filePath, buf, { mode: 0o600 });
      const ref = { sha256, bytes: buf.length, mime, path: filePath, createdAt: Date.now() };
      stored.push(ref);
      return ref;
    },
  };
}

function makeFakeFetch(handler) {
  const calls = [];
  const fetchImpl = async (url, init = {}) => {
    calls.push({ url, init });
    const res = await handler(url, init);
    const status = res.status ?? 200;
    const textBody =
      typeof res.body === "string"
        ? res.body
        : res.body !== undefined
          ? JSON.stringify(res.body)
          : "";
    return {
      ok: status >= 200 && status < 300,
      status,
      async text() {
        return textBody;
      },
      async json() {
        return JSON.parse(textBody);
      },
    };
  };
  fetchImpl.calls = calls;
  return fetchImpl;
}

/**
 * In-memory dual-connection `hc connect` JSON-RPC 2.0 server mock.
 */
function createMockHcEnvironment(handlers = {}) {
  const spawns = [];
  const connections = [];

  const spawnImpl = (bin, args, opts) => {
    const stdin = new PassThrough();
    const stdout = new PassThrough();
    const stderr = new PassThrough();
    const child = new EventEmitter();
    child.stdin = stdin;
    child.stdout = stdout;
    child.stderr = stderr;
    child.killed = false;
    child.kill = () => {
      if (child.killed) return;
      child.killed = true;
      child.emit("exit", 0, null);
    };

    const connRecord = {
      bin,
      args,
      opts,
      child,
      requests: [],
      sendNotification(obj) {
        stdout.write(JSON.stringify(obj) + "\n");
      },
    };
    spawns.push({ bin, args });
    connections.push(connRecord);

    let buf = "";
    stdin.on("data", (chunk) => {
      buf += chunk.toString("utf8");
      let idx = buf.indexOf("\n");
      while (idx !== -1) {
        const line = buf.slice(0, idx).trim();
        buf = buf.slice(idx + 1);
        if (line) {
          const req = JSON.parse(line);
          connRecord.requests.push(req);
          Promise.resolve()
            .then(async () => {
              if (req.method === "hello") {
                return { version: "0.9.4", generation: 1 };
              }
              const fn = handlers[req.method];
              if (!fn) {
                throw { code: -32601, message: `Unknown method ${req.method}`, kind: "method_not_found" };
              }
              return await fn(req.params, connRecord);
            })
            .then((result) => {
              stdout.write(JSON.stringify({ jsonrpc: "2.0", id: req.id, result }) + "\n");
            })
            .catch((err) => {
              const rpcErr =
                err && typeof err === "object" && ("code" in err || "kind" in err)
                  ? {
                      code: err.code ?? -32000,
                      message: err.message || "RPC error",
                      data: err.data || (err.kind ? { kind: err.kind, hint: err.hint } : undefined),
                    }
                  : { code: -32000, message: String(err?.message || err) };
              stdout.write(JSON.stringify({ jsonrpc: "2.0", id: req.id, error: rpcErr }) + "\n");
            });
        }
        idx = buf.indexOf("\n");
      }
    });

    return child;
  };

  return { spawnImpl, spawns, connections };
}

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "pagelens-hub-adapters-test-"));

try {
  console.log("1) Agent Home adapter tests");

  await test("loopback endpoint validator accepts valid loopback and rejects non-loopback/userinfo", async () => {
    assert.equal(assertLoopbackEndpoint("http://127.0.0.1:37070/"), "http://127.0.0.1:37070");
    assert.equal(assertLoopbackEndpoint("http://localhost:37070"), "http://localhost:37070");
    assert.equal(assertLoopbackEndpoint("http://[::1]:37070"), "http://[::1]:37070");

    const badUrls = [
      "http://192.168.1.5:37070",
      "http://0.0.0.0:37070",
      "https://evil.example.com",
      "http://127.0.0.1.evil.com:37070",
      "http://127.1:37070",
      "http://user:pass@127.0.0.1:37070",
      "ftp://127.0.0.1:37070",
    ];
    for (const u of badUrls) {
      assert.throws(
        () => assertLoopbackEndpoint(u),
        (err) => err.code === "INVALID_ENDPOINT",
        `Expected INVALID_ENDPOINT for ${u}`,
      );
      const badAdapter = createAgentHomeAdapter({ endpoint: u, fetchImpl: makeFakeFetch(() => ({})) });
      await assert.rejects(
        () => badAdapter.probe(),
        (err) => err.code === "INVALID_ENDPOINT",
        `Expected probe() INVALID_ENDPOINT for ${u}`,
      );
    }
  });

  await test("probe() reports available / unavailable cleanly and never auto-spawns", async () => {
    const okFetch = makeFakeFetch((url) => {
      assert.equal(url, "http://127.0.0.1:37070/api/health");
      return { status: 200, body: { ok: true, version: "2.3.1", counts: { bots: 3 } } };
    });
    const ahOk = createAgentHomeAdapter({ fetchImpl: okFetch });
    const pOk = await ahOk.probe();
    assert.equal(pOk.available, true);
    assert.equal(pOk.version, "2.3.1");
    assert.equal(pOk.counts.bots, 3);

    const failFetch = async () => {
      throw new Error("connect ECONNREFUSED 127.0.0.1:37070");
    };
    const ahDown = createAgentHomeAdapter({ fetchImpl: failFetch });
    const pDown = await ahDown.probe();
    assert.equal(pDown.available, false);
    assert.match(pDown.startHint, /127\.0\.0\.1:37070/);
  });

  await test("auth token from env/file is sent in Bearer header and never leaked in errors", async () => {
    const secret = "super-secret-ppeng-token-987654321";
    const tokenFile = path.join(tmpRoot, "ppeng.token");
    fs.writeFileSync(tokenFile, `${secret}\n`, { mode: 0o600 });

    const fetchImpl = makeFakeFetch((url, init) => {
      assert.equal(init.headers.Authorization, `Bearer ${secret}`);
      if (url.endsWith("/api/bot-work/status")) {
        return {
          status: 200,
          body: {
            bots: [
              { botId: "bot-research", name: "Research Bot", status: "idle", online: true },
              { agentId: "agent-code", name: "Code Agent", status: "running", online: true },
            ],
          },
        };
      }
      // Simulate server accidentally echoing token in error body.
      return { status: 500, body: { message: `Internal error with Bearer ${secret}` } };
    });

    const adapter = createAgentHomeAdapter({
      fetchImpl,
      env: { PPENG_TOKEN_FILE: tokenFile },
    });

    const targets = await adapter.discover();
    assert.equal(targets.length, 2);
    assert.equal(targets[0].targetId, "bot-research");
    assert.equal(targets[0].kind, "bot");
    assert.equal(targets[1].targetId, "agent-code");

    await assert.rejects(
      () => adapter.status("task-err"),
      (err) => {
        assert.equal(err.code, "HUB_UNAVAILABLE");
        assert.ok(!err.message.includes(secret), "Secret token must never leak in error message");
        return true;
      },
    );
  });

  await test("dispatch() offloads >64KB context to payloadStore and forbids plk_ token in goal", async () => {
    const payloadStore = makeMockPayloadStore(tmpRoot);
    let capturedBody = null;
    const fetchImpl = makeFakeFetch((url, init) => {
      if (url.endsWith("/api/external-agent/v1/tasks") && init.method === "POST") {
        capturedBody = JSON.parse(init.body);
        return {
          status: 201,
          body: {
            id: "ah-task-42",
            sourceTaskId: capturedBody.sourceTaskId,
            status: "queued",
            title: capturedBody.title,
          },
        };
      }
      if (url.endsWith("/api/external-agent/v1/tasks/ah-task-42") && init.method === "GET") {
        return { status: 200, body: { id: "ah-task-42", status: "waiting_input", waitingPrompt: "Which branch?" } };
      }
      if (url.endsWith("/api/external-agent/v1/tasks/ah-task-42/input") && init.method === "POST") {
        const b = JSON.parse(init.body);
        assert.equal(b.text, "Use main");
        assert.equal(b.inputId, "inp-1");
        return { status: 200, body: { id: "ah-task-42", status: "running" } };
      }
      if (url.endsWith("/api/external-agent/v1/tasks/ah-task-42/cancel") && init.method === "POST") {
        return { status: 200, body: { id: "ah-task-42", status: "cancelled" } };
      }
      throw new Error(`Unexpected fetch ${init.method} ${url}`);
    });

    const adapter = createAgentHomeAdapter({ fetchImpl, payloadStore });

    // Rejects raw plk_ token inside goal text.
    await assert.rejects(
      () => adapter.dispatch({ goal: "Use plk_abcdefghijklmnopqrstuvwxyz0123456789abcdefg" }),
      (err) => err.code === "BAD_ARGS",
    );

    // >64KB UTF-8 context (multi-byte CJK) offloaded to payloadStore without silent truncation.
    const hugeContext = "中文上下文数据".repeat(4_000); // > 80KB UTF-8
    assert.ok(Buffer.byteLength(hugeContext, "utf8") > AGENT_HOME_CONTEXT_MAX_BYTES);

    const view = await adapter.dispatch({
      pagelensTaskId: "pl-task-1",
      goal: "Summarize the page data",
      context: hugeContext,
      botId: "bot-research",
      callbackAuth: {
        token: "plk_secretCallbackTokenValue1234567890abcdef",
        taskId: "pl-task-1",
        scopes: ["page:read", "tabs:read"],
      },
    });

    assert.equal(view.hubId, "agent-home");
    assert.equal(view.hubTaskId, "ah-task-42");
    assert.equal(view.status, "queued");
    assert.equal(capturedBody.source, "pagelens");
    assert.equal(capturedBody.sourceTaskId, "pl-task-1");
    assert.ok(!capturedBody.goal.includes("plk_"), "Callback token must never be placed in goal");
    assert.equal(capturedBody.env.PAGELENS_TOKEN, "plk_secretCallbackTokenValue1234567890abcdef");
    assert.ok(Buffer.byteLength(capturedBody.context, "utf8") <= AGENT_HOME_CONTEXT_MAX_BYTES);
    const parsedCtx = JSON.parse(capturedBody.context);
    assert.equal(parsedCtx.offloaded, true);
    assert.equal(parsedCtx.payloadRef.path, payloadStore.stored[0].path);
    assert.equal(fs.readFileSync(parsedCtx.payloadRef.path, "utf8"), hugeContext);

    // Without payloadStore, >64KB context rejects with PAYLOAD_TOO_LARGE (no silent truncation).
    const noStoreAdapter = createAgentHomeAdapter({ fetchImpl });
    await assert.rejects(
      () => noStoreAdapter.dispatch({ goal: "Hi", context: hugeContext }),
      (err) => err.code === "PAYLOAD_TOO_LARGE",
    );

    // status / send / cancel / focus lifecycle.
    const st = await adapter.status(view);
    assert.equal(st.status, "waiting_input");
    assert.equal(st.waitingPrompt, "Which branch?");

    const sent = await adapter.send(view, { text: "Use main", inputId: "inp-1" });
    assert.equal(sent.status, "running");

    const cancelled = await adapter.cancel(view);
    assert.equal(cancelled.status, "cancelled");

    const focused = await adapter.focus(view);
    assert.equal(focused.ok, true);
    assert.equal(focused.opened, "http://127.0.0.1:23000/tasks/ah-task-42");
  });

  console.log("\n2) Herdr RPC adapter tests");

  await test("OSC 7501 status mapping & YOLO flag detection", async () => {
    assert.equal(mapHerdrStatus({ osc_status: "working", turn: 1 }, { turnAtDispatch: 1 }).status, "running");
    // Startup idle (turn === turnAtDispatch) must NOT complete the task!
    assert.equal(mapHerdrStatus({ osc_status: "idle", turn: 1 }, { turnAtDispatch: 1 }).status, "running");
    assert.equal(mapHerdrStatus({ osc_status: "done", turn: 2 }, { turnAtDispatch: 1 }).status, "completed");
    assert.equal(mapHerdrStatus({ osc_status: "idle", turn: 2 }, { turnAtDispatch: 1 }).status, "completed");

    const qBlocked = mapHerdrStatus({
      osc_status: "blocked",
      blocked: { kind: "question", msg: "Choose option A or B", app: "claude" },
    });
    assert.equal(qBlocked.status, "waiting_input");
    assert.deepEqual(qBlocked.blocked, { kind: "question", msg: "Choose option A or B", app: "claude" });

    const pBlocked = mapHerdrStatus({
      osc_status: "blocked",
      blocked: { kind: "permission", msg: "Allow bash?", app: "codex" },
    });
    assert.equal(pBlocked.status, "waiting_approval");
    assert.equal(pBlocked.blocked.kind, "permission");

    assert.equal(mapHerdrStatus({ osc_status: "error" }).status, "failed");
    assert.equal(mapHerdrStatus({ finished: true, exit_code: 0 }).status, "completed");
    assert.equal(mapHerdrStatus({ finished: true, exit_code: 2 }).status, "failed");

    assert.equal(detectYoloFlags(["claude", "--dangerously-skip-permissions"]), true);
    assert.equal(detectYoloFlags(["codex", "--no-daemon", "--dangerously-bypass-approvals-and-sandbox"]), true);
    assert.equal(detectYoloFlags("grok --yolo"), true);
    assert.equal(detectYoloFlags(["claude"]), false);
    assert.equal(detectYoloFlags(["codex", "--no-daemon"]), false);
  });

  await test("dual-connection hc connect JSON-RPC, event filtering, title drop, missed resync", async () => {
    const terminals = new Map([
      [
        "t1",
        {
          address: "t1",
          name: "pl-worker",
          cwd: "/tmp",
          osc_status: "working",
          turn: 1,
          labels: { "pagelens.owner": "pagelens", "pagelens.task": "task-1" },
          argv: ["claude"],
        },
      ],
      [
        "t2",
        {
          address: "t2",
          name: "user-yolo",
          cwd: "/tmp",
          osc_status: "idle",
          turn: 5,
          labels: {},
          argv: ["claude", "--dangerously-skip-permissions"],
        },
      ],
    ]);

    let subscribeParamsSeen = null;
    const mockHc = createMockHcEnvironment({
      "terminal.list": (params) => {
        if (params?.labels?.["pagelens.owner"] === "pagelens") {
          return {
            terminals: Array.from(terminals.values()).filter(
              (t) => t.labels["pagelens.owner"] === "pagelens",
            ),
          };
        }
        return { terminals: Array.from(terminals.values()) };
      },
      "templates.list": () => ({
        templates: [
          { name: "pagelens-claude", command: ["claude"] },
          { name: "fast-yolo", command: ["codex", "--no-daemon", "--dangerously-bypass-approvals-and-sandbox"] },
        ],
      }),
      "machine.list": () => ({ machines: [{ name: "ubuntu1" }, { name: "win4090" }] }),
      "events.subscribe": (params) => {
        subscribeParamsSeen = params;
        return { subscribed: true };
      },
    });

    const adapter = createHerdrAdapter({
      binResolver: { resolve: (name) => (name === "hc" ? "/mock/hc" : null) },
      spawnImpl: mockHc.spawnImpl,
    });

    try {
      const probeRes = await adapter.probe();
      assert.equal(probeRes.available, true);
      assert.equal(probeRes.version, "0.9.4");
      assert.equal(probeRes.counts.terminals, 2);

      const discovered = await adapter.discover();
      const t2 = discovered.find((t) => t.targetId === "t2");
      assert.equal(t2.yolo, true);
      assert.equal(t2.managed, false);
      const t1 = discovered.find((t) => t.targetId === "t1");
      assert.equal(t1.yolo, false);
      assert.equal(t1.managed, true);
      const yoloTpl = discovered.find((t) => t.targetId === "template:fast-yolo");
      assert.equal(yoloTpl.yolo, true);

      // Subscribe opens a SECOND independent `hc connect` stream.
      const received = [];
      const unsub = adapter.subscribe((evt) => received.push(evt));
      await new Promise((r) => setTimeout(r, 30));

      assert.equal(mockHc.spawns.length, 2, "Must open dedicated second hc connect stream for events");
      assert.deepEqual(subscribeParamsSeen, { labels: { "pagelens.owner": "pagelens" } });

      const evtConn = mockHc.connections[1];
      // 1) Noisy title event MUST be dropped.
      evtConn.sendNotification({
        jsonrpc: "2.0",
        method: "events.event",
        params: { type: "title", terminal: { address: "t1", title: "⠋ working" } },
      });

      // 2) Real status update with pagelens.result label MUST arrive.
      evtConn.sendNotification({
        jsonrpc: "2.0",
        method: "events.event",
        params: {
          type: "status",
          terminal: {
            address: "t1",
            osc_status: "done",
            turn: 2,
            labels: {
              "pagelens.owner": "pagelens",
              "pagelens.task": "task-1",
              "pagelens.result": "/tmp/result.md",
            },
          },
        },
      });
      await new Promise((r) => setTimeout(r, 30));
      assert.equal(received.length, 1, "Noisy title event should be dropped");
      assert.equal(received[0].task.status, "completed");
      assert.equal(received[0].task.artifacts[0].path, "/tmp/result.md");

      // 3) Missed event triggers snapshot resync via command channel.
      terminals.get("t1").osc_status = "blocked";
      terminals.get("t1").blocked = { kind: "question", msg: "Need API key?", app: "claude" };
      evtConn.sendNotification({
        jsonrpc: "2.0",
        method: "events.event",
        params: { type: "missed", count: 4 },
      });
      await new Promise((r) => setTimeout(r, 40));
      const resyncEvt = received.find((e) => e.type === "resync");
      assert.ok(resyncEvt, "Missed event must trigger resync event");
      assert.equal(resyncEvt.tasks[0].status, "waiting_input");

      unsub();
    } finally {
      adapter.close();
    }
  });

  await test("Herdr dispatch safety: blocked refusal (no force), new worker labels/env/machine, unmanaged cancel refusal, answerDialog guard, focus degrade", async () => {
    const rpcLog = [];
    const terminals = new Map([
      [
        "t-blocked",
        {
          address: "t-blocked",
          name: "blocked-term",
          cwd: "/tmp",
          osc_status: "blocked",
          blocked: { kind: "permission", msg: "Run rm?", app: "claude" },
          turn: 3,
          labels: {},
        },
      ],
      [
        "t-unmanaged",
        {
          address: "t-unmanaged",
          name: "user-term",
          cwd: "/tmp",
          osc_status: "idle",
          turn: 2,
          labels: {},
        },
      ],
    ]);

    const mockHc = createMockHcEnvironment({
      "terminal.get": ({ terminal }) => {
        rpcLog.push({ method: "terminal.get", terminal });
        const t = terminals.get(terminal);
        if (!t) throw { code: 3, kind: "not_found", message: `not found: ${terminal}` };
        return { terminal: t };
      },
      "terminal.send": (params) => {
        rpcLog.push({ method: "terminal.send", params });
        assert.ok(!("force" in params), "NEVER pass force: true to terminal.send");
        return { ok: true };
      },
      "terminal.run": (params) => {
        rpcLog.push({ method: "terminal.run", params });
        const created = {
          address: "ubuntu1/t9",
          name: params.name,
          cwd: params.cwd,
          machine: params.on,
          osc_status: "working",
          turn: 0,
          labels: params.labels,
        };
        terminals.set("ubuntu1/t9", created);
        return { terminal: created };
      },
      "terminal.keys": (params) => {
        rpcLog.push({ method: "terminal.keys", params });
        return { ok: true };
      },
      "terminal.label": (params) => {
        rpcLog.push({ method: "terminal.label", params });
        return { ok: true };
      },
      "terminal.interrupt": (params) => {
        rpcLog.push({ method: "terminal.interrupt", params });
        return { ok: true };
      },
      "terminal.kill": (params) => {
        rpcLog.push({ method: "terminal.kill", params });
        return { ok: true };
      },
      "terminal.rm": (params) => {
        rpcLog.push({ method: "terminal.rm", params });
        terminals.delete(params.terminal);
        return { ok: true };
      },
    });

    const herdrAppCalls = [];
    let failHerdrApp = false;
    const mockExecFile = async (bin, args) => {
      herdrAppCalls.push({ bin, args });
      if (failHerdrApp) throw new Error("Herdr window is not running");
      return { stdout: '{"ok":true}', stderr: "" };
    };

    const adapter = createHerdrAdapter({
      binResolver: {
        resolve: (name) => {
          if (name === "hc") return "/mock/hc";
          if (name === "herdr-app") return "/mock/herdr-app";
          return null;
        },
      },
      spawnImpl: mockHc.spawnImpl,
      execFileImpl: mockExecFile,
    });

    try {
      // 1) Refuses dispatch to blocked terminal without force.
      await assert.rejects(
        () => adapter.dispatch({ target: { kind: "existing", targetId: "t-blocked" }, goal: "Continue" }),
        (err) => err.code === "BLOCKED_NEEDS_USER",
      );
      assert.ok(!rpcLog.some((r) => r.method === "terminal.send"));

      // 2) New worker: rejects relative cwd; passes explicit cwd, no_parent, labels, on: ubuntu1, out-of-band env, hidden default.
      await assert.rejects(
        () => adapter.dispatch({ target: { kind: "new" }, goal: "Fix test", cwd: "relative/dir" }),
        (err) => err.code === "BAD_ARGS",
      );
      const created = await adapter.dispatch({
        target: { kind: "new" },
        pagelensTaskId: "pl-99",
        sessionId: "sess-7",
        origin: "https://github.com",
        where: "github/repo",
        cwd: "/tmp",
        machine: "ubuntu1",
        agent: "codex",
        goal: "Run unit tests",
        callbackAuth: { token: "plk_outOfBandTokenValue1234567890abcdef", taskId: "pl-99" },
      });
      assert.equal(created.hubTaskId, "ubuntu1/t9");
      assert.equal(created.managed, true);
      const runCall = rpcLog.find((r) => r.method === "terminal.run");
      assert.equal(runCall.params.no_parent, true);
      assert.equal(runCall.params.cwd, "/tmp");
      assert.equal(runCall.params.on, "ubuntu1");
      assert.deepEqual(runCall.params.argv, ["codex", "--no-daemon"]);
      assert.equal(runCall.params.labels["pagelens.owner"], "pagelens");
      assert.equal(runCall.params.labels["pagelens.task"], "pl-99");
      assert.equal(runCall.params.labels["pagelens.session"], "sess-7");
      assert.equal(runCall.params.labels["pagelens.origin"], "https://github.com");
      assert.equal(runCall.params.labels["herdr.space"], undefined, "Must be hidden by default");
      assert.equal(runCall.params.env.PAGELENS_TOKEN, "plk_outOfBandTokenValue1234567890abcdef");
      assert.ok(!runCall.params.task.includes("plk_"), "Prompt must not contain raw plk_ token");

      // 3) Unmanaged terminal cancel MUST refuse and NEVER call interrupt/kill/rm.
      await assert.rejects(
        () => adapter.cancel("t-unmanaged"),
        (err) => err.code === "UNMANAGED_TARGET",
      );
      assert.ok(!rpcLog.some((r) => ["terminal.interrupt", "terminal.kill", "terminal.rm"].includes(r.method)));

      // Detach-only (`stopRemote: false`) on unmanaged succeeds without killing.
      const detached = await adapter.cancel("t-unmanaged", { stopRemote: false });
      assert.equal(detached.status, "cancelled");
      assert.equal(detached.managed, false);
      assert.ok(!rpcLog.some((r) => ["terminal.interrupt", "terminal.kill", "terminal.rm"].includes(r.method)));

      // 4) answerDialog MUST require userConfirmed === true.
      await assert.rejects(
        () => adapter.answerDialog("t-blocked", { keys: ["down", "enter"], userConfirmed: false }),
        (err) => err.code === "BAD_ARGS",
      );
      await assert.rejects(
        () => adapter.answerDialog("t-blocked", { keys: ["enter"] }),
        (err) => err.code === "BAD_ARGS",
      );
      const answered = await adapter.answerDialog("t-blocked", { keys: ["down", "enter"], userConfirmed: true });
      assert.equal(answered.ok, true);
      const keysCall = rpcLog.find((r) => r.method === "terminal.keys");
      assert.deepEqual(keysCall.params, { terminal: "t-blocked", keys: ["down", "enter"] });

      // 5) focus calls `herdr-app do agent.focus --terminal <addr>` (never bare herdr-app), attaches herdr.space if spaceId given, degrades gracefully if app closed.
      const focOk = await adapter.focus({ hubTaskId: "ubuntu1/t9", spaceId: "space-main" });
      assert.equal(focOk.ok, true);
      assert.deepEqual(herdrAppCalls[0].args, ["do", "agent.focus", "--terminal", "ubuntu1/t9"]);
      assert.ok(rpcLog.some((r) => r.method === "terminal.label" && r.params.labels["herdr.space"] === "space-main"));

      failHerdrApp = true;
      const focDegraded = await adapter.focus("ubuntu1/t9");
      assert.equal(focDegraded.ok, false);
      assert.equal(focDegraded.command, "hc attach ubuntu1/t9");

      // 6) Managed terminal cancel executes interrupt -> kill -> rm.
      const cancelledManaged = await adapter.cancel("ubuntu1/t9");
      assert.equal(cancelledManaged.status, "cancelled");
      assert.equal(cancelledManaged.managed, true);
      const stopSequence = rpcLog
        .filter((r) => ["terminal.interrupt", "terminal.kill", "terminal.rm"].includes(r.method))
        .map((r) => r.method);
      assert.deepEqual(stopSequence, ["terminal.interrupt", "terminal.kill", "terminal.rm"]);
    } finally {
      adapter.close();
    }
  });

  await test("Herdr template generator creates safe non-bypass templates & supports explicit yolo opt-in", async () => {
    const safeFiles = buildPagelensTemplateFiles();
    assert.deepEqual(
      safeFiles.map((f) => f.filename),
      ["pagelens-claude.md", "pagelens-codex.md", "pagelens-grok.md"],
    );
    for (const f of safeFiles) {
      assert.equal(detectYoloFlags(f.content), false, `Safe template ${f.filename} must not have yolo flags`);
      assert.match(f.content, /hc label \$HC_TERMINAL_ID pagelens\.result=/);
    }
    const codexSafe = safeFiles.find((f) => f.filename === "pagelens-codex.md");
    assert.match(codexSafe.content, /--no-daemon/);

    const tplDir = path.join(tmpRoot, "herdr-templates");
    const written1 = ensurePagelensTemplates({ templatesDir: tplDir });
    assert.equal(written1.written.length, 3);
    assert.equal(written1.skipped.length, 0);

    // Second call without overwrite skips existing files.
    const written2 = ensurePagelensTemplates({ templatesDir: tplDir });
    assert.equal(written2.written.length, 0);
    assert.equal(written2.skipped.length, 3);

    // Explicit yolo opt-in.
    const yoloFiles = buildPagelensTemplateFiles({ yolo: true });
    assert.ok(yoloFiles.every((f) => detectYoloFlags(f.content) === true));
  });

  console.log("\n3) OPC OS / Zoom adapter tests");

  await test("OPC OS never hardcodes port 8791, rejects non-loopback KUNLUN_URL, degrades gracefully when offline", async () => {
    const opcSource = fs.readFileSync(
      path.join(path.dirname(new URL(import.meta.url).pathname), "hubs/adapters/opc-zoom.mjs"),
      "utf8",
    );
    assert.ok(!opcSource.includes("8791"), "opc-zoom.mjs must NEVER hardcode port 8791");

    // Non-loopback KUNLUN_URL rejected with INVALID_ENDPOINT.
    const badOpc = createOpcZoomAdapter({
      binResolver: { resolve: () => null },
      env: { KUNLUN_URL: "http://10.0.0.5:9000" },
    });
    await assert.rejects(
      () => badOpc.probe(),
      (err) => err.code === "INVALID_ENDPOINT",
    );

    // Offline/missing CLI -> probe returns available: false, RPC returns HUB_UNAVAILABLE with switch hint.
    const offlineOpc = createOpcZoomAdapter({
      binResolver: { resolve: () => null },
      env: { HOME: tmpRoot },
    });
    const pr = await offlineOpc.probe();
    assert.equal(pr.available, false);
    assert.match(pr.startHint, /Agent Home|Herdr|Orca/);
    await assert.rejects(
      () => offlineOpc.dispatch({ goal: "Test" }),
      (err) => err.code === "HUB_UNAVAILABLE" && /Agent Home|Herdr|Orca/.test(err.hint || ""),
    );
  });

  await test("OPC OS full lifecycle mock with dynamic config discovery", async () => {
    const connFile = path.join(tmpRoot, "opc-conn.json");
    fs.writeFileSync(connFile, JSON.stringify({ url: "http://127.0.0.1:41999" }));

    const cliCalls = [];
    const mockExecFile = async (bin, args, opts) => {
      cliCalls.push({ bin, args, kunlunUrl: opts.env?.KUNLUN_URL });
      if (args.includes("--json")) {
        const err = new Error("Unknown option '--json'");
        err.stderr = "Unknown option '--json'";
        throw err;
      }
      if (args[0] === "stage" && args[1] === "list") {
        return {
          stdout: JSON.stringify({
            stages: [{ id: "st-1", title: "Ship Hub", status: "open", stage: "development", source: "pagelens" }],
          }),
        };
      }
      if (args[0] === "goal") {
        return { stdout: JSON.stringify({ id: "run-77", status: "open", title: args[1] }) };
      }
      if (args[0] === "stage" && args[1] === "show") {
        return { stdout: JSON.stringify({ id: "run-77", status: "waiting_reply", pendingQuestion: { body: "Approve plan?" } }) };
      }
      if (args[0] === "replies") {
        return { stdout: JSON.stringify({ events: [{ choice: "批准", body: "Go ahead" }] }) };
      }
      if (args[0] === "update" || args[0] === "ask") {
        return { stdout: JSON.stringify({ id: "run-77", status: args[0] === "ask" ? "waiting_approval" : "running" }) };
      }
      if (args[0] === "stage" && args[1] === "release") {
        return { stdout: JSON.stringify({ id: "run-77", status: "released" }) };
      }
      if (args[0] === "inbox") {
        return { stdout: JSON.stringify({ url: "http://127.0.0.1:41999/inbox" }) };
      }
      throw new Error(`Unexpected opc args: ${args.join(" ")}`);
    };

    const opc = createOpcZoomAdapter({
      binResolver: { resolve: (n) => (n === "kunlun-zoom" ? "/mock/kunlun-zoom" : null) },
      execFileImpl: mockExecFile,
      configFile: connFile,
      env: { HOME: tmpRoot },
    });

    const pr = await opc.probe();
    assert.equal(pr.available, true);
    assert.equal(pr.endpoint, "http://127.0.0.1:41999");

    const targets = await opc.discover();
    assert.equal(targets.length, 1);
    assert.equal(targets[0].targetId, "st-1");

    const dispatched = await opc.dispatch({
      pagelensTaskId: "pl-opc-1",
      goal: "Build release checklist",
      folder: "PageLens/Hub",
      stage: "development",
    });
    assert.equal(dispatched.hubId, "opc-os");
    assert.equal(dispatched.hubTaskId, "run-77");
    const goalCall = cliCalls.find((c) => c.args[0] === "goal");
    assert.ok(goalCall.args.includes("--source") && goalCall.args.includes("pagelens"));
    assert.ok(goalCall.args.includes("--task") && goalCall.args.includes("pl-opc-1"));
    assert.equal(goalCall.kunlunUrl, "http://127.0.0.1:41999");

    const st = await opc.status(dispatched);
    assert.equal(st.status, "waiting_input");
    assert.equal(st.waitingPrompt, "Approve plan?");

    const upd = await opc.send(dispatched, { text: "Progress update" });
    assert.equal(upd.status, "running");

    const ask = await opc.send(dispatched, { text: "Ready to ship?", approval: true, choices: ["批准", "拒绝"] });
    assert.equal(ask.status, "waiting_approval");

    const rel = await opc.cancel(dispatched);
    assert.equal(rel.status, "cancelled");

    const foc = await opc.focus(dispatched);
    assert.equal(foc.ok, true);
    assert.equal(foc.opened, "http://127.0.0.1:41999/inbox");

    // Real kunlun-zoom / opc-os outputs JSON natively and rejects --json.
    assert.ok(cliCalls.length >= 8, `Expected at least 8 CLI calls, got ${cliCalls.length}`);
    assert.ok(
      cliCalls.every((c) => !c.args.includes("--json")),
      "kunlun-zoom/opc-os must NEVER be invoked with --json",
    );
  });

  console.log("\n4) Orca CLI adapter tests");

  await test("probe() distinguishes CLI missing vs runtime unreachable and NEVER runs orca open", async () => {
    const missingAdapter = createOrcaAdapter({
      binResolver: { resolve: () => null },
      env: { PATH: "", HOME: tmpRoot },
    });
    const pMissing = await missingAdapter.probe();
    assert.equal(pMissing.available, false);
    assert.equal(pMissing.details.missingCli, true);

    const calls = [];
    const unreachableAdapter = createOrcaAdapter({
      binResolver: { resolve: (n) => (n === "orca" ? "/mock/orca" : null) },
      execFileImpl: async (bin, args) => {
        calls.push({ bin, args });
        const err = new Error("Orca runtime is not reachable. Run `orca open` first.");
        err.stderr = err.message;
        throw err;
      },
    });
    const pDown = await unreachableAdapter.probe();
    assert.equal(pDown.available, false);
    assert.equal(pDown.details.runtimeUnreachable, true);
    assert.ok(!calls.some((c) => c.args.includes("open")), "probe() must NEVER invoke `orca open`");
  });

  await test("findReference() enforces exact single linked+live+deliverable preselect semantics", async () => {
    // Case A: exactly 1 linked + live + deliverable -> preselect: true
    const exact = classifyReferenceMatches({
      truncated: false,
      matches: [
        {
          id: "wt-1",
          name: "pr-42",
          linked: true,
          agents: [{ orcaSessionId: "orca_session_id:s1", state: "working", mailbox: "dispatch:d1" }],
        },
      ],
    });
    assert.ok(exact.uniqueLinkedLive);
    assert.equal(exact.uniqueLinkedLive.preselect, true);
    assert.equal(exact.uniqueLinkedLive.orcaSessionId, "orca_session_id:s1");

    // Case B: 2 linked live deliverable agents -> ambiguous -> preselect: false
    const ambiguous = classifyReferenceMatches({
      truncated: false,
      matches: [
        {
          id: "wt-1",
          name: "pr-42",
          linked: true,
          agents: [
            { orcaSessionId: "orca_session_id:s1", state: "working", mailbox: "dispatch:d1" },
            { orcaSessionId: "orca_session_id:s2", state: "idle", mailbox: "dispatch:d2" },
          ],
        },
      ],
    });
    assert.equal(ambiguous.uniqueLinkedLive, null);
    assert.ok(ambiguous.candidates.every((c) => c.preselect === false));

    // Case C: unlinked live agent -> preselect: false
    const unlinked = classifyReferenceMatches({
      truncated: false,
      matches: [
        {
          id: "wt-2",
          name: "other",
          linked: false,
          agents: [{ orcaSessionId: "orca_session_id:s3", state: "working", mailbox: "dispatch:d3" }],
        },
      ],
    });
    assert.equal(unlinked.uniqueLinkedLive, null);
    assert.ok(unlinked.candidates.every((c) => c.preselect === false));

    // Case D: linked but sleeping/closed agent -> preselect: false
    const sleeping = classifyReferenceMatches({
      truncated: false,
      matches: [
        {
          id: "wt-3",
          name: "old",
          linked: true,
          agents: [{ orcaSessionId: "orca_session_id:s4", state: "idle", sleeping: true, mailbox: "dispatch:d4" }],
        },
      ],
    });
    assert.equal(sleeping.uniqueLinkedLive, null);

    // Case E: truncated: true -> preselect: false even with 1 match
    const truncated = classifyReferenceMatches({
      truncated: true,
      matches: [
        {
          id: "wt-1",
          name: "pr-42",
          linked: true,
          agents: [{ orcaSessionId: "orca_session_id:s1", state: "working", mailbox: "dispatch:d1" }],
        },
      ],
    });
    assert.equal(truncated.uniqueLinkedLive, null);
    assert.equal(truncated.truncated, true);
  });

  await test("Orca dispatch (worktree create + agent launch + legacy fallback), coordinator mail stdin, argv injection safety, computer/emulator allowlists", async () => {
    const calls = [];
    const mockExecFile = async (bin, args, opts) => {
      calls.push({ bin, args, input: opts?.input });
      const head = args.slice(0, 2).join(" ");
      if (head === "worktree ps") {
        return { stdout: JSON.stringify({ worktrees: [{ id: "wt-10", name: "feat-x", path: "/repo/wt-10", status: "working" }] }) };
      }
      if (head === "agent list") {
        return { stdout: JSON.stringify({ agents: [{ orcaSessionId: "orca_session_id:ag-1", agent: "codex", state: "waiting", worktree: "id:wt-10", mailbox: "dispatch:d-10" }] }) };
      }
      if (head === "worktree create") {
        return {
          stdout: JSON.stringify({
            worktree: { id: "wt-new", name: "fix-pr", path: "/repo/wt-new" },
            launch: {
              operationId: "op-123",
              outcome: { kind: "chat", handle: "orca_session_id:chat-9" },
              prompt: { outcome: "journaled" },
            },
          }),
        };
      }
      if (head === "agent launch") {
        // Legacy fallback shape (no launch.outcome, only agentTerminalHandle).
        return {
          stdout: JSON.stringify({
            agentTerminalHandle: "term_legacy_55",
            launch: { prompt: { outcome: "handed-to-terminal" } },
          }),
        };
      }
      if (head === "orchestration send" || head === "orchestration reply") {
        return { stdout: JSON.stringify({ messageId: "msg-99", ok: true }) };
      }
      if (head === "orchestration check") {
        return { stdout: JSON.stringify({ messages: [{ id: "msg-1", body: "Done" }], unreadCount: 1 }) };
      }
      if (head.startsWith("computer ") || head.startsWith("emulator ")) {
        return { stdout: JSON.stringify({ ok: true, action: head }) };
      }
      throw new Error(`Unexpected orca command: ${args.join(" ")}`);
    };

    const orca = createOrcaAdapter({
      binResolver: { resolve: (n) => (n === "orca" ? "/mock/orca" : null) },
      execFileImpl: mockExecFile,
      coordinatorId: "term_pagelens_coord",
    });

    // Discover
    const discovered = await orca.discover();
    assert.equal(discovered.length, 2);
    assert.equal(discovered[0].kind, "worktree");
    assert.equal(discovered[1].kind, "agent");
    assert.equal(discovered[1].status, "waiting_input");

    // Dispatch: worktree create with --no-parent, --reference, and shell metacharacter payload safety!
    const dangerousPrompt = 'Fix bug; rm -rf / && $(whoami) `id` "quoted"\nline2';
    const wtTask = await orca.dispatch({
      createWorktree: true,
      name: "fix-pr",
      repo: "name:pagelens",
      agent: "claude",
      reference: "https://github.com/org/repo/pull/42",
      goal: dangerousPrompt,
    });
    assert.equal(wtTask.hubTaskId, "orca_session_id:chat-9");
    assert.equal(wtTask.phase, "journaled");
    assert.equal(wtTask.meta.launchOutcomeKind, "chat");
    assert.equal(wtTask.meta.operationId, "op-123");
    const wtCall = calls.find((c) => c.args[0] === "worktree" && c.args[1] === "create");
    assert.ok(wtCall.args.includes("--no-parent"));
    assert.ok(wtCall.args.includes("--reference") && wtCall.args.includes("https://github.com/org/repo/pull/42"));
    const promptIdx = wtCall.args.indexOf("--prompt");
    assert.equal(wtCall.args[promptIdx + 1], dangerousPrompt, "Payload must stay literal single argv element");

    // Dispatch: agent launch with --retry-launch & legacy agentTerminalHandle fallback.
    const launchTask = await orca.dispatch({
      worktree: "id:wt-10",
      agent: "codex",
      goal: "Run tests",
      retryLaunch: "op-123",
    });
    assert.equal(launchTask.hubTaskId, "term_legacy_55");
    assert.equal(launchTask.phase, "handed-to-terminal");
    const launchCall = calls.find((c) => c.args[0] === "agent" && c.args[1] === "launch");
    assert.ok(launchCall.args.includes("--retry-launch") && launchCall.args.includes("op-123"));

    // Coordinator mail: send via --body-file - stdin (NOT argv).
    const mailBody = "Please check $(rm -rf /tmp/x) and reply";
    await orca.send(
      { mailbox: "dispatch:d-10", hubTaskId: "orca_session_id:ag-1" },
      { text: mailBody, subject: "Clarification", type: "question" },
    );
    const sendCall = calls.find((c) => c.args[0] === "orchestration" && c.args[1] === "send");
    assert.ok(sendCall.args.includes("--from") && sendCall.args.includes("term_pagelens_coord"));
    assert.ok(sendCall.args.includes("--to") && sendCall.args.includes("dispatch:d-10"));
    assert.ok(sendCall.args.includes("--body-file") && sendCall.args.includes("-"));
    assert.ok(!sendCall.args.includes(mailBody), "Mail body must go via stdin, never argv");
    assert.equal(sendCall.input, mailBody);

    // Reply via stdin.
    await orca.send({ hubTaskId: "orca_session_id:ag-1" }, { messageId: "msg-1", text: "Approved!" });
    const replyCall = calls.find((c) => c.args[0] === "orchestration" && c.args[1] === "reply");
    assert.ok(replyCall.args.includes("--id") && replyCall.args.includes("msg-1"));
    assert.equal(replyCall.input, "Approved!");

    // Check mail --peek.
    const checked = await orca.checkMail({ peek: true });
    assert.equal(checked.unreadCount, 1);
    const checkCall = calls.find((c) => c.args[0] === "orchestration" && c.args[1] === "check");
    assert.ok(checkCall.args.includes("--peek"));

    // Missing or ambiguous coordinator identity rejects cleanly!
    const noCoordOrca = createOrcaAdapter({
      binResolver: { resolve: () => "/mock/orca" },
      execFileImpl: mockExecFile,
      env: {},
    });
    await assert.rejects(
      () => noCoordOrca.send({ mailbox: "dispatch:d-1" }, { text: "hi" }),
      (err) => err.code === "BAD_ARGS",
    );
    await assert.rejects(
      () => noCoordOrca.send({ mailbox: "dispatch:d-1" }, { text: "hi", from: "auto" }),
      (err) => err.code === "BAD_ARGS",
    );
    await assert.rejects(
      () => noCoordOrca.checkMail({ coordinatorId: ["c1", "c2"] }),
      (err) => err.code === "BAD_ARGS",
    );

    // Extended capabilities: require opt-in, enforce allowlist, require --app / --device, NEVER allow emulator exec or terminal send!
    assert.ok(!EMULATOR_ALLOWED_ACTIONS.includes("exec"));
    assert.ok(!COMPUTER_ALLOWED_ACTIONS.includes("hotkey"));

    await assert.rejects(
      () => orca.computerAction("click", { app: "Safari", elementIndex: 2 }),
      (err) => err.code === "CONFIRMATION_REQUIRED",
    );
    await assert.rejects(
      () => orca.computerAction("click", { optIn: true, elementIndex: 2 }),
      (err) => err.code === "BAD_ARGS",
    );
    await assert.rejects(
      () => orca.computerAction("terminal send", { optIn: true, app: "Safari" }),
      (err) => err.code === "CAPABILITY_UNSUPPORTED",
    );
    await orca.computerAction("set-value", {
      optIn: true,
      app: "Notes",
      windowId: "win-1",
      elementIndex: 4,
      value: "secret-text",
    });
    const setValCall = calls.find((c) => c.args[0] === "computer" && c.args[1] === "set-value");
    assert.ok(setValCall.args.includes("--app") && setValCall.args.includes("Notes"));
    assert.ok(setValCall.args.includes("--value-stdin"));
    assert.equal(setValCall.input, "secret-text");

    await assert.rejects(
      () => orca.emulatorAction("exec", { optIn: true, device: "iphone-15" }),
      (err) => err.code === "CAPABILITY_UNSUPPORTED",
    );
    await assert.rejects(
      () => orca.emulatorAction("tap", { optIn: true, x: 0.5, y: 0.5 }),
      (err) => err.code === "BAD_ARGS",
    );
    await orca.emulatorAction("tap", { optIn: true, device: "booted-ios", x: 0.5, y: 0.25 });
    const emuCall = calls.find((c) => c.args[0] === "emulator" && c.args[1] === "tap");
    assert.ok(emuCall.args.includes("--device") && emuCall.args.includes("booted-ios"));
  });

  await test("Orca unwraps real { id, ok: true, result, _meta } envelopes and recognizes real CLI fields", async () => {
    const wrap = (result, id = "req-1") =>
      JSON.stringify({ id, ok: true, result, _meta: { cliVersion: "1.4.284", durationMs: 8 } });

    // Direct unwrap helper semantics: unwraps ok:true + object result, preserves flat objects and ok:false.
    assert.deepEqual(unwrapOrcaEnvelope({ id: "1", ok: true, result: { a: 1 }, _meta: {} }), { a: 1 });
    assert.deepEqual(unwrapOrcaEnvelope({ ok: true, action: "computer click" }), {
      ok: true,
      action: "computer click",
    });
    assert.deepEqual(unwrapOrcaEnvelope({ id: "2", ok: false, error: { message: "down" } }), {
      id: "2",
      ok: false,
      error: { message: "down" },
    });

    // Direct classifyReferenceMatches() with raw envelope + worktreeId / hostId / address.
    const directRef = classifyReferenceMatches({
      id: "ref-direct",
      ok: true,
      result: {
        truncated: false,
        matches: [
          {
            worktreeId: "wt-real-1",
            name: "pr-99",
            hostId: "mac-studio",
            linked: true,
            agents: [
              {
                orcaSessionId: "orca_session_id:chat-real-1",
                kind: "chat",
                state: "working",
                address: "dispatch:addr-99",
              },
            ],
          },
        ],
      },
      _meta: {},
    });
    assert.ok(directRef.uniqueLinkedLive);
    assert.equal(directRef.uniqueLinkedLive.preselect, true);
    assert.equal(directRef.uniqueLinkedLive.worktreeSelector, "id:wt-real-1");
    assert.equal(directRef.uniqueLinkedLive.host, "mac-studio");
    assert.equal(directRef.uniqueLinkedLive.mailbox, "dispatch:addr-99");

    let statusReachable = true;
    const mockExecFile = async (_bin, args) => {
      const head = args.slice(0, 2).join(" ");
      if (args[0] === "status") {
        return {
          stdout: wrap({
            runtime: statusReachable
              ? { reachable: true, version: "1.4.284" }
              : { reachable: false, reason: "daemon offline" },
            counts: { worktrees: 1, agents: 2 },
          }),
        };
      }
      if (head === "worktree ps") {
        return {
          stdout: wrap({
            worktrees: [
              {
                worktreeId: "wt-real-1",
                name: "real-wt",
                path: "/repo/real-wt",
                hostId: "mac-studio",
                linkedItems: [{ url: "https://github.com/org/repo/pull/99", kind: "pr" }],
                status: "running",
              },
            ],
          }),
        };
      }
      if (head === "agent list") {
        return {
          stdout: wrap({
            agents: [
              {
                orcaSessionId: "orca_session_id:chat-real-1",
                kind: "chat",
                agent: "codex",
                workspace: "id:wt-real-1",
                address: "dispatch:addr-1",
                state: "working",
              },
              {
                orcaSessionId: "orca_session_id:term-real-2",
                kind: "terminal",
                agent: "claude",
                worktreeId: "wt-real-1",
                address: "dispatch:addr-2",
                state: "idle",
              },
            ],
          }),
        };
      }
      if (head === "reference find") {
        return {
          stdout: wrap({
            truncated: false,
            matches: [
              {
                worktreeId: "wt-real-1",
                name: "real-wt",
                hostId: "mac-studio",
                linked: true,
                agents: [
                  {
                    orcaSessionId: "orca_session_id:chat-real-1",
                    kind: "chat",
                    state: "working",
                    address: "dispatch:addr-1",
                  },
                ],
              },
            ],
          }),
        };
      }
      if (head === "worktree create") {
        return {
          stdout: wrap({
            worktree: { worktreeId: "wt-env-1", name: "env-wt", path: "/repo/env-wt" },
            launch: {
              operationId: "op-env-1",
              outcome: { kind: "chat", handle: "orca_session_id:env-chat-1", address: "dispatch:env-1" },
              prompt: { outcome: "journaled" },
            },
          }),
        };
      }
      if (head === "agent show") {
        return {
          stdout: wrap({
            agent: {
              orcaSessionId: "orca_session_id:env-chat-1",
              kind: "chat",
              workspace: "id:wt-env-1",
              address: "dispatch:env-1",
              state: "working",
            },
          }),
        };
      }
      if (head === "agent read") {
        return { stdout: wrap({ entries: [{ text: "Running tests in wrapped envelope" }] }) };
      }
      if (head === "orchestration send") {
        return { stdout: wrap({ messageId: "msg-env-1", threadId: "th-env-1" }) };
      }
      if (head === "orchestration check") {
        return { stdout: wrap({ messages: [{ id: "msg-env-2", body: "Wrapped reply" }], unreadCount: 1 }) };
      }
      if (head === "terminal close") {
        return { stdout: wrap({ closed: true }) };
      }
      if (head === "computer capabilities") {
        return { stdout: wrap({ supported: true, permissions: ["accessibility"] }) };
      }
      if (head === "emulator list") {
        return { stdout: wrap({ devices: [{ id: "booted-ios", platform: "ios" }] }) };
      }
      throw new Error(`Unexpected wrapped orca command: ${args.join(" ")}`);
    };

    const orca = createOrcaAdapter({
      binResolver: { resolve: (n) => (n === "orca" ? "/mock/orca" : null) },
      execFileImpl: mockExecFile,
      coordinatorId: "term_pagelens_coord",
    });

    // 1) probe() with wrapped reachable + unreachable envelopes.
    const prOk = await orca.probe();
    assert.equal(prOk.available, true);
    assert.equal(prOk.version, "1.4.284");
    assert.deepEqual(prOk.counts, { worktrees: 1, agents: 2 });

    statusReachable = false;
    const prDown = await orca.probe();
    assert.equal(prDown.available, false);
    assert.equal(prDown.reason, "daemon offline");
    statusReachable = true;

    // 2) discover() with real fields: worktreeId, hostId, linkedItems, kind: "chat", workspace/worktreeId, address.
    const targets = await orca.discover();
    assert.equal(targets.length, 3);
    const wtTarget = targets.find((t) => t.kind === "worktree");
    assert.equal(wtTarget.targetId, "id:wt-real-1");
    assert.equal(wtTarget.where, "mac-studio");
    assert.equal(wtTarget.meta.host, "mac-studio");
    assert.equal(wtTarget.meta.worktreeId, "wt-real-1");
    assert.equal(wtTarget.meta.references.length, 1);
    assert.equal(wtTarget.meta.references[0].url, "https://github.com/org/repo/pull/99");

    const chatAgent = targets.find((t) => t.targetId === "orca_session_id:chat-real-1");
    assert.equal(chatAgent.kind, "chat");
    assert.equal(chatAgent.where, "id:wt-real-1");
    assert.equal(chatAgent.meta.worktree, "id:wt-real-1");
    assert.equal(chatAgent.meta.mailbox, "dispatch:addr-1");
    assert.equal(chatAgent.meta.deliverable, true);

    const termAgent = targets.find((t) => t.targetId === "orca_session_id:term-real-2");
    assert.equal(termAgent.kind, "agent");
    assert.equal(termAgent.where, "wt-real-1");
    assert.equal(termAgent.meta.worktree, "wt-real-1");
    assert.equal(termAgent.meta.mailbox, "dispatch:addr-2");

    // 3) findReference() with wrapped envelope.
    const foundRef = await orca.findReference("https://github.com/org/repo/pull/99");
    assert.ok(foundRef.uniqueLinkedLive);
    assert.equal(foundRef.uniqueLinkedLive.preselect, true);
    assert.equal(foundRef.uniqueLinkedLive.worktreeSelector, "id:wt-real-1");
    assert.equal(foundRef.uniqueLinkedLive.mailbox, "dispatch:addr-1");

    // 4) dispatch() + status() + send() + checkMail() + cancel() + computer/emulator with wrapped envelopes.
    const dispatched = await orca.dispatch({
      createWorktree: true,
      name: "env-wt",
      repo: "name:pagelens",
      agent: "codex",
      goal: "Verify wrapped envelopes",
    });
    assert.equal(dispatched.hubTaskId, "orca_session_id:env-chat-1");
    assert.equal(dispatched.targetId, "id:wt-env-1");
    assert.equal(dispatched.meta.worktree, "id:wt-env-1");
    assert.equal(dispatched.meta.mailbox, "dispatch:env-1");
    assert.equal(dispatched.phase, "journaled");

    const st = await orca.status({ hubTaskId: dispatched.hubTaskId });
    assert.equal(st.status, "running");
    assert.equal(st.summary, "Running tests in wrapped envelope");
    assert.equal(st.meta.worktree, "id:wt-env-1");
    assert.equal(st.meta.mailbox, "dispatch:env-1");

    const sent = await orca.send(st, { text: "Ping wrapped agent" });
    assert.equal(sent.meta.messageId, "msg-env-1");
    assert.equal(sent.meta.threadId, "th-env-1");
    assert.equal(sent.meta.mailbox, "dispatch:env-1");

    const mail = await orca.checkMail({ peek: true });
    assert.equal(mail.unreadCount, 1);
    assert.equal(mail.messages[0].id, "msg-env-2");

    const cancelled = await orca.cancel({ hubTaskId: dispatched.hubTaskId, managed: true });
    assert.equal(cancelled.status, "cancelled");

    const compCaps = await orca.computerAction("capabilities", { optIn: true });
    assert.equal(compCaps.supported, true);
    assert.deepEqual(compCaps.permissions, ["accessibility"]);

    const emuList = await orca.emulatorAction("list", { optIn: true });
    assert.equal(emuList.devices[0].id, "booted-ios");
  });

  console.log("\n5) Default factory & opt-in live probe tests");

  await test("createDefaultAdapters() returns canonical [opc-os, agent-home, herdr, orca] adapters", async () => {
    const adapters = createDefaultAdapters({
      binResolver: { resolve: () => null },
      env: { HOME: tmpRoot },
    });
    assert.deepEqual(
      adapters.map((a) => a.id),
      ["opc-os", "agent-home", "herdr", "orca"],
    );
    for (const a of adapters) {
      assert.equal(typeof a.title, "string");
      assert.equal(typeof a.kind, "string");
      assert.equal(typeof a.transport, "string");
      assert.equal(typeof a.capabilities, "object");
      assert.equal(typeof a.probe, "function");
      assert.equal(typeof a.discover, "function");
      assert.equal(typeof a.dispatch, "function");
      assert.equal(typeof a.status, "function");
      assert.equal(typeof a.send, "function");
      assert.equal(typeof a.cancel, "function");
      assert.equal(typeof a.focus, "function");
    }
  });

  await test("live_hub_probe skips by default and runs read-only when PAGELENS_LIVE_HUB=1", async () => {
    const logs = [];
    const skipped = await runLiveHubProbe({ env: {}, log: (m) => logs.push(m) });
    assert.equal(skipped.skipped, true);
    assert.match(logs[0], /skipped/i);

    let probed = 0;
    let discovered = 0;
    const mockAdapters = [
      {
        id: "mock-hub",
        title: "Mock Hub",
        transport: "cli",
        capabilities: { discover: true },
        async probe() {
          probed += 1;
          return { available: true, endpoint: "local", version: "1.0.0" };
        },
        async discover() {
          discovered += 1;
          return [{ targetId: "t1" }];
        },
        close() {},
      },
    ];
    const ran = await runLiveHubProbe({
      env: { PAGELENS_LIVE_HUB: "1" },
      adapters: mockAdapters,
      log: () => {},
    });
    assert.equal(ran.skipped, false);
    assert.equal(probed, 1);
    assert.equal(discovered, 1);
    assert.equal(ran.hubs[0].discoveredTargets, 1);
  });

  await test("herdr child that exits immediately isolates stdin EPIPE and the next delegate respawns", async () => {
    const crashes = [];
    const onCrash = (err) => crashes.push(err);
    process.on("uncaughtException", onCrash);
    const children = [];
    let dieFast = true;
    const server = `
      let buf = "";
      process.stdin.setEncoding("utf8");
      process.stdin.on("data", (chunk) => {
        buf += chunk;
        let nl;
        while ((nl = buf.indexOf("\\n")) !== -1) {
          const line = buf.slice(0, nl);
          buf = buf.slice(nl + 1);
          if (!line.trim()) continue;
          const msg = JSON.parse(line);
          let result = {};
          if (msg.method === "hello") result = { version: "0.0.0", generation: 1 };
          else if (msg.method === "terminal.list") result = { terminals: [] };
          else if (msg.method === "templates.list") result = { templates: [] };
          else if (msg.method === "machine.list") result = { machines: [] };
          process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result }) + "\\n");
        }
      });
    `;
    let spawns = 0;
    const adapter = createHerdrAdapter({
      bins: { hc: process.execPath },
      spawnImpl: () => {
        spawns += 1;
        const child = dieFast
          ? spawn(process.execPath, ["-e", "process.exit(0)"], { stdio: ["pipe", "pipe", "pipe"] })
          : spawn(process.execPath, ["-e", server], { stdio: ["pipe", "pipe", "pipe"] });
        children.push(child);
        return child;
      },
    });
    try {
      await assert.rejects(() => adapter.discover({}), (err) => err?.code === "HUB_UNAVAILABLE");
      await new Promise((resolve) => setTimeout(resolve, 40));
      assert.equal(crashes.length, 0, crashes.map((err) => err?.code || err?.message).join(","));
      assert.ok(spawns >= 1);
      const failedSpawns = spawns;
      dieFast = false;
      const found = await adapter.discover({});
      assert.ok(Array.isArray(found));
      assert.ok(spawns > failedSpawns, "failed runner is rebuilt on the next delegate");
      assert.equal(crashes.length, 0);
    } finally {
      adapter.close();
      for (const child of children) {
        try { child.kill(); } catch { /* already exited */ }
      }
      await new Promise((resolve) => setTimeout(resolve, 30));
      process.off("uncaughtException", onCrash);
      if (crashes.length) throw crashes[0];
    }
  });
  console.log("\n6) Local subprocess reap");

  const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

  function makeHungCliChild() {
    const child = new EventEmitter();
    child.signals = [];
    child.stdin = { end() {}, on() { return this; }, once() { return this; } };
    child.stdout = new EventEmitter();
    child.stderr = new EventEmitter();
    child.kill = (sig = "SIGTERM") => {
      child.signals.push(sig);
      if (sig === "SIGKILL") {
        child.signalCode = "SIGKILL";
        child.emit("exit", null, "SIGKILL");
      }
      return true;
    };
    return child;
  }

  function makeScriptedHcSpawn(onHello) {
    const children = [];
    const spawnImpl = () => {
      const child = makeHungCliChild();
      const stdin = new EventEmitter();
      stdin.write = (frame) => {
        const req = JSON.parse(String(frame).trim());
        if (typeof onHello === "function") onHello(child, req);
        return true;
      };
      stdin.end = () => {};
      child.stdin = stdin;
      child.stdout.write = (chunk) => {
        child.stdout.emit("data", Buffer.from(String(chunk)));
        return true;
      };
      children.push(child);
      return child;
    };
    return { spawnImpl, children };
  }

  await test("Herdr concurrent open() shares one hc connect child", async () => {
    const mockHc = createMockHcEnvironment({
      "terminal.list": () => ({ terminals: [] }),
      "templates.list": () => ({ templates: [] }),
    });
    const adapter = createHerdrAdapter({
      binResolver: { resolve: (name) => (name === "hc" ? "/mock/hc" : null) },
      spawnImpl: mockHc.spawnImpl,
    });
    try {
      const [first, second] = await Promise.all([adapter.probe(), adapter.probe()]);
      assert.equal(first.available, true);
      assert.equal(second.available, true);
      assert.equal(mockHc.spawns.length, 1, "concurrent open() must reuse one hc connect child");
      assert.equal(mockHc.connections.length, 1);
    } finally {
      adapter.close();
    }
  });

  await test("Herdr hello failure and timeout reap the hc connect child", async () => {
    const failed = makeScriptedHcSpawn((child, req) => {
      child.stdout.write(
        JSON.stringify({
          jsonrpc: "2.0",
          id: req.id,
          error: { code: -32000, message: "hello failed" },
        }) + "\n",
      );
    });
    const failAdapter = createHerdrAdapter({
      binResolver: { resolve: (name) => (name === "hc" ? "/mock/hc" : null) },
      spawnImpl: failed.spawnImpl,
    });
    const failProbe = await failAdapter.probe();
    assert.equal(failProbe.available, false);
    assert.equal(failed.children.length, 1, "hello failure must not spawn a replacement hc connect");
    assert.equal(failed.children[0].signals[0], "SIGTERM");
    failAdapter.close();

    const timed = makeScriptedHcSpawn(() => {});
    const timeoutAdapter = createHerdrAdapter({
      binResolver: { resolve: (name) => (name === "hc" ? "/mock/hc" : null) },
      spawnImpl: timed.spawnImpl,
      helloTimeoutMs: 40,
    });
    const timeoutProbe = await timeoutAdapter.probe();
    assert.equal(timeoutProbe.available, false);
    assert.match(String(timeoutProbe.reason || ""), /timed out|hello/i);
    assert.equal(timed.children.length, 1, "hello timeout must not leave an extra hc connect");
    assert.equal(timed.children[0].signals[0], "SIGTERM");
    await delay(700);
    assert.ok(timed.children[0].signals.includes("SIGKILL"), "hung hc connect escalates to SIGKILL");
    timeoutAdapter.close();
    assert.equal(timed.children.length, 1);
  });

  await test("Herdr close() SIGTERMs a hung hc connect and escalates to SIGKILL", async () => {
    const scripted = makeScriptedHcSpawn(() => {});
    const adapter = createHerdrAdapter({
      binResolver: { resolve: (name) => (name === "hc" ? "/mock/hc" : null) },
      spawnImpl: scripted.spawnImpl,
      helloTimeoutMs: 30_000,
    });
    const pending = adapter.probe();
    await delay(20);
    assert.equal(scripted.children.length, 1);
    adapter.close();
    const res = await pending;
    assert.equal(res.available, false);
    assert.equal(scripted.children[0].signals[0], "SIGTERM");
    await delay(700);
    assert.ok(scripted.children[0].signals.includes("SIGKILL"));
    assert.equal(scripted.children.length, 1, "close() must not spawn another hc connect");
  });

  await test("Herdr close() reaps a hung herdr-app focus child and does not spawn another CLI", async () => {
    const calls = [];
    const child = makeHungCliChild();
    const execFileImpl = (file, args) => {
      calls.push({ file, args: [...args] });
      return child;
    };
    const adapter = createHerdrAdapter({
      binResolver: { resolve: (name) => (name === "herdr-app" ? "/mock/herdr-app" : null) },
      execFileImpl,
    });
    const focusPromise = adapter.focus("term-hung");
    focusPromise.catch(() => {});
    await delay(20);
    assert.equal(calls.length, 1);
    assert.deepEqual(calls[0].args, ["do", "agent.focus", "--terminal", "term-hung"]);
    adapter.close();
    assert.equal(child.signals[0], "SIGTERM");
    await delay(700);
    assert.ok(child.signals.includes("SIGKILL"));
    assert.equal(calls.length, 1, "close() must not spawn another herdr-app CLI");
  });

  await test("Orca close() reaps a hung local CLI child and never issues a remote cancel", async () => {
    const calls = [];
    const child = makeHungCliChild();
    const execFileImpl = (file, args) => {
      calls.push([...args]);
      return child;
    };
    const adapter = createOrcaAdapter({
      bin: "/mock/orca",
      execFileImpl,
    });
    assert.equal(typeof adapter.close, "function");
    const pending = adapter.probe();
    pending.catch(() => {});
    await delay(20);
    assert.ok(calls.length >= 1);
    assert.ok(calls[0].includes("status"));
    assert.equal(
      calls.some((args) => args.includes("worker-stop") || (args[0] === "terminal" && args.includes("close"))),
      false,
    );
    adapter.close();
    assert.equal(child.signals[0], "SIGTERM");
    const callsAtClose = calls.length;
    await delay(700);
    assert.ok(child.signals.includes("SIGKILL"));
    assert.equal(calls.length, callsAtClose, "close() must not issue a remote cancel CLI");
    assert.equal(
      calls.some((args) => args.includes("worker-stop") || args.includes("open")),
      false,
    );
  });

  await test("OPC OS close() reaps a hung local CLI child and never releases the remote stage", async () => {
    const calls = [];
    const child = makeHungCliChild();
    const execFileImpl = (file, args) => {
      calls.push([...args]);
      return child;
    };
    const adapter = createOpcZoomAdapter({
      bin: "/mock/opc-os",
      endpoint: "http://127.0.0.1:9",
      execFileImpl,
    });
    assert.equal(typeof adapter.close, "function");
    const pending = adapter.probe();
    pending.catch(() => {});
    await delay(20);
    assert.ok(calls.length >= 1);
    assert.deepEqual(calls[0].slice(0, 2), ["stage", "list"]);
    adapter.close();
    assert.equal(child.signals[0], "SIGTERM");
    const callsAtClose = calls.length;
    await delay(700);
    assert.ok(child.signals.includes("SIGKILL"));
    assert.equal(calls.length, callsAtClose, "close() must not spawn stage release");
    assert.equal(
      calls.some((args) => args.includes("release")),
      false,
    );
  });
} finally {
  fs.rmSync(tmpRoot, { recursive: true, force: true });
}

if (failures.length > 0) {
  console.error(`\n${failures.length} test(s) failed, ${passed} passed.`);
  process.exit(1);
}
console.log(`\nPASS: all ${passed} hub adapter test suites passed.`);
