// Renders a visualization spec. Charts run inside a sandboxed iframe with an
// opaque origin (no access to the app or its native APIs); images render natively.
import { memo, useEffect, useRef, useState } from "react";
import { useStore } from "../../lib/store";
import { vizTitle, type VizSpec } from "../../lib/viz";
import { uiStore } from "../../state/ui";
import { HtmlFrame, useSaves } from "./HtmlFrame";

const SANDBOX_URL = "/viz/sandbox.html";

export const VizFrame = memo(function VizFrame({ spec, fill, adaptTheme = true }: { spec: VizSpec; fill?: boolean; adaptTheme?: boolean }) {
  const theme = useStore(uiStore, (s) => s.theme);
  if (spec.kind === "image") {
    return <img className={`viz-image${fill ? " fill" : ""}`} src={spec.src} alt="visualization" draggable={false} />;
  }
  if (spec.kind === "html") {
    return <HtmlFrame className={`viz-frame${fill ? " fill" : ""}`} html={spec.html} title="chart" aria-label="Chart" />;
  }
  return <SandboxChart spec={spec} fill={fill} theme={theme} adaptTheme={adaptTheme} />;
});

function SandboxChart({ spec, fill, theme, adaptTheme }: { spec: VizSpec; fill?: boolean; theme: string; adaptTheme: boolean }) {
  const ref = useRef<HTMLIFrameElement>(null);
  const [ready, setReady] = useState(false);
  // Plotly's default is 450; close to the final height, what's below doesn't jump.
  const [height, setHeight] = useState(fill ? 0 : spec.kind === "plotly" ? Number(spec.figure.layout?.height) || 450 : 380);
  const [error, setError] = useState<string | null>(null);
  useSaves(ref, vizTitle(spec, "chart"));

  useEffect(() => {
    const onMessage = (e: MessageEvent) => {
      if (e.source !== ref.current?.contentWindow || !e.data?.__adeViz) return;
      const msg = e.data as { type: string; height?: number; message?: string };
      if (msg.type === "ready") setReady(true);
      else if (msg.type === "size" && msg.height && !fill) setHeight(Math.min(Math.max(msg.height, 60), 2400));
      else if (msg.type === "rendered") setError(null);
      else if (msg.type === "error") setError(msg.message ?? "Render failed");
    };
    window.addEventListener("message", onMessage);
    return () => window.removeEventListener("message", onMessage);
  }, [fill]);

  useEffect(() => {
    if (!ready) return;
    ref.current?.contentWindow?.postMessage({ type: "render", spec, fill: !!fill, theme: { mode: theme, adapt: adaptTheme } }, "*");
  }, [ready, spec, fill, theme, adaptTheme]);

  return (
    <>
      <iframe
        ref={ref}
        className={`viz-frame${fill ? " fill" : ""}`}
        src={SANDBOX_URL}
        sandbox="allow-scripts"
        aria-label="Chart"
        style={fill ? undefined : { height }}
      />
      {error && <div className="viz-error">{error}</div>}
    </>
  );
}
