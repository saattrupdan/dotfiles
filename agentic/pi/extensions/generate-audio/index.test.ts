import assert from "node:assert/strict";
import { access, readFile, stat } from "node:fs/promises";
import { createServer, type RequestListener } from "node:http";
import path from "node:path";
import { test, type TestContext } from "node:test";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import registerAudio from "./index.ts";

function wav(): Buffer {
	const audio = Buffer.alloc(48);
	audio.write("RIFF"); audio.writeUInt32LE(40, 4); audio.write("WAVEfmt ", 8);
	audio.writeUInt32LE(16, 16); audio.writeUInt16LE(1, 20); audio.writeUInt16LE(1, 22);
	audio.writeUInt32LE(24_000, 24); audio.writeUInt32LE(48_000, 28);
	audio.writeUInt16LE(2, 32); audio.writeUInt16LE(16, 34);
	audio.write("data", 36); audio.writeUInt32LE(4, 40);
	return audio;
}

async function setup(t: TestContext, exec: ExtensionAPI["exec"], handler?: RequestListener) {
	const requests: unknown[] = [];
	const server = createServer(handler ?? (async (req, res) => {
		let body = ""; for await (const chunk of req) body += chunk;
		requests.push(JSON.parse(body));
		res.writeHead(200, { "Content-Type": "audio/wav" }); res.end(wav());
	}));
	await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
	t.after(async () => {
		server.closeAllConnections();
		await new Promise<void>(resolve => server.close(() => resolve()));
	});
	const port = (server.address() as { port: number }).port;
	const realFetch = globalThis.fetch;
	// Redirect the fixed localhost endpoint to a real ephemeral HTTP server.
	t.mock.method(globalThis, "fetch", (url: string, init?: RequestInit) => {
		assert.equal(url, "http://127.0.0.1:8082/v1/audio/speech");
		return realFetch(`http://127.0.0.1:${port}/v1/audio/speech`, init);
	});
	let tool!: Parameters<ExtensionAPI["registerTool"]>[0];
	registerAudio({ registerTool: value => { tool = value; }, exec } as ExtensionAPI);
	assert.equal(tool.name, "generate_audio");
	const ctx = { ui: { setWorkingMessage() {} } } as unknown as ExtensionContext;
	return { requests, run: (params = { text: "Hello from Lily." } as { text: string; speed?: number }, signal?: AbortSignal) => tool.execute("audio", params, signal, undefined, ctx) };
}

const success = { code: 0, stdout: "", stderr: "", killed: false };

test("speaks the supplied text with Lily, privately plays once and deletes all audio", async t => {
	let played = "";
	const state = await setup(t, async (command, args) => {
		assert.equal(command, "/usr/bin/afplay");
		assert.equal(args.length, 1); played = args[0];
		assert.deepEqual(await readFile(played), wav());
		assert.equal((await stat(played)).mode & 0o777, 0o600);
		assert.equal((await stat(path.dirname(played))).mode & 0o777, 0o700);
		return success;
	});
	const result = await state.run({ text: "Hello from Lily." });
	assert.notEqual(result.isError, true);
	assert.deepEqual(state.requests, [{ model: "kokoro", input: "Hello from Lily.", voice: "bf_lily", speed: 1, response_format: "wav" }]);
	assert.doesNotMatch(JSON.stringify(result), /speech\.wav|file:\/\//);
	await assert.rejects(access(path.dirname(played)));
});

test("honours a requested speech speed", async t => {
	const state = await setup(t, async () => success);
	assert.notEqual((await state.run({ text: "Take your time.", speed: 0.75 })).isError, true);
	assert.equal((state.requests[0] as { speed: number }).speed, 0.75);
});

test("rejects invalid text, speed and pre-cancelled work without synthesis or playback", async t => {
	const state = await setup(t, async () => assert.fail("Must not play"));
	for (const params of [{ text: "  " }, { text: "x".repeat(10_001) }, ...[0.4, 2.1, NaN].map(speed => ({ text: "Hello", speed }))]) {
		assert.equal((await state.run(params)).isError, true);
	}
	assert.equal((await state.run({ text: "Hello" }, AbortSignal.abort())).isError, true);
	assert.deepEqual(state.requests, []);
});

test("unavailable or invalid synthesis never plays audio", async t => {
	for (const kind of ["http", "type", "truncated", "too-large", "connection"]) {
		await t.test(kind, async child => {
			const state = await setup(child, async () => assert.fail("Must not play bad audio"), (req, res) => {
				req.resume();
				if (kind === "connection") { req.socket.destroy(); return; }
				res.writeHead(kind === "http" ? 503 : 200, { "Content-Type": kind === "type" ? "application/json" : "audio/wav" });
				res.end(kind === "too-large" ? Buffer.alloc(32_000_001) : kind === "truncated" ? wav().subarray(0, 46) : wav());
			});
			assert.equal((await state.run()).isError, true);
		});
	}
});

test("playback failure deletes audio and permits a later request", async t => {
	const files: string[] = [];
	const state = await setup(t, async (_command, args) => {
		files.push(args[0]);
		return files.length === 1 ? { ...success, code: 1, stderr: "Audio output unavailable" } : success;
	});
	assert.equal((await state.run()).isError, true);
	assert.notEqual((await state.run()).isError, true);
	for (const file of files) await assert.rejects(access(path.dirname(file)));
});

test("cancellation interrupts synthesis before playback", async t => {
	let started!: () => void;
	const received = new Promise<void>(resolve => { started = resolve; });
	const state = await setup(t, async () => assert.fail("Must not play cancelled audio"), (req, res) => {
		req.resume(); res.writeHead(200, { "Content-Type": "audio/wav" }); res.write(wav().subarray(0, 12)); started();
	});
	const controller = new AbortController();
	const result = state.run({ text: "Hello" }, controller.signal);
	await received; controller.abort();
	assert.equal((await result).isError, true);
});

test("cancellation stops playback, prevents overlap and cleans up before returning", async t => {
	let started!: () => void, played = "";
	const playing = new Promise<void>(resolve => { started = resolve; });
	const controller = new AbortController();
	const state = await setup(t, async (_command, args, options) => {
		played = args[0];
		assert.equal(options?.signal, controller.signal);
		started();
		await new Promise<void>(resolve => options!.signal!.addEventListener("abort", () => resolve(), { once: true }));
		return { ...success, code: -1, killed: true };
	});
	const pending = state.run({ text: "Hello" }, controller.signal);
	await playing;
	try {
		assert.equal((await state.run()).isError, true);
		assert.equal(state.requests.length, 1);
	} finally { controller.abort(); }
	assert.equal((await pending).isError, true);
	await assert.rejects(access(path.dirname(played)));
});
