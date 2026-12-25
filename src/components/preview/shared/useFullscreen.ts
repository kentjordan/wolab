// Fullscreen for a viewer root: native element fullscreen when the webview
// allows it, otherwise a fixed full-window overlay (Esc exits either way).
import { useCallback, useEffect, useRef, useState, type RefObject } from "react";

type FsMode = "none" | "native" | "overlay";

interface WebkitDocument extends Document {
  webkitFullscreenElement?: Element | null;
  webkitFullscreenEnabled?: boolean;
  webkitExitFullscreen?: () => void;
}

interface WebkitElement extends HTMLElement {
  webkitRequestFullscreen?: () => void;
}

function nativeElement(): Element | null {
  const doc = document as WebkitDocument;
  return doc.fullscreenElement ?? doc.webkitFullscreenElement ?? null;
}

function nativeEnabled(): boolean {
  const doc = document as WebkitDocument;
  return !!(doc.fullscreenEnabled || doc.webkitFullscreenEnabled);
}

async function requestNative(el: HTMLElement): Promise<boolean> {
  if (!nativeEnabled()) return false;
  const wk = el as WebkitElement;
  try {
    if (typeof el.requestFullscreen === "function") {
      await el.requestFullscreen();
    } else if (typeof wk.webkitRequestFullscreen === "function") {
      wk.webkitRequestFullscreen();
    } else {
      return false;
    }
  } catch {
    return false;
  }
  // Some webviews resolve without actually entering fullscreen.
  await new Promise((r) => window.setTimeout(r, 60));
  return nativeElement() === el;
}

function exitNative() {
  const doc = document as WebkitDocument;
  try {
    if (typeof doc.exitFullscreen === "function") void doc.exitFullscreen().catch(() => undefined);
    else doc.webkitExitFullscreen?.();
  } catch {
    /* ignore */
  }
}

export interface Fullscreen<T extends HTMLElement> {
  ref: RefObject<T | null>;
  isFullscreen: boolean;
  /** Class to add to the root element (enables the overlay fallback). */
  className: string;
  enter: () => void;
  exit: () => void;
  toggle: () => void;
}

export function useFullscreen<T extends HTMLElement = HTMLDivElement>(): Fullscreen<T> {
  const ref = useRef<T>(null);
  const [mode, setMode] = useState<FsMode>("none");
  const modeRef = useRef<FsMode>("none");
  modeRef.current = mode;

  useEffect(() => {
    const onChange = () => {
      if (modeRef.current === "native" && nativeElement() !== ref.current) setMode("none");
    };
    document.addEventListener("fullscreenchange", onChange);
    document.addEventListener("webkitfullscreenchange", onChange);
    return () => {
      document.removeEventListener("fullscreenchange", onChange);
      document.removeEventListener("webkitfullscreenchange", onChange);
    };
  }, []);

  useEffect(() => {
    if (mode !== "overlay") return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape" || e.defaultPrevented) return;
      e.preventDefault();
      e.stopPropagation();
      setMode("none");
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [mode]);

  // Leave fullscreen when the viewer unmounts.
  useEffect(
    () => () => {
      if (modeRef.current === "native" && nativeElement() === ref.current) exitNative();
    },
    [],
  );

  const enter = useCallback(() => {
    const el = ref.current;
    if (!el || modeRef.current !== "none") return;
    void requestNative(el).then((ok) => setMode(ok ? "native" : "overlay"));
  }, []);

  const exit = useCallback(() => {
    if (modeRef.current === "native") exitNative();
    setMode("none");
  }, []);

  const toggle = useCallback(() => {
    if (modeRef.current === "none") enter();
    else exit();
  }, [enter, exit]);

  return {
    ref,
    isFullscreen: mode !== "none",
    className: mode === "overlay" ? "pv-fs-overlay" : mode === "native" ? "pv-fs-native" : "",
    enter,
    exit,
    toggle,
  };
}
