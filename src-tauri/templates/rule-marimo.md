---
paths:
  - "**/*.py"
---

# marimo notebooks

This applies to Python files with `app = marimo.App(...)`.

```python
@app.cell
def _(mo, prices):
    _recent = prices.tail(30)
    average = _recent["close"].mean()
    mo.md(f"The average of the last 30 days is **{average:.2f}**.")
    return (average,)
```

- The parameters of a cell are the names it uses from other cells (`mo`, `prices`). `return` lists the names it defines for others, as a tuple; without any it is a bare `return`.
- Each name is defined in one cell only, and cells must not depend on each other in a circle. If two cells need a name like `fig` or `i`, write `_fig` and `_i`.
- Don't change an object in another cell than the one that created it: marimo doesn't notice. Make a new one (`clean = raw.dropna()`), or do both in the same cell.
- The output of a cell is its last expression before `return`. So a figure is shown by its name (`_fig`), not by `_fig.show()`. `print` writes to the console below the cell.
- Text is `mo.md(r"""...""")` in a cell with `@app.cell(hide_code=True)`.
- For input, use `mo.ui` elements such as `mo.ui.slider(1, 50)`: define one in one cell and read its `.value` in another.
- Leave the first lines (`import marimo`, `__generated_with`, `app = ...`) and the last two (`if __name__ == "__main__":`) as they are.
