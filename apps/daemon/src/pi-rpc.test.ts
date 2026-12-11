import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  buildModelsConfig,
  buildPiAllowedTools,
  buildPiMcpFile,
  evaluatePiToolPolicy,
  isPiExternalMcpTool,
  mapPiAssistantDeltaEvent,
} from "./pi-rpc.ts";
import {
  DEFAULT_PI_MAX_RETRIES,
  MAX_OUTPUT_CONTINUATIONS,
  buildPiSettingsJson,
  isRetryablePiError,
  isTruncatedStopReason,
} from "./pi-rpc-config.ts";

test("Pi tool policy: plan/ask deny all tools; readonly denies write/unsafe shell and allows safe reads", async () => {
  const dir = mkdtempSync(join(tmpdir(), "aster-pi-policy-"));
  try {
    const planRead = evaluatePiToolPolicy({
      mode: "plan",
      workspace: dir,
      toolName: "read",
      input: { path: "README.md" },
    });
    assert.equal(planRead.action, "deny");

    const askShell = evaluatePiToolPolicy({
      mode: "ask",
      workspace: dir,
      toolName: "bash",
      input: { command: "git status" },
    });
    assert.equal(askShell.action, "deny");

    mkdirSync(join(dir, "src"));
    writeFileSync(join(dir, "src", "index.ts"), "");
    writeFileSync(join(dir, ".env"), "");
    const roSafeRead = evaluatePiToolPolicy({
      mode: "execute",
      readonly: true,
      workspace: dir,
      toolName: "read",
      input: { path: "src/index.ts" },
    });
    assert.equal(roSafeRead.action, "allow");
    assert.equal(evaluatePiToolPolicy({ readonly: true, workspace: dir, toolName: "read", input: { path: ".env" } }).action, "deny");

    const roSafeShell = evaluatePiToolPolicy({
      mode: "execute",
      readonly: true,
      workspace: dir,
      toolName: "bash",
      input: { command: "git status --short" },
    });
    assert.equal(roSafeShell.action, "allow");

    const roWrite = evaluatePiToolPolicy({
      mode: "execute",
      readonly: true,
      workspace: dir,
      toolName: "edit",
      input: { path: "src/index.ts" },
    });
    assert.equal(roWrite.action, "deny");

    const roUnsafeShell = evaluatePiToolPolicy({
      mode: "execute",
      readonly: true,
      workspace: dir,
      toolName: "bash",
      input: { command: "rm -rf src" },
    });
    assert.equal(roUnsafeShell.action, "deny");

    const execEdit = evaluatePiToolPolicy({
      mode: "execute",
      readonly: false,
      workspace: dir,
      toolName: "edit",
      input: { path: "src/index.ts" },
    });
    assert.equal(execEdit.action, "ask");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("Pi tool policy: external MCP connector tools ask in execute mode and deny in readonly/plan/ask", async () => {
  const dir = mkdtempSync(join(tmpdir(), "aster-pi-mcp-policy-"));
  try {
    assert.equal(isPiExternalMcpTool("mcp__docs__search"), true);
    assert.equal(isPiExternalMcpTool("read_mcp_resource"), true);
    assert.equal(isPiExternalMcpTool("read"), false);

    assert.equal(evaluatePiToolPolicy({ mode: "plan", workspace: dir, toolName: "mcp__docs__search", input: {} }).action, "deny");
    assert.equal(evaluatePiToolPolicy({ mode: "ask", workspace: dir, toolName: "mcp__docs__search", input: {} }).action, "deny");
    assert.equal(evaluatePiToolPolicy({ mode: "execute", readonly: true, workspace: dir, toolName: "mcp__docs__search", input: {} }).action, "deny");

    const decision = evaluatePiToolPolicy({ mode: "execute", readonly: false, workspace: dir, toolName: "mcp__docs__search", input: {} });
    assert.equal(decision.action, "ask");
    if (decision.action === "ask") {
      assert.equal(decision.isConnector, true);
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("Item 04: Pi buildModelsConfig honors explicit contextWindow and conservative default instead of hardcoded 128000", () => {
  const baseProfile = {
    profileId: "p1",
    label: "Test",
    protocol: "openai-compatible" as const,
    baseUrl: "https://api.example.com",
    apiKey: "secret",
    modelId: "m1",
  };
  const explicitCfg = JSON.parse(buildModelsConfig({
    turnId: "t1",
    prompt: "hi",
    cwd: ".",
    sessionKey: "s1",
    profile: { ...baseProfile, contextWindow: 8192, maxOutputTokens: 2048 },
  }));
  assert.equal(explicitCfg.providers["aster-local"].models[0].contextWindow, 8192);
  assert.equal(explicitCfg.providers["aster-local"].models[0].maxTokens, 2048);

  const fallbackCfg = JSON.parse(buildModelsConfig({
    turnId: "t2",
    prompt: "hi",
    cwd: ".",
    sessionKey: "s2",
    profile: baseProfile,
  }));
  assert.equal(fallbackCfg.providers["aster-local"].models[0].contextWindow, 32768);
  assert.notEqual(fallbackCfg.providers["aster-local"].models[0].contextWindow, 128000);
});

test("Pi stream delta mapper drops toolcall_delta raw JSON args and only forwards text_delta/thinking_delta", () => {
  assert.deepEqual(mapPiAssistantDeltaEvent("text_delta", "你好"), { type: "text.delta", delta: "你好" });
  assert.deepEqual(mapPiAssistantDeltaEvent("thinking_delta", "思考中"), { type: "thought.delta", delta: "思考中" });
  assert.equal(mapPiAssistantDeltaEvent("toolcall_delta", '{"path":"D:/Test"}'), null);
  assert.equal(mapPiAssistantDeltaEvent("toolcall_start", '{"command":"ls"}'), null);
  assert.equal(mapPiAssistantDeltaEvent("toolcall_end", "}"), null);
});

test("Pi MCP file marks aster_browser as direct exposure and allowlist permits MCP browser tool", () => {
  const mcp = buildPiMcpFile([], { command: "node", args: ["browser.mjs"], env: { ASTER_MCP_CAP: "abc" } });
  assert.equal(mcp.mcpServers.aster_browser?.exposure, "direct");

  const withBrowserOnly = buildPiAllowedTools({ hasBash: true, hasExternalMcp: false, hasBrowserMcp: true });
  assert.ok(withBrowserOnly.includes("mcp__aster_browser__*"));
  assert.ok(!withBrowserOnly.includes("mcp__*"));

  const withExternal = buildPiAllowedTools({ hasBash: false, hasExternalMcp: true, hasBrowserMcp: true });
  assert.ok(withExternal.includes("mcp__*"));

  const withAsterOnly = buildPiAllowedTools({ hasBash: true, hasExternalMcp: false, hasBrowserMcp: false, hasAsterMcp: true });
  assert.ok(withAsterOnly.includes("mcp__aster__*"));
  assert.ok(!withAsterOnly.includes("mcp__*"));

  const mcpWithAster = buildPiMcpFile(
    [],
    undefined,
    process.env,
    { command: "node", args: ["mcp-server.mjs"], env: { ASTER_MCP_CAP: "xyz", ASTER_MCP_TOOLS: "memory_search,memory_propose" } },
  );
  assert.equal(mcpWithAster.mcpServers.aster?.exposure, "direct");
});

test("Pi retry cap is raised to 20, output defaults to >=16k with vision input support, and /learn allows workspace tools", async () => {
  assert.equal(DEFAULT_PI_MAX_RETRIES, 20);
  assert.equal(MAX_OUTPUT_CONTINUATIONS, 6);
  const settings = JSON.parse(buildPiSettingsJson());
  assert.equal(settings.retry.enabled, true);
  assert.equal(settings.retry.maxRetries, 20);
  assert.equal(settings.retry.provider.maxRetries, 20);

  assert.equal(isTruncatedStopReason("length"), true);
  assert.equal(isTruncatedStopReason("max_tokens"), true);
  assert.equal(isTruncatedStopReason("stop"), false);
  assert.equal(isRetryablePiError("HTTP 429 rate limit"), true);
  assert.equal(isRetryablePiError("upstream timeout"), true);
  assert.equal(isRetryablePiError("401 invalid api key"), false);

  const cfg = JSON.parse(buildModelsConfig({
    turnId: "t-vis",
    prompt: "inspect screenshot",
    cwd: ".",
    sessionKey: "s-vis",
    profile: {
      profileId: "p1",
      label: "Test",
      protocol: "openai-compatible",
      baseUrl: "https://api.example.com",
      apiKey: "secret",
      modelId: "gpt-4o",
      supportsVision: true,
    },
  }));
  const modelCfg = cfg.providers["aster-local"].models[0];
  assert.deepEqual(modelCfg.input, ["text", "image"]);
  assert.ok(modelCfg.maxTokens >= 16_384);

  const dir = mkdtempSync(join(tmpdir(), "aster-pi-learn-"));
  try {
    writeFileSync(join(dir, "NOTES.md"), "ok");
    const learnRead = evaluatePiToolPolicy({ mode: "learn", workspace: dir, toolName: "read", input: { path: "NOTES.md" } });
    assert.notEqual(learnRead.action, "deny");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
