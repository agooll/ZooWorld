import assert from "node:assert/strict";
import test from "node:test";
import { isTurboWorkspaceEdit } from "../src/turbo-tools.ts";

const root = "C:\\workspace";
const edit = {
  kind: "edit", engineKind: "write", verified: true, reusable: false, pathPlatform: "win32",
  path: "C:\\workspace\\src\\index.ts", pathKey: "c:\\workspace\\src\\index.ts",
};

test("Turbo accepts verified OpenCode or Pi edits in the selected workspace", () => {
  assert.equal(isTurboWorkspaceEdit(edit, root, root), true);
  assert.equal(isTurboWorkspaceEdit(edit, `${root}\\src`, root, "src"), true);
  assert.equal(isTurboWorkspaceEdit(edit, `${root}\\src`, root, "other"), false);
  assert.equal(isTurboWorkspaceEdit(edit, root, root, "other"), false);
});

test("Turbo excludes shell, unknown or unverified operations, and multi-target edits", () => {
  for (const overrides of [
    { kind: "shell" }, { engineKind: "rename" }, { verified: false }, { pathKey: "" },
    { paths: [{ path: edit.path, pathKey: edit.pathKey }, { path: "other", pathKey: "other" }] },
  ]) {
    assert.equal(isTurboWorkspaceEdit({ ...edit, ...overrides }, root, root), false);
  }
});

test("Turbo denies sibling, hidden, protected and ambiguous paths", () => {
  for (const path of [
    "C:\\workspace-old\\index.ts", "C:\\workspace\\.git\\hooks\\hook.js",
    "C:\\workspace\\vite.config.ts", "C:\\workspace\\AGENTS.md",
    "C:\\workspace\\src:stream\\index.ts", "C:\\workspace\\src\\..\\index.ts",
  ]) {
    assert.equal(isTurboWorkspaceEdit({ ...edit, path, pathKey: path }, root, root), false, path);
  }
  const posix = { ...edit, pathPlatform: "linux", path: "/repo/Src/index.ts", pathKey: "/repo/Src/index.ts" };
  assert.equal(isTurboWorkspaceEdit(posix, "/repo/Src", "/repo", "Src"), true);
  assert.equal(isTurboWorkspaceEdit(posix, "/repo/src", "/repo", "src"), false);
});
