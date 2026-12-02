import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { spawnSync } from "node:child_process";
import { parseAgentProfile } from "./definition.mjs";
import { resolveSkillDirectories } from "./skills.mjs";
import { buildProfileArgs, loadProfile, resolvePiPackage, selectProfile } from "./launcher.mjs";

const roots = [];
afterEach(() => {
	while (roots.length) fs.rmSync(roots.pop(), { recursive: true, force: true });
});

function root() {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-profile-test-"));
	roots.push(dir);
	fs.mkdirSync(path.join(dir, "agents"));
	fs.mkdirSync(path.join(dir, "extensions", "private"), { recursive: true });
	fs.writeFileSync(
		path.join(dir, "extensions", "private", "index.ts"),
		"export default () => {};\n",
	);
	fs.mkdirSync(path.join(dir, "skills", "memory"), { recursive: true });
	fs.writeFileSync(path.join(dir, "skills", "memory", "SKILL.md"), "---\nname: memory\ndescription: Memory fixture\n---\nFixture instructions.\n");
	return dir;
}

const profile = (name, data = {}) =>
	parseAgentProfile(
		{
			name,
			description: "A test profile",
			subagent: false,
			tools: ["recall_memory"],
			skills: ["memory"],
			extensions: ["private"],
			...data,
		},
		"Only use memory.\n",
		`${name}.md`,
	);

test("native selectors and sessionless helpers ignore inherited ownership state", () => {
	const dir = root();
	const runtime = path.join(dir, "runtime");
	fs.mkdirSync(path.join(runtime, "dist"), { recursive: true });
	fs.symlinkSync(path.join(resolvePiPackage(), "dist/utils"), path.join(runtime, "dist/utils"));
	fs.writeFileSync(path.join(runtime, "package.json"), JSON.stringify({ type: "module", bin: "cli.mjs" }));
	fs.writeFileSync(path.join(runtime, "cli.mjs"), "console.log(JSON.stringify(process.argv.slice(2)));\n");
	const lockRoot = path.join(dir, "unused-locks");
	for (const role of ["main", "librarian"])
		fs.writeFileSync(path.join(dir, "agents", `${role}.md`), `---\nname: ${role}\ndescription: Fixture\nsubagent: false\ntools: []\nskills: []\nextensions: []\n---\nFixture instructions.\n`);
	for (const [role, args] of [
		["main", ["--resume"]],
		["main", ["--session", "native-id"]],
		["main", ["--fork", "native-id"]],
		["librarian", ["--no-session", "-p", "Fixture question"]],
	]) {
		const result = spawnSync(process.execPath, [fileURLToPath(new URL("./launcher.mjs", import.meta.url)), "--agent", role, ...args], {
			encoding: "utf8",
			env: { ...process.env, PI_CLI_PACKAGE: runtime, PI_CODING_AGENT_DIR: dir,
				PI_SESSION_OWNER: "stale, invalid inherited identity", PI_SESSION_LOCK_ROOT: lockRoot,
				PI_REMOTE_OWNERSHIP: "1" },
		});
		assert.equal(result.status, 0, result.stderr);
		assert.deepEqual(JSON.parse(result.stdout).slice(-args.length), args);
		assert.equal(fs.existsSync(lockRoot), false);
	}
});

test("launched profile identity overrides inherited usage attribution", () => {
	const dir = root();
	const runtime = path.join(dir, "runtime");
	fs.mkdirSync(path.join(runtime, "dist"), { recursive: true });
	fs.symlinkSync(path.join(resolvePiPackage(), "dist/utils"), path.join(runtime, "dist/utils"));
	fs.writeFileSync(path.join(runtime, "package.json"), JSON.stringify({ type: "module", bin: "cli.mjs" }));
	fs.writeFileSync(path.join(runtime, "cli.mjs"), "console.log(process.env.PI_USAGE_AGENT);\n");
	for (const name of ["main", "librarian"]) {
		fs.writeFileSync(path.join(dir, "agents", `${name}.md`), `---\nname: ${name}\ndescription: Fixture\nsubagent: false\ntools: []\nskills: []\nextensions: []\n---\nFixture.\n`);
		const result = spawnSync(process.execPath, [fileURLToPath(new URL("./launcher.mjs", import.meta.url)), "--agent", name, "--no-session", "-p", "Fixture"], {
			encoding: "utf8", env: { ...process.env, PI_CLI_PACKAGE: runtime, PI_CODING_AGENT_DIR: dir, PI_USAGE_AGENT: "stale-agent" },
		});
		assert.equal(result.status, 0, result.stderr);
		assert.equal(result.stdout.trim(), name);
	}
});

test("SDK discovery survives npm-run project prefixes", () => {
	const env = { ...process.env, npm_config_prefix: root() };
	delete env.PI_CLI_PACKAGE;
	assert.ok(fs.existsSync(path.join(resolvePiPackage(env), "package.json")));
});

test("validates role, resource lists, and empty allow-lists", () => {
	assert.equal(profile("librarian").subagent, false);
	assert.deepEqual(profile("librarian", { tools: [], skills: [], extensions: [] }).tools, []);
	assert.equal(
		parseAgentProfile({ name: "old-agent", description: "old" }, "Prompt", "old.md").subagent,
		true,
	);
	assert.throws(
		() => profile("librarian", { subagent: "false" }),
		/subagent must be true or false/,
	);
	assert.throws(() => profile("librarian", { extensions: ["../private"] }), /simple names/);
	assert.throws(() => profile("librarian", { tools: [5] }), /tools must be/);
	for (const tools of [["+read"], ["-bash"], ["mcp__*"], ["*"]]) {
		assert.throws(() => profile("librarian", { tools }), /literal tool names/);
	}
	assert.deepEqual(
		profile("main", { tools: ["clean_up_isolated_branch", "mcp__example__ExampleTool"] }).tools,
		["clean_up_isolated_branch", "mcp__example__ExampleTool"],
	);
	assert.throws(
		() => profile("librarian", { refuse: [{ pattern: "[", message: "bad" }] }),
		SyntaxError,
	);
});

test("profiles accept optional thinking levels and reject invalid effort", () => {
	assert.equal(profile("main").thinkingLevel, undefined);
	for (const thinkingLevel of ["off", "minimal", "low", "medium", "high", "xhigh", "max"]) {
		assert.equal(profile("builder", { subagent: true, thinkingLevel }).thinkingLevel, thinkingLevel);
	}
	for (const thinkingLevel of ["turbo", "", null, 3, ["high"]]) {
		assert.throws(() => profile("builder", { thinkingLevel }), /thinkingLevel must be/);
	}
});

test("profile effort is a launch default that explicit CLI effort can override", () => {
	const dir = root();
	assert.ok(!buildProfileArgs(profile("main"), dir, []).includes("--thinking"));
	const args = buildProfileArgs(profile("main", { thinkingLevel: "low" }), dir, ["--thinking", "high"]);
	assert.deepEqual(args.filter((arg, index) => args[index - 1] === "--thinking"), ["low", "high"]);
});

test("selects the requested profile without consuming prompts after --", () => {
	assert.deepEqual(selectProfile(["--agent", "librarian", "--continue"]), {
		agent: "librarian",
		args: ["--continue"],
	});
	assert.deepEqual(selectProfile(["--", "--agent", "librarian"]), {
		agent: "main",
		args: ["--", "--agent", "librarian"],
	});
	assert.throws(() => selectProfile(["--agent", "a", "--agent", "b"]), /once/);
});

test("loads prompt body rather than YAML and refuses delegatable top-level agents", async () => {
	const dir = root();
	fs.writeFileSync(
		path.join(dir, "agents", "main.md"),
		"---\nname: main\ndescription: Main\nsubagent: false\ntools: []\nskills: []\nextensions: [private]\n---\n\nMain instructions.\n",
	);
	const main = await loadProfile("main", dir, resolvePiPackage());
	assert.equal(main.systemPrompt.trim(), "Main instructions.");
	assert.deepEqual(main.extensions, ["private"]);
	const args = buildProfileArgs(main, dir, []);
	assert.deepEqual(args.slice(0, 2), ["--system-prompt", main.systemPrompt]);
	assert.equal(fs.existsSync(path.join(dir, "profile-prompts")), false);
	fs.writeFileSync(
		path.join(dir, "agents", "builder.md"),
		"---\nname: builder\ndescription: Builder\nsubagent: true\ntools: []\nskills: []\nextensions: [private]\n---\nBuild.\n",
	);
	await assert.rejects(loadProfile("builder", dir, resolvePiPackage()), /subagent: false/);
	fs.writeFileSync(
		path.join(dir, "agents", "main.md"),
		"---\nname: main\ndescription: Main\nsubagent: true\ntools: []\nskills: []\nextensions: [private]\n---\nMain.\n",
	);
	await assert.rejects(loadProfile("main", dir, resolvePiPackage()), /subagent: false/);
	assert.throws(
		() => buildProfileArgs(profile("main", { skills: undefined }), dir, []),
		/explicit resource allow-lists/,
	);
});

test("actual librarian profile exposes only private memory tools and shared context policy", async () => {
	const dir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
	const librarian = await loadProfile("librarian", dir, resolvePiPackage());
	assert.deepEqual(librarian.tools, [
		"search_concepts",
		"read_concept",
		"create_concept",
		"update_concept",
		"remove_concept",
		"repair_malformed",
		"repair_orphans",
		"repair_embeddings",
		"lint_concepts",
	]);
	assert.deepEqual(librarian.extensions, ["context-limit", "memory", "rate-limit-retry"]);
	assert.deepEqual(librarian.skills, []);
	assert.deepEqual(librarian.model, ["openai-codex/gpt-6-luna"]);
	const sandbox = root();
	for (const extension of librarian.extensions) {
		fs.mkdirSync(path.join(sandbox, "extensions", extension), { recursive: true });
		fs.writeFileSync(
			path.join(sandbox, "extensions", extension, "index.ts"),
			"export default () => {};\n",
		);
	}
	const args = buildProfileArgs(librarian, sandbox, ["--no-session"]);
	assert.ok(args.includes("--no-mcp"));
	assert.ok(args.includes("--no-skills"));
	assert.equal(args.filter((arg) => arg === "--extension").length, 4);
	assert.equal(args[args.indexOf("--tools") + 1], librarian.tools.join(","));
	assert.equal(args[args.indexOf("--model") + 1], "openai-codex/gpt-6-luna");
});

test("main exposes MCP through codemode and keeps concept tools private", async () => {
	const dir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
	const main = await loadProfile("main", dir, resolvePiPackage());
	assert.ok(main.extensions.includes("memory-handoff"));
	assert.ok(main.extensions.includes("context-limit"));
	assert.ok(main.extensions.includes("mcp"));
	assert.ok(main.extensions.includes("codemode-collapse"));
	assert.ok(main.tools.includes("codemode"));
	assert.ok(!main.tools.some((tool) => tool.startsWith("mcp__")));
	const args = buildProfileArgs(main, dir, ["--no-session"]);
	assert.ok(args.includes("builtin:mcp"));
	assert.ok(args.includes(path.join(dir, "extensions", "codemode-collapse")));
	assert.ok(!args.includes("builtin:codemode"));
	assert.ok(main.extensions.includes("memory-snapshot"));
	assert.ok(!main.extensions.includes("memory"));
	assert.ok(!main.extensions.includes("memory-async"));
	assert.ok(!main.extensions.includes("mcp-collapse"));
	for (const tool of ["mcp", "memory_query", "memory_add", "memory_update"]) {
		assert.ok(!main.tools.includes(tool), tool);
	}
	assert.ok(main.tools.includes("store_memory") && main.tools.includes("recall_memory"));
	for (const tool of [
		"search_concepts",
		"read_concept",
		"create_concept",
		"update_concept",
		"remove_concept",
		"lint_concepts",
	]) {
		assert.ok(!main.tools.includes(tool), tool);
	}
});

test("resolves available approved skills and warns about missing skills for any profile", async (context) => {
	const warnings = [];
	context.mock.method(console, "warn", (message) => warnings.push(message));
	const dir = root();
	const home = fs.mkdtempSync(path.join(os.tmpdir(), "pi-profile-home-"));
	roots.push(home);
	const originalHome = process.env.HOME;
	try {
		process.env.HOME = home;
		const external = path.join(home, ".agents", "skills", "external");
		fs.mkdirSync(external, { recursive: true });
		fs.writeFileSync(
			path.join(external, "SKILL.md"),
			"---\nname: external\ndescription: External\n---\n",
		);
		const args = buildProfileArgs(profile("main", { skills: ["external", "memory"] }), dir, []);
		assert.deepEqual(
			args.filter((arg, i) => args[i - 1] === "--skill"),
			[external, path.join(dir, "skills", "memory")],
		);
		const privateArgs = buildProfileArgs(profile("librarian", { skills: ["external"] }), dir, []);
		assert.equal(privateArgs[privateArgs.indexOf("--skill") + 1], external);
		const local = path.join(dir, "skills", "external");
		fs.mkdirSync(local);
		fs.writeFileSync(
			path.join(local, "SKILL.md"),
			"---\nname: external\ndescription: Local\n---\n",
		);
		const preferred = buildProfileArgs(profile("main", { skills: ["external"] }), dir, []);
		assert.equal(preferred[preferred.indexOf("--skill") + 1], local);
		const unselected = path.join(home, ".agents", "skills", "unselected");
		fs.mkdirSync(unselected);
		fs.writeFileSync(path.join(unselected, "SKILL.md"),
			"---\nname: unselected\ndescription: Unselected fixture\n---\n");
		const { loadSkills } = await import(pathToFileURL(path.join(resolvePiPackage(), "dist/core/skills.js")).href);
		for (const name of ["main", "librarian"]) {
			const selected = buildProfileArgs(profile(name, { skills: ["external", "missing", "memory"] }), dir, [], dir);
			const skillPaths = selected.filter((arg, index) => selected[index - 1] === "--skill");
			const { skills } = loadSkills({ cwd: dir, agentDir: dir, skillPaths, includeDefaults: false });
			assert.deepEqual(skills.map((skill) => skill.name).sort(), ["external", "memory"]);
			const unavailable = buildProfileArgs(profile(name, { skills: ["missing"] }), dir, [], dir);
			assert.ok(unavailable.includes("--no-skills"));
			assert.ok(!unavailable.includes("--skill"));
		}
		assert.ok(warnings.some((message) => message.includes("missing")));
	} finally {
		if (originalHome === undefined) delete process.env.HOME;
		else process.env.HOME = originalHome;
	}
});

test("global installs remain approved-only from home and through project aliases", async () => {
	const dir = root();
	const home = root();
	const originalHome = process.env.HOME;
	try {
		process.env.HOME = home;
		const globalSkills = path.join(home, ".agents", "skills");
		const localSkills = path.join(home, ".pi", "skills");
		for (const [base, name] of [[globalSkills, "writing-plans"], [localSkills, "home-local"]]) {
			const directory = path.join(base, name);
			fs.mkdirSync(directory, { recursive: true });
			fs.writeFileSync(path.join(directory, "SKILL.md"), `---\nname: ${name}\ndescription: Fixture\n---\n`);
		}
		const { loadSkills } = await import(pathToFileURL(path.join(resolvePiPackage(), "dist/core/skills.js")).href);
		const visibleSkills = (approved, cwd = home) => {
			const args = buildProfileArgs(profile("main", { skills: approved }), dir, [], cwd);
			const skillPaths = args.filter((arg, index) => args[index - 1] === "--skill");
			return loadSkills({ cwd, agentDir: dir, skillPaths, includeDefaults: false }).skills.map((skill) => skill.name).sort();
		};
		assert.deepEqual(visibleSkills([]), ["home-local"]);
		assert.deepEqual(visibleSkills(["writing-plans"]), ["home-local", "writing-plans"]);
		const project = path.join(home, "project");
		fs.mkdirSync(path.join(project, ".agents"), { recursive: true });
		fs.symlinkSync(globalSkills, path.join(project, ".agents", "skills"));
		assert.deepEqual(visibleSkills([], project), []);
	} finally {
		if (originalHome === undefined) delete process.env.HOME;
		else process.env.HOME = originalHome;
	}
});

test("approved skill names cannot escape their skill directories", () => {
	const dir = root();
	const outside = path.join(dir, "outside");
	fs.mkdirSync(outside);
	fs.writeFileSync(path.join(outside, "SKILL.md"), "---\nname: outside\ndescription: Fixture\n---\n");
	const warnings = [];
	assert.deepEqual(resolveSkillDirectories(["../outside", outside, "memory"], dir, (message) => warnings.push(message)),
		[path.join(dir, "skills", "memory")]);
	assert.ok(warnings.some((message) => message.includes("../outside")));
});

test("main includes repository skills without expanding other profiles or global skills", async () => {
	const dir = root();
	const repo = path.join(dir, "repo");
	const cwd = path.join(repo, "packages", "app");
	fs.mkdirSync(cwd, { recursive: true });
	// Worktrees have a .git file rather than a directory.
	fs.writeFileSync(path.join(repo, ".git"), "gitdir: /unused/worktree\n");
	const writeSkill = (base, name) => {
		const skillDir = path.join(base, name);
		fs.mkdirSync(skillDir, { recursive: true });
		fs.writeFileSync(path.join(skillDir, "SKILL.md"),
			`---\nname: ${name}\ndescription: Fixture skill\n---\nFixture instructions.\n`);
	};
	writeSkill(path.join(dir, "skills"), "memory");
	const localPi = path.join(cwd, ".pi", "skills");
	const localAgents = path.join(cwd, ".agents", "skills");
	const localClaude = path.join(cwd, ".claude", "skills");
	const repoPi = path.join(repo, ".pi", "skills");
	const repoAgents = path.join(repo, ".agents", "skills");
	const repoClaude = path.join(repo, ".claude", "skills");
	writeSkill(localPi, "local-pi");
	writeSkill(localAgents, "local-agents");
	writeSkill(localClaude, "local-claude");
	writeSkill(repoPi, "repo-pi");
	writeSkill(repoAgents, "repo-agents");
	writeSkill(repoClaude, "repo-claude");
	writeSkill(path.join(dir, ".agents", "skills"), "outside-repo");
	writeSkill(path.join(dir, ".claude", "skills"), "outside-claude");
	writeSkill(path.join(dir, "skills"), "unselected-global");

	const args = buildProfileArgs(profile("main"), dir, [], cwd);
	const skillPaths = args.filter((arg, index) => args[index - 1] === "--skill");
	assert.ok(args.includes("--no-skills"));
	assert.deepEqual(skillPaths, [path.join(dir, "skills", "memory"),
		localPi, localAgents, localClaude, repoPi, repoAgents, repoClaude]);

	// Exercise Pi's real loader so selecting a parent directory actually exposes its skills.
	const { loadSkills } = await import(pathToFileURL(path.join(resolvePiPackage(), "dist/core/skills.js")).href);
	const { skills } = loadSkills({ cwd, agentDir: dir, skillPaths, includeDefaults: false });
	assert.deepEqual(skills.map((skill) => skill.name).sort(),
		["memory", "local-pi", "local-agents", "local-claude", "repo-pi", "repo-agents", "repo-claude"].sort());
	const privateArgs = buildProfileArgs(profile("librarian"), dir, [], cwd);
	assert.deepEqual(privateArgs.filter((arg, index) => privateArgs[index - 1] === "--skill"),
		[path.join(dir, "skills", "memory")]);
	const emptyMain = buildProfileArgs(profile("main", { skills: [] }), dir, [], cwd);
	assert.deepEqual(emptyMain.filter((arg, index) => emptyMain[index - 1] === "--skill"),
		[localPi, localAgents, localClaude, repoPi, repoAgents, repoClaude]);
});

test("outside a repo main includes only cwd skills, not ancestor user skills", () => {
	const dir = root();
	const cwd = path.join(dir, "project");
	const local = path.join(cwd, ".pi", "skills");
	fs.mkdirSync(local, { recursive: true });
	fs.mkdirSync(path.join(dir, ".agents", "skills"), { recursive: true });
	fs.mkdirSync(path.join(dir, ".claude", "skills"), { recursive: true });
	const args = buildProfileArgs(profile("main", { skills: [] }), dir, [], cwd);
	assert.deepEqual(args.filter((arg, index) => args[index - 1] === "--skill"), [local]);
});

test("scopes private tools, skills, extensions and sessions before startup", () => {
	const dir = root();
	const args = buildProfileArgs(profile("librarian"), dir, ["--continue"]);
	assert.deepEqual(args.slice(0, 2), ["--system-prompt", "Only use memory.\n"]);
	assert.equal(fs.existsSync(path.join(dir, "profile-prompts")), false);
	for (const flag of [
		"--no-extensions",
		"--extension",
		"--no-mcp",
		"--session-dir",
		"--no-skills",
		"--skill",
		"--tools",
	]) {
		assert.ok(args.includes(flag), `missing ${flag}`);
	}
	assert.equal(args.at(-1), "--continue");
	assert.equal(args[args.indexOf("--tools") + 1], "recall_memory");
	assert.equal(
		args[args.indexOf("--session-dir") + 1],
		path.join(dir, "profile-sessions", "librarian"),
	);
	const none = buildProfileArgs(
		profile("librarian", { tools: [], skills: [], extensions: [] }),
		dir,
		[],
	);
	assert.ok(none.includes("--no-tools"));
	assert.ok(none.includes("--no-skills"));
	assert.ok(none.includes("--no-extensions"));
	assert.deepEqual(
		none.filter((arg, i) => none[i - 1] === "--extension"),
		[fileURLToPath(new URL("./reload-extension.mjs", import.meta.url))],
	);
	const optOut = buildProfileArgs(profile("main"), dir, ["--no-extensions", "--no-session"]);
	assert.ok(!optOut.includes("--extension"));
	assert.ok(
		!buildProfileArgs(profile("main"), dir, ["-ne", "--no-session"]).includes("--extension"),
	);
	assert.throws(
		() => buildProfileArgs(profile("librarian"), dir, ["--extension", "somewhere"]),
		/cannot override/,
	);
	assert.throws(
		() => buildProfileArgs(profile("librarian"), dir, ["--tools=write"]),
		/cannot override/,
	);
});

test("keeps main session storage separate and rejects cross-profile paths", () => {
	const dir = root();
	const main = buildProfileArgs(profile("main"), dir, ["--continue"]);
	assert.ok(!main.includes("--session-dir"));
	const privateFile = path.join(dir, "profile-sessions", "librarian", "session.jsonl");
	assert.throws(
		() => buildProfileArgs(profile("main"), dir, ["--session", privateFile]),
		/another agent profile/,
	);
	assert.throws(
		() =>
			buildProfileArgs(
				profile("main"),
				dir,
				[],
				dir,
				path.join(dir, "profile-sessions", "librarian"),
			),
		/cannot resume a private profile/,
	);
	assert.throws(
		() =>
			buildProfileArgs(profile("librarian"), dir, [
				"--fork",
				path.join(dir, "sessions", "main.jsonl"),
			]),
		/another agent profile/,
	);
	assert.throws(
		() => buildProfileArgs(profile("librarian"), dir, ["--session-dir", "/tmp/other"]),
		/cannot be overridden/,
	);
	assert.doesNotThrow(() => buildProfileArgs(profile("librarian"), dir, ["--session-id", "123"]));
});
