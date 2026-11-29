/** Resolve approved skills without widening their names or requiring local installs. */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export function resolveSkillDirectories(names, agentDir, onWarning = console.warn) {
	const directories = [];
	for (const name of new Set(names)) {
		if (!/^[a-z][a-z0-9-]*$/.test(name)) {
			onWarning(`pi: warning: invalid skill name "${name}"; skipping`);
			continue;
		}
		const candidates = [
			path.join(agentDir, "skills", name),
			path.join(os.homedir(), ".agents", "skills", name),
		];
		const directory = candidates.find((candidate) => fs.existsSync(path.join(candidate, "SKILL.md")));
		if (directory) directories.push(directory);
		else onWarning(`pi: warning: approved skill "${name}" is not installed; skipping`);
	}
	return directories;
}
