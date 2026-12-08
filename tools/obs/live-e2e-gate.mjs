#!/usr/bin/env node
/**
 * Strict gate over extension/tools/live_interpret_e2e.mjs.
 * A zero exit code is not enough: RUN ERROR, missing dub, no-reference,
 * and dub_gap all fail the gate.
 */
import { spawn } from "node:child_process";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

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

function collectNumbers(text, pattern) {
  const values = [];
  for (const match of text.matchAll(pattern)) values.push(Number(match[1]));
  return values.filter((value) => Number.isFinite(value));
}

function firstNumber(text, pattern) {
  const match = text.match(pattern);
  if (!match) return null;
  if (/NEVER/i.test(match[0])) return null;
  const value = Number(match[1]);
  return Number.isFinite(value) ? value : null;
}

export function evaluateLiveE2eOutput({
  exitCode,
  stdout = "",
  stderr = "",
  audioOnly = false,
  minWatchSeconds = 0,
} = {}) {
  const out = String(stdout || "");
  const err = String(stderr || "");
  const text = `${out}\n${err}`;
  const scanText = text
    .split(/\r?\n/)
    .filter((line) => !/^\s*sample:/i.test(line))
    .join("\n");
  const reasons = [];
  const code = Number(exitCode);
  if (!Number.isInteger(code) || code !== 0) reasons.push("exit_code");
  if (/RUN ERROR/.test(scanText)) reasons.push("run_error");
  if (/UnhandledPromiseRejection|unhandledRejection/i.test(scanText)) reasons.push("unhandled_rejection");
  if (/(?:^|\n)\s*Error:\s+\S/.test(scanText) || /Error:\s[^\n]+\n\s+at\s+/.test(scanText)) reasons.push("fatal_error");

  const firstDubNever = /first dub(?: audio)?:\s*NEVER/i.test(text) || /first dub NEVER/i.test(text);
  const firstSegmentNever = /first segment(?: audio)?:\s*NEVER/i.test(text) || /first segment NEVER/i.test(text);
  const firstDubSeconds = firstNumber(text, /first dub audio:\s*([0-9]+(?:\.[0-9]+)?)s/i);
  const firstSegmentSeconds = firstNumber(text, /first segment\s+([0-9]+(?:\.[0-9]+)?)s/i);
  if (audioOnly) {
    if (firstSegmentNever) reasons.push("first_segment_never");
    if (firstSegmentSeconds == null && !firstSegmentNever) reasons.push("missing_first_playback");
  } else {
    if (firstDubNever) reasons.push("first_dub_never");
    if (firstSegmentNever) reasons.push("first_segment_never");
    if (firstDubSeconds == null && !firstDubNever) reasons.push("missing_first_playback");
  }

  const noReferenceValues = [
    ...collectNumbers(text, /no-reference\s*[:=]?\s*(\d+)/gi),
    ...collectNumbers(text, /noReference\s*[:=]\s*(\d+)/gi),
    ...collectNumbers(text, /requests WITHOUT reference:\s*(\d+)/gi),
  ];
  const noReference = noReferenceValues.length ? Math.max(...noReferenceValues) : 0;
  if (noReference > 0) reasons.push("no_reference");

  const gapReasons = [];
  for (const match of scanText.matchAll(/dub_gap reasons:\s*(.*)/gi)) {
    const reason = match[1].trim();
    if (reason) gapReasons.push(reason);
  }
  if (gapReasons.length || /\bdub_gap\b/.test(scanText)) reasons.push("dub_gap");

  let playedSeconds = null;
  const listened = text.match(/listened to\s+([0-9]+(?:\.[0-9]+)?)s/i);
  const advanced = text.match(/video advanced:\s+([0-9]+(?:\.[0-9]+)?)s/i);
  if (audioOnly && listened) playedSeconds = Number(listened[1]);
  else if (advanced) playedSeconds = Number(advanced[1]);
  else if (listened) playedSeconds = Number(listened[1]);
  const minimum = Number(minWatchSeconds);
  if (Number.isFinite(minimum) && minimum > 0) {
    if (playedSeconds == null || playedSeconds < minimum * 0.8) reasons.push("watch_too_short");
  }

  return {
    passed: reasons.length === 0,
    reasons,
    metrics: {
      exitCode: Number.isInteger(code) ? code : null,
      noReference,
      dubGapReasons: gapReasons,
      playedSeconds,
      firstDubSeconds,
      firstSegmentSeconds,
      audioOnly: Boolean(audioOnly),
    },
  };
}

function parseArgs(argv) {
  const out = { _: [], noProxy: false, audioOnly: false, minWatchSeconds: null };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--no-proxy") {
      out.noProxy = true;
      continue;
    }
    if (arg === "--audio-only") {
      out.audioOnly = true;
      continue;
    }
    if (arg === "--min-watch-seconds") {
      out.minWatchSeconds = Number(argv[i + 1]);
      i += 1;
      continue;
    }
    if (arg.startsWith("--min-watch-seconds=")) {
      out.minWatchSeconds = Number(arg.slice("--min-watch-seconds=".length));
      continue;
    }
    if (arg.startsWith("--")) continue;
    out._.push(arg);
  }
  return out;
}

function childEnv(noProxy, audioOnly) {
  const env = { ...process.env };
  if (noProxy) {
    for (const key of PROXY_KEYS) delete env[key];
  }
  if (audioOnly) env.E2E_AUDIO_ONLY = "1";
  return env;
}

function isDirectRun() {
  const entry = process.argv[1];
  if (!entry) return false;
  return import.meta.url === pathToFileURL(path.resolve(entry)).href;
}

function runLive(args) {
  const [settings, url, seconds, startAt] = args._;
  if (!settings || !url) {
    console.error("Usage: live-e2e-gate.mjs [--no-proxy] [--audio-only] [--min-watch-seconds N] <settings.json> <videoUrl> [seconds] [startAt]");
    process.exit(2);
  }
  if (args.minWatchSeconds != null && (!Number.isFinite(args.minWatchSeconds) || args.minWatchSeconds < 0)) {
    console.error("--min-watch-seconds must be a non-negative number");
    process.exit(2);
  }
  const effectiveAudioOnly = args.audioOnly || process.env.E2E_AUDIO_ONLY === "1";
  const script = path.join(repoRoot(), "extension", "tools", "live_interpret_e2e.mjs");
  const childArgs = [script, settings, url];
  if (seconds != null) childArgs.push(String(seconds));
  if (startAt != null) childArgs.push(String(startAt));
  const child = spawn(process.execPath, childArgs, {
    cwd: repoRoot(),
    env: childEnv(args.noProxy, effectiveAudioOnly),
    stdio: ["ignore", "pipe", "pipe"],
  });
  let stdout = "";
  let stderr = "";
  let settled = false;
  child.stdout.on("data", (chunk) => {
    const text = String(chunk);
    stdout += text;
    process.stderr.write(text);
  });
  child.stderr.on("data", (chunk) => {
    const text = String(chunk);
    stderr += text;
    process.stderr.write(text);
  });
  child.on("error", (err) => {
    if (settled) return;
    settled = true;
    const verdict = {
      passed: false,
      reasons: ["spawn_error"],
      metrics: {
        exitCode: null,
        noReference: 0,
        dubGapReasons: [],
        playedSeconds: null,
        firstDubSeconds: null,
        firstSegmentSeconds: null,
        audioOnly: effectiveAudioOnly,
      },
      error: err?.message || String(err),
    };
    process.stdout.write(`${JSON.stringify(verdict, null, 2)}\n`);
    process.exit(1);
  });
  child.on("close", (exitCode) => {
    if (settled) return;
    settled = true;
    const parsedSeconds = seconds != null ? Number(seconds) : 60;
    const watch = args.minWatchSeconds != null
      ? args.minWatchSeconds
      : (Number.isFinite(parsedSeconds) && parsedSeconds > 0 ? parsedSeconds : 60);
    const verdict = evaluateLiveE2eOutput({
      exitCode: exitCode ?? 1,
      stdout,
      stderr,
      audioOnly: effectiveAudioOnly,
      minWatchSeconds: watch,
    });
    process.stdout.write(`${JSON.stringify(verdict, null, 2)}\n`);
    process.exit(verdict.passed ? 0 : 1);
  });
}

if (isDirectRun()) runLive(parseArgs(process.argv.slice(2)));
