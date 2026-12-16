import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import assert from "node:assert/strict";
import { discoverLocalEcosystem } from "./ecosystem.ts";
import { listExternalSessions, readExternalSession } from "./ecosystem-sessions.ts";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

test.after(async () => {
  await Promise.all(tempDirs.map((dir) => rm(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 })));
});

test("只读扫描 Claude / Codex / Cursor MCP 与 Skills，并严格剥离秘密值", () => {
  const home = makeTempDir("aster-eco-home-");
  const workspace = makeTempDir("aster-eco-ws-");
  const secretToken = "sk-secret-must-never-leak-12345";

  writeFileSync(join(home, ".claude.json"), JSON.stringify({
    mcpServers: {
      filesystem: {
        command: "npx",
        args: ["-y", "@modelcontextprotocol/server-filesystem", "/work"],
        env: { ANTHROPIC_API_KEY: secretToken, DEBUG: "1" },
      },
    },
  }), "utf8");

  mkdirSync(join(home, ".codex", "skills", "code-audit"), { recursive: true });
  writeFileSync(join(home, ".codex", "config.toml"), `
[mcp_servers.docs]
url = "https://user:pass@docs.example.com/mcp?token=${secretToken}#frag"

[mcp_servers.docs.env]
DOC_TOKEN = "${secretToken}"
`, "utf8");
  writeFileSync(join(home, ".codex", "skills", "code-audit", "SKILL.md"), `---
name: code-audit
description: Audit TypeScript modules safely
---
# Body
`, "utf8");

  mkdirSync(join(home, ".cursor"), { recursive: true });
  writeFileSync(join(home, ".cursor", "mcp.json"), JSON.stringify({
    mcpServers: {
      linear: { command: "linear-mcp" },
    },
  }), "utf8");

  const result = discoverLocalEcosystem({ homeDir: home, workspaceDir: workspace });
  assert.deepEqual(result.sourcesChecked, ["claude", "codex", "cursor"]);
  assert.equal(result.mcpServers.length, 3);
  assert.equal(result.skills.length, 1);

  const serialized = JSON.stringify(result);
  assert.equal(serialized.includes(secretToken), false, "秘密环境变量与查询凭据绝不可出现在扫描结果中");
  assert.equal(serialized.includes("user:pass"), false);

  const claudeSrv = result.mcpServers.find((s) => s.source === "claude");
  assert.deepEqual(claudeSrv?.envKeys, ["ANTHROPIC_API_KEY", "DEBUG"]);
  const codexSrv = result.mcpServers.find((s) => s.source === "codex");
  assert.equal(codexSrv?.url, "https://docs.example.com/mcp");
  assert.deepEqual(codexSrv?.envKeys, ["DOC_TOKEN"]);
  assert.equal(result.skills[0]?.name, "code-audit");
});

test("只读扫描 ~/.gemini/config/skills、~/.config/opencode/skills 与工作区 .agents/.claude 技能目录", () => {
  const home = makeTempDir("aster-eco-ext-home-");
  const workspace = makeTempDir("aster-eco-ext-ws-");

  mkdirSync(join(home, ".gemini", "config", "skills", "archify"), { recursive: true });
  writeFileSync(join(home, ".gemini", "config", "skills", "archify", "SKILL.md"), "---\nname: archify\ndescription: Diagram skill\n---\nDraw clean diagrams.\n", "utf8");

  mkdirSync(join(home, ".config", "opencode", "skills", "fast-ops"), { recursive: true });
  writeFileSync(join(home, ".config", "opencode", "skills", "fast-ops", "SKILL.md"), "---\nname: fast-ops\ndescription: OpenCode fast ops\n---\nBatch searches.\n", "utf8");

  mkdirSync(join(workspace, ".agents", "skills", "repo-review"), { recursive: true });
  writeFileSync(join(workspace, ".agents", "skills", "repo-review", "SKILL.md"), "---\nname: repo-review\ndescription: Repo checklist\n---\nCheck tests.\n", "utf8");

  mkdirSync(join(workspace, ".claude", "skills", "ws-claude"), { recursive: true });
  writeFileSync(join(workspace, ".claude", "skills", "ws-claude", "SKILL.md"), "---\nname: ws-claude\ndescription: Workspace Claude skill\n---\nFollow conventions.\n", "utf8");

  const result = discoverLocalEcosystem({ homeDir: home, workspaceDir: workspace });
  assert.deepEqual(
    result.skills.map((s) => s.name).sort(),
    ["archify", "fast-ops", "repo-review", "ws-claude"],
  );
});

test("只读扫描并读取本机 Cursor state.vscdb 历史对话", () => {
  const fakeAppData = makeTempDir("aster-cursor-appdata-");
  const wsDir = join(fakeAppData, "Cursor", "User", "workspaceStorage", "ws-hash-1");
  mkdirSync(wsDir, { recursive: true });
  writeFileSync(join(wsDir, "workspace.json"), JSON.stringify({ folder: "file:///D:/work/demo" }), "utf8");
  const db = new DatabaseSync(join(wsDir, "state.vscdb"));
  db.exec("CREATE TABLE ItemTable (key TEXT PRIMARY KEY, value BLOB)");
  db.prepare("INSERT INTO ItemTable(key, value) VALUES (?, ?)").run(
    "workbench.panel.aichat.view.aichat.chatdata",
    JSON.stringify({
      tabs: [{
        tabId: "tab-cursor-1",
        chatTitle: "重构 Sidebar 组件",
        bubbles: [
          { type: "user", text: "帮我优化侧边栏排版" },
          { type: "ai", text: "已经按紧凑布局收拢并去掉多余外框。" },
        ],
      }],
    }),
  );
  db.close();

  if (process.platform !== "win32") return;
  const prevAppData = process.env.APPDATA;
  process.env.APPDATA = fakeAppData;
  try {
    const sessions = listExternalSessions();
    const cursorSession = sessions.find((s) => s.source === "cursor" && s.title === "重构 Sidebar 组件");
    assert.ok(cursorSession, "应扫描到 Cursor workspaceStorage 对话");
    assert.equal(cursorSession.messageCount, 2);
    assert.match(cursorSession.cwd ?? "", /work[\\/]demo/);

    const detail = readExternalSession("cursor", cursorSession.filePath);
    assert.equal(detail.ok, true);
    assert.equal(detail.source, "cursor");
    assert.equal(detail.messages?.length, 2);
    assert.equal(detail.messages?.[0]?.role, "user");
    assert.equal(detail.messages?.[1]?.role, "assistant");
  } finally {
    if (prevAppData === undefined) delete process.env.APPDATA;
    else process.env.APPDATA = prevAppData;
  }
});
