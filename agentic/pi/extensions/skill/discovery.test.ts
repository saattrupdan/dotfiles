import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { test } from "node:test";

import { discoverSkills } from "./discovery.ts";

test("discovers skills explicitly selected by the profile launcher", () => {
	const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-skill-discovery-"));
	try {
		const selected = path.join(root, "external");
		fs.mkdirSync(selected);
		fs.writeFileSync(path.join(selected, "SKILL.md"),
			"---\nname: external-test-skill\ndescription: External test skill\n---\n");
		assert.ok(discoverSkills(root, ["--no-skills", "--skill", selected])
			.some((skill) => skill.name === "external-test-skill"));
		assert.ok(!discoverSkills(root, ["--", "--skill", selected])
			.some((skill) => skill.name === "external-test-skill"));
		assert.deepEqual(discoverSkills(root, ["-ns", `--skill=${selected}`])
			.map((skill) => skill.name), ["external-test-skill"]);
	} finally {
		fs.rmSync(root, { recursive: true, force: true });
	}
});

test("normal discovery loads external skills directly without widening explicit lists", () => {
	const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-skill-external-"));
	const oldHome = process.env.HOME;
	const oldAgentDir = process.env.PI_CODING_AGENT_DIR;
	try {
		process.env.HOME = path.join(root, "home");
		process.env.PI_CODING_AGENT_DIR = path.join(root, "agent");
		const external = path.join(process.env.HOME, ".agents", "skills", "external-default");
		fs.mkdirSync(external, { recursive: true });
		fs.writeFileSync(path.join(external, "SKILL.md"),
			"---\nname: external-default\ndescription: External default fixture\n---\nFixture instructions.\n");
		assert.deepEqual(discoverSkills(root, []).map((skill) => skill.name), ["external-default"]);
		assert.deepEqual(discoverSkills(root, ["--no-skills"]), []);
		assert.deepEqual(discoverSkills(root, ["--no-skills", "--skill", external]).map((skill) => skill.name), ["external-default"]);
	} finally {
		if (oldHome === undefined) delete process.env.HOME;
		else process.env.HOME = oldHome;
		if (oldAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
		else process.env.PI_CODING_AGENT_DIR = oldAgentDir;
		fs.rmSync(root, { recursive: true, force: true });
	}
});

test("disabled defaults do not leak into the skill tool", () => {
	const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-skill-defaults-"));
	try {
		const local = path.join(root, ".pi", "skills", "unselected");
		fs.mkdirSync(local, { recursive: true });
		fs.writeFileSync(path.join(local, "SKILL.md"),
			"---\nname: unselected\ndescription: Unselected fixture\n---\n");
		assert.ok(discoverSkills(root, []).some((skill) => skill.name === "unselected"));
		assert.ok(discoverSkills(root, ["--", "--no-skills"])
			.some((skill) => skill.name === "unselected"));
		assert.deepEqual(discoverSkills(root, ["--no-skills"]), []);
		assert.deepEqual(discoverSkills(root, ["-ns"]), []);
		assert.deepEqual(discoverSkills(root, ["--no-skills", "--skill", path.join(root, ".pi", "skills")])
			.map((skill) => skill.name), ["unselected"]);
	} finally {
		fs.rmSync(root, { recursive: true, force: true });
	}
});
