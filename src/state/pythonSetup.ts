// Installing packages into the project's environment, with progress. Creates the
// project's .venv first when it has none.
import { Channel, errorMessage, ipc, type SetupEvent } from "../lib/ipc";
import { createStore } from "../lib/store";
import { projectStore, refreshEnv } from "./project";

interface PythonSetupState {
  /** What is being installed right now ([] = only the environment). */
  packages: string[] | null;
  /** The current step, e.g. "Create .venv". */
  step: string;
  log: string[];
  /** The last setup that failed, until it is tried again. */
  failed: { packages: string[]; error: string } | null;
}

const IDLE: PythonSetupState = { packages: null, step: "", log: [], failed: null };
export const pythonSetupStore = createStore<PythonSetupState>(IDLE);

/** Resolves true when everything is installed. One setup runs at a time. */
export async function setUpPython(packages: string[]): Promise<boolean> {
  const { root } = projectStore.get();
  if (!root || pythonSetupStore.get().packages) return false;
  const current = () => projectStore.get().root === root;
  pythonSetupStore.set({ packages, step: "Starting…", log: [], failed: null });
  const channel = new Channel<SetupEvent>();
  channel.onmessage = (ev) => {
    if (!current()) return;
    if (ev.kind === "step") pythonSetupStore.set({ step: ev.label });
    else if (ev.kind === "log") pythonSetupStore.set((s) => ({ log: [...s.log.slice(-199), ev.line] }));
  };
  try {
    await ipc.pythonSetup(packages, channel);
    if (current()) await refreshEnv();
    pythonSetupStore.set({ packages: null });
    return current();
  } catch (err) {
    pythonSetupStore.set({ packages: null, failed: current() ? { packages, error: errorMessage(err) } : null });
    return false;
  }
}

/** The setup of this package is running / failed. */
export const isInstalling = (s: PythonSetupState, pkg: string) => !!s.packages?.includes(pkg);
export const installError = (s: PythonSetupState, pkg: string) => (s.failed?.packages.includes(pkg) ? s.failed.error : null);

// Another project: what failed there doesn't matter here.
let lastRoot: string | null = null;
projectStore.subscribe(() => {
  const { root } = projectStore.get();
  if (root === lastRoot) return;
  lastRoot = root;
  if (pythonSetupStore.get().failed) pythonSetupStore.set({ failed: null, log: [] });
});
