import { inflateRawSync } from "node:zlib";

export const DOCX_MIME = "application/vnd.openxmlformats-officedocument.wordprocessingml.document";
export const XLSX_MIME = "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet";
export const PPTX_MIME = "application/vnd.openxmlformats-officedocument.presentationml.presentation";

export const OFFICE_DOCUMENT_MIME_TYPES = new Set([DOCX_MIME, XLSX_MIME, PPTX_MIME]);

const MAX_ZIP_ENTRIES = 512;
const MAX_ENTRY_INFLATED_BYTES = 2 * 1024 * 1024;
const MAX_TOTAL_INFLATED_BYTES = 8 * 1024 * 1024;
const MAX_XLSX_SHEETS = 20;
const MAX_XLSX_ROWS_PER_SHEET = 200;

export function isOfficeDocumentMime(mimeType: string): boolean {
  return OFFICE_DOCUMENT_MIME_TYPES.has(mimeType.trim().toLowerCase());
}

function readU16LE(buf: Uint8Array, offset: number): number {
  return buf[offset]! | (buf[offset + 1]! << 8);
}

function readU32LE(buf: Uint8Array, offset: number): number {
  return (buf[offset]! | (buf[offset + 1]! << 8) | (buf[offset + 2]! << 16) | (buf[offset + 3]! << 24)) >>> 0;
}

function findZipEocdOffset(bytes: Uint8Array): number {
  const minOffset = Math.max(0, bytes.length - 65_557);
  for (let i = bytes.length - 22; i >= minOffset; i -= 1) {
    if (readU32LE(bytes, i) === 0x06054b50) return i;
  }
  return -1;
}

function isSafeZipEntryName(name: string): boolean {
  if (!name || name.length > 512 || name.includes("\0") || name.startsWith("/") || name.startsWith("\\")) {
    return false;
  }
  const normalized = name.replace(/\\/g, "/");
  return !normalized.split("/").some((segment) => segment === ".." || segment === "");
}

function inflateZipEntry(
  bytes: Uint8Array,
  localHeaderOffset: number,
  method: number,
  compressedSize: number,
  declaredUncompressedSize: number,
): Uint8Array {
  if (localHeaderOffset < 0 || localHeaderOffset + 30 > bytes.length || readU32LE(bytes, localHeaderOffset) !== 0x04034b50) {
    throw new Error("ZIP 本地文件头损坏");
  }
  if (declaredUncompressedSize > MAX_ENTRY_INFLATED_BYTES) {
    throw new Error("文档内部单文件体积超出安全上限");
  }
  const nameLen = readU16LE(bytes, localHeaderOffset + 26);
  const extraLen = readU16LE(bytes, localHeaderOffset + 28);
  const dataStart = localHeaderOffset + 30 + nameLen + extraLen;
  const dataEnd = dataStart + compressedSize;
  if (dataStart < 0 || dataEnd > bytes.length || dataEnd < dataStart) {
    throw new Error("ZIP 条目数据越界");
  }
  const payload = bytes.subarray(dataStart, dataEnd);
  if (method === 0) {
    if (payload.byteLength > MAX_ENTRY_INFLATED_BYTES) throw new Error("文档内部单文件体积超出安全上限");
    return payload;
  }
  if (method === 8) {
    return inflateRawSync(payload, { maxOutputLength: MAX_ENTRY_INFLATED_BYTES });
  }
  throw new Error(`不支持的 ZIP 压缩方式 (${method})`);
}

function extractZipXmlMap(
  bytes: Uint8Array,
  shouldRead: (entryName: string) => boolean,
): Map<string, string> {
  const eocdOffset = findZipEocdOffset(bytes);
  if (eocdOffset < 0) throw new Error("不是有效的 ZIP / Office 文档结构");
  const totalEntries = readU16LE(bytes, eocdOffset + 10);
  const cdSize = readU32LE(bytes, eocdOffset + 12);
  const cdOffset = readU32LE(bytes, eocdOffset + 16);
  if (totalEntries > MAX_ZIP_ENTRIES) throw new Error("文档内文件数量超出安全上限");
  if (cdOffset + cdSize > eocdOffset) throw new Error("ZIP 中央目录偏移无效");

  const decoder = new TextDecoder("utf-8", { fatal: false });
  const files = new Map<string, string>();
  let cursor = cdOffset;
  let totalInflated = 0;

  for (let i = 0; i < totalEntries; i += 1) {
    if (cursor + 46 > cdOffset + cdSize || readU32LE(bytes, cursor) !== 0x02014b50) {
      throw new Error("ZIP 中央目录记录损坏");
    }
    const flags = readU16LE(bytes, cursor + 8);
    const method = readU16LE(bytes, cursor + 10);
    const compressedSize = readU32LE(bytes, cursor + 20);
    const uncompressedSize = readU32LE(bytes, cursor + 24);
    const nameLen = readU16LE(bytes, cursor + 28);
    const extraLen = readU16LE(bytes, cursor + 30);
    const commentLen = readU16LE(bytes, cursor + 32);
    const localHeaderOffset = readU32LE(bytes, cursor + 42);
    const entryName = decoder.decode(bytes.subarray(cursor + 46, cursor + 46 + nameLen));
    cursor += 46 + nameLen + extraLen + commentLen;

    if ((flags & 0x0001) !== 0) throw new Error("不支持受密码加密保护的 Office 文档");
    if (!shouldRead(entryName)) continue;
    if (!isSafeZipEntryName(entryName)) throw new Error("文档包含非法内部路径");

    const raw = inflateZipEntry(bytes, localHeaderOffset, method, compressedSize, uncompressedSize);
    totalInflated += raw.byteLength;
    if (totalInflated > MAX_TOTAL_INFLATED_BYTES) {
      throw new Error("文档解压总大小超出安全上限");
    }
    files.set(entryName, decoder.decode(raw));
  }
  return files;
}

const ENTITY_MAP: Record<string, string> = {
  amp: "&",
  lt: "<",
  gt: ">",
  quot: "\"",
  apos: "'",
  nbsp: " ",
};

export function decodeXmlEntities(text: string): string {
  return text.replace(/&(amp|lt|gt|quot|apos|nbsp|#x([0-9a-fA-F]+)|#(\d+));/g, (_, full, hex, dec) => {
    if (hex) {
      const code = Number.parseInt(hex, 16);
      return Number.isFinite(code) && code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : "";
    }
    if (dec) {
      const code = Number.parseInt(dec, 10);
      return Number.isFinite(code) && code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : "";
    }
    return ENTITY_MAP[full] ?? "";
  });
}

function xmlAttr(attrs: string, name: string): string | undefined {
  const match = new RegExp(`\\b${name}=(["'])([\\s\\S]*?)\\1`).exec(attrs);
  return match ? decodeXmlEntities(match[2] ?? "") : undefined;
}

function stripDeletedWordRevisions(xml: string): string {
  return xml.replace(/<w:del\b[\s\S]*?<\/w:del>/g, "");
}

function extractWordParagraphText(paragraphXml: string): string {
  const cleaned = stripDeletedWordRevisions(paragraphXml);
  const parts: string[] = [];
  const tokenRe = /<w:tab\s*\/>|<w:(?:br|cr)(?:\s[^>]*)?\/>|<w:t(?:\s[^>]*)?>([\s\S]*?)<\/w:t>/g;
  let match: RegExpExecArray | null;
  while ((match = tokenRe.exec(cleaned)) !== null) {
    if (match[1] !== undefined) parts.push(decodeXmlEntities(match[1]));
    else if (match[0].startsWith("<w:tab")) parts.push("\t");
    else parts.push("\n");
  }
  return parts.join("").trim();
}

function extractWordTableRows(tableXml: string): string[] {
  const rows: string[] = [];
  const rowRe = /<w:tr\b[\s\S]*?<\/w:tr>/g;
  let rowMatch: RegExpExecArray | null;
  while ((rowMatch = rowRe.exec(tableXml)) !== null) {
    const cells: string[] = [];
    const cellRe = /<w:tc\b[\s\S]*?<\/w:tc>/g;
    let cellMatch: RegExpExecArray | null;
    while ((cellMatch = cellRe.exec(rowMatch[0])) !== null) {
      const cellParagraphs: string[] = [];
      const pRe = /<w:p\b[\s\S]*?<\/w:p>/g;
      let pMatch: RegExpExecArray | null;
      while ((pMatch = pRe.exec(cellMatch[0])) !== null) {
        const txt = extractWordParagraphText(pMatch[0]).replace(/\s+/g, " ");
        if (txt) cellParagraphs.push(txt);
      }
      cells.push(cellParagraphs.join(" / ").replace(/\|/g, "\\|"));
    }
    if (cells.some(Boolean)) rows.push(`| ${cells.join(" | ")} |`);
  }
  return rows;
}

function extractDocxXmlBlocks(xml: string): string[] {
  const blocks: string[] = [];
  const topRe = /<w:tbl\b[\s\S]*?<\/w:tbl>|<w:p\b[\s\S]*?<\/w:p>/g;
  let match: RegExpExecArray | null;
  while ((match = topRe.exec(xml)) !== null) {
    const chunk = match[0];
    if (chunk.startsWith("<w:tbl")) {
      const tableRows = extractWordTableRows(chunk);
      if (tableRows.length > 0) blocks.push(tableRows.join("\n"));
    } else {
      const pText = extractWordParagraphText(chunk);
      if (pText) blocks.push(pText);
    }
  }
  return blocks;
}

function sortNumericPaths(paths: string[]): string[] {
  return [...paths].sort((a, b) => {
    const numA = Number(/(\d+)\.xml$/i.exec(a)?.[1] ?? Number.MAX_SAFE_INTEGER);
    const numB = Number(/(\d+)\.xml$/i.exec(b)?.[1] ?? Number.MAX_SAFE_INTEGER);
    return numA - numB || a.localeCompare(b);
  });
}

function extractDocxText(bytes: Uint8Array, fileName: string): string {
  const xmlFiles = extractZipXmlMap(
    bytes,
    (name) => /^word\/(?:document|footnotes|endnotes|comments|header\d+|footer\d+)\.xml$/i.test(name),
  );
  const docXml = xmlFiles.get("word/document.xml");
  if (!docXml) throw new Error("缺少 word/document.xml 正文文件");
  const sections: string[] = [];
  const mainBlocks = extractDocxXmlBlocks(docXml);
  if (mainBlocks.length > 0) sections.push(mainBlocks.join("\n\n"));

  const extras = sortNumericPaths([...xmlFiles.keys()].filter((name) => name !== "word/document.xml"));
  for (const extraPath of extras) {
    const extraBlocks = extractDocxXmlBlocks(xmlFiles.get(extraPath)!);
    if (extraBlocks.length > 0) {
      sections.push(`[${extraPath.replace(/^word\//, "")}]\n${extraBlocks.join("\n")}`);
    }
  }
  const body = sections.join("\n\n").trim();
  return body ? `# Word 文档：${fileName}\n\n${body}` : `【Word 文档：${fileName}（未提取到可见文本）】`;
}

function parseSharedStrings(xml: string | undefined): string[] {
  if (!xml) return [];
  const strings: string[] = [];
  const siRe = /<si\b[\s\S]*?<\/si>/g;
  let siMatch: RegExpExecArray | null;
  while ((siMatch = siRe.exec(xml)) !== null) {
    const parts: string[] = [];
    const tRe = /<t(?:\s[^>]*)?>([\s\S]*?)<\/t>/g;
    let tMatch: RegExpExecArray | null;
    while ((tMatch = tRe.exec(siMatch[0])) !== null) {
      parts.push(decodeXmlEntities(tMatch[1] ?? ""));
    }
    strings.push(parts.join(""));
  }
  return strings;
}

function colIndexFromCellRef(ref: string): number {
  const letters = /^[A-Z]+/i.exec(ref)?.[0]?.toUpperCase();
  if (!letters) return -1;
  let col = 0;
  for (let i = 0; i < letters.length; i += 1) {
    col = col * 26 + (letters.charCodeAt(i) - 64);
  }
  return col - 1;
}

function resolveWorkbookSheetEntries(xmlFiles: Map<string, string>): Array<{ name: string; path: string }> {
  const relTargets = new Map<string, string>();
  const relXml = xmlFiles.get("xl/_rels/workbook.xml.rels");
  if (relXml) {
    const relRe = /<Relationship\b([^>]*)\/?>/g;
    let match: RegExpExecArray | null;
    while ((match = relRe.exec(relXml)) !== null) {
      const attrs = match[1] ?? "";
      const id = xmlAttr(attrs, "Id");
      const target = xmlAttr(attrs, "Target");
      if (!id || !target) continue;
      const clean = target.replace(/^\/+/, "").replace(/^xl\//, "");
      relTargets.set(id, `xl/${clean}`);
    }
  }
  const wbXml = xmlFiles.get("xl/workbook.xml");
  const resolved: Array<{ name: string; path: string }> = [];
  if (wbXml) {
    const sheetRe = /<sheet\b([^>]*)\/?>/g;
    let match: RegExpExecArray | null;
    while ((match = sheetRe.exec(wbXml)) !== null) {
      const attrs = match[1] ?? "";
      const name = xmlAttr(attrs, "name") || `Sheet${resolved.length + 1}`;
      const rid = xmlAttr(attrs, "r:id");
      const target = rid ? relTargets.get(rid) : undefined;
      if (target && xmlFiles.has(target)) resolved.push({ name, path: target });
    }
  }
  if (resolved.length > 0) return resolved;
  return sortNumericPaths([...xmlFiles.keys()].filter((k) => /^xl\/worksheets\/sheet\d+\.xml$/i.test(k)))
    .map((path, index) => ({ name: `Sheet${index + 1}`, path }));
}

function decodeXlsxCellValue(cellXml: string, attrs: string, sharedStrings: string[]): string {
  const type = xmlAttr(attrs, "t") ?? "";
  if (type === "inlineStr") {
    const inlineParts: string[] = [];
    const tRe = /<t(?:\s[^>]*)?>([\s\S]*?)<\/t>/g;
    let tMatch: RegExpExecArray | null;
    while ((tMatch = tRe.exec(cellXml)) !== null) inlineParts.push(decodeXmlEntities(tMatch[1] ?? ""));
    return inlineParts.join("").replace(/[\r\n]+/g, " ");
  }
  const vMatch = /<v(?:\s[^>]*)?>([\s\S]*?)<\/v>/.exec(cellXml);
  const rawVal = vMatch ? decodeXmlEntities(vMatch[1] ?? "") : "";
  if (type === "s") {
    const idx = Number.parseInt(rawVal, 10);
    return (Number.isInteger(idx) && idx >= 0 && idx < sharedStrings.length ? sharedStrings[idx]! : "").replace(/[\r\n]+/g, " ");
  }
  if (type === "b") return rawVal === "1" ? "TRUE" : "FALSE";
  if (rawVal) return rawVal;
  const fMatch = /<f(?:\s[^>]*)?>([\s\S]*?)<\/f>/.exec(cellXml);
  return fMatch ? `=${decodeXmlEntities(fMatch[1] ?? "")}` : "";
}

function extractSheetRows(sheetXml: string, sharedStrings: string[]): { rows: string[][]; truncated: boolean } {
  const rows: string[][] = [];
  const rowRe = /<row\b[^>]*>([\s\S]*?)<\/row>/g;
  let rowMatch: RegExpExecArray | null;
  let truncated = false;
  while ((rowMatch = rowRe.exec(sheetXml)) !== null) {
    if (rows.length >= MAX_XLSX_ROWS_PER_SHEET) {
      truncated = true;
      break;
    }
    const rowCells: string[] = [];
    const cellRe = /<c\b([^>]*)(?:\/>|>([\s\S]*?)<\/c>)/g;
    let cellMatch: RegExpExecArray | null;
    while ((cellMatch = cellRe.exec(rowMatch[1] ?? "")) !== null) {
      const attrs = cellMatch[1] ?? "";
      const ref = xmlAttr(attrs, "r") ?? "";
      const val = decodeXlsxCellValue(cellMatch[2] ?? "", attrs, sharedStrings);
      const col = colIndexFromCellRef(ref);
      if (col >= 0 && col < 100) rowCells[col] = val;
      else rowCells.push(val);
    }
    const trimmed = rowCells.map((v) => v ?? "");
    if (trimmed.some(Boolean)) rows.push(trimmed);
  }
  return { rows, truncated };
}

function formatXlsxSheet(name: string, sheetXml: string, sharedStrings: string[]): string {
  const { rows, truncated } = extractSheetRows(sheetXml, sharedStrings);
  if (rows.length === 0) return `## 工作表：${name}\n（空工作表）`;
  const width = Math.min(40, Math.max(...rows.map((r) => r.length)));
  const lines = rows.map((row) => {
    const padded = Array.from({ length: width }, (_, i) => (row[i] ?? "").replace(/\|/g, "\\|"));
    return `| ${padded.join(" | ")} |`;
  });
  return `## 工作表：${name}\n${lines.join("\n")}${truncated ? `\n…（已达到每表最多 ${MAX_XLSX_ROWS_PER_SHEET} 行上限）` : ""}`;
}

function extractXlsxText(bytes: Uint8Array, fileName: string): string {
  const xmlFiles = extractZipXmlMap(
    bytes,
    (name) => /^xl\/(?:sharedStrings\.xml|workbook\.xml|_rels\/workbook\.xml\.rels|worksheets\/sheet\d+\.xml)$/i.test(name),
  );
  const sharedStrings = parseSharedStrings(xmlFiles.get("xl/sharedStrings.xml"));
  const sheets = resolveWorkbookSheetEntries(xmlFiles);
  if (sheets.length === 0) throw new Error("未找到工作表（xl/worksheets/sheet*.xml）");
  const blocks = sheets.slice(0, MAX_XLSX_SHEETS).map((sheet) => formatXlsxSheet(sheet.name, xmlFiles.get(sheet.path)!, sharedStrings));
  const extraNotice = sheets.length > MAX_XLSX_SHEETS ? `\n\n…（共 ${sheets.length} 个工作表，仅展示前 ${MAX_XLSX_SHEETS} 个）` : "";
  return `# Excel 表格：${fileName}\n\n${blocks.join("\n\n")}${extraNotice}`;
}

function extractPresentationParagraphs(xml: string): string[] {
  const paragraphs: string[] = [];
  const pRe = /<a:p\b[\s\S]*?<\/a:p>/g;
  let pMatch: RegExpExecArray | null;
  while ((pMatch = pRe.exec(xml)) !== null) {
    const parts: string[] = [];
    const tRe = /<a:t(?:\s[^>]*)?>([\s\S]*?)<\/a:t>/g;
    let tMatch: RegExpExecArray | null;
    while ((tMatch = tRe.exec(pMatch[0])) !== null) {
      parts.push(decodeXmlEntities(tMatch[1] ?? ""));
    }
    const text = parts.join("").trim();
    if (text) paragraphs.push(text);
  }
  return paragraphs;
}

function extractPptxText(bytes: Uint8Array, fileName: string): string {
  const xmlFiles = extractZipXmlMap(
    bytes,
    (name) => /^ppt\/(?:slides\/slide\d+|notesSlides\/notesSlide\d+)\.xml$/i.test(name),
  );
  const slidePaths = sortNumericPaths([...xmlFiles.keys()].filter((k) => /^ppt\/slides\/slide\d+\.xml$/i.test(k)));
  if (slidePaths.length === 0) throw new Error("未找到幻灯片正文（ppt/slides/slide*.xml）");
  const sections: string[] = [];
  for (let i = 0; i < slidePaths.length; i += 1) {
    const slidePath = slidePaths[i]!;
    const slideNum = /(\d+)\.xml$/i.exec(slidePath)?.[1] ?? String(i + 1);
    const lines = extractPresentationParagraphs(xmlFiles.get(slidePath)!);
    const notesXml = xmlFiles.get(`ppt/notesSlides/notesSlide${slideNum}.xml`);
    const noteLines = notesXml ? extractPresentationParagraphs(notesXml) : [];
    const parts: string[] = [`## 第 ${slideNum} 页`];
    parts.push(lines.length > 0 ? lines.join("\n") : "（空白页或仅图片）");
    if (noteLines.length > 0) parts.push(`[演讲者备注]\n${noteLines.join("\n")}`);
    sections.push(parts.join("\n"));
  }
  return `# PowerPoint 演示文稿：${fileName}\n\n${sections.join("\n\n")}`;
}

export function extractOfficeDocumentText(
  bytes: Uint8Array,
  mimeType: string,
  fileName: string,
): { ok: true; text: string } | { ok: false; error: string; code: string } {
  const normalized = mimeType.trim().toLowerCase();
  try {
    if (normalized === DOCX_MIME) return { ok: true, text: extractDocxText(bytes, fileName) };
    if (normalized === XLSX_MIME) return { ok: true, text: extractXlsxText(bytes, fileName) };
    if (normalized === PPTX_MIME) return { ok: true, text: extractPptxText(bytes, fileName) };
    return { ok: false, error: `不支持的办公文档类型：${mimeType}`, code: "UNSUPPORTED_MEDIA_TYPE" };
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    return {
      ok: false,
      error: `无法解析办公文档「${fileName}」：${reason}`,
      code: "ATTACHMENT_PARSE_FAILED",
    };
  }
}
