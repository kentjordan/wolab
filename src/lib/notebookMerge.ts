// Takes a new version of a notebook file into the notebook on screen, cell by
// cell: what didn't change stays as it is, with its outputs and edits that
// aren't saved yet, so nothing has to be reloaded.
import { matchCells, type CellText } from "./cellMatch";
import type { Author } from "./ipc";
import { newCellId, type JCell, type JCellType, type JOutput, type MimeBundle } from "./nbformat";

export interface AgentCellChange {
  kind: "added" | "changed";
  prevSource: string;
  by: Author;
  at: number;
}

export interface RemovedCell {
  id: string;
  type: JCellType;
  /** Its code before anyone else changed it. */
  source: string;
  index: number;
  by: Author;
  at: number;
  /** The cell as it was last on screen. */
  cell: JCell;
}

/** A cell as last read from or written to the file. */
export interface SavedCell {
  fileId: string;
  source: string;
  type: JCellType;
  outputs: string;
  metadata: string;
}

export type SavedCells = Map<string, SavedCell>;

export interface NotebookOnScreen {
  cells: JCell[];
  /** What the file held before, by the ids on screen. */
  saved: SavedCells;
  changes: Record<string, AgentCellChange>;
  removed: RemovedCell[];
}

export interface MergedNotebook extends NotebookOnScreen {
  /** Some of what is on screen isn't in the file yet. */
  unsaved: boolean;
}

function savedCell(c: JCell): SavedCell {
  return { fileId: c.fileId ?? c.id, source: c.source, type: c.type, outputs: outputsKey(c), metadata: JSON.stringify(c.metadata) };
}

export function savedCells(cells: JCell[]): SavedCells {
  return new Map(cells.map((c) => [c.id, savedCell(c)]));
}

/** `isRunning`: the kernel is about to replace the outputs of this cell. `by`: who changed the file. */
export function mergeNotebook(ours: NotebookOnScreen, file: JCell[], by: Author, isRunning: (id: string) => boolean): MergedNotebook {
  const { saved } = ours;
  const shown = new Map(ours.cells.map((c) => [c.id, c]));
  const gone = new Map(ours.removed.map((r) => [r.id, r]));
  const theirs = recognise(ours, file);
  const changes = { ...ours.changes };
  const at = Date.now();
  let cells: JCell[] = [];
  let deletedHere = false;

  for (const their of theirs) {
    const { id } = their;
    const back = gone.get(id);
    const our = shown.get(id) ?? back?.cell;
    if (!our) {
      if (saved.get(id)?.source === their.source) deletedHere = true;
      else {
        cells.push(their);
        changes[id] = { kind: "added", prevSource: "", by, at };
      }
      continue;
    }
    gone.delete(id);
    const before = back ? savedCell(back.cell) : saved.get(id);
    // Of two edits of the same cell the one in the file wins; "Revert" brings ours back.
    const edited = !before || before.source !== their.source || before.type !== their.type;
    let cell = our.fileId === their.fileId ? our : { ...our, fileId: their.fileId };
    if (before?.metadata !== JSON.stringify(their.metadata)) cell = { ...cell, metadata: their.metadata };
    if (edited && (our.source !== their.source || our.type !== their.type)) {
      cell = { ...cell, type: their.type, source: their.source, attachments: their.attachments };
    }
    if (edited || back) {
      const prevSource = changes[id]?.prevSource ?? back?.source ?? our.source;
      if (changes[id]?.kind === "added") changes[id] = { kind: "added", prevSource, by, at };
      else if (prevSource !== cell.source) changes[id] = { kind: "changed", prevSource, by, at };
      else delete changes[id];
    }
    cells.push(isRunning(id) ? cell : withOutputs(cell, our, their, before));
  }

  const inFile = new Set(theirs.map((c) => c.id));
  // Cells moved here and not saved yet stay where they are, unless the file was reordered as well.
  const known = (ids: Iterable<string>) => [...ids].filter((id) => shown.has(id) && saved.has(id) && inFile.has(id));
  const order = known(shown.keys());
  const orderBefore = known(saved.keys()).join();
  const moved = order.join() !== orderBefore && known(inFile).join() === orderBefore;
  if (moved) cells = reordered(cells, order);

  const removed = [...gone.values()];
  ours.cells.forEach((c, i) => {
    if (inFile.has(c.id)) return;
    if (!saved.has(c.id)) {
      // Made here and not saved yet: it stays behind the cell it followed.
      let at = 0;
      for (let k = i - 1; k >= 0 && !at; k--) at = cells.findIndex((x) => x.id === ours.cells[k].id) + 1;
      cells.splice(at, 0, c);
      return;
    }
    const change = changes[c.id];
    delete changes[c.id];
    const source = change?.prevSource ?? c.source;
    if (change?.kind !== "added" && source.trim()) removed.push({ id: c.id, type: c.type, source, index: i, by, at, cell: c });
  });

  const now = savedCells(theirs);
  const unsaved = cells.some((c) => {
    const s = now.get(c.id);
    return !s || s.source !== c.source || s.type !== c.type || s.metadata !== JSON.stringify(c.metadata);
  });
  return { cells, saved: now, changes, removed, unsaved: unsaved || moved || deletedHere };
}

/** The file's cells under the ids they have on screen. In a rebuilt notebook all of them can be new. */
function recognise({ cells, saved, removed }: NotebookOnScreen, file: JCell[]): JCell[] {
  const before: (CellText & { shownAs: string })[] = [...saved].map(([shownAs, s]) => ({ id: s.fileId, type: s.type, source: s.source, shownAs }));
  // A cell that was gone for a moment, while a script filled the notebook step by step.
  for (const r of [...removed].sort((a, b) => a.index - b.index)) {
    const id = r.cell.fileId ?? r.id;
    if (!before.some((b) => b.id === id)) before.splice(r.index, 0, { id, type: r.cell.type, source: r.cell.source, shownAs: r.id });
  }
  const shownAs = new Map(before.map((b) => [b.id, b.shownAs]));
  const matches = matchCells(before, file);
  const used = new Set([...cells.map((c) => c.id), ...shownAs.values()]);
  return file.map((c) => {
    let id = shownAs.get(matches.get(c.id) ?? "");
    if (!id) {
      id = used.has(c.id) ? newCellId() : c.id;
      used.add(id);
    }
    return id === c.id ? c : { ...c, id, fileId: c.fileId === null ? null : c.id };
  });
}

/** `cell` with the outputs to show after a change of the file: `our` ones or `their` ones. */
function withOutputs(cell: JCell, our: JCell, their: JCell, before: SavedCell | undefined): JCell {
  if (cell.type !== "code") return our.type === "code" ? { ...cell, outputs: [], executionCount: null, previous: undefined } : cell;
  const [onScreen, inFile] = [outputsKey(our), outputsKey(their)];
  if (onScreen === inFile) return cell;
  const sameCode = cell.source === our.source;
  const ran = their.outputs.length > 0 || their.executionCount !== null;
  // Ours are newer, and not saved yet.
  if (before && onScreen !== before.outputs && (sameCode || (ran && inFile === before.outputs))) return cell;
  // It ran somewhere else: in JupyterLab, or by `nbconvert --execute`.
  if (ran) return { ...cell, outputs: keepUnchanged(their.outputs, our), executionCount: their.executionCount, previous: undefined };
  // An edit by Claude removes the outputs of the cell, and a script that builds a notebook writes none.
  return { ...cell, outputs: [], executionCount: null, previous: our.outputs.length ? { outputs: our.outputs, source: our.source } : undefined };
}

/** `cells` with the ones in `ids` in that order; the others stay behind the cell they follow. */
function reordered(cells: JCell[], ids: string[]): JCell[] {
  const listed = new Set(ids);
  const out = ids.map((id) => cells.find((c) => c.id === id)!);
  cells.forEach((c, i) => {
    if (!listed.has(c.id)) out.splice(i ? out.indexOf(cells[i - 1]) + 1 : 0, 0, c);
  });
  return out;
}

// ---------------------------------------------------------------------------
// Outputs
// ---------------------------------------------------------------------------

/** JSON that doesn't depend on the order of keys: Jupyter's own tools sort them. */
function canonical(value: unknown): string {
  if (!value || typeof value !== "object") return JSON.stringify(value) ?? "null";
  // Long lists of numbers are left to the built-in function, which is much faster.
  if (Array.isArray(value)) return value.some((v) => v && typeof v === "object") ? `[${value.map(canonical).join()}]` : JSON.stringify(value);
  const entries = Object.entries(value).sort(([a], [b]) => (a < b ? -1 : 1));
  return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonical(v)}`).join()}}`;
}

const hashes = new WeakMap<object, string>();

/** A short text that is the same for the same content. Outputs are never modified in place, so it is remembered. */
function hash(value: object): string {
  let key = hashes.get(value);
  if (key === undefined) {
    const json = canonical(value);
    let h1 = 0xdeadbeef;
    let h2 = 0x41c6ce57;
    for (let i = 0; i < json.length; i++) {
      const c = json.charCodeAt(i);
      h1 = Math.imul(h1 ^ c, 2654435761);
      h2 = Math.imul(h2 ^ c, 1597334677);
    }
    key = `${json.length}:${h1 >>> 0}:${h2 >>> 0}`;
    hashes.set(value, key);
  }
  return key;
}

/** Identifies a cell's outputs, to tell whether they changed. */
function outputsKey({ outputs, executionCount }: JCell): string {
  return [executionCount ?? "", ...outputs.map((o) => ("data" in o ? `${o.output_type} ${hash(o.data)} ${hash(o.metadata)}` : hash(o)))].join("/");
}

/** `outputs`, with the data of those `shown` already where it is the same, so that charts aren't drawn again. */
export function keepUnchanged(outputs: JOutput[], shown: JCell): JOutput[] {
  const seen = new Map<string, MimeBundle>();
  for (const o of [...shown.outputs, ...(shown.previous?.outputs ?? [])]) if ("data" in o) seen.set(hash(o.data), o.data);
  return outputs.map((o) => {
    const data = "data" in o && seen.get(hash(o.data));
    return data ? { ...o, data } : o;
  });
}

export interface ShownOutput {
  /** What it is and which of its kind ("text/html#0"), to tell which earlier output it replaces. */
  key: string;
  output: JOutput;
  /** From an earlier run. */
  old: boolean;
}

/** A cell's outputs, followed by the earlier ones that haven't been replaced yet. */
export function shownOutputs(cell: JCell): ShownOutput[] {
  const named = (outputs: JOutput[], old: boolean): ShownOutput[] => {
    const counts = new Map<string, number>();
    return outputs.map((output) => {
      const kind = "data" in output ? Object.keys(output.data).sort().join() : output.output_type === "stream" ? output.name : output.output_type;
      const n = counts.get(kind) ?? 0;
      counts.set(kind, n + 1);
      return { key: `${kind}#${n}`, output, old };
    });
  };
  const now = named(cell.outputs, false);
  if (!cell.previous) return now;
  const before = named(cell.previous.outputs, true);
  let replaced = 0;
  for (const { key } of now) replaced = Math.max(replaced, before.findIndex((b) => b.key === key) + 1);
  return [...now, ...before.slice(replaced)];
}
