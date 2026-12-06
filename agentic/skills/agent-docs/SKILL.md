---
name: agent-docs
description: >-
  Author and maintain agent-facing repository documentation. Use when creating,
  updating, or reviewing AGENTS.md, ARCHITECTURE.md, or ADRs, documenting consequential
  architectural decisions, or deciding where agent instructions and design rationale
  belong. Not general user documentation or codebase redesign.
---

# Agent Docs

## Choose the right document

- `AGENTS.md`: how agents work in the repository; commands, conventions and gotchas.
- `ARCHITECTURE.md`: how the system is structured today; modules, interfaces and flows.
- `docs/adr/`: why consequential architectural decisions were made, with alternatives
  and consequences. Always put ADRs here.
- `README.md`: user-facing overview, installation and usage; link rather than duplicate.

Never add comments in code. Put design decisions in ADRs, not code comments. Do not
remove existing comments wholesale as an unrelated cleanup.

Read repository instructions, existing architecture documents and relevant ADRs before
writing. Verify claims against the implementation; distinguish current facts from
proposals. Follow project terminology and use `GLOSSARY-MAP.md` when present.

Scale documentation to the task. A one-line command correction needs only that edit,
not a new architecture document or ADR. Required architecture updates and ADRs are part
of implementation, not incidental notes; do not generate other unsolicited docs.

## AGENTS.md: working instructions

Keep it short and actionable. Include only information an agent needs that the code
or existing authoritative documentation does not already make obvious.

Use these sections where useful; omit empty or redundant ones:

1. Purpose: one or two sentences describing the repository.
2. Runtime: non-obvious stack or environment constraints.
3. Layout: entry points and locations that are otherwise hard to discover.
4. Commands: exact setup, build, lint and test commands, including slow-test caveats.
5. Conventions: commit rules, branching restrictions and required workflow ordering.
6. Gotchas: generated files, live symlinks, secrets, naming traps, shared state and
   intentionally disabled or deprecated paths.

Point to `ARCHITECTURE.md` and `docs/adr/` when they exist. Require agents to read the
relevant architecture and decisions before changing code; do not paste their contents
into `AGENTS.md`. Link to authoritative contributing or maintenance guides instead of
restating their procedures.

Use imperative, concrete instructions: "Run `uv run pytest tests/unit`", not "consider
running tests". Keep architecture narratives, API references, tutorials, marketing,
weekly TODOs and invented conventions out of this file.

## ARCHITECTURE.md: current structure

Read it before substantive codebase planning or changes. Read relevant scoped
architecture documents too, and pass applicable constraints to delegated agents.

When asked to create one, use https://architecture.md as a starting template. Inspect
the actual repository first. Omit irrelevant sections and all example placeholders;
do not assume the template's frontend/backend layout matches the project. If the
site is unavailable, use the outline below and report that the template was not fetched.

Describe only what helps a reader navigate or safely change the system:

- Major modules, their responsibilities, interfaces and important entry points.
- Dependencies, data flow and interactions; a small diagram when it adds clarity.
- Data stores, external integrations and deployment topology where applicable.
- Security constraints and invariants that changes must preserve.
- Links to setup/testing instructions, the project glossary and relevant ADRs.

Keep it a concise map, not an exhaustive directory listing or a second README. Document
the current system; clearly label proposals and link to their ADRs rather than mixing
future plans into the current architecture.

Update it in the same change when documented structure, interfaces, flows or constraints
change. Do not create it merely because it is missing.

## ADRs: decision history

Read relevant records before proposing architectural changes. Create an ADR for a
significant choice with durable tradeoffs: storage, module interfaces, security models,
external dependencies or deployment strategy. Routine implementation details and
behavior-preserving cleanup do not need a record.

Always create records in `docs/adr/`. Follow existing numbering and filename conventions
there; if none exist, use `0001-short-decision-title.md` and the next available number.
Do not overwrite a record or reuse a number. Existing records elsewhere remain useful
context; do not relocate them without a request.

Use a small record with these fields:

```markdown
# 0001: Decision title

- Status: Proposed | Accepted | Rejected | Superseded
- Date: YYYY-MM-DD

## Context
Problem, constraints and forces that make the decision necessary.

## Options considered
Realistic alternatives and their tradeoffs.

## Decision
The chosen option and why it fits the constraints.

## Consequences
Benefits, costs, risks and follow-up obligations.
```

Do not label an unresolved proposal Accepted. Preserve accepted rationale as history:
when a decision changes, add a new ADR, mark the old one Superseded and link both ways.
Update `ARCHITECTURE.md` to reflect the implemented outcome and link the decision.

## Check the result

- Commands, paths and architectural claims match the repository.
- No duplicated guidance, speculative claims or unfilled template placeholders remain.
- `AGENTS.md` orients, `ARCHITECTURE.md` maps, and ADRs explain choices.
- Links resolve and ADR numbering is unique.
- No code comments were added; design rationale lives in `docs/adr/`.
- Update affected documents alongside the change; remove guidance that is no longer true.
