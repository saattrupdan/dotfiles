import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { test } from "node:test";
import {
	DefaultResourceLoader, ExtensionRunner, ModelRegistry, ModelRuntime, SessionManager,
} from "@earendil-works/pi-coding-agent";
import registerSkill from "./index.ts";
import { applyMemorySnapshot } from "../memory-snapshot/index.ts";

async function fixture() {
	const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-skill-tool-"));
	const argv = process.argv;
	const skills = path.join(root, "skills");
	for (const [name, description, extra, body] of [
		["drift-lens", "Investigate flaky tests and intermittent CI failures.",
			"autoload:\n  extensions: [.flakytest]\n", "Investigate nondeterministic failures before changing code."],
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
			type: "tool_call", toolCallId: "read", toolName: "read", input: { path: "test.flakytest" },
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
