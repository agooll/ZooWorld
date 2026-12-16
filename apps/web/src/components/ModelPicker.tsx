import { Check, ChevronDown, Cpu, KeyRound, LoaderCircle, RefreshCw, RotateCcw, Search, Sparkles, TriangleAlert } from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import type { EffortOption, EngineUsageInfo, ModelOption, UnavailableModelGroup } from "../shared/types";
import { normalizeLegacyModelId } from "../../../../packages/protocol/src/index.ts";
import { isPiModelId } from "./settingsModel";
import { EffortPicker } from "./EffortPicker";
import { displayModelLabel, formatModelCodeTag } from "./uiLayout";

/** 2A：一次点击的作用域。仅影响写入意图，不新增持久化字段。 */
export type ModelScope = "thread" | "bot";

interface ModelPickerProps {
  models: ModelOption[];
  compact?: boolean;
  value: string;
  disabled?: boolean;
  /** 选择模型；scope 决定只写本会话覆盖，还是同时改机器人默认。 */
  onChange: (model: string, scope: ModelScope) => Promise<void>;
  /** 执行端默认模型：在列表中打「默认」标。 */
  defaultModel?: string;
  /** 当前不可用的模型来源：不列模型，只给原因与设置引导。 */
  unavailableGroups?: UnavailableModelGroup[];
  /** 本会话是否已有自己的覆盖；为 true 时顶部出现「恢复跟随」。 */
  overridden?: boolean;
  /** 「恢复跟随 <机器人> 默认（<模型>）」的完整文案。 */
  followLabel?: string;
  onFollow?: () => Promise<void>;
  /** 机器人名与其默认模型的完整标签（「提供方 · 模型名」）。 */
  botName?: string;
  botModelLabel?: string;
  /** 当前机器人默认模型 id，用于判断「使用 …」行是否已在跟随。 */
  botModel?: string;
  onOpenProviders?: () => void;
  onOpenApiKeys?: () => void;
  /** 当前选中模型不可用时的原因；显示在触发器与列表顶部。 */
  unavailableReason?: string;
  /** 引擎用量：弹层打开时由上层读取；undefined 表示尚未读取。 */
  usage?: EngineUsageInfo | null;
  usageLoading?: boolean;
  usageError?: string;
  onLoadUsage?: () => void;
  /** 推理档位：与顶栏同一份线程状态。 */
  effortOptions?: EffortOption[];
  effortValue?: string;
  effortCurrent?: string;
  effortLoading?: boolean;
  effortNote?: string;
  effortError?: string;
  onEffortChange?: (effort: string | null) => Promise<void>;
  onEffortRetry?: () => void;
}

interface ModelGroup {
  id: string;
  label: string;
  sourceKind: "acp" | "api_key";
  models: ModelOption[];
}

const FALLBACK_GROUP = "其他";

function groupModels(models: ModelOption[]): ModelGroup[] {
  const groups = new Map<string, ModelGroup>();
  for (const model of models) {
    const id = model.groupId?.trim() || model.provider?.trim() || FALLBACK_GROUP;
    const name = model.groupLabel?.trim() || model.provider?.trim() || FALLBACK_GROUP;
    const label = model.engine === "acp" && !model.acpEngineId ? `OpenCode · ${name}` : name;
    const current = groups.get(id);
    if (current) current.models.push(model);
    else groups.set(id, { id, label, sourceKind: model.sourceKind ?? "acp", models: [model] });
  }
  return [...groups.values()].sort((left, right) => {
    if (left.sourceKind !== right.sourceKind) return left.sourceKind === "api_key" ? -1 : 1;
    return left.label.localeCompare(right.label);
  });
}

/** 同名模型跨组出现时，副标题用来源短名消歧（对齐 OpenMausBot 的 route 小字）。 */
function repeatedLabels(models: ModelOption[]): Set<string> {
  const seen = new Set<string>();
  const repeated = new Set<string>();
  for (const model of models) {
    if (seen.has(model.label)) repeated.add(model.label);
    else seen.add(model.label);
  }
  return repeated;
}

function formatTokens(value: number): string {
  if (value >= 1_000_000) return `${(value / 1_000_000).toFixed(1)}M`;
  if (value >= 1_000) return `${(value / 1_000).toFixed(1)}k`;
  return String(value);
}

/** 真实用量说明：有配额窗口就展示真实窗口，没有就明说只能看本机统计。 */
function usageLine(info: EngineUsageInfo | null | undefined, groupId: string): string | null {
  if (info === undefined) return "正在读取用量…";
  if (info === null) return "暂时没有用量数据。";
  const group = info.groups.find((item) => item.groupId === groupId);
  if (!group) return "本引擎尚未产生用量记录；重置时间暂无（未接入官方配额查询）。";
  if (group.quotaWindows && group.quotaWindows.length > 0) {
    const window = group.quotaWindows[0]!;
    return `${window.label}已用 ${window.usedPercent}%${window.resetsAt ? ` · ${new Date(window.resetsAt).toLocaleString()} 重置` : ""}`;
  }
  const parts = [`近 ${info.windowDays} 天 ${group.turns} 次`];
  if (group.totalTokens > 0) parts.push(`${formatTokens(group.totalTokens)} tokens`);
  if (group.lastUsedAt) parts.push(`最近 ${new Date(group.lastUsedAt).toLocaleString()}`);
  return `${parts.join(" · ")}（${group.quotaNote}） · 重置时间暂无（未接入官方配额查询）`;
}

export function ModelPicker({
  models, value, compact = false, disabled, onChange, defaultModel, unavailableGroups = [],
  overridden, followLabel, onFollow, botName, botModelLabel, botModel,
  onOpenProviders, onOpenApiKeys, unavailableReason, usage, usageLoading, usageError, onLoadUsage,
  effortOptions = [], effortValue, effortCurrent, effortLoading, effortNote, effortError,
  onEffortChange, onEffortRetry,
}: ModelPickerProps) {
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const [busy, setBusy] = useState<string | null>(null);
  const [following, setFollowing] = useState(false);
  const [scope, setScope] = useState<ModelScope>("thread");
  const [activeTab, setActiveTab] = useState<string>("");
  const rootRef = useRef<HTMLDivElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const searchRef = useRef<HTMLInputElement>(null);

  const selectable = useMemo(() => models.filter((model) => model.executable !== false), [models]);
  const selected = models.find((model) => model.id === value)
    ?? models.find((model) => model.id === normalizeLegacyModelId(value));
  const selectedUnavailable = Boolean(unavailableReason) || (selected ? selected.executable === false : false);
  const repeated = useMemo(() => repeatedLabels(selectable), [selectable]);
  const groups = useMemo(() => groupModels(selectable), [selectable]);
  const normalizedQuery = query.trim().toLowerCase();
  const activeGroup = groups.find((group) => group.id === activeTab) ?? groups[0];
  const visibleGroups = useMemo(() => {
    const filtered = selectable.filter((model) =>
      `${model.label} ${model.id} ${model.provider} ${model.groupLabel ?? ""}`.toLowerCase().includes(normalizedQuery),
    );
    const all = groupModels(filtered);
    if (normalizedQuery || !activeGroup) return all;
    return all.filter((group) => group.id === activeGroup.id);
  }, [selectable, normalizedQuery, activeGroup]);
  const followingBotModel = Boolean(botModel) && normalizeLegacyModelId(botModel!) === normalizeLegacyModelId(value) && !overridden;

  useEffect(() => {
    if (!open) return;
    const onPointerDown = (event: PointerEvent) => {
      if (!rootRef.current?.contains(event.target as Node)) setOpen(false);
    };
    // 捕获阶段先处理 Escape：只关模型选择器并把焦点还给触发按钮，
    // 父级运行配置靠 defaultPrevented 判断，不依赖同类监听器的注册顺序。
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      event.preventDefault();
      event.stopPropagation();
      setOpen(false);
      requestAnimationFrame(() => triggerRef.current?.focus());
    };
    document.addEventListener("pointerdown", onPointerDown);
    document.addEventListener("keydown", onKeyDown, true);
    return () => {
      document.removeEventListener("pointerdown", onPointerDown);
      document.removeEventListener("keydown", onKeyDown, true);
    };
  }, [open]);

  useEffect(() => {
    if (!open) return;
    setQuery("");
    // 每次打开都从「仅此对话」开始，避免把一次全局改动留在下一次点击上。
    setScope("thread");
    const currentGroup = models.find((model) => model.id === value)?.groupId
      ?? models.find((model) => model.id === normalizeLegacyModelId(value))?.groupId
      ?? "";
    setActiveTab(currentGroup);
    onLoadUsage?.();
    requestAnimationFrame(() => searchRef.current?.focus());
  }, [open]);

  const choose = async (model: ModelOption) => {
    if (disabled || busy || following) return;
    if (model.id === value && scope === "thread") {
      setOpen(false);
      return;
    }
    setBusy(model.id);
    try {
      await onChange(model.id, scope);
      setOpen(false);
    } catch {
      // 错误由上层以轻量提示展示，选择器保留以便重试。
    } finally {
      setBusy(null);
    }
  };

  const follow = async () => {
    if (disabled || !onFollow || busy || following) return;
    setFollowing(true);
    try {
      await onFollow();
      setOpen(false);
    } catch {
      // 失败时保持打开，方便重试。
    } finally {
      setFollowing(false);
    }
  };

  const selectedLabel = selected?.label || (value ? displayModelLabel(value, models) : "选择模型");
  const selectedSource = selected?.groupLabel || selected?.provider;
  const hasFollowRow = Boolean(onFollow && followLabel);

  return (
    <div className={`model-picker${compact ? " is-compact" : ""}`} ref={rootRef}>
      <button
        ref={triggerRef}
        type="button"
        className="model-trigger"
        aria-label={`选择模型，当前为 ${selectedLabel}`}
        aria-haspopup="dialog"
        aria-expanded={open}
        title={selectedUnavailable ? `${selectedLabel}（不可用：${unavailableReason || "本机未就绪"}）` : (value ? formatModelCodeTag(value) : "选择模型")}
        disabled={disabled}
        onClick={() => setOpen((current) => !current)}
      >
        <Sparkles size={15} />
        <span className="model-trigger-copy">
          <span className="model-trigger-label">{selectedLabel}</span>
          {!compact && selectedSource && <span className="model-trigger-meta">{selectedSource}</span>}
          {effortOptions.length > 0 && <span className="model-trigger-meta" title="点击模型按钮调整推理档位">{effortValue || effortCurrent || "默认"}</span>}
          {!compact && overridden && <span className="model-trigger-meta">本会话覆盖</span>}
          {selectedUnavailable && <span className="model-trigger-meta model-meta-unready">不可用</span>}
          {!compact && selected?.free && <span className="model-trigger-meta">免费</span>}
        </span>
        <ChevronDown className={open ? "is-rotated" : ""} size={15} />
      </button>

      {open && (
        <div className="model-popover" role="dialog" aria-label="选择模型">
          {hasFollowRow && (
            <button
              type="button"
              className={`model-follow-row ${followingBotModel ? "is-following" : ""}`}
              disabled={following}
              onClick={() => void follow()}
              title={followLabel}
            >
              {following ? <LoaderCircle className="spin" size={15} /> : followingBotModel ? <Check size={15} /> : <RotateCcw size={15} />}
              <span className="model-follow-copy">
                <span className="model-follow-title">
                  使用 {botName || "机器人"} 的模型{botModelLabel ? ` · ${botModelLabel}` : ""}
                </span>
                <span className="model-follow-hint">
                  {followingBotModel ? "当前已跟随机器人默认" : "点击回到机器人默认，并清除本会话覆盖"}
                </span>
              </span>
            </button>
          )}

          <div className="model-scope" role="group" aria-label="模型作用域">
            <button
              type="button"
              className={`model-scope-option ${scope === "thread" ? "is-active" : ""}`}
              aria-pressed={scope === "thread"}
              onClick={() => setScope("thread")}
            >
              仅此对话
            </button>
            <button
              type="button"
              className={`model-scope-option ${scope === "bot" ? "is-active" : ""}`}
              aria-pressed={scope === "bot"}
              onClick={() => setScope("bot")}
            >
              对话 + 机器人默认
            </button>
          </div>
          <p className="model-scope-hint">
            {scope === "thread"
              ? "只改这个对话；其他会话和机器人默认不变。"
              : `同时把 ${botName || "机器人"} 的默认模型改成所选模型；跟随中的会话一起变，已覆盖的会话不变。`}
          </p>

          <div className="model-tabs" role="tablist" aria-label="模型引擎">
            {groups.map((group) => (
              <button
                type="button"
                role="tab"
                key={group.id}
                aria-selected={!normalizedQuery && group.id === activeGroup?.id}
                className={`model-tab ${!normalizedQuery && group.id === activeGroup?.id ? "is-active" : ""}`}
                onClick={() => {
                  setActiveTab(group.id);
                  setQuery("");
                }}
                title={group.label}
              >
                {group.sourceKind === "api_key" ? <KeyRound size={13} /> : <Cpu size={13} />}
                <span>{group.label}</span>
                <span className="model-tab-count">{group.models.length}</span>
              </button>
            ))}
          </div>

          {activeGroup && (
            <div className="model-usage" role="status">
              <span className="model-usage-engine">{activeGroup.label}</span>
              <span className="model-usage-text">{usageLoading ? "正在读取用量…" : usageError ? `读取用量失败：${usageError}` : usageLine(usage, activeGroup.id)}</span>
              {onLoadUsage && (
                <button type="button" className="model-usage-refresh" title="重新读取用量" aria-label="重新读取用量" disabled={usageLoading} onClick={onLoadUsage}>
                  <RefreshCw size={12} />
                </button>
              )}
            </div>
          )}

          <div className="model-search">
            <Search size={16} />
            <input
              ref={searchRef}
              value={query}
              onChange={(event) => setQuery(event.target.value)}
              onKeyDown={(event) => { if (event.key === "Enter") event.preventDefault(); }}
              placeholder="搜索模型或提供方…"
              aria-label="搜索模型"
            />
            <span className="model-count">{selectable.length}</span>
          </div>

          {onEffortChange && (
            <div className="model-effort-row">
              <span className="model-effort-label">推理档位</span>
              <EffortPicker
                options={effortOptions}
                value={effortValue}
                current={effortCurrent}
                loading={effortLoading}
                note={effortNote}
                error={effortError}
                disabled={busy !== null || following}
                onRetry={onEffortRetry}
                onChange={onEffortChange}
              />
            </div>
          )}

          {selectedUnavailable && (
            <div className="engine-banner engine-banner-api" role="status">
              <TriangleAlert size={15} />
              <span>{unavailableReason || "当前模型本机未就绪，请切换模型或前往设置完成授权。"}</span>
              {onOpenProviders && (
                <button type="button" className="settings-inline-button" onClick={onOpenProviders}>前往设置</button>
              )}
            </div>
          )}

          <div className="model-options">
            {visibleGroups.map((group) => (
              <div className="model-group" key={group.id}>
                <div className="model-group-label">{group.label}</div>
                {group.models.map((model) => (
                  <button
                    type="button"
                    className={`model-option ${model.id === value ? "is-selected" : ""}`}
                    key={model.id}
                    onClick={() => void choose(model)}
                    disabled={busy !== null || following}
                    aria-pressed={model.id === value}
                    title={formatModelCodeTag(model.id)}
                  >
                    <span className="model-option-main">
                      <span className="model-option-title">
                        <span>{model.label}</span>
                        {model.id === defaultModel && <span className="model-tag model-tag-acp">默认</span>}
                        {botModel && normalizeLegacyModelId(model.id) === normalizeLegacyModelId(botModel) && (
                          <span className="model-tag">机器人默认</span>
                        )}
                      </span>
                      {repeated.has(model.label) && (
                        <span className="model-option-provider">{model.provider}</span>
                      )}
                    </span>
                    <span className="model-option-state">
                      {busy === model.id ? (
                        <LoaderCircle className="spin" size={16} />
                      ) : model.id === value ? (
                        <Check size={16} />
                      ) : null}
                    </span>
                  </button>
                ))}
              </div>
            ))}

            {visibleGroups.length === 0 && (
              <div className="model-empty">
                <Search size={20} />
                <span>{selectable.length === 0 ? "当前没有可用模型" : "未找到匹配模型"}</span>
              </div>
            )}

            {unavailableGroups.length > 0 && (
              <div className="model-group model-group-unavailable">
                <div className="model-group-label">不可用</div>
                {unavailableGroups.map((group) => (
                  <div className="engine-banner engine-banner-api" key={group.id} role="status">
                    <TriangleAlert size={15} />
                    <span><strong>{group.label}</strong>：{group.reason}</span>
                    {group.action === "open_settings" && onOpenProviders && (
                      <button type="button" className="settings-inline-button" onClick={onOpenProviders}>前往设置</button>
                    )}
                  </div>
                ))}
              </div>
            )}
          </div>

          <div className="model-popover-footer">
            {onOpenProviders && (
              <button type="button" className="model-footer-button" onClick={onOpenProviders}>
                <Cpu size={13} /> 模型提供方与账户
              </button>
            )}
            {onOpenApiKeys && (
              <button type="button" className="model-footer-button" onClick={onOpenApiKeys}>
                <KeyRound size={13} /> 添加 API 密钥
              </button>
            )}
          </div>
        </div>
      )}
    </div>
  );
}

export function isDirectModel(modelId: string): boolean {
  return isPiModelId(modelId);
}
