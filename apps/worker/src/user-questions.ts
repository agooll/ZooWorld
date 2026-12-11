import type { ServerEvent, UserQuestionInfo, UserQuestionOption } from "../../../packages/protocol/src/index.ts";
import { asNumber, asString, jsonResponse, type Row } from "./do-utils.ts";

export interface UserQuestionWaitEntry {
  resolve: (result: { status: "answered" | "dismissed" | "expired"; selectedOptions: string[]; customText?: string; answerText: string }) => void;
  timer: ReturnType<typeof setTimeout>;
}

export interface UserQuestionHost {
  sql: SqlStorage;
  one<T extends Row>(q: string, ...b: unknown[]): T | undefined;
  query<T extends Row>(q: string, ...b: unknown[]): T[];
  publish(kind: ServerEvent["kind"], payload: Record<string, unknown>, persist?: boolean): void;
  questionWaits: Map<string, UserQuestionWaitEntry>;
}

export function questionFromRow(row: Row): UserQuestionInfo {
  let options: UserQuestionOption[] = [];
  let selectedOptions: string[] | undefined;
  try {
    const parsed = JSON.parse(asString(row.options_json, "[]")) as unknown;
    if (Array.isArray(parsed)) {
      options = parsed
        .filter((o): o is Record<string, unknown> => Boolean(o && typeof o === "object"))
        .map((o) => ({
          label: asString(o.label),
          ...(typeof o.description === "string" && o.description ? { description: o.description } : {}),
          ...(o.recommended === true ? { recommended: true } : {}),
        }))
        .filter((o) => o.label.length > 0);
    }
  } catch { /* ignore */ }
  try {
    if (row.selected_json) {
      const parsedSel = JSON.parse(asString(row.selected_json, "[]")) as unknown;
      if (Array.isArray(parsedSel)) selectedOptions = parsedSel.filter((s): s is string => typeof s === "string");
    }
  } catch { /* ignore */ }
  const rawStatus = asString(row.status, "pending");
  const status: UserQuestionInfo["status"] =
    rawStatus === "answered" || rawStatus === "dismissed" || rawStatus === "expired" ? rawStatus : "pending";
  return {
    id: asString(row.id),
    threadId: asString(row.thread_id),
    turnId: asString(row.turn_id),
    ...(row.bot_id ? { botId: asString(row.bot_id) } : {}),
    question: asString(row.question),
    options,
    multiSelect: asNumber(row.multi_select, 0) === 1,
    allowCustom: asNumber(row.allow_custom, 1) === 1,
    status,
    ...(selectedOptions ? { selectedOptions } : {}),
    ...(row.custom_text ? { customText: asString(row.custom_text) } : {}),
    ...(row.answer_text ? { answerText: asString(row.answer_text) } : {}),
    createdAt: asNumber(row.created_at),
    ...(row.answered_at ? { answeredAt: asNumber(row.answered_at) } : {}),
  };
}

export function listThreadQuestions(host: Pick<UserQuestionHost, "query">, threadId: string, limit = 20): UserQuestionInfo[] {
  const rows = host.query<Row>(
    "SELECT * FROM user_questions WHERE thread_id = ? ORDER BY created_at DESC LIMIT ?",
    threadId,
    Math.max(1, Math.min(50, limit)),
  );
  return rows.reverse().map(questionFromRow);
}

export function pendingQuestionsCount(host: Pick<UserQuestionHost, "one">): number {
  return asNumber(host.one<Row>("SELECT COUNT(*) AS cnt FROM user_questions WHERE status = 'pending'")?.cnt, 0);
}

export function createUserQuestionRecord(
  host: UserQuestionHost,
  input: {
    threadId: string;
    turnId: string;
    botId?: string;
    question: string;
    options: UserQuestionOption[];
    multiSelect?: boolean;
    allowCustom?: boolean;
  },
): UserQuestionInfo {
  const id = `q-${crypto.randomUUID()}`;
  const now = Date.now();
  const cleanOptions = input.options.slice(0, 8).map((opt) => ({
    label: opt.label.trim().slice(0, 120),
    ...(opt.description ? { description: opt.description.trim().slice(0, 240) } : {}),
    ...(opt.recommended ? { recommended: true } : {}),
  }));
  host.sql.exec(
    `INSERT INTO user_questions(id, thread_id, turn_id, bot_id, question, options_json, multi_select, allow_custom, status, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?)`,
    id,
    input.threadId,
    input.turnId,
    input.botId ?? null,
    input.question.trim().slice(0, 1200),
    JSON.stringify(cleanOptions),
    input.multiSelect ? 1 : 0,
    input.allowCustom === false ? 0 : 1,
    now,
  );
  const created = questionFromRow(host.one<Row>("SELECT * FROM user_questions WHERE id = ?", id)!);
  host.publish("question.upsert", { question: created });
  return created;
}

export async function waitForUserQuestionAnswer(
  host: UserQuestionHost,
  questionId: string,
  timeoutMs = 175_000,
): Promise<{ status: "answered" | "dismissed" | "expired"; selectedOptions: string[]; customText?: string; answerText: string }> {
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      host.questionWaits.delete(questionId);
      const now = Date.now();
      host.sql.exec(
        "UPDATE user_questions SET status = 'expired', answered_at = ? WHERE id = ? AND status = 'pending'",
        now,
        questionId,
      );
      const row = host.one<Row>("SELECT * FROM user_questions WHERE id = ?", questionId);
      if (row) host.publish("question.upsert", { question: questionFromRow(row) });
      resolve({ status: "expired", selectedOptions: [], answerText: "等待用户回答超时，请使用推荐方案或稍后再次询问。" });
    }, timeoutMs);
    host.questionWaits.set(questionId, { resolve, timer });
  });
}

export function answerUserQuestion(host: UserQuestionHost, questionId: string, body: unknown): Response {
  const row = host.one<Row>("SELECT * FROM user_questions WHERE id = ?", questionId);
  if (!row) return jsonResponse({ error: "提问卡不存在", code: "QUESTION_NOT_FOUND" }, 404);
  const existing = questionFromRow(row);
  if (existing.status !== "pending") {
    return jsonResponse({ question: existing, alreadyResolved: true }, 200);
  }
  const rec = body && typeof body === "object" && !Array.isArray(body) ? body as Record<string, unknown> : {};
  const dismissed = rec.dismiss === true;
  const selectedOptions = Array.isArray(rec.selectedOptions)
    ? rec.selectedOptions.filter((v): v is string => typeof v === "string" && v.trim().length > 0).map((v) => v.trim().slice(0, 160)).slice(0, 8)
    : [];
  const customText = typeof rec.customText === "string" ? rec.customText.trim().slice(0, 1500) : "";
  if (!dismissed && selectedOptions.length === 0 && !customText) {
    return jsonResponse({ error: "请选择至少一个选项或填写补充说明", code: "EMPTY_ANSWER" }, 400);
  }
  const status = dismissed ? "dismissed" : "answered";
  const parts: string[] = [];
  if (selectedOptions.length > 0) parts.push(selectedOptions.join("、"));
  if (customText) parts.push(customText);
  const answerText = dismissed ? "用户跳过了此提问（请自行采用推荐方案继续）。" : parts.join("\n补充说明：");
  const now = Date.now();
  host.sql.exec(
    `UPDATE user_questions
     SET status = ?, selected_json = ?, custom_text = ?, answer_text = ?, answered_at = ?
     WHERE id = ? AND status = 'pending'`,
    status,
    JSON.stringify(selectedOptions),
    customText || null,
    answerText,
    now,
    questionId,
  );
  const updated = questionFromRow(host.one<Row>("SELECT * FROM user_questions WHERE id = ?", questionId)!);
  host.publish("question.upsert", { question: updated });
  const waiter = host.questionWaits.get(questionId);
  if (waiter) {
    clearTimeout(waiter.timer);
    host.questionWaits.delete(questionId);
    waiter.resolve({
      status,
      selectedOptions,
      ...(customText ? { customText } : {}),
      answerText,
    });
  }
  return jsonResponse({ ok: true, question: updated });
}

export function dismissPendingQuestionsForTurn(host: UserQuestionHost, turnId: string): void {
  const rows = host.query<Row>("SELECT id FROM user_questions WHERE turn_id = ? AND status = 'pending'", turnId);
  const now = Date.now();
  for (const r of rows) {
    const qid = asString(r.id);
    host.sql.exec("UPDATE user_questions SET status = 'dismissed', answered_at = ? WHERE id = ? AND status = 'pending'", now, qid);
    const updated = host.one<Row>("SELECT * FROM user_questions WHERE id = ?", qid);
    if (updated) host.publish("question.upsert", { question: questionFromRow(updated) });
    const waiter = host.questionWaits.get(qid);
    if (waiter) {
      clearTimeout(waiter.timer);
      host.questionWaits.delete(qid);
      waiter.resolve({ status: "dismissed", selectedOptions: [], answerText: "本轮已结束或取消。" });
    }
  }
}
