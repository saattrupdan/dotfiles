---
name: monitoring
description: >-
  Monitor long-running processes with adaptive progress checks and timestamped
  completion reports. Use for background tasks and whenever a user asks an agent to
  monitor, watch, wait for, track, or keep an eye on a process, job, build, deployment,
  training run, transfer, or other long-running operation.
tagline: Monitor long-running work with adaptive status updates
last-updated: 2026-12-13
---

# Monitoring long-running processes

Use this procedure when monitoring a long-running operation, including background
tasks. Keep monitoring until the operation reaches a terminal state, the user asks you
to stop, or continued monitoring becomes impossible. With managed background tasks,
waiting is automatic: let completion notifications resume the conversation rather than
keeping a foreground sleep loop alive.

## Before monitoring

1. Identify a read-only status command or endpoint and the operation's stable
   identifier. Do not rely only on a process name if IDs, job names, or run IDs exist.
2. Determine the signals for successful completion, failure, cancellation, a stall, and
   normal progress.
3. Identify the user's end goal and all remaining stages needed to reach it. Progress
   and ETA refer to that entire run, not just the active stage. Find an authoritative
   total and completed count where possible, such as tasks, bytes, or epochs.
4. Record the start time and an initial baseline when available. Use the adaptive
   schedule for subsequent checks; do not delay handling a completion notification.

## Monitoring loop

Prefer completion notifications or service hooks over polling. The status-card format
below applies equally to notification-driven background jobs and polled operations;
it does not require a sleep-check loop or a separate user request to monitor.

For managed background tasks:

1. Launch the work in the background with an explicit execution timeout and retain its
   job ID. If it is already running, retain its existing ID instead. Do not rerun
   pending work or start a second monitor when completion notifications suffice.
2. Let automatic notifications resume the conversation. Do not issue foreground
   `sleep` commands or repeatedly query status just to wait for completion.
3. Apply the adaptive schedule below to progress checks as well as external polling.
   Use supported notification intervals and status tools when a check is due; respect
   tool interval limits. An extra notification need not cause an extra check or report.
4. When the background task finishes, report its result using the format below. If it
   was one stage of a larger operation, continue the remaining stages.

Prefer a service's native wait/watch command over a custom polling loop. For GitHub
PR checks, load the **github** skill's CI monitoring guidance and use its watcher
instead of manually polling the PR.

For external operations without completion notifications or a usable native watcher,
run a managed background monitor that waits between read-only status checks using the
adaptive schedule. Sleeps inside that background monitor are fine. It must terminate on success, failure, or
cancellation so its completion notification returns the result to the conversation.

Progress checks and chat reports are separate. Routine checks do not require a report;
report when the background task finishes, or sooner for an error, a meaningful
milestone, or a user-requested update. Do not promise continued monitoring without an
active background task or another working notification mechanism.

## Adaptive schedule

Start with frequent checks, then back off while the process remains healthy:

| Healthy checks completed | Default next interval |
| ------------------------ | --------------------: |
| 0–2                      |             2 minutes |
| 3–5                      |             5 minutes |
| 6–8                      |            10 minutes |
| 9–11                     |            20 minutes |
| 12–14                    |            30 minutes |
| 15–17                    |                1 hour |
| 18 or more               |               2 hours |

Use these as defaults rather than rigid timers:

- Advance through the schedule only while status checks are healthy and progress is
  consistent with the operation's expected behavior.
- Do not let the interval between checks exceed 2 hours.
- Use a shorter interval when the ETA is sooner than the planned next check, completion
  is near, a stage boundary is approaching, or the process reports warnings.
- Reset to 2 minutes after an error, restart, unexpected state change, suspected stall,
  or recovery. If repeated checks confirm stability, back off again.
- A lack of visible progress is not necessarily a stall. Account for operations with
  long indivisible stages, sparse metrics, or queued work.
- Respect service rate limits. If they conflict with the schedule, use the shortest
  permitted interval, capped at 2 hours, and mention the constraint.

## Status report format

Keep reports to 4–5 content rows by default, with no blank spacer rows. Include only
what changed or helps the user act; do not narrate the task, monitoring policy, or
remaining workflow. Routine checks stay silent.

- Start with a short bold task/state heading and timestamp. Use Danish local time
  (`Europe/Copenhagen`), formatted as `D Mon, HH:mm`; omit the timezone. Include the
  year only when needed to disambiguate dates.
- Show a 10-tile whole-run progress bar: 🟩 completed, ⬜ remaining. Fill
  `floor(percent / 10)` tiles. Use 🟥 instead of 🟩 only for blocking errors or a
  failed run. Keep the last known progress on failure or cancellation; reserve 100%
  for the completed user goal. Include the percentage, labeling guesses `estimated`;
  add completed/total counts only when useful.
- While work remains, show **ETA:** with remaining duration and expected completion
  time. Use time only for today, a short date for later days, and a range for uncertainty.
  Estimate the entire run, not just the current stage. Fold a material assumption into
  that row in a few words; omit routine basis and confidence labels. Add a separate
  stage ETA only when needed for an imminent decision or explicitly requested.
- End active reports with **Next check:** and the interval, or **Next update:**
  `on completion` when waiting for notifications. These are check/notification
  triggers, not promises of routine chat reports. Do not explain that distinction in
  each card.
- For terminal reports, replace ETA and next-check rows with a short result and
  elapsed time if known. Include a useful artifact or job ID only once. Add one short
  action row for a blocker when needed; estimate remaining runtime after that action.

Use only a left border (`│ `) on each row, no other borders, padding, code fences,
blockquotes, or italics. Bold the heading and ETA/next labels. Use Markdown hard breaks
between distinct rows when the renderer needs them. Never hard-wrap a row or paragraph
to a column limit; shorten the wording instead and let the renderer handle soft
wrapping. Keep long diagnostics outside the card, and only include them when useful.

Example active report:

│ **Batch · RUNNING** · 26 Sep, 14:32\
│ 🟩🟩🟩🟩⬜⬜⬜⬜⬜⬜ 45% · 18/40\
│ **ETA:** ~24 min · 14:56\
│ **Next check:** 5 min

Example sparse-data report:

│ **Release · RUNNING** · 26 Sep, 14:32\
│ 🟩🟩🟩⬜⬜⬜⬜⬜⬜⬜ ~30% estimated\
│ **ETA:** ~30–60 min · 15:02–15:32 (rough)\
│ **Next update:** on completion

Example blocker:

│ **Release · BLOCKED** · 26 Sep, 14:40\
│ 🟥🟥🟥🟥🟥🟥⬜⬜⬜⬜ ~60% estimated\
│ Registry credentials expired. Sign in again with `docker login`.\
│ **ETA after renewal:** ~5–10 min · 14:45–14:50 if renewed now\
│ **Next update:** on resumption

Example terminal report:

│ **Batch · SUCCEEDED** · 26 Sep, 14:56\
│ 🟩🟩🟩🟩🟩🟩🟩🟩🟩🟩 100% · 40/40\
│ All batches processed · 44 min · Job batch-42

You need to use the exact layout as in the examples above, including the vertical bars.

## Estimating the ETA

Always estimate; do not wait for enough data to make the estimate reliable. An ETA
is a working prediction, not a guarantee. Use the best available basis:

1. Prefer a process-reported ETA, checking whether it covers the full run or only the
   current stage. Add time for all remaining stages to obtain the whole-run ETA.
2. Use recent iteration durations or progress deltas as soon as any are available:
   estimate `remaining work / recent rate`. A single completed iteration is enough
   for an initial guess; refine it over subsequent checks and smooth noisy rates.
3. If no timing data exists, make an informed guess based on the task type, apparent
   size, and remaining stages. Even a very rough guess is better than no ETA.
4. Weight stages by expected duration or effort when estimating overall progress;
   completing one of four stages does not necessarily mean 25% of the run is done.
5. Use a range for highly variable work and state the main assumption briefly.
   Revise both progress and ETA on every check as evidence arrives, including when
   an earlier guess proves wrong. Do not keep an expired completion time.
6. For stalls, queues, or retries, include a rough allowance for the delay and name
   the recovery assumption. Continue estimating while the run remains active. If
   completion requires user action, state that dependency and estimate the remaining
   runtime after it. For terminal states, report the outcome rather than predicting
   future completion.

## Failures and stalls

- If only the user can unblock progress, stop all background jobs in this
  conversation, including watchers, and verify they have stopped before reporting.
  State the blocker and the exact action needed. Resume only after the user replies.
  Leave the remote operations being monitored running.
- Report other errors and abnormal states immediately; do not wait for the next
  scheduled update.
- Include the last known progress and revise the whole-run ETA for the delay using
  an explicit recovery assumption; do not present a stale ETA as current.
- Retry transient status-check failures on the frequent interval before concluding that
  the monitored operation failed. Distinguish a monitoring failure from a process
  failure.
- Do not restart, cancel, or otherwise modify the operation unless the user asked for
  that behavior or separately approves the consequential action.
