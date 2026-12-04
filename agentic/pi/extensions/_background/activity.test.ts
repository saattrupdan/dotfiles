import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { test } from "node:test";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { observeBackground } from "./activity.ts";
import incognito from "../incognito/index.ts";
import sandbox from "../sandbox/index.ts";
import dailyDigest from "../daily-digest/index.ts";

test("background observation recovers owners and distinguishes conversation idle from process idle", () => {
	const events = new EventEmitter();
	const state = { owner: "bash", sessionId: "first", count: 1, totalCount: 1 };
	events.on("background:request-state", () => events.emit("background:state", state));
	const pending = observeBackground({ events } as unknown as ExtensionAPI);
	const ctx = { sessionManager: { getSessionId: () => "first" } } as ExtensionContext;
	assert.equal(pending(ctx), true);
	events.emit("background:state", { ...state, sessionId: "second", count: 0 });
	assert.equal(pending(ctx), false);
	assert.equal(pending(), true, "jobs in another conversation still block process handoffs");
	events.emit("background:state", { ...state, owner: "python" });
	events.emit("background:state", { ...state, count: 0, totalCount: 0 });
	assert.equal(pending(), true);
	events.emit("background:state", { ...state, owner: "python", count: 0, totalCount: 0 });
	assert.equal(pending(), false);
});


for (const name of ["incognito", "sandbox", "daily-digest"]) {
	test("background work blocks unsafe command admission: " + name, async () => {
		const events = new EventEmitter();
		let command: (args: string, ctx: unknown) => Promise<void>;
		let effects = 0;
		const notices: string[] = [];
		const pi = { events, on() {}, registerTool() {}, getThinkingLevel: () => "off",
			registerCommand: (_name: string, definition: { handler: typeof command }) => { command = definition.handler; },
			sendUserMessage: () => { effects++; },
		} as unknown as ExtensionAPI;
		if (name === "incognito") incognito(pi);
		else if (name === "sandbox") sandbox(pi, async () => { effects++; return { status: "restart" }; });
		else dailyDigest(pi);
		const ctx = { cwd: "/tmp", sessionManager: { getSessionId: () => "command", getSessionDir: () => "/tmp" }, isIdle: () => true,
			waitForIdle: async () => {}, newSession: async () => { effects++; return { cancelled: true }; }, shutdown: () => { effects++; },
			ui: { notify: (text: string) => notices.push(text) },
		};
		events.emit("background:state", { owner: "bash", sessionId: "command", count: 1, totalCount: 1 });
		await command!("", ctx);
		assert.equal(effects, 0);
		assert.match(notices.at(-1) ?? "", /background/i);
	});
}
