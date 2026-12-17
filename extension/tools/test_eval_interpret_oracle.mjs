import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { evaluateInterpretOracle } from "./eval_interpret_oracle.mjs";

const source = readFileSync(new URL("./eval_interpret_oracle.mjs", import.meta.url), "utf8");
assert.equal(
  source.split("\n").some((line) => /^\s*import\b/.test(line) && /interpret-controller|InterpretController/.test(line)),
  false,
  "oracle must not import the controller task map",
);

const valid = evaluateInterpretOracle(
  { id: "ok", live: true, durationTolerance: 0.05 },
  [
    { type: "state", state: "RUNNING", current: [{ id: "s1", src: "Hello" }], lookahead: [{ id: "s2" }] },
    { type: "segment", id: "s1", zh: "你好", speechUnits: 3.8, audioDuration: 1 },
    { type: "segment", id: "s2", zh: "明天见", speechUnits: 7.6, audioDuration: 2.05 },
  ],
);
assert.equal(valid.ok, true, JSON.stringify(valid.failures));
assert.equal(valid.failures.length, 0);

const emptyCurrent = evaluateInterpretOracle(
  { id: "empty-current", live: false, durationTolerance: 0.2 },
  [{ type: "state", state: "RUNNING", current: [], lookahead: [] }],
);
assert.equal(emptyCurrent.ok, false);
assert.ok(emptyCurrent.failures.some((item) => item.code === "EMPTY_CURRENT"));

const placeholder = evaluateInterpretOracle(
  { id: "live-placeholder", live: true, durationTolerance: 0.2 },
  [
    { type: "state", state: "RUNNING", current: [{ id: "s1" }], lookahead: [] },
    { type: "segment", id: "s1", zh: "占位译文。", speechUnits: 3.8, audioDuration: 1 },
  ],
);
assert.equal(placeholder.ok, false);
const placeholderScore = placeholder.scores.find((item) => item.id === "s1");
assert.equal(placeholderScore?.score, 0);
assert.ok(placeholder.failures.some((item) => item.code === "PLACEHOLDER_TRANSLATION" && item.score === 0));

const offlinePlaceholder = evaluateInterpretOracle(
  { id: "mock", live: false, durationTolerance: 0.2 },
  [
    { type: "state", state: "RUNNING", current: [{ id: "s1" }] },
    { type: "segment", id: "s1", zh: "占位译文。", speechUnits: 3.8, audioDuration: 1 },
  ],
);
assert.equal(offlinePlaceholder.ok, true, "non-live placeholder is a structure fixture, not a quality score");

const lookahead = evaluateInterpretOracle(
  { id: "lookahead", live: false, durationTolerance: 0.2 },
  [
    { type: "state", state: "RUNNING", current: [{ id: "s1" }], lookahead: [] },
    { type: "segment_failed", id: "s2" },
    { type: "state", state: "RUNNING", current: [{ id: "s3" }], lookahead: ["s2", { id: "s4" }] },
  ],
);
assert.equal(lookahead.ok, false);
assert.ok(lookahead.failures.some((item) => item.code === "LOOKAHEAD_FAILED" && item.id === "s2"));

const duration = evaluateInterpretOracle(
  { id: "duration", live: false, durationTolerance: 0.1 },
  [
    { type: "state", state: "RUNNING", current: [{ id: "s1" }] },
    { type: "segment", id: "s1", zh: "你好", speechUnits: 3.8, audioDuration: 2 },
  ],
);
assert.equal(duration.ok, false);
assert.ok(duration.failures.some((item) => item.code === "DURATION_BAND" && item.id === "s1"));

const absoluteBand = evaluateInterpretOracle(
  { id: "abs-band", live: false, durationBandSeconds: 0.05 },
  [
    { type: "state", state: "RUNNING", current: [{ id: "s1" }] },
    { type: "segment", id: "s1", zh: "你好", speechUnits: 7.6, audioDuration: 2.2 },
  ],
);
assert.equal(absoluteBand.ok, false);
assert.ok(absoluteBand.failures.some((item) => item.code === "DURATION_BAND"));

console.log("PASS eval interpret oracle");
