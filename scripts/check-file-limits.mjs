#!/usr/bin/env node
/**
 * 文件行数上限守卫（默认 1,500 行）。
 *
 * 覆盖 apps/ 与 packages/ 下全部生产源码（跳过测试、声明文件与构建产物）。
 * 历史遗留大文件可登记在 GRANDFATHERED_CEILINGS 中：只允许缩减，禁止继续增长；
 * 一旦降至上限以内，脚本会提示移除登记。
 */
import fs from "node:fs";
import path from "node:path";

const DEFAULT_LIMIT = 1500;
const ROOTS = ["apps", "packages"];
const SKIP_DIRS = new Set([
  "node_modules",
  "dist",
  "dist-desktop",
  "build",
  "coverage",
  "release",
  ".git",
  ".wrangler",
]);
const SOURCE_EXT = /\.(ts|tsx|js|mjs|cjs|jsx)$/;
const TEST_OR_DECL = /(\.test\.|\.spec\.|\.d\.ts$)/;

/** 仅用于重构范围之外的历史大文件；只许变小，不许增长。 */
const GRANDFATHERED_CEILINGS = {};

function parseArgs(argv) {
  let limit = DEFAULT_LIMIT;
  let json = false;
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === "--limit" && argv[i + 1]) {
      limit = Number(argv[++i]);
    } else if (argv[i] === "--json") {
      json = true;
    }
  }
  return { limit: Number.isFinite(limit) && limit > 0 ? limit : DEFAULT_LIMIT, json };
}

function collectFiles(rootDir, out = []) {
  if (!fs.existsSync(rootDir)) return out;
  for (const entry of fs.readdirSync(rootDir, { withFileTypes: true })) {
    if (SKIP_DIRS.has(entry.name)) continue;
    const fullPath = path.join(rootDir, entry.name);
    if (entry.isDirectory()) {
      collectFiles(fullPath, out);
    } else if (SOURCE_EXT.test(entry.name) && !TEST_OR_DECL.test(entry.name)) {
      out.push(fullPath);
    }
  }
  return out;
}

const { limit, json } = parseArgs(process.argv.slice(2));
const cwd = process.cwd();
const files = ROOTS.flatMap((dir) => collectFiles(path.join(cwd, dir)));

const records = files.map((filePath) => {
  const rel = path.relative(cwd, filePath).replace(/\\/g, "/");
  const content = fs.readFileSync(filePath, "utf8");
  const lines = content.length === 0 ? 0 : content.split(/\r?\n/).length;
  return { path: rel, lines };
}).sort((a, b) => b.lines - a.lines);

const violations = [];
const grandfathered = [];
const staleAllowlist = [];

for (const item of records) {
  const ceiling = GRANDFATHERED_CEILINGS[item.path];
  if (ceiling !== undefined) {
    if (item.lines > ceiling) {
      violations.push({
        path: item.path,
        lines: item.lines,
        limit: ceiling,
        reason: `grandfathered ceiling ${ceiling} exceeded (+${item.lines - ceiling})`,
      });
    } else if (item.lines <= limit) {
      staleAllowlist.push({ path: item.path, lines: item.lines, ceiling });
    } else {
      grandfathered.push({ path: item.path, lines: item.lines, ceiling });
    }
    continue;
  }
  if (item.lines > limit) {
    violations.push({
      path: item.path,
      lines: item.lines,
      limit,
      reason: `exceeds ${limit}-line limit (+${item.lines - limit})`,
    });
  }
}

if (json) {
  console.log(JSON.stringify({
    ok: violations.length === 0,
    limit,
    filesChecked: records.length,
    topFiles: records.slice(0, 10),
    grandfathered,
    staleAllowlist,
    violations,
  }, null, 2));
  process.exit(violations.length === 0 ? 0 : 1);
}

console.log(`[file-limits] Checked ${records.length} production source files (limit: ${limit} lines).`);
if (grandfathered.length > 0) {
  for (const item of grandfathered) {
    console.log(`  [grandfathered] ${item.path}: ${item.lines}/${item.ceiling} lines (shrink-only)`);
  }
}
if (staleAllowlist.length > 0) {
  for (const item of staleAllowlist) {
    console.log(`  [notice] ${item.path} is now ${item.lines} lines (<= ${limit}); remove from GRANDFATHERED_CEILINGS.`);
  }
}
if (violations.length > 0) {
  console.error(`[file-limits] FAIL: ${violations.length} file(s) violated line limits:`);
  for (const v of violations) {
    console.error(`  - ${v.path}: ${v.lines} lines (${v.reason})`);
  }
  process.exit(1);
}
console.log(`[file-limits] PASS (max non-grandfathered: ${records.find((r) => GRANDFATHERED_CEILINGS[r.path] === undefined)?.path ?? "n/a"} = ${records.find((r) => GRANDFATHERED_CEILINGS[r.path] === undefined)?.lines ?? 0} lines).`);
