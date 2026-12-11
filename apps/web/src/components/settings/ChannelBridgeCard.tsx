import { Copy, Mail, Send, ShieldCheck, Trash2 } from "lucide-react";
import { EMAIL_PROVIDER_PRESETS } from "../../../../../packages/protocol/src/index.ts";
import type { ChannelBridgeInfo, ChannelKind } from "../../shared/types";

const KIND_LABELS: Record<ChannelKind, string> = {
  telegram: "Telegram",
  feishu: "飞书",
  dingtalk: "钉钉",
  wecom: "企业微信",
  email: "邮箱",
};

function secretChipsForChannel(channel: ChannelBridgeInfo): Array<{ label: string; ok: boolean }> {
  const s = channel.secretConfigured;
  if (channel.kind === "telegram") {
    return [
      { label: `Bot Token：${s.botToken ? "已配置" : "未配置"}`, ok: s.botToken },
      { label: `Webhook Secret：${s.webhookSecret ? "已配置" : "未配置"}`, ok: s.webhookSecret },
    ];
  }
  if (channel.kind === "feishu") {
    return [
      { label: `App ID：${channel.appId || "未配置"}`, ok: Boolean(channel.appId) },
      { label: `App Secret：${s.appSecret ? "已配置" : "未配置"}`, ok: s.appSecret },
      { label: `Verification Token：${s.verificationToken ? "已配置" : "未配置"}`, ok: s.verificationToken },
    ];
  }
  if (channel.kind === "dingtalk") {
    return [
      { label: `AppSecret：${s.appSecret ? "已配置" : "未配置"}`, ok: s.appSecret },
      { label: `群 Webhook：${s.robotWebhookUrl ? "已配置" : "未配（仅会话内回复）"}`, ok: Boolean(s.robotWebhookUrl) },
    ];
  }
  if (channel.kind === "wecom") {
    return [
      { label: `CorpID：${channel.appId || "未配置"}`, ok: Boolean(channel.appId) },
      { label: `Token：${s.verificationToken ? "已配置" : "未配置"}`, ok: s.verificationToken },
      { label: `AESKey：${s.encodingAesKey ? "已配置" : "未配置"}`, ok: Boolean(s.encodingAesKey) },
      { label: `App Secret：${s.appSecret ? "已配置" : "未配置"}`, ok: s.appSecret },
    ];
  }
  return [
    { label: `邮箱：${channel.emailConfig?.emailAddress || "未配置"}`, ok: Boolean(channel.emailConfig?.emailAddress) },
    { label: `授权码：${s.emailPassword ? "已配置" : "未配置"}`, ok: Boolean(s.emailPassword) },
    { label: channel.emailConfig?.autoReply ? "自动 SMTP 回复：开启" : "仅收信总结（不外发）", ok: Boolean(channel.emailConfig?.autoReply) },
  ];
}

export function ChannelBridgeCard({
  channel,
  origin,
  busy,
  copiedId,
  onCopy,
  onTest,
  onEdit,
  onToggle,
  onDelete,
}: {
  channel: ChannelBridgeInfo;
  origin: string;
  busy: boolean;
  copiedId: string;
  onCopy: (c: ChannelBridgeInfo) => void;
  onTest: (c: ChannelBridgeInfo, mode: "dry_run" | "dispatch") => void;
  onEdit: (c: ChannelBridgeInfo) => void;
  onToggle: (c: ChannelBridgeInfo) => void;
  onDelete: (c: ChannelBridgeInfo) => void;
}) {
  const isEmail = channel.kind === "email";
  const emailLabel = channel.emailConfig ? EMAIL_PROVIDER_PRESETS[channel.emailConfig.preset]?.label : "邮箱";
  const kindLabel = isEmail ? emailLabel : KIND_LABELS[channel.kind];
  const endpointText = isEmail
    ? `${channel.emailConfig?.emailAddress ?? ""} (${channel.emailConfig?.imapHost}:${channel.emailConfig?.imapPort} / 每 ${channel.emailConfig?.pollIntervalSec ?? 60} 秒轮询)`
    : `${origin || ""}${channel.webhookPath}`;
  const chips = secretChipsForChannel(channel);

  return (
    <article className="channel-bridge-card">
      <div className="channel-bridge-head">
        <div className="channel-bridge-title">
          <strong>{channel.name}</strong>
          <span className="settings-pill">{kindLabel}</span>
          <span className={`settings-pill${channel.enabled ? " is-accent" : ""}`}>
            {channel.enabled ? "运行中" : "已停用"}
          </span>
        </div>
        <div className="channel-bridge-actions">
          <button type="button" className="settings-inline-button" disabled={busy} onClick={() => onTest(channel, "dry_run")}>
            <ShieldCheck size={13} />
            <span>{isEmail ? "验证收发连接" : "校验配置"}</span>
          </button>
          <button type="button" className="settings-inline-button" disabled={busy || !channel.enabled} onClick={() => onTest(channel, "dispatch")}>
            <Send size={13} />
            <span>模拟收发</span>
          </button>
          <button type="button" className="settings-inline-button" disabled={busy} onClick={() => onEdit(channel)}>编辑</button>
          <button type="button" className="settings-inline-button" disabled={busy} onClick={() => onToggle(channel)}>
            {channel.enabled ? "停用" : "启用"}
          </button>
          <button type="button" className="settings-inline-button is-danger" disabled={busy} onClick={() => onDelete(channel)} aria-label={`删除 ${channel.name}`}>
            <Trash2 size={13} />
          </button>
        </div>
      </div>

      <div className="channel-bridge-meta">
        <span>投递至{channel.targetKind === "room" ? "群聊" : "会话"}：{channel.targetLabel || channel.targetId}</span>
        {channel.allowedSenders.length > 0 && <span>白名单：{channel.allowedSenders.join(", ")}</span>}
        {channel.lastEventAt && <span>最近触发：{new Date(channel.lastEventAt).toLocaleString("zh-CN")}</span>}
      </div>

      <div className="channel-webhook-row">
        <code>
          {isEmail && <Mail size={12} style={{ verticalAlign: "-1px", marginRight: 5 }} />}
          {endpointText}
        </code>
        {!isEmail && (
          <button type="button" className="settings-inline-button" onClick={() => onCopy(channel)}>
            <Copy size={13} />
            <span>{copiedId === channel.id ? "已复制" : "复制 Webhook"}</span>
          </button>
        )}
      </div>

      <div className="channel-secret-chips">
        {chips.map((chip) => (
          <span key={chip.label} className={`bundle-mcp-chip ${chip.ok ? "is-ready" : "is-missing"}`}>
            {chip.label}
          </span>
        ))}
      </div>

      {channel.lastError && (
        <p className="channel-bridge-error" role="status">
          最近异常：{channel.lastError}
        </p>
      )}
    </article>
  );
}
