// The Notebooks side panel: the Jupyter and marimo servers with their controls,
// and the project's notebooks with the state of their kernels.
import { useEffect, useMemo, useState, type MouseEvent, type ReactNode } from "react";
import { revealItemInDir } from "@tauri-apps/plugin-opener";
import { stripAnsi } from "../../lib/ansi";
import { ipc, type NotebookFile } from "../../lib/ipc";
import { basename, dirname, relative } from "../../lib/paths";
import { createStore, storage, useStore } from "../../lib/store";
import { editorStore, openFile } from "../../state/editor";
import { installIpykernel, jupyterSessionsStore, peekJupyterSession, type JupyterState, type KernelState } from "../../state/jupyter";
import {
  jupyterServerLog,
  jupyterServerStore,
  openJupyterLab,
  pathOnServer,
  refreshRunningKernels,
  restartJupyterServer,
  shortAddress,
  shutDownKernel,
  startJupyterServer,
  stopJupyterServer,
  useProjectJupyterServer,
  type RunningKernel,
  type ServerStatus,
} from "../../state/jupyterServer";
import { ensureServer, marimoStore, openMarimo, stopServer } from "../../state/marimo";
import { notebookSessionsStore, peekNotebookSession, type NotebookState } from "../../state/notebook";
import { notebooksStore, refreshNotebooks, watchNotebooks } from "../../state/notebooks";
import { projectStore, refreshEnv, revealInTree, setInlineEdit } from "../../state/project";
import { installError, isInstalling, pythonSetupStore, setUpPython } from "../../state/pythonSetup";
import { openContextMenu, setConnectJupyter, showDialog, showSideView, type ContextMenuItem } from "../../state/ui";
import { createEntry, deleteEntry, startNewEntry } from "../../state/workspace";
import { FileIcon, InlineInput } from "../explorer/Explorer";
import { ChevronRight, Copy, Ellipsis, ExternalLink, LoaderCircle, Play, Plus, Power, RefreshCw, RotateCw, Square, Unplug } from "../icons";

export function NotebooksPanel() {
  const root = useStore(projectStore, (s) => s.root);
  const serverRunning = useStore(jupyterServerStore, (s) => s.status === "running");

  useEffect(() => watchNotebooks(), [root]);
  useEffect(() => {
    if (!serverRunning) return;
    void refreshRunningKernels();
    const timer = window.setInterval(() => !document.hidden && void refreshRunningKernels(), 4000);
    return () => window.clearInterval(timer);
  }, [serverRunning]);

  if (!root) return null;
  return (
    <div className="pane nbp">
      <div className="pane-header">
        <span className="pane-title">Notebooks</span>
        <div className="pane-actions">
          <button
            className="icon-btn"
            title="New notebook"
            onClick={(e) =>
              openContextMenu(e, [
                { label: "New Jupyter Notebook", action: () => startNewEntry("new-jupyter") },
                { label: "New marimo Notebook", action: () => startNewEntry("new-notebook") },
              ])
            }
          >
            <Plus size={15} />
          </button>
          <button
            className="icon-btn"
            title="Refresh"
            onClick={() => {
              void refreshNotebooks();
              void refreshEnv();
              void refreshRunningKernels();
            }}
          >
            <RefreshCw size={14} />
          </button>
        </div>
      </div>
      <div className="nbp-scroll">
        <PythonRow />
        <JupyterSection />
        <MarimoSection />
      </div>
    </div>
  );
}

/** The Python the notebooks of this project run with. */
function PythonRow() {
  const env = useStore(projectStore, (s) => s.env);
  if (!env) return null;
  return (
    <div className="nbp-python" title={env.python ?? undefined}>
      <span>Python</span>
      <span className="nbp-python-value">
        {env.pythonVersion?.replace("Python ", "") ?? "not found"}
        {env.python && <span className="env-chip">{env.venv ? basename(env.venv) : "system"}</span>}
      </span>
    </div>
  );
}

// ---------------------------------------------------------------------------
// Sections
// ---------------------------------------------------------------------------

const STATUS: Record<ServerStatus, { label: string; dot: string }> = {
  stopped: { label: "Stopped", dot: "" },
  starting: { label: "Starting…", dot: "starting" },
  running: { label: "Running", dot: "running" },
  error: { label: "Not running", dot: "error" },
};

function Section({ id, title, status, statusLabel, menu, children }: { id: string; title: string; status: ServerStatus; statusLabel?: string; menu: () => ContextMenuItem[]; children: ReactNode }) {
  const [open, setOpen] = useState(() => storage.get(`an.nbp.open.${id}`, true));
  const toggle = () => {
    storage.set(`an.nbp.open.${id}`, !open);
    setOpen(!open);
  };
  const { label, dot } = STATUS[status];
  return (
    <section className="nbp-section" aria-label={title}>
      <div className="nbp-head">
        <button className="nbp-title" aria-expanded={open} onClick={toggle}>
          <ChevronRight size={12} className={`nbp-chevron${open ? " open" : ""}`} />
          {title}
        </button>
        <span className={`nbp-status is-${status}`}>
          <span className={`status-dot ${dot}`} />
          {statusLabel ?? label}
        </span>
        <button className="icon-btn small" title={`More ${title} actions`} onClick={(e) => openContextMenu(e, menu())}>
          <Ellipsis size={14} />
        </button>
      </div>
      {open && <div className="nbp-body">{children}</div>}
    </section>
  );
}

interface ServerActionsProps {
  status: ServerStatus;
  /** A server someone else started: we can leave it, but not stop it. */
  external?: boolean;
  onStart: () => void;
  onStop: () => void;
  onRestart: () => void;
  openLabel: string;
  openTitle: string;
  onOpen: () => void;
}

function ServerActions({ status, external, onStart, onStop, onRestart, openLabel, openTitle, onOpen }: ServerActionsProps) {
  if (status === "running")
    return (
      <div className="nbp-actions">
        {external ? (
          <button className="btn small" onClick={onStop} title="Leave this server running, and end the kernels this app started on it">
            <Unplug size={12} /> Disconnect
          </button>
        ) : (
          <>
            <button className="btn small" onClick={onRestart} title="Restart the server and the notebooks' kernels">
              <RotateCw size={12} /> Restart
            </button>
            <button className="btn small" onClick={onStop} title="Stop the server and every kernel on it">
              <Square size={10} /> Stop
            </button>
          </>
        )}
        <button className="btn small" onClick={onOpen} title={openTitle}>
          <ExternalLink size={12} /> {openLabel}
        </button>
      </div>
    );
  return (
    <div className="nbp-actions">
      {status === "starting" ? (
        <button className="btn small" onClick={onStop}>
          <Square size={10} /> Cancel
        </button>
      ) : (
        <button className="btn small run" onClick={onStart}>
          <Play size={12} /> {status === "error" ? "Try again" : external ? "Connect" : "Start server"}
        </button>
      )}
    </div>
  );
}

function Address({ url, detail }: { url: string; detail?: string }) {
  return (
    <div className="nbp-address">
      <button title={`Copy ${url}`} onClick={() => void navigator.clipboard.writeText(url)}>
        <span>{shortAddress(url)}</span>
        <Copy size={11} />
      </button>
      {detail && <span className="nbp-detail">{detail}</span>}
    </div>
  );
}

function ErrorText({ children }: { children: string }) {
  return <pre className="nbp-error">{stripAnsi(children)}</pre>;
}

/** Something is missing from the project's environment: says what, and installs it. */
function InstallNote({ pkg, text, action, onInstall }: { pkg: string; text: string; action: string; onInstall: () => void }) {
  const installing = useStore(pythonSetupStore, (s) => isInstalling(s, pkg));
  const other = useStore(pythonSetupStore, (s) => s.packages !== null);
  const step = useStore(pythonSetupStore, (s) => s.step);
  const lastLine = useStore(pythonSetupStore, (s) => s.log[s.log.length - 1]);
  const error = useStore(pythonSetupStore, (s) => installError(s, pkg));
  return (
    <div className="nbp-note">
      {installing ? (
        <>
          <span className="nbp-progress">
            <LoaderCircle size={12} className="spin" /> {step}
          </span>
          {lastLine && <span className="nbp-progress-line">{stripAnsi(lastLine)}</span>}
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
    message: text ? <pre className="nbp-log">{text}</pre> : "The log is empty.",
    buttons: [...(text ? [{ id: "copy", label: "Copy" }] : []), { id: "close", label: "Close", variant: "primary" as const }],
  }).then(({ button }) => {
    if (button === "copy") void navigator.clipboard.writeText(text);
  });
}

// ---------------------------------------------------------------------------
// Jupyter
// ---------------------------------------------------------------------------

function JupyterSection() {
  const { status, info, error, setup, external, running } = useStore(jupyterServerStore, (s) => s);
  const env = useStore(projectStore, (s) => s.env);
  const files = useStore(notebooksStore, (s) => s.files);
  const notebooks = useMemo(() => files?.filter((f) => f.kind === "jupyter") ?? null, [files]);
  // Kernels started elsewhere, e.g. for a console or a notebook opened in JupyterLab.
  const others = useMemo(() => {
    const known = new Set(notebooks?.map((f) => (info ? pathOnServer(info, f.path) : null)));
    return running.filter((k) => !k.key && !known.has(k.path));
  }, [running, notebooks, info]);

  const menu = (): ContextMenuItem[] => [
    { label: "Open JupyterLab in Browser", action: () => void openJupyterLab() },
    ...(info ? [{ label: "Copy Address with Token", action: () => void navigator.clipboard.writeText(`${info.url}/lab${info.token ? `?token=${info.token}` : ""}`) }] : []),
    { separator: true, label: "" },
    { label: "Connect to Another Server…", action: () => setConnectJupyter(true) },
    ...(external ? [{ label: "Use This Project's Own Server", action: () => void useProjectJupyterServer() }] : []),
    { separator: true, label: "" },
    { label: "Show Server Log", disabled: status !== "running" || !!external, action: () => void jupyterServerLog().then((lines) => showLog("Jupyter server log", lines)) },
  ];

  return (
    <Section id="jupyter" title="Jupyter" status={status} statusLabel={external ? { running: "Connected", stopped: "Not connected", starting: "Connecting…", error: undefined }[status] : undefined} menu={menu}>
      {info ? (
        <Address url={info.url} detail={`Server ${info.version}`} />
      ) : (
        external && status !== "error" && <div className="nbp-hint">Uses the server at {shortAddress(external.url)}.</div>
      )}
      {status === "starting" && setup && <div className="nbp-hint">Setting up Jupyter for the first time. {setup}</div>}
      {status === "error" && error && <ErrorText>{error}</ErrorText>}
      <ServerActions
        status={status}
        external={!!external}
        onStart={() => void startJupyterServer()}
        onStop={() => void stopJupyterServer()}
        onRestart={() => void restartJupyterServer()}
        openLabel="JupyterLab"
        openTitle="Open JupyterLab in your browser. It shares the running kernels with this app."
        onOpen={() => void openJupyterLab()}
      />
      {(status === "error" || status === "stopped") && external && (
        <div className="nbp-links">
          <button className="link-btn" onClick={() => setConnectJupyter(true)}>
            {status === "error" ? "Connect again…" : "Connect to another…"}
          </button>
          <button className="link-btn" onClick={() => void useProjectJupyterServer()}>
            Use this project's own server
          </button>
        </div>
      )}
      {env && !external && !env.ipykernelVersion && (
        <InstallNote
          pkg="ipykernel"
          text={env.venv ? `ipykernel is missing from ${basename(env.venv)}. Jupyter notebooks need it to run.` : "This project has no .venv with ipykernel yet. Jupyter notebooks need it to run."}
          action={env.venv ? "Install ipykernel" : "Create .venv with ipykernel"}
          onInstall={() => void installIpykernel()}
        />
      )}
      <NotebookList kind="jupyter" files={notebooks} />
      {others.length > 0 && (
        <>
          <div className="nbp-list-head">Other kernels on this server</div>
          {others.slice(0, 20).map((k) => (
            <OtherKernel key={k.id} kernel={k} />
          ))}
        </>
      )}
    </Section>
  );
}

function OtherKernel({ kernel }: { kernel: RunningKernel }) {
  const name = kernel.path || kernel.name || kernel.kernel || "Kernel";
  return (
    <div className="nbp-file" title={`${name}${kernel.kernel ? ` · ${kernel.kernel}` : ""}`}>
      <span className="nbp-file-name">{name}</span>
      <KernelBadge dot={kernel.state === "busy" ? "starting" : "running"} label={kernel.state === "busy" ? "Busy" : "Idle"} />
      <span className="nbp-file-actions">
        <button className="icon-btn small" title="Shut down this kernel" onClick={() => void shutDownKernel(kernel.id)}>
          <Power size={13} />
        </button>
      </span>
    </div>
  );
}

// ---------------------------------------------------------------------------
// marimo
// ---------------------------------------------------------------------------

function MarimoSection() {
  const marimo = useStore(marimoStore, (s) => s);
  const env = useStore(projectStore, (s) => s.env);
  const files = useStore(notebooksStore, (s) => s.files);
  const notebooks = useMemo(() => files?.filter((f) => f.kind === "marimo") ?? null, [files]);
  const status: ServerStatus = marimo.status === "idle" ? "stopped" : marimo.status === "stopped" ? (marimo.error ? "error" : "stopped") : marimo.status;
  const version = env?.marimoVersion?.match(/\d+\.\d+\.\d+/)?.[0];

  const install = async () => {
    // A running server keeps using the old copy until it restarts.
    if ((await setUpPython(["marimo"])) && marimoStore.get().status === "running") await ensureServer(true);
  };
  const menu = (): ContextMenuItem[] => [
    { label: "Open marimo in Browser", action: () => void openMarimo() },
    ...(marimo.info ? [{ label: "Copy Address with Token", action: () => void navigator.clipboard.writeText(`${marimo.info!.url}/?access_token=${marimo.info!.token}`) }] : []),
    { separator: true, label: "" },
    { label: "Show Server Log", action: () => void ipc.marimoLog().then((lines) => showLog("marimo server log", lines)) },
  ];

  return (
    <Section id="marimo" title="marimo" status={status} menu={menu}>
      {marimo.info && <Address url={marimo.info.url} detail={version ? `marimo ${version}` : undefined} />}
      {status === "error" && marimo.error && <ErrorText>{marimo.error}</ErrorText>}
      <ServerActions
        status={status}
        onStart={() => void ensureServer()}
        onStop={() => void stopServer()}
        onRestart={() => void ensureServer(true)}
        openLabel="Browser"
        openTitle="Open marimo in your browser"
        onOpen={() => void openMarimo()}
      />
      {env && env.marimo?.source !== "venv" && (
        <InstallNote
          pkg="marimo"
          text={env.marimo ? "marimo isn't installed in this project, so its notebooks can't use the project's packages." : "marimo isn't installed."}
          action={env.venv ? "Install in this project" : "Create .venv with marimo"}
          onInstall={() => void install()}
        />
      )}
      <NotebookList kind="marimo" files={notebooks} />
    </Section>
  );
}

// ---------------------------------------------------------------------------
// Notebooks
// ---------------------------------------------------------------------------

const SHOWN = 12;

function NotebookList({ kind, files }: { kind: NotebookFile["kind"]; files: NotebookFile[] | null }) {
  const [all, setAll] = useState(false);
  const mode = kind === "jupyter" ? "new-jupyter" : "new-notebook";
  const newIn = useStore(projectStore, (s) => (s.inlineEdit?.mode === mode ? s.inlineEdit.dir : null));
  const name = kind === "jupyter" ? "Jupyter" : "marimo";
  if (!files) return null;
  const shown = all ? files : files.slice(0, SHOWN);
  return (
    <>
      <div className="nbp-list-head">
        <span>Notebooks</span>
        <button className="icon-btn small" title={`New ${name} notebook`} onClick={() => startNewEntry(mode)}>
          <Plus size={13} />
        </button>
      </div>
      {newIn && (
        <div className="nbp-file editing">
          <FileIcon name="" notebook />
          <InlineInput
            initial=""
            placeholder={kind === "jupyter" ? "notebook.ipynb" : "notebook.py"}
            onCommit={(value) => {
              setInlineEdit(null);
              if (value) void createEntry(newIn, value, kind === "jupyter" ? "jupyter" : "notebook");
            }}
          />
        </div>
      )}
      {shown.map((f) => (
        <NotebookRow key={f.path} file={f} />
      ))}
      {files.length > shown.length && (
        <button className="link-btn nbp-more" onClick={() => setAll(true)}>
          Show all {files.length}
        </button>
      )}
      {!files.length && !newIn && <div className="nbp-hint">No {name} notebooks in this project.</div>}
    </>
  );
}

/** The kernel behind a notebook. */
interface RowKernel {
  label: string;
  dot: string;
  restart?: () => void;
  shutDown?: () => void;
}

function NotebookRow({ file }: { file: NotebookFile }) {
  const root = useStore(projectStore, (s) => s.root)!;
  const active = useStore(editorStore, (s) => s.active === file.path);
  const jupyter = useJupyterKernel(file.kind === "jupyter" ? file.path : null);
  const marimo = useMarimoKernel(file.kind === "marimo" ? file.path : null);
  const kernel = file.kind === "jupyter" ? jupyter : marimo;
  const dir = relative(root, dirname(file.path));
  const open = () => void openFile(file.path, { view: "notebook" });

  const menu = (e: MouseEvent) =>
    openContextMenu(e, [
      { label: "Open", action: open },
      ...(file.kind === "jupyter" ? [{ label: "Open in JupyterLab", action: () => void openJupyterLab(file.path) }] : []),
      ...(kernel?.restart ? [{ separator: true, label: "" }, { label: "Restart Kernel", action: kernel.restart }] : []),
      ...(kernel?.shutDown ? [{ label: "Shut Down Kernel", action: kernel.shutDown }] : []),
      { separator: true, label: "" },
      {
        label: "Show in Files",
        action: () => {
          showSideView("explorer");
          void revealInTree(file.path);
        },
      },
      { label: "Reveal in Finder", action: () => void revealItemInDir(file.path) },
      { label: "Copy Path", action: () => void navigator.clipboard.writeText(file.path) },
      { separator: true, label: "" },
      { label: "Delete", danger: true, action: () => void deleteEntry(file.path) },
    ]);

  return (
    <div className={`nbp-file${active ? " active" : ""}`} onContextMenu={menu}>
      <button className="nbp-file-open" title={relative(root, file.path)} onClick={open}>
        <FileIcon name={basename(file.path)} notebook />
        <span className="nbp-file-name">{basename(file.path)}</span>
        {dir !== "." && <span className="nbp-file-dir">{dir}</span>}
      </button>
      {kernel && (
        <>
          <KernelBadge dot={kernel.dot} label={kernel.label} />
          <span className="nbp-file-actions">
            {kernel.restart && (
              <button className="icon-btn small" title="Restart the kernel" onClick={kernel.restart}>
                <RotateCw size={12} />
              </button>
            )}
            {kernel.shutDown && (
              <button className="icon-btn small" title="Shut down the kernel" onClick={kernel.shutDown}>
                <Power size={13} />
              </button>
            )}
          </span>
        </>
      )}
    </div>
  );
}

function KernelBadge({ dot, label }: { dot: string; label: string }) {
  return (
    <span className="nbp-kernel">
      <span className={`status-dot ${dot}`} />
      {label}
    </span>
  );
}

const KERNEL_STATE: Partial<Record<KernelState, { label: string; dot: string }>> = {
  starting: { label: "Starting…", dot: "starting" },
  idle: { label: "Idle", dot: "running" },
  busy: { label: "Busy", dot: "starting" },
  restarting: { label: "Restarting…", dot: "starting" },
  reconnecting: { label: "Reconnecting…", dot: "starting" },
  dead: { label: "Stopped", dot: "error" },
  error: { label: "Failed", dot: "error" },
};

const NO_JUPYTER = createStore({ kernel: "off" } as JupyterState);
const NO_MARIMO = createStore({ status: "closed", running: false, runtimeStatus: null } as NotebookState);

function useJupyterKernel(path: string | null): RowKernel | null {
  useStore(jupyterSessionsStore, (s) => s.open); // look again when notebooks open or close
  const session = path ? peekJupyterSession(path) : undefined;
  const state = useStore(session?.store ?? NO_JUPYTER, (s) => s.kernel);
  const elsewhere = useStore(jupyterServerStore, (s) => {
    const onServer = !session && path && s.info ? pathOnServer(s.info, path) : null;
    return onServer ? s.running.find((k) => k.path === onServer) : undefined;
  });
  if (session) {
    const known = KERNEL_STATE[state];
    if (!known) return null;
    const alive = state === "idle" || state === "busy";
    return { ...known, restart: () => void session.askRestart(), shutDown: alive ? () => void session.shutdownKernel() : undefined };
  }
  if (!elsewhere) return null;
  return { ...(elsewhere.state === "busy" ? KERNEL_STATE.busy! : KERNEL_STATE.idle!), shutDown: () => void shutDownKernel(elsewhere.id) };
}

function useMarimoKernel(path: string | null): RowKernel | null {
  useStore(notebookSessionsStore, (s) => s.open);
  const session = path ? peekNotebookSession(path) : undefined;
  const store = session?.store ?? NO_MARIMO;
  const status = useStore(store, (s) => s.status);
  const running = useStore(store, (s) => s.running);
  const stopped = useStore(store, (s) => s.runtimeStatus === "ended" || s.runtimeStatus === "stopping");
  if (!session || status === "closed" || (status === "ready" && stopped)) return null;
  if (status === "connecting") return { label: "Starting…", dot: "starting" };
  if (status === "error") return { label: "Failed", dot: "error", restart: () => void session.connect() };
  return {
    label: running ? "Busy" : "Idle",
    dot: running ? "starting" : "running",
    restart: () => void session.restart(),
    shutDown: () => void session.shutdownKernel(),
  };
}
