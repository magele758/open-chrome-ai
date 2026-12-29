import assert from "node:assert/strict";
import { test } from "node:test";
import { buildEgressPolicy, checkEgress, checkSensitivePaths, runJsDestinations } from "../lib/agent/egress.js";
import { createTabGate, lockModeForTool } from "../lib/agent/tab-gate.js";
import { interceptToolOutput } from "../lib/agent/tool-guardian.js";
import { approvalKey, createApprovalQueue, memoryAdapter } from "../lib/agent/trust/approval-queue.js";
import { capsuleCovers, emptyCapsule, narrowCapsule, normalizeCapsule } from "../lib/agent/trust/capsule.js";
import { decideToolCall } from "../lib/agent/trust/decide.js";
import { matchIrreversible } from "../lib/agent/trust/irreversible.js";
import { READ_ONLY_TOOLS, toolCategory } from "../lib/agent/trust/tool-classes.js";
import { createAgentTools, resolveHitlTargetUrl } from "../lib/agent/tools.js";

const sourceUrl = "https://docs.example.com/form";
const checkoutUrl = "https://shop.example.com/checkout";

test("checkout checks include batched input, checkboxes, hovers, and JEV", async () => {
  for (const toolName of ["input_batch", "set_checks", "hover", "jev_run_task"]) {
    const targetUrl = await resolveHitlTargetUrl(toolName, { tabId: 2 }, {
      getTabUrl(tabId) {
        assert.equal(tabId, 2);
        return checkoutUrl;
      },
    });
    assert.equal(targetUrl, checkoutUrl, toolName);
    assert.equal(matchIrreversible(toolName, {}, {}, { targetUrl })?.id, "checkout_pay", toolName);
    assert.equal(matchIrreversible(toolName, {}, {}, { targetUrl: sourceUrl }), null, toolName);
  }
});

test("input batches scan action text while keeping ordinary form and canvas input", () => {
  const action = (steps, settings = {}) => matchIrreversible("input_batch", { steps }, settings)?.id ?? null;
  const ordinary = [
    { op: "click", x: 31, y: 42 },
    { op: "hover", text: "发布历史" },
    { op: "type", text: "备注", value: "画布说明" },
    { op: "keys", keys: ["Mod+A", "Delete"] },
    { op: "drag", from: { x: 31, y: 42 }, to: { x: 90, y: 80 } },
  ];
  for (const [step, expected] of [
    [{ op: "click", text: "发布文章" }, "publish_send"],
    [{ op: "click", label: "Delete selected records" }, "delete"],
    [{ op: "type", target: { text: "发送" }, value: "Hello" }, "publish_send"],
    [{ op: "type", value: "确认订单" }, "publish_send"],
    [{ op: "keys", targetText: "清空", keys: ["Enter"] }, "delete"],
    [{ op: "keys", target: { label: "Place your order" }, keys: ["Enter"] }, "publish_send"],
    [{ op: "click", text: `${"x".repeat(250)} Delete` }, "delete"],
  ]) {
    assert.equal(action([...ordinary, null, step]), expected, JSON.stringify(step));
  }
  assert.equal(action(ordinary), null);
  assert.equal(action({ 0: { op: "click", text: "发布" }, length: 1 }), null);
  assert.equal(action([{ op: "click", text: "Publish" }], { irreversibleActions: { publish_send: false } }), null);
  assert.equal(action([{ op: "click", text: "Delete" }], { irreversibleActions: { delete: false } }), null);
});

test("approval keys keep legacy serialization and bind every supplied scope field", async () => {
  const toolName = "click";
  const args = { b: 2, a: { z: 1, y: 0 } };
  const legacyKey = 'click:{"a":{"y":0,"z":1},"b":2}';
  for (const scope of [undefined, null, {}, { targetUrl: "", tabId: null, turnEpoch: undefined }]) {
    assert.equal(approvalKey(toolName, args, scope), legacyKey);
  }

  const scope = { targetUrl: checkoutUrl, tabId: 4, taintLevel: "clean", turnEpoch: 0 };
  const reordered = { turnEpoch: 0, taintLevel: "clean", tabId: 4, targetUrl: checkoutUrl };
  const differentScopes = [
    null,
    { ...scope, targetUrl: checkoutUrl + "/next" },
    { ...scope, tabId: 8 },
    { ...scope, taintLevel: "high" },
    { ...scope, turnEpoch: 1 },
  ];
  assert.equal(approvalKey(toolName, args, scope), approvalKey(toolName, args, reordered));
  assert.notEqual(approvalKey(toolName, args, { turnEpoch: 0 }), legacyKey);

  const queue = createApprovalQueue();
  const principal = "panel:1:example";
  const approved = await queue.enqueue({ toolName, args, principal, scope });
  assert.equal((await queue.enqueue({ toolName, args, principal, scope: reordered })).id, approved.id);
  await queue.resolve(approved.id, true);
  const rejected = await queue.enqueue({ toolName, args, principal, scope });
  await queue.resolve(rejected.id, false);

  for (const other of differentScopes) {
    assert.notEqual(approvalKey(toolName, args, other), approvalKey(toolName, args, scope));
    assert.equal(await queue.consumeApproved(toolName, args, { principal, scope: other }), null);
    assert.equal(await queue.consumeRejected(toolName, args, { principal, scope: other }), null);
  }
  assert.equal(await queue.consumeApproved(toolName, args, { principal: "another", scope }), null);
  assert.equal((await queue.consumeApproved(toolName, args, { principal, scope: reordered })).id, approved.id);
  assert.equal((await queue.consumeRejected(toolName, args, { principal, scope: reordered })).id, rejected.id);
  assert.equal(await queue.consumeApproved(toolName, args, { principal, scope }), null);
  assert.equal(await queue.consumeRejected(toolName, args, { principal, scope }), null);

  const legacy = await queue.enqueue({ toolName, args, principal });
  await queue.resolve(legacy.id, true);
  assert.equal(await queue.consumeApproved(toolName, args, { principal, scope }), null);
  assert.equal((await queue.consumeApproved(toolName, args, { principal })).id, legacy.id);
});

test("queue evicts expired, used, and rejected entries ahead of active entries", async () => {
  for (const status of ["expired", "used", "rejected"]) {
    const storage = memoryAdapter([
      { id: "pending", status: "pending", createdAt: 90 },
      { id: "approved", status: "approved", createdAt: 90 },
      { id: "evictable", status: status === "expired" ? "pending" : status, createdAt: status === "expired" ? 10 : 95 },
    ]);
    const queue = createApprovalQueue({ storage, max: 3, now: () => 100, ttlMs: 50 });
    const newEntry = await queue.enqueue({ toolName: "click", args: { text: "Confirm" } });
    assert.deepEqual((await storage.load()).map(({ id }) => id), ["pending", "approved", newEntry.id], status);
  }
});

test("pending queue capacity allows deduplication and rejects distinct work atomically", async () => {
  const storage = memoryAdapter();
  const queue = createApprovalQueue({ storage, max: 2 });
  const draft = (index) => ({ toolName: "click", args: { index } });
  const first = await queue.enqueue(draft(1));
  const results = await Promise.allSettled([queue.enqueue(draft(2)), queue.enqueue(draft(3))]);
  assert.equal(results.filter(({ status }) => status === "fulfilled").length, 1);
  assert.equal(results.find(({ status }) => status === "rejected").reason.code, "APPROVAL_QUEUE_FULL");
  const existing = await storage.load();
  assert.equal(existing.length, 2);
  assert.equal(existing[0].id, first.id);
  assert.equal((await queue.enqueue(draft(1))).id, first.id);
  await assert.rejects(queue.enqueue(draft(4)), { code: "APPROVAL_QUEUE_FULL" });
  assert.deepEqual(await storage.load(), existing);
});

test("steering rejects old and unversioned pending entries for the selected session", async () => {
  let now = 100;
  const queue = createApprovalQueue({ now: () => now });
  const enqueue = (index, sessionId, scope) => queue.enqueue({ toolName: "click", args: { index }, sessionId, scope });
  const old = await enqueue(1, "session-a", { turnEpoch: 0 });
  const legacy = await enqueue(2, "session-a");
  const current = await enqueue(3, "session-a", { turnEpoch: 2 });
  const future = await enqueue(4, "session-a", { turnEpoch: 3 });
  const another = await enqueue(1, "session-ab", { turnEpoch: 0 });
  assert.notEqual(another.id, old.id);
  const resolved = await enqueue(6, "session-a", { turnEpoch: 1 });
  await queue.resolve(resolved.id, true);

  now += 10;
  assert.equal(await queue.invalidateSessionEpoch("session-a", 2), 2);
  for (const entry of [old, legacy]) {
    const stopped = await queue.get(entry.id);
    assert.equal(stopped.status, "rejected");
    assert.equal(stopped.reason, "superseded_by_steer");
    assert.equal(stopped.resolvedAt, now);
    assert.equal(await queue.resolve(entry.id, true), null);
  }
  for (const entry of [current, future, another]) {
    assert.equal((await queue.get(entry.id)).status, "pending");
  }
  assert.equal((await queue.get(resolved.id)).status, "approved");
  assert.equal(await queue.consumeApproved("click", { index: 6 }, { scope: { turnEpoch: 2 } }), null);
  assert.equal(await queue.invalidateSessionEpoch("session-a", 2), 0);
});

test("narrowCapsule copies grants and removes revoked domains, aliases, and actions", () => {
  const original = normalizeCapsule({
    principal: "agent",
    actions: ["input", "publish", "download", "shell"],
    origins: ["github.com", "docs.example.com"],
    urls: ["https://github.com/notes", "https://docs.example.com/form"],
    navigateOrigins: ["github.com", "assets.example.net"],
    navigateUrls: ["https://gist.github.com/doc", "https://assets.example.net/a"],
    platforms: ["github"],
    recipients: ["writer@example.com"],
    paths: ["/tmp/docs"],
    commands: ["npm test"],
    widened: true,
  });
  const snapshot = structuredClone(original);
  for (const value of Object.values(original)) {
    if (Array.isArray(value)) Object.freeze(value);
  }
  Object.freeze(original);

  const narrow = narrowCapsule(original, { revokeActions: ["publish", "shell"], revokeOrigins: ["https://gist.github.com/"] });
  assert.equal(narrow.principal, "agent");
  assert.equal(narrow.widened, true);
  assert.deepEqual(narrow.actions, ["input", "download"]);
  assert.deepEqual(narrow.origins, ["docs.example.com"]);
  assert.deepEqual(narrow.urls, [sourceUrl]);
  assert.deepEqual(narrow.navigateOrigins, ["assets.example.net"]);
  assert.deepEqual(narrow.navigateUrls, ["https://assets.example.net/a"]);
  assert.deepEqual(narrow.platforms, []);
  assert.deepEqual(narrow.commands, []);
  assert.deepEqual(narrow.paths, original.paths);
  assert.notEqual(narrow.paths, original.paths);
  assert.equal(capsuleCovers(narrow, { toolName: "run_shell", args: { command: "npm test" } }).covered, false);
  const policy = buildEgressPolicy({ capsule: normalizeCapsule(narrow) });
  assert.equal(policy.isNavigateAllowed("https://gist.github.com/doc"), false);
  assert.equal(policy.isAllowed(sourceUrl), true);
  assert.deepEqual(narrowCapsule(original, { clearAll: true }), emptyCapsule("agent"));
  assert.deepEqual(narrowCapsule(null), emptyCapsule());
  assert.deepEqual(narrowCapsule(original), snapshot);
  assert.deepEqual(original, snapshot);
});

test("sensitive file writes and edits hard-deny even in autonomous mode", () => {
  for (const toolName of ["write_file", "edit_file"]) {
    for (const path of ["~/.ssh/config", "~/.aws/credentials", "/tmp/project/.env.local", "/tmp/project/.git-credentials"]) {
      const args = { path };
      const result = checkSensitivePaths(toolName, args);
      assert.equal(result.ok, false, path);
      assert.equal(result.hard, true);
      assert.equal(result.path, path);
      const decision = decideToolCall({ toolName, args, sessionOverride: true, hitlMode: "autonomous" });
      assert.equal(decision.decision, "deny");
      assert.equal(decision.code, "SENSITIVE_PATH");
    }
    assert.deepEqual(checkSensitivePaths(toolName, { path: "/tmp/project/notes.md" }), { ok: true });
    assert.equal(checkSensitivePaths(toolName, { root: "~/.ssh", rel: "config" }).hard, true);
    assert.equal(checkSensitivePaths(toolName, { root: "/tmp/project", rel: ".env.local" }).hard, true);
    assert.deepEqual(checkSensitivePaths(toolName, { root: "/tmp/project", rel: "notes.md" }), { ok: true });
  }
});

test("run_js independently checks static and unresolved network destinations", () => {
  const policy = buildEgressPolicy({ sourceUrl });
  const inspect = (code) => checkEgress("run_js", { code }, { policy, targetUrl: sourceUrl });
  for (const code of [
    "fetch(targetUrl); fetch('/assets')",
    "const path = '/assets'; fetch(targetUrl)",
    "fetch('/assets'); window.open(targetUrl)",
    "fetch('/assets/' + section)",
    "fetch(`/assets/${section}`)",
  ]) {
    assert.equal(runJsDestinations(code, sourceUrl).dynamic, true, code);
    const result = inspect(code);
    assert.equal(result.ok, false, code);
    assert.equal(result.channel, "script_network");
  }
  assert.deepEqual(runJsDestinations("return document.title", sourceUrl), { network: false, urls: [], dynamic: false });
  assert.equal(inspect("fetch('/assets')").ok, true);
  assert.equal(inspect("fetch('/assets'); fetch('https://docs.example.com/info')").ok, true);
  assert.equal(runJsDestinations("fetch('/assets')").dynamic, true);
});

test("lock-required tools propagate resolver errors without executing", async () => {
  const unavailable = new Error("tab unavailable");
  let resolves = 0;
  let executes = 0;
  const gate = createTabGate();
  const wrapped = gate.wrapTools(["click", "get_page_info"].map((name) => ({
    name,
    async execute() { executes += 1; },
  })), {
    resolveTabId() {
      resolves += 1;
      throw unavailable;
    },
    getWindowId() { assert.fail("tab resolution should run before window resolution"); },
  });
  assert.equal(lockModeForTool("click").tabMode, "exclusive");
  assert.equal(lockModeForTool("get_page_info").tabMode, "shared");
  for (const tool of wrapped) await assert.rejects(tool.execute({}), (error) => error === unavailable);
  assert.equal(resolves, wrapped.length);
  assert.equal(executes, 0);
});

test("session artifacts remain accessible through createAgentTools without a tab", async () => {
  const tools = createAgentTools({
    getSessionId: () => "tab-free-session",
    getTabId() { assert.fail("artifact search must not resolve a tab"); },
    settings: {},
  });
  const artifacts = tools.find(({ name }) => name === "search_tool_artifact");
  assert.equal(await artifacts.execute({ list: true }), "artifacts returned=0");
  assert.equal(lockModeForTool("search_history").tabMode, "none");
  assert.equal(lockModeForTool("list_companion_extensions").tabMode, "shared");
});

test("visual history recall is read-only, lock-free, and skipped by the guardian", async () => {
  const name = "recall_visual_history";
  assert.equal(READ_ONLY_TOOLS.has(name), true);
  assert.equal(toolCategory(name), "read");
  assert.equal(decideToolCall({ toolName: name, attended: false, taint: "high" }).decision, "allow");
  assert.deepEqual(lockModeForTool(name), { tabMode: "none", needsFocus: false, needsClipboard: false });
  const [recall] = createTabGate().wrapTools([{ name, async execute() { return "frames"; } }], {
    resolveTabId() { assert.fail("recall must not resolve a tab"); },
    getWindowId() { assert.fail("recall must not resolve a window"); },
  });
  assert.equal(await recall.execute({}), "frames");
  const content = "frame summary ".repeat(1000);
  assert.deepEqual(await interceptToolOutput({ toolName: name, content, threshold: 40 }), {
    intercepted: false, content, originalLength: content.length,
  });
});

test("archive failure returns only a bounded, balanced preview and a notice", async (t) => {
  const warnings = t.mock.method(console, "warn", () => {});
  const sessionId = { toString() { throw new Error("archive unavailable"); } };
  const content = `<untrusted_page source="extract_page">\n${"Example body. ".repeat(800)}tail outside preview\n</untrusted_page>`;
  const toolName = "extract_page";
  const previewChars = 80;
  const options = { toolName, content, threshold: 100, sessionId };
  const result = await interceptToolOutput({ ...options, previewChars });
  assert.equal(result.intercepted, true);
  assert.equal(result.archiveFailed, true);
  assert.equal(result.originalLength, content.length);
  assert.equal(result.handle, undefined);
  assert.equal(result.manifest, undefined);
  assert.match(result.content, /归档失败/);
  assert.equal(result.content.includes("tail outside preview"), false);
  const wrapper = result.content.match(/<untrusted_page\b[\s\S]*?<\/untrusted_page>/)?.[0];
  assert.equal(wrapper, `${content.slice(0, previewChars).trim()}\n</untrusted_page>`);
  assert.equal((result.content.match(/<\/untrusted_page>/g) || []).length, 1);
  const tiny = await interceptToolOutput({ ...options, previewChars: 6 });
  assert.equal(tiny.archiveFailed, true);
  assert.doesNotMatch(tiny.content, /<\/?untrusted/);
  assert.equal(warnings.mock.callCount(), 2);
});
