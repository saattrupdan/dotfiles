# Sparkie hosting migration

Steps 1–5 are complete. Step 6 is in progress.

## Exact agreed plan

1. **Prepare Sparkie**
   - Check disk space, backups, and automatic startup after reboot.
   - Make the existing Caddy setup the shared entry point, preserving EuroEval’s working
     API.

2. **Install self-hosted Umami**
   - Give it its own Compose project and PostgreSQL database.
   - Configure HTTPS and a dashboard login.
   - Register all three websites, keeping their analytics separate.

3. **Move your personal website**
   - Add its Compose deployment and Umami tracking.
   - Test it on Sparkie before switching DNS.
   - Keep Cloudflare Pages available for rollback.

4. **Move EuroEval’s frontend**
   - Connect it to the existing API and add analytics.
   - Test navigation, API calls, and deployment before switching DNS.

5. **Move Job-bot**
   - Restore a database backup on Sparkie and test the application.
   - Pause writes and workers on Hetzner, transfer the final database, then switch
     traffic.
   - Start workers only on Sparkie to avoid duplicate ingestion or emails.

6. **Finish the handover**
   - Verify offsite backups and test recovery.
   - Remove Cloudflare from hosting and DNS where desired.
   - Retire old hosting only once everything works.

**End state:** independent Compose projects for each site and Umami, behind shared
Caddy, with databases private and backups stored offsite.

## Execution status

- Step 1: complete. Shared Caddy is deployed independently; existing EuroEval API and
  Redis containers are unchanged and external API HTTPS is verified. Sparkie has 2.9 TiB
  free and Docker is enabled at boot. Daily local analytics/Caddy backups and an initial
  verified copy on the Mac are in place. Controlled restart and recovery checks passed;
  no host reboot has been performed.
- Step 2: complete. Umami and its private PostgreSQL database are healthy. The dashboard
  is live at https://analytics.saattrupdan.com with a valid Let’s Encrypt certificate,
  using the DNS-only A record pointing to 2.110.88.139. Public administrator login and
  separate records for all three websites are verified; default credentials and
  unauthenticated dashboard API access are rejected. An isolated backup restore
  recovered login and website records.
- Step 3: complete. Both personal website hostnames now point directly to Sparkie and
  serve valid HTTPS through shared Caddy. The independent sparkie-personal-website
  Compose project listens on 127.0.0.1:3007, built from website commit dc135fd. Umami is
  installed on the main site, and standalone presentation files are unmodified. All
  seven hosting checks passed on both public hostnames after the cutover.
  saattrupdan-com.pages.dev is still available for rollback; analytics and the EuroEval
  API remain healthy.
- Step 4: complete. EuroEval is live on Sparkie over HTTPS, with HTTP upgraded and www
  redirected to the apex. The website, API and Redis share the existing euroeval-api
  Compose project; the API and Redis were not restarted. Public hosting tests, the
  evaluation queue API, Umami markup and atomic website publishing were verified. The
  euroeval-git.pages.dev deployment remains available for rollback.
- Step 5: complete. Job-bot's website and API use shared Caddy and the jobbot-sparkie
  Compose project. The final database matched Hetzner before the switch. Ingestion and
  digest schedules are active only on Sparkie. Hetzner's original database is retained,
  and its backup schedule pulls from Sparkie. A rollback after Sparkie has accepted
  writes requires a fresh data migration.
- Step 6: the 31 December Job-bot dump from Sparkie was published to Jottacloud through
  Hetzner, downloaded, checked with SHA-256, and restored into isolated PostgreSQL. It
  recovered 14 tables and 735,306 job ads, with the expected Qwen schema and no invalid
  indexes. Umami also passed an isolated restore; its dump and the shared ingress
  snapshot were verified on a separate machine. Sparkie's native Jottacloud service and
  timers are staged. Authenticate the Sparkie client, verify a native upload and
  restore, and switch the schedule before retiring Hetzner. Keep the Cloudflare DNS
  zones and Pages rollbacks; production web traffic already reaches Sparkie directly.

### Step 3 cutover

Record the current apex and www DNS records (including proxy setting and TTL) before
editing them. Keep both custom domains attached to the existing Pages project and keep
its Git deployment enabled. Replace only apex and www with DNS-only A records pointing
to Sparkie’s current public IPv4 (2.110.88.139); neither should have a separate AAAA
record pointing elsewhere. Leave analytics and all other DNS records alone.

Once both authoritative nameservers return Sparkie’s IPv4, activate
personal-website.caddy under ingress/caddy/sites, validate and reload shared Caddy via
its Unix socket. Verify both public TLS hostnames, the hosting test suite, the Umami
tracker and the existing analytics and EuroEval endpoints. If the switch cannot be
verified, restore the saved Pages DNS records and leave the Pages project intact.

### Step 4 cutover

Save the EuroEval apex and www DNS records, including proxy status and TTL. Keep both
Pages custom domains and their existing deployment attached to euroeval-git. Replace
only apex and www with DNS-only A records to Sparkie's public IPv4 (2.110.88.139);
remove conflicting AAAA records. Leave api.euroeval.com and other records in place.

Once both authoritative nameservers return Sparkie's IP, activate euroeval-website.caddy
under ingress/caddy/sites, validate and reload shared Caddy. Check public TLS, the HTTP
upgrade, the www-to-apex redirect, the website tests, Umami markup and existing
API/Redis health. If cutover fails, restore the saved Pages DNS settings and verify the
Pages custom domains before relying on them.
