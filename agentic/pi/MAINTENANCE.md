# Pi maintenance

Read the source checkout's root `AGENTS.md` first. This guide is loaded on demand
when changing Pi. Shared top-level instructions belong in `agents/main.md`, the
active main prompt, not in a deployed `~/.pi/agent/AGENTS.md`.

This directory is the **runtime config + state root** for **Pi**, a local agentic CLI
harness. Equivalent of `~/.claude/` — Pi reads it on startup to discover models, agents,
extensions, skills, prompts, and agent profiles, plus writes session state here.

## Directory layout

```
agentic/pi/
├── bin/pi             # Version-controlled launcher for top-level profiles
├── profile/           # Shared profile parser and launcher
├── settings.json      # Provider/model/thinking defaults
├── models.json        # Provider + model registry
├── auth.json          # OAuth tokens (secret — do not commit/share)
├── agents/            # Agent profiles (*.md, YAML frontmatter)
│   ├── main.md        # Default top-level prompt; subagent: false
│   ├── librarian.md   # Private OKF memory profile; subagent: false
│   ├── planner.md     # Plan tasks → ordered parallel-friendly plan
│   ├── builder.md     # Implement scoped changes (runs in git worktree)
│   ├── explorer.md    # Read-only codebase + web navigation
│   └── reviewer.md    # Audit recent commits, verdict Pass/Needs changes/Block
├── extensions/        # Tool plugins (TypeScript)
│   ├── read/          # Index-backed reader (files, docs, URLs; outline + symbol modes)
│   ├── search/        # Repo-wide search + outline index
│   ├── subagent/      # One agent/task delegation per call
│   ├── memory/        # Librarian-only OKF concept tools and local search
│   ├── memory-handoff/ # Main-only store/recall subprocess bridge
│   ├── skill/         # Load named skill SKILL.md verbatim
│   ├── web-browse/    # Headless browser interaction
│   ├── copy-paste/    # Clipboard operations
│   ├── notify/        # Desktop notifications
│   ├── question/      # User question proxy
│   ├── splash/        # Splash screen
│   ├── _outliner/     # Library: tree-sitter structural outliner
│   └── _question_protocol/ # Library
├── prompts/           # Slash-command flow definitions
└── themes/            # TUI themes
```

## Profiles

`agentic/pi/bin/pi` is symlinked at `~/.pi/agent/bin/pi`. Plain `pi` starts
`agents/main.md`; `pi --agent <name>` starts another profile only when its
frontmatter says `subagent: false`. Every top-level profile must explicitly
list `tools:`, `skills:`, and `extensions:`; none inherit discovered defaults.
They use separate session storage so resume/continue retain their tool set.
`extensions/subagent/` only delegates to `subagent: true` profiles. Add a private
profile to `agents/`, never by exposing its extensions to the default main list.
The `librarian` profile has only five concept tools and the tool-free
`rate-limit-retry` extension. Main has only the two `store_memory` and
`recall_memory` handoff tools. `store_memory` queues durable writes under
`~/memory/requests/`; `memory-snapshot` injects a bounded local overview.

## Key agents

- `planner`: Turns requests into ordered, parallel-friendly plans. Read-only. Worktree:
  No. Tools: `read`, `skill`, `question`.
- `builder`: Implements one scoped code change. Commits before exiting. Worktree:
  **Yes**. Tools: `search`, `read`, `write`, `edit`, `skill`, `bash`, `question`.
- `explorer`: Read-only code and web navigation. Worktree: No. Tools: `search`,
  `read`, `skill`, `web_browse`, `web_search`, `question`.
- `reviewer`: Audits recent commits and produces a verdict. Worktree: No. Tools: `read`,
  `search`, `skill`, `bash`, `question`.

Only the **orchestrator** (you) may call `subagent`. Subagents may not delegate further.
Only the main profile can invoke the native librarian through `store_memory` and
`recall_memory`. Pass relevant recalled context to subagents in their tasks.

## Extensions (tools)

Each subdirectory in `extensions/` is a TypeScript plugin registering tools. The
orchestrator uses `subagent` for one agent/task per call. A call requires `agent`, a
1–5-word `taskName`, and `task`, and may also set `cwd`, `model`, `skills`,
`agentScope`,
or `confirmProjectAgents`.

Outside this dotfiles repository, independent tasks can use multiple native Pi subagent
tool calls in the same turn so Pi can run them concurrently. For dependent tasks, make
successive calls and carry the relevant result into the next task. Keep planning
parallel-friendly and give each worktree builder a disjoint scope. In this repository,
the root's direct-on-`main` rule takes precedence; worktree builders are forbidden.

Public script-callable tools use `exposure: "codemode"`. With Codemode-only mode
and an inline budget of zero, their names are listed upfront; `api("tool")` returns
full documentation. Keep explicit profile tool allow-lists: exposure is not an
authorization boundary. The Codemode wrapper hides explicitly activated script-tool
declarations without changing those lists. Model-only session transitions remain
direct. See `docs/adr/0004-defer-codemode-tool-documentation.md` at the repository root.

**Critical extensions:**

- **`read`** — Custom reader backed by SQLite outline index. Three modes: verbatim (≤100
  lines), outline (>100 lines), or `symbol=` for a single symbol's body.
  Also reads documents (PDF, DOCX, XLSX, PPTX) and http(s) URLs by converting them to
  Markdown via the `docling` CLI (cached on disk), then rendering them like any Markdown
  file. `agents/main.md` is intercepted and returned as a 300-char preview. Images
  pass through to the image reader. Missing paths suggest bounded immediate siblings;
  symbol misses list candidates and duplicates require disambiguation. Markdown
  heading markers are accepted only for Markdown. Plain `raw=true` reads remain
  strings; ranged raw reads expose `{type: "raw_batch", text, nextOffset, eof}`
  through codemode. Follow byte offsets until `eof`, concatenate `text`, then parse
  JSON once. Existing byte caps remain in place. HTTP recovery advice is specific
  to the failing host and status. Directory reads return bounded trees (default
  depth 2, maximum 6), hiding Git-ignored files by default;
  `hide_gitignored_files=false` includes them. Repository trees include recursive
  file counts; outside Git, depth/entry limits apply and child symlinks are not
  followed. Explicit file reads are unaffected by ignore rules.
- **`edit`** — Exact-only matching after BOM and line-ending handling. Whitespace,
  smart quotes and dashes are not interchangeable. All edits target the original
  file, must be unique and disjoint, and validate before any write. Unmatched,
  duplicate and overlapping edits provide bounded line context without mutation.
- **`skill`** — Search metadata with `query`, or load complete instructions with `name`.
  Use this for skill content; `read` may return an outline. Load relevant skills
  before batching. Autoloaded reads still finish normally. Blocked mutation/command
  batches carry `details.status = "needs_guidance"`; later calls in that same batch
  remain blocked until guidance reaches the outer result. Apply it before issuing
  only unfinished calls; never replay completed mutations automatically.
- **`subagent`** — Delegates one agent/task per call. Calls require `agent`, a 1–5-word
  `taskName`, and `task`; optional controls are `cwd`, `model`, `skills`, `agentScope`,
  and `confirmProjectAgents`. Use multiple native calls for concurrency and successive
  calls for sequencing.
- **Background Bash/Python** — Completion is still steered once to its launching
  conversation. Status queries also retain the last 32 terminal results per runtime
  instance for one hour, scoped to that conversation and cleared on shutdown.
  Expired or other-conversation IDs remain unknown.
- **Branch cleanup/discard** — `check_only=true` returns a bounded local ownership
  and ignored-artifact report without fetching, checkpointing, deleting or handing
  off. It is not deletion permission or a readiness guarantee: normal final branch,
  SHA, integration, lease, background-job and ignored-output guards still run. Save
  or explicitly remove unknown generated outputs yourself before retrying cleanup.
- **`_outliner`** — Shared library, imported rather than registered as an extension.
  Tree-sitter-based structural outliner for Python, TS/JS/Vue/Markdown.

## Capability changes

When adding, removing or renaming a main capability, update the explicit `extensions:`,
`tools:` and `skills:` lists in `agents/main.md` in the same change. Main does not
discover new global capabilities automatically. Keep private-profile-only resources
out of main's lists.

Keep approved-skill YAML lists comment-free. Document subagent-only skill use in the
owning profile, not as exclusion comments or reminders in main.

## Skills

Locally maintained skill definitions live in `dotfiles/agentic/skills/` and are linked
into `~/.pi/agent/skills/` by `agentic/skills/sync.sh`. Add/rename/delete a local skill,
then re-run that script (`--check` reports drift). External skills install directly
under `~/.agents/skills/`; do not bridge them through the dotfiles repo.

Each agent declares which skills it may use in its frontmatter (`skills:` allow-list).
Omitted = all discoverable; empty array = none. Approved names resolve from the Pi
skills directory first, then `~/.agents/skills/`. Missing skills warn and are skipped
without blocking startup.

Main's list restricts global skills only. Actual project-local `.pi/skills`,
`.agents/skills`, and `.claude/skills` from cwd through the repository root bypass
that list. This is intentional; do not narrow them to approved global names.
`~/.agents/skills/` is a global installation root, not project-local, even when cwd
is home or a project directory aliases that root. Private profiles retain their
explicit skill scopes.

## Important notes

- You **cannot** edit `node_modules/` files directly (including the Pi agent framework
  itself), you have to make an extension instead.
- **Pi renders one UI prompt at a time.** A second concurrent `ui.select`/`ui.input`
  replaces the first component without resolving its promise, so that tool call hangs
  until the run is aborted. Every extension that opens a prompt must go through the
  shared
  FIFO in `extensions/_interactive_queue/queue.ts` (`interactiveQueue.run`) and must not
  nest a queued call inside a queued call; tools that must not overlap others in the
  same
  turn also set `executionMode: "sequential"` on `registerTool`.
- **`auth.json`** contains OAuth tokens. Never commit, paste, or screenshot it.
- **Most files are symlinks** into `~/gitsky/dotfiles/agentic/`. Edit via the symlink —
  the dotfiles repo is the source of truth. Commit changes there.
- **`agents/main.md` is intercepted** by the `read` extension — don't expect verbatim
  content. The launcher supplies the profile body as the system prompt; there is no
  global `SYSTEM.md`.
- **Builders normally run in isolated git worktrees.** They must commit before exiting.
  However, when modifying this dotfiles repo itself, never invoke a worktree builder:
  work directly on `main` as required by the root `AGENTS.md`. Live Pi config
  symlinks point to this primary checkout; do not repoint them to a temporary worktree.
- For bounded text reads, use `offset`/`limit`; use `symbol=` for individual
definitions.

### User questions

The `question` tool is for material user-level decisions only: unresolved user
intent, user-visible scope or behavior, meaningful constraints or risk, or permission
for consequential actions. Agents must resolve routine implementation choices and
uncertainty from tool or subagent output themselves. Any question must be
self-contained and phrased around the user's goals and practical consequences, not
internal implementation details.

## Flow

Slash commands (`prompts/`) define canonical flows:

- `/implement` — planner → parallel builder calls; one reviewer is added only for
  meaningful risk or complexity, and substantive findings may trigger builder fixes
- `/review` — one reviewer-first audit of existing changes; only substantive defects
  trigger builder fixes, with no automatic re-review
- `/plan` — just call planner, no implementation

These flows describe orchestration at the Pi level. Each arrow is a successive tool
call, and independent builder work can be issued concurrently when scopes are disjoint.

## Extension checks and dependency repair

The only compiled code is the TypeScript under `agentic/pi/extensions/`. After
creating or editing files there, run both checks **from that directory** (they
use the project-local `tsc`/`eslint`):

```sh
cd agentic/pi/extensions

# Typecheck
./node_modules/.bin/tsc -p tsconfig.json --noEmit

# Lint — eslint.config.mjs already ignores **/node_modules/**.
./node_modules/.bin/eslint .
```

A clean typecheck prints nothing; lint must report zero errors. Existing
`no-explicit-any` warnings are not failures.
`pi-mcp-adapter` publishes raw TypeScript as its type entry. `tsconfig.json` maps
that import to `_types/pi-mcp-adapter.d.ts`, which declares the default factory
used by `mcp-collapse` without checking the dependency's entire source tree.

**How `@earendil-works/*` resolves for the typecheck.** `tsconfig.json` maps
those specifiers and `typebox` onto `extensions/node_modules`. The symlinks there
must point at the installed pi build, not an extension's own *published* copy of
`@earendil-works/pi-coding-agent`; mixing copies produces `TS2719` on every
`registerTool`. After installing dependencies in `agentic/pi/extensions/`,
restore the links (npm prunes foreign symlinks):

```sh
root=agentic/pi/extensions/node_modules
pi_pkg="$(npm root -g)/@earendil-works/pi-coding-agent"
test -f "$pi_pkg/package.json" || exit 1
mkdir -p "$root/@earendil-works"
ln -sfn "$pi_pkg" "$root/@earendil-works/pi-coding-agent"
for pkg in "$pi_pkg"/node_modules/@earendil-works/*; do
  [ -d "$pkg" ] && ln -sfn "$pkg" "$root/@earendil-works/$(basename "$pkg")"
done
[ ! -d "$pi_pkg/node_modules/typebox" ] || \
  ln -sfn "$pi_pkg/node_modules/typebox" "$root/typebox"
```

`TS2307` across extensions means these links or the root `@types/node` are
missing; run `npm install --prefix agentic/pi/extensions` before relinking.
- Never add absolute paths (a Node version directory, an nvm root) to
  `tsconfig.json`; they break on another machine. `skipLibCheck` stays on so
  dependency `.d.ts` files, including pi's own, are trusted.
