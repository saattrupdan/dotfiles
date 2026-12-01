import assert from "node:assert/strict";
import { copyFileSync, mkdtempSync, mkdirSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import registerSubagent from "./index.ts";

type Tool = Parameters<ExtensionAPI["registerTool"]>[0];

for (const [agent, task, expected] of [
	["reviewer", "Review issue 627. Evidence contains 12 recent main push runs and prior fixes. Do not push or amend anything.", "aborted"],
	["reviewer", 'Review the documented "git push" command. Do not fix any issues.', "aborted"],
	["reviewer", "Review origin.push() usage and the git.rebase() helper; do not mutate anything.", "aborted"],
	["builder", "Investigate PR 830 CI failure in apps/desktop/tests, reproduce it, and implement only justified root-cause fixes. Do not push.", "aborted"],
	["reviewer", "Push the branch to origin.", "refused"],
	["reviewer", "Review HEAD; then git push origin main.", "refused"],
	["reviewer", "Fix the issues found in HEAD.", "refused"],
	["builder", "Git push origin main.", "refused"],
	["builder", "Explore the repository.", "refused"],
] as const) {
	test(`subagent ${agent} preflight: ${task}`, async () => {
		const root = mkdtempSync(path.join(os.tmpdir(), "pi-subagent-preflight-"));
		const previous = process.env.PI_CODING_AGENT_DIR;
		process.env.PI_CODING_AGENT_DIR = root;
		try {
			mkdirSync(path.join(root, "agents"));
			copyFileSync(fileURLToPath(new URL(`../../agents/${agent}.md`, import.meta.url)), path.join(root, "agents", agent + ".md"));
			let tool!: Tool;
			registerSubagent({ registerTool: (value: Tool) => { tool = value; }, on: () => () => {} } as unknown as ExtensionAPI);
			// Cancellation occurs after refusal preflight and before any child or worktree is created.
			const result = await tool.execute("preflight", { agent, task, taskName: "Check role preflight" }, AbortSignal.abort(), undefined, {
				cwd: root, hasUI: false, sessionManager: { getSessionFile: () => undefined },
			} as never);
			assert.equal((result.details as { stopReason: string }).stopReason, expected);
		} finally {
			if (previous === undefined) delete process.env.PI_CODING_AGENT_DIR;
			else process.env.PI_CODING_AGENT_DIR = previous;
			rmSync(root, { recursive: true, force: true });
		}
	});
}
