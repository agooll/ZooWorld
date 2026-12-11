import { connect as netConnect, type Socket } from "node:net";
import { connect as tlsConnect, type ConnectionOptions, type TLSSocket } from "node:tls";
import type { DaemonEmailInboundItem } from "../../../packages/protocol/src/index.ts";

const EMAIL_IO_TIMEOUT_MS = 15_000;
const MAX_EMAIL_BODY_CHARS = 8_000;
const INITIAL_UNSEEN_CAP = 3;
const POLL_BATCH_CAP = 5;

export interface EmailConnectionConfig {
  emailAddress: string;
  password: string;
  imapHost: string;
  imapPort: number;
  imapTls: boolean;
  smtpHost: string;
  smtpPort: number;
  smtpTls: boolean;
  tlsOptions?: Pick<ConnectionOptions, "rejectUnauthorized" | "ca">;
}

export interface EmailPollResult {
  emails: DaemonEmailInboundItem[];
  maxUid: number;
}

export interface EmailProbeResult {
  ok: boolean;
  message: string;
  inboxTotal?: number;
  unreadCount?: number;
  error?: string;
}

export interface OutboundEmailPayload {
  to: string;
  subject: string;
  text: string;
  inReplyTo?: string;
}

function sanitizeHeaderValue(value: string): string {
  return value.replace(/[\r\n\0]+/g, " ").trim();
}

function cleanEmailAddress(raw: string): string {
  const clean = sanitizeHeaderValue(raw).replace(/[<>]/g, "");
  return clean.trim();
}

function quoteImapString(value: string): string {
  return `"${value.replace(/[\r\n\0]/g, "").replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`;
}

function encodeBase64Lines(text: string): string {
  const b64 = Buffer.from(text, "utf8").toString("base64");
  return b64.match(/.{1,76}/g)?.join("\r\n") ?? "";
}

function encodeRfc2047Utf8(text: string): string {
  const clean = sanitizeHeaderValue(text);
  if (/^[\x20-\x7e]*$/.test(clean)) return clean;
  return `=?UTF-8?B?${Buffer.from(clean, "utf8").toString("base64")}?=`;
}

function decodeCharset(bytes: Uint8Array, charset = "utf-8"): string {
  const normalized = charset.trim().toLowerCase();
  try {
    return new TextDecoder(normalized || "utf-8").decode(bytes);
  } catch {
    return new TextDecoder("utf-8").decode(bytes);
  }
}

export function decodeRfc2047(raw: string): string {
  const collapsed = raw.replace(/\?=\s+=\?/g, "?==?");
  return collapsed.replace(/=\?([^?]+)\?([BQ])\?([^?]*)\?=/gi, (_all, charset: string, enc: string, body: string) => {
    const mode = enc.toUpperCase();
    if (mode === "B") {
      return decodeCharset(Buffer.from(body, "base64"), charset);
    }
    const qpBytes = decodeQuotedPrintableToBytes(body.replace(/_/g, " "));
    return decodeCharset(qpBytes, charset);
  });
}

function decodeQuotedPrintableToBytes(raw: string): Uint8Array {
  const unfolded = raw.replace(/=\r?\n/g, "");
  const out: number[] = [];
  for (let i = 0; i < unfolded.length; i += 1) {
    const ch = unfolded[i]!;
    if (ch === "=" && i + 2 < unfolded.length) {
      const hex = unfolded.slice(i + 1, i + 3);
      if (/^[0-9a-fA-F]{2}$/.test(hex)) {
        out.push(Number.parseInt(hex, 16));
        i += 2;
        continue;
      }
    }
    out.push(unfolded.charCodeAt(i) & 0xff);
  }
  return new Uint8Array(out);
}

function stripHtmlContent(html: string): string {
  return html
    .replace(/<(script|style)[^>]*>[\s\S]*?<\/\1>/gi, " ")
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<\/p>/gi, "\n")
    .replace(/<[^>]+>/g, " ")
    .replace(/&nbsp;/gi, " ")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/&amp;/gi, "&")
    .replace(/[ \t]+\n/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

function unfoldAndParseHeaders(headerRaw: string): Map<string, string> {
  const unfolded = headerRaw.replace(/\r?\n([ \t]+)/g, " ");
  const headers = new Map<string, string>();
  for (const line of unfolded.split(/\r?\n/)) {
    const idx = line.indexOf(":");
    if (idx <= 0) continue;
    const key = line.slice(0, idx).trim().toLowerCase();
    const val = decodeRfc2047(line.slice(idx + 1).trim());
    if (!headers.has(key)) headers.set(key, val);
  }
  return headers;
}

function extractCharset(contentType: string): string {
  const match = contentType.match(/charset=["']?([^;"'\s]+)/i);
  return match?.[1] ?? "utf-8";
}

function extractBoundary(contentType: string): string {
  const match = contentType.match(/boundary=["']?([^;"'\r\n]+)/i);
  return match?.[1]?.replace(/["']+$/, "") ?? "";
}

function extractFilename(headers: Map<string, string>): string {
  const disp = headers.get("content-disposition") ?? "";
  const ct = headers.get("content-type") ?? "";
  const match = disp.match(/filename\*?=["']?(?:UTF-8'')?([^;"'\r\n]+)/i) ?? ct.match(/name=["']?([^;"'\r\n]+)/i);
  return match?.[1] ? decodeRfc2047(decodeURIComponentIfSafe(match[1].replace(/["']+$/, ""))) : "";
}

function decodeURIComponentIfSafe(raw: string): string {
  try {
    return raw.includes("%") ? decodeURIComponent(raw) : raw;
  } catch {
    return raw;
  }
}

function decodeMimePartBody(rawBody: string, encoding: string, charset: string): string {
  const mode = encoding.trim().toLowerCase();
  if (mode === "base64") {
    return decodeCharset(Buffer.from(rawBody.replace(/\s+/g, ""), "base64"), charset);
  }
  if (mode === "quoted-printable") {
    return decodeCharset(decodeQuotedPrintableToBytes(rawBody), charset);
  }
  return decodeCharset(Buffer.from(rawBody, "latin1"), charset);
}

interface ExtractedMimeContent {
  plainParts: string[];
  htmlParts: string[];
  attachments: string[];
}

function walkMimeEntity(entityRaw: string, state: ExtractedMimeContent, depth = 0): void {
  if (depth > 8) return;
  const splitIdx = entityRaw.search(/\r?\n\r?\n/);
  const headerRaw = splitIdx >= 0 ? entityRaw.slice(0, splitIdx) : entityRaw;
  const sepLen = splitIdx >= 0 ? (entityRaw.slice(splitIdx).startsWith("\r\n\r\n") ? 4 : 2) : 0;
  const bodyRaw = splitIdx >= 0 ? entityRaw.slice(splitIdx + sepLen) : "";
  const headers = unfoldAndParseHeaders(headerRaw);
  const ct = (headers.get("content-type") ?? "text/plain; charset=utf-8").toLowerCase();
  const disp = (headers.get("content-disposition") ?? "").toLowerCase();
  const encoding = headers.get("content-transfer-encoding") ?? "7bit";
  const charset = extractCharset(headers.get("content-type") ?? "");

  if (ct.startsWith("multipart/")) {
    const boundary = extractBoundary(headers.get("content-type") ?? "");
    if (!boundary) return;
    const chunks = bodyRaw.split(`--${boundary}`);
    for (let i = 1; i < chunks.length; i += 1) {
      const chunk = chunks[i]!;
      if (chunk.startsWith("--")) break;
      const trimmed = chunk.replace(/^\r?\n/, "");
      walkMimeEntity(trimmed, state, depth + 1);
    }
    return;
  }

  const fileName = extractFilename(headers);
  if (disp.includes("attachment") || (fileName && !ct.startsWith("text/plain"))) {
    if (fileName) state.attachments.push(fileName);
    return;
  }
  if (ct.startsWith("text/plain")) {
    const decoded = decodeMimePartBody(bodyRaw, encoding, charset).trim();
    if (decoded) state.plainParts.push(decoded);
  } else if (ct.startsWith("text/html")) {
    const decoded = stripHtmlContent(decodeMimePartBody(bodyRaw, encoding, charset));
    if (decoded) state.htmlParts.push(decoded);
  }
}

function parseFromHeader(rawFrom: string): { address: string; name?: string } {
  const angle = rawFrom.match(/^(.*?)<([^<>@\s]+@[^<>@\s]+)>/);
  if (angle) {
    const name = angle[1]!.replace(/^["'\s]+|["'\s]+$/g, "");
    return { address: angle[2]!.trim(), ...(name ? { name } : {}) };
  }
  const bare = rawFrom.match(/[^\s<>]+@[^\s<>]+/);
  return { address: bare ? bare[0]!.trim() : rawFrom.trim() };
}

export function parseRawEmailMessage(raw: Buffer, uid: number): DaemonEmailInboundItem {
  const textRaw = raw.toString("latin1");
  const splitIdx = textRaw.search(/\r?\n\r?\n/);
  const headerPart = splitIdx >= 0 ? textRaw.slice(0, splitIdx) : textRaw;
  const headers = unfoldAndParseHeaders(headerPart);
  const from = parseFromHeader(headers.get("from") ?? "");
  const subject = headers.get("subject") || "（无主题）";
  const messageId = (headers.get("message-id") ?? "").trim();
  const dateText = headers.get("date");

  const mimeState: ExtractedMimeContent = { plainParts: [], htmlParts: [], attachments: [] };
  walkMimeEntity(textRaw, mimeState);
  const fullBody = (mimeState.plainParts.join("\n\n") || mimeState.htmlParts.join("\n\n") || "").trim();
  const clippedBody = fullBody.length > MAX_EMAIL_BODY_CHARS
    ? `${fullBody.slice(0, MAX_EMAIL_BODY_CHARS)}\n…（正文已截断）`
    : fullBody;

  return {
    uid,
    messageId,
    fromAddress: from.address,
    ...(from.name ? { fromName: from.name } : {}),
    subject,
    ...(dateText ? { dateText } : {}),
    text: clippedBody || "（无正文内容）",
    attachmentNames: mimeState.attachments.slice(0, 10),
  };
}

class ImapSession {
  private readonly socket: Socket | TLSSocket;
  private buf = Buffer.alloc(0);
  private seq = 0;
  private waiter: ((chunk: boolean) => void) | null = null;
  private closed = false;
  private err: Error | null = null;

  private constructor(socket: Socket | TLSSocket) {
    this.socket = socket;
    socket.on("data", (data: Buffer) => {
      this.buf = Buffer.concat([this.buf, data]);
      this.notify(true);
    });
    socket.on("error", (err) => {
      this.err = err;
      this.notify(false);
    });
    socket.on("close", () => {
      this.closed = true;
      this.notify(false);
    });
  }

  static async connect(
    host: string,
    port: number,
    useTls: boolean,
    tlsOptions?: Pick<ConnectionOptions, "rejectUnauthorized" | "ca">,
  ): Promise<ImapSession> {
    const socket = await openSocket(host, port, useTls, tlsOptions);
    const session = new ImapSession(socket);
    const greeting = await session.readLine();
    if (!greeting.startsWith("* ")) throw new Error(`IMAP 握手异常：${greeting}`);
    return session;
  }

  private notify(ok: boolean): void {
    const w = this.waiter;
    this.waiter = null;
    w?.(ok);
  }

  private waitMore(): Promise<void> {
    if (this.err) return Promise.reject(this.err);
    if (this.closed) return Promise.reject(new Error("IMAP 连接已提前关闭"));
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        if (this.waiter === onEvent) this.waiter = null;
        reject(new Error("IMAP 操作超时"));
      }, EMAIL_IO_TIMEOUT_MS);
      const onEvent = () => {
        clearTimeout(timer);
        if (this.err) reject(this.err);
        else if (this.closed && this.buf.length === 0) reject(new Error("IMAP 连接已关闭"));
        else resolve();
      };
      this.waiter = onEvent;
    });
  }

  private async readLine(): Promise<string> {
    while (true) {
      const idx = this.buf.indexOf("\r\n");
      if (idx >= 0) {
        const line = this.buf.subarray(0, idx).toString("utf8");
        this.buf = this.buf.subarray(idx + 2);
        return line;
      }
      await this.waitMore();
    }
  }

  private async readExactBytes(count: number): Promise<Buffer> {
    while (this.buf.length < count) {
      await this.waitMore();
    }
    const chunk = Buffer.from(this.buf.subarray(0, count));
    this.buf = this.buf.subarray(count);
    return chunk;
  }

  async command(cmd: string): Promise<{ lines: string[]; literals: Buffer[]; statusLine: string }> {
    this.seq += 1;
    const tag = `a${String(this.seq).padStart(4, "0")}`;
    this.socket.write(`${tag} ${cmd}\r\n`);
    const lines: string[] = [];
    const literals: Buffer[] = [];
    while (true) {
      const line = await this.readLine();
      const litMatch = line.match(/\{(\d+)\}$/);
      if (litMatch) {
        lines.push(line);
        literals.push(await this.readExactBytes(Number(litMatch[1]!)));
        continue;
      }
      if (line.startsWith(`${tag} `)) {
        const rest = line.slice(tag.length + 1);
        if (!rest.toUpperCase().startsWith("OK")) {
          throw new Error(`IMAP 命令失败（${cmd.split(" ")[0]}）：${rest}`);
        }
        return { lines, literals, statusLine: line };
      }
      lines.push(line);
    }
  }

  async close(): Promise<void> {
    try {
      if (!this.closed && !this.socket.destroyed) {
        this.socket.end("z999 LOGOUT\r\n");
      }
    } catch {
      // ignore close error
    }
  }
}

function openSocket(
  host: string,
  port: number,
  useTls: boolean,
  tlsOptions?: Pick<ConnectionOptions, "rejectUnauthorized" | "ca">,
): Promise<Socket | TLSSocket> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`连接 ${host}:${port} 超时`)), EMAIL_IO_TIMEOUT_MS);
    const onReady = () => {
      clearTimeout(timer);
      resolve(sock);
    };
    const sock = useTls
      ? tlsConnect({
          host,
          port,
          servername: host,
          ...(tlsOptions?.ca ? { ca: tlsOptions.ca } : {}),
          ...(tlsOptions?.rejectUnauthorized !== undefined ? { rejectUnauthorized: tlsOptions.rejectUnauthorized } : {}),
        }, onReady)
      : netConnect({ host, port }, onReady);
    sock.once("error", (err) => {
      clearTimeout(timer);
      reject(err);
    });
  });
}

function parseSearchUids(lines: string[]): number[] {
  const uids: number[] = [];
  for (const line of lines) {
    const match = line.match(/^\*\s+SEARCH(?:\s+(.*))?$/i);
    if (!match?.[1]) continue;
    for (const token of match[1].trim().split(/\s+/)) {
      const num = Number(token);
      if (Number.isInteger(num) && num > 0) uids.push(num);
    }
  }
  return uids.sort((a, b) => a - b);
}

function parseMailboxExists(lines: string[]): number | undefined {
  for (const line of lines) {
    const match = line.match(/^\*\s+(\d+)\s+EXISTS$/i);
    if (match) return Number(match[1]);
  }
  return undefined;
}

function extractUidFromFetchLines(lines: string[]): number {
  for (const line of lines) {
    const match = line.match(/\bUID\s+(\d+)\b/i);
    if (match) return Number(match[1]);
  }
  return 0;
}

class SmtpSession {
  private readonly socket: Socket | TLSSocket;
  private buf = "";
  private waiter: (() => void) | null = null;
  private err: Error | null = null;
  private closed = false;

  private constructor(socket: Socket | TLSSocket) {
    this.socket = socket;
    socket.on("data", (chunk: Buffer) => {
      this.buf += chunk.toString("utf8");
      const w = this.waiter;
      this.waiter = null;
      w?.();
    });
    socket.on("error", (err) => {
      this.err = err;
      const w = this.waiter;
      this.waiter = null;
      w?.();
    });
    socket.on("close", () => {
      this.closed = true;
      const w = this.waiter;
      this.waiter = null;
      w?.();
    });
  }

  static async connect(
    host: string,
    port: number,
    useTls: boolean,
    tlsOptions?: Pick<ConnectionOptions, "rejectUnauthorized" | "ca">,
  ): Promise<SmtpSession> {
    const sock = await openSocket(host, port, useTls, tlsOptions);
    const smtp = new SmtpSession(sock);
    await smtp.expectCode(220);
    return smtp;
  }

  private waitMore(): Promise<void> {
    if (this.err) return Promise.reject(this.err);
    if (this.closed) return Promise.reject(new Error("SMTP 连接已关闭"));
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        if (this.waiter === done) this.waiter = null;
        reject(new Error("SMTP 响应超时"));
      }, EMAIL_IO_TIMEOUT_MS);
      const done = () => {
        clearTimeout(timer);
        if (this.err) reject(this.err);
        else resolve();
      };
      this.waiter = done;
    });
  }

  async expectCode(expected: number): Promise<string[]> {
    const lines: string[] = [];
    while (true) {
      const idx = this.buf.indexOf("\r\n");
      if (idx < 0) {
        await this.waitMore();
        continue;
      }
      const line = this.buf.slice(0, idx);
      this.buf = this.buf.slice(idx + 2);
      lines.push(line);
      if (/^\d{3} /.test(line) || /^\d{3}$/.test(line)) {
        const code = Number(line.slice(0, 3));
        if (code !== expected) {
          throw new Error(`SMTP 期望状态码 ${expected}，实际收到：${line}`);
        }
        return lines;
      }
    }
  }

  async command(line: string, expectedCode: number): Promise<string[]> {
    this.socket.write(`${line}\r\n`);
    return this.expectCode(expectedCode);
  }

  writeDataBlock(rawMessage: string): Promise<string[]> {
    const dotStuffed = rawMessage.replace(/\r?\n\./g, "\r\n..");
    this.socket.write(`${dotStuffed}\r\n.\r\n`);
    return this.expectCode(250);
  }

  close(): void {
    try {
      if (!this.closed && !this.socket.destroyed) {
        this.socket.end("QUIT\r\n");
      }
    } catch {
      // ignore
    }
  }
}

export async function probeEmailConnection(config: EmailConnectionConfig): Promise<EmailProbeResult> {
  let imap: ImapSession | null = null;
  let smtp: SmtpSession | null = null;
  try {
    imap = await ImapSession.connect(config.imapHost, config.imapPort, config.imapTls, config.tlsOptions);
    await imap.command(`LOGIN ${quoteImapString(config.emailAddress)} ${quoteImapString(config.password)}`);
    const selectRes = await imap.command("SELECT INBOX");
    const inboxTotal = parseMailboxExists(selectRes.lines) ?? 0;
    const unseenRes = await imap.command("UID SEARCH UNSEEN");
    const unreadCount = parseSearchUids(unseenRes.lines).length;

    smtp = await SmtpSession.connect(config.smtpHost, config.smtpPort, config.smtpTls, config.tlsOptions);
    await smtp.command("EHLO aster.local", 250);
    await smtp.command("AUTH LOGIN", 334);
    await smtp.command(Buffer.from(config.emailAddress, "utf8").toString("base64"), 334);
    await smtp.command(Buffer.from(config.password, "utf8").toString("base64"), 235);

    return {
      ok: true,
      inboxTotal,
      unreadCount,
      message: `邮箱收发连接正常（收件箱 ${inboxTotal} 封，未读 ${unreadCount} 封），SMTP 发信鉴权已就绪。`,
    };
  } catch (err) {
    const errorMsg = err instanceof Error ? err.message : String(err);
    return {
      ok: false,
      message: errorMsg,
      error: errorMsg,
    };
  } finally {
    await imap?.close();
    smtp?.close();
  }
}

export async function fetchNewEmails(config: EmailConnectionConfig, lastSeenUid: number): Promise<EmailPollResult> {
  const imap = await ImapSession.connect(config.imapHost, config.imapPort, config.imapTls, config.tlsOptions);
  try {
    await imap.command(`LOGIN ${quoteImapString(config.emailAddress)} ${quoteImapString(config.password)}`);
    await imap.command("SELECT INBOX");

    let targetUids: number[] = [];
    let maxUid = lastSeenUid;

    if (lastSeenUid <= 0) {
      const allRes = await imap.command("UID SEARCH ALL");
      const allUids = parseSearchUids(allRes.lines);
      if (allUids.length > 0) maxUid = allUids[allUids.length - 1]!;
      const unseenRes = await imap.command("UID SEARCH UNSEEN");
      const unseenUids = parseSearchUids(unseenRes.lines);
      targetUids = unseenUids.slice(-INITIAL_UNSEEN_CAP);
    } else {
      const rangeRes = await imap.command(`UID SEARCH UID ${lastSeenUid + 1}:*`);
      const freshUids = parseSearchUids(rangeRes.lines).filter((uid) => uid > lastSeenUid);
      if (freshUids.length > 0) {
        maxUid = Math.max(maxUid, freshUids[freshUids.length - 1]!);
        targetUids = freshUids.slice(-POLL_BATCH_CAP);
      }
    }

    const emails: DaemonEmailInboundItem[] = [];
    for (const uid of targetUids) {
      const fetched = await imap.command(`UID FETCH ${uid} (UID BODY.PEEK[])`);
      const rawBuffer = fetched.literals[0];
      if (!rawBuffer) continue;
      const parsedUid = extractUidFromFetchLines(fetched.lines) || uid;
      emails.push(parseRawEmailMessage(rawBuffer, parsedUid));
      if (parsedUid > maxUid) maxUid = parsedUid;
    }

    return { emails, maxUid };
  } finally {
    await imap.close();
  }
}

export async function sendSmtpEmail(config: EmailConnectionConfig, mail: OutboundEmailPayload): Promise<void> {
  const fromAddr = cleanEmailAddress(config.emailAddress);
  const toAddr = cleanEmailAddress(mail.to);
  if (!fromAddr || !toAddr) throw new Error("发件人或收件人邮箱地址无效");

  const smtp = await SmtpSession.connect(config.smtpHost, config.smtpPort, config.smtpTls, config.tlsOptions);
  try {
    await smtp.command("EHLO aster.local", 250);
    await smtp.command("AUTH LOGIN", 334);
    await smtp.command(Buffer.from(fromAddr, "utf8").toString("base64"), 334);
    await smtp.command(Buffer.from(config.password, "utf8").toString("base64"), 235);
    await smtp.command(`MAIL FROM:<${fromAddr}>`, 250);
    await smtp.command(`RCPT TO:<${toAddr}>`, 250);
    await smtp.command("DATA", 354);

    const msgId = `<aster-${Date.now()}-${Math.random().toString(36).slice(2)}@${fromAddr.split("@")[1] ?? "localhost"}>`;
    const headers = [
      `From: <${fromAddr}>`,
      `To: <${toAddr}>`,
      `Subject: ${encodeRfc2047Utf8(mail.subject)}`,
      `Date: ${new Date().toUTCString()}`,
      `Message-ID: ${msgId}`,
      ...(mail.inReplyTo ? [`In-Reply-To: ${sanitizeHeaderValue(mail.inReplyTo)}`, `References: ${sanitizeHeaderValue(mail.inReplyTo)}`] : []),
      "MIME-Version: 1.0",
      "Content-Type: text/plain; charset=UTF-8",
      "Content-Transfer-Encoding: base64",
    ];
    const body = `${headers.join("\r\n")}\r\n\r\n${encodeBase64Lines(mail.text)}`;
    await smtp.writeDataBlock(body);
  } finally {
    smtp.close();
  }
}
