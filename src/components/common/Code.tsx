// Syntax-highlighted, readable code for chat UI (commands, diffs, snippets),
// using Monaco's tokenizers and the active editor theme.
import { memo, useEffect, useState } from "react";
import { monaco } from "../../lib/monaco";
import { languageForPath } from "../../lib/fileKinds";
import { useStore } from "../../lib/store";
import { uiStore } from "../../state/ui";

const FENCE_LANGS: Record<string, string> = {
  py: "python",
  python: "python",
  python3: "python",
  sh: "shell",
  bash: "shell",
  zsh: "shell",
  shell: "shell",
  console: "shell",
  js: "javascript",
  jsx: "javascript",
  javascript: "javascript",
  ts: "typescript",
  tsx: "typescript",
  typescript: "typescript",
  json: "json",
  jsonc: "json",
  yaml: "yaml",
  yml: "yaml",
  toml: "ini",
  ini: "ini",
  sql: "sql",
  html: "html",
  css: "css",
  rust: "rust",
  rs: "rust",
  md: "markdown",
  markdown: "markdown",
  dockerfile: "dockerfile",
};

export function languageForFence(lang?: string): string | null {
  if (!lang) return null;
  return FENCE_LANGS[lang.toLowerCase()] ?? null;
}

export function languageForFile(path: string): string | null {
  const lang = languageForPath(path);
  return lang === "plaintext" ? null : lang;
}

const cache = new Map<string, string[]>();

/** Highlighted HTML per line (Monaco escapes the text). Token classes are
 *  numbered per theme, so each theme needs its own result. */
async function colorizeLines(code: string, language: string, theme: string): Promise<string[]> {
  const key = `${theme}\u0000${language}\u0000${code}`;
  const hit = cache.get(key);
  if (hit) return hit;
  monaco.editor.setTheme(theme === "light" ? "agentic-light" : "agentic-dark");
  const html = await monaco.editor.colorize(code, language, { tabSize: 4 });
  // Monaco writes no-break spaces: a long command would wrap only at its hyphens.
  let spaced = html.replace(/<br\s*\/?>\s*$/i, "").replace(/&#160;|&nbsp;|\u00a0/g, " ");
  if (language === "shell") spaced = spaced.replace(/[^\s<>]+/g, (word) => (word.includes("-") && word.length < 40 ? `<span class="hl-whole">${word}</span>` : word));
  const lines = spaced.split(/<br\s*\/?>/i);
  if (cache.size > 300) cache.delete(cache.keys().next().value as string);
  cache.set(key, lines);
  return lines;
}

export function useColorizedLines(code: string, language: string | null): string[] | null {
  const [lines, setLines] = useState<string[] | null>(null);
  const theme = useStore(uiStore, (s) => s.theme);
  useEffect(() => {
    let alive = true;
    setLines(null);
    if (!language || code.length > 200_000) return;
    colorizeLines(code, language, theme)
      .then((l) => alive && setLines(l))
      .catch(() => alive && setLines(null));
    return () => {
      alive = false;
    };
  }, [code, language, theme]);
  return lines;
}

/** A block of highlighted code. Falls back to plain text while tokenizing. */
export const HighlightedCode = memo(function HighlightedCode({
  code,
  language,
  className,
  gutter,
  lineNumbers,
}: {
  code: string;
  language: string | null;
  className?: string;
  /** Prefix for the first line (e.g. "$" for commands). */
  gutter?: string;
  /** Show line numbers (default on). */
  lineNumbers?: boolean;
}) {
  const lines = useColorizedLines(code, language);
  const plain = code.split("\n");
  const numbered = lineNumbers ?? true;
  const width = String(plain.length).length;
  return (
    <pre className={`hl-code ${className ?? ""}`} style={{ ["--ln-width" as string]: `${width + 1}ch` }}>
      {(lines ?? plain).map((line, i) => (
        <div key={i} className="hl-line">
          {numbered && <span className="hl-ln">{i + 1}</span>}
          {gutter !== undefined && <span className="hl-gutter">{i === 0 ? gutter : ""}</span>}
          {lines ? <span dangerouslySetInnerHTML={{ __html: line || " " }} /> : <span>{line || " "}</span>}
        </div>
      ))}
    </pre>
  );
});

/**
 * Lay out a shell command for reading: one step per line, breaking at
 * top-level `&&`, `||`, `;` and pipes (quotes, $(), subshells and heredocs are
 * respected). The command text itself is unchanged apart from whitespace.
 */
export function formatShell(cmd: string): string {
  const src = cmd.trim();
  if (src.includes("<<") || src.length < 70) return src;
  const out: string[] = [];
  let cur = "";
  let quote: string | null = null;
  let depth = 0;
  const flush = (prefix = "") => {
    const t = cur.trim();
    if (t) out.push(prefix + t);
    cur = "";
  };
  let pendingPrefix = "";
  for (let i = 0; i < src.length; i++) {
    const ch = src[i];
    const next = src[i + 1];
    if (quote) {
      cur += ch;
      if (ch === "\\" && quote === '"' && next !== undefined) {
        cur += next;
        i++;
      } else if (ch === quote) quote = null;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      cur += ch;
      continue;
    }
    if (ch === "\\" && next !== undefined) {
      if (next === "\n") {
        i++;
        continue; // line continuation: we re-break lines ourselves
      }
      cur += ch + next;
      i++;
      continue;
    }
    if (ch === "(" || ch === "{") depth++;
    if ((ch === ")" || ch === "}") && depth > 0) depth--;
    if (depth === 0) {
      if ((ch === "&" && next === "&") || (ch === "|" && next === "|")) {
        flush(pendingPrefix);
        pendingPrefix = `  ${ch}${next} `;
        i++;
        continue;
      }
      if (ch === "|" && src[i - 1] !== ">") {
        flush(pendingPrefix);
        pendingPrefix = "  | ";
        continue;
      }
      if (ch === ";" || ch === "\n") {
        flush(pendingPrefix);
        pendingPrefix = "";
        continue;
      }
    }
    cur += ch;
  }
  flush(pendingPrefix);
  return out.join("\n");
}
