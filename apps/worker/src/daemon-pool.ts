import { asNumber, asString, type Row } from "./do-utils.ts";

export interface DaemonPoolHost {
  sql: SqlStorage;
  query<T extends Row>(sql: string, ...args: unknown[]): T[];
  one<T extends Row>(sql: string, ...args: unknown[]): T | undefined;
}

export interface DaemonNodeInfo {
  nodeId: string;
  label: string;
  capabilities: string[];
  status: "online" | "offline";
  lastHeartbeatAt: number;
  activeTasks: number;
  maxConcurrency: number;
}

export interface QueuedDaemonTask {
  id: string;
  idempotencyKey: string;
  requiredCapabilities: string[];
  payload: Record<string, unknown>;
  status: "queued" | "assigned" | "completed";
  assignedNodeId?: string;
  createdAt: number;
  claimedAt?: number;
  completedAt?: number;
}

function parseCapList(raw: unknown): string[] {
  try {
    const parsed = JSON.parse(String(raw ?? "[]"));
    return Array.isArray(parsed)
      ? [...new Set(parsed.map((item) => String(item).trim().toLowerCase()).filter(Boolean))]
      : [];
  } catch {
    return [];
  }
}

export function registerDaemonNode(
  host: DaemonPoolHost,
  node: {
    nodeId: string;
    label: string;
    capabilities: string[];
    maxConcurrency?: number;
    activeTasks?: number;
    now?: number;
  },
): DaemonNodeInfo {
  const now = node.now ?? Date.now();
  const caps = [...new Set(node.capabilities.map((c) => c.trim().toLowerCase()).filter(Boolean))];
  const maxConcurrency = Math.max(1, Math.trunc(node.maxConcurrency ?? 2));
  const activeTasks = Math.max(0, Math.trunc(node.activeTasks ?? 0));
  host.sql.exec(
    `INSERT OR REPLACE INTO daemon_nodes(node_id, label, capabilities_json, status, last_heartbeat_at, active_tasks, max_concurrency)
     VALUES (?, ?, ?, 'online', ?, ?, ?)`,
    node.nodeId,
    node.label.slice(0, 120),
    JSON.stringify(caps),
    now,
    activeTasks,
    maxConcurrency,
  );
  return { nodeId: node.nodeId, label: node.label, capabilities: caps, status: "online", lastHeartbeatAt: now, activeTasks, maxConcurrency };
}

export function markDaemonNodeOffline(host: DaemonPoolHost, nodeId: string): void {
  host.sql.exec("UPDATE daemon_nodes SET status = 'offline', active_tasks = 0 WHERE node_id = ?", nodeId);
}

export function listDaemonNodes(host: DaemonPoolHost, staleAfterMs = 60_000, now = Date.now()): DaemonNodeInfo[] {
  return host.query<Row>("SELECT * FROM daemon_nodes ORDER BY node_id ASC").map((r) => {
    const lastHeartbeatAt = asNumber(r.last_heartbeat_at, 0);
    const isFresh = asString(r.status) === "online" && (now - lastHeartbeatAt) <= staleAfterMs;
    return {
      nodeId: asString(r.node_id),
      label: asString(r.label),
      capabilities: parseCapList(r.capabilities_json),
      status: isFresh ? "online" : "offline",
      lastHeartbeatAt,
      activeTasks: asNumber(r.active_tasks, 0),
      maxConcurrency: asNumber(r.max_concurrency, 2),
    };
  });
}

function nodeSatisfiesCapabilities(node: DaemonNodeInfo, required: readonly string[]): boolean {
  if (required.length === 0) return true;
  const capSet = new Set(node.capabilities);
  return required.every((req) => capSet.has(req.toLowerCase()));
}

export function selectDaemonNode(
  host: DaemonPoolHost,
  requiredCapabilities: readonly string[],
  options: { staleAfterMs?: number; now?: number } = {},
): DaemonNodeInfo | null {
  const nodes = listDaemonNodes(host, options.staleAfterMs ?? 60_000, options.now ?? Date.now())
    .filter((n) => n.status === "online" && n.activeTasks < n.maxConcurrency && nodeSatisfiesCapabilities(n, requiredCapabilities));
  if (nodes.length === 0) return null;
  // 优先选择负载最低的在线节点
  nodes.sort((a, b) => (a.activeTasks / a.maxConcurrency) - (b.activeTasks / b.maxConcurrency) || a.nodeId.localeCompare(b.nodeId));
  return nodes[0]!;
}

export function dispatchOrQueueDaemonTask(
  host: DaemonPoolHost,
  task: {
    idempotencyKey: string;
    requiredCapabilities: string[];
    payload: Record<string, unknown>;
    staleAfterMs?: number;
    now?: number;
  },
): { task: QueuedDaemonTask; deduplicated: boolean } {
  const now = task.now ?? Date.now();
  const existing = host.one<Row>("SELECT * FROM daemon_task_queue WHERE idempotency_key = ?", task.idempotencyKey);
  if (existing) {
    return {
      deduplicated: true,
      task: {
        id: asString(existing.id),
        idempotencyKey: asString(existing.idempotency_key),
        requiredCapabilities: parseCapList(existing.required_capabilities_json),
        payload: JSON.parse(asString(existing.payload_json, "{}")),
        status: asString(existing.status, "queued") as QueuedDaemonTask["status"],
        assignedNodeId: asString(existing.assigned_node_id) || undefined,
        createdAt: asNumber(existing.created_at, 0),
        claimedAt: existing.claimed_at != null ? asNumber(existing.claimed_at, 0) : undefined,
        completedAt: existing.completed_at != null ? asNumber(existing.completed_at, 0) : undefined,
      },
    };
  }

  const reqCaps = [...new Set(task.requiredCapabilities.map((c) => c.trim().toLowerCase()).filter(Boolean))];
  const matched = selectDaemonNode(host, reqCaps, { staleAfterMs: task.staleAfterMs, now });
  const id = crypto.randomUUID();
  const status: QueuedDaemonTask["status"] = matched ? "assigned" : "queued";
  const assignedNodeId = matched?.nodeId;
  const claimedAt = matched ? now : undefined;

  host.sql.exec(
    `INSERT INTO daemon_task_queue(id, idempotency_key, required_capabilities_json, payload_json, status, assigned_node_id, created_at, claimed_at, completed_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL)`,
    id,
    task.idempotencyKey,
    JSON.stringify(reqCaps),
    JSON.stringify(task.payload),
    status,
    assignedNodeId ?? null,
    now,
    claimedAt ?? null,
  );
  if (matched) {
    host.sql.exec("UPDATE daemon_nodes SET active_tasks = active_tasks + 1 WHERE node_id = ?", matched.nodeId);
  }
  return {
    deduplicated: false,
    task: {
      id,
      idempotencyKey: task.idempotencyKey,
      requiredCapabilities: reqCaps,
      payload: task.payload,
      status,
      assignedNodeId,
      createdAt: now,
      claimedAt,
    },
  };
}

/** 执行机重连上线后按能力标签幂等认领排队任务。 */
export function claimQueuedTasksForNode(
  host: DaemonPoolHost,
  nodeId: string,
  options: { now?: number; staleAfterMs?: number } = {},
): QueuedDaemonTask[] {
  const now = options.now ?? Date.now();
  const node = listDaemonNodes(host, options.staleAfterMs ?? 60_000, now).find((n) => n.nodeId === nodeId);
  if (!node || node.status !== "online") return [];
  const slots = Math.max(0, node.maxConcurrency - node.activeTasks);
  if (slots === 0) return [];

  const queuedRows = host.query<Row>(
    "SELECT * FROM daemon_task_queue WHERE status = 'queued' ORDER BY created_at ASC, rowid ASC LIMIT 64",
  );
  const claimed: QueuedDaemonTask[] = [];
  for (const row of queuedRows) {
    if (claimed.length >= slots) break;
    const reqCaps = parseCapList(row.required_capabilities_json);
    if (!nodeSatisfiesCapabilities(node, reqCaps)) continue;
    const taskId = asString(row.id);
    const updated = host.sql.exec(
      "UPDATE daemon_task_queue SET status = 'assigned', assigned_node_id = ?, claimed_at = ? WHERE id = ? AND status = 'queued'",
      nodeId,
      now,
      taskId,
    );
    if ((updated.rowsWritten ?? 0) === 0) continue;
    host.sql.exec("UPDATE daemon_nodes SET active_tasks = active_tasks + 1 WHERE node_id = ?", nodeId);
    claimed.push({
      id: taskId,
      idempotencyKey: asString(row.idempotency_key),
      requiredCapabilities: reqCaps,
      payload: JSON.parse(asString(row.payload_json, "{}")),
      status: "assigned",
      assignedNodeId: nodeId,
      createdAt: asNumber(row.created_at, 0),
      claimedAt: now,
    });
  }
  return claimed;
}

export function completeDaemonTask(host: DaemonPoolHost, taskId: string, now = Date.now()): boolean {
  const row = host.one<Row>("SELECT assigned_node_id, status FROM daemon_task_queue WHERE id = ?", taskId);
  if (!row || asString(row.status) !== "assigned") return false;
  host.sql.exec("UPDATE daemon_task_queue SET status = 'completed', completed_at = ? WHERE id = ?", now, taskId);
  const nodeId = asString(row.assigned_node_id);
  if (nodeId) {
    host.sql.exec("UPDATE daemon_nodes SET active_tasks = MAX(0, active_tasks - 1) WHERE node_id = ?", nodeId);
  }
  return true;
}
