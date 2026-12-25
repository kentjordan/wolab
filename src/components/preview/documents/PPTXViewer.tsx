// PowerPoint (.pptx) viewer using @aiden0z/pptx-renderer (pure browser, no
// network: external media is blocked). One slide at a time with a lazy
// thumbnail rail, prev/next + keyboard navigation, a slide counter and a
// presentation-style fullscreen. If the deck cannot be parsed it falls back to
// a LibreOffice PDF conversion, and finally to a clear message.
import { memo, useCallback, useEffect, useLayoutEffect, useRef, useState, type KeyboardEvent, type MouseEvent as ReactMouseEvent } from "react";
import { PptxViewer, RECOMMENDED_ZIP_LIMITS, buildPresentation, parseZip, type SlideHandle } from "@aiden0z/pptx-renderer";
import pdfModuleUrl from "pdfjs-dist/legacy/build/pdf.min.mjs?url";
import pdfWorkerUrl from "pdfjs-dist/legacy/build/pdf.worker.min.mjs?url";
import { ChevronLeft, ChevronRight, PanelLeft, Presentation } from "lucide-react";
import { PreviewToolbar, ToolbarButton, ToolbarSeparator } from "../PreviewToolbar";
import type { PreviewProps } from "../types";
import { useFullscreen } from "../shared/useFullscreen";
import { useKeptState } from "../shared/useKept";
import { LoadingState, ReloadBar } from "../shared/ViewerStates";
import { clamp, formatBytes, isTypingTarget, openExternal } from "../shared/util";
import { ConvertedDocument } from "./ConvertedDocument";
import "../shared/shared.css";
import "./documents.css";

const THUMB_W = 150;
const STAGE_PAD = 28;

interface Deck {
  viewer: PptxViewer;
  count: number;
  width: number;
  height: number;
  hidden: Set<number>;
}

function absolute(u: string): string {
  try {
    return new URL(u, window.location.href).href;
  } catch {
    return u;
  }
}

async function openDeck(buf: ArrayBuffer): Promise<Deck> {
  const files = await parseZip(buf, RECOMMENDED_ZIP_LIMITS);
  const presentation = buildPresentation(files, { lazySlides: true });
  if (!presentation.slides.length) throw new Error("This presentation has no slides.");
  const viewer = new PptxViewer(document.createElement("div"), {
    externalMedia: "block",
    zipLimits: RECOMMENDED_ZIP_LIMITS,
    fitMode: "none",
    pdfjs: { moduleUrl: absolute(pdfModuleUrl), workerUrl: absolute(pdfWorkerUrl) },
  });
  viewer.load(presentation);
  const hidden = new Set<number>();
  presentation.slides.forEach((s, i) => s.hidden && hidden.add(i));
  return { viewer, count: presentation.slides.length, width: viewer.slideWidth, height: viewer.slideHeight, hidden };
}

/** Middle-clicks on slide links must not open windows either. */
function blockAuxLinks(e: ReactMouseEvent) {
  if ((e.target as Element).closest?.("a")) e.preventDefault();
}

/** Link clicks inside rendered slides: open externally, never navigate the app. */
function interceptLinks(e: ReactMouseEvent) {
  const a = (e.target as Element).closest?.("a");
  if (!a) return;
  e.preventDefault();
  e.stopPropagation();
  const href = a.getAttribute("href");
  if (href) openExternal(href);
}

export default function PPTXViewer({ path, url, version }: PreviewProps) {
  const fs = useFullscreen<HTMLDivElement>();
  const [deck, setDeck] = useState<Deck | null>(null);
  const [failed, setFailed] = useState(false);
  const [loading, setLoading] = useState(true);
  const [size, setSize] = useState<number | null>(null);
  const [index, setIndex] = useKeptState(path, "slide", 0);
  const [rail, setRail] = useKeptState(path, "rail", true);
  const deckRef = useRef<Deck | null>(null);

  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    (async () => {
      try {
        const res = await fetch(url);
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const buf = await res.arrayBuffer();
        if (cancelled) return;
        setSize(buf.byteLength);
        const next = await openDeck(buf);
        if (cancelled) {
          next.viewer.destroy();
          return;
        }
        // Slide-level hyperlinks ("go to slide N" or URLs).
        (next.viewer as unknown as { handleNavigate: (t: { slideIndex?: number; url?: string }) => void }).handleNavigate = (t) => {
          if (t.slideIndex !== undefined) setIndex(clamp(t.slideIndex, 0, next.count - 1));
          else if (t.url) openExternal(t.url);
        };
        deckRef.current?.viewer.destroy();
        deckRef.current = next;
        setDeck(next);
        setIndex((i) => clamp(i, 0, next.count - 1));
        setFailed(false);
      } catch (err) {
        if (cancelled) return;
        console.warn("PPTX render failed, falling back to conversion:", err);
        if (!deckRef.current) setFailed(true);
      } finally {
        if (!cancelled) setLoading(false);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [url]);

  useEffect(() => () => deckRef.current?.viewer.destroy(), []);

  const count = deck?.count ?? 0;
  const go = useCallback((i: number) => setIndex(() => clamp(i, 0, Math.max(0, count - 1))), [count]);

  const presenting = fs.isFullscreen;

  const onKeyDown = (e: KeyboardEvent) => {
    if (isTypingTarget(e.target) || e.metaKey || e.ctrlKey || e.altKey) return;
    switch (e.key) {
      case "ArrowRight":
      case "ArrowDown":
      case "PageDown":
      case " ":
      case "n":
        go(index + 1);
        break;
      case "ArrowLeft":
      case "ArrowUp":
      case "PageUp":
      case "Backspace":
      case "p":
        go(index - 1);
        break;
      case "Home":
        go(0);
        break;
      case "End":
        go(count - 1);
        break;
      case "f":
      case "F5":
        fs.toggle();
        break;
      default:
        return;
    }
    e.preventDefault();
  };

  // Focus the stage when presenting so the keyboard drives the slides.
  const stageRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (presenting) stageRef.current?.focus();
  }, [presenting]);

  if (failed) {
    return (
      <ConvertedDocument
        path={path}
        version={version}
        target="pdf"
        label="presentation"
        note="The built-in renderer could not read this presentation."
      />
    );
  }
  if (!deck) return <LoadingState label="Opening presentation…" />;

  return (
    <div ref={fs.ref} className={`pv-root pptv ${fs.className}${presenting ? " presenting" : ""}`} onKeyDown={onKeyDown}>
      <PreviewToolbar
        info={
          <>
            {deck.width && deck.height ? `${Math.round(deck.width)} × ${Math.round(deck.height)} · ` : ""}
            {size !== null ? formatBytes(size) : ""}
          </>
        }
      >
        <ToolbarButton title={rail ? "Hide slides" : "Show slides"} onClick={() => setRail((r) => !r)} active={rail}>
          <PanelLeft size={14} />
        </ToolbarButton>
        <ToolbarSeparator />
        <ToolbarButton title="Previous slide (←)" onClick={() => go(index - 1)} disabled={index <= 0}>
          <ChevronLeft size={14} />
        </ToolbarButton>
        <span className="pv-num-suffix" aria-live="polite">
          Slide {index + 1} of {count}
          {deck.hidden.has(index) ? " (hidden)" : ""}
        </span>
        <ToolbarButton title="Next slide (→)" onClick={() => go(index + 1)} disabled={index >= count - 1}>
          <ChevronRight size={14} />
        </ToolbarButton>
        <ToolbarSeparator />
        <button className="pv-text-btn" title="Present fullscreen (F)" onClick={fs.toggle}>
          <Presentation size={14} /> Present
        </button>
      </PreviewToolbar>
      <div className="pv-body">
        <ReloadBar active={loading} />
        {rail && !presenting && <SlideRail deck={deck} current={index} onSelect={go} />}
        <div
          ref={stageRef}
          className="pptv-stage"
          tabIndex={0}
          onClickCapture={interceptLinks}
          onAuxClickCapture={blockAuxLinks}
          onClick={(e) => {
            if (presenting) go(e.shiftKey ? index - 1 : index + 1);
          }}
        >
          <SlideView deck={deck} index={index} pad={presenting ? 0 : STAGE_PAD} />
          {presenting && (
            <div className="pptv-present-counter">
              {index + 1} / {count}
            </div>
          )}
        </div>
      </div>
    </div>
  );
}

/** The current slide, scaled to fit the stage. */
function SlideView({ deck, index, pad }: { deck: Deck; index: number; pad: number }) {
  const boxRef = useRef<HTMLDivElement>(null);
  const innerRef = useRef<HTMLDivElement>(null);
  const [box, setBox] = useState({ w: 0, h: 0 });
  const [error, setError] = useState<string | null>(null);

  useLayoutEffect(() => {
    const el = boxRef.current?.parentElement;
    if (!el) return;
    const ro = new ResizeObserver(() => setBox({ w: el.clientWidth, h: el.clientHeight }));
    ro.observe(el);
    setBox({ w: el.clientWidth, h: el.clientHeight });
    return () => ro.disconnect();
  }, []);

  useEffect(() => {
    const inner = innerRef.current;
    if (!inner) return;
    let handle: SlideHandle | null = null;
    inner.replaceChildren();
    setError(null);
    try {
      handle = deck.viewer.renderSlideToContainer(index, inner);
      if (!handle) setError("This slide could not be rendered.");
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
    return () => {
      handle?.dispose();
    };
  }, [deck, index]);

  const scale = box.w > 0 && box.h > 0 ? Math.max(0.05, Math.min((box.w - pad * 2) / deck.width, (box.h - pad * 2) / deck.height)) : 0;
  return (
    <div ref={boxRef} className="pptv-slide" style={{ width: deck.width * scale, height: deck.height * scale, visibility: scale ? "visible" : "hidden" }}>
      <div ref={innerRef} className="pptv-slide-inner" style={{ width: deck.width, height: deck.height, transform: `scale(${scale})` }} />
      {error && <div className="pptv-slide-error">{error}</div>}
    </div>
  );
}

function SlideRail({ deck, current, onSelect }: { deck: Deck; current: number; onSelect: (i: number) => void }) {
  const rootRef = useRef<HTMLDivElement>(null);
  const [visible, setVisible] = useState<Set<number>>(() => new Set());
  const observer = useRef<IntersectionObserver | null>(null);
  const pending = useRef<HTMLElement[]>([]);

  useEffect(() => {
    const io = new IntersectionObserver(
      (entries) => {
        setVisible((prev) => {
          let next: Set<number> | null = null;
          for (const e of entries) {
            const i = Number((e.target as HTMLElement).dataset.index);
            if (e.isIntersecting && !prev.has(i)) (next ??= new Set(prev)).add(i);
            else if (!e.isIntersecting && prev.has(i)) (next ??= new Set(prev)).delete(i);
          }
          return next ?? prev;
        });
      },
      { root: rootRef.current, rootMargin: "300px 0px" },
    );
    observer.current = io;
    for (const el of pending.current) io.observe(el);
    pending.current = [];
    return () => io.disconnect();
  }, []);

  const register = useCallback((el: HTMLElement | null) => {
    if (!el) return;
    if (observer.current) observer.current.observe(el);
    else pending.current.push(el);
  }, []);

  useEffect(() => {
    const root = rootRef.current;
    const el = root?.querySelector<HTMLElement>(`[data-index="${current}"]`);
    if (!root || !el) return;
    if (el.offsetTop < root.scrollTop || el.offsetTop + el.offsetHeight > root.scrollTop + root.clientHeight) {
      root.scrollTop = el.offsetTop - root.clientHeight / 2 + el.offsetHeight / 2;
    }
  }, [current]);

  const h = Math.round((deck.height / deck.width) * THUMB_W);
  return (
    <div ref={rootRef} className="pptv-rail" role="listbox" aria-label="Slides" onClickCapture={interceptLinks} onAuxClickCapture={blockAuxLinks}>
      {Array.from({ length: deck.count }, (_, i) => (
        <button
          key={i}
          ref={register}
          data-index={i}
          className={`pptv-thumb${i === current ? " on" : ""}${deck.hidden.has(i) ? " hidden-slide" : ""}`}
          onClick={() => onSelect(i)}
          role="option"
          aria-selected={i === current}
          title={`Slide ${i + 1}${deck.hidden.has(i) ? " (hidden)" : ""}`}
        >
          <span className="pptv-thumb-num">{i + 1}</span>
          <span className="pptv-thumb-img" style={{ width: THUMB_W, height: h }}>
            {visible.has(i) && <Thumb deck={deck} index={i} />}
          </span>
        </button>
      ))}
    </div>
  );
}

const Thumb = memo(function Thumb({ deck, index }: { deck: Deck; index: number }) {
  const ref = useRef<HTMLSpanElement>(null);
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    let handle: SlideHandle | null = null;
    try {
      handle = deck.viewer.renderThumbnailToContainer(index, el, { width: THUMB_W });
    } catch {
      /* leave the thumbnail blank */
    }
    return () => {
      handle?.dispose();
      el.replaceChildren();
    };
  }, [deck, index]);
  return <span ref={ref} className="pptv-thumb-render" />;
});
