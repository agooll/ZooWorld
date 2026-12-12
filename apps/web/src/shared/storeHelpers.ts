import { normalizeLegacyModelId } from "../../../../packages/protocol/src/index.ts";
import type {
  ApprovalInfo,
  AttachmentInfo,
  BotInfo,
  BotTaskInfo,
  GoalInfo,
  MemoryInfo,
  MessageInfo,
  ThreadInfo,
  TurnInfo,
  TurnStatus,
} from "./types.ts";

/** 2A：一次点击的作用域。仅影响写入意图，不新增持久化字段。 */
export type ModelScope = "thread" | "bot";

export type ToastTone = "error" | "success" | "info";

export interface ToastState {
  id: number;
  message: string;
  tone?: ToastTone;
}

const ERROR_TOAST_PATTERN = /(失败|无法|不支持|不可用|错误|异常|请先|请提供|无效|拒绝|断开|超时|缺失|冲突|未找到)/;

/** 根据文案语义自动推断提示气泡类型，显式传入 tone 时以调用方为准。 */
export function inferToastTone(message: string, explicitTone?: ToastTone): ToastTone {
  if (explicitTone) return explicitTone;
  if (ERROR_TOAST_PATTERN.test(message)) return "error";
  if (/^已/.test(message.trim()) || /(成功|已绑定|已恢复|已创建|已归档|已清空|已更新|已停止)/.test(message)) {
    return "success";
  }
  return "info";
}

const ongoingStatuses = new Set<TurnStatus>([
  "queued",
  "running",
  "waiting_approval",
  "waiting_daemon",
]);

export function isOngoing(turn: TurnInfo | null): boolean {
  return turn !== null && ongoingStatuses.has(turn.status);
}

/** 正在执行中的轮次状态（不含 queued）。 */
export function isTurnActivelyRunning(turn: Pick<TurnInfo, "status"> | null | undefined): boolean {
  return Boolean(
    turn && (turn.status === "running" || turn.status === "waiting_approval" || turn.status === "waiting_daemon"),
  );
}

/** 判断模型引用是否为 Pi 工具模型（按前缀判定）。 */
export function isPiModelId(modelId: unknown): boolean {
  return typeof modelId === "string" && modelId.trim().toLowerCase().startsWith("pi:");
}

/** 直连模型（Pi 工具引擎）：不使用 OpenCode ACP 会话。 */
export function isDirectModelId(modelId: unknown): boolean {
  return isPiModelId(modelId);
}

/**
 * 在目录里找当前模型：先按原 id，再按历史 `api:` 归一化后的 `pi:` 找。
 * 这样旧会话的 `api:` 引用仍能匹配到同一条可执行条目，不会被误判为"不可用"。
 */
export function catalogModelFor<T extends { id: string }>(modelId: string, models: readonly T[]): T | undefined {
  return models.find((model) => model.id === modelId)
    ?? models.find((model) => model.id === normalizeLegacyModelId(modelId));
}

export function byNewest(a: ThreadInfo, b: ThreadInfo): number {
  return b.updatedAt - a.updatedAt;
}

export function upsertThread(threads: ThreadInfo[], thread: ThreadInfo): ThreadInfo[] {
  const exists = threads.some((item) => item.id === thread.id);
  return (exists
    ? threads.map((item) => (item.id === thread.id ? thread : item))
    : [thread, ...threads]
  ).sort(byNewest);
}

// Arrays are immutable. Replacements keep their positions and reuse the same index.
const positions = new WeakMap<object, Map<string, number>>();
export function indexedRow<T extends { id: string }>(rows: T[], id: string) {
  let index = positions.get(rows);
  if (!index) {
    index = new Map(rows.map((row, i) => [row.id, i]));
    positions.set(rows, index);
  }
  return index.get(id) ?? -1;
}

function upsertById<T extends { id: string; createdAt: number }>(rows: T[], row: T) {
  const index = indexedRow(rows, row.id);
  if (index < 0) {
    const next = [...rows, row];
    if (rows.length && rows[rows.length - 1]!.createdAt > row.createdAt) next.sort((a, b) => a.createdAt - b.createdAt);
    return next;
  }
  if (rows[index] === row) return rows;
  const next = rows.slice();
  next[index] = row;
  positions.set(next, positions.get(rows)!);
  return next;
}

export const upsertMessage = upsertById<MessageInfo>;
export const upsertBotTask = upsertById<BotTaskInfo>;
export const upsertApproval = upsertById<ApprovalInfo>;

export function upsertGoal(goals: GoalInfo[], goal: GoalInfo): GoalInfo[] {
  const exists = goals.some((item) => item.id === goal.id);
  return (exists ? goals.map((item) => (item.id === goal.id ? goal : item)) : [goal, ...goals])
    .sort((a, b) => b.updatedAt - a.updatedAt);
}

export function upsertMemory(memories: MemoryInfo[], memory: MemoryInfo): MemoryInfo[] {
  const exists = memories.some((item) => item.id === memory.id);
  return (exists ? memories.map((item) => (item.id === memory.id ? memory : item)) : [memory, ...memories])
    .sort((a, b) => b.updatedAt - a.updatedAt);
}

export function upsertQueuedTurn(list: TurnInfo[], turn: TurnInfo): TurnInfo[] {
  const index = list.findIndex((item) => item.id === turn.id);
  const next = index === -1 ? [...list, turn] : list.map((item) => (item.id === turn.id ? turn : item));
  return next.sort((a, b) => (a.queueOrder ?? 0) - (b.queueOrder ?? 0) || (a.createdAt ?? 0) - (b.createdAt ?? 0));
}

export function sendFingerprint(threadId: string, text: string, attachments: AttachmentInfo[]): string {
  return `${threadId}\n${text}\n${attachments.map((item) => item.id).join(",")}`;
}

const DOCUMENT_MIME_BY_EXT: Record<string, string> = {
  ".txt": "text/plain",
  ".md": "text/markdown",
  ".markdown": "text/markdown",
  ".json": "application/json",
  ".csv": "text/csv",
  ".yaml": "text/yaml",
  ".yml": "text/yaml",
  ".xml": "application/xml",
  ".ts": "text/plain",
  ".tsx": "text/plain",
  ".js": "text/javascript",
  ".jsx": "text/javascript",
  ".py": "text/plain",
  ".css": "text/css",
  ".pdf": "application/pdf",
  ".docx": "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  ".xlsx": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  ".pptx": "application/vnd.openxmlformats-officedocument.presentationml.presentation",
};

const EXTRA_DOCUMENT_MIMES = new Set([
  "application/json",
  "application/pdf",
  "application/xml",
  "application/x-yaml",
  "application/javascript",
  "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  "application/vnd.openxmlformats-officedocument.presentationml.presentation",
]);

export function resolveDocumentMimeType(file: File): string | null {
  const rawType = file.type.trim().toLowerCase();
  const lower = file.name.toLowerCase();
  const ext = Object.keys(DOCUMENT_MIME_BY_EXT).find((suffix) => lower.endsWith(suffix));
  if (rawType && (rawType.startsWith("text/") || EXTRA_DOCUMENT_MIMES.has(rawType))) {
    return rawType;
  }
  return ext ? DOCUMENT_MIME_BY_EXT[ext]! : null;
}

async function readFileAsDataUrl(file: File): Promise<string> {
  if (typeof FileReader === "undefined") {
    const bytes = new Uint8Array(await file.arrayBuffer());
    let binary = "";
    for (let i = 0; i < bytes.length; i += 1) binary += String.fromCharCode(bytes[i]!);
    const mime = inferImageMimeType(file) || file.type || "application/octet-stream";
    return `data:${mime};base64,${btoa(binary)}`;
  }
  return new Promise<string>((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result ?? ""));
    reader.onerror = () => reject(reader.error ?? new Error("无法读取文件"));
    reader.readAsDataURL(file);
  });
}

function inferImageMimeType(file: File): string {
  const raw = file.type.trim().toLowerCase();
  if (raw.startsWith("image/")) return raw;
  const lower = file.name.toLowerCase();
  if (lower.endsWith(".gif")) return "image/gif";
  if (lower.endsWith(".webp")) return "image/webp";
  if (lower.endsWith(".apng")) return "image/apng";
  if (lower.endsWith(".png")) return "image/png";
  if (lower.endsWith(".jpg") || lower.endsWith(".jpeg")) return "image/jpeg";
  return "";
}

/** Detects GIF, APNG, and animated WebP chunks so frame sequences are never flattened via canvas. */
export async function isAnimatedImageFile(file: File): Promise<boolean> {
  const mime = inferImageMimeType(file);
  if (mime === "image/gif" || mime === "image/apng") return true;
  if (mime !== "image/webp" && mime !== "image/png") return false;
  try {
    const head = new Uint8Array(await file.slice(0, 4096).arrayBuffer());
    const marker = mime === "image/webp" ? [0x41, 0x4e, 0x49, 0x4d] : [0x61, 0x63, 0x54, 0x4c]; // ANIM / acTL
    for (let i = 0; i <= head.length - 4; i += 1) {
      if (head[i] === marker[0] && head[i + 1] === marker[1] && head[i + 2] === marker[2] && head[i + 3] === marker[3]) {
        return true;
      }
    }
  } catch {
    return false;
  }
  return false;
}

const MAX_AVATAR_ANIMATED_BYTES = 2 * 1024 * 1024;
const ALLOWED_AVATAR_MIMES = new Set(["image/gif", "image/webp", "image/png", "image/apng", "image/jpeg"]);

/**
 * Prepares a local static or animated image for use as a bot avatar.
 * Animated GIF/WebP/APNG files bypass canvas resampling so every frame stays intact.
 */
export async function prepareAvatarUpload(
  file: File,
): Promise<{ name: string; mimeType: string; dataUrl: string; width?: number; height?: number; animated: boolean }> {
  const mime = inferImageMimeType(file);
  if (!ALLOWED_AVATAR_MIMES.has(mime)) {
    throw new Error("请选择 GIF、WebP、APNG、PNG 或 JPG 图片作为头像。");
  }
  const animated = await isAnimatedImageFile(file);
  if (animated || typeof createImageBitmap !== "function") {
    if (file.size > MAX_AVATAR_ANIMATED_BYTES) {
      throw new Error("动态头像建议控制在 2 MB 以内，以便多端快速加载。");
    }
    return {
      name: file.name || "avatar",
      mimeType: mime,
      dataUrl: await readFileAsDataUrl(file),
      animated,
    };
  }
  const bitmap = await createImageBitmap(file);
  try {
    const side = Math.min(bitmap.width, bitmap.height);
    const sx = Math.max(0, Math.floor((bitmap.width - side) / 2));
    const sy = Math.max(0, Math.floor((bitmap.height - side) / 2));
    const target = Math.min(384, side);
    const canvas = document.createElement("canvas");
    canvas.width = target;
    canvas.height = target;
    const ctx = canvas.getContext("2d");
    if (!ctx) {
      return {
        name: file.name || "avatar",
        mimeType: mime,
        dataUrl: await readFileAsDataUrl(file),
        animated: false,
      };
    }
    ctx.drawImage(bitmap, sx, sy, side, side, 0, 0, target, target);
    const outMime = mime === "image/png" ? "image/png" : "image/jpeg";
    return {
      name: file.name || "avatar",
      mimeType: outMime,
      dataUrl: canvas.toDataURL(outMime, 0.88),
      width: target,
      height: target,
      animated: false,
    };
  } finally {
    bitmap.close?.();
  }
}

/**
 * P5：上传前在本地降采样，避免把数兆的手机原图塞给 Worker。
 * 动图按原始文件上传，避免 canvas 丢失动画；其余统一转成宽度受限的 JPEG/PNG。
 */
export async function prepareAttachment(file: File): Promise<{ name: string; mimeType: string; dataUrl: string; width?: number; height?: number } | null> {
  if (file.type.startsWith("image/")) {
    if ((await isAnimatedImageFile(file)) || typeof createImageBitmap !== "function") {
      return { name: file.name || "image", mimeType: inferImageMimeType(file) || file.type, dataUrl: await readFileAsDataUrl(file) };
    }
    const bitmap = await createImageBitmap(file);
    const maxEdge = 1600;
    const scale = Math.min(1, maxEdge / Math.max(bitmap.width, bitmap.height));
    const width = Math.max(1, Math.round(bitmap.width * scale));
    const height = Math.max(1, Math.round(bitmap.height * scale));
    const canvas = document.createElement("canvas");
    canvas.width = width;
    canvas.height = height;
    const context = canvas.getContext("2d");
    if (!context) {
      bitmap.close?.();
      return { name: file.name || "image", mimeType: file.type, dataUrl: await readFileAsDataUrl(file) };
    }
    context.drawImage(bitmap, 0, 0, width, height);
    bitmap.close?.();
    const mimeType = file.type === "image/png" ? "image/png" : "image/jpeg";
    return {
      name: file.name || "image",
      mimeType,
      dataUrl: canvas.toDataURL(mimeType, 0.85),
      width,
      height,
    };
  }
  const docMime = resolveDocumentMimeType(file);
  if (!docMime) return null;
  return {
    name: file.name || "document",
    mimeType: docMime,
    dataUrl: await readFileAsDataUrl(file),
  };
}

/** 默认系统机器人受保护：不可删除（允许手动修改显示名称）。 */
export function botProtected(bot: BotInfo | undefined | null): boolean {
  return Boolean(bot?.system);
}
