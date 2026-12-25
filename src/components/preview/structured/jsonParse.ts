// JSON parsing with precise error locations (WebKit's JSON.parse errors carry
// no position) and a lenient JSONC fallback (comments, trailing commas).

export interface ParseFailure {
  message: string;
  offset: number;
  line: number;
  column: number;
}

export type JsonParseResult =
  | { ok: true; value: unknown; jsonc: boolean }
  | { ok: false; error: ParseFailure };

export function offsetToLineCol(text: string, offset: number): { line: number; column: number } {
  let line = 1;
  let lineStart = 0;
  const end = Math.min(offset, text.length);
  for (let i = 0; i < end; i++) {
    if (text.charCodeAt(i) === 10) {
      line++;
      lineStart = i + 1;
    }
  }
  return { line, column: end - lineStart + 1 };
}

class Fail {
  pos: number;
  msg: string;
  constructor(pos: number, msg: string) {
    this.pos = pos;
    this.msg = msg;
  }
}

const NUM = /-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?/y;

/** Finds the first syntax error in `s` (strict JSON). */
export function locateJsonError(s: string): { pos: number; msg: string } | null {
  let i = 0;
  const n = s.length;
  const ws = () => {
    while (i < n) {
      const c = s.charCodeAt(i);
      if (c === 32 || c === 9 || c === 10 || c === 13) i++;
      else break;
    }
  };
  const describe = () => (i >= n ? "end of input" : JSON.stringify(s[i]));
  const fail = (msg: string): never => {
    throw new Fail(i, msg);
  };
  const str = () => {
    i++; // opening quote
    while (i < n) {
      const c = s.charCodeAt(i);
      if (c === 34) {
        i++;
        return;
      }
      if (c === 92) {
        const e = s[i + 1];
        if (e === "u") {
          if (!/^[0-9a-fA-F]{4}$/.test(s.slice(i + 2, i + 6))) {
            i += 2;
            fail("Invalid \\u escape in string");
          }
          i += 6;
          continue;
        }
        if (e === undefined || !'"\\/bfnrt'.includes(e)) {
          i++;
          fail(`Invalid escape sequence \\${e ?? ""}`);
        }
        i += 2;
        continue;
      }
      if (c < 0x20) fail("Unescaped control character in string");
      i++;
    }
    fail("Unterminated string");
  };
  const value = (depth: number) => {
    if (depth > 5000) fail("Nesting too deep");
    ws();
    const c = s[i];
    if (c === "{") {
      i++;
      ws();
      if (s[i] === "}") {
        i++;
        return;
      }
      for (;;) {
        ws();
        if (s[i] !== '"') fail(`Expected a property name in double quotes but found ${describe()}`);
        str();
        ws();
        if (s[i] !== ":") fail(`Expected ':' after property name but found ${describe()}`);
        i++;
        value(depth + 1);
        ws();
        if (s[i] === ",") {
          i++;
          ws();
          if (s[i] === "}") fail("Trailing comma before '}'");
          continue;
        }
        if (s[i] === "}") {
          i++;
          return;
        }
        fail(`Expected ',' or '}' but found ${describe()}`);
      }
    }
    if (c === "[") {
      i++;
      ws();
      if (s[i] === "]") {
        i++;
        return;
      }
      for (;;) {
        value(depth + 1);
        ws();
        if (s[i] === ",") {
          i++;
          ws();
          if (s[i] === "]") fail("Trailing comma before ']'");
          continue;
        }
        if (s[i] === "]") {
          i++;
          return;
        }
        fail(`Expected ',' or ']' but found ${describe()}`);
      }
    }
    if (c === '"') return str();
    if (c === "-" || (c >= "0" && c <= "9")) {
      NUM.lastIndex = i;
      const m = NUM.exec(s);
      if (!m) fail("Invalid number");
      i += m![0].length;
      return;
    }
    for (const lit of ["true", "false", "null"]) {
      if (s.startsWith(lit, i)) {
        i += lit.length;
        return;
      }
    }
    if (i >= n) fail("Unexpected end of input");
    if (c === "/") fail("Comments are not allowed in JSON");
    if (c === "'") fail("Strings must use double quotes");
    fail(`Unexpected token ${describe()}`);
  };
  try {
    value(0);
    ws();
    if (i < n) fail(`Unexpected ${describe()} after the JSON value`);
    return null;
  } catch (e) {
    if (e instanceof Fail) return { pos: e.pos, msg: e.msg };
    return { pos: 0, msg: e instanceof Error ? e.message : String(e) };
  }
}

/** Replaces comments with spaces and drops trailing commas (positions preserved). */
export function stripJsonc(s: string): string {
  const out = s.split("");
  const n = s.length;
  let i = 0;
  while (i < n) {
    const c = s[i];
    if (c === '"') {
      i++;
      while (i < n && s[i] !== '"') i += s[i] === "\\" ? 2 : 1;
      i++;
    } else if (c === "/" && s[i + 1] === "/") {
      while (i < n && s[i] !== "\n") out[i++] = " ";
    } else if (c === "/" && s[i + 1] === "*") {
      out[i++] = " ";
      out[i++] = " ";
      while (i < n && !(s[i] === "*" && s[i + 1] === "/")) {
        if (s[i] !== "\n") out[i] = " ";
        i++;
      }
      if (i < n) {
        out[i++] = " ";
        out[i++] = " ";
      }
    } else if (c === ",") {
      let j = i + 1;
      while (j < n && /\s/.test(s[j])) j++;
      // Look past comments too (they are blanked later in the scan).
      if (s[j] === "}" || s[j] === "]") out[i] = " ";
      i++;
    } else {
      i++;
    }
  }
  return out.join("");
}

export function parseJson(text: string): JsonParseResult {
  const src = text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
  try {
    return { ok: true, value: JSON.parse(src), jsonc: false };
  } catch {
    /* locate below */
  }
  const err = locateJsonError(src);
  if (/\/[/*]|,\s*[}\]]/.test(src)) {
    try {
      // Second pass removes trailing commas that were followed by comments.
      return { ok: true, value: JSON.parse(stripJsonc(stripJsonc(src))), jsonc: true };
    } catch {
      /* report the strict error */
    }
  }
  const pos = err?.pos ?? 0;
  const { line, column } = offsetToLineCol(src, pos);
  return { ok: false, error: { message: err?.msg ?? "Invalid JSON", offset: pos, line, column } };
}
