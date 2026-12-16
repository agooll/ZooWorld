import { asNumber, asString, type Row } from "./do-utils.ts";

export interface EvalHost {
  sql: SqlStorage;
  query<T extends Row>(sql: string, ...args: unknown[]): T[];
  one<T extends Row>(sql: string, ...args: unknown[]): T | undefined;
}

export interface EvalCaseSpec {
  id?: string;
  title: string;
  prompt: string;
  referenceOutput?: string;
  requiredTerms?: string[];
  forbiddenTerms?: string[];
  sourceTurnId?: string;
  tags?: string[];
  now?: number;
}

export interface EvalCaseRecord {
  id: string;
  title: string;
  prompt: string;
  referenceOutput: string;
  requiredTerms: string[];
  forbiddenTerms: string[];
  sourceTurnId?: string;
  tags: string[];
  createdAt: number;
}

export interface EvalCaseOutcome {
  caseId: string;
  title: string;
  passed: boolean;
  score: number;
  missingTerms: string[];
  hitForbiddenTerms: string[];
  latencyMs: number;
  costUsd: number;
  outputPreview: string;
}

export interface EvalRunRecord {
  id: string;
  label: string;
  model: string;
  config: Record<string, unknown>;
  results: EvalCaseOutcome[];
  passRate: number;
  avgLatencyMs: number;
  totalCostUsd: number;
  createdAt: number;
}

function parseJsonArray<T>(raw: unknown): T[] {
  try {
    const parsed = JSON.parse(String(raw ?? "[]"));
    return Array.isArray(parsed) ? parsed as T[] : [];
  } catch {
    return [];
  }
}

export function saveEvalCase(host: EvalHost, spec: EvalCaseSpec): EvalCaseRecord {
  const id = spec.id ?? crypto.randomUUID();
  const createdAt = spec.now ?? Date.now();
  const requiredTerms = (spec.requiredTerms ?? []).map((t) => t.trim()).filter(Boolean);
  const forbiddenTerms = (spec.forbiddenTerms ?? []).map((t) => t.trim()).filter(Boolean);
  const tags = (spec.tags ?? []).map((t) => t.trim()).filter(Boolean);

  host.sql.exec(
    `INSERT OR REPLACE INTO eval_cases(
       id, title, prompt, reference_output, required_terms_json, forbidden_terms_json, source_turn_id, tags_json, created_at
     ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    id,
    spec.title.slice(0, 120),
    spec.prompt,
    spec.referenceOutput ?? "",
    JSON.stringify(requiredTerms),
    JSON.stringify(forbiddenTerms),
    spec.sourceTurnId ?? null,
    JSON.stringify(tags),
    createdAt,
  );
  return {
    id,
    title: spec.title.slice(0, 120),
    prompt: spec.prompt,
    referenceOutput: spec.referenceOutput ?? "",
    requiredTerms,
    forbiddenTerms,
    sourceTurnId: spec.sourceTurnId,
    tags,
    createdAt,
  };
}

export function listEvalCases(host: EvalHost): EvalCaseRecord[] {
  return host.query<Row>("SELECT * FROM eval_cases ORDER BY created_at DESC").map((r) => ({
    id: asString(r.id),
    title: asString(r.title),
    prompt: asString(r.prompt),
    referenceOutput: asString(r.reference_output),
    requiredTerms: parseJsonArray<string>(r.required_terms_json),
    forbiddenTerms: parseJsonArray<string>(r.forbidden_terms_json),
    sourceTurnId: asString(r.source_turn_id) || undefined,
    tags: parseJsonArray<string>(r.tags_json),
    createdAt: asNumber(r.created_at, 0),
  }));
}

export function evaluateCaseOutput(
  evalCase: EvalCaseRecord,
  candidate: { output: string; latencyMs: number; costUsd: number },
): EvalCaseOutcome {
  const lower = candidate.output.toLowerCase();
  const missingTerms = evalCase.requiredTerms.filter((t) => !lower.includes(t.toLowerCase()));
  const hitForbiddenTerms = evalCase.forbiddenTerms.filter((t) => lower.includes(t.toLowerCase()));
  const reqTotal = evalCase.requiredTerms.length;
  const reqScore = reqTotal === 0 ? 1 : (reqTotal - missingTerms.length) / reqTotal;
  const penalty = hitForbiddenTerms.length > 0 ? 0.5 : 0;
  const score = Number(Math.max(0, reqScore - penalty).toFixed(4));
  const passed = missingTerms.length === 0 && hitForbiddenTerms.length === 0 && candidate.output.trim().length > 0;
  return {
    caseId: evalCase.id,
    title: evalCase.title,
    passed,
    score,
    missingTerms,
    hitForbiddenTerms,
    latencyMs: Math.max(0, Math.round(candidate.latencyMs)),
    costUsd: Number(Math.max(0, candidate.costUsd).toFixed(6)),
    outputPreview: candidate.output.slice(0, 240),
  };
}

export async function runEvalSuite(
  host: EvalHost,
  params: {
    label: string;
    model: string;
    config?: Record<string, unknown>;
    caseIds?: string[];
    runner: (evalCase: EvalCaseRecord) => Promise<{ output: string; latencyMs: number; costUsd: number }>;
    now?: number;
  },
): Promise<EvalRunRecord> {
  const all = listEvalCases(host);
  const selected = params.caseIds?.length
    ? all.filter((c) => params.caseIds!.includes(c.id))
    : all;
  const outcomes: EvalCaseOutcome[] = [];
  for (const item of selected) {
    const res = await params.runner(item);
    outcomes.push(evaluateCaseOutput(item, res));
  }
  const passCount = outcomes.filter((o) => o.passed).length;
  const passRate = outcomes.length > 0 ? Number((passCount / outcomes.length).toFixed(4)) : 0;
  const avgLatencyMs = outcomes.length > 0
    ? Number((outcomes.reduce((s, o) => s + o.latencyMs, 0) / outcomes.length).toFixed(1))
    : 0;
  const totalCostUsd = Number(outcomes.reduce((s, o) => s + o.costUsd, 0).toFixed(6));
  const id = crypto.randomUUID();
  const createdAt = params.now ?? Date.now();
  const config = params.config ?? {};

  host.sql.exec(
    `INSERT INTO eval_runs(id, label, model, config_json, results_json, pass_rate, avg_latency_ms, total_cost_usd, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    id,
    params.label.slice(0, 120),
    params.model,
    JSON.stringify(config),
    JSON.stringify(outcomes),
    passRate,
    avgLatencyMs,
    totalCostUsd,
    createdAt,
  );
  return { id, label: params.label, model: params.model, config, results: outcomes, passRate, avgLatencyMs, totalCostUsd, createdAt };
}

export function compareEvalRuns(baseline: EvalRunRecord, candidate: EvalRunRecord): {
  passRateDelta: number;
  avgLatencyDeltaMs: number;
  totalCostDeltaUsd: number;
  improvedCases: string[];
  regressedCases: string[];
} {
  const baseById = new Map(baseline.results.map((r) => [r.caseId, r]));
  const improvedCases: string[] = [];
  const regressedCases: string[] = [];
  for (const item of candidate.results) {
    const prev = baseById.get(item.caseId);
    if (!prev) continue;
    if (!prev.passed && item.passed) improvedCases.push(item.caseId);
    else if (prev.passed && !item.passed) regressedCases.push(item.caseId);
  }
  return {
    passRateDelta: Number((candidate.passRate - baseline.passRate).toFixed(4)),
    avgLatencyDeltaMs: Number((candidate.avgLatencyMs - baseline.avgLatencyMs).toFixed(1)),
    totalCostDeltaUsd: Number((candidate.totalCostUsd - baseline.totalCostUsd).toFixed(6)),
    improvedCases,
    regressedCases,
  };
}

export function exportEvalSuiteJson(host: EvalHost): string {
  return JSON.stringify({ version: 1, exportedAt: new Date().toISOString(), cases: listEvalCases(host) }, null, 2);
}

export function importEvalSuiteJson(host: EvalHost, jsonText: string): { imported: number } {
  const parsed = JSON.parse(jsonText) as { version?: number; cases?: EvalCaseSpec[] };
  if (parsed?.version !== 1 || !Array.isArray(parsed.cases)) {
    throw new Error("无效的评测集导入格式");
  }
  let imported = 0;
  for (const item of parsed.cases) {
    if (!item?.title || !item?.prompt) continue;
    saveEvalCase(host, item);
    imported += 1;
  }
  return { imported };
}
