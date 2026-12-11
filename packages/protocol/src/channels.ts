export const CHANNEL_KINDS = ["telegram", "feishu", "dingtalk", "wecom", "email"] as const;

export type ChannelKind = (typeof CHANNEL_KINDS)[number];

export type ChannelTargetKind = "thread" | "room";

export type EmailProviderPreset = "qq" | "163" | "qq_enterprise" | "gmail" | "custom";

export interface EmailRoutingRule {
  id: string;
  /** 匹配邮件主题关键字、[标签] 或收件子地址 +tag（不区分大小写） */
  match: string;
  targetKind: "bot" | "room";
  targetId: string;
  label?: string;
}

export interface EmailChannelConfig {
  preset: EmailProviderPreset;
  emailAddress: string;
  imapHost: string;
  imapPort: number;
  imapTls: boolean;
  smtpHost: string;
  smtpPort: number;
  smtpTls: boolean;
  pollIntervalSec: number;
  autoReply: boolean;
  /** 类 Dotmail：按主题标签/关键词自动路由到不同伙伴或群聊 */
  routingRules?: EmailRoutingRule[];
}

export const EMAIL_PROVIDER_PRESETS: Record<
  EmailProviderPreset,
  { label: string; imapHost: string; imapPort: number; imapTls: boolean; smtpHost: string; smtpPort: number; smtpTls: boolean; hint: string }
> = {
  qq: {
    label: "QQ 邮箱",
    imapHost: "imap.qq.com",
    imapPort: 993,
    imapTls: true,
    smtpHost: "smtp.qq.com",
    smtpPort: 465,
    smtpTls: true,
    hint: "请在 QQ 邮箱网页版 -> 设置 -> 账户 开启 IMAP/SMTP 并生成 16 位授权码（非 QQ 登录密码）。",
  },
  "163": {
    label: "163 网易邮箱",
    imapHost: "imap.163.com",
    imapPort: 993,
    imapTls: true,
    smtpHost: "smtp.163.com",
    smtpPort: 465,
    smtpTls: true,
    hint: "请在网易邮箱网页版 -> 设置 -> POP3/SMTP/IMAP 开启服务并生成客户端授权密码。",
  },
  qq_enterprise: {
    label: "腾讯企业邮",
    imapHost: "imap.exmail.qq.com",
    imapPort: 993,
    imapTls: true,
    smtpHost: "smtp.exmail.qq.com",
    smtpPort: 465,
    smtpTls: true,
    hint: "如企业邮开启了安全登录，请在微信/邮箱设置里生成客户端专用密码。",
  },
  gmail: {
    label: "Gmail",
    imapHost: "imap.gmail.com",
    imapPort: 993,
    imapTls: true,
    smtpHost: "smtp.gmail.com",
    smtpPort: 465,
    smtpTls: true,
    hint: "需要开启 Google 两步验证后生成应用专用密码（App Password）。",
  },
  custom: {
    label: "自定义 IMAP / SMTP",
    imapHost: "",
    imapPort: 993,
    imapTls: true,
    smtpHost: "",
    smtpPort: 465,
    smtpTls: true,
    hint: "填写你的邮箱服务器 IMAP 与 SMTP 域名及加密端口。",
  },
};

export interface ChannelSecretStatus {
  botToken: boolean;
  webhookSecret: boolean;
  appSecret: boolean;
  verificationToken: boolean;
  encodingAesKey?: boolean;
  robotWebhookUrl?: boolean;
  emailPassword?: boolean;
}

export interface ChannelBridgeInfo {
  id: string;
  kind: ChannelKind;
  name: string;
  enabled: boolean;
  targetKind: ChannelTargetKind;
  targetId: string;
  targetLabel?: string;
  webhookPath: string;
  allowedSenders: string[];
  botUsername?: string;
  appId?: string;
  wecomAgentId?: string;
  emailConfig?: EmailChannelConfig;
  secretConfigured: ChannelSecretStatus;
  lastEventAt?: number;
  lastError?: string;
  createdAt: number;
  updatedAt: number;
}

export interface ChannelSecretInput {
  botToken?: string;
  webhookSecret?: string;
  appSecret?: string;
  verificationToken?: string;
  encodingAesKey?: string;
  robotWebhookUrl?: string;
  emailPassword?: string;
}

export interface CreateChannelBridgeInput {
  kind: ChannelKind;
  name: string;
  enabled?: boolean;
  targetKind: ChannelTargetKind;
  targetId: string;
  allowedSenders?: string[];
  botUsername?: string;
  appId?: string;
  wecomAgentId?: string;
  emailConfig?: EmailChannelConfig;
  secrets?: ChannelSecretInput;
}

export interface UpdateChannelBridgeInput {
  name?: string;
  enabled?: boolean;
  targetKind?: ChannelTargetKind;
  targetId?: string;
  allowedSenders?: string[];
  botUsername?: string | null;
  appId?: string | null;
  wecomAgentId?: string | null;
  emailConfig?: EmailChannelConfig;
  secrets?: ChannelSecretInput;
}

export interface ChannelInboundTestInput {
  mode?: "dry_run" | "dispatch";
  text?: string;
  senderId?: string;
  chatId?: string;
}

export interface ChannelInboundTestResult {
  ok: boolean;
  mode: "dry_run" | "dispatch";
  message: string;
  targetThreadId?: string;
  turnId?: string;
}

export interface DaemonEmailPollRule {
  channelId: string;
  name: string;
  preset: EmailProviderPreset;
  emailAddress: string;
  password: string;
  imapHost: string;
  imapPort: number;
  imapTls: boolean;
  smtpHost: string;
  smtpPort: number;
  smtpTls: boolean;
  pollIntervalSec: number;
  allowedSenders: string[];
  lastSeenUid: number;
}

export interface DaemonEmailInboundItem {
  uid: number;
  messageId: string;
  fromAddress: string;
  fromName?: string;
  subject: string;
  dateText?: string;
  text: string;
  attachmentNames: string[];
}

export function isSupportedChannelKind(value: unknown): value is ChannelKind {
  return CHANNEL_KINDS.includes(value as ChannelKind);
}
