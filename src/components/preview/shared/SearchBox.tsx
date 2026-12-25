// Find-in-viewer input with match counter and previous/next buttons.
import { forwardRef, type KeyboardEvent } from "react";
import { ChevronDown, ChevronUp, LoaderCircle, Search, X } from "lucide-react";
import "./shared.css";

export interface SearchBoxProps {
  value: string;
  onChange: (value: string) => void;
  onNext: () => void;
  onPrev: () => void;
  /** Total matches (undefined while nothing is searched). */
  total?: number;
  /** Zero-based index of the current match, or -1. */
  current?: number;
  busy?: boolean;
  placeholder?: string;
  /** Shown after the counter when the match list was capped. */
  capped?: boolean;
  width?: number;
}

export const SearchBox = forwardRef<HTMLInputElement, SearchBoxProps>(function SearchBox(
  { value, onChange, onNext, onPrev, total, current = -1, busy, placeholder = "Find", capped, width = 170 },
  ref,
) {
  const onKey = (e: KeyboardEvent<HTMLInputElement>) => {
    if (e.key === "Enter") {
      e.preventDefault();
      if (e.shiftKey) onPrev();
      else onNext();
    } else if (e.key === "Escape") {
      if (value) {
        e.preventDefault();
        e.stopPropagation();
        onChange("");
      } else {
        e.currentTarget.blur();
      }
    }
  };
  const hasQuery = value.trim().length > 0;
  const none = hasQuery && !busy && total === 0;
  return (
    <div className={`pv-search${none ? " none" : ""}`} style={{ width }}>
      {busy ? <LoaderCircle size={12} className="spin pv-search-icon" /> : <Search size={12} className="pv-search-icon" />}
      <input
        ref={ref}
        className="pv-search-input"
        value={value}
        placeholder={placeholder}
        spellCheck={false}
        aria-label={placeholder}
        onChange={(e) => onChange(e.target.value)}
        onKeyDown={onKey}
      />
      {hasQuery && total !== undefined && (
        <span className="pv-search-count">
          {total === 0 ? "0" : `${current >= 0 ? current + 1 : "–"}/${total.toLocaleString()}${capped ? "+" : ""}`}
        </span>
      )}
      {hasQuery && (
        <button className="pv-search-clear" title="Clear" aria-label="Clear search" onClick={() => onChange("")}>
          <X size={11} />
        </button>
      )}
      <span className="pv-search-nav">
        <button className="icon-btn small" title="Previous match (Shift+Enter)" aria-label="Previous match" disabled={!total} onClick={onPrev}>
          <ChevronUp size={13} />
        </button>
        <button className="icon-btn small" title="Next match (Enter)" aria-label="Next match" disabled={!total} onClick={onNext}>
          <ChevronDown size={13} />
        </button>
      </span>
    </div>
  );
});
