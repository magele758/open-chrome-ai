/**
 * Shared Doocs MD source extraction, platform splitting, safeguarded COSE dialog sync,
 * and plain-language result summaries. Runs in both Chrome Service Worker and Node 22.
 */

import { plReadRenderedHtml } from "../../lib/bridge/editor-fns.js";
import { inject as defaultInject } from "../../lib/chrome.js";
import {
  ARTICLE_CLI_EXIT_CODES,
  ARTICLE_ERROR_CODES,
  ARTICLE_STATES,
} from "./contracts.js";

export const DEFAULT_DOOCS_URL_INCLUDES = "localhost:8080";
export const DEFAULT_DOOCS_SELECTOR = "#output";
export const DOOCS_DIALOG_SELECTOR = "[role='dialog'], [aria-modal='true'], dialog[open]";
export const DOOCS_CONFIRM_ATTR = "data-pagelens-doocs-confirm";

const WECHAT_LABEL_RE = /微信|公众号|wechat|weixin/i;
const GENERIC_DOOCS_TITLE_RE = /^(?:doocs|md|markdown|微信\s*markdown\s*编辑器|doocs\s*md)$/i;

function inputError(message, code = ARTICLE_ERROR_CODES.INVALID_INPUT) {
  const err = new Error(message);
  err.code = code;
  return err;
}

export function isWechatPlatformLabel(label) {
  return WECHAT_LABEL_RE.test(String(label || "").trim());
}

/**
 * Normalize platform names from array or comma/Chinese-comma/newline string.
 * Deduplicates while preserving order.
 */
export function normalizePlatformList(raw) {
  const list = Array.isArray(raw)
    ? raw
    : typeof raw === "string"
      ? raw.split(/[,，、\n;；]+/)
      : [];
  const out = [];
  const seen = new Set();
  for (const item of list) {
    const clean = String(item || "").trim();
    if (!clean) continue;
    const key = clean.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(clean);
  }
  return out;
}

/** Split requested platforms into WeChat (Phase 1 verified draft) vs other platforms (Doocs COSE). */
export function splitArticlePlatforms(raw, { defaultToWechat = true } = {}) {
  let platforms = normalizePlatformList(raw);
  if (!platforms.length && defaultToWechat) platforms = ["微信公众号"];
  const wechatLabels = [];
  const otherPlatforms = [];
  for (const name of platforms) {
    if (isWechatPlatformLabel(name)) wechatLabels.push(name);
    else otherPlatforms.push(name);
  }
  return {
    platforms,
    hasWechat: wechatLabels.length > 0,
    wechatLabels,
    otherPlatforms,
  };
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

/** Injected into the Doocs tab to infer a fallback article title from #output headings. */
export function plReadDoocsTitle(selector = "#output") {
  const clean = (s) => String(s || "").replace(/\s+/g, " ").trim().slice(0, 120);
  const root = document.querySelector(String(selector || "#output")) || document.body;
  if (root) {
    for (const tag of ["h1", "h2"]) {
      const heading = root.querySelector(tag);
      const text = clean(heading?.innerText || heading?.textContent || "");
      if (text && text.length >= 2) return { title: text, source: tag };
    }
  }
  const docTitle = clean(document.title || "");
  if (docTitle) return { title: docTitle, source: "document.title" };
  return { title: "", source: "" };
}

function cleanInferredTitle(raw) {
  const title = String(raw || "").replace(/\s+/g, " ").trim();
  if (!title || GENERIC_DOOCS_TITLE_RE.test(title)) return "";
  return title;
}

/**
 * Locate the open Doocs tab and extract inline-styled HTML (stripped of <script>/<style>/id/data-*)
 * plus an optional inferred title. Never sends raw HTML through an LLM.
 */
export async function readArticleFromDoocsTab(
  {
    sourceTabId = null,
    tabUrlIncludes = DEFAULT_DOOCS_URL_INCLUDES,
    sourceSelector = DEFAULT_DOOCS_SELECTOR,
    removeSelectors = undefined,
  } = {},
  {
    tabs = globalThis.chrome?.tabs,
    inject = defaultInject,
    authorizeTab = null,
    listTabs = null,
  } = {},
) {
  const urlPart = String(tabUrlIncludes || DEFAULT_DOOCS_URL_INCLUDES).trim() || DEFAULT_DOOCS_URL_INCLUDES;
  const selector = String(sourceSelector || DEFAULT_DOOCS_SELECTOR).trim() || DEFAULT_DOOCS_SELECTOR;

  let tab = null;
  if (sourceTabId != null && sourceTabId !== "") {
    const id = Number(sourceTabId);
    if (!Number.isInteger(id) || id < 1) throw inputError("sourceTabId 必须是正整数。");
    tab = authorizeTab ? await authorizeTab(id) : await tabs?.get?.(id);
  } else {
    const allTabs = listTabs
      ? await listTabs(urlPart)
      : await tabs?.query?.({});
    const matches = (Array.isArray(allTabs) ? allTabs : []).filter((t) =>
      String(t?.url || "").includes(urlPart),
    );
    tab = matches.find((t) => t.active) || matches[0] || null;
    if (tab && authorizeTab) tab = await authorizeTab(tab.id);
  }

  if (!tab?.id) {
    throw inputError(
      `没有找到已打开的 Doocs 渲染标签页（网址含 ${urlPart}）。请先在 Chrome 打开 ${urlPart} 并渲染好文章，或直接提供 wechatHtml / htmlFile。`,
    );
  }

  const rendered = await inject(tab.id, plReadRenderedHtml, [
    {
      selector,
      ...(Array.isArray(removeSelectors) && removeSelectors.length ? { removeSelectors } : {}),
    },
  ]);
  if (!rendered?.ok || !String(rendered.html || "").trim()) {
    throw inputError(
      `未能从 ${tab.url || `标签 ${tab.id}`} 的 ${selector} 读取到已渲染正文：${rendered?.error || "内容为空"}`,
    );
  }

  let inferredTitle = "";
  let titleSource = "";
  try {
    const titleRes = await inject(tab.id, plReadDoocsTitle, [selector]);
    const cleaned = cleanInferredTitle(titleRes?.title);
    if (cleaned) {
      inferredTitle = cleaned;
      titleSource = String(titleRes?.source || "");
    }
  } catch {
    // Title inference is best-effort; explicit title still works.
  }

  return {
    tabId: tab.id,
    tabUrl: String(tab.url || ""),
    selector,
    wechatHtml: String(rendered.html),
    inferredTitle,
    titleSource,
    stats: rendered.stats || null,
  };
}

function randomNonce() {
  if (typeof globalThis.crypto?.randomUUID === "function") return globalThis.crypto.randomUUID();
  return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}

export function doocsConfirmSelectorFor(token) {
  return `[${DOOCS_CONFIRM_ATTR}='${String(token).replace(/[^a-zA-Z0-9_-]/g, "")}']`;
}

export function buildDoocsDialogSnapshotCode(token = "") {
  return `const sel = ${JSON.stringify(DOOCS_DIALOG_SELECTOR)};
const attr = ${JSON.stringify(DOOCS_CONFIRM_ATTR)};
const token = ${JSON.stringify(String(token || ""))};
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
return { open, dialogCount, checkCount, text, checkedLabels, confirmFound, confirmNonce: token };`;
}

async function readDialogSnapshot(runJs, confirmNonce = "") {
  const token = String(confirmNonce || randomNonce());
  const snapshot = await runJs(buildDoocsDialogSnapshotCode(token));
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

function syncAbortPayload(tabId) {
  return {
    ok: false,
    verified: false,
    state: ARTICLE_STATES.NEEDS_REVIEW,
    code: ARTICLE_ERROR_CODES.DIALOG_ALREADY_SYNCING,
    kind: "sync_in_progress",
    canSelect: false,
    legacyBridge: true,
    tabId,
    error: "Doocs 发布对话框正处于同步中或检测到多个对话框，已中止操作，未修改勾选。",
  };
}

/**
 * Safeguarded Doocs COSE multi-platform dialog orchestration for non-WeChat platforms.
 * Shared by Bridge/MCP `article_publish_draft` and Node CLI wrappers.
 */
export async function runDoocsOtherPlatformsSync(
  {
    platforms,
    confirm = false,
    openDialog = false,
    allowLegacyWechat = false,
    waitSec = 15,
    tabUrlIncludes = DEFAULT_DOOCS_URL_INCLUDES,
    sourceTabId = null,
  } = {},
  {
    bridgeCall,
    sleep = (ms) => new Promise((r) => setTimeout(r, ms)),
  } = {},
) {
  if (typeof bridgeCall !== "function") {
    throw inputError("runDoocsOtherPlatformsSync requires deps.bridgeCall");
  }
  const wanted = normalizePlatformList(platforms);
  if (!wanted.length) {
    throw inputError("platforms 必填，例如 知乎,小红书,B站,抖音");
  }
  const hasWechat = wanted.some(isWechatPlatformLabel);
  if (confirm && hasWechat && !allowLegacyWechat) {
    return {
      ok: false,
      exitCode: ARTICLE_CLI_EXIT_CODES.FAILED,
      verified: false,
      state: ARTICLE_STATES.NEEDS_REVIEW,
      code: ARTICLE_ERROR_CODES.LEGACY_AUTO_WRITE_DISABLED,
      legacyBridge: true,
      platforms: wanted,
      error: "微信公众号已迁移至独立回读工作流，旧 Doocs COSE --confirm 默认禁止包含微信公众号。",
    };
  }

  const allowOpen = openDialog === true || confirm === true;
  const waitSeconds = Math.max(0, Number(waitSec ?? 15) || 0);
  const urlPart = String(tabUrlIncludes || DEFAULT_DOOCS_URL_INCLUDES).trim() || DEFAULT_DOOCS_URL_INCLUDES;

  let tabId = Number.isInteger(Number(sourceTabId)) && Number(sourceTabId) > 0 ? Number(sourceTabId) : null;
  if (!tabId) {
    const tabs = await bridgeCall("list_tabs", { query: urlPart });
    const tab = (Array.isArray(tabs) ? tabs : []).find((t) => String(t?.url || "").includes(urlPart));
    if (!tab?.id) throw inputError(`没有找到 URL 含 ${urlPart} 的 Doocs 标签页。`);
    tabId = tab.id;
  }

  const runJs = async (code) => (await bridgeCall("run_js", { tabId, code }))?.result;

  let snapshot = await readDialogSnapshot(runJs);
  let gate = classifyDoocsDialog(snapshot);
  if (gate.kind === "sync_in_progress") {
    return { ...syncAbortPayload(tabId), exitCode: ARTICLE_CLI_EXIT_CODES.NEEDS_REVIEW };
  }

  if (!gate.canSelect) {
    if (!allowOpen) {
      return {
        ok: true,
        exitCode: ARTICLE_CLI_EXIT_CODES.OK,
        verified: false,
        kind: "closed",
        canSelect: false,
        confirmed: false,
        legacyBridge: true,
        tabId,
        wanted,
        note: "预检模式：未点击「发布」。传入 confirmOtherPlatforms=true（或 --confirm-other）才会打开弹窗并同步。",
      };
    }
    await bridgeCall("trusted_click", { tabId, text: "发布" });
    snapshot = await readDialogSnapshot(runJs);
    gate = classifyDoocsDialog(snapshot);
    if (gate.kind === "sync_in_progress") {
      return { ...syncAbortPayload(tabId), exitCode: ARTICLE_CLI_EXIT_CODES.NEEDS_REVIEW };
    }
    if (!gate.canSelect) {
      try {
        await bridgeCall("wait_for", { tabId, selector: "[role='dialog'] button[role='checkbox']", timeoutMs: 15000 });
      } catch (err) {
        snapshot = await readDialogSnapshot(runJs);
        gate = classifyDoocsDialog(snapshot);
        if (gate.kind === "sync_in_progress") {
          return { ...syncAbortPayload(tabId), exitCode: ARTICLE_CLI_EXIT_CODES.NEEDS_REVIEW };
        }
        throw err;
      }
      snapshot = await readDialogSnapshot(runJs);
      gate = classifyDoocsDialog(snapshot);
      if (gate.kind === "sync_in_progress") {
        return { ...syncAbortPayload(tabId), exitCode: ARTICLE_CLI_EXIT_CODES.NEEDS_REVIEW };
      }
    }
  }

  if (!gate.canSelect) {
    return {
      ok: false,
      exitCode: ARTICLE_CLI_EXIT_CODES.NEEDS_REVIEW,
      verified: false,
      state: ARTICLE_STATES.NEEDS_REVIEW,
      code: ARTICLE_ERROR_CODES.DIALOG_ALREADY_SYNCING,
      kind: gate.kind,
      canSelect: false,
      legacyBridge: true,
      tabId,
      error: "对话框未进入可选状态，未调用 set_checks。",
    };
  }

  await bridgeCall("set_checks", { tabId, labels: wanted, checked: true });
  const listed = await bridgeCall("set_checks", { tabId });
  const lower = (s) => String(s || "").toLowerCase();
  const isWanted = (label) => wanted.some((w) => lower(label).startsWith(lower(w)));
  const extras = (listed?.items || [])
    .filter((it) => it.checked && it.label && it.label !== "全选" && !isWanted(it.label))
    .map((it) => it.label);
  if (extras.length) {
    await bridgeCall("set_checks", { tabId, labels: extras, checked: false, exact: true });
  }

  const finalItems = (await bridgeCall("set_checks", { tabId }))?.items || [];
  const checked = finalItems.filter((it) => it.checked && it.label !== "全选").map((it) => it.label);
  const missing = wanted.filter((w) => !checked.some((c) => lower(c).startsWith(lower(w))));
  const unexpected = checked.filter((c) => !isWanted(c));
  const report = { tabId, wanted, checked, missing, unexpected, confirmed: false, legacyBridge: true };

  if (missing.length || unexpected.length) {
    return {
      ...report,
      ok: false,
      exitCode: 2,
      verified: false,
      state: ARTICLE_STATES.NEEDS_REVIEW,
      error: "勾选结果与期望平台不一致，未点击确定。",
    };
  }

  if (!confirm) {
    return {
      ...report,
      ok: true,
      exitCode: ARTICLE_CLI_EXIT_CODES.OK,
      verified: false,
      note: "预检完成：平台已核对但未点击确定。传入 confirmOtherPlatforms=true（或 --confirm-other）才会真正触发同步。",
    };
  }

  if (checked.some(isWechatPlatformLabel) && !allowLegacyWechat) {
    return {
      ...report,
      ok: false,
      exitCode: ARTICLE_CLI_EXIT_CODES.FAILED,
      verified: false,
      state: ARTICLE_STATES.NEEDS_REVIEW,
      code: ARTICLE_ERROR_CODES.LEGACY_AUTO_WRITE_DISABLED,
      error: "勾选结果命中了微信公众号，旧 Doocs COSE 默认禁止包含微信公众号。",
    };
  }

  const confirmNonce = randomNonce();
  snapshot = await readDialogSnapshot(runJs, confirmNonce);
  gate = classifyDoocsDialog(snapshot);
  if (gate.kind === "sync_in_progress" || !gate.canSelect || snapshot.dialogCount !== 1) {
    return { ...syncAbortPayload(tabId), exitCode: ARTICLE_CLI_EXIT_CODES.NEEDS_REVIEW };
  }
  if (Array.isArray(snapshot.checkedLabels)) {
    const liveChecked = snapshot.checkedLabels.filter((lbl) => lbl && lbl !== "全选");
    if (liveChecked.some(isWechatPlatformLabel) && !allowLegacyWechat) {
      return {
        ...report,
        liveChecked,
        ok: false,
        exitCode: ARTICLE_CLI_EXIT_CODES.FAILED,
        verified: false,
        state: ARTICLE_STATES.NEEDS_REVIEW,
        code: ARTICLE_ERROR_CODES.LEGACY_AUTO_WRITE_DISABLED,
        error: "确认前实时勾选命中了微信公众号，已中止点击确定。",
      };
    }
    const liveMissing = wanted.filter((w) => !liveChecked.some((c) => lower(c).startsWith(lower(w))));
    const liveUnexpected = liveChecked.filter((c) => !isWanted(c));
    if (liveMissing.length || liveUnexpected.length) {
      return {
        ...report,
        liveChecked,
        liveMissing,
        liveUnexpected,
        ok: false,
        exitCode: 2,
        verified: false,
        state: ARTICLE_STATES.NEEDS_REVIEW,
        error: "确认前对话框实时勾选已漂移，未点击确定。",
      };
    }
  }
  if (snapshot.confirmFound === false) {
    return {
      ...report,
      ok: false,
      exitCode: ARTICLE_CLI_EXIT_CODES.NEEDS_REVIEW,
      verified: false,
      state: ARTICLE_STATES.NEEDS_REVIEW,
      error: "当前发布对话框内未找到可见「确定」按钮，已中止操作。",
    };
  }

  await bridgeCall("trusted_click", { tabId, selector: doocsConfirmSelectorFor(snapshot.confirmNonce) });
  report.confirmed = true;

  const deadline = Date.now() + waitSeconds * 1000;
  let after = null;
  while (Date.now() < deadline) {
    await sleep(Math.min(2500, Math.max(100, deadline - Date.now())));
    after = await runJs(
      `const t = s => [...document.querySelectorAll(s)].map(e => (e.innerText || '').trim()).filter(Boolean);
return { dialogOpen: [...document.querySelectorAll(${JSON.stringify(DOOCS_DIALOG_SELECTOR)})].some(e => e.getBoundingClientRect().width > 0),
  dialogText: t(${JSON.stringify(DOOCS_DIALOG_SELECTOR)}).join('\\n').slice(0, 1500),
  toasts: t("[data-sonner-toast], [role='status'], [role='alert'], .toast, .el-message, .ant-message").slice(0, 10) }`,
    );
  }

  return {
    ...report,
    ok: false,
    exitCode: ARTICLE_CLI_EXIT_CODES.NEEDS_REVIEW,
    verified: false,
    state: ARTICLE_STATES.NEEDS_REVIEW,
    dispatched: true,
    note: "已点击确定并触发 Doocs COSE 同步，但旧通道不做独立回读核验，请顺眼确认目标平台草稿箱。",
    after,
  };
}

/** Generate a single plain-Chinese summary line that any bot can relay directly to the user. */
export function summarizeArticlePublishResult({ platforms = [], wechat = null, otherPlatforms = null } = {}) {
  const parts = [];
  if (wechat) {
    const status = String(wechat.status || wechat.state || wechat.result?.status || wechat.result?.state || "");
    const code = String(wechat.code || wechat.errorCode || wechat.result?.code || wechat.result?.errorCode || "");
    const appmsgid = wechat.appmsgid || wechat.result?.appmsgid || wechat.draft?.appmsgid || "";
    if (status === ARTICLE_STATES.DRAFT_VERIFIED) {
      parts.push(
        appmsgid
          ? `微信公众号草稿已存好并核对通过（appmsgid: ${appmsgid}，未点击发表）`
          : "微信公众号草稿已存好并核对通过（未点击发表）",
      );
    } else if (code === ARTICLE_ERROR_CODES.WECHAT_LOGIN_REQUIRED) {
      parts.push("微信公众号未登录，请在 Chrome 登录 mp.weixin.qq.com 后再试（请勿自动重试）");
    } else if (code === ARTICLE_ERROR_CODES.CAPTCHA_REQUIRED || code === ARTICLE_ERROR_CODES.ORIGIN_HALTED) {
      parts.push("微信公众号触发验证或风控，请在 Chrome 里手动完成（请勿自动重试）");
    } else if (
      [
        ARTICLE_STATES.NEEDS_REVIEW,
        ARTICLE_STATES.EDITOR_READY,
        ARTICLE_STATES.PUBLISH_UNCONFIRMED,
        ARTICLE_STATES.INTERRUPTED,
      ].includes(status)
    ) {
      parts.push(
        `微信公众号草稿状态待核实（${status}${code ? `/${code}` : ""}），请勿重复提交，先用状态查询核对草稿箱`,
      );
    } else {
      parts.push(`微信公众号草稿失败：${wechat.error || code || status || "未知错误"}`);
    }
  }

  if (otherPlatforms) {
    const names = (otherPlatforms.checked?.length ? otherPlatforms.checked : otherPlatforms.wanted || []).join("、")
      || platforms.filter((p) => !isWechatPlatformLabel(p)).join("、")
      || "其他平台";
    if (otherPlatforms.confirmed === true || otherPlatforms.dispatched === true) {
      parts.push(`${names}已通过 Doocs COSE 触发同步（旧通道不做回读核验，请顺眼确认草稿箱）`);
    } else if (otherPlatforms.code === ARTICLE_ERROR_CODES.DIALOG_ALREADY_SYNCING) {
      parts.push(`${names}未执行：Doocs 发布弹窗正处于同步中，已中止操作`);
    } else if (otherPlatforms.ok === true && otherPlatforms.confirmed === false) {
      parts.push(`${names}仅完成预检（未真正点同步；需要同步时开启 confirmOtherPlatforms / --confirm-other）`);
    } else {
      parts.push(`${names}同步未完成：${otherPlatforms.error || otherPlatforms.code || "请检查 Doocs 页面"}`);
    }
  }

  return parts.join("；") || "未执行任何平台发布任务。";
}
