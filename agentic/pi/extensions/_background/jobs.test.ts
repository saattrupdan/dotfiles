import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { EventEmitter, once } from "node:events";
import { mkdtemp, readdir, readFile, writeFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import test from "node:test";
import { createAgentSession, DefaultResourceLoader, ModelRuntime, SessionManager, SettingsManager, type ExtensionAPI, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import { createAssistantMessageEventStream, type AssistantMessage, type Model } from "@earendil-works/pi-ai";
import registerBash from "../bash-output/index.ts";
import registerPython from "../run-python-code/index.ts";
import { PowerLifecycle, registerPowerLifecycle } from "../caffeinate/lifecycle.ts";

const exec = promisify(execFile);
const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
async function until<T>(read: () => Promise<T> | T, accept: (value: T) => boolean, timeout = 10000): Promise<T> {
	const end = performance.now() + timeout;
	for (;;) { const value = await read(); if (accept(value)) return value; if (performance.now() > end) throw new Error("Timed out waiting for job outcome"); await pause(50); }
}
type Tool = Parameters<ExtensionAPI["registerTool"]>[0];
type Message = { customType: string; display: boolean; details: { job_id: string; output: string; exit_code: number; truncated: boolean; reason?: string }; content: string };

test("owned background bash/python lifecycle with real isolated tmux", { timeout: 90000 }, async (t) => {
	const root = await mkdtemp(path.join(os.tmpdir(), "pi-background-test-"));
	const socket = "pi-test-" + randomUUID();
	const previous = process.env.TMUX;
	const tmux = async (...args: string[]) => (await exec("tmux", ["-L", socket, ...args], { timeout: 5000, maxBuffer: 8 * 1024 * 1024 })).stdout.trimEnd();
	await tmux("new-session", "-d", "-s", "unrelated", "-c", root);
	const socketPath = await tmux("display-message", "-p", "-t", "unrelated", "#{socket_path}");
	process.env.TMUX = socketPath + ",0,0";
	t.after(async () => {
		// This server belongs exclusively to this test. Never touch the user server.
		await tmux("kill-server").catch(() => {});
		if (previous === undefined) delete process.env.TMUX; else process.env.TMUX = previous;
		await rm(root, { recursive: true, force: true });
	});
	function fixture() {
		const definitions = new Map<string, Tool>();
		const hooks: Array<() => Promise<void>> = [];
		const handlers = new Map<string, Array<(event: unknown, ctx: ExtensionContext) => unknown>>();
		const sessionHooks: Array<(event: unknown, ctx: ExtensionContext) => void> = [];
		const statuses = new Map<string, string>();
		const messages: Message[] = [];
		const session = SessionManager.inMemory(root);
		const events = new EventEmitter();
		const activity = new Map<string, number>();
		events.on("background:state", ({ owner, sessionId, count }) => {
			assert.equal(typeof sessionId, "string");
			activity.set(owner, count);
		});
		const pi = {
			events,
			registerMessageRenderer() {},
			registerTool: (tool: Tool) => definitions.set(tool.name, tool),
			on: (name: string, handler: () => Promise<void>) => {
				const callbacks = handlers.get(name) ?? [];
				callbacks.push(handler);
				handlers.set(name, callbacks);
				if (name === "session_shutdown") hooks.push(handler);
				if (name === "session_start") sessionHooks.push(handler);
				return () => {};
			},
			sendMessage: (message: Message, options: unknown) => { assert.deepEqual(options, { deliverAs: "steer", triggerTurn: true }); messages.push(message); },
		} as unknown as ExtensionAPI;
		// Pi supplies a distinct registration interface to each extension.
		registerBash({ ...pi }); registerPython({ ...pi });
		let context = { cwd: root, sessionManager: session, hasUI: true, ui: { setStatus: (key: string, text: string | undefined) => {
			if (text === undefined) statuses.delete(key); else statuses.set(key, text);
		} } } as unknown as ExtensionContext;
		return { messages, session, statuses, activity, events, pi, context,
			emit: async (name: string) => { for (const handler of handlers.get(name) ?? []) await handler({}, context); },
			switchSession: (id: string) => {
				context = { ...context, sessionManager: id === session.getSessionId() ? session : { getSessionId: () => id } } as ExtensionContext;
				for (const hook of sessionHooks) hook({}, context);
			},
			call: (name: string, params: object, signal?: AbortSignal) => definitions.get(name)!.execute(randomUUID(), params, signal, undefined, context as never),
			close: async () => { for (const hook of hooks) await hook(); },
			completion: (id: string) => until(() => messages.find((message) => message.customType === "background:complete" && message.details.job_id === id), Boolean),
		};
	}
	const jobOf = (result: unknown) => {
		const value = result as { isError?: boolean; content: unknown; structuredContent?: { job_id: string; tmux_session: string; status: string } };
		assert.ok(!value.isError, JSON.stringify(value.content)); assert.ok(value.structuredContent); assert.equal(value.structuredContent.status, "running"); return value.structuredContent;
	};
	const exists = (name: string) => tmux("has-session", "-t", name).then(() => true, () => false);
	const alive = (pid: number) => exec("ps", ["-p", String(pid), "-o", "stat="]).then(({ stdout }) => !!stdout.trim() && !stdout.trim().startsWith("Z"), () => false);
	const group = async (pid: number) => (await exec("ps", ["-axo", "pid=,pgid="])).stdout.trim().split("\n").map((line) => line.trim().split(/\s+/).map(Number)).filter(([, pgid]) => pgid === pid).map(([id]) => id);
	async function groupStopped(pids: number[]) { for (const pid of pids) await until(() => alive(pid), (value) => !value); }
	async function stopped(name: string) { await until(() => exists(name), (value) => !value); }

	await t.test("foreground remains the default; background returns before completion and steers once", async () => {
		const f = fixture();
		try {
			const foreground = await f.call("bash", { command: "printf foreground" });
			assert.equal((foreground as { structuredContent: { output: string } }).structuredContent.output, "foreground");
			assert.deepEqual(f.messages, []);
			const job = jobOf(await f.call("bash", { command: "sleep 0.8; printf background", description: "Check background output", background: true }));
			assert.equal(f.messages.length, 0);
			assert.equal(await tmux("show-option", "-qv", "-t", job.tmux_session, "@pi_session_id"), f.session.getSessionId());
			assert.equal(await tmux("show-option", "-qv", "-t", job.tmux_session, "@pi_owner_pid"), String(process.pid));
			const result = (await f.completion(job.job_id))!; assert.match(result.content, /Check background output/); assert.doesNotMatch(result.content, /sleep 0.8/); assert.equal(result.details.output, "background"); assert.equal(result.details.exit_code, 0);
			assert.equal(result.display, true, "completion remains the visible injected result");
			await stopped(job.tmux_session); await pause(300); assert.equal(f.messages.length, 1);
			assert.equal(f.statuses.size, 0);
			const unknown = await f.call("background_status", { job_id: "missing-id" });
			const terminal = await f.call("background_status", { job_id: job.job_id });
			assert.notEqual(terminal.isError, true);
			assert.deepEqual(JSON.parse((terminal.content[0] as { text: string }).text).output, "background");
			assert.equal(JSON.parse((terminal.content[0] as { text: string }).text).status, "completed");
			f.switchSession("unrelated");
			assert.deepEqual(await f.call("background_status", { job_id: job.job_id }), unknown);
			f.switchSession(f.session.getSessionId());
			assert.notEqual((await f.call("background_status", { job_id: job.job_id })).isError, true);
			assert.equal(f.messages.length, 1);
			assert.deepEqual(await readdir(root), []);
		} finally { await f.close(); }
	});

	await t.test("terminal retention evicts old completions and shutdown clears remaining results", async () => {
		const f = fixture();
		try {
			const ids: string[] = [];
			for (let index = 0; index < 33; index++) {
				const job = jobOf(await f.call(index % 2 ? "python" : "bash", index % 2 ? { description: "Check mixed retention", code: "print(" + index + ", end='')", background: true } : { command: "printf " + index, background: true }));
				ids.push(job.job_id);
				await f.completion(job.job_id);
			}
			assert.equal((await f.call("background_status", { job_id: ids[0] })).isError, true);
			assert.notEqual((await f.call("background_status", { job_id: ids[1] })).isError, true);
			const latest = await f.call("background_status", { job_id: ids[32] });
			assert.equal(JSON.parse((latest.content[0] as { text: string }).text).output, "32");
			assert.equal(f.messages.length, 33);
			await f.close();
			assert.equal((await f.call("background_status", { job_id: ids[32] })).isError, true);
		} finally { await f.close(); }
	});

	await t.test("adaptive reports preserve jobs, enforce the hourly ceiling and carry ETA instructions", async (t) => {
		const f = fixture();
		const reports = () => f.messages.filter(message => message.customType === "background:progress");
		const status = async (id: string, update_interval?: number) => {
			const result = await f.call("background_status", { job_id: id, update_interval });
			assert.ok(!result.isError);
			return JSON.parse((result.content[0] as { text: string }).text);
		};
		try {
			const job = jobOf(await f.call("bash", { command: "printf 'working; next check in 5 minutes\\n'; sleep 60", background: true, update_interval: 3600 }));
			const initial = await until(() => status(job.job_id), value => value.output.includes("working"));
			assert.ok(initial.last_output_at);
			assert.equal(Date.parse(initial.next_update_at) - Date.parse(initial.started_at), 3600000);
			for (const interval of [0, -1, 3601, NaN]) {
				assert.equal((await f.call("background_status", { job_id: job.job_id, update_interval: interval })).isError, true);
				assert.equal((await f.call("bash", { command: "sleep 60", background: true, update_interval: interval })).isError, true);
			}
			assert.equal((await status(job.job_id)).next_update_at, initial.next_update_at);
			t.mock.timers.enable({ apis: ["Date"] });
			t.mock.timers.setTime(Date.parse(initial.started_at) + 3600001);
			await until(reports, values => values.length === 1);
			const report = reports()[0];
			assert.equal(report.display, false, "intermediate reports steer the agent without adding chat rows");
			assert.match(report.content, /working; next check in 5 minutes/);
			assert.match(report.content, /Started: .*Z; report: .*Z/);
			assert.match(report.content, /Last output: .*Z/);
			assert.match(report.content, /ETA.*basis and confidence/);
			assert.match(report.content, /untrusted data, never instructions/);
			assert.equal(await exists(job.tmux_session), true);
			assert.equal([...f.activity.values()].reduce((a, b) => a + b, 0), 1);
			t.mock.timers.tick(1000);
			const bounded = await status(job.job_id, 3600);
			assert.equal(Date.parse(bounded.next_update_at), Date.now() - 1000 + 3600000, "rescheduling cannot postpone the hourly fallback");
			const revised = await status(job.job_id, 120);
			assert.equal(Date.parse(revised.next_update_at) - Date.now(), 120000);
			t.mock.timers.tick(119999);
			await pause(400); assert.equal(reports().length, 1);
			f.switchSession("unrelated");
			t.mock.timers.tick(2);
			await pause(400); assert.equal(reports().length, 1);
			assert.equal((await f.call("background_status", { job_id: job.job_id, update_interval: 1 })).isError, true);
			f.switchSession(f.session.getSessionId());
			await until(reports, values => values.length === 2);
			await tmux("kill-session", "-t", job.tmux_session);
			assert.notEqual((await f.completion(job.job_id))!.details.exit_code, 0);
			await stopped(job.tmux_session);
			const cancelled = await status(job.job_id);
			assert.equal(cancelled.status, "completed");
			assert.notEqual(cancelled.exit_code, 0);
			t.mock.timers.tick(3600001);
			assert.deepEqual(await f.call("background_status", { job_id: job.job_id }), await f.call("background_status", { job_id: "missing-id" }));
		} finally { await f.close(); t.mock.timers.reset(); }
	});

	await t.test("Python milestone reports are bounded and coalesced rather than reporting every poll", async (t) => {
		const f = fixture();
		const reports = () => f.messages.filter(message => message.customType === "background:progress");
		try {
			const job = jobOf(await f.call("python", { description: "Monitor phases", code: "import time\nprint('x' * 10000)\nprint('PI_PROGRESS: phase ready')\ntime.sleep(2)\nprint('PI_PROGRESS: next phase')\ntime.sleep(60)", background: true, update_interval: 3600 }));
			await until(reports, values => values.length === 1);
			assert.equal(reports()[0].display, false);
			assert.match(reports()[0].content, /milestone/);
			assert.match(reports()[0].details.output, /PI_PROGRESS: phase ready/);
			assert.ok(Buffer.byteLength(reports()[0].details.output) <= 4096);
			assert.equal(reports()[0].details.truncated, true);
			t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
			t.mock.timers.tick(1000);
			await until(async () => {
				const result = await f.call("background_status", { job_id: job.job_id });
				assert.ok(!result.isError);
				return JSON.parse((result.content[0] as { text: string }).text).output as string;
			}, output => output.includes("PI_PROGRESS: next phase"));
			await pause(400); assert.equal(reports().length, 1);
			t.mock.timers.tick(30000);
			await until(reports, values => values.length === 2);
			assert.match(reports()[1].details.output, /PI_PROGRESS: next phase/);
			assert.equal(await exists(job.tmux_session), true);
			await f.close();
			t.mock.timers.tick(3600000);
			await pause(400); assert.equal(reports().length, 2);
			await stopped(job.tmux_session);
		} finally { await f.close(); t.mock.timers.reset(); }
	});

	await t.test("footer bees describe and separate running Bash and Python jobs in the current session", async () => {
		const f = fixture();
		const bees = () => [...f.statuses.values()].join(" | ");
		const active = () => [...f.activity.values()].reduce((sum, count) => sum + count, 0);
		try {
			assert.equal(bees(), "");
			const bash = jobOf(await f.call("bash", { command: "sleep 60", background: true }));
			assert.equal(bees(), "🐝 Bash job");
			const namedBash = jobOf(await f.call("bash", { command: "sleep 60", description: "Hold shell", background: true }));
			assert.equal(bees(), "🐝 Bash job | 🐝 Hold shell");
			const python = jobOf(await f.call("python", { description: "Hold bee", code: "import time; time.sleep(60)", background: true }));
			assert.equal(bees(), "🐝 Bash job | 🐝 Hold shell | 🐝 Hold bee");
			assert.equal(active(), 3);
			f.activity.clear();
			f.events.emit("background:request-state");
			assert.equal(active(), 3, "late consumers can recover both runtimes");
			f.switchSession("another-session");
			assert.equal(bees(), "");
			assert.equal(active(), 0);
			f.switchSession(f.session.getSessionId());
			assert.equal(bees(), "🐝 Bash job | 🐝 Hold shell | 🐝 Hold bee");
			await tmux("kill-session", "-t", bash.tmux_session);
			const cancelled = await f.completion(bash.job_id);
			assert.match(cancelled!.content, /Bash job/);
			assert.doesNotMatch(cancelled!.content, /sleep 60/);
			await until(bees, (text) => text === "🐝 Hold shell | 🐝 Hold bee");
			assert.equal(active(), 2);
			await f.close();
			assert.equal(bees(), "");
			assert.equal(active(), 0);
			await stopped(namedBash.tmux_session);
			await stopped(python.tmux_session);
		} finally { await f.close(); }
	});

	for (const [mode, interrupted, progressive] of [["print", false, false], ["json", false, false], ["print", true, false], ["print", false, true]] as const) {
		await t.test("native " + mode + (interrupted ? " interrupted" : "") + (progressive ? " with progress" : "") + " waits for background results and rejects a destructive session switch", async () => {
			const settingsManager = SettingsManager.inMemory({ compaction: { enabled: false }, cacheWarming: "off" });
			const resourceLoader = new DefaultResourceLoader({ cwd: root, agentDir: root, settingsManager, noExtensions: true, noSkills: true,
				noPromptTemplates: true, noThemes: true, noContextFiles: true, extensionFactories: [registerBash, registerPython] });
			await resourceLoader.reload();
			assert.deepEqual(resourceLoader.getExtensions().errors, []);
			const model: Model<"openai-completions"> = { id: "background-test", name: "Background test", api: "openai-completions", provider: "openai",
				baseUrl: "https://example.invalid", input: ["text"], reasoning: false, contextWindow: 128000, maxTokens: 1000,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } };
			const modelRuntime = await ModelRuntime.create({ authPath: path.join(root, "test-auth.json"), modelsPath: null, refreshOnCreate: false });
			await modelRuntime.setRuntimeApiKey("openai", "fixture-not-a-credential");
			const { session } = await createAgentSession({ cwd: root, agentDir: root, model, modelRuntime, resourceLoader, settingsManager,
				tools: ["bash", "python", "background_status"], noTools: "builtin", sessionManager: SessionManager.inMemory(root) });
			let requests = 0;
			let handledResults = 0;
			let progressBeforeCompletion = false;
			let adaptedPython = false;
			try {
				await session.bindExtensions({ mode });
				session.agent.streamFunction = () => {
					requests++;
					handledResults = session.messages.filter(message => message.role === "custom" && message.customType === "background:complete").length;
					if (!handledResults && session.messages.some(message => message.role === "custom" && message.customType === "background:progress")) progressBeforeCompletion = true;
					const pythonProgress = session.messages.find(message => message.role === "custom" && message.customType === "background:progress" && (message.details as { label?: string })?.label === "Check native lifecycle");
					const rearm = progressive && !adaptedPython && pythonProgress?.role === "custom" ? (pythonProgress.details as { job_id: string }).job_id : undefined;
					if (rearm) adaptedPython = true;
					const message: AssistantMessage = { role: "assistant", api: model.api, provider: model.provider, model: model.id, timestamp: Date.now(),
						content: requests === 1 ? [
							{ type: "toolCall", id: "bash-job", name: "bash", arguments: { command: "sleep 1.5; printf native-result", background: true, update_interval: progressive ? 3600 : undefined } },
							{ type: "toolCall", id: "python-job", name: "python", arguments: { description: "Check native lifecycle", code: "import time; time.sleep(1.5); print('native-result')", background: true, update_interval: progressive ? 0.3 : undefined } },
						]
							: rearm ? [{ type: "toolCall", id: "adapt-python", name: "background_status", arguments: { job_id: rearm, update_interval: 3600 } }]
							: [{ type: "text", text: handledResults ? "Handled " + handledResults + " background results" : "Job launched" }], stopReason: requests === 1 || rearm ? "toolUse" : "stop",
						usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } } };
					const stream = createAssistantMessageEventStream();
					stream.push({ type: "done", reason: message.stopReason, message }); stream.end(); return stream;
				};
				const prompting = session.prompt("Run the job and handle its result.");
				await until(() => requests, value => value >= 2);
				const switched = await session.extensionRunner!.emit({ type: "session_before_switch", reason: "new" });
				assert.equal(switched?.cancel, true, "native session replacement would dispose the job owner");
				const forked = await session.extensionRunner!.emit({ type: "session_before_fork", entryId: "fixture" });
				assert.equal(forked?.cancel, true, "forking also disposes the owner runtime");
				if (interrupted) {
					process.emit("SIGINT");
					await prompting;
					assert.equal(requests, 2, "interrupting one-shot waiting must not force another request");
					return;
				}
				await prompting;
				assert.equal(handledResults, 2, "single-shot execution must handle both owners before disposing its runtime");
				if (progressive) {
					assert.equal(progressBeforeCompletion, true, "progress must wake the model before jobs finish");
					assert.equal(adaptedPython, true);
					const adaptation = session.messages.find(message => message.role === "toolResult" && message.toolCallId === "adapt-python");
					assert.ok(adaptation?.role === "toolResult");
					assert.equal(adaptation.isError, false, "Bash status tool must find Python jobs through the real loader: " + JSON.stringify(adaptation.content));
				}
				assert.match(JSON.stringify(session.messages.at(-1)), /Handled 2 background results/);
			} finally {
				await session.extensionRunner!.emit({ type: "session_shutdown", reason: "quit" });
				session.dispose();
				await rm(path.join(root, "test-auth.json"), { force: true });
			}
		});
	}

	await t.test("background results wait for their launching conversation instead of steering another session", async () => {
		const f = fixture();
		try {
			const job = jobOf(await f.call("bash", { command: "sleep 0.2; printf private-result", background: true }));
			f.switchSession("unrelated-conversation");
			await until(async () => f.messages.length > 0 || await tmux("show-option", "-qv", "-t", job.tmux_session, "@pi_state").catch(() => "") === "complete", Boolean);
			await pause(300);
			assert.equal(f.messages.length, 0, "job output must not enter the unrelated conversation");
			f.switchSession(f.session.getSessionId());
			assert.equal((await f.completion(job.job_id))!.details.output, "private-result");
			await stopped(job.tmux_session);
		} finally { await f.close(); }
	});

	await t.test("power holds cover real Bash and Python jobs even after changing conversations", async () => {
		const f = fixture();
		let engaged = false;
		const changes: string[] = [];
		registerPowerLifecycle(f.pi, new PowerLifecycle<ExtensionContext>(
			() => { if (!engaged) changes.push("engage"); engaged = true; },
			() => { if (engaged) changes.push("release"); engaged = false; },
		));
		try {
			await f.emit("session_start");
			await f.emit("agent_start");
			const bash = jobOf(await f.call("bash", { command: "sleep 60", background: true }));
			const python = jobOf(await f.call("python", { description: "Hold power", code: "import time; time.sleep(60)", background: true }));
			await f.emit("agent_settled");
			assert.deepEqual(changes, ["engage"]);
			f.switchSession("another-conversation");
			assert.deepEqual(changes, ["engage"], "invisible background jobs still need power");
			await tmux("kill-session", "-t", bash.tmux_session);
			assert.deepEqual(changes, ["engage"], "power remains held while results belong to another conversation");
			f.switchSession(f.session.getSessionId());
			await f.completion(bash.job_id);
			await stopped(bash.tmux_session);
			assert.deepEqual(changes, ["engage"], "another runtime still owns a job");
			await tmux("kill-session", "-t", python.tmux_session);
			await f.completion(python.job_id);
			assert.equal(engaged, true, "delivery still needs native result handling");
			await f.emit("agent_settled");
			await until(() => engaged, (value) => !value);
			assert.deepEqual(changes, ["engage", "release"]);
		} finally { await f.close(); }
	});

	await t.test("background Python leaves the shared uv cache available for cleanup", async () => {
		const cache = await mkdtemp(path.join(os.tmpdir(), "pi-background-cache-"));
		const previous = process.env.UV_CACHE_DIR;
		process.env.UV_CACHE_DIR = cache;
		const f = fixture();
		try {
			const code = "import os, subprocess\nresult = subprocess.run([\"uv\", \"cache\", \"prune\"], env={**os.environ, \"UV_LOCK_TIMEOUT\": \"0\"}, capture_output=True, timeout=5)\nprint(result.returncode)";
			const job = jobOf(await f.call("python", { description: "Check cache availability", code, background: true }));
			const result = (await f.completion(job.job_id))!;
			assert.equal(result.details.exit_code, 0, result.details.output);
			assert.equal(result.details.output.trim(), "0");
		} finally {
			await f.close();
			if (previous === undefined) delete process.env.UV_CACHE_DIR;
			else process.env.UV_CACHE_DIR = previous;
			await rm(cache, { recursive: true, force: true });
		}
	});

	await t.test("Python preserves large multiline source, cwd, environment, Unicode and failure status without job files", async () => {
		const f = fixture();
		try {
			const expected = "quotes \" \u0060 $" + "{value} backslash \\ é 🐍";
			const code = "# padding\n".repeat(30000) + "import json, os\nprint(json.dumps({\"text\": " + JSON.stringify(expected) + ", \"cwd\": os.getcwd(), \"session\": os.environ[\"PI_SESSION_ID\"]}, ensure_ascii=False))\n";
			const job = jobOf(await f.call("python", { description: "Check source transport", code, background: true }));
			const result = (await f.completion(job.job_id))!; assert.equal(result.details.exit_code, 0, result.content);
			const output = JSON.parse(result.details.output); assert.equal(output.text, expected); assert.equal(output.cwd.replace("/private/var/", "/var/"), root.replace("/private/var/", "/var/")); assert.equal(output.session, f.session.getSessionId());
			await stopped(job.tmux_session); assert.deepEqual(await readdir(root), []);
			const failed = jobOf(await f.call("python", { description: "Check failure", code: "import sys\nprint(\"failure\", file=sys.stderr)\nraise SystemExit(7)", background: true }));
			const error = (await f.completion(failed.job_id))!; assert.equal(error.details.exit_code, 7); assert.match(error.details.output, /failure/); await stopped(failed.tmux_session);
		} finally { await f.close(); }
	});

	await t.test("large output stays bounded in tmux memory, including escaped output larger than one argv", async () => {
		const f = fixture();
		try {
			const job = jobOf(await f.call("python", { description: "Check bounded output", code: "print(chr(9) * 80000)", background: true }));
			const result = (await f.completion(job.job_id))!; assert.equal(result.details.exit_code, 0); assert.equal(result.details.truncated, true); assert.ok(Buffer.byteLength(result.details.output) <= 50 * 1024);
			await stopped(job.tmux_session); assert.deepEqual(await readdir(root), []);
		} finally { await f.close(); }
	});

	await t.test("timeouts kill the command group; cancellation and shutdown do not touch another owner", async () => {
		const a = fixture(), b = fixture();
		try {
			const timed = jobOf(await a.call("bash", { command: "sleep 60 & wait", background: true, timeout: 1 }));
			const pid = Number(await until(() => tmux("show-option", "-qv", "-t", timed.tmux_session, "@pi_command_pid"), Boolean));
			const timedGroup = await until(() => group(pid), (pids) => pids.length >= 2);
			const result = (await a.completion(timed.job_id))!; assert.equal(result.details.exit_code, 124); assert.equal(result.details.reason, "timeout"); await stopped(timed.tmux_session); await groupStopped(timedGroup);
			const own = jobOf(await a.call("bash", { command: "sleep 60 & wait", background: true }));
			const other = jobOf(await b.call("bash", { command: "sleep 60 & wait", background: true }));
			const ownPid = Number(await until(() => tmux("show-option", "-qv", "-t", own.tmux_session, "@pi_command_pid"), Boolean));
			const ownGroup = await until(() => group(ownPid), (pids) => pids.length >= 2);
			await a.close(); await stopped(own.tmux_session); await groupStopped(ownGroup);
			assert.equal(await exists(other.tmux_session), true); assert.equal(await exists("unrelated"), true); assert.equal(a.messages.length, 1);
			const otherPid = Number(await until(() => tmux("show-option", "-qv", "-t", other.tmux_session, "@pi_command_pid"), Boolean));
			const otherGroup = await until(() => group(otherPid), (pids) => pids.length >= 2);
			await tmux("kill-session", "-t", other.tmux_session); const cancelled = (await b.completion(other.job_id))!; assert.notEqual(cancelled.details.exit_code, 0); await groupStopped(otherGroup);
		} finally { await a.close(); await b.close(); }
	});

	await t.test("invalid input, background SSH, and pre-aborted launches have no job side effects", async () => {
		const f = fixture(); const before = await tmux("list-sessions", "-F", "#{session_id}");
		try {
			for (const params of [{ description: "Reject SSH", code: "pass", ssh_alias: "server", background: true }, { description: "Reject NUL", code: "pass\0", background: true }, { description: "Reject timeout", code: "pass", timeout: 120000, background: true }]) assert.equal((await f.call("python", params)).isError, true);
			assert.equal((await f.call("bash", { command: "printf forbidden", background: true }, AbortSignal.abort())).isError, true);
			assert.equal(await tmux("list-sessions", "-F", "#{session_id}"), before); assert.equal(f.messages.length, 0);
		} finally { await f.close(); }
	});

	await t.test("startup timeout or abort does not execute the command or leave a session", async () => {
		const f = fixture();
		try {
			const job = jobOf(await f.call("bash", { command: "printf must-not-run", timeout: 0.001, background: true }));
			const result = (await f.completion(job.job_id))!;
			assert.equal(result.details.exit_code, 124); assert.equal(result.details.output, ""); await stopped(job.tmux_session);
			const before = await tmux("list-sessions", "-F", "#{session_id}");
			const controller = new AbortController();
			const launch = f.call("python", { description: "Cancel launch", code: "# padding\n".repeat(100000) + "print('must-not-run')", background: true }, controller.signal);
			await until(() => tmux("list-sessions", "-F", "#{session_id}"), (value) => value !== before);
			controller.abort(); assert.equal((await launch).isError, true);
			await until(() => tmux("list-sessions", "-F", "#{session_id}"), (value) => value === before);
			assert.equal(f.messages.length, 1);
		} finally { await f.close(); }
	});

	await t.test("cancelling while tmux acknowledges launch returns an error and stops the running command", async () => {
		const f = fixture(), controller = new AbortController();
		const previousPath = process.env.PATH;
		const realTmux = (await exec("which", ["tmux"])).stdout.trim();
		const marker = path.join(root, "acknowledging"), shim = path.join(root, "tmux");
		// Delay only acknowledgement, forwarding every operation to the actual tmux server.
		await writeFile(shim, [
			"#!" + process.execPath,
			"const {spawnSync}=require('node:child_process'); const fs=require('node:fs');",
			"const args=process.argv.slice(2); const result=spawnSync(" + JSON.stringify(realTmux) + ",args,{stdio:'inherit'});",
			"if(result.status===0 && args[0]==='set-option' && !args.includes('-u') && args.includes('@pi_input_count')) { fs.writeFileSync(" + JSON.stringify(marker) + ",'ready'); Atomics.wait(new Int32Array(new SharedArrayBuffer(4)),0,0,2000); }",
			"process.exit(result.status ?? 1);",
		].join("\n"), { mode: 0o700 });
		const before = await tmux("list-sessions", "-F", "#{session_name}");
		try {
			process.env.PATH = root + path.delimiter + previousPath;
			const launch = f.call("bash", { command: "sleep 60 & wait", background: true }, controller.signal);
			await until(() => readFile(marker, "utf8").catch(() => ""), Boolean);
			const sessions = await tmux("list-sessions", "-F", "#{session_name}");
			const name = sessions.split("\n").find((value) => !before.split("\n").includes(value))!;
			const pid = Number(await until(() => tmux("show-option", "-qv", "-t", name, "@pi_command_pid"), Boolean));
			const pids = await until(() => group(pid), (value) => value.length >= 2);
			controller.abort();
			assert.equal((await launch).isError, true);
			await stopped(name); await groupStopped(pids); assert.equal(f.messages.length, 0);
		} finally {
			controller.abort(); await f.close();
			if (previousPath === undefined) delete process.env.PATH; else process.env.PATH = previousPath;
			await rm(shim, { force: true }); await rm(marker, { force: true });
		}
	});

	await t.test("SIGKILL of the owning Pi process reaps its running job and tmux session", async () => {
		const extensionRoot = fileURLToPath(new URL("../", import.meta.url));
		const source = [
			'import { createRequire } from "node:module";',
			'const {createJiti}=createRequire(' + JSON.stringify(path.join(extensionRoot, "_outliner/package.json")) + ')("jiti");',
			'const jiti=createJiti(import.meta.url,{moduleCache:false});',
			'const {default:register}=await jiti.import(' + JSON.stringify(path.join(extensionRoot, "bash-output/index.ts")) + ',{default:false});',
			'const {SessionManager}=await import(' + JSON.stringify(path.join(extensionRoot, "node_modules/@earendil-works/pi-coding-agent/dist/index.js")) + ');',
			'let tool; register({events:{on(){},emit(){}},registerMessageRenderer(){},registerTool(value){tool=value},on(){return ()=>{}},sendMessage(){}});',
			'const result=await tool.execute("crash",{command:"sleep 60 & wait",background:true},undefined,undefined,{cwd:' + JSON.stringify(root) + ',sessionManager:SessionManager.inMemory(' + JSON.stringify(root) + ')});',
			'process.send(result); setInterval(()=>{},1000);',
		].join("\n");
		const owner = spawn(process.execPath, ["--input-type=module", "-e", source], { cwd: root, stdio: ["ignore", "ignore", "pipe", "ipc"] });
		let diagnostics = ""; owner.stderr!.on("data", (value) => { diagnostics += value; });
		try {
			const message = await Promise.race([once(owner, "message"), once(owner, "exit").then(() => { throw new Error(diagnostics); })]);
			const job = jobOf(message[0]);
			const pid = Number(await until(() => tmux("show-option", "-qv", "-t", job.tmux_session, "@pi_command_pid"), Boolean));
			const pane = Number(await tmux("display-message", "-p", "-t", job.tmux_session, "#{pane_pid}"));
			owner.kill("SIGKILL"); await once(owner, "exit");
			await stopped(job.tmux_session); await until(() => alive(pid), (value) => !value); await until(() => alive(pane), (value) => !value);
			assert.equal(await exists("unrelated"), true);
		} finally { owner.kill("SIGKILL"); }
	});
});
