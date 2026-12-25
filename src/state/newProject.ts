// "New project" flow: pick a template, a name and a location; the backend
// creates the folder and its environment while the dialog shows progress.
import { Channel, errorMessage, ipc, type ProjectTemplate, type SetupEvent, type TemplateTools } from "../lib/ipc";
import { createStore, storage } from "../lib/store";
import { openProject } from "./workspace";

export interface TemplateInfo {
  id: ProjectTemplate;
  title: string;
  description: string;
  /** Folder name suggested for a new project. */
  baseName: string;
  /** What the template creates, shown in the dialog. */
  creates: string[];
}

export const TEMPLATES: TemplateInfo[] = [
  {
    id: "empty",
    title: "Empty project",
    description: "No code yet, only the files that guide AI agents.",
    baseName: "untitled-project",
    creates: [".gitignore", "AGENTS.md", "CLAUDE.md", ".claude"],
  },
  {
    id: "notebook",
    title: "marimo notebook",
    description: "A marimo notebook with its own .venv and marimo installed.",
    baseName: "untitled-notebook",
    creates: ["notebook.py", "pyproject.toml", ".gitignore", ".venv with marimo", "AGENTS.md", "CLAUDE.md", ".claude"],
  },
  {
    id: "jupyter",
    title: "Jupyter notebook",
    description: "A Jupyter notebook with its own .venv and ipykernel installed.",
    baseName: "untitled-jupyter",
    creates: ["notebook.ipynb", "pyproject.toml", ".gitignore", ".venv with ipykernel", "AGENTS.md", "CLAUDE.md", ".claude"],
  },
  {
    id: "python",
    title: "Empty Python",
    description: "A Python project with main.py and a virtual environment.",
    baseName: "untitled-python",
    creates: ["main.py", "pyproject.toml", ".gitignore", ".venv", "AGENTS.md", "CLAUDE.md", ".claude"],
  },
];

export interface SetupStep {
  id: string;
  label: string;
  state: "running" | "done" | "failed";
}

interface NewProjectState {
  template: ProjectTemplate | null;
  phase: "form" | "creating" | "setup-failed";
  steps: SetupStep[];
  log: string[];
  error: string | null;
  /** Created folder, when environment setup failed. */
  created: { root: string } | null;
  tools: TemplateTools | null;
}

const initial: NewProjectState = { template: null, phase: "form", steps: [], log: [], error: null, created: null, tools: null };

export const newProjectStore = createStore<NewProjectState>(initial);

const PARENT_KEY = "an.newProject.parent";

export function templateInfo(id: ProjectTemplate): TemplateInfo {
  return TEMPLATES.find((t) => t.id === id) ?? TEMPLATES[0];
}

export function openNewProject(template: ProjectTemplate) {
  newProjectStore.set({ ...initial, template, tools: newProjectStore.get().tools });
  if (!newProjectStore.get().tools) {
    void ipc
      .projectTemplateTools()
      .then((tools) => newProjectStore.set({ tools }))
      .catch(() => undefined);
  }
}

export function closeNewProject() {
  if (newProjectStore.get().phase === "creating") return;
  newProjectStore.set({ ...initial, tools: newProjectStore.get().tools });
}

export function rememberedParent(): string | null {
  return storage.get<string | null>(PARENT_KEY, null);
}

export function suggestName(parent: string, template: ProjectTemplate): Promise<string> {
  return ipc.suggestProjectName(parent, templateInfo(template).baseName).catch(() => templateInfo(template).baseName);
}

/** Validation message for a project name, or null when it's fine. */
export function nameProblem(name: string): string | null {
  const n = name.trim();
  if (!n) return "Enter a project name.";
  if (n === "." || n === ".." || /[/\\:\0]/.test(n)) return "A project name can't contain / \\ or : characters.";
  if (n.length > 100) return "The project name is too long.";
  return null;
}

export async function createProject(parent: string, name: string) {
  const { template } = newProjectStore.get();
  if (!template) return;
  newProjectStore.set({ phase: "creating", steps: [], log: [], error: null, created: null });

  const channel = new Channel<SetupEvent>();
  channel.onmessage = (ev) => {
    const s = newProjectStore.get();
    if (ev.kind === "step") {
      newProjectStore.set({ steps: [...s.steps, { id: ev.id, label: ev.label, state: "running" }] });
    } else if (ev.kind === "stepDone") {
      newProjectStore.set({ steps: s.steps.map((st) => (st.id === ev.id ? { ...st, state: "done" } : st)) });
    } else {
      const log = s.log.length > 400 ? [...s.log.slice(-300), ev.line] : [...s.log, ev.line];
      newProjectStore.set({ log });
    }
  };

  try {
    const created = await ipc.createProject(parent, name.trim(), template, channel);
    storage.set(PARENT_KEY, parent);
    if (created.setupError) {
      newProjectStore.set((s) => ({
        phase: "setup-failed",
        error: created.setupError,
        created: { root: created.root },
        steps: s.steps.map((st) => (st.state === "running" ? { ...st, state: "failed" } : st)),
      }));
      return;
    }
    newProjectStore.set({ ...initial, tools: newProjectStore.get().tools });
    await openProject(created.root);
  } catch (err) {
    // Nothing was created (invalid name, existing folder, permissions).
    newProjectStore.set((s) => ({
      phase: "form",
      error: errorMessage(err),
      steps: s.steps.map((st) => (st.state === "running" ? { ...st, state: "failed" } : st)),
    }));
  }
}

/** Open a project whose environment setup failed (the user can fix it later). */
export async function openCreatedAnyway() {
  const { created } = newProjectStore.get();
  if (!created) return;
  newProjectStore.set({ ...initial, tools: newProjectStore.get().tools });
  await openProject(created.root);
}
