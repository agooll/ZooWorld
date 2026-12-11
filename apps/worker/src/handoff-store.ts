import type { BotInfo, MessageInfo, RoomInfo, ThreadInfo } from "../../../packages/protocol/src/index.ts";
import { asNumber, asString, type Row } from "./do-utils.ts";
import { MAX_ROOM_SHARED_CHARS, MAX_ROOM_SHARED_MESSAGES, formatSharedRoomTranscript } from "./room-interaction.ts";
import { messageFromRow } from "./turn-queries.ts";

export interface HandoffRange {
  offset: number;
  length: number;
}

export interface HandoffEvidenceRef {
  kind: "artifact" | "verification" | "message";
  id: string;
  label: string;
  version?: number;
  sha256?: string;
  status?: string;
}

export type HandoffDeliveryMode = "pending" | "full" | "excerpt" | "segments" | "missing_evidence";

export interface HandoffHost {
  sql: SqlStorage;
  query(sql: string, ...args: unknown[]): Row[];
  one(sql: string, ...args: unknown[]): Row | undefined;
  thread(id: string): ThreadInfo | undefined;
  allBots(): BotInfo[];
  botById(id: string): BotInfo | undefined;
  isRoomMember(roomId: string, botId: string): boolean;
  recordTrace?: (turnId: string, key: string, kind: string, payload: Record<string, unknown>, allowTerminal?: boolean) => boolean;
}

const EVIDENCE_MARKER_RE = /(?:失败|错误|异常|阻断|未通过|编号|原因|error|failed|exception|panic|blocked|assert|trace|exit\s*code|verif)/gi;

function mergeRanges(existing: HandoffRange[], added: HandoffRange): HandoffRange[] {
  const all = [...existing, added]
    .map((r) => ({ offset: Math.max(0, Math.trunc(r.offset)), length: Math.max(0, Math.trunc(r.length)) }))
    .filter((r) => r.length > 0)
    .sort((a, b) => a.offset - b.offset);
  const merged: HandoffRange[] = [];
  for (const cur of all) {
    const prev = merged[merged.length - 1];
    if (prev && cur.offset <= prev.offset + prev.length) {
      const end = Math.max(prev.offset + prev.length, cur.offset + cur.length);
      prev.length = end - prev.offset;
    } else {
      merged.push({ ...cur });
    }
  }
  return merged;
}

function coveredCharCount(ranges: HandoffRange[], totalChars: number): number {
  let count = 0;
  for (const r of ranges) {
    const start = Math.max(0, Math.min(totalChars, r.offset));
    const end = Math.max(start, Math.min(totalChars, r.offset + r.length));
    count += end - start;
  }
  return count;
}

function parseRanges(raw: unknown): HandoffRange[] {
  if (typeof raw !== "string" || !raw.trim()) return [];
  try {
    const parsed = JSON.parse(raw) as unknown;
    return Array.isArray(parsed)
      ? parsed.filter((x): x is HandoffRange =>
          Boolean(x && typeof x === "object" && typeof (x as HandoffRange).offset === "number" && typeof (x as HandoffRange).length === "number"))
      : [];
  } catch {
    return [];
  }
}

export function collectHandoffEvidenceRefs(
  host: Pick<HandoffHost, "query" | "one">,
  threadId: string,
  upstreamTurnId?: string,
  upstreamMessageId?: string,
): HandoffEvidenceRef[] {
  const refs: HandoffEvidenceRef[] = [];
  if (upstreamMessageId) {
    refs.push({ kind: "message", id: upstreamMessageId, label: "上游交接消息" });
  }
  if (upstreamTurnId) {
    const tRow = host.one("SELECT goal_id, step_id, status FROM turns WHERE id = ?", upstreamTurnId);
    if (tRow?.goal_id) {
      const verifs = host.query(
        "SELECT id, status FROM goal_verifications WHERE goal_id = ? AND superseded = 0 ORDER BY created_at DESC LIMIT 3",
        asString(tRow.goal_id),
      );
      for (const v of verifs) {
        refs.push({ kind: "verification", id: asString(v.id), status: asString(v.status), label: "目标验收记录" });
      }
    }
  }
  const artifactRows = host.query(
    `SELECT artifact_id, MAX(version) AS version, sha256, media_type
     FROM artifacts
     WHERE scope_id = ? OR scope_id IN (SELECT id FROM goals WHERE thread_id = ?)
     GROUP BY artifact_id
     ORDER BY created_at DESC LIMIT 5`,
    threadId,
    threadId,
  );
  for (const row of artifactRows) {
    refs.push({
      kind: "artifact",
      id: asString(row.artifact_id),
      version: asNumber(row.version, 1),
      sha256: asString(row.sha256),
      label: asString(row.media_type, "artifact"),
    });
  }
  return refs;
}

export function recordRoomHandoff(
  host: Pick<HandoffHost, "sql" | "query" | "one">,
  params: {
    roomId: string;
    threadId: string;
    turnId: string;
    userMessageId?: string;
    upstreamMessageId: string;
    upstreamTurnId?: string;
    fromBotId: string;
    toBotId: string;
  },
): string {
  const now = Date.now();
  const existingByTurn = host.one("SELECT id FROM room_handoffs WHERE turn_id = ?", params.turnId);
  if (existingByTurn) return asString(existingByTurn.id);

  const msgRow = host.one("SELECT text FROM messages WHERE id = ?", params.upstreamMessageId);
  const sourceLength = msgRow ? asString(msgRow.text).length : 0;
  const evidenceRefs = collectHandoffEvidenceRefs(host, params.threadId, params.upstreamTurnId, params.upstreamMessageId);
  const handoffId = crypto.randomUUID();
  host.sql.exec(
    `INSERT INTO room_handoffs(
       id, room_id, thread_id, turn_id, user_message_id, upstream_message_id, upstream_turn_id,
       from_bot_id, to_bot_id, source_length, delivery_mode, evidence_refs_json,
       missing_input, submitted, created_at, updated_at
     ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?, 0, 0, ?, ?)`,
    handoffId,
    params.roomId,
    params.threadId,
    params.turnId,
    params.userMessageId ?? null,
    params.upstreamMessageId,
    params.upstreamTurnId ?? null,
    params.fromBotId,
    params.toBotId,
    sourceLength,
    JSON.stringify(evidenceRefs),
    now,
    now,
  );
  host.sql.exec("UPDATE turns SET handoff_id = ? WHERE id = ?", handoffId, params.turnId);
  return handoffId;
}

/** 面向无读工具引擎：从正文提取头部、证据密集区间与尾部片段。 */
export function selectRequiredHandoffSegments(
  text: string,
  budgetChars: number,
): { segments: Array<{ offset: number; text: string }>; ranges: HandoffRange[] } {
  const total = text.length;
  if (total === 0 || budgetChars <= 0) return { segments: [], ranges: [] };
  if (total <= budgetChars) return { segments: [{ offset: 0, text }], ranges: [{ offset: 0, length: total }] };

  const headLen = Math.min(Math.floor(budgetChars * 0.25), total);
  const tailLen = Math.min(Math.floor(budgetChars * 0.2), Math.max(0, total - headLen));
  const tailStart = total - tailLen;
  const middleBudget = Math.max(200, budgetChars - headLen - tailLen - 260);

  // 在中段搜索包含关键证据/报错词的位置，优先围绕该点截取；若未命中则在正中取窗。
  const midStartBound = headLen;
  const midEndBound = Math.max(headLen, tailStart);
  const middleSlice = text.slice(midStartBound, midEndBound);
  const hitPositions: number[] = [];
  EVIDENCE_MARKER_RE.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = EVIDENCE_MARKER_RE.exec(middleSlice)) !== null) {
    const absPos = midStartBound + m.index;
    if (hitPositions.every((p) => Math.abs(p - absPos) >= middleBudget / 2)) {
      hitPositions.push(absPos);
      if (hitPositions.length >= 2) break;
    }
  }
  if (hitPositions.length === 0 && midEndBound > midStartBound) {
    hitPositions.push(Math.floor((midStartBound + midEndBound) / 2));
  }

  const perMidWindow = Math.max(120, Math.floor(middleBudget / Math.max(1, hitPositions.length)));
  const candidates: Array<{ start: number; end: number }> = [
    { start: 0, end: headLen },
    ...hitPositions.map((pos) => {
      const half = Math.floor(perMidWindow / 2);
      const s = Math.max(headLen, Math.min(Math.max(headLen, tailStart - perMidWindow), pos - half));
      const e = Math.min(tailStart, s + perMidWindow);
      return { start: s, end: e };
    }),
    ...(tailLen > 0 ? [{ start: tailStart, end: total }] : []),
  ];

  // 合并重叠区间后组装输出片段
  const merged = mergeRanges(
    [],
    candidates[0] ? { offset: candidates[0].start, length: candidates[0].end - candidates[0].start } : { offset: 0, length: 0 },
  );
  let ranges = merged;
  for (let i = 1; i < candidates.length; i += 1) {
    const c = candidates[i]!;
    if (c.end > c.start) ranges = mergeRanges(ranges, { offset: c.start, length: c.end - c.start });
  }
  return {
    segments: ranges.map((r) => ({ offset: r.offset, text: text.slice(r.offset, r.offset + r.length) })),
    ranges,
  };
}

function formatEvidenceHeader(refs: HandoffEvidenceRef[]): string {
  if (refs.length === 0) return "";
  const lines = refs.map((ref) => {
    if (ref.kind === "artifact") {
      return `- [产物] artifact:${ref.id}@v${ref.version ?? 1} (${ref.label}${ref.sha256 ? `, sha256:${ref.sha256.slice(0, 12)}` : ""})`;
    }
    if (ref.kind === "verification") {
      return `- [验收回执] verification:${ref.id} (status:${ref.status ?? "unknown"})`;
    }
    return `- [来源消息] msg:${ref.id} (${ref.label})`;
  });
  return `[已关联证据引用]\n${lines.join("\n")}`;
}

function parseHandoffEvidence(raw: unknown): HandoffEvidenceRef[] {
  try {
    return JSON.parse(asString(raw, "[]")) as HandoffEvidenceRef[];
  } catch {
    return [];
  }
}

function buildExcerptHandoffBlock(params: {
  metaHeader: string;
  evidenceBlock: string;
  senderName: string;
  upstreamMessageId: string;
  upstreamText: string;
  handoffBudget: number;
}): { block: string; ranges: HandoffRange[] } {
  const { metaHeader, evidenceBlock, senderName, upstreamMessageId, upstreamText, handoffBudget } = params;
  const overhead = metaHeader.length + evidenceBlock.length + 340;
  const sliceBudget = Math.max(240, handoffBudget - overhead);
  const headLen = Math.min(Math.floor(sliceBudget * 0.55), upstreamText.length);
  const tailLen = Math.min(sliceBudget - headLen, Math.max(0, upstreamText.length - headLen));
  const tailStart = upstreamText.length - tailLen;
  const omittedChars = Math.max(0, upstreamText.length - headLen - tailLen);
  const suggestedLen = Math.min(4000, Math.max(1, omittedChars));
  const headSlice = upstreamText.slice(0, headLen);
  const tailSlice = tailLen > 0 ? upstreamText.slice(tailStart) : "";
  const block = [
    metaHeader,
    ...(evidenceBlock ? [evidenceBlock] : []),
    `[上游交接摘要 · ${senderName} (msg:${upstreamMessageId})]:`,
    headSlice,
    `[... 已省略中间 ${omittedChars} 字（原文总长 ${upstreamText.length} 字，未送达区间 [${headLen}, ${tailStart})）。请调用只读工具 read_handoff(messageId="${upstreamMessageId}", offset=${headLen}, length=${suggestedLen}) 分段取回完整证据后再下结论 ...]`,
    ...(tailSlice ? [tailSlice] : []),
  ].join("\n\n");
  const ranges = mergeRanges(
    [{ offset: 0, length: headLen }],
    tailLen > 0 ? { offset: tailStart, length: tailLen } : { offset: 0, length: 0 },
  );
  return { block, ranges };
}

function buildSegmentsHandoffBlock(params: {
  metaHeader: string;
  evidenceBlock: string;
  upstreamText: string;
  handoffBudget: number;
}): { block: string; ranges: HandoffRange[]; missingInput: boolean } {
  const { metaHeader, evidenceBlock, upstreamText, handoffBudget } = params;
  const warning = `[缺少输入（MISSING_INPUT）] 原文共 ${upstreamText.length} 字且超出可用预算；当前引擎无分段读取能力，已由宿主装配核心片段，未覆盖全文前禁止输出“已核验（verified）”结论。`;
  const overhead = metaHeader.length + evidenceBlock.length + warning.length + 220;
  const segBudget = Math.max(240, handoffBudget - overhead);
  const picked = selectRequiredHandoffSegments(upstreamText, segBudget);
  const missingInput = coveredCharCount(picked.ranges, upstreamText.length) < upstreamText.length;
  const segTexts = picked.segments.map(
    (seg, idx) => `[宿主装配交接片段 ${idx + 1}/${picked.segments.length} @ ${seg.offset}-${seg.offset + seg.text.length}/${upstreamText.length}]\n${seg.text}`,
  );
  return {
    block: [warning, metaHeader, ...(evidenceBlock ? [evidenceBlock] : []), ...segTexts].join("\n\n"),
    ranges: picked.ranges,
    missingInput,
  };
}

function appendHistoryForHandoff(
  host: HandoffHost,
  otherMessages: MessageInfo[],
  block: string,
  maxChars: number,
  maxMessages: number,
): { text: string; includedMessageIds: string[] } {
  const remaining = Math.max(0, maxChars - block.length - 2);
  const extra = remaining > 0 && maxMessages > 1
    ? formatSharedRoomTranscript(otherMessages, host.allBots(), { maxChars: remaining, maxMessages: maxMessages - 1 })
    : { text: "", includedMessageIds: [] };
  return {
    text: extra.text ? `${extra.text}\n\n${block}` : block,
    includedMessageIds: extra.includedMessageIds,
  };
}

function updateHandoffDeliveryState(
  host: HandoffHost,
  params: {
    handoffId: string;
    sourceLength: number;
    deliveryMode: HandoffDeliveryMode;
    ranges: HandoffRange[];
    missingInput: boolean;
    now: number;
  },
): void {
  host.sql.exec(
    `UPDATE room_handoffs
     SET source_length = ?, delivery_mode = ?, delivered_ranges_json = ?, missing_input = ?, updated_at = ?
     WHERE id = ?`,
    params.sourceLength,
    params.deliveryMode,
    JSON.stringify(params.ranges),
    params.missingInput ? 1 : 0,
    params.now,
    params.handoffId,
  );
}

export function buildHandoffPromptTranscript(
  host: HandoffHost,
  params: {
    thread: ThreadInfo;
    bot: BotInfo;
    turnId: string;
    allEligibleMessages: MessageInfo[];
    maxChars?: number;
    maxMessages?: number;
    hasReadHandoffTool: boolean;
  },
): {
  handled: boolean;
  text: string;
  includedMessageIds: string[];
  handoffId?: string;
  deliveryMode?: HandoffDeliveryMode;
  missingInput?: boolean;
} {
  const { thread, bot, turnId, allEligibleMessages, hasReadHandoffTool } = params;
  const handoff = host.one("SELECT * FROM room_handoffs WHERE turn_id = ?", turnId);
  if (!handoff || !thread.roomId) return { handled: false, text: "", includedMessageIds: [] };

  const handoffId = asString(handoff.id);
  const now = Date.now();
  if (!host.isRoomMember(thread.roomId, bot.id)) {
    updateHandoffDeliveryState(host, { handoffId, sourceLength: 0, deliveryMode: "missing_evidence", ranges: [], missingInput: true, now });
    return { handled: true, text: "", includedMessageIds: [], handoffId, deliveryMode: "missing_evidence", missingInput: true };
  }

  const upstreamMessageId = asString(handoff.upstream_message_id);
  const userMessageId = handoff.user_message_id ? asString(handoff.user_message_id) : "";
  const msgRow = host.one(
    `SELECT m.* FROM messages m
     JOIN threads t ON t.id = m.thread_id
     WHERE m.id = ? AND t.room_id = ?`,
    upstreamMessageId,
    thread.roomId,
  );
  if (!msgRow) {
    updateHandoffDeliveryState(host, { handoffId, sourceLength: 0, deliveryMode: "missing_evidence", ranges: [], missingInput: true, now });
    const missingBanner = `[缺少输入（MISSING_INPUT）]\n触发交接的上游消息 (msg:${upstreamMessageId}) 不存在或无权限读取，禁止输出“已核验”结论。`;
    return { handled: true, text: missingBanner, includedMessageIds: [], handoffId, deliveryMode: "missing_evidence", missingInput: true };
  }

  const upstreamText = messageFromRow(msgRow).text;
  const senderName = host.botById(asString(handoff.from_bot_id))?.name ?? "上游成员";
  const maxChars = params.maxChars ?? MAX_ROOM_SHARED_CHARS;
  const maxMessages = params.maxMessages ?? MAX_ROOM_SHARED_MESSAGES;
  const evidenceBlock = formatEvidenceHeader(parseHandoffEvidence(handoff.evidence_refs_json));
  const metaHeader = `[交接绑定] user_msg=${userMessageId || "(none)"} · upstream_msg=${upstreamMessageId} · 原文长度=${upstreamText.length} 字`;
  const upstreamFullBlock = `${metaHeader}${evidenceBlock ? `\n${evidenceBlock}` : ""}\n[上游交接来自 ${senderName} (msg:${upstreamMessageId})]:\n${upstreamText}`;
  const otherMessages = allEligibleMessages.filter((m) => m.id !== upstreamMessageId);

  if (upstreamFullBlock.length <= maxChars) {
    const combined = appendHistoryForHandoff(host, otherMessages, upstreamFullBlock, maxChars, maxMessages);
    updateHandoffDeliveryState(host, {
      handoffId,
      sourceLength: upstreamText.length,
      deliveryMode: "full",
      ranges: [{ offset: 0, length: upstreamText.length }],
      missingInput: false,
      now,
    });
    return {
      handled: true,
      text: combined.text,
      includedMessageIds: [...combined.includedMessageIds, upstreamMessageId],
      handoffId,
      deliveryMode: "full",
      missingInput: false,
    };
  }

  const handoffBudget = Math.max(800, maxChars - Math.min(1800, Math.floor(maxChars * 0.15)));
  const assembled = hasReadHandoffTool
    ? {
        deliveryMode: "excerpt" as const,
        missingInput: false,
        ...buildExcerptHandoffBlock({ metaHeader, evidenceBlock, senderName, upstreamMessageId, upstreamText, handoffBudget }),
      }
    : {
        deliveryMode: "segments" as const,
        ...buildSegmentsHandoffBlock({ metaHeader, evidenceBlock, upstreamText, handoffBudget }),
      };

  const combined = appendHistoryForHandoff(host, otherMessages, assembled.block, maxChars, maxMessages);
  updateHandoffDeliveryState(host, {
    handoffId,
    sourceLength: upstreamText.length,
    deliveryMode: assembled.deliveryMode,
    ranges: assembled.ranges,
    missingInput: assembled.missingInput,
    now,
  });
  host.recordTrace?.(turnId, `handoff:assembly:${turnId}`, "handoff", {
    handoffId,
    userMessageId: userMessageId || null,
    upstreamMessageId,
    sourceLength: upstreamText.length,
    deliveryMode: assembled.deliveryMode,
    missingInput: assembled.missingInput,
    hasReadHandoffTool,
    ranges: assembled.ranges,
  });

  // 仅送达摘录/片段时不能把 upstreamMessageId 记为会话已读完，保障后续重连/补读仍可感知。
  return {
    handled: true,
    text: combined.text,
    includedMessageIds: combined.includedMessageIds,
    handoffId,
    deliveryMode: assembled.deliveryMode,
    missingInput: assembled.missingInput,
  };
}

export function readHandoffMessageSegment(
  host: Pick<HandoffHost, "sql" | "one" | "isRoomMember" | "recordTrace">,
  params: {
    roomId: string;
    botId: string;
    turnId?: string;
    messageId: string;
    offset?: number;
    length?: number;
  },
):
  | {
      ok: true;
      result: {
        messageId: string;
        totalChars: number;
        offset: number;
        length: number;
        nextOffset: number;
        hasMore: boolean;
        segmentText: string;
      };
    }
  | { ok: false; code: string; error: string } {
  if (!params.roomId || !params.botId || !host.isRoomMember(params.roomId, params.botId)) {
    return { ok: false, code: "ROOM_MEMBER_REMOVED", error: "当前机器人已不在房间成员中，无权读取群消息" };
  }
  const messageId = params.messageId.trim();
  if (!messageId) {
    return { ok: false, code: "INVALID_MESSAGE_ID", error: "messageId 不能为空" };
  }
  const row = host.one(
    `SELECT m.id, m.text, t.room_id AS thread_room_id
     FROM messages m
     JOIN threads t ON t.id = m.thread_id
     WHERE m.id = ?`,
    messageId,
  );
  if (!row) {
    return { ok: false, code: "MESSAGE_NOT_FOUND", error: "目标消息不存在" };
  }
  if (asString(row.thread_room_id) !== params.roomId) {
    return { ok: false, code: "CROSS_ROOM_DENIED", error: "只能读取当前所在房间内的消息分段" };
  }
  const fullText = asString(row.text);
  const totalChars = fullText.length;
  const offset = Math.max(0, Math.min(totalChars, Math.trunc(params.offset ?? 0)));
  const requestedLen = Math.max(1, Math.min(8000, Math.trunc(params.length ?? 4000)));
  const segmentText = fullText.slice(offset, offset + requestedLen);
  const nextOffset = offset + segmentText.length;
  const hasMore = nextOffset < totalChars;

  const handoff = params.turnId
    ? host.one("SELECT * FROM room_handoffs WHERE turn_id = ?", params.turnId)
    : host.one(
        "SELECT * FROM room_handoffs WHERE room_id = ? AND to_bot_id = ? AND upstream_message_id = ? ORDER BY created_at DESC LIMIT 1",
        params.roomId,
        params.botId,
        messageId,
      );
  if (handoff && asString(handoff.upstream_message_id) === messageId) {
    const prevRanges = parseRanges(handoff.delivered_ranges_json);
    const nextRanges = mergeRanges(prevRanges, { offset, length: segmentText.length });
    const covered = coveredCharCount(nextRanges, totalChars);
    const nextMode: HandoffDeliveryMode = totalChars > 0 && covered >= totalChars ? "full" : "segments";
    host.sql.exec(
      `UPDATE room_handoffs
       SET delivery_mode = ?, delivered_ranges_json = ?, missing_input = ?, updated_at = ?
       WHERE id = ?`,
      nextMode,
      JSON.stringify(nextRanges),
      totalChars > 0 && covered >= totalChars ? 0 : asNumber(handoff.missing_input, 0),
      Date.now(),
      asString(handoff.id),
    );
  }
  if (params.turnId && host.recordTrace) {
    host.recordTrace(params.turnId, `handoff:segment:${params.turnId}:${offset}:${segmentText.length}`, "handoff", {
      messageId,
      offset,
      length: segmentText.length,
      totalChars,
      hasMore,
    });
  }

  return {
    ok: true,
    result: {
      messageId,
      totalChars,
      offset,
      length: segmentText.length,
      nextOffset,
      hasMore,
      segmentText,
    },
  };
}

export function finalizeHandoffTurn(
  host: Pick<HandoffHost, "sql" | "one" | "recordTrace">,
  params: {
    turnId: string;
    status: "completed" | "failed" | "cancelled";
    sessionId?: string;
    promptSubmitted: boolean;
    replyMessageId?: string;
    replyText: string;
  },
): void {
  const handoff = host.one("SELECT * FROM room_handoffs WHERE turn_id = ?", params.turnId);
  if (!handoff) return;
  const handoffId = asString(handoff.id);
  const now = Date.now();
  const submitted = params.status === "completed" || params.promptSubmitted;
  const missingInput = asNumber(handoff.missing_input, 0) === 1;
  const claimedVerified = /(?:已核验|verified|"status"\s*:\s*"done")/i.test(params.replyText);
  const verified = submitted && params.status === "completed" && !missingInput && claimedVerified;

  if (!submitted) {
    // 派发/提交前失败或取消，不标记为已送达，保障后续重试补送。
    host.sql.exec("UPDATE room_handoffs SET updated_at = ? WHERE id = ?", now, handoffId);
    if (host.recordTrace) {
      host.recordTrace(params.turnId, `handoff:delivery:${params.turnId}`, "handoff", {
        handoffId,
        upstreamMessageId: asString(handoff.upstream_message_id),
        userMessageId: handoff.user_message_id ? asString(handoff.user_message_id) : null,
        deliveryMode: asString(handoff.delivery_mode),
        submitted: false,
        status: params.status,
      }, true);
    }
    return;
  }

  host.sql.exec(
    `UPDATE room_handoffs
     SET submitted = 1,
         delivery_session_id = COALESCE(?, delivery_session_id),
         reply_message_id = COALESCE(?, reply_message_id),
         verified = ?,
         updated_at = ?
     WHERE id = ?`,
    params.sessionId ?? null,
    params.replyMessageId ?? null,
    missingInput ? 0 : (verified ? 1 : 0),
    now,
    handoffId,
  );
  if (host.recordTrace) {
    host.recordTrace(params.turnId, `handoff:delivery:${params.turnId}`, "handoff", {
      handoffId,
      upstreamMessageId: asString(handoff.upstream_message_id),
      userMessageId: handoff.user_message_id ? asString(handoff.user_message_id) : null,
      deliveryMode: asString(handoff.delivery_mode),
      sourceLength: asNumber(handoff.source_length, 0),
      missingInput,
      submitted: true,
      sessionId: params.sessionId ?? null,
    }, true);
    host.recordTrace(params.turnId, `handoff:outcome:${params.turnId}`, "handoff", {
      handoffId,
      replyMessageId: params.replyMessageId ?? null,
      status: params.status,
      verified,
      missingInput,
      blockedVerifiedByMissingInput: missingInput && claimedVerified,
    }, true);
  }
}
