---
name: commit
description: Commits the current changes to git, as small separate commits with clear messages. Use when the user asks for a commit, never on your own.
argument-hint: "[what to commit]"
---

Commit the current changes. $ARGUMENTS

1. Look at them with `git status`, `git diff` and `git log --oneline -10`. If the folder is no git repository yet, start one with `git init`.
2. Leave out what doesn't belong into git: passwords and keys, personal data, large data files, generated files. Add those to `.gitignore` and mention it.
3. Sort the rest into groups: one commit for each feature, fix or other change that makes sense on its own. If one file has changes for two groups, stage them separately with `git apply --cached`.
4. Commit each group. The first line of the message says what the change does, in the imperative and in at most 72 characters ("Add a moving average to the price chart"). If the reason isn't obvious, explain it after an empty line. Follow the style of earlier commits if there are any.
5. Show the new commits with `git log --oneline`. Don't push unless you were asked to.
