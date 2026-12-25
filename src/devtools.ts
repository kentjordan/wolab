// Development-only handles used by the automation bridge for end-to-end tests.
import * as auth from "./state/auth";
import * as claude from "./state/claude";
import * as editor from "./state/editor";
import * as editorView from "./state/editorView";
import * as jupyter from "./state/jupyter";
import * as jupyterServer from "./state/jupyterServer";
import * as notebooks from "./state/notebooks";
import * as pythonSetup from "./state/pythonSetup";
import * as marimo from "./state/marimo";
import * as notebook from "./state/notebook";
import * as viz from "./state/viz";
import * as project from "./state/project";
import * as terminal from "./state/terminal";
import * as ui from "./state/ui";
import * as workspace from "./state/workspace";
import * as newProject from "./state/newProject";
import { ipc } from "./lib/ipc";
import { monaco } from "./lib/monaco";

export function installDevHooks() {
  (window as unknown as Record<string, unknown>).__an = {
    auth,
    claude,
    editor,
    editorView,
    jupyter,
    jupyterServer,
    notebooks,
    pythonSetup,
    marimo,
    notebook,
    viz,
    project,
    terminal,
    ui,
    workspace,
    newProject,
    ipc,
    monaco,
    sleep: (ms: number) => new Promise((r) => setTimeout(r, ms)),
    async waitFor<T>(fn: () => T | Promise<T>, timeoutMs = 30_000, intervalMs = 100): Promise<T> {
      const start = Date.now();
      for (;;) {
        const v = await fn();
        if (v) return v;
        if (Date.now() - start > timeoutMs) throw new Error(`waitFor timed out: ${fn.toString().slice(0, 120)}`);
        await new Promise((r) => setTimeout(r, intervalMs));
      }
    },
  };
}
