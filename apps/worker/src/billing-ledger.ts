import { asNumber, asString, type Row } from "./do-utils.ts";

export type CostSource = "reported" | "estimated";
export type BudgetScopeKind = "global" | "bot" | "thread" | "goal" | "provider";

export interface BillingHost {
  sql: SqlStorage;
  query<T extends Row>(sql: string, ...args: unknown[]): T[];
  one<T extends Row>(sql: string, ...args: unknown[]): T | undefined;
}

export interface UsageLedgerInput {
  turnId: string;
  threadId: string;
  botId: string;
  goalId?: string;
  provider: string;
  model: string;
  inputTokens: number;
  outputTokens: number;
  totalTokens?: number;
  costUsd: number;
  costSource: CostSource;
  createdAt?: number;
}

export interface BudgetPolicyInput {
  scopeKind: BudgetScopeKind;
  scopeId?: string;
  dailyLimitUsd?: number | null;
  monthlyLimitUsd?: number | null;
  anomalyMultiplier?: number;
  enabled?: boolean;
  now?: number;
}

export interface BillingSummary {
  turnCount: number;
  inputTokens: number;
  outputTokens: number;
  totalTokens: number;
  reportedCostUsd: number;
  estimatedCostUsd: number;
  totalCostUsd: number;
  byBot: Record<string, { turns: number; totalCostUsd: number; reportedCostUsd: number; estimatedCostUsd: number }>;
  byProvider: Record<string, { turns: number; totalCostUsd: number; reportedCostUsd: number; estimatedCostUsd: number }>;
}

export interface BudgetAllowanceResult {
  allowed: boolean;
  blockedBy?: {
    scopeKind: BudgetScopeKind;
    scopeId: string;
    window: "daily" | "monthly";
    limitUsd: number;
    spentUsd: number;
    projectedUsd: number;
    message: string;
  };
  anomalyAlert?: {
    recentAverageUsd: number;
    currentCostUsd: number;
    multiplier: number;
    message: string;
  };
  dailySpentUsd: number;
  monthlySpentUsd: number;
}

function roundUsd(value: number): number {
  return Number(Math.max(0, Number.isFinite(value) ? value : 0).toFixed(6));
}

export function recordUsageLedgerEntry(host: BillingHost, entry: UsageLedgerInput): { id: string; inserted: boolean } {
  const inputTokens = Math.max(0, Math.trunc(entry.inputTokens || 0));
  const outputTokens = Math.max(0, Math.trunc(entry.outputTokens || 0));
  const totalTokens = Math.max(inputTokens + outputTokens, Math.trunc(entry.totalTokens ?? (inputTokens + outputTokens)));
  const costUsd = roundUsd(entry.costUsd);
  const costSource: CostSource = entry.costSource === "reported" ? "reported" : "estimated";
  const createdAt = entry.createdAt ?? Date.now();
  const id = crypto.randomUUID();

  const existing = host.one<Row>("SELECT id FROM usage_ledger WHERE turn_id = ?", entry.turnId);
  if (existing) {
    host.sql.exec(
      `UPDATE usage_ledger
       SET input_tokens = ?, output_tokens = ?, total_tokens = ?, cost_usd = ?, cost_source = ?, provider = ?, model = ?
       WHERE turn_id = ?`,
      inputTokens,
      outputTokens,
      totalTokens,
      costUsd,
      costSource,
      entry.provider,
      entry.model,
      entry.turnId,
    );
    return { id: asString(existing.id), inserted: false };
  }

  host.sql.exec(
    `INSERT INTO usage_ledger(
       id, turn_id, thread_id, bot_id, goal_id, provider, model,
       input_tokens, output_tokens, total_tokens, cost_usd, cost_source, created_at
     ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    id,
    entry.turnId,
    entry.threadId,
    entry.botId,
    entry.goalId ?? null,
    entry.provider,
    entry.model,
    inputTokens,
    outputTokens,
    totalTokens,
    costUsd,
    costSource,
    createdAt,
  );
  return { id, inserted: true };
}

export function summarizeBillingLedger(
  host: BillingHost,
  filter: { botId?: string; threadId?: string; goalId?: string; provider?: string; sinceMs?: number; untilMs?: number } = {},
): BillingSummary {
  const clauses: string[] = [];
  const args: unknown[] = [];
  if (filter.botId) { clauses.push("bot_id = ?"); args.push(filter.botId); }
  if (filter.threadId) { clauses.push("thread_id = ?"); args.push(filter.threadId); }
  if (filter.goalId) { clauses.push("goal_id = ?"); args.push(filter.goalId); }
  if (filter.provider) { clauses.push("provider = ?"); args.push(filter.provider); }
  if (filter.sinceMs !== undefined) { clauses.push("created_at >= ?"); args.push(filter.sinceMs); }
  if (filter.untilMs !== undefined) { clauses.push("created_at <= ?"); args.push(filter.untilMs); }
  const where = clauses.length > 0 ? `WHERE ${clauses.join(" AND ")}` : "";

  const rows = host.query<Row>(
    `SELECT bot_id, provider, input_tokens, output_tokens, total_tokens, cost_usd, cost_source
     FROM usage_ledger ${where}`,
    ...args,
  );

  const summary: BillingSummary = {
    turnCount: 0,
    inputTokens: 0,
    outputTokens: 0,
    totalTokens: 0,
    reportedCostUsd: 0,
    estimatedCostUsd: 0,
    totalCostUsd: 0,
    byBot: {},
    byProvider: {},
  };

  for (const row of rows) {
    const botId = asString(row.bot_id);
    const provider = asString(row.provider);
    const cost = roundUsd(asNumber(row.cost_usd, 0));
    const isReported = asString(row.cost_source) === "reported";

    summary.turnCount += 1;
    summary.inputTokens += asNumber(row.input_tokens, 0);
    summary.outputTokens += asNumber(row.output_tokens, 0);
    summary.totalTokens += asNumber(row.total_tokens, 0);
    if (isReported) summary.reportedCostUsd = roundUsd(summary.reportedCostUsd + cost);
    else summary.estimatedCostUsd = roundUsd(summary.estimatedCostUsd + cost);
    summary.totalCostUsd = roundUsd(summary.totalCostUsd + cost);

    const botBucket = summary.byBot[botId] ?? { turns: 0, totalCostUsd: 0, reportedCostUsd: 0, estimatedCostUsd: 0 };
    botBucket.turns += 1;
    botBucket.totalCostUsd = roundUsd(botBucket.totalCostUsd + cost);
    if (isReported) botBucket.reportedCostUsd = roundUsd(botBucket.reportedCostUsd + cost);
    else botBucket.estimatedCostUsd = roundUsd(botBucket.estimatedCostUsd + cost);
    summary.byBot[botId] = botBucket;

    const provBucket = summary.byProvider[provider] ?? { turns: 0, totalCostUsd: 0, reportedCostUsd: 0, estimatedCostUsd: 0 };
    provBucket.turns += 1;
    provBucket.totalCostUsd = roundUsd(provBucket.totalCostUsd + cost);
    if (isReported) provBucket.reportedCostUsd = roundUsd(provBucket.reportedCostUsd + cost);
    else provBucket.estimatedCostUsd = roundUsd(provBucket.estimatedCostUsd + cost);
    summary.byProvider[provider] = provBucket;
  }

  return summary;
}

export function upsertBudgetPolicy(host: BillingHost, policy: BudgetPolicyInput): { id: string } {
  const scopeId = policy.scopeKind === "global" ? "" : String(policy.scopeId ?? "").trim();
  const now = policy.now ?? Date.now();
  const existing = host.one<Row>(
    "SELECT id FROM budget_policies WHERE scope_kind = ? AND scope_id = ?",
    policy.scopeKind,
    scopeId,
  );
  const id = existing ? asString(existing.id) : crypto.randomUUID();
  const daily = policy.dailyLimitUsd != null && policy.dailyLimitUsd >= 0 ? roundUsd(policy.dailyLimitUsd) : null;
  const monthly = policy.monthlyLimitUsd != null && policy.monthlyLimitUsd >= 0 ? roundUsd(policy.monthlyLimitUsd) : null;
  const mult = Math.max(1.5, Number(policy.anomalyMultiplier ?? 3.0));
  const enabled = policy.enabled === false ? 0 : 1;

  host.sql.exec(
    `INSERT OR REPLACE INTO budget_policies(id, scope_kind, scope_id, daily_limit_usd, monthly_limit_usd, anomaly_multiplier, enabled, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    id,
    policy.scopeKind,
    scopeId,
    daily,
    monthly,
    mult,
    enabled,
    now,
  );
  return { id };
}

function windowStartMs(now: number, window: "daily" | "monthly"): number {
  const d = new Date(now);
  if (window === "daily") {
    return Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate());
  }
  return Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), 1);
}

export function checkBudgetAllowance(
  host: BillingHost,
  context: {
    botId: string;
    threadId: string;
    goalId?: string;
    provider?: string;
    estimatedNextCostUsd?: number;
    now?: number;
  },
): BudgetAllowanceResult {
  const now = context.now ?? Date.now();
  const nextCost = roundUsd(context.estimatedNextCostUsd ?? 0);
  const dayStart = windowStartMs(now, "daily");
  const monthStart = windowStartMs(now, "monthly");

  const globalDaily = summarizeBillingLedger(host, { sinceMs: dayStart, untilMs: now }).totalCostUsd;
  const globalMonthly = summarizeBillingLedger(host, { sinceMs: monthStart, untilMs: now }).totalCostUsd;

  const scopes: Array<{ kind: BudgetScopeKind; id: string }> = [
    { kind: "global", id: "" },
    { kind: "bot", id: context.botId },
    { kind: "thread", id: context.threadId },
  ];
  if (context.goalId) scopes.push({ kind: "goal", id: context.goalId });
  if (context.provider) scopes.push({ kind: "provider", id: context.provider });

  let anomalyAlert: BudgetAllowanceResult["anomalyAlert"];

  for (const scope of scopes) {
    const policy = host.one<Row>(
      "SELECT * FROM budget_policies WHERE scope_kind = ? AND scope_id = ? AND enabled = 1",
      scope.kind,
      scope.id,
    );
    if (!policy) continue;

    const filter = scope.kind === "global"
      ? {}
      : scope.kind === "bot"
        ? { botId: scope.id }
        : scope.kind === "thread"
          ? { threadId: scope.id }
          : scope.kind === "goal"
            ? { goalId: scope.id }
            : { provider: scope.id };

    const dailySpent = summarizeBillingLedger(host, { ...filter, sinceMs: dayStart, untilMs: now }).totalCostUsd;
    const monthlySpent = summarizeBillingLedger(host, { ...filter, sinceMs: monthStart, untilMs: now }).totalCostUsd;

    const dailyLimit = policy.daily_limit_usd != null ? asNumber(policy.daily_limit_usd, -1) : null;
    if (dailyLimit !== null && dailyLimit >= 0 && roundUsd(dailySpent + nextCost) > dailyLimit) {
      return {
        allowed: false,
        blockedBy: {
          scopeKind: scope.kind,
          scopeId: scope.id,
          window: "daily",
          limitUsd: dailyLimit,
          spentUsd: dailySpent,
          projectedUsd: roundUsd(dailySpent + nextCost),
          message: `已触发 ${scope.kind}${scope.id ? `(${scope.id})` : ""} 日预算硬上限（已用 $${dailySpent.toFixed(4)} / 上限 $${dailyLimit.toFixed(4)}）`,
        },
        dailySpentUsd: globalDaily,
        monthlySpentUsd: globalMonthly,
      };
    }

    const monthlyLimit = policy.monthly_limit_usd != null ? asNumber(policy.monthly_limit_usd, -1) : null;
    if (monthlyLimit !== null && monthlyLimit >= 0 && roundUsd(monthlySpent + nextCost) > monthlyLimit) {
      return {
        allowed: false,
        blockedBy: {
          scopeKind: scope.kind,
          scopeId: scope.id,
          window: "monthly",
          limitUsd: monthlyLimit,
          spentUsd: monthlySpent,
          projectedUsd: roundUsd(monthlySpent + nextCost),
          message: `已触发 ${scope.kind}${scope.id ? `(${scope.id})` : ""} 月预算硬上限（已用 $${monthlySpent.toFixed(4)} / 上限 $${monthlyLimit.toFixed(4)}）`,
        },
        dailySpentUsd: globalDaily,
        monthlySpentUsd: globalMonthly,
      };
    }

    // 异常消耗检测：若单轮费用超过近期均值 * anomaly_multiplier 且 >= $0.05，产生预警
    const mult = asNumber(policy.anomaly_multiplier, 3.0);
    if (!anomalyAlert && nextCost >= 0.05) {
      const recent = host.query<Row>(
        "SELECT cost_usd FROM usage_ledger WHERE bot_id = ? ORDER BY created_at DESC LIMIT 20",
        context.botId,
      );
      if (recent.length >= 3) {
        const avg = recent.reduce((sum, r) => sum + asNumber(r.cost_usd, 0), 0) / recent.length;
        if (avg > 0 && nextCost >= avg * mult) {
          anomalyAlert = {
            recentAverageUsd: roundUsd(avg),
            currentCostUsd: nextCost,
            multiplier: mult,
            message: `单轮预估费用 $${nextCost.toFixed(4)} 超过近期均值 $${avg.toFixed(4)} 的 ${mult} 倍`,
          };
        }
      }
    }
  }

  return {
    allowed: true,
    ...(anomalyAlert ? { anomalyAlert } : {}),
    dailySpentUsd: globalDaily,
    monthlySpentUsd: globalMonthly,
  };
}
