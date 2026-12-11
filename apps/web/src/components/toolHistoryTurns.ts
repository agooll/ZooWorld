import type { ApprovalInfo, MessageInfo } from "../shared/types";

export interface TurnToolHistoryGroup {
  turnId: string;
  anchorMessageId: string;
  records: ApprovalInfo[];
}

export interface ToolHistoryAttribution {
  /** 每个轮次只对应一个锚点消息，避免同一轮重复渲染。 */
  byAnchorMessageId: Map<string, TurnToolHistoryGroup>;
  /** 没有显式 turnId，或该 turnId 在当前消息里找不到任何消息。 */
  orphan: ApprovalInfo[];
}

function compareRecords(left: ApprovalInfo, right: ApprovalInfo): number {
  if (left.createdAt !== right.createdAt) return left.createdAt - right.createdAt;
  return left.id < right.id ? -1 : left.id > right.id ? 1 : 0;
}

// 已处理的审批只按显式 turnId 归属：优先该轮最后一条 assistant，缺失时用该轮最后一条消息。
// 不按时间或相邻位置猜测，找不到关联的记录留给顶部的历史未归属区域。
export function attributeToolHistory(
  messages: MessageInfo[],
  approvals: ApprovalInfo[],
): ToolHistoryAttribution {
  const turnAnchors = new Map<string, { lastIndex: number; lastAssistantIndex: number }>();

  messages.forEach((message, index) => {
    if (!message.turnId) return;
    const current = turnAnchors.get(message.turnId);
    if (current) {
      current.lastIndex = index;
      if (message.role === "assistant") current.lastAssistantIndex = index;
      return;
    }
    turnAnchors.set(message.turnId, {
      lastIndex: index,
      lastAssistantIndex: message.role === "assistant" ? index : -1,
    });
  });

  const byAnchorMessageId = new Map<string, TurnToolHistoryGroup>();
  const orphan: ApprovalInfo[] = [];
  const resolved = approvals
    .filter((approval) => approval.status !== "pending")
    .slice()
    .sort(compareRecords);

  for (const approval of resolved) {
    const turn = approval.turnId ? turnAnchors.get(approval.turnId) : undefined;
    if (!turn) {
      orphan.push(approval);
      continue;
    }
    const anchorIndex = turn.lastAssistantIndex >= 0 ? turn.lastAssistantIndex : turn.lastIndex;
    const anchor = messages[anchorIndex];
    const existing = byAnchorMessageId.get(anchor.id);
    if (existing) {
      existing.records.push(approval);
      continue;
    }
    byAnchorMessageId.set(anchor.id, {
      turnId: approval.turnId,
      anchorMessageId: anchor.id,
      records: [approval],
    });
  }

  return { byAnchorMessageId, orphan };
}
