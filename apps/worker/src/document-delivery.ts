import { assistantDraft, saveMessage } from "./turn-queries.ts";
import type { TurnHost } from "./turn-types.ts";
import type { AttachmentInfo } from "../../../packages/protocol/src/index.ts";

export async function deliverDocument(host: TurnHost, request: Request, upload: (body: unknown) => Promise<Response>) {
  const turn = request.headers.get("x-aster-turn-id");
  const daemon = request.headers.get("x-aster-daemon-id");
  const deny = () => Response.json({ error: "文件交付授权无效或轮次已结束" }, { status: 403 });
  if (!turn || !daemon || request.headers.get("x-aster-auth") !== "daemon") return deny();
  const body = await request.json() as Record<string, unknown>;
  if (!body || typeof body.requestId !== "string" || typeof body.name !== "string" ||
      !/^[^/\\:\x00-\x1f]{1,160}\.(pdf|docx|xlsx|pptx|txt|md)$/i.test(body.name)) return deny();
  const authorized = () => host.one(
    "SELECT t.thread_id FROM turns t JOIN tool_calls c ON t.id=c.turn_id WHERE t.id=? AND t.daemon_id=? AND t.status='running' AND c.id=? AND c.status='completed' AND c.tool IN ('document_create','document_edit','document_export','document_convert') AND c.response_json=?",
    turn, daemon, body.requestId, JSON.stringify({ authorized: true }),
  );
  const row = authorized();
  if (!row || !assistantDraft(host, turn)) return deny();
  const response = await upload({ name: body.name, base64: body.base64, mimeType: body.mimeType, threadId: row.thread_id });
  if (!response.ok) return response;
  const { attachment } = await response.json() as { attachment: AttachmentInfo };
  const draft = authorized() && assistantDraft(host, turn);
  if (!draft || draft.message.threadId !== row.thread_id || (draft.message.attachments?.length ?? 0) >= 8) {
    host.sql.exec("DELETE FROM attachments WHERE id=?", attachment.id);
    return deny();
  }
  if (typeof body.preview === "string") attachment.preview = body.preview.slice(0, 1200);
  host.sql.exec("UPDATE tool_calls SET response_json=? WHERE id=?", JSON.stringify({ attachmentId: attachment.id }), body.requestId);
  draft.message.attachments = [...(draft.message.attachments ?? []), attachment];
  saveMessage(host, draft.message);
  host.publish("message.upsert", { message: draft.message });
  return Response.json({ attachment }, { status: 201 });
}
