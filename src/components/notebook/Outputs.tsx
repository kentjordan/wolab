// Native renderers for marimo cell outputs (built for this IDE; marimo's own
// frontend is not used). HTML outputs are sanitized, and marimo's custom
// elements (UI widgets, tables, ...) are replaced by React components mounted
// through portals.
import { memo, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { ansiToHtml, overwriteLines } from "../../lib/ansi";
import { sanitizeOutput } from "../../lib/outputHtml";
import { extractPlotlyFigure, vizFromMarimoElement, vizFromMimeOutput, type VizSpec } from "../../lib/viz";
import { VizOutput } from "../viz/VizOutput";

/** Where an output came from, so its charts can open as live windows. */
export interface VizSourceRef {
  path: string;
  cellId: string;
}

export interface CellOutput {
  channel: "output" | "stdout" | "stderr" | "stdin" | "media" | string;
  mimetype: string;
  data: unknown;
  timestamp?: number;
}

/** Called when a widget's value changes: (objectId, value). */
export type UIValueHandler = (objectId: string, value: unknown) => void;

function parseJsonAttr(el: Element, name: string): unknown {
  const raw = el.getAttribute(`data-${name}`);
  if (raw == null) return undefined;
  try {
    return JSON.parse(raw);
  } catch {
    return raw;
  }
}

function SafeHtml({ html, className }: { html: string; className?: string }) {
  const clean = useMemo(() => sanitizeOutput(html), [html]);
  return <span className={className} dangerouslySetInnerHTML={{ __html: clean }} />;
}

// ---------------------------------------------------------------------------
// Widgets
// ---------------------------------------------------------------------------

interface WidgetProps {
  el: Element;
  objectId: string;
  onValue: UIValueHandler;
}

function Label({ el }: { el: Element }) {
  const label = parseJsonAttr(el, "label");
  if (typeof label !== "string" || !label) return null;
  return <SafeHtml html={label} className="w-label" />;
}

function useWidgetValue<T>(el: Element, objectId: string, onValue: UIValueHandler, fallback: T) {
  const initial = (parseJsonAttr(el, "initial-value") as T | undefined) ?? fallback;
  const [value, setValue] = useState<T>(initial);
  const timer = useRef<number | undefined>(undefined);
  const update = (v: T, debounceMs = 0) => {
    setValue(v);
    window.clearTimeout(timer.current);
    if (debounceMs) timer.current = window.setTimeout(() => onValue(objectId, v), debounceMs);
    else onValue(objectId, v);
  };
  return [value, update] as const;
}

function Widget({ el, objectId, onValue }: WidgetProps) {
  const tag = el.tagName.toLowerCase();
  switch (tag) {
    case "marimo-slider":
      return <SliderWidget el={el} objectId={objectId} onValue={onValue} />;
    case "marimo-number":
      return <NumberWidget el={el} objectId={objectId} onValue={onValue} />;
    case "marimo-text":
    case "marimo-text-area":
      return <TextWidget el={el} objectId={objectId} onValue={onValue} multiline={tag === "marimo-text-area"} />;
    case "marimo-checkbox":
    case "marimo-switch":
      return <CheckWidget el={el} objectId={objectId} onValue={onValue} isSwitch={tag === "marimo-switch"} />;
    case "marimo-dropdown":
    case "marimo-multiselect":
      return <SelectWidget el={el} objectId={objectId} onValue={onValue} multiple={tag === "marimo-multiselect"} />;
    case "marimo-radio":
      return <RadioWidget el={el} objectId={objectId} onValue={onValue} />;
    case "marimo-button":
      return <ButtonWidget el={el} objectId={objectId} onValue={onValue} />;
    default:
      return <span className="w-unsupported">{tag.replace("marimo-", "")} widget (open in marimo to interact)</span>;
  }
}

function SliderWidget({ el, objectId, onValue }: WidgetProps) {
  const steps = parseJsonAttr(el, "steps") as number[] | undefined;
  const start = Number(parseJsonAttr(el, "start") ?? 0);
  const stop = Number(parseJsonAttr(el, "stop") ?? 100);
  const step = Number(parseJsonAttr(el, "step") ?? 1);
  const [value, update] = useWidgetValue<number>(el, objectId, onValue, start);
  const discrete = Array.isArray(steps) && steps.length > 0;
  const index = discrete ? Math.max(0, steps!.indexOf(value)) : 0;
  return (
    <label className="w-row">
      <Label el={el} />
      <input
        type="range"
        min={discrete ? 0 : start}
        max={discrete ? steps!.length - 1 : stop}
        step={discrete ? 1 : step}
        value={discrete ? index : value}
        onChange={(e) => update(discrete ? steps![Number(e.target.value)] : Number(e.target.value), 120)}
      />
      <span className="w-value">{value}</span>
    </label>
  );
}

function NumberWidget({ el, objectId, onValue }: WidgetProps) {
  const [value, update] = useWidgetValue<number>(el, objectId, onValue, 0);
  return (
    <label className="w-row">
      <Label el={el} />
      <input
        type="number"
        className="w-input small"
        value={value}
        min={parseJsonAttr(el, "start") as number | undefined}
        max={parseJsonAttr(el, "stop") as number | undefined}
        step={(parseJsonAttr(el, "step") as number | undefined) ?? "any"}
        onChange={(e) => e.target.value !== "" && update(Number(e.target.value), 300)}
      />
    </label>
  );
}

function TextWidget({ el, objectId, onValue, multiline }: WidgetProps & { multiline: boolean }) {
  const [value, update] = useWidgetValue<string>(el, objectId, onValue, "");
  const placeholder = (parseJsonAttr(el, "placeholder") as string) || undefined;
  return (
    <label className={multiline ? "w-col" : "w-row"}>
      <Label el={el} />
      {multiline ? (
        <textarea className="w-input" rows={3} value={value} placeholder={placeholder} onChange={(e) => update(e.target.value, 400)} />
      ) : (
        <input className="w-input" value={value} placeholder={placeholder} onChange={(e) => update(e.target.value, 400)} />
      )}
    </label>
  );
}

function CheckWidget({ el, objectId, onValue, isSwitch }: WidgetProps & { isSwitch: boolean }) {
  const [value, update] = useWidgetValue<boolean>(el, objectId, onValue, false);
  return (
    <label className={`w-row${isSwitch ? " w-switch" : ""}`}>
      <input type="checkbox" checked={!!value} onChange={(e) => update(e.target.checked)} />
      <Label el={el} />
    </label>
  );
}

function SelectWidget({ el, objectId, onValue, multiple }: WidgetProps & { multiple: boolean }) {
  const options = parseJsonAttr(el, "options");
  const labels: string[] = Array.isArray(options) ? options.map(String) : options && typeof options === "object" ? Object.keys(options) : [];
  const [value, update] = useWidgetValue<string[]>(el, objectId, onValue, []);
  const selected = Array.isArray(value) ? value : [];
  return (
    <label className="w-row">
      <Label el={el} />
      <select
        className="w-input"
        multiple={multiple}
        value={multiple ? selected : (selected[0] ?? "")}
        onChange={(e) => update(multiple ? [...e.target.selectedOptions].map((o) => o.value) : e.target.value ? [e.target.value] : [])}
      >
        {!multiple && parseJsonAttr(el, "allow-select-none") === true && <option value="">--</option>}
        {labels.map((l) => (
          <option key={l} value={l}>
            {l}
          </option>
        ))}
      </select>
    </label>
  );
}

function RadioWidget({ el, objectId, onValue }: WidgetProps) {
  const options = parseJsonAttr(el, "options");
  const labels: string[] = Array.isArray(options) ? options.map(String) : [];
  const [value, update] = useWidgetValue<string | null>(el, objectId, onValue, null);
  return (
    <div className="w-col">
      <Label el={el} />
      <div className={parseJsonAttr(el, "inline") ? "w-row" : "w-col"}>
        {labels.map((l) => (
          <label key={l} className="w-row">
            <input type="radio" checked={value === l} onChange={() => update(l)} />
            <span>{l}</span>
          </label>
        ))}
      </div>
    </div>
  );
}

function ButtonWidget({ el, objectId, onValue }: WidgetProps) {
  const [value, update] = useWidgetValue<number>(el, objectId, onValue, 0);
  const label = parseJsonAttr(el, "label");
  return (
    <button className="btn small w-button" onClick={() => update((Number(value) || 0) + 1)}>
      {typeof label === "string" && label ? <SafeHtml html={label} /> : "Click"}
    </button>
  );
}

function TableElement({ el }: { el: Element }) {
  let data = parseJsonAttr(el, "data");
  // marimo double-encodes inline rows (a JSON string holding the JSON array).
  if (typeof data === "string" && data.trimStart().startsWith("[")) {
    try {
      data = JSON.parse(data);
    } catch {
      /* keep as is */
    }
  }
  const rows: Record<string, unknown>[] = Array.isArray(data) ? (data as Record<string, unknown>[]) : [];
  const total = Number(parseJsonAttr(el, "total-rows") ?? rows.length);
  if (!rows.length) return <span className="w-unsupported">table · {Number.isFinite(total) ? `${total} rows` : "large"} (open the data file in the Data Explorer)</span>;
  const cols = Object.keys(rows[0]);
  return (
    <div className="out-table-wrap">
      <table className="out-table">
        <thead>
          <tr>
            {cols.map((c) => (
              <th key={c}>{c}</th>
            ))}
          </tr>
        </thead>
        <tbody>
          {rows.slice(0, 200).map((r, i) => (
            <tr key={i}>
              {cols.map((c) => (
                <td key={c}>{String(r[c] ?? "")}</td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>
      {total > rows.length && <div className="out-table-more">Showing {rows.length} of {total.toLocaleString()} rows</div>}
    </div>
  );
}

// ---------------------------------------------------------------------------
// HTML with embedded marimo elements
// ---------------------------------------------------------------------------

interface Mount {
  host: HTMLElement;
  node: ReactNode;
}

/** Pull charts (iframes, marimo-plotly/vega) out of an HTML output before
 *  sanitizing, leaving placeholders. Parsing happens in an inert document, so
 *  nothing loads or runs. */
function extractCharts(html: string): { html: string; charts: VizSpec[] } {
  if (!/<iframe|marimo-plotly|marimo-vega/i.test(html)) return { html, charts: [] };
  const doc = new DOMParser().parseFromString(html, "text/html");
  const charts: VizSpec[] = [];
  doc.body.querySelectorAll("iframe, marimo-plotly, marimo-vega").forEach((el) => {
    let spec: VizSpec | null = null;
    if (el.tagName.toLowerCase() === "iframe") {
      const srcdoc = el.getAttribute("srcdoc");
      if (srcdoc) spec = extractPlotlyFigure(srcdoc) ?? { kind: "html", html: srcdoc };
    } else spec = vizFromMarimoElement(el);
    const holder = doc.createElement("marimo-ade-viz");
    if (spec) {
      holder.setAttribute("data-index", String(charts.length));
      charts.push(spec);
    }
    // Replace the widget wrapper too when the chart is a UI element.
    const target = el.parentElement?.tagName.toLowerCase() === "marimo-ui-element" ? el.parentElement : el;
    target.replaceWith(holder);
  });
  return { html: doc.body.innerHTML, charts };
}

export const HtmlOutput = memo(function HtmlOutput({ html, onUIValue, vizSource }: { html: string; onUIValue: UIValueHandler; vizSource?: VizSourceRef }) {
  const ref = useRef<HTMLDivElement>(null);
  const [mounts, setMounts] = useState<Mount[]>([]);
  const { clean, charts } = useMemo(() => {
    const extracted = extractCharts(html);
    return { clean: sanitizeOutput(extracted.html), charts: extracted.charts };
  }, [html]);

  useLayoutEffect(() => {
    const root = ref.current;
    if (!root) return;
    root.innerHTML = clean;
    const next: Mount[] = [];
    // Charts lifted out before sanitizing.
    root.querySelectorAll("marimo-ade-viz").forEach((el, i) => {
      const spec = charts[Number(el.getAttribute("data-index"))];
      const host = document.createElement("div");
      host.className = "w-host-block";
      el.replaceWith(host);
      if (spec) next.push({ host, node: <VizOutput key={`v${i}`} spec={spec} source={vizSource ? { ...vizSource, index: Number(el.getAttribute("data-index")) } : undefined} /> });
    });
    // Interactive widgets.
    root.querySelectorAll("marimo-ui-element").forEach((wrapper, i) => {
      const objectId = wrapper.getAttribute("object-id") ?? "";
      const inner = wrapper.firstElementChild;
      if (!inner) return;
      const host = document.createElement("span");
      host.className = "w-host";
      wrapper.replaceWith(host);
      if (inner.tagName.toLowerCase() === "marimo-table") next.push({ host, node: <TableElement key={i} el={inner} /> });
      else next.push({ host, node: <Widget key={`${objectId}-${i}`} el={inner} objectId={objectId} onValue={onUIValue} /> });
    });
    // Other marimo elements: tables, tex; unknown ones get a hint.
    root.querySelectorAll("*").forEach((el, i) => {
      const tag = el.tagName.toLowerCase();
      if (!tag.startsWith("marimo-")) return;
      const host = document.createElement("span");
      host.className = "w-host";
      if (tag === "marimo-table") {
        el.replaceWith(host);
        next.push({ host, node: <TableElement key={`t${i}`} el={el} /> });
      } else if (tag === "marimo-tex") {
        el.replaceWith(Object.assign(document.createElement("code"), { textContent: el.textContent ?? "" }));
      } else if (!el.childElementCount && !el.textContent?.trim()) {
        el.replaceWith(host);
        next.push({ host, node: <span key={`u${i}`} className="w-unsupported">{tag.replace("marimo-", "")} (open in marimo to view)</span> });
      }
    });
    // Links open in the system browser.
    root.querySelectorAll("a[href]").forEach((a) => a.setAttribute("target", "_blank"));
    setMounts(next);
  }, [clean, charts, onUIValue, vizSource]);

  return (
    <>
      <div ref={ref} className="out-html" />
      {mounts.map((m, i) => createPortal(m.node, m.host, `m${i}`))}
    </>
  );
});

// ---------------------------------------------------------------------------
// Dispatch by mimetype
// ---------------------------------------------------------------------------

export const OutputView = memo(function OutputView({ output, onUIValue, vizSource }: { output: CellOutput; onUIValue: UIValueHandler; vizSource?: VizSourceRef }) {
  const { mimetype } = output;
  let data = output.data;
  if (data == null || data === "") return null;
  if (mimetype === "application/vnd.marimo+mimebundle") {
    if (typeof data === "string") {
      try {
        data = JSON.parse(data);
      } catch {
        return <pre className="out-text">{String(data)}</pre>;
      }
    }
    if (!data || typeof data !== "object") return null;
    const bundle = data as Record<string, unknown>;
    const order = ["application/vnd.vegalite.v6+json", "application/vnd.vegalite.v5+json", "text/html", "image/svg+xml", "image/png", "image/jpeg", "text/markdown", "text/plain", "application/json"];
    const best = order.find((m) => m in bundle) ?? Object.keys(bundle)[0];
    return best ? <OutputView output={{ channel: "output", mimetype: best, data: bundle[best] }} onUIValue={onUIValue} vizSource={vizSource} /> : null;
  }
  const chart = vizFromMimeOutput(mimetype, data);
  if (chart && (chart.kind !== "image" || vizSource)) {
    return <VizOutput spec={chart} source={vizSource ? { ...vizSource, index: 0 } : undefined} />;
  }
  if (mimetype.startsWith("image/")) {
    const src = typeof data === "string" ? (data.startsWith("data:") ? data : `data:${mimetype};base64,${data}`) : "";
    if (mimetype === "image/svg+xml" && typeof data === "string" && data.trim().startsWith("<")) {
      return <SafeHtml html={data} className="out-svg" />;
    }
    return <img className="out-image" src={src} alt="cell output" />;
  }
  if (mimetype === "text/html" || mimetype === "text/markdown") {
    return <HtmlOutput html={String(data)} onUIValue={onUIValue} vizSource={vizSource} />;
  }
  if (mimetype === "application/json") {
    return <pre className="out-text">{typeof data === "string" ? data : JSON.stringify(data, null, 2)}</pre>;
  }
  if (mimetype.startsWith("video/")) {
    return <video className="out-image" controls src={String(data)} />;
  }
  if (mimetype === "text/plain" || mimetype === "text/csv" || mimetype === "text/latex") {
    return <pre className="out-text">{String(data)}</pre>;
  }
  return <pre className="out-text muted">[{mimetype}] output is not supported in this view</pre>;
});

/** stdout / stderr of a cell. Consecutive writes to one stream read as one text. */
export function ConsoleView({ entries }: { entries: CellOutput[] }) {
  const blocks = useMemo(() => {
    const out: { channel: string; text: string }[] = [];
    for (const e of entries) {
      const last = out[out.length - 1];
      if (last?.channel === e.channel) last.text += String(e.data ?? "");
      else out.push({ channel: e.channel, text: String(e.data ?? "") });
    }
    return out.map((b) => ({ channel: b.channel, html: ansiToHtml(overwriteLines(b.text).replace(/\n$/, "")) }));
  }, [entries]);
  if (!blocks.length) return null;
  return (
    <div className="out-console">
      {blocks.map((b, i) => (
        <pre key={i} className={`console-line ${b.channel}`} dangerouslySetInnerHTML={{ __html: b.html }} />
      ))}
    </div>
  );
}
