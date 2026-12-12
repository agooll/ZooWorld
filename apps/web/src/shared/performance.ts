let counts: Map<string, number> | undefined;

// Count function invocations, including StrictMode retries, only during diagnostics.
export function countRender(component: string) {
  if (counts) counts.set(component, (counts.get(component) ?? 0) + 1);
}

// Opt-in, local diagnostics. Retain durations only, never text or DOM targets.
export function installPerformanceMonitor() {
  if (typeof PerformanceObserver === "undefined") return;
  const renders = new Map<string, number>();
  counts = renders;
  const durations = new Map<string, number[]>();
  const observers: PerformanceObserver[] = [];
  for (const type of ["longtask", "event"]) {
    if (!PerformanceObserver.supportedEntryTypes.includes(type)) continue;
    const values: number[] = [];
    durations.set(type, values);
    const observer = new PerformanceObserver((list) => {
      for (const entry of list.getEntries()) {
        if (type === "event" && entry.name !== "keydown" && entry.name !== "input") continue;
        values.push(entry.duration);
        if (values.length > 500) values.shift();
      }
    });
    observer.observe(type === "event" ? { type, durationThreshold: 16 } as PerformanceObserverInit : { type });
    observers.push(observer);
  }
  const timing = () => Object.fromEntries([...durations].map(([type, values]) => {
    const sorted = values.slice().sort((a, b) => a - b);
    return [type, { samples: sorted.length, p95Ms: sorted[Math.ceil(sorted.length * 0.95) - 1] ?? null,
      maxMs: sorted.at(-1) ?? null }];
  }));
  const frames: number[] = [];
  let frame: number | undefined;
  function onInput() {
    if (frame !== undefined || typeof requestAnimationFrame === "undefined") return;
    const start = performance.now();
    frame = requestAnimationFrame(() => {
      frame = undefined;
      frames.push(performance.now() - start);
      if (frames.length > 500) frames.shift();
    });
  }
  durations.set("inputToFrame", frames);
  if (typeof document !== "undefined") document.addEventListener("input", onInput, true);
  return {
    report: () => ({ ...timing(), renders: Object.fromEntries(renders) }),
    reset() {
      renders.clear();
      durations.forEach(samples => { samples.length = 0; });
    },
    stop() {
      if (counts === renders) counts = undefined;
      observers.forEach(observer => observer.disconnect());
      if (typeof document !== "undefined") document.removeEventListener("input", onInput, true);
      if (frame !== undefined) cancelAnimationFrame(frame);
    },
  };
}
