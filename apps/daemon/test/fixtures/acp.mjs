import readline from "node:readline";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { appendFileSync, existsSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";

const send = (message) => process.stdout.write(JSON.stringify(message) + "\n");
let nextPermission = 1000;
const waiting = new Map();
/** C1/C2 rework-3：权限请求的 host 回答；用于在顺序事件夹具里等待“允许/拒绝”后再发后续更新。 */
const permissionFollowUps = new Map();
const pendingWrites = new Map();
const prompts = new Map();
const permissions = JSON.parse(process.env.OPENCODE_PERMISSION ?? "{}");
const config = JSON.parse(process.env.OPENCODE_CONFIG_CONTENT ?? "{}");
const calls = [];
const isPermissionHang = (text) => text === "permission-hang" || String(text ?? "").includes("ASTER_FIXTURE_PERMISSION_HANG");
const sessionModels = new Map();
const sessionEfforts = new Map();
let staleModelOnce = false;
let staleEffortOnce = false;
function effortOptionsFor(model) {
  if (directive.noEffort === true || /noeffort/i.test(model)) return undefined;
  return Array.isArray(directive.effortOptions)
    ? directive.effortOptions
    : [{ value: "low", name: "Low" }, { value: "medium", name: "Medium" }, { value: "high", name: "High" }, { value: "default", name: "Default" }];
}
function fixtureConfigOptions(model, effort) {
  const efforts = effortOptionsFor(model);
  return [
    {
      id: "model",
      name: "Model",
      category: "model",
      type: "select",
      currentValue: model,
      options: [{ value: model, name: model }],
    },
    ...(efforts
      ? [{
          id: "effort",
          name: "Effort",
          category: "thought_level",
          type: "select",
          currentValue: effort ?? "default",
          options: efforts,
        }]
      : []),
  ];
}

const directivePath = process.env.ASTER_FIXTURE_DIRECTIVE_FILE
  ? resolve(process.env.ASTER_FIXTURE_DIRECTIVE_FILE)
  : resolve(process.cwd(), ".aster-fixture-directive.json");

let directive = {};
if (existsSync(directivePath)) {
  try {
    directive = JSON.parse(readFileSync(directivePath, "utf8"));
    if (directive.consumeOnce !== false) {
      try { unlinkSync(directivePath); } catch { /* ignore */ }
    }
  } catch {
    directive = {};
  }
}
staleModelOnce = directive.staleModelOnce === true;
staleEffortOnce = directive.staleEffortOnce === true;

const traceFile = directive.traceFile ?? process.env.ASTER_FIXTURE_TRACE_FILE;
function recordTrace(entry) {
  if (!traceFile) return;
  try {
    mkdirSync(dirname(resolve(traceFile)), { recursive: true });
    appendFileSync(resolve(traceFile), JSON.stringify({ pid: process.pid, at: Date.now(), ...entry }) + "\n", "utf8");
  } catch {
    // ignore trace errors
  }
}

function spawnChildTree(pidFile) {
  const target = resolve(pidFile);
  mkdirSync(dirname(target), { recursive: true });
  const grandchildScript = [
    "import { appendFileSync } from 'node:fs';",
    `appendFileSync(${JSON.stringify(target)}, JSON.stringify({ role: 'grandchild', pid: process.pid }) + '\\n');`,
    "process.on('SIGTERM', () => {});",
    "setInterval(() => {}, 1000);",
  ].join(" ");
  const childScript = [
    "import { spawn } from 'node:child_process';",
    "import { appendFileSync } from 'node:fs';",
    `appendFileSync(${JSON.stringify(target)}, JSON.stringify({ role: 'child', pid: process.pid }) + '\\n');`,
    "process.on('SIGTERM', () => {});",
    `spawn(process.execPath, ['--input-type=module', '-e', ${JSON.stringify(grandchildScript)}], { stdio: 'ignore', windowsHide: true });`,
    "setInterval(() => {}, 1000);",
  ].join(" ");
  appendFileSync(target, JSON.stringify({ role: "root", pid: process.pid }) + "\n", "utf8");
  spawn(process.execPath, ["--input-type=module", "-e", childScript], { stdio: "ignore", windowsHide: true });
}

// C1/C2：真实引擎会按进程级 mcp.servers 自己拉起 MCP 服务并完成 initialize + tools/list；
// 夹具也必须走同一生命周期，否则带本机工具的轮次会停在 daemon 的 MCP 就绪门控上。
const mcpServers = config.mcp?.servers ?? {};
const mcpChildren = new Set();
let mcpStarted = false;
function startConfiguredMcpServers() {
  if (mcpStarted) return;
  mcpStarted = true;
  for (const [name, entry] of Object.entries(mcpServers)) {
    if (!entry || entry.type !== "local" || !Array.isArray(entry.command) || entry.command.length === 0) continue;
    const [command, ...args] = entry.command;
    const child = spawn(command, args, {
      env: { ...process.env, ...(entry.environment ?? {}) },
      stdio: ["pipe", "pipe", "ignore"],
      windowsHide: true,
    });
    mcpChildren.add(child);
    recordTrace({ method: "mcp/spawn", mcp: name, childPid: child.pid });
    let listed = false;
    let buffer = "";
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk) => {
      buffer += chunk;
      let newline = buffer.indexOf("\n");
      while (newline >= 0) {
        const line = buffer.slice(0, newline).trim();
        buffer = buffer.slice(newline + 1);
        newline = buffer.indexOf("\n");
        if (!line) continue;
        let message;
        try { message = JSON.parse(line); } catch { continue; }
        if (message.id === "fixture-mcp-init" && message.result && !listed) {
          listed = true;
          child.stdin.write(JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized", params: {} }) + "\n");
          child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: "fixture-mcp-tools", method: "tools/list", params: {} }) + "\n");
        }
      }
    });
    child.on("error", (error) => recordTrace({ method: "mcp/spawn-error", mcp: name, message: String(error?.message ?? error) }));
    child.on("exit", (code) => {
      mcpChildren.delete(child);
      recordTrace({ method: "mcp/exit", mcp: name, code });
    });
    child.stdin.write(JSON.stringify({
      jsonrpc: "2.0",
      id: "fixture-mcp-init",
      method: "initialize",
      params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "aster-acp-fixture", version: "0.1.0" } },
    }) + "\n");
  }
}
process.on("exit", () => {
  for (const child of mcpChildren) {
    try { child.kill(); } catch { /* ignore */ }
  }
});

if (directive.spawnTreePidFile) {
  spawnChildTree(directive.spawnTreePidFile);
}

for await (const line of readline.createInterface({ input: process.stdin })) {
  const m = JSON.parse(line);
  if (m.method) {
    recordTrace({
      method: m.method,
      id: m.id,
      sessionId: m.params?.sessionId,
      model: m.params?.value,
      text: m.params?.prompt?.[0]?.text,
      promptTypes: Array.isArray(m.params?.prompt) ? m.params.prompt.map((block) => block?.type) : undefined,
      promptTexts: Array.isArray(m.params?.prompt)
        ? m.params.prompt.filter((block) => block?.type === "text").map((block) => block.text)
        : undefined,
      promptImages: Array.isArray(m.params?.prompt)
        ? m.params.prompt
            .filter((block) => block?.type === "image")
            .map((block) => ({ mimeType: block.mimeType, dataLength: typeof block.data === "string" ? block.data.length : 0 }))
        : undefined,
      // 原字节 SHA256：只记录摘要，便于确认 Worker -> daemon -> ACP 没有改写图片。
      promptImageSha256: Array.isArray(m.params?.prompt)
        ? m.params.prompt
            .filter((block) => block?.type === "image" && typeof block.data === "string")
            .map((block) => createHash("sha256").update(Buffer.from(block.data, "base64")).digest("hex"))
        : undefined,
    });
  } else {
    recordTrace({ responseId: m.id, result: m.result });
  }

  if (!m.method && waiting.has(m.id)) {
    const original = waiting.get(m.id); waiting.delete(m.id);
    // 顺序事件夹具中的权限步骤：回答后不结束 prompt，由夹具继续发后续更新。
    const permissionFollowUp = permissionFollowUps.get(m.id);
    if (permissionFollowUp) {
      permissionFollowUps.delete(m.id);
      permissionFollowUp();
      continue;
    }
    if (isPermissionHang(original?.params?.prompt?.[0]?.text)) {
      // 模拟收到取消或拒绝后仍未结束 prompt 的挂起进程，用于验证总超时收尾与绝不放行。
      continue;
    }
    const writeTarget = pendingWrites.get(m.id);
    if (writeTarget) {
      pendingWrites.delete(m.id);
      const destination = resolve(process.cwd(), writeTarget);
      mkdirSync(dirname(destination), { recursive: true });
      writeFileSync(destination, "WRITTEN_BY_P3_FIXTURE", "utf8");
    }
    send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: original.params.sessionId, update: { sessionUpdate: "agent_message_chunk", content: { text: JSON.stringify(m.result) } } } });
    send({ jsonrpc: "2.0", id: original.id, result: { stopReason: "end_turn" } });
    continue;
  }

  const reply = (result) => send({ jsonrpc: "2.0", id: m.id, result });
  if (m.method === "initialize") {
    if (directive.hangStage === "initialize") continue;
    reply({ protocolVersion: 1 });
  }
  if (m.method === "session/new") {
    if (directive.hangStage === "session/new") continue;
    const sessionId = `fixture-${m.id}`;
    const model = String(directive.defaultModel ?? "fixture");
    sessionModels.set(sessionId, model);
    startConfiguredMcpServers();
    reply({ sessionId, configOptions: fixtureConfigOptions(model, "default") });
  }
  if (m.method === "session/load") {
    if (directive.hangStage === "session/load") continue;
    if (directive.sessionLoadError === true) {
      // B4：恢复上次会话失败；客户端必须报 before_accept 且绝不退回 session/new。
      send({ jsonrpc: "2.0", id: m.id, error: { code: -32000, message: "fixture session load failure" } });
      continue;
    }
    const model = sessionModels.get(m.params.sessionId) ?? String(directive.defaultModel ?? "fixture");
    sessionModels.set(m.params.sessionId, model);
    // 真实引擎会在会话里持久化档位；跨进程 load 后仍能看到残留档位。
    const loadedEffort = directive.loadEffort ?? sessionEfforts.get(m.params.sessionId) ?? "default";
    sessionEfforts.set(m.params.sessionId, String(loadedEffort));
    startConfiguredMcpServers();
    reply({ configOptions: fixtureConfigOptions(model, String(loadedEffort)) });
  }
  if (m.method === "session/set_config_option") {
    calls.push({ method: "set_config_option", sessionId: m.params.sessionId, model: m.params.value, configId: m.params.configId });
    if (directive.hangStage === "session/set_config_option" || m.params.value === "hang-config") continue;
    // 用于验证选模失败时不得继续提交 prompt。
    if (m.params.value === "reject") {
      send({ jsonrpc: "2.0", id: m.id, error: { code: -32000, message: "fixture model rejected" } });
      continue;
    }
    const sessionId = m.params.sessionId;
    if (m.params.configId === "effort") {
      const currentModel = sessionModels.get(sessionId) ?? String(directive.defaultModel ?? "fixture");
      const previousEffort = sessionEfforts.get(sessionId) ?? "default";
      if (staleEffortOnce) {
        staleEffortOnce = false;
        reply({ configOptions: fixtureConfigOptions(currentModel, previousEffort) });
        continue;
      }
      sessionEfforts.set(sessionId, String(m.params.value));
      reply({ configOptions: fixtureConfigOptions(currentModel, String(m.params.value)) });
      continue;
    }
    const previousModel = sessionModels.get(sessionId) ?? String(directive.defaultModel ?? "fixture");
    if (staleModelOnce) {
      staleModelOnce = false;
      reply({ configOptions: fixtureConfigOptions(previousModel, sessionEfforts.get(sessionId) ?? "default") });
      continue;
    }
    sessionModels.set(sessionId, String(m.params.value));
    reply({ configOptions: fixtureConfigOptions(String(m.params.value), sessionEfforts.get(sessionId) ?? "default") });
    continue;
  }
  if (m.method === "session/prompt") {
    // R-B：宿主可能先放身份块；夹具以最后一个文本块作为本轮业务指令。
    const textBlocks = m.params.prompt.filter((block) => block?.type === "text");
    const value = (textBlocks.at(-1) ?? m.params.prompt[0]).text;
    calls.push({ method: "prompt", sessionId: m.params.sessionId, text: value });
    prompts.set(m.params.sessionId, m.id);
    if (value === "wait" || value === "wait-ignore-cancel") continue;
    if (value.startsWith("wait-tree:")) {
      const pidFile = value.slice("wait-tree:".length);
      spawnChildTree(pidFile);
      continue;
    }
    if (value === "fail") {
      send({ jsonrpc: "2.0", id: m.id, error: { code: -32000, message: "fixture prompt failure" } });
      continue;
    }
    if (value === "fail-delayed") {
      // 仅测试：留出时间让调用方在轮次进行中注入 dispose 失败，覆盖 tainted finally 重抛。
      setTimeout(() => send({ jsonrpc: "2.0", id: m.id, error: { code: -32000, message: "fixture delayed prompt failure" } }), Number(directive.promptErrorDelayMs ?? 200));
      continue;
    }
    if (value === "crash") {
      // 模拟执行槽的 ACP 进程异常退出：不回复当前 prompt，直接退出。
      setTimeout(() => process.exit(1), 30);
      continue;
    }
    if (value === "crash-after-output") {
      send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: m.params.sessionId, update: { sessionUpdate: "agent_message_chunk", content: { text: "PARTIAL_OUTPUT" } } } });
      send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: m.params.sessionId, update: { sessionUpdate: "tool_call", toolCallId: "call-partial", kind: "execute", title: "partial", status: "running", rawInput: { command: "echo hi" } } } });
      setTimeout(() => process.exit(1), 30);
      continue;
    }
    if (value === "p3-write") {
      const id = nextPermission++;
      waiting.set(id, m);
      pendingWrites.set(id, "written.txt");
      send({ jsonrpc: "2.0", id, method: "session/request_permission", params: { sessionId: m.params.sessionId, toolCall: { kind: "write", title: value, toolCallId: "call-p3-write", rawInput: { path: "written.txt" } }, options: [{ optionId: "once", name: "Allow once", kind: "allow_once" }, { optionId: "always", name: "Always", kind: "allow_always" }, { optionId: "deny", name: "Deny", kind: "reject_once" }] } });
      continue;
    }
    if (value === "write-request") {
      const id = nextPermission++;
      waiting.set(id, m);
      send({ jsonrpc: "2.0", id, method: "session/request_permission", params: { sessionId: m.params.sessionId, toolCall: { kind: "write", title: value, toolCallId: "call-write", rawInput: { path: "output/blocked.txt" } }, options: [{ optionId: "once", name: "Allow once", kind: "allow_once" }, { optionId: "always", name: "Always", kind: "allow_always" }, { optionId: "deny", name: "Deny", kind: "reject_once" }] } });
      continue;
    }
    if (value === "sequence") {
      send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: m.params.sessionId, update: { sessionUpdate: "agent_message_chunk", content: { text: JSON.stringify({ calls, config }) } } } });
      reply({ stopReason: "end_turn" });
      continue;
    }
    if (value.startsWith("perm-case:")) {
      // 结构化审批夹具：直接回放指定的权限载荷，用于 P0 描述符/授权测试。
      const spec = JSON.parse(value.slice("perm-case:".length));
      const id = nextPermission++;
      waiting.set(id, m);
      const toolCall = {
        kind: spec.kind,
        title: spec.title ?? spec.kind,
        toolCallId: spec.toolCallId ?? `call-${id}`,
        rawInput: spec.rawInput ?? {},
        ...(spec.locations ? { locations: spec.locations } : {}),
      };
      send({ jsonrpc: "2.0", id, method: "session/request_permission", params: { sessionId: m.params.sessionId, toolCall, ...(spec.locations ? { locations: spec.locations } : {}), options: [{ optionId: "once", name: "Allow once", kind: "allow_once" }, { optionId: "always", name: "Always", kind: "allow_always" }, { optionId: "deny", name: "Deny", kind: "reject_once" }] } });
      continue;
    }
    if (value.startsWith("permission") || isPermissionHang(value)) {
      if (Number(directive.delayPermissionMs) > 0) {
        await new Promise((resolveDelay) => setTimeout(resolveDelay, Number(directive.delayPermissionMs)));
      }
      const id = nextPermission++;
      waiting.set(id, m);
      send({ jsonrpc: "2.0", id, method: "session/request_permission", params: { sessionId: m.params.sessionId, toolCall: { kind: "execute", title: value, toolCallId: "call-permission", rawInput: { command: value } }, options: [{ optionId: "once", name: "Allow once", kind: "allow_once" }, { optionId: "always", name: "Always", kind: "allow_always" }, { optionId: "deny", name: "Deny", kind: "reject_once" }] } });
    } else if (value.startsWith("c-seq:")) {
      // C1/C2 rework-3：显式顺序工具事件夹具。用于覆盖“先缺参数、后无效参数/缺 title、kind、
      // 空参终态”以及权限请求参数不匹配 schema 后恢复普通工具历史的场景。
      // 权限步骤不能在本 readline 循环里 await host 回答，否则会阻塞后续响应；改为登记后续并返回。
      const spec = JSON.parse(value.slice("c-seq:".length));
      const sessionId = m.params.sessionId;
      const runSteps = async (steps) => {
        for (let index = 0; index < steps.length; index += 1) {
          const step = steps[index];
          if (step.permission) {
            const id = nextPermission++;
            waiting.set(id, m);
            permissionFollowUps.set(id, () => { void runSteps(steps.slice(index + 1)); });
            send({
              jsonrpc: "2.0",
              id,
              method: "session/request_permission",
              params: {
                sessionId,
                toolCall: step.permission,
                options: [
                  { optionId: "once", name: "Allow once", kind: "allow_once" },
                  { optionId: "always", name: "Always", kind: "allow_always" },
                  { optionId: "deny", name: "Deny", kind: "reject_once" },
                ],
              },
            });
            return;
          }
          send({ jsonrpc: "2.0", method: "session/update", params: { sessionId, update: step } });
          await new Promise((resolveDelay) => setTimeout(resolveDelay, 15));
        }
        reply({ stopReason: "end_turn", usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 } });
      };
      await runSteps(spec.steps);
    } else if (value === "tools" || value === "toolfail") {
      const toolCallId = `call-${value}`;
      send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: m.params.sessionId, update: { sessionUpdate: "tool_call", toolCallId, kind: "execute", title: value, status: "pending", rawInput: { command: `echo ${value}` } } } });
      await new Promise((resolve) => setTimeout(resolve, 20));
      send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: m.params.sessionId, update: { sessionUpdate: "tool_call_update", toolCallId, kind: "execute", status: value === "tools" ? "completed" : "failed", rawOutput: value === "tools" ? "trace-output" : "fixture failure", content: [{ type: "content", content: { type: "text", text: value === "tools" ? "trace-output" : "fixture failure" } }] } } });
      if (value === "tools") {
        await new Promise((resolve) => setTimeout(resolve, 10));
        // 迟到的运行中更新不得把已结束的工具重新打开。
        send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: m.params.sessionId, update: { sessionUpdate: "tool_call_update", toolCallId, kind: "execute", status: "running" } } });
      }
      reply({ stopReason: "end_turn", usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 } });
    } else {
      send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: m.params.sessionId, update: { sessionUpdate: "agent_message_chunk", content: { text: JSON.stringify({ pid: process.pid, sessionId: m.params.sessionId, permissions, config }) } } } });
      reply({ stopReason: "end_turn" });
    }
  }
  if (m.method === "session/cancel") {
    if (directive.ignoreCancel) continue;
    const promptId = prompts.get(m.params.sessionId);
    if (promptId !== undefined) {
      send({ jsonrpc: "2.0", id: promptId, result: { stopReason: "cancelled" } });
    }
  }
}
