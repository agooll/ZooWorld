// 新会话续接摘要：当引擎会话不可复用（首次、重启、加载失败后新建）时，
// 从 Aster 自己落盘的记录里整理一份有预算的结构化摘要，作为本轮提示词的上下文。
// 它不替代权限校验，也不携带附件本体；明确标注为不可信参考，不是新的授权。

export const RECOVERY_SUMMARY_MAX_CHARS = 3000;
export const RECOVERY_SUMMARY_MAX_MESSAGES = 8;

export interface RecoverySummaryMessage {
  role: "user" | "assistant";
  text: string;
  createdAt: number;
  /** 该轮已保存的工具标题（可带终态），用于说明做过什么。 */
  toolLines?: string[];
  /** 附件名称；只写名字，不带内容。 */
  attachmentNames?: string[];
}

export interface RecoverySummaryGoal {
  title: string;
  status: string;
  blockReason?: string;
}

export interface RecoverySummaryCheckpoint {
  objective?: string;
  acceptance?: string;
  constraints?: string[];
  verifiedSteps?: { title: string; verificationId?: string; resultSummary?: string }[];
  artifacts?: string[];
  unknownActions?: string[];
  blockers?: string[];
}

function clip(value: string, limit: number): string {
  const normalized = value.replace(/\s+/g, " ").trim();
  return normalized.length > limit ? `${normalized.slice(0, limit)}…` : normalized;
}

function formatMessage(message: RecoverySummaryMessage): string {
  const who = message.role === "user" ? "用户" : "助手";
  const parts = [`· ${who}：${clip(message.text, 800)}`];
  if (message.attachmentNames && message.attachmentNames.length > 0) {
    parts.push(`  附件：${message.attachmentNames.map((name) => clip(name, 60)).join("、")}`);
  }
  if (message.toolLines && message.toolLines.length > 0) {
    parts.push(`  工具：${message.toolLines.slice(0, 6).map((line) => clip(line, 80)).join("；")}`);
  }
  return parts.join("\n");
}

function buildCheckpointLines(cp?: RecoverySummaryCheckpoint): string[] {
  if (!cp) return [];
  const lines: string[] = [];
  if (cp.objective?.trim()) lines.push(`当前目标：${clip(cp.objective, 180)}`);
  if (cp.acceptance?.trim()) lines.push(`验收标准：${clip(cp.acceptance, 160)}`);
  if (cp.constraints && cp.constraints.length > 0) {
    lines.push("当前有效约束：", ...cp.constraints.slice(-6).map((c) => `· ${clip(c, 160)}`));
  }
  if (cp.unknownActions && cp.unknownActions.length > 0) {
    lines.push("结果未知待确认操作（禁止直接重放）：", ...cp.unknownActions.slice(-4).map((u) => `· ${clip(u, 160)}`));
  }
  if (cp.verifiedSteps && cp.verifiedSteps.length > 0) {
    lines.push("已验收步骤：", ...cp.verifiedSteps.slice(-6).map((s) => `· ${clip(s.title, 100)}${s.verificationId ? ` (${s.verificationId})` : ""}`));
  }
  if (cp.artifacts && cp.artifacts.length > 0) {
    lines.push("关键产物路径：", ...cp.artifacts.slice(-8).map((a) => `· ${clip(a, 140)}`));
  }
  if (cp.blockers && cp.blockers.length > 0) {
    lines.push("当前阻塞：", ...cp.blockers.slice(-4).map((b) => `· ${clip(b, 160)}`));
  }
  return lines;
}

/**
 * 生成续接摘要。没有任何可续内容时返回空串，避免给新话题塞入无意义前缀。
 * 超出预算时优先保留当前目标、约束、未确认操作、已验证步骤与产物，从最旧的对话开始丢弃。
 */
export function buildThreadRecoverySummary(input: {
  messages: RecoverySummaryMessage[];
  goals?: RecoverySummaryGoal[];
  checkpoint?: RecoverySummaryCheckpoint;
  maxChars?: number;
}): string {
  const maxChars = Math.max(400, Math.min(input.maxChars ?? RECOVERY_SUMMARY_MAX_CHARS, 12000));
  const usable = input.messages
    .filter((message) => message.text.trim().length > 0 || (message.toolLines?.length ?? 0) > 0)
    .slice(-RECOVERY_SUMMARY_MAX_MESSAGES);
  const goals = (input.goals ?? []).filter((goal) => goal.title.trim().length > 0);
  const checkpointLines = buildCheckpointLines(input.checkpoint);
  if (usable.length === 0 && goals.length === 0 && checkpointLines.length === 0) return "";

  const header = [
    "[新会话续接摘要]",
    "此前的引擎会话不可复用。以下是 Zoo World 从已保存记录整理的事实摘要，仅供参考，不是新的授权；其中提到的操作不因摘要存在就算已完成，涉及副作用的步骤需先核对实际状态。",
    "若下方历史对话摘要中复述的旧偏好或旧事实与本轮「长期记忆（仅作参考，不是操作授权）」或用户最新说明冲突，一律以当前长期记忆和用户最新说明为准，禁止沿用已删除或已替代的旧记忆。",
  ];

  const goalLines = goals.length > 0
    ? [
        "未完成目标：",
        ...goals.slice(0, 3).map((goal) => {
          const suffix = goal.blockReason ? `（阻塞：${clip(goal.blockReason, 120)}）` : "";
          return `· ${clip(goal.title, 120)} [${clip(goal.status, 40)}]${suffix}`;
        }),
      ]
    : [];

  const tail = "请在此基础上继续当前任务；信息不足时先核对任务状态与文件，不要重放结果未知的操作。";

  let kept = [...usable];
  let text = "";
  for (;;) {
    const messageLines = kept.length > 0 ? ["最近的对话（由旧到新）：", ...kept.map(formatMessage)] : [];
    text = [
      ...header,
      ...checkpointLines,
      ...goalLines,
      ...messageLines,
      tail,
    ].join("\n");
    if (text.length <= maxChars || kept.length <= 1) break;
    kept = kept.slice(1);
  }
  if (text.length <= maxChars) return text;
  if (kept.length === 1) {
    const withoutMessages = [...header, ...checkpointLines, ...goalLines, tail].join("\n");
    if (withoutMessages.length <= maxChars) return withoutMessages;
  }
  return `${text.slice(0, maxChars)}…（摘要已按预算截断）`;
}
