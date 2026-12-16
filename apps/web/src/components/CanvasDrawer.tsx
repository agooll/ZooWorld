import { useState } from "react";
import {
  applyUserEdit,
  buildSelectionRewritePrompt,
  computeCanvasLineDiff,
  rollbackCanvasVersion,
  type CanvasDocument,
  type CanvasSelection,
} from "../shared/canvasState";

export interface CanvasDrawerProps {
  doc: CanvasDocument;
  onChange: (next: CanvasDocument) => void;
  onRequestRewrite?: (prompt: string, selection: CanvasSelection) => void;
  onClose?: () => void;
}

export function CanvasDrawer({ doc, onChange, onRequestRewrite, onClose }: CanvasDrawerProps) {
  const [selection, setSelection] = useState<CanvasSelection>({ start: 0, end: 0 });
  const [instruction, setInstruction] = useState("");
  const [compareVersion, setCompareVersion] = useState<number | null>(null);

  const selectedLength = Math.max(0, selection.end - selection.start);
  const compareTarget = compareVersion !== null
    ? doc.history.find((item) => item.version === compareVersion)
    : null;
  const diffLines = compareTarget ? computeCanvasLineDiff(compareTarget.content, doc.content) : [];

  return (
    <section className="canvas-drawer" aria-label={`画布：${doc.title}`}>
      <header className="canvas-drawer-header">
        <div>
          <strong>{doc.title}</strong>
          <small> · v{doc.version} · {doc.kind}</small>
        </div>
        <div className="canvas-drawer-actions">
          <select
            aria-label="选择历史版本对比"
            value={compareVersion ?? ""}
            onChange={(e) => setCompareVersion(e.target.value ? Number(e.target.value) : null)}
          >
            <option value="">编辑模式</option>
            {doc.history.filter((v) => v.version !== doc.version).map((v) => (
              <option key={v.version} value={v.version}>
                对比 v{v.version}（{v.summary}）
              </option>
            ))}
          </select>
          {compareTarget && (
            <button
              type="button"
              onClick={() => {
                onChange(rollbackCanvasVersion(doc, compareTarget.version));
                setCompareVersion(null);
              }}
            >
              回滚到 v{compareTarget.version}
            </button>
          )}
          {onClose && <button type="button" onClick={onClose}>关闭</button>}
        </div>
      </header>

      {compareTarget ? (
        <pre className="canvas-diff-view" aria-label="版本差异对比">
          {diffLines.map((line, idx) => (
            <div key={idx} data-diff-type={line.type}>
              {line.type === "add" ? "+ " : line.type === "remove" ? "- " : "  "}
              {line.lineNumber}: {line.text}
            </div>
          ))}
        </pre>
      ) : (
        <textarea
          className="canvas-editor"
          aria-label="画布正文编辑器"
          value={doc.content}
          onChange={(e) => onChange(applyUserEdit(doc, e.target.value))}
          onSelect={(e) => {
            const target = e.currentTarget;
            setSelection({ start: target.selectionStart, end: target.selectionEnd });
          }}
        />
      )}

      {onRequestRewrite && !compareTarget && (
        <div className="canvas-rewrite-bar">
          <input
            type="text"
            aria-label="局部改写要求"
            placeholder={selectedLength > 0 ? `针对已选 ${selectedLength} 字输入改写要求…` : "选中画布片段后输入改写要求…"}
            value={instruction}
            onChange={(e) => setInstruction(e.target.value)}
          />
          <button
            type="button"
            disabled={!instruction.trim()}
            onClick={() => {
              const prompt = buildSelectionRewritePrompt(doc, selection, instruction);
              onRequestRewrite(prompt, selection);
              setInstruction("");
            }}
          >
            局部改写
          </button>
        </div>
      )}
    </section>
  );
}
