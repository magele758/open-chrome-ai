#!/usr/bin/env node
/**
 * Opt-in read-only live environment probe for PageLens External Agent Hubs.
 *
 * By default (when `PAGELENS_LIVE_HUB !== "1"`), prints "skipped" and exits 0
 * with ZERO network calls or subprocesses.
 *
 * When invoked with `PAGELENS_LIVE_HUB=1 node native/live_hub_probe.mjs`, runs
 * strictly read-only `probe()` (and optional target count `discover()`) across
 * all 4 adapters (`opc-os`, `agent-home`, `herdr`, `orca`) without ever
 * spawning daemons, launching `orca open`, or mutating running agents.
 */

import path from "node:path";
import { fileURLToPath } from "node:url";
import { createDefaultAdapters } from "./hubs/adapters/index.mjs";

export async function runLiveHubProbe({
  env = process.env,
  adapters = null,
  includeDiscover = true,
  log = console.log,
} = {}) {
  if (String(env.PAGELENS_LIVE_HUB || "") !== "1") {
    const result = {
      skipped: true,
      reason: "Set PAGELENS_LIVE_HUB=1 to run read-only live hub probes.",
      hubs: [],
    };
    log("[live_hub_probe] skipped (set PAGELENS_LIVE_HUB=1 to run read-only live hub probes)");
    return result;
  }

  const list = adapters || createDefaultAdapters({ env });
  const results = [];

  try {
    for (const adapter of list) {
      const startedAt = Date.now();
      let probeRes;
      try {
        probeRes = await adapter.probe();
      } catch (err) {
        probeRes = {
          available: false,
          endpoint: null,
          reason: err?.message || String(err),
          code: err?.code,
          capabilities: adapter.capabilities,
        };
      }

      let targetCount = null;
      let discoverError = null;
      if (includeDiscover && probeRes?.available) {
        try {
          const targets = await adapter.discover();
          targetCount = Array.isArray(targets) ? targets.length : 0;
        } catch (err) {
          discoverError = err?.message || String(err);
        }
      }

      results.push({
        id: adapter.id,
        title: adapter.title,
        transport: adapter.transport,
        available: Boolean(probeRes?.available),
        endpoint: probeRes?.endpoint ?? null,
        ...(probeRes?.version ? { version: probeRes.version } : {}),
        ...(probeRes?.reason ? { reason: probeRes.reason } : {}),
        ...(probeRes?.startHint ? { startHint: probeRes.startHint } : {}),
        ...(probeRes?.counts ? { counts: probeRes.counts } : {}),
        ...(targetCount !== null ? { discoveredTargets: targetCount } : {}),
        ...(discoverError ? { discoverError } : {}),
        ms: Date.now() - startedAt,
      });
    }
  } finally {
    for (const adapter of list) {
      try {
        adapter.close?.();
      } catch {
        // ignore cleanup errors
      }
    }
  }

  const report = { skipped: false, hubs: results };
  log(JSON.stringify(report, null, 2));
  return report;
}

const isMain =
  Boolean(process.argv[1]) && fileURLToPath(import.meta.url) === path.resolve(process.argv[1]);

if (isMain) {
  runLiveHubProbe().then(
    () => process.exit(0),
    (err) => {
      console.error("[live_hub_probe] failed:", err?.message || err);
      process.exit(1);
    },
  );
}
