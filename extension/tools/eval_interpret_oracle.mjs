#!/usr/bin/env node
// Independent structure gate for interpret / video-summary event logs.
// Reads fixture JSON and events JSON only. No controller module and no network.
import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";

const PLACEHOLDER_TRANSLATION = "占位译文。";

function asArray(value) {
  return Array.isArray(value) ? value : [];
}

function segmentId(value) {
  if (typeof value === "string" || typeof value === "number") {
    const id = String(value).trim();
    return id || "";
  }
  if (value && typeof value === "object") return segmentId(value.id ?? value.segmentId);
  return "";
}

function currentNonEmpty(current) {
  if (typeof current === "string") return current.trim().length > 0;
  if (Array.isArray(current)) {
    return current.some((item) => {
      if (item == null || item === "") return false;
      if (typeof item === "string" || typeof item === "number") return String(item).trim().length > 0;
      if (typeof item === "object") return Boolean(segmentId(item) || item.src || item.text);
      return false;
    });
  }
  if (current && typeof current === "object") return Boolean(segmentId(current) || current.src || current.text);
  return false;
}

function isRunningState(event) {
  const state = String(event?.state || event?.fsmState || "").toUpperCase();
  return state === "RUNNING" || event?.type === "enter_running";
}

function rememberFailure(failedIds, event) {
  const failed = event?.failed === true
    || event?.translationStatus === "failed"
    || event?.type === "segment_failed"
    || String(event?.state || "").toLowerCase() === "failed";
  if (failed) {
    for (const id of [event?.id, event?.segmentId]) {
      const key = segmentId(id);
      if (key) failedIds.add(key);
    }
  }
  for (const id of [...asArray(event?.failedIds), ...asArray(event?.failedSegmentIds)]) {
    const key = segmentId(id);
    if (key) failedIds.add(key);
  }
}

function translationText(event) {
  if (typeof event?.zh === "string") return event.zh;
  if (typeof event?.translation === "string") return event.translation;
  return "";
}

function durationFailure(fixture, event) {
  if (event?.audioDuration == null || event?.speechUnits == null) return null;
  const expected = Number(event.speechUnits) / 3.8;
  const actual = Number(event.audioDuration);
  if (!Number.isFinite(expected) || !Number.isFinite(actual)) {
    return { code: "DURATION_BAND", id: segmentId(event?.id), message: "audioDuration 或 speechUnits 不是有限数值" };
  }
  const absolute = Number(fixture?.durationBandSeconds);
  const relative = Number(fixture?.durationTolerance);
  let allowed = null;
  if (Number.isFinite(absolute)) allowed = absolute;
  else if (Number.isFinite(relative)) allowed = Math.abs(expected) * relative;
  else return null;
  const delta = Math.abs(actual - expected);
  if (delta > allowed + 1e-9) {
    return {
      code: "DURATION_BAND",
      id: segmentId(event?.id),
      expected,
      actual,
      allowed,
      delta,
    };
  }
  return null;
}

export function evaluateInterpretOracle(fixture, events) {
  const source = Array.isArray(events) ? events : asArray(events?.events);
  const failures = [];
  const scores = [];
  const failedIds = new Set();
  let sawRunning = false;
  const placeholders = new Set([
    PLACEHOLDER_TRANSLATION,
    ...asArray(fixture?.placeholders).filter((item) => typeof item === "string"),
  ]);

  for (const event of source) {
    if (!event || typeof event !== "object") continue;
    rememberFailure(failedIds, event);

    if (isRunningState(event) && !sawRunning) {
      sawRunning = true;
      if (!currentNonEmpty(event.current)) {
        failures.push({
          code: "EMPTY_CURRENT",
          message: "首段 current 为空，不允许进入 RUNNING",
        });
      }
    }

    for (const item of asArray(event.lookahead)) {
      const id = segmentId(item);
      if (id && failedIds.has(id)) {
        failures.push({ code: "LOOKAHEAD_FAILED", id, message: "lookahead 包含已失败 segment" });
      }
    }

    const zh = translationText(event);
    const live = fixture?.live === true || event.live === true;
    if (zh && live && placeholders.has(zh)) {
      const id = segmentId(event.id);
      scores.push({ id, score: 0, reason: "placeholder" });
      failures.push({ code: "PLACEHOLDER_TRANSLATION", id, score: 0, message: "live 模式占位译文记 0 分" });
    }

    const duration = durationFailure(fixture, event);
    if (duration) failures.push(duration);
  }

  return { ok: failures.length === 0, failures, scores };
}

function isDirectRun() {
  const entry = process.argv[1];
  if (!entry) return false;
  return import.meta.url === pathToFileURL(entry).href;
}

if (isDirectRun()) {
  const [fixturePath, eventsPath] = process.argv.slice(2);
  if (!fixturePath || !eventsPath) {
    console.error("usage: node extension/tools/eval_interpret_oracle.mjs <fixture.json> <events.json>");
    process.exit(2);
  }
  const fixture = JSON.parse(readFileSync(fixturePath, "utf8"));
  const events = JSON.parse(readFileSync(eventsPath, "utf8"));
  const result = evaluateInterpretOracle(fixture, events);
  console.log(JSON.stringify(result));
  process.exit(result.ok ? 0 : 1);
}
