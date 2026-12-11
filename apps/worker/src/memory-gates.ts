import type { MemoryCategory } from "../../../packages/protocol/src/index.ts";

const QUESTION_RE = /[?？]\s*$/;
const QUESTION_START_RE = /^(?:请问|能不能|可不可以|是不是|为什么|怎么|是否|what\b|how\b|why\b|can\s+you\b|could\s+you\b|is\s+it\b|are\s+you\b)/i;
const HYPOTHETICAL_RE = /(假如|假设|如果只是|比方说|打个比方|假如说|what\s+if\b|suppose\b|pretend\b|hypothetically\b|let's\s+say\b)/i;
const PROHIBITION_RE = /(不要|不能|不可|别|勿|禁止|绝不|千万别|严禁|never\b|do not\b|don't\b|must not\b|cannot\b|can't\b)/i;
const NEGATION_TOKEN_RE = /(不要|不能|不可|别|勿|禁止|绝不|严禁|非|没有|不是|never|not|don't|do not|cannot|can't|won't|without|\bno\b)/gi;

function normForMatch(text: string): string {
  return text.normalize("NFKC").toLowerCase().replace(/[\s\p{P}]+/gu, "");
}

function charBigrams(text: string): Set<string> {
  const clean = normForMatch(text).slice(0, 400);
  const out = new Set<string>();
  for (let i = 0; i < clean.length - 1; i += 1) out.add(clean.slice(i, i + 2));
  if (clean.length === 1) out.add(clean);
  return out;
}

function bigramJaccard(a: string, b: string): number {
  const sa = charBigrams(a);
  const sb = charBigrams(b);
  if (sa.size === 0 || sb.size === 0) return 0;
  let hit = 0;
  for (const t of sa) if (sb.has(t)) hit += 1;
  return hit / (sa.size + sb.size - hit);
}

/** 确定性防幻觉闸门：只允许用户自己在对话中明确陈述的证据句落地，拒绝疑问/假设与纯助手臆测。 */
export function statedInConversation(userTexts: string[], evidenceQuote: string): boolean {
  const quote = evidenceQuote.trim();
  if (quote.length < 4) return false;
  if (QUESTION_RE.test(quote) || QUESTION_START_RE.test(quote)) return false;
  if (HYPOTHETICAL_RE.test(quote)) return false;
  const normQuote = normForMatch(quote);
  if (normQuote.length < 3) return false;
  for (const rawUser of userTexts) {
    const trimmed = rawUser.trim();
    if (!trimmed || HYPOTHETICAL_RE.test(trimmed)) continue;
    const normUser = normForMatch(trimmed);
    if (normUser.includes(normQuote) && normQuote.length >= 4) return true;
    if (bigramJaccard(trimmed, quote) >= 0.72) return true;
  }
  return false;
}

/** 限定词/极性兼容检查：数字冲突或中英文否定极性相反时绝不允许静默去重合并。 */
export function hasCompatibleQualifiers(a: string, b: string): boolean {
  const numsA = [...(a.normalize("NFKC").match(/\d+(?:\.\d+)?%?/g) ?? [])].sort();
  const numsB = [...(b.normalize("NFKC").match(/\d+(?:\.\d+)?%?/g) ?? [])].sort();
  if (numsA.length > 0 || numsB.length > 0) {
    if (numsA.length !== numsB.length || numsA.some((v, idx) => v !== numsB[idx])) {
      return false;
    }
  }
  const negA = (a.match(NEGATION_TOKEN_RE) ?? []).length % 2;
  const negB = (b.match(NEGATION_TOKEN_RE) ?? []).length % 2;
  return negA === negB;
}

/** 夜间做梦习得项落地检验：凡含具体数字、路径、URL，必须能在源对话语料中找到原文出处。 */
export function passesDreamGrounding(value: string, sourceCorpus: string): boolean {
  const normCorpus = sourceCorpus.normalize("NFKC");
  const urls = value.match(/https?:\/\/[^\s)）>]+/gi) ?? [];
  for (const u of urls) {
    if (!normCorpus.includes(u.normalize("NFKC"))) return false;
  }
  const paths = value.match(/(?:[A-Za-z]:[\\/]|[./~])[\w.\-/\\]+/g) ?? [];
  for (const p of paths) {
    if (!normCorpus.includes(p.normalize("NFKC"))) return false;
  }
  const numbers = value.match(/\b\d{2,}(?:\.\d+)?%?\b/g) ?? [];
  for (const n of numbers) {
    if (!normCorpus.includes(n)) return false;
  }
  return true;
}

/** 禁令、用户核心偏好与 `user` 范围核心事实永远受保护，不因过期清理而被自动归档。 */
export function isKeepWhenUnused(row: { category?: string; scope?: string; key?: string; value?: string }): boolean {
  if (row.category === "prohibition" || row.category === "about_you") return true;
  if (row.scope === "user" && row.category !== "ephemeral") return true;
  const combined = `${row.key ?? ""} ${row.value ?? ""}`;
  return PROHIBITION_RE.test(combined);
}

export function classifyMemoryCategory(key: string, value: string, explicit?: string): MemoryCategory {
  if (explicit === "about_you" || explicit === "how_to" || explicit === "prohibition" || explicit === "project" || explicit === "fact" || explicit === "ephemeral") {
    return explicit;
  }
  const combined = `${key} ${value}`;
  if (PROHIBITION_RE.test(combined)) return "prohibition";
  if (/(姓名|名字|叫我|职业|时区|偏好|习惯|称呼|timezone|name|prefer)/i.test(combined)) return "about_you";
  if (/(步骤|流程|命令|规范|workflow|how to|每次都要|记得用)/i.test(combined)) return "how_to";
  if (/(今天|明天|本周|临时|稍后|待会|deadline|today|tomorrow)/i.test(combined)) return "ephemeral";
  return "fact";
}
