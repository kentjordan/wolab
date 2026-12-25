// Terminal text from kernels: ANSI colors to safe HTML spans, and carriage
// returns.

const COLORS = ["black", "red", "green", "yellow", "blue", "magenta", "cyan", "white"];

// eslint-disable-next-line no-control-regex
const ESCAPES = /\x1b\[[0-9;?]*[ -/]*[@-~]/g;

export function stripAnsi(text: string): string {
  return text.replace(ESCAPES, "");
}

/** Carriage returns overwrite the current line (progress bars). */
export function overwriteLines(text: string): string {
  if (!text.includes("\r")) return text;
  return text
    .split("\n")
    .map((line) => {
      const parts = line.split("\r");
      const tail = parts[parts.length - 1];
      if (tail) return tail;
      // Ends with "\r": stays visible until the next write replaces it.
      const shown = parts.filter(Boolean).pop();
      return shown ? `${shown}\r` : "";
    })
    .join("\n");
}

function escapeHtml(s: string) {
  return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

export function ansiToHtml(input: string): string {
  let fg: string | null = null;
  let bg: string | null = null;
  let bold = false;
  let out = "";
  // eslint-disable-next-line no-control-regex
  const re = /\x1b\[([0-9;]*)m|\x1b\[[0-9;?]*[ -/]*[@-~]/g;
  let last = 0;
  const flush = (text: string) => {
    if (!text) return;
    const cls = [fg && `ansi-${fg}`, bg && `ansi-bg-${bg}`, bold && "ansi-bold"].filter(Boolean).join(" ");
    out += cls ? `<span class="${cls}">${escapeHtml(text)}</span>` : escapeHtml(text);
  };
  for (let m = re.exec(input); m; m = re.exec(input)) {
    flush(input.slice(last, m.index));
    last = re.lastIndex;
    if (m[1] === undefined) continue; // not a color code
    const codes = m[1] === "" ? [0] : m[1].split(";").map(Number);
    for (let i = 0; i < codes.length; i++) {
      const c = codes[i];
      if (c === 0) {
        fg = bg = null;
        bold = false;
      } else if (c === 1) bold = true;
      else if (c === 22) bold = false;
      else if (c >= 30 && c <= 37) fg = COLORS[c - 30];
      else if (c >= 90 && c <= 97) fg = `bright-${COLORS[c - 90]}`;
      else if (c === 39) fg = null;
      else if (c >= 40 && c <= 47) bg = COLORS[c - 40];
      else if (c === 49) bg = null;
      else if (c === 38 || c === 48) i += codes[i + 1] === 5 ? 2 : 4; // 256/true color: skip
    }
  }
  flush(input.slice(last));
  return out;
}
