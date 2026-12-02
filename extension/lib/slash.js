import { findSkill } from "./agent/skills.js";

const INLINE_BODY_MAX = 12000;
const SLASH_LIMIT = 20;
const DEFAULT_HUB_IDS = Object.freeze(["opc-os", "agent-home", "herdr", "orca"]);

export function skillCommandText(skill) {
  const name = String(skill?.name || skill?.id || "").trim() || "skill";
  return /\s/.test(name) ? `使用「${name}」` : `使用 ${name} skill`;
}

export function slashItemsFromSkills(skills) {
  return (skills || [])
    .filter((s) => s?.id)
    .map((s) => ({
      kind: "skill",
      id: s.id,
      name: s.name || s.id,
      hint: s.when || "",
      insert: skillCommandText(s),
      skill: s,
    }));
}

export function slashItemsFromHubs(hubs, { includeOffline = false } = {}) {
  return (hubs || [])
    .filter((hub) => hub?.id && (includeOffline || hub.available !== false))
    .map((hub) => ({
      kind: "hub",
      id: hub.id,
      name: hub.title || hub.name || hub.id,
      hint: hub.hint || "交给本机外部 Agent",
      hub,
    }));
}

export function parseSlashToken(text, cursor) {
  const s = String(text ?? "");
  const pos = Math.max(0, Math.min(s.length, Number.isFinite(cursor) ? cursor : s.length));
  const before = s.slice(0, pos);
  const m = before.match(/(^|\s)\/([^\s]*)$/);
  if (!m) return null;
  const query = m[2];
  const start = pos - query.length - 1;
  return { start, end: pos, query };
}

export function filterSlashItems(items, query) {
  const q = String(query || "").trim().toLowerCase();
  const list = Array.isArray(items) ? items : [];
  if (!q) return list.slice(0, SLASH_LIMIT);
  const scored = [];
  for (const item of list) {
    if (!item || typeof item !== "object") continue;
    const id = String(item.id || "").toLowerCase();
    const name = String(item.name || "").toLowerCase();
    const hint = String(item.hint || "").toLowerCase();
    const tail = id.split("/").pop();
    const aliases = (Array.isArray(item.aliases) ? item.aliases : Array.isArray(item.hub?.aliases) ? item.hub.aliases : [])
      .map((a) => String(a || "").toLowerCase())
      .filter(Boolean);
    let score = 0;
    if (id === q || name === q || aliases.includes(q)) score = 100;
    else if (id.startsWith(q) || name.startsWith(q) || tail.startsWith(q) || aliases.some((a) => a.startsWith(q))) score = 80;
    else if (id.includes(q) || name.includes(q) || tail.includes(q) || aliases.some((a) => a.includes(q))) score = 50;
    else if (hint.includes(q)) score = 20;
    else continue;
    scored.push({ item, score });
  }
  scored.sort(
    (a, b) =>
      b.score - a.score ||
      (a.item.kind === "hub" ? 0 : 1) - (b.item.kind === "hub" ? 0 : 1) ||
      String(a.item.id).localeCompare(String(b.item.id)),
  );
  return scored.map((x) => x.item).slice(0, SLASH_LIMIT);
}

export function applySlashItem(text, token, item) {
  const s = String(text ?? "");
  const start = Math.max(0, Number(token?.start) || 0);
  const end = Math.max(start, Number(token?.end) || start);
  if (item?.kind === "hub" && !item.insert) {
    const before = s.slice(0, start);
    const after = s.slice(end);
    const trimmedAfter = !before || /\s$/.test(before) ? after.replace(/^\s+/, "") : after;
    const next = `${before}${trimmedAfter}`;
    return { text: next, cursor: before.length, kind: "hub", hub: item.hub || item };
  }
  const insert = String(item?.insert || skillCommandText(item)).trim();
  const rest = s.slice(end).replace(/^\s*/, "");
  const next = rest ? `${s.slice(0, start)}${insert} ${rest}` : `${s.slice(0, start)}${insert} `;
  return { text: next, cursor: start + insert.length + 1 };
}

function skillMentions(text) {
  return String(text || "").matchAll(/使用(?:[^\S\r\n]*「(?<corner>[^「」\r\n]+)」|[^\S\r\n]*“(?<curly>[^“”\r\n]+)”|\s+(?<explicit>\S+?)\s+skill)/gi);
}

function mentionName({ corner, curly, explicit }) {
  return (corner ?? curly ?? explicit).trim();
}

function hubIdentifierSet(hubs) {
  const set = new Set(DEFAULT_HUB_IDS);
  const list = Array.isArray(hubs) ? hubs : Array.isArray(hubs?.hubs) ? hubs.hubs : [];
  for (const h of list) {
    if (!h) continue;
    if (typeof h === "string") {
      set.add(h.toLowerCase());
      continue;
    }
    for (const key of [h.id, h.name, h.title, h.hub?.id, h.hub?.title]) {
      const val = String(key || "").trim().toLowerCase();
      if (val) set.add(val);
    }
  }
  return set;
}

export function userInvokedSkill(text, skills, hubs) {
  if (hubs && typeof hubs === "object" && !Array.isArray(hubs) && hubs.hubTarget) return false;
  const s = String(text || "");
  const hubNames = hubIdentifierSet(hubs);
  const slashMatch = s.match(/^\s*\/([A-Za-z0-9_\-\/\u4e00-\u9fff]+)/);
  if (slashMatch) {
    const token = slashMatch[1].toLowerCase();
    const isHubToken = hubNames.has(token) && !(Array.isArray(skills) && findSkill(skills, token));
    if (!isHubToken) return true;
  }
  for (const { groups } of skillMentions(s)) {
    const name = mentionName(groups);
    if (groups.explicit) return true;
    // Before the catalog loads, quoted names are candidates (except known hub chip labels).
    // Once loaded, ordinary quoted text must not enable skill tools.
    if (skills == null) {
      if (!hubNames.has(name.toLowerCase())) return true;
    } else if (findSkill(skills, name)) {
      return true;
    }
  }
  return false;
}

export function mentionedSkills(text, skills) {
  const found = [];
  const seen = new Set();
  for (const { groups } of skillMentions(text)) {
    const hit = findSkill(skills, mentionName(groups));
    if (!hit) continue;
    const key = hit.id.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    found.push(hit);
  }
  return found;
}

export async function composeSkillPrompt(userText, skills, { loadBody } = {}) {
  const text = String(userText || "");
  const used = mentionedSkills(text, skills);
  if (!used.length) return text;
  const ready = [];
  for (const skill of used) {
    let s = skill;
    if (!s.body && typeof loadBody === "function") {
      s = (await loadBody(s)) || s;
    }
    ready.push(s);
  }
  const blocks = ready.map((s) => {
    if (s.body && s.body.length <= INLINE_BODY_MAX) {
      return `【skill:${s.id} ${s.name}】\n${s.body}`;
    }
    return `请先 load_skill，id 为「${s.id}」。`;
  });
  return `${text.trim()}\n\n按以下 skill 说明执行：\n\n${blocks.join("\n\n")}`;
}
