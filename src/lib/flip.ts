// FLIP animation for reordered lists (notebook cells): measure positions just
// before a move, then slide every element from its old place to its new one.
import { useCallback, useLayoutEffect, useRef, type RefObject } from "react";

const SELECTOR = "[data-flip-id]";
const EASING = "cubic-bezier(0.2, 0.8, 0.2, 1)";

/** An element that was dragged, and where on screen it was let go. */
export interface Dropped {
  id: string;
  top: number;
}

export const reducedMotion = () => window.matchMedia("(prefers-reduced-motion: reduce)").matches;

function measure(container: HTMLElement): Map<string, number> {
  const tops = new Map<string, number>();
  container.querySelectorAll<HTMLElement>(SELECTOR).forEach((el) => tops.set(el.dataset.flipId!, el.getBoundingClientRect().top));
  return tops;
}

/** Tall elements moving away above can push the dropped one out of view: bring it back to about where it was let go. */
function keepInView(container: HTMLElement, { id, top }: Dropped) {
  const el = container.querySelector(`[data-flip-id="${CSS.escape(id)}"]`);
  if (!el) return;
  const view = container.getBoundingClientRect();
  const now = el.getBoundingClientRect().top;
  if (now >= view.top && now <= view.bottom - 60) return;
  container.scrollTop += now - Math.min(Math.max(top, view.top + 12), view.top + view.height * 0.4);
}

/** Returns `capture`: call it right before changing the order. When `orderKey`
 *  changes afterwards, moved elements animate into place. */
export function useFlip(container: RefObject<HTMLElement | null>, orderKey: string): (dropped?: Dropped) => void {
  const before = useRef<{ tops: Map<string, number>; dropped?: Dropped; at: number } | null>(null);
  const capture = useCallback(
    (dropped?: Dropped) => {
      if (container.current) before.current = { tops: measure(container.current), dropped, at: performance.now() };
    },
    [container],
  );

  useLayoutEffect(() => {
    const prev = before.current;
    const el = container.current;
    before.current = null;
    if (!prev || !el || performance.now() - prev.at > 1000) return;
    if (prev.dropped) {
      keepInView(el, prev.dropped);
      prev.tops.set(prev.dropped.id, prev.dropped.top);
    }
    if (reducedMotion()) return;
    el.querySelectorAll<HTMLElement>(SELECTOR).forEach((node) => {
      const old = prev.tops.get(node.dataset.flipId!);
      if (old === undefined) return;
      const dy = old - node.getBoundingClientRect().top;
      if (Math.abs(dy) < 1) return;
      node.animate([{ transform: `translateY(${dy}px)` }, { transform: "translateY(0)" }], { duration: 260, easing: EASING });
    });
  }, [orderKey, container]);

  return capture;
}
