import { useId, type ReactNode } from "react";
import type { LucideIcon } from "lucide-react";

export type SettingsTone = "teal" | "blue" | "violet" | "amber" | "green" | "rose" | "slate";

export function SettingsLead({ children }: { children: ReactNode }) {
  return <p className="settings-page-lead">{children}</p>;
}

export function SettingsGroup({
  label,
  actions,
  footnote,
  anchor,
  children,
}: {
  label?: string;
  actions?: ReactNode;
  footnote?: ReactNode;
  anchor?: string;
  children: ReactNode;
}) {
  const labelId = useId();
  return (
    <section
      className="settings-group"
      data-settings-anchor={anchor}
      aria-labelledby={label ? labelId : undefined}
    >
      {(label || actions) && (
        <div className="settings-group-head">
          {label && <h3 id={labelId}>{label}</h3>}
          {actions && <div className="settings-group-actions">{actions}</div>}
        </div>
      )}
      {children}
      {footnote && <p className="settings-group-footnote">{footnote}</p>}
    </section>
  );
}

export function SettingsRows({ children }: { children: ReactNode }) {
  return <div className="settings-group-rows">{children}</div>;
}

export function SettingRow({
  icon: Icon,
  tone = "teal",
  title,
  subtitle,
  children,
  message,
}: {
  icon?: LucideIcon;
  tone?: SettingsTone;
  title: string;
  subtitle?: ReactNode;
  children?: ReactNode;
  message?: ReactNode;
}) {
  const titleId = useId();
  return (
    <div className="settings-row" role="group" aria-labelledby={titleId}>
      <div className="settings-row-main">
        {Icon && (
          <span className={`settings-icon-tile tone-${tone}`} aria-hidden="true">
            <Icon size={15} />
          </span>
        )}
        <div className="settings-row-copy">
          <div id={titleId} className="settings-row-title">{title}</div>
          {subtitle && <div className="settings-row-subtitle">{subtitle}</div>}
        </div>
        {children !== undefined && <div className="settings-row-control">{children}</div>}
      </div>
      {message && <div className="settings-row-message">{message}</div>}
    </div>
  );
}

export function SettingsSwitch({
  checked,
  disabled,
  label,
  onChange,
}: {
  checked: boolean;
  disabled?: boolean;
  label: string;
  onChange: (next: boolean) => void;
}) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={checked}
      aria-label={label}
      disabled={disabled}
      className={`settings-switch ${checked ? "is-on" : ""}`}
      onClick={() => onChange(!checked)}
    >
      <span />
    </button>
  );
}
