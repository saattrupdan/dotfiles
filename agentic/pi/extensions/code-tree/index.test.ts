import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import test from "node:test";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import register from "./index.ts";

test("tree navigation preserves Git ignores and redirects outside and non-repository paths", async () => {
	const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-tree-"));
	const repo = path.join(root, "repo"), outside = path.join(root, "repo-other");
	fs.mkdirSync(repo); fs.mkdirSync(outside); execFileSync("git", ["init", "-q", repo]);
	fs.writeFileSync(path.join(repo, ".gitignore"), "ignored.txt\n");
	fs.writeFileSync(path.join(repo, "visible.txt"), "yes"); fs.writeFileSync(path.join(repo, "ignored.txt"), "secret");
	fs.writeFileSync(path.join(outside, "outside.txt"), "outside"); fs.symlinkSync(outside, path.join(repo, "escape"));
	let tool!: Parameters<ExtensionAPI["registerTool"]>[0];
	register({ registerTool(value: typeof tool) { tool = value; } } as never);
	const read = (cwd: string, requested?: string) => tool.execute("tree", { path: requested }, undefined, undefined, { cwd } as never);
	try {
		const inside = await read(repo);
		assert.notEqual(inside.isError, true);
		assert.match(JSON.stringify(inside.content), /visible.txt/);
		assert.doesNotMatch(JSON.stringify(inside.content), /ignored.txt/);
		for (const requested of [outside, "../repo-other", "escape"]) {
			const result = await read(repo, requested);
			assert.equal(result.isError, true);
			assert.match(JSON.stringify(result.content), /outside.*read/i);
			assert.doesNotMatch(JSON.stringify(result.content), /outside.txt/);
		}
		assert.match(JSON.stringify((await read(outside)).content), /not.*repository.*read/i);
	} finally { fs.rmSync(root, { recursive: true, force: true }); }
});
