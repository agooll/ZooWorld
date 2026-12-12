import type { SetStateAction } from "react";

export function createChannel<T>(initial: T) {
  let value = initial;
  let snapshot = initial;
  const live = new Set<() => void>();
  const committed = new Set<() => void>();
  function subscribe(set: Set<() => void>) {
    return (fn: () => void) => {
      set.add(fn);
      return () => { set.delete(fn); };
    };
  }
  function apply(update: SetStateAction<T>, transient: boolean) {
    const next = typeof update === "function" ? (update as (current: T) => T)(value) : update;
    const changed = value !== next;
    const commit = !transient && snapshot !== next;
    value = next;
    if (commit) snapshot = next;
    if (changed) live.forEach(fn => fn());
    if (commit) committed.forEach(fn => fn());
  }
  return {
    get: () => value, subscribe: subscribe(live),
    getSnapshot: () => snapshot, subscribeSnapshot: subscribe(committed),
    set: (next: SetStateAction<T>) => apply(next, false),
    stream: (next: SetStateAction<T>) => apply(next, true),
  };
}

export type Channel<T> = ReturnType<typeof createChannel<T>>;
