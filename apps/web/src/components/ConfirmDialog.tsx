import { AlertTriangle, HelpCircle, Trash2, X } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { useOverlayLayer } from "../hooks/useOverlayLayer";
import { confirmController, type ConfirmRequest, type ConfirmTone } from "../shared/confirmDialog";

function ConfirmToneIcon({ tone }: { tone: ConfirmTone }) {
  if (tone === "danger") return <Trash2 size={18} />;
  if (tone === "warning") return <AlertTriangle size={18} />;
  return <HelpCircle size={18} />;
}

export function ConfirmDialogHost() {
  const [current, setCurrent] = useState<ConfirmRequest | null>(() => confirmController.getCurrent());
  const dialogRef = useRef<HTMLElement>(null);
  const cancelRef = useRef<HTMLButtonElement>(null);
  const confirmRef = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    const unsubscribe = confirmController.subscribe(setCurrent);
    return () => {
      unsubscribe();
      confirmController.clearAll();
    };
  }, []);

  useOverlayLayer({
    active: Boolean(current),
    priority: 150,
    containerRef: dialogRef,
    initialFocusRef: current?.tone === "danger" ? cancelRef : confirmRef,
    trapFocus: true,
    restoreFocus: true,
    onEscape: () => confirmController.resolveCurrent(false),
  });

  if (!current) return null;

  return (
    <div
      className="confirm-overlay"
      onPointerDown={(event) => {
        if (event.target === event.currentTarget) {
          confirmController.resolveCurrent(false);
        }
      }}
    >
      <section
        ref={dialogRef}
        className={`confirm-dialog tone-${current.tone}`}
        role="alertdialog"
        aria-modal="true"
        aria-labelledby="confirm-dialog-title"
        aria-describedby="confirm-dialog-message"
      >
        <div className="confirm-header">
          <div className={`confirm-icon-badge tone-${current.tone}`} aria-hidden="true">
            <ConfirmToneIcon tone={current.tone} />
          </div>
          <div className="confirm-copy">
            <h2 id="confirm-dialog-title">{current.title}</h2>
            <p id="confirm-dialog-message" className="confirm-message">{current.message}</p>
            {current.detail && <p className="confirm-detail">{current.detail}</p>}
          </div>
          <button
            type="button"
            className="icon-button confirm-close-button"
            aria-label="关闭确认框"
            title="取消"
            onClick={() => confirmController.resolveCurrent(false)}
          >
            <X size={16} />
          </button>
        </div>

        <div className="confirm-actions">
          <button
            ref={cancelRef}
            type="button"
            className="confirm-button is-cancel"
            onClick={() => confirmController.resolveCurrent(false)}
          >
            {current.cancelLabel}
          </button>
          <button
            ref={confirmRef}
            type="button"
            className={`confirm-button is-${current.tone}`}
            onClick={() => confirmController.resolveCurrent(true)}
          >
            {current.confirmLabel}
          </button>
        </div>
      </section>
    </div>
  );
}
