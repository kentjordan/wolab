import { basename, extname } from "./paths";

const BY_EXT: Record<string, string> = {
  py: "python",
  pyi: "python",
  pyw: "python",
  json: "json",
  jsonc: "json",
  ipynb: "json",
  toml: "ini",
  lock: "ini",
  cfg: "ini",
  ini: "ini",
  yaml: "yaml",
  yml: "yaml",
  md: "markdown",
  markdown: "markdown",
  txt: "plaintext",
  rst: "restructuredtext",
  js: "javascript",
  mjs: "javascript",
  cjs: "javascript",
  jsx: "javascript",
  ts: "typescript",
  tsx: "typescript",
  html: "html",
  htm: "html",
  css: "css",
  scss: "scss",
  sh: "shell",
  bash: "shell",
  zsh: "shell",
  sql: "sql",
  rs: "rust",
  r: "r",
  xml: "xml",
  csv: "plaintext",
  env: "shell",
};

const BY_NAME: Record<string, string> = {
  Dockerfile: "dockerfile",
  Makefile: "shell",
  ".gitignore": "shell",
  ".env": "shell",
  ".python-version": "plaintext",
};

export function languageForPath(path: string): string {
  const name = basename(path);
  if (BY_NAME[name]) return BY_NAME[name];
  if (name.startsWith(".env")) return "shell";
  return BY_EXT[extname(path)] ?? "plaintext";
}

/** Editor language for the language a Jupyter kernel reports. */
export function monacoLanguage(language: string): string {
  const known: Record<string, string> = { python: "python", ipython: "python", r: "r", julia: "julia", bash: "shell", zsh: "shell", sh: "shell", javascript: "javascript", typescript: "typescript", rust: "rust", sql: "sql", scala: "scala", kotlin: "kotlin", java: "java", "c++": "cpp", "c#": "csharp", go: "go", ruby: "ruby" };
  return known[language] ?? "plaintext";
}

export function isPython(path: string): boolean {
  return languageForPath(path) === "python";
}

/** How long a notebook file may be incomplete, in ms: someone may be writing it. */
export const REWRITE_TIME = 4000;

/** A marimo notebook is a Python file that builds a `marimo.App`. */
export function isMarimoSource(content: string): boolean {
  return /^\s*import marimo\b/m.test(content) && /\bmarimo\.App\s*\(/.test(content);
}

export function marimoTemplate(marimoVersion?: string | null): string {
  const version = marimoVersion?.match(/\d+\.\d+\.\d+/)?.[0] ?? "0.26.1";
  return `import marimo

__generated_with = "${version}"
app = marimo.App(width="medium")


@app.cell
def _():
    import marimo as mo
    return (mo,)


@app.cell
def _(mo):
    mo.md(r"""
    # New notebook

    Edit cells here, or ask Claude Code to add analysis to this notebook.
    """)
    return


if __name__ == "__main__":
    app.run()
`;
}

export function formatBytes(n: number): string {
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / (1024 * 1024)).toFixed(1)} MB`;
}
