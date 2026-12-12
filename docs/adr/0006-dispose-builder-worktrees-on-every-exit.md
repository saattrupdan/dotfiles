# 0006: Dispose builder worktrees on every exit

- Status: Accepted
- Date: 2026-12-12

## Context

Builder worktrees accumulated because failures and cancellation intentionally preserved
work, and ignored dependency directories prevented cleanup after successful merges.
The user explicitly chose permanent disposal of unfinished builder work rather than
recovery copies. This policy applies only to temporary subagent worktrees, not isolated
top-level feature branches or unrelated worktrees.

## Options considered

- Preserve failed worktrees: protects unfinished work but leaks directories indefinitely.
- Archive unfinished work before cleanup: retains recovery at the cost of another
  growing store and additional lifecycle machinery.
- Discard temporary builder work on every exit, with an independent cleanup guardian.

## Decision

Merge only successful, committed child work into a clean parent. Keep existing parent
operation, dirty-state and ignored-file collision guards. Regardless of integration
outcome, force-remove the owned temporary worktree and delete its temporary branch.
Ignored outputs, uncommitted changes and unmerged child commits are disposable.

A detached Node guardian creates each worktree and owns cleanup. Its private stdin
pipe stays open only in the parent; EOF triggers cleanup even after parent SIGKILL.
A launch gate prevents child work until the guardian acknowledges ownership of its
process group. If the parent dies before acknowledgement, the gate closes without
launching the child. Checkout setup processes are also terminated on parent EOF.
Normal cancellation and session shutdown abort children and await cleanup, checking
cancellation again after publication locks and before merging. The guardian waits up
to five seconds after SIGTERM before SIGKILL; abrupt shutdown cleanup is asynchronous.

Ownership markers in the shared Git directory permit a later sweep when the parent
and guardian are both dead, for example after reboot. These records remain discoverable
even after worktree unregistration if branch deletion or final cleanup fails. Unmarked
legacy worktrees are not silently claimed. Cleanup verifies the temporary directory shape and registered branch
identity, and never traverses symlink targets. Git or filesystem errors remain visible;
no implementation can guarantee immediate removal while the machine is off or storage
is unavailable.

## Consequences

Installing dependencies no longer makes a successful builder leak its worktree. Errors,
merge conflicts and cancellation permanently lose unfinished builder work by design.
A separate guardian process is required per live builder. Legacy leftovers require an
explicit ownership and activity check before disposal. Other worktree safety policies
and the recovery contracts in ADR 0001 are unchanged.
