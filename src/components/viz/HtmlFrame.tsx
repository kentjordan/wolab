// A page in a sandboxed iframe: a Bokeh chart, a map, an HTML file. Never with
// allow-same-origin, so it can't reach the app, its storage or Tauri's APIs.
import { useEffect, useMemo, useRef, type IframeHTMLAttributes, type RefObject } from "react";
import { intoHead } from "../../lib/viz";
import { saveFromFrame } from "../../state/viz";

/** Takes the files that a chart saves with its own button (public/viz/downloads.js). */
export function useSaves(frame: RefObject<HTMLIFrameElement | null>, title: string) {
  useEffect(() => {
    const onMessage = ({ source, data }: MessageEvent) => {
      if (source !== frame.current?.contentWindow || !data?.__adeViz || data.type !== "save") return;
      if (data.file instanceof Blob) void saveFromFrame(data.file, String(data.name), title);
    };
    window.addEventListener("message", onMessage);
    return () => window.removeEventListener("message", onMessage);
  }, [frame, title]);
}

const DOWNLOADS = `<script src="${new URL("/viz/downloads.js", window.location.href).href}"></script>`;

type Props = Omit<IframeHTMLAttributes<HTMLIFrameElement>, "srcDoc" | "sandbox" | "title"> & {
  html: string;
  /** For the name of a file that is saved from the page. */
  title: string;
  scripts?: boolean;
};

export function HtmlFrame({ html, title, scripts = true, ...props }: Props) {
  const ref = useRef<HTMLIFrameElement>(null);
  useSaves(ref, title);
  const srcDoc = useMemo(() => (scripts ? intoHead(html, DOWNLOADS) : html), [html, scripts]);
  return <iframe {...props} ref={ref} sandbox={scripts ? "allow-scripts" : ""} srcDoc={srcDoc} />;
}
