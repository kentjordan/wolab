// YAML / TOML viewer: syntax-highlighted read-only source, or a structured
// tree built by parsing the document (reuses the JSON tree).
import { useMemo, useRef, useState, type KeyboardEvent, type ReactNode } from "react";
import { CORE_SCHEMA, YAMLException, loadAll, mergeTag } from "js-yaml";
import { TomlError, parse as parseToml } from "smol-toml";
import { CircleExclamationPoint } from "lucide-react";
import { PreviewToolbar } from "../PreviewToolbar";
import type { PreviewProps } from "../types";
import { extname } from "../../../lib/paths";
import { JsonTreeControls, isContainer, useJsonTree } from "../shared/JsonTree";
import { MonacoView } from "../shared/MonacoView";
import { useKeptState } from "../shared/useKept";
import { useTextFile } from "../shared/useTextFile";
import { ErrorState, LoadingState, ReloadBar } from "../shared/ViewerStates";
import { formatBytes } from "../shared/util";
import "./code.css";

type Mode = "source" | "tree";

interface ParseError {
  message: string;
  line?: number;
  column?: number;
}

type Parsed = { ok: true; value: unknown; documents: number } | { ok: false; error: ParseError };

const YAML_SCHEMA = CORE_SCHEMA.withTags(mergeTag);

function parseYaml(text: string): Parsed {
  try {
    const docs = loadAll(text, { schema: YAML_SCHEMA });
    if (docs.length === 0) return { ok: true, value: null, documents: 0 };
    if (docs.length === 1) return { ok: true, value: docs[0], documents: 1 };
    return { ok: true, value: docs, documents: docs.length };
  } catch (e) {
    if (e instanceof YAMLException) {
      return {
        ok: false,
        error: { message: e.reason || e.message, line: e.mark ? e.mark.line + 1 : undefined, column: e.mark ? e.mark.column + 1 : undefined },
      };
    }
    return { ok: false, error: { message: e instanceof Error ? e.message : String(e) } };
  }
}

function parseTomlText(text: string): Parsed {
  try {
    return { ok: true, value: parseToml(text, { integersAsBigInt: "asNeeded" }), documents: 1 };
  } catch (e) {
    if (e instanceof TomlError) {
      const first = e.message.split("\n")[0].replace(/^Invalid TOML document:\s*/, "");
      return { ok: false, error: { message: first, line: e.line, column: e.column } };
    }
    return { ok: false, error: { message: e instanceof Error ? e.message : String(e) } };
  }
}

function describe(value: unknown, documents: number): string {
  if (documents > 1) return `${documents} documents`;
  if (Array.isArray(value)) return `${value.length.toLocaleString()} items`;
  if (isContainer(value)) {
    const n = Object.keys(value).length;
    return `${n.toLocaleString()} top-level ${n === 1 ? "key" : "keys"}`;
  }
  return value == null ? "empty" : "scalar";
}

export default function CodeViewer({ path, url, version }: PreviewProps) {
  const file = useTextFile(path, version, url);
  const toml = extname(path) === "toml";
  const parsed = useMemo<Parsed | null>(() => (file.text == null ? null : toml ? parseTomlText(file.text) : parseYaml(file.text)), [file.text, toml]);
  const [mode, setMode] = useKeptState<Mode>(path, "mode", "source");
  const [reveal, setReveal] = useState(0);

  if (file.text == null) {
    if (file.error) return <ErrorState title="Could not open this file" detail={file.error} path={path} />;
    return <LoadingState />;
  }

  const format = toml ? "TOML" : "YAML";
  const error = parsed && !parsed.ok ? parsed.error : null;
  const treeMode = mode === "tree" && parsed?.ok;

  const switcher = (
    <div className="segmented" role="tablist">
      <button className={!treeMode ? "on" : ""} onClick={() => setMode("source")} role="tab" aria-selected={!treeMode} title="Syntax-highlighted source">
        Formatted
      </button>
      <button
        className={treeMode ? "on" : ""}
        onClick={() => setMode("tree")}
        disabled={!parsed?.ok}
        role="tab"
        aria-selected={!!treeMode}
        title={parsed?.ok ? "Structured tree" : `Fix the ${format} error to see the tree`}
      >
        Tree
      </button>
    </div>
  );

  const info = (
    <>
      {format} · {parsed?.ok ? `${describe(parsed.value, parsed.documents)} · ` : error ? "parse error · " : ""}
      {formatBytes(file.size)}
    </>
  );

  const banner = error ? (
    <div className="pv-banner error">
      <CircleExclamationPoint size={13} />
      <span className="pv-banner-text">
        <strong>{format} parse error</strong>
        {error.line ? (
          <>
            {" "}
            at{" "}
            <button
              className="link-btn"
              onClick={() => {
                setMode("source");
                setReveal((r) => r + 1);
              }}
            >
              line {error.line}
              {error.column ? `, column ${error.column}` : ""}
            </button>
          </>
        ) : null}
        : {error.message}
      </span>
    </div>
  ) : null;

  if (treeMode && parsed?.ok) {
    return (
      <TreeMode path={path} value={parsed.value} rootLabel={parsed.documents > 1 ? "documents" : undefined} switcher={switcher} info={info} reloading={file.loading} />
    );
  }

  return (
    <div className="pv-root">
      <PreviewToolbar info={info}>{switcher}</PreviewToolbar>
      {banner}
      <div className="pv-body">
        <ReloadBar active={file.loading} />
        <MonacoView
          path={path}
          value={file.text}
          language={toml ? "ini" : "yaml"}
          marker={error?.line ? { line: error.line, column: error.column, message: error.message } : null}
          revealLine={error?.line}
          revealToken={reveal}
        />
      </div>
    </div>
  );
}

function TreeMode({ path, value, rootLabel, switcher, info, reloading }: { path: string; value: unknown; rootLabel?: string; switcher: ReactNode; info: ReactNode; reloading: boolean }) {
  const tree = useJsonTree(path, value, rootLabel);
  const searchRef = useRef<HTMLInputElement>(null);
  const onKeyDown = (e: KeyboardEvent) => {
    if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "f") {
      e.preventDefault();
      searchRef.current?.focus();
      searchRef.current?.select();
    }
  };
  return (
    <div className="pv-root" onKeyDown={onKeyDown}>
      <PreviewToolbar info={info}>
        {switcher}
        <span className="pv-sep" />
        <JsonTreeControls ctrl={tree} searchRef={searchRef} />
      </PreviewToolbar>
      <div className="pv-body">
        <ReloadBar active={reloading} />
        {tree.view}
      </div>
    </div>
  );
}
