import { useEffect, useLayoutEffect } from "react";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { storage, useStore } from "../../lib/store";
import { uiStore, type Theme } from "../../state/ui";

/** Gives the theme to this page, and to what macOS draws itself: file dialogs, menus, the About window. */
export function useTheme() {
  const theme = useStore(uiStore, (s) => s.theme);
  useLayoutEffect(() => {
    document.documentElement.dataset.theme = theme;
    void getCurrentWindow().setTheme(theme);
  }, [theme]);

  // It can also change in the setup window while the other one is open.
  useEffect(() => {
    const follow = (e: StorageEvent) => {
      if (e.key === "an.theme") uiStore.set({ theme: storage.get<Theme>("an.theme", "dark") });
    };
    window.addEventListener("storage", follow);
    return () => window.removeEventListener("storage", follow);
  }, []);
}
