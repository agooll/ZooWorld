/**
 * W1-2：出站敏感信息脱敏与隐私路由（DLP / Redaction）。
 *
 * 纯 TypeScript 零外部依赖实现，供 Worker、Daemon、Web 与桌面端共用。
 * 审计输出绝不保留原始敏感明文，仅输出类别、数量、脱敏预览与位置。
 */

export type DlpCategory =
  | "private_key"
  | "api_key"
  | "password_assignment"
  | "cn_id_card"
  | "bank_card"
  | "cn_mobile";

export type DlpSeverity = "critical" | "high" | "medium";

export type DlpRouteMode = "off" | "redact" | "force_local" | "block";

export interface DlpFinding {
  category: DlpCategory;
  severity: DlpSeverity;
  placeholder: string;
  maskedPreview: string;
  start: number;
  end: number;
}

export interface DlpAuditSummary {
  totalFindings: number;
  highSeverityCount: number;
  countsByCategory: Partial<Record<DlpCategory, number>>;
  maskedPreviews: string[];
}

export interface DlpRedactionOptions {
  enabledCategories?: readonly DlpCategory[];
  allowlist?: readonly string[];
  existingTokenMap?: Record<string, string>;
}

export interface DlpRedactionResult {
  redactedText: string;
  changed: boolean;
  findings: DlpFinding[];
  tokenMap: Record<string, string>;
  auditSummary: DlpAuditSummary;
}

export interface PrivacyRoutePolicy {
  mode: DlpRouteMode;
  targetModel?: string;
  targetIsLocalModel: boolean;
  localFallbackModel?: string;
  highSeverityCategories?: readonly DlpCategory[];
  allowlist?: readonly string[];
  enabledCategories?: readonly DlpCategory[];
}

export interface PrivacyRouteDecision {
  action: "allow" | "redact" | "route_local" | "block";
  effectiveText: string;
  targetModel?: string;
  findings: DlpFinding[];
  tokenMap: Record<string, string>;
  auditSummary: DlpAuditSummary;
  reason: string;
}

const DEFAULT_CATEGORIES: readonly DlpCategory[] = [
  "private_key",
  "api_key",
  "password_assignment",
  "cn_id_card",
  "bank_card",
  "cn_mobile",
];

const CATEGORY_SEVERITY: Record<DlpCategory, DlpSeverity> = {
  private_key: "critical",
  api_key: "critical",
  password_assignment: "high",
  cn_id_card: "high",
  bank_card: "high",
  cn_mobile: "medium",
};

const CATEGORY_TAG: Record<DlpCategory, string> = {
  private_key: "PRIVATE_KEY",
  api_key: "API_KEY",
  password_assignment: "SECRET",
  cn_id_card: "CN_ID",
  bank_card: "BANK_CARD",
  cn_mobile: "MOBILE",
};

const CN_ID_WEIGHTS = [7, 9, 10, 5, 8, 4, 2, 1, 6, 3, 7, 9, 10, 5, 8, 4, 2];
const CN_ID_CHECK = ["1", "0", "X", "9", "8", "7", "6", "5", "4", "3", "2"];

export function isValidChineseIdCard(raw: string): boolean {
  if (!/^[1-9]\d{5}(19|20)\d{2}(0[1-9]|1[0-2])(0[1-9]|[12]\d|3[01])\d{3}[\dXx]$/.test(raw)) {
    return false;
  }
  let sum = 0;
  for (let i = 0; i < 17; i += 1) {
    sum += Number(raw[i]) * CN_ID_WEIGHTS[i]!;
  }
  return CN_ID_CHECK[sum % 11] === raw[17]!.toUpperCase();
}

export function isValidLuhnCard(raw: string): boolean {
  const digits = raw.replace(/[\s-]/g, "");
  if (!/^\d{16,19}$/.test(digits)) return false;
  if (/^(\d)\1+$/.test(digits)) return false;
  let sum = 0;
  let doubleNext = false;
  for (let i = digits.length - 1; i >= 0; i -= 1) {
    let d = Number(digits[i]);
    if (doubleNext) {
      d *= 2;
      if (d > 9) d -= 9;
    }
    sum += d;
    doubleNext = !doubleNext;
  }
  return sum % 10 === 0;
}

function maskPreview(category: DlpCategory, raw: string): string {
  if (category === "private_key") return "[PRIVATE_KEY_BLOCK]";
  if (raw.length <= 6) return "***";
  if (category === "cn_mobile") return `${raw.slice(0, 3)}****${raw.slice(-4)}`;
  if (category === "cn_id_card") return `${raw.slice(0, 4)}**********${raw.slice(-4)}`;
  if (category === "bank_card") {
    const clean = raw.replace(/[\s-]/g, "");
    return `${clean.slice(0, 4)}********${clean.slice(-4)}`;
  }
  return `${raw.slice(0, 4)}***${raw.slice(-3)}`;
}

interface RawMatch {
  category: DlpCategory;
  start: number;
  end: number;
  value: string;
}

interface DetectorSpec {
  category: DlpCategory;
  regex: RegExp;
  group?: number;
  validate?: (value: string) => boolean;
}

const DETECTORS: readonly DetectorSpec[] = [
  {
    category: "private_key",
    regex: /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]{16,8192}?-----END [A-Z0-9 ]*PRIVATE KEY-----/g,
  },
  {
    category: "api_key",
    regex: /\b(?:sk-(?:proj-|ant-api\d+-)?[A-Za-z0-9_-]{20,}|gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{24,}|AKIA[0-9A-Z]{16}|AIza[0-9A-Za-z_-]{35}|xox[baprs]-[0-9A-Za-z-]{16,})\b/g,
  },
  {
    category: "api_key",
    regex: /\bBearer\s+([A-Za-z0-9._-]{24,})\b/g,
    group: 1,
  },
  {
    category: "password_assignment",
    regex: /\b(?:password|passwd|pwd|secret|api_secret|client_secret|access_token)\s*[:=]\s*["']?([^\s"',;]{6,128})["']?/gi,
    group: 1,
    validate: (val) => !/^\[DLP_[A-Z_]+_\d+\]$/.test(val) && !/^(?:true|false|null|undefined|example|changeme|placeholder)$/i.test(val),
  },
  {
    category: "cn_id_card",
    regex: /(?<![0-9A-Za-z])([1-9]\d{5}(?:19|20)\d{2}(?:0[1-9]|1[0-2])(?:0[1-9]|[12]\d|3[01])\d{3}[\dXx])(?![0-9A-Za-z])/g,
    group: 1,
    validate: isValidChineseIdCard,
  },
  {
    category: "bank_card",
    regex: /(?<!\d)(\d{4}(?:[ -]?\d{4}){3}(?:[ -]?\d{1,3})?)(?!\d)/g,
    group: 1,
    validate: isValidLuhnCard,
  },
  {
    category: "cn_mobile",
    regex: /(?<!\d)(1[3-9]\d{9})(?!\d)/g,
    group: 1,
  },
];

export function redactSensitiveText(text: string, options: DlpRedactionOptions = {}): DlpRedactionResult {
  const source = String(text ?? "");
  const enabled = new Set(options.enabledCategories ?? DEFAULT_CATEGORIES);
  const allowlist = new Set((options.allowlist ?? []).map((item) => String(item).trim()).filter(Boolean));
  const rawMatches: RawMatch[] = [];

  for (const spec of DETECTORS) {
    if (!enabled.has(spec.category)) continue;
    spec.regex.lastIndex = 0;
    let m: RegExpExecArray | null;
    while ((m = spec.regex.exec(source)) !== null) {
      const full = m[0];
      const captured = spec.group !== undefined ? m[spec.group] : full;
      if (!captured) continue;
      if (allowlist.has(captured) || allowlist.has(full)) continue;
      if (spec.validate && !spec.validate(captured)) continue;
      const offsetInFull = spec.group !== undefined ? full.indexOf(captured) : 0;
      const start = m.index + Math.max(0, offsetInFull);
      const end = start + captured.length;
      rawMatches.push({ category: spec.category, start, end, value: captured });
    }
  }

  // 按起始位置与长度降序去重重叠区间（优先保留高优先级/更长匹配）
  const priorityOrder = new Map(DEFAULT_CATEGORIES.map((cat, idx) => [cat, idx]));
  rawMatches.sort(
    (a, b) =>
      a.start - b.start ||
      (priorityOrder.get(a.category) ?? 99) - (priorityOrder.get(b.category) ?? 99) ||
      (b.end - b.start) - (a.end - a.start),
  );
  const accepted: RawMatch[] = [];
  let cursor = 0;
  for (const match of rawMatches) {
    if (match.start < cursor) continue;
    accepted.push(match);
    cursor = match.end;
  }

  const tokenMap: Record<string, string> = { ...(options.existingTokenMap ?? {}) };
  const valueToPlaceholder = new Map<string, string>();
  for (const [placeholder, val] of Object.entries(tokenMap)) {
    valueToPlaceholder.set(val, placeholder);
  }
  const counters: Partial<Record<DlpCategory, number>> = {};
  const countsByCategory: Partial<Record<DlpCategory, number>> = {};
  const findings: DlpFinding[] = [];
  let highSeverityCount = 0;

  let out = "";
  let lastIdx = 0;
  for (const match of accepted) {
    let placeholder = valueToPlaceholder.get(match.value);
    if (!placeholder) {
      const nextIndex = (counters[match.category] ?? 0) + 1;
      counters[match.category] = nextIndex;
      placeholder = `[DLP_${CATEGORY_TAG[match.category]}_${nextIndex}]`;
      while (Object.prototype.hasOwnProperty.call(tokenMap, placeholder)) {
        counters[match.category] = (counters[match.category] ?? 0) + 1;
        placeholder = `[DLP_${CATEGORY_TAG[match.category]}_${counters[match.category]}]`;
      }
      tokenMap[placeholder] = match.value;
      valueToPlaceholder.set(match.value, placeholder);
    }
    out += source.slice(lastIdx, match.start) + placeholder;
    lastIdx = match.end;
    const severity = CATEGORY_SEVERITY[match.category];
    if (severity === "critical" || severity === "high") highSeverityCount += 1;
    countsByCategory[match.category] = (countsByCategory[match.category] ?? 0) + 1;
    findings.push({
      category: match.category,
      severity,
      placeholder,
      maskedPreview: maskPreview(match.category, match.value),
      start: match.start,
      end: match.end,
    });
  }
  out += source.slice(lastIdx);

  return {
    redactedText: out,
    changed: findings.length > 0,
    findings,
    tokenMap,
    auditSummary: {
      totalFindings: findings.length,
      highSeverityCount,
      countsByCategory,
      maskedPreviews: [...new Set(findings.map((f) => `${f.category}:${f.maskedPreview}`))].slice(0, 12),
    },
  };
}

export function restoreRedactedText(text: string, tokenMap: Readonly<Record<string, string>>): string {
  let result = String(text ?? "");
  for (const [placeholder, original] of Object.entries(tokenMap)) {
    if (!placeholder) continue;
    result = result.split(placeholder).join(original);
  }
  return result;
}

export function evaluatePrivacyRoute(text: string, policy: PrivacyRoutePolicy): PrivacyRouteDecision {
  const source = String(text ?? "");
  if (policy.mode === "off") {
    return {
      action: "allow",
      effectiveText: source,
      targetModel: policy.targetModel,
      findings: [],
      tokenMap: {},
      auditSummary: { totalFindings: 0, highSeverityCount: 0, countsByCategory: {}, maskedPreviews: [] },
      reason: "DLP 策略未启用",
    };
  }
  const scan = redactSensitiveText(source, {
    enabledCategories: policy.enabledCategories,
    allowlist: policy.allowlist,
  });
  if (!scan.changed) {
    return {
      action: "allow",
      effectiveText: source,
      targetModel: policy.targetModel,
      findings: [],
      tokenMap: {},
      auditSummary: scan.auditSummary,
      reason: "未检测到敏感信息",
    };
  }
  if (policy.targetIsLocalModel) {
    return {
      action: "allow",
      effectiveText: source,
      targetModel: policy.targetModel,
      findings: scan.findings,
      tokenMap: {},
      auditSummary: scan.auditSummary,
      reason: "当前目标为本机模型，允许保留原文处理",
    };
  }

  const highCategories = new Set(
    policy.highSeverityCategories ?? ["private_key", "api_key", "password_assignment", "cn_id_card", "bank_card"],
  );
  const hasHighRisk = scan.findings.some((f) => highCategories.has(f.category));

  if (policy.mode === "block" && hasHighRisk) {
    return {
      action: "block",
      effectiveText: "",
      targetModel: policy.targetModel,
      findings: scan.findings,
      tokenMap: {},
      auditSummary: scan.auditSummary,
      reason: `检测到 ${scan.findings.length} 处敏感信息，已按隐私策略阻断发送至外部模型`,
    };
  }

  if (policy.mode === "force_local" && hasHighRisk) {
    if (policy.localFallbackModel) {
      return {
        action: "route_local",
        effectiveText: source,
        targetModel: policy.localFallbackModel,
        findings: scan.findings,
        tokenMap: {},
        auditSummary: scan.auditSummary,
        reason: `检测到高敏信息，已强制改道本机模型 ${policy.localFallbackModel}`,
      };
    }
    return {
      action: "block",
      effectiveText: "",
      targetModel: policy.targetModel,
      findings: scan.findings,
      tokenMap: {},
      auditSummary: scan.auditSummary,
      reason: "检测到高敏信息且未配置可用的本机兜底模型，已阻断外发",
    };
  }

  return {
    action: "redact",
    effectiveText: scan.redactedText,
    targetModel: policy.targetModel,
    findings: scan.findings,
    tokenMap: scan.tokenMap,
    auditSummary: scan.auditSummary,
    reason: `已自动脱敏 ${scan.findings.length} 处敏感信息后发送`,
  };
}
