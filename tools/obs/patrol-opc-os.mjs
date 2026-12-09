#!/usr/bin/env node
/**
 * Scheduled read-only PageLens observability patrol -> OPC OS bridge.
 *
 * Runs triage + endpoint probes over recent ~/.pagelens/events/*.jsonl and
 * pagelens-media-helper.log, applies dispatch-loop guardrails (6h cooldown,
 * max 2 code attempts), and pushes actionable findings into OPC OS:
 *   - `code` incidents -> OPC OS Opportunity (`PageLens`, `kind: "issue"`)
 *     + Zoom Inbox approval question (`PageLens/可观测巡检`, `stage: "trace"`)
 *     + saved hflow ExecutionSpec JSON under `~/.pagelens/obs-specs/`
 *   - `infra` / `auth` / `telemetry_gap` -> Zoom Inbox alert ONLY
 *     (`PageLens/可观测巡检`, `stage: "operations"`), NEVER a code opportunity
 *
 * Never executes hflow, never commits/merges, and never restarts remote services.
 */
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
  defaultEventsDir,
  defaultHelperLogPath,
  loadEvents,
  probeEndpoints,
  redact,
  triageEvents,
} from "./triage.mjs";
import { loadState, planDispatches } from "./dispatch-loop.mjs";

const DEFAULT_OPC_CLI = path.join(os.homedir(), "developer", "ai-github", "agent-chatroom", "scripts", "zoom.mjs");
const DEFAULT_PROJECT = "PageLens";
const DEFAULT_FOLDER = "PageLens/可观测巡检";
const DEFAULT_COOLDOWN_MS = 6 * 3600 * 1000;
const DEFAULT_SINCE_MINUTES = 60;
const PROXY_KEYS = [
  "HTTP_PROXY",
  "HTTPS_PROXY",
  "ALL_PROXY",
  "http_proxy",
  "https_proxy",
  "all_proxy",
  "NPM_CONFIG_PROXY",
  "NPM_CONFIG_HTTPS_PROXY",
  "npm_config_proxy",
  "npm_config_https_proxy",
  "GRPC_PROXY",
  "grpc_proxy",
];

function repoRoot() {
  return path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
}

export function defaultPatrolStatePath() {
  return path.join(os.homedir(), ".pagelens", "obs-patrol-state.json");
}

export function defaultSpecDir() {
  return path.join(os.homedir(), ".pagelens", "obs-specs");
}

export function resolveOpcCli(override) {
  return override || process.env.PAGELENS_OPC_OS_CLI || DEFAULT_OPC_CLI;
}

function cleanEnvNoProxy(baseEnv = process.env) {
  const env = { ...baseEnv };
  for (const key of PROXY_KEYS) delete env[key];
  return env;
}

function utcDay(now) {
  const date = new Date(Number.isFinite(now) ? now : Date.now());
  return Number.isNaN(date.getTime()) ? new Date().toISOString().slice(0, 10) : date.toISOString().slice(0, 10);
}

function bounded(text, max) {
  const s = String(text ?? "").replace(/\s+/g, " ").trim();
  if (s.length <= max) return s;
  return `${s.slice(0, Math.max(0, max - 1))}…`;
}

function impactForSeverity(severity) {
  switch (String(severity || "").toLowerCase()) {
    case "critical": return 5;
    case "high": return 4;
    case "medium": return 3;
    case "low": return 2;
    default: return 3;
  }
}

function formatProbeSummary(probes) {
  if (!probes || typeof probes !== "object") return "未探测";
  const part = (label, item) => {
    if (!item) return `${label}=unknown`;
    if (item.configured === false) return `${label}=unconfigured`;
    return `${label}=${item.ok ? `OK(${item.status ?? 200})` : `DOWN(${item.error || item.status || "err"})`}`;
  };
  return [
    part("media_helper", probes.mediaHelper),
    part("asr", probes.asr),
    part("tts", probes.tts),
  ].join(" · ");
}

/**
 * Build a strictly schema-compliant payload for POST /api/opc/opportunities.
 * Only accepts `code` incidents; refuses infra/auth/telemetry_gap.
 */
export function buildOpcOpportunityPayload(incident, {
  project = DEFAULT_PROJECT,
  now = Date.now(),
  specFile = null,
  probes = null,
} = {}) {
  if (!incident || incident.class !== "code") {
    throw new Error(`refusing to create OPC OS code opportunity for non-code class: ${incident?.class}`);
  }
  const day = utcDay(now);
  const fp = String(incident.fingerprint || "PL-CODE-01").trim();
  const title = bounded(`[PageLens 观测] ${fp} ${incident.title || incident.errorCode || "代码异常"}`, 200);
  const paths = Array.isArray(incident.allowedPaths) && incident.allowedPaths.length
    ? incident.allowedPaths.join(", ")
    : "需先定位最小受影响文件";
  const verify = incident.suggestedVerifyCommand || "node extension/tools/test_voice_contract.mjs";
  const samples = (Array.isArray(incident.sampleEvents) ? incident.sampleEvents : [])
    .slice(0, 2)
    .map((ev) => bounded(`${ev.event || "event"}(${ev.errorCode || ev.level || "err"}): ${ev.message || ""}`, 140))
    .filter(Boolean);
  const rationaleParts = [
    `来源：PageLens 自动日志巡检（${day}，近窗口命中 ${incident.count ?? 1} 次，组件 ${incident.component || "pagelens"}，错误码 ${incident.errorCode || fp}）。`,
    `服务端探活：${formatProbeSummary(probes)}。`,
    `建议修改范围：${paths}。`,
    `验收与红线：先写红测复现再修复，禁止修改 extension/tools/test_voice_contract.mjs 或削弱跨窗/鉴权校验；必跑 ${verify}。`,
  ];
  if (samples.length) rationaleParts.push(`样本：${samples.join(" | ")}`);
  const rationale = bounded(redact(rationaleParts.join("\n")), 1000);

  const evidence = [
    bounded(`fingerprint:${fp} class:code component:${incident.component || "pagelens"} count:${incident.count ?? 1}`, 360),
    bounded(`verify:${verify}`, 360),
  ];
  if (Array.isArray(incident.allowedPaths) && incident.allowedPaths.length) {
    evidence.push(bounded(`allowed_paths:${incident.allowedPaths.join(",")}`, 360));
  }
  if (specFile) {
    evidence.push(bounded(`hflow_spec:${specFile}`, 360));
  }
  for (const s of samples) {
    if (evidence.length >= 8) break;
    evidence.push(bounded(`sample:${redact(s)}`, 360));
  }

  return {
    project: bounded(project || DEFAULT_PROJECT, 256),
    sourceId: bounded(`pagelens-obs/${fp}/${day}`, 360),
    kind: "issue",
    pipeline: "quick",
    title,
    rationale,
    evidence: evidence.slice(0, 8),
    impact: impactForSeverity(incident.severity),
    confidence: 4,
    effort: 2,
  };
}

export function buildZoomMessageBody(incident, {
  action,
  probes = null,
  opportunity = null,
  specFile = null,
  now = Date.now(),
} = {}) {
  const isCode = incident.class === "code";
  const samples = (Array.isArray(incident.sampleEvents) ? incident.sampleEvents : [])
    .slice(0, 3)
    .map((ev) => `- \`${ev.event || "unknown"}\` (${ev.errorCode || ev.level || "info"}): ${bounded(redact(ev.message || ""), 180)}`);
  const lines = [
    `### ${isCode ? "发现疑似代码缺陷（待你安排修复）" : `运行告警（${incident.class} · 仅通知，不自动改代码）`}`,
    `- **指纹**: \`${incident.fingerprint}\` · **分类**: \`${incident.class}\` · **级别**: \`${incident.severity}\` · **命中**: ${incident.count ?? 1} 次`,
    `- **组件**: \`${incident.component || "pagelens"}\` · **错误码**: \`${incident.errorCode || "-"}\` · **巡检时间**: ${new Date(now).toISOString()}`,
    `- **实时探活**: ${formatProbeSummary(probes)}`,
  ];
  if (isCode) {
    if (Array.isArray(incident.allowedPaths) && incident.allowedPaths.length) {
      lines.push(`- **建议改动路径**: ${incident.allowedPaths.map((p) => `\`${p}\``).join(", ")}`);
    }
    lines.push(`- **建议验收命令**: \`${incident.suggestedVerifyCommand || "node extension/tools/test_voice_contract.mjs"}\``);
    if (specFile) lines.push(`- **预生成 hflow 规格**: \`${specFile}\``);
    if (opportunity?.id) lines.push(`- **OPC OS 候选 ID**: \`${opportunity.id}\`（项目 \`${opportunity.project || DEFAULT_PROJECT}\`，已入候选池等你统一排期）`);
    lines.push(`- **安全红线**: 隔离 worktree 修复，禁止修改 \`extension/tools/test_voice_contract.mjs\`，收口须人工审批。`);
  } else {
    lines.push(`- **处置建议**: ${incident.recommendedAction || "请检查本地/远端服务状态或权限配置，不触发代码修改。"}`);
  }
  if (samples.length) {
    lines.push("", "**脱敏事件样本**:", ...samples);
  }
  if (isCode && Array.isArray(action?.nextCommands) && action.nextCommands.length) {
    lines.push("", "**后续执行参考命令**:", "```bash", ...action.nextCommands, "```");
  }
  return lines.join("\n");
}

function defaultRunOpcOs(cliArgs, { stdin = undefined, cliPath = resolveOpcCli(), cwd = repoRoot() } = {}) {
  const proc = spawnSync(process.execPath, [cliPath, ...cliArgs], {
    cwd,
    env: cleanEnvNoProxy(process.env),
    input: stdin,
    encoding: "utf8",
    timeout: 20_000,
  });
  if (proc.error) throw proc.error;
  if (proc.status !== 0) {
    const detail = (proc.stderr || proc.stdout || "").trim().slice(0, 300);
    throw new Error(`opc-os ${cliArgs[0] || ""} exited ${proc.status}: ${detail}`);
  }
  const out = (proc.stdout || "").trim();
  if (!out) return {};
  try {
    return JSON.parse(out);
  } catch {
    return { raw: out };
  }
}

function writeFileAtomic(file, content, mode = 0o600) {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const tmp = `${file}.tmp.${process.pid}.${Date.now()}`;
  fs.writeFileSync(tmp, content, { encoding: "utf8", mode });
  fs.renameSync(tmp, file);
}

/**
 * Push a single planned action into OPC OS.
 * Never swallows errors silently: throws on OPC OS failure so caller leaves
 * state un-advanced and retries cleanly on the next scheduled cycle.
 */
export function pushActionToOpcOs(action, incident, {
  probes = null,
  now = Date.now(),
  project = DEFAULT_PROJECT,
  folder = DEFAULT_FOLDER,
  specDir = defaultSpecDir(),
  cliPath = resolveOpcCli(),
  runOpcOs = defaultRunOpcOs,
} = {}) {
  const day = utcDay(now);
  const fp = incident.fingerprint;

  if (action.action === "emit_hflow_spec") {
    if (incident.class !== "code") {
      throw new Error(`guardrail violation: emit_hflow_spec for non-code incident ${fp}`);
    }
    const specFile = action.specFile || path.join(specDir, `${fp}.json`);
    writeFileAtomic(specFile, `${JSON.stringify(action.spec, null, 2)}\n`, 0o600);

    const oppPayload = buildOpcOpportunityPayload(incident, { project, now, specFile, probes });
    const opportunity = runOpcOs(["opportunity", "add", "-"], {
      stdin: JSON.stringify(oppPayload),
      cliPath,
    });

    const taskKey = `pagelens-obs/code/${fp}/${day}`;
    const taskTitle = bounded(`[PageLens 巡检] ${fp} ${incident.title || incident.errorCode || "代码异常"}`, 160);
    const task = runOpcOs([
      "start", taskTitle,
      "--source", "pagelens-obs",
      "--task", taskKey,
      "--folder", folder,
      "--stage", "trace",
      "--context", `PageLens 自动可观测巡检 · ${fp} · ${day}`,
    ], { cliPath });
    if (!task?.id) throw new Error(`opc-os start did not return task id for ${fp}`);

    const body = buildZoomMessageBody(incident, { action, probes, opportunity, specFile, now });
    const msgId = `patrol-${fp}-${day}-a${Math.max(1, Number(action.attempt || 1))}`;
    const message = runOpcOs([
      "ask", String(task.id), "-",
      "--id", msgId,
      "--approval",
      "--choice", "安排修复",
      "--choice", "暂缓忽略",
    ], { stdin: body, cliPath });

    return {
      kind: "code",
      fingerprint: fp,
      specFile,
      opportunityId: opportunity?.id || null,
      taskId: task.id,
      messageId: message?.id || null,
    };
  }

  if (action.action === "notify") {
    const taskKey = `pagelens-obs/${incident.class}/${fp}/${day}`;
    const taskTitle = bounded(`[PageLens 告警·${incident.class}] ${fp} ${incident.title || incident.errorCode || "运行异常"}`, 160);
    const task = runOpcOs([
      "start", taskTitle,
      "--source", "pagelens-obs",
      "--task", taskKey,
      "--folder", folder,
      "--stage", "operations",
      "--context", `PageLens 自动可观测巡检 · ${incident.class} · ${fp} · ${day}`,
    ], { cliPath });
    if (!task?.id) throw new Error(`opc-os start did not return task id for ${fp}`);

    const body = buildZoomMessageBody(incident, { action, probes, now });
    const bucket = Math.floor(now / DEFAULT_COOLDOWN_MS);
    const msgId = `alert-${fp}-${bucket}`;
    const message = runOpcOs([
      "update", String(task.id), "-",
      "--id", msgId,
    ], { stdin: body, cliPath });

    return {
      kind: incident.class,
      fingerprint: fp,
      opportunityId: null,
      taskId: task.id,
      messageId: message?.id || null,
    };
  }

  return null;
}

export async function runPatrol({
  eventsDir = defaultEventsDir(),
  helperLogPath = defaultHelperLogPath(),
  debugJsonPath = null,
  sinceMinutes = DEFAULT_SINCE_MINUTES,
  probe = true,
  settingsPath = undefined,
  mediaHelperUrl = "http://127.0.0.1:18789",
  fetchImpl = fetch,
  statePath = defaultPatrolStatePath(),
  specDir = defaultSpecDir(),
  repoPath = repoRoot(),
  project = DEFAULT_PROJECT,
  folder = DEFAULT_FOLDER,
  cooldownMs = DEFAULT_COOLDOWN_MS,
  maxAttempts = 2,
  dryRun = false,
  checkOpc = false,
  cliPath = resolveOpcCli(),
  runOpcOs = defaultRunOpcOs,
  now = Date.now(),
  release = "local",
} = {}) {
  const sinceMs = Number(sinceMinutes) > 0 ? Number(sinceMinutes) * 60 * 1000 : 0;
  const events = loadEvents({ eventsDir, helperLogPath, debugJsonPath, sinceMs, now });
  const probes = probe
    ? await probeEndpoints({ settingsPath, mediaHelperUrl, fetchImpl })
    : null;
  const incidents = triageEvents(events, {
    probes,
    release,
    debugHadSessions: Boolean(events.meta?.debugHadSessions),
  });

  const prevState = loadState(statePath);
  const plan = planDispatches(incidents, {
    state: prevState,
    now,
    maxAttempts,
    cooldownMs,
    repoPath,
    specDir,
  });

  const incidentByFp = new Map(incidents.map((inc) => [inc.fingerprint, inc]));
  const pushed = [];
  const skipped = [];
  const errors = [];
  let opcHealth = null;

  if (checkOpc) {
    try {
      const info = runOpcOs(["inbox"], { cliPath });
      opcHealth = { ok: Boolean(info?.url), url: info?.url || null };
    } catch (err) {
      opcHealth = { ok: false, error: err?.message || String(err) };
    }
  }

  // Only advance persisted state for fingerprints that were genuinely pushed.
  const committedState = {
    fingerprints: Object.fromEntries(
      Object.entries(prevState.fingerprints || {}).map(([k, v]) => [k, { ...v }]),
    ),
  };

  for (const action of plan.actions) {
    const incident = incidentByFp.get(action.fingerprint);
    if (!incident) continue;

    if (action.action !== "emit_hflow_spec" && action.action !== "notify") {
      skipped.push({
        fingerprint: action.fingerprint,
        class: action.class,
        action: action.action,
        reason: action.reason || action.action,
      });
      continue;
    }

    const nextAttempt = (prevState.fingerprints?.[action.fingerprint]?.attempts || 0) + 1;
    if (dryRun) {
      pushed.push({
        dryRun: true,
        action: action.action,
        kind: incident.class,
        fingerprint: action.fingerprint,
        wouldCreateOpportunity: action.action === "emit_hflow_spec",
        wouldCreateZoomTask: true,
      });
      continue;
    }

    try {
      const receipt = pushActionToOpcOs({ ...action, attempt: nextAttempt }, incident, {
        probes,
        now,
        project,
        folder,
        specDir,
        cliPath,
        runOpcOs,
      });
      if (receipt) {
        pushed.push(receipt);
        if (plan.state.fingerprints?.[action.fingerprint]) {
          committedState.fingerprints[action.fingerprint] = { ...plan.state.fingerprints[action.fingerprint] };
        }
      }
    } catch (err) {
      errors.push({
        fingerprint: action.fingerprint,
        class: incident.class,
        error: err?.message || String(err),
      });
    }
  }

  if (!dryRun && pushed.length > 0) {
    writeFileAtomic(statePath, `${JSON.stringify(committedState, null, 2)}\n`, 0o600);
  }

  return {
    at: new Date(now).toISOString(),
    ok: errors.length === 0 && (opcHealth ? opcHealth.ok : true),
    dryRun: Boolean(dryRun),
    eventCount: events.length,
    incidentCount: incidents.length,
    probes,
    ...(opcHealth ? { opcOs: opcHealth } : {}),
    pushed,
    skipped,
    errors,
  };
}

function parseArgs(argv) {
  const out = { dryRun: false, noProbe: false, checkOpc: false };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--dry-run") { out.dryRun = true; continue; }
    if (arg === "--no-probe") { out.noProbe = true; continue; }
    if (arg === "--check-opc") { out.checkOpc = true; continue; }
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

function isDirectRun() {
  const entry = process.argv[1];
  if (!entry) return false;
  return import.meta.url === pathToFileURL(path.resolve(entry)).href;
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const sinceMinutes = args["since-minutes"] != null ? Number(args["since-minutes"]) : DEFAULT_SINCE_MINUTES;
  if (!Number.isFinite(sinceMinutes) || sinceMinutes < 0) {
    console.error("--since-minutes must be a non-negative number");
    process.exit(2);
  }
  const cooldownMs = args["cooldown-ms"] != null ? Number(args["cooldown-ms"]) : DEFAULT_COOLDOWN_MS;
  const maxAttempts = args["max-attempts"] != null ? Number(args["max-attempts"]) : 2;
  // Strip proxies from our own process env before probing local/Tailscale endpoints.
  for (const key of PROXY_KEYS) delete process.env[key];

  const result = await runPatrol({
    eventsDir: args["events-dir"] || defaultEventsDir(),
    helperLogPath: args["helper-log"] || defaultHelperLogPath(),
    debugJsonPath: args["debug-json"] || null,
    sinceMinutes,
    probe: !args.noProbe,
    settingsPath: args.settings || undefined,
    statePath: args.state || defaultPatrolStatePath(),
    specDir: args["spec-dir"] || defaultSpecDir(),
    repoPath: args.repo || repoRoot(),
    project: args.project || DEFAULT_PROJECT,
    folder: args.folder || DEFAULT_FOLDER,
    cooldownMs: Number.isFinite(cooldownMs) && cooldownMs >= 0 ? cooldownMs : DEFAULT_COOLDOWN_MS,
    maxAttempts: Number.isFinite(maxAttempts) ? maxAttempts : 2,
    dryRun: args.dryRun,
    checkOpc: args.checkOpc,
    cliPath: args["opc-cli"] || resolveOpcCli(),
    release: args.release || "local",
  });
  console.log(JSON.stringify(result));
  if (!result.ok) process.exit(1);
}

if (isDirectRun()) {
  main().catch((err) => {
    console.error(JSON.stringify({ at: new Date().toISOString(), ok: false, error: err?.message || String(err) }));
    process.exit(1);
  });
}
