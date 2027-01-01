# 0015: Encrypt Sparkie shared-service backups offsite

- Status: Accepted
- Date: 2027-01-01

## Context

The existing daily Sparkie snapshot covers Umami and shared Caddy, but lives on the
same host. EuroEval Redis has separate persistence and private runtime files. Job-bot
has independent PostgreSQL backup and restore timers and is not in this archive.

## Decision

Run the shared-offsite timer at 05:15 Europe/Copenhagen after the existing 03:15
local snapshot. Require a checksum-verified local snapshot from that morning. Copy
Redis's multipart AOF only if its manifest and file checksums agree across the copy.
Require the copied AOF to replay in a disposable, unnetworked Redis container using
the live image, with truncated-AOF recovery disabled. Do not pause or recreate any
production container.

Encrypt the archive with age on Sparkie before uploading it and its SHA-256 sidecar
to Jottacloud Archive under sparkie/shared-services/daily. The existing Sparkie
Jottacloud daemon handles the uploads. Sparkie holds only the encryption recipient.
Keep the identity off Sparkie in the Mac's private Sparkie Recovery directory in
Application Support and keep a separate secure copy. Treat decrypted archives as
secrets. They contain credentials, Caddy key material and production data. The
installed Sparkie age version requires a classic X25519 recipient.

## Consequences

Inspect the user unit result and the last-backup-success marker in the Sparkie
state directory's offsite subdirectory. A stale local snapshot, unsuccessful
isolated replay or mismatched cloud metadata fails the run. Staging is cleaned
after normal completion or failure. Cloud archives accumulate; no archive is
automatically deleted. A catch-up before the local snapshot is available fails
rather than publishing yesterday's snapshot.

To recover, download the encrypted archive and sidecar, check the outer SHA-256,
decrypt on a trusted host and check SHA256SUMS and redis-SHA256SUMS inside it. Replay
Redis with the recorded image and restore Umami in isolated containers. Validate
Caddy's recovered configuration before reusing its state. Keep production routing
and Redis authentication in place when restoring the real Compose projects.

The first drill downloaded the archive from Jottacloud, verified its checksum,
replayed Redis (135 keys), restored all three Umami websites and validated Caddy's
configuration. This is not a full-host cold boot or automated offsite restore test.
