import type {
  ArtifactRef,
  AcpEngineInfo,
  AttachmentInfo,
  BotInfo,
  CloudToDaemon,
  ContextScope,
  DaemonInfo,
  DaemonStatus,
  DaemonToCloud,
  DependencyResultRef,
  EngineInfo,
  FailureClass,
  GoalDraftResponse,
  GoalInfo,
  GoalStepInfo,
  MemoryInfo,
  MessageInfo,
  ModelOption,
  RoomInfo,
  ServerEvent,
  ThreadInfo,
  TurnInfo,
} from "../../../packages/protocol/src/index.ts";
import type { FinishTurnOptions, Row } from "./do-utils.ts";
import type { StartTurnOptions } from "./turn-types.ts";
import { redactText } from "./trace.ts";

export const VERIFICATION_TIMEOUT_MS = 15_000;
export const MAX_PROBE_SPECS = 20;
export const MAX_ARTIFACT_CHARS = 131_072;
/** P3：变更集产物包含冻结内容，单独放宽到 512 KiB，仍远低于平台值上限。 */
export const MAX_CHANGESET_ARTIFACT_CHARS = 512 * 1024;
export const MAX_DEPENDENCY_SUMMARY = 4_000;
/** P2：同一执行端最多两个只读槽，每个机器人最多一个。 */
export const MAX_EXECUTION_SLOTS = 2;
export const MAX_EXECUTION_SLOTS_PER_BOT = 1;
/**
 * P2 的默认访问模式仍是只读；P3 只有显式声明 accessMode="write" 的步骤才进入
 * daemon 分配的隔离工作区，并使用普通审批权限（ask），不经过只读运行时策略。
 */
export const DEFAULT_STEP_ACCESS_MODE = "readonly" as const;
/** P3：受控工作区请求等待上限；超时按阻塞处理，不擅自派发。 */
export const WORKSPACE_REQUEST_TIMEOUT_MS = 15_000;
const DIAGNOSTIC_FIELDS = new Set(["error", "block_reason", "last_error"]);

/**
 * 产品默认开启受控失败自动重规划（仅生成等待人工确认的候选计划，不自动执行）。
 *
 * 宿主插件/MCP/指令隔离已在 OpenCode/Pi/Generic ACP 规划执行路径落地；
 * 含未验证写操作/result_unknown 时，候选首步强制要求只读验证（accessMode: readonly）。
 */
export const AUTO_PLANNER_PRODUCT_ENABLED = true;

/** 目标/步骤的派生诊断字段在写库前统一脱敏，避免先存明文再查询处理。 */
export function redactDiagnosticField(key: string, value: string | number | null): string | number | null {
  return typeof value === "string" && DIAGNOSTIC_FIELDS.has(key) ? redactText(value, 2000) : value;
}

export type GoalStartTurnOptions = StartTurnOptions;

export type GoalStartTurnResult =
  | { ok: true; turnId: string; user: MessageInfo; assistant: MessageInfo }
  | { ok: false; status: number; error: string; code?: string };

export type WorkspaceRequestEntry = {
  resolve: (value: Extract<DaemonToCloud, { type: "goal.workspace.response" }>) => void;
  reject: (reason: Error) => void;
  timer: ReturnType<typeof setTimeout>;
  generation: number;
  daemonId: string;
  expected: { action: string; goalId: string; stepId?: string; attempt: number };
};

export interface GoalHost {
  sql: SqlStorage;
  query<T extends Row>(sql: string, ...args: unknown[]): T[];
  one<T extends Row>(sql: string, ...args: unknown[]): T | undefined;
  runTx<T>(fn: () => T): T;
  transactionSync<T>(fn: () => T): T;
  metaGet(key: string): unknown;
  metaSet(key: string, value: unknown): void;
  publish(kind: ServerEvent["kind"], payload: Record<string, unknown>, persist?: boolean): void;
  sendToDaemon(message: CloudToDaemon, target?: number | { daemonId?: string; connectionEpoch?: number }): boolean;
  scheduleAlarm(): Promise<void>;
  autoPlannerTestEnabled(): boolean;
  draft(messageId: string): { message: MessageInfo; timer?: ReturnType<typeof setTimeout> } | undefined;
  messageFromRow(row: Row): MessageInfo;
  thread(id: string): ThreadInfo | undefined;
  turn(id: string): TurnInfo | undefined;
  hasQueuedTurns(threadId: string): boolean;
  botById(botId: string): BotInfo | undefined;
  botForThread(thread: ThreadInfo): BotInfo | undefined;
  room(roomId: string): RoomInfo | undefined;
  isRoomMember(roomId: string, botId: string): boolean;
  scopeForThread(threadId: string): ContextScope;
  memoriesForThread(threadId: string, botId?: string): MemoryInfo[];
  upsertGoalMemory(goal: GoalInfo): void;
  availableModels(): ModelOption[];
  listAcpEngines?(): AcpEngineInfo[];
  engine(): EngineInfo;
  daemonStatus(): DaemonStatus;
  primaryDaemonId(): string | undefined;
  currentDaemonGeneration(): number | undefined;
  daemonRow(daemonId: string): Row | undefined;
  daemonInfo(daemonId: string): DaemonInfo | undefined;
  daemonSupports(capability: string, daemonId?: string): boolean;
  onlineDaemonRows(): Row[];
  socketAttachment(socket: WebSocket): { daemonId: string; connectionEpoch: number } | undefined;
  resolveDaemonForStep(requiredCapabilities?: string[]): { daemonId: string; connectionEpoch: number } | undefined;
  createThread(
    botId?: string,
    options?: {
      title?: string;
      model?: string;
      kind?: "direct" | "room" | "lane";
      roomId?: string;
      parentThreadId?: string;
      goalId?: string;
      stepId?: string;
      cwd?: string;
      quickStarts?: string[];
    },
  ): ThreadInfo | undefined;
  createTurn(threadId: string, text: string, options?: GoalStartTurnOptions): GoalStartTurnResult;
  finishTurn(
    turnId: string,
    status: "completed" | "failed" | "cancelled",
    error?: string,
    sessionId?: string,
    options?: FinishTurnOptions,
    dispatchNext?: boolean,
  ): void;
  processApprovalDeadlines(now?: number): void;
  workspaceRequests: Map<string, WorkspaceRequestEntry>;
  writebackInFlight: Set<string>;
  goalDraftWaits: Map<string, {
    resolve: (value: { ok: boolean; source: "llm" | "heuristic"; draft?: GoalDraftResponse; error?: string }) => void;
    timer: ReturnType<typeof setTimeout>;
  }>;
  dispatchGoal(goalId: string): Promise<void>;
  handleGoalFailure(goal: GoalInfo, step: GoalStepInfo, failureClass: FailureClass, error: string, hasSideEffectsHint?: boolean): void;
}
