import { Check, ChevronDown } from "lucide-react";
import { useEffect, useId, useLayoutEffect, useRef, useState, type KeyboardEvent as ReactKeyboardEvent, type ReactNode } from "react";

export interface SelectMenuOption {
  value: string;
  label: string;
  /** 次要说明（例如模型名、未就绪原因），不参与选择值。 */
  hint?: string;
  disabled?: boolean;
}

interface SelectMenuProps {
  ariaLabel: string;
  value: string;
  options: SelectMenuOption[];
  disabled?: boolean;
  title?: string;
  className?: string;
  /** 触发器左侧图标，保持与现有工具栏一致。 */
  icon?: ReactNode;
  /** 触发器内的文本类名，便于按场景控制宽度。 */
  triggerClassName?: string;
  onChange: (value: string) => void | Promise<void>;
}

/**
 * 自绘选择器：原生 <option> 弹层在 Electron/Windows 上不受控，用户看到白底浅字。
 * 这里用自绘 listbox 保证深色背景、亮色文字、蓝色选中，并提供完整键盘与焦点恢复。
 */
export function SelectMenu({
  ariaLabel,
  value,
  options,
  disabled,
  title,
  className,
  icon,
  triggerClassName,
  onChange,
}: SelectMenuProps) {
  const [open, setOpen] = useState(false);
  const [activeIndex, setActiveIndex] = useState(-1);
  const rootRef = useRef<HTMLDivElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const listId = useId();
  const selectedIndex = options.findIndex((option) => option.value === value);
  const selected = selectedIndex >= 0 ? options[selectedIndex] : undefined;
  const enabledIndexes = options.flatMap((option, index) => (option.disabled ? [] : [index]));

  const close = (restoreFocus: boolean) => {
    setOpen(false);
    if (restoreFocus) requestAnimationFrame(() => triggerRef.current?.focus());
  };

  const openWith = (index: number) => {
    if (disabled) return;
    setActiveIndex(index);
    setOpen(true);
  };

  useLayoutEffect(() => {
    if (!open) return;
    const target = listRef.current;
    target?.focus();
    const active = target?.querySelector<HTMLElement>(`[data-index="${activeIndex}"]`);
    active?.scrollIntoView({ block: "nearest" });
  }, [open, activeIndex]);

  useEffect(() => {
    if (!open) return;
    const onPointerDown = (event: PointerEvent) => {
      if (!rootRef.current?.contains(event.target as Node)) close(false);
    };
    document.addEventListener("pointerdown", onPointerDown);
    return () => document.removeEventListener("pointerdown", onPointerDown);
  }, [open]);

  const move = (direction: 1 | -1) => {
    if (enabledIndexes.length === 0) return;
    const position = enabledIndexes.indexOf(activeIndex);
    const next = position < 0
      ? (direction > 0 ? 0 : enabledIndexes.length - 1)
      : (position + direction + enabledIndexes.length) % enabledIndexes.length;
    setActiveIndex(enabledIndexes[next]!);
  };

  const choose = (index: number) => {
    const option = options[index];
    if (disabled || !option || option.disabled) return;
    close(true);
    if (option.value !== value) void Promise.resolve(onChange(option.value)).catch(() => {});
  };

  const onListKeyDown = (event: ReactKeyboardEvent) => {
    if (event.key === "ArrowDown") {
      event.preventDefault();
      move(1);
    } else if (event.key === "ArrowUp") {
      event.preventDefault();
      move(-1);
    } else if (event.key === "Home") {
      event.preventDefault();
      if (enabledIndexes.length > 0) setActiveIndex(enabledIndexes[0]!);
    } else if (event.key === "End") {
      event.preventDefault();
      if (enabledIndexes.length > 0) setActiveIndex(enabledIndexes[enabledIndexes.length - 1]!);
    } else if (event.key === "Enter" || event.key === " ") {
      event.preventDefault();
      if (activeIndex >= 0) choose(activeIndex);
    } else if (event.key === "Escape") {
      event.preventDefault();
      close(true);
    } else if (event.key === "Tab") {
      close(false);
    }
  };

  return (
    <div className={`select-menu ${className ?? ""}`} ref={rootRef}>
      <button
        ref={triggerRef}
        type="button"
        className={`select-menu-trigger ${triggerClassName ?? ""}`}
        aria-label={`${ariaLabel}，当前为 ${selected?.label ?? "未选择"}`}
        aria-haspopup="listbox"
        aria-expanded={open}
        aria-controls={open ? listId : undefined}
        title={title ?? selected?.label ?? ariaLabel}
        disabled={disabled}
        onClick={() => {
          if (open) close(false);
          else openWith(selectedIndex >= 0 ? selectedIndex : (enabledIndexes[0] ?? -1));
        }}
        onKeyDown={(event) => {
          if (open) return;
          if (event.key === "ArrowDown" || event.key === "Enter" || event.key === " ") {
            event.preventDefault();
            openWith(selectedIndex >= 0 ? selectedIndex : (enabledIndexes[0] ?? -1));
            requestAnimationFrame(() => listRef.current?.focus());
          } else if (event.key === "ArrowUp") {
            event.preventDefault();
            openWith(selectedIndex >= 0 ? selectedIndex : (enabledIndexes[enabledIndexes.length - 1] ?? -1));
            requestAnimationFrame(() => listRef.current?.focus());
          }
        }}
      >
        {icon}
        <span className="select-menu-value">{selected?.label ?? "请选择"}</span>
        {selected?.hint && <span className="select-menu-hint">{selected.hint}</span>}
        <ChevronDown className={open ? "is-rotated" : ""} size={14} />
      </button>
      {open && (
        <div
          className="select-menu-popover"
          id={listId}
          role="listbox"
          aria-label={ariaLabel}
          tabIndex={-1}
          ref={listRef}
          onKeyDown={onListKeyDown}
        >
          {options.map((option, index) => (
            <button
              type="button"
              role="option"
              aria-selected={option.value === value}
              className={`select-menu-option ${option.value === value ? "is-selected" : ""} ${index === activeIndex ? "is-active" : ""}`}
              key={`${option.value}:${index}`}
              data-index={index}
              disabled={option.disabled}
              title={option.hint ? `${option.label} · ${option.hint}` : option.label}
              onPointerEnter={() => !option.disabled && setActiveIndex(index)}
              onClick={() => choose(index)}
            >
              <span className="select-menu-option-main">
                <span className="select-menu-option-label">{option.label}</span>
                {option.hint && <span className="select-menu-option-hint">{option.hint}</span>}
              </span>
              {option.value === value && <Check size={15} />}
            </button>
          ))}
        </div>
      )}
    </div>
  );
}
