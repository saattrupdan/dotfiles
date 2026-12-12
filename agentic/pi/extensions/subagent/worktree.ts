import { spawn, type SpawnOptions, type ChildProcess } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { acquirePublishLock, findCommonGitDir } from "../git-worktree-isolation/git.ts";
import { startCleanupGuard, spawnGuardedChild, discardOwnedWorktree, sweepDisposableWorktrees, type CleanupGuard } from "./cleanup-guard.mjs";
import { formatSubagentMergeCommitMessage } from "./session-label.ts";

export interface WorktreeHandle {
	parentRepoRoot: string;
	worktreePath: string;
	branchName: string;
	baseSha: string;
}
export interface WorktreeCleanupResult {
	merged: boolean;
	skipped: boolean;
	message: string;
	recovery?: { worktreePath: string; branchName: string; headSha: string };
}
interface ExecResult { code: number; stdout: string; stderr: string }
function execGit(cwd: string, args: string[]): Promise<ExecResult> {
	return new Promise((resolve) => {
		const proc = spawn("git", args, { cwd, stdio: ["ignore", "pipe", "pipe"] });
		let stdout = "", stderr = "";
		proc.stdout.on("data", (d) => { stdout += d.toString(); });
		proc.stderr.on("data", (d) => { stderr += d.toString(); });
		proc.on("close", (code) => resolve({ code: code ?? 1, stdout, stderr }));
		proc.on("error", (error) => resolve({ code: 1, stdout, stderr: stderr + error.message }));
	});
}
async function git(cwd: string, args: string[]): Promise<string> {
	const result = await execGit(cwd, args);
	if (result.code !== 0) throw new Error("git " + args.join(" ") + " failed: " + (result.stderr.trim() || result.stdout.trim()));
	return result.stdout.trim();
}

// Keep the local queue as well as the shared cross-process publication lock.
const repoLocks = new Map<string, Promise<unknown>>();
export function withRepoMergeLock<T>(repoRoot: string, fn: () => Promise<T>): Promise<T> {
	const next = (repoLocks.get(repoRoot) ?? Promise.resolve()).then(fn, fn);
	repoLocks.set(repoRoot, next.catch(() => {}));
	return next;
}
export async function findRepoRoot(cwd: string): Promise<string | null> {
	const result = await execGit(cwd, ["rev-parse", "--show-toplevel"]);
	return result.code === 0 ? result.stdout.trim() || null : null;
}

export async function sweepOrphanedSubagentArtifacts(repoRoot: string): Promise<void> {
	await sweepDisposableWorktrees(repoRoot);
}
export async function createWorktree(parentCwd: string, agentName: string, signal?: AbortSignal): Promise<WorktreeHandle> {
	const parentRepoRoot = await findRepoRoot(parentCwd);
	if (!parentRepoRoot) throw new Error("worktree: true requires a Git repository.");
	const baseSha = await git(parentRepoRoot, ["rev-parse", "HEAD"]);
	const safeAgent = agentName.replace(/[^\w.-]+/g, "_");
	const branchName = "subagent/" + safeAgent + "-" + Date.now().toString(36) + "-" + Math.random().toString(36).slice(2, 8);
	const directory = await fs.promises.mkdtemp(path.join(os.tmpdir(), "pi-subagent-wt-"));
	const handle = { parentRepoRoot, worktreePath: await fs.promises.realpath(directory).then((root) => path.join(root, safeAgent)), branchName, baseSha };
	try { guards.set(handle, await startCleanupGuard(handle, signal)); }
	catch (error) { await fs.promises.rmdir(directory).catch(() => {}); throw error; }
	return handle;
}

const guards = new WeakMap<WorktreeHandle, CleanupGuard>();
export function spawnWorktreeChild(handle: WorktreeHandle, invocation: { command: string; args: string[] }, options: SpawnOptions): ChildProcess {
	const guard = guards.get(handle);
	if (!guard) throw new Error("Worktree has no live cleanup guardian.");
	return spawnGuardedChild(guard, invocation, options);
}
export async function discardWorktree(handle: WorktreeHandle, reason: string): Promise<WorktreeCleanupResult> {
	const guard = guards.get(handle);
	if (guard) await guard.cleanup();
	else await discardOwnedWorktree(handle);
	return { merged: false, skipped: false, message: reason + " Discarded disposable worktree " + handle.branchName + "." };
}

export async function mergeAndCleanup(handle: WorktreeHandle, agentName: string, taskName: string, signal?: AbortSignal): Promise<WorktreeCleanupResult> {
	return withRepoMergeLock(handle.parentRepoRoot, async () => {
		let release: (() => Promise<void>) | undefined;
		try {
			if (signal?.aborted) return discardWorktree(handle, "Integration cancelled.");
			const common = await findCommonGitDir(handle.parentRepoRoot);
			if (!common) throw new Error("Cannot resolve shared Git directory.");
			release = await acquirePublishLock(common);
			if (signal?.aborted) return discardWorktree(handle, "Integration cancelled.");
			for (const state of ["MERGE_HEAD", "CHERRY_PICK_HEAD", "REVERT_HEAD"]) {
				if ((await execGit(handle.parentRepoRoot, ["rev-parse", "--verify", state])).code === 0)
					return discardWorktree(handle, "Parent has an active Git operation: " + state);
			}
			const childStatus = await git(handle.worktreePath, ["status", "--porcelain", "--untracked-files=all"]);
			if (childStatus) return discardWorktree(handle, "Child has uncommitted work; integration refused.");
			const parentStatus = await git(handle.parentRepoRoot, ["status", "--porcelain", "--untracked-files=all"]);
			if (parentStatus) return discardWorktree(handle, "Parent checkout has local changes; integration was not started: " + parentStatus);
			const head = await git(handle.worktreePath, ["rev-parse", "HEAD"]);
			if (await git(handle.parentRepoRoot, ["rev-parse", handle.branchName]) !== head)
				return discardWorktree(handle, "Child branch moved independently of its worktree.");
			const empty = head === handle.baseSha;
			if (!empty) {
				// Git's ort strategy can overwrite ignored files even with --no-overwrite-ignore.
				// Compare NUL-delimited paths, including ancestor file/directory collisions.
				const incoming = (await git(handle.parentRepoRoot, ["diff", "--name-only", "-z", "HEAD", head])).split("\0").filter(Boolean);
				const ignored = (await git(handle.parentRepoRoot, ["ls-files", "--others", "--ignored", "--exclude-standard", "-z"])).split("\0").filter(Boolean);
				const ignoreCase = (await execGit(handle.parentRepoRoot, ["config", "--get", "core.ignorecase"])).stdout.trim() === "true";
				const normalized = (name: string) => ignoreCase ? name.toLowerCase() : name;
				const collisions = ignored.filter((name) => incoming.some((other) => {
					const a = normalized(name), b = normalized(other);
					return a === b || a.startsWith(b + "/") || b.startsWith(a + "/");
				}));
				if (collisions.length) return discardWorktree(handle, "Incoming changes overlap ignored parent paths: " + collisions.slice(0, 20).join(", "));
				if (signal?.aborted) return discardWorktree(handle, "Integration cancelled.");
				const result = await execGit(handle.parentRepoRoot, ["merge", "--no-ff", "--no-overwrite-ignore", "-m", formatSubagentMergeCommitMessage(agentName, taskName), handle.branchName]);
				if (result.code !== 0) {
					// Only abort the merge we just started, never a pre-existing parent operation.
					await execGit(handle.parentRepoRoot, ["merge", "--abort"]);
					return discardWorktree(handle, "Failed to merge " + handle.branchName + ": " + (result.stderr.trim() || result.stdout.trim()));
				}
			}
			await discardWorktree(handle, "Integration complete.");
			return { merged: !empty, skipped: empty, message: empty ? "No child changes; cleaned up empty attempt." : "Integrated and cleaned up " + handle.branchName + "." };
		} catch (error) {
			return discardWorktree(handle, "Integration/cleanup failed: " + (error instanceof Error ? error.message : String(error)));
		} finally { await release?.(); }
	});
}
