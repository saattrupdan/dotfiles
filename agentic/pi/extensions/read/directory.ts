import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import type { AgentToolResult } from "@earendil-works/pi-coding-agent";

const MAX_LINES = 200;
const MAX_SCAN = 10000;

interface Directory {
	dirs: Map<string, Directory>;
	files: Set<string>;
	count: number;
}

function directory(): Directory {
	return { dirs: new Map(), files: new Set(), count: 0 };
}

function git(cwd: string, args: string[]): string {
	return execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], maxBuffer: 64 * 1024 * 1024, timeout: 10000 });
}

export function listDirectory(absolutePath: string, depth = 2, hideGitignoredFiles = true): AgentToolResult<unknown> {
	try {
		const realPath = fs.realpathSync(absolutePath);
		let repo: string | undefined;
		try { repo = git(realPath, ["rev-parse", "--show-toplevel"]).trim(); } catch { repo = undefined; }
		const lines: string[] = [];
		let truncated = false;
		let count: number | undefined;
		const emit = (line: string) => {
			if (lines.length >= MAX_LINES) { truncated = true; return false; }
			lines.push(line);
			return true;
		};
		if (repo) {
			const args = ["ls-files", "-z", "--cached", "--others"];
			if (hideGitignoredFiles) args.push("--exclude-standard");
			const subtree = path.relative(repo, realPath).split(path.sep).join("/");
			if (subtree) args.push("--", ":(top,literal)" + subtree);
			const files = new Set(git(repo, args).split("\0").filter(Boolean));
			const root = directory();
			for (const file of files) {
				const relative = path.relative(realPath, path.join(repo, file));
				if (relative === ".." || relative.startsWith(".." + path.sep) || path.isAbsolute(relative)) continue;
				const parts = relative.split(path.sep);
				let node = root;
				node.count++;
				for (const part of parts.slice(0, -1)) {
					if (!node.dirs.has(part)) node.dirs.set(part, directory());
					node = node.dirs.get(part)!;
					node.count++;
				}
				node.files.add(parts[parts.length - 1]);
			}
			count = root.count;
			const render = (node: Directory, level: number) => {
				const prefix = "  ".repeat(level);
				for (const name of [...node.dirs.keys()].sort()) {
					const child = node.dirs.get(name)!;
					if (!emit(`${prefix}${name}/  (${child.count})`)) return;
					if (level + 1 < depth) render(child, level + 1);
					if (truncated) return;
				}
				for (const name of [...node.files].sort()) if (!emit(prefix + name)) return;
			};
			render(root, 0);
		} else {
			let scanned = 0;
			const walk = (target: string, level: number) => {
				const entries: fs.Dirent[] = [];
				const dir = fs.opendirSync(target);
				try {
					let entry: fs.Dirent | null;
					while ((entry = dir.readSync())) {
						if (++scanned > MAX_SCAN) { truncated = true; break; }
						if (entry.name !== ".git") entries.push(entry);
					}
				} finally { dir.closeSync(); }
				entries.sort((a, b) => Number(b.isDirectory()) - Number(a.isDirectory()) || a.name.localeCompare(b.name));
				for (const entry of entries) {
					if (!emit("  ".repeat(level) + entry.name + (entry.isDirectory() ? "/" : ""))) return;
					if (entry.isDirectory() && level + 1 < depth && scanned < MAX_SCAN) {
						try { walk(path.join(target, entry.name), level + 1); }
						catch { if (!emit("  ".repeat(level + 1) + "[unreadable directory]")) return; }
					}
					if (truncated) return;
				}
			};
			walk(realPath, 0);
		}
		const header = `# directory ${absolutePath} (${count === undefined ? "filesystem" : `${count} files`}, depth ${depth})`;
		const footer = truncated ? `\n# … truncated — narrow path or reduce depth (limits: ${MAX_LINES} lines, ${MAX_SCAN} filesystem entries).` : "";
		return { content: [{ type: "text", text: `${header}\n${lines.join("\n")}${footer}` }], details: undefined };
	} catch (error) {
		return { content: [{ type: "text", text: `Could not read directory ${absolutePath}: ${(error as Error).message}` }], details: undefined, isError: true };
	}
}
