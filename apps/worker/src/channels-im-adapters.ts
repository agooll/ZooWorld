import type { ChannelKind } from "../../../packages/protocol/src/index.ts";

const FEISHU_TIMESTAMP_WINDOW_SEC = 600;
const DINGTALK_TIMESTAMP_WINDOW_MS = 3600 * 1000;
const OUTBOUND_CHUNK_LIMIT = 3900;
const OUTBOUND_MAX_CHUNKS = 5;

export interface ParsedChannelInbound {
  kind: "message" | "challenge" | "ignore";
  challenge?: string;
  challengePlainText?: string;
  reason?: string;
  eventId?: string;
  chatId?: string;
  messageId?: string;
  senderId?: string;
  senderLabel?: string;
  subject?: string;
  replyUrl?: string;
  text?: string;
}

export function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

export function asIdString(value: unknown): string {
  return typeof value === "number" || typeof value === "string" ? String(value) : "";
}

export function timingSafeEqualText(left: string, right: string): boolean {
  const enc = new TextEncoder();
  const a = enc.encode(left);
  const b = enc.encode(right);
  const maxLen = Math.max(a.length, b.length);
  let diff = a.length ^ b.length;
  for (let i = 0; i < maxLen; i += 1) {
    diff |= (a[i] ?? 0) ^ (b[i] ?? 0);
  }
  return diff === 0;
}

async function digestHex(algo: "SHA-1" | "SHA-256", text: string): Promise<string> {
  const digest = await crypto.subtle.digest(algo, new TextEncoder().encode(text));
  return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}

async function hmacSha256Base64(secret: string, payload: string): Promise<string> {
  const enc = new TextEncoder();
  const key = await crypto.subtle.importKey(
    "raw",
    enc.encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const sig = await crypto.subtle.sign("HMAC", key, enc.encode(payload));
  let binary = "";
  for (const byte of new Uint8Array(sig)) binary += String.fromCharCode(byte);
  return btoa(binary);
}

function decodeBase64Bytes(b64: string): Uint8Array {
  const binary = atob(b64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

export function extractXmlTag(xml: string, tagName: string): string {
  const re = new RegExp(`<${tagName}>(?:<!\\[CDATA\\[([\\s\\S]*?)\\]\\]>|([\\s\\S]*?))</${tagName}>`, "i");
  const match = xml.match(re);
  if (!match) return "";
  return (match[1] ?? match[2] ?? "").trim();
}

export async function decryptWeComAesPayload(
  encodingAesKey: string,
  cipherBase64: string,
  expectedCorpId?: string,
): Promise<string> {
  const aesKeyBytes = decodeBase64Bytes(`${encodingAesKey.trim()}=`);
  if (aesKeyBytes.length !== 32) {
    throw new Error("WeCom EncodingAESKey 长度无效（需 43 位 Base64）");
  }
  const cipherBytes = decodeBase64Bytes(cipherBase64.trim());
  if (cipherBytes.length < 16 || cipherBytes.length % 16 !== 0) {
    throw new Error("WeCom 密文长度无效");
  }

  const key = await crypto.subtle.importKey("raw", new Uint8Array(aesKeyBytes), { name: "AES-CBC" }, false, ["encrypt", "decrypt"]);
  const origIv = new Uint8Array(aesKeyBytes.subarray(0, 16));
  const lastBlock = new Uint8Array(cipherBytes.subarray(cipherBytes.length - 16));
  // WebCrypto AES-CBC always expects 16-byte PKCS#7 padding; WeCom uses 32-byte PKCS#7.
  // Appending E_K(lastBlock XOR 0x10..0x10) gives WebCrypto a valid final 16-byte pad block
  // so blocks 0..k-1 are returned intact for manual 32-byte unpadding.
  const synthPadBlock = new Uint8Array(
    await crypto.subtle.encrypt({ name: "AES-CBC", iv: lastBlock }, key, new Uint8Array(0)),
  ).subarray(0, 16);

  const extended = new Uint8Array(cipherBytes.length + 16);
  extended.set(cipherBytes, 0);
  extended.set(synthPadBlock, cipherBytes.length);

  const plainBytes = new Uint8Array(await crypto.subtle.decrypt({ name: "AES-CBC", iv: origIv }, key, extended));
  if (plainBytes.length === 0) throw new Error("WeCom 明文解密为空");

  const pad = plainBytes[plainBytes.length - 1]!;
  if (pad < 1 || pad > 32 || pad > plainBytes.length) {
    throw new Error("WeCom PKCS#7 填充校验失败");
  }
  const unpadded = plainBytes.subarray(0, plainBytes.length - pad);
  if (unpadded.length < 20) throw new Error("WeCom 消息头不完整");

  const view = new DataView(unpadded.buffer, unpadded.byteOffset, unpadded.byteLength);
  const msgLen = view.getUint32(16, false);
  if (20 + msgLen > unpadded.length) throw new Error("WeCom 消息体长度越界");

  const decoder = new TextDecoder();
  const content = decoder.decode(unpadded.subarray(20, 20 + msgLen));
  const receiveCorpId = decoder.decode(unpadded.subarray(20 + msgLen));
  if (expectedCorpId && receiveCorpId !== expectedCorpId) {
    throw new Error("WeCom CorpID 不匹配");
  }
  return content;
}

export function verifyTelegramSecretToken(request: Request, configuredSecret: string): { ok: true } | { ok: false; status: number; error: string } {
  if (!configuredSecret) {
    return { ok: false, status: 403, error: "未配置 Telegram Webhook Secret，已拒绝入站请求" };
  }
  const provided = request.headers.get("x-telegram-bot-api-secret-token") ?? "";
  if (!provided || !timingSafeEqualText(provided, configuredSecret)) {
    return { ok: false, status: 401, error: "Telegram Webhook Secret 校验失败" };
  }
  return { ok: true };
}

export async function verifyFeishuWebhookRequest(
  request: Request,
  rawBody: string,
  payload: Record<string, unknown>,
  secrets: { verificationToken: string; appSecret: string },
): Promise<{ ok: true } | { ok: false; status: number; error: string }> {
  if (typeof payload.encrypt === "string" && payload.encrypt.trim()) {
    return { ok: false, status: 400, error: "暂不支持 Feishu 事件密文负载，请在开放平台关闭 Encrypt Key 或仅保留 Verification Token" };
  }
  if (!secrets.verificationToken) {
    return { ok: false, status: 403, error: "未配置 Feishu Verification Token，已拒绝入站请求" };
  }

  const headerObj = asRecord(payload.header);
  const bodyToken = typeof headerObj?.token === "string"
    ? headerObj.token
    : (typeof payload.token === "string" ? payload.token : "");
  if (!bodyToken || !timingSafeEqualText(bodyToken, secrets.verificationToken)) {
    return { ok: false, status: 401, error: "Feishu Verification Token 校验失败" };
  }

  const sig = request.headers.get("x-lark-signature") ?? "";
  if (!sig) return { ok: true };

  const timestamp = request.headers.get("x-lark-request-timestamp") ?? "";
  const nonce = request.headers.get("x-lark-request-nonce") ?? "";
  const tsSec = Number(timestamp);
  const nowSec = Math.floor(Date.now() / 1000);
  if (!Number.isFinite(tsSec) || Math.abs(nowSec - tsSec) > FEISHU_TIMESTAMP_WINDOW_SEC) {
    return { ok: false, status: 401, error: "Feishu 签名时间戳已过期" };
  }
  for (const candidate of [secrets.verificationToken, secrets.appSecret].filter(Boolean)) {
    const expected = await digestHex("SHA-256", `${timestamp}${nonce}${candidate}${rawBody}`);
    if (timingSafeEqualText(sig.toLowerCase(), expected.toLowerCase())) return { ok: true };
  }
  return { ok: false, status: 401, error: "Feishu 请求签名校验失败" };
}

export async function verifyDingTalkWebhookRequest(
  request: Request,
  appSecret: string,
): Promise<{ ok: true } | { ok: false; status: number; error: string }> {
  if (!appSecret) {
    return { ok: false, status: 403, error: "未配置钉钉 AppSecret，已拒绝入站回调" };
  }
  const timestamp = request.headers.get("timestamp") ?? "";
  const sign = request.headers.get("sign") ?? "";
  const tsMs = Number(timestamp);
  if (!timestamp || !sign || !Number.isFinite(tsMs) || Math.abs(Date.now() - tsMs) > DINGTALK_TIMESTAMP_WINDOW_MS) {
    return { ok: false, status: 401, error: "钉钉签名或时间戳校验失败" };
  }
  const expectedSign = await hmacSha256Base64(appSecret, `${timestamp}\n${appSecret}`);
  if (!timingSafeEqualText(sign, expectedSign)) {
    return { ok: false, status: 401, error: "钉钉请求 HMAC 签名不匹配" };
  }
  return { ok: true };
}

export async function verifyWeComGetChallenge(
  url: URL,
  secrets: { verificationToken: string; encodingAesKey: string; corpId: string },
): Promise<{ ok: true; plainText: string } | { ok: false; status: number; error: string }> {
  if (!secrets.verificationToken || !secrets.encodingAesKey || !secrets.corpId) {
    return { ok: false, status: 403, error: "未完整配置企业微信 CorpID / Token / EncodingAESKey" };
  }
  const sig = url.searchParams.get("msg_signature") ?? "";
  const timestamp = url.searchParams.get("timestamp") ?? "";
  const nonce = url.searchParams.get("nonce") ?? "";
  const echostr = url.searchParams.get("echostr") ?? "";
  if (!sig || !timestamp || !nonce || !echostr) {
    return { ok: false, status: 400, error: "缺少企业微信验证参数" };
  }
  const expected = await digestHex("SHA-1", [secrets.verificationToken, timestamp, nonce, echostr].sort().join(""));
  if (!timingSafeEqualText(sig.toLowerCase(), expected.toLowerCase())) {
    return { ok: false, status: 401, error: "企业微信 URL 验证签名失败" };
  }
  try {
    const plainText = await decryptWeComAesPayload(secrets.encodingAesKey, echostr, secrets.corpId);
    return { ok: true, plainText };
  } catch (err) {
    return { ok: false, status: 401, error: err instanceof Error ? err.message : "企业微信解密失败" };
  }
}

export async function verifyAndParseWeComPost(
  url: URL,
  rawBody: string,
  secrets: { verificationToken: string; encodingAesKey: string; corpId: string },
): Promise<{ ok: true; parsed: ParsedChannelInbound } | { ok: false; status: number; error: string }> {
  if (!secrets.verificationToken || !secrets.encodingAesKey || !secrets.corpId) {
    return { ok: false, status: 403, error: "未完整配置企业微信 CorpID / Token / EncodingAESKey" };
  }
  const sig = url.searchParams.get("msg_signature") ?? "";
  const timestamp = url.searchParams.get("timestamp") ?? "";
  const nonce = url.searchParams.get("nonce") ?? "";
  const encrypt = extractXmlTag(rawBody, "Encrypt");
  if (!sig || !timestamp || !nonce || !encrypt) {
    return { ok: false, status: 400, error: "缺少企业微信加密消息签名参数" };
  }
  const expected = await digestHex("SHA-1", [secrets.verificationToken, timestamp, nonce, encrypt].sort().join(""));
  if (!timingSafeEqualText(sig.toLowerCase(), expected.toLowerCase())) {
    return { ok: false, status: 401, error: "企业微信消息签名校验失败" };
  }
  let decryptedXml = "";
  try {
    decryptedXml = await decryptWeComAesPayload(secrets.encodingAesKey, encrypt, secrets.corpId);
  } catch (err) {
    return { ok: false, status: 401, error: err instanceof Error ? err.message : "企业微信消息解密失败" };
  }
  return { ok: true, parsed: parseWeComDecryptedXml(decryptedXml) };
}

function parseWeComDecryptedXml(xml: string): ParsedChannelInbound {
  const msgType = extractXmlTag(xml, "MsgType").toLowerCase();
  const fromUser = extractXmlTag(xml, "FromUserName");
  const msgId = extractXmlTag(xml, "MsgId");
  const createTime = extractXmlTag(xml, "CreateTime");
  if (!fromUser) return { kind: "ignore", reason: "missing_sender" };

  let text = "";
  if (msgType === "text") {
    text = extractXmlTag(xml, "Content");
  } else if (msgType === "image") {
    text = "[企业微信图片]";
  } else if (msgType === "file" || msgType === "voice" || msgType === "video") {
    const fileName = extractXmlTag(xml, "FileName");
    text = `[企业微信${msgType === "file" ? "文件" : msgType === "voice" ? "语音" : "视频"}${fileName ? `: ${fileName}` : ""}]`;
  } else {
    return { kind: "ignore", reason: "unsupported_msg_type" };
  }
  if (!text) return { kind: "ignore", reason: "empty_message" };

  return {
    kind: "message",
    eventId: msgId ? `wc:${msgId}` : `wc:${fromUser}:${createTime || Date.now()}`,
    chatId: fromUser,
    messageId: msgId || undefined,
    senderId: fromUser,
    senderLabel: fromUser,
    text,
  };
}

function extractTelegramSender(from: Record<string, unknown>): { senderId: string; senderLabel: string } {
  const senderId = asIdString(from.id);
  const username = typeof from.username === "string" ? from.username.trim() : "";
  const fullName = [from.first_name, from.last_name]
    .filter((item): item is string => typeof item === "string" && item.trim().length > 0)
    .map((item) => item.trim())
    .join(" ");
  return {
    senderId,
    senderLabel: username ? `@${username}` : (fullName || senderId || "Telegram 用户"),
  };
}

function extractTelegramMessageText(msg: Record<string, unknown>): string {
  const parts: string[] = [];
  if (typeof msg.text === "string" && msg.text.trim()) parts.push(msg.text.trim());
  else if (typeof msg.caption === "string" && msg.caption.trim()) parts.push(msg.caption.trim());
  if (Array.isArray(msg.photo) && msg.photo.length > 0) parts.push("[Telegram 图片]");
  const doc = asRecord(msg.document);
  if (doc) {
    const docName = typeof doc.file_name === "string" ? doc.file_name : "";
    parts.push(`[Telegram 文件${docName ? `: ${docName}` : ""}]`);
  }
  return parts.join("\n").trim();
}

export function parseTelegramUpdate(payload: unknown): ParsedChannelInbound {
  const update = asRecord(payload);
  if (!update) return { kind: "ignore", reason: "invalid_payload" };
  const msg = asRecord(update.message ?? update.edited_message);
  if (!msg) return { kind: "ignore", reason: "no_message" };
  const from = asRecord(msg.from) ?? {};
  if (from.is_bot === true) return { kind: "ignore", reason: "bot_message" };

  const chat = asRecord(msg.chat);
  const chatId = chat ? asIdString(chat.id) : "";
  if (!chatId) return { kind: "ignore", reason: "missing_chat" };

  const text = extractTelegramMessageText(msg);
  if (!text) return { kind: "ignore", reason: "empty_message" };

  const messageId = asIdString(msg.message_id) || undefined;
  const updateId = asIdString(update.update_id);
  const sender = extractTelegramSender(from);
  return {
    kind: "message",
    eventId: updateId ? `tg:${updateId}` : `tg:${chatId}:${messageId ?? Date.now()}`,
    chatId,
    messageId,
    senderId: sender.senderId,
    senderLabel: sender.senderLabel,
    text,
  };
}

function extractFeishuPostText(node: unknown): string {
  if (!node || typeof node !== "object") return "";
  if (Array.isArray(node)) return node.map(extractFeishuPostText).filter(Boolean).join("");
  const record = node as Record<string, unknown>;
  if (typeof record.text === "string") return record.text;
  if (record.content !== undefined) return extractFeishuPostText(record.content);
  for (const val of Object.values(record)) {
    if (val && typeof val === "object") {
      const nested = extractFeishuPostText(val);
      if (nested) return nested;
    }
  }
  return "";
}

function parseFeishuMessageContent(messageType: string, contentStr: string): string {
  let parsed: Record<string, unknown> = {};
  try {
    parsed = asRecord(JSON.parse(contentStr)) ?? {};
  } catch {
    return contentStr.trim();
  }
  if (messageType === "text") {
    return typeof parsed.text === "string" ? parsed.text.replace(/@_user_\d+/g, "").trim() : "";
  }
  if (messageType === "post") return extractFeishuPostText(parsed).trim();
  if (messageType === "image") return "[飞书图片]";
  if (messageType === "file" || messageType === "audio" || messageType === "media") {
    const fileName = typeof parsed.file_name === "string" ? parsed.file_name.trim() : "";
    return `[飞书文件${fileName ? `: ${fileName}` : ""}]`;
  }
  return "";
}

function extractFeishuSender(event: Record<string, unknown>): { isBot: boolean; senderId: string } {
  const sender = asRecord(event.sender) ?? {};
  if (sender.sender_type === "app") return { isBot: true, senderId: "" };
  const ids = asRecord(sender.sender_id) ?? {};
  const rawId = ids.open_id ?? ids.user_id ?? ids.union_id;
  return { isBot: false, senderId: typeof rawId === "string" ? rawId : "" };
}

export function parseFeishuWebhookPayload(payload: unknown): ParsedChannelInbound {
  const root = asRecord(payload);
  if (!root) return { kind: "ignore", reason: "invalid_payload" };
  if (root.type === "url_verification" && typeof root.challenge === "string") {
    return { kind: "challenge", challenge: root.challenge };
  }

  const header = asRecord(root.header);
  const event = asRecord(root.event);
  const eventType = typeof header?.event_type === "string" ? header.event_type : (typeof event?.type === "string" ? event.type : "");
  if (!event || (eventType !== "im.message.receive_v1" && eventType !== "message")) {
    return { kind: "ignore", reason: "unsupported_event" };
  }

  const sender = extractFeishuSender(event);
  if (sender.isBot) return { kind: "ignore", reason: "bot_message" };

  const message = asRecord(event.message) ?? {};
  const chatId = typeof message.chat_id === "string" ? message.chat_id.trim() : "";
  if (!chatId) return { kind: "ignore", reason: "missing_chat" };

  const messageId = typeof message.message_id === "string" ? message.message_id.trim() : undefined;
  const text = parseFeishuMessageContent(
    typeof message.message_type === "string" ? message.message_type : "text",
    typeof message.content === "string" ? message.content : "",
  );
  if (!text) return { kind: "ignore", reason: "empty_message" };

  const headerEventId = typeof header?.event_id === "string" ? header.event_id : "";
  return {
    kind: "message",
    eventId: headerEventId ? `fs:${headerEventId}` : `fs:${messageId ?? Date.now()}`,
    chatId,
    messageId,
    senderId: sender.senderId,
    senderLabel: sender.senderId || "飞书用户",
    text,
  };
}

function trustedDingTalkSessionWebhook(rawUrl: unknown): string | undefined {
  if (typeof rawUrl !== "string" || !rawUrl.trim() || rawUrl.length > 600) return undefined;
  try {
    const parsed = new URL(rawUrl.trim());
    if (parsed.protocol !== "https:" || parsed.hostname !== "oapi.dingtalk.com") return undefined;
    return parsed.toString();
  } catch {
    return undefined;
  }
}

export function trustedWeComWebhookUrl(rawUrl: string): string | undefined {
  try {
    const parsed = new URL(rawUrl.trim());
    if (parsed.protocol !== "https:" || parsed.hostname !== "qyapi.weixin.qq.com") return undefined;
    return parsed.toString();
  } catch {
    return undefined;
  }
}

function extractDingTalkText(root: Record<string, unknown>, msgType: string): string {
  if (msgType === "text") {
    const content = asRecord(root.text)?.content;
    return typeof content === "string" ? content.trim() : "";
  }
  if (msgType === "richText") {
    const list = asRecord(root.content)?.richText;
    if (!Array.isArray(list)) return "";
    return list
      .map((item) => asRecord(item)?.text)
      .filter((part): part is string => typeof part === "string" && part.trim().length > 0)
      .join(" ")
      .trim();
  }
  if (msgType === "picture") return "[钉钉图片]";
  if (msgType === "file" || msgType === "audio" || msgType === "video") {
    const fileName = asRecord(root.content)?.fileName;
    return `[钉钉文件${typeof fileName === "string" && fileName ? `: ${fileName}` : ""}]`;
  }
  return "";
}

export function parseDingTalkWebhookPayload(payload: unknown): ParsedChannelInbound {
  const root = asRecord(payload);
  if (!root) return { kind: "ignore", reason: "invalid_payload" };
  const msgType = typeof root.msgtype === "string" ? root.msgtype : "text";
  const text = extractDingTalkText(root, msgType);
  if (!text) return { kind: "ignore", reason: "empty_message" };

  const senderId = String(root.senderStaffId ?? root.senderId ?? "").trim();
  const nick = typeof root.senderNick === "string" ? root.senderNick.trim() : "";
  const chatId = String(root.conversationId ?? senderId).trim();
  if (!chatId) return { kind: "ignore", reason: "missing_chat" };
  const messageId = typeof root.msgId === "string" && root.msgId.trim() ? root.msgId.trim() : undefined;
  const replyUrl = trustedDingTalkSessionWebhook(root.sessionWebhook);

  return {
    kind: "message",
    eventId: messageId ? `dt:${messageId}` : `dt:${chatId}:${root.createAt ?? Date.now()}`,
    chatId,
    messageId,
    senderId,
    senderLabel: nick || senderId || "钉钉用户",
    ...(replyUrl ? { replyUrl } : {}),
    text,
  };
}

export function splitOutboundMessage(text: string, limit = OUTBOUND_CHUNK_LIMIT): string[] {
  const normalized = text.trim();
  if (!normalized) return [];
  const chunks: string[] = [];
  let cursor = 0;
  while (cursor < normalized.length && chunks.length < OUTBOUND_MAX_CHUNKS) {
    if (normalized.length - cursor <= limit) {
      chunks.push(normalized.slice(cursor));
      cursor = normalized.length;
      break;
    }
    let sliceEnd = cursor + limit;
    const newlinePos = normalized.lastIndexOf("\n", sliceEnd);
    if (newlinePos > cursor + Math.floor(limit * 0.5)) sliceEnd = newlinePos;
    chunks.push(normalized.slice(cursor, sliceEnd).trimEnd());
    cursor = sliceEnd;
    while (normalized[cursor] === "\n") cursor += 1;
  }
  if (cursor < normalized.length && chunks.length > 0) {
    const lastIndex = chunks.length - 1;
    chunks[lastIndex] = `${chunks[lastIndex]!.slice(0, Math.max(0, limit - 18))}\n…（内容较长，已截断）`;
  }
  return chunks.filter(Boolean);
}

export async function sendTelegramReply(
  botToken: string,
  chatId: string,
  text: string,
  replyToMessageId?: string,
  fetchFn: typeof fetch = fetch,
): Promise<{ ok: true } | { ok: false; error: string }> {
  const chunks = splitOutboundMessage(text);
  if (chunks.length === 0) return { ok: true };
  for (let i = 0; i < chunks.length; i += 1) {
    const body: Record<string, unknown> = { chat_id: chatId, text: chunks[i]! };
    if (i === 0 && replyToMessageId && /^\d+$/.test(replyToMessageId)) {
      body.reply_parameters = { message_id: Number(replyToMessageId) };
    }
    const response = await fetchFn(`https://api.telegram.org/bot${encodeURIComponent(botToken)}/sendMessage`, {
      method: "POST",
      headers: { "content-type": "application/json; charset=utf-8" },
      body: JSON.stringify(body),
    });
    const parsed = (await response.json().catch(() => ({}))) as { ok?: unknown; description?: unknown };
    if (!response.ok || parsed.ok !== true) {
      return { ok: false, error: `Telegram 回传失败（${response.status}）：${typeof parsed.description === "string" ? parsed.description : "接口返回异常"}` };
    }
  }
  return { ok: true };
}

export async function sendFeishuReply(
  appId: string,
  appSecret: string,
  chatId: string,
  text: string,
  fetchFn: typeof fetch = fetch,
): Promise<{ ok: true } | { ok: false; error: string }> {
  const chunks = splitOutboundMessage(text);
  if (chunks.length === 0) return { ok: true };
  const tokenRes = await fetchFn("https://open.feishu.cn/open-apis/auth/v3/tenant_access_token/internal", {
    method: "POST",
    headers: { "content-type": "application/json; charset=utf-8" },
    body: JSON.stringify({ app_id: appId, app_secret: appSecret }),
  });
  const tokenData = (await tokenRes.json().catch(() => ({}))) as { code?: unknown; msg?: unknown; tenant_access_token?: unknown };
  if (!tokenRes.ok || tokenData.code !== 0 || typeof tokenData.tenant_access_token !== "string") {
    return { ok: false, error: `飞书鉴权失败（${tokenRes.status}）：${typeof tokenData.msg === "string" ? tokenData.msg : "无法获取 tenant_access_token"}` };
  }
  const accessToken = tokenData.tenant_access_token;
  for (const chunk of chunks) {
    const msgRes = await fetchFn("https://open.feishu.cn/open-apis/im/v1/messages?receive_id_type=chat_id", {
      method: "POST",
      headers: {
        "content-type": "application/json; charset=utf-8",
        authorization: `Bearer ${accessToken}`,
      },
      body: JSON.stringify({
        receive_id: chatId,
        msg_type: "text",
        content: JSON.stringify({ text: chunk }),
      }),
    });
    const msgData = (await msgRes.json().catch(() => ({}))) as { code?: unknown; msg?: unknown };
    if (!msgRes.ok || msgData.code !== 0) {
      return { ok: false, error: `飞书回传失败（${msgRes.status}）：${typeof msgData.msg === "string" ? msgData.msg : "接口返回异常"}` };
    }
  }
  return { ok: true };
}

export async function sendDingTalkReply(
  targetUrl: string,
  text: string,
  signSecret?: string,
  fetchFn: typeof fetch = fetch,
): Promise<{ ok: true } | { ok: false; error: string }> {
  const safeUrl = trustedDingTalkSessionWebhook(targetUrl);
  if (!safeUrl) return { ok: false, error: "钉钉回传 Webhook 地址无效或不在官方域名内" };
  const chunks = splitOutboundMessage(text);
  if (chunks.length === 0) return { ok: true };

  let postUrl = safeUrl;
  const parsedUrl = new URL(safeUrl);
  if (signSecret && !parsedUrl.searchParams.has("sign") && parsedUrl.pathname === "/robot/send") {
    const ts = String(Date.now());
    const sig = await hmacSha256Base64(signSecret, `${ts}\n${signSecret}`);
    parsedUrl.searchParams.set("timestamp", ts);
    parsedUrl.searchParams.set("sign", sig);
    postUrl = parsedUrl.toString();
  }
  for (const chunk of chunks) {
    const res = await fetchFn(postUrl, {
      method: "POST",
      headers: { "content-type": "application/json; charset=utf-8" },
      body: JSON.stringify({ msgtype: "text", text: { content: chunk } }),
    });
    const data = (await res.json().catch(() => ({}))) as { errcode?: unknown; errmsg?: unknown };
    if (!res.ok || (data.errcode !== undefined && data.errcode !== 0)) {
      return { ok: false, error: `钉钉回传失败（${res.status}）：${typeof data.errmsg === "string" ? data.errmsg : "接口返回异常"}` };
    }
  }
  return { ok: true };
}

async function sendWeComAppChunks(
  corpId: string,
  appSecret: string,
  agentId: string,
  toUser: string,
  chunks: string[],
  fetchFn: typeof fetch,
): Promise<{ ok: true } | { ok: false; error: string }> {
  const tokenUrl = `https://qyapi.weixin.qq.com/cgi-bin/gettoken?corpid=${encodeURIComponent(corpId)}&corpsecret=${encodeURIComponent(appSecret)}`;
  const tokenRes = await fetchFn(tokenUrl, { method: "GET" });
  const tokenData = (await tokenRes.json().catch(() => ({}))) as { errcode?: unknown; errmsg?: unknown; access_token?: unknown };
  if (!tokenRes.ok || tokenData.errcode !== 0 || typeof tokenData.access_token !== "string") {
    return { ok: false, error: `企业微信鉴权失败（${tokenRes.status}）：${typeof tokenData.errmsg === "string" ? tokenData.errmsg : "获取 access_token 失败"}` };
  }
  const agentNum = Number(agentId);
  for (const chunk of chunks) {
    const msgRes = await fetchFn(
      `https://qyapi.weixin.qq.com/cgi-bin/message/send?access_token=${encodeURIComponent(tokenData.access_token)}`,
      {
        method: "POST",
        headers: { "content-type": "application/json; charset=utf-8" },
        body: JSON.stringify({
          touser: toUser,
          msgtype: "text",
          agentid: Number.isFinite(agentNum) ? agentNum : agentId,
          text: { content: chunk },
        }),
      },
    );
    const msgData = (await msgRes.json().catch(() => ({}))) as { errcode?: unknown; errmsg?: unknown };
    if (!msgRes.ok || msgData.errcode !== 0) {
      return { ok: false, error: `企业微信发送失败（${msgRes.status}）：${typeof msgData.errmsg === "string" ? msgData.errmsg : "接口返回异常"}` };
    }
  }
  return { ok: true };
}

export async function sendWeComReply(
  options: { corpId?: string; appSecret?: string; agentId?: string; robotWebhookUrl?: string; toUser: string; text: string },
  fetchFn: typeof fetch = fetch,
): Promise<{ ok: true } | { ok: false; error: string }> {
  const chunks = splitOutboundMessage(options.text, 2000);
  if (chunks.length === 0) return { ok: true };

  if (options.corpId && options.appSecret && options.agentId) {
    return sendWeComAppChunks(options.corpId, options.appSecret, options.agentId, options.toUser, chunks, fetchFn);
  }

  const webhook = options.robotWebhookUrl ? trustedWeComWebhookUrl(options.robotWebhookUrl) : undefined;
  if (!webhook) return { ok: false, error: "企业微信缺少可用发送凭证或合法 Webhook URL" };
  for (const chunk of chunks) {
    const res = await fetchFn(webhook, {
      method: "POST",
      headers: { "content-type": "application/json; charset=utf-8" },
      body: JSON.stringify({ msgtype: "text", text: { content: chunk } }),
    });
    const data = (await res.json().catch(() => ({}))) as { errcode?: unknown; errmsg?: unknown };
    if (!res.ok || data.errcode !== 0) {
      return { ok: false, error: `企业微信群机器人回传失败（${res.status}）：${typeof data.errmsg === "string" ? data.errmsg : "接口返回异常"}` };
    }
  }
  return { ok: true };
}

export function channelKindLabel(kind: ChannelKind): string {
  switch (kind) {
    case "feishu":
      return "飞书";
    case "dingtalk":
      return "钉钉";
    case "wecom":
      return "企业微信";
    case "email":
      return "邮件";
    default:
      return "Telegram";
  }
}
