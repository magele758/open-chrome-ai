import assert from "node:assert/strict";

function snapshot(raw) {
  if (raw instanceof Map) return { count: raw.size, groups: raw };
  if (Array.isArray(raw)) {
    return { count: raw.length, groups: new Map(raw.map((group) => [group.guid, group])) };
  }
  if (raw && raw.groups instanceof Map) {
    return { count: raw.count ?? raw.groups.size, groups: raw.groups };
  }
  if (raw && Array.isArray(raw.groups)) {
    return {
      count: raw.count ?? raw.groups.length,
      groups: new Map(raw.groups.map((group) => [group.guid, group])),
    };
  }
  return { count: 0, groups: new Map() };
}

function controlUrl(group) {
  if (!group) return "";
  if (typeof group.url === "string" && group.url) return group.url;
  const tab = Array.isArray(group.tabs) ? group.tabs[0] : null;
  return typeof tab?.url === "string" ? tab.url : "";
}

/**
 * Prove a delete with an independent reader.
 * An empty reader is a failed read, not evidence that G was deleted.
 */
export function judgeSavedGroupDeletion(reader, { deletedGuid, controlGuid } = {}) {
  const snap = snapshot(typeof reader === "function" ? reader() : reader);
  if (snap.count === 0 || snap.groups.size === 0) {
    return { status: "failed", reason: "empty-reader" };
  }
  if (snap.groups.has(deletedGuid)) return { status: "failed", reason: "still-present" };
  const control = snap.groups.get(controlGuid);
  const url = controlUrl(control);
  if (!control?.title || !url) return { status: "failed", reason: "control-incomplete" };
  return { status: "passed", control: { guid: controlGuid, title: control.title, url } };
}

/** Missing window B fixture cannot be scored as a successful cross-window delete. */
export function judgeCrossWindowDeletion(fixture = {}) {
  if (fixture.windowB == null) return { status: "undetermined", reason: "missing-window-b" };
  return judgeSavedGroupDeletion(
    () => fixture.windowB.groups ?? fixture.windowB,
    { deletedGuid: fixture.deletedGuid, controlGuid: fixture.controlGuid },
  );
}

const store = new Map([
  ["G", { guid: "G", title: "待删除", url: "https://g.example/gone" }],
  ["H", { guid: "H", title: "对照保留", url: "https://h.example/keep", tabs: [{ url: "https://h.example/keep" }] }],
]);
store.delete("G");
const independent = () => ({ count: store.size, groups: new Map(store) });
const kept = judgeSavedGroupDeletion(independent, { deletedGuid: "G", controlGuid: "H" });
assert.equal(kept.status, "passed");
assert.equal(store.has("G"), false);
assert.equal(kept.control.title, "对照保留");
assert.equal(kept.control.url, "https://h.example/keep");

const emptyMap = judgeSavedGroupDeletion(() => new Map(), { deletedGuid: "G", controlGuid: "H" });
assert.equal(emptyMap.status, "failed");
assert.notEqual(emptyMap.status, "passed");

const zeroGroups = judgeSavedGroupDeletion(() => ({ count: 0, groups: [] }), { deletedGuid: "G", controlGuid: "H" });
assert.equal(zeroGroups.status, "failed");
assert.equal(zeroGroups.reason, "empty-reader");

const missingWindow = judgeCrossWindowDeletion({
  windowA: { groups: independent() },
  deletedGuid: "G",
  controlGuid: "H",
});
assert.equal(missingWindow.status, "undetermined");
assert.notEqual(missingWindow.status, "passed");

const withWindowB = judgeCrossWindowDeletion({
  windowB: { groups: independent() },
  deletedGuid: "G",
  controlGuid: "H",
});
assert.equal(withWindowB.status, "passed");
assert.equal(withWindowB.control.title, "对照保留");
assert.equal(withWindowB.control.url, "https://h.example/keep");

console.log("PASS saved tab groups oracle");
