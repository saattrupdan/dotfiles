import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import test from "node:test";
import { createLaunchPlan, inspectBranchRemoval, prepareBranchCleanup } from "./git.ts";
import registerIsolation from "./index.ts";
import { createEventBus, type ExtensionAPI } from "@earendil-works/pi-coding-agent";

test("cleanup reports multiple ignored blockers without changing files or branch refs", async () => {
	const container = fs.mkdtempSync(path.join(os.tmpdir(), "pi-preflight-"));
	const root = path.join(container, "repo"); fs.mkdirSync(root);
	const git = (...args: string[]) => execFileSync("git", args, { cwd: root, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
	try {
		git("init", "-b", "main"); git("config", "user.name", "Fixture"); git("config", "user.email", "fixture@example.invalid");
		fs.writeFileSync(path.join(root, ".gitignore"), "unknown-*\n"); git("add", "."); git("commit", "-m", "initial");
		const plan = await createLaunchPlan(root, path.join(container, "agent"), "feat/preflight");
		for (const name of ["unknown-a", "unknown-b"]) fs.writeFileSync(path.join(plan.manifest.worktreeRoot, name), "keep");
		const tools = new Map<string, Parameters<ExtensionAPI["registerTool"]>[0]>();
		const handlers = new Map<string, (...args: unknown[]) => unknown>();
		await registerIsolation({ events: createEventBus(), registerFlag() {}, getFlag: () => false, registerCommand() {}, exec: async () => ({ code: 0, stdout: plan.childCwd + "\n" }), registerTool: tool => tools.set(tool.name, tool), on: (name: string, handler: (...args: unknown[]) => unknown) => { handlers.set(name, handler); return () => {}; } } as never);
		const before = git("show-ref"), manifestBefore = fs.readFileSync(plan.manifest.manifestPath, "utf8");
		const indexPath = execFileSync("git", ["rev-parse", "--git-path", "index"], { cwd: plan.childCwd, encoding: "utf8" }).trim();
		const indexBefore = fs.readFileSync(indexPath);
		fs.utimesSync(path.join(plan.childCwd, ".gitignore"), new Date(1), new Date(1));
		for (const name of ["clean_up_isolated_branch", "discard_isolated_branch"]) {
			assert.equal(handlers.get("tool_call")?.({ toolName: name, toolCallId: "nested-preflight", parentToolCallId: "batch", input: { check_only: true } }), undefined);
			const result = await tools.get(name)!.execute("preflight", { check_only: true }, undefined, undefined, { cwd: plan.childCwd } as never);
			assert.notEqual(result.terminate, true);
			const report = JSON.parse((result.content[0] as { text: string }).text);
			assert.equal(report.categories.unknown.count, 2);
			assert.deepEqual(report.categories.unknown.paths, ["unknown-a", "unknown-b"]);
			assert.equal(report.piCreatedBranch, "feat/preflight");
			assert.equal(report.finalVerificationRequired, true);
		}
		assert.equal(fs.readFileSync(plan.manifest.manifestPath, "utf8"), manifestBefore);
		assert.deepEqual(fs.readFileSync(indexPath), indexBefore);
		for (let index = 0; index < 25; index++) fs.writeFileSync(path.join(plan.childCwd, "unknown-extra-" + index), "keep");
		const bounded = await inspectBranchRemoval(plan.manifest, "cleanup");
		assert.equal(bounded.categories.unknown.count, 27);
		assert.equal(bounded.categories.unknown.paths.length, 20);
		assert.equal(bounded.truncated, true);
		await assert.rejects(prepareBranchCleanup(plan.manifest), /unknown-a.*unknown-b/s);
		assert.equal(git("show-ref"), before);
		assert.equal(fs.readFileSync(path.join(plan.manifest.worktreeRoot, "unknown-a"), "utf8"), "keep");
	} finally { fs.rmSync(container, { recursive: true, force: true }); }
});
