import assert from "node:assert/strict";
import { realpathSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import test from "node:test";
import { createServer } from "vite";
import { resolveBrowserAddressInput } from "../../../../../packages/protocol/src/index.ts";
import { createComposerDraft } from "../../hooks/composerDraft.ts";

// Canonicalize drive-letter casing on Windows so top-level react/react-dom/server
// share the exact same module instance that Vite's SSR loader resolves.
const canonicalRequire = createRequire(realpathSync.native(import.meta.filename));
const { createElement } = canonicalRequire("react");
const { renderToStaticMarkup } = canonicalRequire("react-dom/server");

test("composer draft delivers immediate input, functional edits and resets only to active subscribers", () => {
  const draft = createComposerDraft();
  const updates = [];
  const unsubscribe = draft.subscribe(() => updates.push(draft.get()));
  draft.set("你好");
  draft.set("你好");
  draft.set((text) => text + " @bot");
  assert.equal(draft.get(), "你好 @bot");
  draft.set("");
  unsubscribe();
  draft.set("next");
  assert.deepEqual(updates, ["你好", "你好 @bot", ""]);
  assert.equal(createComposerDraft().get(), "");
});

test("ordinary typing only changes toolbar state once and keeps the full send text", () => {
  const draft = createComposerDraft();
  let previous = draft.getToolbarSnapshot();
  let changes = 0;
  draft.subscribe(() => {
    const current = draft.getToolbarSnapshot();
    if (previous !== current) changes++;
    previous = current;
  });
  const text = "连续输入abc".repeat(100);
  for (const char of text) draft.set((value) => value + char);
  assert.equal(changes, 1);
  assert.equal(draft.get(), text);
  draft.set("   ");
  assert.equal(draft.getToolbarSnapshot(), "");
  draft.set(" /pl");
  assert.equal(draft.getToolbarSnapshot(), "/pl");
  draft.set("/plan\nmore");
  assert.equal(draft.getToolbarSnapshot(), "text");
});

const webRoot = realpathSync.native(path.resolve(import.meta.dirname, "../../.."));

test("component render: manual paused room hides 0/0 bar and goal attachment warning avoids nonexistent queue hint", async () => {
  const vite = await createServer({
    root: webRoot,
    logLevel: "silent",
    appType: "custom",
    server: { middlewareMode: true, ws: false },
  });

  try {
    const [{ RoomChatControls }, { Composer }, { AsterMark }, { BotFace }, { RoomAvatarCollage }, { Sidebar }, { BotRail }, { BotPanel }, { selectRailBots }, { computeChatHeaderMeta }, { DirectHeaderIdentity }, { MessageItem }, { ApprovalCard }, { ChangesDrawer }, { ExternalSessionsModal }, { BrowserPreviewPane }, { AskCard }, { CommandPalette }, { OverviewHubModal }, { AboutAndDreamModal }, { PinnedAppsModal }] = await Promise.all([
      vite.ssrLoadModule("/src/components/chat/RoomChatControls.tsx"),
      vite.ssrLoadModule("/src/components/Composer.tsx"),
      vite.ssrLoadModule("/src/components/AsterMark.tsx"),
      vite.ssrLoadModule("/src/components/BotFace.tsx"),
      vite.ssrLoadModule("/src/components/RoomAvatarCollage.tsx"),
      vite.ssrLoadModule("/src/components/Sidebar.tsx"),
      vite.ssrLoadModule("/src/components/BotRail.tsx"),
      vite.ssrLoadModule("/src/components/BotPanel.tsx"),
      vite.ssrLoadModule("/src/hooks/usePinnedRailBots.ts"),
      vite.ssrLoadModule("/src/components/chat/ChatViewSections.tsx"),
      vite.ssrLoadModule("/src/components/chat/ChatHeaderSections.tsx"),
      vite.ssrLoadModule("/src/components/MessageItem.tsx"),
      vite.ssrLoadModule("/src/components/ApprovalCard.tsx"),
      vite.ssrLoadModule("/src/components/ChangesDrawer.tsx"),
      vite.ssrLoadModule("/src/components/ExternalSessionsModal.tsx"),
      vite.ssrLoadModule("/src/components/BrowserPreviewPane.tsx"),
      vite.ssrLoadModule("/src/components/AskCard.tsx"),
      vite.ssrLoadModule("/src/components/CommandPalette.tsx"),
      vite.ssrLoadModule("/src/components/OverviewHubModal.tsx"),
      vite.ssrLoadModule("/src/components/AboutAndDreamModal.tsx"),
      vite.ssrLoadModule("/src/components/PinnedAppsModal.tsx"),
    ]);

    // Composer model controls are visible next to send, with the selected level.
    const quickSettings = {models:[{id:"openai/gpt-6.2-sol",label:"GPT-6.2 Sol",provider:"openai"}],value:"openai/gpt-6.2-sol",
      effortOptions:[{value:"low",label:"Low"},{value:"max",label:"Max"}],effortValue:"max",
      onModelChange:async()=>{},onEffortChange:async()=>{}};
    const quickHtml=renderToStaticMarkup(createElement(Composer,{value:"hello",mode:"execute",boost:true,onModeChange:()=>{},onTurboChange:()=>{},onBoostChange:()=>{},modelSettings:quickSettings,sending:false,running:false,onChange:()=>{},onAttachFiles:()=>{},onSend:()=>{}}));
    assert.match(quickHtml,/composer-footer has-model-controls/);
    assert.match(quickHtml,/composer-mode-trigger/);
    assert.match(quickHtml,/aria-label="执行模式与增强，当前为 执行 · Boost"/);
    assert.match(quickHtml,/composer-plus-trigger/);
    assert.match(quickHtml,/aria-label="选择模型，当前为 GPT-6.2 Sol"/);
    assert.match(quickHtml,/aria-label="选择推理档位，当前为 Max"/);
    assert.equal(quickHtml.includes("select-menu-hint"), false);
    assert.ok(quickHtml.indexOf("composer-model-controls") < quickHtml.indexOf("send-button"));

    // BotRail + BotPanel scale gracefully with 16+ bots: default cap to 7 with +9 overflow switcher and panel search/filter/pin.
    const manyBots = Array.from({ length: 16 }, (_, idx) => ({
      id: idx === 0 ? "sys" : `bot-${idx}`,
      name: idx === 0 ? "Zoo World" : `伙伴 ${idx}`,
      instructions: "",
      roleDescription: idx === 0 ? "默认主控" : `专职角色 ${idx}`,
      model: "openai/gpt-6.2-sol",
      system: idx === 0,
    }));
    const railSel = selectRailBots({ bots: manyBots, threads: [], activeThreadId: null, pinnedIds: null });
    assert.equal(railSel.visibleBots.length, 7);
    assert.equal(railSel.overflowBots.length, 9);
    assert.equal(railSel.pinnedSet.has("sys"), true);
    const explicitSel = selectRailBots({
      bots: manyBots,
      threads: [{ id: "t-run", botId: "bot-12", kind: "direct", title: "running", activeTurnId: "turn-1", updatedAt: 99 }],
      activeThreadId: null,
      focusedBotId: "bot-14",
      pinnedIds: ["bot-1", "bot-2"],
    });
    assert.equal(explicitSel.pinnedSet.size, 3); // sys + bot-1 + bot-2
    assert.equal(explicitSel.transientIds.has("bot-12"), true); // running auto-surfaced
    assert.equal(explicitSel.transientIds.has("bot-14"), true); // focused auto-surfaced
    assert.equal(explicitSel.visibleBots.length, 5);
    assert.equal(explicitSel.overflowBots.length, 11);

    const railHtml = renderToStaticMarkup(createElement(BotRail, {
      bots: manyBots,
      threads: [],
      activeThreadId: null,
      preferredBotId: "",
      activeBotMood: "idle",
      onPickBot: () => {},
      onToggleRailPin: () => {},
      onResetPreferred: () => {},
      onManageBots: () => {},
    }));
    assert.match(railHtml, /bot-rail-more[^>]*>\s*<span>\+9<\/span>/);

    const panelHtml = renderToStaticMarkup(createElement(BotPanel, {
      bots: manyBots,
      rooms: [{ id: "r1", title: "研发组", coordinatorBotId: "sys", threadId: "tr1", members: [{ botId: "sys", name: "Zoo World", model: "openai/gpt-6.2-sol", role: "coordinator", joinedAt: 1 }, { botId: "bot-1", name: "伙伴 1", model: "openai/gpt-6.2-sol", role: "member", joinedAt: 1 }], version: 1, createdAt: 1, updatedAt: 1 }],
      engine: { defaultModel: "openai/gpt-6.2-sol", models: [{ id: "openai/gpt-6.2-sol", label: "GPT-6.2 Sol", provider: "openai", executable: true }] },
      threads: [],
      onToggleRailPin: () => {},
      onChange: () => {},
      onDelete: () => {},
      onClose: () => {},
    }));
    assert.equal(panelHtml.includes("bot-panel-toolbar"), true);
    assert.equal(panelHtml.includes("侧栏固定 (7)"), true);
    assert.equal(panelHtml.includes("群聊成员 (2)"), true);
    assert.equal(panelHtml.includes("bot-pin-btn"), true);
    const busyHtml=renderToStaticMarkup(createElement(Composer,{value:"hello",modelSettings:quickSettings,sending:false,running:true,onChange:()=>{},onAttachFiles:()=>{},onSend:()=>{}}));
    assert.match(busyHtml,/aria-label="选择模型，当前为 GPT-6.2 Sol"[^>]*disabled/);
    assert.match(busyHtml,/aria-label="选择推理档位，当前为 Max"[^>]*disabled/);

    // 1. 手动群（autoReplies: 0）且 paused: true，空闲时不渲染 0 / 0 与自动回合条
    const manualPausedHtml = renderToStaticMarkup(
      createElement(RoomChatControls, {
        room: {
          id: "room-manual",
          title: "手动群",
          coordinatorBotId: "bot-1",
          threadId: "th-manual",
          members: [],
          settings: { autoReplies: 0 },
          paused: true,
          autoRoundsUsed: 0,
          roundLimited: false,
          version: 1,
          createdAt: 1,
          updatedAt: 1,
        },
        bots: [{ id: "bot-1", name: "Aster", instructions: "", model: "pi:cfg/m" }],
        activeTurn: null,
        queuedTurns: [],
        pendingApprovals: [],
      }),
    );
    assert.equal(manualPausedHtml.includes("room-auto-bar"), false);
    assert.equal(manualPausedHtml.includes("0 / 0"), false);
    assert.equal(manualPausedHtml.includes("自动来回"), false);

    // 2. 开启了自动回合上限（autoReplies: 3）且 paused: true，空闲时正常展示计数条与暂停开关
    const autoPausedHtml = renderToStaticMarkup(
      createElement(RoomChatControls, {
        room: {
          id: "room-auto",
          title: "自动群",
          coordinatorBotId: "bot-1",
          threadId: "th-auto",
          members: [],
          settings: { autoReplies: 3 },
          paused: true,
          autoRoundsUsed: 0,
          roundLimited: false,
          version: 1,
          createdAt: 1,
          updatedAt: 1,
        },
        bots: [{ id: "bot-1", name: "Aster", instructions: "", model: "pi:cfg/m" }],
        activeTurn: null,
        queuedTurns: [],
        pendingApprovals: [],
      }),
    );
    assert.equal(autoPausedHtml.includes("room-auto-bar"), true);
    assert.equal(autoPausedHtml.includes("0 / 3"), true);
    assert.equal(autoPausedHtml.includes('role="switch"'), true);

    // 3. 目标步骤「补充步骤要求」下附带文件：提示精准为“当前步骤备注只支持文字，请移除附件后发送”，不出现“排队发送”
    const goalAttachmentHtml = renderToStaticMarkup(
      createElement(Composer, {
        value: "补充一点要求",
        sending: false,
        running: true,
        goalSteerAvailable: true,
        canMidTurnSteer: false,
        canInterruptAndRedirect: false,
        busyMode: "steer",
        attachments: [{ id: "att-1", name: "notes.md", mimeType: "text/markdown", size: 64 }],
        onBusyModeChange: () => {},
        onChange: () => {},
        onAttachFiles: () => {},
        onSend: () => {},
      }),
    );
    assert.equal(goalAttachmentHtml.includes("当前步骤备注只支持文字，请移除附件后发送"), true);
    assert.equal(goalAttachmentHtml.includes("排队发送"), false);
    assert.equal(goalAttachmentHtml.includes("composer-split-caret"), false);

    // 4. 实时引导（steer）模式下附带文件：仍允许提示用户移步「排队发送」
    const steerAttachmentHtml = renderToStaticMarkup(
      createElement(Composer, {
        value: "实时纠偏",
        sending: false,
        running: true,
        goalSteerAvailable: false,
        canMidTurnSteer: true,
        canInterruptAndRedirect: false,
        busyMode: "steer",
        attachments: [{ id: "att-2", name: "notes.md", mimeType: "text/markdown", size: 64 }],
        onBusyModeChange: () => {},
        onChange: () => {},
        onAttachFiles: () => {},
        onSend: () => {},
      }),
    );
    assert.equal(steerAttachmentHtml.includes("实时引导仅发送文字，请先移除待发送附件或改选「排队发送」。"), true);

    // 5. Zoo World 品牌徽章与头像兜底不再出现老版机器面罩，无会话顶栏自动回落到系统伙伴头像
    const markHtml = renderToStaticMarkup(createElement(AsterMark, { size: 34 }));
    assert.equal(markHtml.includes("aster-mark"), true);
    assert.equal(markHtml.includes("#FFD166"), true);

    const toneFaceHtml = renderToStaticMarkup(createElement(BotFace, { avatar: "role:blue", seed: "b1", mood: "rest" }));
    assert.equal(toneFaceHtml.includes("bot-face-paw-pad"), true);
    assert.equal(toneFaceHtml.includes("bot-face-visor"), false);

    const collageHtml = renderToStaticMarkup(
      createElement(RoomAvatarCollage, {
        bots: [{ id: "b1", name: "Tester", instructions: "", model: "pi:p/m", avatar: "role:indigo" }],
        members: [{ botId: "b1", name: "Tester", role: "coordinator", addedAt: 1 }],
      }),
    );
    assert.equal(collageHtml.includes("room-collage-paw"), true);
    assert.equal(collageHtml.includes("room-collage-visor"), false);

    const emptyMeta = computeChatHeaderMeta({
      thread: undefined,
      room: undefined,
      focusedBot: undefined,
      bots: [{ id: "b-sys", name: "Zoo World", instructions: "", model: "pi:p/m", avatar: "zoo:lion", system: true }],
      engine: { displayName: "Engine", defaultModel: "pi:p/m", models: [] },
      daemon: { online: true, daemons: [] },
    });
    assert.equal(emptyMeta.headerAvatar, "zoo:lion");

    // 6. 未就绪 API Profile 展示真实 API 提供方名称与友好模型名，不误报「OpenCode」
    const unreadyApiMeta = computeChatHeaderMeta({
      thread: undefined,
      room: undefined,
      focusedBot: undefined,
      bots: [{ id: "b-sys", name: "Zoo World", instructions: "", model: "pi:prof-go/deepseek-v4.1-flash", avatar: "zoo:lion", system: true }],
      engine: {
        displayName: "OpenCode",
        defaultModel: "opencode-go/crouton-alpha-free",
        models: [],
        apiProfiles: [{
          id: "prof-go",
          name: "OpenCode Go",
          protocol: "openai-compatible",
          baseUrl: "https://opencode.ai/inference/go/openai/v1",
          models: [{ id: "deepseek-v4.1-flash", label: "DeepSeek V4.1 Flash" }],
          authMode: "desktop_keychain",
          enabled: true,
          version: 1,
          configFingerprint: "fp",
          updatedAt: 1,
        }],
        unavailableModelGroups: [{
          id: "prof-go",
          label: "OpenCode Go · API Key",
          sourceKind: "api_key",
          reasonCode: "pending_auth",
          reason: "等待本地桌面钥匙串授权或执行机就绪",
          action: "open_settings",
        }],
      },
      daemon: { online: true, daemons: [] },
    });
    assert.equal(unreadyApiMeta.modelLabel, "DeepSeek V4.1 Flash");
    assert.equal(unreadyApiMeta.providerLabel, "OpenCode Go · API Key");
    assert.equal(unreadyApiMeta.modelUnavailable, true);
    assert.equal(unreadyApiMeta.modelUnavailableReason, "等待本地桌面钥匙串授权或执行机就绪");

    // 7. 侧栏仅保留群聊区清晰的「开小组」与空状态入口，不增加杂乱重复入口
    const sidebarHtml = renderToStaticMarkup(
      createElement(Sidebar, {
        botName: "Zoo World",
        bots: [{ id: "b1", name: "Cobalt", instructions: "", model: "pi:p/m", avatar: "zoo:panda" }],
        rooms: [],
        threads: [],
        activeThreadId: null,
        daemon: { online: true, daemons: [] },
        open: true,
        creating: false,
        preferredBotId: "b1",
        scopedBotId: "b1",
        attentionGoals: 0,
        inboxCount: 0,
        onClose: () => {},
        onPreferredBot: () => {},
        onNew: () => {},
        onSelect: () => {},
        onNewRoom: () => {},
        onOpenInbox: () => {},
        onRoutines: () => {},
        onGoals: () => {},
        onMemories: () => {},
        onBots: () => {},
        onArchiveThread: () => {},
        onDeleteThread: () => {},
        onSettings: () => {},
      }),
    );
    assert.equal((sidebarHtml.match(/class="section-add-button"/g) ?? []).length, 1);
    assert.equal((sidebarHtml.match(/class="sidebar-empty-start"/g) ?? []).length, 2); // 1 for rooms empty state + 1 for threads empty state
    assert.equal((sidebarHtml.match(/>开小组</g) ?? []).length, 2);
    assert.equal(sidebarHtml.includes("sidebar-header-inbox"), true);
    assert.equal(sidebarHtml.includes("sidebar-scroll-body"), true);
    assert.equal(sidebarHtml.includes("section-collapse-toggle"), true);
    assert.equal(sidebarHtml.includes("mobile-bot-strip"), true);

    // 8. 多层级工具调用：Level 1 默认收起（含 streaming 时），Level 2 区分错误/运行中/成功与思考/授权分组，Level 3 为具体参数与输出
    const msgHtml = renderToStaticMarkup(
      createElement(MessageItem, {
        message: {
          id: "msg-hier",
          role: "assistant",
          botId: "b1",
          turnId: "turn-hier",
          text: "这是给用户的简洁正文结论。",
          thought: "先检查构建输出，再修复失败项。",
          streaming: true,
          tools: [
            { id: "t-ok", kind: "edit", title: "修改 index.html", status: "completed", input: '{"file":"index.html"}', output: "updated" },
            { id: "t-err", kind: "shell", title: "运行 npm run build", status: "failed", input: "npm run build", output: "Error: TS2322" },
            { id: "t-run", kind: "read", title: "读取 package.json", status: "running", input: "package.json" },
          ],
          createdAt: 1,
        },
        bots: [{ id: "b1", name: "Orion", instructions: "", model: "pi:p/m" }],
        approvalRecords: [
          {
            id: "ap-1",
            threadId: "th-1",
            turnId: "turn-hier",
            botId: "b1",
            tool: "shell",
            summary: "运行 npm run build",
            status: "allowed",
            auto: true,
            createdAt: 1,
          },
        ],
        onOpenTrace: () => {},
      }),
    );
    assert.equal(msgHtml.includes('<details class="turn-timeline has-errors">'), true);
    assert.equal(msgHtml.includes('<details class="turn-timeline has-errors" open'), false);
    assert.equal(msgHtml.includes("工具调用 · 3 次"), true);
    assert.equal(msgHtml.includes("错误 1"), true);
    assert.equal(msgHtml.includes("进行中 1"), true);
    assert.equal(msgHtml.includes("成功 1"), true);
    assert.equal(msgHtml.includes('<details class="tool-group is-error">'), true);
    assert.equal(msgHtml.includes('<details class="tool-group is-ok">'), true);
    assert.equal(msgHtml.includes('<details class="tool-group is-running">'), true);
    assert.equal(msgHtml.includes('<details class="tool-group is-audit">'), true);
    assert.equal(msgHtml.includes("错误调用"), true);
    assert.equal(msgHtml.includes("成功调用"), true);
    assert.equal(msgHtml.includes("ERROR / OUTPUT"), true);
    assert.equal(msgHtml.includes("Error: TS2322"), true);
    assert.equal(msgHtml.includes("这是给用户的简洁正文结论。"), true);

    // 9. 空闲正常模式下输入框底部不堆冗余快捷键文字
    const longReply = { id: "long", role: "assistant", text: "**bold** " + "a".repeat(5000), tools: [], createdAt: 1 };
    const renderReply = streaming => renderToStaticMarkup(createElement(MessageItem, {
      message: { ...longReply, streaming }, bots: [],
    }));
    assert.ok(renderReply(true).includes("<strong>bold</strong>"));
    assert.ok(renderReply(false).includes("<strong>bold</strong>"));

    const idleComposerHtml = renderToStaticMarkup(
      createElement(Composer, {
        value: "",
        sending: false,
        running: false,
        mode: "execute",
        onChange: () => {},
        onAttachFiles: () => {},
        onSend: () => {},
      }),
    );
    assert.equal(idleComposerHtml.includes("composer-hint"), false);

    // 10. /learn 学习模式：展示学习切换按钮、斜杠命令面板以及回复头部 /learn 经验沉淀徽标
    const learnComposerHtml = renderToStaticMarkup(
      createElement(Composer, {
        value: "/le",
        sending: false,
        running: false,
        mode: "learn",
        onModeChange: () => {},
        onChange: () => {},
        onAttachFiles: () => {},
        onSend: () => {},
      }),
    );
    assert.equal(learnComposerHtml.includes("is-learn is-active"), true);
    assert.equal(learnComposerHtml.includes("/learn · 提炼并沉淀可复用经验到长期记忆"), true);
    assert.equal(learnComposerHtml.includes("<code>/learn</code>"), true);

    const learnEmptyHtml = renderToStaticMarkup(
      createElement(Composer, {
        value: "",
        sending: false,
        running: false,
        mode: "learn",
        onModeChange: () => {},
        onChange: () => {},
        onAttachFiles: () => {},
        onSend: () => {},
      }),
    );
    assert.equal(learnEmptyHtml.includes('aria-label="发送消息" disabled'), false);

    const learnMsgHtml = renderToStaticMarkup(
      createElement(MessageItem, {
        message: {
          id: "msg-learn",
          role: "assistant",
          botId: "b1",
          turnId: "turn-learn",
          text: "已整理并沉淀构建规范到长期记忆。",
          thought: "",
          tools: [],
          createdAt: 1,
        },
        turn: { id: "turn-learn", threadId: "th-1", status: "completed", mode: "learn" },
        bots: [{ id: "b1", name: "Orion", instructions: "", model: "pi:p/m" }],
      }),
    );
    assert.equal(learnMsgHtml.includes("/learn 经验沉淀"), true);

    // 11. 群聊顶部显示紧凑的“全员共同约束 · 群公告”横幅与编辑入口
    const roomBannerHtml = renderToStaticMarkup(
      createElement(RoomChatControls, {
        room: {
          id: "room-charter",
          title: "前端群",
          coordinatorBotId: "b1",
          threadId: "th-charter",
          members: [],
          settings: { autoReplies: 0, announcement: "所有成员必须先跑测试再下结论" },
          paused: false,
          autoRoundsUsed: 0,
          roundLimited: false,
          version: 1,
          createdAt: 1,
          updatedAt: 1,
        },
        onEditAnnouncement: () => {},
      }),
    );
    assert.equal(roomBannerHtml.includes("room-announcement"), true);
    assert.equal(roomBannerHtml.includes("群约束"), true);
    assert.equal(roomBannerHtml.includes("所有成员必须先跑测试再下结论"), true);
    assert.equal(roomBannerHtml.includes("编辑"), true);

    // 12. Composer 渲染 nextSuggestion 与 Tab 提示，ApprovalCard 展示询问原因与脚本指纹
    const suggestionComposerHtml = renderToStaticMarkup(
      createElement(Composer, {
        value: "",
        disabled: false,
        sending: false,
        running: false,
        nextSuggestion: "运行完整单元测试并核对 diff",
        onChange: () => {},
        onAttachFiles: () => {},
        onSend: () => {},
      }),
    );
    assert.equal(suggestionComposerHtml.includes("运行完整单元测试并核对 diff"), true);
    assert.equal(suggestionComposerHtml.includes("Tab"), true);

    const approvalHtml = renderToStaticMarkup(
      createElement(ApprovalCard, {
        approval: {
          id: "ap-ui-1",
          turnId: "t-1",
          threadId: "th-1",
          tool: "shell",
          summary: "node scripts/run.mjs",
          reason: "该脚本涉及文件修改，放行后执行前会复验指纹",
          operation: {
            kind: "shell",
            engineKind: "pi",
            command: "node scripts/run.mjs",
            scriptPath: "scripts/run.mjs",
            scriptSha256: "1234567890abcdef1234567890abcdef",
            verified: true,
            reusable: false,
          },
          options: [{ optionId: "allow_once", kind: "allow_once", name: "允许" }],
          status: "pending",
          createdAt: 1,
          version: 0,
        },
        onDecision: async () => {},
      }),
    );
    assert.equal(approvalHtml.includes("该脚本涉及文件修改，放行后执行前会复验指纹"), true);
    assert.equal(approvalHtml.includes("1234567890ab"), true);

    // 13. MessageItem 渲染自动检查结果、团队变更一键撤销回执、ask_model 子会话链接与 👍/👎/置顶
    const enrichedMsgHtml = renderToStaticMarkup(
      createElement(MessageItem, {
        message: {
          id: "m-rich",
          role: "assistant",
          botId: "b1",
          turnId: "turn-rich",
          text: "已完成重构与组队",
          thought: "",
          tools: [{ id: "tool-1", title: "跨模型独立复核", status: "completed", output: "复核完成 [子会话:child-thread-9]" }],
          pinned: true,
          reactions: [{ emoji: "👍", count: 1, byMe: true, updatedAt: 1 }],
          createdAt: 1,
        },
        turn: {
          id: "turn-rich",
          threadId: "th-1",
          status: "completed",
          autoCheckSummary: { passed: true, total: 2, failedCount: 0, ranAt: 2 },
        },
        bots: [{ id: "b1", name: "Orion", instructions: "", model: "pi:p/m" }],
        turnReceipts: [{
          id: "rcpt-1",
          turnId: "turn-rich",
          threadId: "th-1",
          kind: "create_bot",
          action: "create",
          targetId: "b2",
          summary: "已新建伙伴「Reviewer」",
          createdAt: 2,
        }],
        onUndoTeamChange: () => {},
        onReactMessage: () => {},
        onPinMessage: () => {},
        onSelectThread: () => {},
      }),
    );
    assert.equal(enrichedMsgHtml.includes("自动检查通过（2 项）"), true);
    assert.equal(enrichedMsgHtml.includes("已新建伙伴「Reviewer」"), true);
    assert.equal(enrichedMsgHtml.includes("撤销"), true);
    assert.equal(enrichedMsgHtml.includes("查看复核子会话"), true);
    assert.equal(enrichedMsgHtml.includes("已置顶"), true);
    assert.equal(enrichedMsgHtml.includes("msg-social-bar"), true);

    // 14. ChangesDrawer 渲染弹窗容器与刷新控件（SSR 无崩溃）
    const changesHtml = renderToStaticMarkup(
      createElement(ChangesDrawer, {
        threadId: "th-1",
        bots: [{ id: "b1", name: "Orion", instructions: "", model: "pi:p/m" }],
        onClose: () => {},
      }),
    );
    assert.equal(changesHtml.includes("变更与交付产物"), true);

    // 15. lane 并行分支头部显示「返回原会话」跳转按钮
    const laneHeaderHtml = renderToStaticMarkup(
      createElement(DirectHeaderIdentity, {
        thread: { id: "th-lane", botId: "b1", title: "并行分支", model: "pi:p/m", kind: "lane", parentThreadId: "th-parent", createdAt: 1, updatedAt: 1 },
        headerBotName: "Orion",
        headerBotSubtitle: "并行成员",
        headerAvatar: "zoo:lion",
        activeBotMood: "idle",
        daemon: { online: true, daemons: [] },
        onlineDaemonCount: 1,
        activeSlots: 1,
        executionLabel: "本地",
        running: false,
        cwdSaving: false,
        headerMenu: null,
        setHeaderMenu: () => {},
        cwdTriggerRef: { current: null },
        currentRefDirs: [],
        onRemoveRefDir: () => {},
        onSelectThread: () => {},
      }),
    );
    assert.equal(laneHeaderHtml.includes("lane-back-button"), true);
    assert.equal(laneHeaderHtml.includes("返回原会话"), true);

    // 16. 用户消息支持悬浮置顶操作；ExternalSessionsModal 展示 Cursor 与导出包上传入口
    const userMsgHtml = renderToStaticMarkup(
      createElement(MessageItem, {
        message: {
          id: "m-user-pin",
          role: "user",
          text: "请置顶这条要求",
          thought: "",
          tools: [],
          createdAt: 1,
        },
        onPinMessage: () => {},
      }),
    );
    assert.equal(userMsgHtml.includes("user-message-stack"), true);
    assert.equal(userMsgHtml.includes("user-bubble-actions"), true);
    assert.equal(userMsgHtml.includes("置顶"), true);
    // Actions sit outside .user-bubble so invisible buttons do not inflate short message bubbles.
    assert.ok(userMsgHtml.indexOf("</div><div class=\"user-bubble-actions\">") > 0);

    const extModalHtml = renderToStaticMarkup(
      createElement(ExternalSessionsModal, {
        open: true,
        bots: [{ id: "b1", name: "Orion", instructions: "", model: "pi:p/m" }],
        onClose: () => {},
        onImported: () => {},
      }),
    );
    assert.equal(extModalHtml.includes("Cursor"), true);
    assert.equal(extModalHtml.includes("上传 ZIP / JSON"), true);

    // 17. BrowserPreviewPane 空闲态默认呈现自动启动中状态与 Chrome 地址栏（无需强制先手输 URL）
    const browserIdleHtml = renderToStaticMarkup(
      createElement(BrowserPreviewPane, {
        browserEnabled: true,
        daemonOnline: true,
        scopeName: "研发群",
        onInteract: async () => {},
      }),
    );
    assert.equal(browserIdleHtml.includes("browser-tab-strip"), true);
    assert.equal(browserIdleHtml.includes("browser-address-bar"), true);
    assert.equal(browserIdleHtml.includes("browser-url-input"), true);
    assert.equal(browserIdleHtml.includes("正在启动实时浏览器"), true);
    assert.equal(browserIdleHtml.includes("browser-input-bar"), false);

    // 17b. Omnibox 地址解析：自动补全 https/http 与关键词搜索（无需手输 https://）
    assert.equal(resolveBrowserAddressInput("baidu"), "https://www.baidu.com/s?wd=baidu");
    assert.equal(resolveBrowserAddressInput("baidu", { directCom: true }), "https://www.baidu.com/");
    assert.equal(resolveBrowserAddressInput("baidu.com"), "https://baidu.com/");
    assert.equal(resolveBrowserAddressInput("localhost:3000"), "http://localhost:3000/");

    // 18. BrowserPreviewPane 活跃态支持多标签页、LIVE 实时流、全屏实时画布、隐藏键盘输入槽与接管开关
    const browserLiveHtml = renderToStaticMarkup(
      createElement(BrowserPreviewPane, {
        session: {
          turnId: "turn-live",
          threadId: "th-1",
          status: "running",
          url: "https://example.com/1",
          title: "首页",
          frameDataUrl: "data:image/jpeg;base64,abc",
          viewportWidth: 1280,
          viewportHeight: 800,
          screencastActive: true,
          canGoBack: true,
          canGoForward: false,
          userTakeover: false,
          tabs: [
            { id: "t1", title: "首页", url: "https://example.com/1", active: true },
            { id: "t2", title: "文档", url: "https://example.com/2", active: false },
          ],
          interactiveElements: [
            { ref: "@e1", role: "button", label: "提交审核", tag: "button", x: 320, y: 210, width: 88, height: 32 },
          ],
          updatedAt: 2,
        },
        browserConfig: { profileMode: "space", spaceId: "default" },
        onInteract: async () => {},
        onUpdateBrowserConfig: async () => {},
      }),
    );
    assert.equal(browserLiveHtml.includes("browser-frame-box is-interactive"), true);
    assert.equal(browserLiveHtml.includes("browser-input-sink"), true);
    assert.equal(browserLiveHtml.includes("LIVE 实时流"), true);
    assert.equal(browserLiveHtml.includes("browser-tab-strip"), true);
    assert.equal(browserLiveHtml.includes("browser-size-pill"), true);
    assert.equal(browserLiveHtml.includes("适配桌面"), true);
    assert.equal(browserLiveHtml.includes("文档"), true);
    assert.equal(browserLiveHtml.includes("接管"), true);
    assert.equal(browserLiveHtml.includes("browser-element-bar"), false);
    assert.equal(browserLiveHtml.includes("browser-input-bar"), false);

    const browserTakeoverHtml = renderToStaticMarkup(
      createElement(BrowserPreviewPane, {
        session: {
          turnId: "turn-takeover",
          threadId: "th-1",
          status: "completed",
          url: "https://example.com/app",
          title: "Example App",
          frameDataUrl: "data:image/jpeg;base64,abc",
          userTakeover: true,
          updatedAt: 3,
        },
        onInteract: async () => {},
      }),
    );
    assert.equal(browserTakeoverHtml.includes("交还给助手"), true);
    assert.equal(browserTakeoverHtml.includes("已接管"), true);

    const browserFailedHtml = renderToStaticMarkup(
      createElement(BrowserPreviewPane, {
        session: {
          turnId: "preview:__default__",
          threadId: "__default__",
          status: "failed",
          challengeReason: "Target position can only be set for new windows",
          updatedAt: 4,
        },
        onInteract: async () => {},
      }),
    );
    assert.equal(browserFailedHtml.includes("实时浏览器启动失败"), true);
    assert.equal(browserFailedHtml.includes("重试打开浏览器"), true);
    assert.equal(browserFailedHtml.includes("Target position can only be set for new windows"), true);

    // 19. AskCard 待确认与已回答态、MessageItem 备用模型兜底标识
    const askPendingHtml = renderToStaticMarkup(
      createElement(AskCard, {
        question: {
          id: "q-1",
          threadId: "th-1",
          turnId: "turn-1",
          question: "选择部署方式？",
          options: [
            { label: "本地桌面", description: "推荐日常使用", recommended: true },
            { label: "Cloudflare 隧道" },
          ],
          multiSelect: false,
          allowCustom: true,
          status: "pending",
          createdAt: 1,
        },
        onAnswer: async () => {},
      }),
    );
    assert.equal(askPendingHtml.includes("选择部署方式？"), true);
    assert.equal(askPendingHtml.includes("推荐"), true);
    assert.equal(askPendingHtml.includes("提交选择"), true);

    const askDoneHtml = renderToStaticMarkup(
      createElement(AskCard, {
        question: {
          id: "q-2",
          threadId: "th-1",
          turnId: "turn-1",
          question: "是否保留旧配置？",
          options: [],
          multiSelect: false,
          status: "answered",
          answerText: "保留",
          createdAt: 1,
        },
        onAnswer: async () => {},
      }),
    );
    assert.equal(askDoneHtml.includes("已回答"), true);
    assert.equal(askDoneHtml.includes("保留"), true);

    const fallbackMsgHtml = renderToStaticMarkup(
      createElement(MessageItem, {
        message: {
          id: "m-bk",
          threadId: "th-1",
          turnId: "t-bk",
          role: "assistant",
          text: "已顺利完成。",
          thought: "",
          tools: [],
          createdAt: 1,
        },
        turn: {
          id: "t-bk",
          threadId: "th-1",
          status: "completed",
          fallbackFromModel: "m-primary",
          fallbackAttempt: 1,
          createdAt: 1,
          updatedAt: 2,
        },
      }),
    );
    assert.equal(fallbackMsgHtml.includes("已由备用模型兜底"), true);

    // 20. CommandPalette、扩展斜杠菜单及三个新弹窗 SSR 渲染（并过滤已归档伙伴）
    const paletteHtml = renderToStaticMarkup(
      createElement(CommandPalette, {
        open: true,
        onClose: () => {},
        threads: [{ id: "th-1", botId: "b1", title: "架构重构", model: "m1", kind: "direct", createdAt: 1, updatedAt: 1 }],
        rooms: [],
        bots: [
          { id: "b1", name: "活跃伙伴", instructions: "", model: "m1" },
          { id: "b2", name: "归档伙伴", instructions: "", model: "m1", archivedAt: 100 },
        ],
        onSelectThread: () => {},
        onStartBotChat: () => {},
        onNewChat: () => {},
        onNewRoom: () => {},
        onOpenOverviewHub: () => {},
        onOpenAboutDream: () => {},
        onOpenPinnedApps: () => {},
        onOpenExternalImport: () => {},
        onOpenSettings: () => {},
      }),
    );
    assert.equal(paletteHtml.includes("总览中心"), true);
    assert.equal(paletteHtml.includes("活跃伙伴"), true);
    assert.equal(paletteHtml.includes("归档伙伴"), false);

    const slashHtml = renderToStaticMarkup(
      createElement(Composer, {
        value: "/",
        sending: false,
        running: false,
        isRoom: true,
        onModeChange: () => {},
        onSlashAction: () => {},
        onChange: () => {},
        onAttachFiles: () => {},
        onSend: () => {},
      }),
    );
    assert.equal(slashHtml.includes("/hub"), true);
    assert.equal(slashHtml.includes("/apps"), true);
    assert.equal(slashHtml.includes("/dream"), true);
    assert.equal(slashHtml.includes("/stop @所有人"), true);

    const hubHtml = renderToStaticMarkup(
      createElement(OverviewHubModal, { open: true, onClose: () => {}, onSelectThread: () => {} }),
    );
    assert.equal(hubHtml.includes("总览中心"), true);

    const dreamHtml = renderToStaticMarkup(
      createElement(AboutAndDreamModal, { open: true, onClose: () => {} }),
    );
    assert.equal(dreamHtml.includes("关于我（统一画像）"), true);

    const appsHtml = renderToStaticMarkup(
      createElement(PinnedAppsModal, {
        open: true,
        apps: [{ id: "a1", title: "倒计时器", kind: "html", code: "<p>10</p>", createdAt: 1, updatedAt: 1 }],
        onClose: () => {},
      }),
    );
    assert.equal(appsHtml.includes("倒计时器"), true);

    // 21. 手机端顶栏「更多」菜单包含收纳后的权限/预览/变更/上下文快捷入口
    const { MoreActionsPopover, CwdConfigPopover, RunConfigPopover } = await vite.ssrLoadModule("/src/components/chat/ChatHeaderSections.tsx");
    const newChatRunConfigHtml = renderToStaticMarkup(
      createElement(RunConfigPopover, {
        thread: undefined,
        threadBot: { id: "b1", name: "Vega", instructions: "", model: "pi:opencode-go/deepseek-v4.1-flash" },
        historyLoading: false,
        running: false,
        engine: {
          models: [{ id: "pi:opencode-go/deepseek-v4.1-flash", label: "DeepSeek V4.1 Flash", provider: "opencode-go" }],
          defaultModel: "pi:opencode-go/deepseek-v4.1-flash",
        },
        effectiveModel: "pi:opencode-go/deepseek-v4.1-flash",
        providerLabel: "OpenCode Go",
        executionLabel: "1 台在线",
        modelOverridden: false,
        botDefaultModel: "pi:opencode-go/deepseek-v4.1-flash",
        botDefaultLabel: "DeepSeek V4.1 Flash",
        effortOptions: [{ value: "low", label: "Low" }, { value: "high", label: "High" }, { value: "max", label: "Max" }],
        effortValue: undefined,
        effortCurrent: "high",
        onModelChange: async () => {},
        onFollowBotModel: async () => {},
        onEffortChange: async () => {},
        onOpenProvidersPage: () => {},
        onOpenApiKeysPage: () => {},
      }),
    );
    assert.match(newChatRunConfigHtml, /aria-label="选择模型，当前为 DeepSeek V4\.1 Flash"/);
    assert.doesNotMatch(newChatRunConfigHtml, /aria-label="选择模型，当前为 DeepSeek V4\.1 Flash"[^>]*disabled/);
    assert.match(newChatRunConfigHtml, /推理档位/);
    assert.match(newChatRunConfigHtml, /aria-label="选择推理档位，当前为 默认（high）"/);
    assert.doesNotMatch(newChatRunConfigHtml, /aria-label="选择推理档位，当前为 默认（high）"[^>]*disabled/);
    const moreMobileHtml = renderToStaticMarkup(
      createElement(MoreActionsPopover, {
        isRoomView: false,
        thread: { id: "th-1", botId: "b1", title: "测试", model: "m1", kind: "direct", createdAt: 1, updatedAt: 1 },
        room: undefined,
        roomStack: null,
        approvalMode: "full",
        autoApproveBusy: false,
        topicBusy: false,
        running: false,
        contextOpen: false,
        artifactCount: 2,
        onToggleGlobalFullAccess: async () => {},
        onToggleAutoApprove: async () => {},
        onArchiveTopic: async () => {},
        onOpenCwd: () => {},
        onOpenPreview: () => {},
        onOpenChanges: () => {},
        onToggleContext: () => {},
        onOpenMembers: () => {},
        onOpenGrants: () => {},
        onOpenSettings: () => {},
        closeMenu: () => {},
      }),
    );
    assert.equal(moreMobileHtml.includes("mobile-only-menu-group"), true);
    assert.equal(moreMobileHtml.includes("预览与受控浏览器 (2)"), true);
    assert.equal(moreMobileHtml.includes("工作目录与参考目录"), true);
    assert.equal(moreMobileHtml.includes("完全放行模式"), true);

    // 22. 群工作文件夹弹层同时提供两段式模式切换、当前路径卡片与统一规范按钮
    const hadWindow = Object.prototype.hasOwnProperty.call(globalThis, "window");
    const prevWindow = globalThis.window;
    Object.defineProperty(globalThis, "window", {
      configurable: true,
      writable: true,
      value: {
        asterDesktop: {
          pickDirectory: async () => ({ canceled: true }),
          pickRoomDirectory: async () => ({ canceled: true }),
        },
      },
    });
    let cwdCustomHtml = "";
    let cwdHomeHtml = "";
    try {
      cwdCustomHtml = renderToStaticMarkup(
        createElement(CwdConfigPopover, {
          isRoomView: true,
          room: {
            id: "room-1",
            title: "架构与安全组",
            coordinatorBotId: "b1",
            threadId: "th-room",
            members: [],
            settings: { folderMode: "custom", primaryFolder: "D:\\Desktop\\testteller-agent-main" },
            createdAt: 1,
            updatedAt: 1,
          },
          thread: { id: "th-room", botId: "b1", title: "新话题", model: "m1", kind: "room", roomId: "room-1", createdAt: 1, updatedAt: 1 },
          desktop: { mode: "local", workspace: "D:\\Desktop", roomDirectoryPicker: true },
          cwdDraft: "",
          setCwdDraft: () => {},
          cwdSaving: false,
          setCwdSaving: () => {},
          refDirDraft: "",
          setRefDirDraft: () => {},
          refDirError: "",
          setRefDirError: () => {},
          currentRefDirs: ["D:\\Docs\\spec"],
          onUpdateRoomWorkspace: async () => {},
          onUpdateThreadCwd: async () => {},
          onUpdateThreadRefDirs: async () => {},
          onAddRefDir: () => {},
          onRemoveRefDir: () => {},
          closeMenu: () => {},
        }),
      );
      cwdHomeHtml = renderToStaticMarkup(
        createElement(CwdConfigPopover, {
          isRoomView: true,
          room: {
            id: "room-1",
            title: "架构与安全组",
            coordinatorBotId: "b1",
            threadId: "th-room",
            members: [],
            settings: { folderMode: "home" },
            createdAt: 1,
            updatedAt: 1,
          },
          thread: { id: "th-room", botId: "b1", title: "新话题", model: "m1", kind: "room", roomId: "room-1", createdAt: 1, updatedAt: 1 },
          desktop: { mode: "local", workspace: "D:\\Desktop", roomDirectoryPicker: true },
          cwdDraft: "",
          setCwdDraft: () => {},
          cwdSaving: false,
          setCwdSaving: () => {},
          refDirDraft: "",
          setRefDirDraft: () => {},
          refDirError: "",
          setRefDirError: () => {},
          currentRefDirs: [],
          onUpdateRoomWorkspace: async () => {},
          onUpdateThreadCwd: async () => {},
          onUpdateThreadRefDirs: async () => {},
          onAddRefDir: () => {},
          onRemoveRefDir: () => {},
          closeMenu: () => {},
        }),
      );
    } finally {
      if (hadWindow) {
        Object.defineProperty(globalThis, "window", { configurable: true, writable: true, value: prevWindow });
      } else {
        delete globalThis.window;
      }
    }
    assert.equal(cwdCustomHtml.includes("群自己的文件夹"), true);
    assert.equal(cwdCustomHtml.includes("指定工作目录"), true);
    assert.equal(cwdCustomHtml.includes("cwd-current-card"), true);
    assert.equal(cwdCustomHtml.includes("已绑定目录"), true);
    assert.equal(cwdCustomHtml.includes("更换文件夹…"), true);
    assert.equal(cwdCustomHtml.includes("1 / 8"), true);
    assert.equal(cwdCustomHtml.includes("settings-inline-button is-primary cwd-inline-btn"), true);
    assert.equal(cwdHomeHtml.includes("群专属隔离"), true);
    assert.equal(cwdHomeHtml.includes("选择文件夹…"), true);
  } finally {
    await vite.close();
  }
});

import { eventBatch } from "../../hooks/eventBatch.ts";

test("coalesce adjacent deltas, preserve order, cancel stale frames", (t) => {
  const events = [];
  const previous = [globalThis.requestAnimationFrame, globalThis.cancelAnimationFrame];
  t.after(() => { [globalThis.requestAnimationFrame, globalThis.cancelAnimationFrame] = previous; });
  let tick;
  globalThis.requestAnimationFrame = cb => { tick = cb; return 1; };
  globalThis.cancelAnimationFrame = () => {};
  const batch = eventBatch(e => events.push(e));
  const delta = { kind: "message.delta", messageId: "m", threadId: "t", field: "text", delta: "a" };
  for (let i = 0; i < 100; i++) batch.push({ ...delta, cursor: String(i) });
  tick();
  assert.equal(events.length, 1);
  assert.equal(events[0].delta, "a".repeat(100));
  assert.equal(events[0].cursor, "99");
  batch.push(delta);
  batch.push({ ...delta, field: "thought" });
  batch.push({ ...delta, messageId: "m2" });
  batch.push({ ...delta, threadId: "t2" });
  batch.push({ kind: "message.upsert" });
  batch.push(delta);
  batch.clear();
  tick();
  assert.deepEqual(events.slice(1).map(e => e.field ?? e.kind), ["text", "thought", "text", "text", "message.upsert"]);
});

import { createBrowserFeed, frameChannel } from "../../hooks/browserFrames.ts";

test("frame changes notify the preview only, metadata still reaches App", () => {
  const publish = createBrowserFeed();
  const base = { threadId: "t", turnId: "a", status: "running", updatedAt: 1 };
  const initial = publish("t", base);
  const feed = frameChannel(initial);
  let frames = 0;
  const unsubscribe = feed.subscribe(() => frames++);
  for (let i = 1; i <= 100; i++) {
    assert.equal(publish("t", { ...base, updatedAt: i, frameDataUrl: String(i) }), undefined);
  }
  assert.equal(frames, 100);
  assert.equal(feed.get().frameDataUrl, "100");
  unsubscribe();
  assert.ok(publish("t", { ...base, status: "waiting_human", pauseId: "p" }));
  assert.ok(publish("other", base));
});

import { countRender, installPerformanceMonitor } from "../../shared/performance.ts";

test("diagnostics bound samples, filter unrelated events and expose durations only", (t) => {
  const original = globalThis.PerformanceObserver;
  t.after(() => { globalThis.PerformanceObserver = original; });
  const callbacks = {};
  globalThis.PerformanceObserver = class {
    static supportedEntryTypes = ["longtask", "event"];
    constructor(cb) { this.cb = cb; }
    observe({ type }) { callbacks[type] = this.cb; }
    disconnect() {}
  };
  const perf = installPerformanceMonitor();
  callbacks.event({ getEntries: () => [{ name: "click", duration: 5000 }, { name: "input", duration: 32 }] });
  callbacks.longtask({ getEntries: () => Array.from({ length: 520 }, (_, i) => ({ duration: i + 50 })) });
  assert.deepEqual(perf.report().event, { samples: 1, p95Ms: 32, maxMs: 32 });
  assert.deepEqual(perf.report().longtask, { samples: 500, p95Ms: 544, maxMs: 569 });
  countRender("ChatView");
  countRender("ChatView");
  assert.deepEqual(perf.report().renders, { ChatView: 2 });
  perf.reset();
  assert.deepEqual(perf.report().renders, {});
  perf.stop();
});

import { markdownChunks } from "./markdownChunks.ts";
import { rowOffsets, visibleRange } from "../../hooks/useVirtualMessages.ts";
import { createHistory, mergePage } from "../../hooks/messageHistory.ts";
import { createChannel } from "../../hooks/workspaceChannel.ts";
import { upsertMessage, upsertApproval, upsertBotTask, indexedRow } from "../../shared/storeHelpers.ts";

test("virtual rows bound DOM work over 10000 messages and respect tall rows", () => {
  const ids = Array.from({ length: 10000 }, (_, i) => String(i));
  const offsets = rowOffsets(ids, new Map([["5", 4000]]));
  for (const top of [0, 3400, 70000, offsets.at(-1) - 800]) {
    const { start, end } = visibleRange(offsets, top, 800);
    assert.ok(offsets[start] <= top && offsets[end] >= top + 800);
    assert.ok(end - start <= 22);
  }
  assert.equal(visibleRange(offsets, 3400, 800).start <= 5, true);
  assert.deepEqual(visibleRange([0], 0, 800), { start: 0, end: 0 });
});

test("streaming Markdown seals complete blocks without splitting fences, lists and tables", () => {
  const prefix = "# Title\n\n~~~ts\nfoo\n\nbar\n~~~\n\n- a\n\n- b\n\n";
  const text = prefix + "|A|B|\n|---|---|\n|1|2|";
  let chunks;
  for (let i = 1; i <= text.length; i++) {
    chunks = markdownChunks(text.slice(0,i), chunks);
    assert.equal(chunks.blocks.join("") + chunks.tail, text.slice(0,i));
  }
  assert.equal(chunks.blocks.length, 3);
  assert.equal(chunks.prefix, prefix);
  assert.equal(markdownChunks("replacement", chunks).tail, "replacement");
  assert.equal(markdownChunks(text + "\n\n[x]: /a", chunks).blocks.length, 0);
});

test("pagination waits for demand, ignores duplicate requests and stale selection", async () => {
  const calls = [], results = [];
  const history = createHistory((thread, cursor) => new Promise(resolve => calls.push({ thread, cursor, resolve })),
    rows => results.push(...rows), assert.fail);
  const cursor = { id: "m", time: 10 };
  history.reset("a",cursor);
  assert.equal(calls.length,0);
  const first = history.previous();
  await history.previous();
  assert.equal(calls.length,1);
  history.reset("b",cursor);
  calls[0].resolve({ messages: ["old"] });
  await first;
  assert.deepEqual(results,[]);
  const second = history.previous();
  calls[1].resolve({ messages: ["new"] });
  await second;
  assert.deepEqual(results,["new"]);
  assert.equal(history.get(),"idle");
  assert.deepEqual(mergePage([{id:"1",createdAt:1},{id:"2",createdAt:1}], [{id:"2",createdAt:1,text:"live"}]).map(m=>m.text),[undefined,"live"]);
});

test("message deltas only notify live subscribers and snapshots do not lose text", () => {
  const channel = createChannel("");
  let live = 0, snapshots = 0;
  channel.subscribe(() => live++);
  channel.subscribeSnapshot(() => snapshots++);
  for (let i = 0; i < 100; i++) channel.stream(t => t + "a");
  assert.equal(live,100);
  assert.equal(snapshots,0);
  channel.set(t => t + "b");
  assert.equal(channel.getSnapshot(),"a".repeat(100) + "b");
  assert.equal(snapshots,1);
});

test("ID indexes stay valid after insertion, updates and reordering", () => {
  for (const upsert of [upsertMessage, upsertBotTask, upsertApproval]) {
    const original = [{ id:"a", createdAt:2 }];
    const added = upsert(original,{ id:"b", createdAt:1 });
    const updated = upsert(added,{ id:"a", createdAt:2, text:"updated" });
    assert.equal(indexedRow(original,"a"),0);
    assert.equal(indexedRow(updated,"a"),1);
    assert.equal(updated.length,2);
    assert.equal(updated[1].text,"updated");
  }
});
