import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { runCli } from "./launcher.mjs";

test("Pi refuses personal gh fallback without app authorization", { skip: process.platform !== "darwin" }, async t => {
	const home = fs.mkdtempSync(path.join(os.tmpdir(), "pi-gh-"));
	t.after(() => fs.rmSync(home, { recursive: true, force: true }));
	fs.writeFileSync(path.join(home, "gh"), "#!/bin/sh\nexit 0\n", { mode: 0o700 });
	const env = { HOME: home, PATH: home };
	const command = 'process.exit(require("node:child_process").spawnSync("gh", ["--version"]).status ?? 2)';
	const identity = { profile: { name: "main" }, userArgs: ["--print"] };
	assert.equal(await runCli("-e", [command], env, identity), 1);
	assert.equal(await runCli("-e", [command], env), 0);
});
