---
name: gws
autoload:
  commands: [gws]
description: >-
  Google Workspace through the gws CLI. Use to read, send, or manage Gmail messages
  and drafts, or to view and manage Google Calendar events, invitations, and
  availability.
---

# Google Workspace

Use the installed `gws` CLI. This is the single entry point for the upstream
Google Workspace guides, which remain installed separately.

Read these files with the `read` tool, not as separately exposed skills:

- Before any `gws` operation, read `~/.agents/skills/gws-shared/SKILL.md` for
  authentication, global flags, and security rules.
- For Gmail tasks, also read `~/.agents/skills/gws-gmail/SKILL.md`.
- For Calendar tasks, also read `~/.agents/skills/gws-calendar/SKILL.md`.

Load only the service guide needed for the task. Follow its command-discovery
instructions before calling an API method.
