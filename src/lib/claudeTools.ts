// Helpers for presenting Claude Code tool calls.
import { basename } from "./paths";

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

/** What Claude asks for, as a line in a list: "Run uv add plotly". */
export function requestTitle(name: string, input: ToolInput, rel: (p: string) => string): string {
  const path = modifiedPath(name, input);
  if (path) return `${name === "Write" ? "Write" : "Edit"} ${basename(path)}`;
  const target = toolTarget(name, input, rel);
  switch (name) {
    case "Bash":
      // Where it runs is not what tells commands apart.
      return `Run ${str(input.command).trim().replace(/^cd\s+("[^"]*"|'[^']*'|\S+)\s*&&\s*/, "")}`;
    case "AskUserQuestion":
      return splitQuestion(questionsFrom(input)[0]?.question ?? "").ask || "A question";
    case "WebSearch":
      return `Search the web for ${target}`;
    case "Task":
    case "Agent":
      return `Subagent: ${target}`;
    case "ExitPlanMode":
      return /^plan\b/i.test(target) ? target : target ? `Plan: ${target}` : "Review the plan";
    default:
      return `${toolVerb(name, input)} ${target}`.trim();
  }
}

/** What Claude asks for, as the question to the user: "Allow Claude to run this command?" */
export function requestQuestion(name: string, input: ToolInput, rel: (p: string) => string): string {
  const path = modifiedPath(name, input);
  const verb = toolVerb(name, input);
  const known: Record<string, string> = { Bash: "run this command", WebFetch: "open this page", WebSearch: "search the web", Task: "start a subagent", Agent: "start a subagent" };
  const what = path
    ? `${name === "Write" ? "write" : "edit"} ${rel(path)}`
    : (known[name] ?? (verb === name || /^mcp__(?!ade__)/.test(name) ? `use ${verb}` : verb.toLowerCase()));
  return `Allow Claude to ${what}?`;
}

/** What Claude gave as the purpose of a request: "Install plotly for the charts". */
export function purposeOf(name: string, input: ToolInput): string {
  return str(name === "WebFetch" ? input.prompt : input.description).trim();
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
  rules?: PermissionRule[];
}

const folderName = (path: string) => path.replace(/^\/+/, "/").replace(/\/(\*\*?)?$/, "").split("/").pop() || path;

interface PermissionRule {
  toolName?: string;
  ruleContent?: string;
}

/** Ends a rule that covers every command with this beginning. */
const ANY_REST = /(:\*|\s\*)$/;

/** Names as a part of a sentence: "a, b and c". */
export const and = (names: string[]) => (names.length > 1 ? `${names.slice(0, -1).join(", ")} and ${names[names.length - 1]}` : (names[0] ?? ""));

/** In quotation marks. Something short stays on one line. */
const quoted = (text: string) => `“${text.length > 20 ? text : text.replace(/ /g, "\u00a0")}”`;

/** What Claude Code offers for "mv" when all edits are allowed already: its rule is this sentence. */
const MOVES = "mv files and folders in Accept edits this session";

/** A rule for a single command in words. The one for "python3 - <<EOF" or "echo … | python3 -"
 *  is just "python3 -", which allows every other script as well. */
function commandText(rule: string, command: string): string {
  if (rule === MOVES) return "moving files";
  const parts = command.split(rule);
  const fed = parts.some((part, i) => (i > 0 && /^\s*\d*</.test(part)) || (i < parts.length - 1 && /(^|[^|])\|&?\s*$/.test(part)));
  return fed ? `${quoted(rule)} with any input` : parts.length > 1 ? "this command" : quoted(rule);
}

/** A permission rule of Claude Code in words, e.g. Bash(npm test:*) as “npm test …”, or in short as npm test. */
function ruleText({ toolName = "", ruleContent = "" }: PermissionRule, command: string, short: boolean): string {
  if (!ruleContent) return quoted(toolVerb(toolName));
  if (toolName === "Bash") {
    if (!ANY_REST.test(ruleContent)) return commandText(ruleContent, command);
    return short ? ruleContent.replace(ANY_REST, "") : quoted(ruleContent.replace(ANY_REST, " …"));
  }
  if (toolName === "WebFetch") return ruleContent.replace(/^domain:/, "");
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

const suggested = (suggestions: unknown[]) => suggestions.filter((s): s is PermissionSuggestion => !!s && typeof s === "object");

/** What allowing a request for good means, or only until the session ends. Claude Code's suggestions
 *  for that all apply together. `command`: what Claude wants to run. */
export function alwaysLabel(suggestions: unknown[], command: unknown, session = false): string | null {
  const list = suggested(suggestions);
  const forGood = new Set<string>();
  const untilEnd = new Set<string>();
  for (const s of list) {
    if (s.type === "setMode" && s.mode) untilEnd.add(s.mode === "acceptEdits" ? "all edits" : `“${s.mode}” mode`);
    else if (s.type === "addRules" || s.type === "replaceRules") for (const r of s.rules ?? []) (session || s.destination === "session" ? untilEnd : forGood).add(ruleText(r, str(command), session));
  }
  const folders = and(list.flatMap((s) => (s.type === "addDirectories" ? (s.directories ?? []) : [])).map(folderName));
  const labels: string[] = [];
  if (forGood.size) labels.push(`Always allow ${and([...forGood])}`);
  if (untilEnd.size) labels.push(`${forGood.size ? "" : "Allow "}${and([...untilEnd])} this session`);
  if (!labels.length) return folders ? `Allow ${folders} this session` : null;
  return labels.join(", and ") + (folders && `, also in ${folders}`);
}

/** Commands that add packages to an environment. */
const ADDS_PACKAGES = /^((uv |python3? -m )?pip3? install|uv add|(poetry|pdm|pixi|pnpm|yarn) add|(conda|mamba|brew) install|npm (i|install|add))$/;

/** What Claude may do from then on without asking: "add other packages". */
export function alwaysMeans(suggestions: unknown[], command: unknown): string | null {
  const list = suggested(suggestions);
  const rules = list.flatMap((s) => (s.type === "addRules" || s.type === "replaceRules" ? (s.rules ?? []) : []));
  const commands = rules.filter((r) => r.toolName === "Bash" && r.ruleContent).map((r) => r.ruleContent!);
  const means: string[] = [];
  if (list.some((s) => s.type === "setMode" && s.mode === "acceptEdits")) means.push("change or delete any file of this project");
  const starts = commands.filter((c) => ANY_REST.test(c)).map((c) => c.replace(ANY_REST, ""));
  if (starts.length) means.push(starts.every((c) => ADDS_PACKAGES.test(c)) ? "add other packages" : `run other commands that start with ${starts.map((c) => `“${c}”`).join(" or ")}`);
  for (const what of new Set(commands.filter((c) => !ANY_REST.test(c)).map((c) => commandText(c, str(command))))) {
    means.push(what === "this command" ? "run this command again" : what === "moving files" ? "move or rename any file of this project" : `run ${what}`);
  }
  for (const r of rules) {
    if (r.toolName === "WebFetch" && r.ruleContent) means.push(`open other pages of ${r.ruleContent.replace(/^domain:/, "")}`);
    else if (r.toolName === "Read" && r.ruleContent) means.push(`read anything in ${folderName(r.ruleContent)}`);
    else if (!r.ruleContent) means.push(r.toolName === "WebSearch" ? "search the web" : `use “${toolVerb(r.toolName ?? "")}”`);
  }
  const folders = list.flatMap((s) => (s.type === "addDirectories" ? (s.directories ?? []) : [])).map(folderName);
  if (folders.length) means.push(`use the files in ${folders.join(", ")}`);
  return and(means) || null;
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
