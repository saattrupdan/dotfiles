import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, copyFileSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import registerSubagent from "./index.ts";

type Tool = Parameters<ExtensionAPI["registerTool"]>[0];

for (const [agent, task, expected] of [
	["builder", "Run git push -u origin HEAD.", "refused"],
	["builder", "Git push -f origin HEAD.", "refused"],
	["builder", "Git push customremote HEAD. Then report.", "refused"],
	["builder", "Git push customremote feature/repair.", "refused"],
	["builder", "Git push customremote.", "refused"],
	["reviewer", "Read the full diff origin/main...HEAD and report findings.", "aborted"],
	["planner", "Read the issue full body and plan the repair.", "aborted"],
	["explorer", "Read-only investigation. Do not patch any files. Assess the previous refactor.", "aborted"],
	["builder", "Trace a sync defect. Git push catches count errors as zero. Do not push.", "aborted"],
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

for (const thinkingLevel of ["low", "off", undefined]) {
	test(`subagent forwards ${thinkingLevel ?? "inherited"} reasoning effort to its child`, async () => {
		const root = mkdtempSync(path.join(os.tmpdir(), "pi-subagent-effort-"));
		const previous = process.env.PI_CODING_AGENT_DIR;
		const script = process.argv[1];
		process.env.PI_CODING_AGENT_DIR = root;
		try {
			mkdirSync(path.join(root, "agents"));
			writeFileSync(path.join(root, "agents", "fixture.md"),
				`---
name: fixture
description: Report launch options
subagent: true
model: local/fixture
tools: []
skills: []
extensions: []
${thinkingLevel === undefined ? "" : `thinkingLevel: ${thinkingLevel}
`}---
Report options.
`);
			// A CLI adapter records the required external launch effect using Pi's JSON protocol.
			const cli = path.join(root, "node_modules/@earendil-works/pi-coding-agent/dist/cli.js");
			mkdirSync(path.dirname(cli), { recursive: true });
			writeFileSync(cli, `console.log(JSON.stringify({ type: "message_end", message: {
				role: "assistant", content: [{ type: "text", text: JSON.stringify(process.argv.slice(2)) }], stopReason: "stop"
			} }));
`);
			process.argv[1] = cli;
			let tool!: Tool;
			registerSubagent({ registerTool: (value: Tool) => { tool = value; }, on: () => () => {} } as unknown as ExtensionAPI);
			const result = await tool.execute("effort", { agent: "fixture", task: "Report launch options.", taskName: "Check effort selection" }, undefined, undefined, {
				cwd: root, hasUI: false, sessionManager: { getSessionFile: () => undefined },
			} as never);
			assert.ok(!result.isError, JSON.stringify(result));
			const args = JSON.parse((result.content[0] as { text: string }).text) as string[];
			if (thinkingLevel === undefined) assert.ok(!args.includes("--thinking"));
			else assert.equal(args[args.indexOf("--thinking") + 1], thinkingLevel);
		} finally {
			process.argv[1] = script;
			if (previous === undefined) delete process.env.PI_CODING_AGENT_DIR;
			else process.env.PI_CODING_AGENT_DIR = previous;
			rmSync(root, { recursive: true, force: true });
		}
	});
}

for (const [failure, usedTool, expectedAttempts] of [
	["WebSocket error: connection reset", false, 2],
	["Your request was flagged by safety systems", false, 1],
	["Unknown provider/model", false, 1],
	["WebSocket error: connection reset", true, 1],
] as const) {
	test("subagent retries only transient pre-tool failures: " + failure + ", tool=" + usedTool, async () => {
		const root = mkdtempSync(path.join(os.tmpdir(), "pi-subagent-retry-"));
		const previous = process.env.PI_CODING_AGENT_DIR, script = process.argv[1];
		process.env.PI_CODING_AGENT_DIR = root;
		try {
			mkdirSync(path.join(root, "agents"));
			writeFileSync(path.join(root, "agents", "fixture.md"),
				"---\nname: fixture\ndescription: Report outcome\nsubagent: true\nmodel: [local/first, local/second]\ntools: []\nskills: []\nextensions: []\n---\nReport outcome.\n");
			const cli = path.join(root, "node_modules/@earendil-works/pi-coding-agent/dist/cli.js");
			mkdirSync(path.dirname(cli), { recursive: true });
			const failed = { type: "message_end", message: { role: "assistant", content: [], stopReason: "error", errorMessage: failure } };
			const succeeded = { type: "message_end", message: { role: "assistant", content: [{ type: "text", text: "Recovered" }], stopReason: "stop" } };
			const toolResult = { type: "message_end", message: { role: "toolResult", toolName: "write", toolCallId: "effect", content: [{ type: "text", text: "Written" }] } };
			writeFileSync(cli, "if (" + usedTool + ") console.log(" + JSON.stringify(JSON.stringify(toolResult)) + ");\n" +
				"console.log(process.argv.includes('local/first') ? " + JSON.stringify(JSON.stringify(failed)) + " : " + JSON.stringify(JSON.stringify(succeeded)) + ");");
			process.argv[1] = cli;
			let tool!: Tool;
			registerSubagent({ registerTool: (value: Tool) => { tool = value; }, on: () => () => {} } as unknown as ExtensionAPI);
			const result = await tool.execute("retry", { agent: "fixture", task: "Report outcome.", taskName: "Check retry policy" }, undefined, undefined, {
				cwd: root, hasUI: false, sessionManager: { getSessionFile: () => undefined },
			} as never);
			assert.equal((result.details as { modelAttempts: unknown[] }).modelAttempts.length, expectedAttempts);
			assert.equal(!!result.isError, expectedAttempts === 1);
		} finally {
			process.argv[1] = script;
			if (previous === undefined) delete process.env.PI_CODING_AGENT_DIR; else process.env.PI_CODING_AGENT_DIR = previous;
			rmSync(root, { recursive: true, force: true });
		}
	});
}

test("subagent cancellation escalates when a child ignores SIGTERM", { timeout: 15000 }, async () => {
	const root = mkdtempSync(path.join(os.tmpdir(), "pi-subagent-cancel-"));
	const previous = process.env.PI_CODING_AGENT_DIR, script = process.argv[1];
	const controller = new AbortController(); let pid: number | undefined;
	process.env.PI_CODING_AGENT_DIR = root;
	try {
		mkdirSync(path.join(root, "agents"));
		writeFileSync(path.join(root, "agents", "fixture.md"),
			"---\nname: fixture\ndescription: Report readiness\nsubagent: true\nmodel: local/fixture\ntools: []\nskills: []\nextensions: []\n---\nReport readiness.\n");
		const cli = path.join(root, "node_modules/@earendil-works/pi-coding-agent/dist/cli.js");
		mkdirSync(path.dirname(cli), { recursive: true });
		writeFileSync(cli, "process.on('SIGTERM', () => {});\nrequire('node:fs').writeFileSync(" + JSON.stringify(path.join(root, "pid")) + ", String(process.pid));\n" +
			"console.log(JSON.stringify({ type: 'message_end', message: { role: 'assistant', content: [{ type: 'text', text: 'Ready' }], stopReason: 'stop' } }));\nsetInterval(() => {}, 1000);");
		process.argv[1] = cli;
		let tool!: Tool;
		registerSubagent({ registerTool: (value: Tool) => { tool = value; }, on: () => () => {} } as unknown as ExtensionAPI);
		const result = await tool.execute("cancel", { agent: "fixture", task: "Report readiness.", taskName: "Check cancellation" }, controller.signal,
			(update) => { if ((update.details as { messages?: unknown[] }).messages?.length) controller.abort(); }, {
				cwd: root, hasUI: false, sessionManager: { getSessionFile: () => undefined },
			} as never);
		pid = Number(readFileSync(path.join(root, "pid"), "utf8"));
		assert.equal((result.details as { stopReason: string }).stopReason, "aborted");
		assert.throws(() => process.kill(pid!, 0), /ESRCH/);
	} finally {
		controller.abort();
		if (pid) { try { process.kill(pid, "SIGKILL"); } catch { /* Already gone. */ } }
		process.argv[1] = script;
		if (previous === undefined) delete process.env.PI_CODING_AGENT_DIR; else process.env.PI_CODING_AGENT_DIR = previous;
		rmSync(root, { recursive: true, force: true });
	}
});

for (const scenario of ["intermediate", "resumed", "hung"]) {
	test("subagent exit watchdog respects native settlement: " + scenario, async () => {
		const root = mkdtempSync(path.join(os.tmpdir(), "pi-subagent-settlement-"));
		const previous = process.env.PI_CODING_AGENT_DIR, script = process.argv[1], timeout = process.env.PI_SUBAGENT_EXIT_TIMEOUT_MS;
		process.env.PI_CODING_AGENT_DIR = root;
		process.env.PI_SUBAGENT_EXIT_TIMEOUT_MS = "50";
		try {
			mkdirSync(path.join(root, "agents"));
			writeFileSync(path.join(root, "agents", "fixture.md"), "---\nname: fixture\ndescription: Check settlement\nsubagent: true\nmodel: local/fixture\ntools: []\nskills: []\nextensions: []\n---\nReport completion.\n");
			const cli = path.join(root, "node_modules/@earendil-works/pi-coding-agent/dist/cli.js");
			mkdirSync(path.dirname(cli), { recursive: true });
			writeFileSync(cli, [
				"const emit = type => console.log(JSON.stringify({type}));",
				"emit(" + JSON.stringify(scenario === "intermediate" ? "agent_end" : "agent_settled") + ");",
				scenario === "resumed" ? "setTimeout(() => emit('agent_start'), 10);" : "",
				scenario === "hung" ? "setInterval(() => {}, 1000);" : "setTimeout(() => { console.log(JSON.stringify({type:'message_end',message:{role:'assistant',content:[{type:'text',text:'Result handled'}],stopReason:'stop'}})); emit('agent_settled'); }, 150);",
			].join("\n"));
			process.argv[1] = cli;
			let tool!: Tool;
			registerSubagent({ registerTool: (value: Tool) => { tool = value; }, on: () => () => {} } as unknown as ExtensionAPI);
			const result = await tool.execute("settlement", { agent: "fixture", task: "Report completion.", taskName: "Check native settlement" }, undefined, undefined, { cwd: root, hasUI: false, sessionManager: { getSessionFile: () => undefined } } as never);
			assert.equal(Boolean(result.isError), scenario === "hung", JSON.stringify(result));
			if (scenario !== "hung") assert.match(JSON.stringify(result.content), /Result handled/);
		} finally {
			process.argv[1] = script;
			if (previous === undefined) delete process.env.PI_CODING_AGENT_DIR; else process.env.PI_CODING_AGENT_DIR = previous;
			if (timeout === undefined) delete process.env.PI_SUBAGENT_EXIT_TIMEOUT_MS; else process.env.PI_SUBAGENT_EXIT_TIMEOUT_MS = timeout;
			rmSync(root, { recursive: true, force: true });
		}
	});
}

for (const scenario of ["error", "cancel", "shutdown"]) {
	test("worktree subagent cleans up on " + scenario, { timeout: 15000 }, async () => {
		const root = mkdtempSync(path.join(os.tmpdir(), "pi-subagent-discard-"));
		const previous = process.env.PI_CODING_AGENT_DIR, script = process.argv[1];
		process.env.PI_CODING_AGENT_DIR = root;
		const controller = new AbortController();
		try {
			const git = (...args: string[]) => execFileSync("git", args, { cwd: root, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
			git("init", "-b", "main"); git("config", "user.name", "Fixture"); git("config", "user.email", "fixture@example.invalid");
			writeFileSync(path.join(root, "file"), "parent"); git("add", "."); git("commit", "-m", "test: seed");
			mkdirSync(path.join(root, "agents"));
			writeFileSync(path.join(root, "agents", "fixture.md"),
				"---\nname: fixture\ndescription: Check cleanup\nsubagent: true\nworktree: true\nmodel: local/fixture\ntools: []\nskills: []\nextensions: []\n---\nReport readiness.\n");
			const cli = path.join(root, "node_modules/@earendil-works/pi-coding-agent/dist/cli.js");
			mkdirSync(path.dirname(cli), { recursive: true });
			writeFileSync(cli, "require('node:fs').writeFileSync('unfinished', 'discard');\n" +
				"console.log(JSON.stringify({type:'message_end',message:{role:'assistant',content:[{type:'text',text:'Ready'}],stopReason:" + JSON.stringify(scenario === "error" ? "error" : "stop") + ",errorMessage:" + JSON.stringify(scenario === "error" ? "Fixture failed" : undefined) + "}}));\n" +
				(scenario === "error" ? "process.exitCode=1;" : "setInterval(()=>{},1000);"));
			process.argv[1] = cli;
			let tool!: Tool;
			let shutdown!: (event: { reason: string }) => Promise<void>;
			registerSubagent({ registerTool: (value: Tool) => { tool = value; }, on: (name: string, handler: typeof shutdown) => { if (name === "session_shutdown") shutdown = handler; } } as unknown as ExtensionAPI);
			let shutdownResult: Promise<void> | undefined;
			let triggered = false;
			const result = await tool.execute("cleanup", { agent: "fixture", task: "Report readiness.", taskName: "Check exit cleanup" }, controller.signal,
				(update) => {
					if (triggered || !(update.details as { messages?: unknown[] }).messages?.length) return;
					triggered = true;
					if (scenario === "cancel") controller.abort();
					if (scenario === "shutdown") shutdownResult = shutdown({ reason: "quit" });
				}, { cwd: root, hasUI: false, sessionManager: { getSessionFile: () => undefined } } as never);
			await shutdownResult;
			assert.equal(result.isError, true);
			const details = result.details as { worktreePath: string; worktreeBranch: string; stopReason: string };
			assert.equal(existsSync(details.worktreePath), false);
			assert.throws(() => git("rev-parse", "--verify", details.worktreeBranch));
			assert.equal(git("worktree", "list", "--porcelain").split("worktree ").length - 1, 1);
			assert.equal(readFileSync(path.join(root, "file"), "utf8"), "parent");
			if (scenario !== "error") assert.equal(details.stopReason, "aborted");
		} finally {
			controller.abort(); process.argv[1] = script;
			if (previous === undefined) delete process.env.PI_CODING_AGENT_DIR; else process.env.PI_CODING_AGENT_DIR = previous;
			rmSync(root, { recursive: true, force: true });
		}
	});
}

test("unknown configured models and literal NULs fail before a child/worktree is created", async () => {
	const root = mkdtempSync(path.join(os.tmpdir(), "pi-subagent-validation-"));
	const previous = process.env.PI_CODING_AGENT_DIR; process.env.PI_CODING_AGENT_DIR = root;
	try {
		mkdirSync(path.join(root, "agents"));
		copyFileSync(fileURLToPath(new URL("../../agents/builder.md", import.meta.url)), path.join(root, "agents", "builder.md"));
		let tool!: Tool;
		registerSubagent({ registerTool: (value: Tool) => { tool = value; }, on: () => () => {} } as unknown as ExtensionAPI);
		const ctx = { cwd: root, hasUI: false, sessionManager: { getSessionFile: () => undefined }, modelRegistry: { find: () => undefined, hasConfiguredAuth: () => false } };
		const result = await tool.execute("validation", { agent: "builder", task: "Implement the repair.", taskName: "Check model preflight" }, undefined, undefined, ctx as never);
		assert.equal(result.isError, true); assert.equal((result.details as { stopReason: string }).stopReason, "validation");
		assert.match(JSON.stringify(result.content), /not configured/);
		const invalid = await tool.execute("nul", { agent: "builder", task: "Implement the repair.\0", taskName: "Check NUL validation" }, undefined, undefined, ctx as never);
		assert.equal(invalid.isError, true); assert.match(JSON.stringify(invalid.content), /Invalid task.*NUL/);
	} finally {
		if (previous === undefined) delete process.env.PI_CODING_AGENT_DIR; else process.env.PI_CODING_AGENT_DIR = previous;
		rmSync(root, { recursive: true, force: true });
	}
});
