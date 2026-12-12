// Only the composer subscribes. Send actions read synchronously even on immediate Enter.
export function createComposerDraft() {
  let text = "";
  const listeners = new Set<() => void>();
  return {
    get: () => text,
    // Ordinary typing doesn't change the toolbar. Only slash completion needs
    // the actual prefix, up to the palette's maximum command length.
    getToolbarSnapshot() {
      const prefix = text.trimStart();
      if (!prefix) return "";
      return prefix.startsWith("/") && prefix.length <= 32 && !prefix.includes("\n")
        ? prefix : "text";
    },
    set(next: string | ((current: string) => string)) {
      const value = typeof next === "function" ? next(text) : next;
      if (value === text) return;
      text = value;
      listeners.forEach((listener) => listener());
    },
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
  };
}

export type ComposerDraft = ReturnType<typeof createComposerDraft>;
