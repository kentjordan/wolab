# {name}

<!-- What is this project for? A sentence or two help every AI agent that works here. -->

A project with a marimo notebook, `notebook.py`. That is a Python file whose
cells depend on each other: when one changes, marimo runs the cells that use it.

## Commands

- Check the notebook: `{tool}marimo check notebook.py`
- Run all of it, as a script: `{python} notebook.py`
- Add a package: `{add} <package>`

## Environment

- Packages belong in `.venv`, the environment of this project. Never install them for the whole computer.
- {packages}

## Notebook

- Every cell is a function with `@app.cell`. Its parameters are the names it uses from other cells, and it returns the names it defines.
- Only one cell may define a name. A name that starts with `_` belongs to its cell alone.
- One step per cell. Put a Markdown cell above it that says what happens and why.
- The last expression of a cell is its output: show a chart or a small table, not a whole dataset.
- Code that several notebooks need goes into a module next to them.

## Data

- Never change a raw data file. Write results to new files.
- Every number in a text comes from a cell that ran. Don't guess, and don't invent sample data unless asked.
- No passwords, keys or personal data in files that go into git: read them from environment variables.

## Working here

- Make small changes, one cell at a time, so that the user can follow them.
- Check that the changed cells and those that depend on them run without errors before you call it done.
- Commit only when you are asked to: one commit for each feature or fix, with a message that says what it does.
