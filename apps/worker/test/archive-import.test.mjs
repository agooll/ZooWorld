import assert from "node:assert/strict";
import test from "node:test";
import { deflateRawSync } from "node:zlib";
import { parseExportArchiveBytes } from "../src/archive-import.ts";

function buildStoredOrDeflateZip(entries) {
  const localParts = [];
  const centralParts = [];
  let offset = 0;

  for (const entry of entries) {
    const nameBytes = Buffer.from(entry.name, "utf8");
    const rawBytes = Buffer.from(entry.content, "utf8");
    const compressed = entry.deflate ? deflateRawSync(rawBytes) : rawBytes;
    const method = entry.deflate ? 8 : 0;

    const local = Buffer.alloc(30 + nameBytes.length);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0x0800, 6);
    local.writeUInt16LE(method, 8);
    local.writeUInt32LE(compressed.length, 18);
    local.writeUInt32LE(rawBytes.length, 22);
    local.writeUInt16LE(nameBytes.length, 26);
    nameBytes.copy(local, 30);

    const central = Buffer.alloc(46 + nameBytes.length);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(0x0800, 8);
    central.writeUInt16LE(method, 10);
    central.writeUInt32LE(compressed.length, 20);
    central.writeUInt32LE(rawBytes.length, 24);
    central.writeUInt16LE(nameBytes.length, 28);
    central.writeUInt32LE(offset, 42);
    nameBytes.copy(central, 46);

    localParts.push(local, compressed);
    centralParts.push(central);
    offset += local.length + compressed.length;
  }

  const centralSize = centralParts.reduce((acc, buf) => acc + buf.length, 0);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(centralSize, 12);
  eocd.writeUInt32LE(offset, 16);

  return new Uint8Array(Buffer.concat([...localParts, ...centralParts, eocd]));
}

test("parseExportArchiveBytes 解析 ChatGPT / Claude / Gemini JSON 导出格式", async () => {
  const chatGptJson = JSON.stringify([
    {
      title: "ChatGPT 架构讨论",
      update_time: 1700000100,
      mapping: {
        root: { id: "root", parent: null, children: ["n1"] },
        n1: {
          id: "n1",
          parent: "root",
          children: ["n2"],
          message: {
            author: { role: "user" },
            create_time: 1700000010,
            content: { parts: ["帮我设计缓存层"] },
          },
        },
        n2: {
          id: "n2",
          parent: "n1",
          children: [],
          message: {
            author: { role: "assistant" },
            create_time: 1700000020,
            content: { parts: ["建议采用两级缓存架构。"] },
          },
        },
      },
    },
  ]);
  const chatGptParsed = await parseExportArchiveBytes("conversations.json", Buffer.from(chatGptJson, "utf8"));
  assert.equal(chatGptParsed.length, 1);
  assert.equal(chatGptParsed[0]?.source, "chatgpt");
  assert.equal(chatGptParsed[0]?.title, "ChatGPT 架构讨论");
  assert.equal(chatGptParsed[0]?.messages.length, 2);

  const claudeJson = JSON.stringify([
    {
      name: "Claude 代码评审",
      updated_at: "2026-10-01T12:00:00Z",
      chat_messages: [
        { sender: "human", text: "检查这段 SQL 查询" },
        { sender: "assistant", text: "缺少复合索引。" },
      ],
    },
  ]);
  const claudeParsed = await parseExportArchiveBytes("claude-export.json", Buffer.from(claudeJson, "utf8"));
  assert.equal(claudeParsed.length, 1);
  assert.equal(claudeParsed[0]?.source, "claude");
  assert.equal(claudeParsed[0]?.messages[1]?.text, "缺少复合索引。");

  const geminiJson = JSON.stringify([
    {
      header: "Gemini Apps",
      title: "Prompted 总结 VCT CN 赛程",
      time: "2026-10-02T09:00:00Z",
      safeHtmlItem: [{ html: "<p>赛程将于<strong>周五</strong>开打。</p>" }],
    },
  ]);
  const geminiParsed = await parseExportArchiveBytes("MyActivity.json", Buffer.from(geminiJson, "utf8"));
  assert.equal(geminiParsed.length, 1);
  assert.equal(geminiParsed[0]?.source, "gemini");
  assert.equal(geminiParsed[0]?.messages[0]?.text, "总结 VCT CN 赛程");
  assert.match(geminiParsed[0]?.messages[1]?.text ?? "", /赛程将于 周五 开打/);
});

test("parseExportArchiveBytes 解压真实 DEFLATE ZIP 导出包并汇总会话", async () => {
  const zipBytes = buildStoredOrDeflateZip([
    {
      name: "export/conversations.json",
      deflate: true,
      content: JSON.stringify([
        {
          name: "打包内的 Claude 会话",
          chat_messages: [
            { sender: "human", text: "你好" },
            { sender: "assistant", text: "已解压导入。" },
          ],
        },
      ]),
    },
  ]);
  const parsed = await parseExportArchiveBytes("archive.zip", zipBytes);
  assert.equal(parsed.length, 1);
  assert.equal(parsed[0]?.title, "打包内的 Claude 会话");
  assert.equal(parsed[0]?.messages.length, 2);
});
