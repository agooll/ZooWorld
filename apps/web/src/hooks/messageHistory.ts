import type { MessageInfo } from "../shared/types";

export type HistoryCursor = { time: number; id: string };
type Page = { messages: MessageInfo[]; older?: HistoryCursor };

export function mergePage(older: MessageInfo[], current: MessageInfo[]) {
  const ids = new Set(current.map(item => item.id));
  const rows = older.filter(item => !ids.has(item.id));
  if (!rows.length) return current;
  if (!current.length || rows[rows.length - 1]!.createdAt < current[0]!.createdAt) return [...rows, ...current];
  return [...rows, ...current].sort((a, b) => a.createdAt - b.createdAt || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
}

// One cursor per selection. A late response must never prepend into another thread.
export function createHistory(fetchPage: (id: string, cursor: HistoryCursor) => Promise<Page>,
  append: (page: MessageInfo[]) => void, failure: (error: unknown) => void) {
  let thread = "";
  let cursor: HistoryCursor | undefined;
  let generation = 0;
  let pins: { id: string; text: string }[] = [];
  let status: "idle" | "ready" | "loading" | "error" = "idle";
  const listeners = new Set<() => void>();
  function update(next: typeof status) {
    status = next;
    listeners.forEach(fn => fn());
  }
  return {
    get: () => status,
    pins: () => pins,
    setPins(next: typeof pins) {
      pins = next;
      update(status);
    },
    subscribe(fn: () => void) {
      listeners.add(fn);
      return () => { listeners.delete(fn); };
    },
    reset(id: string, next?: HistoryCursor, summaries: typeof pins = []) {
      pins = summaries;
      generation++;
      thread = id;
      cursor = next;
      update(cursor ? "ready" : "idle");
    },
    async previous() {
      if (!cursor || status === "loading") return;
      const token = generation;
      const before = cursor;
      update("loading");
      try {
        const page = await fetchPage(thread, before);
        if (token !== generation) return;
        if (page.older && (page.older.time > before.time ||
            (page.older.time === before.time && page.older.id >= before.id))) throw new Error("Invalid history cursor");
        cursor = page.older;
        append(page.messages);
        update(cursor ? "ready" : "idle");
      } catch (error) {
        if (token !== generation) return;
        update("error");
        failure(error);
      }
    },
  };
}

export type MessageHistory = ReturnType<typeof createHistory>;
