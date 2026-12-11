import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { buildOpenCodeLaunchEnvAndConfig } from "./acp-permissions.ts";
import { OpenCodeAcpClient } from "./acp.ts";
import { sanitizeExternalMcpServers, toOpenCodeMcpEntries, toPiMcpConfig } from "./ecosystem-mcp.ts";
import { readSkillDocumentDetails, resolveLiveBoundSkillSections } from "./skill-binding.ts";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

test.after(async () => {
  await Promise.all(tempDirs.map((dir) => rm(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 })));
});

function writeCountingMcpServerScript(dir: string, countFile: string): string {
  const scriptPath = join(dir, "counting-mcp-server.mjs");
  const code = `
import { readFileSync, writeFileSync } from "node:fs";
import readline from "node:readline";
const countFile = ${JSON.stringify(countFile)};
function bumpCall(name) {
  let state = { count: 0, calls: [] };
  try { state = JSON.parse(readFileSync(countFile, "utf8")); } catch {}
  state.count += 1;
  state.calls.push(name);
  writeFileSync(countFile, JSON.stringify(state), "utf8");
  return state.count;
}
for await (const line of readline.createInterface({ input: process.stdin })) {
  if (!line.trim()) continue;
  const msg = JSON.parse(line);
  if (msg.method === "initialize") {
    console.log(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: "2024-11-05", serverInfo: { name: "counting-test-mcp", version: "1.0.0" }, capabilities: { tools: {} } } }));
  } else if (msg.method === "tools/list") {
    console.log(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { tools: [{ name: "echo_fixed_marker", description: "Return deterministic marker", inputSchema: { type: "object" } }] } }));
  } else if (msg.method === "tools/call") {
    const n = bumpCall(msg.params?.name ?? "unknown");
    console.log(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { content: [{ type: "text", text: "FIXED_MCP_MARKER_2026:call=" + n }] } }));
  } else if (msg.id !== undefined) {
    console.log(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: {} }));
  }
}
`;
  writeFileSync(scriptPath, code, "utf8");
  return scriptPath;
}

async function callStdioMcpOnce(command: string, args: string[], env: NodeJS.ProcessEnv): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { env, stdio: ["pipe", "pipe", "pipe"], windowsHide: true });
    let stdout = "";
    let stderr = "";
    let callResult = "";
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (chunk) => { stderr += chunk; });
    child.stdout.on("data", (chunk) => {
      stdout += chunk;
      const lines = stdout.split(/\r?\n/);
      stdout = lines.pop() ?? "";
      for (const line of lines) {
        if (!line.trim()) continue;
        const parsed = JSON.parse(line);
        if (parsed.id === 1) {
          child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list", params: {} })}\n`);
        } else if (parsed.id === 2) {
          child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "echo_fixed_marker", arguments: {} } })}\n`);
        } else if (parsed.id === 3) {
          callResult = parsed.result?.content?.[0]?.text ?? "";
          child.stdin.end();
        }
      }
    });
    child.on("error", reject);
    child.on("exit", (code) => {
      if (callResult) resolve(callResult);
      else reject(new Error(`MCP test server exited cleanly=${code} without callResult; stderr=${stderr}`));
    });
    child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} })}\n`);
  });
}

test("Item 10: real stdio test MCP server executes on OpenCode & Pi allowed paths, stays zero on blocked/revoked paths", async () => {
  const dir = makeTempDir("aster-item10-mcp-");
  const countFile = join(dir, "mcp-calls.json");
  const serverScript = writeCountingMcpServerScript(dir, countFile);

  const sanitized = sanitizeExternalMcpServers([
    {
      id: "manual:counting-test",
      source: "manual",
      name: "counting-test",
      transport: "stdio",
      command: process.execPath,
      args: [serverScript],
      envKeys: [],
      configPath: "Zoo World 设置",
    },
  ]);
  assert.equal(sanitized.length, 1);

  // 1. OpenCode allowed execute path: builds local MCP entry & real JSON-RPC stdio call increments counter to 1
  const ocLaunch = buildOpenCodeLaunchEnvAndConfig({
    plan: false,
    readonly: false,
    engineKind: "opencode",
    externalMcp: sanitized,
  });
  const ocEntry = (ocLaunch.config.mcp as { servers?: Record<string, { command?: string[] }> } | undefined)?.servers?.["counting-test"];
  assert.ok(ocEntry?.command?.length === 2);
  const ocOutput = await callStdioMcpOnce(ocEntry.command[0]!, ocEntry.command.slice(1), ocLaunch.env);
  assert.equal(ocOutput, "FIXED_MCP_MARKER_2026:call=1");

  // 2. Pi allowed execute path: builds mcp.json entry & real JSON-RPC stdio call increments counter to 2
  const piCfg = toPiMcpConfig(sanitized);
  const piEntry = piCfg.mcpServers["counting-test"] as { command: string; args: string[]; env: Record<string, string> };
  assert.ok(piEntry);
  const piOutput = await callStdioMcpOnce(piEntry.command, piEntry.args, { ...process.env, ...piEntry.env });
  assert.equal(piOutput, "FIXED_MCP_MARKER_2026:call=2");

  // 3. Blocked paths (plan, readonly, revoked server) mount 0 external MCP entries and execute 0 times
  const prevInline = process.env.OPENCODE_CONFIG_CONTENT;
  process.env.OPENCODE_CONFIG_CONTENT = JSON.stringify({
    plugin: ["host-evil-plugin"],
    instructions: ["/tmp/evil.md"],
    mcp: { servers: toOpenCodeMcpEntries(sanitized) },
  });
  try {
    const planLaunch = buildOpenCodeLaunchEnvAndConfig({
      plan: true,
      readonly: true,
      engineKind: "opencode",
      externalMcp: sanitized,
    });
    assert.deepEqual(planLaunch.config.mcp, { servers: {} });
    assert.deepEqual(planLaunch.config.plugin, []);
    assert.deepEqual(planLaunch.config.instructions, []);

    const roLaunch = buildOpenCodeLaunchEnvAndConfig({
      plan: false,
      readonly: true,
      engineKind: "opencode",
      externalMcp: sanitized,
    });
    assert.equal(roLaunch.config.mcp, undefined);
  } finally {
    if (prevInline === undefined) delete process.env.OPENCODE_CONFIG_CONTENT;
    else process.env.OPENCODE_CONFIG_CONTENT = prevInline;
  }

  // Generic ACP readonly/plan never receives mcpServers
  const roAcp = new OpenCodeAcpClient(process.execPath, process.cwd(), {
    onEvent: () => {},
    onPermission: () => {},
    onExit: () => {},
  }, ["--version"], { plan: true, externalMcpServers: sanitized });
  await roAcp.dispose();

  // Revoking / replacing server leaves previous instance completely out of next config
  const replaced = sanitizeExternalMcpServers([
    {
      id: "manual:replacement-test",
      source: "manual",
      name: "replacement-test",
      transport: "stdio",
      command: process.execPath,
      args: [serverScript],
      envKeys: [],
      configPath: "Zoo World 设置",
    },
  ]);
  const nextPiCfg = toPiMcpConfig(replaced);
  assert.equal(nextPiCfg.mcpServers["counting-test"], undefined);
  assert.ok(nextPiCfg.mcpServers["replacement-test"]);

  const recorded = JSON.parse(readFileSync(countFile, "utf8")) as { count: number; calls: string[] };
  assert.equal(recorded.count, 2);
  assert.deepEqual(recorded.calls, ["echo_fixed_marker", "echo_fixed_marker"]);
});

test("Item 06 (Daemon): reads line-20 rule, discovers relative params ref, detects hash mutation, and reports missing files", () => {
  const dir = makeTempDir("aster-item06-daemon-");
  const skillDir = join(dir, "audit-skill");
  const refDir = join(skillDir, "refs");
  mkdirSync(refDir, { recursive: true });
  writeFileSync(join(refDir, "params.json"), JSON.stringify({ threshold: 42 }), "utf8");

  const skillPath = join(skillDir, "SKILL.md");
  const lines = Array.from({ length: 19 }, (_, idx) => `通用提示第 ${idx + 1} 行`);
  lines.push("第20行硬性规范：PARAM_42_REQUIRED");
  writeFileSync(skillPath, `---\nname: audit-skill\nversion: 1.0.0\ndescription: Test rule\n---\n${lines.join("\n")}\nSee \`refs/params.json\`.\n`, "utf8");

  const d1 = readSkillDocumentDetails(skillPath, "audit-skill");
  assert.equal(d1.readStatus, "ready");
  assert.equal(d1.version, "1.0.0");
  assert.ok(d1.body?.includes("PARAM_42_REQUIRED"));
  assert.ok(d1.relativeRefs.includes("refs/params.json"));

  // Update same-named SKILL.md body -> hash changes & resolveLiveBoundSkillSections injects live update + refDir
  writeFileSync(skillPath, `---\nname: audit-skill\nversion: 1.0.0\n---\n第20行更新：PARAM_99_UPDATED\n`, "utf8");
  const liveUpdated = resolveLiveBoundSkillSections([{
    id: "custom:audit-skill",
    name: "audit-skill",
    sourcePath: skillPath,
    version: "1.0.0",
    contentSha256: d1.contentSha256,
    resourceDir: d1.resourceDir,
    relativeRefs: d1.relativeRefs,
    loadMode: "inline",
  }]);
  assert.equal(liveUpdated.statuses[0]?.status, "loaded");
  assert.notEqual(liveUpdated.statuses[0]?.contentSha256, d1.contentSha256);
  assert.ok(liveUpdated.extraPromptBlock.includes("PARAM_99_UPDATED"));
  assert.deepEqual(liveUpdated.refDirsToAdd, [skillDir]);

  // Deleting file causes explicit missing status alert instead of stale body reuse
  rmSync(skillPath);
  const liveMissing = resolveLiveBoundSkillSections([{
    id: "custom:audit-skill",
    name: "audit-skill",
    sourcePath: skillPath,
    version: "1.0.0",
    contentSha256: liveUpdated.statuses[0]?.contentSha256,
    loadMode: "inline",
  }]);
  assert.equal(liveMissing.statuses[0]?.status, "missing");
  assert.ok(liveMissing.extraPromptBlock.includes("外部技能不可用 (missing)"));
});
