#!/usr/bin/env node
/**
 * 重复代码检测守卫（零外部依赖的词法归一化窗口克隆检测）。
 *
 * 扫描 apps/ 与 packages/ 生产源码，忽略注释、纯空白与 import/export 样板行，
 * 检出 >= minLines 且 >= minTokens 的重复代码块。
 *
 * 用法：
 *   node scripts/check-duplicates.mjs [--baseline duplicates-baseline.json] [--update-baseline] [--min-lines 15] [--min-tokens 80] [--json]
 */
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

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

function parseArgs(argv) {
  const opts = {
    minLines: 15,
    minTokens: 80,
    baseline: "duplicates-baseline.json",
    useBaseline: true,
    updateBaseline: false,
    json: false,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--min-lines" && argv[i + 1]) opts.minLines = Number(argv[++i]);
    else if (arg === "--min-tokens" && argv[i + 1]) opts.minTokens = Number(argv[++i]);
    else if (arg === "--baseline" && argv[i + 1]) opts.baseline = argv[++i];
    else if (arg === "--no-baseline") opts.useBaseline = false;
    else if (arg === "--update-baseline") opts.updateBaseline = true;
    else if (arg === "--json") opts.json = true;
  }
  return opts;
}

function collectFiles(rootDir, out = []) {
  if (!fs.existsSync(rootDir)) return out;
  for (const entry of fs.readdirSync(rootDir, { withFileTypes: true })) {
    if (SKIP_DIRS.has(entry.name)) continue;
    const fullPath = path.join(rootDir, entry.name);
    if (entry.isDirectory()) collectFiles(fullPath, out);
    else if (SOURCE_EXT.test(entry.name) && !TEST_OR_DECL.test(entry.name)) out.push(fullPath);
  }
  return out;
}

function tokenizeLine(raw) {
  return raw.match(/[A-Za-z_$][A-Za-z0-9_$]*|\d+(?:\.\d+)?|"[^"]*"|'[^']*'|`[^`]*`|[^\s]/g) ?? [];
}

function normalizeSource(content) {
  // Remove block comments while preserving line count
  const noBlock = content.replace(/\/\*[\s\S]*?\*\//g, (match) => match.replace(/[^\n]/g, " "));
  const rawLines = noBlock.split(/\r?\n/);
  const normalized = [];
  let inImportBlock = false;
  for (let idx = 0; idx < rawLines.length; idx += 1) {
    const lineNo = idx + 1;
    // Strip trailing // comments (conservative: only outside quotes by checking prefix)
    let line = rawLines[idx];
    const slashIdx = line.indexOf("//");
    if (slashIdx >= 0 && !line.slice(0, slashIdx).includes("://")) {
      const prefix = line.slice(0, slashIdx);
      const quotes = (prefix.match(/['"`]/g) ?? []).length;
      if (quotes % 2 === 0) line = prefix;
    }
    const trimmed = line.trim().replace(/\s+/g, " ");
    if (!trimmed) continue;
    if (/^(import|export\s+type)\b/.test(trimmed)) {
      if (!trimmed.includes(";") && !trimmed.includes(" from ")) inImportBlock = true;
      continue;
    }
    if (inImportBlock) {
      if (trimmed.includes(" from ") || trimmed.endsWith(";")) inImportBlock = false;
      continue;
    }
    // Skip pure punctuation / closing brace lines
    if (/^[{}()[\],;]+$/.test(trimmed)) continue;
    const tokens = tokenizeLine(trimmed);
    if (tokens.length === 0) continue;
    normalized.push({ lineNo, text: trimmed, tokenCount: tokens.length });
  }
  return normalized;
}

function detectDuplicates(cwd, minLines, minTokens) {
  const files = ROOTS.flatMap((dir) => collectFiles(path.join(cwd, dir))).sort();
  const parsedFiles = files.map((filePath) => {
    const rel = path.relative(cwd, filePath).replace(/\\/g, "/");
    const content = fs.readFileSync(filePath, "utf8");
    const lines = normalizeSource(content);
    return { path: rel, lines, totalRawLines: content.split(/\r?\n/).length };
  });

  // Index every minLines window by hash
  const buckets = new Map();
  for (let fi = 0; fi < parsedFiles.length; fi += 1) {
    const file = parsedFiles[fi];
    if (file.lines.length < minLines) continue;
    for (let start = 0; start <= file.lines.length - minLines; start += 1) {
      let tokenSum = 0;
      const chunk = [];
      for (let k = 0; k < minLines; k += 1) {
        tokenSum += file.lines[start + k].tokenCount;
        chunk.push(file.lines[start + k].text);
      }
      if (tokenSum < minTokens) continue;
      const hash = crypto.createHash("sha1").update(chunk.join("\n")).digest("hex").slice(0, 16);
      let list = buckets.get(hash);
      if (!list) {
        list = [];
        buckets.set(hash, list);
      }
      list.push({ fi, start });
    }
  }

  // Expand each matching pair maximally and deduplicate covered starts
  const visitedPairs = new Set();
  const clones = [];

  for (const occurrences of buckets.values()) {
    if (occurrences.length < 2) continue;
    // Cap fan-out on boilerplate buckets
    const limited = occurrences.slice(0, 12);
    for (let a = 0; a < limited.length; a += 1) {
      for (let b = a + 1; b < limited.length; b += 1) {
        const left = limited[a];
        const right = limited[b];
        if (left.fi === right.fi && Math.abs(left.start - right.start) < minLines) continue;

        const fileA = parsedFiles[left.fi];
        const fileB = parsedFiles[right.fi];

        // Extend backward to ensure we only start from maximal beginning
        let sA = left.start;
        let sB = right.start;
        while (sA > 0 && sB > 0 && fileA.lines[sA - 1].text === fileB.lines[sB - 1].text) {
          if (left.fi === right.fi && Math.abs((sA - 1) - (sB - 1)) < minLines) break;
          sA -= 1;
          sB -= 1;
        }
        const pairKey = `${left.fi}:${sA}|${right.fi}:${sB}`;
        if (visitedPairs.has(pairKey)) continue;
        visitedPairs.add(pairKey);

        // Extend forward maximally
        let len = minLines;
        while (
          sA + len < fileA.lines.length
          && sB + len < fileB.lines.length
          && fileA.lines[sA + len].text === fileB.lines[sB + len].text
        ) {
          if (left.fi === right.fi && sA + len >= sB) break;
          len += 1;
        }

        let tokens = 0;
        const matchedText = [];
        for (let k = 0; k < len; k += 1) {
          tokens += fileA.lines[sA + k].tokenCount;
          matchedText.push(fileA.lines[sA + k].text);
        }
        const fingerprint = crypto.createHash("sha256").update(matchedText.join("\n")).digest("hex").slice(0, 16);
        const startLineA = fileA.lines[sA].lineNo;
        const endLineA = fileA.lines[sA + len - 1].lineNo;
        const startLineB = fileB.lines[sB].lineNo;
        const endLineB = fileB.lines[sB + len - 1].lineNo;

        const id = `${fileA.path}<->${fileB.path}#${fingerprint}`;
        clones.push({
          id,
          fingerprint,
          normalizedLines: len,
          tokens,
          a: { path: fileA.path, startLine: startLineA, endLine: endLineA },
          b: { path: fileB.path, startLine: startLineB, endLine: endLineB },
        });
      }
    }
  }

  // Deduplicate by id (keep largest) and sort deterministically
  const byId = new Map();
  for (const clone of clones) {
    const prev = byId.get(clone.id);
    if (!prev || clone.normalizedLines > prev.normalizedLines) byId.set(clone.id, clone);
  }
  const uniqueClones = [...byId.values()].sort((x, y) =>
    y.normalizedLines - x.normalizedLines
    || x.a.path.localeCompare(y.a.path)
    || x.a.startLine - y.a.startLine,
  );

  const totalNormalizedLines = parsedFiles.reduce((acc, f) => acc + f.lines.length, 0);
  const duplicatedLineRefs = new Set();
  for (const c of uniqueClones) {
    for (let ln = c.b.startLine; ln <= c.b.endLine; ln += 1) {
      duplicatedLineRefs.add(`${c.b.path}:${ln}`);
    }
  }

  return {
    filesScanned: parsedFiles.length,
    totalNormalizedLines,
    duplicatedLines: duplicatedLineRefs.size,
    duplicationRate: totalNormalizedLines > 0 ? Number(((duplicatedLineRefs.size / totalNormalizedLines) * 100).toFixed(2)) : 0,
    clones: uniqueClones,
  };
}

const opts = parseArgs(process.argv.slice(2));
const cwd = process.cwd();
const result = detectDuplicates(cwd, opts.minLines, opts.minTokens);
const baselinePath = path.resolve(cwd, opts.baseline);

if (opts.updateBaseline) {
  const payload = {
    schemaVersion: 1,
    minLines: opts.minLines,
    minTokens: opts.minTokens,
    generatedAt: new Date().toISOString(),
    acceptedIds: result.clones.map((c) => c.id),
    summary: {
      filesScanned: result.filesScanned,
      clonePairs: result.clones.length,
      duplicatedLines: result.duplicatedLines,
      duplicationRate: result.duplicationRate,
    },
  };
  fs.writeFileSync(baselinePath, `${JSON.stringify(payload, null, 2)}\n`, "utf8");
  console.log(`[duplicates] Updated baseline ${opts.baseline}: ${result.clones.length} accepted clone pair(s), duplication rate ${result.duplicationRate}%.`);
  process.exit(0);
}

let acceptedIds = new Set();
let baselineLoaded = false;
if (opts.useBaseline && fs.existsSync(baselinePath)) {
  const baseline = JSON.parse(fs.readFileSync(baselinePath, "utf8"));
  acceptedIds = new Set(Array.isArray(baseline.acceptedIds) ? baseline.acceptedIds : []);
  baselineLoaded = true;
}

const newClones = result.clones.filter((c) => !acceptedIds.has(c.id));
const resolvedIds = [...acceptedIds].filter((id) => !result.clones.some((c) => c.id === id));

if (opts.json) {
  console.log(JSON.stringify({
    ok: newClones.length === 0,
    minLines: opts.minLines,
    minTokens: opts.minTokens,
    baselineLoaded,
    ...result,
    newClones,
    resolvedBaselineIds: resolvedIds,
  }, null, 2));
  process.exit(newClones.length === 0 ? 0 : 1);
}

console.log(
  `[duplicates] Scanned ${result.filesScanned} files: ${result.clones.length} clone pair(s), `
  + `${result.duplicatedLines} duplicated lines (${result.duplicationRate}%), `
  + `${newClones.length} new${baselineLoaded ? ` (baseline: ${acceptedIds.size})` : ""}.`,
);
if (resolvedIds.length > 0) {
  console.log(`[duplicates] ${resolvedIds.length} baseline clone(s) no longer present — run with --update-baseline to prune.`);
}
if (newClones.length > 0) {
  console.error(`[duplicates] FAIL: ${newClones.length} new duplicate block(s) detected:`);
  for (const c of newClones.slice(0, 20)) {
    console.error(`  - ${c.a.path}:${c.a.startLine}-${c.a.endLine} <-> ${c.b.path}:${c.b.startLine}-${c.b.endLine} (${c.normalizedLines} lines, ${c.tokens} tokens)`);
  }
  process.exit(1);
}
console.log("[duplicates] PASS.");
