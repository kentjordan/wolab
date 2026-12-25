// Loading and error states shared by the viewers.
import type { ReactNode } from "react";
import { openPath } from "@tauri-apps/plugin-opener";
import { CircleExclamationPoint, LoaderCircle } from "lucide-react";
import { PreviewMessage } from "../PreviewToolbar";
import "./shared.css";

export function LoadingState({ label = "Loading…", detail }: { label?: string; detail?: ReactNode }) {
  return (
    <div className="pv-state">
      <LoaderCircle size={20} className="spin pv-state-icon" />
      <PreviewMessage title={label} detail={detail} />
    </div>
  );
}

export function ErrorState({
  title,
  detail,
  path,
  children,
}: {
  title: string;
  detail?: ReactNode;
  /** Offer "Open with default app" for this file. */
  path?: string;
  children?: ReactNode;
}) {
  return (
    <div className="pv-state">
      <CircleExclamationPoint size={22} className="pv-state-icon err" />
      <PreviewMessage title={title} detail={detail}>
        {(path || children) && (
          <div className="row gap">
            {children}
            {path && (
              <button className="btn" onClick={() => void openPath(path)}>
                Open with default app
              </button>
            )}
          </div>
        )}
      </PreviewMessage>
    </div>
  );
}

/** Thin progress strip shown while a view reloads in place. */
export function ReloadBar({ active }: { active: boolean }) {
  return active ? <div className="pv-reload-bar" aria-hidden /> : null;
}
