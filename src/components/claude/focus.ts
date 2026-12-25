/** Put the cursor in the message box, once the Claude panel is on screen. */
export function focusComposer() {
  window.setTimeout(() => document.querySelector<HTMLTextAreaElement>(".cc-composer textarea")?.focus(), 30);
}
