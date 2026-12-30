# 0014: Shared Sparkie ingress and self-hosted analytics

- Status: Accepted
- Date: 2026-12-30

## Context

The personal website, EuroEval and Job-bot will move to independently deployed Compose
projects on Sparkie. Only preparation and shared analytics are currently authorised. The
exact agreed migration plan and execution status live in
[the Sparkie plan](../../servers/sparkie/PLAN.md).

EuroEval already reaches Sparkie directly on public TCP 443, forwarded to local 8443.
Its API and Redis have their own production deployment; neither must be recreated when
changing shared ingress. HTTP port 80 is not reachable.

## Options considered

- Keep Cloudflare hosting and use hosted analytics: convenient, but does not meet the
  preference for owned infrastructure and locally stored analytics.
- Give each site a separate public proxy and analytics installation: duplicates
  certificate management, accounts and maintenance.
- Share Caddy and one self-hosted Umami installation, with independent Compose projects
  and isolated PostgreSQL storage.

## Decision

Track configuration under servers/sparkie/ and deploy to ~/.config/sparkie/ on Sparkie.
The projects are sparkie-ingress and sparkie-umami. This is infrastructure
configuration, not Pi configuration. Images are pinned by digest: existing Caddy, Umami
3.5.1 and PostgreSQL 17 Alpine. Update deliberately after backup and validation.

Caddy keeps host networking, local ports 8080/8443, TLS-ALPN certificate issuance on
public 443, disabled HTTP redirects and the existing EuroEval upstream/header handling.
Its Unix admin socket remains private in a mode-0700 tmpfs directory; there is no TCP
admin listener. A hostname-aware health probe verifies the existing API through local
HTTPS. API and Redis stay under EuroEval's deployment wrapper and are not changed here.

Reuse the external euroeval-api-caddy-data and euroeval-api-caddy-config volumes to
preserve certificates. Retain the old euroeval-api-ingress container stopped with
restart disabled for rollback. Never run it alongside the new proxy against the same
certificate volumes.

Umami publishes only 127.0.0.1:3005. PostgreSQL has no published port and resides on an
internal network. Application and database resource limits, health checks, bounded logs
and restart policies are explicit. Private mode, disabled telemetry and disabled update
checks avoid routine external analytics calls. Caddy replaces the analytics client-IP
headers rather than trusting visitor-supplied values; Umami ignores CDN location
headers.

A mode-0600 umami/runtime.env contains independent database, application signing and
two-factor encryption secrets. The mode-0600 umami/admin.json contains the generated
administrator login. These files, database state and certificate material never belong
in Git. Initialise privately, replace the installation's default password, verify its
rejection, and register all three websites before publishing a route. Do not enable
public sharing or install tracking scripts until the relevant migration steps are
authorised.

The public dashboard is https://analytics.saattrupdan.com. Its active route is tracked
at ingress/caddy/sites/analytics.caddy and included by the shared Caddyfile. The owner
added a DNS-only A record pointing to Sparkie before activation; public HTTPS and
administrator login were then verified. Keep this DNS record unproxied: direct TLS-ALPN
certificate validation needs to reach Caddy. The website and API DNS records are
unchanged. Reinitialised or restored installations must pass the strong-account check
before their public route is enabled.

## Consequences

Docker is enabled at boot and each new container uses unless-stopped. Controlled
container restarts verify recovery without rebooting the GPU host. This does not prove
cold-boot recovery; that remains a later maintenance check.

The backup.sh deployment runs daily at 03:15 server time from the existing user's
crontab, preserving other entries. It creates a consistent PostgreSQL custom dump,
validates its archive index, and captures deployment secrets and Caddy state. Snapshots
publish atomically, have checksums, and retain 14 copies. Failures are recorded in
~/.local/state/sparkie/backup.log. A separate restore project verified administrator
login and all three websites; its containers, networks and volume were removed
afterward.

An initial checksum-verified snapshot and private login were copied over SSH to
~/.local/share/sparkie/ on the Mac. This is not recurring offsite protection: continuous
offsite backups, monitoring and full-host recovery remain step 6. EuroEval's Redis state
is outside this new analytics backup scope.

### Operations

Run on Sparkie, without printing resolved secrets:

```sh
umami="$HOME/.config/sparkie/umami"
ingress="$HOME/.config/sparkie/ingress"
docker compose --env-file "$umami/runtime.env" -f "$umami/compose.yaml" config -q
docker compose --env-file "$umami/runtime.env" -f "$umami/compose.yaml" up -d --wait
docker compose --env-file /dev/null -f "$ingress/compose.yaml" up -d --wait
~/.config/sparkie/backup.sh
```

Validate and reload Caddy after installing or editing a site fragment:

```sh
ingress="$HOME/.config/sparkie/ingress"
docker compose --env-file /dev/null -f "$ingress/compose.yaml" exec -T caddy \
  caddy validate --config /etc/caddy/Caddyfile --adapter caddyfile
docker compose --env-file /dev/null -f "$ingress/compose.yaml" exec -T caddy \
  caddy reload --address unix//run/caddy/admin.sock \
  --config /etc/caddy/Caddyfile --adapter caddyfile
```

For ingress rollback, stop the shared project first, restore the legacy container's
unless-stopped restart policy, then start that container. Do not remove shared volumes,
start competing writers, or recreate EuroEval services. For Umami recovery, restore the
matching deployment secrets and database dump into a stopped, isolated installation
before routing public traffic to it.
