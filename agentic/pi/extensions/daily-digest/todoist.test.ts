import assert from "node:assert/strict";
import { test } from "node:test";
import * as fs from "node:fs";
import { setTimeout as delay } from "node:timers/promises";
import { reconcileTodoist, type CompareTasks } from "./todoist.ts";
import type { Bundle, Digest } from "./digest.ts";

const date = new Date("2026-12-01T09:00:00Z");
function fixture() {
	const directory = fs.mkdtempSync("/tmp/pi-digest-tasks-");
	const bundle: Bundle = { runId: "fixture", date: "2026-12-01", timezone: "Europe/Copenhagen", created: date.toISOString(), sources: [{ ref: "s1", key: "email:me/thread/message1", since: "2026-11-30T09:00:00Z", kind: "email", title: "Agenda", text: "Pat requested agenda feedback", url: "https://mail.google.com/mail/u/0/#all/thread" }], coverage: [] };
	const digest: Digest = { summary: "Pat emailed about the agenda. Send your comments today.", attention: [{ title: "Review agenda", reason: "Pat needs your feedback", refs: ["s1"], todoistTask: "Send Pat agenda feedback" }], preparation: [], extras: [] };
	type Task = { id: string; content: string; description?: string; dueDate?: string; completedAt?: string; responsibleUid?: string };
	const active: Task[] = [], completed: Task[] = [], added: Record<string, string>[] = [];
	let lose = false, reject = false, offline = false, ambiguous = false;
	const compare: CompareTasks = async (candidates, tasks) => Object.fromEntries(candidates.map(candidate => {
		const equivalents = new Set(["Review Pat’s proposed meeting agenda", "Send Pat agenda feedback", "Reply to Pat with meeting agenda comments"]);
		const match = tasks.find(task => equivalents.has(candidate.content) && equivalents.has(task.content));
		return [candidate.id, match ? { state: "same", taskId: match.id } : { state: ambiguous ? "uncertain" : "absent" }];
	}));
	const deps = { directory, now: () => date, compare, async executeTool(name: string, args: Record<string, unknown>) {
		if (offline) throw new Error("Unavailable");
		let data: unknown;
		if (name.endsWith("user_info")) data = { userId: "me" };
		else if (name.endsWith("find_tasks") || name.endsWith("find_completed_tasks")) {
			const items = name.endsWith("find_completed_tasks") ? completed.filter(task => !args.responsibleUser || task.responsibleUid === args.responsibleUser) : active;
			const offset = Number(args.cursor ?? 0), limit = Number(args.limit);
			data = { tasks: items.slice(offset, offset + limit), hasMore: offset + limit < items.length, ...(offset + limit < items.length ? { nextCursor: String(offset + limit) } : {}) };
		} else if (name.endsWith("add_tasks")) {
			const request = (args.tasks as Record<string, string>[])[0]; added.push(request);
			await delay(5);
			if (reject) data = { tasks: [], successCount: 0, failureCount: 1, totalRequested: 1, failures: [{ item: request.content, error: "Rejected" }] };
			else {
				const task = { id: "created" + added.length, content: request.content, description: request.description, dueDate: request.dueString }; active.push(task);
				if (lose) throw new Error("Lost acknowledgement after write");
				data = { tasks: [task], successCount: 1, failureCount: 0, totalRequested: 1, failures: [] };
			}
		} else throw new Error("Unexpected Todoist operation");
		return { isError: false, result: { content: [{ type: "text" as const, text: "[toolCallId: fixture]\n" + JSON.stringify(data) }], structuredContent: { structuredContent: data } }, toolCall: { id: "fixture", name, arguments: args } };
	} };
	return { bundle, digest, active, completed, added, deps, lose() { lose = true; }, reject(value = true) { reject = value; }, offline() { offline = true; }, ambiguous() { ambiguous = true; }, run: () => reconcileTodoist(bundle, digest, deps, new AbortController().signal), close() { fs.rmSync(directory, { recursive: true, force: true }); } };
}

test("automatic tasks are due on the captured local date and survive reruns, wording changes and completion", async () => {
	const f = fixture();
	try {
		assert.equal((await f.run())[0].status, "created");
		assert.equal(f.added[0].dueString, "2026-12-01"); assert.equal(f.added[0].projectId, "inbox");
		assert.match(f.added[0].description, /daily-digest:[a-f0-9]{64}/);
		f.digest.attention[0].todoistTask = "Reply to Pat with meeting agenda comments";
		f.active.length = 0; // A user completed or deleted it; local provenance still suppresses recreation.
		assert.equal((await f.run())[0].status, "existing");
		assert.equal(f.added.length, 1);
		f.bundle.sources.push({ ...f.bundle.sources[0], ref: "s2", key: "email:me/related/message2" });
		f.digest.attention[0].refs = ["s1", "s2"]; await f.run();
		f.digest.attention[0].refs = ["s2"]; assert.equal((await f.run())[0].status, "existing");
		assert.equal(f.added.length, 1);
	} finally { f.close(); }
});

test("duplicate screening covers paginated backlog, paraphrases and completed tasks", async () => {
	for (const state of ["active", "completed"] as const) {
		const f = fixture();
		try {
			const items = state === "active" ? f.active : f.completed;
			for (let index = 0; index < 205; index++) items.push({ id: "unrelated" + index, content: "Unrelated task " + index, ...(state === "completed" ? { completedAt: "2026-11-30T12:00:00Z" } : {}) });
			items.push({ id: "already", content: "Review Pat’s proposed meeting agenda", ...(state === "completed" ? { completedAt: "2026-12-01T07:00:00Z" } : {}) });
			const result = await f.run(); assert.equal(result[0].status, "existing"); assert.equal(result[0].taskId, "already"); assert.equal(f.added.length, 0);
		} finally { f.close(); }
	}
});

test("concurrent digest publishers and lost acknowledgements never blindly retry writes", async () => {
	const f = fixture();
	try {
		f.lose(); await Promise.all([f.run(), f.run()]); assert.equal(f.added.length, 1);
		f.active.length = 0; // Even if reconciliation cannot see the uncertain write, do not resend it.
		assert.equal((await f.run())[0].status, "uncertain"); assert.equal(f.added.length, 1);
	} finally { f.close(); }
});

test("confirmed rejection can retry, while uncertainty or unavailable inventory creates nothing", async () => {
	const f = fixture();
	try { f.reject(); assert.equal((await f.run())[0].status, "failed"); f.reject(false); assert.equal((await f.run())[0].status, "created"); assert.equal(f.added.length, 2); } finally { f.close(); }
	for (const mode of ["offline", "ambiguous"] as const) {
		const f = fixture();
		try { if (mode === "ambiguous") f.active.push({ id: "other", content: "Possibly related" }); f[mode](); assert.equal((await f.run())[0].status, "skipped"); assert.equal(f.added.length, 0); } finally { f.close(); }
	}
});

test("two cards for the same obligation create only one task, including paraphrases", async () => {
	for (const title of ["Send Pat agenda feedback", "Reply to Pat with meeting agenda comments"]) {
		const f = fixture();
		try {
			f.bundle.sources.push({ ...f.bundle.sources[0], ref: "s2", key: "email:me/another-thread/message" });
			f.digest.attention.push({ ...f.digest.attention[0], refs: ["s2"], todoistTask: title });
			const result = await f.run();
			assert.equal(f.added.length, 1); assert.deepEqual(result.map(outcome => outcome.status), ["created", "existing"]);
			assert.equal(result[0].taskId, result[1].taskId);
		} finally { f.close(); }
	}
});

test("invalid, stale, memory-only and already-Todoist findings cannot create new tasks", async () => {
	const f = fixture();
	try {
		f.digest.attention[0].refs = ["unknown"]; await assert.rejects(f.run()); assert.equal(f.added.length, 0);
		f.digest.attention[0].refs = ["s1"]; f.bundle.date = "2026-11-30"; assert.equal((await f.run())[0].status, "skipped");
		f.bundle.date = "2026-12-01"; f.bundle.sources[0].kind = "memory"; assert.equal((await f.run())[0].status, "skipped");
		f.bundle.sources[0].kind = "todoist"; f.bundle.sources[0].key = "todoist:original"; assert.equal((await f.run())[0].taskId, "original");
		assert.equal(f.added.length, 0);
	} finally { f.close(); }
});
