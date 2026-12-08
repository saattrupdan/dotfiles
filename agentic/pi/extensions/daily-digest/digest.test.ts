import assert from "node:assert/strict";
import { test } from "node:test";
import * as fs from "node:fs";
import { setTimeout as delay } from "node:timers/promises";
import { request as httpRequest, createServer } from "node:http";
import { createEventBus, createCodemodeExtension, DefaultResourceLoader, ExtensionRunner, ModelRegistry, ModelRuntime, SessionManager, type ExtensionToolContext, type ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { collectSources, TODOIST } from "./sources.ts";
import { localDate, type Bundle, type Digest, type Source, type CollectionPage } from "./digest.ts";
import { createReply } from "./draft.ts";
import { startDigestServer, type DraftLedger } from "./server.ts";
import type { Google, Thread } from "./google.ts";
import dailyDigestImpl from "./index.ts";
const dailyDigest = (pi: ExtensionAPI, ...rest: Parameters<typeof dailyDigestImpl> extends [ExtensionAPI, ...infer R] ? R : never) => dailyDigestImpl({ ...pi, events: pi.events ?? createEventBus() }, ...rest);
import { synthesizeBriefing } from "./speech.ts";
import annotateOutputs from "../copy-paste/index.ts";

let annotateResult: (event: Record<string, unknown>) => Promise<Record<string, unknown>>;
annotateOutputs({ on(name: string, handler: typeof annotateResult) { if (name === "tool_result") annotateResult = handler; } } as unknown as ExtensionAPI);

const audioFixture = Buffer.from("UklGRigAAABXQVZFZm10IBAAAAABAAEAwF0AAIC7AAACABAAZGF0YQQAAADIAMgA", "base64");
const now = new Date(2026, 10, 30, 10, 0);
function thread(id = "a", extra: Partial<Thread> = {}): Thread {
	return { id, messages: [{ id: id + "-m1", internalDate: "1796032800000", labelIds: ["INBOX"], payload: { mimeType: "text/plain", headers: [{ name: "From", value: "Pat <pat@example.com>" }, { name: "Subject", value: "Planning next week" }, { name: "Message-ID", value: "<original@example.com>" }], body: { data: Buffer.from("Could you review the agenda?").toString("base64url") } } }], ...extra };
}
function source(): Source { return { ref: "s1", kind: "email", title: "Planning next week", text: "Review the agenda", account: "dan@example.com", thread: thread(), url: "https://mail.google.com/mail/u/?authuser=dan%40example.com#all/a" }; }
function bundle(sources = [source()]): Bundle { return { runId: "run", created: now.toISOString(), date: "2026-11-30", timezone: "Europe/Copenhagen", sources, coverage: [] }; }
function digest(): Digest { return { summary: "A quiet morning with one follow-up.", attention: [{ title: "Reply about the agenda", reason: "Pat asked you to review it.", refs: ["s1"], draftRef: "s1" }], preparation: [], extras: [] }; }
function googleFixture() {
	const saved: { id: string; threadId: string; raw: string }[] = [];
	let current = thread(); let failWrite = false;
	const gws: Google = async <T>(method: string, params: Record<string, unknown>, body?: unknown): Promise<T> => {
		let result: unknown;
		if (method === "gmail.users.getProfile") result = { emailAddress: "dan@example.com" };
		else if (method === "gmail.users.threads.get") result = structuredClone(current);
		else if (method === "gmail.users.drafts.create") {
			const request = body as { message: { threadId: string; raw: string } };
			const draft = { id: "draft-" + (saved.length + 1), threadId: request.message.threadId, raw: Buffer.from(request.message.raw, "base64url").toString("utf8") };
			saved.push(draft);
			current.messages!.push({ ...current.messages![0], id: "draft-message-" + saved.length, labelIds: ["DRAFT"] });
			if (failWrite) throw new Error("Transport lost after write");
			result = { id: draft.id, message: { id: "draft-message", threadId: draft.threadId, labelIds: ["DRAFT"] } };
		} else throw new Error("Unsupported Google operation " + method + " " + JSON.stringify(params));
		return result as T;
	};
	return { gws, saved, change(value: Thread) { current = structuredClone(value); }, loseWriteResponse() { failWrite = true; } };
}
async function pageFixture(options: { action?: Parameters<typeof startDigestServer>[2]; ledger?: DraftLedger; data?: Bundle; view?: Digest; date?: Date; synthesize?: (text: string, signal: AbortSignal) => Promise<Buffer>; speechTimeoutMs?: number; tabCloseMs?: number } = {}) {
	const google = googleFixture(); let generations = 0;
	const action = options.action ?? ((s, step, signal) => createReply(s, step, google.gws, async () => { generations++; return "Thanks, Pat. I’ll review the agenda."; }, signal));
	const server = await startDigestServer(options.data ?? bundle(), options.view ?? digest(), action, options.ledger, { now: () => options.date ?? now, synthesize: options.synthesize ?? (async () => audioFixture), speechTimeoutMs: options.speechTimeoutMs, tabCloseMs: options.tabCloseMs });
	const url = new URL(server.url); const key = url.searchParams.get("key")!;
	const response = await fetch(url); const html = await response.text();
	const actionId = html.match(/data-action="([^"]+)"/)?.[1];
	const headers = { Authorization: "Bearer " + key, Origin: url.origin, "Content-Type": "application/json" };
	return { server, google, html, actionId, headers, origin: url.origin, generations: () => generations,
		post: (id = actionId!, extra: RequestInit = {}) => fetch(url.origin + "/actions/" + id, { method: "POST", headers, ...extra }),
		close: () => server.close() };
}

test("collector includes old stars, paginated tasks, deduplicated calendar events and uncertain memory", async () => {
	const gws: Google = async <T>(method: string, params: Record<string, unknown>): Promise<T> => {
		let value: unknown;
		if (method === "gmail.users.getProfile") value = { emailAddress: "dan@example.com" };
		else if (method === "gmail.users.threads.list") value = { threads: [{ id: String(params.q).startsWith("is:starred") ? "old" : "new" }] };
		else if (method === "gmail.users.threads.get") value = thread(String(params.id), params.id === "old" ? { messages: [{ ...thread().messages![0], id: "old-m1", internalDate: "946684800000" }] } : {});
		else if (method === "calendar.calendarList.list") value = { items: [{ id: "one" }, { id: "two" }] };
		else if (method === "calendar.events.list") value = { items: [{ id: "event", iCalUID: "shared", summary: "Planning meeting", start: { date: "2026-11-30" }, end: { date: "2026-12-01" } }, { id: "declined", summary: "Not attending", start: { date: "2026-11-30" }, attendees: [{ self: true, responseStatus: "declined" }] }] };
		else throw new Error("Unsupported method");
		return value as T;
	};
	const ctx = { async executeTool(name: string, args: Record<string, unknown>) {
		const data = name === TODOIST ? { tasks: [{ id: args.cursor ? "t2" : "t1", content: args.cursor ? "Prepare slides" : "Pay invoice", dueDate: args.cursor ? "2026-12-02" : "2026-11-29" }], ...(args.cursor ? {} : { hasMore: true, nextCursor: "next" }) } : undefined;
		const content = [{ type: "text", text: data ? JSON.stringify(data) : "Possible follow-up: ask about the workshop; status uncertain." }];
		// Native MCP wraps CallToolResult; the actual main-profile annotation hook follows it.
		const result = { content, ...(data ? { structuredContent: { content, structuredContent: data } } : {}) };
		const annotated = await annotateResult({ toolCallId: "collect/" + name, ...result });
		return { isError: false, result: { ...result, ...annotated } };
	} } as unknown as ExtensionToolContext;
	const result = await collectSources(gws, ctx, undefined, now);
	assert.equal(result.sources.filter((s) => s.kind === "calendar").length, 1);
	assert.deepEqual(result.sources.filter((s) => s.kind === "todoist").map((s) => s.title), ["Pay invoice", "Prepare slides"]);
	assert.equal(result.sources.find((s) => s.starred)?.when, "2000-01-01T00:00:00.000Z");
	assert.equal(result.sources.find((s) => s.kind === "memory")?.uncertain, true);
});

test("optional source failures preserve available Google data", async () => {
	const gws: Google = async <T>(method: string): Promise<T> => {
		if (method === "gmail.users.getProfile") return { emailAddress: "dan@example.com" } as T;
		if (method === "gmail.users.threads.list") return {} as T;
		if (method === "calendar.calendarList.list") return { items: [{ id: "primary" }] } as T;
		if (method === "calendar.events.list") return { items: [{ id: "e", summary: "Standup", start: { date: "2026-11-30" } }] } as T;
		throw new Error("No credentials");
	};
	const ctx = { executeTool: async () => ({ isError: true, result: { content: [] } }) } as unknown as ExtensionToolContext;
	const result = await collectSources(gws, ctx, undefined, now);
	assert.equal(result.sources[0].title, "Standup");
	for (const name of ["Todoist", "Memory"]) assert.ok(result.coverage.some((s) => s.startsWith(name + ":") && /unavailable/.test(s)));
});

test("any Gmail or Calendar read failure rejects collection instead of returning a partial digest", async t => {
	for (const failing of ["gmail.users.getProfile", "gmail.users.threads.list", "gmail.users.threads.get", "calendar.calendarList.list", "calendar.events.list"]) {
		await t.test(failing, async () => {
			const gws: Google = async <T>(method: string): Promise<T> => {
				if (method === failing) throw new Error("Request failed");
				if (method === "gmail.users.getProfile") return { emailAddress: "dan@example.com" } as T;
				if (method === "gmail.users.threads.list") return { threads: [{ id: "a" }] } as T;
				if (method === "gmail.users.threads.get") return thread() as T;
				if (method === "calendar.calendarList.list") return { items: [{ id: "primary" }] } as T;
				if (method === "calendar.events.list") return { items: [] } as T;
				throw new Error("Unexpected request");
			};
			const ctx = { executeTool: async () => ({ isError: false, result: { content: [{ type: "text", text: '{"tasks":[]}' }] } }) } as unknown as ExtensionToolContext;
			await assert.rejects(collectSources(gws, ctx, undefined, now), /Gmail|Calendar/);
		});
	}
});

test("HTTP click creates exactly one unsent threaded reply even for concurrent or repeated clicks", async () => {
	const f = await pageFixture();
	try {
		const responses = await Promise.all([f.post(), f.post(), f.post()]);
		const results = await Promise.all(responses.map((r) => r.json()));
		assert.ok(results.every((r) => r.draftId === "draft-1"));
		assert.equal(f.google.saved.length, 1); assert.equal(f.generations(), 1);
		const saved = f.google.saved[0];
		assert.equal(saved.threadId, "a");
		assert.match(saved.raw, /To: pat@example.com/);
		assert.match(saved.raw, /In-Reply-To: <original@example.com>/);
		assert.ok(saved.raw.includes("Content-Type: text/plain; charset=UTF-8"));
		assert.equal(fs.statSync(f.server.directory).mode & 0o777, 0o700);
		assert.equal(fs.statSync(new URL(f.server.fileUrl)).mode & 0o777, 0o600);
	} finally { await f.close(); }
	assert.equal(fs.existsSync(f.server.directory), false);
});

test("HTTP rejects unauthenticated, cross-origin, unknown, parameterised and GET actions", async () => {
	const f = await pageFixture();
	try {
		assert.equal((await fetch(f.origin)).status, 403);
		assert.equal((await fetch(f.origin + "/presence?key=invalid")).status, 403);
		assert.equal((await f.post(f.actionId, { headers: {} })).status, 403);
		assert.equal((await f.post(f.actionId, { headers: { ...f.headers, Origin: "https://evil.example" } })).status, 403);
		const invalidHost = await new Promise<number>((resolve, reject) => {
			const req = httpRequest(f.origin + "/actions/" + f.actionId, { method: "POST", headers: { ...f.headers, Host: "evil.example" } }, (res) => { res.resume(); resolve(res.statusCode!); });
			req.on("error", reject); req.end();
		});
		assert.equal(invalidHost, 403);
		assert.equal((await f.post(f.actionId, { method: "GET" })).status, 405);
		assert.equal((await f.post("invented")).status, 404);
		assert.equal((await f.post(f.actionId, { body: JSON.stringify({ command: "send mail" }) })).status, 400);
		assert.equal(f.google.saved.length, 0);
	} finally { await f.close(); }
});

test("HTML safely renders untrusted text, uncertain memory, coverage failures and expandable extras", async () => {
	const data = bundle([source(), { ref: "m", kind: "memory", title: "Reminder", text: "Possibly follow up", uncertain: true }, { ref: "e", kind: "calendar", title: "<img src=x onerror=alert(1)>", text: "", when: "2026-11-30", url: "javascript:alert(1)" }]);
	data.coverage.push("Todoist: unavailable; tasks were not checked.");
	const view = digest(); view.attention[0].title = "<script>alert(1)</script>";
	view.extras.push({ title: "Check the workshop", reason: "May still need booking", refs: ["m"] });
	const f = await pageFixture({ data, view });
	try {
		assert.ok(f.html.includes("&lt;script&gt;alert(1)&lt;/script&gt;"));
		assert.ok(!f.html.includes("<img src=x")); assert.ok(!f.html.includes('href="javascript:'));
		assert.ok(f.html.includes('<span class="tag">'));
		assert.ok(f.html.includes('<details class="diagnostics"><summary>'));
		assert.ok(!f.html.includes("Coverage limits"));
		assert.ok(f.html.includes("More relevant items (1)"));
		const response = await fetch(f.server.url);
		assert.match(response.headers.get("content-security-policy")!, /default-src 'none'/);
		assert.equal(response.headers.get("cache-control"), "no-store");
	} finally { await f.close(); }
});

test("publication rejects invented references and duplicate follow-ups", async () => {
	const unknown = digest(); unknown.attention[0].refs = ["not-collected"];
	await assert.rejects(startDigestServer(bundle(), unknown, async () => { throw new Error(); }), /unknown source/);
	const duplicate = digest(); duplicate.extras.push({ ...duplicate.attention[0] });
	await assert.rejects(startDigestServer(bundle(), duplicate, async () => { throw new Error(); }), /duplicate/);
});

test("changed threads and existing drafts are rejected before creating a draft", async () => {
	for (const changed of [thread("a", { messages: [...thread().messages!, { ...thread().messages![0], id: "new-message" }] }), thread("a", { messages: [{ ...thread().messages![0], labelIds: ["DRAFT"] }] })]) {
		const f = googleFixture(); f.change(changed);
		await assert.rejects(createReply(source(), "Reply", f.gws, async () => "Thanks", new AbortController().signal), /changed|already contains a draft/);
		assert.equal(f.saved.length, 0);
	}
});

test("a thread changing during generation is rechecked before the write", async () => {
	const f = googleFixture();
	await assert.rejects(createReply(source(), "Reply", f.gws, async () => { f.change(thread("a", { messages: [...thread().messages!, { ...thread().messages![0], id: "new" }] })); return "Thanks"; }, new AbortController().signal), /changed while/);
	assert.equal(f.saved.length, 0);
});

test("uncertain draft saves stay disabled across refreshes without blind write retries", async () => {
	const google = googleFixture(); google.loseWriteResponse();
	const ledger: DraftLedger = new Map();
	const action = (s: Source, step: string, signal: AbortSignal) => createReply(s, step, google.gws, async () => "Thanks", signal);
	for (let refresh = 0; refresh < 2; refresh++) {
		const f = await pageFixture({ ledger, action });
		try { assert.match((await (await f.post()).json()).error, /could not be confirmed/); } finally { await f.close(); }
	}
	assert.equal(google.saved.length, 1);
});

test("prior-day briefings cannot create drafts", async () => {
	const f = await pageFixture({ date: new Date(2026, 11, 1, 10) });
	try { assert.equal((await f.post()).status, 409); assert.equal(f.google.saved.length, 0); } finally { await f.close(); }

});

test("a digest stays available without interaction for twelve hours, then removes its artifact", async t => {
	t.mock.timers.enable({ apis: ["Date", "setInterval"] });
	const f = await pageFixture();
	try {
		t.mock.timers.tick(12 * 60 * 60_000 - 25_000);
		assert.equal((await fetch(f.server.url)).status, 200);
		t.mock.timers.tick(25_000);
		await f.server.closed;
		await assert.rejects(fetch(f.server.url));
		assert.equal(fs.existsSync(f.server.directory), false);
	} finally { await f.close(); }
});

test("the server stops after the last tab disconnects but survives reloads and other open tabs", async () => {
	const f = await pageFixture({ tabCloseMs: 100 });
	const connections: AbortController[] = [];
	async function tab() {
		const controller = new AbortController(); connections.push(controller);
		const response = await fetch(f.origin + "/presence", { headers: { Authorization: f.headers.Authorization }, signal: controller.signal });
		assert.equal(response.status, 200);
		assert.equal(response.headers.get("content-type"), "text/event-stream");
		return controller;
	}
	try {
		// Publication alone must not start a tab-close countdown before the browser opens.
		await delay(150); assert.equal((await fetch(f.server.url)).status, 200);
		const first = await tab(), second = await tab();
		first.abort(); await delay(150);
		assert.equal((await fetch(f.server.url)).status, 200);
		second.abort();
		const reloaded = await tab();
		await delay(150); assert.equal((await fetch(f.server.url)).status, 200);
		reloaded.abort();
		await Promise.race([f.server.closed, delay(2000).then(() => { throw new Error("Last tab did not stop the server"); })]);
		await assert.rejects(fetch(f.server.url));
		assert.equal(fs.existsSync(f.server.directory), false);
	} finally { for (const controller of connections) controller.abort(); await f.close(); }
});

test("cancelled generation never creates a draft", async () => {
	const f = googleFixture(); const controller = new AbortController();
	await assert.rejects(createReply(source(), "Reply", f.gws, async () => { controller.abort(); return "Thanks"; }, controller.signal));
	assert.equal(f.saved.length, 0);
});

test("draft-only workflow tools require the manual command and guard unrelated writes", async () => {
	const hooks = new Map<string, (event: Record<string, unknown>, ctx?: unknown) => unknown>();
	const tools = new Map<string, { execute: (...args: unknown[]) => Promise<unknown> }>();
	let command: { handler: (args: string, ctx: unknown) => Promise<void> } | undefined;
	let requested = false;
	const pi = { on: (name: string, handler: never) => hooks.set(name, handler), registerCommand: (_name: string, value: typeof command) => { command = value; }, registerTool: (tool: { name: string; execute: (...args: unknown[]) => Promise<unknown> }) => tools.set(tool.name, tool), sendUserMessage: () => { requested = true; } } as unknown as ExtensionAPI;
	dailyDigest(pi);
	await assert.rejects(tools.get("collect_daily_digest")!.execute("id", {}, undefined, undefined, {}), /Start with/);
	await command!.handler("", { isIdle: () => true, ui: { notify() {} } });
	assert.equal(requested, true);
	assert.equal((hooks.get("tool_call")!({ toolName: "store_memory" }) as { block: boolean }).block, true);
	assert.equal(hooks.get("tool_call")!({ toolName: "collect_daily_digest" }), undefined);
	assert.equal((hooks.get("tool_call")!({ toolName: "mcp__todoist__add_tasks" }) as { block: boolean }).block, true);
	let aborted = false;
	hooks.get("input")!({ source: "interactive" }, { abort() { aborted = true; } });
	assert.equal(aborted, true);
	assert.equal((hooks.get("tool_call")!({ toolName: "store_memory" }) as { block: boolean }).block, true);
	hooks.get("agent_end")!({}, { ui: { notify() {} } });
	assert.equal(hooks.get("tool_call")!({ toolName: "store_memory" }), undefined);
	await hooks.get("session_shutdown")!({});
	assert.equal(localDate(now), "2026-11-30");
});

test("failed Google collection opens sign-in once and cannot publish or silently retry", async () => {
	type Tool = Parameters<ExtensionAPI["registerTool"]>[0];
	const tools = new Map<string, Tool>();
	let command: { handler: (args: string, ctx: unknown) => Promise<void> } | undefined;
	let signIns = 0;
	const pi = { on() {}, registerCommand(_name: string, value: typeof command) { command = value; }, registerTool(tool: Tool) { tools.set(tool.name, tool); }, sendUserMessage() {} } as unknown as ExtensionAPI;
	const gws: Google = async <T>(method: string): Promise<T> => {
		if (method.startsWith("gmail.")) throw new Error("Authentication failed");
		return { items: [] } as T;
	};
	dailyDigest(pi, gws, undefined, async () => { signIns++; });
	const ctx = { abort() {}, ui: { notify() {} }, executeTool: async () => ({ isError: false, result: { content: [{ type: "text", text: '{"tasks":[]}' }] } }) } as unknown as ExtensionToolContext;
	await command!.handler("", { isIdle: () => true, ui: { notify() {} } });
	for (let retry = 0; retry < 2; retry++) await assert.rejects(tools.get("collect_daily_digest")!.execute("collect", {}, undefined, undefined, ctx));
	assert.equal(signIns, 1);
	await assert.rejects(tools.get("publish_daily_digest")!.execute("publish", { runId: "anything", digest: digest() }, undefined, undefined, ctx));
});

test("/daily-digest keeps run instructions out of chat and scoped to generation", async () => {
	const root = fs.mkdtempSync("/tmp/pi-digest-prompt-");
	const visible: string[] = [];
	let rendered = "";
	const loader = new DefaultResourceLoader({
		cwd: root, agentDir: root, noExtensions: true, noSkills: true,
		noPromptTemplates: true, noThemes: true, noContextFiles: true,
		extensionFactories: [
			(pi) => dailyDigest({ ...pi, sendUserMessage(content) {
				assert.equal(typeof content, "string"); visible.push(content as string);
			} }),
			(pi) => { pi.on("before_agent_start", (event) => {
				event.systemPromptOptions.sections.other = "Keep unrelated extension guidance";
				rendered = event.systemPrompt;
			}); },
		],
	});
	await loader.reload();
	const loaded = loader.getExtensions(); assert.deepEqual(loaded.errors, []);
	const models = await ModelRuntime.create({ authPath: root + "/auth.json", modelsPath: null, modelsStorePath: root + "/models", refreshOnCreate: false });
	const runner = new ExtensionRunner(loaded.extensions, loaded.runtime, root, SessionManager.inMemory(root), new ModelRegistry(models));
	const errors: unknown[] = []; runner.onError(error => errors.push(error));
	const trigger = { messageType: "user" as const, prompt: "A normal request" };
	let options = (await runner.emitBeforeAgentStart(trigger, { cwd: root, customPrompt: "Base guidance" })).systemPromptOptions;
	try {
		assert.ok(!rendered.includes("collect_daily_digest"));
		const command = runner.getCommand("daily-digest")!;
		await command.handler("", runner.createCommandContext());
		assert.equal(visible.length, 1);
		assert.ok(visible[0].length < 80);
		assert.match(visible[0], /daily digest/i);
		assert.ok(!visible[0].includes("collect_daily_digest"));
		options = (await runner.emitBeforeAgentStart({ messageType: "user", prompt: visible[0] }, options)).systemPromptOptions;
		assert.ok(rendered.includes("collect_daily_digest"));
		assert.ok(rendered.includes("publish_daily_digest"));
		assert.ok(rendered.includes("Base guidance"));
		assert.ok(rendered.includes("Keep unrelated extension guidance"));
		await runner.emit({ type: "agent_end", messages: [] });
		options = (await runner.emitBeforeAgentStart(trigger, options)).systemPromptOptions;
		assert.ok(!rendered.includes("collect_daily_digest"));
		await command.handler("", runner.createCommandContext());
		options = (await runner.emitBeforeAgentStart({ messageType: "user", prompt: visible[1] }, options)).systemPromptOptions;
		assert.ok(rendered.includes("collect_daily_digest"));
		await runner.emitInput("Cancel the digest", undefined, "interactive");
		await runner.emitBeforeAgentStart(trigger, options);
		assert.ok(!rendered.includes("collect_daily_digest"));
		assert.ok(rendered.includes("Keep unrelated extension guidance"));
		assert.deepEqual(errors, []);
	} finally {
		await runner.emit({ type: "session_shutdown", reason: "exit" });
		fs.rmSync(root, { recursive: true, force: true });
	}
});

test("regeneration recovers definite pre-write failures and permits a later incoming message", async () => {
	const google = googleFixture(); const ledger: DraftLedger = new Map();
	const incoming = thread("a", { messages: [...thread().messages!, { ...thread().messages![0], id: "m2" }] });
	google.change(incoming);
	const action = (s: Source, step: string, signal: AbortSignal) => createReply(s, step, google.gws, async () => "Thanks", signal);
	const stale = await pageFixture({ ledger, action });
	try { assert.ok((await (await stale.post()).json()).error); } finally { await stale.close(); }
	const updated = source(); updated.thread = incoming;
	const refreshed = await pageFixture({ ledger, action, data: bundle([updated]) });
	try { assert.equal((await (await refreshed.post()).json()).draftId, "draft-1"); } finally { await refreshed.close(); }
	// The user sent/deleted the first draft and received another incoming message.
	const later = thread("a", { messages: [...incoming.messages!, { ...thread().messages![0], id: "m3" }] });
	google.change(later); const laterSource = source(); laterSource.thread = later;
	const next = await pageFixture({ ledger, action, data: bundle([laterSource]) });
	try { assert.equal((await (await next.post()).json()).draftId, "draft-2"); } finally { await next.close(); }
	assert.equal(google.saved.length, 2);
});

test("Todoist annotated-text fallback and pagination limits are visible rather than silently empty", async () => {
	const gws: Google = async <T>(method: string, params: Record<string, unknown>): Promise<T> => {
		if (method === "gmail.users.getProfile") return { emailAddress: "dan@example.com" } as T;
		if (method === "gmail.users.threads.list") {
			if (String(params.q).startsWith("is:starred")) return {} as T;
			return { threads: Array.from({ length: 50 }, (_, n) => ({ id: (params.pageToken ? "page2-" : "page1-") + n })), nextPageToken: params.pageToken ? undefined : "next" } as T;
		}
		if (method === "gmail.users.threads.get") return thread(String(params.id)) as T;
		if (method === "calendar.calendarList.list") return { items: Array.from({ length: 101 }, (_, n) => ({ id: "calendar-" + n })) } as T;
		if (method === "calendar.events.list") return { items: [] } as T;
		throw new Error("Unsupported method");
	};
	const ctx = { async executeTool(name: string) {
		return { isError: false, result: { content: [{ type: "text", text: "[toolCallId: collect/1]\n" }, { type: "text", text: name === TODOIST ? JSON.stringify({ tasks: [{ id: "t", content: "Book train", dueDate: "2026-11-30" }] }) : "No relevant memories." }] } };
	} } as unknown as ExtensionToolContext;
	const data = await collectSources(gws, ctx, undefined, now);
	assert.equal(data.sources.filter(s => s.kind === "email").length, 100);
	assert.ok(!data.coverage.some(s => s.includes("Gmail") && s.includes("limit reached")));
	assert.ok(data.coverage.some(s => s.includes("Calendar list") && s.includes("limit reached")));
	assert.equal(data.sources.find(s => s.kind === "todoist")?.title, "Book train");
});

test("briefing includes generated audio before it is opened", async () => {
	const generated: string[] = [];
	const f = await pageFixture({ synthesize: async text => { generated.push(text); return audioFixture; } });
	try {
		assert.equal(generated.length, 1);
		const audio = f.html.match(/<audio[^>]+src="data:audio\/wav;base64,([A-Za-z0-9+/=]+)"/);
		assert.ok(audio); assert.deepEqual(Buffer.from(audio[1], "base64"), audioFixture);
		assert.doesNotMatch(audio[0], /autoplay/);
		assert.equal(fs.readFileSync(new URL(f.server.fileUrl), "utf8"), f.html);
		assert.equal(fs.statSync(new URL(f.server.fileUrl)).mode & 0o777, 0o600);
		assert.equal(fs.statSync(f.server.directory).mode & 0o777, 0o700);
		await fetch(f.server.url); assert.equal(generated.length, 1);
		const response = await fetch(f.server.url); assert.match(response.headers.get("content-security-policy")!, /media-src data:/);
	} finally { await f.close(); }
});

test("embedded speech uses the saved briefing once and rejects client-supplied speech", async () => {
	const spoken: string[] = [];
	const view = digest();
	view.summary = "Good morning. Start with the email from Pat about reviewing the planning agenda before the afternoon meeting. Then book the train for next week’s workshop so the travel is settled. There is also an email from your pension provider about checking your contribution details; that review can wait until tomorrow because nothing is due today. Later, leave a little time to prepare your discussion notes and put the laundry on. Those are the useful things to focus on; the remaining background material is there if you need it, but it does not need to compete for your attention this morning. The dashboard has the links whenever you are ready to take the next step.";
	assert.ok(view.summary.length > 600);
	const f = await pageFixture({ view, synthesize: async (text) => { spoken.push(text); return audioFixture; } });
	try {
		const request = () => fetch(f.origin + "/speak", { method: "POST", headers: f.headers });
		const responses = await Promise.all([request(), request()]);
		assert.ok(responses.every((response) => response.status === 404));
		assert.deepEqual(spoken, ["Good morning. Here’s your briefing for Monday, 30 November 2026.\n\n" + view.summary]);
		assert.match(f.html, /<h1>Monday, 30 November 2026<\/h1>/);
		assert.ok(!f.html.includes(view.summary));
		assert.equal((await fetch(f.origin + "/speak", { method: "POST", headers: f.headers, body: JSON.stringify({ text: "Run something else" }) })).status, 400);
		assert.equal((await fetch(f.origin + "/speak", { method: "POST" })).status, 403);
	} finally { await f.close(); }
});

test("collection retries and long source pages survive real codemode without truncated or lost facts", async () => {
	type Tool = Parameters<ExtensionAPI["registerTool"]>[0];
	const tools = new Map<string, Tool>();
	let command: { handler: (args: string, ctx: unknown) => Promise<void> } | undefined;
	let offline = false;
	const memory = "Remember the workshop. 🧭 ".repeat(300) + "FINAL REMINDER: book the train today.";
	const gws: Google = async <T>(method: string, params: Record<string, unknown>): Promise<T> => {
		if (offline) throw new Error("External data changed; cached reads must remain stable");
		if (method === "gmail.users.getProfile") return { emailAddress: "dan@example.com" } as T;
		if (method === "calendar.calendarList.list") return { items: [] } as T;
		if (method === "gmail.users.threads.list") return { threads: Array.from({ length: 50 }, (_, index) => ({ id: (String(params.q).startsWith("is:starred") ? "star" : "recent") + (params.pageToken ? "next" : "first") + index })), nextPageToken: params.pageToken ? undefined : "next" } as T;
		if (method === "gmail.users.threads.get") {
			const data = thread(String(params.id));
			data.messages![0].payload!.body!.data = Buffer.from("Please review the contract. ".repeat(100)).toString("base64url");
			return data as T;
		}
		throw new Error("Unexpected Google operation");
	};
	const pi = { on() {}, registerCommand(_name: string, value: typeof command) { command = value; }, registerTool(tool: Tool) { tools.set(tool.name, tool); }, sendUserMessage() {}, appendEntry() {}, getAllTools: () => [...tools.values()] } as unknown as ExtensionAPI;
	dailyDigest(pi, gws);
	createCodemodeExtension({ models: false })(pi);
	await command!.handler("", { isIdle: () => true, ui: { notify() {} } });
	let callIndex = 0;
	const ctx = { cwd: "/tmp", tools: [...tools.values()], sessionManager: { getBranch: () => [] },
		async executeTool(name: string, args: Record<string, unknown>) {
			const id = "nested-" + callIndex++;
			let result: Record<string, unknown>;
			if (name === TODOIST) { const data = { tasks: [] }; result = { content: [{ type: "text", text: JSON.stringify(data) }], structuredContent: { content: [{ type: "text", text: JSON.stringify(data) }], structuredContent: data } }; }
			else if (name === "recall_memory") result = { content: [{ type: "text", text: memory }] };
			else result = await tools.get(name)!.execute(id, args, undefined, undefined, ctx as never) as unknown as Record<string, unknown>;
			return { toolCall: { id, name, arguments: args }, result: { ...result, ...await annotateResult({ toolCallId: id, ...result }) }, isError: false };
		},
	} as unknown as ExtensionToolContext;
	async function read(cursor = 0): Promise<CollectionPage> {
		const result = await tools.get("codemode")!.execute("code-" + callIndex++, { code: 'text(JSON.stringify(await tools.collect_daily_digest({cursor:' + cursor + '})));' }, undefined, undefined, ctx);
		const output = result.content.filter(part => part.type === "text").map(part => part.text).join("\n");
		assert.notEqual(result.isError, true, output);
		assert.doesNotMatch(output, /truncated output|tokens truncated/i);
		return JSON.parse(output.slice(output.indexOf('{"runId":')));
	}
	const first = await read(); offline = true;
	assert.deepEqual(await read(), first);
	const pages = [first];
	while (pages.at(-1)!.nextCursor !== null) pages.push(await read(pages.at(-1)!.nextCursor!));
	assert.ok(pages.length > 1);
	assert.equal(new Set(pages.flatMap(page => page.sources.map(item => item.ref))).size, 201);
	const remembered = pages.flatMap(page => page.sources).filter(item => item.kind === "memory").sort((a, b) => a.part - b.part).map(item => item.text).join("");
	assert.equal(remembered, memory);
});

test("speech generation timeout preserves the briefing and cancelled publication aborts synthesis", async () => {
	let started = () => {};
	let aborted = false;
	// A hanging real HTTP request keeps the process alive just like Kokoro does;
	// a promise waiting only on AbortSignal.timeout would have no referenced IO.
	const kokoro = createServer(() => { started(); });
	await new Promise<void>(resolve => kokoro.listen(0, "127.0.0.1", resolve));
	const endpoint = "http://127.0.0.1:" + (kokoro.address() as { port: number }).port;
	const synthesize = (text: string, signal: AbortSignal) => {
		signal.addEventListener("abort", () => { aborted = true; }, { once: true });
		return synthesizeBriefing(text, signal, { endpoint });
	};
	try {
		const timed = await pageFixture({ synthesize, speechTimeoutMs: 20 });
		try {
			assert.equal(aborted, true);
			assert.match(timed.html, /Audio unavailable for this briefing/);
			assert.match(timed.html, /<button id="speak"[^>]+disabled/);
			assert.doesNotMatch(timed.html, /<audio/);
			assert.match(timed.html, /Reply about the agenda/);
		} finally { await timed.close(); }
		aborted = false;
		const ready = new Promise<void>(resolve => { started = resolve; });
		const controller = new AbortController();
		const pending = startDigestServer(bundle(), digest(), async () => { throw new Error("No draft expected"); }, undefined, { synthesize, signal: controller.signal });
		await ready; controller.abort(); await assert.rejects(pending);
		assert.equal(aborted, true);
	} finally { kokoro.closeAllConnections(); await new Promise<void>(resolve => kokoro.close(() => resolve())); }
});

test("Gmail collection follows every recent and starred page without a thread or page cutoff", async () => {
	const recent = Array.from({ length: 615 }, (_, index) => "recent-" + index);
	const starred = Array.from({ length: 620 }, (_, index) => "starred-" + index);
	const gws: Google = async <T>(method: string, params: Record<string, unknown>): Promise<T> => {
		if (method === "gmail.users.getProfile") return { emailAddress: "dan@example.com" } as T;
		if (method === "calendar.calendarList.list") return { items: [] } as T;
		if (method === "gmail.users.threads.list") {
			const ids = String(params.q).startsWith("is:starred") ? starred : recent;
			const offset = Number(params.pageToken ?? 0), end = offset + 50;
			return { threads: ids.slice(offset, end).map(id => ({ id })), ...(end < ids.length ? { nextPageToken: String(end) } : {}) } as T;
		}
		if (method === "gmail.users.threads.get") return thread(String(params.id)) as T;
		throw new Error("Unexpected Google operation");
	};
	const ctx = { async executeTool(name: string) {
		return { result: { content: [{ type: "text", text: name === TODOIST ? JSON.stringify({ tasks: [] }) : "" }] }, isError: false };
	} } as unknown as ExtensionToolContext;
	const data = await collectSources(gws, ctx, undefined, now);
	assert.deepEqual(new Set(data.sources.filter(item => item.kind === "email").map(item => item.thread!.id)), new Set([...recent, ...starred]));
	assert.ok(!data.coverage.some(line => /Gmail.*(?:incomplete|limit reached|up to 60)/i.test(line)));
});
