import {
  normalizeChangeset,
  resolveThreadModel,
} from "../../../packages/protocol/src/index.ts";
import type {
  AttachmentInfo,
  BotInfo,
  CloudToDaemon,
  ServerEvent,
  ThreadChangesResponse,
  ThreadGoalChangesetSummary,
  ThreadInfo,
  TurnInfo,
  TurnStatus,
  WorkspaceChangeFile,
  WorkspaceCommitSummary,
} from "../../../packages/protocol/src/index.ts";
import { ACTIVE_TURNS, asNumber, asString, jsonResponse, type Row } from "./do-utils.ts";
import { deleteGoalBudgetLedgerForThreads } from "./goal-budget.ts";
import { storedChatWorkspace } from "./chat-workspace.ts";
import type { StartTurnOptions } from "./turn-types.ts";

/** P5：附件上限。图片本体只在附件存储里，消息与事件流只带引用。 */
export const MAX_ATTACHMENT_BYTES = 4 * 1024 * 1024;
export const MAX_ATTACHMENTS_PER_MESSAGE = 4;

export interface CreateThreadOptions {
  title?: string;
  model?: string;
  kind?: "direct" | "room" | "lane";
  roomId?: string;
  parentThreadId?: string;
  goalId?: string;
  stepId?: string;
  cwd?: string;
  quickStarts?: string[];
}

export interface ThreadStoreHost {
  sql: SqlStorage;
  query<T extends Row>(text: string, ...values: unknown[]): T[];
  one<T extends Row>(text: string, ...values: unknown[]): T | undefined;
  transactionSync<T>(fn: () => T): T;
  publish(kind: ServerEvent["kind"], payload: Record<string, unknown>, persist?: boolean): void;
  sendToDaemon(message: CloudToDaemon, target?: number | { daemonId?: string; connectionEpoch?: number }): boolean;
  defaultBot(): BotInfo | undefined;
  botById(botId: string): BotInfo | undefined;
  botModelForThread(botId: string): string;
  defaultModelFallback(): string;
  turn(turnId: string): TurnInfo | undefined;
  primaryDaemonId(): string | undefined;
  onlineDaemonRows(): Row[];
  cancelBotTasksForThread(threadId: string): void;
  startTurn(threadId: string, text: string, options?: StartTurnOptions): Response;
  workspaceDiffWaits: Map<string, {
    resolve: (value: { cwd: string; isGitRepo: boolean; files: WorkspaceChangeFile[]; commits?: WorkspaceCommitSummary[]; error?: string }) => void;
    timer: ReturnType<typeof setTimeout>;
  }>;
  workspaceRevertWaits: Map<string, {
    resolve: (value: { ok: boolean; filePath: string; error?: string }) => void;
    timer: ReturnType<typeof setTimeout>;
  }>;
}

export function threadFromRow(host: ThreadStoreHost, row: Row): ThreadInfo {
  const kind = asString(row.kind, "direct");
  const botModel = host.botModelForThread(asString(row.bot_id));
  const resolved = resolveThreadModel({
    followsBotModel: typeof row.follows_bot_model === "number" ? Number(row.follows_bot_model) === 1
      : row.follows_bot_model === null || row.follows_bot_model === undefined ? undefined : Boolean(row.follows_bot_model),
    modelOverride: row.model_override ? asString(row.model_override) : undefined,
    botModel,
    storedModel: row.model ? asString(row.model) : "",
    fallback: host.defaultModelFallback(),
  });
  let refDirs: string[] | undefined;
  if (typeof row.ref_dirs_json === "string" && row.ref_dirs_json.trim()) {
    try {
      const parsed = JSON.parse(row.ref_dirs_json) as unknown;
      if (Array.isArray(parsed)) {
        const clean = parsed.filter((item): item is string => typeof item === "string" && item.trim().length > 0);
        if (clean.length > 0) refDirs = clean;
      }
    } catch { /* ignore corrupted refDirs */ }
  }
  let quickStarts: string[] | undefined;
  if (typeof row.quick_starts_json === "string" && row.quick_starts_json.trim()) {
    try {
      const parsed = JSON.parse(row.quick_starts_json) as unknown;
      if (Array.isArray(parsed)) {
        const clean = parsed.filter((item): item is string => typeof item === "string" && item.trim().length > 0);
        if (clean.length > 0) quickStarts = clean;
      }
    } catch { /* ignore */ }
  }
  return {
    id: asString(row.id),
    botId: asString(row.bot_id),
    title: asString(row.title),
    model: resolved.effectiveModel,
    followsBotModel: resolved.followsBotModel,
    ...(resolved.modelOverride ? { modelOverride: resolved.modelOverride } : {}),
    effectiveModel: resolved.effectiveModel,
    acpSessionId: row.acp_session_id ? asString(row.acp_session_id) : undefined,
    activeTurnId: row.active_turn_id ? asString(row.active_turn_id) : undefined,
    roomId: row.room_id ? asString(row.room_id) : undefined,
    kind: kind === "room" || kind === "lane" ? kind : "direct",
    parentThreadId: row.parent_thread_id ? asString(row.parent_thread_id) : undefined,
    goalId: row.goal_id ? asString(row.goal_id) : undefined,
    stepId: row.step_id ? asString(row.step_id) : undefined,
    ...(row.effort ? { effort: asString(row.effort) } : {}),
    ...(row.cwd ? { cwd: asString(row.cwd) } : {}),
    ...(refDirs ? { refDirs } : {}),
    ...(asNumber(row.auto_approve, 0) === 1 ? { autoApprove: true } : {}),
    ...(quickStarts ? { quickStarts } : {}),
    ...(asNumber(row.boost_mode, 0) === 1 ? { boostMode: true } : {}),
    ...(typeof row.estimate_scale === "number" && Number.isFinite(row.estimate_scale) && row.estimate_scale > 1
      ? { estimateScale: row.estimate_scale }
      : {}),
    ...(row.archived_at ? { archivedAt: asNumber(row.archived_at) } : {}),
    createdAt: asNumber(row.created_at),
    updatedAt: asNumber(row.updated_at),
  };
}

export function threadById(host: ThreadStoreHost, id: string): ThreadInfo | undefined {
  const row = host.one<Row>("SELECT * FROM threads WHERE id = ?", id);
  return row ? threadFromRow(host, row) : undefined;
}

export function createThread(
  host: ThreadStoreHost,
  botId?: string,
  options: CreateThreadOptions = {},
): ThreadInfo | undefined {
  // 显式 botId 必须存在；只有未指定时才使用兼容默认 bot。
  const bot = botId === undefined ? host.defaultBot() : host.botById(botId);
  if (!bot) return undefined;
  const now = Date.now();
  const kind = options.kind ?? "direct";
  // 未显式指定模型时跟随机器人默认；显式指定（房间协调者、目标步骤）才算本会话覆盖。
  const explicitModel = options.model?.trim();
  const followsBotModel = !explicitModel;
  const effectiveModel = explicitModel || bot.model?.trim() || host.defaultModelFallback();
  const cwd = options.cwd?.trim().slice(0, 500) || undefined;
  const quickStarts = options.quickStarts?.filter((q) => Boolean(q.trim())).map((q) => q.trim().slice(0, 120));
  const thread: ThreadInfo = {
    id: crypto.randomUUID(),
    botId: bot.id,
    title: options.title?.trim().slice(0, 100) || "新对话",
    model: effectiveModel,
    followsBotModel,
    ...(followsBotModel ? {} : { modelOverride: explicitModel }),
    effectiveModel,
    kind,
    ...(options.roomId ? { roomId: options.roomId } : {}),
    ...(options.parentThreadId ? { parentThreadId: options.parentThreadId } : {}),
    ...(options.goalId ? { goalId: options.goalId } : {}),
    ...(options.stepId ? { stepId: options.stepId } : {}),
    ...(cwd ? { cwd } : {}),
    ...(quickStarts && quickStarts.length > 0 ? { quickStarts } : {}),
    createdAt: now,
    updatedAt: now,
  };
  host.sql.exec(
    `INSERT INTO threads(id, bot_id, title, model, follows_bot_model, model_override, kind, room_id, parent_thread_id, goal_id, step_id, cwd, quick_starts_json, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    thread.id,
    thread.botId,
    thread.title,
    // 跟随态也存一份当时解析出的模型快照：真值仍是 follows_bot_model，快照只用于回滚与排查。
    followsBotModel ? thread.model : explicitModel ?? "",
    followsBotModel ? 1 : 0,
    followsBotModel ? null : explicitModel ?? null,
    thread.kind,
    thread.roomId ?? null,
    thread.parentThreadId ?? null,
    thread.goalId ?? null,
    thread.stepId ?? null,
    thread.cwd ?? null,
    quickStarts && quickStarts.length > 0 ? JSON.stringify(quickStarts) : null,
    now,
    now,
  );
  host.publish("thread.upsert", { thread });
  return thread;
}

/** P5：会话删除。活跃目标先拦截；删除后写入墓碑事件，避免 SSE 历史回放复活。 */
export function deleteThread(host: ThreadStoreHost, threadId: string): Response {
  const thread = threadById(host, threadId);
  if (!thread) return jsonResponse({ error: "会话不存在", code: "THREAD_NOT_FOUND" }, 404);
  if (thread.kind === "room") {
    return jsonResponse({ error: "房间主会话不能单独删除，请先移除房间", code: "ROOM_THREAD_PROTECTED" }, 409);
  }
  const activeGoal = host.one<Row>(
    "SELECT id FROM goals WHERE thread_id = ? AND status NOT IN ('completed','failed','cancelled') LIMIT 1",
    threadId,
  );
  if (activeGoal) {
    return jsonResponse({
      error: "会话内有正在运行的任务，请先终止任务",
      code: "THREAD_HAS_ACTIVE_GOALS",
      goalId: asString(activeGoal.id),
    }, 409);
  }
  const childRows = host.query<Row>("SELECT id FROM threads WHERE parent_thread_id = ?", threadId);
  const ids = [threadId, ...childRows.map((row) => asString(row.id))];
  // C3：父线程删除必须取消关联子任务；迟到结果因任务终态 CAS 不会再投递。
  host.cancelBotTasksForThread(threadId);
  const placeholders = ids.map(() => "?").join(",");
  // 先尽力取消仍在运行的普通对话轮次；随后删除记录，迟到回执会因找不到轮次被忽略。
  for (const id of ids) {
    const activeTurn = threadById(host, id)?.activeTurnId;
    if (!activeTurn) continue;
    const turn = host.turn(activeTurn);
    if (!turn || !ACTIVE_TURNS.includes(turn.status)) continue;
    const daemonId = turn.daemonId ?? host.primaryDaemonId();
    if (daemonId) host.sendToDaemon({ type: "turn.cancel", turnId: activeTurn }, { daemonId, ...(turn.connectionEpoch === undefined ? {} : { connectionEpoch: turn.connectionEpoch }) });
  }
  host.transactionSync(() => {
    host.sql.exec(`DELETE FROM approvals WHERE thread_id IN (${placeholders})`, ...ids);
    host.sql.exec(
      `DELETE FROM approval_grants
       WHERE (scope_kind = 'task' AND (scope_id IN (${placeholders}) OR scope_id IN (SELECT id FROM goals WHERE thread_id IN (${placeholders}))))
          OR (scope_kind = 'session' AND scope_id IN (${placeholders}))`,
      ...ids,
      ...ids,
      ...ids,
    );
    host.sql.exec(`DELETE FROM trace_events WHERE thread_id IN (${placeholders})`, ...ids);
    deleteGoalBudgetLedgerForThreads(host.sql, ids);
    host.sql.exec(`DELETE FROM goal_attempt_risks WHERE goal_id IN (SELECT id FROM goals WHERE thread_id IN (${placeholders}))`, ...ids);
    host.sql.exec(`DELETE FROM goal_verifications WHERE goal_id IN (SELECT id FROM goals WHERE thread_id IN (${placeholders}))`, ...ids);
    host.sql.exec(`DELETE FROM goal_events WHERE goal_id IN (SELECT id FROM goals WHERE thread_id IN (${placeholders}))`, ...ids);
    host.sql.exec(`DELETE FROM goal_steps WHERE goal_id IN (SELECT id FROM goals WHERE thread_id IN (${placeholders}))`, ...ids);
    host.sql.exec(`DELETE FROM goals WHERE thread_id IN (${placeholders})`, ...ids);
    host.sql.exec(`DELETE FROM room_bot_session_messages WHERE thread_id IN (${placeholders})`, ...ids);
    host.sql.exec(`DELETE FROM room_bot_sessions WHERE thread_id IN (${placeholders})`, ...ids);
    host.sql.exec(`DELETE FROM room_handoffs WHERE thread_id IN (${placeholders})`, ...ids);
    host.sql.exec(`DELETE FROM thread_checkpoints WHERE thread_id IN (${placeholders})`, ...ids);
    host.sql.exec(`DELETE FROM team_change_receipts WHERE thread_id IN (${placeholders})`, ...ids);
    host.sql.exec(`DELETE FROM room_hold_backlog WHERE thread_id IN (${placeholders})`, ...ids);
    host.sql.exec(`DELETE FROM message_reactions WHERE message_id IN (SELECT id FROM messages WHERE thread_id IN (${placeholders}))`, ...ids);
    host.sql.exec(`DELETE FROM send_receipts WHERE thread_id IN (${placeholders})`, ...ids);
    host.sql.exec(`DELETE FROM messages WHERE thread_id IN (${placeholders})`, ...ids);
    host.sql.exec(`DELETE FROM turns WHERE thread_id IN (${placeholders})`, ...ids);
    host.sql.exec(`DELETE FROM memories WHERE scope = 'thread' AND thread_id IN (${placeholders})`, ...ids);
    host.sql.exec(`UPDATE routines SET thread_id = NULL WHERE thread_id IN (${placeholders})`, ...ids);
    host.sql.exec(`DELETE FROM threads WHERE id IN (${placeholders})`, ...ids);
  });
  // 墓碑持久化到 events 并实时广播；刷新后的重放会再次应用删除，而不是复活历史消息。
  host.publish("thread.deleted", { threadId });
  return jsonResponse({ ok: true, threadId, deletedThreads: ids.length });
}

/** P5/P0：附件上传。支持图片与通用安全文本文档/PDF，限制体积，计算 SHA256，正文永远不进入 messages.text。 */
export async function uploadAttachment(host: ThreadStoreHost, body: unknown): Promise<Response> {
  if (typeof body !== "object" || body === null || Array.isArray(body)) {
    return jsonResponse({ error: "附件内容无效", code: "INVALID_ATTACHMENT" }, 400);
  }
  const record = body as Record<string, unknown>;
  const name = typeof record.name === "string" ? record.name.trim().slice(0, 200) : "attachment";
  const mimeType = typeof record.mimeType === "string" ? record.mimeType.trim().toLowerCase() : "";
  const allowed = new Set([
    "image/png",
    "image/apng",
    "image/jpeg",
    "image/webp",
    "image/gif",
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
    "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
    "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
    "application/vnd.openxmlformats-officedocument.presentationml.presentation",
  ]);
  if (!allowed.has(mimeType)) {
    return jsonResponse({ error: "不支持的附件类型（仅支持图片、文本/代码、PDF 与 docx/xlsx/pptx 文档）", code: "UNSUPPORTED_MEDIA_TYPE" }, 400);
  }
  const raw = typeof record.dataUrl === "string" ? record.dataUrl : typeof record.base64 === "string" ? record.base64 : "";
  const base64 = raw.includes(",") ? raw.slice(raw.indexOf(",") + 1) : raw;
  if (!base64 || !/^[A-Za-z0-9+/=\s]+$/.test(base64)) {
    return jsonResponse({ error: "附件数据无效", code: "INVALID_ATTACHMENT_DATA" }, 400);
  }
  const compact = base64.replace(/\s+/g, "");
  const padding = compact.endsWith("==") ? 2 : compact.endsWith("=") ? 1 : 0;
  const bytes = Math.floor(compact.length * 3 / 4) - padding;
  if (bytes <= 0) return jsonResponse({ error: "附件数据为空", code: "INVALID_ATTACHMENT_DATA" }, 400);
  if (bytes > MAX_ATTACHMENT_BYTES) {
    return jsonResponse({ error: `附件不能超过 ${Math.floor(MAX_ATTACHMENT_BYTES / 1024 / 1024)} MB`, code: "ATTACHMENT_TOO_LARGE" }, 413);
  }
  const sha256 = await sha256Hex(compact);
  const id = crypto.randomUUID();
  const storageRef = `attachment://${id}`;
  const threadId = typeof record.threadId === "string" && threadById(host, record.threadId) ? record.threadId : null;
  const width = typeof record.width === "number" && Number.isFinite(record.width) ? Math.max(1, Math.floor(record.width)) : undefined;
  const height = typeof record.height === "number" && Number.isFinite(record.height) ? Math.max(1, Math.floor(record.height)) : undefined;
  host.sql.exec(
    `INSERT INTO attachments(id, thread_id, name, mime_type, bytes, sha256, storage_ref, content, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    id, threadId, name, mimeType, bytes, sha256, storageRef, compact, Date.now(),
  );
  const attachment: AttachmentInfo = {
    id, name, mimeType, size: bytes, storageRef, sha256,
    ...(width === undefined ? {} : { width }),
    ...(height === undefined ? {} : { height }),
  };
  return jsonResponse({ attachment }, 201);
}

/**
 * P5/P1：按 id 读取附件本体；正文仍留在附件存储里。
 * Web 用户按常规鉴权放行；daemon 必须证明该附件属于“当前运行轮次的用户消息”，
 * 且轮次绑定的执行机与请求方一致。短时下载令牌是后续加固，不替代这里的归属检查。
 */
export function serveAttachment(host: ThreadStoreHost, request: Request, attachmentId: string): Response {
  const authKind = request.headers.get("x-aster-auth");
  if (authKind === "daemon") {
    const denial = authorizeDaemonAttachment(host, request, attachmentId);
    if (denial) return denial;
  } else if (authKind !== "user") {
    // 到达 DO 前入口已做凭据校验；缺失内部标记说明不是受支持的调用路径。
    return jsonResponse({ error: "请先登录 Zoo World" }, 401);
  }
  const row = host.one<Row>("SELECT * FROM attachments WHERE id = ?", attachmentId);
  if (!row) return jsonResponse({ error: "附件不存在", code: "ATTACHMENT_NOT_FOUND" }, 404);
  const binary = atob(asString(row.content));
  const bytes = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index += 1) bytes[index] = binary.charCodeAt(index);
  const mimeType = asString(row.mime_type, "application/octet-stream");
  const isImage = mimeType.startsWith("image/");
  return new Response(bytes, {
    headers: {
      "content-type": mimeType,
      "content-length": String(bytes.length),
      "cache-control": "private, max-age=86400",
      "x-content-type-options": "nosniff",
      ...(isImage ? {} : {
        "content-disposition": "attachment",
        "content-security-policy": "default-src 'none'; sandbox",
      }),
    },
  });
}

/**
 * P1：daemon 附件下载归属校验。只允许当前仍在运行的轮次下载它自己用户消息里
 * 引用过的附件；轮次执行机必须与请求方声明一致，附件线程必须与轮次线程一致。
 */
export function authorizeDaemonAttachment(host: ThreadStoreHost, request: Request, attachmentId: string): Response | undefined {
  const turnId = request.headers.get("x-aster-turn-id")?.trim() ?? "";
  const daemonId = request.headers.get("x-aster-daemon-id")?.trim() ?? "";
  if (!turnId) {
    return jsonResponse({ error: "附件下载缺少轮次绑定", code: "ATTACHMENT_TURN_REQUIRED" }, 403);
  }
  if (!daemonId) {
    return jsonResponse({ error: "附件下载缺少执行机标识", code: "ATTACHMENT_DAEMON_REQUIRED" }, 403);
  }
  const turn = host.one<Row>("SELECT id, thread_id, daemon_id, status, source_message_id FROM turns WHERE id = ?", turnId);
  if (!turn) {
    return jsonResponse({ error: "轮次不存在或已结束", code: "ATTACHMENT_TURN_NOT_ACTIVE" }, 403);
  }
  if (asString(turn.daemon_id) !== daemonId) {
    return jsonResponse({ error: "附件不属于当前执行机", code: "ATTACHMENT_DAEMON_MISMATCH" }, 403);
  }
  if (!ACTIVE_TURNS.includes(asString(turn.status) as TurnStatus)) {
    return jsonResponse({ error: "轮次已结束，附件下载已关闭", code: "ATTACHMENT_TURN_NOT_ACTIVE" }, 403);
  }
  const attachment = host.one<Row>("SELECT thread_id FROM attachments WHERE id = ?", attachmentId);
  if (!attachment) {
    return jsonResponse({ error: "附件不存在", code: "ATTACHMENT_NOT_FOUND" }, 404);
  }
  const turnThreadId = asString(turn.thread_id);
  const attachmentThread = attachment.thread_id ? asString(attachment.thread_id) : "";
  if (attachmentThread && attachmentThread !== turnThreadId) {
    return jsonResponse({ error: "附件不属于当前轮次", code: "ATTACHMENT_TURN_MISMATCH" }, 403);
  }
  const sourceMessageId = turn.source_message_id ? asString(turn.source_message_id) : "";
  const messageRows = sourceMessageId
    ? host.query<Row>(
        "SELECT attachments_json FROM messages WHERE thread_id = ? AND role = 'user' AND (turn_id = ? OR id = ?)",
        turnThreadId,
        turnId,
        sourceMessageId,
      )
    : host.query<Row>(
        "SELECT attachments_json FROM messages WHERE turn_id = ? AND role = 'user'",
        turnId,
      );
  let referenced = false;
  for (const message of messageRows) {
    if (!message.attachments_json) continue;
    try {
      const parsed = JSON.parse(asString(message.attachments_json)) as unknown;
      if (Array.isArray(parsed) && parsed.some((item) => (
        item !== null && typeof item === "object" && !Array.isArray(item)
        && (item as Record<string, unknown>).id === attachmentId
      ))) {
        referenced = true;
        break;
      }
    } catch {
      // 损坏的附件元数据不能作为授权依据。
    }
  }
  if (!referenced) {
    return jsonResponse({ error: "附件未被当前轮次引用", code: "ATTACHMENT_NOT_REFERENCED" }, 403);
  }
  return undefined;
}

export async function sha256Hex(base64: string): Promise<string> {
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index += 1) bytes[index] = binary.charCodeAt(index);
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  return [...new Uint8Array(digest)].map((value) => value.toString(16).padStart(2, "0")).join("");
}

/** P5：校验收到的附件元数据必须对应真实存储且哈希一致；不一致直接拒绝派发。 */
export function resolveAttachments(
  host: ThreadStoreHost,
  value: unknown,
): { ok: true; attachments: AttachmentInfo[] } | { ok: false; error: string; code: string } {
  if (value === undefined) return { ok: true, attachments: [] };
  if (!Array.isArray(value)) return { ok: false, error: "附件列表无效", code: "INVALID_ATTACHMENTS" };
  if (value.length > MAX_ATTACHMENTS_PER_MESSAGE) {
    return { ok: false, error: `一条消息最多 ${MAX_ATTACHMENTS_PER_MESSAGE} 个附件`, code: "TOO_MANY_ATTACHMENTS" };
  }
  const attachments: AttachmentInfo[] = [];
  for (const item of value) {
    if (!item || typeof item !== "object" || Array.isArray(item)) return { ok: false, error: "附件元数据无效", code: "INVALID_ATTACHMENTS" };
    const record = item as Record<string, unknown>;
    const id = typeof record.id === "string" ? record.id : "";
    const row = id ? host.one<Row>("SELECT * FROM attachments WHERE id = ?", id) : undefined;
    if (!row) return { ok: false, error: "附件不存在或已过期", code: "ATTACHMENT_NOT_FOUND" };
    const stored: AttachmentInfo = {
      id: asString(row.id),
      name: asString(row.name),
      mimeType: asString(row.mime_type),
      size: asNumber(row.bytes),
      storageRef: asString(row.storage_ref),
      sha256: asString(row.sha256),
    };
    if (record.sha256 !== undefined && record.sha256 !== stored.sha256) {
      return { ok: false, error: "附件哈希与会话记录不一致", code: "ATTACHMENT_HASH_MISMATCH" };
    }
    if (record.storageRef !== undefined && record.storageRef !== stored.storageRef) {
      return { ok: false, error: "附件引用不一致", code: "ATTACHMENT_REF_MISMATCH" };
    }
    attachments.push(stored);
  }
  return { ok: true, attachments };
}

export async function forkThread(host: ThreadStoreHost, threadId: string, body: unknown): Promise<Response> {
  const src = threadById(host, threadId);
  if (!src) return jsonResponse({ error: "会话不存在" }, 404);
  if (src.kind !== "direct") return jsonResponse({ error: "仅支持对普通会话编辑分叉" }, 400);
  const input = (body && typeof body === "object" && !Array.isArray(body)) ? (body as Record<string, unknown>) : {};
  const fromMessageId = asString(input.fromMessageId).trim();
  const editedText = typeof input.editedText === "string" ? input.editedText.trim() : "";
  if (!fromMessageId) return jsonResponse({ error: "缺少分叉源消息 ID" }, 400);
  const allRows = host.query<Row>("SELECT * FROM messages WHERE thread_id = ? ORDER BY created_at, id", threadId);
  const anchorIndex = allRows.findIndex((row) => asString(row.id) === fromMessageId);
  if (anchorIndex < 0) return jsonResponse({ error: "源消息不存在" }, 404);

  const forked = createThread(host, src.botId, {
    title: `${src.title}（分支）`.slice(0, 100),
    ...(src.followsBotModel === false ? { model: src.modelOverride || src.model } : {}),
    ...(src.cwd ? { cwd: src.cwd } : {}),
  });
  if (!forked) return jsonResponse({ error: "原会话对应机器人不存在" }, 404);
  if (src.effort) {
    host.sql.exec("UPDATE threads SET effort = ? WHERE id = ?", src.effort, forked.id);
  }
  for (const row of allRows.slice(0, anchorIndex)) {
    host.sql.exec(
      `INSERT INTO messages(id, thread_id, turn_id, role, text, thought, tools, bot_id, model, attachments_json, created_at, streaming)
       VALUES (?, ?, NULL, ?, ?, ?, ?, ?, ?, ?, ?, 0)`,
      crypto.randomUUID(),
      forked.id,
      asString(row.role),
      asString(row.text),
      asString(row.thought),
      asString(row.tools, "[]"),
      row.bot_id ? asString(row.bot_id) : null,
      row.model ? asString(row.model) : null,
      row.attachments_json ? asString(row.attachments_json) : null,
      asNumber(row.created_at),
    );
  }
  if (editedText) {
    const turnRes = host.startTurn(forked.id, editedText);
    if (!turnRes.ok) {
      const errBody = await turnRes.json().catch(() => ({ error: "新分支发送失败" }));
      return jsonResponse(errBody, turnRes.status);
    }
  }
  const fresh = threadById(host, forked.id)!;
  host.publish("thread.upsert", { thread: fresh });
  return jsonResponse({ thread: fresh }, 201);
}

export async function threadChanges(host: ThreadStoreHost, threadId: string): Promise<Response> {
  const thread = threadById(host, threadId);
  if (!thread) return jsonResponse({ error: "会话不存在" }, 404);
  const location = storedChatWorkspace(host, thread);
  const goalChangesets: ThreadGoalChangesetSummary[] = [];
  const goalRows = host.query<Row>("SELECT id, title FROM goals WHERE thread_id = ? ORDER BY created_at DESC", threadId);
  for (const gRow of goalRows) {
    const goalId = asString(gRow.id);
    const goalTitle = asString(gRow.title);
    const stepRows = host.query<Row>(
      "SELECT id, seq, title, changeset_json FROM goal_steps WHERE goal_id = ? AND changeset_json IS NOT NULL ORDER BY seq",
      goalId,
    );
    for (const sRow of stepRows) {
      try {
        const parsed = normalizeChangeset(JSON.parse(asString(sRow.changeset_json)));
        if (parsed.length > 0) {
          goalChangesets.push({
            goalId,
            goalTitle,
            stepId: asString(sRow.id),
            stepSeq: asNumber(sRow.seq),
            stepTitle: asString(sRow.title),
            entries: parsed.map(({ content: _content, ...rest }) => rest),
          });
        }
      } catch {
        // ignore corrupted legacy entry
      }
    }
  }

  const daemon = host.onlineDaemonRows().find((row) => asString(row.daemon_id) === host.primaryDaemonId())
    ?? host.onlineDaemonRows()[0];
  const daemonId = daemon ? asString(daemon.daemon_id) : "";
  const connectionEpoch = daemon ? asNumber(daemon.connection_epoch) : 0;
  if (!daemonId || !connectionEpoch) {
    const payload: ThreadChangesResponse = {
      cwd: location.cwd,
      isGitRepo: false,
      files: [],
      goalChangesets,
      error: "本地执行机离线，暂无法读取实时工作区 diff",
    };
    return jsonResponse(payload);
  }

  const requestId = crypto.randomUUID();
  const sent = host.sendToDaemon(
    { type: "workspace.diff.request", requestId, ...location },
    { daemonId, connectionEpoch },
  );
  if (!sent) {
    const payload: ThreadChangesResponse = {
      cwd: location.cwd,
      isGitRepo: false,
      files: [],
      goalChangesets,
      error: "无法向本地执行机发送工作区 diff 请求",
    };
    return jsonResponse(payload);
  }

  const diffResult = await new Promise<{ cwd: string; isGitRepo: boolean; files: WorkspaceChangeFile[]; commits?: WorkspaceCommitSummary[]; error?: string }>((resolve) => {
    const timer = setTimeout(() => {
      host.workspaceDiffWaits.delete(requestId);
      resolve({ cwd: location.cwd ?? "", isGitRepo: false, files: [], error: "读取工作区变更超时（8 秒）" });
    }, 8_000);
    host.workspaceDiffWaits.set(requestId, { resolve, timer });
  });
  host.workspaceDiffWaits.delete(requestId);

  const payload: ThreadChangesResponse = {
    cwd: diffResult.cwd || location.cwd,
    isGitRepo: diffResult.isGitRepo,
    files: diffResult.files,
    ...(diffResult.commits ? { commits: diffResult.commits } : {}),
    goalChangesets,
    ...(diffResult.error ? { error: diffResult.error } : {}),
  };
  return jsonResponse(payload);
}

export async function revertThreadChange(host: ThreadStoreHost, threadId: string, body: unknown): Promise<Response> {
  const thread = threadById(host, threadId);
  if (!thread) return jsonResponse({ error: "会话不存在" }, 404);
  const input = (body && typeof body === "object" && !Array.isArray(body)) ? (body as Record<string, unknown>) : {};
  const filePath = asString(input.filePath).trim();
  const hunkPatch = typeof input.hunkPatch === "string" && input.hunkPatch.trim() ? input.hunkPatch : undefined;
  if (!filePath || filePath.length > 500) return jsonResponse({ error: "缺少要撤销的相对文件路径" }, 400);
  const daemon = host.onlineDaemonRows().find((row) => asString(row.daemon_id) === host.primaryDaemonId())
    ?? host.onlineDaemonRows()[0];
  const daemonId = daemon ? asString(daemon.daemon_id) : "";
  const connectionEpoch = daemon ? asNumber(daemon.connection_epoch) : 0;
  if (!daemonId || !connectionEpoch) {
    return jsonResponse({ error: "本地执行机离线，无法执行工作区撤销" }, 503);
  }
  const requestId = crypto.randomUUID();
  const sent = host.sendToDaemon(
    {
      type: "workspace.revert.request",
      requestId,
      ...storedChatWorkspace(host, thread),
      filePath,
      ...(hunkPatch ? { hunkPatch } : {}),
    },
    { daemonId, connectionEpoch },
  );
  if (!sent) return jsonResponse({ error: "无法向本地执行机发送撤销请求" }, 503);
  const res = await new Promise<{ ok: boolean; filePath: string; error?: string }>((resolve) => {
    const timer = setTimeout(() => {
      host.workspaceRevertWaits.delete(requestId);
      resolve({ ok: false, filePath, error: "撤销文件修改超时（8 秒）" });
    }, 8_000);
    host.workspaceRevertWaits.set(requestId, { resolve, timer });
  });
  host.workspaceRevertWaits.delete(requestId);
  return jsonResponse(res, res.ok ? 200 : 400);
}
