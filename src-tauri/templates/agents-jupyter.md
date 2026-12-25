# {name}

<!-- What is this project for? A sentence or two help every AI agent that works here. -->

A project with a Jupyter notebook, `notebook.ipynb`. It runs on the kernel in `.venv`.

## Commands

- Add a package: `{add} <package>`
- Run the whole notebook in a new kernel: `{jupyter-execute} --inplace notebook.ipynb`. Do this only if you can't run cells in the notebook the user has open, because it replaces all outputs.

## Environment

- Packages belong in `.venv`, the environment of this project. Never install them for the whole computer.
- {packages}

## Notebook

- Edit single cells with a notebook tool and keep their ids. Don't rewrite the file as text or with a script.
- The cells have to work from top to bottom in a new kernel. Don't rely on variables of cells that were changed or deleted.
- Imports and settings go into the first code cell.
- One step per cell. Put a Markdown cell above it that says what happens and why.
- The last expression of a cell is its output: show a chart or a small table, not a whole dataset.
- Code that several notebooks need goes into a module next to them.

## Data

- Never change a raw data file. Write results to new files.
- Every number in a text comes from a cell that ran. Don't guess, and don't invent sample data unless asked.
- No passwords, keys or personal data in files that go into git: read them from environment variables.

## Working here

- Make small changes, one cell at a time, so that the user can follow them.
- An edit runs nothing. Run the changed cells and those that depend on them, and fix errors before you call it done.
- Commit only when you are asked to: one commit for each feature or fix, with a message that says what it does.
