// What a new project will contain, as a tree like the one in the explorer.
import { FileIcon } from "./explorer/Explorer";

interface Dir {
  /** null: a file. */
  [name: string]: Dir | null;
}

interface Row {
  name: string;
  depth: number;
  isDir: boolean;
}

function treeOf(paths: string[]): Dir {
  const root: Dir = {};
  for (const path of paths) {
    const parts = path.split("/").filter(Boolean);
    let dir = root;
    parts.forEach((part, i) => {
      if (i === parts.length - 1 && !path.endsWith("/")) dir[part] = null;
      else dir = dir[part] ??= {};
    });
  }
  return root;
}

/** Folders first, like in the explorer. A folder with a single file takes one line. */
function rowsOf(dir: Dir, depth = 1): Row[] {
  return Object.entries(dir)
    .sort(([a, x], [b, y]) => Number(!x) - Number(!y) || (a.toLowerCase() < b.toLowerCase() ? -1 : 1))
    .flatMap(([name, inside]) => {
      if (!inside) return [{ name, depth, isDir: false }];
      const [first, ...more] = Object.entries(inside);
      if (first && !first[1] && !more.length) return [{ name: `${name}/${first[0]}`, depth, isDir: false }];
      return [{ name, depth, isDir: true }, ...rowsOf(inside, depth + 1)];
    });
}

export function ProjectFiles({ name, files, installs }: { name: string; files: string[]; installs?: string }) {
  const notes: Record<string, string | undefined> = {
    "AGENTS.md": "for all AI agents",
    "CLAUDE.md": "for Claude Code",
    ".venv": installs && `with ${installs}`,
  };
  return (
    <ul className="np-files" aria-label="Files of the new project">
      <li className="np-root">
        <FileIcon name={name} isDir open />
        <span>{name || "…"}</span>
      </li>
      {rowsOf(treeOf(files)).map((r) => (
        <li key={`${r.depth} ${r.name}`} style={{ paddingLeft: r.depth * 14 }}>
          <FileIcon name={r.name} isDir={r.isDir} open={r.isDir && r.name !== ".venv"} notebook={r.name === "notebook.py"} />
          <span>{r.name}</span>
          {notes[r.name] && <span className="np-note">{notes[r.name]}</span>}
        </li>
      ))}
    </ul>
  );
}
