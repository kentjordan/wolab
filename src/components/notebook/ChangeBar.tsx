// What was changed in a notebook from outside: by Claude, or in its file.
import { useState, type RefObject } from "react";
import { ArrowDown, ArrowUp, Sparkles } from "../icons";
import { goToChange } from "./scrolling";

type By = "claude" | "external";

/** Who changed a cell: Claude, or an edit to the file made outside the IDE. */
export function changeLabel(by: By, what: "added" | "edited" | "deleted") {
  return by === "claude" ? `Claude ${what} this cell` : `${what[0].toUpperCase()}${what.slice(1)} outside the IDE`;
}

function changeSummary(by: By, count: number) {
  const cells = `${count} cell${count === 1 ? "" : "s"}`;
  return by === "claude" ? `Claude changed ${cells}` : `${cells} changed outside the IDE`;
}

/** Below the notebook and always in view: how many cells were changed, and the way to them. */
export function ChangesBar({ changes, scroller, onAcceptAll }: { changes: { by: By }[]; scroller: RefObject<HTMLElement | null>; onAcceptAll: () => void }) {
  if (!changes.length) return null;
  const go = (step: 1 | -1) => scroller.current && goToChange(scroller.current, step);
  return (
    <div className="nb-changes">
      <Sparkles size={14} className="claude-mark" />
      <span>{changeSummary(changes[0].by, changes.length)}</span>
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
  change: { kind: "added" | "changed"; by: By };
  /** Whether the diff is shown. */
  diff: boolean;
  onDiff: (show: boolean) => void;
  onRevert: () => void;
  onAccept: () => void;
}) {
  return (
    <div className="nb-change">
      <div className="nb-change-bar">
        <span className="nb-agent-badge">
          <Sparkles size={11} /> {changeLabel(change.by, change.kind === "added" ? "added" : "edited")}
        </span>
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
