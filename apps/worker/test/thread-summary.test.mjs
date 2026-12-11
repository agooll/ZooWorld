import test from "node:test";
import assert from "node:assert/strict";
import { buildThreadRecoverySummary } from "../src/thread-summary.ts";

test("没有可续内容时不生成摘要", () => {
  assert.equal(buildThreadRecoverySummary({ messages: [], goals: [] }), "");
});

test("摘要带目标、最近对话和工具终态，并明确标注不是授权", () => {
  const text = buildThreadRecoverySummary({
    messages: [
      { role: "user", text: "把报告改完并导出 PDF", createdAt: 1 },
      {
        role: "assistant",
        text: "已读取报告，等待字体确认",
        createdAt: 2,
        toolLines: ["read(completed)"],
        attachmentNames: ["chart.png"],
      },
    ],
    goals: [{ title: "导出 PDF", status: "running", blockReason: "等待字体确认" }],
  });
  assert.match(text, /\[新会话续接摘要]/);
  assert.match(text, /不是新的授权/);
  assert.match(text, /不因摘要存在就算已完成/);
  assert.match(text, /· 导出 PDF \[running]（阻塞：等待字体确认）/);
  assert.match(text, /· 用户：把报告改完并导出 PDF/);
  assert.match(text, /工具：read\(completed\)/);
  assert.match(text, /附件：chart\.png/);
});

test("超出预算时先丢最旧的对话，目标和最近进展保留", () => {
  const messages = Array.from({ length: 12 }, (_, index) => ({
    role: index % 2 === 0 ? "user" : "assistant",
    text: `第${index + 1}条消息 ` + "内容".repeat(60),
    createdAt: index,
  }));
  const text = buildThreadRecoverySummary({
    messages,
    goals: [{ title: "关键目标", status: "running" }],
    maxChars: 600,
  });
  assert.ok(text.length <= 620, `length=${text.length}`);
  assert.match(text, /关键目标/);
  assert.doesNotMatch(text, /第1条消息/);
});

test("工具与附件行不改变对话顺序，也没有把附件内容写进摘要", () => {
  const text = buildThreadRecoverySummary({
    messages: [
      { role: "user", text: "看图", createdAt: 1, attachmentNames: ["a.png"] },
      { role: "assistant", text: "看到了", createdAt: 2, toolLines: ["look(completed)"] },
    ],
  });
  assert.ok(text.indexOf("· 用户：看图") < text.indexOf("· 助手：看到了"));
  assert.doesNotMatch(text, /base64|data:image/);
});
