# 0001: Preserve safety while exposing tool recovery state

- Status: Accepted
- Date: 2026-12-08

## Context

The Pi tool audit found lost background completions, invisible raw-read pagination,
misleading navigation failures and batches interrupted by skill guidance. Recovery
must not replay mutations, bypass exact matching or authorize worktree deletion.
The installed Pi package is immutable; extensions own these adaptations.

## Options considered

- Raise read caps, retry failed batches and tolerate approximate edits: convenient,
  but unbounded reads and repeated or approximate mutations risk data integrity.
- Replace native runners and mutation machinery: exposes more control but duplicates
  lifecycle, queueing, cancellation and diff behavior.
- Add bounded extension-level recovery contracts around existing native execution.

## Decision

Choose bounded contracts without replay. Unranged raw reads remain strings; ranged
raw reads expose exact text plus byte-based `nextOffset`/`eof` in structured output.
Callers concatenate all pages before parsing. Existing caps remain unchanged.

Keep at most 32 terminal background results for one hour per runtime instance,
owned by their launching conversation. Retention neither resends completions nor
persists them across shutdown. Unknown and unauthorized IDs remain indistinguishable.

Skill autoload marks a blocked batch `needs_guidance`, preserving genuine failures
and completed calls. Subsequent dispatches in that batch stay blocked until the
outer result delivers guidance; the model must decide the remaining work. Native
codemode execution is retained, with contract and parsing recovery advice added.

Validate unique, disjoint, exact edits within the native mutation queue through
its file-read adapter. Stage the resulting canonical whole-file replacement for
native application and diff generation, so native fuzzy lookup/counting cannot
change the validated match. The writer emits the independently staged exact splice,
preserving BOM and untouched mixed line endings. This trades localized native diff
computation for exact execution without private package imports. Only file-leading
BOM handling and line-ending normalization are allowed; candidate context never
authorizes matching.

The repository-only code-tree navigation decision below was replaced by
[0005](0005-unify-directory-navigation-under-read.md); other decisions remain active.

Keep code trees repository-only and redirect other directories to bounded reads.
Cleanup `check_only` is a local read-only report, not a deletion plan or authority.
Reuse artifact classification without widening disposable-path or ownership rules;
all destructive checks still execute against the final state.

## Consequences

Ranged raw callers must consume the structured envelope. Completed jobs eventually
expire. Exact edits may require rereading literal text. Skill pauses require a new
model decision, and cleanup may still fail after a successful preflight. These are
intentional bounds; regression tests exercise public tools and preserve native
execution, cancellation, ownership and no-partial-write guarantees.
