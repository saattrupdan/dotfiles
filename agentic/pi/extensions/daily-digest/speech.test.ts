import assert from "node:assert/strict";
import { test } from "node:test";
import * as fs from "node:fs/promises";
import { createServer } from "node:http";
import { speakBriefing } from "./speech.ts";
import { digestDateLabel, localDate } from "./digest.ts";

function wav(value: number): Buffer {
	const data = Buffer.alloc(48); data.write("RIFF"); data.writeUInt32LE(40, 4); data.write("WAVEfmt ", 8);
	data.writeUInt32LE(16, 16); data.writeUInt16LE(1, 20); data.writeUInt16LE(1, 22); data.writeUInt32LE(24000, 24);
	data.writeUInt32LE(48000, 28); data.writeUInt16LE(2, 32); data.writeUInt16LE(16, 34); data.write("data", 36); data.writeUInt32LE(4, 40);
	data.writeInt16LE(value, 44); data.writeInt16LE(value, 46); return data;
}

test("speech inserts one second after greeting and between topics, not between sentences", async () => {
	const inputs: string[] = []; let played = "";
	const server = createServer(async (req, res) => {
		let body = ""; for await (const part of req) body += part;
		const request = JSON.parse(body); inputs.push(request.input); assert.equal(request.voice, "bf_lily");
		res.writeHead(200, { "Content-Type": "audio/wav" }); res.end(wav(inputs.length * 100));
	});
	await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
	const address = server.address() as { port: number };
	try {
		await speakBriefing("Good morning. Tuesday, 1 December 2026.\n\nPat emailed about the agenda. Send your feedback today.\n\nPut the laundry on later.", new AbortController().signal, {
			endpoint: "http://127.0.0.1:" + address.port,
			async play(file) {
				played = file; const audio = await fs.readFile(file);
				assert.equal((await fs.stat(file)).mode & 0o777, 0o600);
				assert.equal(audio.readUInt32LE(40), 12 + 96_000);
				assert.equal(audio.readInt16LE(44), 100);
				assert.ok(audio.subarray(48, 48 + 48_000).equals(Buffer.alloc(48_000)));
				assert.equal(audio.readInt16LE(48 + 48_000), 200);
				assert.ok(audio.subarray(52 + 48_000, 52 + 96_000).equals(Buffer.alloc(48_000)));
				assert.equal(audio.readInt16LE(52 + 96_000), 300);
			},
		});
		assert.deepEqual(inputs, ["Good morning. Tuesday, 1 December 2026.", "Pat emailed about the agenda. Send your feedback today.", "Put the laundry on later."]);
		await assert.rejects(fs.access(played));
	} finally { await new Promise<void>(resolve => server.close(() => resolve())); }
});

test("incomplete synthesis never plays a partial briefing", async () => {
	let count = 0, played = false;
	const server = createServer((_req, res) => { res.writeHead(++count === 1 ? 200 : 503, { "Content-Type": "audio/wav" }); res.end(wav(200)); });
	await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
	try {
		await assert.rejects(speakBriefing("Greeting\n\nOne item", new AbortController().signal, { endpoint: "http://127.0.0.1:" + (server.address() as { port: number }).port, play: async () => { played = true; } }));
		assert.equal(played, false);
	} finally { server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve())); }
});

test("weekday and full date are calendar-correct across local midnight and DST", () => {
	assert.equal(digestDateLabel({ date: "2027-01-01" }), "Friday, 1 January 2027");
	assert.equal(digestDateLabel({ date: "2026-03-29" }), "Sunday, 29 March 2026");
	assert.equal(localDate(new Date("2026-12-31T23:30:00Z"), "Europe/Copenhagen"), "2027-01-01");
	assert.equal(localDate(new Date("2027-01-01T00:30:00Z"), "America/Los_Angeles"), "2026-12-31");
});
