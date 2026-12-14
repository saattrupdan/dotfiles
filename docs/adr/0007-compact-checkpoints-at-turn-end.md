# 0007: Compact prepared checkpoints at turn end

- Status: Accepted
- Date: 2026-12-14

## Context

Idle-only checkpoint replacement can miss its early threshold during long agent
runs. Native compaction checks can run before settlement, so settlement is too
late to reliably replace context first. Active tools and background work must
retain their complete conversation exchanges.

## Options considered

- Lower the idle threshold: still depends on an idle opportunity.
- Call `ctx.compact` during a running turn: races the active agent lifecycle.
- Return a compaction draft from the supported `turn_end` interface.

## Decision

Return a native compaction draft at successful turn end when reported context
usage reaches the existing early threshold and a valid checkpoint frees enough
space. Pi commits the draft and refreshes the active context before the next
request or post-run native compaction check. Do not request extra continuation.

Pending messages and owned background work do not block this path. Preserve the
checkpoint summary and every raw entry from its coverage marker onward. Skip
turns with aborted/error outcomes, length-stopped responses, or any staged
drafts. Length stops need native compact-and-retry recovery; returning drafts
replaces the staged proposal, so skipping preserves other extensions' entries.
Abort obsolete checkpoint work when returning the draft. Keep the existing idle path and manual compaction behavior.

## Consequences

Long runs can compact between complete tool turns without waiting for idle.
At a 256k effective window the first eligible turn at or above 206k replaces
history, including when a single turn crosses the native threshold. This is not
a hard token ceiling: unavailable, invalid or insufficient checkpoints retain
native threshold/overflow recovery rather than discard unsummarized history.

Regression coverage uses a real native agent session with a deterministic
provider stream to verify next-request context, complete tool exchanges, normal
continuation and absence of native auto-compaction.
