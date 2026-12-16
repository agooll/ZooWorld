import assert from "node:assert/strict";
import test from "node:test";
import {
  createQuickCaptureController,
  DEFAULT_CAPTURE_SHORTCUT,
  formatQuickCapturePayload,
} from "./quick-capture.mjs";

test("formatQuickCapturePayload builds intent drafts, extracts URLs, and flags sensitive patterns", () => {
  const payload = formatQuickCapturePayload({
    text: "参考 https://example.com/spec 联系电话 13800138000",
    intent: "summarize",
    capturedAt: 1_700_000_000_000,
  });
  assert.equal(payload.intent, "summarize");
  assert.deepEqual(payload.urls, ["https://example.com/spec"]);
  assert.equal(payload.hasSensitiveHint, true);
  assert.match(payload.draft, /核心结论/);

  const note = formatQuickCapturePayload({
    text: "会议纪要要点",
    intent: "save_note",
    capturedAt: 1_700_000_000_000,
  });
  assert.match(note.draft, /^# 快速捕获笔记/);
});

test("createQuickCaptureController registers shortcut, wakes hidden window, and delivers capture payload", () => {
  const registered = new Map();
  let wokeWindow = 0;
  const received = [];

  const controller = createQuickCaptureController({
    globalShortcut: {
      register(acc, cb) {
        registered.set(acc, cb);
        return true;
      },
      unregister(acc) {
        registered.delete(acc);
      },
    },
    clipboard: {
      readText: () => "剪贴板待办：周五前提交架构评审文档",
    },
    showMainWindow: () => { wokeWindow += 1; },
    onCapture: (payload) => { received.push(payload); },
  });

  const reg = controller.register();
  assert.equal(reg.registered, true);
  assert.equal(reg.shortcut, DEFAULT_CAPTURE_SHORTCUT);
  assert.equal(controller.status().registered, true);

  // 模拟系统按下全局快捷键
  registered.get(DEFAULT_CAPTURE_SHORTCUT)();
  assert.equal(wokeWindow, 1);
  assert.equal(received.length, 1);
  assert.match(received[0].text, /架构评审文档/);
  assert.equal(controller.status().hasPending, true);

  const consumed = controller.consumePending();
  assert.equal(consumed.id, received[0].id);
  assert.equal(controller.status().hasPending, false);

  // 切换快捷键与清理
  const reReg = controller.register("Ctrl+Alt+Z");
  assert.equal(reReg.registered, true);
  assert.equal(registered.has(DEFAULT_CAPTURE_SHORTCUT), false);
  assert.equal(registered.has("Ctrl+Alt+Z"), true);

  controller.dispose();
  assert.equal(registered.size, 0);
  assert.equal(controller.status().registered, false);
});
