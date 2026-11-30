# Dotfiles

Personal tool configurations, symlinked into their deployed locations. Edits here
change live configuration.

## Safety and commits

- Work directly on `main`. Never create or switch branches or use a git worktree here.
  Never repoint live symlinks to temporary checkouts; do not invoke worktree builders.
- Use Conventional Commits. Always push with `git push origin main`. If origin advanced
  elsewhere, run `git pull --rebase origin main` first. Preserve unrelated local edits.
- Keep secrets and runtime state out of commits.
- Before changing Pi configuration, read `agentic/pi/MAINTENANCE.md`, including when
  editing through deployed paths such as `~/.pi/agent`.

## Required checks

After creating or editing files under `agentic/pi/extensions/`, run both commands from
that directory using its local dependencies:

```sh
./node_modules/.bin/tsc -p tsconfig.json --noEmit
./node_modules/.bin/eslint .
```

Typechecking must pass; lint must report zero errors. Existing warnings are not errors.
Keep `skipLibCheck` enabled and absolute machine paths out of `tsconfig.json`.
Dependency-repair commands are in `agentic/pi/MAINTENANCE.md`.

For iTerm2 sorter changes, and before installing its AutoLaunch link, run:

```sh
uv run --directory iterm2 pytest -q
uv run --directory iterm2 ruff check .
uv run --directory iterm2 ty check .
```

## Scoped guidance

- Local skills live under `agentic/skills/`. After adding, renaming or deleting one, run
  `./agentic/skills/sync.sh`; `--check` reports discovery-link drift. External skills
  install directly under `~/.agents/skills/`, without repository bridge symlinks.
- Pi capability changes, profile isolation and skill scopes follow
  `agentic/pi/MAINTENANCE.md`.
- For Pi tab-status producer changes, align pi-agent.nvim's installed Lazy checkout
  and `nvim/lazy-lock.json`. The sorter reads the host terminal session, not a Pi pane.
  See `README.md` for iTerm2 operation and removal.
- `nvim/lua/plugins/*.lua.disabled` are intentionally disabled; do not re-enable them
  incidentally.

## Locations

`nvim/`: LazyVim. `iterm2/`: tab sorter. `agentic/pi/`: Pi runtime configuration.
`agentic/skills/`: local skills. `agentic/llamacpp/`: llama.cpp configuration.
