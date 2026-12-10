import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import test from "node:test";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import registerRead from "./index.ts";

type Tool = Parameters<ExtensionAPI["registerTool"]>[0];
function reader(cwd: string) {
	let tool!: Tool;
	registerRead({ registerTool(value: Tool) { tool = value; } } as never);
	return async (params: { path: string; depth?: number; hide_gitignored_files?: boolean; raw?: boolean }) => {
		const result = await tool.execute("directory", params, undefined, undefined, { cwd } as never);
		assert.notEqual(result.isError, true, JSON.stringify(result.content));
		assert.equal(typeof result.structuredContent, "string");
		return result.structuredContent as string;
	};
}

test("directory reads default to Git-aware trees and allow ignored files explicitly", async () => {
	const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-read-tree-"));
	try {
		execFileSync("git", ["init", "-q", root]);
		fs.mkdirSync(path.join(root, "src/deep"), { recursive: true });
		fs.writeFileSync(path.join(root, ".gitignore"), "ignored.txt\ncache/\ntracked.txt\n");
		fs.writeFileSync(path.join(root, "visible.txt"), "visible");
		fs.writeFileSync(path.join(root, "tracked.txt"), "tracked");
		execFileSync("git", ["add", "-f", "tracked.txt"], { cwd: root });
		fs.writeFileSync(path.join(root, "ignored.txt"), "ignored");
		fs.mkdirSync(path.join(root, "cache"));
		fs.writeFileSync(path.join(root, "cache/generated.txt"), "ignored");
		fs.writeFileSync(path.join(root, "src/main.ts"), "main");
		fs.writeFileSync(path.join(root, "src/deep/leaf.ts"), "leaf");
		const read = reader(root);
		const normal = await read({ path: "." });
		assert.match(normal, /src\/ {2}\(2\)/);
		assert.match(normal, / {2}main\.ts/);
		assert.match(normal, /tracked\.txt/);
		assert.doesNotMatch(normal, /ignored\.txt|cache\/|leaf\.ts|\.git\//);
		const all = await read({ path: ".", hide_gitignored_files: false });
		assert.match(all, /ignored\.txt/);
		assert.match(all, /generated\.txt/);
		assert.doesNotMatch(await read({ path: ".", depth: 1 }), /main\.ts/);
		assert.match(await read({ path: ".", depth: 3 }), / {4}leaf\.ts/);
		assert.match(await reader(path.join(root, "src"))({ path: "." }), / {2}leaf\.ts/);
		assert.match(await read({ path: "ignored.txt", raw: true }), /^ignored$/);
	} finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test("non-repository trees respect depth and never follow child symlinks", async () => {
	const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-read-filesystem-"));
	try {
		const outside = path.join(root, "outside");
		const target = path.join(root, "target");
		fs.mkdirSync(path.join(target, "nested/deeper"), { recursive: true });
		fs.mkdirSync(outside);
		fs.writeFileSync(path.join(outside, "external.txt"), "external");
		fs.writeFileSync(path.join(target, "nested/visible.txt"), "visible");
		fs.writeFileSync(path.join(target, "nested/deeper/leaf.txt"), "leaf");
		fs.symlinkSync(outside, path.join(target, "escape"));
		fs.symlinkSync(target, path.join(target, "loop"));
		const read = reader(target);
		const normal = await read({ path: "." });
		assert.match(normal, / {2}visible\.txt/);
		assert.match(normal, /escape/);
		assert.doesNotMatch(normal, /external\.txt|leaf\.txt/);
		assert.doesNotMatch(await read({ path: ".", depth: 1 }), /visible\.txt/);
		assert.match(await read({ path: ".", depth: 3 }), / {4}leaf\.txt/);
		assert.match(await read({ path: "escape" }), /external\.txt/);
	} finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test("directory tree output stays capped and announces truncation", async () => {
	const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-read-cap-"));
	try {
		for (let i = 0; i < 220; i++) fs.writeFileSync(path.join(root, `file-${i}.txt`), "");
		for (const git of [false, true]) {
			if (git) execFileSync("git", ["init", "-q", root]);
			const output = await reader(root)({ path: "." });
			assert.match(output, /truncated/);
			assert.equal(output.split("\n").filter(line => /^file-/.test(line)).length, 200);
		}
	} finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test("unreadable child directories do not discard readable parent entries", async (t) => {
	if (process.getuid?.() === 0) { t.skip("Root bypasses directory permission restrictions"); return; }
	const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-read-permissions-"));
	const denied = path.join(root, "denied");
	fs.mkdirSync(denied);
	fs.writeFileSync(path.join(root, "visible.txt"), "visible");
	fs.chmodSync(denied, 0);
	try {
		const output = await reader(root)({ path: "." });
		assert.match(output, /visible\.txt/);
		assert.match(output, /denied\//);
		assert.match(output, /unreadable/i);
		let tool!: Tool;
		registerRead({ registerTool(value: Tool) { tool = value; } } as never);
		const result = await tool.execute("denied", { path: denied }, undefined, undefined, { cwd: root } as never);
		assert.equal(result.isError, true);
	} finally { fs.chmodSync(denied, 0o700); fs.rmSync(root, { recursive: true, force: true }); }
});
