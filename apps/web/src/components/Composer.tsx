import { ComposerModelControls, type ComposerModelSettings } from "./ComposerModelControls";
import { ComposerModeMenu, ComposerPlusMenu } from "./ComposerMenus";
import { lazy, Suspense } from "react";
import type { BenchContext } from "./Workbench";
const Workbench = lazy(() => import("./Workbench"));
import { countRender } from "../shared/performance";
import { ArrowUp, Check, ChevronDown, CircleAlert, FileText, LoaderCircle, MicOff, Square, X } from "lucide-react";
import {
  forwardRef,
  useCallback,
  useSyncExternalStore,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type ForwardedRef,
  type KeyboardEvent,
} from "react";
import type { ComposerDraft } from "../hooks/composerDraft";
import { useVoiceInput, speakText, stopSpeaking } from "../hooks/useVoiceInput";
import type { AttachmentInfo, TurnMode } from "../shared/types";
import { getTextOnlyAttachmentWarning, type ComposerBusyMode } from "./chat/chatStatus";
import { parseSlashSetupCommand } from "./personaSetup";
import { canSubmitComposer } from "./uiLayout";

const DOCUMENT_EXTENSIONS = new Set([
  ".txt", ".md", ".markdown", ".json", ".csv", ".yaml", ".yml",
  ".xml", ".ts", ".tsx", ".js", ".jsx", ".py", ".css", ".pdf",
  ".docx", ".xlsx", ".pptx",
]);

function isSupportedAttachmentFile(file: File): boolean {
  if (file.type.startsWith("image/")) return true;
  if (file.type.startsWith("text/") || file.type === "application/json" || file.type === "application/pdf") return true;
  const lower = file.name.toLowerCase();
  return [...DOCUMENT_EXTENSIONS].some((ext) => lower.endsWith(ext));
}

export type ComposerSlashAction =
  | "new_chat"
  | "new_room"
  | "hub"
  | "apps"
  | "dream"
  | "boost"
  | "compact"
  | "stop_all"
  | "resume_all";

interface ComposerProps {
  bench?: BenchContext;
  modelSettings?: ComposerModelSettings;
  draftStore?: ComposerDraft;
  value: string;
  placeholder?: string;
  mode?: TurnMode;
  turbo?: boolean;
  onTurboChange?: (enabled: boolean) => void;
  boost?: boolean;
  onBoostChange?: (enabled: boolean) => void;
  planModeDisabled?: boolean;
  planModeDisabledReason?: string;
  onModeChange?: (mode: TurnMode) => void;
  attachments?: AttachmentInfo[];
  uploading?: boolean;
  attachmentsDisabled?: boolean;
  attachmentsDisabledReason?: string;
  disabled?: boolean;
  sending: boolean;
  running: boolean;
  queuedCount?: number;
  busyMode?: ComposerBusyMode;
  onBusyModeChange?: (mode: ComposerBusyMode) => void;
  canMidTurnSteer?: boolean;
  canInterruptAndRedirect?: boolean;
  goalSteerAvailable?: boolean;
  stopLabel?: string;
  interrupting?: boolean;
  liveStatusText?: string;
  onInterrupt?: () => void;
  onPrioritizeThread?: () => void;
  onBusySend?: (mode: ComposerBusyMode) => void;
  history?: string[];
  threadKey?: string;
  nextSuggestion?: string;
  onChange: (value: string) => void;
  onAttachFiles: (files: File[]) => void;
  onRemoveAttachment?: (attachmentId: string) => void;
  onOpenSetupWizard?: (seed?: string) => void;
  onSlashAction?: (action: ComposerSlashAction) => void;
  isRoom?: boolean;
  voiceEnabled?: boolean;
  voiceLang?: string;
  onSend: () => void;
}

function buildSlashItems({
  value,
  isRoom,
  onModeChange,
  onOpenSetupWizard,
  onSlashAction,
  onClear,
}: {
  value: string;
  isRoom?: boolean;
  onModeChange?: (mode: TurnMode) => void;
  onOpenSetupWizard?: (seed?: string) => void;
  onSlashAction?: (action: ComposerSlashAction) => void;
  onClear: () => void;
}) {
  const trimmed = value.trimStart();
  if (!trimmed.startsWith("/") || trimmed.includes("\n") || trimmed.length > 32) return [];
  const cmd = trimmed.toLowerCase();
  const candidates: Array<{ id: string; label: string; desc: string; run: () => void }> = [];
  if (onModeChange) {
    candidates.push(
      { id: "learn", label: "/learn", desc: "切换到经验学习模式（提炼并沉淀长期记忆）", run: () => { onClear(); onModeChange("learn"); } },
      { id: "plan", label: "/plan", desc: "切换到仅规划只读模式", run: () => { onClear(); onModeChange("plan"); } },
      { id: "execute", label: "/execute", desc: "切换到正常执行模式", run: () => { onClear(); onModeChange("execute"); } },
    );
  }
  if (isRoom && onSlashAction) {
    candidates.push(
      { id: "stop_all", label: "/stop @所有人", desc: "暂停当前群聊全部成员发言", run: () => { onClear(); onSlashAction("stop_all"); } },
      { id: "resume_all", label: "/resume @所有人", desc: "恢复当前群聊成员继续发言", run: () => { onClear(); onSlashAction("resume_all"); } },
    );
  }
  if (onSlashAction) {
    candidates.push(
      { id: "new", label: "/new", desc: "新建一段对话", run: () => { onClear(); onSlashAction("new_chat"); } },
      { id: "team", label: "/team", desc: "创建群聊协作小队", run: () => { onClear(); onSlashAction("new_room"); } },
      { id: "hub", label: "/hub", desc: "打开总览中心与离开摘要", run: () => { onClear(); onSlashAction("hub"); } },
      { id: "apps", label: "/apps", desc: "打开「我的小应用」", run: () => { onClear(); onSlashAction("apps"); } },
      { id: "dream", label: "/dream", desc: "打开「关于我」画像与记忆整理", run: () => { onClear(); onSlashAction("dream"); } },
      { id: "boost", label: "/boost", desc: "切换 ⚡ Boost 长程自主推进模式", run: () => { onClear(); onSlashAction("boost"); } },
      { id: "compact", label: "/compact", desc: "立即整理并压缩当前会话上下文", run: () => { onClear(); onSlashAction("compact"); } },
    );
  }
  if (onOpenSetupWizard) {
    candidates.push(
      { id: "setup", label: "/setup", desc: "引导配置机器人人设、职责与边界", run: () => { onClear(); onOpenSetupWizard(); } },
    );
  }
  return candidates.filter((item) => item.label.toLowerCase().startsWith(cmd) || item.id.startsWith(cmd.slice(1)));
}

function ComposerSlashPalette({
  items,
}: {
  items: Array<{ id: string; label: string; desc: string; run: () => void }>;
}) {
  if (items.length === 0) return null;
  return (
    <div className="composer-slash-menu" role="listbox" aria-label="快捷斜杠命令">
      {items.map((item) => (
        <button key={item.id} type="button" className="composer-slash-item" onClick={item.run}>
          <code>{item.label}</code>
          <span>{item.desc}</span>
        </button>
      ))}
    </div>
  );
}

export const Composer = forwardRef<HTMLTextAreaElement, ComposerProps>(function Composer(
  {
    value,
    draftStore, bench, modelSettings,
    placeholder = "给 Zoo World 发送消息…",
    mode = "execute",
    turbo = false,
    onTurboChange,
    boost = false,
    onBoostChange,
    planModeDisabled = false,
    planModeDisabledReason = "当前模型不支持仅规划模式",
    onModeChange,
    attachments = [],
    uploading = false,
    attachmentsDisabled = false,
    attachmentsDisabledReason = "当前模型不支持附件",
    disabled,
    sending,
    running,
    queuedCount = 0,
    busyMode = "queue",
    onBusyModeChange,
    canMidTurnSteer = false,
    canInterruptAndRedirect = false,
    goalSteerAvailable = false,
    stopLabel = "停止",
    interrupting = false,
    liveStatusText,
    onInterrupt,
    onPrioritizeThread,
    onBusySend,
    history = [],
    threadKey,
    nextSuggestion,
    onChange,
    onAttachFiles,
    onRemoveAttachment,
    onOpenSetupWizard,
    onSlashAction,
    isRoom = false,
    voiceEnabled = true,
    voiceLang = "zh-CN",
    onSend,
  },
  forwardedRef: ForwardedRef<HTMLTextAreaElement>,
) {
  countRender("Composer");
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);
  const fileRef = useRef<HTMLInputElement | null>(null);
  const splitRef = useRef<HTMLDivElement | null>(null);
  const valueRef = useRef(value);
  valueRef.current = value;
  const [benchOpen, setBenchOpen] = useState(false);
  const [modelPending,setModelPending] = useState(false);
  const modelPendingRef=useRef(false);
  const updateModelSettings=useCallback(async (work:()=>Promise<void>)=>{
    if(modelPendingRef.current)return;
    modelPendingRef.current=true;setModelPending(true);
    try { await work(); } finally { modelPendingRef.current=false;setModelPending(false); }
  },[]);
  const changeComposerModel=useCallback((model: string,scope: import("./ModelPicker").ModelScope)=>updateModelSettings(()=>modelSettings!.onModelChange(model,scope)),[modelSettings,updateModelSettings]);
  const changeComposerEffort=useCallback((effort:string|null)=>updateModelSettings(()=>modelSettings!.onEffortChange(effort)),[modelSettings,updateModelSettings]);
  const [busyMenuOpen, setBusyMenuOpen] = useState(false);
  const [dismissedSuggestion, setDismissedSuggestion] = useState<string | null>(null);
  const [dismissedVoiceError, setDismissedVoiceError] = useState<string | null>(null);
  const [doubleEnterHintUntil, setDoubleEnterHintUntil] = useState(0);
  const lastQueueEnterAtRef = useRef(0);
  const [talk,setTalk] = useState(false);
  const talkWaiting = useRef(false);
  const voice = useVoiceInput({
    enabled: voiceEnabled && !disabled,
    lang: voiceLang,
    onTranscript: (chunk) => {
      const cur = draftStore?.get() ?? valueRef.current;
      const sep = cur && !/[\s\n]$/.test(cur) ? " " : "";
      onChange(`${cur}${sep}${chunk}`);
    },
  });
  useEffect(()=>{
    if(!talk)return;
    const end=()=>{voice.stop();stopSpeaking();setTalk(false);talkWaiting.current=false;};
    if (disabled || voice.error || document.hidden) { end(); return; }
    document.addEventListener("visibilitychange",end);
    return ()=>document.removeEventListener("visibilitychange",end);
  },[talk,disabled,voice.error,voice.stop]);
  useEffect(()=>{
    if(!talk)return;
    if(running){voice.stop();talkWaiting.current=true;return;}
    if(!talkWaiting.current)return;
    talkWaiting.current=false;
    let alive=true;
    const timer=setTimeout(()=>{
      const reply=bench?.latest();
      if(!reply||!speakText(reply,{lang:voiceLang,onEnd:()=>{if(alive&&!document.hidden)voice.start();}}))setTalk(false);
    },350);
    return ()=>{alive=false;clearTimeout(timer);stopSpeaking();};
  },[talk,running,threadKey]);
  useEffect(()=>{
    setTalk(false);talkWaiting.current=false;
    return ()=>{voice.stop();};
  },[threadKey,voice.stop]);
  const slashItems = buildSlashItems({
    value,
    isRoom,
    onModeChange,
    onOpenSetupWizard,
    onSlashAction,
    onClear: () => onChange(""),
  });
  const historyIndexRef = useRef(-1);
  const stashedDraftRef = useRef("");
  const lastThreadKeyRef = useRef(threadKey);
  if (lastThreadKeyRef.current !== threadKey) {
    lastThreadKeyRef.current = threadKey;
    historyIndexRef.current = -1;
    stashedDraftRef.current = "";
  }
  const effectiveBusyMode: ComposerBusyMode = goalSteerAvailable
    ? "goal_instruction"
    : busyMode === "steer" && canMidTurnSteer
      ? "steer"
      : busyMode === "interrupt" && canInterruptAndRedirect
        ? "interrupt"
        : "queue";
  const isBusyAction = running || goalSteerAvailable;
  const textOnlyAction = effectiveBusyMode === "steer" || effectiveBusyMode === "goal_instruction";
  const blockedByTextOnlyAttachments = isBusyAction && textOnlyAction && attachments.length > 0;
  const blockedByAttachments = attachmentsDisabled && attachments.length > 0;
  const canSend = canSubmitComposer({
    value: textOnlyAction && isBusyAction ? (value.trim() ? value : "") : value,
    attachmentsCount: textOnlyAction && isBusyAction ? 0 : attachments.length,
    mode: textOnlyAction && isBusyAction ? undefined : mode,
    disabled,
    sending,
    uploading,
    attachmentsDisabled,
  }) && !blockedByTextOnlyAttachments && !modelPending;

  useEffect(() => {
    if (!isBusyAction) setBusyMenuOpen(false);
  }, [isBusyAction]);

  useEffect(() => {
    if (!busyMenuOpen) return;
    const onPointerDown = (event: PointerEvent) => {
      if (!splitRef.current?.contains(event.target as Node)) setBusyMenuOpen(false);
    };
    const onKeyDown = (event: globalThis.KeyboardEvent) => {
      if (event.key === "Escape") setBusyMenuOpen(false);
    };
    document.addEventListener("pointerdown", onPointerDown);
    document.addEventListener("keydown", onKeyDown);
    return () => {
      document.removeEventListener("pointerdown", onPointerDown);
      document.removeEventListener("keydown", onKeyDown);
    };
  }, [busyMenuOpen]);

  const setRefs = useCallback((node: HTMLTextAreaElement | null) => {
    textareaRef.current = node;
    if (typeof forwardedRef === "function") forwardedRef(node);
    else if (forwardedRef) forwardedRef.current = node;
  }, [forwardedRef]);

  useLayoutEffect(() => {
    const textarea = textareaRef.current;
    if (!textarea) return;
    const nativeSizing = window.CSS?.supports("field-sizing", "content");
    const sync = () => {
      // Let the browser own typing, selection and IME. Only external edits
      // (clear, history, mentions, voice, etc.) need to write to the DOM.
      if (draftStore && textarea.value !== draftStore.get()) textarea.value = draftStore.get();
      if (nativeSizing) return;
      textarea.style.height = "0px";
      const sh = textarea.scrollHeight;
      textarea.style.height = Math.min(Math.max(sh, 22), 140) + "px";
      textarea.style.overflowY = sh > 140 ? "auto" : "hidden";
    };
    sync();
    return draftStore?.subscribe(sync);
  }, [draftStore, value]);

  const handleSubmit = () => {
    if (modelPendingRef.current) return;
    const value = draftStore?.get() ?? valueRef.current;
    if (voice.listening) voice.stop();
    const slashSetup = onOpenSetupWizard ? parseSlashSetupCommand(value) : { matched: false };
    if (slashSetup.matched) {
      historyIndexRef.current = -1;
      stashedDraftRef.current = "";
      onChange("");
      onOpenSetupWizard?.(slashSetup.seed);
      return;
    }
    const trimmedCmd = value.trim().toLowerCase();
    const exactSlash = slashItems.find(
      (item) => item.id !== "learn" && item.label.toLowerCase() === trimmedCmd,
    );
    if (exactSlash) {
      historyIndexRef.current = -1;
      stashedDraftRef.current = "";
      exactSlash.run();
      return;
    }
    if (canSend) {
      historyIndexRef.current = -1;
      stashedDraftRef.current = "";
      setBusyMenuOpen(false);
      if (isBusyAction && onBusySend) {
        onBusySend(effectiveBusyMode);
      } else {
        onSend();
      }
    }
  };

  const onKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    if (event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229) return;
    const value = draftStore?.get() ?? valueRef.current;
    const activeSuggestion = nextSuggestion
      && nextSuggestion !== dismissedSuggestion
      && !value.trim()
      && !disabled
      && !sending
      && !running
      ? nextSuggestion
      : "";
    if (event.key === "Tab" && activeSuggestion && !event.altKey && !event.ctrlKey && !event.metaKey && !event.shiftKey) {
      event.preventDefault();
      onChange(activeSuggestion);
      return;
    }
    if (event.key === "Escape" && activeSuggestion) {
      setDismissedSuggestion(activeSuggestion);
      return;
    }
    if (
      event.key === "Enter" &&
      !event.shiftKey
    ) {
      event.preventDefault();
      if (modelPendingRef.current) return;
      // 运行中且处于排队模式：1.5s 内连按两次 Enter 立即触发插队/转向，不打断常规单按逻辑
      if (running && effectiveBusyMode === "queue" && value.trim()) {
        const now = Date.now();
        if (now - lastQueueEnterAtRef.current <= 1500) {
          lastQueueEnterAtRef.current = 0;
          setDoubleEnterHintUntil(0);
          const immediateMode: ComposerBusyMode = canMidTurnSteer ? "steer" : canInterruptAndRedirect ? "interrupt" : "queue";
          if (immediateMode !== "queue" && onBusySend) {
            onBusySend(immediateMode);
            return;
          }
          onSend();
          onPrioritizeThread?.();
          return;
        }
        lastQueueEnterAtRef.current = now;
        setDoubleEnterHintUntil(now + 1500);
        return;
      }
      handleSubmit();
      return;
    }
    const el = textareaRef.current;
    if (!el || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
    if (event.key === "ArrowUp" && history.length > 0 && el.selectionStart === 0 && el.selectionEnd === 0) {
      event.preventDefault();
      if (historyIndexRef.current === -1) stashedDraftRef.current = value;
      const nextIdx = Math.min(history.length - 1, historyIndexRef.current + 1);
      historyIndexRef.current = nextIdx;
      const nextValue = history[history.length - 1 - nextIdx] ?? "";
      onChange(nextValue);
      requestAnimationFrame(() => el.setSelectionRange(0, 0));
      return;
    }
    if (event.key === "ArrowDown" && historyIndexRef.current >= 0 && el.selectionStart === value.length && el.selectionEnd === value.length) {
      event.preventDefault();
      const nextIdx = historyIndexRef.current - 1;
      historyIndexRef.current = nextIdx;
      const nextValue = nextIdx < 0 ? stashedDraftRef.current : (history[history.length - 1 - nextIdx] ?? "");
      onChange(nextValue);
      requestAnimationFrame(() => el.setSelectionRange(nextValue.length, nextValue.length));
    }
  };

  const fromClipboard = (event: React.ClipboardEvent<HTMLTextAreaElement>) => {
    const files = Array.from(event.clipboardData?.files ?? []).filter(isSupportedAttachmentFile);
    if (files.length === 0) return;
    // 粘贴附件时不要同时把二进制内容当文本塞进输入框。
    event.preventDefault();
    onAttachFiles(files);
  };

  const visibleVoiceError = voice.error && voice.error !== dismissedVoiceError ? voice.error : null;
  const showComposerHint = Boolean(
    voice.listening
      || visibleVoiceError
      || goalSteerAvailable
      || running
      || turbo
      || attachmentsDisabled
      || mode === "plan"
      || mode === "learn",
  );

  return (
    <form
      className={`composer ${sending ? "is-sending" : ""} ${mode === "plan" ? "is-plan" : mode === "learn" ? "is-learn" : ""}`}
      onSubmit={(event) => {
        event.preventDefault();
        handleSubmit();
      }}
      onDragOver={(event) => {
        if (Array.from(event.dataTransfer.types).includes("Files")) event.preventDefault();
      }}
      onDrop={(event) => {
        const files = Array.from(event.dataTransfer.files ?? []).filter(isSupportedAttachmentFile);
        if (files.length === 0) return;
        event.preventDefault();
        onAttachFiles(files);
      }}
      aria-label="发送消息给 Zoo World"
    >
      {blockedByAttachments && (
        <div className="composer-capability-warning" role="status">
          <CircleAlert size={14} />
          <span>{attachmentsDisabledReason}，请先移除待发送附件或切换模型。</span>
        </div>
      )}
      {!blockedByAttachments && blockedByTextOnlyAttachments && (
        <div className="composer-capability-warning" role="status">
          <CircleAlert size={14} />
          <span>{getTextOnlyAttachmentWarning(effectiveBusyMode)}</span>
        </div>
      )}
      {attachments.length > 0 && (
        <div className="composer-attachments" aria-label="待发送附件">
          {attachments.map((attachment) => {
            const isImage = attachment.mimeType.startsWith("image/");
            return (
              <div key={attachment.id} className={`composer-attachment ${isImage ? "" : "composer-attachment-file"}`}>
                {isImage ? (
                  <img src={`/api/attachments/${encodeURIComponent(attachment.id)}`} alt={attachment.name} />
                ) : (
                  <span className="composer-file-chip" title={`${attachment.name} · ${Math.ceil(attachment.size / 1024)} KB`}>
                    <FileText size={14} />
                    <span>{attachment.name}</span>
                  </span>
                )}
                <button
                  type="button"
                  className="composer-attachment-remove"
                  aria-label={`移除附件 ${attachment.name}`}
                  title="移除"
                  onClick={() => onRemoveAttachment?.(attachment.id)}
                >
                  <X size={12} />
                </button>
              </div>
            );
          })}
          {uploading && (
            <div className="composer-attachment is-uploading" role="status" aria-label="正在上传附件">
              <LoaderCircle className="spin" size={16} />
            </div>
          )}
        </div>
      )}
      <ComposerSlashPalette items={slashItems} />
      {nextSuggestion && nextSuggestion !== dismissedSuggestion && !value.trim() && !disabled && !sending && !running && (
        <div className="composer-next-suggestion" aria-label="下一步建议">
          <button
            type="button"
            className="composer-suggestion-pill"
            onClick={() => onChange(nextSuggestion)}
            title="按 Tab 或点击自动填入"
          >
            <span>建议：{nextSuggestion}</span>
            <kbd>Tab</kbd>
          </button>
          <button
            type="button"
            className="composer-suggestion-dismiss"
            aria-label="忽略下一步建议"
            onClick={() => setDismissedSuggestion(nextSuggestion)}
          >
            <X size={12} />
          </button>
        </div>
      )}
      <textarea
        ref={setRefs}
        rows={1}
        value={draftStore ? undefined : value}
        disabled={disabled || sending}
        onChange={(event) => onChange(event.target.value)}
        onKeyDown={onKeyDown}
        onPaste={fromClipboard}
        placeholder={
          disabled
            ? "当前暂不可输入…"
            : mode === "plan"
              ? "仅规划模式：只读探索并生成方案，不写入文件…"
              : mode === "learn" && placeholder === "给 Zoo World 发送消息…"
                ? "输入要总结沉淀的主题，或直接发送提取本对话关键经验…"
                : placeholder
        }
        aria-label="消息内容"
      />
      <input
        ref={fileRef}
        type="file"
        accept="image/png,image/jpeg,image/webp,image/gif,.txt,.md,.markdown,.json,.csv,.yaml,.yml,.xml,.ts,.tsx,.js,.jsx,.py,.css,.pdf,.docx,.xlsx,.pptx"
        multiple
        hidden
        disabled={attachmentsDisabled}
        onChange={(event) => {
          const files = Array.from(event.target.files ?? []);
          if (files.length > 0) onAttachFiles(files);
          event.target.value = "";
        }}
      />
      {benchOpen && bench && (
        <Suspense fallback={<span className="composer-hint-text">载入中…</span>}>
          <Workbench
            startTalk={voiceEnabled && !disabled && !running && !sending && !isRoom ? () => { setTalk(true); voice.start(); } : undefined}
            hasFiles={attachments.length > 0}
            key={bench.thread}
            context={bench}
            initial={draftStore?.get() ?? value}
            close={() => setBenchOpen(false)}
            attach={attachmentsDisabled || uploading ? undefined : onAttachFiles}
            insert={(text) => onChange([draftStore?.get() ?? value, text].filter(Boolean).join("\n\n"))}
          />
        </Suspense>
      )}
      {showComposerHint && (
        <div
          className={`composer-hint composer-status-strip ${voice.listening || running || goalSteerAvailable ? "is-running" : ""} ${visibleVoiceError ? "is-error" : ""}`}
          title={visibleVoiceError ?? (running || goalSteerAvailable ? liveStatusText || undefined : undefined)}
        >
          {voice.listening ? (
            <>
              <span className="mini-pulse" />
              <span className="composer-hint-text">{voice.interim ? `听写中：${voice.interim}` : "正在聆听语音输入…"}</span>
            </>
          ) : visibleVoiceError ? (
            <>
              <CircleAlert size={12} />
              <span className="composer-hint-text">{visibleVoiceError}</span>
              <button
                type="button"
                className="composer-hint-dismiss"
                aria-label="忽略语音提示"
                onClick={() => setDismissedVoiceError(visibleVoiceError)}
              >
                <X size={11} />
              </button>
            </>
          ) : goalSteerAvailable ? (
            <>
              <span className="mini-pulse" />
              <span className="composer-hint-text">{liveStatusText || "目标步骤运行中 · 可直接补充要求"}</span>
            </>
          ) : running ? (
            <>
              <span className="mini-pulse" />
              <span className="composer-hint-text">
                {doubleEnterHintUntil > Date.now()
                  ? "1.5 秒内再按一次 Enter 立即插队/转向"
                  : (liveStatusText || (queuedCount > 0 ? `排队 ${queuedCount} 条，可继续发送或停止` : "运行中 · 可继续发送排队"))}
              </span>
            </>
          ) : turbo ? (
            <span className="composer-hint-text">Turbo · 自动放行读取与单文件编辑</span>
          ) : attachmentsDisabled ? (
            <span className="composer-hint-text">{attachmentsDisabledReason}</span>
          ) : mode === "learn" ? (
            <span className="composer-hint-text">/learn · 提炼并沉淀可复用经验到长期记忆</span>
          ) : (
            <span className="composer-hint-text">仅规划 · 只读输出方案</span>
          )}
        </div>
      )}
      <div className={`composer-footer${modelSettings ? " has-model-controls" : ""}`}>
        <div className="composer-tools">
          {onModeChange && (
            <ComposerModeMenu
              mode={mode}
              turbo={turbo}
              boost={boost}
              disabled={disabled || sending}
              planModeDisabled={planModeDisabled}
              planModeDisabledReason={planModeDisabledReason}
              onModeChange={onModeChange}
              onTurboChange={onTurboChange}
              onBoostChange={onBoostChange}
            />
          )}
          {modelSettings && (
            <ComposerModelControls
              settings={modelSettings}
              disabled={Boolean(disabled || sending || running || modelPending)}
              onChangeModel={changeComposerModel}
              onChangeEffort={changeComposerEffort}
            />
          )}
        </div>
        <div className="composer-actions">
          {talk && (
            <button
              type="button"
              className="composer-stop-button"
              onClick={() => { voice.stop(); stopSpeaking(); setTalk(false); talkWaiting.current = false; }}
            >
              结束对话
            </button>
          )}
          {voiceEnabled && voice.listening && (
            <button
              type="button"
              className="icon-button composer-voice is-listening"
              onClick={voice.toggle}
              disabled={disabled || sending}
              aria-pressed="true"
              aria-label="停止语音听写"
              title="点击停止语音听写"
            >
              <MicOff size={15} />
            </button>
          )}
          <ComposerPlusMenu
            hasBench={Boolean(bench)}
            onOpenBench={() => setBenchOpen(true)}
            onPickFiles={() => fileRef.current?.click()}
            uploading={uploading}
            attachmentsDisabled={attachmentsDisabled}
            attachmentsDisabledReason={attachmentsDisabledReason}
            voiceEnabled={voiceEnabled}
            voiceSupported={voice.supported}
            voiceListening={voice.listening}
            voiceError={voice.error}
            voiceLang={voiceLang}
            onToggleVoice={() => {
              setDismissedVoiceError(null);
              voice.toggle();
            }}
            onInsertSlash={() => {
              onChange("/");
              requestAnimationFrame(() => textareaRef.current?.focus());
            }}
            disabled={disabled || sending}
          />
          {running && queuedCount > 0 && onPrioritizeThread && (
            <button
              type="button"
              className="composer-stop-button"
              onClick={onPrioritizeThread}
              title="暂停当前后台任务并优先执行你的排队消息"
            >
              <span>立即插队</span>
            </button>
          )}
          {running && onInterrupt && (
            <button
              type="button"
              className="composer-stop-button"
              disabled={interrupting}
              onClick={onInterrupt}
              title={stopLabel}
            >
              <Square size={12} />
              <span>{interrupting ? "停止中…" : stopLabel}</span>
            </button>
          )}
          {isBusyAction ? (
            <div className={`composer-split-send mode-${effectiveBusyMode}`} ref={splitRef}>
              <button
                type="submit"
                className="composer-split-primary"
                disabled={!canSend}
                aria-label={sending ? "正在提交" : effectiveBusyMode === "steer" ? "引导当前任务" : effectiveBusyMode === "interrupt" ? "中断当前并改道" : effectiveBusyMode === "goal_instruction" ? "补充步骤要求" : "排队发送"}
              >
                {sending && <LoaderCircle className="spin" size={14} />}
                <span>
                  {effectiveBusyMode === "goal_instruction"
                    ? "补充步骤要求"
                    : effectiveBusyMode === "steer"
                      ? "引导当前任务"
                      : effectiveBusyMode === "interrupt"
                        ? "中断并改道"
                        : "排队发送"}
                </span>
              </button>
              {!goalSteerAvailable && (canMidTurnSteer || canInterruptAndRedirect) && onBusyModeChange && (
                <>
                  <button
                    type="button"
                    className="composer-split-caret"
                    aria-haspopup="menu"
                    aria-expanded={busyMenuOpen}
                    aria-label="选择运行中发送方式"
                    onClick={() => setBusyMenuOpen((open) => !open)}
                  >
                    <ChevronDown size={14} />
                  </button>
                  {busyMenuOpen && (
                    <div className="composer-busy-menu" role="menu" aria-label="运行中发送方式">
                      <button
                        type="button"
                        role="menuitemradio"
                        aria-checked={effectiveBusyMode === "queue"}
                        className={`composer-busy-option ${effectiveBusyMode === "queue" ? "is-selected" : ""}`}
                        onClick={() => { onBusyModeChange("queue"); setBusyMenuOpen(false); }}
                      >
                        <div className="composer-busy-option-head">
                          <strong>排队发送</strong>
                          {effectiveBusyMode === "queue" && <Check size={13} />}
                        </div>
                        <small>当前回复结束后按顺序处理，保留完整上下文</small>
                      </button>
                      {canMidTurnSteer && (
                        <button
                          type="button"
                          role="menuitemradio"
                          aria-checked={effectiveBusyMode === "steer"}
                          className={`composer-busy-option ${effectiveBusyMode === "steer" ? "is-selected" : ""}`}
                          onClick={() => { onBusyModeChange("steer"); setBusyMenuOpen(false); }}
                        >
                          <div className="composer-busy-option-head">
                            <strong>引导当前任务</strong>
                            {effectiveBusyMode === "steer" && <Check size={13} />}
                          </div>
                          <small>在当前工具调用后立刻注入，纠偏当前运行轮次</small>
                        </button>
                      )}
                      {canInterruptAndRedirect && (
                        <button
                          type="button"
                          role="menuitemradio"
                          aria-checked={effectiveBusyMode === "interrupt"}
                          className={`composer-busy-option ${effectiveBusyMode === "interrupt" ? "is-selected" : ""}`}
                          onClick={() => { onBusyModeChange("interrupt"); setBusyMenuOpen(false); }}
                        >
                          <div className="composer-busy-option-head">
                            <strong>中断当前并改道</strong>
                            {effectiveBusyMode === "interrupt" && <Check size={13} />}
                          </div>
                          <small>
                            {canMidTurnSteer
                              ? "立即停止当前未完成回复，改发这条消息"
                              : "当前模型不支持运行中插话，将先中止当前回复再发送"}
                          </small>
                        </button>
                      )}
                    </div>
                  )}
                </>
              )}
            </div>
          ) : (
            <button
              type="submit"
              className="send-button"
              disabled={!canSend}
              aria-label={sending ? "正在发送消息" : "发送消息"}
              title={sending ? "正在发送…" : "发送（Enter 发送，Shift + Enter 换行）"}
            >
              {sending ? <LoaderCircle className="spin" size={18} /> : <ArrowUp size={18} />}
            </button>
          )}
        </div>
      </div>
    </form>
  );
});

type DraftComposerProps = Omit<ComposerProps, "value" | "onChange"> & { draft: ComposerDraft };

export const DraftComposer = forwardRef<HTMLTextAreaElement, DraftComposerProps>(
  function DraftComposer({ draft, ...props }, ref) {
    const value = useSyncExternalStore(draft.subscribe, draft.getToolbarSnapshot, draft.getToolbarSnapshot);
    return <Composer {...props} ref={ref} draftStore={draft} value={value} onChange={draft.set} />;
  },
);
