import { mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const DIAGNOSTIC_LINE_RE = /(error|exception|failed|fatal|panic|traceback|assert|errno|ENOENT|EACCES|ETIMEDOUT|TS\d{4}|\bFAIL\b|\bWARN(?:ING)?\b)/i;

export function trimOversizedToolOutput(
  rawText: string,
  options: { maxChars?: number; spillDir?: string; toolCallId?: string } = {},
): string {
  const maxChars = options.maxChars ?? 24_000;
  if (!rawText || rawText.length <= maxChars) return rawText;

  const headChars = Math.min(12_000, Math.floor(maxChars * 0.5));
  const tailChars = Math.min(8_000, Math.floor(maxChars * 0.34));
  const head = rawText.slice(0, headChars);
  const tail = rawText.slice(-tailChars);
  const middle = rawText.slice(headChars, rawText.length - tailChars);

  const errorLines: string[] = [];
  if (middle.length > 0) {
    for (const line of middle.split(/\r?\n/)) {
      if (DIAGNOSTIC_LINE_RE.test(line)) {
        errorLines.push(line.slice(0, 300));
        if (errorLines.length >= 40) break;
      }
    }
  }

  let spillPath = "";
  try {
    const dir = options.spillDir ?? join(tmpdir(), "aster-tool-spills");
    mkdirSync(dir, { recursive: true });
    const safeId = (options.toolCallId ?? `out-${Date.now()}`).replace(/[^a-zA-Z0-9_-]+/g, "_").slice(0, 64);
    spillPath = join(dir, `${safeId}-${Date.now()}.log`);
    writeFileSync(spillPath, rawText, "utf8");
  } catch {
    spillPath = "";
  }

  const parts = [
    head,
    `\n\n[... 已跳过中间 ${middle.length} 字符 ...`,
    ...(errorLines.length > 0 ? ["[中间关键错误/警告行摘要]", ...errorLines] : []),
    `[完整输出共 ${rawText.length} 字符${spillPath ? `；完整日志已保存至本地：${spillPath}` : ""}]\n\n`,
    tail,
  ];
  return parts.join("\n");
}
