import { Worker } from "node:worker_threads";
import { extractOfficeDocumentText, isOfficeDocumentMime } from "./office-documents.ts";
import type { CToolResult } from "./c-tools.ts";
import type { DOCUMENT_TOOLS } from "../../../packages/protocol/src/index.ts";

type Tool = typeof DOCUMENT_TOOLS[number];
export const documentTitles: Record<Tool, string> = {
  document_read: "读取文档", document_create: "生成文档", document_edit: "编辑副本",
  document_convert: "转换文档", document_ocr: "识别文字", document_export: "导出文档",
};
type FileData = { bytes: Uint8Array; mimeType: string; name: string };
type Output = { file?: FileData; text: string; truncated?: boolean; note?: string };
type Scope = {
  origin: string; daemonId: string; token?: string; files: Map<string, FileData>;
  job?: Worker; busy?: boolean; abort: AbortController;
};
const scopes = new Map<string, Scope>();
export function startDocuments(turnId: string, origin: string, daemonId: string, token?: string) {
  if (scopes.has(turnId)) return false;
  scopes.set(turnId, { origin, daemonId, token, files: new Map(), abort: new AbortController() });
  return true;
}
export function closeDocuments(turnId: string) {
  const scope = scopes.get(turnId);
  scopes.delete(turnId);
  scope?.abort.abort();
  void scope?.job?.terminate();
}
export function stageDocument(turnId: string, name: string, mimeType: string, bytes: Uint8Array) {
  const files = scopes.get(turnId)?.files;
  if (!files) return;
  let key = name;
  for (let n = 2; files.has(key); n++) key = n + "-" + name;
  files.set(key, { name: key, bytes, mimeType });
  return key;
}

async function runJob(scope: Scope, tool: Tool, args: Record<string, unknown>, source?: FileData) {
  let officeText: string | undefined;
  if (source && isOfficeDocumentMime(source.mimeType)) {
    const result = extractOfficeDocumentText(source.bytes, source.mimeType, source.name);
    if (!result.ok) throw new Error(result.error);
    officeText = result.text;
  }
  const job = new Worker(new URL("./c-tools/documents.mjs", import.meta.url), {
    workerData: { tool, args, source, officeText }, resourceLimits: { maxOldGenerationSizeMb: 320 },
  });
  scope.job = job;
  try {
    return await new Promise<Output>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("文档处理超时，请减少页数或缩小文件")), tool === "document_ocr" ? 120000 : 35000);
      job.once("error", reject);
      job.once("message", (data) => data.error ? reject(new Error(data.error)) : resolve(data));
      job.once("exit", () => { clearTimeout(timer); reject(new Error("文档任务已结束")); });
    });
  } finally {
    await job.terminate();
    scope.job = undefined;
  }
}

export async function executeDocument(turnId: string, requestId: string, tool: Tool, args: Record<string, unknown>, active: () => boolean): Promise<CToolResult> {
  const scope = scopes.get(turnId);
  if (!scope || scope.busy || !active()) return { ok: false, code: "DOCUMENT_UNAVAILABLE", error: "轮次不可用或文档处理中，请逐个处理" };
  scope.busy = true;
  try {
    const source = typeof args.source === "string" ? scope.files.get(args.source) : undefined;
    if (!source && (args.source !== undefined || (tool !== "document_create" && tool !== "document_export"))) {
      throw new Error("请指定本轮附件名。可用文件 " + [...scope.files.keys()].join(", "));
    }
    const { file, text, note, truncated } = await runJob(scope, tool, args, source);
    if (!active() || scope.abort.signal.aborted) throw new Error("轮次已结束");
    if (!file) {
      const offset = Number(args.offset ?? 0);
      if (!Number.isSafeInteger(offset) || offset < 0) throw new Error("无效起始位置");
      const end = offset + (requestId ? 12000 : 64000);
      return { ok: true, result: { source: source?.name, text: text.slice(offset, end), note, truncated,
        nextOffset: text.length > end ? end : undefined } };
    }
    if (scope.files.has(file.name)) throw new Error("文件名重复，请为副本指定新名称");
    // Reopen generated output before publishing. Check readability without
    // inferring that structural validity proves user requirements were met.
    if (isOfficeDocumentMime(file.mimeType)) {
      const verified = extractOfficeDocumentText(file.bytes, file.mimeType, file.name);
      if (!verified.ok) throw new Error("生成文件回读失败 " + verified.error);
    } else if (file.mimeType === "application/pdf" && text.trim()) {
      const verified = await runJob(scope, "document_read", { source: file.name }, file);
      if (!verified.text.trim()) throw new Error("生成 PDF 无法回读");
    }
    if (!active() || scope.abort.signal.aborted) throw new Error("轮次已结束");
    const response = await fetch(new URL("/api/documents/deliver", scope.origin), {
      method: "POST", redirect: "error",
      headers: { "content-type": "application/json", "x-aster-turn-id": turnId, "x-aster-daemon-id": scope.daemonId,
        ...(scope.token ? { authorization: "Bearer " + scope.token } : {}) },
      signal: AbortSignal.any([scope.abort.signal, AbortSignal.timeout(10000)]),
      body: JSON.stringify({ requestId, name: file.name, mimeType: file.mimeType, preview: (note ? note + "\n\n" : "") + text.slice(0, 1200), base64: Buffer.from(file.bytes).toString("base64") }),
    });
    if (!response.ok) throw new Error("文档交付失败 HTTP " + response.status);
    const { attachment } = await response.json() as { attachment: { id: string } };
    scope.files.set(file.name, file);
    return { ok: true, result: { name: file.name, size: file.bytes.length, attachmentId: attachment.id, delivered: true, note } };
  } catch (err) {
    return { ok: false, code: "DOCUMENT_ERROR", error: err instanceof Error ? err.message : "文档处理失败" };
  } finally { scope.busy = false; }
}
