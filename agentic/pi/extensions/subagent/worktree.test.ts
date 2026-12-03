import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import test from "node:test";
import { createWorktree, mergeAndCleanup, preserveWorktree, sweepOrphanedSubagentArtifacts } from "./worktree.ts";

const git = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
function fixture(t: { after(fn: () => void): void }) {
	const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-child-recovery-"));
	t.after(() => fs.rmSync(root, { recursive: true, force: true }));
	git(root, "init", "-b", "main");
	git(root, "config", "user.name", "Fixture"); git(root, "config", "user.email", "fixture@example.invalid");
	fs.writeFileSync(path.join(root, "file"), "base\n"); git(root, "add", "."); git(root, "commit", "-m", "feat: seed");
	return root;
}
const commit = (root: string, text: string) => { fs.writeFileSync(path.join(root, "file"), text); git(root, "add", "file"); git(root, "commit", "-m", "fix: update"); };

test("successful committed integration cleans up, while empty attempts are skipped", async (t) => {
	const root = fixture(t);
	const child = await createWorktree(root, "builder");
	commit(child.worktreePath, "child\n");
	const result = await mergeAndCleanup(child, "builder", "Update file");
	assert.equal(result.merged, true, result.message);
	assert.equal(fs.readFileSync(path.join(root, "file"), "utf8"), "child\n");
	assert.equal(fs.existsSync(child.worktreePath), false);
	assert.throws(() => git(root, "rev-parse", "--verify", child.branchName));
	const empty = await createWorktree(root, "builder");
	assert.equal((await mergeAndCleanup(empty, "builder", "No changes")).skipped, true);
});

test("merge conflicts retain reachable child commits and leave parent HEAD/files unchanged", async (t) => {
	const root = fixture(t), child = await createWorktree(root, "builder");
	t.after(() => fs.rmSync(path.dirname(child.worktreePath), { recursive: true, force: true }));
	commit(child.worktreePath, "child\n"); const childSha = git(child.worktreePath, "rev-parse", "HEAD");
	commit(root, "parent\n"); const parentSha = git(root, "rev-parse", "HEAD");
	const result = await mergeAndCleanup(child, "builder", "Conflicting file");
	assert.equal(result.merged, false); assert.equal(result.recovery?.headSha, childSha);
	assert.equal(git(root, "rev-parse", child.branchName), childSha);
	assert.equal(git(root, "rev-parse", "HEAD"), parentSha);
	assert.equal(git(root, "status", "--porcelain"), "");
	assert.equal(fs.readFileSync(path.join(root, "file"), "utf8"), "parent\n");
	await sweepOrphanedSubagentArtifacts(root);
	assert.equal(git(root, "rev-parse", child.branchName), childSha);
});

test("dirty parent index/files and existing stashes are never moved or overwritten", async (t) => {
	const root = fixture(t), child = await createWorktree(root, "builder");
	t.after(() => fs.rmSync(path.dirname(child.worktreePath), { recursive: true, force: true }));
	commit(child.worktreePath, "child\n");
	fs.writeFileSync(path.join(root, "file"), "stashed\n"); git(root, "stash", "push", "-m", "owned stash");
	fs.writeFileSync(path.join(root, "file"), "staged\n"); git(root, "add", "file");
	fs.writeFileSync(path.join(root, "file"), "unstaged\n");
	fs.writeFileSync(path.join(root, "untracked"), "keep");
	const before = [git(root, "status", "--porcelain"), git(root, "diff", "--cached"), git(root, "stash", "list")];
	const result = await mergeAndCleanup(child, "builder", "Dirty parent");
	assert.ok(result.recovery);
	assert.deepEqual([git(root, "status", "--porcelain"), git(root, "diff", "--cached"), git(root, "stash", "list")], before);
	assert.equal(fs.readFileSync(path.join(root, "file"), "utf8"), "unstaged\n");
	assert.equal(fs.readFileSync(path.join(root, "untracked"), "utf8"), "keep");
});

test("uncommitted child tails, ignored output and cancellation preserve recovery data", async (t) => {
	const root = fixture(t), child = await createWorktree(root, "builder");
	t.after(() => fs.rmSync(path.dirname(child.worktreePath), { recursive: true, force: true }));
	commit(child.worktreePath, "committed\n");
	fs.writeFileSync(path.join(child.worktreePath, "file"), "tail\n");
	assert.ok((await mergeAndCleanup(child, "builder", "Dirty child")).recovery);
	assert.equal(fs.readFileSync(path.join(child.worktreePath, "file"), "utf8"), "tail\n");
	git(child.worktreePath, "add", "file"); git(child.worktreePath, "commit", "-m", "fix: retain tail");
	fs.writeFileSync(path.join(child.worktreePath, ".gitignore"), "output\n"); git(child.worktreePath, "add", ".gitignore"); git(child.worktreePath, "commit", "-m", "chore: ignore output");
	fs.writeFileSync(path.join(child.worktreePath, "output"), "valuable output");
	assert.ok((await mergeAndCleanup(child, "builder", "Keep output")).recovery);
	const aborted = await preserveWorktree(child, "Parent aborted");
	assert.ok(aborted.recovery);
	assert.equal(fs.readFileSync(path.join(child.worktreePath, "output"), "utf8"), "valuable output");
});

test("ignored parent output cannot be overwritten by incoming tracked files", async (t) => {
	const root = fixture(t), child = await createWorktree(root, "builder");
	t.after(() => fs.rmSync(path.dirname(child.worktreePath), { recursive: true, force: true }));
	fs.appendFileSync(path.join(root, ".git", "info", "exclude"), "\noutput\n");
	fs.writeFileSync(path.join(root, "output"), "parent-only ignored bytes");
	fs.writeFileSync(path.join(child.worktreePath, "output"), "child tracked bytes");
	git(child.worktreePath, "add", "-f", "output"); git(child.worktreePath, "commit", "-m", "feat: add output");
	const parentSha = git(root, "rev-parse", "HEAD");
	const result = await mergeAndCleanup(child, "builder", "Protect output");
	assert.ok(result.recovery); assert.equal(result.merged, false);
	assert.equal(git(root, "rev-parse", "HEAD"), parentSha);
	assert.equal(fs.readFileSync(path.join(root, "output"), "utf8"), "parent-only ignored bytes");
	assert.equal(fs.readFileSync(path.join(child.worktreePath, "output"), "utf8"), "child tracked bytes");
});
