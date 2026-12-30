# Sparkie hosting migration

Only steps 1 and 2 are authorised for implementation in this task.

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
- Step 2: installed privately; public HTTPS blocked on DNS. Umami and its private
  PostgreSQL database are healthy. A strong administrator login is verified, the default
  password is rejected, and all three websites are registered separately. An isolated
  backup restore recovered login and website records. Public dashboard HTTPS is pending
  a DNS-only A record for analytics.saattrupdan.com pointing to 2.110.88.139; the
  Cloudflare dashboard requires manual sign-in. The Caddy analytics route remains
  inactive until DNS is ready. No tracking scripts have been installed.
- Steps 3–6: not started; require subsequent authorisation.
