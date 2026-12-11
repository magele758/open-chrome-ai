#!/usr/bin/env node
/**
 * Deterministic Doocs → COSE multi-platform publish, no LLM involved.
 * Drives the extension through agent-inbox `bridge_call` jobs (needs Native Host,
 * agentBridgeEnabled, and localhost:* in agentBridgeOrigins; no CDP / 9222).
 *
 *   node tools/doocs-publish.mjs --platforms 微信公众号,知乎,B站,小红书,抖音
 *   node tools/doocs-publish.mjs --platforms ... --open-dialog
 *   node tools/doocs-publish.mjs --platforms ... --confirm [--wait 20]
 *
 * Dry-run does not click 「发布」. Pass --open-dialog or --confirm to open the dialog.
 * A dialog that is already syncing (2026-12-03 collision) aborts before set_checks.
 * Platform names are label prefixes in the COSE dialog. Every other platform that is
 * currently checked gets unchecked, so the selection is exactly --platforms.
 */

import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
  ARTICLE_CLI_EXIT_CODES,
  ARTICLE_ERROR_CODES,
  ARTICLE_STATES,
} from "../extension/flows/article-publish/contracts.js";

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
const EXTENSION_ID_RE = /^[a-p]{32}$/;
const DIALOG = "[role='dialog'], [aria-modal='true'], dialog[open]";

function pagelensHome() {
  return process.env.PAGELENS_HOME || path.join(os.homedir(), ".pagelens");
}

function resolveOptionalExtensionId(flagValue) {
  for (const raw of [flagValue, process.env.PAGELENS_EXTENSION_ID]) {
    const clean = typeof raw === "string" ? raw.trim() : "";
    if (clean && EXTENSION_ID_RE.test(clean)) return clean;
  }
  const candidates = [
    path.resolve(SCRIPT_DIR, "..", "extension", "local-development.json"),
    path.join(pagelensHome(), "config.json"),
  ];
  for (const file of candidates) {
    try {
      const parsed = JSON.parse(fs.readFileSync(file, "utf8"));
      const id = String(parsed?.extensionId || "").trim();
      if (EXTENSION_ID_RE.test(id)) return id;
    } catch {
      // Ignore missing or unreadable local config.
    }
  }
  return "";
}

export function parseArgs(argv) {
  const out = {};
  for (let i = 0; i < argv.length; i += 1) {
    if (!argv[i].startsWith("--")) continue;
    const key = argv[i].slice(2);
    const next = argv[i + 1];
    if (!next || next.startsWith("--")) out[key] = true;
    else {
      out[key] = next;
      i += 1;
    }
  }
  return out;
}

/**
 * Classify the Doocs/COSE publish dialog before any checkbox write.
 * `checkCount === 0` or sync copy means a publish task is already in flight.
 */
export function classifyDoocsDialog(snapshot) {
  const open = Boolean(snapshot?.open);
  if (!open) return { kind: "closed", canSelect: false };
  const text = String(snapshot?.text || "");
  const checkCount = Number(snapshot?.checkCount);
  const syncCopy = text.includes("提交发布任务") || text.includes("同步中") || text.includes("查看草稿");
  if (syncCopy || checkCount === 0) {
    return {
      kind: "sync_in_progress",
      canSelect: false,
      code: ARTICLE_ERROR_CODES.DIALOG_ALREADY_SYNCING,
      state: ARTICLE_STATES.NEEDS_REVIEW,
    };
  }
  if (checkCount > 0) return { kind: "selection", canSelect: true };
  return {
    kind: "sync_in_progress",
    canSelect: false,
    code: ARTICLE_ERROR_CODES.DIALOG_ALREADY_SYNCING,
    state: ARTICLE_STATES.NEEDS_REVIEW,
  };
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function createBridgeCall(extensionId = "") {
  const home = pagelensHome();
  const inboxDir = extensionId
    ? path.join(home, "agent-inbox", extensionId)
    : path.join(home, "agent-inbox");
  const outboxDir = path.join(home, "agent-outbox");
  return async function bridgeCall(tool, args = {}, timeoutMs = 60000) {
    fs.mkdirSync(inboxDir, { recursive: true, mode: 0o700 });
    fs.mkdirSync(outboxDir, { recursive: true, mode: 0o700 });
    const id = crypto.randomUUID();
    const job = {
      id,
      createdAt: new Date().toISOString(),
      action: "bridge_call",
      followUp: true,
      request: { tool, args },
    };
    const jobPath = path.join(inboxDir, `${id}.json`);
    const tmpPath = path.join(inboxDir, `.${id}.${crypto.randomUUID()}.tmp`);
    fs.writeFileSync(tmpPath, JSON.stringify(job), { encoding: "utf8", mode: 0o600 });
    fs.renameSync(tmpPath, jobPath);
    const outPath = path.join(outboxDir, `${id}.json`);
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      if (fs.existsSync(outPath)) {
        try {
          const res = JSON.parse(fs.readFileSync(outPath, "utf8"));
          if (!res.ok) {
            const e = res.error;
            throw new Error(`${tool} 失败: ${typeof e === "string" ? e : `${e?.code || ""} ${e?.message || ""}`}`.trim());
          }
          return res.result;
        } catch (err) {
          if (err instanceof SyntaxError) {
            await sleep(150);
            continue;
          }
          throw err;
        }
      }
      await sleep(300);
    }
    throw new Error(`${tool}: 等待 outbox 超时（确认 Chrome 和 PageLens 扩展已开启文件 inbox）`);
  };
}

function includesWechatPlatform(wanted) {
  return (wanted || []).some((name) => /微信|公众号|wechat|weixin/i.test(String(name || "")));
}

function syncAbortPayload(tabId) {
  return {
    ok: false,
    state: ARTICLE_STATES.NEEDS_REVIEW,
    code: ARTICLE_ERROR_CODES.DIALOG_ALREADY_SYNCING,
    kind: "sync_in_progress",
    canSelect: false,
    tabId,
  };
}

const CONFIRM_ATTR = "data-pagelens-doocs-confirm";

function confirmSelectorFor(nonce) {
  return `[role='dialog'] [${CONFIRM_ATTR}=${JSON.stringify(nonce)}], [aria-modal='true'] [${CONFIRM_ATTR}=${JSON.stringify(nonce)}], dialog[open] [${CONFIRM_ATTR}=${JSON.stringify(nonce)}]`;
}

async function readDialogSnapshot(runJs, nonce = "") {
  const token = nonce || crypto.randomUUID();
  const snapshot = await runJs(`const sel = ${JSON.stringify(DIALOG)};
const attr = ${JSON.stringify(CONFIRM_ATTR)};
const token = ${JSON.stringify(token)};
for (const old of document.querySelectorAll("[" + attr + "]")) old.removeAttribute(attr);
const dialogs = [...document.querySelectorAll(sel)].filter((e) => e.getBoundingClientRect().width > 0);
const dialogCount = dialogs.length;
if (dialogCount > 1) {
  return { open: true, dialogCount, checkCount: 0, text: "检测到多个可见对话框，中止操作", checkedLabels: [], confirmFound: false, confirmNonce: token };
}
const root = dialogCount === 1 ? dialogs[0] : null;
const open = Boolean(root);
const boxes = open ? [...root.querySelectorAll("button[role='checkbox'], input[type='checkbox'], [role='checkbox']")] : [];
const checkCount = boxes.length;
const text = open ? String(root.innerText || "").trim().slice(0, 2000) : "";
const checkedLabels = boxes
  .filter((el) => el.checked === true || el.getAttribute("aria-checked") === "true" || el.getAttribute("data-state") === "checked")
  .map((el) => {
    const label = el.closest("label") || el.parentElement;
    return String(el.getAttribute("aria-label") || label?.innerText || el.innerText || "").replace(/\\s+/g, " ").trim();
  })
  .filter((lbl) => lbl && lbl !== "全选");
let confirmFound = false;
if (open) {
  const buttons = [...root.querySelectorAll("button, [role='button']")].filter((b) => b.getBoundingClientRect().width > 0);
  const confirmBtn = buttons.find((b) => String(b.innerText || b.textContent || "").replace(/\\s+/g, " ").trim() === "确定");
  if (confirmBtn) {
    confirmBtn.setAttribute(attr, token);
    confirmFound = true;
  }
}
return { open, dialogCount, checkCount, text, checkedLabels, confirmFound, confirmNonce: token };`);
  return {
    open: Boolean(snapshot?.open),
    dialogCount: Number(snapshot?.dialogCount ?? (snapshot?.open ? 1 : 0)),
    checkCount: Number(snapshot?.checkCount ?? 0),
    text: String(snapshot?.text || ""),
    checkedLabels: Array.isArray(snapshot?.checkedLabels) ? snapshot.checkedLabels : null,
    confirmFound: snapshot?.confirmFound,
    confirmNonce: String(snapshot?.confirmNonce || token),
  };
}

/**
 * Run one publish attempt. Returns a process exit code. Does not exit the process.
 * `deps.bridgeCall` / `deps.write` exist so tests can prove set_checks is skipped.
 */
export async function runDoocsPublish(args, deps = {}) {
  const extId = resolveOptionalExtensionId(args["extension-id"]);
  const call = deps.bridgeCall || createBridgeCall(extId);
  const pause = deps.sleep || sleep;
  const write = deps.write || ((line) => console.log(line));
  const wanted = String(args.platforms || "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  if (!wanted.length) throw new Error("--platforms 必填，如 微信公众号,知乎,B站,小红书,抖音");
  const confirm = args.confirm === true;
  const allowLegacyWechat = args["allow-legacy-wechat"] === true;
  if (confirm && includesWechatPlatform(wanted) && !allowLegacyWechat) {
    write(JSON.stringify({
      ok: false,
      verified: false,
      state: ARTICLE_STATES.NEEDS_REVIEW,
      code: ARTICLE_ERROR_CODES.LEGACY_AUTO_WRITE_DISABLED,
      platforms: wanted,
      error: "微信公众号已迁移至独立回读工作流（article-publish.mjs / article_fill_draft），旧 Doocs --confirm 默认禁止包含微信公众号；如确需排障请显式传 --allow-legacy-wechat。",
    }, null, 2));
    return ARTICLE_CLI_EXIT_CODES.FAILED;
  }
  const allowOpen = args["open-dialog"] === true || confirm;
  const waitSec = Number(args.wait || 20);
  const urlPart = String(args["tab-url-includes"] || "localhost:8080");

  const tabs = await call("list_tabs", { query: urlPart });
  const tab = (tabs || []).find((t) => String(t.url).includes(urlPart));
  if (!tab) throw new Error(`没有找到 URL 含 ${urlPart} 的标签页`);
  const tabId = tab.id;
  const runJs = async (code) => (await call("run_js", { tabId, code }))?.result;

  let snapshot = await readDialogSnapshot(runJs);
  let gate = classifyDoocsDialog(snapshot);
  if (gate.kind === "sync_in_progress") {
    write(JSON.stringify(syncAbortPayload(tabId), null, 2));
    return ARTICLE_CLI_EXIT_CODES.NEEDS_REVIEW;
  }

  if (!gate.canSelect) {
    if (!allowOpen) {
      write(JSON.stringify({
        ok: false,
        kind: "closed",
        canSelect: false,
        tabId,
        note: "dry-run：未点击「发布」。仅当传入 --open-dialog 或 --confirm 时才会打开对话框",
      }, null, 2));
      return ARTICLE_CLI_EXIT_CODES.OK;
    }
    await call("trusted_click", { tabId, text: "发布" });
    snapshot = await readDialogSnapshot(runJs);
    gate = classifyDoocsDialog(snapshot);
    if (gate.kind === "sync_in_progress") {
      write(JSON.stringify(syncAbortPayload(tabId), null, 2));
      return ARTICLE_CLI_EXIT_CODES.NEEDS_REVIEW;
    }
    if (!gate.canSelect) {
      try {
        await call("wait_for", { tabId, selector: "[role='dialog'] button[role='checkbox']", timeoutMs: 15000 });
      } catch (err) {
        snapshot = await readDialogSnapshot(runJs);
        gate = classifyDoocsDialog(snapshot);
        if (gate.kind === "sync_in_progress") {
          write(JSON.stringify(syncAbortPayload(tabId), null, 2));
          return ARTICLE_CLI_EXIT_CODES.NEEDS_REVIEW;
        }
        throw err;
      }
      snapshot = await readDialogSnapshot(runJs);
      gate = classifyDoocsDialog(snapshot);
      if (gate.kind === "sync_in_progress") {
        write(JSON.stringify(syncAbortPayload(tabId), null, 2));
        return ARTICLE_CLI_EXIT_CODES.NEEDS_REVIEW;
      }
    }
  }

  if (!gate.canSelect) {
    write(JSON.stringify({
      ok: false,
      state: ARTICLE_STATES.NEEDS_REVIEW,
      code: ARTICLE_ERROR_CODES.DIALOG_ALREADY_SYNCING,
      kind: gate.kind,
      canSelect: false,
      tabId,
      error: "对话框未进入可选状态，未调用 set_checks",
    }, null, 2));
    return ARTICLE_CLI_EXIT_CODES.NEEDS_REVIEW;
  }

  await call("set_checks", { tabId, labels: wanted, checked: true });

  const listed = await call("set_checks", { tabId });
  const lower = (s) => s.toLowerCase();
  const isWanted = (label) => wanted.some((w) => lower(label).startsWith(lower(w)));
  const extras = (listed?.items || [])
    .filter((it) => it.checked && it.label && it.label !== "全选" && !isWanted(it.label))
    .map((it) => it.label);
  if (extras.length) await call("set_checks", { tabId, labels: extras, checked: false, exact: true });

  const finalItems = (await call("set_checks", { tabId })).items;
  const checked = finalItems.filter((it) => it.checked && it.label !== "全选").map((it) => it.label);
  const missing = wanted.filter((w) => !checked.some((c) => lower(c).startsWith(lower(w))));
  const unexpected = checked.filter((c) => !isWanted(c));
  const report = { tabId, wanted, checked, missing, unexpected, confirmed: false };

  if (missing.length || unexpected.length) {
    write(JSON.stringify({ ...report, error: "勾选结果与期望不一致，未点击确定" }, null, 2));
    return 2;
  }
  if (!confirm) {
    write(JSON.stringify({ ...report, note: "dry-run：未点击确定，加 --confirm 才会发布" }, null, 2));
    return ARTICLE_CLI_EXIT_CODES.OK;
  }

  if (includesWechatPlatform(checked) && !allowLegacyWechat) {
    write(JSON.stringify({
      ...report,
      ok: false,
      verified: false,
      state: ARTICLE_STATES.NEEDS_REVIEW,
      code: ARTICLE_ERROR_CODES.LEGACY_AUTO_WRITE_DISABLED,
      error: "勾选结果命中了微信公众号，旧 Doocs --confirm 默认禁止包含微信公众号；如确需排障请显式传 --allow-legacy-wechat。",
    }, null, 2));
    return ARTICLE_CLI_EXIT_CODES.FAILED;
  }

  const confirmNonce = crypto.randomUUID();
  snapshot = await readDialogSnapshot(runJs, confirmNonce);
  gate = classifyDoocsDialog(snapshot);
  if (gate.kind === "sync_in_progress" || !gate.canSelect || snapshot.dialogCount !== 1) {
    write(JSON.stringify(syncAbortPayload(tabId), null, 2));
    return ARTICLE_CLI_EXIT_CODES.NEEDS_REVIEW;
  }
  if (Array.isArray(snapshot.checkedLabels)) {
    const liveChecked = snapshot.checkedLabels.filter((lbl) => lbl && lbl !== "全选");
    if (includesWechatPlatform(liveChecked) && !allowLegacyWechat) {
      write(JSON.stringify({
        ...report,
        liveChecked,
        ok: false,
        verified: false,
        state: ARTICLE_STATES.NEEDS_REVIEW,
        code: ARTICLE_ERROR_CODES.LEGACY_AUTO_WRITE_DISABLED,
        error: "确认前实时对话框勾选命中了微信公众号，已中止点击确定。",
      }, null, 2));
      return ARTICLE_CLI_EXIT_CODES.FAILED;
    }
    const liveMissing = wanted.filter((w) => !liveChecked.some((c) => lower(c).startsWith(lower(w))));
    const liveUnexpected = liveChecked.filter((c) => !isWanted(c));
    if (liveMissing.length || liveUnexpected.length) {
      write(JSON.stringify({
        ...report,
        liveChecked,
        liveMissing,
        liveUnexpected,
        ok: false,
        verified: false,
        state: ARTICLE_STATES.NEEDS_REVIEW,
        error: "确认前对话框实时勾选已漂移，未点击确定。",
      }, null, 2));
      return 2;
    }
  }
  if (snapshot.confirmFound === false) {
    write(JSON.stringify({
      ...report,
      ok: false,
      verified: false,
      state: ARTICLE_STATES.NEEDS_REVIEW,
      error: "当前发布对话框内未找到可见「确定」按钮，拒绝全页按文案点击。",
    }, null, 2));
    return ARTICLE_CLI_EXIT_CODES.NEEDS_REVIEW;
  }

  await call("trusted_click", { tabId, selector: confirmSelectorFor(snapshot.confirmNonce) });
  report.confirmed = true;
  const deadline = Date.now() + waitSec * 1000;
  let after = null;
  while (Date.now() < deadline) {
    await pause(2500);
    after = await runJs(
      `const t = s => [...document.querySelectorAll(s)].map(e => (e.innerText || '').trim()).filter(Boolean);
return { dialogOpen: [...document.querySelectorAll(${JSON.stringify(DIALOG)})].some(e => e.getBoundingClientRect().width > 0),
  dialogText: t(${JSON.stringify(DIALOG)}).join('\\n').slice(0, 1500),
  toasts: t("[data-sonner-toast], [role='status'], [role='alert'], .toast, .el-message, .ant-message").slice(0, 10) }`,
    );
  }
  write(JSON.stringify({
    ...report,
    ok: false,
    verified: false,
    state: ARTICLE_STATES.NEEDS_REVIEW,
    legacyBridge: true,
    note: "已点击确定并派发旧 COSE 同步，但本脚本不做独立平台回读核验；请改用 article-publish.mjs / article_status 核验草稿箱。",
    after,
  }, null, 2));
  return ARTICLE_CLI_EXIT_CODES.NEEDS_REVIEW;
}

async function main() {
  const code = await runDoocsPublish(parseArgs(process.argv.slice(2)));
  if (code) process.exit(code);
}

function invokedAsCli() {
  const entry = process.argv[1];
  if (!entry) return false;
  try {
    return import.meta.url === pathToFileURL(path.resolve(entry)).href;
  } catch {
    return false;
  }
}

if (invokedAsCli()) {
  main().catch((err) => {
    console.error(err?.message || err);
    process.exit(ARTICLE_CLI_EXIT_CODES.FAILED);
  });
}
