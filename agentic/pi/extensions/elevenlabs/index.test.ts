import assert from "node:assert/strict";
import test from "node:test";
import type { ExtensionAPI, ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import elevenlabs from "./index.ts";

test("/elevenlabs opts in and out without changing other MCP registrations", async () => {
	let run: Parameters<ExtensionAPI["registerCommand"]>[1]["handler"] | undefined;
	const servers = new Map<string, Parameters<ExtensionAPI["registerMcpServer"]>[1]>([
		["unrelated", { command: "fixture" }],
	]);
	elevenlabs({
		registerCommand(name, command) {
			if (name === "elevenlabs") run = command.handler;
		},
		registerMcpServer(name, config) { servers.set(name, config); },
		unregisterMcpServer(name) { servers.delete(name); },
		getCommands: () => [{ name: "mcp", source: "extension" }],
		on: () => {},
	} as ExtensionAPI);
	assert.ok(run, "the /elevenlabs command is available");
	const ctx = { ui: { notify: () => {} } } as unknown as ExtensionCommandContext;
	assert.deepEqual([...servers.keys()], ["unrelated"]);
	await run("", ctx);
	assert.deepEqual([...servers.keys()], ["unrelated", "elevenlabs"]);
	assert.equal(servers.get("elevenlabs")?.exposure, "codemode");
	await run("", ctx);
	assert.deepEqual([...servers.keys()], ["unrelated"]);
});
