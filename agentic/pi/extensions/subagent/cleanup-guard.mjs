import { spawn, execFile } from "node:child_process";
import process from "node:process";
import console from "node:console";
import { promises as fs } from "node:fs";
import { Socket } from "node:net";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { setTimeout as delay } from "node:timers/promises";

const exec = promisify(execFile);
const git = async (cwd, args) => (await exec("git", args, { cwd, encoding: "utf8" })).stdout.trim();
const commonDir = (root) => git(root, ["rev-parse", "--path-format=absolute", "--git-common-dir"]);
const markerPath = (common, handle) => path.join(common, "pi-subagent-worktrees", path.basename(path.dirname(handle.worktreePath)) + ".json");
const alive = (pid) => {
	try { process.kill(pid, 0); return true; }
	catch (error) { return error.code !== "ESRCH"; }
};
async function terminateGroup(pid) {
	const signal = (name) => { try { process.kill(-pid, name); } catch (error) { if (error.code !== "ESRCH") throw error; } };
	signal("SIGTERM");
	const deadline = Date.now() + 5000;
	while (alive(-pid) && Date.now() < deadline) await delay(50);
	if (alive(-pid)) signal("SIGKILL");
}

export async function discardOwnedWorktree(handle) {
	const directory = path.dirname(handle.worktreePath);
	if (!/^pi-subagent-wt-[\w-]+$/.test(path.basename(directory)) ||
		!/^subagent\/[\w.-]+$/.test(handle.branchName)) throw new Error("Invalid disposable worktree identity.");
	const stat = await fs.lstat(directory).catch((error) => { if (error.code !== "ENOENT") throw error; });
	if (stat && (!stat.isDirectory() || stat.isSymbolicLink())) throw new Error("Worktree owner directory was replaced.");
	const records = (await git(handle.parentRepoRoot, ["worktree", "list", "--porcelain"])).split("\n\n");
	const record = records.find((entry) => entry.split("\n").includes("worktree " + handle.worktreePath));
	if (record) {
		if (!record.split("\n").includes("branch refs/heads/" + handle.branchName)) throw new Error("Disposable worktree branch changed; refusing cleanup.");
		await git(handle.parentRepoRoot, ["worktree", "remove", "--force", handle.worktreePath]);
	} else if (await fs.lstat(handle.worktreePath).catch((error) => { if (error.code !== "ENOENT") throw error; })) {
		throw new Error("Unregistered worktree directory; refusing cleanup.");
	}
	const branch = await git(handle.parentRepoRoot, ["show-ref", "--verify", "refs/heads/" + handle.branchName]).catch((error) => {
		if (error.code !== 1 && error.code !== 128) throw error;
		return "";
	});
	if (branch) await git(handle.parentRepoRoot, ["branch", "-D", handle.branchName]);
	await fs.rmdir(directory).catch((error) => { if (error.code !== "ENOENT") throw error; });
	await fs.unlink(markerPath(await commonDir(handle.parentRepoRoot), handle)).catch((error) => { if (error.code !== "ENOENT") throw error; });
}

export async function sweepDisposableWorktrees(repoRoot) {
	const common = await commonDir(repoRoot);
	const markers = await fs.readdir(path.join(common, "pi-subagent-worktrees")).catch((error) => {
		if (error.code !== "ENOENT") throw error;
		return [];
	});
	for (const name of markers) {
		if (!/^pi-subagent-wt-[\w-]+\.json$/.test(name)) continue;
		let owner;
		try { owner = JSON.parse(await fs.readFile(path.join(common, "pi-subagent-worktrees", name), "utf8")); }
		catch { continue; }
		if (owner.version !== 1 || typeof owner.worktreePath !== "string" || owner.commonGitDir !== common ||
			path.basename(markerPath(common, owner)) !== name ||
			!Number.isSafeInteger(owner.ownerPid) || owner.ownerPid <= 0 || alive(owner.ownerPid) ||
			!Number.isSafeInteger(owner.guardPid) || owner.guardPid <= 0 || alive(owner.guardPid)) continue;
		await discardOwnedWorktree({ ...owner, parentRepoRoot: repoRoot });
	}
	await git(repoRoot, ["worktree", "prune"]);
}

export async function startCleanupGuard(handle, signal) {
	const guard = spawn(process.execPath, [fileURLToPath(import.meta.url), JSON.stringify(handle)], {
		detached: true, stdio: ["pipe", "pipe", "pipe"],
	});
	let errors = "", buffer = "";
	const waiters = new Map();
	guard.stderr.on("data", (data) => { errors = (errors + data).slice(-8000); });
	guard.stdin.on("error", () => {});
	const finished = new Promise((resolve, reject) => {
		guard.once("error", reject);
		guard.once("close", (code) => code === 0 ? resolve() : reject(new Error(errors || "Worktree cleanup guardian exited: " + code)));
	});
	finished.catch(() => {});
	const waitFor = (line) => new Promise((resolve, reject) => {
		waiters.set(line, resolve);
		finished.then(() => reject(new Error("Worktree guardian exited before acknowledgement.")), reject).finally(() => waiters.delete(line));
	});
	const ready = waitFor("ready");
	guard.stdout.on("data", (data) => {
		buffer += data;
		let end;
		while ((end = buffer.indexOf("\n")) !== -1) {
			const line = buffer.slice(0, end); buffer = buffer.slice(end + 1);
			waiters.get(line)?.(); waiters.delete(line);
		}
	});
	const abortSetup = () => guard.stdin.end();
	signal?.addEventListener("abort", abortSetup, { once: true });
	if (signal?.aborted) abortSetup();
	try { await ready; }
	finally { signal?.removeEventListener("abort", abortSetup); }
	return {
		async setChildPid(pid) {
			const acknowledged = waitFor(String(pid));
			guard.stdin.write(JSON.stringify({ childPid: pid }) + "\n");
			await acknowledged;
		},
		async cleanup() { guard.stdin.end(); await finished; },
	};
}

export function spawnGuardedChild(guard, invocation, options) {
	const proc = spawn(process.execPath, [fileURLToPath(import.meta.url), "--child", JSON.stringify(invocation)], {
		...options, detached: true, stdio: ["ignore", "pipe", "pipe", "pipe", "pipe"],
	});
	const gate = proc.stdio[4];
	gate.on("error", () => {});
	if (proc.pid) guard.setChildPid(proc.pid).then(() => gate.end("launch\n"), (error) => {
		gate.destroy(); proc.emit("error", error);
	});
	return proc;
}

async function runChild(invocation) {
	const gate = new Socket({ fd: 4, readable: true, writable: false });
	let token = "";
	for await (const chunk of gate) token += chunk;
	if (token !== "launch\n") return;
	const child = spawn(invocation.command, invocation.args, { stdio: [0, 1, 2, 3] });
	await new Promise((resolve, reject) => {
		child.once("error", reject);
		child.once("exit", (code) => { process.exitCode = code ?? 1; resolve(); });
	});
}

async function runGuard(handle) {
	process.stdout.on("error", () => {});
	let childPid, setup, setupStopped;
	let buffer = "", parentClosed = false;
	process.stdin.setEncoding("utf8");
	process.stdin.on("data", (chunk) => {
		buffer += chunk;
		let end;
		while ((end = buffer.indexOf("\n")) !== -1) {
			const message = JSON.parse(buffer.slice(0, end)); buffer = buffer.slice(end + 1);
			if (Number.isSafeInteger(message.childPid) && message.childPid > 0) {
				childPid = message.childPid;
				process.stdout.write(String(childPid) + "\n");
			}
		}
	});
	const closed = new Promise((resolve) => process.stdin.once("end", () => {
		parentClosed = true;
		if (setup?.pid) setupStopped = terminateGroup(setup.pid);
		resolve();
	}));
	const commonGitDir = await commonDir(handle.parentRepoRoot);
	const marker = markerPath(commonGitDir, handle);
	await fs.mkdir(path.dirname(marker), { recursive: true });
	await fs.writeFile(marker, JSON.stringify({
		...handle, version: 1, commonGitDir, ownerPid: process.ppid, guardPid: process.pid,
	}), { mode: 0o600 });
	try {
		if (!parentClosed) {
			setup = spawn("git", ["worktree", "add", "-b", handle.branchName, handle.worktreePath, handle.baseSha], {
				cwd: handle.parentRepoRoot, detached: true, stdio: ["ignore", "ignore", "pipe"],
			});
			let errors = "";
			setup.stderr.on("data", (data) => { errors = (errors + data).slice(-8000); });
			await new Promise((resolve, reject) => {
				setup.once("error", reject);
				setup.once("close", (code) => code === 0 ? resolve() : reject(new Error(errors || "Worktree setup failed.")));
			});
			setup = undefined;
		}
		if (!parentClosed) process.stdout.write("ready\n");
		await closed;
	} finally {
		await setupStopped;
		if (childPid) await terminateGroup(childPid);
		await discardOwnedWorktree(handle);
	}
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
	try {
		if (process.argv[2] === "--child") await runChild(JSON.parse(process.argv[3]));
		else await runGuard(JSON.parse(process.argv[2]));
	} catch (error) { console.error(error.message); process.stdin.destroy(); process.exitCode = 1; }
}
