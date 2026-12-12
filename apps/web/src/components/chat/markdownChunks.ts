export type MarkdownChunks = { prefix: string; blocks: string[]; tail: string };

// Only seal complete top-level blocks. Re-parse the open tail on the next delta.
// Document-wide definitions and raw HTML need shared Markdown context.
export function markdownChunks(text: string, previous?: MarkdownChunks): MarkdownChunks {
  if (/^ {0,3}(?:\[[^\n]+\]:|<(?!!--)[a-zA-Z]|<!--)/m.test(text)) {
    return { prefix: "", blocks: [], tail: text };
  }
  const reuse = previous && text.startsWith(previous.prefix) ? previous : undefined;
  const blocks = reuse?.blocks.slice() ?? [];
  let start = reuse?.prefix.length ?? 0;
  let fence = "";
  let inList = false;
  let blank = false;
  const lines = /[^\n]*\n|[^\n]+$/g;
  lines.lastIndex = start;
  for (let match = lines.exec(text); match; match = lines.exec(text)) {
    const line = match[0];
    if (fence) {
      const close = /^ {0,3}(`+|~+)[ \t]*\r?\n?$/.exec(line)?.[1];
      if (close && close[0] === fence[0] && close.length >= fence.length) fence = "";
      continue;
    }
    if (!line.trim()) { blank = true; continue; }
    const listItem = /^ {0,3}(?:[-*+]|\d+[.)])\s/.test(line);
    if (blank && !/^\s/.test(line) && !(inList && listItem) && line.endsWith("\n")) {
      if (match.index > start) blocks.push(text.slice(start, match.index));
      start = match.index;
      inList = false;
    }
    blank = false;
    inList ||= listItem;
    fence = /^ {0,3}(`{3,}|~{3,})/.exec(line)?.[1] ?? "";
  }
  return { prefix: text.slice(0, start), blocks, tail: text.slice(start) };
}
