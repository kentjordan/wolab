// Welcome screen (no project open) and the "New project" dialog.
import { useEffect, useRef, useState } from "react";
import { open as openDialog } from "@tauri-apps/plugin-dialog";
import { APP_NAME } from "../lib/app";
import { useStore } from "../lib/store";
import { basename } from "../lib/paths";
import { ipc, type ProjectTemplate } from "../lib/ipc";
import { authStore, canSignOut, planLabel } from "../state/auth";
import { claudeStore, loadClaudeInfo, openSignIn, signOut } from "../state/claude";
import { projectStore, removeRecent } from "../state/project";
import { setupStore } from "../state/setup";
import { openProject, pickAndOpenProject } from "../state/workspace";
import {
  TEMPLATES,
  closeNewProject,
  createProject,
  nameProblem,
  newProjectStore,
  openCreatedAnyway,
  openNewProject,
  rememberedParent,
  suggestName,
  templateInfo,
} from "../state/newProject";
import { ClaudeMark } from "./claude/ClaudeMark";
import { PythonSelect } from "./common/PythonSelect";
import { ProjectFiles } from "./ProjectFiles";
import {
  BookOpenText,
  Check,
  ChevronRight,
  CircleCheck,
  CircleDashed,
  CircleX,
  FileCode,
  Folder,
  FolderOpen,
  LoaderCircle,
  NotebookPen,
  TriangleExclamationPoint,
  X,
} from "./icons";

const TEMPLATE_ICON: Record<ProjectTemplate, typeof Folder> = {
  empty: Folder,
  notebook: NotebookPen,
  jupyter: BookOpenText,
  python: FileCode,
};

export function Welcome() {
  const recent = useStore(projectStore, (s) => s.recent);
  const info = useStore(claudeStore, (s) => s.info);
  const incomplete = useStore(setupStore, (s) => s.incomplete);
  useEffect(() => {
    if (!info) void loadClaudeInfo();
  }, [info]);

  return (
    <div className="welcome">
      <div className="welcome-inner">
        <header className="welcome-hero">
          <img className="welcome-logo" src="/wolab.svg" alt="" />
          <h1>{APP_NAME}</h1>
          <p className="muted">Code, notebooks and a terminal, with Claude Code working alongside you.</p>
        </header>

        <section className="welcome-section">
          <div className="welcome-section-title">Start a new project</div>
          <div className="template-grid">
            {TEMPLATES.map((t) => {
              const Icon = TEMPLATE_ICON[t.id];
              return (
                <button key={t.id} className={`template-card tpl-${t.id}`} onClick={() => openNewProject(t.id)}>
                  <span className="template-icon">
                    <Icon size={18} />
                  </span>
                  <span className="template-name">{t.title}</span>
                  <span className="template-desc">{t.description}</span>
                </button>
              );
            })}
          </div>
        </section>

        <section className="welcome-section">
          <div className="welcome-section-title">Open</div>
          <button className="welcome-open" onClick={() => void pickAndOpenProject()}>
            <FolderOpen size={16} />
            <span>Open folder…</span>
            <kbd>⌘O</kbd>
          </button>
          {recent.length > 0 && (
            <div className="recent-list">
              {recent.map((r) => (
                <div key={r} className="recent-item" role="button" tabIndex={0} onClick={() => void openProject(r)} onKeyDown={(e) => e.key === "Enter" && void openProject(r)}>
                  <Folder size={14} />
                  <span className="recent-name">{basename(r)}</span>
                  <span className="recent-path">{r}</span>
                  <button
                    className="icon-btn tiny"
                    onClick={(e) => {
                      e.stopPropagation();
                      removeRecent(r);
                    }}
                    aria-label="Remove from recent"
                    title="Remove from recent"
                  >
                    <X size={11} />
                  </button>
                </div>
              ))}
            </div>
          )}
        </section>

        {incomplete ? <SetupIncomplete /> : <ClaudeStatus />}
      </div>
    </div>
  );
}

function SetupIncomplete() {
  return (
    <div className="welcome-sign-in">
      <CircleDashed size={18} className="muted" />
      <span>
        <b>wolab isn't completely set up</b>
        <span>Claude Code, notebooks or data previews can't be used yet.</span>
      </span>
      <button className="btn primary" onClick={() => void ipc.setupOpen()}>
        Set up…
      </button>
    </div>
  );
}

/** Whether Claude Code is there and who is signed in to it. */
function ClaudeStatus() {
  const info = useStore(claudeStore, (s) => s.info);
  const signedIn = useStore(authStore, (s) => s.signedIn);
  const account = useStore(authStore, (s) => s.account);
  const signingOut = useStore(authStore, (s) => s.signingOut);
  if (!info) return <div className="env-check">Checking for Claude Code…</div>;
  if (!info.runtime)
    return (
      <div className="env-check">
        <CircleX size={13} className="err" />
        <span>
          Claude Code Python SDK unavailable: install <code>uv</code> or <code>pip install claude-agent-sdk</code>
        </span>
      </div>
    );
  if (signedIn === false)
    return (
      <div className="welcome-sign-in">
        <ClaudeMark size={20} />
        <span>
          <b>Claude Code is not signed in</b>
          <span>Sign in to work with Claude in your projects.</span>
        </span>
        <button className="btn primary" onClick={openSignIn}>
          Sign in
        </button>
      </div>
    );
  if (!account)
    return (
      <div className="env-check" title={info.runtimePath ?? undefined}>
        Claude Code runs on {info.runtime === "uv" ? "uv" : "Python"}
      </div>
    );
  return (
    <div className="env-check" title={account.email ?? undefined}>
      <CircleCheck size={13} className="ok" />
      <span>Signed in to Claude Code · {planLabel(account)}</span>
      {signingOut ? (
        <span className="env-check-busy">
          <LoaderCircle size={12} className="spin" /> Signing out…
        </span>
      ) : (
        canSignOut(account) && (
          <button className="link-btn" onClick={() => void signOut()}>
            Sign out
          </button>
        )
      )}
    </div>
  );
}

/** Middle-truncated path for narrow fields. */
function shortPath(p: string, max = 46) {
  const home = p.match(/^\/Users\/[^/]+/)?.[0];
  const shown = home ? "~" + p.slice(home.length) : p;
  return shown.length <= max ? shown : shown.slice(0, 14) + "…" + shown.slice(-(max - 15));
}

export function NewProjectDialog() {
  const template = useStore(newProjectStore, (s) => s.template);
  if (!template) return null;
  return <NewProjectInner key={template} template={template} />;
}

function NewProjectInner({ template }: { template: ProjectTemplate }) {
  const phase = useStore(newProjectStore, (s) => s.phase);
  const steps = useStore(newProjectStore, (s) => s.steps);
  const log = useStore(newProjectStore, (s) => s.log);
  const error = useStore(newProjectStore, (s) => s.error);
  const tools = useStore(newProjectStore, (s) => s.tools);
  const files = useStore(newProjectStore, (s) => s.files);
  const info = templateInfo(template);
  const Icon = TEMPLATE_ICON[template];

  const [parent, setParent] = useState<string | null>(rememberedParent());
  const [name, setName] = useState("");
  const [picked, setPicked] = useState<string | null>(null);
  const [touched, setTouched] = useState(false);
  const [selectName, setSelectName] = useState(false);
  const [showLog, setShowLog] = useState(false);
  const nameRef = useRef<HTMLInputElement>(null);
  const logRef = useRef<HTMLPreElement>(null);

  // Default location: the last one used, else ~/Documents.
  useEffect(() => {
    if (!parent && tools?.defaultParent) setParent(tools.defaultParent);
  }, [parent, tools]);

  // Suggest a free folder name until the user types their own.
  useEffect(() => {
    if (!parent || touched) return;
    let live = true;
    void suggestName(parent, template).then((n) => {
      if (!live) return;
      setName(n);
      setSelectName(true);
    });
    return () => {
      live = false;
    };
  }, [parent, template, touched]);

  // Select the suggested name so typing replaces it.
  useEffect(() => {
    if (!selectName) return;
    nameRef.current?.select();
    setSelectName(false);
  }, [selectName, name]);

  // After a failure the log opens by itself: its end tells why.
  useEffect(() => {
    if (phase === "setup-failed") setShowLog(true);
  }, [phase]);

  useEffect(() => {
    if (showLog && logRef.current) logRef.current.scrollTop = logRef.current.scrollHeight;
  }, [log, showLog]);

  const busy = phase === "creating";
  const problem = touched ? nameProblem(name) : null;
  const canCreate = !!parent && !nameProblem(name) && !busy;
  const needsEnv = template !== "empty";
  const envTool = tools ? (tools.uv ? "uv" : tools.python ? "python -m venv" : null) : undefined;
  // Without uv it is whatever Python is installed.
  const python = needsEnv && tools?.uv ? (picked ?? tools.pythonVersion) : null;

  const chooseParent = async () => {
    const picked = await openDialog({ directory: true, multiple: false, title: "Choose where to create the project", defaultPath: parent ?? undefined });
    if (typeof picked === "string") setParent(picked);
  };

  const submit = () => {
    if (canCreate && parent) void createProject(parent, name, python);
  };

  return (
    <div className="modal-backdrop" onMouseDown={(e) => e.target === e.currentTarget && !busy && closeNewProject()}>
      <div
        className="modal np-modal"
        role="dialog"
        aria-label={`New ${info.title}`}
        onKeyDown={(e) => {
          if (e.key === "Escape" && !busy) closeNewProject();
        }}
      >
        <ProjectFiles name={name.trim()} files={files} installs={info.installs} />
        <div className="np-main">
          <div className="np-head">
            <span className={`template-icon tpl-${template}`}>
              <Icon size={17} />
            </span>
            <div className="np-head-text">
              <div className="modal-title">New project · {info.title}</div>
              <div className="np-sub">{info.description}</div>
            </div>
          </div>

          {phase === "form" ? (
            <form
              className="np-form"
              onSubmit={(e) => {
                e.preventDefault();
                submit();
              }}
            >
              <label className="np-field">
                <span className="np-label">Name</span>
                <input
                  ref={nameRef}
                  className={`text-input${problem ? " invalid" : ""}`}
                  value={name}
                  autoFocus
                  spellCheck={false}
                  onChange={(e) => {
                    setTouched(true);
                    setName(e.target.value);
                  }}
                />
              </label>
              <div className="np-field">
                <span className="np-label">Location</span>
                <div className="np-location">
                  <span className="np-path" title={parent ?? ""}>
                    <Folder size={13} /> {parent ? shortPath(parent) : "…"}
                  </span>
                  <button type="button" className="btn small" onClick={() => void chooseParent()}>
                    Change…
                  </button>
                </div>
              </div>
              {python && (
                <label className="np-field">
                  <span className="np-label">Python</span>
                  <PythonSelect value={python} onChange={setPicked} />
                </label>
              )}
              {needsEnv && envTool === null && (
                <div className="np-warn">
                  <TriangleExclamationPoint size={13} /> Neither uv nor Python 3 was found. The folder will be created, but not its environment.
                </div>
              )}
              {(problem || error) && <div className="np-error">{problem ?? error}</div>}
              <div className="modal-buttons">
                {needsEnv && envTool && <span className="np-tool">Environment via {envTool}</span>}
                <button type="button" className="btn" onClick={closeNewProject}>
                  Cancel
                </button>
                <button type="submit" className="btn primary" disabled={!canCreate}>
                  Create
                </button>
              </div>
            </form>
          ) : (
            <div className="np-progress">
              <ul className="np-steps">
                {steps.map((s) => (
                  <li key={s.id} className={`np-step ${s.state}`}>
                    {s.state === "running" ? <LoaderCircle size={14} className="spin" /> : s.state === "done" ? <Check size={14} /> : <CircleX size={14} />}
                    {s.label}
                  </li>
                ))}
                {busy && steps.every((s) => s.state === "done") && (
                  <li className="np-step running">
                    <LoaderCircle size={14} className="spin" /> Opening project…
                  </li>
                )}
              </ul>
              {phase === "setup-failed" && (
                <div className="np-error">
                  The project folder was created, but setting up its environment failed.
                  {error && <pre className="np-error-detail">{error}</pre>}
                </div>
              )}
              {log.length > 0 && (
                <>
                  <button type="button" className={`np-log-toggle${showLog ? " open" : ""}`} onClick={() => setShowLog(!showLog)}>
                    <ChevronRight size={12} /> Details
                  </button>
                  {showLog && (
                    <pre className="np-log" ref={logRef}>
                      {log.join("\n")}
                    </pre>
                  )}
                </>
              )}
              {phase === "setup-failed" && (
                <div className="modal-buttons">
                  <button className="btn" onClick={closeNewProject}>
                    Close
                  </button>
                  <button className="btn primary" onClick={() => void openCreatedAnyway()}>
                    Open project anyway
                  </button>
                </div>
              )}
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
