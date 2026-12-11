import { EMAIL_PROVIDER_PRESETS } from "../../../../../packages/protocol/src/index.ts";
import { useState, type Dispatch, type FormEvent, type SetStateAction } from "react";
import type {
  BotInfo,
  ChannelBridgeInfo,
  ChannelKind,
  ChannelSecretInput,
  ChannelTargetKind,
  EmailChannelConfig,
  EmailProviderPreset,
  EmailRoutingRule,
  RoomInfo,
  ThreadInfo,
} from "../../shared/types";

export interface ChannelFormState {
  editingId?: string;
  kind: ChannelKind;
  name: string;
  enabled: boolean;
  targetKind: ChannelTargetKind;
  targetId: string;
  allowedSendersText: string;
  botUsername: string;
  appId: string;
  wecomAgentId: string;
  botToken: string;
  webhookSecret: string;
  appSecret: string;
  verificationToken: string;
  encodingAesKey: string;
  robotWebhookUrl: string;
  emailPreset: EmailProviderPreset;
  emailAddress: string;
  emailPassword: string;
  imapHost: string;
  imapPort: number;
  imapTls: boolean;
  smtpHost: string;
  smtpPort: number;
  smtpTls: boolean;
  pollIntervalSec: number;
  autoReply: boolean;
  routingRules: EmailRoutingRule[];
  existingSecrets?: ChannelBridgeInfo["secretConfigured"];
}

export function generateSecretToken(bytesLen = 18): string {
  const bytes = new Uint8Array(bytesLen);
  crypto.getRandomValues(bytes);
  return [...bytes].map((b) => b.toString(16).padStart(2, "0")).join("");
}

export function generateWeComAesKey(): string {
  const bytes = new Uint8Array(32);
  crypto.getRandomValues(bytes);
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/=+$/, "");
}

function defaultChannelName(kind: ChannelKind): string {
  switch (kind) {
    case "feishu":
      return "飞书消息通道";
    case "dingtalk":
      return "钉钉机器人";
    case "wecom":
      return "企业微信应用";
    case "email":
      return "QQ 邮箱助手";
    default:
      return "Telegram 机器人";
  }
}

export function emptyChannelForm(kind: ChannelKind, defaultThreadId: string, defaultRoomId: string): ChannelFormState {
  const qqPreset = EMAIL_PROVIDER_PRESETS.qq;
  return {
    kind,
    name: defaultChannelName(kind),
    enabled: true,
    targetKind: defaultThreadId ? "thread" : "room",
    targetId: defaultThreadId || defaultRoomId || "",
    allowedSendersText: "",
    botUsername: "",
    appId: "",
    wecomAgentId: "",
    botToken: "",
    webhookSecret: kind === "telegram" ? generateSecretToken() : "",
    appSecret: "",
    verificationToken: kind === "feishu" || kind === "wecom" ? generateSecretToken() : "",
    encodingAesKey: kind === "wecom" ? generateWeComAesKey() : "",
    robotWebhookUrl: "",
    emailPreset: "qq",
    emailAddress: "",
    emailPassword: "",
    imapHost: qqPreset.imapHost,
    imapPort: qqPreset.imapPort,
    imapTls: qqPreset.imapTls,
    smtpHost: qqPreset.smtpHost,
    smtpPort: qqPreset.smtpPort,
    smtpTls: qqPreset.smtpTls,
    pollIntervalSec: 60,
    autoReply: true,
    routingRules: [],
  };
}

export function formFromChannel(item: ChannelBridgeInfo): ChannelFormState {
  const mail = item.emailConfig;
  const preset: EmailProviderPreset = mail?.preset ?? "qq";
  const defaults = EMAIL_PROVIDER_PRESETS[preset];
  return {
    editingId: item.id,
    kind: item.kind,
    name: item.name,
    enabled: item.enabled,
    targetKind: item.targetKind,
    targetId: item.targetId,
    allowedSendersText: item.allowedSenders.join(", "),
    botUsername: item.botUsername ?? "",
    appId: item.appId ?? "",
    wecomAgentId: item.wecomAgentId ?? "",
    botToken: "",
    webhookSecret: "",
    appSecret: "",
    verificationToken: "",
    encodingAesKey: "",
    robotWebhookUrl: "",
    emailPreset: preset,
    emailAddress: mail?.emailAddress ?? "",
    emailPassword: "",
    imapHost: mail?.imapHost ?? defaults.imapHost,
    imapPort: mail?.imapPort ?? defaults.imapPort,
    imapTls: mail?.imapTls ?? defaults.imapTls,
    smtpHost: mail?.smtpHost ?? defaults.smtpHost,
    smtpPort: mail?.smtpPort ?? defaults.smtpPort,
    smtpTls: mail?.smtpTls ?? defaults.smtpTls,
    pollIntervalSec: mail?.pollIntervalSec ?? 60,
    autoReply: mail?.autoReply ?? true,
    routingRules: mail?.routingRules ? mail.routingRules.map((r) => ({ ...r })) : [],
    existingSecrets: item.secretConfigured,
  };
}

export function parseSendersInput(raw: string): string[] {
  return raw.split(/[\r\n,，]+/).map((item) => item.trim()).filter(Boolean);
}

export function buildSecretsPatch(form: ChannelFormState): ChannelSecretInput | undefined {
  const out: ChannelSecretInput = {};
  if (form.botToken.trim()) out.botToken = form.botToken.trim();
  if (form.webhookSecret.trim()) out.webhookSecret = form.webhookSecret.trim();
  if (form.appSecret.trim()) out.appSecret = form.appSecret.trim();
  if (form.verificationToken.trim()) out.verificationToken = form.verificationToken.trim();
  if (form.encodingAesKey.trim()) out.encodingAesKey = form.encodingAesKey.trim();
  if (form.robotWebhookUrl.trim()) out.robotWebhookUrl = form.robotWebhookUrl.trim();
  if (form.emailPassword.trim()) out.emailPassword = form.emailPassword.trim();
  return Object.keys(out).length > 0 ? out : undefined;
}

export function buildEmailConfigPayload(form: ChannelFormState): EmailChannelConfig {
  const cleanRules = form.routingRules
    .map((r) => ({
      id: r.id || `rule-${Math.random().toString(36).slice(2, 8)}`,
      match: r.match.trim().slice(0, 80),
      targetKind: r.targetKind === "room" ? "room" as const : "bot" as const,
      targetId: r.targetId.trim(),
      ...(r.label?.trim() ? { label: r.label.trim().slice(0, 60) } : {}),
    }))
    .filter((r) => r.match.length > 0 && r.targetId.length > 0);
  return {
    preset: form.emailPreset,
    emailAddress: form.emailAddress.trim(),
    imapHost: form.imapHost.trim(),
    imapPort: Number(form.imapPort) || 993,
    imapTls: form.imapTls,
    smtpHost: form.smtpHost.trim(),
    smtpPort: Number(form.smtpPort) || 465,
    smtpTls: form.smtpTls,
    pollIntervalSec: Math.max(20, Math.min(3600, Number(form.pollIntervalSec) || 60)),
    autoReply: form.autoReply,
    ...(cleanRules.length > 0 ? { routingRules: cleanRules } : {}),
  };
}

function TelegramFields({ form, busy, setForm }: { form: ChannelFormState; busy: boolean; setForm: Dispatch<SetStateAction<ChannelFormState | null>> }) {
  return (
    <>
      <label>
        <span>Bot Token（回传回复用）</span>
        <input type="password" value={form.botToken} disabled={busy} autoComplete="off" placeholder={form.existingSecrets?.botToken ? "已保存，留空则保持不变" : "例如：123456:ABC-DEF..."} onChange={(e) => setForm((cur) => cur && ({ ...cur, botToken: e.target.value }))} />
      </label>
      <label>
        <span>Webhook Secret（入站验签必填）</span>
        <div className="channel-secret-input-row">
          <input type="text" value={form.webhookSecret} disabled={busy} autoComplete="off" placeholder={form.existingSecrets?.webhookSecret ? "已保存，留空保持不变" : "点右侧生成随机 Secret"} onChange={(e) => setForm((cur) => cur && ({ ...cur, webhookSecret: e.target.value }))} />
          <button type="button" className="settings-inline-button" disabled={busy} onClick={() => setForm((cur) => cur && ({ ...cur, webhookSecret: generateSecretToken() }))}>生成</button>
        </div>
      </label>
      <label>
        <span>Bot 用户名（选填）</span>
        <input value={form.botUsername} disabled={busy} placeholder="@my_aster_bot" onChange={(e) => setForm((cur) => cur && ({ ...cur, botUsername: e.target.value }))} />
      </label>
    </>
  );
}

function FeishuFields({ form, busy, setForm }: { form: ChannelFormState; busy: boolean; setForm: Dispatch<SetStateAction<ChannelFormState | null>> }) {
  return (
    <>
      <label>
        <span>App ID</span>
        <input value={form.appId} disabled={busy} placeholder="cli_..." onChange={(e) => setForm((cur) => cur && ({ ...cur, appId: e.target.value }))} />
      </label>
      <label>
        <span>App Secret（回传回复用）</span>
        <input type="password" value={form.appSecret} disabled={busy} autoComplete="off" placeholder={form.existingSecrets?.appSecret ? "已保存，留空保持不变" : "填入飞书应用 App Secret"} onChange={(e) => setForm((cur) => cur && ({ ...cur, appSecret: e.target.value }))} />
      </label>
      <label>
        <span>Verification Token（入站验签必填）</span>
        <div className="channel-secret-input-row">
          <input type="text" value={form.verificationToken} disabled={busy} autoComplete="off" placeholder={form.existingSecrets?.verificationToken ? "已保存，留空保持不变" : "填入或生成 Verification Token"} onChange={(e) => setForm((cur) => cur && ({ ...cur, verificationToken: e.target.value }))} />
          <button type="button" className="settings-inline-button" disabled={busy} onClick={() => setForm((cur) => cur && ({ ...cur, verificationToken: generateSecretToken() }))}>生成</button>
        </div>
      </label>
    </>
  );
}

function DingTalkFields({ form, busy, setForm }: { form: ChannelFormState; busy: boolean; setForm: Dispatch<SetStateAction<ChannelFormState | null>> }) {
  return (
    <>
      <label>
        <span>AppSecret / 加签密钥（回调验签必填）</span>
        <input type="password" value={form.appSecret} disabled={busy} autoComplete="off" placeholder={form.existingSecrets?.appSecret ? "已保存，留空保持不变" : "钉钉机器人或企业应用的 AppSecret / SEC..."} onChange={(e) => setForm((cur) => cur && ({ ...cur, appSecret: e.target.value }))} />
      </label>
      <label>
        <span>自定义群机器人 Webhook（选填，用于兜底主动推送）</span>
        <input type="password" value={form.robotWebhookUrl} disabled={busy} autoComplete="off" placeholder={form.existingSecrets?.robotWebhookUrl ? "已保存，留空保持不变" : "https://oapi.dingtalk.com/robot/send?access_token=..."} onChange={(e) => setForm((cur) => cur && ({ ...cur, robotWebhookUrl: e.target.value }))} />
      </label>
      <label>
        <span>AppKey / ClientID（选填）</span>
        <input value={form.appId} disabled={busy} placeholder="ding..." onChange={(e) => setForm((cur) => cur && ({ ...cur, appId: e.target.value }))} />
      </label>
    </>
  );
}

function WeComFields({ form, busy, setForm }: { form: ChannelFormState; busy: boolean; setForm: Dispatch<SetStateAction<ChannelFormState | null>> }) {
  return (
    <>
      <label>
        <span>企业 CorpID（应用回调必填）</span>
        <input value={form.appId} disabled={busy} placeholder="ww..." onChange={(e) => setForm((cur) => cur && ({ ...cur, appId: e.target.value }))} />
      </label>
      <label>
        <span>应用 AgentID</span>
        <input value={form.wecomAgentId} disabled={busy} placeholder="例如：1000002" onChange={(e) => setForm((cur) => cur && ({ ...cur, wecomAgentId: e.target.value }))} />
      </label>
      <label>
        <span>应用 Secret（CorpSecret，主动回复用）</span>
        <input type="password" value={form.appSecret} disabled={busy} autoComplete="off" placeholder={form.existingSecrets?.appSecret ? "已保存，留空保持不变" : "填入企业微信自建应用 Secret"} onChange={(e) => setForm((cur) => cur && ({ ...cur, appSecret: e.target.value }))} />
      </label>
      <label>
        <span>接收消息 Token</span>
        <div className="channel-secret-input-row">
          <input type="text" value={form.verificationToken} disabled={busy} autoComplete="off" placeholder={form.existingSecrets?.verificationToken ? "已保存，留空不变" : "企业微信后台配置的 Token"} onChange={(e) => setForm((cur) => cur && ({ ...cur, verificationToken: e.target.value }))} />
          <button type="button" className="settings-inline-button" disabled={busy} onClick={() => setForm((cur) => cur && ({ ...cur, verificationToken: generateSecretToken() }))}>生成</button>
        </div>
      </label>
      <label>
        <span>EncodingAESKey（43 位加解密密钥）</span>
        <div className="channel-secret-input-row">
          <input type="text" value={form.encodingAesKey} disabled={busy} autoComplete="off" placeholder={form.existingSecrets?.encodingAesKey ? "已保存，留空不变" : "43 位字母数字 AES Key"} onChange={(e) => setForm((cur) => cur && ({ ...cur, encodingAesKey: e.target.value }))} />
          <button type="button" className="settings-inline-button" disabled={busy} onClick={() => setForm((cur) => cur && ({ ...cur, encodingAesKey: generateWeComAesKey() }))}>生成</button>
        </div>
      </label>
      <label>
        <span>群机器人 Webhook（选填，不配自建应用时兜底回复）</span>
        <input type="password" value={form.robotWebhookUrl} disabled={busy} autoComplete="off" placeholder={form.existingSecrets?.robotWebhookUrl ? "已保存，留空不变" : "https://qyapi.weixin.qq.com/cgi-bin/webhook/send?key=..."} onChange={(e) => setForm((cur) => cur && ({ ...cur, robotWebhookUrl: e.target.value }))} />
      </label>
    </>
  );
}

function EmailFields({ form, busy, setForm }: { form: ChannelFormState; busy: boolean; setForm: Dispatch<SetStateAction<ChannelFormState | null>> }) {
  const [showAdvanced, setShowAdvanced] = useState(form.emailPreset === "custom");
  const presetInfo = EMAIL_PROVIDER_PRESETS[form.emailPreset];
  return (
    <>
      <label>
        <span>邮箱服务商预设</span>
        <select
          value={form.emailPreset}
          disabled={busy}
          onChange={(e) => {
            const nextPreset = (e.target.value in EMAIL_PROVIDER_PRESETS ? e.target.value : "custom") as EmailProviderPreset;
            const cfg = EMAIL_PROVIDER_PRESETS[nextPreset];
            if (nextPreset === "custom") setShowAdvanced(true);
            setForm((cur) => cur && ({
              ...cur,
              emailPreset: nextPreset,
              imapHost: cfg.imapHost || cur.imapHost,
              imapPort: cfg.imapPort,
              imapTls: cfg.imapTls,
              smtpHost: cfg.smtpHost || cur.smtpHost,
              smtpPort: cfg.smtpPort,
              smtpTls: cfg.smtpTls,
            }));
          }}
        >
          {Object.entries(EMAIL_PROVIDER_PRESETS).map(([key, info]) => (
            <option key={key} value={key}>{info.label}</option>
          ))}
        </select>
      </label>
      <label>
        <span>邮箱地址</span>
        <input value={form.emailAddress} disabled={busy} placeholder="your_name@qq.com" onChange={(e) => setForm((cur) => cur && ({ ...cur, emailAddress: e.target.value }))} />
      </label>
      <label>
        <span>邮箱授权码 / 应用专用密码</span>
        <input type="password" value={form.emailPassword} disabled={busy} autoComplete="off" placeholder={form.existingSecrets?.emailPassword ? "已保存，留空保持不变" : "填入 16 位 IMAP/SMTP 授权码"} onChange={(e) => setForm((cur) => cur && ({ ...cur, emailPassword: e.target.value }))} />
      </label>
      <label>
        <span>检查新邮件间隔（秒，最小 20）</span>
        <input type="number" min={20} max={3600} value={form.pollIntervalSec} disabled={busy} onChange={(e) => setForm((cur) => cur && ({ ...cur, pollIntervalSec: Number(e.target.value) || 60 }))} />
      </label>
      <div className="channel-preset-hint">
        <span>{presetInfo.hint}</span>
        <button type="button" className="settings-inline-button" onClick={() => setShowAdvanced((v) => !v)}>
          {showAdvanced ? "收起服务器端口" : "自定义 IMAP / SMTP 端口"}
        </button>
      </div>
      {showAdvanced && (
        <>
          <label>
            <span>IMAP 服务器与端口</span>
            <div className="channel-secret-input-row">
              <input value={form.imapHost} disabled={busy} placeholder="imap.qq.com" onChange={(e) => setForm((cur) => cur && ({ ...cur, imapHost: e.target.value }))} />
              <input type="number" style={{ maxWidth: 88 }} value={form.imapPort} disabled={busy} onChange={(e) => setForm((cur) => cur && ({ ...cur, imapPort: Number(e.target.value) || 993 }))} />
            </div>
          </label>
          <label>
            <span>SMTP 服务器与端口</span>
            <div className="channel-secret-input-row">
              <input value={form.smtpHost} disabled={busy} placeholder="smtp.qq.com" onChange={(e) => setForm((cur) => cur && ({ ...cur, smtpHost: e.target.value }))} />
              <input type="number" style={{ maxWidth: 88 }} value={form.smtpPort} disabled={busy} onChange={(e) => setForm((cur) => cur && ({ ...cur, smtpPort: Number(e.target.value) || 465 }))} />
            </div>
          </label>
        </>
      )}
    </>
  );
}

const KIND_BADGE_MAP: Record<ChannelKind, string> = {
  telegram: "Telegram Bot API",
  feishu: "Feishu / Lark",
  dingtalk: "钉钉 Webhook",
  wecom: "企业微信回调",
  email: "本机 IMAP / SMTP",
};

function ChannelPlatformFields({
  form,
  busy,
  setForm,
}: {
  form: ChannelFormState;
  busy: boolean;
  setForm: Dispatch<SetStateAction<ChannelFormState | null>>;
}) {
  switch (form.kind) {
    case "telegram":
      return <TelegramFields form={form} busy={busy} setForm={setForm} />;
    case "feishu":
      return <FeishuFields form={form} busy={busy} setForm={setForm} />;
    case "dingtalk":
      return <DingTalkFields form={form} busy={busy} setForm={setForm} />;
    case "wecom":
      return <WeComFields form={form} busy={busy} setForm={setForm} />;
    case "email":
      return <EmailFields form={form} busy={busy} setForm={setForm} />;
  }
}

function TargetOptionsList({ targetKind, items }: { targetKind: ChannelTargetKind; items: Array<ThreadInfo | RoomInfo> }) {
  if (items.length === 0) {
    return <option value="">暂无可用{targetKind === "room" ? "群聊" : "会话"}</option>;
  }
  return <>{items.map((item) => <option key={item.id} value={item.id}>{item.title || item.id}</option>)}</>;
}

export function ChannelEditorForm({
  form,
  busy,
  threads,
  rooms,
  bots = [],
  defaultThreadId,
  defaultRoomId,
  setForm,
  onSubmit,
}: {
  form: ChannelFormState;
  busy: boolean;
  threads: ThreadInfo[];
  rooms: RoomInfo[];
  bots?: BotInfo[];
  defaultThreadId: string;
  defaultRoomId: string;
  setForm: Dispatch<SetStateAction<ChannelFormState | null>>;
  onSubmit: (event: FormEvent) => void;
}) {
  const activeBots = bots.filter((b) => !b.archivedAt);
  const targetOptions = form.targetKind === "room" ? rooms : threads;
  return (
    <form className="api-profile-form channel-form" onSubmit={onSubmit}>
      <div className="settings-card-head">
        <strong>{form.editingId ? `编辑通道：${form.name}` : `新建${KIND_BADGE_MAP[form.kind]}通道`}</strong>
        <span className="settings-pill">{KIND_BADGE_MAP[form.kind]}</span>
      </div>

      <div className="api-profile-form-grid">
        <label>
          <span>通道名称</span>
          <input value={form.name} disabled={busy} placeholder="给此消息入口起个名字" onChange={(e) => setForm((cur) => cur && ({ ...cur, name: e.target.value }))} />
        </label>

        {!form.editingId && (
          <label>
            <span>通道类型</span>
            <select
              value={form.kind}
              disabled={busy}
              onChange={(e) => {
                const nextKind = e.target.value as ChannelKind;
                setForm((cur) => cur && ({
                  ...emptyChannelForm(nextKind, defaultThreadId, defaultRoomId),
                  targetKind: cur.targetKind,
                  targetId: cur.targetId,
                }));
              }}
            >
              <option value="email">QQ / 163 / 企业邮箱（IMAP+SMTP）</option>
              <option value="feishu">飞书 (Feishu)</option>
              <option value="dingtalk">钉钉 (DingTalk)</option>
              <option value="wecom">企业微信 (WeCom)</option>
              <option value="telegram">Telegram</option>
            </select>
          </label>
        )}

        <label>
          <span>投递目标类型</span>
          <select
            value={form.targetKind}
            disabled={busy}
            onChange={(e) => {
              const nextTargetKind: ChannelTargetKind = e.target.value === "room" ? "room" : "thread";
              const fallbackId = nextTargetKind === "room" ? defaultRoomId : defaultThreadId;
              setForm((cur) => cur && ({ ...cur, targetKind: nextTargetKind, targetId: fallbackId }));
            }}
          >
            <option value="thread">单聊会话</option>
            <option value="room">群聊工作室</option>
          </select>
        </label>

        <label>
          <span>{form.targetKind === "room" ? "目标群聊" : "目标会话"}</span>
          <select value={form.targetId} disabled={busy || targetOptions.length === 0} onChange={(e) => setForm((cur) => cur && ({ ...cur, targetId: e.target.value }))}>
            <TargetOptionsList targetKind={form.targetKind} items={targetOptions} />
          </select>
        </label>

        <ChannelPlatformFields form={form} busy={busy} setForm={setForm} />

        <label>
          <span>允许发送者白名单（选填，逗号分隔邮箱 / ID）</span>
          <input
            value={form.allowedSendersText}
            disabled={busy}
            placeholder={form.kind === "email" ? "例如：boss@qq.com, team@company.com" : "留空不限制"}
            onChange={(e) => setForm((cur) => cur && ({ ...cur, allowedSendersText: e.target.value }))}
          />
        </label>
      </div>

      {form.kind === "email" && (
        <>
          <div className="email-routing-box">
            <div className="email-routing-head">
              <div>
                <strong>Dotmail 主题路由规则（选填）</strong>
                <small>按主题关键字、[标签] 或 +tag 自动分流到指定伙伴或群聊；未命中则投递上方默认目标</small>
              </div>
              <button
                type="button"
                className="settings-inline-button"
                disabled={busy || form.routingRules.length >= 20}
                onClick={() => setForm((cur) => cur && ({
                  ...cur,
                  routingRules: [
                    ...cur.routingRules,
                    {
                      id: `er-${Date.now().toString(36)}-${cur.routingRules.length}`,
                      match: "",
                      targetKind: rooms.length > 0 ? "room" : "bot",
                      targetId: rooms[0]?.id ?? activeBots[0]?.id ?? "",
                    },
                  ],
                }))}
              >
                + 新增规则
              </button>
            </div>
            {form.routingRules.map((rule, idx) => (
              <div key={rule.id} className="email-routing-row">
                <input
                  type="text"
                  value={rule.match}
                  disabled={busy}
                  placeholder="[周报] / +dev / 发票"
                  aria-label={`路由规则 ${idx + 1} 匹配关键字`}
                  onChange={(e) => setForm((cur) => cur && ({
                    ...cur,
                    routingRules: cur.routingRules.map((r) => (r.id === rule.id ? { ...r, match: e.target.value } : r)),
                  }))}
                />
                <select
                  value={rule.targetKind}
                  disabled={busy}
                  onChange={(e) => {
                    const tk = e.target.value === "room" ? "room" as const : "bot" as const;
                    const firstId = tk === "room" ? (rooms[0]?.id ?? "") : (activeBots[0]?.id ?? "");
                    setForm((cur) => cur && ({
                      ...cur,
                      routingRules: cur.routingRules.map((r) => (r.id === rule.id ? { ...r, targetKind: tk, targetId: firstId } : r)),
                    }));
                  }}
                >
                  <option value="room">群聊</option>
                  <option value="bot">伙伴</option>
                </select>
                <select
                  value={rule.targetId}
                  disabled={busy}
                  onChange={(e) => setForm((cur) => cur && ({
                    ...cur,
                    routingRules: cur.routingRules.map((r) => (r.id === rule.id ? { ...r, targetId: e.target.value } : r)),
                  }))}
                >
                  {rule.targetKind === "room"
                    ? rooms.map((rm) => <option key={rm.id} value={rm.id}>{rm.title}</option>)
                    : activeBots.map((bt) => <option key={bt.id} value={bt.id}>{bt.name}</option>)}
                </select>
                <button
                  type="button"
                  className="settings-inline-button"
                  disabled={busy}
                  onClick={() => setForm((cur) => cur && ({
                    ...cur,
                    routingRules: cur.routingRules.filter((r) => r.id !== rule.id),
                  }))}
                >
                  删除
                </button>
              </div>
            ))}
          </div>
          <label className="api-profile-checkbox">
            <input type="checkbox" checked={form.autoReply} disabled={busy} onChange={(e) => setForm((cur) => cur && ({ ...cur, autoReply: e.target.checked }))} />
            <span>处理完成后自动通过 SMTP 给发件人回信（关闭则只在对话区总结，不外发邮件）</span>
          </label>
        </>
      )}

      <label className="api-profile-checkbox">
        <input type="checkbox" checked={form.enabled} disabled={busy} onChange={(e) => setForm((cur) => cur && ({ ...cur, enabled: e.target.checked }))} />
        <span>立即启用此消息通道</span>
      </label>

      <div className="api-profile-form-actions">
        <button type="submit" className="settings-inline-button is-primary" disabled={busy}>
          {form.editingId ? "保存修改" : "创建通道"}
        </button>
        <button type="button" className="settings-inline-button" disabled={busy} onClick={() => setForm(null)}>取消</button>
      </div>
    </form>
  );
}
