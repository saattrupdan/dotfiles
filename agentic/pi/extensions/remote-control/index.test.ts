import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import test, { type TestContext } from "node:test";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import extension from "./index.ts";
import { markGuard } from "../_remote_bridge/guards.ts";

async function fixture(t: TestContext) {
	const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-receipt-"));
	const previous = process.env.PI_REMOTE_DATA_DIR;
	process.env.PI_REMOTE_DATA_DIR = root;
	const state = globalThis as typeof globalThis & { __piRemoteInstance?: string };
	const previousInstance = state.__piRemoteInstance;
	delete state.__piRemoteInstance;
	const file = path.join(root, "session.jsonl");
	const foreign = randomUUID();
	const entries = [{ type: "message", message: { role: "user", content: [{ type: "text", text: '<!-- pi-remote-command:' + foreign + ' -->\nOld message' }] } }];
	fs.writeFileSync(file, JSON.stringify(entries[0]) + "\n");
	const listeners = new Map<string, (event: never, ctx: ExtensionContext) => unknown>();
	const received: Record<string, unknown>[] = [];
	const waiters: (() => void)[] = [];
	let socket: net.Socket;
	let scans = 0;
	const injected: unknown[] = [];
	let authenticate = async () => ({ ok: true });
	const ctx = {
		cwd: root, isIdle: () => true, hasPendingMessages: () => false,
		model: { provider: "fixture", id: "fixture" },
		modelRegistry: { getAvailable: () => [], getApiKeyAndHeaders: () => authenticate() },
		sessionManager: { getSessionFile: () => file, getSessionId: () => "native-session", getEntries: () => { scans++; return entries; }, buildSessionProjection: () => ({ messages: [] }) },
		ui: { setStatus() {} },
	} as unknown as ExtensionContext;
	const server = net.createServer(next => {
		socket = next;
		next.setEncoding("utf8");
		let buffer = "";
		next.on("data", chunk => {
			buffer += chunk;
			let end: number;
			while ((end = buffer.indexOf("\n")) >= 0) {
				const value = JSON.parse(buffer.slice(0, end)); buffer = buffer.slice(end + 1);
				received.push(value);
				if (value.type === "register") next.write(JSON.stringify({ type: "registered", epoch: 1 }) + "\n");
				for (const waiter of waiters.splice(0)) waiter();
			}
		});
		next.write(JSON.stringify({ type: "ready" }) + "\n");
	});
	await new Promise<void>(resolve => server.listen(path.join(root, "broker.sock"), resolve));
	fs.writeFileSync(path.join(root, "ipc.key"), "fixture-key");
	const events = new EventEmitter();
	const install = () => {
	for (const guard of ["file-protection", "caffeinate", "question", "conversation-name", "incognito"]) markGuard(guard);
	extension({
		events,
		registerCommand() {},
		on: (name: string, handler: typeof listeners extends Map<string, infer H> ? H : never) => listeners.set(name, handler),
		getCommands: () => [], getSessionName: () => "fixture", getThinkingLevel: () => "off",
		sendUserMessage: (content: unknown) => { injected.push(content); for (const waiter of waiters.splice(0)) waiter(); },
	} as unknown as ExtensionAPI);
	};
	install();
	const emit = async (name: string, value: unknown = {}) => listeners.get(name)?.(value as never, ctx);
	const waitFor = async (predicate: () => boolean) => {
		while (!predicate()) await new Promise<void>((resolve, reject) => {
			const timeout = setTimeout(() => reject(new Error("IPC fixture deadline")), 3000);
			waiters.push(() => { clearTimeout(timeout); resolve(); });
		});
	};
	t.after(async () => {
		await emit("session_shutdown");
		socket?.destroy();
		await new Promise<void>(resolve => server.close(() => resolve()));
		if (previous === undefined) delete process.env.PI_REMOTE_DATA_DIR; else process.env.PI_REMOTE_DATA_DIR = previous;
		if (previousInstance === undefined) delete state.__piRemoteInstance; else state.__piRemoteInstance = previousInstance;
		fs.rmSync(root, { recursive: true, force: true });
	});
	await emit("session_start");
	await waitFor(() => received.some(value => value.kind === "snapshot"));
	return { root, file, foreign, entries, events, received, injected, emit, waitFor, get scans() { return scans; },
		setAuth: (next: typeof authenticate) => { authenticate = next; },
		async reload() {
			await emit("session_shutdown");
			const snapshots = received.filter(value => value.kind === "snapshot").length;
			listeners.clear(); install();
			await emit("session_start");
			await waitFor(() => received.filter(value => value.kind === "snapshot").length > snapshots);
		},
		command(id: string) {
			socket.write(JSON.stringify({ type: "command", envelope: { version: 1, commandId: id, sessionId: "native-session", epoch: 1, command: { action: "message", text: "New input" } } }) + "\n");
		},
	};
}

test("remote heartbeats show only running jobs owned by this session", async t => {
	const app = await fixture(t);
	const publish = (owner: string, labels: string[], sessionId = "native-session") =>
		app.events.emit("background:state", { owner, sessionId, count: labels.length, labels });
	publish("other", ["Private"], "another-session");
	publish("bash", ["Build"]);
	publish("python", ["Analyse"]);
	publish("bash", []);
	const updates = () => app.received.filter(value => value.type === "heartbeat");
	await app.waitFor(() => updates().length >= 3);
	assert.deepEqual(updates().map(value => (value.data as { runningJobs: string[] }).runningJobs),
		[["Build"], ["Build", "Analyse"], ["Analyse"]]);
});

test("resuming a conversation does not acknowledge foreign historical commands or enumerate history", async t => {
	const app = await fixture(t);
	assert.deepEqual(app.received.filter(value => value.type === "ack"), []);
	await app.emit("agent_settled");
	assert.equal(app.scans, 0);
});


test("owned remote messages require native disk evidence, batch receipts and never reinject duplicates", async t => {
	const app = await fixture(t);
	const first = randomUUID(), second = randomUUID();
	app.command(first); app.command(second);
	await app.waitFor(() => app.injected.length === 2);
	await app.emit("agent_settled");
	assert.deepEqual(app.received.filter(value => value.type === "ack"), []);
	for (const content of app.injected) fs.appendFileSync(app.file, JSON.stringify({ type: "message", message: { role: "user", content } }) + "\n");
	await app.emit("agent_settled");
	await app.waitFor(() => app.received.filter(value => value.type === "ack").length === 2);
	assert.deepEqual(app.received.filter(value => value.type === "ack").map(value => value.commandId), [first, second]);
	assert.ok(app.received.filter(value => value.type === "ack").every(value => value.status === "persisted"));
	app.command(first);
	await app.waitFor(() => app.received.filter(value => value.type === "ack").length === 3);
	assert.equal(app.injected.length, 2);
	assert.equal(app.scans, 0);
});


test("journal write failures never publish persistence and confirmed evidence survives a retry", async t => {
	const app = await fixture(t), id = randomUUID();
	app.command(id);
	await app.waitFor(() => app.injected.length === 1);
	fs.appendFileSync(app.file, JSON.stringify({ type: "message", message: { role: "user", content: app.injected[0] } }) + "\n");
	const journalDir = path.join(app.root, "commands");
	const journal = path.join(journalDir, fs.readdirSync(journalDir).find(name => name.endsWith(".json"))!);
	fs.mkdirSync(journal + ".tmp");
	await app.emit("agent_settled");
	assert.equal(JSON.parse(fs.readFileSync(journal, "utf8"))[id].status, "delivery_unknown");
	assert.deepEqual(app.received.filter(value => value.type === "ack"), []);
	fs.rmdirSync(journal + ".tmp");
	await app.emit("agent_settled");
	await app.waitFor(() => app.received.some(value => value.type === "ack"));
	assert.equal(app.received.find(value => value.type === "ack")?.status, "persisted");
	assert.equal(JSON.parse(fs.readFileSync(journal, "utf8"))[id].status, "persisted");
});


test("a command finishing authentication after reload cannot erase a newer durable receipt", async t => {
	const app = await fixture(t), old = randomUUID(), current = randomUUID();
	let rejectAuth!: (error: Error) => void;
	let authStarted!: () => void;
	const started = new Promise<void>(resolve => { authStarted = resolve; });
	app.setAuth(() => { authStarted(); return new Promise((_resolve, reject) => { rejectAuth = reject; }); });
	app.command(old);
	await started;
	await app.reload();
	app.setAuth(async () => ({ ok: true }));
	app.command(current);
	await app.waitFor(() => app.injected.length === 1);
	fs.appendFileSync(app.file, JSON.stringify({ type: "message", message: { role: "user", content: app.injected[0] } }) + "\n");
	await app.emit("agent_settled");
	await app.waitFor(() => app.received.some(value => value.type === "ack" && value.commandId === current));
	rejectAuth(new Error("Old authentication finished"));
	await new Promise<void>(resolve => setImmediate(resolve));
	await app.reload();
	const receipts = app.received.filter(value => value.type === "ack" && value.commandId === current).length;
	app.command(current);
	await app.waitFor(() => app.injected.length > 1 || app.received.filter(value => value.type === "ack" && value.commandId === current).length > receipts);
	assert.equal(app.injected.length, 1, "the already persisted command must not execute twice after another reload");
});
