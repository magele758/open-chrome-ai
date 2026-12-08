#!/usr/bin/env node
/**
 * Pure dispatch planner for triage incidents.
 * Default CLI is dry-run. It never executes hflow, never closeout --apply,
 * and never restarts a remote service.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { buildHflowSpec } from "./triage.mjs";

const NON_CODE = new Set(["infra", "auth", "telemetry_gap"]);
const DEFAULT_COOLDOWN_MS = 6 * 3600 * 1000;
const MAX_ATTEMPTS = 2;

function clampMaxAttempts(value) {
  const n = Number(value);
  if (!Number.isFinite(n) || n < 0) return MAX_ATTEMPTS;
  return Math.min(MAX_ATTEMPTS, Math.floor(n));
}

function clampCooldown(value) {
  const n = Number(value);
  if (!Number.isFinite(n) || n < 0) return DEFAULT_COOLDOWN_MS;
  return n;
}

export function defaultStatePath() {
  return path.join(os.homedir(), ".pagelens", "obs-state.json");
}

function emptyState() {
  return { fingerprints: {} };
}

function cloneState(state) {
  const source = state && typeof state === "object" ? state : emptyState();
  const fingerprints = {};
  const rows = source.fingerprints && typeof source.fingerprints === "object" ? source.fingerprints : {};
  for (const [key, value] of Object.entries(rows)) {
    const rawAttempts = Number(value?.attempts);
    const rawLastAt = Number(value?.lastAt);
    fingerprints[key] = {
      attempts: Number.isFinite(rawAttempts) && rawAttempts > 0 ? Math.floor(rawAttempts) : 0,
      lastAt: Number.isFinite(rawLastAt) && rawLastAt > 0 ? rawLastAt : 0,
      lastAction: value?.lastAction || null,
      class: value?.class || null,
    };
  }
  return { fingerprints };
}

function specPathFor(incident, specDir, repoPath) {
  const dir = specDir || path.join(repoPath || process.cwd(), "obs-specs");
  const safe = String(incident.fingerprint || "incident").replace(/[^A-Za-z0-9._-]+/g, "-");
  return path.join(dir, `${safe}.json`);
}

function notifyAction(incident) {
  return {
    action: "notify",
    channel: "inbox",
    fingerprint: incident.fingerprint,
    class: incident.class,
    severity: incident.severity,
    title: incident.title,
    component: incident.component,
    errorCode: incident.errorCode,
    count: incident.count,
    recommendedAction: incident.recommendedAction,
    subject: `[${incident.class}] ${incident.fingerprint} ${incident.title}`,
    body: incident.recommendedAction,
  };
}

/**
 * Plan the next action per incident and return the next state.
 * Does not write disk and does not spawn hflow.
 */
export function planDispatches(incidents, {
  state = emptyState(),
  now = Date.now(),
  maxAttempts = 2,
  cooldownMs = DEFAULT_COOLDOWN_MS,
  repoPath = process.cwd(),
  specDir,
} = {}) {
  const attemptLimit = clampMaxAttempts(maxAttempts);
  const cooldown = clampCooldown(cooldownMs);
  const next = cloneState(state);
  const actions = [];
  const rows = Array.isArray(incidents) ? incidents : [];
  for (const incident of rows) {
    if (!incident || typeof incident !== "object" || !incident.fingerprint) continue;
    const fp = incident.fingerprint;
    const prev = next.fingerprints[fp] || { attempts: 0, lastAt: 0, lastAction: null, class: incident.class };
    const seenBefore = prev.lastAction != null || prev.attempts > 0;
    const inCooldown = seenBefore && now - prev.lastAt < cooldown;

    if (NON_CODE.has(incident.class)) {
      if (inCooldown) {
        actions.push({ action: "skip_cooldown", fingerprint: fp, class: incident.class, reason: "cooldown" });
        continue;
      }
      actions.push(notifyAction(incident));
      next.fingerprints[fp] = {
        attempts: prev.attempts,
        lastAt: now,
        lastAction: "notify",
        class: incident.class,
      };
      continue;
    }

    if (incident.class !== "code") {
      actions.push({ action: "skip_invalid", fingerprint: fp, class: incident.class || null, reason: "unknown_class" });
      continue;
    }

    if (prev.attempts >= attemptLimit) {
      actions.push({
        action: "halt_circuit_breaker",
        fingerprint: fp,
        class: "code",
        reason: "max_attempts_reached",
        attempts: prev.attempts,
      });
      continue;
    }
    if (inCooldown) {
      actions.push({ action: "skip_cooldown", fingerprint: fp, class: "code", reason: "cooldown" });
      continue;
    }

    const spec = buildHflowSpec(incident, { repoPath });
    const specFile = specPathFor(incident, specDir, repoPath);
    actions.push({
      action: "emit_hflow_spec",
      fingerprint: fp,
      class: "code",
      spec,
      specFile,
      nextCommands: [
        `hflow decompose --spec-file ${specFile}`,
        `hflow audit --spec-file ${specFile}`,
        "plannotator review --gate --json",
      ],
    });
    next.fingerprints[fp] = {
      attempts: prev.attempts + 1,
      lastAt: now,
      lastAction: "emit_hflow_spec",
      class: "code",
    };
  }
  return { actions, state: next };
}

function parseArgs(argv) {
  const out = { explicitDryRun: false, writeState: false };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--dry-run") {
      out.explicitDryRun = true;
      continue;
    }
    if (arg === "--write-state") {
      out.writeState = true;
      continue;
    }
    if (!arg.startsWith("--")) continue;
    const eq = arg.indexOf("=");
    if (eq > 2) {
      out[arg.slice(2, eq)] = arg.slice(eq + 1);
      continue;
    }
    const key = arg.slice(2);
    const next = argv[i + 1];
    if (next == null || next.startsWith("--")) out[key] = true;
    else {
      out[key] = next;
      i += 1;
    }
  }
  return out;
}

function readJson(file) {
  const parsed = JSON.parse(fs.readFileSync(file, "utf8"));
  if (Array.isArray(parsed)) return parsed;
  if (Array.isArray(parsed?.incidents)) return parsed.incidents;
  throw new Error("incidents file must be an array or { incidents: [] }");
}

export function loadState(file) {
  if (!file || !fs.existsSync(file)) return emptyState();
  const parsed = JSON.parse(fs.readFileSync(file, "utf8"));
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("state file is not an object");
  return cloneState(parsed);
}

function isDirectRun() {
  const entry = process.argv[1];
  if (!entry) return false;
  return import.meta.url === pathToFileURL(path.resolve(entry)).href;
}

function writeFileAtomic(file, content) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.tmp.${process.pid}.${Date.now()}`;
  fs.writeFileSync(tmp, content);
  fs.renameSync(tmp, file);
}

function main() {
  const args = parseArgs(process.argv.slice(2));
  if (!args.incidents) {
    console.error("Usage: dispatch-loop.mjs --incidents <file> [--state <file>] [--emit-dir <dir>] [--write-state] [--repo <path>]");
    console.error("Dry-run is the default. This command never runs hflow closeout --apply.");
    process.exit(2);
  }
  const incidents = readJson(args.incidents);
  const stateFile = args.state || defaultStatePath();
  const state = loadState(stateFile);
  const emitDir = typeof args["emit-dir"] === "string" ? args["emit-dir"] : "";
  const explicitDryRun = args.explicitDryRun === true;
  const parsedNow = args.now != null ? Number(args.now) : Date.now();
  const plan = planDispatches(incidents, {
    state,
    now: Number.isFinite(parsedNow) ? parsedNow : Date.now(),
    maxAttempts: args["max-attempts"] != null ? args["max-attempts"] : 2,
    cooldownMs: args["cooldown-ms"] != null ? args["cooldown-ms"] : DEFAULT_COOLDOWN_MS,
    repoPath: args.repo || process.cwd(),
    specDir: emitDir || undefined,
  });
  const persistSpecs = !explicitDryRun && Boolean(emitDir);
  const persistState = !explicitDryRun && (Boolean(args.writeState) || Boolean(emitDir));
  let stateToWrite = plan.state;
  if (persistState && !persistSpecs) {
    // Do not burn code-dispatch attempt budget when no spec files are being written.
    const preserved = cloneState(state);
    for (const [fp, entry] of Object.entries(plan.state.fingerprints)) {
      if (entry?.lastAction === "notify") preserved.fingerprints[fp] = entry;
    }
    stateToWrite = preserved;
  }
  if (persistState) {
    writeFileAtomic(stateFile, `${JSON.stringify(stateToWrite, null, 2)}\n`);
  }
  if (persistSpecs) {
    fs.mkdirSync(emitDir, { recursive: true });
    for (const action of plan.actions) {
      if (action.action !== "emit_hflow_spec") continue;
      writeFileAtomic(action.specFile, `${JSON.stringify(action.spec, null, 2)}\n`);
    }
  }
  const publicPlan = {
    dryRun: explicitDryRun || (!args.writeState && !emitDir),
    wroteState: persistState,
    wroteSpecs: persistSpecs,
    actions: plan.actions.map((action) => {
      if (action.action !== "emit_hflow_spec") return action;
      return { ...action, spec: { ...action.spec } };
    }),
    state: persistState ? stateToWrite : plan.state,
  };
  console.log(JSON.stringify(publicPlan, null, 2));
}

if (isDirectRun()) {
  try {
    main();
  } catch (err) {
    console.error(err?.message || String(err));
    process.exit(1);
  }
}
