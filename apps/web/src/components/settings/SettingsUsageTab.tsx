import { CheckCircle2, CircleAlert, Clock, Coins, Cpu, Database, FolderOpen, ListChecks, LoaderCircle, RefreshCw, Timer, Wallet } from "lucide-react";
import type { DaemonStatus, EngineInfo, EngineUsageGroup, EngineUsageInfo, GoalMetrics } from "../../shared/types";
import { SettingRow, SettingsGroup, SettingsLead, SettingsRows } from "./SettingsPrimitives";

interface SettingsUsageTabProps {
  tab: "spend" | "data";
  engine: EngineInfo;
  daemon: DaemonStatus;
  desktop?: DesktopInfo | null;
  usage: EngineUsageInfo | null;
  usageState: "idle" | "loading" | "ok" | "error";
  usageError: string;
  metrics: GoalMetrics | null;
  loadUsage: () => Promise<void>;
  formatTime: (value?: number) => string;
}

function UsageGoalRows({ metrics, mode }: { metrics: GoalMetrics; mode: "data" | "spend" }) {
  const durationLabel = metrics.averageDurationMs > 0
    ? `${Math.round(metrics.averageDurationMs / 1000)} 秒`
    : "暂无数据";
  const costLabel = metrics.costUsd > 0 ? `$${metrics.costUsd.toFixed(4)}` : "暂无记录";

  return (
    <SettingsRows>
      <SettingRow icon={ListChecks} tone={mode === "data" ? "green" : "teal"} title={mode === "data" ? "任务目标" : "目标总数"}>
        {mode === "data"
          ? <span>{metrics.totalGoals} 个（完成 {metrics.completed} / 失败 {metrics.failed}）</span>
          : <span>{metrics.totalGoals}</span>}
      </SettingRow>
      {mode === "spend" && (
        <SettingRow icon={CheckCircle2} tone="green" title="完成 / 失败 / 阻塞">
          <span>{metrics.completed} / {metrics.failed} / {metrics.blocked}</span>
        </SettingRow>
      )}
      <SettingRow icon={Coins} tone="violet" title="累计 Tokens">
        <span>{metrics.totalTokens.toLocaleString("zh-CN")}</span>
      </SettingRow>
      <SettingRow icon={Wallet} tone="amber" title={mode === "data" ? "估算费用" : "记录费用"}>
        <span>{costLabel}</span>
      </SettingRow>
      {mode === "data" && (
        <SettingRow icon={Timer} tone="slate" title="平均耗时">
          <span>{durationLabel}</span>
        </SettingRow>
      )}
    </SettingsRows>
  );
}

function UsageDataView({
  engine,
  daemon,
  desktop,
  usageState,
  usageError,
  metrics,
  loadUsage,
  formatTime,
}: Omit<SettingsUsageTabProps, "tab" | "usage">) {
  const refreshAction = metrics ? (
    <button type="button" className="settings-inline-button" onClick={() => void loadUsage()} disabled={usageState === "loading"}>
      <RefreshCw size={12} className={usageState === "loading" ? "spin" : ""} /> 刷新
    </button>
  ) : undefined;

  return (
    <>
      <SettingsLead>查看本机存储目录与累计运行统计。</SettingsLead>
      <SettingsGroup label="本地存储" anchor="data-status">
        <SettingsRows>
          <SettingRow icon={Cpu} tone="teal" title="执行端">
            <span>{engine.displayName} · {daemon.online ? "在线" : "离线"}</span>
          </SettingRow>
          <SettingRow icon={Database} tone="blue" title="数据目录">
            <code>{desktop?.dataDirectory || "仅桌面端可见"}</code>
          </SettingRow>
          <SettingRow icon={FolderOpen} tone="amber" title="默认工作区">
            <code>{daemon.cwd || desktop?.workspace || "由本机执行端管理"}</code>
          </SettingRow>
          <SettingRow icon={Clock} tone="slate" title="最近活跃">
            <span>{formatTime(daemon.lastSeenAt)}</span>
          </SettingRow>
        </SettingsRows>
      </SettingsGroup>

      <SettingsGroup label="本机统计" actions={refreshAction}>
        {usageState === "error" && (
          <div className="settings-error" role="alert">
            <CircleAlert size={15} />
            <span>{usageError}</span>
            <button type="button" className="settings-inline-button" onClick={() => void loadUsage()}>
              <RefreshCw size={13} /> 重试
            </button>
          </div>
        )}
        {usageState === "loading" && (
          <div className="settings-empty"><LoaderCircle className="spin" size={18} /><span>正在读取…</span></div>
        )}
        {metrics ? <UsageGoalRows metrics={metrics} mode="data" /> : null}
        {!metrics && usageState === "idle" && (
          <SettingsRows>
            <SettingRow icon={ListChecks} tone="teal" title="目标与消耗统计" subtitle="读取当前设备上的历史汇总数据">
              <button type="button" className="settings-inline-button" onClick={() => void loadUsage()}>读取统计</button>
            </SettingRow>
          </SettingsRows>
        )}
      </SettingsGroup>
    </>
  );
}

function UsageGroupRow({ group }: { group: EngineUsageGroup }) {
  return (
    <div className="settings-usage-row">
      <div className="settings-usage-head">
        <strong>{group.label}</strong>
        <span className="settings-pill">{group.sourceKind === "api_key" ? "API Key" : "CLI"}</span>
      </div>
      <div className="settings-usage-metrics">
        <span>{group.turns} 次对话</span>
        <span>{group.totalTokens.toLocaleString("zh-CN")} tokens</span>
        {group.costUsd !== undefined && <span>${group.costUsd.toFixed(4)}</span>}
        {group.lastUsedAt && <span>最近 {new Date(group.lastUsedAt).toLocaleString("zh-CN")}</span>}
      </div>
      {(group.quotaWindows ?? []).map((win) => (
        <div className="settings-usage-window" key={win.id}>
          <span>{win.label}</span>
          <span>已用 {win.usedPercent}%</span>
          {win.resetsAt && <span>{new Date(win.resetsAt).toLocaleString("zh-CN")} 重置</span>}
          <div className="settings-usage-bar" aria-hidden="true">
            <span style={{ width: `${Math.max(0, Math.min(100, win.usedPercent))}%` }} />
          </div>
        </div>
      ))}
    </div>
  );
}

function UsageSpendView({
  usage,
  usageState,
  usageError,
  metrics,
  loadUsage,
}: Pick<SettingsUsageTabProps, "usage" | "usageState" | "usageError" | "metrics" | "loadUsage">) {
  const refreshButton = (
    <button type="button" className="settings-inline-button" onClick={() => void loadUsage()} disabled={usageState === "loading"}>
      <RefreshCw size={13} className={usageState === "loading" ? "spin" : ""} /> 刷新
    </button>
  );

  return (
    <>
      <SettingsLead>统计本地记录的模型调用与估算消耗，实际账单以服务商为准。</SettingsLead>
      <SettingsGroup label="模型用量" anchor="usage-summary" actions={refreshButton}>
        <section className="settings-card">
          {usageState === "error" && (
            <p className="settings-error" role="alert"><CircleAlert size={15} /><span>{usageError}</span></p>
          )}
          {usageState === "loading" && (
            <div className="settings-empty"><LoaderCircle className="spin" size={18} /><span>正在读取用量…</span></div>
          )}
          {usageState === "ok" && usage && (
            <>
              <p className="settings-muted" style={{ marginTop: 0 }}>
                近 {usage.windowDays} 天记录，更新于 {new Date(usage.checkedAt).toLocaleString("zh-CN")}。
              </p>
              {usage.groups.length === 0 ? (
                <div className="settings-empty"><Wallet size={18} /><span>还没有模型使用记录。</span></div>
              ) : (
                <div className="settings-usage-list">
                  {usage.groups.map((group) => <UsageGroupRow key={group.groupId} group={group} />)}
                </div>
              )}
            </>
          )}
        </section>
      </SettingsGroup>

      {metrics && (
        <SettingsGroup label="目标汇总">
          <UsageGoalRows metrics={metrics} mode="spend" />
        </SettingsGroup>
      )}
    </>
  );
}

export function SettingsUsageTab(props: SettingsUsageTabProps) {
  if (props.tab === "data") {
    return <UsageDataView {...props} />;
  }
  return <UsageSpendView {...props} />;
}
