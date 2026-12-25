// Zoomable, pannable, rotatable image stage with its toolbar. Shared by the
// raster image and SVG viewers. The image is laid out at its display size
// (not scaled with a transform) so the browser resamples from the source at
// full quality — vector images stay crisp at any zoom.
import { useCallback, useEffect, useLayoutEffect, useRef, useState, type KeyboardEvent, type PointerEvent, type ReactNode } from "react";
import { Grid2x2, LoaderCircle, Maximize, Minimize, Moon, RotateCw, Scan, Sun, ZoomIn, ZoomOut } from "lucide-react";
import { PreviewToolbar, ToolbarButton, ToolbarSeparator } from "../PreviewToolbar";
import { useFullscreen } from "../shared/useFullscreen";
import { useKeptState } from "../shared/useKept";
import { ErrorState } from "../shared/ViewerStates";
import { clamp, isTypingTarget } from "../shared/util";
import "../shared/shared.css";
import "./images.css";

const MIN_SCALE = 0.01;
const MAX_SCALE = 64;
const PAD = 24;
const STEP = 1.25;

export interface ImageStageProps {
  src: string | null;
  alt: string;
  /** Toolbar info (dimensions, format, size…). */
  info?: (natural: { w: number; h: number } | null) => ReactNode;
  /** Vector content: never pixelate when zoomed in. */
  vector?: boolean;
  /** Called with the decoded natural size. */
  onLoad?: (w: number, h: number) => void;
  /** Message for decode failures. */
  errorTitle?: string;
  errorDetail?: ReactNode;
  path: string;
  /** Extra toolbar controls (placed before the zoom controls). */
  extraTools?: ReactNode;
}

interface GestureLikeEvent extends Event {
  scale: number;
  clientX: number;
  clientY: number;
}

export function ImageStage({ src, alt, info, vector, onLoad, errorTitle, errorDetail, path, extraTools }: ImageStageProps) {
  const fs = useFullscreen<HTMLDivElement>();
  const viewportRef = useRef<HTMLDivElement>(null);
  const [natural, setNatural] = useState<{ w: number; h: number } | null>(null);
  const [failed, setFailed] = useState(false);
  const [loading, setLoading] = useState(true);
  const [vp, setVp] = useState({ w: 0, h: 0 });
  const [fit, setFit] = useKeptState(path, "fit", true);
  const [manualScale, setManualScale] = useKeptState(path, "scale", 1);
  const [rotation, setRotation] = useKeptState(path, "rotation", 0); // quarter turns
  const [pan, setPan] = useKeptState(path, "pan", { x: 0, y: 0 });
  const [dragging, setDragging] = useState(false);
  const [hint, setHint] = useState(false);
  const [bg, setBg] = useKeptState<"checker" | "light" | "dark">(path, "background", "checker");

  // Briefly show the gesture hint once the first image is on screen.
  const hasImage = natural !== null;
  useEffect(() => {
    if (!hasImage) return;
    setHint(true);
    const t = window.setTimeout(() => setHint(false), 3500);
    return () => window.clearTimeout(t);
  }, [hasImage]);

  // Reset decode state when the source changes (file changed on disk).
  useEffect(() => {
    setFailed(false);
    setLoading(true);
  }, [src]);

  useLayoutEffect(() => {
    const el = viewportRef.current;
    if (!el) return;
    const ro = new ResizeObserver(() => setVp({ w: el.clientWidth, h: el.clientHeight }));
    ro.observe(el);
    setVp({ w: el.clientWidth, h: el.clientHeight });
    return () => ro.disconnect();
  }, []);

  const rotated = rotation % 2 === 1;
  const rw = natural ? (rotated ? natural.h : natural.w) : 0;
  const rh = natural ? (rotated ? natural.w : natural.h) : 0;
  // Raster images are only shrunk to fit; vectors also scale up (they stay crisp).
  const fitMax = vector ? MAX_SCALE : 1;
  const fitScale = natural && vp.w > 0 && vp.h > 0 ? Math.min(fitMax, (vp.w - PAD * 2) / rw, (vp.h - PAD * 2) / rh) : 1;
  const scale = fit ? Math.max(MIN_SCALE, fitScale) : manualScale;

  const clampPan = useCallback(
    (p: { x: number; y: number }, s: number) => {
      const maxX = Math.max(0, (rw * s - vp.w) / 2 + PAD);
      const maxY = Math.max(0, (rh * s - vp.h) / 2 + PAD);
      return { x: clamp(p.x, -maxX, maxX), y: clamp(p.y, -maxY, maxY) };
    },
    [rw, rh, vp.w, vp.h],
  );

  // Keep the pan valid when the viewport or zoom changes.
  useEffect(() => {
    if (!hasImage) return;
    setPan((p) => {
      const c = clampPan(p, scale);
      return c.x === p.x && c.y === p.y ? p : c;
    });
  }, [clampPan, scale, hasImage, setPan]);

  const stateRef = useRef({ scale, pan });
  stateRef.current = { scale, pan };

  const zoomTo = useCallback(
    (next: number, clientX?: number, clientY?: number) => {
      const el = viewportRef.current;
      const { scale: s, pan: p } = stateRef.current;
      const ns = clamp(next, MIN_SCALE, MAX_SCALE);
      let px = 0;
      let py = 0;
      if (el && clientX !== undefined && clientY !== undefined) {
        const r = el.getBoundingClientRect();
        px = clientX - r.left - r.width / 2;
        py = clientY - r.top - r.height / 2;
      }
      const k = ns / s;
      setFit(false);
      setManualScale(ns);
      setPan(clampPan({ x: px - (px - p.x) * k, y: py - (py - p.y) * k }, ns));
    },
    [clampPan],
  );

  const zoomIn = () => zoomTo(stateRef.current.scale * STEP);
  const zoomOut = () => zoomTo(stateRef.current.scale / STEP);
  const fitToScreen = () => {
    setFit(true);
    setPan({ x: 0, y: 0 });
  };
  const actualSize = (clientX?: number, clientY?: number) => zoomTo(1, clientX, clientY);
  const rotate = () => {
    setRotation((r) => (r + 1) % 4);
    setPan({ x: 0, y: 0 });
  };

  // Wheel: ctrl/⌘ (and trackpad pinch) zooms at the cursor; otherwise pans.
  useEffect(() => {
    const el = viewportRef.current;
    if (!el) return;
    const onWheel = (e: WheelEvent) => {
      e.preventDefault();
      const unit = e.deltaMode === 1 ? 16 : e.deltaMode === 2 ? 400 : 1;
      if (e.ctrlKey || e.metaKey) {
        const d = clamp(e.deltaY * unit, -60, 60);
        zoomTo(stateRef.current.scale * Math.exp(-d * 0.01), e.clientX, e.clientY);
      } else {
        const { pan: p, scale: s } = stateRef.current;
        setPan(clampPan({ x: p.x - e.deltaX * unit, y: p.y - e.deltaY * unit }, s));
      }
    };
    // Safari/WebKit trackpad pinch.
    let startScale = 1;
    const onGestureStart = (e: Event) => {
      e.preventDefault();
      startScale = stateRef.current.scale;
    };
    const onGestureChange = (e: Event) => {
      e.preventDefault();
      const g = e as GestureLikeEvent;
      zoomTo(startScale * g.scale, g.clientX, g.clientY);
    };
    const prevent = (e: Event) => e.preventDefault();
    el.addEventListener("wheel", onWheel, { passive: false });
    el.addEventListener("gesturestart", onGestureStart);
    el.addEventListener("gesturechange", onGestureChange);
    el.addEventListener("gestureend", prevent);
    return () => {
      el.removeEventListener("wheel", onWheel);
      el.removeEventListener("gesturestart", onGestureStart);
      el.removeEventListener("gesturechange", onGestureChange);
      el.removeEventListener("gestureend", prevent);
    };
  }, [zoomTo, clampPan]);

  const drag = useRef<{ id: number; x: number; y: number; px: number; py: number } | null>(null);
  const onPointerDown = (e: PointerEvent<HTMLDivElement>) => {
    if (e.button !== 0) return;
    viewportRef.current?.focus();
    drag.current = { id: e.pointerId, x: e.clientX, y: e.clientY, px: pan.x, py: pan.y };
    e.currentTarget.setPointerCapture(e.pointerId);
    setDragging(true);
  };
  const onPointerMove = (e: PointerEvent<HTMLDivElement>) => {
    const d = drag.current;
    if (!d || d.id !== e.pointerId) return;
    setPan(clampPan({ x: d.px + e.clientX - d.x, y: d.py + e.clientY - d.y }, scale));
  };
  const endDrag = (e: PointerEvent<HTMLDivElement>) => {
    if (drag.current?.id === e.pointerId) {
      drag.current = null;
      setDragging(false);
    }
  };

  const onKeyDown = (e: KeyboardEvent) => {
    if (isTypingTarget(e.target) || e.altKey) return;
    const mod = e.metaKey || e.ctrlKey;
    const k = e.key;
    if (k === "+" || k === "=") zoomIn();
    else if (k === "-" || k === "_") zoomOut();
    else if (k === "0") fitToScreen();
    else if (k === "1" && !mod) actualSize();
    else if ((k === "r" || k === "R") && !mod) rotate();
    else if ((k === "f" || k === "F") && !mod) fs.toggle();
    else if ((k === "b" || k === "B") && !mod) setBg((b) => (b === "checker" ? "light" : b === "light" ? "dark" : "checker"));
    else if (k.startsWith("Arrow") && !mod) {
      const step = e.shiftKey ? 200 : 60;
      const dx = k === "ArrowLeft" ? step : k === "ArrowRight" ? -step : 0;
      const dy = k === "ArrowUp" ? step : k === "ArrowDown" ? -step : 0;
      setPan((p) => clampPan({ x: p.x + dx, y: p.y + dy }, scale));
    } else return;
    e.preventDefault();
  };

  const dispW = natural ? natural.w * scale : 0;
  const dispH = natural ? natural.h * scale : 0;
  const pannable = natural ? rw * scale > vp.w || rh * scale > vp.h : false;
  const pct = `${Math.round(scale * 1000) / 10}%`;

  return (
    <div ref={fs.ref} className={`pv-root ${fs.className}`}>
      <PreviewToolbar info={info?.(natural)}>
        {extraTools}
        <ToolbarButton title="Zoom out (−)" onClick={zoomOut} disabled={!natural || scale <= MIN_SCALE}>
          <ZoomOut size={14} />
        </ToolbarButton>
        <button className="pv-text-btn pv-zoom-label" title="Actual size (1)" onClick={() => actualSize()} disabled={!natural}>
          {pct}
        </button>
        <ToolbarButton title="Zoom in (+)" onClick={zoomIn} disabled={!natural || scale >= MAX_SCALE}>
          <ZoomIn size={14} />
        </ToolbarButton>
        <ToolbarSeparator />
        <ToolbarButton title="Fit to window (0)" onClick={fitToScreen} active={fit} disabled={!natural}>
          <Scan size={14} />
        </ToolbarButton>
        <button className={`pv-text-btn${!fit && Math.abs(scale - 1) < 1e-6 ? " on" : ""}`} title="Actual size, 100% (1)" onClick={() => actualSize()} disabled={!natural}>
          1:1
        </button>
        <ToolbarButton title="Rotate 90° (R)" onClick={rotate} disabled={!natural}>
          <RotateCw size={14} />
        </ToolbarButton>
        <ToolbarButton
          title={bg === "checker" ? "Background: transparency grid (B)" : bg === "light" ? "Background: white (B)" : "Background: black (B)"}
          onClick={() => setBg((b) => (b === "checker" ? "light" : b === "light" ? "dark" : "checker"))}
        >
          {bg === "checker" ? <Grid2x2 size={14} /> : bg === "light" ? <Sun size={14} /> : <Moon size={14} />}
        </ToolbarButton>
        <ToolbarSeparator />
        <ToolbarButton title={fs.isFullscreen ? "Exit fullscreen (Esc)" : "Fullscreen (F)"} onClick={fs.toggle} active={fs.isFullscreen}>
          {fs.isFullscreen ? <Minimize size={14} /> : <Maximize size={14} />}
        </ToolbarButton>
      </PreviewToolbar>
      <div className="pv-body">
        <div
          ref={viewportRef}
          className={`iv-viewport${pannable ? " pannable" : ""}${dragging ? " dragging" : ""}`}
          tabIndex={0}
          role="img"
          aria-label={alt}
          onKeyDown={onKeyDown}
          onPointerDown={onPointerDown}
          onPointerMove={onPointerMove}
          onPointerUp={endDrag}
          onPointerCancel={endDrag}
          onDoubleClick={(e) => {
            if (fit || Math.abs(scale - 1) > 1e-6) actualSize(e.clientX, e.clientY);
            else fitToScreen();
          }}
        >
          {src && (
            <div
              className={`iv-frame${!natural ? " loading" : ""}${bg !== "checker" ? ` bg-${bg}` : ""}`}
              style={{
                width: dispW,
                height: dispH,
                transform: `translate(-50%, -50%) translate(${pan.x}px, ${pan.y}px) rotate(${rotation * 90}deg)`,
              }}
            >
              <img
                src={src}
                alt={alt}
                draggable={false}
                decoding="async"
                className={!vector && scale >= 4 ? "pixelated" : undefined}
                style={{ width: dispW, height: dispH }}
                onLoad={(e) => {
                  const img = e.currentTarget;
                  const w = img.naturalWidth || 1;
                  const h = img.naturalHeight || 1;
                  setNatural((n) => (n && n.w === w && n.h === h ? n : { w, h }));
                  setLoading(false);
                  setFailed(false);
                  onLoad?.(w, h);
                }}
                onError={() => {
                  setFailed(true);
                  setLoading(false);
                }}
              />
            </div>
          )}
          {(!src || (loading && !natural)) && !failed && <LoaderCircle size={22} className="spin iv-spinner" />}
          <div className={`iv-hint${hint ? " show" : ""}`}>⌘/Ctrl + scroll or pinch to zoom · drag to pan · double-click for 100%</div>
        </div>
        {failed && (
          <div className="iv-error">
            <ErrorState title={errorTitle ?? "This image could not be decoded"} detail={errorDetail} path={path} />
          </div>
        )}
      </div>
    </div>
  );
}
