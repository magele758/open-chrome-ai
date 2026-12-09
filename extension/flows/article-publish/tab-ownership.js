/**
 * Tab ownership for daily-Chrome draft writing.
 * Cleanup may close only tabs this task registered. It never scans the browser tab list.
 */

import { isWechatDraftEditorUrl, isWechatLoginUrl, stripWechatTokenFromUrl } from "./routes.js";

function tabKey(tabId) {
  return String(tabId);
}

function isMissingTabError(err) {
  const message = String(err?.message || err || "");
  const code = String(err?.code || "");
  return /No tab with id/i.test(message) || code === "TAB_NOT_FOUND" || /TAB_NOT_FOUND/.test(message);
}

function parseUrlSafe(url) {
  try {
    return new URL(String(url || ""));
  } catch {
    return null;
  }
}

function liveUrlSafeToClose(liveUrl, meta = {}) {
  const url = String(liveUrl || "").trim();
  if (!url || url === "about:blank") return true;
  if (isWechatLoginUrl(url)) return true;
  const expectedUrl = String(meta?.expectedUrl || "").trim();
  if (!expectedUrl) {
    if (meta?.purpose !== "draft_detail" && isWechatDraftEditorUrl(url)) return false;
    return true;
  }
  const expected = parseUrlSafe(expectedUrl);
  const actual = parseUrlSafe(url);
  if (!expected || !actual) return false;
  if (actual.origin !== expected.origin || actual.pathname !== expected.pathname) return false;
  const expectedType = expected.searchParams.get("type") || "";
  const actualType = actual.searchParams.get("type") || "";
  if (expectedType && actualType !== expectedType) return false;
  if (meta?.purpose === "draft_detail") {
    if (actual.searchParams.get("isNew") === "1") return false;
    const expectedId = expected.searchParams.get("appmsgid") || "";
    const actualId = actual.searchParams.get("appmsgid") || "";
    if (expectedId && actualId !== expectedId) return false;
    const expectedAction = expected.searchParams.get("action") || "";
    const actualAction = actual.searchParams.get("action") || "";
    if (expectedAction && actualAction !== expectedAction) return false;
    return true;
  }
  if (isWechatDraftEditorUrl(url)) return false;
  const expectedAction = expected.searchParams.get("action") || "";
  const actualAction = actual.searchParams.get("action") || "";
  if (expectedAction && actualAction !== expectedAction) return false;
  return true;
}

export function createTabOwnership({ chromeApi = globalThis.chrome, isProtectedTab = null } = {}) {
  const owned = new Map();

  return {
    registerTab(tabId, role, meta = {}) {
      const cleanMeta = meta && typeof meta === "object" ? { ...meta } : {};
      if (cleanMeta.expectedUrl) cleanMeta.expectedUrl = stripWechatTokenFromUrl(cleanMeta.expectedUrl);
      if (cleanMeta.url) cleanMeta.url = stripWechatTokenFromUrl(cleanMeta.url);
      const record = { tabId, role, meta: cleanMeta, registeredAt: Date.now() };
      owned.set(tabKey(tabId), record);
      return { ...record };
    },
    isOwned(tabId) {
      return owned.has(tabKey(tabId));
    },
    getOwnedTabs() {
      return [...owned.values()].map((record) => ({ ...record, meta: { ...record.meta } }));
    },
    async cleanupOwnedTabs({ closeRoles = ["verify", "account_probe"], keepEditor = true, forceKeepTabIds = [] } = {}) {
      if (owned.size === 0) return { closed: [], results: [] };
      const keep = new Set((forceKeepTabIds || []).map((id) => tabKey(id)));
      const roles = new Set(closeRoles || []);
      const results = [];
      for (const record of [...owned.values()]) {
        const { tabId, role, meta } = record;
        if (keepEditor !== false && role === "editor") {
          results.push({ tabId, role: "editor", outcome: "kept_for_review" });
          continue;
        }
        let protectedTab = false;
        if (typeof isProtectedTab === "function") {
          try {
            protectedTab = Boolean(await isProtectedTab(tabId));
          } catch (err) {
            results.push({ tabId, role, outcome: "error", error: String(err?.message || err) });
            continue;
          }
        }
        if (protectedTab) {
          results.push({ tabId, role, outcome: "skipped_protected" });
          continue;
        }
        if (!roles.has(role) || keep.has(tabKey(tabId))) {
          results.push({ tabId, role, outcome: "kept" });
          continue;
        }
        if (typeof chromeApi?.tabs?.get === "function") {
          let liveTab;
          try {
            liveTab = await chromeApi.tabs.get(tabId);
          } catch (err) {
            if (isMissingTabError(err)) {
              owned.delete(tabKey(tabId));
              results.push({ tabId, role, outcome: "already_closed" });
              continue;
            }
            results.push({ tabId, role, outcome: "error", error: String(err?.message || err) });
            continue;
          }
          if (liveTab && typeof liveTab.groupId === "number" && Number.isFinite(liveTab.groupId) && liveTab.groupId !== -1) {
            results.push({ tabId, role, outcome: "skipped_grouped", groupId: liveTab.groupId });
            continue;
          }
          if (liveTab?.pinned === true) {
            results.push({ tabId, role, outcome: "skipped_pinned" });
            continue;
          }
          if (liveTab?.active === true) {
            results.push({ tabId, role, outcome: "skipped_active" });
            continue;
          }
          if (!liveUrlSafeToClose(liveTab?.url, meta)) {
            results.push({ tabId, role, outcome: "skipped_navigated", url: stripWechatTokenFromUrl(liveTab?.url || "") });
            continue;
          }
          if (liveTab?.pendingUrl && !liveUrlSafeToClose(liveTab.pendingUrl, meta)) {
            results.push({ tabId, role, outcome: "skipped_navigated", pendingUrl: stripWechatTokenFromUrl(liveTab.pendingUrl) });
            continue;
          }
        }
        try {
          await chromeApi.tabs.remove(tabId);
          owned.delete(tabKey(tabId));
          results.push({ tabId, role, outcome: "closed" });
        } catch (err) {
          if (isMissingTabError(err)) {
            owned.delete(tabKey(tabId));
            results.push({ tabId, role, outcome: "already_closed" });
            continue;
          }
          results.push({ tabId, role, outcome: "error", error: String(err?.message || err) });
        }
      }
      return {
        closed: results.filter((item) => item.outcome === "closed"),
        results,
      };
    },
  };
}
