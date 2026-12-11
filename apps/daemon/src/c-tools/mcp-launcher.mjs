/**
 * C1/C2 MCP launcher：只把明确白名单的环境变量传给真正的 MCP 服务。
 *
 * OpenCode 会自行 spawn MCP，子进程默认继承 OPENCODE_CONFIG_CONTENT 与供应商凭据。
 * 这里在引擎启动命令前加一层 launcher，剥离 OPENCODE_*、*_API_KEY、*_TOKEN 等宿主变量，
 * 只传递网关地址、本轮 cap、工具名单与系统运行必需变量。cap 不写日志，只写摘要。
 */
import { spawn } from "node:child_process";
import { appendFileSync } from "node:fs";
import { createHash } from "node:crypto";

const serverFile = process.argv[2];
if (!serverFile) {
  process.stderr.write("missing mcp server path\n");
  process.exit(2);
}

const logFile = process.env.ASTER_MCP_EVENT_LOG;
const cap = process.env.ASTER_MCP_CAP ?? "";
const capDigest = cap ? createHash("sha256").update(cap).digest("hex").slice(0, 16) : null;
const allowExact = new Set([
  "PATH", "Path", "PATHEXT", "SystemRoot", "SYSTEMROOT", "windir", "TEMP", "TMP",
  "HOMEDRIVE", "HOMEPATH", "SYSTEMDRIVE", "USERPROFILE", "USERNAME", "USERDOMAIN", "LOGONSERVER",
  "ASTER_MCP_GATEWAY_URL", "ASTER_MCP_CAP", "ASTER_MCP_TOOLS", "ASTER_MCP_EVENT_LOG",
  "ASTER_MCP_LIST_DELAY_MS", "ASTER_MCP_LIST_MODE", "ASTER_MCP_TOOL_DELAY_MS", "ASTER_MCP_HEARTBEAT_MS",
]);
const env = {};
const forbidden = [];
for (const [key, value] of Object.entries(process.env)) {
  if (allowExact.has(key)) {
    env[key] = value;
    continue;
  }
  if (/^(OPENCODE|OPENAI|ANTHROPIC|AZURE_OPENAI|AWS_|GITHUB_|GOOGLE_|GEMINI|GROQ|MISTRAL|DEEPSEEK|MOONSHOT|DASHSCOPE|ZHIPU|NPM_TOKEN|NODE_AUTH_TOKEN|HF_TOKEN|OPENROUTER_API_KEY|XAI_API_KEY)/i.test(key)) {
    forbidden.push(key);
  }
}
const log = (event) => {
  if (!logFile) return;
  try {
    appendFileSync(logFile, `${JSON.stringify({ at: Date.now(), pid: process.pid, event })}\n`, "utf8");
  } catch {
    /* 证据写入失败不影响启动。 */
  }
};
log({
  event: "launcher_spawn",
  ppid: process.ppid,
  envKeys: Object.keys(env).sort(),
  forbiddenKeys: forbidden.sort(),
  opencodeKeys: Object.keys(env).filter((key) => key.toUpperCase().startsWith("OPENCODE")).sort(),
  capDigest,
  capLength: cap.length,
  hasConfigContent: Object.prototype.hasOwnProperty.call(env, "OPENCODE_CONFIG_CONTENT"),
});

// Both stages use the same executable. Electron must stay in Node mode for the server.
if (process.env.ELECTRON_RUN_AS_NODE === "1") env.ELECTRON_RUN_AS_NODE = "1";
const child = spawn(process.execPath, [serverFile], { env, stdio: "inherit", windowsHide: true });
log({ event: "launcher_child", childPid: child.pid ?? null });
child.on("error", (error) => {
  log({ event: "launcher_child_error", message: String(error?.message ?? error) });
  process.exit(1);
});
child.on("close", (code, signal) => {
  log({ event: "launcher_child_exit", code, signal });
  process.exit(code ?? 0);
});
for (const signal of ["SIGTERM", "SIGINT"]) {
  process.on(signal, () => {
    log({ event: "launcher_signal", signal });
    try { child.kill(); } catch { /* ignore */ }
    setTimeout(() => process.exit(0), 200);
  });
}
process.on("exit", (code) => log({ event: "launcher_exit", code }));
