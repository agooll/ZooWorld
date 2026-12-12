import type { ServerEvent } from "../../../packages/protocol/src/index.ts";
import { asNumber, asString, jsonResponse, type Row } from "./do-utils.ts";
import { exportStateSnapshot, importStateSnapshot } from "./sync-store.ts";

export type SseClient = {
  controller: ReadableStreamDefaultController<Uint8Array>;
  heartbeat: ReturnType<typeof setInterval>;
};

const encoder = new TextEncoder();

export function publishEventToSse(params: {
  sql: SqlStorage;
  metaSet: (key: string, value: unknown) => void;
  sseClients: Map<number, SseClient>;
  getCursor: () => number;
  setCursor: (next: number) => void;
  kind: ServerEvent["kind"];
  payload: Record<string, unknown>;
  persist?: boolean;
}): void {
  const persist = params.persist !== false;
  let cursor = params.getCursor();
  if (persist) {
    cursor += 1;
    params.setCursor(cursor);
    params.metaSet("cursor", cursor);
    params.sql.exec(
      "INSERT INTO events(seq, kind, payload, created_at) VALUES (?, ?, ?, ?)",
      cursor,
      params.kind,
      JSON.stringify(params.payload),
      Date.now(),
    );
    if (cursor % 100 === 0) {
      params.sql.exec("DELETE FROM events WHERE seq < ?", Math.max(0, cursor - 2000));
    }
  }
  const frame = JSON.stringify({ kind: params.kind, cursor: String(cursor), ...params.payload });
  const bytes = encoder.encode(`${persist ? `id: ${cursor}\n` : ""}data: ${frame}\n\n`);
  for (const [id, client] of params.sseClients) {
    try {
      client.controller.enqueue(bytes);
    } catch {
      clearInterval(client.heartbeat);
      params.sseClients.delete(id);
    }
  }
}

export function createSseStreamResponse(params: {
  request: Request;
  sseClients: Map<number, SseClient>;
  allocateClientId: () => number;
  getCursor: () => number;
  one: <T extends Row>(q: string, ...b: unknown[]) => T | undefined;
  query: <T extends Row>(q: string, ...b: unknown[]) => T[];
  flushAllDrafts: () => void;
  buildBootstrap: (threadId?: string, paged?: boolean) => unknown;
}): Response {
  const url = new URL(params.request.url);
  const since = Number(params.request.headers.get("last-event-id") || url.searchParams.get("since") || 0) || 0;
  let clientId = 0;
  const stream = new ReadableStream<Uint8Array>({
    start: (controller) => {
      clientId = params.allocateClientId();
      const write = (id: number | undefined, value: unknown) => {
        controller.enqueue(encoder.encode(`${id === undefined ? "" : `id: ${id}\n`}data: ${JSON.stringify(value)}\n\n`));
      };
      write(undefined, { kind: "hello", cursor: String(since) });
      const oldest = params.one<Row>("SELECT MIN(seq) AS seq FROM events");
      const cursor = params.getCursor();
      const reset = since === 0 || since > cursor || since < asNumber(oldest?.seq) - 1;
      const replay = reset ? [] : params.query<Row>("SELECT * FROM events WHERE seq > ? ORDER BY seq", since);
      for (const row of replay) {
        const payload = JSON.parse(asString(row.payload, "{}")) as Record<string, unknown>;
        write(asNumber(row.seq), { kind: row.kind, cursor: String(row.seq), ...payload });
      }
      params.flushAllDrafts();
      write(params.getCursor(), {
        kind: "sync",
        cursor: String(params.getCursor()),
        bootstrap: params.buildBootstrap(url.searchParams.get("thread") ?? undefined, url.searchParams.get("page") === "1"),
      });
      const heartbeat = setInterval(() => {
        try {
          write(undefined, { kind: "ping", cursor: String(params.getCursor()) });
        } catch {
          clearInterval(heartbeat);
          params.sseClients.delete(clientId);
        }
      }, 20_000);
      params.sseClients.set(clientId, { controller, heartbeat });
    },
    cancel: () => {
      const client = params.sseClients.get(clientId);
      if (client) clearInterval(client.heartbeat);
      params.sseClients.delete(clientId);
    },
  });
  return new Response(stream, {
    headers: {
      "content-type": "text/event-stream; charset=utf-8",
      "cache-control": "no-cache, no-transform",
      connection: "keep-alive",
    },
  });
}

export function buildSnapshotExportResponse(host: {
  sql: SqlStorage;
  one: <T extends Row>(q: string, ...b: unknown[]) => T | undefined;
  query: <T extends Row>(q: string, ...b: unknown[]) => T[];
  runTx: <T>(fn: () => T) => T;
  workerInstanceId: () => string;
}): Response {
  return jsonResponse(exportStateSnapshot(host));
}

export async function handleSnapshotImportResponse(
  host: {
    sql: SqlStorage;
    one: <T extends Row>(q: string, ...b: unknown[]) => T | undefined;
    query: <T extends Row>(q: string, ...b: unknown[]) => T[];
    runTx: <T>(fn: () => T) => T;
    workerInstanceId: () => string;
  },
  request: Request,
): Promise<Response> {
  const text = await request.text();
  if (text.length > 5 * 1024 * 1024) {
    return jsonResponse({ error: "状态快照文件过大（最大 5 MB）" }, 413);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return jsonResponse({ error: "状态快照不是合法 JSON" }, 400);
  }
  try {
    return jsonResponse(importStateSnapshot(host, parsed));
  } catch (error) {
    return jsonResponse({ error: error instanceof Error ? error.message : String(error) }, 400);
  }
}
