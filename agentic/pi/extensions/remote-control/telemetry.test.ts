import assert from "node:assert/strict";
import test from "node:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { createLatencyLog, LatencyTelemetry, type LatencyRecord } from "./telemetry.ts";

test("timing records separate observed submission, preflight and first stream deltas for each request", () => {
	const records: LatencyRecord[] = [];
	let now = 0;
	const telemetry = new LatencyTelemetry(record => records.push(record), () => now);
	telemetry.input("interactive", false);
	now = 40; telemetry.preflight();
	now = 65; telemetry.request();
	now = 80; telemetry.delta("start");
	now = 170; telemetry.delta("thinking_delta");
	now = 180; telemetry.delta("text_delta");
	now = 200; telemetry.request();
	now = 240; telemetry.delta("toolcall_delta");
	assert.deepEqual(records.map(record => record.stage), ["submit_observed", "preflight_reached", "request_prepared", "first_stream_delta", "request_prepared", "first_stream_delta"]);
	assert.equal(records[1].elapsedMs, 40);
	assert.equal(records[3].elapsedMs, 105);
	assert.equal(records[5].elapsedMs, 40);
	assert.equal(records[0].submission, records[1].submission);
	assert.notEqual(records[2].request, records[4].request);
});


test("queued and ambiguous submissions are never attributed to an earlier run", () => {
	const records: LatencyRecord[] = [];
	const telemetry = new LatencyTelemetry(record => records.push(record));
	telemetry.input("interactive", false); telemetry.preflight(); telemetry.request();
	telemetry.input("extension", true); telemetry.settled(); telemetry.preflight();
	const preflights = records.filter(record => record.stage === "preflight_reached");
	assert.ok(preflights[0].submission);
	assert.equal(preflights[1].submission, undefined);
	telemetry.reset(); telemetry.input("interactive", false); telemetry.input("rpc", false); telemetry.preflight();
	assert.equal(records.at(-1)?.submission, undefined);
	telemetry.reset(); telemetry.input("interactive", false); telemetry.preflight(false);
	assert.equal(records.at(-1)?.submission, undefined);
});

test("provider retry attempts separate header preparation, response and the first parsed event", () => {
	const records: LatencyRecord[] = [];
	let now = 0;
	const telemetry = new LatencyTelemetry(record => records.push(record), () => now);
	telemetry.request(); telemetry.headers();
	now = 40; telemetry.response(429);
	now = 100; telemetry.headers();
	now = 180; telemetry.response(200);
	now = 190; telemetry.providerEvent(); telemetry.providerEvent();
	const responses = records.filter(record => record.stage === "provider_response");
	assert.deepEqual(responses.map(record => [record.status, record.elapsedMs]), [[429, 40], [200, 80]]);
	assert.notEqual(responses[0].attempt, responses[1].attempt);
	const events = records.filter(record => record.stage === "first_provider_event");
	assert.equal(events.length, 1);
	assert.equal(events[0].elapsedMs, 90);
	assert.equal(events[0].attempt, responses[1].attempt);
});

test("telemetry stores metadata only with private permissions and logging failures do not affect callers", async t => {
	const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-latency-log-"));
	t.after(() => fs.rmSync(root, { recursive: true, force: true }));
	const instance = randomUUID(), directory = path.join(root, "latency");
	const log = createLatencyLog(directory, instance);
	log.write({ stage: "submit_observed", trace: randomUUID(), atMs: 1, prompt: "PRIVATE", headers: { authorization: "PRIVATE" }, payload: "PRIVATE" } as LatencyRecord);
	await log.flush();
	const text = fs.readFileSync(path.join(directory, instance + ".jsonl"), "utf8");
	assert.ok(!text.includes("PRIVATE"));
	assert.ok(!text.includes(root));
	assert.equal(fs.statSync(directory).mode & 0o777, 0o700);
	assert.equal(fs.statSync(path.join(directory, instance + ".jsonl")).mode & 0o777, 0o600);
	const failed = createLatencyLog(path.join(root, "not-a-directory"), randomUUID());
	fs.writeFileSync(path.join(root, "not-a-directory"), "blocked");
	failed.write({ stage: "submit_observed", trace: randomUUID(), atMs: 1 });
	await failed.flush();
	const telemetry = new LatencyTelemetry(() => { throw new Error("Unavailable sink"); });
	assert.doesNotThrow(() => { telemetry.input("PRIVATE", false); telemetry.preflight(); telemetry.request(); telemetry.delta("text_delta"); });
});
