import assert from "node:assert/strict";
import test from "node:test";
import {
  parseConfigBundleMarkdown,
  serializeBotBundleMarkdown,
  serializeTeamBundleMarkdown,
} from "../../../../packages/protocol/src/bundle-md.ts";

test("serializeBotBundleMarkdown and parseConfigBundleMarkdown round-trip bot config with MCPs and permissions", () => {
  const md = serializeBotBundleMarkdown({
    bot: {
      name: "安全审计员",
      avatar: "role:slate",
      roleDescription: "代码安全与越权审查专家",
      model: "opencode-go/deepseek-v4.1-flash",
      instructions: "只读取代码并输出结构化风险清单。\n禁止泄露敏感信息。",
      permissionOverrides: { read_file: "always", write_file: "ask", computer: "never" },
    },
    requiredMcps: ["filesystem", "github", "filesystem"],
  });
  const parsed = parseConfigBundleMarkdown(md);
  assert.equal(parsed.kind, "bot");
  if (parsed.kind !== "bot") return;
  assert.equal(parsed.bot.name, "安全审计员");
  assert.equal(parsed.bot.avatar, "role:slate");
  assert.equal(parsed.bot.roleDescription, "代码安全与越权审查专家");
  assert.deepEqual(parsed.bot.requiredMcps, ["filesystem", "github"]);
  assert.deepEqual(parsed.bot.recommendedPermissions, { read_file: "always", write_file: "ask", computer: "never" });
  assert.match(parsed.bot.instructions, /禁止泄露敏感信息/);
});

test("serializeTeamBundleMarkdown and parseConfigBundleMarkdown round-trip team structure and member prompts", () => {
  const md = serializeTeamBundleMarkdown({
    room: {
      title: "版本发布团队",
      coordinatorBotId: "b-coord",
      members: [
        { botId: "b-coord", name: "统筹", model: "m1", role: "coordinator", toolAccess: "approval", muted: false, joinedAt: 1 },
        { botId: "b-qa", name: "测试员", model: "m2", role: "member", toolAccess: "readonly", muted: true, joinedAt: 2 },
      ],
      settings: {
        routingMode: "smart",
        announcement: "发版前必须完成自动化校验",
        permissionOverrides: { write_file: "ask" },
      },
    },
    bots: [
      { id: "b-coord", name: "统筹", instructions: "协调拆分任务。", model: "m1", avatar: "🏛", roleDescription: "发布统筹" },
      { id: "b-qa", name: "测试员", instructions: "仅运行只读回归测试。", model: "m2", avatar: "🧪", roleDescription: "自动化 QA" },
    ],
    requiredMcps: ["playwright"],
  });
  const parsed = parseConfigBundleMarkdown(md);
  assert.equal(parsed.kind, "team");
  if (parsed.kind !== "team") return;
  assert.equal(parsed.team.title, "版本发布团队");
  assert.equal(parsed.team.coordinatorName, "统筹");
  assert.equal(parsed.team.routingMode, "smart");
  assert.equal(parsed.team.announcement, "发版前必须完成自动化校验");
  assert.deepEqual(parsed.team.requiredMcps, ["playwright"]);
  assert.equal(parsed.team.members.length, 2);
  assert.equal(parsed.team.members[1].muted, true);
  assert.equal(parsed.team.members[1].toolAccess, "readonly");
  assert.equal(parsed.team.members[1].instructions, "仅运行只读回归测试。");
});

test("parseConfigBundleMarkdown rejects secrets and invalid frontmatter", () => {
  assert.throws(
    () => parseConfigBundleMarkdown("---\nkind: aster-bot\nname: Bad\napiKey: secret\n---\nhello"),
    /敏感字段/,
  );
  assert.throws(
    () => parseConfigBundleMarkdown("---\nkind: aster-bot\nname: Leak\n---\nUse sk-abcdefghijklmnop12345678"),
    /密钥/,
  );
  assert.throws(
    () => parseConfigBundleMarkdown("# No Frontmatter"),
    /Frontmatter/,
  );
});
