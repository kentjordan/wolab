// Readable errors for both notebook types: what went wrong in plain words,
// where it happened in the user's own code, and the full traceback on request.
import { memo, useMemo, useState, type ReactNode } from "react";
import { ansiToHtml, stripAnsi } from "../../lib/ansi";
import { basename, relative } from "../../lib/paths";
import {
  absolutePath,
  cleanTraceback,
  explainError,
  libraryName,
  parseTraceback,
  type ErrorContext,
  type ErrorFrame,
  type PyException,
} from "../../lib/pyErrors";
import { useStore } from "../../lib/store";
import { openFile } from "../../state/editor";
import { projectStore } from "../../state/project";
import { useColorizedLines } from "../common/Code";
import { Check, ChevronRight, CircleStop, Copy, TriangleExclamationPoint } from "../icons";

/** Another cell an error refers to. `id` is null when it no longer exists. */
export interface CellRef {
  id: string | null;
  label: string;
}

/** Text with `backticks` shown as code. */
function Rich({ text }: { text: string }) {
  return <>{text.split(/`([^`]+)`/).map((part, i) => (i % 2 ? <code key={i}>{part}</code> : part))}</>;
}

// ---------------------------------------------------------------------------
// Card
// ---------------------------------------------------------------------------

export function ErrorShell({
  title,
  hint,
  kind,
  detail,
  calm,
  raw,
  copyText,
  children,
}: {
  title: string;
  hint?: string;
  /** Exception class, shown small. */
  kind?: string | null;
  detail?: string;
  /** Not a failure (e.g. the user stopped the cell). */
  calm?: boolean;
  /** Full traceback (may contain ANSI colors). */
  raw?: string | null;
  copyText?: string;
  children?: ReactNode;
}) {
  const [open, setOpen] = useState(false);
  const [copied, setCopied] = useState(false);
  const html = useMemo(() => (open && raw ? ansiToHtml(raw) : ""), [open, raw]);
  const copy = () => {
    void navigator.clipboard.writeText(copyText ?? title).then(() => {
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1200);
    });
  };
  return (
    <div className={`err-card${calm ? " calm" : ""}`} role={calm ? undefined : "alert"}>
      <div className="err-head">
        {calm ? <CircleStop size={14} /> : <TriangleExclamationPoint size={14} />}
        <span className="err-title">
          <Rich text={title} />
        </span>
        {kind && <span className="err-kind">{kind}</span>}
      </div>
      {hint && (
        <div className="err-hint">
          <Rich text={hint} />
        </div>
      )}
      {detail && <pre className="err-detail">{detail}</pre>}
      {children}
      {(raw || copyText) && (
        <div className="err-foot">
          {raw && (
            <button className={`err-toggle${open ? " open" : ""}`} onClick={() => setOpen(!open)} aria-expanded={open}>
              <ChevronRight size={12} /> {open ? "Hide traceback" : "Show traceback"}
            </button>
          )}
          <button className="err-toggle" onClick={copy} title="Copy the error and its traceback">
            {copied ? <Check size={12} /> : <Copy size={12} />} {copied ? "Copied" : "Copy"}
          </button>
        </div>
      )}
      {open && raw && <pre className="err-raw" dangerouslySetInnerHTML={{ __html: html }} />}
    </div>
  );
}

function CodeLine({ code, mark }: { code: string; mark: [number, number] | null }) {
  const html = useColorizedLines(code, "python")?.[0];
  // The underline sits on its own layer in the same monospace grid.
  // eslint-disable-next-line no-control-regex
  const canMark = mark && /^[\x20-\x7e]*$/.test(code);
  return (
    <div className="err-line">
      <div className="err-line-in">
        {html ? <span dangerouslySetInnerHTML={{ __html: html }} /> : <span>{code}</span>}
        {canMark && (
          <span className="err-mark" aria-hidden style={{ left: `${mark[0]}ch` }}>
            {"\u00a0".repeat(mark[1] - mark[0])}
          </span>
        )}
      </div>
    </div>
  );
}

// ---------------------------------------------------------------------------
// Where it happened
// ---------------------------------------------------------------------------

type Step = { kind: "code"; frame: ErrorFrame } | { kind: "library"; name: string; count: number } | { kind: "more"; count: number };

/** Library internals are folded; the user's own lines stay. */
function toSteps(frames: ErrorFrame[]): Step[] {
  const steps: Step[] = [];
  for (const frame of frames) {
    const last = steps[steps.length - 1];
    if (frame.where === "library") {
      const name = libraryName(frame.file);
      if (last?.kind === "library" && last.name === name) last.count++;
      else steps.push({ kind: "library", name, count: 1 });
      continue;
    }
    // e.g. a generator expression inside the function that is already listed
    if (last?.kind === "code" && last.frame.file === frame.file && last.frame.cell === frame.cell && last.frame.line === frame.line) {
      last.frame = { ...frame, func: last.frame.func };
      continue;
    }
    steps.push({ kind: "code", frame });
  }
  if (steps.length <= 6) return steps;
  return [...steps.slice(0, 2), { kind: "more", count: steps.length - 5 }, ...steps.slice(-3)];
}

function Trail({ exc, root, otherCell, onGoToCell }: { exc: PyException; root: string | null; otherCell: (cell: string) => CellRef | null; onGoToCell: (id: string) => void }) {
  const steps = useMemo(() => toSteps(exc.frames), [exc]);
  if (!steps.length) return null;
  return (
    <div className="err-steps">
      {steps.map((step, i) => {
        if (step.kind === "library") {
          return (
            <div key={i} className="err-loc faint">
              {i === 0 ? "" : "then "}
              {step.count === 1 ? "1 step" : `${step.count} steps`} inside <code>{step.name}</code>
            </div>
          );
        }
        if (step.kind === "more") {
          return (
            <div key={i} className="err-loc faint">
              … {step.count} more steps
            </div>
          );
        }
        const f = step.frame;
        const line = f.line ? `line ${f.line}` : "";
        const func = f.func ? (
          <>
            {" "}
            in <code>{f.func}()</code>
          </>
        ) : null;
        let place: ReactNode;
        if (f.where === "project") {
          const path = absolutePath(f.file, root);
          place = (
            <button className="link-btn" onClick={() => void openFile(path, { line: f.line ?? undefined })} title="Open this line">
              {root ? relative(root, path) : basename(path)}
              {line && `, ${line}`}
            </button>
          );
        } else {
          const other = f.cell ? otherCell(f.cell) : null;
          if (!other) place = line ? line[0].toUpperCase() + line.slice(1) : "This cell";
          else if (!other.id) place = `${other.label}, ${line}`;
          else {
            place = (
              <button className="link-btn" onClick={() => onGoToCell(other.id as string)} title="Go to this cell">
                {other.label}
                {line && `, ${line}`}
              </button>
            );
          }
        }
        return (
          <div key={i} className="err-step">
            <div className="err-loc">
              {place}
              {func}
            </div>
            {f.code && <CodeLine code={f.code} mark={f.mark} />}
          </div>
        );
      })}
    </div>
  );
}

// ---------------------------------------------------------------------------
// Python exceptions
// ---------------------------------------------------------------------------

export const PythonError = memo(function PythonError({
  name,
  message,
  traceback,
  engine,
  cwd,
  otherCell,
  onGoToCell,
  definedElsewhere,
}: {
  name: string;
  message: string;
  traceback: string | null;
  engine: ErrorContext["engine"];
  cwd?: string;
  /** Resolves a cell named in the traceback; null means this cell. */
  otherCell: (cell: string) => CellRef | null;
  onGoToCell: (id: string) => void;
  definedElsewhere?: (name: string) => boolean;
}) {
  const root = useStore(projectStore, (s) => s.root);
  const uv = useStore(projectStore, (s) => !!s.env?.uv);

  const { exc, causes, clean } = useMemo(() => {
    const chain = traceback ? parseTraceback(traceback, root) : [];
    const raised = chain.pop();
    // The engine's own name and message win over what was parsed.
    const exc: PyException = { name: name || raised?.name || "Error", message: message || raised?.message || "", frames: raised?.frames ?? [], after: raised?.after ?? null };
    const seen = new Set([`${exc.name}:${exc.message}`]);
    const causes: { exc: PyException; label: string }[] = [];
    for (let i = chain.length - 1, link = exc.after; i >= 0 && causes.length < 2; i--) {
      const key = `${chain[i].name}:${chain[i].message}`;
      if (!seen.has(key)) causes.push({ exc: chain[i], label: link === "context" ? "While handling" : "Caused by" });
      seen.add(key);
      link = chain[i].after;
    }
    const label = (cell: string) => {
      const other = otherCell(cell);
      return other ? other.label : "This cell";
    };
    return { exc, causes, clean: traceback ? cleanTraceback(traceback, root, label) : null };
  }, [name, message, traceback, root, otherCell]);

  const ctx: ErrorContext = { engine, root, cwd, definedElsewhere, installCommand: (pkg) => (uv ? `uv pip install ${pkg}` : `pip install ${pkg}`) };
  const info = explainError(exc, ctx);
  const shortName = exc.name.split(".").pop() ?? exc.name;
  // A syntax error in this cell is one line, and that line is already shown.
  const complete = /^(SyntaxError|IndentationError|TabError)$/.test(shortName) && exc.frames.length <= 1 && !causes.length;

  return (
    <ErrorShell
      title={info.title}
      hint={info.hint}
      detail={info.detail}
      kind={info.title === shortName ? null : shortName}
      calm={shortName === "KeyboardInterrupt"}
      raw={complete ? null : clean}
      copyText={`${exc.name}${exc.message ? `: ${exc.message}` : ""}${clean ? `\n\n${stripAnsi(clean)}` : ""}`}
    >
      <Trail exc={exc} root={root} otherCell={otherCell} onGoToCell={onGoToCell} />
      {causes.map((c, i) => {
        const why = explainError(c.exc, ctx);
        return (
          <div key={i} className="err-cause">
            <span className="muted">{c.label}: </span>
            <Rich text={why.title} /> <span className="err-kind">{c.exc.name.split(".").pop()}</span>
          </div>
        );
      })}
    </ErrorShell>
  );
});
