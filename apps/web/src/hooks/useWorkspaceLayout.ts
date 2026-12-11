import { useEffect, useState, type CSSProperties } from "react";

export type WorkspaceSide = "left" | "right";

const defaults = { left: 264, right: 370 };
const minimum = { left: 208, right: 300 };
const maximum = { left: 440, right: 620 };
const storageKey = "aster.workspace-pane-widths";
const clamp = (width: number, min: number, max: number) => Math.round(Math.max(min, Math.min(width, max)));

function readWidths() {
  try {
    const saved = JSON.parse(localStorage.getItem(storageKey) ?? "null");
    return {
      left: Number.isFinite(saved?.left) ? clamp(saved.left, minimum.left, maximum.left) : defaults.left,
      right: Number.isFinite(saved?.right) ? clamp(saved.right, minimum.right, maximum.right) : defaults.right,
    };
  } catch {
    return defaults;
  }
}

export function useWorkspaceLayout(contextOpen: boolean) {
  const [viewport, setViewport] = useState(() => window.innerWidth);
  const [preferred, setPreferred] = useState(readWidths);

  useEffect(() => {
    const measure = () => setViewport(window.innerWidth);
    window.addEventListener("resize", measure);
    return () => window.removeEventListener("resize", measure);
  }, []);

  useEffect(() => {
    const timer = window.setTimeout(() => {
      try {
        localStorage.setItem(storageKey, JSON.stringify(preferred));
      } catch {
        // Adjustments still work when local storage is unavailable.
      }
    }, 180);
    return () => window.clearTimeout(timer);
  }, [preferred]);

  const contextDocked = contextOpen && viewport > 1060;
  const sidebarDocked = viewport > 900;
  // Reserve the 64px robot rail, up to two 6px dividers and 440px for chat.
  const available = viewport - 64 - 440 - (contextDocked ? 12 : 6);
  const left = clamp(preferred.left, minimum.left, Math.min(maximum.left, available - (contextDocked ? minimum.right : 0)));
  const right = clamp(preferred.right, minimum.right, Math.min(maximum.right, available - left));
  const limits = {
    left: clamp(available - (contextDocked ? right : 0), minimum.left, maximum.left),
    right: clamp(available - left, minimum.right, maximum.right),
  };
  const style = { "--workspace-left": `${left}px`, "--workspace-right": `${right}px` } as CSSProperties;

  function resize(side: WorkspaceSide, width: number) {
    setWidth(side, clamp(width, minimum[side], limits[side]));
  }

  function setWidth(side: WorkspaceSide, next: number) {
    setPreferred((current) => current[side] === next ? current : { ...current, [side]: next });
  }

  return {
    style, sidebarDocked, contextDocked,
    left: { width: left, min: minimum.left, max: limits.left },
    right: { width: right, min: minimum.right, max: limits.right },
    resize,
    reset: (side: WorkspaceSide) => setWidth(side, defaults[side]),
  };
}
