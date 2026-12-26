import { useEffect, useMemo, useState, type ReactNode } from "react";
import { countLines, todosFrom, toolTarget, type Todo, type ToolInput } from "../../lib/claudeTools";
import { diffPassage, type DiffOp } from "../../lib/lineDiff";
import { extname } from "../../lib/paths";
import { formatShell, HighlightedCode, languageForFile, useColorizedLines } from "../common/Code";
import { Markdown } from "../common/Markdown";
import { CircleCheck, CircleDashed, CircleQuestionMark, FileDiff, FileText, Globe, Image, ListTodo, LoaderCircle, Search, Sparkles, SquareTerminal, Wrench } from "../icons";
import { useRel } from "./scope";

/** Re-render every `ms` while `enabled` (for elapsed timers). */
export function useNow(enabled: boolean, ms = 1000) {
  const [now, setNow] = useState(Date.now());
  useEffect(() => {
    if (!enabled) return;
    const id = window.setInterval(() => setNow(Date.now()), ms);
    return () => window.clearInterval(id);
  }, [enabled, ms]);
  return now;
}

export function formatDuration(ms: number) {
  if (ms < 1000) return `${ms}ms`;
  const s = ms / 1000;
  if (s < 60) return `${s.toFixed(s < 10 ? 1 : 0)}s`;
  return `${Math.floor(s / 60)}m ${Math.round(s % 60)}s`;
}

/** A running timer: "42s", "3m 05s", "1h 12m". */
export function formatElapsed(ms: number) {
  const s = Math.max(0, Math.floor(ms / 1000));
  if (s < 60) return `${s}s`;
  if (s < 3600) return `${Math.floor(s / 60)}m ${String(s % 60).padStart(2, "0")}s`;
  return `${Math.floor(s / 3600)}h ${String(Math.floor((s % 3600) / 60)).padStart(2, "0")}m`;
}

function str(v: unknown) {
  return typeof v === "string" ? v : "";
}

const PICTURES = new Set(["png", "jpg", "jpeg", "gif", "webp", "bmp", "svg", "tif", "tiff", "ico", "heic", "avif"]);

const TOOL_ICONS: Record<string, typeof Wrench> = {
  Bash: SquareTerminal,
  Write: FileDiff,
  Edit: FileDiff,
  MultiEdit: FileDiff,
  NotebookEdit: FileDiff,
  Glob: Search,
  Grep: Search,
  WebFetch: Globe,
  WebSearch: Globe,
  TodoWrite: ListTodo,
  ExitPlanMode: ListTodo,
  AskUserQuestion: CircleQuestionMark,
  Task: Sparkles,
  Agent: Sparkles,
};

/** `path`: what it reads, if it is a file. */
export function ToolIcon({ name, path, size }: { name: string; path?: string; size: number }) {
  const Icon = name === "Read" ? (PICTURES.has(extname(path ?? "")) ? Image : FileText) : (TOOL_ICONS[name] ?? Wrench);
  return <Icon size={size} />;
}

const DIFF_SIGN: Record<DiffOp["type"], string> = { add: "+", del: "−", equal: " " };

/** What a passage was and becomes, highlighted, with diff markers. */
function DiffHunk({ before = "", after, language }: { before?: string; after: string; language: string | null }) {
  const lines = useMemo(() => diffPassage(before, after), [before, after]);
  const old = useColorizedLines(before, language);
  const html = useColorizedLines(after, language);
  let oldLine = 0;
  let line = 0;
  return (
    <div className="diff-hunk">
      {lines.map(({ type, text }, i) => {
        const at = type === "del" ? oldLine : line;
        if (type !== "add") oldLine++;
        if (type !== "del") line++;
        const colored = (type === "del" ? old : html)?.[at];
        return (
          <div key={i} className={`diff-line ${type}`}>
            <span className="hl-ln">{at + 1}</span>
            <span className="diff-sign">{DIFF_SIGN[type]}</span>
            {colored !== undefined ? <span dangerouslySetInnerHTML={{ __html: colored || " " }} /> : text || " "}
          </div>
        );
      })}
    </div>
  );
}

type Passage = { old_string?: string; new_string?: string };

function passagesOf(name: string, input: ToolInput): Passage[] {
  return name === "MultiEdit" && Array.isArray(input.edits) ? (input.edits as Passage[]) : [input as Passage];
}

/** Highlighted diff preview for Edit/MultiEdit/Write inputs. */
export function EditDiff({ name, input }: { name: string; input: ToolInput }) {
  const language = name === "NotebookEdit" ? (input.cell_type === "markdown" ? "markdown" : "python") : languageForFile(str(input.file_path));
  if (name === "NotebookEdit" && input.edit_mode === "delete") return <CodeBox>Deletes this cell.</CodeBox>;
  if (name === "Write" || name === "NotebookEdit") {
    const content = str(name === "Write" ? input.content : input.new_source);
    const total = countLines(content);
    return (
      <div className="diff-block">
        <DiffHunk after={content.split("\n").slice(0, 120).join("\n")} language={language} />
        {total > 120 && <div className="diff-more">… {total - 120} more lines</div>}
      </div>
    );
  }
  return (
    <div className="diff-block">
      {passagesOf(name, input).map((e, i) => (
        <DiffHunk key={i} before={str(e.old_string)} after={str(e.new_string)} language={language} />
      ))}
    </div>
  );
}

export function diffStat(name: string, input: ToolInput): { add: number; del: number } | null {
  if (name === "Write") return { add: countLines(str(input.content)), del: 0 };
  if (name === "NotebookEdit" && input.edit_mode !== "delete") return { add: countLines(str(input.new_source)), del: 0 };
  if (name !== "Edit" && name !== "MultiEdit") return null;
  const lines = passagesOf(name, input).flatMap((e) => diffPassage(str(e.old_string), str(e.new_string)));
  const count = (type: DiffOp["type"]) => lines.filter((l) => l.type === type).length;
  return { add: count("add"), del: count("del") };
}

export function TodoList({ todos }: { todos: Todo[] }) {
  return (
    <ul className="todo-list">
      {todos.map((t, i) => (
        <li key={i} className={`todo ${t.status}`}>
          {t.status === "completed" ? (
            <CircleCheck size={13} />
          ) : t.status === "in_progress" ? (
            <LoaderCircle size={13} className="spin" />
          ) : (
            <CircleDashed size={13} />
          )}
          <span>{t.status === "in_progress" && t.activeForm ? t.activeForm : t.content}</span>
        </li>
      ))}
    </ul>
  );
}

export function TodoFromInput({ input }: { input: ToolInput }) {
  return <TodoList todos={todosFrom(input)} />;
}

export function CodeBox({ children, className }: { children: ReactNode; className?: string }) {
  return <pre className={`code-box ${className ?? ""}`}>{children}</pre>;
}

/** Tool-specific body shown when a tool card is expanded. */
export function ToolInputView({ name, input }: { name: string; input: ToolInput }) {
  switch (name) {
    case "Bash":
      return <HighlightedCode code={formatShell(str(input.command))} language="shell" className="cmd" />;
    case "Edit":
    case "MultiEdit":
    case "Write":
    case "NotebookEdit":
      return <EditDiff name={name} input={input} />;
    case "ExitPlanMode":
      return (
        <div className="plan-body">
          <Markdown text={str(input.plan)} />
        </div>
      );
    case "TodoWrite":
      return <TodoFromInput input={input} />;
    case "Read":
      return null;
    case "Task":
    case "Agent":
      return <CodeBox>{str(input.prompt)}</CodeBox>;
    default:
      return Object.keys(input).length ? <HighlightedCode code={JSON.stringify(input, null, 2)} language="json" /> : null;
  }
}

/** What exactly a request is about: the command, the change, the address. */
export function RequestSubject({ name, input }: { name: string; input: ToolInput }) {
  const rel = useRel();
  if (name === "Bash") {
    const command = formatShell(str(input.command));
    return <HighlightedCode code={command} language="shell" lineNumbers={command.includes("\n")} />;
  }
  if (name === "WebFetch" || name === "WebSearch") return <CodeBox>{str(input.url ?? input.query)}</CodeBox>;
  if (name.startsWith("mcp__ade__")) return <CodeBox>{toolTarget(name, input, rel)}</CodeBox>;
  return <ToolInputView name={name} input={input} />;
}
