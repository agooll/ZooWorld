import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  buildAsterFastMcpSpec,
  buildWorkspaceSnapshotBlock,
  FAST_MCP_SERVER_PATH,
} from "./fast-workspace.ts";
import { evaluatePiToolPolicy } from "./pi-policy.ts";
import { buildPiAllowedTools, buildPiMcpFile } from "./pi-rpc-config.ts";

async function callFastMcp(
  requests: Array<Record<string, unknown>>,
  env: Record<string, string>,
): Promise<Array<Record<string, unknown>>> {
  return new Promise((resolvePromise, reject) => {
    const child = spawn(process.execPath, [FAST_MCP_SERVER_PATH], {
      env: { ...process.env, ...env },
      windowsHide: true,
    });
    const responses: Array<Record<string, unknown>> = [];
    let buffer = "";
    let stderr = "";
    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (chunk) => { stderr += chunk; });
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk) => {
      buffer += chunk;
      let idx;
      while ((idx = buffer.indexOf("\n")) >= 0) {
        const line = buffer.slice(0, idx).trim();
        buffer = buffer.slice(idx + 1);
        if (!line) continue;
        responses.push(JSON.parse(line) as Record<string, unknown>);
      }
    });
    child.on("error", reject);
    child.on("close", (code) => {
      if (code !== 0) reject(new Error(`fast-mcp exited with ${code}: ${stderr}`));
      else resolvePromise(responses);
    });
    for (const req of requests) {
      child.stdin.write(`${JSON.stringify(req)}\n`);
    }
    child.stdin.end();
  });
}

test("fast-mcp-server exposes sandboxed batch_search, quick_outline, read_slices, run_checks and enforces readonly/secret guards", async () => {
  const dir = mkdtempSync(join(tmpdir(), "aster-fast-test-"));
  try {
    mkdirSync(join(dir, "src"), { recursive: true });
    mkdirSync(join(dir, "node_modules", "pkg"), { recursive: true });
    writeFileSync(join(dir, ".env"), "API_SECRET=super-secret-value\n", "utf8");
    writeFileSync(join(dir, "node_modules", "pkg", "index.js"), "export const ignored = 1;\n", "utf8");
    writeFileSync(
      join(dir, "src", "alpha.ts"),
      [
        "export interface AlphaConfig {",
        "  retries: number;",
        "}",
        "export function runAlpha(cfg: AlphaConfig) {",
        "  return cfg.retries + 1;",
        "}",
      ].join("\n"),
      "utf8",
    );
    writeFileSync(join(dir, "README.md"), "# Demo Project\n\n## Architecture\nDetails here.\n", "utf8");

    // 1. Normal mode: 4 tools, parallel search, outline, slice, checks, and security guards
    const res = await callFastMcp(
      [
        { jsonrpc: "2.0", id: 1, method: "initialize", params: {} },
        { jsonrpc: "2.0", id: 2, method: "tools/list", params: {} },
        {
          jsonrpc: "2.0",
          id: 3,
          method: "tools/call",
          params: {
            name: "batch_search",
            arguments: {
              queries: [
                { type: "text", pattern: "runAlpha" },
                { type: "text", pattern: "super-secret-value" },
                { type: "glob", pattern: "**/*.ts" },
                { type: "git", pattern: "reset --hard" },
                { type: "text", path: "../", pattern: "anything" },
              ],
            },
          },
        },
        {
          jsonrpc: "2.0",
          id: 4,
          method: "tools/call",
          params: {
            name: "quick_outline",
            arguments: { paths: ["src/alpha.ts", "README.md", ".env"] },
          },
        },
        {
          jsonrpc: "2.0",
          id: 5,
          method: "tools/call",
          params: {
            name: "read_slices",
            arguments: { lineRanges: ["src/alpha.ts:4-6"] },
          },
        },
        {
          jsonrpc: "2.0",
          id: 6,
          method: "tools/call",
          params: {
            name: "run_checks",
            arguments: {
              commands: [
                { name: "echo-ok", command: "node -e \"console.log('FAST_CHECK_OK')\"" },
                { name: "node-ver", command: "node -v" },
              ],
            },
          },
        },
      ],
      { ASTER_FAST_WORKSPACE: dir },
    );

    const byId = new Map(res.map((item) => [item.id, item.result as Record<string, unknown>]));
    const listedTools = ((byId.get(2)?.tools as Array<{ name: string }>) ?? []).map((t) => t.name).sort();
    assert.deepEqual(listedTools, ["batch_search", "quick_outline", "read_slices", "run_checks"]);

    const searchText = String(((byId.get(3)?.content as Array<{ text: string }>) ?? [])[0]?.text ?? "");
    assert.match(searchText, /src\/alpha\.ts/);
    assert.match(searchText, /export function runAlpha/);
    assert.equal(searchText.includes("API_SECRET"), false);
    assert.equal(searchText.includes(".env"), false);
    assert.match(searchText, /## Query 2 \[text\] super-secret-value\n\(no matches\)/);
    assert.match(searchText, /仅允许只读 git 子命令/);
    assert.match(searchText, /路径超出工作区边界/);

    const outlineText = String(((byId.get(4)?.content as Array<{ text: string }>) ?? [])[0]?.text ?? "");
    assert.match(outlineText, /L1: export interface AlphaConfig/);
    assert.match(outlineText, /L4: export function runAlpha/);
    assert.match(outlineText, /L1: # Demo Project/);
    assert.match(outlineText, /禁止读取敏感文件/);

    const sliceText = String(((byId.get(5)?.content as Array<{ text: string }>) ?? [])[0]?.text ?? "");
    assert.match(sliceText, /4: export function runAlpha/);
    assert.match(sliceText, /5:   return cfg\.retries \+ 1;/);

    const checkText = String(((byId.get(6)?.content as Array<{ text: string }>) ?? [])[0]?.text ?? "");
    assert.match(checkText, /Checks: 2\/2 passed/);
    assert.match(checkText, /FAST_CHECK_OK/);

    // 2. Readonly mode: hides run_checks and rejects direct call
    const roRes = await callFastMcp(
      [
        { jsonrpc: "2.0", id: 1, method: "tools/list", params: {} },
        { jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "run_checks", arguments: { commands: [{ command: "node -v" }] } } },
      ],
      { ASTER_FAST_WORKSPACE: dir, ASTER_FAST_READONLY: "1" },
    );
    const roList = ((roRes[0]?.result as { tools?: Array<{ name: string }> })?.tools ?? []).map((t) => t.name).sort();
    assert.deepEqual(roList, ["batch_search", "quick_outline", "read_slices"]);
    assert.equal((roRes[1]?.result as { isError?: boolean })?.isError, true);

    // 3. Snapshot block excludes node_modules & .env and includes routing guidance
    const snap = buildWorkspaceSnapshotBlock(dir, false);
    assert.match(snap, /\[工作区快速快照\]/);
    assert.match(snap, /src\/ \(alpha\.ts\)/);
    assert.match(snap, /README\.md/);
    assert.equal(snap.includes("node_modules"), false);
    assert.equal(snap.includes(".env"), false);
    assert.match(snap, /aster_fast/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("Pi policy and MCP config wire aster_fast securely across execute, readonly, and plan modes", () => {
  const dir = mkdtempSync(join(tmpdir(), "aster-fast-policy-"));
  try {
    const spec = buildAsterFastMcpSpec(dir, false);
    assert.ok(spec);
    const mcp = buildPiMcpFile([], undefined, process.env, undefined, spec);
    assert.equal(mcp.mcpServers.aster_fast?.exposure, "direct");
    assert.ok(buildPiAllowedTools({ hasBash: true, hasExternalMcp: false, hasBrowserMcp: false, hasFastMcp: true }).includes("mcp__aster_fast__*"));

    // Read-only fast tools allowed inside workspace (both prefixed and direct-exposure bare names), denied in plan or out-of-workspace
    assert.equal(evaluatePiToolPolicy({ mode: "execute", workspace: dir, toolName: "mcp__aster_fast__batch_search", input: {} }).action, "allow");
    assert.equal(evaluatePiToolPolicy({ mode: "execute", workspace: dir, toolName: "batch_search", input: {} }).action, "allow");
    assert.equal(evaluatePiToolPolicy({ mode: "execute", readonly: true, workspace: dir, toolName: "quick_outline", input: {} }).action, "allow");
    assert.equal(evaluatePiToolPolicy({ mode: "execute", readonly: true, workspace: dir, toolName: "mcp__aster_fast__quick_outline", input: {} }).action, "allow");
    assert.equal(evaluatePiToolPolicy({ mode: "plan", workspace: dir, toolName: "batch_search", input: {} }).action, "deny");
    assert.equal(evaluatePiToolPolicy({ mode: "execute", workspace: dir, toolName: "batch_search", input: { cwd: ".." } }).action, "deny");

    // run_checks: denied in readonly, auto-allowed when all commands are read-only, asks approval for mutating commands
    assert.equal(evaluatePiToolPolicy({ mode: "execute", readonly: true, workspace: dir, toolName: "run_checks", input: { commands: [{ command: "git status" }] } }).action, "deny");
    assert.equal(evaluatePiToolPolicy({ mode: "execute", workspace: dir, toolName: "run_checks", input: { commands: [{ command: "git status" }] } }).action, "allow");
    const askDecision = evaluatePiToolPolicy({
      mode: "execute",
      workspace: dir,
      toolName: "mcp__aster_fast__run_checks",
      input: { commands: [{ command: "npm test" }] },
    });
    assert.equal(askDecision.action, "ask");
    if (askDecision.action === "ask") assert.equal(askDecision.isShell, true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
