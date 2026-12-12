import { useCallback, useLayoutEffect, useMemo, useRef, useState, type RefObject } from "react";
import { flushSync } from "react-dom";
import type { MessageInfo } from "../shared/types";

export function rowOffsets(ids: string[], heights: Map<string, number>) {
  const offsets = [0];
  for (const id of ids) offsets.push(offsets[offsets.length - 1]! + (heights.get(id) ?? 140));
  return offsets;
}

export function visibleRange(offsets: number[], top: number, height: number) {
  const count = offsets.length - 1;
  function at(y: number) {
    let low = 0, high = count;
    while (low < high) {
      const mid = (low + high) >>> 1;
      if (offsets[mid + 1]! <= y) low = mid + 1;
      else high = mid;
    }
    return low;
  }
  const margin = Math.max(500, height);
  return { start: Math.max(0, at(top - margin) - 1), end: Math.min(count, at(top + height + margin) + 2) };
}

export function useVirtualMessages(messages: MessageInfo[], thread: string,
  viewport: RefObject<HTMLDivElement | null>, follow: RefObject<boolean>) {
  const list = useRef<HTMLDivElement>(null);
  const heights = useMemo(() => new Map<string, number>(), [thread]);
  const [revision, refresh] = useState(0);
  const [position, setPosition] = useState({ top: 0, height: 800, following: true });
  const ids = useMemo(() => messages.map(m => m.id), [messages]);
  const offsets = useMemo(() => rowOffsets(ids, heights), [ids, heights, revision]);
  const total = offsets[ids.length]!;
  const top = follow.current ? Math.max(0, total - position.height) : position.top;
  const { start, end } = visibleRange(offsets, top, position.height);
  const pending = useRef<number | null>(null);
  const previous = useRef<{ ids: string[]; offsets: number[]; thread: string } | null>(null);

  const measurePosition = useCallback(() => {
    const el = viewport.current;
    if (!el || !list.current) return;
    const top = el.getBoundingClientRect().top - list.current.getBoundingClientRect().top;
    const height = el.clientHeight || 800;
    const following = follow.current;
    setPosition(old => old.top === top && old.height === height && old.following === following ? old : { top, height, following });
  }, [viewport, follow]);
  const schedule = useCallback(() => {
    if (pending.current !== null) return;
    pending.current = requestAnimationFrame(() => { pending.current = null; measurePosition(); });
  }, [measurePosition]);
  useLayoutEffect(() => {
    const el = viewport.current;
    if (!el) return;
    const ro = typeof ResizeObserver !== "undefined" ? new ResizeObserver(schedule) : undefined;
    ro?.observe(el);
    schedule();
    return () => {
      ro?.disconnect();
      if (pending.current !== null) cancelAnimationFrame(pending.current);
      pending.current = null;
    };
  }, [schedule, viewport, thread]);

  // Preserve the row at the top when prepending a page or correcting estimates.
  useLayoutEffect(() => {
    const old = previous.current;
    previous.current = { ids, offsets, thread };
    const el = viewport.current;
    if (!el || !list.current || follow.current || !old || old.thread !== thread) return;
    const index = old.offsets.findIndex((value, i) => i < old.ids.length && value <= position.top && old.offsets[i + 1]! > position.top);
    const anchor = old.ids[Math.max(0, index)];
    if (!anchor) return;
    const next = ids.indexOf(anchor);
    if (next < 0) return;
    const diff = offsets[next]! - old.offsets[Math.max(0, index)]!;
    if (diff) {
      el.scrollTop += diff;
      measurePosition();
    }
  }, [ids, offsets, thread, viewport, follow, measurePosition, position.top]);

  const renderedIds = JSON.stringify(ids.slice(start, end));
  useLayoutEffect(() => {
    const root = list.current;
    if (!root || typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(entries => {
      let changed = false;
      for (const entry of entries) {
        const id = (entry.target as HTMLElement).dataset.row;
        const height = entry.borderBoxSize?.[0]?.blockSize ?? entry.target.getBoundingClientRect().height;
        if (id && height > 0 && heights.get(id) !== height) {
          heights.set(id, height);
          changed = true;
        }
      }
      if (changed) refresh(n => n + 1);
    });
    root.querySelectorAll("[data-row]").forEach(row => observer.observe(row));
    return () => observer.disconnect();
  }, [heights, renderedIds, thread]);

  function mount(id: string) {
    const index = ids.indexOf(id);
    const root = list.current, el = viewport.current;
    if (!root || !el || index < 0) return;
    follow.current = false;
    const target = offsets[index]! - el.clientHeight / 3;
    el.scrollTop += target + root.getBoundingClientRect().top - el.getBoundingClientRect().top;
    flushSync(measurePosition);
  }
  return { list, start, end, before: offsets[start]!, after: total - offsets[end]!, schedule, mount };
}
