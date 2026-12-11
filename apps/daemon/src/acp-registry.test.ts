import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import {
  buildMultiAcpModelOptions,
  mergeAcpEngineConfigs,
  probeAcpEngines,
  readAcpEngineOverrides,
  writeAcpEngineOverrides,
} from "./acp-registry.ts";
import { formatAcpModelId, parseAcpModelId } from "../../../packages/protocol/src/index.ts";

test("acp-registry: formats and parses acp:<engine>/<model> identifiers", () => {
  const id = formatAcpModelId("claude", "claude-sonnet-4");
  assert.equal(id, "acp:claude/claude-sonnet-4");
  assert.deepEqual(parseAcpModelId(id), { engineId: "claude", modelId: "claude-sonnet-4" });
  assert.equal(parseAcpModelId("opencode/beam-free"), null);
  assert.equal(parseAcpModelId("pi:prof1/gpt-5"), null);
});

test("acp-registry: persists custom engines and merges with built-in presets", () => {
  const dir = mkdtempSync(join(tmpdir(), "aster-acp-reg-"));
  try {
    const file = join(dir, "acp-engines.json");
    writeAcpEngineOverrides(file, [
      { id: "claude", name: "Claude Code", command: "D:\\tools\\claude-acp.cmd", args: ["--stdio"], enabled: true },
      { id: "openmaus", name: "OpenMausBot", command: "openmaus", args: ["acp"], enabled: true, models: [{ id: "auto", label: "Auto" }] },
    ]);
    const loaded = readAcpEngineOverrides(file);
    assert.equal(loaded.length, 2);
    const merged = mergeAcpEngineConfigs(loaded, "opencode");
    const claude = merged.find((item) => item.id === "claude");
    const openmaus = merged.find((item) => item.id === "openmaus");
    assert.equal(claude?.builtIn, true);
    assert.equal(claude?.command, "D:\\tools\\claude-acp.cmd");
    assert.equal(openmaus?.builtIn, false);
    assert.deepEqual(openmaus?.models, [{ id: "auto", label: "Auto" }]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("acp-registry: probeAcpEngines & buildMultiAcpModelOptions emit ready built-in + custom engines", async () => {
  const probed = await probeAcpEngines(
    [
      { id: "claude", name: "Claude Code", command: "claude-agent-acp", args: [], enabled: true },
      { id: "mybot", name: "MyBot", command: "mybot-missing", args: ["acp"], enabled: true },
    ],
    "opencode",
    async (cmd) => (cmd === "claude-agent-acp" || cmd === "opencode" ? { ok: true, version: "1.0.0" } : { ok: false, error: "not found" }),
  );
  const options = buildMultiAcpModelOptions(probed);
  assert.equal(options.some((item) => item.acpEngineId === "opencode"), false);
  const claude = options.find((item) => item.acpEngineId === "claude");
  assert.equal(claude?.id, "acp:claude/default");
  assert.equal(claude?.executable, true);
  const mybot = options.find((item) => item.acpEngineId === "mybot");
  assert.equal(mybot?.id, "acp:mybot/default");
  assert.equal(mybot?.executable, false);
  assert.equal(claude?.capabilities?.receiveContext, true);
  assert.equal(claude?.capabilities?.receiveHandoff, true);
  assert.equal(mybot?.capabilities?.browserControl, false);
});
