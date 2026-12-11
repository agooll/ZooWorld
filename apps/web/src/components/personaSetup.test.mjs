import test from "node:test";
import assert from "node:assert/strict";
import { PERSONA_PRESETS, parseSlashSetupCommand, synthesizePersonaPrompt } from "./personaSetup.ts";
import { isValidBotName } from "../../../../packages/protocol/src/index.ts";

test("parseSlashSetupCommand 识别 /setup 命令并拒绝普通消息", () => {
  assert.deepEqual(parseSlashSetupCommand("/setup"), { matched: true });
  assert.deepEqual(parseSlashSetupCommand("  /SETUP  代码安全评审  "), { matched: true, seed: "代码安全评审" });
  assert.deepEqual(parseSlashSetupCommand("帮我查 /setup 的用法"), { matched: false });
});

test("synthesizePersonaPrompt 结合定位、风格与边界生成结构化 systemPrompt", () => {
  const res = synthesizePersonaPrompt({
    targetBotId: "",
    name: "安全审校官",
    avatar: "🔍",
    focus: "专注权限边界检查与注入风险审计，输出清晰可核验的结论",
    tone: "rigorous",
    boundaryIds: ["verify-facts", "room-stay-in-lane"],
    customBan: "不要私自推送代码\n不要跳过测试",
  });
  assert.ok(res.roleDescription.length <= 80);
  assert.match(res.instructions, /## 角色定位/);
  assert.match(res.instructions, /安全审校官/);
  assert.match(res.instructions, /## 表达风格/);
  assert.match(res.instructions, /未实际读取/);
  assert.match(res.instructions, /严禁：不要私自推送代码/);
  assert.match(res.instructions, /严禁：不要跳过测试/);
});

test("PERSONA_PRESETS 包含 Zoo World Q 版动物头像阵容且命名合法", () => {
  assert.ok(PERSONA_PRESETS.length >= 10);
  const names = new Set();
  for (const preset of PERSONA_PRESETS) {
    assert.equal(isValidBotName(preset.name), true, `${preset.name} 应符合机器人命名规范`);
    assert.ok(preset.roleTitle.length > 0);
    assert.match(preset.avatar, /^zoo:[a-z]+$/);
    assert.equal(names.has(preset.name), false);
    names.add(preset.name);
  }
  assert.equal(names.has("Vega"), true);
  const emptyNamePrompt = synthesizePersonaPrompt({
    targetBotId: "",
    name: "",
    avatar: "zoo:owl",
    focus: "协助拆解架构方案",
    tone: "structured",
    boundaryIds: [],
    customBan: "",
  });
  assert.match(emptyNamePrompt.instructions, /Zoo World 专员/);
});
