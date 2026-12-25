---
name: share-notebook
description: Checks that the notebook runs from top to bottom and exports it, for example as a web page. Use when the user wants to share, publish, print or hand over the notebook.
argument-hint: "[html, markdown or script]"
---

Get the notebook ready for others and export it. Format: $ARGUMENTS (a web page if none is named).

1. Restart the kernel and run all cells. If you have no tool for that, use `{jupyter-execute} --inplace notebook.ipynb`. Fix what fails.
2. Read the notebook like someone who sees it for the first time. It needs a title, a sentence on what it is about, and the findings near the top. Remove leftovers. Look for passwords, personal data and paths of this computer in code and outputs.
3. Export it with its outputs:
   - web page: `{jupyter-nbconvert} --to html notebook.ipynb` (without the code: `--no-input`)
   - Markdown: `{jupyter-nbconvert} --to markdown notebook.ipynb`
   - Python script: `{jupyter-nbconvert} --to script notebook.ipynb`
4. Tell the user where the file is.
