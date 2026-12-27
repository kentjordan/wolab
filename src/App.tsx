import { useEffect, useLayoutEffect, useState } from "react";
import { listen } from "@tauri-apps/api/event";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { revealItemInDir } from "@tauri-apps/plugin-opener";
import { ipc, type ProjectMenuAction } from "./lib/ipc";
import { useStore } from "./lib/store";
import { fitWindow } from "./lib/windowSize";
import { closeTab, editorStore, saveAll, saveFile, setActive } from "./state/editor";
import { clearRecent, projectStore, setInlineEdit } from "./state/project";
import { setDashboard, setPanel, togglePanel, uiStore } from "./state/ui";
import { checkSetup } from "./state/setup";
import { closeProject, hasLastProject, openProject, pickAndOpenProject, quitApp, restoreLastProject } from "./state/workspace";
import { authStore } from "./state/auth";
import { closeAllViz } from "./state/viz";
import { busyConversations, closeSignIn, loadClaudeInfo } from "./state/claude";
import { ActivityBar, StatusBar, TitleBar } from "./components/Chrome";
import { Dashboard } from "./components/claude/Dashboard";
import { SignInDialog } from "./components/claude/SignIn";
import { ConnectServerDialog } from "./components/servers/ConnectServer";
import { focusComposer } from "./components/claude/focus";
import { NewProjectDialog } from "./components/NewProject";
import { Start } from "./components/Start";
import { jupyterHasPendingSaves } from "./state/jupyter";
import { closeNewProject, newProjectStore, openNewProject } from "./state/newProject";
import { DiffView } from "./components/editor/DiffView";
import { Workbench } from "./components/Layout";
import { VizDock, VizWindows } from "./components/viz/VizWindows";
import { Guard } from "./components/common/Guard";
import { ContextMenu, Dialog, Toasts } from "./components/common/Overlays";
import { useTheme } from "./components/common/useTheme";
import { QuickOpen, openQuickOpen } from "./components/QuickOpen";

export default function App() {
  const root = useStore(projectStore, (s) => s.root);
  const chatStyle = useStore(uiStore, (s) => s.chatStyle);
  useTheme();

  useEffect(() => {
    document.documentElement.dataset.chatStyle = chatStyle;
  }, [chatStyle]);

  // The project that was open last comes back without the start screen in between.
  const [restoring, setRestoring] = useState(hasLastProject);
  useEffect(() => {
    void restoreLastProject().finally(() => setRestoring(false));
  }, []);
  const inProject = root !== null || restoring;
  const fits = useWindowSize(inProject);

  useSetup();
  useGlobalShortcuts();
  useProjectMenu();
  useQuitGuard();
  useDropGuard();

  return (
    <div className="app">
      {fits && !inProject && <Start />}
      {fits && inProject && (
        <>
          <TitleBar />
          <div className="workbench">
            <ActivityBar />
            {root && <Workbench />}
          </div>
          {root && <VizDock />}
          <StatusBar />
        </>
      )}
      {root && (
        <Guard what="A chart window" place="overlay" onClose={closeAllViz}>
          <VizWindows />
        </Guard>
      )}
      <Guard what="A dialog" place="overlay" onClose={closeDialogs}>
        <QuickOpen />
        <DiffView />
        <Dashboard />
        <NewProjectDialog />
        <ConnectServerDialog />
        <SignInDialog />
        <Dialog />
        <ContextMenu />
        <Toasts />
      </Guard>
    </div>
  );
}

/** The window is small for the start screen and large for a project. Whether it has the right
 *  size by now: until then nothing is drawn, so that nothing jumps. */
function useWindowSize(inProject: boolean) {
  const [size, setSize] = useState(inProject);
  useLayoutEffect(() => {
    let current = true;
    const { done, stop } = fitWindow(inProject);
    void done.then(() => current && setSize(inProject));
    return () => {
      current = false;
      stop();
    };
  }, [inProject]);
  return size === inProject;
}

/** After an error in one of them. */
function closeDialogs() {
  uiStore.get().dialog?.resolve({ button: null });
  uiStore.set({ quickOpen: false, diff: null, dashboard: false, connectJupyter: false, contextMenu: null, toasts: [] });
  closeNewProject();
  closeSignIn();
}

const MAC = navigator.platform.startsWith("Mac");

/** While one is open, the shortcuts and the menu at the top of the screen do nothing. */
const modalOpen = () =>
  Boolean(uiStore.get().dialog || uiStore.get().connectJupyter || authStore.get().dialog || newProjectStore.get().template);

function useGlobalShortcuts() {
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      // On a Mac, Ctrl belongs to the shell (Ctrl+W, Ctrl+P, …) and to moving the cursor.
      const mod = MAC ? e.metaKey && !e.ctrlKey : e.ctrlKey;
      const key = e.key.toLowerCase();
      const stop = () => {
        e.preventDefault();
        e.stopPropagation();
      };
      if (modalOpen()) return;

      if (mod && e.altKey) {
        // With Option, `key` is a special character.
        if (e.code !== "KeyS") return;
        stop();
        void saveAll();
      } else if (mod && key === "s" && !e.shiftKey) {
        stop();
        const active = editorStore.get().active;
        if (active) void saveFile(active);
      } else if (mod && key === "p") {
        stop();
        openQuickOpen(e.shiftKey);
      } else if (mod && key === "o" && !e.shiftKey) {
        stop();
        void pickAndOpenProject();
      } else if (mod && key === "b" && !e.shiftKey) {
        stop();
        togglePanel("explorer");
      } else if ((mod && key === "j") || (e.ctrlKey && e.key === "`")) {
        stop();
        togglePanel("terminal");
      } else if (mod && key === "i" && !e.shiftKey) {
        stop();
        setDashboard(false);
        setPanel("claude", true);
        focusComposer();
      } else if (mod && key === "d" && e.shiftKey) {
        stop();
        setDashboard(!uiStore.get().dashboard);
      } else if (mod && key === "w" && !e.shiftKey) {
        stop();
        const active = editorStore.get().active;
        if (active) void closeTab(active);
      } else if (mod && e.shiftKey && (e.key === "]" || e.key === "[" || e.key === "}" || e.key === "{")) {
        stop();
        cycleTab(e.key === "]" || e.key === "}" ? 1 : -1);
      } else if (e.ctrlKey && e.key === "Tab") {
        stop();
        cycleTab(e.shiftKey ? -1 : 1);
      } else if (e.key === "Escape" && projectStore.get().inlineEdit) {
        setInlineEdit(null);
      }
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, []);
}

/** The Project menu at the top of the screen: it follows the recent projects and whether one
 *  is open, and what is chosen in it happens here. */
function useProjectMenu() {
  useEffect(() => {
    let sent: [string[], boolean] | null = null;
    const update = () => {
      const { recent, root } = projectStore.get();
      if (sent && sent[0] === recent && sent[1] === (root !== null)) return;
      sent = [recent, root !== null];
      void ipc.projectMenu(recent, root !== null).catch(() => undefined);
    };
    update();
    const unsubscribe = projectStore.subscribe(update);
    const unlisten = listen<ProjectMenuAction>("project-menu", ({ payload }) => {
      if (modalOpen()) return;
      const { root } = projectStore.get();
      switch (payload.action) {
        case "new":
          return openNewProject(payload.template);
        case "open":
          return void pickAndOpenProject();
        case "openRecent":
          return void openProject(payload.path);
        case "clearRecent":
          return clearRecent();
        case "reveal":
          return void (root && revealItemInDir(root));
        case "close":
          return void (root && closeProject());
      }
    });
    return () => {
      unsubscribe();
      void unlisten.then((f) => f());
    };
  }, []);
}

function cycleTab(delta: number) {
  const { tabs, active } = editorStore.get();
  if (!tabs.length) return;
  const i = tabs.findIndex((t) => t.path === active);
  setActive(tabs[(i + delta + tabs.length) % tabs.length].path);
}

/** Keep the webview from opening a file that is dropped where nothing takes it. */
function useDropGuard() {
  useEffect(() => {
    const ignore = (e: DragEvent) => {
      if (e.defaultPrevented || !e.dataTransfer?.types.includes("Files")) return;
      e.preventDefault();
      e.dataTransfer.dropEffect = "none";
    };
    window.addEventListener("dragover", ignore);
    window.addEventListener("drop", ignore);
    return () => {
      window.removeEventListener("dragover", ignore);
      window.removeEventListener("drop", ignore);
    };
  }, []);
}

/** Notice what the setup window has installed. */
function useSetup() {
  useEffect(() => {
    void checkSetup();
    const unlisten = listen("setup-closed", () => {
      void checkSetup();
      void loadClaudeInfo();
    });
    return () => void unlisten.then((f) => f());
  }, []);
}

/** Ask about unsaved changes before the window closes or the app quits. */
function useQuitGuard() {
  useEffect(() => {
    const win = getCurrentWindow();
    const unlistenClose = win.onCloseRequested(async (event) => {
      if (!editorStore.get().tabs.some((t) => t.dirty) && !jupyterHasPendingSaves() && !busyConversations().length) return;
      event.preventDefault();
      await quitApp();
    });
    const unlistenQuit = listen("quit-requested", () => void quitApp());
    return () => {
      void unlistenClose.then((f) => f());
      void unlistenQuit.then((f) => f());
    };
  }, []);
}
