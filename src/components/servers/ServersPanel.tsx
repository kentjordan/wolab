// The Servers side panel: the Jupyter and the marimo server behind the project's
// notebooks, one tab for each.
import { useEffect, useState, type ReactNode } from "react";
import { stripAnsi } from "../../lib/ansi";
import { ipc, type PythonEnvInfo } from "../../lib/ipc";
import { basename, isInside, join } from "../../lib/paths";
import { useStore } from "../../lib/store";
import { openFile } from "../../state/editor";
import { installIpykernel, peekJupyterSession } from "../../state/jupyter";
import {
  jupyterServerLog,
  jupyterServerStore,
  openJupyterLab,
  refreshRunningKernels,
  restartJupyterServer,
  shortAddress,
  shutDownKernel,
  startJupyterServer,
  stopJupyterServer,
  useProjectJupyterServer,
  type ServerStatus,
} from "../../state/jupyterServer";
import { ensureServer, marimoServerStatus, marimoStore, openMarimo, refreshMarimoKernels, shutDownMarimoKernel, stopServer } from "../../state/marimo";
import { peekNotebookSession } from "../../state/notebook";
import { projectStore } from "../../state/project";
import { installError, isInstalling, pythonSetupStore, setUpPython } from "../../state/pythonSetup";
import { openContextMenu, selectServer, setConnectJupyter, showDialog, uiStore, type ContextMenuItem, type ServerKind } from "../../state/ui";
import { Check, ChevronRight, Copy, Ellipsis, LoaderCircle, Power } from "../icons";

const REFRESH_MS = 4000;

export function ServersPanel() {
  const root = useStore(projectStore, (s) => s.root);
  const kind = useStore(uiStore, (s) => s.server);
  const jupyter = useStore(jupyterServerStore, (s) => s.status);
  const marimo = useStore(marimoStore, marimoServerStatus);
  const status = kind === "jupyter" ? jupyter : marimo;

  // Kernels also start and stop without us, e.g. in JupyterLab.
  useEffect(() => {
    if (status !== "running") return;
    const refresh = kind === "jupyter" ? refreshRunningKernels : refreshMarimoKernels;
    void refresh();
    const timer = window.setInterval(() => !document.hidden && void refresh(), REFRESH_MS);
    return () => window.clearInterval(timer);
  }, [kind, status]);

  if (!root) return null;
  return (
    <div className="pane servers">
      <div className="pane-header">
        <span className="pane-title">Servers</span>
        <button className="icon-btn" title="More actions" aria-label="More actions" onClick={(e) => openContextMenu(e, kind === "jupyter" ? jupyterMenu() : marimoMenu())}>
          <Ellipsis size={15} />
        </button>
      </div>
      <div className="servers-body">
        <div className="segmented" role="tablist" aria-label="Server">
          <Tab kind="jupyter" label="Jupyter" status={jupyter} />
          <Tab kind="marimo" label="marimo" status={marimo} />
        </div>
        {kind === "jupyter" ? <Jupyter /> : <Marimo />}
      </div>
    </div>
  );
}

function Tab({ kind, label, status }: { kind: ServerKind; label: string; status: ServerStatus }) {
  const on = useStore(uiStore, (s) => s.server === kind);
  return (
    <button role="tab" aria-selected={on} className={on ? "on" : ""} title={`${label}: ${STATUS[status].toLowerCase()}`} onClick={() => selectServer(kind)}>
      <span className={`status-dot ${status === "stopped" ? "off" : status}`} />
      {label}
    </button>
  );
}

// ---------------------------------------------------------------------------
// What both servers look like
// ---------------------------------------------------------------------------

const STATUS: Record<ServerStatus, string> = { stopped: "Stopped", starting: "Starting…", running: "Running", error: "Not running" };

interface Action {
  label: string;
  title?: string;
  /** Not possible right now without it. */
  run?: () => void;
}

/** A kernel on the server, whoever started it. */
interface Kernel {
  id: string;
  name: string;
  path: string;
  state: string;
  dot: "running" | "starting";
  open?: () => void;
  shutDown: () => void;
}

interface ServerProps {
  state: string;
  error: string | null;
  facts: [name: string, value: ReactNode][];
  kernels: Kernel[];
  /** What is missing for its notebooks. */
  note?: ReactNode;
  primary: Action;
  actions: Action[];
}

function Server({ state, error, facts, kernels, note, primary, actions }: ServerProps) {
  return (
    <>
      <h2 className="server-state">{state}</h2>
      {error && <ErrorText>{error}</ErrorText>}
      <div className="server-facts">
        {facts.map(([name, value]) => (
          <div key={name} className="server-fact">
            <span>{name}</span>
            <span className="server-value">{value || "–"}</span>
          </div>
        ))}
        <Kernels kernels={kernels} />
      </div>
      {note}
      <ActionButton {...primary} primary />
      {actions.length > 0 && (
        <div className="server-actions">
          {actions.map((action) => (
            <ActionButton key={action.label} {...action} />
          ))}
        </div>
      )}
    </>
  );
}

function ActionButton({ label, title, run, primary }: Action & { primary?: boolean }) {
  return (
    <button className={`btn${primary ? " primary" : ""}`} title={title} disabled={!run} onClick={run}>
      {label}
    </button>
  );
}

/** How many kernels run. A click lists them. */
function Kernels({ kernels }: { kernels: Kernel[] }) {
  const [open, setOpen] = useState(false);
  const listed = open && kernels.length > 0;
  return (
    <>
      <button className="server-fact" aria-expanded={listed} title={kernels.length ? "Show the kernels" : undefined} disabled={!kernels.length} onClick={() => setOpen(!open)}>
        <span>Kernels running</span>
        <span className="server-value">
          <ChevronRight size={12} className={listed ? "open" : ""} />
          {kernels.length}
        </span>
      </button>
      {listed && (
        <ul className="server-kernels">
          {kernels.map((k) => (
            <li key={k.id}>
              <span className={`status-dot ${k.dot}`} title={k.state} />
              <button className="server-kernel" title={k.path} disabled={!k.open} onClick={k.open}>
                {k.name}
              </button>
              <button className="icon-btn small" title="Shut down this kernel" aria-label={`Shut down ${k.name}`} onClick={k.shutDown}>
                <Power size={13} />
              </button>
            </li>
          ))}
        </ul>
      )}
    </>
  );
}

/** `link` also signs in to the server. */
function Address({ url, link }: { url: string; link: string }) {
  const [copied, setCopied] = useState(false);
  useEffect(() => {
    if (!copied) return;
    const timer = window.setTimeout(() => setCopied(false), 1200);
    return () => window.clearTimeout(timer);
  }, [copied]);
  return (
    <>
      <span title={url}>{shortAddress(url)}</span>
      <button className="icon-btn small" title="Copy the address with its token" aria-label="Copy the address" onClick={() => void navigator.clipboard.writeText(link).then(() => setCopied(true))}>
        {copied ? <Check size={13} /> : <Copy size={13} />}
      </button>
    </>
  );
}

function ErrorText({ children }: { children: string }) {
  return <pre className="server-error">{stripAnsi(children)}</pre>;
}

/** Something is missing from the project's environment: says what, and installs it. */
function InstallNote({ pkg, text, action, onInstall }: { pkg: string; text: string; action: string; onInstall: () => void }) {
  const installing = useStore(pythonSetupStore, (s) => isInstalling(s, pkg));
  const other = useStore(pythonSetupStore, (s) => s.packages !== null);
  const step = useStore(pythonSetupStore, (s) => s.step);
  const lastLine = useStore(pythonSetupStore, (s) => s.log[s.log.length - 1]);
  const error = useStore(pythonSetupStore, (s) => installError(s, pkg));
  return (
    <div className="server-note">
      {installing ? (
        <>
          <span className="server-progress">
            <LoaderCircle size={12} className="spin" /> {step}
          </span>
          {lastLine && <span className="server-progress-line">{stripAnsi(lastLine)}</span>}
        </>
      ) : (
        <>
          <span>{text}</span>
          {error && <ErrorText>{error}</ErrorText>}
          <button className="link-btn" disabled={other} onClick={onInstall}>
            {error ? "Try again" : action}
          </button>
        </>
      )}
    </div>
  );
}

function showLog(title: string, lines: string[]) {
  const text = stripAnsi(lines.join("\n")).trim();
  void showDialog({
    title,
    message: text ? <pre className="server-log">{text}</pre> : "The log is empty.",
    buttons: [...(text ? [{ id: "copy", label: "Copy" }] : []), { id: "close", label: "Close", variant: "primary" as const }],
  }).then(({ button }) => {
    if (button === "copy") void navigator.clipboard.writeText(text);
  });
}

/** Opens a notebook of the project, by its absolute path. */
function opener(path: string | null | undefined): (() => void) | undefined {
  const { root } = projectStore.get();
  if (!path || !root || !isInside(root, path)) return undefined;
  return () => void openFile(path, { view: "notebook" });
}

const projectPython = (env: PythonEnvInfo | null) => (env?.venv ? basename(env.venv) : env?.python ? "System Python" : null);

// ---------------------------------------------------------------------------
// Jupyter
// ---------------------------------------------------------------------------

function jupyterMenu(): ContextMenuItem[] {
  const { status, external } = jupyterServerStore.get();
  return [
    { label: "Connect to Another Server…", action: () => setConnectJupyter(true) },
    ...(external ? [{ label: "Use This Project's Own Server", action: () => void useProjectJupyterServer() }] : []),
    { separator: true, label: "" },
    { label: "Show Server Log", disabled: status !== "running" || !!external, action: () => void jupyterServerLog().then((lines) => showLog("Jupyter server log", lines)) },
  ];
}

function Jupyter() {
  const { status, info, error, external, running } = useStore(jupyterServerStore, (s) => s);
  const env = useStore(projectStore, (s) => s.env);

  const kernels = running.map((k): Kernel => {
    const session = k.key ? peekJupyterSession(k.key) : undefined;
    const file = k.key ?? (k.type === "notebook" && info?.root_dir ? join(info.root_dir, k.path) : null);
    return {
      id: k.id,
      name: (file ? basename(file) : k.name || k.path) || k.kernel || "Kernel",
      path: file ?? k.path,
      ...(k.state === "busy" ? { state: "Busy", dot: "starting" } : k.state === "starting" ? { state: "Starting…", dot: "starting" } : { state: "Idle", dot: "running" }),
      open: opener(file),
      shutDown: () => void (session ? session.shutdownKernel() : shutDownKernel(k.id)),
    };
  });

  const open: Action = { label: "Open JupyterLab", title: "In your browser. It shares the running kernels with this app.", run: () => void openJupyterLab() };
  const start = () => void startJupyterServer();
  const primary = status === "running" ? open : status === "starting" ? { ...open, run: undefined } : { label: status === "error" ? "Try again" : external ? "Connect" : "Start server", run: start };
  const stop = () => void stopJupyterServer();
  const actions: Action[] =
    status === "starting"
      ? [{ label: "Cancel", run: stop }]
      : status === "running"
        ? external
          ? [{ label: "Disconnect", title: "Leave this server running, and end the kernels this app started on it", run: stop }]
          : [
              { label: "Restart", title: "Restart the server and the notebooks' kernels", run: () => void restartJupyterServer() },
              { label: "Stop", title: "Stop the server and every kernel on it", run: stop },
            ]
        : [
            { label: external ? "Change…" : "Use another server…", title: "Use a Jupyter server that is already running", run: () => setConnectJupyter(true) },
            ...(external ? [{ label: "Use own server", title: "Use this project's own server again", run: () => void useProjectJupyterServer() }] : []),
          ];

  return (
    <Server
      state={external ? { running: "Connected", starting: "Connecting…", stopped: "Not connected", error: "Not connected" }[status] : STATUS[status]}
      error={status === "error" ? error : null}
      facts={[
        ["Address", info ? <Address url={info.url} link={`${info.url}/lab${info.token ? `?token=${encodeURIComponent(info.token)}` : ""}`} /> : external && shortAddress(external.url)],
        external ? ["Folder", info?.root_dir && basename(info.root_dir)] : ["Environment", projectPython(env)],
        ["Server version", info?.version],
      ]}
      kernels={kernels}
      note={
        env &&
        !external &&
        !env.ipykernelVersion && (
          <InstallNote
            pkg="ipykernel"
            text={env.venv ? `ipykernel is missing from ${basename(env.venv)}. Jupyter notebooks need it to run.` : "This project has no .venv with ipykernel yet. Jupyter notebooks need it to run."}
            action={env.venv ? "Install ipykernel" : "Create .venv with ipykernel"}
            onInstall={() => void installIpykernel()}
          />
        )
      }
      primary={primary}
      actions={actions}
    />
  );
}

// ---------------------------------------------------------------------------
// marimo
// ---------------------------------------------------------------------------

function marimoMenu(): ContextMenuItem[] {
  return [{ label: "Show Server Log", action: () => void ipc.marimoLog().then((lines) => showLog("marimo server log", lines)) }];
}

function Marimo() {
  const { info, error, kernels: running } = useStore(marimoStore, (s) => s);
  const status = useStore(marimoStore, marimoServerStatus);
  const env = useStore(projectStore, (s) => s.env);
  const root = useStore(projectStore, (s) => s.root);
  const source = env?.marimo?.source;

  const kernels = running.map((k): Kernel => {
    const file = k.path.startsWith("/") || !root ? k.path : join(root, k.path);
    const session = peekNotebookSession(file);
    return {
      id: k.id,
      name: basename(file),
      path: file,
      ...(k.runtime === "starting" ? { state: "Starting…", dot: "starting" } : { state: "Running", dot: "running" }),
      open: opener(file),
      shutDown: () => void (session ? session.shutdownKernel() : shutDownMarimoKernel(k.id)),
    };
  });

  const install = async () => {
    // A running server keeps using the old copy until it restarts.
    if ((await setUpPython(["marimo"])) && marimoStore.get().status === "running") await ensureServer(true);
  };

  const open: Action = { label: "Open marimo", title: "In your browser", run: () => void openMarimo() };
  const primary = status === "running" ? open : status === "starting" ? { ...open, run: undefined } : { label: status === "error" ? "Try again" : "Start server", run: () => void ensureServer() };
  const stop = () => void stopServer();
  const actions: Action[] =
    status === "starting"
      ? [{ label: "Cancel", run: stop }]
      : status === "running"
        ? [
            { label: "Restart", title: "Restart the server and the notebooks' kernels", run: () => void ensureServer(true) },
            { label: "Stop", title: "Stop the server and every kernel on it", run: stop },
          ]
        : [];

  return (
    <Server
      state={STATUS[status]}
      error={status === "error" ? error : null}
      facts={[
        ["Address", info && <Address url={info.url} link={`${info.url}/?access_token=${encodeURIComponent(info.token)}`} />],
        ["Environment", source === "uvx" ? "uvx" : source === "path" ? "System" : projectPython(env)],
        ["Server version", env?.marimoVersion?.match(/\d+\.\d+\.\d+/)?.[0]],
      ]}
      kernels={kernels}
      note={
        env &&
        source !== "venv" && (
          <InstallNote
            pkg="marimo"
            text={env.marimo ? "marimo isn't installed in this project, so its notebooks can't use the project's packages." : "marimo isn't installed."}
            action={env.venv ? "Install in this project" : "Create .venv with marimo"}
            onInstall={() => void install()}
          />
        )
      }
      primary={primary}
      actions={actions}
    />
  );
}
