import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import {
  applySlashItem,
  composeSkillPrompt,
  filterSlashItems,
  mentionedSkills,
  parseSlashToken,
  slashItemsFromHubs,
  slashItemsFromSkills,
  userInvokedSkill,
} from "../lib/slash.js";
import { HUB_SIDEPANEL_ONLY_TOOL_NAMES, createHubAgentTools } from "../lib/agent/hub-tools.js";

// ============================================================================
// 1. slash.js hub extension + mixed filtering + backward compatibility
// ============================================================================
{
  const hubs = [
    { id: "opc-os", title: "OPC OS / Zoom", available: true, hint: "默认外部总控" },
    { id: "herdr", title: "Herdr", available: true },
    { id: "orca", title: "Orca", available: false, hint: "离线不应出现在 / 菜单" },
    { id: "agent-home", title: "Agent Home", available: true, aliases: ["ppeng"] },
  ];
  const skills = [
    { id: "find-skills", name: "find-skills", when: "帮用户找现成 skill", body: "去目录里搜" },
    { id: "gstack/browse", name: "browse", when: "浏览网页", body: "打开浏览器" },
  ];

  const hubItems = slashItemsFromHubs(hubs);
  assert.equal(hubItems.length, 3, "offline hub excluded by default");
  assert.deepEqual(
    hubItems.map((i) => ({ kind: i.kind, id: i.id, name: i.name, hint: i.hint })),
    [
      { kind: "hub", id: "opc-os", name: "OPC OS / Zoom", hint: "默认外部总控" },
      { kind: "hub", id: "herdr", name: "Herdr", hint: "交给本机外部 Agent" },
      { kind: "hub", id: "agent-home", name: "Agent Home", hint: "交给本机外部 Agent" },
    ],
  );
  assert.equal(hubItems[1].hub, hubs[1]);
  assert.equal(slashItemsFromHubs(hubs, { includeOffline: true }).length, 4);

  // Mixed filtering on [...hubItems, ...skillItems]
  const mixed = [...hubItems, ...slashItemsFromSkills(skills)];
  assert.equal(filterSlashItems(mixed, "").length, 5);
  assert.equal(filterSlashItems(mixed, "")[0].kind, "hub");
  assert.equal(filterSlashItems(mixed, "herdr")[0].id, "herdr");
  assert.equal(filterSlashItems(mixed, "herdr")[0].kind, "hub");
  assert.equal(filterSlashItems(mixed, "opc")[0].id, "opc-os");
  assert.equal(filterSlashItems(mixed, "ppeng")[0].id, "agent-home", "matches hub alias");
  assert.equal(filterSlashItems(mixed, "browse")[0].id, "gstack/browse");
  assert.equal(filterSlashItems(mixed, "browse")[0].kind, "skill");
  assert.equal(filterSlashItems(mixed, "外部 Agent").every((i) => i.kind === "hub"), true);

  // applySlashItem for kind: "hub" clears /query without inserting "使用 xxx skill"
  const tokStart = parseSlashToken("/herdr", 6);
  const resStart = applySlashItem("/herdr", tokStart, hubItems[1]);
  assert.equal(resStart.text, "");
  assert.equal(resStart.cursor, 0);
  assert.equal(resStart.kind, "hub");
  assert.equal(resStart.hub.id, "herdr");

  const tokWithRest = parseSlashToken("/herdr", 6);
  const resWithRest = applySlashItem("/herdr 修一下测试", tokWithRest, hubItems[1]);
  assert.equal(resWithRest.text, "修一下测试");
  assert.equal(resWithRest.cursor, 0);

  const tokMid = parseSlashToken("请帮我 /her", 8);
  const resMid = applySlashItem("请帮我 /her 看下这个 PR", tokMid, hubItems[1]);
  assert.equal(resMid.text, "请帮我 看下这个 PR");
  assert.equal(resMid.cursor, 4);

  // applySlashItem for kind: "skill" stays 100% unchanged
  const skillTok = parseSlashToken("先看 /br", 6);
  const skillRes = applySlashItem("先看 /br 这页", skillTok, slashItemsFromSkills(skills)[1]);
  assert.equal(skillRes.text, "先看 使用 browse skill 这页");

  // userInvokedSkill MUST NOT treat hub chips / hub slash commands as skills
  assert.equal(userInvokedSkill("/herdr 修一下测试", skills, hubs), false);
  assert.equal(userInvokedSkill("/opc-os 总结进度", skills, hubs), false);
  assert.equal(userInvokedSkill("/orca 看看这个 PR"), false);
  assert.equal(userInvokedSkill("/agent-home 跑单测"), false);
  assert.equal(userInvokedSkill("发给 Herdr 修一下测试", skills, hubs), false);
  assert.equal(userInvokedSkill("使用「Herdr」", null, hubs), false);
  assert.equal(userInvokedSkill("/browse 这页", skills, { hubTarget: { id: "herdr" } }), false, "active hub chip suppresses skill invoke");

  // Real skill invocations still work identically
  assert.equal(userInvokedSkill("/browse 这页", skills, hubs), true);
  assert.equal(userInvokedSkill("使用 browse skill 总结", skills, hubs), true);
  assert.deepEqual(mentionedSkills("使用 browse skill 总结", skills).map((s) => s.id), ["gstack/browse"]);
  assert.ok((await composeSkillPrompt("使用 browse skill", skills)).includes("打开浏览器"));
}

// ============================================================================
// 2. hub-tools.js sidepanel-only LLM tools
// ============================================================================
{
  const sentMessages = [];
  const proposals = [];

  const tools = createHubAgentTools({
    sendHubMessage: async (msg) => {
      sentMessages.push(msg);
      if (msg.type === "pl.hub.status") {
        return {
          ok: true,
          connected: true,
          defaultHub: "opc-os",
          hubs: [
            { id: "opc-os", title: "OPC OS", kind: "hybrid", available: true, secretToken: "plk_should_never_leak" },
            { id: "herdr", title: "Herdr", kind: "session", available: true },
          ],
          onlineTargets: [],
          tasks: [
            {
              pagelensTaskId: "task-fallback-1",
              hubId: "herdr",
              status: "running",
              title: "Fallback task",
              summary: "running tests",
            },
          ],
        };
      }
      if (msg.type === "pl.hub.discover") {
        return {
          ok: true,
          targets: [
            {
              hubId: "herdr",
              targetId: "t-100",
              title: "Claude\u202E Code plk_AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA",
              kind: "terminal",
              status: "running",
              where: "space:main",
              cwd: "/Users/alice/.ssh",
              secret: ["sk", "12345678901234567890"].join("-"),
              meta: { rawEnv: "PRIVATE" },
            },
          ],
        };
      }
      if (msg.type === "pl.hub.taskStatus") {
        if (msg.taskId === "task-known") {
          return {
            ok: true,
            task: {
              pagelensTaskId: "task-known",
              hubId: "orca",
              hubTaskId: "orca-99",
              targetId: "wt-pr-42",
              title: "Review PR #42",
              status: "waiting_input",
              phase: "tests",
              summary: "Found 1 failing test",
              waitingPrompt: "Should I update snapshot? plk_BBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB",
              blocked: { kind: "prompt", msg: "Confirm action\u202E", app: "claude" },
              artifacts: [{ kind: "pr", label: "PR #42", url: "https://github.com/acme/repo/pull/42?token=abc", summary: "diff +10 -2" }],
              token: "plk_secret",
              internalDump: "must not pass through",
              updatedAt: 123456,
            },
          };
        }
        return { ok: false, error: { code: "TARGET_NOT_FOUND", message: "not found" } };
      }
      if (msg.type === "pl.hub.findReference") {
        return {
          ok: true,
          url: msg.url,
          uniqueLinkedLive: true,
          truncated: false,
          matches: [
            {
              hubId: "orca",
              targetId: "wt-42",
              name: "fix-auth",
              worktree: "fix-auth",
              repo: "acme/web",
              status: "running",
              linked: true,
              preselect: true,
              rawSecret: "DO_NOT_EXPOSE",
            },
          ],
        };
      }
      throw new Error(`unexpected message: ${msg.type}`);
    },
    getContext: () => ({
      defaultHub: "herdr",
      page: { url: "https://github.com/acme/web/pull/42?code=secret#files" },
    }),
    onProposal: (p) => proposals.push(p),
    generateId: () => "prop-001",
  });

  // Exact tool names, tabMode: "none", sidepanelOnly: true
  assert.deepEqual(
    tools.map((t) => t.name),
    [...HUB_SIDEPANEL_ONLY_TOOL_NAMES],
  );
  for (const tool of tools) {
    assert.equal(tool.tabMode, "none", `${tool.name} must declare tabMode: "none"`);
    assert.equal(tool.sidepanelOnly, true, `${tool.name} must declare sidepanelOnly: true`);
  }

  const byName = Object.fromEntries(tools.map((t) => [t.name, t]));

  // hub_list_agents: strict whitelist sanitization
  const listed = JSON.parse(await byName.hub_list_agents.execute({}));
  assert.equal(listed.ok, true);
  assert.equal(listed.hubs.length, 2);
  assert.equal("secretToken" in listed.hubs[0], false);
  assert.equal(listed.targets.length, 1);
  assert.deepEqual(Object.keys(listed.targets[0]).sort(), ["hubId", "kind", "status", "targetId", "title", "where"]);
  assert.ok(!listed.targets[0].title.includes("\u202E"), "bidi spoof char stripped");
  assert.ok(!listed.targets[0].title.includes("plk_AAA"), "plk token echo redacted");
  assert.equal("cwd" in listed.targets[0], false);
  assert.equal("secret" in listed.targets[0], false);
  assert.equal("meta" in listed.targets[0], false);

  // hub_get_status: structured sanitized response + fallback lookup
  const statusRes = JSON.parse(await byName.hub_get_status.execute({ taskId: "task-known" }));
  assert.equal(statusRes.ok, true);
  assert.equal(statusRes.status, "waiting_input");
  assert.equal("token" in statusRes, false);
  assert.equal("internalDump" in statusRes, false);
  assert.ok(!statusRes.waitingPrompt.includes("plk_BBB"));
  assert.ok(!statusRes.blocked.msg.includes("\u202E"));
  assert.equal(statusRes.artifacts[0].url, "https://github.com/acme/repo/pull/42");

  const fallbackRes = JSON.parse(await byName.hub_get_status.execute({ taskId: "task-fallback-1" }));
  assert.equal(fallbackRes.ok, true);
  assert.equal(fallbackRes.title, "Fallback task");

  // hub_find_reference: strips query/hash from context page URL + whitelist output
  const refRes = JSON.parse(await byName.hub_find_reference.execute({}));
  assert.equal(refRes.ok, true);
  assert.equal(refRes.url, "https://github.com/acme/web/pull/42");
  const findMsg = sentMessages.find((m) => m.type === "pl.hub.findReference");
  assert.equal(findMsg.url, "https://github.com/acme/web/pull/42", "query/hash stripped before sending");
  assert.equal(refRes.matches[0].preselect, true);
  assert.equal("rawSecret" in refRes.matches[0], false);

  // hub_propose_delegate: non-blocking, NEVER calls sendHubMessage / pl.hub.dispatch, preserves full >400 char task, filters scopes
  const msgCountBefore = sentMessages.length;
  const longTask = "完整重构认证中间件并补充边界测试：".repeat(60); // > 1000 chars
  assert.ok(longTask.length > 800);
  const proposal = await byName.hub_propose_delegate.execute({
    targetId: "wt-42",
    title: "重构认证中间件",
    task: longTask,
    reason: "涉及多文件代码重构和本地单测运行",
    requestedAttachments: ["pageText", "invalid_kind", "screenshot"],
    requestedCallbackScopes: ["tabs:read", "page:read", "cookies", "host:shell", "agent:delegate", "page:act"],
  });

  assert.equal(sentMessages.length, msgCountBefore, "hub_propose_delegate must NEVER auto-dispatch or send hub messages");
  assert.equal(proposal.ok, true);
  assert.equal(proposal.proposalId, "prop-001");
  assert.equal(proposal.status, "proposal");
  assert.equal(proposal.hubId, "herdr", "uses context defaultHub when omitted");
  assert.equal(proposal.targetId, "wt-42");
  assert.equal(proposal.title, "重构认证中间件");
  assert.equal(proposal.task, longTask, "full task text preserved (never truncated to 400 chars)");
  assert.equal(proposal.reason, "涉及多文件代码重构和本地单测运行");
  assert.deepEqual(proposal.requestedAttachments, ["pageText", "screenshot"]);
  assert.deepEqual(proposal.requestedCallbackScopes, ["tabs:read", "page:read", "page:act"]);
  assert.equal(proposals.length, 1);
  assert.deepEqual(proposals[0], proposal);
}

// ============================================================================
// 3. sw.js wiring check
// ============================================================================
{
  const swSource = await readFile(new URL("../sw.js", import.meta.url), "utf8");
  assert.match(swSource, /import\s*\{\s*installHubService\s*\}\s*from\s*"\.\/lib\/hub\/client\.js"/);
  assert.match(swSource, /installAgentGateway\(/);
  assert.match(swSource, /installHubService\(/);
}

console.log("PASS hub_slash_and_tools");
