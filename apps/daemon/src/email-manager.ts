import type {
  CloudToDaemon,
  DaemonEmailInboundItem,
  DaemonEmailPollRule,
} from "../../../packages/protocol/src/index.ts";
import { fetchNewEmails, probeEmailConnection, sendSmtpEmail, type EmailConnectionConfig } from "./email-client.ts";

interface ManagedMailbox {
  rule: DaemonEmailPollRule;
  lastSeenUid: number;
  timer: ReturnType<typeof setInterval>;
  inFlight: boolean;
}

interface EmailManagerOptions {
  onInbound: (payload: { channelId: string; emails: DaemonEmailInboundItem[]; maxUid: number }) => void;
  onTestResult: (payload: { requestId: string; ok: boolean; message: string; inboxTotal?: number; unreadCount?: number; error?: string }) => void;
  onSendResult: (payload: { deliveryId: string; channelId: string; ok: boolean; error?: string }) => void;
  onError?: (channelId: string, error: string) => void;
}

export class EmailChannelManager {
  private readonly mailboxes = new Map<string, ManagedMailbox>();
  private readonly options: EmailManagerOptions;

  constructor(options: EmailManagerOptions) {
    this.options = options;
  }

  sync(rules: DaemonEmailPollRule[]): void {
    const nextIds = new Set(rules.map((r) => r.channelId));
    for (const [id, entry] of this.mailboxes) {
      if (!nextIds.has(id)) {
        clearInterval(entry.timer);
        this.mailboxes.delete(id);
      }
    }

    for (const rule of rules) {
      const existing = this.mailboxes.get(rule.channelId);
      const changed = !existing || existing.rule.pollIntervalSec !== rule.pollIntervalSec;
      if (existing && !changed) {
        existing.rule = rule;
        if (rule.lastSeenUid > existing.lastSeenUid) existing.lastSeenUid = rule.lastSeenUid;
        continue;
      }
      if (existing) clearInterval(existing.timer);

      const entry: ManagedMailbox = {
        rule,
        lastSeenUid: existing ? Math.max(existing.lastSeenUid, rule.lastSeenUid) : rule.lastSeenUid,
        inFlight: false,
        timer: setInterval(() => void this.pollMailbox(rule.channelId), Math.max(20, rule.pollIntervalSec) * 1000),
      };
      this.mailboxes.set(rule.channelId, entry);
      void this.pollMailbox(rule.channelId);
    }
  }

  private async pollMailbox(channelId: string): Promise<void> {
    const entry = this.mailboxes.get(channelId);
    if (!entry || entry.inFlight) return;
    entry.inFlight = true;
    try {
      const cfg: EmailConnectionConfig = {
        emailAddress: entry.rule.emailAddress,
        password: entry.rule.password,
        imapHost: entry.rule.imapHost,
        imapPort: entry.rule.imapPort,
        imapTls: entry.rule.imapTls,
        smtpHost: entry.rule.smtpHost,
        smtpPort: entry.rule.smtpPort,
        smtpTls: entry.rule.smtpTls,
      };
      const result = await fetchNewEmails(cfg, entry.lastSeenUid);
      if (result.maxUid > entry.lastSeenUid || result.emails.length > 0) {
        entry.lastSeenUid = Math.max(entry.lastSeenUid, result.maxUid);
        if (result.emails.length > 0 || result.maxUid > entry.rule.lastSeenUid) {
          this.options.onInbound({
            channelId,
            emails: result.emails,
            maxUid: entry.lastSeenUid,
          });
        }
      }
    } catch (err) {
      this.options.onError?.(channelId, err instanceof Error ? err.message : String(err));
    } finally {
      entry.inFlight = false;
    }
  }

  async handleTestRequest(msg: Extract<CloudToDaemon, { type: "email.test.request" }>): Promise<void> {
    const res = await probeEmailConnection(msg.config);
    this.options.onTestResult({
      requestId: msg.requestId,
      ok: res.ok,
      message: res.message,
      ...(res.inboxTotal !== undefined ? { inboxTotal: res.inboxTotal } : {}),
      ...(res.unreadCount !== undefined ? { unreadCount: res.unreadCount } : {}),
      ...(res.error ? { error: res.error } : {}),
    });
  }

  async handleSendRequest(msg: Extract<CloudToDaemon, { type: "email.send.request" }>): Promise<void> {
    try {
      await sendSmtpEmail(
        {
          ...msg.config,
          imapHost: msg.config.smtpHost,
          imapPort: 993,
          imapTls: true,
        },
        {
          to: msg.to,
          subject: msg.subject,
          text: msg.text,
          ...(msg.inReplyTo ? { inReplyTo: msg.inReplyTo } : {}),
        },
      );
      this.options.onSendResult({ deliveryId: msg.deliveryId, channelId: msg.channelId, ok: true });
    } catch (err) {
      this.options.onSendResult({
        deliveryId: msg.deliveryId,
        channelId: msg.channelId,
        ok: false,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  disposeAll(): void {
    for (const entry of this.mailboxes.values()) {
      clearInterval(entry.timer);
    }
    this.mailboxes.clear();
  }
}
