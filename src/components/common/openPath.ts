import { ipc } from "../../lib/ipc";
import { isInside, join } from "../../lib/paths";
import { openFile } from "../../state/editor";
import { clearAgentTouched, projectStore, revealInTree } from "../../state/project";
import { notify } from "../../state/ui";

/** Open a project file given an absolute or project-relative path (optionally `path:line`). */
export async function openProjectPath(raw: string, line?: number) {
  const root = projectStore.get().root;
  if (!root) return;
  let target = raw.trim();
  let lineNo = line;
  const m = /^(.*?):(\d+)(?::\d+)?$/.exec(target);
  if (m) {
    target = m[1];
    lineNo = Number(m[2]);
  }
  const abs = target.startsWith("/") ? target : join(root, target.replace(/^\.\//, ""));
  if (!isInside(root, abs)) {
    notify("warning", "That file is outside the project", abs);
    return;
  }
  const stat = await ipc.stat(abs).catch(() => null);
  if (!stat?.exists) {
    notify("warning", "File not found", target);
    return;
  }
  if (stat.isDir) {
    await revealInTree(abs);
    return;
  }
  clearAgentTouched(abs);
  await openFile(abs, { line: lineNo });
  void revealInTree(abs);
}
