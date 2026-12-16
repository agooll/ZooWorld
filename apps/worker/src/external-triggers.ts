import { probeSha256Hex as sha256Hex } from "../../../packages/protocol/src/index.ts";
import { asNumber, asString, type Row } from "./do-utils.ts";

export type ExternalTriggerKind = "webhook" | "rss" | "webpage";

export interface TriggerHost {
  sql: SqlStorage;
  query<T extends Row>(sql: string, ...args: unknown[]): T[];
  one<T extends Row>(sql: string, ...args: unknown[]): T | undefined;
}

export interface ExternalTriggerSpec {
  id?: string;
  name: string;
  kind: ExternalTriggerKind;
  botId: string;
  threadId?: string;
  sourceUrl?: string;
  webhookSecret?: string;
  promptTemplate: string;
  maxPerHour?: number;
  enabled?: boolean;
  now?: number;
}

export interface TriggerProcessResult {
  accepted: boolean;
  deduplicated?: boolean;
  rateLimited?: boolean;
  signatureInvalid?: boolean;
  reason: string;
  deliveryId?: string;
  dispatchedPrompt?: string;
}

export async function computeHmacSha256Hex(secret: string, payload: string): Promise<string> {
  const enc = new TextEncoder();
  const key = await crypto.subtle.importKey(
    "raw",
    enc.encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const sig = await crypto.subtle.sign("HMAC", key, enc.encode(payload));
  return [...new Uint8Array(sig)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

function timingSafeEqualHex(a: string, b: string): boolean {
  const left = a.toLowerCase().replace(/^sha256=/, "").trim();
  const right = b.toLowerCase().replace(/^sha256=/, "").trim();
  if (left.length !== right.length || left.length === 0) return false;
  let diff = 0;
  for (let i = 0; i < left.length; i += 1) {
    diff |= left.charCodeAt(i) ^ right.charCodeAt(i);
  }
  return diff === 0;
}

export function upsertExternalTrigger(host: TriggerHost, spec: ExternalTriggerSpec): { id: string } {
  const id = spec.id ?? crypto.randomUUID();
  const now = spec.now ?? Date.now();
  host.sql.exec(
    `INSERT OR REPLACE INTO external_triggers(
       id, name, kind, bot_id, thread_id, source_url, webhook_secret,
       prompt_template, max_per_hour, enabled, last_hash, updated_at
     ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, COALESCE((SELECT last_hash FROM external_triggers WHERE id = ?), NULL), ?)`,
    id,
    spec.name.slice(0, 120),
    spec.kind,
    spec.botId,
    spec.threadId ?? null,
    spec.sourceUrl ?? null,
    spec.webhookSecret ?? null,
    spec.promptTemplate.slice(0, 4000),
    Math.max(1, Math.min(300, Math.trunc(spec.maxPerHour ?? 20))),
    spec.enabled === false ? 0 : 1,
    id,
    now,
  );
  return { id };
}

function isRateLimited(host: TriggerHost, triggerId: string, maxPerHour: number, now: number): boolean {
  const hourAgo = now - 3600_000;
  const row = host.one<Row>(
    "SELECT COUNT(*) AS cnt FROM trigger_deliveries WHERE trigger_id = ? AND created_at >= ?",
    triggerId,
    hourAgo,
  );
  return asNumber(row?.cnt, 0) >= maxPerHour;
}

function recordDeliveryIfNew(
  host: TriggerHost,
  triggerId: string,
  dedupeKey: string,
  summary: string,
  now: number,
): { inserted: boolean; deliveryId?: string } {
  const existing = host.one<Row>(
    "SELECT id FROM trigger_deliveries WHERE trigger_id = ? AND dedupe_key = ?",
    triggerId,
    dedupeKey,
  );
  if (existing) return { inserted: false };
  const deliveryId = crypto.randomUUID();
  host.sql.exec(
    "INSERT INTO trigger_deliveries(id, trigger_id, dedupe_key, summary, created_at) VALUES (?, ?, ?, ?, ?)",
    deliveryId,
    triggerId,
    dedupeKey,
    summary.slice(0, 500),
    now,
  );
  return { inserted: true, deliveryId };
}

export async function processWebhookTrigger(
  host: TriggerHost,
  params: {
    triggerId: string;
    rawBody: string;
    signatureHeader?: string;
    deliveryKey?: string;
    now?: number;
  },
): Promise<TriggerProcessResult> {
  const now = params.now ?? Date.now();
  const trigger = host.one<Row>("SELECT * FROM external_triggers WHERE id = ? AND enabled = 1", params.triggerId);
  if (!trigger || asString(trigger.kind) !== "webhook") {
    return { accepted: false, reason: "触发器不存在或未启用" };
  }
  const secret = asString(trigger.webhook_secret);
  if (secret) {
    const expected = await computeHmacSha256Hex(secret, params.rawBody);
    if (!params.signatureHeader || !timingSafeEqualHex(params.signatureHeader, expected)) {
      return { accepted: false, signatureInvalid: true, reason: "Webhook HMAC-SHA256 验签失败" };
    }
  }
  const dedupeKey = String(params.deliveryKey || sha256Hex(params.rawBody).slice(0, 32));
  if (isRateLimited(host, params.triggerId, asNumber(trigger.max_per_hour, 20), now)) {
    return { accepted: false, rateLimited: true, reason: "已触发小时频率上限熔断" };
  }
  const rec = recordDeliveryIfNew(host, params.triggerId, dedupeKey, params.rawBody.slice(0, 200), now);
  if (!rec.inserted) {
    return { accepted: false, deduplicated: true, reason: "重复投递已幂等去重" };
  }
  const dispatchedPrompt = `${asString(trigger.prompt_template)}\n\n[Webhook 负载]\n${params.rawBody.slice(0, 4000)}`;
  return { accepted: true, reason: "已验签并放行派发", deliveryId: rec.deliveryId, dispatchedPrompt };
}

export interface FeedEntry {
  id: string;
  title: string;
  link: string;
  summary: string;
}

export function parseRssOrAtomEntries(xml: string): FeedEntry[] {
  const entries: FeedEntry[] = [];
  const blocks = xml.match(/<(?:item|entry)\b[\s\S]*?<\/(?:item|entry)>/gi) ?? [];
  const pickTag = (block: string, tag: string): string => {
    const m = block.match(new RegExp(`<${tag}\\b[^>]*>([\\s\\S]*?)<\\/${tag}>`, "i"));
    if (!m) return "";
    return m[1]!.replace(/^<!\[CDATA\[([\s\S]*?)\]\]>$/, "$1").replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim();
  };
  for (const block of blocks) {
    const title = pickTag(block, "title");
    const linkHref = block.match(/<link\b[^>]*href=["']([^"']+)["']/i)?.[1] ?? pickTag(block, "link");
    const id = pickTag(block, "guid") || pickTag(block, "id") || linkHref || sha256Hex(title).slice(0, 16);
    const summary = pickTag(block, "description") || pickTag(block, "summary") || pickTag(block, "content");
    if (!title && !linkHref) continue;
    entries.push({ id, title, link: linkHref, summary: summary.slice(0, 400) });
  }
  return entries;
}

export function processRssFeedPoll(
  host: TriggerHost,
  params: { triggerId: string; xml: string; now?: number },
): { newEntries: FeedEntry[]; skippedDuplicates: number; rateLimited: boolean; dispatchedPrompt?: string } {
  const now = params.now ?? Date.now();
  const trigger = host.one<Row>("SELECT * FROM external_triggers WHERE id = ? AND enabled = 1", params.triggerId);
  if (!trigger || asString(trigger.kind) !== "rss") {
    return { newEntries: [], skippedDuplicates: 0, rateLimited: false };
  }
  const maxPerHour = asNumber(trigger.max_per_hour, 20);
  const parsed = parseRssOrAtomEntries(params.xml);
  const newEntries: FeedEntry[] = [];
  let skippedDuplicates = 0;

  for (const entry of parsed) {
    if (isRateLimited(host, params.triggerId, maxPerHour, now)) {
      return { newEntries, skippedDuplicates, rateLimited: true };
    }
    const rec = recordDeliveryIfNew(host, params.triggerId, `rss:${entry.id}`, entry.title, now);
    if (rec.inserted) newEntries.push(entry);
    else skippedDuplicates += 1;
  }

  const dispatchedPrompt = newEntries.length > 0
    ? `${asString(trigger.prompt_template)}\n\n${newEntries.map((e, i) => `${i + 1}. ${e.title} (${e.link})\n${e.summary}`).join("\n\n")}`
    : undefined;
  return { newEntries, skippedDuplicates, rateLimited: false, dispatchedPrompt };
}

export function processWebpageChangePoll(
  host: TriggerHost,
  params: { triggerId: string; htmlOrText: string; now?: number },
): TriggerProcessResult & { contentHash?: string } {
  const now = params.now ?? Date.now();
  const trigger = host.one<Row>("SELECT * FROM external_triggers WHERE id = ? AND enabled = 1", params.triggerId);
  if (!trigger || asString(trigger.kind) !== "webpage") {
    return { accepted: false, reason: "网页监听触发器不存在或未启用" };
  }
  const normalizedText = String(params.htmlOrText ?? "")
    .replace(/<script[\s\S]*?<\/script>/gi, " ")
    .replace(/<style[\s\S]*?<\/style>/gi, " ")
    .replace(/<[^>]+>/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  const contentHash = sha256Hex(normalizedText).slice(0, 32);
  const previousHash = asString(trigger.last_hash);
  if (previousHash === contentHash) {
    return { accepted: false, deduplicated: true, reason: "网页正文未发生变化", contentHash };
  }
  if (isRateLimited(host, params.triggerId, asNumber(trigger.max_per_hour, 20), now)) {
    return { accepted: false, rateLimited: true, reason: "已触发小时频率上限熔断", contentHash };
  }
  host.sql.exec("UPDATE external_triggers SET last_hash = ?, updated_at = ? WHERE id = ?", contentHash, now, params.triggerId);
  const rec = recordDeliveryIfNew(host, params.triggerId, `web:${contentHash}`, normalizedText.slice(0, 200), now);
  if (!rec.inserted) {
    return { accepted: false, deduplicated: true, reason: "该内容版本已通知过", contentHash };
  }
  return {
    accepted: true,
    reason: previousHash ? "检测到网页正文变化" : "首次抓取建立网页基线",
    deliveryId: rec.deliveryId,
    contentHash,
    dispatchedPrompt: `${asString(trigger.prompt_template)}\n\n[网页最新摘要]\n${normalizedText.slice(0, 3000)}`,
  };
}
