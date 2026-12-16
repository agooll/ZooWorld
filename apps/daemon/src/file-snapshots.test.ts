import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { buildActionDryRunPreview, FileSnapshotStore } from "./file-snapshots.ts";

test("FileSnapshotStore captures non-Git files and restores overwrites, deletions, and new files", async (t) => {
  const workDir = await mkdtemp(join(tmpdir(), "zoo-snap-work-"));
  const snapDir = await mkdtemp(join(tmpdir(), "zoo-snap-store-"));
  t.after(async () => {
    await rm(workDir, { recursive: true, force: true });
    await rm(snapDir, { recursive: true, force: true });
  });

  const existingFile = join(workDir, "report.txt");
  const createdLaterFile = join(workDir, "new-output.txt");
  await writeFile(existingFile, "原始正文 v1", "utf8");

  const store = new FileSnapshotStore(snapDir, { maxSnapshots: 2 });
  const snap = await store.captureSnapshot([existingFile, createdLaterFile], "batch_edit");
  assert.equal(snap.files.length, 2);
  assert.equal(snap.files[0]?.existed, true);
  assert.equal(snap.files[1]?.existed, false);

  // 模拟误改与新建文件
  await writeFile(existingFile, "被误覆盖的错误内容", "utf8");
  await writeFile(createdLaterFile, "不应该保留的临时产物", "utf8");

  // 一键回滚快照
  const rollback = await store.restoreSnapshot(snap.id);
  assert.equal(rollback.restored.length, 1);
  assert.equal(rollback.deleted.length, 1);
  assert.equal(await readFile(existingFile, "utf8"), "原始正文 v1");
  await assert.rejects(readFile(createdLaterFile, "utf8"));

  // 超出 maxSnapshots 自动裁剪旧快照
  await store.captureSnapshot([existingFile], "s2");
  await store.captureSnapshot([existingFile], "s3");
  const listed = await store.listSnapshots();
  assert.equal(listed.length, 2);
});

test("buildActionDryRunPreview previews file ops, email drafts, and broadcasts with DLP scan and zero side effects", async (t) => {
  const workDir = await mkdtemp(join(tmpdir(), "zoo-dryrun-"));
  t.after(() => rm(workDir, { recursive: true, force: true }));
  const target = join(workDir, "keep-me.txt");
  await writeFile(target, "still here", "utf8");

  const filePreview = await buildActionDryRunPreview({
    kind: "batch_file_op",
    operations: [{ op: "delete", path: target }],
  });
  assert.equal(filePreview.dryRun, true);
  assert.equal(filePreview.sideEffectsApplied, false);
  assert.ok(filePreview.warnings.some((w) => w.includes("快照")));
  // 零副作用：原文件完好无损
  assert.equal(await readFile(target, "utf8"), "still here");

  const emailPreview = await buildActionDryRunPreview({
    kind: "email_send",
    to: ["boss@example.com"],
    subject: "密钥同步",
    body: "我的手机是 13900001234，API 密钥 sk-proj-1234567890abcdefghijklmnop",
  });
  assert.equal(emailPreview.dlpFindingsCount, 2);
  assert.ok(emailPreview.warnings.some((w) => w.includes("草稿箱")));
  assert.ok(!String(emailPreview.items[0]?.preview ?? "").includes("13900001234"));

  const broadcastPreview = await buildActionDryRunPreview({
    kind: "channel_broadcast",
    channel: "feishu",
    targets: ["room-1", "room-2"],
    message: "公告：今晚 10 点维护",
  });
  assert.equal(broadcastPreview.items.length, 2);
  assert.ok(broadcastPreview.warnings.some((w) => w.includes("2 个外部目标")));
});
