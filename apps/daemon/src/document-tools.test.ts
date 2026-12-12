import test from "node:test";
import assert from "node:assert/strict";
import { executeDocument, startDocuments, closeDocuments, stageDocument } from "./document-tools.ts";

test("deliver, reopen, edit and convert real files within a single turn", async t => {
  const id = "documents";
  const files = new Map<string, Buffer>();
  t.mock.method(globalThis, "fetch", async (url: URL, init: RequestInit) => {
    assert.equal(url.pathname, "/api/documents/deliver");
    const body = JSON.parse(String(init.body));
    files.set(body.name, Buffer.from(body.base64, "base64"));
    return Response.json({ attachment: { id: "attachment" } });
  });
  startDocuments(id, "http://localhost", "daemon");
  t.after(() => closeDocuments(id));
  const call = async (tool: Parameters<typeof executeDocument>[2], args: Record<string, unknown>) => {
    const result = await executeDocument(id, "req", tool, args, () => true);
    assert.ok(result.ok, JSON.stringify(result));
    return result.result as { name: string; text: string };
  };
  for (const format of ["docx","xlsx","pptx","pdf"]) {
    const { name } = await call("document_create", { format, text: "# 中文月报\nHello 123" });
    assert.equal(files.get(name)?.subarray(0,2).toString(), format === "pdf" ? "%P" : "PK");
    const { text } = await call("document_read", { source: name });
    assert.match(text, /Hello 123/);
    assert.match(text, /中文月报/);
    const edited = await call("document_edit", { source: name, find: "Hello", replace: "World" });
    assert.match((await call("document_read", { source: edited.name })).text, /World 123/);
    assert.match((await call("document_read", { source: name })).text, /Hello 123/);
  }
  const converted = await call("document_convert", { source: "文档.docx", format: "pdf", name: "报告" });
  assert.match((await call("document_read", { source: converted.name })).text, /中文月报/);
  await call("document_export", { format: "xlsx", source: "文档.xlsx", name: "另存" });
  assert.deepEqual(files.get("另存.xlsx"), files.get("文档.xlsx"));
  assert.equal((await executeDocument(id, "req", "document_read", { source: "../secret" }, () => true)).ok, false);
  closeDocuments(id);
  assert.equal((await executeDocument(id, "req", "document_read", { source: "文档.pdf" }, () => true)).ok, false);
});

test("offline bilingual OCR of a PDF page", async t => {
  const { createPdf } = await import(new URL("./c-tools/document-pdf.mjs", import.meta.url).href);
  const bytes = await createPdf("# 月度报告\n# TEST 2026");
  startDocuments("ocr", "http://localhost", "daemon");
  t.after(() => closeDocuments("ocr"));
  stageDocument("ocr", "扫描件.pdf", "application/pdf", bytes);
  const result = await executeDocument("ocr", "req", "document_ocr", { source: "扫描件.pdf", page: 1 }, () => true);
  assert.ok(result.ok, JSON.stringify(result));
  assert.match(JSON.stringify(result.result), /2026/);
  assert.match(JSON.stringify(result.result), /[\u4e00-\u9fff]/);
});

test("document MCP gateway requires authorization and accepts a bound generic ACP session", async t => {
  const { CToolRuntime } = await import("./c-tools.ts");
  const id = "bound-doc";
  startDocuments(id, "http://localhost", "daemon");
  stageDocument(id, "note.txt", "text/plain", Buffer.from("报告正文"));
  let allowed = false;
  const runtime = new CToolRuntime({
    onToolCall: (_, msg) => {
      queueMicrotask(() => runtime.handleToolResult(allowed
        ? { type: "tool.result", requestId: msg.requestId, ok: true, result: { authorized: true } }
        : { type: "tool.result", requestId: msg.requestId, ok: false, code: "APPROVAL_REQUIRED", error: "denied" }));
      return true;
    },
    onToolEvent: () => {},
  });
  t.after(async () => { closeDocuments(id); await runtime.close("done"); });
  const handle = await runtime.beginTurn(id, ["document_read"], { allowBoundSessionFallback: true, deferReady: true });
  handle.attachSession("session");
  const env = handle.entry.environment;
  const post = (route: string) => fetch(env.ASTER_MCP_GATEWAY_URL + route, {
    method: "POST", headers: { "content-type":"application/json", "x-aster-cap":env.ASTER_MCP_CAP },
    body: JSON.stringify({ tool: "document_read", args: { source: "note.txt" } }),
  });
  assert.equal((await post("/ready")).status, 204);
  assert.match(await (await post("/tool")).text(), /APPROVAL_REQUIRED/);
  allowed = true;
  assert.match(await (await post("/tool")).text(), /报告正文/);
});
