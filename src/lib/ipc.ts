// Typed wrappers around the Rust backend commands (src-tauri/src/*.rs).
import { Channel, invoke } from "@tauri-apps/api/core";

export interface ProjectInfo {
  root: string;
  name: string;
}

export interface DirEntry {
  name: string;
  path: string;
  isDir: boolean;
  isSymlink: boolean;
  hidden: boolean;
  ignored: boolean;
  size: number;
  mtimeMs: number;
}

export interface FileContent {
  content: string;
  mtimeMs: number;
  size: number;
}

export interface FileStat {
  exists: boolean;
  isDir: boolean;
  mtimeMs: number;
  size: number;
}

/** The AI agent that made a change. Null: it was made outside wolab, and not by an agent we know of. */
export type Author = "Claude Code" | null;

export interface Launcher {
  program: string;
  args: string[];
  source: "venv" | "path" | "uvx";
}

export interface PythonEnvInfo {
  venv: string | null;
  python: string | null;
  pythonVersion: string | null;
  marimo: Launcher | null;
  marimoVersion: string | null;
  /** ipykernel in the project's Python (needed for Jupyter notebooks). */
  ipykernelVersion: string | null;
  uv: string | null;
}

/** A notebook that the marimo server knows. */
export interface MarimoNotebook {
  /** Only for as long as the server runs. */
  id: string;
  /** From the project's folder. */
  path: string;
  /** Its kernel, if it had one. */
  runtime: "starting" | "ready" | "stopping" | "ended" | null;
}

export interface MarimoInfo {
  url: string;
  port: number;
  token: string;
  tokenFile: string;
  root: string;
  launcher: string;
  source: string;
  pid: number;
  generation: number;
}

/** How the Claude Code Python SDK sidecar is launched. */
export interface ClaudeInfo {
  /** "uv", or "python" when there is no uv but a Python that has claude-agent-sdk. */
  runtime: "uv" | "python" | null;
  runtimePath: string | null;
  /** `claude` CLI on PATH, if any (used for "open in terminal"). */
  cliPath: string | null;
}

export interface ClaudeStartOptions {
  /** The project folder; refused if another project is open by then. */
  root?: string;
  model?: string;
  permissionMode?: string;
  resume?: string;
  appendSystemPrompt?: string;
  effort?: string;
  useUserMcp?: boolean;
}

/** Claude Code's own `claude auth` commands. */
export type ClaudeAuthAction = "status" | "login-claudeai" | "login-console" | "logout";

export type PtyEvent = { type: "data"; data: string } | { type: "exit"; code: number | null };

export type ClaudeEvent =
  | { type: "stdout"; line: string }
  | { type: "stderr"; line: string }
  | { type: "exit"; code: number | null };

export type MarimoStreamEvent =
  | { type: "event"; event: string; id: string | null; data: any }
  | { type: "closed"; error: string | null };

/** Batched filesystem changes emitted by the project watcher. */
export interface FsChangeBatch {
  root: string;
  paths: string[];
}

export type ProjectTemplate = "empty" | "notebook" | "jupyter" | "python";

export type SetupEvent =
  | { kind: "step"; id: string; label: string }
  | { kind: "stepDone"; id: string }
  | { kind: "log"; line: string };

/** "python", "claude", "jupyter" or "data". */
export interface SetupStatus {
  missing: string[];
  /** The Python version for new projects. */
  python: string;
}

export type InstallEvent = { kind: "start"; id: string } | { kind: "progress"; bytes: number } | { kind: "done"; id: string };

/** What the start screen shows about a project that was open before. */
export interface ProjectSummary {
  /** Null when the folder isn't there. */
  kind: "marimo" | "jupyter" | "python" | "folder" | null;
  /** "3.12" */
  python: string | null;
  venv: string | null;
  packages: number;
  /** The last change in its folder. */
  changedMs: number | null;
}

export interface CreatedProject {
  root: string;
  /** The folder was created but its environment setup failed. */
  setupError: string | null;
}

export interface TemplateTools {
  uv: string | null;
  python: string | null;
  /** The Python version for new projects. */
  pythonVersion: string;
  defaultParent: string | null;
}

/** What was chosen in the Project menu at the top of the screen. */
export type ProjectMenuAction =
  | { action: "new"; template: ProjectTemplate }
  | { action: "open" }
  | { action: "openRecent"; path: string }
  | { action: "clearRecent" }
  | { action: "reveal" }
  | { action: "close" };

export type JupyterHostEvent =
  | { type: "line"; line: string }
  | { type: "stderr"; line: string }
  | { type: "exit"; code: number | null };

export const ipc = {
  openProject: (path: string) => invoke<ProjectInfo>("open_project", { path }),
  closeProject: () => invoke<void>("close_project"),
  projectSummary: (path: string) => invoke<ProjectSummary>("project_summary", { path }),
  /** What the Project menu offers: the projects that were open lately, and whether one is open. */
  projectMenu: (recent: string[], open: boolean) => invoke<void>("project_menu", { recent, open }),
  /** Make the window large for a project or small for the start screen. `size`: as the user left it. */
  fitWindow: (project: boolean, size: [number, number] | null) => invoke<void>("fit_window", { project, size }),
  jupyterStart: (onEvent: Channel<JupyterHostEvent>) => invoke<string>("jupyter_start", { onEvent }),
  jupyterSend: (message: string) => invoke<void>("jupyter_send", { message }),
  jupyterStop: () => invoke<void>("jupyter_stop"),
  projectTemplateTools: () => invoke<TemplateTools>("project_template_tools"),
  /** What a new project will contain. Folders end with a slash. */
  projectTemplateFiles: (template: ProjectTemplate) => invoke<string[]>("project_template_files", { template }),
  suggestProjectName: (parent: string, base: string) => invoke<string>("suggest_project_name", { parent, base }),
  createProject: (parent: string, name: string, template: ProjectTemplate, python: string | null, onEvent: Channel<SetupEvent>) =>
    invoke<CreatedProject>("create_project", { parent, name, template, python, onEvent }),
  /** Which of the parts are missing that wolab downloads in the setup window. */
  setupStatus: () => invoke<SetupStatus>("setup_status"),
  setupInstall: (python: string, onEvent: Channel<InstallEvent>) => invoke<void>("setup_install", { python, onEvent }),
  setupOpen: () => invoke<void>("setup_open"),
  /** Close the setup window and go on in wolab's own window. */
  setupClose: () => invoke<void>("setup_close"),
  /** Stop sessions/terminals left behind by a previous page load. */
  frontendReset: () => invoke<void>("frontend_reset"),

  listDir: (path: string) => invoke<DirEntry[]>("list_dir", { path }),
  readTextFile: (path: string) => invoke<FileContent>("read_text_file", { path }),
  writeTextFile: (path: string, content: string, expectedMtimeMs?: number, force?: boolean) =>
    invoke<FileStat>("write_text_file", { path, content, expectedMtimeMs, force }),
  stat: (path: string) => invoke<FileStat>("stat", { path }),
  createFile: (path: string, content?: string) => invoke<FileStat>("create_file", { path, content }),
  createDir: (path: string) => invoke<void>("create_dir", { path }),
  renamePath: (from: string, to: string) => invoke<void>("rename_path", { from, to }),
  deletePath: (path: string, permanent = false) => invoke<void>("delete_path", { path, permanent }),
  listProjectFiles: () => invoke<string[]>("list_project_files"),
  /** Raw bytes of part of a file (max 8 MB per call). */
  readFileRange: (path: string, offset: number, length: number) =>
    invoke<ArrayBuffer>("read_file_range", { path, offset, length }),
  /** Convert a document (legacy Word/RTF/PowerPoint) into a cached HTML or PDF copy. */
  convertDocument: (path: string, to: "html" | "pdf") => invoke<string>("convert_document", { path, to }),
  savePicture: (bytes: Uint8Array, extension: string) => invoke<string>("save_picture", bytes, { headers: { extension } }),
  readPicture: (path: string) => invoke<ArrayBuffer>("read_picture", { path }),
  /** Ask where to save a file, starting with a suggestion. Returns its path, or null if the user didn't want to. */
  saveAs: (bytes: Uint8Array, suggested: string) =>
    invoke<string | null>("save_as", bytes, { headers: { suggested: `file://${suggested.split("/").map(encodeURIComponent).join("/")}` } }),
  /** The agent that changed a file at `since` (ISO 8601) or later, as far as its own records show it. */
  agentThatChanged: (path: string, since: string) => invoke<Author>("agent_that_changed", { path, since }),
  /** Where the files are that are being dropped from another app. */
  droppedPaths: () => invoke<string[]>("dropped_paths"),

  ptySpawn: (opts: { cwd?: string; cols: number; rows: number; command?: string }, onEvent: Channel<PtyEvent>) =>
    invoke<number>("pty_spawn", { ...opts, onEvent }),
  ptyWrite: (id: number, data: string) => invoke<void>("pty_write", { id, data }),
  ptyResize: (id: number, cols: number, rows: number) => invoke<void>("pty_resize", { id, cols, rows }),
  ptyKill: (id: number) => invoke<void>("pty_kill", { id }),

  pythonEnvInfo: () => invoke<PythonEnvInfo>("python_env_info"),
  /** The project's interpreter: its .venv, else a Python on PATH. */
  projectPython: () => invoke<string | null>("project_python"),
  /** Install packages into the project's .venv, creating it when there is none. */
  pythonSetup: (packages: string[], onEvent: Channel<SetupEvent>) => invoke<void>("python_setup", { packages, onEvent }),
  formatPython: (path: string, content: string) => invoke<string>("format_python", { path, content }),

  marimoStart: (restart = false, theme: "dark" | "light" = "dark") =>
    invoke<MarimoInfo>("marimo_start", { restart, theme }),
  marimoStop: () => invoke<void>("marimo_stop"),
  marimoStatus: () => invoke<MarimoInfo | null>("marimo_status"),
  marimoLog: () => invoke<string[]>("marimo_log"),
  marimoCatalog: () => invoke<MarimoNotebook[]>("marimo_catalog"),
  /** Call a marimo host-API notebook operation (path relative to /api/marimo/v1). */
  marimoApi: <T = unknown>(method: string, path: string, body?: unknown, idempotencyKey?: string) =>
    invoke<{ status: number; body: T }>("marimo_api", { method, path, body, idempotencyKey }),
  marimoEventsOpen: (notebookId: string, cursor: string | null, onEvent: Channel<MarimoStreamEvent>) =>
    invoke<number>("marimo_events_open", { notebookId, cursor, onEvent }),
  marimoEventsClose: (id: number) => invoke<void>("marimo_events_close", { id }),

  claudeInfo: () => invoke<ClaudeInfo>("claude_info"),
  claudeStart: (options: ClaudeStartOptions, onEvent: Channel<ClaudeEvent>) =>
    invoke<string>("claude_start", { options, onEvent }),
  /** Runs like a session: `claudeSend` passes the pasted code on, `claudeStop` cancels. */
  claudeAuth: (action: ClaudeAuthAction, onEvent: Channel<ClaudeEvent>) => invoke<string>("claude_auth", { action, onEvent }),
  claudeSend: (id: string, message: unknown) => invoke<void>("claude_send", { id, message: JSON.stringify(message) }),
  claudeStop: (id: string) => invoke<void>("claude_stop", { id }),
};

export { Channel };

/** Normalise an invoke rejection into a message string. */
export function errorMessage(err: unknown): string {
  if (typeof err === "string") return err;
  if (err instanceof Error) return err.message;
  try {
    return JSON.stringify(err);
  } catch {
    return String(err);
  }
}
