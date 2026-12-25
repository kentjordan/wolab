// Workbench layout: resizable panes with a dockable Claude Code panel
// (left, right, top, bottom or a floating window).
//
// The Claude panel and the terminal render once into persistent DOM nodes via
// portals; layout "slots" adopt those nodes. Re-docking therefore moves DOM
// without remounting React state (chat, live xterm sessions). The editor area
// is never moved, because reparenting an iframe reloads it (which would restart
// the embedded marimo notebook sessions).
import { useEffect, useLayoutEffect, useRef, useState, type PointerEvent as ReactPointerEvent, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { Group, Panel, Separator } from "react-resizable-panels";
import { useStore } from "../lib/store";
import { paneSizes, rememberPaneSize, setFloatingRect, uiStore, type FloatingRect } from "../state/ui";
import { claudeStore } from "../state/claude";
import { ClaudePanel } from "./claude/ClaudePanel";
import { Guard } from "./common/Guard";
import { EditorArea } from "./editor/EditorArea";
import { Explorer } from "./explorer/Explorer";
import { NotebooksPanel } from "./notebooks/NotebooksPanel";
import { TerminalPanel } from "./terminal/TerminalPanel";

function usePersistentNode(className: string) {
  const [node] = useState(() => {
    const el = document.createElement("div");
    el.className = className;
    return el;
  });
  return node;
}

/** Adopts a persistent DOM node into this position of the layout. */
function Slot({ node }: { node: HTMLElement }) {
  const ref = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const host = ref.current!;
    host.appendChild(node);
    window.dispatchEvent(new Event("an:relayout"));
    return () => {
      if (node.parentNode === host) host.removeChild(node);
    };
  }, [node]);
  return <div ref={ref} className="slot" />;
}

/** A rounded section of the workspace. */
function Card({ children, name }: { children: ReactNode; name: string }) {
  return <div className={`ws-card ws-${name}`}>{children}</div>;
}

export function Workbench() {
  const panels = useStore(uiStore, (s) => s.panels);
  const dock = useStore(uiStore, (s) => s.claudeDock);
  const sideView = useStore(uiStore, (s) => s.sideView);
  const claudeNode = usePersistentNode("portal-root");
  const terminalNode = usePersistentNode("portal-root");

  const claudeOpen = panels.claude;
  const claudeIn = (d: typeof dock) => claudeOpen && dock === d;
  const bottomClaude = claudeIn("bottom");
  const bottomOpen = panels.terminal || bottomClaude;

  return (
    <>
      {createPortal(
        <Guard what="The Claude panel">
          <ClaudePanel />
        </Guard>,
        claudeNode,
      )}
      {createPortal(
        <Guard what="The terminal">
          <TerminalPanel />
        </Guard>,
        terminalNode,
      )}

      <Group orientation="horizontal" className="main-group">
        {panels.explorer && (
          <>
            <Panel
              id="explorer"
              minSize={180}
              maxSize="40%"
              defaultSize={paneSizes.explorer}
              groupResizeBehavior="preserve-pixel-size"
              onResize={(s) => rememberPaneSize("explorer", s.inPixels)}
            >
              <Card name="explorer">
                <Guard what={sideView === "notebooks" ? "The Notebooks panel" : "The list of files"} retryOn={sideView}>
                  {sideView === "notebooks" ? <NotebooksPanel /> : <Explorer />}
                </Guard>
              </Card>
            </Panel>
            <Separator className="sep vertical" />
          </>
        )}
        {claudeIn("left") && (
          <>
            <Panel
              id="claude-left"
              minSize={300}
              maxSize="60%"
              defaultSize={paneSizes.claudeWidth}
              groupResizeBehavior="preserve-pixel-size"
              onResize={(s) => rememberPaneSize("claudeWidth", s.inPixels)}
            >
              <Card name="claude">
                <Slot node={claudeNode} />
              </Card>
            </Panel>
            <Separator className="sep vertical" />
          </>
        )}
        <Panel id="center" minSize={320}>
          <Group orientation="vertical" className="center-group">
            {claudeIn("top") && (
              <>
                <Panel
                  id="claude-top"
                  minSize={160}
                  maxSize="70%"
                  defaultSize={paneSizes.claudeHeight}
                  groupResizeBehavior="preserve-pixel-size"
                  onResize={(s) => rememberPaneSize("claudeHeight", s.inPixels)}
                >
                  <Card name="claude">
                    <Slot node={claudeNode} />
                  </Card>
                </Panel>
                <Separator className="sep horizontal" />
              </>
            )}
            <Panel id="editor" minSize={120}>
              <Card name="editor">
                <Guard what="The editor">
                  <EditorArea />
                </Guard>
              </Card>
            </Panel>
            {bottomOpen && (
              <>
                <Separator className="sep horizontal" />
                <Panel
                  id="bottom"
                  minSize={90}
                  maxSize="80%"
                  defaultSize={bottomClaude ? Math.max(paneSizes.claudeHeight, paneSizes.terminal) : paneSizes.terminal}
                  groupResizeBehavior="preserve-pixel-size"
                  onResize={(s) => rememberPaneSize(bottomClaude ? "claudeHeight" : "terminal", s.inPixels)}
                >
                  {bottomClaude ? (
                    <Group orientation="horizontal" className="bottom-group">
                      {panels.terminal && (
                        <>
                          <Panel id="terminal-b" minSize={240}>
                            <Card name="terminal">
                              <Slot node={terminalNode} />
                            </Card>
                          </Panel>
                          <Separator className="sep vertical" />
                        </>
                      )}
                      <Panel id="claude-bottom" minSize={320} defaultSize={panels.terminal ? "50%" : undefined}>
                        <Card name="claude">
                          <Slot node={claudeNode} />
                        </Card>
                      </Panel>
                    </Group>
                  ) : (
                    <Card name="terminal">
                      <Slot node={terminalNode} />
                    </Card>
                  )}
                </Panel>
              </>
            )}
          </Group>
        </Panel>
        {claudeIn("right") && (
          <>
            <Separator className="sep vertical" />
            <Panel
              id="claude-right"
              minSize={300}
              maxSize="60%"
              defaultSize={paneSizes.claudeWidth}
              groupResizeBehavior="preserve-pixel-size"
              onResize={(s) => rememberPaneSize("claudeWidth", s.inPixels)}
            >
              <Card name="claude">
                <Slot node={claudeNode} />
              </Card>
            </Panel>
          </>
        )}
      </Group>

      {claudeIn("floating") && (
        <FloatingWindow>
          <Slot node={claudeNode} />
        </FloatingWindow>
      )}
    </>
  );
}

const MIN_W = 320;
const MIN_H = 260;
type Edge = "n" | "s" | "e" | "w" | "ne" | "nw" | "se" | "sw";
const EDGES: Edge[] = ["n", "s", "e", "w", "ne", "nw", "se", "sw"];

function clampRect(r: FloatingRect): FloatingRect {
  const vw = window.innerWidth;
  const vh = window.innerHeight;
  const w = Math.min(Math.max(r.w, MIN_W), vw - 16);
  const h = Math.min(Math.max(r.h, MIN_H), vh - 16);
  return {
    w,
    h,
    x: Math.min(Math.max(r.x, 8 - w + 120), vw - 120),
    y: Math.min(Math.max(r.y, 38), vh - 60),
  };
}

/** A draggable, resizable window floating above the workbench. Drag it by any
 *  element marked `data-drag-handle` (the Claude panel header). */
function FloatingWindow({ children }: { children: ReactNode }) {
  const rect = useStore(uiStore, (s) => s.floatingRect);
  const fadeMode = useStore(uiStore, (s) => s.floatingFade);
  const fadeLevel = useStore(uiStore, (s) => s.floatingFadeLevel);
  const needsAttention = useStore(claudeStore, (s) => s.awaitingPermission);
  const r = clampRect(rect);
  const frameRef = useRef<HTMLDivElement>(null);
  const [hovered, setHovered] = useState(false);
  const [focused, setFocused] = useState(false);
  const [dragging, setDragging] = useState(false);

  // Track hover and keyboard focus with native events (the panel is portaled,
  // so React's synthetic focus/pointer events would not reach this element).
  useEffect(() => {
    const el = frameRef.current;
    if (!el) return;
    const syncFocus = () => setFocused(document.hasFocus() && el.contains(document.activeElement));
    const onEnter = () => setHovered(true);
    const onLeave = () => setHovered(false);
    const onFocusOut = (e: FocusEvent) => {
      if (!e.relatedTarget || !el.contains(e.relatedTarget as Node)) setFocused(false);
    };
    el.addEventListener("pointerenter", onEnter);
    el.addEventListener("pointerleave", onLeave);
    el.addEventListener("focusin", syncFocus);
    el.addEventListener("focusout", onFocusOut);
    window.addEventListener("focus", syncFocus);
    window.addEventListener("blur", syncFocus);
    syncFocus();
    setHovered(el.matches(":hover"));
    return () => {
      el.removeEventListener("pointerenter", onEnter);
      el.removeEventListener("pointerleave", onLeave);
      el.removeEventListener("focusin", syncFocus);
      el.removeEventListener("focusout", onFocusOut);
      window.removeEventListener("focus", syncFocus);
      window.removeEventListener("blur", syncFocus);
    };
  }, []);

  const inactive =
    fadeMode === "unfocused" ? !focused : fadeMode === "unhovered" ? !hovered : fadeMode === "both" ? !focused && !hovered : false;
  const faded = inactive && !dragging && !needsAttention;

  useEffect(() => {
    const onResize = () => setFloatingRect(clampRect(uiStore.get().floatingRect));
    window.addEventListener("resize", onResize);
    return () => window.removeEventListener("resize", onResize);
  }, []);

  const track = (e: { clientX: number; clientY: number; preventDefault(): void }, apply: (dx: number, dy: number, start: FloatingRect) => FloatingRect) => {
    e.preventDefault();
    const start = clampRect(uiStore.get().floatingRect);
    const sx = e.clientX;
    const sy = e.clientY;
    document.body.classList.add("dragging-window");
    setDragging(true);
    const move = (ev: PointerEvent) => setFloatingRect(clampRect(apply(ev.clientX - sx, ev.clientY - sy, start)), false);
    const up = () => {
      document.body.classList.remove("dragging-window");
      setDragging(false);
      window.removeEventListener("pointermove", move);
      window.removeEventListener("pointerup", up);
      setFloatingRect(clampRect(uiStore.get().floatingRect));
      window.dispatchEvent(new Event("an:relayout"));
    };
    window.addEventListener("pointermove", move);
    window.addEventListener("pointerup", up);
  };

  // The panel inside is rendered through a portal, so React's synthetic events
  // from it bubble along the React tree, not through this element. Listen to
  // the native DOM event instead to catch drags on the panel header.
  useEffect(() => {
    const el = frameRef.current;
    if (!el) return;
    const onPointerDown = (e: PointerEvent) => {
      const target = e.target as HTMLElement;
      if (e.button !== 0 || !target.closest("[data-drag-handle]") || target.closest("button, input, textarea, select, a")) return;
      track(e, (dx, dy, s) => ({ ...s, x: s.x + dx, y: s.y + dy }));
    };
    el.addEventListener("pointerdown", onPointerDown);
    return () => el.removeEventListener("pointerdown", onPointerDown);
  });

  const resize = (edge: Edge) => (e: ReactPointerEvent) => {
    e.stopPropagation();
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

  return (
    <div
      ref={frameRef}
      className={`floating-window${faded ? ` faded fade-${fadeLevel}` : ""}`}
      style={{ left: r.x, top: r.y, width: r.w, height: r.h }}
    >
      {children}
      {EDGES.map((edge) => (
        <div key={edge} className={`resize-handle ${edge}`} onPointerDown={resize(edge)} />
      ))}
    </div>
  );
}
