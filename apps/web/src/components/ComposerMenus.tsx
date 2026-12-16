import {
  BookOpen,
  Check,
  ChevronDown,
  Compass,
  FileText,
  LoaderCircle,
  Mic,
  MicOff,
  Paperclip,
  Play,
  Plus,
  Terminal,
  Zap,
} from "lucide-react";
import { useEffect, useId, useRef, useState } from "react";
import type { TurnMode } from "../shared/types";

function usePopoverDismiss(open: boolean, onClose: () => void, rootRef: React.RefObject<HTMLDivElement | null>, triggerRef: React.RefObject<HTMLButtonElement | null>) {
  useEffect(() => {
    if (!open) return;
    const onPointerDown = (event: PointerEvent) => {
      if (!rootRef.current?.contains(event.target as Node)) onClose();
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.stopPropagation();
        onClose();
        requestAnimationFrame(() => triggerRef.current?.focus());
      }
    };
    document.addEventListener("pointerdown", onPointerDown);
    document.addEventListener("keydown", onKeyDown);
    return () => {
      document.removeEventListener("pointerdown", onPointerDown);
      document.removeEventListener("keydown", onKeyDown);
    };
  }, [open, onClose, rootRef, triggerRef]);
}

export function ComposerModeMenu({
  mode,
  turbo,
  boost,
  disabled,
  planModeDisabled,
  planModeDisabledReason,
  onModeChange,
  onTurboChange,
  onBoostChange,
}: {
  mode: TurnMode;
  turbo: boolean;
  boost: boolean;
  disabled?: boolean;
  planModeDisabled?: boolean;
  planModeDisabledReason?: string;
  onModeChange: (mode: TurnMode) => void;
  onTurboChange?: (enabled: boolean) => void;
  onBoostChange?: (enabled: boolean) => void;
}) {
  const [open, setOpen] = useState(false);
  const rootRef = useRef<HTMLDivElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const menuId = useId();
  usePopoverDismiss(open, () => setOpen(false), rootRef, triggerRef);

  const modeLabel = mode === "plan" ? "仅规划" : mode === "learn" ? "学习" : "执行";
  const ModeIcon = mode === "plan" ? Compass : mode === "learn" ? BookOpen : Play;
  const activeEnhancements = [turbo ? "Turbo" : "", boost ? "Boost" : ""].filter(Boolean);
  const triggerToneClass = mode === "learn"
    ? "is-learn is-active"
    : mode === "plan"
      ? "is-plan is-active"
      : activeEnhancements.length > 0
        ? "is-enhanced"
        : "";
  const fullLabel = activeEnhancements.length > 0 ? `${modeLabel} · ${activeEnhancements.join(" · ")}` : modeLabel;

  return (
    <div className="composer-menu-wrap composer-mode-menu" ref={rootRef}>
      <button
        ref={triggerRef}
        type="button"
        className={`composer-mode-trigger ${triggerToneClass} ${open ? "is-open" : ""}`}
        aria-haspopup="menu"
        aria-expanded={open}
        aria-controls={open ? menuId : undefined}
        aria-label={`执行模式与增强，当前为 ${fullLabel}`}
        title={`执行模式：${fullLabel}（点击切换模式、Turbo 或 Boost）`}
        onClick={() => setOpen((prev) => !prev)}
      >
        <ModeIcon size={13} />
        <span className="composer-mode-trigger-label">{modeLabel}</span>
        {activeEnhancements.length > 0 && (
          <span className="composer-mode-badge">
            <Zap size={10} />
            <span>{activeEnhancements.join("·")}</span>
          </span>
        )}
        <ChevronDown size={13} className={open ? "is-rotated" : ""} />
      </button>

      {open && (
        <div className="composer-popover composer-mode-popover" id={menuId} role="menu" aria-label="执行模式与运行增强">
          <div className="composer-popover-section-title">执行模式</div>
          <button
            type="button"
            role="menuitemradio"
            aria-checked={mode === "execute"}
            className={`composer-popover-item ${mode === "execute" ? "is-selected" : ""}`}
            onClick={() => {
              onModeChange("execute");
              setOpen(false);
            }}
          >
            <span className="composer-popover-icon"><Play size={14} /></span>
            <span className="composer-popover-copy">
              <strong>执行</strong>
              <small>正常读写文件与命令审批</small>
            </span>
            {mode === "execute" && <Check size={14} className="composer-popover-check" />}
          </button>
          <button
            type="button"
            role="menuitemradio"
            aria-checked={mode === "plan"}
            disabled={planModeDisabled}
            className={`composer-popover-item ${mode === "plan" ? "is-selected" : ""}`}
            title={planModeDisabled ? planModeDisabledReason : undefined}
            onClick={() => {
              onModeChange("plan");
              setOpen(false);
            }}
          >
            <span className="composer-popover-icon"><Compass size={14} /></span>
            <span className="composer-popover-copy">
              <strong>仅规划</strong>
              <small>{planModeDisabled ? (planModeDisabledReason || "当前模型不支持") : "只读探路并输出方案，不改文件"}</small>
            </span>
            {mode === "plan" && <Check size={14} className="composer-popover-check" />}
          </button>
          <button
            type="button"
            role="menuitemradio"
            aria-checked={mode === "learn"}
            className={`composer-popover-item is-learn ${mode === "learn" ? "is-selected" : ""}`}
            onClick={() => {
              onTurboChange?.(false);
              onModeChange("learn");
              setOpen(false);
            }}
          >
            <span className="composer-popover-icon"><BookOpen size={14} /></span>
            <span className="composer-popover-copy">
              <strong>学习</strong>
              <small>提炼并沉淀可复用经验到长期记忆</small>
            </span>
            {mode === "learn" && <Check size={14} className="composer-popover-check" />}
          </button>

          {(onTurboChange || onBoostChange) && (
            <>
              <div className="composer-popover-divider" role="separator" />
              <div className="composer-popover-section-title">运行增强</div>
              {onTurboChange && (
                <button
                  type="button"
                  role="menuitemcheckbox"
                  aria-checked={turbo}
                  disabled={disabled}
                  className={`composer-popover-item ${turbo ? "is-selected" : ""}`}
                  onClick={() => onTurboChange(!turbo)}
                >
                  <span className="composer-popover-icon"><Zap size={14} /></span>
                  <span className="composer-popover-copy">
                    <strong>Turbo</strong>
                    <small>自动放行读取、搜索与单文件编辑</small>
                  </span>
                  <span className={`composer-popover-switch ${turbo ? "is-on" : ""}`} aria-hidden="true" />
                </button>
              )}
              {onBoostChange && (
                <button
                  type="button"
                  role="menuitemcheckbox"
                  aria-checked={boost}
                  disabled={disabled}
                  className={`composer-popover-item ${boost ? "is-selected" : ""}`}
                  onClick={() => onBoostChange(!boost)}
                >
                  <span className="composer-popover-icon"><Zap size={14} /></span>
                  <span className="composer-popover-copy">
                    <strong>Boost</strong>
                    <small>自主长程推进，自动回查与进度驱动</small>
                  </span>
                  <span className={`composer-popover-switch ${boost ? "is-on" : ""}`} aria-hidden="true" />
                </button>
              )}
            </>
          )}
        </div>
      )}
    </div>
  );
}

export function ComposerPlusMenu({
  hasBench,
  onOpenBench,
  onPickFiles,
  uploading,
  attachmentsDisabled,
  attachmentsDisabledReason,
  voiceEnabled,
  voiceSupported,
  voiceListening,
  voiceError,
  voiceLang,
  onToggleVoice,
  onInsertSlash,
  disabled,
}: {
  hasBench: boolean;
  onOpenBench: () => void;
  onPickFiles: () => void;
  uploading: boolean;
  attachmentsDisabled: boolean;
  attachmentsDisabledReason: string;
  voiceEnabled: boolean;
  voiceSupported: boolean;
  voiceListening: boolean;
  voiceError?: string | null;
  voiceLang: string;
  onToggleVoice: () => void;
  onInsertSlash: () => void;
  disabled?: boolean;
}) {
  const [open, setOpen] = useState(false);
  const rootRef = useRef<HTMLDivElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const menuId = useId();
  usePopoverDismiss(open, () => setOpen(false), rootRef, triggerRef);

  return (
    <div className="composer-menu-wrap composer-plus-menu" ref={rootRef}>
      <button
        ref={triggerRef}
        type="button"
        className={`icon-button composer-plus-trigger ${open ? "is-open" : ""}`}
        aria-haspopup="menu"
        aria-expanded={open}
        aria-controls={open ? menuId : undefined}
        aria-label="添加附件或更多输入工具"
        title="上传附件、工作台、语音输入与快捷命令"
        disabled={disabled && !open}
        onClick={() => setOpen((prev) => !prev)}
      >
        {uploading ? <LoaderCircle className="spin" size={16} /> : <Plus size={16} />}
      </button>

      {open && (
        <div className="composer-popover composer-plus-popover" id={menuId} role="menu" aria-label="输入工具">
          <button
            type="button"
            role="menuitem"
            className="composer-popover-item"
            disabled={disabled || uploading || attachmentsDisabled}
            onClick={() => {
              setOpen(false);
              onPickFiles();
            }}
          >
            <span className="composer-popover-icon"><Paperclip size={14} /></span>
            <span className="composer-popover-copy">
              <strong>上传图片或文档</strong>
              <small>{attachmentsDisabled ? attachmentsDisabledReason : "也可直接粘贴或拖拽到输入框"}</small>
            </span>
          </button>

          {hasBench && (
            <button
              type="button"
              role="menuitem"
              className="composer-popover-item"
              onClick={() => {
                setOpen(false);
                onOpenBench();
              }}
            >
              <span className="composer-popover-icon"><FileText size={14} /></span>
              <span className="composer-popover-copy">
                <strong>工作台 · 文件与知识库</strong>
                <small>打开文档审阅、提取与插入面板</small>
              </span>
            </button>
          )}

          {voiceEnabled && (
            <button
              type="button"
              role="menuitem"
              className={`composer-popover-item ${voiceListening ? "is-selected" : ""}`}
              disabled={disabled || !voiceSupported}
              onClick={() => {
                setOpen(false);
                onToggleVoice();
              }}
            >
              <span className="composer-popover-icon">{voiceListening ? <MicOff size={14} /> : <Mic size={14} />}</span>
              <span className="composer-popover-copy">
                <strong>{voiceListening ? "停止语音听写" : "语音听写输入"}</strong>
                <small>
                  {!voiceSupported
                    ? "当前环境暂不支持内置语音听写"
                    : voiceError
                      ? voiceError
                      : `实时听写（${voiceLang}）`}
                </small>
              </span>
            </button>
          )}

          <button
            type="button"
            role="menuitem"
            className="composer-popover-item"
            disabled={disabled}
            onClick={() => {
              setOpen(false);
              onInsertSlash();
            }}
          >
            <span className="composer-popover-icon"><Terminal size={14} /></span>
            <span className="composer-popover-copy">
              <strong>快捷斜杠命令</strong>
              <small>输入 / 呼出切换模式、压缩上下文等指令</small>
            </span>
          </button>
        </div>
      )}
    </div>
  );
}
