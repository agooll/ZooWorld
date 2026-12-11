import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import test from "node:test";
import { FolderWatcherManager, matchesWatchPattern, resolveWatchDirectory } from "./folder-watcher.ts";

test("matchesWatchPattern filters ignored dirs, temp files and supports wildcard lists", () => {
  assert.equal(matchesWatchPattern("invoices/2026-q4.pdf", "*.pdf, *.xlsx"), true);
  assert.equal(matchesWatchPattern("notes.txt", "*.pdf, *.xlsx"), false);
  assert.equal(matchesWatchPattern(".git/objects/ab", ""), false);
  assert.equal(matchesWatchPattern("node_modules/pkg/index.js", ""), false);
  assert.equal(matchesWatchPattern("~$temp.docx", "*.docx"), false);
  assert.equal(matchesWatchPattern("download.crdownload", ""), false);
});

test("resolveWatchDirectory permits workspace subdirectories and blocks system/credential dirs", () => {
  const base = mkdtempSync(join(tmpdir(), "aster-watch-base-"));
  try {
    mkdirSync(join(base, "inbox"), { recursive: true });
    const ok = resolveWatchDirectory(base, "inbox");
    assert.equal(ok.ok, true);

    const badCred = resolveWatchDirectory(base, "~/.ssh");
    assert.equal(badCred.ok, false);

    const badRoot = resolveWatchDirectory(base, "/");
    assert.equal(badRoot.ok, false);
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

test("FolderWatcherManager debounces new file events and stops cleanly on disposeAll", async () => {
  const dir = mkdtempSync(join(tmpdir(), "aster-watch-live-"));
  const triggered: Array<{ routineId: string; events: Array<{ kind: string; relativePath: string }> }> = [];
  const manager = new FolderWatcherManager({
    workspace: dir,
    debounceMs: 80,
    onTriggered: (payload) => triggered.push(payload),
  });
  try {
    manager.sync([
      { routineId: "r-1", watchPath: ".", watchPattern: "*.pdf, *.txt", watchEvent: "create" },
    ]);
    assert.equal(manager.activeCount(), 1);
    writeFileSync(join(dir, "ignore.log"), "skip");
    writeFileSync(join(dir, "invoice-01.txt"), "hello world");
    await new Promise((resolve) => setTimeout(resolve, 260));
    assert.equal(triggered.length, 1);
    assert.equal(triggered[0]!.routineId, "r-1");
    assert.deepEqual(triggered[0]!.events.map((e) => e.relativePath), ["invoice-01.txt"]);
    assert.equal(triggered[0]!.events[0]!.kind, "create");
  } finally {
    manager.disposeAll();
    assert.equal(manager.activeCount(), 0);
    rmSync(dir, { recursive: true, force: true });
  }
});
