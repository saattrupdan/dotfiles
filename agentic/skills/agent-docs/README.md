# agent-docs

Local guidance for agent-facing repository documentation:

- `AGENTS.md`: working instructions and non-obvious gotchas.
- `ARCHITECTURE.md`: current system structure, using https://architecture.md as a
  starting template when creating a new document.
- `docs/adr/`: consequential design decisions, alternatives and consequences.

Use this skill when creating, updating or reviewing these documents, or recording a
significant architectural decision. It does not cover general user documentation or
perform codebase redesign.

Agents must not add comments in code. Design rationale belongs in ADRs. Small changes
need only the relevant documentation edit, not a new document or decision record.

See `SKILL.md` for document selection, authoring and maintenance guidance.
