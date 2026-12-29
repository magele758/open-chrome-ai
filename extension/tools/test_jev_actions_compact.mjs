import assert from "node:assert/strict";
import {
  NEXT_ACTION_RULES,
  TARGET_RULES,
  buildActionSpace,
  buildJevRequest,
  evaluateJevConfidence,
  interpretJevAnswers,
  matchInputValue,
  mergeFrameSnapshots,
  snapshotFingerprint,
} from "../lib/jev-actions.js";

const snapOf = (items, over = {}) =>
  mergeFrameSnapshots([
    {
      frameId: 0,
      result: {
        url: "https://travel.example/",
        title: "Travel",
        w: 1000,
        h: 700,
        scroll: { y: 0, height: 2000 },
        text: "Flights ".repeat(1000),
        items,
        ...over,
      },
    },
  ]);

const snap = snapOf([
  { node: 1, role: "combobox", label: "Where to?", kind: "fill", value: "" },
  { node: 2, role: "combobox", label: "Where from?", kind: "fill", value: "Shanghai", expanded: "false" },
  { node: 3, role: "checkbox", label: "Nonstop", kind: "click", checked: false },
  {
    node: 4,
    role: "combobox",
    label: "Cabin",
    kind: "select",
    value: "Economy",
    options: [{ value: "e", label: "Economy" }, { value: "b", label: "Business" }],
  },
  { node: 5, role: "button", label: "Search", kind: "click" },
]);
const history = Array.from({ length: 12 }, (_, i) => ({ action: "click", text: `step ${i}` }));

// ---- legacy payload stays unchanged ----
const legacy = buildJevRequest(snap, "Find flights", history);
for (const options of [undefined, null, {}, { compact: false, maxTextChars: 10 }, { compact: "true" }]) {
  assert.deepEqual(buildJevRequest(snap, "Find flights", history, options), legacy);
}
assert.deepEqual(legacy.state, {
  page: { url: snap.url, title: "Travel", text: snap.text.slice(0, 6000) },
  elements: buildActionSpace(snap).elements,
  recent_actions: history.slice(-10),
});
assert.deepEqual(legacy.questions.click_target.criteria["1"], {
  element: "[1] Where to?",
  current_value: "",
  role: "combobox",
});
assert.deepEqual(legacy.questions.type_text_target.criteria["2"], {
  element: "[2] Where from?",
  current_value: "Shanghai",
  role: "combobox",
  expanded: "false",
});
assert.deepEqual(legacy.questions.select_target.criteria["4:2"], {
  element: "[4:2] Cabin → Business",
  current_value: "Economy",
  role: "combobox",
});

// ---- compact payload ----
const compact = buildJevRequest(snap, "Find flights", history, { compact: true });
assert.equal(compact.state.page.text, snap.text.slice(0, 1000));
assert.equal(compact.state.page.url, snap.url);
assert.deepEqual(compact.state.recent_actions, history.slice(-10));
assert.deepEqual(compact.state.elements, [
  { i: "1", r: "combobox", l: "Where to?" },
  { i: "2", r: "combobox", l: "Where from?", v: "Shanghai", expanded: "false" },
  { i: "3", r: "checkbox", l: "Nonstop", checked: false },
  { i: "4", r: "combobox", l: "Cabin", v: "Economy", o: ["4:1:Economy", "4:2:Business"] },
  { i: "5", r: "button", l: "Search" },
]);
assert.deepEqual(compact.questions.click_target.criteria, {
  1: "[1] Where to?",
  2: "[2] Where from? (val=Shanghai, expanded=false)",
  3: "[3] Nonstop (checked=false)",
  5: "[5] Search",
});
assert.equal(compact.questions.select_target.criteria["4:2"], "[4:2] Cabin → Business (val=Economy)");
assert.deepEqual(compact.questions.operation, legacy.questions.operation);
assert.deepEqual(compact.questions.click_target.instructions, {
  goal: "Find flights",
  operation: "CLICK",
  rules: [NEXT_ACTION_RULES, TARGET_RULES],
});
assert.deepEqual(compact.space, legacy.space, "action space is not compacted");

const valued = buildJevRequest(
  { ...snap, items: [{ index: 15, role: "textbox", label: "Where to?", kind: "fill", value: "Shanghai" }] },
  "g",
  [],
  { compact: true },
);
assert.equal(valued.questions.type_text_target.criteria["15"], "[15] Where to? (val=Shanghai)");

const textLen = (maxTextChars) => buildJevRequest(snap, "g", [], { compact: true, maxTextChars }).state.page.text.length;
assert.equal(textLen(250), 250);
assert.equal(textLen(0), 0);
assert.equal(textLen(-5), 0);
assert.equal(textLen(99999), 6000);
assert.equal(textLen(null), 1000);
assert.equal(textLen("abc"), 1000);
assert.equal(buildJevRequest({ ...snap, text: undefined }, "g", [], { compact: true }).state.page.text, "");

const big = snapOf(
  Array.from({ length: 60 }, (_, i) => ({ node: i, role: "option", label: `Airport option ${i}`, kind: "click" })),
  { text: "short page" },
);
const size = (req) => JSON.stringify({ state: req.state, questions: req.questions }).length;
const bigLegacy = size(buildJevRequest(big, "g"));
const bigCompact = size(buildJevRequest(big, "g", [], { compact: true }));
assert.ok(bigCompact < bigLegacy * 0.75, `compact ${bigCompact} should be well below legacy ${bigLegacy}`);
assert.ok(size(compact) < size(legacy));

// ---- interpretJevAnswers ----
const answer = (ids, choice, confidence = 0.9, probs) => ({
  choice,
  confidence,
  probabilities: Object.fromEntries(ids.map((id, i) => [id, probs ? probs[i] : id === choice ? 1 : 0])),
});
const opIds = Object.keys(compact.questions.operation.criteria);
const picked = interpretJevAnswers(
  { operation: answer(opIds, "SELECT"), select_target: answer(["4:1", "4:2"], "4:2") },
  compact.space,
);
assert.equal(picked.targetCandidateCount, 2);
assert.equal(picked.option.value, "b");
const finished = interpretJevAnswers({ operation: answer(opIds, "DONE") }, compact.space);
assert.ok(!("targetCandidateCount" in finished));

// ---- evaluateJevConfidence ----
const alts = (...ps) => ps.map((probability, i) => ({ target: String(i + 1), label: `opt ${i}`, probability }));
const decide = (targetConfidence, ps = [], over = {}) => ({
  operation: "CLICK",
  confidence: 0.9,
  target: "1",
  targetConfidence,
  alternatives: alts(...ps),
  ...over,
});
const check = (decision, expected, options, msg) => {
  const res = evaluateJevConfidence(decision, options);
  assert.deepEqual(Object.keys(res).sort(), ["confident", "reason"]);
  assert.equal(typeof res.reason, "string");
  assert.ok(res.reason.length > 0);
  assert.equal(res.confident, expected, msg || JSON.stringify(decision));
};

for (const operation of ["SCROLL_UP", "SCROLL_DOWN", "WAIT", "DONE", "BLOCKED"]) {
  check({ operation, confidence: 0.6 }, true);
  check({ operation, confidence: 0.59 }, false);
}
check(null, false);
check(decide(0.95, [0.95, 0.05], { confidence: 0.5 }), false, {}, "operation confidence is always required");
check(decide(0.6, [1]), true);
check(decide(undefined), false);
check(decide(0.44, [0.9, 0.1]), false, {}, "below minTargetConfidence");
check(decide(0.5, [0.7, 0.3]), true, {}, "clear margin");
check(decide(0.5, [0.56, 0.44]), true, {}, "margin exactly at threshold");
check(decide(0.48, [0.48, 0.46]), false, {}, "ambiguous pair");
check(decide(0.48, [0.48, 0.46, 0.06]), false, {}, "ambiguous with three candidates");
check(decide(0.5, [1]), false, {}, "single candidate needs full confidence");
check(decide(0.5, [0.5, 0.45, 0.05], { targetCandidateCount: 4 }), false, {}, "2.2/4 = 0.55");
check(decide(0.5, [0.5, 0.45, 0.05], { targetCandidateCount: 6 }), true, {}, "2.2/6 < 0.5");
check(decide(0.5, [0.4, 0.35, 0.25], { targetCandidateCount: 20 }), false, {}, "top probability below floor");

// Three Tokyo airports split the probability across a larger menu.
const menu = snapOf([
  ...["Tokyo (all airports)", "Tokyo Haneda", "Tokyo Narita"].map((label) => ({ role: "option", label, kind: "click" })),
  ...Array.from({ length: 7 }, (_, i) => ({ role: "button", label: `Other ${i}`, kind: "click" })),
]);
const menuReq = buildJevRequest(menu, "Fly to Tokyo", [], { compact: true });
const menuIds = Object.keys(menuReq.questions.click_target.criteria);
const tokyo = interpretJevAnswers(
  {
    operation: answer(Object.keys(menuReq.questions.operation.criteria), "CLICK"),
    click_target: answer(menuIds, "1", 0.576, [0.576, 0.3, 0.124, 0, 0, 0, 0, 0, 0, 0]),
  },
  menuReq.space,
);
assert.equal(tokyo.targetCandidateCount, 10);
check(tokyo, true, { minConfidence: 0.6 });
check(decide(0.576, [0.576, 0.3, 0.124]), true, {}, "three-airport split");
const close = decide(0.576, [0.5, 0.42, 0.08], { targetCandidateCount: 10 });
assert.equal(evaluateJevConfidence(close).reason, "target_multi_candidate");
check(close, true);

check({ operation: "WAIT", confidence: 0.7 }, false, { minConfidence: 0.8 });
check({ operation: "WAIT", confidence: 0.5 }, true, { minOpConfidence: 0.4 });
check({ operation: "WAIT", confidence: 0.7 }, false, { minConfidence: 0.8, minOpConfidence: 0.5 });
check(decide(0.7, [1]), false, { minConfidence: 0.8 });
check(decide(0.5, [0.7, 0.3]), false, { minTargetConfidence: 0.55 });
check(decide(0.5, [0.55, 0.45]), true, { minTargetMargin: 0.1 });
check(decide(0.5, [0.6, 0.4]), false, { minTargetMargin: 0.3 });
check({ operation: "WAIT", confidence: 0.6 }, true, null);

// ---- snapshotFingerprint ----
const fp = snapshotFingerprint(snap);
assert.equal(typeof fp, "string");
assert.ok(fp.length > 0 && fp.length <= 32);
assert.equal(snapshotFingerprint(structuredClone(snap)), fp);
assert.equal(typeof snapshotFingerprint(null), "string");
assert.equal(snapshotFingerprint(null), snapshotFingerprint(undefined));
const withItem = (over) => ({ ...snap, items: snap.items.map((it, i) => (i === 0 ? { ...it, ...over } : it)) });
for (const over of [
  { role: "textbox" },
  { label: "Destination" },
  { value: "Tokyo" },
  { checked: "true" },
  { selected: "true" },
  { expanded: "true" },
]) {
  assert.notEqual(snapshotFingerprint(withItem(over)), fp, JSON.stringify(over));
}
assert.notEqual(snapshotFingerprint({ ...snap, url: "https://travel.example/next" }), fp);
assert.notEqual(snapshotFingerprint({ ...snap, items: snap.items.slice(1) }), fp);
assert.notEqual(snapshotFingerprint({ ...snap, text: "No flights" }), fp);
assert.notEqual(snapshotFingerprint({ ...snap, scroll: { y: 240 } }), fp);
assert.equal(snapshotFingerprint({ ...snap, scroll: { y: 40 } }), fp, "same scroll bucket");
assert.equal(snapshotFingerprint({ ...snap, scroll: undefined }), fp);
assert.equal(snapshotFingerprint(withItem({ generation: 9, node: 99, rect: { x: 5 } })), fp, "volatile fields ignored");
const fpText = (text) => snapshotFingerprint({ ...snap, text });
assert.equal(fpText("  Hello \n world "), fpText("Hello world"));
assert.equal(fpText("a".repeat(300) + "x"), fpText("a".repeat(300) + "y"));
assert.notEqual(fpText("a".repeat(299) + "x"), fpText("a".repeat(299) + "y"));

// ---- matchInputValue ----
const field = (label, over = {}) => ({ index: 1, role: "textbox", kind: "fill", label, ...over });
const match = (label, inputs, used) => matchInputValue(field(label), inputs, used);
const expectMatch = (label, inputs, key, used) => {
  const value = Array.isArray(inputs) ? inputs.find((e) => e.field === key).value : inputs[key];
  assert.deepEqual(match(label, inputs, used), { matched: true, key, value }, `${label} -> ${key}`);
};
const expectNone = (label, inputs, used) => assert.deepEqual(match(label, inputs, used), { matched: false }, label);

// exact, normalized
expectMatch("  Where to? ", { "where to:": "Tokyo", destination: "Osaka" }, "where to:");
expectMatch("Promo Code *", { promo_code: "SAVE" }, "promo_code");
expectMatch("出发地：", [{ field: "出发地", value: "上海" }], "出发地");
expectMatch("Guests", { Guests: 2 }, "Guests");

// bilingual aliases
const en = { origin: "SHA", destination: "TYO", query: "ramen", email: "a@example.com", phone: "123", name: "Ann" };
expectMatch("Where from?", en, "origin");
expectMatch("Departure", en, "origin");
expectMatch("出发地", en, "origin");
expectMatch("Where to?", en, "destination");
expectMatch("Arrival city", en, "destination");
expectMatch("目的地", en, "destination");
expectMatch("Search destination", en, "destination");
expectMatch("Search flights", en, "query");
expectMatch("请输入关键词", en, "query");
expectMatch("搜索", en, "query");
expectMatch("邮箱", en, "email");
expectMatch("E-mail address", en, "email");
expectMatch("Tel", en, "phone");
expectMatch("手机号", en, "phone");
expectMatch("联系电话", en, "phone");
expectMatch("姓名", en, "name");
expectMatch("Full name", en, "name");

const zh = [
  { field: "出发", value: "北京" },
  { field: "目的", value: "东京" },
  { field: "搜索", value: "寿司" },
  { field: "邮箱", value: "b@example.com" },
  { field: "电话", value: "456" },
  { field: "姓名", value: "李雷" },
];
expectMatch("From", zh, "出发");
expectMatch("To", zh, "目的");
expectMatch("keyword", zh, "搜索");
expectMatch("Email", zh, "邮箱");
expectMatch("Phone number", zh, "电话");
expectMatch("Name", zh, "姓名");

// dates
expectMatch("日期", { date: "2027-01-01" }, "date");
expectMatch("出发日期", { date: "2027-01-01" }, "date");
expectMatch("Departure date", { depart: "2027-01-01" }, "depart");
expectMatch("返程日期", { return: "2027-01-05" }, "return");
const trip = { from: "SHA", to: "TYO", returnDate: "2027-01-05", departureDate: "2027-01-01" };
expectMatch("出发日期", trip, "departureDate");
expectMatch("返程日期", trip, "returnDate");
expectMatch("Depart", trip, "departureDate");
expectMatch("Return", trip, "returnDate");
expectMatch("出发地", trip, "from");
expectNone("出发日期", { 出发: "上海" });
expectNone("Departure date", { departure: "SHA" });
expectNone("Return date", { depart: "2027-01-01" });
expectNone("Last name", { firstName: "Ann" });
expectMatch("Surname", { firstName: "Ann", lastName: "Lee" }, "lastName");

// substring
expectMatch("Enter coupon here", { coupon: "X1" }, "coupon");
expectMatch("邮编", { 收货邮编: "100000" }, "收货邮编");
expectMatch("Billing address line", { address: "A", "billing address": "B" }, "billing address");
expectNone("ab", { a: "1" });
expectNone("a", { ab: "1" });

// fallback and no blind matching
expectMatch("Anything", { "*": "v" }, "*");
expectMatch("Anything", [{ field: "default", value: "v" }], "default");
expectMatch("Email", { "*": "v", 邮箱: "c@example.com" }, "邮箱");
expectNone("Company", en);
expectNone("Hotel", en);
expectNone("Total", en);
expectNone("Tokyo", { to: "x" });
expectNone("Where to?", { origin: "SHA" });
expectNone("", en);
expectNone("Email", {});
expectNone("Email", null);
expectNone("Email", { email: null });
assert.deepEqual(matchInputValue(null, en), { matched: false });
assert.equal(matchInputValue(field("searchbox", { role: "searchbox" }), en).key, "query");

// usedKeys preference
const two = { from: "SHA", departure: "PVG" };
expectMatch("Origin", two, "from");
expectMatch("Origin", two, "departure", new Set(["from"]));
expectMatch("Origin", two, "from", new Set(["from", "departure"]));
expectMatch("City", { "home city": "A", "work city": "B" }, "work city", new Set(["home city"]));
expectMatch("Other", { "*": "A", default: "B" }, "default", new Set(["*"]));
expectMatch("From", two, "from", new Set(["from"]));
const used = new Set();
match("Origin", two, used);
assert.equal(used.size, 0, "caller owns usedKeys");

// adaptive multi-op split on multi-field forms (2-way & 3-way constructive splits with high target certainty)
assert.deepEqual(
  evaluateJevConfidence({
    operation: "TYPE_TEXT",
    confidence: 0.553,
    operationProbabilities: { TYPE_TEXT: 0.553, SELECT: 0.43, CLICK: 0.01, DONE: 0.004, BLOCKED: 0.003 },
    targetConfidence: 0.996,
    target: "2",
  }),
  { confident: true, reason: "adaptive_multi_op" },
);
assert.deepEqual(
  evaluateJevConfidence({
    operation: "TYPE_TEXT",
    confidence: 0.44,
    operationProbabilities: { TYPE_TEXT: 0.52, SELECT: 0.206, CLICK: 0.189, SCROLL_DOWN: 0.009, WAIT: 0.015, DONE: 0.01, BLOCKED: 0.051 },
    targetConfidence: 0.995,
    target: "4",
  }),
  { confident: true, reason: "adaptive_multi_op" },
);
assert.equal(
  evaluateJevConfidence({
    operation: "CLICK",
    confidence: 0.52,
    operationProbabilities: { CLICK: 0.52, BLOCKED: 0.45, DONE: 0.03 },
    targetConfidence: 0.99,
    target: "2",
  }).confident,
  false,
  "split against BLOCKED/DONE must remain rejected",
);
assert.equal(
  evaluateJevConfidence({
    operation: "TYPE_TEXT",
    confidence: 0.553,
    operationProbabilities: { TYPE_TEXT: 0.553, SELECT: 0.43, CLICK: 0.017 },
    targetConfidence: 0.7,
    target: "2",
  }).confident,
  false,
  "multi-op split still requires high target certainty (>= 0.85)",
);

assert.match(
  NEXT_ACTION_RULES,
  /Use TYPE_TEXT directly on text inputs or comboboxes instead of CLICK first/,
  "NEXT_ACTION_RULES should prevent CLICK vs TYPE_TEXT split on editable comboboxes",
);

// symmetric 2-way constructive split (e.g. prefilled editor modal: TYPE_TEXT 0.444 vs CLICK 0.429)
assert.deepEqual(
  evaluateJevConfidence({
    operation: "TYPE_TEXT",
    confidence: 0.305,
    operationProbabilities: { CLICK: 0.429, TYPE_TEXT: 0.444, WAIT: 0.06, DONE: 0.039, BLOCKED: 0.027 },
    targetConfidence: 1,
    target: "32",
  }),
  { confident: true, reason: "adaptive_multi_op" },
);

// busy-page strong-margin CLICK multi-op split (targetConfidence 0.584 with 16x lead over #2)
assert.equal(
  evaluateJevConfidence({
    operation: "CLICK",
    confidence: 0.504,
    operationProbabilities: { CLICK: 0.54, TYPE_TEXT: 0.35, WAIT: 0.04, DONE: 0.03, BLOCKED: 0.04 },
    targetConfidence: 0.584,
    target: "37",
    alternatives: [
      { target: "37", label: "Insert", probability: 0.594 },
      { target: "32", label: "Editor", probability: 0.037 },
    ],
  }).confident,
  true,
);

// soleEditable fallback only for unlabeled non-secret field with one unique generic unused input
assert.deepEqual(
  matchInputValue(
    { label: "flowchart TD A [ Christmas ]", role: "textbox" },
    { "Mermaid 语法": "flowchart TD\nA-->B", mermaid: "flowchart TD\nA-->B" },
    new Set(),
    { soleEditable: true },
  ),
  { matched: true, key: "Mermaid 语法", value: "flowchart TD\nA-->B" },
);
assert.equal(
  matchInputValue(
    { label: "Where to?", role: "textbox" },
    { origin: "Shanghai" },
    new Set(),
    { soleEditable: true },
  ).matched,
  false,
  "classified fields must never fall back to a conflicting group input",
);
assert.equal(
  matchInputValue(
    { label: "raw editor", role: "textbox", secret: true },
    { code: "secret-val" },
    new Set(),
    { soleEditable: true },
  ).matched,
  false,
  "secret fields must never use soleEditable fallback",
);
assert.equal(
  matchInputValue(
    { label: "raw editor", role: "textbox" },
    { a: "first", b: "second" },
    new Set(),
    { soleEditable: true },
  ).matched,
  false,
  "ambiguous distinct unused values must not guess",
);

console.log("test_jev_actions_compact ok");
