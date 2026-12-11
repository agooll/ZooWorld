import test from "node:test";
import assert from "node:assert/strict";
import {
  activeGoalCount,
  botAvatarStyle,
  botBrowserEnabled,
  botProtected,
  botRailBotActive,
  botRailStatus,
  canDeleteBot,
  canPromoteRoomCoordinator,
  canRecoverSession,
  canRememberApproval,
  canRemoveRoomMember,
  canRenameBot,
  canSubmitComposer,
  contextBrowserEnabled,
  displayModelLabel,
  ensureCoordinatorMember,
  filterRoomsForBot,
  filterThreadsForBot,
  formatBotHoverSummary,
  formatModelCodeTag,
  groupPendingApprovals,
  isTurnActivelyRunning,
  mergeProposedMemories,
  pickAvailableBotName,
  recentActiveDirectThreadForBot,
  recentDirectThreadForBot,
  roomAvatarStack,
  routeLabelForMessage,
  shortModelName,
  splitBotRoleDisplay,
} from "./uiLayout.ts";
import {
  BOT_ANIMAL_PRESETS,
  BOT_AVATAR_PRESETS,
  DEFAULT_GLOBAL_PERMISSIONS,
  ROOM_TEMPLATES,
  botAvatarLabel,
  isUnassignedOrLegacyAvatar,
  isValidBotName,
  parseAnimalAvatarId,
  parseCustomAvatarAttachmentId,
  pickUniqueBotAnimalAvatar,
  pickUniqueBotAvatar,
  resolveBotAvatarMedia,
  resolveBotAvatarTone,
} from "../../../../packages/protocol/src/index.ts";

const bots = [
  { id: "aster", name: "Aster", instructions: "", model: "m", system: true, avatar: "✳" },
  { id: "arch", name: "架构师", instructions: "", model: "m", avatar: "🏛" },
  { id: "review", name: "评审员", instructions: "", model: "m", avatar: "🔍" },
  { id: "writer", name: "写作者", instructions: "", model: "m", avatar: "✍" },
  { id: "analyst", name: "分析师", instructions: "", model: "m", avatar: "📊" },
];

function member(botId, role = "member", removedAt) {
  return { botId, name: botId, model: "m", role, joinedAt: 1, removedAt };
}

test("avatar stack puts the coordinator first and folds the rest", () => {
  const room = {
    id: "r1",
    title: "发布组",
    coordinatorBotId: "arch",
    threadId: "t1",
    members: [
      member("review"),
      member("arch", "coordinator"),
      member("writer"),
      member("analyst"),
      member("gone", "member", 2),
    ],
    version: 0,
    createdAt: 1,
    updatedAt: 1,
  };
  const stack = roomAvatarStack(room.members, bots, 3);
  assert.deepEqual(stack.visible.map((entry) => entry.botId), ["arch", "review", "writer"]);
  assert.equal(stack.overflow, 1);
  assert.equal(stack.total, 4);
  assert.equal(stack.visible[0].avatar, "🏛");
});

test("avatar stack deduplicates a member listed twice", () => {
  const stack = roomAvatarStack([member("arch", "coordinator"), member("arch")], bots, 4);
  assert.equal(stack.total, 1);
  assert.equal(stack.overflow, 0);
});

test("routeLabelForMessage relies strictly on persisted routeKind and never guesses legacy messages", () => {
  assert.equal(routeLabelForMessage("room", { role: "assistant", routeKind: "decision" }), "智能路由");
  assert.equal(routeLabelForMessage("room", { role: "assistant", routeKind: "coordinator" }), "默认协调者");
  assert.equal(routeLabelForMessage("room", { role: "assistant", routeKind: "mention" }), "@提及路由");
  assert.equal(routeLabelForMessage("room", { role: "assistant", routeKind: undefined }), undefined);
  assert.equal(routeLabelForMessage("room", { role: "user", routeKind: "mention" }), undefined);
  assert.equal(routeLabelForMessage("direct", { role: "assistant", routeKind: "mention" }), undefined);
});

test("canSubmitComposer allows queuing new messages while turns are running", () => {
  assert.equal(canSubmitComposer({ value: "排队继续问", attachmentsCount: 0, disabled: false, sending: false, uploading: false, attachmentsDisabled: false }), true);
  assert.equal(canSubmitComposer({ value: "   ", attachmentsCount: 0 }), false);
  assert.equal(canSubmitComposer({ value: "正在发送中", attachmentsCount: 0, sending: true }), false);
  assert.equal(canSubmitComposer({ value: "带图但受限", attachmentsCount: 1, attachmentsDisabled: true }), false);
  assert.equal(isTurnActivelyRunning({ status: "running" }), true);
  assert.equal(isTurnActivelyRunning({ status: "waiting_approval" }), true);
  assert.equal(isTurnActivelyRunning({ status: "waiting_daemon" }), true);
  assert.equal(isTurnActivelyRunning({ status: "queued" }), false);
  assert.equal(isTurnActivelyRunning({ status: "completed" }), false);
});

test("system bots allow rename while staying delete-protected, and coordinators cannot be removed", () => {
  assert.equal(botProtected(bots[0]), true);
  assert.equal(botProtected(bots[1]), false);
  assert.equal(botProtected(null), false);
  assert.equal(canDeleteBot(bots[0]), false);
  assert.equal(canDeleteBot(bots[1]), true);
  assert.equal(canDeleteBot(null), false);
  assert.equal(canRenameBot(bots[0]), true);
  assert.equal(canRenameBot(bots[1]), true);
  assert.equal(canRenameBot(null), false);

  const room = {
    id: "r1",
    title: "发布组",
    coordinatorBotId: "arch",
    threadId: "t1",
    members: [member("arch", "coordinator"), member("review"), member("gone", "member", 9)],
    version: 0,
    createdAt: 1,
    updatedAt: 1,
  };
  assert.equal(canRemoveRoomMember(room, "arch"), false);
  assert.equal(canRemoveRoomMember(room, "review"), true);
  assert.equal(canRemoveRoomMember(room, "gone"), false);
  assert.equal(canRemoveRoomMember(room, "stranger"), false);
  assert.equal(canPromoteRoomCoordinator(room, "arch"), false);
  assert.equal(canPromoteRoomCoordinator(room, "review"), true);
  assert.equal(canPromoteRoomCoordinator(room, "gone"), false);
  assert.equal(canPromoteRoomCoordinator(room, "stranger"), false);
});

test("active goal attention ignores finished states", () => {
  assert.equal(activeGoalCount([]), 0);
  assert.equal(activeGoalCount([
    { status: "running" },
    { status: "blocked" },
    { status: "completed" },
    { status: "failed" },
    { status: "cancelled" },
  ]), 2);
});

test("room creation always keeps the coordinator and removes duplicates", () => {
  assert.deepEqual(ensureCoordinatorMember(["a", "b"], "c"), ["c", "a", "b"]);
  assert.deepEqual(ensureCoordinatorMember(["c", "a", "a"], "c"), ["c", "a"]);
  assert.deepEqual(ensureCoordinatorMember(["a"], ""), ["a"]);
});

test("short model name keeps the tail of a provider id", () => {
  assert.equal(shortModelName("opencode-go/deepseek-v4.1-flash"), "deepseek-v4.1-flash");
  assert.equal(shortModelName("pi:eca0f83c-29b8-49b2-a8b5-7344961cce76/deepseek-v4.1-flash"), "deepseek-v4.1-flash");
  assert.equal(shortModelName("pi:prof1/openai%2Fgpt-6.1-sol"), "gpt-6.1-sol");
  assert.equal(shortModelName("local-model"), "local-model");
  assert.equal(
    displayModelLabel("pi:eca0f83c-29b8-49b2-a8b5-7344961cce76/deepseek-v4.1-flash", [
      { id: "pi:eca0f83c-29b8-49b2-a8b5-7344961cce76/deepseek-v4.1-flash", label: "DeepSeek V4.1 Flash", provider: "OpenCode Go" },
    ]),
    "DeepSeek V4.1 Flash",
  );
  assert.equal(
    formatModelCodeTag("pi:eca0f83c-29b8-49b2-a8b5-7344961cce76/deepseek-v4.1-flash"),
    "API · deepseek-v4.1-flash",
  );
});

test("pending approvals follow their own turn and stay at the bottom when the turn has no message", () => {
  const approvals = [
    { id: "a1", turnId: "t1", status: "pending" },
    { id: "a2", turnId: "t1", status: "pending" },
    { id: "a3", turnId: "gone", status: "pending" },
    { id: "a4", turnId: "t1", status: "allowed" },
  ];
  const messages = [
    { role: "user", turnId: "t1" },
    { role: "assistant", turnId: "t1" },
    { role: "assistant", turnId: "t2" },
  ];
  const { byTurn, inlineIds } = groupPendingApprovals(approvals, messages);
  assert.deepEqual([...(byTurn.get("t1") ?? [])].map((item) => item.id), ["a1", "a2"]);
  assert.deepEqual([...inlineIds].sort(), ["a1", "a2"]);
  assert.equal(inlineIds.has("a3"), false);
  assert.equal(byTurn.has("gone"), true);
});

test("a pending approval never jumps inline before its assistant message exists", () => {
  const { inlineIds, byTurn } = groupPendingApprovals(
    [{ id: "a1", turnId: "t1", status: "pending" }],
    [{ role: "user", turnId: "t1" }],
  );
  assert.equal(byTurn.size, 1);
  assert.equal(inlineIds.size, 0);
});
test("bot rail picks the newest direct thread for a bot and ignores rooms/lanes", () => {
  const thread = (id, botId, kind, updatedAt, roomId) => ({ id, botId, title: id, model: "m", kind, updatedAt, createdAt: updatedAt, ...(roomId ? { roomId } : {}) });
  const threads = [
    thread("old", "arch", "direct", 10),
    thread("new", "arch", "direct", 30),
    thread("room", "arch", "room", 40, "r1"),
    thread("lane", "arch", "lane", 50),
    thread("other", "review", "direct", 60),
  ];
  assert.equal(recentDirectThreadForBot(threads, "arch")?.id, "new");
  assert.equal(recentDirectThreadForBot(threads, "missing"), undefined);
  assert.equal(recentDirectThreadForBot(threads, ""), undefined);
});

test("bot rail avatar colors are stable per bot and differ across bots", () => {
  const first = botAvatarStyle("arch", "🏛");
  const again = botAvatarStyle("arch", "🏛");
  const other = botAvatarStyle("review", "🔍");
  assert.deepEqual(first, again);
  assert.notEqual(first.background, other.background);
  assert.match(first.background, /^linear-gradient\(140deg, hsl\(\d+ 62% 46%\), hsl\(\d+ 64% 38%\)\)$/);
});

test("bot rail status only reports real model availability", () => {
  assert.equal(botRailStatus({ model: "a" }, [{ id: "a" }]), "ready");
  assert.equal(botRailStatus({ model: "a" }, [{ id: "a", executable: false }]), "unready");
  assert.equal(botRailStatus({ model: "missing" }, [{ id: "a" }]), "unknown");
  assert.equal(botRailStatus({ model: "a" }, undefined), "unknown");
});

test("bot rail active state never treats a room or lane thread as the bot direct thread", () => {
  const base = { botId: "arch", title: "t", model: "m", createdAt: 1, updatedAt: 1 };
  assert.equal(botRailBotActive({ ...base, id: "d", kind: "direct" }, "arch"), true);
  assert.equal(botRailBotActive({ ...base, id: "r", kind: "room", roomId: "r1" }, "arch"), false);
  assert.equal(botRailBotActive({ ...base, id: "l", kind: "lane" }, "arch"), false);
  assert.equal(botRailBotActive({ ...base, botId: "review", id: "d", kind: "direct" }, "arch"), false);
  assert.equal(botRailBotActive(undefined, "arch"), false);
});

test("remember approval mirrors the Worker read/edit whitelist and verified single path", () => {
  const base = { engineKind: "edit", path: "/ws/a.txt", pathKey: "\\ws\\a.txt", verified: true, reusable: true };
  assert.equal(canRememberApproval({ ...base, kind: "edit" }), true);
  assert.equal(canRememberApproval({ ...base, kind: "read" }), true);
  // 伪造 daemon 声称 shell/glob 可复用，UI 也不能暗示可以记住。
  assert.equal(canRememberApproval({ ...base, kind: "shell" }), false);
  assert.equal(canRememberApproval({ ...base, kind: "glob" }), false);
  assert.equal(canRememberApproval({ ...base, kind: "external" }), false);
  assert.equal(canRememberApproval({ ...base, kind: "other" }), false);
  assert.equal(canRememberApproval({ ...base, kind: "edit", verified: false }), false);
  assert.equal(canRememberApproval({ ...base, kind: "edit", reusable: false }), false);
  assert.equal(canRememberApproval({ ...base, kind: "edit", pathKey: undefined }), false);
  assert.equal(canRememberApproval(undefined), false);
  // 多路径（含旧/伪造 reusable=true）即使单条 path/pathKey 完整也不能记住。
  assert.equal(canRememberApproval({
    ...base,
    kind: "edit",
    paths: [{ path: "/ws/a.txt", pathKey: "\\ws\\a.txt" }, { path: "/ws/b.txt", pathKey: "\\ws\\b.txt" }],
  }), false);
});

test("proposed memories keep personal and team proposals and defer to the newest parent/SSE status", () => {
  const memory = (id, status, value = id) => ({
    id,
    botId: "arch",
    scope: "room",
    roomId: "r1",
    key: id,
    value,
    source: "room",
    confidence: 1,
    status,
    createdAt: 1,
    updatedAt: 1,
    proposedByBotId: "arch",
  });
  // 仅本地可见的 proposed 保留。
  assert.deepEqual(mergeProposedMemories([memory("a", "proposed")], []).map((item) => item.id), ["a"]);
  // 别处已接受/拒绝后，父级最新状态覆盖本地快照，不能继续显示待确认。
  assert.deepEqual(mergeProposedMemories([memory("a", "proposed")], [memory("a", "accepted")]), []);
  assert.deepEqual(mergeProposedMemories([memory("a", "proposed")], [memory("a", "rejected")]), []);
  // 父级仍是 proposed 时以父级内容为准（例如被再次编辑）。
  const merged = mergeProposedMemories([memory("a", "proposed", "old")], [memory("a", "proposed", "new")]);
  assert.equal(merged.length, 1);
  assert.equal(merged[0].value, "new");
  // 个人（global/thread）待确认提议同样保留，不能只显示房间提议。
  const personal = { ...memory("g", "proposed"), scope: "global", roomId: undefined };
  assert.deepEqual(mergeProposedMemories([personal], []).map((item) => item.id), ["g"]);
  assert.deepEqual(mergeProposedMemories([personal], [memory("g", "accepted")]), []);
});

test("deleted memory ids are excluded from merged proposals on both snapshots", () => {
  const memory = (id, status = "proposed") => ({
    id,
    botId: "arch",
    scope: "room",
    roomId: "r1",
    key: id,
    value: id,
    source: "room",
    confidence: 1,
    status,
    createdAt: 1,
    updatedAt: 1,
    proposedByBotId: "arch",
  });
  // 跨标签删除只通过 SSE 通知，父级与本地快照都可能仍持有旧行。
  assert.deepEqual(
    mergeProposedMemories([memory("gone"), memory("kept")], [memory("gone")], ["gone"]).map((item) => item.id),
    ["kept"],
  );
  // Set 也可以作为排除源；不存在的 ID 不影响结果。
  assert.deepEqual(
    mergeProposedMemories([memory("gone")], [memory("kept")], new Set(["gone", "unknown"])).map((item) => item.id),
    ["kept"],
  );
});

test("session recovery is limited to before_accept load failures and never rooms", () => {
  const turn = (patch = {}) => ({
    status: "failed",
    failureClass: "before_accept",
    sessionLoadFailed: true,
    ...patch,
  });
  assert.equal(canRecoverSession(turn(), { threadKind: "direct" }), true);
  // 房间轮与目标步骤工作线程都保持原路由，本版本明确不提供按钮。
  assert.equal(canRecoverSession(turn(), { threadKind: "room" }), false);
  assert.equal(canRecoverSession(turn(), { threadKind: "lane" }), false);
  // 已产生输出/未知副作用不得获得恢复按钮。
  assert.equal(canRecoverSession(turn({ failureClass: "after_accept" })), false);
  assert.equal(canRecoverSession(turn({ failureClass: "unknown" })), false);
  // 已消费、普通失败、成功与旧记录都不显示。
  assert.equal(canRecoverSession(turn({ recoveredByTurnId: "turn-new" })), false);
  assert.equal(canRecoverSession(turn({ sessionLoadFailed: false })), false);
  assert.equal(canRecoverSession(turn({ status: "completed" })), false);
  assert.equal(canRecoverSession(undefined), false);
  // 后端权威判定优先：有 recoveryEligible 时不再用本地规则推断。
  assert.equal(canRecoverSession(turn({ recoveryEligible: false }), { threadKind: "direct" }), false);
  assert.equal(canRecoverSession(turn({ recoveryEligible: true }), { threadKind: "direct" }), true);
  assert.equal(canRecoverSession(turn({ recoveryEligible: false, failureClass: "before_accept" })), false);
  // 旧记录回退规则同样排除目标步骤轮与规划轮。
  assert.equal(canRecoverSession(turn({ goalId: "goal-1" })), false);
  assert.equal(canRecoverSession(turn({ stepId: "step-1" })), false);
  assert.equal(canRecoverSession(turn({ mode: "plan" })), false);
});

test("bot rail scoping filters direct threads, active rooms, and resolves browser availability", () => {
  const mkThread = (patch) => ({
    id: "t1",
    botId: "b1",
    title: "t",
    model: "m",
    kind: "direct",
    updatedAt: 10,
    createdAt: 10,
    ...patch,
  });
  const threads = [
    mkThread({ id: "b1-arch", botId: "b1", updatedAt: 99, archivedAt: 100 }),
    mkThread({ id: "b1-live", botId: "b1", updatedAt: 20 }),
    mkThread({ id: "b2-live", botId: "b2", updatedAt: 50 }),
    mkThread({ id: "lane", botId: "b1", kind: "lane", updatedAt: 80 }),
    mkThread({ id: "room-t", botId: "b1", kind: "room", roomId: "r1", updatedAt: 90 }),
  ];
  assert.equal(recentActiveDirectThreadForBot(threads, "b1")?.id, "b1-live");
  assert.deepEqual(filterThreadsForBot(threads, "b1").map((t) => t.id), ["b1-arch", "b1-live"]);
  assert.deepEqual(filterThreadsForBot(threads, "").map((t) => t.id), ["b1-arch", "b1-live", "b2-live"]);
  assert.equal(botRailBotActive(threads[4], "b2", "b2"), true);
  assert.equal(botRailBotActive(threads[4], "b1", "b2"), false);

  const rooms = [
    { id: "r1", title: "全员", members: [{ botId: "b1" }, { botId: "b2", removedAt: 1 }] },
    { id: "r2", title: "双人", members: [{ botId: "b2" }] },
    { id: "r3", title: "归档", archivedAt: 1, members: [{ botId: "b1" }] },
  ];
  assert.deepEqual(filterRoomsForBot(rooms, "b1").map((r) => r.id), ["r1"]);
  assert.deepEqual(filterRoomsForBot(rooms, "b2").map((r) => r.id), ["r2"]);

  assert.equal(botBrowserEnabled({}, DEFAULT_GLOBAL_PERMISSIONS), true);
  assert.equal(botBrowserEnabled({ permissionOverrides: { computer: "never" } }, DEFAULT_GLOBAL_PERMISSIONS), false);
  assert.equal(botBrowserEnabled({ permissionOverrides: { computer: "ask" } }, { ...DEFAULT_GLOBAL_PERMISSIONS, computer: "never" }), true);
  assert.equal(contextBrowserEnabled({ bot: { permissionOverrides: { computer: "never" } }, globalPermissions: DEFAULT_GLOBAL_PERMISSIONS }), false);
  assert.equal(contextBrowserEnabled({
    room: { settings: { permissionOverrides: { computer: "ask" } } },
    bot: { permissionOverrides: { computer: "never" } },
    globalPermissions: DEFAULT_GLOBAL_PERMISSIONS,
  }), true);
  assert.equal(contextBrowserEnabled({
    room: { settings: { permissionOverrides: { computer: "never" } } },
    bot: { permissionOverrides: { computer: "ask" } },
    globalPermissions: DEFAULT_GLOBAL_PERMISSIONS,
  }), false);

  const uniqueSet = new Set();
  for (let i = 0; i < BOT_AVATAR_PRESETS.length; i += 1) {
    const next = pickUniqueBotAvatar([...uniqueSet], undefined, () => 0);
    uniqueSet.add(next);
  }
  assert.equal(uniqueSet.size, BOT_AVATAR_PRESETS.length);
  assert.equal(resolveBotAvatarTone("role:slate"), "slate");
  assert.doesNotMatch(botAvatarLabel("role:slate"), /^role:/);

  const animalSet = new Set();
  for (let i = 0; i < BOT_ANIMAL_PRESETS.length; i += 1) {
    const next = pickUniqueBotAnimalAvatar([...animalSet], undefined, () => 0);
    animalSet.add(next);
  }
  assert.equal(animalSet.size, BOT_ANIMAL_PRESETS.length);
  assert.equal(parseAnimalAvatarId("zoo:owl"), "owl");
  assert.equal(resolveBotAvatarTone("zoo:owl"), "violet");
  assert.equal(botAvatarLabel("zoo:owl"), "猫头鹰");
  assert.equal(isUnassignedOrLegacyAvatar("zoo:owl"), false);
  const customId = "01234567-89ab-cdef-0123-456789abcdef";
  assert.equal(parseCustomAvatarAttachmentId(`attachment://${customId}`), customId);
  assert.equal(isUnassignedOrLegacyAvatar(`attachment://${customId}`), false);
  assert.deepEqual(
    resolveBotAvatarMedia(`attachment://${customId}`).src,
    `/api/attachments/${customId}`,
  );
  assert.equal(resolveBotAvatarMedia("zoo:lion").src, "/avatars/lion.png");
});

test("bot hover summary shows name + role title and pickAvailableBotName avoids duplicates", () => {
  assert.deepEqual(
    splitBotRoleDisplay({ roleDescription: "架构师 · 拆解复杂需求，设计清晰可验证的架构" }),
    { roleTitle: "架构师", roleDetail: "拆解复杂需求，设计清晰可验证的架构" },
  );
  assert.deepEqual(
    splitBotRoleDisplay({ roleDescription: "全栈开发：负责端到端交付" }),
    { roleTitle: "全栈开发", roleDetail: "负责端到端交付" },
  );
  assert.deepEqual(
    splitBotRoleDisplay({ system: true, roleDescription: "" }),
    { roleTitle: "默认主控", roleDetail: "" },
  );

  const hover = formatBotHoverSummary(
    { name: "Vega", roleDescription: "架构师 · 拆解复杂需求，设计清晰可验证的架构" },
    { active: true },
  );
  assert.equal(hover.title, "Vega");
  assert.equal(hover.roleTitle, "架构师");
  assert.equal(hover.roleDetail, "拆解复杂需求，设计清晰可验证的架构");
  assert.equal(hover.stateLabel, "对话列表中");
  assert.match(hover.text, /^Vega · 架构师/);

  const existing = [
    { id: "1", name: "Vega" },
    { id: "2", name: "vega-2" },
    { id: "3", name: "Orion" },
  ];
  assert.equal(pickAvailableBotName("Vega", existing), "Vega-3");
  assert.equal(pickAvailableBotName("Vega", existing, "1"), "Vega");
  assert.equal(pickAvailableBotName("Sirius", existing), "Sirius");

  assert.ok(ROOM_TEMPLATES.length >= 5);
  for (const tpl of ROOM_TEMPLATES) {
    assert.ok(tpl.roles.length >= 3);
    for (const role of tpl.roles) {
      assert.equal(isValidBotName(role.name), true, `${tpl.id}:${role.name} must be valid bot name`);
    }
  }
});
