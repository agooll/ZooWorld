import type { BotInfo, ModelOption, UserSettings } from "../../../packages/protocol/src/index.ts";

const MAX_FALLBACK_ATTEMPTS = 3;

const TRANSIENT_PROVIDER_RE =
  /(?:429|502|503|504|rate[\s_-]*limit|too many requests|quota|insufficient_quota|overloaded|service unavailable|bad gateway|gateway timeout|timed?\s*out|econnreset|econnrefused|etimedout|socket hang up|fetch failed|network error|upstream|temporarily unavailable|限流|配额|余额不足|超时|服务不可用|网关错误)/i;

const NON_RETRYABLE_RE =
  /(?:cancelled|canceled|CONTEXT_REQUIRED_OVER_BUDGET|HUMAN_TAKEOVER_CANCELLED|approval|denied|已取消|已拒绝|人工接管)/i;

/** 判断失败是否属于供应商限流/网络/服务不可用等适合切换备用模型的故障。 */
export function isFailoverEligibleError(params: {
  error?: string;
  failureClass?: string;
  producedOutput?: boolean;
  toolEvents?: number;
  isGoalTurn?: boolean;
}): boolean {
  if (params.isGoalTurn) return false;
  if (params.producedOutput || (params.toolEvents ?? 0) > 0) return false;
  if (params.failureClass === "unknown") return false;
  const err = (params.error ?? "").trim();
  if (!err || NON_RETRYABLE_RE.test(err)) return false;
  if (params.failureClass === "before_prompt" || params.failureClass === "send_failed") return true;
  return TRANSIENT_PROVIDER_RE.test(err);
}

/** 按「Bot 专属备用链 -> 全局备用链」顺序选出下一个可用的备用推理模型。 */
export function pickNextBackupModel(params: {
  currentModel?: string;
  originalModel?: string;
  attempt?: number;
  bot?: BotInfo;
  settings?: UserSettings;
  availableModels: readonly ModelOption[];
}): string | undefined {
  const attempt = params.attempt ?? 0;
  if (attempt >= MAX_FALLBACK_ATTEMPTS) return undefined;
  const chain = [
    ...(params.bot?.backupModels ?? []),
    ...(params.settings?.backupModels ?? []),
  ];
  if (chain.length === 0) return undefined;
  const seen = new Set<string>();
  const current = params.currentModel?.trim();
  const original = params.originalModel?.trim();
  const candidates: string[] = [];
  for (const raw of chain) {
    const id = typeof raw === "string" ? raw.trim() : "";
    if (!id || seen.has(id) || id === current || id === original) continue;
    seen.add(id);
    const catalog = params.availableModels.find((m) => m.id === id);
    if (catalog && catalog.executable !== false) {
      candidates.push(id);
    }
  }
  return candidates[attempt] ?? candidates[0];
}

export function sanitizeBackupModels(raw: unknown): string[] | null {
  if (!Array.isArray(raw)) return null;
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of raw) {
    if (typeof item !== "string") return null;
    const trimmed = item.trim();
    if (!trimmed || trimmed.length > 200 || seen.has(trimmed)) continue;
    seen.add(trimmed);
    out.push(trimmed);
    if (out.length >= 5) break;
  }
  return out;
}

/** 在非目标轮因限流/网络/服务故障且尚未产生输出时，按备用模型链自动重试一次并标记 fallback_from_model。 */
export function attemptTurnBackupFailover(
  host: {
    sql: SqlStorage;
    one: (q: string, ...b: unknown[]) => Record<string, unknown> | undefined;
    botById: (id: string) => BotInfo | undefined;
    userSettings: () => UserSettings;
    availableModels: () => ModelOption[];
    startTurn: (threadId: string, text: string, opts?: { model?: string; newSession?: boolean; mode?: "execute" | "plan" | "learn" }) => Response;
  },
  failedTurnId: string,
  errorText?: string,
): { triggered: boolean; backupModel?: string } {
  const row = host.one(
    "SELECT id, thread_id, bot_id, model, mode, goal_id, failure_class, produced_output, tool_events, source_message_id, fallback_from_model, fallback_attempt FROM turns WHERE id = ?",
    failedTurnId,
  );
  if (!row) return { triggered: false };
  const producedOutput = Number(row.produced_output ?? 0) === 1;
  const toolEvents = Number(row.tool_events ?? 0);
  const eligible = isFailoverEligibleError({
    error: errorText,
    failureClass: typeof row.failure_class === "string" ? row.failure_class : undefined,
    producedOutput,
    toolEvents,
    isGoalTurn: Boolean(row.goal_id),
  });
  if (!eligible) return { triggered: false };

  const currentModel = typeof row.model === "string" ? row.model : undefined;
  const originalModel = typeof row.fallback_from_model === "string" && row.fallback_from_model ? row.fallback_from_model : currentModel;
  const prevAttempt = Number(row.fallback_attempt ?? 0);
  const botId = typeof row.bot_id === "string" ? row.bot_id : "";
  const backupModel = pickNextBackupModel({
    currentModel,
    originalModel,
    attempt: prevAttempt,
    bot: botId ? host.botById(botId) : undefined,
    settings: host.userSettings(),
    availableModels: host.availableModels(),
  });
  if (!backupModel) return { triggered: false };

  const threadId = String(row.thread_id ?? "");
  const sourceMsgId = typeof row.source_message_id === "string" ? row.source_message_id : "";
  const srcMsg = sourceMsgId
    ? host.one("SELECT text FROM messages WHERE id = ?", sourceMsgId)
    : host.one("SELECT text FROM messages WHERE thread_id = ? AND role = 'user' ORDER BY created_at DESC LIMIT 1", threadId);
  const promptText = typeof srcMsg?.text === "string" ? srcMsg.text.trim() : "";
  if (!threadId || !promptText) return { triggered: false };

  const mode = row.mode === "plan" || row.mode === "learn" ? row.mode : "execute";
  const retryRes = host.startTurn(threadId, promptText, { model: backupModel, newSession: true, mode });
  if (!retryRes.ok) return { triggered: false };
  const latest = host.one("SELECT id FROM turns WHERE thread_id = ? ORDER BY created_at DESC, id DESC LIMIT 1", threadId);
  if (latest?.id && String(latest.id) !== failedTurnId) {
    host.sql.exec(
      "UPDATE turns SET fallback_from_model = ?, fallback_attempt = ?, recovered_from_turn_id = ? WHERE id = ?",
      originalModel ?? currentModel ?? null,
      prevAttempt + 1,
      failedTurnId,
      String(latest.id),
    );
    host.sql.exec("UPDATE turns SET recovered_by_turn_id = ? WHERE id = ?", String(latest.id), failedTurnId);
  }
  return { triggered: true, backupModel };
}
