import { join } from "node:path";

export const ISLAND_COLLAPSED = { width: 296, height: 50 };
export const ISLAND_EXPANDED = { width: 416, height: 312 };

const ISLAND_REFRESH_KINDS = new Set([
  "sync",
  "turn.status",
  "approval.upsert",
  "thread.upsert",
  "thread.deleted",
  "daemon.status",
  "routine.upsert",
  "attention.notify",
]);

export function parseSseEventKinds(rawChunk) {
  const kinds = [];
  const events = [];
  const blocks = String(rawChunk ?? "").split("\n\n");
  for (const block of blocks) {
    if (!block.trim()) continue;
    let eventName = "";
    const dataLines = [];
    for (const line of block.split(/\r?\n/)) {
      if (line.startsWith("event:")) eventName = line.slice(6).trim();
      else if (line.startsWith("data:")) dataLines.push(line.slice(5).trim());
    }
    if (dataLines.length > 0) {
      try {
        const parsed = JSON.parse(dataLines.join("\n"));
        const kind = parsed?.kind || eventName;
        if (kind) kinds.push(kind);
        events.push({ kind, payload: parsed });
        continue;
      } catch {
        // ignore non-JSON SSE payload
      }
    }
    if (eventName) {
      kinds.push(eventName);
      events.push({ kind: eventName, payload: null });
    }
  }
  return { kinds, events };
}

const MIME_BY_EXT = {
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  webp: "image/webp",
  gif: "image/gif",
  txt: "text/plain",
  md: "text/markdown",
  markdown: "text/markdown",
  csv: "text/csv",
  json: "application/json",
  pdf: "application/pdf",
  docx: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  xlsx: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  pptx: "application/vnd.openxmlformats-officedocument.presentationml.presentation",
};

export function inferMimeFromFilename(name, fallback = "text/plain") {
  const ext = String(name ?? "").toLowerCase().split(".").pop() ?? "";
  return MIME_BY_EXT[ext] ?? fallback;
}

export function computeIslandBounds({ workArea, expanded, currentBounds }) {
  const size = expanded ? ISLAND_EXPANDED : ISLAND_COLLAPSED;
  const fallbackX = workArea.x + Math.round((workArea.width - size.width) / 2);
  const rawX = currentBounds
    ? Math.round(currentBounds.x + (currentBounds.width - size.width) / 2)
    : fallbackX;
  const rawY = currentBounds ? currentBounds.y : workArea.y + 12;
  const minX = workArea.x + 8;
  const maxX = Math.max(minX, workArea.x + workArea.width - size.width - 8);
  const minY = workArea.y + 8;
  const maxY = Math.max(minY, workArea.y + workArea.height - size.height - 8);
  return {
    x: Math.min(Math.max(rawX, minX), maxX),
    y: Math.min(Math.max(rawY, minY), maxY),
    width: size.width,
    height: size.height,
  };
}

export function summarizeBootstrapForIsland(bootstrap) {
  const daemonOnline = Boolean(bootstrap?.daemon?.online);
  const threads = Array.isArray(bootstrap?.threads) ? bootstrap.threads : [];
  const bots = Array.isArray(bootstrap?.bots) ? bootstrap.bots : [];
  const approvals = Array.isArray(bootstrap?.approvals) ? bootstrap.approvals : [];
  const routines = Array.isArray(bootstrap?.routines) ? bootstrap.routines : [];
  const botMap = new Map(bots.map((item) => [item.id, item.name]));
  const activeThreads = threads.filter((t) => Boolean(t?.activeTurnId));
  const pendingApprovalList = approvals.filter((a) => a?.status === "pending");
  const pendingApprovals = pendingApprovalList.length;
  const firstPending = pendingApprovalList[0];
  const primaryActive = activeThreads[0] ?? threads[0];
  const nextDueAt = routines
    .filter((r) => r?.enabled && r?.nextRunAt > 0)
    .reduce((min, r) => (min === 0 ? r.nextRunAt : Math.min(min, r.nextRunAt)), 0);
  return {
    daemonOnline,
    activeCount: activeThreads.length,
    activeThreadId: activeThreads[0]?.id ?? "",
    activeTurnId: activeThreads[0]?.activeTurnId ?? "",
    activeTitle: primaryActive?.title || "Zoo World 就绪",
    activeBotName: primaryActive?.botId ? (botMap.get(primaryActive.botId) ?? "Zoo World") : "Zoo World",
    pendingApprovals,
    ...(firstPending
      ? {
          firstPendingApproval: {
            id: firstPending.id,
            threadId: firstPending.threadId,
            tool: firstPending.tool,
            summary: firstPending.summary || firstPending.tool || "需要审批",
            version: firstPending.version ?? 0,
          },
        }
      : { firstPendingApproval: null }),
    nextDueAt,
    defaultThreadId: primaryActive?.id ?? "",
    threads: threads
      .filter((t) => t && !t.archivedAt)
      .slice(0, 12)
      .map((t) => ({ id: t.id, title: t.title || "新对话", kind: t.kind || "direct", activeTurnId: t.activeTurnId || "" })),
  };
}

export function createLiveIslandController({ BrowserWindow, screen, here, icon, onOpenMain, onBootstrapSummary, onAttentionNotify, log }) {
  let islandWin = null;
  let expanded = false;
  let workerOrigin = null;
  let sessionCookie = null;
  let sseAbort = null;
  let refreshTimer = null;
  let lastState = {
    daemonOnline: false,
    activeCount: 0,
    activeThreadId: "",
    activeTurnId: "",
    activeTitle: "Zoo World 等待连接",
    activeBotName: "Zoo World",
    pendingApprovals: 0,
    firstPendingApproval: null,
    nextDueAt: 0,
    defaultThreadId: "",
    threads: [],
    expanded: false,
    visible: false,
  };

  function emitState() {
    lastState = { ...lastState, expanded, visible: Boolean(islandWin && !islandWin.isDestroyed() && islandWin.isVisible()) };
    if (islandWin && !islandWin.isDestroyed()) {
      islandWin.webContents.send("aster:island:state", lastState);
    }
  }

  async function refreshFromWorker() {
    if (!workerOrigin || !sessionCookie) return;
    try {
      const response = await fetch(`${workerOrigin}/api/bootstrap`, {
        headers: { cookie: `aster_session=${sessionCookie}` },
        signal: AbortSignal.timeout(6_000),
      });
      if (!response.ok) return;
      const bootstrap = await response.json();
      const summary = summarizeBootstrapForIsland(bootstrap);
      lastState = { ...lastState, ...summary };
      onBootstrapSummary?.(summary);
      emitState();
    } catch {
      // 忽略瞬时轮询错误
    }
  }

  function scheduleRefresh() {
    if (refreshTimer) return;
    refreshTimer = setTimeout(() => {
      refreshTimer = null;
      void refreshFromWorker();
    }, 500);
  }

  async function runSseLoop(signal) {
    while (!signal.aborted && workerOrigin && sessionCookie) {
      try {
        const res = await fetch(`${workerOrigin}/api/events`, {
          headers: { cookie: `aster_session=${sessionCookie}`, accept: "text/event-stream" },
          signal,
        });
        if (!res.ok || !res.body) break;
        const reader = res.body.getReader();
        const decoder = new TextDecoder();
        let buffer = "";
        while (!signal.aborted) {
          const { done, value } = await reader.read();
          if (done) break;
          buffer += decoder.decode(value, { stream: true });
          const splitAt = buffer.lastIndexOf("\n\n");
          if (splitAt >= 0) {
            const complete = buffer.slice(0, splitAt + 2);
            buffer = buffer.slice(splitAt + 2);
            const { kinds, events } = parseSseEventKinds(complete);
            for (const ev of events) {
              if (ev.kind === "attention.notify" && ev.payload) {
                onAttentionNotify?.(ev.payload);
              } else if (ev.kind === "approval.upsert" && ev.payload?.approval?.status === "pending") {
                const appItem = ev.payload.approval;
                onAttentionNotify?.({
                  key: `approval:${appItem.id}:${appItem.version ?? 0}`,
                  threadId: appItem.threadId,
                  title: "Zoo World 等待操作确认",
                  body: appItem.summary || appItem.tool || "有待审批操作",
                  level: "attention",
                });
              }
            }
            if (kinds.some((k) => ISLAND_REFRESH_KINDS.has(k))) {
              scheduleRefresh();
            }
          }
        }
      } catch {
        if (signal.aborted) break;
      }
      await new Promise((resolve) => setTimeout(resolve, 2500));
    }
  }

  function createWindow() {
    if (islandWin && !islandWin.isDestroyed()) return islandWin;
    const primary = screen.getPrimaryDisplay().workArea;
    const bounds = computeIslandBounds({ workArea: primary, expanded: false });
    islandWin = new BrowserWindow({
      ...bounds,
      frame: false,
      transparent: true,
      alwaysOnTop: true,
      skipTaskbar: true,
      resizable: false,
      maximizable: false,
      minimizable: false,
      hasShadow: false,
      show: false,
      ...(icon ? { icon } : {}),
      webPreferences: {
        preload: join(here, "island-preload.cjs"),
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: true,
        spellcheck: false,
      },
    });
    islandWin.setVisibleOnAllWorkspaces?.(true, { visibleOnFullScreen: true });
    islandWin.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
    islandWin.on("closed", () => {
      islandWin = null;
      expanded = false;
    });
    void islandWin.loadFile(join(here, "island.html")).then(() => emitState()).catch((error) => {
      log?.(`加载灵动悬浮窗失败：${error instanceof Error ? error.message : String(error)}`);
    });
    return islandWin;
  }

  function show() {
    const win = createWindow();
    if (!win.isVisible()) win.showInactive?.() ?? win.show();
    emitState();
    void refreshFromWorker();
  }

  function hide() {
    if (islandWin && !islandWin.isDestroyed()) {
      expanded = false;
      const bounds = islandWin.getBounds();
      const display = screen.getDisplayMatching(bounds)?.workArea ?? screen.getPrimaryDisplay().workArea;
      islandWin.setBounds(computeIslandBounds({ workArea: display, expanded: false, currentBounds: bounds }));
      islandWin.hide();
      emitState();
    }
  }

  function toggle() {
    if (islandWin && !islandWin.isDestroyed() && islandWin.isVisible()) {
      hide();
      return false;
    }
    show();
    return true;
  }

  function setExpanded(nextExpanded) {
    expanded = Boolean(nextExpanded);
    if (islandWin && !islandWin.isDestroyed()) {
      const currentBounds = islandWin.getBounds();
      const display = screen.getDisplayMatching(currentBounds)?.workArea ?? screen.getPrimaryDisplay().workArea;
      islandWin.setBounds(computeIslandBounds({ workArea: display, expanded, currentBounds }));
      if (expanded) islandWin.focus();
      emitState();
    }
  }

  function bindWorker({ origin, cookie }) {
    stopStream();
    workerOrigin = origin;
    sessionCookie = cookie;
    sseAbort = new AbortController();
    void refreshFromWorker();
    void runSseLoop(sseAbort.signal);
  }

  function stopStream() {
    if (refreshTimer) { clearTimeout(refreshTimer); refreshTimer = null; }
    if (sseAbort) { sseAbort.abort(); sseAbort = null; }
    workerOrigin = null;
    sessionCookie = null;
  }

  async function sendPrompt({ threadId, text, files = [] }) {
    if (!workerOrigin || !sessionCookie) throw new Error("本地服务尚未就绪");
    const targetThread = String(threadId || lastState.defaultThreadId || "").trim();
    if (!targetThread) throw new Error("请先创建一个对话后再从悬浮窗发送");
    const attachments = [];
    for (const file of Array.isArray(files) ? files.slice(0, 5) : []) {
      if (!file || typeof file.base64 !== "string" || !file.name) continue;
      const uploadRes = await fetch(`${workerOrigin}/api/attachments/upload`, {
        method: "POST",
        headers: { "content-type": "application/json", cookie: `aster_session=${sessionCookie}` },
        body: JSON.stringify({
          name: String(file.name).slice(0, 180),
          mimeType: file.mimeType || inferMimeFromFilename(file.name),
          base64: file.base64,
          threadId: targetThread,
        }),
      });
      if (!uploadRes.ok) {
        const err = await uploadRes.json().catch(() => ({}));
        throw new Error(err?.error || `上传文件 ${file.name} 失败`);
      }
      const uploaded = await uploadRes.json();
      if (uploaded?.attachment?.id) attachments.push(uploaded.attachment);
    }
    const bodyText = String(text ?? "").trim() || (attachments.length > 0 ? "请读取并处理我拖入的文件。" : "");
    if (!bodyText) throw new Error("请输入指令或拖入文件");
    const msgRes = await fetch(`${workerOrigin}/api/threads/${encodeURIComponent(targetThread)}/messages`, {
      method: "POST",
      headers: { "content-type": "application/json", cookie: `aster_session=${sessionCookie}` },
      body: JSON.stringify({ text: bodyText, mode: "execute", attachments }),
    });
    if (!msgRes.ok) {
      const err = await msgRes.json().catch(() => ({}));
      throw new Error(err?.error || `发送失败（HTTP ${msgRes.status}）`);
    }
    setExpanded(false);
    void refreshFromWorker();
    return { ok: true, threadId: targetThread };
  }

  async function decideApproval({ approvalId, decision, version }) {
    if (!workerOrigin || !sessionCookie) throw new Error("服务尚未就绪");
    if (!approvalId || !["allow", "always", "deny"].includes(decision)) throw new Error("无效审批参数");
    const res = await fetch(`${workerOrigin}/api/approvals/${encodeURIComponent(approvalId)}`, {
      method: "POST",
      headers: { "content-type": "application/json", cookie: `aster_session=${sessionCookie}` },
      body: JSON.stringify({ decision, expectedVersion: Number(version ?? 0) }),
    });
    if (!res.ok) {
      const err = await res.json().catch(() => ({}));
      throw new Error(err?.error || `审批提交失败（HTTP ${res.status}）`);
    }
    void refreshFromWorker();
    return { ok: true };
  }

  async function interruptTurn({ threadId } = {}) {
    if (!workerOrigin || !sessionCookie) throw new Error("服务尚未就绪");
    const targetThread = String(threadId || lastState.activeThreadId || lastState.defaultThreadId || "").trim();
    if (!targetThread) throw new Error("当前没有可停止的会话");
    const res = await fetch(`${workerOrigin}/api/threads/${encodeURIComponent(targetThread)}/interrupt`, {
      method: "POST",
      headers: { "content-type": "application/json", cookie: `aster_session=${sessionCookie}` },
      body: JSON.stringify({}),
    });
    if (!res.ok) {
      const err = await res.json().catch(() => ({}));
      throw new Error(err?.error || `停止失败（HTTP ${res.status}）`);
    }
    void refreshFromWorker();
    return { ok: true };
  }

  function dispose() {
    stopStream();
    if (islandWin && !islandWin.isDestroyed()) islandWin.destroy();
    islandWin = null;
  }

  return {
    getState: () => ({ ...lastState, expanded, visible: Boolean(islandWin && !islandWin.isDestroyed() && islandWin.isVisible()) }),
    isIslandSender: (webContents) => Boolean(islandWin && !islandWin.isDestroyed() && webContents === islandWin.webContents),
    show,
    hide,
    toggle,
    setExpanded,
    bindWorker,
    stopStream,
    sendPrompt,
    decideApproval,
    interruptTurn,
    openMain: () => onOpenMain?.(),
    dispose,
  };
}
