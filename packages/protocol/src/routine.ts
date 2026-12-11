export type RoutineTriggerType = "schedule" | "folder";
export type FolderWatchEventKind = "create" | "modify" | "both";
export type RoutineNotifyMode = "always" | "on_change" | "on_attention" | "never";

export interface FolderWatchRule {
  routineId: string;
  watchPath: string;
  watchPattern?: string;
  watchEvent?: FolderWatchEventKind;
}

export interface FolderWatchFileEvent {
  kind: "create" | "modify";
  relativePath: string;
  bytes?: number;
}

export interface RoutineInfo {
  id: string;
  name: string;
  triggerType?: RoutineTriggerType;
  watchPath?: string;
  watchPattern?: string;
  watchEvent?: FolderWatchEventKind;
  sourceUrl: string;
  prompt: string;
  cron: string;
  timezone: string;
  model: string;
  enabled: boolean;
  nextRunAt: number;
  lastRunAt?: number;
  status: string;
  error?: string;
  threadId?: string;
  scheduleMode?: "cron" | "once";
  runAt?: number;
  lastSummary?: string;
  notifyMode?: RoutineNotifyMode;
  consecutiveFailures?: number;
  boostMode?: boolean;
}

export interface RoutineRunInfo {
  id: string;
  routineId: string;
  threadId?: string;
  turnId?: string;
  status: string;
  summary?: string;
  error?: string;
  startedAt: number;
  endedAt?: number;
}
