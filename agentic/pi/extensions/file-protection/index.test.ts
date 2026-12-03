import assert from "node:assert/strict";
import test from "node:test";
import { SessionManager, type ExtensionAPI } from "@earendil-works/pi-coding-agent";
import registerProtection from "./index.ts";
import registerBash from "../bash-output/index.ts";

test("destructive input is blocked before execution in UI and headless modes, never rewritten", async () => {
	const hooks = new Map<string, (event: unknown, ctx: unknown) => Promise<unknown>>();
	const commands: string[] = [];
	registerProtection({ on: (name: string, handler: never) => { hooks.set(name, handler); }, registerCommand() {} } as unknown as ExtensionAPI, {
		checkSafety: async (command) => { commands.push(command); return { safe: false, reason: "Blocked fixture" }; },
	});
	for (const hasUI of [false, true]) {
		const input = { command: "rm -rf /fixture; $(touch not-executed)" };
		const result = await hooks.get("tool_call")!({ toolName: "bash", input }, { hasUI });
		assert.deepEqual(result, { block: true, reason: "Blocked fixture" });
		assert.equal(input.command, commands.at(-1));
	}
	assert.equal(await hooks.get("tool_call")!({ toolName: "read", input: { path: "file" } }, { hasUI: false }), undefined);
	assert.equal(commands.length, 2);
});

test("bash rejects literal NULs before execution and retains its native structured result", async () => {
	let tool!: Parameters<ExtensionAPI["registerTool"]>[0];
	registerBash({ registerMessageRenderer() {}, registerTool: (value: typeof tool) => { tool = value; } } as never);
	const invalid = await tool.execute("nul", { command: "printf invalid\0" }, undefined, undefined, { cwd: process.cwd(), sessionManager: SessionManager.inMemory(process.cwd()) } as never);
	assert.equal(invalid.isError, true); assert.match(JSON.stringify(invalid.content), /literal NUL/);
	const result = await tool.execute("object", { command: "printf safe" }, undefined, undefined, { cwd: process.cwd(), sessionManager: SessionManager.inMemory(process.cwd()) } as never);
	assert.equal(result.isError, undefined);
	assert.deepEqual((result as { structuredContent?: { output: string; exit_code: number } }).structuredContent?.output, "safe");
	assert.equal((result as { structuredContent?: { exit_code: number } }).structuredContent?.exit_code, 0);
});
