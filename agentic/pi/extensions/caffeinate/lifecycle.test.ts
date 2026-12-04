import assert from "node:assert/strict";
import { test } from "node:test";
import { EventEmitter } from "node:events";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { PowerLifecycle, registerPowerLifecycle } from "./lifecycle.ts";

function harness() {
	let engaged = false;
	const changes: string[] = [];
	const lifecycle = new PowerLifecycle<string>(
		() => { if (!engaged) changes.push("engage"); engaged = true; },
		() => { if (engaged) changes.push("release"); engaged = false; },
	);
	return { lifecycle, changes };
}

test("a loop holds power through waits and checks, then releases on completion", () => {
	const h = harness();
	h.lifecycle.loopChanged(true, "session");
	h.lifecycle.agentStarted("session");
	h.lifecycle.agentEnded("session");
	assert.deepEqual(h.changes, ["engage"]);
	h.lifecycle.loopChanged(false, "session");
	assert.deepEqual(h.changes, ["engage", "release"]);
});

test("a stopped loop keeps the hold until its current run finishes", () => {
	const h = harness();
	h.lifecycle.loopChanged(true, "session");
	h.lifecycle.agentStarted("session");
	h.lifecycle.loopChanged(false, "session");
	assert.deepEqual(h.changes, ["engage"]);
	h.lifecycle.agentEnded("session");
	assert.deepEqual(h.changes, ["engage", "release"]);
});

test("ordinary runs release at agent_end and stopping releases immediately", () => {
	const h = harness();
	h.lifecycle.agentStarted("session");
	h.lifecycle.agentEnded("session");
	assert.deepEqual(h.changes, ["engage", "release"]);
	h.lifecycle.agentStarted("session");
	h.lifecycle.stop("session");
	assert.deepEqual(h.changes, ["engage", "release", "engage", "release"]);
});


test("power stays held between native ending and settlement", async () => {
	const handlers = new Map<string, (event: unknown, ctx: ExtensionContext) => unknown>();
	const changes: string[] = [];
	registerPowerLifecycle({ events: new EventEmitter(), on: (name: string, handler: (event: unknown, ctx: ExtensionContext) => unknown) => handlers.set(name, handler) } as unknown as ExtensionAPI,
		new PowerLifecycle<ExtensionContext>(() => { changes.push("engage"); }, () => { changes.push("release"); }));
	const ctx = {} as ExtensionContext;
	await handlers.get("agent_start")!({}, ctx);
	await handlers.get("agent_end")?.({}, ctx);
	assert.deepEqual(changes, ["engage"]);
	await handlers.get("agent_settled")!({}, ctx);
	assert.deepEqual(changes, ["engage", "release"]);
	await handlers.get("session_shutdown")!({}, ctx);
});

test("background work holds power across model pauses and session changes until every owner completes", async () => {
	const events = new EventEmitter();
	const handlers = new Map<string, (event: unknown, ctx: ExtensionContext) => unknown>();
	const changes: string[] = [];
	let engaged = false;
	const lifecycle = new PowerLifecycle<ExtensionContext>(
		() => { if (!engaged) changes.push("engage"); engaged = true; },
		() => { if (engaged) changes.push("release"); engaged = false; },
	);
	registerPowerLifecycle({ events, on: (name: string, handler: (event: unknown, ctx: ExtensionContext) => unknown) => handlers.set(name, handler) } as unknown as ExtensionAPI, lifecycle);
	let ctx = { sessionManager: { getSessionId: () => "original" } } as ExtensionContext;
	const emit = async (name: string) => { await handlers.get(name)?.({}, ctx); };
	await emit("session_start");
	await emit("agent_start");
	events.emit("background:state", { owner: "bash", sessionId: "original", count: 1, totalCount: 1 });
	events.emit("background:state", { owner: "python", sessionId: "original", count: 1, totalCount: 1 });
	await emit("agent_settled");
	assert.deepEqual(changes, ["engage"], "the model pause must not release the power hold");
	ctx = { sessionManager: { getSessionId: () => "another" } } as ExtensionContext;
	await emit("session_start");
	events.emit("background:state", { owner: "bash", sessionId: "another", count: 0, totalCount: 1 });
	events.emit("background:state", { owner: "python", sessionId: "another", count: 0, totalCount: 1 });
	assert.deepEqual(changes, ["engage"], "switching sessions must not abandon running work");
	events.emit("background:state", { owner: "bash", sessionId: "another", count: 0, totalCount: 0 });
	assert.deepEqual(changes, ["engage"], "Python is still running");
	events.emit("background:delivery", { sessionId: "another" });
	events.emit("background:state", { owner: "python", sessionId: "another", count: 0, totalCount: 0 });
	assert.deepEqual(changes, ["engage"], "power remains held during native preparation before agent_start");
	await emit("agent_start");
	await emit("agent_settled");
	assert.deepEqual(changes, ["engage", "release"]);
	// A late listener can recover work already running before session startup.
	events.on("background:request-state", () => {
		events.emit("background:state", { owner: "bash", sessionId: "another", count: 1, totalCount: 1 });
	});
	await emit("session_start");
	assert.deepEqual(changes, ["engage", "release", "engage"]);
	await emit("session_shutdown");
	assert.deepEqual(changes, ["engage", "release", "engage", "release"]);
	events.emit("background:state", { owner: "python", sessionId: "another", count: 1, totalCount: 1 });
	assert.equal(changes.length, 4, "shutdown cannot re-engage while background managers clean up");
});
