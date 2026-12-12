import { eventBatch } from "./eventBatch";
import { useEffect, useRef } from "react";
import type { ServerEvent } from "../shared/types";

export function useEventStream(onEvent: (event: ServerEvent) => void, threadId: string | null, enabled: boolean) {
  const handlerRef = useRef(onEvent);

  useEffect(() => {
    if (!enabled) return;
    handlerRef.current = onEvent;
  }, [onEvent, enabled]);

  useEffect(() => {
    const batch = eventBatch((event) => handlerRef.current(event));
    let cursor = "";
    let source: EventSource | null = null;
    let reconnectTimer: ReturnType<typeof setTimeout> | undefined;
    let stopped = false;

    const connect = () => {
      if (stopped) return;
      reconnectTimer = undefined;
      source = new EventSource(`/api/events?page=1&since=${encodeURIComponent(cursor)}&thread=${encodeURIComponent(threadId ?? "")}`);

      source.onmessage = (event) => {
        if (event.lastEventId) cursor = event.lastEventId;

        try {
          const data = JSON.parse(event.data) as ServerEvent;
          if (data.kind !== "hello" && data.kind !== "ping" && data.cursor) cursor = data.cursor;
          batch.push(data);
        } catch (error) {
          console.warn("Zoo World 收到了无法解析的事件", error);
        }
      };

      source.onerror = () => {
        batch.flush();
        source?.close();
        source = null;
        if (!stopped && reconnectTimer === undefined) {
          reconnectTimer = setTimeout(connect, 1000);
        }
      };
    };

    connect();

    return () => {
      stopped = true;
      batch.clear();
      source?.close();
      if (reconnectTimer !== undefined) clearTimeout(reconnectTimer);
    };
  }, [threadId, enabled]);
}
