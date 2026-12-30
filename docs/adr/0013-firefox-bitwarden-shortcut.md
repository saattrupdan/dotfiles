# 0013: Dispatch Bitwarden autofill inside Firefox

- Status: Accepted
- Date: 2026-12-30

## Context

AppleScript activates Firefox, interrupting desktop work. Process-targeted macOS
keyboard events did not reach headless Firefox. Regular WebDriver and BiDi input
reached the page without triggering the extension command.

## Decision

Enable geckodriver's `--allow-system-access` only for automated macOS profiles with
Bitwarden enabled at startup. Use Firefox's browser UI context for the fixed
Cmd+Shift+L action after verifying the process, profile, tab and URL. Restore content
context before returning to page automation. Close the session if restoration fails.
Do not fall back to OS keyboard events.

## Consequences

Headless Firefox can trigger Bitwarden. Access to the underlying driver grants
browser-level privileges for the session, not just during shortcut dispatch. Keep
that driver local and trusted. The Pi tool does not expose context switching,
arbitrary browser UI actions or vault data. Unlock and account selection remain
manual. Shortcut dispatch is not confirmation of successful login.
