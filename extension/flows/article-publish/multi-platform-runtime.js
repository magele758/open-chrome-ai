/**
 * Built-in multi-platform article publisher runtime (Wave 2 contract stub — implemented by multi-runtime shard).
 * Runs inside PageLens Service Worker using vendored cose-platforms.mjs (zero external COSE extension required).
 */

import {
  MULTI_PLATFORMS,
  MULTI_PLATFORM_IDS,
} from "../../vendor/cose-platforms/cose-platforms.mjs";
import { WECHAT_ORIGIN } from "./contracts.js";

export function listBuiltinPlatforms() {
  return [
    {
      id: "wechat",
      name: "WeChat",
      title: "微信公众号",
      url: WECHAT_ORIGIN,
      publishUrl: `${WECHAT_ORIGIN}/`,
      type: "wechat",
      autoPublish: false,
      draftOnly: true,
      usesWechatHtml: true,
      verifiedReadback: true,
    },
    ...MULTI_PLATFORMS.map((p) => ({ ...p, verifiedReadback: false })),
  ];
}

export async function runMultiPlatformPublish(_input = {}, _deps = {}) {
  throw new Error("runMultiPlatformPublish stub not yet implemented");
}

export async function checkMultiPlatformAccounts(_platforms = null, _deps = {}) {
  throw new Error("checkMultiPlatformAccounts stub not yet implemented");
}

export function getMultiPlatformRunStatus(_query = {}) {
  return { ok: false, found: false, runs: [], error: "No multi-platform runs recorded" };
}

export { MULTI_PLATFORM_IDS };
