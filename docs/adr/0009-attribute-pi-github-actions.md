# 0009: Attribute Pi's GitHub CLI actions to a GitHub App

- Status: Superseded by [0010](0010-use-personal-github-cli.md)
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

## PR media exception (2026-12-26)

GitHub rejects attachment uploads from third-party Apps even with write access
([cli/cli#14495](https://github.com/cli/cli/issues/14495#issuecomment-6159411769)).
The GitHub skill may use Dan's existing personal CLI login for an identity check
and a media-only `gh pr edit --attach` on a PR the App can already edit. This edit
is attributed to Dan without the App. The wrapper still never falls back to
personal credentials. Creation, ordinary edits and verification use the App.

## Consequences

GitHub limits access to the intersection of app and user permissions. Other owners
must install the app separately for private access. The wrapper is an attribution
default, not a sandbox: local processes running as Dan can access the credentials.
Manual terminals and already running Pi sessions keep their original environment.
