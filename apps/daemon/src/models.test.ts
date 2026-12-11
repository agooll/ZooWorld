import test from "node:test";
import assert from "node:assert/strict";
import { discoverModels, type ModelCommandRunner } from "./models.ts";

const SAMPLE_MODELS_OUT = "opencode/big-pickle\nopenai/gpt-5.4\n";

test("discoverModels: falls back to --standalone when OpenCode 2.x rejects --verbose", async () => {
  const calls: string[][] = [];
  const runner: ModelCommandRunner = async (_bin, args) => {
    calls.push(args);
    if (args.includes("--verbose")) throw new Error("Unrecognized flag: --verbose");
    return { stdout: SAMPLE_MODELS_OUT };
  };
  const res = await discoverModels("opencode", runner);
  assert.deepEqual(calls, [["models", "--verbose"], ["models", "--standalone"]]);
  assert.equal(res.models.length, 2);
});

test("discoverModels: falls back to --standalone on managed service port conflict", async () => {
  const calls: string[][] = [];
  const runner: ModelCommandRunner = async (_bin, args) => {
    calls.push(args);
    if (args.includes("--verbose")) {
      throw new Error("Managed service port 45278 on 127.0.0.1 is already in use by another process.");
    }
    return { stdout: SAMPLE_MODELS_OUT };
  };
  const res = await discoverModels("opencode", runner);
  assert.deepEqual(calls, [["models", "--verbose"], ["models", "--standalone"]]);
  assert.equal(res.models.length, 2);
});

test("discoverModels: falls back to plain models when legacy CLI lacks --standalone", async () => {
  const calls: string[][] = [];
  const runner: ModelCommandRunner = async (_bin, args) => {
    calls.push(args);
    if (args.includes("--verbose")) throw new Error("unknown option: --verbose");
    if (args.includes("--standalone")) throw new Error("unknown flag: --standalone");
    return { stdout: SAMPLE_MODELS_OUT };
  };
  const res = await discoverModels("opencode", runner);
  assert.deepEqual(calls, [["models", "--verbose"], ["models", "--standalone"], ["models"]]);
  assert.equal(res.models.length, 2);
});
