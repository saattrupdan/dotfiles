# 0004: Defer Codemode tool documentation

- Status: Accepted
- Date: 2026-12-10

## Context

Pi 1.9 includes full declarations for active direct tools in Codemode-only mode,
even with an inline budget of zero. This increases the base prompt substantially.
Profiles must retain their explicit capability allow-lists and standalone session
transition tools must remain directly callable.

## Options considered

- Shorten descriptions: loses useful documentation without deferring schemas.
- Deferred exposure: lists namespaces rather than individual tool names.
- Codemode exposure: lists tool names and retrieves full documentation with `api()`.

## Decision

Give public script-callable extension tools `codemode` exposure. Keep full tool
documentation and retain `mode: "only"` with `inlineBudget: 0`. Keep Codemode itself
and model-only branch transitions directly callable. Private memory tools are
unchanged.

Explicit profile tool lists activate even Codemode-exposed tools. Extend the native
loadout projection to hide their direct declarations in only mode, without removing
them from the active set or changing their execution. Native tool allow-lists filter
the registry before Codemode discovery and nested calls, preserving profile isolation.
Profiles without active Codemode still receive their explicitly selected declarations.

## Consequences

Codemode users see tool names upfront and retrieve signatures, guidelines and full
descriptions with `api()` before unfamiliar calls. Direct-only transition tools keep
their safety and lifecycle contracts. Regression tests cover selected tool access,
excluded tool rejection and profiles without Codemode.
