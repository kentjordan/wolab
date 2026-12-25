// What an AI agent changed in a notebook, or anyone else outside wolab.
import { useState, type RefObject } from "react";
import type { Author } from "../../lib/ipc";
import { ArrowDown, ArrowUp, Pencil, Sparkles } from "../icons";
import { goToChange } from "./scrolling";

const origin = (by: Author) => (by ? `by ${by}` : "outside wolab");

/** What happened to a cell, and who did it. */
export function ChangeLabel({ by, what }: { by: Author; what: "Added" | "Edited" | "Deleted" }) {
  const Icon = by ? Sparkles : Pencil;
  return (
    <span className="nb-agent-badge">
      <Icon size={11} /> {what} {origin(by)}
    </span>
  );
}

/** Below the notebook and always in view: how many cells were changed, and the way to them. */
export function ChangesBar({ changes, scroller, onAcceptAll }: { changes: { by: Author }[]; scroller: RefObject<HTMLElement | null>; onAcceptAll: () => void }) {
  if (!changes.length) return null;
  const [{ by }] = changes;
  const Icon = by ? Sparkles : Pencil;
  const go = (step: 1 | -1) => scroller.current && goToChange(scroller.current, step);
  return (
    <div className="nb-changes">
      <Icon size={14} className="claude-mark" />
      <span>
        {changes.length} cell{changes.length === 1 ? "" : "s"} changed {changes.every((c) => c.by === by) && origin(by)}
      </span>
      <button className="icon-btn" onClick={() => go(-1)} title="Previous change" aria-label="Previous change">
        <ArrowUp size={14} />
      </button>
      <button className="icon-btn" onClick={() => go(1)} title="Next change" aria-label="Next change">
        <ArrowDown size={14} />
      </button>
      <button className="btn small" onClick={onAcceptAll}>
        Accept all
      </button>
    </div>
  );
}

/** Whether a cell's diff is shown: together with its code, unless the user wants it otherwise. */
export function useDiffShown(change: unknown, codeShown: boolean) {
  const [wanted, setWanted] = useState<boolean | null>(null);
  if (!change && wanted !== null) setWanted(null);
  return [wanted ?? codeShown, setWanted] as const;
}

/** At the lower edge of a changed cell's code, and in view as long as any of
 *  that code is. */
export function ChangeBar({
  change,
  diff,
  onDiff,
  onRevert,
  onAccept,
}: {
  change: { kind: "added" | "changed"; by: Author };
  /** Whether the diff is shown. */
  diff: boolean;
  onDiff: (show: boolean) => void;
  onRevert: () => void;
  onAccept: () => void;
}) {
  return (
    <div className="nb-change">
      <div className="nb-change-bar">
        <ChangeLabel by={change.by} what={change.kind === "added" ? "Added" : "Edited"} />
        {change.kind === "changed" && (
          <button className="btn tiny ghost" onClick={() => onDiff(!diff)}>
            {diff ? "Hide diff" : "Show diff"}
          </button>
        )}
        <button className="btn tiny ghost" onClick={onRevert}>
          Revert
        </button>
        <button className="btn tiny primary" onClick={onAccept}>
          Accept
        </button>
      </div>
    </div>
  );
}
