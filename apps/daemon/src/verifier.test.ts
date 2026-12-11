import { mkdtempSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import assert from "node:assert/strict";
import { verifyProbes } from "./verifier.ts";
import type { GoalProbeSpec } from "../../../packages/protocol/src/index.ts";

const root = mkdtempSync(join(tmpdir(), "aster-verifier-"));
const outside = mkdtempSync(join(tmpdir(), "aster-verifier-outside-"));
const sibling = `${root}-evil`;
mkdirSync(join(root, "output"), { recursive: true });
mkdirSync(sibling, { recursive: true });
writeFileSync(join(root, "output", "ok.txt"), "发布完成\n版本号 1.2.3\n", "utf8");
writeFileSync(join(root, "output", "result.json"), JSON.stringify({ build: { status: "ok", retries: 2 }, items: [{ ok: true }] }), "utf8");
writeFileSync(join(root, "output", "bad.json"), "{not-json", "utf8");
writeFileSync(join(root, "big.txt"), "x".repeat(256 * 1024 + 10), "utf8");
writeFileSync(join(outside, "secret.txt"), "OUTSIDE_SECRET", "utf8");
writeFileSync(join(sibling, "secret.txt"), "SIBLING_SECRET", "utf8");
const siblingName = sibling.split(/[\\/]/).filter(Boolean).pop()!;

function spec(partial: Partial<GoalProbeSpec> & Pick<GoalProbeSpec, "kind" | "path">, id = "p1"): GoalProbeSpec {
  return { id, ...partial };
}

test("verifier passes declarative file, text and JSON checks", () => {
  const results = verifyProbes(root, [
    spec({ kind: "file_exists", path: "output/ok.txt" }, "exists"),
    spec({ kind: "file_contains", path: "output/ok.txt", contains: ["发布完成", "版本号"] }, "contains"),
    spec({ kind: "json_path_equals", path: "output/result.json", jsonPath: "build.status", expected: "ok" }, "json"),
    spec({ kind: "json_path_equals", path: "output/result.json", jsonPath: "items[0].ok", expected: true }, "json-array"),
  ]);
  assert.deepEqual(results.map((item) => item.status), ["pass", "pass", "pass", "pass"], JSON.stringify(results));
});

test("verifier reports mismatches without leaking expected or file content", () => {
  const results = verifyProbes(root, [
    spec({ kind: "file_contains", path: "output/ok.txt", contains: ["发布完成", "不存在的验收词 SECRET_EXPECTED"] }, "missing-text"),
    spec({ kind: "json_path_equals", path: "output/result.json", jsonPath: "build.status", expected: "failed" }, "json-mismatch"),
    spec({ kind: "json_path_equals", path: "output/bad.json", jsonPath: "x", expected: 1 }, "json-invalid"),
    spec({ kind: "json_path_equals", path: "output/result.json", jsonPath: "build.missing", expected: 1 }, "json-missing"),
  ]);
  assert.deepEqual(results.map((item) => item.status), ["fail", "fail", "fail", "fail"]);
  assert.equal(results[0]!.code, "MISSING_TEXT");
  assert.equal(results[1]!.code, "JSON_VALUE_MISMATCH");
  assert.equal(results[2]!.code, "JSON_INVALID");
  assert.equal(results[3]!.code, "JSON_PATH_MISSING");
  const text = JSON.stringify(results);
  assert.ok(!text.includes("SECRET_EXPECTED"), "expected text must not be echoed");
  assert.ok(!text.includes("发布完成"), "file content must not be echoed");
});

test("verifier rejects path escapes, absolute paths, UNC and non-regular files", () => {
  const results = verifyProbes(root, [
    spec({ kind: "file_exists", path: "../aster-verifier-outside-secret.txt" }, "dotdot"),
    spec({ kind: "file_exists", path: `../${siblingName}/secret.txt` }, "same-prefix"),
    spec({ kind: "file_exists", path: "C:\\Windows\\win.ini" }, "drive"),
    spec({ kind: "file_exists", path: "\\\\server\\share\\x.txt" }, "unc"),
    spec({ kind: "file_exists", path: "output" }, "directory"),
  ]);
  assert.deepEqual(results.map((item) => item.status), ["fail", "fail", "fail", "fail", "fail"]);
  assert.equal(results[0]!.code, "PATH_ESCAPE");
  assert.equal(results[1]!.code, "PATH_ESCAPE");
  assert.equal(results[2]!.code, "PATH_ESCAPE");
  assert.equal(results[3]!.code, "PATH_ESCAPE");
  assert.equal(results[4]!.code, "NOT_REGULAR_FILE");
});

test("verifier rejects symbolic links that point outside", (t) => {
  const link = join(root, "outside-link.txt");
  try {
    symlinkSync(join(outside, "secret.txt"), link, "file");
  } catch (error) {
    t.diagnostic(`symlink creation skipped: ${error instanceof Error ? error.message : String(error)}`);
    t.skip("Windows did not allow file symlink creation; this case was not executed");
    return;
  }
  const results = verifyProbes(root, [spec({ kind: "file_exists", path: "outside-link.txt" }, "symlink")]);
  assert.equal(results[0]!.status, "fail", JSON.stringify(results[0]));
  assert.equal(results[0]!.code, "SYMLINK_REJECTED", JSON.stringify(results[0]));
});

test("verifier rejects junctions whose target is outside the workspace", (t) => {
  const junction = join(root, "outside-dir");
  try {
    symlinkSync(outside, junction, "junction");
  } catch (error) {
    t.diagnostic(`junction creation skipped: ${error instanceof Error ? error.message : String(error)}`);
    t.skip("Windows did not allow junction creation; this case was not executed");
    return;
  }
  const results = verifyProbes(root, [spec({ kind: "file_exists", path: "outside-dir/secret.txt" }, "junction")]);
  assert.equal(results[0]!.status, "fail", JSON.stringify(results[0]));
  assert.ok(["SYMLINK_REJECTED", "PATH_ESCAPE"].includes(results[0]!.code ?? ""), JSON.stringify(results[0]));
});

test("verifier bounds content reads at 256KiB", () => {
  const results = verifyProbes(root, [
    spec({ kind: "file_contains", path: "big.txt", contains: ["x"] }, "big"),
    spec({ kind: "file_exists", path: "big.txt" }, "big-exists"),
  ]);
  assert.equal(results[0]!.status, "fail");
  assert.equal(results[0]!.code, "FILE_TOO_LARGE");
  assert.equal(results[1]!.status, "fail");
  assert.equal(results[1]!.code, "FILE_TOO_LARGE");
});

test("verifier treats a missing workspace as unverifiable, not pass", () => {
  const results = verifyProbes(join(root, "missing-workspace"), [
    spec({ kind: "file_exists", path: "a.txt" }, "missing-root"),
  ]);
  assert.equal(results[0]!.status, "unverifiable");
  assert.equal(results[0]!.code, "WORKSPACE_UNAVAILABLE");
});

test.after(() => {
  try { rmSync(root, { recursive: true, force: true }); } catch { /* Windows file locks. */ }
  try { rmSync(sibling, { recursive: true, force: true }); } catch { /* Windows file locks. */ }
  try { rmSync(outside, { recursive: true, force: true }); } catch { /* Windows file locks. */ }
});
