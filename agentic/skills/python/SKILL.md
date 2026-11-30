---
name: python
description: >-
  Dan's default Python preferences for tooling, typing, organisation, and style.
  Use where repository instructions and established Python patterns leave a choice.
tagline: Personal Python defaults, subordinate to repository conventions
last-updated: 2026-11-30
autoload:
  tools:
    - read
    - write
    - edit
  extensions:
    - .py
    - .pyi
  files:
    - pyproject.toml
    - requirements.txt
    - setup.py
    - setup.cfg
    - tox.ini
    - uv.lock
---

## Scope

These are gap-filling preferences, not migration instructions. Written repository
rules and consistent existing patterns win. Apply defaults within the requested
work; do not add unrelated tooling, dependencies, cleanup, or restructuring.

## Tooling and layout

- Prefer `uv run` for Python execution and `pyproject.toml` for dependencies when
  the repository has no established alternative.
- Add dependencies with `uv add <package>` and development dependencies with
  `uv add --group=dev <package>` when dependency work is needed.
- For a new project without an established layout, prefer `src/<project_name>/`
  for importable modules, `src/scripts/` for project scripts, and `tests/` for
  tests. Keep optional configuration in `config/` when the project needs it.
  This does not change the agent's rules for temporary or one-off scripts.
- Prefer consistent seams and deep, cohesive modules with simple interfaces over
  splitting code to meet file-size or file-count targets.

## Checks

Use the repository's existing check and test commands. Inspect combined targets
before running them so test execution follows the active workflow's permissions.
Do not create a Makefile or replace check scripts just to match these defaults.

When tooling setup is part of the task and no choice exists, prefer:

- Formatting: `uv run ruff format`.
- Linting: `uv run ruff check`; use `--fix` deliberately and inspect its changes.
- Type checking: `uv run ty check`.
- Tests: `uv run pytest`, when test execution is called for by the active workflow.

Fix lint findings rather than adding ignore comments or configuration to hide them.

## Code style

- Use British English in comments, docstrings, and other prose.
- Treat 88 columns as a formatting target, not a hard limit. Readability and the
  repository's formatter take precedence.
- Keep imports at the top, except when avoiding a demonstrated circular import;
  explain that exception next to the import.
- Order modules from high-level entry points to the helpers they use. Put `main`
  first when present; do not split cohesive code merely to make files shorter.
- Prefer f-strings for string construction. Parameterised logging is fine.
- Use `print` for intentional CLI results, including JSON or piped output. Use
  logging for diagnostics, keeping diagnostics separate from result output.
- Prefer `pathlib.Path` for filesystem paths.
- Prefer relative imports within a package and absolute imports in scripts and
  tests.
- Use a leading underscore for private helpers and prefer keyword arguments when
  calling functions.

## Typing

- Explicitly type function and method signatures, meaningful data structures,
  and boundaries. Rely on inference for obvious local variables.
- Prefer Python 3.12+ syntax for new projects: `list[T]`, `dict[K, V]`, `X | Y`,
  and `X | None`. Do not upgrade a repository's supported Python version merely
  to use these defaults.
- Use `import typing as t` for typing-only names and
  `import collections.abc as c` for `c.Iterable`, `c.Generator`, and `c.Callable`.
- Do not use `Any`. Use `object` with narrowing or validation, explicit models,
  or `t.TypedDict` for dynamic data. Keep external uncertainty out of core logic.
- Use meaningful type-variable names for genuine generic relationships. Do not
  substitute an unconstrained type variable just to disguise unknown data.
- Use `None` for functions that return normally without a value. Use `t.Never`
  for functions that never return normally; these are different contracts.

## Documentation

- Comments explain non-obvious decisions, not the code's literal steps. Prefer
  ASCII in code comments unless the content needs Unicode.
- Use Google-style docstrings for meaningful contracts and non-obvious behavior,
  including private helpers when their contract needs explanation.
- Skip docstrings that merely repeat the name or type annotations. Public APIs
  should explain behavior callers need to know.
- Include `Args`, `Returns`, or `Raises` sections when they add useful information;
  omit a `Returns` section for `None`. When documenting an argument or exception,
  put its description on the next line. Document meaningful default behavior
  rather than mechanically restating every default value.
