import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import type { ExtensionAPI, ExtensionContext, ExecResult } from "@earendil-works/pi-coding-agent";
import skillsUpdate from "./index.ts";
import { SkillsUpdater } from "./updater.ts";

const success: ExecResult = { stdout: "Already up to date", stderr: "", code: 0, killed: false, truncated: false };

test("global updates are shared across sessions, daily, and manually forceable", async (t) => {
	const root = await mkdtemp(path.join(os.tmpdir(), "pi-skills-update-"));
	t.after(() => rm(root, { recursive: true, force: true }));
	const skillsLock = path.join(root, "skills.json");
	await writeFile(skillsLock, JSON.stringify({ skills: { example: { source: "team/skills" } } }));
	let now = Date.now();
	let calls = 0;
	const options = {
		stateDir: path.join(root, "state"), skillsLock, now: () => now,
		exec: (async (command, args, options) => {
			// Updating global skills is the required external effect; project files must be excluded.
			assert.equal(command, "pnpm");
			assert.deepEqual(args, ["dlx", "skills", "update", "--global", "--yes"]);
			assert.equal(options?.cwd, path.join(root, "state"));
			assert.ok(options?.timeout);
			calls++;
			return success;
		}) as ExtensionAPI["exec"],
	};
	assert.equal((await new SkillsUpdater(options).update()).status, "complete");
	assert.equal((await new SkillsUpdater(options).update()).status, "skipped");
	assert.equal(calls, 1);
	assert.equal((await new SkillsUpdater(options).update(true)).status, "complete");
	assert.equal(calls, 2);
	now += 86_400_000;
	assert.equal((await new SkillsUpdater(options).update()).status, "complete");
	assert.equal(calls, 3);
});

test("simultaneous sessions never run two updaters", async (t) => {
	const root = await mkdtemp(path.join(os.tmpdir(), "pi-skills-update-"));
	t.after(() => rm(root, { recursive: true, force: true }));
	const skillsLock = path.join(root, "skills.json");
	await writeFile(skillsLock, JSON.stringify({ skills: { example: {} } }));
	const started = Promise.withResolvers<void>();
	const finish = Promise.withResolvers<ExecResult>();
	let calls = 0;
	const options = {
		stateDir: path.join(root, "state"), skillsLock,
		exec: (async () => { calls++; started.resolve(); return finish.promise; }) as ExtensionAPI["exec"],
	};
	const first = new SkillsUpdater(options);
	const running = first.update();
	try {
		await started.promise;
		assert.equal((await first.update(true)).status, "busy");
		assert.equal((await new SkillsUpdater(options).update(true)).status, "busy");
		assert.equal(calls, 1);
	} finally { finish.resolve(success); }
	assert.equal((await running).status, "complete");
});

test("failures are reported, logged, and throttled; a manual retry can recover", async (t) => {
	const root = await mkdtemp(path.join(os.tmpdir(), "pi-skills-update-"));
	t.after(() => rm(root, { recursive: true, force: true }));
	const skillsLock = path.join(root, "skills.json");
	await writeFile(skillsLock, JSON.stringify({ skills: { example: {} } }));
	let result = { ...success, stderr: "Network unavailable", code: 1 };
	let calls = 0;
	const options = {
		stateDir: path.join(root, "state"), skillsLock,
		exec: (async () => { calls++; return result; }) as ExtensionAPI["exec"],
	};
	assert.equal((await new SkillsUpdater(options).update()).status, "failed");
	assert.match(await readFile(path.join(root, "state", "last-update.log"), "utf8"), /Network unavailable/);
	assert.equal((await new SkillsUpdater(options).update()).status, "skipped");
	assert.equal(calls, 1);
	result = { ...success };
	assert.equal((await new SkillsUpdater(options).update(true)).status, "complete");
});

test("missing or empty tracking does not download or install anything", async (t) => {
	const root = await mkdtemp(path.join(os.tmpdir(), "pi-skills-update-"));
	t.after(() => rm(root, { recursive: true, force: true }));
	const skillsLock = path.join(root, "skills.json");
	const updater = new SkillsUpdater({
		stateDir: path.join(root, "state"), skillsLock,
		exec: async () => { assert.fail("No tracked skills should launch no updater"); },
	});
	assert.equal((await updater.update(true)).status, "skipped");
	await writeFile(skillsLock, JSON.stringify({ skills: {} }));
	assert.equal((await updater.update(true)).status, "skipped");
});

test("spawn errors and killed processes fail without blocking later manual updates", async (t) => {
	const root = await mkdtemp(path.join(os.tmpdir(), "pi-skills-update-"));
	t.after(() => rm(root, { recursive: true, force: true }));
	const skillsLock = path.join(root, "skills.json");
	await writeFile(skillsLock, JSON.stringify({ skills: { example: {} } }));
	let attempt = 0;
	const updater = new SkillsUpdater({
		stateDir: path.join(root, "state"), skillsLock,
		exec: async () => {
			if (attempt++ === 0) throw new Error("pnpm not found");
			if (attempt === 2) return { ...success, code: 143, killed: true };
			return success;
		},
	});
	assert.equal((await updater.update()).status, "failed");
	assert.equal((await updater.update(true)).status, "failed");
	assert.equal((await updater.update(true)).status, "complete");
});

test("cancelling an update stops its command and releases the shared lock", async (t) => {
	const root = await mkdtemp(path.join(os.tmpdir(), "pi-skills-update-"));
	t.after(() => rm(root, { recursive: true, force: true }));
	const skillsLock = path.join(root, "skills.json");
	await writeFile(skillsLock, JSON.stringify({ skills: { example: {} } }));
	const started = Promise.withResolvers<void>();
	const updater = new SkillsUpdater({
		stateDir: path.join(root, "state"), skillsLock,
		exec: (_command, _args, options) => new Promise((resolve) => {
			options?.signal?.addEventListener("abort", () => resolve({ ...success, code: 143, killed: true }), { once: true });
			started.resolve();
		}),
	});
	const running = updater.update();
	await started.promise;
	updater.cancel();
	assert.equal((await running).status, "failed");
	assert.equal((await new SkillsUpdater({ stateDir: path.join(root, "state"), skillsLock, exec: async () => success }).update(true)).status, "complete");
});

test("startup is background-only with UI; the manual command bypasses its daily limit", async (t) => {
	const root = await mkdtemp(path.join(os.tmpdir(), "pi-skills-update-"));
	t.after(() => rm(root, { recursive: true, force: true }));
	await mkdir(path.join(root, "skills"));
	await writeFile(path.join(root, "skills", ".skill-lock.json"), JSON.stringify({ skills: { example: {} } }));
	const events = new Map<string, (event: unknown, ctx: ExtensionContext) => unknown>();
	let command: { handler: (args: string, ctx: ExtensionContext) => Promise<void> } | undefined;
	const started = Promise.withResolvers<void>();
	const finish = Promise.withResolvers<ExecResult>();
	const notified = Promise.withResolvers<void>();
	let calls = 0;
	const previousStateHome = process.env.XDG_STATE_HOME;
	process.env.XDG_STATE_HOME = root;
	try {
		skillsUpdate({
			on: (name: string, handler: (event: unknown, ctx: ExtensionContext) => unknown) => { events.set(name, handler); },
			registerCommand: (name: string, options: typeof command) => { assert.equal(name, "skills-update"); command = options; },
			exec: async () => { calls++; started.resolve(); return finish.promise; },
		} as unknown as ExtensionAPI);
	} finally {
		if (previousStateHome === undefined) delete process.env.XDG_STATE_HOME;
		else process.env.XDG_STATE_HOME = previousStateHome;
	}
	const start = events.get("session_start");
	assert.ok(start);
	assert.ok(command);
	assert.equal(start({}, { hasUI: false } as ExtensionContext), undefined);
	assert.equal(calls, 0);
	const ctx = {
		hasUI: true,
		ui: { setStatus: () => {}, notify: (_text: string, level: string) => { assert.equal(level, "info"); notified.resolve(); } },
	} as unknown as ExtensionContext;
	// Returning immediately, even while exec is pending, is the startup requirement.
	assert.equal(start({}, ctx), undefined);
	await started.promise;
	finish.resolve(success);
	await notified.promise;
	assert.equal(calls, 1);
	await command.handler("", ctx);
	assert.equal(calls, 2);
});
