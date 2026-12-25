---
name: analyze-data
description: Explores a dataset in the notebook and sums up what is in it. Use when the user adds or names a data file (CSV, Excel, Parquet, JSON, a database) or asks what the data shows.
argument-hint: "[file or question]"
---

Explore the data step by step in the notebook, so that the user can follow and change each step. $ARGUMENTS

1. **Look before you load.** How big is the file, and what do its first lines look like: separator, header, dates, decimal commas?
2. **Load it** in a cell of its own, with the right types for dates, numbers and categories.
3. **Check the quality.** Number of rows, missing values, duplicates, values that can't be (negative prices, dates in the future). Tell the user what you found, and ask before you drop or fill anything that could matter.
4. **Describe it.** What is one row? Which period does it cover? Typical values and ranges of the important columns, and how often each category occurs.
5. **Answer the question.** If there is none, find the two or three things most worth knowing. Use a chart where it shows more than a number.
6. **Check the answer** in a second way, for example against a known total or a few rows worked out by hand.
7. **Sum up** in a Markdown cell: the findings with their numbers, what this data can't tell, and what to look at next.

Keep to this:

- One step per cell, with a sentence above it.
- Every number in the text comes from a cell that ran.
- Show the head of a table or a summary, never all of it. From very large files, load only the columns you need.
