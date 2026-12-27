# 0012: Dispose issue-loop branches at handoff

- Status: Accepted
- Date: 2026-12-27

## Context

The issue prompt required cleanup, but the return to main kept the local branch and
worktree for every open PR. Overnight runs accumulated hundreds of checkouts.
[Builder disposal](0006-dispose-builder-worktrees-on-every-exit.md) does not cover
these top-level branches.

## Options considered

- Rely on agent instructions. A missed cleanup silently carries over to the next issue.
- Require integration or publication. An open PR or failed push can stall the queue.
- Treat only isolated branches created by the current issue loop as disposable.

## Decision

Record the issue loop ID when creating its isolated worktree. On return to main,
including after the final issue or a failed iteration, use guarded discard for a
matching owner. Retry failed cleanup before advancing. Preserve ordinary sessions,
pre-existing branches, other loops' work, remote refs and the original checkout.

## Consequences

Unpublished commits, edits and ignored outputs in the owned checkout can be lost.
The workflow must push first when possible. A conflicting lease or Git operation
can delay cleanup. A manual stop or process crash can interrupt handoff; old
worktrees are not retroactively claimed by a new loop.
