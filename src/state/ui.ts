// Cross-cutting UI state: theme, panels, toasts, dialogs and context menus.
import type { ReactNode } from "react";
import { createStore, storage } from "../lib/store";

export type Theme = "dark" | "light";
/** "explorer" is the side panel, which shows one of the side views. */
export type PanelId = "explorer" | "claude" | "terminal";
export type SideView = "explorer" | "servers";
/** A tab of the Servers panel. */
export type ServerKind = "jupyter" | "marimo";
/** Where the Claude Code panel lives. */
export type ClaudeDock = "left" | "right" | "top" | "bottom" | "floating";

/** Visual template for the Claude Code panel. */
export type ChatStyle = "studio" | "messages" | "terminal" | "paper" | "threads";

export const CHAT_STYLES: { id: ChatStyle; label: string; hint: string }[] = [
  { id: "studio", label: "Studio", hint: "Cards with tool details" },
  { id: "messages", label: "Messages", hint: "iMessage-style bubbles" },
  { id: "terminal", label: "Terminal", hint: "Monospace, CLI-like" },
  { id: "paper", label: "Paper", hint: "Airy, document-like" },
  { id: "threads", label: "Threads", hint: "Avatars and names, compact" },
];

/** When the floating Claude window turns translucent (frosted) while inactive. */
export type FloatingFade = "off" | "unfocused" | "unhovered" | "both";
export type FloatingFadeLevel = "light" | "medium" | "strong";

export interface FloatingRect {
  x: number;
  y: number;
  w: number;
  h: number;
}

export interface Toast {
  id: number;
  kind: "info" | "success" | "warning" | "error";
  message: string;
  detail?: string;
  action?: ToastAction;
}

export interface ToastAction {
  label: string;
  run: () => void;
  /** It leads to a session of Claude. The dashboard shows them all: the notice goes when that opens. */
  session?: boolean;
}

export interface DialogButton {
  id: string;
  label: string;
  variant?: "primary" | "danger" | "default";
}

export interface DialogRequest {
  title: string;
  message?: ReactNode;
  input?: { value: string; placeholder?: string; selectBaseName?: boolean };
  buttons: DialogButton[];
  resolve: (result: { button: string | null; value?: string }) => void;
}

export interface ContextMenuItem {
  label: string;
  /** A color dot before the label (e.g. tab group colors). */
  swatch?: string;
  shortcut?: string;
  danger?: boolean;
  disabled?: boolean;
  separator?: boolean;
  action?: () => void;
}

export interface ContextMenuState {
  x: number;
  y: number;
  items: ContextMenuItem[];
}

export interface DiffRequest {
  title: string;
  language: string;
  original: string;
  modified: string;
}

interface UiState {
  theme: Theme;
  claudeDock: ClaudeDock;
  floatingRect: FloatingRect;
  floatingFade: FloatingFade;
  floatingFadeLevel: FloatingFadeLevel;
  chatStyle: ChatStyle;
  diff: DiffRequest | null;
  panels: Record<PanelId, boolean>;
  sideView: SideView;
  server: ServerKind;
  toasts: Toast[];
  dialog: DialogRequest | null;
  contextMenu: ContextMenuState | null;
  quickOpen: boolean;
  /** The Claude Code dashboard, and the session it opened for. */
  dashboard: boolean;
  dashboardSession: string | null;
  /** The "Connect to a Jupyter server" dialog. */
  connectJupyter: boolean;
  /** In the code editor, with the lines that are selected. */
  cursor: { path: string; line: number; column: number; selected: number; lines: [number, number] | null } | null;
}

const savedPanels = storage.get<Record<PanelId, boolean>>("an.panels", { explorer: true, claude: true, terminal: false });

export const uiStore = createStore<UiState>({
  theme: storage.get<Theme>("an.theme", "dark"),
  claudeDock: storage.get<ClaudeDock>("an.claudeDock", "right"),
  floatingRect: storage.get<FloatingRect>("an.floatingRect", { x: 120, y: 90, w: 440, h: 620 }),
  floatingFade: storage.get<FloatingFade>("an.floatingFade", "both"),
  floatingFadeLevel: storage.get<FloatingFadeLevel>("an.floatingFadeLevel", "medium"),
  chatStyle: storage.get<ChatStyle>("an.chatStyle", "studio"),
  diff: null,
  panels: savedPanels,
  sideView: storage.get<SideView>("an.sideView", "explorer"),
  server: storage.get<ServerKind>("an.server", "jupyter"),
  toasts: [],
  dialog: null,
  contextMenu: null,
  quickOpen: false,
  dashboard: false,
  dashboardSession: null,
  connectJupyter: false,
  cursor: null,
});

export function setTheme(theme: Theme) {
  storage.set("an.theme", theme);
  uiStore.set({ theme });
}

export function setClaudeDock(claudeDock: ClaudeDock) {
  storage.set("an.claudeDock", claudeDock);
  uiStore.set({ claudeDock });
  setPanel("claude", true);
}

export function setChatStyle(chatStyle: ChatStyle) {
  storage.set("an.chatStyle", chatStyle);
  uiStore.set({ chatStyle });
}

export function setFloatingFade(floatingFade: FloatingFade) {
  storage.set("an.floatingFade", floatingFade);
  uiStore.set({ floatingFade });
}

export function setFloatingFadeLevel(floatingFadeLevel: FloatingFadeLevel) {
  storage.set("an.floatingFadeLevel", floatingFadeLevel);
  uiStore.set({ floatingFadeLevel });
}

export function setFloatingRect(floatingRect: FloatingRect, persist = true) {
  uiStore.set({ floatingRect });
  if (persist) storage.set("an.floatingRect", floatingRect);
}

/** Last pixel sizes of docked panes (read when a pane mounts; not reactive). */
export const paneSizes: Record<"explorer" | "claudeWidth" | "claudeHeight" | "terminal", number> = {
  explorer: 250,
  claudeWidth: 400,
  claudeHeight: 300,
  terminal: 260,
  ...storage.get<Partial<Record<string, number>>>("an.paneSizes", {}),
};

let paneSizeTimer: number | undefined;
export function rememberPaneSize(key: keyof typeof paneSizes, px: number) {
  if (px < 40) return;
  paneSizes[key] = Math.round(px);
  window.clearTimeout(paneSizeTimer);
  paneSizeTimer = window.setTimeout(() => storage.set("an.paneSizes", paneSizes), 400);
}

export function setPanel(id: PanelId, open: boolean) {
  const panels = { ...uiStore.get().panels, [id]: open };
  if (panels[id] === uiStore.get().panels[id]) return;
  storage.set("an.panels", panels);
  uiStore.set({ panels });
}

export function togglePanel(id: PanelId) {
  setPanel(id, !uiStore.get().panels[id]);
}

/** Show the files or the servers in the side panel. */
export function showSideView(sideView: SideView) {
  if (uiStore.get().sideView !== sideView) {
    storage.set("an.sideView", sideView);
    uiStore.set({ sideView });
  }
  setPanel("explorer", true);
}

/** Show a side view, or hide the side panel when it already shows it. */
export function toggleSideView(view: SideView) {
  const { panels, sideView } = uiStore.get();
  if (panels.explorer && sideView === view) setPanel("explorer", false);
  else showSideView(view);
}

export function selectServer(server: ServerKind) {
  storage.set("an.server", server);
  uiStore.set({ server });
}

export function showServer(server: ServerKind) {
  selectServer(server);
  showSideView("servers");
}

/** How a project opens: its files on the left, Claude Code on the right. */
export function resetLayout() {
  setDashboard(false);
  showSideView("explorer");
  setClaudeDock("right");
  setPanel("terminal", false);
}

let toastId = 0;
export function notify(kind: Toast["kind"], message: string, detail?: string, timeoutMs?: number, action?: ToastAction) {
  const id = ++toastId;
  uiStore.set((s) => ({ toasts: [...s.toasts.slice(-4), { id, kind, message, detail, action }] }));
  const ttl = timeoutMs ?? (kind === "error" ? 9000 : 4000);
  window.setTimeout(() => dismissToast(id), ttl);
}

/** A deleted cell can be brought back for a while. */
export function notifyDeleted(undo: () => void) {
  notify("info", "Cell deleted", undefined, 8000, { label: "Undo", run: undo });
}

export function dismissToast(id: number) {
  uiStore.set((s) => ({ toasts: s.toasts.filter((t) => t.id !== id) }));
}

export function showDialog(req: Omit<DialogRequest, "resolve">): Promise<{ button: string | null; value?: string }> {
  return new Promise((resolve) => {
    uiStore.set({
      dialog: {
        ...req,
        resolve: (result) => {
          uiStore.set({ dialog: null });
          resolve(result);
        },
      },
    });
  });
}

export async function confirmDialog(title: string, message: ReactNode, confirmLabel = "OK", danger = false) {
  const { button } = await showDialog({
    title,
    message,
    buttons: [
      { id: "cancel", label: "Cancel" },
      { id: "ok", label: confirmLabel, variant: danger ? "danger" : "primary" },
    ],
  });
  return button === "ok";
}

export async function promptDialog(title: string, value = "", placeholder?: string, confirmLabel = "OK") {
  const result = await showDialog({
    title,
    input: { value, placeholder, selectBaseName: true },
    buttons: [
      { id: "cancel", label: "Cancel" },
      { id: "ok", label: confirmLabel, variant: "primary" },
    ],
  });
  return result.button === "ok" ? (result.value ?? "").trim() : null;
}

export function openContextMenu(e: { clientX: number; clientY: number; currentTarget?: unknown; preventDefault(): void }, items: ContextMenuItem[]) {
  e.preventDefault();
  let { clientX: x, clientY: y } = e;
  // Opened with the keyboard: below the button.
  if (!x && !y && e.currentTarget instanceof Element) {
    const button = e.currentTarget.getBoundingClientRect();
    [x, y] = [button.left, button.bottom + 4];
  }
  uiStore.set({ contextMenu: { x, y, items } });
}

export function closeContextMenu() {
  if (uiStore.get().contextMenu) uiStore.set({ contextMenu: null });
}

export function openDiff(diff: DiffRequest) {
  uiStore.set({ diff });
}

export function closeDiff() {
  uiStore.set({ diff: null });
}

export function setDashboard(dashboard: boolean, session: string | null = null) {
  const { dashboard: before, toasts } = uiStore.get();
  if (before !== dashboard) uiStore.set({ dashboard, dashboardSession: session, toasts: dashboard ? toasts.filter((t) => !t.action?.session) : toasts });
}

export function setConnectJupyter(connectJupyter: boolean) {
  uiStore.set({ connectJupyter });
}
