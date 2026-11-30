---
name: sqlmodel
description: >-
  Dan's default SQLModel preference for Python SQL persistence. Use when a needed
  database layer has no established ORM choice, or when working in a SQLModel repo.
tagline: Personal SQLModel default, subordinate to repository conventions
last-updated: 2026-11-30
autoload:
  tools:
    - read
    - write
    - edit
  paths:
    - "**/models/**/*.py"
    - "**/db/**/*.py"
    - "**/database/**/*.py"
    - "**/models.py"
    - "**/db.py"
    - "**/database.py"
---

## Scope

These are gap-filling preferences, not migration instructions. Written repository
rules and consistent existing patterns win. Apply defaults within the requested
work; do not add unrelated tooling, dependencies, cleanup, or restructuring.

## Default

Prefer SQLModel when Python SQL persistence is needed and the project has no ORM
choice. Do not introduce a database merely to complete a preferred stack, or
replace an existing ORM to match this preference.

Follow the **python** skill's preferences where repository conventions leave gaps.
For API integration, follow the project's existing session and model boundaries;
use the **fastapi** skill only when FastAPI is the chosen backend.

Reference: <https://sqlmodel.tiangolo.com/>. Consult the relevant upstream topic
when needed rather than treating a tutorial layout as the project's architecture.
