import type { ServerEvent } from "../shared/types";

type Delta = Extract<ServerEvent, { kind: "message.delta" }>;

export function eventBatch(deliver: (event: ServerEvent) => void) {
  let pending: Delta | undefined;
  let frame: number | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  function clear() {
    if (frame !== undefined) cancelAnimationFrame(frame);
    clearTimeout(timer);
    frame = timer = undefined;
    pending = undefined;
  }
  function flush() {
    if (!pending) return;
    const event = pending;
    clear();
    deliver(event);
  }
  function push(event: ServerEvent) {
    if (event.kind !== "message.delta") {
      flush();
      deliver(event);
      return;
    }
    if (pending && pending.threadId === event.threadId && pending.messageId === event.messageId
        && pending.field === event.field) {
      pending.delta += event.delta;
      pending.cursor = event.cursor;
      return;
    }
    flush();
    pending = { ...event };
    frame = requestAnimationFrame(flush);
    timer = setTimeout(flush, 50); // Background windows may suspend animation frames.
  }
  return { push, flush, clear };
}
