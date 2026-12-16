#!/usr/bin/env node
/**
 * W0-3：Zoo World P0/P1 能力自动化冒烟与真机人工核对单生成器。
 *
 * 在独立临时目录执行无需外部账号即可复现的端到端能力冒烟，
 * 并诚实列出仍需人工/硬件环境介入的真机核验项。
 */
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { runDoctor } from "./doctor.mjs";
import { Vault } from "../apps/desktop/workbench.mjs";

const MANUAL_REAL_MACHINE_CHECKLIST = [
  { id: "RM-1", area: "系统托盘与通知", check: "最小化到托盘后关闭主窗口，触发任务完成/失败，确认 Windows 系统通知弹出" },
  { id: "RM-2", area: "Docker 代码沙箱", check: "启动 Docker Desktop 后在工作台「运行代码」执行 Python/JS，验证断网只读隔离" },
  { id: "RM-3", area: "桌面渲染与联网研究", check: "在桌面端打开「研究」输入公开主题，验证中文维基百科 + OpenAlex 渲染与摘录引用" },
  { id: "RM-4", area: "麦克风语音与快捷键", check: "测试语音听写/录音与全局快捷键 Alt+Shift+Space 托盘唤起快速捕获" },
  { id: "RM-5", area: "跨天/重启恢复", check: "挂起长程 Goal 与定时任务，重启服务或系统休眠恢复后验证检查点与待办续跑" },
];

async function runCapabilitySmoke() {
  const results = [];
  const tempRoot = await mkdtemp(join(tmpdir(), "zoo-cap-smoke-"));

  const record = async (id, label, fn) => {
    const t0 = Date.now();
    try {
      const detail = await fn();
      results.push({ id, label, ok: true, durationMs: Date.now() - t0, detail: detail ?? "ok" });
    } catch (error) {
      results.push({
        id,
        label,
        ok: false,
        durationMs: Date.now() - t0,
        detail: error instanceof Error ? error.message : String(error),
      });
    }
  };

  try {
    await record("SM-1", "核心运行环境与 MCP 注册表体检 (doctor)", async () => {
      const report = await runDoctor({ offline: true });
      assert.equal(report.ok, true, `doctor failed: ${JSON.stringify(report.summary)}`);
      return `${report.summary.pass} pass / ${report.summary.warn} warn / ${report.summary.fail} fail`;
    });

    await record("SM-2", "SQLite 持久化与重启后重载恢复", async () => {
      const dbPath = join(tempRoot, "state.sqlite");
      const db1 = new DatabaseSync(dbPath);
      db1.exec("CREATE TABLE kv(k TEXT PRIMARY KEY, v TEXT NOT NULL); INSERT INTO kv VALUES ('checkpoint', 'step-2-ready');");
      db1.close();
      const db2 = new DatabaseSync(dbPath);
      const row = db2.prepare("SELECT v FROM kv WHERE k = 'checkpoint'").get();
      db2.close();
      assert.equal(row?.v, "step-2-ready");
      return "SQLite 文件写入与重启读取一致";
    });

    await record("SM-3", "本地知识库增量扫描、检索与删除清理", async () => {
      const vaultDir = join(tempRoot, "vault");
      const vault = new Vault(vaultDir, { embedder: null, cachePath: null });
      const { mkdir } = await import("node:fs/promises");
      await mkdir(vaultDir, { recursive: true });
      await writeFile(join(vaultDir, "smoke.md"), "Zoo World 架构验收与本地知识库索引测试", "utf8");
      const first = await vault.refresh();
      assert.equal(first.count, 1);
      const hits = await vault.searchHybrid("知识库索引");
      assert.equal(hits[0]?.name, "smoke.md");
      await rm(join(vaultDir, "smoke.md"));
      const afterDelete = await vault.refresh();
      assert.equal(afterDelete.count, 0);
      return "扫描/检索/删除闭环通过";
    });

    await record("SM-4", "本地文本写入回读校验", async () => {
      const file = join(tempRoot, "roundtrip.txt");
      await writeFile(file, "ZooWorld-Smoke-OK", "utf8");
      assert.equal(await readFile(file, "utf8"), "ZooWorld-Smoke-OK");
      return "文件读写一致";
    });
  } finally {
    await rm(tempRoot, { recursive: true, force: true });
  }

  const passed = results.filter((r) => r.ok).length;
  const failed = results.length - passed;
  const jsonMode = process.argv.includes("--json");

  if (jsonMode) {
    console.log(JSON.stringify({
      ok: failed === 0,
      checkedAt: new Date().toISOString(),
      automated: { passed, failed, results },
      manualRealMachineChecklist: MANUAL_REAL_MACHINE_CHECKLIST,
    }, null, 2));
  } else {
    console.log(`[zoo-smoke] 自动化能力冒烟：${passed}/${results.length} 通过`);
    for (const r of results) {
      console.log(`  [${r.ok ? "PASS" : "FAIL"}] ${r.id} ${r.label} (${r.durationMs}ms) — ${r.detail}`);
    }
    console.log("\n[zoo-smoke] 仍需实机/人工交互核验项（未由本脚本代验）：");
    for (const item of MANUAL_REAL_MACHINE_CHECKLIST) {
      console.log(`  [ ] ${item.id} [${item.area}] ${item.check}`);
    }
  }
  process.exit(failed === 0 ? 0 : 1);
}

await runCapabilitySmoke();
