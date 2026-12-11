import {
  EMAIL_PROVIDER_PRESETS,
  isSupportedChannelKind,
  type ChannelBridgeInfo,
  type ChannelInboundTestInput,
  type ChannelInboundTestResult,
  type ChannelKind,
  type ChannelSecretInput,
  type ChannelTargetKind,
  type DaemonEmailInboundItem,
  type DaemonEmailPollRule,
  type EmailChannelConfig,
  type EmailProviderPreset,
  type RoomInfo,
  type ServerEvent,
  type ThreadInfo,
} from "../../../packages/protocol/src/index.ts";
import {
  asRecord,
  channelKindLabel,
  parseDingTalkWebhookPayload,
  parseFeishuWebhookPayload,
  parseTelegramUpdate,
  sendDingTalkReply,
  sendFeishuReply,
  sendTelegramReply,
  sendWeComReply,
  verifyAndParseWeComPost,
  verifyDingTalkWebhookRequest,
  verifyFeishuWebhookRequest,
  verifyTelegramSecretToken,
  verifyWeComGetChallenge,
  type ParsedChannelInbound,
} from "./channels-im-adapters.ts";
import { asNumber, asString, jsonResponse, type Row } from "./do-utils.ts";

const MAX_WEBHOOK_BYTES = 256 * 1024;
const EMAIL_SECRET_KEYS = [
  "botToken",
  "webhookSecret",
  "appSecret",
  "verificationToken",
  "encodingAesKey",
  "robotWebhookUrl",
  "emailPassword",
] as const;

export interface ChannelsHost {
  sql: SqlStorage;
  one<T extends Row>(query: string, ...args: unknown[]): T | undefined;
  query<T extends Row>(query: string, ...args: unknown[]): T[];
  runTx<T>(fn: () => T): T;
  publish(kind: ServerEvent["kind"], payload: Record<string, unknown>, persist?: boolean): void;
  thread(id: string): ThreadInfo | undefined;
  room(id: string): RoomInfo | undefined;
  dispatchMessage(threadId: string, body: { text: string; sendId: string }): Promise<Response>;
  syncEmailRules?: (rules: DaemonEmailPollRule[]) => void;
  testEmailConnection?: (
    config: Pick<DaemonEmailPollRule, "emailAddress" | "password" | "imapHost" | "imapPort" | "imapTls" | "smtpHost" | "smtpPort" | "smtpTls">,
  ) => Promise<{ ok: boolean; message: string; error?: string }>;
  sendEmailReply?: (payload: {
    deliveryId: string;
    channelId: string;
    to: string;
    subject: string;
    text: string;
    inReplyTo?: string;
    config: Pick<DaemonEmailPollRule, "emailAddress" | "password" | "smtpHost" | "smtpPort" | "smtpTls">;
  }) => boolean;
  fetchImpl?: typeof fetch;
}

interface StoredChannelSecrets {
  botToken: string;
  webhookSecret: string;
  appSecret: string;
  verificationToken: string;
  encodingAesKey: string;
  robotWebhookUrl: string;
  emailPassword: string;
}

function normalizeAllowedSenders(raw: unknown): string[] | null {
  if (raw === undefined) return [];
  if (!Array.isArray(raw)) return null;
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of raw) {
    if (typeof item !== "string") return null;
    const trimmed = item.trim();
    if (!trimmed || trimmed.length > 120 || seen.has(trimmed)) continue;
    seen.add(trimmed);
    out.push(trimmed);
    if (out.length >= 100) break;
  }
  return out;
}

function normalizeEmailHost(raw: unknown, fallback: string): string {
  const val = typeof raw === "string" && raw.trim() ? raw.trim() : fallback;
  return val.slice(0, 160);
}

function normalizeEmailPort(raw: unknown, fallback: number): number {
  return typeof raw === "number" && Number.isInteger(raw) && raw >= 1 && raw <= 65535 ? raw : fallback;
}

function normalizeEmailConfig(raw: unknown): { ok: true; value: EmailChannelConfig } | { ok: false; error: string } {
  const rec = asRecord(raw);
  if (!rec) return { ok: false, error: "邮箱通道配置缺失" };
  const presetRaw = typeof rec.preset === "string" ? rec.preset : "qq";
  const preset: EmailProviderPreset = presetRaw in EMAIL_PROVIDER_PRESETS ? (presetRaw as EmailProviderPreset) : "custom";
  const defaults = EMAIL_PROVIDER_PRESETS[preset];
  const emailAddress = typeof rec.emailAddress === "string" ? rec.emailAddress.trim() : "";
  if (!emailAddress || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(emailAddress) || emailAddress.length > 160) {
    return { ok: false, error: "请填写有效的邮箱地址" };
  }
  const imapHost = normalizeEmailHost(rec.imapHost, defaults.imapHost);
  const smtpHost = normalizeEmailHost(rec.smtpHost, defaults.smtpHost);
  if (!imapHost || !smtpHost || /[\s/\\]/.test(imapHost) || /[\s/\\]/.test(smtpHost)) {
    return { ok: false, error: "IMAP / SMTP 服务器主机名无效" };
  }
  const pollRaw = typeof rec.pollIntervalSec === "number" ? rec.pollIntervalSec : 60;
  const routingRules = Array.isArray(rec.routingRules)
    ? rec.routingRules
      .filter((r): r is Record<string, unknown> => Boolean(r && typeof r === "object"))
      .map((r, idx) => ({
        id: typeof r.id === "string" && r.id.trim() ? r.id.trim().slice(0, 64) : `rule-${idx + 1}`,
        match: typeof r.match === "string" ? r.match.trim().slice(0, 80) : "",
        targetKind: (r.targetKind === "room" ? "room" : "bot") as "bot" | "room",
        targetId: typeof r.targetId === "string" ? r.targetId.trim().slice(0, 128) : "",
        ...(typeof r.label === "string" && r.label.trim() ? { label: r.label.trim().slice(0, 60) } : {}),
      }))
      .filter((r) => r.match.length > 0 && r.targetId.length > 0)
      .slice(0, 20)
    : undefined;
  return {
    ok: true,
    value: {
      preset,
      emailAddress,
      imapHost,
      imapPort: normalizeEmailPort(rec.imapPort, defaults.imapPort),
      imapTls: rec.imapTls !== false,
      smtpHost,
      smtpPort: normalizeEmailPort(rec.smtpPort, defaults.smtpPort),
      smtpTls: rec.smtpTls !== false,
      pollIntervalSec: Math.max(20, Math.min(3600, Math.round(pollRaw))),
      autoReply: rec.autoReply !== false,
      ...(routingRules && routingRules.length > 0 ? { routingRules } : {}),
    },
  };
}

function parseStoredEmailConfig(rawJson: unknown): EmailChannelConfig | undefined {
  if (typeof rawJson !== "string" || !rawJson.trim()) return undefined;
  try {
    const res = normalizeEmailConfig(JSON.parse(rawJson));
    return res.ok ? res.value : undefined;
  } catch {
    return undefined;
  }
}

function targetLabelForBridge(host: Pick<ChannelsHost, "thread" | "room">, targetKind: ChannelTargetKind, targetId: string): string | undefined {
  if (targetKind === "room") return host.room(targetId)?.title || undefined;
  return host.thread(targetId)?.title || undefined;
}

function bridgeFromRow(host: Pick<ChannelsHost, "thread" | "room">, row: Row): ChannelBridgeInfo {
  const id = asString(row.id);
  const kind = isSupportedChannelKind(row.kind) ? row.kind : "telegram";
  const targetKind: ChannelTargetKind = row.target_kind === "room" ? "room" : "thread";
  const targetId = asString(row.target_id);
  let allowedSenders: string[] = [];
  try {
    const parsed = JSON.parse(asString(row.allowed_senders_json, "[]")) as unknown;
    allowedSenders = Array.isArray(parsed) ? parsed.filter((x): x is string => typeof x === "string") : [];
  } catch {
    allowedSenders = [];
  }
  const botUsername = row.bot_username ? asString(row.bot_username) : undefined;
  const appId = row.app_id ? asString(row.app_id) : undefined;
  const wecomAgentId = row.wecom_agent_id ? asString(row.wecom_agent_id) : undefined;
  const emailConfig = kind === "email" ? parseStoredEmailConfig(row.config_json) : undefined;
  const lastEventAt = row.last_event_at !== null && row.last_event_at !== undefined ? asNumber(row.last_event_at) : undefined;
  const lastError = row.last_error ? asString(row.last_error) : undefined;
  const targetLabel = targetLabelForBridge(host, targetKind, targetId);

  return {
    id,
    kind,
    name: asString(row.name),
    enabled: asNumber(row.enabled, 1) === 1,
    targetKind,
    targetId,
    ...(targetLabel ? { targetLabel } : {}),
    webhookPath: kind === "email"
      ? `imap://${emailConfig?.imapHost ?? "inbox"}/${emailConfig?.emailAddress ?? ""}`
      : `/api/webhooks/${kind}/${encodeURIComponent(id)}`,
    allowedSenders,
    ...(botUsername ? { botUsername } : {}),
    ...(appId ? { appId } : {}),
    ...(wecomAgentId ? { wecomAgentId } : {}),
    ...(emailConfig ? { emailConfig } : {}),
    secretConfigured: {
      botToken: Boolean(asString(row.secret_bot_token)),
      webhookSecret: Boolean(asString(row.secret_webhook_secret)),
      appSecret: Boolean(asString(row.secret_app_secret)),
      verificationToken: Boolean(asString(row.secret_verification_token)),
      encodingAesKey: Boolean(asString(row.secret_encoding_aes_key)),
      robotWebhookUrl: Boolean(asString(row.secret_robot_webhook_url)),
      emailPassword: Boolean(asString(row.secret_email_password)),
    },
    ...(lastEventAt !== undefined ? { lastEventAt } : {}),
    ...(lastError ? { lastError } : {}),
    createdAt: asNumber(row.created_at),
    updatedAt: asNumber(row.updated_at),
  };
}

function queryBridgeRow(host: Pick<ChannelsHost, "one">, channelId: string): Row | undefined {
  return host.one<Row>(
    `SELECT b.*,
            s.bot_token AS secret_bot_token,
            s.webhook_secret AS secret_webhook_secret,
            s.app_secret AS secret_app_secret,
            s.verification_token AS secret_verification_token,
            s.encoding_aes_key AS secret_encoding_aes_key,
            s.robot_webhook_url AS secret_robot_webhook_url,
            s.email_password AS secret_email_password
     FROM channel_bridges b
     LEFT JOIN channel_secrets s ON s.channel_id = b.id
     WHERE b.id = ?`,
    channelId,
  );
}

function readSecrets(host: Pick<ChannelsHost, "one">, channelId: string): StoredChannelSecrets {
  const row = host.one<Row>("SELECT * FROM channel_secrets WHERE channel_id = ?", channelId);
  return {
    botToken: row ? asString(row.bot_token) : "",
    webhookSecret: row ? asString(row.webhook_secret) : "",
    appSecret: row ? asString(row.app_secret) : "",
    verificationToken: row ? asString(row.verification_token) : "",
    encodingAesKey: row ? asString(row.encoding_aes_key) : "",
    robotWebhookUrl: row ? asString(row.robot_webhook_url) : "",
    emailPassword: row ? asString(row.email_password) : "",
  };
}

function validateChannelTarget(host: Pick<ChannelsHost, "thread" | "room">, targetKind: ChannelTargetKind, targetId: string): string | null {
  if (!targetId) return "请选择目标会话或群聊";
  if (targetKind === "room") {
    const room = host.room(targetId);
    if (!room) return "目标群聊不存在";
    if (room.archivedAt) return "目标群聊已归档，请先恢复或更换目标";
    return null;
  }
  const thread = host.thread(targetId);
  if (!thread) return "目标会话不存在";
  if (thread.archivedAt) return "目标会话已归档，请先恢复或更换目标";
  return null;
}

function resolveTargetThreadId(host: Pick<ChannelsHost, "one" | "thread" | "room">, targetKind: ChannelTargetKind, targetId: string): string | null {
  if (targetKind === "thread") {
    const thread = host.thread(targetId);
    return thread && !thread.archivedAt ? thread.id : null;
  }
  const room = host.room(targetId);
  if (!room || room.archivedAt) return null;
  const activeTopic = host.one<Row>(
    "SELECT id FROM threads WHERE room_id = ? AND archived_at IS NULL ORDER BY updated_at DESC LIMIT 1",
    room.id,
  );
  if (activeTopic) return asString(activeTopic.id);
  const primary = host.thread(room.threadId);
  return primary && !primary.archivedAt ? primary.id : null;
}

function normalizeSecretPatch(secrets: unknown): ChannelSecretInput | null {
  if (secrets === undefined) return {};
  const record = asRecord(secrets);
  if (!record) return null;
  const out: ChannelSecretInput = {};
  for (const key of EMAIL_SECRET_KEYS) {
    if (record[key] === undefined) continue;
    if (typeof record[key] !== "string") return null;
    if (record[key].length > 512 || /[\r\n\0]/.test(record[key])) return null;
    out[key] = record[key].trim();
  }
  return out;
}

export function listChannels(host: Pick<ChannelsHost, "query" | "thread" | "room">): ChannelBridgeInfo[] {
  const rows = host.query<Row>(
    `SELECT b.*,
            s.bot_token AS secret_bot_token,
            s.webhook_secret AS secret_webhook_secret,
            s.app_secret AS secret_app_secret,
            s.verification_token AS secret_verification_token,
            s.encoding_aes_key AS secret_encoding_aes_key,
            s.robot_webhook_url AS secret_robot_webhook_url,
            s.email_password AS secret_email_password
     FROM channel_bridges b
     LEFT JOIN channel_secrets s ON s.channel_id = b.id
     ORDER BY b.created_at DESC`,
  );
  return rows.map((row) => bridgeFromRow(host, row));
}

export function emailPollRules(host: Pick<ChannelsHost, "query">): DaemonEmailPollRule[] {
  const rows = host.query<Row>(
    `SELECT b.*, s.email_password AS secret_email_password
     FROM channel_bridges b
     JOIN channel_secrets s ON s.channel_id = b.id
     WHERE b.kind = 'email' AND b.enabled = 1 AND s.email_password IS NOT NULL AND s.email_password != ''`,
  );
  const rules: DaemonEmailPollRule[] = [];
  for (const row of rows) {
    const emailConfig = parseStoredEmailConfig(row.config_json);
    const password = asString(row.secret_email_password);
    if (!emailConfig || !password) continue;
    let allowedSenders: string[] = [];
    try {
      const parsed = JSON.parse(asString(row.allowed_senders_json, "[]")) as unknown;
      allowedSenders = Array.isArray(parsed) ? parsed.filter((x): x is string => typeof x === "string") : [];
    } catch {
      allowedSenders = [];
    }
    rules.push({
      channelId: asString(row.id),
      name: asString(row.name),
      preset: emailConfig.preset,
      emailAddress: emailConfig.emailAddress,
      password,
      imapHost: emailConfig.imapHost,
      imapPort: emailConfig.imapPort,
      imapTls: emailConfig.imapTls,
      smtpHost: emailConfig.smtpHost,
      smtpPort: emailConfig.smtpPort,
      smtpTls: emailConfig.smtpTls,
      pollIntervalSec: emailConfig.pollIntervalSec,
      allowedSenders,
      lastSeenUid: asNumber(row.last_uid, 0),
    });
  }
  return rules;
}

export function syncEmailChannels(host: Pick<ChannelsHost, "query" | "syncEmailRules">): void {
  if (!host.syncEmailRules) return;
  host.syncEmailRules(emailPollRules(host));
}

function mergeStoredSecret(nextVal: string | undefined, prevVal: string): string | null {
  return nextVal !== undefined ? (nextVal || null) : (prevVal || null);
}

function saveChannelSecrets(host: ChannelsHost, channelId: string, patch: ChannelSecretInput, prev: StoredChannelSecrets | null, now: number): void {
  host.sql.exec(
    `INSERT INTO channel_secrets (
       channel_id, bot_token, webhook_secret, app_secret, verification_token,
       encoding_aes_key, robot_webhook_url, email_password, updated_at
     ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(channel_id) DO UPDATE SET
       bot_token = excluded.bot_token,
       webhook_secret = excluded.webhook_secret,
       app_secret = excluded.app_secret,
       verification_token = excluded.verification_token,
       encoding_aes_key = excluded.encoding_aes_key,
       robot_webhook_url = excluded.robot_webhook_url,
       email_password = excluded.email_password,
       updated_at = excluded.updated_at`,
    channelId,
    mergeStoredSecret(patch.botToken, prev?.botToken ?? ""),
    mergeStoredSecret(patch.webhookSecret, prev?.webhookSecret ?? ""),
    mergeStoredSecret(patch.appSecret, prev?.appSecret ?? ""),
    mergeStoredSecret(patch.verificationToken, prev?.verificationToken ?? ""),
    mergeStoredSecret(patch.encodingAesKey, prev?.encodingAesKey ?? ""),
    mergeStoredSecret(patch.robotWebhookUrl, prev?.robotWebhookUrl ?? ""),
    mergeStoredSecret(patch.emailPassword, prev?.emailPassword ?? ""),
    now,
  );
}

function resolveOptionalText(raw: unknown, fallback: string | undefined, stripAt = false): string | null {
  if (raw === null) return null;
  if (typeof raw === "string") {
    const val = stripAt ? raw.trim().replace(/^@/, "") : raw.trim();
    return val || null;
  }
  return fallback ?? null;
}

export function createChannel(host: ChannelsHost, body: unknown): Response {
  const record = asRecord(body);
  if (!record) return jsonResponse({ error: "通道配置格式无效" }, 400);
  const kind = record.kind;
  if (!isSupportedChannelKind(kind)) return jsonResponse({ error: "不支持的消息通道类型" }, 400);
  const name = typeof record.name === "string" ? record.name.trim() : "";
  if (!name || name.length > 80) return jsonResponse({ error: "通道名称需在 1-80 个字符内" }, 400);
  const targetKind: ChannelTargetKind = record.targetKind === "room" ? "room" : "thread";
  const targetId = typeof record.targetId === "string" ? record.targetId.trim() : "";
  const targetErr = validateChannelTarget(host, targetKind, targetId);
  if (targetErr) return jsonResponse({ error: targetErr }, 400);

  const allowedSenders = normalizeAllowedSenders(record.allowedSenders);
  if (!allowedSenders) return jsonResponse({ error: "发送者白名单必须为字符串数组" }, 400);
  const secrets = normalizeSecretPatch(record.secrets);
  if (!secrets) return jsonResponse({ error: "密钥字段格式无效" }, 400);

  let emailConfigJson: string | null = null;
  if (kind === "email") {
    const emailRes = normalizeEmailConfig(record.emailConfig);
    if (!emailRes.ok) return jsonResponse({ error: emailRes.error }, 400);
    emailConfigJson = JSON.stringify(emailRes.value);
  }

  const botUsername = resolveOptionalText(record.botUsername, undefined, true);
  const appId = resolveOptionalText(record.appId, undefined);
  const wecomAgentId = resolveOptionalText(record.wecomAgentId, undefined);
  const enabled = record.enabled !== false;
  const id = crypto.randomUUID();
  const now = Date.now();

  host.runTx(() => {
    host.sql.exec(
      `INSERT INTO channel_bridges (
         id, kind, name, enabled, target_kind, target_id, allowed_senders_json,
         bot_username, app_id, wecom_agent_id, config_json, created_at, updated_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      id,
      kind,
      name,
      enabled ? 1 : 0,
      targetKind,
      targetId,
      JSON.stringify(allowedSenders),
      botUsername,
      appId,
      wecomAgentId,
      emailConfigJson,
      now,
      now,
    );
    saveChannelSecrets(host, id, secrets, null, now);
  });

  const bridge = bridgeFromRow(host, queryBridgeRow(host, id)!);
  host.publish("channel.upsert", { channel: bridge });
  if (kind === "email") syncEmailChannels(host);
  return jsonResponse({ channel: bridge }, 201);
}

function resolveUpdatedFields(
  host: ChannelsHost,
  existing: ChannelBridgeInfo,
  record: Record<string, unknown>,
):
  | {
      ok: true;
      name: string;
      enabled: boolean;
      targetKind: ChannelTargetKind;
      targetId: string;
      allowedSenders: string[];
      botUsername: string | null;
      appId: string | null;
      wecomAgentId: string | null;
      emailConfigJson: string | null;
      secrets: ChannelSecretInput;
    }
  | { ok: false; error: string } {
  const name = record.name !== undefined ? (typeof record.name === "string" ? record.name.trim() : "") : existing.name;
  if (!name || name.length > 80) return { ok: false, error: "通道名称需在 1-80 个字符内" };
  const targetKind: ChannelTargetKind = record.targetKind === "room" || (record.targetKind === undefined && existing.targetKind === "room")
    ? "room"
    : "thread";
  const targetId = typeof record.targetId === "string" ? record.targetId.trim() : existing.targetId;
  const targetErr = validateChannelTarget(host, targetKind, targetId);
  if (targetErr) return { ok: false, error: targetErr };

  const allowedSenders = record.allowedSenders !== undefined
    ? normalizeAllowedSenders(record.allowedSenders)
    : existing.allowedSenders;
  if (!allowedSenders) return { ok: false, error: "发送者白名单必须为字符串数组" };
  const secrets = normalizeSecretPatch(record.secrets);
  if (!secrets) return { ok: false, error: "密钥字段格式无效" };

  let emailConfigJson: string | null = existing.emailConfig ? JSON.stringify(existing.emailConfig) : null;
  if (existing.kind === "email" && record.emailConfig !== undefined) {
    const emailRes = normalizeEmailConfig(record.emailConfig);
    if (!emailRes.ok) return { ok: false, error: emailRes.error };
    emailConfigJson = JSON.stringify(emailRes.value);
  }

  return {
    ok: true,
    name,
    enabled: record.enabled !== undefined ? record.enabled === true : existing.enabled,
    targetKind,
    targetId,
    allowedSenders,
    botUsername: resolveOptionalText(record.botUsername, existing.botUsername, true),
    appId: resolveOptionalText(record.appId, existing.appId),
    wecomAgentId: resolveOptionalText(record.wecomAgentId, existing.wecomAgentId),
    emailConfigJson,
    secrets,
  };
}

export function updateChannel(host: ChannelsHost, channelId: string, body: unknown): Response {
  const existingRow = queryBridgeRow(host, channelId);
  if (!existingRow) return jsonResponse({ error: "通道不存在" }, 404);
  const record = asRecord(body);
  if (!record) return jsonResponse({ error: "通道配置格式无效" }, 400);

  const existing = bridgeFromRow(host, existingRow);
  const resolved = resolveUpdatedFields(host, existing, record);
  if (!resolved.ok) return jsonResponse({ error: resolved.error }, 400);

  const now = Date.now();
  const prevSecrets = readSecrets(host, channelId);

  host.runTx(() => {
    host.sql.exec(
      `UPDATE channel_bridges
       SET name = ?, enabled = ?, target_kind = ?, target_id = ?, allowed_senders_json = ?,
           bot_username = ?, app_id = ?, wecom_agent_id = ?, config_json = ?, updated_at = ?
       WHERE id = ?`,
      resolved.name,
      resolved.enabled ? 1 : 0,
      resolved.targetKind,
      resolved.targetId,
      JSON.stringify(resolved.allowedSenders),
      resolved.botUsername,
      resolved.appId,
      resolved.wecomAgentId,
      resolved.emailConfigJson,
      now,
      channelId,
    );
    saveChannelSecrets(host, channelId, resolved.secrets, prevSecrets, now);
  });

  const bridge = bridgeFromRow(host, queryBridgeRow(host, channelId)!);
  host.publish("channel.upsert", { channel: bridge });
  if (bridge.kind === "email") syncEmailChannels(host);
  return jsonResponse({ channel: bridge });
}

export function deleteChannel(host: ChannelsHost, channelId: string): Response {
  const existingRow = queryBridgeRow(host, channelId);
  if (!existingRow) return jsonResponse({ error: "通道不存在" }, 404);
  const wasEmail = existingRow.kind === "email";
  host.runTx(() => {
    host.sql.exec("DELETE FROM channel_secrets WHERE channel_id = ?", channelId);
    host.sql.exec("DELETE FROM channel_deliveries WHERE channel_id = ?", channelId);
    host.sql.exec("DELETE FROM channel_bridges WHERE id = ?", channelId);
  });
  host.publish("channel.deleted", { channelId });
  if (wasEmail) syncEmailChannels(host);
  return jsonResponse({ deleted: channelId });
}

export function isSenderAllowed(allowedSenders: string[], senderId?: string, senderLabel?: string): boolean {
  if (allowedSenders.length === 0) return true;
  const normalizedAllowed = new Set(allowedSenders.map((entry) => entry.trim().replace(/^@/, "").toLowerCase()).filter(Boolean));
  const candidates = [senderId, senderLabel]
    .filter((entry): entry is string => typeof entry === "string" && entry.trim().length > 0)
    .map((entry) => entry.trim().replace(/^@/, "").toLowerCase());
  return candidates.some((item) => normalizedAllowed.has(item));
}

function frameExternalInboundMessage(kind: ChannelKind, bridgeId: string, parsed: ParsedChannelInbound): string {
  const label = channelKindLabel(kind);
  const senderLabel = parsed.senderLabel || parsed.senderId || "外部用户";
  if (kind === "email") {
    return [
      `[来自邮箱 · ${senderLabel}]`,
      `<external-email channel="${bridgeId}" from="${parsed.chatId ?? ""}" subject="${parsed.subject ?? ""}">`,
      parsed.text ?? "",
      "</external-email>",
    ].join("\n");
  }
  return [
    `[来自 ${label} · ${senderLabel}]`,
    `<external-message channel="${bridgeId}" chat="${parsed.chatId ?? ""}">`,
    parsed.text ?? "",
    "</external-message>",
  ].join("\n");
}

function recordBridgeError(host: Pick<ChannelsHost, "sql" | "one" | "publish" | "thread" | "room">, channelId: string, error: string | null): void {
  const now = Date.now();
  host.sql.exec("UPDATE channel_bridges SET last_event_at = ?, last_error = ?, updated_at = ? WHERE id = ?", now, error, now, channelId);
  const fresh = queryBridgeRow(host, channelId);
  if (fresh) host.publish("channel.upsert", { channel: bridgeFromRow(host, fresh) });
}

async function dispatchInboundToThread(
  host: ChannelsHost,
  bridge: ChannelBridgeInfo,
  parsed: ParsedChannelInbound,
): Promise<{ ok: true; duplicate?: boolean; turnId?: string; threadId: string } | { ok: false; status: number; error: string }> {
  const targetThreadId = resolveTargetThreadId(host, bridge.targetKind, bridge.targetId);
  if (!targetThreadId) {
    return { ok: false, status: 409, error: "通道目标会话或群聊不可用（不存在或已归档）" };
  }

  const eventId = parsed.eventId?.trim();
  if (eventId) {
    const existing = host.one<Row>(
      "SELECT id, turn_id FROM channel_deliveries WHERE channel_id = ? AND external_event_id = ?",
      bridge.id,
      eventId,
    );
    if (existing) {
      return { ok: true, duplicate: true, turnId: existing.turn_id ? asString(existing.turn_id) : undefined, threadId: targetThreadId };
    }
  }

  const deliveryId = crypto.randomUUID();
  const now = Date.now();
  const framedText = frameExternalInboundMessage(bridge.kind, bridge.id, parsed);
  const postRes = await host.dispatchMessage(targetThreadId, { text: framedText, sendId: `ch:${deliveryId}` });

  if (!postRes.ok) {
    let errMsg = `消息投递失败（${postRes.status}）`;
    try {
      const payload = (await postRes.json()) as { error?: unknown };
      if (typeof payload.error === "string" && payload.error) errMsg = payload.error;
    } catch {
      // ignore non-json error body
    }
    recordBridgeError(host, bridge.id, errMsg);
    return { ok: false, status: postRes.status, error: errMsg };
  }

  let turnId: string | undefined;
  try {
    const payload = (await postRes.json()) as { turn?: { id?: string }; turns?: Array<{ id?: string }> };
    turnId = payload.turn?.id ?? payload.turns?.[0]?.id;
  } catch {
    turnId = undefined;
  }

  host.sql.exec(
    `INSERT OR IGNORE INTO channel_deliveries (
      id, channel_id, external_event_id, external_chat_id, external_message_id, external_sender_id,
      reply_url, external_subject, thread_id, turn_id, status, created_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?)`,
    deliveryId,
    bridge.id,
    eventId ?? null,
    parsed.chatId ?? "",
    parsed.messageId ?? null,
    parsed.senderId ?? null,
    parsed.replyUrl ?? null,
    parsed.subject ?? null,
    targetThreadId,
    turnId ?? null,
    now,
    now,
  );
  recordBridgeError(host, bridge.id, null);
  return { ok: true, ...(turnId ? { turnId } : {}), threadId: targetThreadId };
}

async function processJsonWebhook(
  kind: "telegram" | "feishu" | "dingtalk",
  request: Request,
  rawBody: string,
  bridge: ChannelBridgeInfo,
  secrets: StoredChannelSecrets,
): Promise<{ ok: true; parsed: ParsedChannelInbound } | { ok: false; status: number; error: string }> {
  let payload: Record<string, unknown> | null = null;
  try {
    payload = asRecord(JSON.parse(rawBody));
  } catch {
    return { ok: false, status: 400, error: "Webhook JSON 格式无效" };
  }
  if (!payload) return { ok: false, status: 400, error: "Webhook 请求体必须是对象" };

  if (kind === "telegram") {
    const auth = verifyTelegramSecretToken(request, secrets.webhookSecret);
    return auth.ok ? { ok: true, parsed: parseTelegramUpdate(payload) } : auth;
  }
  if (kind === "feishu") {
    const auth = await verifyFeishuWebhookRequest(request, rawBody, payload, {
      verificationToken: secrets.verificationToken,
      appSecret: secrets.appSecret,
    });
    return auth.ok ? { ok: true, parsed: parseFeishuWebhookPayload(payload) } : auth;
  }
  const auth = await verifyDingTalkWebhookRequest(request, secrets.appSecret);
  return auth.ok ? { ok: true, parsed: parseDingTalkWebhookPayload(payload) } : auth;
}

export async function handleChannelWebhook(
  host: ChannelsHost,
  expectedKind: ChannelKind,
  channelId: string,
  request: Request,
): Promise<Response> {
  const row = queryBridgeRow(host, channelId);
  if (!row) return jsonResponse({ error: "通道不存在" }, 404);
  const bridge = bridgeFromRow(host, row);
  if (bridge.kind !== expectedKind || expectedKind === "email") {
    return jsonResponse({ error: "通道类型与 Webhook 路径不匹配" }, 404);
  }
  if (!bridge.enabled) return jsonResponse({ error: "通道已停用" }, 403);

  const secrets = readSecrets(host, channelId);
  const url = new URL(request.url);
  if (expectedKind === "wecom" && request.method === "GET") {
    const challenge = await verifyWeComGetChallenge(url, {
      verificationToken: secrets.verificationToken,
      encodingAesKey: secrets.encodingAesKey,
      corpId: bridge.appId ?? "",
    });
    if (!challenge.ok) return jsonResponse({ error: challenge.error }, challenge.status);
    return new Response(challenge.plainText, {
      status: 200,
      headers: { "content-type": "text/plain; charset=utf-8" },
    });
  }

  const rawBody = await request.text();
  if (new TextEncoder().encode(rawBody).length > MAX_WEBHOOK_BYTES) {
    return jsonResponse({ error: "Webhook 负载过大" }, 413);
  }

  const verified = expectedKind === "wecom"
    ? await verifyAndParseWeComPost(url, rawBody, {
        verificationToken: secrets.verificationToken,
        encodingAesKey: secrets.encodingAesKey,
        corpId: bridge.appId ?? "",
      })
    : await processJsonWebhook(expectedKind, request, rawBody, bridge, secrets);

  if (!verified.ok) return jsonResponse({ error: verified.error }, verified.status);
  const parsed = verified.parsed;
  if (parsed.kind === "challenge") return jsonResponse({ challenge: parsed.challenge });
  if (parsed.kind === "ignore") return jsonResponse({ ok: true, ignored: parsed.reason ?? "ignored" });
  if (!isSenderAllowed(bridge.allowedSenders, parsed.senderId, parsed.senderLabel)) {
    return jsonResponse({ ok: true, ignored: "sender_not_allowed" });
  }

  const dispatch = await dispatchInboundToThread(host, bridge, parsed);
  if (!dispatch.ok) return jsonResponse({ error: dispatch.error }, dispatch.status);
  return jsonResponse({
    ok: true,
    duplicate: Boolean(dispatch.duplicate),
    threadId: dispatch.threadId,
    ...(dispatch.turnId ? { turnId: dispatch.turnId } : {}),
  });
}

function collectMissingFields(bridge: ChannelBridgeInfo): string[] {
  const missing: string[] = [];
  if (bridge.kind === "telegram") {
    if (!bridge.secretConfigured.botToken) missing.push("Bot Token");
    if (!bridge.secretConfigured.webhookSecret) missing.push("Webhook Secret");
  } else if (bridge.kind === "feishu") {
    if (!bridge.appId) missing.push("App ID");
    if (!bridge.secretConfigured.appSecret) missing.push("App Secret");
    if (!bridge.secretConfigured.verificationToken) missing.push("Verification Token");
  } else if (bridge.kind === "dingtalk") {
    if (!bridge.secretConfigured.appSecret) missing.push("App Secret（用于回调验签）");
  } else if (bridge.kind === "wecom") {
    if (!bridge.appId) missing.push("企业 CorpID");
    if (!bridge.secretConfigured.verificationToken) missing.push("回调 Token");
    if (!bridge.secretConfigured.encodingAesKey) missing.push("EncodingAESKey");
  } else if (bridge.kind === "email") {
    if (!bridge.emailConfig?.emailAddress) missing.push("邮箱地址");
    if (!bridge.secretConfigured.emailPassword) missing.push("邮箱授权码");
  }
  return missing;
}

export async function testChannelBridge(
  host: ChannelsHost,
  channelId: string,
  body: unknown,
): Promise<Response> {
  const row = queryBridgeRow(host, channelId);
  if (!row) return jsonResponse({ error: "通道不存在" }, 404);
  const bridge = bridgeFromRow(host, row);
  const input = (asRecord(body) ?? {}) as ChannelInboundTestInput;
  const mode = input.mode === "dispatch" ? "dispatch" : "dry_run";
  const targetThreadId = resolveTargetThreadId(host, bridge.targetKind, bridge.targetId);
  if (!targetThreadId) return jsonResponse({ error: "目标会话或群聊不可用（不存在或已归档）" }, 409);

  if (mode === "dry_run") {
    const missing = collectMissingFields(bridge);
    if (bridge.kind === "email" && missing.length === 0 && host.testEmailConnection && bridge.emailConfig) {
      const secrets = readSecrets(host, channelId);
      const probe = await host.testEmailConnection({
        emailAddress: bridge.emailConfig.emailAddress,
        password: secrets.emailPassword,
        imapHost: bridge.emailConfig.imapHost,
        imapPort: bridge.emailConfig.imapPort,
        imapTls: bridge.emailConfig.imapTls,
        smtpHost: bridge.emailConfig.smtpHost,
        smtpPort: bridge.emailConfig.smtpPort,
        smtpTls: bridge.emailConfig.smtpTls,
      });
      if (!probe.ok) return jsonResponse({ error: probe.error || probe.message }, 502);
      return jsonResponse({ ok: true, mode: "dry_run", targetThreadId, message: probe.message } satisfies ChannelInboundTestResult);
    }
    return jsonResponse({
      ok: true,
      mode: "dry_run",
      targetThreadId,
      message: missing.length === 0
        ? "通道配置与目标会话就绪。"
        : `目标会话就绪；线上双向收发仍需补充：${missing.join("、")}`,
    } satisfies ChannelInboundTestResult);
  }

  const label = channelKindLabel(bridge.kind);
  const text = typeof input.text === "string" && input.text.trim()
    ? input.text.trim()
    : `通道自检：来自 ${label}（${bridge.name}）的测试消息。`;
  const senderId = typeof input.senderId === "string" && input.senderId.trim() ? input.senderId.trim() : "channel-selftest";
  const chatId = typeof input.chatId === "string" && input.chatId.trim() ? input.chatId.trim() : "selftest-chat";
  const dispatch = await dispatchInboundToThread(host, bridge, {
    kind: "message",
    eventId: `test:${crypto.randomUUID()}`,
    chatId,
    senderId,
    senderLabel: `${senderId}（模拟测试）`,
    subject: bridge.kind === "email" ? "Zoo World 邮箱自检" : undefined,
    text,
  });
  if (!dispatch.ok) return jsonResponse({ error: dispatch.error }, dispatch.status);
  return jsonResponse({
    ok: true,
    mode: "dispatch",
    targetThreadId: dispatch.threadId,
    ...(dispatch.turnId ? { turnId: dispatch.turnId } : {}),
    message: "已注入模拟入站消息并触发机器人响应。",
  } satisfies ChannelInboundTestResult);
}

export async function handleDaemonEmailInbound(
  host: ChannelsHost,
  payload: { channelId: string; emails: DaemonEmailInboundItem[]; maxUid: number },
): Promise<void> {
  const row = queryBridgeRow(host, payload.channelId);
  if (!row || row.kind !== "email") return;
  const bridge = bridgeFromRow(host, row);
  if (!bridge.enabled) return;

  if (payload.maxUid > asNumber(row.last_uid, 0)) {
    host.sql.exec("UPDATE channel_bridges SET last_uid = ?, updated_at = ? WHERE id = ?", payload.maxUid, Date.now(), bridge.id);
  }

  for (const mail of payload.emails) {
    if (!isSenderAllowed(bridge.allowedSenders, mail.fromAddress, mail.fromName)) continue;
    const routedBridge = resolveEmailRoutingBridge(host, bridge, mail);
    const attachNote = mail.attachmentNames.length > 0 ? `\n\n[邮件附件：${mail.attachmentNames.join(", ")}]` : "";
    const parsed: ParsedChannelInbound = {
      kind: "message",
      eventId: `mail:${mail.uid}:${mail.messageId || mail.fromAddress}`,
      chatId: mail.fromAddress,
      messageId: mail.messageId || String(mail.uid),
      senderId: mail.fromAddress,
      senderLabel: mail.fromName ? `${mail.fromName} <${mail.fromAddress}>` : mail.fromAddress,
      subject: mail.subject || "（无主题）",
      text: `主题：${mail.subject || "（无主题）"}\n${mail.text}${attachNote}`,
    };
    await dispatchInboundToThread(host, routedBridge, parsed);
  }
}

/** 类 Dotmail：按邮件主题关键字 / [标签] / +tag 自动将入站邮件路由给指定群聊或伙伴专属会话。 */
export function resolveEmailRoutingBridge(
  host: Pick<ChannelsHost, "one" | "room" | "thread">,
  bridge: ChannelBridgeInfo,
  mail: Pick<DaemonEmailInboundItem, "subject" | "text" | "fromAddress">,
): ChannelBridgeInfo {
  const rules = bridge.emailConfig?.routingRules;
  if (!rules || rules.length === 0) return bridge;
  const haystack = `${mail.subject ?? ""}\n${(mail.text ?? "").slice(0, 180)}`.toLowerCase();
  for (const rule of rules) {
    const needle = rule.match.trim().toLowerCase();
    if (!needle || !haystack.includes(needle)) continue;
    if (rule.targetKind === "room") {
      const r = host.room(rule.targetId);
      if (r) return { ...bridge, targetKind: "room", targetId: r.id };
    } else {
      const existing = host.one<Row>(
        "SELECT id FROM threads WHERE bot_id = ? AND kind = 'direct' AND archived_at IS NULL ORDER BY updated_at DESC LIMIT 1",
        rule.targetId,
      );
      if (existing?.id) return { ...bridge, targetKind: "thread", targetId: asString(existing.id) };
    }
  }
  return bridge;
}

export function handleDaemonEmailSendResult(
  host: Pick<ChannelsHost, "sql" | "one" | "publish" | "thread" | "room">,
  payload: { deliveryId: string; channelId: string; ok: boolean; error?: string },
): void {
  const now = Date.now();
  if (payload.ok) {
    host.sql.exec("UPDATE channel_deliveries SET status = 'replied', error = NULL, updated_at = ? WHERE id = ?", now, payload.deliveryId);
    recordBridgeError(host, payload.channelId, null);
  } else {
    const err = payload.error || "SMTP 发信失败";
    host.sql.exec("UPDATE channel_deliveries SET status = 'failed', error = ?, updated_at = ? WHERE id = ?", err, now, payload.deliveryId);
    recordBridgeError(host, payload.channelId, err);
  }
}

async function dispatchPlatformOutbound(
  host: Pick<ChannelsHost, "sendEmailReply">,
  kind: ChannelKind,
  delivery: Row,
  secrets: StoredChannelSecrets,
  chatId: string,
  outboundText: string,
  fetchFn: typeof fetch,
): Promise<{ ok: true; asyncPending?: boolean } | { ok: false; error?: string; ignored?: boolean }> {
  if (kind === "telegram") {
    if (!secrets.botToken) return { ok: false, ignored: true };
    const replyTo = delivery.external_message_id ? asString(delivery.external_message_id) : undefined;
    return sendTelegramReply(secrets.botToken, chatId, outboundText, replyTo, fetchFn);
  }
  if (kind === "feishu") {
    const appId = asString(delivery.bridge_app_id);
    if (!appId || !secrets.appSecret) return { ok: false, ignored: true };
    return sendFeishuReply(appId, secrets.appSecret, chatId, outboundText, fetchFn);
  }
  if (kind === "dingtalk") {
    const targetUrl = (delivery.reply_url ? asString(delivery.reply_url) : "") || secrets.robotWebhookUrl;
    if (!targetUrl) return { ok: false, ignored: true };
    return sendDingTalkReply(targetUrl, outboundText, secrets.appSecret || undefined, fetchFn);
  }
  if (kind === "wecom") {
    return sendWeComReply(
      {
        corpId: asString(delivery.bridge_app_id),
        appSecret: secrets.appSecret,
        agentId: asString(delivery.bridge_wecom_agent_id),
        robotWebhookUrl: secrets.robotWebhookUrl,
        toUser: chatId,
        text: outboundText,
      },
      fetchFn,
    );
  }
  const emailCfg = parseStoredEmailConfig(delivery.bridge_config_json);
  if (!emailCfg || !emailCfg.autoReply || !secrets.emailPassword || !host.sendEmailReply) {
    return { ok: false, ignored: true };
  }
  const origSubject = delivery.external_subject ? asString(delivery.external_subject) : "回复";
  const replySubject = /^re:/i.test(origSubject) ? origSubject : `Re: ${origSubject}`;
  const sent = host.sendEmailReply({
    deliveryId: asString(delivery.id),
    channelId: asString(delivery.channel_id),
    to: chatId,
    subject: replySubject,
    text: outboundText,
    inReplyTo: delivery.external_message_id ? asString(delivery.external_message_id) : undefined,
    config: {
      emailAddress: emailCfg.emailAddress,
      password: secrets.emailPassword,
      smtpHost: emailCfg.smtpHost,
      smtpPort: emailCfg.smtpPort,
      smtpTls: emailCfg.smtpTls,
    },
  });
  return sent ? { ok: true, asyncPending: true } : { ok: false, error: "本地执行机离线，无法发送邮件回执" };
}

export async function notifyChannelTurnFinished(
  host: Pick<ChannelsHost, "sql" | "one" | "publish" | "thread" | "room" | "sendEmailReply">,
  turnId: string,
  status: "completed" | "failed" | "cancelled",
  error?: string,
  fetchFn: typeof fetch = fetch,
): Promise<void> {
  const delivery = host.one<Row>(
    `SELECT d.*, b.kind AS bridge_kind, b.enabled AS bridge_enabled,
            b.app_id AS bridge_app_id, b.wecom_agent_id AS bridge_wecom_agent_id, b.config_json AS bridge_config_json
     FROM channel_deliveries d
     JOIN channel_bridges b ON b.id = d.channel_id
     WHERE d.turn_id = ? AND d.status = 'pending'
     LIMIT 1`,
    turnId,
  );
  if (!delivery) return;
  const deliveryId = asString(delivery.id);
  const channelId = asString(delivery.channel_id);
  const now = Date.now();
  const assistantRow = host.one<Row>(
    "SELECT text FROM messages WHERE turn_id = ? AND role = 'assistant' ORDER BY created_at DESC LIMIT 1",
    turnId,
  );
  const assistantText = assistantRow ? asString(assistantRow.text).trim() : "";
  const outboundText = status === "completed"
    ? (assistantText || "任务已完成（无文本输出）。")
    : `任务${status === "cancelled" ? "已取消" : "执行失败"}${error ? `：${error.slice(0, 200)}` : "。"}`;

  const chatId = asString(delivery.external_chat_id);
  if (!chatId || chatId === "selftest-chat" || asNumber(delivery.bridge_enabled, 1) !== 1) {
    host.sql.exec("UPDATE channel_deliveries SET status = 'ignored', updated_at = ? WHERE id = ?", now, deliveryId);
    return;
  }

  const secrets = readSecrets(host, channelId);
  const kind: ChannelKind = isSupportedChannelKind(delivery.bridge_kind) ? delivery.bridge_kind : "telegram";
  const result = await dispatchPlatformOutbound(host, kind, delivery, secrets, chatId, outboundText, fetchFn);
  if (result.ok && result.asyncPending) return;

  const doneAt = Date.now();
  if (result.ok) {
    host.sql.exec("UPDATE channel_deliveries SET status = 'replied', error = NULL, updated_at = ? WHERE id = ?", doneAt, deliveryId);
    recordBridgeError(host, channelId, null);
  } else if (result.ignored) {
    host.sql.exec("UPDATE channel_deliveries SET status = 'ignored', updated_at = ? WHERE id = ?", doneAt, deliveryId);
  } else {
    host.sql.exec("UPDATE channel_deliveries SET status = 'failed', error = ?, updated_at = ? WHERE id = ?", result.error ?? "回传失败", doneAt, deliveryId);
    recordBridgeError(host, channelId, result.error ?? "回传失败");
  }
}

export async function broadcastBriefToEnabledChannels(
  host: Pick<ChannelsHost, "sql" | "query" | "one" | "sendEmailReply">,
  text: string,
  fetchFn: typeof fetch = fetch,
): Promise<string[]> {
  const bridges = host.query<Row>("SELECT * FROM channel_bridges WHERE enabled = 1");
  const delivered: string[] = [];
  for (const bridge of bridges) {
    const channelId = asString(bridge.id);
    const kind: ChannelKind = isSupportedChannelKind(bridge.kind) ? bridge.kind : "telegram";
    const secrets = readSecrets(host, channelId);
    const lastDelivery = host.one<Row>(
      `SELECT external_chat_id, external_message_id, external_subject, reply_url
       FROM channel_deliveries
       WHERE channel_id = ? AND external_chat_id != '' AND external_chat_id != 'selftest-chat'
       ORDER BY updated_at DESC LIMIT 1`,
      channelId,
    );
    const chatId = lastDelivery
      ? asString(lastDelivery.external_chat_id)
      : ((kind === "dingtalk" || kind === "wecom") && secrets.robotWebhookUrl ? "broadcast" : "");
    if (!chatId) continue;

    const syntheticRow: Row = {
      id: `brief-${channelId}-${Date.now()}`,
      channel_id: channelId,
      bridge_app_id: bridge.app_id ?? "",
      bridge_wecom_agent_id: bridge.wecom_agent_id ?? "",
      bridge_config_json: bridge.config_json ?? "{}",
      reply_url: lastDelivery?.reply_url ?? "",
      external_message_id: lastDelivery?.external_message_id ?? "",
      external_subject: "Zoo World 每日简报",
    };
    try {
      const res = await dispatchPlatformOutbound(host, kind, syntheticRow, secrets, chatId, text, fetchFn);
      if (res.ok) delivered.push(`${asString(bridge.name, kind)}(${kind})`);
    } catch {
      // 简报投递失败不影响其他通道或主报警环路
    }
  }
  return delivered;
}
