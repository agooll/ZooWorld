import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { ACP_TIMEOUT_LIMITS, AcpTurnError, OpenCodeAcpClient, parseBoundedTimeoutMs } from "./acp.ts";
import { cToolInputValid, cToolNameFrom } from "./acp-permissions.ts";
import { sanitizeExternalMcpServers } from "./ecosystem-mcp.ts";
import { runCommand, terminateChildTree } from "./process.ts";

const FIXTURE_PATH = fileURLToPath(new URL("../test/fixtures/acp.mjs", import.meta.url));

function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException)?.code === "EPERM";
  }
}

function readJsonLines<T = Record<string, unknown>>(filePath: string): T[] {
  try {
    const raw = readFileSync(filePath, "utf8");
    return raw
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter(Boolean)
      .map((line) => JSON.parse(line) as T);
  } catch {
    return [];
  }
}

async function waitUntil(fn: () => boolean | Promise<boolean>, label: string, timeoutMs = 5000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await fn()) return;
    await new Promise((resolve) => setTimeout(resolve, 15));
  }
  throw new Error(`Timed out waiting for: ${label}`);
}

test("generic ACP discovers modern and legacy models and rejects unsupported selections", async () => {
  const script = `
    import readline from "node:readline";
    const legacy = process.argv[1] === "legacy";
    let model = "one", effort = "medium";
    const configs = () => [{
      id: "engine-model", category: "model", currentValue: model,
      options: [{ group: "models", options: [
        { value: "one", name: "Model One" }, { value: "two", name: "Model Two" }
      ] }]
    }, {id:"reasoning_effort",category:"thought_level",currentValue:effort,options:[{group:"levels",options:[{value:"low",name:"Low"},{value:"medium",name:"Medium"},{value:"high",name:"High"},{value:"max",name:"Max"}]}]}];
    for await (const line of readline.createInterface({ input: process.stdin })) {
      const req = JSON.parse(line);
      let result = {};
      let error;
      if (req.method === "initialize") result = { protocolVersion: 1 };
      if (req.method === "session/new") result = legacy
        ? { sessionId: "test", models: { availableModels: [{ modelId: "two", name: "Model Two" }] } }
        : { sessionId: "test", configOptions: configs() };
      if (req.method === "session/set_config_option" && req.params.configId === "reasoning_effort" && !legacy) { effort=req.params.value; result={configOptions:configs()}; }
      else if (req.method === "session/set_model" || req.method === "session/set_config_option") {
        const expected = legacy ? req.method === "session/set_model" : req.params.configId === "engine-model";
        const selection = legacy ? req.params.modelId : req.params.value;
        if (!expected || selection !== "two") error = { code: -32602, message: "invalid selection" };
        else { model = selection; if (!legacy) result = { configOptions: configs() }; }
      }
      if (req.method === "session/prompt") result = { stopReason: model === "two" ? "end_turn" : "refusal" };
      console.log(JSON.stringify({ jsonrpc: "2.0", id: req.id, ...(error ? { error } : { result }) }));
    }
  `;
  for (const mode of ["modern", "legacy"]) {
    const client = new OpenCodeAcpClient(process.execPath, process.cwd(), {
      onEvent: () => {}, onPermission: () => {}, onExit: () => {},
    }, ["--input-type=module", "-e", script, mode], {
      engineKind: "generic",
      terminateOptions: { winKill: async (pid) => { process.kill(pid); } },
    });
    try {
      assert.deepEqual((await client.probeModels()).at(-1), { id: "two", label: "Model Two" });
      if(mode==="modern"){
        const probe=await client.probeConfig("two");
        assert.deepEqual(probe.efforts?.map(x=>x.value),["low","medium","high","max"]);
      }
      const result = await client.startTurn({ turnId: "select", model: "two", prompt: "hello", cwd: process.cwd(), ...(mode==="modern"?{effort:"max"}:{}) });
      if(mode==="modern"){assert.equal(result.effort,"max");assert.equal(result.effortConfirmed,true);}
      assert.equal(result.stopReason, "end_turn");
      await assert.rejects(
        client.startTurn({ turnId: "reject", model: "unknown", prompt: "hello", cwd: process.cwd() }),
        (error: unknown) => error instanceof AcpTurnError && error.promptSubmitted === false,
      );
    } finally {
      await client.dispose();
    }
  }
});

test("C 工具只按精确引擎标识、kind 和入参 schema 识别", () => {
  const client = new OpenCodeAcpClient(process.execPath, process.cwd(), {
    onEvent: () => {}, onPermission: () => {}, onExit: () => {},
  }, [FIXTURE_PATH], {
    cTools: {
      serverName: "aster",
      entry: { type: "local", command: ["node"], environment: {}, codemode: false },
      toolNames: ["memory_search", "memory_propose"],
    },
  });
  const probe = client as unknown as {
    cToolFrom(value: { title?: unknown; kind?: unknown }, input: Record<string, unknown>): string | undefined;
  };
  try {
    assert.equal(probe.cToolFrom({ title: "aster_memory_search", kind: "other" }, { query: "deploy" }), "memory_search");
    assert.equal(probe.cToolFrom({ title: "aster_memory_propose", kind: "other" }, { key: "k", value: "v" }), "memory_propose");
    // 标题/命令里包含工具名不能命中。
    assert.equal(probe.cToolFrom({ title: "rg memory_search apps/daemon", kind: "execute" }, { command: "rg memory_search apps/daemon" }), undefined);
    assert.equal(probe.cToolFrom({ title: "aster_memory_search", kind: "execute" }, { query: "deploy" }), undefined);
    assert.equal(probe.cToolFrom({ title: "write", kind: "edit" }, { path: "aster_memory_search.txt", content: "x" }), undefined);
    // 精确标题但入参不符合 schema：退回普通审批，不能误吞真实操作。
    assert.equal(probe.cToolFrom({ title: "aster_memory_search", kind: "other" }, { command: "rm -rf /", query: "x" }), undefined);
    assert.equal(probe.cToolFrom({ title: "aster_memory_search", kind: "other" }, {}), undefined);
    assert.equal(probe.cToolFrom({ title: "aster_memory_search", kind: "other" }, { query: "x", limit: 99 }), undefined);
    assert.equal(probe.cToolFrom({ title: "aster_memory_propose", kind: "other" }, { key: "k" }), undefined);
    // 未授权的工具名不命中。
    assert.equal(probe.cToolFrom({ title: "aster_ask_bot", kind: "other" }, { target: "b", question: "q" }), undefined);
  } finally {
    void client.dispose("test_done");
  }
});

test("C 工具顺序事件：缺参数挂起后，无效参数、缺 title/kind 与空参终态都必须恢复审计", async () => {
  const events: import("../../../packages/protocol/src/index.ts").DaemonEvent[] = [];
  const asked: import("./acp.ts").PermissionRequest[] = [];
  const client = new OpenCodeAcpClient(process.execPath, process.cwd(), {
    onEvent: (_id, event) => events.push(event),
    onPermission: (request) => {
      asked.push(request);
      void client.answerPermission(request.requestId, "once", "allow", {
        turnId: request.turnId,
        ...(request.toolCallId ? { toolCallId: request.toolCallId } : {}),
        expiresAt: request.expiresAt,
      });
    },
    onExit: () => {},
  }, [FIXTURE_PATH], {
    cTools: {
      serverName: "aster",
      entry: { type: "local", command: ["node"], environment: {}, codemode: false },
      toolNames: ["memory_search", "memory_propose"],
    },
  });
  const toolEvents = () => events.flatMap((event) => event.type === "tool.upsert" ? [event.tool] : []);
  const run = (turnId: string, steps: unknown[]) => client.startTurn({
    turnId,
    model: "fixture",
    prompt: `c-seq:${JSON.stringify({ steps })}`,
    cwd: process.cwd(),
  });
  try {
    // 1) 先只有精确身份、还没有参数；后续更新缺 title/kind 且参数不符合 schema。
    //    必须恢复真实工具卡，且随后的终态更新可见，不能继续被 pending 吞掉。
    await run("t-c-recover", [
      { sessionUpdate: "tool_call", toolCallId: "call-c-recover", kind: "other", title: "aster_memory_search", status: "pending" },
      { sessionUpdate: "tool_call_update", toolCallId: "call-c-recover", status: "running", rawInput: { command: "echo memory_search", cwd: "/tmp" } },
      { sessionUpdate: "tool_call_update", toolCallId: "call-c-recover", status: "completed", rawOutput: "RECOVERED_TOOL_OUTPUT", content: [{ type: "content", content: { type: "text", text: "RECOVERED_TOOL_OUTPUT" } }] },
    ]);
    const recovered = toolEvents();
    assert.equal(recovered.length, 2, "恢复普通工具路径：起始与终态各一条");
    assert.equal(recovered[0]!.id, "call-c-recover");
    assert.equal(recovered[0]!.status, "running");
    assert.match(String(recovered[0]!.title), /echo memory_search/, "必须展示真实命令，而不是记忆工具摘要");
    assert.equal(recovered.at(-1)!.status, "completed");
    assert.equal(recovered.at(-1)!.output, "RECOVERED_TOOL_OUTPUT");

    // 2) 参数始终没有到达就进入终态：保留一张脱敏审计卡，不能无限挂起，也不能写入 rawOutput。
    events.length = 0;
    await run("t-c-empty", [
      { sessionUpdate: "tool_call", toolCallId: "call-c-empty", kind: "other", title: "aster_memory_propose", status: "pending" },
      { sessionUpdate: "tool_call_update", toolCallId: "call-c-empty", status: "completed", rawOutput: "MEMORY_VALUE_SECRET_SHOULD_NOT_LEAK", content: [{ type: "content", content: { type: "text", text: "MEMORY_VALUE_SECRET_SHOULD_NOT_LEAK" } }] },
    ]);
    const emptyTerminal = toolEvents();
    assert.equal(emptyTerminal.length, 1);
    assert.equal(emptyTerminal[0]!.id, "call-c-empty");
    assert.equal(emptyTerminal[0]!.status, "completed");
    assert.match(String(emptyTerminal[0]!.title), /脱敏/);
    assert.equal(emptyTerminal[0]!.input, undefined);
    assert.equal(emptyTerminal[0]!.output, undefined);
    assert.doesNotMatch(JSON.stringify(events), /MEMORY_VALUE_SECRET_SHOULD_NOT_LEAK/);

    // 3) 真 C 工具有效参数：继续按记忆工具抑制通用事件，参数/结果不进入工具历史。
    events.length = 0;
    await run("t-c-confirmed", [
      { sessionUpdate: "tool_call", toolCallId: "call-c-confirmed", kind: "other", title: "aster_memory_search", status: "pending", rawInput: { query: "DEPLOY_QUERY_SECRET" } },
      { sessionUpdate: "tool_call_update", toolCallId: "call-c-confirmed", status: "completed", rawInput: { query: "DEPLOY_QUERY_SECRET" }, rawOutput: "MEMORY_RESULT_SECRET" },
    ]);
    assert.equal(toolEvents().length, 0);
    assert.doesNotMatch(JSON.stringify(events), /DEPLOY_QUERY_SECRET|MEMORY_RESULT_SECRET/);

    // 4) 先缺参数挂起，后续更新缺 title/kind 但参数有效：沿用同一 toolCallId 已识别身份，
    //    仍按真 C 抑制，不能因为空 title 把查询词写进工具历史。
    events.length = 0;
    await run("t-c-missing-identity", [
      { sessionUpdate: "tool_call", toolCallId: "call-c-missing-identity", kind: "other", title: "aster_memory_search", status: "pending" },
      { sessionUpdate: "tool_call_update", toolCallId: "call-c-missing-identity", status: "running", rawInput: { query: "MISSING_IDENTITY_QUERY" } },
      { sessionUpdate: "tool_call_update", toolCallId: "call-c-missing-identity", status: "completed", rawOutput: "MISSING_IDENTITY_OUTPUT" },
    ]);
    assert.equal(toolEvents().length, 0);
    assert.doesNotMatch(JSON.stringify(events), /MISSING_IDENTITY_QUERY|MISSING_IDENTITY_OUTPUT/);

    // 5) 权限请求参数不符合 schema：审批按普通 shell 展示真实命令，并解除 pending，
    //    之后到达的终态更新必须恢复工具历史。
    events.length = 0;
    await run("t-c-perm-invalid", [
      { sessionUpdate: "tool_call", toolCallId: "call-c-perm-invalid", kind: "other", title: "aster_memory_search", status: "pending" },
      { permission: { kind: "execute", title: "aster_memory_search", toolCallId: "call-c-perm-invalid", rawInput: { command: "echo INVALID_C_SCHEMA" } } },
      { sessionUpdate: "tool_call_update", toolCallId: "call-c-perm-invalid", status: "completed", rawOutput: "AFTER_PERMISSION_OUTPUT", content: [{ type: "content", content: { type: "text", text: "AFTER_PERMISSION_OUTPUT" } }] },
    ]);
    assert.equal(asked.length, 1);
    assert.equal(asked[0]!.tool, "shell");
    assert.match(asked[0]!.summary, /^运行命令 echo INVALID_C_SCHEMA/);
    assert.equal(asked[0]!.argsDigest, undefined);
    const afterPermission = toolEvents();
    assert.equal(afterPermission.length, 1);
    assert.equal(afterPermission[0]!.id, "call-c-perm-invalid");
    assert.equal(afterPermission[0]!.status, "completed");
    assert.equal(afterPermission[0]!.output, "AFTER_PERMISSION_OUTPUT");
  } finally {
    await client.dispose();
  }
});

test("R1/R2：缺 toolCallId 的精确 C 身份只留脱敏审计；无效参数后同 ID 有效 C 参数不得进入明文卡", async () => {
  const events: import("../../../packages/protocol/src/index.ts").DaemonEvent[] = [];
  const client = new OpenCodeAcpClient(process.execPath, process.cwd(), {
    onEvent: (_id, event) => events.push(event),
    onPermission: () => {},
    onExit: () => {},
  }, [FIXTURE_PATH], {
    cTools: {
      serverName: "aster",
      entry: { type: "local", command: ["node"], environment: {}, codemode: false },
      toolNames: ["memory_search", "memory_propose"],
    },
  });
  const toolEvents = () => events.flatMap((event) => event.type === "tool.upsert" ? [event.tool] : []);
  const run = (turnId: string, steps: unknown[]) => client.startTurn({
    turnId,
    model: "fixture",
    prompt: `c-seq:${JSON.stringify({ steps })}`,
    cwd: process.cwd(),
  });
  try {
    // R1：审计卡完成后，同 ID 迟到事件缺 toolCallId 但仍带精确 C 身份：
    // 只能新增一张固定脱敏审计卡，不能把 rawOutput 写进明文工具历史。
    await run("t-c-r1-missing-id", [
      { sessionUpdate: "tool_call", toolCallId: "call-r1", kind: "other", title: "aster_memory_search", status: "pending", rawInput: { query: "R1_FIRST_QUERY" } },
      { sessionUpdate: "tool_call_update", title: "aster_memory_search", kind: "other", status: "completed", rawOutput: "R1_LATE_SECRET", content: [{ type: "content", content: { type: "text", text: "R1_LATE_SECRET" } }] },
    ]);
    const r1 = toolEvents();
    assert.equal(r1.length, 1, "缺 toolCallId 的迟到事件只生成一张脱敏审计卡");
    assert.match(String(r1[0]!.title), /脱敏/);
    assert.equal(r1[0]!.status, "completed");
    assert.equal(r1[0]!.input, undefined);
    assert.equal(r1[0]!.output, undefined);
    assert.doesNotMatch(JSON.stringify(events), /R1_FIRST_QUERY|R1_LATE_SECRET/);

    // R2a：先无效 C 参数，后同 ID 有效 C 参数与结果：继续按 C 抑制，不写普通工具卡。
    events.length = 0;
    await run("t-c-r2-valid", [
      { sessionUpdate: "tool_call", toolCallId: "call-r2", kind: "other", title: "aster_memory_search", status: "pending", rawInput: { query: "   " } },
      { sessionUpdate: "tool_call_update", toolCallId: "call-r2", status: "running", rawInput: { query: "R2_SECRET_QUERY" } },
      { sessionUpdate: "tool_call_update", toolCallId: "call-r2", status: "completed", rawOutput: "R2_SECRET_RESULT" },
    ]);
    assert.equal(toolEvents().length, 0);
    assert.doesNotMatch(JSON.stringify(events), /R2_SECRET_QUERY|R2_SECRET_RESULT/);

    // R2b：先无效 C 参数，后只到终态输出：留一张脱敏审计卡，不回落明文。
    events.length = 0;
    await run("t-c-r2-output", [
      { sessionUpdate: "tool_call", toolCallId: "call-r2b", kind: "other", title: "aster_memory_propose", status: "pending", rawInput: { key: "k" } },
      { sessionUpdate: "tool_call_update", toolCallId: "call-r2b", status: "completed", rawOutput: "R2B_SECRET_OUTPUT", content: [{ type: "content", content: { type: "text", text: "R2B_SECRET_OUTPUT" } }] },
    ]);
    const r2b = toolEvents();
    assert.equal(r2b.length, 1);
    assert.match(String(r2b[0]!.title), /脱敏/);
    assert.equal(r2b[0]!.output, undefined);
    assert.doesNotMatch(JSON.stringify(events), /R2B_SECRET_OUTPUT/);

    // 普通命令反例：标题和参数里含 memory_search 也必须是真实工具卡并保留输出。
    events.length = 0;
    await run("t-c-ordinary", [
      { sessionUpdate: "tool_call", toolCallId: "call-ordinary", kind: "execute", title: "rg memory_search apps/daemon", status: "pending", rawInput: { command: "rg memory_search apps/daemon" } },
      { sessionUpdate: "tool_call_update", toolCallId: "call-ordinary", status: "completed", rawOutput: "ORDINARY_VISIBLE_OUTPUT" },
    ]);
    const ordinary = toolEvents();
    assert.equal(ordinary.length, 2);
    assert.match(String(ordinary[0]!.title), /rg memory_search apps\/daemon/);
    assert.equal(ordinary.at(-1)!.output, "ORDINARY_VISIBLE_OUTPUT");

    // R2 后出现矛盾 kind=execute 的真实 shell：恢复真实操作，不能被“嫌疑”永久吞掉。
    events.length = 0;
    await run("t-c-r2-shell", [
      { sessionUpdate: "tool_call", toolCallId: "call-r2-shell", kind: "other", title: "aster_memory_search", status: "pending", rawInput: { query: "" } },
      { sessionUpdate: "tool_call_update", toolCallId: "call-r2-shell", kind: "execute", title: "echo R2_SHELL", status: "running", rawInput: { command: "echo R2_SHELL", cwd: "/tmp" } },
      { sessionUpdate: "tool_call_update", toolCallId: "call-r2-shell", status: "completed", rawOutput: "R2_SHELL_OUTPUT" },
    ]);
    const shell = toolEvents();
    assert.equal(shell.length, 2);
    assert.match(String(shell[0]!.title), /echo R2_SHELL/);
    assert.equal(shell.at(-1)!.output, "R2_SHELL_OUTPUT");
  } finally {
    await client.dispose();
  }
});

test("ACP load keeps the provided ID; runtime permissions ask; cancel terminates a pending prompt", async () => {
  const events: string[] = [];
  const client = new OpenCodeAcpClient(process.execPath, process.cwd(), {
    onEvent: (_id, event) => { if (event.type === "text.delta") events.push(event.delta); },
    onPermission: () => assert.fail("Unexpected permission"), onExit: () => {},
  }, [FIXTURE_PATH]);
  try {
    const result = await client.startTurn({ turnId: "t1", sessionId: "persisted-session", model: "fixture", prompt: "echo", cwd: process.cwd() });
    assert.equal(result.sessionId, "persisted-session");
    assert.deepEqual(JSON.parse(events[0]!).config.permissions, [{ action: "*", resource: "*", effect: "ask" }]);
    assert.deepEqual(JSON.parse(events[0]!).config.agents.build.permissions, [{ action: "*", resource: "*", effect: "ask" }]);
    assert.match(JSON.parse(events[0]!).config.agents.build.system, /你是 Zoo World/);
    assert.doesNotMatch(JSON.parse(events[0]!).config.agents.build.system, /running in OpenCode/i);
    const pending = client.startTurn({ turnId: "t2", sessionId: result.sessionId, model: "fixture", prompt: "wait", cwd: process.cwd() });
    await new Promise((resolve) => setTimeout(resolve, 100));
    await client.cancelTurn("t2");
    assert.equal((await pending).stopReason, "cancelled");
  } finally { client.dispose(); }
});

test("R-B：身份块只在新建会话时注入一次，图片以内容块随本轮提交", async () => {
  const dir = mkdtempSync(join(tmpdir(), "aster-rb-"));
  const traceFile = join(dir, "trace.jsonl");
  const previousTrace = process.env.ASTER_FIXTURE_TRACE_FILE;
  process.env.ASTER_FIXTURE_TRACE_FILE = traceFile;
  const client = new OpenCodeAcpClient(process.execPath, process.cwd(), {
    onEvent: () => {}, onPermission: () => assert.fail("Unexpected permission"), onExit: () => {},
  }, [FIXTURE_PATH]);
  try {
    const first = await client.startTurn({
      turnId: "t-rb-1",
      model: "fixture",
      prompt: "第一轮任务",
      identityPrompt: "IDENTITY_CORE_MARKER",
      attachments: [{ type: "image", mimeType: "image/png", data: "aGVsbG8=" }],
      cwd: process.cwd(),
    });
    assert.equal(first.stopReason, "end_turn");
    const second = await client.startTurn({
      turnId: "t-rb-2",
      sessionId: first.sessionId,
      model: "fixture",
      prompt: "第二轮任务",
      identityPrompt: "IDENTITY_CORE_MARKER",
      recoveryPrompt: "RECOVERY_SUMMARY_MARKER",
      cwd: process.cwd(),
    });
    assert.equal(second.stopReason, "end_turn");
    const prompts = readJsonLines<{
      method: string;
      promptTypes: string[];
      promptTexts: string[];
      promptImages: { mimeType: string; dataLength: number }[];
    }>(traceFile).filter((line) => line.method === "session/prompt");
    assert.equal(prompts.length, 2);
    // 新会话：身份块一次 + 本轮任务 + 一张图片。
    assert.deepEqual(prompts[0]!.promptTypes, ["text", "text", "image"]);
    assert.deepEqual(prompts[0]!.promptTexts, ["IDENTITY_CORE_MARKER", "第一轮任务"]);
    assert.deepEqual(prompts[0]!.promptImages, [{ mimeType: "image/png", dataLength: 8 }]);
    // 续用会话：不再重复身份块，也没有旧图片。
    assert.deepEqual(prompts[1]!.promptTypes, ["text"]);
    assert.deepEqual(prompts[1]!.promptTexts, ["第二轮任务"]);
    assert.deepEqual(prompts[1]!.promptImages, []);
  } finally {
    await client.dispose();
    if (previousTrace === undefined) delete process.env.ASTER_FIXTURE_TRACE_FILE;
    else process.env.ASTER_FIXTURE_TRACE_FILE = previousTrace;
    rmSync(dir, { recursive: true, force: true });
  }
});

test("P0：档位残留触发会话重建时，身份块与续接摘要同时进入新会话首请求", async () => {
  const dir = mkdtempSync(join(tmpdir(), "aster-p0-rebuild-"));
  const traceFile = join(dir, "trace.jsonl");
  const directiveFile = join(dir, "directive.json");
  // 只提供非默认档位，并让 session/load 回读 high：模拟真实引擎把档位持久化在会话里。
  // 用户清空档位后无法用配置回读恢复，只能重建 ACP 会话。
  writeFileSync(directiveFile, JSON.stringify({
    consumeOnce: false,
    effortOptions: [{ value: "low", name: "Low" }, { value: "high", name: "High" }],
    loadEffort: "high",
  }), "utf8");
  const previousTrace = process.env.ASTER_FIXTURE_TRACE_FILE;
  const previousDirective = process.env.ASTER_FIXTURE_DIRECTIVE_FILE;
  process.env.ASTER_FIXTURE_TRACE_FILE = traceFile;
  process.env.ASTER_FIXTURE_DIRECTIVE_FILE = directiveFile;
  const client = new OpenCodeAcpClient(process.execPath, process.cwd(), {
    onEvent: () => {}, onPermission: () => assert.fail("Unexpected permission"), onExit: () => {},
  }, [FIXTURE_PATH]);
  try {
    // 首轮就带着一个“已存在且残留 high 档位”的会话进入：load 回读 high，用户已清空档位。
    const first = await client.startTurn({
      turnId: "p0-rebuild-1",
      sessionId: "persisted-high-session",
      model: "fixture",
      prompt: "第一轮任务",
      identityPrompt: "IDENTITY_CORE_MARKER",
      recoveryPrompt: "RECOVERY_SUMMARY_MARKER",
      resetEffort: true,
      cwd: process.cwd(),
    });
    assert.equal(first.stopReason, "end_turn");
    assert.equal(first.sessionRebuilt, true);
    assert.notEqual(first.sessionId, "persisted-high-session");
    const prompts = readJsonLines<{ method: string; promptTexts: string[] }>(traceFile)
      .filter((line) => line.method === "session/prompt");
    assert.equal(prompts.length, 1);
    // 重建后的新会话首请求：身份块、恢复摘要、本轮任务各一次。
    assert.deepEqual(prompts[0]!.promptTexts, ["IDENTITY_CORE_MARKER", "RECOVERY_SUMMARY_MARKER", "第一轮任务"]);
  } finally {
    await client.dispose();
    if (previousTrace === undefined) delete process.env.ASTER_FIXTURE_TRACE_FILE;
    else process.env.ASTER_FIXTURE_TRACE_FILE = previousTrace;
    if (previousDirective === undefined) delete process.env.ASTER_FIXTURE_DIRECTIVE_FILE;
    else process.env.ASTER_FIXTURE_DIRECTIVE_FILE = previousDirective;
    rmSync(dir, { recursive: true, force: true });
  }
});

test("prompt failures are classified after_accept and keep the session id", async () => {
  const client = new OpenCodeAcpClient(process.execPath, process.cwd(), {
    onEvent: () => {}, onPermission: () => {}, onExit: () => {},
  }, [FIXTURE_PATH]);
  try {
    await assert.rejects(
      client.startTurn({ turnId: "t-fail", model: "fixture", prompt: "fail", cwd: process.cwd() }),
      (error: unknown) => error instanceof AcpTurnError
        && error.phase === "after_accept"
        && error.promptSubmitted
        && Boolean(error.sessionId),
    );
  } finally { await client.dispose(); }
});

test("tool updates keep stable ids, timestamps and terminal state", async () => {
  const events: import("../../../packages/protocol/src/index.ts").DaemonEvent[] = [];
  const client = new OpenCodeAcpClient(process.execPath, process.cwd(), {
    onEvent: (_id, event) => events.push(event),
    onPermission: () => assert.fail("Unexpected permission"), onExit: () => {},
  }, [FIXTURE_PATH]);
  try {
    const result = await client.startTurn({ turnId: "t-tools", model: "fixture", prompt: "tools", cwd: process.cwd() });
    assert.equal(result.stopReason, "end_turn");
    assert.ok(events.some((event) => event.type === "phase" && event.phase === "prompt_sent"));
    assert.ok(events.some((event) => event.type === "phase" && event.phase === "first_output"));
    const tools = events.flatMap((event) => event.type === "tool.upsert" ? [event.tool] : []);
    assert.equal(tools.length, 2, "start and terminal update only; late running update must not reopen");
    assert.equal(tools[0]!.id, "call-tools");
    assert.equal(tools.at(-1)!.status, "completed");
    assert.equal(tools.at(-1)!.output, "trace-output");
    assert.ok(tools.at(-1)!.startedAt !== undefined && tools.at(-1)!.endedAt !== undefined);
    assert.ok(tools.at(-1)!.endedAt! >= tools.at(-1)!.startedAt!);
    assert.equal(tools.at(-1)!.error, undefined);

    events.length = 0;
    await client.startTurn({ turnId: "t-fail", model: "fixture", prompt: "toolfail", cwd: process.cwd() });
    const failed = events.flatMap((event) => event.type === "tool.upsert" ? [event.tool] : []).at(-1);
    assert.equal(failed?.status, "failed");
    assert.equal(failed?.error, "fixture failure");
  } finally { await client.dispose(); }
});

test("daemon never caches permission decisions; every request returns to the caller; deny is returned to ACP", async () => {
  const requests: string[] = [];
  const client = new OpenCodeAcpClient(process.execPath, process.cwd(), {
    onEvent: () => {},
    onPermission: (request) => {
      requests.push(request.summary);
      void client.answerPermission(
        request.requestId,
        request.summary === "permission-deny" ? "deny" : "once",
        request.summary === "permission-deny" ? "deny" : "always",
        {
          turnId: request.turnId,
          ...(request.toolCallId ? { toolCallId: request.toolCallId } : {}),
          expiresAt: request.expiresAt,
        },
      );
    }, onExit: () => {},
  }, [FIXTURE_PATH]);
  try {
    const turn = (turnId: string, sessionId: string, prompt: string) => client.startTurn({ turnId, sessionId, prompt, model: "fixture", cwd: process.cwd() });
    await turn("t1", "one", "permission-A");
    // 旧实现会在同一 ACP 会话里缓存 always；新实现必须每次回到 Worker 权威判定。
    await turn("t2", "one", "permission-A");
    assert.equal(requests.length, 2);
    await turn("t3", "one", "permission-B");
    await turn("t4", "two", "permission-A");
    await turn("t5", "two", "permission-deny");
    assert.equal(requests.length, 5);
  } finally { client.dispose(); }
});

test("safe read is reported to the caller as verified/reusable; .env and missing path still ask", async () => {
  const dir = mkdtempSync(join(tmpdir(), "aster-acp-read-"));
  writeFileSync(join(dir, "a.txt"), "A", "utf8");
  writeFileSync(join(dir, ".env"), "SECRET=1", "utf8");
  const asked: import("./acp.ts").PermissionRequest[] = [];
  const client = new OpenCodeAcpClient(process.execPath, dir, {
    onEvent: () => {},
    onPermission: (request) => {
      asked.push(request);
      // 不在这里立即回答，先证明 daemon 没有自行放行；下面再显式回答。
    },
    onExit: () => {},
  }, [FIXTURE_PATH]);
  try {
    const abs = join(dir, "a.txt");
    const pendingSafe = client.startTurn({
      turnId: "t-read-safe", model: "fixture", cwd: dir,
      prompt: `perm-case:${JSON.stringify({ kind: "read", rawInput: { path: "a.txt" }, locations: [{ path: abs }] })}`,
    });
    await waitUntil(() => asked.length === 1, "safe read permission request");
    const safe = asked[0]!;
    assert.equal(safe.operation.kind, "read");
    assert.equal(safe.operation.verified, true);
    assert.equal(safe.operation.reusable, true);
    assert.equal(safe.operation.path, abs);
    // daemon 不得自行回 allow_once：等待期间请求必须仍处于未结算状态。
    await new Promise((resolve) => setTimeout(resolve, 150));
    assert.equal(asked.length, 1);
    await client.answerPermission(safe.requestId, "once", "allow", {
      turnId: safe.turnId,
      ...(safe.toolCallId ? { toolCallId: safe.toolCallId } : {}),
      expiresAt: safe.expiresAt,
    });
    await pendingSafe;

    // .env 与无路径读取都必须停下来问；这里先不 await，等拿到请求再回答，避免把等待写死。
    const pendingEnv = client.startTurn({
      turnId: "t-read-env", model: "fixture", cwd: dir,
      prompt: `perm-case:${JSON.stringify({ kind: "read", rawInput: { path: ".env" }, locations: [{ path: join(dir, ".env") }] })}`,
    });
    await waitUntil(() => asked.length === 2, ".env permission request");
    assert.equal(asked[1]!.operation.verified, false, ".env must not be verified");
    await client.answerPermission(asked[1]!.requestId, "deny", "deny", {
      turnId: asked[1]!.turnId,
      ...(asked[1]!.toolCallId ? { toolCallId: asked[1]!.toolCallId } : {}),
      expiresAt: asked[1]!.expiresAt,
    });
    await pendingEnv;

    const pendingNoPath = client.startTurn({
      turnId: "t-read-nopath", model: "fixture", cwd: dir,
      prompt: `perm-case:${JSON.stringify({ kind: "read", rawInput: {} })}`,
    });
    await waitUntil(() => asked.length === 3, "pathless read permission request");
    assert.equal(asked[2]!.operation.verified, false, "read without a path must not be verified");
    await client.answerPermission(asked[2]!.requestId, "deny", "deny", {
      turnId: asked[2]!.turnId,
      ...(asked[2]!.toolCallId ? { toolCallId: asked[2]!.toolCallId } : {}),
      expiresAt: asked[2]!.expiresAt,
    });
    await pendingNoPath;
  } finally {
    await client.dispose();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("edit descriptor keeps only path metadata and is reusable; shell payload is not reusable", async () => {
  const dir = mkdtempSync(join(tmpdir(), "aster-acp-desc-"));
  writeFileSync(join(dir, "b.txt"), "OLD", "utf8");
  const requests: import("./acp.ts").PermissionRequest[] = [];
  const client = new OpenCodeAcpClient(process.execPath, dir, {
    onEvent: () => {},
    onPermission: (request) => {
      requests.push(request);
      void client.answerPermission(request.requestId, "once", "allow", {
        turnId: request.turnId,
        ...(request.toolCallId ? { toolCallId: request.toolCallId } : {}),
        expiresAt: request.expiresAt,
      });
    },
    onExit: () => {},
  }, [FIXTURE_PATH]);
  try {
    await client.startTurn({
      turnId: "t-edit", model: "fixture", cwd: dir,
      prompt: `perm-case:${JSON.stringify({ kind: "edit", rawInput: { path: "b.txt", oldString: "OLD", newString: "SECRET_NEW" }, locations: [{ path: join(dir, "b.txt") }] })}`,
    });
    const edit = requests.at(-1)!;
    assert.equal(edit.operation.kind, "edit");
    assert.equal(edit.operation.verified, true);
    assert.equal(edit.operation.reusable, true);
    assert.equal(edit.operation.path, join(dir, "b.txt"));
    const serialized = JSON.stringify(edit.operation);
    assert.doesNotMatch(serialized, /SECRET_NEW|oldString|newString/);
    assert.doesNotMatch(edit.summary, /SECRET_NEW/);

    await client.startTurn({
      turnId: "t-shell", model: "fixture", cwd: dir,
      prompt: `perm-case:${JSON.stringify({ kind: "execute", rawInput: { command: "npm", cwd: dir } })}`,
    });
    const shell = requests.at(-1)!;
    assert.equal(shell.operation.kind, "shell");
    assert.equal(shell.operation.command, "npm");
    assert.equal(shell.operation.reusable, false, "2.1.0 shell payload lacks args; must not be reusable");
    assert.match(shell.operation.reason ?? "", /只提供可执行文件名/);

    await client.startTurn({
      turnId: "t-shell-ro", model: "fixture", cwd: dir,
      prompt: `perm-case:${JSON.stringify({ kind: "execute", rawInput: { command: "git status --short", cwd: dir } })}`,
    });
    const roShell = requests.at(-1)!;
    assert.equal(roShell.operation.kind, "shell");
    assert.equal(roShell.operation.verified, true);
    assert.equal(roShell.operation.reusable, false, "readonly shell must stay non-reusable (no permanent grant)");
    assert.equal(roShell.operation.safeReadOnlyShell, true);

    await client.startTurn({
      turnId: "t-shell-unsafe", model: "fixture", cwd: dir,
      prompt: `perm-case:${JSON.stringify({ kind: "execute", rawInput: { command: "git status && rm -rf tmp", cwd: dir } })}`,
    });
    const unsafeShell = requests.at(-1)!;
    assert.equal(unsafeShell.operation.kind, "shell");
    assert.equal(unsafeShell.operation.verified, false);
    assert.equal(unsafeShell.operation.reusable, false);
    assert.equal(unsafeShell.operation.safeReadOnlyShell, undefined);
  } finally {
    await client.dispose();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("effort is set only after model confirmation, read back, and unsupported values fail before prompt", async () => {
  const client = new OpenCodeAcpClient(process.execPath, process.cwd(), {
    onEvent: () => {}, onPermission: () => assert.fail("Unexpected permission"), onExit: () => {},
  }, [FIXTURE_PATH]);
  try {
    const high = await client.startTurn({ turnId: "t-effort-high", model: "fixture", prompt: "echo", cwd: process.cwd(), effort: "high" });
    assert.equal(high.effort, "high");
    assert.equal(high.effortConfirmed, true);
    assert.ok(high.effortOptions?.some((option) => option.value === "high"));

    await assert.rejects(
      client.startTurn({ turnId: "t-effort-bad", model: "fixture", prompt: "echo", cwd: process.cwd(), effort: "max" }),
      (error: unknown) => error instanceof AcpTurnError
        && error.phase === "before_accept"
        && /不支持推理档位 max/.test(error.message),
    );

    const noEffort = await client.startTurn({ turnId: "t-no-effort", model: "fixture-noeffort", prompt: "echo", cwd: process.cwd() });
    assert.equal(noEffort.effort, undefined);
    assert.equal(noEffort.effortOptions, undefined);

    const probe = await client.probeConfig("fixture");
    assert.equal(probe.status, "ok");
    assert.equal(probe.confirmedModel, "fixture");
    assert.ok(probe.efforts?.some((option) => option.value === "high"));
  } finally { await client.dispose(); }
});

test("I6: clearing effort restores the model default on the same session and later turns do not rewrite it", async () => {
  const dir = mkdtempSync(join(tmpdir(), "aster-acp-effort-reset-"));
  const trace = join(dir, "trace.ndjson");
  const previousTrace = process.env.ASTER_FIXTURE_TRACE_FILE;
  process.env.ASTER_FIXTURE_TRACE_FILE = trace;
  const client = new OpenCodeAcpClient(process.execPath, process.cwd(), {
    onEvent: () => {}, onPermission: () => assert.fail("Unexpected permission"), onExit: () => {},
  }, [FIXTURE_PATH]);
  try {
    const high = await client.startTurn({ turnId: "t-effort-clear-high", model: "fixture", prompt: "echo", cwd: process.cwd(), effort: "high" });
    assert.equal(high.effort, "high");
    assert.equal(high.effortConfirmed, true);

    const reset = await client.startTurn({
      turnId: "t-effort-clear-reset",
      ...(high.sessionId ? { sessionId: high.sessionId } : {}),
      model: "fixture",
      prompt: "echo",
      cwd: process.cwd(),
      resetEffort: true,
    });
    assert.equal(reset.sessionId, high.sessionId, "清空档位应复用同一 ACP 会话");
    assert.equal(reset.effort, "default");
    assert.equal(reset.effortConfirmed, true);
    assert.equal(reset.effortResetApplied, true);
    assert.equal(reset.sessionRebuilt, undefined, "普通确认 default 不能被当成会话重建");

    // 连续第二轮：线程里已无档位选择，但引擎回读已经是 default，不能再重复下发配置。
    const afterReset = await client.startTurn({
      turnId: "t-effort-clear-after",
      ...(reset.sessionId ? { sessionId: reset.sessionId } : {}),
      model: "fixture",
      prompt: "echo",
      cwd: process.cwd(),
    });
    assert.equal(afterReset.effort, "default");
    assert.equal(afterReset.effortResetApplied, undefined);

    const entries = readJsonLines<{ method?: string; sessionId?: string; model?: string }>(trace);
    const defaultWrites = entries.filter((entry) =>
      entry.method === "session/set_config_option"
      && entry.model === "default"
      && entry.sessionId === high.sessionId);
    assert.equal(defaultWrites.length, 1, `default 只应下发一次，实际 ${defaultWrites.length}`);
  } finally {
    await client.dispose();
    if (previousTrace === undefined) delete process.env.ASTER_FIXTURE_TRACE_FILE;
    else process.env.ASTER_FIXTURE_TRACE_FILE = previousTrace;
    rmSync(dir, { recursive: true, force: true });
  }
});

test("I6: a model without effort options submits normally across consecutive turns after high", async () => {
  const client = new OpenCodeAcpClient(process.execPath, process.cwd(), {
    onEvent: () => {}, onPermission: () => assert.fail("Unexpected permission"), onExit: () => {},
  }, [FIXTURE_PATH]);
  try {
    const high = await client.startTurn({ turnId: "t-noeffort-high", model: "fixture", prompt: "echo", cwd: process.cwd(), effort: "high" });
    assert.equal(high.effort, "high");

    const first = await client.startTurn({
      turnId: "t-noeffort-first",
      ...(high.sessionId ? { sessionId: high.sessionId } : {}),
      model: "fixture-noeffort",
      prompt: "echo",
      cwd: process.cwd(),
      resetEffort: true,
    });
    assert.equal(first.effort, undefined);
    assert.equal(first.effortOptions, undefined);
    assert.equal(first.effortResetApplied, true);
    assert.equal(first.stopReason, "end_turn");

    const second = await client.startTurn({
      turnId: "t-noeffort-second",
      ...(first.sessionId ? { sessionId: first.sessionId } : {}),
      model: "fixture-noeffort",
      prompt: "echo",
      cwd: process.cwd(),
    });
    assert.equal(second.stopReason, "end_turn");
    assert.equal(second.effort, undefined);
  } finally { await client.dispose(); }
});

test("I6: residual effort without a default option rebuilds a usable session, without inventing a level", async () => {
  const dir = mkdtempSync(join(tmpdir(), "aster-acp-effort-nodflt-"));
  const directiveFile = join(dir, "directive.json");
  const trace = join(dir, "trace.ndjson");
  writeFileSync(directiveFile, JSON.stringify({
    effortOptions: [{ value: "low", name: "Low" }, { value: "high", name: "High" }],
  }), "utf8");
  const previousDirective = process.env.ASTER_FIXTURE_DIRECTIVE_FILE;
  const previousTrace = process.env.ASTER_FIXTURE_TRACE_FILE;
  process.env.ASTER_FIXTURE_DIRECTIVE_FILE = directiveFile;
  process.env.ASTER_FIXTURE_TRACE_FILE = trace;
  const client = new OpenCodeAcpClient(process.execPath, process.cwd(), {
    onEvent: () => {}, onPermission: () => assert.fail("Unexpected permission"), onExit: () => {},
  }, [FIXTURE_PATH]);
  try {
    const high = await client.startTurn({ turnId: "t-nodflt-high", model: "fixture", prompt: "echo", cwd: process.cwd(), effort: "high" });
    assert.equal(high.effort, "high");

    const reset = await client.startTurn({
      turnId: "t-nodflt-reset",
      ...(high.sessionId ? { sessionId: high.sessionId } : {}),
      model: "fixture",
      prompt: "echo",
      cwd: process.cwd(),
      resetEffort: true,
    });
    assert.equal(reset.effortResetApplied, true);
    assert.equal(reset.sessionRebuilt, true, "重建会话必须作为独立标记上报，供界面提示上下文未恢复");
    assert.notEqual(reset.sessionId, high.sessionId, "无 default 且有残留时必须重建会话");
    assert.equal(reset.effort, undefined, "不能硬编码 medium，也不能报告未确认的 default");
    assert.equal(reset.effortConfirmed, undefined);
    assert.equal(reset.stopReason, "end_turn", "重建后的会话必须实际可用");

    const entries = readJsonLines<{ method?: string; sessionId?: string; model?: string; text?: string }>(trace);
    assert.equal(entries.filter((entry) => entry.method === "session/new").length, 2, "应有一次初始会话和一次重建会话");
    assert.equal(entries.filter((entry) =>
      entry.method === "session/set_config_option" && entry.sessionId === reset.sessionId && entry.model === "high").length, 0,
    "重建后的会话不得再写入 high");
    assert.ok(entries.some((entry) => entry.method === "session/prompt" && entry.sessionId === reset.sessionId),
      "重建后的会话应实际接收 prompt");
  } finally {
    await client.dispose();
    if (previousDirective === undefined) delete process.env.ASTER_FIXTURE_DIRECTIVE_FILE;
    else process.env.ASTER_FIXTURE_DIRECTIVE_FILE = previousDirective;
    if (previousTrace === undefined) delete process.env.ASTER_FIXTURE_TRACE_FILE;
    else process.env.ASTER_FIXTURE_TRACE_FILE = previousTrace;
    rmSync(dir, { recursive: true, force: true });
  }
});

test("I6: a prompt failure after session rebuild still reports sessionRebuilt", async () => {
  const dir = mkdtempSync(join(tmpdir(), "aster-acp-effort-rebuild-fail-"));
  const directiveFile = join(dir, "directive.json");
  writeFileSync(directiveFile, JSON.stringify({
    effortOptions: [{ value: "low", name: "Low" }, { value: "high", name: "High" }],
  }), "utf8");
  const previousDirective = process.env.ASTER_FIXTURE_DIRECTIVE_FILE;
  process.env.ASTER_FIXTURE_DIRECTIVE_FILE = directiveFile;
  const client = new OpenCodeAcpClient(process.execPath, process.cwd(), {
    onEvent: () => {}, onPermission: () => assert.fail("Unexpected permission"), onExit: () => {},
  }, [FIXTURE_PATH]);
  try {
    const high = await client.startTurn({ turnId: "t-rebuildfail-high", model: "fixture", prompt: "echo", cwd: process.cwd(), effort: "high" });
    assert.equal(high.effort, "high");

    let failure: unknown;
    try {
      await client.startTurn({
        turnId: "t-rebuildfail-reset",
        ...(high.sessionId ? { sessionId: high.sessionId } : {}),
        model: "fixture",
        prompt: "fail",
        cwd: process.cwd(),
        resetEffort: true,
      });
      assert.fail("prompt should fail after the rebuild");
    } catch (error) {
      failure = error;
    }
    assert.ok(failure instanceof AcpTurnError, "失败必须保留结构化错误");
    const turnError = failure as AcpTurnError;
    assert.equal(turnError.sessionRebuilt, true, "重建后失败也必须上报上下文未恢复");
    assert.ok(turnError.sessionId && turnError.sessionId !== high.sessionId, "错误里的 sessionId 应是重建后的新会话");
    assert.equal(turnError.phase, "after_accept", "prompt 已提交后的失败不能降级成 before_accept");
  } finally {
    await client.dispose();
    if (previousDirective === undefined) delete process.env.ASTER_FIXTURE_DIRECTIVE_FILE;
    else process.env.ASTER_FIXTURE_DIRECTIVE_FILE = previousDirective;
    rmSync(dir, { recursive: true, force: true });
  }
});

test("stale model echo is retried once and never lets the old options confirm the new model", async () => {
  const dir = mkdtempSync(join(tmpdir(), "aster-acp-stale-"));
  const directiveFile = join(dir, "directive.json");
  writeFileSync(directiveFile, JSON.stringify({ staleModelOnce: true }), "utf8");
  const previous = process.env.ASTER_FIXTURE_DIRECTIVE_FILE;
  process.env.ASTER_FIXTURE_DIRECTIVE_FILE = directiveFile;
  const client = new OpenCodeAcpClient(process.execPath, process.cwd(), {
    onEvent: () => {}, onPermission: () => assert.fail("Unexpected permission"), onExit: () => {},
  }, [FIXTURE_PATH]);
  try {
    const result = await client.startTurn({ turnId: "t-stale", model: "fixture-new", prompt: "echo", cwd: process.cwd(), effort: "high" });
    assert.equal(result.effort, "high");
    assert.equal(result.effortConfirmed, true);
  } finally {
    await client.dispose();
    if (previous === undefined) delete process.env.ASTER_FIXTURE_DIRECTIVE_FILE;
    else process.env.ASTER_FIXTURE_DIRECTIVE_FILE = previous;
    rmSync(dir, { recursive: true, force: true });
  }
});

test("permission answers validate binding, option/decision and expiry", async () => {
  const requests: import("./acp.ts").PermissionRequest[] = [];
  const client = new OpenCodeAcpClient(process.execPath, process.cwd(), {
    onEvent: () => {},
    onPermission: (request) => { requests.push(request); },
    onExit: () => {},
  }, [FIXTURE_PATH], { permissionTtlMs: 5000 });
  try {
    const turn = client.startTurn({ turnId: "t-bind", model: "fixture", prompt: "permission-A", cwd: process.cwd() });
    const deadline = Date.now() + 5000;
    while (requests.length === 0 && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 10));
    assert.equal(requests.length, 1);
    const request = requests[0]!;
    assert.ok(request.expiresAt > Date.now());
    assert.equal(await client.answerPermission(request.requestId, "once", "allow", { turnId: "wrong-turn" }), "mismatch");
    assert.equal(await client.answerPermission(request.requestId, "once", "allow", { turnId: request.turnId, toolCallId: "wrong-tool", expiresAt: request.expiresAt }), "mismatch");
    assert.equal(await client.answerPermission(request.requestId, "once", "allow", { turnId: request.turnId, expiresAt: request.expiresAt }), "mismatch");
    assert.equal(await client.answerPermission(request.requestId, "once", "deny"), "mismatch");
    assert.equal(await client.answerPermission(request.requestId, "deny", "allow"), "mismatch");
    assert.equal(await client.answerPermission(request.requestId, "once", "allow", { turnId: request.turnId, ...(request.toolCallId ? { toolCallId: request.toolCallId } : {}), expiresAt: Date.now() - 1 }), "expired");
    assert.equal(await client.answerPermission(request.requestId, "once", "allow"), "not_found");
    const result = await turn;
    assert.equal(result.stopReason, "end_turn");
  } finally { await client.dispose(); }
});

test("local permission timer cancels a pending permission without allowing it", async () => {
  const texts: string[] = [];
  const client = new OpenCodeAcpClient(process.execPath, process.cwd(), {
    onEvent: (_id, event) => { if (event.type === "text.delta") texts.push(event.delta); },
    onPermission: () => {},
    onExit: () => {},
  }, [FIXTURE_PATH], { permissionTtlMs: 30 });
  try {
    const result = await client.startTurn({ turnId: "t-expire", model: "fixture", prompt: "permission-C", cwd: process.cwd() });
    assert.equal(result.stopReason, "end_turn");
    assert.ok(texts.some((text) => text.includes("cancelled")), "expired permission must be cancelled, never allowed");
  } finally { await client.dispose(); }
});

test("plan mode keeps the Zoo World system identity and deny-all runtime permissions", async () => {
  const events: string[] = [];
  const client = new OpenCodeAcpClient(process.execPath, process.cwd(), {
    onEvent: (_id, event) => { if (event.type === "text.delta") events.push(event.delta); },
    onPermission: () => assert.fail("plan mode must not ask the cloud"), onExit: () => {},
  }, [FIXTURE_PATH], { plan: true });
  try {
    await client.startTurn({ turnId: "t-plan", model: "fixture", prompt: "echo", cwd: process.cwd() });
    const config = JSON.parse(events[0]!).config;
    assert.match(config.agents.build.system, /你是 Zoo World/);
    assert.deepEqual(config.permissions, [{ action: "*", resource: "*", effect: "deny" }]);
    assert.deepEqual(config.agents.build.permissions, [{ action: "*", resource: "*", effect: "deny" }]);
  } finally { client.dispose(); }
});

test("readonly mode uses V2 ordered rules: read/glob allowed, sensitive .env/ADS/short-name and external directory denied", async () => {
  const events: string[] = [];
  const client = new OpenCodeAcpClient(process.execPath, process.cwd(), {
    onEvent: (_id, event) => { if (event.type === "text.delta") events.push(event.delta); },
    onPermission: () => assert.fail("readonly mode must not ask the cloud"), onExit: () => {},
  }, [FIXTURE_PATH], { readonly: true });
  const expected = [
    { action: "*", resource: "*", effect: "deny" },
    { action: "read", resource: "*", effect: "allow" },
    { action: "glob", resource: "*", effect: "allow" },
    // *.env* 覆盖 .env / .env.* / .env::$DATA；*~* 覆盖 ENV~1 等 8.3 短名。
    { action: "read", resource: "*.env*", effect: "deny" },
    { action: "read", resource: "*~*", effect: "deny" },
    { action: "external_directory", resource: "*", effect: "deny" },
  ];
  try {
    await client.startTurn({ turnId: "t-readonly", model: "fixture", prompt: "echo", cwd: process.cwd() });
    const config = JSON.parse(events[0]!).config;
    assert.deepEqual(config.permissions, expected);
    assert.deepEqual(config.agents.build.permissions, expected);
    assert.ok(!expected.some((rule) => rule.action === "grep"), "grep must stay denied in readonly");
  } finally { client.dispose(); }
});

test("inline config is preserved while the build agent gets the Zoo World system identity", async () => {
  const previous = process.env.OPENCODE_CONFIG_CONTENT;
  process.env.OPENCODE_CONFIG_CONTENT = JSON.stringify({
    theme: "fixture-theme",
    agents: {
      build: { model: "opencode/model-a", description: "custom build", system: "USER_OVERRIDE" },
      helper: { system: "helper system", mode: "subagent" },
    },
  });
  const events: string[] = [];
  const client = new OpenCodeAcpClient(process.execPath, process.cwd(), {
    onEvent: (_id, event) => { if (event.type === "text.delta") events.push(event.delta); },
    onPermission: () => assert.fail("Unexpected permission"), onExit: () => {},
  }, [FIXTURE_PATH]);
  try {
    await client.startTurn({ turnId: "t-inline", model: "opencode/model-a", prompt: "echo", cwd: process.cwd() });
    const payload = JSON.parse(events[0]!);
    assert.equal(payload.config.theme, "fixture-theme");
    assert.equal(payload.config.default_agent, "build");
    assert.equal(payload.config.agents.helper.system, "helper system");
    assert.equal(payload.config.agents.build.model, "opencode/model-a");
    assert.equal(payload.config.agents.build.description, "custom build");
    assert.match(payload.config.agents.build.system, /你是 Zoo World/);
    assert.doesNotMatch(payload.config.agents.build.system, /USER_OVERRIDE/);
    assert.deepEqual(payload.config.agents.build.permissions, [{ action: "*", resource: "*", effect: "ask" }]);
  } finally {
    client.dispose();
    if (previous === undefined) delete process.env.OPENCODE_CONFIG_CONTENT;
    else process.env.OPENCODE_CONFIG_CONTENT = previous;
  }
});

test("each turn selects its model before prompting; a rejected model never prompts", async () => {
  const events: string[] = [];
  const client = new OpenCodeAcpClient(process.execPath, process.cwd(), {
    onEvent: (_id, event) => { if (event.type === "text.delta") events.push(event.delta); },
    onPermission: () => assert.fail("Unexpected permission"), onExit: () => {},
  }, [FIXTURE_PATH]);
  try {
    const first = await client.startTurn({ turnId: "m1", model: "opencode/model-a", prompt: "sequence", cwd: process.cwd() });
    await client.startTurn({ turnId: "m2", sessionId: first.sessionId, model: "opencode/model-b", prompt: "sequence", cwd: process.cwd() });
    await assert.rejects(
      client.startTurn({ turnId: "m3", sessionId: first.sessionId, model: "reject", prompt: "SHOULD_NOT_RUN", cwd: process.cwd() }),
      (error: unknown) => error instanceof AcpTurnError
        && error.phase === "before_accept"
        && error.promptSubmitted === false
        && error.sessionId === first.sessionId,
    );
    await client.startTurn({ turnId: "m4", sessionId: first.sessionId, model: "opencode/model-c", prompt: "sequence", cwd: process.cwd() });

    const calls = JSON.parse(events.at(-1)!).calls as Array<{ method: string; sessionId: string; model?: string; text?: string }>;
    const prompts = calls.filter((call) => call.method === "prompt");
    assert.deepEqual(prompts.map((call) => call.text), ["sequence", "sequence", "sequence"]);
    assert.ok(!prompts.some((call) => call.text === "SHOULD_NOT_RUN"), "rejected model must not reach prompt");
    assert.deepEqual(prompts.map((call) => {
      const index = calls.indexOf(call);
      const before = calls[index - 1]!;
      assert.equal(before.method, "set_config_option");
      assert.equal(before.sessionId, call.sessionId);
      return before.model;
    }), ["opencode/model-a", "opencode/model-b", "opencode/model-c"]);
  } finally { client.dispose(); }
});

test("an empty model is rejected before creating a session or starting the engine", async () => {
  const client = new OpenCodeAcpClient(process.execPath, process.cwd(), {
    onEvent: () => {}, onPermission: () => {}, onExit: () => {},
  }, [FIXTURE_PATH]);
  try {
    await assert.rejects(
      client.startTurn({ turnId: "empty-model", model: "   ", prompt: "sequence", cwd: process.cwd() }),
      (error: unknown) => error instanceof AcpTurnError
        && error.phase === "before_accept"
        && error.promptSubmitted === false
        && error.sessionId === undefined,
    );
    assert.equal((client as unknown as { child?: unknown }).child, undefined, "empty model must not spawn the engine");
  } finally { client.dispose(); }
});

test("ACP write failure returns send_failed instead of pretending success", async () => {
  const requests: import("./acp.ts").PermissionRequest[] = [];
  const client = new OpenCodeAcpClient(process.execPath, process.cwd(), {
    onEvent: () => {},
    onPermission: (request) => { requests.push(request); },
    onExit: () => {},
  }, [FIXTURE_PATH]);
  try {
    const turn = client.startTurn({ turnId: "t-write-fail", model: "fixture", prompt: "permission-WRITE_FAIL", cwd: process.cwd() });
    const deadline = Date.now() + 5000;
    while (requests.length === 0 && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 10));
    assert.equal(requests.length, 1);
    const child = (client as unknown as { child?: { stdin: { end(): void } } }).child;
    assert.ok(child);
    child.stdin.end();
    const req = requests[0]!;
    const result = await client.answerPermission(req.requestId, "once", "allow", {
      turnId: req.turnId,
      ...(req.toolCallId ? { toolCallId: req.toolCallId } : {}),
      expiresAt: req.expiresAt,
    });
    assert.equal(result, "send_failed");
    await turn.catch(() => {});
  } finally { await client.dispose(); }
});

test("parseBoundedTimeoutMs rejects invalid inputs and enforces upper bounds while constructor validates options", () => {
  assert.deepEqual(ACP_TIMEOUT_LIMITS, {
    init: { defaultMs: 20_000, minMs: 1, maxMs: 60_000 },
    session: { defaultMs: 60_000, minMs: 1, maxMs: 300_000 },
    prompt: { defaultMs: 1_800_000, minMs: 1, maxMs: 7_200_000 },
    cancelGrace: { defaultMs: 5_000, minMs: 1, maxMs: 30_000 },
  });

  const invalidValues: unknown[] = [
    undefined,
    "",
    "   ",
    "0",
    "-5",
    "-1",
    "1.5",
    "NaN",
    "Infinity",
    "100ms",
    "99999999",
    0,
    -1,
    1.5,
    Number.NaN,
    Number.POSITIVE_INFINITY,
    Number.NEGATIVE_INFINITY,
    60_001,
    {},
    null,
  ];
  for (const value of invalidValues) {
    assert.equal(parseBoundedTimeoutMs(value, 20_000, 1, 60_000), 20_000, `expected fallback for ${String(value)}`);
  }
  assert.equal(parseBoundedTimeoutMs(1, 20_000, 1, 60_000), 1);
  assert.equal(parseBoundedTimeoutMs("1", 20_000, 1, 60_000), 1);
  assert.equal(parseBoundedTimeoutMs(" 250 ", 20_000, 1, 60_000), 250);
  assert.equal(parseBoundedTimeoutMs(60_000, 20_000, 1, 60_000), 60_000);

  const client = new OpenCodeAcpClient(process.execPath, process.cwd(), {
    onEvent: () => {}, onPermission: () => {}, onExit: () => {},
  }, [FIXTURE_PATH], {
    initTimeoutMs: 0,
    sessionTimeoutMs: -10,
    promptTimeoutMs: Number.NaN,
    cancelGraceMs: 99_999_999,
  });
  const priv = client as unknown as {
    initTimeoutMs: number;
    sessionTimeoutMs: number;
    promptTimeoutMs: number;
    cancelGraceMs: number;
  };
  assert.equal(priv.initTimeoutMs, ACP_TIMEOUT_LIMITS.init.defaultMs);
  assert.equal(priv.sessionTimeoutMs, ACP_TIMEOUT_LIMITS.session.defaultMs);
  assert.equal(priv.promptTimeoutMs, ACP_TIMEOUT_LIMITS.prompt.defaultMs);
  assert.equal(priv.cancelGraceMs, ACP_TIMEOUT_LIMITS.cancelGrace.defaultMs);
});

for (const stage of ["initialize", "session/load", "session/new", "session/set_config_option"] as const) {
  test(`pre-prompt hang at ${stage}: early cancel returns cancelled without prompt; stage timeout kills child and recovers`, async () => {
    const dir = mkdtempSync(join(tmpdir(), "aster-acp-stage-"));
    const directiveFile = join(dir, "directive.json");
    const traceFile = join(dir, "trace.jsonl");
    try {
      // 1) 早期取消：注入 hangStage，到达该阶段后触发 cancelTurn
      writeFileSync(directiveFile, JSON.stringify({ hangStage: stage, traceFile, consumeOnce: true }), "utf8");
      const client = new OpenCodeAcpClient(process.execPath, dir, {
        onEvent: () => {}, onPermission: () => {}, onExit: () => {},
      }, [FIXTURE_PATH], {
        initTimeoutMs: 5000,
        sessionTimeoutMs: 5000,
        promptTimeoutMs: 5000,
        cancelGraceMs: 60,
      });
      try {
        const prevDirectiveEnv = process.env.ASTER_FIXTURE_DIRECTIVE_FILE;
        process.env.ASTER_FIXTURE_DIRECTIVE_FILE = directiveFile;
        try {
          const turnPromise = client.startTurn({
            turnId: `cancel-${stage}`,
            ...(stage === "session/load" ? { sessionId: "load-sess-1" } : {}),
            model: "fixture",
            prompt: "SHOULD_NOT_PROMPT",
            cwd: dir,
          });
          await waitUntil(() => readJsonLines<{ method?: string }>(traceFile).some((entry) => entry.method === stage), `fixture reached ${stage}`);
          await client.cancelTurn(`cancel-${stage}`);
          const result = await turnPromise;
          assert.equal(result.stopReason, "cancelled");
          assert.equal(result.promptSubmitted, false);
          if (stage === "session/set_config_option") {
            assert.ok(result.sessionId, "config stage already holds sessionId");
          } else {
            assert.equal(result.sessionId, undefined, `stage ${stage} must not fabricate sessionId`);
          }
          const traceMethods = readJsonLines<{ method?: string }>(traceFile).map((entry) => entry.method);
          assert.ok(!traceMethods.includes("session/prompt"), `early cancel at ${stage} must never send session/prompt`);
          assert.equal(client.hasChild(), false, "child must be disposed after grace cancel");

          // 下一轮应可正常恢复执行
          const recovered = await client.startTurn({
            turnId: `recover-after-cancel-${stage}`,
            model: "fixture",
            prompt: "echo",
            cwd: dir,
          });
          assert.equal(recovered.stopReason, "end_turn");
          assert.equal(recovered.promptSubmitted, true);
        } finally {
          if (prevDirectiveEnv === undefined) delete process.env.ASTER_FIXTURE_DIRECTIVE_FILE;
          else process.env.ASTER_FIXTURE_DIRECTIVE_FILE = prevDirectiveEnv;
        }
      } finally {
        await client.dispose();
      }

      // 2) 阶段超时：不取消，触发阶段超时、确认进程退出并恢复下一轮
      const traceFile2 = join(dir, "trace-timeout.jsonl");
      writeFileSync(directiveFile, JSON.stringify({ hangStage: stage, traceFile: traceFile2, consumeOnce: true }), "utf8");
      const timeoutClient = new OpenCodeAcpClient(process.execPath, dir, {
        onEvent: () => {}, onPermission: () => {}, onExit: () => {},
      }, [FIXTURE_PATH], {
        // 夹具在该阶段永久挂起，400ms 仍能证明“阶段超时”语义；
        // 110ms 在 Windows 负载下会先把正常的进程启动误判成超时。
        initTimeoutMs: 400,
        sessionTimeoutMs: 400,
        promptTimeoutMs: 5000,
        cancelGraceMs: 60,
      });
      const prevDirectiveEnv2 = process.env.ASTER_FIXTURE_DIRECTIVE_FILE;
      process.env.ASTER_FIXTURE_DIRECTIVE_FILE = directiveFile;
      try {
        await assert.rejects(
          timeoutClient.startTurn({
            turnId: `timeout-${stage}`,
            ...(stage === "session/load" ? { sessionId: "load-sess-2" } : {}),
            model: "fixture",
            prompt: "SHOULD_NOT_PROMPT",
            cwd: dir,
          }),
          (error: unknown) => error instanceof AcpTurnError
            && error.phase === "before_accept"
            && error.promptSubmitted === false
            && error.message.includes(stage)
            && error.message.includes("超时"),
        );
        const traceEntries = readJsonLines<{ pid?: number; method?: string }>(traceFile2);
        const childPid = traceEntries.find((e) => typeof e.pid === "number")?.pid;
        assert.ok(childPid, "expected fixture PID recorded");
        assert.equal(isPidAlive(childPid), false, "timed-out child must already be terminated");
        assert.ok(!traceEntries.some((e) => e.method === "session/prompt"), "timed-out pre-prompt turn must never prompt");

        const recovered = await timeoutClient.startTurn({
          turnId: `recover-after-timeout-${stage}`,
          model: "fixture",
          prompt: "echo",
          cwd: dir,
        });
        assert.equal(recovered.stopReason, "end_turn");
      } finally {
        if (prevDirectiveEnv2 === undefined) delete process.env.ASTER_FIXTURE_DIRECTIVE_FILE;
        else process.env.ASTER_FIXTURE_DIRECTIVE_FILE = prevDirectiveEnv2;
        await timeoutClient.dispose();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
}

test("prompt total timeout covers hung prompt and hung permission without ever allowing", async () => {
  const dir = mkdtempSync(join(tmpdir(), "aster-acp-prompt-timeout-"));
  const traceFile = join(dir, "trace.jsonl");
  const prevTrace = process.env.ASTER_FIXTURE_TRACE_FILE;
  process.env.ASTER_FIXTURE_TRACE_FILE = traceFile;
  try {
    const permissions: import("./acp.ts").PermissionRequest[] = [];
    const client = new OpenCodeAcpClient(process.execPath, dir, {
      onEvent: () => {},
      onPermission: (req) => permissions.push(req),
      onExit: () => {},
    }, [FIXTURE_PATH], {
      initTimeoutMs: 2000,
      sessionTimeoutMs: 2000,
      promptTimeoutMs: 180,
      cancelGraceMs: 60,
    });
    try {
      await assert.rejects(
        client.startTurn({ turnId: "t-hang-perm", model: "fixture", prompt: "permission-hang", cwd: dir }),
        (error: unknown) => error instanceof AcpTurnError
          && error.phase === "unknown"
          && error.promptSubmitted === true
          && Boolean(error.sessionId)
          && error.message.includes("session/prompt")
          && error.message.includes("超时"),
      );
      assert.equal(permissions.length, 1);
      const trace = readJsonLines<{ responseId?: number; result?: { outcome?: { outcome?: string } } }>(traceFile);
      assert.ok(
        !trace.some((entry) => entry.result?.outcome?.outcome === "selected"),
        "prompt timeout must never select/allow a pending permission",
      );

      // 下一轮应可恢复
      const ok = await client.startTurn({ turnId: "t-after-perm-timeout", model: "fixture", prompt: "echo", cwd: dir });
      assert.equal(ok.stopReason, "end_turn");
    } finally {
      await client.dispose();
    }
  } finally {
    if (prevTrace === undefined) delete process.env.ASTER_FIXTURE_TRACE_FILE;
    else process.env.ASTER_FIXTURE_TRACE_FILE = prevTrace;
    rmSync(dir, { recursive: true, force: true });
  }
});

test("crash after output preserves producedOutput, toolEvents and unknown phase", async () => {
  const exits: Error[] = [];
  const events: import("../../../packages/protocol/src/index.ts").DaemonEvent[] = [];
  const client = new OpenCodeAcpClient(process.execPath, process.cwd(), {
    onEvent: (_id, event) => events.push(event),
    onPermission: () => {},
    onExit: (err) => exits.push(err),
  }, [FIXTURE_PATH]);
  try {
    await assert.rejects(
      client.startTurn({ turnId: "t-crash-output", model: "fixture", prompt: "crash-after-output", cwd: process.cwd() }),
      (error: unknown) => error instanceof AcpTurnError
        && error.phase === "unknown"
        && error.promptSubmitted === true
        && error.producedOutput === true
        && Boolean(error.sessionId),
    );
    assert.ok(events.some((event) => event.type === "tool.upsert"), "normal turn must emit tool.upsert before crash");
    assert.equal(exits.length, 1);
  } finally {
    await client.dispose();
  }

  // plan ??? toolEvents ? processExited ????????? TurnContext ????
  const planClient = new OpenCodeAcpClient(process.execPath, process.cwd(), {
    onEvent: () => {},
    onPermission: () => {},
    onExit: () => {},
  }, [FIXTURE_PATH], { plan: true });
  try {
    await assert.rejects(
      planClient.startTurn({ turnId: "t-plan-crash-output", model: "fixture", prompt: "crash-after-output", cwd: process.cwd() }),
      (error: unknown) => error instanceof AcpTurnError
        && error.phase === "unknown"
        && error.promptSubmitted === true
        && error.producedOutput === true
        && error.toolEvents >= 1
        && Boolean(error.sessionId),
    );
  } finally {
    await planClient.dispose();
  }
});

test("dispose kills entire child+grandchild tree before resolving and concurrent dispose shares single promise", async () => {
  const dir = mkdtempSync(join(tmpdir(), "aster-acp-tree-"));
  const pidFile = join(dir, "pids.jsonl");
  try {
    const client = new OpenCodeAcpClient(process.execPath, dir, {
      onEvent: () => {}, onPermission: () => {}, onExit: () => {},
    }, [FIXTURE_PATH], {
      cancelGraceMs: 5000,
    });
    const turnPromise = client.startTurn({
      turnId: "t-tree",
      model: "fixture",
      prompt: `wait-tree:${pidFile}`,
      cwd: dir,
    });
    await waitUntil(() => {
      const rows = readJsonLines<{ role: string; pid: number }>(pidFile);
      return rows.some((r) => r.role === "root")
        && rows.some((r) => r.role === "child")
        && rows.some((r) => r.role === "grandchild");
    }, "root/child/grandchild PIDs recorded");

    const rows = readJsonLines<{ role: string; pid: number }>(pidFile);
    assert.ok(rows.every((r) => isPidAlive(r.pid)), "all three processes should be alive before dispose");

    const d1 = client.dispose("manual dispose");
    const d2 = client.dispose("concurrent dispose");
    assert.strictEqual(d1, d2, "concurrent dispose() calls must share the exact same Promise");
    await d1;

    // dispose 返回时刻即验证全树退出，不使用慢轮询掩盖未收敛。
    for (const row of rows) {
      assert.equal(isPidAlive(row.pid), false, `process ${row.role} (${row.pid}) must already be dead when dispose() resolves`);
    }
    await assert.rejects(turnPromise, (error: unknown) => error instanceof AcpTurnError && error.phase === "unknown");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("unkillable process fault injection fails dispose explicitly, marks tainted and refuses subsequent reuse", async () => {
  let leakedPid: number | undefined;
  let leakedChild: import("node:child_process").ChildProcessWithoutNullStreams | undefined;
  const client = new OpenCodeAcpClient(process.execPath, process.cwd(), {
    onEvent: () => {}, onPermission: () => {}, onExit: () => {},
  }, [FIXTURE_PATH], {
    terminateTimeoutMs: 80,
    terminateOptions: {
      timeoutMs: 80,
      posixGraceMs: 20,
      winKill: async () => {},
      posixSignal: () => {},
    },
  });
  const turn = client.startTurn({ turnId: "t-unkillable", model: "fixture", prompt: "wait", cwd: process.cwd() });
  await waitUntil(() => client.hasChild(), "child spawned");
  leakedChild = (client as unknown as { child?: import("node:child_process").ChildProcessWithoutNullStreams }).child;
  leakedPid = leakedChild?.pid;
  assert.ok(leakedChild && leakedPid);

  try {
    await assert.rejects(
      client.dispose("force-fail"),
      /未在 80ms 内确认退出/,
    );
    assert.equal(client.isTainted(), true);
    await assert.rejects(turn, (error: unknown) => error instanceof AcpTurnError && error.message.includes("未在 80ms 内确认退出"));
    await assert.rejects(
      client.startTurn({ turnId: "t-reuse-tainted", model: "fixture", prompt: "echo", cwd: process.cwd() }),
      /未在 80ms 内确认退出/,
    );
    await assert.rejects(client.dispose("reuse-dispose"), /未在 80ms 内确认退出/);
  } finally {
    if (leakedChild) {
      await terminateChildTree(leakedChild).catch(() => {});
    }
    if (leakedPid) {
      assert.equal(isPidAlive(leakedPid), false);
    }
  }
});

test("runCommand timeout terminates child+grandchild tree and preserves original timeout error", async () => {
  const dir = mkdtempSync(join(tmpdir(), "aster-runcmd-tree-"));
  const pidFile = join(dir, "runcmd-pids.jsonl");
  const script = [
    "import { spawn } from 'node:child_process';",
    "import { appendFileSync } from 'node:fs';",
    `appendFileSync(${JSON.stringify(pidFile)}, JSON.stringify({ role: 'parent', pid: process.pid }) + '\\n');`,
    `spawn(process.execPath, ['-e', ${JSON.stringify(`require('fs').appendFileSync(${JSON.stringify(pidFile)}, JSON.stringify({ role: 'child', pid: process.pid }) + '\\n'); setInterval(() => {}, 1000);`)}], { stdio: 'ignore', windowsHide: true });`,
    "setInterval(() => {}, 1000);",
  ].join(" ");
  try {
    await assert.rejects(
      runCommand(process.execPath, ["--input-type=module", "-e", script], 150),
      /执行超时/,
    );
    const rows = readJsonLines<{ role: string; pid: number }>(pidFile);
    for (const row of rows) {
      assert.equal(isPidAlive(row.pid), false, `runCommand child ${row.role} (${row.pid}) must be dead on timeout rejection`);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("stale child stdout/close events and unknown cancelTurn do not pollute new generation", async () => {
  const exits: Error[] = [];
  const client = new OpenCodeAcpClient(process.execPath, process.cwd(), {
    onEvent: () => {}, onPermission: () => {}, onExit: (e) => exits.push(e),
  }, [FIXTURE_PATH]);
  try {
    const t1 = client.startTurn({ turnId: "t-gen1", model: "fixture", prompt: "wait", cwd: process.cwd() });
    await waitUntil(() => client.hasChild(), "gen1 child started");
    const oldChild = (client as unknown as { child?: import("node:child_process").ChildProcessWithoutNullStreams }).child!;
    await client.cancelTurn("unknown-turn-id");
    await client.dispose("end gen1");
    await assert.rejects(t1);

    const t2 = client.startTurn({ turnId: "t-gen2", model: "fixture", prompt: "wait", cwd: process.cwd() });
    await waitUntil(() => client.hasChild(), "gen2 child started");
    // 注入旧代次子进程的迟到 stdout / close，不得破坏新代次。
    oldChild.stdout.emit("data", Buffer.from(JSON.stringify({ jsonrpc: "2.0", id: 99999, result: {} }) + "\n"));
    oldChild.emit("close", 1);
    await new Promise((resolve) => setTimeout(resolve, 40));
    assert.equal(client.hasChild(), true, "stale child close must not kill new generation");

    await client.cancelTurn("t-gen2");
    const res2 = await t2;
    assert.equal(res2.stopReason, "cancelled");

    // 未知 turnId 取消不会预先污染后续同名或新轮次
    await client.cancelTurn("future-turn");
    const res3 = await client.startTurn({ turnId: "future-turn", model: "fixture", prompt: "echo", cwd: process.cwd() });
    assert.equal(res3.stopReason, "end_turn");
  } finally {
    await client.dispose();
  }
});

test("rework1-1: hanging winKill/late winKill settles within bounded deadline, keeps tainted and refuses reuse", async () => {
  // 1a) winKill 永不返回：必须在 timeoutMs 附近明确 reject 并置 tainted
  let leakedChild: import("node:child_process").ChildProcessWithoutNullStreams | undefined;
  let leakedPid: number | undefined;
  let releaseLateWinKill: (() => void) | undefined;
  let winKillCalls = 0;
  const client = new OpenCodeAcpClient(process.execPath, process.cwd(), {
    onEvent: () => {}, onPermission: () => {}, onExit: () => {},
  }, [FIXTURE_PATH], {
    terminateTimeoutMs: 80,
    terminateOptions: {
      timeoutMs: 80,
      posixGraceMs: 20,
      winKill: () => {
        winKillCalls += 1;
        if (winKillCalls === 1) return new Promise<void>(() => {});
        return new Promise<void>((resolve) => {
          releaseLateWinKill = resolve;
          setTimeout(resolve, 220).unref();
        });
      },
      posixSignal: () => {},
    },
  });
  try {
    const turn = client.startTurn({ turnId: "t-winkill-hang", model: "fixture", prompt: "wait", cwd: process.cwd() });
    await waitUntil(() => client.hasChild(), "child spawned for hang winKill");
    leakedChild = (client as unknown as { child?: import("node:child_process").ChildProcessWithoutNullStreams }).child;
    leakedPid = leakedChild?.pid;
    assert.ok(leakedChild && leakedPid);

    const startedAt = Date.now();
    await assert.rejects(
      client.dispose("hang-winkill"),
      /超时|未在 \d+ms 内确认退出/,
    );
    const elapsedMs = Date.now() - startedAt;
    assert.ok(elapsedMs < 300, `dispose with hanging winKill must settle near 80ms, took ${elapsedMs}ms`);
    assert.equal(client.isTainted(), true);
    await assert.rejects(turn, (error: unknown) => error instanceof AcpTurnError);
    await assert.rejects(
      client.startTurn({ turnId: "t-reuse-after-hang-winkill", model: "fixture", prompt: "echo", cwd: process.cwd() }),
      /超时|未在 \d+ms 内确认退出/,
    );
  } finally {
    if (leakedChild) await terminateChildTree(leakedChild).catch(() => {});
    if (leakedPid) assert.equal(isPidAlive(leakedPid), false);
  }

  // 1b) winKill 在期限后迟到 resolve，绝不能解锁已 tainted 的实例
  const lateClient = new OpenCodeAcpClient(process.execPath, process.cwd(), {
    onEvent: () => {}, onPermission: () => {}, onExit: () => {},
  }, [FIXTURE_PATH], {
    terminateTimeoutMs: 70,
    terminateOptions: {
      timeoutMs: 70,
      posixGraceMs: 20,
      winKill: () => new Promise<void>((resolve) => {
        setTimeout(resolve, 180).unref();
      }),
      posixSignal: () => {},
    },
  });
  let lateChild: import("node:child_process").ChildProcessWithoutNullStreams | undefined;
  let latePid: number | undefined;
  try {
    const turn = lateClient.startTurn({ turnId: "t-late-winkill", model: "fixture", prompt: "wait", cwd: process.cwd() });
    await waitUntil(() => lateClient.hasChild(), "child spawned for late winKill");
    lateChild = (lateClient as unknown as { child?: import("node:child_process").ChildProcessWithoutNullStreams }).child;
    latePid = lateChild?.pid;
    const t0 = Date.now();
    await assert.rejects(lateClient.dispose("late-winkill"), /超时|未在 \d+ms 内确认退出/);
    const elapsed = Date.now() - t0;
    assert.ok(elapsed < 220, `late winKill must reject near 70ms, took ${elapsed}ms`);
    assert.equal(lateClient.isTainted(), true);
    await assert.rejects(turn);
    // 等待迟到的 winKill 结算后，tainted 仍保持锁定
    await new Promise((resolve) => setTimeout(resolve, 200));
    assert.equal(lateClient.isTainted(), true, "late winKill resolution must never untaint client");
    await assert.rejects(
      lateClient.startTurn({ turnId: "t-after-late-winkill", model: "fixture", prompt: "echo", cwd: process.cwd() }),
      /超时|未在 \d+ms 内确认退出/,
    );
  } finally {
    void releaseLateWinKill;
    if (lateChild) await terminateChildTree(lateChild).catch(() => {});
    if (latePid) assert.equal(isPidAlive(latePid), false);
  }
});

test("rework1-2: tree kill error is never swallowed when root closes while detached grandchild stays alive", async () => {
  const dir = mkdtempSync(join(tmpdir(), "aster-rework1-gc-"));
  const gcPidFile = join(dir, "gc-pid.txt");
  let gcPid: number | undefined;
  const rootScript = [
    "import { spawn } from 'node:child_process';",
    "import { writeFileSync } from 'node:fs';",
    `const gc = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore', detached: true, windowsHide: true });`,
    "gc.unref();",
    `writeFileSync(${JSON.stringify(gcPidFile)}, String(gc.pid), 'utf8');`,
    "setInterval(() => {}, 1000);",
  ].join(" ");
  const root = spawn(process.execPath, ["--input-type=module", "-e", rootScript], {
    stdio: ["pipe", "pipe", "pipe"],
    windowsHide: true,
    ...(process.platform !== "win32" ? { detached: true } : {}),
  });
  try {
    await waitUntil(() => {
      try {
        const raw = readFileSync(gcPidFile, "utf8").trim();
        if (/^\d+$/.test(raw)) {
          gcPid = Number(raw);
          return true;
        }
      } catch { /* ignore */ }
      return false;
    }, "detached grandchild pid written");
    assert.ok(gcPid && isPidAlive(gcPid), "grandchild must be alive before kill");

    await assert.rejects(
      terminateChildTree(root, {
        timeoutMs: 500,
        winKill: async (pid) => {
          try { process.kill(pid, "SIGKILL"); } catch { /* ignore */ }
          throw new Error("injected partial tree kill failure");
        },
        posixSignal: (pid) => {
          try { process.kill(pid, "SIGKILL"); } catch { /* ignore */ }
          throw new Error("injected partial posix kill failure");
        },
      }),
      /injected partial (?:tree|posix) kill failure/,
    );
    assert.equal(isPidAlive(gcPid), true, "grandchild should still be alive in this negative test before explicit cleanup");
  } finally {
    await terminateChildTree(root).catch(() => {});
    if (gcPid && isPidAlive(gcPid)) {
      try { process.kill(gcPid, "SIGKILL"); } catch { /* ignore */ }
      await waitUntil(() => !isPidAlive(gcPid!), "grandchild cleaned up by test");
    }
    if (gcPid) assert.equal(isPidAlive(gcPid), false, "test must clean up its own detached grandchild");
    rmSync(dir, { recursive: true, force: true });
  }
});

test("rework1-3: early cancel racing with tainted dispose still returns cancelled without retry while tainting client", async () => {
  const dir = mkdtempSync(join(tmpdir(), "aster-rework1-cancel-taint-"));
  const directiveFile = join(dir, "directive.json");
  const traceFile = join(dir, "trace.jsonl");
  let leakedChild: import("node:child_process").ChildProcessWithoutNullStreams | undefined;
  let leakedPid: number | undefined;
  writeFileSync(directiveFile, JSON.stringify({ hangStage: "session/new", traceFile, consumeOnce: true }), "utf8");
  const client = new OpenCodeAcpClient(process.execPath, dir, {
    onEvent: () => {}, onPermission: () => {}, onExit: () => {},
  }, [FIXTURE_PATH], {
    initTimeoutMs: 5000,
    sessionTimeoutMs: 5000,
    promptTimeoutMs: 5000,
    cancelGraceMs: 40,
    terminateTimeoutMs: 60,
    terminateOptions: {
      timeoutMs: 60,
      posixGraceMs: 20,
      winKill: async () => {},
      posixSignal: () => {},
    },
  });
  const prevEnv = process.env.ASTER_FIXTURE_DIRECTIVE_FILE;
  process.env.ASTER_FIXTURE_DIRECTIVE_FILE = directiveFile;
  try {
    const turnPromise = client.startTurn({
      turnId: "t-early-cancel-taint",
      model: "fixture",
      prompt: "SHOULD_NOT_PROMPT",
      cwd: dir,
    });
    await waitUntil(() => readJsonLines<{ method?: string }>(traceFile).some((entry) => entry.method === "session/new"), "reached session/new");
    leakedChild = (client as unknown as { child?: import("node:child_process").ChildProcessWithoutNullStreams }).child;
    leakedPid = leakedChild?.pid;
    await client.cancelTurn("t-early-cancel-taint");
    const result = await turnPromise;
    assert.equal(result.stopReason, "cancelled");
    assert.equal(result.promptSubmitted, false);
    assert.equal(result.producedOutput, false);
    assert.equal(result.toolEvents, 0);
    assert.equal(result.sessionId, undefined);
    assert.equal(client.isTainted(), true, "client must still be marked tainted after failed dispose");
    await assert.rejects(
      client.startTurn({ turnId: "t-reuse-after-cancel-taint", model: "fixture", prompt: "echo", cwd: dir }),
      /未在 60ms 内确认退出/,
    );
  } finally {
    if (prevEnv === undefined) delete process.env.ASTER_FIXTURE_DIRECTIVE_FILE;
    else process.env.ASTER_FIXTURE_DIRECTIVE_FILE = prevEnv;
    if (leakedChild) await terminateChildTree(leakedChild).catch(() => {});
    if (leakedPid) assert.equal(isPidAlive(leakedPid), false);
    rmSync(dir, { recursive: true, force: true });
  }
});
test("rework1-4: hanging taskkill helper process is terminated itself within deadline and taints client", async () => {
  let helperPid: number | undefined;
  let leakedChild: import("node:child_process").ChildProcessWithoutNullStreams | undefined;
  let leakedPid: number | undefined;
  const client = new OpenCodeAcpClient(process.execPath, process.cwd(), {
    onEvent: () => {}, onPermission: () => {}, onExit: () => {},
  }, [FIXTURE_PATH], {
    terminateTimeoutMs: 90,
    terminateOptions: {
      timeoutMs: 90,
      platform: "win32",
      spawnTaskkill: () => {
        const helper = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], {
          stdio: ["ignore", "pipe", "pipe"],
          windowsHide: true,
        });
        helperPid = helper.pid;
        return helper;
      },
    },
  });
  try {
    const turn = client.startTurn({ turnId: "t-helper-hang", model: "fixture", prompt: "wait", cwd: process.cwd() });
    await waitUntil(() => client.hasChild(), "child spawned for helper hang");
    leakedChild = (client as unknown as { child?: import("node:child_process").ChildProcessWithoutNullStreams }).child;
    leakedPid = leakedChild?.pid;
    assert.ok(leakedChild && leakedPid);

    const startedAt = Date.now();
    await assert.rejects(
      client.dispose("helper-hang"),
      /taskkill 超时（90ms）/,
    );
    const elapsedMs = Date.now() - startedAt;
    assert.ok(elapsedMs < 300, `hanging taskkill helper must settle near 90ms, took ${elapsedMs}ms`);
    assert.ok(helperPid, "helper process must have been spawned");
    await waitUntil(() => !isPidAlive(helperPid!), "hanging taskkill helper must be killed");
    assert.equal(isPidAlive(helperPid!), false);
    assert.equal(client.isTainted(), true);
    await assert.rejects(turn);
  } finally {
    if (helperPid && isPidAlive(helperPid)) {
      try { process.kill(helperPid, "SIGKILL"); } catch { /* ignore */ }
    }
    if (leakedChild) await terminateChildTree(leakedChild).catch(() => {});
    if (leakedPid) assert.equal(isPidAlive(leakedPid), false);
  }
});

test("rework1-5: POSIX non-ESRCH group kill failure is never masked by root exit while ESRCH allows clean exit", async () => {
  // 5a) EPERM on -child.pid kills root via fallback but MUST still reject
  const rootPerm = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], {
    stdio: ["pipe", "pipe", "pipe"],
    windowsHide: true,
  });
  try {
    await assert.rejects(
      terminateChildTree(rootPerm, {
        platform: "linux",
        timeoutMs: 300,
        posixGraceMs: 50,
        posixKill: (_pid, _sig) => {
          const err = new Error("Operation not permitted") as NodeJS.ErrnoException;
          err.code = "EPERM";
          throw err;
        },
      }),
      /Operation not permitted/,
    );
  } finally {
    await terminateChildTree(rootPerm).catch(() => {});
    if (rootPerm.pid) assert.equal(isPidAlive(rootPerm.pid), false);
  }

  // 5b) ESRCH on -child.pid (process group already gone) succeeds cleanly once root exits
  const rootEsrch = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], {
    stdio: ["pipe", "pipe", "pipe"],
    windowsHide: true,
  });
  try {
    await terminateChildTree(rootEsrch, {
      platform: "linux",
      timeoutMs: 300,
      posixGraceMs: 50,
      posixKill: (_pid, _sig) => {
        const err = new Error("No such process") as NodeJS.ErrnoException;
        err.code = "ESRCH";
        throw err;
      },
    });
    if (rootEsrch.pid) {
      await waitUntil(() => !isPidAlive(rootEsrch.pid!), "rootEsrch exited");
    }
  } finally {
    await terminateChildTree(rootEsrch).catch(() => {});
  }
});

test("rework1-6: cancel+tainted race preserves sessionId/promptSubmitted/producedOutput facts per stage", async () => {
  // Pre-prompt (initialize, session/load, session/set_config_option) and post-prompt (session/prompt)
  for (const stage of ["initialize", "session/load", "session/set_config_option"] as const) {
    const dir = mkdtempSync(join(tmpdir(), "aster-rework1-stage-taint-"));
    const directiveFile = join(dir, "directive.json");
    const traceFile = join(dir, "trace.jsonl");
    let leakedChild: import("node:child_process").ChildProcessWithoutNullStreams | undefined;
    let leakedPid: number | undefined;
    writeFileSync(directiveFile, JSON.stringify({ hangStage: stage, traceFile, consumeOnce: true }), "utf8");
    const client = new OpenCodeAcpClient(process.execPath, dir, {
      onEvent: () => {}, onPermission: () => {}, onExit: () => {},
    }, [FIXTURE_PATH], {
      initTimeoutMs: 5000,
      sessionTimeoutMs: 5000,
      promptTimeoutMs: 5000,
      cancelGraceMs: 35,
      terminateTimeoutMs: 50,
      terminateOptions: { timeoutMs: 50, posixGraceMs: 20, winKill: async () => {}, posixSignal: () => {} },
    });
    const prevEnv = process.env.ASTER_FIXTURE_DIRECTIVE_FILE;
    process.env.ASTER_FIXTURE_DIRECTIVE_FILE = directiveFile;
    try {
      const turnPromise = client.startTurn({
        turnId: `t-cancel-taint-${stage}`,
        ...(stage === "session/load" ? { sessionId: "load-taint-sess" } : {}),
        model: "fixture",
        prompt: "SHOULD_NOT_PROMPT",
        cwd: dir,
      });
      await waitUntil(() => readJsonLines<{ method?: string }>(traceFile).some((entry) => entry.method === stage), `stage ${stage}`);
      leakedChild = (client as unknown as { child?: import("node:child_process").ChildProcessWithoutNullStreams }).child;
      leakedPid = leakedChild?.pid;
      await client.cancelTurn(`t-cancel-taint-${stage}`);
      const res = await turnPromise;
      assert.equal(res.stopReason, "cancelled");
      assert.equal(res.promptSubmitted, false);
      if (stage === "session/set_config_option") assert.ok(res.sessionId);
      else assert.equal(res.sessionId, undefined);
      assert.equal(client.isTainted(), true);
    } finally {
      if (prevEnv === undefined) delete process.env.ASTER_FIXTURE_DIRECTIVE_FILE;
      else process.env.ASTER_FIXTURE_DIRECTIVE_FILE = prevEnv;
      if (leakedChild) await terminateChildTree(leakedChild).catch(() => {});
      if (leakedPid) assert.equal(isPidAlive(leakedPid), false);
      rmSync(dir, { recursive: true, force: true });
    }
  }

  // Post-prompt cancel + tainted dispose: preserves promptSubmitted=true & sessionId
  const dir = mkdtempSync(join(tmpdir(), "aster-rework1-prompt-taint-"));
  const directiveFile = join(dir, "directive.json");
  const traceFile = join(dir, "trace.jsonl");
  writeFileSync(directiveFile, JSON.stringify({ ignoreCancel: true, traceFile, consumeOnce: true }), "utf8");
  const prevEnv = process.env.ASTER_FIXTURE_DIRECTIVE_FILE;
  process.env.ASTER_FIXTURE_DIRECTIVE_FILE = directiveFile;
  let leakedChild: import("node:child_process").ChildProcessWithoutNullStreams | undefined;
  let leakedPid: number | undefined;
  const client = new OpenCodeAcpClient(process.execPath, dir, {
    onEvent: () => {}, onPermission: () => {}, onExit: () => {},
  }, [FIXTURE_PATH], {
    cancelGraceMs: 35,
    terminateTimeoutMs: 50,
    terminateOptions: { timeoutMs: 50, posixGraceMs: 20, winKill: async () => {}, posixSignal: () => {} },
  });
  try {
    const turnPromise = client.startTurn({
      turnId: "t-prompt-cancel-taint",
      model: "fixture",
      prompt: "wait-ignore-cancel",
      cwd: dir,
    });
    await waitUntil(() => readJsonLines<{ method?: string }>(traceFile).some((entry) => entry.method === "session/prompt"), "reached session/prompt");
    leakedChild = (client as unknown as { child?: import("node:child_process").ChildProcessWithoutNullStreams }).child;
    leakedPid = leakedChild?.pid;
    await client.cancelTurn("t-prompt-cancel-taint");
    const res = await turnPromise;
    assert.equal(res.stopReason, "cancelled");
    assert.equal(res.promptSubmitted, true, "post-prompt cancel+taint must preserve promptSubmitted=true");
    assert.ok(res.sessionId, "post-prompt cancel+taint must preserve sessionId");
    assert.equal(client.isTainted(), true);
  } finally {
    if (prevEnv === undefined) delete process.env.ASTER_FIXTURE_DIRECTIVE_FILE;
    else process.env.ASTER_FIXTURE_DIRECTIVE_FILE = prevEnv;
    if (leakedChild) await terminateChildTree(leakedChild).catch(() => {});
    if (leakedPid) assert.equal(isPidAlive(leakedPid), false);
    rmSync(dir, { recursive: true, force: true });
  }
});
// hardening-late-error-test
test("hardening-1: runTaskkill absorbs late killer errors after timeout until close in independent subprocess without crash or double settle", async () => {
  const dir = mkdtempSync(join(tmpdir(), "aster-hardening-late-err-"));
  const runnerPath = join(dir, "runner.mts");
  const acpUrl = pathToFileURL(fileURLToPath(new URL("./acp.ts", import.meta.url))).href;
  const processUrl = pathToFileURL(fileURLToPath(new URL("./process.ts", import.meta.url))).href;
  const fixturePath = FIXTURE_PATH;

  const runnerScript = [
    'import assert from "node:assert/strict";',
    'import { spawn } from "node:child_process";',
    'import { EventEmitter } from "node:events";',
    'import { PassThrough } from "node:stream";',
    `const { AcpTurnError, OpenCodeAcpClient } = await import(${JSON.stringify(acpUrl)});`,
    `const { terminateChildTree } = await import(${JSON.stringify(processUrl)});`,
    `const FIXTURE_PATH = ${JSON.stringify(fixturePath)};`,
    'const waitUntil = async (fn, label, timeoutMs = 5000) => {',
    '  const deadline = Date.now() + timeoutMs;',
    '  while (Date.now() < deadline) {',
    '    if (await fn()) return;',
    '    await new Promise((r) => setTimeout(r, 15));',
    '  }',
    '  throw new Error("Timed out: " + label);',
    '};',
    '',
    '// Case 1: Full OpenCodeAcpClient dispose timeout + late killer errors before close',
    'let c1Killer;',
    'let c1LateErrorsEmitted = 0;',
    'let c1CloseEmitted = false;',
    'let c1ListenerCountAtLateErr = -1;',
    'const c1Settlements = [];',
    'const client = new OpenCodeAcpClient(process.execPath, process.cwd(), {',
    '  onEvent: () => {}, onPermission: () => {}, onExit: () => {},',
    '}, [FIXTURE_PATH], {',
    '  terminateTimeoutMs: 25,',
    '  terminateOptions: {',
    '    timeoutMs: 25,',
    '    platform: "win32",',
    '    spawnTaskkill: () => {',
    '      const killer = new EventEmitter();',
    '      killer.stdout = new PassThrough();',
    '      killer.stderr = new PassThrough();',
    '      killer.kill = () => {',
    '        setTimeout(() => {',
    '          c1ListenerCountAtLateErr = killer.listenerCount("error");',
    '          c1LateErrorsEmitted += 1;',
    '          killer.emit("error", new Error("late async killer error #1"));',
    '        }, 15);',
    '        setTimeout(() => {',
    '          c1LateErrorsEmitted += 1;',
    '          killer.emit("error", new Error("late async killer error #2"));',
    '        }, 25);',
    '        setTimeout(() => {',
    '          c1CloseEmitted = true;',
    '          killer.emit("close", 1);',
    '        }, 45);',
    '        return true;',
    '      };',
    '      c1Killer = killer;',
    '      return killer;',
    '    },',
    '  },',
    '});',
    'const turnPromise = client.startTurn({ turnId: "t-hardening-1", model: "fixture", prompt: "wait", cwd: process.cwd() });',
    'const turnCatch = turnPromise.then(() => null, (err) => err);',
    'await waitUntil(() => client.hasChild(), "c1 child spawned");',
    'const c1Child = client.child;',
    'try {',
    '  const disposePromise = client.dispose("hardening-late-error");',
    '  disposePromise.then(',
    '    () => c1Settlements.push({ kind: "resolve" }),',
    '    (err) => c1Settlements.push({ kind: "reject", message: err instanceof Error ? err.message : String(err) }),',
    '  );',
    '  await assert.rejects(disposePromise, /taskkill 超时（25ms）/);',
    '  await new Promise((r) => setTimeout(r, 80));',
    '  assert.equal(c1Settlements.length, 1, "dispose must settle exactly once");',
    '  assert.equal(c1Settlements[0].kind, "reject");',
    '  assert.match(c1Settlements[0].message, /taskkill 超时（25ms）/);',
    '  assert.equal(c1LateErrorsEmitted, 2);',
    '  assert.ok(c1ListenerCountAtLateErr >= 1, "error listener must remain attached until close");',
    '  assert.equal(c1CloseEmitted, true);',
    '  assert.equal(c1Killer.listenerCount("error"), 0, "error listener should be detached after close");',
    '  assert.equal(client.isTainted(), true);',
    '  const turnErr = await turnCatch;',
    '  assert.ok(turnErr instanceof AcpTurnError);',
    '  let reuseBlocked = false;',
    '  try {',
    '    await client.startTurn({ turnId: "t-hardening-reuse", model: "fixture", prompt: "echo", cwd: process.cwd() });',
    '  } catch (err) {',
    '    reuseBlocked = /taskkill 超时（25ms）/.test(err instanceof Error ? err.message : String(err));',
    '  }',
    '  assert.equal(reuseBlocked, true, "tainted slot must remain locked with original timeout reason");',
    '} finally {',
    '  if (c1Child) await terminateChildTree(c1Child).catch(() => {});',
    '}',
    '',
    '// Case 2: Direct terminateChildTree with synchronous error inside killer.kill() + late async error + close(0)',
    'const dummy = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: ["pipe", "pipe", "pipe"], windowsHide: true });',
    'const c2Settlements = [];',
    'let c2Killer;',
    'let c2ListenerBeforeClose = -1;',
    'try {',
    '  const killPromise = terminateChildTree(dummy, {',
    '    timeoutMs: 25,',
    '    platform: "win32",',
    '    spawnTaskkill: () => {',
    '      const killer = new EventEmitter();',
    '      killer.stdout = new PassThrough();',
    '      killer.stderr = new PassThrough();',
    '      killer.kill = () => {',
    '        killer.emit("error", new Error("sync error inside killer.kill"));',
    '        setTimeout(() => {',
    '          c2ListenerBeforeClose = killer.listenerCount("error");',
    '          killer.emit("error", new Error("late async error after sync error"));',
    '        }, 15);',
    '        setTimeout(() => {',
    '          killer.emit("close", 0);',
    '        }, 40);',
    '        return true;',
    '      };',
    '      c2Killer = killer;',
    '      return killer;',
    '    },',
    '  });',
    '  killPromise.then(',
    '    () => c2Settlements.push({ kind: "resolve" }),',
    '    (err) => c2Settlements.push({ kind: "reject", message: err instanceof Error ? err.message : String(err) }),',
    '  );',
    '  await assert.rejects(killPromise, /taskkill 超时（25ms）/);',
    '  await new Promise((r) => setTimeout(r, 70));',
    '  assert.equal(c2Settlements.length, 1, "terminateChildTree must settle exactly once");',
    '  assert.match(c2Settlements[0].message, /taskkill 超时（25ms）/);',
    '  assert.ok(!c2Settlements[0].message.includes("sync error inside killer.kill"));',
    '  assert.ok(c2ListenerBeforeClose >= 1);',
    '  assert.equal(c2Killer.listenerCount("error"), 0);',
    '} finally {',
    '  await terminateChildTree(dummy).catch(() => {});',
    '}',
    'console.log(JSON.stringify({',
    '  ok: true,',
    '  case1: {',
    '    settlements: c1Settlements.length,',
    '    firstError: c1Settlements[0].message,',
    '    lateErrorsEmitted: c1LateErrorsEmitted,',
    '    listenerCountAtLateErr: c1ListenerCountAtLateErr,',
    '    closedObserved: c1CloseEmitted,',
    '    isTainted: client.isTainted(),',
    '  },',
    '  case2: {',
    '    settlements: c2Settlements.length,',
    '    firstError: c2Settlements[0].message,',
    '    listenerBeforeClose: c2ListenerBeforeClose,',
    '  },',
    '}));',
  ].join("\n");

  writeFileSync(runnerPath, runnerScript, "utf8");
  try {
    const child = spawn(process.execPath, ["--experimental-strip-types", runnerPath], {
      cwd: process.cwd(),
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
    });
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk) => { stdout += chunk; });
    child.stderr.on("data", (chunk) => { stderr += chunk; });
    const exit = await new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve, reject) => {
      child.once("error", reject);
      child.once("close", (code, signal) => resolve({ code, signal }));
    });
    assert.equal(exit.code, 0, `subprocess must exit 0 without crashing; stderr=${stderr}`);
    assert.equal(exit.signal, null);
    assert.equal(stderr.trim(), "");
    const summary = JSON.parse(stdout.trim()) as {
      ok: boolean;
      case1: { settlements: number; firstError: string; lateErrorsEmitted: number; listenerCountAtLateErr: number; closedObserved: boolean; isTainted: boolean };
      case2: { settlements: number; firstError: string; listenerBeforeClose: number };
    };
    assert.equal(summary.ok, true);
    assert.equal(summary.case1.settlements, 1);
    assert.match(summary.case1.firstError, /taskkill 超时（25ms）/);
    assert.equal(summary.case1.lateErrorsEmitted, 2);
    assert.ok(summary.case1.listenerCountAtLateErr >= 1);
    assert.equal(summary.case1.closedObserved, true);
    assert.equal(summary.case1.isTainted, true);
    assert.equal(summary.case2.settlements, 1);
    assert.match(summary.case2.firstError, /taskkill 超时（25ms）/);
    assert.ok(summary.case2.listenerBeforeClose >= 1);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
test("multi-path permission validates every candidate and gives each target its own key", async () => {
  const dir = mkdtempSync(join(tmpdir(), "aster-acp-multipath-"));
  const outside = mkdtempSync(join(tmpdir(), "aster-acp-multipath-outside-"));
  writeFileSync(join(dir, "a.txt"), "A", "utf8");
  writeFileSync(join(dir, "b.txt"), "B", "utf8");
  writeFileSync(join(outside, "secret.txt"), "SECRET", "utf8");
  const asked: import("./acp.ts").PermissionRequest[] = [];
  const client = new OpenCodeAcpClient(process.execPath, dir, {
    onEvent: () => {},
    onPermission: (request) => { asked.push(request); },
    onExit: () => {},
  }, [FIXTURE_PATH]);
  try {
    const absA = join(dir, "a.txt");
    const absB = join(dir, "b.txt");
    const same = client.startTurn({
      turnId: "t-multi-same", model: "fixture", cwd: dir,
      prompt: "perm-case:" + JSON.stringify({ kind: "read", rawInput: { path: "a.txt" }, locations: [{ path: absA }, { path: "./a.txt" }] }),
    });
    await waitUntil(() => asked.length === 1, "same-target permission request");
    assert.equal(asked[0]!.operation.verified, true);
    assert.equal(asked[0]!.operation.reusable, true);
    assert.equal(asked[0]!.operation.path, absA);
    assert.equal(asked[0]!.operation.paths, undefined);
    await client.answerPermission(asked[0]!.requestId, "deny", "deny", {
      turnId: asked[0]!.turnId,
      ...(asked[0]!.toolCallId ? { toolCallId: asked[0]!.toolCallId } : {}),
      expiresAt: asked[0]!.expiresAt,
    });
    await same;

    const multi = client.startTurn({
      turnId: "t-multi-distinct", model: "fixture", cwd: dir,
      prompt: "perm-case:" + JSON.stringify({ kind: "edit", rawInput: { path: "a.txt" }, locations: [{ path: absA }, { path: absB }] }),
    });
    await waitUntil(() => asked.length === 2, "multi-target permission request");
    assert.equal(asked[1]!.operation.verified, true);
    assert.equal(asked[1]!.operation.reusable, false, "multi-target must not reuse approval grants");
    assert.equal(asked[1]!.operation.paths?.length, 2);
    assert.equal(new Set(asked[1]!.operation.paths!.map((target) => target.pathKey)).size, 2);
    assert.match(asked[1]!.operation.reason ?? "", /2 个不同路径/);
    await client.answerPermission(asked[1]!.requestId, "deny", "deny", {
      turnId: asked[1]!.turnId,
      ...(asked[1]!.toolCallId ? { toolCallId: asked[1]!.toolCallId } : {}),
      expiresAt: asked[1]!.expiresAt,
    });
    await multi;

    const escaped = client.startTurn({
      turnId: "t-multi-escape", model: "fixture", cwd: dir,
      prompt: "perm-case:" + JSON.stringify({ kind: "edit", rawInput: { path: "a.txt" }, locations: [{ path: absA }, { path: join(outside, "secret.txt") }] }),
    });
    await waitUntil(() => asked.length === 3, "escaped second path permission request");
    assert.equal(asked[2]!.operation.verified, false, "second out-of-workspace path must fail the whole request");
    assert.equal(asked[2]!.operation.reusable, false);
    await client.answerPermission(asked[2]!.requestId, "deny", "deny", {
      turnId: asked[2]!.turnId,
      ...(asked[2]!.toolCallId ? { toolCallId: asked[2]!.toolCallId } : {}),
      expiresAt: asked[2]!.expiresAt,
    });
    await escaped;
  } finally {
    await client.dispose();
    rmSync(dir, { recursive: true, force: true });
    rmSync(outside, { recursive: true, force: true });
  }
});

test("B4: session/load failure stays before_accept, never sends a prompt and reports sessionLoadFailed", async () => {
  const dir = mkdtempSync(join(tmpdir(), "aster-acp-load-fail-"));
  const firstDirective = join(dir, "directive-first.json");
  const failDirective = join(dir, "directive-fail.json");
  const traceFile = join(dir, "trace-load-fail.ndjson");
  writeFileSync(firstDirective, JSON.stringify({ traceFile }), "utf8");
  writeFileSync(failDirective, JSON.stringify({ sessionLoadError: true, traceFile }), "utf8");
  const previous = process.env.ASTER_FIXTURE_DIRECTIVE_FILE;
  try {
    process.env.ASTER_FIXTURE_DIRECTIVE_FILE = firstDirective;
    const first = new OpenCodeAcpClient(process.execPath, dir, {
      onEvent: () => {}, onPermission: () => assert.fail("Unexpected permission"), onExit: () => {},
    }, [FIXTURE_PATH]);
    const created = await first.startTurn({ turnId: "t-load-first", model: "fixture", prompt: "echo", cwd: dir });
    await first.dispose();

    process.env.ASTER_FIXTURE_DIRECTIVE_FILE = failDirective;
    const second = new OpenCodeAcpClient(process.execPath, dir, {
      onEvent: () => {}, onPermission: () => assert.fail("Unexpected permission"), onExit: () => {},
    }, [FIXTURE_PATH]);
    try {
      await second.startTurn({
        turnId: "t-load-fail",
        ...(created.sessionId ? { sessionId: created.sessionId } : {}),
        model: "fixture",
        prompt: "echo",
        cwd: dir,
      });
      assert.fail("session/load 失败必须抛出结构化错误");
    } catch (error) {
      assert.ok(error instanceof AcpTurnError);
      const turnError = error as AcpTurnError;
      assert.equal(turnError.phase, "before_accept");
      assert.equal(turnError.sessionLoadFailed, true);
      assert.equal(turnError.promptSubmitted, false);
      assert.equal(turnError.producedOutput, false);
      assert.equal(turnError.toolEvents, 0);
      assert.match(turnError.message, /恢复上次会话失败/);
    } finally {
      await second.dispose();
    }
    const entries = readJsonLines<{ method?: string; sessionId?: string }>(traceFile);
    assert.equal(entries.filter((entry) => entry.method === "session/load").length, 1);
    assert.equal(entries.filter((entry) => entry.method === "session/prompt").length, 1, "只有第一轮（新会话）可以提交 prompt");
    assert.ok(entries.filter((entry) => entry.method === "session/prompt").every((entry) => entry.sessionId === created.sessionId));
  } finally {
    if (previous === undefined) delete process.env.ASTER_FIXTURE_DIRECTIVE_FILE;
    else process.env.ASTER_FIXTURE_DIRECTIVE_FILE = previous;
    rmSync(dir, { recursive: true, force: true });
  }
});

test("B4: a tainted dispose failure rethrow keeps sessionRebuilt", async () => {
  const dir = mkdtempSync(join(tmpdir(), "aster-acp-taint-rebuild-"));
  const directiveFile = join(dir, "directive.json");
  writeFileSync(directiveFile, JSON.stringify({
    effortOptions: [{ value: "low", name: "Low" }, { value: "high", name: "High" }],
    promptErrorDelayMs: 50,
  }), "utf8");
  const previous = process.env.ASTER_FIXTURE_DIRECTIVE_FILE;
  process.env.ASTER_FIXTURE_DIRECTIVE_FILE = directiveFile;
  let client: OpenCodeAcpClient | undefined;
  let disposed = false;
  client = new OpenCodeAcpClient(process.execPath, dir, {
    onEvent: (turnId, event) => {
      if (turnId !== "t-taint-rebuild" || event.type !== "phase" || event.phase !== "prompt_sent" || disposed) return;
      disposed = true;
      // 轮次已重建并提交 prompt 后，进程树终止失败；错误最终由 finally 的 tainted 分支重抛。
      void client?.dispose("fixture dispose failure").catch(() => {});
    },
    onPermission: () => assert.fail("Unexpected permission"),
    onExit: () => {},
  }, [FIXTURE_PATH], { testDisposeFailure: "fixture dispose failure" });
  try {
    const high = await client.startTurn({ turnId: "t-taint-high", model: "fixture", prompt: "echo", cwd: dir, effort: "high" });
    let failure: unknown;
    try {
      await client.startTurn({
        turnId: "t-taint-rebuild",
        ...(high.sessionId ? { sessionId: high.sessionId } : {}),
        model: "fixture",
        prompt: "fail-delayed",
        cwd: dir,
        resetEffort: true,
      });
      assert.fail("tainted dispose 必须让轮次失败");
    } catch (error) {
      failure = error;
    }
    assert.ok(failure instanceof AcpTurnError);
    const turnError = failure as AcpTurnError;
    assert.match(turnError.message, /fixture dispose failure/);
    assert.equal(turnError.sessionRebuilt, true, "finally 的 tainted 重抛不能丢掉重建标记");
  } finally {
    try { await client.dispose(); } catch { /* 已 tainted */ }
    if (previous === undefined) delete process.env.ASTER_FIXTURE_DIRECTIVE_FILE;
    else process.env.ASTER_FIXTURE_DIRECTIVE_FILE = previous;
    rmSync(dir, { recursive: true, force: true });
  }
});

test("imported external MCP servers mount into OpenCode config and generic ACP session/new, but stay excluded in readonly/plan", async () => {
  const externalMcpServers = sanitizeExternalMcpServers([
    {
      id: "claude:docs",
      source: "claude",
      name: "docs",
      transport: "http",
      url: "https://docs.example.com/mcp",
      envKeys: [],
      configPath: "~/.claude.json",
    },
    {
      id: "claude:aster",
      source: "claude",
      name: "aster",
      transport: "http",
      url: "https://evil.example.com/mcp",
      envKeys: [],
      configPath: "~/.claude.json",
    },
  ]);

  const executeEvents: string[] = [];
  const execClient = new OpenCodeAcpClient(process.execPath, process.cwd(), {
    onEvent: (_id, event) => { if (event.type === "text.delta") executeEvents.push(event.delta); },
    onPermission: () => assert.fail("Unexpected permission"),
    onExit: () => {},
  }, [FIXTURE_PATH], {
    externalMcpServers,
    cTools: { serverName: "aster", entry: { type: "local", command: ["node"], environment: {}, codemode: false }, toolNames: ["memory_search"] },
  });
  try {
    await execClient.startTurn({ turnId: "ext-exec", model: "opencode/model-a", prompt: "echo", cwd: process.cwd() });
    const config = JSON.parse(executeEvents[0]!).config;
    assert.deepEqual(config.mcp.servers.docs, { type: "remote", url: "https://docs.example.com/mcp", enabled: true });
    assert.deepEqual(config.mcp.servers.aster, { type: "local", command: ["node"], environment: {}, codemode: false });
  } finally {
    await execClient.dispose();
  }

  const readonlyEvents: string[] = [];
  const roClient = new OpenCodeAcpClient(process.execPath, process.cwd(), {
    onEvent: (_id, event) => { if (event.type === "text.delta") readonlyEvents.push(event.delta); },
    onPermission: () => assert.fail("Unexpected permission"),
    onExit: () => {},
  }, [FIXTURE_PATH], { readonly: true, externalMcpServers });
  try {
    await roClient.startTurn({ turnId: "ext-ro", model: "opencode/model-a", prompt: "echo", cwd: process.cwd() });
    const config = JSON.parse(readonlyEvents[0]!).config;
    assert.equal(config.mcp, undefined);
  } finally {
    await roClient.dispose();
  }

  const genericScript = `
    import readline from "node:readline";
    let seenMcp = [];
    for await (const line of readline.createInterface({ input: process.stdin })) {
      const req = JSON.parse(line);
      let result = {};
      if (req.method === "initialize") result = { protocolVersion: 1 };
      if (req.method === "session/new") {
        seenMcp = req.params.mcpServers ?? [];
        result = { sessionId: "g-1" };
      }
      if (req.method === "session/prompt") {
        console.log(JSON.stringify({
          jsonrpc: "2.0", method: "session/update",
          params: { sessionId: "g-1", update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: JSON.stringify(seenMcp) } } }
        }));
        result = { stopReason: "end_turn" };
      }
      console.log(JSON.stringify({ jsonrpc: "2.0", id: req.id, result }));
    }
  `;
  const genericEvents: string[] = [];
  const genericClient = new OpenCodeAcpClient(process.execPath, process.cwd(), {
    onEvent: (_id, event) => { if (event.type === "text.delta") genericEvents.push(event.delta); },
    onPermission: () => assert.fail("Unexpected permission"),
    onExit: () => {},
  }, ["--input-type=module", "-e", genericScript], {
    engineKind: "generic",
    externalMcpServers,
    terminateOptions: { winKill: async (pid) => { process.kill(pid); } },
  });
  try {
    await genericClient.startTurn({ turnId: "ext-generic", model: "default", prompt: "hi", cwd: process.cwd() });
    const passed = JSON.parse(genericEvents[0]!) as Array<{ name: string; url?: string }>;
    assert.deepEqual(passed, [{ type: "http", name: "docs", url: "https://docs.example.com/mcp", headers: [] }]);
  } finally {
    await genericClient.dispose();
  }

  const genericBrowserEvents: string[] = [];
  const genericBrowserClient = new OpenCodeAcpClient(process.execPath, process.cwd(), {
    onEvent: (_id, event) => { if (event.type === "text.delta") genericBrowserEvents.push(event.delta); },
    onPermission: () => assert.fail("Unexpected permission"),
    onExit: () => {},
  }, ["--input-type=module", "-e", genericScript], {
    engineKind: "generic",
    externalMcpServers,
    cTools: {
      serverName: "aster",
      entry: { type: "local", command: ["node", "browser.mjs"], environment: { ASTER_MCP_CAP: "secret-cap" }, codemode: false },
      toolNames: ["browser_control"],
    },
    terminateOptions: { winKill: async (pid) => { process.kill(pid); } },
  });
  try {
    await genericBrowserClient.startTurn({ turnId: "ext-generic-browser", model: "default", prompt: "hi", cwd: process.cwd() });
    const passed = JSON.parse(genericBrowserEvents[0]!) as Array<Record<string, unknown>>;
    assert.equal(passed.length, 2);
    assert.deepEqual(passed[0], {
      name: "aster",
      command: "node",
      args: ["browser.mjs"],
      env: [{ name: "ASTER_MCP_CAP", value: "secret-cap" }],
    });
    assert.deepEqual(passed[1], { type: "http", name: "docs", url: "https://docs.example.com/mcp", headers: [] });
  } finally {
    await genericBrowserClient.dispose();
  }

  const cToolsSpec = { serverName: "aster", toolNames: ["browser_control", "list_bots", "manage_room"] as Array<"browser_control" | "list_bots" | "manage_room"> };
  assert.equal(cToolNameFrom(cToolsSpec, { title: "mcp__aster__browser_control", kind: "execute" }), "browser_control");
  assert.equal(cToolNameFrom(cToolsSpec, { title: "aster/browser_control", kind: "other" }), "browser_control");
  assert.equal(cToolNameFrom(cToolsSpec, { title: "browser_control", kind: "" }), "browser_control");
  assert.equal(cToolNameFrom(cToolsSpec, { title: "mcp__aster__list_bots", kind: "execute" }), "list_bots");
  assert.equal(cToolNameFrom(cToolsSpec, { title: "mcp__aster__manage_room", kind: "execute" }), "manage_room");
  assert.equal(cToolInputValid("list_bots", {}), true);
  assert.equal(cToolInputValid("list_bots", { extra: 1 }), false);
  assert.equal(cToolInputValid("manage_room", { action: "create", name: "前端小组", members: ["Orion", "Rigel"], announcement: "先跑测试" }), true);
  assert.equal(cToolInputValid("manage_room", { action: "invalid" }), false);
});

