import { spawnSync } from "node:child_process";
import { readFile } from "node:fs/promises";
import { basename } from "node:path";

export interface WhisperSegment {
  startSec?: number;
  endSec?: number;
  speaker?: string;
  text: string;
}

export interface LocalTranscriptionResult {
  ok: boolean;
  engine?: string;
  language?: string;
  text?: string;
  segments?: WhisperSegment[];
  errorCode?: "WHISPER_NOT_FOUND" | "TRANSCRIPTION_FAILED" | "INVALID_AUDIO";
  error?: string;
  hint?: string;
}

export interface TranscribeOptions {
  endpointUrl?: string;
  model?: string;
  language?: string;
  cliCommand?: string;
  timeoutMs?: number;
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
  fetchImpl?: typeof fetch;
  execImpl?: (cmd: string, args: string[], timeoutMs: number) => { status: number | null; stdout: string; stderr: string; error: Error | null };
}

const WHISPER_CLI_CANDIDATES = ["whisper-cli", "faster-whisper", "whisper-ctranslate2", "whisper"];

function defaultExec(cmd: string, args: string[], timeoutMs: number) {
  const res = spawnSync(cmd, args, { encoding: "utf8", timeout: timeoutMs, windowsHide: true });
  return {
    status: res.status,
    stdout: String(res.stdout ?? "").trim(),
    stderr: String(res.stderr ?? "").trim(),
    error: res.error ?? null,
  };
}

export function detectLocalWhisperEngine(options: Pick<TranscribeOptions, "env" | "platform" | "execImpl"> = {}): {
  available: boolean;
  kind?: "http" | "cli";
  target?: string;
} {
  const env = options.env ?? process.env;
  const endpoint = String(env.ZOO_WHISPER_URL ?? "").trim();
  if (endpoint) return { available: true, kind: "http", target: endpoint };

  const execImpl = options.execImpl ?? defaultExec;
  const locator = (options.platform ?? process.platform) === "win32" ? "where.exe" : "which";
  for (const cmd of WHISPER_CLI_CANDIDATES) {
    const probe = execImpl(locator, [cmd], 2000);
    if (!probe.error && probe.status === 0 && probe.stdout) {
      return { available: true, kind: "cli", target: cmd };
    }
  }
  return { available: false };
}

export async function transcribeLocalAudio(
  audioPath: string,
  options: TranscribeOptions = {},
): Promise<LocalTranscriptionResult> {
  const cleanPath = String(audioPath ?? "").trim();
  if (!cleanPath) {
    return { ok: false, errorCode: "INVALID_AUDIO", error: "音频文件路径为空" };
  }
  const env = options.env ?? process.env;
  const endpoint = String(options.endpointUrl ?? env.ZOO_WHISPER_URL ?? "").trim();
  const timeoutMs = options.timeoutMs ?? 60_000;

  // 1) 优先走本地 Whisper HTTP 服务（OpenAI-compatible /v1/audio/transcriptions）
  if (endpoint) {
    const fetchImpl = options.fetchImpl ?? globalThis.fetch;
    try {
      const bytes = await readFile(cleanPath);
      const form = new FormData();
      form.append("file", new Blob([bytes]), basename(cleanPath));
      form.append("model", options.model ?? env.ZOO_WHISPER_MODEL ?? "whisper-1");
      if (options.language) form.append("language", options.language);
      form.append("response_format", "verbose_json");

      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), timeoutMs);
      try {
        const res = await fetchImpl(endpoint, { method: "POST", body: form, signal: controller.signal });
        if (!res.ok) {
          return { ok: false, errorCode: "TRANSCRIPTION_FAILED", error: `本地转写服务返回 HTTP ${res.status}` };
        }
        const data = await res.json() as {
          text?: string;
          language?: string;
          segments?: Array<{ start?: number; end?: number; text?: string; speaker?: string }>;
        };
        const text = String(data.text ?? "").trim();
        const segments: WhisperSegment[] = Array.isArray(data.segments)
          ? data.segments.map((s) => ({
              startSec: typeof s.start === "number" ? s.start : undefined,
              endSec: typeof s.end === "number" ? s.end : undefined,
              speaker: typeof s.speaker === "string" ? s.speaker : undefined,
              text: String(s.text ?? "").trim(),
            })).filter((s) => s.text.length > 0)
          : [];
        return { ok: true, engine: `http:${endpoint}`, language: data.language ?? options.language, text, segments };
      } finally {
        clearTimeout(timer);
      }
    } catch (error) {
      return {
        ok: false,
        errorCode: "TRANSCRIPTION_FAILED",
        error: error instanceof Error ? error.message : String(error),
      };
    }
  }

  // 2) 回退检测本机 Whisper CLI
  const detected = options.cliCommand
    ? { available: true, kind: "cli" as const, target: options.cliCommand }
    : detectLocalWhisperEngine(options);
  if (!detected.available || !detected.target) {
    return {
      ok: false,
      errorCode: "WHISPER_NOT_FOUND",
      error: "未检测到本机离线语音转写引擎（Whisper HTTP 或 CLI）",
      hint: "请安装 whisper-cli / faster-whisper 或设置环境变量 ZOO_WHISPER_URL，然后运行 npm run doctor 复查。",
    };
  }

  const execImpl = options.execImpl ?? defaultExec;
  const args = detected.target.includes("whisper-cli")
    ? ["-f", cleanPath, ...(options.language ? ["-l", options.language] : []), "-nt"]
    : [cleanPath, "--output_format", "txt", ...(options.language ? ["--language", options.language] : [])];
  const runRes = execImpl(detected.target, args, timeoutMs);
  if (runRes.error || runRes.status !== 0) {
    return {
      ok: false,
      errorCode: "TRANSCRIPTION_FAILED",
      error: runRes.stderr || (runRes.error ? runRes.error.message : `CLI exit ${runRes.status}`),
    };
  }
  return {
    ok: true,
    engine: `cli:${detected.target}`,
    language: options.language,
    text: runRes.stdout,
    segments: runRes.stdout ? [{ text: runRes.stdout }] : [],
  };
}

export function buildMeetingMinutesPrompt(result: Pick<LocalTranscriptionResult, "text" | "segments" | "language">): string {
  const lines = result.segments && result.segments.length > 0
    ? result.segments.map((seg) => {
        const ts = seg.startSec !== undefined ? `[${Math.floor(seg.startSec)}s] ` : "";
        const spk = seg.speaker ? `${seg.speaker}: ` : "";
        return `${ts}${spk}${seg.text}`;
      }).join("\n")
    : String(result.text ?? "").trim();

  return [
    "请根据以下离线语音转写文本生成结构化会议纪要：",
    "1. 核心结论与决议",
    "2. 行动项清单（包含负责人、交付物、截止时间）",
    "3. 未决问题与风险点",
    result.language ? `转写语言：${result.language}` : "",
    "--- 转写原文 ---",
    lines,
  ].filter(Boolean).join("\n");
}

const VISION_MODEL_PATTERNS = [
  /gpt-4o/i,
  /gpt-4\.1/i,
  /gpt-5/i,
  /gpt-6/i,
  /claude-(?:3|4|sonnet|opus|haiku)/i,
  /gemini/i,
  /qwen.*vl/i,
  /glm-4v/i,
  /kimi.*vl/i,
  /llava/i,
  /minicpm-v/i,
  /pixtral/i,
];

export interface ImageStrategyInput {
  mimeType: string;
  modelId?: string;
  modelSupportsVision?: boolean;
  userWantsPureTextExtraction?: boolean;
}

export interface ImageStrategyDecision {
  strategy: "vision_direct" | "ocr_fallback" | "ocr_requested" | "unsupported";
  fallback: "ocr" | "none";
  reason: string;
}

export function selectImageProcessingStrategy(input: ImageStrategyInput): ImageStrategyDecision {
  const mime = String(input.mimeType ?? "").toLowerCase();
  if (!mime.startsWith("image/")) {
    return { strategy: "unsupported", fallback: "none", reason: "非图片附件" };
  }
  if (input.userWantsPureTextExtraction) {
    return { strategy: "ocr_requested", fallback: "none", reason: "用户明确要求提取纯文字/OCR" };
  }
  const supportsVision = input.modelSupportsVision !== undefined
    ? Boolean(input.modelSupportsVision)
    : VISION_MODEL_PATTERNS.some((re) => re.test(String(input.modelId ?? "")));

  if (supportsVision) {
    return {
      strategy: "vision_direct",
      fallback: "ocr",
      reason: `当前模型（${input.modelId ?? "vision"}）支持原生视觉理解，直传图片保留版面与图表语义，失败时回退本地 OCR`,
    };
  }
  return {
    strategy: "ocr_fallback",
    fallback: "none",
    reason: `当前模型（${input.modelId ?? "unknown"}）未声明视觉能力，自动回退本地中英文 OCR`,
  };
}
