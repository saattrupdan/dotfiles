# 0008: Incremental remote receipts and latency telemetry

- Status: Accepted
- Date: 2026-12-15

## Context

Remote receipt verification scanned all historical user messages and synchronously
reread the entire session for each unacknowledged remote marker. A new process has
its own command journal, so historical markers remained unknown indefinitely.
A 111 MB conversation with 28 markers caused about 2.8 seconds of blocking reads
per verification. Model-context compaction does not shrink the native JSONL file.

## Options considered

- Asynchronous whole-file reads: avoid synchronous I/O but retain history-sized
  work and repeated decoding.
- Trust message events or the in-memory session: cheap, but message-end hooks
  run before native persistence and cannot establish a receipt.
- Verify only owned pending deliveries against newly appended native records.

## Decision

Before injecting a native user message, atomically save its session, file identity
and current byte offset with its existing command fingerprint. Verify only
unresolved journal entries with that delivery metadata for the active session.
Foreign historical markers and legacy unresolved entries without provenance stay
unconfirmed; they are never adopted or reinjected. Retired extension instances
cannot mutate journals or publish acknowledgements after shutdown, including
commands that finish authentication after reload.

Read asynchronously in 64 KiB chunks, sharing reads across pending deliveries.
Only complete parsed native user-message records beginning with the expected
marker confirm a delivery. Retain confirmation evidence until the journal status
has been saved successfully, then publish the receipt. Missing, truncated or
replaced files cannot establish a receipt. Records larger than 32 MiB are skipped
rather than creating unbounded parsing work. Normal remote inputs already have a
20 MiB IPC frame limit; oversized native records remain unconfirmed.

Persist starting positions so extension reload can resume verification without
reading history preceding injection. A fresh process retains existing ownership
and epoch semantics; it does not recover another process's journal. Receipt means
a complete record is readable from the native file, not a new power-loss/fsync
storage guarantee.

Record payload-free timing metadata through the existing remote-control extension
in non-incognito main sessions. No new profile capability is required. Logs use
opaque correlation IDs, wall-clock timestamps, monotonic times, finite stage names,
source/queue classifications, response status and verification byte counts. Never
serialize input, model payloads, headers, stream data, paths or arbitrary errors.

The observed stages have deliberately limited meanings:

- Input observation is an extension hook, not the physical Enter key or acceptance.
- Before-agent-start is a preflight milestone, not completion of all other hooks.
- Request preparation precedes transmission; it is not an HTTP send timestamp.
- Header preparation, HTTP response and first parsed provider event are recorded
  when the provider/transport exposes those hooks. Coverage varies: the installed
  native OpenAI path does not currently emit them in the deterministic fixture.
- First normalized thinking, text or tool-call delta measures the observable stream
  wait from request preparation, including any intervening preparation or retries.

Do not pair ambiguous, queued or custom-triggered submissions with a new run.
Each request and exposed transport attempt gets its own opaque correlation ID.

Write logs asynchronously under the Pi Remote data directory's latency directory,
independently of broker connectivity. Directories use mode 0700 and files 0600.
Keep a 128-record queue, dropping telemetry under pressure or on output failure.
Rotate each instance at 512 KiB with one previous file. At initialization, remove
logs older than seven days and retain at most 62 existing matching files before
creating this instance's two-file allowance. Retention is opportunistic, not a
cross-process transactional quota.

## Consequences

With no pending native deliveries, receipt verification neither enumerates native
history nor accesses session files. Active verification scales with appended data,
not total history multiplied by remote-marker count. Reload may reread the saved
post-injection suffix once. Failed journal writes leave receipts retryable.

Native history and command deduplication semantics remain intact. Logs can
separate extension/preflight work from observable stream waits without retaining
conversation contents. They cannot diagnose delays before the input hook or
supply unsupported provider transport timestamps. Existing processes must reload
or restart before using the changed extension; deployment does not force either.
