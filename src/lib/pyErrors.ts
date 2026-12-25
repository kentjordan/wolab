// Turns Python errors into something a person can read: where it happened, in
// their own code first, and what it means in plain words. Understands CPython
// tracebacks (marimo) and IPython's colored ones (Jupyter kernels).

export interface ErrorFrame {
  where: "cell" | "project" | "library";
  /** marimo cell id or Jupyter execution count, for frames in a cell. */
  cell: string | null;
  /** Path as Python printed it. */
  file: string;
  line: number | null;
  /** Null at the top level of a cell or module. */
  func: string | null;
  code: string | null;
  /** Columns of the failing part within `code`. */
  mark: [number, number] | null;
}

export interface PyException {
  name: string;
  message: string;
  frames: ErrorFrame[];
  /** How it relates to the exception before it in the chain. */
  after: "cause" | "context" | null;
}

export interface Explanation {
  /** One line. `backticks` mark code. */
  title: string;
  hint?: string;
  /** Rest of a long message. */
  detail?: string;
}

export interface ErrorContext {
  engine: "marimo" | "jupyter";
  /** Project folder: separates the user's own files from libraries. */
  root: string | null;
  /** Folder that relative paths start from, for display. */
  cwd?: string;
  /** Another cell that defines a name, if there is one. */
  definedElsewhere?: (name: string) => boolean;
  /** Command that installs a package in the project's environment. */
  installCommand?: (pkg: string) => string;
}

// ---------------------------------------------------------------------------
// Parsing
// ---------------------------------------------------------------------------

// eslint-disable-next-line no-control-regex
const ANSI = /\x1b\[([0-9;?]*)[ -/]*([@-~])/g;

/** Plain text of a line, plus the columns IPython highlighted (background color). */
function plainLine(line: string): { text: string; mark: [number, number] | null } {
  let text = "";
  let on = false;
  let start = -1;
  let end = -1;
  let last = 0;
  const add = (part: string) => {
    if (on && part) {
      if (start < 0) start = text.length;
      end = text.length + part.length;
    }
    text += part;
  };
  for (const m of line.matchAll(ANSI)) {
    add(line.slice(last, m.index));
    last = m.index + m[0].length;
    if (m[2] !== "m") continue;
    for (const code of m[1].split(";")) {
      if (/^4[0-7]$/.test(code)) on = true;
      else if (code === "49" || code === "0" || code === "") on = false;
    }
  }
  add(line.slice(last));
  return { text, mark: start >= 0 ? [start, end] : null };
}

const CPYTHON_FRAME = /^\s*File "(.+?)", line (\d+)(?:, in (.+?))?\s*$/;
const IPY_CELL_FRAME = /^\s*Cell In\s?\[(\d+)\],? line (\d+)(?:, in (.+?))?\s*$/;
const IPY_FILE_FRAME = /^\s*File (.+?):(\d+)(?:, in (.+?))?\s*$/;
/** marimo reports syntax errors as "line 3" followed by the code. */
const MARIMO_SYNTAX_FRAME = /^line (\d+)\s*$/;
const EXCEPTION = /^([A-Za-z_][\w.]*)(?::\s?(.*))?$/;
const CAUSE = /^The above exception was the direct cause of/;
const CONTEXT = /^During handling of the above exception/;
const isLink = (text: string) => CAUSE.test(text) || CONTEXT.test(text);
const MARIMO_CELL_FILE = /__marimo__cell_(.+?)_\.py$/;

const homeOf = (root: string | null) => /^(\/Users\/[^/]+|\/home\/[^/]+)/.exec(root ?? "")?.[1] ?? null;

/** Absolute path of a file as printed (IPython shortens the home folder to ~). */
export function absolutePath(file: string, root: string | null): string {
  const home = homeOf(root);
  return file.startsWith("~/") && home ? home + file.slice(1) : file;
}

function classify(file: string, root: string | null): Pick<ErrorFrame, "where" | "cell"> {
  const cell = MARIMO_CELL_FILE.exec(file);
  if (cell) return { where: "cell", cell: cell[1] };
  if (/\/ipykernel_\d+\/\d+\.py$/.test(file)) return { where: "cell", cell: null };
  const path = absolutePath(file, root);
  const inside = !!root && path.startsWith(`${root}/`);
  if (inside && !/\/(site-packages|\.venv|venv|node_modules)\//.test(path)) return { where: "project", cell: null };
  return { where: "library", cell: null };
}

/** "ratio(a, b)" -> "ratio"; module level -> null. */
function funcName(raw: string | undefined): string | null {
  if (!raw) return null;
  const name = raw.replace(/\(.*$/, "").trim();
  return !name || name === "<module>" || /^<cell line/.test(name) ? null : name;
}

function withCode(frame: ErrorFrame, body: { text: string; mark: [number, number] | null }[]): ErrorFrame {
  // IPython: numbered context lines, an arrow marks the failing one.
  for (const { text, mark } of body) {
    const m = /^(-+> ?\d+ ?)(\s*)(.*)$/.exec(text);
    if (!m) continue;
    const offset = m[1].length + m[2].length;
    return { ...frame, code: m[3].trimEnd() || null, mark: mark ? clampMark([mark[0] - offset, mark[1] - offset], m[3]) : null };
  }
  // CPython: the code, then ~~~^^^ under the failing part.
  const i = body.findIndex((b) => b.text.trim() && !/^[\s~^]+$/.test(b.text));
  if (i < 0) return frame;
  const code = body[i].text.trim();
  const indent = body[i].text.length - body[i].text.trimStart().length;
  const next = body[i + 1]?.text ?? "";
  const marker = /^[\s~^]*[~^][\s~^]*$/.test(next) ? next.trimEnd() : "";
  const start = marker.search(/[~^]/);
  return { ...frame, code, mark: marker ? clampMark([start - indent, marker.length - indent], code) : null };
}

/** Drops marks that say nothing (the whole line) or fall outside it. */
function clampMark([start, end]: [number, number], code: string): [number, number] | null {
  const a = Math.max(0, start);
  const b = Math.min(Math.max(end, a + 1), code.trimEnd().length + 1);
  return a >= b || (a === 0 && b >= code.trimEnd().length) ? null : [a, b];
}

/** All exceptions in a traceback, the one that was finally raised last. */
export function parseTraceback(raw: string, root: string | null): PyException[] {
  const lines = raw.replace(/\r/g, "").split("\n").map(plainLine);
  const header = (text: string): ErrorFrame | null => {
    let m = CPYTHON_FRAME.exec(text);
    if (m) return { ...classify(m[1], root), file: m[1], line: Number(m[2]), func: funcName(m[3]), code: null, mark: null };
    m = IPY_CELL_FRAME.exec(text);
    if (m) return { where: "cell", cell: m[1], file: "", line: Number(m[2]), func: funcName(m[3]), code: null, mark: null };
    m = IPY_FILE_FRAME.exec(text);
    if (m) return { ...classify(m[1], root), file: m[1], line: Number(m[2]), func: funcName(m[3]), code: null, mark: null };
    m = MARIMO_SYNTAX_FRAME.exec(text);
    return m ? { where: "cell", cell: null, file: "", line: Number(m[1]), func: null, code: null, mark: null } : null;
  };

  const chain: PyException[] = [];
  let frames: ErrorFrame[] = [];
  let after: PyException["after"] = null;
  let i = 0;
  while (i < lines.length) {
    const { text } = lines[i];
    const frame = header(text);
    if (frame) {
      const body = [];
      for (i++; i < lines.length; i++) {
        const t = lines[i].text;
        if (header(t) || EXCEPTION.test(t) || isLink(t)) break;
        body.push(lines[i]);
      }
      frames.push(withCode(frame, body));
      continue;
    }
    const m = EXCEPTION.exec(text);
    if (m) {
      const message = [m[2] ?? ""];
      for (i++; i < lines.length && !isLink(lines[i].text); i++) message.push(lines[i].text);
      chain.push({ name: m[1], message: message.join("\n").trim(), frames, after });
      frames = [];
      after = null;
      continue;
    }
    if (isLink(text)) after = CAUSE.test(text) ? "cause" : "context";
    i++;
  }
  return chain;
}

/** The library a frame belongs to ("pandas", "json"), or a loose file's name. */
export function libraryName(file: string): string {
  const m = /site-packages\/([^/]+)/.exec(file) ?? /\/python3(?:\.\d+)?\/([^/]+)/.exec(file);
  const name = m?.[1] ?? (/^[/~]/.test(file) ? (file.split("/").pop() ?? file) : file.split("/")[0]);
  return m || !/^[/~]/.test(file) ? name.replace(/\.(py|pyx|pxi|so)$/, "") : name;
}

/** The traceback with readable locations instead of temp files and long paths. */
export function cleanTraceback(raw: string, root: string | null, cellLabel: (cell: string) => string): string {
  let out = raw
    .replace(/File "[^"\n]*__marimo__cell_([^"\n]+?)_\.py"/g, (_, id: string) => cellLabel(id))
    .replace(/(?:~|\/)[^\s":]*\/site-packages\//g, "")
    .replace(/(?:~|\/)[^\s":]*\/lib\/python3(?:\.\d+)?\//g, "");
  if (root) {
    const home = homeOf(root);
    out = out.split(`${root}/`).join("");
    if (home) {
      out = out.split(`~${root.slice(home.length)}/`).join("");
      out = out.split(`${home}/`).join("~/");
    }
  }
  return out.replace(/^\n+/, "").trimEnd();
}

// ---------------------------------------------------------------------------
// Plain-language explanations
// ---------------------------------------------------------------------------

/** Packages whose import name differs from the name to install. */
const PACKAGE_NAMES: Record<string, string> = {
  cv2: "opencv-python",
  sklearn: "scikit-learn",
  skimage: "scikit-image",
  PIL: "pillow",
  yaml: "pyyaml",
  bs4: "beautifulsoup4",
  dotenv: "python-dotenv",
  dateutil: "python-dateutil",
  Crypto: "pycryptodome",
  serial: "pyserial",
  docx: "python-docx",
  pptx: "python-pptx",
  fitz: "pymupdf",
  psycopg2: "psycopg2-binary",
};

const code = (s: string) => `\`${s.replace(/`/g, "'")}\``;
const unquote = (s: string) => s.replace(/^(['"])([\s\S]*)\1$/, "$2");

type Rule = [name: RegExp, message: RegExp, explain: (m: RegExpExecArray, ctx: ErrorContext, exc: PyException) => Explanation];

const RULES: Rule[] = [
  [
    /^(NameError|UnboundLocalError)$/,
    /^name '(.+?)' is not defined(?:\. Did you mean: '(.+?)'\?)?/,
    (m, ctx, exc) => {
      const last = exc.frames[exc.frames.length - 1];
      const title = `${code(m[1])} is not defined`;
      if (m[2]) return { title, hint: `Did you mean ${code(m[2])}?` };
      if (last && last.where !== "cell") return { title, hint: "Import or define it before this line, or check the spelling." };
      if (ctx.definedElsewhere?.(m[1])) return { title, hint: "Another cell defines it. Run that cell first, then run this one again." };
      if (ctx.engine === "marimo") return { title, hint: "No cell in this notebook defines it. Define it in a cell, or check the spelling." };
      return { title, hint: "Run the cell that defines it first, or check the spelling." };
    },
  ],
  [
    /^UnboundLocalError$/,
    /variable '(.+?)'/,
    (m) => ({ title: `${code(m[1])} is used before it has a value`, hint: "The function assigns it later, or only in a branch that did not run." }),
  ],
  [
    /^ModuleNotFoundError$/,
    /^No module named '(.+?)'/,
    (m, ctx) => {
      const top = m[1].split(".")[0];
      const pkg = PACKAGE_NAMES[top] ?? top;
      const install = ctx.installCommand?.(pkg) ?? `pip install ${pkg}`;
      return { title: `Python can't find the module ${code(m[1])}`, hint: `If it is a package, install it in the terminal with ${code(install)}, then run this cell again.` };
    },
  ],
  [/^ImportError$/, /^cannot import name '(.+?)' from '(.+?)'(?:.*?Did you mean: '(.+?)'\?)?/s, (m) => ({ title: `${code(m[2])} has no ${code(m[1])} to import`, hint: m[3] ? `Did you mean ${code(m[3])}?` : "Check the spelling and the installed version." })],
  [
    /^KeyError$/,
    /^([\s\S]+)$/,
    (m, _ctx, exc) => {
      const pandas = exc.frames.some((f) => f.where === "library" && libraryName(f.file) === "pandas");
      return pandas
        ? { title: `The table has no column or label ${code(unquote(m[1]))}`, hint: `Check the spelling. ${code(".columns")} lists the names that exist.` }
        : { title: `The key ${code(unquote(m[1]))} doesn't exist`, hint: `Check the spelling, or use ${code(".get(…)")} if it can be missing.` };
    },
  ],
  [/^IndexError$/, /^(list|tuple|string) (?:assignment )?index out of range/, (m) => ({ title: `That position doesn't exist in the ${m[1]}`, hint: `The ${m[1]} has fewer items than the index asks for. Counting starts at 0.` })],
  [/^ZeroDivisionError$/, /./, () => ({ title: "Division by zero", hint: "The number on the right side of the division was 0." })],
  [
    /^(FileNotFoundError|OSError)$/,
    /No such file or directory: (['"])(.+?)\1/,
    (m, ctx) => ({
      title: `${code(m[2])} doesn't exist`,
      hint: m[2].startsWith("/") || m[2].startsWith("~") ? "Check the path and the file name." : `Check the name. Relative paths start from ${ctx.cwd ? code(ctx.cwd) : "the kernel's folder"}.`,
    }),
  ],
  [/^PermissionError$/, /: (['"])(.+?)\1/, (m) => ({ title: `Not allowed to open ${code(m[2])}`, hint: "Check the file's permissions, or whether another app has locked it." })],
  [/^IsADirectoryError$/, /: (['"])(.+?)\1/, (m) => ({ title: `${code(m[2])} is a folder, not a file` })],
  [/^AttributeError$/, /^'NoneType' object has no attribute '(.+?)'/, (m) => ({ title: `Can't use ${code(`.${m[1]}`)} on an empty value (${code("None")})`, hint: "An earlier step returned nothing. Check what the value before the dot is." })],
  [/^AttributeError$/, /^'(.+?)' object has no attribute '(.+?)'(?:.*?Did you mean: '(.+?)'\?)?/s, (m) => ({ title: `${code(m[1])} has no ${code(`.${m[2]}`)}`, hint: m[3] ? `Did you mean ${code(`.${m[3]}`)}?` : undefined })],
  [/^AttributeError$/, /^module '(.+?)' has no attribute '(.+?)'(?:.*?Did you mean: '(.+?)'\?)?/s, (m) => ({ title: `The module ${code(m[1])} has no ${code(m[2])}`, hint: m[3] ? `Did you mean ${code(m[3])}?` : "Check the spelling and the installed version." })],
  [/^TypeError$/, /^unsupported operand type\(s\) for (.+?): '(.+?)' and '(.+?)'/, (m) => ({ title: `Can't use ${code(m[1])} between ${code(m[2])} and ${code(m[3])}`, hint: "Convert one of the values so both have a matching type." })],
  [/^TypeError$/, /^can only concatenate str \(not "(.+?)"\) to str/, (m) => ({ title: `Can't join text and ${code(m[1])}`, hint: `Convert the value with ${code("str(…)")} first.` })],
  [/^TypeError$/, /^'NoneType' object is not (subscriptable|iterable|callable)/, () => ({ title: `A value is empty (${code("None")})`, hint: "An earlier step returned nothing, so there is nothing to use here." })],
  [
    /^TypeError$/,
    /^'(.+?)' object is not (subscriptable|iterable|callable)/,
    (m) => ({ title: `${code(m[1])} can't be ${{ subscriptable: `indexed with ${code("[…]")}`, iterable: "looped over", callable: "called like a function" }[m[2] as "iterable"]}` }),
  ],
  [/^TypeError$/, /^(\S+)\(\) missing \d+ required (?:positional|keyword-only) arguments?: (.+)$/, (m) => ({ title: `${code(`${m[1]}()`)} needs more arguments: ${m[2].replace(/'(.+?)'/g, (_, a: string) => code(a))}` })],
  [/^TypeError$/, /^(\S+)\(\) got an unexpected keyword argument '(.+?)'(?:.*?Did you mean '(.+?)'\?)?/s, (m) => ({ title: `${code(`${m[1]}()`)} has no argument named ${code(m[2])}`, hint: m[3] ? `Did you mean ${code(m[3])}?` : undefined })],
  [/^TypeError$/, /^(\S+)\(\) takes (.+?) positional arguments? but (\d+) (?:was|were) given/, (m) => ({ title: `${code(`${m[1]}()`)} got too many arguments`, hint: `It takes ${m[2]}, but was given ${m[3]}.` })],
  [/^ValueError$/, /^invalid literal for int\(\) with base \d+: ([\s\S]+)/, (m) => ({ title: `${code(m[1])} is not a whole number`, hint: `${code("int(…)")} needs digits only.` })],
  [/^ValueError$/, /^could not convert string to float: ([\s\S]+)/, (m) => ({ title: `${code(m[1])} is not a number` })],
  [/^ValueError$/, /^The truth value of (?:a|an) (\w+)/, () => ({ title: "Many values can't be used as a single true or false", hint: `Combine conditions with ${code("&")} and ${code("|")}, or reduce them with ${code(".any()")} or ${code(".all()")}.` })],
  [/^ValueError$/, /^(?:not enough|too many) values to unpack \(expected (.+?)(?:, got (\d+))?\)/, (m) => ({ title: "The number of names and values doesn't match", hint: `${m[1]} expected${m[2] ? `, ${m[2]} given` : ", more given"}.` })],
  [/^JSONDecodeError$/, /^([\s\S]+?)(?:: line (\d+) column (\d+) \(char \d+\))?$/, (m) => ({ title: "This text isn't valid JSON", hint: `${m[1]}${m[2] ? ` (line ${m[2]}, column ${m[3]})` : ""}.` })],
  [/^AssertionError$/, /^$/, () => ({ title: "A check failed", hint: `The condition after ${code("assert")} was false.` })],
  [/^KeyboardInterrupt$/, /^/, () => ({ title: "Stopped", hint: "You interrupted this cell while it was running." })],
  [/^SystemExit$/, /^(.*)/s, (m) => ({ title: "The code asked Python to exit", hint: `${m[1] ? `Exit code ${m[1]}. ` : ""}The notebook's kernel keeps running.` })],
  [/^MemoryError$/, /^/, () => ({ title: "Python ran out of memory", hint: "Work with less data at once, or restart the kernel to free memory." })],
  [/^RecursionError$/, /^/, () => ({ title: "A function kept calling itself", hint: "Check the condition that should end the recursion." })],
  [/^(ConnectionError|ConnectionRefusedError|URLError|ConnectError|gaierror)$/, /^([\s\S]+)$/, (m) => ({ title: "Couldn't connect", hint: "Check the address and your connection.", detail: m[1] })],
  // Syntax errors.
  [/^SyntaxError$/, /^'([([{])' was never closed/, (m) => ({ title: `This ${code(m[1])} is never closed` })],
  [/^SyntaxError$/, /^unmatched '(.)'/, (m) => ({ title: `This ${code(m[1])} has no opening bracket` })],
  [/^SyntaxError$/, /^unterminated (?:triple-quoted |f-)?(?:f-)?string literal/, () => ({ title: "This text is missing its closing quote" })],
  [/^SyntaxError$/, /^expected '(.+?)'/, (m) => ({ title: `A ${code(m[1])} is missing here` })],
  [/^SyntaxError$/, /^invalid syntax\. (.+)/s, (m) => ({ title: "Python can't read this line", hint: m[1] })],
  [/^SyntaxError$/, /^invalid syntax/, () => ({ title: "Python can't read this line" })],
  [/^SyntaxError$/, /^Missing parentheses in call to '(.+?)'/, (m) => ({ title: `${code(m[1])} needs parentheses`, hint: `Write ${code(`${m[1]}(…)`)}.` })],
  [/^IndentationError$/, /^expected an indented block after (.+)/, (m) => ({ title: "This line needs to be indented", hint: `It belongs to the ${m[1].replace(/'(.+?)'/g, (_, a: string) => code(a))}.` })],
  [/^IndentationError$/, /^unexpected indent/, () => ({ title: "This line is indented too far" })],
  [/^(IndentationError|TabError)$/, /./, () => ({ title: "The indentation doesn't line up", hint: "Lines in the same block need the same number of spaces." })],
];

/** What went wrong, in plain words. Unknown errors keep Python's own message. */
export function explainError(exc: PyException, ctx: ErrorContext): Explanation {
  const name = exc.name.split(".").pop() ?? exc.name;
  // "'(' was never closed (1234.py, line 1)": the location is shown separately.
  const message = exc.message.replace(/ \(\S+\.py, line \d+\)$/, "").replace(/ \(detected at line \d+\)$/, "").trim();
  for (const [byName, byMessage, explain] of RULES) {
    if (!byName.test(name)) continue;
    const m = byMessage.exec(message);
    if (m) return explain(m, ctx, exc);
  }
  if (!message) return { title: name };
  const [first, ...rest] = message.split("\n");
  return { title: first.trim(), detail: rest.join("\n").trim() || undefined };
}
