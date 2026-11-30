import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { test } from "node:test";
import { createEventBus, SessionManager, type ExtensionAPI } from "@earendil-works/pi-coding-agent";
import usageTracker from "./index.ts";
import { createJournal, identifyProject, type UsageRecord } from "./store.ts";
import { summarize } from "./stats.mjs";
import { renderDashboard } from "./dashboard.ts";
import { registerAutoload } from "../skill/autoload.ts";
import { setIncognito } from "../_incognito_state/state.js";

const now = Date.UTC(2026, 10, 29, 12);
const day = 86400000;
function record(data: Record<string, unknown>): UsageRecord {
	return { id: randomUUID(), time: now - day, session: "s1", agent: "main", project: { id: "p1", label: "one" }, ...data } as UsageRecord;
}

function fixture(agent = "main", privateChild = false) {
	const directory = fs.mkdtempSync(path.join(os.tmpdir(), "pi-usage-test-"));
	const previous = { ...process.env };
	process.env.PI_CODING_AGENT_DIR = directory;
	process.env.PI_USAGE_AGENT = agent;
	delete process.env.PI_SUBAGENT_CHILD;
	delete process.env.PI_SUBAGENT_PRIVATE;
	setIncognito(false);
	if (privateChild) { process.env.PI_SUBAGENT_CHILD = "1"; process.env.PI_SUBAGENT_PRIVATE = "1"; }
	const events = createEventBus();
	type Context = ReturnType<typeof context>;
	type Handler = (event: never, ctx: Context) => unknown;
	const hooks = new Map<string, Handler[]>();
	const commands = new Map<string, { handler: (args: string, ctx: Context) => Promise<void> }>();
	const notices: string[] = [];
	let manager = SessionManager.create(directory, path.join(directory, "sessions"));
	function context() {
		return { cwd: directory, sessionManager: manager, hasUI: true,
			ui: { notify: (message: string) => notices.push(message) }, abort: () => {},
			getSystemPromptOptions: () => ({ skills: [{ name: "python" }, { name: "rare" }] }) };
	}
	const pi = {
		events,
		on(name: string, handler: Handler) { hooks.set(name, [...(hooks.get(name) ?? []), handler]); },
		registerCommand(name: string, command: { handler: (args: string, ctx: Context) => Promise<void> }) { commands.set(name, command); },
		sendUserMessage() {},
	} as unknown as ExtensionAPI;
	usageTracker(pi);
	const journal = createJournal(path.join(directory, "usage-tracker"));
	return { directory, pi, notices, journal, context,
		async emit(name: string, data: unknown = {}) {
			for (const handler of hooks.get(name) ?? []) await handler(data as never, context());
		},
		async run() { await this.emit("before_agent_start", { systemPromptOptions: { skills: [{ name: "python" }, { name: "rare" }] } }); },
		async dashboard() { await commands.get("usage")!.handler("", context()); return fs.readFileSync(path.join(directory, "usage-tracker", "dashboard.html"), "utf8"); },
		newSession(privateMode = false) {
			manager = privateMode ? SessionManager.inMemory(directory) : SessionManager.create(directory, path.join(directory, "sessions"));
			setIncognito(privateMode);
		},
		close() {
			setIncognito(false);
			for (const key of Object.keys(process.env)) if (!(key in previous)) delete process.env[key];
			Object.assign(process.env, previous);
			fs.rmSync(directory, { recursive: true, force: true });
		},
	};
}

test("collector counts direct and nested executions once, successful skill loads only, and persists no tool contents", async () => {
	const f = fixture();
	try {
		await f.emit("session_start"); await f.run();
		for (const [call, name, parent] of [["wrapper", "codemode", undefined], ["wrapper/1", "skill", "wrapper"], ["missing", "skill", undefined]]) {
			await f.emit("tool_execution_start", { toolCallId: call, toolName: name, parentToolCallId: parent, args: { secret: "PRIVATE ARGUMENT" } });
			await f.emit("tool_execution_end", { toolCallId: call, toolName: name, parentToolCallId: parent, durationMs: 12, isError: false,
				result: { content: [{ type: "text", text: "PRIVATE CONTENT" }], details: call === "wrapper/1" ? { name: "python" } : undefined } });
		}
		const result = summarize(f.journal.read().records);
		assert.equal(result.tools.find((t) => t.name === "skill").calls, 2);
		assert.equal(result.tools.find((t) => t.name === "skill").nested, 1);
		assert.equal(result.skills.find((s) => s.name === "python").loads, 1);
		assert.equal(result.skills.find((s) => s.name === "rare").loads, 0);
		const html = await f.dashboard();
		assert.ok(html.includes("Observed skill coverage"));
		assert.ok(!html.includes("@@CODE@@"));
		const files = fs.readdirSync(path.join(f.directory, "usage-tracker", "events"));
		const persisted = files.map((file) => fs.readFileSync(path.join(f.directory, "usage-tracker", "events", file), "utf8")).join("");
		assert.ok(!persisted.includes("PRIVATE"));
		assert.ok(!persisted.includes(f.directory));
		assert.equal(fs.statSync(path.join(f.directory, "usage-tracker")).mode & 0o777, 0o700);
		assert.equal(fs.statSync(path.join(f.directory, "usage-tracker", "dashboard.html")).mode & 0o777, 0o600);
	} finally { f.close(); }
});

test("private profiles, private children and incognito sessions produce no metadata, including session-start before persistence selection", async () => {
	for (const [agent, privateChild, incognito] of [["librarian", false, false], ["explorer", true, false], ["main", false, true]] as const) {
		const f = fixture(agent, privateChild);
		try {
			// session_start occurs before /incognito changes the new session's persistence.
			await f.emit("session_start");
			if (incognito) f.newSession(true);
			await f.run();
			await f.emit("tool_execution_start", { toolCallId: "private", toolName: "read", args: {} });
			await f.emit("tool_execution_end", { toolCallId: "private", toolName: "read", isError: false, result: {} });
			assert.deepEqual(f.journal.read().records, []);
		} finally { f.close(); }
	}
	const f = fixture("explorer");
	try {
		await f.run(); f.newSession(); await f.emit("session_start"); await f.run();
		assert.equal(summarize(f.journal.read().records).sessions, 2);
		assert.deepEqual(summarize(f.journal.read().records).agents, ["explorer"]);
	} finally { f.close(); }
});

test("blocking autoload workflows record successful injections once, preserving suppression and skill read failures", async () => {
	for (const early of [false, true]) {
		const f = fixture(); const argv = process.argv;
		try {
			const skill = path.join(f.directory, "fixture-skill"); fs.mkdirSync(skill);
			fs.writeFileSync(path.join(skill, "SKILL.md"), "---\nname: autoload-fixture\ndescription: Fixture\nautoload:\n  extensions: [.usagefixture]\n---\nSynthetic guidance.\n");
			process.argv = ["node", "pi", "--no-skills", "--skill", skill];
			registerAutoload(f.pi); await f.emit("session_start"); await f.run();
			const event = early ? { message: { content: [{ type: "toolCall", name: "write", text: '{"path":"test.usagefixture"}' }] } } :
				{ toolName: "write", input: { path: "test.usagefixture", content: "Synthetic content." } };
			await f.emit(early ? "message_update" : "tool_call", event);
			await f.emit(early ? "message_update" : "tool_call", event);
			const loads = f.journal.read().records.filter((r) => r.kind === "skill");
			assert.equal(loads.length, 1);
			assert.equal(loads[0].kind === "skill" && loads[0].source, "automatic");
			f.newSession(); await f.emit("session_start"); await f.run();
			fs.rmSync(path.join(skill, "SKILL.md"));
			await f.emit(early ? "message_update" : "tool_call", event);
			assert.equal(f.journal.read().records.filter((r) => r.kind === "skill").length, 1);
		} finally { process.argv = argv; f.close(); }
	}
});

test("skill reach, UTC buckets, observed availability and filters share consistent denominators", () => {
	const rows = [
		record({ kind: "inventory", skills: ["python", "rare"] }),
		record({ kind: "skill", name: "python", source: "explicit" }),
		record({ kind: "skill", name: "python", source: "automatic" }),
		record({ kind: "inventory", session: "s2", skills: ["python", "rare"] }),
		record({ kind: "skill", session: "s2", name: "python", source: "explicit" }),
		record({ kind: "inventory", session: "s3", agent: "explorer", skills: [], project: { id: "p2", label: "two" } }),
		record({ kind: "skill", session: "old", name: "old", source: "explicit", time: now - 45 * day }),
	];
	const stats = summarize([...rows, rows[1]], { days: 30 }, now);
	assert.equal(stats.sessions, 3);
	assert.equal(stats.skills.find((s) => s.name === "python").sessions, 2);
	assert.equal(stats.skills.find((s) => s.name === "python").loads, 3);
	assert.equal(stats.never, 1);
	assert.equal(stats.months.at(-1).coverage, 0.5);
	assert.equal(stats.weeks.length, 5);
	assert.equal(stats.skills.find((s) => s.name === "python").weekly.reduce((a, b) => a + b, 0), 2);
	assert.equal(summarize(rows, { days: 7, project: "p1", agent: "main" }, now).sessions, 2);
	assert.equal(summarize(rows, { agent: "explorer" }, now).available, 0);
	assert.equal(summarize([], { days: 30 }, now).sessions, 0);
});

test("tool metrics deduplicate nested executions and leave unfinished outcomes unknown", () => {
	const start = record({ kind: "tool-start", name: "read", call: "outer/1", parent: "outer" });
	const end = record({ kind: "tool-end", name: "read", call: "outer/1", parent: "outer", error: true, duration: 150 });
	const rows = [start, end, { ...start, id: "duplicate" }, record({ kind: "tool-start", name: "read", call: "unfinished" }),
		record({ kind: "tool-end", name: "blocked", call: "blocked", error: true })];
	const stats = summarize(rows, {}, now);
	assert.equal(stats.tools.length, 1);
	assert.equal(stats.tools[0].calls, 2);
	assert.equal(stats.tools[0].nested, 1);
	assert.equal(stats.tools[0].errorRate, 1);
	assert.equal(stats.tools[0].unknown, 1);
	assert.deepEqual(stats.tools[0].histogram, [0, 1, 0, 0, 0]);
});

test("assembled dashboard is a valid offline module and safely embeds script-like skill names", () => {
	const name = '</script><script src="https://invalid.example/leak">';
	const html = renderDashboard([record({ kind: "skill", name, source: "explicit" })], now);
	assert.ok(!html.includes(name));
	const script = html.match(/<script type="module"[^>]*>([\s\S]*)<\/script>/)?.[1];
	assert.ok(script);
	const syntax = spawnSync(process.execPath, ["--input-type=module", "--check"], { input: script, encoding: "utf8" });
	assert.equal(syntax.status, 0, syntax.stderr);
});

test("independent journals retain writes and ignore a partial tail without dropping valid lines", () => {
	const directory = fs.mkdtempSync(path.join(os.tmpdir(), "pi-usage-journal-"));
	try {
		const a = createJournal(directory), b = createJournal(directory);
		a.append(record({ kind: "inventory", skills: [] })); b.append(record({ kind: "inventory", skills: ["python"] }));
		const file = path.join(directory, "events", fs.readdirSync(path.join(directory, "events"))[0]);
		fs.appendFileSync(file, '{"partial":');
		assert.equal(a.read().records.length, 2); assert.equal(a.read().skipped, 1);
		assert.equal(fs.statSync(file).mode & 0o777, 0o600);
		assert.equal(identifyProject(directory).label, path.basename(directory));
	} finally { fs.rmSync(directory, { recursive: true, force: true }); }
});
