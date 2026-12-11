import type { MemoryInfo } from "../../../packages/protocol/src/index.ts";

export interface WaitProbeResult {
  ok: boolean;
  matched: boolean;
  positive?: boolean;
  baseline?: string;
  detail?: string;
  error?: string;
}

export interface ContextCompactStructured {
  goal?: string;
  completed?: string[];
  constraints?: string[];
  decisions?: string[];
  openIssues?: string[];
  nextSteps?: string[];
  summary: string;
}

export interface ContextCompactResult {
  ok: boolean;
  structured?: ContextCompactStructured;
  error?: string;
}

export type MemoryCategory = "about_you" | "how_to" | "prohibition" | "project" | "fact" | "ephemeral";

export interface MemoryExtractCandidate {
  key: string;
  value: string;
  scope: "user" | "thread" | "global" | "room";
  category: MemoryCategory;
  evidenceQuote: string;
  ttlDays?: number;
}

export interface MemoryExtractResult {
  ok: boolean;
  candidates: MemoryExtractCandidate[];
  error?: string;
}

export interface MemoryDreamResult {
  ok: boolean;
  learned: Array<{ key: string; value: string; scope?: "user" | "global" | "room"; category?: MemoryCategory; evidenceQuote: string }>;
  outdated: Array<{ targetMemoryId: string; reason: string; replacementValue?: string }>;
  ideas: Array<{ title: string; prompt: string; cron?: string; rationale: string }>;
  error?: string;
}

export interface AutonomyWaitEntry<T> {
  resolve: (value: T) => void;
  timer: ReturnType<typeof setTimeout>;
}

export interface AutonomyWaits {
  waitProbe: Map<string, AutonomyWaitEntry<WaitProbeResult>>;
  contextCompact: Map<string, AutonomyWaitEntry<ContextCompactResult>>;
  memoryExtract: Map<string, AutonomyWaitEntry<MemoryExtractResult>>;
  memoryDream: Map<string, AutonomyWaitEntry<MemoryDreamResult>>;
}

export function createAutonomyWaits(): AutonomyWaits {
  return {
    waitProbe: new Map(),
    contextCompact: new Map(),
    memoryExtract: new Map(),
    memoryDream: new Map(),
  };
}

export function resolveAutonomyWait<T>(
  map: Map<string, AutonomyWaitEntry<T>>,
  requestId: string,
  value: T,
): void {
  const entry = map.get(requestId);
  if (!entry) return;
  map.delete(requestId);
  clearTimeout(entry.timer);
  entry.resolve(value);
}

export function awaitAutonomyWait<T>(
  map: Map<string, AutonomyWaitEntry<T>>,
  requestId: string,
  timeoutMs: number,
  onTimeout: () => T,
  dispatch: () => boolean,
): Promise<T> {
  return new Promise<T>((resolve) => {
    const timer = setTimeout(() => {
      map.delete(requestId);
      resolve(onTimeout());
    }, timeoutMs);
    map.set(requestId, { resolve, timer });
    if (!dispatch()) {
      clearTimeout(timer);
      map.delete(requestId);
      resolve(onTimeout());
    }
  });
}
