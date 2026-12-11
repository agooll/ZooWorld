/**
 * 串行任务队列：同一时刻只运行一个任务，后续任务按到达顺序排队。
 * 用于模型档位懒探测：快速切换 A→B 时，B 不会被“已有探测”直接拒绝。
 */
export interface SerialQueue {
  /** 已进入队列、尚未完成的任务数。 */
  readonly queued: number;
  /** 入队；超过上限返回 false，调用方负责给出明确错误。 */
  run(task: () => Promise<void>): boolean;
  /** 等待当前队列全部完成（测试与关闭时使用）。 */
  idle(): Promise<void>;
}

export function createSerialQueue(limit = 4): SerialQueue {
  let chain: Promise<void> = Promise.resolve();
  let queued = 0;
  return {
    get queued() { return queued; },
    run(task) {
      if (queued >= limit) return false;
      queued += 1;
      chain = chain
        .then(() => task())
        .catch(() => { /* 单个任务的错误由任务自己处理，不阻断后续任务 */ })
        .finally(() => { queued = Math.max(0, queued - 1); });
      return true;
    },
    idle() { return chain; },
  };
}
