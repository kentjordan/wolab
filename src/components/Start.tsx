// The start screen: a new project from a template, or one that was open before.
import { useEffect, useRef, useState } from "react";
import { revealItemInDir } from "@tauri-apps/plugin-opener";
import { ago } from "../lib/ago";
import { APP_NAME } from "../lib/app";
import { ipc, type ProjectSummary } from "../lib/ipc";
import { basename } from "../lib/paths";
import { useStore } from "../lib/store";
import { authStore, canSignOut, planLabel } from "../state/auth";
import { claudeStore, loadClaudeInfo, openSignIn, signOut } from "../state/claude";
import { TEMPLATES, openNewProject } from "../state/newProject";
import { projectStore, removeRecent } from "../state/project";
import { setupStore } from "../state/setup";
import { openContextMenu } from "../state/ui";
import { openProject, pickAndOpenProject } from "../state/workspace";
import { TEMPLATE_ICON } from "./NewProject";
import { StartWindow } from "./StartWindow";
import { Folder, LoaderCircle } from "./icons";
import { JupyterLogo, MarimoLogo } from "./logos";

/** Logos are filled, so they have to be a little larger than the icons next to them. */
const isLogo = (icon: unknown) => icon === JupyterLogo || icon === MarimoLogo;

export function Start() {
  return (
    <StartWindow
      title={APP_NAME}
      text="A local-first Agentic Data Environment for data professionals."
      heading="Recent projects"
      panel={<RecentProjects />}
      foot={
        <>
          <ClaudeStatus />
          <button className="pill" title="⌘O" onClick={() => void pickAndOpenProject()}>
            Open folder…
          </button>
        </>
      }
    >
      <section>
        <h3>Start a new project</h3>
        <div className="start-cards">
          {TEMPLATES.map((t) => {
            const Icon = TEMPLATE_ICON[t.id];
            return (
              <button key={t.id} className="start-card" title={t.description} onClick={() => openNewProject(t.id)}>
                <Icon size={isLogo(Icon) ? 20 : 17} />
                {t.title}
              </button>
            );
          })}
        </div>
      </section>
    </StartWindow>
  );
}

function RecentProjects() {
  const recent = useStore(projectStore, (s) => s.recent);
  const [picked, setPicked] = useState<string | null>(null);
  const selected = picked && recent.includes(picked) ? picked : recent[0];

  // The arrow keys go through the list, Return opens the project.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.defaultPrevented || e.metaKey || e.ctrlKey || e.altKey || document.querySelector(".modal-backdrop, .context-menu")) return;
      const step = e.key === "ArrowDown" ? 1 : e.key === "ArrowUp" ? -1 : 0;
      if (step) {
        e.preventDefault();
        setPicked(recent[Math.min(Math.max(recent.indexOf(selected) + step, 0), recent.length - 1)]);
      } else if (e.key === "Enter" && selected && !(e.target instanceof HTMLButtonElement)) void openProject(selected);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [recent, selected]);

  if (!recent.length) return <p className="start-empty">Projects you open appear here.</p>;
  return (
    <ul className="start-list">
      {recent.map((path) => (
        <RecentProject key={path} path={path} selected={path === selected} onSelect={() => setPicked(path)} />
      ))}
    </ul>
  );
}

const KIND_LABEL = { marimo: "marimo", jupyter: "Jupyter", python: "Python", folder: "Folder" };
const KIND_ICON = { marimo: TEMPLATE_ICON.notebook, jupyter: TEMPLATE_ICON.jupyter, python: TEMPLATE_ICON.python, folder: Folder };

function RecentProject({ path, selected, onSelect }: { path: string; selected: boolean; onSelect: () => void }) {
  const usedAt = useStore(projectStore, (s) => s.usedAt[path]);
  const [about, setAbout] = useState<ProjectSummary | null>(null);
  const ref = useRef<HTMLLIElement>(null);
  const show = () => selected && ref.current?.scrollIntoView({ block: "nearest", behavior: "smooth" });
  useEffect(() => {
    let current = true;
    void ipc.projectSummary(path).then((s) => current && setAbout(s));
    return () => {
      current = false;
    };
  }, [path]);

  const place = path.replace(/^\/Users\/[^/]+/, "~");
  const slash = place.lastIndexOf("/");
  const gone = about?.kind === null;
  const Icon = KIND_ICON[about?.kind ?? "folder"];
  const python = about?.python && `Python ${about.python}`;
  const kind = about?.kind && (about.kind === "python" && python ? python : [KIND_LABEL[about.kind], python].filter(Boolean).join(", "));
  // Projects from before wolab kept the time show when something changed in them.
  const at = usedAt ?? about?.changedMs;
  return (
    // Its details may open below the edge of the list.
    <li ref={ref} className={`${selected ? "selected" : ""}${gone ? " gone" : ""}`} onTransitionEnd={show}>
      <button
        className="start-row"
        aria-expanded={selected}
        onClick={onSelect}
        onDoubleClick={() => void openProject(path)}
        onContextMenu={(e) => {
          onSelect();
          openContextMenu(e, [
            { label: "Open Project", action: () => void openProject(path), disabled: gone },
            { label: "Reveal in Finder", action: () => void revealItemInDir(path), disabled: gone },
            { separator: true, label: "" },
            { label: "Remove from Recent Projects", action: () => removeRecent(path) },
          ]);
        }}
      >
        <Icon size={isLogo(Icon) ? 19 : 16} />
        <b>{basename(path)}</b>
        {at && !gone && <time title={new Date(at).toLocaleString()}>{ago(at)}</time>}
        <span>{gone ? "Folder not found" : kind}</span>
      </button>
      <div className="start-more" inert={!selected}>
        <div>
          <dl>
            {!gone && (
              <div>
                <dt>Environment</dt>
                <dd>{about?.venv ? `${about.venv}, ${about.packages} package${about.packages === 1 ? "" : "s"}` : about && "None yet"}</dd>
              </div>
            )}
            <div title={path}>
              <dt>Location</dt>
              {/* The name of the folder stays readable, the way to it may be cut off. */}
              <dd>
                <span>{place.slice(0, slash)}</span>
                <span>{place.slice(slash)}</span>
              </dd>
            </div>
          </dl>
          {gone ? (
            <button className="pill" onClick={() => removeRecent(path)}>
              Remove from list
            </button>
          ) : (
            <button className="pill primary" onClick={() => void openProject(path)}>
              Open project
            </button>
          )}
        </div>
      </div>
    </li>
  );
}

/** Whether Claude Code can be used, and who is signed in to it. */
function ClaudeStatus() {
  const incomplete = useStore(setupStore, (s) => s.incomplete);
  const info = useStore(claudeStore, (s) => s.info);
  const signedIn = useStore(authStore, (s) => s.signedIn);
  const account = useStore(authStore, (s) => s.account);
  const signingOut = useStore(authStore, (s) => s.signingOut);
  useEffect(() => {
    if (!info) void loadClaudeInfo();
  }, [info]);

  if (incomplete)
    return (
      <p>
        Not everything is installed yet <button onClick={() => void ipc.setupOpen()}>Set up…</button>
      </p>
    );
  if (info && !info.runtime) return <p>Claude Code needs uv, which was not found</p>;
  if (signedIn === false)
    return (
      <p>
        Not signed in to Claude Code <button onClick={openSignIn}>Sign in</button>
      </p>
    );
  if (!account) return <p />;
  return (
    <p title={account.email ?? undefined}>
      Signed in to Claude Code <b>{planLabel(account)}</b>{" "}
      {signingOut ? (
        <span className="start-busy">
          <LoaderCircle size={12} className="spin" /> Signing out…
        </span>
      ) : (
        canSignOut(account) && <button onClick={() => void signOut()}>Sign out</button>
      )}
    </p>
  );
}
