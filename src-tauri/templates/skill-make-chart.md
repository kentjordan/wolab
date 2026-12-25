---
name: make-chart
description: Makes a clear chart in the notebook. Use when the user asks to plot, chart or visualize something, or when a result is easier to see than to read.
argument-hint: "[what to show]"
---

Make a chart in the notebook. $ARGUMENTS

1. **One message.** Decide what the reader should see. Two messages are two charts.
2. **The form that fits:**
   - change over time: lines
   - comparison of categories: horizontal bars, sorted by value
   - distribution: histogram, or box plots side by side
   - relation of two numbers: points, half transparent if there are many
   - parts of a whole: stacked bars, not a pie
3. **The library** the notebook already uses. If there is none: Plotly for charts to explore with the mouse, Matplotlib for a picture. Install it with `{add} plotly`.
4. **Readable at first sight:**
   - The title says what can be seen ("Sales doubled in spring"), not only what was measured.
   - Axes have a name and a unit. Bars start at zero.
   - Few colors, and the same color for the same thing in every chart. Don't rely on red against green.
   - With up to four lines, write the names next to them instead of a legend.
5. **In a cell of its own,** which ends by showing the figure. Prepare the data in the cell before.
6. **Look at the result** after running the cell: does it show something, is nothing cut off, and do two values match the data?
