import assert from "node:assert/strict";
import test from "node:test";
import { dispatchHttpRequest } from "../src/http-router.ts";
import { validateWorkspaceDirectory } from "../src/workspace-extras.ts";
import { dispatchDaemonWebSocketMessage } from "../src/ws-dispatcher.ts";

test("群目录只在当前执行端确认后落库，失败时保留原目录", async () => {
  let cwd = "existing";
  let daemonOnline = true;
  let queued = false;
  let request;
  let updates = 0;
  const daemon = { daemon_id: "desktop", connection_epoch: 8 };
  const waits = new Map();
  const host = {
    primaryDaemonId: () => "desktop",
    onlineDaemonRows: () => daemonOnline ? [daemon] : [],
    daemonSupports: (capability, id) => capability === "workspace.validate.v1" && id === "desktop",
    sendToDaemon: (message, target) => {
      assert.deepEqual(target, { daemonId: "desktop", connectionEpoch: 8 });
      request = message;
      return true;
    },
  };
  const ctx = {
    thread: () => ({ id: "topic", kind: "room", roomId: "room", updatedAt: 123, cwd }),
    hasQueuedTurns: () => queued,
    validateRoomWorkspace: (path) => validateWorkspaceDirectory(host, waits, path),
    sql: { exec: (sql, _now, directory) => {
      assert.match(sql, /cwd = \?/);
      assert.match(sql, /acp_session_id = NULL/);
      cwd = directory;
      updates++;
    } },
    publish: () => {},
    rooms: () => [],
  };
  const socketContext = {
    socketAttachment: (socket) => socket,
    daemonRow: (id) => ({ connection_epoch: id === "desktop" ? 8 : 10 }),
    touchDaemon: () => {},
    workspaceDirectoryWaits: waits,
  };
  const reply = (result, binding = { daemonId: "desktop", connectionEpoch: 8 }) =>
    dispatchDaemonWebSocketMessage(socketContext, binding, JSON.stringify({
      type: "workspace.validate.response", requestId: request.requestId, ...result,
    }));
  const patch = async (path) => {
    request = undefined;
    const response = dispatchHttpRequest(ctx, new Request("https://zoo.test/api/threads/topic", {
      method: "PATCH", body: JSON.stringify({ cwd: path }),
    }));
    await new Promise((resolve) => setImmediate(resolve));
    return { response };
  };

  const rejected = await patch("D:/other-project");
  assert.equal(request.cwd, "D:/other-project");
  reply({ ok: true }, { daemonId: "other", connectionEpoch: 10 });
  reply({ ok: true }, { daemonId: "desktop", connectionEpoch: 7 });
  assert.equal(waits.size, 1);
  reply({ ok: false, code: "WORKSPACE_ESCAPE", error: "请选择授权范围内的目录。" });
  const error = await rejected.response;
  assert.equal(error.status, 400);
  assert.equal((await error.json()).code, "WORKSPACE_ESCAPE");
  assert.equal(cwd, "existing");
  assert.equal(updates, 0);

  const changedWhileWaiting = await patch("project");
  queued = true;
  reply({ ok: true });
  assert.equal((await changedWhileWaiting.response).status, 409);
  assert.equal(updates, 0);
  queued = false;

  const accepted = await patch("project");
  reply({ ok: true });
  assert.equal((await accepted.response).status, 200);
  assert.equal(cwd, "project");
  assert.equal(updates, 1);

  daemonOnline = false;
  const offline = await patch("different");
  assert.equal((await offline.response).status, 503);
  assert.equal(request, undefined);
  assert.equal(cwd, "project");
  const reset = await patch(null);
  assert.equal((await reset.response).status, 200);
  assert.equal(cwd, null);
  assert.equal(waits.size, 0);
});
