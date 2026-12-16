import assert from "node:assert/strict";
import test from "node:test";
import {
  buildMeetingPrepBrief,
  parseICalendarFeed,
  pushCalendarItemCalDav,
  reconcileCalendarSync,
  serializeCalendarItemToIcs,
} from "./calendar-sync.ts";

test("CalDAV ICS parsing, deduplication, conflict protection, and read-only write guard", async () => {
  const ics = [
    "BEGIN:VCALENDAR",
    "VERSION:2.0",
    "BEGIN:VEVENT",
    "UID:evt-101",
    "SUMMARY:架构评审会",
    "DESCRIPTION:评审 Zoo World 语义检索与 DLP 方案",
    "LOCATION:会议室 A",
    "DTSTART:20261215T020000Z",
    "DTEND:20261215T030000Z",
    "STATUS:CONFIRMED",
    "END:VEVENT",
    "BEGIN:VTODO",
    "UID:todo-202",
    "SUMMARY:输出会议行动项",
    "DUE:20261215T100000Z",
    "STATUS:NEEDS-ACTION",
    "END:VTODO",
    "END:VCALENDAR",
  ].join("\r\n");

  const parsed = parseICalendarFeed(ics, '"etag-1"');
  assert.equal(parsed.length, 2);
  assert.equal(parsed[0]?.uid, "evt-101");
  assert.equal(parsed[1]?.kind, "todo");

  // 首次同步全部新增，二次同步完全去重
  const first = reconcileCalendarSync({ itemsByUid: {}, lastSyncedAt: 0 }, parsed, { now: 1000 });
  assert.equal(first.added.length, 2);
  assert.equal(first.conflicts.length, 0);

  const second = reconcileCalendarSync(first.nextState, parsed, { now: 2000 });
  assert.equal(second.added.length, 0);
  assert.equal(second.updated.length, 0);
  assert.equal(second.unchanged, 2);

  // 本地脏数据与远端更新冲突时保留本地并报告冲突
  const modifiedRemote = [{ ...parsed[0]!, summary: "架构评审会（改期）", etag: '"etag-2"' }];
  const conflictSync = reconcileCalendarSync(first.nextState, modifiedRemote, { localDirtyUids: ["evt-101"], now: 3000 });
  assert.equal(conflictSync.conflicts.length, 1);
  assert.equal(conflictSync.nextState.itemsByUid["evt-101"]?.summary, "架构评审会");

  // 只读权限禁止写回
  const readOnlyRes = await pushCalendarItemCalDav(parsed[1]!, {
    baseUrl: "https://cal.example.com/dav/user",
    permission: "read_only",
  });
  assert.equal(readOnlyRes.ok, false);
  assert.equal(readOnlyRes.status, 403);

  // 读写权限写回携带 If-Match 并处理 412 冲突
  const conflictWrite = await pushCalendarItemCalDav(parsed[1]!, {
    baseUrl: "https://cal.example.com/dav/user",
    permission: "read_write",
    expectedEtag: '"etag-1"',
    fetchImpl: async (_url, init) => {
      assert.equal(init?.method, "PUT");
      return new Response("", { status: 412 });
    },
  });
  assert.equal(conflictWrite.ok, false);
  assert.equal(conflictWrite.status, 412);

  // 序列化往返 + 会前准备简报
  const roundTripped = parseICalendarFeed(serializeCalendarItemToIcs(parsed[0]!));
  assert.equal(roundTripped[0]?.summary, "架构评审会");
  const brief = buildMeetingPrepBrief(parsed, 24, Date.parse("2026-12-15T00:00:00Z"));
  assert.match(brief, /架构评审会/);
});
