// A line above a notebook: what it is waiting for, or why something doesn't work.
import type { ReactNode } from "react";
import { LoaderCircle, TriangleExclamationPoint } from "../icons";

export function Banner({ kind, children, actions }: { kind: "info" | "warning" | "error"; children: ReactNode; actions?: ReactNode }) {
  return (
    <div className={`jnb-kernel-banner ${kind}`} role="status">
      {kind === "info" ? <LoaderCircle size={14} className="spin" /> : <TriangleExclamationPoint size={14} className={kind === "error" ? "err" : "warn"} />}
      <div className="jnb-kernel-text">{children}</div>
      {actions}
    </div>
  );
}
