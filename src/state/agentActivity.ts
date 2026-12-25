// Whether Claude Code is working on the open project, for views that label
// where a change came from. `claude.ts` provides the answer; keeping this apart
// spares the notebook modules from importing it.
export const agentActivity = { busy: () => false };
