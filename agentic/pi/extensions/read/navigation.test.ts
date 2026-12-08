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
	return (params: { path: string; symbol?: string }) => tool.execute("navigation", params, undefined, undefined, { cwd } as never);
}
const text = (result: Awaited<ReturnType<ReturnType<typeof reader>>>) => result.content.filter(p => p.type === "text").map(p => p.text).join("\n");

test("Markdown heading markers resolve and missing symbols suggest actual sections", async () => {
	for (const indexed of [false, true]) {
		const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-read-navigation-"));
		try {
			if (indexed) execFileSync("git", ["init", "-q", root]);
			fs.writeFileSync(path.join(root, "guide.md"), "# Start\nIntro.\n## Processes\nPublic process guidance.\n");
			const read = reader(root);
			assert.match(text(await read({ path: "guide.md", symbol: " ## Processes ## " })), /Public process guidance/);
			const missing = await read({ path: "guide.md", symbol: "Proceses" });
			assert.equal(missing.isError, true);
			assert.match(text(missing), /Processes.*line 3/);
			fs.writeFileSync(path.join(root, "duplicate.md"), "# Repeat\nFirst.\n# Repeat\nSecond.\n");
			const duplicate = await read({ path: "duplicate.md", symbol: "Repeat" });
			assert.equal(duplicate.isError, true);
			assert.match(text(duplicate), /ambiguous/i);
		} finally { fs.rmSync(root, { recursive: true, force: true }); }
	}
});

test("missing paths suggest bounded siblings and skill discovery without scanning descendants", async () => {
	const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-read-missing-"));
	try {
		fs.writeFileSync(path.join(root, "actual.ts"), "present");
		const read = reader(root);
		const result = await read({ path: "missing.ts" });
		assert.equal(result.isError, true);
		assert.match(text(result), /actual.ts/);
		assert.match(text(await read({ path: ".agents/skills/python/SKILL.md" })), /skill.*name/);
	} finally { fs.rmSync(root, { recursive: true, force: true }); }
});
