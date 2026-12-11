import assert from "node:assert/strict";
import test from "node:test";
import { performInterruptAndSend, validateSendSnapshot } from "./turnSendHelpers.ts";

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

test("performInterruptAndSend stays bound to thread A if user switches to thread B while interrupt is pending", async () => {
  const interruptGate = deferred();
  const interruptCalls = [];
  const sendCalls = [];
  const notifications = [];

  const activeThreadIdRef = { current: "thread-a" };
  const composerEpochRef = { current: 1 };
  const pendingSendRef = { current: null };
  const queuedTurnsRef = { current: [{ id: "turn-a-queued", status: "queued" }] };
  const turnsByIdRef = { current: { "turn-a": { id: "turn-a", threadId: "thread-a", status: "running" } } };

  let draft = "会话A的改道内容";
  let composerAttachments = [{ id: "att-a", name: "spec.md", mimeType: "text/markdown", size: 120 }];
  let messages = [{ id: "msg-a0", threadId: "thread-a", role: "user", text: "老问题", thought: "", tools: [], createdAt: 1 }];
  let threads = [
    { id: "thread-a", title: "会话A", activeTurnId: "turn-a" },
    { id: "thread-b", title: "会话B", activeTurnId: "turn-b" },
  ];
  let sendingForA = false;
  let interruptingForA = false;

  const setValue = (getter, setter) => (updater) => {
    setter(typeof updater === "function" ? updater(getter()) : updater);
  };

  const deps = {
    api: {
      interrupt: async (threadId) => {
        interruptCalls.push(threadId);
        return await interruptGate.promise;
      },
      sendMessage: async (threadId, text, _targetBotId, attachments, sendId) => {
        sendCalls.push({ threadId, text, attachments, sendId });
        return {
          message: { id: "msg-a-redirect", threadId, role: "user", text, thought: "", tools: [], createdAt: 2 },
          assistant: null,
          assistants: [],
          turn: { id: "turn-a2", threadId, status: "running" },
          turns: [{ id: "turn-a2", threadId, status: "running" }],
        };
      },
    },
    activeThreadIdRef,
    composerEpochRef,
    pendingSendRef,
    queuedTurnsRef,
    turnsByIdRef,
    readableError: (_err, fallback) => fallback,
    createSendId: () => "send-a-1",
    setSendingForEpoch: (active, epoch) => {
      if (epoch === 1) sendingForA = active;
    },
    setInterruptingForEpoch: (active, epoch) => {
      if (epoch === 1) interruptingForA = active;
    },
    setDraft: setValue(() => draft, (v) => { draft = v; }),
    setComposerAttachments: setValue(() => composerAttachments, (v) => { composerAttachments = v; }),
    setMessages: setValue(() => messages, (v) => { messages = v; }),
    setTurnsById: setValue(() => turnsByIdRef.current, (v) => { turnsByIdRef.current = v; }),
    setQueuedTurns: setValue(() => queuedTurnsRef.current, (v) => { queuedTurnsRef.current = v; }),
    setActiveTurn: () => {},
    setQueueBlockedTurn: () => {},
    setThreads: setValue(() => threads, (v) => { threads = v; }),
    notify: (msg) => notifications.push(msg),
  };

  const redirectPromise = performInterruptAndSend(
    deps,
    {
      targetThreadId: "thread-a",
      text: draft.trim(),
      attachments: [...composerAttachments],
      effectiveModel: "opencode/claude-sonnet",
      engine: { models: [{ id: "opencode/claude-sonnet", label: "Sonnet", provider: "opencode", attachments: true }] },
      turnMode: "execute",
      turbo: false,
      epoch: composerEpochRef.current,
    },
    "turn-a",
  );

  // 等待中断请求期间，用户切换到会话 B 并写入 B 的草稿和 B 的消息状态
  assert.deepEqual(interruptCalls, ["thread-a"]);
  assert.equal(interruptingForA, true);
  activeThreadIdRef.current = "thread-b";
  composerEpochRef.current = 2;
  draft = "会话B刚写的草稿";
  composerAttachments = [{ id: "att-b", name: "b.png", mimeType: "image/png", size: 200 }];
  messages = [{ id: "msg-b0", threadId: "thread-b", role: "user", text: "B的消息", thought: "", tools: [], createdAt: 1 }];
  turnsByIdRef.current = { "turn-b": { id: "turn-b", threadId: "thread-b", status: "running" } };

  // 中断请求返回
  interruptGate.resolve({
    ok: true,
    cancelledTurnIds: ["turn-a"],
    thread: { id: "thread-a", title: "会话A", activeTurnId: undefined },
    turn: { id: "turn-a", threadId: "thread-a", status: "cancelled" },
  });
  const ok = await redirectPromise;

  assert.equal(ok, true);
  // 必须停的是 A，发往的也是 A（带上 A 的草稿与附件），绝不串发到 B！
  assert.deepEqual(interruptCalls, ["thread-a"]);
  assert.equal(sendCalls.length, 1);
  assert.equal(sendCalls[0].threadId, "thread-a");
  assert.equal(sendCalls[0].text, "会话A的改道内容");
  assert.deepEqual(sendCalls[0].attachments.map((a) => a.id), ["att-a"]);

  // 会话 B 的当前草稿、附件、消息与 turn 状态必须保持完全 untouched
  assert.equal(draft, "会话B刚写的草稿");
  assert.deepEqual(composerAttachments.map((a) => a.id), ["att-b"]);
  assert.deepEqual(messages.map((m) => m.id), ["msg-b0"]);
  assert.equal(turnsByIdRef.current["turn-b"].status, "running");
  assert.equal(pendingSendRef.current, null);
  assert.equal(sendingForA, false);
  assert.equal(interruptingForA, false);
  assert.deepEqual(notifications, []);
});

test("performInterruptAndSend aborts before interrupting when attachment capability validation fails", async () => {
  let interruptCalled = false;
  const notifications = [];
  const deps = {
    api: {
      interrupt: async () => { interruptCalled = true; return null; },
      sendMessage: async () => { throw new Error("should not send"); },
    },
    activeThreadIdRef: { current: "thread-a" },
    composerEpochRef: { current: 1 },
    pendingSendRef: { current: null },
    queuedTurnsRef: { current: [] },
    turnsByIdRef: { current: {} },
    readableError: () => "err",
    setSendingForEpoch: () => {},
    setInterruptingForEpoch: () => {},
    setDraft: () => {},
    setComposerAttachments: () => {},
    setMessages: () => {},
    setTurnsById: () => {},
    setQueuedTurns: () => {},
    setActiveTurn: () => {},
    setQueueBlockedTurn: () => {},
    setThreads: () => {},
    notify: (msg) => notifications.push(msg),
  };

  const ok = await performInterruptAndSend(deps, {
    targetThreadId: "thread-a",
    text: "带不可用附件",
    attachments: [{ id: "att", name: "a.png", mimeType: "image/png", size: 10 }],
    effectiveModel: "acp:noattach/default",
    engine: {
      models: [{
        id: "acp:noattach/default",
        label: "NoAttach",
        provider: "acp",
        engine: "acp",
        acpEngineId: "noattach",
        executable: true,
      }],
      acpEngines: [{
        id: "noattach",
        name: "NoAttach",
        enabled: true,
        detected: true,
        capabilities: { attachments: false },
      }],
    },
    turnMode: "execute",
    turbo: false,
    epoch: 1,
  });

  assert.equal(ok, false);
  assert.equal(interruptCalled, false);
  assert.equal(notifications.length, 1);
});

test("performSendToThread binds the auto-created thread epoch after ensureDirectThread selects it", async () => {
  const sendCalls = [];
  const notifications = [];
  const activeThreadIdRef = { current: null };
  const composerEpochRef = { current: 1 };
  const pendingSendRef = { current: null };
  const queuedTurnsRef = { current: [] };
  const turnsByIdRef = { current: {} };

  let draft = "我叫何宇";
  let composerAttachments = [];
  let messages = [];
  let threads = [];
  let sendingEpoch = null;

  const setValue = (getter, setter) => (updater) => {
    setter(typeof updater === "function" ? updater(getter()) : updater);
  };

  const { performSendToThread } = await import("./turnSendHelpers.ts");
  await performSendToThread(
    {
      api: {
        interrupt: async () => null,
        sendMessage: async (threadId, text, _targetBotId, attachments, sendId) => {
          sendCalls.push({ threadId, text, attachments, sendId });
          return {
            message: { id: "msg-u1", threadId, role: "user", text, thought: "", tools: [], createdAt: 2 },
            assistant: { id: "msg-a1", threadId, turnId: "turn-1", role: "assistant", text: "", thought: "", tools: [], streaming: true, createdAt: 3 },
            assistants: [{ id: "msg-a1", threadId, turnId: "turn-1", role: "assistant", text: "", thought: "", tools: [], streaming: true, createdAt: 3 }],
            turn: { id: "turn-1", threadId, status: "running" },
            turns: [{ id: "turn-1", threadId, status: "running" }],
          };
        },
      },
      ensureDirectThread: async () => {
        // 模拟 createThread -> selectThread：更新 activeThreadId 并递增 composerEpochRef
        composerEpochRef.current += 1;
        activeThreadIdRef.current = "thread-auto";
        threads = [{ id: "thread-auto", title: "新对话" }];
        return "thread-auto";
      },
      activeThreadIdRef,
      composerEpochRef,
      pendingSendRef,
      queuedTurnsRef,
      turnsByIdRef,
      readableError: (_err, fallback) => fallback,
      createSendId: () => "send-auto-1",
      setSendingForEpoch: (active, epoch) => {
        if (epoch === composerEpochRef.current) sendingEpoch = active ? epoch : null;
      },
      setInterruptingForEpoch: () => {},
      setDraft: setValue(() => draft, (v) => { draft = v; }),
      setComposerAttachments: setValue(() => composerAttachments, (v) => { composerAttachments = v; }),
      setMessages: setValue(() => messages, (v) => { messages = v; }),
      setTurnsById: setValue(() => turnsByIdRef.current, (v) => { turnsByIdRef.current = v; }),
      setQueuedTurns: setValue(() => queuedTurnsRef.current, (v) => { queuedTurnsRef.current = v; }),
      setActiveTurn: () => {},
      setQueueBlockedTurn: () => {},
      setThreads: setValue(() => threads, (v) => { threads = v; }),
      notify: (msg) => notifications.push(msg),
    },
    {
      targetThreadId: null,
      text: "我叫何宇",
      attachments: [...composerAttachments],
      effectiveModel: "pi:p1/deepseek",
      engine: { models: [{ id: "pi:p1/deepseek", label: "DeepSeek", provider: "pi", attachments: false }] },
      turnMode: "execute",
      turbo: false,
      epoch: 1,
    },
  );

  assert.equal(sendCalls.length, 1);
  assert.equal(sendCalls[0].threadId, "thread-auto");
  assert.equal(draft, "");
  assert.deepEqual(composerAttachments, []);
  assert.deepEqual(messages.map((m) => m.id), ["msg-u1", "msg-a1"]);
  assert.equal(turnsByIdRef.current["turn-1"]?.status, "running");
  assert.equal(sendingEpoch, null);
  assert.deepEqual(notifications, []);
});

test("validateSendSnapshot normalizes /learn commands and allows API model file attachments", () => {
  const notes = [];
  const baseEngine = {
    models: [{ id: "pi:p1/deepseek", label: "DeepSeek", provider: "pi" }],
  };
  const slashTopic = validateSendSnapshot({
    targetThreadId: "th-1",
    text: "/learn 构建报错排查规范",
    attachments: [],
    effectiveModel: "pi:p1/deepseek",
    engine: baseEngine,
    turnMode: "execute",
    turbo: true,
    epoch: 1,
  }, (m) => notes.push(m));
  assert.deepEqual(slashTopic, {
    ok: true,
    mode: "learn",
    turboEnabled: false,
    text: "构建报错排查规范",
  });

  const emptyLearn = validateSendSnapshot({
    targetThreadId: null,
    text: "",
    attachments: [],
    effectiveModel: "pi:p1/deepseek",
    engine: baseEngine,
    turnMode: "learn",
    turbo: false,
    epoch: 1,
  }, (m) => notes.push(m));
  assert.equal(emptyLearn.ok, true);
  if (emptyLearn.ok) {
    assert.equal(emptyLearn.mode, "learn");
    assert.match(emptyLearn.text, /关键经验/);
  }

  const piWithPdf = validateSendSnapshot({
    targetThreadId: null,
    text: "总结附件",
    attachments: [{ id: "att-pdf", name: "spec.pdf", mimeType: "application/pdf", size: 2048 }],
    effectiveModel: "pi:p1/deepseek",
    engine: baseEngine,
    turnMode: "execute",
    turbo: false,
    epoch: 1,
  }, (m) => notes.push(m));
  assert.equal(piWithPdf.ok, true);
  assert.deepEqual(notes, []);
});
