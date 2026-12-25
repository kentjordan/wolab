// Scrolling in a notebook: what you look at stays in place while cells above it
// change (WebKit doesn't do that by itself), and jumps to a cell.
import { useEffect, useLayoutEffect, useRef, type RefObject } from "react";
import { reducedMotion } from "../../lib/flip";
import { useStore } from "../../lib/store";
import { notebookNavStore } from "../../state/notebookNav";

/** Parts of a cell that can hold the view: its code, outputs, … */
const PARTS = ".nb-body > :not(.nb-cell-actions), .nb-output > *";

/** Where notebooks were left: a part of a cell and its distance from the upper edge.
 *  Only the last few stay loaded; the others come back at this place. */
const places = new Map<string, { cell: string; part: number; y: number }>();

/** Notebooks that were just loaded again, and what to hold until charts and pictures have
 *  their size (`y`: distance from the upper edge). */
const returning = new WeakMap<HTMLElement, Anchor>();

/** Notebooks that are scrolling to a cell, and until when. */
const travelling = new WeakMap<HTMLElement, number>();

/** Distance from the top of the notebook, regardless of running animations. */
function offsetIn(scroller: HTMLElement, el: HTMLElement) {
  let y = 0;
  for (let n: Element | null = el; n instanceof HTMLElement && n !== scroller; n = n.offsetParent) y += n.offsetTop;
  return y;
}

interface Anchor {
  el: HTMLElement;
  y: number;
}

/** What to hold in place, best first; the others are for when it disappears. */
function findAnchors(scroller: HTMLElement): Anchor[] {
  const top = scroller.scrollTop;
  const bottom = top + scroller.clientHeight;
  // At the very top, whatever is added there should be seen.
  if (top < 4) return [];
  const cells: Anchor[] = [];
  const parts: Anchor[] = [];
  const inView = ({ el, y }: Anchor) => y < bottom && y + el.offsetHeight > top;
  for (const el of scroller.querySelectorAll<HTMLElement>(".nb-cell")) {
    const cell = { el, y: offsetIn(scroller, el) };
    if (!inView(cell)) continue;
    cells.push(cell);
    for (const part of partsOf(el)) parts.push({ el: part, y: offsetIn(scroller, part) });
  }
  const byPosition = (a: Anchor, b: Anchor) => a.y - b.y;
  const visible = parts.filter(inView).sort(byPosition);
  const middle = (top + bottom) / 2;
  const cut = visible.filter((p) => p.y < top).reverse();
  return [
    // Lines added while typing go below the ones that are there.
    ...cut.filter((p) => p.el.contains(document.activeElement)),
    ...visible.filter((p) => p.y >= top && p.y < middle),
    ...cut,
    ...visible.filter((p) => p.y >= middle),
    ...cells.sort(byPosition),
  ];
}

const cellIn = (scroller: HTMLElement, id: string) => scroller.querySelector<HTMLElement>(`[data-cell-id="${CSS.escape(id)}"]`);
const partsOf = (cell: HTMLElement) => [...cell.querySelectorAll<HTMLElement>(PARTS)];

/** Keeps the notebook steady. Returns a function to call right before the user moves a cell: that may shift the view. */
export function useSteadyScroll(path: string, scrollerRef: RefObject<HTMLElement | null>, orderKey: string): () => void {
  const anchors = useRef<Anchor[]>([]);
  const moving = useRef(false);
  const placed = useRef(false);
  const hold = useRef(() => undefined as void);
  const settle = useRef(() => {
    if (returning.delete(scrollerRef.current!)) hold.current();
  });

  useLayoutEffect(() => {
    const scroller = scrollerRef.current;
    if (!scroller) return;
    let frame = 0;
    const adjust = () => {
      if (!scroller.clientHeight) return; // hidden
      const anchor = anchors.current.find((a) => a.el.isConnected);
      if (anchor && !moving.current && performance.now() > (travelling.get(scroller) ?? 0)) {
        const shift = offsetIn(scroller, anchor.el) - anchor.y;
        if (shift) scroller.scrollTop += shift;
      }
      const place = returning.get(scroller);
      if (place) {
        // Not necessarily there yet: the notebook may still be too short.
        anchors.current = [{ el: place.el, y: scroller.scrollTop + place.y }];
        return;
      }
      anchors.current = findAnchors(scroller);
      if (!placed.current) return;
      const [seen] = anchors.current;
      const cell = seen?.el.closest<HTMLElement>("[data-cell-id]");
      if (cell) places.set(path, { cell: cell.dataset.cellId!, part: partsOf(cell).indexOf(seen.el), y: seen.y - scroller.scrollTop });
      else places.delete(path);
    };
    hold.current = () => {
      adjust();
      moving.current = false;
    };
    // This can come before the observer hears of a change, so it must not only look for other anchors.
    const adjustSoon = () => {
      frame ||= requestAnimationFrame(() => {
        frame = 0;
        adjust();
      });
    };
    const observer = new ResizeObserver(() => hold.current());
    observer.observe(scroller.firstElementChild!);
    const listeners = new AbortController();
    const options = { passive: true, signal: listeners.signal };
    for (const type of ["scroll", "focusin"]) scroller.addEventListener(type, adjustSoon, options);
    for (const type of ["wheel", "pointerdown", "keydown"]) scroller.addEventListener(type, () => settle.current(), options);
    return () => {
      cancelAnimationFrame(frame);
      observer.disconnect();
      listeners.abort();
    };
  }, [path, scrollerRef]);

  useLayoutEffect(() => {
    const scroller = scrollerRef.current;
    if (scroller && orderKey && !placed.current) {
      placed.current = true;
      const place = places.get(path);
      const cell = place && cellIn(scroller, place.cell);
      if (cell) {
        const el = partsOf(cell)[place.part] ?? cell;
        returning.set(scroller, { el, y: place.y });
        anchors.current = [{ el, y: scroller.scrollTop + place.y }];
        window.setTimeout(settle.current, 1500);
      }
    }
    // Moved cells don't change the size of the notebook, so nothing else notices them.
    hold.current();
  }, [path, scrollerRef, orderKey]);

  return useRef(() => {
    moving.current = true;
  }).current;
}

/** Moves the keyboard to a cell: into its editor, or to the line or text shown instead of it. */
export function enterCell(scroller: HTMLElement | null, id: string) {
  const cell = scroller && cellIn(scroller, id);
  if (!cell) return;
  cell.querySelector<HTMLElement>(".nb-code:not(.collapsed) :is(.inputarea, .native-edit-context), .nb-fold, .jnb-markdown")?.focus({ preventScroll: true });
  cell.scrollIntoView({ block: "nearest" });
}

function travelTo(scroller: HTMLElement, cell: HTMLElement, top: number) {
  returning.delete(scroller);
  travelling.set(scroller, performance.now() + 700);
  scroller.scrollTo({ top, behavior: reducedMotion() ? "auto" : "smooth" });
  cell.classList.add("nav-flash");
  window.setTimeout(() => cell.classList.remove("nav-flash"), 1400);
}

/** The change each notebook last went to. */
const visited = new WeakMap<HTMLElement, HTMLElement>();

/** Goes to the next changed cell or the one before, starting from the last one or, once
 *  that is out of sight, from what is in view. */
export function goToChange(scroller: HTMLElement, step: 1 | -1) {
  const { scrollTop: top, clientHeight: height } = scroller;
  const cells = [...scroller.querySelectorAll<HTMLElement>(".nb-cell.agent-changed, .nb-cell.deleted")]
    .map((el) => ({ el, y: offsetIn(scroller, el) }))
    .sort((a, b) => a.y - b.y);
  if (!cells.length) return;
  const last = cells.findIndex(({ el, y }) => el === visited.get(scroller) && y < top + height && y + el.offsetHeight > top);
  const above = cells.filter(({ y }) => (step > 0 ? y <= top : y < top)).length;
  const at = last >= 0 ? last + step : step > 0 ? above : above - 1;
  const cell = cells[(at + cells.length) % cells.length];
  visited.set(scroller, cell.el);
  // In a long cell, to the lines that were changed.
  const lines = [...cell.el.querySelectorAll(".cell-diff-added, .cell-diff-removed")].map((el) => el.getBoundingClientRect().top - scroller.getBoundingClientRect().top + top);
  const change = Math.min(...lines);
  travelTo(scroller, cell.el, change - cell.y < height * 0.6 || !lines.length ? cell.y - 16 : change - height * 0.3);
}

/** Goes to the cell asked for elsewhere, e.g. in a chart window or an error. `count`: number of cells loaded. */
export function useCellNavigation(path: string, scrollerRef: RefObject<HTMLElement | null>, count: number, onShow: (id: string) => void) {
  const request = useStore(notebookNavStore, (s) => s.request);
  useEffect(() => {
    const scroller = scrollerRef.current;
    if (!scroller || request?.path !== path) return;
    const el = cellIn(scroller, request.cellId);
    if (!el) return; // not loaded yet
    notebookNavStore.set({ request: null });
    travelTo(scroller, el, offsetIn(scroller, el) - Math.max(16, (scroller.clientHeight - el.offsetHeight) / 2));
    onShow(request.cellId);
  }, [request, path, scrollerRef, count, onShow]);
}
