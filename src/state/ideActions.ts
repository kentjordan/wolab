// Actions Claude Code can take in the IDE through the bridge's in-process
// `ade` MCP tools (see src-tauri/resources/claude_bridge.py).
import { ipc } from "../lib/ipc";
import { outputText, specsFromOutputs } from "../lib/nbformat";
import { isInside, join, relative } from "../lib/paths";
import { openProjectPath } from "../components/common/openPath";
import { openFile } from "./editor";
import { getNotebookSession, NotebookSession } from "./notebook";
import { projectStore } from "./project";
import { openViz } from "./viz";
import { describeJupyter, getJupyterSession, type JupyterSession } from "./jupyter";

export interface IdeActionResult {
  ok: boolean;
  message: string;
}

function wait(ms: number) {
  return new Promise((r) => setTimeout(r, ms));
}

async function until(fn: () => boolean, timeoutMs: number) {
  const start = Date.now();
  while (!fn()) {
    if (Date.now() - start > timeoutMs) return false;
    await wait(200);
  }
  return true;
}

/** Where a request comes from. */
export interface IdeActionSource {
  /** The project folder of the conversation. */
  root: string;
  /** The user is looking at something else: open things without taking over. */
  background: boolean;
}

export async function performIdeAction(action: string, params: Record<string, unknown>, from: IdeActionSource): Promise<IdeActionResult> {
  const { root, background } = from;
  if (projectStore.get().root !== root) {
    return {
      ok: false,
      message:
        "The user has switched to another project, so the IDE can't show files or run notebook cells of this one right now. " +
        "Your file and shell tools still work. If cells still have to run, say which ones at the end.",
    };
  }
  const abs = (p: string) => (p.startsWith("/") ? p : join(root, p.replace(/^\.\//, "")));

  if (action === "open_file") {
    const path = abs(String(params.path ?? ""));
    if (!isInside(root, path)) return { ok: false, message: "That file is outside the project." };
    if (background) await openFile(path, { line: Number(params.line) || undefined, background });
    else await openProjectPath(path, Number(params.line) || undefined);
    return { ok: true, message: `Opened ${relative(root, path)} in the editor.` };
  }

  if (action === "run_cells") {
    const path = abs(String(params.notebook ?? ""));
    if (!isInside(root, path)) return { ok: false, message: "That notebook is outside the project." };
    const cells = Array.isArray(params.cells) ? params.cells.map(String) : String(params.cells ?? "").split(/[\s,]+/).filter(Boolean);
    const request: RunRequest = {
      path,
      cells: cells.length && !cells.includes("all") ? cells : "all",
      restart: params.restart === true,
      timeoutMs: Math.min(Math.max(Number(params.timeout_seconds) || 300, 5), 1800) * 1000,
    };
    return /\.ipynb$/i.test(path) ? runJupyterCells(request, from) : runMarimoCells(request, from);
  }

  if (action === "arrange_cells") {
    const path = abs(String(params.notebook ?? ""));
    if (!isInside(root, path)) return { ok: false, message: "That notebook is outside the project." };
    const cells = Array.isArray(params.cells) ? params.cells.map(String) : [];
    return params.arrange === "clear_outputs" ? clearOutputs(path, cells, from) : moveCells(path, cells, String(params.before ?? "").trim(), from);
  }

  if (action === "open_visualization" && /\.ipynb$/i.test(String(params.notebook ?? ""))) {
    const path = abs(String(params.notebook ?? ""));
    if (!isInside(root, path)) return { ok: false, message: "That notebook is outside the project." };
    const session = await openJupyter(path, from);
    if (typeof session === "string") return { ok: false, message: session };
    await until(() => Object.keys(session.state.run).length === 0, 60000);
    const cells = session.state.cells;
    const wanted = String(params.cell ?? "").trim();
    const cell = wanted ? (session.findCell(wanted) ?? cells.find((c) => c.source.includes(wanted))) : [...cells].reverse().find((c) => specsFromOutputs(c.outputs).length > 0);
    if (!cell) return { ok: false, message: wanted ? `No cell matches "${wanted}".` : "No cell in this notebook has a chart output yet. Run the cell first (run_cells)." };
    const specs = specsFromOutputs(cell.outputs);
    if (!specs.length) return { ok: false, message: `Cell ${session.cellName(cell)} has no chart output. Run it first, and make sure it displays a figure.` };
    openViz(specs[0], { source: { path, cellId: cell.id, index: 0 }, title: String(params.title ?? "") || undefined });
    return { ok: true, message: `Opened the chart from cell ${session.cellName(cell)} in a live visualization window (it refreshes whenever the cell re-runs).` };
  }

  if (action === "open_visualization") {
    const path = abs(String(params.notebook ?? ""));
    if (!isInside(root, path)) return { ok: false, message: "That notebook is outside the project." };
    const session = await openMarimo(path, from);
    if (typeof session === "string") return { ok: false, message: session };
    await until(() => !session.state.running, 60000);
    const { order, cells } = session.state;
    const wanted = String(params.cell ?? "").trim();
    let cellId: string | undefined;
    if (wanted) cellId = session.findCell(wanted) ?? order.find((id) => cells[id]?.code.includes(wanted));
    else cellId = [...order].reverse().find((id) => session.vizSpecs(id).length > 0);
    if (!cellId) return { ok: false, message: wanted ? `No cell matches "${wanted}".` : "No cell in this notebook has a chart output." };
    const specs = session.vizSpecs(cellId);
    if (!specs.length) {
      return { ok: false, message: `Cell ${cellId} has no chart output (status: ${session.cellStatus(cellId)}). Make sure its last expression is a figure/chart and that it ran.` };
    }
    openViz(specs[0], { source: { path, cellId, index: 0 }, title: String(params.title ?? "") || undefined });
    return { ok: true, message: `Opened the chart from cell ${cellId} in a live visualization window (it refreshes whenever the cell re-runs).` };
  }

  if (action === "notebook_state" && /\.ipynb$/i.test(String(params.notebook ?? ""))) {
    const path = abs(String(params.notebook ?? ""));
    if (!isInside(root, path)) return { ok: false, message: "That notebook is outside the project." };
    const session = await openJupyter(path, from);
    if (typeof session === "string") return { ok: false, message: session };
    // Pick up an edit Claude just saved, then wait for running cells.
    await session.onDiskChange();
    await until(() => Object.keys(session.state.run).length === 0, 90000);
    return { ok: true, message: describeJupyter(session) };
  }

  if (action === "notebook_state") {
    const path = abs(String(params.notebook ?? ""));
    if (!isInside(root, path)) return { ok: false, message: "That notebook is outside the project." };
    const session = getNotebookSession(path);
    const problem = await marimoReady(session);
    if (problem) return { ok: false, message: problem };
    await fileEditsRan(session);
    return { ok: true, message: describeNotebook(session, relative(root, path)) };
  }

  return { ok: false, message: `Unknown IDE action: ${action}` };
}

interface RunRequest {
  path: string;
  /** Names of the cells, or their numbers (from 1). */
  cells: string[] | "all";
  /** Restart the kernel first. */
  restart: boolean;
  timeoutMs: number;
}

async function runJupyterCells({ path, cells, restart, timeoutMs }: RunRequest, from: IdeActionSource): Promise<IdeActionResult> {
  const session = await openJupyter(path, from);
  if (typeof session === "string") return { ok: false, message: session };
  await session.onDiskChange(); // an edit Claude saved just now
  const { fileProblem } = session.state;
  if (fileProblem) return { ok: false, message: `The notebook file can't be used: ${fileProblem.text}` };
  const chosen = cells === "all" ? session.state.cells : cells.map((c) => session.findCell(c)).filter((c) => !!c);
  const ids = [...new Set(chosen.map((c) => c.id))];
  if (!ids.length) return { ok: false, message: `No cells match ${JSON.stringify(cells)}. Use cell ids from notebook_state, or "all".` };
  if (restart) await session.restart();
  if (!(await session.ensureKernel())) return { ok: false, message: `The kernel is not available: ${session.state.kernelError ?? session.state.kernel}` };
  const finished = await Promise.race([session.run(ids).then(() => true), wait(timeoutMs).then(() => false)]);
  // The file has the outputs before Claude reads it again.
  if (finished) await session.save();
  const lines = [
    finished
      ? `${restart ? "Restarted the kernel and ran" : "Ran"} ${ids.length} cell(s) in ${relative(from.root, path)}.`
      : `Still running after ${timeoutMs / 1000}s (the cells keep running; check again with notebook_state).`,
  ];
  for (const id of ids) {
    const c = session.state.cells.find((x) => x.id === id);
    if (!c || c.type !== "code") continue;
    lines.push(`\n--- cell ${session.cellName(c)} [${c.executionCount ?? " "}] ${session.cellStatus(id)}`);
    if (!c.outputs.length) lines.push("(no output)");
    for (const o of c.outputs.slice(0, 8)) lines.push(outputText(o, 1500));
  }
  return { ok: true, message: lines.join("\n") };
}

async function runMarimoCells({ path, cells, restart, timeoutMs }: RunRequest, from: IdeActionSource): Promise<IdeActionResult> {
  const session = await openMarimo(path, from);
  if (typeof session === "string") return { ok: false, message: session };
  await fileEditsRan(session);
  const ids = cells === "all" ? session.state.order : cells.flatMap((c) => session.findCell(c) ?? []);
  if (!ids.length) return { ok: false, message: `No cells match ${JSON.stringify(cells)}. Use cell ids from notebook_state, or "all".` };
  const result = await (restart ? session.restart(timeoutMs) : session.runAndWait(ids, timeoutMs));
  const outcome = {
    done: restart ? "Restarted the kernel and ran all cells." : `Ran ${ids.length} cell(s) and the cells that depend on them.`,
    running: `Still running after ${timeoutMs / 1000}s (the cells keep running; check again with notebook_state).`,
    failed: `The cells could not run${session.state.kernelError ? `: ${session.state.kernelError}` : "."}`,
  };
  return { ok: result !== "failed", message: `${outcome[result]}\n${describeNotebook(session, relative(from.root, path))}` };
}

async function clearOutputs(path: string, names: string[], from: IdeActionSource): Promise<IdeActionResult> {
  if (!/\.ipynb$/i.test(path)) return { ok: false, message: "A marimo notebook file has no outputs. In the IDE they are always those of the last run." };
  const session = await openJupyter(path, from);
  if (typeof session === "string") return { ok: false, message: session };
  await session.onDiskChange();
  if (session.state.fileProblem) return { ok: false, message: `The notebook file can't be used: ${session.state.fileProblem.text}` };
  const cells = names.map((n) => session.findCell(n));
  if (names.includes("all")) session.clearOutputs();
  else if (names.length && cells.every((c) => !!c)) for (const c of cells) session.clearOutputs(c!.id);
  else return { ok: false, message: `No such cell: ${names.filter((_, i) => !cells[i]).join(", ") || "none was given"}.` };
  await session.save();
  return { ok: true, message: `Cleared the outputs of ${names.includes("all") ? "all cells" : `${cells.length} cell(s)`} in ${relative(from.root, path)}.` };
}

async function moveCells(path: string, names: string[], before: string, from: IdeActionSource): Promise<IdeActionResult> {
  const session = /\.ipynb$/i.test(path) ? await openJupyter(path, from) : await openMarimo(path, from);
  if (typeof session === "string") return { ok: false, message: session };
  await session.onDiskChange();
  if (session instanceof NotebookSession) await fileEditsRan(session);
  const order = () => (session instanceof NotebookSession ? session.state.order : session.state.cells.map((c) => c.id));
  const find = (name: string) => (session instanceof NotebookSession ? session.findCell(name) : session.findCell(name)?.id);
  const ids = names.map(find);
  const target = before === "end" ? null : find(before);
  const unknown = [...names.filter((_, i) => !ids[i]), ...(target === undefined ? [`"${before}" (before)`] : [])];
  if (!names.length || unknown.length) return { ok: false, message: `No such cell: ${unknown.join(", ") || "none was given"}.` };
  if (ids.includes(target ?? undefined)) return { ok: false, message: "A cell can't be moved in front of itself." };
  // From the last to the first, each one right in front of the one after it.
  let next = target;
  for (const id of order().filter((x) => ids.includes(x)).reverse()) {
    const rest = order().filter((x) => x !== id);
    await session.moveCell(id, next ? rest.indexOf(next) : rest.length);
    next = id;
  }
  await session.save();
  const name = (id: string) => (session instanceof NotebookSession ? id : session.cellName(session.state.cells.find((c) => c.id === id)!));
  return { ok: true, message: `Moved ${ids.length} cell(s) in ${relative(from.root, path)}. The order is now: ${order().map(name).join(", ")}` };
}

/** Open a marimo notebook in the IDE (the user sees it) and wait for its kernel. */
async function openMarimo(path: string, { root, background }: IdeActionSource): Promise<NotebookSession | string> {
  const st = await ipc.stat(path).catch(() => null);
  if (!st?.exists) return `${relative(root, path)} does not exist.`;
  await openFile(path, { view: "notebook", background });
  const session = getNotebookSession(path);
  return (await marimoReady(session)) ?? session;
}

/** Why the notebook can't be used, or null once it is ready. */
async function marimoReady(session: NotebookSession): Promise<string | null> {
  await until(() => session.state.status === "ready" || session.state.status === "error", 60000);
  return session.state.status === "ready" ? null : `The notebook kernel is not ready: ${session.state.error ?? "timed out"}`;
}

/** marimo notices edits of the file within about a second and then runs what changed. */
async function fileEditsRan(session: NotebookSession) {
  await wait(1500);
  await until(() => !session.state.running, 90000);
}

/** Open a Jupyter notebook in the IDE (the user sees it) and load it. */
async function openJupyter(path: string, { root, background }: IdeActionSource): Promise<JupyterSession | string> {
  const st = await ipc.stat(path).catch(() => null);
  if (!st?.exists) return `${relative(root, path)} does not exist.`;
  await openFile(path, { view: "notebook", background });
  const session = getJupyterSession(path);
  if (!(await until(() => session.state.status !== "loading", 30000)) || session.state.status !== "ready") {
    return `The notebook could not be opened: ${session.state.error ?? "timed out"}`;
  }
  return session;
}

/** `text` with its middle left out if it is longer than `max`. */
function clip(text: string, max: number) {
  return text.length <= max ? text : `${text.slice(0, max * 0.7)}\n… (${text.length - max} characters left out) …\n${text.slice(-max * 0.3)}`;
}

function stripHtml(s: string) {
  return s
    .replace(/<script[\s\S]*?<\/script>/gi, "")
    .replace(/<[^>]+>/g, " ")
    .replace(/&nbsp;/g, " ")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&amp;/g, "&")
    .replace(/\s+/g, " ")
    .trim();
}

function describeNotebook(session: NotebookSession, rel: string): string {
  const st = session.state;
  const lines = [`Notebook ${rel} (${st.order.length} cells, kernel ${st.runtimeStatus ?? "unknown"})`];
  st.order.forEach((id, i) => {
    const cell = st.cells[id];
    const status = session.cellStatus(id);
    const execId = st.shownExec[id];
    const exec = execId ? st.executions[execId] : undefined;
    const media = execId ? st.outputs[execId] : undefined;
    const first = (cell?.code ?? "").split("\n").find((l) => l.trim()) ?? "";
    lines.push(`\n[${i + 1}] ${id} · ${status}${st.analysis[id]?.defs?.length ? ` · defines ${st.analysis[id].defs.join(", ")}` : ""}`);
    lines.push(`    code: ${first.slice(0, 100)}`);
    if (exec?.outcome?.kind === "failed") {
      const e = exec.outcome.error;
      lines.push(`    ERROR ${e?.name ?? e?.kind ?? ""}: ${(e?.message ?? "").slice(0, 400)}`);
    }
    if (media) {
      const viz = session.vizSpecs(id);
      if (viz.length) lines.push(`    output: chart (${viz.map((v) => v.kind).join(", ")})`);
      else if (typeof media.data === "string") lines.push(`    output (${media.mimetype}): ${stripHtml(media.data).slice(0, 300)}`);
      else lines.push(`    output: ${media.mimetype}`);
    }
    const printed = (execId && st.consoles[execId]) || [];
    const stdout = printed.filter((c) => c.stream !== "stderr" && c.text).map((c) => c.text).join("");
    if (stdout.trim()) lines.push(`    printed: ${clip(stdout.trim(), 1500).replace(/\n/g, "\n      ")}`);
    const stderr = printed.filter((c) => c.stream === "stderr" || c.media).map((c) => c.text ?? (typeof c.media?.data === "string" ? stripHtml(c.media.data) : "")).join(" ");
    if (stderr.trim()) lines.push(`    stderr: ${clip(stderr.trim(), 300)}`);
  });
  const vars = Object.entries(st.variables).filter(([, v]) => v.type);
  if (vars.length) lines.push(`\nVariables: ${vars.slice(0, 60).map(([k, v]) => `${k}: ${v.type}${v.preview ? ` = ${v.preview.slice(0, 40)}` : ""}`).join("; ")}`);
  return lines.join("\n");
}
