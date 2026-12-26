// The window has one size for the start screen and one for a project. Both stay as the user leaves them.
import { getCurrentWindow } from "@tauri-apps/api/window";
import { ipc } from "./ipc";
import { storage } from "./store";

/** Gives the window the size for one of the two and keeps it when the user changes it, until `stop`. */
export function fitWindow(inProject: boolean): { done: Promise<void>; stop: () => void } {
  const key = `an.window.${inProject ? "project" : "start"}`;
  const stopped = new AbortController();
  let timer = 0;
  const keep = () => {
    window.clearTimeout(timer);
    timer = window.setTimeout(async () => {
      if (!(await getCurrentWindow().isFullscreen())) storage.set(key, [window.innerWidth, window.innerHeight]);
    }, 300);
  };
  const done = ipc
    .fitWindow(inProject, storage.get<[number, number] | null>(key, null))
    .catch(() => undefined)
    .then(() => window.addEventListener("resize", keep, { signal: stopped.signal }));
  return {
    done,
    stop: () => {
      stopped.abort();
      window.clearTimeout(timer);
    },
  };
}
