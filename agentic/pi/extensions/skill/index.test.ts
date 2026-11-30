import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { test } from "node:test";
import {
	DefaultResourceLoader, ExtensionRunner, ModelRegistry, ModelRuntime, SessionManager,
} from "@earendil-works/pi-coding-agent";
import registerSkill from "./index.ts";
import registerRead, { type ReadExtensionOverrides } from "../read/index.ts";
import { applyMemorySnapshot } from "../memory-snapshot/index.ts";

async function fixture(readOverrides: ReadExtensionOverrides = {}) {
	const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-skill-tool-"));
	const argv = process.argv;
	const skills = path.join(root, "skills");
	for (const [name, description, extra, body] of [
		["drift-lens", "Investigate flaky tests and intermittent CI failures.",
			"autoload:\n  extensions: [.flakytest, .heic]\n", "Investigate nondeterministic failures before changing code."],
		["sheet-editor", "Edit Excel bid sheets while preserving cell styles.", "", "Preserve existing formulas."],
		["manual-investigation", "Investigate flaky tests explicitly.", "disable-model-invocation: true\n", "Manual guidance."],
	]) {
		const directory = path.join(skills, name);
		fs.mkdirSync(directory, { recursive: true });
		fs.writeFileSync(path.join(directory, "SKILL.md"),
			`---\nname: ${name}\ndescription: ${description}\n${extra}---\n${body}\n`);
	}
	process.argv = ["node", "pi", "--no-skills", "--skill", skills];
	let renderedPrompt = "";
	let inventory: string[] = [];
	const loader = new DefaultResourceLoader({
		cwd: root, agentDir: root, noExtensions: true, noSkills: true,
		noPromptTemplates: true, noThemes: true, noContextFiles: true,
		additionalSkillPaths: [skills], extensionFactories: [
			(pi) => { pi.on("before_agent_start", (event) => {
				applyMemorySnapshot(event.systemPromptOptions, "Synthetic memory overview");
			}); },
			registerSkill,
			(pi) => registerRead(pi, readOverrides),
			(pi) => { pi.on("before_agent_start", (event) => {
				renderedPrompt = event.systemPrompt;
				inventory = event.systemPromptOptions.skills.map((skill) => skill.name);
			}); },
		],
	});
	await loader.reload();
	const loaded = loader.getExtensions();
	assert.deepEqual(loaded.errors, []);
	const models = await ModelRuntime.create({
		authPath: path.join(root, "auth.json"), modelsPath: null,
		modelsStorePath: path.join(root, "models"), refreshOnCreate: false,
	});
	const runner = new ExtensionRunner(loaded.extensions, loaded.runtime, root,
		SessionManager.inMemory(root), new ModelRegistry(models));
	const errors: unknown[] = [];
	runner.onError((error) => errors.push(error));
	const tool = runner.getToolDefinition("skill")!;
	return {
		root, runner, loader, errors,
		async prompt() {
			await runner.emitBeforeAgentStart({ messageType: "user", prompt: "Inspect a flaky test" }, {
				customPrompt: "Fixture prompt", cwd: root, selectedTools: ["read", "skill"],
				skills: loader.getSkills().skills, sections: { unrelated: "Other extension guidance" },
			});
			return { text: renderedPrompt, inventory };
		},
		call(input: { name?: string; query?: string }) {
			return tool.execute("test", input, undefined, undefined, runner.createToolContext("test", undefined));
		},
		close() {
			process.argv = argv;
			fs.rmSync(root, { recursive: true, force: true });
		},
	};
}

test("skill search finds description matches without loading bodies or suppressing autoload", async () => {
	const f = await fixture();
	try {
		const result = await f.call({ query: "flaky tests" });
		assert.notEqual(result.isError, true);
		const text = result.content.filter((part) => part.type === "text").map((part) => part.text).join("\n");
		assert.ok(text.startsWith("["), "Skill metadata search should return a JSON result list");
		const matches = JSON.parse(text);
		assert.deepEqual(matches.map((skill: { name: string }) => skill.name), ["drift-lens"]);
		assert.equal(matches[0].description, "Investigate flaky tests and intermittent CI failures.");
		assert.equal(matches[0].location, path.join(f.root, "skills", "drift-lens", "SKILL.md"));
		assert.ok(!text.includes("Investigate nondeterministic failures"));
		const autoload = await f.runner.emitToolCall({
			type: "tool_call", toolCallId: "write", toolName: "write", input: { path: "test.flakytest", content: "test" },
		});
		assert.equal(autoload?.block, true);
		assert.match(autoload?.reason ?? "", /Investigate nondeterministic failures/);
		const loaded = await f.call({ name: "drift-lens" });
		assert.notEqual(loaded.isError, true);
		assert.ok(loaded.content.some((part) => part.type === "text" && part.text.includes("Investigate nondeterministic failures")));
		assert.ok(loaded.content.some((part) => part.type === "text" && part.text.includes(path.join(f.root, "skills", "drift-lens"))));
		assert.deepEqual(f.errors, []);
	} finally { f.close(); }
});

test("compact skill prompt preserves memory, other sections and inventory without advertising manual skills", async () => {
	const f = await fixture();
	try {
		const prompt = await f.prompt();
		assert.match(prompt.text, /drift-lens/);
		assert.match(prompt.text, /sheet-editor/);
		assert.ok(!prompt.text.includes("manual-investigation"));
		assert.ok(!prompt.text.includes("Investigate flaky tests and intermittent CI failures"));
		assert.ok(!prompt.text.includes(path.join(f.root, "skills")));
		assert.match(prompt.text, /Synthetic memory overview/);
		assert.match(prompt.text, /Other extension guidance/);
		assert.deepEqual([...prompt.inventory].sort(), ["drift-lens", "manual-investigation", "sheet-editor"]);
		const manual = await f.call({ name: "manual-investigation" });
		assert.ok(manual.content.some((part) => part.type === "text" && part.text.includes("Manual guidance")));
		assert.deepEqual(f.errors, []);
	} finally { f.close(); }
});

test("skill discovery obeys the profile selection and handles invalid or unmatched requests", async () => {
	const f = await fixture();
	try {
		process.argv = ["node", "pi", "--no-skills", "--skill", path.join(f.root, "skills", "sheet-editor")];
		for (const query of ["flaky tests", "unrelated-astronomy"]) {
			const result = await f.call({ query });
			assert.deepEqual(JSON.parse(result.content.filter((part) => part.type === "text").map((part) => part.text).join("\n")), []);
		}
		const result = await f.call({ query: "Excel bid sheets" });
		const matches = JSON.parse(result.content.filter((part) => part.type === "text").map((part) => part.text).join("\n"));
		assert.deepEqual(matches.map((skill: { name: string }) => skill.name), ["sheet-editor"]);
		const missing = await f.call({ name: "drift-lens" });
		assert.ok(!missing.content.some((part) => part.type === "text" && part.text.includes("Investigate nondeterministic failures")));
		for (const input of [{}, { query: " " }, { name: " " }, { name: "sheet-editor", query: "Excel" }]) {
			assert.equal((await f.call(input)).isError, true);
		}
		assert.deepEqual(f.errors, []);
	} finally { f.close(); }
});

test("reads finish normally, append guidance once, and avoid streaming interruption", async () => {
	const f = await fixture();
	try {
		f.runner.setUIContext(f.runner.getUIContext(), "interactive");
		const input = { path: path.join(f.root, "test.flakytest") };
		fs.writeFileSync(input.path, "Synthetic file content.\n");
		await f.runner.emit({ type: "message_update", message: { role: "assistant", content: [
			{ type: "toolCall", id: "read", name: "read", arguments: input, text: JSON.stringify(input) },
		] } } as never);
		assert.deepEqual(f.errors, []);
		assert.notEqual((await f.runner.emitToolCall({
			type: "tool_call", toolCallId: "read", toolName: "read", input,
		}))?.block, true);
		const result = await f.runner.getToolDefinition("read")!.execute("read", input, undefined, undefined,
			f.runner.createToolContext("read", undefined));
		const event = { type: "tool_result" as const, toolCallId: "read", toolName: "read", input,
			content: result.content, details: result.details, isError: false,
			structuredContent: { source: input.path } };
		const loaded = await f.runner.emitToolResult(event);
		assert.equal(loaded?.isError, false);
		assert.deepEqual(loaded?.content?.slice(0, result.content.length), result.content);
		assert.deepEqual(loaded?.structuredContent, event.structuredContent);
		assert.deepEqual(loaded?.details, result.details);
		assert.ok(loaded?.content?.some((part) => part.type === "text" && part.text.includes("Investigate nondeterministic failures")));
		assert.ok(loaded?.content?.some((part) => part.type === "text" && part.text.includes(path.join(f.root, "skills", "drift-lens"))));
		assert.equal(await f.runner.emitToolResult({ ...event, toolCallId: "read-again" }), undefined);
		assert.notEqual((await f.runner.emitToolCall({ type: "tool_call", toolCallId: "write",
			toolName: "write", input: { ...input, content: "Updated file." } }))?.block, true);
		assert.deepEqual(f.errors, []);
	} finally { f.close(); }
});

test("failed deployed reads remain failures while writes and edits require guidance before retry", async () => {
	for (const toolName of ["write", "edit"]) {
		const f = await fixture({ convertHeic: async () => { throw new Error("Invalid image."); } });
		try {
			const filePath = path.join(f.root, toolName === "write" ? "missing.flakytest" : "broken.heic");
			if (toolName === "edit") fs.writeFileSync(filePath, Buffer.from("000000186674797068656963000000006d69663168656963", "hex"));
			const result = await f.runner.getToolDefinition("read")!.execute("failed-read", { path: filePath },
				undefined, undefined, f.runner.createToolContext("failed-read", undefined));
			assert.equal(result.isError, true);
			const failed = { type: "tool_result" as const, toolCallId: "failed-read", toolName: "read",
				input: { path: filePath }, ...result, isError: result.isError ?? false };
			assert.equal(await f.runner.emitToolResult(failed), undefined);
			const input = toolName === "write" ? { path: filePath, content: "Updated file." }
				: { path: filePath, edits: [{ oldText: "Original", newText: "Updated" }] };
			const call = { type: "tool_call" as const, toolCallId: toolName, toolName, input };
			const first = await f.runner.emitToolCall(call);
			assert.equal(first?.block, true);
			assert.match(first?.reason ?? "", /Investigate nondeterministic failures/);
			assert.notEqual((await f.runner.emitToolCall({ ...call, toolCallId: `${toolName}-retry` }))?.block, true);
			assert.deepEqual(f.errors, []);
		} finally { f.close(); }
	}
});

test("filtered nested reads deliver guidance at the outer result before releasing mutation protection", async () => {
	const f = await fixture();
	try {
		const input = { path: path.join(f.root, "test.flakytest") };
		fs.writeFileSync(input.path, "Synthetic file content.\n");
		const read = await f.runner.getToolDefinition("read")!.execute("nested-read", input, undefined, undefined,
			f.runner.createToolContext("nested-read", undefined));
		assert.equal(await f.runner.emitToolResult({ type: "tool_result", toolCallId: "nested-read",
			parentToolCallId: "inner", toolName: "read", input, ...read, isError: read.isError ?? false }), undefined);
		// An intermediate script discards the read result completely.
		assert.equal(await f.runner.emitToolResult({ type: "tool_result", toolCallId: "inner",
			parentToolCallId: "outer", toolName: "codemode", input: { code: "await tools.read(input)" },
			content: [], details: undefined, isError: false }), undefined);
		const mutation = { type: "tool_call" as const, toolCallId: "nested-write", parentToolCallId: "outer",
			toolName: "write", input: { ...input, content: "Updated file." } };
		assert.equal((await f.runner.emitToolCall(mutation))?.block, true);
		assert.equal((await f.runner.emitToolCall({ ...mutation, toolCallId: "script-retry" }))?.block, true);
		const output = [{ type: "text" as const, text: "Filtered script output." }];
		const delivered = await f.runner.emitToolResult({ type: "tool_result", toolCallId: "outer",
			toolName: "codemode", input: { code: "text('Filtered script output.')" },
			content: output, details: undefined, isError: false });
		assert.deepEqual(delivered?.content?.slice(0, output.length), output);
		assert.equal(delivered?.isError, false);
		const guidance = delivered?.content?.filter((part) => part.type === "text").map((part) => part.text).join("\n") ?? "";
		assert.equal(guidance.split("Investigate nondeterministic failures before changing code.").length - 1, 1);
		assert.notEqual((await f.runner.emitToolCall({ ...mutation, toolCallId: "model-retry", parentToolCallId: undefined }))?.block, true);
		assert.deepEqual(f.errors, []);
	} finally { f.close(); }
});
