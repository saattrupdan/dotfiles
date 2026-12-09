# 0002: Keep TOTP enrolment local and secrets in Keychain

- Status: Accepted
- Date: 2026-12-08

## Context

Pi needs named TOTP generation and QR-based enrolment without sending QR contents
or long-lived secrets to the model. The earlier private importer already stores a
JSON vault in macOS Keychain under `local.private-totp` / `vault-v1`.

## Options considered

- Decode QR images in the model: exposes reusable authentication secrets.
- Store secrets in repository files or tool arguments: exposes credentials through
  version control, session history or process arguments.
- Reuse the Keychain vault behind a local Python helper and private dialogues.

## Decision

Register `generate_totp` in the main profile. Its interface accepts a key name,
`list`, or `refresh_secret` with optional screenshot paths. A local Python helper
decodes standard TOTP and Google export images, preserving the existing vault.

Imports require local naming and explicit save confirmation; replacements identify
the affected names. Validate every selected image and complete Google export batch
before saving. Serialise refreshes with an advisory local lock and Pi interactive
queue. Keep all secrets in memory or Keychain, never helper output or diagnostics.
Send private dialogue contents through stdin, not process arguments. Use native
`SecItemUpdate` for existing vaults and `SecItemAdd` only when absent; never delete
the vault to replace its contents.

Return only validated names, save/cancel status, or a current code and its remaining
validity. Never forward raw helper output, stderr or exceptions to the model.

## Consequences

Generated codes intentionally enter model context and Pi session history. This is
not an isolation boundary against an agent with arbitrary local execution access.
QR screenshots remain sensitive and are not deleted automatically.

Refresh needs local macOS dialogues; the helper also runs directly in Terminal.
Python dependencies are resolved with uv. Tests use synthetic QR images and an
isolated Keychain double, never the user’s real vault. The lock coordinates this
helper across processes, not the earlier temporary importer or unrelated writers.

## Naming refinement (2026-12-09)

User feedback replaced mandatory per-account naming with automatic key names derived
from embedded issuer/account labels. Keys use lowercase ASCII letters, digits,
hyphens and underscores; collisions get numeric suffixes. Missing labels get an
explicitly generic numbered key rather than a guessed service name. The local save
dialogue shows the original labels and generated keys together. A single-account
`name` override remains available. One confirmation covers the import and clearly
identifies replacements. Google migration versions 1 and 2 are supported; unknown
versions and incomplete batches remain rejected.
