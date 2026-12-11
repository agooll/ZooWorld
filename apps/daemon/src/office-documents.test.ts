import test from "node:test";
import assert from "node:assert/strict";
import { deflateRawSync } from "node:zlib";
import {
  DOCX_MIME,
  PPTX_MIME,
  XLSX_MIME,
  decodeXmlEntities,
  extractOfficeDocumentText,
} from "./office-documents.ts";

function buildTestZip(
  entries: Array<{ name: string; content: Buffer | string; deflate?: boolean; flags?: number; declaredSize?: number }>,
): Buffer {
  const localParts: Buffer[] = [];
  const centralParts: Buffer[] = [];
  let offset = 0;

  for (const entry of entries) {
    const raw = typeof entry.content === "string" ? Buffer.from(entry.content, "utf8") : entry.content;
    const method = entry.deflate ? 8 : 0;
    const payload = entry.deflate ? deflateRawSync(raw) : raw;
    const nameBuf = Buffer.from(entry.name, "utf8");
    const flags = entry.flags ?? 0;
    const uncompressedSize = entry.declaredSize ?? raw.length;

    const localHeader = Buffer.alloc(30);
    localHeader.writeUInt32LE(0x04034b50, 0);
    localHeader.writeUInt16LE(20, 4);
    localHeader.writeUInt16LE(flags, 6);
    localHeader.writeUInt16LE(method, 8);
    localHeader.writeUInt32LE(payload.length, 18);
    localHeader.writeUInt32LE(uncompressedSize, 22);
    localHeader.writeUInt16LE(nameBuf.length, 26);

    localParts.push(localHeader, nameBuf, payload);

    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(flags, 8);
    central.writeUInt16LE(method, 10);
    central.writeUInt32LE(payload.length, 20);
    central.writeUInt32LE(uncompressedSize, 24);
    central.writeUInt16LE(nameBuf.length, 28);
    central.writeUInt32LE(offset, 42);

    centralParts.push(central, nameBuf);
    offset += localHeader.length + nameBuf.length + payload.length;
  }

  const cdBuf = Buffer.concat(centralParts);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(cdBuf.length, 12);
  eocd.writeUInt32LE(offset, 16);

  return Buffer.concat([...localParts, cdBuf, eocd]);
}

test("decodeXmlEntities 正确还原实体并避免二次反转义", () => {
  assert.equal(decodeXmlEntities("A &amp;lt; B &quot;C&quot; &#65; &#x4E2D;"), "A &lt; B \"C\" A 中");
});

test("extractOfficeDocumentText 提取 Word (.docx) 段落、表格并忽略删除修订", () => {
  const docx = buildTestZip([
    {
      name: "word/document.xml",
      deflate: true,
      content: `<w:document><w:body>
        <w:p><w:r><w:t>项目周报 &amp; 计划</w:t></w:r><w:del><w:r><w:delText>已删除草稿</w:delText></w:r></w:del></w:p>
        <w:tbl>
          <w:tr><w:tc><w:p><w:r><w:t>模块</w:t></w:r></w:p></w:tc><w:tc><w:p><w:r><w:t>状态</w:t></w:r></w:p></w:tc></w:tr>
          <w:tr><w:tc><w:p><w:r><w:t>附件</w:t></w:r></w:p></w:tc><w:tc><w:p><w:r><w:t>完成</w:t></w:r></w:p></w:tc></w:tr>
        </w:tbl>
      </w:body></w:document>`,
    },
    {
      name: "word/header1.xml",
      content: `<w:hdr><w:p><w:r><w:t>内部审阅</w:t></w:r></w:p></w:hdr>`,
    },
  ]);
  const res = extractOfficeDocumentText(docx, DOCX_MIME, "report.docx");
  assert.equal(res.ok, true);
  if (!res.ok) return;
  assert.match(res.text, /# Word 文档：report\.docx/);
  assert.match(res.text, /项目周报 & 计划/);
  assert.doesNotMatch(res.text, /已删除草稿/);
  assert.match(res.text, /\| 模块 \| 状态 \|/);
  assert.match(res.text, /\| 附件 \| 完成 \|/);
  assert.match(res.text, /\[header1\.xml\]\n内部审阅/);
});

test("extractOfficeDocumentText 提取 Excel (.xlsx) 工作表名称、共享字符串、稀疏列与公式", () => {
  const xlsx = buildTestZip([
    {
      name: "xl/sharedStrings.xml",
      deflate: true,
      content: `<sst><si><t>地区</t></si><si><t>华东</t></si><si><t>备注</t></si></sst>`,
    },
    {
      name: "xl/workbook.xml",
      content: `<workbook><sheets><sheet name="销售汇总" sheetId="1" r:id="rId1"/></sheets></workbook>`,
    },
    {
      name: "xl/_rels/workbook.xml.rels",
      content: `<Relationships><Relationship Id="rId1" Target="worksheets/sheet1.xml"/></Relationships>`,
    },
    {
      name: "xl/worksheets/sheet1.xml",
      deflate: true,
      content: `<worksheet><sheetData>
        <row r="1"><c r="A1" t="s"><v>0</v></c><c r="C1" t="s"><v>2</v></c></row>
        <row r="2"><c r="A2" t="s"><v>1</v></c><c r="B2"><v>420</v></c><c r="C2" t="inlineStr"><is><t>达标</t></is></c></row>
        <row r="3"><c r="B3"><f>SUM(B2:B2)</f><v>420</v></c><c r="C3" t="b"><v>1</v></c></row>
      </sheetData></worksheet>`,
    },
  ]);
  const res = extractOfficeDocumentText(xlsx, XLSX_MIME, "sales.xlsx");
  assert.equal(res.ok, true);
  if (!res.ok) return;
  assert.match(res.text, /# Excel 表格：sales\.xlsx/);
  assert.match(res.text, /## 工作表：销售汇总/);
  assert.match(res.text, /\| 地区 \|  \| 备注 \|/);
  assert.match(res.text, /\| 华东 \| 420 \| 达标 \|/);
  assert.match(res.text, /\|  \| 420 \| TRUE \|/);
});

test("extractOfficeDocumentText 提取 PowerPoint (.pptx) 数字序幻灯片与演讲者备注", () => {
  const pptx = buildTestZip([
    {
      name: "ppt/slides/slide10.xml",
      deflate: true,
      content: `<p:sld><a:p><a:r><a:t>第十页总结</a:t></a:r></a:p></p:sld>`,
    },
    {
      name: "ppt/slides/slide2.xml",
      deflate: true,
      content: `<p:sld><a:p><a:r><a:t>第二页目标</a:t></a:r></a:p></p:sld>`,
    },
    {
      name: "ppt/notesSlides/notesSlide2.xml",
      content: `<p:notes><a:p><a:r><a:t>记得补充演示数据</a:t></a:r></a:p></p:notes>`,
    },
  ]);
  const res = extractOfficeDocumentText(pptx, PPTX_MIME, "deck.pptx");
  assert.equal(res.ok, true);
  if (!res.ok) return;
  const idx2 = res.text.indexOf("## 第 2 页");
  const idx10 = res.text.indexOf("## 第 10 页");
  assert.ok(idx2 >= 0 && idx10 > idx2, "幻灯片应按数字页码排序");
  assert.match(res.text, /记得补充演示数据/);
});

test("extractOfficeDocumentText 拒绝损坏、加密及超限 Office 附件", () => {
  const corrupt = extractOfficeDocumentText(Buffer.from("not-a-zip"), DOCX_MIME, "broken.docx");
  assert.equal(corrupt.ok, false);
  if (!corrupt.ok) assert.equal(corrupt.code, "ATTACHMENT_PARSE_FAILED");

  const encrypted = buildTestZip([
    { name: "word/document.xml", content: "<w:document/>", flags: 0x0001 },
  ]);
  const encRes = extractOfficeDocumentText(encrypted, DOCX_MIME, "locked.docx");
  assert.equal(encRes.ok, false);

  const zipBomb = buildTestZip([
    { name: "word/document.xml", content: Buffer.alloc(3 * 1024 * 1024, 65), deflate: true },
  ]);
  const bombRes = extractOfficeDocumentText(zipBomb, DOCX_MIME, "bomb.docx");
  assert.equal(bombRes.ok, false);
});
