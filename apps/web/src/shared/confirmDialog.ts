export type ConfirmTone = "danger" | "warning" | "primary";

export interface ConfirmOptions {
  title: string;
  message: string;
  detail?: string;
  confirmLabel?: string;
  cancelLabel?: string;
  tone?: ConfirmTone;
}

export interface ConfirmRequest extends ConfirmOptions {
  id: number;
  tone: ConfirmTone;
  confirmLabel: string;
  cancelLabel: string;
}

interface PendingEntry {
  request: ConfirmRequest;
  resolve: (confirmed: boolean) => void;
}

export interface ConfirmController {
  request: (options: ConfirmOptions) => Promise<boolean>;
  resolveCurrent: (confirmed: boolean) => void;
  clearAll: () => void;
  subscribe: (listener: (current: ConfirmRequest | null) => void) => () => void;
  getCurrent: () => ConfirmRequest | null;
}

export function createConfirmController(): ConfirmController {
  let nextId = 1;
  const queue: PendingEntry[] = [];
  const listeners = new Set<(current: ConfirmRequest | null) => void>();

  const currentRequest = (): ConfirmRequest | null => queue[0]?.request ?? null;

  const emit = () => {
    const active = currentRequest();
    for (const listener of listeners) {
      listener(active);
    }
  };

  const request = (options: ConfirmOptions): Promise<boolean> => {
    const tone = options.tone ?? "danger";
    const entry: PendingEntry = {
      request: {
        ...options,
        id: nextId++,
        tone,
        confirmLabel: options.confirmLabel ?? (tone === "danger" ? "确定删除" : "确定"),
        cancelLabel: options.cancelLabel ?? "取消",
      },
      resolve: () => {},
    };
    const promise = new Promise<boolean>((resolve) => {
      entry.resolve = resolve;
    });
    queue.push(entry);
    if (queue.length === 1) emit();
    return promise;
  };

  const resolveCurrent = (confirmed: boolean) => {
    const active = queue.shift();
    if (!active) return;
    active.resolve(confirmed);
    emit();
  };

  const clearAll = () => {
    while (queue.length > 0) {
      const entry = queue.shift();
      entry?.resolve(false);
    }
    emit();
  };

  const subscribe = (listener: (current: ConfirmRequest | null) => void): (() => void) => {
    listeners.add(listener);
    listener(currentRequest());
    return () => {
      listeners.delete(listener);
    };
  };

  return {
    request,
    resolveCurrent,
    clearAll,
    subscribe,
    getCurrent: currentRequest,
  };
}

export const confirmController = createConfirmController();

export function confirmAction(options: ConfirmOptions): Promise<boolean> {
  return confirmController.request(options);
}
