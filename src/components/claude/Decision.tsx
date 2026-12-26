// The answers to Claude's requests, on the card in the chat and in the editor.
import { alwaysLabel } from "../../lib/claudeTools";
import { useStore } from "../../lib/store";
import { planFeedback } from "../../state/reviews";
import type { useRespond } from "./scope";

interface Props {
  id: string;
  suggestions: unknown[];
  respond: ReturnType<typeof useRespond>;
}

export function ApprovalDecision({ id, suggestions, command, respond, takeFocus }: Props & { command?: unknown; takeFocus?: boolean }) {
  const always = alwaysLabel(suggestions, command);
  return (
    <div className="permission-actions">
      <button className="btn small" onClick={() => respond(id, "deny")}>
        Deny
      </button>
      {always && (
        <button className="btn small" onClick={() => respond(id, "always")} title={always}>
          {always}
        </button>
      )}
      <button className="btn small primary" autoFocus={takeFocus} onClick={() => respond(id, "allow")}>
        Allow once
      </button>
    </div>
  );
}

export function PlanDecision({ id, suggestions, respond }: Props) {
  const feedback = useStore(planFeedback, (s) => s[id] ?? "");
  const answer = (approve: boolean) => {
    if (approve) respond(id, suggestions.length ? "always" : "allow");
    else respond(id, "deny", { message: feedback.trim() ? `Keep planning. Feedback: ${feedback.trim()}` : "Keep planning; the user did not approve this plan yet." });
    planFeedback.set({ [id]: undefined });
  };
  return (
    <>
      <input
        className="text-input small"
        placeholder="Feedback for Claude (optional)…"
        value={feedback}
        onChange={(e) => planFeedback.set({ [id]: e.target.value })}
        onKeyDown={(e) => {
          // Feedback means another round. Approving always takes a click.
          if (e.key === "Enter" && !e.nativeEvent.isComposing && feedback.trim()) answer(false);
        }}
      />
      <div className="permission-actions">
        <button className="btn small" onClick={() => answer(false)}>
          Keep planning
        </button>
        <button className="btn small primary" onClick={() => answer(true)}>
          Approve plan
        </button>
      </div>
    </>
  );
}
