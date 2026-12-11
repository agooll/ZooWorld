import { useCallback, useEffect, useState } from "react";

interface BeforeInstallPromptEventLike extends Event {
  prompt(): Promise<void>;
  userChoice: Promise<{ outcome: "accepted" | "dismissed" }>;
}

let deferredInstallPrompt: BeforeInstallPromptEventLike | null = null;
const listeners = new Set<() => void>();

function notifyListeners() {
  for (const fn of listeners) fn();
}

if (typeof window !== "undefined") {
  window.addEventListener("beforeinstallprompt", (event) => {
    event.preventDefault();
    deferredInstallPrompt = event as BeforeInstallPromptEventLike;
    notifyListeners();
  });
  window.addEventListener("appinstalled", () => {
    deferredInstallPrompt = null;
    notifyListeners();
  });
}

export function isStandalonePwa(): boolean {
  if (typeof window === "undefined") return false;
  const mediaStandalone = typeof window.matchMedia === "function"
    && window.matchMedia("(display-mode: standalone)").matches;
  const navStandalone = Boolean((window.navigator as unknown as { standalone?: boolean }).standalone);
  return mediaStandalone || navStandalone;
}

export function isIosSafari(): boolean {
  if (typeof window === "undefined") return false;
  const ua = window.navigator.userAgent || "";
  const isIos = /iPhone|iPad|iPod/i.test(ua)
    || (ua.includes("Macintosh") && "ontouchend" in document);
  const isOtherBrowser = /CriOS|FxiOS|EdgiOS|OPiOS/i.test(ua);
  return isIos && !isOtherBrowser;
}

export function usePwaInstall() {
  const [canPrompt, setCanPrompt] = useState(() => deferredInstallPrompt !== null);
  const [installed, setInstalled] = useState(() => isStandalonePwa());
  const [iosSafari] = useState(() => isIosSafari());

  useEffect(() => {
    const sync = () => {
      setCanPrompt(deferredInstallPrompt !== null);
      setInstalled(isStandalonePwa());
    };
    listeners.add(sync);
    sync();
    return () => { listeners.delete(sync); };
  }, []);

  const triggerInstall = useCallback(async (): Promise<"accepted" | "dismissed" | "unavailable"> => {
    const promptEv = deferredInstallPrompt;
    if (!promptEv) return "unavailable";
    try {
      await promptEv.prompt();
      const choice = await promptEv.userChoice;
      if (choice.outcome === "accepted") {
        deferredInstallPrompt = null;
        notifyListeners();
      }
      return choice.outcome;
    } catch {
      return "dismissed";
    }
  }, []);

  return { canPrompt, installed, iosSafari, triggerInstall };
}
