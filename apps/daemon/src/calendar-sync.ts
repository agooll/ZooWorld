/**
 * W3-1：日历与待办双向同步（CalDAV / iCalendar `.ics` 单源 MVP）。
 *
 * 支持标准 VEVENT / VTODO 解析与序列化、基于 UID + ETag 的增量去重与冲突保护、
 * 只读/读写权限隔离，以及会前资料准备简报与会后行动项回写。
 */

export type CalendarPermission = "read_only" | "read_write";

export interface CalendarEventItem {
  uid: string;
  summary: string;
  description?: string;
  location?: string;
  startIso: string;
  endIso?: string;
  etag?: string;
  updatedAt: number;
  kind: "event" | "todo";
  status?: "confirmed" | "cancelled" | "completed" | "needs_action";
}

export interface CalendarSyncState {
  itemsByUid: Record<string, CalendarEventItem>;
  lastSyncedAt: number;
}

export interface CalendarSyncDiff {
  added: CalendarEventItem[];
  updated: CalendarEventItem[];
  unchanged: number;
  conflicts: Array<{ uid: string; reason: string; local: CalendarEventItem; remote: CalendarEventItem }>;
  nextState: CalendarSyncState;
}

function unescapeIcs(text: string): string {
  return text
    .replace(/\\n/gi, "\n")
    .replace(/\\,/g, ",")
    .replace(/\\;/g, ";")
    .replace(/\\\\/g, "\\");
}

function escapeIcs(text: string): string {
  return String(text ?? "")
    .replace(/\\/g, "\\\\")
    .replace(/;/g, "\\;")
    .replace(/,/g, "\\,")
    .replace(/\r?\n/g, "\\n");
}

function parseIcsDateToIso(raw: string): string {
  const clean = raw.trim();
  // 20261215T093000Z or 20261215T093000
  const m = clean.match(/^(\d{4})(\d{2})(\d{2})(?:T(\d{2})(\d{2})(\d{2})(Z)?)?$/);
  if (!m) return clean;
  const [, y, mo, d, hh = "00", mm = "00", ss = "00", z = ""] = m;
  return `${y}-${mo}-${d}T${hh}:${mm}:${ss}${z || "Z"}`;
}

function formatIsoToIcsUtc(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso.replace(/[-:]/g, "").slice(0, 15) + "Z";
  return d.toISOString().replace(/[-:]/g, "").replace(/\.\d{3}Z$/, "Z");
}

export function parseICalendarFeed(icsText: string, etag?: string): CalendarEventItem[] {
  // 展开 RFC 5545 折行（CRLF + 空格/制表符）
  const unfolded = String(icsText ?? "").replace(/\r?\n[ \t]/g, "");
  const lines = unfolded.split(/\r?\n/);
  const items: CalendarEventItem[] = [];
  let currentKind: "event" | "todo" | null = null;
  let fields: Record<string, string> = {};

  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (line === "BEGIN:VEVENT") { currentKind = "event"; fields = {}; continue; }
    if (line === "BEGIN:VTODO") { currentKind = "todo"; fields = {}; continue; }
    if (line === "END:VEVENT" || line === "END:VTODO") {
      if (currentKind && fields.UID && fields.SUMMARY) {
        const rawStatus = (fields.STATUS ?? "").toUpperCase();
        const status: CalendarEventItem["status"] = rawStatus === "CANCELLED"
          ? "cancelled"
          : rawStatus === "COMPLETED"
            ? "completed"
            : rawStatus === "NEEDS-ACTION"
              ? "needs_action"
              : "confirmed";
        const lastMod = fields["LAST-MODIFIED"] ? Date.parse(parseIcsDateToIso(fields["LAST-MODIFIED"])) : Date.now();
        items.push({
          uid: fields.UID,
          summary: unescapeIcs(fields.SUMMARY),
          description: fields.DESCRIPTION ? unescapeIcs(fields.DESCRIPTION) : undefined,
          location: fields.LOCATION ? unescapeIcs(fields.LOCATION) : undefined,
          startIso: parseIcsDateToIso(fields.DTSTART ?? fields.DUE ?? new Date().toISOString()),
          endIso: fields.DTEND ? parseIcsDateToIso(fields.DTEND) : undefined,
          etag: fields["X-ETAG"] ?? etag,
          updatedAt: Number.isFinite(lastMod) ? lastMod : Date.now(),
          kind: currentKind,
          status,
        });
      }
      currentKind = null;
      fields = {};
      continue;
    }
    if (!currentKind) continue;
    const colon = line.indexOf(":");
    if (colon < 0) continue;
    const rawKey = line.slice(0, colon).split(";")[0]!.toUpperCase();
    fields[rawKey] = line.slice(colon + 1);
  }
  return items;
}

export function serializeCalendarItemToIcs(item: CalendarEventItem): string {
  const block = item.kind === "todo" ? "VTODO" : "VEVENT";
  const lines = [
    "BEGIN:VCALENDAR",
    "VERSION:2.0",
    "PRODID:-//Zoo World//Personal Agent//CN",
    `BEGIN:${block}`,
    `UID:${escapeIcs(item.uid)}`,
    `SUMMARY:${escapeIcs(item.summary)}`,
    item.kind === "todo" ? `DUE:${formatIsoToIcsUtc(item.startIso)}` : `DTSTART:${formatIsoToIcsUtc(item.startIso)}`,
  ];
  if (item.endIso && item.kind === "event") lines.push(`DTEND:${formatIsoToIcsUtc(item.endIso)}`);
  if (item.description) lines.push(`DESCRIPTION:${escapeIcs(item.description)}`);
  if (item.location) lines.push(`LOCATION:${escapeIcs(item.location)}`);
  if (item.status) lines.push(`STATUS:${item.status.toUpperCase().replace("_", "-")}`);
  lines.push(`END:${block}`, "END:VCALENDAR");
  return lines.join("\r\n");
}

export function reconcileCalendarSync(
  prevState: CalendarSyncState,
  remoteItems: readonly CalendarEventItem[],
  options: { localDirtyUids?: readonly string[]; now?: number } = {},
): CalendarSyncDiff {
  const dirty = new Set(options.localDirtyUids ?? []);
  const nextMap: Record<string, CalendarEventItem> = { ...prevState.itemsByUid };
  const added: CalendarEventItem[] = [];
  const updated: CalendarEventItem[] = [];
  const conflicts: CalendarSyncDiff["conflicts"] = [];
  let unchanged = 0;

  for (const remote of remoteItems) {
    const local = prevState.itemsByUid[remote.uid];
    if (!local) {
      nextMap[remote.uid] = remote;
      added.push(remote);
      continue;
    }
    const sameContent =
      local.summary === remote.summary &&
      local.startIso === remote.startIso &&
      local.endIso === remote.endIso &&
      local.description === remote.description &&
      local.status === remote.status &&
      (local.etag === remote.etag || !remote.etag);
    if (sameContent) {
      unchanged += 1;
      continue;
    }
    if (dirty.has(remote.uid)) {
      conflicts.push({
        uid: remote.uid,
        reason: "本地与远端同时修改，已保留本地副本等待人工确认合并",
        local,
        remote,
      });
      continue;
    }
    nextMap[remote.uid] = remote;
    updated.push(remote);
  }

  return {
    added,
    updated,
    unchanged,
    conflicts,
    nextState: {
      itemsByUid: nextMap,
      lastSyncedAt: options.now ?? Date.now(),
    },
  };
}

export async function pushCalendarItemCalDav(
  item: CalendarEventItem,
  config: {
    baseUrl: string;
    permission: CalendarPermission;
    authHeader?: string;
    expectedEtag?: string;
    fetchImpl?: typeof fetch;
  },
): Promise<{ ok: boolean; status: number; etag?: string; error?: string }> {
  if (config.permission !== "read_write") {
    return { ok: false, status: 403, error: "当前日历连接器处于只读权限（read_only），禁止回写远端日程/待办" };
  }
  const fetchImpl = config.fetchImpl ?? globalThis.fetch;
  const targetUrl = `${config.baseUrl.replace(/\/+$/, "")}/${encodeURIComponent(item.uid)}.ics`;
  const headers: Record<string, string> = {
    "content-type": "text/calendar; charset=utf-8",
  };
  if (config.authHeader) headers.authorization = config.authHeader;
  if (config.expectedEtag) headers["if-match"] = config.expectedEtag;

  const res = await fetchImpl(targetUrl, {
    method: "PUT",
    headers,
    body: serializeCalendarItemToIcs(item),
  });
  if (res.status === 412) {
    return { ok: false, status: 412, error: "远端 ETag 已变化（HTTP 412 冲突保护），请先同步再写回" };
  }
  if (!res.ok) {
    return { ok: false, status: res.status, error: `CalDAV 写入失败 HTTP ${res.status}` };
  }
  return { ok: true, status: res.status, etag: res.headers.get("etag") ?? undefined };
}

export function buildMeetingPrepBrief(events: readonly CalendarEventItem[], windowHours = 24, now = Date.now()): string {
  const horizon = now + windowHours * 3600_000;
  const upcoming = events
    .filter((e) => e.kind === "event" && e.status !== "cancelled")
    .filter((e) => {
      const ts = Date.parse(e.startIso);
      return Number.isFinite(ts) && ts >= now && ts <= horizon;
    })
    .sort((a, b) => Date.parse(a.startIso) - Date.parse(b.startIso));
  if (upcoming.length === 0) return `未来 ${windowHours} 小时内暂无日程安排。`;
  return [
    `未来 ${windowHours} 小时日程与会前准备（共 ${upcoming.length} 项）：`,
    ...upcoming.map((e, idx) => `${idx + 1}. [${e.startIso}] ${e.summary}${e.location ? ` @ ${e.location}` : ""}${e.description ? `\n   背景：${e.description.slice(0, 200)}` : ""}`),
  ].join("\n");
}
