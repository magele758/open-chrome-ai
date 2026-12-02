/**
 * Absolute binary resolver for external agent CLIs.
 * Never spawns interactive shells (`zsh -lic`): resolves strictly via
 * explicit overrides, ~/.pagelens/bin-index.json (0600), PATH, and fixed paths.
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export const DEFAULT_BIN_NAMES = Object.freeze(["hc", "herdr-app", "orca", "kunlun-zoom", "opc-os"]);

const SAFE_BIN_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;

export function FIXED_CANDIDATES(name, home = os.homedir()) {
  const binName = String(name || "").trim();
  if (!SAFE_BIN_NAME_RE.test(binName)) return [];
  const homeDir = path.resolve(home || os.homedir());

  const list = [
    path.join(homeDir, ".local", "bin", binName),
    `/opt/homebrew/bin/${binName}`,
    `/usr/local/bin/${binName}`,
  ];

  if (binName === "herdr-core") {
    list.push(path.join(homeDir, ".local", "share", "herdr-core", "current", "Contents", "MacOS", "herdr-core"));
  } else if (binName === "hc") {
    list.push(path.join(homeDir, ".local", "share", "herdr-core", "current", "Contents", "MacOS", "herdr-core"));
  } else if (binName === "herdr-app") {
    list.push("/Applications/Herdr.app/Contents/MacOS/Herdr");
    list.push(path.join(homeDir, "Applications", "Herdr.app", "Contents", "MacOS", "Herdr"));
  } else if (binName === "orca") {
    list.push("/usr/local/bin/orca");
    list.push("/Applications/Orca.app/Contents/MacOS/orca");
    list.push("/Applications/Orca.app/Contents/MacOS/Orca");
    list.push(path.join(homeDir, "Applications", "Orca.app", "Contents", "MacOS", "orca"));
  }

  return [...new Set(list)];
}

export function defaultBinIndexPath(home = os.homedir()) {
  return path.join(path.resolve(home || os.homedir()), ".pagelens", "bin-index.json");
}

function isExecutableFile(filePath) {
  if (typeof filePath !== "string" || !filePath.trim() || filePath.includes("\0")) return false;
  if (!path.isAbsolute(filePath)) return false;
  try {
    const st = fs.statSync(filePath);
    if (!st.isFile()) return false;
    if (process.platform !== "win32") {
      fs.accessSync(filePath, fs.constants.X_OK);
    }
    return true;
  } catch {
    return false;
  }
}

function candidatesFromEnvPath(name, env = process.env) {
  const rawPath = String(env?.PATH || "");
  if (!rawPath) return [];
  const out = [];
  for (const dir of rawPath.split(path.delimiter)) {
    const trimmed = dir.trim();
    if (!trimmed || !path.isAbsolute(trimmed)) continue;
    out.push(path.join(trimmed, name));
  }
  return out;
}

function readBinIndex(indexPath) {
  if (!indexPath || !fs.existsSync(indexPath)) return null;
  try {
    const parsed = JSON.parse(fs.readFileSync(indexPath, "utf8"));
    if (!parsed || typeof parsed !== "object") return null;
    if (parsed.bins && typeof parsed.bins === "object") return parsed.bins;
    return parsed;
  } catch {
    return null;
  }
}

function probeSingleBinary(name, { home, env, overrides } = {}) {
  const binName = String(name || "").trim();
  if (!SAFE_BIN_NAME_RE.test(binName)) return null;

  const override = overrides?.[binName];
  if (override && isExecutableFile(override)) return path.resolve(override);

  for (const p of candidatesFromEnvPath(binName, env)) {
    if (isExecutableFile(p)) return path.resolve(p);
  }

  for (const p of FIXED_CANDIDATES(binName, home)) {
    if (isExecutableFile(p)) return path.resolve(p);
  }

  return null;
}

export function writeBinIndex({
  indexPath,
  home = os.homedir(),
  env = process.env,
  names = DEFAULT_BIN_NAMES,
  overrides = {},
} = {}) {
  const resolvedHome = path.resolve(home || os.homedir());
  const targetPath = path.resolve(indexPath || defaultBinIndexPath(resolvedHome));
  const bins = {};

  for (const name of names) {
    bins[name] = probeSingleBinary(name, { home: resolvedHome, env, overrides });
  }

  const updatedAt = new Date().toISOString();
  const payload = {
    version: 1,
    updatedAt,
    bins,
  };

  const dir = path.dirname(targetPath);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  try {
    fs.chmodSync(dir, 0o700);
  } catch {
    /* ignore on non-POSIX */
  }
  fs.writeFileSync(targetPath, `${JSON.stringify(payload, null, 2)}\n`, { mode: 0o600 });
  try {
    fs.chmodSync(targetPath, 0o600);
  } catch {
    /* ignore on non-POSIX */
  }

  return { indexPath: targetPath, bins, updatedAt };
}

export function createBinResolver({
  indexPath,
  home = os.homedir(),
  env = process.env,
  overrides = {},
  names = DEFAULT_BIN_NAMES,
} = {}) {
  const resolvedHome = path.resolve(home || os.homedir());
  const targetIndexPath = path.resolve(indexPath || defaultBinIndexPath(resolvedHome));
  let cachedMtimeMs = -1;
  let cachedBins = null;

  function loadIndexedBins() {
    try {
      const st = fs.statSync(targetIndexPath);
      if (cachedBins && st.mtimeMs === cachedMtimeMs) return cachedBins;
      cachedMtimeMs = st.mtimeMs;
      cachedBins = readBinIndex(targetIndexPath) || {};
      return cachedBins;
    } catch {
      cachedMtimeMs = -1;
      cachedBins = {};
      return cachedBins;
    }
  }

  function resolve(name) {
    const binName = String(name || "").trim();
    if (!SAFE_BIN_NAME_RE.test(binName)) return null;

    const override = overrides?.[binName];
    if (override && isExecutableFile(override)) return path.resolve(override);

    const indexed = loadIndexedBins();
    const fromIndex = indexed?.[binName];
    if (typeof fromIndex === "string" && isExecutableFile(fromIndex)) {
      return path.resolve(fromIndex);
    }

    for (const p of candidatesFromEnvPath(binName, env)) {
      if (isExecutableFile(p)) return path.resolve(p);
    }

    for (const p of FIXED_CANDIDATES(binName, resolvedHome)) {
      if (isExecutableFile(p)) return path.resolve(p);
    }

    return null;
  }

  function resolveAll(targetNames = names) {
    const out = {};
    for (const name of targetNames) {
      out[name] = resolve(name);
    }
    return out;
  }

  return {
    indexPath: targetIndexPath,
    resolve,
    resolveAll,
  };
}
