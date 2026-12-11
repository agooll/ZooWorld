import assert from "node:assert/strict";
import test from "node:test";
import { createConfirmController } from "../shared/confirmDialog.ts";
import { inferToastTone } from "../shared/storeHelpers.ts";

test("createConfirmController queues sequential requests and resolves confirm vs cancel", async () => {
  const controller = createConfirmController();
  const seen = [];
  const unsubscribe = controller.subscribe((req) => {
    seen.push(req ? `${req.title}:${req.tone}:${req.confirmLabel}` : null);
  });

  const p1 = controller.request({
    title: "删除会话",
    message: "确定删除「新对话」？",
    detail: "消息与关联记录将一并清理。",
    confirmLabel: "删除会话",
  });
  const p2 = controller.request({
    title: "停止运行",
    message: "确定中止当前任务？",
    tone: "warning",
    confirmLabel: "停止并清空",
  });

  assert.equal(controller.getCurrent()?.title, "删除会话");
  controller.resolveCurrent(true);
  assert.equal(await p1, true);

  assert.equal(controller.getCurrent()?.title, "停止运行");
  controller.resolveCurrent(false);
  assert.equal(await p2, false);
  assert.equal(controller.getCurrent(), null);

  unsubscribe();
  assert.deepEqual(seen, [
    null,
    "删除会话:danger:删除会话",
    "停止运行:warning:停止并清空",
    null,
  ]);
});

test("createConfirmController clearAll settles all pending prompts to false", async () => {
  const controller = createConfirmController();
  const first = controller.request({ title: "A", message: "first" });
  const second = controller.request({ title: "B", message: "second", tone: "primary" });

  controller.clearAll();
  assert.equal(await first, false);
  assert.equal(await second, false);
  assert.equal(controller.getCurrent(), null);
});

test("inferToastTone distinguishes success, error, and info notifications", () => {
  assert.equal(inferToastTone("已归档会话「测试」"), "success");
  assert.equal(inferToastTone("本会话工作目录已绑定为：/tmp"), "success");
  assert.equal(inferToastTone("创建会话失败：连接超时"), "error");
  assert.equal(inferToastTone("当前模型不支持图片或文件附件，请切换模型后再添加。"), "error");
  assert.equal(inferToastTone("请先选择模型"), "error");
  assert.equal(inferToastTone("已保存配置", "info"), "info");
  assert.equal(inferToastTone("正在同步状态"), "info");
});
