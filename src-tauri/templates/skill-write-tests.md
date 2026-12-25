---
name: write-tests
description: Writes pytest tests for this project and runs them. Use when the user asks for tests, after fixing a bug, or before changing code that has no tests.
argument-hint: "[file or function]"
---

Write tests and run them. What to test: $ARGUMENTS (if nothing is named, the code that changed last).

1. If there is no pytest yet, install it with `{add-dev} pytest`, create the folder `tests`, and add this to `pyproject.toml` so that tests can import the project's modules:

   ```toml
   [tool.pytest.ini_options]
   pythonpath = ["."]
   testpaths = ["tests"]
   ```

2. Read the code and list what it promises: the normal case, the limits (empty, zero, one, very many), wrong input, and the errors it raises. Leave out what the language or a library already guarantees.
3. Write the tests to `tests/test_<module>.py`.
4. Run them with `{tool}pytest -q`. If a test fails, find out whether the code or the test is wrong. Fix the test if it is the test. If it is the code, show the user the bug, and fix it if that is part of the task.
5. For a bug: check that the new test fails without the fix.
6. Report what is covered now and what isn't.
