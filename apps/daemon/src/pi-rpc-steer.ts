/**
 * Pi RPC 运行中实时引导（mid-turn steer）状态追踪器：
 * 负责将用户输入安全传给 Pi `steer` 命令，并在 Pi 实际注入下一次模型调用
 * （`message_start` 且 `role === "user"`，跳过首轮初始 prompt）时确认已生效；
 * 若轮次提前终止或被拒绝，则把未注入的引导收敛为 failed，避免界面永久停留在提交态。
 */

export function normalizePiSteerText(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return "";
  // Pi 对以 "/" 开头的输入会当成扩展命令检查并抛出异常；加中性前缀确保纯文本纠偏安全注入。
  return trimmed.startsWith("/") ? `[引导] ${trimmed}` : trimmed;
}

export function extractPiUserMessageText(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  const parts: string[] = [];
  for (const item of content) {
    if (item && typeof item === "object" && (item as Record<string, unknown>).type === "text") {
      const text = (item as Record<string, unknown>).text;
      if (typeof text === "string") parts.push(text);
    }
  }
  return parts.join("");
}

export class PiSteerTracker {
  private initialPromptSeen = false;
  private pending: Array<{ steerId: string; text: string; acked: boolean }> = [];

  reset(): void {
    this.initialPromptSeen = false;
    this.pending = [];
  }

  register(steerId: string, rawText: string): string {
    const normalized = normalizePiSteerText(rawText);
    this.pending.push({ steerId, text: normalized, acked: false });
    return normalized;
  }

  markSubmitted(steerId: string): void {
    const item = this.pending.find((entry) => entry.steerId === steerId);
    if (item) item.acked = true;
  }

  markRejected(steerId: string): void {
    this.pending = this.pending.filter((entry) => entry.steerId !== steerId);
  }

  onMessageStart(message: Record<string, unknown> | undefined): string[] {
    if (!message || message.role !== "user") return [];
    if (!this.initialPromptSeen) {
      this.initialPromptSeen = true;
      return [];
    }
    if (this.pending.length === 0) return [];
    const text = extractPiUserMessageText(message.content).trim();
    const exactIndex = text ? this.pending.findIndex((entry) => entry.text.trim() === text) : -1;
    const matchIndex = exactIndex >= 0 ? exactIndex : this.pending.findIndex((entry) => entry.acked);
    if (matchIndex < 0) return [];
    const [matched] = this.pending.splice(matchIndex, 1);
    return matched ? [matched.steerId] : [];
  }

  drainUnapplied(): string[] {
    if (this.pending.length === 0) return [];
    const ids = this.pending.map((entry) => entry.steerId);
    this.pending = [];
    return ids;
  }
}
