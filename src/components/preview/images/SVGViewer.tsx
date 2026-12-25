// SVG viewer. Untrusted markup is sanitized with DOMPurify (SVG profile,
// external references removed) and then displayed through an <img> from a
// blob URL, where browsers run no scripts and load no external resources.
import { useEffect, useMemo, useState } from "react";
import DOMPurify from "dompurify";
import type { PreviewProps } from "../types";
import { basename } from "../../../lib/paths";
import { useTextFile } from "../shared/useTextFile";
import { ErrorState, LoadingState } from "../shared/ViewerStates";
import { formatBytes } from "../shared/util";
import { ImageStage } from "./ImageStage";

const SVG_NS = "http://www.w3.org/2000/svg";

/** A dedicated instance so our hooks never affect other DOMPurify users. */
const purify = DOMPurify(window);
purify.addHook("afterSanitizeAttributes", (node) => {
  for (const name of ["href", "xlink:href"]) {
    const value = node.getAttribute(name);
    if (value === null) continue;
    const v = value.trim();
    // Only same-document fragments and inline raster images may be referenced.
    if (!(v.startsWith("#") || /^data:image\/(png|jpe?g|gif|webp|avif|bmp);/i.test(v))) node.removeAttribute(name);
  }
  const style = node.getAttribute("style");
  if (style && /url\s*\(\s*['"]?(?!#|data:image\/)/i.test(style)) node.removeAttribute("style");
});

interface SvgInfo {
  width: number;
  height: number;
  viewBox: string | null;
  explicitSize: boolean;
}

const UNIT_PX: Record<string, number> = { "": 1, px: 1, pt: 96 / 72, pc: 16, in: 96, cm: 96 / 2.54, mm: 96 / 25.4, em: 16, ex: 8 };

function parseLength(v: string | null): number | null {
  if (!v) return null;
  const m = /^\s*([\d.]+(?:e[+-]?\d+)?)\s*([a-z]*)\s*$/i.exec(v);
  if (!m) return null;
  const factor = UNIT_PX[m[2].toLowerCase()];
  const n = Number(m[1]);
  return factor && Number.isFinite(n) && n > 0 ? n * factor : null;
}

function prepare(text: string): { markup: string; info: SvgInfo } | { error: string } {
  const frag = purify.sanitize(text, {
    USE_PROFILES: { svg: true, svgFilters: true },
    RETURN_DOM_FRAGMENT: true,
    FORBID_TAGS: ["foreignObject", "script", "a"],
  }) as DocumentFragment;
  const svg = frag.querySelector("svg");
  if (!svg || svg.namespaceURI !== SVG_NS) return { error: "No <svg> element found in this file." };
  const viewBox = svg.getAttribute("viewBox");
  const vb = viewBox?.trim().split(/[\s,]+/).map(Number);
  const vbW = vb && vb.length === 4 && vb[2] > 0 ? vb[2] : null;
  const vbH = vb && vb.length === 4 && vb[3] > 0 ? vb[3] : null;
  let w = parseLength(svg.getAttribute("width"));
  let h = parseLength(svg.getAttribute("height"));
  const explicitSize = w !== null && h !== null;
  if (w === null && h === null) {
    w = vbW ?? 300;
    h = vbH ?? 150;
  } else if (w === null) {
    w = vbW && vbH ? (h! * vbW) / vbH : 300;
  } else if (h === null) {
    h = vbW && vbH ? (w * vbH) / vbW : 150;
  }
  // Give the image a definite intrinsic size (percentages or missing sizes
  // would otherwise make <img> fall back to 300×150).
  svg.setAttribute("width", String(w));
  svg.setAttribute("height", String(h));
  const markup = new XMLSerializer().serializeToString(svg);
  return { markup, info: { width: w!, height: h!, viewBox, explicitSize } };
}

export default function SVGViewer({ path, version }: PreviewProps) {
  const file = useTextFile(path, version);
  const prepared = useMemo(() => (file.text == null ? null : prepare(file.text)), [file.text]);
  const [blobUrl, setBlobUrl] = useState<string | null>(null);

  useEffect(() => {
    if (!prepared || "error" in prepared) {
      setBlobUrl(null);
      return;
    }
    const u = URL.createObjectURL(new Blob([prepared.markup], { type: "image/svg+xml" }));
    setBlobUrl(u);
    return () => URL.revokeObjectURL(u);
  }, [prepared]);

  if (file.text == null) {
    if (file.error) return <ErrorState title="Could not open this SVG" detail={file.error} path={path} />;
    return <LoadingState />;
  }
  if (prepared && "error" in prepared) return <ErrorState title="This is not a valid SVG image" detail={prepared.error} path={path} />;
  const info = prepared && !("error" in prepared) ? prepared.info : null;

  return (
    <ImageStage
      src={blobUrl}
      alt={basename(path)}
      vector
      path={path}
      info={() =>
        info ? (
          <>
            {Math.round(info.width).toLocaleString()} × {Math.round(info.height).toLocaleString()}
            {info.explicitSize ? " px" : ""}
            {info.viewBox ? ` · viewBox ${info.viewBox.trim().replace(/\s+/g, " ")}` : ""} · SVG · {formatBytes(file.size)}
          </>
        ) : null
      }
      errorTitle="This SVG could not be rendered"
      errorDetail="The markup may be malformed (SVG files must be well-formed XML)."
    />
  );
}
