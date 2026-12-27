import { type ReactNode, useEffect, useRef } from 'react';

interface ModalProps {
  open: boolean;
  onClose: () => void;
  label: string;
  className?: string;
  children: ReactNode;
}

/**
 * Native modal dialog: the browser traps focus, closes on Esc and returns focus to the
 * opener. A click on the backdrop closes it too. The body is mounted only while open.
 */
export function Modal({ open, onClose, label, className, children }: ModalProps) {
  const ref = useRef<HTMLDialogElement | null>(null);
  useEffect(() => {
    const d = ref.current;
    if (!d) return;
    if (open && !d.open) d.showModal();
    else if (!open && d.open) d.close();
  }, [open]);
  return (
    // biome-ignore lint/a11y/useKeyWithClickEvents: backdrop click only; Esc is the native keyboard equivalent
    <dialog
      ref={ref}
      className={className}
      aria-label={label}
      onCancel={(e) => {
        e.preventDefault();
        onClose();
      }}
      onClose={onClose}
      onClick={(e) => e.target === ref.current && onClose()}
    >
      {open && children}
    </dialog>
  );
}

interface ConfirmProps {
  open: boolean;
  onClose: () => void;
  onConfirm: () => void;
  title: string;
  children: ReactNode;
  confirmLabel: string;
  keepLabel: string;
}

/** Confirmation for actions that end a run. The safe choice comes first, so it gets the initial focus. */
export function ConfirmDialog({ open, onClose, onConfirm, title, children, confirmLabel, keepLabel }: ConfirmProps) {
  return (
    <Modal open={open} onClose={onClose} label={title} className="confirm">
      <header className="panel-head">
        <h2>{title}</h2>
      </header>
      <div className="panel-body">
        <p>{children}</p>
        <div className="confirm-actions">
          <button type="button" className="btn" onClick={onClose}>
            {keepLabel}
          </button>
          <button
            type="button"
            className="btn danger"
            data-testid="confirm-action"
            onClick={() => {
              onClose();
              onConfirm();
            }}
          >
            {confirmLabel}
          </button>
        </div>
      </div>
    </Modal>
  );
}
