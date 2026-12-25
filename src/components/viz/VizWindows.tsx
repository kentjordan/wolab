// Workspace windows for visualizations, plus a dock to switch between them.
import { useEffect, useRef, type PointerEvent as ReactPointerEvent } from "react";
import { basename } from "../../lib/paths";
import { useStore } from "../../lib/store";
import {
  closeViz,
  cycleViz,
  focusViz,
  saveVizArtifact,
  setVizMode,
  setVizRect,
  toggleVizLive,
  vizStore,
  type VizRect,
  type VizWindow,
} from "../../state/viz";
import { revealNotebookCell } from "../../state/notebookNav";
import { AppWindow, Copy, Maximize, Minus, NotebookPen, Save, Square, X } from "../icons";
import { VizFrame } from "./VizFrame";

const MIN_W = 320;
const MIN_H = 220;
type Edge = "n" | "s" | "e" | "w" | "ne" | "nw" | "se" | "sw";
const EDGES: Edge[] = ["n", "s", "e", "w", "ne", "nw", "se", "sw"];

function clamp(r: VizRect): VizRect {
  const w = Math.max(MIN_W, Math.min(r.w, window.innerWidth - 20));
  const h = Math.max(MIN_H, Math.min(r.h, window.innerHeight - 80));
  return { w, h, x: Math.min(Math.max(r.x, 120 - w), window.innerWidth - 120), y: Math.min(Math.max(r.y, 38), window.innerHeight - 60) };
}

export function VizWindows() {
  const windows = useStore(vizStore, (s) => s.windows);
  const focused = useStore(vizStore, (s) => s.focused);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.altKey && e.key === "`") {
        e.preventDefault();
        cycleViz(e.shiftKey ? -1 : 1);
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);

  return windows.map((w) => (w.mode === "minimized" ? null : <VizWindowView key={w.id} win={w} focused={w.id === focused} />));
}

/** The open chart windows, in a row above the status bar. */
export function VizDock() {
  const windows = useStore(vizStore, (s) => s.windows);
  const focused = useStore(vizStore, (s) => s.focused);
  if (!windows.length) return null;
  return (
    <div className="viz-dock">
      <span className="viz-dock-label">
        <AppWindow size={12} /> Visualizations
      </span>
      {windows.map((w) => (
        <button
          key={w.id}
          className={`viz-dock-item${w.id === focused && w.mode !== "minimized" ? " on" : ""}${w.mode === "minimized" ? " min" : ""}`}
          onClick={() => (w.mode === "minimized" ? setVizMode(w.id, "normal") : focusViz(w.id))}
          title={w.source ? `${w.title} — ${basename(w.source.path)}` : w.title}
        >
          {w.live && w.source && <span className="live-dot" />}
          <span>{w.title}</span>
          <span
            className="viz-dock-close"
            onClick={(e) => {
              e.stopPropagation();
              closeViz(w.id);
            }}
          >
            <X size={11} />
          </span>
        </button>
      ))}
    </div>
  );
}

function VizWindowView({ win, focused }: { win: VizWindow; focused: boolean }) {
  const ref = useRef<HTMLDivElement>(null);
  const r = clamp(win.rect);
  const maximized = win.mode === "maximized";

  const track = (e: ReactPointerEvent, apply: (dx: number, dy: number, s: VizRect) => VizRect) => {
    e.preventDefault();
    const start = { ...r };
    const sx = e.clientX;
    const sy = e.clientY;
    document.body.classList.add("dragging-window");
    const move = (ev: PointerEvent) => setVizRect(win.id, clamp(apply(ev.clientX - sx, ev.clientY - sy, start)));
    const up = () => {
      document.body.classList.remove("dragging-window");
      window.removeEventListener("pointermove", move);
      window.removeEventListener("pointerup", up);
    };
    window.addEventListener("pointermove", move);
    window.addEventListener("pointerup", up);
  };

  const onHeaderDown = (e: ReactPointerEvent) => {
    focusViz(win.id);
    if (maximized || e.button !== 0 || (e.target as HTMLElement).closest("button")) return;
    track(e, (dx, dy, s) => ({ ...s, x: s.x + dx, y: s.y + dy }));
  };

  const resize = (edge: Edge) => (e: ReactPointerEvent) => {
    e.stopPropagation();
    focusViz(win.id);
    track(e, (dx, dy, s) => {
      let { x, y, w, h } = s;
      if (edge.includes("e")) w = s.w + dx;
      if (edge.includes("s")) h = s.h + dy;
      if (edge.includes("w")) {
        w = Math.max(MIN_W, s.w - dx);
        x = s.x + (s.w - w);
      }
      if (edge.includes("n")) {
        h = Math.max(MIN_H, s.h - dy);
        y = s.y + (s.h - h);
      }
      return { x, y, w, h };
    });
  };

  const fullscreen = () => {
    const el = ref.current as (HTMLDivElement & { webkitRequestFullscreen?: () => void }) | null;
    if (!el) return;
    if (document.fullscreenElement) void document.exitFullscreen();
    else if (el.requestFullscreen) el.requestFullscreen().catch(() => setVizMode(win.id, "maximized"));
    else if (el.webkitRequestFullscreen) el.webkitRequestFullscreen();
    else setVizMode(win.id, "maximized");
  };

  return (
    <div
      ref={ref}
      className={`viz-window${focused ? " focused" : ""}${maximized ? " maximized" : ""}`}
      style={maximized ? { zIndex: 40 + win.z } : { left: r.x, top: r.y, width: r.w, height: r.h, zIndex: 40 + win.z }}
      onPointerDown={() => !focused && focusViz(win.id)}
    >
      <div className="viz-window-head" onPointerDown={onHeaderDown} onDoubleClick={() => setVizMode(win.id, maximized ? "normal" : "maximized")}>
        <span className="viz-window-title">{win.title}</span>
        {win.source && (
          <button className={`viz-live${win.live ? " on" : ""}`} onClick={() => toggleVizLive(win.id)} title={win.live ? "Live: updates when the cell re-runs (click to pause)" : "Paused (click to follow the cell again)"}>
            <span className="live-dot" /> {win.live ? "Live" : "Paused"}
          </button>
        )}
        <div className="viz-window-actions">
          {win.source && (
            <button className="icon-btn small" title={`Go to the cell in ${basename(win.source.path)}`} onClick={() => void revealNotebookCell(win.source!.path, win.source!.cellId)}>
              <NotebookPen size={13} />
            </button>
          )}
          <button className="icon-btn small" title={win.artifactPath ? "Save artifact" : "Save as artifact (.ade/visualizations)"} onClick={() => void saveVizArtifact(win.id)}>
            <Save size={13} />
          </button>
          <button className="icon-btn small" title="Fullscreen" onClick={fullscreen}>
            <Maximize size={13} />
          </button>
          <button className="icon-btn small" title="Minimize" onClick={() => setVizMode(win.id, "minimized")}>
            <Minus size={13} />
          </button>
          <button className="icon-btn small" title={maximized ? "Restore" : "Maximize"} onClick={() => setVizMode(win.id, maximized ? "normal" : "maximized")}>
            {maximized ? <Copy size={12} /> : <Square size={11} />}
          </button>
          <button className="icon-btn small" title="Close" onClick={() => closeViz(win.id)}>
            <X size={14} />
          </button>
        </div>
      </div>
      <div className="viz-window-body">
        <VizFrame spec={win.spec} fill />
      </div>
      {!maximized && EDGES.map((edge) => <div key={edge} className={`resize-handle ${edge}`} onPointerDown={resize(edge)} />)}
    </div>
  );
}
