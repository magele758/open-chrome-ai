import { shortcutsForPage } from "../flows/workflow-context.js";
import { requireOptionalFeature } from "../lib/optional-permissions.js";
import { $ } from "./dom.js";
import { hubPanel } from "./hub-panel.js";
import { hubDisplayName, isSafeHttpUrl } from "./hub-task-card.js";
import { launchWorkflowFeature } from "./workflow-catalog.js";

const IDENTIFY_TAB = "identify-tab";

let hubLookupSeq = 0;
let cachedHubLookup = { tabId: null, url: "", match: null };
let findReferenceFn = (url) => hubPanel.findReferenceForUrl(url);
let hubHandoffFn = (match) => {
  hubPanel.setHubTargetChip({
    hubId: match.hubId,
    targetId: match.targetId,
    targetName: match.name,
    cwd: match.cwd,
  });
  $("input")?.focus?.();
};

export function configureWorkflowHubShortcuts({ findReference, onHubHandoff } = {}) {
  if (typeof findReference === "function") findReferenceFn = findReference;
  if (typeof onHubHandoff === "function") hubHandoffFn = onHubHandoff;
  cachedHubLookup = { tabId: null, url: "", match: null };
}

function hubMatchKey(match) {
  if (!match) return "";
  return `hub:${match.hubId || ""}:${match.targetId || ""}:${match.name || ""}:${match.cwd || ""}`;
}

function paintWorkflowShortcuts(tab, hubMatch) {
  const root = $("workflow-shortcuts");
  if (!root) return;
  const { platform, page, features } = shortcutsForPage(tab?.url);
  const canIdentify = Number.isInteger(tab?.id) && !tab.url &&
    chrome.runtime.getManifest?.().optional_permissions?.includes("tabs");
  const visible = features.length > 0 || canIdentify || Boolean(hubMatch);
  const baseKey = canIdentify
    ? `${tab.id}:${IDENTIFY_TAB}`
    : features.length > 0
      ? `${tab.id}:${page.platform}:${page.productId || page.surface}:${features.map((item) => item.id).join(",")}`
      : hubMatch
        ? `${tab?.id ?? "tab"}:${tab?.url || ""}`
        : "";
  const key = visible ? `${baseKey}|${hubMatchKey(hubMatch)}` : "";
  if (root.dataset.target === key) return;
  root.dataset.target = key;
  root.hidden = !visible;
  const statusEl = $("workflow-shortcut-status");
  if (statusEl) statusEl.textContent = "";
  const items = $("workflow-shortcut-items");
  if (!items) return;
  items.replaceChildren();
  if (!visible) return;
  const name = $("workflow-shortcut-site");
  if (name) {
    name.hidden = canIdentify;
    name.textContent = platform?.name || (hubMatch ? "本机 Agent" : "");
    name.title = platform
      ? `${platform.name} ${page.surface === "seller" ? "商家后台" : "商品详情"}`
      : hubMatch
        ? `当前网页已关联 ${hubDisplayName(hubMatch.hubId)}`
        : "";
  }
  const shortcuts = canIdentify ? [{ id: IDENTIFY_TAB, name: "开启当前网页识别" }] : features;
  for (const feature of shortcuts) {
    const button = document.createElement("button");
    button.type = "button";
    button.dataset.workflow = feature.id;
    button.textContent = feature.name;
    items.append(button);
  }
  if (hubMatch) {
    const button = document.createElement("button");
    button.type = "button";
    button.className = "workflow-shortcut-hub";
    button.dataset.hubHandoff = JSON.stringify({
      hubId: hubMatch.hubId,
      targetId: hubMatch.targetId || "",
      name: hubMatch.name || "",
      cwd: hubMatch.cwd || "",
    });
    button.dataset.hubUrl = String(tab?.url || "");
    button.textContent = `关联到 ${hubDisplayName(hubMatch.hubId)} · ${hubMatch.name || "工作区"}`;
    items.append(button);
  }
}

export function renderWorkflowShortcuts(tab, options = {}) {
  const root = $("workflow-shortcuts");
  if (!root) return;
  const url = String(tab?.url || "");
  const tabId = tab?.id ?? null;

  if (Object.hasOwn(options, "hubMatch")) {
    cachedHubLookup = { tabId, url, match: options.hubMatch || null };
    paintWorkflowShortcuts(tab, cachedHubLookup.match);
    return;
  }

  const sameTabUrl = cachedHubLookup.tabId === tabId && cachedHubLookup.url === url;
  const currentMatch = sameTabUrl ? cachedHubLookup.match : null;
  paintWorkflowShortcuts(tab, currentMatch);

  if (options.skipHubLookup || !isSafeHttpUrl(url)) {
    if (!sameTabUrl) cachedHubLookup = { tabId, url, match: null };
    return;
  }
  if (sameTabUrl) return;

  const seq = ++hubLookupSeq;
  cachedHubLookup = { tabId, url, match: null };
  Promise.resolve(findReferenceFn?.(url))
    .then((match) => {
      if (seq !== hubLookupSeq) return;
      if (cachedHubLookup.tabId !== tabId || cachedHubLookup.url !== url) return;
      cachedHubLookup = { tabId, url, match: match || null };
      if (match) paintWorkflowShortcuts(tab, match);
    })
    .catch(() => {
      // Hub unavailable in offline / fixture environments — stay silent
    });
}

export function bindWorkflowShortcuts({ getTargetTab, handlers, onTabAccess, findReference, onHubHandoff }) {
  if (typeof findReference === "function") findReferenceFn = findReference;
  if (typeof onHubHandoff === "function") hubHandoffFn = onHubHandoff;
  const root = $("workflow-shortcuts");
  const status = $("workflow-shortcut-status");
  let busy = false;
  root?.addEventListener("click", async (event) => {
    const hubButton = event.target.closest("button[data-hub-handoff]");
    if (hubButton && !busy) {
      busy = true;
      if (status) status.textContent = "";
      const expectedUrl = hubButton.dataset.hubUrl || "";
      const target = root.dataset.target;
      try {
        const tab = await getTargetTab();
        if (!tab?.url || tab.url !== expectedUrl) {
          renderWorkflowShortcuts(tab);
          throw new Error("当前页面已切换，请从新的快捷入口打开。");
        }
        const match = JSON.parse(hubButton.dataset.hubHandoff);
        // Never steal or overwrite existing draft text in #input!
        await hubHandoffFn?.(match, tab);
      } catch (error) {
        if (status && root.dataset.target === target) {
          status.textContent = error?.message || "暂时无法关联此本机 Agent。";
        } else if (status) {
          status.textContent = error?.message || "当前页面已切换，请从新的快捷入口打开。";
        }
      } finally {
        busy = false;
      }
      return;
    }

    const button = event.target.closest("button[data-workflow]");
    if (!button || busy) return;
    busy = true;
    if (status) status.textContent = "";
    const target = root.dataset.target;
    try {
      if (button.dataset.workflow === IDENTIFY_TAB) {
        const denied = await requireOptionalFeature("tabs", { userGesture: true });
        if (denied) throw new Error(denied);
        await onTabAccess();
        return;
      }
      const tab = await getTargetTab();
      renderWorkflowShortcuts(tab);
      const { platform, features } = shortcutsForPage(tab?.url);
      const feature = features.find((item) => item.id === button.dataset.workflow);
      if (root.dataset.target !== target || !feature) throw new Error("当前页面已切换，请从新的快捷入口打开。");
      await launchWorkflowFeature(feature, platform.id, handlers);
    } catch (error) {
      if (status && root.dataset.target === target) status.textContent = error?.message || "暂时无法打开此工作流。";
    } finally {
      busy = false;
    }
  });
}
