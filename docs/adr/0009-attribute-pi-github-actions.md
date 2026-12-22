# 0009: Attribute Pi's GitHub CLI actions to a GitHub App

- Status: Accepted
- Date: 2026-12-22

## Context

Dan wants GitHub activity to retain his identity while distinguishing Pi's work.
An installation token would act as a bot. A personal token would lose app attribution.

## Decision

Prepend a dedicated gh wrapper to the macOS main profile's PATH. Its child agents
inherit it. Use device authorization for Dan's Pi Agent and pass the user token to
GitHub CLI, not to the whole Pi process. Serialize token rotation and atomically
replace the owner-only session outside the checkout. Fail rather than retry with
personal credentials. Keep Git transport unchanged and request a co-author trailer
in the commit skill rather than replacing repository hooks.

## Consequences

GitHub limits access to the intersection of app and user permissions. Other owners
must install the app separately for private access. The wrapper is an attribution
default, not a sandbox: local processes running as Dan can access the credentials.
Manual terminals and already running Pi sessions keep their original environment.
