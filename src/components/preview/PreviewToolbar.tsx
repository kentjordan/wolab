// Shared toolbar primitives for file viewers.
import type { ReactNode } from "react";

export function PreviewToolbar({ children, info }: { children?: ReactNode; info?: ReactNode }) {
  return (
    <div className="pv-toolbar">
      <div className="pv-toolbar-left">{children}</div>
      {info && <div className="pv-toolbar-info">{info}</div>}
    </div>
  );
}

export function ToolbarButton({
  title,
  onClick,
  active,
  disabled,
  children,
}: {
  title: string;
  onClick: () => void;
  active?: boolean;
  disabled?: boolean;
  children: ReactNode;
}) {
  return (
    <button className={`icon-btn${active ? " on" : ""}`} title={title} aria-label={title} onClick={onClick} disabled={disabled}>
      {children}
    </button>
  );
}

export function ToolbarSeparator() {
  return <span className="pv-sep" />;
}

/** Centered loading / error / empty state inside a viewer. */
export function PreviewMessage({ title, detail, children }: { title: string; detail?: ReactNode; children?: ReactNode }) {
  return (
    <div className="pv-message">
      <div className="pv-message-title">{title}</div>
      {detail && <div className="pv-message-detail">{detail}</div>}
      {children}
    </div>
  );
}
