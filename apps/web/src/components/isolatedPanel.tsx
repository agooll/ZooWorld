import { memo, useLayoutEffect, useRef, type ComponentType } from "react";

// Keep event handlers current even when a panel skips rendering. UI data
// and optional-handler availability still participate in React's shallow compare.
export function isolatedPanel<P extends object>(Panel: ComponentType<P>) {
  const Content = memo(Panel);
  return function PanelBoundary(props: P) {
    const latest = useRef(props);
    const handlers = useRef(new Map<string, (...args: unknown[]) => unknown>());
    useLayoutEffect(() => { latest.current = props; });
    const stable = { ...props } as Record<string, unknown>;
    for (const key of Object.keys(stable)) {
      if (!/^on[A-Z]/.test(key) || typeof stable[key] !== "function") continue;
      if (!handlers.current.has(key)) {
        handlers.current.set(key, (...args) => {
          const fn = (latest.current as Record<string, unknown>)[key];
          if (typeof fn === "function") return fn(...args);
        });
      }
      stable[key] = handlers.current.get(key);
    }
    return <Content {...stable as P} />;
  };
}
