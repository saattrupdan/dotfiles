import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import test from "node:test";
import { createCodemodeExtension, type ExtensionAPI } from "@earendil-works/pi-coding-agent";
import registerRead from "./index.ts";

type Tool = Parameters<ExtensionAPI["registerTool"]>[0];
const png = "iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAIAAAD91JpzAAAAFklEQVR4nGP8z8DAwMDAxMDAwMDAAAANHQEDasKb6QAAAABJRU5ErkJggg==";

async function runScript(root: string, code: string) {
	let read: Tool | undefined;
	let codemode: Tool | undefined;
	registerRead({ registerTool: (tool: Tool) => { read = tool; } } as unknown as ExtensionAPI);
	await createCodemodeExtension()({
		on: () => {},
		registerTool: (tool: Tool) => { codemode = tool; },
		getSettings: () => ({}),
		getAllTools: () => [],
		getPendingNamespaces: () => [],
	} as unknown as ExtensionAPI);
	assert.ok(read);
	assert.ok(codemode);
	const reader = read;
	return codemode.execute("read-script", { code }, undefined, undefined, {
		tools: [reader],
		sessionManager: { getBranch: () => [], getSessionId: () => "read-test" },
		modelRegistry: { getModelsOfType: () => [], getAvailableOfType: () => [] },
		executeTool: async (name: string, args: { path: string }, options: { signal: AbortSignal }) => {
			const result = await reader.execute("nested-read", { ...args, path: path.resolve(root, args.path) }, options.signal, undefined, { cwd: root } as never);
			return { toolCall: { id: "nested-read", name, arguments: args }, result, isError: result.isError === true };
		},
	} as never);
}

test("codemode can display a read image with its pixels and note", async () => {
	const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-read-codemode-"));
	try {
		fs.writeFileSync(path.join(root, "screenshot.png"), Buffer.from(png, "base64"));
		const result = await runScript(root, 'const photo = await tools.read({ path: "screenshot.png" }); image(photo); text(photo.note);');
		assert.notEqual(result.isError, true, JSON.stringify(result));
		const image = result.content.find((block) => block.type === "image");
		assert.ok(image);
		assert.equal(image.mimeType, "image/png");
		assert.equal(image.data, png);
		assert.match(JSON.stringify(result.content.filter((block) => block.type === "text")), /Read image file/);
	} finally {
		fs.rmSync(root, { recursive: true, force: true });
	}
});

test("codemode read keeps text as a string and rejects read errors", async () => {
	const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-read-codemode-"));
	try {
		fs.writeFileSync(path.join(root, "note.txt"), "hello");
		const result = await runScript(root, `
			const value = await tools.read({ path: "note.txt" });
			if (typeof value !== "string" || !value.endsWith("hello")) throw new Error("Lost text output");
			try { await tools.read({ path: "screenshot.png", offset: 0, symbol: "name" }); }
			catch (error) { text(error.message); return; }
			throw new Error("Read errors must reject");
		`);
		assert.notEqual(result.isError, true, JSON.stringify(result));
		assert.match(JSON.stringify(result.content), /Choose either symbol or offset/);
	} finally {
		fs.rmSync(root, { recursive: true, force: true });
	}
});


test("codemode reassembles large Unicode JSON using raw batch continuation metadata", async () => {
	const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-read-pagination-"));
	try {
		fs.writeFileSync(path.join(root, "data.json"), JSON.stringify({ payload: "é".repeat(40000) }));
		const result = await runScript(root, `
			let raw = "", offset = 0;
			for (;;) {
				const batch = await tools.read({ path: "data.json", raw: true, offset, limit: 32768 });
				if (batch.type !== "raw_batch" || batch.nextOffset <= offset) throw Error("Missing continuation");
				raw += batch.text;
				if (batch.eof) break;
				offset = batch.nextOffset;
			}
			text(JSON.parse(raw).payload.length);
			const end = await tools.read({ path: "data.json", raw: true, offset: 999999, limit: 1 });
			if (!end.eof || end.text !== "") throw Error("Missing EOF");
		`);
		assert.notEqual(result.isError, true, JSON.stringify(result));
		assert.match(JSON.stringify(result.content), /40000/);
	} finally {
		fs.rmSync(root, { recursive: true, force: true });
	}
});
