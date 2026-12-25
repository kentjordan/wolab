// Loads a text file for a viewer and reloads it when `version` changes,
// keeping the previous content on screen while the new one loads.
import { useEffect, useState } from "react";
import { errorMessage, ipc } from "../../../lib/ipc";

export interface TextFileState {
  text: string | null;
  error: string | null;
  loading: boolean;
  size: number;
  /** Bumped each time new content arrives (lets views restore state after a reload). */
  generation: number;
}

/** Largest file loaded through the asset protocol when the IPC text limit is exceeded. */
const MAX_FALLBACK_BYTES = 100 * 1024 * 1024;

export function cleanError(err: unknown): string {
  return errorMessage(err).replace(/^BINARY:\s*/, "");
}

/**
 * @param fallbackUrl when given, files over the IPC size limit are streamed from this
 *   asset URL instead (up to 100 MB).
 */
export function useTextFile(path: string, version: number, fallbackUrl?: string): TextFileState {
  const [state, setState] = useState<TextFileState>({ text: null, error: null, loading: true, size: 0, generation: 0 });

  useEffect(() => {
    let cancelled = false;
    setState((s) => ({ ...s, loading: true }));
    const done = (text: string, size: number) => {
      if (!cancelled) setState((s) => ({ text, error: null, loading: false, size, generation: s.generation + 1 }));
    };
    const fail = (err: unknown) => {
      if (!cancelled) setState((s) => ({ ...s, text: null, error: cleanError(err), loading: false }));
    };
    ipc
      .readTextFile(path)
      .then((r) => done(r.content, r.size))
      .catch(async (err) => {
        const msg = errorMessage(err);
        if (!fallbackUrl || !/too large/i.test(msg)) return fail(err);
        try {
          const stat = await ipc.stat(path);
          if (stat.size > MAX_FALLBACK_BYTES) return fail(`${msg}. Files over 100 MB cannot be previewed.`);
          const res = await fetch(fallbackUrl);
          if (!res.ok) throw new Error(`HTTP ${res.status}`);
          done(await res.text(), stat.size);
        } catch (e) {
          fail(e);
        }
      });
    return () => {
      cancelled = true;
    };
  }, [path, version, fallbackUrl]);

  return state;
}
