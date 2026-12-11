import test from "node:test";
import assert from "node:assert/strict";
import {
  artifactIdForCodeBlock,
  buildSandboxedHtmlDoc,
  buildStandaloneArtifactDoc,
  extractArtifactsFromMessages,
  findMessageDocArtifactId,
  parseCsvTable,
} from "./artifacts.ts";

test("parseCsvTable 正确解析带引号逗号与 TSV 制表符并处理截断上限", () => {
  const csv = `名称,部门,月度备注\n"张,三",研发,"第一行\n换行"\n李四,产品,"引用""双引号"""`;
  const table = parseCsvTable(csv);
  assert.deepEqual(table.headers, ["名称", "部门", "月度备注"]);
  assert.equal(table.rows.length, 2);
  assert.equal(table.rows[0]?.[0], "张,三");
  assert.equal(table.rows[0]?.[2], "第一行\n换行");
  assert.equal(table.rows[1]?.[2], "引用\"双引号\"");

  const tsv = parseCsvTable("colA\tcolB\n1\t2\n3\t4\n5\t6", 2);
  assert.deepEqual(tsv.headers, ["colA", "colB"]);
  assert.equal(tsv.rows.length, 2);
  assert.equal(tsv.totalRows, 3);
  assert.equal(tsv.truncated, true);
});

test("extractArtifactsFromMessages 提取 HTML、CSV、长代码与表格文档，忽略短代码段", () => {
  const htmlCode = "<div class=\"card\">Hello</div>";
  const shortCode = "console.log(1);";
  const longCode = Array.from({ length: 12 }, (_, i) => `const line${i} = ${i};`).join("\n");
  const items = extractArtifactsFromMessages([
    {
      id: "m_user",
      threadId: "t1",
      role: "user",
      text: "```html\n<p>ignored user</p>\n```",
      thought: "",
      tools: [],
      createdAt: 1,
    },
    {
      id: "m_1",
      threadId: "t1",
      role: "assistant",
      text: [
        "```js\n" + shortCode + "\n```",
        "```html\n" + htmlCode + "\n```",
        "```typescript\n" + longCode + "\n```",
        "| 指标 | 数值 |\n| --- | --- |\n| QPS | 1200 |",
      ].join("\n\n"),
      thought: "",
      tools: [],
      createdAt: 2,
    },
  ]);

  assert.equal(items.some((item) => item.content === shortCode), false);
  const htmlItem = items.find((item) => item.kind === "html");
  assert.ok(htmlItem);
  assert.equal(htmlItem.id, artifactIdForCodeBlock("m_1", "html", htmlCode));
  assert.equal(items.some((item) => item.kind === "code" && item.language === "typescript"), true);
  assert.equal(items.some((item) => item.kind === "markdown"), true);
});

test("buildSandboxedHtmlDoc 与 buildStandaloneArtifactDoc 注入 CSP 并转义非 HTML 内容", () => {
  const doc = buildSandboxedHtmlDoc({ language: "html", title: "Demo", content: "<h1>Hi</h1>" });
  assert.match(doc, /Content-Security-Policy/);
  assert.match(doc, /default-src 'none'/);
  assert.match(doc, /<h1>Hi<\/h1>/);

  const standaloneCode = buildStandaloneArtifactDoc({
    id: "id1",
    messageId: "m1",
    kind: "code",
    title: "<script>alert(1)</script>",
    language: "ts",
    content: "<script>xss()</script>",
    lineCount: 1,
    createdAt: 1,
  });
  assert.doesNotMatch(standaloneCode, /<script>xss\(\)<\/script>/);
  assert.match(standaloneCode, /&lt;script&gt;xss\(\)&lt;\/script&gt;/);

  assert.equal(findMessageDocArtifactId("| 列A | 列B |\n| --- | --- |\n| 1 | 2 |", "m_doc"), "m_doc:doc");
  assert.match(findMessageDocArtifactId("<!doctype html><html><body>Hi</body></html>", "m_raw") ?? "", /^m_raw:raw-html:/);
  assert.equal(findMessageDocArtifactId("短回复", "m_short"), null);
});
