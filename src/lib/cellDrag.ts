// Dragging a notebook cell: a copy of its code follows the pointer and a line
// shows where the cell will land. Works on the page itself, so the notebook
// doesn't render while the pointer moves.

/** Distance before a press becomes a drag. */
const THRESHOLD = 4;
/** The notebook scrolls while the pointer is this close to its top or bottom edge. */
const EDGE = 64;
const SPEED = 18;

export interface CellDrag {
  scroller: HTMLElement;
  cell: HTMLElement;
  event: PointerEvent;
  /** First position a cell can be moved to. */
  first: number;
  /** The new position of the cell, and where on screen it was let go. */
  onDrop(index: number, top: number): void;
}

/** The notebook's cells from top to bottom. */
function cellsOf(scroller: HTMLElement) {
  return [...scroller.querySelectorAll<HTMLElement>("[data-cell-id]")]
    .map((el) => ({ el, rect: el.getBoundingClientRect() }))
    .sort((a, b) => a.rect.top - b.rect.top);
}

function makeGhost(cell: HTMLElement) {
  const source = cell.querySelector<HTMLElement>(".nb-code, .jnb-markdown") ?? cell;
  const rect = source.getBoundingClientRect();
  const ghost = document.createElement("div");
  ghost.className = "nb-ghost";
  ghost.style.left = `${rect.left}px`;
  ghost.style.width = `${rect.width}px`;
  ghost.append(source.cloneNode(true));
  document.body.append(ghost);
  ghost.classList.toggle("cut", ghost.scrollHeight > ghost.clientHeight + 1);
  return { ghost, home: rect.top };
}

export function startCellDrag({ scroller, cell, event, first, onDrop }: CellDrag) {
  let y = event.clientY;
  let frame = 0;
  let drag: { ghost: HTMLElement; line: HTMLElement; hold: number; slot: number } | null = null;

  const begin = () => {
    const { ghost, home } = makeGhost(cell);
    const line = document.createElement("div");
    line.className = "nb-drop-line";
    scroller.append(line);
    drag = { ghost, line, hold: Math.min(Math.max(event.clientY - home, 10), ghost.offsetHeight - 10), slot: -1 };
    cell.dataset.dragging = "";
    document.body.classList.add("dragging-window");
    frame = requestAnimationFrame(scroll);
  };

  const update = () => {
    if (!drag) return;
    if (!cell.isConnected) return end(false);
    drag.ghost.style.top = `${y - drag.hold}px`;
    const cells = cellsOf(scroller);
    const from = cells.findIndex((c) => c.el === cell);
    const slot = Math.max(first, cells.filter(({ rect }) => rect.top + rect.height / 2 < y).length);
    // On either side of itself the cell stays where it is.
    drag.slot = slot === from || slot === from + 1 ? -1 : slot;
    drag.line.classList.toggle("on", drag.slot >= 0);
    if (drag.slot < 0) return;
    const above = cells[slot - 1]?.rect.bottom ?? cells[slot].rect.top - 16;
    const below = cells[slot]?.rect.top ?? above + 16;
    const view = scroller.getBoundingClientRect();
    const { left, width } = cells[from].rect;
    drag.line.style.left = `${left - view.left}px`;
    drag.line.style.width = `${width}px`;
    drag.line.style.top = `${(above + below) / 2 - view.top + scroller.scrollTop}px`;
  };

  const scroll = () => {
    frame = requestAnimationFrame(scroll);
    const view = scroller.getBoundingClientRect();
    const past = Math.min(0, y - view.top - EDGE) + Math.max(0, y - view.bottom + EDGE);
    if (!past) return;
    const before = scroller.scrollTop;
    scroller.scrollTop += Math.max(-1, Math.min(1, past / EDGE)) * SPEED;
    if (scroller.scrollTop !== before) update();
  };

  const move = (e: PointerEvent) => {
    y = e.clientY;
    if (!drag && Math.hypot(e.clientX - event.clientX, y - event.clientY) >= THRESHOLD) begin();
    update();
  };

  const end = (drop: boolean) => {
    window.removeEventListener("pointermove", move);
    window.removeEventListener("pointerup", up);
    window.removeEventListener("pointercancel", cancel);
    window.removeEventListener("blur", cancel);
    window.removeEventListener("keydown", key, true);
    cancelAnimationFrame(frame);
    if (!drag) return;
    const { ghost, line, slot } = drag;
    drag = null;
    document.body.classList.remove("dragging-window");
    delete cell.dataset.dragging;
    line.remove();
    const top = ghost.getBoundingClientRect().top;
    if (drop && slot >= 0) {
      ghost.remove();
      const from = cellsOf(scroller).findIndex((c) => c.el === cell);
      onDrop(slot > from ? slot - 1 : slot, top);
      return;
    }
    // Not moved: the copy goes back to its cell.
    const back = cell.getBoundingClientRect().top - top;
    const flight = ghost.animate([{ transform: "none" }, { transform: `translateY(${back}px)`, opacity: 0 }], { duration: 160, easing: "ease-out" });
    flight.onfinish = () => ghost.remove();
  };
  const up = () => end(true);
  const cancel = () => end(false);
  const key = (e: KeyboardEvent) => {
    if (e.key !== "Escape" || !drag) return;
    e.preventDefault();
    e.stopPropagation();
    end(false);
  };

  window.addEventListener("pointermove", move);
  window.addEventListener("pointerup", up);
  window.addEventListener("pointercancel", cancel);
  window.addEventListener("blur", cancel);
  window.addEventListener("keydown", key, true);
}
