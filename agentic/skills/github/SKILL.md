---
name: github
description: >-
  Use for anything GitHub-related: repositories, pull requests, issues, reviews,
  GitHub Actions, releases, gists, authentication, API queries, automation, and
  GitHub settings or workflows. Covers reading, creating, and managing GitHub
  resources. Prefer the official GitHub CLI (gh) over web browsing or raw API
  requests when it supports the task.
tagline: GitHub workflows, resources, and the official gh CLI
autoload:
  commands: [gh]
triggers:
  - pattern: "(create|make|open|submit|push|get|prepare)\\s+(a|an|the\\s+)?(pr|pull\\s*request|pull-request)"
    description: "PR creation/opening requests"
  - pattern: "(pr|pull\\s*request|pull-request)\\s+(create|make|open|submit|push)"
    description: "PR creation/opening requests (reverse order)"
  - pattern: "gh\\s+(pr|pull-request|pull\\s*request)"
    description: "gh pr commands"
  - pattern: "(assign|reviewer|merge|checkout|review|approve|comment|list|show)\\s+(pr|pull\\s*request)"
    description: "PR workflow actions"
  - pattern: "(pr|pull\\s*request)\\s+(assign|reviewer|merge|checkout|review|approve|comment|list|show|diff|rebase|close)"
    description: "PR workflow actions (reverse order)"
  - pattern: "(issue|pr)\\s+(comment|label|transfer|lock|pin|reopen|close|lock)"
    description: "Issue/PR management actions"
---

# GitHub CLI (`gh`)

Official CLI to GitHub. Install from https://cli.github.com/

## Auth

On Dan's Mac, use plain `gh` through Pi's launcher. It authenticates as saattrupdan
via Dan's Pi Agent. Use Dan's personal login only as described below for repository
creation and PR media uploads. Never switch accounts, supply tokens or use a browser
to bypass missing permissions. See below for fork updates. Report other access gaps.
If authorization expires, run `gh pi-login`, approve on GitHub, then run `gh pi-confirm`.
Never print tokens or inspect the session file. Restart watches after token expiry.

The following manual login examples are not for Pi:

```bash
gh auth login                     # Interactive OAuth (default: github.com)
gh auth login --hostname HOST     # GitHub Enterprise
gh auth login --with-token        # Pipe PAT via stdin
gh auth status / token / logout / refresh -s SCOPE
```

Headless: `GH_TOKEN`/`GITHUB_TOKEN`. Enterprise: `GH_ENTERPRISE_TOKEN` + `GH_HOST`.

## Key env vars

| Variable                    | Purpose                             |
| --------------------------- | ----------------------------------- |
| `GH_TOKEN` / `GITHUB_TOKEN` | Auth token (overrides stored creds) |
| `GH_HOST`                   | Default hostname                    |
| `GH_REPO`                   | Default `OWNER/REPO`                |
| `GH_EDITOR` / `GIT_EDITOR`  | Text editor                         |
| `GH_BROWSER` / `GH_PAGER`   | Browser / pager                     |
| `GH_DEBUG` / `DEBUG`        | Verbose; `api` for HTTP traffic     |
| `GH_PROMPT_DISABLED`        | Disable prompts                     |

## Universal flags

- `-R, --repo [HOST/]OWNER/REPO` — override target repo
- `-w, --web` — open in browser
- `--json FIELDS` — machine-readable output

## Pull Requests

```bash
gh pr create --title T --body B --reviewer alice --label bug --draft
gh pr create --fill                # Fill from commits
gh pr create --base dev --head fork:branch
gh pr create --project "Roadmap"

gh pr view 123 --web
gh pr diff 123
gh pr edit 123 --add-label wip --remove-label draft
gh pr checkout 123 [--branch name] [--detach]

gh pr merge 123 --squash --delete-branch [--auto|--rebase|--merge]
gh pr merge 123 --admin            # Bypass required checks

gh pr review 123 --approve -b "LGTM"
gh pr review 123 -r -b "Needs work"
gh pr list --state open --author me
gh pr status                       # Current branch

gh pr close 123 / reopen 123 / lock 123 / ready 123 / revert 123
gh pr edit 123 --body-file body.md  # Update body from file
gh pr comment 123 -b $'Line 1\nLine 2'  # Use $'...' for newlines
```

**Gotcha: Newlines in comments** — Literal `\n` in bash strings are _not_ rendered as
newlines by GitHub. For multi-line comments, use `$'...'` syntax for actual newlines, or
use `--body-file`:

```bash
gh pr comment <N> -b $'Line 1\nLine 2\nLine 3'  # ✓ Works
gh pr comment <N> -b "Line 1\nLine 2"           # ✗ Shows literal \n
gh pr comment <N> --body-file comment.md        # ✓ Alternative
```

### PR description style

Write PR descriptions that a human (or agent) can skim — focus on **what** the PR does,
**why**, and **how to use it**. Avoid file-level diffs.

Recommended structure:

1. **What** — one paragraph on the core change or new capability
2. **Key features** — bullet list of the most user-facing changes
3. **Examples** — concrete CLI examples or API calls showing how it works
4. **Why it helps** (optional) — one short paragraph on the motivation or benefit

**Pre-submit check for every `gh pr create` and `gh pr edit`:** Read the complete
proposed body before sending it. Check that a reviewer can quickly find what changed,
the user-facing behavior, how to try it, and why it matters when that is not obvious.
For a bug fix, state the broken behavior and its user-visible consequence explicitly
in the body, then say how the change fixes it; the title alone is not enough. Use
short sections for small fixes; do not replace the structure with one summary
paragraph plus checks. When adding a video or image later, re-check the whole body,
not just the attachment. Verify the published body with `gh pr view --json body`.

Less emphasis on technical internals — agents should know _what_ the PR delivers, not
_which files changed_. (The diffs page covers that.)

### Visual evidence for UI changes

If a PR changes the UI, add visual evidence to its **body** so reviewers can see the
result without checking out the branch. Record a video for interactive behaviour
(typing, navigation, animations, drag and drop); use an image for a static change.
Capture the actual running application or rendered artifact with the change applied.
Do not substitute a mockup, recreated slide, or staged illustration for the real UI.
Inspect the capture before uploading it, and show the interaction and resulting state.

GitHub rejects uploads from third-party Apps (cli/cli#14495). On Dan's Mac,
create the PR and make ordinary edits with plain `gh` first. Use Dan's existing
personal CLI login only for the identity check and `pr edit --attach` on that PR.
Confirm the App can edit the target PR; never use this to extend repository access.
Keep the latest body intact except for media and captions. Review it before upload.
Stop if the active login is not saattrupdan or authentication fails.

```bash
gh --version  # Requires v2.99.0 or newer.
gh pr view "$pr" -R "$repo" --json body --jq .body > "$body"
cat "$body"
```

After review, use an explicit `owner/repo` and PR number. Repeat `--attach` for
multiple captures. Verify with the App, including after a partial upload.

```bash
login=$(env -u GH_TOKEN -u GITHUB_TOKEN GH_HOST=github.com /opt/homebrew/bin/gh \
  auth status --active --hostname github.com --json hosts \
  --jq '.hosts["github.com"][] | select(.state == "success") | .login')
if [ "$login" = saattrupdan ]; then
  env -u GH_TOKEN -u GITHUB_TOKEN GH_HOST=github.com /opt/homebrew/bin/gh \
    pr edit "$pr" -R "$repo" --body-file "$body" --attach "$video"
fi
gh pr view "$pr" -R "$repo" --json body --jq .body
```

An unreferenced attachment is appended to the body; replace an obsolete demo link in
the body file before uploading. If the body already references a local image path,
`gh` replaces it with the uploaded URL and keeps its alt text. For an image, use
`--attach '/tmp/ui.png#Actual settings screen'`. Videos render as players and have no
alt text. Supported video formats are MP4, MOV, and WebM. Upload limits are 10 MB for
video on GitHub Free and 100 MB on paid plans. Keep the capture outside the repo, and
verify the uploaded URL in the PR body after `gh pr edit` returns.

### Reviewers and assignment

Always assign yourself (`@me`) to the PR as the author.

Do not manually assign reviewers — GitHub's CODEOWNERS file handles automatic reviewer
assignment based on changed files.

Auto-close: `Fixes #N`, `Closes #N`, `Resolves #N` in body. Aliases: `gh pr new` =
`create`, `gh pr co` = `checkout`.

### Updating a contributor's fork branch

Only for an explicitly requested branch update or fix, never for a review: if
Dan's Pi Agent lacks write access to the contributor's fork, use Git over SSH for
that branch update only. Keep using `gh` for PR inspection, reviews and comments.

1. Check `gh api repos/OWNER/REPO/pulls/NUMBER` on the base repository. Confirm
   `head.repo` is the external fork and `maintainer_can_modify` is true. Otherwise
   don't use this fallback. A 403 alone isn't enough.
2. Fetch the exact `head.ref` from `head.repo.ssh_url` and verify its tip matches
   `head.sha`. Build the requested change on that tip. Push only the updated commit
   to `refs/heads/<head.ref>` on that fork, never the base repository. Don't force-push.
3. If the branch moved or GitHub denies access, stop and report it. After a successful
   push, verify the PR's new head SHA with `gh`.

### Review cycle

**Keep reviews read-only.** When reviewing someone else's PR, investigate follow-up
observations and add findings as line-level review comments. Do not edit, commit, or
push to the contributor's branch unless the user explicitly asks you to implement a
fix. A request to check whether something "needs" a change is review feedback, not
permission to make the change. Checking out the branch or performing a separate
operational task, such as publishing datasets, does not change that boundary.

To check for pending reviews:

```bash
gh pr status
gh pr view <N> --json reviewDecision,reviews  # reviewDecision empty = not yet reviewed
```

A `COMMENTED` review decision means inline comments were left (not approval). Always
inspect and address them.

Note: You cannot submit a review (`gh pr review`) on your own PR — only post comments
and resolve threads.

#### Copilot review workflow

1. **Fetch inline comments**:
   ```bash
   gh api repos/<org>/<repo>/pulls/<N>/reviews --jq '.[] | select(.author.login == "copilot-pull-request-reviewer") | .id'
   gh api repos/<org>/<repo>/pulls/<N>/reviews/<ID>/comments --jq '.[] | {path, line, body, id}'
   ```
2. **Read the relevant code** and judge whether each comment makes sense.
3. **Fix the code** if the feedback is valid (or improve it even if the suggestion isn't
   perfect).
4. **Reply to ambiguous comments** — if a comment contains a question or is unclear,
   reply on that specific thread:
   ```bash
   gh api repos/<org>/<repo>/pulls/<N>/comments -X POST -f body="Your clarification question here" -F in_reply_to=<COMMENT_ID>
   ```
5. **Post a summary comment** on the PR listing what you fixed, tagged with `@copilot`:
   ```bash
   gh pr comment <N> -b $'Addressed all comments:\n- Fixed: <list>\n@copilot'
   ```
6. **Resolve all threads** via GraphQL (REST API cannot resolve threads):
   ```bash
   # Get thread IDs
   gh api graphql --method POST -f 'query=query { repository(owner: "<org>", name: "<repo>") { pullRequest(number: <N>) { reviewThreads(first: 20) { edges { node { id isResolved } } } } } }'
   # Resolve each unresolved thread (IDs start with PRRT_)
   gh api graphql --method POST -f 'query=mutation { resolveReviewThread(input: {threadId: "PRRT_xxx"}) { clientMutationId } }'
   ```

#### Human review workflow

1. **Fetch inline comments** for each review:
   ```bash
   gh api repos/<org>/<repo>/pulls/<N>/reviews/<REVIEW_ID>/comments --jq '.[] | {id, path, line, body}'
   ```
2. **Reply directly to each comment** — explain your fix or reasoning on the specific
   thread:
   ```bash
   gh api repos/<org>/<repo>/pulls/<N>/comments -X POST -f body="Your reply here" -F in_reply_to=<COMMENT_ID>
   ```
3. **Do NOT resolve threads without replying** — resolve only for trivial nits you've
   immediately fixed. Otherwise, reply with context.
4. **No overall summary comment** — individual replies are sufficient.
5. **Re-request the review** after addressing all comments:
   ```bash
   echo '{"reviewers":["<reviewer-login>"]}' | gh api --method POST repos/<org>/<repo>/pulls/<N>/requested_reviewers --input -
   ```
   **Note:** `gh pr edit --add-reviewer` doesn't actually re-request — use the API
   endpoint directly.

**Key principle:** Copilot → resolve threads + one summary tagged `@copilot`. Humans →
reply to each thread, no summary, re-request review.

## Issues

```bash
gh issue create --title T --body B --label bug --assignee alice,@me,@copilot
gh issue create --template "Bug Report" --web

gh issue view 42 --web
gh issue edit 42 --add-label priority
gh issue comment 42 -b "Update"

gh issue close 42 / reopen 42 / lock 42 / pin 42 / transfer 42 owner/repo
gh issue list --state open --author me
gh issue status                    # Assigned to you
```

Aliases: `gh issue new` = `create`.

### Gotchas

**YAML frontmatter only works in web UI:** When using `gh issue create --body-file`,
YAML frontmatter (like the template headers in `.github/ISSUE_TEMPLATE/`) is **not**
parsed — it renders as raw text in the issue body. To use templates properly:

- Use `gh issue create --template "Bug Report" --web` to open the browser with the
  template
- Or paste the body manually into the web form after selecting the template
- The `--body` and `--body-file` flags bypass template processing entirely

**Default repo is local git remote:** `gh issue create` without `--repo` uses the
current directory's git remote. Always specify `--repo owner/repo` when creating issues
in external repos to avoid accidental creation in the wrong place.

## Repositories

On Dan's Mac, the App lacks repository administration access. For a requested
GitHub.com repository, use Dan's existing personal login for the identity check
and creation only. Set `$repo` to the explicit `owner/name` and use the requested
visibility (private shown). Stop if the identity check or creation fails.

```bash
login=$(env -u GH_TOKEN -u GITHUB_TOKEN GH_HOST=github.com /opt/homebrew/bin/gh \
  api user --jq .login) &&
  [ "$login" = saattrupdan ] &&
  env -u GH_TOKEN -u GITHUB_TOKEN GH_HOST=github.com /opt/homebrew/bin/gh \
    repo create "$repo" --private
```

Don't combine creation with `--push` or `--clone`. Verify with plain
`gh repo view "$repo"` and report missing App access. Use normal Git transport for pushes.

```bash
gh repo clone owner/repo [-- --depth 1]
gh repo fork owner/repo

gh repo edit NAME --add-topic mytopic
gh repo rename NAME new-name
gh repo sync / archive / delete / view --web
gh repo list --limit 50

gh repo gitignore list / view Go
gh repo license list / view MIT
```

## GitHub Actions

```bash
gh run list [--workflow ci.yml]
gh run view 123 --log / watch 123 / cancel 123 / delete 123 / download 123 / rerun 123 --failed
gh workflow list / enable NAME / disable NAME / run NAME.yml
gh run watch --fail-fast
```

## Gists

```bash
gh gist create script.py -d "desc"
gh gist list / view abc / edit abc --desc "new desc" --add newfile.py / rename abc new / delete abc / clone abc
```

## API

```bash
gh api repos/{owner}/{repo}/issues                          # REST GET
gh api repos/{owner}/{repo}/issues -X POST -f title=New    # REST POST
gh api graphql -f query='query { viewer { login } }'       # GraphQL

gh api ... --jq '.[].name' --paginate --slurp              # Filter / paginate
gh api ... --template '{{range .}}{{.name}}{{end}}'         # Go template
gh api ... -F 'files[n][content]=@file.txt'                # Read from file
gh api ... -H 'Accept: ...' --preview=baptista --cache 3600s
```

Placeholders `{owner}`, `{repo}`, `{branch}` resolve from current repo or `GH_REPO`.

## Aliases

```bash
gh alias set co 'pr checkout'
gh alias set si '! gh issue create --title "$@"'
gh alias list / delete co / import ./aliases.yaml
```

## Config

```bash
gh config set git_protocol ssh / editor vim / color_labels enabled
gh config list / get git_protocol / clear-cache
```

Keys: `git_protocol`, `editor`, `prompt`, `pager`, `browser`, `color_labels`,
`telemetry`, `spinner`.

## Search

```bash
gh search repos --topic rust / code --repo o/r "TODO" / issues --state open / prs --state merged
```

## Completion

```bash
gh completion -s bash | zsh | fish | powershell
```

## Notes

- **Repo resolution:** current dir git remotes → `GH_REPO` → explicit `--repo`.
- `--web` opens the GitHub page in browser.
- Project board membership needs `project` scope (`gh auth refresh -s project`).
- Draft PRs show `[WIP]` in listings.
- **Copilot reviews:** `state: COMMENTED` means _changes requested_, not approval. See
  the "Review cycle" section for the full workflow.

## CI monitoring

When waiting for PR checks, strongly prefer `gh pr checks --watch --fail-fast` over
manual polling with repeated `gh pr checks`, `gh pr view`, or API calls:

```bash
gh pr checks <N> --watch --fail-fast
```

Run the watcher as a managed background task with an explicit execution timeout and
retain its job ID. Let its completion notification resume the conversation; do not
start a second polling loop. The watcher exits when checks finish or the first check
fails. Use manual polling only when watch mode is unavailable or cannot cover the
required outcome.

Pending/queued checks are not failed checks. Keep the run ID and latest head SHA.
Never rerun a workflow merely because monitoring timed out, or represent pending
checks as passing.
