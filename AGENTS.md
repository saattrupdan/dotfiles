# Dotfiles

Personal dotfiles, synced across the author's devices. Each top-level folder is
the config for one tool and is symlinked into place from here (edits to the
deployed config land back in this repo).

## Layout

| Path | Purpose |
|------|---------|
| `nvim/` | Neovim config, built on LazyVim. `init.lua` bootstraps `lua/config/` (options, keymaps, autocmds, lazy.nvim setup) and `lua/plugins/` (one file per plugin). |
| `iterm2/` | Pi tab sorter and iTerm2 AutoLaunch installer. |
| `agentic/` | Configs for AI coding tools and LLM runtimes. |
| `agentic/pi/` | The `pi` agent harness — see its own `agentic/pi/AGENTS.md`. Holds `agents/` (subagent prompts), `extensions/` (TypeScript extensions), `prompts/`, `bin/`, and JSON/Markdown settings. |
| `agentic/skills/` | Local skills; external installs use `~/.agents/skills/`. |
| `agentic/llamacpp/` | llama.cpp settings (`makefile`, `preset.ini`). |

## Conventions

- **Work directly on `main`. Never create or switch to a feature branch, and never use a
  git worktree in this repo.** The deployed configs point at the primary checkout;
  running setup from a temporary worktree can repoint live symlinks to disposable paths.
- Commit messages follow Conventional Commits (see recent history: `chore:`,
  `fix:`, `feat:`). Most dotfile syncs land as `chore: Update dot files`.
- **Always push after committing** (`git push origin main`, direct to `main`). This repo
  exists to sync config between devices, so an unpushed commit is invisible to the other
  machines; re-run `git pull --rebase origin main` first if it was updated elsewhere.

## Quality checks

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

A clean typecheck prints nothing and a clean lint reports 0 errors (the ~26
`no-explicit-any` warnings are pre-existing style noise, not failures).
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
[ ! -d "$pi_pkg/node_modules/typebox" ] || ln -sfn "$pi_pkg/node_modules/typebox" "$root/typebox"
```

`TS2307` across extensions means these links or the root `@types/node` are
missing; run `npm install --prefix agentic/pi/extensions` before relinking.
- Never add absolute paths (a Node version directory, an nvm root) to
  `tsconfig.json`; they break on another machine. `skipLibCheck` stays on so
  dependency `.d.ts` files, including pi's own, are trusted.

## Gotchas

- **iTerm2 sorting is a separate live script.** `iterm2/sort_pi_tabs.py` reads
  `user.pi_agent_sort_status` from the host terminal session, not a Pi pane.
  `~/gitsky/pi-agent.nvim` publishes that variable only while plugin-managed
  Pi panes exist; align its installed lazy.nvim checkout and `nvim/lazy-lock.json`
  when updating the producer. Run `uv run --directory iterm2 pytest -q`,
  `uv run --directory iterm2 ruff check .`, and
  `uv run --directory iterm2 ty check .` before installing the AutoLaunch link.
  The sorter requires iTerm2's local Python API; use `sh iterm2/install.sh --remove`
  to remove future AutoLaunch, then stop the running script in Scripts > Manage.
- **These files are symlinked into their real locations** (e.g. `~/.config/nvim`).
  Editing here edits the live config, and vice versa.
- **Local skills use discovery symlinks in `~/.pi/agent/skills/`.** After adding,
  renaming, or deleting a folder under `agentic/skills/`, run
  `./agentic/skills/sync.sh` from the repo root (`--check` reports drift,
  `--dry-run` previews, `--adopt` also replaces links owned elsewhere).
  External installs under `~/.agents/skills/` are discovered directly; do not add
  bridge symlinks for them to this repo. Missing approved skills produce warnings,
  not startup failures. Main's approved list restricts global skills, not actual
  project-local `.pi/skills`, `.agents/skills`, and `.claude/skills`. The local bypass
  is intentional; do not narrow it to approved global names. `~/.agents/skills/`
  remains global even when cwd is home or a project directory aliases that root.
- **Keep `agentic/pi/agents/main.md` in sync with capabilities.** Whenever extensions,
  tools, or skills are added, removed, or renamed, update its explicit `extensions:`,
  `tools:`, and `skills:` lists in the same change. Private-profile-only resources
  must stay out of main's allow-lists.
  Main does not discover new global capabilities automatically. Keep approved-skill
  YAML lists comment-free. Document subagent-only skill use in the owning profile,
  not as exclusion comments or reminders in main.
- `nvim/lua/plugins/*.lua.disabled` are intentionally disabled — lazy.nvim only
  loads `.lua` files, so the suffix turns a plugin off. Don't rename them to
  re-enable without reason.
- `agentic/pi/extensions/` is a real TypeScript project (`package.json`,
  `tsconfig.json`, `node_modules/`, ESLint). Run its lint/typecheck from that
  directory, not the repo root.
- `agentic/pi/` has its own `AGENTS.md` — read it before touching anything under
  that tree.
