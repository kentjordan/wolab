// Visualization specs: a library-neutral description of a chart that the
// sandboxed renderer (public/viz/sandbox.html) or a native element can draw.
// Extracted from marimo cell outputs so charts can be shown inline, opened in
// their own window, kept live, and saved as project artifacts.

export type VizSpec =
  | { kind: "plotly"; figure: { data: unknown[]; layout?: Record<string, unknown>; config?: Record<string, unknown> } }
  | { kind: "vega"; spec: Record<string, unknown> }
  /** Arbitrary interactive HTML (Bokeh, folium, ...) rendered in a sandboxed frame. */
  | { kind: "html"; html: string }
  | { kind: "image"; src: string; mimetype: string };

export const VIZ_LABEL: Record<VizSpec["kind"], string> = {
  plotly: "Plotly",
  vega: "Vega-Lite",
  html: "Interactive HTML",
  image: "Image",
};

/** Read the JSON value that starts at `start` (object/array/string/number literal). */
function readJsonValue(text: string, start: number): { value: unknown; end: number } | null {
  let i = start;
  while (/\s/.test(text[i] ?? "")) i++;
  const first = text[i];
  if (first !== "{" && first !== "[") return null;
  let depth = 0;
  let inString = false;
  for (let j = i; j < text.length; j++) {
    const ch = text[j];
    if (inString) {
      if (ch === "\\") j++;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') inString = true;
    else if (ch === "{" || ch === "[") depth++;
    else if (ch === "}" || ch === "]") {
      depth--;
      if (depth === 0) {
        try {
          return { value: JSON.parse(text.slice(i, j + 1)), end: j + 1 };
        } catch {
          return null;
        }
      }
    }
  }
  return null;
}

/** Recover the figure from Plotly's `to_html` output: Plotly.newPlot("id", data, layout, config). */
export function extractPlotlyFigure(html: string): VizSpec | null {
  const at = html.indexOf("Plotly.newPlot(");
  if (at === -1) return null;
  let i = at + "Plotly.newPlot(".length;
  // Skip the element id argument (a string literal) and the following comma.
  const idMatch = /^\s*(["'])(?:\\.|(?!\1).)*\1\s*,/.exec(html.slice(i));
  if (!idMatch) return null;
  i += idMatch[0].length;
  const data = readJsonValue(html, i);
  if (!data || !Array.isArray(data.value)) return null;
  let rest = html.slice(data.end);
  const layoutStart = rest.search(/\S/);
  let layout: Record<string, unknown> | undefined;
  let config: Record<string, unknown> | undefined;
  if (rest[layoutStart] === ",") {
    const l = readJsonValue(rest, layoutStart + 1);
    if (l && typeof l.value === "object") {
      layout = l.value as Record<string, unknown>;
      rest = rest.slice(l.end);
      const cfgStart = rest.search(/\S/);
      if (rest[cfgStart] === ",") {
        const c = readJsonValue(rest, cfgStart + 1);
        if (c && typeof c.value === "object") config = c.value as Record<string, unknown>;
      }
    }
  }
  return { kind: "plotly", figure: { data: data.value, layout, config } };
}

function parseJson(value: unknown): unknown {
  if (typeof value !== "string") return value;
  try {
    return JSON.parse(value);
  } catch {
    return null;
  }
}

/** A visualization spec for an `<iframe srcdoc>` / embedded chart document, if it is one. */
export function vizFromFrameHtml(srcdoc: string): VizSpec {
  return extractPlotlyFigure(srcdoc) ?? { kind: "html", html: srcdoc };
}

/** Adds a tag to a page, before everything the page loads itself. */
export function intoHead(html: string, tag: string): string {
  const before = /<head(\s[^>]*)?>/i.exec(html) ?? /<html(\s[^>]*)?>/i.exec(html) ?? /^\s*<!doctype[^>]*>/i.exec(html);
  const at = before ? before.index + before[0].length : 0;
  return html.slice(0, at) + tag + html.slice(at);
}

/** Visualization specs for marimo chart elements found in an HTML output. */
export function vizFromMarimoElement(el: Element): VizSpec | null {
  const tag = el.tagName.toLowerCase();
  if (tag === "marimo-plotly") {
    const figure = parseJson(el.getAttribute("data-figure")) as { data?: unknown[]; layout?: Record<string, unknown> } | null;
    const config = parseJson(el.getAttribute("data-config")) as Record<string, unknown> | null;
    if (figure && Array.isArray(figure.data)) return { kind: "plotly", figure: { data: figure.data, layout: figure.layout, config: config ?? undefined } };
  }
  if (tag === "marimo-vega") {
    const spec = parseJson(el.getAttribute("data-spec")) as Record<string, unknown> | null;
    if (spec && typeof spec === "object") return { kind: "vega", spec };
  }
  return null;
}

/** Convert a single (non-HTML) output to a visualization spec, if it is a chart or image. */
export function vizFromMimeOutput(mimetype: string, data: unknown): VizSpec | null {
  if (mimetype === "application/vnd.plotly.v1+json") {
    const fig = parseJson(data) as { data?: unknown[]; layout?: Record<string, unknown>; config?: Record<string, unknown> } | null;
    return fig && Array.isArray(fig.data) ? { kind: "plotly", figure: { data: fig.data, layout: fig.layout, config: fig.config } } : null;
  }
  if (/^application\/vnd\.vega(lite)?\.v\d+\+json$/.test(mimetype)) {
    const spec = parseJson(data);
    return spec && typeof spec === "object" ? { kind: "vega", spec: spec as Record<string, unknown> } : null;
  }
  if (mimetype.startsWith("image/") && typeof data === "string") {
    if (mimetype === "image/svg+xml" && data.trim().startsWith("<")) {
      return { kind: "image", mimetype, src: `data:image/svg+xml;charset=utf-8,${encodeURIComponent(data)}` };
    }
    return { kind: "image", mimetype, src: data.startsWith("data:") ? data : `data:${mimetype};base64,${data}` };
  }
  return null;
}

/** A short title for a spec, used for windows and artifacts. */
export function vizTitle(spec: VizSpec, fallback = "Visualization"): string {
  if (spec.kind === "plotly") {
    const title = spec.figure.layout?.title as { text?: string } | string | undefined;
    const text = typeof title === "string" ? title : title?.text;
    if (text) return text.replace(/<br\s*\/?>/gi, " ").replace(/<[^>]+>/g, "");
  }
  if (spec.kind === "vega") {
    const title = spec.spec.title as string | { text?: string } | undefined;
    const text = typeof title === "string" ? title : title?.text;
    if (text) return String(text);
  }
  return fallback;
}
