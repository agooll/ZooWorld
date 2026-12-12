import { useLayoutEffect, useMemo, useRef } from "react";

// Keep row callbacks stable without capturing an old thread or draft.
export function useStableHandler<T extends ((...args: never[]) => unknown) | undefined>(handler: T): T {
  const ref = useRef(handler);
  useLayoutEffect(() => { ref.current = handler; }, [handler]);
  const enabled = !!handler;
  return useMemo(() => (enabled ? (...args: never[]) => ref.current?.(...args) : undefined) as T, [enabled]);
}
