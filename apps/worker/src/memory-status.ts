import type { MemoryInfo } from "../../../packages/protocol/src/index.ts";

/**
 * 记忆状态的唯一映射入口。
 * 未知/损坏的旧值按 accepted 兼容；已知状态必须原样保留，
 * 尤其是 superseded 不能被归成 accepted，否则被替代的旧内容会重新注入。
 */
export function memoryStatusFromRaw(raw: unknown): MemoryInfo["status"] {
  if (raw === "proposed" || raw === "rejected" || raw === "superseded") return raw;
  return "accepted";
}
