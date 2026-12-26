# 0010: Use Dan's personal GitHub CLI login in Pi

- Status: Accepted
- Date: 2026-12-26
- Supersedes [0009](0009-attribute-pi-github-actions.md)

## Context

App attribution was not consistently visible, and PR attachments required a
separate login.

## Options considered

Keeping the App wrapper would limit permissions but require separate authorization
and exceptions. Using the existing CLI login removes those exceptions.

## Decision

Inherit the caller's PATH and use Dan's personal GitHub CLI login. Retain the
co-author trailer for commit attribution independently of authentication.

## Consequences

Pi can use the full permissions of Dan's CLI login. The GitHub skill checks the
account before writes. GitHub actions no longer carry App attribution.
