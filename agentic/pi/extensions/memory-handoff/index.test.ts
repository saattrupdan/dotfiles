import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { test } from "node:test";

import { SessionManager, type ToolDefinition } from "@earendil-works/pi-coding-agent";
import { isIncognito, setIncognito, syncIncognito } from "../_incognito_state/state.js";
import register from "./index.ts";
import { runLibrarian } from "./runner.ts";

test("main registers only two handoff tools; delegated children register none", () => {
	const previous = process.env.PI_SUBAGENT_CHILD;
	const tools: string[] = [];
	const pi = { registerTool: (definition: { name: string }) => tools.push(definition.name), on: () => {} };
	try {
		delete process.env.PI_SUBAGENT_CHILD;
		register(pi as never);
		assert.deepEqual(tools, ["store_memory", "recall_memory"]);
		process.env.PI_SUBAGENT_CHILD = "1";
		register(pi as never);
		assert.deepEqual(tools, ["store_memory", "recall_memory"]);
	} finally {
		if (previous === undefined) delete process.env.PI_SUBAGENT_CHILD;
		else process.env.PI_SUBAGENT_CHILD = previous;
	}
});

test("store_memory refuses direct execution in incognito without queuing private text", async () => {
	const home = fs.mkdtempSync(path.join(os.tmpdir(), "pi-incognito-memory-test-"));
	const previousHome = process.env.HOME;
	const tools = new Map<string, ToolDefinition>();
	register({ on: () => {}, registerTool: (tool: ToolDefinition) => tools.set(tool.name, tool) } as never);
	const queue = path.join(home, "memory", "requests");
	fs.mkdirSync(queue, { recursive: true });
	// Never launch a librarian, even when reproducing the missing guard.
	fs.writeFileSync(path.join(queue, "paused"), "");
	try {
		process.env.HOME = home;
		assert.equal(os.homedir(), home);
		const sessionManager = SessionManager.inMemory("/tmp");
		setIncognito(true);
		syncIncognito("new", sessionManager);
		assert.equal(isIncognito(sessionManager), true);
		const store = tools.get("store_memory")!;
		await assert.rejects(() => store.execute("private", { text: "private test fact" },
			undefined, undefined, { sessionManager } as never), /disabled in incognito mode/i);
		assert.deepEqual(fs.readdirSync(queue), ["paused"]);

		setIncognito(false);
		const saved = SessionManager.create("/tmp", path.join(home, "sessions"));
		const result = await store.execute("saved", { text: "saved test fact" },
			undefined, undefined, { sessionManager: saved } as never);
		assert.notEqual(result.isError, true);
		const pending = fs.readdirSync(path.join(queue, "pending"));
		assert.equal(pending.length, 1);
		assert.equal(JSON.parse(fs.readFileSync(path.join(queue, "pending", pending[0]), "utf8")).text, "saved test fact");
	} finally {
		setIncognito(false);
		if (previousHome === undefined) delete process.env.HOME;
		else process.env.HOME = previousHome;
		fs.rmSync(home, { recursive: true, force: true });
	}
});

test("memory handoffs collapse to truthful one-line success and live ellipsis labels", () => {
	type Renderer = (result: unknown, options: unknown, theme: unknown, context: unknown) => { render(width: number): string[] };
	const tools = new Map<string, { renderResult: Renderer }>();
	register({ on: () => {}, registerTool: (tool: { name: string; renderResult: Renderer }) => tools.set(tool.name, tool) } as never);
	const theme = { fg: (_colour: string, value: string) => value, bold: (value: string) => value };
	const output = (name: string, result: string, options: object, isError = false) =>
		tools.get(name)!.renderResult({ content: [{ type: "text", text: result }] }, options, theme, { isError }).render(100).join("\n").trimEnd();
	assert.equal(output("store_memory", "Queued memory request 123", { expanded: false, isPartial: false }), "✓ Queued a memory");
	assert.equal(output("recall_memory", "A cited answer", { expanded: false, isPartial: false }), "✓ Recalled a memory");
	assert.equal(output("store_memory", "", { expanded: false, isPartial: true }), "… Storing to memory");
	assert.equal(output("recall_memory", "", { expanded: false, isPartial: true }), "… Recalling from memory");
	assert.equal(output("store_memory", "Queued memory request 123", { expanded: true, isPartial: false }), "Queued memory request 123");
	assert.equal(output("recall_memory", "Librarian timed out", { expanded: false, isPartial: false }, true), "Librarian timed out");
});

test("expanded memory calls show the original text", () => {
	type Renderer = (args: { text: string }, theme: unknown, context: unknown) => { render(width: number): string[] };
	const tools = new Map<string, { renderCall: Renderer }>();
	register({ on: () => {}, registerTool: (tool: { name: string; renderCall: Renderer }) => tools.set(tool.name, tool) } as never);
	const theme = { fg: (_colour: string, value: string) => value, bold: (value: string) => value };
	for (const name of ["store_memory", "recall_memory"]) {
		const text = "Original memory text with 'quotes'\nand a second line.";
		const output = (expanded: boolean) => tools.get(name)!.renderCall(
			{ text }, theme, { expanded },
		).render(100).map((line) => line.trimEnd()).join("\n");
		assert.equal(output(false), name);
		assert.equal(output(true), `${name}\n${text}`);
	}
});

test("handoff passes memory privately via a temporary file and restricts recall", async () => {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-handoff-test-"));
	const bin = path.join(dir, "bin");
	fs.mkdirSync(bin);
	const cli = path.join(bin, "pi");
	fs.writeFileSync(cli, `#!/usr/bin/env node
const fs = require("node:fs");
const args = process.argv.slice(2);
const file = args.at(-1).slice(1);
process.stdout.write(JSON.stringify({args, file, text:fs.readFileSync(file,"utf8"), mode:fs.statSync(file).mode & 0o777, recall:process.env.PI_MEMORY_RECALL_ONLY}));
`, { mode: 0o700 });
	try {
		const sensitive = "a remembered fact with spaces and 'quotes'";
		const stored = JSON.parse(await runLibrarian("store", sensitive, undefined, dir));
		assert.equal(stored.text, sensitive);
		assert.equal(stored.recall, undefined);
		assert.equal(stored.mode, 0o600);
		assert.ok(stored.args.includes("librarian") && stored.args.includes("-p") && stored.args.includes("--no-session"));
		assert.ok(!stored.args.some((arg: string) => arg.includes(sensitive)));
		assert.ok(!fs.existsSync(stored.file));
		const recalled = JSON.parse(await runLibrarian("recall", "What is stored?", undefined, dir));
		assert.equal(recalled.recall, "1");
		assert.match(recalled.args.join(" "), /Never change memory/);
		assert.ok(!fs.existsSync(recalled.file));
	} finally { fs.rmSync(dir, { recursive: true, force: true }); }
});
