// What the setup window still has to install, after "Not now" there.
import { ipc } from "../lib/ipc";
import { createStore } from "../lib/store";

export const setupStore = createStore<{ incomplete: boolean }>({ incomplete: false });

export async function checkSetup() {
  const { missing } = await ipc.setupStatus();
  setupStore.set({ incomplete: missing.length > 0 });
}
