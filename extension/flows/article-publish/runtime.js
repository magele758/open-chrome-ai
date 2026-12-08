/**
 * WeChat single-account draft workflow.
 * The only success is an independent draft-box readback. Publish stays impossible.
 * Trusted input goes through the injected cdp session. This module never attaches a debugger.
 */

import { getTabGate } from "../../lib/agent/tab-gate.js";
import { getOriginPacer } from "../../lib/agent/origin-pacer.js";
import { getCdp } from "../../lib/cdp.js";
import {
  COSE_WECHAT_LIB_API_VERSION,
  WechatPlatform,
  detectWechatAccount,
  syncWechatContent,
} from "../../vendor/cose-wechat/cose-wechat.mjs";
import { ARTICLE_ERROR_CODES, ARTICLE_FLOW_VERSION, ARTICLE_STATES, WECHAT_ORIGIN } from "./contracts.js";
import { ARTICLE_RUN_LOCK_PREFIX, createArticleLedger } from "./ledger.js";
import { buildWechatNewDraftUrl, redactWechatTokens, stripWechatTokenFromUrl } from "./routes.js";
import { validateWechatDraftInput } from "./schema.js";
import { createTabOwnership } from "./tab-ownership.js";
import { readWechatDraftListWithMeta, verifyWechatDraft } from "./wechat-verifier.js";

const DEFAULT_LOCK_SCOPE = Object.freeze({ defaultScope: true });
const scopeLocks = new WeakMap();

function createDisabledCdp() {
  return {
    async acquire() {
      const err = new Error("CDP_INPUT_DISABLED");
      err.code = "CDP_INPUT_DISABLED";
      throw err;
    },
    async send() {
      const err = new Error("CDP_INPUT_DISABLED");
      err.code = "CDP_INPUT_DISABLED";
      throw err;
    },
  };
}

function getLockScopeState(deps = {}) {
  const scopeKey = deps.ledger || deps.storage || DEFAULT_LOCK_SCOPE;
  let state = scopeLocks.get(scopeKey);
  if (!state) {
    state = { byKey: new Map(), activeRunIds: new Set() };
    scopeLocks.set(scopeKey, state);
  }
  return state;
}

function reservationKey(accountId, articleId) {
  return `${String(accountId || "__default__")}:${String(articleId || "")}`;
}

async function acquireReservation(ctx, accountId, articleId) {
  const key = reservationKey(accountId, articleId);
  const localExisting = ctx.lockState.byKey.get(key);
  if (localExisting && localExisting.runId !== ctx.runId) return localExisting;
  if (typeof ctx.ledger?.tryAcquireLease === "function") {
    const leaseRes = await ctx.ledger.tryAcquireLease(key, ctx.runId, {
      hasWebLock: ctx.hasWebLock === true,
      excludeRunIds: ctx.lockState.activeRunIds,
    });
    if (!leaseRes?.acquired) {
      return leaseRes?.holder || { runId: "unknown", startedAt: Date.now() };
    }
    if (!ctx.leasedKeys.includes(key)) ctx.leasedKeys.push(key);
  }
  const recheckLocal = ctx.lockState.byKey.get(key);
  if (recheckLocal && recheckLocal.runId !== ctx.runId) {
    if (typeof ctx.ledger?.releaseLease === "function" && ctx.leasedKeys.includes(key)) {
      await ctx.ledger.releaseLease(key, ctx.runId).catch(() => {});
      ctx.leasedKeys = ctx.leasedKeys.filter((item) => item !== key);
    }
    return recheckLocal;
  }
  if (!recheckLocal) {
    ctx.lockState.byKey.set(key, { runId: ctx.runId, startedAt: ctx.started });
    ctx.reservedKeys.push(key);
  }
  return null;
}

async function releaseReservations(ctx) {
  for (const key of ctx.reservedKeys) {
    const holder = ctx.lockState.byKey.get(key);
    if (holder?.runId === ctx.runId) ctx.lockState.byKey.delete(key);
  }
  ctx.reservedKeys.length = 0;
  for (const key of ctx.leasedKeys) {
    if (typeof ctx.ledger?.releaseLease === "function") {
      await ctx.ledger.releaseLease(key, ctx.runId).catch(() => {});
    }
  }
  ctx.leasedKeys.length = 0;
  ctx.lockState.activeRunIds.delete(ctx.runId);
}

function assertNotAborted(ctx) {
  if (ctx?.signal?.aborted) {
    const err = new Error("任务已取消。");
    err.code = "ABORTED";
    throw err;
  }
}

function sanitizeWechatAccount(account) {
  if (!account || typeof account !== "object") return null;
  const clean = {
    loggedIn: Boolean(account.loggedIn),
    accountId: account.accountId ?? null,
    username: String(account.username || account.nickName || account.nick_name || account.name || ""),
  };
  if (account.avatar) clean.avatar = String(account.avatar);
  if (account.source) clean.source = String(account.source);
  if (account.reason) clean.reason = String(account.reason);
  return clean;
}

function sanitizeDraftObject(draft) {
  if (!draft || typeof draft !== "object") return draft ?? null;
  const clean = { ...draft };
  if (clean.editUrl) clean.editUrl = stripWechatTokenFromUrl(clean.editUrl);
  delete clean.token;
  return clean;
}

const bundledCose = Object.freeze({
  COSE_WECHAT_LIB_API_VERSION,
  WechatPlatform,
  detectWechatAccount,
  syncWechatContent,
});

const ZERO_TOKENS = Object.freeze({ calls: 0, inputTokens: 0, outputTokens: 0, totalTokens: 0 });

const UPGRADABLE_STATUSES = new Set([
  ARTICLE_STATES.INTERRUPTED,
  ARTICLE_STATES.NEEDS_REVIEW,
  ARTICLE_STATES.EDITOR_READY,
  ARTICLE_STATES.ACCEPTED,
]);

function makeRunId() {
  if (globalThis.crypto?.randomUUID) return `wxdraft_${crypto.randomUUID()}`;
  return `wxdraft_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 10)}`;
}

function accountName(account) {
  return String(account?.username || account?.nickName || account?.nick_name || account?.name || "").trim();
}

function idsMatch(expected, actual) {
  if (!expected) return true;
  return String(actual ?? "") === String(expected);
}

function namesMatch(expected, account) {
  if (!expected) return true;
  return accountName(account) === String(expected).trim();
}

function failureCodeFromSync(syncResult) {
  if (!syncResult) return null;
  if (syncResult.editorState === "draft_saved" || syncResult.editorState === "editor_ready") return null;
  if (syncResult.code === ARTICLE_ERROR_CODES.WECHAT_LOGIN_REQUIRED) return ARTICLE_ERROR_CODES.WECHAT_LOGIN_REQUIRED;
  if (syncResult.code === ARTICLE_ERROR_CODES.CAPTCHA_REQUIRED) return ARTICLE_ERROR_CODES.CAPTCHA_REQUIRED;
  const text = `${syncResult.message || ""} ${syncResult.error || ""}`;
  if (/验证码|安全验证|人机验证|captcha/i.test(text)) return ARTICLE_ERROR_CODES.CAPTCHA_REQUIRED;
  if (/登录|扫码|login/i.test(text)) return ARTICLE_ERROR_CODES.WECHAT_LOGIN_REQUIRED;
  return null;
}

function defaultWaitForTab(chromeApi) {
  return async function waitForTab(tabId) {
    const started = Date.now();
    while (Date.now() - started < 15000) {
      const tab = await chromeApi.tabs.get(tabId);
      if (tab?.status === "complete" || tab?.status == null) return tab;
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    const err = new Error(`标签 ${tabId} 在 15s 内没有加载完成。`);
    err.code = "TAB_NOT_READY";
    throw err;
  };
}

function envelope(fields) {
  return {
    ok: false,
    status: ARTICLE_STATES.FAILED,
    code: null,
    error: null,
    published: false,
    verified: false,
    ...fields,
    published: false,
  };
}

function sameDraftId(record, appmsgid) {
  const want = String(appmsgid);
  return [record?.draft?.appmsgid, record?.appmsgid].some((value) => value != null && String(value) === want);
}

async function findLedgerRecord(ledger, query) {
  if (query?.runId) return ledger.getRun(query.runId);
  const recent = typeof ledger.listRecent === "function" ? await ledger.listRecent(100) : [];
  if (query?.articleId) {
    return recent.find((record) => record.articleId === query.articleId && (!query.appmsgid || sameDraftId(record, query.appmsgid))) || null;
  }
  if (query?.appmsgid) return recent.find((record) => sameDraftId(record, query.appmsgid)) || null;
  return null;
}

function sanitizeOwnedTabs(tabs) {
  if (!Array.isArray(tabs)) return tabs;
  return tabs.map((tab) => {
    if (!tab || typeof tab !== "object") return tab;
    const meta = tab.meta && typeof tab.meta === "object" ? { ...tab.meta } : undefined;
    if (meta?.expectedUrl) meta.expectedUrl = stripWechatTokenFromUrl(meta.expectedUrl);
    if (meta?.url) meta.url = stripWechatTokenFromUrl(meta.url);
    return { ...tab, ...(meta ? { meta } : {}) };
  });
}

function presentRecord(record) {
  const verified = record?.status === ARTICLE_STATES.DRAFT_VERIFIED;
  const { id: _storedJobId, token: _storedToken, ...rest } = record || {};
  const sanitized = redactWechatTokens(rest);
  const cleanAccount = sanitized.account ? sanitizeWechatAccount(sanitized.account) : sanitized.account ?? null;
  const cleanDraft = sanitized.draft ? sanitizeDraftObject(sanitized.draft) : sanitized.draft;
  const cleanOwnedTabs = sanitized.ownedTabs ? sanitizeOwnedTabs(sanitized.ownedTabs) : sanitized.ownedTabs;
  return {
    ...sanitized,
    ...(cleanAccount !== undefined ? { account: cleanAccount } : {}),
    ...(cleanDraft !== undefined ? { draft: cleanDraft } : {}),
    ...(cleanOwnedTabs !== undefined ? { ownedTabs: cleanOwnedTabs } : {}),
    ok: verified && record?.ok !== false,
    verified,
    published: false,
  };
}

function openContext(deps) {
  const chromeApi = deps.chromeApi || deps.chrome || globalThis.chrome;
  const coseWechat = { ...bundledCose, ...(deps.coseWechat || {}) };
  const runId = deps.runId || makeRunId();
  const lockState = getLockScopeState(deps);
  const cdp = deps.cdpEnabled === false ? createDisabledCdp() : (deps.cdp || getCdp());
  return {
    deps,
    chromeApi,
    coseWechat,
    cdp,
    tabGate: deps.tabGate || getTabGate(),
    originPacer: deps.originPacer || getOriginPacer(),
    ledger: deps.ledger || createArticleLedger({ storage: deps.storage }),
    ownership: deps.ownership || createTabOwnership({ chromeApi, isProtectedTab: deps.isProtectedTab }),
    waitForTab: deps.waitForTab || defaultWaitForTab(chromeApi),
    fetchImpl: deps.fetchImpl,
    windowId: deps.windowId ?? null,
    requireWindowId: deps.requireWindowId === true,
    signal: deps.signal || null,
    runId,
    lockState,
    reservedKeys: [],
    leasedKeys: [],
    hasWebLock: false,
    started: Date.now(),
    stages: {},
    warnings: [],
    accepted: false,
    persist: false,
    baselineIds: [],
    baselineTrusted: false,
    editorTabId: null,
    account: null,
    normalized: null,
    input: null,
  };
}

function coseLibInfo(coseWechat) {
  const platform = coseWechat.WechatPlatform || WechatPlatform;
  return {
    apiVersion: coseWechat.COSE_WECHAT_LIB_API_VERSION ?? COSE_WECHAT_LIB_API_VERSION,
    platformId: platform?.id || "wechat",
    name: platform?.name || "WeChat",
  };
}

function buildReceipt(ctx, fields) {
  const normalized = ctx.normalized || {};
  const status = fields.status;
  const verified = status === ARTICLE_STATES.DRAFT_VERIFIED;
  const appmsgid = fields.appmsgid || null;
  const editUrl = fields.editUrl ? stripWechatTokenFromUrl(fields.editUrl) : null;
  const cleanAccount = sanitizeWechatAccount(ctx.account);
  return {
    ...(ctx.input?.id ? { sourceJobId: String(ctx.input.id) } : {}),
    ok: verified,
    runId: ctx.runId,
    version: ARTICLE_FLOW_VERSION,
    platform: "wechat",
    mode: "draft",
    status,
    verified,
    published: false,
    account: cleanAccount,
    accountId: cleanAccount?.accountId || normalized.expectedAccountId || "",
    expectedAccountId: normalized.expectedAccountId || "",
    articleId: normalized.articleId,
    title: normalized.title,
    fingerprint: normalized.fingerprint,
    idempotencyKey: normalized.idempotencyKey,
    expect: {
      title: normalized.title,
      minBodyChars: normalized.minBodyChars,
      expectedImages: normalized.expectedImages,
      coverPolicy: normalized.coverPolicy,
      bodyAnchors: normalized.bodyAnchors || [],
    },
    baselineIds: [...ctx.baselineIds],
    baselineTrusted: Boolean(ctx.baselineTrusted),
    draft: {
      appmsgid,
      editUrl,
      editorTabId: ctx.editorTabId,
    },
    appmsgid,
    editorUrl: editUrl,
    readback: fields.readback || null,
    verifiedBy: verified ? "independent_readback" : null,
    stages: { ...ctx.stages },
    elapsedMs: Date.now() - ctx.started,
    tokenUsage: { ...ZERO_TOKENS },
    coseLib: coseLibInfo(ctx.coseWechat),
    ownedTabs: [],
    cleanup: null,
    warnings: redactWechatTokens([...ctx.warnings, ...(fields.warnings || [])]),
    code: fields.code ?? null,
    error: fields.error == null ? null : redactWechatTokens(String(fields.error)),
    reason: fields.reason ?? null,
    finishedAt: new Date().toISOString(),
    ...(verified ? { completedAt: Date.now() } : {}),
  };
}

async function noteOrigin(ctx, kind) {
  if (typeof ctx.originPacer?.recordSignal !== "function") return;
  await ctx.originPacer.recordSignal(WECHAT_ORIGIN, kind);
}

async function attachCleanup(ctx, result) {
  const ownedTabs = ctx.ownership.getOwnedTabs();
  let cleanup;
  try {
    cleanup = await ctx.ownership.cleanupOwnedTabs({
      closeRoles: ["verify", "account_probe"],
      keepEditor: true,
    });
  } catch (err) {
    cleanup = { closed: [], results: [], error: String(err?.message || err) };
  }
  if (!result) {
    result = envelope({ error: "工作流没有返回结果。" });
  }
  if (result.reused) return redactWechatTokens(result);
  result.ownedTabs = sanitizeOwnedTabs(ownedTabs);
  result.cleanup = redactWechatTokens(cleanup);
  result.elapsedMs = Date.now() - ctx.started;
  result.stages = { ...(result.stages || {}), cleanup: Date.now() };
  return redactWechatTokens(result);
}

async function execute(ctx, input) {
  ctx.input = input;
  assertNotAborted(ctx);
  const validation = await validateWechatDraftInput(input);
  ctx.stages.validate = Date.now();
  if (!validation.ok) {
    return envelope({ code: validation.code, error: validation.error });
  }
  const normalized = validation.normalized;
  ctx.normalized = normalized;
  ctx.warnings.push(...(validation.warnings || []));

  assertNotAborted(ctx);
  if (normalized.expectedAccountId) {
    const busy = await acquireReservation(ctx, normalized.expectedAccountId, normalized.articleId);
    if (busy) {
      return envelope({
        status: ARTICLE_STATES.NEEDS_REVIEW,
        code: ARTICLE_ERROR_CODES.UNCONFIRMED_IN_FLIGHT,
        existingRunId: busy.runId,
        existingStatus: ARTICLE_STATES.ACCEPTED,
      });
    }
  }

  await ctx.ledger.markInterruptedOnBoot(undefined, { excludeRunIds: ctx.lockState.activeRunIds });
  ctx.stages.ledgerBoot = Date.now();

  if (normalized.expectedAccountId) {
    const inflight = await ctx.ledger.findActiveOrUnconfirmed(normalized.articleId, normalized.expectedAccountId);
    if (inflight) {
      return envelope({
        status: ARTICLE_STATES.NEEDS_REVIEW,
        code: ARTICLE_ERROR_CODES.UNCONFIRMED_IN_FLIGHT,
        existingRunId: inflight.runId,
        existingStatus: inflight.status,
      });
    }
  }

  assertNotAborted(ctx);
  if (typeof ctx.coseWechat.detectWechatAccount !== "function") {
    return envelope({
      code: ARTICLE_ERROR_CODES.COSE_LIB_UNAVAILABLE,
      error: "微信草稿驱动缺少 detectWechatAccount。",
    });
  }
  const account = await ctx.coseWechat.detectWechatAccount({
    chrome: ctx.chromeApi,
    fetchImpl: ctx.fetchImpl,
    bypassCache: true,
    preferLiveFetch: true,
  });
  ctx.account = account;
  ctx.stages.accountCheck = Date.now();
  const safeAccount = sanitizeWechatAccount(account);
  if (!account?.loggedIn) {
    const isCaptcha = account?.reason === "captcha_required";
    await noteOrigin(ctx, isCaptcha ? "captcha" : "login");
    return envelope({
      code: isCaptcha ? ARTICLE_ERROR_CODES.CAPTCHA_REQUIRED : ARTICLE_ERROR_CODES.WECHAT_LOGIN_REQUIRED,
      error: isCaptcha ? "微信公众号需要人工安全验证。" : "微信公众号未登录。",
      account: safeAccount,
    });
  }
  if (account?.source === "tab" || account?.source === "cache") {
    return envelope({
      code: ARTICLE_ERROR_CODES.WECHAT_LOGIN_REQUIRED,
      error: "未能完成微信公众号实时会话校验（仅读取到标签或缓存身份），拒绝复用或写入草稿。",
      account: safeAccount,
    });
  }
  if (!idsMatch(normalized.expectedAccountId, account.accountId) || !namesMatch(normalized.expectedAccountName, account)) {
    return envelope({
      code: ARTICLE_ERROR_CODES.ACCOUNT_MISMATCH,
      error: "当前微信公众号与期望账号不一致。",
      account: safeAccount,
    });
  }

  const resolvedAccountId = String(account.accountId || normalized.expectedAccountId || "");
  if (!String(input?.idempotencyKey || "").trim() && resolvedAccountId) {
    normalized.idempotencyKey = `${normalized.articleId}:${resolvedAccountId}:${normalized.fingerprint}`;
  }

  assertNotAborted(ctx);
  const resolvedBusy = await acquireReservation(ctx, resolvedAccountId, normalized.articleId);
  if (resolvedBusy) {
    return envelope({
      status: ARTICLE_STATES.NEEDS_REVIEW,
      code: ARTICLE_ERROR_CODES.UNCONFIRMED_IN_FLIGHT,
      existingRunId: resolvedBusy.runId,
      existingStatus: ARTICLE_STATES.ACCEPTED,
    });
  }

  if (resolvedAccountId) {
    const inflight = await ctx.ledger.findActiveOrUnconfirmed(normalized.articleId, resolvedAccountId);
    if (inflight) {
      return envelope({
        status: ARTICLE_STATES.NEEDS_REVIEW,
        code: ARTICLE_ERROR_CODES.UNCONFIRMED_IN_FLIGHT,
        existingRunId: inflight.runId,
        existingStatus: inflight.status,
      });
    }
  }

  if (input?.forceNewDraft !== true && account?.source !== "tab" && account?.source !== "cache") {
    const existing = await ctx.ledger.findByIdempotencyKey(normalized.idempotencyKey, resolvedAccountId || null);
    const sameAccount = !existing?.accountId || !resolvedAccountId || String(existing.accountId) === resolvedAccountId;
    const sameFingerprint = Boolean(existing?.fingerprint) && existing.fingerprint === normalized.fingerprint;
    const storedCoverPolicy = existing?.expect?.coverPolicy || "optional";
    const coverPolicyMatch = storedCoverPolicy === normalized.coverPolicy;
    const coverSatisfied =
      normalized.coverPolicy !== "required" || existing?.readback?.coverPresent === true;
    const nameSatisfied =
      !normalized.expectedAccountName || !existing?.account || namesMatch(normalized.expectedAccountName, existing.account);
    if (
      existing?.status === ARTICLE_STATES.DRAFT_VERIFIED &&
      sameAccount &&
      sameFingerprint &&
      coverPolicyMatch &&
      coverSatisfied &&
      nameSatisfied
    ) {
      return { ...presentRecord(existing), reused: true, published: false };
    }
  }

  const pacerStatus = typeof ctx.originPacer?.getStatus === "function"
    ? await ctx.originPacer.getStatus(WECHAT_ORIGIN)
    : null;
  ctx.stages.originPacer = Date.now();
  if (pacerStatus?.state === "halted") {
    return envelope({
      code: ARTICLE_ERROR_CODES.ORIGIN_HALTED,
      error: pacerStatus.reason || "mp.weixin.qq.com 已停机，需要人工处理验证码或登录。",
      account: safeAccount,
    });
  }

  assertNotAborted(ctx);
  if (ctx.requireWindowId && !(Number.isInteger(ctx.windowId) && ctx.windowId >= 0)) {
    return envelope({
      code: ARTICLE_ERROR_CODES.INVALID_INPUT,
      error: "当前委托任务未绑定独立窗口，拒绝在默认焦点窗口打开微信草稿标签页。",
      account: safeAccount,
    });
  }
  if (account.token) {
    try {
      const baseline = await readWechatDraftListWithMeta({
        chromeApi: ctx.chromeApi,
        token: account.token,
        ownership: ctx.ownership,
        waitForTab: ctx.waitForTab,
        readListFn: ctx.deps.readListFn,
        windowId: ctx.windowId,
        requireWindowId: ctx.requireWindowId,
      });
      ctx.baselineIds = baseline.items.map((item) => String(item.appmsgid));
      ctx.baselineTrusted = baseline.complete === true && baseline.truncated !== true;
      if (!ctx.baselineTrusted) {
        ctx.warnings.push({
          reason: "baseline_truncated",
          listed: baseline.items.length,
          totalCount: baseline.totalCount,
          message: "写前草稿箱列表未完整读取，后续仅接受驱动返回的明确新 appmsgid，不会靠标题猜测。",
        });
      }
      ctx.stages.baseline = Date.now();
    } catch (err) {
      if (err?.code === ARTICLE_ERROR_CODES.WECHAT_LOGIN_REQUIRED) await noteOrigin(ctx, "login");
      if (err?.code === ARTICLE_ERROR_CODES.CAPTCHA_REQUIRED) await noteOrigin(ctx, "captcha");
      return terminalFromProbe(ctx, err, "baseline_failed");
    }
  }

  assertNotAborted(ctx);
  ctx.stages.accepted = Date.now();
  ctx.accepted = true;
  ctx.persist = true;
  await ctx.ledger.upsertRun({
    runId: ctx.runId,
    ...(ctx.input?.id ? { sourceJobId: String(ctx.input.id) } : {}),
    version: ARTICLE_FLOW_VERSION,
    platform: "wechat",
    mode: "draft",
    status: ARTICLE_STATES.ACCEPTED,
    verified: false,
    published: false,
    articleId: normalized.articleId,
    accountId: resolvedAccountId,
    expectedAccountId: normalized.expectedAccountId,
    title: normalized.title,
    fingerprint: normalized.fingerprint,
    idempotencyKey: normalized.idempotencyKey,
    expect: {
      title: normalized.title,
      minBodyChars: normalized.minBodyChars,
      expectedImages: normalized.expectedImages,
      coverPolicy: normalized.coverPolicy,
      bodyAnchors: normalized.bodyAnchors || [],
    },
    baselineIds: [...ctx.baselineIds],
    baselineTrusted: Boolean(ctx.baselineTrusted),
    account: safeAccount,
    stages: { ...ctx.stages },
    acceptedAt: ctx.stages.accepted,
  });

  assertNotAborted(ctx);
  const editorUrl = account.token ? buildWechatNewDraftUrl(account.token) : `${WECHAT_ORIGIN}/`;
  const editorTab = await ctx.chromeApi.tabs.create({
    url: editorUrl,
    active: false,
    ...(ctx.windowId != null ? { windowId: ctx.windowId } : {}),
  });
  ctx.editorTabId = editorTab.id;
  ctx.ownership.registerTab(editorTab.id, "editor", { expectedUrl: editorUrl });
  const payload = {
    title: normalized.title,
    wechatHtml: normalized.wechatHtml,
    body: normalized.plainText,
    markdown: "",
    author: normalized.author,
    desc: normalized.digest,
  };
  if (typeof ctx.coseWechat.syncWechatContent !== "function") {
    return buildReceipt(ctx, {
      status: ARTICLE_STATES.FAILED,
      code: ARTICLE_ERROR_CODES.COSE_LIB_UNAVAILABLE,
      error: "微信草稿驱动缺少 syncWechatContent。",
    });
  }
  if (typeof ctx.tabGate?.run !== "function") {
    return buildReceipt(ctx, {
      status: ARTICLE_STATES.FAILED,
      code: ARTICLE_ERROR_CODES.COSE_LIB_UNAVAILABLE,
      error: "缺少 tab gate，拒绝在无锁状态下写草稿。",
    });
  }
  assertNotAborted(ctx);
  const syncResult = await ctx.tabGate.run(
    { tabId: editorTab.id, toolName: "run_js", sessionId: ctx.runId, sessionTitle: "wechat-draft", signal: ctx.signal },
    () => {
      assertNotAborted(ctx);
      return ctx.coseWechat.syncWechatContent(editorTab, payload, {
        chrome: ctx.chromeApi,
        waitForTab: ctx.waitForTab,
        cdp: ctx.cdp,
        skipActivate: true,
        maxSaveAttempts: 1,
        requireNewDraft: true,
        signal: ctx.signal,
      });
    },
  );
  ctx.stages.writeDraft = Date.now();
  assertNotAborted(ctx);
  if (syncResult?.published === true) {
    ctx.warnings.push({ reason: "driver_reported_publish", message: "驱动报告了发表标记，已忽略并强制按草稿核验。" });
  }

  const token = account.token || syncResult?.token || "";
  const candidate = syncResult?.appmsgid || null;
  if (syncResult?.abortedByGuard === true || (syncResult?.editorState === "failed" && !candidate)) {
    const driverCode = failureCodeFromSync(syncResult);
    if (driverCode === ARTICLE_ERROR_CODES.WECHAT_LOGIN_REQUIRED) await noteOrigin(ctx, "login");
    if (driverCode === ARTICLE_ERROR_CODES.CAPTCHA_REQUIRED) await noteOrigin(ctx, "captcha");
    return buildReceipt(ctx, {
      status: driverCode ? ARTICLE_STATES.FAILED : ARTICLE_STATES.NEEDS_REVIEW,
      code: driverCode || ARTICLE_ERROR_CODES.VERIFY_MISMATCH,
      reason: syncResult?.abortedByGuard === true ? "aborted_by_guard" : "driver_failed_before_save",
      error: syncResult?.message || "微信草稿驱动在保存前中止，拒绝认领外部草稿。",
      warnings: ctx.warnings,
    });
  }
  if (!token || (!candidate && !ctx.baselineTrusted)) {
    const driverCode = failureCodeFromSync(syncResult);
    if (driverCode === ARTICLE_ERROR_CODES.WECHAT_LOGIN_REQUIRED) await noteOrigin(ctx, "login");
    if (driverCode === ARTICLE_ERROR_CODES.CAPTCHA_REQUIRED) await noteOrigin(ctx, "captcha");
    return buildReceipt(ctx, {
      status: driverCode ? ARTICLE_STATES.FAILED : ARTICLE_STATES.NEEDS_REVIEW,
      code: driverCode || ARTICLE_ERROR_CODES.VERIFY_MISMATCH,
      reason: driverCode ? "driver_blocked" : "baseline_unavailable",
      error: syncResult?.message || "写稿前没有可信的草稿箱基线，不能靠标题猜测。",
      warnings: ctx.warnings,
    });
  }

  const verify = await verifyWechatDraft({
    expected: {
      title: normalized.title,
      minBodyChars: normalized.minBodyChars,
      expectedImages: normalized.expectedImages,
      coverPolicy: normalized.coverPolicy,
      bodyAnchors: normalized.bodyAnchors || [],
    },
    baselineIds: ctx.baselineIds,
    candidateAppMsgId: candidate,
    chromeApi: ctx.chromeApi,
    token,
    ownership: ctx.ownership,
    waitForTab: ctx.waitForTab,
    readListFn: ctx.deps.readListFn,
    inspectFn: ctx.deps.inspectFn,
    windowId: ctx.windowId,
    requireWindowId: ctx.requireWindowId,
  });
  ctx.stages.verify = Date.now();
  return receiptFromVerify(ctx, syncResult, verify);
}

function terminalFromProbe(ctx, err, fallbackReason) {
  if (err?.code === ARTICLE_ERROR_CODES.WECHAT_LOGIN_REQUIRED || err?.code === ARTICLE_ERROR_CODES.CAPTCHA_REQUIRED) {
    return buildReceipt(ctx, {
      status: ARTICLE_STATES.FAILED,
      code: err.code,
      reason: err.code === ARTICLE_ERROR_CODES.WECHAT_LOGIN_REQUIRED ? "login_required" : "captcha_required",
      error: err.message,
    });
  }
  return buildReceipt(ctx, {
    status: ARTICLE_STATES.NEEDS_REVIEW,
    code: ARTICLE_ERROR_CODES.VERIFY_MISMATCH,
    reason: fallbackReason,
    error: String(err?.message || err),
  });
}

function receiptFromVerify(ctx, syncResult, verify) {
  let status = verify.status;
  let code = verify.code ?? null;
  let error = verify.error || null;
  const warnings = [...(verify.warnings || [])];
  const driverCode = failureCodeFromSync(syncResult);
  const unconfirmed = !verify.verified && (verify.reason === "draft_not_found" || verify.reason === "list_read_failed");
  if (unconfirmed && driverCode) {
    status = ARTICLE_STATES.FAILED;
    code = driverCode;
    error = syncResult?.message || error;
  } else if (!verify.verified && syncResult && syncResult.editorState !== "draft_saved" && syncResult.success !== true) {
    warnings.push({
      reason: "driver_unconfirmed",
      editorState: syncResult.editorState || "failed",
      message: syncResult.message || "",
    });
  }
  if (verify.verified && syncResult?.editorState !== "draft_saved") {
    warnings.push({
      reason: "driver_unconfirmed",
      editorState: syncResult?.editorState || "unknown",
      message: "驱动没有确认保存，独立回读已在草稿箱找到该稿。",
    });
  }
  if (code === ARTICLE_ERROR_CODES.WECHAT_LOGIN_REQUIRED) ctx.pendingSignal = "login";
  if (code === ARTICLE_ERROR_CODES.CAPTCHA_REQUIRED) ctx.pendingSignal = "captcha";
  return buildReceipt(ctx, {
    status,
    code,
    error,
    reason: verify.reason || null,
    appmsgid: verify.appmsgid || null,
    editUrl: verify.editUrl || null,
    readback: verify.readback || null,
    warnings,
  });
}

async function runWithRunWebLock(ctx, fn) {
  const locks = globalThis.navigator?.locks;
  if (typeof locks?.request !== "function") {
    ctx.hasWebLock = false;
    return fn();
  }
  return locks.request(`${ARTICLE_RUN_LOCK_PREFIX}${ctx.runId}`, async () => {
    ctx.hasWebLock = true;
    return fn();
  });
}

export async function runWechatDraftWorkflow(input, deps = {}) {
  const ctx = openContext(deps);
  ctx.lockState.activeRunIds.add(ctx.runId);
  return runWithRunWebLock(ctx, async () => {
    let result;
    try {
      try {
        result = await execute(ctx, input);
        if (ctx.pendingSignal) await noteOrigin(ctx, ctx.pendingSignal);
      } catch (err) {
        if (!ctx.accepted) {
          result = envelope({
            code: err?.code || null,
            error: String(err?.message || err),
            account: sanitizeWechatAccount(ctx.account),
          });
        } else {
          ctx.persist = true;
          result = buildReceipt(ctx, {
            status: ARTICLE_STATES.INTERRUPTED,
            code: err?.code === "ABORTED" ? "ABORTED" : null,
            error: String(err?.message || err),
            reason: err?.code === "ABORTED" ? "aborted" : "service_worker_interrupted",
          });
        }
      } finally {
        result = await attachCleanup(ctx, result);
      }
      if (ctx.persist && result?.runId) {
        result.stages = { ...(result.stages || {}), persistReceipt: Date.now() };
        result.elapsedMs = Date.now() - ctx.started;
        await ctx.ledger.upsertRun(result);
      }
      return result;
    } finally {
      await releaseReservations(ctx);
    }
  });
}

export async function reconcileWechatDraftStatus(query = {}, deps = {}) {
  const ctx = openContext(deps);
  if (ctx.signal?.aborted) {
    return envelope({ code: "ABORTED", error: "任务已取消。" });
  }
  const record = await findLedgerRecord(ctx.ledger, query);
  if (!record) {
    return envelope({
      code: ARTICLE_ERROR_CODES.INVALID_INPUT,
      error: "未找到对应的草稿运行记录。",
    });
  }
  if (query.reverify !== true) return redactWechatTokens(presentRecord(record));

  let result = presentRecord(record);
  if (ctx.requireWindowId && !(Number.isInteger(ctx.windowId) && ctx.windowId >= 0)) {
    return redactWechatTokens({
      ...result,
      ok: false,
      status: ARTICLE_STATES.FAILED,
      verified: false,
      code: ARTICLE_ERROR_CODES.INVALID_INPUT,
      error: "当前委托任务未绑定独立窗口，拒绝在默认焦点窗口打开微信核验页。",
      published: false,
      updated: false,
      reverified: false,
    });
  }
  try {
    assertNotAborted(ctx);
    if (typeof ctx.coseWechat.detectWechatAccount !== "function") {
      return redactWechatTokens({
        ...result,
        ok: false,
        status: ARTICLE_STATES.FAILED,
        verified: false,
        code: ARTICLE_ERROR_CODES.COSE_LIB_UNAVAILABLE,
        error: "微信草稿驱动缺少 detectWechatAccount。",
        published: false,
        updated: false,
        reverified: false,
      });
    }
    const account = await ctx.coseWechat.detectWechatAccount({
      chrome: ctx.chromeApi,
      fetchImpl: ctx.fetchImpl,
      bypassCache: true,
      preferLiveFetch: true,
    });
    const safeAccount = sanitizeWechatAccount(account);
    if (!account?.loggedIn || !account.token || account?.source === "tab" || account?.source === "cache") {
      const isCaptcha = account?.reason === "captcha_required";
      if (!account?.loggedIn) await noteOrigin(ctx, isCaptcha ? "captcha" : "login");
      const staleIdentity = account?.source === "tab" || account?.source === "cache";
      return redactWechatTokens({
        ...presentRecord(record),
        ok: false,
        status: account?.loggedIn && !staleIdentity ? ARTICLE_STATES.NEEDS_REVIEW : ARTICLE_STATES.FAILED,
        code: isCaptcha
          ? ARTICLE_ERROR_CODES.CAPTCHA_REQUIRED
          : account?.loggedIn && !staleIdentity
            ? ARTICLE_ERROR_CODES.VERIFY_MISMATCH
            : ARTICLE_ERROR_CODES.WECHAT_LOGIN_REQUIRED,
        error: isCaptcha
          ? "微信公众号需要人工安全验证，无法只读回读。"
          : staleIdentity
            ? "未能完成微信公众号实时会话校验（仅读取到标签或缓存身份），无法只读回读。"
            : account?.loggedIn
              ? "缺少公众号 token，无法只读回读。"
              : "微信公众号未登录，无法只读回读。",
        published: false,
        verified: false,
        updated: false,
        reverified: false,
      });
    }
    if (record.accountId && (!account.accountId || String(record.accountId) !== String(account.accountId))) {
      return redactWechatTokens({
        ...presentRecord(record),
        ok: false,
        status: ARTICLE_STATES.FAILED,
        previousStatus: record.status,
        code: ARTICLE_ERROR_CODES.ACCOUNT_MISMATCH,
        error: "当前微信公众号与历史运行记录账号不一致，拒绝跨账号对账。",
        account: safeAccount,
        published: false,
        verified: false,
        updated: false,
        reverified: false,
      });
    }
    const recordedAppMsgId = String(record.draft?.appmsgid || record.appmsgid || "").trim() || null;
    const callerAppMsgId = String(query.appmsgid || "").trim() || null;
    if (recordedAppMsgId && callerAppMsgId && callerAppMsgId !== recordedAppMsgId) {
      return redactWechatTokens({
        ...presentRecord(record),
        ok: false,
        status: ARTICLE_STATES.NEEDS_REVIEW,
        previousStatus: record.status,
        code: ARTICLE_ERROR_CODES.VERIFY_MISMATCH,
        reason: "appmsgid_mismatch",
        error: `查询传入的 appmsgid (${callerAppMsgId}) 与台账记录 (${recordedAppMsgId}) 不一致。`,
        published: false,
        verified: false,
        updated: false,
        reverified: true,
      });
    }
    if (!recordedAppMsgId && (record.reason === "aborted_by_guard" || record.reason === "driver_failed_before_save")) {
      return redactWechatTokens({
        ...presentRecord(record),
        ok: false,
        status: ARTICLE_STATES.NEEDS_REVIEW,
        previousStatus: record.status,
        code: record.code || ARTICLE_ERROR_CODES.VERIFY_MISMATCH,
        reason: record.reason,
        error: "该运行记录在保存前已中止，未写入草稿，拒绝按标题认领草稿箱中其它草稿。",
        published: false,
        verified: false,
        updated: false,
        reverified: true,
      });
    }
    if (!recordedAppMsgId && record.baselineTrusted !== true) {
      return redactWechatTokens({
        ...presentRecord(record),
        ok: false,
        status: ARTICLE_STATES.NEEDS_REVIEW,
        previousStatus: record.status,
        code: ARTICLE_ERROR_CODES.VERIFY_MISMATCH,
        reason: "baseline_unavailable",
        error: "该运行记录缺少完整写前草稿箱基线且台账无已记录 appmsgid，拒绝信任外部 appmsgid 或按标题猜测。",
        published: false,
        verified: false,
        updated: false,
        reverified: true,
      });
    }
    assertNotAborted(ctx);
    const candidateAppMsgId = recordedAppMsgId || callerAppMsgId || null;
    const expected = record.expect || {
      title: record.title,
      minBodyChars: record.minBodyChars,
      expectedImages: record.expectedImages,
      coverPolicy: record.coverPolicy,
      bodyAnchors: record.bodyAnchors || [],
    };
    const verify = await verifyWechatDraft({
      expected,
      baselineIds: record.baselineIds || [],
      candidateAppMsgId,
      allowExistingDraft: record.status === ARTICLE_STATES.DRAFT_VERIFIED,
      chromeApi: ctx.chromeApi,
      token: account.token,
      ownership: ctx.ownership,
      waitForTab: ctx.waitForTab,
      readListFn: deps.readListFn,
      inspectFn: deps.inspectFn,
      windowId: ctx.windowId,
      requireWindowId: ctx.requireWindowId,
    });
    const cleanEditUrl = verify.editUrl ? stripWechatTokenFromUrl(verify.editUrl) : null;
    if (verify.verified && UPGRADABLE_STATUSES.has(record.status)) {
      const updated = {
        ...presentRecord(record),
        ok: true,
        status: ARTICLE_STATES.DRAFT_VERIFIED,
        verified: true,
        published: false,
        account: safeAccount,
        code: null,
        error: null,
        reason: null,
        readback: verify.readback,
        verifiedBy: "independent_readback",
        draft: {
          ...(sanitizeDraftObject(record.draft) || {}),
          appmsgid: verify.appmsgid,
          editUrl: cleanEditUrl,
          editorTabId: record.draft?.editorTabId ?? null,
        },
        appmsgid: verify.appmsgid,
        editorUrl: cleanEditUrl,
        warnings: [...(record.warnings || []), ...(verify.warnings || [])],
        completedAt: Date.now(),
        finishedAt: new Date().toISOString(),
      };
      await ctx.ledger.upsertRun(updated);
      result = { ...presentRecord(updated), updated: true, reverified: true };
    } else if (verify.verified) {
      result = {
        ...presentRecord(record),
        ok: true,
        status: ARTICLE_STATES.DRAFT_VERIFIED,
        verified: true,
        account: safeAccount,
        code: null,
        error: null,
        reason: null,
        readback: verify.readback || record.readback || null,
        updated: false,
        reverified: true,
        published: false,
      };
    } else {
      if (verify.code === ARTICLE_ERROR_CODES.WECHAT_LOGIN_REQUIRED) await noteOrigin(ctx, "login");
      if (verify.code === ARTICLE_ERROR_CODES.CAPTCHA_REQUIRED) await noteOrigin(ctx, "captcha");
      const liveStatus =
        verify.status === ARTICLE_STATES.FAILED
          ? ARTICLE_STATES.FAILED
          : ARTICLE_STATES.NEEDS_REVIEW;
      const shouldInvalidateVerified =
        record.status === ARTICLE_STATES.DRAFT_VERIFIED &&
        (verify.reason === "draft_not_listed" ||
          verify.reason === "draft_not_found" ||
          (Array.isArray(verify.mismatches) && verify.mismatches.length > 0));
      let updated = false;
      if (shouldInvalidateVerified) {
        const downgraded = {
          ...presentRecord(record),
          ok: false,
          verified: false,
          status: ARTICLE_STATES.NEEDS_REVIEW,
          previousStatus: record.status,
          account: safeAccount,
          code: verify.code || ARTICLE_ERROR_CODES.VERIFY_MISMATCH,
          error: verify.error || null,
          reason: verify.reason || null,
          mismatches: verify.mismatches || [],
          readback: verify.readback || null,
          reverifiedAt: Date.now(),
          published: false,
        };
        await ctx.ledger.upsertRun(downgraded);
        updated = true;
      }
      result = {
        ...presentRecord(record),
        ok: false,
        verified: false,
        status: liveStatus,
        previousStatus: record.status,
        account: safeAccount,
        code: verify.code || ARTICLE_ERROR_CODES.VERIFY_MISMATCH,
        error: verify.error || null,
        reason: verify.reason || null,
        mismatches: verify.mismatches || [],
        readback: verify.readback || null,
        updated,
        reverified: true,
        published: false,
      };
    }
  } catch (err) {
    if (err?.code === "ABORTED") {
      return envelope({ code: "ABORTED", error: err.message });
    }
    throw err;
  } finally {
    await ctx.ownership.cleanupOwnedTabs({ closeRoles: ["verify", "account_probe"], keepEditor: true });
  }
  return redactWechatTokens(result);
}
