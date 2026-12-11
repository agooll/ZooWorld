import type { DaemonToCloud } from "../../../packages/protocol/src/index.ts";

const DSML_OPEN_RE = /^<\s*[|｜]\s*DSML\s*[|｜]\s*(?:function_)?(calls|invoke)\b[^>]*>/i;
const DSML_CLOSE_CALLS_RE = /<\/\s*[|｜]\s*DSML\s*[|｜]\s*(?:function_)?calls\s*>/i;
const DSML_CLOSE_INVOKE_RE = /<\/\s*[|｜]\s*DSML\s*[|｜]\s*invoke\s*>/i;
const DSML_CALLS_BLOCK_RE = /<\s*[|｜]\s*DSML\s*[|｜]\s*(?:function_)?calls\b[\s\S]*?(?:<\/\s*[|｜]\s*DSML\s*[|｜]\s*(?:function_)?calls\s*>|$)/gi;
const DSML_INVOKE_BLOCK_RE = /<\s*[|｜]\s*DSML\s*[|｜]\s*invoke\b[\s\S]*?(?:<\/\s*[|｜]\s*DSML\s*[|｜]\s*invoke\s*>|$)/gi;

const DSML_PREFIX_TARGETS = ["<|DSML|FUNCTION_CALLS", "<|DSML|CALLS", "<|DSML|INVOKE"];
const MAX_OPEN_BUFFER_CHARS = 96;
const INSIDE_CLOSE_TAIL_CHARS = 48;

export interface SanitizedDeltaEvent {
  type: "text.delta" | "thought.delta";
  delta: string;
}

export interface DsmlFinishResult {
  events: SanitizedDeltaEvent[];
  interceptedBlocks: number;
  emittedVisibleChars: number;
}

function isPotentialDsmlOpenPrefix(tail: string): boolean {
  if (!tail.startsWith("<") || tail.includes("\n\n") || tail.length > MAX_OPEN_BUFFER_CHARS) return false;
  const compact = tail.replace(/\s+/g, "").replace(/｜/g, "|").toUpperCase();
  if (DSML_PREFIX_TARGETS.some((target) => target.startsWith(compact) || compact.startsWith(`${target}>`))) {
    return true;
  }
  if (compact.startsWith("<|DSML|INVOKE") && !compact.includes(">")) return true;
  if (compact.startsWith("<|DSML|CALLS") && !compact.includes(">")) return true;
  if (compact.startsWith("<|DSML|FUNCTION_CALLS") && !compact.includes(">")) return true;
  return false;
}

export function stripLeakedDsmlText(raw: string): { text: string; stripped: boolean } {
  if (!raw || !/[|｜]\s*DSML\s*[|｜]/i.test(raw)) return { text: raw, stripped: false };
  const strippedText = raw.replace(DSML_CALLS_BLOCK_RE, "").replace(DSML_INVOKE_BLOCK_RE, "").trim();
  return { text: strippedText, stripped: true };
}

export class DsmlStreamSanitizer {
  private insideDsml = false;
  private closeRe: RegExp = DSML_CLOSE_CALLS_RE;
  private pending = "";
  private interceptedBlocks = 0;
  private emittedVisibleChars = 0;
  private thoughtNotified = false;

  push(delta: string): SanitizedDeltaEvent[] {
    if (!delta) return [];
    const events: SanitizedDeltaEvent[] = [];
    let buf = this.pending + delta;
    this.pending = "";

    while (buf.length > 0) {
      if (this.insideDsml) {
        const closeMatch = buf.match(this.closeRe);
        if (!closeMatch || closeMatch.index === undefined) {
          this.pending = buf.slice(-INSIDE_CLOSE_TAIL_CHARS);
          break;
        }
        buf = buf.slice(closeMatch.index + closeMatch[0].length);
        this.insideDsml = false;
        continue;
      }

      const ltIdx = buf.indexOf("<");
      if (ltIdx < 0) {
        this.emitVisible(buf, events);
        break;
      }
      if (ltIdx > 0) {
        this.emitVisible(buf.slice(0, ltIdx), events);
        buf = buf.slice(ltIdx);
      }

      const openMatch = buf.match(DSML_OPEN_RE);
      if (openMatch) {
        this.enterDsmlBlock(openMatch[1]!.toLowerCase(), events);
        buf = buf.slice(openMatch[0].length);
        continue;
      }
      if (isPotentialDsmlOpenPrefix(buf)) {
        this.pending = buf;
        break;
      }
      this.emitVisible(buf.slice(0, 1), events);
      buf = buf.slice(1);
    }

    return events;
  }

  finish(): DsmlFinishResult {
    const events: SanitizedDeltaEvent[] = [];
    if (!this.insideDsml && this.pending) {
      this.emitVisible(this.pending, events);
    }
    this.pending = "";
    this.insideDsml = false;
    return {
      events,
      interceptedBlocks: this.interceptedBlocks,
      emittedVisibleChars: this.emittedVisibleChars,
    };
  }

  private emitVisible(text: string, out: SanitizedDeltaEvent[]): void {
    if (!text) return;
    this.emittedVisibleChars += text.length;
    out.push({ type: "text.delta", delta: text });
  }

  private enterDsmlBlock(tagKind: string, out: SanitizedDeltaEvent[]): void {
    this.insideDsml = true;
    this.interceptedBlocks += 1;
    this.closeRe = tagKind === "invoke" ? DSML_CLOSE_INVOKE_RE : DSML_CLOSE_CALLS_RE;
    if (!this.thoughtNotified) {
      this.thoughtNotified = true;
      out.push({
        type: "thought.delta",
        delta: "\n[系统拦截] 模型输出了未解析的 DSML 工具调用标记，已自动屏蔽原始标签。\n",
      });
    }
  }
}

export class TurnDsmlSanitizerRegistry {
  private readonly turns = new Map<string, DsmlStreamSanitizer>();

  private forTurn(turnId: string): DsmlStreamSanitizer {
    let entry = this.turns.get(turnId);
    if (!entry) {
      entry = new DsmlStreamSanitizer();
      this.turns.set(turnId, entry);
    }
    return entry;
  }

  filterTurnEvent(
    turnId: string,
    message: Extract<DaemonToCloud, { type: "turn.event" }>,
    forward: (m: DaemonToCloud) => void,
  ): void {
    if (message.event.type !== "text.delta") {
      forward(message);
      return;
    }
    const sanitized = this.forTurn(turnId).push(message.event.delta);
    for (const ev of sanitized) {
      forward({ type: "turn.event", turnId, event: ev });
    }
  }

  finalizeTurnEnd(
    message: Extract<DaemonToCloud, { type: "turn.end" }>,
    forward: (m: DaemonToCloud) => void,
  ): void {
    const entry = this.turns.get(message.turnId);
    if (!entry) {
      forward(message);
      return;
    }
    this.turns.delete(message.turnId);
    const result = entry.finish();
    for (const ev of result.events) {
      forward({ type: "turn.event", turnId: message.turnId, event: ev });
    }
    if (message.status === "completed" && result.interceptedBlocks > 0 && result.emittedVisibleChars === 0) {
      forward({
        ...message,
        status: "failed",
        producedOutput: false,
        failureClass: "after_accept",
        error: "模型输出了未解析的原始 DSML 工具标记且无有效正文（已拦截）。「仅规划」模式已禁用所有工具，请关闭「仅规划」后重试或切换其他模型。",
      });
      return;
    }
    forward(message);
  }

  clear(): void {
    this.turns.clear();
  }
}
