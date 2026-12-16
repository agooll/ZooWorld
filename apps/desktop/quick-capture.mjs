/**
 * W1-4：桌面端全局快速捕获（Quick Capture）。
 *
 * 支持注册全局快捷键、从剪贴板或选区捕获文本/URL、在主窗口隐藏/托盘状态下唤起并派发
 * ask_bot / summarize / save_note / create_todo 等动作，同时对敏感模式做轻量预警提示。
 */

export const DEFAULT_CAPTURE_SHORTCUT = "Alt+Shift+Space";
export const CAPTURE_INTENTS = ["ask_bot", "summarize", "save_note", "create_todo"];
const MAX_CAPTURE_CHARS = 32_000;

const SENSITIVE_HINT_PATTERNS = [
  /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/,
  /\b(?:sk-(?:proj-|ant-api\d+-)?[A-Za-z0-9_-]{20,}|gh[pousr]_[A-Za-z0-9]{20,}|AKIA[0-9A-Z]{16})\b/,
  /(?<!\d)1[3-9]\d{9}(?!\d)/,
];

export function detectUrls(text) {
  const matches = String(text ?? "").match(/https?:\/\/[^\s<>()[\]"']+/gi) ?? [];
  return [...new Set(matches)].slice(0, 8);
}

export function formatQuickCapturePayload({ text, intent = "ask_bot", sourceApp = "", capturedAt = Date.now() }) {
  const normalizedIntent = CAPTURE_INTENTS.includes(intent) ? intent : "ask_bot";
  const raw = String(text ?? "").trim();
  const truncated = raw.length > MAX_CAPTURE_CHARS;
  const content = truncated ? raw.slice(0, MAX_CAPTURE_CHARS) : raw;
  const urls = detectUrls(content);
  const hasSensitiveHint = SENSITIVE_HINT_PATTERNS.some((re) => re.test(content));

  let draft = content;
  if (normalizedIntent === "summarize" && content) {
    draft = `请提炼以下捕获内容的核心结论、关键数据与行动建议：\n\n${content}`;
  } else if (normalizedIntent === "create_todo" && content) {
    draft = `请将以下内容整理为可执行待办清单（含优先级与截止建议）：\n\n${content}`;
  } else if (normalizedIntent === "save_note" && content) {
    draft = `# 快速捕获笔记\n\n- 捕获时间：${new Date(capturedAt).toLocaleString()}\n${urls.length ? `- 来源链接：${urls.join(" ")}\n` : ""}\n${content}`;
  }

  return {
    id: `qc-${capturedAt}-${Math.random().toString(36).slice(2, 8)}`,
    intent: normalizedIntent,
    text: content,
    draft,
    urls,
    sourceApp: String(sourceApp ?? "").slice(0, 120),
    truncated,
    hasSensitiveHint,
    capturedAt,
  };
}

export function createQuickCaptureController({
  globalShortcut,
  clipboard,
  onCapture,
  showMainWindow,
  shortcut = DEFAULT_CAPTURE_SHORTCUT,
} = {}) {
  let activeShortcut = null;
  let desiredShortcut = String(shortcut || DEFAULT_CAPTURE_SHORTCUT).trim() || DEFAULT_CAPTURE_SHORTCUT;
  let pendingCapture = null;

  function register(nextShortcut = desiredShortcut) {
    const target = String(nextShortcut || "").trim();
    if (!target) return { registered: false, shortcut: activeShortcut, error: "快捷键不能为空" };
    if (!globalShortcut || typeof globalShortcut.register !== "function") {
      return { registered: false, shortcut: null, error: "当前环境不支持全局快捷键" };
    }
    if (activeShortcut && typeof globalShortcut.unregister === "function") {
      try { globalShortcut.unregister(activeShortcut); } catch { /* ignore */ }
      activeShortcut = null;
    }
    try {
      const ok = Boolean(globalShortcut.register(target, () => {
        triggerCapture("ask_bot");
      }));
      if (ok) {
        activeShortcut = target;
        desiredShortcut = target;
        return { registered: true, shortcut: activeShortcut };
      }
      return { registered: false, shortcut: null, error: `快捷键 ${target} 注册失败（可能已被其他应用占用）` };
    } catch (error) {
      return { registered: false, shortcut: null, error: error instanceof Error ? error.message : String(error) };
    }
  }

  function triggerCapture(intent = "ask_bot", explicitText) {
    const clipText = explicitText !== undefined
      ? String(explicitText)
      : (typeof clipboard?.readText === "function" ? String(clipboard.readText() ?? "") : "");
    const payload = formatQuickCapturePayload({ text: clipText, intent });
    pendingCapture = payload;
    try { showMainWindow?.(); } catch { /* ignore */ }
    try { onCapture?.(payload); } catch { /* ignore */ }
    return payload;
  }

  function consumePending() {
    const current = pendingCapture;
    pendingCapture = null;
    return current;
  }

  function status() {
    return {
      registered: Boolean(activeShortcut),
      shortcut: activeShortcut ?? desiredShortcut,
      intents: [...CAPTURE_INTENTS],
      hasPending: Boolean(pendingCapture),
    };
  }

  function dispose() {
    if (activeShortcut && typeof globalShortcut?.unregister === "function") {
      try { globalShortcut.unregister(activeShortcut); } catch { /* ignore */ }
    }
    activeShortcut = null;
  }

  return { register, triggerCapture, consumePending, status, dispose };
}
