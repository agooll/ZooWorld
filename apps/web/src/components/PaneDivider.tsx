import { useEffect, useRef } from "react";
import type { WorkspaceSide } from "../hooks/useWorkspaceLayout";

export function PaneDivider({ side, width, min, max, onResize, onReset }: {
  side: WorkspaceSide;
  width: number;
  min: number;
  max: number;
  onResize: (width: number) => void;
  onReset: () => void;
}) {
  const drag = useRef<{ pointer: number; x: number; width: number } | null>(null);
  const frame = useRef<number | null>(null);
  const latest = useRef<number | null>(null);
  function flushResize() {
    if (frame.current !== null) cancelAnimationFrame(frame.current);
    frame.current = null;
    if (latest.current !== null) onResize(latest.current);
    latest.current = null;
  }
  useEffect(() => () => {
    if (frame.current !== null) cancelAnimationFrame(frame.current);
  }, []);
  const direction = side === "left" ? 1 : -1;
  const label = side === "left" ? "调整会话栏宽度" : "调整上下文面板宽度";

  return (
    <div
      className="pane-divider"
      role="separator"
      tabIndex={0}
      aria-orientation="vertical"
      aria-label={label}
      aria-controls={side === "left" ? "aster-sidebar" : "context-panel"}
      aria-valuemin={min}
      aria-valuemax={max}
      aria-valuenow={width}
      aria-valuetext={`${width} 像素`}
      title={`${label}。拖动或使用方向键，双击恢复默认。`}
      onPointerDown={(event) => {
        if (event.button !== 0 || !event.isPrimary) return;
        event.preventDefault();
        event.currentTarget.focus({ preventScroll: true });
        event.currentTarget.setPointerCapture(event.pointerId);
        drag.current = { pointer: event.pointerId, x: event.clientX, width };
      }}
      onPointerMove={(event) => {
        const start = drag.current;
        if (start?.pointer !== event.pointerId) return;
        latest.current = start.width + direction * (event.clientX - start.x);
        if (frame.current === null) frame.current = requestAnimationFrame(flushResize);
      }}
      onLostPointerCapture={() => { flushResize(); drag.current = null; }}
      onDoubleClick={onReset}
      onKeyDown={(event) => {
        if (event.key === "Enter") {
          event.preventDefault();
          onReset();
          return;
        }
        const step = event.shiftKey ? 40 : 10;
        const widths: Record<string, number> = {
          ArrowLeft: width - direction * step, ArrowRight: width + direction * step,
          Home: min, End: max,
        };
        const next = widths[event.key];
        if (typeof next !== "number") return;
        event.preventDefault();
        onResize(next);
      }}
    />
  );
}
