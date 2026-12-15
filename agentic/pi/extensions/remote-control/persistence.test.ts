import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { captureDelivery, PersistenceVerifier } from "./persistence.ts";

function fixture(t: TestContext) {
	const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-persistence-"));
	const file = path.join(root, "session.jsonl");
	fs.writeFileSync(file, "");
	t.after(() => fs.rmSync(root, { recursive: true, force: true }));
	return { file, verifier: new PersistenceVerifier(), append: (value: string) => fs.appendFileSync(file, value) };
}
const record = (id: string, role = "user", prefix = "") => JSON.stringify({ type: "message", message: { role, content: [{ type: "text", text: prefix + '<!-- pi-remote-command:' + id + ' -->\nInput æ🌍' }] } }) + "\n";

test("only complete native user records after injection capture confirm pending commands", async t => {
	const app = fixture(t);
	const id = randomUUID();
	app.append(record(id));
	const pending = [{ id, delivery: await captureDelivery(app.file, "session") }];
	app.append(record(id, "assistant") + record(id, "user", "Quoted: "));
	assert.deepEqual((await app.verifier.verify(pending)).persisted, []);
	const valid = record(id);
	app.append(valid.slice(0, -1));
	assert.deepEqual((await app.verifier.verify(pending)).persisted, []);
	app.append("\n");
	assert.deepEqual((await app.verifier.verify(pending)).persisted, [id]);
	assert.deepEqual((await app.verifier.verify(pending)).persisted, [id]);
});


test("large resumed histories are skipped and pending commands share one suffix read", async t => {
	const app = fixture(t);
	const handle = fs.openSync(app.file, "r+");
	fs.ftruncateSync(handle, 111_000_000);
	fs.writeSync(handle, "\n", 111_000_000 - 1);
	fs.closeSync(handle);
	assert.equal((await app.verifier.verify([])).bytesRead, 0);
	const first = randomUUID(), second = randomUUID();
	const delivery = await captureDelivery(app.file, "session");
	const pending = [first, second].map(id => ({ id, delivery }));
	const suffix = record(first) + record(second);
	app.append(suffix);
	const result = await app.verifier.verify(pending);
	assert.deepEqual(result.persisted, [first, second]);
	assert.equal(result.bytesRead, Buffer.byteLength(suffix));
	assert.equal((await app.verifier.verify(pending)).bytesRead, 0);
	const resumed = new PersistenceVerifier();
	assert.deepEqual((await resumed.verify(JSON.parse(JSON.stringify(pending)))).persisted, [first, second]);
});

test("queued commands stay unconfirmed until consumed, including newly pending commands between checks", async t => {
	const app = fixture(t);
	const first = randomUUID(), second = randomUUID();
	const pending = [{ id: first, delivery: await captureDelivery(app.file, "session") }];
	assert.deepEqual((await app.verifier.verify(pending)).persisted, []);
	app.append(record(first));
	const secondDelivery = await captureDelivery(app.file, "session");
	assert.deepEqual((await app.verifier.verify(pending)).persisted, [first]);
	pending.push({ id: second, delivery: secondDelivery });
	assert.deepEqual((await app.verifier.verify(pending)).persisted, [first]);
	const suffix = record(second);
	app.append(suffix);
	const result = await app.verifier.verify(pending);
	assert.deepEqual(result.persisted, [first, second]);
	assert.equal(result.bytesRead, Buffer.byteLength(suffix));
});

test("missing, replaced and truncated histories cannot confirm a delivery", async t => {
	for (const action of ["missing", "replace", "truncate"] as const) {
		const app = fixture(t), id = randomUUID();
		app.append(record(randomUUID()));
		const pending = [{ id, delivery: await captureDelivery(app.file, "session") }];
		if (action === "missing") fs.unlinkSync(app.file);
		if (action === "replace") { fs.renameSync(app.file, app.file + ".old"); app.append(record(id)); }
		if (action === "truncate") fs.truncateSync(app.file, 0);
		assert.deepEqual((await app.verifier.verify(pending)).persisted, []);
	}
});

test("malformed records and split UTF-8 do not invent or lose receipts", async t => {
	const app = fixture(t), id = randomUUID();
	const pending = [{ id, delivery: await captureDelivery(app.file, "session") }];
	app.append("invalid JSON\n");
	const bytes = Buffer.from(record(id));
	const split = bytes.indexOf(Buffer.from("🌍")) + 1;
	fs.appendFileSync(app.file, bytes.subarray(0, split));
	assert.deepEqual((await app.verifier.verify(pending)).persisted, []);
	fs.appendFileSync(app.file, bytes.subarray(split));
	assert.deepEqual((await app.verifier.verify(pending)).persisted, [id]);
});


test("cached confirmation is not acknowledged after its native file disappears", async t => {
	const app = fixture(t), id = randomUUID();
	const pending = [{ id, delivery: await captureDelivery(app.file, "session") }];
	app.append(record(id));
	assert.deepEqual((await app.verifier.verify(pending)).persisted, [id]);
	fs.unlinkSync(app.file);
	assert.deepEqual((await app.verifier.verify(pending)).persisted, []);
});
