import { inflateRawSync, inflateSync } from "node:zlib";

const MAX_PDF_STREAMS = 200;
const MAX_PDF_STREAM_INFLATE_BYTES = 2 * 1024 * 1024;
const MAX_PDF_TOTAL_INFLATE_BYTES = 8 * 1024 * 1024;

function decodePdfHexString(hexRaw: string): string {
  const clean = hexRaw.replace(/[^0-9A-Fa-f]/g, "");
  if (!clean) return "";
  const padded = clean.length % 2 === 1 ? `${clean}0` : clean;
  const bytes = new Uint8Array(padded.length / 2);
  for (let i = 0; i < padded.length; i += 2) {
    bytes[i / 2] = Number.parseInt(padded.slice(i, i + 2), 16);
  }
  if (bytes.length >= 2 && bytes[0] === 0xfe && bytes[1] === 0xff) {
    let out = "";
    for (let i = 2; i + 1 < bytes.length; i += 2) {
      const code = (bytes[i]! << 8) | bytes[i + 1]!;
      if (code >= 0x20 || code === 9 || code === 10) out += String.fromCharCode(code);
    }
    return out;
  }
  return new TextDecoder("latin1").decode(bytes);
}

function unescapePdfLiteral(raw: string): string {
  let out = "";
  for (let i = 0; i < raw.length; i += 1) {
    const ch = raw[i]!;
    if (ch !== "\\") {
      out += ch;
      continue;
    }
    i += 1;
    if (i >= raw.length) break;
    const esc = raw[i]!;
    if (esc === "n") out += "\n";
    else if (esc === "r") out += "\r";
    else if (esc === "t") out += "\t";
    else if (esc === "b") out += "\b";
    else if (esc === "f") out += "\f";
    else if (esc === "\r") {
      if (raw[i + 1] === "\n") i += 1;
    } else if (esc === "\n") {
      // escaped line break
    } else if (/[0-7]/.test(esc)) {
      let oct = esc;
      if (i + 1 < raw.length && /[0-7]/.test(raw[i + 1]!)) oct += raw[++i]!;
      if (i + 1 < raw.length && /[0-7]/.test(raw[i + 1]!)) oct += raw[++i]!;
      out += String.fromCharCode(Number.parseInt(oct, 8) & 0xff);
    } else {
      out += esc;
    }
  }
  return out;
}

function parsePdfLiteralAt(source: string, startParen: number): { text: string; nextIndex: number } {
  let depth = 1;
  let i = startParen + 1;
  let raw = "";
  while (i < source.length && depth > 0) {
    const ch = source[i]!;
    if (ch === "\\") {
      raw += ch + (source[i + 1] ?? "");
      i += 2;
      continue;
    }
    if (ch === "(") depth += 1;
    else if (ch === ")") {
      depth -= 1;
      if (depth === 0) break;
    }
    raw += ch;
    i += 1;
  }
  return { text: unescapePdfLiteral(raw), nextIndex: i + 1 };
}

function extractTextFromContentStream(streamText: string): string {
  const lines: string[] = [];
  const btRegex = /BT\b([\s\S]*?)ET\b/g;
  let block: RegExpExecArray | null;
  while ((block = btRegex.exec(streamText)) !== null) {
    const content = block[1] ?? "";
    const pieces: string[] = [];
    let i = 0;
    while (i < content.length) {
      const ch = content[i]!;
      if (ch === "(") {
        const parsed = parsePdfLiteralAt(content, i);
        pieces.push(parsed.text);
        i = parsed.nextIndex;
        continue;
      }
      if (ch === "<" && content[i + 1] !== "<") {
        const end = content.indexOf(">", i + 1);
        if (end > i) {
          pieces.push(decodePdfHexString(content.slice(i + 1, end)));
          i = end + 1;
          continue;
        }
      }
      if ((ch === "T" && (content[i + 1] === "d" || content[i + 1] === "D" || content[i + 1] === "*")) || ch === "\n") {
        const current = pieces.join("").replace(/[\x00-\x08\x0b\x0c\x0e-\x1f]/g, "").trim();
        if (current) lines.push(current);
        pieces.length = 0;
      }
      i += 1;
    }
    const tail = pieces.join("").replace(/[\x00-\x08\x0b\x0c\x0e-\x1f]/g, "").trim();
    if (tail) lines.push(tail);
  }
  return lines.join("\n");
}

function tryDecompressStream(raw: Uint8Array): Uint8Array | undefined {
  for (const fn of [inflateSync, inflateRawSync]) {
    try {
      return fn(raw, { maxOutputLength: MAX_PDF_STREAM_INFLATE_BYTES });
    } catch {
      // try next format or treat as raw uncompressed content
    }
  }
  return undefined;
}

/**
 * Pure-Node best-effort PDF text extractor: inflates FlateDecode content streams
 * and extracts readable BT..ET text strings without external native binaries.
 */
export function extractPdfText(buffer: Uint8Array, maxChars = 64_000): string {
  const rawLatin1 = Buffer.from(buffer).toString("latin1");
  const chunks: string[] = [];
  let totalChars = 0;
  let totalInflated = 0;
  let streamCount = 0;
  let cursor = 0;

  while (streamCount < MAX_PDF_STREAMS && totalChars < maxChars) {
    const startToken = rawLatin1.indexOf("stream", cursor);
    if (startToken < 0) break;
    const dictStart = Math.max(0, startToken - 400);
    const dictSlice = rawLatin1.slice(dictStart, startToken);
    let dataStart = startToken + "stream".length;
    if (rawLatin1[dataStart] === "\r" && rawLatin1[dataStart + 1] === "\n") dataStart += 2;
    else if (rawLatin1[dataStart] === "\n" || rawLatin1[dataStart] === "\r") dataStart += 1;
    const endToken = rawLatin1.indexOf("endstream", dataStart);
    if (endToken < 0) break;
    cursor = endToken + "endstream".length;
    streamCount += 1;

    const slice = buffer.subarray(dataStart, endToken);
    const isFlate = /\/FlateDecode\b/.test(dictSlice);
    let decodedBytes: Uint8Array | undefined;
    if (isFlate) {
      decodedBytes = tryDecompressStream(slice);
      if (!decodedBytes) continue;
      totalInflated += decodedBytes.byteLength;
      if (totalInflated > MAX_PDF_TOTAL_INFLATE_BYTES) break;
    } else if (/\/Filter\b/.test(dictSlice)) {
      continue;
    } else {
      decodedBytes = slice;
    }

    const decodedText = new TextDecoder("latin1").decode(decodedBytes);
    if (!decodedText.includes("BT")) continue;
    const extracted = extractTextFromContentStream(decodedText);
    if (!extracted) continue;
    chunks.push(extracted);
    totalChars += extracted.length + 1;
  }

  const combined = chunks.join("\n").replace(/\n{3,}/g, "\n\n").trim();
  if (!combined) return "";
  return combined.length > maxChars ? `${combined.slice(0, maxChars)}\n…（PDF 文本已达单轮上限并截断）` : combined;
}
