// The setup window. It comes before wolab's own window when something is missing that
// wolab downloads (see setup_window.rs). After that it is in the menu.
import { useEffect, useLayoutEffect, useState } from "react";
import ReactDOM from "react-dom/client";
import { ClaudeMark } from "./components/claude/ClaudeMark";
import { PYTHON_VERSIONS, RECOMMENDED_PYTHON } from "./components/common/PythonSelect";
import { useTheme } from "./components/common/useTheme";
import { CircleCheck, CircleX, FileCode, LoaderCircle, Table2 } from "./components/icons";
import { JupyterLogo } from "./components/logos";
import { StartWindow } from "./components/StartWindow";
import { Channel, errorMessage, ipc, type InstallEvent, type SetupStatus } from "./lib/ipc";
import { fitWindow } from "./lib/windowSize";
import "./styles.css";

/** `size`: how much a new Mac downloads for it, in MB. */
const PARTS = [
  { id: "python", name: "Python", use: "For your projects", size: 25, Icon: FileCode },
  { id: "claude", name: "Claude Code", use: "Codes with you", size: 160, Icon: ClaudeMark },
  { id: "jupyter", name: "Jupyter", use: "Runs .ipynb notebooks", size: 50, Icon: JupyterLogo },
  { id: "data", name: "Data previews", use: "CSV, Parquet and Excel files", size: 55, Icon: Table2 },
];

function Setup() {
  const [status, setStatus] = useState<SetupStatus | null>(null);
  const [python, setPython] = useState("");
  /** While it installs: how much there was to download at the start, in MB. */
  const [total, setTotal] = useState<number | null>(null);
  /** The part that is being installed, or that failed. */
  const [current, setCurrent] = useState<{ id: string; bytes: number } | null>(null);
  const [error, setError] = useState<string | null>(null);
  useTheme();

  useEffect(() => {
    void ipc.setupStatus().then((s) => {
      setStatus(s);
      setPython(s.python);
    });
  }, []);
  const ready = status !== null;
  useLayoutEffect(() => {
    if (ready) return fitWindow(false).stop;
  }, [ready]);
  if (!status) return null;

  const needed = (id: string) => status.missing.includes(id) || (id === "python" && python !== status.python);
  // wolab's own parts always run on the recommended Python.
  const second = python !== RECOMMENDED_PYTHON && status.missing.length > 0;
  const parts = PARTS.map((p) => (p.id === "python" && second ? { ...p, use: `${python}, and ${RECOMMENDED_PYTHON} for wolab`, size: 2 * p.size } : p));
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
      : status.missing.length
        ? ["Set up wolab", "Everything it needs is downloaded once. You don't have to install anything yourself."]
        : ["wolab is set up", left ? `Python ${python} gets downloaded for your new projects.` : "Everything is there. You can still pick another Python for new projects."];

  return (
    <StartWindow
      title={title}
      text={text}
      heading={left || installing ? "What gets installed" : "Installed"}
      panel={
        <ul className="start-list">
          {parts.map(({ id, name, use, size, Icon }) => {
            const active = current?.id === id;
            const state = !needed(id) ? "done" : active && installing ? "running" : active && error ? "failed" : "waiting";
            return (
              <li key={id} className={state === "running" ? "selected" : undefined}>
                <div className="start-row">
                  <Icon size={id === "jupyter" ? 19 : 16} />
                  <b>{name}</b>
                  <span>{state === "running" && got ? `${Math.round(got)} of ${size} MB` : use}</span>
                  <div className={`start-state ${state}`}>
                    {state === "waiting" ? `${size} MB` : state === "running" ? <LoaderCircle size={14} className="spin" /> : state === "done" ? <CircleCheck size={14} /> : <CircleX size={14} />}
                  </div>
                </div>
              </li>
            );
          })}
        </ul>
      }
      foot={
        installing ? (
          <>
            <progress value={total - left + got} max={total} />
            <p>
              {Math.round(total - left + got)} of {total} MB
            </p>
          </>
        ) : (
          <>
            <p>{left > 0 && `Up to ${left} MB to download`}</p>
            {left > 0 && (
              <button className="pill" onClick={() => void ipc.setupClose()}>
                Not now
              </button>
            )}
            <button className="pill primary" onClick={() => void (left ? install() : ipc.setupClose())}>
              {error ? "Try again" : left ? "Install" : "Done"}
            </button>
          </>
        )
      }
    >
      <fieldset disabled={installing}>
        <legend>Python for your projects</legend>
        <div className="start-cards versions">
          {PYTHON_VERSIONS.map((v) => (
            <label key={v} className="start-card">
              <input type="radio" name="python" checked={v === python} onChange={() => setPython(v)} />
              {v}
              {v === RECOMMENDED_PYTHON && <span>Recommended</span>}
            </label>
          ))}
        </div>
      </fieldset>
      {error && (
        <details>
          <summary>Details</summary>
          <pre>{error}</pre>
        </details>
      )}
    </StartWindow>
  );
}

ReactDOM.createRoot(document.getElementById("root") as HTMLElement).render(<Setup />);
