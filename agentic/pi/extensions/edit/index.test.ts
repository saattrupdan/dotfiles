import assert from "node:assert/strict";
import { mkdtemp, readFile, writeFile, rm } from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import test from "node:test";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import registerEdit from "./index.ts";

type Tool = Parameters<ExtensionAPI["registerTool"]>[0];
function editor(cwd: string) {
	let tool!: Tool;
	registerEdit({ registerTool(value: Tool) { tool = value; } } as never);
	return (edits: Array<{ oldText: string; newText: string }>, signal?: AbortSignal) => tool.execute("edit", { path: "file.txt", edits }, signal, undefined, { cwd } as never);
}

test("approximate edits fail with candidate context and never modify the original", async () => {
	const root = await mkdtemp(path.join(os.tmpdir(), "pi-exact-edit-"));
	try {
		const file = path.join(root, "file.txt"), source = "before\nconst value = ‘hello’ — world;\nafter\n";
		await writeFile(file, source);
		await assert.rejects(editor(root)([{ oldText: "const value = 'hello' - world;", newText: "changed" }]), /No exact match.*line 2/s);
		assert.equal(await readFile(file, "utf8"), source);
	} finally { await rm(root, { recursive: true, force: true }); }
});

test("exact edits do not inherit native fuzzy uniqueness or BOM mismatches", async () => {
	const root = await mkdtemp(path.join(os.tmpdir(), "pi-exact-native-"));
	try {
		const file = path.join(root, "file.txt"), edit = editor(root);
		await writeFile(file, "'a'\n\uFEFF‘a’\n");
		await assert.rejects(edit([{ oldText: "\uFEFF'a'", newText: "changed" }]), /No exact match/);
		assert.equal(await readFile(file, "utf8"), "'a'\n\uFEFF‘a’\n");
		await writeFile(file, "'a'\r\n‘a’\nkeep\r\n");
		await edit([{ oldText: "'a'", newText: "changed" }]);
		assert.equal(await readFile(file, "utf8"), "changed\r\n‘a’\nkeep\r\n");
	} finally { await rm(root, { recursive: true, force: true }); }
});

test("duplicate and overlapping edits report lines without partial writes", async () => {
	const root = await mkdtemp(path.join(os.tmpdir(), "pi-exact-edit-"));
	try {
		const file = path.join(root, "file.txt"), edit = editor(root);
		for (const [source, edits, expected] of [
			["same\nother\nsame\n", [{ oldText: "same", newText: "new" }], /line 1.*line 3/s],
			["aaa", [{ oldText: "aa", newText: "new" }], /Multiple exact matches/],
			["abcdef", [{ oldText: "abc", newText: "new" }, { oldText: "bcde", newText: "next" }], /overlap.*line 1/s],
			["one\ntwo\n", [{ oldText: "one", newText: "new" }, { oldText: "missing", newText: "next" }], /No exact match/],
		] as const) {
			await writeFile(file, source);
			await assert.rejects(edit([...edits]), expected);
			assert.equal(await readFile(file, "utf8"), source);
		}
	} finally { await rm(root, { recursive: true, force: true }); }
});

test("exact disjoint edits preserve BOM, line endings, native diffs and cancellation", async () => {
	const root = await mkdtemp(path.join(os.tmpdir(), "pi-exact-edit-"));
	try {
		const file = path.join(root, "file.txt"), edit = editor(root);
		await writeFile(file, "\uFEFFone\r\ntwo\r\nthree\r\n");
		const result = await edit([{ oldText: "one", newText: "first" }, { oldText: "three", newText: "last" }]);
		assert.match(JSON.stringify(result.details), /first/);
		assert.equal(await readFile(file, "utf8"), "\uFEFFfirst\r\ntwo\r\nlast\r\n");
		await assert.rejects(edit([{ oldText: "two", newText: "changed" }], AbortSignal.abort()), /aborted/);
		assert.equal(await readFile(file, "utf8"), "\uFEFFfirst\r\ntwo\r\nlast\r\n");
	} finally { await rm(root, { recursive: true, force: true }); }
});
