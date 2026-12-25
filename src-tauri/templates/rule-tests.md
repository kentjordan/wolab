---
paths:
  - "tests/**/*.py"
  - "**/test_*.py"
---

# Tests

- pytest, with plain functions and `assert`. No classes unless they share expensive setup.
- A name says what should happen: `test_total_is_zero_without_items`.
- One behaviour per test: prepare, call, compare. Several cases of the same behaviour go into `@pytest.mark.parametrize`.
- Expected values are written down as such, never computed with the code under test.
- No network, no real data and no fixed paths. Use `tmp_path` for files and `monkeypatch` for environment variables.
- Never weaken or skip a test to make it pass. If the test is wrong, say why.
