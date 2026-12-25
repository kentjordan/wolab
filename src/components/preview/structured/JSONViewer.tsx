// JSON / GeoJSON / notebook viewer: collapsible tree with search, plus a
// pretty-printed raw view. Parse errors are shown with their exact position.
import { useMemo, useRef, useState, type KeyboardEvent } from "react";
import { Braces, CircleExclamationPoint, Info } from "lucide-react";
import { PreviewToolbar } from "../PreviewToolbar";
import type { PreviewProps } from "../types";
import { JsonTreeControls, isContainer, useJsonTree } from "../shared/JsonTree";
import { MonacoView } from "../shared/MonacoView";
import { useKeptState } from "../shared/useKept";
import { useTextFile } from "../shared/useTextFile";
import { ErrorState, LoadingState, ReloadBar } from "../shared/ViewerStates";
import { formatBytes } from "../shared/util";
import { parseJson, type ParseFailure } from "./jsonParse";
import "./structured.css";

type Mode = "tree" | "raw";

/** Above this size the raw view shows the file as-is instead of re-formatting it. */
const PRETTY_LIMIT = 8 * 1024 * 1024;

export default function JSONViewer({ path, url, version }: PreviewProps) {
  const file = useTextFile(path, version, url);
  const parsed = useMemo(() => (file.text == null ? null : parseJson(file.text)), [file.text]);

  if (file.text == null) {
    if (file.error) return <ErrorState title="Could not open this file" detail={file.error} path={path} />;
    return <LoadingState label="Loading JSON…" />;
  }
  if (!file.text.trim()) return <ErrorState title="This JSON file is empty" />;
  if (!parsed || !parsed.ok) {
    return <JsonError path={path} text={file.text} error={parsed && !parsed.ok ? parsed.error : null} reloading={file.loading} />;
  }
  return <JsonDocument path={path} text={file.text} value={parsed.value} jsonc={parsed.jsonc} size={file.size} reloading={file.loading} />;
}

function summary(value: unknown): string {
  if (Array.isArray(value)) return `${value.length.toLocaleString()} ${value.length === 1 ? "item" : "items"}`;
  if (isContainer(value)) {
    const n = Object.keys(value).length;
    return `${n.toLocaleString()} ${n === 1 ? "key" : "keys"}`;
  }
  return typeof value;
}

function ModeSwitch({ mode, setMode }: { mode: Mode; setMode: (m: Mode) => void }) {
  return (
    <div className="segmented" role="tablist">
      <button className={mode === "tree" ? "on" : ""} onClick={() => setMode("tree")} title="Collapsible tree" role="tab" aria-selected={mode === "tree"}>
        Tree
      </button>
      <button className={mode === "raw" ? "on" : ""} onClick={() => setMode("raw")} title="Formatted source" role="tab" aria-selected={mode === "raw"}>
        Raw
      </button>
    </div>
  );
}

function JsonDocument({ path, text, value, jsonc, size, reloading }: { path: string; text: string; value: unknown; jsonc: boolean; size: number; reloading: boolean }) {
  const [mode, setMode] = useKeptState<Mode>(path, "mode", "tree");
  const tree = useJsonTree(path, value);
  const searchRef = useRef<HTMLInputElement>(null);
  const raw = useMemo(() => {
    if (mode !== "raw") return "";
    if (jsonc || text.length > PRETTY_LIMIT) return text;
    try {
      return JSON.stringify(value, null, 2);
    } catch {
      return text;
    }
  }, [mode, text, value, jsonc]);

  const onKeyDown = (e: KeyboardEvent) => {
    if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "f" && mode === "tree") {
      e.preventDefault();
      searchRef.current?.focus();
      searchRef.current?.select();
    }
  };

  return (
    <div className="pv-root" onKeyDown={onKeyDown}>
      <PreviewToolbar
        info={
          <>
            {summary(value)} · {formatBytes(size)}
          </>
        }
      >
        <ModeSwitch mode={mode} setMode={setMode} />
        {mode === "tree" && (
          <>
            <span className="pv-sep" />
            <JsonTreeControls ctrl={tree} searchRef={searchRef} />
          </>
        )}
      </PreviewToolbar>
      {jsonc && (
        <div className="pv-banner info">
          <Info size={13} />
          <span className="pv-banner-text">This file contains comments or trailing commas (JSON with comments). It was parsed leniently.</span>
        </div>
      )}
      <div className="pv-body">
        <ReloadBar active={reloading} />
        {mode === "tree" ? tree.view : <MonacoView path={path} value={raw} language="json" />}
      </div>
    </div>
  );
}

function JsonError({ path, text, error, reloading }: { path: string; text: string; error: ParseFailure | null; reloading: boolean }) {
  const [token, setToken] = useState(1);
  const marker = error ? { line: error.line, column: error.column, message: error.message } : null;
  return (
    <div className="pv-root">
      <PreviewToolbar info="Invalid JSON">
        <span className="pv-text-btn" style={{ cursor: "default" }}>
          <Braces size={13} /> Source
        </span>
      </PreviewToolbar>
      <div className="pv-banner error">
        <CircleExclamationPoint size={13} />
        <span className="pv-banner-text">
          <strong>Invalid JSON</strong>
          {error && (
            <>
              {" "}
              at{" "}
              <button className="link-btn" onClick={() => setToken((t) => t + 1)}>
                line {error.line}, column {error.column}
              </button>
              : {error.message}
            </>
          )}
        </span>
      </div>
      <div className="pv-body">
        <ReloadBar active={reloading} />
        <MonacoView path={path} value={text} language="json" marker={marker} revealLine={error?.line} revealToken={token} />
      </div>
    </div>
  );
}
