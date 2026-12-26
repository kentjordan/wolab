import { claudeStore } from "../../state/claude";

/** Whether a new prompt may take the keyboard: only if nobody is typing. A key
 *  meant for something else must never answer it. */
export function mayTakeFocus() {
  const el = document.activeElement;
  if (!el || el === document.body) return true;
  return !!el.closest(".claude-panel") && !claudeStore.get().draft;
}

/** Put the cursor in the message box, once the Claude panel is on screen. */
export function focusComposer() {
  window.setTimeout(() => document.querySelector<HTMLTextAreaElement>(".cc-composer textarea")?.focus(), 30);
}
