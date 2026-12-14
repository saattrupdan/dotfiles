---
name: full-stack
description: >-
  Dan's preferred choices for needed web-app roles: Vue, FastAPI, PostgreSQL with
  SQLModel, NGINX, and Docker Compose. Use only where repository conventions leave
  the choice open; this is not a mandatory stack bundle.
tagline: Personal web-stack defaults, subordinate to repository conventions
last-updated: 2026-11-30
---

## Scope

These are gap-filling preferences, not migration instructions. Written repository
rules and consistent existing patterns win. Apply defaults within the requested
work; do not add unrelated tooling, dependencies, cleanup, or restructuring.

## Preferred choices by needed role

- Frontend: Vue; follow the **vue** skill's preferences. For any frontend stack,
  show, don't tell: remove unnecessary copy and default to accessible icon-only
  buttons, keeping visible labels when needed for clarity or consequential actions.
- Python HTTP API: FastAPI; follow the **fastapi** and **python** skills.
- Relational persistence: PostgreSQL with SQLModel; follow the **sqlmodel** skill.
- Reverse proxy: NGINX when a separate proxy is needed.
- Deployment: Docker Compose when an app-managed container deployment is needed.

Choose only the roles the application actually needs. A frontend does not imply
an API, an API does not imply a database, and a managed host may already provide
proxying and deployment. Do not provision unused layers for possible future work.
