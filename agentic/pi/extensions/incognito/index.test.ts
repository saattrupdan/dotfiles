import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

import { createEventBus, SessionManager, type ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { isIncognito, setIncognito, syncIncognito } from "../_incognito_state/state.js";
import incognitoImpl from "./index.ts";
const incognito = (pi: ExtensionAPI) => incognitoImpl({ ...pi, events: pi.events ?? createEventBus() });

test("incognito hides and blocks memory writes while leaving recall available", async () => {
	const sessionManager = SessionManager.inMemory("/tmp");
	const hooks = new Map<string, (event: unknown, ctx: unknown) => unknown>();
	let activeTools = ["read", "store_memory", "recall_memory", "memory_add", "memory_update"];
	incognito({
		registerCommand: () => {},
		on: (name: string, handler: (event: unknown, ctx: unknown) => unknown) => { hooks.set(name, handler); },
		getActiveTools: () => activeTools,
		setActiveTools: (names: string[]) => { activeTools = names; },
	} as unknown as ExtensionAPI);
	const ctx = { sessionManager, ui: { setStatus: () => {} } };
	try {
		setIncognito(true);
		syncIncognito("new", sessionManager);
		assert.equal(isIncognito(sessionManager), true);
		const blocked = await hooks.get("tool_call")!({ toolName: "store_memory" }, ctx) as { block?: boolean } | undefined;
		assert.equal(blocked?.block, true);
		await hooks.get("agent_start")!({}, ctx);
		assert.deepEqual(activeTools, ["read", "recall_memory"]);
		assert.equal(await hooks.get("tool_call")!({ toolName: "recall_memory" }, ctx), undefined);
		setIncognito(false);
		assert.equal(await hooks.get("tool_call")!({ toolName: "store_memory" }, ctx), undefined);
	} finally { setIncognito(false); }
});

for (const customStorage of [true, false]) {
	test(`/incognito round trip preserves ${customStorage ? "custom" : "default"} session storage`, async () => {
		setIncognito(false);
		const sessionDir = mkdtempSync(path.join(tmpdir(), "pi-incognito-test-"));
		let manager = SessionManager.create("/tmp", customStorage ? sessionDir : undefined);
		const originalDirectory = manager.getSessionDir();
		const originalCustomDirectory = manager.getCustomSessionDir();
		const originalFile = manager.getSessionFile();
		let command: (args: string, ctx: unknown) => Promise<void> = async () => {};
		const hooks = new Map<string, (event: unknown, ctx: unknown) => unknown>();
		const statuses: Array<string | undefined> = [];
		const prompts: string[] = [];
		const notifications: string[] = [];
		let activeTools = ["read", "memory_add", "memory_update"];
		const ui = {
			setStatus: (_key: string, value: string | undefined) => { statuses.push(value); },
			notify: (text: string) => { notifications.push(text); },
		};
		const pi = {
			registerCommand: (_name: string, definition: { handler: typeof command }) => { command = definition.handler; },
			on: (name: string, callback: (event: unknown, ctx: unknown) => unknown) => { hooks.set(name, callback); },
			getActiveTools: () => activeTools,
			setActiveTools: (tools: string[]) => { activeTools = tools; },
		} as unknown as ExtensionAPI;
		incognito(pi);
		const context = () => ({
			sessionManager: manager,
			ui,
			waitForIdle: async () => {},
			newSession: async (options: {
				setup: (session: SessionManager) => Promise<void>;
				withSession: (ctx: unknown) => Promise<void>;
			}) => {
				manager = manager.isPersisted() ? SessionManager.create("/tmp", manager.getCustomSessionDir()) : SessionManager.inMemory("/tmp");
				await hooks.get("session_start")?.({ reason: "new" }, { sessionManager: manager, ui });
				await options.setup(manager);
				await options.withSession({ sessionManager: manager, ui, sendUserMessage: async (text: string) => { prompts.push(text); } });
				return { cancelled: false };
			},
		});
		try {
			await command("private prompt", context());
			assert.equal(manager.isPersisted(), false);
			assert.equal(manager.getSessionFile(), undefined);
			assert.notEqual(manager.getSessionFile(), originalFile);
			assert.deepEqual(prompts, ["private prompt"]);
			assert.equal(isIncognito(manager), true);
			assert.equal(statuses.at(-1), "👻");
			await hooks.get("agent_start")?.({}, context());
			assert.deepEqual(activeTools, ["read"]);
			assert.deepEqual(hooks.get("tool_call")?.({ toolName: "memory_add" }, context()), {
				block: true, reason: "memory_add is disabled in incognito mode.",
			});

			await command("off", context());
			assert.equal(manager.getHeader()?.id, manager.getSessionId());
			assert.ok(manager.getSessionFile()?.endsWith(`${manager.getSessionId()}.jsonl`));
			assert.equal(manager.isPersisted(), true);
			assert.equal(manager.getSessionDir(), originalDirectory);
			assert.equal(manager.getCustomSessionDir(), originalCustomDirectory);
			assert.equal(manager.usesDefaultSessionDir(), !customStorage);
			assert.ok(manager.getSessionFile());
			assert.equal(isIncognito(manager), false);
			assert.equal(statuses.at(-1), undefined);
			assert.equal(hooks.get("tool_call")?.({ toolName: "memory_update" }, context()), undefined);
			assert.deepEqual(prompts, ["private prompt"]);
			assert.match(notifications.at(-1) ?? "", /saved session/);

			// Exercise the directory selection used by native /new after returning to saved mode.
			await context().newSession({ setup: async () => {}, withSession: async () => {} });
			assert.equal(manager.getSessionDir(), originalDirectory);
			assert.equal(manager.getCustomSessionDir(), originalCustomDirectory);
			assert.equal(manager.usesDefaultSessionDir(), !customStorage);

			await command("", context());
			assert.equal(isIncognito(manager), true);
			assert.equal(statuses.at(-1), "👻");
			assert.deepEqual(prompts, ["private prompt"]);
			const fork = SessionManager.inMemory("/tmp");
			syncIncognito("fork", fork);
			assert.equal(isIncognito(fork), true);
			syncIncognito("reload", fork);
			assert.equal(isIncognito(fork), true);
			syncIncognito("resume", SessionManager.create("/tmp"));
			assert.equal(isIncognito(fork), false);
		} finally {
			setIncognito(false);
			rmSync(sessionDir, { recursive: true, force: true });
		}
	});
}
