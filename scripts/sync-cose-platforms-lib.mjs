#!/usr/bin/env node
/**
 * Sync or verify the pinned COSE multi-platform side-effect-free ESM bundle.
 *
 * Usage:
 *   node scripts/sync-cose-platforms-lib.mjs --check
 *   node scripts/sync-cose-platforms-lib.mjs --from /path/to/cose
 */

import { createHash } from "node:crypto";
import { copyFileSync, mkdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, "..");
const VENDOR_DIR = path.join(REPO_ROOT, "extension", "vendor", "cose-platforms");
const BUNDLE_PATH = path.join(VENDOR_DIR, "cose-platforms.mjs");
const MANIFEST_PATH = path.join(VENDOR_DIR, "manifest.json");
const LICENSE_PATH = path.join(VENDOR_DIR, "LICENSE-APACHE-2.0.txt");
const NOTICE_PATH = path.join(VENDOR_DIR, "NOTICE.md");

const REQUIRED_PLATFORMS = [
  "zhihu",
  "xiaohongshu",
  "bilibili",
  "douyin",
  "juejin",
  "csdn",
  "toutiao",
  "wangyihao",
];

const FORBIDDEN_PATTERNS = [
  "chrome.runtime.onMessage",
  "chrome.runtime.onMessageExternal",
  "chrome.offscreen.createDocument",
  "declarativeNetRequest",
];

function sha256(buf) {
  return createHash("sha256").update(buf).digest("hex");
}

function parseArgs(argv) {
  const out = { check: false, from: null };
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === "--check") out.check = true;
    else if (argv[i] === "--from" && argv[i + 1]) {
      out.from = argv[i + 1];
      i += 1;
    }
  }
  return out;
}

export async function verifyVendoredPlatformsBundle() {
  const manifest = JSON.parse(readFileSync(MANIFEST_PATH, "utf8"));
  const bytes = readFileSync(BUNDLE_PATH);
  const actualSha = sha256(bytes);
  if (actualSha !== manifest.sha256) {
    throw new Error(`cose-platforms.mjs SHA-256 mismatch: expected ${manifest.sha256}, got ${actualSha}`);
  }
  if (bytes.length !== manifest.bytes) {
    throw new Error(`cose-platforms.mjs byte size mismatch: expected ${manifest.bytes}, got ${bytes.length}`);
  }
  if (manifest.apiVersion !== 1) {
    throw new Error(`Unsupported cose-platforms apiVersion: ${manifest.apiVersion}`);
  }
  if (manifest.license !== "Apache-2.0") {
    throw new Error(`Expected Apache-2.0 license in manifest, got ${manifest.license}`);
  }
  readFileSync(LICENSE_PATH, "utf8");
  readFileSync(NOTICE_PATH, "utf8");

  const text = bytes.toString("utf8");
  for (const pat of FORBIDDEN_PATTERNS) {
    if (text.includes(pat)) {
      throw new Error(`Forbidden side-effect pattern found in vendored platforms bundle: ${pat}`);
    }
  }

  const mod = await import(`file://${BUNDLE_PATH}`);
  if (mod.COSE_PLATFORMS_LIB_API_VERSION !== 1) {
    throw new Error(`COSE_PLATFORMS_LIB_API_VERSION mismatch: ${mod.COSE_PLATFORMS_LIB_API_VERSION}`);
  }
  for (const sym of ["MULTI_PLATFORMS", "MULTI_SYNC_HANDLERS", "MULTI_PLATFORM_IDS", "detectUser"]) {
    if (!(sym in mod)) throw new Error(`Missing required export in cose-platforms.mjs: ${sym}`);
  }
  for (const id of REQUIRED_PLATFORMS) {
    if (typeof mod.MULTI_SYNC_HANDLERS[id] !== "function") {
      throw new Error(`Missing required platform sync handler in cose-platforms.mjs: ${id}`);
    }
  }

  return {
    ok: true,
    sha256: actualSha,
    bytes: bytes.length,
    apiVersion: manifest.apiVersion,
    sourceCommit: manifest.sourceCommit,
    platforms: REQUIRED_PLATFORMS,
  };
}

function syncFromCose(coseDir) {
  const root = path.resolve(coseDir);
  mkdirSync(VENDOR_DIR, { recursive: true });
  copyFileSync(path.join(root, "apps/extension/dist/lib-platforms/cose-platforms.mjs"), BUNDLE_PATH);
  copyFileSync(path.join(root, "apps/extension/dist/lib-platforms/cose-platforms.manifest.json"), MANIFEST_PATH);
  copyFileSync(path.join(root, "LICENSE"), LICENSE_PATH);
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const args = parseArgs(process.argv.slice(2));
  if (args.from) syncFromCose(args.from);
  const res = await verifyVendoredPlatformsBundle();
  console.log(JSON.stringify(res, null, 2));
}
