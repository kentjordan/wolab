import { useEffect, useLayoutEffect, useRef, useState, type CSSProperties } from "react";
import { useStore } from "../../lib/store";
import { closeContextMenu, dismissToast, uiStore, type DialogRequest } from "../../state/ui";
import { CircleCheck, CircleExclamationPoint, Info, TriangleExclamationPoint, X } from "../icons";

export function Dialog() {
  const dialog = useStore(uiStore, (s) => s.dialog);
  if (!dialog) return null;
  return <DialogInner key={dialog.title} dialog={dialog} />;
}

function DialogInner({ dialog }: { dialog: DialogRequest }) {
  const [value, setValue] = useState(dialog.input?.value ?? "");
  const inputRef = useRef<HTMLInputElement>(null);
  const primary = dialog.buttons.find((b) => b.variant === "primary" || b.variant === "danger") ?? dialog.buttons[dialog.buttons.length - 1];

  useEffect(() => {
    const el = inputRef.current;
    if (!el) return;
    el.focus();
    const v = el.value;
    const dot = v.lastIndexOf(".");
    if (dialog.input?.selectBaseName && dot > 0) el.setSelectionRange(0, dot);
    else el.select();
  }, [dialog]);

  const close = (button: string | null) => dialog.resolve({ button, value });

  return (
    <div className="modal-backdrop" onMouseDown={(e) => e.target === e.currentTarget && close(null)}>
      <div
        className="modal"
        role="dialog"
        aria-modal="true"
        onKeyDown={(e) => {
          if (e.key === "Escape") {
            e.stopPropagation();
            close(null);
          } else if (e.key === "Enter" && !e.shiftKey && primary) {
            e.preventDefault();
            close(primary.id);
          }
        }}
        tabIndex={-1}
        ref={(el) => {
          if (el && !dialog.input) el.focus();
        }}
      >
        <div className="modal-title">{dialog.title}</div>
        {dialog.message && <div className="modal-message">{dialog.message}</div>}
        {dialog.input && (
          <input
            ref={inputRef}
            className="text-input"
            value={value}
            placeholder={dialog.input.placeholder}
            onChange={(e) => setValue(e.target.value)}
            spellCheck={false}
          />
        )}
        <div className="modal-buttons">
          {dialog.buttons.map((b) => (
            <button key={b.id} className={`btn ${b.variant ?? ""}`} onClick={() => close(b.id)}>
              {b.label}
            </button>
          ))}
        </div>
      </div>
    </div>
  );
}

export function ContextMenu() {
  const menu = useStore(uiStore, (s) => s.contextMenu);
  const ref = useRef<HTMLDivElement>(null);
  const [pos, setPos] = useState<{ x: number; y: number } | null>(null);

  useLayoutEffect(() => {
    if (!menu || !ref.current) return setPos(null);
    const rect = ref.current.getBoundingClientRect();
    const x = Math.min(menu.x, window.innerWidth - rect.width - 6);
    const y = Math.min(menu.y, window.innerHeight - rect.height - 6);
    setPos({ x: Math.max(4, x), y: Math.max(4, y) });
  }, [menu]);

  useEffect(() => {
    if (!menu) return;
    const onDown = (e: MouseEvent) => {
      if (ref.current && !ref.current.contains(e.target as Node)) closeContextMenu();
    };
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && closeContextMenu();
    window.addEventListener("mousedown", onDown, true);
    window.addEventListener("keydown", onKey, true);
    window.addEventListener("blur", closeContextMenu);
    window.addEventListener("resize", closeContextMenu);
    return () => {
      window.removeEventListener("mousedown", onDown, true);
      window.removeEventListener("keydown", onKey, true);
      window.removeEventListener("blur", closeContextMenu);
      window.removeEventListener("resize", closeContextMenu);
    };
  }, [menu]);

  if (!menu) return null;
  return (
    <div
      ref={ref}
      className="context-menu"
      style={{ left: pos?.x ?? menu.x, top: pos?.y ?? menu.y, visibility: pos ? "visible" : "hidden" }}
      onContextMenu={(e) => e.preventDefault()}
    >
      {menu.items.map((item, i) =>
        item.separator ? (
          <div key={i} className="context-sep" />
        ) : (
          <button
            key={i}
            className={`context-item${item.danger ? " danger" : ""}`}
            disabled={item.disabled}
            onClick={() => {
              closeContextMenu();
              item.action?.();
            }}
          >
            <span className="context-label">
              {item.swatch && <span className="context-swatch" style={{ background: item.swatch }} />}
              {item.label}
            </span>
            {item.shortcut && <span className="context-shortcut">{item.shortcut}</span>}
          </button>
        ),
      )}
    </div>
  );
}

const TOAST_ICON = {
  info: Info,
  success: CircleCheck,
  warning: TriangleExclamationPoint,
  error: CircleExclamationPoint,
};

/** Notices leave the Claude panel free: its message box is where they show otherwise. */
function besideClaude(): CSSProperties {
  const panel = document.querySelector(".claude-panel:is(.dock-right, .dock-bottom)");
  if (!panel) return {};
  const { left, top } = panel.getBoundingClientRect();
  return panel.matches(".dock-right") ? { right: window.innerWidth - left + 14 } : { bottom: window.innerHeight - top + 14 };
}

export function Toasts() {
  const toasts = useStore(uiStore, (s) => s.toasts);
  const dashboard = useStore(uiStore, (s) => s.dashboard);
  return (
    <div className="toasts" style={dashboard ? undefined : besideClaude()}>
      {toasts.map((t) => {
        const Icon = TOAST_ICON[t.kind];
        return (
          <div key={t.id} className={`toast ${t.kind}`}>
            <Icon size={15} className="toast-icon" />
            <div className="toast-body">
              <div className="toast-message">{t.message}</div>
              {t.detail && <pre className="toast-detail">{t.detail}</pre>}
            </div>
            {t.action && (
              <button
                className="btn tiny"
                onClick={() => {
                  dismissToast(t.id);
                  t.action?.run();
                }}
              >
                {t.action.label}
              </button>
            )}
            <button className="icon-btn small" onClick={() => dismissToast(t.id)} aria-label="Dismiss">
              <X size={13} />
            </button>
          </div>
        );
      })}
    </div>
  );
}
