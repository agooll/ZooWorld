import test from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { createHash } from "node:crypto";
import { deflateSync } from "node:zlib";
import { resolveAttachmentImages, resolveTurnAttachments, workerHttpOrigin } from "./attachments.ts";

const IMAGE_BYTES = Buffer.from("89504e470d0a1a0a0000000d4948445200000001", "hex");
const IMAGE_SHA = createHash("sha256").update(IMAGE_BYTES).digest("hex");
const IMAGE_ID = "11111111-2222-3333-4444-555555555555";

function meta(overrides: Record<string, unknown> = {}) {
  return {
    id: IMAGE_ID,
    name: "shot.png",
    mimeType: "image/png",
    size: IMAGE_BYTES.length,
    storageRef: `attachment://${IMAGE_ID}`,
    sha256: IMAGE_SHA,
    ...overrides,
  } as {
    id: string; name: string; mimeType: string; size: number; storageRef: string; sha256: string;
  };
}

async function withServer(
  handler: (path: string, headers: Record<string, string | string[] | undefined>) => { status?: number; body: Buffer },
  run: (origin: string) => Promise<void>,
): Promise<void> {
  const server = createServer((request, response) => {
    const result = handler(request.url ?? "", request.headers);
    response.writeHead(result.status ?? 200, { "content-type": "image/png" });
    response.end(result.body);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  const port = typeof address === "object" && address ? address.port : 0;
  try {
    await run(`http://127.0.0.1:${port}`);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

test("附件按元数据取回并校验 SHA256 后转成图片内容块", async () => {
  let requestedPath = "";
  await withServer(
    (path) => { requestedPath = path; return { body: IMAGE_BYTES }; },
    async (origin) => {
      const result = await resolveAttachmentImages({ attachments: [meta()], origin });
      assert.equal(result.ok, true);
      if (!result.ok) return;
      assert.equal(requestedPath, `/api/attachments/${IMAGE_ID}`);
      assert.deepEqual(result.blocks, [{
        type: "image",
        mimeType: "image/png",
        data: IMAGE_BYTES.toString("base64"),
      }]);
    },
  );
});

test("附件下载携带 daemon 凭据、轮次与执行机绑定头", async () => {
  let seen: Record<string, string | string[] | undefined> = {};
  await withServer(
    (_path, headers) => { seen = headers; return { body: IMAGE_BYTES }; },
    async (origin) => {
      const result = await resolveAttachmentImages({
        attachments: [meta()],
        origin,
        token: "fixture-daemon-token",
        turnId: "turn-123",
        daemonId: "daemon-abc",
      });
      assert.equal(result.ok, true);
      assert.equal(seen.authorization, "Bearer fixture-daemon-token");
      assert.equal(seen["x-aster-turn-id"], "turn-123");
      assert.equal(seen["x-aster-daemon-id"], "daemon-abc");
    },
  );
});

test("内容被篡改时按 SHA256 拒绝，不把错误图片送进模型", async () => {
  await withServer(
    () => ({ body: Buffer.from("tampered") }),
    async (origin) => {
      const result = await resolveAttachmentImages({ attachments: [meta()], origin });
      assert.equal(result.ok, false);
      if (result.ok) return;
      assert.equal(result.code, "ATTACHMENT_SIZE_MISMATCH");
    },
  );
});

test("同体积但哈希不同同样拒绝", async () => {
  const sameSize = Buffer.from(IMAGE_BYTES);
  sameSize[0] = (sameSize[0]! + 1) & 0xff;
  await withServer(
    () => ({ body: sameSize }),
    async (origin) => {
      const result = await resolveAttachmentImages({ attachments: [meta()], origin });
      assert.equal(result.ok, false);
      if (result.ok) return;
      assert.equal(result.code, "ATTACHMENT_HASH_MISMATCH");
    },
  );
});

test("引用、类型、体积或哈希字段不合法时在取回前就拒绝", async () => {
  let touched = 0;
  await withServer(
    () => { touched += 1; return { body: IMAGE_BYTES }; },
    async (origin) => {
      for (const [patch, code] of [
        [{ storageRef: "attachment://other" }, "ATTACHMENT_REF_MISMATCH"],
        [{ mimeType: "text/html" }, "UNSUPPORTED_MEDIA_TYPE"],
        [{ sha256: "not-a-hash" }, "INVALID_ATTACHMENT"],
        [{ id: "../etc" }, "INVALID_ATTACHMENT"],
        [{ size: 0 }, "INVALID_ATTACHMENT"],
      ] as const) {
        const result = await resolveAttachmentImages({ attachments: [meta(patch)], origin });
        assert.equal(result.ok, false, String(code));
        if (result.ok) continue;
        assert.equal(result.code, code);
      }
      assert.equal(touched, 0, "非法元数据不应触发下载");
    },
  );
});

test("声明体积与实际内容不一致时拒绝", async () => {
  await withServer(
    () => ({ body: IMAGE_BYTES }),
    async (origin) => {
      const result = await resolveAttachmentImages({ attachments: [meta({ size: IMAGE_BYTES.length + 10 })], origin });
      assert.equal(result.ok, false);
      if (result.ok) return;
      assert.equal(result.code, "ATTACHMENT_SIZE_MISMATCH");
    },
  );
});

test("服务不可达时返回取回失败，不静默跳过图片", async () => {
  const result = await resolveAttachmentImages({
    attachments: [meta()],
    origin: "http://127.0.0.1:1",
    timeoutMs: 1000,
  });
  assert.equal(result.ok, false);
  if (result.ok) return;
  assert.equal(result.code, "ATTACHMENT_FETCH_FAILED");
});

test("Worker 的 ws 地址换算成同源 HTTP 地址", () => {
  assert.equal(workerHttpOrigin(new URL("ws://127.0.0.1:8787/api/daemon/connect?daemonId=x")), "http://127.0.0.1:8787");
  assert.equal(workerHttpOrigin(new URL("wss://aster.example.com/api/daemon/connect")), "https://aster.example.com");
});

test("resolveTurnAttachments 支持图片与通用文本文档混合校验", async () => {
  const mdBytes = Buffer.from("# Title\nhello", "utf8");
  const mdSha = createHash("sha256").update(mdBytes).digest("hex");
  const mdId = "22222222-2222-3333-4444-555555555555";
  const server = createServer((request, response) => {
    if (request.url?.includes(mdId)) {
      response.writeHead(200, { "content-type": "text/markdown" });
      response.end(mdBytes);
      return;
    }
    response.writeHead(200, { "content-type": "image/png" });
    response.end(IMAGE_BYTES);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const addr = server.address();
  const origin = `http://127.0.0.1:${typeof addr === "object" && addr ? addr.port : 0}`;
  try {
    const result = await resolveTurnAttachments({
      attachments: [
        meta(),
        {
          id: mdId,
          name: "readme.md",
          mimeType: "text/markdown",
          size: mdBytes.length,
          storageRef: `attachment://${mdId}`,
          sha256: mdSha,
        },
      ],
      origin,
    });
    assert.equal(result.ok, true);
    if (!result.ok) return;
    assert.equal(result.images.length, 1);
    assert.equal(result.texts.length, 1);
    assert.equal(result.texts[0]?.text, "# Title\nhello");
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test("resolveTurnAttachments 解析 .docx Office 附件并返回可读文本", async () => {
  const { deflateRawSync } = await import("node:zlib");
  const docXml = Buffer.from("<w:document><w:body><w:p><w:r><w:t>Hello Office</w:t></w:r></w:p></w:body></w:document>", "utf8");
  const payload = deflateRawSync(docXml);
  const nameBuf = Buffer.from("word/document.xml", "utf8");
  const local = Buffer.alloc(30);
  local.writeUInt32LE(0x04034b50, 0);
  local.writeUInt16LE(20, 4);
  local.writeUInt16LE(8, 8);
  local.writeUInt32LE(payload.length, 18);
  local.writeUInt32LE(docXml.length, 22);
  local.writeUInt16LE(nameBuf.length, 26);
  const cd = Buffer.alloc(46);
  cd.writeUInt32LE(0x02014b50, 0);
  cd.writeUInt16LE(20, 4);
  cd.writeUInt16LE(20, 6);
  cd.writeUInt16LE(8, 10);
  cd.writeUInt32LE(payload.length, 20);
  cd.writeUInt32LE(docXml.length, 24);
  cd.writeUInt16LE(nameBuf.length, 28);
  const cdOffset = local.length + nameBuf.length + payload.length;
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(1, 8);
  eocd.writeUInt16LE(1, 10);
  eocd.writeUInt32LE(cd.length + nameBuf.length, 12);
  eocd.writeUInt32LE(cdOffset, 16);
  const docxBytes = Buffer.concat([local, nameBuf, payload, cd, nameBuf, eocd]);
  const docxSha = createHash("sha256").update(docxBytes).digest("hex");
  const docxId = "33333333-2222-3333-4444-555555555555";
  const docxMime = "application/vnd.openxmlformats-officedocument.wordprocessingml.document";
  await withServer(
    () => ({ body: docxBytes }),
    async (origin) => {
      const result = await resolveTurnAttachments({
        attachments: [{
          id: docxId,
          name: "spec.docx",
          mimeType: docxMime,
          size: docxBytes.length,
          storageRef: `attachment://${docxId}`,
          sha256: docxSha,
        }],
        origin,
      });
      assert.equal(result.ok, true);
      if (!result.ok) return;
      assert.equal(result.texts.length, 1);
      assert.match(result.texts[0]!.text, /Hello Office/);
    },
  );
});

test("PDF 附件提取 FlateDecode 文本层并保留本地临时原件供读取", async () => {
  const compressed = deflateSync(Buffer.from("BT /F1 12 Tf 72 720 Td (Hello PDF World) Tj ET", "latin1"));
  const pdfBytes = Buffer.concat([
    Buffer.from("%PDF-1.4\n1 0 obj\n<< /Length " + compressed.length + " /Filter /FlateDecode >>\nstream\n", "latin1"),
    compressed,
    Buffer.from("\nendstream\nendobj\n%%EOF", "latin1"),
  ]);
  const pdfSha = createHash("sha256").update(pdfBytes).digest("hex");
  const pdfId = "44444444-2222-3333-4444-555555555555";
  await withServer(
    () => ({ body: pdfBytes }),
    async (origin) => {
      const result = await resolveTurnAttachments({
        attachments: [{
          id: pdfId,
          name: "report.pdf",
          mimeType: "application/pdf",
          size: pdfBytes.length,
          storageRef: `attachment://${pdfId}`,
          sha256: pdfSha,
        }],
        origin,
      });
      assert.equal(result.ok, true);
      if (!result.ok) return;
      assert.equal(result.texts.length, 1);
      assert.match(result.texts[0]!.text, /Hello PDF World/);
      assert.equal(result.files?.length, 1);
      assert.equal(result.files?.[0]?.name, "report.pdf");
    },
  );
});
