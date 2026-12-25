// Which cell of a rewritten notebook is which cell of the one on screen.
//
// Cells are told apart by id. But a script that builds a notebook gives all of
// them new ids each time, or simply numbers them, and older notebooks have none.
// Matching those by content keeps the cells on screen: their place, their
// outputs and the keyboard focus.

export interface CellText {
  id: string;
  type: string;
  source: string;
}

/** How alike two cells must be to count as the same one, edited. */
const ALIKE = 0.4;
/** … although another cell has its id. */
const SURELY_ALIKE = 0.6;
/** Above this many pairs only identical cells are matched. */
const MAX_PAIRS = 250_000;

/** The id in `shown` of each cell of `incoming` that is there already. */
export function matchCells(shown: CellText[], incoming: CellText[]): Map<string, string> {
  const same = sameIds(shown, incoming);
  const matches = new Map([...same].map((id) => [id, id]));
  const before = shown.filter((c) => !same.has(c.id));
  const after = incoming.filter((c) => !same.has(c.id));
  if (!before.length || !after.length) return matches;

  const pairs = align(before, after);
  fillGaps(before, after, pairs);
  for (const [i, j] of pairs) matches.set(after[j].id, before[i].id);

  // Cells that were moved, but not changed.
  const taken = new Set(matches.values());
  const left = before.filter((c) => !taken.has(c.id) && c.source.trim());
  for (const c of after) {
    if (matches.has(c.id)) continue;
    const at = left.findIndex((b) => b.type === c.type && b.source === c.source);
    if (at !== -1) matches.set(c.id, left.splice(at, 1)[0].id);
  }
  return matches;
}

/** Ids that stand for the same cell in both. They don't once the content of a cell has gone to
 *  another one: some ids only number the cells ("cell-3"), and marimo gives them out anew. */
function sameIds(shown: CellText[], incoming: CellText[]): Set<string> {
  const before = new Map(shown.map((c) => [c.id, c.source.trim()]));
  const unchanged = new Set(incoming.filter((c) => before.get(c.id) === c.source.trim()).map((c) => c.id));
  const others = [shown, incoming].map((cells) => cells.filter((c) => !unchanged.has(c.id)));
  const words = others[0].length * others[1].length <= MAX_PAIRS ? tokenizer() : null;
  const [was, now] = others.map((cells) => cells.map((c) => ({ id: c.id, source: c.source.trim(), words: words?.(c.source) })));
  type Cell = (typeof was)[number];
  const alike = (a: Cell, b: Cell) => (a.words && b.words ? similarity(a.words, b.words) : 0);
  const renumbered = was.some((old) => {
    const cell = now.find((c) => c.id === old.id);
    if (!cell) return false;
    const rewritten = alike(old, cell) < ALIKE;
    const elsewhere = (one: Cell, cells: Cell[]) =>
      !!one.source && cells.some((c) => c.id !== one.id && (c.source === one.source || (rewritten && alike(c, one) >= SURELY_ALIKE)));
    return elsewhere(old, now) || elsewhere(cell, was);
  });
  return new Set(incoming.filter((c) => unchanged.has(c.id) || (before.has(c.id) && !renumbered)).map((c) => c.id));
}

/** The best way to pair cells up in the same order, as [before, after] indexes. */
function align(before: CellText[], after: CellText[]): [number, number][] {
  const n = before.length;
  const m = after.length;
  const words = n * m <= MAX_PAIRS ? tokenizer() : null;
  const [a, b] = [words && before.map((c) => words(c.source)), words && after.map((c) => words(c.source))];
  const score = (i: number, j: number) => {
    if (before[i].type !== after[j].type) return 0;
    // Identical cells count more than any two edited ones that would cross them.
    if (before[i].source === after[j].source) return before[i].source.trim() ? 2 : ALIKE;
    if (!a || !b) return 0;
    const alike = similarity(a[i], b[j]);
    return alike >= ALIKE ? alike : 0;
  };
  const best = Array.from({ length: n + 1 }, () => new Float32Array(m + 1));
  const scores = Array.from({ length: n }, () => new Float32Array(m));
  for (let i = n - 1; i >= 0; i--) {
    for (let j = m - 1; j >= 0; j--) {
      const s = (scores[i][j] = score(i, j));
      best[i][j] = Math.max(best[i + 1][j], best[i][j + 1], s ? best[i + 1][j + 1] + s : 0);
    }
  }
  const pairs: [number, number][] = [];
  for (let i = 0, j = 0; i < n && j < m; ) {
    if (best[i][j] === best[i + 1][j]) i++;
    else if (best[i][j] === best[i][j + 1]) j++;
    else pairs.push([i++, j++]);
  }
  return pairs;
}

/** Between two matched cells, as many cells of the same types as before are those, rewritten. */
function fillGaps(before: CellText[], after: CellText[], pairs: [number, number][]) {
  const edges: [number, number][] = [[-1, -1], ...pairs, [before.length, after.length]];
  for (let k = 1; k < edges.length; k++) {
    const [i, j] = [edges[k - 1][0] + 1, edges[k - 1][1] + 1];
    const size = edges[k][0] - i;
    if (!size || size !== edges[k][1] - j) continue;
    // Without any matched neighbour it is simply another notebook.
    if (!pairs.length) return;
    const same = Array.from({ length: size }, (_, d) => before[i + d].type === after[j + d].type);
    if (same.every(Boolean)) for (let d = 0; d < size; d++) pairs.push([i + d, j + d]);
  }
}

/** Turns text into its words, as sorted numbers. */
function tokenizer() {
  const numbers = new Map<string, number>();
  return (text: string) => {
    const words = text.match(/[\p{L}\p{N}_]+/gu) ?? [];
    const out = new Uint32Array(words.length);
    words.forEach((w, i) => {
      let number = numbers.get(w);
      if (number === undefined) numbers.set(w, (number = numbers.size));
      out[i] = number;
    });
    return out.sort();
  };
}

/** The share of words two texts have in common (0 to 1). */
function similarity(a: Uint32Array, b: Uint32Array): number {
  let common = 0;
  for (let i = 0, j = 0; i < a.length && j < b.length; ) {
    if (a[i] === b[j]) (common++, i++, j++);
    else if (a[i] < b[j]) i++;
    else j++;
  }
  return a.length + b.length ? (2 * common) / (a.length + b.length) : 0;
}
