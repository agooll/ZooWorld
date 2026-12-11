#!/usr/bin/env node
/**
 * Archify Code Analysis 守卫入口（本地与 CI 共用）。
 *
 * 解析 Archify CLI 路径优先级：
 *   1. 环境变量 ARCHIFY_BIN
 *   2. 本机技能目录 ~/.gemini/config/skills/archify/bin/archify.mjs
 *   3. 当前工作区 node_modules/archify/bin/archify.mjs
 *
 * 默认使用 analysis.config.json 与 analysis-baseline.json，对 warning 及以上新告警阻断。
 * 设置 ARCHIFY_DUPLICATES=1（且本机已安装 jscpd 5.4.3）时自动切换到 analysis.duplicates.config.json。
 */
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const cwd = process.cwd();
const extraArgs = process.argv.slice(2);

function resolveArchifyBin() {
  const candidates = [
    process.env.ARCHIFY_BIN,
    path.join(os.homedir(), ".gemini", "config", "skills", "archify", "bin", "archify.mjs"),
    path.join(cwd, "node_modules", "archify", "bin", "archify.mjs"),
  ].filter(Boolean);
  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) return candidate;
  }
  return undefined;
}

const bin = resolveArchifyBin();
if (!bin) {
  console.error("[archify] Archify CLI not found. Set ARCHIFY_BIN=/path/to/archify/bin/archify.mjs.");
  process.exit(2);
}

const useDupConfig = process.env.ARCHIFY_DUPLICATES === "1";
const configFile = useDupConfig ? "analysis.duplicates.config.json" : "analysis.config.json";
const outDir = path.join(cwd, ".diagnostics", "archify-ci");
fs.mkdirSync(outDir, { recursive: true });

const hasFlag = (name) => extraArgs.some((arg) => arg === name || arg.startsWith(`${name}=`));
const args = [
  bin,
  "code-analysis",
  "check",
  ".",
  "--language",
  "ts",
  ...(hasFlag("--config") ? [] : ["--config", configFile]),
  ...(hasFlag("--baseline") || !fs.existsSync(path.join(cwd, "analysis-baseline.json")) ? [] : ["--baseline", "analysis-baseline.json"]),
  ...(hasFlag("--fail-on") || hasFlag("--update-baseline") ? [] : ["--fail-on", "warning"]),
  ...(hasFlag("--out") ? [] : ["--out", outDir]),
  ...extraArgs,
];

const res = spawnSync(process.execPath, args, { cwd, stdio: "inherit" });
process.exit(res.status ?? 1);
