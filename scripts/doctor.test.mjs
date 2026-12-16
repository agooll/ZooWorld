import assert from "node:assert/strict";
import test from "node:test";
import { formatDoctorReport, parseDoctorArgs, runDoctor } from "./doctor.mjs";

test("parseDoctorArgs parses flags and rootDir", () => {
  const parsed = parseDoctorArgs(["--json", "--strict", "--offline", "--root", "apps/web"]);
  assert.equal(parsed.json, true);
  assert.equal(parsed.strict, true);
  assert.equal(parsed.offline, true);
  assert.ok(parsed.rootDir.endsWith("web"));
});

test("runDoctor reports healthy baseline when critical and optional probes succeed", async () => {
  const report = await runDoctor({
    rootDir: process.cwd(),
    platform: "win32",
    nodeVersion: "v24.12.0",
    env: { ZOO_DOCUMENT_FONT: "C:\\Windows\\Fonts\\msyh.ttc" },
    exists: () => true,
    stat: () => ({ isDirectory: () => true }),
    exec: (cmd, args) => {
      if (cmd === "docker") return { status: 0, stdout: "27.5.1", stderr: "", error: null };
      if (args[0]?.endsWith("check-runtime.mjs")) {
        return { status: 0, stdout: "[aster] workerd 2026-11-04", stderr: "", error: null };
      }
      return { status: 0, stdout: "", stderr: "", error: null };
    },
    checkRegistry: () => {},
    fetchJson: async (url) => {
      if (url.includes("11434")) return { ok: true, status: 200, data: { models: [{ name: "qwen3" }] } };
      return { ok: false, status: 0 };
    },
    findOnPath: (cmd) => (cmd === "codex" ? "C:\\bin\\codex.cmd" : null),
  });

  assert.equal(report.ok, true);
  assert.equal(report.strictOk, true);
  assert.equal(report.summary.fail, 0);
  assert.equal(report.summary.warn, 0);
  const text = formatDoctorReport(report);
  assert.match(text, /\[PASS\] docker-sandbox/);
  assert.match(text, /Ollama \(1 个模型\)/);
  assert.match(text, /codex/);
});

test("runDoctor fails on old Node or broken MCP registry and warns when optional services are missing", async () => {
  const report = await runDoctor({
    rootDir: process.cwd(),
    platform: "win32",
    nodeVersion: "v20.11.0",
    env: { ZOO_DOCUMENT_FONT: "C:\\missing-font.ttf" },
    exists: (p) => !String(p).includes("missing-font") && !String(p).includes("dist-desktop"),
    stat: () => ({ isDirectory: () => true }),
    exec: (cmd) => {
      if (cmd === "docker") return { status: 1, stdout: "", stderr: "cannot connect", error: null };
      return { status: 1, stdout: "", stderr: "workerd broken", error: null };
    },
    checkRegistry: () => {
      throw new Error("registry mismatch");
    },
    fetchJson: async () => ({ ok: false, error: "ECONNREFUSED" }),
    findOnPath: () => null,
  });

  assert.equal(report.ok, false);
  assert.equal(report.strictOk, false);
  assert.equal(report.checks.find((c) => c.id === "node-version")?.status, "fail");
  assert.equal(report.checks.find((c) => c.id === "workerd-runtime")?.status, "fail");
  assert.equal(report.checks.find((c) => c.id === "mcp-tool-registry")?.status, "fail");
  assert.equal(report.checks.find((c) => c.id === "desktop-bundle")?.status, "warn");
  assert.equal(report.checks.find((c) => c.id === "docker-sandbox")?.status, "warn");
  assert.equal(report.checks.find((c) => c.id === "ocr-and-fonts")?.status, "warn");
  assert.equal(report.checks.find((c) => c.id === "local-llm")?.status, "info");
});
