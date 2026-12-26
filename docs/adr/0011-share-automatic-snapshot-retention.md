# 0011: Share automatic snapshot retention across Pi sessions

- Status: Accepted
- Date: 2026-12-26

## Context

Ten per-run snapshots can cover only minutes and pin large deleted files. Time
Machine lists manual and automatic snapshots together without naming the creator.

## Options considered

A per-session timer duplicates snapshots. Pruning by age alone risks deleting
manual recovery points. A background daemon would run even when Pi is idle.

## Decision

On interactive agent start, the Swift helper locks shared per-user state and
refreshes elapsed 1-hour, 24-hour and 7-day slots. One new snapshot fills every
due slot. Record the Data volume snapshot UUID before retiring replaced points.
Below 50 GiB free, skip creation and remove owned points oldest first, checking
space after each removal. Never infer ownership from a snapshot's age.

## Consequences

Idle intervals are not backfilled. Manual, pre-upgrade and unrecorded snapshots
are outside the limit. macOS can purge snapshots independently and may delay
reporting reclaimed space. Deleting a snapshot does not restore files.
