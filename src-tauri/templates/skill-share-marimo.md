---
name: share-notebook
description: Checks that the notebook runs from top to bottom and exports it, for example as a web page. Use when the user wants to share, publish, print or hand over the notebook.
argument-hint: "[html, md, script or ipynb]"
---

Get the notebook ready for others and export it. Format: $ARGUMENTS (a web page if none is named).

1. Run `{tool}marimo check notebook.py` and fix what it reports.
2. Read the notebook like someone who sees it for the first time. It needs a title, a sentence on what it is about, and the findings near the top. Remove leftovers. Look for passwords, personal data and paths of this computer in code and outputs.
3. Export it. This runs all cells in a new kernel and reports cells that fail:
   - web page: `{tool}marimo export html notebook.py -o notebook.html` (without the code: `--no-include-code`)
   - Markdown: `{tool}marimo export md notebook.py -o notebook.md`
   - Python script: `{tool}marimo export script notebook.py -o notebook_script.py`
   - Jupyter: `{marimo-ipynb} notebook.py -o notebook.ipynb`
4. If a cell fails, fix it and export again. Then tell the user where the file is.
