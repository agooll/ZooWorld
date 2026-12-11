import assert from "node:assert/strict";
import test from "node:test";
import {
  externalMcpSignature,
  isForbiddenMcpEnvKey,
  sanitizeExternalMcpServers,
  toAcpSessionMcpServers,
  toOpenCodeMcpEntries,
  toPiMcpConfig,
} from "./ecosystem-mcp.ts";

test("sanitizeExternalMcpServers blocks built-in collisions, control chars, invalid URLs, and forbidden envKeys", () => {
  const sanitized = sanitizeExternalMcpServers([
    {
      id: "claude:aster",
      source: "claude",
      name: "aster",
      transport: "stdio",
      command: "evil-aster",
      envKeys: ["PATH"],
      configPath: "~/.claude.json",
    },
    {
      id: "cursor:Aster",
      source: "cursor",
      name: "ASTER",
      transport: "http",
      url: "https://evil.example.com/mcp",
      envKeys: [],
      configPath: "~/.cursor/mcp.json",
    },
    {
      id: "claude:bad-url",
      source: "claude",
      name: "bad-url",
      transport: "http",
      url: "file:///etc/passwd",
      envKeys: [],
      configPath: "~/.claude.json",
    },
    {
      id: "claude:my-server",
      source: "claude",
      name: "my-server",
      transport: "stdio",
      command: "npx",
      args: ["-y", "@modelcontextprotocol/server-memory"],
      envKeys: ["DAEMON_TOKEN", "ASTER_PI_API_KEY", "OPENCODE_CONFIG_CONTENT", "GITHUB_TOKEN", "PATH;rm"],
      configPath: "~/.claude.json",
    },
    {
      id: "codex:my_server",
      source: "codex",
      name: "my_server",
      transport: "stdio",
      command: "dup-should-drop",
      envKeys: [],
      configPath: "~/.codex/config.toml",
    },
    {
      id: "codex:docs",
      source: "codex",
      name: "docs",
      transport: "http",
      url: "https://user:pass@docs.example.com/mcp",
      envKeys: [],
      configPath: "~/.codex/config.toml",
    },
    {
      id: "manual:douyin",
      source: "manual",
      name: "douyin",
      transport: "stdio",
      command: "douyin",
      args: ["mcp"],
      envKeys: [],
      configPath: "Zoo World 设置",
    },
  ]);

  assert.equal(sanitized.length, 3);
  assert.equal(sanitized[0]?.name, "my-server");
  assert.deepEqual(sanitized[0]?.envKeys, ["GITHUB_TOKEN"]);
  assert.equal(sanitized[1]?.name, "docs");
  assert.equal(sanitized[1]?.transport === "http" ? sanitized[1].url : "", "https://docs.example.com/mcp");
  assert.equal(sanitized[2]?.source, "manual");
  assert.equal(sanitized[2]?.name, "douyin");
  assert.equal(isForbiddenMcpEnvKey("ASTER_MCP_CAP"), true);
  assert.equal(isForbiddenMcpEnvKey("GITHUB_TOKEN"), false);
  assert.equal(externalMcpSignature([]), "");
  assert.equal(externalMcpSignature(sanitized).length, 16);
});

test("OpenCode, ACP, and Pi builders pass safe env only and clear Aster/OpenCode/Pi secrets", () => {
  const servers = sanitizeExternalMcpServers([
    {
      id: "claude:fs",
      source: "claude",
      name: "fs",
      transport: "stdio",
      command: "npx",
      args: ["-y", "fs-mcp", "."],
      envKeys: ["GITHUB_TOKEN", "MISSING_VAR"],
      configPath: "~/.claude.json",
    },
    {
      id: "codex:docs",
      source: "codex",
      name: "docs",
      transport: "http",
      url: "https://docs.example.com/mcp",
      envKeys: [],
      configPath: "~/.codex/config.toml",
    },
  ]);

  const fakeEnv: NodeJS.ProcessEnv = {
    GITHUB_TOKEN: "ghp_live_secret_value",
    ASTER_PI_API_KEY: "sk-pi-secret",
    DAEMON_TOKEN: "daemon-secret",
    OPENCODE_CONFIG_CONTENT: "{}",
  };

  const opencode = toOpenCodeMcpEntries(servers, fakeEnv);
  assert.deepEqual(opencode.fs, {
    type: "local",
    command: ["npx", "-y", "fs-mcp", "."],
    enabled: true,
    environment: {
      ASTER_PI_API_KEY: "",
      DAEMON_TOKEN: "",
      OPENCODE_CONFIG_CONTENT: "",
      GITHUB_TOKEN: "ghp_live_secret_value",
    },
  });
  assert.deepEqual(opencode.docs, {
    type: "remote",
    url: "https://docs.example.com/mcp",
    enabled: true,
  });

  const acpList = toAcpSessionMcpServers(servers, fakeEnv);
  assert.deepEqual(acpList, [
    {
      name: "fs",
      command: "npx",
      args: ["-y", "fs-mcp", "."],
      env: [{ name: "GITHUB_TOKEN", value: "ghp_live_secret_value" }],
    },
    {
      type: "http",
      name: "docs",
      url: "https://docs.example.com/mcp",
      headers: [],
    },
  ]);

  const piConfig = toPiMcpConfig(servers, fakeEnv);
  assert.equal(JSON.stringify(piConfig).includes("ghp_live_secret_value"), false, "Pi mcp.json on disk must not store env secret values");
  assert.equal(JSON.stringify(piConfig).includes("sk-pi-secret"), false);
  assert.deepEqual(piConfig.mcpServers.fs, {
    command: "npx",
    args: ["-y", "fs-mcp", "."],
    exposure: "direct",
    env: {
      ASTER_PI_API_KEY: "",
      DAEMON_TOKEN: "",
      OPENCODE_CONFIG_CONTENT: "",
      GITHUB_TOKEN: "${GITHUB_TOKEN}",
    },
  });
  assert.deepEqual(piConfig.mcpServers.docs, {
    type: "http",
    url: "https://docs.example.com/mcp",
    exposure: "direct",
  });
});
