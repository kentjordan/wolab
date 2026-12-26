// Helpers for presenting Claude Code tool calls.

export type ToolInput = Record<string, unknown>;

/** Tools that change a file. */
export const EDIT_TOOLS = new Set(["Write", "Edit", "MultiEdit", "NotebookEdit"]);

function str(v: unknown): string {
  return typeof v === "string" ? v : "";
}

/** Lines of a text. The line break at its end doesn't start another one. */
export function countLines(text: string): number {
  return text ? text.split("\n").length - (text.endsWith("\n") ? 1 : 0) : 0;
}

/** Absolute path a file-modifying tool writes to, if any. */
export function modifiedPath(name: string, input: ToolInput): string | null {
  if (!EDIT_TOOLS.has(name)) return null;
  return str(input.file_path) || str(input.notebook_path) || null;
}

export function toolTarget(name: string, input: ToolInput, rel: (p: string) => string): string {
  switch (name) {
    case "Bash":
      return str(input.description) || str(input.command).split("\n")[0];
    case "Read":
    case "Write":
    case "Edit":
    case "MultiEdit":
      return rel(str(input.file_path));
    case "NotebookEdit":
      return rel(str(input.notebook_path));
    case "Glob":
      return str(input.pattern);
    case "Grep":
      return `${str(input.pattern)}${input.path ? ` in ${rel(str(input.path))}` : ""}`;
    case "WebFetch":
      return str(input.url);
    case "WebSearch":
      return str(input.query);
    case "Task":
    case "Agent":
      return str(input.description);
    case "TodoWrite":
      return "Update task list";
    case "ExitPlanMode":
      return /^#{1,3}\s+(.+)$/m.exec(str(input.plan))?.[1].replace(/[*_`]/g, "") ?? "";
    case "AskUserQuestion":
      return questionsFrom(input)
        .map((q) => q.header || q.question)
        .join(", ");
    case "ToolSearch":
      return str(input.query).replace(/^select:/, "").replace(/mcp__ade__/g, "").replace(/,\s*/g, ", ");
    case "mcp__ade__open_visualization":
      return `${rel(str(input.notebook))}${input.cell ? ` · ${str(input.cell).slice(0, 30)}` : ""}`;
    case "mcp__ade__open_file":
      return rel(str(input.path));
    case "mcp__ade__notebook_state":
      return rel(str(input.notebook));
    case "mcp__ade__run_cells":
      return `${rel(str(input.notebook))}${input.restart === true ? " · restart the kernel" : ""} · ${cellCount(input.cells)}`;
    case "mcp__ade__arrange_cells":
      return `${rel(str(input.notebook))} · ${cellCount(input.cells)}`;
    default: {
      const first = Object.values(input).find((v) => typeof v === "string") as string | undefined;
      return first ? first.slice(0, 80) : "";
    }
  }
}

function cellCount(cells: unknown): string {
  if (!Array.isArray(cells) || !cells.length || cells.includes("all")) return "all cells";
  return `${cells.length} cell${cells.length === 1 ? "" : "s"}`;
}

export function toolVerb(name: string, input?: ToolInput): string {
  switch (name) {
    case "Bash":
      return "Run";
    case "Read":
      return "Read";
    case "Write":
      return "Write";
    case "Edit":
    case "MultiEdit":
      return "Edit";
    case "NotebookEdit":
      return "Edit notebook";
    case "Glob":
      return "Find files";
    case "Grep":
      return "Search";
    case "WebFetch":
      return "Fetch";
    case "WebSearch":
      return "Web search";
    case "Task":
    case "Agent":
      return "Subagent";
    case "TodoWrite":
      return "Plan";
    case "ExitPlanMode":
      return "Propose plan";
    case "AskUserQuestion":
      return "Question";
    case "ToolSearch":
      return "Load tools";
    case "mcp__ade__open_visualization":
      return "Open chart window";
    case "mcp__ade__open_file":
      return "Show file";
    case "mcp__ade__notebook_state":
      return "Inspect notebook";
    case "mcp__ade__run_cells":
      return "Run cells";
    case "mcp__ade__arrange_cells":
      return input?.action === "clear_outputs" ? "Clear outputs" : "Move cells";
    default:
      return name.replace(/^mcp__/, "").replace(/__/g, " · ");
  }
}

/** The command may have changed which packages are installed. */
export function changesPackages(command: string): boolean {
  return /\b(pip3?|uv|poetry|pdm|conda|mamba|pixi)\b[^\n;&|]*\s(install|uninstall|add|remove|sync|update|upgrade|venv|init|create)\b/.test(command);
}

interface PermissionSuggestion {
  type?: string;
  mode?: string;
  destination?: string;
  directories?: string[];
  rules?: { toolName?: string; ruleContent?: string }[];
}

const folderName = (path: string) => path.replace(/^\/+/, "/").replace(/\/(\*\*?)?$/, "").split("/").pop() || path;

/** A permission rule of Claude Code in words, e.g. Bash(npm test:*) as “npm test …”. */
function ruleText({ toolName = "", ruleContent = "" }: { toolName?: string; ruleContent?: string }): string {
  if (!ruleContent) return `“${toolVerb(toolName)}”`;
  if (toolName === "Bash") return `“${ruleContent.replace(/(:\*|\s\*)$/, " …")}”`;
  if (toolName === "WebFetch") return `fetching from ${ruleContent.replace(/^domain:/, "")}`;
  if (toolName === "Read" && /^\/\/.*\/\*\*$/.test(ruleContent)) return `reading in ${folderName(ruleContent)}`;
  return `${toolVerb(toolName).toLowerCase()} ${ruleContent}`;
}

/** The folders Claude may read from until the session ends, if that is what Claude Code suggests.
 *  It names those in /tmp twice, also by their real place. */
export function foldersToRead(suggestions: unknown[]): string[] | null {
  const rules = (suggestions as (PermissionSuggestion | null)[]).flatMap((s) => (s?.type === "addRules" && s.destination === "session" && s.rules) || [null]);
  const folders = rules.map((r) => (r?.toolName === "Read" ? /^\/(\/.*)\/\*\*$/.exec(r.ruleContent ?? "")?.[1].replace(/^\/private(?=\/(tmp|var|etc)\/)/, "") : undefined));
  return folders.every((f) => f !== undefined) ? [...new Set(folders)] : null;
}

/** What allowing a request for good means. Claude Code's suggestions for that all apply together. */
export function alwaysLabel(suggestions: unknown[]): string | null {
  const list = suggestions.filter((s): s is PermissionSuggestion => !!s && typeof s === "object");
  const labels: string[] = [];
  for (const s of list) {
    if (s.type === "setMode" && s.mode) labels.push(s.mode === "acceptEdits" ? "Allow all edits this session" : `Switch to ${s.mode}`);
    else if ((s.type === "addRules" || s.type === "replaceRules") && s.rules?.length) {
      const rules = s.rules.map(ruleText).join(", ");
      labels.push(s.destination === "session" ? `Allow ${rules} this session` : `Always allow ${rules}`);
    }
  }
  const folders = list.flatMap((s) => (s.type === "addDirectories" ? (s.directories ?? []) : [])).map(folderName);
  if (!folders.length) return labels.join(" and ") || null;
  return labels.length ? `${labels.join(" and ")}, also in ${folders.join(", ")}` : `Allow ${folders.join(", ")} this session`;
}

export interface Todo {
  content: string;
  status: "pending" | "in_progress" | "completed";
  activeForm?: string;
}

export function todosFrom(input: ToolInput): Todo[] {
  return Array.isArray(input.todos) ? (input.todos as Todo[]) : [];
}

/** What Claude is at according to its list: "Reading the charts". */
export function currentTask(todos: Todo[]): string | undefined {
  const task = todos.find((t) => t.status === "in_progress");
  return task && (task.activeForm || task.content);
}

export interface Question {
  question: string;
  /** Very short name of the question. */
  header: string;
  multiSelect: boolean;
  options: { label: string; description?: string }[];
}

/** The questions of an AskUserQuestion call. */
export function questionsFrom(input: ToolInput): Question[] {
  const list = Array.isArray(input.questions) ? (input.questions as Record<string, unknown>[]) : [];
  return list
    .filter((q) => q && typeof q === "object" && str(q.question))
    .map((q) => ({
      question: str(q.question),
      header: str(q.header),
      multiSelect: q.multiSelect === true,
      options: (Array.isArray(q.options) ? (q.options as Record<string, unknown>[]) : [])
        .filter((o) => o && typeof o === "object" && str(o.label))
        .map((o) => ({ label: str(o.label), description: str(o.description) || undefined })),
    }));
}

/** What a question asks, for its heading, and what Claude says around that. */
export function splitQuestion(text: string): { ask: string; context: string } {
  const whole = text.trim();
  // Sentences end before a capital letter or a number, but not after "e.g." and the like.
  const sentences = whole
    .replace(/(\S*[.!?]["”’)]*)\s+(?=["“‘(]?[\p{Lu}\d])/gu, (space, word: string) => (/^\W*(e\.g|i\.e|vs|etc|approx|incl|no)\.$/i.test(word) ? space : `${word}\n`))
    .split(/\s*\n\s*/);
  const asks = sentences.filter((s) => /\?["”’)]*$/.test(s));
  const [ask] = asks;
  const complete = asks.length === 1 && ask.split("(").length === ask.split(")").length;
  return complete ? { ask, context: sentences.filter((s) => s !== ask).join(" ") } : { ask: whole, context: "" };
}

/** Flatten a tool_result content payload to text. */
export function resultText(content: unknown): string {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content
      .map((part) => {
        if (part && typeof part === "object") {
          const p = part as { type?: string; text?: string };
          if (p.type === "text") return p.text ?? "";
          if (p.type === "image") return "[image]";
        }
        return "";
      })
      .join("\n");
  }
  return content == null ? "" : JSON.stringify(content, null, 2);
}

/** A tool's result for people: without the markup and notes Claude Code adds for Claude. */
export function readableResult(text: string): string {
  let out = text.trimEnd();
  while (out.endsWith("</system-reminder>")) {
    const start = out.lastIndexOf("<system-reminder>");
    if (start < 0) break;
    out = out.slice(0, start).trimEnd();
  }
  return out.replace(/^\s*<tool_use_error>([\s\S]*)<\/tool_use_error>$/, "$1");
}
