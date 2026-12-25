@AGENTS.md

<!--
Claude Code reads this file at the start of every conversation, and AGENTS.md
through the line above. Other AI agents read AGENTS.md, so what all of them
should know belongs there. Also for Claude Code:

  .claude/skills    instructions for one kind of task: Claude picks them when
                    they fit, or you type / and the name
  .claude/rules     load when Claude opens a matching file
  .claude/agents    helpers with a conversation of their own, e.g. a reviewer
  CLAUDE.local.md   your personal notes for this project (git ignores the file)

Claude doesn't get to see this comment.
-->

## Claude Code

- Plan first if a change touches several files, or if there is more than one sensible way to do it.
- After a larger change, have the `code-reviewer` agent look at it before you call it done.
- When the user corrects something that holds for this project in general, add it to `AGENTS.md` in one line.
