// The setup window. It comes before wolab's own window when something is missing that
// wolab downloads (see setup_window.rs). After that it is in the menu.
import { useEffect, useState } from "react";
import ReactDOM from "react-dom/client";
import { PythonSelect, RECOMMENDED_PYTHON } from "./components/common/PythonSelect";
import { Check, Circle, CircleX, LoaderCircle } from "./components/icons";
import { Channel, errorMessage, ipc, type InstallEvent, type SetupStatus } from "./lib/ipc";
import "./styles.css";

/** `size`: how much a new Mac downloads for it, in MB. */
const PARTS = [
  { id: "python", name: "Python", use: "For your projects and notebooks", size: 25 },
  { id: "claude", name: "Claude Code", use: "The agent that works with you", size: 160 },
  { id: "jupyter", name: "Jupyter", use: "Runs .ipynb notebooks", size: 50 },
  { id: "data", name: "Data previews", use: "Opens CSV, Parquet and Excel files", size: 55 },
];

function Setup() {
  const [status, setStatus] = useState<SetupStatus | null>(null);
  const [python, setPython] = useState("");
  /** While it installs: how much there was to download at the start, in MB. */
  const [total, setTotal] = useState<number | null>(null);
  /** The part that is being installed, or that failed. */
  const [current, setCurrent] = useState<{ id: string; bytes: number } | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    void ipc.setupStatus().then((s) => {
      setStatus(s);
      setPython(s.python);
    });
  }, []);
  if (!status) return null;

  const needed = (id: string) => status.missing.includes(id) || (id === "python" && python !== status.python);
  // wolab's own parts always run on the recommended Python.
  const second = python !== RECOMMENDED_PYTHON && status.missing.length > 0;
  const parts = PARTS.map((p) => (p.id === "python" && second ? { ...p, use: `For your projects. wolab itself needs ${RECOMMENDED_PYTHON}.`, size: 2 * p.size } : p));
  const left = parts.filter((p) => needed(p.id)).reduce((sum, p) => sum + p.size, 0);
  const installing = total !== null;
  /** What is there of the current part, in MB. The sizes above are not exact. */
  const got = Math.min((current?.bytes ?? 0) / 1e6, parts.find((p) => p.id === current?.id && needed(p.id))?.size ?? 0);

  const install = async () => {
    setTotal(left);
    setError(null);
    setCurrent(null);
    const channel = new Channel<InstallEvent>();
    channel.onmessage = (ev) => {
      if (ev.kind === "start") setCurrent({ id: ev.id, bytes: 0 });
      else if (ev.kind === "progress") setCurrent((c) => c && { ...c, bytes: ev.bytes });
      else setStatus((s) => s && { missing: s.missing.filter((id) => id !== ev.id), python: ev.id === "python" ? python : s.python });
    };
    try {
      await ipc.setupInstall(python, channel);
      await ipc.setupClose();
    } catch (err) {
      setError(errorMessage(err));
      setTotal(null);
    }
  };

  const [title, text] = installing
    ? ["Setting up wolab", "This can take a few minutes. wolab opens when everything is there."]
    : error
      ? ["The setup isn't finished", /no space left/i.test(error) ? "Your disk is full. Make some room and try again." : "Something could not be downloaded. Check your internet connection and try again."]
      : left
        ? ["Set up wolab", "wolab downloads these parts once. You don't have to install anything yourself."]
        : ["wolab is set up", "Everything is there. You can still pick another Python for new projects."];

  return (
    <main className="setup" data-tauri-drag-region>
      <header className="welcome-hero">
        <img className="welcome-logo" src="/wolab.svg" alt="" />
        <h1>{title}</h1>
        <p className="muted">{text}</p>
      </header>
      <ul className="setup-parts">
        {parts.map((part) => {
          const active = current?.id === part.id;
          const state = !needed(part.id) ? "done" : active && installing ? "running" : active && error ? "failed" : "waiting";
          const Icon = { done: Check, running: LoaderCircle, failed: CircleX, waiting: Circle }[state];
          return (
            <li key={part.id} className={state}>
              <Icon size={16} className={state === "running" ? "spin" : undefined} />
              <span className="setup-part">
                <b>{part.name}</b>
                <span>{state === "running" && got ? `${Math.round(got)} of ${part.size} MB` : part.use}</span>
              </span>
              {part.id === "python" ? (
                <PythonSelect value={python} onChange={setPython} disabled={installing} />
              ) : (
                state === "waiting" && <span className="muted">{part.size} MB</span>
              )}
            </li>
          );
        })}
      </ul>
      {error && (
        <details>
          <summary>Details</summary>
          <pre className="np-log">{error}</pre>
        </details>
      )}
      <footer className="setup-foot">
        {installing ? (
          <>
            <progress value={total - left + got} max={total} />
            <span className="muted">
              {Math.round(total - left + got)} of {total} MB
            </span>
          </>
        ) : (
          <>
            <span className="muted">{left > 0 && `Up to ${left} MB to download`}</span>
            {left > 0 && (
              <button className="btn" onClick={() => void ipc.setupClose()}>
                Not now
              </button>
            )}
            <button className="btn primary" onClick={() => void (left ? install() : ipc.setupClose())}>
              {error ? "Try again" : left ? "Install" : "Done"}
            </button>
          </>
        )}
      </footer>
    </main>
  );
}

ReactDOM.createRoot(document.getElementById("root") as HTMLElement).render(<Setup />);
