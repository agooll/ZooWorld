import { Download, LoaderCircle, Minimize2, RefreshCw, ScanText, X } from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import { parseAcpModelId, parsePiModelId } from "../../../../packages/protocol/src/index.ts";
import { api, readableError } from "../shared/api";
import { buildContextVisualSnapshot, buildRoomBotContextSummaries, formatCompactTokens } from "../shared/contextAnalytics";
import { useOverlayLayer } from "../hooks/useOverlayLayer";
import type { BotInfo, EngineInfo, MessageInfo, RoomInfo, ThreadCompactionInfo, ThreadContext, ThreadInfo, TurnInfo, UsageInfo } from "../shared/types";
import { ContextVisualPanel } from "./ContextVisualPanel";
import { displayModelLabel } from "./uiLayout";

const number = (value?: number) => value === undefined ? "未上报" : value.toLocaleString("zh-CN");
const date = (value?: number) => value === undefined ? "—" : new Date(value).toLocaleString("zh-CN", { hour12: false });
const money = (value?: number) => value === undefined ? "未上报" : `US$${value.toFixed(value > 0 && value < 0.01 ? 6 : 2)}`;

function sumUsage(turns: TurnInfo[], field: keyof UsageInfo): number | undefined {
  const values = turns.flatMap((turn) => typeof turn.usage?.[field] === "number" ? [turn.usage[field]!] : []);
  return values.length ? values.reduce((sum, value) => sum + value, 0) : undefined;
}

function formatProviderLabel(provider?: string, modelId?: string): string {
  if (provider === "opencode-go") return "OpenCode Go";
  if (provider === "opencode") return "OpenCode Zen";
  if (provider && !provider.startsWith("pi:") && !provider.startsWith("acp:")) return provider;
  if (modelId && parsePiModelId(modelId)) return "API 接口";
  const acpRef = modelId ? parseAcpModelId(modelId) : undefined;
  if (acpRef) return `ACP · ${acpRef.engineId}`;
  return "—";
}

function buildContextFields(params: {
  thread?: ThreadInfo;
  engine: EngineInfo;
  turns: TurnInfo[];
  currentMessages: MessageInfo[];
  unavailable: boolean;
}): [string, string][] {
  const { thread, engine, turns, currentMessages, unavailable } = params;
  const model = engine.models.find((item) => item.id === thread?.model);
  const provider = model?.provider ?? thread?.model.split("/")[0];
  const cachedRead = sumUsage(turns, "cachedReadTokens");
  const cachedWrite = sumUsage(turns, "cachedWriteTokens");
  const reasoning = sumUsage(turns, "reasoningTokens");
  const userCount = currentMessages.filter((message) => message.role === "user").length;
  const assistantCount = currentMessages.filter((message) => message.role === "assistant").length;
  return [
    ["会话", thread?.title ?? "未选择会话"],
    ["消息数", unavailable ? "—" : number(currentMessages.length)],
    ["提供商", formatProviderLabel(provider, thread?.model)],
    ["模型", thread?.model ? (model?.label.replace(/^.*? · /, "") ?? displayModelLabel(thread.model, engine.models)) : "—"],
    ["上下文上限", model?.contextWindow ? number(model.contextWindow) : "未提供"],
    ["累计词元", number(sumUsage(turns, "totalTokens"))],
    ["累计输入词元", number(sumUsage(turns, "inputTokens"))],
    ["累计输出词元", number(sumUsage(turns, "outputTokens"))],
    ["推理词元", number(reasoning)],
    ["缓存词元（读 / 写）", `读 ${number(cachedRead)} · 写 ${number(cachedWrite)}`],
    ["用户消息", unavailable ? "—" : number(userCount)],
    ["助手消息", unavailable ? "—" : number(assistantCount)],
    ["累计成本", money(sumUsage(turns, "costUsd"))],
    ["创建时间", date(thread?.createdAt)],
    ["最后活动", date(thread?.updatedAt)],
  ];
}

function ContextMessageRow({ message }: { message: MessageInfo }) {
  return (
    <details className="context-message">
      <summary>
        <span className={`context-role role-${message.role}`}>{message.role}</span>
        <span className="context-message-id" title={message.id}>{message.id}</span>
        <time>{new Date(message.createdAt).toLocaleTimeString("zh-CN", { hour: "2-digit", minute: "2-digit" })}</time>
        <span className="context-chevron">⌄</span>
      </summary>
      <div className="context-message-body">
        <small>{date(message.createdAt)}{message.streaming ? " · 正在生成" : ""}</small>
        {message.text && <pre>{message.text}</pre>}
        {message.thought && <details><summary>思考内容</summary><pre>{message.thought}</pre></details>}
        {message.tools.length > 0 && <details><summary>工具记录 · {message.tools.length}</summary><pre>{JSON.stringify(message.tools, null, 2)}</pre></details>}
        {!message.text && !message.thought && !message.tools.length && <p>暂无内容</p>}
      </div>
    </details>
  );
}

function ContextUsageNote({
  loading,
  reportedTurns,
  totalTurns,
  latestUsage,
}: {
  loading: boolean;
  reportedTurns: number;
  totalTurns: number;
  latestUsage?: UsageInfo;
}) {
  return (
    <section className="context-usage-note" aria-label="用量说明">
      <span className="context-note-dot" />
      <div>
        <strong>{loading ? "正在同步用量…" : `已上报用量 ${reportedTurns} / ${totalTurns} 轮`}</strong>
        <p>累计值仅汇总已上报字段；缺失数据不计为零。引擎未上报当前上下文占用与缓存写入，这里不会用累计词元或字符数推算比例。</p>
        {latestUsage && (
          <p>
            最近有用量记录的一轮：输入 {number(latestUsage.inputTokens)} · 输出 {number(latestUsage.outputTokens)}
            {latestUsage.cachedReadTokens !== undefined ? ` · 缓存读取 ${number(latestUsage.cachedReadTokens)}` : ""}
          </p>
        )}
      </div>
    </section>
  );
}

function ContextMessagesSection({
  thread,
  loading,
  error,
  unavailable,
  historyLoading,
  historyError,
  currentMessages,
  onExport,
}: {
  thread?: ThreadInfo;
  loading: boolean;
  error: string;
  unavailable: boolean;
  historyLoading: boolean;
  historyError: string | null;
  currentMessages: MessageInfo[];
  onExport: () => void;
}) {
  let content = <p className="context-empty">发送第一条消息后，在这里查看会话明细。</p>;
  if (historyLoading) {
    content = <p className="context-empty"><LoaderCircle size={16} className="spin" />正在载入消息…</p>;
  } else if (historyError) {
    content = <p className="context-error">{historyError}</p>;
  } else if (currentMessages.length > 0) {
    content = <div className="context-message-list">{currentMessages.map((message) => <ContextMessageRow key={message.id} message={message} />)}</div>;
  }

  return (
    <section className="context-messages" aria-label="原始消息">
      <div className="context-section-heading">
        <h2>原始消息 <span>{unavailable ? "—" : currentMessages.length}</span></h2>
        <button type="button" className="context-export" onClick={onExport} disabled={!thread || loading || Boolean(error) || unavailable}>
          <Download size={14} />导出会话
        </button>
      </div>
      <p className="context-caption">Zoo World 保存的消息，可展开查看内容与工具记录。</p>
      {content}
    </section>
  );
}

export function ContextPanelBody({ thread, engine, messages, activeTurn, historyLoading, historyError, bots = [], room }: {
  thread?: ThreadInfo;
  engine: EngineInfo;
  messages: MessageInfo[];
  activeTurn: TurnInfo | null;
  historyLoading: boolean;
  historyError: string | null;
  bots?: BotInfo[];
  room?: RoomInfo;
}) {
  const [data, setData] = useState<ThreadContext | null>(null);
  const [compactions, setCompactions] = useState<ThreadCompactionInfo[]>([]);
  const [compacting, setCompacting] = useState(false);
  const [compactNotice, setCompactNotice] = useState("");
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [revision, setRevision] = useState(0);
  const [showRaw, setShowRaw] = useState(false);
  const [selectedBotId, setSelectedBotId] = useState<string>("all");

  useEffect(() => {
    setSelectedBotId("all");
  }, [thread?.id]);

  useEffect(() => {
    let cancelled = false;
    if (!thread) { setData(null); setCompactions([]); setLoading(false); return; }
    setLoading(true);
    setError("");
    void Promise.all([
      api.threadContext(thread.id),
      api.listCompactions(thread.id).catch(() => ({ compactions: [] })),
    ]).then(([value, compRes]) => {
      if (!cancelled) {
        setData(value);
        setCompactions(compRes.compactions ?? []);
      }
    })
      .catch((reason) => { if (!cancelled) setError(readableError(reason)); })
      .finally(() => { if (!cancelled) setLoading(false); });
    return () => { cancelled = true; };
  }, [thread?.id, thread?.updatedAt, activeTurn, revision]);

  const turns = data?.thread?.id === thread?.id ? [...data?.turns ?? []] : [];
  if (activeTurn && activeTurn.threadId === thread?.id) {
    const index = turns.findIndex((turn) => turn.id === activeTurn.id);
    if (index >= 0) turns[index] = activeTurn;
    else turns.push(activeTurn);
  }
  const currentMessages = messages.filter((message) => message.threadId === thread?.id);
  const botSummaries = useMemo(
    () => (thread?.kind === "room" || room)
      ? buildRoomBotContextSummaries({
          turns,
          messages: currentMessages,
          bots,
          room,
          engineModels: engine.models,
          defaultModel: thread?.model ?? engine.defaultModel,
        })
      : [],
    [thread?.kind, thread?.model, room, turns, currentMessages, bots, engine.models, engine.defaultModel],
  );
  const selectedBotSummary = selectedBotId !== "all"
    ? botSummaries.find((item) => item.botId === selectedBotId)
    : undefined;
  const scopedTurns = selectedBotSummary ? turns.filter((t) => t.botId === selectedBotSummary.botId) : turns;
  const scopedTurnIds = useMemo(() => new Set(scopedTurns.map((t) => t.id)), [scopedTurns]);
  const scopedMessages = selectedBotSummary
    ? currentMessages.filter((m) => m.botId === selectedBotSummary.botId || (m.turnId ? scopedTurnIds.has(m.turnId) : m.role === "user"))
    : currentMessages;

  const latestUsage = [...scopedTurns].reverse().find((turn) => turn.usage && Object.values(turn.usage).some((value) => typeof value === "number"))?.usage;
  const unavailable = historyLoading || Boolean(historyError);
  const reportedTurns = scopedTurns.filter((turn) => turn.usage && Object.values(turn.usage).some((value) => typeof value === "number")).length;
  const effectiveThreadForFields = selectedBotSummary && thread
    ? { ...thread, model: selectedBotSummary.modelId || thread.model }
    : thread;
  const fields = buildContextFields({ thread: effectiveThreadForFields, engine, turns: scopedTurns, currentMessages: scopedMessages, unavailable });
  const modelMeta = engine.models.find((item) => item.id === effectiveThreadForFields?.model);
  const contextWindow = selectedBotSummary?.contextWindow ?? modelMeta?.contextWindow ?? 128_000;
  const visualSnapshot = useMemo(
    () => selectedBotSummary?.snapshot ?? buildContextVisualSnapshot({ turns: scopedTurns, messages: scopedMessages, contextWindow }),
    [selectedBotSummary, scopedTurns, scopedMessages, contextWindow],
  );
  const highPressureBot = botSummaries.find((item) => item.isNearLimit);

  const exportThread = () => {
    if (!thread || loading || error || unavailable) return;
    const blob = new Blob([JSON.stringify({ exportedAt: new Date().toISOString(), thread, messages: currentMessages, turns,
      usageNote: "仅包含 Zoo World 保存的会话消息及已上报用量，不等同于模型完整上下文。" }, null, 2)], { type: "application/json" });
    const url = URL.createObjectURL(blob);
    const link = document.createElement("a");
    link.href = url;
    link.download = `zooworld-session-${thread.id}.json`;
    link.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  };

  return (
    <div className="context-scroll">
      <div className="context-eyebrow">
        CONTEXT ANALYTICS <span>上下文分析</span>
        <button type="button" className="context-refresh-inline" onClick={() => setRevision((value) => value + 1)} disabled={loading || !thread} aria-label="刷新上下文" title="刷新统计">
          <RefreshCw size={12} className={loading ? "spin" : ""} /> 刷新
        </button>
      </div>
      {error && <p className="context-error" role="alert">统计加载失败：{error}<button onClick={() => setRevision((value) => value + 1)}>重试</button></p>}
      {botSummaries.length > 0 && (
        <div className="ctx-bot-strip" role="tablist" aria-label="按群成员切换上下文视角">
          <button
            type="button"
            role="tab"
            aria-selected={!selectedBotSummary}
            className={`ctx-bot-pill ${!selectedBotSummary ? "is-active" : ""}`}
            onClick={() => setSelectedBotId("all")}
          >
            全部成员
          </button>
          {botSummaries.map((item) => (
            <button
              key={item.botId}
              type="button"
              role="tab"
              aria-selected={selectedBotSummary?.botId === item.botId}
              className={`ctx-bot-pill ${selectedBotSummary?.botId === item.botId ? "is-active" : ""} ${item.isNearLimit ? "is-warn" : ""}`}
              onClick={() => setSelectedBotId(item.botId)}
              title={`${item.botName} · ${item.modelLabel} · 上限 ${formatCompactTokens(item.contextWindow)}`}
            >
              <span>@{item.botName}</span>
              <small>{formatCompactTokens(item.contextWindow)} · {item.snapshot.usagePct}%</small>
            </button>
          ))}
        </div>
      )}
      {highPressureBot && !selectedBotSummary && (
        <div className="ctx-bot-alert" role="status">
          <span>
            @{highPressureBot.botName}（上限 {formatCompactTokens(highPressureBot.contextWindow)}）已用 {highPressureBot.snapshot.usagePct}%，临近自动压缩阈值；触发时仅重置该成员自身上下文，不影响其他成员。
          </span>
          <button type="button" onClick={() => setSelectedBotId(highPressureBot.botId)}>查看该成员</button>
        </div>
      )}
      <ContextVisualPanel
        snapshot={visualSnapshot}
        showRaw={showRaw}
        onToggleRaw={() => setShowRaw((prev) => !prev)}
        onExport={exportThread}
        canExport={Boolean(thread) && !loading && !error && !unavailable}
      />
      {showRaw && (
        <dl className="context-grid">{fields.map(([label, value]) => <div key={label}><dt>{label}</dt><dd title={value}>{error && /累计/.test(label) ? "加载失败" : value}</dd></div>)}</dl>
      )}
      {thread && (() => {
        const modelMeta = engine.models.find((item) => item.id === thread.model);
        const contextWindow = modelMeta?.contextWindow ?? 128_000;
        const reportedIn = latestUsage?.inputTokens ?? 0;
        const pct = Math.min(100, Math.round((reportedIn / Math.max(1, contextWindow)) * 100));
        return (
          <section className="context-compaction-box" aria-label="上下文占用与压缩">
            <div className="context-compaction-head">
              <strong>{reportedIn > 0 ? `最近轮输入占比 ${pct}%（${number(reportedIn)} / ${number(contextWindow)}）` : "上下文健康度与压缩"}</strong>
              <button
                type="button"
                className="settings-inline-button"
                disabled={compacting}
                onClick={() => {
                  setCompacting(true);
                  setCompactNotice("");
                  void api.compactThread(thread.id)
                    .then((res) => {
                      setCompactNotice(res.ok ? "已完成结构化压缩整理" : (res.error ?? "当前暂无需压缩"));
                      setRevision((v) => v + 1);
                    })
                    .catch((err) => setCompactNotice(readableError(err)))
                    .finally(() => setCompacting(false));
                }}
              >
                {compacting ? <LoaderCircle size={12} className="spin" /> : <Minimize2 size={12} />} 压缩上下文 (/compact)
              </button>
            </div>
            {reportedIn > 0 && (
              <div className="context-usage-bar" role="progressbar" aria-valuenow={pct} aria-valuemin={0} aria-valuemax={100}>
                <div className={`context-usage-fill ${pct >= 75 ? "is-high" : ""}`} style={{ width: `${pct}%` }} />
              </div>
            )}
            {typeof thread.estimateScale === "number" && Math.abs(thread.estimateScale - 1) >= 0.05 && (
              <p className="context-caption">已根据实测词元自动校准估算系数：{thread.estimateScale.toFixed(2)}×</p>
            )}
            {compactNotice && <p className="context-caption">{compactNotice}</p>}
            {compactions.length > 0 && (
              <details className="context-compaction-history">
                <summary>最近压缩记录 · {compactions.length}</summary>
                <ul>
                  {compactions.slice(0, 5).map((item) => (
                    <li key={item.id}>
                      <span>
                        {date(item.createdAt)} · {item.trigger}
                        {typeof item.tokensBefore === "number" ? ` · ${item.tokensBefore} → ${item.tokensAfter ?? "?"}` : ""}
                      </span>
                      <p>{item.summary.slice(0, 120)}{item.summary.length > 120 ? "…" : ""}</p>
                    </li>
                  ))}
                </ul>
              </details>
            )}
          </section>
        );
      })()}
      <ContextUsageNote loading={loading} reportedTurns={reportedTurns} totalTurns={scopedTurns.length} latestUsage={latestUsage} />
      <ContextMessagesSection
        thread={thread}
        loading={loading}
        error={error}
        unavailable={unavailable}
        historyLoading={historyLoading}
        historyError={historyError}
        currentMessages={scopedMessages}
        onExport={exportThread}
      />
      <footer className="context-footer">{thread?.id && <span title={thread.id}>会话 ID · {thread.id}</span>}</footer>
    </div>
  );
}

export function ContextPanel(props: {
  thread?: ThreadInfo;
  engine: EngineInfo;
  messages: MessageInfo[];
  activeTurn: TurnInfo | null;
  historyLoading: boolean;
  historyError: string | null;
  bots?: BotInfo[];
  room?: RoomInfo;
  onClose: () => void;
}) {
  const panelRef = useRef<HTMLElement>(null);
  const closeRef = useRef<HTMLButtonElement>(null);
  useOverlayLayer({
    active: true,
    priority: 10,
    containerRef: panelRef,
    initialFocusRef: closeRef,
    trapFocus: false,
    restoreFocus: true,
    onEscape: props.onClose,
  });
  return (
    <aside ref={panelRef} className="context-panel" id="context-panel" aria-label="会话上下文">
      <header className="context-header">
        <div className="context-tab"><ScanText size={16} /><span>上下文</span></div>
        <div className="context-header-actions">
          <button type="button" className="icon-button" ref={closeRef} onClick={props.onClose} aria-label="关闭上下文" title="关闭上下文"><X size={17} /></button>
        </div>
      </header>
      <ContextPanelBody {...props} />
    </aside>
  );
}
