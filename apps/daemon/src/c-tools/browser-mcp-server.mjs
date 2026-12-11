/**
 * Pi RPC 模式专用的受控浏览器 MCP Server。
 * 仅暴露 browser_control 工具并通过单轮 cap 凭证调用本机 CToolRuntime 网关；
 * 工具执行前已由 Pi aster-guard + Worker 策略完成人工审批（computer 分类）。
 */
import { BROWSER_CONTROL_TOOL_DEF } from "./browser-tool-def.mjs";

const gatewayUrl = process.env.ASTER_MCP_GATEWAY_URL ?? "";
const cap = process.env.ASTER_MCP_CAP ?? "";

const browserToolDef = BROWSER_CONTROL_TOOL_DEF;

const send = (value) => process.stdout.write(`${JSON.stringify(value)}\n`);
let buffer = "";

process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => {
  buffer += chunk;
  let idx;
  while ((idx = buffer.indexOf("\n")) >= 0) {
    const line = buffer.slice(0, idx).trim();
    buffer = buffer.slice(idx + 1);
    if (!line) continue;
    try {
      void handle(JSON.parse(line));
    } catch {
      /* ignore bad json line */
    }
  }
});
process.stdin.on("end", () => setTimeout(() => process.exit(0), 20));

async function handle(message) {
  const { id, method, params } = message ?? {};
  if (method === "initialize") {
    send({
      jsonrpc: "2.0",
      id,
      result: {
        protocolVersion: params?.protocolVersion ?? "2025-06-18",
        capabilities: { tools: {} },
        serverInfo: { name: "aster-controlled-browser", version: "0.1.0" },
      },
    });
    return;
  }
  if (method === "notifications/initialized" || method === "notifications/cancelled") return;
  if (method === "ping") { send({ jsonrpc: "2.0", id, result: {} }); return; }
  if (method === "tools/list") { send({ jsonrpc: "2.0", id, result: { tools: [browserToolDef] } }); return; }
  if (method === "tools/call") {
    const name = String(params?.name ?? "");
    const args = params?.arguments ?? {};
    if (name !== "browser_control") {
      send({ jsonrpc: "2.0", id, result: { content: [{ type: "text", text: "MCP_UNKNOWN_TOOL" }], isError: true } });
      return;
    }
    try {
      const response = await fetch(`${gatewayUrl}/pi-browser-tool`, {
        method: "POST",
        headers: { "content-type": "application/json", "x-aster-cap": cap },
        body: JSON.stringify({ args }),
        signal: AbortSignal.timeout(210_000),
      });
      const payload = await response.json().catch(() => null);
      if (payload?.ok) {
        send({ jsonrpc: "2.0", id, result: { content: [{ type: "text", text: JSON.stringify(payload.result ?? {}) }], isError: false } });
      } else {
        send({ jsonrpc: "2.0", id, result: { content: [{ type: "text", text: `${payload?.code ?? "GATEWAY_ERROR"}: ${payload?.error ?? "rejected"}` }], isError: true } });
      }
    } catch (error) {
      send({ jsonrpc: "2.0", id, result: { content: [{ type: "text", text: `GATEWAY_UNAVAILABLE: ${String(error?.message ?? error)}` }], isError: true } });
    }
    return;
  }
  if (id !== undefined) send({ jsonrpc: "2.0", id, error: { code: -32601, message: "method not found" } });
}
