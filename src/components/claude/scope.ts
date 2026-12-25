// Which conversation a chat item belongs to. In the panel that is the open one;
// the dashboard shows items of others.
import { createContext, useContext } from "react";
import { relative } from "../../lib/paths";
import { respondPermission } from "../../state/claude";
import { projectStore } from "../../state/project";

/** The conversation the items belong to, when it isn't the one in the panel. */
export const ConversationScope = createContext<{ id: string; root: string } | null>(null);

/** Paths relative to the conversation's project. */
export function useRel() {
  const scope = useContext(ConversationScope);
  const root = scope?.root ?? projectStore.get().root;
  return (p: string) => (root ? relative(root, p) : p);
}

export function useRespond() {
  const scope = useContext(ConversationScope);
  return (id: string, decision: "allow" | "always" | "deny", opts?: Parameters<typeof respondPermission>[2]) => respondPermission(id, decision, opts, scope?.id);
}
