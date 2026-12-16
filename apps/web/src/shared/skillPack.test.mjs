import assert from "node:assert/strict";
import test from "node:test";
import JSZip from "jszip";
import { BUILT_IN_SKILLS } from "../../../../packages/protocol/src/index.ts";
import {
  exportSkillsAsJson,
  mergeImportedSkills,
  parseSkillMarkdown,
  parseSkillPackFiles,
} from "./skillPack.ts";

test("parseSkillMarkdown extracts YAML frontmatter, folder fallback name, and summary line", () => {
  const parsed = parseSkillMarkdown(
    `---
name: api-security-audit
description: "Check auth and input boundaries on every endpoint"
version: 1.2.0
---
# API Security Audit
Always inspect route middleware before modifying handlers.
`,
    "my-pack/api-security/SKILL.md",
  );
  assert.ok(parsed);
  assert.equal(parsed.name, "api-security-audit");
  assert.equal(parsed.description, "Check auth and input boundaries on every endpoint");
  assert.equal(parsed.version, "1.2.0");
  assert.match(parsed.instructions, /Always inspect route middleware/);

  const noFrontmatter = parseSkillMarkdown(
    `# Checklist\nVerify database migrations are reversible before merge.\n`,
    "skills-suite/db-migration/SKILL.md",
  );
  assert.ok(noFrontmatter);
  assert.equal(noFrontmatter.name, "db-migration");
  assert.equal(noFrontmatter.description, "Verify database migrations are reversible before merge.");
});

test("parseSkillPackFiles unpacks a real ZIP skill suite, skips auxiliary docs and node_modules, and parses JSON packs", async () => {
  const zip = new JSZip();
  zip.file("team-skills/README.md", "# Repo README should be ignored when SKILL.md exists");
  zip.file("team-skills/node_modules/foo/SKILL.md", "---\nname: ignored\n---\nignored");
  zip.file(
    "team-skills/perf-tuning/SKILL.md",
    "---\nname: 性能调优手册\ndescription: 定位慢查询与重渲染\n---\n先量化耗时，再做最小改动。",
  );
  zip.file(
    "team-skills/release-check/SKILL.md",
    "---\nname: 发布前核查\ndescription: 检查回滚脚本与监控告警\n---\n核对变更范围、回滚命令与灰度观察窗口。",
  );
  zip.file(
    "team-skills/extra.json",
    JSON.stringify({
      skills: [
        { name: "周报模板", description: "固定结构输出周报", instructions: "结论 -> 进展 -> 风险 -> 下周计划", enabled: true },
      ],
    }),
  );
  const zipBytes = await zip.generateAsync({ type: "uint8array" });

  const parsed = await parseSkillPackFiles([{ path: "team-skills.zip", bytes: zipBytes }]);
  assert.deepEqual(
    parsed.items.map((item) => item.name).sort(),
    ["周报模板", "发布前核查", "性能调优手册"].sort(),
  );
  assert.equal(parsed.items.some((i) => i.name === "ignored"), false);
});

test("mergeImportedSkills protects builtin skills, supports overwrite toggle, respects maxTotal cap, and round-trips JSON export", async () => {
  const base = [
    ...BUILT_IN_SKILLS.map((s) => ({ ...s })),
    {
      id: "custom:old-1",
      name: "周报模板",
      description: "旧版本",
      instructions: "旧指令",
      source: "custom",
      enabled: true,
    },
  ];

  const candidates = [
    { key: "1", name: "全栈实现与重构", instructions: "尝试覆盖内置技能", sourcePath: "a.md" },
    { key: "2", name: "周报模板", description: "新版本", instructions: "新指令", sourcePath: "b.md" },
    { key: "3", name: "接口契约检查", description: "核对协议字段", instructions: "检查前后端类型定义一致", sourcePath: "c.md" },
  ];

  const merged = mergeImportedSkills(base, candidates, {
    defaultEnabled: false,
    overwriteExisting: true,
    maxTotal: 60,
  });
  assert.equal(merged.addedCount, 1);
  assert.equal(merged.updatedCount, 1);
  assert.equal(merged.skippedCount, 1); // builtin protected
  assert.equal(merged.nextItems.find((s) => s.id === "builtin:fullstack-impl")?.instructions, BUILT_IN_SKILLS[0].instructions);
  assert.equal(merged.nextItems.find((s) => s.name === "周报模板")?.instructions, "新指令");
  assert.equal(merged.nextItems.find((s) => s.name === "接口契约检查")?.enabled, false);

  const exported = exportSkillsAsJson(merged.nextItems);
  const reParsed = await parseSkillPackFiles([{ path: "export.json", text: exported }]);
  assert.deepEqual(reParsed.items.map((i) => i.name).sort(), ["周报模板", "接口契约检查"].sort());
});
