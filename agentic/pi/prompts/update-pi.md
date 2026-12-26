---
description: Check extension compatibility, fix regressions and update Pi
---

Update Pi itself, not just its extension packages. Follow these steps in order.

## Check for an update

Resolve the runtime used by the profile launcher, including any PI_CLI_PACKAGE override.
Compare its installed version with the registry's latest stable release of the same
package (normally @earendil-works/pi-coding-agent) using semver. If there's no newer
release, say so and stop. If the check fails, report that instead. Pin the exact target
version for the rest of this run.

## Check every extension

Resolve the deployed Pi symlinks. Work from the dotfiles checkout, even when invoked
elsewhere. Read its AGENTS.md and agentic/pi/MAINTENANCE.md, load the pi-extension skill
and preserve unrelated edits. Record the current version and how to restore it. Stage
the target in a disposable install without changing the live runtime or repointing live
symlinks.

Compare the actual code between the installed and target versions, including intervening
releases. Use matching upstream revisions or unpacked release files. Read the release
notes too, but don't substitute them for the diff. Follow changes into Pi's underlying
libraries where they affect extensions.

Inventory installed extensions from disk, package settings, project configuration and
every profile, including private and subagent profiles. Reconcile these lists; don't
assume main loads everything. Track each extension's compatibility privately. Trace
changed behavior through extension entry points, shared helpers and launcher code. Check
for silent changes as well as removed APIs, especially event timing, tool visibility,
session handling and interactive controls.

If a regression has no safe fix or there are substantially different ways to fix it,
pause before making that choice or updating Pi. Explain what the user would notice, give
the practical options and tradeoffs, and recommend one. Use the question tool for a real
choice. Avoid code jargon. Don't silently disable a feature or ask about routine
implementation details.

## Fix and verify before installing

Make only necessary compatibility fixes in maintained sources. For third-party
extensions, prefer a verified compatible release. Never patch installed package files.
Keep the current installation usable if the update cannot proceed.

Test against the staged target, not just the current version. Use PI_CLI_PACKAGE for the
launcher and verify which runtime and types the checks actually resolve. Use a
disposable copy for target-specific dependency links. Follow the repository's required
checks. Verify extension loading across profiles without widening access. Run focused
behavior tests and a read-only launcher smoke test. Exercise affected interactive flows
manually in a separate session when automated checks can't cover them. Don't trigger
real external actions just to test a feature.

If the diff or inventory is incomplete, a required check fails or a material risk
remains unverified, stop before upgrading and explain the gap.

## Install and report

Recheck that the live version hasn't changed. Use the original installation method to
install exactly the audited version. Restore dependency links as needed. Verify the
resolved version in a fresh process, repeat the required checks and smoke-test the
installed launcher. If the upgrade breaks anything, restore the previous version and
matching extension state, verify recovery and report the outcome. Don't restart the
user's sessions. Clean up only your own staging resources.

Report the old and actual final versions, what's new for the user, and which extensions
changed and why. If none needed changes, say so. Briefly state what was tested, any
limitations and whether the user needs to restart Pi. Use plain language and describe
features rather than internal code.
