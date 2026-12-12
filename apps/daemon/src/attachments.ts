import { executeDocument, stageDocument } from "./document-tools.ts";
// 附件进模型：daemon 按 Worker 下发的附件元数据取回图片本体，
// 逐项校验引用、类型、体积与 SHA256 后转成 ACP 图片内容块。
// 任何一项校验失败都必须在本轮提交提示词之前终止，不能降级成“没有图片”继续执行。
import { createHash } from "node:crypto";
import {
  extractOfficeDocumentText,
  isOfficeDocumentMime,
  OFFICE_DOCUMENT_MIME_TYPES,
} from "./office-documents.ts";
import { extractPdfText } from "./pdf-text.ts";

/** 单张图片允许送进模型的上限；与上传上限分开，避免把超大原图塞进引擎上下文。 */
export const MAX_MODEL_IMAGE_BYTES = 8 * 1024 * 1024;
export const MAX_MODEL_IMAGES_PER_TURN = 4;
export const MAX_TEXT_ATTACHMENT_CHARS = 64_000;
const DEFAULT_TIMEOUT_MS = 20_000;
const ALLOWED_IMAGE_TYPES = new Set(["image/png", "image/jpeg", "image/webp", "image/gif"]);
export const ALLOWED_DOCUMENT_TYPES = new Set([
  "text/plain",
  "text/markdown",
  "text/csv",
  "application/json",
  "application/xml",
  "text/xml",
  "text/yaml",
  "application/x-yaml",
  "application/javascript",
  "text/javascript",
  "text/css",
  "application/pdf",
  ...OFFICE_DOCUMENT_MIME_TYPES,
]);
const ATTACHMENT_ID_PATTERN = /^[A-Za-z0-9-]{8,64}$/;
const SHA256_PATTERN = /^[0-9a-f]{64}$/;

export interface AttachmentMeta {
  id: string;
  name: string;
  mimeType: string;
  size: number;
  storageRef: string;
  sha256: string;
}

export interface AcpImageBlock {
  type: "image";
  mimeType: string;
  /** base64（不带 data: 前缀），只存在于本轮请求内，不落盘、不写日志。 */
  data: string;
}

export interface AcpTextBlock {
  type: "text";
  name: string;
  mimeType: string;
  text: string;
}

export interface TempAttachmentFile {
  name: string;
  mimeType: string;
  bytes: Uint8Array;
}

export type ResolveAttachmentsResult =
  | { ok: true; blocks: AcpImageBlock[] }
  | { ok: false; error: string; code: string };

export type ResolveTurnAttachmentsResult =
  | { ok: true; images: AcpImageBlock[]; texts: AcpTextBlock[]; files?: TempAttachmentFile[] }
  | { ok: false; error: string; code: string };

/** 从 daemon 的 ws(s) 连接地址换算出 Worker 的 HTTP 根地址。 */
export function workerHttpOrigin(cloudUrl: URL): string {
  const url = new URL(cloudUrl.toString());
  url.protocol = url.protocol === "wss:" ? "https:" : "http:";
  url.search = "";
  url.hash = "";
  return url.origin;
}

function fail(error: string, code: string): ResolveAttachmentsResult {
  return { ok: false, error, code };
}

function sha256Hex(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

async function fetchVerifiedAttachmentBytes(input: {
  item: AttachmentMeta;
  allowedTypes: Set<string>;
  origin: string;
  token?: string;
  turnId?: string;
  daemonId?: string;
  fetchImpl: typeof fetch;
  maxBytes: number;
  timeoutMs: number;
}): Promise<{ ok: true; buffer: Uint8Array } | { ok: false; error: string; code: string }> {
  const { item } = input;
  if (!item || typeof item !== "object") return { ok: false, error: "附件元数据无效", code: "INVALID_ATTACHMENT" };
  const id = typeof item.id === "string" ? item.id : "";
  if (!ATTACHMENT_ID_PATTERN.test(id)) return { ok: false, error: "附件标识无效", code: "INVALID_ATTACHMENT" };
  if (item.storageRef !== `attachment://${id}`) return { ok: false, error: "附件引用与标识不一致，已拒绝派发", code: "ATTACHMENT_REF_MISMATCH" };
  if (!input.allowedTypes.has(item.mimeType)) {
    return { ok: false, error: `不支持的附件类型：${String(item.mimeType || "未知")}`, code: "UNSUPPORTED_MEDIA_TYPE" };
  }
  if (!Number.isInteger(item.size) || item.size <= 0) return { ok: false, error: "附件大小无效", code: "INVALID_ATTACHMENT" };
  if (item.size > input.maxBytes) {
    return { ok: false, error: `附件超过模型投递上限（${Math.floor(input.maxBytes / 1024 / 1024)} MB）`, code: "ATTACHMENT_TOO_LARGE" };
  }
  if (!SHA256_PATTERN.test(item.sha256)) return { ok: false, error: "附件哈希无效", code: "INVALID_ATTACHMENT" };

  const url = `${input.origin.replace(/\/+$/, "")}/api/attachments/${encodeURIComponent(id)}`;
  let response: Response;
  try {
    response = await input.fetchImpl(url, {
      headers: {
        ...(input.token ? { authorization: `Bearer ${input.token}` } : {}),
        ...(input.turnId ? { "x-aster-turn-id": input.turnId } : {}),
        ...(input.daemonId ? { "x-aster-daemon-id": input.daemonId } : {}),
      },
      signal: AbortSignal.timeout(input.timeoutMs),
    });
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    return { ok: false, error: `取回附件失败：${reason}`, code: "ATTACHMENT_FETCH_FAILED" };
  }
  if (!response.ok) {
    return { ok: false, error: `取回附件失败：服务返回 ${response.status}`, code: "ATTACHMENT_FETCH_FAILED" };
  }
  const buffer = new Uint8Array(await response.arrayBuffer());
  if (buffer.byteLength !== item.size) {
    return { ok: false, error: `附件体积与记录不一致（记录 ${item.size}，实际 ${buffer.byteLength}）`, code: "ATTACHMENT_SIZE_MISMATCH" };
  }
  if (sha256Hex(buffer) !== item.sha256) {
    return { ok: false, error: "附件内容校验失败（SHA256 不匹配）", code: "ATTACHMENT_HASH_MISMATCH" };
  }
  return { ok: true, buffer };
}

/**
 * 取回并校验图片附件。调用方必须在本轮 prompt 提交前完成；失败即 before_accept。
 * fetch/超时/内容不匹配都按“无法确认附件内容”处理，不猜测、不重试。
 */
export async function resolveAttachmentImages(input: {
  attachments: AttachmentMeta[];
  origin: string;
  token?: string;
  /** P1：下载绑定到当前轮次与执行机；Worker 只放行该轮用户消息引用过的附件。 */
  turnId?: string;
  daemonId?: string;
  fetchImpl?: typeof fetch;
  maxImages?: number;
  maxBytes?: number;
  timeoutMs?: number;
}): Promise<ResolveAttachmentsResult> {
  const list = Array.isArray(input.attachments) ? input.attachments : [];
  if (list.length === 0) return { ok: true, blocks: [] };
  const maxImages = input.maxImages ?? MAX_MODEL_IMAGES_PER_TURN;
  const maxBytes = input.maxBytes ?? MAX_MODEL_IMAGE_BYTES;
  if (list.length > maxImages) return fail(`一轮最多携带 ${maxImages} 张图片`, "TOO_MANY_ATTACHMENTS");

  const fetchImpl = input.fetchImpl ?? fetch;
  const blocks: AcpImageBlock[] = [];
  for (const item of list) {
    const res = await fetchVerifiedAttachmentBytes({
      item,
      allowedTypes: ALLOWED_IMAGE_TYPES,
      origin: input.origin,
      token: input.token,
      turnId: input.turnId,
      daemonId: input.daemonId,
      fetchImpl,
      maxBytes,
      timeoutMs: input.timeoutMs ?? DEFAULT_TIMEOUT_MS,
    });
    if (!res.ok) return res;
    blocks.push({
      type: "image",
      mimeType: item.mimeType,
      data: Buffer.from(res.buffer).toString("base64"),
    });
  }

  return { ok: true, blocks };
}

/**
 * 取回并校验本轮全部附件（图片 + 通用文档）。
 * 图片转 ACP image 块；文本类文档解码为文本上下文，PDF 提供元数据摘要。
 */
export async function resolveTurnAttachments(input: {
  attachments: AttachmentMeta[];
  origin: string;
  token?: string;
  turnId?: string;
  daemonId?: string;
  fetchImpl?: typeof fetch;
  maxAttachments?: number;
  maxBytes?: number;
  timeoutMs?: number;
}): Promise<ResolveTurnAttachmentsResult> {
  const list = Array.isArray(input.attachments) ? input.attachments : [];
  if (list.length === 0) return { ok: true, images: [], texts: [] };
  const maxAttachments = input.maxAttachments ?? MAX_MODEL_IMAGES_PER_TURN;
  const maxBytes = input.maxBytes ?? MAX_MODEL_IMAGE_BYTES;
  if (list.length > maxAttachments) return { ok: false, error: `一轮最多携带 ${maxAttachments} 个附件`, code: "TOO_MANY_ATTACHMENTS" };

  const allowedTypes = new Set([...ALLOWED_IMAGE_TYPES, ...ALLOWED_DOCUMENT_TYPES]);
  const fetchImpl = input.fetchImpl ?? fetch;
  const images: AcpImageBlock[] = [];
  const texts: AcpTextBlock[] = [];
  const files: TempAttachmentFile[] = [];
  const decoder = new TextDecoder("utf-8", { fatal: false });

  for (const item of list) {
    const res = await fetchVerifiedAttachmentBytes({
      item,
      allowedTypes,
      origin: input.origin,
      token: input.token,
      turnId: input.turnId,
      daemonId: input.daemonId,
      fetchImpl,
      maxBytes,
      timeoutMs: input.timeoutMs ?? DEFAULT_TIMEOUT_MS,
    });
    if (!res.ok) return res;
    const stagedName = input.turnId && stageDocument(input.turnId, item.name, item.mimeType, res.buffer);

    if (ALLOWED_IMAGE_TYPES.has(item.mimeType)) {
      images.push({
        type: "image",
        mimeType: item.mimeType,
        data: Buffer.from(res.buffer).toString("base64"),
      });
      continue;
    }

    if (item.mimeType === "application/pdf") {
      files.push({ name: item.name, mimeType: item.mimeType, bytes: res.buffer });
      // Use PDF.js in the isolated document worker when this turn has document tools.
      let pdfText = "";
      if (input.turnId && stagedName) {
        const result = await executeDocument(input.turnId, "", "document_read", { source: stagedName }, () => true);
        if (result.ok) {
          const payload = result.result as { text: string; nextOffset?: number };
          pdfText = payload.text + (payload.nextOffset ? "\n（后续正文可用 document_read 的 offset 参数继续读取）" : "");
        }
      }
      if (!pdfText) pdfText = extractPdfText(res.buffer, MAX_TEXT_ATTACHMENT_CHARS);
      texts.push({
        type: "text",
        name: stagedName || item.name,
        mimeType: item.mimeType,
        text: pdfText || `【附件 PDF：${item.name}，${item.size} 字节】未从 PDF 文本层提取到可读文本（可能为扫描件或特殊字体编码），可读取暂存的本地文件路径检查。`,
      });
      continue;
    }

    if (isOfficeDocumentMime(item.mimeType)) {
      const parsed = extractOfficeDocumentText(res.buffer, item.mimeType, item.name);
      if (!parsed.ok) return parsed;
      const clipped = parsed.text.length > MAX_TEXT_ATTACHMENT_CHARS
        ? `${parsed.text.slice(0, MAX_TEXT_ATTACHMENT_CHARS)}\n…（已截断）`
        : parsed.text;
      if (parsed.text.length > MAX_TEXT_ATTACHMENT_CHARS) {
        files.push({ name: item.name, mimeType: item.mimeType, bytes: res.buffer });
      }
      texts.push({
        type: "text",
        name: item.name,
        mimeType: item.mimeType,
        text: clipped,
      });
      continue;
    }

    const decoded = decoder.decode(res.buffer);
    const text = decoded.length > MAX_TEXT_ATTACHMENT_CHARS
      ? `${decoded.slice(0, MAX_TEXT_ATTACHMENT_CHARS)}\n…（已截断，完整内容已存入本地只读附件路径）`
      : decoded;
    if (decoded.length > MAX_TEXT_ATTACHMENT_CHARS) {
      files.push({ name: item.name, mimeType: item.mimeType, bytes: res.buffer });
    }
    texts.push({
      type: "text",
      name: item.name,
      mimeType: item.mimeType,
      text,
    });
  }

  return { ok: true, images, texts, ...(files.length > 0 ? { files } : {}) };
}
