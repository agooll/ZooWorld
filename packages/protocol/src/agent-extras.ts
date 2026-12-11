export interface UserQuestionOption {
  label: string;
  description?: string;
  recommended?: boolean;
}

export interface UserQuestionInfo {
  id: string;
  threadId: string;
  turnId: string;
  botId?: string;
  question: string;
  options: UserQuestionOption[];
  multiSelect: boolean;
  allowCustom?: boolean;
  status: "pending" | "answered" | "dismissed" | "expired";
  selectedOptions?: string[];
  customText?: string;
  answerText?: string;
  createdAt: number;
  answeredAt?: number;
}

export interface UserProfileInfo {
  displayName: string;
  role: string;
  techStack: string;
  communicationStyle: string;
  preferences: string;
  boundaries: string;
  updatedAt: number;
}

export type MemoryDreamKind = "dedupe" | "merge" | "conflict" | "expire";

export interface MemoryDreamProposal {
  id: string;
  kind: MemoryDreamKind;
  title: string;
  reason: string;
  sourceIds: string[];
  sourcePreviews: Array<{ id: string; key: string; value: string; scope: string; updatedAt: number }>;
  targetScope: "user" | "global" | "room" | "thread";
  targetBotId?: string;
  targetKey: string;
  targetValue: string;
  status: "pending" | "accepted" | "rejected";
  createdAt: number;
  resolvedAt?: number;
}

export interface SentinelGuardConfig {
  /** 即使开启「完全放行 (Full Access)」，也强制对高危外发/破坏/付款操作弹确认卡 */
  enabled: boolean;
  blockExternalSend?: boolean;
  blockDestructiveShell?: boolean;
  blockPaymentKeywords?: boolean;
}

export interface McpGovernanceConfig {
  /** 单个 MCP 工具调用超时上限（毫秒，5000..180000） */
  timeoutMs: number;
  /** 单个 MCP 工具返回正文最大字符预算（1000..40000） */
  maxResultChars: number;
}

export interface AwayDigestConfig {
  enabled: boolean;
  /** 离开空闲多少分钟后生成汇总简报 */
  idleMinutes: number;
  /** 自动推送到的 IM/邮箱通道 ID 列表 */
  channelIds: string[];
}

export interface AwayDigestReport {
  id: string;
  sinceAt: number;
  generatedAt: number;
  completedTurns: number;
  failedTurns: number;
  pendingApprovals: number;
  pendingQuestions: number;
  proposedMemories: number;
  pendingDreams: number;
  routineRuns: number;
  summaryText: string;
  highlights: Array<{ kind: "completed" | "failed" | "approval" | "routine" | "memory"; title: string; detail?: string; threadId?: string }>;
  deliveredChannels: string[];
}

export interface VoiceConfig {
  sttEnabled: boolean;
  ttsAutoRead: boolean;
  language?: string;
  /** 可选自定义 OpenAI 兼容转写 API Profile ID */
  sttProfileId?: string;
}

export interface PinnedAppInfo {
  id: string;
  title: string;
  description?: string;
  kind: "html" | "svg" | "markdown" | "mermaid";
  code: string;
  sourceThreadId?: string;
  sourceMessageId?: string;
  createdAt: number;
  updatedAt: number;
}

export interface ExternalImportRecord {
  id: string;
  threadId: string;
  source: string;
  title: string;
  messageCount: number;
  importedAt: number;
  undoneAt?: number;
}

export interface OverviewHubSnapshot {
  generatedAt: number;
  onlineDaemons: number;
  activeTurns: Array<{
    turnId: string;
    threadId: string;
    threadTitle: string;
    botName: string;
    status: string;
    model?: string;
    startedAt?: number;
  }>;
  stats24h: {
    completedTurns: number;
    failedTurns: number;
    fallbackTurns: number;
    routineRuns: number;
    inputTokens: number;
    outputTokens: number;
  };
  pending: {
    approvals: number;
    questions: number;
    proposedMemories: number;
    memoryDreams: number;
    attentionGoals: number;
  };
  activeRoutines: number;
  activeRooms: number;
  pinnedAppsCount: number;
  latestDigest?: AwayDigestReport;
}

export interface BrowserTabInfo {
  id: string;
  title: string;
  url: string;
  active: boolean;
}

export interface WorktreeInfo {
  path: string;
  branch?: string;
  head?: string;
  managed: boolean;
}

export interface VaultStatusInfo {
  provider: "bitwarden";
  installed: boolean;
  status: "uninstalled" | "unauthenticated" | "locked" | "unlocked" | "error";
  detail?: string;
}
