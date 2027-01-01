# 0016: Open a Sparkie tmux workspace at boot

- Status: Accepted
- Date: 2027-01-01

## Context

Docker already restarts production web, database, ingress and analytics containers.
The model router and Job-bot inference launchers previously needed manual tmux
startup after a reboot. Operators want one attachable workspace for both.

## Decision

Enable the startup-workspace systemd user unit under the lingering Sparkie user.
It opens the sparkie tmux session on the default socket. Docker retains ownership
of the production application stacks; the three site windows follow existing
container logs. Shared Caddy, Umami, databases and long-lived Job-bot scraping
services retain Docker restart policies. Ingestion, digest and backups retain
their existing cron or systemd timer schedules.

Link existing model and GPU monitor windows without restarting their processes.
At cold boot, start the pinned Job-bot launchers in order, waiting for each model
before starting the next. Open the Kromoss HTTP parent without warming its GPU
worker; it retains on-demand loading and idle expiry. Run the existing router with
its private configuration and run uvx nvitop from an interactive shell. Keep GPU
launchers in tmux, rather than assigning Docker restart policies to containers
created with --rm or making startup duplicate their processes.

## Consequences

Attach on Sparkie with tmux attach -t sparkie. Model failures return a failed user
unit and leave interactive panes available for diagnosis. If launch failed before
later windows were created, fix the failure, then start the user unit again.
Do not start stopped experimental models or the EuroEval evaluation worker as
part of boot. MiniMax-H3 stays on demand. A live first-run check is not a reboot
or GPU cold-start test.
