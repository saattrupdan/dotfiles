import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync, lstatSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { SettingsManager, type ExtensionAPI, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import thinkingDefault from "./index.ts";

type Level = ReturnType<ExtensionAPI["getThinkingLevel"]>;

function app(root: string, level: Level = "high", hasUI = true) {
	const handlers = new Map<string, (event: unknown, ctx: ExtensionContext) => unknown>();
	const inputs = new Set<(data: string) => unknown>();
	const notices: string[] = [];
	const ctx = { cwd: root, hasUI, ui: {
		onTerminalInput: (handler: (data: string) => unknown) => { inputs.add(handler); return () => inputs.delete(handler); },
		notify: (message: string) => notices.push(message),
	} } as unknown as ExtensionContext;
	thinkingDefault({
		on: (name: string, handler: (event: unknown, ctx: ExtensionContext) => unknown) => handlers.set(name, handler),
		getThinkingLevel: () => level,
	} as unknown as ExtensionAPI);
	const event = async (name: string) => { await handlers.get(name)?.({}, ctx); };
	return { event, inputs, notices, get level() { return level; },
		setLevel: (next: Level) => { level = next; },
		key: async (data: string, next = level) => {
			for (const handler of inputs) assert.equal(handler(data), undefined);
			// Pi handles the unconsumed key synchronously after terminal input listeners.
			level = next;
			await Promise.resolve();
		},
	};
}

async function fixture(run: (root: string, file: string) => Promise<void>) {
	const root = mkdtempSync(path.join(os.tmpdir(), "pi-thinking-default-"));
	const previous = process.env.PI_CODING_AGENT_DIR;
	process.env.PI_CODING_AGENT_DIR = root;
	const file = path.join(root, "settings.json");
	writeFileSync(file, JSON.stringify({ defaultThinkingLevel: "high", theme: "gruvbox" }));
	try { await run(root, file); } finally {
		if (previous === undefined) delete process.env.PI_CODING_AGENT_DIR;
		else process.env.PI_CODING_AGENT_DIR = previous;
		rmSync(root, { recursive: true, force: true });
	}
}

test("Shift+Tab persists the native selection for future sessions, preserving live sessions and symlinks", async () => {
	await fixture(async (root, file) => {
		const target = path.join(root, "source-settings.json");
		writeFileSync(target, readFileSync(file));
		rmSync(file); symlinkSync(target, file);
		const current = app(root), existing = app(root);
		await current.event("session_start");
		await existing.event("session_start");
		// Another process's unrelated update must survive the effort write.
		writeFileSync(target, JSON.stringify({ defaultThinkingLevel: "high", theme: "other", custom: true }));
		await current.key("\x1b[Z", "low");
		await current.event("session_shutdown");
		assert.deepEqual(JSON.parse(readFileSync(file, "utf8")), { defaultThinkingLevel: "low", theme: "other", custom: true });
		assert.equal(SettingsManager.create(root, root).getDefaultThinkingLevel(), "low");
		assert.equal(existing.level, "high");
		assert.ok(lstatSync(file).isSymbolicLink());
		assert.deepEqual(current.notices, []);
	});
});

test("restores, model changes, menu navigation and Ctrl+S do not save effort", async () => {
	await fixture(async (root, file) => {
		const initial = readFileSync(file, "utf8"), current = app(root, "low");
		await current.event("session_start");
		current.setLevel("medium");
		await current.key("\x13");
		await current.key("\x1b[Z");
		await current.event("session_shutdown");
		assert.equal(readFileSync(file, "utf8"), initial);
	});
});

test("session replacement does not duplicate listeners and headless agents never subscribe", async () => {
	await fixture(async (root) => {
		const current = app(root);
		await current.event("session_start");
		await current.event("session_start");
		assert.equal(current.inputs.size, 1);
		await current.event("session_shutdown");
		assert.equal(current.inputs.size, 0);
		const child = app(root, "low", false);
		await child.event("session_start");
		assert.equal(child.inputs.size, 0);
	});
});

test("failed persistence reports an error without corrupting settings or reverting effort", async () => {
	await fixture(async (root, file) => {
		const current = app(root);
		await current.event("session_start");
		rmSync(file); mkdirSync(file);
		await current.key("\x1b[Z", "low");
		await current.event("session_shutdown");
		assert.ok(lstatSync(file).isDirectory());
		assert.equal(current.level, "low");
		assert.equal(current.notices.length, 1);
	});
});
