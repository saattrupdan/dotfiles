import type { ChildProcess, SpawnOptions } from "node:child_process";
import type { WorktreeHandle } from "./worktree.ts";
export interface CleanupGuard {
	setChildPid(pid: number): Promise<void>;
	cleanup(): Promise<void>;
}
export function spawnGuardedChild(guard: CleanupGuard, invocation: { command: string; args: string[] }, options: SpawnOptions): ChildProcess;
export function startCleanupGuard(handle: WorktreeHandle, signal?: AbortSignal): Promise<CleanupGuard>;
export function discardOwnedWorktree(handle: WorktreeHandle): Promise<void>;
export function sweepDisposableWorktrees(repoRoot: string): Promise<void>;
