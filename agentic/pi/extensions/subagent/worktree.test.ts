import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import test from "node:test";
import { createWorktree, mergeAndCleanup, discardWorktree, sweepOrphanedSubagentArtifacts, withRepoMergeLock } from "./worktree.ts";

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

test("successful integration removes disposable ignored dependencies without following symlinks", async (t) => {
	const root = fixture(t), child = await createWorktree(root, "builder");
	t.after(() => fs.rmSync(path.dirname(child.worktreePath), { recursive: true, force: true }));
	fs.appendFileSync(path.join(root, ".git", "info", "exclude"), "\nnode_modules/\nlinked-output\n");
	fs.mkdirSync(path.join(child.worktreePath, "node_modules"));
	fs.writeFileSync(path.join(child.worktreePath, "node_modules", "cache"), "disposable");
	const outside = path.join(root, "outside");
	fs.writeFileSync(outside, "keep");
	git(root, "add", "outside"); git(root, "commit", "-m", "test: retain outside file");
	fs.symlinkSync(outside, path.join(child.worktreePath, "linked-output"));
	commit(child.worktreePath, "child\n");
	const result = await mergeAndCleanup(child, "builder", "Update with dependencies");
	assert.equal(result.merged, true, result.message);
	assert.equal(fs.existsSync(child.worktreePath), false);
	assert.equal(fs.readFileSync(outside, "utf8"), "keep");
});

test("merge conflicts discard child work and leave parent HEAD/files unchanged", async (t) => {
	const root = fixture(t), child = await createWorktree(root, "builder");
	t.after(() => fs.rmSync(path.dirname(child.worktreePath), { recursive: true, force: true }));
	commit(child.worktreePath, "child\n");
	commit(root, "parent\n"); const parentSha = git(root, "rev-parse", "HEAD");
	const result = await mergeAndCleanup(child, "builder", "Conflicting file");
	assert.equal(result.merged, false);
	assert.equal(fs.existsSync(child.worktreePath), false);
	assert.throws(() => git(root, "rev-parse", "--verify", child.branchName));
	assert.equal(git(root, "rev-parse", "HEAD"), parentSha);
	assert.equal(git(root, "status", "--porcelain"), "");
	assert.equal(fs.readFileSync(path.join(root, "file"), "utf8"), "parent\n");
	await sweepOrphanedSubagentArtifacts(root);
	assert.throws(() => git(root, "rev-parse", "--verify", child.branchName));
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
	assert.equal(result.merged, false);
	assert.equal(fs.existsSync(child.worktreePath), false);
	assert.deepEqual([git(root, "status", "--porcelain"), git(root, "diff", "--cached"), git(root, "stash", "list")], before);
	assert.equal(fs.readFileSync(path.join(root, "file"), "utf8"), "unstaged\n");
	assert.equal(fs.readFileSync(path.join(root, "untracked"), "utf8"), "keep");
});

test("uncommitted child work is discarded without integration", async (t) => {
	const root = fixture(t), child = await createWorktree(root, "builder");
	commit(child.worktreePath, "committed\n");
	fs.writeFileSync(path.join(child.worktreePath, "file"), "tail\n");
	const result = await mergeAndCleanup(child, "builder", "Dirty child");
	assert.equal(result.merged, false);
	assert.equal(fs.existsSync(child.worktreePath), false);
	assert.equal(fs.readFileSync(path.join(root, "file"), "utf8"), "base\n");
});

test("cancellation discards committed, untracked and ignored child work", async (t) => {
	const root = fixture(t), child = await createWorktree(root, "builder");
	commit(child.worktreePath, "committed\n");
	fs.appendFileSync(path.join(root, ".git", "info", "exclude"), "\noutput\n");
	fs.writeFileSync(path.join(child.worktreePath, "output"), "disposable output");
	fs.writeFileSync(path.join(child.worktreePath, "untracked"), "unfinished");
	await discardWorktree(child, "Parent aborted");
	assert.equal(fs.existsSync(path.dirname(child.worktreePath)), false);
	assert.throws(() => git(root, "rev-parse", "--verify", child.branchName));
	assert.equal(fs.readFileSync(path.join(root, "file"), "utf8"), "base\n");
});

test("parent SIGKILL removes its worktree and terminates the child process group", { timeout: 15000 }, async (t) => {
	const root = fixture(t);
	const requireBase = fileURLToPath(new URL("../_outliner/package.json", import.meta.url));
	const modulePath = fileURLToPath(new URL("./worktree.ts", import.meta.url));
	const driver = spawn(process.execPath, ["--input-type=module", "-e",
		"import {createRequire} from 'node:module'; import {spawn} from 'node:child_process';" +
		"const {createJiti}=createRequire(" + JSON.stringify(requireBase) + ")('jiti');" +
		"const {createWorktree,spawnWorktreeChild}=await createJiti(import.meta.url).import(" + JSON.stringify(modulePath) + ");" +
		"const handle=await createWorktree(" + JSON.stringify(root) + ", 'builder');" +
		"const child=spawnWorktreeChild(handle,{command:process.execPath,args:['-e',\"process.on('SIGTERM',()=>{});console.log('ready');setInterval(()=>{},1000)\"]},{});" +
		"child.stdout.once('data',()=>console.log(JSON.stringify({...handle,childPid:child.pid})));setInterval(()=>{},1000);"
	], { stdio: ["ignore", "pipe", "pipe"] });
	t.after(() => driver.kill("SIGKILL"));
	let buffer = "";
	const handle = await new Promise<{ worktreePath: string; branchName: string; childPid: number }>((resolve, reject) => {
		driver.stdout.on("data", (data) => { buffer += data; if (buffer.includes("\n")) resolve(JSON.parse(buffer.split("\n")[0])); });
		driver.once("error", reject);
		driver.stderr.on("data", (data) => reject(new Error(String(data))));
	});
	t.after(() => { try { process.kill(-handle.childPid, "SIGKILL"); } catch { return; } });
	fs.writeFileSync(path.join(handle.worktreePath, "unfinished"), "discard");
	const exited = once(driver, "exit"); driver.kill("SIGKILL"); await exited;
	const deadline = Date.now() + 10000;
	while (fs.existsSync(path.dirname(handle.worktreePath)) && Date.now() < deadline) await delay(50);
	assert.equal(fs.existsSync(path.dirname(handle.worktreePath)), false);
	assert.throws(() => git(root, "rev-parse", "--verify", handle.branchName));
	assert.throws(() => process.kill(-handle.childPid, 0), /ESRCH/);
	assert.equal(fs.readFileSync(path.join(root, "file"), "utf8"), "base\n");
});

test("parent exit before launch acknowledgement cannot start child work", { timeout: 15000 }, async (t) => {
	const root = fixture(t);
	const requireBase = fileURLToPath(new URL("../_outliner/package.json", import.meta.url));
	const modulePath = fileURLToPath(new URL("./worktree.ts", import.meta.url));
	const effect = path.join(root, "must-not-run");
	const driver = spawn(process.execPath, ["--input-type=module", "-e",
		"import {createRequire} from 'node:module'; const {createJiti}=createRequire(" + JSON.stringify(requireBase) + ")('jiti');" +
		"const {createWorktree,spawnWorktreeChild}=await createJiti(import.meta.url).import(" + JSON.stringify(modulePath) + ");" +
		"const handle=await createWorktree(" + JSON.stringify(root) + ",'builder');" +
		"const child=spawnWorktreeChild(handle,{command:process.execPath,args:['-e'," + JSON.stringify("require('node:fs').writeFileSync(" + JSON.stringify(effect) + ",'ran');setInterval(()=>{},1000);") + "]},{});" +
		"console.log(JSON.stringify({...handle,childPid:child.pid}));process.exit(0);"
	], { stdio: ["ignore", "pipe", "pipe"] });
	let buffer = "";
	const exited = once(driver, "exit");
	const handle = await new Promise<{ worktreePath: string; childPid: number }>((resolve, reject) => {
		driver.stdout.on("data", (data) => { buffer += data; if (buffer.includes("\n")) resolve(JSON.parse(buffer.split("\n")[0])); });
		driver.once("error", reject); driver.stderr.on("data", (data) => reject(new Error(String(data))));
	});
	await exited;
	const deadline = Date.now() + 10000;
	while (fs.existsSync(path.dirname(handle.worktreePath)) && Date.now() < deadline) await delay(50);
	assert.equal(fs.existsSync(path.dirname(handle.worktreePath)), false);
	assert.equal(fs.existsSync(effect), false);
	assert.throws(() => process.kill(-handle.childPid, 0), /ESRCH/);
});

test("orphan sweeps leave live owned and unmarked legacy worktrees alone", async (t) => {
	const root = fixture(t), child = await createWorktree(root, "builder");
	const directory = fs.mkdtempSync(path.join(os.tmpdir(), "pi-subagent-wt-"));
	const legacy = path.join(directory, "builder");
	t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
	git(root, "worktree", "add", "-b", "subagent/legacy", legacy);
	await sweepOrphanedSubagentArtifacts(root);
	assert.equal(fs.existsSync(child.worktreePath), true);
	assert.equal(fs.existsSync(legacy), true);
	await discardWorktree(child, "Test complete");
});

test("parent death during a blocked checkout hook cancels setup and cleans the worktree", { timeout: 15000 }, async (t) => {
	const root = fixture(t);
	const ready = path.join(root, "hook-ready");
	fs.writeFileSync(path.join(root, ".git", "hooks", "post-checkout"),
		"#!/bin/sh\ntrap '' TERM\nprintf '%s' \"$PWD\" > " + JSON.stringify(ready) + "\nwhile :; do sleep 1; done\n", { mode: 0o755 });
	const requireBase = fileURLToPath(new URL("../_outliner/package.json", import.meta.url));
	const modulePath = fileURLToPath(new URL("./worktree.ts", import.meta.url));
	const driver = spawn(process.execPath, ["--input-type=module", "-e",
		"import {createRequire} from 'node:module'; const {createJiti}=createRequire(" + JSON.stringify(requireBase) + ")('jiti');" +
		"const {createWorktree}=await createJiti(import.meta.url).import(" + JSON.stringify(modulePath) + ");await createWorktree(" + JSON.stringify(root) + ",'builder');"
	], { stdio: "ignore" });
	t.after(() => driver.kill("SIGKILL"));
	let deadline = Date.now() + 5000;
	while (!fs.existsSync(ready) && Date.now() < deadline) await delay(25);
	assert.equal(fs.existsSync(ready), true);
	const worktreePath = fs.readFileSync(ready, "utf8");
	const exited = once(driver, "exit"); driver.kill("SIGKILL"); await exited;
	deadline = Date.now() + 9000;
	while (fs.existsSync(path.dirname(worktreePath)) && Date.now() < deadline) await delay(50);
	assert.equal(fs.existsSync(path.dirname(worktreePath)), false);
	assert.equal(git(root, "for-each-ref", "--format=%(refname)", "refs/heads/subagent/"), "");
});

test("cancellation interrupts a blocked checkout hook before readiness", { timeout: 15000 }, async (t) => {
	const root = fixture(t), ready = path.join(root, "hook-ready");
	fs.writeFileSync(path.join(root, ".git", "hooks", "post-checkout"),
		"#!/bin/sh\ntrap '' TERM\nprintf '%s' \"$PWD\" > " + JSON.stringify(ready) + "\nwhile :; do sleep 1; done\n", { mode: 0o755 });
	const controller = new AbortController();
	const creating = createWorktree(root, "builder", controller.signal);
	const deadline = Date.now() + 5000;
	while (!fs.existsSync(ready) && Date.now() < deadline) await delay(25);
	assert.equal(fs.existsSync(ready), true);
	const worktreePath = fs.readFileSync(ready, "utf8");
	controller.abort();
	await assert.rejects(creating);
	assert.equal(fs.existsSync(path.dirname(worktreePath)), false);
	assert.equal(git(root, "for-each-ref", "--format=%(refname)", "refs/heads/subagent/"), "");
});

test("orphan sweep retries branch cleanup after worktree unregistration", { timeout: 15000 }, async (t) => {
	const root = fixture(t);
	const requireBase = fileURLToPath(new URL("../_outliner/package.json", import.meta.url));
	const modulePath = fileURLToPath(new URL("./worktree.ts", import.meta.url));
	const driver = spawn(process.execPath, ["--input-type=module", "-e",
		"import fs from 'node:fs'; import path from 'node:path'; import {createRequire} from 'node:module';" +
		"const {createJiti}=createRequire(" + JSON.stringify(requireBase) + ")('jiti');" +
		"const {createWorktree,discardWorktree}=await createJiti(import.meta.url).import(" + JSON.stringify(modulePath) + ");" +
		"const handle=await createWorktree(" + JSON.stringify(root) + ",'builder');" +
		"const lock=path.join(handle.parentRepoRoot,'.git','refs','heads',handle.branchName+'.lock');fs.writeFileSync(lock,'locked');" +
		"try{await discardWorktree(handle,'Failed attempt');throw new Error('Expected lock refusal');}catch(error){console.log(JSON.stringify({...handle,lock}));}"
	], { stdio: ["ignore", "pipe", "pipe"] });
	let buffer = "";
	const exited = once(driver, "exit");
	const handle = await new Promise<{ worktreePath: string; branchName: string; lock: string }>((resolve, reject) => {
		driver.stdout.on("data", (data) => { buffer += data; if (buffer.includes("\n")) resolve(JSON.parse(buffer.split("\n")[0])); });
		driver.once("error", reject); driver.stderr.on("data", (data) => reject(new Error(String(data))));
	});
	await exited;
	assert.equal(fs.existsSync(handle.worktreePath), false);
	assert.ok(git(root, "rev-parse", "--verify", handle.branchName));
	fs.unlinkSync(handle.lock);
	await sweepOrphanedSubagentArtifacts(root);
	assert.throws(() => git(root, "rev-parse", "--verify", handle.branchName));
	assert.equal(fs.existsSync(path.dirname(handle.worktreePath)), false);
	assert.deepEqual(fs.readdirSync(path.join(root, ".git", "pi-subagent-worktrees")), []);
});

test("cancellation while queued for publication never merges the child", async (t) => {
	const root = fixture(t), child = await createWorktree(root, "builder");
	commit(child.worktreePath, "child\n");
	let release!: () => void;
	const blocked = withRepoMergeLock(child.parentRepoRoot, () => new Promise<void>((resolve) => { release = resolve; }));
	await Promise.resolve();
	const controller = new AbortController();
	const result = mergeAndCleanup(child, "builder", "Cancelled integration", controller.signal);
	controller.abort(); release(); await blocked;
	assert.equal((await result).merged, false);
	assert.equal(fs.readFileSync(path.join(root, "file"), "utf8"), "base\n");
	assert.equal(fs.existsSync(child.worktreePath), false);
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
	assert.equal(fs.existsSync(child.worktreePath), false); assert.equal(result.merged, false);
	assert.equal(git(root, "rev-parse", "HEAD"), parentSha);
	assert.equal(fs.readFileSync(path.join(root, "output"), "utf8"), "parent-only ignored bytes");
});
