import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import {
  compareEvalRuns,
  exportEvalSuiteJson,
  importEvalSuiteJson,
  listEvalCases,
  runEvalSuite,
  saveEvalCase,
} from "../src/agent-eval.ts";
import {
  claimQueuedTasksForNode,
  completeDaemonTask,
  dispatchOrQueueDaemonTask,
  markDaemonNodeOffline,
  registerDaemonNode,
} from "../src/daemon-pool.ts";
import {
  computeHmacSha256Hex,
  processRssFeedPoll,
  processWebpageChangePoll,
  processWebhookTrigger,
  upsertExternalTrigger,
} from "../src/external-triggers.ts";
import { migratePersonalAgentSchema } from "../src/schema.ts";

function createSqlHost() {
  const db = new DatabaseSync(":memory:");
  const hasColumn = (table, col) => db.prepare(`PRAGMA table_info(${table})`).all().some((r) => r.name === col);
  const addColumn = (table, col, def) => {
    if (!hasColumn(table, col)) db.exec(`ALTER TABLE ${table} ADD COLUMN ${col} ${def}`);
  };
  const sql = {
    exec(q, ...bindings) {
      if (bindings.length === 0) {
        if (/^\s*SELECT\b/i.test(q)) return { toArray: () => db.prepare(q).all() };
        db.exec(q);
        return { toArray: () => [], rowsWritten: 0 };
      }
      const stmt = db.prepare(q);
      if (/^\s*SELECT\b/i.test(q)) return { toArray: () => stmt.all(...bindings) };
      const info = stmt.run(...bindings);
      return { toArray: () => [], rowsWritten: info.changes ?? 0 };
    },
  };
  const query = (q, ...b) => sql.exec(q, ...b).toArray();
  const one = (q, ...b) => query(q, ...b)[0];
  const metaGet = (k) => { const r = one("SELECT value FROM meta WHERE key = ?", k); return r ? JSON.parse(r.value) : undefined; };
  const metaSet = (k, v) => sql.exec("INSERT OR REPLACE INTO meta(key, value) VALUES (?, ?)", k, JSON.stringify(v));
  migratePersonalAgentSchema({ sql, addColumn, query, one, metaGet, metaSet, defaultBotId: () => one("SELECT id FROM bots LIMIT 1")?.id });
  return { sql, query, one };
}

test("W3-2 external triggers enforce HMAC verification, deduplication, RSS/webpage detection, and rate limits", async () => {
  const host = createSqlHost();
  const now = 1_700_000_000_000;

  // 1) Webhook HMAC 验签 + 幂等去重 + 限流熔断
  const { id: whId } = upsertExternalTrigger(host, {
    name: "GitHub PR Hook",
    kind: "webhook",
    botId: "bot-1",
    webhookSecret: "top-secret-key",
    promptTemplate: "分析该 PR 变更：",
    maxPerHour: 2,
    now,
  });
  const body = JSON.stringify({ action: "opened", pr: 42 });
  const badSig = await processWebhookTrigger(host, { triggerId: whId, rawBody: body, signatureHeader: "sha256=deadbeef", now });
  assert.equal(badSig.accepted, false);
  assert.equal(badSig.signatureInvalid, true);

  const goodSig = `sha256=${await computeHmacSha256Hex("top-secret-key", body)}`;
  const first = await processWebhookTrigger(host, { triggerId: whId, rawBody: body, signatureHeader: goodSig, deliveryKey: "evt-1", now });
  assert.equal(first.accepted, true);
  assert.match(first.dispatchedPrompt ?? "", /分析该 PR 变更/);

  const dup = await processWebhookTrigger(host, { triggerId: whId, rawBody: body, signatureHeader: goodSig, deliveryKey: "evt-1", now });
  assert.equal(dup.accepted, false);
  assert.equal(dup.deduplicated, true);

  // 第 2 条通过，第 3 条触达 maxPerHour=2 熔断
  const second = await processWebhookTrigger(host, { triggerId: whId, rawBody: body, signatureHeader: goodSig, deliveryKey: "evt-2", now: now + 100 });
  assert.equal(second.accepted, true);
  const limited = await processWebhookTrigger(host, { triggerId: whId, rawBody: body, signatureHeader: goodSig, deliveryKey: "evt-3", now: now + 200 });
  assert.equal(limited.accepted, false);
  assert.equal(limited.rateLimited, true);

  // 2) RSS 新增条目解析与去重
  const { id: rssId } = upsertExternalTrigger(host, {
    name: "Tech RSS",
    kind: "rss",
    botId: "bot-1",
    promptTemplate: "总结最新文章：",
    now,
  });
  const rssXml = `<rss><channel><item><guid>a1</guid><title>新模型发布</title><link>https://x.test/1</link><description>亮点总结</description></item></channel></rss>`;
  const poll1 = processRssFeedPoll(host, { triggerId: rssId, xml: rssXml, now });
  assert.equal(poll1.newEntries.length, 1);
  const poll2 = processRssFeedPoll(host, { triggerId: rssId, xml: rssXml, now: now + 1000 });
  assert.equal(poll2.newEntries.length, 0);
  assert.equal(poll2.skippedDuplicates, 1);

  // 3) 网页正文变化检测
  const { id: webId } = upsertExternalTrigger(host, {
    name: "公告页监控",
    kind: "webpage",
    botId: "bot-1",
    promptTemplate: "公告页更新：",
    now,
  });
  const w1 = processWebpageChangePoll(host, { triggerId: webId, htmlOrText: "<html><body>版本 v1.0<script>123</script></body></html>", now });
  assert.equal(w1.accepted, true);
  const w2 = processWebpageChangePoll(host, { triggerId: webId, htmlOrText: "<html><body>版本 v1.0<script>999</script></body></html>", now: now + 500 });
  assert.equal(w2.accepted, false);
  assert.equal(w2.deduplicated, true);
  const w3 = processWebpageChangePoll(host, { triggerId: webId, htmlOrText: "<html><body>版本 v2.0 正式上线</body></html>", now: now + 1000 });
  assert.equal(w3.accepted, true);
});

test("W3-3 agent eval saves golden cases, compares candidate runs, and supports JSON export/import", async () => {
  const host = createSqlHost();
  const c1 = saveEvalCase(host, {
    title: "中文总结禁英文",
    prompt: "用中文总结三点优势",
    requiredTerms: ["性能", "安全"],
    forbiddenTerms: ["TODO"],
  });
  const c2 = saveEvalCase(host, {
    title: "JSON 格式输出",
    prompt: "输出 ok 字段",
    requiredTerms: ['"ok"'],
  });

  const baseRun = await runEvalSuite(host, {
    label: "baseline-v1",
    model: "model-a",
    runner: async (item) => ({
      output: item.id === c1.id ? "性能提升，TODO 补充安全" : '{"ok":true}',
      latencyMs: 1200,
      costUsd: 0.02,
    }),
  });
  assert.equal(baseRun.passRate, 0.5);

  const candRun = await runEvalSuite(host, {
    label: "candidate-v2",
    model: "model-b",
    runner: async (item) => ({
      output: item.id === c1.id ? "性能与安全双提升" : '{"ok":true}',
      latencyMs: 800,
      costUsd: 0.01,
    }),
  });
  assert.equal(candRun.passRate, 1);

  const diff = compareEvalRuns(baseRun, candRun);
  assert.equal(diff.passRateDelta, 0.5);
  assert.equal(diff.avgLatencyDeltaMs, -400);
  assert.deepEqual(diff.improvedCases, [c1.id]);
  assert.deepEqual(diff.regressedCases, []);

  // 导出并导入至全新库
  const exported = exportEvalSuiteJson(host);
  const freshHost = createSqlHost();
  const imp = importEvalSuiteJson(freshHost, exported);
  assert.equal(imp.imported, 2);
  assert.equal(listEvalCases(freshHost).length, 2);
});

test("W3-4 multi-node daemon pool routes by capability, queues offline work, and claims idempotently on reconnect", () => {
  const host = createSqlHost();
  const now = 1_700_000_000_000;

  registerDaemonNode(host, {
    nodeId: "laptop-win",
    label: "办公本",
    capabilities: ["windows-desktop", "docs"],
    maxConcurrency: 2,
    now,
  });

  // 请求需要 gpu + docker 的任务：当前无匹配在线节点 -> 自动入队
  const queued = dispatchOrQueueDaemonTask(host, {
    idempotencyKey: "job-gpu-1",
    requiredCapabilities: ["gpu", "docker"],
    payload: { script: "train.py" },
    now,
  });
  assert.equal(queued.deduplicated, false);
  assert.equal(queued.task.status, "queued");
  assert.equal(queued.task.assignedNodeId, undefined);

  // 同 idempotencyKey 重复投递不重复创建任务
  const dup = dispatchOrQueueDaemonTask(host, {
    idempotencyKey: "job-gpu-1",
    requiredCapabilities: ["gpu", "docker"],
    payload: { script: "train.py" },
    now: now + 100,
  });
  assert.equal(dup.deduplicated, true);
  assert.equal(dup.task.id, queued.task.id);

  // 办公本不能认领 GPU 任务
  assert.equal(claimQueuedTasksForNode(host, "laptop-win", { now: now + 200 }).length, 0);

  // 台式机 GPU 节点重连上线 -> 自动幂等认领队列中的 GPU 任务
  registerDaemonNode(host, {
    nodeId: "desktop-gpu",
    label: "台式机",
    capabilities: ["gpu", "docker", "local-llm"],
    maxConcurrency: 2,
    now: now + 300,
  });
  const claimed = claimQueuedTasksForNode(host, "desktop-gpu", { now: now + 300 });
  assert.equal(claimed.length, 1);
  assert.equal(claimed[0]?.id, queued.task.id);
  assert.equal(claimed[0]?.assignedNodeId, "desktop-gpu");

  // 再次认领不会重复拿到同一任务
  assert.equal(claimQueuedTasksForNode(host, "desktop-gpu", { now: now + 400 }).length, 0);

  // 完成任务释放并发槽位；节点离线后新任务回落队列
  assert.equal(completeDaemonTask(host, queued.task.id, now + 500), true);
  markDaemonNodeOffline(host, "desktop-gpu");
  const nextQueued = dispatchOrQueueDaemonTask(host, {
    idempotencyKey: "job-gpu-2",
    requiredCapabilities: ["gpu"],
    payload: { script: "eval.py" },
    now: now + 600,
  });
  assert.equal(nextQueued.task.status, "queued");
});
