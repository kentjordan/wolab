// marimo numbers the cells of a notebook again whenever it reads the file: once
// the kernel has restarted, an id can stand for another cell than before. In
// this app, a cell keeps the id it was first shown with, so that it stays the
// same cell on screen, with its editor, its charts and its earlier output.
import { matchCells, type CellText } from "./cellMatch";

const LETTERS = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz";

export class CellIds {
  private byTheirs = new Map<string, string>();
  private byOurs = new Map<string, string>();

  /** Our id for a cell of the server. */
  ours(theirs: string): string {
    const known = this.byTheirs.get(theirs);
    if (known !== undefined) return known;
    return this.add(theirs, this.byOurs.has(theirs) ? this.unused() : theirs);
  }

  /** The server's id for one of our cells. */
  theirs(ours: string): string {
    return this.byOurs.get(ours) ?? ours;
  }

  /** Whether the server has this cell of ours. */
  has(ours: string): boolean {
    return this.byOurs.has(ours);
  }

  /** An id for a new cell. */
  create(): string {
    const id = this.unused();
    return this.add(id, id);
  }

  /** The server has read the notebook again: finds out which of the cells on screen its cells are. */
  match(shown: CellText[], sent: CellText[]) {
    const known = sent.map((c) => ({ ...c, id: this.ours(c.id) }));
    const matches = matchCells(shown, known);
    const taken = new Set([...shown, ...known].map((c) => c.id));
    const onScreen = new Set(shown.map((c) => c.id));
    const ids = known.map(({ id }) => matches.get(id) ?? (onScreen.has(id) ? this.unused(taken) : id));
    this.byTheirs.clear();
    this.byOurs.clear();
    sent.forEach((c, i) => this.add(c.id, ids[i]));
  }

  /** A traceback names the file that marimo made up for a cell. */
  inTraceback(text: string): string {
    return text.replace(/(__marimo__cell_)([^"\s/]+?)(_\.py)/g, (_, before: string, id: string, after: string) => before + this.ours(id) + after);
  }

  private add(theirs: string, ours: string): string {
    this.byTheirs.set(theirs, ours);
    this.byOurs.set(ours, theirs);
    return ours;
  }

  private unused(taken?: Set<string>): string {
    for (;;) {
      let id = "";
      for (let i = 0; i < 4; i++) id += LETTERS[Math.floor(Math.random() * LETTERS.length)];
      if (this.byOurs.has(id) || this.byTheirs.has(id) || taken?.has(id)) continue;
      taken?.add(id);
      return id;
    }
  }
}
