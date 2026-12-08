import assert from "node:assert/strict";
import * as fs from "node:fs/promises";
import * as http from "node:http";
import * as os from "node:os";
import * as path from "node:path";
import test from "node:test";
import type { AddressInfo } from "node:net";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import registerRead, { type ReadExtensionOverrides } from "./index.ts";

type Tool = Parameters<ExtensionAPI["registerTool"]>[0];
function tool(overrides: ReadExtensionOverrides = {}) {
	let registered!: Tool; registerRead({ registerTool(value: Tool) { registered = value; } } as never, overrides);
	return (params: { path: string; raw?: boolean; offset?: number; limit?: number; symbol?: string }, signal?: AbortSignal) => registered.execute("read", params, signal, undefined, { cwd: process.cwd() } as never);
}
const text = (result: Awaited<ReturnType<ReturnType<typeof tool>>>) => result.content.filter((part) => part.type === "text").map((part) => part.text).join("\n");

test("raw local JSON is parseable, untruncated and independent of prior outline reads", async (t) => {
	const root = await fs.mkdtemp(path.join(os.tmpdir(), "pi-read-raw-")); t.after(() => fs.rm(root, { recursive: true, force: true }));
	const file = path.join(root, "data.json"), source = JSON.stringify({ text: "é\nquoted \"value\"", values: [1, 2] }, null, 2);
	await fs.writeFile(file, source); const read = tool();
	await read({ path: file });
	const result = await read({ path: file, raw: true });
	assert.equal(text(result), source); assert.deepEqual(JSON.parse(text(result)), JSON.parse(source));
	assert.equal((result as { structuredContent?: string }).structuredContent, source);
	const batch = await read({ path: file, raw: true, offset: 0, limit: 8 });
	assert.equal(text(batch), source.slice(0, 8)); assert.equal((batch.details as { nextOffset: number }).nextOffset, 8);
	const eof = await read({ path: file, raw: true, offset: 9999 });
	assert.equal(text(eof), ""); assert.equal((eof.details as { eof: boolean }).eof, true);
	assert.equal((await read({ path: file, raw: true, symbol: "text" })).isError, true);
	assert.equal((await read({ path: root, raw: true })).isError, true);
	await fs.writeFile(file, "x".repeat(80000)); assert.equal((await read({ path: file, raw: true })).isError, true);
});

test("HTTP MIME routes JSON/source/diffs directly and downloads documents once before conversion", async (t) => {
	const server = http.createServer((request, response) => {
		switch (request.url) {
			case "/json": response.setHeader("content-type", "application/json"); response.end("{\"ok\":true}"); break;
			case "/source": response.setHeader("content-type", "text/plain"); response.end("def inspect():\n    return 42\n"); break;
			case "/diff": response.setHeader("content-type", "text/x-diff"); response.end("--- old\n+++ new\n@@ -1 +1 @@\n-old\n+new\n"); break;
			case "/html": response.setHeader("content-type", "text/html"); response.end("<h1>Heading</h1>"); break;
			case "/pdf": response.setHeader("content-type", "application/pdf"); response.end("%PDF-fixture"); break;
			case "/redirect": response.writeHead(302, { location: "/json" }); response.end(); break;
			case "/private": response.writeHead(403); response.end("Forbidden"); break;
			case "/huge": response.writeHead(200, { "content-length": 30 * 1024 * 1024 }); response.end(); break;
			case "/hang": response.writeHead(200); response.flushHeaders(); break;
			default: response.writeHead(302, { location: "/loop" }); response.end();
		}
	});
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	t.after(() => { server.closeAllConnections(); return new Promise<void>((resolve) => server.close(() => resolve())); });
	const base = "http://127.0.0.1:" + (server.address() as AddressInfo).port;
	const conversions: string[] = [];
	const read = tool({ convertDocument: async (file) => {
		conversions.push(path.extname(file)); const content = await fs.readFile(file, "utf8");
		assert.match(content, /<h1>|%PDF/); return "# Converted\nBody\n";
	} });
	assert.deepEqual(JSON.parse(text(await read({ path: base + "/json", raw: true }))), { ok: true });
	assert.match(text(await read({ path: base + "/source", raw: true })), /^def inspect/);
	assert.match(text(await read({ path: base + "/diff", raw: true })), /^--- old/);
	assert.equal(conversions.length, 0);
	assert.equal(text(await read({ path: base + "/html", raw: true })), "# Converted\nBody\n");
	assert.equal(text(await read({ path: base + "/pdf", raw: true })), "# Converted\nBody\n");
	assert.deepEqual(conversions, [".html", ".pdf"]);
	assert.deepEqual(JSON.parse(text(await read({ path: base + "/redirect", raw: true }))), { ok: true });
	const privateResult = await read({ path: base + "/private" }); assert.equal(privateResult.isError, true); assert.match(text(privateResult), /403.*access permission/);
	assert.equal((await read({ path: base + "/huge" })).isError, true);
	assert.equal((await read({ path: base + "/loop" })).isError, true);
	const controller = new AbortController(); const timer = setTimeout(() => controller.abort(), 50);
	try { assert.equal((await read({ path: base + "/hang" }, controller.signal)).isError, true); } finally { clearTimeout(timer); }
});


test("remote errors distinguish missing resources and host-specific access recovery", async (t) => {
	const { readRemote } = await import("./remote.ts");
	let status = 404;
	t.mock.method(globalThis, "fetch", async () => new Response("Denied", { status }));
	const convert = async () => "unused";
	for (const host of ["example.invalid", "huggingface.co", "github.com.attacker.invalid"]) {
		await assert.rejects(readRemote("https://" + host + "/missing", convert), error => {
			assert.match(String(error), /HTTP 404.*path/i);
			assert.doesNotMatch(String(error), /gh commands|GitHub/);
			return true;
		});
	}
	status = 403;
	await assert.rejects(readRemote("https://example.invalid/private", convert), /access|permission/i);
	await assert.rejects(readRemote("https://api.github.com/private", convert), /authenticated.*gh/);
});
