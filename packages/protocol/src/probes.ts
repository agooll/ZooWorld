import type { GoalProbeResult, GoalProbeSpec, GoalProbeStatus, GoalProbeKind } from "./goal.ts";

/**
 * 探针规格的规范化、摘要与回执核对。
 *
 * 这是 Worker 与 daemon 共同使用的唯一实现：Worker 先落库再发请求，
 * daemon 只做声明式检查，双方用同一个规范化摘要核对回执是否对应。
 */

const KINDS: GoalProbeKind[] = ["file_exists", "file_contains", "json_path_equals"];

function recordOf(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown>
    : {};
}

function textOf(value: unknown): string {
  return typeof value === "string" ? value : "";
}

export function normalizeProbePath(value: string): string {
  return value.trim().replace(/\\/g, "/").replace(/^\.\//, "");
}

/** 只接受声明式规则；出现命令、脚本或未知字段时直接拒绝。 */
export function normalizeProbeSpecs(value: unknown, limit = 20): GoalProbeSpec[] {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value)) throw new Error("验收探针必须是数组");
  if (value.length > limit) throw new Error(`验收探针最多 ${limit} 条`);
  const seen = new Set<string>();
  const specs: GoalProbeSpec[] = [];
  value.forEach((raw, index) => {
    const record = recordOf(raw);
    const kind = textOf(record.kind) as GoalProbeKind;
    if (!KINDS.includes(kind)) throw new Error(`第 ${index + 1} 条探针类型无效`);
    const path = normalizeProbePath(textOf(record.path));
    if (!path) throw new Error(`第 ${index + 1} 条探针缺少相对路径`);
    if (path.length > 1000) throw new Error(`第 ${index + 1} 条探针路径过长`);
    const id = textOf(record.id).trim().slice(0, 100) || `probe-${index + 1}`;
    if (seen.has(id)) throw new Error(`验收探针 id 重复：${id}`);
    seen.add(id);
    const spec: GoalProbeSpec = { id, kind, path };
    if (kind === "file_contains") {
      const contains = Array.isArray(record.contains)
        ? record.contains.filter((item): item is string => typeof item === "string" && item.length > 0).slice(0, 20)
        : [];
      if (contains.length === 0) throw new Error(`第 ${index + 1} 条探针缺少要包含的文本`);
      if (contains.some((item) => item.length > 500)) throw new Error(`第 ${index + 1} 条探针文本过长`);
      spec.contains = contains;
    }
    if (kind === "json_path_equals") {
      const jsonPath = textOf(record.jsonPath).trim();
      if (!jsonPath || jsonPath.length > 300 || !/^[A-Za-z0-9_$.[\]-]+$/.test(jsonPath)) {
        throw new Error(`第 ${index + 1} 条探针的 JSON 字段路径无效`);
      }
      if (!Object.prototype.hasOwnProperty.call(record, "expected")) {
        throw new Error(`第 ${index + 1} 条探针缺少期望值`);
      }
      const expected = record.expected;
      if (expected !== null && !["string", "number", "boolean"].includes(typeof expected)) {
        throw new Error(`第 ${index + 1} 条探针的期望值只能是字符串、数字、布尔或 null`);
      }
      spec.jsonPath = jsonPath;
      spec.expected = expected as string | number | boolean | null;
    }
    specs.push(spec);
  });
  return specs;
}

function stableValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(stableValue);
  if (value && typeof value === "object") {
    const record = value as Record<string, unknown>;
    return Object.fromEntries(Object.keys(record).sort().map((key) => [key, stableValue(record[key])]));
  }
  return value;
}

export function stableStringify(value: unknown): string {
  return JSON.stringify(stableValue(value));
}

/**
 * 纯 JS SHA-256：workerd 里没有同步的摘要接口，而目标状态更新必须同步完成。
 * 只用于规格摘要，不用于密钥或密码学安全场景。
 */
export function sha256Hex(input: string): string {
  const bytes = new TextEncoder().encode(input);
  const k = [
    0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
    0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
    0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
    0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
    0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
    0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
    0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
    0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
  ];
  const h = [0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19];
  const bitLength = bytes.length * 8;
  const paddedLength = (((bytes.length + 9) + 63) >> 6) << 6;
  const buffer = new Uint8Array(paddedLength);
  buffer.set(bytes);
  buffer[bytes.length] = 0x80;
  const view = new DataView(buffer.buffer);
  view.setUint32(paddedLength - 8, Math.floor(bitLength / 0x100000000));
  view.setUint32(paddedLength - 4, bitLength >>> 0);
  const w = new Uint32Array(64);
  for (let offset = 0; offset < paddedLength; offset += 64) {
    for (let i = 0; i < 16; i += 1) w[i] = view.getUint32(offset + i * 4);
    for (let i = 16; i < 64; i += 1) {
      const s0 = (w[i - 15]! >>> 7 | w[i - 15]! << 25) ^ (w[i - 15]! >>> 18 | w[i - 15]! << 14) ^ (w[i - 15]! >>> 3);
      const s1 = (w[i - 2]! >>> 17 | w[i - 2]! << 15) ^ (w[i - 2]! >>> 19 | w[i - 2]! << 13) ^ (w[i - 2]! >>> 10);
      w[i] = (w[i - 16]! + s0 + w[i - 7]! + s1) >>> 0;
    }
    let [a, b, c, d, e, f, g, hh] = h as [number, number, number, number, number, number, number, number];
    for (let i = 0; i < 64; i += 1) {
      const S1 = (e >>> 6 | e << 26) ^ (e >>> 11 | e << 21) ^ (e >>> 25 | e << 7);
      const ch = (e & f) ^ (~e & g);
      const temp1 = (hh + S1 + ch + k[i]! + w[i]!) >>> 0;
      const S0 = (a >>> 2 | a << 30) ^ (a >>> 13 | a << 19) ^ (a >>> 22 | a << 10);
      const maj = (a & b) ^ (a & c) ^ (b & c);
      const temp2 = (S0 + maj) >>> 0;
      hh = g; g = f; f = e; e = (d + temp1) >>> 0;
      d = c; c = b; b = a; a = (temp1 + temp2) >>> 0;
    }
    h[0] = (h[0]! + a) >>> 0; h[1] = (h[1]! + b) >>> 0; h[2] = (h[2]! + c) >>> 0; h[3] = (h[3]! + d) >>> 0;
    h[4] = (h[4]! + e) >>> 0; h[5] = (h[5]! + f) >>> 0; h[6] = (h[6]! + g) >>> 0; h[7] = (h[7]! + hh) >>> 0;
  }
  return h.map((part) => part.toString(16).padStart(8, "0")).join("");
}

export function probeSpecsDigest(specs: GoalProbeSpec[]): string {
  return sha256Hex(stableStringify(specs));
}

export interface ProbeVerdict {
  status: GoalProbeStatus;
  results: GoalProbeResult[];
  message?: string;
}

const STATUSES: GoalProbeStatus[] = ["pass", "fail", "unverifiable"];

/**
 * 不信任回执顶层状态：逐项核对 id、kind、path、摘要与完整数量后重新计算结论。
 * 任何缺项、多项、未知状态、摘要不符都只能得到 unverifiable。
 */
export function evaluateProbeResults(
  specs: GoalProbeSpec[],
  rawResults: unknown,
  specsDigest: string,
): ProbeVerdict {
  const expectedDigest = probeSpecsDigest(specs);
  if (specsDigest !== expectedDigest) {
    return { status: "unverifiable", results: [], message: "验收规格摘要不匹配" };
  }
  if (!Array.isArray(rawResults)) {
    return { status: "unverifiable", results: [], message: "验收回执缺少逐项结果" };
  }
  const rows = rawResults.filter((item): item is Record<string, unknown> => Boolean(item && typeof item === "object" && !Array.isArray(item)));
  if (rows.length !== specs.length) {
    return { status: "unverifiable", results: [], message: "验收回执项目数量与规格不一致" };
  }
  const byId = new Map<string, Record<string, unknown>>();
  for (const row of rows) {
    const id = textOf(row.id);
    if (!id || byId.has(id)) {
      return { status: "unverifiable", results: [], message: "验收回执存在缺失或重复项目" };
    }
    byId.set(id, row);
  }
  const results: GoalProbeResult[] = [];
  let anyFail = false;
  let anyUnknown = false;
  for (const spec of specs) {
    const row = byId.get(spec.id);
    if (!row || row.kind !== spec.kind || normalizeProbePath(textOf(row.path)) !== spec.path) {
      return { status: "unverifiable", results: [], message: "验收回执与规格不对应" };
    }
    const status = textOf(row.status) as GoalProbeStatus;
    if (!STATUSES.includes(status)) {
      return { status: "unverifiable", results: [], message: "验收回执包含未知状态" };
    }
    if (status === "fail") anyFail = true;
    if (status === "unverifiable") anyUnknown = true;
    results.push({
      id: spec.id,
      kind: spec.kind,
      path: spec.path,
      status,
      ...(textOf(row.code) ? { code: textOf(row.code).slice(0, 100) } : {}),
      ...(textOf(row.message) ? { message: textOf(row.message).slice(0, 300) } : {}),
    });
  }
  if (anyFail) return { status: "fail", results, message: "独立验收未通过" };
  if (anyUnknown) return { status: "unverifiable", results, message: "独立验收无法确认" };
  return { status: "pass", results };
}
