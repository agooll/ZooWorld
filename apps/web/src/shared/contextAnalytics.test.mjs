import assert from "node:assert/strict";
import test from "node:test";
import {
  buildContextVisualSnapshot,
  buildRoomBotContextSummaries,
  computeTurnCacheHitRate,
  formatCompactTokens,
  resolveTurnContextTokens,
} from "./contextAnalytics.ts";

test("contextAnalytics calculates API-anchored context %, cache hit rate, category split, and timeline bars", () => {
  assert.equal(formatCompactTokens(402_000), "402k");
  assert.equal(formatCompactTokens(1_000_000), "1M");
  assert.equal(formatCompactTokens(5_000), "5.0k");

  // Anthropic/Pi style separated input + cacheRead + cacheWrite
  assert.equal(
    resolveTurnContextTokens({ inputTokens: 12_000, cachedReadTokens: 380_000, cachedWriteTokens: 10_000 }),
    402_000,
  );
  const hit = computeTurnCacheHitRate({ inputTokens: 12_000, cachedReadTokens: 380_000, cachedWriteTokens: 10_000 });
  assert.ok(hit && Math.abs(hit - 94.527) < 0.05);

  const turns = [
    {
      id: "t1",
      threadId: "th-1",
      status: "completed",
      createdAt: 1000,
      usage: { inputTokens: 15_000, outputTokens: 1_000, cachedReadTokens: 9_000, reasoningTokens: 400, costUsd: 0.01 },
    },
    {
      id: "t2",
      threadId: "th-1",
      status: "completed",
      createdAt: 2000,
      usage: { inputTokens: 4_000, outputTokens: 2_000, cachedReadTokens: 386_000, cachedWriteTokens: 10_000, reasoningTokens: 180_000, costUsd: 0.05 },
    },
  ];
  const messages = [
    {
      id: "m1",
      threadId: "th-1",
      turnId: "t1",
      role: "user",
      text: "帮我检查项目日志并截图分析",
      thought: "",
      tools: [],
      attachments: [{ id: "img-1", name: "ui.png", mimeType: "image/png", size: 2 * 1024 * 1024 }],
      createdAt: 1000,
    },
    {
      id: "m2",
      threadId: "th-1",
      turnId: "t2",
      role: "assistant",
      text: "已完成排查。",
      thought: "深入分析堆栈与缓存命中率",
      tools: [
        { id: "c1", title: "read_file", kind: "read", status: "completed", input: "src/app.ts", output: "x".repeat(4000) },
        { id: "c2", title: "bash", kind: "shell", status: "completed", input: "npm test", output: "ok".repeat(1000) },
      ],
      createdAt: 2000,
    },
  ];

  const snap = buildContextVisualSnapshot({
    turns,
    messages,
    contextWindow: 1_000_000,
  });

  assert.equal(snap.isApiAnchored, true);
  assert.equal(snap.usedTokens, 402_000);
  assert.equal(snap.usagePct, 40);
  assert.ok((snap.cacheHitRate ?? 0) > 90);
  assert.equal(snap.timeline.length, 2);
  assert.equal(snap.sessionItems[0]?.id, "thinking");
  assert.equal(snap.sessionItems.find((i) => i.id === "images")?.meta, "1 · 2.0 MB");
  assert.ok(snap.peakAddedTokens > 0);
});

test("buildRoomBotContextSummaries computes independent windows and flags small-model pressure", () => {
  const summaries = buildRoomBotContextSummaries({
    bots: [
      { id: "bot-big", name: "Vega", instructions: "", model: "opencode/big-1m" },
      { id: "bot-small", name: "Fox", instructions: "", model: "opencode/small-64k" },
    ],
    room: {
      id: "r1",
      title: "研发组",
      coordinatorBotId: "bot-big",
      threadId: "th-r1",
      members: [
        { botId: "bot-big", role: "coordinator" },
        { botId: "bot-small", role: "member" },
      ],
    },
    engineModels: [
      { id: "opencode/big-1m", label: "Big 1M", provider: "opencode", contextWindow: 1_000_000 },
      { id: "opencode/small-64k", label: "Small 64k", provider: "opencode", contextWindow: 64_000 },
    ],
    turns: [
      { id: "t1", threadId: "th-r1", botId: "bot-big", model: "opencode/big-1m", status: "completed", createdAt: 1000, usage: { inputTokens: 40_000, outputTokens: 2_000 } },
      { id: "t2", threadId: "th-r1", botId: "bot-small", model: "opencode/small-64k", status: "completed", createdAt: 2000, usage: { inputTokens: 52_000, outputTokens: 2_000 } },
    ],
    messages: [],
  });

  assert.equal(summaries.length, 2);
  assert.equal(summaries[0]?.botId, "bot-small");
  assert.equal(summaries[0]?.contextWindow, 64_000);
  assert.equal(summaries[0]?.isNearLimit, true);
  assert.equal(summaries[0]?.snapshot.usagePct, 84);

  assert.equal(summaries[1]?.botId, "bot-big");
  assert.equal(summaries[1]?.contextWindow, 1_000_000);
  assert.equal(summaries[1]?.isNearLimit, false);
  assert.equal(summaries[1]?.snapshot.usagePct, 4);
});
