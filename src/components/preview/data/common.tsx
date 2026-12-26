// Shared pieces for the data viewers: request hook, loading/error states and
// column type badges.
import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import { Braces, Calendar, Hash, LoaderCircle, RefreshCw, ToggleLeft, Type } from "lucide-react";
import type { ColumnInfo, ColumnKind } from "../../../lib/dataApi";
import { errorMessage } from "../../../lib/ipc";
import { PreviewMessage } from "../PreviewToolbar";
import { kindLabel } from "./format";

export interface RequestState<T> {
  data: T | undefined;
  error: string | null;
  loading: boolean;
  reload: () => void;
}

/**
 * Runs `fn` whenever `key` changes (null = idle). While a new request runs the
 * previous data stays available, so reloads after a file change don't flash.
 */
export function useRequest<T>(key: string | null, fn: () => Promise<T>): RequestState<T> {
  const fnRef = useRef(fn);
  fnRef.current = fn;
  const [nonce, setNonce] = useState(0);
  const [state, setState] = useState<{ data: T | undefined; error: string | null; loading: boolean }>({
    data: undefined,
    error: null,
    loading: key != null,
  });

  useEffect(() => {
    if (key == null) return;
    let cancelled = false;
    setState((s) => ({ data: s.data, error: null, loading: true }));
    fnRef.current().then(
      (data) => {
        if (!cancelled) setState({ data, error: null, loading: false });
      },
      (err) => {
        if (!cancelled) setState({ data: undefined, error: errorMessage(err), loading: false });
      },
    );
    return () => {
      cancelled = true;
    };
  }, [key, nonce]);

  const reload = useCallback(() => setNonce((n) => n + 1), []);
  return { ...state, reload };
}

export function Spinner({ size = 14 }: { size?: number }) {
  return <LoaderCircle size={size} className="spin dx-spinner" aria-hidden />;
}

export function LoadingState({ label = "Loading…", detail }: { label?: string; detail?: string }) {
  return (
    <PreviewMessage title={label} detail={detail}>
      <Spinner size={18} />
    </PreviewMessage>
  );
}

export function ErrorState({ title = "Could not load data", error, onRetry }: { title?: string; error: string; onRetry?: () => void }) {
  return (
    <PreviewMessage title={title} detail={<span className="dx-error-text">{error}</span>}>
      {onRetry && (
        <button className="btn small" onClick={onRetry}>
          <RefreshCw size={13} /> Retry
        </button>
      )}
    </PreviewMessage>
  );
}

export function KindIcon({ kind, size = 12 }: { kind: ColumnKind; size?: number }) {
  switch (kind) {
    case "number":
      return <Hash size={size} />;
    case "text":
      return <Type size={size} />;
    case "datetime":
      return <Calendar size={size} />;
    case "boolean":
      return <ToggleLeft size={size} />;
    default:
      return <Braces size={size} />;
  }
}

/** Small pill with the column's kind; the database type is in the tooltip. */
export function TypeBadge({ column, showType = false }: { column: Pick<ColumnInfo, "kind" | "type">; showType?: boolean }) {
  const label = showType && column.type ? column.type.toLowerCase() : kindLabel(column.kind);
  return (
    <span className={`dx-badge k-${column.kind}`} title={column.type ? `${column.type} (${kindLabel(column.kind)})` : kindLabel(column.kind)}>
      <KindIcon kind={column.kind} size={10} />
      <span className="dx-badge-text">{label}</span>
    </span>
  );
}

export function StatCard({ label, value, sub, warn, title, small }: { label: string; value: ReactNode; sub?: ReactNode; warn?: boolean; title?: string; small?: boolean }) {
  return (
    <div className={`dx-card${warn ? " warn" : ""}`} title={title}>
      <div className="dx-card-label">{label}</div>
      <div className={`dx-card-value${small ? " small" : ""}`}>{value}</div>
      {sub != null && <div className="dx-card-sub">{sub}</div>}
    </div>
  );
}
