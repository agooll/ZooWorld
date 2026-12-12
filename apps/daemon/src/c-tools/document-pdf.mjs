import { existsSync, readFileSync, mkdtempSync, copyFileSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
const require = createRequire(import.meta.url);

// Extract the first face from a system TTC. Table offsets in a collection
// refer to the original file, so each copied table needs a new aligned offset.
function fontBytes(path) {
  const buf = readFileSync(path);
  if (buf.toString("ascii", 0, 4) !== "ttcf") return buf;
  const start = buf.readUInt32BE(12);
  const n = buf.readUInt16BE(start + 4);
  const directory = Buffer.from(buf.subarray(start, start + 12 + n * 16));
  const parts = [directory];
  let pos = directory.length;
  for (let i = 0; i < n; i++) {
    const entry = 12 + i * 16;
    const offset = directory.readUInt32BE(entry + 8);
    const length = directory.readUInt32BE(entry + 12);
    const padded = Buffer.alloc(Math.ceil(length / 4) * 4);
    buf.copy(padded, 0, offset, offset + length);
    directory.writeUInt32BE(pos, entry + 8);
    parts.push(padded);
    pos += padded.length;
  }
  return Buffer.concat(parts);
}

export async function createPdf(text) {
  const { PDFDocument, rgb } = require("pdf-lib");
  const doc = await PDFDocument.create();
  doc.registerFontkit(require("@pdf-lib/fontkit"));
  const path = [process.env.ZOO_DOCUMENT_FONT, "C:/Windows/Fonts/msyh.ttc", "C:/Windows/Fonts/simsun.ttc",
    "/usr/share/fonts/opentype/noto/NotoSansCJK-Regular.ttc", "/System/Library/Fonts/PingFang.ttc",
    "/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf"].find(p => p && existsSync(p));
  if (!path) throw Error("请配置 ZOO_DOCUMENT_FONT 指向支持中文的字体");
  const font = await doc.embedFont(fontBytes(path), { subset: true });
  const chars = new Set(font.getCharacterSet());
  let page, y = 0;
  const widths = new Map();
  for (const raw of text.replace(/\r/g, "").replace(/\t/g, "    ").split("\n")) {
    const heading = /^#{1,3} /.test(raw);
    const size = heading ? 17 : 11;
    function draw(line) {
      if (y < 58) {
        if (doc.getPageCount() >= 100) throw Error("PDF 超过 100 页");
        page = doc.addPage([595, 842]);
        y = 780;
      }
      page.drawText(line, { x: 48, y, size, font, color: heading ? rgb(.06,.28,.42) : rgb(.1,.13,.18) });
      y -= size * 1.7;
    }
    let line = "", width = 0;
    for (const ch of raw.replace(/^#{1,3} /, "")) {
      if (!chars.has(ch.codePointAt(0))) throw Error("字体缺少字符 " + ch + "，请更换字体或移除此字符");
      if (!widths.has(ch)) widths.set(ch, font.widthOfTextAtSize(ch, 1));
      const advance = widths.get(ch) * size;
      if (width + advance > 495) { draw(line); line = ""; width = 0; }
      line += ch;
      width += advance;
    }
    draw(line);
    y -= 4;
  }
  return doc.save();
}

export async function pdfContent(bytes, page, scan = false) {
  const { getDocument } = await import("pdfjs-dist/legacy/build/pdf.mjs");
  const task = getDocument({ data: Uint8Array.from(bytes), isEvalSupported: false, useSystemFonts: true, maxImageSize: 16000000, verbosity: 0 });
  try {
    const doc = await task.promise;
    if (!page && doc.numPages > 100) throw Error("PDF 超过 100 页，请指定 page 分页读取");
    let text = "";
    for (let i = page ?? 1; i <= (page ?? doc.numPages); i++) {
      const p = await doc.getPage(i);
      if (scan) {
        const base = p.getViewport({ scale: 1 });
        const viewport = p.getViewport({ scale: Math.min(2.5, 3500 / Math.max(base.width, base.height)) });
        const canvas = require("@napi-rs/canvas").createCanvas(Math.ceil(viewport.width), Math.ceil(viewport.height));
        await p.render({ canvasContext: canvas.getContext("2d"), viewport }).promise;
        return canvas.toBuffer("image/png");
      }
      const content = await p.getTextContent();
      text += content.items.map(item => (item.str ?? "") + (item.hasEOL ? "\n" : "")).join("") + "\n";
      p.cleanup();
      if (text.length > 500000) throw Error("PDF 正文过长，请按页读取");
    }
    if (!text.trim()) throw Error("没有可提取文字，请使用 document_ocr 按页识别");
    return text.trim();
  } finally { await task.destroy(); }
}

export async function recognize(image) {
  const directory = mkdtempSync(join(tmpdir(), "zoo-ocr-"));
  let worker;
  try {
    for (const code of ["chi_sim", "eng"]) {
      const { langPath } = require("@tesseract.js-data/" + code);
      const name = code + ".traineddata.gz";
      copyFileSync(join(langPath, name), join(directory, name));
    }
    worker = await require("tesseract.js").createWorker("chi_sim+eng", 1, {
      langPath: directory, cacheMethod: "none", errorHandler: () => {},
    });
    const { data } = await worker.recognize(image);
    if (!data.text.trim()) throw Error("未识别出文字，请使用更清晰的页面");
    return data.text.trim();
  } finally {
    rmSync(directory, { recursive: true, force: true });
    await worker?.terminate();
  }
}
