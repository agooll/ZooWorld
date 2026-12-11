import type {
  BotInfo,
  CloudToDaemon,
  DaemonToCloud,
  ExternalSessionSummary,
  MessageInfo,
  ModelOption,
  ServerEvent,
  ThreadInfo,
  TurnInfo,
  TurnMode,
  WorkspaceChangeFile,
  WorkspaceCheckItemResult,
  WorkspaceCommitSummary,
} from "../../../packages/protocol/src/index.ts";
import { parseExportArchiveBytes } from "./archive-import.ts";
import { asNumber, asString, jsonResponse, type Row } from "./do-utils.ts";
import { recordExternalImport } from "./pinned-apps.ts";
import { storedChatWorkspace } from "./chat-workspace.ts";

export type WorkspaceDirectoryWait = {
  daemonId: string;
  connectionEpoch: number;
  timer: ReturnType<typeof setTimeout>;
  resolve: (result: Extract<DaemonToCloud, { type: "workspace.validate.response" }>) => void;
};

export function validateWorkspaceDirectory(
  host: Pick<WorkspaceExtrasHost, "onlineDaemonRows" | "primaryDaemonId" | "sendToDaemon"> & {
    daemonSupports(capability: string, daemonId: string): boolean;
  },
  waits: Map<string, WorkspaceDirectoryWait>,
  cwd: string,
  roomId?: string,
): Promise<Response | undefined> {
  const daemonId = host.primaryDaemonId();
  const daemon = host.onlineDaemonRows().find((row) => row.daemon_id === daemonId);
  if (!daemonId || !daemon || typeof daemon.connection_epoch !== "number") {
    return Promise.resolve(jsonResponse({ error: "执行端离线。连接后即可验证并应用群文件夹。", code: "DAEMON_OFFLINE" }, 503));
  }
  if (!host.daemonSupports("workspace.validate.v1", daemonId)) {
    return Promise.resolve(jsonResponse({ error: "请更新执行端，再验证并应用群文件夹。", code: "WORKSPACE_VALIDATION_UNSUPPORTED" }, 503));
  }
  const connectionEpoch = daemon.connection_epoch;
  const requestId = crypto.randomUUID();
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      waits.delete(requestId);
      resolve(jsonResponse({ error: "执行端未能及时验证目录，请重试。", code: "WORKSPACE_VALIDATION_TIMEOUT" }, 504));
    }, 5_000);
    waits.set(requestId, {
      daemonId, connectionEpoch, timer,
      resolve: (result) => resolve(result.ok ? undefined : jsonResponse({ error: result.error, code: result.code }, 400)),
    });
    if (!host.sendToDaemon({ type: "workspace.validate.request", requestId, cwd, ...(roomId ? { roomId } : {}) }, { daemonId, connectionEpoch })) {
      clearTimeout(timer);
      waits.delete(requestId);
      resolve(jsonResponse({ error: "执行端已断开，暂时无法验证群文件夹。", code: "DAEMON_OFFLINE" }, 503));
    }
  });
}

export interface WorkspaceExtrasHost {
  sql: SqlStorage;
  query<T extends Row>(sql: string, ...args: unknown[]): T[];
  one<T extends Row>(sql: string, ...args: unknown[]): T | undefined;
  publish(kind: ServerEvent["kind"], payload: Record<string, unknown>, persist?: boolean): void;
  metaGet(key: string): unknown;
  metaSet(key: string, value: unknown): void;
  thread(id: string): ThreadInfo | undefined;
  createThread(
    botId?: string,
    options?: { title?: string; kind?: "direct" | "room" | "lane"; parentThreadId?: string; cwd?: string; model?: string },
  ): ThreadInfo | undefined;
  botById(botId: string): BotInfo | undefined;
  allBots(): BotInfo[];
  availableModels(): ModelOption[];
  turn(id: string): TurnInfo | undefined;
  turns(threadId: string): TurnInfo[];
  startTurn(
    threadId: string,
    text: string,
    options?: { mode?: TurnMode; readonly?: boolean; cwd?: string; newSession?: boolean },
  ): Response;
  onlineDaemonRows(): Row[];
  primaryDaemonId(): string | undefined;
  sendToDaemon(message: CloudToDaemon, target?: { daemonId?: string; connectionEpoch?: number }): boolean;
  workspaceDiffWaits: Map<string, {
    resolve: (value: { cwd: string; isGitRepo: boolean; files: WorkspaceChangeFile[]; commits?: WorkspaceCommitSummary[]; error?: string }) => void;
    timer: ReturnType<typeof setTimeout>;
  }>;
  workspaceCommitWaits: Map<string, {
    resolve: (value: { ok: boolean; hash?: string; summary?: string; error?: string }) => void;
    timer: ReturnType<typeof setTimeout>;
  }>;
  workspaceChecksWaits: Map<string, {
    resolve: (value: { cwd: string; ok: boolean; passed: boolean; results: WorkspaceCheckItemResult[]; error?: string }) => void;
    timer: ReturnType<typeof setTimeout>;
  }>;
  externalSessionsWaits: Map<string, {
    resolve: (value: { sessions: ExternalSessionSummary[]; error?: string }) => void;
    timer: ReturnType<typeof setTimeout>;
  }>;
  externalSessionReadWaits: Map<string, {
    resolve: (value: { ok: boolean; title?: string; source?: string; cwd?: string; messages?: Array<{ role: "user" | "assistant"; text: string; createdAt?: number }>; error?: string }) => void;
    timer: ReturnType<typeof setTimeout>;
  }>;
}

function resolvePrimaryDaemonBinding(host: WorkspaceExtrasHost): { daemonId: string; connectionEpoch: number } | undefined {
  const rows = host.onlineDaemonRows();
  const daemon = rows.find((row) => asString(row.daemon_id) === host.primaryDaemonId()) ?? rows[0];
  const daemonId = daemon ? asString(daemon.daemon_id) : "";
  const connectionEpoch = daemon ? asNumber(daemon.connection_epoch) : 0;
  return daemonId && connectionEpoch ? { daemonId, connectionEpoch } : undefined;
}

function awaitDaemonRpc<T>(
  host: WorkspaceExtrasHost,
  waitMap: Map<string, { resolve: (value: T) => void; timer: ReturnType<typeof setTimeout> }>,
  buildRequest: (requestId: string) => CloudToDaemon,
  timeoutMs: number,
  timeoutValue: T,
): Promise<{ sent: true; value: T } | { sent: false; code: "DAEMON_OFFLINE" | "SEND_FAILED" }> {
  const target = resolvePrimaryDaemonBinding(host);
  if (!target) return Promise.resolve({ sent: false, code: "DAEMON_OFFLINE" });
  const requestId = crypto.randomUUID();
  const sent = host.sendToDaemon(buildRequest(requestId), target);
  if (!sent) return Promise.resolve({ sent: false, code: "SEND_FAILED" });
  return new Promise<{ sent: true; value: T }>((resolve) => {
    const timer = setTimeout(() => {
      waitMap.delete(requestId);
      resolve({ sent: true, value: timeoutValue });
    }, timeoutMs);
    waitMap.set(requestId, {
      resolve: (value) => resolve({ sent: true, value }),
      timer,
    });
  });
}

export async function commitThreadChanges(
  host: WorkspaceExtrasHost,
  threadId: string,
  body: unknown,
): Promise<Response> {
  const thread = host.thread(threadId);
  if (!thread) return jsonResponse({ error: "会话不存在" }, 404);
  const input = body && typeof body === "object" && !Array.isArray(body) ? (body as Record<string, unknown>) : {};
  const message = typeof input.message === "string" ? input.message.trim() : "";
  if (!message || message.length > 500) {
    return jsonResponse({ error: "请填写 1–500 字的提交说明（Commit message）", code: "INVALID_COMMIT_MESSAGE" }, 400);
  }
  const files = Array.isArray(input.files)
    ? input.files.filter((f): f is string => typeof f === "string" && Boolean(f.trim())).map((f) => f.trim()).slice(0, 200)
    : undefined;

  const rpc = await awaitDaemonRpc<{ ok: boolean; hash?: string; summary?: string; error?: string }>(
    host,
    host.workspaceCommitWaits,
    (requestId) => ({
      type: "workspace.commit.request",
      requestId,
      ...storedChatWorkspace(host, thread),
      ...(files && files.length > 0 ? { files } : {}),
      message,
    }),
    15_000,
    { ok: false, error: "Git 提交超时（15 秒）" },
  );
  if (!rpc.sent) {
    return jsonResponse({ error: "本地执行机离线或不可达，无法执行 Git 提交" }, 503);
  }
  return jsonResponse(rpc.value, rpc.value.ok ? 200 : 400);
}

export async function reviewThreadChanges(
  host: WorkspaceExtrasHost,
  threadId: string,
  body: unknown,
): Promise<Response> {
  const thread = host.thread(threadId);
  if (!thread) return jsonResponse({ error: "会话不存在" }, 404);
  const location = storedChatWorkspace(host, thread);
  const input = body && typeof body === "object" && !Array.isArray(body) ? (body as Record<string, unknown>) : {};
  const requestedBotId = typeof input.reviewerBotId === "string" ? input.reviewerBotId.trim() : "";
  const remember = input.remember === true;
  const currentBotId = thread.botId;

  const storedPref = typeof host.metaGet("preferredReviewerBotId") === "string"
    ? asString(host.metaGet("preferredReviewerBotId"))
    : "";
  const allBots = host.allBots();
  const chosenReviewer = (requestedBotId ? host.botById(requestedBotId) : undefined)
    ?? (storedPref ? host.botById(storedPref) : undefined)
    ?? allBots.find((b) => b.id !== currentBotId && /review|audit|qa|测|审/i.test(`${b.name} ${b.roleDescription ?? ""}`))
    ?? allBots.find((b) => b.id !== currentBotId)
    ?? host.botById(currentBotId);
  if (!chosenReviewer) {
    return jsonResponse({ error: "未找到可用的审查伙伴" }, 404);
  }
  if (remember) {
    host.metaSet("preferredReviewerBotId", chosenReviewer.id);
  }

  const diffRpc = await awaitDaemonRpc<{ cwd: string; isGitRepo: boolean; files: WorkspaceChangeFile[]; error?: string }>(
    host,
    host.workspaceDiffWaits,
    (requestId) => ({ type: "workspace.diff.request", requestId, ...location }),
    10_000,
    { cwd: location.cwd ?? "", isGitRepo: false, files: [], error: "读取工作区变更超时" },
  );
  if (!diffRpc.sent) return jsonResponse({ error: "本地执行机离线，无法读取工作区变更" }, 503);
  if (diffRpc.value.error) return jsonResponse({ error: diffRpc.value.error }, 400);
  if (diffRpc.value.files.length === 0) return jsonResponse({ error: "当前工作区暂无未提交变更可审查" }, 400);
  const currentThread = host.thread(threadId);
  if (!currentThread || storedChatWorkspace(host, currentThread).cwd !== location.cwd) {
    return jsonResponse({ error: "读取变更期间工作目录已更换，请重新开始审查。" }, 409);
  }

  let remaining = 22_000;
  const sections: string[] = [];
  for (const file of diffRpc.value.files.slice(0, 30)) {
    const header = `### ${file.path} [${file.status}] (+${file.additions}/-${file.deletions})`;
    const bodyText = (file.diff || "").slice(0, Math.min(4000, Math.max(200, remaining)));
    const block = `${header}\n\`\`\`diff\n${bodyText}\n\`\`\``;
    sections.push(block);
    remaining -= block.length;
    if (remaining <= 0) break;
  }
  const extraPrompt = typeof input.focus === "string" && input.focus.trim()
    ? `\n用户重点关注：${input.focus.trim().slice(0, 500)}\n`
    : "";
  const reviewPrompt = [
    `请以**独立代码审查员**身份（只读模式，严禁修改任何文件或写入工作区）对以下未提交变更进行客观评审。`,
    `重点排查：1) 逻辑缺陷/回归风险；2) 边界条件与错误处理；3) 安全与权限遗漏；4) 测试覆盖缺口。按严重程度给出可直接定位到文件与行的具体修改建议。`,
    extraPrompt,
    sections.join("\n\n"),
  ].filter(Boolean).join("\n\n");

  const laneThread = host.createThread(chosenReviewer.id, {
    kind: "lane",
    parentThreadId: thread.id,
    title: `独立审查 · ${chosenReviewer.name}`.slice(0, 80),
    ...(location.cwd ? { cwd: location.cwd } : {}),
  });
  if (!laneThread) return jsonResponse({ error: "创建独立审查会话失败" }, 500);

  const turnRes = host.startTurn(laneThread.id, reviewPrompt, {
    mode: "execute",
    readonly: true,
    ...(location.cwd ? { cwd: location.cwd } : {}),
  });
  const turnBody = await turnRes.json().catch(() => ({}));
  if (!turnRes.ok) {
    return jsonResponse(turnBody, turnRes.status);
  }
  return jsonResponse({
    ok: true,
    thread: host.thread(laneThread.id) ?? laneThread,
    reviewerBot: { id: chosenReviewer.id, name: chosenReviewer.name },
    rememberedReviewerBotId: typeof host.metaGet("preferredReviewerBotId") === "string"
      ? asString(host.metaGet("preferredReviewerBotId"))
      : undefined,
    ...(turnBody as Record<string, unknown>),
  }, 201);
}

export function getWorkspaceChecks(host: WorkspaceExtrasHost, rawCwd: string): Response {
  const cwd = rawCwd.trim();
  if (!cwd) {
    return jsonResponse({ cwd: "", commands: [], repairMode: "auto" as const });
  }
  const row = host.one<Row>("SELECT * FROM workspace_checks WHERE cwd = ?", cwd);
  let commands: string[] = [];
  if (row?.commands_json) {
    try {
      const parsed = JSON.parse(asString(row.commands_json)) as unknown;
      if (Array.isArray(parsed)) {
        commands = parsed.filter((c): c is string => typeof c === "string" && Boolean(c.trim())).slice(0, 3);
      }
    } catch {
      commands = [];
    }
  }
  const repairMode = row && asString(row.repair_mode) === "never" ? "never" : "auto";
  return jsonResponse({ cwd, commands, repairMode });
}

export function saveWorkspaceChecks(host: WorkspaceExtrasHost, body: unknown): Response {
  const input = body && typeof body === "object" && !Array.isArray(body) ? (body as Record<string, unknown>) : {};
  const cwd = typeof input.cwd === "string" ? input.cwd.trim().slice(0, 500) : "";
  if (!cwd) return jsonResponse({ error: "请先选择有效的工作区目录（cwd）" }, 400);
  const rawCommands = Array.isArray(input.commands) ? input.commands : [];
  const commands = rawCommands
    .filter((c): c is string => typeof c === "string")
    .map((c) => c.trim())
    .filter(Boolean)
    .slice(0, 3);
  if (commands.some((c) => c.length > 240)) {
    return jsonResponse({ error: "单条检查命令长度不能超过 240 字" }, 400);
  }
  const repairMode = input.repairMode === "never" ? "never" : "auto";
  const now = Date.now();
  host.sql.exec(
    `INSERT INTO workspace_checks(cwd, commands_json, repair_mode, updated_at)
     VALUES (?, ?, ?, ?)
     ON CONFLICT(cwd) DO UPDATE SET commands_json = excluded.commands_json, repair_mode = excluded.repair_mode, updated_at = excluded.updated_at`,
    cwd,
    JSON.stringify(commands),
    repairMode,
    now,
  );
  return jsonResponse({ ok: true, cwd, commands, repairMode });
}

export async function runPostTurnWorkspaceChecks(host: WorkspaceExtrasHost, turnId: string): Promise<void> {
  const turn = host.turn(turnId);
  if (!turn || turn.status !== "completed" || turn.goalId) return;
  if ((turn.mode ?? "execute") !== "execute") return;
  const thread = host.thread(turn.threadId);
  if (!thread || thread.kind === "lane") return;
  const location = storedChatWorkspace(host, thread);
  if (!location.cwd) return;

  const checkRow = host.one<Row>("SELECT commands_json, repair_mode FROM workspace_checks WHERE cwd = ?", location.cwd);
  if (!checkRow) return;
  let commands: string[] = [];
  try {
    const parsed = JSON.parse(asString(checkRow.commands_json, "[]")) as unknown;
    if (Array.isArray(parsed)) {
      commands = parsed.filter((c): c is string => typeof c === "string" && Boolean(c.trim())).slice(0, 3);
    }
  } catch {
    commands = [];
  }
  if (commands.length === 0) return;

  const msgRow = host.one<Row>("SELECT tools FROM messages WHERE turn_id = ? AND role = 'assistant' LIMIT 1", turnId);
  let hasMutatingTool = false;
  if (msgRow?.tools) {
    try {
      const tools = JSON.parse(asString(msgRow.tools, "[]")) as Array<{ title?: string; kind?: string; name?: string }>;
      hasMutatingTool = tools.some((t) =>
        /(write|edit|patch|create|shell|bash|run_command|exec)/i.test(`${t.title ?? ""} ${t.kind ?? ""} ${t.name ?? ""}`),
      );
    } catch {
      hasMutatingTool = false;
    }
  }
  const sourceMsg = turn.sourceMessageId
    ? host.one<Row>("SELECT text FROM messages WHERE id = ?", turn.sourceMessageId)
    : undefined;
  const isRepairTurn = sourceMsg ? asString(sourceMsg.text).startsWith("[自动检查修复") : false;
  if (!hasMutatingTool && !isRepairTurn) return;

  const rpc = await awaitDaemonRpc<{ cwd: string; ok: boolean; passed: boolean; results: WorkspaceCheckItemResult[]; error?: string }>(
    host,
    host.workspaceChecksWaits,
    (requestId) => ({
      type: "workspace.checks.request",
      requestId,
      ...location,
      commands,
    }),
    65_000,
    { cwd: location.cwd, ok: false, passed: false, results: [], error: "工作区检查命令超时（65 秒）" },
  );
  if (!rpc.sent) return;
  const results = rpc.value.results;
  const failedItems = results.filter((item) => !item.ok);
  const summary = {
    passed: rpc.value.passed && !rpc.value.error,
    total: Math.max(commands.length, results.length),
    failedCount: failedItems.length || (rpc.value.passed ? 0 : 1),
    ranAt: Date.now(),
    detail: rpc.value.error
      ? rpc.value.error
      : failedItems.length > 0
        ? failedItems.map((f) => `${f.command} (exit ${f.exitCode}): ${f.output.slice(-300)}`).join("\n")
        : results.map((r) => `✓ ${r.command}`).join(" · "),
  };
  host.sql.exec("UPDATE turns SET auto_check_json = ? WHERE id = ?", JSON.stringify(summary), turnId);
  if (!summary.passed) {
    host.sql.exec(
      "UPDATE turns SET next_suggestion = ? WHERE id = ?",
      "请修复上面自动检查报错的命令并重新验证",
      turnId,
    );
  }
  const updatedTurn = host.turn(turnId);
  if (updatedTurn) host.publish("turn.status", { turn: updatedTurn });

  const repairMode = asString(checkRow.repair_mode, "auto");
  if (summary.passed || repairMode !== "auto") return;

  const recentTurns = host.turns(thread.id).slice(-5);
  let recentRepairCount = 0;
  for (let i = recentTurns.length - 1; i >= 0; i -= 1) {
    const t = recentTurns[i]!;
    if (!t.sourceMessageId) break;
    const sRow = host.one<Row>("SELECT text FROM messages WHERE id = ?", t.sourceMessageId);
    if (sRow && asString(sRow.text).startsWith("[自动检查修复")) {
      recentRepairCount += 1;
    } else {
      break;
    }
  }
  const currentThread = host.thread(thread.id);
  if (recentRepairCount >= 2 || !currentThread || currentThread.activeTurnId ||
      storedChatWorkspace(host, currentThread).cwd !== location.cwd) return;

  const failureOutput = failedItems
    .map((f) => `命令：${f.command}\n退出码：${f.exitCode}\n输出：\n${f.output.slice(-1500)}`)
    .join("\n\n")
    || (rpc.value.error ?? "自动检查失败");
  const nextRound = recentRepairCount + 1;
  host.startTurn(
    thread.id,
    `[自动检查修复 ${nextRound}/2] 刚才更改后运行工作区自动检查失败，请根据以下报错定位并修复，然后确认检查通过：\n\n${failureOutput.slice(0, 3200)}`,
    { mode: "execute", cwd: location.cwd },
  );
}

export async function listExternalSessions(host: WorkspaceExtrasHost): Promise<Response> {
  const rpc = await awaitDaemonRpc<{ sessions: ExternalSessionSummary[]; error?: string }>(
    host,
    host.externalSessionsWaits,
    (requestId) => ({ type: "external.sessions.request", requestId }),
    10_000,
    { sessions: [], error: "扫描本机外部 AI 会话超时（10 秒）" },
  );
  if (!rpc.sent) return jsonResponse({ error: "本地执行机离线，无法读取本机历史会话" }, 503);
  return jsonResponse(rpc.value);
}

export async function draftThreadCommitMessage(
  host: WorkspaceExtrasHost,
  threadId: string,
  body: unknown,
): Promise<Response> {
  const thread = host.thread(threadId);
  if (!thread) return jsonResponse({ error: "会话不存在" }, 404);
  const location = storedChatWorkspace(host, thread);
  const input = body && typeof body === "object" && !Array.isArray(body) ? (body as Record<string, unknown>) : {};
  const selected = new Set(
    Array.isArray(input.files)
      ? input.files.filter((f): f is string => typeof f === "string" && Boolean(f.trim())).map((f) => f.trim())
      : [],
  );
  const diffRpc = await awaitDaemonRpc<{ cwd: string; isGitRepo: boolean; files: WorkspaceChangeFile[]; error?: string }>(
    host,
    host.workspaceDiffWaits,
    (requestId) => ({ type: "workspace.diff.request", requestId, ...location }),
    8_000,
    { cwd: location.cwd ?? "", isGitRepo: false, files: [], error: "读取工作区变更超时" },
  );
  const allFiles = diffRpc.sent && diffRpc.value.files.length > 0 ? diffRpc.value.files : [];
  const files = selected.size > 0 ? allFiles.filter((f) => selected.has(f.path)) : allFiles;
  if (files.length === 0) {
    const names = [...selected];
    const fallback = names.length > 0
      ? `chore: update ${names.slice(0, 3).map((p) => p.split("/").pop() || p).join(", ")}${names.length > 3 ? ` (+${names.length - 3})` : ""}`
      : "chore: update workspace changes";
    return jsonResponse({ ok: true, message: fallback });
  }
  const hasTestsOnly = files.every((f) => /\.test\.|\/test\//i.test(f.path));
  const hasDocsOnly = files.every((f) => /\.(md|mdx|txt)$/i.test(f.path));
  const hasStyleFix = files.some((f) => /\.css$/i.test(f.path));
  const hasAdded = files.some((f) => f.status === "added" || f.status === "untracked");
  const kind = hasDocsOnly ? "docs" : hasTestsOnly ? "test" : hasAdded ? "feat" : hasStyleFix ? "style" : "chore";
  const topScopeRaw = files[0]!.path.split("/").filter(Boolean);
  const scope = topScopeRaw.length >= 2 && (topScopeRaw[0] === "apps" || topScopeRaw[0] === "packages")
    ? topScopeRaw[1]
    : topScopeRaw[0] && !topScopeRaw[0].includes(".") ? topScopeRaw[0] : "";
  const fileNames = files.slice(0, 3).map((f) => f.path.split("/").pop() || f.path).join("、");
  const extraCount = files.length > 3 ? ` 等 ${files.length} 个文件` : "";
  const diffAdds = files.reduce((sum, f) => sum + f.additions, 0);
  const diffDels = files.reduce((sum, f) => sum + f.deletions, 0);
  const message = `${kind}${scope ? `(${scope})` : ""}: 更新 ${fileNames}${extraCount} (+${diffAdds}/-${diffDels})`.slice(0, 200);
  return jsonResponse({ ok: true, message });
}

export async function importExternalSession(host: WorkspaceExtrasHost, body: unknown): Promise<Response> {
  const input = body && typeof body === "object" && !Array.isArray(body) ? (body as Record<string, unknown>) : {};
  const source = typeof input.source === "string" ? input.source.trim() : "";
  const filePath = typeof input.filePath === "string" ? input.filePath.trim() : "";
  const botId = typeof input.botId === "string" && input.botId.trim() ? input.botId.trim() : undefined;
  if (!source || !filePath) {
    return jsonResponse({ error: "缺少要导入的会话来源或路径" }, 400);
  }

  const rpc = await awaitDaemonRpc<{ ok: boolean; title?: string; source?: string; cwd?: string; messages?: Array<{ role: "user" | "assistant"; text: string; createdAt?: number }>; error?: string }>(
    host,
    host.externalSessionReadWaits,
    (requestId) => ({ type: "external.session.read.request", requestId, source, filePath }),
    12_000,
    { ok: false, error: "读取外部会话内容超时（12 秒）" },
  );
  if (!rpc.sent) return jsonResponse({ error: "本地执行机离线，无法导入会话" }, 503);
  if (!rpc.value.ok || !Array.isArray(rpc.value.messages) || rpc.value.messages.length === 0) {
    return jsonResponse({ error: rpc.value.error ?? "该会话没有可导入的有效对话消息" }, 400);
  }

  const labelMap: Record<string, string> = {
    claude: "Claude Code",
    codex: "Codex",
    opencode: "OpenCode",
    antigravity: "Antigravity",
    cursor: "Cursor",
    chatgpt: "ChatGPT",
    gemini: "Gemini",
  };
  const title = `[导入·${labelMap[source] ?? source}] ${rpc.value.title || "外部对话"}`.slice(0, 100);
  const thread = host.createThread(botId, {
    title,
    ...(rpc.value.cwd ? { cwd: rpc.value.cwd } : {}),
  });
  if (!thread) return jsonResponse({ error: "无法创建导入会话（找不到对应伙伴）" }, 404);

  const imported = rpc.value.messages.slice(-80);
  const baseTime = Date.now() - imported.length * 1000;
  for (let i = 0; i < imported.length; i += 1) {
    const item = imported[i]!;
    const msg: MessageInfo = {
      id: crypto.randomUUID(),
      threadId: thread.id,
      role: item.role === "user" ? "user" : "assistant",
      text: item.text,
      thought: "",
      tools: [],
      ...(item.role === "assistant" ? { botId: thread.botId } : {}),
      createdAt: baseTime + i * 1000,
      streaming: false,
    };
    host.sql.exec(
      `INSERT INTO messages(id, thread_id, turn_id, role, text, thought, tools, bot_id, created_at, streaming)
       VALUES (?, ?, NULL, ?, ?, '', '[]', ?, ?, 0)`,
      msg.id,
      msg.threadId,
      msg.role,
      msg.text,
      msg.botId ?? null,
      msg.createdAt,
    );
  }
  const fresh = host.thread(thread.id) ?? thread;
  const importId = recordExternalImport(host, {
    threadId: fresh.id,
    source: rpc.value.source || source,
    title: fresh.title,
    messageCount: imported.length,
  });
  host.publish("thread.upsert", { thread: fresh });
  return jsonResponse({ ok: true, thread: fresh, importedCount: imported.length, importId }, 201);
}

export async function importExternalSessionArchive(host: WorkspaceExtrasHost, body: unknown): Promise<Response> {
  const input = body && typeof body === "object" && !Array.isArray(body) ? (body as Record<string, unknown>) : {};
  const filename = typeof input.filename === "string" ? input.filename.trim() : "";
  const contentBase64 = typeof input.contentBase64 === "string" ? input.contentBase64.trim() : "";
  const listOnly = input.listOnly === true;
  const botId = typeof input.botId === "string" && input.botId.trim() ? input.botId.trim() : undefined;
  const convIndex = typeof input.conversationIndex === "number" ? input.conversationIndex : undefined;
  if (!filename || !contentBase64) {
    return jsonResponse({ error: "缺少导出文件名或内容" }, 400);
  }
  let rawBytes: Uint8Array;
  try {
    const binStr = atob(contentBase64);
    rawBytes = new Uint8Array(binStr.length);
    for (let i = 0; i < binStr.length; i += 1) rawBytes[i] = binStr.charCodeAt(i);
  } catch {
    return jsonResponse({ error: "导出文件编码无效" }, 400);
  }
  let conversations;
  try {
    conversations = await parseExportArchiveBytes(filename, rawBytes);
  } catch (err) {
    return jsonResponse({ error: err instanceof Error ? err.message : "解析导出包失败" }, 400);
  }
  if (conversations.length === 0) {
    return jsonResponse({ error: "未在导出文件/ZIP 中识别到有效的 ChatGPT / Claude / Gemini 对话记录" }, 400);
  }
  if (listOnly) {
    return jsonResponse({
      ok: true,
      conversations: conversations.map((c) => ({
        index: c.index,
        source: c.source,
        title: c.title,
        updatedAt: c.updatedAt,
        messageCount: c.messageCount,
        preview: c.preview,
      })),
    });
  }
  const chosen = convIndex !== undefined
    ? (conversations.find((c) => c.index === convIndex) ?? conversations[0]!)
    : conversations[0]!;
  const labelMap: Record<string, string> = { chatgpt: "ChatGPT", claude: "Claude", gemini: "Gemini" };
  const thread = host.createThread(botId, {
    title: `[导入·${labelMap[chosen.source] ?? chosen.source}] ${chosen.title}`.slice(0, 100),
  });
  if (!thread) return jsonResponse({ error: "无法创建导入会话（找不到对应伙伴）" }, 404);
  const baseTime = Date.now() - chosen.messages.length * 1000;
  for (let i = 0; i < chosen.messages.length; i += 1) {
    const item = chosen.messages[i]!;
    host.sql.exec(
      `INSERT INTO messages(id, thread_id, turn_id, role, text, thought, tools, bot_id, created_at, streaming)
       VALUES (?, ?, NULL, ?, ?, '', '[]', ?, ?, 0)`,
      crypto.randomUUID(),
      thread.id,
      item.role === "user" ? "user" : "assistant",
      item.text,
      item.role === "assistant" ? thread.botId : null,
      baseTime + i * 1000,
    );
  }
  const fresh = host.thread(thread.id) ?? thread;
  const importId = recordExternalImport(host, {
    threadId: fresh.id,
    source: chosen.source,
    title: fresh.title,
    messageCount: chosen.messages.length,
  });
  host.publish("thread.upsert", { thread: fresh });
  return jsonResponse({ ok: true, thread: fresh, importedCount: chosen.messages.length, importId }, 201);
}
