import {
  Bot,
  ExternalLink,
  FilePenLine,
  FileText,
  Folder,
  Globe,
  KeyRound,
  MessageSquare,
  Monitor,
  Network,
  Plug,
  Plus,
  Send,
  ShieldCheck,
  Terminal,
  Trash2,
  X,
  type LucideIcon,
} from "lucide-react";
import { useState } from "react";
import {
  DEFAULT_GLOBAL_PERMISSIONS,
  mergePermissionProfile,
  type ApprovalGrantInfo,
  type GlobalPermissionConfig,
  type PermissionCategory,
  type PermissionLevel,
  type PermissionOverrides,
} from "../../../../packages/protocol/src/index.ts";

interface PermissionItemDef {
  key: PermissionCategory;
  label: string;
  twoWay?: boolean;
  tone: "orange" | "blue" | "amber" | "pink" | "green" | "rose" | "violet" | "teal";
  Icon: LucideIcon;
}

interface PermissionSectionDef {
  id: string;
  label: string;
  dotColor: string;
  items: PermissionItemDef[];
}

const PERMISSION_SECTIONS: readonly PermissionSectionDef[] = [
  {
    id: "local",
    label: "本机操作",
    dotColor: "#14b8a6",
    items: [
      { key: "run_command", label: "运行命令", tone: "orange", Icon: Terminal },
      { key: "read_file", label: "读文件", tone: "blue", Icon: FileText },
      { key: "list_dir", label: "列目录", tone: "amber", Icon: Folder },
      { key: "write_file", label: "写文件", tone: "pink", Icon: FilePenLine },
      { key: "computer", label: "受控浏览器与桌面操作（需人工确认）", twoWay: true, tone: "orange", Icon: Monitor },
    ],
  },
  {
    id: "network",
    label: "联网",
    dotColor: "#22c55e",
    items: [
      { key: "web", label: "访问网站", tone: "green", Icon: Globe },
    ],
  },
  {
    id: "connect",
    label: "连接与扩展",
    dotColor: "#8b5cf6",
    items: [
      { key: "connector", label: "使用外部插件（MCP / 记忆提议）", tone: "amber", Icon: Plug },
      { key: "send_out", label: "对外发送", twoWay: true, tone: "violet", Icon: Send },
      { key: "read_ai_config", label: "读其他 AI 工具的配置", twoWay: true, tone: "violet", Icon: KeyRound },
      { key: "read_messages", label: "读聊天消息", tone: "teal", Icon: MessageSquare },
      { key: "agent_delegation", label: "交给外部 Agent", tone: "teal", Icon: Bot },
    ],
  },
];

const THREE_WAY: ReadonlyArray<{ value: PermissionLevel; label: string }> = [
  { value: "never", label: "不允许" },
  { value: "ask", label: "询问" },
  { value: "always", label: "总是允许" },
];

const TWO_WAY: ReadonlyArray<{ value: PermissionLevel; label: string }> = [
  { value: "never", label: "不允许" },
  { value: "ask", label: "询问" },
];

const SCOPE_NOTES: Record<"room" | "bot" | "global", string> = {
  room: "作用于本群全部成员，未单独设置的项跟随全局默认。",
  bot: "仅作用于与该机器人的单聊，不影响群聊权限。",
  global: "所有单聊与群聊的默认权限基线，可在各群聊或机器人中单独覆盖。",
};

function cleanDomainInput(raw: string): string {
  return raw
    .trim()
    .toLowerCase()
    .replace(/^https?:\/\//, "")
    .replace(/\/.*$/, "")
    .replace(/:\d+$/, "");
}

function PermissionCategoryCard({
  item,
  currentLevel,
  overridden,
  busy,
  onSelect,
  onReset,
}: {
  item: PermissionItemDef;
  currentLevel: PermissionLevel;
  overridden: boolean;
  busy: boolean;
  onSelect: (level: PermissionLevel) => void;
  onReset: () => void;
}) {
  const options = item.twoWay ? TWO_WAY : THREE_WAY;
  const Icon = item.Icon;

  return (
    <div className="perm-item-card">
      <div className="perm-item-head">
        <span className={`perm-icon-tile perm-tone-${item.tone}`} aria-hidden="true">
          <Icon size={15} />
        </span>
        <span className="perm-item-label">{item.label}</span>
        {overridden && (
          <>
            <span className="perm-override-chip">已单独设置</span>
            <button type="button" className="perm-reset-btn" disabled={busy} onClick={onReset}>
              恢复
            </button>
          </>
        )}
      </div>
      <div className={`perm-segmented ${item.twoWay ? "is-two-way" : "is-three-way"}`} role="radiogroup" aria-label={item.label}>
        {options.map((opt) => {
          const active = currentLevel === opt.value;
          return (
            <button
              type="button"
              key={opt.value}
              role="radio"
              aria-checked={active}
              disabled={busy}
              className={`perm-seg-btn ${active ? "is-active" : ""} ${active && opt.value === "never" ? "is-danger" : ""}`}
              onClick={() => onSelect(opt.value)}
            >
              {opt.label}
            </button>
          );
        })}
      </div>
    </div>
  );
}

function NetworkAccessCard({
  allowAll,
  domains,
  allowAllOverridden,
  domainsOverridden,
  busy,
  onSetAllowAll,
  onResetAllowAll,
  onAddDomain,
  onRemoveDomain,
}: {
  allowAll: boolean;
  domains: string[];
  allowAllOverridden: boolean;
  domainsOverridden: boolean;
  busy: boolean;
  onSetAllowAll: (next: boolean) => void;
  onResetAllowAll: () => void;
  onAddDomain: (domain: string) => void;
  onRemoveDomain: (domain: string) => void;
}) {
  const [domainInput, setDomainInput] = useState("");
  const [addingDomain, setAddingDomain] = useState(false);

  const submitDomain = () => {
    const cleaned = cleanDomainInput(domainInput);
    if (!cleaned || busy) return;
    setDomainInput("");
    setAddingDomain(false);
    onAddDomain(cleaned);
  };

  return (
    <div className="perm-item-card">
      <div className="perm-item-head">
        <span className="perm-icon-tile perm-tone-green" aria-hidden="true">
          <Network size={15} />
        </span>
        <span className="perm-item-label">扩大联网范围</span>
        {allowAllOverridden && (
          <>
            <span className="perm-override-chip">已单独设置</span>
            <button type="button" className="perm-reset-btn" disabled={busy} onClick={onResetAllowAll}>
              恢复
            </button>
          </>
        )}
      </div>
      <div className="perm-segmented is-two-way" role="radiogroup" aria-label="扩大联网范围">
        <button
          type="button"
          role="radio"
          aria-checked={!allowAll}
          disabled={busy}
          className={`perm-seg-btn ${!allowAll ? "is-active" : ""}`}
          onClick={() => onSetAllowAll(false)}
        >
          关（仅允许下方网站）
        </button>
        <button
          type="button"
          role="radio"
          aria-checked={allowAll}
          disabled={busy}
          className={`perm-seg-btn ${allowAll ? "is-active" : ""}`}
          onClick={() => onSetAllowAll(true)}
        >
          开（允许全部网站）
        </button>
      </div>

      <div className="perm-domains-box">
        <div className="perm-domains-head">
          <span>允许访问的网站白名单{domainsOverridden ? "（已单独设置）" : ""}</span>
          {!addingDomain && (
            <button type="button" className="perm-add-domain-btn" disabled={busy} onClick={() => setAddingDomain(true)}>
              <Plus size={12} /> 添加网站
            </button>
          )}
        </div>
        {domains.length > 0 && (
          <div className="perm-domain-chips">
            {domains.map((domain) => (
              <span key={domain} className="perm-domain-chip">
                <span>{domain}</span>
                <button type="button" disabled={busy} aria-label={`移除域名 ${domain}`} onClick={() => onRemoveDomain(domain)}>
                  <X size={11} />
                </button>
              </span>
            ))}
          </div>
        )}
        {addingDomain && (
          <div className="perm-domain-form">
            <input
              type="text"
              value={domainInput}
              disabled={busy}
              placeholder="例如：github.com 或 docs.python.org"
              onChange={(event) => setDomainInput(event.target.value)}
              onKeyDown={(event) => {
                if (event.key === "Enter") {
                  event.preventDefault();
                  submitDomain();
                }
              }}
            />
            <button type="button" className="bot-primary-button" disabled={busy || !domainInput.trim()} onClick={submitDomain}>
              确定
            </button>
            <button type="button" className="bot-secondary-button" onClick={() => { setAddingDomain(false); setDomainInput(""); }}>
              取消
            </button>
          </div>
        )}
      </div>
    </div>
  );
}

function RememberedGrantsSection({
  grants,
  busy,
  onRevokeGrant,
}: {
  grants: ApprovalGrantInfo[];
  busy: boolean;
  onRevokeGrant?: (grantId: string) => Promise<void> | void;
}) {
  if (grants.length === 0) return null;

  return (
    <section className="perm-section">
      <h4 className="perm-section-title">
        <ShieldCheck size={14} />
        <span>已记住的授权 · {grants.length}</span>
      </h4>
      <div className="perm-grants-list">
        {grants.map((grant) => (
          <div key={grant.id} className="perm-grant-row">
            <div className="perm-grant-copy">
              <strong>{grant.tool} · {grant.value}</strong>
              <small>{grant.scopeLabel || grant.scopeKind} · 已复用 {grant.useCount} 次</small>
            </div>
            {onRevokeGrant && (
              <button type="button" className="bot-secondary-button" disabled={busy} onClick={() => void onRevokeGrant(grant.id)}>
                <Trash2 size={12} /> 撤销
              </button>
            )}
          </div>
        ))}
      </div>
    </section>
  );
}

export function PermissionsMatrix({
  scope,
  globalPermissions,
  overrides,
  grants = [],
  busy = false,
  onChangeOverride,
  onChangeGlobal,
  onRevokeGrant,
  onOpenAudit,
}: {
  scope: "room" | "bot" | "global";
  globalPermissions?: GlobalPermissionConfig;
  overrides?: PermissionOverrides;
  grants?: ApprovalGrantInfo[];
  busy?: boolean;
  onChangeOverride?: (patch: PermissionOverrides) => Promise<void> | void;
  onChangeGlobal?: (next: GlobalPermissionConfig) => Promise<void> | void;
  onRevokeGrant?: (grantId: string) => Promise<void> | void;
  onOpenAudit?: () => void;
}) {
  const baseGlobal = globalPermissions ?? DEFAULT_GLOBAL_PERMISSIONS;
  const effective = scope === "global" ? baseGlobal : mergePermissionProfile(baseGlobal, overrides);
  const allowAllOverridden = scope !== "global" && typeof overrides?.network?.allowAll === "boolean";
  const domainsOverridden = scope !== "global" && Array.isArray(overrides?.network?.domains);
  const activeGrants = grants.filter((g) => !g.revokedAt);

  const handleSetCategory = (key: PermissionCategory, level: PermissionLevel) => {
    if (busy) return;
    if (scope === "global") {
      void onChangeGlobal?.({ ...baseGlobal, [key]: level } as GlobalPermissionConfig);
      return;
    }
    void onChangeOverride?.({ [key]: baseGlobal[key] === level ? null : level });
  };

  const handleSetAllowAll = (allowAll: boolean) => {
    if (busy) return;
    if (scope === "global") {
      void onChangeGlobal?.({ ...baseGlobal, network: { ...baseGlobal.network, allowAll } });
      return;
    }
    void onChangeOverride?.({ network: { allowAll: baseGlobal.network.allowAll === allowAll ? undefined : allowAll } });
  };

  const updateDomains = (nextDomains: string[]) => {
    if (busy) return;
    if (scope === "global") {
      void onChangeGlobal?.({ ...baseGlobal, network: { ...baseGlobal.network, domains: nextDomains } });
      return;
    }
    void onChangeOverride?.({ network: { domains: nextDomains } });
  };

  return (
    <div className="perm-matrix">
      <p className="perm-matrix-note">{SCOPE_NOTES[scope]}</p>

      {PERMISSION_SECTIONS.map((section) => (
        <section key={section.id} className="perm-section">
          <h4 className="perm-section-title">
            <span className="perm-section-dot" style={{ background: section.dotColor }} />
            <span>{section.label}</span>
          </h4>

          <div className="perm-items">
            {section.items.map((item) => (
              <PermissionCategoryCard
                key={item.key}
                item={item}
                currentLevel={effective[item.key]}
                overridden={scope !== "global" && overrides?.[item.key] !== undefined && overrides?.[item.key] !== null}
                busy={busy}
                onSelect={(level) => handleSetCategory(item.key, level)}
                onReset={() => { if (!busy && scope !== "global") void onChangeOverride?.({ [item.key]: null }); }}
              />
            ))}

            {section.id === "network" && (
              <NetworkAccessCard
                allowAll={effective.network.allowAll}
                domains={effective.network.domains}
                allowAllOverridden={allowAllOverridden}
                domainsOverridden={domainsOverridden}
                busy={busy}
                onSetAllowAll={handleSetAllowAll}
                onResetAllowAll={() => { if (!busy) void onChangeOverride?.({ network: null }); }}
                onAddDomain={(domain) => updateDomains([...new Set([...effective.network.domains, domain])])}
                onRemoveDomain={(domain) => updateDomains(effective.network.domains.filter((d) => d !== domain))}
              />
            )}
          </div>
        </section>
      ))}

      <RememberedGrantsSection grants={activeGrants} busy={busy} onRevokeGrant={onRevokeGrant} />

      {onOpenAudit && (
        <div className="perm-audit-footer">
          <button type="button" className="settings-inline-button" onClick={onOpenAudit}>
            <ExternalLink size={13} /> 查看完整授权记录
          </button>
        </div>
      )}
    </div>
  );
}
