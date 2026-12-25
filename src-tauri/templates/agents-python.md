# {name}

<!-- What is this project for? A sentence or two help every AI agent that works here. -->

A Python project. The program starts in `main.py`.

## Commands

- Run the program: `{python} main.py`
- Add a package: `{add} <package>`
- Tests: `{tool}pytest`
- Check and format the code: `{ruff} check --fix .` and `{ruff} format .`

## Environment

- Packages belong in `.venv`, the environment of this project. Never install them for the whole computer.
- {packages}

## Code

- Give every function type hints. Write a docstring where name and types don't say it all.
- Keep functions short, with one job each. Pass data in as arguments instead of using globals.
- Handle the errors you expect, with a message that says what to do. Let the others surface.
- No passwords, keys or personal data in files that go into git: read them from environment variables.

## Working here

- Look at the existing code before you add to it, and follow its style.
- Make the smallest change that solves the problem, and leave unrelated code alone.
- Run what you changed before you call it done. Say what you checked and what you couldn't.
- Commit only when you are asked to: one commit for each feature or fix, with a message that says what it does.
