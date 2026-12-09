/** Suno page routing. Pure: no Chrome APIs and no network. */

export const SUNO_CREATE_URL = "https://suno.com/create";

export const SUNO_ALLOWED_HOSTS = new Set(["suno.com", "www.suno.com"]);

const SONG_UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const SONG_PATH = /^\/song\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\/?$/i;
const LOGIN_PATH = /^\/(?:sign-in|sign-up|login|signup|sso-callback)(?:\/|$)/i;

function asUrl(raw) {
  if (raw instanceof URL) return raw;
  if (typeof raw !== "string") return null;
  const value = raw.trim();
  if (!value) return null;
  try { return new URL(value); } catch { return null; }
}

/** Login hosts are accounts/clerk on suno.com, including nested accounts.* / clerk.* names. */
function isLoginHost(hostname) {
  const host = String(hostname || "").toLowerCase();
  if (host === "accounts.suno.com" || host === "clerk.suno.com") return true;
  if (!host.endsWith(".suno.com")) return false;
  return host.startsWith("accounts.") || host.startsWith("clerk.");
}

function rejected(url) {
  return url.protocol !== "https:" || url.username !== "" || url.password !== "" || url.port !== "";
}

/**
 * Classify a Suno URL.
 * @returns {{kind:"login",url:string}
 *   |{kind:"create",url:string,canonicalUrl:string}
 *   |{kind:"library",url:string}
 *   |{kind:"song",songId:string,url:string,canonicalUrl:string}
 *   |{kind:"other",url:string}
 *   |null}
 */
export function parseSunoUrl(raw) {
  const url = asUrl(raw);
  if (!url || rejected(url)) return null;
  if (isLoginHost(url.hostname)) return { kind: "login", url: url.href };
  if (!SUNO_ALLOWED_HOSTS.has(url.hostname)) return null;
  const path = url.pathname;
  if (LOGIN_PATH.test(path)) return { kind: "login", url: url.href };
  if (path === "/create") {
    return { kind: "create", url: url.href, canonicalUrl: SUNO_CREATE_URL };
  }
  if (path === "/me" || path === "/me/") return { kind: "library", url: url.href };
  const song = path.match(SONG_PATH);
  if (song) {
    const songId = song[1].toLowerCase();
    return { kind: "song", songId, url: url.href, canonicalUrl: canonicalSongUrl(songId) };
  }
  return { kind: "other", url: url.href };
}

export function isSunoCreatePage(raw) {
  return parseSunoUrl(raw)?.kind === "create";
}

export function isSunoLibraryPage(raw) {
  return parseSunoUrl(raw)?.kind === "library";
}

export function isSunoSongPage(raw) {
  return parseSunoUrl(raw)?.kind === "song";
}

export function isSunoLoginUrl(raw) {
  return parseSunoUrl(raw)?.kind === "login";
}

/** @returns {string} `https://suno.com/song/<lowercase-uuid>` or "" */
export function canonicalSongUrl(uuid) {
  const value = String(uuid ?? "").trim();
  if (!SONG_UUID.test(value)) return "";
  return `https://suno.com/song/${value.toLowerCase()}`;
}

/**
 * Any https URL with no userinfo and no explicit port.
 * Suno host allow-listing is `parseSunoUrl`'s job; audio CDNs are other hosts.
 */
export function isSafeHttpsUrl(raw) {
  const url = asUrl(raw);
  if (!url || rejected(url)) return false;
  return url.hostname !== "";
}
