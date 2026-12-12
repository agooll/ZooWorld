import type { BrowserSessionState } from "../shared/types";

function channel(session: BrowserSessionState) {
  const listeners = new Set<() => void>();
  return {
    get: () => session,
    subscribe(fn: () => void) {
      listeners.add(fn);
      return () => { listeners.delete(fn); };
    },
    update(next: BrowserSessionState) {
      session = next;
      listeners.forEach(fn => fn());
    },
  };
}

// Tie the lifetime of the latest frame to its immutable session metadata.
const channels = new WeakMap<BrowserSessionState, ReturnType<typeof channel>>();
export function frameChannel(session?: BrowserSessionState) {
  return session ? channels.get(session) : undefined;
}

export function createBrowserFeed() {
  const current = new Map<string, { key: string; feed: ReturnType<typeof channel> }>();
  return (id: string, session: BrowserSessionState) => {
    const { frameDataUrl, updatedAt, ...metadata } = session;
    const key = JSON.stringify(metadata);
    const previous = current.get(id);
    if (previous?.key === key) {
      previous.feed.update(session);
      return undefined;
    }
    const feed = channel(session);
    current.set(id, { key, feed });
    const snapshot = { ...metadata, updatedAt };
    channels.set(snapshot, feed);
    return snapshot;
  };
}
