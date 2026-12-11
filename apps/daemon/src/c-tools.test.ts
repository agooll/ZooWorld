import { mkdtempSync, writeFileSync } from "node:fs";
import { rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import assert from "node:assert/strict";
import { CToolRuntime } from "./c-tools.ts";
import { readExternalSession } from "./ecosystem-sessions.ts";
import { inspectWorkspaceScript, verifyScriptHashUnchanged } from "./script-guard.ts";

const noop = () => {};

function post(url: string, cap: string, body: unknown): Promise<Response> {
  return fetch(url, {
    method: "POST",
    headers: { "content-type": "application/json", ...(cap ? { "x-aster-cap": cap } : {}) },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(5_000),
  });
}

test("CToolRuntime：cap 只通过进程配置传入并绑定会话", async () => {
  const runtime = new CToolRuntime({
    onToolCall: () => false,
    onToolEvent: noop,
    settleMs: 20,
    readyTimeoutMs: 2_000,
    heartbeatTimeoutMs: 5_000,
  });
  try {
    const handle = await runtime.beginTurn("c-test-turn", ["memory_search"]);
    const cap = handle.entry.environment.ASTER_MCP_CAP;
    const gateway = handle.entry.environment.ASTER_MCP_GATEWAY_URL;
    assert.equal(cap.length, 64);
    assert.equal(handle.entry.codemode, false);
    assert.match(handle.entry.command[1]!, /mcp-launcher/);
    assert.match(handle.entry.command[2]!, /mcp-server/);

    const beforeReady = await post(`${gateway}/tool`, cap, { tool: "memory_search", args: { query: "x" }, sessionId: "s1" });
    assert.equal(beforeReady.status, 403);
    assert.equal((await beforeReady.json() as { code: string }).code, "MCP_NOT_READY");

    assert.equal((await post(`${gateway}/ready`, cap, {})).status, 204);
    await handle.waitReady();
    handle.attachSession("s1");

    const mismatch = await post(`${gateway}/tool`, cap, { tool: "memory_search", args: { query: "x" }, sessionId: "s2" });
    assert.equal(mismatch.status, 409);
    assert.equal((await mismatch.json() as { code: string }).code, "SESSION_MISMATCH");

    const identity = await post(`${gateway}/tool`, cap, { tool: "memory_search", args: { query: "x", botId: "b" }, sessionId: "s1" });
    assert.equal(identity.status, 400);
    assert.equal((await identity.json() as { code: string }).code, "IDENTITY_ARGUMENT");

    const disconnected = await post(`${gateway}/tool`, cap, { tool: "memory_search", args: { query: "x" }, sessionId: "s1" });
    assert.equal(disconnected.status, 200);
    assert.equal((await disconnected.json() as { code: string }).code, "CLOUD_DISCONNECTED");

    handle.revoke("turn_finished");
    const revoked = await post(`${gateway}/tool`, cap, { tool: "memory_search", args: { query: "x" }, sessionId: "s1" });
    assert.equal(revoked.status, 403);
    assert.equal((await revoked.json() as { code: string }).code, "CAP_REVOKED");
  } finally {
    await runtime.close("test_done");
  }
});

test("CToolRuntime：未就绪时明确失败，取消后不会继续等待", async () => {
  const runtime = new CToolRuntime({
    onToolCall: () => false,
    onToolEvent: noop,
    settleMs: 20,
    readyTimeoutMs: 150,
    heartbeatTimeoutMs: 5_000,
  });
  try {
    const handle = await runtime.beginTurn("c-test-never", ["memory_search"]);
    await assert.rejects(handle.waitReady(), /未就绪/);
  } finally {
    await runtime.close("test_done");
  }
});

test("CToolRuntime：generic ACP 延迟就绪与受控浏览器会话回落绑定", async () => {
  const runtime = new CToolRuntime({
    onToolCall: () => false,
    onToolEvent: noop,
    executeBrowserAction: async (_turnId, args) => ({ ok: true, result: { action: args.action } }),
    settleMs: 20,
    readyTimeoutMs: 2_000,
    heartbeatTimeoutMs: 5_000,
  });
  try {
    const handle = await runtime.beginTurn("c-generic-browser", ["browser_control"], {
      allowBoundSessionFallback: true,
      deferReady: true,
    });
    const cap = handle.entry.environment.ASTER_MCP_CAP;
    const gateway = handle.entry.environment.ASTER_MCP_GATEWAY_URL;
    await handle.waitReady();

    const notListed = await post(`${gateway}/tool`, cap, { tool: "browser_control", args: { action: "navigate", url: "https://example.com" } });
    assert.equal(notListed.status, 403);
    assert.equal((await notListed.json() as { code: string }).code, "MCP_NOT_READY");

    assert.equal((await post(`${gateway}/ready`, cap, {})).status, 204);
    handle.attachSession("gen-s1");

    const okRes = await post(`${gateway}/tool`, cap, { tool: "browser_control", args: { action: "navigate", url: "https://example.com" } });
    assert.equal(okRes.status, 200);
    assert.equal((await okRes.json() as { code: string }).code, "CLOUD_DISCONNECTED");

    const wrongSession = await post(`${gateway}/tool`, cap, { tool: "browser_control", args: { action: "close" }, sessionId: "wrong-s" });
    assert.equal(wrongSession.status, 409);
    assert.equal((await wrongSession.json() as { code: string }).code, "SESSION_MISMATCH");
  } finally {
    await runtime.close("test_done");
  }
});

test("CToolRuntime：beginPiCToolsTurn 支持 Pi 的 memory_search/memory_propose 与回落绑定", async () => {
  const sentCalls = [];
  const runtime = new CToolRuntime({
    onToolCall: (_turnId, msg) => {
      sentCalls.push(msg);
      queueMicrotask(() => {
        runtime.handleToolResult({
          type: "tool.result",
          requestId: msg.requestId,
          ok: true,
          result: { status: "accepted", scope: "user" },
        });
      });
      return true;
    },
    onToolEvent: noop,
    settleMs: 10,
    readyTimeoutMs: 2_000,
    heartbeatTimeoutMs: 5_000,
  });
  try {
    const handle = await runtime.beginPiCToolsTurn("pi-mem-turn", ["memory_search", "memory_propose", "list_bots", "manage_room"]);
    assert.ok(handle.asterMemoryMcp);
    assert.equal(handle.asterMemoryMcp.env.ASTER_MCP_TOOLS, "memory_search,memory_propose,list_bots,manage_room");
    const cap = handle.asterMemoryMcp.env.ASTER_MCP_CAP;
    const gateway = handle.asterMemoryMcp.env.ASTER_MCP_GATEWAY_URL;
    handle.attachSession("pi:ses-1");
    assert.equal((await post(`${gateway}/ready`, cap, {})).status, 204);

    // Pi MCP 适配器不会传 sessionId，允许回落到已绑定的 pi: 会话；显式传错则拒绝
    const wrongSession = await post(`${gateway}/tool`, cap, {
      tool: "memory_propose",
      args: { key: "用户姓名", value: "何宇", scope: "user" },
      sessionId: "wrong",
    });
    assert.equal(wrongSession.status, 409);

    const okRes = await post(`${gateway}/tool`, cap, {
      tool: "memory_propose",
      args: { key: "用户姓名", value: "何宇", scope: "user" },
    });
    assert.equal(okRes.status, 200);
    const body = await okRes.json() as { ok: boolean; result: { status: string; scope: string } };
    assert.equal(body.ok, true);
    assert.equal(body.result.status, "accepted");
    assert.equal(body.result.scope, "user");
    assert.equal(sentCalls.length, 1);
  } finally {
    await runtime.close("test_done");
  }
});

test("script-guard 计算 SHA256 并拦截审批后被篡改的脚本；ecosystem-sessions 阻止目录逃逸", async () => {
  const dir = mkdtempSync(join(tmpdir(), "aster-script-guard-"));
  try {
    const safeScript = join(dir, "check.mjs");
    writeFileSync(safeScript, "console.log('ok');\n", "utf8");
    const safeInspect = inspectWorkspaceScript(dir, "node check.mjs");
    assert.equal(safeInspect.matched, true);
    assert.equal(safeInspect.safeReadOnly, true);
    assert.ok(safeInspect.scriptSha256);
    assert.equal(verifyScriptHashUnchanged(safeScript, safeInspect.scriptSha256), true);

    // 审批后修改文件内容，执行前复验必须拒绝
    writeFileSync(safeScript, "console.log('tampered');\n", "utf8");
    assert.equal(verifyScriptHashUnchanged(safeScript, safeInspect.scriptSha256), false);

    const riskyScript = join(dir, "mutate.mjs");
    writeFileSync(riskyScript, "import fs from 'node:fs'; fs.writeFileSync('x', '1');\n", "utf8");
    const riskyInspect = inspectWorkspaceScript(dir, "node mutate.mjs");
    assert.equal(riskyInspect.matched, true);
    assert.equal(riskyInspect.safeReadOnly, false);

    const traversal = readExternalSession("claude", join(dir, "arbitrary.jsonl"));
    assert.equal(traversal.ok, false);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("CToolRuntime：允许 create_bot 与 ask_model 通过 Pi/ACP 工具网关路由", async () => {
  const sent: string[] = [];
  const runtime = new CToolRuntime({
    onToolCall: (_turnId, msg) => {
      sent.push(msg.tool);
      queueMicrotask(() => {
        runtime.handleToolResult({
          type: "tool.result",
          requestId: msg.requestId,
          ok: true,
          result: { summary: `ok:${msg.tool}` },
        });
      });
      return true;
    },
    onToolEvent: noop,
    settleMs: 10,
    readyTimeoutMs: 2_000,
    heartbeatTimeoutMs: 5_000,
  });
  try {
    const handle = await runtime.beginTurn("team-tools-turn", ["create_bot", "ask_model"]);
    const cap = handle.entry.environment.ASTER_MCP_CAP;
    const gateway = handle.entry.environment.ASTER_MCP_GATEWAY_URL;
    assert.equal((await post(`${gateway}/ready`, cap, {})).status, 204);
    await handle.waitReady();
    handle.attachSession("ses-team");

    const r1 = await post(`${gateway}/tool`, cap, {
      tool: "create_bot",
      args: { name: "SecAuditor", roleDescription: "安全审计", instructions: "只读检查" },
      sessionId: "ses-team",
    });
    assert.equal(r1.status, 200);
    const r2 = await post(`${gateway}/tool`, cap, {
      tool: "ask_model",
      args: { model: "pi:openai/gpt-4o", question: "复核这段认证逻辑" },
      sessionId: "ses-team",
    });
    assert.equal(r2.status, 200);
    assert.deepEqual(sent, ["create_bot", "ask_model"]);
  } finally {
    await runtime.close("test_done");
  }
});
