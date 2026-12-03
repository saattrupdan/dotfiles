import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import * as fs from "node:fs";
import path from "node:path";
import timers from "node:timers/promises";
import { google } from "./google.ts";

function cli(t: TestContext, error: { code: number; reason: string }, alwaysFail = false) {
	const directory = fs.mkdtempSync("/tmp/pi-gws-retry-");
	const count = path.join(directory, "count");
	fs.writeFileSync(path.join(directory, "gws"), "#!" + process.execPath + "\n" + `
const fs=require('node:fs');
const file=${JSON.stringify(count)};
const count=fs.existsSync(file)?Number(fs.readFileSync(file,'utf8'))+1:1;
fs.writeFileSync(file,String(count));
if(count===1||${alwaysFail}) { console.log(JSON.stringify({error:${JSON.stringify(error)}})); process.exitCode=1; }
else console.log(JSON.stringify({emailAddress:'fixture@example.test'}));
`, { mode: 0o700 });
	const previous = process.env.PATH;
	process.env.PATH = directory + path.delimiter + previous;
	t.after(() => { process.env.PATH = previous; fs.rmSync(directory, { recursive: true, force: true }); });
	return () => Number(fs.readFileSync(count, "utf8"));
}

test("Google reads recover from a temporary per-minute quota rejection", async t => {
	cli(t, { code: 403, reason: "rateLimitExceeded" });
	// Advance only the cooldown, not the real child process or its timeout.
	t.mock.method(timers, "setTimeout", async () => undefined);
	assert.deepEqual(await google("gmail.users.getProfile", { userId: "me" }), { emailAddress: "fixture@example.test" });
});

test("persistent Google throttling is bounded and draft creation is never replayed", async t => {
	t.mock.method(timers, "setTimeout", async () => undefined);
	await t.test("read retries only once", async child => {
		const calls = cli(child, { code: 429, reason: "rateLimitExceeded" }, true);
		await assert.rejects(google("calendar.calendarList.list", {}));
		assert.equal(calls(), 2);
	});
	await t.test("an ambiguous draft save is not retried", async child => {
		const calls = cli(child, { code: 403, reason: "rateLimitExceeded" }, true);
		await assert.rejects(google("gmail.users.drafts.create", { userId: "me" }, { message: { raw: "fixture" } }));
		assert.equal(calls(), 1);
	});
});

test("Google permission failures do not trigger quota retries", async t => {
	const calls = cli(t, { code: 403, reason: "forbidden" }, true);
	t.mock.method(timers, "setTimeout", async () => undefined);
	await assert.rejects(google("gmail.users.getProfile", { userId: "me" }));
	assert.equal(calls(), 1);
});

test("cancelling quota cooldown prevents another Google request", async t => {
	const calls = cli(t, { code: 403, reason: "rateLimitExceeded" });
	let started!: () => void;
	const cooling = new Promise<void>(resolve => { started = resolve; });
	t.mock.method(timers, "setTimeout", (_ms: number, _value: unknown, options: { signal: AbortSignal }) => {
		started();
		return new Promise((_resolve, reject) => {
			if (options.signal.aborted) reject(options.signal.reason);
			else options.signal.addEventListener("abort", () => reject(options.signal.reason), { once: true });
		});
	});
	const controller = new AbortController();
	const pending = google("gmail.users.getProfile", { userId: "me" }, undefined, controller.signal);
	await cooling; controller.abort();
	await assert.rejects(pending);
	assert.equal(calls(), 1);
});
