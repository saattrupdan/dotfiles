---
name: fastapi
description: >-
  Dan's default FastAPI preferences for Python APIs. Use where repository
  instructions and established backend patterns leave a choice.
tagline: Personal FastAPI defaults, subordinate to repository conventions
last-updated: 2026-11-30
autoload:
  tools:
    - read
    - write
    - edit
  paths:
    - "**/api/**/*.py"
    - "**/routers/**/*.py"
    - "**/routes/**/*.py"
    - "**/api.py"
    - "**/router.py"
    - "**/routes.py"
---

## Scope

These are gap-filling preferences, not migration instructions. Written repository
rules and consistent existing patterns win. Apply defaults within the requested
work; do not add unrelated tooling, dependencies, cleanup, or restructuring.

## Defaults

- Prefer FastAPI when a Python HTTP API is needed and no framework is established.
  Do not add a backend to a task that does not need one.
- Prefer FastAPI's `lifespan` for application startup and shutdown resources.
  Do not add an empty lifespan solely to satisfy a convention.
- Organise routers around cohesive API boundaries, not arbitrary size targets.
- Follow the **python** skill's preferences where repository conventions leave gaps.

Reference: <https://fastapi.tiangolo.com/>.
