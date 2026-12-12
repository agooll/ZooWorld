const string = { type: "string" };
const properties = {
  source: { ...string, description: "Exact filename of this turn's attachment or generated file, never a path." },
  name: { ...string, description: "New filename, no path. Never overwrites an original." },
  format: { enum: ["pdf", "docx", "xlsx", "pptx", "txt", "md"], type: "string" },
  text: string, find: string, replace: string,
  rows: { type: "array", items: { type: "array", items: { type: ["string", "number", "boolean"] } } },
  slides: { type: "array", items: { type: "object", properties: { title: string, text: string }, required: ["title", "text"], additionalProperties: false } },
  page: { type: "integer", minimum: 1 },
  offset: { type: "integer", minimum: 0 },
};
function define(name, description, required, optional = []) {
  return [name, {
    name, description,
    inputSchema: { type: "object", properties: Object.fromEntries([...required, ...optional].map(key => [key, properties[key]])), required, additionalProperties: false },
    annotations: { readOnlyHint: ["document_read", "document_ocr"].includes(name), destructiveHint: false },
  }];
}
export const documentDefinitions = Object.fromEntries([
  define("document_read", "Read PDF, DOCX, XLSX, PPTX or text. Use nextOffset for long text. PDF page is 1-based.", ["source"], ["page", "offset"]),
  define("document_create", "Generate and deliver a file in chat. Provide text, XLSX rows or PPTX slides. Use # headings for text.", ["format"], ["name", "text", "rows", "slides"]),
  define("document_edit", "Replace literal text and deliver a copy. Office preserves formatting within runs, PDF is rebuilt from text.", ["source", "find", "replace"], ["name"]),
  define("document_convert", "Convert extracted text into a new file in chat. Reflows text without original layout, illustrations or formulas.", ["source", "format"], ["name"]),
  define("document_ocr", "Offline simplified Chinese and English OCR on an image or one scanned PDF page (default 1). Returns text.", ["source"], ["page", "offset"]),
  define("document_export", "Export text or a source into chat as an actual attachment. Source conversion reflows text. Same format copies original.", ["format"], ["source", "text", "name"]),
]);
