import { spawnSync } from "node:child_process";
import { linkSync, existsSync, mkdirSync, mkdtempSync, readdirSync, symlinkSync, writeFileSync } from "node:fs";
import { rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import assert from "node:assert/strict";
import {
  acquireWorkspaceLease,
  acquireWorkspaceLeasesWithWait,
  acquireWorkspaceLeases,
  activeWorkspaceLeaseSnapshot,
  assertReadonlyWorkspaceUsable,
  assertWorkspacePathSafe,
  canonicalWorkspacePath,
  inspectPermissionPath,
  prepareWorkspace,
  resetWorkspaceLeasesForTest,
  workspacePathKey,
} from "./workspaces.ts";

const base = mkdtempSync(join(tmpdir(), "aster-workspace-scan-"));
const outside = mkdtempSync(join(tmpdir(), "aster-workspace-outside-"));
writeFileSync(join(outside, "secret-outside.txt"), "OUTSIDE_SECRET", "utf8");
mkdirSync(join(outside, "child"), { recursive: true });
writeFileSync(join(outside, "child", "ok.txt"), "OUTSIDE_CHILD", "utf8");

let sequence = 0;
function freshRoot(): string {
  const dir = join(base, `case-${++sequence}`);
  mkdirSync(dir, { recursive: true });
  return dir;
}

function makeJunction(target: string, linkPath: string, t: { skip: (reason?: string) => void }): boolean {
  try {
    symlinkSync(target, linkPath, "junction");
    return true;
  } catch (error) {
    t.skip(`系统不允许创建 junction：${error instanceof Error ? error.message : String(error)}`);
    return false;
  }
}

test.after(async () => {
  resetWorkspaceLeasesForTest();
  await rm(base, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
  await rm(outside, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
});

test("普通目录通过校验并返回真实路径与扫描数量", async () => {
  const root = freshRoot();
  const project = join(root, "project");
  mkdirSync(join(project, "sub"), { recursive: true });
  writeFileSync(join(project, "a.txt"), "A", "utf8");
  writeFileSync(join(project, "sub", "b.txt"), "B", "utf8");

  const result = await assertReadonlyWorkspaceUsable(root, project);
  assert.equal(result.ok, true);
  if (!result.ok) return;
  assert.equal(result.realWorkspace.toLowerCase(), canonicalWorkspacePath(project));
  assert.ok(result.scannedEntries >= 3, `scanned=${result.scannedEntries}`);
});

test("不存在的只读目录失败关闭", async () => {
  const root = freshRoot();
  const result = await assertReadonlyWorkspaceUsable(root, join(root, "missing"));
  assert.equal(result.ok, false);
  if (result.ok) return;
  assert.equal(result.code, "WORKSPACE_UNAVAILABLE");
});

test("只读目录真实路径超出根目录时拒绝", async () => {
  const root = freshRoot();
  const result = await assertReadonlyWorkspaceUsable(root, outside);
  assert.equal(result.ok, false);
  if (result.ok) return;
  assert.ok(["WORKSPACE_ESCAPE", "WORKSPACE_UNAVAILABLE"].includes(result.code), result.code);
});

test("cwd 本身是 junction 时拒绝（真实路径越界与路径分量两条路径）", async (t) => {
  const root = freshRoot();
  const project = join(root, "project");
  mkdirSync(project, { recursive: true });
  if (!makeJunction(outside, join(project, "link-out"), t)) return;

  const asCwd = await assertReadonlyWorkspaceUsable(root, join(project, "link-out"));
  assert.equal(asCwd.ok, false);
  if (!asCwd.ok) assert.ok(["WORKSPACE_ESCAPE", "WORKSPACE_LINK"].includes(asCwd.code), asCwd.code);

  const scanned = await assertReadonlyWorkspaceUsable(root, project);
  assert.equal(scanned.ok, false);
  if (!scanned.ok) {
    assert.equal(scanned.code, "WORKSPACE_LINK");
    assert.match(scanned.path ?? "", /link-out/);
  }
});

test("父目录是 junction 的只读目录拒绝", async (t) => {
  const root = freshRoot();
  const project = join(root, "project");
  mkdirSync(project, { recursive: true });
  if (!makeJunction(outside, join(project, "link-out"), t)) return;

  const result = await assertReadonlyWorkspaceUsable(root, join(project, "link-out", "child"));
  assert.equal(result.ok, false);
  if (!result.ok) assert.ok(["WORKSPACE_ESCAPE", "WORKSPACE_LINK"].includes(result.code), result.code);
});

test("授权根目录本身是 junction 时拒绝", async (t) => {
  const root = freshRoot();
  mkdirSync(join(root, "real-project"), { recursive: true });
  const linkedRoot = join(base, `linked-root-${++sequence}`);
  if (!makeJunction(join(root, "real-project"), linkedRoot, t)) return;

  const result = await assertReadonlyWorkspaceUsable(linkedRoot, linkedRoot);
  assert.equal(result.ok, false);
  if (!result.ok) assert.equal(result.code, "WORKSPACE_LINK");
});

test("工作区内文件符号链接拒绝", async (t) => {
  const root = freshRoot();
  const project = join(root, "project");
  mkdirSync(project, { recursive: true });
  writeFileSync(join(project, ".env"), "SECRET", "utf8");
  try {
    symlinkSync(join(project, ".env"), join(project, "alias.txt"), "file");
  } catch (error) {
    t.skip(`系统不允许创建文件符号链接：${error instanceof Error ? error.message : String(error)}`);
    return;
  }

  const result = await assertReadonlyWorkspaceUsable(root, project);
  assert.equal(result.ok, false);
  if (!result.ok) {
    assert.equal(result.code, "WORKSPACE_LINK");
    assert.match(result.path ?? "", /alias\.txt/);
  }
});

test("工作区内多硬链接文件拒绝", async () => {
  const root = freshRoot();
  const project = join(root, "project");
  mkdirSync(project, { recursive: true });
  writeFileSync(join(project, ".env"), "SECRET", "utf8");
  linkSync(join(project, ".env"), join(project, "notes.txt"));

  const result = await assertReadonlyWorkspaceUsable(root, project);
  assert.equal(result.ok, false);
  if (!result.ok) {
    assert.equal(result.code, "WORKSPACE_HARDLINK");
    assert.match(result.path ?? "", /notes\.txt|\.env/);
  }
});

test("扫描条目超限时失败关闭", async () => {
  const root = freshRoot();
  const project = join(root, "project");
  mkdirSync(project, { recursive: true });
  for (let index = 0; index < 6; index += 1) writeFileSync(join(project, `f${index}.txt`), "x", "utf8");

  const result = await assertReadonlyWorkspaceUsable(root, project, { maxEntries: 3 });
  assert.equal(result.ok, false);
  if (!result.ok) assert.equal(result.code, "WORKSPACE_SCAN_LIMIT");
});

test("扫描目录读取异常失败关闭", async () => {
  const root = freshRoot();
  // 用一个普通文件冒充“目录”：realpath 存在，但 opendir 会失败。
  const fake = join(root, "not-a-dir");
  writeFileSync(fake, "x", "utf8");
  const result = await assertReadonlyWorkspaceUsable(root, fake);
  assert.equal(result.ok, false);
  if (!result.ok) assert.ok(["WORKSPACE_NOT_DIR", "WORKSPACE_SCAN_ERROR", "WORKSPACE_UNAVAILABLE"].includes(result.code), result.code);
});

test("租约：读读并行、写写并行，读写互斥", () => {
  resetWorkspaceLeasesForTest();
  const root = freshRoot();
  const project = join(root, "project");
  mkdirSync(project, { recursive: true });

  const read1 = acquireWorkspaceLease(project, "read", "r1");
  const read2 = acquireWorkspaceLease(project, "read", "r2");
  assert.equal(read1.ok, true);
  assert.equal(read2.ok, true);

  const writeConflict = acquireWorkspaceLease(project, "write", "w1");
  assert.equal(writeConflict.ok, false);
  if (!writeConflict.ok) assert.match(writeConflict.error, /范围重叠/);

  if (read1.ok) read1.lease.release();
  if (read2.ok) read2.lease.release();

  const write1 = acquireWorkspaceLease(project, "write", "w1");
  const write2 = acquireWorkspaceLease(project, "write", "w2");
  assert.equal(write1.ok, true);
  assert.equal(write2.ok, true);
  const readConflict = acquireWorkspaceLease(project, "read", "r3");
  assert.equal(readConflict.ok, false);

  if (write1.ok) write1.lease.release();
  if (write2.ok) write2.lease.release();
  const readAfterRelease = acquireWorkspaceLease(project, "read", "r4");
  assert.equal(readAfterRelease.ok, true);
  if (readAfterRelease.ok) readAfterRelease.lease.release();
});

test("租约：祖先/后代范围互斥，不同目录互不影响", () => {
  resetWorkspaceLeasesForTest();
  const root = freshRoot();
  const parent = join(root, "parent");
  const child = join(parent, "child");
  const sibling = join(root, "sibling");
  mkdirSync(child, { recursive: true });
  mkdirSync(sibling, { recursive: true });

  const writeParent = acquireWorkspaceLease(parent, "write", "wp");
  assert.equal(writeParent.ok, true);
  const readChild = acquireWorkspaceLease(child, "read", "rc");
  assert.equal(readChild.ok, false);
  if (!readChild.ok) assert.match(readChild.error, /范围重叠/);

  const readSibling = acquireWorkspaceLease(sibling, "read", "rs");
  assert.equal(readSibling.ok, true);

  if (writeParent.ok) writeParent.lease.release();
  if (readSibling.ok) readSibling.lease.release();

  const readParent = acquireWorkspaceLease(parent, "read", "rp");
  const writeChild = acquireWorkspaceLease(child, "write", "wc");
  assert.equal(readParent.ok, true);
  assert.equal(writeChild.ok, false);
  if (readParent.ok) readParent.lease.release();
});

test("租约：未存在的尾部路径规范化到最近存在祖先", () => {
  resetWorkspaceLeasesForTest();
  const root = freshRoot();
  const project = join(root, "project");
  mkdirSync(project, { recursive: true });

  const lease = acquireWorkspaceLease(join(project, "not-created", "deep"), "read", "future");
  assert.equal(lease.ok, true);
  const write = acquireWorkspaceLease(project, "write", "w");
  assert.equal(write.ok, false);
  if (lease.ok) lease.lease.release();
  const retry = acquireWorkspaceLease(project, "write", "w2");
  assert.equal(retry.ok, true);
  if (retry.ok) retry.lease.release();
});

test("租约：junction 词法路径与真实路径互相冲突", async (t) => {
  resetWorkspaceLeasesForTest();
  const root = freshRoot();
  const project = join(root, "project");
  mkdirSync(project, { recursive: true });
  if (!makeJunction(project, join(root, "link-in"), t)) return;

  const read = acquireWorkspaceLease(join(root, "link-in"), "read", "via-link");
  assert.equal(read.ok, true);
  const write = acquireWorkspaceLease(project, "write", "real");
  assert.equal(write.ok, false, "同一真实目录的 junction 词法路径必须与真实路径冲突");
  if (read.ok) read.lease.release();
});

test("路径守卫：允许真实子目录与尚不存在的尾部，拒绝越界和中间 junction", (t) => {
  const root = freshRoot();
  const real = join(root, "real");
  mkdirSync(join(real, "sub"), { recursive: true });
  writeFileSync(join(real, "sub", "a.txt"), "A", "utf8");
  if (!makeJunction(real, join(root, "link-mid"), t)) return;

  const okDir = assertWorkspacePathSafe(root, join(real, "sub"), { requireDirectory: true });
  assert.equal(okDir.ok, true);

  const missing = assertWorkspacePathSafe(root, join(real, "not-created", "x.txt"), { allowMissing: true });
  assert.equal(missing.ok, true);

  const escape = assertWorkspacePathSafe(root, outside, { allowMissing: true });
  assert.equal(escape.ok, false);
  if (!escape.ok) assert.equal(escape.code, "WORKSPACE_ESCAPE");

  const link = assertWorkspacePathSafe(root, join(root, "link-mid", "sub"), { requireDirectory: true });
  assert.equal(link.ok, false);
  if (!link.ok) assert.equal(link.code, "WORKSPACE_LINK");

  const notDir = assertWorkspacePathSafe(root, join(real, "sub", "a.txt", "child"), { allowMissing: true });
  assert.equal(notDir.ok, false);
  if (!notDir.ok) assert.equal(notDir.code, "WORKSPACE_NOT_DIR");
});

test("prepare：来源根/中间 junction 与多硬链接文件在任何复制前失败关闭", async (t) => {
  const root = freshRoot();
  writeFileSync(join(root, "keep.txt"), "KEEP", "utf8");
  mkdirSync(join(root, "normal"), { recursive: true });
  writeFileSync(join(root, "normal", "a.txt"), "A", "utf8");
  if (!makeJunction(outside, join(root, "src-link"), t)) return;
  if (!makeJunction(join(root, "normal"), join(root, "mid-link"), t)) return;

  await assert.rejects(
    prepareWorkspace(root, { goalId: "g-root-link", stepId: "s1", attempt: 1, sourceWorkspace: "src-link" }),
    /WORKSPACE_LINK/,
  );
  assert.equal(existsSync(join(root, ".aster-workspaces", "g-root-link", "baseline")), false);

  await assert.rejects(
    prepareWorkspace(root, { goalId: "g-mid-link", stepId: "s1", attempt: 1, sourceWorkspace: "mid-link" }),
    /WORKSPACE_LINK/,
  );

  const hardRoot = freshRoot();
  mkdirSync(join(hardRoot, "hard"), { recursive: true });
  writeFileSync(join(outside, "hard-source.txt"), "OUTSIDE_HARD", "utf8");
  linkSync(join(outside, "hard-source.txt"), join(hardRoot, "hard", "secret.txt"));
  await assert.rejects(
    prepareWorkspace(hardRoot, { goalId: "g-hard", stepId: "s1", attempt: 1, sourceWorkspace: "hard" }),
    /多硬链接/,
  );
  assert.equal(existsSync(join(hardRoot, ".aster-workspaces", "g-hard", "baseline")), false);
  assert.deepEqual(readdirSync(join(hardRoot, ".aster-workspaces", "g-hard")), [], "失败时不得留下 baseline.tmp 半成品");

  const prepared = await prepareWorkspace(root, { goalId: "g-ok", stepId: "s1", attempt: 1, sourceWorkspace: "normal" });
  assert.equal(prepared.fileCount, 1);
});

test("多路径租约：一条冲突时整批不登记，成功时一起登记并一起释放", () => {
  resetWorkspaceLeasesForTest();
  const root = freshRoot();
  mkdirSync(join(root, "mix"), { recursive: true });
  mkdirSync(join(root, ".aster-workspaces"), { recursive: true });

  const holder = acquireWorkspaceLease(join(root, "mix"), "write", "holder");
  assert.equal(holder.ok, true);
  const before = activeWorkspaceLeaseSnapshot().length;
  const blocked = acquireWorkspaceLeases([
    { target: join(root, ".aster-workspaces"), mode: "write", label: "managed" },
    { target: join(root, "mix"), mode: "read", label: "source" },
  ]);
  assert.equal(blocked.ok, false);
  assert.equal(activeWorkspaceLeaseSnapshot().length, before, "失败批次不能残留已检查通过的租约");
  const probe = acquireWorkspaceLease(join(root, ".aster-workspaces"), "read", "probe");
  assert.equal(probe.ok, true, "托管目录不应被失败批次占用");
  if (probe.ok) probe.lease.release();
  if (holder.ok) holder.lease.release();

  const batch = acquireWorkspaceLeases([
    { target: join(root, ".aster-workspaces"), mode: "write", label: "managed" },
    { target: join(root, "mix"), mode: "read", label: "source" },
  ]);
  assert.equal(batch.ok, true);
  assert.equal(activeWorkspaceLeaseSnapshot().length, 2);
  if (batch.ok) batch.lease.release();
  assert.equal(activeWorkspaceLeaseSnapshot().length, 0);
  resetWorkspaceLeasesForTest();
});

test("租约：有界握等在写者释放后继续，保留租约不等待，超时失败关闭", async () => {
  resetWorkspaceLeasesForTest();
  const root = freshRoot();
  const project = join(root, "project");
  mkdirSync(project, { recursive: true });
  const plans = [{ target: project, mode: "read" as const, label: "工作区准备来源 w1" }];

  // 1) 活跃写者 120ms 后释放：等待后必须成功。
  const writer = acquireWorkspaceLease(project, "write", "写入轮次 t1");
  assert.equal(writer.ok, true);
  if (writer.ok) setTimeout(() => writer.lease.release(), 120);
  const waited = await acquireWorkspaceLeasesWithWait(plans, 5_000);
  assert.equal(waited.ok, true);
  assert.equal(waited.waited, true);
  if (waited.ok) waited.lease.release();

  // 2) 保留租约（退出未确认）不会自己释放：立即失败关闭，不空等。
  const tainted = acquireWorkspaceLease(project, "write", "写入轮次 t2");
  assert.equal(tainted.ok, true);
  if (tainted.ok) tainted.lease.retain("上一轮次 t2 的进程退出未确认，租约保留到该进程退出被确认");
  const startedAt = Date.now();
  const blocked = await acquireWorkspaceLeasesWithWait(plans, 5_000);
  const elapsed = Date.now() - startedAt;
  assert.equal(blocked.ok, false);
  if (!blocked.ok) {
    assert.equal(blocked.retained, true);
    assert.equal(blocked.waited, false);
    assert.match(blocked.error, /进程退出未确认/);
  }
  assert.ok(elapsed < 1_000, `保留租约不应等待：${elapsed}ms`);

  // 3) 一直不释放：超时后失败关闭并说明等待过。
  const stuck = acquireWorkspaceLease(project, "write", "写入轮次 t3");
  if (tainted.ok) tainted.lease.release();
  const timeoutAt = Date.now();
  const timedOut = await acquireWorkspaceLeasesWithWait(plans, 200);
  const timeoutElapsed = Date.now() - timeoutAt;
  assert.equal(timedOut.ok, false);
  if (!timedOut.ok) {
    assert.equal(timedOut.waited, true);
    assert.match(timedOut.error, /超时/);
  }
  assert.ok(timeoutElapsed >= 150, `应等待到超时：${timeoutElapsed}ms`);
  if (stuck.ok) stuck.lease.release();
  resetWorkspaceLeasesForTest();
});

test("租约：retain 保留的租约带着原因继续阻止相反模式直到进程退出确认", () => {
  resetWorkspaceLeasesForTest();
  const root = freshRoot();
  const project = join(root, "project");
  mkdirSync(project, { recursive: true });

  const turn = acquireWorkspaceLease(project, "write", "写入轮次 t1（槽 w1）");
  assert.equal(turn.ok, true);
  if (!turn.ok) return;
  turn.lease.retain("上一轮次 t1 的进程退出未确认，租约保留到该进程退出被确认");

  const snapshot = activeWorkspaceLeaseSnapshot();
  assert.equal(snapshot.length, 1);
  assert.match(String(snapshot[0].note), /进程退出未确认/);

  // prepare 来源复制采用读租约：被保留的写租约必须继续挡住它，且错误信息要说清原因。
  const prepareSource = acquireWorkspaceLeases([
    { target: join(root, ".aster-workspaces"), mode: "write", label: "工作区准备 p1" },
    { target: project, mode: "read", label: "工作区准备来源 p1" },
  ]);
  assert.equal(prepareSource.ok, false);
  if (!prepareSource.ok) {
    assert.match(prepareSource.error, /范围重叠/);
    assert.match(prepareSource.error, /工作区准备来源 p1/);
    assert.match(prepareSource.error, /进程退出未确认/);
  }
  assert.equal(activeWorkspaceLeaseSnapshot().length, 1, "失败批次不得登记托管目录写租约");

  // 保留不改变同模式语义，也不阻止其他目录。
  const otherWrite = acquireWorkspaceLease(project, "write", "写入轮次 t2（槽 w2）");
  assert.equal(otherWrite.ok, true);
  if (otherWrite.ok) otherWrite.lease.release();

  turn.lease.release();
  const afterRelease = acquireWorkspaceLease(project, "read", "工作区准备来源 p2");
  assert.equal(afterRelease.ok, true);
  if (afterRelease.ok) afterRelease.lease.release();
  resetWorkspaceLeasesForTest();
});

test("租约：无其他活跃句柄的真实子进程也会在超时后返回失败（N1 回归）", () => {
  const childPath = fileURLToPath(new URL("./fixtures/lease-timeout-child.mjs", import.meta.url));
  const startedAt = Date.now();
  // 子进程自己持有写租约并等待读租约超时；测试运行器的句柄不能替它保活。
  const child = spawnSync(process.execPath, ["--experimental-strip-types", childPath], {
    encoding: "utf8",
    timeout: 15_000,
    windowsHide: true,
  });
  const elapsed = Date.now() - startedAt;
  assert.equal(child.error, undefined, `子进程启动失败：${child.error?.message}`);
  assert.equal(
    child.status,
    0,
    `子进程必须自己结算并成功退出（unref 计时器会让它在结算前退出）；`
    + `status=${child.status} signal=${child.signal}\nstdout=${child.stdout}\nstderr=${child.stderr}`,
  );
  assert.match(child.stdout, /PASS lease-timeout-child/);
  assert.match(child.stdout, /ok=false waited=true retained=false/);
  assert.ok(elapsed < 10_000, `回归子进程耗时异常：${elapsed}ms`);
});

// B1：新建文件必须返回完整目标路径并保留大小写；创建前后 key 一致。
test("missing top-level file keeps the full target path and a stable platform key", () => {
  const root = freshRoot();
  const before = inspectPermissionPath(root, root, "NewFile.md", { allowMissing: true });
  assert.equal(before.ok, true);
  assert.equal(before.existing, false);
  assert.ok(before.realPath, "realPath required");
  assert.ok(before.realPath!.endsWith("NewFile.md"), String(before.realPath));
  assert.ok(before.pathKey, "pathKey required");

  writeFileSync(join(root, "NewFile.md"), "x", "utf8");
  const after = inspectPermissionPath(root, root, "NewFile.md");
  assert.equal(after.ok, true);
  assert.equal(after.existing, true);
  assert.equal(after.pathKey, before.pathKey);
  assert.equal(after.realPath, before.realPath);
});

test("missing nested file keeps every remaining segment and the target file name", () => {
  const root = freshRoot();
  const before = inspectPermissionPath(root, root, "created/new.txt", { allowMissing: true });
  assert.equal(before.ok, true);
  assert.equal(before.existing, false);
  assert.ok(/created[\\/]new\.txt$/.test(before.realPath ?? ""), String(before.realPath));
  assert.ok(before.pathKey, "pathKey required");

  mkdirSync(join(root, "created"), { recursive: true });
  writeFileSync(join(root, "created", "new.txt"), "v1", "utf8");
  const after = inspectPermissionPath(root, root, "created/new.txt");
  assert.equal(after.ok, true);
  assert.equal(after.pathKey, before.pathKey);
  assert.equal(after.realPath, before.realPath);
});

test("platform path keys: Windows folds case and separators, POSIX keeps case and backslashes", () => {
  assert.equal(workspacePathKey("C:\\\\Work\\\\A.TXT", "win32"), workspacePathKey("c:/work/a.txt", "win32"));
  assert.equal(workspacePathKey(String.raw`\\Server\Share\A.TXT`, "win32"), String.raw`\\server\share\a.txt`);
  assert.notEqual(workspacePathKey("/ws/A.txt", "linux"), workspacePathKey("/ws/a.txt", "linux"));
  assert.notEqual(workspacePathKey("/ws/a\\\\b.txt", "linux"), workspacePathKey("/ws/a/b.txt", "linux"));
});

// I2：敏感文件/凭据目录必须继续人工确认。
test("sensitive files and credential directories always ask", () => {
  const root = freshRoot();
  for (const rel of [
    ".npmrc", ".netrc", ".git-credentials", ".env.local", "id_rsa", "id_ed25519",
    "cert.pem", "private.key", "bundle.p12", ".ssh/id_rsa", ".aws/credentials",
    ".kube/config", ".git/config", ".config/gh/hosts.yml",
    // 大小写变体同样命中
    ".NPMRC", ".ENV", "ID_RSA", "A.PEM", ".SSH/ID_RSA", ".AWS/Credentials", ".KUBE/Config", ".GIT/Config",
  ]) {
    const check = inspectPermissionPath(root, root, rel);
    assert.equal(check.ok, false, rel);
    assert.equal(check.code, "SENSITIVE", rel);
  }
  for (const rel of ["notes.txt", "src/app.ts", "README.md"]) {
    assert.equal(inspectPermissionPath(root, root, rel, { allowMissing: true }).ok, true, rel);
  }
});
