/**
 * W2-1：实时可协同编辑画布（Canvas）状态与版本对比引擎。
 *
 * 独立纯函数状态模型，不干扰聊天消息虚拟列表渲染性能。
 */

export type CanvasKind = "markdown" | "code" | "table" | "document";

export interface CanvasVersion {
  version: number;
  content: string;
  author: "user" | "bot" | "rollback";
  summary: string;
  updatedAt: number;
}

export interface CanvasDocument {
  id: string;
  title: string;
  kind: CanvasKind;
  content: string;
  version: number;
  history: CanvasVersion[];
}

export interface CanvasSelection {
  start: number;
  end: number;
}

export interface CanvasDiffLine {
  type: "same" | "remove" | "add";
  lineNumber: number;
  text: string;
}

const MAX_CANVAS_HISTORY = 50;

export function createCanvasDocument(input: {
  id?: string;
  title: string;
  kind?: CanvasKind;
  content: string;
  author?: "user" | "bot";
  now?: number;
}): CanvasDocument {
  const now = input.now ?? Date.now();
  const content = String(input.content ?? "");
  return {
    id: input.id ?? `canvas-${now}`,
    title: String(input.title || "未命名画布").slice(0, 120),
    kind: input.kind ?? "markdown",
    content,
    version: 1,
    history: [
      {
        version: 1,
        content,
        author: input.author ?? "bot",
        summary: "初始版本",
        updatedAt: now,
      },
    ],
  };
}

function pushVersion(
  doc: CanvasDocument,
  nextContent: string,
  author: CanvasVersion["author"],
  summary: string,
  now = Date.now(),
): CanvasDocument {
  if (nextContent === doc.content) return doc;
  const nextVersion = doc.version + 1;
  const entry: CanvasVersion = {
    version: nextVersion,
    content: nextContent,
    author,
    summary: summary.slice(0, 120),
    updatedAt: now,
  };
  const history = [...doc.history, entry].slice(-MAX_CANVAS_HISTORY);
  return {
    ...doc,
    content: nextContent,
    version: nextVersion,
    history,
  };
}

export function applyUserEdit(doc: CanvasDocument, nextContent: string, summary = "用户手动编辑", now?: number): CanvasDocument {
  return pushVersion(doc, String(nextContent ?? ""), "user", summary, now);
}

export function applySelectionRewrite(
  doc: CanvasDocument,
  selection: CanvasSelection,
  replacement: string,
  summary = "Bot 局部改写",
  now?: number,
): CanvasDocument {
  const len = doc.content.length;
  const start = Math.max(0, Math.min(len, Math.min(selection.start, selection.end)));
  const end = Math.max(start, Math.min(len, Math.max(selection.start, selection.end)));
  const nextContent = doc.content.slice(0, start) + String(replacement ?? "") + doc.content.slice(end);
  return pushVersion(doc, nextContent, "bot", summary, now);
}

export function rollbackCanvasVersion(doc: CanvasDocument, targetVersion: number, now?: number): CanvasDocument {
  const target = doc.history.find((item) => item.version === targetVersion);
  if (!target) return doc;
  return pushVersion(doc, target.content, "rollback", `回滚至 v${targetVersion}`, now);
}

export function buildSelectionRewritePrompt(
  doc: CanvasDocument,
  selection: CanvasSelection,
  instruction: string,
): string {
  const len = doc.content.length;
  const start = Math.max(0, Math.min(len, Math.min(selection.start, selection.end)));
  const end = Math.max(start, Math.min(len, Math.max(selection.start, selection.end)));
  const selectedText = doc.content.slice(start, end);
  const beforeContext = doc.content.slice(Math.max(0, start - 200), start);
  const afterContext = doc.content.slice(end, Math.min(len, end + 200));

  return [
    `请基于画布「${doc.title}」（当前版本 v${doc.version}）仅改写选中片段，不要改动未选中部分。`,
    `修改要求：${instruction.trim()}`,
    `选中位置：字符 ${start}–${end}`,
    beforeContext ? `上文参考：\n${beforeContext}` : "",
    `【待改写选中片段】\n${selectedText || "（光标处插入新内容）"}`,
    afterContext ? `下文参考：\n${afterContext}` : "",
    "请直接输出改写后的替换文本，便于原位替换。",
  ].filter(Boolean).join("\n\n");
}

export function computeCanvasLineDiff(oldText: string, newText: string, maxLines = 400): CanvasDiffLine[] {
  const a = String(oldText ?? "").split(/\r?\n/);
  const b = String(newText ?? "").split(/\r?\n/);
  const diff: CanvasDiffLine[] = [];
  const total = Math.max(a.length, b.length);
  for (let i = 0; i < total && diff.length < maxLines; i += 1) {
    const prev = a[i];
    const next = b[i];
    if (prev === next) {
      diff.push({ type: "same", lineNumber: i + 1, text: next ?? "" });
      continue;
    }
    if (prev !== undefined) diff.push({ type: "remove", lineNumber: i + 1, text: prev });
    if (next !== undefined && diff.length < maxLines) diff.push({ type: "add", lineNumber: i + 1, text: next });
  }
  return diff;
}
