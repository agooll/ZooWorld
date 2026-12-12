import { parentPort, workerData } from "node:worker_threads";
import { createRequire } from "node:module";
import { createPdf, pdfContent, recognize } from "./document-pdf.mjs";
import { documentDefinitions } from "./document-definitions.mjs";
const require = createRequire(import.meta.url);
const office = "application/vnd.openxmlformats-officedocument.";
const types = {
  docx: office + "wordprocessingml.document", xlsx: office + "spreadsheetml.sheet",
  pptx: office + "presentationml.presentation", pdf: "application/pdf", txt: "text/plain", md: "text/markdown",
};

async function generate(format, text, rows, slides) {
  if (format === "pdf") return createPdf(text);
  if (format === "docx") {
    const { Document, HeadingLevel, Paragraph, TextRun, Packer } = require("docx");
    const children = text.split(/\r?\n/).map(line => {
      const header = /^(#{1,3}) /.exec(line);
      return new Paragraph({
        heading: header ? HeadingLevel["HEADING_" + header[1].length] : undefined,
        spacing: { after: 120 }, children: [new TextRun({ text: line.slice(header?.[0].length ?? 0), font: "Microsoft YaHei" })],
      });
    });
    return Packer.toBuffer(new Document({ sections: [{ children }] }));
  }
  if (format === "xlsx") {
    const book = new (require("exceljs").Workbook)();
    const sheet = book.addWorksheet("数据", { views: [{ state: "frozen", ySplit: 1 }] });
    const data = rows ?? text.split(/\r?\n/).map(line => line.split("\t"));
    if (data.length > 10000 || data.some(r => r.length > 256 || r.some(c => String(c).length > 32767))) throw Error("表格超出行列或单元格长度限制");
    sheet.addRows(data);
    sheet.columns.forEach(column => {
      column.width = 14;
      column.eachCell(cell => {
        column.width = Math.min(65, Math.max(column.width, String(cell.value).length * 2 + 3));
        cell.alignment = { wrapText: true, vertical: "middle" };
      });
    });
    const header = sheet.getRow(1);
    header.font = { color: { argb: "FFFFFFFF" }, bold: true };
    header.fill = { type: "pattern", pattern: "solid", fgColor: { argb: "FF17556C" } };
    return book.xlsx.writeBuffer();
  }
  if (format === "pptx") {
    const Pptx = require("pptxgenjs");
    const deck = new Pptx();
    deck.layout = "LAYOUT_WIDE";
    const pages = slides ?? text.split(/\n(?=#{1,3} )|\n---\r?\n/).map((section, i) => {
      const lines = section.split(/\r?\n/);
      const title = /^#{1,3} /.test(section) ? lines.shift().replace(/^#+ /, "") : "第 " + (i+1) + " 节";
      return { title, text: lines.join("\n") };
    });
    let pageCount = 0;
    for (const item of pages) {
      const lines = item.text.split(/\r?\n/).flatMap(l => Array.from(l).join("").match(/.{1,32}/gu) ?? [""]);
      do {
        if (++pageCount > 100) throw Error("演示文稿超过 100 页");
        const slide = deck.addSlide();
        slide.background = { color: "F5F8FA" };
        const common = { x: .8, w: 11.7, fontFace: "Microsoft YaHei", fit: "shrink", valign: "top" };
        slide.addText(item.title, { ...common, y: .6, h: 1.05, fontSize: 30, bold: true, color: "17556C" });
        slide.addText(lines.splice(0, 9).join("\n"), { ...common, y: 1.9, h: 5, fontSize: 20, color: "1C3042" });
      } while (lines.length);
    }
    return deck.write({ outputType: "nodebuffer", compression: true });
  }
  return Buffer.from(text);
}

// Keep unrelated OOXML parts intact. Never treat replacement strings as markup or formulas.
async function editOffice(source, find, replacement) {
  const zip = await require("jszip").loadAsync(source.bytes);
  const escape = s => s.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
  const before = escape(find), after = escape(replacement);
  let count = 0, growth = 0, inflated = 0;
  for (const name of Object.keys(zip.files)) {
    if (!/^(word\/(document|header\d+|footer\d+)|ppt\/slides\/slide\d+|xl\/(sharedStrings|worksheets\/sheet\d+))\.xml$/.test(name)) continue;
    const entry = zip.file(name);
    inflated += entry._data.uncompressedSize;
    if (inflated > 8388608 || entry._data.uncompressedSize > 2097152) throw Error("文档 XML 过大");
    const xml = await entry.async("string");
    const updated = xml.replace(/(<((?:w:|a:)?t)\b[^>]*>)([^<]*)(<\/\2>)/g, (_, open, tag, value, close) => {
      if (value.includes(before)) {
        count++;
        growth += (value.split(before).length - 1) * Math.max(0, after.length - before.length);
        if (growth > 150000) throw Error("替换后内容过长");
      }
      return open + value.replaceAll(before, () => after) + close;
    });
    if (updated !== xml) zip.file(name, updated);
  }
  if (!count) throw Error("未找到连续文本。请缩短查找内容，跨样式或数值单元格无法直接替换");
  return zip.generateAsync({ type: "nodebuffer", compression: "DEFLATE" });
}

export async function processDocument({ tool, args, source, officeText }) {
  const schema = documentDefinitions[tool]?.inputSchema;
  if (!schema || schema.required.some(k => args[k] === undefined) ||
      Object.keys(args).some(k => !Object.hasOwn(schema.properties, k))) throw Error("文档参数错误");
  const { rows, slides, page, find, replace } = args;
  if (page !== undefined && (!Number.isSafeInteger(page) || page < 1)) throw Error("页码从 1 开始");
  if (rows !== undefined && (args.format !== "xlsx" || !Array.isArray(rows) || !rows.length ||
      rows.some(r => !Array.isArray(r) || !r.length || r.some(c => !["string","number","boolean"].includes(typeof c))))) throw Error("请提供二维表格数据");
  if (slides !== undefined && (args.format !== "pptx" || !Array.isArray(slides) || !slides.length ||
      slides.some(s => typeof s?.title !== "string" || typeof s.text !== "string"))) throw Error("每页需要 title 和 text");
  if (tool === "document_read" && source?.mimeType.startsWith(office) && officeText === undefined) {
    const reader = await import("../office-reader.mjs");
    const parsed = reader.extractOfficeDocumentText(source.bytes,source.mimeType,source.name);
    if(!parsed.ok) throw Error(parsed.error);
    officeText=parsed.text;
  }
  const original = Object.keys(types).find(key => types[key] === source?.mimeType);
  if (tool === "document_ocr") {
    const image = original === "pdf" ? await pdfContent(source.bytes, page ?? 1, true) : Buffer.from(source.bytes);
    if (original !== "pdf" && !["image/png","image/jpeg","image/webp"].includes(source.mimeType)) throw Error("请使用 PDF、PNG、JPEG 或 WebP");
    const { width, height, type } = require("image-size").imageSize(Uint8Array.from(image));
    if (!["png", "jpg", "webp"].includes(type) || !width || !height || width * height > 16000000) throw Error("图片格式不支持或超过 1600 万像素");
    return { text: await recognize(image) };
  }
  let text = rows ? rows.map(r => r.join("\t")).join("\n") :
    slides ? slides.map(s => s.title + "\n" + s.text).join("\n\n") : args.text;
  const format = tool === "document_edit" ? original : args.format;
  const copy = tool === "document_export" && original === format;
  if (source) {
    if (args.text !== undefined) throw Error("请在 source 和 text 中选择一项");
    if (original === "pdf") text = copy ? "" : await pdfContent(source.bytes, page);
    else if (officeText !== undefined) text = officeText;
    else if (source.mimeType.startsWith("image/")) throw Error("图片请先调用 document_ocr");
    else text = new TextDecoder("utf-8", { fatal: true }).decode(source.bytes);
  }
  if (tool === "document_read") return { text };
  if (!Object.hasOwn(types, format)) throw Error("不支持此输出格式");
  if (!copy && (typeof text !== "string" || !text.trim() || text.length > 150000)) throw Error("请提供非空正文，最多 15 万字符");
  const base = args.name ?? (source ? source.name.replace(/\.[^.]+$/, "") + "-副本" : "文档");
  if (typeof base !== "string" || !base.trim() || /[\\/:*?"<>|\x00-\x1f]/.test(base) || base.length > 150) throw Error("文件名无效");
  const name = base.trim().replace(/\.(pdf|docx|xlsx|pptx|txt|md)$/i, "") + "." + format;
  let bytes = copy ? source.bytes : undefined;
  if (tool === "document_edit") {
    if (typeof find !== "string" || !find || typeof replace !== "string") throw Error("请提供查找和替换文本");
    if (replace.length > find.length && (text.split(find).length - 1) * (replace.length - find.length) > 150000) throw Error("替换后正文过长");
    if (officeText !== undefined) bytes = await editOffice(source, find, replace);
    else if (!text.includes(find)) throw Error("未找到指定文本");
    text = text.replaceAll(find, () => replace);
    if (text.length > 150000) throw Error("替换后正文过长");
  }
  bytes ??= await generate(format, text, rows, slides);
  if (!bytes.length || bytes.length > 4194304) throw Error("输出文件为空或超过 4 MB");
  const note = source && !copy && !(tool === "document_edit" && officeText !== undefined)
    ? "按提取文字重新排版，原始版式、图表或公式可能丢失" : undefined;
  return { file: { name, bytes, mimeType: types[format] }, text, note };
}

if (parentPort && workerData?.tool) {
  try { parentPort.postMessage(await processDocument(workerData)); }
  catch (err) { parentPort.postMessage({ error: err.message ?? String(err) }); }
}
