import { useEffect, useRef, useState } from "react";
import { FolderOpen, History, Play, Trash2, X } from "lucide-react";
import { api, readableError } from "../shared/api";
import { confirmAction } from "../shared/confirmDialog";
import { useOverlayLayer } from "../hooks/useOverlayLayer";
import type { CheckBackInfo, ConditionWaitInfo, EngineInfo, RoutineInfo, RoutineNotifyMode, RoutineRunInfo } from "../shared/types";

const statusLabels: Record<string, string> = {
  waiting: "等待执行",
  baseline: "已建立基线",
  unchanged: "暂无变化",
  waiting_daemon: "等待本地上线",
  running: "正在运行",
  completed: "已完成",
  failed: "执行失败",
  cancelled: "已停止",
};

const PRESET_CRONS = [
  { value: "*/30 * * * *", label: "每 30 分钟" },
  { value: "*/5 * * * *", label: "每 5 分钟" },
  { value: "0 * * * *", label: "每小时整点" },
  { value: "0 9 * * *", label: "每天 09:00" },
  { value: "0 9 * * 1-5", label: "工作日 09:00" },
  { value: "0 18 * * 5", label: "每周五 18:00" },
  { value: "__once__", label: "单次定时" },
  { value: "__custom__", label: "自定义 Cron" },
];

function defaultOnceLocalValue(): string {
  const target = new Date(Date.now() + 3600_000);
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${target.getFullYear()}-${pad(target.getMonth() + 1)}-${pad(target.getDate())}T${pad(target.getHours())}:${pad(target.getMinutes())}`;
}

export function RoutinePanel({
  routines,
  engine,
  onChange,
  onDelete,
  onOpenThread,
  onClose,
}: {
  routines: RoutineInfo[];
  engine: EngineInfo;
  onChange: (routine: RoutineInfo) => void;
  onDelete?: (routineId: string) => void;
  onOpenThread?: (threadId: string) => void;
  onClose: () => void;
}) {
  const panelRef = useRef<HTMLElement>(null);
  const closeRef = useRef<HTMLButtonElement>(null);

  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [panelTab, setPanelTab] = useState<"routines" | "autonomy">("routines");
  const [autonomyCheckBacks, setAutonomyCheckBacks] = useState<CheckBackInfo[]>([]);
  const [autonomyWaits, setAutonomyWaits] = useState<ConditionWaitInfo[]>([]);
  const [triggerMode, setTriggerMode] = useState<"local" | "folder" | "source">("local");
  const [notifyMode, setNotifyMode] = useState<RoutineNotifyMode>("on_change");
  const [boostMode, setBoostMode] = useState(false);
  const [watchPath, setWatchPath] = useState("");
  const [watchPattern, setWatchPattern] = useState("");
  const [watchEvent, setWatchEvent] = useState<"both" | "create" | "modify">("both");
  const [schedulePreset, setSchedulePreset] = useState("0 9 * * *");
  const [customCron, setCustomCron] = useState("*/15 * * * *");
  const [onceDateTime, setOnceDateTime] = useState(() => defaultOnceLocalValue());
  const [ledgerFor, setLedgerFor] = useState<string | null>(null);
  const [runsByRoutine, setRunsByRoutine] = useState<Record<string, RoutineRunInfo[]>>({});

  useEffect(() => {
    if (panelTab !== "autonomy") return;
    void api.getAutonomyState()
      .then((res) => {
        setAutonomyCheckBacks(res.checkBacks ?? []);
        setAutonomyWaits(res.waits ?? []);
      })
      .catch((err) => setError(readableError(err, "加载预约回查与条件监听失败")));
  }, [panelTab]);

  useOverlayLayer({
    active: true,
    priority: 30,
    containerRef: panelRef,
    initialFocusRef: closeRef,
    trapFocus: true,
    restoreFocus: true,
    fallbackRestoreSelectors: [".sidebar-routines-button", ".mobile-menu-button"],
    onEscape: onClose,
  });

  const executableModels = engine.models.filter((model) => model.executable !== false);
  const defaultRoutineModel = executableModels.some((model) => model.id === engine.defaultModel)
    ? engine.defaultModel
    : executableModels[0]?.id ?? engine.defaultModel ?? "";

  const toggleLedger = async (routineId: string) => {
    if (ledgerFor === routineId) {
      setLedgerFor(null);
      return;
    }
    setLedgerFor(routineId);
    try {
      const { runs } = await api.routineRuns(routineId);
      setRunsByRoutine((current) => ({ ...current, [routineId]: runs }));
    } catch (err) {
      setError(readableError(err, "读取运行账本失败"));
    }
  };

  return (
    <div className="routine-overlay" onClick={onClose}>
      <section
        ref={panelRef}
        className="routine-panel"
        role="dialog"
        aria-modal="true"
        aria-label="定时任务"
        onClick={(event) => event.stopPropagation()}
      >
        <header>
          <h2>定时任务与运行账本</h2>
          <button ref={closeRef} type="button" className="icon-button" onClick={onClose} aria-label="关闭定时任务">
            <X size={20} />
          </button>
        </header>
        <p>支持免公网 URL 的本机定时指令、单次定时与网页变更监控；桌面版关闭到托盘后仍在后台准点调度。</p>
        <div className="routine-subtabs" role="tablist">
          <button type="button" role="tab" aria-selected={panelTab === "routines"} className={panelTab === "routines" ? "is-active" : ""} onClick={() => setPanelTab("routines")}>
            定时与目录 ({routines.length})
          </button>
          <button type="button" role="tab" aria-selected={panelTab === "autonomy"} className={panelTab === "autonomy" ? "is-active" : ""} onClick={() => setPanelTab("autonomy")}>
            回查与监听
          </button>
        </div>
        {error && <p role="alert" className="routine-error">{error}</p>}

        {panelTab === "autonomy" ? (
          <div className="routine-list">
            {autonomyCheckBacks.length === 0 && autonomyWaits.length === 0 && <p>当前没有进行中的预约回查或条件监听。</p>}
            {autonomyCheckBacks.map((cb) => (
              <article key={cb.id} className="routine-item">
                <header>
                  <div>
                    <strong>{cb.reason}</strong>
                    <span className="routine-badge">{cb.kind === "limit_reset" ? "限流冷却续推" : "预约回查"}</span>
                  </div>
                  <div className="routine-item-actions">
                    {onOpenThread && (
                      <button type="button" onClick={() => { onOpenThread(cb.threadId); onClose(); }}>查看会话</button>
                    )}
                    <button
                      type="button"
                      className="routine-delete-button is-danger"
                      onClick={() => void api.cancelCheckBack(cb.id).then(() => {
                        setAutonomyCheckBacks((cur) => cur.filter((x) => x.id !== cb.id));
                      })}
                    >
                      取消
                    </button>
                  </div>
                </header>
                <p>预计触发：{new Date(cb.fireAt).toLocaleString("zh-CN")} · 重试 {cb.attempts}/{cb.maxAttempts}</p>
                <p className="routine-summary">{cb.prompt}</p>
              </article>
            ))}
            {autonomyWaits.map((w) => (
              <article key={w.id} className="routine-item">
                <header>
                  <div>
                    <strong>条件监听 · {w.kind}</strong>
                    <span className="routine-badge">{w.sawPositive ? "已命中一次待稳定" : "监听中"}</span>
                  </div>
                  <div className="routine-item-actions">
                    {onOpenThread && (
                      <button type="button" onClick={() => { onOpenThread(w.threadId); onClose(); }}>查看会话</button>
                    )}
                    <button
                      type="button"
                      className="routine-delete-button is-danger"
                      onClick={() => void api.cancelWait(w.id).then(() => {
                        setAutonomyWaits((cur) => cur.filter((x) => x.id !== w.id));
                      })}
                    >
                      取消
                    </button>
                  </div>
                </header>
                <p>检查间隔 {Math.max(1, Math.round(w.intervalMs / 1000))}s · 超时 {new Date(w.expiresAt).toLocaleString("zh-CN")}</p>
                <p className="routine-summary">{w.prompt}</p>
              </article>
            ))}
          </div>
        ) : (
        <>
        <div className="routine-list">
          {routines.length === 0 && <p>还没有定时任务。</p>}
          {routines.map((routine) => {
            const runs = runsByRoutine[routine.id] ?? [];
            const ledgerOpen = ledgerFor === routine.id;
            return (
              <article key={routine.id} className="routine-item">
                <header>
                  <div>
                    <strong>{routine.name}</strong>
                    <span className="routine-badge">
                      {routine.triggerType === "folder" ? "目录监听" : routine.sourceUrl ? "数据源监控" : "本机定时"}
                    </span>
                    <span className="routine-badge">
                      {routine.notifyMode === "always" ? "始终通知" : routine.notifyMode === "on_attention" ? "仅需确认通知" : routine.notifyMode === "never" ? "静默" : "仅变化通知"}
                    </span>
                    {routine.boostMode && <span className="routine-badge">⚡ Boost</span>}
                    {(routine.consecutiveFailures ?? 0) > 0 && (
                      <span className="routine-badge is-warn">退避失败 {routine.consecutiveFailures} 次</span>
                    )}
                  </div>
                  <div className="routine-item-actions">
                    <button
                      type="button"
                      disabled={busy}
                      title="立即运行一次"
                      onClick={() => {
                        setBusy(true);
                        setError("");
                        void api.runRoutineNow(routine.id)
                          .then(({ routine: updated }) => {
                            onChange(updated);
                            if (ledgerOpen) {
                              void api.routineRuns(routine.id).then(({ runs: latestRuns }) => {
                                setRunsByRoutine((current) => ({ ...current, [routine.id]: latestRuns }));
                              });
                            }
                          })
                          .catch((err) => setError(readableError(err)))
                          .finally(() => setBusy(false));
                      }}
                    >
                      <Play size={12} /> 立即运行
                    </button>
                    <button
                      type="button"
                      disabled={busy}
                      onClick={() => {
                        setBusy(true);
                        setError("");
                        void api.toggleRoutine(routine.id, !routine.enabled)
                          .then(({ routine: updated }) => onChange(updated))
                          .catch((err) => setError(readableError(err)))
                          .finally(() => setBusy(false));
                      }}
                    >
                      {routine.enabled ? "暂停" : "启用"}
                    </button>
                    <button type="button" onClick={() => void toggleLedger(routine.id)}>
                      <History size={12} /> {ledgerOpen ? "收起账本" : "运行账本"}
                    </button>
                    {routine.threadId && onOpenThread && (
                      <button type="button" onClick={() => { onOpenThread(routine.threadId!); onClose(); }}>
                        查看会话
                      </button>
                    )}
                    <button
                      type="button"
                      className="routine-delete-button is-danger"
                      disabled={busy}
                      aria-label={`删除 ${routine.name}`}
                      onClick={() => {
                        void (async () => {
                          const ok = await confirmAction({
                            title: "删除自动化任务",
                            message: `确定删除自动化任务「${routine.name}」？`,
                            detail: "删除后将立即停止定时调度或目录监听，后续不再触发。",
                            confirmLabel: "删除任务",
                            tone: "danger",
                          });
                          if (!ok) return;
                          setBusy(true);
                          setError("");
                          try {
                            await api.deleteRoutine(routine.id);
                            onDelete?.(routine.id);
                          } catch (err) {
                            setError(readableError(err));
                          } finally {
                            setBusy(false);
                          }
                        })();
                      }}
                    >
                      <Trash2 size={12} />
                    </button>
                  </div>
                </header>
                <p>
                  {routine.enabled ? statusLabels[routine.status] ?? routine.status : "已暂停"}
                  {" · "}
                  {routine.triggerType === "folder"
                    ? `监听 ${routine.watchPath || "—"}`
                    : routine.scheduleMode === "once"
                      ? `单次 ${routine.runAt ? new Date(routine.runAt).toLocaleString("zh-CN", { timeZone: routine.timezone }) : ""}`
                      : routine.cron}
                  {routine.triggerType !== "folder" ? ` · ${routine.timezone}` : routine.watchPattern ? ` · ${routine.watchPattern}` : ""}
                </p>
                {routine.lastSummary && (
                  <p className="routine-summary">最近结果：{routine.lastSummary}</p>
                )}
                {routine.error && <p className="routine-error">{routine.error}</p>}
                {routine.triggerType !== "folder" && (
                  <p>
                    下次：
                    {routine.enabled && routine.nextRunAt > 0
                      ? new Date(routine.nextRunAt).toLocaleString("zh-CN", { timeZone: routine.timezone })
                      : "—"}
                  </p>
                )}

                {ledgerOpen && (
                  <div className="routine-ledger" aria-label="运行账本">
                    {runs.length === 0 ? (
                      <p className="routine-ledger-empty">暂无运行历史记录。</p>
                    ) : (
                      <ul>
                        {runs.map((run) => (
                          <li key={run.id}>
                            <span className={`routine-run-status is-${run.status}`}>
                              {statusLabels[run.status] ?? run.status}
                            </span>
                            <time>{new Date(run.startedAt).toLocaleString("zh-CN")}</time>
                            <span className="routine-run-summary">
                              {run.error || run.summary || "—"}
                            </span>
                          </li>
                        ))}
                      </ul>
                    )}
                  </div>
                )}
              </article>
            );
          })}
        </div>

        <form
          onSubmit={(event) => {
            event.preventDefault();
            const form = event.currentTarget;
            const data = new FormData(form);
            const model = String(data.get("model") ?? "");
            if (!model) {
              setError("请先选择一个可用模型");
              return;
            }
            const isFolder = triggerMode === "folder";
            const isOnce = !isFolder && schedulePreset === "__once__";
            const runAt = isOnce ? new Date(onceDateTime).getTime() : undefined;
            if (isFolder && !watchPath.trim()) {
              setError("请填写或选择要监听的本地目录路径");
              return;
            }
            if (isOnce && (!Number.isFinite(runAt) || (runAt ?? 0) <= Date.now())) {
              setError("单次执行时间必须晚于当前时间");
              return;
            }
            const cron = isFolder ? "folder" : isOnce ? "once" : schedulePreset === "__custom__" ? customCron.trim() : schedulePreset;
            if (!isFolder && !isOnce && !cron) {
              setError("请填写有效的 Cron 表达式");
              return;
            }
            setBusy(true);
            setError("");
            void api.createRoutine({
              name: String(data.get("name")),
              triggerType: isFolder ? "folder" : "schedule",
              ...(isFolder ? { watchPath: watchPath.trim(), ...(watchPattern.trim() ? { watchPattern: watchPattern.trim() } : {}), watchEvent } : {}),
              sourceUrl: triggerMode === "source" ? String(data.get("sourceUrl") ?? "") : "",
              prompt: String(data.get("prompt")),
              cron,
              timezone: (data.get("timezone") as RoutineInfo["timezone"]) || "Asia/Shanghai",
              model,
              scheduleMode: isOnce ? "once" : "cron",
              ...(isOnce ? { runAt } : {}),
              notifyMode,
              boostMode,
            })
              .then(({ routine }) => {
                onChange(routine);
                form.reset();
                setWatchPath("");
                setWatchPattern("");
              })
              .catch((err) => setError(readableError(err)))
              .finally(() => setBusy(false));
          }}
        >
          <h3>新建任务</h3>
          <div className="routine-mode-switch" role="group" aria-label="触发方式">
            <button
              type="button"
              className={triggerMode === "local" ? "is-active" : ""}
              onClick={() => setTriggerMode("local")}
            >
              本机定时指令
            </button>
            <button
              type="button"
              className={triggerMode === "folder" ? "is-active" : ""}
              onClick={() => setTriggerMode("folder")}
            >
              文件夹监听触发
            </button>
            <button
              type="button"
              className={triggerMode === "source" ? "is-active" : ""}
              onClick={() => setTriggerMode("source")}
            >
              公网数据源监控
            </button>
          </div>
          <label>
            名称
            <input name="name" required maxLength={100} placeholder={triggerMode === "folder" ? "例如：自动归档下载发票" : "例如：每日工作摘要 / 检查构建"} />
          </label>
          {triggerMode === "folder" && (
            <>
              <label>
                监听目录路径（支持绝对路径、~/Downloads 或工作区子目录）
                <div className="routine-watch-row">
                  <input
                    value={watchPath}
                    onChange={(event) => setWatchPath(event.target.value)}
                    placeholder="例如：~/Downloads 或 invoices"
                    required
                  />
                  {window.asterDesktop?.pickDirectory && (
                    <button
                      type="button"
                      className="settings-inline-button"
                      onClick={() => void window.asterDesktop?.pickDirectory?.(watchPath || undefined).then((res) => {
                        if (!res.canceled && res.path) setWatchPath(res.path);
                      })}
                    >
                      <FolderOpen size={13} /> 选择目录
                    </button>
                  )}
                </div>
              </label>
              <div className="routine-fields">
                <label>
                  文件后缀筛选（可选）
                  <input
                    value={watchPattern}
                    onChange={(event) => setWatchPattern(event.target.value)}
                    placeholder="如：*.pdf, *.xlsx（留空全匹配）"
                  />
                </label>
                <label>
                  监听事件类型
                  <select value={watchEvent} onChange={(event) => setWatchEvent(event.target.value as "both" | "create" | "modify")}>
                    <option value="both">新增或修改</option>
                    <option value="create">仅新增文件</option>
                    <option value="modify">仅文件修改</option>
                  </select>
                </label>
              </div>
            </>
          )}
          {triggerMode === "source" && (
            <label>
              公开数据源
              <input name="sourceUrl" type="url" required placeholder="https://…（需管理员允许该来源）" />
            </label>
          )}
          <label>
            {triggerMode === "folder" ? "文件变动后要做什么" : triggerMode === "local" ? "到点后要执行的指令" : "内容变化后要做什么"}
            <textarea
              name="prompt"
              required
              maxLength={4000}
              placeholder={triggerMode === "folder"
                ? "例如：读取新增的 PDF/Excel 文件内容，按「月份/供应商」重命名并汇总记账表。"
                : triggerMode === "local"
                  ? "例如：检查当前工作区的 git status 和未完成 TODO，整理一份简报。"
                  : "概括新增内容；不要自动操作外部服务。"}
            />
          </label>
          {triggerMode !== "folder" && (
            <>
              <div className="routine-fields">
                <label>
                  日程频率
                  <select value={schedulePreset} onChange={(event) => setSchedulePreset(event.target.value)}>
                    {PRESET_CRONS.map((item) => (
                      <option key={item.value} value={item.value}>{item.label}</option>
                    ))}
                  </select>
                </label>
                <label>
                  时区
                  <select name="timezone">
                    <option value="Asia/Shanghai">Asia/Shanghai</option>
                    <option value="UTC">UTC</option>
                  </select>
                </label>
              </div>
              {schedulePreset === "__once__" && (
                <label>
                  执行日期与时间
                  <input
                    type="datetime-local"
                    value={onceDateTime}
                    onChange={(event) => setOnceDateTime(event.target.value)}
                    required
                  />
                </label>
              )}
              {schedulePreset === "__custom__" && (
                <label>
                  自定义 Cron（支持 */N、M * * * *、M */H * * *、M H * * *、M H * * D）
                  <input
                    value={customCron}
                    onChange={(event) => setCustomCron(event.target.value)}
                    placeholder="例如：30 8 * * 1-5"
                    required
                  />
                </label>
              )}
            </>
          )}
          <div className="routine-fields">
            <label>
              执行模型
              <select name="model" defaultValue={defaultRoutineModel}>
                {executableModels.length === 0 && <option value="" disabled>暂无可用模型</option>}
                {engine.models.map((model) => (
                  <option key={model.id} value={model.id} disabled={model.executable === false}>
                    {model.label}{model.executable === false ? "（未授权）" : ""}
                  </option>
                ))}
              </select>
            </label>
            <label>
              通知策略
              <select value={notifyMode} onChange={(event) => setNotifyMode(event.target.value as RoutineNotifyMode)}>
                <option value="on_change">仅结果变化时通知</option>
                <option value="always">每次完成都通知</option>
                <option value="on_attention">仅出错或需确认时通知</option>
                <option value="never">静默执行（不弹窗）</option>
              </select>
            </label>
          </div>
          <label className="routine-boost-check">
            <input type="checkbox" checked={boostMode} onChange={(event) => setBoostMode(event.target.checked)} />
            <span>启用 ⚡ Boost 无人值守推进（解除步骤与多轮限制）</span>
          </label>
          <button type="submit" disabled={busy || executableModels.length === 0}>
            {busy ? "正在保存…" : "创建并启用"}
          </button>
        </form>
        </>
        )}
      </section>
    </div>
  );
}
