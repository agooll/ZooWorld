import type { ModelOption } from "../../../packages/protocol/src/index.ts";
import { runCommand } from "./process.ts";
import { DEFAULT_MODEL } from "../../../packages/protocol/src/index.ts";

const FALLBACK_MODEL = DEFAULT_MODEL;

function titleCase(value: string): string {
  return value.split(/[-_.]+/).filter(Boolean)
    .map((part) => part.length <= 3 ? part.toUpperCase() : part[0]!.toUpperCase() + part.slice(1))
    .join(" ");
}

function providerLabel(provider: string): string {
  if (provider === "opencode") return "Zen";
  if (provider === "opencode-go") return "OpenCode Go";
  return titleCase(provider);
}

function validSlug(line: string): boolean {
  const separator = line.indexOf("/");
  return separator > 0 && separator < line.length - 1 && !/\s/.test(line);
}

export function parseModelsOutput(stdout: string): ModelOption[] {
  const options: ModelOption[] = [];
  const seen = new Set<string>();
  let slug: string | null = null;
  let jsonLines: string[] = [];

  const flush = () => {
    if (!slug || seen.has(slug)) return;
    const separator = slug.indexOf("/");
    const provider = slug.slice(0, separator);
    const model = slug.slice(separator + 1);
    let record: Record<string, unknown> = {};
    try {
      const parsed = JSON.parse(jsonLines.join("\n")) as unknown;
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) record = parsed as Record<string, unknown>;
    } catch {
      // 老版本 CLI 只有模型 ID，没有 JSON 详情。
    }
    if (record.status === "deprecated") return;
    const cost = record.cost && typeof record.cost === "object"
      ? record.cost as Record<string, unknown>
      : undefined;
    const limit = record.limit && typeof record.limit === "object"
      ? record.limit as Record<string, unknown>
      : undefined;
    const free = typeof cost?.input === "number" && typeof cost?.output === "number"
      ? cost.input === 0 && cost.output === 0
      : /(?:^|[-_/])free$/i.test(slug);
    const name = typeof record.name === "string" && record.name.trim() ? record.name.trim() : titleCase(model);
    seen.add(slug);
    options.push({
      id: slug,
      label: `${providerLabel(provider)} · ${name}`,
      provider,
      free,
      ...(typeof limit?.context === "number" ? { contextWindow: limit.context } : {}),
    });
  };

  for (const line of stdout.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (line === trimmed && validSlug(trimmed)) {
      flush();
      slug = trimmed;
      jsonLines = [];
    } else if (slug) {
      jsonLines.push(line);
    }
  }
  flush();
  return options;
}

export function preferredModel(models: ModelOption[]): string {
  const ids = new Set(models.map((model) => model.id));
  if (ids.has(FALLBACK_MODEL)) return FALLBACK_MODEL;
  const freeZen = models.find((model) => model.free && model.provider === "opencode");
  return freeZen?.id ?? models[0]?.id ?? FALLBACK_MODEL;
}

export type ModelCommandRunner = (
  binary: string,
  args: string[],
  timeoutMs: number,
  cwd?: string,
) => Promise<{ stdout: string }>;

const UNSUPPORTED_FLAG_RE = /Unrecognized flag|unknown option|unknown flag/i;
const MANAGED_PORT_CONFLICT_RE = /Managed service port|already in use|Failed to start server/i;

export async function discoverModels(
  binary: string,
  runner: ModelCommandRunner = runCommand,
  cwd?: string,
): Promise<{ models: ModelOption[]; defaultModel: string }> {
  let stdout: string;
  try {
    ({ stdout } = await runner(binary, ["models", "--verbose"], 20_000, cwd));
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    // OpenCode 2.x 已移除 --verbose 且默认连接受管后台服务端口；改用 --standalone 独占临时端口。
    if (!UNSUPPORTED_FLAG_RE.test(message) && !MANAGED_PORT_CONFLICT_RE.test(message)) throw error;
    try {
      ({ stdout } = await runner(binary, ["models", "--standalone"], 20_000, cwd));
    } catch (standaloneError) {
      const standaloneMessage = standaloneError instanceof Error ? standaloneError.message : String(standaloneError);
      if (!UNSUPPORTED_FLAG_RE.test(standaloneMessage)) throw standaloneError;
      ({ stdout } = await runner(binary, ["models"], 20_000, cwd));
    }
  }
  const models = parseModelsOutput(stdout);
  if (models.length === 0) throw new Error("OpenCode 没有返回可用模型");
  return { models, defaultModel: preferredModel(models) };
}
