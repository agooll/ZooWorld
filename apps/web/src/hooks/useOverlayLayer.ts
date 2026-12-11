import { useEffect, useRef, type RefObject } from "react";

const FOCUSABLE_SELECTOR = [
  "a[href]",
  "button:not([disabled])",
  'input:not([disabled]):not([type="hidden"])',
  "select:not([disabled])",
  "textarea:not([disabled])",
  "summary",
  '[tabindex]:not([tabindex="-1"])',
].join(", ");

interface LayerRecord {
  id: symbol;
  priority: number;
  order: number;
  containerRef: RefObject<HTMLElement | null>;
  trapFocus: boolean;
  onEscapeRef: RefObject<() => void>;
}

const activeLayers: LayerRecord[] = [];
let layerOrderSeq = 0;
let listenerAttached = false;

function topLayer(): LayerRecord | undefined {
  let top: LayerRecord | undefined;
  for (const layer of activeLayers) {
    if (
      !top ||
      layer.priority > top.priority ||
      (layer.priority === top.priority && layer.order > top.order)
    ) {
      top = layer;
    }
  }
  return top;
}

function isElementFocusable(element: HTMLElement): boolean {
  if (element.hasAttribute("hidden") || element.closest("[hidden], [inert]")) return false;
  const style = window.getComputedStyle(element);
  if (style.display === "none" || style.visibility === "hidden") return false;
  return element.getClientRects().length > 0;
}

function getFocusableElements(container: HTMLElement): HTMLElement[] {
  return Array.from(container.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR)).filter(isElementFocusable);
}

function handleDocumentKeyDown(event: KeyboardEvent) {
  const top = topLayer();
  if (!top) return;

  if (event.key === "Escape") {
    if (event.isComposing) return;
    event.preventDefault();
    event.stopPropagation();
    top.onEscapeRef.current();
    return;
  }

  if (event.key === "Tab" && top.trapFocus) {
    const container = top.containerRef.current;
    if (!container) return;
    const focusable = getFocusableElements(container);
    if (focusable.length === 0) {
      event.preventDefault();
      if (!container.hasAttribute("tabindex")) container.tabIndex = -1;
      container.focus();
      return;
    }
    const first = focusable[0]!;
    const last = focusable[focusable.length - 1]!;
    const current = document.activeElement;
    const inside = current instanceof Node && container.contains(current);
    if (!inside) {
      event.preventDefault();
      (event.shiftKey ? last : first).focus();
      return;
    }
    if (event.shiftKey && current === first) {
      event.preventDefault();
      last.focus();
    } else if (!event.shiftKey && current === last) {
      event.preventDefault();
      first.focus();
    }
  }
}

function syncListener() {
  if (activeLayers.length > 0 && !listenerAttached) {
    document.addEventListener("keydown", handleDocumentKeyDown);
    listenerAttached = true;
  } else if (activeLayers.length === 0 && listenerAttached) {
    document.removeEventListener("keydown", handleDocumentKeyDown);
    listenerAttached = false;
  }
}

function focusIntoLayer(container: HTMLElement | null, preferred?: HTMLElement | null) {
  if (!container) return;
  if (preferred && container.contains(preferred) && isElementFocusable(preferred)) {
    preferred.focus();
    return;
  }
  const focusable = getFocusableElements(container);
  if (focusable.length > 0) {
    focusable[0]!.focus();
    return;
  }
  if (!container.hasAttribute("tabindex")) container.tabIndex = -1;
  container.focus();
}

function canRestoreTo(element: HTMLElement | null): element is HTMLElement {
  return Boolean(
    element &&
      element !== document.body &&
      element !== document.documentElement &&
      element.isConnected &&
      !element.closest("[inert], [hidden]") &&
      isElementFocusable(element),
  );
}

export interface OverlayLayerOptions {
  active: boolean;
  /** 数值越大越靠上层；不依赖组件或 document 监听器的挂载顺序。 */
  priority: number;
  containerRef: RefObject<HTMLElement | null>;
  initialFocusRef?: RefObject<HTMLElement | null>;
  trapFocus?: boolean;
  restoreFocus?: boolean;
  fallbackRestoreRef?: RefObject<HTMLElement | null>;
  fallbackRestoreSelector?: string;
  /** 多个候选回退点，按顺序取第一个可见且可聚焦的；用于触发点整组卸载或跨宽度隐藏。 */
  fallbackRestoreSelectors?: string[];
  onEscape: () => void;
}

export function useOverlayLayer({
  active,
  priority,
  containerRef,
  initialFocusRef,
  trapFocus = true,
  restoreFocus = true,
  fallbackRestoreRef,
  fallbackRestoreSelector,
  fallbackRestoreSelectors,
  onEscape,
}: OverlayLayerOptions) {
  const onEscapeRef = useRef(onEscape);
  onEscapeRef.current = onEscape;
  const initialFocusRefHolder = useRef(initialFocusRef);
  initialFocusRefHolder.current = initialFocusRef;
  const fallbackRestoreRefHolder = useRef(fallbackRestoreRef);
  fallbackRestoreRefHolder.current = fallbackRestoreRef;
  const fallbackSelectorsRef = useRef(fallbackRestoreSelectors);
  fallbackSelectorsRef.current = fallbackRestoreSelectors;

  useEffect(() => {
    if (!active) return;

    const previousFocus = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    const id = Symbol("overlay-layer");
    const record: LayerRecord = {
      id,
      priority,
      order: ++layerOrderSeq,
      containerRef,
      trapFocus,
      onEscapeRef,
    };
    activeLayers.push(record);
    syncListener();

    focusIntoLayer(containerRef.current, initialFocusRefHolder.current?.current ?? null);

    return () => {
      const index = activeLayers.findIndex((item) => item.id === id);
      if (index >= 0) activeLayers.splice(index, 1);
      syncListener();

      if (!restoreFocus) return;
      const container = containerRef.current;
      const currentActive = document.activeElement;
      const focusInsideOrBody =
        !currentActive ||
        currentActive === document.body ||
        (container !== null && container.contains(currentActive));
      if (!focusInsideOrBody) return;

      if (canRestoreTo(previousFocus)) {
        previousFocus.focus();
        return;
      }
      const fallbackByRef = fallbackRestoreRefHolder.current?.current ?? null;
      if (canRestoreTo(fallbackByRef)) {
        fallbackByRef.focus();
        return;
      }
      if (fallbackRestoreSelector) {
        const fallbackBySelector = document.querySelector<HTMLElement>(fallbackRestoreSelector);
        if (canRestoreTo(fallbackBySelector)) {
          fallbackBySelector.focus();
          return;
        }
      }
      for (const selector of fallbackSelectorsRef.current ?? []) {
        const candidate = document.querySelector<HTMLElement>(selector);
        if (canRestoreTo(candidate)) {
          candidate.focus();
          return;
        }
      }
    };
  }, [active, priority, containerRef, trapFocus, restoreFocus, fallbackRestoreSelector]);
}
