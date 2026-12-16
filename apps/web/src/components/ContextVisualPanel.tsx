import {
  Brain,
  Code2,
  Download,
  FileText,
  FolderOpen,
  Image as ImageIcon,
  MessageSquare,
  SlidersHorizontal,
  Sparkles,
  Terminal,
  Wrench,
} from "lucide-react";
import { useState } from "react";
import {
  formatCompactTokens,
  formatPctLabel,
  type ContextCategoryId,
  type ContextVisualSnapshot,
  type TimelineBarMode,
} from "../shared/contextAnalytics";

function CategoryIcon({ id, size = 13 }: { id: ContextCategoryId | string; size?: number }) {
  switch (id) {
    case "thinking": return <Brain size={size} />;
    case "files": return <FileText size={size} />;
    case "images": return <ImageIcon size={size} />;
    case "shell": return <Terminal size={size} />;
    case "code": return <Code2 size={size} />;
    case "messages": return <MessageSquare size={size} />;
    case "tool_catalog": return <Wrench size={size} />;
    case "skills": return <Sparkles size={size} />;
    case "rules": return <FolderOpen size={size} />;
    case "mcp": return <Code2 size={size} />;
    default: return <SlidersHorizontal size={size} />;
  }
}

export function ContextVisualPanel({
  snapshot,
  showRaw,
  onToggleRaw,
  onExport,
  canExport,
}: {
  snapshot: ContextVisualSnapshot;
  showRaw: boolean;
  onToggleRaw: () => void;
  onExport: () => void;
  canExport: boolean;
}) {
  const [barMode, setBarMode] = useState<TimelineBarMode>("added");

  // 顶部环形进度条 SVG 参数
  const ringRadius = 7;
  const ringCircumference = 2 * Math.PI * ringRadius;
  const ringDashOffset = ringCircumference * (1 - Math.min(1, snapshot.usagePct / 100));

  const barValues = snapshot.timeline.map((bar) =>
    barMode === "total" ? bar.totalTokens : barMode === "cache" ? bar.cachedTokens : bar.addedTokens,
  );
  const maxBarValue = Math.max(1, ...barValues);
  const visibleBars = snapshot.timeline.slice(-60);
  const visibleValues = barValues.slice(-60);
  const firstBar = visibleBars[0];
  const lastBar = visibleBars[visibleBars.length - 1];
  const maxSessionTokens = Math.max(1, ...snapshot.sessionItems.map((i) => i.tokens));
  const maxSetupTokens = Math.max(1, ...snapshot.setupItems.map((i) => i.tokens));

  return (
    <div className="ctx-vis-root" aria-label="可视化上下文分布">
      {/* 顶部总览：环 + 百分比 + 窗口占比 + Cache hit + Raw / 导出 */}
      <div className="ctx-vis-topbar">
        <div className="ctx-vis-headline">
          <svg className="ctx-vis-ring" width="18" height="18" viewBox="0 0 18 18" aria-hidden="true">
            <circle cx="9" cy="9" r={ringRadius} fill="none" stroke="var(--border)" strokeWidth="2.2" />
            <circle
              cx="9"
              cy="9"
              r={ringRadius}
              fill="none"
              stroke={snapshot.usagePct >= 75 ? "var(--amber, #d97706)" : "var(--text)"}
              strokeWidth="2.2"
              strokeLinecap="round"
              strokeDasharray={ringCircumference}
              strokeDashoffset={ringDashOffset}
              transform="rotate(-90 9 9)"
            />
          </svg>
          <strong>{snapshot.usagePct}%</strong>
          <span className="ctx-vis-sep">·</span>
          <span>{formatCompactTokens(snapshot.usedTokens)} / {formatCompactTokens(snapshot.contextWindow)}</span>
          {snapshot.cacheHitRate !== undefined && (
            <>
              <span className="ctx-vis-sep">·</span>
              <span className="ctx-vis-cache">Cache hit {snapshot.cacheHitRate.toFixed(2)}%</span>
            </>
          )}
        </div>
        <div className="ctx-vis-actions">
          <button
            type="button"
            className={`ctx-vis-raw-btn ${showRaw ? "is-active" : ""}`}
            onClick={onToggleRaw}
          >
            Raw
          </button>
          <button
            type="button"
            className="ctx-vis-icon-btn"
            onClick={onExport}
            disabled={!canExport}
            aria-label="导出上下文 JSON"
            title="导出会话与上下文数据"
          >
            <Download size={14} />
          </button>
        </div>
      </div>

      {/* 顶部彩色分段进度条 + 压缩阈值刻度 */}
      <div className="ctx-vis-meter" role="progressbar" aria-valuenow={snapshot.usagePct} aria-valuemin={0} aria-valuemax={100}>
        <div className="ctx-vis-meter-segments">
          {snapshot.categories.map((cat) => {
            const widthPct = snapshot.contextWindow > 0 ? Math.min(100, (cat.tokens / snapshot.contextWindow) * 100) : 0;
            if (widthPct <= 0) return null;
            return (
              <span
                key={cat.id}
                className="ctx-vis-meter-seg"
                style={{ width: `${Math.max(0.4, widthPct)}%`, background: cat.color }}
                title={`${cat.label}: ${formatCompactTokens(cat.tokens)} (${formatPctLabel(cat.pct)})`}
              />
            );
          })}
        </div>
        <span
          className="ctx-vis-threshold-tick"
          style={{ left: `${snapshot.compactionThresholdPct}%` }}
          title={`主动压缩阈值 (${snapshot.compactionThresholdPct}%)`}
        />
      </div>

      {/* Used context Treemap 比例方块图 */}
      <section className="ctx-vis-section">
        <div className="ctx-vis-section-head">
          <span>Used context</span>
          <small>{snapshot.isApiAnchored ? "API 实测总量校准" : "等待 API 上报（本地估算）"}</small>
        </div>
        {snapshot.categories.length > 0 ? (
          <div className="ctx-vis-treemap">
            {snapshot.categories.map((cat) => {
              const flexGrow = Math.max(4, Math.round(cat.pct * 10));
              const compact = cat.pct < 10;
              return (
                <div
                  key={cat.id}
                  className={`ctx-vis-tile ${compact ? "is-compact" : ""}`}
                  style={{ flex: `${flexGrow} 1 ${compact ? "46px" : "88px"}`, background: cat.tint }}
                  title={`${cat.label} · ${formatCompactTokens(cat.tokens)} (${formatPctLabel(cat.pct)})`}
                >
                  <div className="ctx-vis-tile-head">
                    <span style={{ color: cat.color }}><CategoryIcon id={cat.id} size={13} /></span>
                    {!compact && <span>{cat.label}</span>}
                  </div>
                  <div className="ctx-vis-tile-foot">
                    <strong>{formatPctLabel(cat.pct)}</strong>
                    {!compact && <small>{formatCompactTokens(cat.tokens)}</small>}
                  </div>
                </div>
              );
            })}
          </div>
        ) : (
          <p className="ctx-vis-empty">发送消息后将按类别展示上下文分布方块图。</p>
        )}
      </section>

      {/* Added over time 逐轮柱状图 */}
      <section className="ctx-vis-section">
        <div className="ctx-vis-section-head">
          <span>Added over time</span>
          <div className="ctx-vis-mode-tabs" role="tablist" aria-label="柱状图模式">
            {(["added", "total", "cache"] as const).map((mode) => (
              <button
                key={mode}
                type="button"
                role="tab"
                aria-selected={barMode === mode}
                className={barMode === mode ? "is-active" : ""}
                onClick={() => setBarMode(mode)}
              >
                {mode === "added" ? "Added" : mode === "total" ? "Total" : "Cache"}
              </button>
            ))}
          </div>
        </div>
        <div className="ctx-vis-chart-box">
          {visibleBars.length > 0 ? (
            <div className="ctx-vis-bars" role="img" aria-label="逐轮上下文变化柱状图">
              {visibleBars.map((bar, idx) => {
                const value = visibleValues[idx] ?? 0;
                const heightPct = Math.max(8, Math.round((value / maxBarValue) * 100));
                const tip = `#${bar.index} · +${formatCompactTokens(bar.addedTokens)} · Total ${formatCompactTokens(bar.totalTokens)}${bar.cachedTokens > 0 ? ` · Cache ${formatCompactTokens(bar.cachedTokens)}` : ""}`;
                return (
                  <div key={bar.turnId || bar.index} className="ctx-vis-bar-col" title={tip}>
                    <div
                      className="ctx-vis-bar"
                      style={{
                        height: `${heightPct}%`,
                        background: barMode === "cache" ? "#2d9555" : bar.color,
                      }}
                    />
                  </div>
                );
              })}
            </div>
          ) : (
            <p className="ctx-vis-empty">暂无多轮对话趋势数据。</p>
          )}
          {visibleBars.length > 0 && (
            <div className="ctx-vis-chart-axis">
              <span>#{firstBar?.index ?? 1} · {formatCompactTokens(firstBar?.addedTokens ?? 0)}</span>
              <span>peak +{formatCompactTokens(snapshot.peakAddedTokens)}</span>
              <span>#{lastBar?.index ?? visibleBars.length} · {formatCompactTokens(lastBar?.totalTokens ?? 0)}</span>
            </div>
          )}
        </div>
      </section>

      {/* Session 分项列表 */}
      <section className="ctx-vis-section">
        <div className="ctx-vis-section-head">
          <span>Session</span>
          <span>{formatCompactTokens(snapshot.sessionTotalTokens)}</span>
        </div>
        <div className="ctx-vis-list">
          {snapshot.sessionItems.map((item) => (
            <div key={item.id} className="ctx-vis-row">
              <div className="ctx-vis-row-label">
                <span style={{ color: item.color }}><CategoryIcon id={item.id} size={13} /></span>
                <span>{item.label}</span>
              </div>
              <div className="ctx-vis-row-right">
                {item.meta && <small className="ctx-vis-row-meta">{item.meta}</small>}
                <div className="ctx-vis-mini-track">
                  <div
                    className="ctx-vis-mini-fill"
                    style={{
                      width: `${item.tokens > 0 ? Math.max(3, Math.round((item.tokens / maxSessionTokens) * 100)) : 0}%`,
                      background: item.color,
                    }}
                  />
                </div>
                <strong className="ctx-vis-row-tok">{formatCompactTokens(item.tokens)}</strong>
                <span className="ctx-vis-row-pct">{formatPctLabel(item.pct)}</span>
              </div>
            </div>
          ))}
        </div>
      </section>

      {/* Setup & rules 分项列表 */}
      <section className="ctx-vis-section">
        <div className="ctx-vis-section-head">
          <span>Setup &amp; rules</span>
          <span>{formatCompactTokens(snapshot.setupTotalTokens)}</span>
        </div>
        <div className="ctx-vis-list">
          {snapshot.setupItems.map((item) => (
            <div key={item.id} className="ctx-vis-row">
              <div className="ctx-vis-row-label">
                <span style={{ color: item.color }}><CategoryIcon id={item.id} size={13} /></span>
                <span>{item.label}</span>
              </div>
              <div className="ctx-vis-row-right">
                <div className="ctx-vis-mini-track">
                  <div
                    className="ctx-vis-mini-fill"
                    style={{
                      width: `${item.tokens > 0 ? Math.max(3, Math.round((item.tokens / maxSetupTokens) * 100)) : 0}%`,
                      background: item.color,
                    }}
                  />
                </div>
                <strong className="ctx-vis-row-tok">{formatCompactTokens(item.tokens)}</strong>
                <span className="ctx-vis-row-pct">{formatPctLabel(item.pct)}</span>
              </div>
            </div>
          ))}
        </div>
      </section>
    </div>
  );
}
