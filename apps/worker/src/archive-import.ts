import type { ExternalSessionSummary } from "../../../packages/protocol/src/index.ts";

const MAX_ARCHIVE_BYTES = 16 * 1024 * 1024;
const MAX_ZIP_ENTRIES = 120;
const MAX_UNCOMPRESSED_BYTES = 24 * 1024 * 1024;
const MAX_CONVERSATIONS = 60;
const MAX_MESSAGES_PER_CONVERSATION = 80;

export interface ParsedArchiveConversation {
  index: number;
  source: ExternalSessionSummary["source"];
  title: string;
  updatedAt: number;
  messageCount: number;
  preview: string;
  messages: Array<{ role: "user" | "assistant"; text: string; createdAt?: number }>;
}

type DecompressionStreamCtor = new (format: string) => ReadableWritablePair<Uint8Array, Uint8Array>;

async function inflateRawBytes(compressed: Uint8Array, expectedSize: number): Promise<Uint8Array> {
  const Ctor = (globalThis as { DecompressionStream?: DecompressionStreamCtor }).DecompressionStream;
  if (!Ctor) throw new Error("当前运行环境不支持 DEFLATE 解压，请上传解压后的 JSON 文件");
  const stream = new Blob([Uint8Array.from(compressed)]).stream().pipeThrough(new Ctor("deflate-raw"));
  const outBuf = new Uint8Array(await new Response(stream).arrayBuffer());
  if (expectedSize > 0 && outBuf.byteLength > MAX_UNCOMPRESSED_BYTES) {
    throw new Error("导出包解压体积超出安全上限");
  }
  return outBuf;
}

function findEndOfCentralDirectory(bytes: Uint8Array): number {
  const minOffset = Math.max(0, bytes.length - 65557);
  for (let i = bytes.length - 22; i >= minOffset; i -= 1) {
    if (bytes[i] === 0x50 && bytes[i + 1] === 0x4b && bytes[i + 2] === 0x05 && bytes[i + 3] === 0x06) {
      return i;
    }
  }
  return -1;
}

export async function extractZipJsonEntries(bytes: Uint8Array): Promise<Array<{ name: string; text: string }>> {
  if (bytes.byteLength > MAX_ARCHIVE_BYTES) throw new Error("导入包超过 16 MiB 上限");
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const eocdOffset = findEndOfCentralDirectory(bytes);
  if (eocdOffset < 0) throw new Error("无效的 ZIP 压缩包（找不到目录尾签名）");

  const entryCount = view.getUint16(eocdOffset + 10, true);
  const cdOffset = view.getUint32(eocdOffset + 16, true);
  if (entryCount > MAX_ZIP_ENTRIES) {
    throw new Error(`ZIP 内文件数量过多（>${MAX_ZIP_ENTRIES}），请单独导出对话 JSON 文件`);
  }

  const decoder = new TextDecoder("utf-8", { fatal: false });
  const results: Array<{ name: string; text: string }> = [];
  let cursor = cdOffset;
  let totalUncompressed = 0;

  for (let i = 0; i < entryCount && cursor + 46 <= bytes.length; i += 1) {
    if (view.getUint32(cursor, true) !== 0x02014b50) break;
    const method = view.getUint16(cursor + 10, true);
    const compSize = view.getUint32(cursor + 20, true);
    const uncompSize = view.getUint32(cursor + 24, true);
    const nameLen = view.getUint16(cursor + 28, true);
    const extraLen = view.getUint16(cursor + 30, true);
    const commentLen = view.getUint16(cursor + 32, true);
    const localHeaderOffset = view.getUint32(cursor + 42, true);

    const name = decoder.decode(bytes.subarray(cursor + 46, cursor + 46 + nameLen));
    cursor += 46 + nameLen + extraLen + commentLen;

    const lower = name.toLowerCase();
    if (!lower.endsWith(".json") && !lower.endsWith(".jsonl") && !lower.endsWith(".html")) continue;
    if (uncompSize > MAX_UNCOMPRESSED_BYTES || totalUncompressed + uncompSize > MAX_UNCOMPRESSED_BYTES) continue;
    if (localHeaderOffset + 30 > bytes.length || view.getUint32(localHeaderOffset, true) !== 0x04034b50) continue;

    const localNameLen = view.getUint16(localHeaderOffset + 26, true);
    const localExtraLen = view.getUint16(localHeaderOffset + 28, true);
    const dataStart = localHeaderOffset + 30 + localNameLen + localExtraLen;
    if (dataStart + compSize > bytes.length) continue;

    const compressedSlice = bytes.subarray(dataStart, dataStart + compSize);
    let rawBytes: Uint8Array;
    if (method === 0) {
      rawBytes = compressedSlice;
    } else if (method === 8) {
      rawBytes = await inflateRawBytes(compressedSlice, uncompSize);
    } else {
      continue;
    }
    totalUncompressed += rawBytes.byteLength;
    results.push({ name, text: decoder.decode(rawBytes) });
  }
  return results;
}

function flattenContent(raw: unknown): string {
  if (typeof raw === "string") return raw.trim();
  if (Array.isArray(raw)) {
    return raw
      .map((item) => {
        if (typeof item === "string") return item;
        if (item && typeof item === "object") {
          const r = item as Record<string, unknown>;
          return typeof r.text === "string" ? r.text : typeof r.content === "string" ? r.content : "";
        }
        return "";
      })
      .filter(Boolean)
      .join("\n")
      .trim();
  }
  if (raw && typeof raw === "object") {
    const rec = raw as Record<string, unknown>;
    if (Array.isArray(rec.parts)) return flattenContent(rec.parts);
    if (typeof rec.text === "string") return rec.text.trim();
    if (typeof rec.content === "string") return rec.content.trim();
  }
  return "";
}

function parseTimestampMs(raw: unknown): number | undefined {
  if (typeof raw === "number" && Number.isFinite(raw) && raw > 0) {
    return raw < 1e12 ? Math.trunc(raw * 1000) : Math.trunc(raw);
  }
  if (typeof raw === "string" && raw.trim()) {
    const parsed = Date.parse(raw.trim());
    if (Number.isFinite(parsed)) return parsed;
  }
  return undefined;
}

function parseChatGptConversation(entry: Record<string, unknown>, index: number): ParsedArchiveConversation | undefined {
  const mapping = entry.mapping;
  if (!mapping || typeof mapping !== "object" || Array.isArray(mapping)) return undefined;
  const mapRec = mapping as Record<string, { parent?: unknown; message?: Record<string, unknown> }>;
  const chain: Array<{ role: "user" | "assistant"; text: string; createdAt?: number }> = [];

  let curId = typeof entry.current_node === "string" ? entry.current_node : "";
  if (!curId || !mapRec[curId]) {
    const keys = Object.keys(mapRec);
    curId = keys[keys.length - 1] ?? "";
  }
  const visited = new Set<string>();
  const rawNodes: Array<Record<string, unknown>> = [];
  while (curId && !visited.has(curId)) {
    visited.add(curId);
    const node = mapRec[curId];
    if (!node) break;
    if (node.message && typeof node.message === "object") rawNodes.push(node.message);
    curId = typeof node.parent === "string" ? node.parent : "";
  }
  rawNodes.reverse();
  for (const msg of rawNodes) {
    const author = (msg.author as { role?: unknown } | undefined)?.role;
    const role = author === "user" ? "user" : author === "assistant" ? "assistant" : undefined;
    if (!role) continue;
    const text = flattenContent(msg.content);
    if (!text) continue;
    chain.push({ role, text: text.slice(0, 6000), ...(parseTimestampMs(msg.create_time) ? { createdAt: parseTimestampMs(msg.create_time) } : {}) });
  }
  if (chain.length === 0) return undefined;
  const messages = chain.slice(-MAX_MESSAGES_PER_CONVERSATION);
  const title = (typeof entry.title === "string" && entry.title.trim()) || messages.find((m) => m.role === "user")?.text.replace(/\s+/g, " ").slice(0, 48) || "ChatGPT 对话";
  const updatedAt = parseTimestampMs(entry.update_time) ?? parseTimestampMs(entry.create_time) ?? Date.now();
  return {
    index,
    source: "chatgpt",
    title,
    updatedAt,
    messageCount: messages.length,
    preview: (messages.find((m) => m.role === "user")?.text ?? messages[0]!.text).replace(/\s+/g, " ").slice(0, 120),
    messages,
  };
}

function parseClaudeConversation(entry: Record<string, unknown>, index: number): ParsedArchiveConversation | undefined {
  if (!Array.isArray(entry.chat_messages)) return undefined;
  const messages: Array<{ role: "user" | "assistant"; text: string; createdAt?: number }> = [];
  for (const raw of entry.chat_messages) {
    if (!raw || typeof raw !== "object") continue;
    const item = raw as Record<string, unknown>;
    const sender = item.sender ?? item.role;
    const role = sender === "human" || sender === "user" ? "user" : sender === "assistant" ? "assistant" : undefined;
    if (!role) continue;
    const text = flattenContent(item.text ?? item.content);
    if (!text) continue;
    const createdAt = parseTimestampMs(item.created_at);
    messages.push({ role, text: text.slice(0, 6000), ...(createdAt ? { createdAt } : {}) });
  }
  if (messages.length === 0) return undefined;
  const trimmed = messages.slice(-MAX_MESSAGES_PER_CONVERSATION);
  const title = (typeof entry.name === "string" && entry.name.trim()) || trimmed.find((m) => m.role === "user")?.text.replace(/\s+/g, " ").slice(0, 48) || "Claude 对话";
  const updatedAt = parseTimestampMs(entry.updated_at) ?? parseTimestampMs(entry.created_at) ?? Date.now();
  return {
    index,
    source: "claude",
    title,
    updatedAt,
    messageCount: trimmed.length,
    preview: (trimmed.find((m) => m.role === "user")?.text ?? trimmed[0]!.text).replace(/\s+/g, " ").slice(0, 120),
    messages: trimmed,
  };
}

function parseGeminiActivities(items: unknown[]): ParsedArchiveConversation[] {
  const out: ParsedArchiveConversation[] = [];
  for (const raw of items) {
    if (!raw || typeof raw !== "object") continue;
    const rec = raw as Record<string, unknown>;
    const rawPrompt = typeof rec.title === "string" ? rec.title.replace(/^Prompted\s+/i, "").trim() : "";
    const safeHtml = Array.isArray(rec.safeHtmlItem) ? rec.safeHtmlItem : [];
    const replyParts = safeHtml
      .map((s) => (s && typeof s === "object" && typeof (s as { html?: unknown }).html === "string"
        ? String((s as { html: string }).html).replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim()
        : ""))
      .filter(Boolean);
    const messages: Array<{ role: "user" | "assistant"; text: string; createdAt?: number }> = [];
    const ts = parseTimestampMs(rec.time);
    if (rawPrompt) messages.push({ role: "user", text: rawPrompt.slice(0, 6000), ...(ts ? { createdAt: ts } : {}) });
    if (replyParts.length > 0) messages.push({ role: "assistant", text: replyParts.join("\n").slice(0, 6000), ...(ts ? { createdAt: ts + 1 } : {}) });
    if (messages.length === 0) continue;
    out.push({
      index: out.length,
      source: "gemini",
      title: (rawPrompt || replyParts[0] || "Gemini 对话").slice(0, 48),
      updatedAt: ts ?? Date.now(),
      messageCount: messages.length,
      preview: (rawPrompt || replyParts[0] || "").slice(0, 120),
      messages,
    });
    if (out.length >= MAX_CONVERSATIONS) break;
  }
  return out;
}

export function parseExportJsonText(text: string): ParsedArchiveConversation[] {
  const trimmed = text.trim();
  if (!trimmed) return [];
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    return [];
  }
  const list = Array.isArray(parsed)
    ? parsed
    : parsed && typeof parsed === "object" && Array.isArray((parsed as { conversations?: unknown }).conversations)
      ? (parsed as { conversations: unknown[] }).conversations
      : parsed && typeof parsed === "object"
        ? [parsed]
        : [];
  const results: ParsedArchiveConversation[] = [];
  for (const item of list) {
    if (!item || typeof item !== "object") continue;
    const rec = item as Record<string, unknown>;
    const chatGpt = parseChatGptConversation(rec, results.length);
    if (chatGpt) {
      results.push(chatGpt);
    } else {
      const claude = parseClaudeConversation(rec, results.length);
      if (claude) results.push(claude);
    }
    if (results.length >= MAX_CONVERSATIONS) break;
  }
  if (results.length === 0 && list.some((i) => i && typeof i === "object" && ("safeHtmlItem" in (i as object) || "header" in (i as object)))) {
    return parseGeminiActivities(list);
  }
  return results;
}

export async function parseExportArchiveBytes(filename: string, rawBytes: Uint8Array): Promise<ParsedArchiveConversation[]> {
  const lower = filename.toLowerCase();
  if (lower.endsWith(".zip")) {
    const entries = await extractZipJsonEntries(rawBytes);
    const prioritized = entries.sort((a, b) => {
      const aHit = /conversations\.json|activity\.json/i.test(a.name) ? 0 : 1;
      const bHit = /conversations\.json|activity\.json/i.test(b.name) ? 0 : 1;
      return aHit - bHit;
    });
    const merged: ParsedArchiveConversation[] = [];
    for (const entry of prioritized) {
      for (const conv of parseExportJsonText(entry.text)) {
        merged.push({ ...conv, index: merged.length });
        if (merged.length >= MAX_CONVERSATIONS) return merged;
      }
    }
    return merged;
  }
  const text = new TextDecoder("utf-8", { fatal: false }).decode(rawBytes);
  return parseExportJsonText(text);
}
