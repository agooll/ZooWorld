import { spawnCommand, terminateChildTree } from "./process.ts";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import {
  formatAcpModelId,
  resolveEngineCapabilities,
  type AcpEngineInfo,
  type AcpEngineInput,
  type EngineCapabilityMatrix,
  type ModelOption,
} from "../../../packages/protocol/src/index.ts";

export type LocalAcpEngineInfo = AcpEngineInfo & Pick<AcpEngineInput, "command" | "args">;

export function localAcpEnvironment(): NodeJS.ProcessEnv {
  return Object.fromEntries(Object.entries(process.env).filter(([name]) =>
    !/^(?:DAEMON_TOKEN|USER_TOKEN|ASTER_DAEMON_TOKEN|ASTER_LLM_KEY_.*)$/i.test(name),
  ));
}

export interface BuiltInAcpPreset {
  id: string;
  name: string;
  command: string;
  args: string[];
}

export const BUILTIN_ACP_PRESETS: readonly BuiltInAcpPreset[] = [
  { id: "opencode", name: "OpenCode", command: "opencode", args: ["acp"] },
  { id: "claude", name: "Claude Code (ACP)", command: "claude-agent-acp", args: [] },
  { id: "codex", name: "Codex (ACP)", command: "codex-acp", args: [] },
  { id: "gemini", name: "Gemini CLI (ACP)", command: "gemini", args: ["--experimental-acp"] },
  { id: "copilot", name: "GitHub Copilot (ACP)", command: "copilot", args: ["--acp", "--stdio"] },
  { id: "goose", name: "Goose (ACP)", command: "goose", args: ["acp"] },
  { id: "qwen", name: "Qwen Code (ACP)", command: "qwen", args: ["--acp"] },
  { id: "kimi", name: "Kimi CLI (ACP)", command: "kimi", args: ["acp"] },
];

const ENGINE_ID_RE = /^[a-z0-9][a-z0-9_-]{0,31}$/;

function cleanArgs(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  return raw
    .filter((item): item is string => typeof item === "string")
    .map((item) => item.trim())
    .filter((item) => item.length > 0 && item.length <= 200)
    .slice(0, 16);
}

function cleanModels(raw: unknown): Array<{ id: string; label?: string }> {
  if (!Array.isArray(raw)) return [];
  const out: Array<{ id: string; label?: string }> = [];
  const seen = new Set<string>();
  for (const item of raw) {
    if (!item || typeof item !== "object") continue;
    const record = item as Record<string, unknown>;
    const id = typeof record.id === "string" ? record.id.trim() : "";
    if (!id || id.length > 200 || /[\r\n]/.test(id) || seen.has(id)) continue;
    seen.add(id);
    const label = typeof record.label === "string" && record.label.trim() ? record.label.trim().slice(0, 120) : undefined;
    out.push(label ? { id, label } : { id });
    if (out.length >= 100) break;
  }
  return out;
}

export function normalizeAcpEngineInput(raw: unknown): AcpEngineInput | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const record = raw as Record<string, unknown>;
  const id = typeof record.id === "string" ? record.id.trim().toLowerCase() : "";
  const preset = BUILTIN_ACP_PRESETS.find((entry) => entry.id === id);
  const name = typeof record.name === "string" ? record.name.trim().slice(0, 80) : preset?.name ?? "";
  const command = typeof record.command === "string" ? record.command.trim().slice(0, 500) : preset?.command ?? "";
  if (!ENGINE_ID_RE.test(id) || !name || !command || /[\r\n\0]/.test(command)) return null;
  const models = cleanModels(record.models);
  const rawCaps = record.capabilities && typeof record.capabilities === "object" && !Array.isArray(record.capabilities)
    ? record.capabilities as Partial<EngineCapabilityMatrix>
    : undefined;
  return {
    id,
    name,
    command,
    args: record.args === undefined ? [...(preset?.args ?? [])] : cleanArgs(record.args),
    enabled: record.enabled !== false,
    ...(models.length > 0 ? { models } : {}),
    ...(rawCaps ? { capabilities: rawCaps } : {}),
  };
}

export function mergeAcpEngineConfigs(
  overrides: AcpEngineInput[],
  opencodeBinary = "opencode",
): Array<AcpEngineInput & { builtIn: boolean }> {
  const overrideMap = new Map<string, AcpEngineInput>();
  for (const item of overrides) {
    const normalized = normalizeAcpEngineInput(item);
    if (normalized) overrideMap.set(normalized.id, normalized);
  }

  const merged: Array<AcpEngineInput & { builtIn: boolean }> = [];
  const seen = new Set<string>();
  for (const preset of BUILTIN_ACP_PRESETS) {
    seen.add(preset.id);
    const custom = overrideMap.get(preset.id);
    const defaultCmd = preset.id === "opencode" ? opencodeBinary : preset.command;
    merged.push({
      id: preset.id,
      name: custom?.name ?? preset.name,
      command: custom?.command ?? defaultCmd,
      args: custom ? custom.args : [...preset.args],
      enabled: custom?.enabled ?? preset.id === "opencode",
      builtIn: true,
      ...(custom?.models ? { models: custom.models } : {}),
      ...(custom?.capabilities ? { capabilities: custom.capabilities } : {}),
    });
  }
  for (const item of overrideMap.values()) {
    if (seen.has(item.id)) continue;
    merged.push({ ...item, builtIn: false });
  }
  return merged;
}

export function readAcpEngineOverrides(filePath: string): AcpEngineInput[] {
  if (!existsSync(filePath)) return [];
  try {
    const parsed = JSON.parse(readFileSync(filePath, "utf8")) as unknown;
    const list = Array.isArray(parsed)
      ? parsed
      : (parsed && typeof parsed === "object" && Array.isArray((parsed as { engines?: unknown }).engines))
        ? (parsed as { engines: unknown[] }).engines
        : [];
    return list.map(normalizeAcpEngineInput).filter((item): item is AcpEngineInput => item !== null);
  } catch {
    return [];
  }
}

export function writeAcpEngineOverrides(filePath: string, engines: AcpEngineInput[]): AcpEngineInput[] {
  const normalized = engines.map(normalizeAcpEngineInput).filter((item): item is AcpEngineInput => item !== null);
  mkdirSync(dirname(filePath), { recursive: true });
  writeFileSync(filePath, `${JSON.stringify({ version: 1, engines: normalized }, null, 2)}\n`, "utf8");
  return normalized;
}

export type CliVersionProber = (command: string, args?: string[]) => Promise<{ ok: boolean; version?: string; error?: string }>;

export function probeCliBinaryAsync(command: string, args: string[] = ["--version"], timeoutMs = 2500): Promise<{ ok: boolean; version?: string; error?: string }> {
  return new Promise((resolveProbe) => {
    let settled = false;
    let out = "";
    let child: ReturnType<typeof spawnCommand> | undefined;
    const finish = (ok: boolean, error?: string) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      const firstLine = out.trim().split(/\r?\n/)[0]?.trim();
      resolveProbe({ ok, ...(ok && firstLine ? { version: firstLine.slice(0, 120) } : {}), ...(error ? { error } : {}) });
    };
    const timer = setTimeout(() => {
      if (child) void terminateChildTree(child).catch(() => {});
      finish(false, "探测超时");
    }, timeoutMs);
    try {
      child = spawnCommand(command, args, { windowsHide: true, env: localAcpEnvironment() });
      child.stdin.on("error", () => {});
      child.stdin.end();
      child.stderr.resume();
    } catch (error) {
      finish(false, error instanceof Error ? error.message : String(error));
      return;
    }
    child.stdout?.on("data", (chunk) => {
      if (out.length < 1024) out += String(chunk ?? "");
    });
    child.on("error", (error) => finish(false, error.message));
    child.on("close", (code) => finish(code === 0, code === 0 ? undefined : `exit ${code ?? "?"}`));
  });
}

export async function probeAcpEngines(
  overrides: AcpEngineInput[],
  opencodeBinary = "opencode",
  prober: CliVersionProber = probeCliBinaryAsync,
): Promise<LocalAcpEngineInfo[]> {
  const configs = mergeAcpEngineConfigs(overrides, opencodeBinary);
  return Promise.all(configs.map(async (engine) => {
    if (!engine.enabled) {
      return {
        ...engine,
        detected: false,
        capabilities: resolveEngineCapabilities({
          model: engine.id === "opencode" ? "opencode/default" : formatAcpModelId(engine.id, "default"),
          acpEngines: [{ id: engine.id, enabled: false, detected: false, capabilities: engine.capabilities }],
        }),
      };
    }
    const probe = await prober(engine.command, ["--version"]);
    const version = probe.version?.match(/\bv?\d+\.\d+\.\d+\b/)?.[0];
    const caps = resolveEngineCapabilities({
      model: engine.id === "opencode" ? "opencode/default" : formatAcpModelId(engine.id, "default"),
      acpEngines: [{ id: engine.id, enabled: true, detected: probe.ok, capabilities: engine.capabilities }],
    });
    return {
      ...engine,
      detected: probe.ok,
      capabilities: caps,
      ...(version ? { version } : {}),
      ...(!probe.ok ? { error: "本机找不到适配器或版本探测未通过，请检查安装。" } : {}),
    };
  }));
}

export function buildMultiAcpModelOptions(engines: AcpEngineInfo[]): ModelOption[] {
  const out: ModelOption[] = [];
  for (const engine of engines) {
    if (engine.id === "opencode" || !engine.enabled) continue;
    // 未安装的内置 CLI 默认不刷屏可选目录，但保留已安装或用户显式添加的自定义引擎。
    if (!engine.detected && engine.builtIn !== false) continue;
    const groupId = `acp-engine:${engine.id}`;
    const groupLabel = `${engine.name} · ACP`;
    const specs = engine.models && engine.models.length > 0
      ? engine.models
      : [{ id: "default", label: `${engine.name} 默认模型` }];
    for (const spec of specs) {
      let id: string;
      try {
        id = formatAcpModelId(engine.id, spec.id);
      } catch {
        continue;
      }
      const caps = resolveEngineCapabilities({ model: id, acpEngines: [engine] });
      out.push({
        id,
        label: spec.label || spec.id,
        provider: engine.name,
        engine: "acp",
        acpEngineId: engine.id,
        supportsTools: caps.browserControl || caps.runTests || caps.readOriginal,
        supportsAttachments: caps.attachments,
        capabilities: caps,
        executable: Boolean(engine.detected),
        groupId,
        groupLabel,
        sourceKind: "acp",
        ...(!engine.detected
          ? { unavailableReason: `本机未检测到 ACP 适配器，请检查本机安装和设置` }
          : {}),
      });
    }
  }
  return out;
}
