// What a viewer should still know when its tab comes back: only the tab in
// front has a viewer, so sorting, filters, zoom, position, … would be lost.
import { useState, type RefObject } from "react";
import { editorStore } from "../../../state/editor";

const kept = new Map<string, object>();

// A file that is closed and opened again starts afresh.
editorStore.subscribe(() => {
  if (!kept.size) return;
  const open = new Set(editorStore.get().tabs.map((t) => t.path));
  for (const path of kept.keys()) if (!open.has(path)) kept.delete(path);
});

/** An object for a viewer to write to, the same one as long as the file is open. */
export function useKept<T extends object>(path: string, make: () => T): T {
  const [value] = useState(() => {
    const value = (kept.get(path) as T | undefined) ?? make();
    kept.set(path, value);
    return value;
  });
  return value;
}

type Named = Record<string, unknown>;

/** `useState` for one such thing. */
export function useKeptState<T>(path: string, name: string, initial: T) {
  const values = useKept<Named>(path, () => ({}));
  const state = useState<T>(name in values ? (values[name] as T) : initial);
  values[name] = state[0];
  return state;
}

/** `useRef` for one such thing. */
export function useKeptRef<T>(path: string, name: string, initial: T): RefObject<T> {
  const values = useKept<Named>(path, () => ({}));
  return (values[name] ??= { current: initial }) as RefObject<T>;
}
