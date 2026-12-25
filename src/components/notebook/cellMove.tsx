// Moving notebook cells: drag them by their grip, or go a step at a time with
// the toolbar buttons or the arrow keys.
import { createContext, useContext, useMemo, useRef, type KeyboardEvent, type PointerEvent, type RefObject } from "react";
import { startCellDrag } from "../../lib/cellDrag";
import { useFlip } from "../../lib/flip";
import { GripVertical } from "../icons";
import { useSteadyScroll } from "./scrolling";

interface CellMove {
  /** Starts dragging the cell under the pointer. */
  grab(e: PointerEvent): void;
  step(id: string, delta: -1 | 1): void;
}

export const CellMoveContext = createContext<CellMove>({ grab: () => undefined, step: () => undefined });

/** `first`: the first position cells can be moved to; the ones before it stay in place. */
export function useCellMove(
  path: string,
  scroller: RefObject<HTMLElement | null>,
  order: string[],
  moveTo: (id: string, index: number) => void,
  first = 0,
): CellMove {
  const orderKey = order.join();
  const capture = useFlip(scroller, orderKey);
  const letScroll = useSteadyScroll(path, scroller, orderKey);
  const now = useRef({ order, moveTo, first });
  now.current = { order, moveTo, first };
  return useMemo(
    () => ({
      grab(e) {
        const target = e.target as HTMLElement;
        const cell = target.closest<HTMLElement>("[data-cell-id]");
        if (e.button !== 0 || !scroller.current || !cell || target.closest(".nb-run")) return;
        const id = cell.dataset.cellId!;
        if (now.current.order.indexOf(id) < now.current.first) return;
        startCellDrag({
          scroller: scroller.current,
          cell,
          event: e.nativeEvent,
          first: now.current.first,
          onDrop: (index, top) => {
            capture({ id, top });
            letScroll();
            now.current.moveTo(id, index);
          },
        });
      },
      step(id, delta) {
        const from = now.current.order.indexOf(id);
        const to = from + delta;
        if (from < now.current.first || to < now.current.first || to >= now.current.order.length) return;
        capture();
        letScroll();
        now.current.moveTo(id, to);
      },
    }),
    [capture, letScroll, scroller],
  );
}

/** Ids in the order they first appeared. Cells are put in place with CSS `order`, so moving one
 *  never moves its element: that would reload the charts in it and take the focus away. */
export function useStableOrder(ids: string[]): string[] {
  const shown = useRef<string[]>([]);
  const wanted = new Set(ids);
  const known = new Set(shown.current);
  if (known.size !== wanted.size || ids.some((id) => !known.has(id))) {
    const next = shown.current.filter((id) => wanted.has(id));
    ids.forEach((id, i) => {
      if (!known.has(id)) next.splice(i ? next.indexOf(ids[i - 1]) + 1 : 0, 0, id);
    });
    shown.current = next;
  }
  return shown.current;
}

export function CellGrip({ id }: { id: string }) {
  const { grab, step } = useContext(CellMoveContext);
  const onKeyDown = (e: KeyboardEvent) => {
    if (e.key !== "ArrowUp" && e.key !== "ArrowDown") return;
    e.preventDefault();
    step(id, e.key === "ArrowUp" ? -1 : 1);
  };
  return (
    <button className="nb-grip" title="Drag to move this cell" aria-label="Move this cell (drag, or use the arrow keys)" onPointerDown={grab} onKeyDown={onKeyDown}>
      <GripVertical size={14} />
    </button>
  );
}
