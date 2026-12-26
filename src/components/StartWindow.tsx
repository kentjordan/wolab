// The small window in which wolab starts: the start screen, and the setup that comes before it.
import type { ReactNode } from "react";
import { useStore } from "../lib/store";
import { setTheme, uiStore } from "../state/ui";
import { Moon, Sun } from "./icons";

interface Props {
  title: string;
  text: string;
  children: ReactNode;
  /** Along the bottom edge. */
  foot: ReactNode;
  /** The panel on the right. */
  heading: string;
  panel: ReactNode;
}

export function StartWindow({ title, text, children, foot, heading, panel }: Props) {
  const theme = useStore(uiStore, (s) => s.theme);
  return (
    // "deep": any spot without a control drags the window.
    <main className="start" data-tauri-drag-region="deep">
      <div className="start-main">
        <div className="start-center">
          <header className="start-hero">
            <img src="/wolab.svg" alt="" />
            <div>
              <h1>{title}</h1>
              <p>{text}</p>
            </div>
          </header>
          {children}
        </div>
        <footer className="start-foot">{foot}</footer>
      </div>
      <aside className="start-panel">
        <header>
          <h2>{heading}</h2>
          <button className="start-round" title={theme === "dark" ? "Light theme" : "Dark theme"} onClick={() => setTheme(theme === "dark" ? "light" : "dark")}>
            {theme === "dark" ? <Sun size={15} /> : <Moon size={15} />}
          </button>
        </header>
        {panel}
      </aside>
    </main>
  );
}
