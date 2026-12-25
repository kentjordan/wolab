---
paths:
  - "**/*.ipynb"
---

# Jupyter notebooks

- Read the notebook first, then change one cell at a time with the NotebookEdit tool and the id of the cell. Don't use Write, `sed` or a script on a notebook.
- An edit removes the outputs of the cell and runs nothing. Run the cell afterwards and look at its result.
- The kernel remembers: a variable can come from a cell that no longer exists. If a result is surprising, restart the kernel and run everything from the top.
- Show a figure by its name in the last line (`fig`), but a Matplotlib figure with `plt.show()`: by its name it would appear twice.
- Don't leave cells that only try something out. Delete them when you know the answer.
- Install packages with the command in `AGENTS.md`, not with `!pip install` in a cell: that way the project knows about them.
