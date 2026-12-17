import assert from "node:assert/strict";
import {
  extractToolResultDigest,
  createKernelViewPreparer,
  createCjkFoldBudgeter,
  createKernelAutoCompactor,
  estimateSessionMessagesTokens,
  rangeHasUnseenToolResult,
} from "../lib/agent/view-compactor.js";
import {
  clearAllMemoryArtifacts,
  listSessionArtifacts,
  readArtifactPage,
  searchArtifacts,
} from "../lib/agent/artifact-store.js";
import { formatToolArchivePreview } from "../lib/agent/tool-guardian.js";
import { formatToolResultStub, microCompactMessages, compressMessages, extractHandle } from "../lib/agent/context.js";
import { foldedToChromeHistory } from "../lib/agent/chrome-loop-codec.js";
import { createDefaultMemoryStore, DEFAULT_EMBED_AGENT } from "../vendor/agent-loop-mini.mjs";

function makeMsg(id, seq, role, parts, extra = {}) {
  return {
    id,
    sessionId: "sess_wal",
    role,
    parts,
    createdAt: "2026-12-13T10:00:00.000Z",
    seq,
    ...extra,
  };
}

function makeHistoryJson(tag, count = 8, pad = 90) {
  const items = Array.from({ length: count }, (_, i) => ({
    title: `${tag} Repo ${i + 1}: ${"coding agent benchmark notes ".repeat(Math.max(1, Math.floor(pad / 28)))}`.trim(),
    url: `https://github.com/org-${tag}/project-${i + 1}`,
    visitCount: i + 1,
    lastVisitTime: 1765610000000 + i * 1000,
  }));
  return `<untrusted_page source="search_history">\n${JSON.stringify(items)}\n</untrusted_page>`;
}

// =========================================================================
// 1. extractToolResultDigest: all formats + call label + maxChars
// =========================================================================
console.log("--- 1. extractToolResultDigest ---");
{
  const histJson = makeHistoryJson("agent", 8, 60);
  const digest = extractToolResultDigest("search_history", { query: "coding agent" }, histJson, 280);
  assert.ok(digest.length <= 280, `digest length ${digest.length} <= 280`);
  assert.ok(digest.includes('search_history(query="coding agent")'), `includes call label: ${digest}`);
  assert.ok(digest.includes("8 hits"), `includes count: ${digest}`);
  assert.ok(digest.includes("agent Repo 1"), `includes top title: ${digest}`);
  assert.ok(digest.includes("github.com"), `includes hostname: ${digest}`);

  const emptyDigest = extractToolResultDigest(
    "search_history",
    { query: "contribute" },
    '<untrusted_page source="search_history">\n[]\n</untrusted_page>',
  );
  assert.ok(emptyDigest.includes('search_history(query="contribute")'), emptyDigest);
  assert.ok(emptyDigest.includes("0 hits"), emptyDigest);

  // Line-oriented history compact text
  const lineHistory = [
    "history days=7 returned=10 cap=20 truncated=false broadened=false",
    "12-12 14:25  v1  Charm Hyper: Built for coding agents  https://hyper.charm.land/",
    "12-12 14:20  v3  OpenHands: Code Less, Make More  https://github.com/All-Hands-AI/OpenHands",
    "12-12 13:55  v2  SWE-bench Leaderboards  https://www.swebench.com/",
    "12-12 13:10  v1  Terminal Bench  https://tbench.ai/",
    "12-12 12:00  v1  Extra Fifth Entry  https://example.org/five",
  ].join("\n");
  const lineDigest = extractToolResultDigest("search_history", { query: "agent", days: 7 }, lineHistory, 280);
  assert.ok(lineDigest.length <= 280, `lineDigest <= 280: ${lineDigest.length}`);
  assert.ok(lineDigest.includes('search_history(query="agent", days=7)'), lineDigest);
  assert.ok(lineDigest.includes("history days=7 returned=10"), lineDigest);
  assert.ok(lineDigest.includes("Charm Hyper"), lineDigest);
  assert.ok(lineDigest.includes("OpenHands"), lineDigest);

  // Line-oriented bookmarks compact text
  const lineBookmarks = [
    'bookmarks query="agent" returned=4',
    "[12] Agent Scripts  https://github.com/ejboy/agent-scripts",
    "[19] LangBot Docs  https://docs.langbot.app/en/",
  ].join("\n");
  const bmDigest = extractToolResultDigest("search_bookmarks", { query: "agent" }, lineBookmarks, 280);
  assert.ok(bmDigest.includes('search_bookmarks(query="agent")'), bmDigest);
  assert.ok(bmDigest.includes("bookmarks"), bmDigest);
  assert.ok(bmDigest.includes("Agent Scripts"), bmDigest);

  // search_tool_artifact output
  const artifactSearchOut = JSON.stringify({
    ok: true,
    query: "agent",
    totalMatches: 6,
    hasMore: false,
    matches: [
      {
        handle: "art_c9fa5b_searchhi_mxlo7xko_d4rl",
        toolName: "search_history",
        page: 1,
        lineStart: 12,
        lineEnd: 12,
        preview: "hands-on-modern-rl: Practical RL for coding agents",
      },
      {
        handle: "art_c9fa5b_searchhi_mxlo7xko_d4rl",
        toolName: "search_history",
        page: 2,
        lineStart: 44,
        lineEnd: 44,
        preview: "LangBot multi-agent platform",
      },
    ],
  });
  const searchArtDigest = extractToolResultDigest(
    "search_tool_artifact",
    { query: "agent", handle: "art_c9fa5b_searchhi_mxlo7xko_d4rl" },
    artifactSearchOut,
    280,
  );
  assert.ok(searchArtDigest.length <= 280, searchArtDigest);
  assert.ok(searchArtDigest.includes("art_c9fa5b_searchhi_mxlo7xko_d4rl"), searchArtDigest);
  assert.ok(searchArtDigest.includes("6 matches"), searchArtDigest);
  assert.ok(searchArtDigest.includes("hands-on-modern-rl"), searchArtDigest);

  // tool-guardian archived preview (truncated JSON array inside preview)
  const rawBigHistory = makeHistoryJson("open", 15, 220);
  const archivedPreview = formatToolArchivePreview(
    {
      handle: "art_c9fa5b_searchhi_mxlo7tha_qmc7",
      sourceTool: "search_history",
      totalPages: 2,
      totalChars: 9411,
    },
    rawBigHistory,
    900,
  );
  const guardianDigest = extractToolResultDigest("search_history", { query: "open" }, archivedPreview, 280);
  assert.ok(guardianDigest.length <= 280, guardianDigest);
  assert.ok(guardianDigest.includes("handle=art_c9fa5b_searchhi_mxlo7tha_qmc7"), guardianDigest);
  assert.ok(guardianDigest.includes("2p/9411ch"), guardianDigest);
  assert.ok(guardianDigest.includes("open Repo 1"), guardianDigest);

  // Tight maxChars must STILL preserve handle intact
  const tightGuardian = extractToolResultDigest("search_history", { query: "open" }, archivedPreview, 120);
  assert.ok(tightGuardian.length <= 120, `tight length ${tightGuardian.length} <= 120`);
  assert.ok(tightGuardian.includes("art_c9fa5b_searchhi_mxlo7tha_qmc7"), `handle preserved: ${tightGuardian}`);

  // tool-guardian archived preview with balanced </untrusted_page> + trailing ellipsis
  const wrappedLineHistory = `<untrusted_page source="search_history">\n${lineHistory}\n</untrusted_page>`;
  const wrappedPreview = formatToolArchivePreview(
    {
      handle: "art_c9fa5b_searchhi_wrap_0001",
      sourceTool: "search_history",
      totalPages: 2,
      totalChars: 7200,
    },
    wrappedLineHistory,
    220,
  ).replace(/\n…$/, "\n</untrusted_page>\n…");
  const wrappedGuardianDigest = extractToolResultDigest("search_history", { query: "agent" }, wrappedPreview, 280);
  assert.ok(!wrappedGuardianDigest.includes("</untrusted_page>"), `no leaked closing tag: ${wrappedGuardianDigest}`);
  assert.ok(wrappedGuardianDigest.includes("handle=art_c9fa5b_searchhi_wrap_0001"), wrappedGuardianDigest);

  // read_tool_page error output preserves error message
  const readErrDigest = extractToolResultDigest(
    "read_tool_page",
    { handle: "art_missing_1", page: 1 },
    JSON.stringify({ ok: false, error: "未找到文档句柄: art_missing_1" }),
    280,
  );
  assert.ok(readErrDigest.includes("未找到文档句柄"), readErrDigest);
  assert.ok(!readErrDigest.includes("(empty)"), readErrDigest);

  // General prose / page text
  const prose = [
    "类型：网页",
    "标题：OpenHands Collaborative Agent Research",
    "URL：https://research.openhands.dev/share-traces",
    "",
    "OpenHands provides a shared dataset of coding agent execution traces for community evaluation.",
  ].join("\n");
  const proseDigest = extractToolResultDigest("extract_page", { tabId: 42 }, prose, 280);
  assert.ok(proseDigest.includes("extract_page(tabId=42)"), proseDigest);
  assert.ok(proseDigest.includes("OpenHands Collaborative Agent Research"), proseDigest);
  assert.ok(proseDigest.includes("research.openhands.dev"), proseDigest);
  assert.ok(proseDigest.includes("shared dataset"), proseDigest);
}
console.log("PASS: extractToolResultDigest");

// =========================================================================
// 2. Tier 0 No-Op below 60% budget (eliminates T01-T05 premature wiping)
// =========================================================================
console.log("--- 2. Tier 0 No-Op below 60% budget ---");
clearAllMemoryArtifacts();
{
  let microEvents = 0;
  const preparer = createKernelViewPreparer({
    sessionId: "sess_tier0",
    getHistoryBudgetTokens: () => 24000,
    onMicroCompact: () => {
      microEvents += 1;
    },
  });

  const msgs = [makeMsg("m0", 1, "user", [{ type: "text", text: "帮我找一下之前看过的 coding agent 分享网站" }])];
  let seq = 2;
  for (let t = 1; t <= 6; t += 1) {
    const idA = `c_${t}_a`;
    const idB = `c_${t}_b`;
    msgs.push(
      makeMsg(`ma_${t}`, seq++, "assistant", [
        { type: "tool_call", toolCallId: idA, name: "search_history", input: { query: `q${t}a` } },
        { type: "tool_call", toolCallId: idB, name: "search_history", input: { query: `q${t}b` } },
      ]),
    );
    msgs.push(
      makeMsg(`mt_${t}_a`, seq++, "tool", [
        { type: "tool_result", toolCallId: idA, name: "search_history", ok: true, content: makeHistoryJson(`q${t}a`, 4, 80) },
      ]),
    );
    msgs.push(
      makeMsg(`mt_${t}_b`, seq++, "tool", [
        { type: "tool_result", toolCallId: idB, name: "search_history", ok: true, content: makeHistoryJson(`q${t}b`, 4, 80) },
      ]),
    );
  }
  msgs.push(makeMsg("ma_final", seq++, "assistant", [{ type: "text", text: "正在继续分析" }]));

  const tokens = estimateSessionMessagesTokens(msgs);
  assert.ok(tokens < 0.60 * 24000, `expected < 60% budget, got ${tokens}`);

  const out = await preparer({ id: "sess_tier0" }, msgs);
  assert.strictEqual(out, msgs, "Tier 0 must return exact same messages reference (byte-identical KV cache)");
  assert.strictEqual(microEvents, 0, "onMicroCompact must not fire in Tier 0");
  assert.strictEqual((await listSessionArtifacts("sess_tier0")).length, 0, "no lazy artifacts created in Tier 0");
  for (const m of out) {
    for (const p of m.parts) {
      if (p.type === "tool_result") {
        assert.ok(!p.content.includes("omitted to save space"), "no premature vendor omission");
        assert.ok(!p.content.includes("msg=msg_"), "no dead msg= pointers");
      }
    }
  }
}
console.log("PASS: Tier 0 No-Op below 60% budget");

// =========================================================================
// 3. Consumed-only invariant: parallel batch (>3 calls) NEVER wiped unseen
// =========================================================================
console.log("--- 3. Parallel batch (>3 calls) never wiped unseen ---");
clearAllMemoryArtifacts();
{
  const preparer = createKernelViewPreparer({
    sessionId: "sess_parallel",
    getHistoryBudgetTokens: () => 1200, // deliberately tight: far above 60%
    config: { keepRecentSubstantive: 1, keepRecentTurns: 0 },
  });

  const parallelCalls = Array.from({ length: 5 }, (_, i) => ({
    type: "tool_call",
    toolCallId: `pc_${i + 1}`,
    name: "search_history",
    input: { query: `batch_${i + 1}` },
  }));
  const msgs = [
    makeMsg("u0", 1, "user", [{ type: "text", text: "并行搜索 5 个关键词" }]),
    makeMsg("a1", 2, "assistant", parallelCalls),
    ...parallelCalls.map((c, i) =>
      makeMsg(`t_${i + 1}`, 3 + i, "tool", [
        {
          type: "tool_result",
          toolCallId: c.toolCallId,
          name: "search_history",
          ok: true,
          content: makeHistoryJson(`batch_${i + 1}`, 6, 110),
        },
      ]),
    ),
  ];

  assert.ok(estimateSessionMessagesTokens(msgs) > 1200, "parallel batch exceeds tight budget");
  const out = await preparer({ id: "sess_parallel" }, msgs);
  assert.strictEqual(out, msgs, "ALL 5 unconsumed parallel tool results must remain verbatim");
  for (let i = 0; i < 5; i += 1) {
    const content = out[2 + i].parts[0].content;
    assert.ok(content.includes(`batch_${i + 1} Repo 1`), `parallel result ${i + 1} kept verbatim`);
    assert.ok(!content.includes("[compacted:"), `parallel result ${i + 1} not compacted`);
  }
}
console.log("PASS: Parallel batch (>3 calls) never wiped unseen");

// =========================================================================
// 4. Tier 1 Hysteresis (60% -> 50%), lazy art_* archival, zero msg=msg_,
//    and memoized stub stability across repeated calls
// =========================================================================
console.log("--- 4. Tier 1 hysteresis + lazy archival + memoized stability ---");
clearAllMemoryArtifacts();
{
  const microEvents = [];
  const sessionId = "sess_tier1";
  const msgs = [makeMsg("u0", 1, "user", [{ type: "text", text: "综合检索所有 agent 历史记录" }])];
  let seq = 2;

  // Turn 1: pre-archived tool-guardian preview (existing art_* handle)
  const preArchivedHandle = "art_tier1_existing_001";
  const preArchivedContent = formatToolArchivePreview(
    { handle: preArchivedHandle, sourceTool: "search_history", totalPages: 2, totalChars: 9100 },
    makeHistoryJson("prearch", 12, 160),
    900,
  );
  msgs.push(
    makeMsg("a1", seq++, "assistant", [
      { type: "tool_call", toolCallId: "c1", name: "search_history", input: { query: "prearch" } },
    ]),
  );
  msgs.push(
    makeMsg("t1", seq++, "tool", [
      { type: "tool_result", toolCallId: "c1", name: "search_history", ok: true, content: preArchivedContent },
    ]),
  );

  // Turn 2: short tool result (< minCompactChars 500) — must be skipped
  msgs.push(
    makeMsg("a2", seq++, "assistant", [
      { type: "tool_call", toolCallId: "c2", name: "search_history", input: { query: "tiny" } },
    ]),
  );
  msgs.push(
    makeMsg("t2", seq++, "tool", [
      { type: "tool_result", toolCallId: "c2", name: "search_history", ok: true, content: "history days=7 returned=1\n12-12 10:00 v1 Short Item https://short.example/" },
    ]),
  );

  // Turns 3..12: 10 unarchived substantive search_history calls (~2000 chars each, > lazyArchiveThresholdChars 800)
  for (let i = 3; i <= 12; i += 1) {
    const cid = `c${i}`;
    msgs.push(
      makeMsg(`a${i}`, seq++, "assistant", [
        { type: "tool_call", toolCallId: cid, name: "search_history", input: { query: `topic_${i}` } },
      ]),
    );
    msgs.push(
      makeMsg(`t${i}`, seq++, "tool", [
        {
          type: "tool_result",
          toolCallId: cid,
          name: "search_history",
          ok: true,
          content: makeHistoryJson(`topic_${i}`, 8, 120),
        },
      ]),
    );
  }
  // Trailing assistant so all 12 tool results are consumed
  msgs.push(makeMsg("a_end", seq++, "assistant", [{ type: "text", text: "汇总中" }]));

  const totalTokens = estimateSessionMessagesTokens(msgs);
  // Pick budget so totalTokens is ~68% of budget -> triggers Tier 1 (>60%), stops <= 50%!
  const budget = Math.round(totalTokens / 0.68);
  const preparer = createKernelViewPreparer({
    sessionId,
    getHistoryBudgetTokens: () => budget,
    onMicroCompact: (ev) => microEvents.push(ev),
  });

  const out1 = await preparer({ id: sessionId }, msgs);
  assert.strictEqual(microEvents.length, 1, "onMicroCompact called once");
  const ev1 = microEvents[0];
  assert.ok(ev1.compactedCount >= 2, `compacted at least 2 oldest outputs, got ${ev1.compactedCount}`);
  assert.ok(ev1.tokensBefore >= 0.60 * budget, `tokensBefore >= 60% budget`);
  assert.ok(ev1.tokensAfter <= 0.50 * budget, `hysteresis stopped <= 50% budget (${ev1.tokensAfter} <= ${0.50 * budget})`);
  assert.ok(ev1.handles.includes(preArchivedHandle), "pre-archived handle reported in onMicroCompact");

  // t1 (pre-archived) compacted preserving existing art_* handle, ZERO msg=msg_
  const t1Stub = out1.find((m) => m.id === "t1").parts[0].content;
  assert.ok(t1Stub.startsWith("[compacted:"), t1Stub);
  assert.ok(t1Stub.includes(`handle=${preArchivedHandle}`), t1Stub);
  assert.ok(t1Stub.includes('search_history(query="prearch")'), t1Stub);
  assert.ok(!t1Stub.includes("msg=msg_"), "zero msg=msg_ pointer");

  // t2 (short < 500 chars) skipped verbatim
  const t2Out = out1.find((m) => m.id === "t2").parts[0].content;
  assert.ok(t2Out.includes("Short Item"), "short result (<500 chars) not compacted");
  assert.ok(!t2Out.startsWith("[compacted:"), "short result not stubbed");

  // t3 (oldest unarchived > 800 chars) lazily archived to artifact-store & genuinely callable!
  const t3Stub = out1.find((m) => m.id === "t3").parts[0].content;
  assert.ok(t3Stub.startsWith("[compacted:"), t3Stub);
  assert.ok(t3Stub.includes('search_history(query="topic_3")'), t3Stub);
  assert.ok(t3Stub.includes("topic_3 Repo 1"), t3Stub);
  assert.ok(!t3Stub.includes("msg=msg_"), "zero msg=msg_ pointer on lazy archive");
  const lazyHandle = extractHandle(t3Stub);
  assert.ok(lazyHandle && lazyHandle.startsWith("art_"), `lazy handle minted: ${t3Stub}`);

  // Verify lazy handle actually retrieves full raw content via searchArtifacts & readArtifactPage!
  const searchRes = await searchArtifacts({ query: "topic_3 Repo 8", handle: lazyHandle, sessionId });
  assert.ok(searchRes.ok && searchRes.totalMatches >= 1, "lazy archived artifact is searchable");
  const pageRes = await readArtifactPage({ handle: lazyHandle, page: 1, sessionId });
  const originalTopic3 = makeHistoryJson("topic_3", 8, 120);
  assert.equal(pageRes.ok, true);
  assert.equal(pageRes.content, originalTopic3, "micro-compact artifact round-trips the original tool text");
  assert.ok(microEvents.length >= 1, "micro compact trace recorded");

  // Recent substantive results (t7..t12 = last 6 substantive) MUST remain verbatim!
  for (let i = 7; i <= 12; i += 1) {
    const content = out1.find((m) => m.id === `t${i}`).parts[0].content;
    assert.ok(!content.startsWith("[compacted:"), `recent substantive t${i} protected`);
    assert.ok(content.includes(`topic_${i} Repo 8`), `recent substantive t${i} kept verbatim`);
  }

  // Memoized stub stability: call preparer again -> exact same stubs, NO duplicate artifacts!
  const artifactsBeforeRepeat = (await listSessionArtifacts(sessionId)).length;
  const out2 = await preparer({ id: sessionId }, msgs);
  const artifactsAfterRepeat = (await listSessionArtifacts(sessionId)).length;
  assert.strictEqual(artifactsAfterRepeat, artifactsBeforeRepeat, "memoization prevents duplicate lazy artifacts");
  assert.strictEqual(
    out2.find((m) => m.id === "t1").parts[0].content,
    t1Stub,
    "t1 stub is byte-identical across turns",
  );
  assert.strictEqual(
    out2.find((m) => m.id === "t3").parts[0].content,
    t3Stub,
    "t3 stub (and lazy art_* handle) is byte-identical across turns",
  );
}
console.log("PASS: Tier 1 hysteresis + lazy archival + memoized stability");

// =========================================================================
// 5. Recall-tool exemption + 63-char error spam immunity (T11-T15 repro)
// =========================================================================
console.log("--- 5. Recall-tool exemption & error-spam immunity ---");
clearAllMemoryArtifacts();
{
  // 5a. 63-char error spam never evicts substantive results or recall results
  const msgs = [makeMsg("u0", 1, "user", [{ type: "text", text: "查归档里的 agent 链接" }])];
  let seq = 2;

  // 2 older search_history results
  for (let i = 1; i <= 2; i += 1) {
    msgs.push(
      makeMsg(`ah_${i}`, seq++, "assistant", [
        { type: "tool_call", toolCallId: `ch_${i}`, name: "search_history", input: { query: `old_${i}` } },
      ]),
    );
    msgs.push(
      makeMsg(`th_${i}`, seq++, "tool", [
        { type: "tool_result", toolCallId: `ch_${i}`, name: "search_history", ok: true, content: makeHistoryJson(`old_${i}`, 8, 120) },
      ]),
    );
  }

  // Recall tool results: search_tool_artifact, read_tool_page, list_tool_artifacts
  const recallContent = JSON.stringify({
    ok: true,
    query: "agent",
    totalMatches: 6,
    matches: Array.from({ length: 6 }, (_, i) => ({
      handle: "art_sess_searchhi_abc_1234",
      page: 1,
      preview: `Match ${i + 1}: important-coding-agent-org-${i + 1} https://example.org/item-${i + 1} `.repeat(6),
    })),
  });
  msgs.push(
    makeMsg("ar_1", seq++, "assistant", [
      { type: "tool_call", toolCallId: "cr_1", name: "search_tool_artifact", input: { query: "agent", handle: "art_sess_searchhi_abc_1234" } },
    ]),
  );
  msgs.push(
    makeMsg("tr_1", seq++, "tool", [
      { type: "tool_result", toolCallId: "cr_1", name: "search_tool_artifact", ok: true, content: recallContent },
    ]),
  );

  // Follow with 6 turns of 63-char duplicate-block error spam!
  for (let e = 1; e <= 6; e += 1) {
    msgs.push(
      makeMsg(`ae_${e}`, seq++, "assistant", [
        { type: "tool_call", toolCallId: `ce_${e}`, name: "search_history", input: { query: "share" } },
      ]),
    );
    msgs.push(
      makeMsg(`te_${e}`, seq++, "tool", [
        {
          type: "tool_result",
          toolCallId: `ce_${e}`,
          name: "search_history",
          ok: false,
          content: "已拦截重复工具调用：search_history 同样参数已执行 2 次。请基于已有结果作答。",
        },
      ]),
    );
  }
  msgs.push(makeMsg("a_tail", seq++, "assistant", [{ type: "text", text: "继续" }]));

  const tokens = estimateSessionMessagesTokens(msgs);
  // Trigger Tier 1 (budget set so tokens ~72% of budget)
  const preparer = createKernelViewPreparer({
    sessionId: "sess_spam",
    getHistoryBudgetTokens: () => Math.round(tokens / 0.72),
  });
  const out = await preparer({ id: "sess_spam" }, msgs);

  // Only 3 substantive results exist (th_1, th_2, tr_1); 6 error-spam turns must NOT consume keepRecentSubstantive=6!
  assert.strictEqual(
    out.find((m) => m.id === "tr_1").parts[0].content,
    recallContent,
    "search_tool_artifact survives 6 error-spam turns intact",
  );
  assert.ok(
    !out.find((m) => m.id === "th_1").parts[0].content.startsWith("[compacted:"),
    "substantive th_1 not evicted by 63-char error spam",
  );

  // 5b. Recall-tool exemption vs > 0.78 spillover when aged out of recency
  const recallAgingMsgs = [
    makeMsg("u0", 1, "user", [{ type: "text", text: "深度检索" }]),
    makeMsg("a1", 2, "assistant", [
      { type: "tool_call", toolCallId: "c_rec", name: "search_tool_artifact", input: { query: "agent" } },
    ]),
    makeMsg("t_rec", 3, "tool", [
      { type: "tool_result", toolCallId: "c_rec", name: "search_tool_artifact", ok: true, content: recallContent },
    ]),
    makeMsg("a2", 4, "assistant", [
      { type: "tool_call", toolCallId: "c_nonrec", name: "search_history", input: { query: "extra" } },
    ]),
    makeMsg("t_nonrec", 5, "tool", [
      { type: "tool_result", toolCallId: "c_nonrec", name: "search_history", ok: true, content: makeHistoryJson("extra", 8, 120) },
    ]),
    makeMsg("a3", 6, "assistant", [
      { type: "tool_call", toolCallId: "c_latest", name: "extract_page", input: { tabId: 1 } },
    ]),
    makeMsg("t_latest", 7, "tool", [
      { type: "tool_result", toolCallId: "c_latest", name: "extract_page", ok: true, content: "Latest page content ".repeat(30) },
    ]),
    makeMsg("a4", 8, "assistant", [{ type: "text", text: "ok" }]),
  ];

  // After compacting t_nonrec alone, remaining tokens drop below 0.78 * budget -> t_rec MUST stay exempt!
  const totalAging = estimateSessionMessagesTokens(recallAgingMsgs);
  const nonRecTokens = estimateSessionMessagesTokens([recallAgingMsgs[4]]);
  const remainingAfterNonRec = totalAging - nonRecTokens + 120;
  // Choose budget so totalAging > 0.60 * budget AND remainingAfterNonRec < 0.78 * budget (yet > 0.50 * budget)
  const midBudget = Math.round(remainingAfterNonRec / 0.65);
  assert.ok(totalAging >= 0.60 * midBudget, "triggers Tier 1");
  assert.ok(remainingAfterNonRec > 0.50 * midBudget && remainingAfterNonRec < 0.78 * midBudget, "lands between 50% and 78%");

  const midPreparer = createKernelViewPreparer({
    sessionId: "sess_recall_mid",
    getHistoryBudgetTokens: () => midBudget,
    config: { keepRecentSubstantive: 1, keepRecentTurns: 1 },
  });
  const midOut = await midPreparer({ id: "sess_recall_mid" }, recallAgingMsgs);
  assert.ok(midOut.find((m) => m.id === "t_nonrec").parts[0].content.startsWith("[compacted:"), "non-recall compacted");
  assert.strictEqual(
    midOut.find((m) => m.id === "t_rec").parts[0].content,
    recallContent,
    "recall tool remains EXEMPT when post-Pass-1 tokens <= 0.78 * budget",
  );

  // Now tighten budget so even after compacting t_nonrec, tokens STILL exceed 0.78 * budget -> Pass 2 compacts t_rec!
  const tightBudget = Math.round(remainingAfterNonRec / 0.90);
  const tightPreparer = createKernelViewPreparer({
    sessionId: "sess_recall_tight",
    getHistoryBudgetTokens: () => tightBudget,
    config: { keepRecentSubstantive: 1, keepRecentTurns: 1 },
  });
  const tightOut = await tightPreparer({ id: "sess_recall_tight" }, recallAgingMsgs);
  const compactedRecall = tightOut.find((m) => m.id === "t_rec").parts[0].content;
  assert.ok(compactedRecall.startsWith("[compacted:"), "recall tool compacts when > 0.78 * budget");
  assert.ok(compactedRecall.includes("art_sess_searchhi_abc_1234"), "recall handle preserved even in Pass 2");
  assert.ok(!compactedRecall.includes("msg=msg_"), "zero msg=msg_ in Pass 2");
}
console.log("PASS: Recall-tool exemption & error-spam immunity");

// =========================================================================
// 6. createCjkFoldBudgeter: CJK awareness + pinning invariants + pairing
// =========================================================================
console.log("--- 6. createCjkFoldBudgeter ---");
{
  const goalMsg = makeMsg("u_goal", 1, "user", [{ type: "text", text: "初始核心目标：找出分享 coding agent 轨迹的组织网站" }]);
  const cjkWave1A = makeMsg("a1", 2, "assistant", [
    { type: "tool_call", toolCallId: "w1", name: "search_history", input: { query: "代理" } },
  ]);
  const cjkWave1T = makeMsg("t1", 3, "tool", [
    { type: "tool_result", toolCallId: "w1", name: "search_history", ok: true, content: "中文历史记录详情内容。".repeat(400) },
  ]);
  const summaryMsg = makeMsg(
    "sum1",
    4,
    "user",
    [{ type: "text", text: "[working-memory compact-summary]\nActive handle: art_pin_keep_1" }],
    { key: "compact-summary" },
  );
  const cjkWave2A = makeMsg("a2", 5, "assistant", [
    { type: "tool_call", toolCallId: "w2", name: "search_history", input: { query: "开源" } },
  ]);
  const cjkWave2T = makeMsg("t2", 6, "tool", [
    { type: "tool_result", toolCallId: "w2", name: "search_history", ok: true, content: "更多中文浏览记录详情。".repeat(400) },
  ]);
  const latestUser = makeMsg("u_latest", 7, "user", [{ type: "text", text: "请重点看最近这两条并总结" }]);
  const tailA = makeMsg("a3", 8, "assistant", [
    { type: "tool_call", toolCallId: "w3", name: "extract_page", input: { tabId: 9 } },
  ]);
  const tailT = makeMsg("t3", 9, "tool", [
    { type: "tool_result", toolCallId: "w3", name: "extract_page", ok: true, content: "最新页面摘要结果。" },
  ]);

  const folded = [goalMsg, cjkWave1A, cjkWave1T, summaryMsg, cjkWave2A, cjkWave2T, latestUser, tailA, tailT];
  const totalCjkTokens = estimateSessionMessagesTokens(folded);
  // 8000+ CJK chars -> > 9600 CJK tokens (whereas naive len/4 would be ~2100!)
  assert.ok(totalCjkTokens > 8000, `CJK token estimate catches Chinese inflation: ${totalCjkTokens}`);

  // Within budget -> unchanged exact reference
  const looseBudgeter = createCjkFoldBudgeter({ getHistoryBudgetTokens: () => totalCjkTokens + 500 });
  assert.strictEqual(looseBudgeter({ id: "s" }, folded), folded, "within budget returns foldedMessages unchanged");

  // Over budget (budget = 5000: naive len/4 would NOT clamp, CJK MUST clamp!)
  const cjkBudgeter = createCjkFoldBudgeter({ getHistoryBudgetTokens: () => 5000 });
  const clamped = cjkBudgeter({ id: "s" }, folded);
  const ids = clamped.map((m) => m.id);

  assert.ok(ids.includes("u_goal"), "initial user goal is ALWAYS pinned");
  assert.ok(ids.includes("sum1"), "compact-summary node is ALWAYS pinned");
  assert.ok(ids.includes("u_latest"), "latest user message is ALWAYS pinned");
  assert.ok(ids.includes("a3") && ids.includes("t3"), "tail closed wave preserved intact");
  assert.ok(!ids.includes("a1") && !ids.includes("t1"), "oldest heavy CJK wave dropped as atomic pair");
  // Verify zero orphaned tool_result / split tool_call
  assert.strictEqual(ids.includes("a2"), ids.includes("t2"), "wave 2 call/result paired atomically");
  assert.ok(estimateSessionMessagesTokens(clamped) <= 5000, "clamped result fits within CJK token budget");

  // 6b. Tight budget (< pinned messages): drops older consumed waves while ALWAYS preserving
  //     leading system, firstUserIdx, latestUserIdx, compact-summary, unseen tail tool results,
  //     and trailing system [recovery] ranges.
  const leadSys = makeMsg("sys_lead", 1, "system", [{ type: "text", text: "System instructions" }]);
  const firstU = makeMsg("u_first", 2, "user", [{ type: "text", text: "第一轮目标：搜索开源 agent 评测" }]);
  const oldWave1A = makeMsg("oa1", 3, "assistant", [
    { type: "tool_call", toolCallId: "ow1", name: "search_history", input: { query: "old1" } },
  ]);
  const oldWave1T = makeMsg("ot1", 4, "tool", [
    { type: "tool_result", toolCallId: "ow1", name: "search_history", ok: true, content: "已消费旧结果一。".repeat(300) },
  ]);
  const oldAns = makeMsg("oans1", 5, "assistant", [{ type: "text", text: "第一轮已回复总结。" }]);
  const sumPin = makeMsg(
    "sum_pin",
    6,
    "user",
    [{ type: "text", text: "[working-memory compact-summary]\nInitial Goal: 搜索开源 agent 评测" }],
    { key: "compact-summary" },
  );
  const latestU = makeMsg("u_cur", 7, "user", [{ type: "text", text: "当前追问：直接分析下面刚抓取的正文" }]);
  const oldWave2A = makeMsg("oa2", 8, "assistant", [
    { type: "tool_call", toolCallId: "ow2", name: "search_history", input: { query: "old2" } },
  ]);
  const oldWave2T = makeMsg("ot2", 9, "tool", [
    { type: "tool_result", toolCallId: "ow2", name: "search_history", ok: true, content: "已消费旧结果二。".repeat(300) },
  ]);
  const unseenA = makeMsg("ua3", 10, "assistant", [
    { type: "tool_call", toolCallId: "uw3", name: "extract_page", input: { tabId: 88 } },
  ]);
  const unseenT = makeMsg("ut3", 11, "tool", [
    {
      type: "tool_result",
      toolCallId: "uw3",
      name: "extract_page",
      ok: true,
      content: `UNSEEN_BUDGET_SENTINEL ${"未消费正文关键证据。".repeat(250)}`,
    },
  ]);
  const rec1 = makeMsg("sys_rec_1", 12, "system", [
    { type: "text", text: "[recovery] Previous reply was empty or filtered. Retry with a concise answer." },
  ]);
  const rec2 = makeMsg("sys_rec_2", 13, "system", [
    { type: "text", text: "[recovery] Output was truncated. Continue the reply from the last sentence; do not restart." },
  ]);

  const tightFolded = [
    leadSys,
    firstU,
    oldWave1A,
    oldWave1T,
    oldAns,
    sumPin,
    latestU,
    oldWave2A,
    oldWave2T,
    unseenA,
    unseenT,
    rec1,
    rec2,
  ];
  assert.strictEqual(rangeHasUnseenToolResult(tightFolded, { start: 2, end: 4 }), false, "consumed wave 1 is not unseen");
  assert.strictEqual(rangeHasUnseenToolResult(tightFolded, { start: 7, end: 9 }), false, "consumed wave 2 is not unseen");
  assert.strictEqual(
    rangeHasUnseenToolResult(tightFolded, { start: 9, end: 11 }),
    true,
    "unseen wave followed only by [recovery] system messages is unseen",
  );

  const pinnedOnlyTokens = estimateSessionMessagesTokens([leadSys, firstU, sumPin, latestU, unseenA, unseenT, rec1, rec2]);
  const ultraTightBudget = Math.max(50, Math.floor(pinnedOnlyTokens * 0.25));
  assert.ok(ultraTightBudget < pinnedOnlyTokens, "budget is strictly tighter than the pinned messages");

  const tightBudgeter = createCjkFoldBudgeter({ getHistoryBudgetTokens: () => ultraTightBudget });
  const tightOut = tightBudgeter({ id: "s_tight" }, tightFolded);
  const tightIds = tightOut.map((m) => m.id);

  assert.ok(!tightIds.includes("oa1") && !tightIds.includes("ot1"), "older consumed wave 1 dropped");
  assert.ok(!tightIds.includes("oans1"), "older consumed assistant answer dropped");
  assert.ok(!tightIds.includes("oa2") && !tightIds.includes("ot2"), "older consumed wave 2 dropped");
  assert.ok(tightIds.includes("sys_lead"), "leading system message preserved under ultra-tight budget");
  assert.ok(tightIds.includes("u_first"), "firstUserIdx preserved under ultra-tight budget");
  assert.ok(tightIds.includes("sum_pin"), "compact-summary preserved under ultra-tight budget");
  assert.ok(tightIds.includes("u_cur"), "latestUserIdx preserved under ultra-tight budget");
  assert.ok(tightIds.includes("ua3") && tightIds.includes("ut3"), "unseen tail tool_call and tool_result preserved intact");
  assert.ok(
    tightOut.find((m) => m.id === "ut3").parts[0].content.includes("UNSEEN_BUDGET_SENTINEL"),
    "unseen tool result content preserved verbatim",
  );
  assert.ok(tightIds.includes("sys_rec_1") && tightIds.includes("sys_rec_2"), "trailing [recovery] system ranges preserved");

  // 6c. Empty/reasoning-only assistant + [recovery] still preserves unseen tool result,
  //     truncated assistant reply before [recovery] is preserved, and trailing compact-summary
  //     after [recovery] still keeps [recovery] pinned.
  {
    const u0 = makeMsg("e_u0", 1, "user", [{ type: "text", text: "分析刚抓到的页面" }]);
    const oldA = makeMsg("e_oa", 2, "assistant", [
      { type: "tool_call", toolCallId: "ec_old", name: "search_history", input: { query: "old" } },
    ]);
    const oldT = makeMsg("e_ot", 3, "tool", [
      { type: "tool_result", toolCallId: "ec_old", name: "search_history", ok: true, content: "旧历史结果。".repeat(300) },
    ]);
    const unA = makeMsg("e_ua", 4, "assistant", [
      { type: "tool_call", toolCallId: "ec_unseen", name: "extract_page", input: { tabId: 3 } },
    ]);
    const unT = makeMsg("e_ut", 5, "tool", [
      { type: "tool_result", toolCallId: "ec_unseen", name: "extract_page", ok: true, content: "EMPTY_RETRY_UNSEEN_DATA ".repeat(120) },
    ]);
    const emptyAsst = makeMsg("e_empty", 6, "assistant", [{ type: "reasoning", text: "thinking..." }, { type: "text", text: "   " }]);
    const recNote = makeMsg("e_rec", 7, "system", [{ type: "text", text: "[recovery] Previous reply was empty or filtered. Retry with a concise answer." }]);
    const tailSum = makeMsg("e_sum", 8, "user", [{ type: "text", text: "[working-memory compact-summary]\nprior" }], { key: "compact-summary" });

    const msgsEmptyRetry = [u0, oldA, oldT, unA, unT, emptyAsst, recNote, tailSum];
    assert.strictEqual(
      rangeHasUnseenToolResult(msgsEmptyRetry, { start: 3, end: 5 }),
      true,
      "empty/reasoning-only assistant before [recovery] does NOT mark tool result as seen",
    );
    const budgeter = createCjkFoldBudgeter({ getHistoryBudgetTokens: () => 120 });
    const outEmpty = budgeter({ id: "s_empty_retry" }, msgsEmptyRetry);
    const outIds = outEmpty.map((m) => m.id);
    assert.ok(!outIds.includes("e_oa") && !outIds.includes("e_ot"), "old consumed wave dropped");
    assert.ok(outIds.includes("e_ua") && outIds.includes("e_ut"), "unseen wave preserved despite empty assistant before [recovery]");
    assert.ok(outIds.includes("e_rec"), "trailing [recovery] before compact-summary remains pinned");
    assert.ok(outIds.includes("e_sum"), "trailing compact-summary remains pinned");

    // Truncated assistant reply right before [recovery] Output was truncated...
    const truncAsst = makeMsg("t_partial", 4, "assistant", [{ type: "text", text: "TRUNCATED_PARTIAL_REPLY ".repeat(120) }]);
    const truncRec = makeMsg("t_rec", 5, "system", [{ type: "text", text: "[recovery] Output was truncated. Continue the reply from the last sentence; do not restart." }]);
    const outTrunc = budgeter({ id: "s_trunc" }, [u0, oldA, oldT, truncAsst, truncRec]);
    const truncIds = outTrunc.map((m) => m.id);
    assert.ok(!truncIds.includes("e_oa") && !truncIds.includes("e_ot"), "old wave dropped before truncated reply");
    assert.ok(truncIds.includes("t_partial") && truncIds.includes("t_rec"), "truncated assistant reply + [recovery] both preserved");
  }
}
console.log("PASS: createCjkFoldBudgeter");

// =========================================================================
// 7. createKernelAutoCompactor: Tier 2 WAL (82% normal + force: true + fallback)
// =========================================================================
console.log("--- 7. createKernelAutoCompactor ---");
{
  function buildWalSession(numWaves = 5) {
    const { store, surface } = createDefaultMemoryStore({ agent: DEFAULT_EMBED_AGENT });
    const session = surface.createSession({
      title: "auto-compact-test",
      mode: "chat",
      agentId: DEFAULT_EMBED_AGENT.id,
      metadata: { chromeSessionId: "chrome_ac_1" },
    });
    store.appendMessage(session.id, "user", [
      { type: "text", text: "帮我找到之前访问过的分享 coding agent traces 的开源组织页面" },
    ]);
    for (let w = 1; w <= numWaves; w += 1) {
      const cid = `call_w${w}`;
      store.appendMessage(session.id, "assistant", [
        { type: "text", text: `第 ${w} 轮检索` },
        { type: "tool_call", toolCallId: cid, name: "search_history", input: { query: `kw_${w}` } },
      ]);
      const payload =
        w === 1
          ? formatToolArchivePreview(
              { handle: "art_wal_keep_001", sourceTool: "search_history", totalPages: 2, totalChars: 8800 },
              makeHistoryJson(`kw_${w}`, 8, 120),
              700,
            )
          : makeHistoryJson(`kw_${w}`, 6, 120);
      store.appendMessage(session.id, "tool", [
        { type: "tool_result", toolCallId: cid, name: "search_history", ok: true, content: payload },
      ]);
    }
    return { store, session };
  }

  // 7a. Below 82% threshold -> no-op
  {
    const { store, session } = buildWalSession(5);
    const totalTokens = estimateSessionMessagesTokens(store.foldMessages(session.id));
    const autoCompact = createKernelAutoCompactor({
      store,
      sessionId: session.id,
      getHistoryBudgetTokens: () => Math.round(totalTokens / 0.50), // 50% < 82%
    });
    const res = await autoCompact({ session }, {});
    assert.strictEqual(res.compacted, false, "no-op below 82%");
    assert.strictEqual(res.replaced, undefined);
  }

  // 7b. Normal 82% trigger with summarizeFn (and missing-handle guard!)
  {
    const { store, session } = buildWalSession(5);
    const beforeFolded = store.foldMessages(session.id);
    const totalTokens = estimateSessionMessagesTokens(beforeFolded);
    let summarizeCalls = 0;
    const autoCompact = createKernelAutoCompactor({
      store,
      sessionId: session.id,
      getHistoryBudgetTokens: () => Math.round(totalTokens / 0.88), // 88% >= 82%
      summarizeFn: async (replacedMsgs, meta) => {
        summarizeCalls += 1;
        assert.ok(replacedMsgs.length >= 2, "receives replaced messages");
        assert.ok(meta.initialGoal.includes("coding agent traces"), "meta contains initialGoal");
        assert.ok(meta.handles.includes("art_wal_keep_001"), "meta contains active handles");
        // Intentionally omit handle to verify compactor re-attaches active handles!
        return "Summary: searched kw_1..kw_3 and found github org repos.";
      },
    });
    const res = await autoCompact({ session }, {});
    assert.strictEqual(summarizeCalls, 1, "summarizeFn invoked once");
    assert.strictEqual(res.compacted, true, "compacted at >= 82%");
    assert.ok(res.replaced && res.replaced.startSeq >= 2 && res.replaced.endSeq >= res.replaced.startSeq, "valid seq range");

    const afterFolded = store.foldMessages(session.id);
    assert.strictEqual(afterFolded[0].seq, 1, "initial user goal seq=1 preserved intact");
    const summaryNode = afterFolded.find((m) => m.key === "compact-summary");
    assert.ok(summaryNode, "compact-summary node written to WAL");
    assert.strictEqual(summaryNode.role, "user", "compact-summary uses role='user' so codec preserves it");
    const summaryText = summaryNode.parts[0].text;
    assert.ok(summaryText.includes("Summary: searched kw_1..kw_3"), summaryText);
    assert.ok(summaryText.includes("art_wal_keep_001"), "missing art_* handle preserved automatically");

    // Verify recent tail wave (kw_5) stayed intact and survives foldedToChromeHistory!
    assert.ok(
      afterFolded.some((m) => m.parts.some((p) => p.type === "tool_result" && p.content.includes("kw_5"))),
      "recent tail wave intact",
    );
    const chromeHistory = foldedToChromeHistory(afterFolded);
    assert.ok(chromeHistory.some((m) => m.role === "user" && m.content.includes("coding agent traces")), "initial goal in codec output");
    assert.ok(chromeHistory.some((m) => m.role === "user" && m.content.includes("art_wal_keep_001")), "compact-summary survives codec");
  }

  // 7c. Deterministic fallback when summarizeFn throws OR returns ""
  for (const mode of ["empty", "throw"]) {
    const { store, session } = buildWalSession(4);
    const autoCompact = createKernelAutoCompactor({
      store,
      sessionId: session.id,
      getHistoryBudgetTokens: () => 50000, // under 82%, triggered via force: true
      summarizeFn: async () => {
        if (mode === "throw") throw new Error("LLM timeout");
        return "   ";
      },
    });
    const res = await autoCompact({ session }, { force: true });
    assert.strictEqual(res.compacted, true, `force: true succeeded with fallback (${mode})`);
    assert.ok(res.replaced?.startSeq === 2, `started after initial user goal (${mode})`);

    const afterFolded = store.foldMessages(session.id);
    const summaryNode = afterFolded.find((m) => m.key === "compact-summary");
    assert.ok(summaryNode, `compact-summary written on fallback (${mode})`);
    const text = summaryNode.parts[0].text;
    assert.ok(text.includes("[working-memory compact-summary]"), text);
    assert.ok(text.includes("Initial Goal:"), text);
    assert.ok(text.includes('search_history(query="kw_1")'), `tool ledger present: ${text}`);
    assert.ok(text.includes("art_wal_keep_001"), `active handle present: ${text}`);
    assert.ok(text.includes("https://github.com/"), `key URLs preserved: ${text}`);
    // Tail wave kw_4 stays intact
    assert.ok(
      afterFolded.some((m) => m.parts.some((p) => p.type === "tool_result" && p.content.includes("kw_4"))),
      "tail wave preserved under force: true",
    );
  }

  // 7d. Open/unclosed tail wave never causes SurfaceInvariantError
  {
    const { store, session } = buildWalSession(3);
    // Append an open assistant tool_call with NO matching tool_result yet
    store.appendMessage(session.id, "assistant", [
      { type: "tool_call", toolCallId: "open_call", name: "extract_page", input: { tabId: 7 } },
    ]);
    const autoCompact = createKernelAutoCompactor({
      store,
      sessionId: session.id,
      getHistoryBudgetTokens: () => 50000,
    });
    const res = await autoCompact({ session }, { force: true });
    assert.strictEqual(res.compacted, true, "compacts closed prefix cleanly despite open tail wave");
    const afterFolded = store.foldMessages(session.id);
    assert.ok(
      afterFolded.some((m) => m.parts.some((p) => p.type === "tool_call" && p.toolCallId === "open_call")),
      "open tail wave preserved intact",
    );
  }
  // 7e. Multi-pass autoCompact: Pass 1 -> force: true overflow retry preserves tail wave & avoids duplicate summaries
  {
    const { store, session } = buildWalSession(5);
    const totalTokens = estimateSessionMessagesTokens(store.foldMessages(session.id));
    const autoCompact = createKernelAutoCompactor({
      store,
      sessionId: session.id,
      getHistoryBudgetTokens: () => Math.round(totalTokens / 0.88),
    });
    const pass1 = await autoCompact({ session }, {});
    assert.strictEqual(pass1.compacted, true, "Pass 1 compacts oldest waves");
    const pass2 = await autoCompact({ session }, { force: true });
    assert.strictEqual(pass2.compacted, true, "Pass 2 force compacts remaining older waves");
    const afterPass2 = store.foldMessages(session.id);
    const summariesPass2 = afterPass2.filter((m) => m.key === "compact-summary");
    assert.strictEqual(summariesPass2.length, 1, "Pass 2 consolidates into a single compact-summary");
    assert.ok(
      summariesPass2[0].parts[0].text.includes("art_wal_keep_001"),
      "Pass 2 preserves art_* handle from Pass 1",
    );
    assert.ok(
      afterPass2.some((m) => m.parts.some((p) => p.type === "tool_result" && p.content.includes("kw_5"))),
      "Pass 2 force retry still preserves active tail wave kw_5",
    );

    // Append two more waves and run Pass 3 -> must NOT stall on existing compact-summary!
    for (let w = 6; w <= 7; w += 1) {
      const cid = `call_w${w}`;
      store.appendMessage(session.id, "assistant", [
        { type: "tool_call", toolCallId: cid, name: "search_history", input: { query: `kw_${w}` } },
      ]);
      store.appendMessage(session.id, "tool", [
        { type: "tool_result", toolCallId: cid, name: "search_history", ok: true, content: makeHistoryJson(`kw_${w}`, 6, 120) },
      ]);
    }
    const pass3 = await autoCompact({ session }, { force: true });
    assert.strictEqual(pass3.compacted, true, "Pass 3 compacts cleanly without stalling");
    const afterPass3 = store.foldMessages(session.id);
    const summariesPass3 = afterPass3.filter((m) => m.key === "compact-summary");
    assert.strictEqual(summariesPass3.length, 1, "Pass 3 maintains single consolidated compact-summary");
    assert.ok(summariesPass3[0].parts[0].text.includes("art_wal_keep_001"), "Pass 3 still preserves art_* handle");
    assert.ok(
      afterPass3.some((m) => m.parts.some((p) => p.type === "tool_result" && p.content.includes("kw_7"))),
      "Pass 3 keeps latest tail wave kw_7",
    );
  }

  // 7f. 15-wave fallback summary must NOT truncate away Active Artifact Handles
  {
    const { store, surface } = createDefaultMemoryStore({ agent: DEFAULT_EMBED_AGENT });
    const session = surface.createSession({ title: "many-waves", mode: "chat", agentId: DEFAULT_EMBED_AGENT.id });
    store.appendMessage(session.id, "user", [{ type: "text", text: "长时间多轮搜索任务" }]);
    for (let w = 1; w <= 16; w += 1) {
      const cid = `cw_${w}`;
      store.appendMessage(session.id, "assistant", [
        { type: "tool_call", toolCallId: cid, name: "search_history", input: { query: `long_query_keyword_number_${w}` } },
      ]);
      const content =
        w === 15
          ? formatToolArchivePreview(
              { handle: "art_wave15_must_survive", sourceTool: "search_history", totalPages: 3, totalChars: 14000 },
              makeHistoryJson(`w15`, 10, 140),
              800,
            )
          : makeHistoryJson(`w${w}`, 6, 120);
      store.appendMessage(session.id, "tool", [
        { type: "tool_result", toolCallId: cid, name: "search_history", ok: true, content },
      ]);
    }
    const autoCompact = createKernelAutoCompactor({
      store,
      sessionId: session.id,
      getHistoryBudgetTokens: () => 50000,
      summarizeFn: async () => "",
    });
    const res = await autoCompact({ session }, { force: true });
    assert.strictEqual(res.compacted, true, "16-wave force compact succeeded");
    const summaryNode = store.foldMessages(session.id).find((m) => m.key === "compact-summary");
    assert.ok(
      summaryNode.parts[0].text.includes("art_wave15_must_survive"),
      "wave 15 art_* handle preserved in deterministic summary despite 15+ waves",
    );
  }

  // 7g. Multi-turn autoCompact (normal 82% threshold AND force: true):
  //     preserves Turn 1 user A, Turn 2 current user request B, AND unseen tail tool result intact,
  //     includes Current Request in deterministic summary, and avoids duplicating other-region summaries.
  {
    function buildMultiTurnWalSession({ turn1Waves = 1, turn1Pad = 140, turn2ConsumedPad = 120 } = {}) {
      const { store, surface } = createDefaultMemoryStore({ agent: DEFAULT_EMBED_AGENT });
      const session = surface.createSession({
        title: "multi-turn-compact",
        mode: "chat",
        agentId: DEFAULT_EMBED_AGENT.id,
        metadata: { chromeSessionId: "chrome_mt_1" },
      });
      // Turn 1: user A + tool wave(s) + answer A
      store.appendMessage(session.id, "user", [
        { type: "text", text: "第一轮请求 A：检索历史中所有 coding agent 评测项目" },
      ]);
      for (let i = 1; i <= turn1Waves; i += 1) {
        const cid = `mt_t1_c${i}`;
        store.appendMessage(session.id, "assistant", [
          { type: "text", text: `第一轮调用 ${i}` },
          { type: "tool_call", toolCallId: cid, name: "search_history", input: { query: `turn1_q${i}` } },
        ]);
        const payload =
          i === 1
            ? formatToolArchivePreview(
                { handle: "art_mt_turn1_keep", sourceTool: "search_history", totalPages: 2, totalChars: 8400 },
                makeHistoryJson(`turn1_q${i}`, 8, turn1Pad),
                700,
              )
            : makeHistoryJson(`turn1_q${i}`, 6, turn1Pad);
        store.appendMessage(session.id, "tool", [
          { type: "tool_result", toolCallId: cid, name: "search_history", ok: true, content: payload },
        ]);
      }
      store.appendMessage(session.id, "assistant", [
        { type: "text", text: "第一轮完整回复 A：已列出 coding agent 评测仓库清单。" },
      ]);
      // Turn 2: current user request B + consumed tool wave + unseen tail tool wave
      store.appendMessage(session.id, "user", [
        { type: "text", text: "当前追问 B：请重点对比前两个仓库的 benchmark 细节" },
      ]);
      store.appendMessage(session.id, "assistant", [
        { type: "text", text: "第二轮先查第一个仓库" },
        { type: "tool_call", toolCallId: "mt_t2_c1", name: "search_history", input: { query: "turn2_consumed" } },
      ]);
      store.appendMessage(session.id, "tool", [
        {
          type: "tool_result",
          toolCallId: "mt_t2_c1",
          name: "search_history",
          ok: true,
          content: makeHistoryJson("turn2_consumed", 8, turn2ConsumedPad),
        },
      ]);
      store.appendMessage(session.id, "assistant", [
        { type: "text", text: "第二轮读取最新页面" },
        { type: "tool_call", toolCallId: "mt_t2_unseen", name: "extract_page", input: { tabId: 55 } },
      ]);
      store.appendMessage(session.id, "tool", [
        {
          type: "tool_result",
          toolCallId: "mt_t2_unseen",
          name: "extract_page",
          ok: true,
          content: `UNSEEN_MT_TAIL_RESULT ${makeHistoryJson("turn2_unseen", 6, 100)}`,
        },
      ]);
      return { store, session };
    }

    for (const mode of ["normal82", "force"]) {
      const { store, session } = buildMultiTurnWalSession();
      const totalTokens = estimateSessionMessagesTokens(store.foldMessages(session.id));
      const autoCompact = createKernelAutoCompactor({
        store,
        sessionId: session.id,
        getHistoryBudgetTokens: () => (mode === "normal82" ? Math.round(totalTokens / 0.88) : 50000),
      });

      const pass1 = await autoCompact({ session }, mode === "force" ? { force: true } : {});
      assert.strictEqual(pass1.compacted, true, `multi-turn ${mode} pass 1 compacted`);

      const afterPass1 = store.foldMessages(session.id);
      assert.ok(
        afterPass1.some((m) => m.role === "user" && m.key !== "compact-summary" && m.parts[0]?.text?.includes("第一轮请求 A")),
        `multi-turn ${mode} pass 1 preserves Turn 1 user A`,
      );
      assert.ok(
        afterPass1.some((m) => m.role === "user" && m.key !== "compact-summary" && m.parts[0]?.text?.includes("当前追问 B")),
        `multi-turn ${mode} pass 1 preserves Turn 2 current user request B`,
      );
      assert.ok(
        afterPass1.some((m) => m.parts.some((p) => p.type === "tool_result" && p.content.includes("UNSEEN_MT_TAIL_RESULT"))),
        `multi-turn ${mode} pass 1 preserves unseen tail tool result`,
      );
      assert.ok(
        afterPass1.some((m) => m.parts.some((p) => p.type === "tool_call" && p.toolCallId === "mt_t2_unseen")),
        `multi-turn ${mode} pass 1 preserves unseen tail tool_call`,
      );
      const summary1 = afterPass1.find((m) => m.key === "compact-summary");
      assert.ok(summary1, `multi-turn ${mode} pass 1 writes compact-summary`);
      assert.ok(summary1.parts[0].text.includes("Initial Goal: 第一轮请求 A"), `includes Initial Goal (${mode})`);
      assert.ok(summary1.parts[0].text.includes("Current Request: 当前追问 B"), `includes Current Request (${mode})`);

      const chromeHist = foldedToChromeHistory(afterPass1);
      assert.ok(chromeHist.some((m) => m.role === "user" && m.content.includes("第一轮请求 A")), `codec keeps user A (${mode})`);
      assert.ok(chromeHist.some((m) => m.role === "user" && m.content.includes("当前追问 B")), `codec keeps user B (${mode})`);
      assert.ok(
        chromeHist.some((m) => m.role === "tool" && m.content.includes("UNSEEN_MT_TAIL_RESULT")),
        `codec keeps unseen tail tool result (${mode})`,
      );

      // Subsequent force passes compact remaining compactable region, then stop without touching user A, user B, or unseen tail
      const pass2 = await autoCompact({ session }, { force: true });
      assert.strictEqual(pass2.compacted, true, `multi-turn ${mode} pass 2 compacts remaining region`);
      const afterPass2 = store.foldMessages(session.id);
      assert.ok(
        afterPass2.some((m) => m.role === "user" && m.key !== "compact-summary" && m.parts[0]?.text?.includes("第一轮请求 A")),
        `multi-turn ${mode} pass 2 preserves Turn 1 user A`,
      );
      assert.ok(
        afterPass2.some((m) => m.role === "user" && m.key !== "compact-summary" && m.parts[0]?.text?.includes("当前追问 B")),
        `multi-turn ${mode} pass 2 preserves Turn 2 user B`,
      );
      assert.ok(
        afterPass2.some((m) => m.parts.some((p) => p.type === "tool_result" && p.content.includes("UNSEEN_MT_TAIL_RESULT"))),
        `multi-turn ${mode} pass 2 preserves unseen tail tool result`,
      );

      const pass3 = await autoCompact({ session }, { force: true });
      assert.strictEqual(pass3.compacted, false, `multi-turn ${mode} pass 3 refuses to compact unseen tail or user requests`);
    }

    // Other-region compact-summary must NOT be duplicated or hidden when Region 2 wins
    {
      const { store, surface } = createDefaultMemoryStore({ agent: DEFAULT_EMBED_AGENT });
      const session = surface.createSession({ title: "region-summary-isolation", mode: "chat", agentId: DEFAULT_EMBED_AGENT.id });
      store.appendMessage(session.id, "user", [{ type: "text", text: "第一轮任务：查文档" }]);
      store.appendMessage(session.id, "assistant", [
        { type: "tool_call", toolCallId: "r1_c1", name: "search_history", input: { query: "small" } },
      ]);
      store.appendMessage(session.id, "tool", [
        { type: "tool_result", toolCallId: "r1_c1", name: "search_history", ok: true, content: "tiny turn 1 result" },
      ]);
      // Compact Turn 1 first so Region 1 contains a prior compact-summary before Turn 2 starts
      store.appendMessage(session.id, "assistant", [{ type: "text", text: "Turn 1 answer" }]);
      store.appendReplacement(session.id, {
        startSeq: 2,
        endSeq: 3,
        role: "user",
        key: "compact-summary",
        parts: [{ type: "text", text: "[working-memory compact-summary]\nREGION1_UNIQUE_SUMMARY_TOKEN" }],
      });
      // Now Turn 2 arrives with a much larger consumed wave in Region 2
      store.appendMessage(session.id, "user", [{ type: "text", text: "第二轮任务：大体积分析" }]);
      store.appendMessage(session.id, "assistant", [
        { type: "tool_call", toolCallId: "r2_c1", name: "search_history", input: { query: "huge_r2" } },
      ]);
      store.appendMessage(session.id, "tool", [
        { type: "tool_result", toolCallId: "r2_c1", name: "search_history", ok: true, content: makeHistoryJson("huge_r2", 14, 200) },
      ]);
      store.appendMessage(session.id, "assistant", [
        { type: "tool_call", toolCallId: "r2_unseen", name: "extract_page", input: { tabId: 7 } },
      ]);
      store.appendMessage(session.id, "tool", [
        { type: "tool_result", toolCallId: "r2_unseen", name: "extract_page", ok: true, content: "R2_UNSEEN_TAIL_KEEP" },
      ]);

      const autoCompact = createKernelAutoCompactor({
        store,
        sessionId: session.id,
        getHistoryBudgetTokens: () => 50000,
      });
      const res = await autoCompact({ session }, { force: true });
      assert.strictEqual(res.compacted, true, "Region 2 compacted cleanly");
      const after = store.foldMessages(session.id);
      const summaries = after.filter((m) => m.key === "compact-summary");
      assert.strictEqual(summaries.length, 2, "Region 1 summary survives intact alongside Region 2 summary");
      const withRegion1Token = summaries.filter((m) => m.parts[0].text.includes("REGION1_UNIQUE_SUMMARY_TOKEN"));
      assert.strictEqual(
        withRegion1Token.length,
        1,
        "Region 1 surviving compact-summary is NOT duplicated into Region 2 summary",
      );
      assert.ok(after.some((m) => m.parts[0]?.text?.includes("第二轮任务：大体积分析")), "current user request preserved");
      assert.ok(
        after.some((m) => m.parts.some((p) => p.type === "tool_result" && p.content.includes("R2_UNSEEN_TAIL_KEEP"))),
        "Region 2 unseen tail preserved",
      );
    }
  }

  // 7h. Trailing [recovery] system message after unseen tool wave NEVER compacts the unseen tool result
  {
    // Case 1: Single unseen wave followed by trailing [recovery] system nudge -> must NOT compact!
    for (const mode of ["normal82", "force"]) {
      const { store, surface } = createDefaultMemoryStore({ agent: DEFAULT_EMBED_AGENT });
      const session = surface.createSession({ title: `recovery-single-${mode}`, mode: "chat", agentId: DEFAULT_EMBED_AGENT.id });
      store.appendMessage(session.id, "user", [{ type: "text", text: "读取当前页面并回答" }]);
      store.appendMessage(session.id, "assistant", [
        { type: "tool_call", toolCallId: "rec_only_1", name: "extract_page", input: { tabId: 1 } },
      ]);
      store.appendMessage(session.id, "tool", [
        {
          type: "tool_result",
          toolCallId: "rec_only_1",
          name: "extract_page",
          ok: true,
          content: `UNSEEN_BEFORE_RECOVERY_ONLY ${makeHistoryJson("rec_only", 8, 120)}`,
        },
      ]);
      store.appendMessage(session.id, "system", [
        { type: "text", text: "[recovery] Previous reply was empty or filtered. Retry with a concise answer." },
      ]);

      const totalTokens = estimateSessionMessagesTokens(store.foldMessages(session.id));
      const autoCompact = createKernelAutoCompactor({
        store,
        sessionId: session.id,
        getHistoryBudgetTokens: () => (mode === "normal82" ? Math.round(totalTokens / 0.90) : 50000),
      });
      const res = await autoCompact({ session }, mode === "force" ? { force: true } : {});
      assert.strictEqual(res.compacted, false, `single unseen wave + [recovery] must NOT compact (${mode})`);
      const after = store.foldMessages(session.id);
      assert.ok(
        after.some((m) => m.parts.some((p) => p.type === "tool_result" && p.content.includes("UNSEEN_BEFORE_RECOVERY_ONLY"))),
        `unseen tool result preserved (${mode})`,
      );
    }

    // Case 2: Consumed wave 1 + consumed wave 2 + unseen wave 3 + trailing [recovery]
    // Under normal 82% with keepTailWaves=2, [recovery] must NOT count as a kept tail wave:
    // wave 2 and unseen wave 3 both stay intact; under force: true, wave 2 compacts while unseen wave 3 stays intact!
    {
      const { store, surface } = createDefaultMemoryStore({ agent: DEFAULT_EMBED_AGENT });
      const session = surface.createSession({ title: "recovery-3waves", mode: "chat", agentId: DEFAULT_EMBED_AGENT.id });
      store.appendMessage(session.id, "user", [{ type: "text", text: "连续抓取 3 轮页面" }]);
      for (let w = 1; w <= 3; w += 1) {
        const cid = `rw_${w}`;
        store.appendMessage(session.id, "assistant", [
          { type: "tool_call", toolCallId: cid, name: "search_history", input: { query: `rec_w${w}` } },
        ]);
        store.appendMessage(session.id, "tool", [
          {
            type: "tool_result",
            toolCallId: cid,
            name: "search_history",
            ok: true,
            content: `${w === 3 ? "UNSEEN_WAVE3_BEFORE_RECOVERY " : ""}${makeHistoryJson(`rec_w${w}`, 8, 120)}`,
          },
        ]);
      }
      store.appendMessage(session.id, "system", [
        { type: "text", text: "[recovery] Output was truncated. Continue the reply from the last sentence; do not restart." },
      ]);

      const totalTokens = estimateSessionMessagesTokens(store.foldMessages(session.id));
      const autoCompact = createKernelAutoCompactor({
        store,
        sessionId: session.id,
        getHistoryBudgetTokens: () => Math.round(totalTokens / 0.90),
        keepTailWaves: 2,
      });

      const normalRes = await autoCompact({ session }, {});
      assert.strictEqual(normalRes.compacted, true, "compacts wave 1 under normal 82%");
      const afterNormal = store.foldMessages(session.id);
      assert.ok(
        afterNormal.some((m) => m.parts.some((p) => p.type === "tool_result" && p.content.includes("rec_w2"))),
        "trailing [recovery] does not count as kept tail wave: wave 2 stays intact",
      );
      assert.ok(
        afterNormal.some((m) => m.parts.some((p) => p.type === "tool_result" && p.content.includes("UNSEEN_WAVE3_BEFORE_RECOVERY"))),
        "unseen wave 3 stays intact under normal 82%",
      );

      const forceRes = await autoCompact({ session }, { force: true });
      assert.strictEqual(forceRes.compacted, true, "force compacts consumed wave 2");
      const afterForce = store.foldMessages(session.id);
      assert.ok(
        afterForce.some((m) => m.parts.some((p) => p.type === "tool_result" && p.content.includes("UNSEEN_WAVE3_BEFORE_RECOVERY"))),
        "unseen wave 3 stays intact even after force: true",
      );

      const forceAgain = await autoCompact({ session }, { force: true });
      assert.strictEqual(forceAgain.compacted, false, "second force: true refuses to compact unseen wave 3 despite trailing [recovery]");
    }

    // Case 3: Empty/reasoning-only assistant node appended by SDK retry-after-nudge right before [recovery]
    //         must NOT mark the preceding tool result as seen or count as a kept tail wave!
    {
      const { store, surface } = createDefaultMemoryStore({ agent: DEFAULT_EMBED_AGENT });
      const session = surface.createSession({ title: "recovery-empty-assistant", mode: "chat", agentId: DEFAULT_EMBED_AGENT.id });
      store.appendMessage(session.id, "user", [{ type: "text", text: "读取页面并回答" }]);
      store.appendMessage(session.id, "assistant", [
        { type: "tool_call", toolCallId: "ea_c1", name: "extract_page", input: { tabId: 2 } },
      ]);
      store.appendMessage(session.id, "tool", [
        {
          type: "tool_result",
          toolCallId: "ea_c1",
          name: "extract_page",
          ok: true,
          content: `UNSEEN_BEFORE_EMPTY_ASST ${makeHistoryJson("ea1", 8, 120)}`,
        },
      ]);
      store.appendMessage(session.id, "assistant", [{ type: "text", text: "" }]);
      store.appendMessage(session.id, "system", [
        { type: "text", text: "[recovery] Previous reply was empty or filtered. Retry with a concise answer." },
      ]);

      const autoCompact = createKernelAutoCompactor({
        store,
        sessionId: session.id,
        getHistoryBudgetTokens: () => 50000,
      });
      const res = await autoCompact({ session }, { force: true });
      assert.strictEqual(res.compacted, false, "empty assistant + [recovery] after single unseen wave must NOT compact");
      const after = store.foldMessages(session.id);
      assert.ok(
        after.some((m) => m.parts.some((p) => p.type === "tool_result" && p.content.includes("UNSEEN_BEFORE_EMPTY_ASST"))),
        "unseen tool result preserved when followed only by empty assistant + [recovery]",
      );
    }
  }

  // 7i. Tie-break (Region 1 wins on equal tokens), identical prompt omits Current Request,
  //     Region 2 Pass 1 -> Region 1 Pass 2 isolation, steer-split non-stall, and no-user session Pass 2.
  {
    // Equal-token tie-break + same user prompt omits duplicate Current Request
    {
      const { store, surface } = createDefaultMemoryStore({ agent: DEFAULT_EMBED_AGENT });
      const session = surface.createSession({ title: "tie-break-r1", mode: "chat", agentId: DEFAULT_EMBED_AGENT.id });
      const samePrompt = "继续检查相同目标";
      const equalPayload = "EXACT_EQUAL_PAYLOAD_".repeat(60);
      store.appendMessage(session.id, "user", [{ type: "text", text: samePrompt }]);
      store.appendMessage(session.id, "assistant", [
        { type: "tool_call", toolCallId: "tb_c1", name: "search_history", input: { query: "q1" } },
      ]);
      store.appendMessage(session.id, "tool", [
        { type: "tool_result", toolCallId: "tb_c1", name: "search_history", ok: true, content: equalPayload },
      ]);
      store.appendMessage(session.id, "user", [{ type: "text", text: samePrompt }]);
      store.appendMessage(session.id, "assistant", [
        { type: "tool_call", toolCallId: "tb_c2", name: "search_history", input: { query: "q1" } },
      ]);
      store.appendMessage(session.id, "tool", [
        { type: "tool_result", toolCallId: "tb_c2", name: "search_history", ok: true, content: equalPayload },
      ]);
      store.appendMessage(session.id, "assistant", [
        { type: "tool_call", toolCallId: "tb_c3", name: "extract_page", input: { tabId: 1 } },
      ]);
      store.appendMessage(session.id, "tool", [
        { type: "tool_result", toolCallId: "tb_c3", name: "extract_page", ok: true, content: "TAIL_UNSEEN" },
      ]);

      const autoCompact = createKernelAutoCompactor({ store, sessionId: session.id, getHistoryBudgetTokens: () => 50000 });
      const res = await autoCompact({ session }, { force: true });
      assert.strictEqual(res.compacted, true);
      assert.deepStrictEqual(res.replaced, { startSeq: 2, endSeq: 3 }, "tie-break selects Region 1 first");
      const summary = store.foldMessages(session.id).find((m) => m.key === "compact-summary");
      assert.ok(summary.parts[0].text.includes(`Initial Goal: ${samePrompt}`));
      assert.ok(!summary.parts[0].text.includes("Current Request:"), "omits Current Request when identical to Initial Goal");
    }

    // Region 2 wins Pass 1, then Region 1 wins Pass 2 without duplicating or hiding Region 2 summary
    {
      const { store, surface } = createDefaultMemoryStore({ agent: DEFAULT_EMBED_AGENT });
      const session = surface.createSession({ title: "r2-then-r1", mode: "chat", agentId: DEFAULT_EMBED_AGENT.id });
      store.appendMessage(session.id, "user", [{ type: "text", text: "Turn 1 user A" }]);
      store.appendMessage(session.id, "assistant", [
        { type: "tool_call", toolCallId: "o1", name: "search_history", input: { query: "t1_small" } },
      ]);
      store.appendMessage(session.id, "tool", [
        { type: "tool_result", toolCallId: "o1", name: "search_history", ok: true, content: "TURN1_SMALL_FACT https://t1.example/" },
      ]);
      store.appendMessage(session.id, "assistant", [{ type: "text", text: "Turn 1 done." }]);
      store.appendMessage(session.id, "user", [{ type: "text", text: "Turn 2 user B" }]);
      store.appendMessage(session.id, "assistant", [
        { type: "tool_call", toolCallId: "o2", name: "search_history", input: { query: "t2_huge" } },
      ]);
      store.appendMessage(session.id, "tool", [
        { type: "tool_result", toolCallId: "o2", name: "search_history", ok: true, content: `TURN2_HUGE_TOKEN ${makeHistoryJson("t2_huge", 12, 180)}` },
      ]);
      store.appendMessage(session.id, "assistant", [
        { type: "tool_call", toolCallId: "o3", name: "extract_page", input: { tabId: 9 } },
      ]);
      store.appendMessage(session.id, "tool", [
        { type: "tool_result", toolCallId: "o3", name: "extract_page", ok: true, content: "T2_UNSEEN_KEEP" },
      ]);

      const autoCompact = createKernelAutoCompactor({ store, sessionId: session.id, getHistoryBudgetTokens: () => 50000 });
      const p1 = await autoCompact({ session }, { force: true });
      assert.strictEqual(p1.compacted, true);
      assert.deepStrictEqual(p1.replaced, { startSeq: 6, endSeq: 7 }, "Pass 1 picks larger Region 2");

      const p2 = await autoCompact({ session }, { force: true });
      assert.strictEqual(p2.compacted, true);
      assert.deepStrictEqual(p2.replaced, { startSeq: 2, endSeq: 4 }, "Pass 2 picks remaining Region 1");
      const afterP2 = store.foldMessages(session.id);
      const sums = afterP2.filter((m) => m.key === "compact-summary");
      assert.strictEqual(sums.length, 2, "both Region 2 and Region 1 summaries survive intact");
      assert.strictEqual(
        sums.filter((m) => m.parts[0].text.includes("t2_huge")).length,
        1,
        "Region 2 summary is NOT duplicated into Region 1 summary",
      );
      assert.ok(afterP2.some((m) => m.parts.some((p) => p.type === "tool_result" && p.content.includes("T2_UNSEEN_KEEP"))));
    }

    // Store lacking hideRange must NOT call hideByKey when otherRegionSummaries exist
    {
      const { store, surface } = createDefaultMemoryStore({ agent: DEFAULT_EMBED_AGENT });
      const session = surface.createSession({ title: "no-hiderange-guard", mode: "chat", agentId: DEFAULT_EMBED_AGENT.id });
      store.appendMessage(session.id, "user", [{ type: "text", text: "Goal A" }]);
      store.appendMessage(session.id, "assistant", [{ type: "text", text: "Ans A" }]);
      store.appendReplacement(session.id, {
        startSeq: 2,
        endSeq: 2,
        role: "user",
        key: "compact-summary",
        parts: [{ type: "text", text: "[working-memory compact-summary]\nOTHER_REGION_SUMMARY_MUST_SURVIVE" }],
      });
      store.appendMessage(session.id, "user", [{ type: "text", text: "Goal B" }]);
      store.appendMessage(session.id, "assistant", [
        { type: "tool_call", toolCallId: "nh_1", name: "search_history", input: { query: "b1" } },
      ]);
      store.appendMessage(session.id, "tool", [
        { type: "tool_result", toolCallId: "nh_1", name: "search_history", ok: true, content: makeHistoryJson("b1", 10, 160) },
      ]);
      store.appendMessage(session.id, "assistant", [
        { type: "tool_call", toolCallId: "nh_2", name: "extract_page", input: { tabId: 2 } },
      ]);
      store.appendMessage(session.id, "tool", [
        { type: "tool_result", toolCallId: "nh_2", name: "extract_page", ok: true, content: "NH_UNSEEN" },
      ]);
      // Add an outside summary inside Region 2 as well
      store.appendMessage(session.id, "user", [{ type: "text", text: "[working-memory compact-summary]\nSAME_REGION_OLD" }], {
        key: "compact-summary",
      });

      let hideByKeyCalled = 0;
      const storeWithoutHideRange = {
        getSession: (id) => store.getSession(id),
        foldMessages: (id) => store.foldMessages(id),
        appendReplacement: (id, input) => store.appendReplacement(id, input),
        hideByKey: (id, key) => {
          hideByKeyCalled += 1;
          return store.hideByKey(id, key);
        },
      };
      const autoCompact = createKernelAutoCompactor({
        store: storeWithoutHideRange,
        sessionId: session.id,
        getHistoryBudgetTokens: () => 50000,
      });
      const res = await autoCompact({ session }, { force: true });
      assert.strictEqual(res.compacted, true);
      assert.strictEqual(hideByKeyCalled, 0, "must NOT call hideByKey when otherRegionSummaries exist and hideRange is absent");
      assert.ok(
        store.foldMessages(session.id).some((m) => m.parts[0]?.text?.includes("OTHER_REGION_SUMMARY_MUST_SURVIVE")),
        "other-region summary remains intact",
      );
    }

    // Steer-split orphan tool_result at start of Region 2 must NOT permanently stall Region 2 compaction
    {
      const { store, surface } = createDefaultMemoryStore({ agent: DEFAULT_EMBED_AGENT });
      const session = surface.createSession({ title: "steer-split-no-stall", mode: "chat", agentId: DEFAULT_EMBED_AGENT.id });
      store.appendMessage(session.id, "user", [{ type: "text", text: "Initial task" }]);
      store.appendMessage(session.id, "assistant", [
        { type: "tool_call", toolCallId: "steered_call", name: "search_history", input: { query: "old" } },
      ]);
      // Steer user message splits tool_call (seq 2) and its skipped tool_result (seq 4)
      store.appendMessage(session.id, "user", [{ type: "text", text: "Steer: switch to topic X" }]);
      store.appendMessage(session.id, "tool", [
        { type: "tool_result", toolCallId: "steered_call", name: "search_history", ok: false, content: "[skipped_due_to_steer]" },
      ]);
      // Subsequent closed waves in Region 2
      store.appendMessage(session.id, "assistant", [
        { type: "tool_call", toolCallId: "post_steer_1", name: "search_history", input: { query: "topic_x_1" } },
      ]);
      store.appendMessage(session.id, "tool", [
        { type: "tool_result", toolCallId: "post_steer_1", name: "search_history", ok: true, content: makeHistoryJson("topic_x_1", 10, 160) },
      ]);
      store.appendMessage(session.id, "assistant", [
        { type: "tool_call", toolCallId: "post_steer_2", name: "extract_page", input: { tabId: 4 } },
      ]);
      store.appendMessage(session.id, "tool", [
        { type: "tool_result", toolCallId: "post_steer_2", name: "extract_page", ok: true, content: "POST_STEER_UNSEEN" },
      ]);

      const autoCompact = createKernelAutoCompactor({ store, sessionId: session.id, getHistoryBudgetTokens: () => 50000 });
      const res = await autoCompact({ session }, { force: true });
      assert.strictEqual(res.compacted, true, "skips orphan steered tool_result and compacts subsequent closed wave");
      assert.deepStrictEqual(res.replaced, { startSeq: 5, endSeq: 6 });
      assert.ok(
        store.foldMessages(session.id).some((m) => m.parts.some((p) => p.type === "tool_result" && p.content.includes("POST_STEER_UNSEEN"))),
      );
    }

    // System-only session (no real user message) must NOT stall on Pass 2 due to compact-summary fallback
    {
      const { store, surface } = createDefaultMemoryStore({ agent: DEFAULT_EMBED_AGENT });
      const session = surface.createSession({ title: "no-user-multipass", mode: "chat", agentId: DEFAULT_EMBED_AGENT.id });
      store.appendMessage(session.id, "system", [{ type: "text", text: "System prompt only" }]);
      for (let w = 1; w <= 4; w += 1) {
        store.appendMessage(session.id, "assistant", [
          { type: "tool_call", toolCallId: `nu_${w}`, name: "search_history", input: { query: `nu_${w}` } },
        ]);
        store.appendMessage(session.id, "tool", [
          { type: "tool_result", toolCallId: `nu_${w}`, name: "search_history", ok: true, content: makeHistoryJson(`nu_${w}`, 6, 120) },
        ]);
      }
      const totalTokens = estimateSessionMessagesTokens(store.foldMessages(session.id));
      const autoCompact = createKernelAutoCompactor({
        store,
        sessionId: session.id,
        getHistoryBudgetTokens: () => Math.round(totalTokens / 0.88),
      });
      const p1 = await autoCompact({ session }, {});
      assert.strictEqual(p1.compacted, true, "system-only Pass 1 compacts");
      const p2 = await autoCompact({ session }, { force: true });
      assert.strictEqual(p2.compacted, true, "system-only Pass 2 does NOT stall on trailing compact-summary");
      const after = store.foldMessages(session.id);
      assert.strictEqual(after.filter((m) => m.key === "compact-summary").length, 1, "single consolidated summary");
      assert.ok(after.some((m) => m.parts.some((p) => p.type === "tool_result" && p.content.includes("nu_4"))));
    }
  }
}
console.log("PASS: createKernelAutoCompactor");

// =========================================================================
// 8. context.js formatToolResultStub & legacy microCompactMessages
// =========================================================================
console.log("--- 8. context.js formatToolResultStub ---");
{
  // Backward compatible 2-arg call
  const legacyStub = formatToolResultStub("extract_page", "art_s1_test");
  assert.strictEqual(
    legacyStub,
    "[previous: used extract_page — output dropped from context] ref=art_s1_test",
  );

  // 3-arg call preserves first concise line & extracts handle automatically
  const compactHistory =
    "history days=7 returned=10 cap=20 truncated=false art_ctx_keep_99\n12-12 14:25 v1 Charm Hyper https://hyper.charm.land/";
  const richStub = formatToolResultStub("search_history", null, compactHistory);
  assert.ok(richStub.includes("ref=art_ctx_keep_99"), richStub);
  assert.ok(richStub.includes("history days=7 returned=10"), richStub);
  assert.strictEqual(extractHandle(richStub), "art_ctx_keep_99");

  // microCompactMessages preserves first line & does not double-stub
  const history = [
    { role: "user", content: "找历史" },
    { role: "assistant", content: "", tool_calls: [{ id: "c1", type: "function", function: { name: "search_history", arguments: '{"query":"agent"}' } }] },
    { role: "tool", tool_call_id: "c1", content: compactHistory },
    { role: "assistant", content: "继续" },
    { role: "assistant", content: "", tool_calls: [{ id: "c2", type: "function", function: { name: "search_history", arguments: '{"query":"b"}' } }] },
    { role: "tool", tool_call_id: "c2", content: "second result" },
    { role: "assistant", content: "", tool_calls: [{ id: "c3", type: "function", function: { name: "search_history", arguments: '{"query":"c"}' } }] },
    { role: "tool", tool_call_id: "c3", content: "third result" },
    { role: "assistant", content: "done" },
  ];
  const compactedOnce = microCompactMessages(history, { keepRecent: 2 });
  assert.ok(compactedOnce[2].content.includes("ref=art_ctx_keep_99"), compactedOnce[2].content);
  assert.ok(compactedOnce[2].content.includes("days=7"), compactedOnce[2].content);
  const compactedTwice = microCompactMessages(compactedOnce, { keepRecent: 2 });
  assert.strictEqual(compactedTwice[2].content, compactedOnce[2].content, "does not double-stub");

  // Archived preview wrapping <untrusted_page> must not leak raw <untrusted_page> tag
  const untrustedArchivePreview = formatToolArchivePreview(
    { handle: "art_ctx_wrap_7", sourceTool: "search_history", totalPages: 2, totalChars: 8000 },
    '<untrusted_page source="search_history">\nhistory days=7 returned=10\n12-12 14:25 v1 Charm Hyper https://hyper.charm.land/\n</untrusted_page>',
    300,
  );
  const archiveStub = formatToolResultStub("search_history", "art_ctx_wrap_7", untrustedArchivePreview);
  assert.ok(!archiveStub.includes("<untrusted_page"), `no leaked untrusted tag: ${archiveStub}`);
  assert.ok(archiveStub.includes("history days=7 returned=10"), `captures real first content line: ${archiveStub}`);
  assert.ok(archiveStub.includes("ref=art_ctx_wrap_7"), archiveStub);

  // compressMessages Stage 1 -> Stage 2 must NOT double-stub
  const bigHist = [
    { role: "user", content: "测试两阶段压缩" },
    { role: "assistant", content: "", tool_calls: [{ id: "k1", type: "function", function: { name: "search_tool_artifact", arguments: "{}" } }] },
    { role: "tool", tool_call_id: "k1", content: `history days=30 returned=20 art_stage_no_dup ${"x".repeat(600)}` },
    { role: "assistant", content: "step 1" },
    { role: "assistant", content: "", tool_calls: [{ id: "k2", type: "function", function: { name: "search_history", arguments: "{}" } }] },
    { role: "tool", tool_call_id: "k2", content: `result 2 ${"y".repeat(600)}` },
    { role: "assistant", content: "", tool_calls: [{ id: "k3", type: "function", function: { name: "search_history", arguments: "{}" } }] },
    { role: "tool", tool_call_id: "k3", content: `result 3 ${"z".repeat(600)}` },
    { role: "assistant", content: "done" },
  ];
  const compressed = compressMessages(bigHist, 500, 2);
  const k1Content = compressed.messages.find((m) => m.tool_call_id === "k1").content;
  const occurrences = k1Content.split("output dropped from context").length - 1;
  assert.strictEqual(occurrences, 1, `Stage 2 must not double-stub Stage 1 stub: ${k1Content}`);
}
console.log("PASS: context.js formatToolResultStub");

clearAllMemoryArtifacts();
console.log("ALL VIEW COMPACTOR TESTS PASSED!");
