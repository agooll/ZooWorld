import assert from "node:assert/strict";
import test from "node:test";
import {
  applySelectionRewrite,
  applyUserEdit,
  buildSelectionRewritePrompt,
  computeCanvasLineDiff,
  createCanvasDocument,
  rollbackCanvasVersion,
} from "./canvasState.ts";

test("Canvas collaborative editing supports user edit, selection rewrite prompt, diff, and version rollback", () => {
  const initial = createCanvasDocument({
    title: "Q4 产品方案",
    kind: "markdown",
    content: "# 概述\n本季度聚焦性能。\n## 里程碑\n12 月上线。",
    now: 1000,
  });
  assert.equal(initial.version, 1);

  // 1. 用户手动微调正文
  const edited = applyUserEdit(initial, "# 概述\n本季度聚焦稳定性与性能。\n## 里程碑\n12 月上线。", "补充稳定性", 2000);
  assert.equal(edited.version, 2);
  assert.equal(edited.history.length, 2);

  // 2. 圈选「12 月上线。」生成局部改写提示词
  const start = edited.content.indexOf("12 月上线。");
  const end = start + "12 月上线。".length;
  const prompt = buildSelectionRewritePrompt(edited, { start, end }, "拆成灰度与全量两阶段");
  assert.match(prompt, /v2/);
  assert.match(prompt, /12 月上线。/);
  assert.match(prompt, /灰度与全量/);

  // 3. 应用 Bot 局部改写，保留用户先前手动改动
  const rewritten = applySelectionRewrite(edited, { start, end }, "12 月中旬灰度，月底全量上线。", "Bot 拆分里程碑", 3000);
  assert.equal(rewritten.version, 3);
  assert.ok(rewritten.content.includes("稳定性与性能"));
  assert.ok(rewritten.content.includes("12 月中旬灰度，月底全量上线。"));

  // 4. 计算版本 Diff
  const diff = computeCanvasLineDiff(initial.content, rewritten.content);
  assert.ok(diff.some((d) => d.type === "remove" && d.text.includes("本季度聚焦性能")));
  assert.ok(diff.some((d) => d.type === "add" && d.text.includes("灰度")));

  // 5. 非破坏性回滚到 v2
  const rolledBack = rollbackCanvasVersion(rewritten, 2, 4000);
  assert.equal(rolledBack.version, 4);
  assert.equal(rolledBack.content, edited.content);
  assert.equal(rolledBack.history.length, 4);
});
