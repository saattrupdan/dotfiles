# 0005: Unify directory navigation under read

- Status: Accepted
- Date: 2026-12-10

## Context

`read` and `code_tree` exposed overlapping directory navigation interfaces.
The latter added Git ignore filtering, tree depth and recursive file counts,
requiring callers to choose a tool based on repository membership.

## Options considered

- Keep both tools: preserves duplication and tool-selection overhead.
- Extend `read` with directory options and remove `code_tree`: one interface,
  with bounded traversal needed for non-repository directories.

## Decision

Directory reads accept `depth` (default 2, range 1–6) and
`hide_gitignored_files` (default true). Repository trees use Git enumeration,
retain tracked files and show recursive file counts. Disabling filtering includes
ignored files, but not Git metadata. Explicit file reads do not apply filtering.
Git enumeration failures return errors rather than silently bypassing filtering.

Outside Git, traversal is limited by depth and a 10,000-entry scan budget.
Child symlinks are listed without traversal; an explicitly requested symlink
directory can be read. All trees are capped at 200 output entries and existing
read byte caps remain unchanged. No unrestricted recursive filesystem walk
is introduced. This replaces the repository-only code-tree decision in
[0001](0001-tool-recovery-contracts.md), leaving its other contracts unchanged.

Remove the `code_tree` extension and active profile entries. Keep render-only
compatibility for historical tool calls.

## Consequences

Callers use `read({path: "."})` for orientation and increase depth or narrow paths
for detail. Non-repository trees have no recursive counts. Git-derived trees
omit empty directories. Existing sessions need a reload to update their tool set.
