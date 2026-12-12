import type { MessageInfo } from "../shared/types";

export type ArtifactKind = "html" | "markdown" | "csv" | "code" | "diff";

export interface ArtifactItem {
  id: string;
  messageId: string;
  kind: ArtifactKind;
  title: string;
  language: string;
  content: string;
  lineCount: number;
  createdAt: number;
}

export interface CsvTableData {
  headers: string[];
  rows: string[][];
  totalRows: number;
  truncated: boolean;
}

function stableHash(value: string): string {
  let hash = 2166136261;
  for (let i = 0; i < value.length; i += 1) {
    hash ^= value.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  return (hash >>> 0).toString(36);
}

export function normalizeFenceLanguage(rawLang: string): string {
  return rawLang.trim().toLowerCase().split(/\s+/)[0] ?? "";
}

export function artifactKindFromLanguage(language: string): ArtifactKind {
  if (language === "html" || language === "htm" || language === "svg") return "html";
  if (language === "markdown" || language === "md") return "markdown";
  if (language === "csv" || language === "tsv") return "csv";
  if (language === "diff" || language === "patch") return "diff";
  return "code";
}

export function isPreviewableCodeBlock(language: string, content: string): boolean {
  const normalized = normalizeFenceLanguage(language);
  const kind = artifactKindFromLanguage(normalized);
  if (kind !== "code") return content.trim().length > 0;
  const lineCount = content.split(/\r?\n/).length;
  return lineCount >= 10 || content.length >= 360;
}

export function artifactIdForCodeBlock(messageId: string, language: string, content: string): string {
  const normalized = normalizeFenceLanguage(language);
  return `${messageId}:code:${normalized || "text"}:${stableHash(content)}`;
}

function buildArtifactTitle(kind: ArtifactKind, language: string, content: string): string {
  if (kind === "html") {
    const titleMatch = /<title>([^<]{1,80})<\/title>/i.exec(content);
    if (titleMatch?.[1]?.trim()) return titleMatch[1].trim();
    return language === "svg" ? "SVG 矢量图形" : "HTML 页面预览";
  }
  if (kind === "csv") return language === "tsv" ? "TSV 数据表格" : "CSV 数据表格";
  if (kind === "markdown") {
    const heading = /^#{1,3}\s+(.{1,60})/m.exec(content);
    return heading?.[1]?.trim() || "Markdown 文档";
  }
  if (kind === "diff") return "变更补丁 (Diff)";
  return language ? `${language.toUpperCase()} 代码片段` : "代码片段";
}

function hasMarkdownTable(text: string): boolean {
  return /^\|.+\|\s*\r?\n\|[\s:|-]+\|/m.test(text);
}

/** 计算长 Markdown / 表格或裸 HTML 消息的整篇产物 ID。 */
export function findMessageDocArtifactId(cleanText: string, messageId: string, hasFence?: boolean): string | null {
  if (!cleanText) return null;
  const fenced = hasFence ?? /```([^\r\n`]*)\r?\n([\s\S]*?)```/.test(cleanText);
  if (!fenced && /<!doctype\s+html|<html[\s>]/i.test(cleanText)) {
    return `${messageId}:raw-html:${stableHash(cleanText)}`;
  }
  const lineCount = cleanText.split(/\r?\n/).length;
  return lineCount >= 22 || hasMarkdownTable(cleanText) ? `${messageId}:doc` : null;
}

export function extractArtifactsFromMessage(message: MessageInfo): ArtifactItem[] {
  if (message.role !== "assistant") return [];
  const cleanText = message.text.replace(/\s*ASTER_CHECKPOINT:[\s\S]*$/, "").trim();
  if (!cleanText) return [];

  const items: ArtifactItem[] = [];
  const seenIds = new Set<string>();
  const fenceRe = /```([^\r\n`]*)\r?\n([\s\S]*?)```/g;
  let match: RegExpExecArray | null;
  let matchedFence = false;

  while ((match = fenceRe.exec(cleanText)) !== null) {
    matchedFence = true;
    const language = normalizeFenceLanguage(match[1] ?? "");
    const rawContent = match[2] ?? "";
    const content = rawContent.replace(/\r?\n$/, "");
    if (!isPreviewableCodeBlock(language, content)) continue;
    const id = artifactIdForCodeBlock(message.id, language, content);
    if (seenIds.has(id)) continue;
    seenIds.add(id);
    const kind = artifactKindFromLanguage(language);
    items.push({
      id,
      messageId: message.id,
      kind,
      title: buildArtifactTitle(kind, language, content),
      language: language || "text",
      content,
      lineCount: content.split(/\r?\n/).length,
      createdAt: message.createdAt,
    });
  }

  const docId = findMessageDocArtifactId(cleanText, message.id, matchedFence);
  if (docId) {
    const kind: ArtifactKind = docId.includes(":raw-html:") ? "html" : "markdown";
    const language = kind;
    items.push({
      id: docId,
      messageId: message.id,
      kind,
      title: buildArtifactTitle(kind, language, cleanText),
      language,
      content: cleanText,
      lineCount: cleanText.split(/\r?\n/).length,
      createdAt: message.createdAt,
    });
  }
  return items;
}

// Message updates replace objects. Reuse unchanged code fences across streamed tokens.
const artifactCache = new WeakMap<MessageInfo, ArtifactItem[]>();

export function extractArtifactsFromMessages(messages: MessageInfo[]): ArtifactItem[] {
  const all: ArtifactItem[] = [];
  for (const message of messages) {
    let artifacts = artifactCache.get(message);
    if (!artifacts) {
      artifacts = extractArtifactsFromMessage(message);
      artifactCache.set(message, artifacts);
    }
    all.push(...artifacts);
  }
  return all;
}

function detectCsvDelimiter(sample: string): string {
  const firstLine = sample.split(/\r?\n/, 1)[0] ?? "";
  let tabs = 0;
  let commas = 0;
  let semis = 0;
  let inQuotes = false;
  for (let i = 0; i < firstLine.length; i += 1) {
    const ch = firstLine[i]!;
    if (ch === "\"") inQuotes = !inQuotes;
    else if (!inQuotes) {
      if (ch === "\t") tabs += 1;
      else if (ch === ",") commas += 1;
      else if (ch === ";") semis += 1;
    }
  }
  if (tabs >= commas && tabs > 0) return "\t";
  if (semis > commas && semis > 0) return ";";
  return ",";
}

export function parseCsvTable(text: string, maxRows = 200): CsvTableData {
  const trimmed = text.trim();
  if (!trimmed) return { headers: [], rows: [], totalRows: 0, truncated: false };
  const delimiter = detectCsvDelimiter(trimmed);
  const parsed: string[][] = [];
  let row: string[] = [];
  let cell = "";
  let inQuotes = false;

  for (let i = 0; i < trimmed.length; i += 1) {
    const ch = trimmed[i]!;
    if (inQuotes) {
      if (ch === "\"" && trimmed[i + 1] === "\"") {
        cell += "\"";
        i += 1;
      } else if (ch === "\"") {
        inQuotes = false;
      } else {
        cell += ch;
      }
      continue;
    }
    if (ch === "\"") {
      inQuotes = true;
    } else if (ch === delimiter) {
      row.push(cell.trim());
      cell = "";
    } else if (ch === "\r" || ch === "\n") {
      if (ch === "\r" && trimmed[i + 1] === "\n") i += 1;
      row.push(cell.trim());
      if (row.some((item) => item.length > 0)) parsed.push(row);
      row = [];
      cell = "";
    } else {
      cell += ch;
    }
  }
  row.push(cell.trim());
  if (row.some((item) => item.length > 0)) parsed.push(row);

  if (parsed.length === 0) return { headers: [], rows: [], totalRows: 0, truncated: false };
  const headers = parsed[0]!;
  const body = parsed.slice(1);
  const width = Math.max(headers.length, ...body.slice(0, maxRows).map((r) => r.length));
  const normalizeRow = (cells: string[]) => Array.from({ length: width }, (_, idx) => cells[idx] ?? "");
  return {
    headers: normalizeRow(headers),
    rows: body.slice(0, maxRows).map(normalizeRow),
    totalRows: body.length,
    truncated: body.length > maxRows,
  };
}

function escapeHtml(text: string): string {
  return text
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll("\"", "&quot;");
}

const ARTIFACT_SANDBOX_CSP = "<meta charset=\"utf-8\"><meta http-equiv=\"Content-Security-Policy\" content=\"default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; img-src data: blob:; font-src data:;\">";

export function buildSandboxedHtmlDoc(artifact: Pick<ArtifactItem, "language" | "title" | "content">): string {
  const content = artifact.content.trim();
  if (artifact.language === "svg") {
    return `<!doctype html><html><head>${ARTIFACT_SANDBOX_CSP}<title>${escapeHtml(artifact.title)}</title><style>body{margin:0;padding:16px;display:flex;justify-content:center;align-items:flex-start;background:#fff;color:#111;font-family:system-ui,sans-serif;}svg{max-width:100%;height:auto;}</style></head><body>${content}</body></html>`;
  }
  if (/<head[\s>]/i.test(content)) {
    return content.replace(/<head([^>]*)>/i, `<head$1>${ARTIFACT_SANDBOX_CSP}`);
  }
  if (/<html[\s>]/i.test(content)) {
    return content.replace(/<html([^>]*)>/i, `<html$1><head>${ARTIFACT_SANDBOX_CSP}</head>`);
  }
  return `<!doctype html><html><head>${ARTIFACT_SANDBOX_CSP}<title>${escapeHtml(artifact.title)}</title><style>body{margin:0;padding:18px;font-family:system-ui,-apple-system,sans-serif;line-height:1.6;color:#18181b;background:#ffffff;}</style></head><body>${content}</body></html>`;
}

export function buildStandaloneArtifactDoc(artifact: ArtifactItem): string {
  if (artifact.kind === "html") return buildSandboxedHtmlDoc(artifact);
  return `<!doctype html><html><head>${ARTIFACT_SANDBOX_CSP}<title>${escapeHtml(artifact.title)}</title><style>body{margin:0;padding:28px;font-family:system-ui,-apple-system,sans-serif;background:#f8fafc;color:#0f172a;line-height:1.65;}header{margin-bottom:16px;padding-bottom:12px;border-bottom:1px solid #e2e8f0;}h1{font-size:18px;margin:0 0 4px;}small{color:#64748b;}pre{white-space:pre-wrap;word-break:break-word;background:#fff;border:1px solid #e2e8f0;border-radius:10px;padding:18px;font:13px/1.6 Consolas,monospace;}</style></head><body><header><h1>${escapeHtml(artifact.title)}</h1><small>${escapeHtml(artifact.language)} · ${artifact.lineCount} 行</small></header><pre>${escapeHtml(artifact.content)}</pre></body></html>`;
}

export function openArtifactStandalone(artifact: ArtifactItem): "opened" | "downloaded" {
  const html = buildStandaloneArtifactDoc(artifact);
  const blob = new Blob([html], { type: "text/html;charset=utf-8" });
  const url = URL.createObjectURL(blob);
  const opened = window.open(url, "_blank", "noopener,noreferrer");
  if (opened) {
    setTimeout(() => URL.revokeObjectURL(url), 60_000);
    return "opened";
  }
  const link = document.createElement("a");
  link.href = url;
  link.download = `${artifact.title.replace(/[^\w\u4e00-\u9fa5.-]+/g, "_").slice(0, 60) || "artifact"}.html`;
  link.click();
  setTimeout(() => URL.revokeObjectURL(url), 10_000);
  return "downloaded";
}
